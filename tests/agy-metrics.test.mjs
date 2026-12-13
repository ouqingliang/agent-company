import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgyQuotaCache } from "../src/api/routes-ops.mjs";
import { runAntigravityWorker } from "../src/execution/adapters/antigravity-adapter.mjs";
import { createCompanyApp } from "../src/server.mjs";
import { CompanyDatabase } from "../src/storage/database.mjs";
import { renderAgyMetrics } from "../ui/js/views/system-hub.js";

const localFixture = { skip: process.platform === "win32" };
const reset = "2026-12-06T09:00:00Z";
const command = (five = 0.82, week = 0.93, name = "Gemini Models") => ({ status: "SUCCESS", command: { data: { groups: [{
  name, buckets: [{ window: "weekly", remaining_fraction: week, reset_time: reset }, { window: "5h", remaining_fraction: five, reset_time: reset }],
}] } } });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-metrics-"));
  const file = name => path.join(root, name);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = file("agy-fixture.cjs");
  const steps = [
    { type: "THINKING", state: "DONE", step_index: 1, usage: { input_tokens: 9, cache_read_tokens: 30 } },
    { type: "THINKING", state: "DONE", step_index: 1, usage: { input_tokens: 9, cache_read_tokens: 40 } },
    { type: "THINKING", state: "DONE", step_index: 2, usage: { input_tokens: 5, cache_read_tokens: 0 } },
    { type: "THINKING", state: "DONE", step_index: 3, usage: { input_tokens: 2, cache_read_tokens: "bad" } },
  ];
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const opts = ${JSON.stringify({ cwd: root, steps, command: command() })};
if (process.argv[2] === "usage") {
  fs.appendFileSync(opts.cwd + "/calls","1\\n");
  const timer = setInterval(() => {
    if (!fs.existsSync(opts.cwd + "/reply")) return;
    clearInterval(timer);
    const out = fs.readFileSync(opts.cwd + "/reply", "utf8");
    if (out === "fail") { console.error("fixture private diagnostic"); process.exitCode = 1; }
    else console.log(out);
  }, 8);
} else {
  fs.appendFileSync(opts.cwd + "/workers","1\\n");
  const lines = require("node:readline").createInterface({ input: process.stdin });
  const result = usage => console.log(JSON.stringify({ event: "result", result: { status:"SUCCESS", conversation_id:"same-thread", response:"ok", usage } }));
  lines.on("line", line => {
    const prompt = JSON.parse(line).message.content;
    if (prompt.includes("metrics-steps")) {
      for (const step of opts.steps) console.log(JSON.stringify({ step_update: step }));
      result({ input_tokens: 20, cache_read_tokens: 100 });
    } else if (prompt.includes("missing-step")) {
      console.log(JSON.stringify({step_update: { state:"DONE", step_index:1, usage: { input_tokens:12 } }}));
      result({ input_tokens: 32, cache_read_tokens: 120 });
    } else if (prompt.includes("cumulative-")) {
      const turn = Number(/cumulative-([0-3])/.exec(prompt)[1]);
      return result([
        { input_tokens: 100, cache_read_tokens: 200 }, { input_tokens: 150 },
        { input_tokens: 200, cache_read_tokens: 300 }, { input_tokens: 250, cache_read_tokens: 360 },
      ][turn]);
    } else if (prompt.includes("soft-host")) {
      // Hold the first result until the real HTTP entrypoint soft-injects the second request.
    } else if (prompt.includes("soft-guest")) {
      result({ input_tokens: 100, output_tokens: 3 });
      console.log(JSON.stringify({step_update: { state:"DONE", step_index:2, usage: { input_tokens:20, output_tokens:7, cache_read_tokens:80 } }}));
      result({ input_tokens: 120, output_tokens: 10, cache_read_tokens: 80 });
    } else if (prompt.includes("metrics-no-cache")) result({ input_tokens: 32 });
    else if (prompt.includes("metrics-no-usage")) result();
    else result({ input_tokens: 60, cache_read_tokens: 150 });
  });
}
`, { mode: 0o700 });
  return { root, file, bin };
}

test("agy stream reads step cache once and cumulative deltas across injected turns, preserving missing and real zero", localFixture, async t => {
  const { root, bin } = fixture(t);
  const queued = [];
  const first = await runAntigravityWorker({ role: { model: "fixture" }, prompt: "metrics-steps", cwd: root,
    antigravityBin: bin, env: process.env, timeoutSec: 3, onLiveChannel(channel) {
      if (!channel) return;
      for (const input of ["missing-step", "metrics-no-cache", "metrics-no-usage", "delta", "same again"]) {
        queued.push(channel.inject(input).promise);
      }
    },
  });
  const followup = await Promise.all(queued);
  assert.deepEqual([first, ...followup].map(r => r.cacheReadTokens), [40, null, null, null, null, 0]);
  assert.equal(first.inputTokens, 16);
});

test("agy cumulative cache after a missing turn reseeds before the next trustworthy difference", localFixture, async t => {
  const { root, bin } = fixture(t);
  const pending = [];
  const first = await runAntigravityWorker({ role: { model: "fixture" }, prompt: "cumulative-0", cwd: root,
    antigravityBin: bin, env: process.env, timeoutSec: 3, onLiveChannel(channel) {
      if (channel) for (const i of [1, 2, 3]) pending.push(channel.inject(`cumulative-${i}`).promise);
    },
  });
  assert.deepEqual([first, ...await Promise.all(pending)].map(r => [r.inputTokens, r.cacheReadTokens]),
    [[100, 200], [50, null], [50, null], [50, 60]]);
});

test("run migration is idempotent and cache windows sum only covered completed agy runs", () => {
  const db = new CompanyDatabase(":memory:");
  try {
    db.db.exec("ALTER TABLE runs DROP COLUMN cache_read_tokens");
    const now = new Date(2026, 11, 6, 12);
    const put = (id, elapsed, input, cacheReadTokens, status = "completed", runtime = "antigravity-cli") => {
      db.now = () => new Date(now.getTime() - elapsed * 60_000).toISOString();
      db.createRun({ id, roleId: "ceo", runtime, model: "fixture", triggerType: "owner_chat" });
      db.finishRun(id, { status, inputTokens: input, cacheReadTokens });
    };
    db.createRun({ id: "history", roleId: "ceo", runtime: "antigravity-cli", model: "fixture", triggerType: "owner_chat" });
    db.db.prepare("UPDATE runs SET input_tokens=10000, status='completed', ended_at=? WHERE id='history'").run(now.toISOString());
    db.initSchema({ cleanupInterrupted: false });
    db.initSchema({ cleanupInterrupted: false });
    assert.equal(db.db.prepare("PRAGMA table_info(runs)").all().filter(c => c.name === "cache_read_tokens").length, 1);
    assert.equal(db.getRun("history").cache_read_tokens, null);
    put("big", 60, 20, 80);
    put("zero", 20, 10, 0);
    put("today", 200, 80, 20);
    put("old", 721, 300, 10);
    put("unknown", 1, 20000, null);
    put("failure", 10, 50, 50, "failed");
    put("other", 10, 100, 100, "completed", "codex");
    put("future", -5, 50, 50);
    db.db.exec("UPDATE runs SET ended_at=NULL WHERE id='zero'");
    assert.equal(db.getRun("zero").cache_read_tokens, 0);
    const stats = db.getAgyCacheStats(now);
    assert.deepEqual(stats.lastHour, { totalRuns: 4, coveredRuns: 2, inputTokens: 30, cacheReadTokens: 80, hitRate: 80 / 110, hitPct: 73 });
    assert.deepEqual(stats.today, { totalRuns: 5, coveredRuns: 3, inputTokens: 110, cacheReadTokens: 100, hitRate: 100 / 210, hitPct: 48 });
    assert.equal(db.getAgyCacheStats(new Date(2026, 11, 7, 12)).today.hitPct, null);
  } finally { db.close(); }
});

test("quota uses a single async refresh, exact TTL and stale-on-timeout; zero remains reported", async () => {
  let clock = Date.parse("2026-12-06T01:00:00Z"), calls = 0, release, fail;
  const get = createAgyQuotaCache({ now: () => clock, bin: () => "fake-agy", run: (bin, argv, options) => {
    calls++;
    assert.deepEqual([bin, argv, options.timeout, options.windowsHide], ["fake-agy", ["usage", "--json"], 15_000, true]);
    return new Promise((resolve, reject) => { release = resolve; fail = reject; });
  } });
  assert.deepEqual(await get(), { quota: null, updatedAt: null, lastError: null, refreshing: true });
  const waiters = [get(true), get(true)];
  assert.equal(calls, 1);
  const native = command(0, null);
  native.command.data.groups.unshift(command(0.55, 0.9, "Claude").command.data.groups[0]);
  release({ stdout: JSON.stringify(native) });
  const [first, coalesced] = await Promise.all(waiters);
  assert.deepEqual(first, coalesced);
  assert.deepEqual(first.quota["5h"], { remainingFraction: 0, remainingPct: 0, resetTime: reset });
  assert.equal(first.quota.weekly.remainingPct, null);
  clock += 120_000;
  assert.equal((await get()).refreshing, false);
  assert.equal(calls, 1);
  clock++;
  assert.equal((await get()).refreshing, true);
  const waiting = get(true);
  fail(Object.assign(new Error("private diagnostic"), { killed: true }));
  assert.deepEqual(await waiting, { ...first, lastError: "agy 额度刷新超时" });
  assert.equal((await get()).refreshing, false);
  assert.equal(calls, 2);
  const retry = get(true);
  await Promise.resolve();
  release({ stdout: JSON.stringify(command(0.83, 0.99, "Other")) });
  assert.equal((await retry).quota.weekly.remainingPct, 99);
});

test("authenticated metrics route returns before agy exits and reads the real persisted owner-chat counters", localFixture, async t => {
  const { root, file, bin } = fixture(t);
  fs.writeFileSync(file("company.json"), JSON.stringify({ defaultCwd: root, runtimeDefaults: { antigravityBin: bin } }));
  fs.writeFileSync(file(".env.local"), "AGENT_COMPANY_AUTH_TOKEN=isolated-agy\n");
  const app = createCompanyApp({ companyDir: root, startBackground: false });
  t.after(() => { app.close(); });
  app.registry.saveRole({ id: "ceo", runtime: "antigravity-cli", provider: "google", model: "gemini-4-neon-high" });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const auth = { Authorization: "Bearer isolated-agy" };
  assert.equal((await fetch(base + "/api/agy/metrics")).status, 401);
  const reply = await fetch(base + "/api/ceo/chat", { method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ message: "metrics-steps", wait: true }) });
  assert.equal(reply.status, 200);
  assert.equal(app.db.listRunsByRole("ceo")[0].cache_read_tokens, 40);
  const get = (query = "") => fetch(base + "/api/agy/metrics" + query, { headers: auth, signal: AbortSignal.timeout(3000) }).then(res => res.json());
  const initial = await get();
  assert.equal(initial.refreshing, true);
  assert.equal(initial.quota, null);
  assert.equal(initial.cache.lastHour.hitPct, 71);
  fs.writeFileSync(file("reply"), JSON.stringify(command()));
  const good = await get("?refresh=1");
  assert.equal(good.quota["5h"].remainingPct, 82);
  assert.equal(good.quota.weekly.remainingPct, 93);
  assert.equal(fs.readFileSync(file("calls"), "utf8"), "1\n");
  fs.writeFileSync(file("reply"), "fail");
  const bad = await get("?refresh=1");
  assert.deepEqual(bad.quota, good.quota);
  assert.equal(bad.updatedAt, good.updatedAt);
  assert.equal(bad.lastError, "agy 额度刷新失败");
  assert.equal(fs.readFileSync(file("calls"), "utf8"), "1\n1\n");
  for (const buckets of [[], [{ window: "5h" }, { window: "weekly", remaining_fraction: null }]]) {
    fs.writeFileSync(file("reply"), JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ name: "Gemini Models", buckets }] } } }));
    const empty = await get("?refresh=1");
    assert.deepEqual(empty.quota, good.quota);
    assert.equal(empty.updatedAt, good.updatedAt);
    assert.ok(empty.lastError);
  }
});

test("two real owner chats on one agy process persist the injected turn's own counters and keep host events", localFixture, async t => {
  const { root, file, bin } = fixture(t);
  fs.writeFileSync(file("company.json"), JSON.stringify({ defaultCwd: root, runtimeDefaults: { antigravityBin: bin } }));
  fs.writeFileSync(file("reply"), JSON.stringify(command()));
  fs.writeFileSync(file(".env.local"), "AGENT_COMPANY_AUTH_TOKEN=isolated-agy-guest\n");
  const app = createCompanyApp({ companyDir: root, startBackground: false });
  t.after(() => app.close());
  app.registry.saveRole({ id: "ceo", runtime: "antigravity-cli", provider: "google", model: "gemini-4-neon-high" });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const auth = { Authorization: "Bearer isolated-agy-guest" };
  const chat = message => fetch(base + "/api/ceo/chat", { method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ message, wait: true }), signal: AbortSignal.timeout(5000) });
  const primary = chat("soft-host");
  for (let i = 0; i < 250 && !app.orchestrator.activeLiveChannels.has("ceo"); i++) await new Promise(resolve => setTimeout(resolve, 8));
  assert.ok(app.orchestrator.activeLiveChannels.has("ceo"));
  const [a, b] = await Promise.all([primary, chat("soft-guest")]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  const [host, guest] = await Promise.all([a.json(), b.json()]);
  const rows = [host, guest].map(({ task }) => app.db.listRunsByTask(task.id));
  assert.deepEqual(rows.map(list => list.length), [1, 1]);
  assert.deepEqual(rows.map(([r]) => [r.status, r.input_tokens, r.output_tokens, r.cache_read_tokens]), [
    ["completed", 100, 3, null], ["completed", 20, 7, 80],
  ]);
  assert.notEqual(rows[0][0].id, rows[1][0].id);
  assert.equal(fs.readFileSync(file("workers"), "utf8"), "1\n");
  assert.ok(app.db.listRoleEvents("ceo").some(e => e.event_type === "soft_inject" && e.run_id === rows[0][0].id &&
    JSON.parse(e.payload_json).taskId === guest.task.id));
  const metrics = await (await fetch(base + "/api/agy/metrics?refresh=1", { headers: auth })).json();
  for (const window of Object.values(metrics.cache)) {
    assert.deepEqual(window, { totalRuns: 2, coveredRuns: 1, inputTokens: 20, cacheReadTokens: 80, hitRate: 0.8, hitPct: 80 });
  }
  t.diagnostic(JSON.stringify({ workerStarts: 1, hostRun: rows[0][0].id, injectedRun: rows[1][0].id, cache: metrics.cache }));
});

test("the engines tab loads Antigravity quota on demand and shows refreshed data", async t => {
  const status = {}, button = {};
  const root = { querySelector: selector => selector === "[role=status]" ? status : button };
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/agy/metrics") return Response.json({});
    assert.equal(url, "/api/agy/metrics?refresh=1");
    return Response.json({ quota: { "5h": { remainingPct: 0, resetTime: reset } },
      codexQuota: { credits: "26428.88881983", windows: [{ remainingPct: 49, windowMinutes: 10080 }, { remainingPct: 50, windowMinutes: 300 }] },
      cache: { lastHour: { hitPct: 88, coveredRuns: 12, totalRuns: 13 } }, updatedAt: reset, lastError: "<fixture>" });
  });
  assert.equal(fetch.mock.calls.length, 0);
  await renderAgyMetrics(root, new AbortController().signal);
  assert.match(status.innerHTML, /5h 剩余 —/);
  await button.onclick();
  assert.match(status.innerHTML, /5h 剩余 0%/);
  assert.match(status.innerHTML, /Credits 26,428.89/);
  for (const [tone, percentage] of [["good", 50], ["low", 49], ["critical", 0]]) {
    assert.ok(status.innerHTML.includes(`data-tone="${tone}"`) && status.innerHTML.includes(`>${percentage}%</strong>`));
  }
  assert.match(status.innerHTML, /近 1 小时缓存 88%（12\/13 轮）/);
  assert.match(status.innerHTML, /&lt;fixture&gt;/);
  const localReset = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(reset));
  assert.ok(status.innerHTML.includes(localReset));
  assert.equal(fetch.mock.calls.length, 2);
});
