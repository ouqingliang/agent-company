import path from "node:path";
import { buildCompanyEnv, resolveCompanyWorkDir } from "../../config/company-config.mjs";
import { runCodexWorker, checkCodexCli } from "./codex-adapter.mjs";
import { runPiWorker, checkPiProviderAuth } from "./pi-adapter.mjs";
import { runGeminiCliWorker } from "./gemini-cli-adapter.mjs";
import { runAntigravityWorker, checkAntigravityCli } from "./antigravity-adapter.mjs";
import { runMockWorker } from "./mock-adapter.mjs";
import { createAbortError, sleepAbortable } from "./process-utils.mjs";
import { assertSharedAgentsClean } from "../workspace-rules.mjs";

export const WORKER_RETRY_DELAYS_MS = Object.freeze([200, 400, 800]);

export function createWorkerBudget(role, startedAt = Date.now(), hardSec = 0, attempts = 0) {
  const roleSec = Number(role.circuitBreaker?.runTimeoutSec);
  const roleDeadline = startedAt + (roleSec > 0 ? roleSec * 1000 : Infinity);
  const hardDeadline = startedAt + (hardSec > 0 ? hardSec * 1000 : Infinity);
  return { startedAt, roleDeadline, hardDeadline, deadline: Math.min(roleDeadline, hardDeadline), attempts, retries: 0 };
}

export async function runWorker(options) {
  const { signal, onEvent, prepareRetry, retryDelaysMs = WORKER_RETRY_DELAYS_MS,
    retryBudget = createWorkerBudget(options.role), retryFromError = null } = options;
  let current = options;
  let failure = retryFromError;
  let sessionRecreated = false;
  for (;;) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    if (failure) {
      const stale = failure.staleSession && current.sessionId && !sessionRecreated;
      const delay = stale ? 0 : retryDelaysMs[retryBudget.retries];
      if (failure.providerQuota || failure.mayHaveActed || !(stale || failure.workerTransient) ||
          retryBudget.retries >= Math.min(retryDelaysMs.length, 3) || !Number.isFinite(delay) ||
          Date.now() + delay >= retryBudget.deadline) throw failure;
      const retry = ++retryBudget.retries;
      onEvent?.({ type:"worker_retry", summary:stale ? "旧 Codex 会话已失效，重开新会话自动重试" : `工作进程自动重试 ${retry}/3（退避 ${delay}ms）`,
        payload:{ retry, delay, reason:failure.message, recreateSession:Boolean(stale) } });
      await sleepAbortable(delay, signal);
      current = prepareRetry?.(current, failure) || current;
      if (stale) {
        current = { ...current, sessionId: null };
        sessionRecreated = true;
      }
    }

    if (signal?.aborted) throw createAbortError(signal.reason);
    const now = Date.now();
    if (retryBudget.deadline <= now) {
      const error = new Error("工作进程执行已达原任务时限");
      if (retryBudget.hardDeadline <= now) error.code = "HARD_TIMEOUT";
      throw error;
    }
    const attempt = ++retryBudget.attempts;
    onEvent?.({ type:"worker_attempt", summary:`工作进程第 ${attempt} 次尝试`, payload:{ attempt, runtime:current.role.runtime, model:current.role.model } });
    try {
      // The control plane owns hard timeout accounting and aborts the same signal.
      const roleRemaining = retryBudget.roleDeadline < retryBudget.hardDeadline ? (retryBudget.roleDeadline - now) / 1000 : 0;
      const result = await dispatchWorker(current, roleRemaining, retryBudget.startedAt);
      return { ...result, sessionId:current.receiptReview ? null : result.sessionId, sessionRecreated,
        receiptReview:current.receiptReview, durationMs:Date.now() - retryBudget.startedAt };
    } catch (error) {
      if (signal?.aborted || error.code === "ABORTED") throw error;
      failure = error;
      onEvent?.({ type:"worker_attempt_failed", summary:`工作进程第 ${attempt} 次尝试失败`,
        payload:{ attempt, reason:error.message, transient:Boolean(error.workerTransient), mayHaveActed:Boolean(error.mayHaveActed) } });
    }
  }
}

