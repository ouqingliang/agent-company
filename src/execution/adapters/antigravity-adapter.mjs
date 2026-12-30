import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { supportsExplicitThinking } from "../../shared/model-id.mjs";
import { providerFailure, assertValidWorkingDir, createAbortError, killProcessTree, spawnWorkerProcess, waitForChildClose, workerExitFailure, workerOutputText } from "./process-utils.mjs";

const thinkingFields = new Set(["type", "state", "step_index", "text", "content", "usage"]);
const DEFAULT_AGY_FIRST_EVENT_TIMEOUT_MS = 180_000;
const AGY_DAEMON_DIAG_RE = /(?:server restart|reconnecting|connection reset|deadline exceeded|unavailable)/i;

function resolveFirstEventTimeoutMs(explicitMs, env = {}, remainingMs = 0) {
  let raw = explicitMs;
  if (raw === undefined || raw === null || raw === "") {
    const envVal = env?.AGENT_COMPANY_AGY_FIRST_EVENT_TIMEOUT_MS;
    raw = envVal !== undefined && envVal !== "" ? Number(envVal) : DEFAULT_AGY_FIRST_EVENT_TIMEOUT_MS;
  } else {
    raw = Number(raw);
  }
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Number.isFinite(remainingMs) && remainingMs > 0 ? Math.min(raw, remainingMs) : raw;
}

export function resolveAntigravityBinary(env = {}, binOverride = null) {
  if (binOverride && (process.platform === "win32" || !/\.exe$/i.test(binOverride))) {
    return binOverride;
  }
  if (process.platform === "win32") {
    const installed = env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "agy", "bin", "agy.exe");
    if (installed && fs.existsSync(installed)) return installed;
    return "agy";
  }
  const home = env.HOME || os.homedir();
  const linuxLocal = home && path.join(home, ".local", "bin", "agy");
  if (linuxLocal && fs.existsSync(linuxLocal)) return linuxLocal;
  return "agy";
}

export function checkAntigravityCli(env = process.env, { binOverride = null } = {}) {
  const mergedEnv = { ...process.env, ...(env || {}) };
  const bin = resolveAntigravityBinary(mergedEnv, binOverride);
  try {
    const version = execFileSync(bin, ["--version"], {
      encoding: "utf8",
      env: mergedEnv,
      windowsHide: true,
      timeout: 5000,
    }).trim();
    return {
      runtime: "antigravity-cli",
      bin,
      installed: true,
      version: version || "unknown",
      status: "ready",
    };
  } catch (err) {
    return {
      runtime: "antigravity-cli",
      bin,
      installed: false,
      version: null,
      status: "not_ready",
      detail: String(err?.message || err).slice(0, 160),
    };
  }
}

const ANTIGRAVITY_READ_ONLY_SETTINGS = JSON.stringify({
  permissions: {
    deny: ["write_file(*)", "command(*)"],
  },
});

export function buildAntigravityArgs({ role, sessionId = null, extraDirs = [] }) {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
  const modelId = String(role?.model || "").trim();
  const omitsEffort = !supportsExplicitThinking("antigravity-cli", modelId);
  if (modelId) args.push("--model", modelId);
  if (role?.thinking && role.thinking !== "off" && !omitsEffort) {
    args.push("--effort", role.thinking);
  }
  if (sessionId) args.push("--conversation", sessionId);
  for (const dir of extraDirs || []) args.push("--add-dir", dir);

  const permissionMode = role?.guardrails?.permissionMode || "full";
  if (permissionMode === "read-only") args.push("--mode", "plan", "--settings", ANTIGRAVITY_READ_ONLY_SETTINGS);
  else if (permissionMode === "full") args.push("--mode", "auto", "--dangerously-skip-permissions");
  else {
    throw new Error(`Antigravity does not support the role's ${permissionMode} tool policy`);
  }
  return args;
}

