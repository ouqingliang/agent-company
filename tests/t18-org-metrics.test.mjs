import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { createRoleMetricsService } from "../src/core/role-metrics.mjs";
import { CompanyDatabase } from "../src/storage/database.mjs";
import { createCompanyApp } from "../src/server.mjs";
import { runCodexWorker } from "../src/execution/adapters/codex-adapter.mjs";
import { layoutOrganization, stepOrgPhysics } from "../ui/js/views/org-graph-view.js";

const before = "2026-01-02T10:59:00Z", after = "2026-01-02T11:02:00Z";
const coverage = { exactSince: "2026-01-02T11:00:00Z" };
const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const jsonl = (...rows) => rows.map(row => JSON.stringify(row) + "\n").join("");
const head = role => "你是 Agent Company 的员工：岗位（`" + role + "`）";
const agy = (type, options = {}) => ({ type, created_at: after, ...options });
const codex = (type, payload, timestamp = after) => ({ type, timestamp, payload });
const user = role => codex("response_item", { type: "message", role: "user", content: [{ text: head(role) }] });
const token = (input_tokens, cached_input_tokens, output_tokens, timestamp) => codex("event_msg", { type: "token_count", info: {
  total_token_usage: { input_tokens, cached_input_tokens, output_tokens },
}}, timestamp);

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "org-metrics-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const codexDir = path.join(dir, "codex"), agyDir = path.join(dir, "agy");
  const save = (f, data) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
  return { dir, codexDir, agyDir, save,
    codex: (n, data) => save(path.join(codexDir, "sessions", "2026", `rollout-${id(n)}.jsonl`), data),
    agy: (n, data) => save(path.join(agyDir, "brain", id(n), ".system_generated", "logs", "transcript.jsonl"), data),
  };
}

test("org metrics account for both native runtimes, cutoff, ownership and only live-role summary", async t => {
  const f = fixture(t), db = new CompanyDatabase(path.join(f.dir, "test.db"));
  t.after(() => db.close());
  const live = [{ id: "ceo" }, { id: "empty" }, { id: "temp", temporary: true }];
  db.createRun({ id: "pre", roleId: "ceo", runtime: "codex", model: "fixture" });
  db.db.prepare("UPDATE runs SET started_at = ?, input_tokens = 99999 WHERE id = 'pre'").run(before);
  db.db.prepare("INSERT INTO employee_sessions (role_id,active_session_id,runtime,created_at,updated_at) VALUES (?,?,?,?,?)")
    .run("ceo", id(1), "codex", after, after);
  fs.mkdirSync(f.codexDir, { recursive: true });
  const state = new DatabaseSync(path.join(f.codexDir, "state_5.sqlite"));
  state.exec("CREATE TABLE threads(id TEXT,first_user_message TEXT); CREATE TABLE thread_spawn_edges(child_thread_id TEXT,parent_thread_id TEXT)");
  state.prepare("INSERT INTO threads VALUES (?,?)").run(id(1), head("wrong-role"));
  state.prepare("INSERT INTO threads VALUES (?,?)").run(id(9), head("ceo"));
  state.prepare("INSERT INTO thread_spawn_edges VALUES (?,?)").run(id(2), id(8));
  state.prepare("INSERT INTO thread_spawn_edges VALUES (?,?)").run(id(8), id(9));
  state.close();
  f.codex(1, jsonl(user("wrong-role"), token(10, 5, 1, before), token(100, 40, 4), token(110, 75, 6), codex("compacted")));
  f.codex(2, jsonl(token(10, 0, 0), codex("compacted")));
  f.agy(1, jsonl(agy("USER_INPUT", { content: head("ceo") }),
    agy("PLANNER_RESPONSE", { created_at: before, input_tokens: 9999 }),
    agy("PLANNER_RESPONSE", { input_tokens: 10, cache_read_tokens: 30, output_tokens: 2 }),
    agy("CHECKPOINT", { input_tokens: 5, cache_read_tokens: 15, output_tokens: 3, content: "# Resuming from a compaction" }),
    agy("CHECKPOINT", { content: "Ordinary checkpoint" })));
  f.agy(3, jsonl(agy("USER_INPUT", { content: head("gone") }), agy("PLANNER_RESPONSE", { input_tokens: 200 })));
  f.agy(4, jsonl(agy("USER_INPUT", { content: head("temp") }), agy("PLANNER_RESPONSE", { input_tokens: 120 })));
  f.agy(5, jsonl(agy("USER_INPUT", { content: "personal" }), agy("PLANNER_RESPONSE", { input_tokens: 99999 })));
  const service = createRoleMetricsService({ db, registry: { list: () => live }, coverage, ...f });
  const result = await service.getMetrics();
  assert.equal(result.coverage.preCutoverRuns, 1);
  assert.deepEqual(result.summary, { activeRoleCount: 2, sessions: 3, uncachedInputTokens: 55, cacheReadTokens: 115,
    outputTokens: 10, totalTokens: 180, cacheHitRate: 115 / 170, compactCount: 3 });
  assert.equal(result.byRole.ceo.hasPreCutoverRuns, true);
  assert.equal(result.byRole.ceo.breakdown.codex.compactCount, 2);
  assert.equal(result.byRole.ceo.breakdown.antigravity.compactCount, 1);
  assert.equal(result.byRole.empty.cacheHitRate, null);
  assert.deepEqual(Object.keys(result.byRole), ["ceo", "empty"]);
  assert.deepEqual([result.other.roleCount, result.other.sessions, result.other.totalTokens], [2, 2, 320]);
  assert.deepEqual(result.other.topRoles.map(r => r.id), ["gone", "temp"]);
  live[2].temporary = false;
  const promoted = await service.getMetrics();
  assert.equal(promoted.refreshedAt, result.refreshedAt);
  assert.deepEqual([promoted.summary.activeRoleCount, promoted.summary.totalTokens, promoted.other.totalTokens], [3, 300, 200]);
});

