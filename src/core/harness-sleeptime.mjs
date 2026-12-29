import crypto from "node:crypto";
import { defaultRoleSessionId } from "../storage/database.mjs";

export const DEFAULT_HARNESS_CONFIG = Object.freeze({
  enabled: false,
  idleDebounceMinutes: 10,
  minNewMessages: 1,
  relapseMinFeedback: 3,
  relapseRateThreshold: 0.4,
  telemetryLookbackDays: 14,
  maxRulesPerFeedback: 5,
  relapseOutcomes: Object.freeze(["relapse", "relapsed", "corrected", "failed", "regression"]),
});

export const OWNER_CORRECTION_RE =
  /浪费|混乱|毫无作用|没用|傻|不对|问题|为什么|怎么这么|不要再|一直只|倒反天罡|纠偏|不满|批评|清理|赶紧|改改|白费|空转|半天不跑|纯传话|废话|背道|不说人话|说点人话|说人话|前因后果|自进化|神经病|甩锅|听不懂|看不懂|没头没尾|不要等我|别问我|抽象|没看到|漏检/;

export const OWNER_NOISE_ACK_RE =
  /^(?:✅[\s\S]*|\[系统[^\]]*\][\s\S]*|(?:好的?|收到|ok|OK|Okay|继续|开始|可以|确认|嗯+|行|行吧|谢谢|多谢|知道了|明白|没问题|好滴|好哒|已确认|同意)[。.!！~～，,\s]*)$/;

const FACT_REVOKE_RE = /(?:取消|撤销|作废|废除|不再用|别再用|禁用|停用)\s*(.{2,60})/;
const FACT_PREFERENCE_RE = /(?:以后|统一用|默认|禁止|不要再|必须|记住)\s*(.{2,80})/;

export function normalizeHarnessConfig(raw = null) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const enabled = typeof src.enabled === "boolean" ? src.enabled : DEFAULT_HARNESS_CONFIG.enabled;

  const rawDebounce = Number(src.idleDebounceMinutes);
  const idleDebounceMinutes =
    Number.isFinite(rawDebounce) && rawDebounce > 0
      ? Math.min(1440, rawDebounce)
      : DEFAULT_HARNESS_CONFIG.idleDebounceMinutes;

  const rawMinNew = Number(src.minNewMessages);
  const minNewMessages =
    Number.isFinite(rawMinNew) && rawMinNew >= 1
      ? Math.floor(rawMinNew)
      : DEFAULT_HARNESS_CONFIG.minNewMessages;

  const rawMinFb = Number(src.relapseMinFeedback);
  const relapseMinFeedback =
    Number.isFinite(rawMinFb) && rawMinFb >= 1
      ? Math.floor(rawMinFb)
      : DEFAULT_HARNESS_CONFIG.relapseMinFeedback;

  const rawRate = Number(src.relapseRateThreshold);
  const relapseRateThreshold =
    Number.isFinite(rawRate) && rawRate >= 0 && rawRate <= 1
      ? rawRate
      : DEFAULT_HARNESS_CONFIG.relapseRateThreshold;

  const rawLookback = Number(src.telemetryLookbackDays);
  const telemetryLookbackDays =
    Number.isFinite(rawLookback) && rawLookback > 0
      ? Math.min(365, rawLookback)
      : DEFAULT_HARNESS_CONFIG.telemetryLookbackDays;

  const rawMaxRules = Number(src.maxRulesPerFeedback);
  const maxRulesPerFeedback =
    Number.isFinite(rawMaxRules) && rawMaxRules >= 1
      ? Math.floor(rawMaxRules)
      : DEFAULT_HARNESS_CONFIG.maxRulesPerFeedback;

  const rawOutcomes = Array.isArray(src.relapseOutcomes)
    ? [...new Set(src.relapseOutcomes.map((v) => String(v || "").trim().toLowerCase()).filter(Boolean))]
    : [];
  const relapseOutcomes = rawOutcomes.length ? rawOutcomes : [...DEFAULT_HARNESS_CONFIG.relapseOutcomes];

  return {
    enabled,
    idleDebounceMinutes,
    minNewMessages,
    relapseMinFeedback,
    relapseRateThreshold,
    telemetryLookbackDays,
    maxRulesPerFeedback,
    relapseOutcomes,
  };
}

