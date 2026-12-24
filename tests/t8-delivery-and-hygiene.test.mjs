import { testConsole } from "./fixtures/console-client.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createCompanyApp } from "../src/server.mjs";
import { wakeDelegationCaller } from "../src/core/delegation.mjs";
import { runAntigravityWorker } from "../src/execution/adapters/antigravity-adapter.mjs";
import { BARRIER_TRIGGER_MODE, TASK_STATUS } from "../src/domain/types.mjs";

delete process.env.AGENT_COMPANY_AUTH_TOKEN;
delete process.env.AGENT_COMPANY_DEPTH;
delete process.env.AGENT_COMPANY_TASK_ID;
delete process.env.AGENT_COMPANY_OBJECTIVE_ID;
delete process.env.AGENT_COMPANY_CALLER_ROLE;

const execFileAsync = promisify(execFile);

async function waitFor(fn, { timeoutMs = 4000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeTempCompany(opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t8-delivery-"));
  const companyDir = path.join(base, "agent-hq");
  fs.mkdirSync(companyDir, { recursive: true });
  fs.writeFileSync(
    path.join(companyDir, "company.json"),
    JSON.stringify({
      name: "T8 Delivery & Hygiene HQ",
      defaultCwd: base,
      port: 0,
      autonomyEnabled: true,
      dailyBriefingTime: "18:00",
      runtimeDefaults: {},
    }),
    "utf8"
  );
  const app = createCompanyApp({ companyDir, startBackground: false, ...opts });
  app.registry.saveRole({
    id: "ceo",
    name: "CEO",
    title: "Chief Executive",
    tier: 1,
    reportsTo: "owner",
    runtime: "mock",
    model: "mock-1",
    charter: "Lead",
    sop: "Supervise",
  });
  app.registry.saveRole({
    id: "ops-lead",
    name: "Ops Lead",
    title: "Ops Lead",
    tier: 2,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
    charter: "Manage ops",
    sop: "Execute",
  });
  app.registry.saveRole({
    id: "doc-auditor",
    name: "Doc Auditor",
    title: "Doc Auditor",
    tier: 3,
    reportsTo: "ops-lead",
    runtime: "mock",
    model: "mock-1",
    charter: "Audit docs",
    sop: "Audit",
  });
  return { base, companyDir, app };
}

test("T8-1. Level 1 real-time soft inject: Antigravity NDJSON multi-turn protocol & Mock owner chat", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t8-agy-"));
  const fakeBin = path.join(base, "fake-agy.mjs");
  const pidFile = path.join(base, "fake-agy.pid");
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
const rl = readline.createInterface({ input: process.stdin });
let turn = 0;
let queue = Promise.resolve();
let inTotal = 0;
let outTotal = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const myTurn = ++turn;
  const content = msg?.message?.content || "";
  queue = queue.then(async () => {
    console.log(JSON.stringify({ step_update: { step_index: myTurn * 10, state: "RUNNING", tool_name: "bash" } }));
    await new Promise((r) => setTimeout(r, myTurn === 1 ? 140 : 40));
    inTotal += 50;
    outTotal += 25;
    console.log(JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        conversation_id: "conv-agy-live-1",
        response: \`TURN-\${myTurn}: \${content}\`,
        usage: { input_tokens: inTotal, output_tokens: outTotal },
      },
    }));
  });
});
rl.on("close", () => {
  queue.then(() => process.exit(0));
});
`,
    "utf8"
  );
  fs.chmodSync(fakeBin, 0o755);

  const { base: compBase, app } = makeTempCompany();
  const sseEvents = [];
  app.orchestrator.on("sse", (ev) => sseEvents.push(ev));

  try {
    // 1) Direct Antigravity adapter NDJSON multi-turn live inject while turn 1 tool is still running
    let liveHandle = null;
    const turn1Promise = runAntigravityWorker({
      role: { id: "ops-lead", model: "gemini-4-neon-high", thinking: "off", guardrails: { permissionMode: "full" } },
      prompt: "primary work",
      cwd: base,
      antigravityBin: fakeBin,
      onLiveChannel: (ch) => {
        liveHandle = ch;
      },
    });
    await waitFor(() => liveHandle && liveHandle.supportsSoftInject, { label: "fake agy live channel" });
    // Wait until turn 1 has entered its tool step, then soft-inject turn 2 without closing stdin
    await new Promise((r) => setTimeout(r, 40));
    const inj = liveHandle.inject("soft injected instruction");
    assert.equal(inj.accepted, true);

    const [res1, res2] = await Promise.all([turn1Promise, inj.promise]);
    assert.equal(res1.sessionId, "conv-agy-live-1");
    assert.equal(res1.text, "TURN-1: primary work");
    assert.equal(res1.inputTokens, 50);
    assert.equal(res2.sessionId, "conv-agy-live-1");
    assert.equal(res2.text, "TURN-2: soft injected instruction");
    assert.equal(res2.inputTokens, 50, "Per-turn delta must prevent cumulative token double-counting");
    assert.equal(liveHandle, null, "Live channel must clean up on close");

    // Verify child exited cleanly without hanging
    const childPid = Number(fs.readFileSync(pidFile, "utf8"));
    await waitFor(() => {
      try {
        process.kill(childPid, 0);
        return false;
      } catch {
        return true;
      }
    }, { label: "fake agy child exited" });

    // 2) Orchestrator L1 live soft inject vs fallback queuing via Mock adapter
    const slowPrimary = app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      prompt: "Primary __SIMULATE_SLOW_MS:220__",
      triggerType: "delegation",
    });
    await waitFor(() => app.orchestrator.activeLiveChannels.has("ops-lead"), { label: "ops-lead mock live channel" });

    const injectTask = app.db.createTask({
      id: "task-soft-inject-1",
      title: "Direct soft inject",
      description: "Check new metric",
      createdBy: "ceo",
      assignedTo: "ops-lead",
      depth: 1,
    });
    const injRun = await app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      taskId: injectTask.id,
      prompt: "立即顺带核对延迟分布",
      triggerType: "owner_chat",
    });
    assert.equal(injRun.softInjected, true);
    assert.match(injRun.text, /\[soft_injected\] 立即顺带核对延迟分布/);
    assert.ok(sseEvents.some((e) => e.type === "soft_injected" && e.data?.roleId === "ops-lead"));
    const primaryRes = await slowPrimary;
    assert.ok(primaryRes.text.includes("Ops Lead"), "Primary slow turn must finish without abort");
    assert.equal(app.db.getTask(injectTask.id).status, TASK_STATUS.DONE);


  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(compBase, { recursive: true, force: true });
  }
});

