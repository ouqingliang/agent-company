import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { companyFiles } from "../shared/company-files.mjs";

const TRIGGER_KEYS = new Set(["triggers", "keywords", "tags"]);
const SCOPE_LIST_KEYS = new Set(["projects", "globs"]);
const ASCII_KEYWORD_RE = /^[a-z0-9._ -]+$/i;
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

function splitTopLevelItems(value, delimiters) {
  const out = [];
  let buf = "";
  let braceDepth = 0;
  let quote = "";
  for (const ch of String(value ?? "")) {
    if (quote) {
      buf += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    if (braceDepth === 0 && delimiters.test(ch)) {
      out.push(buf);
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (buf) out.push(buf);
  return out;
}

function pushUniqueStrings(out, seen, rawItems) {
  for (const item of rawItems) {
    const clean = unquote(item);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
}

function parseScopeInline(key, value, out, seen) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return;
  const inner = trimmed.startsWith("[") && trimmed.endsWith("]")
    ? trimmed.slice(1, -1)
    : trimmed;
  const delim = key === "globs" ? /[,，;；]/ : /[,，、;；|]/;
  pushUniqueStrings(out, seen, splitTopLevelItems(inner, delim));
}

const MAX_BRACE_EXPANSIONS = 32;

function expandSingleBrace(pattern) {
  const results = [pattern];
  const out = [];
  while (results.length && out.length < MAX_BRACE_EXPANSIONS) {
    const cur = results.shift();
    let depth = 0;
    let start = -1;
    let end = -1;
    let hasTopComma = false;
    const parts = [];
    let partStart = 0;
    for (let i = 0; i < cur.length; i++) {
      const ch = cur[i];
      if (ch === "{") {
        if (depth === 0) { start = i; partStart = i + 1; hasTopComma = false; }
        depth++;
      } else if (ch === "," && depth === 1) {
        hasTopComma = true;
        parts.push(cur.slice(partStart, i));
        partStart = i + 1;
      } else if (ch === "}" && depth > 0) {
        depth--;
        if (depth === 0) {
          end = i;
          if (hasTopComma) {
            parts.push(cur.slice(partStart, i));
            break;
          }
          start = -1;
          end = -1;
          parts.length = 0;
        }
      }
    }
    if (start >= 0 && end > start && parts.length > 0) {
      const prefix = cur.slice(0, start);
      const suffix = cur.slice(end + 1);
      for (const p of parts) {
        if (results.length + out.length >= MAX_BRACE_EXPANSIONS) break;
        results.push(`${prefix}${p}${suffix}`);
      }
    } else {
      out.push(cur);
    }
  }
  return out;
}

// Linear-time wildcard matcher for a single path segment (no RegExp, zero ReDoS risk).
function matchSegmentWildcard(pat, text) {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pat.length && (pat[pi] === "?" || pat[pi] === text[ti])) {
      pi++;
      ti++;
    } else if (pi < pat.length && pat[pi] === "*") {
      starIdx = pi;
      matchIdx = ti;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === "*") pi++;
  return pi === pat.length;
}

// Iterative segment matcher supporting `**`, `*`, `?` in O(P * S) time (zero backtracking).
function matchNormalizedSegments(patSegs, pathSegs, anchored) {
  const m = patSegs.length;
  const n = pathSegs.length;
  const dp = new Uint8Array((m + 1) * (n + 1));
  const idx = (i, j) => i * (n + 1) + j;
  if (anchored) {
    dp[idx(0, 0)] = 1;
  } else {
    for (let j = 0; j <= n; j++) dp[idx(0, j)] = 1;
  }
  for (let i = 1; i <= m; i++) {
    const p = patSegs[i - 1];
    if (p === "**") {
      for (let j = 0; j <= n; j++) {
        dp[idx(i, j)] = dp[idx(i - 1, j)] || (j > 0 && dp[idx(i, j - 1)]) ? 1 : 0;
      }
    } else {
      for (let j = 1; j <= n; j++) {
        dp[idx(i, j)] = dp[idx(i - 1, j - 1)] && matchSegmentWildcard(p, pathSegs[j - 1]) ? 1 : 0;
      }
    }
  }
  return dp[idx(m, n)] === 1;
}

function normalizeScopeCandidate(raw) {
  const s = String(raw || "").replace(/\\/g, "/").trim();
  if (!s || s.includes("\0")) return null;
  const norm = path.posix.normalize(s).replace(/\/+$/, "");
  if (!norm || norm === ".") return null;
  const segs = norm.split("/");
  if (segs.includes("..")) return null;
  return norm;
}

function matchesGlobPattern(rawPattern, candidateNorm) {
  const expanded = expandSingleBrace(String(rawPattern || "").replace(/\\/g, "/").trim());
  const candAnchored = candidateNorm.startsWith("/");
  const candSegs = candidateNorm.replace(/^\/+/, "").split("/").filter(Boolean);
  for (const patRaw of expanded) {
    if (!patRaw || patRaw.includes("\0")) continue;
    const anchored = patRaw.startsWith("/");
    const patNorm = path.posix.normalize(patRaw).replace(/^\.\//, "").replace(/\/+$/, "");
    if (!patNorm || patNorm === ".") continue;
    const patSegs = patNorm.replace(/^\/+/, "").split("/").filter(Boolean);
    if (patSegs.includes("..")) continue;
    if (anchored && !candAnchored) continue;
    if (matchNormalizedSegments(patSegs, candSegs, anchored)) return true;
  }
  return false;
}

export function matchesSkillScope(skill, { projectSlug = "", filePaths = [], cwd = "" } = {}) {
  const projects = Array.isArray(skill?.projects) ? skill.projects.filter(Boolean) : [];
  const globs = Array.isArray(skill?.globs) ? skill.globs.filter(Boolean) : [];
  if (!projects.length && !globs.length) return true;

  if (projects.length > 0) {
    const current = String(projectSlug || "").trim().toLowerCase();
    if (!current) return false;
    const matchedProject = projects.some((p) => {
      const target = String(p).trim().toLowerCase();
      return target === "*" || target === current;
    });
    if (!matchedProject) return false;
  }

  if (globs.length > 0) {
    const rawPaths = Array.isArray(filePaths) ? filePaths : (filePaths ? [filePaths] : []);
    const candidates = [...rawPaths, ...(cwd ? [cwd] : [])]
      .map(normalizeScopeCandidate)
      .filter(Boolean);
    if (!candidates.length) return false;
    const matchedGlob = candidates.some((candidate) => globs.some((pat) => matchesGlobPattern(pat, candidate)));
    if (!matchedGlob) return false;
  }

  return true;
}

function* skillLines(file) {
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(2048);
  const decoder = new StringDecoder("utf8");
  let rest = "";
  try {
    for (let n; (n = fs.readSync(fd, buf)) > 0;) {
      const lines = (rest + decoder.write(buf.subarray(0, n))).split("\n");
      rest = lines.pop();
      yield* lines;
    }
    yield rest + decoder.end();
  } finally {
    fs.closeSync(fd);
  }
}

function unquote(value) {
  const s = String(value ?? "").trim();
  const match = s.match(/^(["'])(.*)\1$/);
  return (match ? match[2] : s).replace(/\s+/g, " ").trim();
}

function pushTriggers(out, seen, rawItems) {
  for (const item of rawItems) {
    const clean = unquote(item);
    if (clean.length < 2) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
}

function parseTriggerInline(value, out, seen) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return;
  const inner = trimmed.startsWith("[") && trimmed.endsWith("]")
    ? trimmed.slice(1, -1)
    : trimmed;
  pushTriggers(out, seen, inner.split(/[,，、;；|]/));
}

function extractFallbackTriggers(triggerText) {
  const cleaned = String(triggerText || "")
    .replace(/用完即放.*$/g, "")
    .replace(/(?:前|时)?(?:按需)?加载.*$/g, "")
    .trim();
  if (!cleaned) return [];
  const out = [];
  const seen = new Set();
  for (const clause of cleaned.split(/[、，,/|；;或及与]/)) {
    const item = unquote(clause);
    if (item.length >= 2 && item.length <= 16) {
      const key = item.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(item);
      }
    }
  }
  return out;
}

export function readSkillMetadata(file) {
  const defaultName = path.basename(path.dirname(file));
  const fields = { name: defaultName, description: "", trigger: "", triggers: [], projects: [], globs: [] };
  const seenTriggers = new Set();
  const seenScope = { projects: new Set(), globs: new Set() };
  let header = false;
  let inListKey = null;

  for (const raw of skillLines(file)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!header) {
      if (trimmed !== "---") {
        return {
          ...fields,
          description: trimmed.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim(),
        };
      }
      header = true;
      continue;
    }
    if (trimmed === "---") return fields;

    const listMatch = inListKey ? raw.match(/^[ \t]+-\s*(.+)$/) : null;
    if (listMatch) {
      if (SCOPE_LIST_KEYS.has(inListKey)) {
        pushUniqueStrings(fields[inListKey], seenScope[inListKey], [listMatch[1]]);
      } else {
        parseTriggerInline(listMatch[1], fields.triggers, seenTriggers);
      }
      continue;
    }

    const kvMatch = raw.trimEnd().match(/^([a-zA-Z0-9_-]+):[ \t]*(.*)$/);
    if (!kvMatch) {
      inListKey = null;
      continue;
    }
    const key = kvMatch[1].toLowerCase();
    const val = kvMatch[2].trim();
    if (TRIGGER_KEYS.has(key)) {
      if (!val) {
        inListKey = key;
      } else {
        inListKey = null;
        parseTriggerInline(val, fields.triggers, seenTriggers);
      }
      continue;
    }
    if (SCOPE_LIST_KEYS.has(key)) {
      if (!val) {
        inListKey = key;
      } else {
        inListKey = null;
        parseScopeInline(key, val, fields[key], seenScope[key]);
      }
      continue;
    }
    inListKey = null;
    if (key === "name" || key === "description" || key === "trigger") {
      const cleanVal = unquote(val);
      if (cleanVal) fields[key] = cleanVal;
    }
  }
  return { name: defaultName, description: "", trigger: "", triggers: [], projects: [], globs: [] };
}

export function loadSkillCatalog(companyDir) {
  if (!companyDir) return [];
  const files = companyFiles(path.resolve(companyDir, "skills"), "*/SKILL.md")
    .map((file) => path.dirname(file))
    .sort();
  const catalog = [];
  for (const dir of files) {
    const file = path.join(dir, "SKILL.md");
    try {
      const meta = readSkillMetadata(file);
      catalog.push({ ...meta, file });
    } catch (err) {
      if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(err.code)) continue;
      throw err;
    }
  }
  return catalog;
}

function clipText(text, maxLen) {
  const s = String(text || "");
  if (maxLen < 1) return "";
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function positiveLimit(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : Infinity;
}

export function loadProgressiveSkillsIndex(
  companyDir,
  { maxChars, maxSkills, maxEntryChars, compact = false } = {}
) {
  if (!companyDir) return "";
  const catalog = loadSkillCatalog(companyDir);
  if (!catalog.length) return "";
  const charCap = positiveLimit(maxChars);
  const entryCap = positiveLimit(maxEntryChars);
  const skillCap = positiveLimit(maxSkills);
  const boundedChars = Number.isFinite(charCap);
  let text = "## 可用技能索引（按需挂载，不注正文）";
  if (compact) text += `\n目录 \`${path.resolve(companyDir, "skills")}\`，按下列目录名读取对应 SKILL.md。`;
  const omitted = (count) => (count ? `\n… 已省略 ${count} 项技能` : "");
  let shown = 0;

  for (const skill of catalog) {
    if (shown >= skillCap) break;
    const dir = path.basename(path.dirname(skill.file));
    const label = compact
      ? `\n- \`${skill.name}\`${dir === skill.name ? "" : ` (\`${dir}\`)`}: `
      : `\n- \`${skill.name}\` (\`${skill.file}\`): `;
    const entryBudget = boundedChars
      ? Math.min(charCap - text.length - label.length - omitted(catalog.length - shown - 1).length, entryCap)
      : entryCap;
    if (boundedChars && entryBudget < 1) break;
    let summary = skill.description;
    if (skill.triggers.length > 0) {
      const trigTag = ` [触发: ${skill.triggers.join("/")}]`;
      const fullSummary = summary ? `${summary}${trigTag}` : trigTag.trim();
      if (fullSummary.length <= entryBudget) {
        summary = fullSummary;
      } else {
        const descBudget = entryBudget - trigTag.length;
        if (descBudget >= 8) summary = `${clipText(skill.description, descBudget)}${trigTag}`;
      }
    }
    text += label + clipText(summary, entryBudget);
    shown++;
  }
  const footer = omitted(catalog.length - shown);
  if (!shown && boundedChars && text.length + footer.length > charCap) return footer.trim().slice(0, charCap);
  return text + footer;
}

export function loadPromptSkillsIndex(companyDir, options = {}) {
  return loadProgressiveSkillsIndex(companyDir, { ...options, compact: true });
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesKeyword(haystackLower, kw) {
  const k = String(kw || "").trim().toLowerCase();
  if (k.length < 2) return false;
  if (ASCII_KEYWORD_RE.test(k)) {
    const re = new RegExp(`(?<![a-z0-9_])${escapeRegex(k)}(?![a-z0-9_])`, "i");
    return re.test(haystackLower);
  }
  return haystackLower.includes(k);
}

export function matchSkillsForText(
  companyDir,
  text = "",
  { actionTags = [], maxSkills, projectSlug = "", filePaths = [], cwd = "" } = {}
) {
  const tags = Array.isArray(actionTags) ? actionTags : [actionTags];
  const haystack = [text, ...tags].map((s) => String(s ?? "").trim()).filter(Boolean).join("\n");
  if (!haystack) return [];
  const skillCap = positiveLimit(maxSkills);
  const haystackLower = haystack.toLowerCase();

  const matches = [];
  for (const skill of loadSkillCatalog(companyDir)) {
    if (!matchesSkillScope(skill, { projectSlug, filePaths, cwd })) continue;
    let score = 0;
    const matchedTriggers = [];
    const seenMatched = new Set();
    if (matchesKeyword(haystackLower, skill.name)) {
      score += 10;
      seenMatched.add(skill.name.toLowerCase());
      matchedTriggers.push(skill.name);
    }
    const candidates = skill.triggers.length > 0 ? skill.triggers : extractFallbackTriggers(skill.trigger);
    for (const kw of candidates) {
      const clean = String(kw || "").trim();
      const key = clean.toLowerCase();
      if (!clean || seenMatched.has(key)) continue;
      if (matchesKeyword(haystackLower, clean)) {
        seenMatched.add(key);
        matchedTriggers.push(clean);
        score += 3 + Math.min(clean.length, 6) * 0.1;
      }
    }
    if (score > 0) {
      matches.push({ ...skill, matchedTriggers, score });
    }
  }

  matches.sort((a, b) => (b.score - a.score) || a.name.localeCompare(b.name));
  return Number.isFinite(skillCap) ? matches.slice(0, skillCap) : matches;
}

export function loadOnDemandSkillContext(
  companyDir,
  {
    text = "",
    actionTags = [],
    maxSkills,
    maxChars,
    maxCharsPerSkill,
    maxTotalChars,
    projectSlug = "",
    filePaths = [],
    cwd = "",
  } = {}
) {
  const matched = matchSkillsForText(companyDir, text, { actionTags, maxSkills, projectSlug, filePaths, cwd });
  if (!matched.length) {
    return { matched: [], mountedSkills: [], promptSection: "" };
  }
  const perSkillCap = positiveLimit(maxCharsPerSkill ?? maxChars);
  const totalCap = positiveLimit(maxTotalChars);

  const header = "## 本次任务按需挂载技能（仅本轮生效，任务结束即释放，不带入无关任务）";
  const mounted = [];
  const sections = [];
  let usedChars = header.length;

  for (const skill of matched) {
    let raw;
    try {
      raw = fs.readFileSync(skill.file, "utf8");
    } catch (err) {
      if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(err.code)) continue;
      throw err;
    }
    const body = raw
      .replace(FRONTMATTER_RE, "")
      .replace(/\r\n?/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const cardHeader = `### \`${skill.name}\` (\`${skill.file}\`) | 命中: ${skill.matchedTriggers.join("、")}`;
    const remainingTotal = totalCap - usedChars - 2 - cardHeader.length - 1;
    if (remainingTotal < 1) break;

    const bodyLimit = Math.min(perSkillCap, remainingTotal);
    const clipNote = "\n…（完整规范见上述 SKILL.md）";
    let clippedBody = body;
    if (body.length > bodyLimit) {
      clippedBody = bodyLimit > clipNote.length
        ? `${body.slice(0, bodyLimit - clipNote.length).trimEnd()}${clipNote}`
        : clipText(body, bodyLimit);
    }
    const card = clippedBody ? `${cardHeader}\n${clippedBody}` : cardHeader;
    mounted.push(skill);
    sections.push(card);
    usedChars += 2 + card.length;
  }

  if (!sections.length) {
    return { matched: [], mountedSkills: [], promptSection: "" };
  }
  return {
    matched: mounted,
    mountedSkills: mounted.map((s) => ({
      name: s.name,
      file: s.file,
      projects: Array.isArray(s.projects) ? s.projects : [],
      globs: Array.isArray(s.globs) ? s.globs : [],
      matchedTriggers: Array.isArray(s.matchedTriggers) ? s.matchedTriggers : [],
    })),
    promptSection: `${header}\n\n${sections.join("\n\n")}`,
  };
}
