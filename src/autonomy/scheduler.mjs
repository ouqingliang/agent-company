import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { EMPLOYEE_STATUS, TASK_STATUS } from "../domain/types.mjs";
import { defaultRoleSessionId } from "../storage/database.mjs";
import { buildCompanyEnv, resolveCompanyWorkDir } from "../config/company-config.mjs";
import { hasSensitiveCredentialSegment } from "../core/file-guard.mjs";
import { dailyWindow, DEFAULT_MAX_IDLE_SELF_POLLS, DEFAULT_SELF_POLL_TTL_MS } from "../execution/circuit-breaker.mjs";
import { bindPrecheckDb, ensureCompanyChecksFresh, hasPendingLessonDelta, runPrecheck } from "./prechecks.mjs";

const NO_PROGRESS_SUMMARY_RE = /(?:仍在运行|仍有在途|未空闲|等待空闲|暂无新进展|暂无进展|无新变化|无变化|继续等待|继续轮询|稍后重试|尚未完成|仍在进行|still running|no new changes|waiting for idle|no progress)/i;
const SUBSTANTIVE_TOOL_RE = /(?:修改文件:|write_file|edit_file|co\s+report|co\s+decide)/i;
const SELF_UPGRADE_POLL_RE = /(?:co\s+self-upgrade|waiting_for_idle|上线后回检)/i;
const SELF_UPGRADE_DEFER_MS = 60 * 1000;
const SELF_UPGRADE_MAX_DEFER_MS = 15 * 60 * 1000;

export function buildSelfPollKey(job) {
  const role = String(job?.from_role || job?.to_role || "").trim();
  const sess = String(job?.target_session_id || job?.caller_session_id || "default").trim();
  const normTitle = String(job?.title || "")
    .replace(/^\[定时派单\]\s*/g, "")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?\b/g, "")
    .replace(/(?:第\s*\d+\s*[次轮]|#\d+|\b\d+\b)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 64);
  return `${role}:${sess}:${normTitle || job?.id || "poll"}`;
}

function normalizeSelfPollSummary(text) {
  return String(text || "")
    .replace(/\[sess=[^\]]+\]/g, "[sess]")
    .replace(/\b(?:task|run|sess|sched)-[a-z0-9-]+\b/gi, "<id>")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?\b/g, "<ts>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 400);
}

export function formatLocalDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function formatLocalTimeHHMM(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function parseDurationSec(raw) {
  if (raw === undefined || raw === null) {
    throw new Error("缺少有效时长参数（示例：30s、10m、2h、1d 或正整数秒）");
  }
  const s = String(raw).trim();
  const m = s.match(/^(\d+)\s*(s|m|h|d)?$/i);
  if (!m) {
    throw new Error(`非法时长格式 "${raw}"（支持正整数秒或 30s/10m/2h/1d）`);
  }
  const num = Number(m[1]);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`时长必须为正整数: "${raw}"`);
  }
  const unit = (m[2] || "s").toLowerCase();
  const mult = unit === "d" ? 86400 : unit === "h" ? 3600 : unit === "m" ? 60 : 1;
  return num * mult;
}

export function computeNextDailyRunAt(hhmm, now = new Date()) {
  const s = String(hhmm ?? "").trim();
  const m = s.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) {
    throw new Error(`非法每日时间格式 "${hhmm}"（须为 24 小时制 HH:MM，范围 00:00–23:59）`);
  }
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const nowDate = now instanceof Date ? now : new Date(now);
  const candidate = new Date(nowDate.getTime());
  candidate.setHours(hh, mm, 0, 0);
  if (candidate.getTime() <= nowDate.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.toISOString();
}

function parseAt(raw, now = new Date()) {
  const s = String(raw ?? "").trim();
  if (!s) throw new Error("缺少 --at 时间参数");
  if (/^([01]\d|2[0-3]):([0-5]\d)$/.test(s)) {
    return computeNextDailyRunAt(s, now);
  }
  const localMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (localMatch) {
    const [, yStr, mStr, dStr, hhStr, mmStr, ssStr] = localMatch;
    const y = Number(yStr);
    const mo = Number(mStr);
    const d = Number(dStr);
    const hh = Number(hhStr);
    const mm = Number(mmStr);
    const ss = Number(ssStr || "0");
    const dt = new Date(y, mo - 1, d, hh, mm, ss, 0);
    if (
      dt.getFullYear() !== y ||
      dt.getMonth() !== mo - 1 ||
      dt.getDate() !== d ||
      dt.getHours() !== hh ||
      dt.getMinutes() !== mm ||
      dt.getSeconds() !== ss
    ) {
      throw new Error(`非法日期时间 "${raw}"`);
    }
    return dt.toISOString();
  }
  const parsed = Date.parse(s);
  if (!Number.isFinite(parsed)) {
    throw new Error(`无法解析触发时间 "${raw}"（支持 ISO 时间、YYYY-MM-DD HH:MM 或 HH:MM）`);
  }
  return new Date(parsed).toISOString();
}