test("newline-safe incremental reads survive truncation, dual-path rotation and source deletion", async t => {
  const f = fixture(t), db = new CompanyDatabase(path.join(f.dir, "test.db"));
  t.after(() => db.close());
  const registry = { list: () => [{ id: "ceo" }] };
  const mk = db => createRoleMetricsService({ db, registry, ...f });
  const service = mk(db);
  const c0 = jsonl(user("ceo"), token(20, 10, 0)), c1 = jsonl(codex("compacted"), token(32, 12, 1));
  const a0 = jsonl(agy("USER_INPUT", { content: "[CEO_URGENT_TRIAGE]\n说明" }), agy("PLANNER_RESPONSE", { input_tokens: 5 }));
  const a1 = jsonl(agy("PLANNER_RESPONSE", { input_tokens: 6, cache_read_tokens: 9, output_tokens: 2 }));
  const c = f.codex(1, c0), a = f.agy(1, a0 + a1.slice(0, -9));
  const read = () => service.getMetrics(true);
  assert.equal((await read()).summary.totalTokens, 25);
  assert.equal(db.db.prepare("SELECT byte_offset FROM session_metrics_cache WHERE runtime = 'antigravity-cli'").get().byte_offset, Buffer.byteLength(a0));
  fs.appendFileSync(a, a1.slice(-9));
  fs.appendFileSync(c, c1);
  const incremental = await read();
  const freshDb = new CompanyDatabase(path.join(f.dir, "fresh.db"));
  try {
    assert.deepEqual(incremental.byRole, (await mk(freshDb).getMetrics()).byRole);
  } finally { freshDb.close(); }
  assert.equal(incremental.summary.totalTokens, 55);
  f.save(c + ".zst", zstdCompressSync(Buffer.from(c0)));
  assert.equal((await read()).summary.totalTokens, 55, "active file wins over coexisting archive");
  fs.unlinkSync(c);
  f.save(c + ".zst", zstdCompressSync(Buffer.from(c0 + c1)));
  fs.writeFileSync(a, jsonl(agy("USER_INPUT", { content: head("ceo") }), agy("PLANNER_RESPONSE", { input_tokens: 3 })));
  const afterRotate = await read();
  assert.deepEqual([afterRotate.summary.totalTokens, afterRotate.summary.sessions], [36, 2]);
  assert.equal(db.db.prepare("SELECT source_path FROM session_metrics_cache WHERE runtime = 'codex'").get().source_path, c + ".zst");
  fs.unlinkSync(c + ".zst"); fs.unlinkSync(a);
  assert.deepEqual((await mk(db).getMetrics(true)).byRole, afterRotate.byRole, "retention persists after service restart");
});

