import { recordActivity, recordRequest } from "./chat-activity.mjs";
import { BARRIER_STATUS, BARRIER_TRIGGER_MODE, TASK_STATUS } from "../domain/types.mjs";
import {
  delegationSoftTimeout,
  deliverUnifiedReply,
  hasPendingSubtasksForOrigin,
  isEligibleOriginForReply,
  loadRefFileAnchors,
  normalizeResourceLocks,
  normalizeTaskTier,
  resolveDelegationCwd,
  resolveOriginTaskForTurn,
  validateDelegationCwd,
} from "./delegation.mjs";

export function createBarrier(
  orch,
  {
    callerRole = "ceo",
    callerSessionId = null,
    parentTaskId = null,
    title = "多部门并行批次",
    triggerMode = BARRIER_TRIGGER_MODE.ALL_OR_ANY_FAIL,
    expectedCount = 0,
    sealed = false,
    notifyOwner = null,
  }
) {
  const validModes = Object.values(BARRIER_TRIGGER_MODE);
  if (!validModes.includes(triggerMode)) {
    throw new Error(`无效的 Barrier 触发模式: ${triggerMode}（支持 ${validModes.join(" | ")}）`);
  }
  if (callerRole !== "owner" && !orch.registry.get(callerRole)) {
    throw new Error(`发起岗位不存在: ${callerRole}`);
  }
  const shouldNotify = notifyOwner === null || notifyOwner === undefined ? callerRole === "ceo" : Boolean(notifyOwner);
  const barrier = orch.db.createBarrier({
    id: orch._uid("bar"),
    title: String(title || "多部门并行批次").trim(),
    callerRole,
    callerSessionId: callerSessionId || null,
    parentTaskId: parentTaskId || null,
    triggerMode,
    expectedCount,
    sealed,
    notifyOwner: shouldNotify,
  });
  orch.broadcast("barrier_updated", barrier);
  return barrier;
}

export function getBarrierDetail(orch, barrierId) {
  const barrier = orch.db.getBarrier(barrierId);
  if (!barrier) return null;
  const tasks = orch.db.listTasksByBarrier(barrierId);
  return { barrier, tasks };
}

export async function sealBarrier(orch, barrierId, { callerRole = "owner", expectedCount = null } = {}) {
  const existing = orch.db.getBarrier(barrierId);
  if (!existing) throw new Error(`Barrier 不存在: ${barrierId}`);
  if (callerRole !== "owner" && existing.caller_role !== callerRole) {
    throw new Error(`权限不足：${callerRole} 无权封口 ${existing.caller_role} 创建的 Barrier`);
  }
  const sealed = orch.db.sealBarrier(barrierId, { expectedCount });
  orch.broadcast("barrier_updated", sealed);
  const evalRes = await evaluateBarrier(orch, barrierId);
  return {
    barrier: orch.db.getBarrier(barrierId),
    triggered: Boolean(evalRes?.triggered),
    triggerReason: evalRes?.triggerReason || sealed.trigger_reason || "",
  };
}

