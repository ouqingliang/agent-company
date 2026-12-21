import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCompanyApp } from "../src/server.mjs";
import { aggregateUsage, toUsageDateKey } from "../src/core/usage-analytics.mjs";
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
