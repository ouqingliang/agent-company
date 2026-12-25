import fs from "node:fs";
import path from "node:path";
import { isIPv4 } from "node:net";

export const DEFAULT_DOC_MAX_CHARS = 4500;
const DOC_LINT_PROFILES = new Set(["proposal", "repo-doc"]);
const DIAGRAM_RE = /<whiteboard\b|<img\b|<svg\b|```mermaid\b|~~~mermaid\b|!\[[^\]]*\](?:\(|\[)|data:image\//i;
const PROPOSAL_EVIDENCE_RE = /实测|估算|推测|未验证|验证边界|证据边界|边界|版本|commit|适用范围/i;
const REPO_DOC_COMMAND_RE = /\bco\s+(?:org|task|ask|mem|session|sync|decide|delegate|batch|barrier|steer|abort|inbox|schedule|self-upgrade|review|report|role|goal|doc-lint)\b/g;
const REPO_DOC_PRIVATE_DIR_RE = /\bdaily-notes\/|\bagent-hq\b/g;

const URL_RE = /https?:\/\/[^\s)\]>'"，。；！？]+/g;

const BUILTIN_RULES = [
  {
    rule: "internal_id",
    label: "内部任务/系统原始 ID",
    patterns: [
      /\b(?:task|bar|run|dec|collab)-[a-z0-9]{5,}-[a-z0-9]{3,}\b/gi,
      /\b(?:task|bar|run|dec|collab)-[a-z0-9]*\d[a-z0-9-]{2,}\b/gi,
      /\bgoal-[a-z0-9][a-z0-9-]{2,}\b/gi,
    ],
    buildMessage: (matches) =>
      `混入内部/原始 ID（${matches.join("、")}），面向人读的文档应改用自然业务名称或正常链接`,
  },
  {
    rule: "local_abs_path",
    label: "本地绝对路径",
    patterns: [
      /\/(?:home|Users)\/[a-z0-9._-]+\/[^\s`"'，。；！？、）)\]>]+/g,
      /(?<![A-Za-z0-9_.-])\/tmp\/[^\s`"'，。；！？、）)\]>]+/g,
      /\b[A-Za-z]:\\(?:Users|mnt|workspace)\\[^\s`"'，。；！？、）)\]>]+/g,
    ],
    buildMessage: (matches) =>
      `暴露本地绝对路径（${matches.join("、")}），请移除或仅保留内部存档指针`,
  },
  {
    rule: "internal_tier_code",
    label: "未解释分级代号 (T1/T2/T3)",
    patterns: [/(?<![A-Za-z0-9_-])T[1-3](?![A-Za-z0-9_-])/g],
    buildMessage: (matches) =>
      `含孤立内部代号（${matches.join("、")}），请写清全称或上下文含义`,
  },
  {
    rule: "internal_jargon_acronym",
    label: "内部黑话缩写",
    patterns: [/(?<![A-Za-z0-9_-])SSOT(?![A-Za-z0-9_-])/gi],
    buildMessage: (matches) =>
      `含内部缩写（${matches.join("、")}），请改写为“单一权威来源/统一规范”等直白表述`,
  },
  {
    rule: "telegraphic_slash_arrow",
    label: "双斜杠压缩电报体",
    patterns: [/[A-Za-z0-9.+-]+(?:\/[A-Za-z0-9.+-]+)+\s*(?:→|->|=>)\s*[A-Za-z0-9.+-]+(?:\/[A-Za-z0-9.+-]+)+/g],
    buildMessage: (matches) =>
      `含双斜杠压缩电报体（${matches.join("、")}），请拆分为独立行写清改前值、改后值与原因`,
  },
  {
    external: true,
    rule: "external_private_ip",
    patterns: [/(?<![a-zA-Z0-9]|\d\.)(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)(?:\.\d{1,3}){2}(?![a-zA-Z0-9]|\.\d)/g],
    accepts: isIPv4,
    buildMessage: () => "对外稿含内网 IP，请移除内部地址，改用对外可读的版本或标识",
  },
];

