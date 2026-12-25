import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createCompanyApp } from "../src/server.mjs";
import { clipBarrierText, wakeBarrierCaller } from "../src/core/barrier.mjs";
import { buildResumeRoleAnchor, buildRoleSystemPrompt } from "../src/execution/prompt-builder.mjs";
import { buildRoleFormState, serializeRoleFormState, FALLBACK_RUNTIME_CATALOG as catalog } from "../ui/js/role-form-model.js";

const cliFile = fileURLToPath(new URL("../bin/co.mjs", import.meta.url));
const runFile = promisify(execFile);

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "company-t14-"));
  const file = name => path.join(dir, name);
  fs.writeFileSync(file(".env.local"), "AGENT_COMPANY_AUTH_TOKEN=t14-local");
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  const orch = app.orchestrator;
  t.after(async () => {
    fs.writeFileSync(file("release-all"), "");
    await orch.waitForDrain();
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const driver = file("codex.cjs");
  fs.writeFileSync(driver, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const file = name => path.join(process.env.AGENT_COMPANY_DIR, name);
fs.readFileSync(0);
const id = process.env.AGENT_COMPANY_TASK_ID || "steer";
fs.writeFileSync(file(id + ".start"), JSON.stringify({ start: Date.now(), args: process.argv.slice(2) }));
const interval = setInterval(() => {
  if (!fs.existsSync(file("release-" + id)) && !fs.existsSync(file("release-all"))) return;
  clearInterval(interval);
  fs.writeFileSync(file(id + ".end"), String(Date.now()));
  console.log(JSON.stringify({ type: "thread.started", thread_id: "session-" + id }));
}, 10);
`, { mode: 0o755 });
  const codexBin = process.platform === "win32" ? file("codex.cmd") : driver;
  if (codexBin !== driver) fs.writeFileSync(codexBin, `@"${process.execPath}" "${driver}" %*\r\n`);
  app.configStore.saveConfig({ defaultCwd: dir, runtimeDefaults: { codexBin } });
  for (const [id, tier, reportsTo] of [["ceo", 1, "owner"], ["lead", 2, "ceo"], ["dev", 3, "lead"]]) {
    app.registry.saveRole({ id, tier, reportsTo, runtime: id === "dev" ? "codex" : "mock", maxConcurrency: id === "dev" ? 3 : 1 });
  }
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const env = { ...process.env, AGENT_COMPANY_URL: `http://127.0.0.1:${app.server.address().port}`,
    AGENT_COMPANY_AUTH_TOKEN: "t14-local", AGENT_COMPANY_CALLER_ROLE: "owner" };
  const cli = async (...args) => (await runFile(process.execPath, [cliFile, ...args], { cwd: dir, env })).stdout;
  const start = (id, opts = {}) => {
    app.db.createTask({ id, title: id, description: id, createdBy: "lead", assignedTo: "dev" });
    return orch.executeRoleRun({ roleId: "dev", taskId: id, prompt: id, ...opts });
  };
  return { app, orch, file, cli, start, release: id => fs.writeFileSync(file("release-" + id), "") };
}

async function until(check) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("Timed out waiting for worker");
}

test("T14-1. Three Codex processes overlap across distinct sessions & explicit stateless, org shows occupancy and sessions stay isolated", async t => {
  const { app, orch, start, file, release, cli } = await fixture(t);
  const topicB = orch.createRoleTopicSession("dev", { title: "并发话题B" }).id;
  const a = start("a"), b = start("b", { sessionId: topicB });
  await until(() => fs.existsSync(file("a.start")) && fs.existsSync(file("b.start")));
  const orgLine = (await cli("org")).split("\n").find(line => line.includes("T3 dev"));
  assert.match(orgLine, /并发:2/);
  assert.doesNotMatch(orgLine, /排队:/);
  const c = start("c", { stateless: true });
  await until(() => fs.existsSync(file("c.start")));
  const state = () => orch.getEmployeeSnapshots().find(r => r.id === "dev").state;
  assert.deepEqual([state().activeCount, state().queuedCount], [3, 0]);
  const ids = ["a", "b", "c"];
  const receipts = ids.map(id => JSON.parse(fs.readFileSync(file(id + ".start"))));
  assert.deepEqual(receipts.map(r => r.args.includes("--ephemeral")), [false, false, true]);
  await delay(500);
  release("a");
  await a;
  assert.deepEqual([state().status, state().activeCount], ["working", 2]);
  assert.ok(["b", "c"].includes(state().activeTaskId));
  assert.equal(app.db.getRun(state().activeRunId).task_id, state().activeTaskId);
  release("b");
  release("c");
  await Promise.all([b, c]);
  const ends = ids.map(id => Number(fs.readFileSync(file(id + ".end"))));
  const serialMs = receipts.reduce((ms, r, i) => ms + ends[i] - r.start, 0);
  assert.ok(Math.max(...ends) - Math.min(...receipts.map(r => r.start)) < serialMs * 0.8);
  const session = app.db.getActiveSession("dev");
  assert.deepEqual([session.active_session_id, session.turn_count, state().status, state().activeCount], ["session-a", 1, "idle", 0]);
  assert.equal(app.db.getRoleSession(topicB).provider_session_id, "session-b");
});

