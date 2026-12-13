import { providerFailure, assertValidWorkingDir, createAbortError, killProcessTree, spawnWorkerProcess, waitForChildClose, workerExitFailure, workerOutputText } from "./process-utils.mjs";

/**
 * Official Google Gemini CLI Adapter (`@google/gemini-cli`)
 * Supports native Google OAuth login (`gemini` interactive login once).
 */
export async function runGeminiCliWorker({
  role,
  prompt,
  workspace,
  geminiBin = "gemini",
  triggerType = "",
  env = null,
  timeoutSec = 0,
  signal = null,
  onEvent = () => {},
}) {
  const start = Date.now();
  const workDir = assertValidWorkingDir(workspace, { role, runtime: "gemini-cli", triggerType });
  const args = ["--output-format", "stream-json"];
  if (role.model) args.push("-m", role.model);
  if ((role.guardrails?.permissionMode || "full") === "full") {
    args.push("--yolo");
  } else if (role.guardrails.permissionMode === "read-only") {
    args.push("--approval-mode", "plan");
  }

  onEvent({ type: "status", summary: `启动 Gemini CLI (${role.model || "default"})...` });

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(createAbortError(signal.reason));
    const isWin = process.platform === "win32";
    const child = isWin
      ? spawnWorkerProcess("cmd.exe", ["/d", "/s", "/c", geminiBin, ...args], {
          cwd: workDir,
          env: env || process.env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        })
      : spawnWorkerProcess(geminiBin, args, {
          cwd: workDir,
          env: env || process.env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });

    const closed = waitForChildClose(child);
    let buf = "";
    let stderrText = "";
    let finalText = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let sawTool = false;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      killProcessTree(child);
      closed.then(() => reject(err));
    };
    const onAbort = () => fail(createAbortError(signal.reason));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = Number.isFinite(timeoutSec) && timeoutSec > 0
      ? setTimeout(() => fail(new Error(`Gemini CLI 执行超时 (${timeoutSec}s)`)), timeoutSec * 1000)
      : null;

    const handleLine = (line) => {
      const trimmed = line.replace(/\r$/, "").trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      try {
        const ev = JSON.parse(trimmed);
        if (ev.type === "message" && ev.role === "assistant" && ev.content) {
          finalText += ev.content;
          onEvent({ type: "message", summary: String(ev.content).slice(0, 120), payload: { text: finalText } });
        } else if (ev.type === "thought" || (ev.type === "message" && ev.role === "thinking")) {
          onEvent({ type: "thinking", summary: "Gemini 推理中…", payload: { text: ev.content ?? ev.text } });
        } else if (ev.type === "tool_use") {
          sawTool = true;
          onEvent({ type: "tool_start", summary: `Gemini 工具: ${ev.tool_name || ""}`, payload: { tool: ev.tool_name, args: ev.parameters } });
        } else if (ev.type === "tool_result") {
          sawTool = true;
          onEvent({ type: "tool_end", summary: `工具完成: ${ev.tool_id || ""}`,
            payload: { tool: ev.tool_id, exitCode: ev.exit_code, output: ev.output ?? ev.result } });
        } else if (ev.type === "result" && ev.status === "error") {
          fail(providerFailure(ev.error?.message || ev.message || "Gemini CLI 执行失败", sawTool || finalText, ev.error?.code, ev.error?.status));
        } else if (ev.type === "result" && ev.stats) {
          inputTokens += Number(ev.stats.input_tokens || 0);
          outputTokens += Number(ev.stats.output_tokens || 0);
        }
      } catch {}
    };

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        handleLine(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
    });
    child.stderr.on("data", (chunk) => (stderrText += chunk.toString("utf8")));
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("close", (code, exitSignal) => {
      if (settled) return;
      if (buf.trim()) handleLine(buf);
      if (settled) return;
      const err = workerExitFailure("gemini", stderrText.trim(), code, exitSignal, sawTool || finalText);
      if (code !== 0 && (err.providerQuota || err.workerTransient || exitSignal || !finalText || triggerType === "unbiased_review")) {
        fail(err);
      } else {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        closed.then(() => resolve({ text: workerOutputText(finalText, triggerType), inputTokens, outputTokens, durationMs: Date.now() - start }));
      }
    });

    try { child.stdin.end(prompt, "utf8"); } catch (err) { fail(err); }
  });
}
