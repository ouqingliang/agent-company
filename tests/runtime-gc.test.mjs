import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CompanyDatabase } from "../src/storage/database.mjs";
import { collectRuntime } from "../scripts/runtime-gc.mjs";
import { CircuitBreaker } from "../src/execution/circuit-breaker.mjs";

test("daily review catches up once through 21:59 and honors the default one-hour limit", () => {
  const role = { id: "lead" }, trigger = { id: "review", dailyTimes: ["16:00"] };
  const time = (day, h, m) => new Date(2026, 11, day, h, m).getTime();
  const cb = new CircuitBreaker();
  const check = (day, h, m) => cb.canFireTrigger(role, trigger, { now: time(day, h, m) });
  assert.equal(check(11, 17, 0), false);
  trigger.catchUpMinutes = 360;
  assert.equal(check(11, 21, 59), true);
  assert.equal(check(11, 21, 59), false);
  assert.equal(check(12, 22, 0), false);
  assert.equal(check(13, 16, 0), true);
});

test("dry run and apply respect terminal history, recent descendants, active task, topic, pending watch and summaries", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-gc-"));
  const file = path.join(root, "runtime/company.db");
  const store = new CompanyDatabase(file), db = store.db;
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const now = new Date("2026-12-11T08:00:00Z").getTime(), old = "2026-11-01T08:00:00.000Z";
  for (const id of ["ended", "busy"]) {
    store.createRun({ id, taskId: id, roleId: "dev", triggerType: "manual", runtime: "mock", model: "test" });
    if (id === "ended") store.finishRun(id, { status: "completed" });
    store.addRunEvent(id, "dev", "status", "event");
  }
  store.recordQuotaSwitch("ended", "dev", "额度切换", { taskId: "ended", reason: "quota",
    target: { runtime: "mock", model: "fallback" } });
  store.addRunEvent("ended", "dev", "tool_end", "old tool", { output: "x".repeat(256) });
  store.addRunEvent("ended", "dev", "tool_end", "owner direct tool", { ownerDirect: 1, output: "keep" });
  store.addRunEvent("ended", "dev", "tool_end", "recent tool", { output: "recent" });
  const ordinary = store.addCeoInboxItem({ fromRole: "dev", taskId: "ended", title: "业务回执", summary: "done" });
  const briefingIds = () => store.listUnreadBriefingItems().map(row => row.id);
  assert.deepEqual(briefingIds(), [ordinary.id]);
  db.prepare("UPDATE run_events SET created_at=?").run(old);
  db.prepare("UPDATE run_events SET created_at=? WHERE summary IN ('old tool','owner direct tool')").run("2026-12-08T08:00:00.000Z");
  db.prepare("UPDATE run_events SET created_at=? WHERE summary='recent tool'").run("2026-12-10T12:00:00.000Z");
  for (let i = 0; i < 4; i++) store.addTriggerLog("dev", "trig", "skipped_0token", "quiet", 100);
  assert.equal(store.listTriggerLogs().length, 2);
  assert.equal(store.listTriggerLogs()[0].tokens_saved_estimate, 300);
  store.addTriggerLog("dev", "trig", "triggered", "changed");
  store.addTriggerLog("dev", "trig", "skipped_0token", "quiet");
  assert.equal(store.listTriggerLogs().length, 4);
  db.prepare("UPDATE trigger_logs SET created_at=? WHERE outcome='skipped_0token'").run(old);
  db.prepare("UPDATE trigger_logs SET created_at=? WHERE outcome='triggered'").run("2026-11-15T00:00:00Z");

  const project = name => path.join(root, "workspaces/dev", name);
  const blob = name => path.join(project(name), "evidence/registry/blobs", "a".repeat(64));
  for (const name of ["archive", "current", "watch", "topic", "recent"]) {
    fs.mkdirSync(path.dirname(blob(name)), { recursive: true });
    fs.closeSync(fs.openSync(blob(name), "w")); fs.truncateSync(blob(name), 16 * 1024 ** 2);
    if (name === "archive") {
      const second = path.join(path.dirname(blob(name)), "b".repeat(64));
      fs.closeSync(fs.openSync(second, "w"));
      fs.truncateSync(second, 16 * 1024 ** 2);
      fs.utimesSync(second, new Date(old), new Date(old));
    }
    const summary = path.join(project(name), "summary.json");
    fs.writeFileSync(summary, "{}");
    for (let p = blob(name); p !== path.dirname(project(name)); p = path.dirname(p)) fs.utimesSync(p, new Date(old), new Date(old));
    fs.utimesSync(summary, new Date(old), new Date(name === "recent" ? now : old));
    store.createTask({ id: name, title: name, description: project(name), createdBy: "lead", assignedTo: "dev" });
    db.prepare("UPDATE tasks SET cwd=? WHERE id=?").run(project(name), name);
    store.updateTask(name, { status: name === "current" ? "running" : "done" });
  }
  db.prepare("INSERT INTO role_sessions(id,role_id,title,cwd,created_at,updated_at) VALUES('session','dev','topic',?,?,?)")
    .run(project("topic"), old, old);
  const job = db.prepare(`INSERT INTO scheduler_jobs(id,title,from_role,to_role,description,watch_file,run_at,status,created_at,updated_at)
    VALUES(?, 'job','lead','dev','x',?,?,?,?,?)`);
  for (const status of ["pending", "fired", "cancelled", "failed"]) job.run(status, blob("watch"), old, status, old, old);
  const run = apply => collectRuntime({ apply, companyDir: root, dbPath: file, now });
  const preview = run(false);
  assert.deepEqual(preview.history, { run_events: 1, trigger_logs: 3, scheduler_jobs: 2, tool_payloads_trimmed: 1 });
  assert.equal(preview.archived.length, 2);
  assert.ok(fs.existsSync(blob("archive")));
  let projectScans = 0;
  const readdir = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (dir, ...args) => {
    if (dir === project("archive") && ++projectScans === 2) {
      store.updateTask("archive", { resultSummary: "updated during recency scan" });
    }
    return readdir(dir, ...args);
  });
  // The host connection must be able to claim the workspace while the collector is moving a file.
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    store.updateTask("archive", { status: "running" });
    return rename(from, to);
  });
  const result = run(true);
  assert.equal(store.getTask("archive").result_summary, "updated during recency scan");
  assert.deepEqual(result.archived, preview.archived.slice(0, 1));
  assert.ok(fs.existsSync(path.join(root, preview.archived[1].source)));
  assert.ok(result.protected.some(p => p.path === "workspaces/dev/archive" && p.reason === "became active"));
  assert.ok(fs.existsSync(path.join(root, result.archived[0].target)));
  assert.ok(!fs.existsSync(path.join(root, result.archived[0].source)));
  for (const name of ["current", "watch", "topic", "recent"]) assert.ok(fs.existsSync(blob(name)));
  assert.ok(fs.existsSync(path.join(project("archive"), "summary.json")));
  assert.ok(db.prepare("SELECT 1 FROM run_events WHERE run_id='busy' AND event_type='status'").get());
  assert.ok(store.getTaskQuotaSwitch("ended"));
  assert.equal(db.prepare("SELECT payload_json FROM run_events WHERE summary='old tool'").get().payload_json, "{}");
  assert.equal(JSON.parse(db.prepare("SELECT payload_json FROM run_events WHERE summary='owner direct tool'").get().payload_json).ownerDirect, 1);
  assert.equal(JSON.parse(db.prepare("SELECT payload_json FROM run_events WHERE summary='recent tool'").get().payload_json).output, "recent");
  assert.deepEqual(briefingIds(), [ordinary.id]);
  assert.deepEqual(run(false).history, { run_events: 0, trigger_logs: 0, scheduler_jobs: 0, tool_payloads_trimmed: 0 });
});