function compileCustomRule(spec, strict = false) {
  if (!spec || typeof spec.rule !== "string" || !spec.rule.trim() || !Array.isArray(spec.patterns)) return null;
  const patterns = [];
  for (const raw of spec.patterns) {
    try {
      if (raw instanceof RegExp) {
        const flags = raw.flags.includes("g") ? raw.flags : raw.flags + "g";
        patterns.push(new RegExp(raw.source, flags));
      } else if (typeof raw === "string" && raw) {
        patterns.push(new RegExp(raw, "g"));
      } else if (raw && typeof raw.source === "string" && raw.source) {
        const rawFlags = typeof raw.flags === "string" ? raw.flags : "";
        const flags = rawFlags.includes("g") ? rawFlags : rawFlags + "g";
        patterns.push(new RegExp(raw.source, flags));
      } else if (strict) {
        throw new Error("校验规则的匹配表达式必须为字符串或带 source 的对象");
      }
    } catch (error) {
      if (strict) throw error;
    }
  }
  if (!patterns.length) return null;
  const template = typeof spec.messageTemplate === "string" && spec.messageTemplate.trim()
    ? spec.messageTemplate
    : `${spec.label || spec.rule}（{matches}）`;
  return {
    rule: spec.rule.trim(),
    label: typeof spec.label === "string" ? spec.label : spec.rule.trim(),
    severity: spec.severity === "warning" ? "warning" : "error",
    external: Boolean(spec.external),
    patterns,
    accepts: spec.ipCheck ? isIPv4 : undefined,
    buildMessage: (matches) => template.replaceAll("{matches}", matches.join("、")),
  };
}

export function loadCompanyDocLintConfig(companyDir) {
  const defaults = { rules: [], maxChars: null, enforceMaxChars: false, externalHint: null };
  if (!companyDir) return defaults;
  const file = path.join(companyDir, "doc-lint.rules.json");
  try {
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return defaults;
    if (!entry.isFile()) throw new Error("配置必须是普通文件");
    const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (!Array.isArray(raw?.rules)) throw new Error("缺少 rules 数组");
    const rules = raw.rules.map((spec, i) => {
      const rule = compileCustomRule(spec, true);
      if (!rule) throw new Error(`第 ${i + 1} 项缺少规则名或匹配表达式`);
      return rule;
    });
    const maxChars = Number.isInteger(raw?.maxChars) && raw.maxChars > 0 ? raw.maxChars : null;
    const enforceMaxChars = raw?.enforceMaxChars === true;
    const externalHint = typeof raw?.externalHint === "string" && raw.externalHint.trim() ? raw.externalHint.trim() : null;
    return { rules, maxChars, enforceMaxChars, externalHint };
  } catch (error) {
    return { ...defaults, error: `公司文档规则加载失败：${error.message}` };
  }
}

