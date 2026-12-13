import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createCompanyApp } from "../src/server.mjs";
import { relocateCompany } from "../src/storage/relocate-company.mjs";
import { CompanyDatabase } from "../src/storage/database.mjs";
import { CompanyConfigStore, resolveCompanyPaths } from "../src/config/company-config.mjs";
import { RoleRegistry } from "../src/org/role-registry.mjs";

for (const key of Object.keys(process.env)) if (/^(PORT$|HOST$|AGENT_(?:COMPANY|HQ)_)/.test(key)) delete process.env[key];
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "company-relocate-")));
const codeDir = path.join(tmp, "Platform Code Dir");
const oldRoot = path.join(tmp, "Previous Machine", "Company HQ Dir");
const newRoot = path.join(tmp, "Company HQ Dir");
const secondRoot = path.join(tmp, "Second Company HQ");
const missing = path.join(tmp, "Disconnected External Mount");
const mounted = path.join(tmp, "Bound External Mount");
const external = path.join(tmp, "External Unchanged", "data.csv");
const cliEnv = { ...process.env, AGENT_HQ_DIR: secondRoot, PORT: "0" };
const fixture = "relocated-readback";
const sha = p => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const write = (p, value) => fs.writeFileSync(p, JSON.stringify(value));
function select(file, sql, ...args) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all(...args).map(r => ({ ...r })); } finally { db.close(); }
}
async function waitFor(fn, timeout = 20_000) {
  for (const end = Date.now() + timeout; Date.now() < end;) {
    const value = await fn();
    if (value) return value;
    await delay(120);
  }
  assert.fail("relocation fixture did not reach expected state");
}
function node(file, args = [], env = process.env) {
  return execFileSync(process.execPath, [path.join(codeDir, file), ...args],
    { cwd: tmp, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 12_000 });
}

