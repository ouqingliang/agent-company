import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCompanyApp } from "../src/server.mjs";
import { sendOwnerMessageToRole } from "../src/core/ceo-ops.mjs";
import {
  DEFAULT_HARNESS_CONFIG,
  SessionIdleConsolidator,
  defaultExtractFacts,
  isCorrectionSignal,
  normalizeHarnessConfig,
} from "../src/core/harness-sleeptime.mjs";
import { MemoryStore } from "../src/memory/memory-store.mjs";
import { CompanyDatabase } from "../src/storage/database.mjs";

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStores(t, harness = {}) {
  const dir = makeTempDir(t, "harness-sleep-");
  const companyDir = path.join(dir, "co");
  fs.mkdirSync(companyDir, { recursive: true });
  const db = new CompanyDatabase(path.join(companyDir, "runtime", "company.db"), { cleanupInterrupted: false });
  const memoryStore = new MemoryStore(path.join(companyDir, "memory"), {
    companyDir,
    companyConfig: { harness },
    ftsDbPath: path.join(companyDir, "runtime", "memory-fts.sqlite"),
  });
  t.after(() => {
    memoryStore.close();
    db.close();
  });
  return { dir, companyDir, db, memoryStore };
}

test("HT-1. normalizeHarnessConfig bounds invalid values and respects enabled=false no-schedule", (t) => {
  const normalized = normalizeHarnessConfig({
    enabled: "yes",
    idleDebounceMinutes: -5,
    minNewMessages: 0,
    relapseMinFeedback: 2.9,
    relapseRateThreshold: 1.5,
    telemetryLookbackDays: -1,
    maxRulesPerFeedback: 0,
    relapseOutcomes: [" Relapse ", "", "RELAPSE", "Corrected"],
  });
  assert.equal(normalized.enabled, DEFAULT_HARNESS_CONFIG.enabled);
  assert.equal(normalized.idleDebounceMinutes, DEFAULT_HARNESS_CONFIG.idleDebounceMinutes);
  assert.equal(normalized.minNewMessages, DEFAULT_HARNESS_CONFIG.minNewMessages);
  assert.equal(normalized.relapseMinFeedback, 2);
  assert.equal(normalized.relapseRateThreshold, DEFAULT_HARNESS_CONFIG.relapseRateThreshold);
  assert.equal(normalized.telemetryLookbackDays, DEFAULT_HARNESS_CONFIG.telemetryLookbackDays);
  assert.equal(normalized.maxRulesPerFeedback, DEFAULT_HARNESS_CONFIG.maxRulesPerFeedback);
  assert.deepEqual(normalized.relapseOutcomes, ["relapse", "corrected"]);

  const { db, memoryStore } = makeStores(t);
  let called = 0;
  const consolidator = new SessionIdleConsolidator({
    db,
    memoryStore,
    getConfig: () => ({ enabled: false, idleDebounceMinutes: 0.0005 }),
    extractFactsFn: async () => {
      called++;
      return [];
    },
  });
  t.after(() => consolidator.destroy());

  const res = consolidator.schedule("ceo", "sess-disabled");
  assert.equal(res.scheduled, false);
  assert.equal(res.reason, "disabled");
  assert.equal(consolidator.pendingCount(), 0);
  assert.equal(called, 0);
});

test("HT-2. Idle debounce cancels prior timer on new message and fires once after quiet window", async (t) => {
  const { db, memoryStore } = makeStores(t);
  const flushed = [];
  const consolidator = new SessionIdleConsolidator({
    db,
    memoryStore,
    getConfig: () => ({ enabled: true, idleDebounceMinutes: 0.001, minNewMessages: 1 }), // 60ms
    now: () => 1_700_000_000_000,
    onComplete: (res) => flushed.push(res),
  });
  t.after(() => consolidator.destroy());

  db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-a", content: "以后汇报直接给结论" });
  const s1 = consolidator.schedule("ceo", "sess-a");
  assert.equal(s1.scheduled, true);
  assert.equal(consolidator.pendingCount(), 1);

  await delay(30);
  assert.equal(flushed.length, 0, "Timer must not fire before debounce expires");

  // Second message cancels first timer and resets countdown.
  db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-a", content: "不要再写长篇背景" });
  const s2 = consolidator.schedule("ceo", "sess-a");
  assert.equal(s2.scheduled, true);
  assert.equal(consolidator.pendingCount(), 1);

  await delay(40);
  assert.equal(flushed.length, 0, "Previous timer must have been cancelled and rescheduled");

  await delay(60);
  assert.equal(flushed.length, 1, "Rescheduled timer must flush once after quiet window");
  assert.equal(flushed[0].processedMessages, 2);
  assert.equal(consolidator.pendingCount(), 0);
});

