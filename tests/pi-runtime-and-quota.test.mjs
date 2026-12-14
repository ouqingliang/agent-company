import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getRuntimeCatalog } from "../src/execution/runtime-catalog.mjs";
import { piModel, piProvider } from "../src/execution/pi-runtime.mjs";
import { readCodexQuota } from "../src/services/codex-quota.mjs";
import { CompanyDatabase } from "../src/storage/database.mjs";
import { applyModelChange, applyProviderChange, buildRoleFormState, FALLBACK_RUNTIME_CATALOG,
  getModelOptions, getRuntimeOptions, serializeRoleFormState } from "../ui/js/role-form-model.js";

test("three primary harnesses, lossless old aliases, and model options scoped to Pi provider", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "models.json"), JSON.stringify({ providers: {
    custom: { models: [{ id: "custom-model" }] },
  } }));
  const catalog = getRuntimeCatalog({}, { PI_CODING_AGENT_DIR: dir });
  assert.deepEqual(getRuntimeOptions(catalog).map(r => r.id), ["codex", "antigravity-cli", "pi"]);
  assert.deepEqual(getRuntimeOptions(catalog, "pi-gemini").map(r => r.id), ["codex", "antigravity-cli", "pi", "pi-gemini"]);
  for (const alias of ["pi-gemini", "pi-codex", "gemini-cli", "mock"]) assert.ok(catalog.runtimes[alias]);
  assert.deepEqual(getModelOptions(catalog, "pi", "gpt-6.3-astra", "google-ai-ultra").map(m => m.id),
    ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"]);
  assert.deepEqual(getModelOptions(catalog, "pi", "", "openai-codex").map(m => m.id), catalog.runtimes.codex.models.map(m => m.id));
  assert.ok(getModelOptions(catalog, "pi", "", "openai").some(m => m.id === "gpt-6.3-astra"));
  assert.deepEqual(getModelOptions(catalog, "pi", "", "custom").map(m => m.id), ["custom-model"]);
  assert.equal(applyProviderChange({ runtime: "pi", model: "gpt-6.3-astra" }, "google-ai-ultra", catalog).model, "gemini-4-hydrogen");
  assert.equal(piProvider({ runtime: "pi-gemini", provider: "gemini-cli-oauth" }), "google-ai-ultra");
  assert.equal(piModel({ runtime: "pi-gemini", model: "gemini-3.8-flash" }), "gemini-4-hydrogen");
  assert.equal(piModel({ runtime: "pi-codex" }), "gpt-6.3-astra");
  assert.equal(piModel({ runtime: "pi", provider: "custom", model: "custom-model" }), "custom-model");
});