let desktop;
try {
  fs.mkdirSync(codeDir);
  const source = path.resolve(import.meta.dirname, "..");
  for (const name of ["bin", "src", "ui", "desktop", "scripts", "package.json"]) fs.cpSync(path.join(source, name), path.join(codeDir, name), { recursive: true });
  assert.equal(resolveCompanyPaths({ codeDir }).companyDir, path.join(tmp, "agent-hq"));

  const paths = resolveCompanyPaths({ codeDir, companyDir: oldRoot });
  const configStore = new CompanyConfigStore(paths);
  assert.equal(configStore.loadBaseConfig().defaultCwd, ".");
  assert.equal(JSON.parse(fs.readFileSync(path.join(oldRoot, "company.json"))).defaultCwd, ".");
  fs.mkdirSync(mounted);
  fs.writeFileSync(path.join(mounted, "fixture.md"), "# Mounted report");
  const codexBin = path.join(codeDir, "codex-fixture.cjs");
  configStore.saveConfig({ defaultCwd: ".", knownDirs: [{ alias: "offline-share", path: missing }, { alias: "relocate-missing" }, { alias: "bound", path: mounted }],
    runtimeDefaults: { codexBin, piBin: process.execPath, antigravityBin: process.execPath } });
  const registry = new RoleRegistry(paths.rolesDir);
  registry.saveRole({ id: "ceo", tier: 1, reportsTo: "owner", runtime: "mock", defaultDir: "." });
  registry.saveRole({ id: "lead", tier: 2, reportsTo: "ceo", runtime: "codex", defaultDir: "workspaces/lead", triggers: [{
    id: "relocate-probe", precheck: "relocate-probe", intervalSec: 86400, params: { fixture },
  }] });
  fs.mkdirSync(path.join(oldRoot, "workspaces", "lead"), { recursive: true });
  fs.mkdirSync(path.join(oldRoot, "memory", "topics"), { recursive: true });
  fs.writeFileSync(path.join(oldRoot, "memory", "topics", "marker.md"), "# Memory\nrelocatequartz portable marker\n");
  fs.mkdirSync(path.join(oldRoot, "runs"));
  fs.writeFileSync(path.join(oldRoot, "runs", "other.md"), "# Claimed shared report");
  fs.writeFileSync(path.join(oldRoot, "runs", "allowed.md"), "# Portable report");
  write(path.join(oldRoot, "services.json"), { schemaVersion: 1, services: [
    { id: "health", probe: { type: "http_health", selfPath: "/api/health", okField: "ok" } },
    { id: "lease", probe: { type: "json_status_file", path: "runs/lease.json", okValues: ["Active"] } },
  ] });
  write(path.join(oldRoot, "runs", "lease.json"), { status: "Active" });
  fs.writeFileSync(path.join(tmp, "parent-private.md"), "# Must not cross HQ boundary");
  fs.mkdirSync(paths.checksDir);
  fs.writeFileSync(path.join(paths.checksDir, "relocate-probe.mjs"), `import path from "node:path";
    export function check({ companyDir, paths, targetDir, memoryStore, db, params }) {
    if (companyDir !== path.dirname(import.meta.dirname) || targetDir !== companyDir || paths.companyDir !== companyDir ||
        memoryStore.companyDir !== companyDir || !db || params.fixture !== ${JSON.stringify(fixture)}) throw new Error("incorrect check roots");
    return { shouldWake: false, reason: "relocated precheck uses the new root" };
  }`);
  fs.writeFileSync(codexBin, `#!${process.execPath}
const fs = require("node:fs");
const input = fs.readFileSync(0, "utf8");
const { AGENT_HQ_DIR: hq, AGENT_COMPANY_DIR: alias, AGENT_COMPANY_URL: url } = process.env;
(async () => {
  const state = await (await fetch(url + "/api/state?view=lite")).json();
  fs.appendFileSync(hq + "/worker.jsonl", JSON.stringify({ hq, alias, url, cwd: process.cwd(), roles: state.employees.length, input }) + "\\n");
  for (const event of [ {type:"thread.started", thread_id:"portable-session"},
    {type:"item.completed", item:{type:"agent_message", text:"fixture done"}}, {type:"turn.completed"} ]) console.log(JSON.stringify(event));
})().catch(err => { console.error(err); process.exitCode = 1; });
`, { mode: 0o700 });

  const db = new CompanyDatabase(paths.dbPath, { cleanupInterrupted: false });
  const oldReport = path.join(oldRoot, "runs", "allowed.md");
  const oldOther = path.join(path.dirname(oldRoot), "runs", "other.md");
  const unclaimed = path.join(path.dirname(oldRoot), "runs", "unclaimed.md");
  for (const [id, status] of [["task-open", "queued"], ["task-done", "done"], ["task-failed", "failed"]]) {
    db.createTask({ id, title: oldRoot, description: oldReport, assignedTo: "lead", createdBy: "ceo" });
    db.updateTask(id, { status, artifacts: { report: oldReport, nested: [{ path: oldReport }, { path: oldOther }, { file: unclaimed }, oldReport, external],
      verifyCmd: oldReport, changedFiles: [oldOther], inner: { changedFiles: { path: oldReport } },
      title: oldReport, description: oldReport, summary: oldReport, note: oldReport, arbitrary: oldReport } });
  }
  db.db.prepare("UPDATE tasks SET artifacts_json=json_set(artifacts_json, '$.serial', json('9007199254740993')) WHERE id='task-open'").run();
  db.createRun({ id: "run-old", roleId: "lead", taskId: "task-done", runtime: "codex", model: "fixture", promptPreview: oldReport });
  db.finishRun("run-old", { status: "completed", outputText: oldReport });
  db.addRunEvent("run-old", "lead", "message", oldReport, { path: oldReport });
  db.addMessage({ channel: "ceo", sender: "ceo", recipient: "owner", content: oldReport });
  for (const [id, status] of [["sched-future", "pending"], ["sched-history", "fired"]])
    db.createScheduledJob({ id, status, title: fixture, fromRole: "ceo", toRole: "lead", description: fixture,
      cwd: path.join(oldRoot, "runs"), runAt: new Date().toISOString() });
  for (const id of ["meeting-open", "meeting-history"]) db.createMeeting({ id, topic: fixture, hostRole: "ceo",
    participants: [], maxRounds: 1, cwd: oldRoot, refFiles: [oldReport], whiteboardPath: path.join(oldRoot, "runtime", "meetings", id + ".md") });
  db.updateMeeting("meeting-history", { status: "closed" });
  db.close();
  fs.writeFileSync(path.join(paths.runtimeDir, "memory-fts.sqlite"), "legacy FTS bytes");
  fs.cpSync(oldRoot, newRoot, { recursive: true });
  fs.rmSync(path.dirname(oldRoot), { recursive: true });
  assert.equal(fs.existsSync(oldRoot), false);
  assert.equal(fs.existsSync(path.join(newRoot, "company.local.json")), false);

  const runtime = path.join(newRoot, "runtime");
  const dbPath = path.join(runtime, "company.db");
  const fts = path.join(runtime, "memory-fts.sqlite");
  const historical = file => Object.fromEntries(["runs", "run_events", "messages", "tasks", "scheduler_jobs", "meetings"].map(table => [
    table, select(file, `SELECT * FROM ${table}` + ({ tasks: " WHERE status IN ('done','failed')",
      scheduler_jobs: " WHERE status != 'pending'", meetings: " WHERE status != 'open'" }[table] || "") + " ORDER BY id"),
  ]));
  const history = historical(dbPath);
  const bytes = [sha(dbPath), sha(fts)];
  const active = file => select(file, "SELECT id, title, description, status FROM tasks WHERE status NOT IN ('done','failed') ORDER BY id");
  const oldActive = active(dbPath);
  const move = (...flags) => JSON.parse(node("scripts/migrate-company-root.mjs", ["--old-root", oldRoot, "--new-root", newRoot, "--json", ...flags]));
  const plan = move("--dry-run");
  assert.deepEqual([sha(dbPath), sha(fts)], bytes);
  assert.equal(plan.snapshotPath, null);
  assert.equal(plan.changes.length, 3);
  assert.equal(fs.existsSync(path.join(runtime, "migrations")), false);
  const manifest = path.join(runtime, "migration-manifest.json");
  const snapshots = path.join(runtime, "migrations");
  const sabotage = new DatabaseSync(dbPath);
  try {
    sabotage.exec(`CREATE TRIGGER fixture_history_guard AFTER UPDATE OF cwd ON scheduler_jobs BEGIN
      UPDATE meetings SET cwd='unexpected history change' WHERE id='meeting-history'; END`);
    assert.throws(() => move(), err => err.status !== 0 && /历史审计行哈希变更/.test(err.stderr));
    assert.deepEqual(historical(dbPath), history);
    assert.deepEqual(move("--dry-run").changes, plan.changes);
    assert.equal(sha(fts), bytes[1]);
    sabotage.exec("DROP TRIGGER fixture_history_guard");
  } finally { sabotage.close(); }
  const topics = path.join(newRoot, "memory", "topics");
  const savedTopics = topics + ".backup";
  fs.renameSync(topics, savedTopics);
  fs.writeFileSync(topics, "blocks FTS rebuild");
  const beforeFtsFailure = sha(dbPath);
  try {
    assert.throws(() => move("--manifest", manifest), err => err.status !== 0 && /EEXIST.*topics/.test(err.stderr));
    assert.deepEqual([sha(dbPath), sha(fts)], [beforeFtsFailure, bytes[1]]);
    assert.equal(fs.existsSync(manifest), false);
    assert.deepEqual(move("--dry-run").changes, plan.changes);
  } finally { fs.unlinkSync(topics); fs.renameSync(savedTopics, topics); }
  const partialRoot = path.join(tmp, "PostCommit FTS Fail HQ");
  fs.cpSync(newRoot, partialRoot, { recursive: true });
  const partialManifest = path.join(partialRoot, "runtime", "partial-manifest.json");
  const partialFts = path.join(partialRoot, "runtime", "memory-fts.sqlite");
  const partialDb = path.join(partialRoot, "runtime", "company.db");
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === partialFts) throw Object.assign(new Error("simulated FTS rename failure"), { code: "EIO" });
    return realRename(from, to);
  };
  try {
    assert.throws(
      () => relocateCompany({ oldRoot, newRoot: partialRoot, manifest: partialManifest, snapshotDir: path.join(partialRoot, "runtime", "migrations") }),
      /提交后发布文件失败/
    );
  } finally { fs.renameSync = realRename; }
  assert.equal(sha(partialFts), bytes[1]);
  const savedPartialManifest = JSON.parse(fs.readFileSync(partialManifest, "utf8"));
  assert.equal(savedPartialManifest.changes.length, 3);
  assert.ok(savedPartialManifest.ftsSha256);
  const partialManifestSha = sha(partialManifest);
  const partialSnapSha = sha(savedPartialManifest.snapshotPath);
  const recovered = relocateCompany({ oldRoot, newRoot: partialRoot, manifest: partialManifest, snapshotDir: path.join(partialRoot, "runtime", "migrations") });
  assert.equal(recovered.rerunChanges, 0);
  assert.equal(recovered.preservedManifest, true);
  assert.equal(recovered.recoveredFts, true);
  assert.equal(sha(partialFts), savedPartialManifest.ftsSha256);
  assert.equal(sha(partialManifest), partialManifestSha);
  assert.equal(sha(savedPartialManifest.snapshotPath), partialSnapSha);
  assert.ok(select(partialFts, "SELECT path FROM memory_fts WHERE path='memory/topics/marker.md'").length);
  assert.equal(fs.readdirSync(path.join(partialRoot, "runtime")).some(n => n.startsWith(".fts-relocate-")), false);
  assert.deepEqual(historical(partialDb), history);
  fs.rmSync(partialRoot, { recursive: true, force: true });

  const apply = move("--manifest", manifest, "--snapshot-dir", snapshots);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest, "utf8")), apply);
  assert.deepEqual(apply.changes, plan.changes);
  assert.deepEqual(apply.historicalHashes.before, plan.historicalHashes.before);
  assert.deepEqual(apply.historicalHashes.before, apply.historicalHashes.after);
  assert.deepEqual(apply.auditOnlySkipped.items, [
    { table: "scheduler_jobs", id: "sched-history", status: "fired", cwd: path.join(oldRoot, "runs"), mappedRelative: "runs" },
    { table: "meetings", id: "meeting-history", status: "closed", cwd: oldRoot, mappedRelative: "." },
  ]);
  assert.equal(apply.historicalHashes.before.scheduler_jobs.count, 1);
  assert.equal(apply.historicalHashes.before.meetings.count, 1);
  assert.ok(apply.warnings.some(w => w.id === "task-open" && w.path === unclaimed));
  assert.equal(sha(apply.snapshotPath), apply.snapshotSha256);
  assert.equal(path.dirname(apply.snapshotPath), snapshots);
  assert.deepEqual(select(apply.snapshotPath, "PRAGMA integrity_check"), [{ integrity_check: "ok" }]);
  assert.deepEqual(historical(apply.snapshotPath), history);
  assert.deepEqual(historical(dbPath), history);
  assert.deepEqual(active(dbPath), oldActive);
  assert.deepEqual(select(dbPath, "SELECT cwd FROM scheduler_jobs WHERE id='sched-future'"), [{ cwd: "runs" }]);
  assert.deepEqual(select(dbPath, "SELECT cwd, ref_files_json FROM meetings WHERE id='meeting-open'"),
    [{ cwd: ".", ref_files_json: JSON.stringify([oldReport]) }]);
  const [{ artifacts_json: artifacts }] = select(dbPath, "SELECT artifacts_json FROM tasks WHERE id='task-open'");
  assert.match(artifacts, /"serial":9007199254740993/);
  const rewritten = JSON.parse(artifacts);
  delete rewritten.serial;
  assert.deepEqual(rewritten, { report: "runs/allowed.md", nested: [{ path: "runs/allowed.md" }, { path: "runs/other.md" }, { file: unclaimed }, "runs/allowed.md", external],
    verifyCmd: oldReport, changedFiles: [oldOther], inner: { changedFiles: { path: oldReport } },
    title: oldReport, description: oldReport, summary: oldReport, note: oldReport, arbitrary: oldReport });
  assert.ok(select(fts, "SELECT path FROM memory_fts WHERE path='memory/topics/marker.md'").length);
  const manifestHash = sha(manifest);
  assert.deepEqual(move("--manifest", manifest, "--snapshot-dir", snapshots), { ...apply, rerunChanges: 0, preservedManifest: true });
  assert.equal(sha(manifest), manifestHash);
  assert.equal(sha(apply.snapshotPath), apply.snapshotSha256);
  assert.deepEqual(historical(dbPath), history);
  console.log("PASS migration: 3 changes, six history hashes, pre-commit FTS failure rolls back, first manifest and snapshot preserved on repeat");

  const post = (body, caller = "owner") => ({ method: "POST",
    headers: { "content-type": "application/json", "x-caller-role": caller }, body: JSON.stringify(body) });
  const seed = createCompanyApp({ codeDir, companyDir: newRoot, startBackground: false });
  let id, meetingId;
  try {
    await new Promise(resolve => seed.server.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + seed.server.address().port;
    const cwd = path.join(newRoot, "workspaces", "lead");
    const schedule = await fetch(url + "/api/schedules", post({ toRole: "lead", description: "new schedule from API", in: "1s", cwd }, "ceo"));
    assert.equal(schedule.status, 200);
    id = (await schedule.json()).job.id;
    assert.equal(seed.db.getScheduledJob(id).cwd, "workspaces/lead");
    const createMeeting = await fetch(url + "/api/meetings", post({ topic: "Portable API meeting", hostRole: "lead",
      participants: ["lead"], autoRun: false, cwd }));
    assert.equal(createMeeting.status, 201);
    const { meeting } = await createMeeting.json();
    meetingId = meeting.id;
    assert.deepEqual([seed.db.getMeeting(meetingId).cwd, seed.db.getMeeting(meetingId).whiteboard_path],
      ["workspaces/lead", `runtime/meetings/${meetingId}.md`]);
  } finally { await seed.close(); }

  fs.cpSync(newRoot, secondRoot, { recursive: true });
  fs.rmSync(newRoot, { recursive: true });
  const secondDb = path.join(secondRoot, "runtime", "company.db");
  assert.deepEqual(historical(secondDb), history);
  assert.deepEqual(active(secondDb), oldActive);

  // Verify Watchdog code rollback (`git reset --hard last-good`) never touches company root or DB.
  const rbCode = path.join(tmp, "Rollback Code Repo");
  fs.cpSync(codeDir, rbCode, { recursive: true });
  fs.symlinkSync(path.join(source, "node_modules"), path.join(rbCode, "node_modules"), "dir");
  const git = (...args) => execFileSync("git", args, { cwd: rbCode, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init");
  git("config", "user.email", "test@local");
  git("config", "user.name", "Relocate Test");
  git("add", "-A");
  git("commit", "-m", "good");
  git("tag", "last-good");
  const marker = path.join(tmp, "watchdog-upgrade-marker");
  const serverFile = path.join(rbCode, "src", "server.mjs");
  const goodServer = fs.readFileSync(serverFile, "utf8");
  fs.writeFileSync(serverFile, `import fs from "node:fs";\nconst marker = ${JSON.stringify(marker)};\nif (fs.existsSync(marker)) process.exit(1);\nfs.writeFileSync(marker, "1");\nprocess.exit(42);\n` + goodServer);
  git("commit", "-am", "bad-upgrade");
  const badCommit = git("rev-parse", "HEAD");
  const dbBeforeRollback = sha(secondDb);
  const rbWatchdog = spawn(process.execPath, [path.join(rbCode, "src", "watchdog.mjs")], {
    cwd: rbCode, env: { ...cliEnv, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let rbLog = "";
  for (const s of [rbWatchdog.stdout, rbWatchdog.stderr]) s.on("data", d => { rbLog += d; });
  try {
    await waitFor(() => /Server passed health check on port [1-9]\d*/.test(rbLog) && git("rev-parse", "HEAD") === git("rev-parse", "last-good"));
    assert.notEqual(git("rev-parse", "HEAD"), badCommit);
    assert.equal(sha(secondDb), dbBeforeRollback);
  } finally {
    const done = once(rbWatchdog, "exit");
    rbWatchdog.kill("SIGTERM");
    await done;
  }
  const conflict = { ...cliEnv, AGENT_COMPANY_DIR: oldRoot };
  for (const [file, args] of [["src/server.mjs", []], ["bin/co.mjs", ["org"]]]) assert.throws(() => node(file, args, conflict),
    err => err.status !== 0 && /AGENT_HQ_DIR 与 AGENT_COMPANY_DIR/.test(err.stderr) && !err.stdout);
  const { WatchdogServiceManager, resolvePort } = createRequire(import.meta.url)(path.join(codeDir, "desktop", "service-manager.cjs"));
  process.env.PORT = "0";
  assert.equal(resolvePort(codeDir, secondRoot), 0);
  desktop = new WatchdogServiceManager({ codeDir, companyDir: secondRoot, port: 0, nodeBin: process.execPath });
  assert.equal(desktop.port, 0);
  assert.ok(await desktop.start());
  const base = desktop.getBaseUrl();
  assert.match(base, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  await waitFor(() => desktop.getSnapshot().logs.some(line => line.includes(`Server passed health check on port ${desktop.port}.`)));
  const get = async (endpoint, opts) => {
    const r = await fetch(base + endpoint, { signal: AbortSignal.timeout(2500), ...opts });
    return { status: r.status, data: await r.json() };
  };
  const co = (args, caller = "owner") => node("bin/co.mjs", args, { ...cliEnv, AGENT_COMPANY_URL: base, AGENT_COMPANY_CALLER_ROLE: caller });
  assert.match(co(["org"]), /ceo[\s\S]*lead/);
  const { AGENT_HQ_DIR, ...legacyOnly } = { ...cliEnv, AGENT_COMPANY_URL: base };
  assert.match(node("bin/co.mjs", ["org"], { ...legacyOnly, AGENT_COMPANY_DIR: AGENT_HQ_DIR }), /ceo[\s\S]*lead/);
  assert.match(co(["mem", "search", "relocatequartz"]), /marker\.md/);
  const read = p => get("/api/files/read?path=" + encodeURIComponent(p));
  assert.equal((await read("runs/allowed.md")).data.content.trim(), "# Portable report");
  const serviceReadback = await get("/api/services?refresh=1");
  assert.equal(serviceReadback.status, 200);
  assert.deepEqual(serviceReadback.data.services.map(({ id, status }) => [id, status]), [["health", "green"], ["lease", "green"]]);
  assert.equal((await read(path.join(tmp, "parent-private.md"))).status, 403);
  const noMount = await read(path.join(missing, "evidence.md"));
  assert.equal(noMount.status, 404);
  assert.match(noMount.data.error, /外部挂载 offline-share 不可用/);
  const diagnostics = await get("/api/diagnostics");
  assert.deepEqual(diagnostics.data.mounts, [
    { alias: "offline-share", path: missing, status: "unavailable", reason: "路径不存在" },
    { alias: "relocate-missing", path: null, status: "unavailable", reason: "未配置路径" },
    { alias: "bound", path: mounted, status: "available", reason: null },
  ]);
  for (const literal of ["relocate-missing/docs/fixture.md", "relocate-missing", "mount:relocate-missing:docs/fixture.md", "offline-share/fixture.md"]) {
    const result = await read(literal);
    assert.equal(result.status, 404);
    assert.match(result.data.error, /外部挂载 .* 不可用/);
  }
  for (const literal of ["bound/fixture.md", "mount:bound:fixture.md"]) {
    const result = await read(literal);
    assert.equal(result.status, 200);
    assert.match(result.data.content, /Mounted report/);
  }
  assert.equal((await read("mount:bound:../parent-private.md")).status, 403);
  const probe = await get("/api/roles/lead/trigger", { method:"POST" });
  assert.deepEqual(probe.data.results, [{ roleId:"lead", triggerId:"relocate-probe", outcome:"skipped_0token", reason:"relocated precheck uses the new root" }]);
  for (const room of [meetingId, "meeting-open"]) {
    assert.equal((await get(`/api/meetings/${room}/close`, post({}))).status, 200);
    const ended = await get(`/api/meetings/${room}?wait=1`);
    assert.equal(ended.data.meeting.status, "closed");
    assert.equal(ended.data.meeting.whiteboard_path, `runtime/meetings/${room}.md`);
    assert.match((await read(ended.data.meeting.whiteboard_path)).data.content, /会议纪要与行动项/);
  }
  assert.equal(fs.existsSync(path.join(oldRoot, "runtime", "meetings")), false);
  const receipts = () => select(secondDb, `SELECT j.id, j.cwd, j.fire_count, r.role_id, t.parent_id, p.status AS source_status
    FROM scheduler_jobs j JOIN tasks p ON p.id=j.last_task_id JOIN tasks t ON p.id=t.parent_id JOIN runs r ON r.task_id=t.id
    WHERE j.id IN (?, 'sched-future') AND r.trigger_type='async_delegate_callback' AND r.status='completed' ORDER BY j.id`, id);
  const callbacks = await waitFor(() => { const rows = receipts(); return rows.length >= 2 && rows; });
  assert.equal(callbacks.length, 2);
  assert.deepEqual(callbacks.map(r => [r.role_id, r.fire_count, r.source_status]), [["ceo", 1, "done"], ["ceo", 1, "done"]]);
  assert.equal(callbacks.find(r => r.id === "sched-future").cwd, "runs");
  const workerLog = path.join(secondRoot, "worker.jsonl");
  const work = fs.readFileSync(workerLog, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(work.length, 3);
  for (const w of work) assert.deepEqual([w.hq, w.alias, w.url, w.roles], [secondRoot, secondRoot, base, 2]);
  assert.equal(work.find(w => w.input.includes(fixture)).cwd, path.join(secondRoot, "runs"));
  assert.equal(work.find(w => w.input.includes("new schedule from API")).cwd, path.join(secondRoot, "workspaces", "lead"));
  assert.equal(work.find(w => w.input.includes("Portable API meeting")).cwd, path.join(secondRoot, "workspaces", "lead"));
  // A second real scheduler tick must not re-deliver either scheduled callback.
  await delay(15_200);
  for (const job of [id, "sched-future"]) assert.match(co(["schedule","get",job], "ceo"), /Status: fired[\s\S]*FireCount: 1/);
  assert.deepEqual(receipts(), callbacks);
  assert.equal(fs.readFileSync(workerLog, "utf8").trim().split("\n").length, 3);
  assert.equal(fs.existsSync(oldRoot) || fs.existsSync(newRoot), false);
  console.log("PASS second HQ: Watchdog + Desktop find real PORT=0, relative service probes and schedules, legacy and new meetings, mount aliases and parent guard");
} catch (error) {
  if (desktop) console.error(desktop.getSnapshot().logs.join("\n"));
  throw error;
} finally {
  const child = desktop?.child;
  const exited = child && child.exitCode == null && child.signalCode == null ? once(child, "exit") : null;
  desktop?.stop({ stopManagedBackend: true });
  await exited;
  fs.rmSync(tmp, { recursive: true, force: true });
}
