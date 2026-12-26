import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createCompanyApp } from "../src/server.mjs";
import { BARRIER_TRIGGER_MODE, TASK_STATUS } from "../src/domain/types.mjs";
import { deliverUnifiedReply, hasPendingSubtasksForOrigin, wakeDelegationCaller } from "../src/core/delegation.mjs";

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unified-reply-"));
  const companyDir = path.join(dir, "agent-hq");
  fs.mkdirSync(path.join(companyDir, "projects", "acc"), { recursive: true });
  fs.mkdirSync(path.join(companyDir, "projects", "proj-b"), { recursive: true });
  fs.writeFileSync(
    path.join(companyDir, "projects", "acc", "PROJECT.json"),
    JSON.stringify({ slug: "acc", name: "ACC Project" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(companyDir, "projects", "proj-b", "PROJECT.json"),
    JSON.stringify({ slug: "proj-b", name: "Project B" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(companyDir, "company.json"),
    JSON.stringify({ name: "Unified Reply HQ", defaultCwd: dir, port: 0 }),
    "utf8"
  );
  const app = createCompanyApp({ companyDir, startBackground: false });
  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock", model: "mock-1" });
  app.registry.saveRole({ id: "lead", name: "Lead", tier: 2, reportsTo: "ceo", runtime: "mock", model: "mock-1", maxConcurrency: 2 });
  app.registry.saveRole({ id: "eng-a", name: "Eng A", tier: 3, reportsTo: "lead", runtime: "mock", model: "mock-1" });
  app.registry.saveRole({ id: "eng-b", name: "Eng B", tier: 3, reportsTo: "lead", runtime: "mock", model: "mock-1" });
  app.registry.saveRole({ id: "eng-c", name: "Eng C", tier: 3, reportsTo: "eng-a", runtime: "mock", model: "mock-1" });
  t.after(() => {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, companyDir, app, orch: app.orchestrator, db: app.db };
}

test("1. ACC incident reproduction: CEO(acc) -> T2 -> batch(each_done) -> 2xT3 delivers final answer once to original project session", async (t) => {
  const { orch, db } = makeFixture(t);
  const ceoAccSess = orch.createRoleTopicSession("ceo", { title: "ACC", projectSlug: "acc" });
  const capturedPrompts = [];
  const ceoCallbackSnapshots = [];

  const origExec = orch.executeRoleRun.bind(orch);
  t.mock.method(orch, "executeRoleRun", async (opts) => {
    capturedPrompts.push({ roleId: opts.roleId, triggerType: opts.triggerType, sessionId: opts.sessionId, prompt: opts.prompt });

    if (opts.roleId === "lead" && opts.triggerType === "delegation") {
      const batch = await orch.delegateBatch({
        fromRole: "lead",
        callerSessionId: opts.sessionId,
        parentTaskId: opts.taskId,
        title: "ACC 双路核查",
        triggerMode: BARRIER_TRIGGER_MODE.EACH_DONE,
        tasks: [
          { toRole: "eng-a", title: "核查 A", description: "fast check" },
          { toRole: "eng-b", title: "核查 B", description: "slow check __SIMULATE_SLOW_MS:180__" },
        ],
      });
      assert.equal(db.getBarrier(batch.barrierId).parent_task_id, opts.taskId, "barrier must persist parent_task_id");
      const res = await origExec(opts);
      return { ...res, text: "已派下去等待回执" };
    }

    if (opts.roleId === "lead" && opts.triggerType === "barrier_each_done") {
      const ceoCbCount = db.listRunsByRole("ceo", 20).filter((r) => r.trigger_type === "async_delegate_callback").length;
      ceoCallbackSnapshots.push({ stage: "each_done_1_of_2", ceoCbCount });
      return { ...(await origExec(opts)), text: "1/2 中间审阅，继续等 2/2" };
    }

    if (opts.roleId === "lead" && opts.triggerType === "barrier_callback") {
      assert.doesNotMatch(opts.prompt, /本轮仅供内部审阅/);
      assert.match(opts.prompt, /自动回传原派单人/);
      const res = await origExec(opts);
      return { ...res, text: "ACC 最终汇总结论：两路均通过，根因已定位。" };
    }

    if (opts.roleId === "ceo" && opts.triggerType === "async_delegate_callback") {
      assert.doesNotMatch(opts.prompt, /本轮为内部审阅回调/);
      assert.doesNotMatch(opts.prompt, /需要上报的事项请同步直属上级/);
      return origExec(opts);
    }

    return origExec(opts);
  });

  const t2 = await orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead",
    callerSessionId: ceoAccSess.id,
    title: "ACC 排查",
    description: "请安排双路核查",
    async: true,
    wakeCaller: true,
  });

  await orch.waitForDrain();

  assert.equal(db.getTask(t2.taskId).status, TASK_STATUS.DONE, "originTask must stay done, never running");
  assert.ok(db.getTask(t2.taskId).upstream_reported_at, "originTask must record upstream_reported_at");
  assert.equal(
    db.getTask(t2.taskId).result_summary,
    "ACC 最终汇总结论：两路均通过，根因已定位。",
    "originTask.result_summary must be updated with final synthesis"
  );

  // Zero premature callbacks to CEO during 1/2 streaming review
  assert.ok(ceoCallbackSnapshots.some((s) => s.stage === "each_done_1_of_2" && s.ceoCbCount === 0));

  const ceoCallbacks = capturedPrompts.filter((p) => p.roleId === "ceo" && p.triggerType === "async_delegate_callback");
  assert.equal(ceoCallbacks.length, 1, "CEO must receive exactly 1 final callback");
  assert.equal(ceoCallbacks[0].sessionId, ceoAccSess.id, "CEO callback must return to exact originating project session");
  assert.match(ceoCallbacks[0].prompt, /ACC 最终汇总结论：两路均通过，根因已定位。/);
  assert.doesNotMatch(ceoCallbacks[0].prompt, /已派下去等待回执/);

  // No duplicate routine ceo_inbox rows for wakeCaller/batch tasks
  assert.equal(db.listCeoInbox({ limit: 50 }).length, 0, "no duplicate routine ceo_inbox noise");
});

test("2. Nested delegation chains: CEO -> T2 -> T3(--async), CEO -> T2 -> T3 -> T4, and nested subtask inside barrier child", async (t) => {
  const { orch, db } = makeFixture(t);
  const ceoSess = orch.createRoleTopicSession("ceo", { title: "Nested", projectSlug: "acc" });
  const events = [];

  const origExec = orch.executeRoleRun.bind(orch);
  t.mock.method(orch, "executeRoleRun", async (opts) => {
    events.push({ roleId: opts.roleId, triggerType: opts.triggerType, sessionId: opts.sessionId });

    // Chain: CEO -> lead -> eng-a -> eng-c
    if (opts.roleId === "lead" && opts.triggerType === "delegation") {
      await orch.delegateTask({
        fromRole: "lead",
        toRole: "eng-a",
        callerSessionId: opts.sessionId,
        parentTaskId: opts.taskId,
        description: "turn 1 spawn eng-a",
        async: true,
        wakeCaller: true,
      });
      return { ...(await origExec(opts)), text: "lead 中间进度：已转派 eng-a" };
    }
    if (opts.roleId === "eng-a" && opts.triggerType === "delegation") {
      await orch.delegateTask({
        fromRole: "eng-a",
        toRole: "eng-c",
        callerSessionId: opts.sessionId,
        parentTaskId: opts.taskId,
        description: "deep leaf work __SIMULATE_SLOW_MS:80__",
        async: true,
        wakeCaller: true,
      });
      return { ...(await origExec(opts)), text: "eng-a 中间进度：已转派 eng-c" };
    }
    if (opts.roleId === "eng-c" && opts.triggerType === "delegation") {
      return { ...(await origExec(opts)), text: "ENG_C_LEAF_RESULT" };
    }
    if (opts.roleId === "eng-a" && opts.triggerType === "async_delegate_callback") {
      assert.match(opts.prompt, /ENG_C_LEAF_RESULT/);
      return { ...(await origExec(opts)), text: "ENG_A_FINAL_WITH_C" };
    }
    if (opts.roleId === "lead" && opts.triggerType === "async_delegate_callback") {
      assert.match(opts.prompt, /ENG_A_FINAL_WITH_C/);
      return { ...(await origExec(opts)), text: "LEAD_FINAL_WITH_A_AND_C" };
    }
    if (opts.roleId === "ceo" && opts.triggerType === "async_delegate_callback") {
      assert.match(opts.prompt, /LEAD_FINAL_WITH_A_AND_C/);
      return origExec(opts);
    }
    return origExec(opts);
  });

  const root = await orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead",
    callerSessionId: ceoSess.id,
    description: "三层嵌套转派",
    async: true,
    wakeCaller: true,
  });
  await orch.waitForDrain();

  assert.equal(db.getTask(root.taskId).result_summary, "LEAD_FINAL_WITH_A_AND_C");
  const ceoCbs = events.filter((e) => e.roleId === "ceo" && e.triggerType === "async_delegate_callback");
  const leadCbs = events.filter((e) => e.roleId === "lead" && e.triggerType === "async_delegate_callback");
  const engACbs = events.filter((e) => e.roleId === "eng-a" && e.triggerType === "async_delegate_callback");
  assert.equal(ceoCbs.length, 1);
  assert.equal(leadCbs.length, 1);
  assert.equal(engACbs.length, 1);
  assert.equal(ceoCbs[0].sessionId, ceoSess.id);
});

