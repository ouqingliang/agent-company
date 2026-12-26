import test from "node:test";
import assert from "node:assert/strict";
import { ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createCompanyApp } from "../src/server.mjs";
import { loadRefFileAnchors } from "../src/core/delegation.mjs";
import { DEFAULT_REPORT_MAX_CHARS, DEFAULT_REPORT_MAX_LINES, resolveReportLimits } from "../src/core/report-gate.mjs";
import { sanitizeCeoReportContent, validateCeoReportContent } from "../src/core/orchestrator.mjs";
import { store } from "../ui/js/store.js";
import { openNewRoleModal } from "../ui/js/views/modals.js";
import { getTaskReviews } from "../src/shared/task-reviews.mjs";
import { renderMarkdown } from "../ui/js/markdown.js";
import { runPiWorker } from "../src/execution/adapters/pi-adapter.mjs";
import { runWorker } from "../src/execution/adapters/index.mjs";
import { waitForChildClose } from "../src/execution/adapters/process-utils.mjs";
import { buildRoleSystemPrompt } from "../src/execution/prompt-builder.mjs";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("AGENT_COMPANY_")) delete process.env[key];
}
const run = promisify(execFile);
const cliFile = path.resolve(import.meta.dirname, "../bin/co.mjs");
const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWtEAAAAASUVORK5CYII=", "base64");

async function fixture(t) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "company-review-"));
  const companyDir = path.join(baseDir, "hq");
  const dir = path.join(companyDir, "workspace");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(companyDir, ".env.local"), "AGENT_COMPANY_AUTH_TOKEN=t10-local");
  const app = createCompanyApp({ companyDir, startBackground: false });
  t.after(() => {
    app.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });
  for (const [id, tier, reportsTo] of [["ceo", 1, "owner"], ["lead", 2, "ceo"], ["worker", 3, "lead"]]) {
    app.registry.saveRole({ id, tier, reportsTo, runtime: "mock", defaultDir: dir });
  }
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = async (endpoint, body, caller = "owner") => {
    const res = await fetch(base + endpoint, {
      method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", "X-Caller-Role": caller, Authorization: "Bearer t10-local" },
    });
    return { status: res.status, data: await res.json() };
  };
  const cliAt = (entry, caller, ...args) => run(process.execPath, [entry, ...args], {
    cwd: dir, env: { ...process.env, AGENT_COMPANY_URL: base, AGENT_COMPANY_AUTH_TOKEN: "t10-local", AGENT_COMPANY_CALLER_ROLE: caller },
  });
  const get = async (endpoint) => {
    const res = await fetch(base + endpoint, { headers: { Authorization: "Bearer t10-local" } });
    return { status: res.status, data: await res.json() };
  };
  return { app, base, dir, get, post, cliAt, cli: cliAt.bind(null, cliFile) };
}

async function waitUntil(check, label) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(label);
    await delay(10);
  }
}

test("Astra defaults do not inject GPT into legacy roles without a model", async t => {
  const { app } = await fixture(t);
  for (const runtime of ["gemini-cli", "antigravity-cli", "mock"]) {
    const file = path.join(app.registry.rolesDir, runtime, "role.json");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({ id: runtime, runtime }));
    const role = app.registry.loadRoleFromDir(path.dirname(file));
    assert.equal(role.model, undefined);
    assert.doesNotMatch(app.registry.saveRole(role).model, /^gpt-/i);
  }
});

test("T10-1. T3 Codex defaults, explicit overrides and new-role form", async (t) => {
  const { app } = await fixture(t);
  for (const [spec, expected] of [
    [{ id: "specialist", tier: 3 }, ["codex", "gpt-6.3-astra", "max"]],
    [{ id: "empty-runtime", runtime: "" }, ["codex", "gpt-6.3-astra", "max"]],
    [{ id: "implicit", thinking: " " }, ["codex", "gpt-6.3-astra", "max"]],
    [{ id: "old", model: "gpt-6.2-astra", thinking: "ultra" }, ["codex", "gpt-6.3-astra", "ultra"]],
    [{ id: "newer", model: "gpt-6.4-astra" }, ["codex", "gpt-6.4-astra", "max"]],
    [{ id: "custom", model: "custom-model", thinking: "high" }, ["codex", "custom-model", "high"]],
    [{ id: "manager", tier: 2 }, ["codex", "gpt-6.3-astra", "low"]],
    [{ id: "ceo", tier: 3 }, ["codex", "gpt-6.3-astra", "low"]],
    [{ id: "explicit", model: "gpt-6-luna" }, ["codex", "gpt-6-luna", "max"]],
    [{ id: "other", runtime: "pi" }, ["pi", "gpt-6.3-astra", "low"]],
  ]) {
    app.registry.saveRole(spec);
    const { runtime, model, thinking } = app.registry.get(spec.id);
    assert.deepEqual([runtime, model, thinking], expected);
  }
  const elements = new Map();
  const previous = globalThis.document;
  globalThis.document = { getElementById(id) {
    if (!elements.has(id)) elements.set(id, { style: {} });
    return elements.get(id);
  } };
  const previousEmployees = store.employees;
  try {
    store.employees = [];
    openNewRoleModal({});
    assert.match(elements.get("modalContent").innerHTML, /创建 CEO/);
    assert.equal(elements.get("nrRuntime").value, "mock");
    store.employees = app.registry.list();
    openNewRoleModal({});
    const html = elements.get("modalContent").innerHTML;
    assert.match(html, /value="3" selected>Tier 3/);
    assert.match(html, /value="codex" selected/);
    for (const [id, value] of Object.entries({ nrProvider: "openai-codex", nrModel: "gpt-6.3-astra", nrThinking: "max", nrPermissionMode: "full" })) {
      assert.equal(elements.get(id).value, value);
    }
    const change = (id, value, event = "onchange") => {
      const field = elements.get(id);
      field.value = value;
      field[event]();
    };
    const engine = () => ["nrRuntime", "nrProvider", "nrModel", "nrThinking"].map((id) => elements.get(id).value);
    const specialist = engine();
    change("nrTier", "2");
    assert.deepEqual(engine(), ["antigravity-cli", "google", "gemini-4-neon-high", "high"]);
    change("nrTier", "3");
    assert.deepEqual(engine(), specialist);
    for (const edit of [["nrRuntime", "pi"], ["nrModel", "chosen", "oninput"], ["nrModel", "chosen"], ["nrThinking", "high"]]) {
      openNewRoleModal({});
      change(...edit);
      const edited = engine();
      change("nrTier", "2");
      assert.deepEqual(engine(), edited);
    }
  } finally {
    store.employees = previousEmployees;
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test("T10-2. Reference snapshots reach sync, async and batched workers; invalid batches have no side effects", async (t) => {
  const { app, dir, post, cli } = await fixture(t);
  const nested = path.join(dir, "nested");
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(dir, "base.md"), "原分支约束甲");
  fs.writeFileSync(path.join(dir, "second.md"), "原分支约束乙");
  fs.writeFileSync(path.join(nested, "item.txt"), "独立条目的原件");
  const spy = t.mock.method(app.orchestrator, "executeRoleRun");
  const job = { fromRole: "lead", toRole: "worker", description: "核验", cwd: dir };
  const single = await app.orchestrator.delegateTask({ ...job, refFiles: "base.md,./base.md" });
  await cli("lead", "delegate", "worker", "异步核验", "--async", "--dir", dir, "--ref-file", "base.md", "--ref-file", "second.md");
  await app.orchestrator.waitForDrain();
  const tasks = [{ to: "worker", task: "批次默认" }, { to: "worker", task: "批次覆盖", dir: nested, refFiles: "item.txt" }];
  await cli("owner", "batch", "--json", JSON.stringify(tasks), "--dir", dir, "--ref-file", "base.md,second.md");
  await app.orchestrator.waitForDrain();
  const prompts = spy.mock.calls.map((c) => c.arguments[0]).filter((o) => o.triggerType === "delegation");
  assert.equal(prompts.length, 4);
  for (const { prompt } of prompts) {
    assert.match(prompt, /按分工对结果负责.*事实.*diff/);
    assert.doesNotMatch(prompt, /请直接执行/);
  }
  assert.equal(prompts[0].taskId, single.taskId);
  assert.equal(prompts[0].prompt.split(path.join(dir, "base.md")).length, 2);
  assert.match(prompts[0].prompt, /原始参考锚点[\s\S]*原分支约束甲/);
  for (const { prompt } of prompts.slice(1, 3)) assert.match(prompt, /原分支约束甲[\s\S]*原分支约束乙/);
  assert.ok(prompts[3].prompt.includes(path.join(nested, "item.txt")));
  assert.match(prompts[3].prompt, /独立条目的原件/);
  assert.doesNotMatch(prompts[3].prompt, /原分支约束[甲乙]/);
  const childTask = app.db.createTask({
    id: "t10-async", title: "已构造提示词", description: "核验", createdBy: "lead", assignedTo: "worker",
  });
  const custom = "请直接执行，保留定制派单正文";
  app.orchestrator._startAsyncDelegation({ ...job, childTask, prompt: custom, refFiles: ["base.md"], depth: 0 });
  await app.orchestrator.waitForDrain();
  const received = spy.mock.calls.at(-1).arguments[0].prompt;
  assert.equal(received.split("\n\n")[0], custom);
  assert.match(received, /原分支约束甲/);

  // Small set (4 x 16KB = 64KB) fits completely under the widened 64KB/file, 192KB total budget.
  const smallFour = ["A", "B", "C", "D"];
  for (const name of smallFour) fs.writeFileSync(path.join(dir, name), name.repeat(16 * 1024));
  const fullFour = loadRefFileAnchors(smallFour, { cwd: dir });
  assert.deepEqual(fullFour.match(/^[ABCD]+$/gm).map((s) => s.length), [16384, 16384, 16384, 16384]);
  assert.doesNotMatch(fullFour, /截断告警/);

  // Oversized set (4 x 68KB = 272KB) caps each at 64KB and total at 192KB.
  const big = ["E", "F", "G", "H"];
  for (const name of big) fs.writeFileSync(path.join(dir, name), name.repeat(68 * 1024));
  const clipped = loadRefFileAnchors(big, { cwd: dir });
  assert.deepEqual(clipped.match(/^[EFGH]+$/gm).map((s) => s.length), [65536, 65536, 65536]);
  assert.match(clipped, /0\/69632 字节/);
  assert.match(clipped, /^> 截断告警：4 个文件未完整内联/m);
  assert.throws(() => loadRefFileAnchors([...big, "absent"], { cwd: dir }), { status: 400 });

  // maxFiles widened to 10 (10 succeed, 11th rejected).
  const tenFiles = Array.from({ length: 10 }, (_, i) => {
    const f = `ref-${i}.txt`;
    fs.writeFileSync(path.join(dir, f), `content-${i}`);
    return f;
  });
  assert.match(loadRefFileAnchors(tenFiles, { cwd: dir }), /content-9/);
  assert.throws(() => loadRefFileAnchors([...tenFiles, "base.md"], { cwd: dir }), { status: 400 });
  const beforeTasks = app.db.listTasks().length;
  const beforeBarriers = app.db.listBarriers().length;
  for (const invalid of ["absent.md", ["nested"], [42], {}, "base.md,"]) {
    const r = await post("/api/internal/delegate", { ...job, async: true, refFiles: invalid });
    assert.equal(r.status, 400, r.data.error);
  }
  const badBatch = await post("/api/internal/delegate-batch", {
    fromRole: "lead", cwd: dir, refFiles: ["base.md"], tasks: [tasks[0], { ...tasks[1], refFiles: "absent.md" }],
  });
  assert.equal(badBatch.status, 400);
  assert.match(badBatch.data.error, /absent\.md/);
  assert.equal(app.db.listTasks().length, beforeTasks);
  assert.equal(app.db.listBarriers().length, beforeBarriers);
  assert.equal(app.orchestrator.getActiveWork().count, 0);
});

function probeExecutable(driver) {
  const win = process.platform === "win32";
  const bin = driver.replace(/\.mjs$/, win ? ".cmd" : "");
  fs.writeFileSync(bin, win ? `@echo off\r\n"${process.execPath}" "${driver}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${driver}" "$@"\n`, { mode: 0o755 });
  return bin;
}

// Exercise the real Codex adapter and CLI without a model account. Two viewpoints
// rendezvous in the child processes, so a serial implementation cannot pass.
function installReviewProbe(app, dir) {
  const driver = path.join(dir, "probe.mjs");
  fs.writeFileSync(driver, String.raw`
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const dir = import.meta.dirname;
const prompt = fs.readFileSync(0, "utf8");
const perspective = prompt.match(/^审阅视角：(.+)$/m)?.[1].trim() || "";
const id = process.env.AGENT_COMPANY_CALLER_ROLE;
fs.appendFileSync(path.join(dir, "calls"), JSON.stringify({ prompt, perspective, id, cwd: process.cwd(), args: process.argv.slice(2),
  controlToken: !!process.env.AGENT_COMPANY_AUTH_TOKEN }) + "\n");
if (perspective === "时限") await delay(3000);
if (perspective === "并行甲" || perspective === "并行乙") {
  fs.writeFileSync(path.join(dir, perspective), "");
  const other = path.join(dir, perspective === "并行甲" ? "并行乙" : "并行甲");
  const deadline = Date.now() + 4000;
  while (!fs.existsSync(other)) {
    if (Date.now() > deadline) throw Error("另一视角未并行启动");
    await delay(20);
  }
}
const first = { 打回: "VERDICT: REJECT", 全文打回: "VERDICT: REJECT", 格式错误: "说明\nVERDICT: PASS", 空首行: "\nVERDICT: PASS" }[perspective] || "VERDICT: PASS";
if (perspective.startsWith("等待")) {
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(path.join(dir, perspective))) {
    if (Date.now() >= deadline) throw Error("审阅未获释");
    await delay(10);
  }
}
const opinion = perspective.startsWith("全文") ? "\n**意见** " + "证".repeat(1700) + "\n结束 " + perspective : "";
console.log(JSON.stringify({ type: "thread.started", thread_id: "must-never-persist" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: first + "\ndelivery.txt:1 核验意见" + opinion } }));
if (perspective === "运行失败") { console.error("审阅进程中断"); process.exitCode = 1; }
`);
  app.configStore.saveConfig({ runtimeDefaults: { codexBin: probeExecutable(driver) } });
  return () => fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean).map((s) => JSON.parse(s));
}

test("T10-3. CLI/API run independent stateless read-only viewpoints, aggregate fail-closed and drain", async (t) => {
  const { app, dir, post, cli, cliAt } = await fixture(t);
  const calls = installReviewProbe(app, dir);
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Review", "-c", "user.email=review@example.test",
    "-c", "commit.gpgSign=false", ...args], { cwd: repo, stdio: "pipe" });
  git("init", "-q");
  const write = (file, content) => fs.writeFileSync(path.join(repo, file), content);
  write("delivery.txt", "旧原件\n");
  git("add", "delivery.txt");
  git("commit", "-qm", "base");
  write("delivery.txt", "新交付\n");
  git("commit", "-qam", "delivery");
  write("reference.md", "原分支契约");
  write("requirements.md", "\uFEFF验收文件要求");
  write("extra.md", "第二份原件");
  const endpoint = "/api/internal/review";
  const opts = { requirement: "原始验收要求", cwd: repo };
  const privateChat = "CHAT_HISTORY_MUST_STAY_PRIVATE";
  app.db.addMessage({ channel: "ceo", sender: "ceo", recipient: "owner", content: privateChat });
  app.db.upsertActiveSession({ roleId: "lead", sessionId: privateChat, runtime: "mock" });
  const sessions = () => app.db.db.prepare("SELECT * FROM employee_sessions ORDER BY role_id").all();
  const originalSessions = sessions();
  const roles = () => fs.readdirSync(app.paths.rolesDir, { recursive: true }).sort();
  const originalRoles = roles();
  assert.equal((await post(endpoint, { ...opts, callerRole: "owner" }, "worker")).status, 403);
  assert.equal((await post(endpoint, opts, "unknown")).status, 403);
  for (const invalid of [{ requirement: " " }, { perspectives: "1,2,3,4,5,6" }, { targetFiles: "absent" },
    { diffRange: "--stat" }, { diffRange: "absent..HEAD" }, { timeoutSec: -1 }]) {
    assert.equal((await post(endpoint, { ...opts, ...invalid })).status, 400);
  }
  assert.equal(app.db.listTasks().length, 0);
  const { stdout } = await cli("lead", "review", opts.requirement, "--file", path.join(repo, "requirements.md"), "--dir", repo,
    "--diff", "HEAD~1..HEAD", "--ref-file", "reference.md", "--ref-file", "extra.md", "--target-file", "delivery.txt,extra.md",
    "--target-file", "reference.md", "--goal", "goal-t10", "--timeout", "10");
  assert.match(stdout, /^VERDICT: PASS/);
  const [single] = calls();
  assert.equal(single.perspective, "全量不变量与减法反向审阅");
  assert.match(single.prompt, /原始验收要求[\s\S]*验收文件要求/);
  assert.match(single.prompt, /原始参考锚点[\s\S]*原分支契约[\s\S]*第二份原件/);
  assert.match(single.prompt, /-旧原件\n\+新交付/);
  assert.match(single.prompt, /待审交付文件[\s\S]*delivery\.txt\n新交付[\s\S]*extra\.md[\s\S]*reference\.md/);
  const [task] = app.db.listTasks();
  assert.equal(task.created_by, "lead");
  assert.equal(task.assigned_to, "ephemeral-reviewer");
  assert.equal(task.objective_id, null);
  assert.equal(task.status, "done");

  write("delivery.txt", "工作区修改\n" + "z".repeat(50 * 1024) + "应在截断之外\n");
  const entry = process.platform === "win32" ? cliFile : path.join(dir, "co");
  if (entry !== cliFile) fs.symlinkSync(path.join(path.dirname(cliFile), "co"), entry);
  await assert.rejects(cliAt(entry, "ceo", "review", "检查工作区", "--dir", repo, "--perspectives", "放行,打回,格式错误,空首行,运行失败"), (err) => {
    assert.equal(err.code, 2);
    assert.match(err.stdout, /^VERDICT: REJECT/);
    assert.match(err.stdout, /\[PASS\] 放行[\s\S]*\[REJECT\] 打回[\s\S]*delivery.txt:1/);
    assert.match(err.stdout, /\[REJECT\] 格式错误[\s\S]*\[REJECT\] 空首行\n首行缺少有效判定[\s\S]*\[REJECT\] 运行失败[\s\S]*审阅进程中断/);
    return true;
  });
  const failed = app.db.listTasks().find((row) => row.status === "failed");
  const artifacts = JSON.parse(failed.artifacts_json);
  assert.equal(artifacts.passed, false);
  assert.deepEqual(artifacts.reviews.map((r) => r.verdict), ["PASS", "REJECT", "REJECT", "REJECT", "REJECT"]);
  const fallback = calls()[1].prompt;
  assert.match(fallback, /\?\? extra\.md/);
  assert.match(fallback, /\+工作区修改/);
  assert.match(fallback, /## Git 状态 \/ 差异（⚠️ 已截断，仅含前 \d+ 字节，最多 24 KiB）/);
  assert.doesNotMatch(fallback, /应在截断之外/);
  assert.ok(Buffer.byteLength(fallback.split("最多 24 KiB）\n")[1]) <= 24 * 1024);

  // Review target/ref files use larger 24 KiB/file budget and still warn explicitly when clipped.
  write("mid.log", "m".repeat(16 * 1024));
  write("huge.log", "h".repeat(30 * 1024));
  await post(endpoint, { ...opts, targetFiles: ["mid.log", "huge.log"] });
  const targetPrompt = calls().at(-1).prompt;
  assert.ok(!targetPrompt.includes("mid.log（已截取"), "16 KiB review file must not clip under 24 KiB review budget");
  assert.match(targetPrompt, /截断告警：1 个文件未完整内联/);
  assert.match(targetPrompt, /huge\.log.*已截取前 24576\/30720 字节/);
  const timed = await post(endpoint, { ...opts, model: "gpt-6.2-sol", perspectives: "时限", timeoutSec: 1 });
  assert.equal(timed.data.verdict, "REJECT");
  assert.match(timed.data.reviews[0].text, /超时/);
  const mock = await post(endpoint, { ...opts, runtime: "mock", requirement: "[VERIFY_RETRY] __SIMULATE_VERIFY_FIX_FILE:forbidden__" });
  assert.equal(mock.data.passed, false);
  assert.ok(!fs.existsSync(path.join(repo, "forbidden")));
  const timeout = t.mock.method(AbortSignal, "timeout");
  await app.orchestrator.runUnbiasedReview({ ...opts, runtime: "mock", targetFiles: "delivery.txt" });
  assert.equal(timeout.mock.callCount(), 0, "Independent review must not arm a default worker timeout");
  timeout.mock.restore();

  const entered = once(app.orchestrator, "sse");
  const pending = post(endpoint, { ...opts, perspectives: ["并行甲", "并行乙"], targetFiles: "delivery.txt" });
  const [running] = await entered;
  assert.equal(running.type, "task_updated");
  assert.equal(running.data.status, "running");
  const active = app.orchestrator.beginDrain();
  assert.deepEqual(active.activeTaskIds, [running.data.id]);
  assert.deepEqual(active.activeRoles, ["ephemeral-reviewer"]);
  const drained = app.orchestrator.waitForDrain();
  assert.equal((await post(endpoint, opts)).status, 503);
  const { status, data } = await pending;
  assert.equal(status, 200);
  assert.equal(data.passed, true);
  assert.equal(data.verdict, "PASS");
  assert.deepEqual(data.perspectives, ["并行甲", "并行乙"]);
  assert.deepEqual(JSON.parse(app.db.getTask(data.taskId).artifacts_json).reviews, data.reviews);
  assert.equal((await drained).activeCount, 0);
  assert.deepEqual(sessions(), originalSessions);
  assert.deepEqual(roles(), originalRoles);
  const records = calls();
  assert.equal(new Set(records.map((r) => r.id)).size, records.length);
  for (const r of records) {
    assert.match(r.id, /^review-ephemeral-/);
    assert.ok(r.args.includes("--ephemeral"));
    assert.ok(!r.args.includes("resume"));
    assert.equal(r.args[r.args.indexOf("-s") + 1], "read-only");
    assert.equal(r.args[r.args.indexOf("-m") + 1], "gpt-6.3-astra");
    assert.ok(r.args.includes('model_reasoning_effort="high"'));
    assert.ok(!r.prompt.includes(privateChat));
    assert.equal(r.controlToken, false);
  }
});

