import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCompanyApp } from "../src/server.mjs";
import { runAntigravityWorker } from "../src/execution/adapters/antigravity-adapter.mjs";
import { runWorker } from "../src/execution/adapters/index.mjs";
import { TASK_STATUS } from "../src/domain/types.mjs";

function makeTempCompany(t, roles = null) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "co-3stalls-"));
  const companyDir = path.join(base, "hq");
  const codeDir = path.join(base, "code");
  fs.mkdirSync(path.join(companyDir, "roles"), { recursive: true });
  fs.mkdirSync(codeDir, { recursive: true });
  const defaultRoles = roles || [
    {
      id: "ceo",
      name: "CEO",
      tier: 1,
      reportsTo: "owner",
      enabled: true,
      maxConcurrency: 3,
      defaultDir: "workspaces/ceo",
      runtime: "mock",
      model: "mock-1",
      guardrails: { permissionMode: "full" },
    },
    {
      id: "platform-lead",
      name: "Platform Lead",
      tier: 2,
      reportsTo: "ceo",
      enabled: true,
      maxConcurrency: 2,
      defaultDir: "workspaces/platform-lead",
      runtime: "mock",
      model: "mock-1",
      guardrails: { permissionMode: "full" },
    },
    {
      id: "worker-a",
      name: "Worker A",
      tier: 3,
      reportsTo: "platform-lead",
      enabled: true,
      maxConcurrency: 2,
      defaultDir: "workspaces/worker-a",
      runtime: "mock",
      model: "mock-1",
      guardrails: { permissionMode: "full" },
    },
  ];
  for (const r of defaultRoles) {
    fs.mkdirSync(path.join(companyDir, "roles", r.id), { recursive: true });
    fs.writeFileSync(path.join(companyDir, "roles", r.id, "role.json"), JSON.stringify(r, null, 2));
  }
  const app = createCompanyApp({
    companyDir,
    codeDir,
    dbPath: path.join(base, "company.db"),
    startBackground: false,
  });
  t.after(() => {
    app.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  return { base, companyDir, codeDir, app };
}

function makeFakeAgy(t, scriptBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-agy-"));
  const bin = path.join(dir, "agy");
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, bin };
}

test("1a. handoff and terminal tasks do not linger in activeTaskIds/activeRoles while still blocking premature drain", async (t) => {
  const { app } = makeTempCompany(t);
  const orch = app.orchestrator;

  // Task A finishes and enters handoff (simulating startAsyncDelegation awaiting _evaluateBarrier)
  const taskA = app.db.createTask({
    id: "task-done-a",
    title: "Finished worker task",
    description: "done",
    createdBy: "ceo",
    assignedTo: "worker-a",
  });
  app.db.updateTask(taskA.id, { status: TASK_STATUS.DONE, resultSummary: "ok" });

  let idleFired = 0;
  const execA = orch._registerActiveExecution({ roleId: "worker-a", taskId: taskA.id, triggerType: "delegation_barrier" });

  // Stale DB guard: even before _markExecutionHandoff is called, a done task without live abort controller
  // is excluded from activeTaskIds/activeRoles while handoffCount keeps drain from firing prematurely.
  const workBefore = orch.getActiveWork();
  assert.deepEqual(workBefore.taskIds, []);
  assert.deepEqual(workBefore.roles, []);
  assert.equal(workBefore.handoffCount, 1);
  assert.equal(workBefore.count, 1);

  orch.queueIdleUpgrade({ requestedBy: "platform-lead", commitMessage: "test", onIdle: () => { idleFired += 1; } });
  orch._markExecutionHandoff(execA);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(idleFired, 0, "must NOT trigger onIdle during handoff window");
  assert.equal(orch.getPendingUpgrade()?.handoffCount, 1);
  assert.deepEqual(orch.getPendingUpgrade()?.activeTaskIds, []);

  // Once real downstream task B is active, activeCount reflects ONLY B (1, not 2)
  const taskB = app.db.createTask({
    id: "task-live-b",
    title: "Queued rewrite task",
    description: "running",
    createdBy: "system",
    assignedTo: "ceo",
  });
  const execB = orch._registerActiveExecution({ roleId: "ceo", taskId: taskB.id, triggerType: "ceo_report_gate_rewrite" });
  const workBoth = orch.getActiveWork();
  assert.deepEqual(workBoth.taskIds, ["task-live-b"]);
  assert.deepEqual(workBoth.roles, ["ceo"]);
  assert.equal(workBoth.handoffCount, 1);
  assert.equal(workBoth.count, 1);

  // Finishing both triggers onIdle once
  orch._finishActiveExecution(execB);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(idleFired, 0);
  orch._finishActiveExecution(execA);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(idleFired, 1);
});

