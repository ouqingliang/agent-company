import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createCompanyApp } from "../src/server.mjs";
import { archiveRoutineCeoInbox } from "../src/core/ceo-ops.mjs";
import { CircuitBreaker } from "../src/execution/circuit-breaker.mjs";
import { CompanyDatabase } from "../src/storage/database.mjs";

delete process.env.AGENT_COMPANY_AUTH_TOKEN;

function makeTempCompany() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t3-hygiene-"));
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

  const app = createCompanyApp({ companyDir, startBackground: false });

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
    circuitBreaker: { maxConsecutiveErrors: 3, maxDelegationDepth: 2, cooldownSec: 5 },
    charter: "Audit docs",
    sop: "Report to lead",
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

test("1. Isolated dynamic precheck plugin loads cleanly and deduplicates repeated signals", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t3-precheck-"));
  const checksDir = path.join(tmp, "checks");
  const journalDir = path.join(tmp, "memory", "journal");
  fs.mkdirSync(checksDir, { recursive: true });
  fs.mkdirSync(journalDir, { recursive: true });
  fs.writeFileSync(
    path.join(checksDir, "sample-fault-check.mjs"),
    `import fs from "node:fs";
import path from "node:path";
export const name = "sample_fault_signals";
export function check({ targetDir }) {
  const file = path.join(targetDir, "memory", "journal", "today.md");
  if (!fs.existsSync(file)) return { shouldWake: false, reason: "no journal", context: {}, estimatedTokensSaved: 2000 };
  const lines = fs.readFileSync(file, "utf8").split(/\\r?\\n/).filter((l) => /spawn ENOENT|ETIMEDOUT|HTTP 502/.test(l) && !/无卡死|没有故障/.test(l));
  return lines.length
    ? { shouldWake: true, reason: "detected platform faults", context: { lines }, estimatedTokensSaved: 0 }
    : { shouldWake: false, reason: "clean journal", context: {}, estimatedTokensSaved: 2000 };
}
`,
    "utf8"
  );
  const app = createCompanyApp({ companyDir: tmp, startBackground: false });
  try {
    await app.checksReady;
    const mod = await import(pathToFileURL(path.join(checksDir, "sample-fault-check.mjs")).href);
    fs.writeFileSync(path.join(journalDir, "today.md"), "常规巡检正常，无卡死、没有故障。\n", "utf8");
    assert.equal(mod.check({ targetDir: tmp }).shouldWake, false);
    fs.appendFileSync(path.join(journalDir, "today.md"), "- [10:00][lead] spawn ENOENT 导致 worker 无法启动\n", "utf8");
    const wake = mod.check({ targetDir: tmp });
    assert.equal(wake.shouldWake, true);
    assert.equal(wake.context.lines.length, 1);
  } finally {
    app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. Role triggers persist dailyTimes and silentOnSuccess cleanly in isolated HQ", () => {
  const { base, app } = makeTempCompany();
  try {
    app.registry.saveRole({
      id: "eng-lead",
      name: "Engineering Lead",
      tier: 2,
      reportsTo: "ceo",
      runtime: "mock",
      model: "mock-1",
      triggers: [
        { id: "daily-review", dailyTimes: ["16:00"], precheck: "always_wake", silentOnSuccess: true, enabled: true, prompt: "Daily review" },
      ],
      agentsMd: "Own engineering.",
    });
    const saved = app.registry.get("eng-lead");
    assert.equal(saved.tier, 2);
    assert.equal(saved.reportsTo, "ceo");
    const daily = saved.triggers.find((t) => t.id === "daily-review");
    assert.deepEqual(daily.dailyTimes, ["16:00"]);
    assert.equal(daily.silentOnSuccess, true);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("3. askPeer supports both sync default and async non-blocking mode (success + failure)", async t => {
  const { base, app } = makeTempCompany();
  const events = [];
  const workerGate = Promise.withResolvers();
  app.orchestrator.on("sse", (ev) => events.push(ev));

  try {
    // Sync default mode
    const syncOut = await app.orchestrator.askPeer({
      fromRole: "doc-auditor",
      toRole: "ops-lead",
      message: "同步核对",
    });
    assert.equal(syncOut.ok, true);
    assert.equal(syncOut.fromRole, "doc-auditor");
    assert.equal(syncOut.toRole, "ops-lead");
    assert.ok(syncOut.taskId);
    assert.ok(syncOut.text.includes("Ops Lead"));

    // Async success mode
    const execute = app.orchestrator.executeRoleRun.bind(app.orchestrator);
    t.mock.method(app.orchestrator, "executeRoleRun", async (...args) => {
      await workerGate.promise;
      return execute(...args);
    });
    let receipt;
    const pending = app.orchestrator.askPeer({
      fromRole: "doc-auditor",
      toRole: "ops-lead",
      message: "异步汇报",
      async: true,
    }).then(result => { receipt = result; });
    const asyncOut = await waitFor(() => receipt, { label: "async peer returns before worker is released" });
    workerGate.resolve();
    await pending;
    assert.deepEqual(
      {
        ok: asyncOut.ok,
        async: asyncOut.async,
        fromRole: asyncOut.fromRole,
        toRole: asyncOut.toRole,
        status: asyncOut.status,
      },
      {
        ok: true,
        async: true,
        fromRole: "doc-auditor",
        toRole: "ops-lead",
        status: "queued",
      }
    );
    assert.ok(asyncOut.taskId);

    const doneTask = await waitFor(
      () => {
        const t = app.db.getTask(asyncOut.taskId);
        return t && t.status === "done" ? t : null;
      },
      { label: "async askPeer task done" }
    );
    assert.ok(doneTask.result_summary.includes("Ops Lead"));
    assert.ok(
      events.some(
        (ev) => ev.type === "task_completed" && ev.data?.taskId === asyncOut.taskId && ev.data?.status === "done"
      )
    );
    await waitFor(() => app.orchestrator.getActiveWork().count === 0, { label: "active work drained after success" });

    // Async failure mode must not reject or leave active executions hanging
    const failOut = await app.orchestrator.askPeer({
      fromRole: "doc-auditor",
      toRole: "ops-lead",
      message: "__SIMULATE_ERROR__",
      async: true,
    });
    assert.equal(failOut.ok, true);
    assert.equal(failOut.async, true);
    assert.equal(failOut.status, "queued");

    const failedTask = await waitFor(
      () => {
        const t = app.db.getTask(failOut.taskId);
        return t && t.status === "failed" ? t : null;
      },
      { label: "async askPeer task failed" }
    );
    assert.match(failedTask.result_summary, /^Error:/);
    await waitFor(() => app.orchestrator.getActiveWork().count === 0, { label: "active work drained after failure" });
  } finally {
    workerGate.resolve();
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("4. archiveRoutineCeoInbox archives routine unread items selectively/by-age while strictly preserving urgent items", async () => {
  const { base, app } = makeTempCompany();
  const events = [];
  app.orchestrator.on("sse", (ev) => events.push(ev));

  try {
    const oldRoutine = app.db.addCeoInboxItem({
      fromRole: "doc-auditor",
      priority: "routine",
      title: "陈旧常规巡检",
      summary: "超过 24 小时",
    });
    const freshRoutine1 = app.db.addCeoInboxItem({
      fromRole: "doc-auditor",
      priority: "routine",
      title: "近期常规巡检 1",
      summary: "按 ID 归档",
    });
    const freshRoutine2 = app.db.addCeoInboxItem({
      fromRole: "ops-lead",
      priority: "routine",
      title: "近期常规巡检 2",
      summary: "全量归档",
    });
    const oldUrgent = app.db.addCeoInboxItem({
      fromRole: "ops-lead",
      priority: "urgent",
      title: "紧急阻塞告警",
      summary: "绝不可被归档",
    });
    const alreadyProcessed = app.db.addCeoInboxItem({
      fromRole: "doc-auditor",
      priority: "routine",
      title: "已处理记录",
      summary: "保持 processed",
      status: "processed",
    });

    const staleIso = new Date(Date.now() - 30 * 3600 * 1000).toISOString();
    app.db.db.prepare("UPDATE ceo_inbox SET created_at = ? WHERE id = ?").run(staleIso, oldRoutine.id);
    app.db.db.prepare("UPDATE ceo_inbox SET created_at = ? WHERE id = ?").run(staleIso, oldUrgent.id);

    // 4a. Archive by ids (including an urgent id that must be ignored)
    const byIdsRes = archiveRoutineCeoInbox(app.orchestrator, { ids: [freshRoutine1.id, oldUrgent.id] });
    assert.deepEqual(byIdsRes, { ok: true, archivedCount: 1, unreadCount: 3 });
    assert.equal(app.db.db.prepare("SELECT status FROM ceo_inbox WHERE id = ?").get(freshRoutine1.id).status, "archived");
    assert.ok(app.db.db.prepare("SELECT processed_at FROM ceo_inbox WHERE id = ?").get(freshRoutine1.id).processed_at);
    assert.equal(app.db.db.prepare("SELECT status FROM ceo_inbox WHERE id = ?").get(oldUrgent.id).status, "unread");
    assert.ok(events.some((e) => e.type === "ceo_inbox_updated"));
    assert.ok(events.some((e) => e.type === "stats_updated"));

    // 4b. Archive by olderThanHours (must archive oldRoutine, keep freshRoutine2 and oldUrgent)
    const byAgeRes = archiveRoutineCeoInbox(app.orchestrator, { olderThanHours: 24 });
    assert.deepEqual(byAgeRes, { ok: true, archivedCount: 1, unreadCount: 2 });
    assert.equal(app.db.db.prepare("SELECT status FROM ceo_inbox WHERE id = ?").get(oldRoutine.id).status, "archived");
    assert.equal(app.db.db.prepare("SELECT status FROM ceo_inbox WHERE id = ?").get(freshRoutine2.id).status, "unread");
    assert.equal(app.db.db.prepare("SELECT status FROM ceo_inbox WHERE id = ?").get(oldUrgent.id).status, "unread");

    // 4c. Archive all remaining routine unread items
    const allRes = archiveRoutineCeoInbox(app.orchestrator);
    assert.deepEqual(allRes, { ok: true, archivedCount: 1, unreadCount: 1 });
    assert.equal(app.db.db.prepare("SELECT status FROM ceo_inbox WHERE id = ?").get(freshRoutine2.id).status, "archived");
    assert.equal(app.db.db.prepare("SELECT status FROM ceo_inbox WHERE id = ?").get(oldUrgent.id).status, "unread");
    assert.equal(
      app.db.db.prepare("SELECT status FROM ceo_inbox WHERE id = ?").get(alreadyProcessed.id).status,
      "processed"
    );

    // 4d. runCeoDailyBriefing automatically archives >24h routine unread items before digesting fresh ones
    const staleForBriefing = app.db.addCeoInboxItem({
      fromRole: "doc-auditor",
      priority: "routine",
      title: "日报前过期常规项",
      summary: "超过 24 小时应先自动归档",
    });
    const freshForBriefing = app.db.addCeoInboxItem({
      fromRole: "doc-auditor",
      priority: "routine",
      title: "今日待汇总项",
      summary: "应进入日报并标 processed",
    });
    app.db.db.prepare("UPDATE ceo_inbox SET created_at = ? WHERE id = ?").run(staleIso, staleForBriefing.id);

    const briefRes = await app.orchestrator.runCeoDailyBriefing();
    assert.equal(briefRes.skipped, false);
    assert.equal(
      app.db.db.prepare("SELECT status FROM ceo_inbox WHERE id = ?").get(staleForBriefing.id).status,
      "archived"
    );
    assert.equal(
      app.db.db.prepare("SELECT status FROM ceo_inbox WHERE id = ?").get(freshForBriefing.id).status,
      "processed"
    );
    assert.equal(app.db.db.prepare("SELECT status FROM ceo_inbox WHERE id = ?").get(oldUrgent.id).status, "processed");
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("6. Persistent trigger_last_fired cooldowns across restarts and T2 async/barrier tasks skip ceo_inbox", async () => {
  const { base, companyDir, app } = makeTempCompany();
  const role = { id: "doc-auditor", circuitBreaker: { cooldownSec: 30 } };
  const trig = { id: "distill-company-memory", intervalSec: 3600 };
  const dbKey = `trigger_last_fired:${role.id}:${trig.id}`;
  const t0 = 1_760_000_000_000;

  let app2 = null;
  try {
    // --- Persist trigger_last_fired across CircuitBreaker/app restarts ---
    assert.equal(app.circuitBreaker.canFireTrigger(role, trig, { now: t0 }), true);
    assert.equal(app.db.getSchedulerState(dbKey), String(t0));
    app.close();

    app2 = createCompanyApp({ companyDir, startBackground: false });
    const events = [];
    app2.orchestrator.on("sse", (ev) => events.push(ev));

    // Fresh instance after restart must still honor persisted trigger_last_fired
    assert.equal(app2.circuitBreaker.canFireTrigger(role, trig, { now: t0 + 10_000 }), false);
    assert.equal(app2.circuitBreaker.canFireTrigger(role, trig, { now: t0 + 3_599_000 }), false);

    // After interval elapses, fires and updates DB timestamp
    const tNext = t0 + 3_600_000;
    assert.equal(app2.circuitBreaker.canFireTrigger(role, trig, { now: tNext }), true);
    assert.equal(app2.db.getSchedulerState(dbKey), String(tNext));

    // ignoreCooldown:true bypasses cooldown AND writes updated timestamp back to DB
    const tManual = tNext + 5_000;
    assert.equal(app2.circuitBreaker.canFireTrigger(role, trig, { now: tManual, ignoreCooldown: true }), true);
    assert.equal(app2.db.getSchedulerState(dbKey), String(tManual));

    const freshCb = new CircuitBreaker({ db: app2.db });
    assert.equal(freshCb.canFireTrigger(role, trig, { now: tManual + 10_000 }), false);

    // --- T2 routine async/barrier tasks skip ceo_inbox; CEO or hasUrgent still write ---
    // 1) T2 async delegation with wakeCaller:true -> wakes caller, broadcasts task_completed(inboxItemId:null), NO ceo_inbox
    const t2Async = await app2.orchestrator.delegateTask({
      fromRole: "ops-lead",
      toRole: "doc-auditor",
      title: "T2 常规异步子任务",
      description: "检查常规文档并回传 Lead",
      async: true,
      wakeCaller: true,
    });
    await waitFor(
      () => {
        const t = app2.db.getTask(t2Async.taskId);
        const cbTask = app2.db.listTasks(20).find((x) => x.parent_id === t2Async.taskId && x.assigned_to === "ops-lead");
        return t?.status === "done" && cbTask?.status === "done" && app2.orchestrator.getActiveWork().count === 0;
      },
      { label: "T2 async task and caller callback settled" }
    );
    assert.equal(app2.db.listCeoInbox({ limit: 50 }).length, 0);
    assert.equal(events.some((e) => e.type === "ceo_inbox_updated"), false);
    const t2CompletedEv = events.find((e) => e.type === "task_completed" && e.data?.taskId === t2Async.taskId);
    assert.ok(t2CompletedEv);
    assert.equal(t2CompletedEv.data.inboxItemId, null);

    // 2) T2 barrier task -> completes barrier without writing ceo_inbox
    const barrier = app2.orchestrator.createBarrier({
      callerRole: "ops-lead",
      title: "T2 并行子批次",
      expectedCount: 1,
    });
    const t2BarrierTask = await app2.orchestrator.delegateTask({
      fromRole: "ops-lead",
      toRole: "doc-auditor",
      title: "T2 Barrier 子任务",
      description: "执行并行检查",
      barrierId: barrier.id,
      async: true,
    });
    app2.orchestrator.sealBarrier(barrier.id, { expectedCount: 1 });
    await waitFor(
      () => {
        const b = app2.db.getBarrier(barrier.id);
        return b && (b.status === "completed" || b.status === "triggered") && app2.orchestrator.getActiveWork().count === 0;
      },
      { label: "T2 barrier settled" }
    );
    assert.equal(app2.db.listCeoInbox({ limit: 50 }).length, 0);
    const t2BarrierEv = events.find((e) => e.type === "task_completed" && e.data?.taskId === t2BarrierTask.taskId);
    assert.ok(t2BarrierEv);
    assert.equal(t2BarrierEv.data.inboxItemId, null);

    // 3) CEO routine async delegation -> writes routine ceo_inbox + broadcasts ceo_inbox_updated
    const ceoAsync = await app2.orchestrator.delegateTask({
      fromRole: "ceo",
      toRole: "ops-lead",
      title: "CEO 常规异步派单",
      description: "同步进度汇总",
      async: true,
      wakeCaller: false,
    });
    await waitFor(
      () => app2.db.getTask(ceoAsync.taskId)?.status === "done" && app2.orchestrator.getActiveWork().count === 0,
      { label: "CEO async task settled" }
    );
    const ceoInboxAfterCeo = app2.db.listCeoInbox({ limit: 50 });
    assert.equal(ceoInboxAfterCeo.length, 1);
    assert.equal(ceoInboxAfterCeo[0].task_id, ceoAsync.taskId);
    assert.equal(ceoInboxAfterCeo[0].priority, "routine");
    const ceoCompletedEv = events.find((e) => e.type === "task_completed" && e.data?.taskId === ceoAsync.taskId);
    assert.equal(ceoCompletedEv?.data?.inboxItemId, ceoInboxAfterCeo[0].id);

    // 4) T2 async delegation with hasUrgent -> still escalates to ceo_inbox as urgent
    const t2Urgent = await app2.orchestrator.delegateTask({
      fromRole: "ops-lead",
      toRole: "doc-auditor",
      title: "T2 紧急升级异步任务",
      description: "触发紧急升级 __SIMULATE_URGENT__",
      async: true,
      wakeCaller: false,
    });
    await waitFor(
      () => app2.db.getTask(t2Urgent.taskId)?.status === "done" && app2.orchestrator.getActiveWork().count === 0,
      { label: "T2 urgent async task settled" }
    );
    const inboxAfterUrgent = app2.db.listCeoInbox({ limit: 50 });
    const urgentItem = inboxAfterUrgent.find((i) => i.task_id === t2Urgent.taskId);
    assert.ok(urgentItem);
    assert.equal(urgentItem.priority, "urgent");
    assert.ok(events.some((e) => e.type === "ceo_inbox_updated" && e.data?.id === urgentItem.id));
    const t2UrgentEv = events.find((e) => e.type === "task_completed" && e.data?.taskId === t2Urgent.taskId);
    assert.equal(t2UrgentEv?.data?.inboxItemId, urgentItem.id);
  } finally {
    if (app2) app2.close();
    else app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