test("T10-4. Report gate collects all violations before persistence/SSE and accepts a readable local PNG", async (t) => {
  const { app, dir, post, cli } = await fixture(t);
  const old = app.db.addMessage({ channel: "ops", sender: "lead", recipient: "worker", content: "已有消息" });
  app.db.db.exec("ALTER TABLE messages DROP COLUMN objective_id");
  app.db.initSchema({ cleanupInterrupted: false });
  assert.equal(app.db.getMessage(old.id).content, "已有消息");
  assert.equal(app.db.getMessage(old.id).objective_id, null);
  const report = (body) => post("/api/ceo/report", body, "ceo");
  const lines = (count) => Array(count).fill("行").join("\n");
  const events = [];
  app.orchestrator.on("sse", (ev) => events.push(ev.type));
  for (const [body, reason] of [
    [{ content: "   " }, /正文/],
    [{ content: lines(91) }, /91.*90/],
    [{ title: "验收", content: lines(89) }, /91.*90/],
    [{ content: lines(100) }, /100.*90/],
    [{ content: lines(101) }, /101.*90/],
    [{ content: "字".repeat(4001) }, /4001.*4000/],
    [{ title: "题", content: "字".repeat(3994) }, /4001.*4000/],
    [{ title: "task-abcdef12-3456", content: "完成" }, /task-abcdef12-3456/],
    [{ content: "请用 co delegate --verify" }, /--verify/],
    [{ content: "![图](/tmp/missing.png)" }, /\/tmp\/missing\.png/],
    [{ content: "![图[原件]](absent(v1(test)).png)" }, /absent\(v1\(test\)\)\.png/],
    [{ content: '![图](missing.png "原件（附注 (")' }, /missing\.png/],
    [{ content: "![图](../outside.png)" }, /越权/],
  ]) {
    const r = await report(body);
    assert.equal(r.status, 400);
    assert.match(r.data.error, reason);
    assert.ok(r.data.violations.some((v) => reason.test(v)));
  }
  const all = await report({ title: "task-abcdef12-3456", content: "co delegate --verify ceo_inbox\n![图](absent.png)\n![图](another.png)" });
  assert.equal(all.data.violations.length, 6);
  // Also verify companyConfig.reportGate custom extraTerms extension point.
  const customGate = validateCeoReportContent("详见 TICKET-031 进展", {
    companyConfig: { reportGate: { extraTerms: [{ label: "自定义编号", pattern: "\\bTICKET-\\d+\\b", flags: "gi" }] } },
  });
  assert.equal(customGate.ok, false);
  assert.match(customGate.violations[0], /TICKET-031/);
  assert.throws(() => app.orchestrator.publishCeoReport({ content: "co review" }), { status: 400 });
  await assert.rejects(cli("ceo", "report", "运行 co delegate"), /内部命令/);
  assert.deepEqual(events, []);
  assert.equal(app.db.listMessages("ceo").length, 0);
  assert.ok(validateCeoReportContent("字".repeat(4000)).ok);
  assert.ok(validateCeoReportContent(lines(90)).ok);
  assert.equal(validateCeoReportContent(lines(91)).ok, false);
  const png = path.join(dir, "验收 图.png");
  fs.writeFileSync(png, pngBytes);
  const body = `四项核验均已通过。\n![图](${encodeURI(png)} "验收图")\n![远程](https://example.org/report.png)`;
  const ok = await report({ title: "验收结论", content: body, objectiveId: "goal-t10" });
  assert.equal(ok.status, 200, ok.data.error);
  const [saved] = app.db.listMessages("ceo");
  assert.equal(saved.content, `**验收结论**\n\n${body}`);
  assert.equal(saved.objective_id, null);
  assert.deepEqual(events, ["ceo_message", "stats_updated"]);
  assert.equal((await report({ content: lines(90) })).status, 200);
  assert.equal(DEFAULT_REPORT_MAX_CHARS, 4000);
  assert.equal(DEFAULT_REPORT_MAX_LINES, 90);
  assert.deepEqual(resolveReportLimits({ reportGate: { maxChars: 2500, maxLines: 60 } }), { effectiveMaxChars: 2500, effectiveMaxLines: 60 });
  const customCeoPrompt = buildRoleSystemPrompt({
    role: app.registry.get("ceo"),
    companyConfig: { ...app.companyConfig, reportGate: { maxChars: 2500, maxLines: 60 } },
    paths: app.paths,
    directReports: [{ id: "dev", name: "研发", tier: 3 }],
  });
  assert.match(customCeoPrompt, /2500 字\/60 行/);

  for (const roleId of ["ceo", "lead"]) {
    const prompt = buildRoleSystemPrompt({ role: app.registry.get(roleId), companyConfig: app.companyConfig,
      paths: app.paths, directReports: [{ id: "dev", name: "研发", tier: 3 }] });
    assert.match(prompt, /--ref-file/);
    assert.match(prompt, /co review/);
    if (roleId === "ceo") assert.match(prompt, /4000 字\/90 行/);
  }
});

test("T10-5. Router maps child exit codes to 500 and keeps serving", async (t) => {
  const { app, post } = await fixture(t);
  let status = 1;
  const stub = t.mock.method(app.orchestrator, "runUnbiasedReview", () => {
    throw Object.assign(new Error("子进程失败"), { status });
  });
  for (status of [1, 399, 600, "403", 403, 599]) {
    const r = await post("/api/internal/review", { requirement: "验收" });
    assert.equal(r.status, [403, 599].includes(status) ? status : 500);
    assert.equal(r.data.error, "子进程失败");
  }
  stub.mock.restore();
  assert.equal((await post("/api/internal/review", {})).status, 400);
});