test("weekly maintenance runs the native collector once in the idle window and writes a reusable receipt", async t => {
  const { createCompanyApp } = await import("../src/server.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "weekly-runtime-gc-"));
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(dir, "workspaces"), { recursive: true });
  const receipt = path.join(dir, "runtime/runtime-gc-last.json");
  const now = new Date();
  now.setHours(12);
  app.scheduler.checkWeeklyMaintenance(now);
  assert.ok(!app.scheduler.gcRunning);
  now.setHours(3);
  app.scheduler.checkWeeklyMaintenance(now);
  assert.equal(app.scheduler.gcRunning, true);
  for (let n = 0; app.scheduler.gcRunning && n < 300; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(JSON.parse(fs.readFileSync(receipt, "utf8")).apply, true);
  now.setDate(now.getDate() + 1);
  app.scheduler.checkWeeklyMaintenance(now);
  assert.equal(app.scheduler.gcRunning, false);
});

test("idle GC triggers at 240 MiB with a fresh receipt, skips below threshold, and deduplicates same-day restarts", async t => {
  const { createCompanyApp } = await import("../src/server.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "size-runtime-gc-"));
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(dir, "workspaces"), { recursive: true });
  const receipt = path.join(dir, "runtime/runtime-gc-last.json");
  const dbPath = path.join(dir, "runtime/company.db");
  const now = new Date();
  now.setHours(3, 0, 0, 0);
  const yesterday = new Date(now.getTime() - 86400000);
  fs.writeFileSync(receipt, JSON.stringify({ apply: true }));
  fs.utimesSync(receipt, yesterday, yesterday);

  const realStatSync = fs.statSync;
  let fakeDbBytes = 240 * 1024 * 1024 - 1;
  let statCalls = 0;
  t.mock.method(fs, "statSync", (p, opts) => {
    statCalls++;
    const st = realStatSync.call(fs, p, opts);
    if (p === dbPath && st) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: fakeDbBytes });
    return st;
  });

  app.scheduler.checkWeeklyMaintenance(now);
  assert.ok(!app.scheduler.gcRunning);

  fakeDbBytes = 240 * 1024 * 1024;
  app.scheduler.checkWeeklyMaintenance(now);
  assert.equal(app.scheduler.gcRunning, true);
  for (let n = 0; app.scheduler.gcRunning && n < 300; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(JSON.parse(fs.readFileSync(receipt, "utf8")).apply, true);

  const callsBeforeDedup = statCalls;
  app.scheduler.checkWeeklyMaintenance(now);
  assert.equal(app.scheduler.gcRunning, false);
  assert.equal(statCalls, callsBeforeDedup);

  app.scheduler.gcAttemptDay = null;
  app.scheduler.checkWeeklyMaintenance(now);
  assert.equal(app.scheduler.gcRunning, false);
});
