import { ASTRA, selectedModel } from "../../shared/model-id.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { providerFailure, assertValidWorkingDir, createAbortError, killProcessTree, spawnWorkerProcess, waitForChildClose, workerExitFailure, workerOutputText } from "./process-utils.mjs";

let cachedAppxCodexBin = null;

export function resetCodexBinaryCache() {
  cachedAppxCodexBin = null;
}

function findCodexInConfigToml(env) {
  const codexHome =
    (env && env.CODEX_HOME) ||
    (env && env.USERPROFILE ? path.join(env.USERPROFILE, ".codex") : path.join(os.homedir(), ".codex"));
  if (!codexHome) return null;
  const configPath = path.join(codexHome, "config.toml");
  try {
    if (!fs.existsSync(configPath)) return null;
    const text = fs.readFileSync(configPath, "utf8");
    const match = text.match(/^\s*CODEX_CLI_PATH\s*=\s*(?:'([^']+)'|"([^"]+)")/m);
    const candidate = (match?.[1] || match?.[2] || "").trim();
    if (candidate && fs.existsSync(candidate)) return candidate;
  } catch {}
  return null;
}

function parseCodexAppVersion(dirName) {
  const m = String(dirName || "").match(/^OpenAI\.Codex_(\d+(?:\.\d+)*)_/i);
  if (!m) return [];
  return m[1].split(".").map((n) => Number.parseInt(n, 10) || 0);
}