test("T10-6. Anchor paths enforce live roots and reject invalid defaults before any batch writes", async (t) => {
  const { app, dir, post } = await fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "company-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const options = { paths: app.paths, cwd: dir, companyConfig: app.configStore.loadConfig() };
  const safe = "rules.txt";
  const source = path.join(outside, safe);
  fs.writeFileSync(source, "独立工作区原件");
  const parentFile = path.join(path.dirname(app.paths.companyDir), "parent-private.md");
  fs.writeFileSync(parentFile, "父目录不是授权根");
  assert.throws(() => loadRefFileAnchors(parentFile, options), { status: 403 });
  fs.writeFileSync(path.join(dir, safe), "本地约束");
  fs.mkdirSync(path.join(dir, ".ssh"));
  fs.writeFileSync(path.join(dir, ".ssh", safe), "测试占位");
  fs.symlinkSync(outside, path.join(dir, "other"), "junction");
  fs.symlinkSync(path.join(dir, ".ssh"), path.join(dir, "keys"), "junction");
  assert.match(loadRefFileAnchors(safe, options), /本地约束/);
  for (const file of [".env", ".EnV.local", ".ssh/rules.txt", ".aws/config", "id_rsa.pub", "secrets/record",
    source, "../rules.txt", "other/rules.txt", "keys/rules.txt"]) {
    assert.throws(() => loadRefFileAnchors(file, options), { status: 403 }, file);
  }
  assert.throws(() => loadRefFileAnchors("keys/rules.txt", { cwd: dir }), { status: 403 });
  fs.mkdirSync(path.join(dir, "%2Essh"));
  fs.writeFileSync(path.join(dir, "%2Essh", safe), "字面百分号目录");
  assert.match(loadRefFileAnchors("%2Essh/rules.txt", options), /字面百分号目录/);
  for (const file of ["missing", "rules\0.txt", "rules%00.txt"]) {
    assert.throws(() => loadRefFileAnchors(file, options), { status: 400 });
  }
  const job = { fromRole: "lead", toRole: "worker", description: "检查原件", cwd: dir };
  const tasks = [{ ...job, refFiles: [safe] }, { ...job, refFiles: [] }];
  for (const [refFiles, expected] of [["missing", 400], [[17], 400], [source, 403]]) {
    const r = await post("/api/internal/delegate-batch", { ...job, tasks, refFiles });
    assert.equal(r.status, expected, r.data.error);
  }
  for (const [route, body] of [
    ["delegate", { ...job, refFiles: parentFile, async: false }],
    ["delegate", { ...job, refFiles: source, async: false }],
    ["delegate", { ...job, refFiles: source, async: true }],
    ["delegate-batch", { ...job, tasks: [...tasks, { ...job, refFiles: source }] }],
    ["review", { requirement: "原始需求", cwd: dir, refFiles: source }],
    ["review", { requirement: "原始需求", cwd: dir, targetFiles: source }],
  ]) {
    assert.equal((await post("/api/internal/" + route, body)).status, 403, route);
  }
  assert.throws(() => app.orchestrator._startAsyncDelegation({ ...job, childTask: {}, refFiles: source }), { status: 403 });
  assert.equal(app.db.listTasks().length, 0);
  assert.equal(app.db.listBarriers().length, 0);
  assert.equal(app.orchestrator.getActiveWork().count, 0);
  app.configStore.saveConfig({ knownDirs: [{ path: outside }] });
  assert.equal((await post("/api/internal/delegate", { ...job, refFiles: source })).status, 200);
  const spy = t.mock.method(app.orchestrator, "executeRoleRun");
  await app.orchestrator.delegateBatch({ ...job, refFiles: safe, tasks: [{ ...job, cwd: outside }] });
  await app.orchestrator.waitForDrain();
  assert.match(spy.mock.calls[0].arguments[0].prompt, /独立工作区原件/);
});

test("T10-7. Report gate and Markdown reader agree on code examples and balanced image and link paths", async (t) => {
  const { dir, cli, post } = await fixture(t);
  const report = (content) => post("/api/ceo/report", { content }, "ceo");
  const internals = [
    ..."org task ask mem session sync decide".split(" ").map((cmd) => "co " + cmd),
    ..."dir file title goal task diff json mode".split(" ").map((flag) => "--" + flag),
    "stderr", "view=lite", "live-strip", "ceo_inbox", "active_session_id", "rejectIfDraining",
  ];
  for (const term of internals) {
    const r = await report("记录中的 `" + term + "`。");
    assert.equal(r.status, 400, term);
    assert.ok(r.data.violations.some((reason) => reason.includes(term)), term);
  }
  const sample = "行内示例 `![demo](/missing.png)`。\n```md\n![示例](also-missing.png)\n```";
  await cli("ceo", "report", sample);
  const png = path.join(dir, "图(1).png");
  fs.writeFileSync(png, pngBytes);
  const markdown = sample + `\n![验收[原件]](<${png}> "图注 (")\n[详情](说明(1).md)`;
  assert.equal((await report(markdown)).status, 200);
  const html = renderMarkdown(markdown, { baseDir: dir });
  assert.equal(html.match(/<img /g)?.length, 1);
  assert.ok(html.includes(`src="/api/files/raw?path=${encodeURIComponent(png)}"`));
  assert.ok(html.includes(`data-md-path="${path.join(dir, "说明(1).md")}"`));
  assert.match(html, /alt="验收\[原件\]"/);
  assert.match(html, /<code>!\[demo\]\(\/missing.png\)<\/code>/);
  const linked = renderMarkdown("[![现场](图(1).png)](说明(1).md)", { baseDir: dir });
  assert.ok(linked.includes(`<img class="md-img" src="/api/files/raw?path=${encodeURIComponent(png)}"`));
  assert.ok(linked.includes(`data-md-path="${path.join(dir, "说明(1).md")}"`));
  assert.equal((await report(markdown + "\n![实际图](missing.png)")).status, 400);
});

test("T10-8. Barrier report gates deliver one validated rewrite or a deterministic fallback", async (t) => {
  const { app, dir } = await fixture(t);
  const orch = app.orchestrator;
  const execute = orch.executeRoleRun.bind(orch);
  const rewrites = [], events = [];
  let reply = "字".repeat(4001), rewrite = "两部门已完成核查。";
  t.mock.method(orch, "executeRoleRun", async (opts) => {
    if (opts.triggerType === "ceo_report_gate_rewrite") {
      rewrites.push(opts);
      if (rewrite instanceof Error) throw rewrite;
      return { ...await execute(opts), text: rewrite };
    }
    const result = await execute(opts);
    return opts.triggerType === "barrier_callback" ? { ...result, text: reply } : result;
  });
  orch.on("sse", (ev) => events.push(ev));
  const job = { fromRole: "ceo", toRole: "lead", cwd: dir, description: "核对完成结果" };
  const batch = async (title) => {
    const { barrierId } = await orch.delegateBatch({ ...job, title, tasks: [job], notifyOwner: true });
    await orch.waitForDrain();
    const barrier = app.db.getBarrier(barrierId);
    assert.equal(barrier.status, "completed");
    assert.ok(barrier.owner_message_id);
    return app.db.getMessage(barrier.owner_message_id);
  };

  assert.equal((await batch("本次核查")).content, rewrite);
  assert.equal(rewrites[0].newSession, false);
  assert.match(rewrites[0].prompt, /超过 4000/);
  assert.ok(rewrites[0].prompt.includes(reply));

  reply = "测试已完成。co review --dir stderr ![图](missing.png)";
  rewrite = "co review stderr";
  assert.match((await batch("验收回执")).content, /测试已完成/);
  rewrite = new Error("改写岗位暂不可用");
  reply = "已完成。";
  assert.match((await batch("co org 与 stderr ![现场图](absent.png)")).content, /已完成/);
  assert.equal(app.db.getTask(rewrites[2].taskId).status, "failed");
  const alerts = () => app.db.listCeoInbox().filter(i => i.from_role === "system").reverse();
  assert.deepEqual(alerts().map(a => a.status), ["processed", "unread", "unread"]);
  assert.match(alerts()[0].summary, /超过 4000/);
  assert.match(alerts()[2].summary, /co org.*stderr.*absent\.png.*安全送达/);
  for (const [i, alert] of alerts().entries()) {
    const [run] = app.db.listRunsByTask(alert.task_id);
    const gateEvents = app.db.listRoleEvents("ceo").filter(e => e.run_id === run.id && e.event_type.startsWith("auto_report_gate_"));
    assert.deepEqual(gateEvents.map(e => e.event_type), ["auto_report_gate_blocked", i ? "auto_report_gate_fallback" : "auto_report_gate_healed"]);
    assert.ok(alert.summary.startsWith(gateEvents[0].summary));
    assert.ok(events.some(ev => ev.type === "ceo_inbox_updated" && ev.data.id === alert.id));
  }
  assert.ok((await batch("验收回执")).content.includes(reply));
  await batch("完成核查");
  assert.equal(rewrites.length, 3);
  const count = app.db.listMessages("ceo").length;
  assert.throws(() => orch.publishCeoReport({ content: "co review" }), { status: 400 });
  assert.equal(app.db.listMessages("ceo").length, count);

  for (const isReportRewrite of [true, false]) {
    if (!isReportRewrite) orch.beginDrain();
    const out = await orch.publishCeoCallbackReport({ content: "stderr" }, { isReportRewrite });
    assert.deepEqual([out.ok, out.healed, out.fallback], [true, false, true]);
    assert.equal(out.message.kind, "report");
  }
  assert.equal(rewrites.length, 3);
  const reports = app.db.listMessages("ceo");
  assert.equal(reports.length, 7);
  assert.deepEqual(events.filter(e => e.type === "ceo_message").map(e => e.data.id), reports.map(r => r.id));
  assert.ok(reports.every(r => validateCeoReportContent(r.content, { paths: app.paths }).ok));
});

test("T10-8b. Report fallback preserves accessible images and code samples within the complete title and body budget", async (t) => {
  const { dir, app } = await fixture(t);
  const png = path.join(dir, "现场(1).png");
  fs.writeFileSync(png, pngBytes);
  const good = `![通过](<${png}>)`;
  const sample = "`![示例](absent.png)`";
  const options = { title: "task-abcdef12-3456 验收", paths: app.paths, maxChars: 250, maxLines: 8 };
  const original = [good, "![站点](https://example.org/a.png)", sample, "![漏图](missing(v1).png)", "", "", "内部 co review --force stderr", "结".repeat(5000)].join("\n");
  const out = sanitizeCeoReportContent(original, options);
  assert.ok(out.ok);
  assert.ok(out.content.includes(good) && out.content.includes("https://example.org/a.png") && out.content.includes(sample));
  assert.match(out.content, /省略不可访问/);
  assert.match(out.content, /已省略 \d+ 字.*完整内容见原件/);
  assert.match(out.content, /结+$/);
  assert.doesNotMatch(out.content, /task-abcdef12-3456|missing\(v1\)|stderr|co review|--force/);
  assert.ok(validateCeoReportContent(out.content, { ...options, title: "" }).ok);

  // Closing risk/todo tail is preserved intact alongside opening conclusion.
  const structuredLong = [
    "开头核心结论：本轮验证已通过。",
    ...Array.from({ length: 40 }, (_, i) => `中间明细第 ${i + 1} 行：说明正文填充内容。`),
    "末尾关键风险：灰度切换需保留回滚窗口。",
    "末尾待办：明早核对监控曲线。",
  ].join("\n");
  const preserved = sanitizeCeoReportContent(structuredLong, { maxChars: 300, maxLines: 10 });
  assert.ok(preserved.ok);
  assert.match(preserved.content, /开头核心结论：本轮验证已通过/);
  assert.match(preserved.content, /已省略 \d+ 字.*完整内容见原件/);
  assert.match(preserved.content, /末尾关键风险：灰度切换需保留回滚窗口/);
  assert.match(preserved.content, /末尾待办：明早核对监控曲线/);

  // Small line budgets (maxLines=1, 2, titled maxLines=3/4) and tight maxChars preserve head+tail without placeholder fallback.
  const threeLines = "核心结论\n中间说明\n末尾风险";
  const twoLineRes = sanitizeCeoReportContent(threeLines, { maxChars: 100, maxLines: 2 });
  assert.ok(twoLineRes.ok && twoLineRes.content.split("\n").length <= 2 && [...twoLineRes.content].length <= 100);
  assert.match(twoLineRes.content, /核心结论/);
  assert.match(twoLineRes.content, /末尾风险/);
  assert.doesNotMatch(twoLineRes.content, /省略 0 字|原始汇报已收到/);

  const oneLineRes = sanitizeCeoReportContent(threeLines, { maxChars: 100, maxLines: 1 });
  assert.ok(oneLineRes.ok && !oneLineRes.content.includes("\n") && [...oneLineRes.content].length <= 100);
  assert.match(oneLineRes.content, /核心结论/);
  assert.match(oneLineRes.content, /末尾风险/);
  assert.doesNotMatch(oneLineRes.content, /原始汇报已收到/);

  for (const ml of [3, 4]) {
    const titled = sanitizeCeoReportContent(threeLines, { title: "汇报", maxChars: 100, maxLines: ml });
    assert.ok(titled.ok && titled.content.split("\n").length <= ml && [...titled.content].length <= 100, `maxLines=${ml}`);
    assert.match(titled.content, /核心结论/);
    assert.match(titled.content, /末尾风险/);
    assert.doesNotMatch(titled.content, /省略 0 字|原始汇报已收到/);
  }

  const tightBody = "核心结论：" + "中".repeat(40) + "\n末尾风险：回滚";
  for (const [mc, ml] of [[16, 2], [18, 3], [40, 1]]) {
    const tight = sanitizeCeoReportContent(tightBody, { maxChars: mc, maxLines: ml });
    assert.ok(tight.ok && [...tight.content].length <= mc && tight.content.split("\n").length <= ml, `${mc}/${ml}`);
    assert.match(tight.content, /核心/);
    assert.match(tight.content, /回滚/);
    assert.doesNotMatch(tight.content, /省略 0 字|原始汇报已收到/);
  }
  const flags = sanitizeCeoReportContent('已完成 co mem search --scope=topics --limit="5" --json。验收通过。');
  assert.ok(flags.ok && flags.content.endsWith("。验收通过。"));
  assert.doesNotMatch(flags.content, /--|=|topics|"5"/);
  const named = path.join(dir, "task-abcdef12-3456.png");
  fs.writeFileSync(named, pngBytes);
  const picture = sanitizeCeoReportContent(`![现场](<${named}>)`, { paths: app.paths });
  assert.ok(validateCeoReportContent(picture.content, { paths: app.paths }).ok);
  assert.equal(decodeURIComponent(picture.content), `![现场](<${named}>)`);
  for (const text of ["", " ", "co review --force " + "🌱".repeat(4200)]) {
    const tiny = sanitizeCeoReportContent(text, { title: "超长标题".repeat(50), maxChars: 3, maxLines: 1 });
    assert.ok(tiny.ok && [...tiny.content].length <= 3 && !tiny.content.includes("\n"));
  }
});

