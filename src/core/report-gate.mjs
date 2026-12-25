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

export const DEFAULT_REPORT_MAX_CHARS = 4000;
export const DEFAULT_REPORT_MAX_LINES = 90;

export function resolveReportLimits(companyConfig, maxChars, maxLines) {
  const cfgChars = Number(companyConfig?.reportGate?.maxChars);
  const cfgLines = Number(companyConfig?.reportGate?.maxLines);
  return {
    effectiveMaxChars: maxChars ?? (Number.isInteger(cfgChars) && cfgChars > 0 ? cfgChars : DEFAULT_REPORT_MAX_CHARS),
    effectiveMaxLines: maxLines ?? (Number.isInteger(cfgLines) && cfgLines > 0 ? cfgLines : DEFAULT_REPORT_MAX_LINES),
  };
}

function formatOmissionMarker(omittedChars, omittedLines) {
  if (omittedChars > 0 && omittedLines > 0) {
    return `…（已省略 ${omittedChars} 字/${omittedLines} 行，完整内容见原件）…`;
  }
  if (omittedLines > 0) {
    return `…（已省略 ${omittedLines} 行，完整内容见原件）…`;
  }
  return `…（已省略 ${omittedChars} 字，完整内容见原件）…`;
}

function compactHeadTail(chars, maxChars) {
  if (maxChars <= 0) return "";
  if (chars.length <= maxChars) return chars.join("");
  if (maxChars === 1) return chars[0];
  if (maxChars === 2) return chars[0] + chars.at(-1);
  const avail = maxChars - 1;
  const headLen = Math.min(avail - 1, Math.max(1, Math.ceil(avail * 0.6)));
  const tailLen = avail - headLen;
  return `${chars.slice(0, headLen).join("")}…${chars.slice(chars.length - tailLen).join("")}`;
}