test("2b. Barrier child delegating a nested async subtask delays barrier trigger until nested subtask settles", async (t) => {
  const { orch, db } = makeFixture(t);
  let barrierTriggeredAt = 0;
  let engCFinishedAt = 0;
  let capturedBarrierPrompt = "";

  const origExec = orch.executeRoleRun.bind(orch);
  t.mock.method(orch, "executeRoleRun", async (opts) => {
    if (opts.roleId === "eng-a" && opts.triggerType === "delegation") {
      await orch.delegateTask({
        fromRole: "eng-a",
        toRole: "eng-c",
        callerSessionId: opts.sessionId,
        parentTaskId: opts.taskId,
        description: "nested slow __SIMULATE_SLOW_MS:200__",
        async: true,
        wakeCaller: true,
      });
      return { ...(await origExec(opts)), text: "eng-a 已转派 eng-c" };
    }
    if (opts.roleId === "eng-c" && opts.triggerType === "delegation") {
      const res = await origExec(opts);
      engCFinishedAt = Date.now();
      return { ...res, text: "NESTED_C_DONE" };
    }
    if (opts.roleId === "eng-a" && opts.triggerType === "async_delegate_callback") {
      return { ...(await origExec(opts)), text: "ENG_A_SYNTHESIZED_NESTED_C" };
    }
    if (opts.roleId === "lead" && opts.triggerType === "barrier_callback") {
      barrierTriggeredAt = Date.now();
      capturedBarrierPrompt = opts.prompt;
    }
    return origExec(opts);
  });

  const batch = await orch.delegateBatch({
    fromRole: "lead",
    notifyOwner: false,
    title: "嵌套批次子任务",
    tasks: [
      { toRole: "eng-a", description: "spawn eng-c" },
      { toRole: "eng-b", description: "fast sibling" },
    ],
  });
  await orch.waitForDrain();

  assert.equal(db.getBarrier(batch.barrierId).status, "completed");
  assert.ok(engCFinishedAt > 0 && barrierTriggeredAt >= engCFinishedAt, "barrier must wait for nested eng-c");
  assert.match(capturedBarrierPrompt, /ENG_A_SYNTHESIZED_NESTED_C/);
  assert.doesNotMatch(capturedBarrierPrompt, /eng-a 已转派 eng-c/);
});