export function parseScheduleSpec({ at, in: inVal, inSec, every, everySec, daily } = {}, now = new Date()) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const hasDaily = daily !== undefined && daily !== null && String(daily).trim() !== "";
  const hasEveryRaw = every !== undefined && every !== null && String(every).trim() !== "";
  const hasEverySec = everySec !== undefined && everySec !== null && String(everySec).trim() !== "";
  const hasEvery = hasEveryRaw || hasEverySec;
  const hasInRaw = inVal !== undefined && inVal !== null && String(inVal).trim() !== "";
  const hasInSec = inSec !== undefined && inSec !== null && String(inSec).trim() !== "";
  const hasIn = hasInRaw || hasInSec;
  const hasAt = at !== undefined && at !== null && String(at).trim() !== "";

  const modeCount = Number(hasDaily) + Number(hasEvery) + Number(hasIn);
  if (modeCount > 1 || (hasAt && (hasDaily || hasIn))) {
    throw new Error("定时参数冲突：--daily、--every、--in、--at 仅可指定一种触发模式（--every 可附带 --at）");
  }
  if (modeCount === 0 && !hasAt) {
    throw new Error("缺少定时触发参数：请指定 --at、--in、--every 或 --daily 之一");
  }

  if (hasDaily) {
    const dailyTime = String(daily).trim();
    return {
      scheduleType: "daily",
      dailyTime,
      intervalSec: 0,
      runAt: computeNextDailyRunAt(dailyTime, nowDate),
    };
  }
  if (hasEvery) {
    const rawDur = hasEveryRaw ? every : everySec;
    const sec = parseDurationSec(rawDur);
    const intervalSec = Math.max(30, sec);
    const runAt = hasAt ? parseAt(at, nowDate) : new Date(nowDate.getTime() + intervalSec * 1000).toISOString();
    return {
      scheduleType: "interval",
      intervalSec,
      dailyTime: "",
      runAt,
    };
  }
  if (hasIn) {
    const rawDur = hasInRaw ? inVal : inSec;
    const sec = parseDurationSec(rawDur);
    return {
      scheduleType: "once",
      intervalSec: 0,
      dailyTime: "",
      runAt: new Date(nowDate.getTime() + sec * 1000).toISOString(),
    };
  }
  return {
    scheduleType: "once",
    intervalSec: 0,
    dailyTime: "",
    runAt: parseAt(at, nowDate),
  };
}

export class AutonomyScheduler {
  constructor({ orchestrator, db, stateStore, registry, circuitBreaker, companyConfig, memoryStore }) {
    this.orchestrator = orchestrator;
    this.db = db;
    this.stateStore = stateStore;
    this.registry = registry;
    this.circuitBreaker = circuitBreaker;
    this.companyConfig = companyConfig;
    this.memoryStore = memoryStore;
    bindPrecheckDb(this.memoryStore, this.db);
    this.enabled = companyConfig.autonomyEnabled !== false;
    this.timer = null;
    this.lastBriefingDate = this.db.getSchedulerState("daily_briefing_date") || null;
    this.lastBriefingFailedDate = null;
    this.lastBriefingAttemptAt = 0;
    this.briefingInFlight = false;
    this.firingJobIds = new Set();
    this.pendingSelfPollTasks = new Map();
    this.lastSelfPollTaskByKey = new Map();
    this.settledSelfPollTaskIds = new Set();
    this._sseAttached = false;
    this._onSseEvent = (packet) => {
      if (packet?.type === "task_completed" && packet.data?.taskId) {
        this._handleSelfPollTaskSettled(packet.data.taskId);
      }
    };
  }

  _attachSseListener() {
    if (this._sseAttached || this.orchestrator?.disposed) return;
    this.orchestrator?.on?.("sse", this._onSseEvent);
    this._sseAttached = true;
  }

  _detachSseListener() {
    if (!this._sseAttached) return;
    this.orchestrator?.off?.("sse", this._onSseEvent);
    this._sseAttached = false;
  }

  _maxIdleSelfPolls() {
    const cfg = this.orchestrator?.configStore?.loadConfig?.() || this.companyConfig || {};
    const n = Number(cfg.maxIdleSelfPolls);
    return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_IDLE_SELF_POLLS;
  }

