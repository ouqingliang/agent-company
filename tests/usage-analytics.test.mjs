import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createCompanyApp } from "../src/server.mjs";
import { CompanyDatabase } from "../src/storage/database.mjs";
import {
  aggregateUsage,
  queryUsageFromDb,
  toUsageDateKey,
  toUsageHourKey,
  USAGE_HOURLY_MAX_DAYS,
  USAGE_ROLLUP_SCHEMA_VERSION,
} from "../src/core/usage-analytics.mjs";
import { formatBaseModelLabel, normalizeBaseModelKey, normalizeUsageModel } from "../src/shared/usage-model.mjs";

function makeRow(overrides) {
  return {
    rowid: overrides.rowid ?? 1,
    id: overrides.id ?? `run-${overrides.rowid ?? 1}`,
    role_id: overrides.role_id ?? "platform-dev",
    session_id: overrides.session_id ?? "",
    runtime: overrides.runtime ?? "antigravity-cli",
    model: overrides.model ?? "gemini-4-neon-high",
    status: overrides.status ?? "completed",
    input_tokens: overrides.input_tokens ?? 0,
    cache_read_tokens: overrides.cache_read_tokens === undefined ? null : overrides.cache_read_tokens,
    output_tokens: overrides.output_tokens ?? 0,
    token_accounting: overrides.token_accounting ?? (overrides.runtime === "codex" ? "cumulative" : "delta"),
    duration_ms: overrides.duration_ms ?? 1000,
    started_at: overrides.started_at ?? "2026-12-15T02:00:00.000Z",
  };
}

test("usage model normalizer merges thinking suffixes without collapsing distinct models", () => {
  for (const variant of ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-minimal", "gemini-4-neon-none", "gemini-4-neon-max", "gemini-4-neon"]) {
    assert.deepEqual(normalizeUsageModel(variant), {
      key: "gemini-4-neon",
      label: "Gemini 4 Neon",
      raw: variant,
    });
  }
  assert.equal(normalizeBaseModelKey("gemini-helium-high"), "gemini-helium");
  assert.equal(formatBaseModelLabel("gemini-helium-high"), "Gemini Helium");
  assert.equal(normalizeBaseModelKey("gemini-4-hydrogen-high"), "gemini-4-hydrogen");
  assert.equal(formatBaseModelLabel("gemini-4-hydrogen"), "Gemini 4 Hydrogen");
  assert.equal(formatBaseModelLabel("gemini-4-carbon-high"), "Gemini 4 Carbon");

  // Orchestrator must NOT collapse into gemini-4-neon.
  assert.deepEqual(normalizeUsageModel("gemini-pro-orchestrator-neon"), {
    key: "gemini-pro-orchestrator-neon",
    label: "Gemini Pro Orchestrator Neon",
    raw: "gemini-pro-orchestrator-neon",
  });

  // Historical GPT-6.2 models must stay intact (never rewritten to gpt-6.3-astra).
  assert.equal(normalizeBaseModelKey("gpt-6.2-sol"), "gpt-6.2-sol");
  assert.equal(formatBaseModelLabel("gpt-6.2-sol"), "GPT-6.2 Sol");
  assert.equal(normalizeBaseModelKey("gpt-6.2-astra"), "gpt-6.2-astra");
  assert.equal(formatBaseModelLabel("gpt-6.2-astra"), "GPT-6.2 Astra");
  assert.equal(formatBaseModelLabel("gpt-6.3-astra"), "GPT-6.3 Astra");
  assert.equal(formatBaseModelLabel("gpt-6-luna"), "GPT-6 Luna");
  assert.equal(formatBaseModelLabel("gpt-6.1-terra"), "GPT-6.1 Terra");
  assert.equal(formatBaseModelLabel("glm-5-1119"), "GLM-5 1119");
});

test("agy/pi delta rows sum directly with separate cache semantics and NULL cache ignored in hit rate", () => {
  const rows = [
    makeRow({ rowid: 1, runtime: "antigravity-cli", model: "gemini-4-neon-high", input_tokens: 100, cache_read_tokens: 900, output_tokens: 50, duration_ms: 2000 }),
    makeRow({ rowid: 2, runtime: "antigravity-cli", model: "gemini-4-neon-xhigh", input_tokens: 200, cache_read_tokens: null, output_tokens: 30, duration_ms: 3000 }),
    makeRow({ rowid: 3, runtime: "pi", model: "gemini-4-neon", input_tokens: 50, cache_read_tokens: null, output_tokens: 20, duration_ms: 1000 }),
    makeRow({ rowid: 4, runtime: "pi", model: "glm-5-1119", input_tokens: 400, cache_read_tokens: null, output_tokens: 100, duration_ms: 4000 }),
  ];

  const data = aggregateUsage(rows);
  assert.equal(data.summary.runs, 4);
  assert.equal(data.summary.uncachedInputTokens, 750);
  assert.equal(data.summary.cacheReadTokens, 900);
  assert.equal(data.summary.outputTokens, 200);
  assert.equal(data.summary.totalTokens, 1850);
  assert.equal(data.summary.durationMs, 10000);
  assert.equal(data.summary.avgDurationMs, 2500);
  // Only row 1 has cache_read_tokens != null: 900 / (100 + 900) = 0.9.
  assert.equal(data.summary.cacheCoveredRuns, 1);
  assert.ok(Math.abs(data.summary.cacheHitRate - 0.9) < 1e-9);

  // GLM has zero cache coverage -> cacheHitRate must be null (not 0).
  const glm = data.byModel.find((m) => m.key === "glm-5-1119");
  assert.equal(glm.cacheHitRate, null);
  assert.equal(glm.cacheCoveredRuns, 0);

  // Neon merges high/xhigh/base variants.
  const neon = data.byModel.find((m) => m.key === "gemini-4-neon");
  assert.equal(neon.runs, 3);
  assert.deepEqual(neon.variants, ["gemini-4-neon", "gemini-4-neon-high", "gemini-4-neon-xhigh"]);
  assert.ok(Math.abs(neon.cacheHitRate - 0.9) < 1e-9);
});