test("3. Mid-synthesis follow-up delegation defers reporting until follow-up settles (single final reply)", async (t) => {
  const { orch, db } = makeFixture(t);
  const ceoSess = orch.createRoleTopicSession("ceo", { title: "FollowUp", projectSlug: "acc" });
  const ceoPrompts = [];
  let spawnedFollowUp = false;

  const origExec = orch.executeRoleRun.bind(orch);
  t.mock.method(orch, "executeRoleRun", async (opts) => {
    if (opts.roleId === "lead" && opts.triggerType === "delegation") {
      await orch.delegateBatch({
        fromRole: "lead",
        callerSessionId: opts.sessionId,
        parentTaskId: opts.taskId,
        title: "首轮批次",
        tasks: [
          { toRole: "eng-a", description: "first A" },
          { toRole: "eng-b", description: "first B" },
        ],
      });
      return { ...(await origExec(opts)), text: "已派首轮批次" };
    }

    if (opts.roleId === "lead" && opts.triggerType === "barrier_callback") {
      spawnedFollowUp = true;
      await orch.delegateTask({
        fromRole: "lead",
        callerSessionId: opts.sessionId,
        parentTaskId: opts.taskId,
        description: "补派验证 __SIMULATE_SLOW_MS:100__",
        toRole: "eng-a",
        async: true,
        wakeCaller: true,
      });
      return { ...(await origExec(opts)), text: "汇总发现缺口，已补派 eng-a" };
    }

    if (opts.roleId === "eng-a" && opts.description !== "first A" && opts.prompt.includes("补派验证")) {
      return { ...(await origExec(opts)), text: "FOLLOWUP_ENG_A_OK" };
    }

    if (opts.roleId === "lead" && opts.triggerType === "async_delegate_callback") {
      assert.match(opts.prompt, /FOLLOWUP_ENG_A_OK/);
      return { ...(await origExec(opts)), text: "FINAL_AFTER_FOLLOWUP" };
    }

    if (opts.roleId === "ceo" && opts.triggerType === "async_delegate_callback") {
      ceoPrompts.push(opts.prompt);
    }

    return origExec(opts);
  });

  const t2 = await orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead",
    callerSessionId: ceoSess.id,
    description: "含补派闭环",
    async: true,
    wakeCaller: true,
  });
  await orch.waitForDrain();

  assert.equal(spawnedFollowUp, true);
  assert.equal(ceoPrompts.length, 1, "must deliver exactly once after follow-up settles");
  assert.match(ceoPrompts[0], /FINAL_AFTER_FOLLOWUP/);
  assert.doesNotMatch(ceoPrompts[0], /汇总发现缺口，已补派 eng-a/);
  assert.equal(db.getTask(t2.taskId).result_summary, "FINAL_AFTER_FOLLOWUP");
});