test("T14-2. CLI task/run aborts leave siblings working, role-wide abort reaches every remaining process", async t => {
  const { app, orch, file, start, cli } = await fixture(t);
  const topicB = orch.createRoleTopicSession("dev", { title: "话题B" }).id;
  const topicC = orch.createRoleTopicSession("dev", { title: "话题C" }).id;
  const job = (id, opts) => start(id, opts).then(() => "completed", err => err.code);
  const a = job("a"), b = job("b", { sessionId: topicB }), c = job("c", { sessionId: topicC });
  await until(() => ["a", "b", "c"].every(id => fs.existsSync(file(id + ".start"))));
  const d = job("d", { stateless: true });
  assert.deepEqual([orch.getEmployeeState("dev").activeCount, orch.getEmployeeState("dev").queuedCount], [3, 1]);
  const runB = app.db.listRunsByTask("b")[0].id;
  assert.equal(orch.abortRoleRun("dev", { runId: runB, taskId: "c" }).abortedCount, 0);
  await cli("abort", "dev", "--task", "a");
  assert.equal(await a, "ABORTED");
  await cli("abort", "dev", "--run", runB);
  assert.equal(await b, "ABORTED");
  assert.equal(app.db.getTask("c").status, "running");
  await until(() => fs.existsSync(file("d.start")));
  assert.equal(orch.abortRoleRun("dev").abortedCount, 2);
  assert.deepEqual(await Promise.all([c, d]), ["ABORTED", "ABORTED"]);
  assert.equal(orch.employeeStates.get("dev").activeCount, 0);
});

test("T14-3. Both callback types reach a live lead immediately and coalesce for CEO or an offline channel", async t => {
  const { app, orch, release } = await fixture(t);
  const host = orch.executeRoleRun({ roleId: "lead", prompt: "__SIMULATE_SLOW_MS:5000__" }).catch(err => err.code);
  await until(() => orch.activeLiveChannels.has("lead"));
  const hostId = orch.getEmployeeState("lead").activeRunId;
  const task = { toRole: "dev", description: "inspect" };
  const single = await orch.delegateTask({ ...task, fromRole: "lead", async: true, wakeCaller: true });
  const batch = await orch.delegateBatch({ fromRole: "lead", triggerMode: "each_done", tasks: [task, task] });
  release(single.taskId);
  release(batch.tasks[0].taskId);
  const events = () => app.db.listRoleEvents("lead").filter(e => e.event_type === "soft_inject");
  await until(() => events().length === 2);
  const payloads = events().map(e => JSON.parse(e.payload_json));
  assert.deepEqual(payloads.map(p => p.triggerType).sort(), ["async_delegate_callback", "barrier_each_done"]);
  await until(() => payloads.every(p => app.db.getTask(p.taskId).status === "done"));
  assert.ok(events().every(e => e.run_id === hostId));
  assert.deepEqual([orch.getEmployeeState("lead").queuedCount, orch.getEmployeeState("lead").status], [0, "working"]);
  orch.abortRoleRun("lead", { runId: hostId });
  assert.equal(await host, "ABORTED");
  release(batch.tasks[1].taskId);
  await orch.waitForDrain();

  for (const roleId of ["lead", "ceo"]) {
    const prompt = "__SIMULATE_SLOW_MS:300__" + (roleId === "lead" ? "__NO_LIVE_CHANNEL__" : "");
    const busy = orch.executeRoleRun({ roleId, prompt });
    if (roleId === "ceo") await until(() => orch.activeLiveChannels.has(roleId));
    const callbacks = ["async_delegate_callback", "barrier_each_done"].map(triggerType =>
      Promise.all(["first", "second"].map(prompt => orch.executeRoleRun({ roleId, triggerType, prompt, coalesceKey: triggerType }))));
    assert.equal(orch.getEmployeeState(roleId).queuedCount, 2);
    const original = await busy;
    for (const [first, second] of await Promise.all(callbacks)) {
      assert.notEqual(first.runId, original.runId);
      assert.equal(first.runId, second.runId);
      assert.match(app.db.getRun(first.runId).prompt_preview, /first[\s\S]*second/);
    }
  }
});