test("HT-3. Monotonic cursor strictly skips old messages and never advances when extraction/upsert fails", async (t) => {
  const { db, memoryStore } = makeStores(t);
  const seenIds = [];
  let shouldFail = false;

  const consolidator = new SessionIdleConsolidator({
    db,
    memoryStore,
    getConfig: () => ({ enabled: true, idleDebounceMinutes: 1, minNewMessages: 1 }),
    now: () => 1_700_000_100_000,
    extractFactsFn: async ({ messages }) => {
      seenIds.push(messages.map((m) => m.id));
      if (shouldFail) throw new Error("transient extractor failure");
      return messages.map((m) => ({
        topic: "prefs",
        subject: "owner",
        factKey: `msg-${m.id}`,
        content: m.content,
      }));
    },
  });
  t.after(() => consolidator.destroy());

  const m1 = db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-c", content: "规则一" });
  const m2 = db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-c", content: "规则二" });

  const r1 = await consolidator.flushSession("ceo", "sess-c");
  assert.equal(r1.skipped, false);
  assert.equal(r1.cursorFrom, 0);
  assert.equal(r1.cursorTo, m2.id);
  assert.deepEqual(seenIds[0], [m1.id, m2.id]);

  // No new messages -> skipped, cursor unchanged, extractor NOT called.
  const rEmpty = await consolidator.flushSession("ceo", "sess-c");
  assert.equal(rEmpty.skipped, true);
  assert.equal(seenIds.length, 1);

  // New message with failing extractor -> cursor MUST NOT advance!
  const m3 = db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-c", content: "规则三" });
  shouldFail = true;
  await assert.rejects(() => consolidator.flushSession("ceo", "sess-c"), /transient extractor failure/);
  assert.equal(consolidator.getSessionCursor("ceo", "sess-c"), m2.id);

  // Retry succeeds -> processes ONLY m3 (never re-scans m1/m2) and advances cursor to m3.
  shouldFail = false;
  const rRetry = await consolidator.flushSession("ceo", "sess-c");
  assert.equal(rRetry.cursorFrom, m2.id);
  assert.equal(rRetry.cursorTo, m3.id);
  assert.deepEqual(seenIds.at(-1), [m3.id]);
});

test("HT-4. Sleep-time upsertFact covers ADD / NOOP / UPDATE / INVALIDATE with sourceRef traceability", async (t) => {
  const { db, memoryStore } = makeStores(t);
  let tick = 1_700_000_200_000;
  let script = [];
  const consolidator = new SessionIdleConsolidator({
    db,
    memoryStore,
    getConfig: () => ({ enabled: true, idleDebounceMinutes: 1, minNewMessages: 1 }),
    now: () => tick,
    extractFactsFn: async () => script,
  });
  t.after(() => consolidator.destroy());

  // ADD
  db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-f", content: "m1" });
  script = [{ topic: "style", subject: "reply", factKey: "length", content: "short", sourceRef: "sess-f#1" }];
  const rAdd = await consolidator.flushSession("ceo", "sess-f");
  assert.equal(rAdd.facts[0].action, "ADD");

  // NOOP
  tick += 1000;
  db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-f", content: "m2" });
  script = [{ topic: "style", subject: "reply", factKey: "length", content: "short", sourceRef: "sess-f#2" }];
  const rNoop = await consolidator.flushSession("ceo", "sess-f");
  assert.equal(rNoop.facts[0].action, "NOOP");

  // UPDATE (soft supersede)
  tick += 1000;
  db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-f", content: "m3" });
  script = [{ topic: "style", subject: "reply", factKey: "length", content: "one-liner", sourceRef: "sess-f#3" }];
  const rUpd = await consolidator.flushSession("ceo", "sess-f");
  assert.equal(rUpd.facts[0].action, "UPDATE");
  assert.equal(rUpd.facts[0].fact.source_ref, "sess-f#3");
  assert.equal(rUpd.facts[0].supersededId, rAdd.facts[0].fact.id);

  // INVALIDATE (soft invalidation, history preserved)
  tick += 1000;
  db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-f", content: "m4" });
  script = [{ topic: "style", subject: "reply", factKey: "length", content: "", action: "INVALIDATE", sourceRef: "sess-f#4" }];
  const rInv = await consolidator.flushSession("ceo", "sess-f");
  assert.equal(rInv.facts[0].action, "INVALIDATE");
  assert.equal(memoryStore.listFacts({ topic: "style", status: "active" }).length, 0);
  assert.equal(memoryStore.listFacts({ topic: "style", includeHistory: true }).length, 2);

  // Default deterministic extractor recognizes preference, revoke, and skips noise acks.
  const extracted = defaultExtractFacts(
    [
      { id: 1, content: "收到" },
      { id: 2, content: "以后统一用简洁表格" },
      { id: 3, content: "取消 统一用简洁表格" },
    ],
    { channel: "ceo", sessionId: "sess-f", projectSlug: "alpha" }
  );
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0].sourceRef, "session:sess-f#msg:2");
  assert.equal(extracted[1].action, "INVALIDATE");
  assert.equal(isCorrectionSignal("为什么还在用废话汇报？"), true);
  assert.equal(isCorrectionSignal("没问题，收到"), false);
});