test("org metrics invalidate derived totals and prompt ownership when the configured scope changes", async t => {
  const f = fixture(t), db = new CompanyDatabase(path.join(f.dir, "test.db"));
  t.after(() => db.close());
  const registry = { list: () => [{ id: "ceo" }] };
  const mk = (companyName, coverage) => createRoleMetricsService({ db, registry, companyName, coverage, ...f });
  const receipt = jsonl(agy("USER_INPUT", { content: head("ceo") }),
    agy("PLANNER_RESPONSE", { created_at: before, input_tokens: 100 }),
    agy("PLANNER_RESPONSE", { input_tokens: 10 }));
  const file = f.agy(1, receipt);
  assert.equal((await mk("Agent Company").getMetrics()).summary.totalTokens, 110);
  assert.equal((await mk("Another Company").getMetrics()).summary.totalTokens, 0);
  assert.equal((await mk("Agent Company").getMetrics()).summary.totalTokens, 110);
  fs.unlinkSync(file);
  assert.equal((await mk("Agent Company", coverage).getMetrics()).summary.totalTokens, 0);
  f.agy(1, receipt);
  assert.equal((await mk("Agent Company", coverage).getMetrics()).summary.totalTokens, 10);
});

test("org metrics API is authenticated and coalesces forced scans with a warm cache", async t => {
  const prevToken = process.env.AGENT_COMPANY_AUTH_TOKEN;
  delete process.env.AGENT_COMPANY_AUTH_TOKEN;
  t.after(() => {
    if (prevToken === undefined) delete process.env.AGENT_COMPANY_AUTH_TOKEN;
    else process.env.AGENT_COMPANY_AUTH_TOKEN = prevToken;
  });
  const f = fixture(t);
  f.save(path.join(f.dir, ".env.local"), "AGENT_COMPANY_AUTH_TOKEN=org-metrics-fixture\n");
  const broken = '{"type":"event_msg","payload":{"type":"token_count"\n';
  f.codex(1, jsonl(user("ceo")) + broken + jsonl(token(7, 0, 1)));
  let clock = Date.parse(after);
  const app = createCompanyApp({ companyDir: f.dir, startBackground: false, roleMetricsOptions: {
    codexDir: f.codexDir, agyDir: f.agyDir, now: () => clock++,
  }});
  t.after(() => app.close());
  app.registry.saveRole({ id: "ceo", tier: 1, runtime: "mock", reportsTo: "owner" });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${app.server.address().port}/api/org/metrics`;
  assert.equal((await fetch(endpoint)).status, 401);
  const get = async (q = "") => {
    const res = await fetch(endpoint + q, { headers: { Authorization: "Bearer org-metrics-fixture" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    return res.json();
  };
  const cold = await get();
  assert.equal(cold.summary.totalTokens, 8, "valid usage after a broken JSON line is still counted");
  assert.equal(cold.byRole.ceo.cacheHitRate, 0);
  assert.equal((await get()).refreshedAt, cold.refreshedAt);
  clock += 5000;
  let scans = 0;
  const scan = app.db.listSessionMetricsCache.bind(app.db);
  app.db.listSessionMetricsCache = () => { scans++; return scan(); };
  const [first, second] = await Promise.all([get("?refresh=1"), get("?refresh=1")]);
  assert.equal(scans, 1);
  assert.equal(first.refreshedAt, second.refreshedAt);
  assert.notEqual(first.refreshedAt, cold.refreshedAt);
});

test("Codex adapter preserves a real zero cache hit and distinguishes absent usage", { skip: process.platform === "win32" }, async t => {
  const f = fixture(t), out = [61, 0, null];
  for (const cached of out) {
    const file = f.save(path.join(f.dir, `codex-${cached}`), `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => console.log(${JSON.stringify(JSON.stringify({ type: "turn.completed",
  usage: { input_tokens: 80, output_tokens: 9, ...(cached !== null ? { cached_input_tokens: cached } : {}) },
}))}));
`);
    fs.chmodSync(file, 0o700);
    const result = await runCodexWorker({ role: { id: "ceo" }, prompt: "metrics", cwd: f.dir, codexBin: file, timeoutSec: 5 });
    assert.deepEqual([result.inputTokens, result.outputTokens, result.cacheReadTokens], [80, 9, cached]);
  }
});

const radialRoles = [
  { id: "ceo", tier: 1, reportsTo: "owner" },
  { id: "ops-lead", tier: 2, reportsTo: "ceo", name: "工程与交付总监" },
  { id: "ops-eng", tier: 3, reportsTo: "ops-lead", name: "运维与评测脚本工程师" },
  { id: "platform-lead", tier: 2, reportsTo: "ceo", name: "公司架构设计总监" },
  { id: "kernel-lead", tier: 2, reportsTo: "ceo", name: "算子与性能优化总监" },
  ...["a", "b", "c", "d"].map(id => ({ id, tier: 3, reportsTo: "kernel-lead", name: "算子工程师 " + id })),
  { id: "deep", tier: 4, reportsTo: "a" },
  { id: "temp", tier: 3, reportsTo: "ops-lead", temporary: true },
];
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

test("organization radial layout centers the sole executive and allocates wider sectors to larger teams", () => {
  const { nodes } = layoutOrganization(radialRoles, { byRole: { "ops-eng": { totalTokens: 1e9 } } });
  const owner = nodes.get("owner"), ceo = nodes.get("ceo");
  assert.deepEqual([ceo.x, ceo.y, owner.x, owner.y], [0, 0, 0, -114]);
  assert.equal(ceo.parent, owner);
  assert.equal(nodes.has("temp"), false);
  assert.equal(nodes.get("deep").parent, nodes.get("a"));
  assert.equal(Math.round(distance(ceo, nodes.get("kernel-lead"))), 255);
  assert.deepEqual([nodes.get("a"), nodes.get("b"), nodes.get("deep")].map(n => Math.round(distance(ceo, n))), [403, 453, 580]);
  assert.ok(nodes.get("ops-eng").r > nodes.get("c").r);
  const circle = [...nodes.values()];
  for (const [i, a] of circle.entries()) {
    for (const b of circle.slice(i + 1)) assert.ok(distance(a, b) > a.r + b.r, `${a.person.id} and ${b.person.id}`);
  }
  const fallback = layoutOrganization([...radialRoles, { id: "lead", tier: 1, reportsTo: "owner" }]).nodes;
  assert.deepEqual([fallback.get("owner").x, fallback.get("owner").y], [0, 0]);
});

test("dragging a star pulls parent and child, then dissipates energy and separates labels", () => {
  const sim = layoutOrganization(radialRoles);
  const center = sim.nodes.get("ceo"), lead = sim.nodes.get("ops-lead"), child = sim.nodes.get("ops-eng");
  const starts = [center, lead, child].map(({ x, y }) => ({ x, y }));
  sim.grabbed = "ops-lead";
  lead.x += 130;
  lead.y += 85;
  for (let i = 0; i < 40; i++) stepOrgPhysics(sim);
  assert.ok(distance(center, starts[0]) > 5);
  assert.ok(distance(child, starts[2]) > 5);
  assert.ok(distance(lead, starts[1]) > 150);
  sim.grabbed = null;
  let energy;
  for (let i = 0; i < 240; i++) energy = stepOrgPhysics(sim);
  assert.ok(energy < .04);
  assert.ok(distance(lead, starts[1]) < 5);
  const nodes = [...sim.nodes.values()];
  for (const [i, a] of nodes.entries()) {
    for (const b of nodes.slice(i + 1)) {
      assert.ok(Math.abs(a.x - b.x) >= a.halfWidth + b.halfWidth - 8 ||
        Math.abs(a.y - b.y) >= a.halfHeight + b.halfHeight - 8, `${a.person.id} / ${b.person.id}`);
    }
  }
});
