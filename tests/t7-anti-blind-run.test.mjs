import { testConsole } from "./fixtures/console-client.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createCompanyApp } from "../src/server.mjs";
import { isGenericToolEvent, parseDurationSec } from "../src/core/orchestrator.mjs";
import { buildRoleSystemPrompt } from "../src/execution/prompt-builder.mjs";
import { BARRIER_TRIGGER_MODE, TASK_STATUS } from "../src/domain/types.mjs";
import { store } from "../ui/js/store.js";
import { formatDrainingDetail } from "../ui/js/connection-state.js";
import { formatElapsed, renderLiveStrip } from "../ui/js/views/ceo-office.js";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("AGENT_COMPANY_")) delete process.env[key];
}

const execFileAsync = promisify(execFile);

function makeTempCompany(opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t7-blind-"));
  const companyDir = path.join(base, "agent-hq");
  fs.mkdirSync(companyDir, { recursive: true });
  fs.writeFileSync(
    path.join(companyDir, "company.json"),
    JSON.stringify({
      name: "T7 Anti-Blind HQ",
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
    charter: "Lead company",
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
    id: "research-lead",
    name: "Research Lead",
    title: "Research Lead",
    tier: 2,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
    charter: "Manage research",
    sop: "Research",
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
  app.registry.saveRole({
    id: "platform-dev",
    name: "Platform Dev",
    title: "Platform Dev",
    tier: 3,
    reportsTo: "research-lead",
    runtime: "mock",
    model: "mock-1",
    charter: "Dev",
    sop: "Code",
  });
  return { base, companyDir, app };
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 20, label = "condition" } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("T7-1. StuckDetector repeat_loop flags stuckSuspected once, routes alert to the manager, and lets run finish cleanly", async () => {
  const { base, app } = makeTempCompany();
  const events = [];
  app.orchestrator.on("sse", (ev) => events.push(ev));

  try {
    // Run 6 consecutive identical tool events on T3 (ops-lead -> doc-auditor): must alert ops-lead message channel, NOT ceo_inbox
    const task = app.db.createTask({
      id: "t7-repeat-t3",
      title: "Repeat Loop Check",
      description: "Test repeat loop",
      createdBy: "ops-lead",
      assignedTo: "doc-auditor",
      depth: 1,
    });
    const out = await app.orchestrator.executeRoleRun({
      roleId: "doc-auditor",
      prompt: "Run checks __SIMULATE_REPEAT_LOOP:6__",
      taskId: task.id,
      softTimeoutSec: 0,
      stuckSilenceMs: 0,
      notifyRole: "ops-lead",
    });

    assert.ok(out.text.includes("Doc Auditor"));
    assert.equal(app.db.getTask(task.id)?.status, TASK_STATUS.DONE);

    const stuckEvents = events.filter((e) => e.type === "stuck_suspected");
    assert.equal(stuckEvents.length, 1, "Repeat loop alert must fire only once per run");
    assert.equal(stuckEvents[0].data.reason, "repeat_loop");

    assert.ok(
      events.some((e) => e.type === "employee_updated" && e.data?.stuckSuspected === true && e.data?.stuckReason === "repeat_loop")
    );
    const dbEvents = app.db.listRoleEvents("doc-auditor", 30);
    assert.equal(dbEvents.filter((e) => e.event_type === "stuck_suspected").length, 1);

    // isolation: T2 -> T3 routes to messages(ops-lead), NOT ceo_inbox
    assert.equal(app.db.listCeoInbox({ limit: 20 }).length, 0);
    assert.equal(app.db.listMessages("ops-lead", 10).filter((m) => m.kind === "stuck_suspected").length, 1);

    // After completion, transient running/stuck fields reset cleanly
    const finalState = app.orchestrator.getEmployeeState("doc-auditor");
    assert.equal(finalState.activeStartedAt, null);
    assert.equal(finalState.lastEventAt, null);
    assert.equal(finalState.stuckSuspected, false);
    assert.equal(finalState.stuckReason, "");
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("repeat_loop distinguishes full Codex commands and still alerts on identical long commands", async t => {
  const { base, app } = makeTempCompany();
  t.after(() => { app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  const worker = path.join(base, "commands.cjs");
  fs.writeFileSync(worker, `#!${process.execPath}
const input = require("node:fs").readFileSync(0, "utf8");
const [, phase, mode] = input.match(/fixture (started|completed|paired) (different|same|mixed-exit)/);
const emit = row => console.log(JSON.stringify(row));
emit({type:"thread.started", thread_id:"fixture"});
for (let i = 0; i < 6; i++) {
  const command = "cat /tmp/" + "x".repeat(130) + "/" + (mode === "different" ? i % 2 : 0) + ".txt";
  if (phase !== "completed") emit({type:"item.started", item:{type:"command_execution", command}});
  if (phase !== "started") emit({type:"item.completed", item:{type:"command_execution", command, exit_code:mode === "mixed-exit" ? i % 2 : 0}});
}
emit({type:"item.completed", item:{type:"agent_message", text:"done"}});
emit({type:"turn.completed"});
`, { mode: 0o700 });
  app.configStore.saveConfig({ runtimeDefaults: { codexBin: worker } });
  const roleId = "ops-lead";
  app.registry.saveRole({ ...app.registry.get(roleId), runtime: "codex" });
  const alerts = [];
  let commandEvents = 0;
  app.orchestrator.on("sse", ev => {
    if (ev.type === "run_event" && ["tool_start", "tool_end"].includes(ev.data.type)) commandEvents++;
    if (ev.type === "stuck_suspected") alerts.push([ev.data.reason, commandEvents]);
  });
  const run = async (phase, mode, expected) => {
    alerts.length = 0;
    commandEvents = 0;
    const out = await app.orchestrator.executeRoleRun({ roleId, prompt: `fixture ${phase} ${mode}`, newSession: true });
    const events = app.db.listRoleEvents(roleId, 50).filter(e => e.run_id === out.runId);
    assert.equal(events.filter(e => e.event_type === "tool_start").length, phase === "completed" ? 0 : 6);
    assert.equal(events.filter(e => e.event_type === "tool_end").length, phase === "started" ? 0 : 6);
    assert.deepEqual(alerts, expected.map(reason => [reason, phase === "paired" ? 8 : 4]), `${phase} ${mode}`);
  };
  for (const phase of ["started", "completed", "paired"]) {
    await run(phase, "different", []);
    await run(phase, "same", ["repeat_loop"]);
  }
  await run("completed", "mixed-exit", []);
  await run("paired", "mixed-exit", []);
});

test("Codex file changes only alert the CEO for repeated edits to the same target", async t => {
  const { base, app } = makeTempCompany();
  t.after(() => { app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  const worker = path.join(base, "edits.cjs");
  fs.writeFileSync(worker, `#!${process.execPath}
const emit = row => console.log(JSON.stringify(row));
const edit = fields => emit({ type: "item.started", item: { type: "file_change", ...fields } });
for (let i = 0; i < 4; i++) edit({ changes: [{ path: "shared.js" }, { file_path: i + ".js" }] });
for (let i = 0; i < 4; i++) edit({});
for (let i = 0; i < 4; i++) edit({ path: "same.js" });
emit({ type: "item.completed", item: { type: "agent_message", text: "done" } });
emit({ type: "turn.completed" });
`, { mode: 0o700 });
  const roleId = "ops-lead";
  app.configStore.saveConfig({ runtimeDefaults: { codexBin: worker } });
  app.registry.saveRole({ ...app.registry.get(roleId), runtime: "codex" });
  await app.orchestrator.executeRoleRun({ roleId, prompt: "edit files", notifyRole: "ceo" });
  const edits = app.db.listRoleEvents(roleId).filter(e => e.event_type === "tool_start");
  assert.deepEqual(edits.slice(0, 4).map(e => e.summary),
    [0, 1, 2, 3].map(i => `修改文件: shared.js, ${i}.js`));
  const alerts = app.db.listCeoInbox().filter(e => e.title.includes("疑似死循环"));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].summary, /修改文件: same\.js/);
});

test("T7-2. StuckDetector silence watchdog fires single stuck_suspected alert without aborting slow worker", async () => {
  const { base, app } = makeTempCompany();
  const events = [];
  app.orchestrator.on("sse", (ev) => events.push(ev));

  try {
    const task = app.db.createTask({
      id: "t7-silence",
      title: "Silence Watchdog",
      description: "Test silence alert",
      createdBy: "ceo",
      assignedTo: "ops-lead",
      depth: 1,
    });
    const out = await app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      prompt: "Long silence __SIMULATE_SLOW_MS:750__",
      taskId: task.id,
      softTimeoutSec: 0,
      stuckSilenceMs: 280,
      notifyRole: "ceo",
    });

    assert.ok(out.text.includes("Ops Lead"));
    assert.equal(app.db.getTask(task.id)?.status, TASK_STATUS.DONE);

    const stuckEvents = events.filter((e) => e.type === "stuck_suspected");
    assert.equal(stuckEvents.length, 1);
    assert.equal(stuckEvents[0].data.reason, "silence");
    assert.equal(app.db.listCeoInbox({ limit: 20 }).filter((i) => i.priority === "high").length, 1);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T7-3. parseDurationSec, soft_timeout (non-fatal single alert), explicit hard timeout + run_events tail, and HTTP 400 validation", async () => {
  assert.equal(parseDurationSec(0), 0);
  assert.equal(parseDurationSec("0"), 0);
  assert.equal(parseDurationSec("30s"), 30);
  assert.equal(parseDurationSec("20m"), 1200);
  assert.equal(parseDurationSec("1h"), 3600);
  assert.equal(parseDurationSec("1200"), 1200);
  for (const bad of ["", "-5s", "abc", 1.5, -1, null]) {
    assert.throws(() => parseDurationSec(bad), /非法时长/);
  }

  const { base, app } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const events = [];
  app.orchestrator.on("sse", (ev) => events.push(ev));

  try {
    // 1) Soft timeout emits alert without killing task (via env fallback + run override)
    const prevSoftEnv = process.env.AGENT_COMPANY_SOFT_TIMEOUT_SEC;
    process.env.AGENT_COMPANY_SOFT_TIMEOUT_SEC = "1";
    const softTask = app.db.createTask({
      id: "t7-soft",
      title: "Soft Timeout Non-Fatal",
      description: "Test soft timeout",
      createdBy: "ceo",
      assignedTo: "ops-lead",
      depth: 1,
    });
    let softOut;
    try {
      softOut = await app.orchestrator.executeRoleRun({
        roleId: "ops-lead",
        prompt: "Slow but finishes __SIMULATE_SLOW_MS:1150__",
        taskId: softTask.id,
        stuckSilenceMs: 0,
        notifyRole: "ceo",
      });
    } finally {
      if (prevSoftEnv === undefined) delete process.env.AGENT_COMPANY_SOFT_TIMEOUT_SEC;
      else process.env.AGENT_COMPANY_SOFT_TIMEOUT_SEC = prevSoftEnv;
    }
    assert.ok(softOut.text.includes("Ops Lead"));
    assert.equal(app.db.getTask(softTask.id)?.status, TASK_STATUS.DONE);
    assert.equal(events.filter((e) => e.type === "soft_timeout").length, 1);
    assert.equal(app.db.listRoleEvents("ops-lead", 30).filter((e) => e.event_type === "soft_timeout").length, 1);
    assert.deepEqual(app.db.listCeoInbox(), []);
    assert.equal(events.some(e => e.type === "ceo_inbox_updated"), false);

    // 2) Explicit hard timeout aborts run and includes tail run_events in error
    const hardTask = app.db.createTask({
      id: "t7-hard",
      title: "Hard Timeout Abort",
      description: "Test hard timeout",
      createdBy: "ceo",
      assignedTo: "ops-lead",
      depth: 1,
    });
    await assert.rejects(
      app.orchestrator.executeRoleRun({
        roleId: "ops-lead",
        prompt: "Too slow __SIMULATE_SLOW_MS:3000__",
        taskId: hardTask.id,
        timeoutSec: 1,
        softTimeoutSec: 0,
        stuckSilenceMs: 0,
      }),
      /任务执行硬超时 \(1s\).*末尾事件:/
    );
    assert.equal(app.db.getTask(hardTask.id)?.status, TASK_STATUS.FAILED);
    await app.orchestrator.waitForDrain();
    assert.equal(app.orchestrator.getEmployeeState("ops-lead").consecutiveErrors, 1);
    assert.equal(app.db.listRunsByRole("ceo").filter(r => r.trigger_type === "ceo_urgent_triage").length, 1);

    // 3) Invalid timeout/softTimeout in /api/internal/delegate & delegate-batch -> 400
    const badDel = await fetch(`${baseUrl}/api/internal/delegate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fromRole: "ceo", toRole: "ops-lead", description: "x", softTimeout: "bad-dur" }),
    });
    assert.equal(badDel.status, 400);

    const badBatch = await fetch(`${baseUrl}/api/internal/delegate-batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fromRole: "ceo",
        tasks: [{ toRole: "ops-lead", description: "x", timeout: "-3m" }],
      }),
    });
    assert.equal(badBatch.status, 400);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("Legacy CLI delegation deadlines only remind while a task is running", async t => {
  const { base, app } = makeTempCompany();
  t.after(() => { app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const cli = (...args) => execFileAsync(process.execPath, [path.resolve(import.meta.dirname, "../bin/co.mjs"), ...args], {
    cwd: base, env: { ...process.env, AGENT_COMPANY_URL: `http://127.0.0.1:${app.server.address().port}`, AGENT_COMPANY_CALLER_ROLE: "ceo" },
  });
  const remindedWhileRunning = [];
  app.orchestrator.on("sse", ({ type, data }) => {
    if (type === "soft_timeout" && app.db.getTask(data.taskId)?.status === TASK_STATUS.RUNNING) {
      remindedWhileRunning.push(data.taskId);
    }
  });
  const slow = "__SIMULATE_SLOW_MS:1350__";
  await cli("delegate", "ops-lead", slow, "--sync", "--timeout", "1s", "--title", "单单旧限时");
  await cli("batch", "--timeout", "1s", "--json", JSON.stringify([
    { to: "ops-lead", task: slow, title: "批次旧限时" },
    { to: "research-lead", task: slow, title: "显式关闭提醒", timeoutSec: 1, softTimeoutSec: 0 },
  ]));
  await app.orchestrator.waitForDrain();
  for (const [title, expected] of [["单单旧限时", 1], ["批次旧限时", 1], ["显式关闭提醒", 0]]) {
    const task = app.db.listTasks().find(row => row.title === title);
    assert.equal(task?.status, TASK_STATUS.DONE, title);
    const [run] = app.db.listRunsByTask(task.id);
    const events = app.db.listRoleEvents(run.role_id).filter(event => event.run_id === run.id);
    assert.equal(run.status, "completed");
    assert.equal(remindedWhileRunning.filter(id => id === task.id).length, expected);
    assert.deepEqual(events.filter(e => /timeout/.test(e.event_type)).map(e => e.event_type), Array(expected).fill("soft_timeout"));
  }
});

test("Hard deadlines trip the breaker and route one recovery per incident", async () => {
  const { base, app } = makeTempCompany();
  const orch = app.orchestrator;
  const roleId = "doc-auditor";
  const run = { roleId, prompt: "__SIMULATE_SLOW_MS:3000__", timeoutSec: 1, softTimeoutSec: 0 };
  try {
    app.registry.saveRole({ ...app.registry.get(roleId), circuitBreaker: { maxConsecutiveErrors: 2 } });
    const manual = orch.executeRoleRun(run);
    await waitFor(() => orch.getEmployeeState(roleId)?.activeRunId);
    orch.abortRoleRun(roleId);
    await assert.rejects(manual, { code: "ABORTED" });
    assert.equal(orch.getEmployeeState(roleId).consecutiveErrors, 0);
    assert.equal(app.db.listTasks().length, 0);
    for (const count of [1, 2]) {
      await assert.rejects(orch.executeRoleRun(run), { code: "HARD_TIMEOUT" });
      await orch.waitForDrain();
      const state = orch.getEmployeeState(roleId);
      assert.equal(state.consecutiveErrors, count);
      assert.equal(state.status, count === 1 ? "error" : "tripped");
    }
    await assert.rejects(orch.delegateTask({ fromRole: "ops-lead", toRole: roleId, description: "熔断后的重试" }), /已触发.*连续失败 2 次/);
    assert.deepEqual(app.db.listRunsByRole(roleId).map(r => r.status).sort(), ["aborted", "failed", "failed"]);
    assert.deepEqual(app.db.listTasks().map(t => [t.assigned_to, t.status]).sort(), [[roleId, "failed"], ["ops-lead", "done"]]);
    assert.equal(app.db.listRunsByRole("ceo").length, 0);

    // Both supervisors trip, but each already has an asynchronous CEO review.
    for (const toRole of ["ops-lead", "research-lead"]) {
      app.registry.saveRole({ ...app.registry.get(toRole), circuitBreaker: { maxConsecutiveErrors: 1 } });
    }
    const spec = { title: "验收回执", description: "__SIMULATE_ERROR__" };
    await orch.delegateTask({ ...spec, fromRole: "ceo", toRole: "ops-lead", async: true, wakeCaller: true });
    await orch.delegateBatch({ fromRole: "ceo", tasks: [{ ...spec, toRole: "research-lead" }] });
    await orch.waitForDrain();
    assert.deepEqual(app.db.listRunsByRole("ceo").map(r => r.trigger_type).sort(), ["async_delegate_callback", "barrier_callback"]);
    assert.deepEqual(app.db.listCeoInbox().map(i => i.status), ["processed", "processed"]);
    const refused = await orch.delegateTask({ ...spec, fromRole: "ceo", toRole: "ops-lead", async: true });
    await orch.waitForDrain();
    assert.equal(app.db.getTask(refused.taskId).status, "failed");
    assert.equal(app.db.listRunsByTask(refused.taskId).length, 0);
    assert.deepEqual(app.db.listCeoInbox().filter(i => i.task_id === refused.taskId).map(i => i.status), ["unread"]);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T7-4. POST /api/roles/:id/steer & co steer enforce permission matrix and strictly preserve active_session_id", async () => {
  const { base, app } = makeTempCompany();
  const client = testConsole(app);
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const cliPath = path.join(app.paths.codeDir, "bin", "co.mjs");

  try {
    // Permission matrix (403) & empty message (400)
    for (const [caller, target, expected] of [
      ["doc-auditor", "platform-dev", 403],
      ["ops-lead", "ceo", 403],
      ["ops-lead", "research-lead", 403],
      ["ops-lead", "platform-dev", 403],
    ]) {
      const res = await client.fetch(`${baseUrl}/api/roles/${target}/steer`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Caller-Role": caller },
        body: JSON.stringify({ message: "转向" }),
      });
      assert.equal(res.status, expected, `${caller} steering ${target} expected ${expected}, got ${res.status}`);
    }
    const emptyMsg = await client.fetch(`${baseUrl}/api/roles/doc-auditor/steer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
      body: JSON.stringify({ message: "   " }),
    });
    assert.equal(emptyMsg.status, 400);

    // 1) Establish session on doc-auditor
    await app.orchestrator.delegateTask({
      fromRole: "ops-lead",
      toRole: "doc-auditor",
      title: "Init Session",
      description: "Establish initial session",
      async: false,
    });
    const initialSess = app.db.getActiveSession("doc-auditor");
    assert.ok(initialSess?.active_session_id);
    const preservedId = initialSess.active_session_id;

    // 2) An explicit queued steer shares the worker session, not the original task's return address.
    const topic = title => app.orchestrator.createRoleTopicSession("ops-lead", { title }).id;
    const original = topic("派单"), correction = topic("纠偏");
    const job = await app.orchestrator.delegateTask({
      fromRole: "ops-lead",
      toRole: "doc-auditor",
      callerSessionId: original, targetSessionId: initialSess.id, wakeCaller: true,
      title: "Busy Before Queued Steer",
      description: "Slow __SIMULATE_SLOW_MS:550__",
      async: true,
    });
    await waitFor(
      () => app.orchestrator.getEmployeeState("doc-auditor")?.status === "working",
      { label: "doc-auditor busy for queued steer" }
    );
    const queuedOut = await execFileAsync(
      "node",
      [cliPath, "steer", "doc-auditor", "先核对新指标", "--queue", "--session", initialSess.id],
      { env: { ...process.env, AGENT_COMPANY_AUTH_TOKEN: client.token, AGENT_COMPANY_URL: baseUrl,
        AGENT_COMPANY_CALLER_ROLE: "ops-lead", AGENT_COMPANY_SESSION_ID: correction } }
    );
    assert.match(queuedOut.stdout, /已排队顺延保会话纠偏/);
    await waitFor(() => app.orchestrator.getActiveWork().count === 0, { label: "queued steer drained" });
    const callbacks = app.db.listRunsByRole("ops-lead").filter(r => r.trigger_type === "async_delegate_callback");
    assert.equal(callbacks.length, 2);
    assert.ok(callbacks.every(r => r.status === "completed"));
    assert.equal(app.db.getTask(callbacks.find(r => r.session_id === original).task_id).parent_id, job.taskId);
    assert.match(callbacks.find(r => r.session_id === correction).prompt_preview, /\[纠偏完成\] 先核对新指标/);
    assert.equal(app.db.getActiveSession("doc-auditor")?.active_session_id, preservedId);
    assert.equal(app.db.listSessionHistory("doc-auditor", 10).length, 0);

    // 3) Preemptive steer (--interrupt) aborts in-flight run and preserves exact active_session_id
    await app.orchestrator.delegateTask({
      fromRole: "ops-lead",
      toRole: "doc-auditor",
      title: "Wrong Direction Run",
      description: "Long wrong run __SIMULATE_SLOW_MS:2500__",
      async: true,
    });
    await waitFor(
      () => app.orchestrator.getEmployeeState("doc-auditor")?.status === "working",
      { label: "doc-auditor busy for interrupt steer" }
    );
    const t0 = Date.now();
    const interruptOut = await execFileAsync(
      "node",
      [cliPath, "steer", "doc-auditor", "立刻停掉旧路径改看新日志", "--interrupt"],
      { env: { ...process.env, AGENT_COMPANY_AUTH_TOKEN: client.token, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ops-lead" } }
    );
    assert.match(interruptOut.stdout, /已打断并保会话抢占纠偏/);
    await waitFor(() => app.orchestrator.getActiveWork().count === 0, { label: "interrupt steer drained" });
    assert.ok(Date.now() - t0 < 1500, "Interrupt steer must abort slow run promptly");
    assert.equal(app.db.getActiveSession("doc-auditor")?.active_session_id, preservedId);
    assert.equal(app.db.listSessionHistory("doc-auditor", 10).length, 0);

    const latestRun = app.db.listRunsByRole("doc-auditor", 5)[0];
    assert.equal(latestRun.trigger_type, "steer");
    assert.ok(latestRun.output_text.includes(`[sess=${preservedId}]`));
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T7-5. /api/state?view=lite exposes timing/stuck fields and UI renderLiveStrip renders elapsed + amber stuck badge", async () => {
  const { base, app } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const prevDoc = globalThis.document;
  const prevEmployees = store.employees;

  try {
    const startedIso = new Date(Date.now() - 125_000).toISOString();
    const lastIso = new Date(Date.now() - 65_000).toISOString();
    app.orchestrator.setEmployeeState("ops-lead", {
      status: "working",
      currentActivity: "推理调优中",
      activeStartedAt: startedIso,
      lastEventAt: lastIso,
      stuckSuspected: true,
      stuckReason: "repeat_loop",
    });

    const liteRes = await (await fetch(`${baseUrl}/api/state?view=lite`)).json();
    const lead = liteRes.employees.find((e) => e.id === "ops-lead");
    assert.equal(lead.state.activeStartedAt, startedIso);
    assert.equal(lead.state.lastEventAt, lastIso);
    assert.equal(lead.state.stuckSuspected, true);

    assert.equal(formatElapsed(new Date(Date.now() - 45_000).toISOString()), "45s");
    assert.equal(formatElapsed(new Date(Date.now() - 12 * 60_000).toISOString()), "12m");
    assert.equal(formatElapsed(new Date(Date.now() - 65 * 60_000).toISOString()), "1h5m");

    const liveBox = { innerHTML: "", querySelectorAll: () => [] };
    globalThis.document = {
      getElementById: (id) => (id === "liveStripBox" ? liveBox : null),
    };
    store.employees = liteRes.employees;
    renderLiveStrip();
    assert.match(liveBox.innerHTML, /class="live-elapsed">⏱ 2m<\/span>/);
    assert.match(liveBox.innerHTML, /class="live-stuck-badge">⏳ 疑似停滞<\/span>/);
    assert.doesNotMatch(liveBox.innerHTML, /stdout|stderr|error stack/i);
  } finally {
    store.employees = prevEmployees;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T7-6. Explicit --verify acceptance gate auto-retries once in same session, collects changed files receipt, and rejects repeated failures", async () => {
  const { base, app } = makeTempCompany();
  const workDir = path.join(base, "repo-work");
  fs.mkdirSync(workDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: workDir });

  try {
    // 1) Passes on retry #1 in same session -> DONE + changedFiles receipt
    const passRes = await app.orchestrator.delegateTask({
      fromRole: "ops-lead",
      toRole: "doc-auditor",
      title: "Verify Auto Retry Pass",
      description: "Create ok.txt on retry __SIMULATE_VERIFY_FIX_FILE:ok.txt__",
      cwd: workDir,
      async: false,
      verifyCmd: "test -f ok.txt",
      softTimeoutSec: 0,
    });
    assert.match(passRes.text, /\[验收通过 \(重试后\) \| 变更文件: \?\? ok\.txt\]/);
    const passTask = app.db.getTask(passRes.taskId);
    assert.equal(passTask.status, TASK_STATUS.DONE);
    assert.equal(passTask.verify_cmd, "test -f ok.txt");
    const artifacts = JSON.parse(passTask.artifacts_json);
    assert.equal(artifacts.verifyPassed, true);
    assert.equal(artifacts.verifyRetries, 1);
    assert.match(artifacts.changedFiles, /\?\? ok\.txt/);
    const runs = app.db.listRunsByTask(passRes.taskId);
    assert.equal(runs.length, 2);
    assert.ok(runs[0].session_id && runs[0].prompt_preview.includes("[VERIFY_RETRY]"));
    const evTypes = app.db.listRoleEvents("doc-auditor", 30).map((e) => e.event_type);
    assert.ok(evTypes.includes("verify_retry"));
    assert.ok(evTypes.includes("verify_pass"));

    // 2) Fails both attempts in Barrier batch -> FAILED + verify_failed, never silent DONE
    const batch = await app.orchestrator.delegateBatch({
      fromRole: "ceo",
      title: "Verify Fail Batch",
      triggerMode: BARRIER_TRIGGER_MODE.ALL_SETTLED,
      tasks: [
        {
          toRole: "doc-auditor",
          title: "Always Fail Verify",
          description: "Will fail verify",
          cwd: workDir,
          verifyCmd: "echo verify-broken && exit 2",
          softTimeoutSec: 0,
        },
      ],
    });
    await waitFor(
      () =>
        app.db.getBarrier(batch.barrierId)?.status === "completed" &&
        app.orchestrator.getActiveWork().count === 0,
      { label: "verify-fail barrier settled" }
    );
    const failedTask = app.db.getTask(batch.tasks[0].taskId);
    assert.equal(failedTask.status, TASK_STATUS.FAILED);
    assert.match(failedTask.result_summary, /显式验收失败/);
    const failArtifacts = JSON.parse(failedTask.artifacts_json);
    assert.equal(failArtifacts.verifyPassed, false);
    assert.equal(failArtifacts.verifyRetries, 1);
    assert.equal(failArtifacts.exitCode, 2);

    // 3) Verify failure keeps the trailing 4000 chars (stack trace at tail), not the leading 800 chars
    const tailScript = path.join(workDir, "fail-long-tail.mjs");
    fs.writeFileSync(tailScript, 'console.log("HEAD_NOISE_" + "x".repeat(6000) + "\\nTAIL_STACK_TRACE_MARKER"); process.exit(3);\n');
    const longBatch = await app.orchestrator.delegateBatch({
      fromRole: "ceo",
      title: "Verify Long Tail Batch",
      triggerMode: BARRIER_TRIGGER_MODE.ALL_SETTLED,
      tasks: [
        {
          toRole: "doc-auditor",
          title: "Long Tail Verify",
          description: "Will fail verify with long output",
          cwd: workDir,
          verifyCmd: `node ${tailScript}`,
          softTimeoutSec: 0,
        },
      ],
    });
    await waitFor(
      () =>
        app.db.getBarrier(longBatch.barrierId)?.status === "completed" &&
        app.orchestrator.getActiveWork().count === 0,
      { label: "verify-long-tail barrier settled" }
    );
    const longFailedTask = app.db.getTask(longBatch.tasks[0].taskId);
    const verifyEvents = app.db.listRoleEvents("doc-auditor", 40).filter((e) => e.event_type === "verify_failed");
    assert.ok(verifyEvents.some((e) => /TAIL_STACK_TRACE_MARKER/.test(e.summary) && /已省略前 \d+ 字/.test(e.summary)));
    assert.ok(longFailedTask.result_summary.length <= 1200);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T7-7. generic Antigravity tool/thinking events never trigger repeat_loop and CEO runs never write ceo_inbox self-alerts", async () => {
  assert.equal(isGenericToolEvent({ type: "thinking", summary: "reasoning..." }, "reasoning..."), true);
  assert.equal(isGenericToolEvent({ type: "tool", summary: "Antigravity 工具: edit_file" }, "Antigravity 工具: edit_file"), true);
  assert.equal(isGenericToolEvent({ type: "tool", summary: "Antigravity 工具: run_command" }, "Antigravity 工具: run_command"), true);
  assert.equal(isGenericToolEvent({ type: "status", summary: "Antigravity 推理中..." }, "Antigravity 推理中..."), true);
  assert.equal(isGenericToolEvent({ type: "tool", summary: "bash: retry failed check" }, "bash: retry failed check"), false);
  assert.equal(isGenericToolEvent({ type: "tool", summary: "Antigravity 工具: run_command npm test" }, "Antigravity 工具: run_command npm test"), false);

  const { base, app } = makeTempCompany();
  const events = [];
  app.orchestrator.on("sse", (ev) => events.push(ev));

  try {
    // 1) 5+ generic Antigravity tool & thinking events on ops-lead must NOT trigger stuck_suspected or ceo_inbox
    const task = app.db.createTask({
      id: "t7-generic-antigravity",
      title: "Generic Tool Filtering",
      description: "Emit generic Antigravity placeholders",
      createdBy: "ceo",
      assignedTo: "ops-lead",
      depth: 1,
    });
    const out = await app.orchestrator.executeRoleRun({
      roleId: "ops-lead",
      prompt: "Normal antigravity tool calls __SIMULATE_GENERIC_TOOL_LOOP:6__",
      taskId: task.id,
      softTimeoutSec: 0,
      stuckSilenceMs: 0,
      notifyRole: "ceo",
    });
    assert.ok(out.text.includes("Ops Lead"));
    assert.equal(events.filter((e) => e.type === "stuck_suspected").length, 0);
    assert.equal(app.db.listCeoInbox({ limit: 20 }).length, 0);

    // 2) CEO self-run silence/soft_timeout emits run_events & SSE, NEVER pollutes ceo_inbox with CEO self-alerts
    const ceoTask = app.db.createTask({
      id: "t7-ceo-no-self-inbox",
      title: "CEO Silence Alert Check",
      description: "CEO silence must not write ceo_inbox",
      createdBy: "owner",
      assignedTo: "ceo",
      depth: 0,
    });
    await app.orchestrator.executeRoleRun({
      roleId: "ceo",
      prompt: "Long CEO run __SIMULATE_SLOW_MS:200__",
      taskId: ceoTask.id,
      softTimeoutSec: 0,
      stuckSilenceMs: 60,
      notifyRole: "owner",
    });
    assert.equal(events.filter((e) => e.type === "stuck_suspected" && e.data?.roleId === "ceo").length, 1);
    assert.equal(app.db.listRoleEvents("ceo", 20).filter((e) => e.event_type === "stuck_suspected").length, 1);
    assert.equal(app.db.listCeoInbox({ limit: 20 }).length, 0, "CEO self-run must NEVER write ceo_inbox self-alerts");
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T7-8. draining allows owner chat (/api/ceo/message), resolve, steer & abort; exit 42 waits until reply persists", async () => {
  const exitCodes = [];
  let exitAt = 0;
  const { base, app } = makeTempCompany({
    upgradeGateFn: () => ({ ok: true, stage: "ready_to_reload", previousCommit: "aaa", newCommit: "bbb", hadChanges: true }),
    onUpgradeExit: (code) => {
      exitCodes.push(code);
      exitAt = Date.now();
    },
    upgradeExitDelayMs: 40,
    isUnderWatchdog: () => true,
  });
  const client = testConsole(app);
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    // Verify friendly draining banner copy
    assert.equal(formatDrainingDetail({ activeCount: 2 }), "新版本就绪，当前 2 个任务结束后自动平滑切换（可正常对话）");
    assert.equal(formatDrainingDetail({ activeCount: 0 }), "新版本就绪，即将自动平滑切换...");

    // Start slow background task so upgrade enters draining
    const slowPromise = app.orchestrator.delegateTask({
      fromRole: "ceo",
      toRole: "ops-lead",
      title: "Slow Task Before Upgrade",
      description: "Slow __SIMULATE_SLOW_MS:260__",
      async: true,
    });
    await waitFor(
      () => app.orchestrator.getEmployeeState("ops-lead")?.status === "working",
      { label: "ops-lead busy before upgrade" }
    );
    await slowPromise;

    const upRes = await client.fetch(`${baseUrl}/api/system/upgrade`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestedBy: "owner" }),
    });
    assert.equal(upRes.status, 200);
    const upBody = await upRes.json();
    assert.equal(upBody.stage, "draining");
    assert.equal(upBody.draining, true);
    assert.ok(upBody.activeCount >= 1);

    // 1) Owner chat via /api/ceo/message succeeds during draining (even longer than ops-lead's remaining time)
    let chatDoneAt = 0;
    const chatPromise = client.fetch(`${baseUrl}/api/ceo/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "排空期老板直连 __SIMULATE_SLOW_MS:140__", wait: true }),
    }).then(async (r) => {
      const json = await r.json();
      chatDoneAt = Date.now();
      return { status: r.status, json };
    });

    // 2) Decision resolve passes during draining
    const dec = app.orchestrator.requestOwnerDecision({ title: "Drain Dec", context: "ctx" });
    const resolveRes = await client.fetch(`${baseUrl}/api/decisions/${dec.id}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ answer: "批准", status: "confirmed", notifyCeo: false, wait: true }),
    });
    assert.equal(resolveRes.status, 200);
    assert.equal((await resolveRes.json()).decision.status, "confirmed");

    // 3) Steer & Abort pass during draining (not 503)
    const steerRes = await client.fetch(`${baseUrl}/api/roles/ops-lead/steer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-agent-company-caller-role": "ceo" },
      body: JSON.stringify({ message: "排空期轻量纠偏" }),
    });
    assert.equal(steerRes.status, 200);

    const abortRes = await client.fetch(`${baseUrl}/api/roles/research-lead/abort`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-agent-company-caller-role": "ceo" },
      body: JSON.stringify({ reason: "test abort during drain" }),
    });
    assert.equal(abortRes.status, 200);

    // 4) Background delegation & role mutation remain blocked with 503 draining: true
    const rejDel = await client.fetch(`${baseUrl}/api/internal/delegate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fromRole: "ceo", toRole: "ops-lead", description: "blocked during drain" }),
    });
    assert.equal(rejDel.status, 503);
    assert.equal((await rejDel.json()).draining, true);

    const rejRole = await client.fetch(`${baseUrl}/api/roles`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "temp-blocked", name: "Temp", runtime: "mock", model: "mock-1" }),
    });
    assert.equal(rejRole.status, 503);
    assert.equal((await rejRole.json()).draining, true);

    // 5) Chat finishes cleanly and persists reply BEFORE exit(42) triggers
    const chatOut = await chatPromise;
    assert.equal(chatOut.status, 200);
    assert.ok(chatOut.json?.reply?.content);
    assert.equal(exitCodes.length, 0, "Must NOT exit before owner chat reply finishes & settles");

    await waitFor(() => exitCodes.length === 1, { timeoutMs: 3000, label: "exit 42 after slow task & owner chat" });
    assert.deepEqual(exitCodes, [42]);
    assert.ok(exitAt >= chatDoneAt, "Exit must happen strictly AFTER owner chat finished and reply persisted");
    assert.equal(app.orchestrator.getActiveWork().count, 0);

    const ceoMsgs = app.db.listMessages("ceo");
    assert.ok(ceoMsgs.some((m) => m.sender === "owner" && m.content.includes("排空期老板直连")));
    assert.ok(ceoMsgs.some((m) => m.sender === "ceo" && m.id === chatOut.json.reply.id));
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T7-9. startup compensation CEO wakeup is batched & idempotent; co report enforces CEO-only auth, broadcasts SSE & injects CEO-only prompt hint", async () => {
  const { base, app } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const sseEvents = [];
  app.orchestrator.on("sse", (ev) => sseEvents.push(ev));

  try {
    // 1) Startup compensation wakeup: 2 recent CEO tasks (done + failed) + 1 >3h old CEO task + 1 non-CEO routine task
    const tDone = app.db.createTask({
      id: "task-rec-done",
      objectiveId: "goal-rec-1",
      title: "Recent Done CEO Task",
      description: "Done task",
      createdBy: "ceo",
      assignedTo: "ops-lead",
      depth: 1,
    });
    app.db.updateTask(tDone.id, { status: TASK_STATUS.DONE, resultSummary: "done summary" });
    const ib1 = app.db.addCeoInboxItem({
      fromRole: "ops-lead",
      taskId: tDone.id,
      priority: "routine",
      title: "[异步派单已完成] Recent Done",
      summary: "交付完成证据",
    });

    const tFail = app.db.createTask({
      id: "task-rec-fail",
      objectiveId: "goal-rec-2",
      title: "Recent Failed CEO Task",
      description: "Failed task",
      createdBy: "ceo",
      assignedTo: "research-lead",
      depth: 1,
    });
    app.db.updateTask(tFail.id, { status: TASK_STATUS.FAILED, resultSummary: "failed reason" });
    const ib2 = app.db.addCeoInboxItem({
      fromRole: "research-lead",
      taskId: tFail.id,
      priority: "urgent",
      title: "[异步派单失败] Recent Fail",
      summary: "超时失败日志",
    });

    const tOld = app.db.createTask({
      id: "task-rec-old",
      title: "Old CEO Task",
      description: "Old",
      createdBy: "ceo",
      assignedTo: "ops-lead",
      depth: 1,
    });
    app.db.updateTask(tOld.id, { status: TASK_STATUS.DONE, resultSummary: "old done" });
    const ibOld = app.db.addCeoInboxItem({
      fromRole: "ops-lead",
      taskId: tOld.id,
      priority: "routine",
      title: "[异步派单已完成] Stale 3.5h",
      summary: "stale summary",
    });
    const oldIso = new Date(Date.now() - 3.5 * 3600 * 1000).toISOString();
    app.db.db.prepare("UPDATE ceo_inbox SET created_at = ? WHERE id = ?").run(oldIso, ibOld.id);

    const tNonCeo = app.db.createTask({
      id: "task-rec-nonceo",
      title: "Non-CEO Routine",
      description: "Not created by CEO",
      createdBy: "ops-lead",
      assignedTo: "doc-auditor",
      depth: 2,
    });
    app.db.updateTask(tNonCeo.id, { status: TASK_STATUS.DONE, resultSummary: "ok" });
    const ibNonCeo = app.db.addCeoInboxItem({
      fromRole: "doc-auditor",
      taskId: tNonCeo.id,
      priority: "routine",
      title: "日常文档巡检完成",
      summary: "routine non-ceo",
    });

    const runsBefore = app.db.listRunsByRole("ceo", 20).length;
    const rec1 = await app.orchestrator.recoverPendingCeoWakeups();
    assert.equal(rec1.recoveredCount, 2);
    assert.deepEqual(rec1.inboxIds, [ib1.id, ib2.id]);
    assert.ok(rec1.taskId);

    const ceoRuns = app.db.listRunsByRole("ceo", 20);
    assert.equal(ceoRuns.length, runsBefore + 1, "Must coalesce multiple inbox items into single CEO wakeup");
    assert.equal(ceoRuns[0].trigger_type, "startup_recovery_wakeup");
    assert.ok(ceoRuns[0].prompt_preview.includes("[STARTUP_COMPENSATION_WAKEUP]"));

    assert.equal(app.db.getCeoInboxItem(ib1.id).status, "processed");
    assert.equal(app.db.getCeoInboxItem(ib2.id).status, "processed");
    assert.equal(app.db.getCeoInboxItem(ibOld.id).status, "unread");
    assert.equal(app.db.getCeoInboxItem(ibNonCeo.id).status, "unread");

    // Idempotent second call
    const rec2 = await app.orchestrator.recoverPendingCeoWakeups();
    assert.deepEqual(rec2, { recoveredCount: 0, inboxIds: [], interruptedTaskIds: [] });
    assert.equal(app.db.listRunsByRole("ceo", 20).length, runsBefore + 1);

    // 2) Prompt builder injects co report hint ONLY for ceo
    const commonPromptArgs = {
      companyConfig: app.companyConfig,
      projects: [],
      objectives: [],
      pendingDecisions: [],
      memoryIndexText: "",
      directReports: [],
      paths: app.paths,
      cwd: base,
    };
    const ceoPrompt = buildRoleSystemPrompt({ ...commonPromptArgs, role: app.registry.get("ceo") });
    const leadPrompt = buildRoleSystemPrompt({ ...commonPromptArgs, role: app.registry.get("ops-lead") });
    const devPrompt = buildRoleSystemPrompt({ ...commonPromptArgs, role: app.registry.get("platform-dev") });
    assert.ok(ceoPrompt.includes("co report"));
    assert.ok(!leadPrompt.includes("co report"));
    assert.ok(!devPrompt.includes("co report"));

    // 3) POST /api/ceo/report enforces strict CEO-only auth (403 for owner/T2/T3)
    for (const headers of [
      { "Content-Type": "application/json" },
      { "Content-Type": "application/json", "X-Caller-Role": "owner" },
      { "Content-Type": "application/json", "X-Caller-Role": "platform-lead" },
      { "Content-Type": "application/json", "X-Caller-Role": "platform-dev" },
    ]) {
      const r = await fetch(`${baseUrl}/api/ceo/report`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "越权", content: "unauthorized" }),
      });
      assert.equal(r.status, 403);
    }

    const emptyRes = await fetch(`${baseUrl}/api/ceo/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ceo" },
      body: JSON.stringify({ content: "   " }),
    });
    assert.equal(emptyRes.status, 400);

    // Works even while draining=true
    app.orchestrator.beginDrain({ requestedBy: "owner", reason: "test_report_during_drain" });
    const okRes = await fetch(`${baseUrl}/api/ceo/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ceo" },
      body: JSON.stringify({
        title: "阶段交付正式汇报",
        content: "全部回归通过并完成核验。",
        objectiveId: "goal-rsi-autonomy-v6",
      }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.message.sender, "ceo");
    assert.equal(okJson.message.kind, "report");
    assert.equal(okJson.message.content, "**阶段交付正式汇报**\n\n全部回归通过并完成核验。");
    assert.equal("objective_id" in okJson.message, false);
    assert.ok(
      sseEvents.some((e) => e.type === "ceo_message" && e.data?.id === okJson.message.id && e.data?.kind === "report")
    );

    // 4) Real CLI `co report`: ceo succeeds (inline & --file BOM stripped), platform-lead rejected
    const cliPath = path.resolve(process.cwd(), "bin/co.mjs");
    const ceoOut = await execFileAsync(
      "node",
      [cliPath, "report", "CLI 正式正文", "--title", "CLI 交付", "--goal", "goal-rsi-autonomy-v6"],
      { env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ceo" } }
    );
    assert.match(ceoOut.stdout, /已向老板推送正式汇报/);

    const bomFile = path.join(base, "report-bom.md");
    fs.writeFileSync(bomFile, "\uFEFF文件正文第1行\n第2行", "utf8");
    const fileOut = await execFileAsync(
      "node",
      [cliPath, "report", "--file", bomFile, "--title", "BOM 文件汇报"],
      { env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ceo" } }
    );
    assert.match(fileOut.stdout, /已向老板推送正式汇报/);

    const allCeoMsgs = app.db.listMessages("ceo");
    const bomMsg = allCeoMsgs.find((m) => m.kind === "report" && m.content.includes("BOM 文件汇报"));
    assert.ok(bomMsg && !bomMsg.content.includes("\uFEFF") && bomMsg.content.includes("文件正文第1行"));

    await assert.rejects(
      execFileAsync("node", [cliPath, "report", "越权发送"], {
        env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "platform-lead" },
      }),
      /仅 CEO 可向老板推送正式汇报|HTTP 403/
    );
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("An unacknowledged startup recovery survives reopening SQLite and retries with an empty inbox", async t => {
  const { base, companyDir, app } = makeTempCompany();
  let current = app;
  t.after(() => { current.close(); fs.rmSync(base, { recursive: true, force: true }); });
  const { db, orchestrator } = app;
  const task = { description: "验收", createdBy: "ops-lead", assignedTo: "doc-auditor", objectiveId: "goal-a" };
  db.createTask({ ...task, id: "running-a", title: "运行中的验收" });
  db.updateTask("running-a", { status: "running" });
  db.createTask({ ...task, id: "queued-b", title: "待办核对" });
  db.createTask({ ...task, id: "finished-c", title: "历史验收" });
  db.updateTask("finished-c", { status: "done" });
  db.createTask({ ...task, id: "prior-wakeup", title: "[重启补偿唤醒] 上一次", createdBy: "system", assignedTo: "ceo" });

  assert.deepEqual(db.cleanupInterruptedRuns().map(row => row.id).sort(), ["prior-wakeup", "queued-b", "running-a"]);
  assert.deepEqual(db.cleanupInterruptedRuns(), []);
  assert.equal(db.getTask("running-a").status, "failed");
  assert.equal(db.getTask("running-a").result_summary, "因服务重启中断");
  assert.deepEqual(db.listCeoInbox(), []);
  orchestrator.setEmployeeState("ceo", { status: "tripped" });
  await assert.rejects(orchestrator.recoverPendingCeoWakeups(), /熔断/);
  const key = "pending_startup_interrupted_tasks";
  assert.deepEqual(JSON.parse(db.getSchedulerState(key)).map(task => task.id).sort(), ["queued-b", "running-a"]);
  app.close();
  current = createCompanyApp({ companyDir, startBackground: false, cleanupInterrupted: true });
  const spy = t.mock.method(current.orchestrator, "executeRoleRun");
  await current.scheduler.tick();
  assert.equal(current.db.getSchedulerState(key), null);
  const wake = () => current.orchestrator.recoverPendingCeoWakeups();
  assert.deepEqual((await Promise.all([wake(), wake()])).map(out => out.recoveredCount), [0, 0]);
  assert.equal(spy.mock.callCount(), 1);
  const [{ roleId, triggerType, prompt }] = spy.mock.calls[0].arguments;
  assert.deepEqual([roleId, triggerType], ["ceo", "startup_recovery_wakeup"]);
  assert.match(prompt, /\[STARTUP_COMPENSATION_WAKEUP\]/);
  assert.ok(prompt.includes('调用 `co report "<精炼大白话结论>" [--title "..."]` 向老板主动推送正式汇报（保留通用术语，讲清原因和影响，底层细节留原件链接，同步触发桌面通知）；'));
  assert.match(prompt, /running-a.*ops-lead -> doc-auditor.*运行中的验收.*因服务重启中断/);
  assert.match(prompt, /queued-b.*待办核对.*重启前尚未开始执行/);
  assert.doesNotMatch(prompt, /finished-c|prior-wakeup/);
});

test("Mixed startup recovery acknowledges only the delivered inbox and task snapshot after a successful retry", async t => {
  const { base, app } = makeTempCompany();
  t.after(() => { app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  const { db, orchestrator: orch } = app;
  const task = { id: "interrupted", title: "业务验收", description: "验收", createdBy: "ceo", assignedTo: "ops-lead" };
  db.createTask(task);
  db.cleanupInterruptedRuns();
  const item = db.addCeoInboxItem({ fromRole: "ops-lead", taskId: task.id, title: "未读收件", summary: "核对交付" });
  const cursor = "ceo_startup_recovery_max_inbox_id", pending = "pending_startup_interrupted_tasks";
  const execute = orch.executeRoleRun.bind(orch);
  const spy = t.mock.method(orch, "executeRoleRun", opts => execute(opts));
  spy.mock.mockImplementationOnce(opts => execute({ ...opts, prompt: opts.prompt + " __SIMULATE_ERROR__" }));
  const wake = () => orch.recoverPendingCeoWakeups();
  await assert.rejects(wake(), /Simulated worker failure/);
  const unacked = () => {
    assert.equal(db.getSchedulerState(cursor), null);
    assert.deepEqual(JSON.parse(db.getSchedulerState(pending)).map(task => task.id), ["interrupted"]);
    assert.equal(db.getCeoInboxItem(item.id).status, "unread");
  };
  unacked();

  const now = Date.now.bind(Date);
  t.mock.method(Date, "now", () => now() + 3 * 60 * 60_000);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  spy.mock.mockImplementationOnce(async opts => {
    const result = await execute(opts);
    started.resolve(opts.prompt);
    await release.promise;
    return result;
  });
  const tick = app.scheduler.tick();
  const prompt = await started.promise;
  assert.match(prompt, /task_id=interrupted/);
  assert.match(prompt, /未读收件/);
  const concurrent = wake();
  try {
    unacked();
    db.createTask({ ...task, id: "late" });
    db.cleanupInterruptedRuns();
  } finally { release.resolve(); }
  const [result] = await Promise.all([concurrent, tick]);
  assert.deepEqual(result.inboxIds, [item.id]);
  assert.deepEqual(result.interruptedTaskIds, ["interrupted"]);
  assert.equal(db.getCeoInboxItem(item.id).status, "processed");
  assert.equal(db.getSchedulerState(cursor), String(item.id));
  assert.deepEqual(db.listPendingStartupTasks().map(t => t.id), ["late"]);
  const [next] = await Promise.all([wake(), wake()]);
  assert.deepEqual(next.interruptedTaskIds, ["late"]);
  assert.deepEqual(next.inboxIds, []);
  assert.equal(db.getSchedulerState(pending), null);
  assert.deepEqual((await Promise.all([wake(), wake()])).map(out => out.recoveredCount), [0, 0]);
  assert.equal(spy.mock.callCount(), 3);
});
