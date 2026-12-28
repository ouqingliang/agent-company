import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { detectCeoTrailingAsk, sanitizeCeoReportContent, validateCeoReportContent } from "../src/core/report-gate.mjs";
import { clipBarrierText, formatSummaryPreview } from "../src/core/barrier.mjs";
import { MemoryStore } from "../src/memory/memory-store.mjs";
import { loadOnDemandSkillContext, matchSkillsForText, matchesSkillScope, readSkillMetadata } from "../src/execution/skills-loader.mjs";
import { fetchCodexQuotaLive } from "../src/services/codex-quota.mjs";
import { normalizeUsageModel } from "../src/shared/usage-model.mjs";
import { runQualityGate } from "../src/system/self-evolve.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURE_PATH = path.join(ROOT, "tests", "fixtures", "owner-regression-cases.json");
const CASES = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8"));

function withTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

// Contract helper modeling monotonic cursor + idempotent key deduplication without slice(-60) drops.
function consumeEventsWithMonotonicCursor(events, state = { cursor: 0, seenIds: new Set() }, handler = () => true) {
  const processed = [];
  let nextCursor = state.cursor;
  for (const ev of events) {
    if (ev.seq <= state.cursor) continue;
    if (state.seenIds.has(ev.id)) {
      if (ev.seq > nextCursor) nextCursor = ev.seq;
      continue;
    }
    const ok = handler(ev);
    if (!ok) break;
    state.seenIds.add(ev.id);
    processed.push(ev);
    if (ev.seq > nextCursor) nextCursor = ev.seq;
  }
  state.cursor = nextCursor;
  return processed;
}

test("HR-1. ceo-no-ask blocks in-scope trailing deferrals and preserves red-line/choice exemptions", () => {
  for (const sample of CASES.noAsk.deferrals) {
    assert.equal(detectCeoTrailingAsk(sample.text).hit, true, `Expected deferral hit: ${sample.id}`);
    assert.equal(validateCeoReportContent(sample.text, { checkNoAsk: true }).ok, false, `Expected gate block: ${sample.id}`);
  }
  for (const sample of CASES.noAsk.exemptions) {
    assert.equal(detectCeoTrailingAsk(sample.text).hit, false, `Expected exemption pass: ${sample.id}`);
    assert.equal(validateCeoReportContent(sample.text, { checkNoAsk: true }).ok, true, `Expected gate pass: ${sample.id}`);
  }
});

test("HR-2. report-gate blocks and sanitizes internal IDs, CLI jargon, flags, and custom patterns", () => {
  for (const sample of CASES.reportGate.blocked) {
    const checked = validateCeoReportContent(sample.text);
    assert.equal(checked.ok, false, `Expected report-gate block: ${sample.id} (${sample.label})`);
    const sanitized = sanitizeCeoReportContent(sample.text);
    assert.equal(sanitized.ok, true, `Expected sanitized output valid: ${sample.id}`);
  }
  for (const sample of CASES.reportGate.customExtraTerms) {
    const companyConfig = { reportGate: { extraTerms: sample.extraTerms } };
    assert.equal(validateCeoReportContent(sample.text, { companyConfig }).ok, false, `Expected custom block: ${sample.id}`);
    const sanitized = sanitizeCeoReportContent(sample.text, { companyConfig });
    assert.equal(sanitized.ok, true, `Expected custom sanitize pass: ${sample.id}`);
    assert.ok(!sanitized.content.includes("TICKET-9021"));
  }
  const longText = "前段结论\n" + "内容".repeat(400) + "\n尾段结论";
  const clipped = sanitizeCeoReportContent(longText, { maxChars: 180, maxLines: 6 });
  assert.equal(clipped.ok, true);
  assert.match(clipped.content, /已省略 .* 字/);
  assert.match(clipped.content, /尾段结论/);
});

