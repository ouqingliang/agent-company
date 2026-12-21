import { EMPLOYEE_STATUS } from "../domain/types.mjs";

export const DEFAULT_MAX_IDLE_SELF_POLLS = 3;
export const DEFAULT_SELF_POLL_TTL_MS = 60 * 60 * 1000;

export function dailyWindow(times, now, catchUpMinutes = 60) {
  const local = new Date(now);
  const hhmm = local.toTimeString().slice(0, 5);
  const time = times.filter(t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t) && t <= hhmm).sort().at(-1);
  if (!time) return null;
  const minute = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  return minute(hhmm) - minute(time) < catchUpMinutes ? `${local.toLocaleDateString("sv-SE")} ${time}` : null;
}

/**
 * Dedicated Non-Token Circuit Breaker.
 * Explicitly NEVER enforces token budgets.
 * Guards solely against: consecutive failures, delegation depth overflow,
 * paused/tripped states, and trigger cooldown storms.
 */
export class CircuitBreaker {
  constructor({ db = null } = {}) {
    this.db = db;
    this.cooldowns = new Map();
    this.selfPollStates = new Map();
    this.selfPollResetAt = new Map();
  }

  assertCanRun({ role, state, depth = 0 }) {
    const cb = role.circuitBreaker || {};
    if (!role.enabled || state?.status === EMPLOYEE_STATUS.PAUSED) {
      throw new Error(`岗位 ${role.id} 当前已暂停`);
    }
    if (state?.status === EMPLOYEE_STATUS.TRIPPED) {
      throw new Error(
        `非 Token 熔断保护已触发：岗位 ${role.id} 连续失败 ${state.consecutiveErrors} 次，请重置熔断后恢复`
      );
    }
    const minSafeDepth = Number(role.tier ?? 3) >= 3 ? 3 : 2;
    const rawMaxDepth = Number(cb.maxDelegationDepth);
    const maxDepth = Math.max(minSafeDepth, Number.isFinite(rawMaxDepth) ? rawMaxDepth : 4);
    if (depth > maxDepth) {
      throw new Error(`熔断保护：派单深度 ${depth} 超过上限 ${maxDepth}`);
    }
  }

  recordFailure({ role, currentErrors = 0 }) {
    const maxErr = role.circuitBreaker?.maxConsecutiveErrors ?? 3;
    const nextErrors = currentErrors + 1;
    return {
      consecutiveErrors: nextErrors,
      maxConsecutiveErrors: maxErr,
      tripped: nextErrors >= maxErr,
    };
  }

  canFireTrigger(role, trigger, { now = Date.now(), ignoreCooldown = false, intervalOverrideSec = null } = {}) {
    const key = `${role.id}:${trigger.id}`;
    const dbKey = `trigger_last_fired:${key}`;
    if (Array.isArray(trigger.dailyTimes) && trigger.dailyTimes.length) {
      const window = dailyWindow(trigger.dailyTimes, now, trigger.catchUpMinutes);
      const windowKey = `trigger_window:${key}`;
      if (!window || (this.db?.getSchedulerState(windowKey) ?? this.cooldowns.get(windowKey)) === window) return false;
      this.db?.setSchedulerState(windowKey, window);
      this.cooldowns.set(windowKey, window);
    } else if (!ignoreCooldown) {
      let lastTs = this.cooldowns.get(key) || 0;
      if (!lastTs) {
        const persisted = Number(this.db?.getSchedulerState?.(dbKey));
        if (Number.isFinite(persisted) && persisted > 0) {
          lastTs = persisted;
          this.cooldowns.set(key, lastTs);
        }
      }
      const intervalSec = Number.isFinite(intervalOverrideSec) && intervalOverrideSec > 0
        ? intervalOverrideSec : Number(trigger.intervalSec || 300);
      const cooldownSec = Number(role.circuitBreaker?.cooldownSec || 30);
      if (now - lastTs < Math.max(5, intervalSec, cooldownSec) * 1000) return false;
    }
    this.cooldowns.set(key, now);
    this.db?.setSchedulerState?.(dbKey, String(now));
    return true;
  }