function clipReportBodyHeadTail(body, maxChars, maxLines) {
  const text = String(body ?? "");
  const codePoints = [...text];
  const lines = text.split("\n");
  if (codePoints.length <= maxChars && lines.length <= maxLines) return text;
  if (maxChars <= 0 || maxLines <= 0) return "";

  const totalChars = codePoints.length;
  const totalLines = lines.length;
  const maxMarkerLen = [...formatOmissionMarker(totalChars, totalLines)].length;

  const fitSingleLine = () => {
    const flat = [...text.replace(/\n+/g, " ").replace(/ {2,}/g, " ").trim()];
    if (flat.length <= maxChars) return flat.join("");
    if (maxChars < maxMarkerLen + 2) return compactHeadTail(flat, maxChars);
    const avail = maxChars - maxMarkerLen;
    const headLen = Math.min(avail - 1, Math.max(1, Math.ceil(avail * 0.6)));
    const tailLen = avail - headLen;
    const head = flat.slice(0, headLen).join("").trimEnd() || flat[0];
    const tail = flat.slice(flat.length - tailLen).join("").trimStart() || flat.at(-1);
    const omittedChars = Math.max(1, totalChars - [...head].length - [...tail].length);
    const omittedLines = Math.max(0, totalLines - 1);
    const marker = formatOmissionMarker(omittedChars, omittedLines);
    const out = `${head}${marker}${tail}`;
    return [...out].length <= maxChars ? out : compactHeadTail(flat, maxChars);
  };

  if (maxLines === 1) return fitSingleLine();

  if (maxLines === 2) {
    const firstLine = [...lines[0].trim()];
    const lastLine = [...(lines.at(-1) || "").trim()];
    const hasDistinctEnds = totalLines >= 2 && firstLine.length > 0 && lastLine.length > 0;
    // Reserve 1 char for '\n' between line 1 and line 2.
    const availTotal = maxChars - 1 - maxMarkerLen;
    if (availTotal < 2) {
      if (maxChars >= 4 && hasDistinctEnds) {
        const compactAvail = maxChars - 2; // '\n' + '…'
        const hShare = Math.min(compactAvail - 1, Math.max(1, Math.floor(compactAvail * 0.55)));
        const tShare = compactAvail - hShare;
        let hLen;
        let tLen;
        if (firstLine.length <= hShare) {
          hLen = firstLine.length;
          tLen = Math.min(lastLine.length, compactAvail - hLen);
        } else if (lastLine.length <= tShare) {
          tLen = lastLine.length;
          hLen = Math.min(firstLine.length, compactAvail - tLen);
        } else {
          hLen = hShare;
          tLen = tShare;
        }
        const head = firstLine.slice(0, hLen).join("").trimEnd() || firstLine[0];
        const tail = lastLine.slice(lastLine.length - tLen).join("").trimStart() || lastLine.at(-1);
        return `${head}\n…${tail}`;
      }
      return fitSingleLine();
    }

    let head;
    let tail;
    let omittedLines = Math.max(0, totalLines - 2);
    if (hasDistinctEnds) {
      const hShare = Math.min(availTotal - 1, Math.max(1, Math.floor(availTotal * 0.55)));
      const tShare = availTotal - hShare;
      let hLen;
      let tLen;
      if (firstLine.length <= hShare) {
        hLen = firstLine.length;
        tLen = Math.min(lastLine.length, availTotal - hLen);
      } else if (lastLine.length <= tShare) {
        tLen = lastLine.length;
        hLen = Math.min(firstLine.length, availTotal - tLen);
      } else {
        hLen = hShare;
        tLen = tShare;
      }
      head = firstLine.slice(0, hLen).join("").trimEnd() || firstLine[0];
      tail = lastLine.slice(lastLine.length - tLen).join("").trimStart() || lastLine.at(-1);
    } else {
      const flat = [...text.replace(/\n+/g, " ").replace(/ {2,}/g, " ").trim()];
      if (flat.length <= maxChars) return flat.join("");
      const hLen = Math.min(availTotal - 1, Math.max(1, Math.floor(availTotal * 0.55)));
      const tLen = availTotal - hLen;
      head = flat.slice(0, hLen).join("").trimEnd() || flat[0];
      tail = flat.slice(flat.length - tLen).join("").trimStart() || flat.at(-1);
    }
    const omittedChars = Math.max(0, totalChars - [...head].length - [...tail].length);
    const marker = formatOmissionMarker(
      omittedChars === 0 && omittedLines === 0 ? 1 : omittedChars,
      omittedLines
    );
    const out = `${head}\n${marker}${tail}`;
    return [...out].length <= maxChars && out.split("\n").length <= 2 ? out : fitSingleLine();
  }

  // maxLines >= 3: head lines + standalone marker line + tail lines.
  const overhead = maxMarkerLen + 2; // 2 newlines around marker line
  if (maxChars < overhead + 2) {
    const flat = [...text.replace(/\n+/g, " ").replace(/ {2,}/g, " ").trim()];
    return compactHeadTail(flat, maxChars);
  }

  let headLines = [];
  let tailLines = [];
  if (totalLines > maxLines) {
    const lineBudget = maxLines - 1;
    const headLineCount = Math.max(1, Math.ceil(lineBudget * 0.7));
    const tailLineCount = Math.max(1, lineBudget - headLineCount);
    headLines = lines.slice(0, headLineCount);
    tailLines = lines.slice(totalLines - tailLineCount);
  } else if (totalLines >= 2) {
    const mid = Math.max(1, Math.min(totalLines - 1, Math.ceil(totalLines * 0.6)));
    headLines = lines.slice(0, mid);
    tailLines = lines.slice(mid);
  }

  const availChars = maxChars - overhead;
  let headText;
  let tailText;
  let omittedLines;
  if (headLines.length || tailLines.length) {
    const rawHead = headLines.join("\n");
    const rawTail = tailLines.join("\n");
    const hChars = [...rawHead];
    const tChars = [...rawTail];
    if (hChars.length + tChars.length <= availChars) {
      headText = rawHead;
      tailText = rawTail;
    } else {
      const hShare = Math.min(availChars - 1, Math.max(1, Math.floor(availChars * 0.7)));
      const tShare = availChars - hShare;
      let keptHead;
      let keptTail;
      if (hChars.length <= hShare) {
        keptHead = hChars.length;
        keptTail = Math.min(tChars.length, availChars - keptHead);
      } else if (tChars.length <= tShare) {
        keptTail = tChars.length;
        keptHead = Math.min(hChars.length, availChars - keptTail);
      } else {
        keptHead = hShare;
        keptTail = tShare;
      }
      headText = hChars.slice(0, keptHead).join("").trimEnd();
      tailText = tChars.slice(tChars.length - keptTail).join("").trimStart();
    }
    const keptHeadLines = headText ? headText.split("\n").length : 0;
    const keptTailLines = tailText ? tailText.split("\n").length : 0;
    omittedLines = Math.max(0, totalLines - keptHeadLines - keptTailLines);
  } else {
    const hShare = Math.min(availChars - 1, Math.max(1, Math.floor(availChars * 0.7)));
    const tShare = availChars - hShare;
    headText = codePoints.slice(0, hShare).join("").trimEnd();
    tailText = codePoints.slice(codePoints.length - tShare).join("").trimStart();
    omittedLines = 0;
  }

  const omittedChars = Math.max(0, totalChars - [...headText].length - [...tailText].length);
  if (omittedChars === 0 && omittedLines === 0) {
    const joined = `${headText}\n${tailText}`.trim();
    if ([...joined].length <= maxChars && joined.split("\n").length <= maxLines) return joined;
  }
  const marker = formatOmissionMarker(omittedChars, omittedLines);
  const keptHeadLines = headText ? headText.split("\n").length : 0;
  const keptTailLines = tailText ? tailText.split("\n").length : 0;
  if (keptHeadLines + 1 + keptTailLines <= maxLines) {
    const out = `${headText}\n${marker}\n${tailText}`.trim();
    if ([...out].length <= maxChars && out.split("\n").length <= maxLines) return out;
  }
  const inlineOut = `${headText}\n${marker}${tailText}`.trim();
  if ([...inlineOut].length <= maxChars && inlineOut.split("\n").length <= maxLines) return inlineOut;
  const flat = [...text.replace(/\n+/g, " ").replace(/ {2,}/g, " ").trim()];
  return compactHeadTail(flat, maxChars);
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

const CEO_NO_ASK_FENCED = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const CEO_NO_ASK_INLINE = /`[^`\r\n]*`/g;
const CEO_NO_ASK_QUOTE_LINE = /^[ \t]*>.*$/gm;
const CEO_ALREADY_DECIDED_RE = /确认卡已发|已(?:为您|给您)?发了一张[^。\n]*确认卡|已发起[^。\n]*决策|请在上方确认卡片/;
const CEO_NEGATED_META_RE = /不再问您(?:点头|要不要)|无需您点头|没问您|禁(?:止)?(?:反问|问您点头)|问您点头[，,]?(?:真正高危|反而)|不再反问|不是反问/;
// Exempt genuine hard red-lines, destructive actions, external-facing replies, and paid choices.
const CEO_REDLINE_EXEMPT_RE = /生产集群|生产服务|线上生产|线上服务|线上共享|合入主干|合并主干|主干[并和]?(?:平稳)?升级|平稳升级|平稳重启|正式发布|外群|重要群|群里[^。\n]{0,12}(?:直接回|发送)|(?:飞书\s*)?APK|安装包|删除|删掉|清盘|清除|卸载|重装|物理重启|直接重启|硬重启|购买|付款|花钱|付费|下单/i;
// Exempt real owner-preference scheduling or explicit A-vs-B /拍板 choices with word boundaries.
const CEO_CHOICE_EXEMPT_RE = /几点.*最方便|什么时候.*最方便|选\s*\*?\*?A\*?\*?\s*还是\s*\*?\*?B|(?:^|[\s（(*\-•])A[\s：:]+[\s\S]{4,80}(?:^|[\s（(*\-•])B[\s：:]+|您怎么拍板|只需要拍板|只需要定/;
const CEO_DEFERRAL_PATTERNS = [
  /您看[^。\n]{0,36}(?:要不要|是否要|是否直接)/,
  /您看[^。\n]{0,60}(?:行不行|对不对路|准不准|合不合适|改薄吗|拉齐[？?]?|安排[^。\n]{0,20}吗[？?]?)/,
  /(?:您|如果(?:您)?)[^。\n]{0,12}(?:点个?头|说一声|认可|不反对)[，,\s]*我?(?:就|立刻|马上|顺手|先)/,
  /(?<![（(]|以及)(?:要不要(?:我)?(?:直接|先|顺手|帮您|一并|一起)|(?:需不需要|需要我)(?:直接|先|顺手|帮您|一并|一起))/,
  /您要(?:清掉|解决|处理|同步|修复|补齐|办完|改掉|清理)[^。\n]{0,24}的话[，,\s]*我(?:就|先|直接|马上|立刻|把)/,
  /如果您(?:想|要|定下来|觉得可以)[^。\n]{0,28}[，,]\s*(?:告诉我一声)?我(?:就|马上|立刻|先|直接)[^。\n]{0,20}(?:？|\?|吗|行不行|要不要)/,
  /顺手(?:先)?(?:帮您|查|补|加|清|改|办)[^。\n]{0,28}(?:吗|要不要|行不行|？|\?)/,
];

export const CEO_NO_ASK_RETRY_PROMPT =
  "[系统自检提醒] 你上一条回复结尾命中了权限内分内事反问/征询句式。若该事项未触及绝对红线（未授权线上生产/主干合入升级/外群正式回复/发飞书 APK/删数据/真实选型取舍），请现在直接办完或派单，再仅用结果回复老板；若确属红线需要老板拍板，请改走 `co decide` 后再简短告知。仅重试这一次。";

export const CEO_NO_ASK_EDIT_HINT =
  "末尾含权限内分内事反问/征询句式，请改写为客观陈述「当前状态与下一步安排」，不留征询老板要不要办的问句";

export function detectCeoTrailingAsk(content, { hasDecision = false } = {}) {
  if (hasDecision) return { hit: false, reason: "has_decision" };
  const raw = String(content || "");
  if (!raw.trim()) return { hit: false, reason: "empty" };
  const cleaned = raw.replace(CEO_NO_ASK_FENCED, "").replace(CEO_NO_ASK_QUOTE_LINE, "").replace(CEO_NO_ASK_INLINE, " ");
  const nonEmptyLines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && l !== "---");
  if (!nonEmptyLines.length) return { hit: false, reason: "empty" };
  const rawParas = cleaned.trim().split(/\n\s*\n+/).map((p) => p.trim()).filter((p) => p && p !== "---");
  const lastPara = rawParas.at(-1) || "";
  const tailLines = nonEmptyLines.slice(-2).join("\n");
  const tail = lastPara.length <= 260 ? lastPara : tailLines.slice(-260);
  if (CEO_ALREADY_DECIDED_RE.test(cleaned)) return { hit: false, reason: "already_decided" };
  if (CEO_NEGATED_META_RE.test(tail)) return { hit: false, reason: "negated_meta" };
  if (CEO_REDLINE_EXEMPT_RE.test(tail)) return { hit: false, reason: "redline_exempt" };
  if (CEO_CHOICE_EXEMPT_RE.test(tail)) return { hit: false, reason: "choice_exempt" };
  for (const pattern of CEO_DEFERRAL_PATTERNS) {
    const match = tail.match(pattern);
    if (match) return { hit: true, reason: "trailing_ask", matched: match[0], tail };
  }
  return { hit: false, reason: "no_match" };
}

export function validateCeoReportContent(content, {
  title = "", paths = null, companyConfig = null, maxChars = null, maxLines = null,
  checkNoAsk = false, hasDecision = false,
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
  const noAsk = checkNoAsk ? detectCeoTrailingAsk(body, { hasDecision }) : null;
  if (noAsk?.hit) {
    violations.push(`末尾含权限内反问/征询句式（${noAsk.matched}）：请先直接办完或派单再报结果，确属红线改走决策卡`);
  }
  return { ok: violations.length === 0, violations, content: prefix + body.trim(), noAskHit: Boolean(noAsk?.hit), noAskMatched: noAsk?.matched || null };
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
  const bodyMaxLines = effectiveMaxLines - (prefix ? 2 : 0);
  const bodyMaxChars = effectiveMaxChars - [...prefix].length;
  const body = clean(content) || brief;
  const clippedBody = clipReportBodyHeadTail(body, bodyMaxChars, bodyMaxLines);
  const clipped = `${prefix}${clippedBody}`.trim();
  const limits = { ...options, maxChars: effectiveMaxChars, maxLines: effectiveMaxLines };
  const checked = validateCeoReportContent(clean(clipped), limits);
  return checked.ok ? checked : validateCeoReportContent(brief.slice(0, effectiveMaxChars), limits);
}
