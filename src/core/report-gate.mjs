import { resolveReadableImageFile } from "./file-guard.mjs";
import { fencedCode, inlineCode, localFileLinkPath, markdownLinks } from "../shared/markdown-links.mjs";

const DEFAULT_REPORT_INTERNAL_TERMS = [
  ["内部编号", /\b(?:task-[a-z0-9]{6,}-[a-z0-9]{4,}|bar-[a-z0-9]{6,}-[a-z0-9]{4,}|run-[a-z0-9]{6,}-[a-z0-9]{4,}|goal-[a-z0-9-]{4,}|dec-[a-z0-9]{6,}-[a-z0-9]{4,})\b/gi, "该事项"],
  ["内部命令", /\bco\s+(?:org|task|ask|mem|session|sync|decide|delegate|batch|barrier|steer|abort|inbox|schedule|self-upgrade|review|report|role|goal)\b/g, "内部操作"],
  ["命令行参数", /(?:^|[\s(`])(--(?:dir|file|title|goal|task|diff|json|mode|verify|soft-timeout|timeout|ref-file|target-file|perspectives|interrupt|queue|force|barrier|async|sync|wake|no-wake)\b)/g, (match, flag) => match.slice(0, -flag.length)],
  ["平台内部术语", /\b(?:stderr|view=lite|live-strip|ceo_inbox|active_session_id|rejectIfDraining)\b/g, "系统记录"],
];

function resolveReportTerms(companyConfig = null) {
  const extra = Array.isArray(companyConfig?.reportGate?.extraTerms) ? companyConfig.reportGate.extraTerms : [];
  if (!extra.length) return DEFAULT_REPORT_INTERNAL_TERMS;
  const compiled = [];
  for (const item of extra) {
    if (!item || typeof item.label !== "string" || typeof item.pattern !== "string" || !item.pattern) continue;
    try {
      const rawFlags = typeof item.flags === "string" ? item.flags : "gi";
      const flags = rawFlags.includes("g") ? rawFlags : rawFlags + "g";
      compiled.push([item.label, new RegExp(item.pattern, flags), typeof item.replacement === "string" ? item.replacement : "该事项"]);
    } catch {
      // Ignore malformed custom regex rules.
    }
  }
  return compiled.length ? [...DEFAULT_REPORT_INTERNAL_TERMS, ...compiled] : DEFAULT_REPORT_INTERNAL_TERMS;
}

function resolveReportLimits(companyConfig, maxChars, maxLines) {
  const cfgChars = Number(companyConfig?.reportGate?.maxChars);
  const cfgLines = Number(companyConfig?.reportGate?.maxLines);
  return {
    effectiveMaxChars: maxChars ?? (Number.isInteger(cfgChars) && cfgChars > 0 ? cfgChars : 4000),
    effectiveMaxLines: maxLines ?? (Number.isInteger(cfgLines) && cfgLines > 0 ? cfgLines : 90),
  };
}

function* reportImages(text, options) {
  // Mask code without shifting offsets, so validation and repair see the same links.
  const mask = (code) => code.replace(/[^\r\n]/g, " ");
  const prose = text.replace(fencedCode, mask).replace(inlineCode, mask);
  const checked = new Map();
  for (const link of markdownLinks(prose, true)) {
    if (!checked.has(link.target)) {
      const error = /^https?:\/\//i.test(link.target) ? null :
        resolveReadableImageFile(localFileLinkPath(link.target, true), { ...options, readContent: false }).error;
      checked.set(link.target, error);
    }
    yield { ...link, error: checked.get(link.target) };
  }
}

export function validateCeoReportContent(content, {
  title = "", paths = null, companyConfig = null, maxChars = null, maxLines = null,
} = {}) {
  const { effectiveMaxChars, effectiveMaxLines } = resolveReportLimits(companyConfig, maxChars, maxLines);
  const termsTable = resolveReportTerms(companyConfig);
  const body = typeof content === "string" ? content : "";
  const heading = String(title || "").trim();
  const prefix = heading ? `**${heading}**\n\n` : "";
  const fullText = prefix + body;
  const violations = [];
  if (!body.trim()) violations.push("汇报正文不能为空");
  const chars = [...fullText].length;
  const lines = fullText.split(/\r\n|[\r\n]/).length;
  if (chars > effectiveMaxChars) violations.push(`全文 ${chars} 字，超过 ${effectiveMaxChars} 字上限`);
  if (lines > effectiveMaxLines) violations.push(`全文 ${lines} 行，超过 ${effectiveMaxLines} 行上限`);
  const source = `${heading}\n${body}`;
  for (const [label, pattern] of termsTable) {
    const terms = new Set(Array.from(source.matchAll(pattern), (m) => m[1] || m[0]));
    if (terms.size) violations.push(`含${label}：${[...terms].join("、")}`);
  }
  const invalid = new Set();
  for (const link of reportImages(source, { paths, companyConfig })) {
    if (link.error && !invalid.has(link.target)) {
      invalid.add(link.target);
      violations.push(`本地图片 ${link.target}：${link.error}`);
    }
  }
  return { ok: violations.length === 0, violations, content: prefix + body.trim() };
}

export function sanitizeCeoReportContent(content, { title = "", maxChars = null, maxLines = null, ...options } = {}) {
  const { effectiveMaxChars, effectiveMaxLines } = resolveReportLimits(options.companyConfig, maxChars, maxLines);
  if (effectiveMaxChars < 1 || effectiveMaxLines < 1) throw new RangeError("汇报至少需要一个字符和一行");
  const termsTable = resolveReportTerms(options.companyConfig);
  const cleanTerms = (value) => {
    // Strip switches left behind by internal commands, including attached values.
    let prose = value.replace(/(^|[\s(`])--[a-z][\w-]*(?:=(?:"[^"\n]*"|'[^'\n]*'|[^\s`，。；！？）)]+))?/gi, "$1");
    for (const [, pattern, replacement] of termsTable) prose = prose.replace(pattern, replacement);
    return prose;
  };
  const clean = (input) => {
    const text = String(input ?? "").replace(/\r\n?/g, "\n");
    let end = 0;
    const parts = [];
    for (const link of reportImages(text, options)) {
      parts.push(cleanTerms(text.slice(end, link.start)));
      if (link.error) parts.push("[已省略不可访问的本地图片]");
      else {
        // A permitted filename may itself contain an internal ID. Encode it without changing the destination.
        const destStart = link.start + 4 + link.label.length;
        let destination = text.slice(destStart, link.end - 1);
        for (const [, pattern] of termsTable) {
          destination = destination.replace(pattern, (term) => [...Buffer.from(term)].map((b) => "%" + b.toString(16).padStart(2, "0")).join(""));
        }
        parts.push(cleanTerms(text.slice(link.start, destStart)), destination, ")");
      }
      end = link.end;
    }
    const result = parts.join("") + cleanTerms(text.slice(end));
    return result.replace(/\n(?:[ \t]*\n){2,}/g, "\n\n").trim();
  };
  const brief = "原始汇报已收到，具体结论待补充。";
  const heading = clean(title).replace(/\s+/g, " ");
  const prefix = heading && effectiveMaxLines >= 3 && [...heading].length + 6 < effectiveMaxChars ? `**${heading}**\n\n` : "";
  const lines = (clean(content) || brief).split("\n").slice(0, effectiveMaxLines - (prefix ? 2 : 0));
  const clipped = [...(prefix + lines.join("\n"))].slice(0, effectiveMaxChars).join("").trim();
  const limits = { ...options, maxChars: effectiveMaxChars, maxLines: effectiveMaxLines };
  const checked = validateCeoReportContent(clean(clipped), limits);
  return checked.ok ? checked : validateCeoReportContent(brief.slice(0, effectiveMaxChars), limits);
}