export async function runAntigravityWorker({
  role,
  prompt,
  cwd,
  extraDirs = [],
  sessionId,
  antigravityBin = null,
  triggerType = "",
  env,
  timeoutSec,
  firstEventTimeoutMs = undefined,
  signal = null,
  onEvent = () => {},
  onLiveChannel = null,
}) {
  const remainingMs = timeoutSec * 1000;
  const effectiveFirstEventMs = resolveFirstEventTimeoutMs(firstEventTimeoutMs, env, remainingMs);
  const workDir = assertValidWorkingDir(cwd, { role, runtime: "antigravity-cli", triggerType });
  const args = buildAntigravityArgs({ role, sessionId, extraDirs });

  onEvent({ type: "status", summary: `启动 Antigravity CLI (${role.model})` });

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(createAbortError(signal.reason));
    const child = spawnWorkerProcess(resolveAntigravityBinary(env, antigravityBin), args, {
      cwd: workDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let result = null;
    let deniedEmptyError = null;
    let turnStarted = false;
    let turnMayHaveActed = false;
    let lastAssistantText = "";
    let stderr = "";
    let ending = false;
    let processSettled = false;
    let pendingFinalTurn = null;
    let lastSessionId = sessionId || null;
    let firstEventTimer = null;
    let daemonDiagReported = false;
    const lastResultTotals = { in: 0, out: 0, cacheRead: 0 };
    const usageByStep = new Map();
    const closed = waitForChildClose(child);
    const turnQueue = [{ resolve, reject, isPrimary: true, taskId: env?.AGENT_COMPANY_TASK_ID || null, startedAt: Date.now(), execStartedAt: null }];

    const clearFirstEventTimer = () => {
      if (firstEventTimer) {
        clearTimeout(firstEventTimer);
        firstEventTimer = null;
      }
    };

    const armFirstEventTimer = () => {
      clearFirstEventTimer();
      if (!(effectiveFirstEventMs > 0) || processSettled || ending) return;
      firstEventTimer = setTimeout(() => {
        if (processSettled || ending || turnStarted || turnMayHaveActed) return;
        const diag = stderr.trim().slice(-300);
        const waitLabel = effectiveFirstEventMs >= 1000
          ? `${Math.round(effectiveFirstEventMs / 1000)}s`
          : `${Math.round(effectiveFirstEventMs)}ms`;
        const err = Object.assign(
          new Error(
            `Antigravity CLI 首包超时 (${waitLabel} 内无任何事件输出)${diag ? `：${diag}` : ""}`
          ),
          { mayHaveActed: false, workerTransient: true, firstEventTimeout: true }
        );
        cleanupProcess(err);
      }, effectiveFirstEventMs);
      firstEventTimer.unref?.();
    };

    const collectPartialStepUsage = () => {
      if (!usageByStep.size) return null;
      const steps = [...usageByStep.values()];
      const inTok = steps.reduce((sum, step) => sum + Number(step?.input_tokens || 0), 0);
      const outTok = steps.reduce((sum, step) => sum + Number(step?.output_tokens || 0), 0);
      const cacheTok = steps.reduce((sum, step) => {
        const v = step?.cache_read_tokens;
        const n = v != null && Number.isFinite(Number(v)) ? Number(v) : null;
        return n === null ? sum : (sum ?? 0) + n;
      }, null);
      if (inTok === 0 && outTok === 0 && cacheTok === null) return null;
      return { inputTokens: inTok, outputTokens: outTok, cacheReadTokens: cacheTok, usageCumulative: false };
    };

    const cleanupProcess = async (err) => {
      if (processSettled) return;
      processSettled = true;
      ending = true;
      clearTimeout(timer);
      clearFirstEventTimer();
      if (signal) signal.removeEventListener("abort", onAbort);
      const partialUsage = err ? collectPartialStepUsage() : null;
      if (err && partialUsage && !err.partialUsage) err.partialUsage = partialUsage;
      try {
        onLiveChannel?.(null);
      } catch {}
      if (err) {
        killProcessTree(child);
        await closed;
      }
      let activeTurn = !pendingFinalTurn;
      if (pendingFinalTurn) {
        const finalEntry = pendingFinalTurn;
        pendingFinalTurn = null;
        if (err) finalEntry.turn.reject(err);
        else finalEntry.turn.resolve(finalEntry.payload);
      }
      const fallbackErr = err || new Error("Antigravity CLI 进程已结束");
      while (turnQueue.length > 0) {
        const pending = turnQueue.shift();
        // The active injected turn has no receipt. Later FIFO turns never became active.
        pending.reject(
          pending.isPrimary || activeTurn
            ? fallbackErr
            : Object.assign(new Error(fallbackErr.message), { code: fallbackErr.code, detachedFromHost: true })
        );
        activeTurn = false;
      }
    };

    const onAbort = () => cleanupProcess(createAbortError(signal.reason));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = Number.isFinite(remainingMs) && remainingMs > 0
      ? setTimeout(() => cleanupProcess(new Error(`Antigravity CLI 执行超时 (${timeoutSec}s)`)), remainingMs)
      : null;

    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (ending) return;
      try {
        const event = JSON.parse(line);
        if (event.event === "result") {
          clearFirstEventTimer();
          result = event.result;
          const turn = turnQueue.shift();
          if (!turn) return;

          const stepUsage = usageByStep.size ? [...usageByStep.values()] : null;
          const cacheCounter = value => value != null && Number.isFinite(Number(value)) ? Number(value) : null;
          const totalCache = cacheCounter(result?.usage?.cache_read_tokens);
          const cacheReadTokens = stepUsage
            ? stepUsage.reduce((sum, step) => {
                const n = cacheCounter(step?.cache_read_tokens);
                return n === null ? sum : (sum ?? 0) + n;
              }, null)
            : totalCache === null || lastResultTotals.cacheRead === null ? null : Math.max(0, totalCache - lastResultTotals.cacheRead);
          // The next cumulative sample after a gap reseeds the baseline, not a single-turn delta.
          lastResultTotals.cacheRead = totalCache;
          let inputTokens = 0;
          let outputTokens = 0;
          if (stepUsage) {
            inputTokens = stepUsage.reduce((sum, step) => sum + Number(step?.input_tokens || 0), 0);
            outputTokens = stepUsage.reduce((sum, step) => sum + Number(step?.output_tokens || 0), 0);
          } else if (result?.usage) {
            const totalIn = Number(result.usage.input_tokens || 0);
            const totalOut = Number(result.usage.output_tokens || 0);
            inputTokens = Math.max(0, totalIn - lastResultTotals.in);
            outputTokens = Math.max(0, totalOut - lastResultTotals.out);
          }
          if (result?.usage) {
            lastResultTotals.in = Number(result.usage.input_tokens || lastResultTotals.in);
            lastResultTotals.out = Number(result.usage.output_tokens || lastResultTotals.out);
          }

          if (result?.conversation_id) {
            lastSessionId = result.conversation_id;
          }
          const execStart = turn.execStartedAt || turn.startedAt || Date.now();
          const payload = {
            text: workerOutputText(result?.response || lastAssistantText || "", triggerType),
            sessionId: result?.conversation_id || lastSessionId || null,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            startedAt: execStart,
            durationMs: Math.max(0, Date.now() - execStart),
          };

          lastAssistantText = "";
          usageByStep.clear();

          const deniedActions = Array.isArray(result?.denied_actions) ? result.denied_actions : [];
          const deniedSummary = deniedActions.map((item) => item?.action || item?.display_name).filter(Boolean).join(", ");
          const rawResponseText = typeof result?.response === "string" ? result.response : "";
          const deniedEmpty = result?.status === "SUCCESS" && !rawResponseText.trim() && deniedActions.length > 0;
          const ok = result?.status === "SUCCESS" && Boolean(result?.conversation_id) && !deniedEmpty;
          const buildTurnError = () => deniedEmpty
            ? Object.assign(
                new Error(`Antigravity CLI 无头模式自动拒绝了需授权操作 (${deniedSummary || "unknown"})，未产出回复${stderr.trim() ? `：${stderr.trim()}` : ""}`),
                { mayHaveActed: turnMayHaveActed, workerTransient: false }
              )
            : providerFailure(result?.error?.message || result?.error || "Antigravity injected turn failed", turnMayHaveActed, result?.error?.code, result?.error?.status);
          if (turnQueue.length > 0 && (ok || !turn.isPrimary)) {
            if (ok) turn.resolve(payload);
            else turn.reject(buildTurnError());
            if (turnQueue[0] && !turnQueue[0].startedAt) turnQueue[0].startedAt = Date.now();
            turnMayHaveActed = false;
            turnStarted = false;
            daemonDiagReported = false;
            result = null;
            armFirstEventTimer();
            return;
          }
          if (deniedEmpty) deniedEmptyError = buildTurnError();
          pendingFinalTurn = { turn, payload: ok ? payload : null };
          ending = true;
          try { onLiveChannel?.(null); } catch {}
          if (!ok) killProcessTree(child);
          if (child.stdin.writable) child.stdin.end();
          return;
        }
        const step = event.step_update;
        if (step) {
          clearFirstEventTimer();
          turnStarted = true;
          if (turnQueue[0] && !turnQueue[0].execStartedAt) turnQueue[0].execStartedAt = Date.now();
          // A THINKING step can carry text and usage. Tool, command or unknown payloads keep replay blocked.
          turnMayHaveActed ||= step.type !== "THINKING" ||
            Object.entries(step).some(([key, value]) => value != null && !thinkingFields.has(key));
          if (step.state === "DONE" && step.usage) usageByStep.set(step.step_index, step.usage);
          if (typeof step.content === "string" && step.content.trim()) {
            lastAssistantText = step.content;
          } else if (typeof step.text === "string" && step.text.trim()) {
            lastAssistantText = step.text;
          }
          const tool = step.tool_name || step.tool;
          const text = step.content || step.text;
          if (tool) {
            onEvent({ type: step.state === "DONE" ? "tool_end" : "tool_start", summary: `Antigravity 工具: ${tool}`,
              payload: { tool, args: step.tool_info ?? step.args, state: step.state, output: step.output ?? text, exitCode: step.exit_code } });
          } else if (typeof text === "string" && text.trim()) {
            const thinking = /thinking/i.test(step.step_type || step.type || "");
            onEvent({ type: thinking ? "thinking" : "message", summary: text.slice(0, 120), payload: { text } });
          } else if (step.state === "RUNNING") {
            onEvent({ type: "thinking", summary: `Antigravity 推理中 (step ${step.step_index ?? ""})...` });
          }
        }
      } catch {
        // A non-JSON diagnostic on stdout does not replace the terminal result.
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-8000);
      if (!turnStarted && !daemonDiagReported && AGY_DAEMON_DIAG_RE.test(chunk)) {
        daemonDiagReported = true;
        const snippet = String(chunk).replace(/\s+/g, " ").trim().slice(0, 180);
        onEvent({ type: "status", summary: `Antigravity CLI 首包等待中捕获内部诊断：${snippet}` });
      }
    });
    child.once("error", cleanupProcess);
    child.once("close", (code, exitSignal) => {
      if (processSettled) return;
      if (code === 0 && (pendingFinalTurn?.payload || (!pendingFinalTurn && !turnQueue.length))) {
        cleanupProcess(null);
        return;
      }
      const error = deniedEmptyError
        ? deniedEmptyError
        : result?.status === "ERROR"
        ? providerFailure(result.error?.message || result.error || "Antigravity turn failed", turnMayHaveActed, result.error?.code, result.error?.status)
        : workerExitFailure("Antigravity CLI", stderr.trim(), code, exitSignal, turnMayHaveActed,
          turnStarted || turnQueue[0]?.isPrimary === false);
      if (pendingFinalTurn?.payload) {
        // A successful result precludes replay even when the worker exits abnormally.
        error.mayHaveActed = true;
        error.workerExitUnconfirmed = true;
      }
      cleanupProcess(error);
    });
    child.stdin.on("error", cleanupProcess);
    try {
      armFirstEventTimer();
      child.stdin.write(JSON.stringify({ event: "user", message: { content: prompt } }) + "\n", "utf8");
    } catch (err) {
      cleanupProcess(err);
      return;
    }
    if (typeof onLiveChannel === "function") {
      onLiveChannel({
        supportsSoftInject: true,
        closed,
        getCurrentTaskId: () => turnQueue[0]?.taskId ?? null,
        getCurrentTurn: () => ({ taskId: turnQueue[0]?.taskId, ownerDirect: turnQueue[0]?.ownerDirect }),
        inject(content, { taskId: injectTaskId = null, ownerDirect = false } = {}) {
          if (processSettled || ending || signal?.aborted || !child.stdin.writable) {
            return { accepted: false };
          }
          let entry = null;
          const promise = new Promise((res, rej) => {
            entry = { resolve: res, reject: rej, isPrimary: false, taskId: injectTaskId || null, ownerDirect, startedAt: null, execStartedAt: null };
            turnQueue.push(entry);
          });
          try {
            child.stdin.write(JSON.stringify({ event: "user", message: { content: String(content || "") } }) + "\n", "utf8");
          } catch (writeErr) {
            const idx = turnQueue.indexOf(entry);
            if (idx >= 0) turnQueue.splice(idx, 1);
            return { accepted: false, error: writeErr };
          }
          return { accepted: true, promise };
        },
      });
    }
  });
}