test("4. Multi-project concurrent routing, failure delivery, idempotency, exemptions, and legacy DB migration", async (t) => {
  const { dir, orch, db } = makeFixture(t);

  // 4a) Two project sessions concurrently delegate to the same T2 -> each returns to its own CEO session
  const sessA = orch.createRoleTopicSession("ceo", { title: "ACC", projectSlug: "acc" });
  const sessB = orch.createRoleTopicSession("ceo", { title: "ProjB", projectSlug: "proj-b" });
  const ceoReceived = [];

  const origExec = orch.executeRoleRun.bind(orch);
  t.mock.method(orch, "executeRoleRun", async (opts) => {
    if (opts.roleId === "lead" && opts.triggerType === "delegation") {
      const tag = opts.prompt.includes("PAYLOAD_A") ? "RESULT_FOR_A" : "RESULT_FOR_B";
      await orch.delegateBatch({
        fromRole: "lead",
        callerSessionId: opts.sessionId,
        parentTaskId: opts.taskId,
        title: `批次-${tag}`,
        tasks: [{ toRole: "eng-a", description: `work-${tag} __SIMULATE_SLOW_MS:${tag === "RESULT_FOR_A" ? 90 : 40}__` }],
      });
      return { ...(await origExec(opts)), text: `pending-${tag}` };
    }
    if (opts.roleId === "lead" && opts.triggerType === "barrier_callback") {
      const tag = opts.prompt.includes("RESULT_FOR_A") ? "RESULT_FOR_A" : "RESULT_FOR_B";
      return { ...(await origExec(opts)), text: `FINAL_${tag}` };
    }
    if (opts.roleId === "ceo" && opts.triggerType === "async_delegate_callback") {
      ceoReceived.push({ sessionId: opts.sessionId, prompt: opts.prompt });
    }
    return origExec(opts);
  });

  await Promise.all([
    orch.delegateTask({ fromRole: "ceo", toRole: "lead", callerSessionId: sessA.id, description: "PAYLOAD_A", async: true, wakeCaller: true }),
    orch.delegateTask({ fromRole: "ceo", toRole: "lead", callerSessionId: sessB.id, description: "PAYLOAD_B", async: true, wakeCaller: true }),
  ]);
  await orch.waitForDrain();

  assert.equal(ceoReceived.length, 2);
  const forA = ceoReceived.find((r) => r.sessionId === sessA.id);
  const forB = ceoReceived.find((r) => r.sessionId === sessB.id);
  assert.ok(forA && /FINAL_RESULT_FOR_A/.test(forA.prompt) && !/RESULT_FOR_B/.test(forA.prompt));
  assert.ok(forB && /FINAL_RESULT_FOR_B/.test(forB.prompt) && !/RESULT_FOR_A/.test(forB.prompt));

  // 4b) Synthesis failure still notifies upstream caller with error body and closes originTask
  let failCbPrompt = "";
  t.mock.method(orch, "executeRoleRun", async (opts) => {
    if (opts.roleId === "lead" && opts.triggerType === "delegation") {
      await orch.delegateBatch({
        fromRole: "lead",
        callerSessionId: opts.sessionId,
        parentTaskId: opts.taskId,
        title: "将崩溃批次",
        tasks: [{ toRole: "eng-a", description: "ok" }],
      });
      return { ...(await origExec(opts)), text: "已派下去" };
    }
    if (opts.roleId === "lead" && opts.triggerType === "barrier_callback") {
      throw new Error("SYNTH_BOOM");
    }
    if (opts.roleId === "ceo" && opts.triggerType === "async_delegate_callback") {
      failCbPrompt = opts.prompt;
    }
    return origExec(opts);
  });
  const failTask = await orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead",
    callerSessionId: sessA.id,
    description: "测试汇总报错回传",
    async: true,
    wakeCaller: true,
  });
  await orch.waitForDrain();
  assert.match(failCbPrompt, /SYNTH_BOOM/);
  assert.equal(db.getTask(failTask.taskId).status, TASK_STATUS.FAILED);
  assert.ok(db.getTask(failTask.taskId).upstream_reported_at);

  // 4c) Idempotency: concurrent/replay deliverUnifiedReply delivers at most once
  const replayRes = await deliverUnifiedReply(orch, {
    originTask: db.getTask(failTask.taskId),
    roleId: "lead",
    status: TASK_STATUS.DONE,
    text: "duplicate",
  });
  assert.equal(replayRes.duplicate, true);

  // Also direct wakeDelegationCaller replay on already-reported task is skipped
  const replayWake = await wakeDelegationCaller(orch, {
    callerRoleId: "ceo",
    toRole: "lead",
    task: db.getTask(failTask.taskId),
    cwd: null,
    depth: 0,
    status: TASK_STATUS.DONE,
    summary: "replay",
  });
  assert.equal(replayWake.skippedStale, true);

  // 4d) Exemptions: owner / scheduler / self-task origins never auto-report upstream
  for (const createdBy of ["owner", "scheduler", "lead"]) {
    const exempt = db.createTask({
      id: `exempt-${createdBy}`,
      title: "豁免任务",
      description: "exempt",
      createdBy,
      assignedTo: "lead",
      expectsCallback: true,
    });
    const out = await deliverUnifiedReply(orch, { originTask: exempt, roleId: "lead", text: "done" });
    assert.equal(out.delivered, false);
    assert.equal(out.ineligible, true);
  }

  // 4e) hasPendingSubtasksForOrigin returns false for completed independent/scheduler child
  const parent = db.createTask({ id: "p-ind", title: "p", description: "p", createdBy: "ceo", assignedTo: "lead", expectsCallback: true });
  db.createTask({ id: "c-ind", parentId: parent.id, title: "c", description: "c", createdBy: "lead", assignedTo: "eng-a", independent: true });
  assert.equal(hasPendingSubtasksForOrigin(orch, parent.id, { roleId: "lead" }), false);

  // 4f) Legacy DB without delegation_barriers.parent_task_id or tasks.upstream_reported_at migrates seamlessly
  const legacyDir = path.join(dir, "legacy-hq");
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyDbPath = path.join(legacyDir, "runtime.db");
  const raw = new DatabaseSync(legacyDbPath);
  raw.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, parent_id TEXT, objective_id TEXT, barrier_id TEXT,
      title TEXT NOT NULL, description TEXT NOT NULL, created_by TEXT NOT NULL, assigned_to TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued', depth INTEGER NOT NULL DEFAULT 0, turns INTEGER NOT NULL DEFAULT 0,
      result_summary TEXT, artifacts_json TEXT DEFAULT '[]', verify_cmd TEXT DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE delegation_barriers (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, caller_role TEXT NOT NULL, objective_id TEXT,
      trigger_mode TEXT NOT NULL DEFAULT 'all_or_any_fail', expected_count INTEGER NOT NULL DEFAULT 0,
      sealed INTEGER NOT NULL DEFAULT 0, notify_owner INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'waiting',
      trigger_reason TEXT DEFAULT '', review_task_id TEXT, owner_message_id INTEGER,
      summary TEXT DEFAULT '', results_json TEXT DEFAULT '[]', created_at TEXT NOT NULL,
      triggered_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL
    );
    INSERT INTO tasks (id, title, description, created_by, assigned_to, status, created_at, updated_at)
      VALUES ('old-t1', '旧任务', 'desc', 'ceo', 'lead', 'done', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  `);
  raw.close();

  const migrated = createCompanyApp({ companyDir: legacyDir, dbPath: legacyDbPath, startBackground: false });
  try {
    const taskCols = new Set(migrated.db.db.prepare("PRAGMA table_info(tasks)").all().map((c) => c.name));
    const barrierCols = new Set(migrated.db.db.prepare("PRAGMA table_info(delegation_barriers)").all().map((c) => c.name));
    assert.ok(taskCols.has("upstream_reported_at"));
    assert.ok(barrierCols.has("parent_task_id"));
    assert.equal(migrated.db.getTask("old-t1").title, "旧任务");
    assert.equal(migrated.db.getTask("old-t1").upstream_reported_at, null);
  } finally {
    migrated.close();
  }
});

test("5. R1 fixes: ownerFacing defers on follow-up, failed batch does not steal reply slot, >1200-char nested summary stays intact", async (t) => {
  const { orch, db } = makeFixture(t);
  const ceoSess = orch.createRoleTopicSession("ceo", { title: "R1Fixes", projectSlug: "acc" });

  // 5a) P1-1: CEO direct batch spawns follow-up async child during barrier_callback -> must NOT push premature owner message
  const ownerPushes = [];
  t.mock.method(orch, "publishCeoCallbackReport", async (report) => {
    ownerPushes.push(report?.content || "");
    return { ok: true };
  });
  const origExec = orch.executeRoleRun.bind(orch);
  let ceoSpawnedFollowUp = false;
  t.mock.method(orch, "executeRoleRun", async (opts) => {
    if (opts.roleId === "ceo" && opts.triggerType === "barrier_callback" && !ceoSpawnedFollowUp) {
      ceoSpawnedFollowUp = true;
      await orch.delegateTask({
        fromRole: "ceo",
        toRole: "lead",
        callerSessionId: opts.sessionId,
        parentTaskId: opts.taskId,
        title: "CEO 补派复核",
        description: "follow-up check",
        async: true,
        wakeCaller: true,
      });
      return { ...(await origExec(opts)), text: "CEO 中途补派，暂不推老板" };
    }
    return origExec(opts);
  });

  await orch.delegateBatch({
    fromRole: "ceo",
    callerSessionId: ceoSess.id,
    title: "CEO 直派批次",
    triggerMode: BARRIER_TRIGGER_MODE.ALL_SETTLED,
    tasks: [{ toRole: "lead", title: "子项", description: "first pass" }],
  });
  await orch.waitForDrain();
  assert.equal(ownerPushes.length, 0, "ownerFacing barrier must defer owner push when CEO spawns follow-up subtask");

  // 5b) P1-2: Failed sibling batch must NOT steal single reply slot while another sibling barrier under same origin is still pending
  const origin = db.createTask({
    id: "origin-two-batches",
    title: "双批次父单",
    description: "wait both",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: ceoSess.id,
    expectsCallback: true,
  });
  const siblingBarrier = orch.createBarrier({
    callerRole: "lead",
    callerSessionId: orch.db.ensureDefaultRoleSession("lead").id,
    parentTaskId: origin.id,
    title: "仍在途的第二批次",
    triggerMode: BARRIER_TRIGGER_MODE.ALL_SETTLED,
    expectedCount: 1,
    sealed: true,
    notifyOwner: false,
  });
  const siblingTask = db.createTask({
    id: "pending-child-b2",
    parentId: origin.id,
    barrierId: siblingBarrier.id,
    title: "第二批子任务",
    description: "still running",
    createdBy: "lead",
    assignedTo: "eng-b",
    expectsCallback: true,
  });
  const failedAttempt = await deliverUnifiedReply(orch, {
    originTask: origin,
    roleId: "lead",
    status: TASK_STATUS.FAILED,
    text: "第一批提前失败",
  });
  assert.equal(failedAttempt.delivered, false);
  assert.equal(failedAttempt.deferred, true, "failed reply must defer while sibling barrier is still pending");
  assert.equal(db.getTask(origin.id).upstream_reported_at, null, "reply slot must not be stolen early");

  // Complete sibling barrier and verify the original task now delivers its final reply exactly once
  db.updateTask(siblingTask.id, { status: TASK_STATUS.DONE, resultSummary: "done" });
  db.updateBarrier(siblingBarrier.id, { status: "completed", completedAt: db.now() });
  const originFinal = await deliverUnifiedReply(orch, {
    originTask: origin,
    roleId: "lead",
    status: TASK_STATUS.DONE,
    text: "双批次全部收口最终正文",
  });
  assert.equal(originFinal.delivered, true, "origin must deliver once sibling barrier completes");
  assert.equal(db.getTask(origin.id).result_summary, "双批次全部收口最终正文");
  assert.ok(db.getTask(origin.id).upstream_reported_at);
  const dupAttempt = await deliverUnifiedReply(orch, {
    originTask: origin,
    roleId: "lead",
    status: TASK_STATUS.DONE,
    text: "重复交卷应被忽略",
  });
  assert.equal(dupAttempt.delivered, false);
  assert.equal(dupAttempt.duplicate, true);
  const finalText = "完整最终答卷：" + "X".repeat(1500) + "-TAIL-MARKER";
  const parentBatch = orch.createBarrier({
    callerRole: "ceo",
    callerSessionId: ceoSess.id,
    title: "外层嵌套批次",
    triggerMode: BARRIER_TRIGGER_MODE.ALL_SETTLED,
    expectedCount: 1,
    sealed: true,
    notifyOwner: false,
  });
  const nestedOrigin = db.createTask({
    id: "nested-batch-member",
    barrierId: parentBatch.id,
    title: "嵌套成员",
    description: "member",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: ceoSess.id,
    expectsCallback: true,
  });

  // 5c) P1-3: >1200-char nested answer arrives intact in parent batch structured results
  const finalAttempt = await deliverUnifiedReply(orch, {
    originTask: nestedOrigin,
    roleId: "lead",
    status: TASK_STATUS.DONE,
    text: finalText,
  });
  assert.equal(finalAttempt.delivered, true);
  assert.equal(db.getTask(nestedOrigin.id).result_summary, finalText, "result_summary must not truncate nested answer");
  const { buildBarrierStructuredResults } = await import("../src/core/barrier.mjs");
  const structured = buildBarrierStructuredResults(orch, parentBatch.id);
  assert.equal(structured.length, 1);
  assert.ok(structured[0].summary.endsWith("-TAIL-MARKER"), "parent batch structured summary must retain full tail");
  assert.equal(structured[0].summary.length, finalText.length);

  // List view slimTask still caps result_summary at 160 chars
  const { slimTask } = await import("../src/domain/task-view.mjs");
  const slimmed = slimTask(db.getTask(nestedOrigin.id));
  assert.ok(slimmed.result_summary.length <= 160, "slimTask must keep list preview <= 160 chars");

  // 5d) P1-4: Late-finishing initial executeRoleRun does NOT overwrite upstream_reported_at task
  const lateTask = db.createTask({
    id: "late-finish-origin",
    title: "晚结束首轮任务",
    description: "already reported",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: ceoSess.id,
    expectsCallback: true,
  });
  db.tryClaimUpstreamReport(lateTask.id);
  db.updateTask(lateTask.id, { status: TASK_STATUS.FAILED, resultSummary: "最终失败结论-不可覆写" });
  const lateBefore = db.getTask(lateTask.id);
  assert.equal(lateBefore.status, TASK_STATUS.FAILED);
  assert.ok(lateBefore.upstream_reported_at);
  await origExec({
    roleId: "lead",
    sessionId: orch.db.ensureDefaultRoleSession("lead").id,
    prompt: "late finish turn",
    taskId: lateTask.id,
    triggerType: "delegation",
    newSession: false,
    depth: 1,
  });
  const lateAfter = db.getTask(lateTask.id);
  assert.equal(lateAfter.status, TASK_STATUS.FAILED, "late executeRoleRun must not flip FAILED back to DONE");
  assert.equal(lateAfter.result_summary, "最终失败结论-不可覆写", "late executeRoleRun must not overwrite final summary");
  await orch.waitForDrain();
});