async function dispatchWorker({
  role,
  systemPrompt,
  resumeAnchor = "",
  prompt,
  cwd,
  extraDirs = [],
  sessionId = null,
  roleSessionId = null,
  stateless = false,
  receiptReview = false,
  paths,
  taskId = null,
  triggerType = "",
  depth = 0,
  companyConfig = {},
  env,
  signal = null,
  onEvent,
  onLiveChannel = null,
}, timeoutSec, startedAt) {
  const rt = role.runtime || "codex";
  const effectiveCwd = cwd || resolveCompanyWorkDir(paths?.companyDir, companyConfig?.defaultCwd) || process.cwd();
  if (rt !== "mock") assertSharedAgentsClean(paths, effectiveCwd, extraDirs);
  const binDir = paths?.codeDir ? path.join(paths.codeDir, "bin") : null;
  const port = paths?.listenPort ?? Number(process.env.PORT || companyConfig.port || 4310);

  const workerEnv = {
    ...buildCompanyEnv(paths, env || process.env),
    AGENT_COMPANY_URL: `http://127.0.0.1:${port}`,
    AGENT_COMPANY_CALLER_ROLE: role.id,
    AGENT_COMPANY_TASK_ID: taskId || "",
    AGENT_COMPANY_SESSION_ID: roleSessionId || "",
    AGENT_COMPANY_DEPTH: String(depth),
    AGENT_COMPANY_CODE_DIR: paths?.codeDir || "",
    AGENT_COMPANY_MEMORY_DIR: paths?.memoryDir || "",
  };
  delete workerEnv.AGENT_COMPANY_OBJECTIVE_ID;
  if (binDir) {
    const sep = process.platform === "win32" ? ";" : ":";
    workerEnv.PATH = `${binDir}${sep}${workerEnv.PATH || process.env.PATH || ""}`;
  }

  if (rt === "mock") {
    const timeout = timeoutSec > 0 ? AbortSignal.timeout(Math.ceil(timeoutSec * 1000)) : null;
    return runMockWorker({
      role,
      prompt,
      cwd: effectiveCwd,
      sessionId: stateless ? null : sessionId,
      signal: signal && timeout ? AbortSignal.any([signal, timeout]) : signal || timeout,
      onEvent,
      onLiveChannel,
    });
  }
  const resumeHeader =
    resumeAnchor || `[当前目录: ${effectiveCwd}]`;
  if (rt === "codex") {
    const fullPrompt = `${systemPrompt}\n\n---\n\n${prompt}`;
    const effectivePrompt = sessionId && !stateless ? `${resumeHeader}\n\n${prompt}` : fullPrompt;
    return runCodexWorker({
      role,
      prompt: effectivePrompt,
      cwd: effectiveCwd,
      extraDirs,
      sessionId: stateless ? null : sessionId,
      stateless,
      receiptReview,
      codexBin: companyConfig.runtimeDefaults?.codexBin,
      triggerType,
      env: workerEnv,
      timeoutSec,
      signal,
      onEvent,
    });
  }
  if (rt === "pi" || rt === "pi-gemini" || rt === "pi-codex") {
    const sessionDir = !stateless && paths?.sessionsDir ? path.join(paths.sessionsDir, role.id) : null;
    return runPiWorker({
      role,
      systemPrompt,
      prompt,
      cwd: effectiveCwd,
      sessionId: sessionDir ? sessionId || `${role.id}-${startedAt.toString(36)}` : null,
      sessionDir,
      piBin: companyConfig.runtimeDefaults?.piBin,
      triggerType,
      env: workerEnv,
      timeoutSec,
      signal,
      onEvent,
    });
  }
  if (rt === "antigravity-cli") {
    const effectivePrompt =
      sessionId && !stateless ? `${resumeHeader}\n\n${prompt}` : `${systemPrompt}\n\n---\n\n${prompt}`;
    return runAntigravityWorker({
      role,
      prompt: effectivePrompt,
      cwd: effectiveCwd,
      extraDirs,
      sessionId: stateless ? null : sessionId,
      antigravityBin: companyConfig.runtimeDefaults?.antigravityBin || null,
      firstEventTimeoutMs: companyConfig.runtimeDefaults?.antigravityFirstEventTimeoutMs,
      triggerType,
      env: workerEnv,
      timeoutSec,
      signal,
      onEvent,
      onLiveChannel,
    });
  }
  if (rt === "gemini-cli") {
    return runGeminiCliWorker({
      role,
      prompt: `${systemPrompt}\n\n---\n\n${prompt}`,
      workspace: effectiveCwd,
      geminiBin: companyConfig.runtimeDefaults?.geminiBin || "gemini",
      triggerType,
      env: workerEnv,
      timeoutSec,
      signal,
      onEvent,
    });
  }
  throw new Error(`Unsupported runtime: ${rt}`);
}

export async function getRuntimeDiagnostics(companyConfig, env) {
  const piBin = companyConfig.runtimeDefaults?.piBin;
  const piChecks = Object.entries({
    piCodexOAuth: "openai-codex", piGoogleUltra: "google-ai-ultra", piOpenAiChatGpt: "openai",
    piGoogleApiKey: "google", piGoogleVertex: "google-vertex",
  });
  const pi = Promise.all(piChecks.map(async ([key, provider]) => [key, await checkPiProviderAuth(piBin, provider, { ...process.env, ...env })]));
  return {
    antigravityCli: checkAntigravityCli(env, {
      binOverride: companyConfig.runtimeDefaults?.antigravityBin || null,
    }),
    codexCli: checkCodexCli(env, {
      binOverride: companyConfig.runtimeDefaults?.codexBin || null,
    }),
    ...Object.fromEntries(await pi),
  };
}
