import { testConsole } from "./fixtures/console-client.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";

const execFileAsync = promisify(execFile);
import os from "node:os";
import path from "node:path";
import { createCompanyApp } from "../src/server.mjs";
import { CompanyConfigStore } from "../src/config/company-config.mjs";
import { checkOrgManagementPermission, getAuthorityForRole } from "../src/domain/types.mjs";
import { buildRoleSystemPrompt } from "../src/execution/prompt-builder.mjs";
import { runPrecheck, resetPrecheckState, loadCompanyChecks, listAvailablePrechecks } from "../src/autonomy/prechecks.mjs";
import { formatLocalDate, formatLocalTimeHHMM } from "../src/autonomy/scheduler.mjs";
import { getRuntimeDiagnostics, runWorker, WORKER_RETRY_DELAYS_MS } from "../src/execution/adapters/index.mjs";
import {
  resolveCodexBinary,
  checkCodexCli,
  resetCodexBinaryCache,
  runCodexWorker,
  CODEX_STALE_SESSION_RE,
} from "../src/execution/adapters/codex-adapter.mjs";
import {
  buildAntigravityArgs,
  runAntigravityWorker,
} from "../src/execution/adapters/antigravity-adapter.mjs";
import { runPiWorker } from "../src/execution/adapters/pi-adapter.mjs";
import { runGeminiCliWorker } from "../src/execution/adapters/gemini-cli-adapter.mjs";
import { formatOrgLine, parseFlags } from "../bin/co.mjs";
import { getRuntimeCatalog, parseAgyModelsOutput } from "../src/execution/runtime-catalog.mjs";
import { CompanyDatabase } from "../src/storage/database.mjs";
import { runSelfUpgradeGate } from "../src/system/self-evolve.mjs";
import { createRequire } from "node:module";
import { formatDrainingDetail, resolveConnectionState } from "../ui/js/connection-state.js";
import {
  buildRoleFormState,
  serializeRoleFormState,
  checkRoleCatalogCompatibility,
} from "../ui/js/role-form-model.js";

// Isolate unit tests from any inherited worker shell env unless a test explicitly sets one.
delete process.env.AGENT_COMPANY_AUTH_TOKEN;
delete process.env.AGENT_COMPANY_ROLE;
delete process.env.AGENT_COMPANY_DEPTH;
delete process.env.AGENT_COMPANY_TASK_ID;
delete process.env.AGENT_COMPANY_OBJECTIVE_ID;
delete process.env.AGENT_COMPANY_CALLER_ROLE;

const require = createRequire(import.meta.url);
const { DesktopAlertTracker } = require("../desktop/notifier.cjs");
const { loadDesktopConfig, saveDesktopConfig, normalizeRemoteUrl } = require("../desktop/desktop-config.cjs");
const { WatchdogServiceManager } = require("../desktop/service-manager.cjs");

function makeTempCompany(appOpts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hq-test-"));
  const companyDir = path.join(base, "agent-hq");
  fs.mkdirSync(companyDir, { recursive: true });
  fs.writeFileSync(
    path.join(companyDir, "company.json"),
    JSON.stringify({
      name: "Test Agent Company",
      defaultCwd: base,
      knownDirs: [{ alias: "tmp", path: base, desc: "Temp dir" }],
      port: 0,
      autonomyEnabled: true,
      dailyBriefingTime: "18:00",
      runtimeDefaults: {},
    }),
    "utf8"
  );

  const app = createCompanyApp({ companyDir, startBackground: false, ...appOpts });

  app.registry.saveRole({
    id: "ceo",
    name: "CEO",
    title: "Chief Executive",
    tier: 1,
    reportsTo: "owner",
    runtime: "mock",
    model: "mock-1",
    charter: "Lead company",
    sop: "Filter & confirm",
  });
  app.registry.saveRole({
    id: "ops-lead",
    name: "Ops Lead",
    title: "Engineering Lead",
    tier: 2,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
    charter: "Own ops",
    sop: "Drive objectives",
  });
  app.registry.saveRole({
    id: "doc-auditor",
    name: "Doc Auditor",
    title: "Specialist",
    tier: 3,
    reportsTo: "ops-lead",
    runtime: "mock",
    model: "mock-1",
    circuitBreaker: { maxConsecutiveErrors: 2, maxDelegationDepth: 2, cooldownSec: 5 },
    charter: "Audit docs",
    sop: "Report to CEO inbox",
  });

  return { base, companyDir, app };
}