test("T10-8c. Restart during a legacy single or current batch rewrite delivers and links one callback report across replays", async (t) => {
  for (const batch of [false, true]) {
    const { app, dir } = await fixture(t);
    const { orchestrator, paths } = app;
    app.registry.saveRole({ ...app.registry.get("ceo"), name: "task-abcdef12-3456" });
    const dbPath = path.join(dir, "interrupted.db");
    orchestrator.on("sse", ({ type, data }) => {
      if (type === "task_updated" && data.status === "running" && data.title === "改写被门禁拦截的老板汇报") {
        // Freeze the on-disk state at the real rewrite boundary.
        app.db.db.prepare("VACUUM INTO ?").run(dbPath);
      }
    });
    const job = { fromRole: "ceo", toRole: "lead", description: "核对交付", cwd: dir, objectiveId: "goal-restart" };
    if (batch) await orchestrator.delegateBatch({ ...job, title: "task-abcdef12-3456 批次核验", tasks: [job], notifyOwner: true });
    else {
      // Recreate the pending report format written by versions that published single callbacks.
      const { taskId } = await orchestrator.delegateTask({ ...job, async: true, wakeCaller: false });
      await orchestrator.waitForDrain();
      const inbox = app.db.listCeoInbox().find(item => item.task_id === taskId);
      const review = app.db.createTask({ id: "legacy-review", parentId: taskId, createdBy: "lead", assignedTo: "ceo", title: "旧版回调", description: "验收" });
      await orchestrator.publishCeoCallbackReport({ objectiveId: job.objectiveId, content: "含 stderr 的回执" }, { taskId: review.id, inboxItemId: inbox.id });
    }
    await orchestrator.waitForDrain();
    assert.ok(fs.existsSync(dbPath), "the rewrite reached running");

    const pushes = [];
    const restart = () => {
      const next = createCompanyApp({ companyDir: paths.companyDir, dbPath, cleanupInterrupted: true, startBackground: false });
      next.orchestrator.on("sse", ({ type, data }) => { if (type === "ceo_message") pushes.push(data.id); });
      return next;
    };
    let next = restart();
    try {
      const recover = () => next.orchestrator.recoverPendingCeoWakeups();
      const reports = () => next.db.listMessages("ceo").filter(m => m.kind === "report");
      const [source] = next.db.listCeoInbox().filter(i => i.from_role === "lead");
      const [pending] = next.db.listPendingCeoReports();
      if (!batch) assert.equal(source.status, "unread");
      else assert.equal(source, undefined);
      assert.equal(reports().length, 0);
      const interruptedIds = next.db.listTasks().filter(task => task.result_summary?.startsWith("因服务重启中断")).map(task => task.id);
      const recovered = await recover();
      assert.deepEqual(recovered.interruptedTaskIds.sort(), interruptedIds.sort());
      assert.equal(recovered.recoveredCount, 1 + interruptedIds.length);
      const [report] = reports();
      assert.equal(report.task_id, pending.taskId);
      assert.equal(report.objective_id, null);
      assert.ok(validateCeoReportContent(report.content, { paths }).ok);
      if (source) assert.equal(next.db.getCeoInboxItem(source.id).status, "processed");
      assert.deepEqual(next.db.listPendingCeoReports(), []);
      if (batch) {
        assert.equal(next.db.getBarrier(pending.barrierId).owner_message_id, report.id);
        // Replay a pending receipt alongside a report already committed for its task.
        next.db.setSchedulerState(`pending_ceo_report:${pending.taskId}`, JSON.stringify(pending));
        next.db.updateBarrier(pending.barrierId, { status: "failed", ownerMessageId: null });
        assert.equal((await recover()).recoveredCount, 1);
        const barrier = next.db.getBarrier(pending.barrierId);
        assert.deepEqual([barrier.status, barrier.review_task_id, barrier.owner_message_id], ["completed", report.task_id, report.id]);
      }
      assert.equal((await recover()).recoveredCount, 0);
      next.close();
      next = restart();
      assert.deepEqual(await recover(), { recoveredCount: 0, inboxIds: [], interruptedTaskIds: [] });
      assert.deepEqual(reports().map(m => m.id), [report.id]);
      assert.deepEqual(pushes, [report.id]);
      assert.deepEqual(next.db.listCeoInbox().filter(i => i.from_role === "system").map(i => i.id), [pending.alertId]);
      assert.deepEqual(next.db.listRoleEvents("ceo").filter(e => e.event_type.startsWith("auto_report_gate_")).map(e => e.event_type),
        ["auto_report_gate_blocked", "auto_report_gate_fallback"]);
    } finally { next.close(); }
  }
});

test("T10-9. Pi waits for RPC close and rejects a PASS followed by exit 17 in both the worker and review", async (t) => {
  const { app, dir, post, cli } = await fixture(t);
  const driver = path.join(dir, "pi-probe.mjs");
  const eof = path.join(dir, "stdin-ended");
  const release = path.join(dir, "exit-code");
  fs.writeFileSync(driver, String.raw`
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
for await (const line of createInterface({ input: process.stdin })) {
  const { type, message } = JSON.parse(line);
  if (type !== "prompt") continue;
  if (message !== "空输出") console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "VERDICT: PASS\n已检查" }] } }));
  if (message === "仅正文") {
    process.stdin.destroy();
    break;
  }
  console.log(JSON.stringify({ type: "agent_settled" }));
}
fs.writeFileSync(path.join(import.meta.dirname, "stdin-ended"), "");
const release = path.join(import.meta.dirname, "exit-code");
const deadline = Date.now() + 6000;
while (!fs.existsSync(release) && Date.now() < deadline) await delay(10);
process.exitCode = fs.existsSync(release) ? Number(fs.readFileSync(release, "utf8")) : 99;
`);
  const piBin = probeExecutable(driver);
  app.configStore.saveConfig({ runtimeDefaults: { piBin } });
  const status = [];
  const worker = (prompt = "验收") => runPiWorker({ role: { id: "probe", runtime: "pi" }, prompt, cwd: dir, piBin,
    timeoutSec: 10, onEvent: (ev) => status.push(ev.summary) });
  fs.writeFileSync(release, "17");
  await assert.rejects(worker(), /pi exited with code 17/);
  assert.ok(status.includes("Pi 任务已完成，等待进程退出..."));
  fs.writeFileSync(release, "0");
  assert.match((await worker()).text, /^VERDICT: PASS/);
  assert.equal((await worker("空输出")).text, "");
  assert.match((await worker("仅正文")).text, /^VERDICT: PASS/);
  fs.unlinkSync(release);
  fs.unlinkSync(eof);

  const orch = app.orchestrator;
  const request = post("/api/internal/review", { requirement: "核对退出状态", runtime: "pi", cwd: dir, timeoutSec: 10 });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(eof) && Date.now() < deadline) await delay(10);
  const receivedEof = fs.existsSync(eof);
  const [task] = app.db.listTasks();
  const active = orch.getDrainState();
  const drained = orch.waitForDrain();
  fs.writeFileSync(release, "17");
  const { status: http, data } = await request;
  assert.ok(receivedEof, "the child received EOF after agent_settled");
  assert.equal(task.status, "running");
  assert.deepEqual(active.activeTaskIds, [task.id]);
  assert.ok(active.activeCount > 0);
  assert.equal(http, 200);
  assert.equal(data.passed, false);
  assert.equal(data.verdict, "REJECT");
  assert.match(data.reviews[0].text, /pi exited with code 17/);
  assert.equal(app.db.getTask(data.taskId).status, "failed");
  assert.equal((await drained).activeCount, 0);

  // The CLI uses the default reviewer. Select Pi for this isolated server's default.
  const review = orch.runUnbiasedReview.bind(orch);
  t.mock.method(orch, "runUnbiasedReview", (opts) => review({ runtime: "pi", ...opts }));
  await assert.rejects(cli("ceo", "review", "核对退出状态", "--dir", dir), (err) => {
    assert.equal(err.code, 2);
    assert.match(err.stdout, /^VERDICT: REJECT[\s\S]*pi exited with code 17/);
    return true;
  });
});

test("T10-10. Slow Git serves health and each collection can be aborted by its eventual task ID before SQLite insertion", async (t) => {
  const { app, dir, post, get, cli } = await fixture(t);
  const orch = app.orchestrator;
  installReviewProbe(app, dir);
  const review = (opts) => post("/api/internal/review", { requirement: "审查原件", cwd: dir, ...opts }, "lead");
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  fs.writeFileSync(path.join(dir, "tracked.txt"), "原件");
  git("add", "tracked.txt");
  for (const [opts, code] of [[{ cwd: {} }, 400], [{ diffRange: false }, 400], [{ diffRange: "missing..HEAD" }, 400], [{ targetFiles: ["missing"] }, 400], [{ refFiles: [".env"] }, 403]]) {
    assert.equal((await review(opts)).status, code);
    assert.equal(orch.getActiveWork().count, 0);
    assert.equal(orch.activeReviewControllers.size, 0);
    assert.equal(app.db.listTasks().length, 0);
  }

  // Hold a real git status inside its fsmonitor hook until the HTTP client releases it.
  const gitDir = path.join(dir, ".git");
  const driver = path.join(gitDir, "slow.mjs");
  const entered = path.join(gitDir, "entered");
  const release = path.join(gitDir, "release");
  fs.writeFileSync(driver, String.raw`
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const root = import.meta.dirname;
fs.appendFileSync(path.join(root, "entered"), process.env.GIT_OPTIONAL_LOCKS + "\n");
const deadline = Date.now() + 4000;
while (!fs.existsSync(path.join(root, "release")) && Date.now() < deadline) await delay(10);
fs.writeFileSync(path.join(root, "left"), "");
process.exitCode = 1;
`);
  const hook = path.join(gitDir, "fsmonitor-test");
  fs.writeFileSync(hook, `#!/bin/sh\nexec "${process.execPath.replaceAll("\\", "/")}" "${driver.replaceAll("\\", "/")}"\n`, { mode: 0o755 });
  git("config", "core.fsmonitor", hook);
  const startCliReview = (requirement) => {
    const pending = cli("lead", "review", requirement);
    let stderr = "";
    pending.child.stderr.on("data", (chunk) => { stderr += chunk; });
    return {
      receipt: () => stderr.match(/--task (task-[a-z0-9-]+)/)?.[1],
      done: pending.then((r) => ({ ...r, code: 0 }), (err) => err),
    };
  };
  const pending = startCliReview("核对第一份原件");
  const survivor = startCliReview("核对第二份原件");
  try {
    await waitUntil(() => fs.existsSync(entered) && fs.readFileSync(entered, "utf8").split("\n").length >= 3, "both Git collections must enter");
    await waitUntil(() => pending.receipt() && survivor.receipt(), "each CLI needs its own handle during collection");
    const first = pending.receipt();
    const second = survivor.receipt();
    assert.notEqual(first, second);
    const active = (await get("/api/state")).data.draining.activeReviews;
    for (const [id, title] of [[first, "核对第一份原件"], [second, "核对第二份原件"]]) {
      assert.deepEqual(active.find((r) => r.taskId === id), { taskId: id, callerRole: "lead", title: "独立审阅 · " + title });
    }
    const start = performance.now();
    assert.equal((await get("/api/health")).status, 200);
    const healthMs = Math.round(performance.now() - start);
    assert.ok(!fs.existsSync(path.join(gitDir, "left")), "health must finish while Git is still blocked");
    assert.equal(fs.readFileSync(entered, "utf8"), "0\n0\n");
    const state = orch.beginDrain();
    assert.equal(state.activeCount, 2);
    assert.deepEqual(state.activeRoles, ["ephemeral-reviewer"]);
    assert.deepEqual(state.activeTaskIds.sort(), [first, second].sort());
    assert.equal(app.db.listTasks().length, 0);
    const drained = orch.waitForDrain();
    assert.equal((await review({})).status, 503);
    await cli("lead", "abort", "ephemeral-reviewer", "--task", first);
    assert.equal(orch.activeReviewControllers.get(second).controller.signal.aborted, false);
    fs.writeFileSync(release, "");
    const [cancelled, kept] = await Promise.all([pending.done, survivor.done]);
    assert.equal(cancelled.code, 2);
    assert.ok(cancelled.stdout.startsWith(`VERDICT: REJECT (${first})`));
    assert.match(cancelled.stdout, /已中止/);
    assert.equal(kept.code, 0);
    assert.ok(kept.stdout.startsWith(`VERDICT: PASS (${second})`));
    assert.equal((await drained).activeCount, 0);
    assert.equal(orch.activeReviewControllers.size, 0);
    assert.deepEqual(app.db.listTasks().map((task) => [task.id, task.status]), [[second, "done"]]);
    t.diagnostic(`Two CLI receipts during Git collection: health=200 in ${healthMs}ms, active=2, rows=0; targeted abort exited 2 and peer exited 0, final active=0`);
  } finally {
    fs.writeFileSync(release, "");
    await Promise.all([pending.done, survivor.done]);
  }
});

test("T10-11. Review abort targets one task or the caller's reviews and remains available throughout drain", async (t) => {
  const { app, dir, post, cli } = await fixture(t);
  const orch = app.orchestrator;
  app.registry.saveRole({ id: "peer", tier: 2, reportsTo: "ceo", runtime: "mock", defaultDir: dir });
  fs.writeFileSync(path.join(dir, "source.txt"), "验收材料");
  const calls = installReviewProbe(app, dir);
  const endpoint = "/api/roles/ephemeral-reviewer/abort";
  const start = (caller, perspectives) => post("/api/internal/review", {
    requirement: perspectives[0], perspectives, cwd: dir, targetFiles: "source.txt", timeoutSec: 0,
  }, caller);
  const abort = (caller, taskId) => post(endpoint, { taskId, reason: "验收中止" }, caller);
  const running = (first) => app.db.listTasks().find((task) => task.description === first && task.status === "running").id;
  const checkAborted = async (pending, count) => {
    const { status, data } = await pending;
    assert.equal(status, 200);
    assert.equal(data.passed, false);
    assert.equal(data.reviews.filter((r) => r.verdict === "REJECT" && r.text.includes("已中止")).length, count);
    const task = app.db.getTask(data.taskId);
    assert.equal(task.status, "failed");
    assert.equal(task.result_summary, "VERDICT: REJECT (Aborted)");
    assert.deepEqual(JSON.parse(task.artifacts_json).reviews, data.reviews);
  };
  assert.equal((await post("/api/roles/ephemeral-reviewer/pause", {})).status, 404);
  assert.equal((await post("/api/roles/missing/abort", {})).status, 404);
  for (const caller of ["worker", "missing"]) assert.equal((await abort(caller)).status, 403);
  assert.equal((await abort("lead")).data.aborted, false);

  const a = start("lead", ["等待甲", "等待乙"]);
  const b = start("lead", ["等待丙"]);
  const survivor = start("peer", ["等待保留"]);
  await waitUntil(() => fs.existsSync(path.join(dir, "calls")) && calls().length === 4, "four viewpoints did not start");
  assert.equal((await post(endpoint, { taskId: "" }, "owner")).status, 400);
  for (const caller of ["worker", "peer"]) assert.equal((await abort(caller, running("等待甲"))).status, 403);
  assert.equal((await abort("lead", running("等待保留"))).status, 403);
  await assert.rejects(cli("lead", "abort", "ephemeral-reviewer", "--task"), /任务 ID/);
  const { stdout } = await cli("lead", "abort", "ephemeral-reviewer", "--task", running("等待甲"), "--reason", "定向中止");
  assert.match(stdout, /已中止 ephemeral-reviewer/);
  await checkAborted(a, 2);
  assert.deepEqual(new Set(orch.getActiveWork().taskIds), new Set([running("等待丙"), running("等待保留")]));
  assert.equal((await abort("lead")).data.abortedCount, 1);
  await checkAborted(b, 1);
  assert.equal((await abort("lead")).status, 403);
  fs.writeFileSync(path.join(dir, "等待保留"), "");
  assert.equal((await survivor).data.passed, true);

  const c = start("lead", ["等待丁"]);
  const d = start("peer", ["等待戊"]);
  const e = start("lead", ["等待己"]);
  await waitUntil(() => calls().length === 7, "remaining reviewers did not start");
  assert.equal(orch.beginDrain().activeCount, 3);
  const drained = orch.waitForDrain();
  assert.equal((await abort("ceo", running("等待戊"))).data.abortedCount, 1);
  assert.equal((await abort("owner")).data.abortedCount, 2);
  await Promise.all([c, d, e].map((request) => checkAborted(request, 1)));
  assert.equal((await drained).activeCount, 0);
  assert.equal(orch.activeReviewControllers.size, 0);
  assert.equal((await abort("owner")).data.aborted, false);
});