  getSelfPollState(key, { now = Date.now(), ttlMs = DEFAULT_SELF_POLL_TTL_MS } = {}) {
    const cleanKey = String(key || "").trim();
    const blank = { streak: 0, lastFingerprint: "", lastTaskId: null, tripped: false, updatedAt: null };
    if (!cleanKey) return blank;
    let state = this.selfPollStates.get(cleanKey);
    if (!state) {
      const raw = this.db?.getSchedulerState?.(`self_poll:${cleanKey}`);
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object") state = parsed;
        } catch {}
      }
    }
    if (!state) return blank;
    const updatedMs = state.updatedAt ? Date.parse(state.updatedAt) : NaN;
    if (Number.isFinite(ttlMs) && ttlMs > 0 && Number.isFinite(updatedMs) && now - updatedMs >= ttlMs) {
      this.resetSelfPoll(cleanKey);
      return blank;
    }
    this.selfPollStates.set(cleanKey, state);
    return { ...state };
  }

  recordSelfPollOutcome(
    key,
    {
      hadOutput = false,
      fingerprint = "",
      taskId = null,
      maxIdlePolls = DEFAULT_MAX_IDLE_SELF_POLLS,
      now = Date.now(),
      ttlMs = DEFAULT_SELF_POLL_TTL_MS,
    } = {}
  ) {
    const cleanKey = String(key || "").trim();
    const limit = Math.max(1, Number(maxIdlePolls) || DEFAULT_MAX_IDLE_SELF_POLLS);
    const prev = this.getSelfPollState(cleanKey, { now, ttlMs });
    if (taskId && prev.lastTaskId === taskId) {
      return { ...prev, maxIdlePolls: limit, duplicate: true };
    }
    const nextStreak = hadOutput ? 0 : (Number(prev.streak) || 0) + 1;
    const next = {
      streak: nextStreak,
      lastFingerprint: String(fingerprint || ""),
      lastTaskId: taskId || prev.lastTaskId || null,
      tripped: nextStreak >= limit,
      updatedAt: new Date(now).toISOString(),
    };
    if (cleanKey) {
      this.selfPollStates.set(cleanKey, next);
      this.db?.setSchedulerState?.(`self_poll:${cleanKey}`, JSON.stringify(next));
    }
    return { ...next, maxIdlePolls: limit, duplicate: false };
  }

  resetSelfPoll(key) {
    const cleanKey = String(key || "").trim();
    if (!cleanKey) return;
    this.selfPollStates.delete(cleanKey);
    this.db?.deleteSchedulerState?.(`self_poll:${cleanKey}`);
  }

  getSelfPollResetAt(roleId) {
    const cleanRole = String(roleId || "").trim();
    if (!cleanRole) return 0;
    if (this.selfPollResetAt.has(cleanRole)) {
      return this.selfPollResetAt.get(cleanRole) || 0;
    }
    const raw = Number(this.db?.getSchedulerState?.(`self_poll_reset_at:${cleanRole}`));
    const ts = Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (ts > 0) this.selfPollResetAt.set(cleanRole, ts);
    return ts;
  }

  resetSelfPollsForRole(roleId, { now = Date.now() } = {}) {
    const cleanRole = String(roleId || "").trim();
    if (!cleanRole) return;
    const prefix = `${cleanRole}:`;
    for (const k of [...this.selfPollStates.keys()]) {
      if (k.startsWith(prefix)) this.selfPollStates.delete(k);
    }
    this.db?.deleteSchedulerStateByPrefix?.(`self_poll:${prefix}`);
    const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    this.selfPollResetAt.set(cleanRole, ts);
    this.db?.setSchedulerState?.(`self_poll_reset_at:${cleanRole}`, String(ts));
  }
}