test("HT-5 & HT-6. Correction links relapse feedback idempotently and flags retirementCandidates only past external thresholds", async (t) => {
  const nowMs = 1_700_001_000_000;
  const harness = {
    enabled: true,
    idleDebounceMinutes: 1,
    minNewMessages: 1,
    relapseMinFeedback: 3,
    relapseRateThreshold: 0.5,
    telemetryLookbackDays: 7,
    maxRulesPerFeedback: 5,
    relapseOutcomes: ["relapse", "corrected"],
  };
  const { db, memoryStore } = makeStores(t, harness);

  // Seed 3 runs & mounted rules.
  for (let i = 1; i <= 3; i++) {
    const runId = `run-${i}`;
    db.createRun({
      id: runId,
      roleId: "ceo",
      sessionId: "sess-r",
      triggerType: "owner_chat",
      runtime: "mock",
      model: "mock",
      promptPreview: "p",
    });
    db.db.prepare("UPDATE runs SET started_at = ? WHERE id = ?").run(new Date(nowMs - i * 1000).toISOString(), runId);
    memoryStore.recordRuleMount({ ruleId: "weak-text-rule", runId, roleId: "ceo", projectSlug: "alpha", mountedAt: nowMs - i * 1000 });
    memoryStore.recordRuleMount({ ruleId: "solid-rule", runId, roleId: "ceo", projectSlug: "alpha", mountedAt: nowMs - i * 1000 });
  }

  const consolidator = new SessionIdleConsolidator({
    db,
    memoryStore,
    getConfig: () => harness,
    now: () => nowMs,
  });
  t.after(() => consolidator.destroy());

  // 1st & 2nd corrections -> below relapseMinFeedback (3) -> NO retirementCandidates yet.
  const c1 = db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-r", content: "不对，怎么还在说黑话废话" });
  const c2 = db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-r", content: "不要再反问我，直接做完" });
  const res1 = await consolidator.flushSession("ceo", "sess-r", { roleId: "ceo", projectSlug: "alpha" });
  assert.equal(res1.corrections, 2);
  assert.equal(res1.relapsesRecorded, 4);

  // Idempotency check: re-recording exact same canonical feedbackEventId (e.g. from patrol) MUST NOT duplicate rows or increment counts.
  const fbId1 = `owner_msg:db:${c1.id}`;
  memoryStore.recordRuleFeedback({ ruleId: "weak-text-rule", runId: "run-1", roleId: "ceo", projectSlug: "alpha", outcome: "relapse", feedbackEventId: fbId1 });
  const beforeThreshold = memoryStore.getRuleTelemetry({
    ruleId: "weak-text-rule",
    sinceMs: nowMs - 7 * 86_400_000,
    relapseMinFeedback: harness.relapseMinFeedback,
    relapseRateThreshold: harness.relapseRateThreshold,
  });
  assert.equal(beforeThreshold.totalFeedback, 2);
  assert.equal(beforeThreshold.relapseCount, 2);
  assert.equal(beforeThreshold.retirementCandidates.length, 0, "Must not falsely flag below relapseMinFeedback");

  // 3rd correction pushes feedbackCount to 3 (3/3 relapse = 100% >= 50%) -> triggers retirementCandidates!
  db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-r", content: "为什么又没看原件，太浪费了" });
  await consolidator.flushSession("ceo", "sess-r", { roleId: "ceo", projectSlug: "alpha" });
  // Mark solid-rule's 3 feedback events as passed on a separate rule check.
  const solidFb = memoryStore.recordRuleFeedback({ ruleId: "solid-rule", runId: "run-9", roleId: "ceo", projectSlug: "alpha", outcome: "passed", feedbackEventId: "ok-1", mountedAt: nowMs });
  assert.equal(solidFb.outcome, "passed");

  const report = memoryStore.getRuleTelemetry({
    sinceMs: nowMs - 7 * 86_400_000,
    relapseMinFeedback: harness.relapseMinFeedback,
    relapseRateThreshold: harness.relapseRateThreshold,
  });
  const weakCandidate = report.retirementCandidates.find((r) => r.ruleId === "weak-text-rule");
  assert.ok(weakCandidate, "Expected weak-text-rule in retirementCandidates");
  assert.equal(weakCandidate.feedbackCount, 3);
  assert.equal(weakCandidate.relapseCount, 3);
  assert.equal(weakCandidate.feedbackRelapseRate, 1);
  assert.equal(weakCandidate.thresholdBasis.relapseMinFeedback, 3);
  assert.equal(weakCandidate.thresholdBasis.relapseRateThreshold, 0.5);
  assert.match(weakCandidate.recommendation, /淘汰并升格为代码硬门禁/);

  // solid-rule has 4 feedbacks (3 relapse + 1 passed = 75%), weak-text-rule has 3 (3 relapse = 100%).
  const minFour = memoryStore.getRuleTelemetry({
    sinceMs: nowMs - 7 * 86_400_000,
    relapseMinFeedback: 4,
    relapseRateThreshold: 0.5,
  });
  assert.deepEqual(minFour.retirementCandidates.map((r) => r.ruleId), ["solid-rule"]);

  // Raising threshold above 4 feedbacks never false-positives on lower counts.
  const strict = memoryStore.getRuleTelemetry({
    sinceMs: nowMs - 7 * 86_400_000,
    relapseMinFeedback: 5,
    relapseRateThreshold: 0.5,
  });
  assert.equal(strict.retirementCandidates.length, 0);
  void c2;
});