test("1. Physical 2-Repo Separation & Git-tracked owner decisions", () => {
  const { base, companyDir, app } = makeTempCompany();
  try {
    assert.notEqual(app.paths.codeDir, app.paths.companyDir);
    assert.equal(app.paths.companyDir, companyDir);
    assert.equal(app.paths.rolesDir, path.join(companyDir, "roles"));
    assert.equal(app.paths.memoryDir, path.join(companyDir, "memory"));
    assert.equal(app.paths.checksDir, path.join(companyDir, "checks"));

    const stored = app.orchestrator.requestOwnerDecision({ title: "核对双仓隔离" });
    const decisions = JSON.parse(fs.readFileSync(path.join(companyDir, "decisions.json"), "utf8"));
    assert.deepEqual(decisions.map(d => d.id), [stored.id]);
    const decisionsFile = path.join(companyDir, "decisions.json");
    if (process.platform !== "win32") fs.chmodSync(decisionsFile, 0o640);
    const fd = fs.openSync(decisionsFile, "r");
    try {
      app.stateStore.createDecision({ title: "下一项" });
      assert.deepEqual(JSON.parse(fs.readFileSync(fd, "utf8")), decisions);
      assert.equal(fs.statSync(decisionsFile).mode, fs.fstatSync(fd).mode);
    } finally { fs.closeSync(fd); }
    // Dead per-role memory.md must NOT be created
    assert.equal(fs.existsSync(path.join(companyDir, "roles", "ceo", "memory.md")), false);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("2. Authority Matrix grants Tier 1 & Tier 2 git push + remote GPU, and CEO org autonomy", () => {
  const t1 = getAuthorityForRole({ id: "ceo", tier: 1 });
  const t2 = getAuthorityForRole({ id: "ops-lead", tier: 2 });
  const t3 = getAuthorityForRole({ id: "doc-auditor", tier: 3 });

  assert.equal(t1.canGitPush, true);
  assert.equal(t1.canOperateRemoteGpu, true);
  assert.equal(t1.canManageOrg, true);
  assert.equal(t2.canGitPush, true);
  assert.equal(t2.canOperateRemoteGpu, true);
  assert.equal(t2.canManageOrg, true);
  assert.equal(t3.canGitPush, false);
  assert.equal(t3.canOperateRemoteGpu, false);
  assert.equal(t3.canManageOrg, false);
});

test("4. CEO Pending Decisions Confirmation Gate: persisted to decisions.json -> Owner confirms -> CEO wakes & logs memory", async () => {
  const { base, companyDir, app } = makeTempCompany();
  try {
    const dec = app.orchestrator.requestOwnerDecision({
      title: "是否先验证最小路径再接扩展模块？",
      context: "窗口紧张，建议先跑通主链路再扩展。",
      options: ["A. 先打通主链路", "B. 同步推进"],
    });
    assert.equal(dec.status, "pending");
    assert.equal(app.stateStore.listDecisions({ status: "pending" }).length, 1);
    assert.ok(fs.existsSync(path.join(companyDir, "decisions.json")));

    const resolved = await app.orchestrator.resolveOwnerDecision(dec.id, {
      answer: "A. 先打通主链路",
      status: "confirmed",
      notifyCeo: true,
    });
    assert.equal(resolved.status, "confirmed");
    assert.equal(app.stateStore.listDecisions({ status: "pending" }).length, 0);
    assert.ok(app.db.listMessages("ceo").length >= 3);
    const todayJournal = app.memoryStore.listFiles().find((f) => f.group === "journal");
    assert.ok(app.memoryStore.readFile(todayJournal.relPath).includes("先打通主链路"));
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("5. Persistent Sessions (interactive reuse + superior reset) & Stateless Routine Checks (anti context-rot)", async () => {
  const { base, app } = makeTempCompany();
  try {
    const r1 = await app.orchestrator.executeRoleRun({ roleId: "ops-lead", prompt: "turn 1" });
    const r2 = await app.orchestrator.executeRoleRun({ roleId: "ops-lead", prompt: "turn 2" });
    assert.equal(r2.sessionId, r1.sessionId);
    assert.equal(app.db.getActiveSession("ops-lead").turn_count, 2);

    assert.throws(
      () => app.orchestrator.resetEmployeeSession("ops-lead", { resetBy: "doc-auditor" }),
      /无权为其重开新会话/
    );

    const r3 = await app.orchestrator.delegateTask({
      fromRole: "ceo",
      toRole: "ops-lead",
      title: "Fresh topic",
      description: "New topic",
      objectiveId: "goal-x",
      newSession: true,
    });
    assert.notEqual(r3.sessionId, r1.sessionId);
    assert.equal(app.db.getTask(r3.taskId).objective_id, null);

    // Routine autonomous checks default to stateless=true and must NOT create/pollute employee_sessions!
    await app.orchestrator.runAutonomousTask({
      roleId: "doc-auditor",
      triggerId: "t-stateless",
      triggerName: "例行巡检",
      reason: "test",
      prompt: "routine check",
      stateless: true,
    });
    assert.equal(app.db.getActiveSession("doc-auditor"), null, "Stateless routine run must not persist session");
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("6. Per-Role Serial Execution Queue (Actor Lock) prevents concurrent session races", async () => {
  const { base, app } = makeTempCompany();
  try {
    const order = [];
    const p1 = app.orchestrator.enqueueForRole("ops-lead", async () => {
      order.push("start-1");
      await new Promise((r) => setTimeout(r, 40));
      order.push("end-1");
      return 1;
    });
    const p2 = app.orchestrator.enqueueForRole("ops-lead", async () => {
      order.push("start-2");
      order.push("end-2");
      return 2;
    });
    const [v1, v2] = await Promise.all([p1, p2]);
    assert.deepEqual([v1, v2], [1, 2]);
    assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("7. Dynamic Company Check Plugins loaded from <companyDir>/checks/ keep OS code project-agnostic", async () => {
  const { base, companyDir, app } = makeTempCompany();
  try {
    const checksDir = path.join(companyDir, "checks");
    fs.mkdirSync(checksDir, { recursive: true });
    fs.writeFileSync(
      path.join(checksDir, "sample-check.mjs"),
      `export const name = "custom_company_signal";
       export function check(ctx) {
         return { shouldWake: Boolean(ctx.params?.fire), reason: "custom plugin fired" };
       }\n`,
      "utf8"
    );
    const loaded = await loadCompanyChecks(checksDir);
    assert.ok(loaded.includes("custom_company_signal"));
    assert.ok(listAvailablePrechecks().includes("custom_company_signal"));
    assert.equal(runPrecheck("custom_company_signal", { params: { fire: false } }).shouldWake, false);
    assert.equal(runPrecheck("custom_company_signal", { params: { fire: true } }).shouldWake, true);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("8. Multi-Directory Execution, Peer Collaboration (`co ask`), CEO Org Autonomy & Inbox Filtering", async () => {
  const { base, app } = makeTempCompany();
  const customDir = path.join(base, "project-beta");
  fs.mkdirSync(customDir, { recursive: true });
  try {
    const out = await app.orchestrator.delegateTask({
      fromRole: "ceo",
      toRole: "ops-lead",
      title: "Check beta",
      description: "Inspect custom dir",
      cwd: customDir,
    });
    assert.ok(out.text.includes(customDir));

    const peer = await app.orchestrator.askPeer({
      fromRole: "doc-auditor",
      toRole: "ops-lead",
      message: "核对配置",
    });
    assert.ok(peer.text.includes("Ops Lead"));

    await app.orchestrator.sendOwnerMessageToCeo("__CEO_CREATE_ROLE__");
    assert.ok(app.registry.get("status-tracker"));

    const beforeMsgs = app.db.listMessages("ceo").length;
    await app.orchestrator.runAutonomousTask({
      roleId: "doc-auditor",
      triggerId: "t1",
      triggerName: "日常巡检",
      reason: "小变更",
      prompt: "检查",
    });
    assert.equal(app.db.listMessages("ceo").length, beforeMsgs, "Routine run must not spam Owner chat");
    assert.equal(app.db.listCeoInbox({ status: "unread" }).length, 1);

    await app.orchestrator.runAutonomousTask({
      roleId: "doc-auditor",
      triggerId: "t2",
      triggerName: "验收巡检",
      reason: "P0",
      prompt: "__SIMULATE_URGENT__",
    });
    const msgs = app.db.listMessages("ceo");
    assert.equal(msgs[msgs.length - 1].kind, "alert");
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("9. Memory Distillation Precheck, Cycle Detection, Circuit Breaker & Startup Zombie Cleanup", async () => {
  const { base, app } = makeTempCompany();
  resetPrecheckState();
  try {
    app.memoryStore.appendJournal({ roleId: "ceo", text: "基线记录" });
    assert.equal(runPrecheck("journal_needs_distillation", { memoryStore: app.memoryStore }).shouldWake, false);
    app.memoryStore.appendJournal({ roleId: "ops-lead", text: "新增可复用经验" });
    assert.equal(runPrecheck("journal_needs_distillation", { memoryStore: app.memoryStore }).shouldWake, true);

    assert.throws(
      () => app.registry.saveRole({ ...app.registry.get("ops-lead"), reportsTo: "doc-auditor" }),
      /循环汇报链/
    );
    for (let i = 0; i < 2; i++) {
      await assert.rejects(() =>
        app.orchestrator.executeRoleRun({ roleId: "doc-auditor", prompt: "__SIMULATE_ERROR__" })
      );
    }
    await app.orchestrator.waitForDrain();
    assert.equal(app.orchestrator.getEmployeeState("doc-auditor").status, "tripped");
    app.orchestrator.resetCircuitBreaker("doc-auditor");
    assert.equal(app.orchestrator.getEmployeeState("doc-auditor").status, "idle");

    // Simulate zombie running row before restart
    app.db.createRun({
      id: "run-zombie",
      roleId: "ops-lead",
      triggerType: "manual",
      runtime: "mock",
      model: "mock-1",
      promptPreview: "hi",
    });
    app.db.createTask({ id: "task-zombie", title: "zombie", description: "d", createdBy: "ceo", assignedTo: "ops-lead" });
    app.db.updateTask("task-zombie", { status: "running" });
    const dbPath = app.paths.dbPath;
    const companyDir = app.paths.companyDir;
    app.close();

    // Non-background app instance (e.g., verify/inspection) must NOT clobber active 'running' rows
    const observerApp = createCompanyApp({ companyDir, dbPath, startBackground: false });
    try {
      assert.equal(observerApp.db.listRunsByRole("ops-lead", 5).find((r) => r.id === "run-zombie").status, "running");
      assert.equal(observerApp.db.getTask("task-zombie").status, "running");
    } finally {
      observerApp.close();
    }

    const reopened = new CompanyDatabase(dbPath);
    try {
      assert.equal(reopened.listRunsByRole("ops-lead", 5).find((r) => r.id === "run-zombie").status, "interrupted");
      assert.equal(reopened.getTask("task-zombie").status, "failed");
    } finally {
      reopened.close();
    }
  } finally {
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("10. HTTP API against isolated HQ: Decisions, Dynamic Checks, Tier 3 Guards", async () => {
  const { base: tmpBase, companyDir, app: realApp } = makeTempCompany();
  fs.mkdirSync(path.join(companyDir, "checks"), { recursive: true });
  fs.writeFileSync(
    path.join(companyDir, "checks", "sample-notes-check.mjs"),
    `export const name = "sample_dynamic_notes_check";\nexport function check() { return { shouldWake: false, reason: "ok", context: {}, estimatedTokensSaved: 1000 }; }\n`,
    "utf8"
  );
  await realApp.checksReady;
  await loadCompanyChecks(path.join(companyDir, "checks"));
  await new Promise((r) => realApp.server.listen(0, "127.0.0.1", r));
  const port = realApp.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal((await fetch(`${base}/`)).status, 200);
    const st = await (await fetch(`${base}/api/state`)).json();
    assert.equal(st.repos.code.exists, true);
    assert.equal(st.paths.companyDir, companyDir);
    assert.ok(st.availablePrechecks.includes("sample_dynamic_notes_check"), "company check plugin should load dynamically");

    const denyPush = await fetch(`${base}/api/repos/company/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestedBy: "doc-auditor", push: true }),
    });
    assert.equal(denyPush.status, 403);

    const denyUpgrade = await fetch(`${base}/api/system/upgrade`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestedBy: "doc-auditor", dryRun: true }),
    });
    assert.equal(denyUpgrade.status, 403);
  } finally {
    realApp.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("11. Role runTimeoutSec=0 (unlimited timeout) is preserved without 240s fallback", async () => {
  const { app, base } = makeTempCompany();
  try {
    const updated = app.registry.saveRole({
      ...app.registry.get("ceo"),
      circuitBreaker: {
        ...app.registry.get("ceo").circuitBreaker,
        runTimeoutSec: 0,
      },
    });
    assert.equal(updated.circuitBreaker.runTimeoutSec, 0);
    app.registry.loadAll();
    assert.equal(app.registry.get("ceo").circuitBreaker.runTimeoutSec, 0);
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("12. Async Delegation: instant queued response, background persistence, CEO inbox pushback, SSE, wakeCaller & co CLI", async () => {
  const { app, base } = makeTempCompany();
  const sseEvents = [];
  app.orchestrator.on("sse", (ev) => sseEvents.push(ev));
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const port = app.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const t0 = Date.now();
    const res = await fetch(`${baseUrl}/api/internal/delegate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fromRole: "ceo",
        toRole: "ops-lead",
        title: "异步长任务核验",
        description: "执行 __SIMULATE_SLOW_MS:220__ 检查",
        async: true,
      }),
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.async, true);
    assert.equal(body.toRole, "ops-lead");
    assert.equal(body.status, "queued");
    assert.ok(body.taskId);
    assert.ok(elapsed < 180, `Async delegate should return immediately, took ${elapsed}ms`);

    await app.orchestrator.waitForDrain();

    const taskDetail = await (await fetch(`${baseUrl}/api/tasks/${body.taskId}`)).json();
    assert.equal(taskDetail.task.status, "done");
    assert.ok(taskDetail.latestRun?.output_text?.includes("Ops Lead"));

    const inbox = app.db.listCeoInbox({ status: "unread" });
    assert.ok(inbox.some((i) => i.task_id === body.taskId && i.title.includes("异步派单完成")));
    assert.ok(sseEvents.some((e) => e.type === "task_completed" && e.data.taskId === body.taskId && e.data.status === "done"));
    assert.ok(sseEvents.some((e) => e.type === "ceo_inbox_updated" && e.data.task_id === body.taskId));

    // Verify `co delegate --async` and `co task <taskId>` CLI flow
    const coScript = path.join(app.paths.codeDir, "bin", "co.mjs");
    const cliEnv = {
      ...process.env,
      AGENT_COMPANY_URL: baseUrl,
      AGENT_COMPANY_CALLER_ROLE: "ceo",
    };
    const { stdout: cliOut } = await execFileAsync(
      process.execPath,
      [coScript, "delegate", "ops-lead", "CLI 异步核验", "--async"],
      {
        encoding: "utf8",
        env: cliEnv,
        timeout: 10000,
      }
    );
    const taskIdMatch = cliOut.match(/taskId=([a-z0-9-]+)/i);
    assert.ok(taskIdMatch, `Expected taskId in CLI output: ${cliOut}`);
    await app.orchestrator.waitForDrain();
    const { stdout: taskCliOut } = await execFileAsync(process.execPath, [coScript, "task", taskIdMatch[1]], {
      encoding: "utf8",
      env: cliEnv,
      timeout: 10000,
    });
    assert.ok(taskCliOut.includes("Status: done"));
    assert.ok(taskCliOut.includes("Ops Lead"));

    // Verify optional wakeCaller wakes CEO after async delegation completes
    const beforeCeoMsgs = app.db.listMessages("ceo").length;
    const wakeRes = await (
      await fetch(`${baseUrl}/api/internal/delegate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fromRole: "ceo",
          toRole: "ops-lead",
          title: "带唤醒回调的异步任务",
          description: "执行核验并唤醒 CEO",
          async: true,
          wakeCaller: true,
        }),
      })
    ).json();
    assert.equal(wakeRes.async, true);
    await app.orchestrator.waitForDrain();
    assert.equal(app.db.listMessages("ceo").length, beforeCeoMsgs);
    assert.equal(app.db.listCeoInbox().find(item => item.task_id === wakeRes.taskId)?.status, "processed");
    assert.ok(app.db.listRunsByRole("ceo").some(run => run.trigger_type === "async_delegate_callback"));

    // CEO delegation defaults to async+wake unless sync: true is explicitly requested
    const ceoDefaultAsync = await (
      await fetch(`${baseUrl}/api/internal/delegate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fromRole: "ceo",
          toRole: "ops-lead",
          title: "CEO 默认异步核验",
          description: "默认异步防阻塞测试",
        }),
      })
    ).json();
    assert.equal(ceoDefaultAsync.async, true);
    await app.orchestrator.waitForDrain();

    // Verify explicit sync: true remains available when requested
    const syncRes = await (
      await fetch(`${baseUrl}/api/internal/delegate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fromRole: "ceo",
          toRole: "ops-lead",
          title: "同步兼容核验",
          description: "同步派单测试",
          sync: true,
        }),
      })
    ).json();
    assert.equal(syncRes.async, undefined);
    assert.ok(syncRes.text.includes("Ops Lead"));
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("13. Graceful Drain Before Reload: waits for active tasks, blocks new work/triggers, supports idle & force reload", async () => {
  // 13a. Active work -> enters draining, rejects new spawns, pauses scheduler, exits 42 after completion
  {
    const exitCodes = [];
    let gateCalls = 0;
    const { app, base } = makeTempCompany({
      upgradeGateFn: () => { gateCalls++; return { ok: true, stage: "ready_to_reload" }; },
      onUpgradeExit: (code) => exitCodes.push(code),
      upgradeExitDelayMs: 15,
      isUnderWatchdog: () => true,
    });
    const sseEvents = [];
    app.orchestrator.on("sse", (ev) => sseEvents.push(ev));
    app.registry.saveRole({
      ...app.registry.get("doc-auditor"),
      triggers: [{ id: "t-always", name: "测试触发", enabled: true, precheck: "always_wake", prompt: "ping" }],
    });
    const client = testConsole(app);
    await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    try {
      const delegated = await (
        await client.fetch(`${baseUrl}/api/internal/delegate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fromRole: "ceo",
            toRole: "ops-lead",
            title: "排空前在途任务",
            description: "执行 __SIMULATE_SLOW_MS:260__",
            async: true,
          }),
        })
      ).json();
      assert.equal(delegated.ok, true);

      app.registry.saveRole({ id: "platform-lead", tier: 2, reportsTo: "ceo", runtime: "mock" });
      const upgrade = requestedBy => client.fetch(`${baseUrl}/api/system/upgrade`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestedBy }),
      });
      const blocked = await upgrade("platform-lead");
      assert.equal(blocked.status, 409);
      const conflict = await blocked.json();
      assert.equal(conflict.stage, "blocked_by_active_work");
      assert.deepEqual(conflict.otherActiveRoles, ["ops-lead"]);
      assert.ok(conflict.activeCount > 0 && conflict.activeTaskIds.includes(delegated.taskId));
      assert.deepEqual([gateCalls, app.orchestrator.isDraining(), exitCodes.length], [0, false, 0]);

      const upRes = await upgrade("ops-lead");
      assert.equal(upRes.status, 200);
      const upBody = await upRes.json();
      assert.equal(upBody.ok, true);
      assert.equal(upBody.stage, "draining");
      assert.equal(upBody.draining, true);
      assert.ok(upBody.activeCount >= 1);
      assert.equal(exitCodes.length, 0, "Must NOT exit while active task is running");
      assert.ok(sseEvents.some((e) => e.type === "system_draining" && e.data.draining === true));

      // New background delegations rejected with 503 during draining, while owner CEO chat is always allowed
      const rejDel = await client.fetch(`${baseUrl}/api/internal/delegate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fromRole: "ceo", toRole: "ops-lead", description: "should reject" }),
      });
      assert.equal(rejDel.status, 503);
      assert.equal((await rejDel.json()).draining, true);

      const ownerChat = await client.fetch(`${baseUrl}/api/ceo/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Can we chat during drain?" }),
      });
      assert.equal(ownerChat.status, 202);
      assert.equal((await ownerChat.json()).accepted, true);

      // Scheduler paused during draining
      const trigRes = await app.scheduler.evaluateTriggers({ ignoreCooldown: true });
      assert.deepEqual(trigRes, []);

      await app.orchestrator.waitForDrain();
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(exitCodes, [42], "Should exit with UPGRADE_EXIT_CODE (42) after drain & owner chat complete");
      assert.equal(app.db.getTask(delegated.taskId).status, "done");
      const ceoMsgs = app.db.listMessages("ceo");
      assert.ok(ceoMsgs.some((m) => m.sender === "owner" && m.content.includes("Can we chat during drain?")));
      assert.ok(ceoMsgs.some((m) => m.sender === "ceo" && m.kind === "chat"));
    } finally {
      app.close();
      try {
        fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  }

  // 13b. Idle -> exits 42 immediately
  {
    const exitCodes = [];
    const { app, base } = makeTempCompany({
      upgradeGateFn: () => ({ ok: true, stage: "ready_to_reload" }),
      onUpgradeExit: (code) => exitCodes.push(code),
      upgradeExitDelayMs: 10,
      isUnderWatchdog: () => true,
    });
    const client = testConsole(app);
    await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    try {
      const upBody = await (
        await client.fetch(`${baseUrl}/api/system/upgrade`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestedBy: "ceo" }),
        })
      ).json();
      assert.equal(upBody.stage, "ready_to_reload");
      assert.equal(upBody.activeCount, 0);
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(exitCodes, [42]);
    } finally {
      app.close();
      try {
        fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  }

  // 13c. force: true -> exits 42 immediately even with active task
  {
    const exitCodes = [];
    const { app, base } = makeTempCompany({
      upgradeGateFn: () => ({ ok: true, stage: "ready_to_reload" }),
      onUpgradeExit: (code) => exitCodes.push(code),
      upgradeExitDelayMs: 10,
      isUnderWatchdog: () => true,
    });
    const client = testConsole(app);
    await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    try {
      await client.fetch(`${baseUrl}/api/internal/delegate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fromRole: "ceo",
          toRole: "ops-lead",
          description: "执行 __SIMULATE_SLOW_MS:350__",
          async: true,
        }),
      });
      const upBody = await (
        await client.fetch(`${baseUrl}/api/system/upgrade`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestedBy: "ceo", force: true }),
        })
      ).json();
      assert.equal(upBody.forced, true);
      assert.equal(upBody.stage, "reloading");
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(exitCodes, [42], "force: true must exit immediately without waiting for active task");
      await app.orchestrator.waitForDrain();
    } finally {
      app.close();
      try {
        fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  }
});

test("14. /api/diagnostics includes antigravityCli check with graceful missing-binary fallback", async () => {
  const { app, base } = makeTempCompany();
  const piBin = path.join(base, "auth-fixture.mjs");
  const piDir = path.join(base, "pi");
  fs.mkdirSync(piDir);
  fs.copyFileSync(path.join(import.meta.dirname, "fixtures/pi-auth-cli.mjs"), piBin);
  fs.chmodSync(piBin, 0o700);
  fs.writeFileSync(path.join(app.paths.companyDir, ".env.local"), `PI_CODING_AGENT_DIR=${piDir}\n`);
  app.configStore.saveConfig({ runtimeDefaults: { piBin, codexBin: process.execPath, antigravityBin: process.execPath } });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const diag = await (await fetch(`${baseUrl}/api/diagnostics`)).json();
    assert.ok(diag.runtimes.antigravityCli, "diagnostics.runtimes must include antigravityCli");
    assert.equal(diag.runtimes.antigravityCli.runtime, "antigravity-cli");
    assert.ok(["ready", "not_ready"].includes(diag.runtimes.antigravityCli.status));
    assert.equal(typeof diag.runtimes.antigravityCli.installed, "boolean");
    assert.equal(diag.runtimes.piGoogleUltra.provider, "google-ai-ultra");
    assert.equal(diag.runtimes.piOpenAiChatGpt.provider, "openai");
    assert.equal(Object.hasOwn(diag.runtimes, "piGeminiOAuth"), false);

    const missing = await getRuntimeDiagnostics(
      { runtimeDefaults: { piBin, codexBin: process.execPath, antigravityBin: path.join(base, "nonexistent-agy-bin") } },
      { PI_CODING_AGENT_DIR: piDir }
    );
    assert.equal(missing.antigravityCli.runtime, "antigravity-cli");
    assert.equal(missing.antigravityCli.installed, false);
    assert.equal(missing.antigravityCli.status, "not_ready");
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("15. Daily Briefing writes lastBriefingDate only on success, retries same day after cooldown, and uses local timezone", async () => {
  const { app, base } = makeTempCompany();
  try {
    // Local timezone consistency check (00:30 local time matches local YYYY-MM-DD, not UTC previous day)
    const earlyLocal = new Date(2026, 10, 22, 0, 30, 0);
    assert.equal(formatLocalDate(earlyLocal), "2026-11-22");
    assert.equal(formatLocalTimeHHMM(earlyLocal), "00:30");

    app.db.addCeoInboxItem({ fromRole: "ops-lead", title: "巡检项", summary: "需要日报汇总" });

    let attempts = 0;
    const origRun = app.orchestrator.runCeoDailyBriefing.bind(app.orchestrator);
    app.orchestrator.runCeoDailyBriefing = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Simulated transient briefing failure");
      return origRun();
    };

    const t1 = new Date(2026, 10, 22, 18, 5, 0);
    const r1 = await app.scheduler.checkDailyBriefing({ now: t1, retryCooldownMs: 60_000 });
    assert.equal(r1.outcome, "failed");
    assert.equal(app.scheduler.lastBriefingDate, null, "Must NOT set lastBriefingDate when briefing fails");

    // Within cooldown -> skipped
    const t2 = new Date(2026, 10, 22, 18, 5, 30);
    const r2 = await app.scheduler.checkDailyBriefing({ now: t2, retryCooldownMs: 60_000 });
    assert.equal(r2.outcome, "retry_cooldown");
    assert.equal(attempts, 1);

    // After cooldown on same local day -> retries and succeeds
    const t3 = new Date(2026, 10, 22, 18, 7, 0);
    const r3 = await app.scheduler.checkDailyBriefing({ now: t3, retryCooldownMs: 60_000 });
    assert.equal(r3.outcome, "sent");
    assert.equal(attempts, 2);
    assert.equal(app.scheduler.lastBriefingDate, "2026-11-22");

    // Subsequent check same day -> already_sent
    const r4 = await app.scheduler.checkDailyBriefing({ now: new Date(2026, 10, 22, 18, 15, 0) });
    assert.equal(r4.outcome, "already_sent");
    assert.equal(attempts, 2);
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("17. T2 first execution error (status=error, before 3/3 circuit trip) immediately wakes CEO & enforces storm cooldown", async () => {
  const { app, base } = makeTempCompany();
  const sseEvents = [];
  app.orchestrator.on("sse", (ev) => sseEvents.push(ev));
  try {
    app.registry.saveRole({
      ...app.registry.get("ops-lead"),
      circuitBreaker: { maxConsecutiveErrors: 3, maxDelegationDepth: 2, cooldownSec: 5 },
    });

    const beforeMsgs = app.db.listMessages("ceo").length;
    await assert.rejects(() =>
      app.orchestrator.executeRoleRun({ roleId: "ops-lead", prompt: "__SIMULATE_ERROR__" })
    );
    await app.orchestrator.waitForDrain();

    const st = app.orchestrator.getEmployeeState("ops-lead");
    assert.equal(st.status, "error");
    assert.equal(st.consecutiveErrors, 1);

    const inbox = app.db.listCeoInbox({ limit: 10 });
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].from_role, "ops-lead");
    assert.equal(inbox[0].priority, "urgent");
    assert.equal(inbox[0].status, "processed", "T2 first error must immediately wake CEO triage & mark processed");
    assert.ok(inbox[0].title.includes("执行异常 (1/3)"));
    assert.ok(inbox[0].summary.includes("Simulated worker failure"));
    assert.ok(sseEvents.some((e) => e.type === "ceo_inbox_updated" && e.data.from_role === "ops-lead"));
    const ceoAlertsAfterFirst = app.db.listMessages("ceo").filter((m) => m.kind === "alert");
    assert.ok(app.db.listMessages("ceo").length > beforeMsgs, "T2 first failure must wake CEO");
    assert.equal(ceoAlertsAfterFirst.length, 1);

    // 2nd failure within escalation cooldown window must NOT double-wake CEO
    await assert.rejects(() =>
      app.orchestrator.executeRoleRun({ roleId: "ops-lead", prompt: "__SIMULATE_ERROR__" })
    );
    await app.orchestrator.waitForDrain();
    assert.equal(
      app.db.listMessages("ceo").filter((m) => m.kind === "alert").length,
      1,
      "Cooldown window must suppress duplicate CEO wake for repeated T2 errors"
    );
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("18. Drain allows owner decision resolve while guarding autonomous urgent triage; async wakeCaller preserves urgent summary", async () => {
  // 18a. Decision resolve allowed during drain + in-flight autonomous urgent task persists inbox without spawning CEO triage
  {
    const { app, base } = makeTempCompany();
    const client = testConsole(app);
    await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    try {
      const dec = app.orchestrator.requestOwnerDecision({
        title: "排空期间确认卡放行测试",
        context: "验证 draining 时老板确认仍放行，同时不触发自治紧急简报",
        options: ["同意", "暂缓"],
      });

      const autoPromise = app.orchestrator.runAutonomousTask({
        roleId: "doc-auditor",
        triggerId: "t-urgent-drain",
        triggerName: "紧急巡检排空测试",
        reason: "drain race verification",
        prompt: "执行 __SIMULATE_SLOW_MS:140__ __SIMULATE_URGENT__",
      });

      const drainState = app.orchestrator.beginDrain({ requestedBy: "platform-lead", reason: "test_drain" });
      assert.ok(drainState.activeCount >= 1);

      // Owner decision resolve MUST be allowed (202) during draining
      const res = await client.fetch(`${baseUrl}/api/decisions/${dec.id}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answer: "同意" }),
      });
      assert.equal(res.status, 202);
      const body = await res.json();
      assert.equal(body.accepted, true);

      await app.orchestrator.waitForDrain();
      await autoPromise;
      assert.equal(app.stateStore.listDecisions().find((d) => d.id === dec.id).status, "confirmed");

      // Urgent inbox item must be durably persisted before drain resolved, without spawning autonomous CEO urgent alert triage
      const inbox = app.db.listCeoInbox({ status: "unread" });
      assert.ok(inbox.some((i) => i.priority === "urgent" && i.title.includes("P0 核心回归阻断")));
      const alertMsgs = app.db.listMessages("ceo").filter((m) => m.kind === "alert" || String(m.content).includes("CEO 紧急简报"));
      assert.equal(alertMsgs.length, 0, "Must NOT spawn autonomous CEO urgent alert triage during draining");
    } finally {
      app.close();
      try {
        fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  }

  // 18b. Async delegation with wakeCaller + escalate_urgent preserves urgent title/summary in CEO callback
  {
    const { app, base } = makeTempCompany();
    try {
      const out = await app.orchestrator.delegateTask({
        fromRole: "ceo",
        toRole: "ops-lead",
        title: "异步紧急回推测试",
        description: "执行 __SIMULATE_URGENT__",
        async: true,
        wakeCaller: true,
      });
      assert.equal(out.async, true);
      await app.orchestrator.waitForDrain();

      const tasks = app.db.listTasks(20);
      const reviewTask = tasks.find((t) => t.parent_id === out.taskId && t.assigned_to === "ceo");
      assert.ok(reviewTask, "CEO callback review task should be created");
      assert.ok(
        reviewTask.description.includes("P0 核心回归阻断") &&
          reviewTask.description.includes("主干端到端校验失败，需立即排查"),
        `Expected urgent title & summary preserved in review task, got: ${reviewTask.description}`
      );
    } finally {
      app.close();
      try {
        fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  }
});

test("19. Self-upgrade gate preserves last-good in dryRun & pre-committed HEAD; /api/tasks sanitizes invalid limit", async () => {
  const git = (args, cwd) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
  const makeMiniRepo = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-evolve-repo-"));
    git(["init"], dir);
    git(["config", "user.email", "test@example.com"], dir);
    git(["config", "user.name", "Test Bot"], dir);
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "mini-evolve-test",
        scripts: {
          test: 'node -e "process.exit(0)"',
          verify: 'node -e "process.exit(0)"',
        },
      }),
      "utf8"
    );
    fs.writeFileSync(path.join(dir, "app.txt"), "v1\n", "utf8");
    git(["add", "-A"], dir);
    git(["commit", "-m", "v1"], dir);
    return dir;
  };

  // 19a-c. Existing last-good at C1 with pre-committed HEAD at C2
  const repoDir = makeMiniRepo();
  try {
    const c1 = git(["rev-parse", "HEAD"], repoDir);
    git(["tag", "-f", "last-good", "HEAD"], repoDir);
    fs.writeFileSync(path.join(repoDir, "app.txt"), "v2\n", "utf8");
    git(["add", "-A"], repoDir);
    git(["commit", "-m", "v2"], repoDir);
    const c2 = git(["rev-parse", "HEAD"], repoDir);
    assert.notEqual(c1, c2);

    // 19a. dryRun must NOT mutate last-good or commit dirty files
    fs.writeFileSync(path.join(repoDir, "dirty.txt"), "temp\n", "utf8");
    const dryRes = runSelfUpgradeGate({ rootDir: repoDir, requestedBy: "platform-lead", dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.hadChanges, true);
    assert.equal(dryRes.rollbackCommit, c1);
    assert.equal(git(["rev-parse", "last-good"], repoDir), c1, "dryRun must not overwrite last-good");
    assert.equal(git(["rev-parse", "HEAD"], repoDir), c2, "dryRun must not commit");
    fs.rmSync(path.join(repoDir, "dirty.txt"));

    // 19b. non-dryRun on clean pre-committed HEAD ahead of last-good must preserve last-good=C1
    const preCommittedRes = runSelfUpgradeGate({ rootDir: repoDir, requestedBy: "ceo", dryRun: false });
    assert.equal(preCommittedRes.ok, true);
    assert.equal(preCommittedRes.hadChanges, false);
    assert.equal(preCommittedRes.newCommit, c2);
    assert.equal(preCommittedRes.rollbackCommit, c1);
    assert.equal(git(["rev-parse", "last-good"], repoDir), c1, "must preserve verified last-good when HEAD is pre-committed");

    // 19c. non-dryRun with explicit bootCommit=C2 & dirty changes anchors last-good to bootCommit and commits C3
    fs.writeFileSync(path.join(repoDir, "app.txt"), "v3\n", "utf8");
    const bootRes = runSelfUpgradeGate({
      rootDir: repoDir,
      requestedBy: "ceo",
      commitMessage: "v3",
      dryRun: false,
      bootCommit: c2,
    });
    assert.equal(bootRes.ok, true);
    assert.equal(bootRes.hadChanges, true);
    assert.equal(bootRes.rollbackCommit, c2);
    assert.notEqual(bootRes.newCommit, c2);
    assert.equal(git(["rev-parse", "last-good"], repoDir), c2);
    assert.equal(git(["rev-parse", "HEAD"], repoDir), bootRes.newCommit);
  } finally {
    try {
      fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }

  // 19d. Fresh repo without last-good tag
  const freshDir = makeMiniRepo();
  try {
    const c1 = git(["rev-parse", "HEAD"], freshDir);
    const dryFresh = runSelfUpgradeGate({ rootDir: freshDir, dryRun: true });
    assert.equal(dryFresh.ok, true);
    assert.throws(() => git(["rev-parse", "--verify", "refs/tags/last-good^{commit}"], freshDir), "dryRun must not create last-good");

    fs.writeFileSync(path.join(freshDir, "app.txt"), "v2\n", "utf8");
    const realFresh = runSelfUpgradeGate({ rootDir: freshDir, commitMessage: "v2", dryRun: false });
    assert.equal(realFresh.ok, true);
    assert.equal(realFresh.rollbackCommit, c1);
    assert.equal(git(["rev-parse", "last-good"], freshDir), c1);
    assert.notEqual(realFresh.newCommit, c1);
  } finally {
    try {
      fs.rmSync(freshDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }

  // 19e. GET /api/tasks?limit=abc falls back cleanly to default limit instead of SQL LIMIT NaN
  const { app, base } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    app.db.createTask({
      id: "task-limit-check",
      title: "limit sanity task",
      description: "verify NaN limit fallback",
      createdBy: "ceo",
      assignedTo: "ops-lead",
      depth: 1,
    });
    const res = await fetch(`${baseUrl}/api/tasks?limit=not-a-number`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.tasks));
    assert.ok(body.tasks.some((t) => t.id === "task-limit-check"));

    const fracRes = await fetch(`${baseUrl}/api/tasks?limit=0.5`);
    assert.equal(fracRes.status, 200);
    const fracBody = await fracRes.json();
    assert.ok(fracBody.tasks.some((t) => t.id === "task-limit-check"), "fractional limit < 1 must not become LIMIT 0");
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("20. Async delegation execution failure marks CEO inbox processed on wakeCaller; UI connection state preserves drain banner across SSE hello", async () => {
  // 20a. Mid-run failure in async delegation with wakeCaller=true marks _runRoleSerial's failure inbox item processed
  const { app, base } = makeTempCompany();
  const sseEvents = [];
  app.orchestrator.on("sse", (ev) => sseEvents.push(ev));
  try {
    const out = await app.orchestrator.delegateTask({
      fromRole: "ceo",
      toRole: "ops-lead",
      title: "异步执行中途失败回推测试",
      description: "执行 __SIMULATE_ERROR__",
      async: true,
      wakeCaller: true,
    });
    assert.equal(out.async, true);
    await app.orchestrator.waitForDrain();

    const completedEv = sseEvents.find((e) => e.type === "task_completed" && e.data?.taskId === out.taskId);
    assert.ok(completedEv, "task_completed SSE event must fire on failure");
    assert.equal(completedEv.data.status, "failed");
    assert.ok(completedEv.data.inboxItemId, "task_completed must include failure inboxItemId from _runRoleSerial");

    const unreadInbox = app.db.listCeoInbox({ status: "unread" });
    assert.equal(
      unreadInbox.filter((i) => i.task_id === out.taskId).length,
      0,
      "CEO wakeCaller review must mark the execution failure inbox item processed"
    );
    const allInbox = app.db.listCeoInbox({ limit: 20 });
    const processedItem = allInbox.find((i) => i.id === completedEv.data.inboxItemId);
    assert.ok(processedItem);
    assert.equal(processedItem.status, "processed");
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }

  // 20b. UI connection state preserves draining banner when SSE hello or desktop status reports online
  const draining = { draining: true, activeCount: 2 };
  const duringDrain = resolveConnectionState({
    requestedState: "online",
    requestedDetail: "实时事件流正常",
    draining,
  });
  assert.equal(duringDrain.state, "reconnecting");
  assert.equal(duringDrain.suppressedOnline, true);
  assert.equal(duringDrain.detail, formatDrainingDetail(draining));
  assert.ok(duringDrain.detail.includes("2 个任务"));
  assert.ok(duringDrain.detail.includes("可正常对话"));

  const afterRestart = resolveConnectionState({
    requestedState: "online",
    requestedDetail: "实时事件流正常",
    draining: { draining: false, activeCount: 0 },
  });
  assert.equal(afterRestart.state, "online");
  assert.equal(afterRestart.suppressedOnline, false);
  assert.equal(afterRestart.detail, "实时事件流正常");
});

test("21. Priority Queue (Owner jumps ahead of background) & /api/roles/:id/abort unlocks stuck CEO without tripping breaker", async () => {
  const { app, base } = makeTempCompany();
  const client = testConsole(app);
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    // 21a. Priority queue ordering
    const order = [];
    const holder = app.orchestrator.enqueueForRole("ceo", async () => {
      order.push("first");
      await new Promise((r) => setTimeout(r, 60));
    });
    const bg = app.orchestrator.enqueueForRole("ceo", async () => {
      order.push("bg");
    }, { priority: 0 });
    const owner = app.orchestrator.enqueueForRole("ceo", async () => {
      order.push("owner");
    }, { priority: 10 });
    await Promise.all([holder, bg, owner]);
    assert.deepEqual(order, ["first", "owner", "bg"]);

    // 21b. Abort a stuck slow CEO run so queued Owner message runs immediately without tripping breaker
    const slowPromise = app.orchestrator.sendOwnerMessageToCeo("__SIMULATE_SLOW_MS:3000__ __NO_LIVE_CHANNEL__").catch((e) => e);
    await new Promise((r) => setTimeout(r, 80));
    const followUpPromise = app.orchestrator.sendOwnerMessageToCeo("紧急新问题：立即回复我");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(app.orchestrator.getEmployeeState("ceo").queuedCount, 1);

    const abortRes = await (
      await client.fetch(`${baseUrl}/api/roles/ceo/abort`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestedBy: "owner", reason: "老板切新话题" }),
      })
    ).json();
    assert.equal(abortRes.aborted, true);

    const slowResult = await slowPromise;
    assert.equal(slowResult?.code, "ABORTED");
    const followUp = await followUpPromise;
    assert.ok(followUp.reply?.content);
    assert.equal(app.orchestrator.getEmployeeState("ceo").status, "idle");
    assert.equal(app.orchestrator.getEmployeeState("ceo").consecutiveErrors, 0);
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("22. Startup cleanup marks orphaned queued tasks failed & getActiveWork deduplicates nested task executions", async () => {
  // 22a. Startup cleanup must clean up both 'running' and stranded in-memory 'queued' tasks, while observer mode preserves them
  const { app, base } = makeTempCompany();
  const dbPath = app.paths.dbPath;
  try {
    app.db.createTask({
      id: "task-zombie-queued",
      title: "Orphaned queued task before restart",
      description: "never started before crash",
      createdBy: "owner",
      assignedTo: "ceo",
    });
    assert.equal(app.db.getTask("task-zombie-queued").status, "queued");
    const companyDir = app.paths.companyDir;
    app.close();

    const observerApp = createCompanyApp({ companyDir, dbPath, startBackground: false });
    try {
      assert.equal(observerApp.db.getTask("task-zombie-queued").status, "queued");
    } finally {
      observerApp.close();
    }

    const reopened = new CompanyDatabase(dbPath);
    try {
      const cleaned = reopened.getTask("task-zombie-queued");
      assert.equal(cleaned.status, "failed");
      assert.ok(cleaned.result_summary.includes("因服务重启中断"));
    } finally {
      reopened.close();
    }
  } finally {
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }

  // 22b. Nested autonomous/async wrapper + executeRoleRun with the same taskId must count as 1 active task, not 2
  const { app: app2, base: base2 } = makeTempCompany();
  try {
    const autoPromise = app2.orchestrator.runAutonomousTask({
      roleId: "doc-auditor",
      triggerId: "t-dedup",
      triggerName: "活跃任务去重检查",
      reason: "verify activeCount dedup",
      prompt: "执行 __SIMULATE_SLOW_MS:200__",
    });
    await new Promise((r) => setTimeout(r, 40));
    const drainState = app2.orchestrator.getDrainState();
    assert.equal(drainState.activeTaskIds.length, 1);
    assert.equal(drainState.activeRoles.length, 1);
    assert.equal(drainState.activeCount, 1, `Expected activeCount=1 for single autonomous task, got ${drainState.activeCount}`);
    await autoPromise;
    assert.equal(app2.orchestrator.getDrainState().activeCount, 0);
  } finally {
    app2.close();
    try {
      fs.rmSync(base2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("23. Multi-department Barrier: fan-out batch waits for all tasks, aggregates structured results, wakes CEO once, pushes Owner report & supports co CLI", async () => {
  const { app, base } = makeTempCompany();
  const sseEvents = [];
  app.orchestrator.on("sse", (ev) => sseEvents.push(ev));
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    // 23a. Atomic delegate-batch API: fast task + slow task -> must wait for BOTH before waking CEO once
    const beforeMsgs = app.db.listMessages("ceo").length;
    const t0 = Date.now();
    const res = await fetch(`${baseUrl}/api/internal/delegate-batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fromRole: "ceo",
        title: "跨部门联调验收批次",
        objectiveId: "goal-barrier-1",
        tasks: [
          { toRole: "ops-lead", title: "快速环境巡检", description: "执行快速检查" },
          { toRole: "doc-auditor", title: "慢速文档核验", description: "执行 __SIMULATE_SLOW_MS:220__ 文档审查" },
        ],
      }),
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    const batch = await res.json();
    assert.equal(batch.ok, true);
    assert.equal(batch.async, true);
    assert.ok(batch.barrierId);
    assert.equal(batch.tasks.length, 2);
    assert.ok(elapsed < 180, `delegate-batch must return immediately, took ${elapsed}ms`);

    // Mid-flight check after fast task completes (~100ms) but before slow task (~260ms): must NOT have triggered yet
    await new Promise((r) => setTimeout(r, 110));
    const midDetail = await (await fetch(`${baseUrl}/api/barriers/${batch.barrierId}`)).json();
    assert.equal(midDetail.barrier.status, "waiting", "Barrier must remain waiting while sibling task is still running");
    assert.equal(
      sseEvents.filter((e) => e.type === "barrier_triggered" && e.data?.barrierId === batch.barrierId).length,
      0
    );

    await app.orchestrator.waitForDrain();

    const finalDetail = await (await fetch(`${baseUrl}/api/barriers/${batch.barrierId}`)).json();
    assert.equal(finalDetail.barrier.status, "completed");
    assert.equal(finalDetail.barrier.trigger_reason, "all_done");
    assert.equal(finalDetail.barrier.counts.done, 2);
    assert.equal(finalDetail.barrier.counts.failed, 0);
    assert.equal(finalDetail.barrier.results.length, 2);
    assert.ok(finalDetail.barrier.results.every((r) => r.ok && r.status === "done" && r.summary.length > 0));
    assert.ok(finalDetail.barrier.owner_message_id, "Completed CEO barrier must link owner_message_id");

    // Exactly ONE barrier_triggered SSE event and ONE proactive Owner report message
    const triggeredEvs = sseEvents.filter((e) => e.type === "barrier_triggered" && e.data?.barrierId === batch.barrierId);
    assert.equal(triggeredEvs.length, 1);
    assert.equal(triggeredEvs[0].data.triggerReason, "all_done");

    const ceoMsgs = app.db.listMessages("ceo");
    assert.equal(ceoMsgs.length, beforeMsgs + 1, "CEO must push exactly one aggregated report to Owner chat");
    const reportMsg = ceoMsgs[ceoMsgs.length - 1];
    assert.equal(reportMsg.id, finalDetail.barrier.owner_message_id);
    assert.equal(reportMsg.kind, "report");
    assert.ok(reportMsg.content.includes("跨部门联调验收批次"));
    assert.ok(reportMsg.content.includes("CEO 多部门批次汇总"));

    // All child tasks' CEO inbox items must be marked processed after CEO aggregation
    const unreadForBatch = app.db
      .listCeoInbox({ status: "unread" })
      .filter((i) => batch.tasks.some((t) => t.taskId === i.task_id));
    assert.equal(unreadForBatch.length, 0, "Barrier child inbox items must be marked processed");

    // 23b. Verify `co batch` & `co barrier` CLI flow + incremental `co barrier create` / `co delegate --barrier` / `co barrier seal`
    const coScript = path.join(app.paths.codeDir, "bin", "co.mjs");
    const cliEnv = {
      ...process.env,
      AGENT_COMPANY_URL: baseUrl,
      AGENT_COMPANY_CALLER_ROLE: "ceo",
    };
    const batchFile = path.join(base, "batch-tasks.json");
    fs.writeFileSync(
      batchFile,
      JSON.stringify([
        { to: "ops-lead", title: "CLI 子任务 A", task: "核查节点状态" },
        { to: "doc-auditor", title: "CLI 子任务 B", task: "核查知识索引" },
      ]),
      "utf8"
    );
    const { stdout: batchCliOut } = await execFileAsync(
      process.execPath,
      [coScript, "batch", "--file", batchFile, "--title", "CLI 并行验收"],
      { encoding: "utf8", env: cliEnv, timeout: 10000 }
    );
    const barMatch = batchCliOut.match(/barrierId=([a-z0-9-]+)/i);
    assert.ok(barMatch, `Expected barrierId in co batch output: ${batchCliOut}`);
    assert.match(batchCliOut, /立即结束当前回合释放会话以接收回调/);
    await app.orchestrator.waitForDrain();

    const { stdout: barDetailOut } = await execFileAsync(process.execPath, [coScript, "barrier", barMatch[1]], {
      encoding: "utf8",
      env: cliEnv,
      timeout: 10000,
    });
    assert.ok(barDetailOut.includes("Status: completed"));
    assert.ok(barDetailOut.includes("TriggerReason: all_done"));

    // Incremental barrier: create (unsealed) -> delegate --barrier x2 -> seal
    const { stdout: createOut } = await execFileAsync(
      process.execPath,
      [coScript, "barrier", "create", "动态封口批次"],
      { encoding: "utf8", env: cliEnv, timeout: 10000 }
    );
    const incId = createOut.match(/barrierId=([a-z0-9-]+)/i)?.[1];
    assert.ok(incId);
    await execFileAsync(
      process.execPath,
      [coScript, "delegate", "ops-lead", "增量任务1", "--barrier", incId],
      { encoding: "utf8", env: cliEnv, timeout: 10000 }
    );
    await app.orchestrator.waitForDrain();
    // Still collecting because not sealed yet
    assert.equal(app.db.getBarrier(incId).status, "collecting");

    const { stdout: sealOut } = await execFileAsync(process.execPath, [coScript, "barrier", "seal", incId], {
      encoding: "utf8",
      env: cliEnv,
      timeout: 10000,
    });
    assert.ok(sealOut.includes("triggered=true"));
    await app.orchestrator.waitForDrain();
    assert.equal(app.db.getBarrier(incId).status, "completed");
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("24. Barrier early-fail (any_failed) wakes CEO once without double-trigger, supports all_settled mode & startup cleanup", async () => {
  const { app, base } = makeTempCompany();
  const sseEvents = [];
  app.orchestrator.on("sse", (ev) => sseEvents.push(ev));
  try {
    // 24a. all_or_any_fail: fast failure triggers immediately while slow sibling is still running; sibling finishing later must NOT double-trigger
    const beforeMsgs = app.db.listMessages("ceo").length;
    const out = await app.orchestrator.delegateBatch({
      fromRole: "ceo",
      title: "早停失败聚合测试",
      triggerMode: "all_or_any_fail",
      tasks: [
        { toRole: "ops-lead", title: "必然失败子任务", description: "执行 __SIMULATE_ERROR__" },
        { toRole: "doc-auditor", title: "慢速正常子任务", description: "执行 __SIMULATE_SLOW_MS:260__" },
      ],
    });
    await app.orchestrator.waitForDrain();

    const bar = app.db.getBarrier(out.barrierId);
    assert.equal(bar.status, "completed");
    assert.equal(bar.trigger_reason, "any_failed");
    assert.equal(
      sseEvents.filter((e) => e.type === "barrier_triggered" && e.data?.barrierId === out.barrierId).length,
      1,
      "Barrier must fire exactly once even after slow sibling later settles"
    );
    const ceoMsgs = app.db.listMessages("ceo");
    assert.equal(ceoMsgs.length, beforeMsgs + 1, "CEO must push exactly one failure summary report");
    assert.equal(ceoMsgs[ceoMsgs.length - 1].kind, "report");
    assert.ok(ceoMsgs[ceoMsgs.length - 1].content.includes("⚠️"));
    assert.ok(ceoMsgs[ceoMsgs.length - 1].content.includes("CEO 批次异常汇总"));

    // Slow sibling must still complete cleanly in DB and keep its late result visible in CEO inbox
    const slowTask = app.db.getTask(out.tasks[1].taskId);
    assert.equal(slowTask.status, "done");

    // 24b. all_settled mode waits for BOTH failing and slow tasks before waking CEO once
    const settled = await app.orchestrator.delegateBatch({
      fromRole: "ceo",
      title: "全量结束模式测试",
      triggerMode: "all_settled",
      tasks: [
        { toRole: "ops-lead", title: "快速失败任务", description: "执行 __SIMULATE_ERROR__" },
        { toRole: "doc-auditor", title: "慢速成功任务", description: "执行 __SIMULATE_SLOW_MS:200__" },
      ],
    });
    await app.orchestrator.waitForDrain();
    const settledBar = app.db.getBarrier(settled.barrierId);
    assert.equal(settledBar.status, "completed");
    assert.equal(settledBar.trigger_reason, "settled_with_failures");
    assert.equal(settledBar.results.filter((r) => r.status === "done").length, 1);
    assert.equal(settledBar.results.filter((r) => r.status === "failed").length, 1);

    // 24c. Startup cleanup marks orphaned waiting barriers failed on real boot, while observer mode preserves them
    const orphan = app.db.createBarrier({
      id: "bar-orphan-restart",
      title: "重启遗留屏障",
      callerRole: "ceo",
      expectedCount: 2,
      sealed: true,
    });
    assert.equal(orphan.status, "waiting");
    const dbPath = app.paths.dbPath;
    const companyDir = app.paths.companyDir;
    app.close();

    const observer = createCompanyApp({ companyDir, dbPath, startBackground: false });
    try {
      assert.equal(observer.db.getBarrier("bar-orphan-restart").status, "waiting");
    } finally {
      observer.close();
    }

    const reopened = new CompanyDatabase(dbPath);
    try {
      const cleaned = reopened.getBarrier("bar-orphan-restart");
      assert.equal(cleaned.status, "failed");
      assert.equal(cleaned.trigger_reason, "server_restart");
    } finally {
      reopened.close();
    }
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("25. DesktopAlertTracker emits native desktop notifications for proactive CEO report messages with dedup & reconnect resync", () => {
  const tracker = new DesktopAlertTracker();

  // Initial seed must NOT spam historical report messages
  const initialAlerts = tracker.seedFromState({
    decisions: [],
    ceoInbox: [],
    employees: [],
    ceoMessages: [{ id: 1, kind: "report", content: "📬 **CEO 批次主动汇报 · 历史任务**\n历史结论" }],
  });
  assert.deepEqual(initialAlerts, []);

  // New live normal report message triggers ceo_report notification
  const n1 = tracker.handleCeoMessage({
    id: 2,
    kind: "report",
    content: "📬 **CEO 批次主动汇报 · 联调验收**（全部完成）\n\n两部门均已验收通过。",
  });
  assert.ok(n1);
  assert.equal(n1.category, "ceo_report");
  assert.equal(n1.id, 2);
  assert.ok(n1.title.includes("CEO 主动汇报"));
  assert.deepEqual(n1.navigate, { roleId: "ceo", tab: "chat" });

  // Duplicate message id is deduped
  assert.equal(tracker.handleCeoMessage({ id: 2, kind: "report", content: "duplicate" }), null);

  // Failure report uses warning title
  const n2 = tracker.handleCeoMessage({
    id: 3,
    kind: "report",
    content: "⚠️ **CEO 批次主动汇报 · 回归测试**（存在异常）\n\nops-lead 子任务失败。",
  });
  assert.ok(n2);
  assert.equal(n2.category, "ceo_report");
  assert.ok(n2.title.includes("异常汇报"));

  // Reconnect resync catches missed report messages arrived while offline
  const resyncAlerts = tracker.seedFromState({
    decisions: [],
    ceoInbox: [],
    employees: [],
    ceoMessages: [
      { id: 1, kind: "report", content: "old" },
      { id: 2, kind: "report", content: "seen" },
      { id: 4, kind: "report", content: "📬 **CEO 批次主动汇报 · 断线补发**\n补发结论" },
    ],
  });
  assert.equal(resyncAlerts.length, 1);
  assert.equal(resyncAlerts[0].category, "ceo_report");
  assert.equal(resyncAlerts[0].id, 4);
});

test("26. resolveCodexBinary recovers from stale WindowsApps path via CODEX_HOME config.toml and PATH .cmd shim", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-codex-bin-"));
  try {
    const configuredExe = path.join(tmp, "configured-codex.exe");
    const desktopExe = path.join(tmp, "desktop-codex.exe");
    const npmDir = path.join(tmp, "npm");
    const cmdShim = path.join(npmDir, "codex.cmd");
    const codexHome = path.join(tmp, ".codex");
    fs.mkdirSync(npmDir, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(configuredExe, "", "utf8");
    fs.writeFileSync(desktopExe, "", "utf8");
    fs.writeFileSync(cmdShim, "@echo off\r\n", "utf8");
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      `model = "gpt-6.3-astra"\nCODEX_CLI_PATH = '${desktopExe}'\n`,
      "utf8"
    );

    // 1) Valid explicit codexBin wins
    assert.equal(resolveCodexBinary(configuredExe, { CODEX_HOME: codexHome, PATH: npmDir }, { platform: "win32" }), configuredExe);

    // 2) Stale WindowsApps codexBin auto-recovers from ~/.codex/config.toml CODEX_CLI_PATH
    const staleBin = path.join(tmp, "OpenAI.Codex_26.1111.2228.0", "codex.exe");
    assert.equal(resolveCodexBinary(staleBin, { CODEX_HOME: codexHome, PATH: npmDir }, { platform: "win32" }), desktopExe);

    // 3) If config.toml path is missing too, falls back to PATH codex.cmd (so isWinCmd wraps with cmd.exe, never ENOENT)
    fs.unlinkSync(desktopExe);
    assert.equal(resolveCodexBinary(staleBin, { CODEX_HOME: codexHome, PATH: npmDir }, { platform: "win32" }), cmdShim);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("27. Codex binary auto-resolution survives WindowsApps MSIX updates & checkCodexCli verifies real readiness", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-codex-resolve-"));
  try {
    resetCodexBinaryCache();
    const emptyCodexHome = path.join(tmp, "empty-codex-home");
    fs.mkdirSync(emptyCodexHome, { recursive: true });

    // 27a. Stale configured WindowsApps path -> picks highest version OpenAI.Codex_* in WindowsApps
    const fakeAppsDir = path.join(tmp, "WindowsApps");
    const vOld = path.join(fakeAppsDir, "OpenAI.Codex_26.1112.100.0_x64__abc", "app", "resources");
    const vNew = path.join(fakeAppsDir, "OpenAI.Codex_26.1117.4957.0_x64__abc", "app", "resources");
    fs.mkdirSync(vOld, { recursive: true });
    fs.mkdirSync(vNew, { recursive: true });
    const oldExe = path.join(vOld, "codex.exe");
    const newExe = path.join(vNew, "codex.exe");
    fs.writeFileSync(oldExe, "", "utf8");
    fs.writeFileSync(newExe, "", "utf8");

    const stalePath = path.join(fakeAppsDir, "OpenAI.Codex_26.1111.2228.0_x64__abc", "app", "resources", "codex.exe");
    const resolvedFromApps = resolveCodexBinary(stalePath, { PATH: "", CODEX_HOME: emptyCodexHome }, {
      platform: "win32",
      windowsAppsDir: fakeAppsDir,
      allowAppxLookup: false,
    });
    assert.equal(resolvedFromApps, newExe);

    // 27b. When WindowsApps has no match -> resolves codex.cmd on PATH (avoiding ENOENT on win32 shell:false)
    const emptyAppsDir = path.join(tmp, "EmptyApps");
    const fakePathDir = path.join(tmp, "npm-bin");
    fs.mkdirSync(emptyAppsDir, { recursive: true });
    fs.mkdirSync(fakePathDir, { recursive: true });
    const fakeCmd = path.join(fakePathDir, "codex.cmd");
    fs.writeFileSync(fakeCmd, "@echo off\r\necho codex-cli 0.999.0-test\r\n", "utf8");

    const resolvedFromPath = resolveCodexBinary(stalePath, { PATH: fakePathDir, CODEX_HOME: emptyCodexHome }, {
      platform: "win32",
      windowsAppsDir: emptyAppsDir,
      allowAppxLookup: false,
    });
    assert.equal(resolvedFromPath, fakeCmd);

    // 27c. checkCodexCli executes the resolved .cmd and reports ready + version + autoResolved
    if (process.platform === "win32") {
      const okDiag = checkCodexCli(
        { PATH: fakePathDir, CODEX_HOME: emptyCodexHome },
        { binOverride: stalePath, platform: "win32", windowsAppsDir: emptyAppsDir, allowAppxLookup: false }
      );
      assert.equal(okDiag.installed, true);
      assert.equal(okDiag.autoResolved, true);
      assert.equal(okDiag.bin, fakeCmd);
      assert.equal(okDiag.configuredBin, stalePath);
      assert.match(okDiag.version, /0\.999\.0-test/);
      assert.match(okDiag.status, /^ready/);
    }

    // 27d. Missing binary with empty PATH -> must report not_ready (no false-positive ready)
    const missingDiag = checkCodexCli(
      { PATH: path.join(tmp, "no-such-dir"), CODEX_HOME: emptyCodexHome },
      { binOverride: stalePath, platform: "win32", windowsAppsDir: emptyAppsDir, allowAppxLookup: false }
    );
    assert.equal(missingDiag.installed, false);
    assert.equal(missingDiag.status, "not_ready");
    assert.equal(missingDiag.version, null);
  } finally {
    resetCodexBinaryCache();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("28. L0 Pre-Tool Transient Retry: Codex retries pre-tool startup/routing failures, never retries after tool call, and AGY omits redundant --effort", async () => {
  assert.equal(WORKER_RETRY_DELAYS_MS.length, 3);
  for (const model of [
    "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator",
    "gemini-4-neon-low",
    "gemini-4-neon-medium",
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
    "gemini-4-neon-max",
  ]) {
    const args = buildAntigravityArgs({
      role: { model, thinking: "high", guardrails: { permissionMode: "full" } },
    });
    assert.ok(args.includes("--model") && args.includes(model));
    assert.equal(args.includes("--effort"), false, `${model} must never receive redundant --effort`);
  }
  const customOnArgs = buildAntigravityArgs({
    role: { model: "gemini-4-custom", thinking: "high", guardrails: { permissionMode: "full" } },
  });
  assert.equal(customOnArgs[customOnArgs.indexOf("--effort") + 1], "high", "suffix-less custom AGY model keeps --effort");
  const customOffArgs = buildAntigravityArgs({
    role: { model: "gemini-4-custom", thinking: "off", guardrails: { permissionMode: "full" } },
  });
  assert.equal(customOffArgs.includes("--effort"), false, "thinking=off must omit --effort");
  const roArgs = buildAntigravityArgs({
    role: { model: "gemini-helium-low", thinking: "off", guardrails: { permissionMode: "read-only" } },
  });
  assert.equal(roArgs[roArgs.indexOf("--mode") + 1], "plan");
  assert.equal(roArgs.includes("--dangerously-skip-permissions"), false, "read-only must never skip permissions");
  const roSettingsIdx = roArgs.indexOf("--settings");
  assert.ok(roSettingsIdx >= 0, "read-only must pass --settings deny policy");
  const roSettings = JSON.parse(roArgs[roSettingsIdx + 1]);
  assert.deepEqual(roSettings, { permissions: { deny: ["write_file(*)", "command(*)"] } });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-codex-retry-"));
  try {
    const countFile = path.join(tmp, "attempts.txt");
    const driverJs = path.join(tmp, "fake-codex.mjs");
    fs.writeFileSync(
      driverJs,
      `import fs from "node:fs";
const countFile = process.env.FAKE_CODEX_COUNT;
const mode = process.env.FAKE_CODEX_MODE || "pretool";
const n = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0) + 1;
fs.writeFileSync(countFile, String(n), "utf8");
if (mode === "pretool") {
  if (n === 1) {
    console.log(JSON.stringify({ type: "error", message: "workspace routing discovery failed" }));
    process.exit(1);
  }
  if (n === 2) {
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "tls handshake eof" } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-recovered-1" }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Recovered after transient error" } }));
  process.exit(0);
}
if (mode === "aftertool") {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-tool-1" }));
  console.log(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "echo side-effect" } }));
  console.log(JSON.stringify({ type: "error", message: "stream disconnected before completion" }));
  process.exit(1);
}
`,
      "utf8"
    );

    const fakeBin = path.join(tmp, process.platform === "win32" ? "fake-codex.cmd" : "fake-codex");
    if (process.platform === "win32") {
      fs.writeFileSync(fakeBin, `@echo off\r\n"${process.execPath}" "${driverJs}" %*\r\n`, "utf8");
    } else {
      fs.writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${driverJs}" "$@"\n`, "utf8");
      fs.chmodSync(fakeBin, 0o755);
    }

    const role = {
      id: "retry-tester",
      name: "Retry Tester",
      runtime: "codex",
      model: "gpt-6.3-astra",
      thinking: "xhigh",
      guardrails: { permissionMode: "full" },
    };

    // Scenario A: Pre-tool transient failures retry up to 2 times and succeed on attempt 3
    const statusEvents = [];
    const res = await runWorker({
      role,
      prompt: "run check",
      cwd: tmp,
      companyConfig: { runtimeDefaults: { codexBin: fakeBin } },
      env: { ...process.env, FAKE_CODEX_COUNT: countFile, FAKE_CODEX_MODE: "pretool" },
      retryDelaysMs: [15, 25],
      onEvent: (ev) => statusEvents.push(ev),
    });
    assert.equal(Number(fs.readFileSync(countFile, "utf8")), 3);
    assert.equal(res.text, "Recovered after transient error");
    assert.equal(res.sessionId, "thr-recovered-1");
    assert.equal(statusEvents.filter((e) => e.summary.includes("自动重试")).length, 2);

    // Scenario B: Failure AFTER a tool call must NEVER retry
    fs.writeFileSync(countFile, "0", "utf8");
    await assert.rejects(
      () =>
        runWorker({
          role,
          prompt: "run tool then drop",
          cwd: tmp,
          companyConfig: { runtimeDefaults: { codexBin: fakeBin } },
          env: { ...process.env, FAKE_CODEX_COUNT: countFile, FAKE_CODEX_MODE: "aftertool" },
          retryDelaysMs: [15, 25],
        }),
      /stream disconnected before completion/
    );
    assert.equal(Number(fs.readFileSync(countFile, "utf8")), 1, "Must NEVER retry after tool execution started");
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("29. Tiered T3->T2->CEO Escalation & Self-Heal: manager self-heals silently, cooldown prevents storms, unhealthy/escalating T2 alerts CEO", async () => {
  const { app, base } = makeTempCompany();
  const sseEvents = [];
  app.orchestrator.on("sse", (ev) => sseEvents.push(ev));
  try {
    // 29a. Healthy T2 (ops-lead) intercepts T3 (doc-auditor) failure without spamming CEO
    const beforeCeoMsgs = app.db.listMessages("ceo").length;
    await assert.rejects(() =>
      app.orchestrator.executeRoleRun({ roleId: "doc-auditor", prompt: "__SIMULATE_ERROR__" })
    );
    await app.orchestrator.waitForDrain();

    assert.equal(app.db.listCeoInbox().length, 0, "Healthy T2 self-heal must NOT write directly to ceo_inbox");
    assert.equal(app.db.listMessages("ceo").length, beforeCeoMsgs, "Healthy T2 self-heal must NOT wake CEO");
    const escEv = sseEvents.find((e) => e.type === "escalation_dispatched");
    assert.ok(escEv, "Must broadcast escalation_dispatched");
    assert.equal(escEv.data.fromRole, "doc-auditor");
    assert.equal(escEv.data.toManager, "ops-lead");
    const healTask = app.db.getTask(escEv.data.taskId);
    assert.equal(healTask.status, "done");
    assert.equal(healTask.assigned_to, "ops-lead");
    assert.ok(healTask.title.includes("[下属异常自愈]"));
    const healPrompt = app.db.listRunsByTask(healTask.id)[0].prompt_preview;
    assert.match(healPrompt, /co role reset doc-auditor/);
    assert.match(healPrompt, /必须执行 `co org`.*\[idle\].*连续异常为 0/);

    // 29b. Storm cooldown suppresses duplicate self-heal dispatch within cooldown window
    const tasksBeforeCooldown = app.db.listTasks(50).length;
    await assert.rejects(() =>
      app.orchestrator.executeRoleRun({ roleId: "doc-auditor", prompt: "__SIMULATE_ERROR__" })
    );
    await app.orchestrator.waitForDrain();
    const healTasksAfterCooldown = app.db.listTasks(50).filter((t) => t.title.includes("[下属异常自愈]"));
    assert.equal(healTasksAfterCooldown.length, 1, "Cooldown must prevent duplicate manager self-heal tasks");
    assert.ok(app.db.listTasks(50).length <= tasksBeforeCooldown + 1);

    // 29c. T2 explicit escalate_urgent pushes URGENT inbox item & wakes CEO
    app.orchestrator.resetCircuitBreaker("doc-auditor");
    app.orchestrator.escalationCooldowns.clear();
    app.registry.saveRole({ ...app.registry.get("ops-lead"), agentsMd: "__HEAL_ESCALATE__" });

    await assert.rejects(() =>
      app.orchestrator.executeRoleRun({ roleId: "doc-auditor", prompt: "__SIMULATE_ERROR__" })
    );
    await app.orchestrator.waitForDrain();

    const urgentInbox = app.db.listCeoInbox({ limit: 10 });
    assert.ok(urgentInbox.some((i) => i.from_role === "ops-lead" && i.priority === "urgent" && i.title.includes("自愈")));
    assert.ok(app.db.listMessages("ceo").some((m) => m.kind === "alert" && m.content.includes("紧急简报")));

    // 29d. Unhealthy (paused) T2 skips directly to CEO inbox & wakes CEO
    app.orchestrator.resetCircuitBreaker("doc-auditor");
    app.orchestrator.escalationCooldowns.clear();
    app.registry.saveRole({ ...app.registry.get("ops-lead"), enabled: false, agentsMd: "Drive objectives" });
    const msgsBeforeSkip = app.db.listMessages("ceo").length;

    await assert.rejects(() =>
      app.orchestrator.executeRoleRun({ roleId: "doc-auditor", prompt: "__SIMULATE_ERROR__" })
    );
    await app.orchestrator.waitForDrain();

    const skipInbox = app.db.listCeoInbox({ limit: 10 });
    assert.ok(skipInbox.some((i) => i.from_role === "doc-auditor" && i.summary.includes("ops-lead") && i.summary.includes("不可用")));
    assert.ok(app.db.listMessages("ceo").length > msgsBeforeSkip, "Skip-up to CEO must wake CEO");

    // 29e. T2 self-heal itself throws -> escalates to CEO and stops cleanly without infinite recursion
    app.orchestrator.resetCircuitBreaker("doc-auditor");
    app.orchestrator.escalationCooldowns.clear();
    app.registry.saveRole({ ...app.registry.get("ops-lead"), enabled: true, agentsMd: "__HEAL_FAIL__" });
    const msgsBeforeHealFail = app.db.listMessages("ceo").length;

    await assert.rejects(() =>
      app.orchestrator.executeRoleRun({ roleId: "doc-auditor", prompt: "__SIMULATE_ERROR__" })
    );
    await app.orchestrator.waitForDrain();

    assert.ok(
      app.db.listCeoInbox({ limit: 10 }).some((i) => i.from_role === "ops-lead" && i.title.includes("自愈异常升级")),
      "Failed T2 self-heal must escalate to CEO inbox"
    );
    assert.ok(app.db.listMessages("ceo").length > msgsBeforeHealFail, "Failed T2 self-heal must wake CEO once");
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("30. Runtime Catalog API, /api/roles validation, & lossless round-trip contract", async () => {
  // 30a. parseAgyModelsOutput sanity
  const parsedAgy = parseAgyModelsOutput(
    "Fetching available models...\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\ngemini-4-custom\tCustom AGY\n"
  );
  assert.equal(parsedAgy.length, 3);
  assert.equal(parsedAgy[0].defaultThinking, "xhigh");
  assert.deepEqual(parsedAgy[0].supportedThinking, ["off", "xhigh"]);
  assert.equal(parsedAgy[1].defaultThinking, "off");
  assert.deepEqual(parsedAgy[1].supportedThinking, ["off"]);
  assert.equal(parsedAgy[2].defaultThinking, "high");
  assert.ok(parsedAgy[2].supportedThinking.includes("xhigh"));

  // 30b. Isolated company contract: GET /api/runtime-catalog + GET /api/state + validation + multi-trigger/xhigh/pi round-trip
  const { app: realApp, base: realBase } = makeTempCompany();
  realApp.registry.saveRole({ id: "eng-codex", name: "Codex Eng", tier: 2, reportsTo: "ceo", runtime: "codex", model: "gpt-6.3-astra", thinking: "high", agentsMd: "Build." });
  realApp.registry.saveRole({ id: "eng-agy", name: "AGY Eng", tier: 2, reportsTo: "ceo", runtime: "antigravity-cli", model: "gemini-4-neon-high", thinking: "high", agentsMd: "Design." });
  realApp.registry.saveRole({ id: "eng-pi", name: "Pi Eng", tier: 3, reportsTo: "eng-codex", runtime: "pi", provider: "google-ai-ultra", model: "gemini-4-hydrogen", thinking: "low", agentsMd: "Research." });
  await realApp.checksReady;
  await new Promise((r) => realApp.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${realApp.server.address().port}`;
  try {
    const catRes = await fetch(`${baseUrl}/api/runtime-catalog?refresh=0`);
    assert.equal(catRes.status, 200);
    const catalog = await catRes.json();
    for (const rt of ["codex", "antigravity-cli", "pi", "pi-gemini", "pi-codex", "gemini-cli", "mock"]) {
      assert.ok(catalog.runtimes[rt], `Catalog missing runtime ${rt}`);
    }
    assert.ok(catalog.thinkingLevels.includes("xhigh"));
    assert.ok(catalog.thinkingLevels.includes("max"));
    assert.ok(catalog.thinkingLevels.includes("ultra"));

    const state = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.ok(state.runtimeCatalog?.runtimes?.codex);
    assert.ok(state.employees.length >= 4, "Isolated company must have employees");

    for (const emp of state.employees) {
      const check = checkRoleCatalogCompatibility(emp, catalog);
      assert.equal(check.ok, true, `Contract audit failed for ${emp.id}: ${check.violations.join("; ")}`);
    }

    // Explicit check on temp RoleRegistry round-trip with xhigh, pi, and 2 triggers (without mutating live agent-hq)
    const { app: tempApp, base: tempBase } = makeTempCompany();
    await new Promise((r) => tempApp.server.listen(0, "127.0.0.1", r));
    const tempUrl = `http://127.0.0.1:${tempApp.server.address().port}`;
    try {
      // Reject invalid runtime / invalid permissionMode combo
      const badRt = await fetch(`${tempUrl}/api/roles`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "bad-rt", runtime: "unknown-engine", model: "x" }),
      });
      assert.equal(badRt.status, 400);

      const badPerm = await fetch(`${tempUrl}/api/roles`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "bad-perm",
          runtime: "antigravity-cli",
          model: "gemini-4-neon-high",
          guardrails: { permissionMode: "workspace-write" },
        }),
      });
      assert.equal(badPerm.status, 400);

      const clashAgy = await fetch(`${tempUrl}/api/roles`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "agy-clash",
          runtime: "antigravity-cli",
          model: "gemini-4-neon-xhigh",
          thinking: "high",
        }),
      });
      assert.equal(clashAgy.status, 400);
      for (const okThinking of ["xhigh", "off"]) {
        const okAgy = await fetch(`${tempUrl}/api/roles`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: `agy-ok-${okThinking}`,
            runtime: "antigravity-cli",
            model: "gemini-4-neon-xhigh",
            thinking: okThinking,
          }),
        });
        assert.equal(okAgy.status, 200);
      }

      // Accept custom upstream model, pi + custom provider + read-only + 2 triggers + runTimeoutSec=0
      const complexRole = {
        id: "pi-multi-check",
        name: "Pi 多触发测试员",
        title: "Contract Round-Trip",
        tier: 3,
        reportsTo: "ops-lead",
        runtime: "pi",
        provider: "custom-provider-1",
        model: "glm-5-custom-upstream",
        thinking: "off",
        guardrails: { permissionMode: "read-only" },
        circuitBreaker: { maxConsecutiveErrors: 4, runTimeoutSec: 0 },
        triggers: [
          {
            id: "trig-1",
            name: "检查 1",
            enabled: true,
            intervalSec: 300,
            precheck: "always_wake",
            targetDir: tempBase,
            params: { onlyOnChange: false },
            prompt: "p1",
          },
          {
            id: "trig-2",
            name: "检查 2",
            enabled: false,
            intervalSec: 900,
            precheck: "git_workspace_delta",
            targetDir: tempBase,
            params: { onlyOnChange: true, branch: "main" },
            prompt: "p2",
          },
        ],
      };
      const saveRes = await fetch(`${tempUrl}/api/roles`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(complexRole),
      });
      assert.equal(saveRes.status, 200);

      const tempCat = getRuntimeCatalog(tempApp.companyConfig, process.env, { probeLiveCli: false });
      const savedEmp = tempApp.registry.get("pi-multi-check");
      assert.equal(savedEmp.runtime, "pi");
      assert.equal(savedEmp.provider, "custom-provider-1");
      assert.equal(savedEmp.model, "glm-5-custom-upstream");
      assert.equal(savedEmp.thinking, "off");
      assert.equal(savedEmp.guardrails.permissionMode, "read-only");
      assert.equal(savedEmp.circuitBreaker.runTimeoutSec, 0);
      assert.equal(savedEmp.triggers.length, 2);
      assert.equal(savedEmp.triggers[1].id, "trig-2");
      assert.equal(savedEmp.triggers[1].params.branch, "main");

      // Simulate opening in role-editor form and clicking Save again -> 100% lossless
      const roundTripped = serializeRoleFormState(savedEmp, buildRoleFormState(savedEmp, tempCat), tempCat);
      assert.equal(roundTripped.triggers.length, 2);
      assert.equal(roundTripped.triggers[1].enabled, false);
      assert.equal(roundTripped.triggers[1].params.branch, "main");
      assert.equal(roundTripped.runtime, "pi");
      assert.equal(roundTripped.thinking, "off");

      // Verify `co batch --file` strips UTF-8 BOM (\uFEFF) cleanly
      const bomFile = path.join(tempBase, "bom-batch.json");
      fs.writeFileSync(
        bomFile,
        "\uFEFF" + JSON.stringify([{ to: "ops-lead", title: "BOM 任务", task: "验证 UTF-8 BOM" }]),
        "utf8"
      );
      const coScript = path.join(tempApp.paths.codeDir, "bin", "co.mjs");
      const { stdout: bomOut } = await execFileAsync(
        process.execPath,
        [coScript, "batch", "--file", bomFile, "--title", "BOM 批次校验"],
        {
          encoding: "utf8",
          env: { ...process.env, AGENT_COMPANY_URL: tempUrl, AGENT_COMPANY_CALLER_ROLE: "ceo" },
          timeout: 10000,
        }
      );
      assert.ok(bomOut.includes("barrierId="), `co batch --file must accept UTF-8 BOM JSON: ${bomOut}`);
      await tempApp.orchestrator.waitForDrain();
    } finally {
      tempApp.close();
      try {
        fs.rmSync(tempBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  } finally {
    realApp.close();
    fs.rmSync(realBase, { recursive: true, force: true });
  }
});