test("1b. scheduler defers self-upgrade poll while waiting_for_idle (<15m) and lets it fire once cleared or past 15m", async (t) => {
  const { app } = makeTempCompany(t);
  const orch = app.orchestrator;
  const exec = orch._registerActiveExecution({ roleId: "worker-a", taskId: "task-busy-1", triggerType: "delegation_async" });
  orch.queueIdleUpgrade({ requestedBy: "platform-lead", commitMessage: "test", onIdle: () => {} });

  const dueAt = new Date(Date.now() - 1000).toISOString();
  const job = app.db.createScheduledJob({
    id: "sched-upgrade-check",
    fromRole: "platform-lead",
    toRole: "platform-lead",
    title: "edbcf52 上线后回检",
    description: "检查 co self-upgrade --status 是否仍 waiting_for_idle",
    scheduleType: "once",
    runAt: dueAt,
  });

  const deferred = await app.scheduler.checkScheduledJobs({ now: new Date() });
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0].outcome, "deferred_for_upgrade");
  assert.equal(app.db.getScheduledJob(job.id).status, "pending");
  assert.ok(Date.parse(app.db.getScheduledJob(job.id).run_at) > Date.now() + 30_000);

  // Escape hatch: once pendingUpgrade has waited >= 15m, allow the check job to fire
  orch.pendingUpgrade.queuedAt = new Date(Date.now() - 16 * 60_000).toISOString();
  app.db.updateScheduledJob(job.id, { runAt: dueAt });
  const firedAfterMaxWait = await app.scheduler.checkScheduledJobs({ now: new Date() });
  assert.equal(firedAfterMaxWait.length, 1);
  assert.equal(firedAfterMaxWait[0].outcome, "triggered");

  const firedTaskId = firedAfterMaxWait[0].taskId;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const st = app.db.getTask(firedTaskId)?.status;
    if (st === TASK_STATUS.DONE || st === TASK_STATUS.FAILED) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  orch._finishActiveExecution(exec);
  await new Promise((r) => setTimeout(r, 30));
});

test("2a. runAntigravityWorker triggers retryable firstEventTimeout with stderr diag when silent, and emits daemon restart status", async (t) => {
  const { dir, bin } = makeFakeAgy(
    t,
    `
    process.stdin.resume();
    process.stderr.write("internal server restart detected, reconnecting...\\n");
    setTimeout(() => {}, 10000);
    `
  );
  const events = [];
  await assert.rejects(
    () =>
      runAntigravityWorker({
        role: { id: "ceo", model: "gemini-test", guardrails: { permissionMode: "full" } },
        prompt: "hello",
        cwd: dir,
        antigravityBin: bin,
        env: { ...process.env },
        timeoutSec: 5,
        firstEventTimeoutMs: 500,
        onEvent: (ev) => events.push(ev),
      }),
    (err) => {
      assert.equal(err.firstEventTimeout, true);
      assert.equal(err.mayHaveActed, false);
      assert.equal(err.workerTransient, true);
      assert.match(err.message, /首包超时/);
      assert.match(err.message, /server restart/);
      return true;
    }
  );
  assert.ok(events.some((e) => e.type === "status" && /server restart/i.test(e.summary)));
});

