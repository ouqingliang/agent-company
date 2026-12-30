import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { lintDoc } from "../shared/doc-lint.mjs";

export const FEISHU_REPLY_CHANNEL = "feishu_cli";
const SESSION_BINDING_PREFIX = "feishu_reply_session:";
const TASK_BINDING_PREFIX = "feishu_reply_task:";
const SENT_KEY_PREFIX = "feishu_reply_sent:";
const SESSION_BINDING_TTL_MS = 6 * 60 * 60 * 1000;
const FEISHU_MAX_CHARS = 18000;
const THINK_BLOCK_RE = /<(?:think|thought|analysis)>[\s\S]*?<\/(?:think|thought|analysis)>/gi;
const SILENT_RE = /^\[SILENT\]/i;
const CHAT_ID_RE = /^oc_[a-zA-Z0-9]+$/;
const OPEN_ID_RE = /^ou_[a-zA-Z0-9]+$/;
const MSG_ID_RE = /^om_[a-zA-Z0-9]+$/;
const INTERNAL_ID_REDACT_RE = /\b(?:(?:task|bar|run|dec|collab)-[a-z0-9]{5,}-[a-z0-9]{3,}|(?:task|bar|run|dec|collab)-[a-z0-9]*\d[a-z0-9-]{2,}|goal-[a-z0-9][a-z0-9-]{2,})\b/gi;
const LOCAL_ABS_PATH_REDACT_RE = /(?:\/(?:home|Users)\/[a-z0-9._-]+\/[^\s`"'，。；！？、）)\]>]+|(?<![A-Za-z0-9_.-])\/tmp\/[^\s`"'，。；！？、）)\]>]+|\b[A-Za-z]:\\(?:Users|mnt|workspace)\\[^\s`"'，。；！？、）)\]>]+)/g;
const INTERNAL_TIER_REDACT_RE = /(?<![A-Za-z0-9_-])T[1-3](?![A-Za-z0-9_-])/g;
const INTERNAL_SSOT_REDACT_RE = /(?<![A-Za-z0-9_-])SSOT(?![A-Za-z0-9_-])/gi;
const TELEGRAPHIC_ARROW_REDACT_RE = /([A-Za-z0-9.+-]+(?:\/[A-Za-z0-9.+-]+)+)\s*(?:→|->|=>)\s*([A-Za-z0-9.+-]+(?:\/[A-Za-z0-9.+-]+)+)/g;
const URL_SPLIT_RE = /(https?:\/\/[^\s)\]>'"，。；！？]+)/g;

function whichOnPath(cmd) {
  if (path.isAbsolute(cmd)) return fs.existsSync(cmd) ? cmd : "";
  const parts = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of parts) {
    const candidate = path.join(dir, cmd);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return "";
}

/**
 * Resolve the native Go `lark-cli` binary inside `@larksuite/cli/bin/lark-cli`
 * to skip the Node.js `scripts/run.js` wrapper startup overhead (~6s under high host load).
 */
export function resolveNativeLarkCliBin(preferred = "lark-cli") {
  const raw = String(preferred || "lark-cli").trim() || "lark-cli";
  const found = whichOnPath(raw);
  if (!found) return raw;
  try {
    const real = fs.realpathSync(found);
    // npm-global/@larksuite/cli/scripts/run.js -> ../bin/lark-cli
    if (real.endsWith(path.join("@larksuite", "cli", "scripts", "run.js"))) {
      const nativeBin = path.resolve(path.dirname(real), "..", "bin", "lark-cli");
      if (fs.existsSync(nativeBin) && fs.statSync(nativeBin).isFile()) {
        return nativeBin;
      }
    }
  } catch {}
  return raw;
}

function assertOptionalString(val, label) {
  if (val === undefined || val === null) return { ok: true, value: "" };
  if (typeof val !== "string") return { ok: false, error: `${label} 必须为字符串` };
  return { ok: true, value: val.trim() };
}

export function validateFeishuRouteMeta({
  source,
  replyChannel,
  replyUserId,
  replyChatId,
  sourceMessageId,
} = {}) {
  const sCheck = assertOptionalString(source, "source");
  if (!sCheck.ok) return sCheck;
  const cCheck = assertOptionalString(replyChannel, "replyChannel");
  if (!cCheck.ok) return cCheck;
  const chatCheck = assertOptionalString(replyChatId, "replyChatId");
  if (!chatCheck.ok) return chatCheck;
  const userCheck = assertOptionalString(replyUserId, "replyUserId");
  if (!userCheck.ok) return userCheck;
  const msgCheck = assertOptionalString(sourceMessageId, "sourceMessageId");
  if (!msgCheck.ok) return msgCheck;

  const normSource = sCheck.value.toLowerCase();
  const normChannel = cCheck.value.toLowerCase() || (normSource === FEISHU_REPLY_CHANNEL ? FEISHU_REPLY_CHANNEL : "");
  if (!normChannel) return { ok: true, binding: null };
  if (normChannel !== FEISHU_REPLY_CHANNEL) {
    return { ok: false, error: `不支持的 replyChannel: ${normChannel}（仅支持 ${FEISHU_REPLY_CHANNEL}）` };
  }
  const chatId = chatCheck.value;
  const userId = userCheck.value;
  const msgId = msgCheck.value;
  if (!chatId && !userId) {
    return { ok: false, error: "source/replyChannel=feishu_cli 时必须提供 --reply-chat 或 --reply-user" };
  }
  if (chatId && !CHAT_ID_RE.test(chatId)) {
    return { ok: false, error: `无效的 replyChatId: ${chatId}（应为 oc_ 开头）` };
  }
  if (userId && !OPEN_ID_RE.test(userId)) {
    return { ok: false, error: `无效的 replyUserId: ${userId}（应为 ou_ 开头）` };
  }
  if (msgId && !MSG_ID_RE.test(msgId)) {
    return { ok: false, error: `无效的 sourceMessageId: ${msgId}（应为 om_ 开头）` };
  }
  return {
    ok: true,
    binding: {
      replyChannel: FEISHU_REPLY_CHANNEL,
      replyChatId: chatId,
      replyUserId: userId,
      sourceMessageId: msgId,
    },
  };
}

function safeJsonParse(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function bindFeishuReplyTarget(
  db,
  { sessionId, taskId, replyChannel, replyChatId = "", replyUserId = "", sourceMessageId = "", topicTitle = "" } = {}
) {
  if (!db || replyChannel !== FEISHU_REPLY_CHANNEL) return null;
  const record = {
    replyChannel: FEISHU_REPLY_CHANNEL,
    replyChatId: String(replyChatId || "").trim(),
    replyUserId: String(replyUserId || "").trim(),
    sourceMessageId: String(sourceMessageId || "").trim(),
    topicTitle: String(topicTitle || "").trim() || "CEO 话题",
    sessionId: String(sessionId || "").trim(),
    taskId: String(taskId || "").trim(),
    boundAt: new Date().toISOString(),
  };
  if (record.taskId) {
    db.setSchedulerState(`${TASK_BINDING_PREFIX}${record.taskId}`, JSON.stringify(record));
  }
  if (record.sessionId) {
    db.setSchedulerState(`${SESSION_BINDING_PREFIX}${record.sessionId}`, JSON.stringify(record));
  }
  return record;
}

export function getFeishuReplyTarget(db, { taskId = null, sessionId = null } = {}) {
  if (!db) return null;
  // 1) Causal task lineage check (exact task -> ancestors up to root)
  let curId = String(taskId || "").trim();
  const visited = new Set();
  while (curId && !visited.has(curId) && visited.size < 25) {
    visited.add(curId);
    const hit = safeJsonParse(db.getSchedulerState(`${TASK_BINDING_PREFIX}${curId}`));
    if (hit?.replyChannel === FEISHU_REPLY_CHANNEL && (hit.replyChatId || hit.replyUserId)) {
      return hit;
    }
    const task = db.getTask?.(curId);
    curId = String(task?.parent_id || "").trim();
  }
  // 2) Only when no taskId is attached (e.g., manual `co report` without task env), check recent session binding
  if (!taskId && sessionId) {
    const sessHit = safeJsonParse(db.getSchedulerState(`${SESSION_BINDING_PREFIX}${String(sessionId).trim()}`));
    if (sessHit?.replyChannel === FEISHU_REPLY_CHANNEL && (sessHit.replyChatId || sessHit.replyUserId)) {
      const boundMs = Date.parse(sessHit.boundAt || "");
      if (Number.isFinite(boundMs) && Date.now() - boundMs <= SESSION_BINDING_TTL_MS) {
        return sessHit;
      }
    }
  }
  return null;
}

function redactNonUrlSegment(text, redactions) {
  let out = text;
  if (LOCAL_ABS_PATH_REDACT_RE.test(out)) {
    redactions.push("local_abs_path");
    out = out.replace(LOCAL_ABS_PATH_REDACT_RE, (m) => path.posix.basename(m.replace(/\\/g, "/")) || "[path]");
  }
  if (INTERNAL_ID_REDACT_RE.test(out)) {
    redactions.push("internal_id");
    out = out.replace(INTERNAL_ID_REDACT_RE, "[内部编号]");
  }
  if (INTERNAL_TIER_REDACT_RE.test(out)) {
    redactions.push("internal_tier_code");
    out = out.replace(INTERNAL_TIER_REDACT_RE, (m) => `第${m.slice(1)}层`);
  }
  if (INTERNAL_SSOT_REDACT_RE.test(out)) {
    redactions.push("internal_jargon_acronym");
    out = out.replace(INTERNAL_SSOT_REDACT_RE, "统一来源");
  }
  if (TELEGRAPHIC_ARROW_REDACT_RE.test(out)) {
    redactions.push("telegraphic_slash_arrow");
    out = out.replace(TELEGRAPHIC_ARROW_REDACT_RE, "$1 改为 $2");
  }
  return out;
}

export function sanitizeForFeishuReply(content, { topicTitle = "CEO 话题", companyDir = null, maxChars = FEISHU_MAX_CHARS } = {}) {
  let body = String(content ?? "").replace(THINK_BLOCK_RE, "").trim();
  if (!body || SILENT_RE.test(body)) {
    return { skip: true, reason: !body ? "empty" : "silent", text: "", redactions: [], docLintOk: true };
  }
  const cleanTitle = String(topicTitle || "").trim().replace(/[\r\n\[\]]+/g, " ").trim() || "CEO 话题";
  const prefix = `[${cleanTitle}]`;

  const redactions = [];
  const lintBefore = lintDoc(body, { companyDir, external: false, allowLong: true });
  if (!lintBefore.ok) {
    body = body
      .split(URL_SPLIT_RE)
      .map((part, idx) => (idx % 2 === 1 ? part : redactNonUrlSegment(part, redactions)))
      .join("");
  }
  body = body.replace(/\n{3,}/g, "\n\n").trim();
  if (!body) {
    return { skip: true, reason: "empty_after_redact", text: "", redactions, docLintOk: false };
  }

  let formatted = body.startsWith(prefix) ? body : `${prefix}\n${body}`;
  if (formatted.length > maxChars) {
    formatted = `${formatted.slice(0, maxChars - 24).trimEnd()}\n\n（内容过长已截断）`;
    redactions.push("truncated");
  }
  const lintAfter = lintDoc(formatted, { companyDir, external: false, allowLong: true });
  return {
    skip: false,
    text: formatted,
    topicTitle: cleanTitle,
    redactions: [...new Set(redactions)],
    docLintOk: lintAfter.ok,
    docLintErrors: lintAfter.errors,
    docLintWarnings: lintAfter.warnings,
  };
}

function defaultSendViaLarkCli({ chatId, userId, text, idempotencyKey, timeoutMs = 20000 }) {
  const bin = resolveNativeLarkCliBin(process.env.LARK_CLI_BIN || "lark-cli");
  const args = ["im", "+messages-send", "--as", "bot"];
  if (chatId) args.push("--chat-id", chatId);
  else if (userId) args.push("--user-id", userId);
  else return Promise.reject(new Error("缺少 replyChatId 或 replyUserId"));
  if (idempotencyKey) args.push("--idempotency-key", String(idempotencyKey).slice(0, 50));
  args.push("--markdown", "-");

  const env = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME || "",
    LARK_CLI_NO_PROXY: "1",
    ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
  };

  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(`lark-cli send failed: ${(stderr || stdout || err.message).trim().slice(0, 240)}`));
      }
      let parsed = null;
      try {
        parsed = JSON.parse(String(stdout || "").trim());
      } catch {
        return reject(new Error(`lark-cli returned non-JSON stdout: ${String(stdout || "").slice(0, 200)}`));
      }
      if (!parsed?.ok) {
        return reject(new Error(`lark-cli error: ${JSON.stringify(parsed?.error || parsed).slice(0, 240)}`));
      }
      resolve({ ok: true, messageId: parsed?.data?.message_id || parsed?.message_id || "", raw: parsed });
    });
    child.stdin.write(text, "utf8");
    child.stdin.end();
  });
}

