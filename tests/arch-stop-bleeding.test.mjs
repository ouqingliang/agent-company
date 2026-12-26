import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createCompanyApp } from "../src/server.mjs";
import { assertSafeWorkspaceWrite, MAX_WORKSPACE_WRITE_BYTES } from "../src/core/file-guard.mjs";
import { computeCodexUsageDelta } from "../src/execution/adapters/codex-adapter.mjs";
import { wakeDelegationCaller } from "../src/core/delegation.mjs";
import { buildResumeRoleAnchor, buildRoleSystemPrompt } from "../src/execution/prompt-builder.mjs";
import {
  AGY_MODELS_TIMEOUT_MS,
  getRuntimeCatalog,
  refreshAntigravityModelsAsync,
  resetRuntimeCatalogCache,
} from "../src/execution/runtime-catalog.mjs";
import { canSwitchQuotaModel } from "../src/core/model-quota-recovery.mjs";
import { BARRIER_STATUS, TASK_STATUS } from "../src/domain/types.mjs";

const execFileAsync = promisify(execFile);
const CO_BIN = path.resolve(import.meta.dirname, "../bin/co.mjs");

for (const key of Object.keys(process.env)) {
  if (key === "PORT" || key.startsWith("AGENT_COMPANY_")) delete process.env[key];
}