test("codex cumulative with session_id uses LAG dedup, reset detection, and subset cache semantics", () => {
  const rows = [
    // Session s1: step 1 -> step 2 -> reset -> step 4
    makeRow({ rowid: 1, runtime: "codex", session_id: "s1", model: "gpt-6.3-astra", input_tokens: 1000, cache_read_tokens: 800, output_tokens: 100, started_at: "2026-12-10T10:00:00.000Z" }),
    makeRow({ rowid: 2, runtime: "codex", session_id: "s1", model: "gpt-6.3-astra", input_tokens: 2500, cache_read_tokens: 2200, output_tokens: 180, started_at: "2026-12-11T10:00:00.000Z" }),
    // Zero row should not reset baseline.
    makeRow({ rowid: 3, runtime: "codex", session_id: "s1", model: "gpt-6.3-astra", input_tokens: 0, cache_read_tokens: null, output_tokens: 0, started_at: "2026-12-11T11:00:00.000Z" }),
    // Reset (curIn < prevIn)
    makeRow({ rowid: 4, runtime: "codex", session_id: "s1", model: "gpt-6.3-astra", input_tokens: 500, cache_read_tokens: 400, output_tokens: 40, started_at: "2026-12-12T10:00:00.000Z" }),
    // Untracked -> tracked transition in session s2: transition run excluded from cache hit denominator, next step uses diff.
    makeRow({ rowid: 5, runtime: "codex", session_id: "s2", model: "gpt-6.2-sol", input_tokens: 1000, cache_read_tokens: null, output_tokens: 50, started_at: "2026-12-12T12:00:00.000Z" }),
    makeRow({ rowid: 6, runtime: "codex", session_id: "s2", model: "gpt-6.2-sol", input_tokens: 1400, cache_read_tokens: 1200, output_tokens: 80, started_at: "2026-12-12T12:10:00.000Z" }),
    makeRow({ rowid: 7, runtime: "codex", session_id: "s2", model: "gpt-6.2-sol", input_tokens: 2400, cache_read_tokens: 2100, output_tokens: 120, started_at: "2026-12-12T12:20:00.000Z" }),
  ];

  const all = aggregateUsage(rows);
  assert.equal(all.meta.codexSessionResetCount, 1);
  // s1 total input: 1000 + 1500 + 0 + 500 = 3000; cache: 800 + 1400 + 400 = 2600; uncached: 400; out: 100 + 80 + 40 = 220
  // s2 total input: 1000 + 400 + 1000 = 2400; cache (only row 7 diff = 900): 900; uncached: 1500; out: 50 + 30 + 40 = 120
  assert.equal(all.summary.uncachedInputTokens + all.summary.cacheReadTokens, 5400);
  assert.equal(all.summary.cacheReadTokens, 3500);
  assert.equal(all.summary.outputTokens, 340);
  assert.equal(all.summary.cacheCoveredRuns, 4); // rows 1, 2, 4, 7

  // Deduplication must run BEFORE date filter: filtering to 2026-12-11 must yield s1's delta (1500), NOT 2500!
  const day2 = aggregateUsage(rows, { from: "2026-12-11", to: "2026-12-11" });
  assert.equal(day2.summary.uncachedInputTokens, 100);
  assert.equal(day2.summary.cacheReadTokens, 1400);
  assert.equal(day2.summary.outputTokens, 80);
  assert.equal(day2.summary.runs, 2);
});

test("legacy codex rows without session_id deduplicate interleaved chains instead of double counting", () => {
  const rows = [
    // Two concurrent chains A and B interleaved under same (role_id, model)
    makeRow({ rowid: 1, runtime: "codex", session_id: "", model: "gpt-6.2-sol", input_tokens: 1000, output_tokens: 100, started_at: "2026-12-01T01:00:00.000Z" }),
    makeRow({ rowid: 2, runtime: "codex", session_id: "", model: "gpt-6.2-sol", input_tokens: 500, output_tokens: 50, started_at: "2026-12-01T01:01:00.000Z" }),
    makeRow({ rowid: 3, runtime: "codex", session_id: "", model: "gpt-6.2-sol", input_tokens: 1600, output_tokens: 150, started_at: "2026-12-01T01:02:00.000Z" }),
    makeRow({ rowid: 4, runtime: "codex", session_id: "", model: "gpt-6.2-sol", input_tokens: 800, output_tokens: 90, started_at: "2026-12-01T01:03:00.000Z" }),
    makeRow({ rowid: 5, runtime: "codex", session_id: "", model: "gpt-6.2-sol", input_tokens: 0, output_tokens: 0, started_at: "2026-12-01T01:04:00.000Z" }),
  ];
  const data = aggregateUsage(rows);
  // Naive sum = 3900 in / 390 out. Monotonic chain match: A reaches 1600/150, B reaches 800/90 -> total 2400 in / 240 out across 2 chains!
  assert.equal(data.meta.naiveTotalInputTokens, 3900);
  assert.equal(data.summary.uncachedInputTokens, 2400);
  assert.equal(data.summary.outputTokens, 240);
  assert.equal(data.meta.legacyEstimatedChains, 2);
  assert.equal(data.meta.legacyEstimatedRuns, 4);
  assert.equal(data.meta.totalLegacyEstimatedRuns, 4);
});

test("multi-condition filtering, Shanghai timezone boundary, and full option universe", () => {
  assert.equal(toUsageDateKey("2026-12-19T16:30:00.000Z"), "2026-12-20"); // 00:30+08
  assert.equal(toUsageDateKey("2026-12-19T15:30:00.000Z"), "2026-12-19"); // 23:30+08

  const rows = [
    makeRow({ rowid: 1, role_id: "ceo", model: "gemini-4-neon-high", input_tokens: 100, output_tokens: 10, started_at: "2026-12-19T15:30:00.000Z" }),
    makeRow({ rowid: 2, role_id: "platform-dev", model: "gemini-helium-high", input_tokens: 300, output_tokens: 30, started_at: "2026-12-19T16:30:00.000Z" }),
    makeRow({ rowid: 3, role_id: "platform-dev", model: "gemini-4-neon-low", input_tokens: 500, output_tokens: 50, started_at: "2026-12-20T05:00:00.000Z" }),
  ];
  const roles = [
    { id: "ceo", name: "首席执行官", tier: 1, temporary: false, enabled: true },
    { id: "platform-dev", name: "平台研发工程师", tier: 3, temporary: false, enabled: true },
  ];

  const filtered = aggregateUsage(rows, {
    from: "2026-12-20",
    to: "2026-12-20",
    model: "gemini-helium-high",
    role: "platform-dev",
    roles,
  });

  assert.equal(filtered.timezone, "Asia/Shanghai");
  assert.equal(filtered.summary.runs, 1);
  assert.equal(filtered.summary.totalTokens, 330);
  assert.equal(filtered.byRole[0].name, "平台研发工程师");
  // Dropdown options must remain unfiltered so users can switch back.
  assert.equal(filtered.options.models.length, 2);
  assert.equal(filtered.options.roles.length, 2);

  // Invalid date throws 400.
  assert.throws(() => aggregateUsage(rows, { from: "2026-13-45" }), (err) => err.status === 400);
});

test("GET /api/usage respects auth guard, returns aggregated JSON, and serves shared module", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-test-"));
  const companyDir = path.join(tempDir, "company");
  fs.mkdirSync(companyDir, { recursive: true });
  fs.writeFileSync(path.join(companyDir, ".env.local"), "AGENT_COMPANY_AUTH_TOKEN=test-usage-token\n");
  fs.writeFileSync(path.join(companyDir, "company.json"), JSON.stringify({ name: "Usage Test Co" }));

  const prevToken = process.env.AGENT_COMPANY_AUTH_TOKEN;
  delete process.env.AGENT_COMPANY_AUTH_TOKEN;

  const app = createCompanyApp({
    companyDir,
    startBackground: false,
    dbPath: path.join(tempDir, "usage.db"),
  });
  t.after(() => {
    app.close();
    if (prevToken === undefined) delete process.env.AGENT_COMPANY_AUTH_TOKEN;
    else process.env.AGENT_COMPANY_AUTH_TOKEN = prevToken;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  app.registry.saveRole({
    id: "platform-dev",
    name: "平台研发工程师",
    tier: 3,
    runtime: "antigravity-cli",
    model: "gemini-helium-high",
    agentsMd: "test",
  });
  app.db.db.prepare(`
    INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at)
    VALUES (?, ?, ?, 'manual', ?, ?, 'completed', ?, ?, ?, ?, ?, ?)
  `).run("r1", "platform-dev", "s-agy", "antigravity-cli", "gemini-helium-high", 200, 1800, 50, "delta", 3000, "2026-12-20T04:00:00.000Z");

  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  const unauth = await fetch(`${base}/api/usage`);
  assert.equal(unauth.status, 401);

  const okRes = await fetch(`${base}/api/usage?model=gemini-helium`, {
    headers: { Authorization: "Bearer test-usage-token" },
  });
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.summary.runs, 1);
  assert.equal(body.summary.totalTokens, 2050);
  assert.equal(body.byModel[0].label, "Gemini Helium");
  assert.equal(body.byRole[0].name, "平台研发工程师");

  const badRes = await fetch(`${base}/api/usage?from=not-a-date`, {
    headers: { Authorization: "Bearer test-usage-token" },
  });
  assert.equal(badRes.status, 400);

  const badToRes = await fetch(`${base}/api/usage?to=2026-02-30`, {
    headers: { Authorization: "Bearer test-usage-token" },
  });
  assert.equal(badToRes.status, 400);

  app.orchestrator.workerTokens.set("worker-usage-token", { roleId: "platform-dev" });
  const workerRes = await fetch(`${base}/api/usage`, {
    headers: { Authorization: "Bearer worker-usage-token" },
  });
  assert.equal(workerRes.status, 403);

  const sharedRes = await fetch(`${base}/src/shared/usage-model.mjs`);
  assert.equal(sharedRes.status, 200);
  assert.deepEqual(
    Buffer.from(await sharedRes.arrayBuffer()),
    fs.readFileSync(path.resolve(import.meta.dirname, "../src/shared/usage-model.mjs"))
  );
});