test("T8-2. Legacy soft steer interrupts, prunes only superseded items and runs ahead of the priority ladder", async () => {
  const { base, app } = makeTempCompany();
  const client = testConsole(app);
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const cliPath = path.resolve(process.cwd(), "bin/co.mjs");

  try {
    // Establish initial persistent session on ops-lead
    const init = await app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      prompt: "Init session",
      triggerType: "delegation",
    });
    const preservedId = init.sessionId;
    assert.ok(preservedId);

    // Start slow run so subsequent callbacks queue behind actor lock
    const slowRun = app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      prompt: "Old wrong direction __SIMULATE_SLOW_MS:2000__ __NO_LIVE_CHANNEL__",
      triggerType: "delegation",
    }).catch((err) => err);

    await waitFor(() => app.orchestrator.getEmployeeState("ops-lead")?.status === "working", {
      label: "ops-lead busy before interrupt steer",
    });

    const staleTask1 = app.db.createTask({
      id: "task-stale-cb-1",
      title: "Previous callback",
      description: "Should wait behind new delegation",
      createdBy: "doc-auditor",
      assignedTo: "ops-lead",
      depth: 0,
    });
    const cb1Promise = app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      taskId: staleTask1.id,
      prompt: "stale async callback",
      triggerType: "async_delegate_callback",
      coalesceKey: "async_delegate_callback:doc-auditor",
    });

    const staleTask2 = app.db.createTask({
      id: "task-stale-each-1",
      title: "Stale each_done",
      description: "Should also be pruned",
      createdBy: "barrier",
      assignedTo: "ops-lead",
      depth: 0,
    });
    const cb2Promise = app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      taskId: staleTask2.id,
      prompt: "stale each_done callback",
      triggerType: "barrier_each_done",
      barrierId: "bar-stale-1",
      coalesceKey: "barrier_each_done:bar-stale-1",
    });

    const orch = app.orchestrator;
    assert.equal(orch.steerRole("ops-lead", { requestedBy: "ceo", message: "old correction", queue: true }).queued, true);
    const submit = triggerType => orch.executeRoleRun({ roleId: "ops-lead", triggerType, prompt: triggerType });
    const auto = submit("auto");
    const final = submit("barrier_callback");
    const peer = submit("peer_ask");
    const delegated = await orch.delegateTask({
      fromRole: "ceo", toRole: "ops-lead", title: "上级新派急单", description: "新的正式任务", async: true,
    });
    const owner = submit("owner_chat");
    const pending = orch.roleQueues.get("ops-lead").pending;
    assert.deepEqual(pending.map(item => [item.triggerType, item.priority]), [
      ["steer", 20], ["owner_chat", 15], ["delegation", 10], ["peer_ask", 8],
      ["async_delegate_callback", 3], ["barrier_each_done", 3], ["barrier_callback", 3], ["auto", 0],
    ]);
    const starts = [];
    const seen = new Set();
    orch.on("sse", evt => {
      if (evt.type !== "run_event" || evt.data.roleId !== "ops-lead" || seen.has(evt.data.runId)) return;
      seen.add(evt.data.runId);
      starts.push(app.db.getRun(evt.data.runId).trigger_type);
    });

    const { stdout } = await execFileAsync(
      "node",
      [cliPath, "steer", "ops-lead", "立刻停止旧方向并切到新方案", "--mode", "soft"],
      { env: { ...process.env, AGENT_COMPANY_AUTH_TOKEN: client.token, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ceo" } }
    );
    assert.match(stdout, /已打断并保会话抢占纠偏/);
    assert.match(stdout, /清理过时排队 2 条/);

    const [cb1Res, cb2Res] = await Promise.all([cb1Promise, cb2Promise]);
    assert.ok(cb1Res.runId, "normal async callback survives the steer");
    assert.equal(cb2Res.skippedSuperseded, true);
    assert.equal(app.db.getTask(staleTask1.id).status, TASK_STATUS.DONE);
    assert.equal(app.db.getTask(staleTask2.id).status, TASK_STATUS.FAILED);

    assert.equal((await slowRun).code, "ABORTED");
    await Promise.all([auto, final, peer, owner]);
    await orch.waitForDrain();
    assert.equal(app.db.getTask(delegated.taskId).status, TASK_STATUS.DONE);
    assert.deepEqual(starts.slice(-7), ["steer", "owner_chat", "delegation", "peer_ask",
      "async_delegate_callback", "barrier_callback", "auto"]);
    assert.equal(app.db.getActiveSession("ops-lead")?.active_session_id, preservedId);
    assert.equal(app.db.listSessionHistory("ops-lead", 10).length, 0);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T8-3. Level 3 queue coalescing merges repeated callbacks & evicts barrier_each_done on barrier_callback", async () => {
  const { base, app } = makeTempCompany();
  try {
    const busy = app.orchestrator.executeRoleRun({
      roleId: "ceo",
      prompt: "Busy CEO __SIMULATE_SLOW_MS:200__ __NO_LIVE_CHANNEL__",
      triggerType: "manual",
    });
    await waitFor(() => app.orchestrator.getEmployeeState("ceo")?.status === "working", {
      label: "ceo busy for L3 test",
    });

    // Enqueue partial each_done callbacks under bar-l3 -> coalesce into 1 item -> evicted by barrier_callback
    const tEach1 = app.db.createTask({
      id: "t-each-1",
      title: "Each 1",
      description: "each 1",
      createdBy: "barrier",
      assignedTo: "ceo",
      depth: 0,
    });
    const tEach2 = app.db.createTask({
      id: "t-each-2",
      title: "Each 2",
      description: "each 2",
      createdBy: "barrier",
      assignedTo: "ceo",
      depth: 0,
    });
    const pEach1 = app.orchestrator.executeRoleRun({
      roleId: "ceo",
      taskId: tEach1.id,
      prompt: "each_done part 1",
      triggerType: "barrier_each_done",
      barrierId: "bar-l3",
      coalesceKey: "barrier_each_done:bar-l3",
    });
    const pEach2 = app.orchestrator.executeRoleRun({
      roleId: "ceo",
      taskId: tEach2.id,
      prompt: "each_done part 2",
      triggerType: "barrier_each_done",
      barrierId: "bar-l3",
      coalesceKey: "barrier_each_done:bar-l3",
    });

    // Two async_delegate_callback items with same coalesceKey merge into single run
    const tAsync1 = app.db.createTask({
      id: "t-async-cb-1",
      title: "Async cb 1",
      description: "cb 1",
      createdBy: "ops-lead",
      assignedTo: "ceo",
      depth: 0,
    });
    const tAsync2 = app.db.createTask({
      id: "t-async-cb-2",
      title: "Async cb 2",
      description: "cb 2",
      createdBy: "ops-lead",
      assignedTo: "ceo",
      depth: 0,
    });
    const pAsync1 = app.orchestrator.executeRoleRun({
      roleId: "ceo",
      taskId: tAsync1.id,
      prompt: "FIRST_CALLBACK_SEGMENT",
      triggerType: "async_delegate_callback",
      coalesceKey: "async_delegate_callback:ops-lead",
    });
    const pAsync2 = app.orchestrator.executeRoleRun({
      roleId: "ceo",
      taskId: tAsync2.id,
      prompt: "SECOND_CALLBACK_SEGMENT",
      triggerType: "async_delegate_callback",
      coalesceKey: "async_delegate_callback:ops-lead",
    });

    // Two independent delegation tasks must NEVER coalesce
    const pDel1 = app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      prompt: "Delegation one",
      triggerType: "delegation",
    });
    const pDel2 = app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      prompt: "Delegation two",
      triggerType: "delegation",
    });

    // Enqueue final barrier_callback for bar-l3 -> evicts tEach1 & tEach2
    const tFinalBar = app.db.createTask({
      id: "t-bar-final",
      title: "Barrier final",
      description: "final",
      createdBy: "barrier",
      assignedTo: "ceo",
      depth: 0,
    });
    const pFinalBar = app.orchestrator.executeRoleRun({
      roleId: "ceo",
      taskId: tFinalBar.id,
      prompt: "[BARRIER_AGGREGATION_CALLBACK]\n触发原因：all_done",
      triggerType: "barrier_callback",
      barrierId: "bar-l3",
    });

    const runsBeforeDrain = app.db.listRunsByRole("ceo", 30).length;
    const [each1Res, each2Res, async1Res, async2Res, finalBarRes] = await Promise.all([
      pEach1,
      pEach2,
      pAsync1,
      pAsync2,
      pFinalBar,
    ]);
    await Promise.all([busy, pDel1, pDel2]);

    assert.equal(each1Res.skippedSuperseded, true);
    assert.equal(each2Res.skippedSuperseded, true);
    assert.equal(app.db.getTask(tEach1.id).status, TASK_STATUS.FAILED);
    assert.equal(app.db.getTask(tEach2.id).status, TASK_STATUS.FAILED);
    assert.match(app.db.getTask(tEach1.id).result_summary, /已被批次最终聚合汇报覆盖/);

    assert.equal(async1Res.runId, async2Res.runId, "Coalesced callbacks must share exact single execution run");
    assert.equal(app.db.getTask(tAsync1.id).status, TASK_STATUS.DONE);
    assert.equal(app.db.getTask(tAsync2.id).status, TASK_STATUS.DONE);
    assert.equal(app.db.getTask(tFinalBar.id).status, TASK_STATUS.DONE);
    assert.ok(finalBarRes.text.includes("CEO 多部门批次汇总"));

    const runsAfterDrain = app.db.listRunsByRole("ceo", 30);
    // 1 busy run (already started before runsBeforeDrain) + 1 coalesced async_delegate_callback + 1 barrier_callback = +2 new runs
    assert.equal(runsAfterDrain.length, runsBeforeDrain + 2);
    const mergedRun = runsAfterDrain.find((r) => r.trigger_type === "async_delegate_callback");
    assert.ok(mergedRun.prompt_preview.includes("FIRST_CALLBACK_SEGMENT"));
    assert.ok(mergedRun.prompt_preview.includes("SECOND_CALLBACK_SEGMENT"));
    assert.ok(mergedRun.prompt_preview.includes("---"));
    assert.equal(app.db.listRunsByRole("ops-lead", 10).length, 2, "Independent delegation runs must stay 2");
    const busyRun = app.db.listRunsByRole("ceo", 30).find((r) => r.trigger_type === "manual");
    const blockedEvents = app.db.db
      .prepare("SELECT run_id, payload_json FROM run_events WHERE role_id = 'ceo' AND event_type = 'status' AND payload_json LIKE '%callback_queued_behind_active_turn%'")
      .all();
    const blockedTypes = new Set(blockedEvents.map((row) => JSON.parse(row.payload_json).triggerType));
    assert.deepEqual([...blockedTypes].sort(), ["async_delegate_callback", "barrier_callback", "barrier_each_done"]);
    assert.ok(blockedEvents.every((row) => row.run_id === busyRun?.id), "Blocked notice must attach to primary busy run");
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T8-3b. Callback-blocked notice targets primary run only, ignores non-callbacks/other sessions, and isolates errors", async () => {
  const { app, base } = makeTempCompany();
  try {
    const o = app.orchestrator;
    const sess = app.db.ensureDefaultRoleSession("ceo").id;
    o.activeAbortControllers.set("run-stateless", { runId: "run-stateless", roleId: "ceo", roleSessionId: sess, primary: false });
    o.activeAbortControllers.set("run-primary", { runId: "run-primary", roleId: "ceo", roleSessionId: sess, primary: true });
    let release;
    const gate = new Promise((r) => { release = r; });
    const q = { activeCount: 1, activeSessionIds: new Set([sess]), pending: [] };
    o.roleQueues.set("ceo", q);

    // Non-callback and cross-session items must not emit notices
    const pNonCb = o.enqueueForRole("ceo", async () => "ok", { triggerType: "delegation", roleSessionId: sess, label: "普通派单" });
    const pOtherSess = o.enqueueForRole("ceo", async () => "ok", { triggerType: "barrier_callback", roleSessionId: "sess-other", label: "跨会话回调" });
    const noticeCount = () => app.db.db
      .prepare("SELECT run_id, payload_json FROM run_events WHERE event_type = 'status' AND payload_json LIKE '%callback_queued_behind_active_turn%'")
      .all();
    assert.equal(noticeCount().length, 0);

    // Primary-only attribution when stateless run was inserted first
    const pCb = o.enqueueForRole("ceo", () => gate, { triggerType: "barrier_callback", roleSessionId: sess, barrierId: "bar-obs", taskId: "t-obs", label: "同会话聚合" });
    const rows = noticeCount();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].run_id, "run-primary");

    // Exception isolation: addRunEvent / broadcast throwing must never reject the queued callback promise
    const origAdd = app.db.addRunEvent.bind(app.db);
    const origBroadcast = o.broadcast.bind(o);
    app.db.addRunEvent = () => { throw new Error("db boom"); };
    const pDbErr = o.enqueueForRole("ceo", async () => "db-survived", { triggerType: "async_delegate_callback", roleSessionId: sess, label: "DB异常隔离" });
    app.db.addRunEvent = origAdd;
    o.broadcast = (event, payload) => { if (event === "run_event") throw new Error("sse boom"); return origBroadcast(event, payload); };
    const pSseErr = o.enqueueForRole("ceo", async () => "sse-survived", { triggerType: "barrier_each_done", roleSessionId: sess, label: "SSE异常隔离" });
    o.broadcast = origBroadcast;

    // Drain queued items manually
    q.activeCount = 0;
    q.activeSessionIds.clear();
    o.activeAbortControllers.clear();
    release("cb-ok");
    o._pumpRoleQueue("ceo");
    assert.deepEqual(await Promise.all([pNonCb, pOtherSess, pCb, pDbErr, pSseErr]), ["ok", "ok", "cb-ok", "db-survived", "sse-survived"]);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("Async reviews from different subordinates coalesce only within the same cwd", async t => {
  for (const sameCwd of [true, false]) {
    await t.test(sameCwd ? "same directory merges into one review" : "different directories run separately", async t => {
      const { base, app } = makeTempCompany();
      t.after(() => { app.close(); fs.rmSync(base, { recursive: true, force: true }); });
      app.registry.saveRole({ id: "research-lead", tier: 2, reportsTo: "ceo", runtime: "mock" });
      const { orchestrator: orch, db } = app;
      const other = fs.mkdtempSync(path.join(base, "different-work-"));
      const reports = [["ops-lead", "OPS_DELIVERY"], ["research-lead", "RESEARCH_DELIVERY"]];
      const gate = Promise.withResolvers();
      const busy = orch.enqueueForRole("ceo", () => gate.promise);
      const callbacks = [];
      let queued;
      try {
        for (const [i, [toRole, summary]] of reports.entries()) {
          const task = db.createTask({
            id: `source-${i}`, title: `交付 ${i}`, description: "验收", createdBy: "ceo", assignedTo: toRole,
          });
          db.updateTask(task.id, { status: TASK_STATUS.DONE, resultSummary: summary });
          callbacks.push(wakeDelegationCaller(orch, {
            callerRoleId: "ceo", toRole, task, cwd: i === 0 || sameCwd ? base : other,
            depth: 0, status: TASK_STATUS.DONE, summary,
          }));
        }
        queued = orch.getEmployeeState("ceo").queuedCount;
      } finally {
        gate.resolve();
        await Promise.all([busy, ...callbacks]);
      }

      const runs = db.listRunsByRole("ceo").filter(run => run.trigger_type === "async_delegate_callback");
      assert.equal(queued, sameCwd ? 1 : 2);
      assert.equal(runs.length, sameCwd ? 1 : 2);
      for (const [i, [fromRole, summary]] of reports.entries()) {
        const review = db.listTasks().find(task => task.parent_id === `source-${i}`);
        assert.deepEqual([review?.created_by, review?.assigned_to, review?.status], [fromRole, "ceo", TASK_STATUS.DONE]);
        const run = runs.find(row => row.prompt_preview.includes(summary));
        assert.ok(run, `missing report from ${fromRole}`);
        assert.equal(run.prompt_preview.includes(reports[1 - i][1]), sameCwd);
      }
    });
  }
});