function loadCompanyRoleIdPattern(companyDir) {
  if (!companyDir) return null;
  const rolesDir = path.join(companyDir, "roles");
  try {
    const stat = fs.lstatSync(rolesDir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return null;
    const ids = fs.readdirSync(rolesDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory() && /^[a-z0-9]+-[a-z0-9-]+$/.test(ent.name))
      .map((ent) => ent.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return ids.length ? new RegExp(`(?<![A-Za-z0-9_-])(?:${ids.join("|")})(?![A-Za-z0-9_-])`, "g") : null;
  } catch {
    return null;
  }
}

function mergeRules(baseRules, extraSpecs = []) {
  const compiled = extraSpecs
    .map((spec) => (typeof spec?.buildMessage === "function" ? spec : compileCustomRule(spec)))
    .filter(Boolean);
  if (!compiled.length) return baseRules;
  const merged = baseRules.map((r) => ({ ...r, patterns: [...r.patterns] }));
  const indexByName = new Map(merged.map((r, i) => [r.rule, i]));
  for (const ext of compiled) {
    if (indexByName.has(ext.rule)) {
      const idx = indexByName.get(ext.rule);
      const existing = merged[idx];
      if (ext.replace) {
        merged[idx] = ext;
      } else {
        existing.patterns = [...existing.patterns, ...ext.patterns];
        if (ext.buildMessage) existing.buildMessage = ext.buildMessage;
        if (ext.severity) existing.severity = ext.severity;
      }
    } else {
      indexByName.set(ext.rule, merged.length);
      merged.push(ext);
    }
  }
  return merged;
}

function maskUrls(text) {
  return text.replace(URL_RE, (m) => m.replace(/[^\r\n]/g, " "));
}

export function lintDoc(
  content,
  { maxChars = null, allowLong = false, external = false, companyDir = null, extraRules = [], profile = null } = {}
) {
  const normalizedProfile = profile === null || profile === undefined || profile === ""
    ? null
    : String(profile).trim();
  if (normalizedProfile !== null && !DOC_LINT_PROFILES.has(normalizedProfile)) {
    throw new Error(`无效的 --profile 值: ${profile}（仅支持 proposal | repo-doc）`);
  }
  const rawText = typeof content === "string" ? content : String(content ?? "");
  const companyCfg = loadCompanyDocLintConfig(companyDir);
  const explicitMaxChars = maxChars !== null && maxChars !== undefined;
  const rawMax = maxChars ?? companyCfg.maxChars ?? DEFAULT_DOC_MAX_CHARS;
  const effectiveMax = Number.isFinite(Number(rawMax)) && Number(rawMax) > 0
    ? Math.floor(Number(rawMax))
    : DEFAULT_DOC_MAX_CHARS;
  const shouldEnforceMax = !allowLong && (explicitMaxChars || companyCfg.enforceMaxChars);
  const nonWsChars = [...rawText.replace(/\s+/g, "")].length;

  const errors = [];
  const warnings = [];
  if (companyCfg.error) errors.push({
    rule: "doc_lint_config", severity: "error", line: 1, matches: [], message: companyCfg.error,
  });

  if (nonWsChars === 0) {
    errors.push({
      rule: "doc_empty",
      severity: "error",
      line: 1,
      matches: [],
      message: "文档正文为空，禁止发布",
    });
  } else if (nonWsChars > effectiveMax) {
    const issue = {
      rule: "doc_length_bloat",
      severity: shouldEnforceMax ? "error" : "warning",
      line: 1,
      matches: [`${nonWsChars}/${effectiveMax}`],
      message: shouldEnforceMax
        ? `正文超长膨胀：共 ${nonWsChars} 非空字符，超过阈值 ${effectiveMax}（面向人读应精简；如确需长文请显式传 --allow-long）`
        : allowLong
          ? `正文 ${nonWsChars} 非空字符超过阈值 ${effectiveMax}（已传 --allow-long 降级为告警）`
          : `正文 ${nonWsChars} 非空字符超过参考长度 ${effectiveMax}（默认仅作软提醒，不阻断；请确认主干清晰且细节已沉底或拆原件）`,
    };
    if (shouldEnforceMax) errors.push(issue);
    else warnings.push(issue);
  }

  const profileRules = [];
  if (normalizedProfile === "repo-doc") {
    const privateDirPatterns = [REPO_DOC_PRIVATE_DIR_RE];
    const companyBase = companyDir ? path.basename(path.resolve(companyDir)) : "";
    if (companyBase && companyBase !== "agent-hq" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,}$/.test(companyBase)) {
      privateDirPatterns.push(new RegExp(`(?<![A-Za-z0-9_-])${companyBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_-])`, "g"));
    }
    profileRules.push(
      {
        rule: "repo_doc_private_dir",
        severity: "warning",
        patterns: privateDirPatterns,
        buildMessage: (matches) =>
          `共享代码仓文档疑似混入私有目录或记忆仓引用（${matches.join("、")}），请移除私有上下文并保持自包含`,
      },
      {
        rule: "repo_doc_internal_command",
        severity: "warning",
        patterns: [REPO_DOC_COMMAND_RE],
        buildMessage: (matches) =>
          `共享代码仓文档疑似混入内部协作命令（${matches.join("、")}），请移除或替换为公开命令`,
      },
    );
    const roleIdRe = loadCompanyRoleIdPattern(companyDir);
    if (roleIdRe) {
      profileRules.push({
        rule: "repo_doc_internal_role_id",
        severity: "warning",
        patterns: [roleIdRe],
        buildMessage: (matches) =>
          `共享代码仓文档疑似混入内部岗位 ID（${matches.join("、")}），请改用公开角色说明或移除`,
      });
    }
  }

  const allRules = mergeRules(BUILTIN_RULES, [...companyCfg.rules, ...profileRules, ...(Array.isArray(extraRules) ? extraRules : [])]);
  const rules = allRules.filter((rule) => external || !rule.external);
  const lines = rawText.split(/\r\n|[\r\n]/);
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    if (!lineText) continue;
    const lineNo = i + 1;

    const prose = maskUrls(lineText);
    for (const def of rules) {
      const input = def.external ? lineText : prose;
      const seen = new Set();
      for (const pattern of def.patterns) {
        for (const m of input.matchAll(pattern)) {
          const hit = m[0];
          if (!def.accepts || def.accepts(hit)) seen.add(hit);
        }
      }
      if (seen.size > 0) {
        const matches = [...seen];
        const severity = def.severity ?? "error";
        (severity === "warning" ? warnings : errors).push({
          rule: def.rule,
          severity,
          line: lineNo,
          matches,
          message: def.buildMessage(matches),
        });
      }
    }
  }

  const hasDiagram = DIAGRAM_RE.test(rawText);
  let emittedArchDiagramWarning = false;
  if (!hasDiagram) {
    const archIdx = lines.findIndex((line) => /^#{1,3}\s+.*(?:总体架构|系统架构|架构设计)/.test(line));
    if (archIdx !== -1) {
      emittedArchDiagramWarning = true;
      warnings.push({
        rule: "arch_missing_diagram",
        severity: "warning",
        line: archIdx + 1,
        matches: [lines[archIdx].trim()],
        message: "检测到架构章节，但正文未见飞书画板（<whiteboard>）、Mermaid 或图片；正式技术方案请配一张 ≤8 框的架构图",
      });
    }
  }

  if (normalizedProfile === "proposal") {
    if (!hasDiagram && !emittedArchDiagramWarning) {
      warnings.push({
        rule: "proposal_missing_diagram",
        severity: "warning",
        line: 1,
        matches: [],
        message: "方案稿未见主线流程图（<whiteboard>、Mermaid 或图片），建议先配一张整体流程图标清关键路径与改动位",
      });
    }
    if (nonWsChars > 0 && !PROPOSAL_EVIDENCE_RE.test(rawText)) {
      warnings.push({
        rule: "proposal_missing_evidence_boundary",
        severity: "warning",
        line: 1,
        matches: [],
        message: "方案稿未见验证或证据边界关键词（如实测/估算/推测/未验证/边界/版本/commit/适用范围），请标注结论依据与适用边界",
      });
    }
  }

  return {
    ok: errors.length === 0,
    nonWsChars,
    maxChars: effectiveMax,
    allowLong: Boolean(allowLong),
    external: Boolean(external),
    profile: normalizedProfile,
    externalHint: companyCfg.externalHint,
    errors,
    warnings,
  };
}

export function formatDocLintReport(result, { source = "" } = {}) {
  const head = `${result.ok ? "PASS" : "BLOCKED"} | 非空字符=${result.nonWsChars}/${result.maxChars}${
    source ? ` | 来源=${source}` : ""
  }`;
  const lines = [head];
  for (const err of result.errors || []) {
    lines.push(`[ERROR][L${err.line}][${err.rule}] ${err.message}`);
  }
  for (const warn of result.warnings || []) {
    lines.push(`[WARN][L${warn.line}][${warn.rule}] ${warn.message}`);
  }
  if (result.ok) {
    lines.push(result.warnings?.some((issue) => issue.rule === "doc_length_bloat")
      ? "格式与脱敏底线通过（含告警）。注意：本工具不检语义通顺，超长稿应提炼主干后再发给决策者。"
      : "格式与脱敏底线通过（未命中已配置的脱敏规则）。注意：本工具不检语义通顺，发前须自查表达是否清晰直白。");
    if (!result.external) {
      lines.push(result.externalHint || "若为对外共享文档，请加 --external 校验内网 IP 与公司自定义对外脱敏规则。");
    }
  }
  return lines.join("\n");
}