test("codex delta rows apply subset cache semantics without double counting", () => {
  const rows = [
    makeRow({ rowid: 1, runtime: "codex", token_accounting: "delta", model: "gpt-6.3-astra", input_tokens: 1000, cache_read_tokens: 900, output_tokens: 80 }),
    makeRow({ rowid: 2, runtime: "codex", token_accounting: "delta", model: "gpt-6.3-astra", input_tokens: 500, cache_read_tokens: null, output_tokens: 20 }),
    makeRow({ rowid: 3, runtime: "codex", token_accounting: "delta", model: "gpt-6.3-astra", input_tokens: 200, cache_read_tokens: 250, output_tokens: 10 }),
  ];
  const data = aggregateUsage(rows);
  // Row 1: uncached=100, cache=900, out=80 (covered)
  // Row 2: uncached=500, cache=0, out=20 (not covered -> excluded from hit rate)
  // Row 3: clamped cache=200, uncached=0, out=10 (covered)
  assert.equal(data.summary.uncachedInputTokens, 600);
  assert.equal(data.summary.cacheReadTokens, 1100);
  assert.equal(data.summary.outputTokens, 110);
  assert.equal(data.summary.totalTokens, 1810);
  assert.equal(data.summary.cacheCoveredRuns, 2);
  assert.ok(Math.abs(data.summary.cacheHitRate - 1100 / 1200) < 1e-9);
});

test("codex cumulative mid-stream NULL cache clears baseline for both session_id and legacy chain", () => {
  const rows = [
    // With session_id: tracked -> NULL -> tracked
    makeRow({ rowid: 1, runtime: "codex", session_id: "s-gap", model: "gpt-6.3-astra", input_tokens: 1000, cache_read_tokens: 800, output_tokens: 100, started_at: "2026-12-10T01:00:00.000Z" }),
    makeRow({ rowid: 2, runtime: "codex", session_id: "s-gap", model: "gpt-6.3-astra", input_tokens: 2000, cache_read_tokens: null, output_tokens: 200, started_at: "2026-12-10T02:00:00.000Z" }),
    makeRow({ rowid: 3, runtime: "codex", session_id: "s-gap", model: "gpt-6.3-astra", input_tokens: 2500, cache_read_tokens: 2200, output_tokens: 250, started_at: "2026-12-10T03:00:00.000Z" }),
    makeRow({ rowid: 4, runtime: "codex", session_id: "s-gap", model: "gpt-6.3-astra", input_tokens: 3500, cache_read_tokens: 3100, output_tokens: 300, started_at: "2026-12-10T04:00:00.000Z" }),
    // Legacy without session_id: tracked -> NULL -> tracked
    makeRow({ rowid: 5, runtime: "codex", session_id: "", model: "gpt-6.2-sol", input_tokens: 1000, cache_read_tokens: 700, output_tokens: 50, started_at: "2026-12-01T01:00:00.000Z" }),
    makeRow({ rowid: 6, runtime: "codex", session_id: "", model: "gpt-6.2-sol", input_tokens: 1800, cache_read_tokens: null, output_tokens: 90, started_at: "2026-12-01T02:00:00.000Z" }),
    makeRow({ rowid: 7, runtime: "codex", session_id: "", model: "gpt-6.2-sol", input_tokens: 2300, cache_read_tokens: 2000, output_tokens: 120, started_at: "2026-12-01T03:00:00.000Z" }),
    makeRow({ rowid: 8, runtime: "codex", session_id: "", model: "gpt-6.2-sol", input_tokens: 3300, cache_read_tokens: 2900, output_tokens: 160, started_at: "2026-12-01T04:00:00.000Z" }),
  ];

  const data = aggregateUsage(rows);
  // Row 3 & row 7 must NOT borrow row 1 / row 5 cache baselines across the NULL gap (only rows 1, 4, 5, 8 are covered).
  assert.equal(data.summary.cacheCoveredRuns, 4);
  // s-gap cache: row1(800) + row4(900) = 1700; legacy cache: row5(700) + row8(900) = 1600
  assert.equal(data.summary.cacheReadTokens, 3300);
  // Total input = 3500 + 3300 = 6800
  assert.equal(data.summary.uncachedInputTokens + data.summary.cacheReadTokens, 6800);
  // Covered denom = row1(1000) + row4(1000) + row5(1000) + row8(1000) = 4000
  assert.ok(Math.abs(data.summary.cacheHitRate - 3300 / 4000) < 1e-9);
});

test("daily trend keeps the latest 366 days when span exceeds 366 days", () => {
  const rows = [
    makeRow({ rowid: 1, input_tokens: 100, output_tokens: 10, started_at: "2025-01-01T04:00:00.000Z" }),
    makeRow({ rowid: 2, input_tokens: 200, output_tokens: 20, started_at: "2026-12-21T04:00:00.000Z" }),
  ];
  const data = aggregateUsage(rows);
  assert.equal(data.daily.length, 366);
  assert.equal(data.daily[0].date, "2025-12-21");
  assert.equal(data.daily.at(-1).date, "2026-12-21");
  assert.equal(data.daily.at(-1).totalTokens, 220);
  // Summary still reflects all matching runs.
  assert.equal(data.summary.runs, 2);
});

function assertUsageEquivalent(actual, expected, label) {
  const stripMeta = (p) => {
    const { queryMs, generatedAt, cacheMode, ...restMeta } = p.meta;
    return {
      ...p,
      meta: restMeta,
    };
  };
  const a = stripMeta(actual);
  const b = stripMeta(expected);
  assert.deepEqual(a, b, `Mismatch for ${label}`);
}