function compareVersionDesc(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (b[i] || 0) - (a[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function findCodexInWindowsAppsDir(windowsAppsDir) {
  if (!windowsAppsDir) return null;
  try {
    const entries = fs
      .readdirSync(windowsAppsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^OpenAI\.Codex_/i.test(d.name))
      .map((d) => ({
        name: d.name,
        version: parseCodexAppVersion(d.name),
        bin: path.join(windowsAppsDir, d.name, "app", "resources", "codex.exe"),
      }))
      .filter((item) => fs.existsSync(item.bin))
      .sort((a, b) => compareVersionDesc(a.version, b.version));
    return entries[0]?.bin || null;
  } catch {
    return null;
  }
}

function findCodexViaAppx(env) {
  try {
    const loc = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation",
      ],
      {
        encoding: "utf8",
        env: env || process.env,
        windowsHide: true,
        timeout: 4000,
        stdio: ["ignore", "pipe", "ignore"],
      }
    ).trim();
    if (!loc) return null;
    const candidate = path.join(loc, "app", "resources", "codex.exe");
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function findCodexOnPath(env, platform) {
  const rawPath =
    env && Object.prototype.hasOwnProperty.call(env, "PATH")
      ? env.PATH
      : env && Object.prototype.hasOwnProperty.call(env, "Path")
        ? env.Path
        : "";
  if (!rawPath) return null;
  const sep = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? ["codex.exe", "codex.cmd", "codex.bat"] : ["codex"];
  for (const rawDir of String(rawPath).split(sep)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

/**
 * Resolve Codex CLI binary resiliently across Windows Store (MSIX) auto-updates and PATH `.cmd` shims.
 * Prevents `spawn codex ENOENT` when hardcoded WindowsApps version folders rotate or PATH only has `codex.cmd`.
 */
export function resolveCodexBinary(
  codexBin = null,
  env = process.env,
  { platform = process.platform, windowsAppsDir = null, allowAppxLookup = true, readConfig = true } = {}
) {
  if (codexBin && fs.existsSync(codexBin)) return codexBin;

  const fromConfig = readConfig && findCodexInConfigToml(env);
  if (fromConfig) return fromConfig;

  if (platform === "win32") {
    if (windowsAppsDir) {
      const fromCustomDir = findCodexInWindowsAppsDir(windowsAppsDir);
      if (fromCustomDir) return fromCustomDir;
    } else {
      const hasHostWinEnv = env === process.env || Boolean(env?.SystemRoot || env?.WINDIR || env?.ProgramFiles);
      if (allowAppxLookup && hasHostWinEnv) {
        if (cachedAppxCodexBin && fs.existsSync(cachedAppxCodexBin)) {
          return cachedAppxCodexBin;
        }
        const defaultAppsDir = path.join(env?.ProgramFiles || "C:\\Program Files", "WindowsApps");
        const fromDefaultDir = findCodexInWindowsAppsDir(defaultAppsDir);
        if (fromDefaultDir) {
          cachedAppxCodexBin = fromDefaultDir;
          return fromDefaultDir;
        }
        const fromAppx = findCodexViaAppx(env);
        if (fromAppx) {
          cachedAppxCodexBin = fromAppx;
          return fromAppx;
        }
      }
    }
    const fromPath = findCodexOnPath(env, platform);
    if (fromPath) return fromPath;
    return "codex";
  }

  const onPath = findCodexOnPath(env, platform);
  if (onPath) return onPath;
  const home = env?.HOME || os.homedir();
  const localBin = home && path.join(home, ".local", "bin", "codex");
  if (localBin && fs.existsSync(localBin)) return localBin;
  return "codex";
}

export function checkCodexCli(
  env = process.env,
  { binOverride = null, platform = process.platform, windowsAppsDir = null, allowAppxLookup = true } = {}
) {
  const mergedEnv = env ? { ...process.env, ...env } : { ...process.env };
  if (env && Object.prototype.hasOwnProperty.call(env, "PATH") && platform === "win32") {
    mergedEnv.Path = env.PATH;
  }
  const bin = resolveCodexBinary(binOverride, mergedEnv, {
    platform,
    windowsAppsDir,
    allowAppxLookup,
  });
  const isWinCmd = platform === "win32" && /\.(cmd|bat)$/i.test(bin);
  const comspec = mergedEnv.ComSpec || process.env.ComSpec || "cmd.exe";
  try {
    const version = (
      isWinCmd
        ? execFileSync(comspec, ["/d", "/s", "/c", bin, "--version"], {
            encoding: "utf8",
            env: mergedEnv,
            windowsHide: true,
            timeout: 5000,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : execFileSync(bin, ["--version"], {
            encoding: "utf8",
            env: mergedEnv,
            windowsHide: true,
            timeout: 5000,
            stdio: ["ignore", "pipe", "pipe"],
          })
    ).trim();
    return {
      runtime: "codex",
      bin,
      configuredBin: binOverride || null,
      autoResolved: Boolean(binOverride && bin !== binOverride),
      installed: true,
      version: version || "unknown",
      status: "ready (uses ~/.codex)",
    };
  } catch (err) {
    return {
      runtime: "codex",
      bin,
      configuredBin: binOverride || null,
      autoResolved: false,
      installed: false,
      version: null,
      status: "not_ready",
      detail: String(err?.message || err).slice(0, 160),
    };
  }
}

export const CODEX_STALE_SESSION_RE =
  /(?:no rollout found for thread id|thread(?:\s+id)?\s+not found|session\s+not\s+found|invalid\s+thread\s+id)/i;

export function computeCodexUsageDelta(current = {}, previous = null) {
  const curIn = Math.max(0, Number(current.inputTokens || 0));
  const curOut = Math.max(0, Number(current.outputTokens || 0));
  const hasCache = current.cacheReadTokens !== null && current.cacheReadTokens !== undefined && Number.isFinite(Number(current.cacheReadTokens));
  const curCache = hasCache ? Math.max(0, Number(current.cacheReadTokens)) : null;
  if (!previous) {
    return { inputTokens: curIn, outputTokens: curOut, cacheReadTokens: curCache };
  }
  const prevIn = Math.max(0, Number(previous.inputTokens || 0));
  const prevOut = Math.max(0, Number(previous.outputTokens || 0));
  const prevHasCache = previous.cacheReadTokens !== null && previous.cacheReadTokens !== undefined && Number.isFinite(Number(previous.cacheReadTokens));
  const prevCache = prevHasCache ? Math.max(0, Number(previous.cacheReadTokens)) : null;
  // Session reset or compaction rollback: cumulative counter dropped -> treat current as fresh turn.
  if (curIn < prevIn || curOut < prevOut) {
    return { inputTokens: curIn, outputTokens: curOut, cacheReadTokens: curCache };
  }
  const deltaIn = curIn - prevIn;
  const deltaOut = curOut - prevOut;
  let deltaCache = null;
  if (curCache !== null) {
    deltaCache = prevCache === null ? curCache : (curCache >= prevCache ? curCache - prevCache : curCache);
  }
  return { inputTokens: deltaIn, outputTokens: deltaOut, cacheReadTokens: deltaCache };
}

export async function runCodexWorker(
  {
    role,
    prompt,
    cwd,
    extraDirs = [],
    sessionId = null,
    stateless = false,
    codexBin,
    receiptReview = false,
    triggerType = "",
    env,
    timeoutSec = 0,
    signal = null,
    onEvent = () => {},
  }
) {
  const remainingMs = timeoutSec * 1000;
  const bin = resolveCodexBinary(codexBin, env || process.env);
  const workDir = assertValidWorkingDir(cwd, { role, runtime: "codex", triggerType });
  const perm = role.guardrails?.permissionMode || "full";
  const model = selectedModel(role.model) || ASTRA;
  const effort = role.thinking && role.thinking !== "off" ? role.thinking : null;

  let args;
  if (sessionId && !stateless) {
    args = ["exec", "resume", "--ignore-user-config", "--json", "--skip-git-repo-check"];
    args.push("-m", model);
    if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
    if (perm === "full") args.push("--dangerously-bypass-approvals-and-sandbox");
    args.push(sessionId, "-");
  } else {
    args = ["exec", "--ignore-user-config", "--json", "--skip-git-repo-check", "-C", workDir];
    if (stateless) args.push("--ephemeral");
    if (receiptReview) args.push("-c", 'approval_policy="never"');
    for (const d of extraDirs || []) {
      if (d && fs.existsSync(d)) args.push("--add-dir", d);
    }
    args.push("-m", model);
    if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
    if (perm === "full") args.push("--dangerously-bypass-approvals-and-sandbox");
    else if (perm === "workspace-write") args.push("-s", "workspace-write");
    else args.push("-s", "read-only");
    args.push("-");
  }

  onEvent({
    type: "status",
    summary: sessionId
      ? `续接 Codex 常驻会话 (${model})...`
      : `开启 Codex 新会话 (${model})...`,
  });

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(createAbortError(signal.reason));
    const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    const comspec = env?.ComSpec || process.env.ComSpec || "cmd.exe";
    const child = isWinCmd
      ? spawnWorkerProcess(comspec, ["/d", "/s", "/c", bin, ...args], {
          cwd: workDir,
          env: env || process.env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        })
      : spawnWorkerProcess(bin, args, {
          cwd: workDir,
          env: env || process.env,
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
          windowsHide: true,
        });

    const closed = waitForChildClose(child);
    let stdoutBuf = "";
    let stderrText = "";
    let finalText = "";
    let resolvedSessionId = sessionId || null;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = null;
    let turnError = "";
    let errorCode = "";
    let errorStatus = "";
    let turnStarted = false;
    let turnCompleted = false;
    let turnFailed = false;
    let sawTool = false;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if ((inputTokens > 0 || outputTokens > 0 || cacheReadTokens !== null) && !err.partialUsage) {
        err.partialUsage = {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          usageCumulative: true,
          sessionId: resolvedSessionId || null,
        };
      }
      killProcessTree(child);
      closed.then(() => reject(err));
    };
    const onAbort = () => fail(createAbortError(signal.reason));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = Number.isFinite(remainingMs) && remainingMs > 0
      ? setTimeout(() => fail(new Error(`Codex 执行超时 (${timeoutSec}s)`)), remainingMs)
      : null;

    const markIfToolItem = (item) => {
      const t = item?.type;
      if (t && !["reasoning", "agent_message", "user_message"].includes(t)) {
        sawTool = true;
      }
    };

    const handleLine = (line) => {
      const trimmed = line.replace(/\r$/, "").trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (ev.type === "thread.started") {
        const threadId = typeof ev.thread_id === "string" ? ev.thread_id : undefined;
        if (threadId) resolvedSessionId = threadId;
        onEvent({ type: "status", sessionId: stateless ? undefined : threadId,
          summary: sessionId ? "已恢复常驻会话，继续处理..." : "已建立 Codex 会话，开始思考..." });
      } else if (ev.type === "turn.started") {
        turnStarted = true;
        onEvent({ type: "status", summary: "正在分析任务..." });
      } else if (ev.type === "item.updated") {
        turnStarted = true;
        markIfToolItem(ev.item);
        const item = ev.item;
        if (item?.type === "agent_message" && item.text) {
          onEvent({ type: "message", summary: item.text.slice(0, 120), payload: { text: item.text } });
        }
      } else if (ev.type === "item.started") {
        turnStarted = true;
        const item = ev.item || {};
        markIfToolItem(item);
        if (item.type === "command_execution") {
          onEvent({ type: "tool_start", summary: `执行命令: ${String(item.command || "").slice(0, 80)}`, payload: { command: item.command } });
        } else if (item.type === "reasoning") {
          onEvent({ type: "thinking", summary: "深度推理中...", payload: { text: item.text } });
        } else if (item.type === "file_change") {
          const paths = [item.path];
          if (Array.isArray(item.changes)) {
            for (const change of item.changes) paths.push(change?.path || change?.file_path);
          }
          const targets = new Set(paths.filter(p => typeof p === "string" && p.trim()));
          onEvent({ type: "tool_start", summary: `修改文件: ${[...targets].join(", ")}`.trimEnd() });
        }
      } else if (ev.type === "item.completed") {
        turnStarted = true;
        const item = ev.item || {};
        markIfToolItem(item);
        if (item.type === "agent_message" && item.text) {
          finalText = item.text;
          onEvent({ type: "message", summary: item.text.slice(0, 120), payload: { text: item.text } });
        } else if (item.type === "command_execution") {
          onEvent({
            type: "tool_end",
            payload: { command: item.command, exitCode: item.exit_code, output: item.aggregated_output },
            summary: `命令完成 (exit=${item.exit_code ?? 0}): ${String(item.command || "").slice(0, 60)}`,
          });
        } else if (item.type === "reasoning" && item.text) {
          onEvent({ type: "thinking", summary: `思考: ${String(item.text).slice(0, 90)}`, payload: { text: item.text } });
        }
      } else if (ev.type === "turn.completed") {
        // The first completion supersedes earlier diagnostics, never a terminal failure.
        if (!turnCompleted && !turnFailed) {
          turnError = "";
          errorCode = "";
          errorStatus = "";
        }
        turnCompleted = true;
        const u = ev.usage || {};
        // Codex CLI reports cumulative session usage on turn.completed; take the latest cumulative sample.
        inputTokens = Number(u.input_tokens || 0);
        outputTokens = Number(u.output_tokens || 0);
        if (Number.isFinite(u.cached_input_tokens)) cacheReadTokens = u.cached_input_tokens;
        onEvent({
          type: "usage",
          summary: `本轮完成 (in=${inputTokens}, out=${outputTokens})`,
          payload: { inputTokens, outputTokens, cacheReadTokens, usageCumulative: true, sessionId: resolvedSessionId || null },
        });
      } else if (!turnFailed && (ev.type === "error" || ev.type === "turn.failed")) {
        errorCode = ev.error?.code || ev.code || "";
        errorStatus = ev.error?.status || ev.status;
        turnError = ev.error?.message || ev.message || JSON.stringify(ev);
        turnFailed = ev.type === "turn.failed";
        if (turnFailed) killProcessTree(child);
      }
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      let idx;
      while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
        handleLine(stdoutBuf.slice(0, idx));
        stdoutBuf = stdoutBuf.slice(idx + 1);
      }
    });
    child.stderr.on("data", (chunk) => (stderrText += chunk.toString("utf8")));
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("close", (code, exitSignal) => {
      if (settled) return;
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      if (code !== 0 || turnError) {
        const acted = sawTool || finalText || turnCompleted;
        const err = turnError ? providerFailure(turnError, acted, errorCode, errorStatus)
          : workerExitFailure("codex", stderrText.trim(), code, exitSignal, acted, turnStarted);
        err.staleSession = Boolean(sessionId && !stateless && !acted &&
          (!errorCode || ["thread_not_found","session_not_found","404","-32600"].includes(String(errorCode))) &&
          (!errorStatus || Number(errorStatus) === 404) && CODEX_STALE_SESSION_RE.test(err.message));
        fail(err);
      } else {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        closed.then(() => resolve({
          text: workerOutputText(finalText, triggerType),
          sessionId: resolvedSessionId,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          usageCumulative: true,
        }));
      }
    });

    try { child.stdin.end(prompt, "utf8"); } catch (err) { fail(err); }
  });
}