function makeCompany(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stop-bleeding-"));
  const companyDir = path.join(root, "hq");
  fs.mkdirSync(companyDir, { recursive: true });
  const app = createCompanyApp({ companyDir, startBackground: false, ...opts });
  t.after(async () => {
    try { await app.orchestrator.waitForDrain(); } catch {}
    await app.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  const write = (rel, content) => {
    const full = path.join(companyDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
    return full;
  };
  return { root, companyDir, app, write };
}

test("Fix 1: MemoryStore indexes only depth 2-4 SUMMARY.md and keeps >14d workspaces docs recallable via continuous decay", async (t) => {
  const { app, write } = makeCompany(t);
  const token = "fix1-search-token";
  write(".env.local", `AGENT_COMPANY_AUTH_TOKEN=${token}\n`);
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  write("workspaces/SUMMARY.md", "depthOneExcluded 一层不应入索引");
  write("workspaces/ceo/SUMMARY.md", "depthTwoIncluded 二层摘要");
  write("workspaces/ceo/task-a/SUMMARY.md", "depthThreeIncluded 三层摘要");
  write("workspaces/ceo/task-a/sub/SUMMARY.md", "depthFourIncluded 四层摘要");
  write("workspaces/ceo/task-a/sub/deep/SUMMARY.md", "depthFiveExcluded 五层不应入索引");
  write("workspaces/ceo/task-a/draft.md", "plainDraftExcluded 草稿不应入索引");

  for (const hit of ["depthTwoIncluded", "depthThreeIncluded", "depthFourIncluded"]) {
    assert.equal(app.memoryStore.search(hit).length, 1, hit);
  }
  for (const miss of ["depthOneExcluded", "depthFiveExcluded", "plainDraftExcluded"]) {
    assert.equal(app.memoryStore.search(miss).length, 0, miss);
  }

  const oldFile = write("workspaces/ceo/legacy-task/SUMMARY.md", "expiredFourteenDaysToken 历史结论");
  const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldFile, fifteenDaysAgo, fifteenDaysAgo);
  write("archive/legacy-archive.md", "archiveOnlyToken 归档结论");

  // No 14-day hard cutoff: old workspace docs remain recallable in default search & workspaces scope (not moved into archive)
  assert.equal(app.memoryStore.search("expiredFourteenDaysToken").length, 1);
  assert.equal(app.memoryStore.search("expiredFourteenDaysToken", { scope: "archive" }).length, 0);
  // archive/ directory still respects includeArchive semantics
  assert.equal(app.memoryStore.search("archiveOnlyToken").length, 0);
  assert.equal(app.memoryStore.search("archiveOnlyToken", { includeArchive: true }).length, 1);

  const cliDefault = JSON.parse(
    (await execFileAsync(process.execPath, [CO_BIN, "mem", "search", "expiredFourteenDaysToken", "--json"], {
      env: { ...process.env, AGENT_COMPANY_URL: base, AGENT_COMPANY_AUTH_TOKEN: token },
    })).stdout
  );
  assert.equal(cliDefault.results.length, 1);

  const cliWithArchive = JSON.parse(
    (await execFileAsync(process.execPath, [CO_BIN, "mem", "search", "archiveOnlyToken", "--include-archive", "--json"], {
      env: { ...process.env, AGENT_COMPANY_URL: base, AGENT_COMPANY_AUTH_TOKEN: token },
    })).stdout
  );
  assert.equal(cliWithArchive.results.length, 1);
});

test("Fix 2: assertSafeWorkspaceWrite blocks .git and >10MB writes under workspaces/ while keeping external repos & <=10MB docs allowed", (t) => {
  const { root, companyDir, app } = makeCompany(t);
  const paths = { companyDir };
  const opts = { paths, role: "platform-dev" };

  // 1) Block .git and nested .git/... under companyDir/workspaces/
  for (const bad of [
    path.join(companyDir, "workspaces", "ceo", ".git"),
    path.join(companyDir, "workspaces", "ceo", "repo", ".git", "HEAD"),
    path.join(companyDir, "workspaces", "ceo", "repo", ".GIT", "config"),
  ]) {
    const res = assertSafeWorkspaceWrite(bad, opts);
    assert.equal(res.ok, false, bad);
    assert.equal(res.status, 403, bad);
    assert.match(res.error, /\.git/);
  }

  // 2) Block >10MB declared bytes or existing >10MB file under workspaces/
  const wsDoc = path.join(companyDir, "workspaces", "ceo", "task-big", "SUMMARY.md");
  const tooBigByBytes = assertSafeWorkspaceWrite(wsDoc, { ...opts, bytes: MAX_WORKSPACE_WRITE_BYTES + 1 });
  assert.equal(tooBigByBytes.ok, false);
  assert.equal(tooBigByBytes.status, 413);

  const tooBigByContentBytes = assertSafeWorkspaceWrite(wsDoc, { ...opts, contentBytes: MAX_WORKSPACE_WRITE_BYTES + 1024 });
  assert.equal(tooBigByContentBytes.ok, false);
  assert.equal(tooBigByContentBytes.status, 413);

  // Exact 10MB boundary is allowed
  assert.equal(assertSafeWorkspaceWrite(wsDoc, { ...opts, bytes: MAX_WORKSPACE_WRITE_BYTES }).ok, true);

  // Existing oversized file on disk is rejected even without bytes param
  fs.mkdirSync(path.dirname(wsDoc), { recursive: true });
  const existingBig = path.join(companyDir, "workspaces", "ceo", "task-big", "matrix.bin");
  fs.writeFileSync(existingBig, Buffer.alloc(MAX_WORKSPACE_WRITE_BYTES + 16));
  const diskRes = assertSafeWorkspaceWrite(existingBig, opts);
  assert.equal(diskRes.ok, false);
  assert.equal(diskRes.status, 413);

  // 3) External worktree/code repos are unaffected (.git and >10MB allowed outside workspaces/)
  const externalGit = path.join(root, "worktrees", "feat-branch", ".git", "HEAD");
  const externalBig = path.join(root, "worktrees", "feat-branch", "artifact.bin");
  assert.equal(assertSafeWorkspaceWrite(externalGit, opts).ok, true);
  assert.equal(assertSafeWorkspaceWrite(externalBig, { ...opts, bytes: MAX_WORKSPACE_WRITE_BYTES + 4096 }).ok, true);

  // 4) MemoryStore normal write still succeeds
  const written = app.memoryStore.writeFile("topics/guard-check.md", "ok");
  assert.equal(written.bytes, 2);
});

test("Fix 3a: Codex usage records per-turn deltas (non-negative on reset/rollback) and getStats deduplicates legacy cumulative rows", { skip: process.platform === "win32" }, async (t) => {
  // Pure unit checks for computeCodexUsageDelta
  assert.deepEqual(computeCodexUsageDelta({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 600 }, null), {
    inputTokens: 1000, outputTokens: 100, cacheReadTokens: 600,
  });
  assert.deepEqual(
    computeCodexUsageDelta({ inputTokens: 1600, outputTokens: 180, cacheReadTokens: 1050 }, { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 600 }),
    { inputTokens: 600, outputTokens: 80, cacheReadTokens: 450 }
  );
  // Compaction / session rollback -> counter dropped -> non-negative fallback to current
  assert.deepEqual(
    computeCodexUsageDelta({ inputTokens: 400, outputTokens: 40, cacheReadTokens: 100 }, { inputTokens: 1600, outputTokens: 180, cacheReadTokens: 1050 }),
    { inputTokens: 400, outputTokens: 40, cacheReadTokens: 100 }
  );

  // Real Codex exec protocol multi-turn integration
  const { companyDir, app } = makeCompany(t);
  const counterFile = path.join(companyDir, "codex-turn.json");
  const fakeCodex = path.join(companyDir, "fake-codex");
  fs.writeFileSync(
    fakeCodex,
    `#!${process.execPath}
const fs = require("node:fs");
const file = ${JSON.stringify(counterFile)};
const turns = [
  { thread: "codex-th-1", in: 1000, out: 100, cached: 400 },
  { thread: "codex-th-1", in: 1700, out: 160, cached: 950 },
  { thread: "codex-th-1", in: 2200, out: 210, cached: 1300 },
  // Rollback / compaction drop on turn 4
  { thread: "codex-th-1", in: 500, out: 50, cached: 100 },
];
let idx = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).idx : 0;
const cur = turns[Math.min(idx, turns.length - 1)];
fs.writeFileSync(file, JSON.stringify({ idx: idx + 1 }));
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "thread.started", thread_id: cur.thread }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "turn " + (idx + 1) } }));
  // Emit turn.completed twice with identical cumulative usage to verify no double-counting inside one process
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: cur.in, output_tokens: cur.out, cached_input_tokens: cur.cached } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: cur.in, output_tokens: cur.out, cached_input_tokens: cur.cached } }));
});
`,
    { mode: 0o700 }
  );

  app.configStore.saveConfig({ defaultCwd: companyDir, runtimeDefaults: { codexBin: fakeCodex } });
  app.registry.saveRole({ id: "dev", name: "Dev", tier: 3, reportsTo: "ceo", runtime: "codex", model: "gpt-6.3-astra" });

  for (let i = 0; i < 4; i++) {
    await app.orchestrator.executeRoleRun({ roleId: "dev", prompt: `turn ${i + 1}` });
  }
  const runs = app.db.listRunsByRole("dev", 10).reverse();
  assert.deepEqual(
    runs.map((r) => [r.input_tokens, r.output_tokens, r.cache_read_tokens]),
    [
      [1000, 100, 400],
      [700, 60, 550],
      [500, 50, 350],
      [500, 50, 100],
    ]
  );

  // Legacy cumulative rows + interrupted 0-token row between them -> getStats deduplicates cleanly
  app.db.db.exec(`
    INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, output_tokens, token_accounting, started_at)
    VALUES
      ('legacy-1', 'ceo', 'sess-legacy', 'owner_chat', 'codex', 'gpt-6.3-astra', 'completed', 10000, 500, 'cumulative', '2026-12-10T01:00:00Z'),
      ('legacy-abort', 'ceo', 'sess-legacy', 'owner_chat', 'codex', 'gpt-6.3-astra', 'aborted', 0, 0, 'cumulative', '2026-12-10T01:01:00Z'),
      ('legacy-2', 'ceo', 'sess-legacy', 'owner_chat', 'codex', 'gpt-6.3-astra', 'completed', 13000, 700, 'cumulative', '2026-12-10T01:02:00Z'),
      ('legacy-3', 'ceo', 'sess-legacy', 'owner_chat', 'codex', 'gpt-6.3-astra', 'completed', 15000, 850, 'cumulative', '2026-12-10T01:03:00Z');
  `);
  const stats = app.orchestrator.getCombinedStats();
  // New delta runs sum = 1000+700+500+500 = 2700 in, 260 out; legacy dedup = 15000 in, 850 out -> total 17700 in, 1110 out
  assert.equal(stats.totalInputTokens, 17700);
  assert.equal(stats.totalOutputTokens, 1110);
});

test("Fix 3b: Aborted, hard-timeout and failed runs record real durationMs and partial tokens", { skip: process.platform === "win32" }, async (t) => {
  const { companyDir, app } = makeCompany(t);
  const slowFailCodex = path.join(companyDir, "slow-fail-codex");
  fs.writeFileSync(
    slowFailCodex,
    `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "partial-th" }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 320, output_tokens: 45, cached_input_tokens: 120 } }));
  setTimeout(() => {
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "boom after partial usage" } }));
    process.exit(1);
  }, 60);
});
`,
    { mode: 0o700 }
  );
  app.configStore.saveConfig({ defaultCwd: companyDir, runtimeDefaults: { codexBin: slowFailCodex } });
  app.registry.saveRole({ id: "dev", name: "Dev", tier: 3, reportsTo: "ceo", runtime: "codex", model: "gpt-6.3-astra" });

  await assert.rejects(() => app.orchestrator.executeRoleRun({ roleId: "dev", prompt: "trigger failure" }), /boom after partial usage/);
  const [failedRun] = app.db.listRunsByRole("dev", 5);
  assert.equal(failedRun.status, "failed");
  assert.ok(failedRun.duration_ms >= 40, `expected real duration_ms, got ${failedRun.duration_ms}`);
  assert.equal(failedRun.input_tokens, 320);
  assert.equal(failedRun.output_tokens, 45);
  assert.equal(failedRun.cache_read_tokens, 120);

  // Abort branch also records real durationMs
  app.registry.saveRole({ id: "mock-dev", name: "MockDev", tier: 3, reportsTo: "ceo", runtime: "mock" });
  const runPromise = app.orchestrator.executeRoleRun({ roleId: "mock-dev", prompt: "__SIMULATE_SLOW_MS:1000__" });
  await new Promise((r) => setTimeout(r, 60));
  app.orchestrator.abortRoleRun("mock-dev", { requestedBy: "ceo", reason: "test abort" });
  await assert.rejects(() => runPromise, { code: "ABORTED" });
  const [abortedRun] = app.db.listRunsByRole("mock-dev", 5);
  assert.equal(abortedRun.status, "aborted");
  assert.ok(abortedRun.duration_ms >= 40, `expected aborted duration_ms >= 40, got ${abortedRun.duration_ms}`);
});

test("Fix 4: Stale callback interception, cwd-normalized coalescing, and soft-inject execution-only durationMs", { skip: process.platform === "win32" }, async (t) => {
  const { companyDir, app } = makeCompany(t);
  const { orchestrator: orch, db } = app;
  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock" });
  app.registry.saveRole({ id: "ops-lead", name: "Ops", tier: 2, reportsTo: "ceo", runtime: "mock" });
  app.registry.saveRole({ id: "research-lead", name: "Research", tier: 2, reportsTo: "ceo", runtime: "mock" });

  // 4a) Failed/aborted parent task -> wakeDelegationCaller skips waking caller, writes callback_skipped, settles inbox
  const failedParent = db.createTask({
    id: "task-parent-aborted", title: "已中止主单", description: "parent", createdBy: "owner", assignedTo: "ceo",
  });
  db.updateTask(failedParent.id, { status: TASK_STATUS.FAILED, resultSummary: "已中止: 老板取消" });
  const childOfAborted = db.createTask({
    id: "task-child-stale-1", parentId: failedParent.id, title: "子单1", description: "child", createdBy: "ceo", assignedTo: "ops-lead",
  });
  db.createRun({ id: "run-child-1", roleId: "ops-lead", taskId: childOfAborted.id, triggerType: "delegation", runtime: "mock", model: "mock-1" });
  const inbox1 = db.addCeoInboxItem({ fromRole: "ops-lead", taskId: childOfAborted.id, title: "子单完成", summary: "done" });

  const skipped1 = await wakeDelegationCaller(orch, {
    callerRoleId: "ceo", toRole: "ops-lead", task: childOfAborted, cwd: companyDir, depth: 0,
    status: TASK_STATUS.DONE, summary: "迟到回报", inboxItemId: inbox1.id,
  });
  assert.equal(skipped1.skippedStale, true);
  assert.equal(db.listChildTasks(childOfAborted.id).length, 0, "must not create [异步回推审阅]");
  assert.equal(db.getCeoInboxItem(inbox1.id).status, "processed");
  assert.ok(db.listRunTraceEvents("run-child-1").some((e) => e.event_type === "callback_skipped"));

  // Pre-completed parent (status='done' while waiting for async child) is NOT stale;
  // replay after upstream_reported_at IS skipped cleanly.
  const oldDoneParent = db.createTask({
    id: "task-parent-old-done", title: "等待子任务的已完成回合主单", description: "done", createdBy: "owner", assignedTo: "ceo",
  });
  db.updateTask(oldDoneParent.id, { status: TASK_STATUS.DONE, resultSummary: "已派下去" });
  db.db.prepare("UPDATE tasks SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(oldDoneParent.id);
  const childOfOldDone = db.createTask({
    id: "task-child-stale-2", parentId: oldDoneParent.id, title: "子单2", description: "child", createdBy: "ceo", assignedTo: "ops-lead",
  });
  db.tryClaimUpstreamReport(childOfOldDone.id);
  const skipped2 = await wakeDelegationCaller(orch, {
    callerRoleId: "ceo", toRole: "ops-lead", task: childOfOldDone, cwd: companyDir, depth: 0,
    status: TASK_STATUS.DONE, summary: "重复回报",
  });
  assert.equal(skipped2.skippedStale, true);
  assert.equal(db.listChildTasks(childOfOldDone.id).length, 0);

  // Terminal barrier on parent -> skipped
  const barrier = db.createBarrier({ id: "bar-done", title: "批次", callerRole: "ceo" });
  db.updateBarrier(barrier.id, { status: BARRIER_STATUS.COMPLETED });
  const parentWithBarrier = db.createTask({
    id: "task-parent-bar", barrierId: barrier.id, title: "批次任务", description: "b", createdBy: "ceo", assignedTo: "ops-lead",
  });
  const childOfBar = db.createTask({
    id: "task-child-bar", parentId: parentWithBarrier.id, title: "子单3", description: "c", createdBy: "ops-lead", assignedTo: "research-lead",
  });
  const skipped3 = await wakeDelegationCaller(orch, {
    callerRoleId: "ops-lead", toRole: "research-lead", task: childOfBar, cwd: companyDir, depth: 0,
    status: TASK_STATUS.DONE, summary: "批次已结",
  });
  assert.equal(skipped3.skippedStale, true);

  // 4b) Coalescing ignores raw cwd formatting differences (null vs defaultDir vs trailing slash)
  const ceoDefaultDir = app.registry.get("ceo").defaultDir;
  const gate = Promise.withResolvers();
  const busy = orch.enqueueForRole("ceo", () => gate.promise);
  const tA = db.createTask({ id: "coal-a", title: "交付A", description: "a", createdBy: "ceo", assignedTo: "ops-lead" });
  const tB = db.createTask({ id: "coal-b", title: "交付B", description: "b", createdBy: "ceo", assignedTo: "research-lead" });
  const c1 = wakeDelegationCaller(orch, {
    callerRoleId: "ceo", toRole: "ops-lead", task: tA, cwd: null, depth: 0, status: TASK_STATUS.DONE, summary: "COAL_ONE",
  });
  const c2 = wakeDelegationCaller(orch, {
    callerRoleId: "ceo", toRole: "research-lead", task: tB, cwd: ceoDefaultDir + path.sep, depth: 0, status: TASK_STATUS.DONE, summary: "COAL_TWO",
  });
  assert.equal(orch.getEmployeeState("ceo").queuedCount, 1, "should coalesce null cwd and defaultDir/ into one queued wakeup");
  gate.resolve();
  await Promise.all([busy, c1, c2]);
  const cbRuns = db.listRunsByRole("ceo", 10).filter((r) => r.trigger_type === "async_delegate_callback");
  assert.equal(cbRuns.length, 1);
  assert.match(cbRuns[0].prompt_preview, /COAL_ONE[\s\S]*COAL_TWO/);
  for (const tid of [tA.id, tB.id]) {
    const rev = db.listChildTasks(tid)[0];
    assert.equal(rev.status, TASK_STATUS.DONE, `merged review task for ${tid} must be marked DONE`);
  }

  // 4c) Soft-inject durationMs counts only actual execution time, NOT pre-queue host wait time
  const fakeAgy = path.join(companyDir, "fake-agy-timing");
  fs.writeFileSync(
    fakeAgy,
    `#!${process.execPath}
const { createInterface } = require("node:readline");
(async () => {
  let turns = 0;
  for await (const line of createInterface({ input: process.stdin })) {
    turns++;
    if (turns === 1) {
      setTimeout(() => {
        console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "host done", conversation_id: "agy-conv-1", usage: { input_tokens: 100, output_tokens: 20 } } }));
      }, 320);
    } else {
      setTimeout(() => {
        console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, type: "THINKING", state: "RUNNING" } }));
        setTimeout(() => {
          console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "inject done", conversation_id: "agy-conv-1", usage: { input_tokens: 140, output_tokens: 30 } } }));
        }, 25);
      }, 340);
    }
  }
})();
`,
    { mode: 0o700 }
  );
  app.configStore.saveConfig({ defaultCwd: companyDir, runtimeDefaults: { antigravityBin: fakeAgy } });
  app.registry.saveRole({ id: "agy-lead", name: "AgyLead", tier: 2, reportsTo: "ceo", runtime: "antigravity-cli", model: "gemini-helium-high", thinking: "high" });

  const hostRunP = orch.executeRoleRun({ roleId: "agy-lead", prompt: "long host work" });
  while (!orch.activeLiveChannels.has("agy-lead")) await new Promise((r) => setTimeout(r, 10));
  const injRes = await orch.executeRoleRun({ roleId: "agy-lead", prompt: "quick injected callback", triggerType: "async_delegate_callback" });
  await hostRunP;
  assert.equal(injRes.softInjected, true);
  const injRun = db.listRunsByRole("agy-lead", 10).find((r) => r.trigger_type === "async_delegate_callback");
  assert.ok(injRun, "expected persisted soft-inject run");
  assert.ok(injRun.duration_ms < 200, `expected execution-only durationMs (<200ms), got ${injRun.duration_ms}ms`);
});

test("Fix 5a/5b/5c: Slim resume anchor, 0-Token wait-for-idle upgrade queue, and 3x idle self-poll stop-loss", async (t) => {
  // 5a) Slim resume anchor vs cold prompt & contextDelta
  const ceo = { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner" };
  const reports = [{ id: "platform-lead", name: "架构总监", tier: 2, title: "平台架构" }];
  const cold = buildRoleSystemPrompt({ role: ceo, directReports: reports, companyConfig: { name: "HQ" }, cwd: "/tmp" });
  const steady = buildResumeRoleAnchor({ role: ceo, directReports: reports, companyConfig: { name: "HQ" }, cwd: "/tmp" });
  const changed = buildResumeRoleAnchor({
    role: ceo, directReports: reports, companyConfig: { name: "HQ" }, cwd: "/tmp",
    contextDelta: { prevHash: "111111111111", nextHash: "222222222222", indexPath: "memory/INDEX.md" },
  });
  assert.ok(steady.length < cold.length * 0.4, `expected slim resume anchor, got ${steady.length} vs ${cold.length}`);
  assert.match(steady, /invoke_subagent/);
  assert.match(steady, /platform-lead/);
  assert.doesNotMatch(steady, /老板明确交办的活默认即一次性闭环授权/);
  assert.match(steady, /禁结尾反问要不要办/);
  assert.match(changed, /\[上下文变更提示\]/);
  assert.match(changed, /老板明确交办的活默认即一次性闭环授权/);

  // 5b) 0-Token wait-for-idle upgrade queue (409 mentions --wait, idempotent enqueue, status, cancel, auto-trigger on idle)
  const exitCodes = [];
  let gateCalls = 0;
  const { app, write } = makeCompany(t, {
    upgradeGateFn: () => {
      gateCalls++;
      return { ok: true, stage: "ready_to_reload" };
    },
    onUpgradeExit: (code) => exitCodes.push(code),
    upgradeExitDelayMs: 10,
    isUnderWatchdog: () => true,
  });
  const token = "upgrade-wait-token";
  write(".env.local", `AGENT_COMPANY_AUTH_TOKEN=${token}\n`);
  app.registry.saveRole({ id: "ops-lead", name: "Ops", tier: 2, reportsTo: "ceo", runtime: "mock" });
  app.registry.saveRole({ id: "platform-lead", name: "Platform", tier: 2, reportsTo: "ceo", runtime: "mock" });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const reqApi = (method, p, body, role = "platform-lead") =>
    fetch(base + p, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "x-caller-role": role,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  // Start slow work on ops-lead
  const execId = app.orchestrator._registerActiveExecution({ roleId: "ops-lead", taskId: "busy-task-1", triggerType: "delegation_async" });
  // Without --wait -> 409 and error mentions --wait
  const conflictRes = await reqApi("POST", "/api/system/upgrade", { requestedBy: "platform-lead" });
  assert.equal(conflictRes.status, 409);
  const conflictBody = await conflictRes.json();
  assert.match(conflictBody.error, /--wait/);
  assert.equal(gateCalls, 0);

  // With waitForIdle: true -> queued, idempotent on second call, visible via GET, cancellable
  const q1 = await (await reqApi("POST", "/api/system/upgrade", { requestedBy: "platform-lead", waitForIdle: true, commitMessage: "idle up" })).json();
  assert.equal(q1.ok, true);
  assert.equal(q1.stage, "waiting_for_idle");
  assert.equal(q1.alreadyQueued, false);

  const q2 = await (await reqApi("POST", "/api/system/upgrade", { requestedBy: "platform-lead", waitForIdle: true })).json();
  assert.equal(q2.alreadyQueued, true);

  const status1 = await (await reqApi("GET", "/api/system/upgrade")).json();
  assert.equal(status1.pendingUpgrade?.stage, "waiting_for_idle");

  const cancelled = await (await reqApi("POST", "/api/system/upgrade", { requestedBy: "platform-lead", cancel: true })).json();
  assert.equal(cancelled.cancelled, true);
  assert.equal((await (await reqApi("GET", "/api/system/upgrade")).json()).pendingUpgrade, null);

  // Re-queue via CLI --wait and release active work -> triggers 0-token gate + drain + exit(42) with ZERO LLM runs
  const runsBefore = app.db.listRecentRuns(50).length;
  const cliOut = JSON.parse(
    (await execFileAsync(process.execPath, [CO_BIN, "self-upgrade", "--wait", "--commit", "auto idle"], {
      env: { ...process.env, AGENT_COMPANY_URL: base, AGENT_COMPANY_AUTH_TOKEN: token, AGENT_COMPANY_CALLER_ROLE: "platform-lead" },
    })).stdout
  );
  assert.equal(cliOut.stage, "waiting_for_idle");
  assert.equal(gateCalls, 0);

  app.orchestrator._finishActiveExecution(execId);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(gateCalls, 1);
  assert.deepEqual(exitCodes, [42]);
  assert.equal(app.db.listRecentRuns(50).length, runsBefore, "wait-for-idle upgrade must wake 0 LLM turns");

  // 5c) Self-poll 3x no-output stop-loss (does NOT false-trip --when-file or productive checks)
  const { companyDir: pollDir, app: appPoll } = makeCompany(t);
  const idleCodex = path.join(pollDir, "idle-poll-codex");
  fs.writeFileSync(
    idleCodex,
    `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "poll-th" }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "仍有在途任务，未空闲，继续等待升级窗口" } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
});
`,
    { mode: 0o700 }
  );
  appPoll.configStore.saveConfig({ defaultCwd: pollDir, runtimeDefaults: { codexBin: idleCodex } });
  appPoll.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock" });
  appPoll.registry.saveRole({ id: "platform-lead", name: "Platform", tier: 2, reportsTo: "ceo", runtime: "codex", model: "gpt-6.3-astra" });
  const notices = [];
  appPoll.orchestrator.on("sse", (ev) => {
    if (ev.type === "role_notice") notices.push(ev);
  });

  // Create an interval self-poll job that produces "仍有在途任务，未空闲，继续等待升级窗口" every time
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  const pollJob = appPoll.db.createScheduledJob({
    title: "检查空闲升级窗口 #1",
    fromRole: "platform-lead",
    toRole: "platform-lead",
    description: "核查空闲升级窗口",
    scheduleType: "interval",
    intervalSec: 60,
    runAt: pastIso,
  });

  // Fire 3 idle polls -> 3rd completion trips stop-loss and cancels the interval job
  for (let i = 0; i < 3; i++) {
    appPoll.db.updateScheduledJob(pollJob.id, { runAt: pastIso });
    const [r] = await appPoll.scheduler.checkScheduledJobs({ now: new Date() });
    assert.equal(r.outcome, "triggered", `poll ${i + 1}`);
    await appPoll.orchestrator.waitForDrain();
  }
  const stoppedJob = appPoll.db.getScheduledJob(pollJob.id);
  assert.equal(stoppedJob.status, "cancelled");
  assert.match(stoppedJob.last_error, /连续 3\/3 次无实质新产出/);
  const stopLogs = appPoll.db.listTriggerLogs({ limit: 20 }).filter((l) => l.outcome === "stopped_self_poll");
  assert.equal(stopLogs.length, 1);
  assert.ok(notices.some((n) => n.recipient === "platform-lead"));
  assert.ok(notices.some((n) => n.recipient === "ceo"));

  // A 4th newly created `once` self-poll for the same target is immediately blocked at 0-token
  const oncePoll4 = appPoll.db.createScheduledJob({
    title: "检查空闲升级窗口 #4",
    fromRole: "platform-lead",
    toRole: "platform-lead",
    description: "继续等待空闲",
    scheduleType: "once",
    runAt: pastIso,
  });
  const [blocked4] = await appPoll.scheduler.checkScheduledJobs({ now: new Date() });
  assert.equal(blocked4.outcome, "stopped_self_poll");
  assert.equal(appPoll.db.getScheduledJob(oncePoll4.id).status, "cancelled");

  // --when-file watch job is excluded from self-poll stop-loss
  const watchPath = path.join(appPoll.paths.companyDir, "ready-artifact.txt");
  fs.writeFileSync(watchPath, "ok");
  const watchJob = appPoll.db.createScheduledJob({
    title: "检查空闲升级窗口 #5",
    fromRole: "platform-lead",
    toRole: "platform-lead",
    description: "产物就绪后继续处理",
    watchFile: watchPath,
    scheduleType: "once",
    runAt: new Date(Date.now() + 600_000).toISOString(),
  });
  const [watchFired] = await appPoll.scheduler.checkScheduledJobs({ now: new Date() });
  assert.equal(watchFired.outcome, "triggered");
  await appPoll.orchestrator.waitForDrain();

  // Productive self-check with distinct substantive output resets streak and is never tripped
  appPoll.registry.saveRole({ id: "ops-lead", name: "Ops", tier: 2, reportsTo: "ceo", runtime: "mock" });
  const prodJob = appPoll.db.createScheduledJob({
    title: "每日健康巡检",
    fromRole: "ops-lead",
    toRole: "ops-lead",
    description: "巡检并汇报最新指标",
    scheduleType: "interval",
    intervalSec: 60,
    runAt: pastIso,
  });
  const notesDir = path.join(appPoll.registry.get("ops-lead").defaultDir, "daily-notes");
  fs.mkdirSync(notesDir, { recursive: true });
  for (let i = 1; i <= 4; i++) {
    fs.writeFileSync(path.join(notesDir, `note-${i}.md`), `new finding ${i}`);
    appPoll.db.updateScheduledJob(prodJob.id, { runAt: pastIso });
    const [res] = await appPoll.scheduler.checkScheduledJobs({ now: new Date() });
    assert.equal(res.outcome, "triggered", `productive run ${i} must not be tripped`);
    await appPoll.orchestrator.waitForDrain();
  }
  assert.equal(appPoll.db.getScheduledJob(prodJob.id).status, "pending");
});

test("Fix 6: Runtime catalog includes Helium 4 tiers, 10s agy models timeout, and CEO quota recovery supports neon & helium", async (t) => {
  resetRuntimeCatalogCache();
  t.after(() => resetRuntimeCatalogCache());

  assert.equal(AGY_MODELS_TIMEOUT_MS, 10_000);
  const catalog = getRuntimeCatalog({}, process.env);
  const agyModels = catalog.runtimes["antigravity-cli"].models;
  for (const [id, label, thinking] of [
    ["gemini-helium-xhigh", "Gemini Helium (XHigh)", "xhigh"],
    ["gemini-helium-high", "Gemini Helium (High)", "high"],
    ["gemini-helium-medium", "Gemini Helium (Medium)", "medium"],
    ["gemini-helium-low", "Gemini Helium (Low)", "low"],
  ]) {
    const found = agyModels.find((m) => m.id === id);
    assert.ok(found, `missing fallback model ${id}`);
    assert.equal(found.label, label);
    assert.equal(found.defaultThinking, thinking);
  }

  // Slow agy models CLI (>3.5s, <10s) succeeds instead of timing out at 3.5s
  if (process.platform !== "win32") {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-slow-models-"));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const slowAgy = path.join(tmpDir, "agy");
    fs.writeFileSync(
      slowAgy,
      `#!${process.execPath}
setTimeout(() => {
  console.log("gemini-helium-high\\tGemini Helium (High)");
  console.log("gemini-helium-xhigh\\tGemini Helium (XHigh)");
}, 3800);
`,
      { mode: 0o700 }
    );
    const refreshed = await refreshAntigravityModelsAsync({ runtimeDefaults: { antigravityBin: slowAgy } });
    assert.equal(refreshed.source, "agy-cli");
    assert.ok(refreshed.models.some((m) => m.id === "gemini-helium-high"));
  }

  // canSwitchQuotaModel supports gemini-4-neon-* and gemini-helium-* strictly for ceo + antigravity-cli
  for (const model of [
    "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh",
    "gemini-helium-low", "gemini-helium-medium", "gemini-helium-high", "gemini-helium-xhigh",
  ]) {
    assert.equal(canSwitchQuotaModel({ id: "ceo", runtime: "antigravity-cli", model }), true, model);
    assert.equal(canSwitchQuotaModel({ id: "ops-lead", runtime: "antigravity-cli", model }), false, `non-ceo ${model}`);
    assert.equal(canSwitchQuotaModel({ id: "ceo", runtime: "codex", model }), false, `non-agy ${model}`);
  }
  assert.equal(canSwitchQuotaModel({ id: "ceo", runtime: "antigravity-cli", model: "gemini-4-carbon-high" }), false);
});

test("R2 regressions: delegation callback false-positives, self-poll TTL/daily/fired/lifecycle, Codex quota baseline, idle-upgrade microtask & guard/router cleanups", { skip: process.platform === "win32" }, async (t) => {
  // --- Defect 1 regressions (1A scheduled, 1B cross-role --notify, 1C retry chain & natural-language summary) ---
  {
    const { companyDir, app } = makeCompany(t);
    const { orchestrator: orch, db } = app;
    app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock" });
    app.registry.saveRole({ id: "ops-lead", name: "OpsLead", tier: 2, reportsTo: "ceo", runtime: "mock" });
    app.registry.saveRole({ id: "ops-console", name: "OpsConsole", tier: 3, reportsTo: "ops-lead", runtime: "mock" });

    // 1A: Scheduled task (parent finished before scheduled trigger) must NOT be falsely skipped
    const schedParent = db.createTask({
      id: "r2-sched-parent", title: "发起定时监听", description: "p", createdBy: "owner", assignedTo: "ceo",
    });
    db.updateTask(schedParent.id, { status: TASK_STATUS.DONE, resultSummary: "已挂定时监听" });
    db.db.prepare("UPDATE tasks SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(schedParent.id);
    const schedChild = db.createTask({
      id: "r2-sched-child", parentId: schedParent.id, title: "[定时派单] 文件就绪检查",
      description: "check", createdBy: "ceo", assignedTo: "ops-lead",
    });
    const r1a = await wakeDelegationCaller(orch, {
      callerRoleId: "ceo", sourceCallerRole: "ceo", toRole: "ops-lead", task: schedChild,
      cwd: companyDir, depth: 0, status: TASK_STATUS.DONE, summary: "定时检查完成",
    });
    assert.equal(r1a?.skippedStale, undefined);
    assert.equal(db.listChildTasks(schedChild.id).length, 1, "scheduled task callback must wake caller");

    // 1B: Cross-role --notify (ops-lead delegates to ops-console with --notify ceo while ops-lead's parent task is done)
    const leadParent = db.createTask({
      id: "r2-lead-parent", title: "运维部署主单", description: "p", createdBy: "ceo", assignedTo: "ops-lead",
    });
    db.updateTask(leadParent.id, { status: TASK_STATUS.DONE, resultSummary: "已派给 ops-console 并设 --notify ceo" });
    db.db.prepare("UPDATE tasks SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(leadParent.id);
    const consoleChild = db.createTask({
      id: "r2-console-child", parentId: leadParent.id, title: "执行配置上线",
      description: "c", createdBy: "ops-lead", assignedTo: "ops-console",
    });
    const r1b = await wakeDelegationCaller(orch, {
      callerRoleId: "ceo", sourceCallerRole: "ops-lead", toRole: "ops-console", task: consoleChild,
      cwd: companyDir, depth: 0, status: TASK_STATUS.DONE, summary: "上线成功",
    });
    assert.equal(r1b?.skippedStale, undefined);
    assert.equal(db.listChildTasks(consoleChild.id).length, 1, "cross-role --notify callback must wake ceo");

    // 1C-i: Retry chain after failed task -> [异步回推审阅] -> retry child must NOT be poisoned by failed grandparent
    const failedTask1 = db.createTask({
      id: "r2-task-1", title: "初次执行", description: "t1", createdBy: "ceo", assignedTo: "ops-lead",
    });
    db.updateTask(failedTask1.id, { status: TASK_STATUS.FAILED, resultSummary: "Error: transient failure" });
    const review1 = db.createTask({
      id: "r2-review-1", parentId: failedTask1.id, title: "[异步回推审阅] ops-lead: 初次执行",
      description: "review", createdBy: "ops-lead", assignedTo: "ceo",
    });
    const retryTask2 = db.createTask({
      id: "r2-task-2", parentId: review1.id, title: "重试执行", description: "t2", createdBy: "ceo", assignedTo: "ops-lead",
    });
    db.updateTask(review1.id, { status: TASK_STATUS.DONE, resultSummary: "已派重试单" });
    const r1cRetry = await wakeDelegationCaller(orch, {
      callerRoleId: "ceo", sourceCallerRole: "ceo", toRole: "ops-lead", task: retryTask2,
      cwd: companyDir, depth: 0, status: TASK_STATUS.DONE, summary: "重试成功",
    });
    assert.equal(r1cRetry?.skippedStale, undefined);
    assert.equal(db.listChildTasks(retryTask2.id).length, 1, "retry child callback must not be poisoned by failed grandparent");

    // 1C-ii: Natural-language summary mentioning "已取消旧定时" must NOT false-trigger stale interception
    const nlParent = db.createTask({
      id: "r2-nl-parent", title: "正常调度", description: "p", createdBy: "owner", assignedTo: "ceo",
    });
    const nlChild = db.createTask({
      id: "r2-nl-child", parentId: nlParent.id, title: "新派任务", description: "c", createdBy: "ceo", assignedTo: "ops-lead",
    });
    db.updateTask(nlParent.id, { status: TASK_STATUS.DONE, resultSummary: "操作说明：已取消旧定时，现派新单给 ops-lead 跟进。" });
    const r1cNl = await wakeDelegationCaller(orch, {
      callerRoleId: "ceo", sourceCallerRole: "ceo", toRole: "ops-lead", task: nlChild,
      cwd: companyDir, depth: 0, status: TASK_STATUS.DONE, summary: "新单完成",
    });
    assert.equal(r1cNl?.skippedStale, undefined);
    assert.equal(db.listChildTasks(nlChild.id).length, 1, "natural language containing 已取消 must not be falsely skipped");

    // Duplicate callback guard still skips second callback on already-reviewed task
    const dup = await wakeDelegationCaller(orch, {
      callerRoleId: "ceo", sourceCallerRole: "ceo", toRole: "ops-lead", task: nlChild,
      cwd: companyDir, depth: 0, status: TASK_STATUS.DONE, summary: "重复回调",
    });
    assert.equal(dup?.skippedStale, true);
  }

  // --- Defect 2 regressions (TTL expiry, role reset, daily exclusion, fired once untouched, stop/start lifecycle) ---
  {
    const { companyDir, app } = makeCompany(t);
    const idleCodex = path.join(companyDir, "r2-idle-codex");
    fs.writeFileSync(
      idleCodex,
      `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "r2-poll-th" }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "无新变化，继续等待" } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
});
`,
      { mode: 0o700 }
    );
    app.configStore.saveConfig({ defaultCwd: companyDir, runtimeDefaults: { codexBin: idleCodex } });
    app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock" });
    app.registry.saveRole({ id: "platform-lead", name: "Platform", tier: 2, reportsTo: "ceo", runtime: "codex", model: "gpt-6.3-astra" });

    // Lifecycle: start() is idempotent, stop() detaches, subsequent start() re-attaches and receives task_completed
    app.scheduler.start(60_000);
    app.scheduler.start(60_000);
    app.scheduler.stop();
    app.scheduler.start(60_000);
    t.after(() => app.scheduler.stop());

    // 3 consecutive `once` self-polls: 3rd stays `fired` (not mutated to `cancelled`), pending 4th gets cancelled
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const firedOnceIds = [];
    for (let i = 1; i <= 3; i++) {
      const j = app.db.createScheduledJob({
        title: `等待空闲升级 #${i}`, fromRole: "platform-lead", toRole: "platform-lead",
        description: "核查空闲", scheduleType: "once", runAt: pastIso,
      });
      firedOnceIds.push(j.id);
      const [res] = await app.scheduler.checkScheduledJobs({ now: new Date() });
      assert.equal(res.outcome, "triggered");
      await app.orchestrator.waitForDrain();
    }
    assert.equal(app.db.getScheduledJob(firedOnceIds[2]).status, "fired", "completed once job must remain fired");

    // Immediately after trip, a new pending once job is blocked at 0-token
    const blockedNow = app.db.createScheduledJob({
      title: "等待空闲升级 #4", fromRole: "platform-lead", toRole: "platform-lead",
      description: "核查空闲", scheduleType: "once", runAt: pastIso,
    });
    const [bRes] = await app.scheduler.checkScheduledJobs({ now: new Date() });
    assert.equal(bRes.outcome, "stopped_self_poll");
    assert.equal(app.db.getScheduledJob(blockedNow.id).status, "cancelled");

    // After >1h TTL cooldown, same target auto-recovers instead of permanent lock
    const afterTtl = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const recoveredJob = app.db.createScheduledJob({
      title: "等待空闲升级 #5", fromRole: "platform-lead", toRole: "platform-lead",
      description: "TTL 过期后恢复", scheduleType: "once", runAt: pastIso,
    });
    const [recRes] = await app.scheduler.checkScheduledJobs({ now: afterTtl });
    assert.equal(recRes.outcome, "triggered", "self-poll must recover after TTL expiry");
    await app.orchestrator.waitForDrain();

    // Explicit role reset (resetCircuitBreaker) clears self-poll state immediately
    for (let i = 6; i <= 8; i++) {
      app.db.createScheduledJob({
        title: `等待空闲升级 #${i}`, fromRole: "platform-lead", toRole: "platform-lead",
        description: "再次空转", scheduleType: "once", runAt: pastIso,
      });
      await app.scheduler.checkScheduledJobs({ now: afterTtl });
      await app.orchestrator.waitForDrain();
    }
    app.orchestrator.resetCircuitBreaker("platform-lead");
    const postResetJob = app.db.createScheduledJob({
      title: "等待空闲升级 #9", fromRole: "platform-lead", toRole: "platform-lead",
      description: "reset 后恢复", scheduleType: "once", runAt: pastIso,
    });
    const [postResetRes] = await app.scheduler.checkScheduledJobs({ now: afterTtl });
    assert.equal(postResetRes.outcome, "triggered", "role reset must clear self-poll stop-loss");
    await app.orchestrator.waitForDrain();

    // Daily self-check is excluded from self-poll stop-loss even after 4 identical idle runs
    const dailyJob = app.db.createScheduledJob({
      title: "每日例行巡检", fromRole: "platform-lead", toRole: "platform-lead",
      description: "每日健康核查", scheduleType: "daily", dailyTime: "09:00", runAt: pastIso,
    });
    for (let d = 1; d <= 4; d++) {
      app.db.updateScheduledJob(dailyJob.id, { runAt: pastIso });
      const [dr] = await app.scheduler.checkScheduledJobs({ now: new Date() });
      assert.equal(dr.outcome, "triggered", `daily run ${d} must never be tripped`);
      await app.orchestrator.waitForDrain();
    }
    assert.equal(app.db.getScheduledJob(dailyJob.id).status, "pending");
  }

  // --- Defect 3 regressions (AGY->Codex quota fallback baseline isolation, no session_metrics_cache fallback, getStats rollback parity) ---
  {
    const { companyDir, app } = makeCompany(t);
    const fakeAgyQuota = path.join(companyDir, "agy-quota");
    const fakeCodexBackup = path.join(companyDir, "codex-backup");
    fs.writeFileSync(
      fakeAgyQuota,
      `#!${process.execPath}
const { createInterface } = require("node:readline");
(async () => {
  for await (const _ of createInterface({ input: process.stdin })) {
    console.log(JSON.stringify({ event: "result", result: { status: "ERROR", error: "Individual quota reached. Resets in 1h." } }));
    break;
  }
})();
`,
      { mode: 0o700 }
    );
    fs.writeFileSync(
      fakeCodexBackup,
      `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "ephemeral-codex-th" }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "backup ok" } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 777, output_tokens: 88, cached_input_tokens: 200 } }));
});
`,
      { mode: 0o700 }
    );
    app.configStore.saveConfig({
      defaultCwd: companyDir,
      runtimeDefaults: { antigravityBin: fakeAgyQuota, codexBin: fakeCodexBackup },
    });
    app.registry.saveRole({
      id: "ceo", name: "CEO", tier: 1, reportsTo: "owner",
      runtime: "antigravity-cli", provider: "google", model: "gemini-helium-high", thinking: "high",
    });
    app.db.upsertActiveSession({ roleId: "ceo", sessionId: "agy-conv-existing", runtime: "antigravity-cli", contextHash: "h1" });
    // Seed a bogus codex baseline under the AGY session ID to verify quota fallback never reads/writes it
    app.db.saveCodexSessionUsageBaseline("agy-conv-existing", { inputTokens: 500, outputTokens: 50, cacheReadTokens: 100 });

    const task = app.db.createTask({ id: "r2-quota-task", title: "限额测试", description: "q", createdBy: "owner", assignedTo: "ceo" });
    await app.orchestrator.executeRoleRun({ roleId: "ceo", taskId: task.id, prompt: "trigger helium quota fallback" });
    const [run] = app.db.listRunsByTask(task.id);
    assert.equal(run.input_tokens, 777, "stateless Codex quota fallback must record full turn tokens without subtracting AGY session baseline");
    assert.equal(run.output_tokens, 88);
    assert.equal(app.db.getSchedulerState("codex_usage:ephemeral-codex-th"), null, "stateless backup must not persist codex baseline");
    assert.deepEqual(JSON.parse(app.db.getSchedulerState("codex_usage:agy-conv-existing")), {
      inputTokens: 500, outputTokens: 50, cacheReadTokens: 100,
    });

    // getCodexSessionUsageBaseline must NOT read session_metrics_cache
    app.db.upsertSessionMetricsCache([{
      runtime: "codex", session_id: "cache-only-th", source_path: "/tmp/x.jsonl", role_id: "ceo",
      mtime_ms: 1, size_bytes: 10, byte_offset: 10,
      uncached_input_tokens: 900, cache_read_tokens: 100, output_tokens: 50, compact_count: 0,
      first_ts: "2026-12-20T00:00:00Z", last_ts: "2026-12-20T00:01:00Z", updated_at: "2026-12-20T00:01:00Z",
    }]);
    assert.equal(app.db.getCodexSessionUsageBaseline("cache-only-th"), null);

    // getStats dedup_codex aligns with computeCodexUsageDelta when output_tokens drops while input_tokens rises
    app.db.db.exec(`
      DELETE FROM runs;
      INSERT INTO runs (id, role_id, session_id, trigger_type, runtime, model, status, input_tokens, output_tokens, token_accounting, started_at)
      VALUES
        ('c1', 'ceo', 'sess-r', 'owner_chat', 'codex', 'gpt-6.3-astra', 'completed', 1000, 500, 'cumulative', '2026-12-10T01:00:00Z'),
        ('c2', 'ceo', 'sess-r', 'owner_chat', 'codex', 'gpt-6.3-astra', 'completed', 1200, 100, 'cumulative', '2026-12-10T01:01:00Z');
    `);
    const st = app.db.getStats();
    assert.equal(st.totalInputTokens, 2200, "output rollback must count both input and output as fresh turn");
    assert.equal(st.totalOutputTokens, 600);
  }

  // --- Defect 4 regression (_checkIdleUpgrade microtask re-entry when new work arrives same tick) ---
  {
    const { app } = makeCompany(t);
    const orch = app.orchestrator;
    let idleRuns = 0;
    const exec1 = orch._registerActiveExecution({ roleId: "ops-lead", taskId: "t1", triggerType: "delegation_async" });
    orch.queueIdleUpgrade({ requestedBy: "platform-lead", commitMessage: "r2", onIdle: () => { idleRuns++; } });

    // Finish exec1 -> schedules microtask, then immediately start exec2 on the SAME tick
    orch._finishActiveExecution(exec1);
    const exec2 = orch._registerActiveExecution({ roleId: "ops-lead", taskId: "t2", triggerType: "delegation_async" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(idleRuns, 0, "must not fire onIdle when new work started in same tick");
    assert.equal(orch.getPendingUpgrade()?.stage, "waiting_for_idle", "pendingUpgrade must be restored, not lost");

    // Now finish exec2 -> fires onIdle cleanly once
    orch._finishActiveExecution(exec2);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(idleRuns, 1);
    assert.equal(orch.getPendingUpgrade(), null);
  }

  // --- Cleanup regressions: file-guard overwrite shrinking >10MB file & DELETE /api/system/upgrade privilegedWrite ---
  {
    const { companyDir, app } = makeCompany(t);
    const bigFile = path.join(companyDir, "workspaces", "ceo", "task-trim", "SUMMARY.md");
    fs.mkdirSync(path.dirname(bigFile), { recursive: true });
    fs.writeFileSync(bigFile, Buffer.alloc(MAX_WORKSPACE_WRITE_BYTES + 128));

    // Without declared bytes -> still rejected with 413
    assert.equal(assertSafeWorkspaceWrite(bigFile, { paths: { companyDir } }).status, 413);
    // With explicit small bytes (overwriting/trimming to <=10MB) -> allowed
    assert.equal(assertSafeWorkspaceWrite(bigFile, { paths: { companyDir }, bytes: 256 }).ok, true);

    // DELETE /api/system/upgrade is guarded by privilegedWrite when workerTokens exist without masterToken
    await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    app.orchestrator.workerTokens.set("active-worker-tok", "ops-lead");
    const anonDel = await fetch(`${base}/api/system/upgrade`, { method: "DELETE" });
    assert.equal(anonDel.status, 401);
  }
});

test("R3 regressions: TTL/reset never resurrects stale prevTaskId, getSelfPollState stays clean, and stale non-CEO/urgent callbacks preserve CEO inbox", { skip: process.platform === "win32" }, async (t) => {
  // 1) Self-poll TTL expiry (both `once` via lastSelfPollTaskByKey and >1h `interval` via job.last_task_id) & resetCircuitBreaker start clean at streak=0
  {
    const { companyDir, app } = makeCompany(t);
    const idleCodex = path.join(companyDir, "r3-idle-codex");
    fs.writeFileSync(
      idleCodex,
      `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "r3-poll-th" }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "无新变化，继续等待" } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
});
`,
      { mode: 0o700 }
    );
    app.configStore.saveConfig({ defaultCwd: companyDir, runtimeDefaults: { codexBin: idleCodex } });
    app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock" });
    app.registry.saveRole({ id: "platform-lead", name: "Platform", tier: 2, reportsTo: "ceo", runtime: "codex", model: "gpt-6.3-astra" });

    // Cleanliness: missing getSelfPollState does not insert empty entries into selfPollStates Map
    assert.equal(app.circuitBreaker.getSelfPollState("platform-lead:default:unknown").streak, 0);
    assert.equal(app.circuitBreaker.selfPollStates.has("platform-lead:default:unknown"), false);

    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const twoHoursAgoIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const backdateSelfPoll = (pollKey, taskIds) => {
      const st = app.circuitBreaker.getSelfPollState(pollKey);
      if (st.updatedAt) {
        const aged = { ...st, updatedAt: twoHoursAgoIso };
        app.circuitBreaker.selfPollStates.set(pollKey, aged);
        app.db.setSchedulerState(`self_poll:${pollKey}`, JSON.stringify(aged));
      }
      for (const tid of taskIds) {
        app.db.db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(twoHoursAgoIso, twoHoursAgoIso, tid);
      }
    };

    // Case A: `once` chain trips, then >1h TTL expires (even with settled set cleared to simulate restart)
    const onceTaskIds = [];
    for (let i = 1; i <= 3; i++) {
      app.db.createScheduledJob({
        title: `R3等待窗口 #${i}`, fromRole: "platform-lead", toRole: "platform-lead",
        description: "核查空闲", scheduleType: "once", runAt: pastIso,
      });
      const [fired] = await app.scheduler.checkScheduledJobs({ now: new Date() });
      onceTaskIds.push(fired.taskId);
      await app.orchestrator.waitForDrain();
    }
    backdateSelfPoll("platform-lead:default:r3等待窗口", onceTaskIds);
    app.scheduler.settledSelfPollTaskIds.clear();

    app.db.createScheduledJob({
      title: "R3等待窗口 #4", fromRole: "platform-lead", toRole: "platform-lead",
      description: "TTL过期后新第1次", scheduleType: "once", runAt: pastIso,
    });
    const [firedOnce] = await app.scheduler.checkScheduledJobs({ now: new Date() });
    assert.equal(firedOnce.outcome, "triggered");
    assert.equal(app.circuitBreaker.getSelfPollState("platform-lead:default:r3等待窗口").streak, 0, "expired prevTaskId must not resurrect streak before new run settles");
    await app.orchestrator.waitForDrain();
    assert.equal(app.circuitBreaker.getSelfPollState("platform-lead:default:r3等待窗口").streak, 1);

    // Case B: Low-frequency >1h `interval` job via job.last_task_id never resurrects expired previous task
    const slowInterval = app.db.createScheduledJob({
      title: "低频每两小时核查", fromRole: "platform-lead", toRole: "platform-lead",
      description: "两小时巡检", scheduleType: "interval", intervalSec: 7200, runAt: pastIso,
    });
    const [iv1] = await app.scheduler.checkScheduledJobs({ now: new Date() });
    assert.equal(iv1.outcome, "triggered");
    await app.orchestrator.waitForDrain();
    backdateSelfPoll("platform-lead:default:低频每两小时核查", [iv1.taskId]);
    app.scheduler.settledSelfPollTaskIds.clear();
    app.db.updateScheduledJob(slowInterval.id, { runAt: pastIso });
    const [iv2] = await app.scheduler.checkScheduledJobs({ now: new Date() });
    assert.equal(iv2.outcome, "triggered");
    assert.equal(app.circuitBreaker.getSelfPollState("platform-lead:default:低频每两小时核查").streak, 0);
    await app.orchestrator.waitForDrain();
    assert.equal(app.circuitBreaker.getSelfPollState("platform-lead:default:低频每两小时核查").streak, 1);

    // Case C: Explicit resetCircuitBreaker(roleId) prevents stale job.last_task_id / lastSelfPollTaskByKey from resurrecting
    const resetInterval = app.db.createScheduledJob({
      title: "复位测试轮询", fromRole: "platform-lead", toRole: "platform-lead",
      description: "复位前跑一次", scheduleType: "interval", intervalSec: 60, runAt: pastIso,
    });
    const [ri1] = await app.scheduler.checkScheduledJobs({ now: new Date() });
    assert.equal(ri1.outcome, "triggered");
    await app.orchestrator.waitForDrain();
    app.orchestrator.resetCircuitBreaker("platform-lead");
    app.scheduler.settledSelfPollTaskIds.clear(); // even across restart, persisted self_poll_reset_at blocks resurrection
    app.db.updateScheduledJob(resetInterval.id, { runAt: pastIso });
    const [ri2] = await app.scheduler.checkScheduledJobs({ now: new Date(Date.now() + 1000) });
    assert.equal(ri2.outcome, "triggered");
    assert.equal(app.circuitBreaker.getSelfPollState("platform-lead:default:复位测试轮询").streak, 0);
    await app.orchestrator.waitForDrain();
    assert.equal(app.circuitBreaker.getSelfPollState("platform-lead:default:复位测试轮询").streak, 1);
  }

  // 2) Stale callback inbox scoping: non-CEO (T2) or URGENT inbox items must NOT be silently marked processed
  {
    const { companyDir, app } = makeCompany(t);
    const { orchestrator: orch, db } = app;
    app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock" });
    app.registry.saveRole({ id: "ops-lead", name: "OpsLead", tier: 2, reportsTo: "ceo", runtime: "mock" });
    app.registry.saveRole({ id: "ops-eng", name: "OpsEng", tier: 3, reportsTo: "ops-lead", runtime: "mock" });

    // T2 stale callback with an URGENT CEO inbox item -> CEO inbox MUST stay unread
    const failedT2Parent = db.createTask({
      id: "r3-t2-failed-parent", title: "T2已中止主单", description: "p", createdBy: "ceo", assignedTo: "ops-lead",
    });
    db.updateTask(failedT2Parent.id, { status: TASK_STATUS.FAILED, resultSummary: "已中止: 取消" });
    const t3Child = db.createTask({
      id: "r3-t3-child", parentId: failedT2Parent.id, title: "T3子单", description: "c", createdBy: "ops-lead", assignedTo: "ops-eng",
    });
    const urgentFromT3 = db.addCeoInboxItem({
      fromRole: "ops-eng", taskId: t3Child.id, priority: "urgent", title: "[异步派单紧急] P0告警", summary: "紧急升级",
    });
    const resT2 = await wakeDelegationCaller(orch, {
      callerRoleId: "ops-lead", sourceCallerRole: "ops-lead", toRole: "ops-eng", task: t3Child,
      cwd: companyDir, depth: 1, status: TASK_STATUS.DONE, summary: "含紧急升级", inboxItemId: urgentFromT3.id,
    });
    assert.equal(resT2?.skippedStale, true);
    assert.equal(db.getCeoInboxItem(urgentFromT3.id).status, "unread", "non-CEO stale callback must NOT mark CEO urgent inbox processed");

    // CEO stale callback with URGENT inbox item -> also stays unread for CEO review; ROUTINE item -> marked processed
    const failedCeoParent = db.createTask({
      id: "r3-ceo-failed-parent", title: "CEO已中止主单", description: "p", createdBy: "owner", assignedTo: "ceo",
    });
    db.updateTask(failedCeoParent.id, { status: TASK_STATUS.FAILED, resultSummary: "已中止: 取消" });
    const t2UrgentChild = db.createTask({
      id: "r3-t2-urgent-child", parentId: failedCeoParent.id, title: "T2紧急子单", description: "c", createdBy: "ceo", assignedTo: "ops-lead",
    });
    const ceoUrgentInbox = db.addCeoInboxItem({
      fromRole: "ops-lead", taskId: t2UrgentChild.id, priority: "urgent", title: "[异步派单紧急] P0阻塞", summary: "紧急",
    });
    const resCeoUrgent = await wakeDelegationCaller(orch, {
      callerRoleId: "ceo", sourceCallerRole: "ceo", toRole: "ops-lead", task: t2UrgentChild,
      cwd: companyDir, depth: 0, status: TASK_STATUS.DONE, summary: "紧急", inboxItemId: ceoUrgentInbox.id,
    });
    assert.equal(resCeoUrgent?.skippedStale, true);
    assert.equal(db.getCeoInboxItem(ceoUrgentInbox.id).status, "unread", "CEO stale callback must NOT silence URGENT inbox item");

    const t2RoutineChild = db.createTask({
      id: "r3-t2-routine-child", parentId: failedCeoParent.id, title: "T2常规子单", description: "c", createdBy: "ceo", assignedTo: "ops-lead",
    });
    const ceoRoutineInbox = db.addCeoInboxItem({
      fromRole: "ops-lead", taskId: t2RoutineChild.id, priority: "routine", title: "[异步派单完成] 常规项", summary: "done",
    });
    const resCeoRoutine = await wakeDelegationCaller(orch, {
      callerRoleId: "ceo", sourceCallerRole: "ceo", toRole: "ops-lead", task: t2RoutineChild,
      cwd: companyDir, depth: 0, status: TASK_STATUS.DONE, summary: "done", inboxItemId: ceoRoutineInbox.id,
    });
    assert.equal(resCeoRoutine?.skippedStale, true);
    assert.equal(db.getCeoInboxItem(ceoRoutineInbox.id).status, "processed", "CEO stale callback settles routine inbox item");
  }
});
