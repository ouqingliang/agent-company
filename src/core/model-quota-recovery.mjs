import { ASTRA } from "../shared/model-id.mjs";
import { createWorkerBudget, runWorker } from "../execution/adapters/index.mjs";
import { createAbortError } from "../execution/adapters/process-utils.mjs";

const fallback = Object.freeze({ runtime: "codex", provider: "openai-codex", model: ASTRA, thinking: "xhigh" });

export function canSwitchQuotaModel(role) {
  return role.id === "ceo" && role.runtime === "antigravity-cli" && /^gemini-(?:4-neon|helium)-(low|medium|high|xhigh)$/.test(role.model);
}

export function holdQuotaRecovery(orch, runId, { roleId, taskId, triggerType, ownerDirect }, error, reason = "无备用路线") {
  const summary = `${error.message}；${reason}，任务 ${taskId || runId} 待续`;
  orch.db.addRunEvent(runId, roleId, "quota_recovery_held", summary, {
    taskId, triggerType, receipts: orch.db.quotaRecoveryReceipts(taskId, triggerType), ...(ownerDirect && { ownerDirect }),
  });
  return Object.assign(new Error(summary, { cause: error }), { providerQuota: true });
}

export function holdWorkerRecovery(orch, runId, { roleId, taskId, triggerType, ownerDirect }, error) {
  const receipts = orch.db.quotaRecoveryReceipts(taskId, triggerType);
  const known = receipts.length ? `；已有回执 ${receipts.map(r => `${r.kind}=${r.id}`).join("、")}` : "";
  const trace = orch.db.getTimeoutEvidence(runId, { includeOwnerDirect: Boolean(ownerDirect) });
  const tool = trace.tail.findLast(e=>e.event_type==="tool_start" || e.event_type==="tool_end");
  const summary = `${error.message}；任务 ${taskId || runId} 的工具/发送结果待核对，停止重放${known}，核查 run=${runId}${tool ? `；最近工具事件 ${tool.summary}` : ""}`;
  orch.db.addRunEvent(runId, roleId, "worker_recovery_held", summary, {
    taskId, triggerType, receipts, ...trace, ...(ownerDirect && { ownerDirect }),
  });
  return new Error(summary, { cause: error });
}

function readOnlyReceiptOptions(options, receipts, label) {
  const env = { ...options.env };
  delete env.AGENT_COMPANY_WORKER_TOKEN;
  delete env.AGENT_COMPANY_AUTH_TOKEN;
  const prompt = `[${label}] 核实已落库回执并报告结果与待办。\n${JSON.stringify(receipts)}\n\n原始指令：\n${options.prompt}`;
  return { ...options, role:{ ...options.role, guardrails:{ ...options.role.guardrails, permissionMode:"read-only" } },
    prompt, env, stateless:true, extraDirs:[], onLiveChannel:null, receiptReview:true };
}

export async function runRoleWorker(orch, runId, options, injectedFailure, hardSec, runStartedAt) {
  const { role, taskId, triggerType } = options;
  const signal = injectedFailure?.hostSignal ? AbortSignal.any([options.signal, injectedFailure.hostSignal]) : options.signal;
  const retryBudget = createWorkerBudget(role, injectedFailure?.acceptedAt ?? runStartedAt, hardSec, injectedFailure ? 1 : 0);
  const { db } = orch;
  const heldContext = { ...options, roleId:role.id };
  const hold = (error, reason) => holdQuotaRecovery(orch, runId, heldContext, error, reason);
  const previous = db.getTaskQuotaSwitch(taskId);
  let receipts;
  let evidence;
  const canReview = ["full", "workspace-write", "read-only"].includes(role.guardrails?.permissionMode || "full");
  const checkedRun = async (args, retryFromError) => {
    try {
      return await runWorker({ ...args, signal, retryBudget, retryFromError, prepareRetry: (current, error) => {
        if (current.receiptReview) return current;
        const known = db.quotaRecoveryReceipts(taskId, triggerType);
        if (!known.length) return current;
        if (!canReview || known.some(r => r.kind !== "parent")) throw holdWorkerRecovery(orch, runId, heldContext, error);
        return readOnlyReceiptOptions(current, known, "瞬态恢复后只读核对");
      } });
    } catch (error) {
      if (!signal?.aborted && (error.workerExitUnconfirmed || (error.workerTransient && error.mayHaveActed))) {
        throw holdWorkerRecovery(orch, runId, heldContext, error);
      }
      throw error;
    }
  };
  if (previous) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    if (role.id !== "ceo" || ![fallback.model, "gpt-6.2-sol"].includes(previous.target_model)) {
      throw hold(new Error("任务已有历史限额回执"), "原备用路线已停用");
    }
    // The existing verification/correction turn belongs to the same task and stays on its chosen route.
    receipts = db.quotaRecoveryReceipts(taskId, triggerType);
    db.setRunModel(runId, fallback);
    db.addRunEvent(runId, role.id, "model_quota_continuation", `沿用本任务的备用模型（${previous.run_id}）`);
  } else {
    try {
      return await checkedRun(options, injectedFailure?.error);
    } catch (error) {
      if (!error.providerQuota || signal?.aborted) throw error;
      if (!taskId || !canSwitchQuotaModel(role)) throw hold(error);

      receipts = db.quotaRecoveryReceipts(taskId, triggerType);
      const source = { runtime: role.runtime, provider: role.provider, model: role.model, thinking: role.thinking };
      evidence = { source, target: fallback, taskId, triggerType, reason: error.message, receipts, hostRunId: injectedFailure?.hostRunId };
      // A completed parent is a receipt for its own work, never for a side effect of the reviewing turn.
      const uncertain = error.mayHaveActed && !receipts.some(r => r.kind !== "parent");
      if (uncertain || !canReview) {
        const reason = uncertain ? "已进入执行阶段且无法确认待办操作" : "备用运行时无法保持原工具权限";
        throw hold(error, `${reason}，停止重放，核查 run=${runId}`);
      }
    }
  }

  if (signal?.aborted) throw createAbortError(signal.reason);
  if (Date.now() >= retryBudget.deadline) throw new Error("模型切换前已达原任务时限");
  let backup = { ...options, role:{ ...role, ...fallback }, stateless:true, onLiveChannel:null };
  if (receipts.length) backup = readOnlyReceiptOptions(backup, receipts, "限额后只读核对");
  if (evidence) {
    const title = `[模型限额切换] ${role.id}：${role.model} → ${fallback.model}/${fallback.thinking}`;
    const item = db.recordQuotaSwitch(runId, role.id, title, evidence);
    if (!item) throw hold(new Error(evidence.reason), "原任务已有切换回执");
    orch.broadcast("ceo_inbox_updated", item);
  }
  const result = await checkedRun(backup).catch(error => {
    if (signal?.aborted || error.code === "ABORTED") throw error;
    if (error.providerQuota) throw hold(error, `${fallback.model} 限额`);
    throw error;
  });
  return { ...result, sessionId:null, usageCumulative:false };
}