test("T14-4. Role editing preserves the slot limit and fresh/resumed leads see the nonblocking rule", async t => {
  const { app, file } = await fixture(t);
  const role = app.registry.get("dev");
  const lead = app.registry.get("lead");
  const readRole = id => JSON.parse(fs.readFileSync(file(`roles/${id}/role.json`)));
  assert.equal(lead.maxConcurrency, 1);
  assert.ok(!("maxConcurrency" in readRole("lead")));
  const state = buildRoleFormState(role, catalog);
  const edited = serializeRoleFormState(role, { ...state, title: "specialist" }, catalog);
  app.registry.saveRole(edited);
  assert.equal(readRole("dev").maxConcurrency, 3);
  assert.equal(app.registry.get("dev").maxConcurrency, 3);
  for (const n of [0, 9, 1.5]) assert.throws(() => app.registry.saveRole({ ...edited, maxConcurrency: n }), /maxConcurrency/);
  app.registry.saveRole({ ...edited, maxConcurrency: 8 });
  assert.equal(readRole("dev").maxConcurrency, 8);
  app.registry.saveRole({ ...edited, maxConcurrency: 1 });
  assert.ok(!("maxConcurrency" in readRole("dev")));
  const opts = { role: lead, directReports: [role], paths: app.paths, companyConfig: app.configStore.loadConfig() };
  assert.match(buildRoleSystemPrompt(opts), /立即释放回合.*不死等.*co schedule/);
  const resumed = buildResumeRoleAnchor(opts);
  assert.match(resumed, /invoke_subagent/);
  assert.match(resumed, /co delegate/);
  assert.match(resumed, /立即释放回合/);
});

test("T14-5. A pending steer resumes the primary conversation while an independent session/stateless job uses a free slot", async t => {
  const { orch, file, start, release } = await fixture(t);
  const primary = start("primary");
  const steer = start("steer", { triggerType: "steer" });
  const other = start("other", { stateless: true });
  await until(() => fs.existsSync(file("other.start")));
  const state = orch.getEmployeeState("dev");
  assert.deepEqual([state.activeCount, state.queuedCount], [2, 1]);
  assert.ok(!fs.existsSync(file("steer.start")));
  release("primary");
  await primary;
  await until(() => fs.existsSync(file("steer.start")));
  const { args } = JSON.parse(fs.readFileSync(file("steer.start")));
  assert.ok(args.includes("resume") && args.includes("session-primary") && !args.includes("--ephemeral"));
  release("steer");
  release("other");
  await Promise.all([steer, other]);
});

test("T14-6. Interrupt steer aborts only the target session run and leaves concurrent sibling session/stateless slots running", async t => {
  const { app, orch, file, start, release } = await fixture(t);
  const seed = start("seed");
  release("seed");
  await seed;
  const topicB = orch.createRoleTopicSession("dev", { title: "并发话题B" }).id;
  const a = start("a").then(() => "completed", err => err.code);
  const b = start("b", { sessionId: topicB });
  await until(() => fs.existsSync(file("a.start")) && fs.existsSync(file("b.start")));
  fs.unlinkSync(file("a.start"));
  const res = orch.steerRole("dev", { requestedBy: "lead", message: "redirect primary" });
  assert.equal(res.interrupted, true);
  await until(() => fs.existsSync(file("a.start")));
  assert.ok(app.db.listRunsByTask("a").some(r => r.status === "aborted"));
  const { args } = JSON.parse(fs.readFileSync(file("a.start")));
  assert.ok(args.includes("resume") && args.includes("session-seed") && !args.includes("--ephemeral"));
  assert.equal(app.db.getTask("b").status, "running");
  release("a");
  assert.equal(await a, "completed");
  release("b");
  await b;
  await orch.waitForDrain();
  assert.equal(app.db.getTask("b").status, "done");
  assert.equal(orch.getEmployeeState("dev").activeCount, 0);
});