test("HT-7 & HT-8. app.close()/destroy() clears timers cleanly and sendOwnerMessageToRole schedules debounce without blocking", async (t) => {
  const baseDir = makeTempDir(t, "harness-app-");
  const companyDir = path.join(baseDir, "hq");
  const cwd = path.join(companyDir, "workspaces", "ceo");
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(
    path.join(companyDir, "company.json"),
    JSON.stringify({
      name: "Test Co",
      harness: { enabled: true, idleDebounceMinutes: 60, minNewMessages: 1 },
    }),
    "utf8"
  );

  const app = createCompanyApp({ companyDir, startBackground: false });
  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock", defaultDir: cwd });
  t.mock.method(app.orchestrator, "executeRoleRun", async (opts) => ({
    runId: "run-mock-1",
    sessionId: "p-1",
    roleSessionId: opts.sessionId,
    text: "已办完",
  }));

  await sendOwnerMessageToRole(app.orchestrator, "ceo", "以后默认用短句汇报", { cwd });
  assert.equal(app.orchestrator.idleConsolidator.pendingCount(), 1, "sendOwnerMessageToRole must schedule idle debounce");

  // Graceful close clears all pending timers with zero handle leaks.
  await app.close();
  assert.equal(app.orchestrator.idleConsolidator.pendingCount(), 0);
  assert.equal(app.orchestrator.idleConsolidator.disposed, true);
  assert.equal(app.orchestrator.idleConsolidator.schedule("ceo", "sess-after-close").scheduled, false);
});