export async function delegateBatch(
  orch,
  {
    fromRole = "ceo",
    callerSessionId = null,
    targetSessionId = null,
    newTopic = "",
    resourceLocks = [],
    locks = [],
    lock = [],
    title = "",
    triggerMode = BARRIER_TRIGGER_MODE.ALL_OR_ANY_FAIL,
    notifyOwner = null,
    cwd: rawCwd,
    dir,
    callerCwd = null,
    parentTaskId = null,
    depth = 0,
    tasks = [],
    verifyCmd = "",
    tier,
    refFiles = [],
    actionTags = [],
    ...timeouts
  }
) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error("delegateBatch 需要至少 1 条子任务（tasks 不能为空数组）");
  }
  const fileOptions = { paths: orch.paths, companyConfig: orch.configStore?.loadConfig?.(), fallbackCwd: callerCwd };
  const cwd = validateDelegationCwd(resolveDelegationCwd(rawCwd ?? dir, callerCwd));
  const batchTier = normalizeTaskTier(tier);
  const batchLocks = normalizeResourceLocks(resourceLocks, locks, lock);
  const batchAnchors = loadRefFileAnchors(refFiles, { ...fileOptions, cwd });
  const normalized = tasks.map((item, idx) => {
    const toRole = String(item?.toRole || item?.to || "").trim();
    const description = String(item?.description || item?.task || "").trim();
    if (!toRole) throw new Error(`第 ${idx + 1} 条子任务缺少目标岗位 toRole`);
    if (!description) throw new Error(`第 ${idx + 1} 条子任务 (${toRole}) 缺少任务描述 description`);
    const targetRole = orch._validateDelegationPermission(fromRole, toRole);
    const taskCwd = validateDelegationCwd(resolveDelegationCwd(item.cwd ?? item.dir, callerCwd) ?? cwd, { role: targetRole });
    const { refFiles: itemRefs = refFiles } = item;
    const itemLocks = normalizeResourceLocks(batchLocks, item.resourceLocks, item.locks, item.lock);
    const itemTitle = String(item.title || description.slice(0, 50)).trim();
    const resolvedTargetSessionId = orch.resolveTargetSessionForDelegation({
      fromRole,
      toRole,
      callerSessionId: callerSessionId || null,
      targetSessionId: item.targetSessionId || item.session || targetSessionId || null,
      newTopic: item.newTopic || newTopic || "",
      title: itemTitle,
      cwd: taskCwd || "",
      resourceLocks: itemLocks,
    });
    return {
      toRole,
      title: itemTitle,
      description,
      cwd: taskCwd,
      targetSessionId: resolvedTargetSessionId,
      resourceLocks: itemLocks,
      refAnchors: itemRefs === refFiles && taskCwd === cwd ? batchAnchors : loadRefFileAnchors(itemRefs, { ...fileOptions, cwd: taskCwd }),
      newSession: Boolean(item.newSession),
      softTimeoutSec: delegationSoftTimeout(item, timeouts),
      verifyCmd: String(item.verifyCmd ?? item.verify ?? verifyCmd ?? "").trim(),
      tier: normalizeTaskTier(item.tier ?? batchTier),
      actionTags: item.actionTags ?? actionTags,
    };
  });

  const batchTitle =
    String(title || "").trim() || `多部门并行任务 (${normalized.map((t) => t.toRole).join(", ")})`;

  const barrier = createBarrier(orch, {
    callerRole: fromRole,
    callerSessionId: callerSessionId || null,
    parentTaskId: parentTaskId || null,
    title: batchTitle,
    triggerMode,
    expectedCount: normalized.length,
    sealed: true,
    notifyOwner,
  });

  // Synchronously persist all child tasks BEFORE launching any async worker so fast failures
  // never race ahead of sibling task creation.
  const prepared = normalized.map((item) => {
    const childTask = orch.db.createTask({
      id: orch._uid("task"),
      parentId: parentTaskId || null,
      barrierId: barrier.id,
      title: item.title,
      description: item.description,
      createdBy: fromRole,
      assignedTo: item.toRole,
      callerSessionId: callerSessionId || null,
      targetSessionId: item.targetSessionId,
      resourceLocks: item.resourceLocks,
      depth: depth + 1,
      verifyCmd: item.verifyCmd,
      expectsCallback: true,
    });
    recordRequest(orch, childTask, "batch");
    orch.broadcast("task_updated", childTask);
    return { item, childTask };
  });

  const latestBarrier = orch.db.getBarrier(barrier.id);
  orch.broadcast("barrier_updated", latestBarrier);

  for (const { item, childTask } of prepared) {
    orch._startAsyncDelegation({
      fromRole,
      toRole: item.toRole,
      childTask,
      targetSessionId: item.targetSessionId,
      resourceLocks: item.resourceLocks,
      refAnchors: item.refAnchors,
      cwd: item.cwd,
      newSession: item.newSession,
      depth,
      wakeCaller: false,
      barrierId: barrier.id,
      softTimeoutSec: item.softTimeoutSec,
      verifyCmd: item.verifyCmd,
      tier: item.tier,
      actionTags: item.actionTags,
    });
  }

  return {
    ok: true,
    async: true,
    barrierId: barrier.id,
    barrier: orch.db.getBarrier(barrier.id),
    tasks: prepared.map(({ childTask }) => ({
      taskId: childTask.id,
      toRole: childTask.assigned_to,
      title: childTask.title,
      status: childTask.status,
    })),
  };
}

