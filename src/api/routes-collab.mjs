import { resolveCompanyWorkDir, toCompanyRelativePath } from "../config/company-config.mjs";
import { defaultRoleSessionId } from "../storage/database.mjs";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { hasSensitiveCredentialSegment, MAX_READABLE_IMAGE_BYTES, resolveReadableImageFile } from "../core/file-guard.mjs";
import { delegationSoftTimeout, validateDelegationCwd, validateNotifyRole } from "../core/delegation.mjs";
import { dailyWindow } from "../execution/circuit-breaker.mjs";
import { computeNextDailyRunAt, formatLocalDate, parseScheduleSpec } from "../autonomy/scheduler.mjs";
import { archiveRoutineCeoInbox, sendOwnerMessageToRole } from "../core/ceo-ops.mjs";
import { validateFeishuRouteMeta } from "../core/feishu-reply.mjs";
import { parseDurationSec } from "../core/orchestrator.mjs";
import { isOwnerDirectRun, visibleTask } from "../domain/task-view.mjs";
import {
  CEO_MSG_MAX_LEN,
  getCallerRoleId,
  parseLimitOffset,
  readJsonBody,
  sendJson,
  slimBarrier,
  slimCeoInboxItem,
  slimMessage,
  slimScheduledJob,
  slimTask,
} from "./http-helpers.mjs";

const imageFormats = new Map([
  ["image/png", { ext: "png", magic: Buffer.from("89504e470d0a1a0a", "hex") }],
  ["image/jpeg", { ext: "jpg", magic: Buffer.from("ffd8ff", "hex") }],
  ["image/webp", { ext: "webp", magic: Buffer.from("RIFF") }],
]);

async function uploadImage(req, paths) {
  const mimeType = String(req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
  const format = imageFormats.get(mimeType);
  if (!format) throw Object.assign(new Error("仅支持 PNG、JPEG 和 WEBP 图片"), { status: 400 });
  const tooLarge = () => Object.assign(new Error("单张图片不能超过 10 MB"), { status: 413 });
  if (Number(req.headers["content-length"]) > MAX_READABLE_IMAGE_BYTES) throw tooLarge();
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_READABLE_IMAGE_BYTES) throw tooLarge();
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  if (!bytes.subarray(0, format.magic.length).equals(format.magic) ||
      (format.ext === "webp" && !bytes.subarray(8, 12).equals(Buffer.from("WEBP")))) {
    throw Object.assign(new Error("图片为空或文件头与声明的格式不符"), { status: 400 });
  }
  const dir = path.join(paths.companyDir, "runtime", "uploads", formatLocalDate());
  const name = `img-${Date.now()}-${randomBytes(4).toString("hex")}.${format.ext}`;
  const file = path.join(dir, name);
  await mkdir(dir, { recursive: true });
  await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
  return { ok: true, path: file, url: "/api/files/raw?path=" + encodeURIComponent(file), name, mimeType, size };
}

function parseDelegationOptions(body, defaults) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("派单参数必须为对象");
  const softTimeout = delegationSoftTimeout(body, defaults);
  if (softTimeout != null) body.softTimeoutSec = parseDurationSec(softTimeout);
  delete body.timeoutSec;
  delete body.timeout;
  if (body.verifyCmd !== undefined || body.verify !== undefined) {
    body.verifyCmd = String(body.verifyCmd ?? body.verify ?? "").trim();
  }
}

function authorizeChildTreeScope({ db, orchestrator, caller, parentTaskId, requestedRoleId, currentTaskId, actionLabel }) {
  if (parentTaskId) {
    const parentTask = db.getTask(parentTaskId);
    if (!parentTask) return { ok: false, status: 404, error: `任务不存在: ${parentTaskId}` };
    if (!orchestrator.canControlTask(caller, parentTask)) {
      return { ok: false, status: 403, error: `越权拦截：${caller} 无权${actionLabel}任务 ${parentTaskId} 的子任务树` };
    }
  } else if (requestedRoleId && requestedRoleId !== caller && !orchestrator.canInspectRoleTasks(caller, requestedRoleId)) {
    return { ok: false, status: 403, error: `越权拦截：${caller} 无权${actionLabel}岗位 ${requestedRoleId} 的子任务树` };
  }
  if (currentTaskId) {
    const curTask = db.getTask(currentTaskId);
    if (!curTask) return { ok: false, status: 404, error: `任务不存在: ${currentTaskId}` };
    if (!orchestrator.canControlTask(caller, curTask)) {
      return { ok: false, status: 403, error: `越权拦截：${caller} 无权${actionLabel}任务 ${currentTaskId} 的子任务树` };
    }
  }
  const targetRoleId = parentTaskId ? null : (requestedRoleId || caller);
  return {
    ok: true,
    targetRoleId,
    scopedCurrentTaskId: !parentTaskId && targetRoleId === caller ? currentTaskId : null,
  };
}