test("31. Optional Token Auth Middleware (Bearer, HttpOnly Cookie, SSE, & CLI passthrough)", async () => {
  const { app, base } = makeTempCompany();
  const prevToken = process.env.AGENT_COMPANY_AUTH_TOKEN;
  const secretToken = "unit-test-secret-token-9988";
  process.env.AGENT_COMPANY_AUTH_TOKEN = secretToken;

  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${app.server.address().port}`;
  try {
    // Public auth status & static PWA assets remain accessible
    const statusRes = await fetch(`${url}/api/auth/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.deepEqual(statusJson, { authRequired: true, authenticated: false });

    const manifestRes = await fetch(`${url}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get("content-type") || "", /application\/manifest\+json/i);

    const swRes = await fetch(`${url}/sw.js`);
    assert.equal(swRes.status, 200);

    // Unauthenticated API & SSE calls must be rejected with 401
    const unauthState = await fetch(`${url}/api/state`);
    assert.equal(unauthState.status, 401);
    const unauthSse = await fetch(`${url}/api/events`);
    assert.equal(unauthSse.status, 401);

    // Bearer token authenticates API & SSE
    const bearerState = await fetch(`${url}/api/state`, {
      headers: { Authorization: `Bearer ${secretToken}` },
    });
    assert.equal(bearerState.status, 200);

    const sseCtrl = new AbortController();
    const bearerSse = await fetch(`${url}/api/events`, {
      headers: { Authorization: `Bearer ${secretToken}` },
      signal: sseCtrl.signal,
    });
    assert.equal(bearerSse.status, 200);
    assert.match(bearerSse.headers.get("content-type") || "", /text\/event-stream/);
    sseCtrl.abort();

    // Login sets HttpOnly; SameSite=Lax cookie, wrong token returns 401
    const badLogin = await fetch(`${url}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "wrong-token" }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${url}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: secretToken }),
    });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers.get("set-cookie") || "";
    assert.ok(setCookie.includes("agent_company_session="));
    assert.ok(setCookie.includes("HttpOnly"));
    assert.ok(setCookie.includes("SameSite=Lax"));
    const cookiePair = setCookie.split(";")[0];

    const cookieState = await fetch(`${url}/api/state`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(cookieState.status, 200);

    const authedStatus = await (
      await fetch(`${url}/api/auth/status`, { headers: { Cookie: cookiePair } })
    ).json();
    assert.deepEqual(authedStatus, { authRequired: true, authenticated: true });

    const logoutRes = await fetch(`${url}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: cookiePair },
    });
    assert.equal(logoutRes.status, 200);
    assert.ok((logoutRes.headers.get("set-cookie") || "").includes("Max-Age=0"));

    // CLI `co.mjs` attaches AGENT_COMPANY_AUTH_TOKEN and fails cleanly without it
    const coScript = path.join(app.paths.codeDir, "bin", "co.mjs");
    await assert.rejects(() =>
      execFileAsync(process.execPath, [coScript, "org"], {
        encoding: "utf8",
        env: { ...process.env, AGENT_COMPANY_URL: url, AGENT_COMPANY_AUTH_TOKEN: "" },
        timeout: 8000,
      })
    );
    const { stdout: orgOut } = await execFileAsync(process.execPath, [coScript, "org"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_COMPANY_URL: url, AGENT_COMPANY_AUTH_TOKEN: secretToken },
      timeout: 8000,
    });
    assert.ok(orgOut.includes("ceo") && orgOut.includes("->owner"));

    // Verify extensionless Linux CLI entry `bin/co`
    const binCo = fs.readFileSync(path.join(app.paths.codeDir, "bin", "co"), "utf8");
    assert.ok(binCo.startsWith("#!/usr/bin/env node"));
  } finally {
    if (prevToken === undefined) delete process.env.AGENT_COMPANY_AUTH_TOKEN;
    else process.env.AGENT_COMPANY_AUTH_TOKEN = prevToken;
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("32. company.local.json overrides machine-local settings without polluting company.json", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hq-localcfg-"));
  const companyDir = path.join(tempRoot, "agent-hq");
  const runtimeDir = path.join(companyDir, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });

  const baseConfig = {
    name: "Base HQ",
    defaultCwd: "C:\\demo-workspace",
    knownDirs: ["C:\\demo-workspace\\agent-company"],
    port: 4310,
    autonomyEnabled: true,
    runtimeDefaults: {
      codexBin: "C:\\codex.exe",
      piBin: "C:\\pi.cmd",
    },
  };
  fs.writeFileSync(path.join(companyDir, "company.json"), JSON.stringify(baseConfig, null, 2), "utf8");
  fs.writeFileSync(
    path.join(companyDir, "company.local.json"),
    JSON.stringify(
      {
        defaultCwd: "/srv/demo/work",
        knownDirs: ["/srv/demo/work/agent-company"],
        port: 4410,
        runtimeDefaults: {
          codexBin: "/srv/demo/.local/bin/codex",
        },
      },
      null,
      2
    ),
    "utf8"
  );

  try {
    const store = new CompanyConfigStore({
      codeDir: tempRoot,
      companyDir,
      runtimeDir,
    });
    const merged = store.loadConfig();
    assert.equal(merged.name, "Base HQ");
    assert.equal(merged.port, 4410);
    assert.equal(merged.defaultCwd, "/srv/demo/work");
    assert.deepEqual(merged.knownDirs, ["/srv/demo/work/agent-company"]);
    assert.equal(merged.runtimeDefaults.codexBin, "/srv/demo/.local/bin/codex");
    assert.equal(merged.runtimeDefaults.piBin, "C:\\pi.cmd");

    // Mutate only a shared field; company.json must preserve base port/paths while effective stays local
    const afterSave = store.saveConfig({ name: "Updated HQ", autonomyEnabled: false });
    assert.equal(afterSave.name, "Updated HQ");
    assert.equal(afterSave.port, 4410);
    assert.equal(afterSave.defaultCwd, "/srv/demo/work");

    const rawBaseOnDisk = JSON.parse(fs.readFileSync(path.join(companyDir, "company.json"), "utf8"));
    assert.equal(rawBaseOnDisk.name, "Updated HQ");
    assert.equal(rawBaseOnDisk.autonomyEnabled, false);
    assert.equal(rawBaseOnDisk.port, 4310, "company.json port must remain untouched");
    assert.equal(rawBaseOnDisk.defaultCwd, "C:\\demo-workspace", "company.json defaultCwd must remain untouched");
    assert.equal(rawBaseOnDisk.runtimeDefaults.codexBin, "C:\\codex.exe");
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("33. Desktop Remote Thin Client config & authenticated WatchdogServiceManager remote mode", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-desktop-remote-"));
  const cfgPath = path.join(tempRoot, "desktop-config.json");

  // 33a. Desktop config parser/validator & env override
  assert.equal(normalizeRemoteUrl("https://remote.example.com/"), "https://remote.example.com");
  assert.throws(() => normalizeRemoteUrl("ftp://invalid.host"), /仅支持/);

  const defCfg = loadDesktopConfig({ configPath: cfgPath, env: {} });
  assert.equal(defCfg.mode, "local");
  const tokenOnly = loadDesktopConfig({ configPath: cfgPath, env: { AGENT_COMPANY_AUTH_TOKEN: "test-token" } });
  assert.equal(tokenOnly.addressFromEnv, false);
  assert.equal(tokenOnly.tokenFromEnv, true);
  assert.equal(tokenOnly.remoteUrl, "");
  assert.equal(defCfg.remoteUrl, "");

  saveDesktopConfig({
    configPath: cfgPath,
    mode: "remote",
    remoteUrl: "http://127.0.0.1:14310/",
    authToken: "saved-token-123",
  });
  const savedCfg = loadDesktopConfig({ configPath: cfgPath, env: {} });
  assert.equal(savedCfg.mode, "remote");
  assert.equal(savedCfg.remoteUrl, "http://127.0.0.1:14310");
  assert.equal(savedCfg.authToken, "saved-token-123");

  // Re-saving without entering token preserves saved token when keepExistingToken=true
  saveDesktopConfig({
    configPath: cfgPath,
    mode: "remote",
    remoteUrl: "http://127.0.0.1:14310/",
    authToken: "",
    keepExistingToken: true,
  });
  const keptCfg = loadDesktopConfig({ configPath: cfgPath, env: {} });
  assert.equal(keptCfg.authToken, "saved-token-123");

  const newOrigin = { AGENT_COMPANY_REMOTE_URL: "https://override.example.com" };
  assert.equal(loadDesktopConfig({ configPath: cfgPath, env: newOrigin }).authToken, "");
  const switchedCfg = saveDesktopConfig({
    configPath: cfgPath,
    mode: "remote",
    remoteUrl: newOrigin.AGENT_COMPANY_REMOTE_URL,
    keepExistingToken: true,
  });
  assert.equal(switchedCfg.authToken, "");

  const envCfg = loadDesktopConfig({
    configPath: cfgPath,
    env: {
      AGENT_COMPANY_REMOTE_URL: "https://override.ts.net/",
      AGENT_COMPANY_AUTH_TOKEN: "env-token",
    },
  });
  assert.equal(envCfg.mode, "remote");
  assert.equal(envCfg.remoteUrl, "https://override.ts.net");
  assert.equal(envCfg.authToken, "env-token");
  assert.equal(envCfg.envOverride, true);

  // 33b. WatchdogServiceManager in remote mode connects with Bearer token & never spawns Watchdog
  const { app, base } = makeTempCompany();
  const prevToken = process.env.AGENT_COMPANY_AUTH_TOKEN;
  const remoteToken = "remote-thin-client-token";
  process.env.AGENT_COMPANY_AUTH_TOKEN = remoteToken;
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const remoteUrl = `http://127.0.0.1:${app.server.address().port}`;
  const manager = new WatchdogServiceManager({
    codeDir: app.paths.codeDir,
    mode: "remote",
    remoteUrl,
    authToken: remoteToken,
    spawnWatchdog: true, // must be forced false in remote mode
  });

  try {
    const state = await manager.start();
    assert.ok(state, "Remote WatchdogServiceManager must load state with Bearer token");
    assert.equal(manager.ownership, "remote");
    assert.equal(manager.spawnWatchdog, false);
    assert.equal(manager.child, null);
    assert.equal(manager.status, "online");
    assert.equal(manager.getSnapshot().hasAuthToken, true);
  } finally {
    manager.stop();
    if (prevToken === undefined) delete process.env.AGENT_COMPANY_AUTH_TOKEN;
    else process.env.AGENT_COMPANY_AUTH_TOKEN = prevToken;
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("34. .gitignore tracks src/memory/memory-store.mjs and clean git archive HEAD boots cleanly", async () => {
  const codeRoot = path.resolve(import.meta.dirname, "..");
  assert.ok(fs.existsSync(path.join(codeRoot, "src", "memory", "memory-store.mjs")));
  if (!fs.existsSync(path.join(codeRoot, ".git"))) return;
  // Must NOT be ignored by .gitignore
  let ignored = true;
  try {
    execFileSync("git", ["check-ignore", "src/memory/memory-store.mjs"], { cwd: codeRoot, stdio: "ignore" });
  } catch {
    ignored = false;
  }
  assert.equal(ignored, false, "src/memory/memory-store.mjs must NOT be ignored by .gitignore");

  const tracked = execFileSync("git", ["ls-files", "src/memory/memory-store.mjs"], {
    cwd: codeRoot,
    encoding: "utf8",
  }).trim();
  assert.equal(tracked, "src/memory/memory-store.mjs", "src/memory/memory-store.mjs must be tracked in Git");

  // Extract HEAD archive into isolated directory and verify server.mjs imports cleanly
  const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-archive-boot-"));
  try {
    const tarBuf = execFileSync("git", ["archive", "--format=tar", "HEAD"], { cwd: codeRoot, maxBuffer: 50 * 1024 * 1024 });
    execFileSync("tar", ["-xf", "-", "-C", archiveDir], { input: tarBuf });
    assert.ok(fs.existsSync(path.join(archiveDir, "src", "memory", "memory-store.mjs")));
    const serverMod = await import(`${new URL(`file://${path.join(archiveDir, "src", "server.mjs")}`).href}?t=${Date.now()}`);
    assert.equal(typeof serverMod.createCompanyApp, "function");
  } finally {
    try {
      fs.rmSync(archiveDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("35. Pre-spawn cwd validation throws explicit Chinese INVALID_CWD across all runtime adapters", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cwd-guard-"));
  const missingDir = path.join(tmp, "nonexistent-target-dir");
  const fileInsteadOfDir = path.join(tmp, "not-a-directory.txt");
  fs.writeFileSync(fileInsteadOfDir, "hello", "utf8");
  const role = { id: "platform-lead", name: "公司架构设计总监", model: "mock", guardrails: { permissionMode: "full" } };

  try {
    for (const [label, fn] of [
      ["codex", (cwd) => runCodexWorker({ role, prompt: "hi", cwd, triggerType: "auto:health" })],
      ["antigravity-cli", (cwd) => runAntigravityWorker({ role, prompt: "hi", cwd, triggerType: "auto:health" })],
      ["pi", (cwd) => runPiWorker({ role, systemPrompt: "s", prompt: "hi", cwd, triggerType: "auto:health" })],
      ["gemini-cli", (cwd) => runGeminiCliWorker({ role, prompt: "hi", workspace: cwd, triggerType: "auto:health" })],
    ]) {
      await assert.rejects(
        () => fn(missingDir),
        (err) => {
          assert.equal(err.code, "INVALID_CWD", `${label} must throw INVALID_CWD for missing dir`);
          assert.ok(err.message.includes("工作目录不存在") && err.message.includes(missingDir));
          assert.ok(err.message.includes("platform-lead") && err.message.includes("auto:health"));
          assert.equal(/ENOENT/i.test(err.message), false, "Must never mislead with spawn ENOENT");
          return true;
        }
      );

      await assert.rejects(
        () => fn(fileInsteadOfDir),
        (err) => err.code === "INVALID_CWD" && err.message.includes("不是有效目录")
      );
    }
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("37. Low-value routine triggers archive silently without unread spam", async () => {
  const { app, base } = makeTempCompany();
  try {
    // silentOnSuccess routine run archives as processed without incrementing unread
    const silentRes = await app.orchestrator.runAutonomousTask({
      roleId: "doc-auditor",
      triggerId: "distill-company-memory",
      triggerName: "公司记忆知识提炼",
      reason: "journal updated",
      prompt: "提炼完成",
      silentOnSuccess: true,
    });
    assert.equal(silentRes.archivedSilent, true);
    assert.equal(silentRes.inboxItem.status, "processed");
    assert.equal(app.db.listCeoInbox({ status: "unread" }).length, 0);

    // Urgent run still lands unread and triggers CEO alert even on silentOnSuccess trigger
    await app.orchestrator.runAutonomousTask({
      roleId: "doc-auditor",
      triggerId: "distill-company-memory",
      triggerName: "公司记忆知识提炼",
      reason: "urgent test",
      prompt: "__SIMULATE_URGENT__",
      silentOnSuccess: true,
    });
    assert.ok(app.db.listMessages("ceo").some((m) => m.kind === "alert"));

  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("38. Slimmed Role Editor removes redundant blocks and preserves all roles losslessly", () => {
  const codeRoot = path.resolve(import.meta.dirname, "..");
  const editorSrc = fs.readFileSync(path.join(codeRoot, "ui", "js", "views", "role-editor.js"), "utf8");
  assert.equal(editorSrc.includes("enforcement-section"), false, "Slimmed editor must remove enforcement-section");
  assert.equal(editorSrc.includes("edCanGpu"), false, "Slimmed editor must remove pseudo GPU checkbox");
  assert.equal(editorSrc.includes("edModelSelect"), false, "Slimmed editor must unify duplicate model inputs");

  const { app: realApp, base: realBase } = makeTempCompany();
  for (const spec of [
    { id: "lead-a", name: "Lead A", tier: 2, reportsTo: "ceo", runtime: "codex", model: "gpt-6.3-astra", thinking: "medium" },
    { id: "lead-b", name: "Lead B", tier: 2, reportsTo: "ceo", runtime: "antigravity-cli", model: "gemini-4-neon-high", thinking: "high" },
    { id: "spec-c", name: "Spec C", tier: 3, reportsTo: "lead-a", runtime: "pi", provider: "google-ai-ultra", model: "gemini-4-hydrogen", thinking: "low" },
  ]) {
    realApp.registry.saveRole({ ...spec, agentsMd: `Role ${spec.id}` });
  }
  try {
    const catalog = getRuntimeCatalog(realApp.companyConfig, realApp.configStore.loadLocalEnv(), {
      probeLiveCli: false,
    });
    const employees = realApp.orchestrator.getEmployeeSnapshots();
    assert.ok(employees.length >= 6, `Expected >=6 roles, got ${employees.length}`);
    for (const emp of employees) {
      const check = checkRoleCatalogCompatibility(emp, catalog);
      assert.equal(check.ok, true, `Slimmed form round-trip failed for ${emp.id}: ${check.violations.join("; ")}`);
    }
  } finally {
    realApp.close();
    fs.rmSync(realBase, { recursive: true, force: true });
  }
});

test("39. Dynamic company 0-token precheck plugin skips cleanly, surfaces DB/journal signals, and deduplicates", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-check-plugin-"));
  const checksDir = path.join(tmp, "checks");
  const dbPath = path.join(tmp, "runtime", "company.db");
  const stateFile = path.join(tmp, "runtime", "check-state.json");
  const journalDir = path.join(tmp, "memory", "journal");
  fs.mkdirSync(checksDir, { recursive: true });
  fs.mkdirSync(journalDir, { recursive: true });
  fs.writeFileSync(
    path.join(checksDir, "sample-review-check.mjs"),
    `import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
export const name = "sample_daily_review_signals";
export function check({ params = {} }) {
  const db = new DatabaseSync(params.dbPath, { readOnly: true });
  const failedRuns = db.prepare("SELECT id FROM runs WHERE status = 'failed'").all();
  const slowRuns = db.prepare("SELECT id FROM runs WHERE duration_ms >= ?").all(params.slowRunMs || 180000);
  const repeatedTriggers = db.prepare("SELECT trigger_id, COUNT(*) AS cnt FROM trigger_logs GROUP BY trigger_id HAVING cnt >= 3").all();
  db.close();
  const jdir = path.join(params.companyDir, "memory", "journal");
  const journalPainLines = fs.existsSync(jdir)
    ? fs.readdirSync(jdir).flatMap((f) => fs.readFileSync(path.join(jdir, f), "utf8").split(/\\r?\\n/).filter((l) => /ENOENT/.test(l)))
    : [];
  const sig = JSON.stringify({ failedRuns, slowRuns, repeatedTriggers, journalPainLines });
  const prev = fs.existsSync(params.stateFile) ? fs.readFileSync(params.stateFile, "utf8") : "";
  if (!failedRuns.length && !slowRuns.length && !repeatedTriggers.length && !journalPainLines.length) {
    return { shouldWake: false, reason: "clean", context: {}, estimatedTokensSaved: 3000 };
  }
  if (prev === sig) return { shouldWake: false, reason: "deduped", context: {}, estimatedTokensSaved: 2500 };
  fs.writeFileSync(params.stateFile, sig, "utf8");
  return { shouldWake: true, reason: "signals detected", context: { failedRuns, slowRuns, repeatedTriggers, journalPainLines }, estimatedTokensSaved: 0 };
}
`,
    "utf8"
  );

  const db = new CompanyDatabase(dbPath, { cleanupInterrupted: false });
  try {
    resetPrecheckState();
    const loaded = await loadCompanyChecks(checksDir);
    assert.ok(loaded.includes("sample_daily_review_signals"));

    // Clean DB & empty journal -> 0-token skip
    const cleanRes = runPrecheck("sample_daily_review_signals", {
      targetDir: tmp,
      params: { companyDir: tmp, dbPath, stateFile, windowHours: 24 },
    });
    assert.equal(cleanRes.shouldWake, false);
    assert.ok(cleanRes.estimatedTokensSaved > 0);

    // Inject failed run, slow run, repeated trigger, and journal pain-point
    const today = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(path.join(journalDir, `${today}.md`), `- [10:00][ceo] 报错：cwd 不存在导致 ENOENT\n`, "utf8");
    db.createRun({
      id: "run-fail-1",
      roleId: "platform-lead",
      triggerType: "auto:health",
      runtime: "antigravity-cli",
      model: "gemini-pro-orchestrator-neon",
    });
    db.finishRun("run-fail-1", { status: "failed", errorText: "spawn ENOENT", durationMs: 250000 });
    for (let i = 0; i < 3; i++) {
      db.addTriggerLog("doc-auditor", "distill-company-memory", "triggered", "new journal", 0);
    }

    const wakeRes = runPrecheck("sample_daily_review_signals", {
      targetDir: tmp,
      params: { companyDir: tmp, dbPath, stateFile, windowHours: 24, slowRunMs: 180000 },
    });
    assert.equal(wakeRes.shouldWake, true);
    assert.equal(wakeRes.context.failedRuns.length, 1);
    assert.equal(wakeRes.context.slowRuns.length, 1);
    assert.equal(wakeRes.context.repeatedTriggers.length, 1);
    assert.equal(wakeRes.context.journalPainLines.length, 1);

    // Unchanged signals -> 0-token deduplicated
    const dedupRes = runPrecheck("sample_daily_review_signals", {
      targetDir: tmp,
      params: { companyDir: tmp, dbPath, stateFile, windowHours: 24, slowRunMs: 180000 },
    });
    assert.equal(dedupRes.shouldWake, false);
  } finally {
    db.close();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("40. P1 session resurrection race: in-flight run after resetEmployeeSession must not resurrect archived session", async () => {
  const { app, base } = makeTempCompany();
  try {
    // 1) Turn 1 establishes active session sess1
    const r1 = await app.orchestrator.executeRoleRun({ roleId: "ops-lead", prompt: "turn 1" });
    const sess1 = r1.sessionId;
    assert.ok(sess1);
    assert.equal(app.db.getActiveSession("ops-lead")?.active_session_id, sess1);

    // 2) Turn 2 runs slowly; resetEmployeeSession is called mid-flight
    const turn2Promise = app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      prompt: "__SIMULATE_SLOW_MS:200__",
    });
    await new Promise((r) => setTimeout(r, 50));

    const resetRes = app.orchestrator.resetEmployeeSession("ops-lead", {
      resetBy: "ceo",
      reason: "运行中重置",
    });
    assert.equal(resetRes.archivedSessionId, sess1);
    assert.equal(app.db.getActiveSession("ops-lead"), null);

    const r2 = await turn2Promise;
    assert.equal(r2.sessionId, sess1);
    assert.equal(app.db.getActiveSession("ops-lead"), null, "In-flight run must NOT resurrect archived session");
    assert.ok(app.db.listSessionHistory("ops-lead", 5).some((h) => h.session_id === sess1));
    assert.ok(app.db.listRoleEvents("ops-lead", 20).some((ev) => ev.event_type === "session_reset_skipped"));

    // 3) Turn 3 starts a fresh session
    const r3 = await app.orchestrator.executeRoleRun({ roleId: "ops-lead", prompt: "turn 3" });
    assert.notEqual(r3.sessionId, sess1);
    const active3 = app.db.getActiveSession("ops-lead");
    assert.equal(active3?.active_session_id, r3.sessionId);
    assert.equal(active3?.turn_count, 1);

    // 4) Brand-new run (no prior active session) reset mid-flight must also leave active session null
    const docPromise = app.orchestrator.executeRoleRun({
      roleId: "doc-auditor",
      prompt: "__SIMULATE_SLOW_MS:180__",
    });
    await new Promise((r) => setTimeout(r, 40));
    app.orchestrator.resetEmployeeSession("doc-auditor", { resetBy: "ops-lead", reason: "新会话前重置" });
    await docPromise;
    assert.equal(app.db.getActiveSession("doc-auditor"), null);
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("41. /api/state and co org expose queuedCount and prioritized queuedHead summary", async () => {
  const { app, base } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    // 1) Start a slow running task on ops-lead
    await app.orchestrator.delegateTask({
      fromRole: "ceo",
      toRole: "ops-lead",
      title: "当前慢任务",
      description: "__SIMULATE_SLOW_MS:260__",
      async: true,
    });
    await new Promise((r) => setTimeout(r, 50));

    // 2) Queue two tasks: normal priority then higher priority
    await app.orchestrator.delegateTask({
      fromRole: "ceo",
      toRole: "ops-lead",
      title: "排队任务A",
      description: "普通排队任务",
      async: true,
    });
    const highPriorityPromise = app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      prompt: "优先核对",
      title: "高优排队任务B",
      priority: 15,
    });

    // 3) Check /api/state reflects queuedCount & queuedHead
    const state = await (await fetch(`${baseUrl}/api/state`)).json();
    const ops = state.employees.find((e) => e.id === "ops-lead");
    const doc = state.employees.find((e) => e.id === "doc-auditor");
    assert.equal(ops.state.status, "working");
    assert.equal(ops.state.queuedCount, 2);
    assert.equal(ops.state.queuedHead, "高优排队任务B");
    assert.equal(doc.state.queuedCount, 0);
    assert.equal(doc.state.queuedHead, "");

    assert.ok(formatOrgLine(ops).includes("| 排队:2 (高优排队任务B)"));
    assert.equal(formatOrgLine(doc).includes("排队:"), false);

    // 4) Check `co org` CLI output
    const coScript = path.join(app.paths.codeDir, "bin", "co.mjs");
    const { stdout } = await execFileAsync(process.execPath, [coScript, "org"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_COMPANY_URL: baseUrl },
      timeout: 8000,
    });
    const lines = stdout.trim().split("\n");
    const opsLine = lines.find((l) => l.includes("ops-lead"));
    const docLine = lines.find((l) => l.includes("doc-auditor"));
    assert.ok(opsLine && opsLine.includes("[working]") && opsLine.includes("| 排队:2 (高优排队任务B)"), `Unexpected opsLine: ${opsLine}`);
    assert.ok(docLine && !docLine.includes("排队:"), `Unexpected docLine: ${docLine}`);

    await highPriorityPromise;
    await app.orchestrator.waitForDrain();

    // 5) After drain, queuedCount & queuedHead reset cleanly
    const afterState = await (await fetch(`${baseUrl}/api/state`)).json();
    const opsAfter = afterState.employees.find((e) => e.id === "ops-lead");
    assert.equal(opsAfter.state.queuedCount, 0);
    assert.equal(opsAfter.state.queuedHead, "");
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("42. T2 Direct T3 Org Authority Hard Contract across /api/roles, co role CLI, inline actions, and prompt", async () => {
  const { app, base } = makeTempCompany();
  app.registry.saveRole({
    id: "research-lead",
    name: "Research Lead",
    title: "Research Lead",
    tier: 2,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
  });
  app.registry.saveRole({
    id: "glm-analyst",
    name: "GLM Analyst",
    title: "Specialist",
    tier: 3,
    reportsTo: "research-lead",
    runtime: "mock",
    model: "mock-1",
  });

  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    // Prompt builder exposes T2 direct-T3 `co role` instructions and boundary
    const opsPrompt = buildRoleSystemPrompt({
      role: app.registry.get("ops-lead"),
      companyConfig: app.companyConfig,
      memoryIndexText: "",
      directReports: app.registry.getDirectReports("ops-lead"),
      paths: app.paths,
      cwd: base,
    });
    assert.ok(opsPrompt.includes("仅限自主增删改直属 Tier 3 岗位"));
    assert.ok(opsPrompt.includes('reportsTo: "ops-lead"') && opsPrompt.includes("co role hire"));

    app.registry.saveRole({ id: "legacy-director", tier: 1, runtime: "mock" });
    const legacyControl = await fetch(`${baseUrl}/api/company/autonomy`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "legacy-director" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(legacyControl.status, 403);

    app.registry.saveRole({
      id: "explicit-admin", tier: 2, runtime: "mock", authority: { canManagePlatform: true, canOperateRemoteInfra: true },
    });
    const detail = (await (await fetch(`${baseUrl}/api/roles/explicit-admin`)).json()).role;
    assert.equal(detail.authority.canOperateRemoteGpu, true);
    const legacyPatch = await fetch(`${baseUrl}/api/roles`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...detail, name: "Edited by a legacy client", authority: { canOperateRemoteGpu: detail.authority.canOperateRemoteGpu },
      }),
    });
    assert.equal(legacyPatch.status, 200);
    assert.equal(app.registry.get("explicit-admin").authority.canOperateRemoteInfra, true);
    assert.equal(app.registry.get("explicit-admin").authority.canManagePlatform, true);

    const legacyRoleDir = path.join(app.paths.rolesDir, "legacy-ops");
    fs.mkdirSync(legacyRoleDir);
    fs.writeFileSync(path.join(legacyRoleDir, "role.json"), JSON.stringify({
      id: "legacy-ops", name: "Legacy Ops", tier: 2, reportsTo: "ceo",
      runtime: "mock", provider: "mock", model: "mock-1", thinking: "low",
    }));
    app.registry.loadAll();
    const legacyRole = (await (await fetch(`${baseUrl}/api/roles/legacy-ops`)).json()).role;
    for (const key of ["canGitPush", "canManageOrg", "canOperateRemoteGpu"]) assert.equal(legacyRole.authority[key], true);
    const legacySave = await fetch(`${baseUrl}/api/roles`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...legacyRole, name: "Legacy Ops renamed",
        authority: Object.fromEntries(["canGitPush", "canManageOrg", "canOperateRemoteGpu"].map(key => [key, legacyRole.authority[key]])),
      }),
    });
    assert.equal(legacySave.status, 200);
    for (const key of ["canGitPush", "canManageOrg", "canOperateRemoteInfra"]) {
      assert.equal(app.registry.get("legacy-ops").authority[key], true);
    }

    // 1) ops-lead (T2) creates and updates own direct T3 via /api/roles
    const hireRes = await fetch(`${baseUrl}/api/roles`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
      body: JSON.stringify({
        id: "ops-sub",
        name: "Ops Sub",
        title: "Direct T3",
        runtime: "mock",
        model: "mock-1",
      }),
    });
    assert.equal(hireRes.status, 200);
    const hired = (await hireRes.json()).role;
    assert.equal(hired.tier, 3);
    assert.equal(hired.reportsTo, "ops-lead");
    assert.equal(hired.authority.canManageOrg, false);

    const updRes = await fetch(`${baseUrl}/api/roles`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
      body: JSON.stringify({ ...hired, title: "Updated Direct T3" }),
    });
    assert.equal(updRes.status, 200);
    assert.equal(app.registry.get("ops-sub").title, "Updated Direct T3");

    // 2) T2 privilege escalation / cross-department / CEO / other T2 mutations -> 403
    app.configStore.saveConfig({ platformAdminRoles: ["configured-admin"] });
    for (const [desc, payload] of [
      ["promote own T3 to T2", { ...hired, tier: 2 }],
      ["reassign own T3 to ceo", { ...hired, reportsTo: "ceo" }],
      ["grant canManageOrg to T3", { ...hired, authority: { canManageOrg: true } }],
      ["grant canManagePlatform to T3", { ...hired, authority: { canManagePlatform: true } }],
      ["reserve a configured platform admin role", { id: "configured-admin", runtime: "mock" }],
      ["create T3 under research-lead", { id: "cross-sub", tier: 3, reportsTo: "research-lead", runtime: "mock", model: "mock-1" }],
      ["update other dept T3", { ...app.registry.get("glm-analyst"), title: "hijacked" }],
      ["update other T2", { ...app.registry.get("research-lead"), title: "hijacked" }],
      ["update ceo", { ...app.registry.get("ceo"), title: "hijacked" }],
    ]) {
      const r = await fetch(`${baseUrl}/api/roles`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 403, `Expected 403 when ops-lead tries to ${desc}, got ${r.status}`);
    }

    for (const target of ["glm-analyst", "research-lead", "ceo"]) {
      const del = await fetch(`${baseUrl}/api/roles/${target}`, {
        method: "DELETE",
        headers: { "X-Caller-Role": "ops-lead" },
      });
      assert.equal(del.status, 403, `Expected 403 when ops-lead tries DELETE ${target}`);
    }

    // 3) Tier 3 caller is always 403 on create / update / delete
    const t3Create = await fetch(`${baseUrl}/api/roles`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "doc-auditor" },
      body: JSON.stringify({ id: "t3-spawn", tier: 3, reportsTo: "doc-auditor", runtime: "mock", model: "mock-1" }),
    });
    assert.equal(t3Create.status, 403);
    const t3Del = await fetch(`${baseUrl}/api/roles/ops-sub`, {
      method: "DELETE",
      headers: { "X-Caller-Role": "doc-auditor" },
    });
    assert.equal(t3Del.status, 403);

    // 4) Inline actions also enforce T2 direct-T3 boundary
    const inlineEvents = [];
    app.orchestrator._applyInlineActions({
      role: app.registry.get("ops-lead"),
      roleId: "ops-lead",
      objectiveId: null,
      actions: [
        { type: "delete_role", id: "glm-analyst" },
        { type: "update_role", id: "research-lead", patch: { title: "bad" } },
      ],
      emitEvent: (ev) => inlineEvents.push(ev),
    });
    assert.ok(app.registry.get("glm-analyst"), "Cross-department T3 must survive T2 inline delete");
    assert.equal(inlineEvents.filter((e) => e.type === "org_change_denied").length, 2);

    // 5) `co role delete ops-sub` succeeds for ops-lead via X-Caller-Role
    const coScript = path.join(app.paths.codeDir, "bin", "co.mjs");
    const { stdout: delOut } = await execFileAsync(process.execPath, [coScript, "role", "delete", "ops-sub"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ops-lead" },
      timeout: 8000,
    });
    assert.ok(delOut.includes("已删除岗位: ops-sub"));
    assert.equal(app.registry.get("ops-sub"), null);
    assert.equal(checkOrgManagementPermission({ callerId: "owner", action: "delete", targetId: "ceo" }).ok, false);
  } finally {
    app.close();
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("42b. Role and session reset clear real failures, respect the reporting chain and preserve active work", async t => {
  const { app, base } = makeTempCompany();
  const orch = app.orchestrator, id = "doc-auditor";
  t.after(async () => { await orch.waitForDrain(); app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  app.registry.saveRole({ ...app.registry.get(id), circuitBreaker: { maxConsecutiveErrors: 3 } });
  app.registry.saveRole({ id: "other-lead", tier: 2, reportsTo: "ceo", runtime: "mock" });
  app.registry.saveRole({ id: "other-dev", tier: 3, reportsTo: "other-lead", runtime: "mock" });
  const client = testConsole(app);
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + app.server.address().port;
  const cli = (...args) => execFileAsync(process.execPath, [path.join(app.paths.codeDir, "bin/co.mjs"), ...args],
    { env: { ...process.env, AGENT_COMPANY_AUTH_TOKEN: client.token, AGENT_COMPANY_URL: url, AGENT_COMPANY_CALLER_ROLE: "ops-lead" } });
  const post = (caller, target, action = "reset-breaker", body) => client.fetch(`${url}/api/roles/${target}/${action}`, {
    method: "POST", headers: caller ? { "X-Caller-Role": caller } : {}, body: JSON.stringify(body),
  });
  const state = () => orch.getEmployeeState(id);
  await assert.rejects(cli("role", "reset"), /用法: co role reset/);
  for (const [caller, target] of [["ops-lead", "ceo"], ["ops-lead", "other-lead"], ["ops-lead", "other-dev"], [id, id]]) {
    assert.equal((await post(caller, target)).status, 403);
  }
  assert.equal((await post("other-lead", id, "new-session")).status, 403);
  assert.equal((await post(null, id, "new-session?callerRole=other-lead", { resetBy: "ceo" })).status, 403);
  for (const body of [{ resetBy: "ops-lead" }, undefined]) {
    const res = await post(null, id, "new-session", body);
    assert.deepEqual([res.status, (await res.json()).resetBy], [200, body?.resetBy ?? "owner"]);
  }
  for (const caller of ["owner", "ceo", null]) assert.equal((await post(caller, "other-lead")).status, 200);

  for (const [cmd, sub] of [["role", "reset"], ["session", "new"]]) {
    for (const count of [1, 3]) {
      await orch.executeRoleRun({ roleId: id, prompt: "建立业务会话" });
      const session = app.db.getActiveSession(id);
      for (let i = 0; i < count; i++) {
        await assert.rejects(orch.executeRoleRun({ roleId: id, prompt: "__SIMULATE_ERROR__" }), /Simulated worker failure/);
      }
      await orch.waitForDrain();
      assert.equal(state().status, count === 3 ? "tripped" : "error");
      assert.equal(state().consecutiveErrors, count);
      assert.ok(state().lastError);
      await cli(cmd, sub, id);
      assert.deepEqual([state().status, state().consecutiveErrors, state().lastError], ["idle", 0, ""]);
      assert.deepEqual(app.db.getActiveSession(id), cmd === "session" ? null : session);
    }
  }
  assert.match((await cli("org")).stdout, /doc-auditor[^\n]*\[idle\s*\][^\n]*连续异常 0 次/);
  const run = orch.executeRoleRun({ roleId: id, prompt: "__SIMULATE_SLOW_MS:5000__" }).catch(err => err.code);
  try {
    const before = orch.setEmployeeState(id, { consecutiveErrors: 1, lastError: "old", stuckSuspected: true, stuckReason: "silence" });
    assert.equal(before.status, "working");
    const { state: after } = await (await post("ops-lead", id)).json();
    assert.deepEqual(after, { ...before, consecutiveErrors: 0, lastError: "", stuckSuspected: false, stuckReason: "" });
  } finally { orch.abortRoleRun(id); }
  assert.equal(await run, "ABORTED");
});

test("43. Codex stale session auto-recreates once & UI/desktop shell slimming invariants hold", async () => {
  assert.equal(CODEX_STALE_SESSION_RE.test("no rollout found for thread id abc (code -32600)"), true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-codex-stale-"));
  try {
    const logFile = path.join(tmp, "calls.jsonl");
    const driverJs = path.join(tmp, "fake-codex-stale.mjs");
    fs.writeFileSync(
      driverJs,
      `import fs from "node:fs";
const logFile = process.env.FAKE_CODEX_LOG;
const mode = process.env.FAKE_CODEX_MODE || "stale_resume";
const stdinText = fs.readFileSync(0, "utf8");
const args = process.argv.slice(2);
const entries = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean) : [];
const n = entries.length + 1;
fs.appendFileSync(logFile, JSON.stringify({ n, args, stdinText }) + "\\n", "utf8");
if (mode === "stale_resume" && n === 1) {
  console.log(JSON.stringify({ type: "error", message: "thread/resume failed: no rollout found for thread id stale-thread-001 (code -32600)" }));
  process.exit(1);
}
if (mode === "stale_after_tool") {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "stale-thread-001" }));
  console.log(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "echo hi" } }));
  console.log(JSON.stringify({ type: "error", message: "no rollout found for thread id stale-thread-001" }));
  process.exit(1);
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-recreated-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Recreated fresh session OK" } }));
process.exit(0);
`,
      "utf8"
    );

    const fakeBin = path.join(tmp, process.platform === "win32" ? "fake-codex.cmd" : "fake-codex");
    if (process.platform === "win32") {
      fs.writeFileSync(fakeBin, `@echo off\r\n"${process.execPath}" "${driverJs}" %*\r\n`, "utf8");
    } else {
      fs.writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${driverJs}" "$@"\n`, "utf8");
      fs.chmodSync(fakeBin, 0o755);
    }

    const role = {
      id: "stale-tester",
      name: "Stale Tester",
      runtime: "codex",
      model: "gpt-6.3-astra",
      thinking: "high",
      guardrails: { permissionMode: "full" },
    };

    const events = [];
    const res = await runWorker({
      role,
      prompt: "short delta",
      systemPrompt: "FULL_SYSTEM_PROMPT",
      resumeAnchor: "[当前目录]",
      cwd: tmp,
      sessionId: "stale-thread-001",
      companyConfig: { runtimeDefaults: { codexBin: fakeBin } },
      env: { ...process.env, FAKE_CODEX_LOG: logFile, FAKE_CODEX_MODE: "stale_resume" },
      retryDelaysMs: [10],
      onEvent: (ev) => events.push(ev),
    });

    const calls = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args.includes("resume"), true);
    assert.equal(calls[0].args.includes("stale-thread-001"), true);
    assert.equal(calls[1].args.includes("resume"), false, "Recreated attempt must run fresh exec without resume");
    assert.equal(calls[1].stdinText, "FULL_SYSTEM_PROMPT\n\n---\n\nshort delta");
    assert.equal(res.sessionId, "thr-recreated-1");
    assert.equal(res.sessionRecreated, true);
    assert.equal(res.text, "Recreated fresh session OK");
    assert.ok(events.some((e) => String(e.summary || "").includes("重开新会话")));

    // After a tool call occurs, stale-session message must NOT trigger recreation
    fs.writeFileSync(logFile, "", "utf8");
    await assert.rejects(
      () =>
        runWorker({
          role,
          prompt: "after tool",
          cwd: tmp,
          sessionId: "stale-thread-001",
          companyConfig: { runtimeDefaults: { codexBin: fakeBin } },
          env: { ...process.env, FAKE_CODEX_LOG: logFile, FAKE_CODEX_MODE: "stale_after_tool" },
          retryDelaysMs: [10],
        }),
      /no rollout found/
    );
    const afterToolCalls = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(afterToolCalls.length, 1);

    // Frontend & desktop shell slimming invariants
    const codeRoot = path.resolve(import.meta.dirname, "..");
    const topbarSrc = fs.readFileSync(path.join(codeRoot, "ui", "js", "views", "topbar.js"), "utf8");
    const modalsSrc = fs.readFileSync(path.join(codeRoot, "ui", "js", "views", "modals.js"), "utf8");
    const loadingSrc = fs.readFileSync(path.join(codeRoot, "desktop", "loading.html"), "utf8");
    assert.equal(topbarSrc.includes("0-Token"), false);
    assert.equal(topbarSrc.includes("dailyBriefingTime"), false);
    assert.equal(modalsSrc.includes("login:gemini"), false);
    assert.equal(modalsSrc.includes("login:codex"), false);
    assert.ok(modalsSrc.includes("syncThinkingOptions") && modalsSrc.includes("onModelEdited"));
    assert.ok(loadingSrc.includes('st.mode === "remote"'));
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test("runAntigravityWorker rejects empty SUCCESS response when denied_actions is non-empty (even after THINKING text)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-agy-denied-"));
  try {
    const driver = path.join(tmp, "fake-agy.mjs");
    fs.writeFileSync(
      driver,
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", () => {
  console.error("agy: no output produced — tool auto-denied");
  console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 0, state: "DONE", type: "THINKING", text: "Checking diff first" } }));
  console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "DONE", type: "TOOL", tool_name: "run_command" } }));
  console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv-1", status: "SUCCESS", response: "", denied_actions: [{ action: "command", display_name: "Bash" }] } }));
  rl.close();
});
`,
      "utf8"
    );
    const bin = path.join(tmp, "fake-agy");
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${driver}" "$@"\n`, { mode: 0o755 });
    const role = { id: "reviewer", name: "Reviewer", model: "gemini-helium-low", guardrails: { permissionMode: "read-only" } };
    await assert.rejects(
      () => runAntigravityWorker({ role, prompt: "review", cwd: tmp, antigravityBin: bin, triggerType: "unbiased_review", env: process.env }),
      (err) => {
        assert.match(err.message, /自动拒绝.*command/);
        assert.equal(err.workerTransient, false);
        return true;
      }
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
