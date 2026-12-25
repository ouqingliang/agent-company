import { disposePiLogin } from "./services/pi-login.mjs";
import { disposeServiceProcesses } from "./services/service-registry.mjs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CompanyConfigStore, resolveCompanyPaths } from "./config/company-config.mjs";
import { CompanyDatabase } from "./storage/database.mjs";
import { CompanyStateStore } from "./storage/company-state.mjs";
import { RoleRegistry } from "./org/role-registry.mjs";
import { MemoryStore } from "./memory/memory-store.mjs";
import { CircuitBreaker } from "./execution/circuit-breaker.mjs";
import { refreshAntigravityModelsAsync } from "./execution/runtime-catalog.mjs";
import { createRoleMetricsService } from "./core/role-metrics.mjs";
import { writeWhiteboard } from "./core/meetings.mjs";
import { importChatHistory } from "./core/chat-activity.mjs";
import { CompanyOrchestrator } from "./core/orchestrator.mjs";
import { AutonomyScheduler } from "./autonomy/scheduler.mjs";
import { loadCompanyChecks, reloadCompanyChecks } from "./autonomy/prechecks.mjs";
import { serializeApiData } from "./api/http-helpers.mjs";
import { createRequestHandler } from "./api/router.mjs";
import { getHeadCommit } from "./system/self-evolve.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODE_ROOT = path.resolve(__dirname, "..");

export function createCompanyApp({
  codeDir = CODE_ROOT,
  companyDir = null,
  dbPath = null,
  startBackground = true,
  roleMetricsOptions,
  cleanupInterrupted = startBackground,
  upgradeGateFn,
  onUpgradeExit,
  upgradeExitDelayMs,
  isUnderWatchdog,
} = {}) {
  const paths = resolveCompanyPaths({ codeDir, companyDir });
  if (dbPath) paths.dbPath = dbPath;

  const configStore = new CompanyConfigStore(paths);
  const companyConfig = configStore.loadConfig();
  const db = new CompanyDatabase(paths.dbPath, { cleanupInterrupted });
  for (const { id } of db.interruptedMeetings || []) {
    const meeting = db.getMeeting(id);
    writeWhiteboard(meeting, db.listMeetingEntries(id), paths);
  }
  const stateStore = new CompanyStateStore(paths.companyDir);
  const registry = new RoleRegistry(paths.rolesDir, paths.companyDir);
  const memoryStore = new MemoryStore(paths.memoryDir, { companyDir: paths.companyDir, companyConfig });
  const circuitBreaker = new CircuitBreaker({ db });

  const checksReady = loadCompanyChecks(paths.checksDir).catch((err) => {
    console.warn("[Checks] Failed to load company check plugins:", err.message);
    return [];
  });
  registry.on("reloaded", () => {
    reloadCompanyChecks(paths.checksDir).catch(() => {});
  });

  const orchestrator = new CompanyOrchestrator({
    db,
    stateStore,
    registry,
    configStore,
    memoryStore,
    circuitBreaker,
    paths,
  });
  importChatHistory(orchestrator);
  if (cleanupInterrupted) {
    db.cleanupOrphanedRoleTasks(registry.list().map((r) => r.id));
  }
  const scheduler = new AutonomyScheduler({
    orchestrator,
    db,
    stateStore,
    registry,
    circuitBreaker,
    companyConfig,
    memoryStore,
  });

  const roleMetrics = createRoleMetricsService({
    companyName: companyConfig.name, coverage: companyConfig.orgMetrics, ...roleMetricsOptions, db, registry,
  });
  let metricsTimer, recoveryTimer = null;
  if (startBackground) {
    refreshAntigravityModelsAsync(companyConfig, configStore.loadLocalEnv()).catch(() => {});
    metricsTimer = setTimeout(() => {
      roleMetrics.getMetrics().catch((err) => console.warn("[OrgMetrics]", err.code || err.name));
    }, 3000);
    metricsTimer.unref?.();
    registry.startWatch();
    scheduler.start(15000);
    recoveryTimer = setTimeout(() => {
      orchestrator.recoverPendingCeoWakeups().catch((err) => {
        console.warn("[StartupRecovery] recoverPendingCeoWakeups failed:", err.message);
      });
    }, 1500);
    recoveryTimer.unref?.();
  }

  const sseClients = new Map();
  orchestrator.on("sse", (packet) => {
    const payload = `event: ${packet.type}\ndata: ${serializeApiData(packet.data)}\n\n`;
    for (const [res, roleId] of sseClients) {
      if (packet.recipient && roleId !== packet.recipient) continue;
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  });

  const bootCommit = getHeadCommit(paths.codeDir);
  const handler = createRequestHandler({
    paths,
    db,
    stateStore,
    registry,
    configStore,
    memoryStore,
    orchestrator,
    scheduler,
    roleMetrics,
    sseClients,
    bootCommit,
    ...(upgradeGateFn ? { upgradeGateFn } : {}),
    ...(onUpgradeExit ? { onUpgradeExit } : {}),
    ...(upgradeExitDelayMs !== undefined ? { upgradeExitDelayMs } : {}),
    ...(isUnderWatchdog ? { isUnderWatchdog } : {}),
  });

  const server = http.createServer(handler);
  server.on("listening", () => { paths.listenPort = server.address()?.port; });
  // Disable Node's default 5-minute request timeout so long agent runs / delegations never drop mid-flight
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.setTimeout(0);

  const close = () => {
    disposeServiceProcesses(paths);
    disposePiLogin(paths);
    clearTimeout(metricsTimer);
    if (recoveryTimer) {
      clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }
    orchestrator.dispose();
    scheduler.stop();
    registry.stopWatch();
    for (const res of sseClients.keys()) {
      try {
        res.end();
      } catch {}
    }
    sseClients.clear();
    server.close();
    const closeStores = () => {
      memoryStore.close();
      db.close();
    };
    const metricsPending = roleMetrics.pending();
    if (metricsPending || orchestrator.activeMeetingPromises.size) {
      return (async () => {
        if (metricsPending) await Promise.allSettled([metricsPending]);
        while (orchestrator.activeMeetingPromises.size) {
          await Promise.allSettled([...orchestrator.activeMeetingPromises.values()]);
        }
        closeStores();
      })();
    }
    closeStores();
  };

  return {
    server,
    paths,
    db,
    stateStore,
    registry,
    configStore,
    memoryStore,
    circuitBreaker,
    orchestrator,
    scheduler,
    companyConfig,
    checksReady,
    close,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createCompanyApp();
  await app.checksReady;
  const port = Number(process.env.PORT !== undefined && process.env.PORT !== "" ? process.env.PORT : app.companyConfig.port ?? 4310);
  const host = process.env.HOST || "127.0.0.1";
  app.server.listen(port, host, () => {
    const actualPort = app.server.address().port;
    process.send?.({ type: "listening", port: actualPort });
    console.log(`[Agent Company] Listening on http://${host}:${actualPort}`);
    console.log(`[Agent Company] Code Repo (OS):      ${app.paths.codeDir}`);
    console.log(`[Agent Company] Company Repo (HQ):   ${app.paths.companyDir}`);
    console.log(`[Agent Company] Watchdog RSI mode:   ${process.env.AGENT_COMPANY_WATCHDOG === "1" ? "ON" : "OFF"}`);
  });
}