function recordAudit(orch, taskId, eventType, summary, payload) {
  try {
    const runId = taskId || "feishu-reply";
    orch?.db?.addRunEvent?.(runId, "ceo", eventType, summary, payload);
  } catch {}
}

export async function deliverFeishuReplyIfBound(
  orch,
  {
    taskId = null,
    sessionId = null,
    messageId = null,
    kind = "chat",
    content = "",
    isFinal = true,
    progress = false,
    sender = "ceo",
  } = {}
) {
  if (!orch?.db || !isFinal || progress || sender !== "ceo" || kind === "progress") {
    return { sent: false, skipped: true, reason: "not_final_ceo_reply" };
  }
  const target = getFeishuReplyTarget(orch.db, { taskId, sessionId });
  if (!target) {
    return { sent: false, skipped: true, reason: "no_feishu_binding" };
  }

  const dedupeId = messageId ? `msg:${messageId}` : taskId ? `task:${taskId}` : "";
  const sentKey = dedupeId ? `${SENT_KEY_PREFIX}${dedupeId}` : "";
  const taskSentKey = taskId ? `${SENT_KEY_PREFIX}task:${taskId}` : "";
  if ((sentKey && orch.db.getSchedulerState(sentKey)) || (taskSentKey && orch.db.getSchedulerState(taskSentKey))) {
    return { sent: false, skipped: true, reason: "already_sent" };
  }

  const sanitized = sanitizeForFeishuReply(content, {
    topicTitle: target.topicTitle,
    companyDir: orch.paths?.companyDir || null,
  });
  if (sanitized.skip) {
    return { sent: false, skipped: true, reason: sanitized.reason };
  }
  if (!sanitized.docLintOk) {
    recordAudit(orch, taskId, "feishu_reply_blocked", `飞书回传被 doc-lint 拦截 [${sanitized.topicTitle}]`, {
      topicTitle: sanitized.topicTitle,
      errors: sanitized.docLintErrors,
      sessionId: sessionId || target.sessionId,
      kind,
    });
    return { sent: false, skipped: true, reason: "doc_lint_blocked", errors: sanitized.docLintErrors };
  }

  // Synchronous check-and-mark before the first await prevents concurrent duplicate sends in-process.
  const markAt = new Date().toISOString();
  if (sentKey) orch.db.setSchedulerState(sentKey, markAt);
  if (taskSentKey) orch.db.setSchedulerState(taskSentKey, markAt);

  const senderFn = typeof orch.feishuReplySender === "function" ? orch.feishuReplySender : defaultSendViaLarkCli;
  const idempotencyKey = `co-fr-${String(messageId || taskId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, "")}`.slice(0, 50);

  try {
    const out = await senderFn({
      chatId: target.replyChatId,
      userId: target.replyUserId,
      sourceMessageId: target.sourceMessageId,
      topicTitle: sanitized.topicTitle,
      text: sanitized.text,
      idempotencyKey,
      sessionId: target.sessionId,
      taskId,
      messageId,
      kind,
    });
    recordAudit(orch, taskId, "feishu_reply_sent", `已回传飞书私聊 [${sanitized.topicTitle}]`, {
      replyChatId: target.replyChatId,
      replyUserId: target.replyUserId,
      sourceMessageId: target.sourceMessageId,
      feishuMessageId: out?.messageId || "",
      topicTitle: sanitized.topicTitle,
      redactions: sanitized.redactions,
      docLintOk: sanitized.docLintOk,
      sessionId: sessionId || target.sessionId,
      kind,
    });
    return { sent: true, messageId: out?.messageId || "", topicTitle: sanitized.topicTitle, redactions: sanitized.redactions, docLintOk: sanitized.docLintOk, text: sanitized.text };
  } catch (err) {
    // Roll back sent markers on failure so a subsequent retry can deliver cleanly.
    if (sentKey) orch.db.deleteSchedulerState?.(sentKey);
    if (taskSentKey) orch.db.deleteSchedulerState?.(taskSentKey);
    console.error("[feishu-reply] send failed:", err.message);
    recordAudit(orch, taskId, "feishu_reply_failed", `回传飞书私聊失败 [${sanitized.topicTitle}]: ${err.message}`, {
      replyChatId: target.replyChatId,
      replyUserId: target.replyUserId,
      topicTitle: sanitized.topicTitle,
      error: err.message,
      sessionId: sessionId || target.sessionId,
      kind,
    });
    return { sent: false, error: err.message, topicTitle: sanitized.topicTitle };
  }
}