test("toUsageHourKey respects Asia/Shanghai cross-day boundary and non-default timezones", () => {
  assert.equal(toUsageHourKey("2026-12-20T15:59:59.000Z"), "2026-12-20 23:00");
  assert.equal(toUsageHourKey("2026-12-20T16:00:00.000Z"), "2026-12-21 00:00");
  assert.equal(toUsageHourKey("2026-12-21T09:42:10.000Z"), "2026-12-21 17:00");
  assert.equal(toUsageHourKey("2026-12-21T09:42:10.000Z", "UTC"), "2026-12-21 09:00");
  assert.equal(toUsageHourKey("2026-12-21T00:15:00.000Z", "UTC"), "2026-12-21 00:00");
  assert.equal(toUsageHourKey("invalid-ts"), null);
});

test("granularity auto/hour/day resolution, 24h padding, multi-day continuity, and 14-day cap", () => {
  const rows = [
    makeRow({ rowid: 1, input_tokens: 100, output_tokens: 10, started_at: "2026-12-01T02:10:00.000Z" }),
    makeRow({ rowid: 2, input_tokens: 200, output_tokens: 20, started_at: "2026-12-19T16:05:00.000Z" }), // 2026-12-20 00:00 CST
    makeRow({ rowid: 3, input_tokens: 300, cache_read_tokens: 900, output_tokens: 30, started_at: "2026-12-21T09:30:00.000Z" }), // 2026-12-21 17:00 CST
  ];

  // Single day auto -> 24 hourly buckets (00:00..23:00)
  const single = aggregateUsage(rows, { from: "2026-12-21", to: "2026-12-21" });
  assert.equal(single.granularity, "hour");
  assert.equal(single.requestedGranularity, "auto");
  assert.equal(single.series.length, 24);
  assert.equal(single.hourly.length, 24);
  assert.equal(single.series[0].bucket, "2026-12-21 00:00");
  assert.equal(single.series[0].totalTokens, 0);
  assert.equal(single.series[17].bucket, "2026-12-21 17:00");
  assert.equal(single.series[17].rangeLabel, "2026-12-21 17:00 ~ 17:59");
  assert.equal(single.series[17].totalTokens, 1230);
  assert.equal(single.series[23].bucket, "2026-12-21 23:00");

  // 2-day span auto -> 48 continuous hours
  const twoDays = aggregateUsage(rows, { from: "2026-12-20", to: "2026-12-21" });
  assert.equal(twoDays.granularity, "hour");
  assert.equal(twoDays.series.length, 48);
  assert.equal(twoDays.series[0].totalTokens, 220);
  assert.equal(twoDays.series[41].totalTokens, 1230);

  // 3-day span auto -> 72 continuous hours
  const threeDays = aggregateUsage(rows, { from: "2026-12-19", to: "2026-12-21" });
  assert.equal(threeDays.granularity, "hour");
  assert.equal(threeDays.series.length, 72);

  // 4-day span auto -> daily
  const fourDays = aggregateUsage(rows, { from: "2026-12-18", to: "2026-12-21" });
  assert.equal(fourDays.granularity, "day");
  assert.equal(fourDays.series.length, 4);
  assert.equal(fourDays.hourly.length, 0);

  // Explicit granularity=hour over 21 days -> capped to latest 14 days (336 hours) with truncation notice
  const wideHour = aggregateUsage(rows, { from: "2026-12-01", to: "2026-12-21", granularity: "hour" });
  assert.equal(wideHour.granularity, "hour");
  assert.equal(wideHour.series.length, USAGE_HOURLY_MAX_DAYS * 24);
  assert.equal(wideHour.meta.seriesTruncated, true);
  assert.equal(wideHour.meta.seriesWindowStart, "2026-12-08");
  assert.equal(wideHour.meta.seriesWindowEnd, "2026-12-21");
  assert.ok(wideHour.meta.seriesNote.includes("14 天"));
  // Summary still covers full 21-day window
  assert.equal(wideHour.summary.runs, 3);

  // Invalid granularity throws 400
  assert.throws(() => aggregateUsage(rows, { granularity: "week" }), (err) => err.status === 400);
});