test("T14-7. Stateless triggers share a busy role while reserving a foreground slot and never overlapping each other", async t => {
  const { app, orch, file, start, release } = await fixture(t);
  const role = { ...app.registry.get("dev"), triggers: [
    { id: "primary", reuseSession: true, targetDir: file(".") }, { id: "background", targetDir: file(".") },
  ] };
  const tick = () => app.scheduler.evaluateTriggers({ forceRoleId: "dev", ignoreCooldown: true });
  const state = () => orch.getEmployeeState("dev");

  app.registry.saveRole({ ...role, maxConcurrency: 1 });
  const first = start("first");
  assert.deepEqual(await tick(), []);

  app.registry.saveRole(role);
  const topicB = orch.createRoleTopicSession("dev", { title: "前台话题B" }).id;
  const second = start("second", { sessionId: topicB });
  assert.equal(state().activeCount, 2);
  assert.deepEqual(await tick(), []);
  release("second");
  await second;

  const [event] = await tick();
  assert.equal(event.triggerId, "background");
  assert.equal(state().activeCount, 2);
  const third = start("third", { sessionId: topicB });
  await until(() => fs.existsSync(file("third.start")));
  assert.deepEqual([state().activeCount, state().queuedCount], [3, 0]);
  release("first");
  release("third");
  await Promise.all([first, third]);

  assert.equal(state().activeCount, 1);
  assert.deepEqual(await tick(), []); // Only the background task remains, with two free slots.
  release(state().activeTaskId);
  assert.equal((await event.promise).task.assigned_to, "dev");
  const [primary] = await tick();
  assert.equal(primary.triggerId, "primary");
  release(state().activeTaskId);
  assert.ok((await primary.promise).output.runId);
});

test("T14-8. A trigger timeout survives role editing and stops its scheduled run", async t => {
  const { app } = await fixture(t);
  const role = { ...app.registry.get("dev"), runtime: "mock", triggers: [
    { id: "timed", enabled: true, precheck: "always_wake", prompt: "__SIMULATE_SLOW_MS:3000__", timeoutSec: 1 },
    { id: "untimed" },
  ] };
  const edited = serializeRoleFormState(role, buildRoleFormState(role, catalog), catalog);
  assert.equal(edited.triggers[0].timeoutSec, 1);
  assert.ok(!Object.hasOwn(edited.triggers[1], "timeoutSec"));
  app.registry.saveRole(edited);

  const [event] = await app.scheduler.evaluateTriggers({ forceRoleId: "dev" });
  assert.equal(event.triggerId, "timed");
  const { error } = await event.promise;
  assert.match(error, /硬超时 \(1s\)/);
  assert.equal(app.orchestrator.getEmployeeState("dev").activeCount, 0);
});

test("T14-B3. Barrier callback keeps 8000 chars and head/tail clips longer outputs with task pointer", async (t) => {
  const exact = "a".repeat(8000);
  assert.equal(clipBarrierText(exact, 8000, { headChars: 5500, tailChars: 2000, taskId: "task-123" }), exact);

  const longOut = "H".repeat(5500) + "M".repeat(2500) + "T".repeat(2000);
  const clipped = clipBarrierText(longOut, 8000, { headChars: 5500, tailChars: 2000, taskId: "task-xyz" });
  assert.ok(clipped.startsWith("H".repeat(5500)));
  assert.ok(clipped.endsWith("T".repeat(2000)));
  assert.match(clipped, /已省略 2500 字，完整输出见任务 task-xyz/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "company-t14-b3-"));
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  app.registry.saveRole({ id: "lead", name: "Lead", tier: 2, reportsTo: "ceo", runtime: "mock" });
  const barrier = app.db.createBarrier({
    id: "bar-b3-test",
    title: "长输出批次",
    callerRole: "lead",
    triggerMode: "all_settled",
    expectedCount: 1,
    sealed: true,
    notifyOwner: false,
  });
  const captured = [];
  t.mock.method(app.orchestrator, "executeRoleRun", async (opts) => {
    captured.push(opts.prompt);
    return { text: "ok", runId: "run-b3" };
  });
  await wakeBarrierCaller(app.orchestrator, {
    barrier,
    triggerReason: "all_done",
    structuredResults: [
      {
        taskId: "task-b3-long",
        roleId: "worker",
        roleName: "Worker",
        title: "长结果任务",
        status: "done",
        ok: true,
        durationMs: 100,
        summary: "开头".repeat(3000) + "中间".repeat(2000) + "尾部终结",
        error: "",
        urgent: false,
        urgentTitle: "",
      },
    ],
  });
  assert.equal(captured.length, 1);
  assert.match(captured[0], /已省略 \d+ 字，完整输出见任务 task-b3-long/);
  assert.match(captured[0], /尾部终结/);
});