export function buildBarrierStructuredResults(orch, barrierId) {
  const tasks = orch.db.listTasksByBarrier(barrierId);
  return tasks.map((t) => {
    const latestRun = orch.db.listRunsByTask(t.id)[0] || null;
    const outputText = (latestRun?.output_text || "").trim();
    const errorText = (latestRun?.error_text || "").trim();
    const urgent = orch.barrierTaskUrgents.get(t.id) || null;
    const role = orch.registry.get(t.assigned_to);
    let artifacts = null;
    try {
      artifacts = JSON.parse(t.artifacts_json || "null");
    } catch {}
    const hasArtifacts = artifacts && typeof artifacts === "object" && !Array.isArray(artifacts);
    return {
      taskId: t.id,
      roleId: t.assigned_to,
      roleName: role?.name || t.assigned_to,
      title: t.title,
      status: t.status,
      ok: t.status === TASK_STATUS.DONE,
      durationMs: latestRun?.duration_ms || 0,
      summary:
        t.upstream_reported_at && t.result_summary
          ? t.result_summary
          : outputText || t.result_summary || (errorText ? `Error: ${errorText}` : ""),
      error: t.status === TASK_STATUS.FAILED ? errorText || t.result_summary || "执行失败" : "",
      urgent: Boolean(urgent),
      urgentTitle: urgent?.title || "",
      urgentSummary: urgent?.summary || "",
      ...(hasArtifacts && "verifyPassed" in artifacts ? { verifyPassed: Boolean(artifacts.verifyPassed) } : {}),
      ...(hasArtifacts && artifacts.changedFiles ? { changedFiles: artifacts.changedFiles } : {}),
    };
  });
}

export async function evaluateBarrier(orch, barrierId, { settledTaskId = null, urgentAction = null } = {}) {
  if (settledTaskId && urgentAction) {
    orch.barrierTaskUrgents.set(settledTaskId, urgentAction);
  }
  const barrier = orch.db.getBarrier(barrierId);
  if (!barrier) return { triggered: false };

  orch.broadcast("barrier_updated", barrier);

  if (![BARRIER_STATUS.COLLECTING, BARRIER_STATUS.WAITING].includes(barrier.status)) {
    return { triggered: false, alreadyTriggered: true };
  }

  const barrierTasks = orch.db.listTasksByBarrier(barrierId);
  const total = barrierTasks.length;
  const expected = Number(barrier.expected_count || 0);
  let done = 0;
  let failed = 0;
  for (const t of barrierTasks) {
    if (t.status === TASK_STATUS.FAILED) {
      failed += 1;
    } else if (t.status === TASK_STATUS.DONE) {
      if (!hasPendingSubtasksForOrigin(orch, t.id, { roleId: t.assigned_to })) {
        done += 1;
      }
    }
  }
  const isCompleteSet =
    total > 0 && ((barrier.sealed && (expected <= 0 || total >= expected)) || (expected > 0 && total >= expected));

  let triggerReason = "";
  if (barrier.trigger_mode === BARRIER_TRIGGER_MODE.FIRST_HIT) {
    if (done > 0) {
      triggerReason = "first_hit";
    } else if (isCompleteSet && failed === total) {
      triggerReason = "all_failed";
    }
  } else if (barrier.trigger_mode === BARRIER_TRIGGER_MODE.EACH_DONE) {
    if (isCompleteSet && done + failed === total) {
      triggerReason = failed > 0 ? "settled_with_failures" : "all_done";
    } else if (settledTaskId && !orch.barrierNotifiedTasks.has(settledTaskId) && !orch.isDraining()) {
      orch.barrierNotifiedTasks.add(settledTaskId);
      const partialResults = buildBarrierStructuredResults(orch, barrierId);
      await wakeBarrierEachDone(orch, { barrier, settledTaskId, structuredResults: partialResults });
      return { triggered: false, streamed: true, settledTaskId };
    }
  } else if (barrier.trigger_mode === BARRIER_TRIGGER_MODE.ALL_SETTLED) {
    if (isCompleteSet && done + failed === total) {
      triggerReason = failed > 0 ? "settled_with_failures" : "all_done";
    }
  } else {
    if (failed > 0) {
      triggerReason = "any_failed";
    } else if (isCompleteSet && done === total) {
      triggerReason = "all_done";
    }
  }

  if (!triggerReason) return { triggered: false };

  let structuredResults = buildBarrierStructuredResults(orch, barrierId);
  if (orch.isDraining()) {
    const updated = orch.db.updateBarrier(barrierId, {
      triggerReason,
      results: structuredResults,
    });
    orch.broadcast("barrier_updated", updated);
    return { triggered: false, draining: true, triggerReason };
  }

  const claimed = orch.db.tryClaimBarrierTrigger(barrierId, {
    triggerReason,
    results: structuredResults,
  });
  if (!claimed) {
    return { triggered: false, alreadyTriggered: true };
  }

  let claimedBarrier = orch.db.getBarrier(barrierId);
  if (triggerReason === "first_hit") {
    const siblings = orch.db.listTasksByBarrier(barrierId);
    const raceReason = `竞速批次 ${claimedBarrier.id} 已有下属命中 (first_hit)，自动止损冗余任务`;
    for (const sib of siblings) {
      if (sib.id === settledTaskId) continue;
      if ([TASK_STATUS.RUNNING, TASK_STATUS.QUEUED].includes(sib.status)) {
        const abortRes = orch.abortRoleRun(sib.assigned_to, {
          taskId: sib.id,
          requestedBy: claimedBarrier.caller_role || "barrier",
          reason: raceReason,
        });
        const cascadeNote = abortRes?.cascadedCount > 0 ? `（含级联子任务 ${abortRes.cascadedCount} 项）` : "";
        const updatedSib = orch.db.updateTask(sib.id, {
          status: TASK_STATUS.FAILED,
          resultSummary: (abortRes?.aborted
            ? "已由 first_hit 竞速止损自动中止"
            : "已由 first_hit 竞速止损自动取消") + cascadeNote,
        });
        if (updatedSib) orch.broadcast("task_updated", updatedSib);
      } else if (sib.status === TASK_STATUS.FAILED) {
        // Ensure any lingering active descendants of an already-failed branch are also stopped.
        orch.abortChildTasks?.({
          parentTaskId: sib.id,
          requestedBy: claimedBarrier.caller_role || "barrier",
          reason: raceReason,
          excludeTaskIds: [sib.id],
        });
      }
    }
    structuredResults = buildBarrierStructuredResults(orch, barrierId);
    claimedBarrier = orch.db.updateBarrier(barrierId, { results: structuredResults });
  }

  orch.broadcast("barrier_triggered", {
    barrierId,
    title: claimedBarrier.title,
    callerRole: claimedBarrier.caller_role,
    triggerReason,
    counts: claimedBarrier.counts,
    results: structuredResults,
  });
  orch.broadcast("barrier_updated", claimedBarrier);

  await wakeBarrierCaller(orch, {
    barrier: claimedBarrier,
    triggerReason,
    structuredResults,
  });
  return { triggered: true, triggerReason };
}