test("2b. runWorker retries after antigravity firstEventTimeout and succeeds on attempt 2", async (t) => {
  const marker = path.join(os.tmpdir(), `agy-retry-${Date.now()}-${process.pid}`);
  t.after(() => fs.rmSync(marker, { force: true }));
  const { dir, bin } = makeFakeAgy(
    t,
    `
    const fs = require("node:fs");
    const marker = ${JSON.stringify(marker)};
    const attempt = fs.existsSync(marker) ? 2 : 1;
    fs.writeFileSync(marker, String(attempt));
    process.stdin.resume();
    if (attempt === 1) {
      setTimeout(() => {}, 10000);
    } else {
      process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_index: 1, type: "THINKING", state: "RUNNING" } }) + "\\n");
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: "conv-ok", response: "recovered" } }) + "\\n");
      }, 20);
    }
    `
  );
  const events = [];
  const res = await runWorker({
    role: { id: "ceo", runtime: "antigravity-cli", model: "gemini-test", guardrails: { permissionMode: "full" } },
    systemPrompt: "sys",
    prompt: "hi",
    cwd: dir,
    companyConfig: { runtimeDefaults: { antigravityBin: bin, antigravityFirstEventTimeoutMs: 600 } },
    retryDelaysMs: [10, 10, 10],
    env: { ...process.env },
    onEvent: (ev) => events.push(ev),
  });
  assert.equal(res.text, "recovered");
  assert.equal(res.sessionId, "conv-ok");
  assert.ok(events.some((e) => e.type === "worker_retry"));
});

test("3. CEO sessions do not hold global cwd: mutex locks, rewrite turns skip cwd locks, and topic sessions inherit projects/<slug>", async (t) => {
  const { companyDir, codeDir, app } = makeTempCompany(t);
  const orch = app.orchestrator;
  const ceoRole = app.registry.get("ceo");
  const devRole = app.registry.get("worker-a");

  // CEO coordination turns do NOT take automatic cwd: lock for platform codeDir, while explicit resourceLocks still work
  assert.deepEqual(orch._computeRequiredLocks(ceoRole, { cwd: codeDir, triggerType: "owner_chat" }), []);
  assert.deepEqual(orch._computeRequiredLocks(ceoRole, { cwd: codeDir, triggerType: "barrier_callback" }), []);
  assert.deepEqual(orch._computeRequiredLocks(ceoRole, { cwd: codeDir, triggerType: "owner_chat", resourceLocks: ["deploy:prod"] }), ["deploy:prod"]);

  // Explicit external repo outside codeDir on non-coord turns STILL preserves mutex lock contract (t22 compat)
  const extRepo = path.join(path.dirname(codeDir), "ext-repo");
  fs.mkdirSync(extRepo, { recursive: true });
  assert.equal(orch._computeRequiredLocks(ceoRole, { cwd: extRepo, triggerType: "manual" }).length, 1);

  // Rewrite trigger types never take cwd: lock even for non-CEO roles
  assert.deepEqual(orch._computeRequiredLocks(devRole, { cwd: codeDir, triggerType: "ceo_report_gate_rewrite" }), []);
  assert.deepEqual(orch._computeRequiredLocks(devRole, { cwd: codeDir, triggerType: "ceo_no_ask_retry" }), []);

  // Non-CEO normal write turns still acquire cwd: lock for external codeDir
  const devLocks = orch._computeRequiredLocks(devRole, { cwd: codeDir, triggerType: "delegation" });
  assert.equal(devLocks.length, 1);
  assert.ok(devLocks[0].startsWith("cwd:"));

  // Topic session with project_slug and empty cwd inherits projects/<slug>
  const projDir = path.join(companyDir, "projects", "acc-demo");
  fs.mkdirSync(projDir, { recursive: true });
  const topicRow = { id: "sess-topic-proj", kind: "topic", project_slug: "acc-demo", cwd: "" };
  assert.equal(orch._inheritedSessionCwd(topicRow, false), projDir);

  // Concurrency check: slow turn on sess-default-ceo sharing codeDir does NOT block ACC topic session
  const accSess = orch.createRoleTopicSession("ceo", { title: "ACC Topic", cwd: codeDir });
  const order = [];
  const slow = orch.executeRoleRun({
    roleId: "ceo",
    sessionId: "sess-default-ceo",
    cwd: codeDir,
    prompt: "__SIMULATE_SLOW_MS:260__ slow default",
    triggerType: "owner_chat",
  }).then((r) => { order.push("default_done"); return r; });
  await new Promise((r) => setTimeout(r, 30));
  const fast = orch.executeRoleRun({
    roleId: "ceo",
    sessionId: accSess.id,
    cwd: codeDir,
    prompt: "fast topic reply",
    triggerType: "barrier_callback",
  }).then((r) => { order.push("topic_done"); return r; });

  await Promise.all([slow, fast]);
  assert.deepEqual(order, ["topic_done", "default_done"], "topic session must NOT wait behind slow default session on shared cwd");
});