test("T10-12. Lists and SSE carry summaries while task detail and CLI read every full opinion", async (t) => {
  const { app, base, dir, post, get, cli } = await fixture(t);
  const artifact = path.join(dir, "artifact.txt");
  fs.writeFileSync(artifact, "审阅对象");
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (file, ...args) => {
    assert.notEqual(file, artifact, "reading review files must not block the HTTP event loop");
    return open(file, ...args);
  });
  installReviewProbe(app, dir);
  const perspectives = ["全文<甲>", "全文乙", "全文打回"];
  const broadcast = t.mock.method(app.orchestrator, "broadcast");
  const sse = await fetch(base + "/api/events", { headers: { Authorization: "Bearer t10-local" }, signal: AbortSignal.timeout(10000) });
  const reader = sse.body.getReader();
  let packets = "";
  const decoder = new TextDecoder();
  const { status, data } = await post("/api/internal/review", {
    requirement: "逐项回读", targetFiles: "artifact.txt", cwd: dir, perspectives,
  });
  try {
    assert.equal(status, 200);
    assert.equal(data.verdict, "REJECT");
    while (!/event: task_updated\ndata: [^\n]*"status":"failed"[^\n]*\n\n/.test(packets)) {
      const { done, value } = await reader.read();
      if (done) break;
      packets += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  const frames = packets.split("\n\n").filter((block) => block.startsWith("event: task_updated\n"))
    .map((block) => JSON.parse(block.split("\ndata: ")[1]));
  assert.deepEqual(frames.map((f) => f.status), ["running", "failed"]);
  const list = (await get("/api/tasks")).data.tasks[0];
  const state = (await get("/api/state")).data.tasks[0];
  const emitted = broadcast.mock.calls.filter((call) => call.arguments[0] === "task_updated").map((call) => call.arguments[1]);
  const event = once(app.orchestrator, "sse");
  app.orchestrator.broadcast("task_updated", { ...list, assigned_to: "lead", artifacts: data, artifacts_json: "raw" });
  const [ordinary] = await event;
  for (const preview of [...emitted, ...frames, list, state, ordinary.data]) {
    assert.equal(preview.id, data.taskId);
    assert.ok(!("artifacts" in preview) && !("artifacts_json" in preview));
    assert.ok(!JSON.stringify(preview).includes("delivery.txt:1 核验意见"));
  }
  const { task } = (await get("/api/tasks/" + data.taskId)).data;
  const reviews = JSON.parse(task.artifacts_json).reviews;
  assert.deepEqual(reviews, data.reviews);
  assert.deepEqual(getTaskReviews({ artifacts: { reviews } }), reviews);
  assert.deepEqual(getTaskReviews({ artifacts_json: "invalid" }), []);
  const { stdout } = await cli("lead", "task", task.id);
  assert.match(stdout, /Result:\nVERDICT: REJECT/);
  for (const r of reviews) assert.ok(stdout.includes(`[${r.verdict}] ${r.perspective}\n${r.text}`));

  const legacy = app.db.createTask({ id: "legacy-review", title: "历史任务", description: "", createdBy: "ceo", assignedTo: "lead" });
  app.db.db.prepare("UPDATE tasks SET artifacts_json = ? WHERE id = ?").run("{", legacy.id);
  const { task: legacyTask } = (await get("/api/tasks/" + legacy.id)).data;
  assert.equal(legacyTask.title, "历史任务");
  assert.deepEqual(getTaskReviews(legacyTask), []);
  assert.match((await cli("lead", "task", legacy.id)).stdout, /Title: 历史任务/);
  t.diagnostic(`Review artifacts=${Buffer.byteLength(task.artifacts_json)}B, final SSE data=${Buffer.byteLength(JSON.stringify(frames.at(-1)))}B, full opinions in API/CLI=3/3`);
});

test("T10-13. Disposing the orchestrator records cancelled reviews before SQLite closes", async (t) => {
  const { app, dir } = await fixture(t);
  fs.writeFileSync(path.join(dir, "input.txt"), "验收");
  const orch = app.orchestrator;
  const started = once(orch, "sse");
  const pending = orch.runUnbiasedReview({ requirement: "__SIMULATE_SLOW_MS:5000__", runtime: "mock",
    cwd: dir, targetFiles: "input.txt", perspectives: ["甲", "乙"], timeoutSec: 0 });
  const [running] = await started;
  assert.equal(running.data.status, "running");
  const drained = orch.waitForDrain();
  orch.dispose();
  const stored = app.db.getTask(running.data.id);
  assert.equal(stored.status, "failed");
  assert.equal(stored.result_summary, "VERDICT: REJECT (Aborted)");
  app.db.close();
  assert.deepEqual((await pending).reviews, JSON.parse(stored.artifacts_json).reviews);
  assert.equal(orch.activeReviewControllers.size, 0);
  assert.equal((await drained).activeCount, 0);
});

test("T10-14. Drain waits for physical Codex and Pi process closure after cancellation or an RPC error", async (t) => {
  const { app, dir, post } = await fixture(t);
  const orch = app.orchestrator;
  const driver = path.join(dir, "delayed-close.mjs");
  fs.writeFileSync(driver, String.raw`
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const kind = process.argv.includes("rpc") ? "pi" : "codex";
const file = (name) => path.join(import.meta.dirname, name);
process.on("SIGTERM", () => fs.writeFileSync(file(kind + "-stopping"), ""));
fs.writeFileSync(file(kind + "-pid"), String(process.pid));
const deadline = Date.now() + 5000;
if (kind === "pi") {
  while (!fs.existsSync(file("fail-pi")) && Date.now() < deadline) await delay(5);
  console.log(JSON.stringify({ type: "response", command: "prompt", success: false, error: "fixture RPC failure" }));
}
// Pi deliberately ignores graceful termination; the adapter must still finish the drain.
while (!fs.existsSync(file(kind === "pi" ? "release-pi" : "exit")) && Date.now() < deadline) await delay(5);
if (kind === "pi") fs.writeFileSync(file("pi-exited-naturally"), "");
process.exitCode = 17;
`);
  const bin = probeExecutable(driver);
  app.configStore.saveConfig({ runtimeDefaults: { piBin: bin, codexBin: bin } });
  const file = (name) => path.join(dir, name);
  fs.writeFileSync(file("input.txt"), "审阅材料");
  const start = (runtime) => post("/api/internal/review", {
    runtime, cwd: dir, targetFiles: "input.txt", requirement: runtime, timeoutSec: 0,
  }, "lead");
  const codex = start("codex");
  const pi = start("pi");
  try {
    await waitUntil(() => ["pi", "codex"].every((k) => fs.existsSync(file(k + "-pid"))), "workers did not start");
    const pids = ["codex", "pi"].map((k) => Number(fs.readFileSync(file(k + "-pid"), "utf8")));
    const task = app.db.listTasks().find((row) => row.description === "codex");
    assert.equal(orch.beginDrain().activeCount, 2);
    let drained = false;
    const drain = orch.waitForDrain().then((state) => { drained = true; return state; });
    assert.equal((await post("/api/roles/ephemeral-reviewer/abort", { taskId: task.id }, "lead")).data.abortedCount, 1);
    fs.writeFileSync(file("fail-pi"), "");
    if (process.platform !== "win32") {
      await waitUntil(() => ["pi", "codex"].every((k) => fs.existsSync(file(k + "-stopping"))), "workers did not receive SIGTERM");
      const repeat = await post("/api/roles/ephemeral-reviewer/abort", { taskId: task.id }, "lead");
      assert.equal(repeat.status, 200);
      assert.equal(repeat.data.abortedCount, 0);
      assert.equal(orch.getActiveWork().count, 2);
      assert.equal(drained, false);
      for (const pid of pids) process.kill(pid, 0);
    }
    fs.writeFileSync(file("exit"), "");
    const [aborted, failed] = await Promise.all([codex, pi]);
    assert.match(aborted.data.reviews[0].text, /已中止/);
    assert.match(failed.data.reviews[0].text, /fixture RPC failure/);
    for (const { data } of [aborted, failed]) {
      assert.equal(data.verdict, "REJECT");
      assert.equal(app.db.getTask(data.taskId).status, "failed");
    }
    assert.equal((await drain).activeCount, 0);
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(fs.existsSync(file("pi-exited-naturally")), false);
    t.diagnostic("Codex cancellation + Pi RPC failure: both REJECT; active at drain=0, live worker PIDs=0/2");
  } finally {
    fs.writeFileSync(file("exit"), "");
    fs.writeFileSync(file("release-pi"), "");
    await Promise.all([codex, pi]);
  }
});

test("T10-15. A registered role named ephemeral-reviewer retains its ordinary abort and ownership rules", async (t) => {
  const { app, dir, post } = await fixture(t);
  const id = "ephemeral-reviewer";
  const orch = app.orchestrator;
  app.registry.saveRole({ id, tier: 3, reportsTo: "lead", runtime: "mock", defaultDir: dir });
  app.registry.saveRole({ id: "peer", tier: 2, reportsTo: "ceo", runtime: "mock", defaultDir: dir });
  const calls = installReviewProbe(app, dir);
  fs.writeFileSync(path.join(dir, "input.txt"), "材料");
  const start = (view) => post("/api/internal/review", { requirement: view, perspectives: [view], cwd: dir, targetFiles: "input.txt" }, "peer");
  const ordinary = orch.executeRoleRun({ roleId: id, prompt: "__SIMULATE_SLOW_MS:4000__", cwd: dir }).catch((err) => err);
  const a = start("等待一");
  const b = start("等待二");
  try {
    await waitUntil(() => orch.getEmployeeState(id)?.activeRunId && fs.existsSync(path.join(dir, "calls")) && calls().length === 2, "ordinary role and reviews did not start");
    const endpoint = `/api/roles/${id}/abort`;
    const task = app.db.listTasks().find((row) => row.description === "等待一");
    assert.equal((await post(endpoint, {}, "peer")).status, 403);
    assert.equal((await post(endpoint, { taskId: task.id }, "peer")).data.abortedCount, 1);
    assert.equal((await a).data.verdict, "REJECT");
    assert.equal(orch.activeAbortControllers.get(orch.getEmployeeState(id).activeRunId).controller.signal.aborted, false);
    assert.equal((await post(endpoint, {}, "lead")).data.aborted, true);
    assert.equal((await ordinary).code, "ABORTED");
    fs.writeFileSync(path.join(dir, "等待二"), "");
    assert.equal((await b).data.verdict, "PASS");
    assert.equal(orch.getActiveWork().count, 0);
  } finally {
    fs.writeFileSync(path.join(dir, "等待一"), "");
    fs.writeFileSync(path.join(dir, "等待二"), "");
    await Promise.all([ordinary, a, b]);
  }
});

test("T10-16. The three CLI commands deliver literal reference names from the caller and preserve the worker directory", async (t) => {
  const { app, dir, cli } = await fixture(t);
  const employeeDir = path.join(dir, "worker-dir");
  fs.mkdirSync(employeeDir);
  const roleFile = path.join(app.paths.rolesDir, "worker", "role.json");
  fs.writeFileSync(roleFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(roleFile, "utf8")), defaultDir: employeeDir }));
  app.registry.loadAll();
  const names = ["brief#v2.md", "review%20notes.md", "100%.md"];
  if (process.platform !== "win32") names.push("draft?rev.md", " literal.md ");
  for (const name of names) {
    fs.writeFileSync(path.join(dir, name), `原件[${name}]`);
    fs.writeFileSync(path.join(app.paths.companyDir, name), "错误的搜索目录");
  }
  for (const decoy of ["brief", "review notes.md", "draft", "literal.md"]) {
    fs.writeFileSync(path.join(dir, decoy), "错误的近似文件");
  }
  fs.writeFileSync(path.join(employeeDir, names[0]), "单项指定目录的原件");
  assert.match(loadRefFileAnchors(names[0], { paths: app.paths }), /错误的搜索目录/);
  const calls = installReviewProbe(app, dir);
  const spy = t.mock.method(app.orchestrator, "executeRoleRun");
  const assertOriginals = (text) => {
    for (const name of names) assert.ok(text.includes(`### ${path.join(dir, name)}\n原件[${name}]`), name);
    assert.doesNotMatch(text, /错误的搜索目录|错误的近似文件/);
  };
  for (const absolute of [false, true]) {
    const flags = names.flatMap((name) => ["--ref-file", absolute ? path.join(dir, name) : name]);
    const { stdout } = await cli("lead", "delegate", "worker", "核对原件", "--sync", ...flags);
    assert.ok(stdout.includes(`[cwd=${employeeDir}]`));
    const batch = [{ to: "worker", task: "批次默认" }, { to: "worker", task: "单项原件", refFiles: names },
      { to: "worker", task: "指定目录", cwd: employeeDir, refFiles: [names[0]] }];
    await cli("lead", "batch", "--json", JSON.stringify(batch), ...flags);
    await app.orchestrator.waitForDrain();
    const jobs = spy.mock.calls.map((call) => call.arguments[0]).filter((o) => o.triggerType === "delegation").slice(-4);
    assert.equal(jobs.length, 4);
    jobs.slice(0, 3).forEach((o) => assertOriginals(o.prompt));
    assert.match(jobs[3].prompt, /单项指定目录的原件/);
    await cli("lead", "review", "核对原件与交付", ...flags, "--target-file", names[0]);
    const [refs, targets] = calls().at(-1).prompt.split("## 待审交付文件");
    assertOriginals(refs);
    assert.ok(targets.includes(`### ${path.join(dir, names[0])}\n原件[${names[0]}]`));
  }
  t.diagnostic(`Literal references: ${names.length} names × relative/absolute × delegate/batch/review; default worker cwd preserved`);
});