export async function wakeBarrierEachDone(orch, { barrier, settledTaskId, structuredResults }) {
  const callerRoleId = barrier.caller_role;
  const settled = structuredResults.find((r) => r.taskId === settledTaskId);
  if (!settled || !callerRoleId || callerRoleId === "owner" || !orch.registry.get(callerRoleId)) {
    return;
  }

  const doneCount = structuredResults.filter((r) => r.status === TASK_STATUS.DONE).length;
  const failedCount = structuredResults.filter((r) => r.status === TASK_STATUS.FAILED).length;
  const totalCount = structuredResults.length;
  const settledCount = doneCount + failedCount;

  orch.broadcast("barrier_progress", {
    barrierId: barrier.id,
    title: barrier.title,
    callerRole: callerRoleId,
    settledTaskId,
    settledRoleId: settled.roleId,
    settledStatus: settled.status,
    doneCount,
    failedCount,
    totalCount,
  });

  const execId = orch._registerActiveExecution({
    roleId: callerRoleId,
    taskId: null,
    triggerType: "barrier_each_done",
  });

  try {
    const reviewTask = orch.db.createTask({
      id: orch._uid("task"),
      parentId: settled.taskId,
      title: `[流式审阅 ${settledCount}/${totalCount}] ${barrier.title} · ${settled.roleId}`,
      description: formatSummaryPreview(
        settled.summary || settled.error || "",
        resolveBarrierTextLimit(orch.configStore?.loadConfig?.(), "eachDoneDescriptionMaxChars", 800),
        { taskId: settled.taskId, barrierId: barrier.id }
      ),
      createdBy: "barrier",
      assignedTo: callerRoleId,
      targetSessionId: barrier.caller_session_id || null,
      depth: 0,
    });
    const activeExec = orch.activeExecutions.get(execId);
    if (activeExec) activeExec.taskId = reviewTask.id;
    recordActivity(orch, { action: "batch_progress", sender: settled.roleId, recipient: callerRoleId,
      fromSession: orch.db.getTask(settled.taskId)?.target_session_id, toSession: barrier.caller_session_id,
      parentId: settled.taskId, taskId: reviewTask.id, content: reviewTask.title });
    orch.broadcast("task_updated", reviewTask);

    const siblingLines = structuredResults
      .map((r) => `- [${r.status.toUpperCase()}] \`${r.roleId}\` (${r.taskId}) · ${r.title}`)
      .join("\n");

    const prompt = `[BARRIER_EACH_DONE_STREAM]
你的流式并行批次中有一个下属已到达终态（进度 ${settledCount}/${totalCount}，其余任务仍在途）：
- Barrier ID: \`${barrier.id}\`
- 批次标题：${barrier.title}
- 刚完成下属：\`${settled.roleId}\` (${settled.taskId}) · 状态 ${settled.status.toUpperCase()}

### 刚完成下属结构化结果
- 摘要/输出：${settled.status === TASK_STATUS.FAILED ? `Error: ${settled.error}` : settled.summary || "(无文本输出)"}

### 同批次全部子任务当前状态
${siblingLines}

抽查交付原件，保留已通过的验收，沿原单只补缺口。只有其他任务确实依赖本结果时才交接，不重复通知。
若本项结果已足够定案或其余在途任务已属无用功，立刻执行 \`co abort <roleId> --task <taskId> --reason "..."\` 中途止损。`;

    const res = await orch.executeRoleRun({
      roleId: callerRoleId,
      sessionId: barrier.caller_session_id || null,
      prompt,
      taskId: reviewTask.id,
      triggerType: "barrier_each_done",
      barrierId: barrier.id,
      coalesceKey: `barrier_each_done:${barrier.id}`,
      newSession: false,
      depth: 0,
    });
    if (res?.skippedSuperseded || res?.skippedDeletedRole) {
      return;
    }
    orch._markExecutionHandoff?.(execId);

    if (callerRoleId === "ceo") {
      const processedCount = orch.db.markCeoInboxProcessedByTaskIds([settledTaskId]);
      orch.broadcast("ceo_inbox_updated", { processedCount });
      orch.broadcast("stats_updated", orch.getCombinedStats());
    }
  } catch (err) {
    console.error(`[Barrier ${barrier.id} each_done wakeCaller ${callerRoleId} error]`, err.message);
  } finally {
    orch._finishActiveExecution(execId);
  }
}

