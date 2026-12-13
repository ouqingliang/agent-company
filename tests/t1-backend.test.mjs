import { testConsole } from "./fixtures/console-client.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createCompanyApp } from "../src/server.mjs";
import { parseFlags } from "../bin/co.mjs";
import {
  getAllReposStatusAsync,
  getAllReposStatusCached,
  invalidateRepoStatusCache,
} from "../src/system/git-sync.mjs";
import {
  ensureCompanyChecksFresh,
  getPendingChecksReload,
  hasCompanyChecksChanged,
  loadCompanyChecks,
  reloadCompanyChecks,
  resetPrecheckState,
  runPrecheck,
} from "../src/autonomy/prechecks.mjs";
import { runQualityGate } from "../src/system/self-evolve.mjs";
import { runWorktreeSandboxCheck } from "../scripts/worktree-sandbox.mjs";

delete process.env.AGENT_COMPANY_AUTH_TOKEN;
delete process.env.AGENT_COMPANY_DEPTH;
delete process.env.AGENT_COMPANY_TASK_ID;
delete process.env.AGENT_COMPANY_OBJECTIVE_ID;
delete process.env.AGENT_COMPANY_CALLER_ROLE;

const execFileAsync = promisify(execFile);

function makeTempCompany(appOpts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t1-test-"));
  const companyDir = path.join(base, "agent-hq");
  fs.mkdirSync(companyDir, { recursive: true });
  fs.writeFileSync(
    path.join(companyDir, "company.json"),
    JSON.stringify({ name: "T1 Test HQ", defaultCwd: base, port: 0, runtimeDefaults: {} }),
    "utf8"
  );
  const app = createCompanyApp({ companyDir, startBackground: false, ...appOpts });
  app.registry.saveRole({
    id: "ceo",
    name: "CEO",
    title: "CEO",
    tier: 1,
    reportsTo: "owner",
    runtime: "mock",
    model: "mock-1",
  });
  app.registry.saveRole({
    id: "ops-lead",
    name: "Ops Lead",
    title: "Lead",
    tier: 2,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
  });
  return { base, companyDir, app };
}