test("retired GPT models cannot return through Codex or Pi caches or an edited role", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "model-cache-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const catalog = () => getRuntimeCatalog({}, { CODEX_HOME: dir, PI_CODING_AGENT_DIR: dir });
  const cache = models => fs.writeFile(path.join(dir, "models_cache.json"), JSON.stringify({ models }));
  const old = "gpt-6.2-sol", current = "gpt-6.3-astra", newer = "gpt-6.4-astra";
  await cache([{ slug: old }, { slug: "gpt-6.2-astra" }]);
  await fs.writeFile(path.join(dir, "models.json"), JSON.stringify({ providers: {
    openai: { models: [{ id: old }, { id: newer }] }, "openai-codex": { models: [{ id: "gpt-6.2" }] },
    custom: { models: [{ id: "custom-6.2" }] },
  } }));
  for (const cat of [catalog(), FALLBACK_RUNTIME_CATALOG]) {
    for (const id of ["codex", "pi", "pi-codex"].filter(id => cat.runtimes[id])) {
      assert.equal(cat.runtimes[id].defaultModel, current);
      assert.equal(getModelOptions(cat, id, old).filter(m => m.id === current).length, 1);
    }
    assert.doesNotMatch(JSON.stringify(cat), /gpt-6\.2\b/i);
    const role = { runtime: "codex", model: old, thinking: "max" };
    assert.equal(buildRoleFormState(role, cat).model, current);
    assert.deepEqual(applyModelChange(role, " GPT-6.2-ASTRA ", cat), { ...role, model: current });
    assert.equal(serializeRoleFormState({}, role, cat).model, current);
  }
  for (const slug of ["gpt-6-luna", "gpt-6.1-terra"]) {
    await cache([{ slug }, { slug: old }]);
    const stale = catalog();
    assert.equal(stale.runtimes.codex.defaultModel, current);
    assert.ok(getModelOptions(stale, "codex").some(m => m.id === current));
    assert.equal(buildRoleFormState({ runtime: "codex", model: slug }, stale).model, slug);
  }
  assert.equal(buildRoleFormState({}, {}).model, current);
  await cache([{ slug: newer }, { slug: old }, { slug: current, display_name: "Live Astra" }]);
  const mixed = catalog();
  assert.equal(mixed.runtimes.codex.defaultModel, newer);
  assert.deepEqual(getModelOptions(mixed, "codex", old).map(m => m.label), [newer, "Live Astra"]);
  assert.deepEqual(getModelOptions(mixed, "pi", "", "custom").map(m => m.id), ["custom-6.2"]);
  assert.equal(piModel({ runtime: "pi", provider: "openai", model: old }), current);
  assert.equal(piModel({ runtime: "pi-codex", model: "gpt-6.20-astra" }), "gpt-6.20-astra");
});

test("Codex returns one latest real quota receipt, and Ultra counts only provable local runs", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-receipts-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  assert.equal(await readCodexQuota(path.join(dir, "missing")), null);
  const day = path.join(dir, "2026/12/10");
  await fs.mkdir(day, { recursive: true });
  const timestamp = "2026-12-10T01:00:00.000Z";
  const rate = { primary: { used_percent: 28.125, window_minutes: 300, resets_at: 1796957367 },
    secondary: { used_percent: 100, window_minutes: 10080, resets_at: null },
    credits: { balance: "8.1234", detail: "not-api-data" }, other: "not-api-data" };
  const entry = (ts, rate_limits) => JSON.stringify({ type: "event_msg", timestamp: ts, payload: { type: "token_count", rate_limits } });
  await fs.writeFile(path.join(day, "older.jsonl"), entry("2026-12-10T00:00:00.000Z", rate));
  await fs.writeFile(path.join(day, "real.jsonl"), [entry(timestamp, rate), entry("2026-12-10T02:00:00.000Z", null),
    JSON.stringify({ type: "response_item", payload: "x".repeat(75_000) }), '{"partial":'].join("\n"));
  assert.deepEqual(await readCodexQuota(dir), { sampledAt: timestamp, credits: "8.1234",
    windows: [ { remainingPct: 71.88, windowMinutes: 300, resetTime: new Date(1796957367000).toISOString() },
      { remainingPct: 0, windowMinutes: 10080, resetTime: null } ],
  });

  const db = new CompanyDatabase(path.join(dir, "offline.db"));
  t.after(() => db.close());
  const now = new Date(2026, 11, 10, 13);
  const before = days => new Date(+now - days * 86_400_000).toISOString();
  for (const [id, runtime, provider, ago] of [
    ["today", "pi", "google-ai-ultra", 0], ["historical-alias", "pi-gemini", "google-ai-ultra", 2],
    ["legacy-unknown", "pi-gemini", null, 0], ["old", "pi", "google-ai-ultra", 8],
    ["codex", "pi", "openai-codex", 0], ["agy", "antigravity-cli", "google", 0],
  ]) {
    db.createRun({ id, roleId: "ceo", runtime, provider, model: "fixture" });
    db.db.prepare("UPDATE runs SET started_at = ? WHERE id = ?").run(before(ago), id);
  }
  assert.deepEqual({ ...db.getPiUltraUsage(now) }, { today: 1, last7Days: 2 });
});