export const DEFAULT_SUMMARY_PREVIEW_CHARS = 1200;
const BARRIER_DETAIL_MAX_CHARS = 8000;
const BARRIER_DETAIL_HEAD_CHARS = 5500;
const BARRIER_DETAIL_TAIL_CHARS = 2000;
const BARRIER_COMPACT_ERROR_MAX_CHARS = 1200;
const BARRIER_COMPACT_SUMMARY_MAX_CHARS = 1500;

export function resolveSummaryPreviewMaxChars(companyConfig = null, override = undefined) {
  const raw = override !== undefined
    ? override
    : companyConfig?.limits?.summaryPreviewMaxChars ?? companyConfig?.summaryPreviewMaxChars;
  if (raw === null || raw === 0 || raw === Infinity) return Infinity;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : DEFAULT_SUMMARY_PREVIEW_CHARS;
}

function resolveBarrierTextLimit(companyConfig, key, fallback) {
  const raw = companyConfig?.limits?.[key] ?? companyConfig?.barrier?.[key];
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

function formatRefPointers({ taskId = null, messageId = null, runId = null, barrierId = null, ref = null } = {}) {
  return [
    ref,
    taskId ? `taskId=${taskId}` : null,
    messageId ? `messageId=${messageId}` : null,
    runId ? `runId=${runId}` : null,
    barrierId ? `barrierId=${barrierId}` : null,
  ].filter(Boolean);
}

export function formatSummaryPreview(
  text,
  maxChars = DEFAULT_SUMMARY_PREVIEW_CHARS,
  refs = {}
) {
  const s = String(text ?? "");
  const limit = Number(maxChars);
  if (!Number.isFinite(limit) || limit <= 0 || s.length <= limit) return s;
  const pointers = formatRefPointers(refs);
  const ptr = pointers.length ? `，全文见 ${pointers.join("/")}` : "";
  const marker = `\n…[truncated fullLength=${s.length}${ptr}]`;
  const keep = Math.max(0, limit - marker.length);
  return keep > 0 ? `${s.slice(0, keep)}${marker}` : `[truncated fullLength=${s.length}${ptr}]`;
}

export function clipBarrierText(text, maxChars, { headChars, tailChars, taskId, messageId, runId, barrierId, ref } = {}) {
  const s = String(text ?? "");
  const limit = Number(maxChars);
  if (!Number.isFinite(limit) || limit <= 0 || s.length <= limit) return s;
  const h = headChars ?? Math.floor(limit * 0.7);
  const t = tailChars ?? Math.max(0, limit - h - 60);
  const omitted = Math.max(0, s.length - h - t);
  const extraRefs = [
    messageId ? `messageId=${messageId}` : null,
    runId ? `runId=${runId}` : null,
    barrierId ? `barrierId=${barrierId}` : null,
    ref,
  ].filter(Boolean);
  const refParts = [taskId ? `任务 ${taskId}` : null, ...extraRefs].filter(Boolean);
  const ptr = refParts.length ? `，完整输出见${refParts.join("/")}` : "";
  return `${s.slice(0, h)}\n…（已省略 ${omitted} 字${ptr}，fullLength=${s.length}）…\n${t > 0 ? s.slice(-t) : ""}`;
}

export async function wakeBarrierCaller(orch, { barrier, triggerReason, structuredResults }) {
  const callerRoleId = barrier.caller_role;
  const barrierExecId = orch._registerActiveExecution({
    roleId: callerRoleId,
    taskId: null,
    triggerType: "barrier_callback",
  });

  let reviewTask = null;
  try {
    if (!callerRoleId || callerRoleId === "owner" || !orch.registry.get(callerRoleId)) {
      const doneBarrier = orch.db.updateBarrier(barrier.id, {
        status: BARRIER_STATUS.COMPLETED,
        summary: "批次条件已满足（无对应岗位可唤醒）",
        results: structuredResults,
        completedAt: orch.db.now(),
      });
      orch.broadcast("barrier_updated", doneBarrier);
      return;
    }

    const doneCount = structuredResults.filter((r) => r.status === TASK_STATUS.DONE).length;
    const failedCount = structuredResults.filter((r) => r.status === TASK_STATUS.FAILED).length;
    const inFlightCount = structuredResults.length - doneCount - failedCount;
    const reasonLabel =
      triggerReason === "all_done"
        ? "全部完成"
        : triggerReason === "first_hit"
        ? "首个任务命中（竞速止损触发）"
        : triggerReason === "any_failed"
        ? "存在下属任务失败（早停触发）"
        : "批次全部结束（含失败项）";

    const liveCfg = orch.configStore?.loadConfig?.();
    const compactErrorMaxChars = resolveBarrierTextLimit(liveCfg, "compactErrorMaxChars", BARRIER_COMPACT_ERROR_MAX_CHARS);
    const compactSummaryMaxChars = resolveBarrierTextLimit(liveCfg, "compactSummaryMaxChars", BARRIER_COMPACT_SUMMARY_MAX_CHARS);
    const detailMaxChars = resolveBarrierTextLimit(liveCfg, "detailMaxChars", BARRIER_DETAIL_MAX_CHARS);
    const compactResults = structuredResults.map((r) => {
      const errorTruncated = Boolean(r.error && r.error.length > compactErrorMaxChars);
      const summaryTruncated = Boolean(r.summary && r.summary.length > compactSummaryMaxChars);
      return {
        taskId: r.taskId,
        roleId: r.roleId,
        title: r.title,
        status: r.status,
        ok: r.ok,
        durationMs: r.durationMs,
        urgent: r.urgent,
        urgentTitle: r.urgentTitle || undefined,
        error: r.error
          ? clipBarrierText(r.error, compactErrorMaxChars, {
              ...(compactErrorMaxChars >= 1160 ? { headChars: 400, tailChars: 700 } : {}),
              taskId: r.taskId,
              barrierId: barrier.id,
            })
          : undefined,
        ...(errorTruncated ? { errorTruncated: true, errorFullLength: r.error.length } : {}),
        summary: r.summary
          ? clipBarrierText(r.summary, compactSummaryMaxChars, {
              ...(compactSummaryMaxChars >= 1460 ? { headChars: 1000, tailChars: 400 } : {}),
              taskId: r.taskId,
              barrierId: barrier.id,
            })
          : "",
        ...(summaryTruncated ? { summaryTruncated: true, summaryFullLength: r.summary.length } : {}),
      };
    });

    const detailLines = structuredResults
      .map((r) => {
        const badge = r.status.toUpperCase();
        const body =
          r.status === TASK_STATUS.FAILED
            ? `错误：${r.error || "执行失败"}`
            : r.status === TASK_STATUS.DONE
            ? `${r.urgent ? `[紧急升级: ${r.urgentTitle}] ` : ""}${r.summary || "(无文本输出)"}`
            : "仍在执行中（因同批次其他任务失败已提前触发聚合）";
        return `- [${badge}] \`${r.roleId}\` (${r.taskId}) · ${r.title}\n  ${clipBarrierText(body, detailMaxChars, {
          ...(detailMaxChars >= BARRIER_DETAIL_HEAD_CHARS + BARRIER_DETAIL_TAIL_CHARS
            ? { headChars: BARRIER_DETAIL_HEAD_CHARS, tailChars: BARRIER_DETAIL_TAIL_CHARS }
            : {}),
          taskId: r.taskId,
          barrierId: barrier.id,
        })}`;
      })
      .join("\n\n");

    reviewTask = orch.db.createTask({
      id: orch._uid("task"),
      parentId: barrier.parent_task_id || null,
      title: `[批次聚合汇报] ${barrier.title}`,
      description: `Barrier ${barrier.id} (${triggerReason}) | 完成 ${doneCount} / 失败 ${failedCount} / 在途 ${inFlightCount}`,
      createdBy: "barrier",
      assignedTo: callerRoleId,
      targetSessionId: barrier.caller_session_id || null,
      depth: 0,
    });
    const activeExec = orch.activeExecutions.get(barrierExecId);
    if (activeExec) activeExec.taskId = reviewTask.id;
    orch.broadcast("task_updated", reviewTask);

    recordActivity(orch, { action: "batch_callback", sender: "barrier", recipient: callerRoleId,
      toSession: barrier.caller_session_id, parentId: structuredResults[0]?.taskId, taskId: reviewTask.id,
      content: barrier.title + " · " + reasonLabel + "\n\n" + detailLines });
    const originTask = resolveOriginTaskForTurn(orch, reviewTask, callerRoleId);
    const hasUpstreamOrigin = isEligibleOriginForReply(originTask, { roleId: callerRoleId });
    const ownerFacing = !hasUpstreamOrigin && callerRoleId === "ceo" && Boolean(barrier.notify_owner);
    const replyTarget = hasUpstreamOrigin ? "原派单人" : ownerFacing ? "老板" : null;
    const closingHint = replyTarget
      ? `若仍需补派请直接派单（全部收口后再交卷）；无新派子任务时，直接写出最终结论，系统会自动回传${replyTarget}。`
      : "请记录核验结论和后续动作。";
    const prompt = `[BARRIER_AGGREGATION_CALLBACK]
你发起的多部门并行批次已触发聚合屏障：
- Barrier ID: \`${barrier.id}\`
- 批次标题：${barrier.title}
- 触发原因：${triggerReason}（${reasonLabel}）
- 任务统计：共 ${structuredResults.length} 项（完成 ${doneCount} / 失败 ${failedCount} / 仍在途 ${inFlightCount}）

### 各下属结构化结果 (JSON)
\`\`\`json
${JSON.stringify(compactResults, null, 2)}
\`\`\`

### 各下属详细汇报
${detailLines}

请立即核验以上结果。${closingHint}`;

    const res = await orch.executeRoleRun({
      roleId: callerRoleId,
      sessionId: barrier.caller_session_id || null,
      prompt,
      taskId: reviewTask.id,
      triggerType: "barrier_callback", ownerFacing,
      barrierId: barrier.id,
      newSession: false,
      depth: 0,
    });
    if (res?.skippedSuperseded || res?.skippedDeletedRole) {
      return;
    }
    orch._markExecutionHandoff?.(barrierExecId);

    const settledTaskIds = structuredResults
      .filter((r) => r.status === TASK_STATUS.DONE || r.status === TASK_STATUS.FAILED)
      .map((r) => r.taskId);

    if (callerRoleId === "ceo" && settledTaskIds.length > 0) {
      const processedCount = orch.db.markCeoInboxProcessedByTaskIds(settledTaskIds);
      if (processedCount > 0) orch.broadcast("ceo_inbox_updated", { processedCount });
    }

    if (ownerFacing) {
      const hasPendingFollowUp = hasPendingSubtasksForOrigin(orch, reviewTask.id, {
        roleId: callerRoleId,
        excludeTaskIds: [reviewTask.id],
        excludeBarrierIds: [barrier.id],
      });
      if (!hasPendingFollowUp) {
        const isFirstHit = triggerReason === "first_hit";
        const hasFailure = !isFirstHit && (failedCount > 0 || triggerReason !== "all_done");
        const headerIcon = hasFailure ? "⚠️" : "📬";
        const statusLabel = isFirstHit
          ? `竞速命中（命中 ${doneCount} / 已止损冗余 ${failedCount}）`
          : hasFailure
          ? `存在异常（完成 ${doneCount} / 失败 ${failedCount}）`
          : `全部完成 (${doneCount}/${structuredResults.length})`;
        const content = `${headerIcon} **CEO 批次主动汇报 · ${barrier.title}**（${statusLabel}）\n\n${
          res.text || "(CEO 已完成多部门结果汇总)"
        }`;
        await orch.publishCeoCallbackReport({ content }, {
          taskId: reviewTask.id, runId: res.runId, barrierId: barrier.id, settledTaskIds, barrierSummary: res.text || "", sessionId: barrier.caller_session_id || null,
        });
        orch.broadcast("stats_updated", orch.getCombinedStats());
        return;
      }
    }

    const completedBarrier = orch.db.updateBarrier(barrier.id, {
      status: BARRIER_STATUS.COMPLETED,
      reviewTaskId: reviewTask.id,
      summary: formatSummaryPreview(
        res.text || "",
        resolveSummaryPreviewMaxChars(orch.configStore?.loadConfig?.()),
        { taskId: reviewTask.id, runId: res.runId, barrierId: barrier.id }
      ),
      results: structuredResults,
      completedAt: orch.db.now(),
    });
    orch.broadcast("barrier_updated", completedBarrier);
    orch.broadcast("stats_updated", orch.getCombinedStats());

    if (hasUpstreamOrigin) {
      await deliverUnifiedReply(orch, {
        originTask,
        currentTaskId: reviewTask.id,
        roleId: callerRoleId,
        status: TASK_STATUS.DONE,
        text: res.text || "(已完成批次结果汇总)",
        excludeBarrierIds: [barrier.id],
      });
    }
  } catch (err) {
    console.error(`[Barrier ${barrier.id} wakeCaller ${callerRoleId} error]`, err.message);
    if (reviewTask?.id) {
      const latestRev = orch.db.getTask(reviewTask.id);
      if (latestRev && [TASK_STATUS.QUEUED, TASK_STATUS.RUNNING].includes(latestRev.status)) {
        const updatedRev = orch.db.updateTask(reviewTask.id, {
          status: TASK_STATUS.FAILED,
          resultSummary: `Error: ${err.message}`,
        });
        if (updatedRev) orch.broadcast("task_updated", updatedRev);
      }
    }
    const originTask = reviewTask ? resolveOriginTaskForTurn(orch, reviewTask, callerRoleId) : null;
    const hasUpstreamOrigin = isEligibleOriginForReply(originTask, { roleId: callerRoleId });
    let errMsg = null;
    if (!hasUpstreamOrigin && callerRoleId === "ceo" && barrier.notify_owner) {
      errMsg = orch.db.addMessage({
        channel: "ceo",
        sender: "ceo",
        recipient: "owner",
        taskId: reviewTask?.id || null,
        sessionId: barrier.caller_session_id || null,
        kind: "error",
        content: `⚠️ **CEO 批次主动汇报异常 · ${barrier.title}**\n多部门批次 \`${barrier.id}\` 已触发聚合（${triggerReason}），但 CEO 汇总执行失败：${err.message}`,
      });
      orch.broadcast("ceo_message", errMsg);
    }
    const failedBarrier = orch.db.updateBarrier(barrier.id, {
      status: BARRIER_STATUS.FAILED,
      reviewTaskId: reviewTask?.id || null,
      ownerMessageId: errMsg?.id || null,
      summary: `${callerRoleId} 汇总失败: ${err.message}`,
      results: structuredResults,
      completedAt: orch.db.now(),
    });
    orch.broadcast("barrier_updated", failedBarrier);
    orch.broadcast("stats_updated", orch.getCombinedStats());

    if (hasUpstreamOrigin) {
      orch._markExecutionHandoff?.(barrierExecId);
      await deliverUnifiedReply(orch, {
        originTask,
        currentTaskId: reviewTask?.id || null,
        roleId: callerRoleId,
        status: TASK_STATUS.FAILED,
        text: `批次汇总执行失败：${err.message}`,
        excludeBarrierIds: [barrier.id],
      });
    }
  } finally {
    for (const r of structuredResults) {
      if (r.status === TASK_STATUS.DONE || r.status === TASK_STATUS.FAILED) {
        orch.barrierTaskUrgents.delete(r.taskId);
        orch.barrierNotifiedTasks.delete(r.taskId);
      }
    }
    orch._finishActiveExecution(barrierExecId);
  }
}