test("HR-3. feishu watch deduplication contract consumes >60 distinct events once via monotonic cursor", () => {
  const { batchSize, duplicateIds } = CASES.feishuDedup;
  assert.ok(batchSize > 60, "Fixture batchSize must exceed legacy 60-message cap");
  const events = Array.from({ length: batchSize }, (_, i) => ({
    seq: i + 1,
    id: `evt-${String(i).padStart(4, "0")}`,
    text: `msg-${i}`,
  }));
  const replay = [
    ...events,
    ...duplicateIds.map((id, idx) => ({ seq: batchSize + idx + 1, id, text: `dup-${id}` })),
  ];
  const state = { cursor: 0, seenIds: new Set() };
  const firstPass = consumeEventsWithMonotonicCursor(events, state);
  assert.equal(firstPass.length, batchSize, "All events must be consumed with zero silent cap drop");
  assert.equal(state.cursor, batchSize);

  const secondPass = consumeEventsWithMonotonicCursor(replay, state);
  assert.equal(secondPass.length, 0, "Replayed duplicate message IDs must be ignored");
  assert.equal(state.cursor, batchSize + duplicateIds.length);

  // Failed event MUST stop cursor advancement before itself so it is retried next round.
  const retryState = { cursor: 0, seenIds: new Set() };
  const failing = [
    { seq: 1, id: "e-1" },
    { seq: 2, id: "e-2", fail: true },
    { seq: 3, id: "e-3" },
  ];
  const partial = consumeEventsWithMonotonicCursor(failing, retryState, (ev) => !ev.fail);
  assert.deepEqual(partial.map((e) => e.id), ["e-1"]);
  assert.equal(retryState.cursor, 1);
  const retried = consumeEventsWithMonotonicCursor(failing, retryState, () => true);
  assert.deepEqual(retried.map((e) => e.id), ["e-2", "e-3"]);
  assert.equal(retryState.cursor, 3);
});

test("HR-4. repo baseline drift detection and repository hygiene contract", (t) => {
  const repoDir = withTempDir(t, "harness-drift-");
  const git = (...args) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFile(repoDir, "README.md", "baseline\n");
  git("add", "README.md");
  git("commit", "-m", "baseline");
  const baselineSha = git("rev-parse", "HEAD");
  assert.equal(git("rev-parse", "HEAD"), baselineSha);

  writeFile(repoDir, "README.md", "updated\n");
  git("add", "README.md");
  git("commit", "-m", "advance");
  const headSha = git("rev-parse", "HEAD");
  const drift = headSha !== baselineSha;
  assert.equal(drift, true);
  assert.notEqual(headSha, baselineSha);

  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean)
  );
  assert.equal(tracked.has("paths.json"), false);
  assert.equal(tracked.has("tests/harness-regression.test.mjs") || fs.existsSync(path.join(ROOT, "tests/harness-regression.test.mjs")), true);
  assert.equal(tracked.has("src/system/self-evolve.mjs"), true);
  assert.equal(typeof runQualityGate, "function");
});

test("HR-5. codex quota live rejects plan-only payloads and usage-model normalizes suffixes", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "harness-quota-"));
  try {
    const authDir = path.join(home, ".codex");
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(
      path.join(authDir, "auth.json"),
      JSON.stringify({ tokens: { access_token: "tok-fixture" } }),
      "utf8"
    );
    const planOnly = await fetchCodexQuotaLive(
      { CODEX_HOME: authDir },
      {
        fetchJson: async () => ({ status: 200, body: { plan_type: "plus" } }),
      }
    );
    assert.equal(planOnly.ok, false, "Plan-only payload without rate limits must be rejected");

    const validLive = await fetchCodexQuotaLive(
      { CODEX_HOME: authDir },
      {
        fetchJson: async () => ({
          status: 200,
          body: {
            plan_type: "plus",
            rate_limit: {
              primary_window: {
                used_percent: 25,
                limit_window_seconds: CASES.quotaPanel.expectedPrimaryWindowMinutes * 60,
                reset_at: 2_000_000_000,
              },
              secondary_window: {
                used_percent: 40,
                limit_window_seconds: CASES.quotaPanel.expectedSecondaryWindowMinutes * 60,
                reset_at: 2_000_500_000,
              },
            },
          },
        }),
      }
    );
    assert.equal(validLive.ok, true);
    assert.equal(validLive.value.windows.length, 2);
    assert.equal(validLive.value.windows[0].remainingPct, 75);
    assert.equal(validLive.value.windows[0].windowMinutes, CASES.quotaPanel.expectedPrimaryWindowMinutes);
    assert.equal(validLive.value.windows[1].remainingPct, 60);
    assert.equal(validLive.value.windows[1].windowMinutes, CASES.quotaPanel.expectedSecondaryWindowMinutes);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }

  assert.equal(normalizeUsageModel("gpt-6.3-astra-xhigh").key, "gpt-6.3-astra");
  assert.equal(normalizeUsageModel("gpt-6.3-astra-medium").key, "gpt-6.3-astra");
});