  _evaluateSelfPollTask(taskId, prevFingerprint = "") {
    if (!taskId) return { ready: false };
    const task = this.db.getTask(taskId);
    if (!task || task.status === TASK_STATUS.QUEUED || task.status === TASK_STATUS.RUNNING) {
      return { ready: false };
    }
    const fingerprint = normalizeSelfPollSummary(task.result_summary);
    if (task.status === TASK_STATUS.FAILED) {
      return { ready: true, hadOutput: false, fingerprint };
    }
    const childTasks = this.db.listChildTasks(taskId);
    const spawnedSubWork = childTasks.some(
      (c) => c.assigned_to !== task.assigned_to || !String(c.title || "").startsWith("[定时派单]")
    );
    if (spawnedSubWork) return { ready: true, hadOutput: true, fingerprint };

    const runs = this.db.listRunsByTask(taskId);
    for (const r of runs) {
      const events = this.db.listRunTraceEvents(r.id, 60);
      if (events.some((ev) => ev.event_type === "action" || SUBSTANTIVE_TOOL_RE.test(String(ev.summary || "")))) {
        return { ready: true, hadOutput: true, fingerprint };
      }
    }
    if (!fingerprint) return { ready: true, hadOutput: false, fingerprint };
    if (NO_PROGRESS_SUMMARY_RE.test(task.result_summary || "")) {
      return { ready: true, hadOutput: false, fingerprint };
    }
    if (prevFingerprint && fingerprint === prevFingerprint) {
      return { ready: true, hadOutput: false, fingerprint };
    }
    return { ready: true, hadOutput: true, fingerprint };
  }

  _tripSelfPollStopLoss(job, pollKey, streak, maxIdlePolls) {
    const reason = `同目标自轮询连续 ${streak}/${maxIdlePolls} 次无实质新产出，已自动停止/取消该自轮询任务（请改用事件驱动 --when-file 或等空闲升级队列 co self-upgrade --wait）`;
    const cancelledIds = [];
    const cancelOne = (targetJob) => {
      if (!targetJob || targetJob.status !== "pending") return null;
      const updated = this.db.updateScheduledJob(targetJob.id, {
        status: "cancelled",
        lastError: reason,
      });
      if (updated) {
        cancelledIds.push(updated.id);
        this.orchestrator.broadcast("schedule_updated", updated);
      }
      return updated;
    };
    const updatedJob = cancelOne(job) || this.db.getScheduledJob(job.id);
    for (const pending of this.db.listScheduledJobs({ status: "pending", limit: 200 })) {
      if (pending.id === job.id) continue;
      if (
        pending.from_role === pending.to_role &&
        pending.schedule_type !== "daily" &&
        !String(pending.watch_file || "").trim() &&
        buildSelfPollKey(pending) === pollKey
      ) {
        cancelOne(pending);
      }
    }
    this.db.addTriggerLog(job.to_role, `schedule:${job.id}`, "stopped_self_poll", reason, 4000);
    const role = this.registry.get(job.to_role);
    const supervisor = role?.reportsTo && role.reportsTo !== "owner" && role.reportsTo !== job.to_role ? role.reportsTo : null;
    const noticeMsg = `⏹ [自轮询止损] 岗位 ${job.to_role} 的定时自查「${job.title}」(${job.id}) ${reason}`;
    this.orchestrator.broadcast("role_notice", noticeMsg, job.to_role);
    if (supervisor) this.orchestrator.broadcast("role_notice", noticeMsg, supervisor);
    const inboxItem = this.db.addCeoInboxItem({
      fromRole: job.to_role,
      priority: "routine",
      title: `⏹ 自轮询自动止损: ${job.title}`,
      summary: `${noticeMsg}\n- 已停止任务：${cancelledIds.join(", ") || job.id}`,
    });
    this.orchestrator.broadcast("ceo_inbox_updated", inboxItem);
    this.orchestrator.broadcast("stats_updated", this.orchestrator.getCombinedStats());
    return { jobId: job.id, outcome: "stopped_self_poll", reason, streak, cancelledIds, job: updatedJob };
  }

  _markSelfPollTaskSettled(taskId) {
    if (!taskId) return;
    this.settledSelfPollTaskIds.add(taskId);
    if (this.settledSelfPollTaskIds.size > 500) {
      const oldest = this.settledSelfPollTaskIds.values().next().value;
      if (oldest) this.settledSelfPollTaskIds.delete(oldest);
    }
  }

  _handleSelfPollTaskSettled(taskId) {
    const meta = this.pendingSelfPollTasks.get(taskId);
    if (!meta) return null;
    this.pendingSelfPollTasks.delete(taskId);
    const { jobId, pollKey } = meta;
    const prev = this.circuitBreaker.getSelfPollState(pollKey);
    const evalRes = this._evaluateSelfPollTask(taskId, prev.lastFingerprint);
    if (!evalRes.ready) return null;
    const maxIdlePolls = this._maxIdleSelfPolls();
    const recorded = this.circuitBreaker.recordSelfPollOutcome(pollKey, {
      hadOutput: evalRes.hadOutput,
      fingerprint: evalRes.fingerprint,
      taskId,
      maxIdlePolls,
    });
    this._markSelfPollTaskSettled(taskId);
    if (!recorded.duplicate && recorded.tripped) {
      const job = this.db.getScheduledJob(jobId);
      if (job) return this._tripSelfPollStopLoss(job, pollKey, recorded.streak, maxIdlePolls);
    }
    return recorded;
  }