test("T1-1. non-blocking cached /api/state, async /api/repos/status, /api/ceo-inbox, and uniform 503 draining write guards", async () => {
  const { app, base } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    invalidateRepoStatusCache();

    const codeHasGit = fs.existsSync(path.join(app.paths.codeDir, ".git"));
    // Cold cache returns immediately with valid shape for live codeDir
    const coldRepos = getAllReposStatusCached(app.paths);
    assert.equal(coldRepos.code.exists, true);
    assert.equal(coldRepos.code.isGit, codeHasGit);
    if (codeHasGit) assert.equal(coldRepos.code.loading, true);

    const stateRes = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(stateRes.repos.code.isGit, codeHasGit);

    const asyncRepos = await getAllReposStatusAsync(app.paths);
    assert.equal(asyncRepos.code.isGit, codeHasGit);
    if (codeHasGit) assert.ok(asyncRepos.code.head);

    const statusRes = await fetch(`${baseUrl}/api/repos/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.repos.code.isGit, codeHasGit);
    if (codeHasGit) assert.ok(statusJson.repos.code.head);

    // /api/ceo-inbox supports status & limit filtering
    app.db.addCeoInboxItem({ fromRole: "ops-lead", title: "Routine 1", summary: "s1", status: "unread" });
    app.db.addCeoInboxItem({ fromRole: "ops-lead", title: "Routine 2", summary: "s2", status: "unread" });
    app.db.addCeoInboxItem({ fromRole: "ops-lead", title: "Done 1", summary: "s3", status: "processed" });

    const inboxUnread = await (await fetch(`${baseUrl}/api/ceo-inbox?status=unread&limit=1`)).json();
    assert.equal(inboxUnread.ceoInbox.length, 1);
    assert.equal(inboxUnread.ceoInbox[0].status, "unread");
    assert.equal(inboxUnread.stats.ceoInboxUnread, 2);

    const archiveRes = await fetch(`${baseUrl}/api/ceo-inbox/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ olderThanHours: 0 }),
    });
    assert.equal(archiveRes.status, 200);
    const archiveJson = await archiveRes.json();
    assert.equal(archiveJson.ok, true);
    assert.equal(archiveJson.archivedCount, 2);
    assert.equal(app.db.listCeoInbox({ status: "unread" }).length, 0);

    // Enable draining -> background/admin write endpoints return 503 draining, while owner decision resolve stays allowed
    const dec = app.orchestrator.requestOwnerDecision({ title: "D1", context: "ctx" });
    app.orchestrator.beginDrain({ requestedBy: "ceo", reason: "test_drain" });

    const writeCases = [
      ["POST", "/api/roles", { id: "new-sub", name: "Sub", runtime: "mock", model: "mock-1" }],
      ["DELETE", "/api/roles/ops-lead", {}],
      ["POST", "/api/decisions", { title: "Dec X", context: "ctx" }],
      ["POST", "/api/ceo-inbox/archive", { scope: "routine" }],
    ];
    for (const [method, endpoint, body] of writeCases) {
      const r = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(r.status, 503, `Expected 503 during drain for ${method} ${endpoint}, got ${r.status}`);
      const json = await r.json();
      assert.equal(json.draining, true);
    }

    const resolveRes = await fetch(`${baseUrl}/api/decisions/${dec.id}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ answer: "OK", status: "confirmed", notifyCeo: false, wait: true }),
    });
    assert.equal(resolveRes.status, 200);
    const resolveJson = await resolveRes.json();
    assert.equal(resolveJson.decision.status, "confirmed");
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("Concurrent decision retries preserve the first answer and wake CEO exactly once", async () => {
  const { app, base } = makeTempCompany();
  const client = testConsole(app);
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  try {
    const { id } = app.orchestrator.requestOwnerDecision({ title: "交付窗口", context: "请选择日期" });
    const resolve = (answer, wait = false) => client.fetch(`http://127.0.0.1:${app.server.address().port}/api/decisions/${id}/resolve`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ answer, wait }),
    });
    const responses = await Promise.all([resolve("今天"), resolve("今天")]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 202]);
    const saved = app.stateStore.getDecision(id);
    for (const wait of [false, true]) assert.equal((await resolve("明天", wait)).status, 409);
    assert.deepEqual(app.stateStore.getDecision(id), saved);
    assert.equal(saved.owner_answer, "今天");
    await app.orchestrator.waitForDrain();
    assert.equal(app.db.listMessages("ceo").filter(m => m.sender === "owner").length, 1);
    assert.deepEqual(app.db.listTasks().map(t => [t.assigned_to, t.status]), [["ceo", "done"]]);
    const journal = app.memoryStore.listFiles().find(f => f.group === "journal");
    assert.equal(app.memoryStore.readFile(journal.relPath).split("老板拍板确认 [交付窗口]").length - 1, 1);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T1-2. dynamic checks/*.mjs hot-reloads on miss, mtimeMs update, and role reload", async () => {
  const { app, companyDir, base } = makeTempCompany();
  resetPrecheckState();
  try {
    const checksDir = path.join(companyDir, "checks");
    fs.mkdirSync(checksDir, { recursive: true });
    await loadCompanyChecks(checksDir);

    // Dynamically create a new check plugin while running
    const checkFile = path.join(checksDir, "hot-signal.mjs");
    fs.writeFileSync(
      checkFile,
      `export const name = "hot_dynamic_signal";
       export function check() {
         return { shouldWake: true, reason: "v1", context: { ver: 1 }, estimatedTokensSaved: 0 };
       }\n`,
      "utf8"
    );

    // First miss triggers debounced reload; awaiting pending reload makes it immediately available
    const missRes = runPrecheck("hot_dynamic_signal", {});
    assert.ok(missRes.reason.includes("未知预检器"));
    const pending = getPendingChecksReload();
    assert.ok(pending, "Unknown precheck must trigger debounced reloadCompanyChecks");
    await pending;

    const v1 = runPrecheck("hot_dynamic_signal", {});
    assert.equal(v1.reason, "v1");
    assert.equal(v1.context.ver, 1);

    // Update file mtimeMs & content -> reloadCompanyChecks cache-busts and picks up v2
    await new Promise((r) => setTimeout(r, 25));
    fs.writeFileSync(
      checkFile,
      `export const name = "hot_dynamic_signal";
       export function check() {
         return { shouldWake: false, reason: "v2", context: { ver: 2 }, estimatedTokensSaved: 100 };
       }\n`,
      "utf8"
    );
    await reloadCompanyChecks();
    const v2 = runPrecheck("hot_dynamic_signal", {});
    assert.equal(v2.reason, "v2");
    assert.equal(v2.context.ver, 2);

    // Saving a role emits `reloaded` which triggers reloadCompanyChecks on paths.checksDir
    const checkFile2 = path.join(checksDir, "role-reload-signal.mjs");
    fs.writeFileSync(
      checkFile2,
      `export const name = "role_reload_signal";
       export function check() { return { shouldWake: true, reason: "reloaded-ok", context: {}, estimatedTokensSaved: 0 }; }\n`,
      "utf8"
    );
    app.registry.saveRole({ ...app.registry.get("ops-lead"), title: "Lead Updated" });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(runPrecheck("role_reload_signal", {}).reason, "reloaded-ok");
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T1-2b. Scheduler and synchronous callers refresh edited checks and retain the last good version", async (t) => {
  const { app, base } = makeTempCompany();
  t.after(() => { app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  const dir = app.paths.checksDir;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "sample.mjs");
  const write = (version) => {
    fs.writeFileSync(file, version ? `export default () => ({ shouldWake: false, reason: "${version}" });` : "export {");
    fs.utimesSync(file, 1700000000, 1700000000); // Deliberately keep mtime identical.
  };
  write("v1");
  app.registry.saveRole({ ...app.registry.get("ops-lead"), triggers: [{ id: "sample", precheck: "sample" }] });
  await loadCompanyChecks(dir);
  const tick = () => app.scheduler.evaluateTriggers({ forceRoleId: "ops-lead", ignoreCooldown: true });
  assert.equal((await tick())[0].reason, "v1");
  write("version-two");
  assert.equal((await tick())[0].reason, "version-two");
  write("v3"); // Same mtime and size as v1, different contents.
  assert.equal(runPrecheck("sample").reason, "version-two");
  assert.ok(getPendingChecksReload());
  await getPendingChecksReload();
  assert.equal(runPrecheck("sample").reason, "v3");

  const errors = t.mock.method(console, "error", () => {});
  write(null);
  await Promise.all([ensureCompanyChecksFresh(), ensureCompanyChecksFresh()]);
  assert.equal(hasCompanyChecksChanged(), false);
  assert.equal((await tick())[0].reason, "v3");
  assert.equal(errors.mock.callCount(), 1);
  write("v4");
  assert.equal((await tick())[0].reason, "v4");
  fs.unlinkSync(file);
  await ensureCompanyChecksFresh();
  assert.match(runPrecheck("sample").reason, /未知预检器/);
  await getPendingChecksReload();
});

test("T1-2c. Loading company checks skips standalone scripts and guards plugin exit without blocking an upgrade exit", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "company-checks-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "cli.mjs"), 'console.log("CLI_EXECUTED"); process.exit(2);');
  fs.writeFileSync(path.join(dir, "bad.mjs"), "export function check() {}\nawait Promise.resolve(); process.exit(2);");
  fs.writeFileSync(path.join(dir, "good.mjs"), "const check = () => true; export{check};");
  const loader = new URL("../src/autonomy/prechecks.mjs", import.meta.url);
  await assert.rejects(execFileAsync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { writeFileSync } from "node:fs";
    const { loadCompanyChecks, hasCompanyChecksChanged } = await import(process.argv[1]);
    const originalExit = process.exit;
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await loadCompanyChecks(process.cwd()), ["good"]);
      assert.equal(process.exit, originalExit);
      assert.equal(hasCompanyChecksChanged(), false);
    }
    const entered = Promise.withResolvers();
    globalThis.signalImport = entered.resolve;
    writeFileSync("slow.mjs", "export default () => true; globalThis.signalImport(); await new Promise(() => {});");
    const loading = loadCompanyChecks(process.cwd());
    await entered.promise;
    setTimeout(() => process.exit(42), 0);
    await loading;
    assert.fail("slow plugin returned before upgrade exit");
  `, loader.href], { cwd: dir, timeout: 5000 }), ({ code, stdout, stderr }) => {
    assert.equal(code, 42, stderr);
    assert.equal(stdout.trim(), "");
    assert.doesNotMatch(stderr, /cli\.mjs/);
    assert.equal(stderr.match(/Failed to load/g)?.length, 1);
    assert.match(stderr, /bad\.mjs: 预检模块加载时禁止调用 process\.exit\(2\)/);
    return true;
  });
});

test("T1-3. Worktree sandbox mirrors working tree changes, cleans up on pass and fail, and integrates with runQualityGate", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-wt-repo-"));
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  try {
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t1@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "T1"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "wt-test", scripts: { test: "node check.mjs", verify: "node -e \"process.exit(0)\"" } }),
      "utf8"
    );
    fs.writeFileSync(path.join(repoDir, "check.mjs"), `process.exit(1);\n`, "utf8");
    execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init failing test"], { cwd: repoDir, stdio: "ignore" });

    // Uncommitted working-tree fix makes `npm test` pass inside the worktree sandbox
    fs.writeFileSync(path.join(repoDir, "check.mjs"), `console.log("sandbox-ok");\n`, "utf8");
    const wtRes = runWorktreeSandboxCheck({ codeDir: repoDir, includeWorkingTree: true, skipVerify: true });
    assert.equal(wtRes.ok, true);
    assert.ok(wtRes.testOutput.includes("sandbox-ok"));
    assert.equal(fs.existsSync(wtRes.worktreeDir), false, "Temp worktree dir must be cleaned up");

    const worktreeLines = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repoDir,
      encoding: "utf8",
    }).match(/^worktree /gm);
    assert.equal(worktreeLines?.length, 1, "No stray git worktree entries may remain");

    // Failing test in sandbox (without working tree) fails gate and still cleans up worktree
    const failGate = runQualityGate({ rootDir: repoDir, worktree: true, includeWorkingTree: false, skipVerify: true });
    assert.equal(failGate.ok, false);
    assert.equal(failGate.stage, "worktree_sandbox");
    const afterFailLines = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repoDir,
      encoding: "utf8",
    }).match(/^worktree /gm);
    assert.equal(afterFailLines?.length, 1, "Worktree must be removed even on failure");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("T1-4. co ask --async flag parsing and CLI request payload/receipt", async () => {
  const parsed = parseFlags(["ops-lead", "请核对现状", "--async", "--dir", "/tmp"]);
  assert.deepEqual(parsed.pos, ["ops-lead", "请核对现状"]);
  assert.equal(parsed.flags.async, true);
  assert.equal(parsed.flags.dir, "/tmp");

  const captured = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c.toString("utf8")));
    req.on("end", () => {
      captured.push({ url: req.url, headers: req.headers, body: JSON.parse(body || "{}") });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, async: true, taskId: "collab-async-1", toRole: "ops-lead", status: "queued" }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const coScript = path.resolve(import.meta.dirname, "..", "bin", "co.mjs");
    const { stdout } = await execFileAsync(process.execPath, [coScript, "ask", "ops-lead", "异步核验", "--async"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "platform-lead" },
      timeout: 8000,
    });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].url, "/api/internal/ask");
    assert.equal(captured[0].body.async, true);
    assert.equal(captured[0].body.toRole, "ops-lead");
    assert.ok(stdout.includes("collab-async-1") && stdout.includes("ops-lead"));
  } finally {
    srv.close();
  }
});

test("co decide list filters real cards without creating a decision", async t => {
  assert.deepEqual(parseFlags(["list", "--pending"]), { pos: ["list"], flags: { pending: true } });
  const { base, app } = makeTempCompany();
  t.after(() => { app.close(); fs.rmSync(base, { recursive: true, force: true }); });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${app.server.address().port}`;
  const decide = async (...args) => (await execFileAsync(process.execPath, [
    path.resolve(import.meta.dirname, "../bin/co.mjs"), "decide", ...args,
  ], { env: { ...process.env, AGENT_COMPANY_URL: url, AGENT_COMPANY_CALLER_ROLE: "ceo" } })).stdout.trim();
  const cards = async () => (await (await fetch(url + "/api/decisions")).json()).decisions;

  await decide("维护窗口", "--context", "请选择日期", "--goal", "goal-window");
  const dismissed = app.stateStore.createDecision({ id: "dec-old", title: "旧提案" });
  app.stateStore.resolveDecision(dismissed.id, { status: "dismissed", answer: "撤回" });
  const before = await cards();
  assert.equal(before.length, 2);
  const pendingLine = `[pending] ${before[0].id} | 维护窗口`;
  assert.equal(await decide("list"), pendingLine + "\n[dismissed] dec-old | 旧提案");
  assert.equal(await decide("list", "--pending"), pendingLine);
  assert.deepEqual(JSON.parse(await decide("list", "--status", "dismissed", "--json")).decisions, [before[1]]);
  assert.equal(await decide("list", "--limit", "1"), pendingLine);
  assert.match(await decide("list", "--status", "confirmed"), /暂无.*confirmed/);
  await assert.rejects(decide("list", "--pending", "--status", "dismissed"), /冲突/);
  await assert.rejects(decide("list", "extra"), /用法: co decide list/);
  assert.deepEqual(await cards(), before);
});