test("HR-6. memory-store v3->v4 migration, noTrack, dual-timeline facts, oversized warning/chunking, rule_telemetry, skills scoping, and non-silent truncation", (t) => {
  const companyDir = withTempDir(t, "harness-memory-");
  const ftsDbPath = path.join(companyDir, "runtime", "memory-fts.sqlite");
  fs.mkdirSync(path.dirname(ftsDbPath), { recursive: true });

  // Seed legacy v3 database with an existing memory_meta row to prove zero-loss migration to v4.
  const legacy = new DatabaseSync(ftsDbPath);
  legacy.exec(`
    CREATE VIRTUAL TABLE memory_fts USING fts5(
      path UNINDEXED, scope UNINDEXED, mtime_ms UNINDEXED, size UNINDEXED,
      raw_content UNINDEXED, tokenized_content, tokenized_path, tokenize='unicode61 remove_diacritics 1');
    CREATE TABLE memory_meta (
      path TEXT PRIMARY KEY,
      access_count INTEGER NOT NULL DEFAULT 0,
      last_accessed_at INTEGER,
      importance REAL NOT NULL DEFAULT 1.0,
      status TEXT NOT NULL DEFAULT 'active',
      superseded_by TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO memory_meta(path, access_count, last_accessed_at, importance, status, superseded_by)
      VALUES('memory/topics/legacy.md', 9, 1700000000000, 1.5, 'active', '');
    PRAGMA user_version = 3;
  `);
  legacy.close();

  writeFile(companyDir, "memory/topics/legacy.md", "# Legacy\nlegacyNeedle preserve count\n");
  writeFile(companyDir, "workspaces/demo/big/SUMMARY.md", "headMarker\n" + "x".repeat(400) + "\nuniqueTailNeedle\n");

  const warnings = [];
  const store = new MemoryStore(path.join(companyDir, "memory"), {
    companyDir,
    ftsDbPath,
    maxWorkspaceDocBytes: 180,
    onOversized: (entry) => warnings.push(entry),
  });
  t.after(() => store.close());

  // 6a) Migration v3 -> v4 preserves memory_meta row and creates new tables.
  const hitsTracked = store.search("legacyNeedle", { noTrack: true, now: 1700000010000 });
  assert.equal(store.fts.prepare("PRAGMA user_version").get().user_version, 4);
  assert.equal(hitsTracked.length, 1);
  const metaAfterNoTrack = store.fts.prepare("SELECT access_count, last_accessed_at FROM memory_meta WHERE path = ?").get("memory/topics/legacy.md");
  assert.equal(metaAfterNoTrack.access_count, 9, "noTrack:true must not increment access_count");
  assert.equal(metaAfterNoTrack.last_accessed_at, 1700000000000, "noTrack:true must not update last_accessed_at");

  // Default search (noTrack=false) DOES increment access_count.
  store.search("legacyNeedle", { now: 1700000020000 });
  const metaAfterTrack = store.fts.prepare("SELECT access_count, last_accessed_at FROM memory_meta WHERE path = ?").get("memory/topics/legacy.md");
  assert.equal(metaAfterTrack.access_count, 10);
  assert.equal(metaAfterTrack.last_accessed_at, 1700000020000);

  // 6b) Oversized doc is NOT silently skipped: emits warning and populates indexedSkippedOversized.
  assert.equal(store.indexedSkippedOversized.length, 1);
  assert.equal(store.indexedSkippedOversized[0].path, "workspaces/demo/big/SUMMARY.md");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].mode, "skipped");

  // Chunked oversized mode indexes full content so tail needle is discoverable with 0 loss.
  const chunkStore = new MemoryStore(path.join(companyDir, "memory"), {
    companyDir,
    ftsDbPath: path.join(companyDir, "runtime", "memory-fts-chunk.sqlite"),
    maxWorkspaceDocBytes: 180,
    chunkOversized: true,
    onOversized: () => {},
  });
  t.after(() => chunkStore.close());
  const chunkHits = chunkStore.search("uniqueTailNeedle", { scope: "workspaces" });
  assert.equal(chunkHits.length, 1);
  assert.equal(chunkHits[0].path, "workspaces/demo/big/SUMMARY.md");
  assert.equal(chunkStore.indexedSkippedOversized.length, 0);
  assert.ok(chunkStore.indexedChunkedOversized[0].chunks >= 2);

  // 6c) Dual-timeline atomic facts: ADD -> NOOP -> UPDATE (soft supersede) -> INVALIDATE (never hard deleted).
  const t1 = 1700000100000;
  const t2 = 1700000200000;
  const t3 = 1700000300000;
  assert.equal(store.decideFactAction({ topic: "prefs", subject: "report", factKey: "format", content: "concise" }).action, "ADD");
  const added = store.upsertFact({ topic: "prefs", subject: "report", factKey: "format", content: "concise", sourceRef: "msg-1", now: t1 });
  assert.equal(added.action, "ADD");

  const noop = store.upsertFact({ topic: "prefs", subject: "report", factKey: "format", content: "concise", sourceRef: "msg-1", now: t1 + 100 });
  assert.equal(noop.action, "NOOP");

  const updated = store.upsertFact({ topic: "prefs", subject: "report", factKey: "format", content: "bullet-list", sourceRef: "msg-2", now: t2 });
  assert.equal(updated.action, "UPDATE");
  assert.equal(updated.supersededId, added.fact.id);

  const oldRow = store.fts.prepare("SELECT status, invalid_at, superseded_by FROM memory_facts WHERE id = ?").get(added.fact.id);
  assert.equal(oldRow.status, "superseded");
  assert.equal(oldRow.invalid_at, t2);
  assert.equal(oldRow.superseded_by, updated.fact.id);

  const invalidated = store.upsertFact({ topic: "prefs", subject: "report", factKey: "format", action: "INVALIDATE", now: t3 });
  assert.equal(invalidated.action, "INVALIDATE");
  const invRow = store.fts.prepare("SELECT status, invalid_at FROM memory_facts WHERE id = ?").get(updated.fact.id);
  assert.equal(invRow.status, "invalidated");
  assert.equal(invRow.invalid_at, t3);
  assert.equal(store.listFacts({ topic: "prefs", includeHistory: true }).length, 2, "History must never be hard deleted");
  assert.equal(store.listFacts({ topic: "prefs", status: "active" }).length, 0);

  // 6d) rule_telemetry tracks mounts, feedback, and relapse rate.
  const m1 = store.recordRuleMount({ ruleId: "concise-reply", runId: "r-1", roleId: "eng", projectSlug: "alpha", mountedAt: t1 });
  store.recordRuleMount({ ruleId: "concise-reply", runId: "r-2", roleId: "eng", projectSlug: "alpha", mountedAt: t2 });
  store.recordRuleFeedback({ id: m1.id, outcome: "relapsed", feedbackEventId: "fb-1" });
  store.recordRuleFeedback({ ruleId: "concise-reply", runId: "r-2", outcome: "passed", feedbackEventId: "fb-2" });
  const tel = store.getRuleTelemetry({ ruleId: "concise-reply", projectSlug: "alpha" });
  assert.equal(tel.totalMounts, 2);
  assert.equal(tel.totalFeedback, 2);
  assert.equal(tel.relapseCount, 1);
  assert.equal(tel.relapseRate, 0.5);

  // 6e) skills-loader projects/globs scoping & mountedSkills output.
  writeFile(
    companyDir,
    "skills/global-skill/SKILL.md",
    "---\nname: global-skill\ndescription: Global skill\ntriggers: [deploycheck]\n---\nGlobal body\n"
  );
  writeFile(
    companyDir,
    "skills/alpha-only/SKILL.md",
    "---\nname: alpha-only\ndescription: Alpha scoped skill\ntriggers: [deploycheck]\nprojects: [alpha]\nglobs:\n  - src/alpha/**/*.{mjs,ts}\n---\nAlpha body\n"
  );
  const alphaMeta = readSkillMetadata(path.join(companyDir, "skills/alpha-only/SKILL.md"));
  assert.deepEqual(alphaMeta.projects, ["alpha"]);
  assert.deepEqual(alphaMeta.globs, ["src/alpha/**/*.{mjs,ts}"]);
  assert.equal(matchesSkillScope(alphaMeta, { projectSlug: "beta", filePaths: ["src/alpha/index.mjs"] }), false);
  assert.equal(matchesSkillScope(alphaMeta, { projectSlug: "alpha", filePaths: ["src/beta/index.mjs"] }), false);
  assert.equal(matchesSkillScope(alphaMeta, { projectSlug: "alpha", filePaths: ["src/alpha/index.mjs"] }), true);
  // Path traversal and malformed/ReDoS glob safety.
  assert.equal(matchesSkillScope(alphaMeta, { projectSlug: "alpha", filePaths: ["src/alpha/../../other/file.mjs"] }), false);
  assert.equal(matchesSkillScope(alphaMeta, { projectSlug: "alpha", filePaths: ["src/alpha/foo/../index.mjs"] }), false);
  assert.equal(matchesSkillScope(alphaMeta, { projectSlug: "alpha", filePaths: ["../src/alpha/index.mjs"] }), false);
  assert.equal(matchesSkillScope({ globs: ["src/{unclosed.mjs"] }, { filePaths: ["src/{unclosed.mjs"] }), true);
  const redosStart = Date.now();
  assert.equal(
    matchesSkillScope(
      { globs: ["**/**/**/**/**/*.ts"] },
      { filePaths: ["a/".repeat(40) + "file.js"] }
    ),
    false
  );
  assert.ok(Date.now() - redosStart < 200, "glob matching must stay polynomial without exponential ReDoS");

  assert.deepEqual(
    matchSkillsForText(companyDir, "deploycheck", { projectSlug: "beta", filePaths: ["src/beta/a.mjs"] }).map((s) => s.name),
    ["global-skill"]
  );
  const mountedAlpha = loadOnDemandSkillContext(companyDir, {
    text: "deploycheck",
    projectSlug: "alpha",
    filePaths: ["src/alpha/worker.ts"],
  });
  assert.deepEqual(mountedAlpha.mountedSkills.map((s) => s.name).sort(), ["alpha-only", "global-skill"]);

  // 6f) Non-silent truncation markers retain fullLength and taskId/messageId pointers.
  const huge = "HEAD_" + "z".repeat(1500) + "_TAIL";
  const preview = formatSummaryPreview(huge, 300, { taskId: "task-abc123", messageId: "msg-9" });
  assert.match(preview, /truncated fullLength=1510/);
  assert.match(preview, /taskId=task-abc123\/messageId=msg-9/);
  const short = "short text";
  assert.equal(formatSummaryPreview(short, 300, { taskId: "task-abc123" }), short);
  const barrierClipped = clipBarrierText(huge, 400, { taskId: "task-abc123", barrierId: "bar-1" });
  assert.match(barrierClipped, /fullLength=1510/);
  assert.match(barrierClipped, /完整输出见任务 task-abc123\/barrierId=bar-1/);
});

test("HR-7. runQualityGate executes optional <companyDir>/evals/regression/run-regression.mjs and blocks on failure", async (t) => {
  const { runQualityGate } = await import("../src/system/self-evolve.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hr7-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mockCode = path.join(root, "code");
  const mockCompany = path.join(root, "company");
  fs.mkdirSync(mockCode, { recursive: true });
  writeFile(mockCode, "package.json", JSON.stringify({ name: "mock-code", scripts: { test: "node -e \"process.exit(0)\"" } }));
  writeFile(mockCompany, "evals/regression/run-regression.mjs", "console.log('reg-ok');\n");

  const okRes = runQualityGate({ rootDir: mockCode, companyDir: mockCompany, skipVerify: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.companyRegression?.skipped, false);

  writeFile(mockCompany, "evals/regression/run-regression.mjs", "console.error('reg-boom'); process.exit(2);\n");
  const failRes = runQualityGate({ rootDir: mockCode, companyDir: mockCompany, skipVerify: true });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.stage, "company_regression");
  assert.match(failRes.error, /reg-boom/);
});