test("T8-4. T3 safe delegation depth floor (registry & circuit breaker) prevents depth-2 false trips", async () => {
  const { base, app } = makeTempCompany();
  try {
    const saved = app.registry.saveRole({
      id: "low-depth-t3",
      name: "Low Depth T3",
      title: "Worker",
      tier: 3,
      reportsTo: "ops-lead",
      runtime: "mock",
      model: "mock-1",
      charter: "Work",
      sop: "Work",
      circuitBreaker: { maxDelegationDepth: 1 },
    });
    assert.ok(saved.circuitBreaker.maxDelegationDepth >= 3, "Registry must enforce >= 3 floor for Tier 3 roles");

    // Raw legacy role object bypassing registry still cannot false-trip at depth 2
    assert.doesNotThrow(() =>
      app.circuitBreaker.assertCanRun({
        role: { id: "legacy-t3", tier: 3, enabled: true, circuitBreaker: { maxDelegationDepth: 1 } },
        state: { status: "idle", consecutiveErrors: 0 },
        depth: 2,
      })
    );

    // End-to-end CEO(depth 0) -> T2(depth 1) -> T3(depth 2) delegation succeeds cleanly
    const t2Res = await app.orchestrator.delegateTask({
      fromRole: "ceo",
      toRole: "ops-lead",
      title: "T2 step",
      description: "Delegate down",
      depth: 0,
      async: false,
    });
    assert.ok(t2Res.taskId);
    const t3Res = await app.orchestrator.delegateTask({
      fromRole: "ops-lead",
      toRole: "low-depth-t3",
      title: "T3 step",
      description: "Depth 2 worker",
      depth: 1,
      async: false,
    });
    assert.equal(app.db.getTask(t3Res.taskId).status, TASK_STATUS.DONE);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T8-5. Deleting busy role aborts runs, clears queued zombie tasks & locks, converges Barrier, and startup sweeps orphans", async () => {
  const { base, companyDir, app } = makeTempCompany();
  const client = testConsole(app);
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    app.registry.saveRole({
      id: "temp-t3",
      name: "Temp T3",
      title: "Disposable Worker",
      tier: 3,
      reportsTo: "ops-lead",
      runtime: "mock",
      model: "mock-1",
      charter: "Temp",
      sop: "Temp",
    });

    const batch = await app.orchestrator.delegateBatch({
      fromRole: "ceo",
      title: "删岗收敛批次",
      triggerMode: BARRIER_TRIGGER_MODE.ALL_SETTLED,
      tasks: [
        { toRole: "temp-t3", title: "Temp running", description: "Slow __SIMULATE_SLOW_MS:2500__" },
        { toRole: "doc-auditor", title: "Sibling fast", description: "Fast task" },
      ],
    });
    const tempRunningTaskId = batch.tasks[0].taskId;
    await waitFor(() => app.orchestrator.getEmployeeState("temp-t3")?.status === "working", {
      label: "temp-t3 working inside barrier",
    });

    // Also enqueue an extra queued task on temp-t3
    const queuedTask = app.db.createTask({
      id: "temp-t3-queued",
      title: "Temp queued zombie",
      description: "Queued __SIMULATE_SLOW_MS:100__",
      createdBy: "ops-lead",
      assignedTo: "temp-t3",
      depth: 2,
    });
    const queuedPromise = app.orchestrator.executeRoleRun({
      roleId: "temp-t3",
      taskId: queuedTask.id,
      prompt: "queued work",
      triggerType: "delegation",
    });

    const delRes = await client.fetch(`${baseUrl}/api/roles/temp-t3`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.ok, true);
    assert.equal(app.registry.get("temp-t3"), null);

    const qRes = await queuedPromise;
    assert.equal(qRes.skippedDeletedRole, true);
    assert.equal(app.db.getTask(tempRunningTaskId).status, TASK_STATUS.FAILED);
    assert.equal(app.db.getTask(queuedTask.id).status, TASK_STATUS.FAILED);
    assert.ok(app.db.listRunsByRole("temp-t3", 5).every((r) => r.status !== "running"));
    assert.equal(
      [...app.orchestrator.activeExecutions.values()].filter((e) => e.roleId === "temp-t3").length,
      0,
      "All activeExecutions for deleted role must be released"
    );

    // Parent Barrier converges cleanly instead of hanging forever
    await waitFor(
      () => app.db.getBarrier(batch.barrierId)?.status === "completed",
      { timeoutMs: 3000, label: "barrier converges after subordinate role deleted" }
    );
    await waitFor(() => app.orchestrator.getActiveWork().count === 0, { label: "all barrier work drained" });

    // Orphaned historical zombie tasks for non-existent roles are also cleaned on startup sweep
    app.db.createTask({
      id: "ghost-zombie-task",
      title: "Historical ghost",
      description: "Leftover",
      createdBy: "ceo",
      assignedTo: "nonexistent-role-xyz",
      depth: 2,
    });
    app.db.updateTask("ghost-zombie-task", { status: TASK_STATUS.RUNNING });
    const orphanSweep = app.db.cleanupOrphanedRoleTasks(app.registry.list().map((r) => r.id));
    assert.ok(orphanSweep.cancelledTasks.some((t) => t.id === "ghost-zombie-task"));
    assert.equal(app.db.getTask("ghost-zombie-task").status, TASK_STATUS.FAILED);

    // Confirm createCompanyApp startup cleanup also sweeps orphaned role tasks automatically
    app.db.createTask({
      id: "ghost-boot-task",
      title: "Boot sweep ghost",
      description: "Leftover",
      createdBy: "ceo",
      assignedTo: "another-deleted-role",
      depth: 2,
    });
    app.close();

    const app2 = createCompanyApp({ companyDir, startBackground: false, cleanupInterrupted: true });
    try {
      assert.equal(app2.db.getTask("ghost-boot-task").status, TASK_STATUS.FAILED);
    } finally {
      app2.close();
    }
  } finally {
    try {
      app.close();
    } catch {}
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T8-6. soft_timeout auto-injects wrap-up reminder when hard timeout > soft, skips when timeout=0, and inject() dequeues exact failed entry", async () => {
  const agyBase = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t8-6-agy-"));
  const fakeBin = path.join(agyBase, "fake-agy-t86.mjs");
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let turn = 0;
let queue = Promise.resolve();
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const myTurn = ++turn;
  const content = msg?.message?.content || "";
  queue = queue.then(async () => {
    console.log(JSON.stringify({ step_update: { step_index: myTurn * 10, state: "RUNNING", tool_name: "bash" } }));
    await new Promise((r) => setTimeout(r, myTurn === 1 ? 140 : 30));
    console.log(JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        conversation_id: "conv-t86-1",
        response: \`TURN-\${myTurn}: \${content}\`,
        usage: { input_tokens: 10 * myTurn, output_tokens: 5 * myTurn },
      },
    }));
  });
});
rl.on("close", () => {
  queue.then(() => process.exit(0));
});
`,
    "utf8"
  );
  fs.chmodSync(fakeBin, 0o755);

  const { base, app } = makeTempCompany();
  const sseEvents = [];
  app.orchestrator.on("sse", (ev) => sseEvents.push(ev));

  try {
    // 1) softTimeoutSec=1, timeoutSec=4 with live channel -> auto-inject wrap-up reminder & finish cleanly
    const tWrap = app.db.createTask({
      id: "task-t86-wrapup",
      title: "Wrap-up inject check",
      description: "Slow task with hard timeout",
      createdBy: "ceo",
      assignedTo: "ops-lead",
      depth: 1,
    });
    const out1 = await app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      taskId: tWrap.id,
      prompt: "Run slow __SIMULATE_SLOW_MS:1300__",
      softTimeoutSec: 1,
      timeoutSec: 4,
      stuckSilenceMs: 0,
      notifyRole: "ceo",
    });
    assert.ok(out1.text.includes("Ops Lead"));
    assert.equal(app.db.getTask(tWrap.id).status, TASK_STATUS.DONE);

    const opsEvents = app.db.listRoleEvents("ops-lead", 30);
    const wrapEvt = opsEvents.find((e) => e.event_type === "soft_timeout_wrapup_injected");
    assert.ok(wrapEvt, "Expected soft_timeout_wrapup_injected run_event");
    assert.match(wrapEvt.summary, /距硬超时剩余 3s/);
    const softAlertEvt = opsEvents.find((e) => e.event_type === "soft_timeout");
    assert.ok(softAlertEvt);
    assert.match(softAlertEvt.summary, /已向在途会话自动注入收口提醒/);

    assert.ok(
      sseEvents.some(
        (e) =>
          e.type === "soft_injected" &&
          e.data?.roleId === "ops-lead" &&
          e.data?.triggerType === "soft_timeout_wrapup"
      )
    );

    // 2) timeoutSec=0 (no hard timeout) with softTimeoutSec=1 -> alerts manager only, NEVER auto-injects wrap-up
    const tUnlimited = app.db.createTask({
      id: "task-t86-unlimited",
      title: "Unlimited GPU task",
      description: "No hard timeout",
      createdBy: "ceo",
      assignedTo: "doc-auditor",
      depth: 1,
    });
    await app.orchestrator.executeRoleRun({
      roleId: "doc-auditor",
      taskId: tUnlimited.id,
      prompt: "Long job __SIMULATE_SLOW_MS:1250__",
      softTimeoutSec: 1,
      timeoutSec: 0,
      stuckSilenceMs: 0,
      notifyRole: "ops-lead",
    });
    assert.equal(app.db.getTask(tUnlimited.id).status, TASK_STATUS.DONE);
    const docEvents = app.db.listRoleEvents("doc-auditor", 30);
    assert.equal(docEvents.filter((e) => e.event_type === "soft_timeout_wrapup_injected").length, 0);
    const docSoftAlert = docEvents.find((e) => e.event_type === "soft_timeout");
    assert.ok(docSoftAlert);
    assert.match(docSoftAlert.summary, /未触发自动注入/);
    assert.ok(app.db.listMessages("ops-lead").some(m =>
      m.kind === "soft_timeout" && m.sender === "doc-auditor" && m.task_id === tUnlimited.id));
    assert.equal(
      sseEvents.some((e) => e.type === "soft_injected" && e.data?.roleId === "doc-auditor"),
      false
    );

    // 3) Precise dequeue on 2nd inject() write failure: 1st injected turn stays queued & resolves cleanly
    let liveHandle = null;
    const primaryPromise = runAntigravityWorker({
      role: { id: "ops-lead", model: "gemini-4-neon-high", thinking: "off", guardrails: { permissionMode: "full" } },
      prompt: "primary",
      cwd: agyBase,
      antigravityBin: fakeBin,
      onLiveChannel: (ch) => {
        liveHandle = ch;
      },
    });
    await waitFor(() => liveHandle && liveHandle.supportsSoftInject, { label: "t86 live handle" });

    const inj1 = liveHandle.inject("keep-first-turn");
    assert.equal(inj1.accepted, true);

    const inj2 = liveHandle.inject({
      toString() {
        throw new Error("simulated write failure");
      },
    });
    assert.equal(inj2.accepted, false);
    assert.match(String(inj2.error?.message || ""), /simulated write failure/);

    const [pRes, i1Res] = await Promise.all([primaryPromise, inj1.promise]);
    assert.equal(pRes.text, "TURN-1: primary");
    assert.equal(i1Res.text, "TURN-2: keep-first-turn");
  } finally {
    app.close();
    fs.rmSync(agyBase, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T8-7. The silence watchdog follows direct child activity and clears silence or repeat alerts on real progress", { timeout: 5000 }, async (t) => {
  const { app, base } = makeTempCompany();
  const { db, orchestrator: orch } = app;
  t.after(() => { app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const task = (id, parentId) => db.createTask({ id, parentId, title: id, description: id, createdBy: "ceo", assignedTo: "ops-lead" });
  task("parent", null);
  task("child", "parent");
  task("unrelated", "different-parent");
  const updates = [];
  const started = new Promise(resolve => {
    orch.on("sse", ({ type, data }) => {
      if (type === "employee_updated" && data.activeTaskId === "parent") updates.push(data);
      if (type === "run_event" && data.taskId === "parent" && data.summary.includes("慢任务")) resolve();
    });
  });
  const run = orch.executeRoleRun({
    roleId: "ops-lead", taskId: "parent", stuckSilenceMs: 100, softTimeoutSec: 0,
    prompt: "__SIMULATE_SLOW_MS:100__ __SIMULATE_REPEAT_LOOP:6__ __SIMULATE_GENERIC_TOOL_LOOP:4__",
  });
  await started;
  const tick = ms => t.mock.timers.tick(ms);
  tick(250); // The queued child is already older than the silence interval.
  db.updateTask("child", { status: "running" });
  tick(250);
  db.updateTask("child", { status: "done" });
  tick(100);
  db.createRun({ id: "child-run", roleId: "doc-auditor", taskId: "child", runtime: "mock", model: "mock" });
  db.addRunEvent("child-run", "doc-auditor", "message", "完成交接");
  db.finishRun("child-run", { status: "completed" });
  tick(100); // Only the child event is still recent.
  assert.equal(orch.getEmployeeState("ops-lead").stuckSuspected, false);
  assert.equal(db.listRoleEvents("ops-lead").filter(e => e.event_type === "stuck_suspected").length, 0);
  assert.equal(db.listCeoInbox().length, 0);
  tick(150); // The unrelated queued task must not mask the parent's silence.
  assert.equal(orch.getEmployeeState("ops-lead").stuckReason, "silence");
  assert.equal(db.listCeoInbox().filter(i => i.task_id === "parent").length, 1);
  await run;
  assert.deepEqual(updates.map(s => [s.stuckSuspected, s.stuckReason]), [[true, "silence"], [false, ""], [true, "repeat_loop"], [false, ""]]);
  assert.match(updates[1].currentActivity, /retry failed check/);
  assert.match(updates[3].currentActivity, /分析中/, "Generic thinking and tool events must not clear the repeat alert");
});

test("T8-8. A hard timeout preserves stage event IDs and conclusions through the async failure callback and resumes the first Codex thread in its explicit cwd", async (t) => {
  const { app, base } = makeTempCompany();
  t.after(() => { app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  const driver = path.join(base, "events.mjs");
  fs.writeFileSync(driver, `#!/usr/bin/env node
process.stdin.resume();
const emit = (type, item) => console.log(JSON.stringify({ type, item }));
if (process.argv.includes("resume")) {
  emit("item.completed", { type: "agent_message", text: JSON.stringify([process.argv.at(-2), process.cwd()]) });
  emit("turn.completed");
} else {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "first-codex-thread" }));
  for (const text of ["输入比对完成", "输出已保留   下一步复核"]) emit("item.completed", { type: "agent_message", text });
  for (let i = 0; i < 8; i++) emit("item.started", { type: "command_execution", command: "扫描-" + i + " " + "x".repeat(80) });
  setInterval(() => {}, 60000);
}
`, { mode: 0o755 });
  const bin = process.platform === "win32" ? path.join(base, "events.cmd") : driver;
  if (bin !== driver) fs.writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${driver}" %*\r\n`);
  app.configStore.saveConfig({ runtimeDefaults: { codexBin: bin } });
  app.registry.saveRole({ ...app.registry.get("ops-lead"), runtime: "codex" });
  const execute = app.orchestrator.executeRoleRun.bind(app.orchestrator);
  t.mock.method(app.orchestrator, "executeRoleRun", opts => execute({ ...opts, timeoutSec: 1, softTimeoutSec: 0 }));
  const cwd = fs.mkdtempSync(path.join(base, "explicit-"));
  const { taskId } = await app.orchestrator.delegateTask({
    fromRole: "ceo", toRole: "ops-lead", description: "保留验收阶段结论", async: true, wakeCaller: true, cwd,
  });
  await app.orchestrator.waitForDrain();
  const task = app.db.getTask(taskId);
  const [run] = app.db.listRunsByTask(taskId);
  const events = app.db.listRoleEvents("ops-lead").filter(e => e.run_id === run.id);
  const stages = events.filter(e => e.event_type === "message");
  assert.deepEqual(stages.map(e => e.summary), ["输入比对完成", "输出已保留   下一步复核"]);
  assert.equal(events.filter(e => e.event_type === "tool_start" && e.id > stages[1].id).length, 8);
  assert.equal(run.status, "failed");
  assert.equal(task.status, "failed");
  assert.ok(task.result_summary.length <= 1200);
  const head = `[run_id=${run.id}] | 阶段结论: [event_id=${stages[0].id} message] 输入比对完成 ; [event_id=${stages[1].id} message] 输出已保留 下一步复核`;
  const review = app.db.listTasks().find(row => row.parent_id === taskId && row.assigned_to === "ceo");
  assert.match(app.db.listRunsByTask(review.id)[0].prompt_preview, /^\[ASYNC_DELEGATION_CALLBACK\]/);
  const inbox = app.db.listCeoInbox().find(i => i.task_id === taskId);
  for (const text of [run.error_text, task.result_summary, events.find(e => e.event_type === "hard_timeout").summary, inbox.summary, review.description]) {
    assert.ok(text.includes(head), text);
  }
  const tail = task.result_summary.split(" | 末尾事件: ")[1].split(" -> ");
  assert.deepEqual(tail.map(s => s.match(/扫描-(\d)/)?.[1]), ["5", "6", "7"]);
  assert.ok(tail.every(s => s.length <= 45));
  const session = app.db.getRoleSession(run.session_id);
  assert.deepEqual([session.provider_session_id, session.cwd], ["first-codex-thread", cwd]);
  const resumed = await execute({ roleId: "ops-lead", sessionId: session.id, prompt: "续办", timeoutSec: 2 });
  assert.deepEqual(JSON.parse(resumed.text), [session.provider_session_id, cwd]);
});
