#!/usr/bin/env node
/**
 * Lightweight in-container process supervisor (replaces systemd --user inside Docker).
 * Runs under `tini` as PID 1 so zombies/orphans are reaped cleanly.
 *
 * Manages:
 *   - agent-company.service (always enabled; runs watchdog.mjs, protected from stop/restart)
 *   - mihomo-oql.service    (optional; ENABLE_MIHOMO=1 + config.yaml exists)
 *   - tailscaled-oql.service (optional; ENABLE_TAILSCALED=1, protected from stop/restart)
 *   - apk-download-ra1.service (optional; ENABLE_APK_SERVICE=1 + script exists)
 *
 * Exposes a 0600 Unix domain socket for allowlisted green_controllable units only.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

const CODE_DIR = path.resolve(process.env.AGENT_COMPANY_CODE_DIR || path.resolve(import.meta.dirname, ".."));
const COMPANY_DIR = path.resolve(process.env.AGENT_HQ_DIR || process.env.AGENT_COMPANY_DIR || "/workspace/agent-hq");
const SUPERVISOR_DIR = path.resolve(
  process.env.AGENT_SUPERVISOR_DIR || path.join(COMPANY_DIR, "runtime", "services", ".supervisor")
);
const SOCK_PATH = path.resolve(process.env.AGENT_SUPERVISOR_SOCK || path.join(SUPERVISOR_DIR, "control.sock"));
const HOME_DIR = process.env.HOME || os.homedir();

const CONTROLLABLE = new Set(["mihomo-oql.service", "apk-download-ra1.service"]);
const UNIT_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/;

function procStarted(pid) {
  if (process.platform !== "linux" || !pid) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

function writeUnitState(unit, payload) {
  if (!UNIT_RE.test(unit) || path.basename(unit) !== unit) return;
  try {
    fs.mkdirSync(SUPERVISOR_DIR, { recursive: true, mode: 0o700 });
    const target = path.join(SUPERVISOR_DIR, `${unit}.json`);
    const tmp = `${target}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ unit, updatedAt: new Date().toISOString(), ...payload }) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (err) {
    console.error(`[Supervisor] Failed to write state for ${unit}: ${err.message}`);
  }
}

function buildServices() {
  const mihomoDir = process.env.MIHOMO_CONFIG_DIR || path.join(HOME_DIR, ".config", "mihomo");
  const mihomoConfig = process.env.MIHOMO_CONFIG || path.join(mihomoDir, "config.yaml");
  const tailscaleDir = process.env.TAILSCALED_STATE_DIR || path.join(HOME_DIR, ".local", "share", "tailscale");
  const apkScript = path.join(COMPANY_DIR, "tools", "serve-single-apk.mjs");

  const coreEnv = {
    ...process.env,
    AGENT_COMPANY_CODE_DIR: CODE_DIR,
    AGENT_HQ_DIR: COMPANY_DIR,
    AGENT_COMPANY_DIR: COMPANY_DIR,
    AGENT_SUPERVISOR_DIR: SUPERVISOR_DIR,
    AGENT_SUPERVISOR_SOCK: SOCK_PATH,
    AGENT_COMPANY_SERVICE_MANAGER: "process",
  };

  // Strip control-plane tokens and supervisor socket paths from sidecar processes.
  const sidecarEnv = { ...process.env };
  for (const key of [
    "AGENT_COMPANY_AUTH_TOKEN",
    "AGENT_COMPANY_WORKER_TOKEN",
    "AGENT_SUPERVISOR_SOCK",
    "AGENT_SUPERVISOR_DIR",
  ]) {
    delete sidecarEnv[key];
  }

  return [
    {
      unit: "agent-company.service",
      optional: false,
      enabled: true,
      bin: process.execPath,
      args: [path.join(CODE_DIR, "src", "watchdog.mjs")],
      cwd: CODE_DIR,
      env: coreEnv,
      restartBackoffMs: 2000,
    },
    {
      unit: "mihomo-oql.service",
      optional: true,
      enabled: process.env.ENABLE_MIHOMO === "1" && fs.existsSync(mihomoConfig),
      bin: process.env.MIHOMO_BIN || "mihomo",
      args: ["-d", mihomoDir, "-f", mihomoConfig],
      cwd: mihomoDir,
      env: sidecarEnv,
      restartBackoffMs: 5000,
    },
    {
      unit: "tailscaled-oql.service",
      optional: true,
      enabled: process.env.ENABLE_TAILSCALED === "1",
      bin: process.env.TAILSCALED_BIN || "tailscaled",
      args: [
        "--tun=userspace-networking",
        `--socks5-server=${process.env.TAILSCALED_SOCKS5_ADDR || "127.0.0.1:11055"}`,
        `--outbound-http-proxy-listen=${process.env.TAILSCALED_HTTP_ADDR || "127.0.0.1:11056"}`,
        `--socket=${path.join(tailscaleDir, "tailscaled.sock")}`,
        `--state=${path.join(tailscaleDir, "tailscaled.state")}`,
        `--statedir=${tailscaleDir}`,
      ],
      cwd: tailscaleDir,
      env: sidecarEnv,
      preStart: () => fs.mkdirSync(tailscaleDir, { recursive: true, mode: 0o700 }),
      restartBackoffMs: 5000,
    },
    {
      unit: "apk-download-ra1.service",
      optional: true,
      enabled: process.env.ENABLE_APK_SERVICE === "1" && fs.existsSync(apkScript),
      bin: process.execPath,
      args: [apkScript],
      cwd: COMPANY_DIR,
      env: sidecarEnv,
      restartBackoffMs: 3000,
    },
  ];
}

let shuttingDown = false;
const managed = new Map();

function signalGroup(proc, sig) {
  if (!proc?.pid) return;
  try { process.kill(-proc.pid, sig); } catch {}
  try { process.kill(proc.pid, sig); } catch {}
}

function startUnit(rec) {
  if (shuttingDown || rec.child) return;
  if (!rec.spec.enabled) {
    rec.desired = "disabled";
    writeUnitState(rec.spec.unit, { state: "disabled", optional: rec.spec.optional, pid: null, started: null });
    return;
  }
  clearTimeout(rec.restartTimer);
  rec.restartTimer = null;
  rec.desired = "active";
  writeUnitState(rec.spec.unit, { state: "starting", optional: rec.spec.optional, pid: null, started: null });
  try {
    rec.spec.preStart?.();
  } catch (err) {
    console.error(`[Supervisor] preStart failed for ${rec.spec.unit}: ${err.message}`);
    writeUnitState(rec.spec.unit, { state: "failed", optional: rec.spec.optional, pid: null, started: null });
    return;
  }
  const child = spawn(rec.spec.bin, rec.spec.args, {
    cwd: rec.spec.cwd,
    env: rec.spec.env,
    detached: true,
    stdio: "inherit",
  });
  rec.child = child;
  rec.started = procStarted(child.pid);
  rec.exitPromise = new Promise(resolve => {
    child.once("error", err => {
      console.error(`[Supervisor] Failed to spawn ${rec.spec.unit}: ${err.message}`);
      if (rec.child === child) rec.child = null;
      writeUnitState(rec.spec.unit, { state: "failed", optional: rec.spec.optional, pid: null, started: null });
      resolve();
    });
    child.once("exit", (code, signal) => {
      if (rec.child === child) rec.child = null;
      rec.started = null;
      console.log(`[Supervisor] ${rec.spec.unit} exited (code=${code}, signal=${signal})`);
      if (shuttingDown || rec.desired !== "active") {
        writeUnitState(rec.spec.unit, {
          state: rec.spec.enabled ? "inactive" : "disabled",
          optional: rec.spec.optional,
          pid: null,
          started: null,
        });
        resolve();
        return;
      }
      writeUnitState(rec.spec.unit, { state: "failed", optional: rec.spec.optional, pid: null, started: null, lastExit: code });
      rec.restartTimer = setTimeout(() => startUnit(rec), rec.spec.restartBackoffMs);
      resolve();
    });
  });
  writeUnitState(rec.spec.unit, {
    state: "active",
    optional: rec.spec.optional,
    pid: child.pid,
    started: rec.started,
  });
  console.log(`[Supervisor] Started ${rec.spec.unit} (pid=${child.pid})`);
}

async function stopUnit(rec, nextDesired = "inactive") {
  clearTimeout(rec.restartTimer);
  rec.restartTimer = null;
  rec.desired = nextDesired;
  const child = rec.child;
  if (!child) {
    writeUnitState(rec.spec.unit, {
      state: rec.spec.enabled ? "inactive" : "disabled",
      optional: rec.spec.optional,
      pid: null,
      started: null,
    });
    return;
  }
  signalGroup(child, "SIGTERM");
  const timedOut = await Promise.race([
    rec.exitPromise.then(() => false),
    new Promise(resolve => setTimeout(() => resolve(true), 8000)),
  ]);
  if (timedOut && rec.child === child) {
    signalGroup(child, "SIGKILL");
    await Promise.race([
      rec.exitPromise,
      new Promise(resolve => setTimeout(resolve, 2000)),
    ]);
  }
}

async function handleControl(req) {
  const { action, unit } = req ?? {};
  if (!UNIT_RE.test(String(unit || ""))) return { ok: false, status: 400, error: "invalid unit" };
  const rec = managed.get(unit);
  if (!rec) return { ok: false, status: 404, error: "unit not managed" };
  if (action === "status") {
    return { ok: true, status: 200, state: rec.child ? "active" : rec.spec.enabled ? "inactive" : "disabled", pid: rec.child?.pid ?? null };
  }
  if (!CONTROLLABLE.has(unit)) return { ok: false, status: 403, error: "protected unit" };
  if (!["start", "stop", "restart"].includes(action)) return { ok: false, status: 400, error: "unsupported action" };
  if (action === "stop") {
    await stopUnit(rec, "inactive");
    return { ok: true, status: 200 };
  }
  if (!rec.spec.enabled) return { ok: false, status: 409, error: "unit disabled in container config" };
  if (action === "restart") await stopUnit(rec, "inactive");
  startUnit(rec);
  return { ok: true, status: 200 };
}

function startControlServer() {
  try { fs.unlinkSync(SOCK_PATH); } catch {}
  const server = net.createServer(conn => {
    let buf = "";
    let handled = false;
    conn.setTimeout(5000, () => conn.destroy());
    conn.on("data", async chunk => {
      if (handled) return;
      buf += chunk.toString("utf8");
      if (buf.length > 16 * 1024) return conn.destroy();
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      handled = true;
      // Allow enough time for stopUnit's 8s SIGTERM + 2s SIGKILL grace window.
      conn.setTimeout(15_000, () => conn.destroy());
      let resp;
      try {
        resp = await handleControl(JSON.parse(buf.slice(0, nl)));
      } catch {
        resp = { ok: false, status: 400, error: "bad request" };
      }
      try { conn.end(JSON.stringify(resp) + "\n"); } catch {}
    });
  });
  server.listen(SOCK_PATH, () => {
    try { fs.chmodSync(SOCK_PATH, 0o600); } catch {}
    console.log(`[Supervisor] Control socket listening on ${SOCK_PATH}`);
  });
  return server;
}

fs.mkdirSync(COMPANY_DIR, { recursive: true });
fs.mkdirSync(SUPERVISOR_DIR, { recursive: true, mode: 0o700 });
const controlServer = startControlServer();
for (const spec of buildServices()) {
  const rec = { spec, child: null, started: null, exitPromise: Promise.resolve(), desired: "inactive", restartTimer: null };
  managed.set(spec.unit, rec);
  startUnit(rec);
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Supervisor] Received ${signal}, stopping managed services...`);
  try { controlServer.close(); } catch {}
  await Promise.all([...managed.values()].map(rec => stopUnit(rec, "inactive")));
  try { fs.unlinkSync(SOCK_PATH); } catch {}
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
