import { spawn, execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCompanyEnv, CompanyConfigStore, resolveCompanyPaths } from "./config/company-config.mjs";
import { UPGRADE_EXIT_CODE } from "./system/self-evolve.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODE_ROOT = path.resolve(__dirname, "..");
const SERVER_ENTRY = path.join(CODE_ROOT, "src", "server.mjs");

function getPaths() {
  return resolveCompanyPaths({ codeDir: CODE_ROOT });
}

function getRuntimeSettings() {
  let cfg = {}, env = process.env;
  try {
    const store = new CompanyConfigStore(getPaths());
    cfg = store.loadConfig();
    env = store.loadLocalEnv();
  } catch {}
  const port = Number(process.env.PORT !== undefined && process.env.PORT !== "" ? process.env.PORT : cfg.port ?? 4310);
  const authToken = String(process.env.AGENT_COMPANY_AUTH_TOKEN || env.AGENT_COMPANY_AUTH_TOKEN || "").trim();
  return { port, authToken };
}

async function waitForHealth(port, deadline, authToken, signal) {
  const headers = authToken ? { Authorization: `Bearer ${authToken}` } : {};
  while (!signal.aborted && Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/state`, { headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]) });
      if (res.ok) return true;
    } catch {}
    await new Promise(r => setTimeout(r, 350));
  }
  return false;
}

function waitForPort(server, timeoutMs) {
  return new Promise(resolve => {
    const finish = port => {
      clearTimeout(timer);
      server.off("message", onMessage);
      server.off("exit", onExit);
      resolve(port);
    };
    const onMessage = message => {
      if (message?.type === "listening" && Number.isInteger(message.port) && message.port > 0) finish(message.port);
    };
    const onExit = () => finish(null);
    const timer = setTimeout(onExit, timeoutMs).unref();
    server.on("message", onMessage);
    server.once("exit", onExit);
  });
}

function rollbackToLastGood(reason) {
  console.error(`[Watchdog] New build unhealthy (${reason})! Rolling back Code Repo to 'last-good'...`);
  try {
    // Platform code rollback must never mutate the company root or runtime DB.
    execSync("git reset --hard last-good", { cwd: CODE_ROOT, stdio: "inherit" });
  } catch (err) {
    console.error("[Watchdog] Rollback error:", err.message);
  }
}

let child = null;
let pendingUpgrade = false;
let shuttingDown = false;

async function startServer() {
  const env = buildCompanyEnv(getPaths());
  const { port, authToken } = getRuntimeSettings();
  const verifying = pendingUpgrade;
  const deadline = Date.now() + 8000;
  console.log(`[Watchdog] Starting server.mjs on port ${port}${verifying ? " (verifying RSI upgrade)" : ""}...`);

  const server = child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: CODE_ROOT,
    env: { ...env, PORT: String(port), AGENT_COMPANY_WATCHDOG: "1" },
    stdio: ["inherit", "inherit", "inherit", "ipc"],
  });
  const ready = waitForPort(server, 8000);
  const exited = new AbortController();
  let rollingBack = false;
  server.on("exit", code => {
    exited.abort();
    if (shuttingDown || rollingBack) return;
    if (code === UPGRADE_EXIT_CODE) {
      console.log("[Watchdog] Received RSI upgrade signal (exit 42). Restarting with health verification...");
      pendingUpgrade = true;
      setTimeout(startServer, 400);
    } else if (pendingUpgrade) {
      pendingUpgrade = false;
      rollbackToLastGood(`upgraded process exited early with code ${code}`);
      setTimeout(startServer, 800);
    } else {
      console.warn(`[Watchdog] Server exited unexpectedly (code=${code}). Restarting in 2s...`);
      setTimeout(startServer, 2000);
    }
  });

  const actualPort = await ready;
  const healthy = actualPort && await waitForHealth(actualPort, deadline, authToken, exited.signal);
  if (exited.signal.aborted || shuttingDown) return;
  if (!verifying) {
    if (healthy) console.log(`[Watchdog] Server passed health check on port ${actualPort}.`);
    return;
  }
  pendingUpgrade = false;
  if (!healthy) {
    rollingBack = true;
    server.kill("SIGTERM");
    rollbackToLastGood("health check /api/state timed out after 8s");
    setTimeout(startServer, 800);
  } else {
    console.log("[Watchdog] RSI upgraded server passed health check! Promoting HEAD to last-good.");
    try {
      execSync("git tag -f last-good HEAD", { cwd: CODE_ROOT, stdio: "ignore" });
    } catch {}
  }
}

process.on("SIGINT", () => {
  shuttingDown = true;
  try {
    child?.kill("SIGTERM");
  } catch {}
  process.exit(0);
});
process.on("SIGTERM", () => {
  shuttingDown = true;
  try {
    child?.kill("SIGTERM");
  } catch {}
  process.exit(0);
});

startServer();