test("SQLite incremental rollup matches full aggregateUsage across syncs, running runs, resets, legacy chains, and rebuilds", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-rollup-"));
  const dbPath = path.join(tempDir, "rollup.db");
  const companyDb = new CompanyDatabase(dbPath, { cleanupInterrupted: false });
  t.after(() => {
    companyDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const insertRun = companyDb.db.prepare(`
    INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at)
    VALUES (?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const roles = [
    { id: "ceo", name: "首席执行官", tier: 1, temporary: false, enabled: true },
    { id: "platform-dev", name: "平台研发工程师", tier: 3, temporary: false, enabled: true },
    { id: "researcher", name: "研究员", tier: 3, temporary: false, enabled: true },
  ];
  const verifyAllParity = (extraOpts = []) => {
    const raw = companyDb.listRunsForUsage();
    const cases = [
      { label: "all", opts: { roles } },
      { label: "today-auto-hour", opts: { from: "2026-12-21", to: "2026-12-21", roles } },
      { label: "2d-auto-hour", opts: { from: "2026-12-20", to: "2026-12-21", roles } },
      { label: "wide-explicit-hour", opts: { from: "2026-12-01", to: "2026-12-21", granularity: "hour", roles } },
      { label: "model-filter", opts: { model: "gpt-6.3-astra", roles } },
      { label: "role-filter", opts: { role: "platform-dev", roles } },
      { label: "combined-filter", opts: { from: "2026-12-19", to: "2026-12-21", model: "gemini-4-neon", role: "ceo", roles } },
      { label: "utc-tz", opts: { timeZone: "UTC", from: "2026-12-20", to: "2026-12-21", roles } },
      { label: "ts-bound", opts: { from: "2026-12-20T16:00:00.000Z", to: "2026-12-21T10:00:00.000Z", roles } },
      { label: "invalid-date-filter", opts: { from: "2026-12-01", to: "2026-12-21", granularity: "day", roles } },
      ...extraOpts,
    ];
    for (const c of cases) {
      assertUsageEquivalent(companyDb.queryUsage(c.opts), aggregateUsage(raw, c.opts), c.label);
    }
  };

  // Batch 1: legacy codex without session_id + codex with session_id + agy/pi delta
  insertRun.run("r1", "platform-dev", "", "codex", "gpt-6.2-sol", "completed", 1000, 700, 80, "cumulative", 5000, "2026-12-01T01:00:00.000Z");
  insertRun.run("r2", "platform-dev", "", "codex", "gpt-6.2-sol", "completed", 600, 400, 40, "cumulative", 3000, "2026-12-01T01:05:00.000Z");
  insertRun.run("r3", "platform-dev", "sess-a", "codex", "gpt-6.3-astra-high", "completed", 2000, 1500, 120, "cumulative", 6000, "2026-12-19T15:30:00.000Z");
  insertRun.run("r4", "ceo", "sess-b", "antigravity-cli", "gemini-4-neon-high", "completed", 300, 2700, 90, "delta", 4000, "2026-12-19T16:30:00.000Z");

  // Cold build
  const cold = companyDb.queryUsage({ roles });
  assert.equal(cold.meta.cacheMode, "full-rebuild");
  // Warm hit
  const warm = companyDb.queryUsage({ roles });
  assert.equal(warm.meta.cacheMode, "incremental-hit");
  verifyAllParity();

  // Batch 2: incremental continuation of legacy chain, codex session baseline, NULL gap, and reset
  insertRun.run("r5", "platform-dev", "", "codex", "gpt-6.2-sol", "completed", 1500, 1100, 130, "cumulative", 4000, "2026-12-20T02:00:00.000Z"); // extends r1 legacy chain
  insertRun.run("r6", "platform-dev", "sess-a", "codex", "gpt-6.3-astra-high", "completed", 3500, 2900, 200, "cumulative", 7000, "2026-12-20T03:00:00.000Z"); // continues sess-a
  insertRun.run("r7", "platform-dev", "sess-a", "codex", "gpt-6.3-astra-low", "completed", 4000, null, 230, "cumulative", 2000, "2026-12-20T04:00:00.000Z"); // NULL cache gap
  insertRun.run("r8", "platform-dev", "sess-a", "codex", "gpt-6.3-astra", "completed", 4800, 4200, 280, "cumulative", 3000, "2026-12-20T05:00:00.000Z"); // post-gap
  insertRun.run("r9", "platform-dev", "sess-a", "codex", "gpt-6.3-astra", "completed", 900, 700, 50, "cumulative", 2500, "2026-12-21T01:00:00.000Z"); // reset!
  insertRun.run("r10", "ceo", "sess-c", "antigravity-cli", "gemini-4-neon-xhigh", "completed", 400, 3600, 100, "delta", 5000, "2026-12-21T09:10:00.000Z"); // 17:00 CST

  const inc = companyDb.queryUsage({ roles });
  assert.equal(inc.meta.cacheMode, "incremental-sync");
  assert.equal(inc.meta.codexSessionResetCount, 1);
  verifyAllParity();

  // Running run at 10:00Z + completed run after it at 10:05Z -> watermark holds before r11!
  insertRun.run("r11", "platform-dev", "sess-a", "codex", "gpt-6.3-astra", "running", 0, null, 0, "cumulative", 0, "2026-12-21T10:00:00.000Z");
  insertRun.run("r12", "researcher", "", "pi", "glm-5-1119", "completed", 500, null, 80, "delta", 1500, "2026-12-21T10:05:00.000Z");
  const withRunning = companyDb.queryUsage({ roles });
  assert.equal(withRunning.meta.cacheMode, "incremental-hit");
  assert.equal(withRunning.summary.runs, 12);
  verifyAllParity();

  // Quota switch changes model on running r11, then r11 finishes -> still incremental-sync (no full rebuild!)
  companyDb.setRunModel("r11", { runtime: "codex", model: "gpt-6.3-astra-medium" });
  companyDb.db.prepare(`
    UPDATE runs SET status = 'completed', input_tokens = 1400, cache_read_tokens = 1100, output_tokens = 90, duration_ms = 8000, ended_at = ?
    WHERE id = 'r11'
  `).run("2026-12-21T10:08:00.000Z");
  const settled = companyDb.queryUsage({ roles });
  assert.equal(settled.meta.cacheMode, "incremental-sync");
  verifyAllParity();

  // Historical backfill (older started_at) triggers automatic rebuild
  insertRun.run("r0", "researcher", "", "pi", "glm-5-1119", "completed", 250, null, 25, "delta", 900, "2026-11-30T23:00:00.000Z");
  const afterBackfill = companyDb.queryUsage({ roles });
  assert.equal(afterBackfill.meta.cacheMode, "full-rebuild");
  verifyAllParity();

  // Historical DELETE triggers automatic rebuild
  companyDb.db.prepare("DELETE FROM runs WHERE id = 'r5'").run();
  const afterDelete = companyDb.queryUsage({ roles });
  assert.equal(afterDelete.meta.cacheMode, "full-rebuild");
  verifyAllParity();

  // Historical UPDATE triggers automatic rebuild
  companyDb.db.prepare("UPDATE runs SET input_tokens = 1234 WHERE id = 'r4'").run();
  const afterUpdate = companyDb.queryUsage({ roles });
  assert.equal(afterUpdate.meta.cacheMode, "full-rebuild");
  verifyAllParity();

  // Dropping rollup tables and querying again rebuilds idempotently (and usage_run_deltas must not exist).
  assert.equal(
    companyDb.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_run_deltas'").get(),
    undefined
  );
  const legacyStateRow = companyDb.db.prepare("SELECT state_key FROM usage_codex_state WHERE kind='legacy' LIMIT 1").get();
  assert.ok(legacyStateRow);
  assert.ok(!legacyStateRow.state_key.includes("\0"));
  assert.deepEqual(JSON.parse(legacyStateRow.state_key), ["platform-dev", "gpt-6.2-sol"]);

  companyDb.db.exec("DROP TABLE usage_hourly_rollup; DROP TABLE usage_rollup_meta; DROP TABLE usage_codex_state;");
  const afterDrop = companyDb.queryUsage({ roles });
  assert.equal(afterDrop.meta.cacheMode, "full-rebuild");
  verifyAllParity();

  // VACUUM may renumber rowids -> watermark_run_id check handles it cleanly
  companyDb.db.exec("VACUUM;");
  const afterVacuum = companyDb.queryUsage({ roles });
  assert.ok(["incremental-hit", "full-rebuild"].includes(afterVacuum.meta.cacheMode));
  verifyAllParity();
});

test("GET /api/usage validates granularity parameter", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-gran-"));
  const companyDir = path.join(tempDir, "company");
  fs.mkdirSync(companyDir, { recursive: true });
  fs.writeFileSync(path.join(companyDir, ".env.local"), "AGENT_COMPANY_AUTH_TOKEN=test-gran-token\n");
  fs.writeFileSync(path.join(companyDir, "company.json"), JSON.stringify({ name: "Usage Gran Test" }));

  const prevToken = process.env.AGENT_COMPANY_AUTH_TOKEN;
  delete process.env.AGENT_COMPANY_AUTH_TOKEN;
  const app = createCompanyApp({ companyDir, startBackground: false, dbPath: path.join(tempDir, "gran.db") });
  t.after(() => {
    app.close();
    if (prevToken === undefined) delete process.env.AGENT_COMPANY_AUTH_TOKEN;
    else process.env.AGENT_COMPANY_AUTH_TOKEN = prevToken;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  app.db.db.prepare(`
    INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at)
    VALUES ('g1', 'platform-dev', 'sg1', 'manual', 'antigravity-cli', 'gemini-helium-high', 'completed', 100, 900, 50, 'delta', 2000, '2026-12-21T09:15:00.000Z')
  `).run();

  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const headers = { Authorization: "Bearer test-gran-token" };
  const base = `http://127.0.0.1:${port}`;

  const hourRes = await fetch(`${base}/api/usage?from=2026-12-21&to=2026-12-21&granularity=auto`, { headers });
  assert.equal(hourRes.status, 200);
  const hourBody = await hourRes.json();
  assert.equal(hourBody.granularity, "hour");
  assert.equal(hourBody.series.length, 24);
  assert.equal(hourBody.series[17].totalTokens, 1050);

  const dayRes = await fetch(`${base}/api/usage?from=2026-12-21&to=2026-12-21&granularity=day`, { headers });
  assert.equal(dayRes.status, 200);
  const dayBody = await dayRes.json();
  assert.equal(dayBody.granularity, "day");
  assert.equal(dayBody.series.length, 1);

  const badRes = await fetch(`${base}/api/usage?granularity=minute`, { headers });
  assert.equal(badRes.status, 400);
});

test("incremental rollup warm query is faster than full-table aggregateUsage on 5000 runs", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-perf-"));
  const companyDb = new CompanyDatabase(path.join(tempDir, "perf.db"), { cleanupInterrupted: false });
  t.after(() => {
    companyDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const insert = companyDb.db.prepare(`
    INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at)
    VALUES (?, ?, ?, 'manual', ?, ?, 'completed', ?, ?, ?, ?, ?, ?)
  `);
  const roles = ["ceo", "platform-dev", "platform-lead", "researcher", "qa-eng"];
  const models = ["gemini-4-neon-high", "gemini-helium-high", "gpt-6.3-astra", "glm-5-1119"];
  companyDb.db.exec("BEGIN");
  const startMs = Date.parse("2026-11-22T00:00:00.000Z");
  for (let i = 0; i < 5000; i += 1) {
    const role = roles[i % roles.length];
    const model = models[i % models.length];
    const isCodex = model.startsWith("gpt-");
    const ts = new Date(startMs + i * 500_000).toISOString();
    insert.run(
      `p-${i}`,
      role,
      isCodex ? `cs-${i % 25}` : `as-${i % 40}`,
      isCodex ? "codex" : "antigravity-cli",
      model,
      isCodex ? 1000 + (i % 500) * 100 : 500,
      isCodex ? 800 + (i % 500) * 80 : 1200,
      isCodex ? 50 + (i % 500) * 10 : 80,
      isCodex ? "cumulative" : "delta",
      1500 + (i % 10) * 300,
      ts
    );
  }
  companyDb.db.exec("COMMIT");

  // Prime rollup once
  const cold = companyDb.queryUsage({ from: "2026-12-20", to: "2026-12-20" });
  assert.equal(cold.meta.cacheMode, "full-rebuild");

  const filterOpts = { from: "2026-12-18", to: "2026-12-20", model: "gemini-4-neon" };
  const ref = aggregateUsage(companyDb.listRunsForUsage(), filterOpts);
  const warm = companyDb.queryUsage(filterOpts);
  assert.equal(warm.meta.cacheMode, "incremental-hit");
  assertUsageEquivalent(warm, ref, "perf-5000-parity");

  // Measure average warm vs full-scan
  const t0 = performance.now();
  for (let i = 0; i < 10; i += 1) aggregateUsage(companyDb.listRunsForUsage(), filterOpts);
  const oldAvgMs = (performance.now() - t0) / 10;

  const t1 = performance.now();
  for (let i = 0; i < 10; i += 1) companyDb.queryUsage(filterOpts);
  const newAvgMs = (performance.now() - t1) / 10;

  assert.ok(newAvgMs < oldAvgMs, `Expected warm rollup (${newAvgMs.toFixed(2)}ms) < full scan (${oldAvgMs.toFixed(2)}ms)`);
  assert.ok(newAvgMs < 10, `Expected warm filtered query < 10ms, got ${newAvgMs.toFixed(2)}ms`);
});

test("half-hour timezone (Asia/Kolkata) splits same UTC hour across local hours and days with 100% parity", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-ist-"));
  const companyDb = new CompanyDatabase(path.join(tempDir, "ist.db"), { cleanupInterrupted: false });
  t.after(() => {
    companyDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const insert = companyDb.db.prepare(`
    INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at)
    VALUES (?, 'platform-dev', ?, 'manual', 'antigravity-cli', 'gemini-4-neon-high', 'completed', ?, ?, ?, 'delta', 1000, ?)
  `);
  // Same UTC hour (18:xxZ), but Asia/Kolkata (+05:30) crosses both hour and date boundary!
  insert.run("k1", "sk1", 100, 400, 20, "2026-12-20T18:10:00.000Z"); // 2026-12-20 23:40 IST
  insert.run("k2", "sk1", 200, 800, 50, "2026-12-20T18:40:00.000Z"); // 2026-12-21 00:10 IST

  const opts = { timeZone: "Asia/Kolkata", from: "2026-12-20", to: "2026-12-21", granularity: "hour" };
  const actual = companyDb.queryUsage(opts);
  const expected = aggregateUsage(companyDb.listRunsForUsage(), opts);
  assertUsageEquivalent(actual, expected, "asia-kolkata-hour-day-split");
  assert.equal(actual.series[23].bucket, "2026-12-20 23:00");
  assert.equal(actual.series[23].totalTokens, 520);
  assert.equal(actual.series[24].bucket, "2026-12-21 00:00");
  assert.equal(actual.series[24].totalTokens, 1050);
});

test("non-default timezone preserves exact legacyWindowEnd for legacy Codex rows across day boundary", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-legacy-tz-"));
  const companyDb = new CompanyDatabase(path.join(tempDir, "legacy-tz.db"), { cleanupInterrupted: false });
  t.after(() => {
    companyDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  companyDb.db.prepare(`
    INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at)
    VALUES ('l1', 'platform-dev', '', 'manual', 'codex', 'gpt-6.2-sol', 'completed', 1000, 700, 80, 'cumulative', 2000, '2026-12-10T20:00:00.000Z')
  `).run();

  // In Asia/Shanghai it's 2026-12-11, in UTC it's 2026-12-10!
  const cst = companyDb.queryUsage({});
  assert.equal(cst.meta.legacyWindowEnd, "2026-12-11");

  const utc = companyDb.queryUsage({ timeZone: "UTC" });
  const utcRef = aggregateUsage(companyDb.listRunsForUsage(), { timeZone: "UTC" });
  assert.equal(utc.meta.legacyWindowEnd, "2026-12-10");
  assertUsageEquivalent(utc, utcRef, "utc-legacy-window-end");
});

test("dirty_rebuild race with earliestRunning before watermark rebuilds without nested transaction error or double count", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-race-"));
  const companyDb = new CompanyDatabase(path.join(tempDir, "race.db"), { cleanupInterrupted: false });
  t.after(() => {
    companyDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const insert = companyDb.db.prepare(`
    INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at)
    VALUES (?, 'platform-dev', ?, 'manual', 'codex', 'gpt-6.3-astra', ?, ?, ?, ?, 'cumulative', 1000, ?)
  `);
  insert.run("c1", "s1", "completed", 1000, 800, 50, "2026-12-20T01:00:00.000Z");
  insert.run("c2", "s1", "completed", 2000, 1700, 100, "2026-12-20T02:00:00.000Z");
  insert.run("c3", "s1", "completed", 3000, 2600, 150, "2026-12-20T03:00:00.000Z");
  companyDb.queryUsage({});

  // Simulate historical settled run flipped back to running while also appending a newer run
  companyDb.db.prepare("UPDATE runs SET status = 'running', input_tokens = 1200 WHERE id = 'c1'").run();
  insert.run("c4", "s1", "completed", 3600, 3100, 180, "2026-12-20T04:00:00.000Z");
  // Must NOT throw "cannot start a transaction within a transaction" and must match exact full calculation!
  const mid = companyDb.queryUsage({});
  assert.equal(mid.meta.cacheMode, "full-rebuild");
  assertUsageEquivalent(mid, aggregateUsage(companyDb.listRunsForUsage()), "dirty-rebuild-with-earliest-running");

  // Now c1 finishes -> settles cleanly with zero double count
  companyDb.db.prepare("UPDATE runs SET status = 'completed', input_tokens = 1500, cache_read_tokens = 1200, output_tokens = 70 WHERE id = 'c1'").run();
  const done = companyDb.queryUsage({});
  assert.equal(done.meta.cacheMode, "incremental-sync");
  assertUsageEquivalent(done, aggregateUsage(companyDb.listRunsForUsage()), "post-race-finish");
});

test("watermark_run_id non-max rowid after backfill, delete hole, VACUUM, and new insert stays collision-free", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-vacuum-"));
  const companyDb = new CompanyDatabase(path.join(tempDir, "vacuum.db"), { cleanupInterrupted: false });
  t.after(() => {
    companyDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const insert = companyDb.db.prepare(`
    INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at)
    VALUES (?, 'platform-dev', 'sv', 'manual', 'antigravity-cli', 'gemini-helium-high', 'completed', ?, ?, ?, 'delta', 1000, ?)
  `);
  insert.run("v-del1", 100, 200, 10, "2026-12-10T01:00:00.000Z");
  insert.run("v-del2", 100, 200, 10, "2026-12-10T02:00:00.000Z");
  insert.run("v-wm", 300, 600, 30, "2026-12-15T01:00:00.000Z");
  companyDb.queryUsage({});

  // Backfill older row so watermark_run_id ('v-wm') is NOT max rowid, create delete hole, VACUUM, insert newer run
  insert.run("v-backfill", 500, 1000, 50, "2026-12-05T01:00:00.000Z");
  companyDb.db.prepare("DELETE FROM runs WHERE id IN ('v-del1', 'v-del2')").run();
  companyDb.db.exec("VACUUM;");
  insert.run("v-new", 700, 1400, 70, "2026-12-20T01:00:00.000Z");

  const actual = companyDb.queryUsage({});
  const expected = aggregateUsage(companyDb.listRunsForUsage());
  assert.equal(actual.summary.runs, 3);
  assertUsageEquivalent(actual, expected, "vacuum-non-max-watermark-rowid");
});

test("empty database and running-only database settle cleanly with zero error", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-empty-"));
  const companyDb = new CompanyDatabase(path.join(tempDir, "empty.db"), { cleanupInterrupted: false });
  t.after(() => {
    companyDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // Step 1: Completely empty DB
  const empty1 = companyDb.queryUsage({ from: "2026-12-21", to: "2026-12-21" });
  assertUsageEquivalent(empty1, aggregateUsage([], { from: "2026-12-21", to: "2026-12-21" }), "empty-cold");
  const empty2 = companyDb.queryUsage({ from: "2026-12-21", to: "2026-12-21" });
  assert.equal(empty2.meta.cacheMode, "incremental-hit");
  assertUsageEquivalent(empty2, aggregateUsage([], { from: "2026-12-21", to: "2026-12-21" }), "empty-warm");

  // Step 2: Only running row exists (watermark stays NULL)
  companyDb.db.prepare(`
    INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at)
    VALUES ('only-run', 'platform-dev', 'sr', 'manual', 'antigravity-cli', 'gemini-4-neon-high', 'running', 120, 480, 30, 'delta', 500, '2026-12-21T09:00:00.000Z')
  `).run();
  const runningOnly = companyDb.queryUsage({ from: "2026-12-21", to: "2026-12-21" });
  assert.equal(runningOnly.summary.runs, 1);
  assert.equal(runningOnly.summary.totalTokens, 630);
  assertUsageEquivalent(
    runningOnly,
    aggregateUsage(companyDb.listRunsForUsage(), { from: "2026-12-21", to: "2026-12-21" }),
    "running-only"
  );

  // Step 3: Running row finishes -> settles incrementally with exact parity
  companyDb.db.prepare("UPDATE runs SET status = 'completed', input_tokens = 200, cache_read_tokens = 800, output_tokens = 50 WHERE id = 'only-run'").run();
  const settled = companyDb.queryUsage({ from: "2026-12-21", to: "2026-12-21" });
  assert.equal(settled.meta.cacheMode, "incremental-sync");
  assert.equal(settled.summary.totalTokens, 1050);
  assertUsageEquivalent(
    settled,
    aggregateUsage(companyDb.listRunsForUsage(), { from: "2026-12-21", to: "2026-12-21" }),
    "running-only-settled"
  );
});

test("schema upgrade from legacy v1 (residual usage_run_deltas, missing columns, old trigger) upgrades cleanly via startup and lazy queryUsageFromDb", (t) => {
  const seedLegacyV1 = (sqliteDb) => {
    sqliteDb.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        role_id TEXT NOT NULL,
        task_id TEXT,
        session_id TEXT,
        trigger_type TEXT NOT NULL,
        runtime TEXT NOT NULL,
        provider TEXT,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        activity TEXT DEFAULT '',
        prompt_preview TEXT DEFAULT '',
        output_text TEXT DEFAULT '',
        error_text TEXT DEFAULT '',
        input_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER,
        output_tokens INTEGER DEFAULT 0,
        token_accounting TEXT NOT NULL DEFAULT 'delta',
        duration_ms INTEGER DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );
      INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at)
      VALUES
        ('u1', 'platform-dev', 'su1', 'manual', 'antigravity-cli', 'gemini-4-neon-high', 'completed', 200, 1800, 100, 'delta', 3000, '2026-12-21T08:15:00.000Z'),
        ('u2', 'platform-dev', '', 'manual', 'codex', 'gpt-6.2-sol', 'completed', 1000, 700, 50, 'cumulative', 2000, '2026-12-21T09:10:00.000Z');

      -- Legacy v1 tables: missing columns in usage_rollup_meta + residual usage_run_deltas + stale trigger SQL
      CREATE TABLE usage_rollup_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        schema_version INTEGER NOT NULL,
        timezone TEXT NOT NULL
      );
      INSERT INTO usage_rollup_meta (id, schema_version, timezone) VALUES (1, 1, 'Asia/Shanghai');

      CREATE TABLE usage_run_deltas (run_rowid INTEGER PRIMARY KEY, run_id TEXT NOT NULL UNIQUE);
      INSERT INTO usage_run_deltas (run_rowid, run_id) VALUES (1, 'u1');

      CREATE TABLE usage_codex_state (kind TEXT NOT NULL, state_key TEXT NOT NULL, state_json TEXT NOT NULL, PRIMARY KEY (kind, state_key));

      CREATE TABLE usage_hourly_rollup (hour_cst TEXT PRIMARY KEY);

      CREATE TRIGGER trg_runs_usage_ai
      AFTER INSERT ON runs
      BEGIN
        /* LEGACY_V1_TRIGGER_MARKER */
        UPDATE usage_rollup_meta SET timezone = timezone WHERE id = 1;
      END;
    `);
    sqliteDb
      .prepare("INSERT INTO usage_codex_state (kind, state_key, state_json) VALUES (?, ?, ?)")
      .run("legacy", "platform-dev\0gpt-6.2-sol", "[]");
  };

  // (a) Upgrade via CompanyDatabase startup
  const tempDirA = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-v1a-"));
  const dbPathA = path.join(tempDirA, "v1a.db");
  const rawA = new DatabaseSync(dbPathA);
  seedLegacyV1(rawA);
  rawA.close();

  const companyDbA = new CompanyDatabase(dbPathA, { cleanupInterrupted: false });
  t.after(() => {
    companyDbA.close();
    fs.rmSync(tempDirA, { recursive: true, force: true });
  });

  assert.equal(companyDbA.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_run_deltas'").get(), undefined);
  const trgA = companyDbA.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_runs_usage_ai'").get();
  assert.ok(trgA && !trgA.sql.includes("LEGACY_V1_TRIGGER_MARKER") && trgA.sql.includes("(NEW.started_at, NEW.rowid)"));
  const resA = companyDbA.queryUsage({ from: "2026-12-21", to: "2026-12-21" });
  const refA = aggregateUsage(companyDbA.listRunsForUsage(), { from: "2026-12-21", to: "2026-12-21" });
  assertUsageEquivalent(resA, refA, "v1-upgrade-startup");
  assert.equal(companyDbA.db.prepare("SELECT schema_version FROM usage_rollup_meta WHERE id = 1").get().schema_version, USAGE_ROLLUP_SCHEMA_VERSION);

  // (b) Upgrade via direct queryUsageFromDb lazy call
  const tempDirB = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-v1b-"));
  const dbPathB = path.join(tempDirB, "v1b.db");
  const rawB = new DatabaseSync(dbPathB);
  t.after(() => {
    rawB.close();
    fs.rmSync(tempDirB, { recursive: true, force: true });
  });
  seedLegacyV1(rawB);

  const resB = queryUsageFromDb(rawB, { from: "2026-12-21", to: "2026-12-21" });
  const refB = aggregateUsage(rawB.prepare("SELECT rowid, id, role_id, session_id, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at FROM runs ORDER BY started_at, rowid").all(), { from: "2026-12-21", to: "2026-12-21" });
  assert.equal(rawB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_run_deltas'").get(), undefined);
  const trgB = rawB.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_runs_usage_ai'").get();
  assert.ok(trgB && !trgB.sql.includes("LEGACY_V1_TRIGGER_MARKER") && trgB.sql.includes("(NEW.started_at, NEW.rowid)"));
  assert.equal(rawB.prepare("SELECT schema_version FROM usage_rollup_meta WHERE id = 1").get().schema_version, USAGE_ROLLUP_SCHEMA_VERSION);
  assertUsageEquivalent(resB, refB, "v1-upgrade-lazy-query");

  // Reopening an already-v2 database must preserve materialized state and hit incremental-hit without rebuilding
  companyDbA.close();
  const reopenedA = new CompanyDatabase(dbPathA, { cleanupInterrupted: false });
  t.after(() => reopenedA.close());
  const warmAfterReopen = reopenedA.queryUsage({ from: "2026-12-21", to: "2026-12-21" });
  assert.equal(warmAfterReopen.meta.cacheMode, "incremental-hit");
  assertUsageEquivalent(warmAfterReopen, refA, "v2-restart-preserves-cache");
});

test("legacy v1 with 0 rows in usage_rollup_meta (missing hourly columns, residual usage_run_deltas, old trigger) resets cleanly on startup and lazy call", (t) => {
  const seedEmptyMetaV1 = (sqliteDb) => {
    sqliteDb.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        role_id TEXT NOT NULL,
        task_id TEXT,
        session_id TEXT,
        trigger_type TEXT NOT NULL,
        runtime TEXT NOT NULL,
        provider TEXT,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        activity TEXT DEFAULT '',
        prompt_preview TEXT DEFAULT '',
        output_text TEXT DEFAULT '',
        error_text TEXT DEFAULT '',
        input_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER,
        output_tokens INTEGER DEFAULT 0,
        token_accounting TEXT NOT NULL DEFAULT 'delta',
        duration_ms INTEGER DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );
      -- 0 rows in usage_rollup_meta (has schema_version column, so only !existing catches it)
      CREATE TABLE usage_rollup_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        schema_version INTEGER NOT NULL,
        timezone TEXT NOT NULL
      );
      CREATE TABLE usage_hourly_rollup (hour_cst TEXT PRIMARY KEY);
      CREATE TABLE usage_codex_state (kind TEXT NOT NULL, state_key TEXT NOT NULL, state_json TEXT NOT NULL, PRIMARY KEY (kind, state_key));
      CREATE TABLE usage_run_deltas (run_rowid INTEGER PRIMARY KEY, run_id TEXT NOT NULL UNIQUE);
      CREATE TRIGGER trg_runs_usage_ai
      AFTER INSERT ON runs
      BEGIN
        /* LEGACY_ZERO_ROW_TRIGGER */
        UPDATE usage_rollup_meta SET timezone = timezone WHERE id = 1;
      END;
    `);
  };

  // (a) Startup path with 0-row v1 meta + empty runs -> second query is incremental-hit
  const tempDirA = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-v1z-a-"));
  const dbPathA = path.join(tempDirA, "v1za.db");
  const rawA = new DatabaseSync(dbPathA);
  seedEmptyMetaV1(rawA);
  rawA.close();

  const companyDbA = new CompanyDatabase(dbPathA, { cleanupInterrupted: false });
  t.after(() => {
    companyDbA.close();
    fs.rmSync(tempDirA, { recursive: true, force: true });
  });

  assert.equal(companyDbA.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_run_deltas'").get(), undefined);
  const trgA = companyDbA.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_runs_usage_ai'").get();
  assert.ok(trgA && !trgA.sql.includes("LEGACY_ZERO_ROW_TRIGGER") && trgA.sql.includes("(NEW.started_at, NEW.rowid)"));
  const colsA = companyDbA.db.prepare("PRAGMA table_info(usage_hourly_rollup)").all().map((c) => c.name);
  assert.ok(colsA.includes("date_cst") && colsA.includes("cache_denominator"));

  const firstEmpty = companyDbA.queryUsage({ from: "2026-12-21", to: "2026-12-21" });
  assert.equal(firstEmpty.meta.cacheMode, "full-rebuild");
  assert.equal(firstEmpty.summary.runs, 0);
  const secondEmpty = companyDbA.queryUsage({ from: "2026-12-21", to: "2026-12-21" });
  assert.equal(secondEmpty.meta.cacheMode, "incremental-hit");
  assert.equal(secondEmpty.summary.runs, 0);

  // (b) Lazy queryUsageFromDb path with 0-row v1 meta + 1 run
  const tempDirB = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-usage-v1z-b-"));
  const dbPathB = path.join(tempDirB, "v1zb.db");
  const rawB = new DatabaseSync(dbPathB);
  t.after(() => {
    rawB.close();
    fs.rmSync(tempDirB, { recursive: true, force: true });
  });
  seedEmptyMetaV1(rawB);
  rawB.prepare(`
    INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at)
    VALUES ('z1', 'platform-dev', 'sz1', 'manual', 'antigravity-cli', 'gemini-4-neon-high', 'completed', 100, 900, 50, 'delta', 1000, '2026-12-21T09:00:00.000Z')
  `).run();

  const resB = queryUsageFromDb(rawB, { from: "2026-12-21", to: "2026-12-21" });
  const refB = aggregateUsage(rawB.prepare("SELECT rowid, id, role_id, session_id, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at FROM runs ORDER BY started_at, rowid").all(), { from: "2026-12-21", to: "2026-12-21" });
  assert.equal(rawB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_run_deltas'").get(), undefined);
  const trgB = rawB.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_runs_usage_ai'").get();
  assert.ok(trgB && !trgB.sql.includes("LEGACY_ZERO_ROW_TRIGGER") && trgB.sql.includes("(NEW.started_at, NEW.rowid)"));
  assert.equal(rawB.prepare("SELECT schema_version FROM usage_rollup_meta WHERE id = 1").get().schema_version, USAGE_ROLLUP_SCHEMA_VERSION);
  assertUsageEquivalent(resB, refB, "v1-zero-row-lazy-upgrade");
  const warmB = queryUsageFromDb(rawB, { from: "2026-12-21", to: "2026-12-21" });
  assert.equal(warmB.meta.cacheMode, "incremental-hit");
});