test("HT-9. single-mount rule still accumulates repeated owner corrections across idle flushes", async (t) => {
  const nowMs = Date.parse("2026-12-28T09:00:00.000Z");
  const harness = {
    enabled: true,
    idleDebounceMinutes: 1,
    minNewMessages: 1,
    relapseMinFeedback: 3,
    relapseRateThreshold: 0.5,
    telemetryLookbackDays: 7,
    maxRulesPerFeedback: 5,
    relapseOutcomes: ["relapse"],
  };
  const { db, memoryStore } = makeStores(t, harness);
  db.createRun({
    id: "run-single",
    roleId: "ceo",
    sessionId: "sess-single",
    triggerType: "owner_chat",
    runtime: "mock",
    model: "mock",
    promptPreview: "p",
  });
  db.db.prepare("UPDATE runs SET started_at = ? WHERE id = ?").run(new Date(nowMs - 1000).toISOString(), "run-single");
  memoryStore.recordRuleMount({ ruleId: "sticky-weak-rule", runId: "run-single", roleId: "ceo", projectSlug: "beta", mountedAt: nowMs - 1000 });

  const consolidator = new SessionIdleConsolidator({
    db,
    memoryStore,
    getConfig: () => harness,
    now: () => nowMs,
  });
  t.after(() => consolidator.destroy());

  for (let i = 1; i <= 3; i++) {
    db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-single", content: `第${i}次纠偏：不对，不要再漏检` });
    await consolidator.flushSession("ceo", "sess-single", { roleId: "ceo", projectSlug: "beta" });
  }

  const report = memoryStore.getRuleTelemetry({
    ruleId: "sticky-weak-rule",
    sinceMs: nowMs - 7 * 86_400_000,
    relapseMinFeedback: 3,
    relapseRateThreshold: 0.5,
  });
  assert.equal(report.totalFeedback, 3);
  assert.equal(report.relapseCount, 3);
  assert.equal(report.retirementCandidates.length, 1);
  assert.equal(report.retirementCandidates[0].ruleId, "sticky-weak-rule");
});

test("HT-10. in-flight flush drains follow-up triggers on both success and failure paths", async (t) => {
  const nowMs = Date.parse("2026-12-28T09:00:00.000Z");
  const harness = { enabled: true, idleDebounceMinutes: 1, minNewMessages: 1 };
  const { db, memoryStore } = makeStores(t, harness);

  let releaseFirst;
  let calls = 0;
  let failFirst = false;
  const seenMsgCounts = [];
  const errors = [];
  const consolidator = new SessionIdleConsolidator({
    db,
    memoryStore,
    getConfig: () => harness,
    now: () => nowMs,
    onError: (err) => errors.push(err),
    extractFactsFn: async ({ messages }) => {
      calls++;
      seenMsgCounts.push(messages.length);
      if (calls === 1) {
        await new Promise((resolve) => { releaseFirst = resolve; });
        if (failFirst) throw new Error("first flush failed");
      }
      return [];
    },
  });
  t.after(() => consolidator.destroy());

  // Success path: msg A starts flush; while in flight, msg B arrives and triggers flush -> drained after A.
  db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-f", content: "消息 A" });
  const pA = consolidator.flushSession("ceo", "sess-f");
  const mB = db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-f", content: "消息 B" });
  const pB = consolidator.flushSession("ceo", "sess-f");
  assert.equal(pB, pA);
  await new Promise((r) => setTimeout(r, 10));
  releaseFirst();
  const res = await pA;
  assert.equal(calls, 2);
  assert.deepEqual(seenMsgCounts, [1, 1], "follow-up flush must read only msg B after A advances cursor");
  assert.equal(res.cursorTo, mB.id);
  assert.equal(consolidator.getSessionCursor("ceo", "sess-f"), mB.id);

  // Failure path: msg C fails; while in flight, msg D arrives and triggers flush -> D still runs after C fails.
  calls = 0;
  failFirst = true;
  db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-f", content: "消息 C" });
  const pC = consolidator.flushSession("ceo", "sess-f");
  const mD = db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-f", content: "消息 D" });
  consolidator.flushSession("ceo", "sess-f");
  await new Promise((r) => setTimeout(r, 10));
  releaseFirst();
  await assert.rejects(() => pC, /first flush failed/);
  assert.equal(calls, 2);
  assert.equal(consolidator.getSessionCursor("ceo", "sess-f"), mD.id);
  assert.equal(errors.length, 0);
});