  setEnabled(flag) {
    this.enabled = Boolean(flag);
    this.orchestrator.broadcast("company_config", { autonomyEnabled: this.enabled });
    return this.enabled;
  }

  start(pollMs = 15000) {
    this._attachSseListener();
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.checkWeeklyMaintenance();
      this.tick().catch((err) => console.error("[Scheduler] tick error:", err.message));
    }, pollMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this._detachSseListener();
  }

  checkWeeklyMaintenance(now = new Date()) {
    const { paths } = this.orchestrator;
    if (!this.enabled || now.getHours() < 2 || now.getHours() >= 6 || this.orchestrator.isDraining() ||
        this.orchestrator.getActiveWork().count || this.gcRunning || paths.dbPath !== path.join(paths.runtimeDir, "company.db")) return;
    const day = now.toLocaleDateString("sv-SE");
    if (this.gcAttemptDay === day) return;
    const receipt = path.join(paths.runtimeDir, "runtime-gc-last.json");
    const receiptStat = fs.statSync(receipt, { throwIfNoEntry: false });
    if (receiptStat && new Date(receiptStat.mtimeMs).toLocaleDateString("sv-SE") === day) return;
    const dbBytes = fs.statSync(paths.dbPath, { throwIfNoEntry: false })?.size || 0;
    const dueByAge = now - (receiptStat?.mtimeMs || 0) >= 7 * 86400000;
    const dueBySize = dbBytes >= 240 * 1024 * 1024;
    if (!dueByAge && !dueBySize) return;
    this.gcAttemptDay = day;
    this.gcRunning = true;
    execFile(process.execPath, [path.join(paths.codeDir, "scripts/runtime-gc.mjs"), "--apply"],
      { env: buildCompanyEnv(paths), maxBuffer: 8 * 1024 ** 2 }, (error, stdout) => {
        this.gcRunning = false;
        if (error) { console.error("[RuntimeGC]", error.message); return; }
        try {
          fs.writeFileSync(receipt + ".tmp", stdout, { mode: 0o600 });
          fs.renameSync(receipt + ".tmp", receipt);
        } catch (err) { console.error("[RuntimeGC]", err.message); }
      });
  }

  async tick() {
    const orch = this.orchestrator;
    if (orch.isDraining()) return;
    const retry = orch.startupRecoverySince;
    if (!orch.startupRecovery && (retry || this.db.listPendingStartupTasks().length) &&
        this.registry.get("ceo")?.enabled && ![EMPLOYEE_STATUS.PAUSED, EMPLOYEE_STATUS.TRIPPED].includes(orch.getEmployeeState("ceo")?.status)) {
      await orch.recoverPendingCeoWakeups().catch(err => {
        if (!retry) console.warn("[StartupRecovery] recoverPendingCeoWakeups failed:", err.message);
      });
    }
    if (!this.enabled || orch.isDraining()) return;
    await this.checkScheduledJobs();
    await this.runCompanyScheduledChecks();
    this.checkAutoArchiveSessions();
    await this.evaluateTriggers();
    if (!orch.startupRecoverySince) await this.checkDailyBriefing();
  }

  async runCompanyScheduledChecks(now = Date.now()) {
    const orch = this.orchestrator;
    const config = orch.configStore?.loadConfig?.() || this.companyConfig;
    const checks = config.scheduledChecks;
    if (!Array.isArray(checks) || !checks.length) return;
    await ensureCompanyChecksFresh(orch.paths.checksDir);
    if (!this.enabled || orch.isDraining()) return;
    for (const spec of checks) {
      if (typeof spec?.name !== "string") continue;
      try {
        const { notice } = runPrecheck(spec.name, {
          db: this.db, registry: this.registry, paths: orch.paths, companyDir: orch.paths.companyDir,
          companyConfig: config, params: { ...spec.params, now },
        }) || {};
        if (notice?.message && notice.roleId) orch.broadcast("role_notice", notice.message, notice.roleId);
      } catch (error) {
        console.error("[Scheduler] company check failed:", spec.name, error.message);
      }
    }
  }

  checkAutoArchiveSessions({ now = new Date(), maxIdleHours = null } = {}) {
    if (this.orchestrator.isDraining?.()) return [];
    const cfg = this.orchestrator.configStore?.loadConfig?.() || this.companyConfig || {};
    const hours = Number(maxIdleHours ?? cfg.sessionAutoArchiveHours ?? 72);
    if (!Number.isFinite(hours) || hours <= 0) return [];
    const nowDate = now instanceof Date ? now : new Date(now);
    const cutoffIso = new Date(nowDate.getTime() - hours * 3600 * 1000).toISOString();
    const candidates = this.db.listStaleActiveTopicSessions(cutoffIso);
    const archived = [];
    const touchedRoles = new Set();
    for (const sess of candidates) {
      if (this.orchestrator.roleQueues?.get(sess.role_id)?.activeSessionIds?.has(sess.id)) continue;
      const done = this.db.archiveRoleSession(sess.id);
      if (done) {
        archived.push(done);
        touchedRoles.add(sess.role_id);
      }
    }
    for (const roleId of touchedRoles) {
      this.orchestrator.broadcast("sessions_updated", {
        roleId,
        sessions: this.orchestrator.getRoleSessions(roleId),
      });
    }
    return archived;
  }

  async checkScheduledJobs({ now = new Date() } = {}) {
    if (this.orchestrator.isDraining?.()) return [];
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowIso = nowDate.toISOString();
    const dueJobs = this.db.listDueScheduledJobs(nowIso);
    const results = [];

    for (const job of dueJobs) {
      if (this.firingJobIds.has(job.id)) continue;

      const watchFile = String(job.watch_file || "").trim();
      const isDueByTime = job.run_at <= nowIso;
      let watchTrigger = null;
      let resolvedWatchFile = "";
      let watchSecurityError = "";
      if (watchFile) {
        resolvedWatchFile = resolveCompanyWorkDir(this.orchestrator.paths.companyDir, watchFile);
        const stat = fs.statSync(resolvedWatchFile, { throwIfNoEntry: false });
        if (stat?.isFile()) {
          let realTarget = null;
          try {
            realTarget = fs.realpathSync(resolvedWatchFile);
          } catch {}
          if (!realTarget) {
            if (isDueByTime) watchTrigger = "deadline_fallback";
            else continue;
          } else if (hasSensitiveCredentialSegment(resolvedWatchFile) || hasSensitiveCredentialSegment(realTarget)) {
            watchSecurityError = `安全拦截：watch_file 指向敏感凭据或密钥路径 (${realTarget})`;
          } else {
            watchTrigger = "file_ready";
          }
        } else if (isDueByTime) {
          watchTrigger = "deadline_fallback";
        } else {
          continue;
        }
      } else if (!isDueByTime) {
        continue;
      }

      this.firingJobIds.add(job.id);

      const isSelfPoll = job.from_role === job.to_role && !watchFile && job.schedule_type !== "daily";
      if (isSelfPoll && SELF_UPGRADE_POLL_RE.test(`${job.title || ""}\n${job.description || ""}`)) {
        const pendingUpgrade = this.orchestrator.getPendingUpgrade?.();
        const queuedAtMs = pendingUpgrade?.queuedAt ? Date.parse(pendingUpgrade.queuedAt) : NaN;
        const waitedMs = Number.isFinite(queuedAtMs) ? nowDate.getTime() - queuedAtMs : 0;
        if (pendingUpgrade?.queued && waitedMs < SELF_UPGRADE_MAX_DEFER_MS) {
          const deferredRunAt = new Date(nowDate.getTime() + SELF_UPGRADE_DEFER_MS).toISOString();
          const updatedJob = this.db.updateScheduledJob(job.id, { runAt: deferredRunAt });
          this.db.addTriggerLog(
            job.to_role,
            `schedule:${job.id}`,
            "deferred_for_upgrade",
            `等空闲升级队列仍处 ${pendingUpgrade.stage}（activeCount=${pendingUpgrade.activeCount}），已 0-Token 顺延至 ${deferredRunAt} 以免自轮询阻塞归零`,
            0
          );
          if (updatedJob) this.orchestrator.broadcast("schedule_updated", updatedJob);
          results.push({ jobId: job.id, outcome: "deferred_for_upgrade", runAt: deferredRunAt, job: updatedJob });
          this.firingJobIds.delete(job.id);
          continue;
        }
      }
      const pollKey = isSelfPoll ? buildSelfPollKey(job) : null;
      if (isSelfPoll && pollKey) {
        this._attachSseListener();
        const maxIdlePolls = this._maxIdleSelfPolls();
        const nowMs = nowDate.getTime();
        let pollState = this.circuitBreaker.getSelfPollState(pollKey, { now: nowMs });
        const prevTaskId = job.last_task_id || this.lastSelfPollTaskByKey.get(pollKey) || null;
        if (prevTaskId && prevTaskId !== pollState.lastTaskId) {
          const prevTask = this.db.getTask(prevTaskId);
          const prevDoneMs = prevTask ? Date.parse(prevTask.updated_at || prevTask.created_at) : NaN;
          const resetAtMs = this.circuitBreaker.getSelfPollResetAt(job.from_role);
          const expiredOrSuperseded =
            !prevTask ||
            this.settledSelfPollTaskIds.has(prevTaskId) ||
            (Number.isFinite(prevDoneMs) && nowMs - prevDoneMs >= DEFAULT_SELF_POLL_TTL_MS) ||
            (resetAtMs > 0 && Number.isFinite(prevDoneMs) && prevDoneMs <= resetAtMs);
          if (expiredOrSuperseded) {
            if (this.lastSelfPollTaskByKey.get(pollKey) === prevTaskId) {
              this.lastSelfPollTaskByKey.delete(pollKey);
            }
            this.pendingSelfPollTasks.delete(prevTaskId);
          } else {
            const evalRes = this._evaluateSelfPollTask(prevTaskId, pollState.lastFingerprint);
            if (evalRes.ready) {
              pollState = this.circuitBreaker.recordSelfPollOutcome(pollKey, {
                hadOutput: evalRes.hadOutput,
                fingerprint: evalRes.fingerprint,
                taskId: prevTaskId,
                maxIdlePolls,
                now: nowMs,
              });
              this._markSelfPollTaskSettled(prevTaskId);
              this.pendingSelfPollTasks.delete(prevTaskId);
            }
          }
        }
        if (pollState.tripped || pollState.streak >= maxIdlePolls) {
          const stopped = this._tripSelfPollStopLoss(job, pollKey, pollState.streak, maxIdlePolls);
          results.push(stopped);
          this.firingJobIds.delete(job.id);
          continue;
        }
      }

      const isOnce = job.schedule_type === "once";
      const nextStatus = isOnce ? "fired" : "pending";
      const computeNextRun = () => {
        if (job.schedule_type === "interval") {
          const sec = Math.max(30, Number(job.interval_sec || 30));
          return new Date(nowDate.getTime() + sec * 1000).toISOString();
        }
        if (job.schedule_type === "daily") {
          return computeNextDailyRunAt(job.daily_time, nowDate);
        }
        return job.run_at;
      };

      try {
        if (watchSecurityError) throw new Error(watchSecurityError);
        const targetRole = this.orchestrator._validateDelegationPermission(job.from_role, job.to_role, { allowSelf: true });
        this.circuitBreaker.assertCanRun({
          role: targetRole,
          state: this.orchestrator.getEmployeeState(job.to_role),
          depth: 1,
        });

        const nextRunAt = computeNextRun();
        const watchNote =
          watchTrigger === "file_ready"
            ? `\n\n[产物就绪触发] 监听文件已落盘：${resolvedWatchFile}（早于兜底截止 ${job.run_at} 自动触发）。`
            : watchTrigger === "deadline_fallback"
            ? `\n\n[兜底截止触发] 已到达截止时间 ${job.run_at}，监听文件尚未就绪：${resolvedWatchFile}，请核查后台长跑状态。`
            : "";
        const silentNote = job.silent
          ? "\n\n[内部静默巡检] 本次巡检不自动推送老板。常规情况在内部闭环，仅遇实际 P0 或形成阶段性闭环时" +
            (job.to_role === "ceo" ? "用 co report 汇报。" : "向直属上级汇报。")
          : "";
        const notifyRole = String(job.notify_role || "").trim() || null;
        const rawTargetSessionId = job.target_session_id || null;
        let resolvedJobTargetSessionId = rawTargetSessionId;
        if (job.from_role === job.to_role && rawTargetSessionId) {
          const boundTargetSess = this.db.getRoleSession(rawTargetSessionId);
          resolvedJobTargetSessionId =
            boundTargetSess && boundTargetSess.role_id === job.to_role && boundTargetSess.status === "active"
              ? boundTargetSess.id
              : defaultRoleSessionId(job.to_role);
        }
        const delRes = await this.orchestrator.delegateTask({
          fromRole: job.from_role,
          toRole: job.to_role,
          title: `[定时派单] ${job.title}`,
          description: job.description + watchNote + silentNote,
          cwd: resolveCompanyWorkDir(this.orchestrator.paths.companyDir, job.cwd),
          callerSessionId: job.caller_session_id || null,
          targetSessionId: resolvedJobTargetSessionId,
          parentTaskId: job.parent_task_id || null,
          notifyRole,
          notifySessionId: job.notify_session_id || null,
          newSession: Boolean(job.new_session),
          async: true,
          wakeCaller: Boolean(notifyRole) || (job.from_role === "ceo" && job.from_role !== job.to_role),
        }, { allowSelf: true });

        const updatedJob = this.db.updateScheduledJob(job.id, {
          fireCount: Number(job.fire_count || 0) + 1,
          lastFiredAt: nowIso,
          lastTaskId: delRes.taskId,
          lastError: "",
          status: nextStatus,
          runAt: nextRunAt,
        });
        if (isSelfPoll && pollKey && delRes.taskId) {
          this.lastSelfPollTaskByKey.set(pollKey, delRes.taskId);
          this.pendingSelfPollTasks.set(delRes.taskId, { jobId: job.id, pollKey });
          const settledNow = this.db.getTask(delRes.taskId);
          if (settledNow && settledNow.status !== TASK_STATUS.QUEUED && settledNow.status !== TASK_STATUS.RUNNING) {
            this._handleSelfPollTaskSettled(delRes.taskId);
          }
        }
        const triggerReason =
          watchTrigger === "file_ready"
            ? `产物就绪提前触发：${job.from_role} -> ${job.to_role} (${delRes.taskId})`
            : watchTrigger === "deadline_fallback"
            ? `兜底截止触发：${job.from_role} -> ${job.to_role} (${delRes.taskId})`
            : `定时派单已触发：${job.from_role} -> ${job.to_role} (${delRes.taskId})`;
        this.db.addTriggerLog(
          job.to_role,
          `schedule:${job.id}`,
          "triggered",
          triggerReason,
          0
        );
        this.orchestrator.broadcast("schedule_updated", updatedJob);
        this.orchestrator.broadcast("stats_updated", this.orchestrator.getCombinedStats());
        results.push({ jobId: job.id, outcome: "triggered", triggerReason: watchTrigger || "due", taskId: delRes.taskId, job: updatedJob });
      } catch (err) {
        const failedStatus = isOnce ? "failed" : "pending";
        let nextRunAt = job.run_at;
        if (!isOnce) {
          try {
            nextRunAt = computeNextRun();
          } catch {}
        }
        const updatedJob = this.db.updateScheduledJob(job.id, {
          fireCount: Number(job.fire_count || 0) + 1,
          lastFiredAt: nowIso,
          lastError: err.message,
          status: failedStatus,
          runAt: nextRunAt,
        });
        this.db.addTriggerLog(
          job.to_role,
          `schedule:${job.id}`,
          "failed",
          `定时派单触发失败：${err.message}`,
          0
        );
        const item = this.db.addCeoInboxItem({
          fromRole: job.from_role,
          priority: "urgent",
          title: `⏰ 定时派单失败: ${job.title}`,
          summary: `定时任务 \`${job.id}\` 触发失败。\n- 派单路径：\`${job.from_role}\` -> \`${job.to_role}\`\n- 原定触发时间：${job.run_at}\n- 失败原因：${err.message}`,
        });
        this.orchestrator.broadcast("ceo_inbox_updated", item);
        this.orchestrator.broadcast("schedule_updated", updatedJob);
        this.orchestrator.broadcast("stats_updated", this.orchestrator.getCombinedStats());

        let triagePromise = null;
        if (!this.orchestrator.isDraining?.()) {
          const triageExecId = this.orchestrator._registerActiveExecution({
            roleId: "ceo",
            taskId: null,
            triggerType: "schedule_failed_triage",
          });
          triagePromise = this.orchestrator
            .triageCeoUrgentItem(item)
            .catch((e) => {
              if (!this.orchestrator.disposed) console.error("[Schedule failed triage]", e.message);
            })
            .finally(() => this.orchestrator._finishActiveExecution(triageExecId));
        }
        results.push({ jobId: job.id, outcome: "failed", error: err.message, inboxItem: item, job: updatedJob, promise: triagePromise });
      } finally {
        this.firingJobIds.delete(job.id);
      }
    }

    return results;
  }

  async checkDailyBriefing({ now = new Date(), retryCooldownMs = null } = {}) {
    if (this.orchestrator.isDraining?.()) return { outcome: "skipped_draining" };
    const target = this.companyConfig.dailyBriefingTime || "18:00";
    const dateObj = now instanceof Date ? now : new Date(now);
    const nowMs = dateObj.getTime();
    const today = formatLocalDate(dateObj);
    if (this.lastBriefingDate === today) return { outcome: "already_sent", date: today };
    if (this.briefingInFlight) return { outcome: "in_flight", date: today };

    const hhmm = formatLocalTimeHHMM(dateObj);
    if (hhmm < target) return { outcome: "before_time", date: today, hhmm, target };

    const cooldownMs = Number(
      retryCooldownMs ?? (this.companyConfig.briefingRetryCooldownSec ?? 600) * 1000
    );
    if (
      this.lastBriefingFailedDate === today &&
      cooldownMs > 0 &&
      nowMs - this.lastBriefingAttemptAt < cooldownMs
    ) {
      return { outcome: "retry_cooldown", date: today };
    }

    const unread = this.db.listUnreadBriefingItems();
    const pending = this.stateStore.listDecisions({ status: "pending", limit: 1 });
    if (unread.length === 0 && pending.length === 0) {
      this.lastBriefingDate = today;
      this.db.setSchedulerState("daily_briefing_date", today);
      this.lastBriefingFailedDate = null;
      this.db.addTriggerLog("ceo", "daily-briefing", "skipped_0token", "今日无新巡检项与待拍板事项，免打扰跳过日报", 4000);
      this.orchestrator.broadcast("stats_updated", this.orchestrator.getCombinedStats());
      return { outcome: "skipped_0token", date: today };
    }

    this.briefingInFlight = true;
    this.lastBriefingAttemptAt = nowMs;
    try {
      const res = await this.orchestrator.runCeoDailyBriefing();
      this.lastBriefingDate = today;
      this.db.setSchedulerState("daily_briefing_date", today);
      this.lastBriefingFailedDate = null;
      return { outcome: res?.skipped ? "skipped" : "sent", date: today, result: res };
    } catch (err) {
      this.lastBriefingFailedDate = today;
      this.db.addTriggerLog(
        "ceo",
        "daily-briefing",
        "failed",
        `日报生成失败，冷却后当日可自动重试：${err.message.slice(0, 140)}`,
        0
      );
      this.orchestrator.broadcast("stats_updated", this.orchestrator.getCombinedStats());
      return { outcome: "failed", date: today, error: err.message };
    } finally {
      this.briefingInFlight = false;
    }
  }

  async evaluateTriggers({ forceRoleId = null, ignoreCooldown = false, now = Date.now() } = {}) {
    if (this.orchestrator.isDraining?.()) return [];
    if (!this.enabled && !forceRoleId) return [];
    await ensureCompanyChecksFresh();
    if (this.orchestrator.isDraining?.()) return [];
    const results = [];

    for (const role of this.registry.list()) {
      if (forceRoleId && role.id !== forceRoleId) continue;
      if (!role.enabled) continue;
      const st = this.orchestrator.getEmployeeState(role.id);
      if ([EMPLOYEE_STATUS.WAITING_SUBORDINATES, EMPLOYEE_STATUS.TRIPPED, EMPLOYEE_STATUS.PAUSED].includes(st?.status)) continue;
      const activeCount = st?.activeCount || (st?.status === EMPLOYEE_STATUS.WORKING ? 1 : 0);
      const limit = Math.max(1, Math.floor(Number(role.maxConcurrency) || 1));
      // Multi-slot roles reserve the last slot for foreground work.
      if (activeCount >= Math.max(1, limit - 1)) continue;
      if (limit > 1 && this.orchestrator.hasActiveAutoTrigger(role.id)) continue;

      for (const trig of role.triggers || []) {
        if (trig.enabled === false || (activeCount > 0 && trig.reuseSession === true)) continue;
        const intervalOverrideSec = trig.precheck === "journal_needs_distillation" && hasPendingLessonDelta(this.memoryStore, this.db)
          ? Number(trig.params?.lessonDebounceSec || 3600) : null;
        if (!this.circuitBreaker.canFireTrigger(role, trig, { now, ignoreCooldown, intervalOverrideSec })) continue;

        const paths = this.orchestrator.paths;
        const triggerDir = resolveCompanyWorkDir(paths.companyDir, trig.targetDir);
        const targetDir = triggerDir || resolveCompanyWorkDir(paths.companyDir, this.companyConfig.defaultCwd);
        const check = runPrecheck(trig.precheck || "always_wake", {
          targetDir,
          memoryStore: this.memoryStore,
          db: this.db,
          params: trig.params || {},
          companyDir: paths.companyDir,
          paths,
        });
        if (!check.shouldWake) {
          this.db.addTriggerLog(role.id, trig.id, "skipped_0token", check.reason, check.estimatedTokensSaved || 3000);
          this.orchestrator.broadcast("trigger_log", {
            roleId: role.id,
            triggerId: trig.id,
            outcome: "skipped_0token",
            reason: check.reason,
            ts: new Date().toISOString(),
          });
          this.orchestrator.broadcast("stats_updated", this.orchestrator.getCombinedStats());
          results.push({ roleId: role.id, triggerId: trig.id, outcome: "skipped_0token", reason: check.reason });
          continue;
        }

        this.db.addTriggerLog(role.id, trig.id, "triggered", check.reason, 0);
        this.orchestrator.broadcast("trigger_log", {
          roleId: role.id,
          triggerId: trig.id,
          outcome: "triggered",
          reason: check.reason,
          ts: new Date().toISOString(),
        });

        const prompt = `${trig.prompt || "执行自动巡检任务"}\n\n目标目录：${triggerDir || role.defaultDir || targetDir || "默认"}\n触发依据：${check.reason}\n预检上下文：${JSON.stringify(
          check.context || {},
          null,
          2
        )}`;

        const silentOnSuccess = Boolean(
          trig.silentOnSuccess ||
            trig.params?.silentOnSuccess ||
            trig.precheck === "journal_needs_distillation" ||
            trig.id === "distill-company-memory"
        );
        const promise = this.orchestrator
          .runAutonomousTask({
            roleId: role.id,
            triggerId: trig.id,
            triggerName: trig.name || trig.id,
            reason: check.reason,
            prompt,
            cwd: triggerDir,
            stateless: trig.reuseSession !== true,
            timeoutSec: Number(trig.timeoutSec) > 0 ? Number(trig.timeoutSec) : undefined,
            silentOnSuccess,
          })
          .catch((e) => ({ error: e.message }));

        results.push({ roleId: role.id, triggerId: trig.id, outcome: "triggered", reason: check.reason, promise });
        break;
      }
    }
    return results;
  }
}
