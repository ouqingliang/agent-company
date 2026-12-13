import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createCompanyApp } from "../src/server.mjs";
import {
  computeNextDailyRunAt,
  parseDurationSec,
  parseScheduleSpec,
} from "../src/autonomy/scheduler.mjs";
import { EMPLOYEE_STATUS } from "../src/domain/types.mjs";
import { renderSchedules } from "../ui/js/views/system-hub.js";

delete process.env.AGENT_COMPANY_AUTH_TOKEN;
delete process.env.AGENT_COMPANY_ROLE;
delete process.env.AGENT_COMPANY_DEPTH;
delete process.env.AGENT_COMPANY_TASK_ID;
delete process.env.AGENT_COMPANY_OBJECTIVE_ID;
delete process.env.AGENT_COMPANY_CALLER_ROLE;

const execFileAsync = promisify(execFile);

function makeTempCompany(opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t5-sched-"));
  const companyDir = path.join(base, "agent-hq");
  fs.mkdirSync(companyDir, { recursive: true });
  fs.writeFileSync(
    path.join(companyDir, "company.json"),
    JSON.stringify({
      name: "T5 Schedule HQ",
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
    sop: "Filter & confirm",
  });
  app.registry.saveRole({
    id: "ops-lead",
    name: "Ops Lead",
    title: "Operations Lead",
    tier: 2,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
    charter: "Own ops",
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
    charter: "Own research",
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
    sop: "Report to ops-lead",
  });
  return { base, companyDir, app };
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 20, label = "condition" } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("T5-1. parseDurationSec, computeNextDailyRunAt, and parseScheduleSpec parse valid formats and reject invalid ones", () => {
  assert.equal(parseDurationSec("45"), 45);
  assert.equal(parseDurationSec("30s"), 30);
  assert.equal(parseDurationSec("10m"), 600);
  assert.equal(parseDurationSec("2h"), 7200);
  assert.equal(parseDurationSec("1d"), 86400);
  assert.throws(() => parseDurationSec(""), /缺少|非法/);
  assert.throws(() => parseDurationSec("0s"), /正整数/);
  assert.throws(() => parseDurationSec("-5m"), /非法/);
  assert.throws(() => parseDurationSec("10w"), /非法/);

  const baseNow = new Date(2026, 10, 24, 10, 30, 0, 0);

  // HH:MM strictly later than baseNow -> today vs tomorrow
  const laterToday = new Date(computeNextDailyRunAt("23:15", baseNow));
  assert.equal(laterToday.getDate(), 24);
  assert.equal(laterToday.getHours(), 23);
  assert.equal(laterToday.getMinutes(), 15);

  const earlierTimeNextDay = new Date(computeNextDailyRunAt("00:12", baseNow));
  assert.equal(earlierTimeNextDay.getDate(), 25);
  assert.equal(earlierTimeNextDay.getHours(), 0);
  assert.equal(earlierTimeNextDay.getMinutes(), 12);

  assert.throws(() => computeNextDailyRunAt("24:00", baseNow), /非法每日时间/);
  assert.throws(() => computeNextDailyRunAt("12:60", baseNow), /非法每日时间/);

  // parseScheduleSpec modes
  const specIso = parseScheduleSpec({ at: "2026-11-25T08:00:00.000Z" }, baseNow);
  assert.equal(specIso.scheduleType, "once");
  assert.equal(specIso.runAt, "2026-11-25T08:00:00.000Z");

  const specLocal = parseScheduleSpec({ at: "2026-11-26 14:45" }, baseNow);
  const dtLocal = new Date(specLocal.runAt);
  assert.equal(specLocal.scheduleType, "once");
  assert.equal(dtLocal.getFullYear(), 2026);
  assert.equal(dtLocal.getMonth(), 10);
  assert.equal(dtLocal.getDate(), 26);
  assert.equal(dtLocal.getHours(), 14);
  assert.equal(dtLocal.getMinutes(), 45);

  const specHHMM = parseScheduleSpec({ at: "00:12" }, baseNow);
  assert.equal(specHHMM.scheduleType, "once");
  assert.equal(new Date(specHHMM.runAt).getDate(), 25);

  const specIn = parseScheduleSpec({ in: "10m" }, baseNow);
  assert.equal(specIn.scheduleType, "once");
  assert.equal(Date.parse(specIn.runAt) - baseNow.getTime(), 600_000);

  const specEvery = parseScheduleSpec({ every: "30m" }, baseNow);
  assert.equal(specEvery.scheduleType, "interval");
  assert.equal(specEvery.intervalSec, 1800);
  assert.equal(Date.parse(specEvery.runAt) - baseNow.getTime(), 1800_000);

  const specEveryMinFloor = parseScheduleSpec({ every: "5s", at: "2026-11-25T01:00:00.000Z" }, baseNow);
  assert.equal(specEveryMinFloor.scheduleType, "interval");
  assert.equal(specEveryMinFloor.intervalSec, 30);
  assert.equal(specEveryMinFloor.runAt, "2026-11-25T01:00:00.000Z");

  const specDaily = parseScheduleSpec({ daily: "00:12" }, baseNow);
  assert.equal(specDaily.scheduleType, "daily");
  assert.equal(specDaily.dailyTime, "00:12");
  assert.equal(new Date(specDaily.runAt).getDate(), 25);

  // Error cases
  assert.throws(() => parseScheduleSpec({}, baseNow), /缺少定时触发参数/);
  assert.throws(() => parseScheduleSpec({ in: "10m", every: "30m" }, baseNow), /冲突/);
  assert.throws(() => parseScheduleSpec({ daily: "09:00", at: "10:00" }, baseNow), /冲突/);
  assert.throws(() => parseScheduleSpec({ at: "2026-02-30 10:00" }, baseNow), /非法日期/);
});

test("T5-2. One-shot scheduled job persists across restart (cleanupInterrupted:true), fires once, and never double-fires", async () => {
  const { base, companyDir, app } = makeTempCompany();
  const futureRunAt = new Date(Date.now() + 60_000).toISOString();
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  app.orchestrator.beginDrain();
  const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/schedules`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
    body: JSON.stringify({ toRole: "doc-auditor", description: "验证跨重启留存并仅触发一次", at: futureRunAt }),
  });
  assert.equal(response.status, 200);
  const { job } = await response.json();
  // Also create a zombie running task to prove cleanupInterruptedRuns cleans tasks without touching pending scheduler_jobs
  app.db.createTask({
    id: "zombie-running-task",
    title: "Zombie",
    description: "Z",
    createdBy: "ceo",
    assignedTo: "ops-lead",
  });
  app.db.updateTask("zombie-running-task", { status: "running" });
  app.db.db.exec("ALTER TABLE scheduler_jobs DROP COLUMN silent"); // Existing pre-migration database.
  app.close();

  const app2 = createCompanyApp({ companyDir, startBackground: false, cleanupInterrupted: true });
  const events = [];
  app2.orchestrator.on("sse", (ev) => events.push(ev));

  try {
    assert.equal(app2.db.getTask("zombie-running-task")?.status, "failed");
    const survived = app2.db.getScheduledJob(job.id);
    assert.equal(survived.silent, 0);
    assert.equal(survived?.status, "pending");
    assert.equal(survived?.run_at, futureRunAt);

    // Before due -> does not fire
    const early = await app2.scheduler.checkScheduledJobs({ now: new Date(Date.parse(futureRunAt) - 10_000) });
    assert.equal(early.length, 0);

    // Due -> fires cleanly
    const dueNow = new Date(Date.parse(futureRunAt) + 1_000);
    const fired = await app2.scheduler.checkScheduledJobs({ now: dueNow });
    assert.equal(fired.length, 1);
    assert.equal(fired[0].outcome, "triggered");
    assert.ok(fired[0].taskId);

    await waitFor(
      () => app2.db.getTask(fired[0].taskId)?.status === "done" && app2.orchestrator.getActiveWork().count === 0,
      { label: "scheduled child task done" }
    );

    const after = app2.db.getScheduledJob(job.id);
    assert.equal(after.status, "fired");
    assert.equal(after.fire_count, 1);
    assert.equal(after.last_task_id, fired[0].taskId);
    assert.ok(after.last_fired_at);
    assert.ok(app2.db.listTriggerLogs(10).some((l) => l.trigger_id === `schedule:${job.id}` && l.outcome === "triggered"));
    assert.ok(events.some((e) => e.type === "schedule_updated" && e.data?.id === job.id && e.data?.status === "fired"));

    // Second check never double-fires
    const second = await app2.scheduler.checkScheduledJobs({ now: new Date(dueNow.getTime() + 60_000) });
    assert.equal(second.length, 0);
  } finally {
    app2.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T5-3. Interval and daily recurring jobs fire when due, advance run_at, and remain pending", async () => {
  const { base, app } = makeTempCompany();
  const baseMs = new Date(2026, 10, 24, 9, 0, 0, 0).getTime();

  try {
    const intJob = app.db.createScheduledJob({
      title: "周期巡检",
      fromRole: "ceo",
      toRole: "ops-lead",
      description: "每 30m 汇总进展",
      scheduleType: "interval",
      intervalSec: 1800,
      runAt: new Date(baseMs).toISOString(),
    });
    const dailyRunAt = new Date(2026, 10, 24, 8, 30, 0, 0).toISOString();
    const dailyJob = app.db.createScheduledJob({
      title: "每日固定巡检",
      fromRole: "ops-lead",
      toRole: "doc-auditor",
      description: "每日 08:30 核查文档",
      scheduleType: "daily",
      dailyTime: "08:30",
      runAt: dailyRunAt,
    });

    const fireNow = new Date(baseMs);
    const res = await app.scheduler.checkScheduledJobs({ now: fireNow });
    assert.equal(res.length, 2);

    await waitFor(() => app.orchestrator.getActiveWork().count === 0, { label: "recurring jobs settled" });

    const nextInt = app.db.getScheduledJob(intJob.id);
    assert.equal(nextInt.status, "pending");
    assert.equal(nextInt.fire_count, 1);
    assert.equal(Date.parse(nextInt.run_at), baseMs + 1800_000);

    const nextDaily = app.db.getScheduledJob(dailyJob.id);
    assert.equal(nextDaily.status, "pending");
    assert.equal(nextDaily.fire_count, 1);
    const expectedDaily = new Date(nextDaily.run_at);
    assert.equal(expectedDaily.getDate(), 25);
    assert.equal(expectedDaily.getHours(), 8);
    assert.equal(expectedDaily.getMinutes(), 30);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T5-4. Unavailable target fails with job status='failed', urgent ceo_inbox item, and CEO wake", async () => {
  const { base, app } = makeTempCompany();
  const events = [];
  app.orchestrator.on("sse", (ev) => events.push(ev));

  try {
    // Pause target role so assertCanRun throws on scheduled trigger
    app.orchestrator.setEmployeeState("doc-auditor", {
      status: EMPLOYEE_STATUS.PAUSED,
      currentActivity: "人工暂停",
    });

    const onceJob = app.db.createScheduledJob({
      title: "暂停下属必报告警",
      fromRole: "ops-lead",
      toRole: "doc-auditor",
      description: "应触发失败告警",
      scheduleType: "once",
      runAt: new Date(Date.now() - 1000).toISOString(),
    });

    const res = await app.scheduler.checkScheduledJobs({ now: new Date() });
    assert.equal(res.length, 1);
    assert.equal(res[0].outcome, "failed");
    assert.ok(res[0].promise);
    await res[0].promise;
    await waitFor(() => app.orchestrator.getActiveWork().count === 0, { label: "CEO urgent triage settled" });

    const failedJob = app.db.getScheduledJob(onceJob.id);
    assert.equal(failedJob.status, "failed");
    assert.equal(failedJob.fire_count, 1);
    assert.match(failedJob.last_error, /暂停/);

    const inbox = app.db.listCeoInbox({ limit: 20 });
    const alert = inbox.find((i) => i.title === `⏰ 定时派单失败: ${onceJob.title}`);
    assert.ok(alert);
    assert.equal(alert.priority, "urgent");
    assert.equal(alert.from_role, "ops-lead");
    assert.match(alert.summary, new RegExp(onceJob.id));
    assert.ok(app.db.listTriggerLogs(10).some((l) => l.trigger_id === `schedule:${onceJob.id}` && l.outcome === "failed"));
    assert.ok(events.some((e) => e.type === "ceo_inbox_updated" && e.data?.id === alert.id));
    assert.ok(events.some((e) => e.type === "schedule_updated" && e.data?.id === onceJob.id && e.data?.status === "failed"));
    // CEO triage ran and reported back
    assert.ok(app.db.listMessages("ceo", 10).length >= 1);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T5-5. /api/schedules CRUD, 403 permission guards, draining persistence, and co schedule CLI e2e", async () => {
  const { base, app } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const cliPath = path.join(app.paths.codeDir, "bin", "co.mjs");

  try {
    // 1) 403 on cross-department POST /api/schedules
    const forbiddenCreate = await fetch(`${baseUrl}/api/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
      body: JSON.stringify({ toRole: "research-lead", description: "越权定时", in: "10m" }),
    });
    assert.equal(forbiddenCreate.status, 403);

    // 2) Create via co schedule add with long >200-char description
    const longDesc = "LONG-SCHED-" + "x".repeat(300);
    const addOut = await execFileAsync("node", [cliPath, "schedule", "add", "doc-auditor", longDesc, "--in", "15m", "--title", "CLI 定时任务"], {
      env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ops-lead" },
    });
    assert.match(addOut.stdout, /已创建定时派单 sched-/);
    const jobId = addOut.stdout.match(/(sched-[a-z0-9-]+)/i)[1];

    // 3) GET /api/schedules returns slimmed description (<=160) & hasDetail:true; GET /:id returns full
    const listJson = await (await fetch(`${baseUrl}/api/schedules?limit=10&offset=0`)).json();
    assert.equal(listJson.jobs.length, 1);
    assert.ok(listJson.jobs[0].description.length <= 160);
    assert.equal(listJson.jobs[0].hasDetail, true);

    const detailJson = await (await fetch(`${baseUrl}/api/schedules/${jobId}`)).json();
    assert.equal(detailJson.job.description, longDesc);
    assert.equal((await fetch(`${baseUrl}/api/schedules/non-existent`)).status, 404);

    // 4) co schedule list & get
    const cliList = await execFileAsync("node", [cliPath, "schedule", "list", "--status", "pending"], {
      env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ops-lead" },
    });
    assert.match(cliList.stdout, new RegExp(jobId));

    const cliGet = await execFileAsync("node", [cliPath, "schedule", "get", jobId], {
      env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ops-lead" },
    });
    assert.match(cliGet.stdout, /LONG-SCHED-/);

    // 5) 403 when unrelated role tries to cancel
    const forbiddenCancel = await fetch(`${baseUrl}/api/schedules/${jobId}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "research-lead" },
      body: JSON.stringify({}),
    });
    assert.equal(forbiddenCancel.status, 403);

    // 6) Creator cancels cleanly via co schedule cancel
    const cliCancel = await execFileAsync("node", [cliPath, "schedule", "cancel", jobId], {
      env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ops-lead" },
    });
    assert.match(cliCancel.stdout, /\[cancelled\]/);
    assert.equal(app.db.getScheduledJob(jobId)?.status, "cancelled");

    const list = async (...flags) => (await execFileAsync(process.execPath, [cliPath, "schedule", "list", ...flags], {
      env: { ...process.env, AGENT_COMPANY_URL: baseUrl },
    })).stdout;
    const active = await list();
    assert.match(active, /\[PERIODIC\] daily-briefing.*next=.*last=/);
    assert.doesNotMatch(active, /\[(?:FIRED|CANCELLED|FAILED)\]/);
    for (const flags of [["--all"], ["--status", "cancelled"]]) assert.ok((await list(...flags)).includes(`[CANCELLED] ${jobId}`));

    // 7) Draining accepts durable reminders and defers execution even when the job is due.
    app.orchestrator.beginDrain({ requestedBy: "owner", reason: "test_drain" });
    const drainPost = await fetch(`${baseUrl}/api/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ceo" },
      body: JSON.stringify({ toRole: "ops-lead", description: "draining test", in: "10m" }),
    });
    assert.equal(drainPost.status, 200);
    const { job } = await drainPost.json();
    assert.equal(app.db.getScheduledJob(job.id).status, "pending");
    assert.deepEqual(await app.scheduler.checkScheduledJobs({ now: job.run_at }), []);
    assert.equal(app.db.getScheduledJob(job.id).fire_count, 0);
    const drainCancel = await fetch(`${baseUrl}/api/schedules/${job.id}/cancel`, {
      method: "POST",
      headers: { "X-Caller-Role": "ceo" },
    });
    assert.equal(drainCancel.status, 503);
    assert.equal(app.db.getScheduledJob(job.id).status, "pending");
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("pending schedule view shows computed read-only periods and cancels only the selected real job", async t => {
  const { base, app } = makeTempCompany();
  t.after(() => { app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  app.registry.saveRole({ ...app.registry.get("ops-lead"), circuitBreaker: { cooldownSec: 90 },
    triggers: [{ id: "fast", name: "短间隔巡检", intervalSec: 8 }, { id: "fresh", name: "首次巡检" },
      { id: "paused-trigger", enabled: false }] });
  app.registry.saveRole({ ...app.registry.get("research-lead"), enabled: false, triggers: [{ id: "paused-role" }] });
  const last = Date.now() - 5000;
  app.db.setSchedulerState("trigger_last_fired:ops-lead:fast", String(last));
  app.db.setSchedulerState("daily_briefing_date", "2026-12-05");
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + app.server.address().port;
  const created = await fetch(origin + "/api/schedules", { method:"POST", headers:{ "Content-Type":"application/json" },
    body:JSON.stringify({ toRole:"ops-lead", description:"测试待触发", daily:"22:40" }) });
  assert.equal(created.status, 200);
  const { job } = await created.json();
  const start = Date.now();
  const page = await (await fetch(origin + "/api/schedules?status=pending&limit=1&offset=0")).json();
  assert.deepEqual([page.jobs[0].id, page.hasMore, page.limit, page.offset], [job.id, false, 1, 0]);
  assert.deepEqual(page.periodic.map(p => p.id), ["fast", "fresh", "daily-briefing"]);
  const [fast, fresh, briefing] = page.periodic;
  assert.deepEqual(fast, { id:"fast", roleId:"ops-lead", name:"短间隔巡检", intervalSec:90,
    lastFiredAt:new Date(last).toISOString(), nextRunAt:new Date(last + 90_000).toISOString(), kind:"trigger" });
  assert.equal(fresh.intervalSec, 300);
  assert.equal(fresh.lastFiredAt, null);
  assert.ok(Date.parse(fresh.nextRunAt) >= start && Date.parse(fresh.nextRunAt) <= Date.now());
  assert.deepEqual(briefing, { id:"daily-briefing", roleId:"ceo", name:"每日进展简报", dailyTime:"18:00",
    lastFiredAt:"2026-12-05", nextRunAt:computeNextDailyRunAt("18:00", new Date(start)), kind:"daily_briefing" });
  assert.equal(app.db.getSchedulerState("trigger_last_fired:ops-lead:fast"), String(last));
  assert.equal(app.db.getSchedulerState("trigger_last_fired:ops-lead:fresh"), null);
  assert.equal(app.db.listRecentRuns().length, 0);

  const originalFetch = globalThis.fetch;
  const cancel = { dataset: { scheduleCancel: job.id } };
  const calls = [];
  const box = { querySelectorAll: () => box.innerHTML.includes("data-schedule-cancel") ? [cancel] : [] };
  const controller = new AbortController();
  globalThis.fetch = (url, opts) => { calls.push([url, opts.method || "GET"]); return originalFetch(origin + url, opts); };
  try {
    await renderSchedules(box, controller.signal);
    assert.match(box.innerHTML, /待触发定时（1）/);
    assert.match(box.innerHTML, /内置周期（3）/);
    assert.match(box.innerHTML, /每日 22:40/);
    assert.match(box.innerHTML, /只读 · 下次计划/);
    assert.equal((box.innerHTML.match(/data-schedule-cancel=/g) || []).length, 1);
    await cancel.onclick();
    assert.deepEqual(calls, [["/api/schedules?status=pending&limit=30", "GET"], [`/api/schedules/${job.id}/cancel`, "POST"]]);
    assert.equal(app.db.getScheduledJob(job.id).status, "cancelled");
    assert.match(box.innerHTML, /待触发定时（0）/);
    assert.match(box.innerHTML, /内置周期（3）/);
  } finally {
    controller.abort();
    globalThis.fetch = originalFetch;
  }
});

test("T5-6. self-scheduled CEO job (fromRole===toRole==='ceo') runs once without callback echo or redundant ceo_inbox", async () => {
  const { base, app } = makeTempCompany();
  try {
    const job = app.db.createScheduledJob({
      title: "CEO 自巡检定时",
      fromRole: "ceo",
      toRole: "ceo",
      description: "CEO 定时自复盘，不触发二次自回调也不写多余收件箱",
      scheduleType: "once",
      runAt: new Date(Date.now() - 1000).toISOString(),
    });

    const fired = await app.scheduler.checkScheduledJobs({ now: new Date() });
    assert.equal(fired.length, 1);
    assert.equal(fired[0].outcome, "triggered");

    await waitFor(
      () => app.db.getTask(fired[0].taskId)?.status === "done" && app.orchestrator.getActiveWork().count === 0,
      { label: "self-scheduled CEO task settled" }
    );

    const ceoRuns = app.db.listRunsByRole("ceo", 20);
    assert.equal(ceoRuns.filter((r) => r.trigger_type === "delegation").length, 1);
    assert.equal(ceoRuns.filter((r) => r.trigger_type === "async_delegate_callback").length, 0);
    assert.equal(app.db.listCeoInbox({ limit: 20 }).length, 0);
    assert.equal(app.db.getScheduledJob(job.id)?.status, "fired");
    assert.equal(app.db.getScheduledJob(job.id)?.fire_count, 1);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T5-7. CLI self-schedules persist silence, enforce T2 limits and dispatch with scheduler-only permission", async t => {
  const { base, app } = makeTempCompany();
  t.after(() => { app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${app.server.address().port}`;
  const add = async (role, ...flags) => {
    const { stdout } = await execFileAsync(process.execPath, [path.join(app.paths.codeDir, "bin/co.mjs"), "schedule", "add", role, "回检", ...flags], {
      env: { ...process.env, AGENT_COMPANY_URL: url, AGENT_COMPANY_CALLER_ROLE: role },
    });
    return app.db.getScheduledJob(stdout.match(/sched-[a-z0-9-]+/)[0]);
  };
  const post = (caller, body, route = "schedules") => fetch(url + "/api/" + route, {
    method: "POST", headers: { "content-type": "application/json", "x-caller-role": caller },
    body: JSON.stringify({ fromRole: caller, toRole: caller, description: "回检", ...body }),
  });
  assert.equal((await add("ceo", "--in", "2h")).silent, 1);
  assert.equal((await add("ceo", "--in", "2h", "--no-silent")).silent, 0);
  assert.equal((await post("ops-lead", { every: "59s" })).status, 400);
  for (const every of ["4m", "60s"]) {
    assert.equal((await post("ceo", { every, at: new Date(Date.now() + 3600000).toISOString() })).status, 200);
  }
  assert.equal((await post("doc-auditor", { in: "10m" })).status, 403);
  assert.equal((await post("ops-lead", { allowSelf: true }, "internal/delegate")).status, 403);
  const once = await add("ops-lead", "--in", "1m", "--silent");
  assert.equal(once.silent, 1);
  const responses = await Promise.all(Array.from({ length: 3 }, () => post("ops-lead", { every: "60s", at: new Date(Date.now() + 3600000).toISOString() })));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 200, 400]);
  const [fired] = await app.scheduler.checkScheduledJobs({ now: once.run_at });
  await app.orchestrator.waitForDrain();
  const task = app.db.getTask(fired.taskId);
  assert.deepEqual([fired.jobId, task.assigned_to, task.status], [once.id, "ops-lead", "done"]);
  assert.match(task.description, /回检[\s\S]*\[内部静默巡检\].*内部闭环.*P0.*阶段性闭环.*向直属上级汇报/);
  assert.doesNotMatch(task.description, /拍板|co decide|co report/);
  assert.equal((await post("ops-lead", { in: "1m" })).status, 200);
});

test("daily triggers use local windows and persist deduplication", async t => {
  const { base, app } = makeTempCompany();
  t.after(async () => { await app.orchestrator.waitForDrain(); app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  const { db, scheduler, orchestrator: orch } = app;
  const times = ["12:00", "16:00"];
  const at = (hours, minutes = 0, date = 7) => new Date(2026, 11, date, hours, minutes).getTime();
  const trig = { id: "test-daily-digest", dailyTimes: times, precheck: "always_wake" };
  const role = app.registry.get("ops-lead");
  app.registry.saveRole({ ...role, triggers: [trig] });
  const evalAt = async (now, count) => {
    const results = await scheduler.evaluateTriggers({ forceRoleId: role.id, now });
    assert.equal(results.length, count);
    await Promise.all(results.map(x => x.promise));
    await orch.waitForDrain();
  };
  await evalAt(at(11, 59), 0);
  await evalAt(at(12), 1);
  scheduler.circuitBreaker = new app.circuitBreaker.constructor({ db });
  await evalAt(at(12, 30), 0);
  await evalAt(at(15, 59), 0);
  await evalAt(at(16), 1);
});

test("T5-8. --when-file early trigger + --notify ceo wake (with caller_session_id isolation) & deadline fallback", async (t) => {
  const { base, app } = makeTempCompany();
  t.after(async () => {
    await app.orchestrator.waitForDrain();
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const cliPath = path.join(app.paths.codeDir, "bin", "co.mjs");

  const runDir = path.join(base, "exp-run");
  fs.mkdirSync(path.join(runDir, "formal"), { recursive: true });
  const artifactPath = path.join(runDir, "formal", "core-metrics.json");

  // Create a named topic on ops-lead to prove ops-lead's caller_session_id never leaks onto CEO's callback
  const opsTopic = app.orchestrator.createRoleTopicSession("ops-lead", { title: "4P长跑压测" });

  // 1) Real CLI: ops-lead creates self-schedule with relative --when-file formal/core-metrics.json --in 65m --notify ceo
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) if (k.startsWith("AGENT_COMPANY_")) delete cleanEnv[k];
  const opsEnv = {
    ...cleanEnv,
    AGENT_COMPANY_URL: baseUrl,
    AGENT_COMPANY_CALLER_ROLE: "ops-lead",
    AGENT_COMPANY_SESSION_ID: opsTopic.id,
  };
  const addOut = await execFileAsync(
    process.execPath,
    [
      cliPath, "schedule", "add", "ops-lead", "压测完结后汇总指标并收尾",
      "--dir", runDir, "--when-file", "formal/core-metrics.json", "--in", "65m", "--notify", "ceo", "--title", "4P正式压测收尾",
    ],
    { cwd: base, env: opsEnv }
  );
  assert.match(addOut.stdout, /whenFile=.*formal\/core-metrics\.json/);
  assert.match(addOut.stdout, /notify=ceo/);
  assert.doesNotMatch(addOut.stdout, /当前已存在/);
  const jobId = addOut.stdout.match(/(sched-[a-z0-9-]+)/i)[1];

  // Verify co schedule list & get display watch_file and notify_role
  const listOut = await execFileAsync(process.execPath, [cliPath, "schedule", "list", "--status", "pending"], { env: opsEnv });
  assert.match(listOut.stdout, new RegExp(`${jobId}.*whenFile=.*formal/core-metrics\\.json.*notify=ceo`));
  const getOut = await execFileAsync(process.execPath, [cliPath, "schedule", "get", jobId], { env: opsEnv });
  assert.match(getOut.stdout, /NotifyRole: ceo/);
  assert.match(getOut.stdout, /WatchFile: .*formal\/core-metrics\.json/);

  // Before file exists and before 65m deadline -> 0-Token skip
  const beforeFile = await app.scheduler.checkScheduledJobs({ now: new Date() });
  assert.equal(beforeFile.length, 0);
  assert.equal(app.db.getScheduledJob(jobId).status, "pending");

  // Artifact lands early (far before 65m deadline) -> triggers immediately!
  fs.writeFileSync(artifactPath, JSON.stringify({ throughput: 1234 }), "utf8");
  const earlyFired = await app.scheduler.checkScheduledJobs({ now: new Date() });
  assert.equal(earlyFired.length, 1);
  assert.equal(earlyFired[0].jobId, jobId);
  assert.equal(earlyFired[0].outcome, "triggered");
  assert.equal(earlyFired[0].triggerReason, "file_ready");

  await app.orchestrator.waitForDrain();
  await waitFor(
    () => app.db.listRunsByRole("ceo", 10).some((r) => r.trigger_type === "async_delegate_callback"),
    { label: "CEO woken by --notify ceo" }
  );
  await app.orchestrator.waitForDrain();

  const jobAfter = app.db.getScheduledJob(jobId);
  assert.equal(jobAfter.status, "fired");
  assert.equal(jobAfter.fire_count, 1);

  const opsTask = app.db.getTask(earlyFired[0].taskId);
  assert.equal(opsTask.assigned_to, "ops-lead");
  assert.equal(opsTask.caller_session_id, opsTopic.id);
  assert.match(opsTask.description, /\[产物就绪触发\]/);

  // CEO was woken exactly once on default session (NOT ops-lead's opsTopic.id!)
  const ceoCallbacks = app.db.listRunsByRole("ceo", 10).filter((r) => r.trigger_type === "async_delegate_callback");
  assert.equal(ceoCallbacks.length, 1);
  assert.equal(ceoCallbacks[0].session_id, "sess-default-ceo");
  const ceoReviewTask = app.db.getTask(ceoCallbacks[0].task_id);
  assert.equal(ceoReviewTask.target_session_id, null);

  // Past the 65m deadline -> never double-fires!
  const afterDeadline = await app.scheduler.checkScheduledJobs({ now: new Date(Date.now() + 70 * 60_000) });
  assert.equal(afterDeadline.length, 0);

  // 2) Deadline fallback path: watch_file never created, reaches run_at -> fires with [兜底截止触发]
  const fallbackRes = await fetch(`${baseUrl}/api/schedules`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
    body: JSON.stringify({
      toRole: "ops-lead",
      description: "检查后台任务",
      cwd: runDir,
      watchFile: "formal/never-created.json",
      in: "5m",
    }),
  });
  assert.equal(fallbackRes.status, 200);
  const fbJson = await fallbackRes.json();
  assert.equal(fbJson.watchFileExists, false);
  assert.equal((await app.scheduler.checkScheduledJobs({ now: new Date() })).length, 0);
  const fbFired = await app.scheduler.checkScheduledJobs({ now: new Date(Date.parse(fbJson.job.run_at) + 1000) });
  assert.equal(fbFired.length, 1);
  assert.equal(fbFired[0].triggerReason, "deadline_fallback");
  await app.orchestrator.waitForDrain();
  const fbTask = app.db.getTask(fbFired[0].taskId);
  assert.match(fbTask.description, /\[兜底截止触发\]/);
  assert.equal(app.db.getScheduledJob(fbJson.job.id).status, "fired");

  // 3) Pre-existing watchFile returns watchFileExists=true and CLI prints hint
  const preExistOut = await execFileAsync(
    process.execPath,
    [cliPath, "schedule", "add", "ops-lead", "旧产物提示测试", "--dir", runDir, "--when-file", "formal/core-metrics.json", "--in", "30m"],
    { cwd: base, env: opsEnv }
  );
  assert.match(preExistOut.stdout, /当前已存在/);
});

test("T5-9. --when-file & --notify validation, permission guards, and failure single-wake (no double CEO wake)", async (t) => {
  const { base, app } = makeTempCompany();
  t.after(async () => {
    await app.orchestrator.waitForDrain();
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  const post = (caller, body) =>
    fetch(`${baseUrl}/api/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": caller },
      body: JSON.stringify(body),
    });

  const existingDir = path.join(base, "some-dir");
  fs.mkdirSync(existingDir, { recursive: true });

  // Validation 400s
  assert.equal((await post("ops-lead", { toRole: "ops-lead", description: "d", every: "5m", watchFile: "a.json" })).status, 400);
  assert.equal((await post("ops-lead", { toRole: "ops-lead", description: "d", daily: "10:00", watchFile: "a.json" })).status, 400);
  assert.equal((await post("ops-lead", { toRole: "ops-lead", description: "d", in: "5m", watchFile: "" })).status, 400);
  assert.equal((await post("ops-lead", { toRole: "ops-lead", description: "d", in: "5m", watchFile: "bad\0file.json" })).status, 400);
  assert.equal((await post("ops-lead", { toRole: "ops-lead", description: "d", in: "5m", watchFile: existingDir })).status, 400);
  assert.equal((await post("ops-lead", { toRole: "ops-lead", description: "d", in: "5m", notifyRole: "ghost-role" })).status, 400);
  assert.equal((await post("ops-lead", { toRole: "ops-lead", description: "d", in: "5m", notifyRole: "ops-lead" })).status, 400);

  // Security 403s: watchFile rejects '..' traversal segments & sensitive credential/key paths (including symlinks)
  const envFile = path.join(base, ".env.local");
  fs.writeFileSync(envFile, "TOKEN=secret\n", "utf8");
  const linkToEnv = path.join(base, "innocent-link.json");
  fs.symlinkSync(envFile, linkToEnv);
  for (const badWatch of [
    "../outside.json",
    "formal/../../etc/passwd",
    ".env",
    ".env.local",
    "secrets/metrics.json",
    "keys/server.key",
    "auth.json",
    linkToEnv,
  ]) {
    const r = await post("ops-lead", { toRole: "ops-lead", description: "d", in: "5m", watchFile: badWatch });
    assert.equal(r.status, 403, `Expected 403 for sensitive/traversal watchFile=${badWatch}, got ${r.status}`);
  }

  // Permission 403: ops-lead cannot notify cross-department research-lead (both /api/schedules & /api/internal/delegate)
  assert.equal((await post("ops-lead", { toRole: "ops-lead", description: "d", in: "5m", notifyRole: "research-lead" })).status, 403);
  const badDelNotify = await fetch(`${baseUrl}/api/internal/delegate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
    body: JSON.stringify({ fromRole: "ops-lead", toRole: "doc-auditor", description: "d", async: true, notifyRole: "research-lead" }),
  });
  assert.equal(badDelNotify.status, 403);
  const selfDelNotify = await fetch(`${baseUrl}/api/internal/delegate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
    body: JSON.stringify({ fromRole: "ops-lead", toRole: "doc-auditor", description: "d", async: true, notifyRole: "doc-auditor" }),
  });
  assert.equal(selfDelNotify.status, 400);

  // CLI relative --when-file ../ must NOT be silently resolved by CLI; server rejects with 403
  const cliPath = path.join(app.paths.codeDir, "bin", "co.mjs");
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) if (k.startsWith("AGENT_COMPANY_")) delete cleanEnv[k];
  await assert.rejects(
    execFileAsync(
      process.execPath,
      [cliPath, "schedule", "add", "ops-lead", "穿越拦截测试", "--dir", existingDir, "--when-file", "../outside.json", "--in", "5m"],
      { cwd: existingDir, env: { ...cleanEnv, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ops-lead" } }
    ),
    /禁止包含 \.\./
  );

  // Runtime symlink check during scheduler tick: valid watch_file replaced later by symlink -> .env.local is blocked & marked failed
  const lateWatch = path.join(existingDir, "late-link.json");
  const lateRes = await post("ops-lead", { toRole: "ops-lead", description: "后建软链测试", cwd: existingDir, watchFile: "late-link.json", in: "30m" });
  assert.equal(lateRes.status, 200);
  const { job: lateJob } = await lateRes.json();
  fs.symlinkSync(envFile, lateWatch);
  const [lateTick] = await app.scheduler.checkScheduledJobs({ now: new Date() });
  assert.equal(lateTick.jobId, lateJob.id);
  assert.equal(lateTick.outcome, "failed");
  assert.match(lateTick.error, /敏感凭据/);
  assert.equal(app.db.getScheduledJob(lateJob.id).status, "failed");
  assert.ok(app.db.listTriggerLogs(10).some((l) => l.trigger_id === `schedule:${lateJob.id}` && l.outcome === "failed"));
  if (lateTick.promise) await lateTick.promise;
  await app.orchestrator.waitForDrain();
  // Reset CEO runs count before failure single-wake check below
  const ceoRunsBeforeFailTest = app.db.listRunsByRole("ceo", 50).length;

  // Allowed: ops-lead notifying self when scheduling subordinate doc-auditor; ceo notifying any valid role
  assert.equal((await post("ops-lead", { toRole: "doc-auditor", description: "d", in: "5m", notifyRole: "ops-lead" })).status, 200);
  assert.equal((await post("ceo", { toRole: "ops-lead", description: "d", in: "5m", notifyRole: "research-lead" })).status, 200);

  // Failure path: ops-lead self-schedule with --notify ceo fails -> CEO woken ONCE (suppressCeoWake prevents double wake)
  const failCreate = await post("ops-lead", {
    toRole: "ops-lead",
    title: "自定时失败测试",
    description: "触发模拟失败 __SIMULATE_ERROR__",
    in: "1m",
    notifyRole: "ceo",
  });
  assert.equal(failCreate.status, 200);
  const { job: failJob } = await failCreate.json();
  const [fired] = await app.scheduler.checkScheduledJobs({ now: new Date(Date.parse(failJob.run_at) + 1000) });
  assert.equal(fired.outcome, "triggered");
  await app.orchestrator.waitForDrain();
  await waitFor(
    () => app.db.listRunsByRole("ceo", 10).some((r) => r.trigger_type === "async_delegate_callback"),
    { label: "CEO woken on failure" }
  );
  await app.orchestrator.waitForDrain();

  const ceoRuns = app.db.listRunsByRole("ceo", 50);
  assert.equal(ceoRuns.length - ceoRunsBeforeFailTest, 1, "CEO must be woken exactly once (no escalation + callback double wake)");
  assert.equal(ceoRuns[0].trigger_type, "async_delegate_callback");
  assert.equal(ceoRuns[0].status, "completed");
});

test("T5-10. CEO topic self-schedule routes back to originating topic (never creates orphan topic), supports legacy NULL & archived fallback", async (t) => {
  const { base, app } = makeTempCompany();
  app.registry.saveRole({ ...app.registry.get("ceo"), maxConcurrency: 3 });
  t.after(async () => {
    await app.orchestrator.waitForDrain();
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const cliPath = path.join(app.paths.codeDir, "bin", "co.mjs");
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) if (k.startsWith("AGENT_COMPANY_")) delete cleanEnv[k];
  const ceoCli = (args, extraEnv = {}) =>
    execFileAsync(process.execPath, [cliPath, ...args], {
      cwd: base,
      env: { ...cleanEnv, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ceo", ...extraEnv },
    });

  const topicIndexer = app.orchestrator.createRoleTopicSession("ceo", { title: "Indexer 算子优化" });
  const opsTopic = app.orchestrator.createRoleTopicSession("ops-lead", { title: "运维独立话题" });

  // Explicit invalid / cross-role targetSessionId on POST /api/schedules must return 400
  for (const badSess of ["sess-does-not-exist", opsTopic.id]) {
    const badRes = await fetch(`${baseUrl}/api/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ceo" },
      body: JSON.stringify({ toRole: "ceo", description: "非法会话绑定", in: "5m", targetSessionId: badSess }),
    });
    assert.equal(badRes.status, 400, `Expected 400 for invalid targetSessionId=${badSess}`);
  }

  // 1) CEO in topicIndexer creates ceo -> ceo self-schedule via real CLI
  const addOut = await ceoCli(
    ["schedule", "add", "ceo", "巡检 Indexer 算子进展并回报", "--in", "2m", "--title", "Indexer巡检"],
    { AGENT_COMPANY_SESSION_ID: topicIndexer.id }
  );
  const jobId = addOut.stdout.match(/(sched-[a-z0-9-]+)/i)[1];
  assert.match(addOut.stdout, new RegExp(`session=${topicIndexer.id}`));

  const job = app.db.getScheduledJob(jobId);
  assert.equal(job.caller_session_id, topicIndexer.id);
  assert.equal(job.target_session_id, topicIndexer.id);

  // co schedule list & get display session ownership
  const listOut = await ceoCli(["schedule", "list", "--status", "pending"]);
  assert.match(listOut.stdout, new RegExp(`${jobId}.*session=${topicIndexer.id}`));
  const getOut = await ceoCli(["schedule", "get", jobId]);
  assert.match(getOut.stdout, new RegExp(`CallerSession: ${topicIndexer.id}`));
  assert.match(getOut.stdout, new RegExp(`TargetSession: ${topicIndexer.id}`));

  const sessionsBefore = app.db.listRoleSessions("ceo", { includeArchived: true }).map((s) => s.id);
  const [fired] = await app.scheduler.checkScheduledJobs({ now: new Date(Date.parse(job.run_at) + 1000) });
  assert.equal(fired.outcome, "triggered");
  await app.orchestrator.waitForDrain();

  // Zero orphan "[定时派单]" sessions created!
  const sessionsAfter = app.db.listRoleSessions("ceo", { includeArchived: true });
  assert.deepEqual(sessionsAfter.map((s) => s.id), sessionsBefore, "ceo -> ceo schedule must NEVER create an orphan topic session");
  assert.equal(sessionsAfter.some((s) => s.title.includes("[定时派单]")), false);

  const schedTask = app.db.getTask(fired.taskId);
  assert.equal(schedTask.target_session_id, topicIndexer.id);
  const [schedRun] = app.db.listRunsByTask(schedTask.id);
  assert.equal(schedRun.session_id, topicIndexer.id);

  // co report called during/for that scheduled task (even without explicit --session) lands strictly in topicIndexer
  const reportOut = await ceoCli(
    ["report", "Indexer 巡检结果：首轮优化已提速 18%，正推进第二轮。", "--title", "Indexer 巡检"],
    { AGENT_COMPANY_TASK_ID: schedTask.id }
  );
  assert.match(reportOut.stdout, /已向老板推送正式汇报/);

  const topicMsgsRes = await fetch(`${baseUrl}/api/ceo/messages?sessionId=${encodeURIComponent(topicIndexer.id)}`);
  assert.equal(topicMsgsRes.status, 200);
  const topicMsgs = (await topicMsgsRes.json()).messages;
  assert.ok(topicMsgs.some((m) => m.kind === "report" && m.session_id === topicIndexer.id && m.content.includes("提速 18%")));

  const defaultMsgsRes = await fetch(`${baseUrl}/api/ceo/messages?sessionId=sess-default-ceo`);
  const defaultMsgs = (await defaultMsgsRes.json()).messages;
  assert.equal(defaultMsgs.some((m) => m.content.includes("提速 18%")), false, "Report must NOT leak into sess-default-ceo");

  // 2) Legacy job compatibility: target_session_id=NULL with caller_session_id=topicIndexer
  const legacyJob = app.db.createScheduledJob({
    title: "历史自巡检",
    fromRole: "ceo",
    toRole: "ceo",
    description: "兼容历史 target_session_id=NULL 的自巡检",
    callerSessionId: topicIndexer.id,
    targetSessionId: null,
    scheduleType: "once",
    runAt: new Date(Date.now() - 1000).toISOString(),
  });
  const [legacyFired] = await app.scheduler.checkScheduledJobs({ now: new Date() });
  assert.equal(legacyFired.jobId, legacyJob.id);
  assert.equal(legacyFired.outcome, "triggered");
  await app.orchestrator.waitForDrain();

  assert.deepEqual(
    app.db.listRoleSessions("ceo", { includeArchived: true }).map((s) => s.id),
    sessionsBefore,
    "Legacy target_session_id=NULL job must NOT create orphan session"
  );
  assert.equal(app.db.getTask(legacyFired.taskId).target_session_id, topicIndexer.id);
  assert.equal(app.db.listRunsByTask(legacyFired.taskId)[0].session_id, topicIndexer.id);

  // 3) Archived original topic: both bound target_session_id AND legacy NULL fall back cleanly to sess-default-ceo without unarchiving or creating orphan sessions
  const boundBeforeArchive = app.db.createScheduledJob({
    title: "归档后绑定巡检",
    fromRole: "ceo",
    toRole: "ceo",
    description: "归档后兜底回默认会话(bound)",
    callerSessionId: topicIndexer.id,
    targetSessionId: topicIndexer.id,
    scheduleType: "once",
    runAt: new Date(Date.now() - 2000).toISOString(),
  });
  const legacyBeforeArchive = app.db.createScheduledJob({
    title: "归档后历史巡检",
    fromRole: "ceo",
    toRole: "ceo",
    description: "归档后兜底回默认会话(legacy)",
    callerSessionId: topicIndexer.id,
    targetSessionId: null,
    scheduleType: "once",
    runAt: new Date(Date.now() - 1000).toISOString(),
  });
  app.db.archiveRoleSession(topicIndexer.id);

  const archivedFires = await app.scheduler.checkScheduledJobs({ now: new Date() });
  assert.equal(archivedFires.length, 2);
  await app.orchestrator.waitForDrain();

  assert.equal(app.db.getRoleSession(topicIndexer.id).status, "archived", "Archived topic must remain archived");
  assert.deepEqual(
    app.db.listRoleSessions("ceo", { includeArchived: true }).map((s) => s.id),
    sessionsBefore,
    "Archived fallback must NEVER create orphan topic session"
  );
  for (const res of archivedFires) {
    assert.ok([boundBeforeArchive.id, legacyBeforeArchive.id].includes(res.jobId));
    assert.equal(app.db.getTask(res.taskId).target_session_id, "sess-default-ceo");
    assert.equal(app.db.listRunsByTask(res.taskId)[0].session_id, "sess-default-ceo");
  }
});

test("T5-11. Cross-caller --when-file --notify ceo wakes originating CEO topic A (child topic + parentTaskId + archived fallback)", async (t) => {
  const { base, app } = makeTempCompany();
  app.registry.saveRole({ ...app.registry.get("ceo"), maxConcurrency: 3 });
  app.registry.saveRole({ ...app.registry.get("ops-lead"), maxConcurrency: 2 });
  t.after(async () => {
    await app.orchestrator.waitForDrain();
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const cliPath = path.join(app.paths.codeDir, "bin", "co.mjs");
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) if (k.startsWith("AGENT_COMPANY_")) delete cleanEnv[k];

  const topicA = app.orchestrator.createRoleTopicSession("ceo", { title: "4P长跑监控话题A" });
  const runDir = path.join(base, "run-a");
  fs.mkdirSync(runDir, { recursive: true });

  // 1) CEO in topicA delegates to multi-session ops-lead -> auto-creates opsChildTopic
  const delOut = await app.orchestrator.delegateTask({
    fromRole: "ceo",
    toRole: "ops-lead",
    title: "启动4P长跑并挂产物监听",
    description: "启动压测任务",
    callerSessionId: topicA.id,
    async: false,
  });
  const opsChildTopicId = delOut.targetSessionId;
  assert.notEqual(opsChildTopicId, "sess-default-ops-lead");

  // ops-lead inside opsChildTopic schedules self-check with --when-file --notify ceo (even without parentTaskId)
  const opsEnv = {
    ...cleanEnv,
    AGENT_COMPANY_URL: baseUrl,
    AGENT_COMPANY_CALLER_ROLE: "ops-lead",
    AGENT_COMPANY_SESSION_ID: opsChildTopicId,
  };
  const addOut = await execFileAsync(
    process.execPath,
    [cliPath, "schedule", "add", "ops-lead", "压测完成汇总", "--dir", runDir, "--when-file", "done.json", "--in", "60m", "--notify", "ceo"],
    { cwd: base, env: opsEnv }
  );
  const jobId = addOut.stdout.match(/(sched-[a-z0-9-]+)/i)[1];
  assert.match(addOut.stdout, new RegExp(`notify=ceo\\(${topicA.id}\\)`));

  const job = app.db.getScheduledJob(jobId);
  assert.equal(job.target_session_id, opsChildTopicId);
  assert.equal(job.notify_role, "ceo");
  assert.equal(job.notify_session_id, topicA.id);

  const getOut = await execFileAsync(process.execPath, [cliPath, "schedule", "get", jobId], { env: opsEnv });
  assert.match(getOut.stdout, new RegExp(`NotifySession: ${topicA.id}`));

  // Artifact lands -> triggers ops-lead -> wakes CEO strictly in topicA (NOT sess-default-ceo)
  fs.writeFileSync(path.join(runDir, "done.json"), '{"ok":true}', "utf8");
  const [fired] = await app.scheduler.checkScheduledJobs({ now: new Date() });
  assert.equal(fired.jobId, jobId);
  assert.equal(fired.triggerReason, "file_ready");
  await app.orchestrator.waitForDrain();
  await waitFor(
    () => app.db.listRunsByRole("ceo", 10).some((r) => r.trigger_type === "async_delegate_callback" && r.session_id === topicA.id),
    { label: "CEO woken in originating topicA" }
  );
  await app.orchestrator.waitForDrain();

  const cbRuns = app.db.listRunsByRole("ceo", 10).filter((r) => r.trigger_type === "async_delegate_callback");
  assert.equal(cbRuns.length, 1);
  assert.equal(cbRuns[0].session_id, topicA.id);
  assert.equal(app.db.getTask(cbRuns[0].task_id).target_session_id, topicA.id);

  // 2) Single-session subordinate (research-lead, maxConcurrency=1) with parentTaskId also resolves notify_session_id = topicA
  const resDel = await app.orchestrator.delegateTask({
    fromRole: "ceo",
    toRole: "research-lead",
    title: "单会话调研长跑",
    description: "跑基线评估",
    callerSessionId: topicA.id,
    async: false,
  });
  assert.equal(resDel.targetSessionId, "sess-default-research-lead");

  const resAddOut = await execFileAsync(
    process.execPath,
    [cliPath, "schedule", "add", "research-lead", "汇总评估结果", "--dir", runDir, "--when-file", "eval.json", "--in", "60m", "--notify", "ceo"],
    {
      cwd: base,
      env: {
        ...cleanEnv,
        AGENT_COMPANY_URL: baseUrl,
        AGENT_COMPANY_CALLER_ROLE: "research-lead",
        AGENT_COMPANY_SESSION_ID: "sess-default-research-lead",
        AGENT_COMPANY_TASK_ID: resDel.taskId,
      },
    }
  );
  const resJobId = resAddOut.stdout.match(/(sched-[a-z0-9-]+)/i)[1];
  assert.equal(app.db.getScheduledJob(resJobId).notify_session_id, topicA.id);

  // If topicA is archived before eval.json lands -> callback falls back cleanly to sess-default-ceo without unarchiving topicA
  app.db.archiveRoleSession(topicA.id);
  fs.writeFileSync(path.join(runDir, "eval.json"), '{"score":99}', "utf8");
  const [resFired] = await app.scheduler.checkScheduledJobs({ now: new Date() });
  assert.equal(resFired.jobId, resJobId);
  await app.orchestrator.waitForDrain();
  await waitFor(
    () => app.db.listRunsByRole("ceo", 10).some((r) => r.trigger_type === "async_delegate_callback" && r.session_id === "sess-default-ceo"),
    { label: "CEO woken on sess-default-ceo after topicA archived" }
  );
  await app.orchestrator.waitForDrain();
  assert.equal(app.db.getRoleSession(topicA.id).status, "archived");
});

test("T5-12. P1-1/3/4/6 regression: parent_task_id lineage on schedule fire, liveTurnResolvers notify resolution, archived non-penetration, and cross-role --session unarchive", async (t) => {
  const { base, app } = makeTempCompany();
  app.registry.saveRole({ ...app.registry.get("ceo"), maxConcurrency: 3 });
  app.registry.saveRole({ ...app.registry.get("ops-lead"), maxConcurrency: 2 });
  t.after(async () => {
    await app.orchestrator.waitForDrain();
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const runDir = path.join(base, "p1-sched-dir");
  fs.mkdirSync(runDir, { recursive: true });

  const topicA = app.orchestrator.createRoleTopicSession("ceo", { title: "话题A-长跑血缘" });
  const topicB = app.orchestrator.createRoleTopicSession("ceo", { title: "话题B-软注入切换" });

  // P1-4: Single-session research-lead (maxConcurrency=1) gets delegated from topicA -> creates --when-file --notify ceo job
  const delFromA = await app.orchestrator.delegateTask({
    fromRole: "ceo",
    toRole: "research-lead",
    title: "A派给单会话主管的长跑",
    description: "启动评测并等待产物",
    callerSessionId: topicA.id,
    async: false,
  });
  assert.equal(delFromA.targetSessionId, "sess-default-research-lead");

  const createRes = await fetch(`${baseUrl}/api/schedules`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Caller-Role": "research-lead" },
    body: JSON.stringify({
      toRole: "research-lead",
      title: "产物就绪回检",
      description: "检查产物并回报",
      cwd: runDir,
      watchFile: "metrics.json",
      in: "60m",
      notifyRole: "ceo",
      callerSessionId: "sess-default-research-lead",
      parentTaskId: delFromA.taskId,
    }),
  });
  assert.equal(createRes.status, 200);
  const { job: p14Job } = await createRes.json();
  assert.equal(p14Job.parent_task_id, delFromA.taskId);
  assert.equal(p14Job.notify_session_id, topicA.id);

  // Trigger via watchFile -> fired task preserves parent_id === delFromA.taskId
  fs.writeFileSync(path.join(runDir, "metrics.json"), '{"acc":0.98}', "utf8");
  const [firedP14] = await app.scheduler.checkScheduledJobs({ now: new Date() });
  assert.equal(firedP14.jobId, p14Job.id);
  await app.orchestrator.waitForDrain();

  const firedTask = app.db.getTask(firedP14.taskId);
  assert.equal(firedTask.parent_id, delFromA.taskId, "Fired scheduled task must preserve parent_id from job.parent_task_id");

  // During/from that fired task, both askPeer('ceo') AND triageCeoUrgentItem trace back strictly to topicA
  const askRes = await app.orchestrator.askPeer({
    fromRole: "research-lead",
    toRole: "ceo",
    message: "定时自检中途发现关键指标变化",
    callerSessionId: "sess-default-research-lead",
    parentTaskId: firedTask.id,
    async: false,
  });
  assert.equal(askRes.targetSessionId, topicA.id);
  assert.equal(app.db.getTask(askRes.taskId).parent_id, firedTask.id);
  assert.equal(app.db.listRunsByTask(askRes.taskId)[0].session_id, topicA.id);

  const urgentItem = app.db.addCeoInboxItem({
    fromRole: "research-lead",
    taskId: firedTask.id,
    priority: "urgent",
    title: "定时巡检紧急异常",
    summary: "基线回退 3%，需立即介入",
  });
  const alertMsg = await app.orchestrator.triageCeoUrgentItem(urgentItem);
  assert.ok(alertMsg);
  assert.equal(alertMsg.session_id, topicA.id, "Urgent triage from scheduled task must land strictly in originating topicA");
  assert.equal(app.db.listRunsByTask(alertMsg.task_id)[0].session_id, topicA.id);

  // P1-3: liveTurnResolvers remaps soft-injected turn from initial task A -> current task B on POST /api/schedules --notify ceo
  const delFromB = await app.orchestrator.delegateTask({
    fromRole: "ceo",
    toRole: "research-lead",
    title: "B派给单会话主管的软注入轮次",
    description: "切换至话题B任务",
    callerSessionId: topicB.id,
    async: false,
  });
  app.orchestrator.liveTurnResolvers.set(delFromA.taskId, {
    runId: "run-soft-inject-test",
    getCurrentTaskId: () => delFromB.taskId,
  });
  try {
    const liveSchedRes = await fetch(`${baseUrl}/api/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "research-lead" },
      body: JSON.stringify({
        toRole: "research-lead",
        title: "软注入B轮次自定时",
        description: "归属话题B",
        in: "30m",
        notifyRole: "ceo",
        callerSessionId: "sess-default-research-lead",
        parentTaskId: delFromA.taskId,
      }),
    });
    assert.equal(liveSchedRes.status, 200);
    const { job: liveJob } = await liveSchedRes.json();
    assert.equal(liveJob.parent_task_id, delFromB.taskId, "parent_task_id must follow liveTurnResolvers to task B");
    assert.equal(liveJob.notify_session_id, topicB.id, "notify_session_id must resolve to topicB, NOT initial topicA");
  } finally {
    app.orchestrator.liveTurnResolvers.delete(delFromA.taskId);
  }

  // P1-3b: No-taskId host (e.g. steerRole) with activeSessionChannels switched to task B -> POST /api/schedules --notify ceo (parentTaskId: null) resolves B
  app.orchestrator.activeSessionChannels.set("sess-default-research-lead", {
    roleId: "research-lead",
    roleSessionId: "sess-default-research-lead",
    runId: "run-steer-host",
    taskId: null,
    getCurrentTaskId: () => delFromB.taskId,
  });
  try {
    const steerHostSchedRes = await fetch(`${baseUrl}/api/schedules`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "research-lead" },
      body: JSON.stringify({
        toRole: "research-lead",
        title: "无taskId宿主软注入B轮次自定时",
        description: "无parentTaskId也应归属话题B",
        in: "30m",
        notifyRole: "ceo",
        callerSessionId: "sess-default-research-lead",
        parentTaskId: null,
      }),
    });
    assert.equal(steerHostSchedRes.status, 200);
    const { job: steerHostJob } = await steerHostSchedRes.json();
    assert.equal(steerHostJob.parent_task_id, delFromB.taskId, "parent_task_id must follow activeSessionChannels to task B when host had no initial taskId");
    assert.equal(steerHostJob.notify_session_id, topicB.id, "notify_session_id must resolve to topicB via activeSessionChannels");
  } finally {
    app.orchestrator.activeSessionChannels.delete("sess-default-research-lead");
  }

  // P1-6: Cross-role explicit schedule CEO -> ops-lead --session L automatically unarchives & reuses L when L was archived;
  // while same-role ceo -> ceo bound to archived topic still falls back to sess-default-ceo without unarchiving
  const leadSessL = app.orchestrator.createRoleTopicSession("ops-lead", { title: "跨岗复用话题L" });
  const crossSchedRes = await fetch(`${baseUrl}/api/schedules`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Caller-Role": "ceo" },
    body: JSON.stringify({
      toRole: "ops-lead",
      title: "跨岗显式指定话题L定时",
      description: "触发时自动解档并复用L",
      in: "1m",
      callerSessionId: topicB.id,
      targetSessionId: leadSessL.id,
    }),
  });
  assert.equal(crossSchedRes.status, 200);
  const { job: crossJob } = await crossSchedRes.json();
  assert.equal(crossJob.target_session_id, leadSessL.id);

  // Also create a same-role ceo -> ceo job bound to topicA before archiving both leadSessL and topicA
  const selfCeoJob = app.db.createScheduledJob({
    title: "同岗归档兜底验证",
    fromRole: "ceo",
    toRole: "ceo",
    description: "归档后同岗仍兜底默认会话",
    callerSessionId: topicA.id,
    targetSessionId: topicA.id,
    scheduleType: "once",
    runAt: new Date(Date.now() - 1000).toISOString(),
  });
  app.db.updateScheduledJob(crossJob.id, { runAt: new Date(Date.now() - 2000).toISOString() });

  // Also test P1-1 (--notify ceo on archived parent A with shared child topic L must NOT penetrate to active topic B)
  const taskFromAOnL = app.db.createTask({
    id: "task-shared-l-from-a",
    title: "A派到共享子话题L",
    description: "a",
    createdBy: "ceo",
    assignedTo: "ops-lead",
    callerSessionId: topicA.id,
    targetSessionId: leadSessL.id,
  });
  app.db.createTask({
    id: "task-shared-l-from-b",
    title: "B派到共享子话题L",
    description: "b",
    createdBy: "ceo",
    assignedTo: "ops-lead",
    callerSessionId: topicB.id,
    targetSessionId: leadSessL.id,
  });

  app.db.archiveRoleSession(topicA.id);
  const archivedNotifyRes = await fetch(`${baseUrl}/api/schedules`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
    body: JSON.stringify({
      toRole: "ops-lead",
      title: "A已归档不得穿透到B",
      description: "notify归档检查",
      in: "30m",
      notifyRole: "ceo",
      callerSessionId: leadSessL.id,
      parentTaskId: taskFromAOnL.id,
    }),
  });
  assert.equal(archivedNotifyRes.status, 200);
  const { job: archivedNotifyJob } = await archivedNotifyRes.json();
  assert.equal(archivedNotifyJob.notify_session_id, null, "Archived authoritative parent A must NOT penetrate into active topicB");

  // Archive leadSessL, then fire both crossJob (CEO -> ops-lead --session L) and selfCeoJob (ceo -> ceo)
  app.db.archiveRoleSession(leadSessL.id);
  const firedBatch = await app.scheduler.checkScheduledJobs({ now: new Date() });
  await app.orchestrator.waitForDrain();

  const crossFire = firedBatch.find((f) => f.jobId === crossJob.id);
  const selfFire = firedBatch.find((f) => f.jobId === selfCeoJob.id);
  assert.ok(crossFire && selfFire);

  assert.equal(app.db.getRoleSession(leadSessL.id).status, "active", "Cross-role --session L must auto-unarchive on schedule fire");
  assert.equal(app.db.getTask(crossFire.taskId).target_session_id, leadSessL.id, "Cross-role --session L must reuse L, NOT sess-default-ops-lead");
  assert.equal(app.db.listRunsByTask(crossFire.taskId)[0].session_id, leadSessL.id);

  assert.equal(app.db.getRoleSession(topicA.id).status, "archived", "Same-role ceo -> ceo archived topic must remain archived");
  assert.equal(app.db.getTask(selfFire.taskId).target_session_id, "sess-default-ceo");
  assert.equal(app.db.listRunsByTask(selfFire.taskId)[0].session_id, "sess-default-ceo");
});