test("HT-11. dual-connection recordRuleFeedback atomicity & explicit id preserves A, B, deduplicates second A", async (t) => {
  const dir = makeTempDir(t, "harness-dual-");
  const memoryDir = path.join(dir, "memory");
  fs.mkdirSync(memoryDir, { recursive: true });
  const ftsDbPath = path.join(dir, "memory-fts.sqlite");
  const s1 = new MemoryStore(memoryDir, { companyDir: dir, ftsDbPath });
  const s2 = new MemoryStore(memoryDir, { companyDir: dir, ftsDbPath });
  t.after(() => { s1.close(); s2.close(); });

  const mount = s1.recordRuleMount({ ruleId: "rule-atomic", runId: "run-a", roleId: "ceo", projectSlug: "p", mountedAt: 1000 });

  // Explicit id path: A -> B -> A must preserve both A and B and deduplicate second A.
  const rA1 = s1.recordRuleFeedback({ id: mount.id, ruleId: "rule-atomic", runId: "run-a", outcome: "relapse", feedbackEventId: "owner_msg:db:10", mountedAt: 1001 });
  const rB = s2.recordRuleFeedback({ id: mount.id, ruleId: "rule-atomic", runId: "run-a", outcome: "relapse", feedbackEventId: "owner_msg:db:11", mountedAt: 1002 });
  const rA2 = s2.recordRuleFeedback({ id: mount.id, ruleId: "rule-atomic", runId: "run-a", outcome: "relapse", feedbackEventId: "owner_msg:db:10", mountedAt: 1003 });
  assert.notEqual(rA1.id, rB.id, "distinct feedback events must not overwrite each other");
  assert.equal(rA2.id, rA1.id, "duplicate feedbackEventId must return existing row");

  // Same event on dual connections must produce strictly 1 row; raw duplicate insert must hit UNIQUE index.
  const c1 = s1.recordRuleFeedback({ ruleId: "rule-atomic", runId: "run-b", outcome: "relapse", feedbackEventId: "owner_msg:db:12", mountedAt: 1004 });
  const c2 = s2.recordRuleFeedback({ ruleId: "rule-atomic", runId: "run-b", outcome: "relapse", feedbackEventId: "owner_msg:db:12", mountedAt: 1005 });
  assert.equal(c1.id, c2.id);
  // Empty string feedbackEventId must not overwrite an existing non-empty feedback_event_id or its outcome.
  const afterEmpty = s2.recordRuleFeedback({ id: rA1.id, ruleId: "rule-atomic", runId: "run-a", outcome: "passed", feedbackEventId: "   ", mountedAt: 1006 });
  assert.equal(afterEmpty.feedback_event_id, "owner_msg:db:10");
  assert.equal(afterEmpty.outcome, "relapse");
  assert.throws(
    () => s2._openDb().prepare(
      "INSERT INTO rule_telemetry (id, rule_id, run_id, role_id, project_slug, mounted_at, outcome, feedback_event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run("dup-id", "rule-atomic", "run-b", "ceo", "p", 1007, "relapse", "owner_msg:db:12"),
    /UNIQUE constraint failed/
  );

  const report = s1.getRuleTelemetry({ ruleId: "rule-atomic", relapseMinFeedback: 3, relapseRateThreshold: 0.5 });
  assert.equal(report.totalFeedback, 3);
  assert.equal(report.relapseCount, 3);
  assert.equal(report.retirementCandidates.length, 1);
});

test("HT-12. _listRecentSessionRunIds error propagates and does NOT advance monotonic cursor", async (t) => {
  const nowMs = Date.parse("2026-12-28T09:00:00.000Z");
  const harness = { enabled: true, idleDebounceMinutes: 1, minNewMessages: 1 };
  const { db, memoryStore } = makeStores(t, harness);

  db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-err", content: "不对，又漏检了" });
  const consolidator = new SessionIdleConsolidator({
    db,
    memoryStore,
    getConfig: () => harness,
    now: () => nowMs,
  });
  t.after(() => consolidator.destroy());

  const origPrepare = db.db.prepare.bind(db.db);
  db.db.prepare = (sql, ...args) => {
    if (String(sql).includes("SELECT id FROM runs")) {
      throw new Error("SQLITE_BUSY: database is locked");
    }
    return origPrepare(sql, ...args);
  };
  await assert.rejects(() => consolidator.flushSession("ceo", "sess-err"), /SQLITE_BUSY/);
  assert.equal(consolidator.getSessionCursor("ceo", "sess-err"), 0, "cursor must not advance when run lookup fails");

  // Recovery succeeds and advances cursor cleanly.
  db.db.prepare = origPrepare;
  const ok = await consolidator.flushSession("ceo", "sess-err");
  assert.equal(ok.skipped, false);
  assert.ok(ok.cursorTo > 0);
});

test("HT-13. cross-session and pre-mount corrections never falsely blame unrelated mounted rules", async (t) => {
  const nowMs = Date.parse("2026-12-28T10:00:00.000Z");
  const mountMs = nowMs - 60_000;
  const beforeMountMs = nowMs - 120_000;
  const harness = {
    enabled: true,
    idleDebounceMinutes: 1,
    minNewMessages: 1,
    relapseMinFeedback: 1,
    relapseRateThreshold: 0.4,
    telemetryLookbackDays: 7,
    maxRulesPerFeedback: 5,
    relapseOutcomes: ["relapse"],
  };
  const { db, memoryStore } = makeStores(t, harness);

  db.createRun({
    id: "run-alpha-1",
    roleId: "ceo",
    sessionId: "sess-alpha",
    triggerType: "owner_chat",
    runtime: "mock",
    model: "mock",
    promptPreview: "p",
  });
  db.db.prepare("UPDATE runs SET started_at = ? WHERE id = ?").run(new Date(mountMs).toISOString(), "run-alpha-1");
  memoryStore.recordRuleMount({ ruleId: "skill-alpha", runId: "run-alpha-1", roleId: "ceo", projectSlug: "alpha", mountedAt: mountMs });

  const consolidator = new SessionIdleConsolidator({
    db,
    memoryStore,
    getConfig: () => harness,
    now: () => nowMs,
  });
  t.after(() => consolidator.destroy());

  // 1) Cross-session correction in sess-beta (same role & project) must NOT blame skill-alpha.
  db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-beta", content: "不对，怎么又出错了" });
  const rBeta = await consolidator.flushSession("ceo", "sess-beta", { roleId: "ceo", projectSlug: "alpha" });
  assert.equal(rBeta.relapsesRecorded, 0);

  // 2) Pre-mount correction in sess-alpha must NOT blame skill-alpha.
  const preMsg = db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-alpha", content: "为什么又慢了" });
  db.db.prepare("UPDATE messages SET created_at = ? WHERE id = ?").run(new Date(beforeMountMs).toISOString(), preMsg.id);
  const rPre = await consolidator.flushSession("ceo", "sess-alpha", { roleId: "ceo", projectSlug: "alpha" });
  assert.equal(rPre.relapsesRecorded, 0);

  // Explicit empty runIds scope must return [] instead of falling back to role/project.
  assert.deepEqual(memoryStore.listRecentMountedRules({ roleId: "ceo", projectSlug: "alpha", runIds: [], sinceMs: nowMs - 86_400_000 }), []);

  // Verify skill-alpha stayed cleanly 'mounted' with 0 relapses.
  const tel = memoryStore.getRuleTelemetry({ ruleId: "skill-alpha", relapseMinFeedback: 1, relapseRateThreshold: 0.4 });
  assert.equal(tel.totalMounts, 1);
  assert.equal(tel.totalFeedback, 0);
  assert.equal(tel.relapseCount, 0);
  assert.equal(tel.retirementCandidates.length, 0);

  // 3) After a NEW unrelated run in the same session (which did NOT mount skill-alpha),
  //    subsequent corrections must NOT blame the older mount in that session.
  const newerRunMs = nowMs + 10_000;
  db.createRun({
    id: "run-alpha-2",
    roleId: "ceo",
    sessionId: "sess-alpha",
    triggerType: "owner_chat",
    runtime: "mock",
    model: "mock",
    promptPreview: "unrelated",
  });
  db.db.prepare("UPDATE runs SET started_at = ? WHERE id = ?").run(new Date(newerRunMs).toISOString(), "run-alpha-2");
  const laterMsg = db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: "sess-alpha", content: "为什么又在另一件事上出错了" });
  db.db.prepare("UPDATE messages SET created_at = ? WHERE id = ?").run(new Date(newerRunMs + 1000).toISOString(), laterMsg.id);
  const rLater = await consolidator.flushSession("ceo", "sess-alpha", { roleId: "ceo", projectSlug: "alpha" });
  assert.equal(rLater.relapsesRecorded, 0);
  const telAfter = memoryStore.getRuleTelemetry({ ruleId: "skill-alpha", relapseMinFeedback: 1, relapseRateThreshold: 0.4 });
  assert.equal(telAfter.totalMounts, 1);
  assert.equal(telAfter.totalFeedback, 0);
  assert.equal(telAfter.relapseCount, 0);
});