test("T10-17. Review validates the real working directory before starting Git, writing SQLite or running a reviewer", async (t) => {
  const { app, dir, post, cli } = await fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "review-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const project = path.join(dir, "project");
  const allowed = path.join(project, "scope");
  const sensitive = path.join(dir, ".ssh");
  fs.mkdirSync(allowed, { recursive: true });
  fs.mkdirSync(sensitive);
  fs.symlinkSync(outside, path.join(dir, "external"), "junction");
  fs.symlinkSync(sensitive, path.join(dir, "sensitive"), "junction");
  fs.symlinkSync(allowed, path.join(dir, "project-link"), "junction");
  fs.writeFileSync(path.join(dir, "ordinary.txt"), "文件");
  const git = (...args) => execFileSync("git", args, { cwd: project, stdio: "pipe" });
  git("init", "-q");
  fs.mkdirSync(path.join(allowed, ".SSH"));
  for (const f of ["scope/delivery.md", "scope/.env.test", "scope/.SSH/key", "sibling.md"]) fs.writeFileSync(path.join(project, f), "初稿\n");
  git("add", ".");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  fs.writeFileSync(path.join(allowed, "delivery.md"), "SCOPE_CHANGE\n");
  for (const f of [".env.test", ".SSH/key"]) fs.writeFileSync(path.join(allowed, f), "PRIVATE_CHANGE\n");
  fs.writeFileSync(path.join(project, "sibling.md"), "SIBLING_CHANGE\n");
  const calls = installReviewProbe(app, dir);
  const trace = path.join(dir, "git.trace");
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => { if (previous === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = previous; });
  const endpoint = "/api/internal/review";
  for (const [cwd, status] of [[outside, 403], [sensitive, 403], [path.join(dir, "external"), 403], [path.join(dir, "sensitive"), 403],
    [allowed + "/../project", 403], [path.join(dir, "missing"), 400], [path.join(dir, "ordinary.txt"), 400], ["", 400], ["bad\0dir", 400]]) {
    const reply = await post(endpoint, { cwd, requirement: "审阅工作区" }, "lead");
    assert.equal(reply.status, status, cwd);
  }
  await assert.rejects(cli("lead", "review", "审阅工作区", "--dir", "project/../project"), /禁止使用 \.\./);
  assert.equal(fs.existsSync(trace), false);
  assert.equal(fs.existsSync(path.join(dir, "calls")), false);
  assert.equal(app.db.listTasks().length, 0);
  assert.equal(app.orchestrator.getActiveWork().count, 0);
  const oldGitDir = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(outside, "other-checkout");
  try {
    await cli("lead", "review", "检查授权目录", "--dir", "project-link");
    await cli("lead", "review", "核对区间", "--dir", "project-link", "--diff", "HEAD");
  } finally {
    if (oldGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = oldGitDir;
  }
  assert.equal(calls()[0].cwd, fs.realpathSync(allowed));
  for (const { prompt } of calls()) {
    assert.match(prompt, /SCOPE_CHANGE/);
    assert.doesNotMatch(prompt, /SIBLING_CHANGE|sibling\.md|PRIVATE_CHANGE|\.SSH\/key|\.env\.test/);
  }
  const commands = fs.readFileSync(trace, "utf8").trim().split("\n").map((s) => JSON.parse(s)).filter((e) => e.event === "start");
  assert.deepEqual(commands.map((e) => e.argv[1]), ["status", "diff", "diff"]);
  t.diagnostic("Rejected directories created no Git process, worker or task. Implicit and explicit Git diff included the scoped file only.");
});

test("T10-18. Core, CLI and browser imports stay in bounds; both static module URLs serve identical bytes", async (t) => {
  const { base } = await fixture(t);
  const root = path.dirname(import.meta.dirname);
  const files = (dir, ext) => fs.readdirSync(path.join(root, dir), { recursive: true })
    .filter((f) => f.endsWith(ext)).map((f) => path.join(root, dir, f));
  const browser = new Set(files("ui/js", ".js"));
  for (const file of [...files("src/core", ".mjs"), cliFile, ...browser]) {
    const source = fs.readFileSync(file, "utf8");
    for (const [, spec] of source.matchAll(/(?:^|[;\n})\s*])\s*from\s*["']([^"']+)["']|\bimport\s*(?:\(\s*)?["']([^"']+)["']/g).map(m => [m[0], m[1] ?? m[2]])) {
      if (!spec.startsWith(".")) { assert.ok(!browser.has(file), `${file} imports ${spec}`); continue; }
      const target = path.relative(root, path.resolve(path.dirname(file), spec)).split(path.sep).join("/");
      if (browser.has(file)) {
        assert.ok((target.startsWith("ui/") || ["src/shared/markdown-links.mjs", "src/shared/model-id.mjs", "src/shared/usage-model.mjs"].includes(target)) && fs.existsSync(path.join(root, target)), `${file} imports ${target}`);
      } else assert.ok(!target.startsWith("ui/") && (file === cliFile || !target.startsWith("src/api/")), `${file} imports ${target}`);
    }
  }
  const modelModule = await fetch(base + "/src/shared/model-id.mjs");
  assert.deepEqual(Buffer.from(await modelModule.arrayBuffer()), fs.readFileSync(path.join(root, "src/shared/model-id.mjs")));
  const markdown = await fetch(base + "/js/markdown.js");
  const spec = [...(await markdown.text()).matchAll(/from "([^"]+)"/g)].find(m => m[1].endsWith("/markdown-links.mjs"))[1];
  assert.equal(new URL(spec, markdown.url).pathname, "/src/shared/markdown-links.mjs");
  const shared = base + "/src/shared/markdown-links.mjs";
  const bytes = fs.readFileSync(path.join(root, "src/shared/markdown-links.mjs"));
  const response = await fetch(shared);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /application\/javascript/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  const module = await import("data:text/javascript;base64," + bytes.toString("base64"));
  assert.equal([...module.markdownLinks("![图](图(1).png)", true)][0].target, "图(1).png");
  assert.equal((await fetch(shared, { method: "POST" })).status, 404);
  for (const denied of ["/js/markdown-links.js", "/js/task-reviews.js", "/src/shared/task-reviews.mjs", "/src/core/review.mjs", "/src/domain/task-view.mjs", "/src/shared/markdown-links.mjs.bak"]) {
    assert.equal((await fetch(base + denied)).status, 404);
  }
});

test("T10-19. Process errors terminate all four reviewers before drain returns, including Pi RPC errors", async (t) => {
  const { app, dir, post } = await fixture(t);
  const driver = path.join(dir, "held.mjs");
  fs.writeFileSync(driver, String.raw`
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const file = (name) => path.join(import.meta.dirname, name);
process.on("SIGTERM", () => fs.writeFileSync(file("term-" + process.pid), ""));
fs.writeFileSync(file("pid-" + process.pid), "");
if (process.argv.includes("rpc")) {
  while (!fs.existsSync(file("fail")) && !fs.existsSync(file("exit"))) await delay(5);
  console.log(JSON.stringify({ type: "rpc_error", error: { message: "fixture RPC error" } }));
}
const deadline = Date.now() + 6000;
while (!fs.existsSync(file("exit")) && Date.now() < deadline) await delay(5);
`);
  const bin = probeExecutable(driver);
  app.configStore.saveConfig({ runtimeDefaults: { codexBin: bin, piBin: bin, antigravityBin: bin, geminiBin: bin } });
  const children = [];
  const start = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, "spawn", function (opts) {
    const result = start.call(this, opts);
    if (opts.args.includes(bin)) children.push(this);
    return result;
  });
  fs.writeFileSync(path.join(dir, "input.md"), "依据");
  const runtimes = ["codex", "pi", "antigravity-cli", "gemini-cli"];
  const reviews = runtimes.map((runtime) => post("/api/internal/review", {
    runtime, model: "gpt-6.2-sol", requirement: runtime, cwd: dir, targetFiles: "input.md",
  }));
  const markers = (prefix) => fs.readdirSync(dir).filter((f) => f.startsWith(prefix));
  try {
    await waitUntil(() => markers("pid-").length === 4, "four real reviewer children did not start");
    const pids = markers("pid-").map((f) => Number(f.slice(4)));
    assert.equal(children.length, 4);
    for (const { spawnargs } of children) {
      const flag = spawnargs.includes("--model") ? "--model" : "-m";
      assert.equal(spawnargs[spawnargs.indexOf(flag) + 1], "gpt-6.3-astra");
    }
    assert.equal(app.orchestrator.beginDrain().activeCount, 4);
    const drain = app.orchestrator.waitForDrain();
    fs.writeFileSync(path.join(dir, "fail"), "");
    for (const child of children) {
      if (!child.spawnargs.includes("rpc")) child.emit("error", new Error("fixture child error"));
    }
    if (process.platform !== "win32") {
      await waitUntil(() => markers("term-").length === 4, "live error paths did not terminate all four children");
      assert.equal(app.orchestrator.getActiveWork().count, 4);
      pids.forEach((pid) => process.kill(pid, 0));
    }
    fs.writeFileSync(path.join(dir, "exit"), "");
    const settled = await Promise.all(reviews);
    for (const [i, { data }] of settled.entries()) {
      assert.equal(data.verdict, "REJECT");
      assert.match(data.reviews[0].text, runtimes[i] === "pi" ? /fixture RPC error/ : /fixture child error/);
    }
    assert.equal((await drain).activeCount, 0);
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    t.diagnostic("4/4 live workers retained during termination; 4 REJECT, 0 surviving PIDs at drain");
  } finally {
    fs.writeFileSync(path.join(dir, "exit"), "");
    await Promise.all(reviews);
  }
});

test("T10-20. A late close wait resolves after exit, and aborting Codex retry backoff starts no other child", { timeout: 10000 }, async (t) => {
  const { dir } = await fixture(t);
  const exited = spawn(process.execPath, ["-e", "process.exitCode = 17"], { stdio: "ignore" });
  await waitForChildClose(exited);
  assert.equal(exited.exitCode, 17);
  await waitForChildClose(exited);
  const signalled = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const closed = waitForChildClose(signalled);
  signalled.kill();
  await closed;
  await waitForChildClose(signalled);
  const driver = path.join(dir, "retry.mjs");
  fs.writeFileSync(driver, String.raw`
import fs from "node:fs";
import path from "node:path";
fs.appendFileSync(path.join(import.meta.dirname, "attempts"), process.pid + "\n");
console.error("workspace routing discovery failed");
process.exitCode = 1;
`);
  const controller = new AbortController();
  await assert.rejects(runWorker({ role: { id: "fixture", runtime: "codex" }, prompt: "审阅", cwd: dir,
    companyConfig: { runtimeDefaults: { codexBin: probeExecutable(driver) } }, retryDelaysMs: [30000], signal: controller.signal, onEvent: (ev) => {
      if (ev.summary?.includes("自动重试")) setImmediate(() => controller.abort("退避期中止"));
    } }), { code: "ABORTED" });
  const attempts = fs.readFileSync(path.join(dir, "attempts"), "utf8").trim().split("\n");
  assert.equal(attempts.length, 1);
  assert.throws(() => process.kill(Number(attempts[0]), 0), { code: "ESRCH" });
});

test("T10-21. Linux drain waits for the last executing descendant for both pipe modes, abort and timeout", {
  skip: process.platform !== "linux", timeout: 15000,
}, async (t) => {
  const { app, dir, post } = await fixture(t);
  const driver = path.join(dir, "launcher.mjs");
  fs.writeFileSync(driver, `
import fs from "node:fs";
import { spawn } from "node:child_process";
fs.writeFileSync("launcher.pid", String(process.pid));
process.once("SIGTERM", () => process.exit(0));
const leaf = spawn(process.execPath, [process.cwd() + "/../leaf.mjs"], { stdio: fs.readFileSync("material", "utf8") });
leaf.once("close", (code) => process.exit(code ?? 1));
`);
  fs.writeFileSync(path.join(dir, "leaf.mjs"), `
import fs from "node:fs";
fs.writeFileSync("leaf.pid", String(process.pid));
process.on("SIGTERM", () => fs.writeFileSync("term", ""));
setInterval(() => fs.writeFileSync("heartbeat", String(Date.now())), 20);
setTimeout(() => process.exit(99), 9000);
`);
  app.configStore.saveConfig({ runtimeDefaults: { codexBin: probeExecutable(driver) } });
  const cases = [];
  const stateOf = (pid) => {
    try { const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); return stat[stat.lastIndexOf(")") + 2]; }
    catch (err) { if (err.code === "ENOENT") return null; throw err; }
  };
  for (const trigger of ["abort", "timeout"]) for (const pipes of ["ignore", "inherit"]) {
    const name = trigger + "-" + pipes;
    const cwd = path.join(dir, name);
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, "material"), pipes);
    const pending = post("/api/internal/review", { cwd, requirement: name, targetFiles: ["material"], timeoutSec: trigger === "timeout" ? 1 : 0 }, "lead");
    cases.push({ name, trigger, cwd, pending });
  }
  const orch = app.orchestrator;
  try {
    await waitUntil(() => cases.every(({ cwd }) => fs.existsSync(path.join(cwd, "heartbeat"))), "descendants did not start");
    assert.equal(orch.beginDrain().activeCount, 4);
    const drained = orch.waitForDrain();
    for (const c of cases) {
      c.pids = ["launcher.pid", "leaf.pid"].map((f) => Number(fs.readFileSync(path.join(c.cwd, f), "utf8")));
      const task = app.db.listTasks().find((row) => row.description === c.name);
      if (c.trigger === "abort") assert.equal((await post("/api/roles/ephemeral-reviewer/abort", { taskId: task.id }, "lead")).data.abortedCount, 1);
    }
    await waitUntil(() => cases.every(({ cwd }) => fs.existsSync(path.join(cwd, "term"))), "some descendants missed SIGTERM");
    assert.equal(orch.getActiveWork().count, 4, "launchers exit immediately but their calculations are still running");
    for (const { pids } of cases) assert.ok(![null, "Z", "X"].includes(stateOf(pids[1])));
    assert.equal((await drained).activeCount, 0);
    for (const { pending, pids, trigger } of cases) {
      for (const pid of pids) assert.ok([null, "Z", "X"].includes(stateOf(pid)), `PID ${pid} executing after drain`);
      const { status, data } = await pending;
      assert.equal(status, 200);
      assert.equal(data.verdict, "REJECT");
      assert.equal(app.db.getTask(data.taskId).status, "failed");
      assert.match(data.reviews[0].text, trigger === "abort" ? /已中止/ : /超时/);
    }
    const heartbeats = () => cases.map(({ cwd }) => fs.readFileSync(path.join(cwd, "heartbeat"), "utf8"));
    const atDrain = heartbeats();
    await delay(100);
    assert.deepEqual(heartbeats(), atDrain);
    t.diagnostic("4 process groups: abort/timeout × inherited/closed pipes, 0/8 executing PIDs at drain, all 4 heartbeat files stopped");
  } finally {
    orch.abortRoleRun("ephemeral-reviewer");
    await Promise.all(cases.map((c) => c.pending));
  }
});

