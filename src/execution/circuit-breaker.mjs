import { EMPLOYEE_STATUS } from "../domain/types.mjs";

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
}
