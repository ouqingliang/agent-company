import { piRedactor } from "../pi-providers.mjs";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { piModel, piProvider } from "../pi-runtime.mjs";
import { providerFailure, assertValidWorkingDir, createAbortError, killProcessTree, spawnWorkerProcess, waitForChildClose, workerExitFailure, workerOutputText } from "./process-utils.mjs";

function resolvePiBinary(piBin, env) {
  const isWin = process.platform === "win32";
  if (piBin && fs.existsSync(piBin) && (isWin || !/\.(cmd|bat|exe)$/i.test(piBin))) return piBin;
  const codeDir = env?.AGENT_COMPANY_CODE_DIR || fileURLToPath(new URL("../../../", import.meta.url));
  const local = path.join(codeDir, "node_modules", ".bin", isWin ? "pi.cmd" : "pi");
  if (fs.existsSync(local)) return local;
  const userLocal = path.join(env?.HOME || os.homedir(), ".local", "bin", "pi");
  if (!isWin && fs.existsSync(userLocal)) return userLocal;
  return "pi";
}

export function piCommand(piBin, args, env) {
  const bin = resolvePiBinary(piBin, env);
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)
    ? ["cmd.exe", ["/d", "/s", "/c", bin, ...args]] : [bin, args];
}

export function formatPiToolMeta(toolName, args) {
  const name = String(toolName || "tool").trim();
  const a = args && typeof args === "object" ? args : {};
  if (typeof a.command === "string" && a.command.trim()) {
    return { signature: a.command, label: a.command.trim().replace(/\s+/g, " ").slice(0, 60) };
  }
  if (name === "read") {
    const target = String(a.path || "").trim();
    const range = a.offset != null || a.limit != null ? `:${a.offset ?? ""}:${a.limit ?? ""}` : "";
    const label = target ? path.basename(target) || target : "";
    return { signature: target ? `read:${target}${range}` : "", label };
  }
  if (name === "edit") {
    const target = String(a.path || "").trim();
    const label = target ? path.basename(target) || target : "";
    const editSpec = a.edits ?? (a.oldText !== undefined || a.newText !== undefined ? [a.oldText ?? "", a.newText ?? ""] : null);
    const suffix = editSpec ? `#${crypto.createHash("sha1").update(JSON.stringify(editSpec)).digest("hex").slice(0, 8)}` : "";
    return { signature: target ? `edit:${target}${suffix}` : "", label };
  }
  if (name === "write") {
    const target = String(a.path || "").trim();
    const label = target ? path.basename(target) || target : "";
    return { signature: target ? `write:${target}` : "", label };
  }
  const raw = JSON.stringify(a);
  return { signature: raw && raw !== "{}" ? `${name}:${raw}` : "", label: raw && raw !== "{}" ? raw.slice(0, 60) : "" };
}

