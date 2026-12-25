import path from "node:path";
import { getRuntimeCatalog, refreshAntigravityModelsAsync } from "../execution/runtime-catalog.mjs";
import { listAvailablePrechecks } from "../autonomy/prechecks.mjs";
import { runSelfUpgradeGate, UPGRADE_EXIT_CODE } from "../system/self-evolve.mjs";
import { getAllReposStatusCached } from "../system/git-sync.mjs";
import { visibleTask } from "../domain/task-view.mjs";
import {
  CEO_MSG_MAX_LEN,
  getCallerRoleId,
  isRequestAuthenticated,
  sendJson,
  slimBarrier,
  slimCeoInboxItem,
  slimDecision,
  slimEmployee,
  slimMessage,
  slimTask,
  slimTriggerLog,
  tryHandleAuthRoute,
  tryServeStaticAsset,
} from "./http-helpers.mjs";
import { handleEntityRoutes } from "./routes-entities.mjs";
import { handleMeetingRoutes } from "./routes-meetings.mjs";
import { handleCollabRoutes } from "./routes-collab.mjs";
import { handleOpsRoutes } from "./routes-ops.mjs";

const publicSharedModules = new Set([
  "/src/shared/markdown-links.mjs",
  "/src/shared/model-id.mjs",
  "/src/shared/usage-model.mjs",
]);