test("T10-22. Explicit relative delegation directories bind the worker and its references to the caller", async (t) => {
  const { app, dir, cli, post } = await fixture(t);
  const daemon = path.join(dir, "daemon");
  const project = path.join(dir, "project");
  for (const [root, label] of [[dir, "CLIENT_BRIEF"], [daemon, "DAEMON_BRIEF"]]) {
    fs.mkdirSync(path.join(root, "project"), { recursive: true });
    fs.writeFileSync(path.join(root, "project", "brief.md"), label);
  }
  const driver = path.join(dir, "read-brief.mjs");
  const log = path.join(dir, "observed");
  fs.writeFileSync(driver, String.raw`
import fs from "node:fs";
import path from "node:path";
const prompt = fs.readFileSync(0, "utf8");
const labels = ["CLIENT_BRIEF", "DAEMON_BRIEF"].filter((label) => prompt.includes(label));
const row = { cwd: process.cwd(), labels, brief: fs.readFileSync("brief.md", "utf8") };
fs.appendFileSync(path.join(import.meta.dirname, "observed"), JSON.stringify(row) + "\n");
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "读取完成" } }));
`);
  app.configStore.saveConfig({ runtimeDefaults: { codexBin: probeExecutable(driver) } });
  app.registry.saveRole({ id: "worker", reportsTo: "lead", tier: 3, runtime: "codex" });
  const singleWire = t.mock.method(app.orchestrator, "delegateTask");
  const batchWire = t.mock.method(app.orchestrator, "delegateBatch");
  const item = { to: "worker", task: "读取原件" };
  const ref = ["--ref-file", "brief.md"];
  const single = ["delegate", "worker", "读取原件", "--sync", "--dir", "project", ...ref];
  const batch = ["batch", "--json", JSON.stringify([item]), "--dir", "project", ...ref];
  const child = ["batch", "--json", JSON.stringify([{ ...item, dir: "project", refFiles: ["brief.md"] }])];
  const saved = process.cwd();
  process.chdir(daemon);
  try {
    for (const args of [single, batch, child]) await cli("lead", ...args);
    await cli("lead", "batch", "--json", JSON.stringify({ dir: "project", tasks: [item, { ...item, cwd: "project" }] }), ...ref);
    const body = (call) => call.arguments[0];
    assert.equal(body(singleWire.mock.calls[0]).cwd, project);
    const [top, override, fromJson] = batchWire.mock.calls.map(body);
    assert.deepEqual([top.cwd, override.cwd, override.tasks[0].cwd, fromJson.cwd, fromJson.tasks[1].cwd],
      [project, null, project, project, project]);
    for (const sent of [body(singleWire.mock.calls[0]), top, override, fromJson]) assert.equal(sent.callerCwd, dir);

    const direct = { fromRole: "lead", callerCwd: dir, cwd: "project", refFiles: ["brief.md"] };
    assert.equal((await post("/api/internal/delegate", { ...direct, toRole: "worker", description: item.task, async: true }, "lead")).status, 200);
    assert.equal((await post("/api/internal/delegate-batch", { ...direct, tasks: [item, { ...item, dir: "project" }] }, "lead")).status, 200);
    await app.orchestrator.waitForDrain();
    const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(calls.length, 8);
    for (const row of calls) assert.deepEqual(row, { cwd: fs.realpathSync(project), labels: ["CLIENT_BRIEF"], brief: "CLIENT_BRIEF" });

    fs.unlinkSync(path.join(project, "brief.md"));
    const counts = () => [app.db.listTasks().length, app.db.listBarriers().length, fs.statSync(log).size];
    const before = counts();
    for (const args of [single, batch, child]) {
      await assert.rejects(cli("lead", ...args), (err) => err.code === 1 && err.stderr.includes("brief.md"));
    }
    assert.deepEqual(counts(), before);
    t.diagnostic("8 CLI/API workers read the caller's brief in the caller's project; 3 missing-client cases exited 1 with zero new tasks, barriers or worker reads");
  } finally {
    process.chdir(saved);
  }
});

for (const [id, middleStatus] of [[23, "done"], [24, "failed"]]) {
  test(`T10-${id}. Three live Antigravity turns drain after process exit with the middle turn ${middleStatus}`, async (t) => {
    const { app, dir, post } = await fixture(t);
    const file = (name) => path.join(dir, name);
    const driver = file("three-turns.mjs");
    fs.writeFileSync(file("middle-status"), middleStatus);
    fs.writeFileSync(driver, String.raw`
import fs from "node:fs";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
const wait = async (name) => {
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(name)) {
    if (Date.now() >= deadline) throw Error("fixture timed out waiting for " + name);
    await delay(5);
  }
};
const result = (status, response) => console.log(JSON.stringify({ event: "result", result: {
  status, conversation_id: "three-turns", response, error: status === "ERROR" ? response : undefined,
} }));
const lines = readline.createInterface({ input: process.stdin });
lines.on("close", () => fs.writeFileSync("stdin-ended", ""));
let turns = 0;
lines.on("line", async (line) => {
  if (JSON.parse(line).event !== "user") return;
  if (++turns === 1) fs.writeFileSync("pid", String(process.pid));
  if (turns !== 3) return;
  result("SUCCESS", "第一轮完成");
  const failed = fs.readFileSync("middle-status", "utf8") === "failed";
  fs.writeFileSync("middle-at", String(Date.now()));
  result(failed ? "ERROR" : "SUCCESS", failed ? "中间轮出错" : "第二轮完成");
  await wait("allow-step");
  console.log(JSON.stringify({ step_update: { state: "RUNNING", step_index: 3, tool_name: "third-turn-tool" } }));
  await wait("allow-result");
  result("SUCCESS", "第三轮完成");
  await wait("allow-exit");
});
`);
    app.configStore.saveConfig({ defaultCwd: dir, runtimeDefaults: { antigravityBin: probeExecutable(driver) } });
    app.registry.saveRole({ id: "lead", tier: 2, reportsTo: "ceo", runtime: "antigravity-cli", circuitBreaker: { runTimeoutSec: 0 } });
    const orch = app.orchestrator;
    const events = [];
    orch.on("sse", (event) => events.push(event));
    const ask = async (message) => {
      const reply = await post("/api/internal/ask", { fromRole: "worker", toRole: "lead", message, async: true }, "worker");
      assert.equal(reply.status, 200, reply.data.error);
      return reply.data.taskId;
    };
    const status = (taskId) => app.db.getTask(taskId).status;
    try {
      const first = await ask("第一轮");
      await waitUntil(() => fs.existsSync(file("pid")), "primary worker did not start");
      const pid = Number(fs.readFileSync(file("pid"), "utf8"));
      const live = orch.activeLiveChannels.get("lead");
      const middle = await ask("第二轮");
      const last = await ask("第三轮");
      orch.beginDrain();
      let drained = null;
      orch.waitForDrain().then((snapshot) => { drained = snapshot; });
      await waitUntil(() => status(first) === "done" && status(middle) === middleStatus, "middle turn stayed running while the third awaited input");
      const middleMs = Date.now() - Number(fs.readFileSync(file("middle-at"), "utf8"));
      assert.equal(status(last), "running");
      if (middleStatus === "failed") assert.match(app.db.getTask(middle).result_summary, /中间轮出错/);
      fs.writeFileSync(file("allow-step"), "");
      const lateStep = () => events.find((ev) => ev.type === "run_event" && ev.data.summary?.includes("third-turn-tool"));
      await waitUntil(lateStep, "third-turn tool event missing from SSE");
      assert.ok(app.db.listRoleEvents("lead").some((ev) => ev.run_id === live.runId && ev.summary.includes("third-turn-tool")));
      assert.equal(lateStep().data.taskId, null);
      const busy = orch.getEmployeeState("lead");
      assert.equal(busy.status, "working");
      assert.equal(busy.activeRunId, live.runId);
      assert.equal(busy.activeTaskId, null);
      assert.match(busy.currentActivity, /third-turn-tool/);
      process.kill(pid, 0);

      fs.writeFileSync(file("allow-result"), "");
      await waitUntil(() => fs.existsSync(file("stdin-ended")), "last result did not close the live channel");
      assert.ok(live.closed instanceof Promise);
      const pending = Symbol();
      assert.equal(await Promise.race([live.closed, Promise.resolve(pending)]), pending);
      assert.ok(orch.getActiveWork().count > 0);
      assert.equal(drained, null);
      process.kill(pid, 0);
      fs.writeFileSync(file("allow-exit"), "");
      await live.closed;
      await waitUntil(() => orch.activeExecutions.size === 0, "executions did not settle after exit");
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.deepEqual([first, middle, last].map(status), ["done", middleStatus, "done"]);
      const idle = orch.getEmployeeState("lead");
      assert.deepEqual([idle.status, idle.activeRunId, idle.activeTaskId, idle.stuckSuspected, idle.stuckReason], ["idle", null, null, false, ""]);
      assert.equal(orch.getActiveWork().count, 0);
      assert.equal(drained?.activeCount, 0);
      assert.equal((await Promise.race([orch.waitForDrain(), Promise.resolve(pending)])).activeCount, 0);
      t.diagnostic(`Middle=${middleStatus} at ${middleMs}ms while third=running; final result preceded worker exit, then role=idle and drain=0`);
    } finally {
      for (const name of ["allow-step", "allow-result", "allow-exit"]) fs.writeFileSync(file(name), "");
      orch.abortRoleRun("lead");
      await waitUntil(() => orch.activeExecutions.size === 0, "fixture cleanup");
    }
  });
}

test("Urgent triage processes internal notices silently but still publishes real P0 alerts", async t => {
  const { app } = await fixture(t);
  const orch = app.orchestrator;
  const events = [];
  orch.on("sse", event => events.push(event));
  let text;
  t.mock.method(orch, "executeRoleRun", async ({ prompt }) => {
    assert.match(prompt, /回复以 \[SILENT\] 开头.*静默核销收件箱.*3–5 行精炼简报/);
    return { text };
  });
  const triage = async (id, reply) => {
    events.length = 0;
    text = reply;
    const item = app.db.addCeoInboxItem({ fromRole: "lead", taskId: `source-${id}`, priority: "urgent", title: id, summary: "待核实" });
    const msg = await orch.triageCeoUrgentItem(item);
    assert.equal(app.db.getCeoInboxItem(item.id).status, "processed");
    assert.equal(events.filter(e => e.type === "stats_updated").length, 1);
    return msg;
  };
  const pushes = () => events.filter(e => ["ceo_message", "role_message"].includes(e.type));
  for (const [id, reply] of [["empty", " \n\t "], ["silent", " \n[sIlEnT] 已内部恢复"], ["internal", "已完成自愈，无需打扰老板。"]]) {
    assert.equal(await triage(id, reply), null);
    assert.deepEqual(app.db.listMessages("ceo"), []);
    assert.deepEqual(pushes(), []);
  }
  const msg = await triage("P0", "P0：生产请求连续失败，已启动回滚。");
  assert.equal(msg.kind, "alert");
  assert.match(msg.content, /🚨 .*CEO 紧急简报[\s\S]*P0：生产请求连续失败/);
  assert.deepEqual(app.db.listMessages("ceo").map(m => m.id), [msg.id]);
  assert.deepEqual(pushes().map(e => [e.type, (e.data.message ?? e.data).id]),
    [["ceo_message", msg.id], ["role_message", msg.id]]);
});