export async function runPiWorker({
  role,
  systemPrompt,
  prompt,
  cwd,
  sessionId = null,
  sessionDir = null,
  piBin,
  triggerType = "",
  env,
  timeoutSec = 0,
  signal = null,
  onEvent = () => {},
}) {
  const start = Date.now();
  const workDir = assertValidWorkingDir(cwd, { role, runtime: role?.runtime || "pi", triggerType });
  const provider = piProvider(role);
  const model = piModel(role, provider);
  const maskKey = piRedactor(env, provider);
  const redact = maskKey || (value => value);
  const abortError = () => createAbortError(typeof signal?.reason === "string" ? redact(signal.reason) : undefined);
  const resolvedSessionId = sessionId || `${role.id}-${Date.now().toString(36)}`;

  const args = [
    "--mode",
    "rpc",
    "--no-skills",
    "--no-mcp",
    "--provider",
    provider,
    "--model",
    model,
  ];
  if (sessionDir) {
    fs.mkdirSync(sessionDir, { recursive: true });
    args.push("--session-dir", sessionDir, "--session-id", resolvedSessionId);
  } else {
    args.push("--no-session");
  }
  if (maskKey) args.push("--extension", fileURLToPath(new URL("../pi-session-redaction.mjs", import.meta.url)));
  if (role.thinking) args.push("--thinking", role.thinking);

  const perm = role.guardrails?.permissionMode || "full";
  if (perm === "read-only") {
    args.push("--tools", "read,grep,find,ls");
  } else if (perm === "custom" && Array.isArray(role.guardrails?.allowedTools)) {
    args.push("--tools", role.guardrails.allowedTools.join(","));
  }

  const tmpSys = path.join(os.tmpdir(), `pi-sys-${role.id}-${Date.now()}.txt`);
  fs.writeFileSync(tmpSys, systemPrompt || "", "utf8");
  args.push("--append-system-prompt", tmpSys);

  onEvent({ type: "status", summary: `启动 Pi RPC (${provider}/${model})...` });

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      try {
        if (fs.existsSync(tmpSys)) fs.unlinkSync(tmpSys);
      } catch {}
      return reject(abortError());
    }
    const child = spawnWorkerProcess(...piCommand(piBin, args, env), {
      cwd: workDir, env: env || process.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });

    const closed = waitForChildClose(child);
    let buf = "";
    let stderrText = "";
    let assembledText = "";
    let finalText = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let settled = false;
    let sawAgentSettled = false;
    let errorGraceTimer = null;

    const clearErrorGrace = () => {
      if (errorGraceTimer) {
        clearTimeout(errorGraceTimer);
        errorGraceTimer = null;
      }
    };

    const cleanup = () => {
      clearErrorGrace();
      if (signal) signal.removeEventListener("abort", onAbort);
      try {
        if (fs.existsSync(tmpSys)) fs.unlinkSync(tmpSys);
      } catch {}
    };

    const finishOk = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve({
        text: workerOutputText(redact(finalText || assembledText), triggerType),
        sessionId: sessionDir ? resolvedSessionId : null,
        inputTokens,
        outputTokens,
        durationMs: Date.now() - start,
      });
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      killProcessTree(child);
      closed.then(() => reject(err instanceof Error ? err : new Error(String(err))));
    };

    const onAbort = () => finishErr(abortError());
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const timer =
      Number.isFinite(timeoutSec) && timeoutSec > 0
        ? setTimeout(() => finishErr(new Error(`Pi RPC 执行超时 (${timeoutSec}s)`)), timeoutSec * 1000)
        : null;

    let sawTool = false;
    let turnStarted = false;
    let inAutoRecovery = false;
    let lastAssistantError = null;
    const toolCalls = new Map();
    const lastToolByName = new Map();
    const armErrorGrace = () => {
      clearErrorGrace();
      if (inAutoRecovery || !lastAssistantError) return;
      const probe = providerFailure(lastAssistantError.message, sawTool || assembledText || finalText, lastAssistantError.code, lastAssistantError.status);
      if (probe.providerQuota) {
        finishErr(probe);
        return;
      }
      errorGraceTimer = setTimeout(() => {
        errorGraceTimer = null;
        if (!settled && !inAutoRecovery && lastAssistantError) {
          finishErr(providerFailure(lastAssistantError.message, sawTool || assembledText || finalText, lastAssistantError.code, lastAssistantError.status));
        }
      }, 2000);
      errorGraceTimer.unref?.();
    };
    const handleRecord = (line) => {
      const trimmed = line.replace(/\r$/, "").trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      let rec;
      try {
        rec = JSON.parse(trimmed, maskKey && ((_, value) => typeof value === "string" ? redact(value) : value));
      } catch {
        return;
      }

      if ((rec.type === "response" && rec.success === false) || rec.type === "rpc_error") {
        const detail = rec.error?.message || rec.error || rec.message || "执行失败";
        const err = providerFailure(detail, sawTool || assembledText || finalText, rec.error?.code, rec.error?.status);
        err.message = `Pi RPC (${rec.command || "rpc_error"}): ${detail}`;
        finishErr(err);
        return;
      }
      if (rec.type === "agent_start" || rec.type === "turn_start") turnStarted = true;
      if (rec.type === "auto_retry_start") {
        inAutoRecovery = true;
        clearErrorGrace();
        const attemptLabel = rec.attempt != null ? ` (${rec.attempt}${rec.maxAttempts ? `/${rec.maxAttempts}` : ""})` : "";
        onEvent({
          type: "status",
          summary: `Pi 自动重试中${attemptLabel}...`,
          payload: { attempt: rec.attempt, maxAttempts: rec.maxAttempts, delayMs: rec.delayMs, errorMessage: rec.errorMessage },
        });
      } else if (rec.type === "auto_retry_end") {
        inAutoRecovery = false;
        if (rec.success) {
          lastAssistantError = null;
          clearErrorGrace();
        } else if (rec.finalError || rec.errorMessage) {
          lastAssistantError = {
            message: rec.finalError || rec.errorMessage,
            code: rec.errorCode ?? lastAssistantError?.code ?? "",
            status: rec.errorStatus ?? lastAssistantError?.status ?? "",
          };
          armErrorGrace();
        }
        onEvent({
          type: "status",
          summary: rec.success ? "Pi 自动重试成功" : `Pi 自动重试结束: ${String(rec.finalError || rec.errorMessage || "失败").slice(0, 120)}`,
          payload: { success: Boolean(rec.success), attempt: rec.attempt },
        });
      } else if (rec.type === "auto_compaction_start" || rec.type === "auto_compaction_end") {
        inAutoRecovery = rec.type === "auto_compaction_start";
        if (inAutoRecovery) clearErrorGrace();
        onEvent({ type: "status", summary: inAutoRecovery ? "Pi 自动压缩上下文中..." : "Pi 上下文压缩完成" });
      } else if (rec.type === "tool_execution_start") {
        sawTool = true;
        const meta = formatPiToolMeta(rec.toolName, rec.args);
        const callId = rec.toolCallId || rec.id || "";
        if (callId) toolCalls.set(callId, meta);
        if (rec.toolName) lastToolByName.set(rec.toolName, meta);
        onEvent({
          type: "tool_start",
          summary: meta.label ? `调用工具 ${rec.toolName}: ${meta.label}` : `调用工具 ${rec.toolName}`,
          payload: { tool: rec.toolName, args: rec.args, ...(meta.signature ? { command: meta.signature } : {}) },
        });
      } else if (rec.type === "tool_execution_end") {
        sawTool = true;
        const callId = rec.toolCallId || rec.id || "";
        const meta = (callId && toolCalls.get(callId)) || (rec.args ? formatPiToolMeta(rec.toolName, rec.args) : lastToolByName.get(rec.toolName));
        if (callId) toolCalls.delete(callId);
        onEvent({
          type: "tool_end",
          summary: `工具 ${rec.toolName}${meta?.label ? ` (${meta.label})` : ""} ${rec.isError ? "失败" : "完成"}`,
          payload: { tool: rec.toolName, isError: rec.isError, result: rec.result, ...(meta?.signature ? { command: meta.signature } : {}) },
        });
      } else if (rec.type === "message_update") {
        const u = rec.assistantMessageEvent || {};
        sawTool ||= String(u.type).startsWith("toolcall_");
        if (u.type === "text_delta" && u.delta) assembledText += u.delta;
        else if (u.type === "thinking_start" || u.type === "thinking_delta") onEvent({ type: "thinking", summary: "模型思考中...", payload: { text: u.delta } });
      } else if (rec.type === "message_end" && rec.message?.role === "assistant") {
        const texts = (rec.message.content || []).filter((b) => b.type === "text").map((b) => b.text);
        sawTool ||= (rec.message.content || []).some((b) => b.type === "toolCall");
        if (texts.length) {
          finalText = texts.join("\n");
          onEvent({ type: "message", summary: finalText.slice(0, 120), payload: { text: finalText } });
        }
        const usage = rec.message.usage || {};
        inputTokens += Number(usage.input || usage.inputTokens || 0);
        outputTokens += Number(usage.output || usage.outputTokens || 0);
        if (rec.message.errorMessage) {
          // Defer failure briefly so Pi's built-in auto_retry/auto_compaction can take over without being killed.
          lastAssistantError = {
            message: rec.message.errorMessage,
            code: rec.message.errorCode || "",
            status: rec.message.errorStatus || "",
          };
          onEvent({ type: "status", summary: `Pi 请求异常，等待重试或收口: ${String(rec.message.errorMessage).slice(0, 120)}` });
          armErrorGrace();
        } else {
          lastAssistantError = null;
          clearErrorGrace();
        }
      } else if (rec.type === "agent_settled" && !sawAgentSettled) {
        sawAgentSettled = true;
        clearErrorGrace();
        if (lastAssistantError) {
          finishErr(providerFailure(lastAssistantError.message, sawTool || assembledText || finalText, lastAssistantError.code, lastAssistantError.status));
          return;
        }
        onEvent({ type: "status", summary: "Pi 任务已完成，等待进程退出..." });
        if (!child.stdin.destroyed) child.stdin.end();
      }
    };

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        handleRecord(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
    });
    child.stderr.on("data", (chunk) => (stderrText += chunk.toString("utf8")));
    child.stdin.on("error", finishErr);
    child.on("error", finishErr);
    child.on("close", (code, exitSignal) => {
      if (settled) return;
      if (buf.trim()) handleRecord(buf);
      if (settled) return;
      if (lastAssistantError) {
        return finishErr(providerFailure(lastAssistantError.message, sawTool || assembledText || finalText, lastAssistantError.code, lastAssistantError.status));
      }
      if (code === 0) {
        if (sawAgentSettled || finalText || assembledText) return finishOk();
      }
      finishErr(workerExitFailure("pi", redact(stderrText.trim()), code, exitSignal, sawTool || assembledText || finalText, turnStarted));
    });

    try {
      child.stdin.write(JSON.stringify({ id: `p-${Date.now()}`, type: "prompt", message: prompt }) + "\n", "utf8");
    } catch (err) { finishErr(err); }
  });
}