export function createRequestHandler({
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
  bootCommit = null,
  upgradeGateFn = runSelfUpgradeGate,
  onUpgradeExit = (code) => process.exit(code),
  upgradeExitDelayMs = 250,
  isUnderWatchdog = () => process.env.AGENT_COMPANY_WATCHDOG === "1",
}) {
  const uiRoot = path.join(paths.codeDir, "ui");
  const shortBootCommit = bootCommit ? String(bootCommit).trim().slice(0, 12) : "";
  let upgradeExitScheduled = false;

  const scheduleUpgradeExit = ({ force = false } = {}) => {
    if (upgradeExitScheduled) return;
    upgradeExitScheduled = true;
    setTimeout(() => {
      if (!force && orchestrator.getActiveWork().count > 0) {
        upgradeExitScheduled = false;
        orchestrator.waitForDrain().then(() => scheduleUpgradeExit({ force: false }));
        return;
      }
      onUpgradeExit(UPGRADE_EXIT_CODE);
    }, upgradeExitDelayMs);
  };

  const getConfiguredAuthToken = () =>
    String(process.env.AGENT_COMPANY_AUTH_TOKEN || configStore.loadLocalEnv().AGENT_COMPANY_AUTH_TOKEN || "").trim();

  return async function handleRequest(req, res) {
    res._acceptsGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = url.pathname;
    const rejectIfDraining = () => {
      if (!orchestrator.isDraining()) return false;
      sendJson(res, 503, {
        error: "系统正在优雅排空准备热升级（draining），暂不接受新任务，请升级完成后重试",
        draining: true,
        drainState: orchestrator.getDrainState(),
      });
      return true;
    };

    try {
      const shared = publicSharedModules.has(pathname);
      if (pathname.startsWith("/src/") && !shared) return sendJson(res, 404, { error: "Not found" });
      if (tryServeStaticAsset(req, res, pathname, paths, shared ? paths.codeDir : uiRoot)) return;
      if (await tryHandleAuthRoute(req, res, pathname, getConfiguredAuthToken)) return;

      if (/^\/api\//i.test(pathname)) {
        const masterToken = getConfiguredAuthToken();
        const bearer = String(req.headers.authorization || "").trim().match(/^Bearer\s+(.+)$/i)?.[1];
        req._authRole = orchestrator.workerTokens?.get(bearer);
        const privilegedWrite =
          (req.method === "PATCH" && /^\/api\/(?:roles\/[a-z0-9-]+\/)?sessions\/[a-z0-9-]+(?:\/model)?$/i.test(pathname)) ||
          (req.method === "DELETE" && (/^\/api\/roles(?:\/|$)/.test(pathname) || pathname === "/api/system/upgrade")) ||
          (req.method === "POST" && /^\/api\/(?:(?:roles|decisions)(?:\/|$)|(?:company\/autonomy|system\/upgrade|repos\/[^/]+\/sync)$)/.test(pathname));
        const anonymousBlocked = !masterToken && (bearer || (privilegedWrite && orchestrator.workerTokens?.size));
        if (!req._authRole && (anonymousBlocked || !isRequestAuthenticated(req, masterToken))) {
          return sendJson(res, 401, {
            error: "未认证：请先登录或提供 Authorization: Bearer Token",
            authRequired: true,
          });
        }
      }

      if (req.method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, {
          ok: true,
          underWatchdog: isUnderWatchdog(),
          draining: orchestrator.isDraining(),
          bootCommit: shortBootCommit,
          serverTime: new Date().toISOString(),
          version: "5.0.0",
        });
      }

      if (req.method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, bootCommit: shortBootCommit })}\n\n`);
        sseClients.set(res, getCallerRoleId(req, url));
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (req.method === "GET" && pathname === "/api/state") {
        const cfg = configStore.loadConfig();
        if (url.searchParams.get("view") === "lite") {
          const msgRows = db.listMessages("ceo", { limit: 21 });
          const ceoMessagesHasMore = msgRows.length > 20;
          const recentMsgs = ceoMessagesHasMore ? msgRows.slice(msgRows.length - 20) : msgRows;
          const ceoMessages = recentMsgs.map((m) => slimMessage(m, CEO_MSG_MAX_LEN));
          return sendJson(res, 200, {
            view: "lite",
            company: {
              name: cfg.name,
              autonomyEnabled: scheduler.enabled,
              dailyBriefingTime: cfg.dailyBriefingTime,
            },
            stats: orchestrator.getCombinedStats(),
            underWatchdog: isUnderWatchdog(),
            draining: orchestrator.isDraining(),
            bootCommit: shortBootCommit,
            decisions: stateStore.listDecisions({ status: "pending", limit: 10 }),
            ceoSessions: orchestrator.getRoleSessions("ceo"),
            ceoMessages,
            ceoMessagesHasMore,
            employees: orchestrator.getEmployeeSnapshots().map(slimEmployee),
          });
        }
        const env = configStore.loadLocalEnv();
        const caller = getCallerRoleId(req, url);
        return sendJson(res, 200, {
          company: { ...cfg, autonomyEnabled: scheduler.enabled },
          paths: { codeDir: paths.codeDir, companyDir: paths.companyDir },
          repos: getAllReposStatusCached(paths),
          decisions: stateStore.listDecisions({ limit: 20 }).map(slimDecision),
          employees: orchestrator.getEmployeeSnapshots(),
          ceoSessions: orchestrator.getRoleSessions("ceo"),
          ceoMessages: db.listMessages("ceo", 25).map((m) => slimMessage(m, CEO_MSG_MAX_LEN)),
          ceoInbox: db.listCeoInbox({ limit: 25 }).map(slimCeoInboxItem),
          tasks: db.listTasks(25).map(task => slimTask(visibleTask(task, caller, id => db.listRunsByTask(id)))),
          barriers: db.listBarriers(20).map(slimBarrier),
          triggerLogs: db.listTriggerLogs(25).map(slimTriggerLog),
          stats: orchestrator.getCombinedStats(),
          availablePrechecks: listAvailablePrechecks(),
          runtimeCatalog: getRuntimeCatalog(cfg, env, { probeLiveCli: false, backgroundRefresh: true }),
          underWatchdog: isUnderWatchdog(),
          draining: orchestrator.getDrainState(),
          bootCommit: shortBootCommit,
        });
      }

      if (req.method === "GET" && pathname === "/api/runtime-catalog") {
        const cfg = configStore.loadConfig();
        const env = configStore.loadLocalEnv();
        if (url.searchParams.get("refresh") === "1") {
          await refreshAntigravityModelsAsync(cfg, env);
        }
        return sendJson(
          res,
          200,
          getRuntimeCatalog(cfg, env, {
            probeLiveCli: false,
            backgroundRefresh: url.searchParams.get("refresh") !== "0",
          })
        );
      }

      const ctx = {
        req,
        res,
        url,
        pathname,
        paths,
        db,
        stateStore,
        registry,
        configStore,
        memoryStore,
        orchestrator,
        scheduler,
        roleMetrics,
        bootCommit,
        upgradeGateFn,
        isUnderWatchdog,
        scheduleUpgradeExit,
        rejectIfDraining,
      };
      if (await handleMeetingRoutes(ctx)) return;
      if (await handleEntityRoutes(ctx)) return;
      if (await handleCollabRoutes(ctx)) return;
      if (await handleOpsRoutes(ctx)) return;

      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 ? err.status : 500;
      return sendJson(res, status, { error: err?.message || String(err), violations: err?.violations });
    }
  };
}
