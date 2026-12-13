import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

export function workerOutputText(text, triggerType) {
  // Preserve the literal first line used by the review verdict protocol.
  return triggerType === "unbiased_review" ? text : text.trim();
}

const TRANSIENT_CODE = /^(?:50[0234]|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|server_error|internal_server_error|service_unavailable|bad_gateway|gateway_timeout|overloaded_error)$/i;
const STARTUP_TRANSPORT = /^(?:Error:\s*)?(?:workspace routing discovery (?:failed|timed out)|tls handshake eof|stream disconnected before completion|eligibility check failed:[^\r\n]*\b(?:EOF|connection reset|i\/o timeout))\.?$/i;
const TRANSIENT_TEXT = /(?:\b50[0234]\b|\bECONNRESET\b|\bETIMEDOUT\b|\bECONNREFUSED\b|\bEAI_AGAIN\b|currently experiencing high demand|\bfetch failed\b|socket disconnected|socket hang up|\boverloaded\b)/i;

// Only call this for terminal CLI diagnostics. Never pass tool or assistant output.
export function providerFailure(message, mayHaveActed, code = "", status = "") {
  const err = new Error(message);
  err.mayHaveActed = Boolean(mayHaveActed);
  if (/^(?:insufficient_quota|quota_exceeded|usage_limit_reached|model_quota_exceeded)$/i.test(code) ||
      /^(?:error:\s*)?(?:(?:individual |model |usage )?quota (?:has been |is )?(?:reached|exceeded|exhausted)|you(?:'ve| have) (?:hit your usage limit|exceeded your current quota)|usage limit reached|insufficient_quota)\b/i.test(String(message).trim())) {
    err.providerQuota = true;
  } else if (TRANSIENT_CODE.test(code) || TRANSIENT_CODE.test(status) ||
      (!code && !status && (STARTUP_TRANSPORT.test(String(message).trim()) || TRANSIENT_TEXT.test(String(message).trim())))) {
    err.workerTransient = true;
  }
  return err;
}

export function workerExitFailure(runtime, stderr, code, signal, mayHaveActed, started) {
  const err = providerFailure(stderr || `${runtime} exited with ${signal || `code ${code}`}`, mayHaveActed);
  // A bare exit after turn start has no terminal receipt proving that no tool ran.
  if (!stderr && (started || mayHaveActed)) {
    err.mayHaveActed = true;
    err.workerExitUnconfirmed = true;
  }
  if (!stderr && (code === 75 || /^(SIGKILL|SIGHUP|SIGSEGV|SIGABRT)$/.test(signal || ""))) {
    err.workerTransient = true;
  }
  return err;
}

export function assertValidWorkingDir(cwd, { role = null, runtime = "", triggerType = "" } = {}) {
  const roleLabel = role?.id ? `岗位=${role.id}${role.name ? `(${role.name})` : ""}` : "";
  const rtLabel = runtime ? `引擎=${runtime}` : "";
  const trigLabel = triggerType ? `触发器=${triggerType}` : "";
  const ctx = [roleLabel, rtLabel, trigLabel].filter(Boolean).join(", ") || "未知上下文";

  const target = typeof cwd === "string" ? cwd.trim() : "";
  if (!target) {
    const err = new Error(`工作目录无效（空路径）（${ctx}），请检查岗位/触发器的 targetDir 或默认工作目录配置`);
    err.code = "INVALID_CWD";
    throw err;
  }

  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    const err = new Error(`工作目录不存在：${target}（${ctx}），请检查岗位/触发器的 targetDir 或默认工作目录配置`);
    err.code = "INVALID_CWD";
    throw err;
  }

  if (!stat.isDirectory()) {
    const err = new Error(`工作目录路径不是有效目录：${target}（${ctx}），请检查岗位/触发器配置`);
    err.code = "INVALID_CWD";
    throw err;
  }
  return target;
}

export function createAbortError(reason = "任务已被手动中止") {
  const err = new Error(typeof reason === "string" && reason.trim() ? reason.trim() : "任务已被手动中止");
  err.code = "ABORTED";
  return err;
}

export function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(createAbortError(signal.reason));
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(createAbortError(signal?.reason));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

const ownedGroups = new WeakSet();
const stopping = new WeakMap();
const exec = promisify(execFile);
const setsid = process.platform === "linux" && ["/usr/bin/setsid", "/bin/setsid"].find((p) => fs.existsSync(p));

function ownGroup(child) {
  if (child?.pid) {
    ownedGroups.add(child);
    child.once("exit", (code) => { if (code !== 0) killProcessTree(child); });
  }
  return child;
}

export function spawnWorkerProcess(file, args, options) {
  const detached = process.platform !== "win32";
  const child = spawn(file, args, { ...options, detached });
  return detached ? ownGroup(child) : child;
}

export function execWorkerFile(file, args, options) {
  // execFile retains its native timeout and byte limits, but does not forward detached.
  const request = setsid ? exec(setsid, [file, ...args], options) : exec(file, args, options);
  if (setsid) ownGroup(request.child);
  return request;
}

export function waitForChildClose(child) {
  const closed = child.exitCode != null || child.signalCode != null
    ? Promise.resolve() : new Promise((resolve) => child.once("close", resolve));
  return closed.then(() => stopping.get(child));
}

function signalGroup(id, signal) {
  try { process.kill(-id, signal); return true; } catch (err) { return err.code !== "ESRCH"; }
}

async function liveGroupMember(pid, group) {
  try {
    const stat = await fs.promises.readFile(`/proc/${pid}/stat`, "utf8");
    const [state, , pgid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ", 3);
    return Number(pgid) === group && state !== "Z" && state !== "X";
  } catch { return false; }
}

// A Linux subreaper can retain zombies until our caller exits. Only executing
// members hold the drain. Scan procfs only when the last known member disappears.
async function findLiveGroupMember(group) {
  let entries;
  try { entries = await fs.promises.readdir("/proc"); } catch { return group; }
  const pids = entries.filter((pid) => /^\d+$/.test(pid));
  for (let pos = 0; pos < pids.length; pos += 64) {
    const batch = pids.slice(pos, pos + 64);
    const live = await Promise.all(batch.map((pid) => liveGroupMember(pid, group)));
    const member = batch[live.indexOf(true)];
    if (member) return member;
  }
  return null;
}

async function stopGroup(child) {
  const group = child.pid;
  if (!signalGroup(group, "SIGTERM")) {
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGTERM");
    return;
  }
  const timer = setTimeout(() => signalGroup(group, "SIGKILL"), 2000);
  try {
    let member = group;
    while (signalGroup(group, 0)) {
      if (process.platform === "linux" && !await liveGroupMember(member, group)) {
        member = await findLiveGroupMember(group);
        if (!member) break;
      }
      await delay(25);
    }
  } finally {
    clearTimeout(timer);
  }
}

export function killProcessTree(child) {
  if (!child?.pid || stopping.has(child)) return;
  if (ownedGroups.has(child)) {
    stopping.set(child, stopGroup(child));
    return;
  }
  if (child.exitCode != null || child.signalCode != null) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => child.kill());
      stopping.set(child, waitForChildClose(killer));
      return;
    } catch {}
  }
  try {
    if (child.kill("SIGTERM")) {
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 2000).unref();
      child.once("close", () => clearTimeout(timer));
    }
  } catch {}
}