export async function handleCollabRoutes({
  req,
  res,
  url,
  pathname,
  paths,
  configStore,
  db,
  orchestrator,
  rejectIfDraining,
}) {
  if (req.method === "GET" && pathname === "/api/tasks") {
    const { limit, offset } = parseLimitOffset(url, { defaultLimit: 25, maxLimit: 200 });
    const rows = db.listTasks({ limit: limit + 1, offset });
    const hasMore = rows.length > limit;
    const caller = getCallerRoleId(req, url);
    const tasks = (hasMore ? rows.slice(0, limit) : rows).map(task => slimTask(visibleTask(task, caller, id => db.listRunsByTask(id))));
    sendJson(res, 200, { tasks, hasMore, limit, offset });
    return true;
  }
  if (req.method === "GET" && pathname === "/api/tasks/children") {
    const caller = getCallerRoleId(req, url);
    const parentTaskId = (url.searchParams.get("parent") || url.searchParams.get("parentId") || url.searchParams.get("parentTaskId") || "").trim() || null;
    const requestedRoleId = (url.searchParams.get("role") || url.searchParams.get("roleId") || "").trim() || null;
    const currentTaskId = (url.searchParams.get("currentTaskId") || "").trim() || null;
    const all = url.searchParams.get("all") === "1" || url.searchParams.get("all") === "true";

    const auth = authorizeChildTreeScope({
      db, orchestrator, caller, parentTaskId, requestedRoleId, currentTaskId, actionLabel: "查看",
    });
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error });
      return true;
    }

    const rawTasks = orchestrator.getChildTaskTree({
      parentTaskId,
      roleId: auth.targetRoleId,
      currentTaskId: auth.scopedCurrentTaskId,
      activeOnly: !all,
      includeIndependent: true,
      excludeAssignedTo: !parentTaskId && auth.targetRoleId === caller ? caller : null,
    });
    const tasks = rawTasks.map((item) => {
      const { treeDepth, independent, expectsCallback, elapsedMs, elapsedSec, assignedTo, ...row } = item;
      const visible = slimTask(visibleTask(row, caller, (id) => db.listRunsByTask(id)));
      return { ...visible, assignedTo, treeDepth, independent, expectsCallback, elapsedMs, elapsedSec };
    });
    const activeCount = tasks.filter((t) => t.status === "queued" || t.status === "running").length;
    sendJson(res, 200, {
      ok: true,
      scope: { parentId: parentTaskId, roleId: auth.targetRoleId, all },
      count: tasks.length,
      activeCount,
      tasks,
    });
    return true;
  }
  if (req.method === "POST" && pathname === "/api/tasks/abort-children") {
    const body = await readJsonBody(req).catch(() => ({}));
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(res, 400, { error: "请求体必须为对象" });
      return true;
    }
    const caller = getCallerRoleId(req, url, body);
    const rawParent = body.parentTaskId ?? body.taskId;
    if (rawParent !== undefined && rawParent !== null && (typeof rawParent !== "string" || !rawParent.trim())) {
      sendJson(res, 400, { error: "parentTaskId 必须为非空字符串" });
      return true;
    }
    const rawRole = body.roleId;
    if (rawRole !== undefined && rawRole !== null && (typeof rawRole !== "string" || !rawRole.trim())) {
      sendJson(res, 400, { error: "roleId 必须为非空字符串" });
      return true;
    }
    const rawCurrent = body.currentTaskId;
    if (rawCurrent !== undefined && rawCurrent !== null && (typeof rawCurrent !== "string" || !rawCurrent.trim())) {
      sendJson(res, 400, { error: "currentTaskId 必须为非空字符串" });
      return true;
    }
    const parentTaskId = rawParent ? rawParent.trim() : null;
    const requestedRoleId = rawRole ? rawRole.trim() : null;
    const currentTaskId = rawCurrent ? rawCurrent.trim() : null;

    const auth = authorizeChildTreeScope({
      db, orchestrator, caller, parentTaskId, requestedRoleId, currentTaskId, actionLabel: "中止",
    });
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error });
      return true;
    }

    const result = orchestrator.abortChildTasks({
      parentTaskId,
      roleId: auth.targetRoleId,
      currentTaskId: auth.scopedCurrentTaskId,
      requestedBy: caller,
      reason: String(body.reason || "").trim() || `由 ${caller} 一键级联止损名下子任务`,
      excludeTaskIds: [auth.scopedCurrentTaskId, parentTaskId].filter(Boolean),
      excludeRoleId: caller,
    });
    sendJson(res, 200, result);
    return true;
  }
  const taskMatch = pathname.match(/^\/api\/tasks\/([a-z0-9-]+)$/i);
  if (taskMatch && req.method === "GET") {
    const task = db.getTask(taskMatch[1]);
    if (!task) {
      sendJson(res, 404, { error: "Task not found" });
      return true;
    }
    const caller = getCallerRoleId(req, url);
    const runs = db.listRunsByTask(task.id);
    const visibleRuns = caller === "owner" ? runs : runs.filter(run => !isOwnerDirectRun(run));
    sendJson(res, 200, { task: visibleTask(task, caller, () => runs), runs: visibleRuns, latestRun: visibleRuns[0] || null });
    return true;
  }

  if (req.method === "GET" && pathname === "/api/barriers") {
    const { limit, offset } = parseLimitOffset(url, { defaultLimit: 20, maxLimit: 100 });
    const rows = db.listBarriers({ limit: limit + 1, offset });
    const hasMore = rows.length > limit;
    const barriers = (hasMore ? rows.slice(0, limit) : rows).map(slimBarrier);
    sendJson(res, 200, { barriers, hasMore, limit, offset });
    return true;
  }
  if (req.method === "POST" && pathname === "/api/barriers") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req);
    try {
      const barrier = orchestrator.createBarrier({
        callerRole: req._authRole || body.callerRole || body.fromRole || "ceo",
        callerSessionId: body.callerSessionId || null,
        parentTaskId: body.parentTaskId || null,
        title: body.title,
        triggerMode: body.triggerMode || undefined,
        expectedCount: body.expectedCount ?? 0,
        sealed: Boolean(body.sealed),
        notifyOwner: body.notifyOwner,
      });
      sendJson(res, 200, { ok: true, barrierId: barrier.id, barrier });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return true;
  }
  const barrierSealMatch = pathname.match(/^\/api\/barriers\/([a-z0-9-]+)\/seal$/i);
  if (barrierSealMatch && req.method === "POST") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req);
    try {
      const out = await orchestrator.sealBarrier(barrierSealMatch[1], {
        callerRole: req._authRole || body.callerRole || body.fromRole || "owner",
        expectedCount: body.expectedCount,
      });
      sendJson(res, 200, { ok: true, ...out });
    } catch (err) {
      sendJson(res, /not found|不存在/i.test(err.message) ? 404 : 400, { error: err.message });
    }
    return true;
  }
  const barrierMatch = pathname.match(/^\/api\/barriers\/([a-z0-9-]+)$/i);
  if (barrierMatch && req.method === "GET") {
    const detail = orchestrator.getBarrierDetail(barrierMatch[1]);
    if (!detail) {
      sendJson(res, 404, { error: "Barrier not found" });
      return true;
    }
    sendJson(res, 200, detail);
    return true;
  }

  // Internal `co` CLI collaboration endpoints
  if (req.method === "POST" && pathname === "/api/internal/delegate") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req);
    try {
      parseDelegationOptions(body);
      if (req._authRole) body.fromRole = req._authRole;
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return true;
    }
    if (body.fromRole === "ceo" && body.async === undefined && body.sync !== true) {
      body.async = true;
      if (body.wakeCaller === undefined) body.wakeCaller = !body.barrierId;
    }
    sendJson(res, 200, await orchestrator.delegateTask(body));
    return true;
  }
  if (req.method === "POST" && pathname === "/api/internal/delegate-batch") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req);
    try {
      if (Array.isArray(body?.tasks)) body.tasks.forEach(item => parseDelegationOptions(item, body));
      parseDelegationOptions(body);
      sendJson(res, 200, await orchestrator.delegateBatch(req._authRole ? { ...body, fromRole: req._authRole } : body));
    } catch (err) {
      if (err.status !== undefined) throw err;
      sendJson(res, 400, { error: err.message });
    }
    return true;
  }
  if (req.method === "POST" && pathname === "/api/internal/review") {
    const body = await readJsonBody(req);
    if (rejectIfDraining()) return true;
    const callerRole = getCallerRoleId(req, url, body);
    const onRegistered = (id) => res.writeEarlyHints({
      link: `</api/tasks/${id}>; rel="related"`, "x-review-task-id": id,
    });
    sendJson(res, 200, await orchestrator.runUnbiasedReview({ ...body, callerRole, onRegistered }));
    return true;
  }
  if (req.method === "POST" && pathname === "/api/internal/ask") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req);
    const fromRole = req._authRole || (req.headers["x-caller-role"] ? getCallerRoleId(req, url, body) : body.fromRole);
    sendJson(res, 200, await orchestrator.askPeer({ ...body, fromRole }));
    return true;
  }

  // Persistent Scheduled Delegations ()
  if (req.method === "GET" && pathname === "/api/schedules") {
    const status = (url.searchParams.get("status") || "").trim() || null;
    const { limit, offset } = parseLimitOffset(url, { defaultLimit: 25, maxLimit: 200 });
    const rows = db.listScheduledJobs({ status, limit: limit + 1, offset });
    const hasMore = rows.length > limit;
    const jobs = (hasMore ? rows.slice(0, limit) : rows).map(slimScheduledJob);
    const now = new Date();
    const periodic = [];
    for (const role of orchestrator.registry.list()) {
      if (!role.enabled) continue;
      for (const trig of role.triggers) {
        if (trig.enabled === false) continue;
        const last = Number(db.getSchedulerState(`trigger_last_fired:${role.id}:${trig.id}`));
        const intervalSec = Math.max(5, Number(trig.intervalSec || 300), Number(role.circuitBreaker?.cooldownSec || 30));
        const lastDate = new Date(last);
        const dailyTimes = Array.isArray(trig.dailyTimes) && trig.dailyTimes.length ? trig.dailyTimes : null;
        const window = dailyTimes && dailyWindow(dailyTimes, now, trig.catchUpMinutes);
        const pending = window && window !== db.getSchedulerState(`trigger_window:${role.id}:${trig.id}`);
        const nextTimes = dailyTimes?.flatMap(time => {
          try { return [computeNextDailyRunAt(time, now)]; } catch { return []; }
        }).sort();
        const nextDate = new Date(dailyTimes ? (pending ? now : nextTimes[0]) : Math.max(now.getTime(), (last || 0) + intervalSec * 1000));
        periodic.push({ id: trig.id, roleId: role.id, name: trig.name || trig.id,
          ...(dailyTimes ? { dailyTimes } : { intervalSec }), kind: "trigger",
          lastFiredAt: last > 0 && Number.isFinite(lastDate.getTime()) ? lastDate.toISOString() : null,
          nextRunAt: Number.isFinite(nextDate.getTime()) ? nextDate.toISOString() : null });
      }
    }
    const dailyTime = configStore.loadConfig().dailyBriefingTime || "18:00";
    let nextRunAt = null;
    try { nextRunAt = computeNextDailyRunAt(dailyTime, now); } catch { /* Invalid config must not hide manually scheduled jobs. */ }
    periodic.push({ id: "daily-briefing", roleId: "ceo", name: "每日进展简报", dailyTime, kind: "daily_briefing",
      lastFiredAt: db.getSchedulerState("daily_briefing_date") || null, nextRunAt });
    sendJson(res, 200, { jobs, hasMore, limit, offset, periodic });
    return true;
  }
  if (req.method === "POST" && pathname === "/api/schedules") {
    const body = await readJsonBody(req);
    const fromRole = getCallerRoleId(req, url, body);
    const toRole = String(body.toRole || "").trim();
    const description = String(body.description || "").trim();
    if (!toRole || !description) {
      sendJson(res, 400, { error: "toRole 与 description 为必填项" });
      return true;
    }
    try {
      orchestrator._validateDelegationPermission(fromRole, toRole, { allowSelf: true });
    } catch (err) {
      const code = /越级|权限/.test(err.message) ? 403 : 400;
      sendJson(res, code, { error: err.message });
      return true;
    }
    let spec;
    try {
      spec = parseScheduleSpec({
        at: body.at,
        in: body.in,
        inSec: body.inSec,
        every: body.every,
        everySec: body.everySec,
        daily: body.daily,
      });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return true;
    }
    if (body.silent !== undefined && typeof body.silent !== "boolean") {
      sendJson(res, 400, { error: "silent 须为布尔值" });
      return true;
    }
    const jobCwd = resolveCompanyWorkDir(paths.companyDir, body.cwd || null);
    let watchFile = "";
    let watchFileExists = false;
    if (body.watchFile !== undefined || body.whenFile !== undefined) {
      const rawWatch = body.watchFile !== undefined ? body.watchFile : body.whenFile;
      if (typeof rawWatch !== "string" || !rawWatch.trim() || rawWatch.includes("\0")) {
        sendJson(res, 400, { error: "watchFile 必须为非空且不含 NUL 的文件路径" });
        return true;
      }
      if (spec.scheduleType !== "once") {
        sendJson(res, 400, { error: "--when-file 仅允许配合单次定时（--in / --at），不能与 --every / --daily 同用" });
        return true;
      }
      const rawTrimmed = rawWatch.trim();
      if (rawTrimmed.split(/[\\/]+/).some((seg) => seg === "..")) {
        sendJson(res, 403, { error: "安全拦截：watchFile 禁止包含 .. 路径段" });
        return true;
      }
      const resolvedWatch = path.resolve(jobCwd || paths.companyDir, rawTrimmed);
      let realWatch = resolvedWatch;
      try {
        realWatch = fs.realpathSync(resolvedWatch);
      } catch {}
      if (
        hasSensitiveCredentialSegment(rawTrimmed) ||
        hasSensitiveCredentialSegment(resolvedWatch) ||
        hasSensitiveCredentialSegment(realWatch)
      ) {
        sendJson(res, 403, { error: "安全拦截：watchFile 禁止监听敏感凭据或密钥路径" });
        return true;
      }
      const watchStat = fs.statSync(resolvedWatch, { throwIfNoEntry: false });
      if (watchStat?.isDirectory()) {
        sendJson(res, 400, { error: `watchFile 不能指向已存在目录：${resolvedWatch}` });
        return true;
      }
      watchFileExists = Boolean(watchStat?.isFile());
      watchFile = toCompanyRelativePath(paths.companyDir, resolvedWatch);
    }
    let notifyRole = "";
    if (body.notifyRole !== undefined || body.notify !== undefined) {
      const rawNotify = body.notifyRole !== undefined ? body.notifyRole : body.notify;
      try {
        notifyRole = validateNotifyRole({ fromRole, toRole, notifyRole: rawNotify, registry: orchestrator.registry });
      } catch (err) {
        sendJson(res, err.status || 400, { error: err.message });
        return true;
      }
    }
    if (fromRole === toRole && fromRole !== "ceo" && fromRole !== "owner") {
      if (spec.scheduleType === "interval" && spec.intervalSec < 60) {
        sendJson(res, 400, { error: "自定时周期间隔至少 60 秒" });
        return true;
      }
      if (db.countPendingSelfSchedules(fromRole) >= 3) {
        sendJson(res, 400, { error: "每个岗位最多 3 个待触发自定时" });
        return true;
      }
    }
    const rawCallerSessionId =
      typeof body.callerSessionId === "string" && body.callerSessionId.trim() ? body.callerSessionId.trim() : null;
    const rawExplicitTargetSessionId = String(body.targetSessionId ?? body.sessionId ?? "").trim() || null;
    let targetSessionId = null;
    if (rawExplicitTargetSessionId) {
      const defTargetId = defaultRoleSessionId(toRole);
      if (rawExplicitTargetSessionId === defTargetId) {
        const targetRoleObj = orchestrator.registry.get(toRole);
        targetSessionId = db.ensureDefaultRoleSession(toRole, { runtime: targetRoleObj?.runtime || null }).id;
      } else {
        const existingSess = db.getRoleSession(rawExplicitTargetSessionId);
        if (!existingSess || existingSess.role_id !== toRole) {
          sendJson(res, 400, { error: `指定会话 ${rawExplicitTargetSessionId} 不存在或不属于岗位 ${toRole}` });
          return true;
        }
        targetSessionId = existingSess.id;
      }
    } else if (fromRole === toRole) {
      const callerSess = rawCallerSessionId ? db.getRoleSession(rawCallerSessionId) : null;
      if (callerSess && callerSess.role_id === toRole && callerSess.status === "active") {
        targetSessionId = callerSess.id;
      } else {
        targetSessionId = defaultRoleSessionId(toRole);
      }
    }
    const resolvedParentTaskId = orchestrator.resolveLiveTaskId(body.parentTaskId, rawCallerSessionId);
    const notifySessionId =
      notifyRole && notifyRole !== fromRole
        ? orchestrator.resolveOriginatingSessionId({
            targetRoleId: notifyRole,
            parentTaskId: resolvedParentTaskId,
            callerSessionId: rawCallerSessionId,
          })
        : null;
    const job = db.createScheduledJob({
      silent: body.silent,
      title: String(body.title || "").trim() || description.slice(0, 50),
      fromRole,
      toRole,
      description,
      cwd: toCompanyRelativePath(paths.companyDir, body.cwd || null),
      callerSessionId: rawCallerSessionId,
      targetSessionId,
      parentTaskId: resolvedParentTaskId,
      watchFile,
      notifyRole,
      notifySessionId,
      newSession: Boolean(body.newSession),
      scheduleType: spec.scheduleType,
      runAt: spec.runAt,
      intervalSec: spec.intervalSec,
      dailyTime: spec.dailyTime,
    });
    orchestrator.broadcast("schedule_updated", job);
    sendJson(res, 200, { ok: true, job, watchFileExists });
    return true;
  }
  const scheduleCancelMatch = pathname.match(/^\/api\/schedules\/([a-z0-9-]+)\/cancel$/i);
  if (scheduleCancelMatch && req.method === "POST") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req).catch(() => ({}));
    const callerId = getCallerRoleId(req, url, body);
    const existing = db.getScheduledJob(scheduleCancelMatch[1]);
    if (!existing) {
      sendJson(res, 404, { error: "Scheduled job not found" });
      return true;
    }
    if (callerId !== "owner" && callerId !== "ceo" && existing.from_role !== callerId) {
      sendJson(res, 403, { error: `权限不足：${callerId} 无权取消 ${existing.from_role} 创建的定时任务` });
      return true;
    }
    const job = db.cancelScheduledJob(existing.id);
    orchestrator.broadcast("schedule_updated", job);
    sendJson(res, 200, { ok: true, job });
    return true;
  }
  const scheduleMatch = pathname.match(/^\/api\/schedules\/([a-z0-9-]+)$/i);
  if (scheduleMatch && req.method === "GET") {
    const job = db.getScheduledJob(scheduleMatch[1]);
    if (!job) {
      sendJson(res, 404, { error: "Scheduled job not found" });
      return true;
    }
    sendJson(res, 200, { job });
    return true;
  }
  // CEO Inbox & Chat
  if (req.method === "GET" && pathname === "/api/internal/notices") {
    const roleId = getCallerRoleId(req, url);
    sendJson(res, 200, { messages: db.listMessages(`role:${roleId}`, 25) });
    return true;
  }

  if (req.method === "GET" && pathname === "/api/ceo-inbox") {
    const status = (url.searchParams.get("status") || "").trim() || null;
    const { limit, offset } = parseLimitOffset(url, { defaultLimit: 25, maxLimit: 200 });
    const rows = db.listCeoInbox({ status, limit: limit + 1, offset });
    const hasMore = rows.length > limit;
    const ceoInbox = (hasMore ? rows.slice(0, limit) : rows).map(slimCeoInboxItem);
    sendJson(res, 200, {
      ceoInbox,
      hasMore,
      limit,
      offset,
      stats: orchestrator.getCombinedStats(),
    });
    return true;
  }
  const inboxMatch = pathname.match(/^\/api\/ceo-inbox\/(\d+)$/);
  if (inboxMatch && req.method === "GET") {
    const item = db.getCeoInboxItem(inboxMatch[1]);
    if (!item) {
      sendJson(res, 404, { error: "Inbox item not found" });
      return true;
    }
    sendJson(res, 200, { item });
    return true;
  }
  if (req.method === "POST" && pathname === "/api/ceo-inbox/archive") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req).catch(() => ({}));
    if (body?.includeUrgent === true) {
      const callerId = getCallerRoleId(req, url, body);
      if (callerId !== "owner" && callerId !== "ceo") {
        sendJson(res, 403, { error: `权限不足：仅 owner 或 ceo 可强制核销 urgent 收件箱项 (${callerId})` });
        return true;
      }
    }
    sendJson(res, 200, await archiveRoutineCeoInbox(orchestrator, body));
    return true;
  }

  const chatMatch = pathname.match(/^\/api\/(ceo|roles\/([a-z0-9-]+))\/(messages|chat|message|clear)(?:\/([^/]+))?$/);
  const [, , directRole, chatAction, rawMessageId] = chatMatch || [];
  const messageId = rawMessageId ? decodeURIComponent(rawMessageId) : null;
  const chatRole = directRole || "ceo";
  if (chatMatch && getCallerRoleId(req, url) !== "owner") {
    sendJson(res, 403, { error: "仅老板可以使用岗位直连" });
    return true;
  }
  if (directRole && !orchestrator.registry.get(directRole)) {
    sendJson(res, 404, { error: "Role not found" });
    return true;
  }
  const sourceLabelForRun = (r, roleId) => {
    const tt = String(r?.trigger_type || "");
    const by = r?.task_created_by || "";
    if (tt === "delegation" || tt === "delegation_async" || tt === "delegation_barrier") {
      if (by === "ceo") return "👔 CEO 派单";
      if (by === roleId) return "⏰ 自定时回检";
      return by ? `📨 上级派单 (${by})` : "📨 任务派单";
    }
    if (tt === "peer_ask") return by ? `🤝 同事询问 (${by})` : "🤝 同事询问";
    if (tt === "async_delegate_callback") return by ? `↩️ 下属回推 (${by})` : "↩️ 下属回推";
    if (tt === "subordinate_self_heal") return by ? `🩺 下属自愈 (${by})` : "🩺 异常自愈";
    if (tt === "manual") return "🖱 手动触发";
    if (tt.startsWith("auto:")) return "⏱ 定时/预检";
    return `📋 系统触发 (${tt || "auto"})`;
  };
  const formatRunInstruction = (r) => {
    const title = String(r?.task_title || "").trim();
    const rawDesc = String(r?.task_description || "").trim();
    const parentSummary = String(r?.parent_result_summary || "").trim();
    const desc =
      r?.trigger_type === "async_delegate_callback" && parentSummary.length > rawDesc.length
        ? parentSummary
        : rawDesc;
    if (title && desc && desc !== title) return `${title}\n\n${desc}`;
    return desc || title || String(r?.prompt_preview || "").trim() || String(r?.trigger_type || "运行任务");
  };
  const formatRunReply = (r) =>
    r.status === "failed"
      ? String(r.error_text || r.output_text || "执行失败").trim()
      : String(r.output_text || "（已完成，无文本回复）").trim();
  const slimTimelineItem = (m) => ({
    ...slimMessage(m, CEO_MSG_MAX_LEN),
    ...(m.sourceLabel ? { sourceLabel: m.sourceLabel } : {}),
    ...(m.trace ? { trace: m.trace } : {}),
    ...(m.task_id ? { task_id: m.task_id } : {}),
    ...(m.run_id ? { run_id: m.run_id } : {}),
  });

  if (req.method === "GET" && chatAction === "messages" && !messageId) {
    const { limit } = parseLimitOffset(url, { defaultLimit: 20, maxLimit: 100 });
    const rawBefore = url.searchParams.get("beforeId");
    const cursor = rawBefore !== null ? rawBefore.trim() : "";
    const lite = url.searchParams.get("lite") === "1" || url.searchParams.get("lite") === "true";
    const sessionId = url.searchParams.get("sessionId")?.trim() || null;
    const view = chatRole === "ceo" ? url.searchParams.get("view")?.trim().toLowerCase() : null;
    const fetchLimit = cursor ? limit + 2 : limit + 1;
    const runItemMatch = chatRole !== "ceo" && cursor.match(/^run:([^:]+):(in|out)$/);
    const anchorRun = runItemMatch && db.getRunTimelineEntry(chatRole, runItemMatch[1]);
    const anchorMsg = cursor && !runItemMatch && db.getMessage(cursor);
    if (cursor && !anchorRun && anchorMsg?.channel !== chatRole) {
      sendJson(res, 200, { messages: [], hasMore: false });
      return true;
    }
    const anchorTs = anchorRun
      ? (runItemMatch[2] === "in" ? anchorRun.started_at : anchorRun.ended_at || anchorRun.started_at)
      : anchorMsg?.created_at;
    const pageOpts = { limit: fetchLimit, sessionId, beforeTs: anchorTs };
    const msgs = db.listMessages(chatRole, { ...pageOpts, chat: true, view, beforeId: anchorMsg?.id });
    const runs = chatRole === "ceo" ? [] :
      db.listRoleTimelineRuns(chatRole, { ...pageOpts, beforeRunRowId: anchorRun?.run_rowid });

    const hasOlderMsgs = msgs.length >= fetchLimit;
    const hasOlderRuns = runs.length >= fetchLimit;
    const timeline = [];
    const shownTraces = new Set();
    for (const m of msgs) {
      const incoming = m.action && m.recipient === chatRole;
      const linkedRun = m.task_id && (incoming || m.sender === chatRole) ? db.chatRun(chatRole, m.task_id, m.action) : null;
      const trace = linkedRun && (incoming || (!m.action && m.sender === chatRole)) &&
        !shownTraces.has(linkedRun.id) && linkedRun.status !== "running" && linkedRun.trace_count
        ? { runId: linkedRun.id, toolCount: linkedRun.tool_count, eventCount: linkedRun.trace_count, status: linkedRun.status }
        : null;
      if (trace) shownTraces.add(trace.runId);
      const sourceLabel = m.action
        ? incoming && m.action.startsWith("delegate") && m.sender === "ceo" ? "👔 CEO 派单"
          : m.sender === chatRole && m.action === "reply" ? "💬 本人回复" : null
        : chatRole === "ceo" ? null : m.sender === "owner" ? "你（老板）"
          : m.sender === chatRole ? "💬 本人回复" : `⚠️ 提醒 (${m.sender})`;
      timeline.push({
        ...m, ...(sourceLabel && { sourceLabel }), ...(trace && { trace }),
        ...(linkedRun && { run_id: linkedRun.id }),
        _sortTs: m.created_at || "", _sortOrder: 1, _tie: Number(m.id),
      });
    }
    for (const r of runs) {
      const trace =
        r.status !== "running" && (Number(r.trace_count) > 0 || Number(r.tool_count) > 0)
          ? { runId: r.id, toolCount: Number(r.tool_count || 0), eventCount: Number(r.trace_count || 0), status: r.status }
          : null;
      timeline.push({
        id: `run:${r.id}:in`,
        channel: chatRole,
        sender: r.task_created_by || "scheduler",
        recipient: chatRole,
        task_id: r.task_id,
        run_id: r.id, session_id: r.session_id,
        kind: "instruction",
        sourceLabel: sourceLabelForRun(r, chatRole),
        content: formatRunInstruction(r),
        created_at: r.started_at,
        ...(trace ? { trace } : {}),
        _sortTs: r.started_at || "",
        _sortOrder: 0,
        _tie: Number(r.run_rowid) || 0,
      });
      if (r.status !== "running" && r.status !== "queued") {
        timeline.push({
          id: `run:${r.id}:out`,
          channel: chatRole,
          sender: chatRole,
          recipient: r.task_created_by || "ceo",
          task_id: r.task_id,
          run_id: r.id, session_id: r.session_id,
          kind: r.status === "failed" ? "error" : "reply",
          sourceLabel: r.status === "failed" ? "❌ 执行失败" : "💬 本人回复",
          content: formatRunReply(r),
          created_at: r.ended_at || r.started_at,
          _sortTs: r.ended_at || r.started_at || "",
          _sortOrder: 2,
          _tie: Number(r.run_rowid) || 0,
        });
      }
    }
    timeline.sort((a, b) =>
      String(a._sortTs).localeCompare(String(b._sortTs)) ||
      (a._sortOrder === 1 || b._sortOrder === 1 ? a._sortOrder - b._sortOrder || a._tie - b._tie : a._tie - b._tie || a._sortOrder - b._sortOrder) ||
      String(a.id).localeCompare(String(b.id))
    );
    let pool = timeline;
    if (cursor) {
      const idx = timeline.findIndex((x) => String(x.id) === cursor);
      pool = idx >= 0 ? timeline.slice(0, idx) : timeline.filter((x) => String(x._sortTs) < String(anchorTs));
    }
    const hasMore = pool.length > limit || hasOlderMsgs || hasOlderRuns;
    const page = pool.length > limit ? pool.slice(pool.length - limit) : pool;
    const messages = page.map(({ _sortTs, _sortOrder, _tie, ...rest }) => (lite ? slimTimelineItem(rest) : rest));
    sendJson(res, 200, { messages, hasMore });
    return true;
  }
  if (chatAction === "messages" && messageId && req.method === "GET") {
    const runItemMatch = chatRole !== "ceo" ? messageId.match(/^run:([^:]+):(in|out)$/) : null;
    if (runItemMatch) {
      const [, runId, dir] = runItemMatch;
      const run = db.getRunTimelineEntry(chatRole, runId);
      if (!run) {
        sendJson(res, 404, { error: "Message not found" });
        return true;
      }
      sendJson(res, 200, {
        message: {
          id: messageId,
          channel: chatRole,
          sender: dir === "in" ? run.task_created_by || "scheduler" : chatRole,
          recipient: dir === "in" ? chatRole : run.task_created_by || "ceo",
          task_id: run.task_id,
          run_id: run.id,
          kind: dir === "in" ? "instruction" : run.status === "failed" ? "error" : "reply",
          sourceLabel: dir === "in" ? sourceLabelForRun(run, chatRole) : run.status === "failed" ? "❌ 执行失败" : "💬 本人回复",
          content: dir === "in" ? formatRunInstruction(run) : formatRunReply(run),
          created_at: dir === "in" ? run.started_at : run.ended_at || run.started_at,
        },
      });
      return true;
    }
    const message = db.getMessage(messageId);
    if (message?.channel !== chatRole) {
      sendJson(res, 404, { error: "Message not found" });
      return true;
    }
    sendJson(res, 200, { message });
    return true;
  }

  if (req.method === "POST" && pathname === "/api/ceo/upload-image") {
    sendJson(res, 201, await uploadImage(req, paths));
    return true;
  }
  if (req.method === "POST" && !messageId && (chatAction === "chat" || chatAction === "message")) {
    if (chatRole !== "ceo" && rejectIfDraining()) return true;
    const body = await readJsonBody(req);
    if (getCallerRoleId(req, url, body) !== "owner") {
      sendJson(res, 403, { error: "仅老板可以使用岗位直连" });
      return true;
    }
    const text = String(body?.message || "").trim();
    const images = body?.images === undefined ? [] : body.images;
    if (!Array.isArray(images) || images.length > 5 || images.some(p => typeof p !== "string")) {
      throw Object.assign(new Error("images 须为最多 5 个图片路径组成的数组"), { status: 400 });
    }
    if (!text && !images.length) {
      sendJson(res, 400, { error: "请填写消息或添加图片" });
      return true;
    }
    const companyConfig = images.length ? configStore.loadConfig() : null;
    const validImages = images.map(p => {
      const file = resolveReadableImageFile(p, { paths, companyConfig, readContent: false });
      if (!file.ok) throw Object.assign(new Error(file.error), { status: 400 });
      return file.path;
    });
    const cwd = validateDelegationCwd(body.cwd, { role: orchestrator.registry.get(chatRole), triggerType: "owner_chat" });
    const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : null;
    if (sessionId) {
      const existingSess = db.getRoleSession(sessionId);
      if (existingSess && existingSess.role_id === chatRole && existingSess.status === "archived") {
        sendJson(res, 403, { error: "已归档话题为只读状态，请先重新激活后再发送消息" });
        return true;
      }
      orchestrator._resolvePlatformSession(chatRole, sessionId);
    }
    const promise = sendOwnerMessageToRole(orchestrator, chatRole, text, { sessionId, images: validImages, cwd });
    if (body.wait === true) {
      sendJson(res, 200, await promise);
      return true;
    }
    promise.catch((err) => console.error(`[${chatRole === "ceo" ? "CEO" : chatRole} chat error]`, err.message));
    sendJson(res, 202, { accepted: true });
    return true;
  }
  if (req.method === "POST" && pathname === "/api/ceo/route-session") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req);
    const callerId = getCallerRoleId(req, url, body);
    if (callerId !== "ceo") {
      sendJson(res, 403, { error: `越权拦截：仅 CEO 可路由消息至目标 CEO 会话（当前调用方: ${callerId}）` });
      return true;
    }
    const sessionId = typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
    const text = String(body?.message ?? body?.text ?? "").trim();
    if (!sessionId) {
      sendJson(res, 400, { error: "sessionId 为必填项" });
      return true;
    }
    if (!text) {
      sendJson(res, 400, { error: "message 不能为空" });
      return true;
    }
    const defCeoId = defaultRoleSessionId("ceo");
    const existingSess = db.getRoleSession(sessionId);
    if (sessionId !== defCeoId) {
      if (!existingSess || existingSess.role_id !== "ceo") {
        sendJson(res, 404, { error: `CEO 会话不存在: ${sessionId}` });
        return true;
      }
      if (existingSess.status === "archived") {
        sendJson(res, 403, { error: "已归档话题为只读状态，请先重新激活后再路由消息" });
        return true;
      }
    }
    const routeCheck = validateFeishuRouteMeta({
      source: body?.source,
      replyChannel: body?.replyChannel,
      replyUserId: body?.replyUserId ?? body?.replyUser,
      replyChatId: body?.replyChatId ?? body?.replyChat,
      sourceMessageId: body?.sourceMessageId ?? body?.sourceMsgId,
    });
    if (!routeCheck.ok) {
      sendJson(res, 400, { error: routeCheck.error });
      return true;
    }
    const resolvedSess = orchestrator._resolvePlatformSession("ceo", sessionId);
    const topicTitle = String(body?.topicTitle || resolvedSess?.title || (sessionId === defCeoId ? "CEO 默认会话" : "CEO 话题")).trim();
    const feishuReply = routeCheck.binding ? { ...routeCheck.binding, topicTitle } : null;
    const cwd = validateDelegationCwd(body?.cwd, { role: orchestrator.registry.get("ceo"), triggerType: "owner_chat" });
    const promise = sendOwnerMessageToRole(orchestrator, "ceo", text, {
      sessionId: resolvedSess.id,
      cwd,
      feishuReply,
    });
    if (body?.wait === true) {
      const out = await promise;
      sendJson(res, 200, {
        ...out,
        ok: true,
        runtimeSessionId: out.sessionId || null,
        sessionId: resolvedSess.id,
        topicTitle,
        replyChannel: feishuReply?.replyChannel || "",
      });
      return true;
    }
    promise.catch((err) => console.error("[CEO route-session error]", err.message));
    sendJson(res, 202, {
      ok: true,
      accepted: true,
      sessionId: resolvedSess.id,
      topicTitle,
      replyChannel: feishuReply?.replyChannel || "",
    });
    return true;
  }
  if (req.method === "POST" && pathname === "/api/ceo/report") {
    const body = await readJsonBody(req);
    const callerId = getCallerRoleId(req, url, body);
    if (callerId !== "ceo") {
      sendJson(res, 403, { error: `越权拦截：仅 CEO 可向老板推送正式汇报（当前调用方: ${callerId}）` });
      return true;
    }
    const result = orchestrator.publishCeoReport({
      content: body?.content ?? body?.message ?? body?.text,
      title: body?.title || "",
      taskId: body?.taskId || null,
      sessionId: body?.sessionId || null,
      progress: Boolean(body?.progress),
    });
    sendJson(res, 200, result);
    return true;
  }
  if (req.method === "POST" && pathname === "/api/ceo/briefing") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req);
    const promise = orchestrator.runCeoDailyBriefing();
    if (body.wait === true) {
      sendJson(res, 200, await promise);
      return true;
    }
    promise.catch((err) => console.error("[CEO briefing error]", err.message));
    sendJson(res, 202, { accepted: true });
    return true;
  }
  if (req.method === "POST" && chatAction === "clear" && !messageId) {
    const body = await readJsonBody(req);
    const rawSessionId =
      (typeof body?.sessionId === "string" && body.sessionId.trim()) ||
      (url.searchParams.get("sessionId") || "").trim() ||
      null;
    const sessionId = rawSessionId || (chatRole === "ceo" ? defaultRoleSessionId("ceo") : null);
    if (sessionId) {
      const existing = db.getRoleSession(sessionId);
      if (existing && existing.role_id === chatRole && existing.status === "archived") {
        sendJson(res, 403, { error: "已归档话题为只读状态，不可清空消息" });
        return true;
      }
    }
    db.clearMessages(chatRole, { ownerOnly: chatRole !== "ceo", sessionId });
    sendJson(res, 200, { ok: true, ...(sessionId ? { sessionId } : {}) });
    return true;
  }

  return false;
}