export function isCorrectionSignal(text) {
  const s = String(text || "").trim();
  if (!s || OWNER_NOISE_ACK_RE.test(s)) return false;
  const cleaned = s.replace(/(?:应该|好像|都)?没(?:什么|啥)?问题|没有问题|还有问题吗/g, "");
  return OWNER_CORRECTION_RE.test(cleaned);
}

function stableFactKey(label) {
  const normalized = String(label || "")
    .replace(/[。.!！，,；;：:？?、\s"'`]+/g, "")
    .toLowerCase();
  const digest = crypto.createHash("sha1").update(normalized).digest("hex").slice(0, 10);
  return `stmt-${digest}`;
}

export function defaultExtractFacts(messages, { channel = "", sessionId = "", projectSlug = "" } = {}) {
  const facts = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    const content = String(msg?.content || "").trim();
    if (!content || OWNER_NOISE_ACK_RE.test(content)) continue;
    const sourceRef = `session:${sessionId || channel}#msg:${msg.id}`;
    const subject = projectSlug || channel || "global";

    const revokeMatch = FACT_REVOKE_RE.exec(content);
    if (revokeMatch) {
      facts.push({
        topic: "owner_preference",
        subject,
        factKey: stableFactKey(revokeMatch[1]),
        content: content.trim(),
        sourceRef,
        action: "INVALIDATE",
      });
      continue;
    }

    const prefMatch = FACT_PREFERENCE_RE.exec(content);
    if (prefMatch) {
      facts.push({
        topic: "owner_preference",
        subject,
        factKey: stableFactKey(prefMatch[1]),
        content: content.trim(),
        sourceRef,
        action: null,
      });
    }
  }
  return facts;
}

function sessionCursorKey(channel, sessionId) {
  return `harness_idle_cursor:${channel}:${sessionId || "default"}`;
}

function sessionMapKey(channel, sessionId) {
  return `${channel}:${sessionId || "default"}`;
}

export class SessionIdleConsolidator {
  constructor({
    db,
    memoryStore,
    getConfig = () => null,
    extractFactsFn = null,
    now = () => Date.now(),
    onError = null,
    onComplete = null,
  } = {}) {
    this.db = db;
    this.memoryStore = memoryStore;
    this.getConfig = getConfig;
    this.extractFactsFn = typeof extractFactsFn === "function" ? extractFactsFn : null;
    this.now = now;
    this.onError = typeof onError === "function" ? onError : null;
    this.onComplete = typeof onComplete === "function" ? onComplete : null;
    this.timers = new Map();
    this.inFlight = new Map();
    this.pendingReflush = new Set();
    this.disposed = false;
  }

  getSessionCursor(channel, sessionId) {
    if (!this.db?.getSchedulerState) return 0;
    const raw = this.db.getSchedulerState(sessionCursorKey(channel, sessionId));
    if (!raw) return 0;
    try {
      const parsed = JSON.parse(raw);
      const id = Number(parsed?.lastMessageId ?? parsed);
      return Number.isFinite(id) && id > 0 ? Math.floor(id) : 0;
    } catch {
      const id = Number(raw);
      return Number.isFinite(id) && id > 0 ? Math.floor(id) : 0;
    }
  }

  setSessionCursor(channel, sessionId, lastMessageId, nowMs = this.now()) {
    if (!this.db?.setSchedulerState) return 0;
    const prev = this.getSessionCursor(channel, sessionId);
    const next = Math.max(prev, Math.floor(Number(lastMessageId) || 0));
    this.db.setSchedulerState(
      sessionCursorKey(channel, sessionId),
      JSON.stringify({ lastMessageId: next, updatedAt: new Date(nowMs).toISOString() })
    );
    return next;
  }

  listOwnerMessagesSince(channel, sessionId, afterId = 0) {
    if (!this.db?.db) return [];
    const safeAfter = Math.max(0, Math.floor(Number(afterId) || 0));
    const defaultSess = defaultRoleSessionId(channel);
    if (!sessionId || sessionId === defaultSess) {
      return this.db.db
        .prepare(
          `SELECT * FROM messages
           WHERE channel = ? AND sender = 'owner' AND action IS NULL
             AND (session_id = ? OR session_id IS NULL)
             AND id > ?
           ORDER BY id ASC`
        )
        .all(channel, defaultSess, safeAfter);
    }
    return this.db.db
      .prepare(
        `SELECT * FROM messages
         WHERE channel = ? AND sender = 'owner' AND action IS NULL
           AND session_id = ?
           AND id > ?
         ORDER BY id ASC`
      )
      .all(channel, sessionId, safeAfter);
  }

  _listRecentSessionRunIds(roleId, sessionId, sinceIso, beforeIso = null) {
    if (!this.db?.db || !roleId) return [];
    const rows = sessionId
      ? beforeIso
        ? this.db.db
            .prepare("SELECT id FROM runs WHERE role_id = ? AND session_id = ? AND started_at >= ? AND started_at <= ? ORDER BY started_at DESC LIMIT 1")
            .all(roleId, sessionId, sinceIso, beforeIso)
        : this.db.db
            .prepare("SELECT id FROM runs WHERE role_id = ? AND session_id = ? AND started_at >= ? ORDER BY started_at DESC LIMIT 1")
            .all(roleId, sessionId, sinceIso)
      : beforeIso
        ? this.db.db
            .prepare("SELECT id FROM runs WHERE role_id = ? AND started_at >= ? AND started_at <= ? ORDER BY started_at DESC LIMIT 1")
            .all(roleId, sinceIso, beforeIso)
        : this.db.db
            .prepare("SELECT id FROM runs WHERE role_id = ? AND started_at >= ? ORDER BY started_at DESC LIMIT 1")
            .all(roleId, sinceIso);
    return rows.map((r) => r.id).filter(Boolean);
  }

  schedule(channel, sessionId, { roleId = channel, projectSlug = "" } = {}) {
    const cfg = normalizeHarnessConfig(this.getConfig?.());
    if (this.disposed) return { scheduled: false, reason: "disposed" };
    if (!cfg.enabled) return { scheduled: false, reason: "disabled" };

    const key = sessionMapKey(channel, sessionId);
    const existing = this.timers.get(key);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(key);
    }

    const delayMs = Math.max(0, Math.round(cfg.idleDebounceMinutes * 60_000));
    const timer = setTimeout(() => {
      this.timers.delete(key);
      Promise.resolve()
        .then(() => this.flushSession(channel, sessionId, { roleId, projectSlug }))
        .catch((err) => {
          if (this.onError) this.onError(err, { channel, sessionId, roleId, projectSlug });
          else console.warn(`[harness-sleeptime] flush failed (${key}): ${err?.message || err}`);
        });
    }, delayMs);
    timer.unref?.();
    this.timers.set(key, timer);
    return { scheduled: true, sessionKey: key, delayMs };
  }

  flushSession(channel, sessionId, { roleId = channel, projectSlug = "" } = {}) {
    if (this.disposed) return Promise.resolve({ skipped: true, reason: "disposed" });
    const key = sessionMapKey(channel, sessionId);
    if (this.inFlight.has(key)) {
      this.pendingReflush.add(key);
      return this.inFlight.get(key);
    }

    const runner = (async () => {
      let lastResult = null;
      let firstError = null;
      let hasError = false;
      try {
        try {
          lastResult = await this._runFlush(channel, sessionId, { roleId, projectSlug });
        } catch (err) {
          hasError = true;
          firstError = err;
        }
        // Drain follow-up triggers atomically with clearing inFlight (no await between loop exit and delete).
        while (!this.disposed && this.pendingReflush.has(key)) {
          this.pendingReflush.delete(key);
          try {
            lastResult = await this._runFlush(channel, sessionId, { roleId, projectSlug });
          } catch (followErr) {
            if (this.onError) this.onError(followErr, { channel, sessionId, roleId, projectSlug });
            if (!hasError) {
              hasError = true;
              firstError = followErr;
            }
          }
        }
      } finally {
        this.inFlight.delete(key);
      }
      if (hasError) throw firstError;
      return lastResult;
    })();
    this.inFlight.set(key, runner);
    return runner;
  }

  async _runFlush(channel, sessionId, { roleId = channel, projectSlug = "" } = {}) {
    const cfg = normalizeHarnessConfig(this.getConfig?.());
    if (!cfg.enabled) return { skipped: true, reason: "disabled" };

    const nowMs = this.now();
    const cursorFrom = this.getSessionCursor(channel, sessionId);
    const rows = this.listOwnerMessagesSince(channel, sessionId, cursorFrom);
    if (rows.length < cfg.minNewMessages) {
      return { skipped: true, reason: "below_min_new_messages", count: rows.length, cursorFrom };
    }

    const maxMsgId = rows.reduce((max, r) => Math.max(max, Number(r.id) || 0), cursorFrom);
    const extracted = this.extractFactsFn
      ? await this.extractFactsFn({ channel, roleId, sessionId, projectSlug, messages: rows, cfg, nowMs })
      : defaultExtractFacts(rows, { channel, roleId, sessionId, projectSlug });

    if (this.disposed) return { skipped: true, reason: "disposed" };

    const validFacts = Array.isArray(extracted) ? extracted.filter((f) => f && f.factKey) : [];
    const factResults = [];
    if (validFacts.length > 0) {
      if (typeof this.memoryStore?.upsertFact !== "function") {
        throw new Error("memoryStore.upsertFact is required to persist extracted facts");
      }
      for (const fact of validFacts) {
        const res = this.memoryStore.upsertFact({
          ...fact,
          sourceRef: fact.sourceRef || `session:${sessionId || channel}#msg:${maxMsgId}`,
          now: nowMs,
        });
        factResults.push(res);
      }
    }

    let relapsesRecorded = 0;
    const correctionMsgs = rows.filter((m) => isCorrectionSignal(m.content));
    const corrections = correctionMsgs.length;
    if (correctionMsgs.length > 0) {
      if (typeof this.memoryStore?.recordRuleFeedback !== "function" || typeof this.memoryStore?.listRecentMountedRules !== "function") {
        throw new Error("memoryStore.recordRuleFeedback and listRecentMountedRules are required for correction feedback");
      }
      const lookbackMs = cfg.telemetryLookbackDays * 86_400_000;
      const sinceMs = nowMs - lookbackMs;
      const sinceIso = new Date(sinceMs).toISOString();
      for (const msg of correctionMsgs) {
        const msgMs = msg.created_at ? Date.parse(msg.created_at) : NaN;
        const beforeIso = Number.isFinite(msgMs) ? new Date(msgMs).toISOString() : null;
        const runIds = this._listRecentSessionRunIds(roleId, sessionId, sinceIso, beforeIso);
        const recentRules = this.memoryStore.listRecentMountedRules({
          roleId,
          projectSlug,
          runIds,
          sinceMs,
          beforeMs: Number.isFinite(msgMs) ? msgMs : null,
          limit: cfg.maxRulesPerFeedback,
        });
        const feedbackEventId = `owner_msg:db:${msg.id}`;
        for (const rule of recentRules) {
          this.memoryStore.recordRuleFeedback({
            ruleId: rule.rule_id,
            runId: rule.run_id,
            roleId: rule.role_id || roleId,
            projectSlug: rule.project_slug || projectSlug,
            outcome: "relapse",
            feedbackEventId,
            mountedAt: Number.isFinite(Number(rule.mounted_at)) ? Number(rule.mounted_at) : nowMs,
          });
          relapsesRecorded++;
        }
      }
    }

    // Advance monotonic cursor ONLY after facts upsert and relapse feedback succeed.
    const cursorTo = this.setSessionCursor(channel, sessionId, maxMsgId, nowMs);
    const result = {
      skipped: false,
      channel,
      sessionId: sessionId || null,
      processedMessages: rows.length,
      cursorFrom,
      cursorTo,
      facts: factResults,
      corrections,
      relapsesRecorded,
    };
    this.onComplete?.(result);
    return result;
  }

  cancel(channel, sessionId) {
    const key = sessionMapKey(channel, sessionId);
    const timer = this.timers.get(key);
    if (!timer) return false;
    clearTimeout(timer);
    this.timers.delete(key);
    return true;
  }

  pendingCount() {
    return this.timers.size;
  }

  clearAll() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pendingReflush.clear();
  }

  destroy() {
    this.disposed = true;
    this.clearAll();
  }
}