test("T10-25. co report propagates taskId across callbacks, CEO chat/ops, and live soft-injected turns", async (t) => {
  const { app, base, dir } = await fixture(t);
  const orch = app.orchestrator;
  const sseMessages = [];
  orch.on("sse", (ev) => {
    if (ev.type === "ceo_message") sseMessages.push(ev.data);
  });

  const reportViaCli = (content, taskId, title = "") => {
    const args = [cliFile, "report", content];
    if (title) args.push("--title", title);
    return run(process.execPath, args, {
      cwd: dir,
      env: {
        ...process.env,
        AGENT_COMPANY_URL: base,
        AGENT_COMPANY_AUTH_TOKEN: "t10-local",
        AGENT_COMPANY_CALLER_ROLE: "ceo",
        AGENT_COMPANY_TASK_ID: taskId,
      },
    });
  };

  const origExec = orch.executeRoleRun.bind(orch);
  const review = t.mock.method(orch, "executeRoleRun", async opts => {
    const result = await origExec(opts);
    if (opts.triggerType === "async_delegate_callback") {
      assert.match(opts.prompt, /请核实并收口；中途进展才用 co report --progress/);
      assert.doesNotMatch(opts.prompt, /内部审阅回调|需要上报的事项请同步直属上级|co decide/);
      await reportViaCli("正式验收结论已通过", opts.taskId, "阶段结论");
    }
    return result;
  });
  const source = await orch.delegateTask({ fromRole: "ceo", toRole: "lead", description: "验收", async: true, wakeCaller: true });
  await orch.waitForDrain();
  review.mock.restore();
  const reports = app.db.listMessages("ceo");
  assert.equal(reports.length, 1);
  assert.match(reports[0].content, /阶段结论[\s\S]*正式验收结论已通过/);
  assert.equal(app.db.getTask(reports[0].task_id).parent_id, source.taskId);
  assert.equal(app.db.listCeoInbox().find(item => item.task_id === source.taskId), undefined);
  assert.deepEqual(sseMessages.map(m => m.id), [reports[0].id]);

  // 2) 主对话 / 紧急研判 / 日报：轮内调用 co report 时，只发一条，保留原有返回值与收件箱核销
  orch.executeRoleRun = async (opts) => {
    if (opts.triggerType === "owner_chat") {
      assert.match(opts.prompt, /^老板消息\/指令：/);
      assert.doesNotMatch(opts.prompt, /董事长|co decide/);
    }
    if (opts.triggerType === "ceo_urgent_triage") {
      assert.match(opts.prompt, /直接派单闭环.*仅遇不可绕过的红线或硬阻塞/);
      assert.doesNotMatch(opts.prompt, /不确定口径|co decide/);
    }
    if (opts.triggerType === "ceo_daily_briefing") {
      assert.match(opts.prompt, /核心交付、卡点与下一步动作/);
      assert.doesNotMatch(opts.prompt, /待老板确认|待确认事项|待拍板/);
    }
    if (opts.roleId === "ceo" && opts.prompt.includes("触发正式汇报")) {
      await reportViaCli("正式单条答复", opts.taskId);
    }
    return { runId: "run-stub", sessionId: "sess-stub", text: "普通收尾回复", urgentActions: [] };
  };
  try {
    const ownerRes = await orch.sendOwnerMessageToCeo("请触发正式汇报并验收");
    assert.equal(ownerRes.reply.kind, "report");
    assert.equal(ownerRes.reply.content, "正式单条答复");
    assert.equal(app.db.listMessages("ceo").filter((m) => m.task_id === ownerRes.task.id && m.sender === "ceo").length, 1);
    assert.equal(sseMessages.filter((m) => m.task_id === ownerRes.task.id && m.sender === "ceo").length, 1);

    const urgentItem = app.db.addCeoInboxItem({ fromRole: "lead", taskId: "task-u-src", priority: "urgent", title: "紧急项", summary: "需要触发正式汇报" });
    const triageMsg = await orch.triageCeoUrgentItem(urgentItem);
    assert.equal(triageMsg.kind, "report");
    assert.equal(triageMsg.content, "正式单条答复");
    assert.equal(app.db.getCeoInboxItem(urgentItem.id).status, "processed");
    assert.equal(app.db.listMessages("ceo").filter((m) => m.task_id === triageMsg.task_id).length, 1);
    assert.equal(sseMessages.filter((m) => m.task_id === triageMsg.task_id).length, 1);

    const briefItem = app.db.addCeoInboxItem({ fromRole: "lead", taskId: "task-b-src", priority: "routine", title: "日报项", summary: "触发正式汇报摘要" });
    const briefRes = await orch.runCeoDailyBriefing();
    assert.equal(briefRes.skipped, false);
    assert.equal(briefRes.message.kind, "report");
    assert.equal(app.db.getCeoInboxItem(briefItem.id).status, "processed");
    assert.equal(app.db.listMessages("ceo").filter((m) => m.task_id === briefRes.message.task_id).length, 1);
    assert.equal(sseMessages.filter((m) => m.task_id === briefRes.message.task_id).length, 1);

    // 3) 对照组：未调用 co report 时原有自动推送保持不变
    const plainCb = app.db.createTask({ id: "task-cb-plain", title: "常规回调", description: "ok", createdBy: "lead", assignedTo: "ceo", depth: 0 });
    await orch.publishCeoCallbackReport({ content: "未调用工具的自动汇总" }, { taskId: plainCb.id });
    assert.equal(app.db.listMessages("ceo").filter((m) => m.task_id === plainCb.id).length, 1);
    assert.equal(sseMessages.filter((m) => m.task_id === plainCb.id).length, 1);

    const plainOwner = await orch.sendOwnerMessageToCeo("常规对话问答");
    assert.equal(plainOwner.reply.kind, "chat");
    assert.equal(plainOwner.reply.content, "普通收尾回复");
    assert.equal(app.db.listMessages("ceo").filter((m) => m.task_id === plainOwner.task.id && m.sender === "ceo").length, 1);
    assert.equal(sseMessages.filter((m) => m.task_id === plainOwner.task.id && m.sender === "ceo").length, 1);
  } finally {
    orch.executeRoleRun = origExec;
  }

  // 4) 活管道软注入：甲（owner_chat 或 batch）在途时被乙软注入；甲先完成、乙再用过期的 AGENT_COMPANY_TASK_ID 调 co report
  const savedPort = process.env.PORT;
  const savedUrl = process.env.AGENT_COMPANY_URL;
  delete process.env.PORT;
  delete process.env.AGENT_COMPANY_URL;
  try {
  for (const mode of ["owner", "batch"]) {
    const liveFix = await fixture(t);
    const liveEvents = [];
    liveFix.app.orchestrator.on("sse", (ev) => liveEvents.push(ev));
    const driver = path.join(liveFix.dir, "live-ceo-driver.mjs");
    const readyFile = path.join(liveFix.dir, "primary-ready");
    fs.writeFileSync(driver, String.raw`
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { execFileSync } from "node:child_process";
const cli = ${JSON.stringify(cliFile)};
const ready = ${JSON.stringify(readyFile)};
const reply = (response) => console.log(JSON.stringify({ event: "result", result: {
  status: "SUCCESS", conversation_id: "live-ceo-conv", response,
} }));
let turn = 0;
readline.createInterface({ input: process.stdin }).on("line", (raw) => {
  const prompt = JSON.parse(raw).message.content;
  turn++;
  if (turn === 1) {
    fs.writeFileSync(ready, String(process.env.AGENT_COMPANY_TASK_ID || ""));
    return;
  }
  if (turn !== 2 || !prompt.includes("追问乙")) throw new Error("unexpected turn");
  reply("甲的核验已完成。");
  execFileSync(process.execPath, [cli, "report", "乙的交付已完成。"], {
    cwd: process.cwd(), timeout: 8000, stdio: ["ignore", "pipe", "pipe"],
  });
  reply("乙的交付已完成。");
});
`);
    liveFix.app.configStore.saveConfig({
      port: liveFix.app.server.address().port,
      defaultCwd: liveFix.dir,
      runtimeDefaults: { antigravityBin: probeExecutable(driver) },
    });
    liveFix.app.registry.saveRole({ id: "ceo", tier: 1, reportsTo: "owner", runtime: "antigravity-cli", defaultDir: liveFix.dir });
    let barrierRes = null;
    let firstTaskPromise = null;
    if (mode === "owner") {
      firstTaskPromise = liveFix.app.orchestrator.sendOwnerMessageToCeo("处理甲任务");
    } else {
      barrierRes = await liveFix.app.orchestrator.delegateBatch({
        fromRole: "ceo",
        toRole: "lead",
        title: "核验甲批次",
        tasks: [{ toRole: "lead", cwd: liveFix.dir, description: "核验甲的交付结果。" }],
        notifyOwner: true,
      });
    }
    await waitUntil(() => fs.existsSync(readyFile), `primary CEO worker did not start (${mode})`);
    const followupRes = await liveFix.app.orchestrator.sendOwnerMessageToCeo("追问乙的进度");
    if (firstTaskPromise) await firstTaskPromise;
    await liveFix.app.orchestrator.waitForDrain();

    assert.ok(liveEvents.some((ev) => ev.type === "soft_injected" && ev.data.taskId === followupRes.task.id));
    const ceoMsgs = liveFix.app.db.listMessages("ceo").filter((m) => m.sender === "ceo");
    const ceoSse = liveEvents.filter((ev) => ev.type === "ceo_message" && ev.data.sender === "ceo").map((ev) => ev.data);
    assert.equal(ceoMsgs.length, 2);
    assert.deepEqual(ceoSse.map((m) => m.id), ceoMsgs.map((m) => m.id));
    const msgB = ceoMsgs.find((m) => m.task_id === followupRes.task.id);
    const msgA = ceoMsgs.find((m) => m.task_id !== followupRes.task.id);
    assert.ok(msgA && msgB);
    assert.match(msgA.content, /甲的核验已完成/);
    assert.equal(msgB.kind, "report");
    assert.equal(msgB.content, "乙的交付已完成。");
    assert.equal(followupRes.reply.id, msgB.id);
    if (mode === "batch") {
      const b = liveFix.app.db.getBarrier(barrierRes.barrierId);
      assert.equal(b.status, "completed");
      assert.equal(b.owner_message_id, msgA.id);
      assert.equal(b.review_task_id, msgA.task_id);
      assert.deepEqual(liveFix.app.db.listCeoInbox(), []);
    }
  }
  } finally {
    if (savedPort !== undefined) process.env.PORT = savedPort;
    if (savedUrl !== undefined) process.env.AGENT_COMPANY_URL = savedUrl;
  }
});

test("T10-26. minimal isolation: primary timeout or abort requeues signed-in co ask peer tasks cleanly", async (t) => {
  const savedPort = process.env.PORT;
  const savedUrl = process.env.AGENT_COMPANY_URL;
  delete process.env.PORT;
  delete process.env.AGENT_COMPANY_URL;
  try {
    for (const fault of ["timeout", "abort"]) {
      const { app, dir, post } = await fixture(t);
      const orch = app.orchestrator;
      const driver = path.join(dir, `arch033-${fault}.mjs`);
      const startedFile = path.join(dir, "primary-started");
      fs.writeFileSync(driver, String.raw`
import fs from "node:fs";
import readline from "node:readline";
const started = ${JSON.stringify(startedFile)};
let turn = 0;
readline.createInterface({ input: process.stdin }).on("line", (raw) => {
  const prompt = JSON.parse(raw).message.content;
  turn++;
  if (prompt.includes("主任务")) {
    fs.writeFileSync(started, String(process.pid));
    return; // 挂起主任务，等待外部硬超时或 co abort
  }
  if (fs.existsSync(started) && prompt.includes("同事") && turn > 1) {
    return; // 仍在原挂起主进程内收到软注入，等待主进程死亡后按原 taskId 重排队执行
  }
  console.log(JSON.stringify({ event: "result", result: {
    status: "SUCCESS", conversation_id: "arch033-conv", response: "独立回执:" + prompt.slice(-80),
  } }));
});
`);
      app.configStore.saveConfig({
        port: app.server.address().port,
        defaultCwd: dir,
        runtimeDefaults: { antigravityBin: probeExecutable(driver) },
      });
      app.registry.saveRole({
        id: "lead",
        tier: 2,
        reportsTo: "ceo",
        runtime: "antigravity-cli",
        defaultDir: dir,
        circuitBreaker: { maxConsecutiveErrors: 3, runTimeoutSec: fault === "timeout" ? 1 : 0 },
      });

      const primary = orch.executeRoleRun({ roleId: "lead", prompt: "主任务", triggerType: "manual", cwd: dir });
      await waitUntil(() => fs.existsSync(startedFile), `primary did not start (${fault})`);
      const ask1 = await post("/api/internal/ask", { fromRole: "worker", toRole: "lead", message: "独立协作甲", async: true }, "worker");
      const ask2 = await post("/api/internal/ask", { fromRole: "worker", toRole: "lead", message: "独立协作乙", async: true }, "worker");
      assert.equal(ask1.status, 200);
      assert.equal(ask2.status, 200);
      if (fault === "abort") {
        const ab = await post("/api/roles/lead/abort", { reason: "人工止损主任务" }, "ceo");
        assert.equal(ab.status, 200);
      }
      await assert.rejects(primary);
      await orch.waitForDrain();

      const t1 = app.db.getTask(ask1.data.taskId);
      const t2 = app.db.getTask(ask2.data.taskId);
      assert.equal(t1.status, "done");
      assert.equal(t2.status, "done");
      assert.match(t1.result_summary, /独立协作甲/);
      assert.match(t2.result_summary, /独立协作乙/);
      assert.equal(app.orchestrator.getActiveWork().count, 0);
    }
  } finally {
    if (savedPort !== undefined) process.env.PORT = savedPort;
    if (savedUrl !== undefined) process.env.AGENT_COMPANY_URL = savedUrl;
  }
});

test("Task tiers reach CLI delegates, batch children and the independent reviewer's system prompt", async t => {
  const { app, dir, cli, post } = await fixture(t);
  const calls = installReviewProbe(app, dir);
  app.registry.saveRole({ ...app.registry.get("worker"), runtime: "codex" });
  const item = { toRole: "worker", description: "切片" };
  for (const [endpoint, body] of [
    ["delegate", { ...item, fromRole: "lead" }], ["delegate-batch", { tasks: [item] }], ["review", { requirement: "核验" }],
  ]) {
    const res = await post("/api/internal/" + endpoint, { ...body, tier: "invalid" }, "lead");
    assert.equal(res.status, 400);
    assert.match(res.data.error, /tier 仅支持 fast 或 milestone/);
  }
  for (const args of [["delegate", "worker", "切片"], ["batch", "--json", JSON.stringify([item])], ["review", "核验"]]) {
    await assert.rejects(cli("lead", ...args, "--tier", "invalid"), /tier 仅支持 fast 或 milestone/);
  }
  const batch = await post("/api/internal/delegate-batch", { fromRole: "lead", tier: "fast", tasks: [item, { ...item, tier: 3 }] }, "lead");
  assert.equal(batch.status, 400);
  assert.equal(app.db.listTasks().length + app.db.listBarriers().length, 0);

  const tiers = ["fast", "milestone"];
  for (const tier of tiers) {
    await cli("lead", "delegate", "worker", "单项", "--dir", dir, "--tier", " " + tier.toUpperCase(), tier === "fast" ? "--sync" : "--async", "--no-wake");
    await app.orchestrator.waitForDrain();
  }
  await cli("lead", "batch", "--json", JSON.stringify([item, { ...item, tier: "milestone" }]), "--tier", "fast", "--dir", dir);
  await app.orchestrator.waitForDrain();
  for (const tier of tiers) await cli("lead", "review", "核验", "--dir", dir, "--tier", tier);
  const workers = calls().filter(call => call.id === "worker");
  const reviewers = calls().filter(call => call.perspective);
  const marker = /【验收档位: (fast|milestone)（/;
  assert.deepEqual(workers.map(call => call.prompt.match(marker)?.[1]), [...tiers, ...tiers]);
  assert.deepEqual(reviewers.map(call => call.prompt.split("\n\n---\n\n")[0].match(marker)?.[1]), tiers);
  assert.match(reviewers[0].prompt, /最多打回 1 轮/);
  assert.match(reviewers[1].prompt, /第 3 轮交上级\/CEO 裁决.*perf-receipt-check/);
});
