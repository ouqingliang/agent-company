import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { createCompanyApp } from "../src/server.mjs";
import {
  MemoryStore,
  computeAccessReinforcement,
  computeTimeDecay,
  parseMemoryFrontmatter,
} from "../src/memory/memory-store.mjs";
import {
  buildResumeRoleAnchor,
  buildRoleSystemPrompt,
  formatActiveSubtasksSection,
} from "../src/execution/prompt-builder.mjs";
import { BARRIER_STATUS, BARRIER_TRIGGER_MODE, TASK_STATUS } from "../src/domain/types.mjs";

const execFileAsync = promisify(execFile);
const CO_BIN = path.resolve(import.meta.dirname, "../bin/co.mjs");

for (const key of Object.keys(process.env)) {
  if (key === "PORT" || key.startsWith("AGENT_COMPANY_")) delete process.env[key];
}

function makeCompany(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lifecycle-mem-"));
  const companyDir = path.join(root, "hq");
  fs.mkdirSync(companyDir, { recursive: true });
  const app = createCompanyApp({ companyDir, startBackground: false, ...opts });
  t.after(async () => {
    try {
      for (const r of app.registry.list()) app.orchestrator.abortRoleRun(r.id, { cascade: false });
      await app.orchestrator.waitForDrain();
    } catch {}
    await app.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  const write = (rel, content) => {
    const full = path.join(companyDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
    return full;
  };
  return { root, companyDir, app, write };
}

async function startServerWithRoles(t, roles = []) {
  const ctx = makeCompany(t);
  const { app, write, companyDir } = ctx;
  const token = "lifecycle-test-token";
  write(".env.local", `AGENT_COMPANY_AUTH_TOKEN=${token}\n`);
  for (const spec of roles) {
    app.registry.saveRole({ runtime: "mock", defaultDir: companyDir, ...spec });
  }
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const api = (method, p, body = undefined, caller = "ceo") =>
    fetch(base + p, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "x-caller-role": caller,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const cli = (args, { caller = "ceo", taskId = "", cwd = companyDir } = {}) =>
    execFileAsync(process.execPath, [CO_BIN, ...args], {
      cwd,
      env: {
        ...process.env,
        AGENT_COMPANY_URL: base,
        AGENT_COMPANY_AUTH_TOKEN: token,
        AGENT_COMPANY_CALLER_ROLE: caller,
        ...(taskId ? { AGENT_COMPANY_TASK_ID: taskId } : {}),
      },
    });
  return { ...ctx, token, base, api, cli };
}

test("1. Zero-noise on-demand active subtasks injection (0 chars when empty; full tree details when active)", async (t) => {
  const { app, companyDir, write } = makeCompany(t);
  const role = { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner" };
  const baseArgs = { role, companyConfig: { name: "HQ" }, cwd: companyDir, directReports: [] };

  // Empty activeSubtasks -> strictly 0 characters injected in both cold and resumed prompts
  assert.equal(formatActiveSubtasksSection([]), "");
  assert.equal(
    buildRoleSystemPrompt({ ...baseArgs }),
    buildRoleSystemPrompt({ ...baseArgs, activeSubtasks: [] })
  );
  assert.equal(
    buildResumeRoleAnchor({ ...baseArgs }),
    buildResumeRoleAnchor({ ...baseArgs, activeSubtasks: [] })
  );

  // Active subtasks -> includes ID, assignedTo, title, status, elapsed duration, and CLI hints
  const section = formatActiveSubtasksSection([
    { id: "task-child-1", assignedTo: "platform-lead", title: "重构调度器", status: "running", elapsedSec: 125, treeDepth: 0 },
    { id: "task-grand-1", assignedTo: "platform-dev", title: "编写回归单测", status: "queued", elapsedSec: 18, treeDepth: 1 },
  ]);
  assert.match(section, /\[名下在途子任务 \(2\)\]/);
  assert.match(section, /- task-child-1 \| platform-lead \| 重构调度器 \| running · 已运行 2m5s/);
  assert.match(section, /  - task-grand-1 \| platform-dev \| 编写回归单测 \| queued · 等待 18s/);
  assert.match(section, /co task children/);
  assert.match(section, /co abort --children/);

  // Real orchestrator prompt capture via fake codex driver:
  if (process.platform !== "win32") {
    const receivedFile = path.join(companyDir, "captured-prompt.txt");
    const driver = write(
      "capture-codex.cjs",
      `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(receivedFile)}, fs.readFileSync(0));
console.log(JSON.stringify({ type: "thread.started", thread_id: "inj-th-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
`
    );
    fs.chmodSync(driver, 0o755);
    app.configStore.saveConfig({ defaultCwd: companyDir, runtimeDefaults: { codexBin: driver } });
    app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "codex", defaultDir: companyDir });
    app.registry.saveRole({ id: "platform-lead", name: "平台总监", tier: 2, reportsTo: "ceo", runtime: "mock", defaultDir: companyDir });
    app.registry.saveRole({ id: "platform-dev", name: "平台研发", tier: 3, reportsTo: "platform-lead", runtime: "mock", defaultDir: companyDir });

    // Turn 1: no active children -> 0 injection
    await app.orchestrator.executeRoleRun({ roleId: "ceo", prompt: "巡检1" });
    const promptEmpty = fs.readFileSync(receivedFile, "utf8");
    assert.doesNotMatch(promptEmpty, /名下在途子任务/);

    // Create an active child + active grandchild under CEO
    const child = app.db.createTask({
      id: "task-live-child",
      title: "在途子任务A",
      description: "desc",
      createdBy: "ceo",
      assignedTo: "platform-lead",
    });
    app.db.updateTask(child.id, { status: TASK_STATUS.RUNNING });
    app.db.createTask({
      id: "task-live-grand",
      parentId: child.id,
      title: "在途孙任务B",
      description: "desc",
      createdBy: "platform-lead",
      assignedTo: "platform-dev",
    });

    // Turn 2 (resumed): injects both child and grandchild into resume anchor
    await app.orchestrator.executeRoleRun({ roleId: "ceo", prompt: "巡检2" });
    const promptWithChildren = fs.readFileSync(receivedFile, "utf8");
    assert.match(promptWithChildren, /\[名下在途子任务 \(2\)\]/);
    assert.match(promptWithChildren, /task-live-child \| platform-lead \| 在途子任务A \| running/);
    assert.match(promptWithChildren, /task-live-grand \| platform-dev \| 在途孙任务B \| queued/);
  }
});

test("2. co task children / co task mine & GET /api/tasks/children filtering and permission boundaries", async (t) => {
  const { app, api, cli } = await startServerWithRoles(t, [
    { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner" },
    { id: "platform-lead", name: "平台总监", tier: 2, reportsTo: "ceo" },
    { id: "platform-dev", name: "平台研发", tier: 3, reportsTo: "platform-lead" },
    { id: "ops-lead", name: "运维总监", tier: 2, reportsTo: "ceo" },
    { id: "ops-dev", name: "运维专员", tier: 3, reportsTo: "ops-lead" },
  ]);
  const { db } = app;

  const rootTask = db.createTask({ id: "task-root", title: "CEO主单", description: "r", createdBy: "owner", assignedTo: "ceo" });
  db.updateTask(rootTask.id, { status: TASK_STATUS.RUNNING });

  const c1 = db.createTask({ id: "task-c1", parentId: rootTask.id, title: "平台改造", description: "c1", createdBy: "ceo", assignedTo: "platform-lead" });
  db.updateTask(c1.id, { status: TASK_STATUS.RUNNING });
  const g1 = db.createTask({ id: "task-g1", parentId: c1.id, title: "写单测", description: "g1", createdBy: "platform-lead", assignedTo: "platform-dev" });
  const cDone = db.createTask({ id: "task-cdone", parentId: rootTask.id, title: "已完结子单", description: "done", createdBy: "ceo", assignedTo: "ops-lead" });
  db.updateTask(cDone.id, { status: TASK_STATUS.DONE, resultSummary: "ok" });

  // CEO `co task children` (default active only) sees c1 + g1 (nested depth 0, 1), excludes cDone
  const ceoDefault = JSON.parse((await cli(["task", "children", "--json"], { caller: "ceo" })).stdout);
  assert.deepEqual(ceoDefault.tasks.map((x) => [x.id, x.treeDepth]), [["task-c1", 0], ["task-g1", 1]]);

  // Alias `co task mine` matches identically and prints human tree
  const mineText = (await cli(["task", "mine"], { caller: "ceo" })).stdout;
  assert.match(mineText, /\[RUNNING\] task-c1 \| ceo -> platform-lead \| 平台改造/);
  assert.match(mineText, /  \[QUEUED\] task-g1 \| platform-lead -> platform-dev \| 写单测/);
  assert.doesNotMatch(mineText, /task-cdone/);

  // `--parent` + `--all` includes terminal history
  const byParentAll = JSON.parse((await cli(["task", "children", "--parent", rootTask.id, "--all", "--json"], { caller: "ceo" })).stdout);
  assert.deepEqual(byParentAll.tasks.map((x) => x.id).sort(), ["task-c1", "task-cdone", "task-g1"]);

  // `--role platform-lead`
  const leadOwned = JSON.parse((await cli(["task", "children", "--role", "platform-lead", "--json"], { caller: "ceo" })).stdout);
  assert.deepEqual(leadOwned.tasks.map((x) => x.id), ["task-g1"]);

  // Permission boundaries:
  // T2 platform-lead can inspect own role & direct T3 platform-dev, but NOT ops-lead or ceo's rootTask
  assert.equal((await api("GET", "/api/tasks/children?role=platform-lead", undefined, "platform-lead")).status, 200);
  assert.equal((await api("GET", "/api/tasks/children?role=platform-dev", undefined, "platform-lead")).status, 200);
  assert.equal((await api("GET", "/api/tasks/children?role=ops-lead", undefined, "platform-lead")).status, 403);
  assert.equal((await api("GET", `/api/tasks/children?parent=${rootTask.id}`, undefined, "platform-lead")).status, 403);
  // T2 platform-lead CAN inspect children of c1 (assigned to platform-lead)
  assert.equal((await api("GET", `/api/tasks/children?parent=${c1.id}`, undefined, "platform-lead")).status, 200);

  // T3 platform-dev can inspect own role, NOT platform-lead or ops-lead or c1
  assert.equal((await api("GET", "/api/tasks/children?role=platform-dev", undefined, "platform-dev")).status, 200);
  assert.equal((await api("GET", "/api/tasks/children?role=platform-lead", undefined, "platform-dev")).status, 403);
  assert.equal((await api("GET", `/api/tasks/children?parent=${c1.id}`, undefined, "platform-dev")).status, 403);
});

test("3. co abort --children & cascade abort (running, queued withdrawal, cycle safety, permissions, independent preservation)", async (t) => {
  const { app, api, cli } = await startServerWithRoles(t, [
    { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", maxConcurrency: 2 },
    { id: "platform-lead", name: "平台总监", tier: 2, reportsTo: "ceo", maxConcurrency: 2 },
    { id: "platform-dev", name: "平台研发", tier: 3, reportsTo: "platform-lead", maxConcurrency: 2 },
    { id: "ops-lead", name: "运维总监", tier: 2, reportsTo: "ceo", maxConcurrency: 2 },
  ]);
  const { orchestrator: orch, db } = app;

  // 3a) `co abort --children`: aborts caller's active child tree (running + queued), preserves caller self, independent tasks, and unrelated tasks
  const ceoSelfTask = db.createTask({ id: "task-ceo-self", title: "CEO主会话", description: "self", createdBy: "owner", assignedTo: "ceo" });
  const ceoRunP = orch.executeRoleRun({ roleId: "ceo", taskId: ceoSelfTask.id, prompt: "__SIMULATE_SLOW_MS:5000__" });
  await new Promise((r) => setTimeout(r, 40));

  // Spawn running child on platform-lead and grandchild on platform-dev
  const leadChild = await orch.delegateTask({
    fromRole: "ceo", toRole: "platform-lead", parentTaskId: ceoSelfTask.id,
    title: "可级联子任务", description: "__SIMULATE_SLOW_MS:5000__", async: true, wakeCaller: true,
  });
  await new Promise((r) => setTimeout(r, 40));
  const devGrand = await orch.delegateTask({
    fromRole: "platform-lead", toRole: "platform-dev", parentTaskId: leadChild.taskId,
    title: "可级联孙任务", description: "__SIMULATE_SLOW_MS:5000__", async: true, wakeCaller: true,
  });
  // Explicit independent task under CEO -> must NOT be killed by cascade
  const indepChild = await orch.delegateTask({
    fromRole: "ceo", toRole: "ops-lead", parentTaskId: ceoSelfTask.id,
    title: "独立持续监控", description: "__SIMULATE_SLOW_MS:5000__", async: true, wakeCaller: false, independent: true,
  });
  await new Promise((r) => setTimeout(r, 50));

  const abortChildrenText = (await cli(["abort", "--children", "--reason", "主线已定案"], {
    caller: "ceo", taskId: ceoSelfTask.id,
  })).stdout;
  assert.match(abortChildrenText, /已级联中止名下在途子任务 2 项/);
  assert.ok(abortChildrenText.includes(leadChild.taskId));
  assert.ok(abortChildrenText.includes(devGrand.taskId));
  assert.match(abortChildrenText, /保留独立任务 1 项/);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(db.getTask(leadChild.taskId).status, TASK_STATUS.FAILED);
  assert.equal(db.getTask(devGrand.taskId).status, TASK_STATUS.FAILED);
  // Caller self & independent task remain running!
  assert.equal(db.getTask(ceoSelfTask.id).status, TASK_STATUS.RUNNING);
  assert.equal(db.getTask(indepChild.taskId).status, TASK_STATUS.RUNNING);

  // Clean up remaining runs
  orch.abortRoleRun("ceo", { requestedBy: "owner", reason: "cleanup", cascade: false });
  orch.abortRoleRun("ops-lead", { requestedBy: "owner", reason: "cleanup", cascade: false });
  await Promise.allSettled([ceoRunP]);
  await orch.waitForDrain();

  // 3b) Queued parent withdrawal cascades to queued/running descendant + cycle guard + permission check
  let releaseSlot;
  const blocker = orch.enqueueForRole("platform-lead", () => new Promise((r) => { releaseSlot = r; }));
  const queuedParent = await orch.delegateTask({
    fromRole: "ceo", toRole: "platform-lead", title: "排队父单", description: "never start", async: true, wakeCaller: true,
  });
  // Descendant running on platform-dev + cyclic parent_id link in DB to verify cycle safety
  const runningChildOfQueued = await orch.delegateTask({
    fromRole: "platform-lead", toRole: "platform-dev", parentTaskId: queuedParent.taskId,
    title: "排队父单的在途子单", description: "__SIMULATE_SLOW_MS:5000__", async: true, wakeCaller: true,
  });
  // Synthetic cycle: child2 -> child3 -> child2 under queuedParent
  db.createTask({ id: "task-cyc-a", parentId: queuedParent.taskId, title: "环A", description: "a", createdBy: "platform-lead", assignedTo: "platform-dev" });
  db.createTask({ id: "task-cyc-b", parentId: "task-cyc-a", title: "环B", description: "b", createdBy: "platform-dev", assignedTo: "platform-dev" });
  db.db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run("task-cyc-b", "task-cyc-a");
  // Wait until runningChildOfQueued is running
  await new Promise((r) => setTimeout(r, 50));

  // Permission denial: T3 platform-dev cannot abort-children of ceo's task
  const denied = await api("POST", "/api/tasks/abort-children", { parentTaskId: queuedParent.taskId }, "platform-dev");
  assert.equal(denied.status, 403);

  // Withdraw queuedParent via CLI -> cascades to runningChildOfQueued cleanly without looping on cycle
  const withdrawMsg = (await cli(["abort", "platform-lead", "--task", queuedParent.taskId, "--reason", "撤回并级联"], { caller: "ceo" })).stdout;
  assert.match(withdrawMsg, /已撤回 platform-lead 排队任务/);
  assert.match(withdrawMsg, /级联中止子任务/);
  assert.ok(withdrawMsg.includes(runningChildOfQueued.taskId));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(db.getTask(queuedParent.taskId).status, TASK_STATUS.FAILED);
  assert.equal(db.getTask(runningChildOfQueued.taskId).status, TASK_STATUS.FAILED);

  // Re-running abort on already-aborted task is idempotent and returns aborted=false
  const secondAbort = orch.abortRoleRun("platform-lead", { taskId: queuedParent.taskId, requestedBy: "ceo" });
  assert.equal(secondAbort.aborted, false);

  // T2 cascade respects cross-department permission boundary: platform-lead aborting platform-dev must NOT abort ops-lead task outside its tree
  const devParent = db.createTask({ id: "task-dev-parent", title: "研发单", description: "d", createdBy: "platform-lead", assignedTo: "platform-dev" });
  db.updateTask(devParent.id, { status: TASK_STATUS.RUNNING });
  const crossDeptChild = db.createTask({ id: "collab-cross-dept", parentId: devParent.id, title: "跨部门协作", description: "x", createdBy: "platform-dev", assignedTo: "ops-lead" });
  db.updateTask(crossDeptChild.id, { status: TASK_STATUS.RUNNING });

  const t2Res = orch.abortRoleRun("platform-dev", { taskId: devParent.id, requestedBy: "platform-lead", reason: "停止研发" });
  assert.equal(t2Res.primaryCount, 1);
  assert.equal(t2Res.cascadedCount, 0);
  assert.deepEqual(t2Res.skippedPermissionTaskIds, [crossDeptChild.id]);
  assert.equal(db.getTask(crossDeptChild.taskId ?? crossDeptChild.id).status, TASK_STATUS.RUNNING);

  releaseSlot();
  await blocker;
  await orch.waitForDrain();
});

test("4. first_hit race cascades to losing branch descendants; parent failed cascades; DONE distinguishes valid async vs orphan", async (t) => {
  const { app } = await startServerWithRoles(t, [
    { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", maxConcurrency: 2 },
    { id: "fast-lead", name: "快线总监", tier: 2, reportsTo: "ceo" },
    { id: "slow-lead", name: "慢线总监", tier: 2, reportsTo: "ceo" },
    { id: "slow-dev", name: "慢线研发", tier: 3, reportsTo: "slow-lead" },
  ]);
  const { orchestrator: orch, db } = app;

  // 4a) first_hit race: fast-lead wins -> slow-lead AND its grandchild slow-dev are both cascade-aborted
  const batch = await orch.delegateBatch({
    fromRole: "ceo",
    title: "竞速方案对比",
    triggerMode: BARRIER_TRIGGER_MODE.FIRST_HIT,
    notifyOwner: false,
    tasks: [
      { toRole: "fast-lead", title: "快线", description: "__SIMULATE_SLOW_MS:140__" },
      { toRole: "slow-lead", title: "慢线", description: "__SIMULATE_SLOW_MS:5000__" },
    ],
  });
  const slowBranchTask = batch.tasks.find((x) => x.toRole === "slow-lead");
  // Attach an active grandchild under the losing branch
  const slowGrand = await orch.delegateTask({
    fromRole: "slow-lead", toRole: "slow-dev", parentTaskId: slowBranchTask.taskId,
    title: "慢线后代子任务", description: "__SIMULATE_SLOW_MS:5000__", async: true, wakeCaller: true,
  });
  await orch.waitForDrain();

  assert.equal(db.getTask(slowBranchTask.taskId).status, TASK_STATUS.FAILED);
  assert.match(db.getTask(slowBranchTask.taskId).result_summary, /first_hit/);
  assert.equal(db.getTask(slowGrand.taskId).status, TASK_STATUS.FAILED);

  // 4b) Parent failed terminal state cascades to non-independent running child, preserves done & independent children
  const failParent = db.createTask({ id: "task-fail-parent", title: "将失败父单", description: "fail", createdBy: "ceo", assignedTo: "slow-lead" });
  const doneChild = db.createTask({ id: "task-done-child", parentId: failParent.id, title: "已完成子单", description: "ok", createdBy: "slow-lead", assignedTo: "slow-dev" });
  db.updateTask(doneChild.id, { status: TASK_STATUS.DONE, resultSummary: "done" });
  const indepOfFail = db.createTask({ id: "task-indep-child", parentId: failParent.id, title: "独立子单", description: "indep", createdBy: "slow-lead", assignedTo: "slow-dev", independent: true });
  db.updateTask(indepOfFail.id, { status: TASK_STATUS.RUNNING });
  const activeOfFail = await orch.delegateTask({
    fromRole: "slow-lead", toRole: "slow-dev", parentTaskId: failParent.id,
    title: "需级联止损子单", description: "__SIMULATE_SLOW_MS:5000__", async: true, wakeCaller: true,
  });
  await new Promise((r) => setTimeout(r, 40));

  await assert.rejects(
    () => orch.executeRoleRun({ roleId: "slow-lead", taskId: failParent.id, prompt: "__SIMULATE_ERROR__" }),
    /Simulated worker failure/
  );
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(db.getTask(failParent.id).status, TASK_STATUS.FAILED);
  assert.equal(db.getTask(activeOfFail.taskId).status, TASK_STATUS.FAILED);
  assert.equal(db.getTask(doneChild.id).status, TASK_STATUS.DONE);
  assert.equal(db.getTask(indepOfFail.id).status, TASK_STATUS.RUNNING);
  // Cleanup indep task
  db.updateTask(indepOfFail.id, { status: TASK_STATUS.DONE });
  orch.resetCircuitBreaker("slow-lead");
  await orch.waitForDrain();

  // 4c) Parent DONE distinguishes legitimate async delegation/active barrier vs genuine orphan subtask
  const orphanEvents = [];
  orch.on("sse", (ev) => {
    if (ev.type === "orphan_subtasks_detected") orphanEvents.push(ev.data);
  });

  // Case i: Legitimate async delegation spawned in this turn (expects_callback=1) -> NO orphan alert, NOT killed
  const validParent = db.createTask({ id: "task-valid-async-parent", title: "正常异步派单回合", description: "async", createdBy: "owner", assignedTo: "ceo" });
  const validAsyncChild = db.createTask({
    id: "task-valid-async-child", parentId: validParent.id, title: "合法在途异步单", description: "running",
    createdBy: "ceo", assignedTo: "fast-lead", expectsCallback: true,
  });
  db.updateTask(validAsyncChild.id, { status: TASK_STATUS.RUNNING });
  await orch.executeRoleRun({ roleId: "ceo", taskId: validParent.id, prompt: "派单完成，等待回调" });
  assert.equal(orphanEvents.length, 0, "valid async delegation handoff must not trigger orphan warning");
  assert.equal(db.getTask(validAsyncChild.id).status, TASK_STATUS.RUNNING, "valid async child must not be killed");
  db.updateTask(validAsyncChild.id, { status: TASK_STATUS.DONE });

  // Case ii: Active barrier -> NO orphan alert, NOT killed
  const activeBar = db.createBarrier({ id: "bar-active-1", title: "活跃批次", callerRole: "ceo", expectedCount: 1, sealed: true });
  const barChild = db.createTask({
    id: "task-bar-active-child", barrierId: activeBar.id, title: "活跃批次子任务", description: "run",
    createdBy: "ceo", assignedTo: "fast-lead", expectsCallback: true,
  });
  db.updateTask(barChild.id, { status: TASK_STATUS.RUNNING });
  const turnDuringBar = db.createTask({ id: "task-turn-bar", title: "批次期间主回合", description: "bar", createdBy: "owner", assignedTo: "ceo" });
  await orch.executeRoleRun({ roleId: "ceo", taskId: turnDuringBar.id, prompt: "等待批次汇总" });
  assert.equal(orphanEvents.length, 0, "active barrier child must not trigger orphan warning");
  assert.equal(db.getTask(barChild.id).status, TASK_STATUS.RUNNING);
  db.updateTask(barChild.id, { status: TASK_STATUS.DONE });

  // Case iii: Genuine orphan (e.g., earlier-turn unawaited/lingering branch still running when main task closes DONE)
  const orphanBranch = db.createTask({
    id: "task-orphan-branch", title: "旧支线仍在空烧", description: "lingering",
    createdBy: "ceo", assignedTo: "slow-lead", expectsCallback: false,
  });
  db.updateTask(orphanBranch.id, { status: TASK_STATUS.RUNNING });
  const closingTurn = db.createTask({ id: "task-closing-main", title: "主线结案", description: "close", createdBy: "owner", assignedTo: "ceo" });
  await orch.executeRoleRun({ roleId: "ceo", taskId: closingTurn.id, prompt: "主线已完成结案" });

  assert.equal(orphanEvents.length, 1);
  assert.deepEqual(orphanEvents[0].orphanTaskIds, [orphanBranch.id]);
  assert.match(orphanEvents[0].notice, /co task children/);
  assert.match(orphanEvents[0].notice, /co abort --children/);
  // Task stays running (not blindly killed) while task result & notices clearly surface the orphan ID
  assert.equal(db.getTask(orphanBranch.id).status, TASK_STATUS.RUNNING);
  assert.match(db.getTask(closingTurn.id).result_summary, /task-orphan-branch/);
  const notices = db.listMessages("role:ceo", 10);
  assert.ok(notices.some((m) => m.content.includes("task-orphan-branch") && m.content.includes("co abort --children")));
});

test("5. Scientific continuous-decay memory retrieval: no 14d cutoff, monotonic floor, reinforcement, frontmatter status, schema v2->v3 migration", (t) => {
  const { companyDir, write } = makeCompany(t);
  const ftsDbPath = path.join(companyDir, "runtime", "memory-fts.sqlite");

  // 5a) Frontmatter parser & decay / reinforcement math invariants
  assert.deepEqual(parseMemoryFrontmatter("plain markdown without frontmatter"), {
    status: "active", supersededBy: "", importance: 1.0,
  });
  assert.deepEqual(
    parseMemoryFrontmatter("---\nstatus: superseded\nsuperseded_by: memory/topics/v2.md\nimportance: 2.5\n---\n# body"),
    { status: "superseded", supersededBy: "memory/topics/v2.md", importance: 2.5 }
  );
  assert.deepEqual(
    parseMemoryFrontmatter("---\nstatus: bogus\nimportance: -5\n---\nbody"),
    { status: "active", supersededBy: "", importance: 1.0 }
  );
  // Continuous time decay is strictly monotonic and bounded strictly above 0 (never zeroes out)
  const d0 = computeTimeDecay(0);
  const d14 = computeTimeDecay(14 * 86_400_000);
  const d60 = computeTimeDecay(60 * 86_400_000);
  const d3650 = computeTimeDecay(3650 * 86_400_000);
  assert.ok(d0 > d14 && d14 > d60 && d60 > d3650 && d3650 >= 0.25 && d3650 > 0);
  // Access reinforcement grows monotonically and sub-linearly (log-smoothed)
  const r0 = computeAccessReinforcement(0);
  const r1 = computeAccessReinforcement(1);
  const r10 = computeAccessReinforcement(10);
  const r100 = computeAccessReinforcement(100);
  assert.ok(r0 === 1 && r1 > r0 && r10 > r1 && r100 > r10 && (r100 - r10) < (r10 - r0) * 2);

  // 5b) Legacy schema v2 DB (without memory_meta) migrates cleanly to v3 without error
  fs.mkdirSync(path.dirname(ftsDbPath), { recursive: true });
  const legacyDb = new DatabaseSync(ftsDbPath);
  legacyDb.exec(`
    CREATE VIRTUAL TABLE memory_fts USING fts5(
      path UNINDEXED, scope UNINDEXED, mtime_ms UNINDEXED, size UNINDEXED,
      raw_content UNINDEXED, tokenized_content, tokenized_path, tokenize='unicode61 remove_diacritics 1');
    PRAGMA user_version = 2;
  `);
  legacyDb.close();

  const store = new MemoryStore(path.join(companyDir, "memory"), { companyDir, ftsDbPath });
  t.after(() => store.close());

  // 5c) 60-day old workspace SUMMARY.md is NOT cut off and remains recallable in default search
  const nowMs = Date.now();
  const oldWsFile = write("workspaces/ceo/ancient-rca/SUMMARY.md", "ancientSixtyDayNeedle 关键历史根因：60天前的排障结论。\n");
  const sixtyDaysAgo = new Date(nowMs - 60 * 86_400_000);
  fs.utimesSync(oldWsFile, sixtyDaysAgo, sixtyDaysAgo);

  const oldHits = store.search("ancientSixtyDayNeedle", { now: nowMs });
  assert.equal(store.fts.prepare("PRAGMA user_version").get().user_version, 3);
  assert.equal(oldHits.length, 1);
  assert.equal(oldHits[0].path, "workspaces/ceo/ancient-rca/SUMMARY.md");
  assert.equal(oldHits[0].scope, "workspaces");
  assert.ok(oldHits[0].score > 0);
  assert.equal(oldHits[0].status, "active");
  assert.equal(oldHits[0].supersededBy, null);

  // 5d) Fresh vs aged comparison + access reinforcement + re-index preserves access_count & last_accessed_at
  const docA = write("memory/topics/doc-a.md", "revisitSignal 共享检索特征文档\n");
  const docB = write("memory/topics/doc-b.md", "revisitSignal 共享检索特征文档\n");
  const sameTime = new Date(nowMs - 10 * 86_400_000);
  fs.utimesSync(docA, sameTime, sameTime);
  fs.utimesSync(docB, sameTime, sameTime);

  // Warm up doc-b exclusively via unique query? First add a distinct marker on doc-b and keep shared text identical length
  fs.writeFileSync(docA, "revisitSignal alphaUnique 共享检索特征文档\n");
  fs.writeFileSync(docB, "revisitSignal betaUnique 共享检索特征文档\n");
  fs.utimesSync(docA, sameTime, sameTime);
  fs.utimesSync(docB, sameTime, sameTime);

  for (let i = 0; i < 6; i++) {
    assert.equal(store.search("betaUnique", { now: nowMs })[0].path, "memory/topics/doc-b.md");
  }
  const metaBeforeReindex = store.fts.prepare("SELECT access_count, last_accessed_at FROM memory_meta WHERE path = ?").get("memory/topics/doc-b.md");
  assert.equal(metaBeforeReindex.access_count, 6);
  assert.equal(metaBeforeReindex.last_accessed_at, nowMs);

  // Now search shared term -> reinforced doc-b outranks unvisited doc-a!
  const rankedRevisit = store.search("revisitSignal", { now: nowMs });
  assert.equal(rankedRevisit[0].path, "memory/topics/doc-b.md");
  assert.equal(rankedRevisit[1].path, "memory/topics/doc-a.md");
  assert.ok(rankedRevisit[0].score > rankedRevisit[1].score);

  // Modify doc-b content to force re-indexing -> access_count & last_accessed_at MUST be preserved!
  fs.writeFileSync(docB, "---\nimportance: 1.4\n---\nrevisitSignal betaUnique 已修订的新内容\n");
  const laterMs = nowMs + 5000;
  fs.utimesSync(docB, new Date(laterMs), new Date(laterMs));
  store._syncSearchIndex();
  const metaAfterReindex = store.fts.prepare("SELECT access_count, last_accessed_at, importance FROM memory_meta WHERE path = ?").get("memory/topics/doc-b.md");
  assert.equal(metaAfterReindex.access_count, 7); // 6 from betaUnique + 1 from revisitSignal
  assert.equal(metaAfterReindex.last_accessed_at, nowMs);
  assert.equal(metaAfterReindex.importance, 1.4);

  // 5e) Frontmatter status (active vs archived vs superseded + superseded_by) affects both FTS and substring partials
  write(
    "memory/topics/status-active.md",
    "---\nstatus: active\n---\n# Active Decision\nstatusProbeNeedle subneedleXYZ 采用科学连续衰减。\n"
  );
  write(
    "memory/topics/status-archived.md",
    "---\nstatus: archived\n---\n# Archived Decision\nstatusProbeNeedle subneedleXYZ 旧归档方案。\n"
  );
  write(
    "memory/topics/status-superseded.md",
    "---\nstatus: superseded\nsuperseded_by: memory/topics/status-active.md\n---\n# Superseded Decision\nstatusProbeNeedle subneedleXYZ 已废弃的14天截断方案。\n"
  );

  const statusRanked = store.search("statusProbeNeedle", { now: laterMs });
  assert.deepEqual(
    statusRanked.map((h) => [h.path, h.status, h.supersededBy]),
    [
      ["memory/topics/status-active.md", "active", null],
      ["memory/topics/status-archived.md", "archived", null],
      ["memory/topics/status-superseded.md", "superseded", "memory/topics/status-active.md"],
    ]
  );
  assert.ok(statusRanked[0].score > statusRanked[1].score);
  assert.ok(statusRanked[1].score > statusRanked[2].score);
  assert.ok(statusRanked[2].score > 0);

  // Substring partial fallback ("ubneedleXY") also applies status & continuous weights consistently
  const partialRanked = store.search("ubneedleXY", { now: laterMs });
  assert.deepEqual(
    partialRanked.map((h) => [h.path, h.status, h.supersededBy]),
    [
      ["memory/topics/status-active.md", "active", null],
      ["memory/topics/status-archived.md", "archived", null],
      ["memory/topics/status-superseded.md", "superseded", "memory/topics/status-active.md"],
    ]
  );
  assert.ok(partialRanked[0].score > partialRanked[1].score && partialRanked[1].score > partialRanked[2].score && partialRanked[2].score > 0);
});

test("6. co review --runtime / --model passthrough + validation, and prompt-builder has no legacy traffic-light defaults", async (t) => {
  const { app, api, cli, write } = await startServerWithRoles(t, [
    { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner" },
    { id: "platform-lead", name: "平台总监", tier: 2, reportsTo: "ceo" },
  ]);

  // 6a) Prompt builder default text contains NO legacy traffic-light emojis or jargon
  const ceoPrompt = buildRoleSystemPrompt({
    role: { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner" },
    directReports: [{ id: "platform-lead", name: "平台总监", tier: 2 }],
    companyConfig: { name: "HQ" },
    cwd: app.paths.companyDir,
  });
  assert.doesNotMatch(ceoPrompt, /🟢|🟡|🔴|绿灯|黄灯|红灯|三色自主权/);
  assert.match(ceoPrompt, /自主权与审批边界/);
  assert.match(ceoPrompt, /老板明确交办的活默认即一次性闭环授权/);
  assert.match(ceoPrompt, /co task children/);
  assert.match(ceoPrompt, /co abort --children/);

  // 6b) Validation rejects empty runtime/model on API and CLI
  const emptyRuntimeRes = await api("POST", "/api/internal/review", {
    requirement: "check", runtime: "   ",
  }, "platform-lead");
  assert.equal(emptyRuntimeRes.status, 400);

  const emptyModelRes = await api("POST", "/api/internal/review", {
    requirement: "check", model: "",
  }, "platform-lead");
  assert.equal(emptyModelRes.status, 400);

  await assert.rejects(
    () => cli(["review", "检查交付", "--runtime", ""], { caller: "platform-lead" }),
    /--runtime 不能为空/
  );
  await assert.rejects(
    () => cli(["review", "检查交付", "--model", ""], { caller: "platform-lead" }),
    /--model 不能为空/
  );

  // 6c) End-to-end CLI -> /api/internal/review -> runUnbiasedReview passes runtime & model through to adapter
  if (process.platform !== "win32") {
    const captureArgsFile = path.join(app.paths.companyDir, "agy-review-args.json");
    const fakeAgy = write(
      "fake-agy-review.cjs",
      `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(captureArgsFile)}, JSON.stringify(process.argv.slice(2)));
process.stdin.once("data", () => {
  console.log(JSON.stringify({
    event: "result",
    result: { status: "SUCCESS", response: "VERDICT: PASS\\n已核对所有不变量。", conversation_id: "rev-conv-1" }
  }));
});
`
    );
    fs.chmodSync(fakeAgy, 0o755);
    app.configStore.saveConfig({ defaultCwd: app.paths.companyDir, runtimeDefaults: { antigravityBin: fakeAgy } });
    const targetFile = write("delivery.md", "# 交付原件\n全部通过。\n");

    const { stdout } = await cli(
      ["review", "核验交付文档", "--target-file", targetFile, "--runtime", "antigravity-cli", "--model", "gemini-helium-high"],
      { caller: "platform-lead" }
    );
    assert.match(stdout, /VERDICT: PASS/);
    const capturedArgs = JSON.parse(fs.readFileSync(captureArgsFile, "utf8"));
    const modelIdx = capturedArgs.indexOf("--model");
    assert.ok(modelIdx >= 0, `expected --model in agy args: ${capturedArgs.join(" ")}`);
    assert.equal(capturedArgs[modelIdx + 1], "gemini-helium-high");
  }
});

test("7. R2 regressions: currentTaskId auth, independent subtree pruning, abort race guard, DONE async exemption, strict sessionId & CLI/frontmatter", async (t) => {
  const { app, api, cli } = await startServerWithRoles(t, [
    { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", maxConcurrency: 2 },
    { id: "platform-lead", name: "平台总监", tier: 2, reportsTo: "ceo", maxConcurrency: 2 },
    { id: "platform-dev", name: "平台研发", tier: 3, reportsTo: "platform-lead", maxConcurrency: 2 },
    { id: "ops-lead", name: "运维总监", tier: 2, reportsTo: "ceo", maxConcurrency: 2 },
    { id: "ops-dev", name: "运维专员", tier: 3, reportsTo: "ops-lead", maxConcurrency: 2 },
  ]);
  const { orchestrator: orch, db } = app;

  // R2-Minor-3: empty frontmatter must close immediately and never scan body horizontal rules
  assert.deepEqual(
    parseMemoryFrontmatter("---\n---\n\n正文段落\nstatus: superseded\nsuperseded_by: fake.md\n---\n"),
    { status: "active", supersededBy: "", importance: 1.0 }
  );

  // R2-Minor-1: `co abort --children --role ""` rejected instead of silently falling back
  await assert.rejects(
    () => cli(["abort", "--children", "--role", ""], { caller: "ceo" }),
    /--role 需要指定岗位 ID/
  );

  // R2-P1-1: `currentTaskId` must be strictly authorized on both GET /api/tasks/children & POST /api/tasks/abort-children
  const ceoSecretRoot = db.createTask({ id: "task-ceo-secret", title: "CEO机密主单", description: "s", createdBy: "owner", assignedTo: "ceo" });
  db.updateTask(ceoSecretRoot.id, { status: TASK_STATUS.RUNNING });
  const ceoSecretChild = db.createTask({
    id: "task-ceo-secret-child", parentId: ceoSecretRoot.id, title: "CEO机密子单", description: "sc",
    createdBy: "ceo", assignedTo: "ops-lead",
  });
  db.updateTask(ceoSecretChild.id, { status: TASK_STATUS.RUNNING });

  for (const query of [
    `/api/tasks/children?currentTaskId=${ceoSecretRoot.id}`,
    `/api/tasks/children?role=platform-dev&currentTaskId=${ceoSecretRoot.id}`,
  ]) {
    const res = await api("GET", query, undefined, "platform-dev");
    assert.equal(res.status, 403, query);
    const body = await res.json();
    assert.equal(body.tasks, undefined);
  }
  const abortBypassRes = await api("POST", "/api/tasks/abort-children", {
    currentTaskId: ceoSecretRoot.id,
  }, "platform-dev");
  assert.equal(abortBypassRes.status, 403);
  const abortBypassBody = await abortBypassRes.json();
  assert.equal(abortBypassBody.skippedPermissionTaskIds, undefined);
  assert.equal(abortBypassBody.skippedIndependentTaskIds, undefined);

  // Missing currentTaskId -> 404; blank currentTaskId on POST -> 400
  assert.equal((await api("GET", "/api/tasks/children?currentTaskId=task-does-not-exist", undefined, "platform-dev")).status, 404);
  assert.equal((await api("POST", "/api/tasks/abort-children", { currentTaskId: "   " }, "platform-dev")).status, 400);
  db.updateTask(ceoSecretChild.id, { status: TASK_STATUS.DONE });
  db.updateTask(ceoSecretRoot.id, { status: TASK_STATUS.DONE });

  // R2-P1-2: Independent node protection must prune its entire descendant subtree (abort & DONE orphan check & DFS)
  const parentP = db.createTask({ id: "task-p-indep-root", title: "父任务P", description: "p", createdBy: "owner", assignedTo: "ceo" });
  db.updateTask(parentP.id, { status: TASK_STATUS.RUNNING });
  const indepI = db.createTask({
    id: "task-i-indep", parentId: parentP.id, title: "独立监控I", description: "i",
    createdBy: "ceo", assignedTo: "ops-lead", independent: true,
  });
  db.updateTask(indepI.id, { status: TASK_STATUS.RUNNING });
  const subS = db.createTask({
    id: "task-s-under-indep", parentId: indepI.id, title: "独立子任务S", description: "s",
    createdBy: "ops-lead", assignedTo: "ops-dev",
  });
  db.updateTask(subS.id, { status: TASK_STATUS.RUNNING });
  const normalChildN = db.createTask({
    id: "task-n-normal", parentId: parentP.id, title: "普通子任务N", description: "n",
    createdBy: "ceo", assignedTo: "platform-lead",
  });
  db.updateTask(normalChildN.id, { status: TASK_STATUS.RUNNING });

  // includeIndependent: false prunes BOTH I and S across all tree modes
  assert.deepEqual(
    orch.getChildTaskTree({ parentTaskId: parentP.id, includeIndependent: false }).map((x) => x.id),
    [normalChildN.id]
  );
  assert.deepEqual(
    orch.getChildTaskTree({ roleId: "ceo", activeOnly: true, includeIndependent: false }).map((x) => x.id),
    [normalChildN.id]
  );
  const allNonIndep = orch.getChildTaskTree({ roleId: "ceo", activeOnly: false, includeIndependent: false }).map((x) => x.id);
  assert.ok(allNonIndep.includes(normalChildN.id));
  assert.ok(!allNonIndep.includes(indepI.id) && !allNonIndep.includes(subS.id));

  // Cascade abort on parentP aborts N, skips I, and MUST NOT touch S!
  const abortIndepRes = orch.abortChildTasks({ parentTaskId: parentP.id, requestedBy: "ceo", reason: "测试独立子树保护" });
  assert.deepEqual(abortIndepRes.abortedTaskIds, [normalChildN.id]);
  assert.deepEqual(abortIndepRes.skippedIndependentTaskIds, [indepI.id]);
  assert.equal(db.getTask(normalChildN.id).status, TASK_STATUS.FAILED);
  assert.equal(db.getTask(indepI.id).status, TASK_STATUS.RUNNING);
  assert.equal(db.getTask(subS.id).status, TASK_STATUS.RUNNING);

  // Also test when I is DONE while S is still running -> roleId cascade & DONE orphan check still protect S
  db.updateTask(indepI.id, { status: TASK_STATUS.DONE });
  const roleAbortRes = orch.abortChildTasks({ roleId: "ceo", requestedBy: "ceo", reason: "二次级联检查" });
  assert.equal(roleAbortRes.abortedCount, 0);
  assert.equal(db.getTask(subS.id).status, TASK_STATUS.RUNNING);

  const orphanEvents = [];
  orch.on("sse", (ev) => {
    if (ev.type === "orphan_subtasks_detected") orphanEvents.push(ev.data);
  });
  await orch.executeRoleRun({ roleId: "ceo", taskId: parentP.id, prompt: "主线正常结单" });
  assert.equal(orphanEvents.length, 0, "descendant of independent task must not trigger orphan alert on P DONE");
  db.updateTask(subS.id, { status: TASK_STATUS.DONE });

  // R2-P1-3: Duplicate abort while active controller is already aborted must NOT fall through to dbOnly
  const raceTask = db.createTask({ id: "task-abort-race", title: "竞态中止任务", description: "r", createdBy: "ceo", assignedTo: "platform-dev" });
  db.updateTask(raceTask.id, { status: TASK_STATUS.RUNNING });
  const raceCtrl = new AbortController();
  orch.activeAbortControllers.set("run-race-1", {
    runId: "run-race-1",
    roleId: "platform-dev",
    roleSessionId: "sess-default-platform-dev",
    taskId: raceTask.id,
    originSessionId: null,
    controller: raceCtrl,
    primary: true,
  });
  let taskUpdatedCount = 0;
  const onSse = (ev) => {
    if (ev.type === "task_updated" && ev.data?.id === raceTask.id) taskUpdatedCount++;
  };
  orch.on("sse", onSse);
  try {
    // 1st abort triggers controller.abort() (does not touch DB synchronously)
    const first = orch.abortRoleRun("platform-dev", { taskId: raceTask.id, requestedBy: "ceo", reason: "首次中止" });
    assert.equal(first.aborted, true);
    assert.equal(first.primaryCount, 1);
    assert.equal(raceCtrl.signal.aborted, true);
    assert.equal(db.getTask(raceTask.id).status, TASK_STATUS.RUNNING);

    // 2nd abort while worker is still exiting (controller still in map with signal.aborted=true)
    const second = orch.abortRoleRun("platform-dev", { taskId: raceTask.id, requestedBy: "ceo", reason: "重复中止" });
    assert.equal(second.aborted, false);
    assert.equal(second.abortedCount, 0);
    assert.equal(db.getTask(raceTask.id).status, TASK_STATUS.RUNNING, "must not prematurely overwrite DB via dbOnly");
    assert.equal(taskUpdatedCount, 0, "must not emit duplicate task_updated while controller is tearing down");

    // Direct _abortSingleTask also respects matchedActiveRun race guard
    const singleSecond = orch._abortSingleTask(db.getTask(raceTask.id), { requestedBy: "ceo", reason: "重复单点" });
    assert.equal(singleSecond.aborted, false);
    assert.equal(singleSecond.raced, true);
    assert.equal(db.getTask(raceTask.id).status, TASK_STATUS.RUNNING);
  } finally {
    orch.off("sse", onSse);
    orch.activeAbortControllers.delete("run-race-1");
    db.updateTask(raceTask.id, { status: TASK_STATUS.FAILED });
  }

  // R2-P1-4: DONE orphan detection exempts legitimate expects_callback=1 async tasks across later turns & done intermediates
  const turnP1 = db.createTask({ id: "task-p1-spawn", title: "P1派单", description: "p1", createdBy: "owner", assignedTo: "ceo" });
  db.updateTask(turnP1.id, { status: TASK_STATUS.DONE, resultSummary: "已异步派出" });
  const asyncC1 = db.createTask({
    id: "task-c1-valid-async", parentId: turnP1.id, title: "合法在途回调单", description: "c1",
    createdBy: "ceo", assignedTo: "platform-lead", expectsCallback: true,
  });
  db.updateTask(asyncC1.id, { status: TASK_STATUS.RUNNING });

  // Later unrelated turn P2 closes DONE while C1 is still running -> must NOT false-positive as orphan!
  const turnP2 = db.createTask({ id: "task-p2-other", title: "P2新回合", description: "p2", createdBy: "owner", assignedTo: "ceo" });
  await orch.executeRoleRun({ roleId: "ceo", taskId: turnP2.id, prompt: "处理另一件小事" });
  assert.equal(orphanEvents.length, 0, "valid expects_callback=1 child from P1 must not false-positive when P2 closes DONE");

  // Multi-tier async chain crossing a DONE intermediate node: C1 finishes DONE after handing off to G1 (expectsCallback=1)
  db.updateTask(asyncC1.id, { status: TASK_STATUS.DONE, resultSummary: "已交棒给研发" });
  const grandG1 = db.createTask({
    id: "task-g1-valid-chain", parentId: asyncC1.id, title: "研发在途回调单", description: "g1",
    createdBy: "platform-lead", assignedTo: "platform-dev", expectsCallback: true,
  });
  db.updateTask(grandG1.id, { status: TASK_STATUS.RUNNING });
  const turnP3 = db.createTask({ id: "task-p3-chain", title: "P3回合", description: "p3", createdBy: "owner", assignedTo: "ceo" });
  await orch.executeRoleRun({ roleId: "ceo", taskId: turnP3.id, prompt: "继续处理" });
  assert.equal(orphanEvents.length, 0, "multi-tier async callback crossing done intermediate must not false-positive");
  db.updateTask(grandG1.id, { status: TASK_STATUS.DONE });

  // Contrast: a child under a FAILED parent (even with expectsCallback=1) IS still flagged as orphan!
  const failedParent = db.createTask({ id: "task-p-failed-for-orphan", title: "失败父单", description: "f", createdBy: "owner", assignedTo: "ceo" });
  db.updateTask(failedParent.id, { status: TASK_STATUS.FAILED, resultSummary: "已中止: 取消" });
  const staleChild = db.createTask({
    id: "task-c-under-failed", parentId: failedParent.id, title: "失败父单残留子单", description: "stale",
    createdBy: "ceo", assignedTo: "ops-lead", expectsCallback: true,
  });
  db.updateTask(staleChild.id, { status: TASK_STATUS.RUNNING });
  const turnP4 = db.createTask({ id: "task-p4-detect", title: "P4检测", description: "p4", createdBy: "owner", assignedTo: "ceo" });
  await orch.executeRoleRun({ roleId: "ceo", taskId: turnP4.id, prompt: "收口" });
  assert.equal(orphanEvents.length, 1);
  assert.deepEqual(orphanEvents[0].orphanTaskIds, [staleChild.id]);
  db.updateTask(staleChild.id, { status: TASK_STATUS.DONE });

  // R2-Minor-2: Explicit sessionId strictly matches caller_session_id (never touches other sessions or null-session tasks)
  const sessA = orch.createRoleTopicSession("ceo", { title: "话题A" }).id;
  const sessB = orch.createRoleTopicSession("ceo", { title: "话题B" }).id;
  const taskSessA = db.createTask({
    id: "task-sess-a", title: "A子任务", description: "a", createdBy: "ceo", assignedTo: "ops-lead", callerSessionId: sessA,
  });
  const taskSessB = db.createTask({
    id: "task-sess-b", title: "B子任务", description: "b", createdBy: "ceo", assignedTo: "ops-lead", callerSessionId: sessB,
  });
  const taskNoSess = db.createTask({
    id: "task-no-sess", title: "无会话任务", description: "n", createdBy: "ceo", assignedTo: "ops-lead", callerSessionId: null,
  });
  for (const x of [taskSessA, taskSessB, taskNoSess]) db.updateTask(x.id, { status: TASK_STATUS.RUNNING });

  const sessAbort = orch.abortRoleRun("ceo", { sessionId: sessA, requestedBy: "owner", reason: "仅中止话题A" });
  assert.deepEqual(sessAbort.cascadedTaskIds, [taskSessA.id]);
  assert.equal(db.getTask(taskSessA.id).status, TASK_STATUS.FAILED);
  assert.equal(db.getTask(taskSessB.id).status, TASK_STATUS.RUNNING);
  assert.equal(db.getTask(taskNoSess.id).status, TASK_STATUS.RUNNING);
  for (const x of [taskSessB, taskNoSess]) db.updateTask(x.id, { status: TASK_STATUS.DONE });
});

test("8. R3 regressions: scheduled/independent tasks manage own subtree while shielded from supervisor; terminal barrier & broken ancestor chains trigger orphan detection", async (t) => {
  const { app } = await startServerWithRoles(t, [
    { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", maxConcurrency: 2 },
    { id: "ops-lead", name: "运维总监", tier: 2, reportsTo: "ceo", maxConcurrency: 2 },
    { id: "ops-dev", name: "运维专员", tier: 3, reportsTo: "ops-lead", maxConcurrency: 2 },
    { id: "ops-sub", name: "运维辅助", tier: 3, reportsTo: "ops-dev", maxConcurrency: 2 },
  ]);
  const { orchestrator: orch, db } = app;

  // 8a) Scheduled task `[定时派单]` under supervisor parent P spawns T_child -> T_grand:
  // (iv) Supervisor aborting P must protect T_sched and its descendants;
  // (i) T_child executor can abort T_grand;
  // (ii) T_sched executor can abort T_child & T_grand;
  // (iii) T_sched closing DONE with unawaited T_child still detects orphan.
  const supParent = db.createTask({ id: "task-sup-p", title: "CEO父单", description: "p", createdBy: "owner", assignedTo: "ceo" });
  db.updateTask(supParent.id, { status: TASK_STATUS.RUNNING });
  const schedTask = db.createTask({
    id: "task-sched-root", parentId: supParent.id, title: "[定时派单] 巡检集群", description: "sched",
    createdBy: "scheduler", assignedTo: "ops-lead",
  });
  db.updateTask(schedTask.id, { status: TASK_STATUS.RUNNING });
  const childTask = db.createTask({
    id: "task-sched-child", parentId: schedTask.id, title: "子巡检", description: "c",
    createdBy: "ops-lead", assignedTo: "ops-dev", expectsCallback: false,
  });
  db.updateTask(childTask.id, { status: TASK_STATUS.RUNNING });
  const grandTask = db.createTask({
    id: "task-sched-grand", parentId: childTask.id, title: "孙巡检", description: "g",
    createdBy: "ops-dev", assignedTo: "ops-sub", expectsCallback: false,
  });
  db.updateTask(grandTask.id, { status: TASK_STATUS.RUNNING });

  // (iv) Supervisor (CEO) aborting supParent protects schedTask, childTask, grandTask
  const supAbort = orch.abortChildTasks({ parentTaskId: supParent.id, requestedBy: "ceo", reason: "停止上级单" });
  assert.equal(supAbort.abortedCount, 0);
  assert.deepEqual(supAbort.skippedIndependentTaskIds, [schedTask.id]);
  assert.equal(db.getTask(schedTask.id).status, TASK_STATUS.RUNNING);
  assert.equal(db.getTask(childTask.id).status, TASK_STATUS.RUNNING);
  assert.equal(db.getTask(grandTask.id).status, TASK_STATUS.RUNNING);

  // (i) T_child executor (ops-dev) calls abortChildTasks({ roleId: "ops-dev", currentTaskId: childTask.id }) -> aborts grandTask!
  const devAbort = orch.abortChildTasks({
    roleId: "ops-dev",
    currentTaskId: childTask.id,
    requestedBy: "ops-dev",
    reason: "子任务止损孙任务",
    excludeTaskIds: [childTask.id],
    excludeRoleId: "ops-dev",
  });
  assert.deepEqual(devAbort.abortedTaskIds, [grandTask.id]);
  assert.equal(db.getTask(grandTask.id).status, TASK_STATUS.FAILED);
  assert.equal(db.getTask(childTask.id).status, TASK_STATUS.RUNNING);

  // (ii) Re-create grandTask2 under childTask; T_sched executor (ops-lead) aborts BOTH childTask & grandTask2!
  const grandTask2 = db.createTask({
    id: "task-sched-grand-2", parentId: childTask.id, title: "孙巡检2", description: "g2",
    createdBy: "ops-dev", assignedTo: "ops-sub", expectsCallback: false,
  });
  db.updateTask(grandTask2.id, { status: TASK_STATUS.RUNNING });
  const schedAbort = orch.abortChildTasks({
    roleId: "ops-lead",
    currentTaskId: schedTask.id,
    requestedBy: "ops-lead",
    reason: "定时任务止损名下子树",
    excludeTaskIds: [schedTask.id],
    excludeRoleId: "ops-lead",
  });
  assert.deepEqual(schedAbort.abortedTaskIds.sort(), [childTask.id, grandTask2.id].sort());
  assert.equal(db.getTask(childTask.id).status, TASK_STATUS.FAILED);
  assert.equal(db.getTask(grandTask2.id).status, TASK_STATUS.FAILED);
  assert.equal(db.getTask(schedTask.id).status, TASK_STATUS.RUNNING);

  // (iii) T_sched closes DONE while an unawaited child is still running -> triggers orphan_subtasks_detected!
  const orphanEvents = [];
  orch.on("sse", (ev) => {
    if (ev.type === "orphan_subtasks_detected") orphanEvents.push(ev.data);
  });
  const schedUnawaited = db.createTask({
    id: "task-sched-unawaited", parentId: schedTask.id, title: "定时单未收口子任务", description: "u",
    createdBy: "ops-lead", assignedTo: "ops-dev", expectsCallback: false,
  });
  db.updateTask(schedUnawaited.id, { status: TASK_STATUS.RUNNING });
  await orch.executeRoleRun({ roleId: "ops-lead", taskId: schedTask.id, prompt: "定时任务结单" });
  assert.equal(orphanEvents.length, 1);
  assert.deepEqual(orphanEvents[0].orphanTaskIds, [schedUnawaited.id]);
  db.updateTask(schedUnawaited.id, { status: TASK_STATUS.DONE });
  db.updateTask(supParent.id, { status: TASK_STATUS.DONE });

  // 8b) Terminal barrier & broken/terminated intermediate chains MUST NOT be exempted from orphan detection
  // Case (i): Terminal barriers (COMPLETED / TRIGGERED / FAILED) with running expects_callback=1 child
  for (const [idx, barStatus] of [BARRIER_STATUS.COMPLETED, BARRIER_STATUS.TRIGGERED, BARRIER_STATUS.FAILED].entries()) {
    orphanEvents.length = 0;
    const bar = db.createBarrier({ id: `bar-term-${idx}`, title: `终态批次-${barStatus}`, callerRole: "ceo" });
    db.updateBarrier(bar.id, { status: barStatus });
    const barRunner = db.createTask({
      id: `task-bar-term-child-${idx}`, barrierId: bar.id, title: "终态批次残留支线", description: "b",
      createdBy: "ceo", assignedTo: "ops-lead", expectsCallback: true,
    });
    db.updateTask(barRunner.id, { status: TASK_STATUS.RUNNING });
    const closeTurn = db.createTask({ id: `task-close-bar-${idx}`, title: "主线结单", description: "c", createdBy: "owner", assignedTo: "ceo" });
    await orch.executeRoleRun({ roleId: "ceo", taskId: closeTurn.id, prompt: "收口" });
    assert.equal(orphanEvents.length, 1, `terminal barrier (${barStatus}) child must be detected as orphan`);
    assert.deepEqual(orphanEvents[0].orphanTaskIds, [barRunner.id]);
    db.updateTask(barRunner.id, { status: TASK_STATUS.DONE });
  }

  // Case (ii): C1 (DONE, awaiting) -> M1 (FAILED) -> G1 (RUNNING, expects_callback=1): broken chain MUST NOT exempt G1
  orphanEvents.length = 0;
  const c1Done = db.createTask({
    id: "task-r3-c1-done", title: "C1完成", description: "c1",
    createdBy: "ceo", assignedTo: "ops-lead", expectsCallback: true,
  });
  db.updateTask(c1Done.id, { status: TASK_STATUS.DONE, resultSummary: "正常完成" });
  const m1Failed = db.createTask({
    id: "task-r3-m1-failed", parentId: c1Done.id, title: "M1失败", description: "m1",
    createdBy: "ops-lead", assignedTo: "ops-dev", expectsCallback: true,
  });
  db.updateTask(m1Failed.id, { status: TASK_STATUS.FAILED, resultSummary: "Error: boom" });
  const g1Broken = db.createTask({
    id: "task-r3-g1-broken", parentId: m1Failed.id, title: "断链孤儿G1", description: "g1",
    createdBy: "ops-dev", assignedTo: "ops-sub", expectsCallback: true,
  });
  db.updateTask(g1Broken.id, { status: TASK_STATUS.RUNNING });
  const closeBroken = db.createTask({ id: "task-r3-close-broken", title: "断链结单", description: "cb", createdBy: "owner", assignedTo: "ceo" });
  await orch.executeRoleRun({ roleId: "ceo", taskId: closeBroken.id, prompt: "结单" });
  assert.equal(orphanEvents.length, 1);
  assert.deepEqual(orphanEvents[0].orphanTaskIds, [g1Broken.id]);
  db.updateTask(g1Broken.id, { status: TASK_STATUS.DONE });

  // Case (iii): P1 (DONE) -> C1 (DONE, result_summary="已中止: ...", expects_callback=1) -> G1 (RUNNING, expects_callback=1): terminated summary MUST NOT exempt G1
  orphanEvents.length = 0;
  const p1Term = db.createTask({ id: "task-r3-p1-term", title: "P1", description: "p1", createdBy: "owner", assignedTo: "ceo" });
  db.updateTask(p1Term.id, { status: TASK_STATUS.DONE, resultSummary: "ok" });
  const c1TermSummary = db.createTask({
    id: "task-r3-c1-term-sum", parentId: p1Term.id, title: "C1已中止摘要", description: "c1",
    createdBy: "ceo", assignedTo: "ops-lead", expectsCallback: true,
  });
  db.updateTask(c1TermSummary.id, { status: TASK_STATUS.DONE, resultSummary: "已中止: 人工核销" });
  const g1Term = db.createTask({
    id: "task-r3-g1-term", parentId: c1TermSummary.id, title: "中止摘要下残留G1", description: "g1",
    createdBy: "ops-lead", assignedTo: "ops-dev", expectsCallback: true,
  });
  db.updateTask(g1Term.id, { status: TASK_STATUS.RUNNING });
  const closeTerm = db.createTask({ id: "task-r3-close-term", title: "终结摘要结单", description: "ct", createdBy: "owner", assignedTo: "ceo" });
  await orch.executeRoleRun({ roleId: "ceo", taskId: closeTerm.id, prompt: "结单" });
  assert.equal(orphanEvents.length, 1);
  assert.deepEqual(orphanEvents[0].orphanTaskIds, [g1Term.id]);
  db.updateTask(g1Term.id, { status: TASK_STATUS.DONE });

  // Case (iv) [R4]: Terminal-barrier branch `c` whose `parent_id` points to a valid awaiting task `P` MUST still be flagged as orphan
  orphanEvents.length = 0;
  const barDoneForChild = db.createBarrier({ id: "bar-r4-done-child", title: "终态批次R4-1", callerRole: "ceo" });
  db.updateBarrier(barDoneForChild.id, { status: BARRIER_STATUS.COMPLETED });
  const awaitingParentP = db.createTask({
    id: "task-r4-awaiting-p", title: "合法等待父任务P", description: "p",
    createdBy: "ceo", assignedTo: "ops-lead", expectsCallback: true,
  });
  db.updateTask(awaitingParentP.id, { status: TASK_STATUS.RUNNING });
  const termBarBranchUnderP = db.createTask({
    id: "task-r4-term-bar-under-p", parentId: awaitingParentP.id, barrierId: barDoneForChild.id,
    title: "挂在合法父任务下的终态批次残留支线", description: "c",
    createdBy: "ops-lead", assignedTo: "ops-dev", expectsCallback: true,
  });
  db.updateTask(termBarBranchUnderP.id, { status: TASK_STATUS.RUNNING });
  const closeR4a = db.createTask({ id: "task-r4-close-a", title: "R4结单A", description: "a", createdBy: "owner", assignedTo: "ceo" });
  await orch.executeRoleRun({ roleId: "ceo", taskId: closeR4a.id, prompt: "结单" });
  assert.equal(orphanEvents.length, 1);
  assert.deepEqual(orphanEvents[0].orphanTaskIds, [termBarBranchUnderP.id]);
  db.updateTask(termBarBranchUnderP.id, { status: TASK_STATUS.DONE });
  db.updateTask(awaitingParentP.id, { status: TASK_STATUS.DONE });

  // Case (v) [R4]: Direct async child (`barrier_id=null, expects_callback=1`) whose parent belongs to a terminal barrier MUST still be flagged as orphan
  orphanEvents.length = 0;
  const barDoneForParent = db.createBarrier({ id: "bar-r4-done-parent", title: "终态批次R4-2", callerRole: "ceo" });
  db.updateBarrier(barDoneForParent.id, { status: BARRIER_STATUS.COMPLETED });
  const termBarParentP = db.createTask({
    id: "task-r4-term-bar-parent", barrierId: barDoneForParent.id, title: "终态批次父任务P", description: "p",
    createdBy: "ceo", assignedTo: "ops-lead", expectsCallback: true,
  });
  db.updateTask(termBarParentP.id, { status: TASK_STATUS.DONE, resultSummary: "批次已结" });
  const directChildUnderTermBarParent = db.createTask({
    id: "task-r4-direct-child-under-term-bar", parentId: termBarParentP.id, barrierId: null,
    title: "终态批次父单下直派异步子单", description: "c",
    createdBy: "ceo", assignedTo: "ops-dev", expectsCallback: true,
  });
  db.updateTask(directChildUnderTermBarParent.id, { status: TASK_STATUS.RUNNING });
  const closeR4b = db.createTask({ id: "task-r4-close-b", title: "R4结单B", description: "b", createdBy: "owner", assignedTo: "ceo" });
  await orch.executeRoleRun({ roleId: "ceo", taskId: closeR4b.id, prompt: "结单" });
  assert.equal(orphanEvents.length, 1);
  assert.deepEqual(orphanEvents[0].orphanTaskIds, [directChildUnderTermBarParent.id]);
  db.updateTask(directChildUnderTermBarParent.id, { status: TASK_STATUS.DONE });
});