// An explicit --model can succeed even when a fresh Pi session would silently fall back.
export function readPiStartupModel(piBin, env) {
  const command = piCommand(piBin, ["--mode", "rpc", "--no-session", "--no-extensions", "--no-context-files",
    "--no-tools", "--no-skills", "--no-mcp"], env);
  return new Promise(resolve => {
    const child = execFile(...command, { cwd: env.PI_CODING_AGENT_DIR, env, windowsHide: true,
      timeout: 8000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (!error) for (const line of stdout.split("\n")) {
        try {
          const msg = JSON.parse(line);
          if (msg.type === "response" && msg.id === "startup" && msg.command === "get_state" && msg.success === true) {
            return resolve(msg.data?.model ?? null);
          }
        } catch { /* Do not forward CLI diagnostics. */ }
      }
      resolve();
    });
    child.stdin.on("error", () => {}); // The CLI may exit before reading stdin.
    child.stdin.end('{"id":"startup","type":"get_state"}\n');
  });
}

export function checkPiProviderAuth(piBin, provider, env) {
  const command = piCommand(piBin, ["auth", "check", "--provider", provider, "--json", "--no-refresh"], env);
  return new Promise(resolve => {
    execFile(...command, { encoding: "utf8", env, windowsHide: true, timeout: 8000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (error?.code === "ENOENT") return resolve({ provider, status: "unavailable", missing: true });
      // Unauthenticated checks exit nonzero but still return JSON. Never expose raw CLI output.
      let status;
      try { status = JSON.parse(stdout).status; } catch {}
      resolve({ provider, status: (!error && status === "ready") || ["not_ready", "invalid"].includes(status) ? status : "unavailable" });
    });
  });
}
