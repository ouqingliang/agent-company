import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createCompanyApp } from "../src/server.mjs";
import { runPiWorker } from "../src/execution/adapters/pi-adapter.mjs";
import { createRoleMetricsService } from "../src/core/role-metrics.mjs";
import { defaultRoleSessionId } from "../src/storage/database.mjs";
import { store } from "../ui/js/store.js";
import {
  ceoMessageMatchesView,
  loadState,
  reloadPagePreservingDraft,
  restoreCeoDraftFromSession,
  switchCeoView,
  archiveCeoTopic,
  unarchiveCeoTopic,
} from "../ui/js/main.js";
import {
  chatAttachmentKey,
  liveTurnKey,
  recordLiveEvent,
  renderCeoChat,
  renderInlineLiveTurn,
  renderLiveStrip,
  restoreLiveTurn,
} from "../ui/js/views/ceo-office.js";

const cliFile = fileURLToPath(new URL("../bin/co.mjs", import.meta.url));
const runFile = promisify(execFile);

async function until(check, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(15);
  }
  assert.fail("Timed out waiting for condition");
}

function makeExecutable(filePath, script) {
  fs.writeFileSync(filePath, script, { mode: 0o755 });
  if (process.platform === "win32") {
    const cmd = filePath + ".cmd";
    fs.writeFileSync(cmd, `@"${process.execPath}" "${filePath}" %*\r\n`);
    return cmd;
  }
  return filePath;
}

async function createMultiSessionFixture(t, { driverScript = null, piScript = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "company-ms-"));
  const file = (name) => path.join(dir, name);
  fs.writeFileSync(file(".env.local"), "AGENT_COMPANY_AUTH_TOKEN=ms-test-token\n");

  const defaultCodexDriver = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const dir = process.env.AGENT_COMPANY_DIR;
const task = process.env.AGENT_COMPANY_TASK_ID || "notask";
const role = process.env.AGENT_COMPANY_CALLER_ROLE || "unknown";
const sess = process.env.AGENT_COMPANY_SESSION_ID || "";
const prompt = fs.readFileSync(0, "utf8");
const rec = {
  role, task, sess, cwd: process.cwd(), argv: process.argv.slice(2),
  start: Date.now(), prompt,
};
fs.appendFileSync(path.join(dir, "runs.jsonl"), JSON.stringify({ event: "start", ...rec }) + "\\n");
const gateMatch = prompt.match(/__GATE:([a-zA-Z0-9_-]+)__/);
const done = () => {
  const end = Date.now();
  fs.appendFileSync(path.join(dir, "runs.jsonl"), JSON.stringify({ event: "end", role, task, sess, cwd: process.cwd(), start: rec.start, end }) + "\\n");
  const resumeIdx = process.argv.indexOf("resume");
  const threadId = resumeIdx >= 0 ? process.argv[process.argv.length - 2] : "thr-" + role + "-" + (sess || task);
  console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "DONE:" + role + ":" + sess + ":" + task } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
};
if (gateMatch) {
  const gateFile = path.join(dir, "gate-" + gateMatch[1]);
  fs.writeFileSync(path.join(dir, "entered-" + gateMatch[1]), JSON.stringify({ start: rec.start, role, task, sess }));
  const timer = setInterval(() => {
    if (!fs.existsSync(gateFile) && !fs.existsSync(path.join(dir, "release-all"))) return;
    clearInterval(timer);
    done();
  }, 15);
} else {
  done();
}
`;

  const codexBin = makeExecutable(file("fake-codex.cjs"), driverScript || defaultCodexDriver);
  const piBin = piScript ? makeExecutable(file("fake-pi.cjs"), piScript) : null;

  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  app.configStore.saveConfig({
    name: "MultiSession Test HQ",
    defaultCwd: dir,
    runtimeDefaults: { codexBin, ...(piBin ? { piBin } : {}) },
  });
  for (const spec of [
    { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "codex", model: "gpt-6.3-astra", maxConcurrency: 3 },
    { id: "lead", name: "Lead", tier: 2, reportsTo: "ceo", runtime: "codex", model: "gpt-6.3-astra", maxConcurrency: 2 },
    { id: "reader", name: "Reader", tier: 2, reportsTo: "ceo", runtime: "codex", model: "gpt-6.3-astra", maxConcurrency: 2, guardrails: { permissionMode: "read-only" } },
    ...(piBin ? [{ id: "pi-dev", name: "Pi Dev", tier: 3, reportsTo: "lead", runtime: "pi", provider: "google-ai-ultra", model: "gemini-4-neon", maxConcurrency: 1 }] : []),
  ]) {
    app.registry.saveRole(spec);
  }
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const port = app.server.address().port;
  app.configStore.saveConfig({ port });
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = { Authorization: "Bearer ms-test-token", "Content-Type": "application/json" };

  t.after(async () => {
    fs.writeFileSync(file("release-all"), "");
    await app.orchestrator.waitForDrain();
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const api = async (method, reqPath, body = null) => {
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers: authHeaders,
      ...(body != null ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() };
  };

  const cli = async (args, { caller = "owner", sessionId = "", taskId = "" } = {}) => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("AGENT_COMPANY_")) delete env[k];
    env.AGENT_COMPANY_URL = baseUrl;
    env.AGENT_COMPANY_AUTH_TOKEN = "ms-test-token";
    env.AGENT_COMPANY_CALLER_ROLE = caller;
    if (sessionId) env.AGENT_COMPANY_SESSION_ID = sessionId;
    if (taskId) env.AGENT_COMPANY_TASK_ID = taskId;
    const { stdout } = await runFile(process.execPath, [cliFile, ...args], { cwd: dir, env });
    return stdout.trim();
  };

  const readRuns = () => {
    const p = file("runs.jsonl");
    if (!fs.existsSync(p)) return [];
    return fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  };

  return { app, orch: app.orchestrator, dir, file, api, cli, readRuns, release: (name) => fs.writeFileSync(file("gate-" + name), "1") };
}

test("1. Pi tool_start/tool_end distinguishes distinct read/edit paths (no repeat_loop false positive) while catching real identical loops", async (t) => {
  const piScript = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.once("line", (line) => {
  const { message } = JSON.parse(line);
  const emit = (obj) => console.log(JSON.stringify(obj));
  emit({ type: "agent_start" });
  if (message.includes("DISTINCT_TOOLS")) {
    // 5 parallel/sequential reads of different files + 4 parallel edits of different files/hunks
    for (let i = 1; i <= 5; i++) {
      emit({ type: "tool_execution_start", toolCallId: "r" + i, toolName: "read", args: { path: "/repo/file-" + i + ".mjs" } });
      emit({ type: "tool_execution_end", toolCallId: "r" + i, toolName: "read", isError: false, result: { ok: true } });
    }
    for (let i = 1; i <= 4; i++) {
      emit({ type: "tool_execution_start", toolCallId: "e" + i, toolName: "edit", args: { path: "/repo/shared.mjs", oldText: "old" + i, newText: "new" + i } });
    }
    for (let i = 1; i <= 4; i++) {
      emit({ type: "tool_execution_end", toolCallId: "e" + i, toolName: "edit", isError: false, result: { ok: true } });
    }
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ALL_DISTINCT_OK" }] } });
    emit({ type: "agent_settled" });
  } else {
    // Real loop: 4 consecutive identical reads of the exact same file & range
    for (let i = 1; i <= 4; i++) {
      emit({ type: "tool_execution_start", toolCallId: "dup" + i, toolName: "read", args: { path: "/repo/stuck.mjs", offset: 1, limit: 20 } });
      emit({ type: "tool_execution_end", toolCallId: "dup" + i, toolName: "read", isError: false, result: { ok: true } });
    }
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "STUCK_DONE" }] } });
    emit({ type: "agent_settled" });
  }
  rl.close();
});
`;
  const { app, orch } = await createMultiSessionFixture(t, { piScript });

  const alerts = [];
  orch.on("sse", (e) => { if (e.type === "stuck_suspected") alerts.push(e.data); });

  const okRes = await orch.executeRoleRun({ roleId: "pi-dev", prompt: "DISTINCT_TOOLS", stuckRepeatThreshold: 4 });
  assert.equal(okRes.text, "ALL_DISTINCT_OK");
  assert.equal(alerts.length, 0, "Distinct reads and parallel edits must never trigger repeat_loop");
  const okEvents = app.db.listRoleEvents("pi-dev", 50);
  const editEnds = okEvents.filter((e) => e.event_type === "tool_end" && e.summary.includes("edit"));
  assert.equal(editEnds.length, 4);
  assert.ok(editEnds.every((e) => e.summary.includes("shared.mjs")), "tool_end summary carries target label");

  const loopRes = await orch.executeRoleRun({ roleId: "pi-dev", prompt: "REAL_LOOP", stuckRepeatThreshold: 4 });
  assert.equal(loopRes.text, "STUCK_DONE");
  assert.equal(alerts.length, 1, "4 identical reads of same file must still trigger repeat_loop");
  assert.equal(alerts[0].reason, "repeat_loop");
});

test("2. Pi auto_retry protection: waits for built-in retry recovery on 503/ECONNRESET and marks workerTransient when exhausted", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const piBin = makeExecutable(
    path.join(dir, "fake-pi-retry.cjs"),
    `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.once("line", async (line) => {
  const { message } = JSON.parse(line);
  const emit = (obj) => console.log(JSON.stringify(obj));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  emit({ type: "agent_start" });
  if (message.includes("RECOVER_503")) {
    emit({ type: "message_end", message: { role: "assistant", content: [], errorMessage: "503 Service Unavailable: currently experiencing high demand" } });
    await wait(40);
    emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 40, errorMessage: "503 high demand" });
    await wait(60);
    emit({ type: "auto_retry_end", success: true, attempt: 1 });
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "RECOVERED_BY_PI" }] } });
    emit({ type: "agent_settled" });
  } else {
    emit({ type: "message_end", message: { role: "assistant", content: [], errorMessage: "fetch failed: ECONNRESET" } });
    await wait(30);
    emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 20, errorMessage: "fetch failed: ECONNRESET" });
    await wait(30);
    emit({ type: "auto_retry_end", success: false, attempt: 1, finalError: "fetch failed: ECONNRESET" });
    emit({ type: "agent_settled" });
  }
  rl.close();
});
`
  );

  const events = [];
  const role = { id: "pi-dev", runtime: "pi", provider: "google-ai-ultra", model: "gemini-4-neon", guardrails: { permissionMode: "full" } };
  const ok = await runPiWorker({
    role,
    systemPrompt: "sys",
    prompt: "RECOVER_503",
    cwd: dir,
    piBin,
    timeoutSec: 5,
    onEvent: (ev) => events.push(ev),
  });
  assert.equal(ok.text, "RECOVERED_BY_PI");
  assert.ok(events.some((e) => e.type === "status" && e.summary.includes("自动重试中")));
  assert.ok(events.some((e) => e.type === "status" && e.summary.includes("自动重试成功")));

  let caught = null;
  try {
    await runPiWorker({ role, systemPrompt: "sys", prompt: "EXHAUST_ECONNRESET", cwd: dir, piBin, timeoutSec: 5 });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, "Exhausted auto_retry must reject");
  assert.equal(caught.workerTransient, true, "Untouched ECONNRESET failure must be workerTransient for L0 retry");
  assert.equal(caught.mayHaveActed, false);
});

test("3. Dual-topic concurrency, exact callback routing, sibling prompt awareness, overview/topic messages & decision round-trip", async (t) => {
  const { app, orch, api, readRuns, release } = await createMultiSessionFixture(t);

  // Create Topic A & Topic B via HTTP API
  const resA = await api("POST", "/api/roles/ceo/sessions", { title: "多节点性能压测", resourceLocks: ["gpu:91-94"] });
  const resB = await api("POST", "/api/roles/ceo/sessions", { title: "多会话架构设计" });
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  const sessA = resA.data.session;
  const sessB = resB.data.session;

  // Verify /api/state exposes ceoSessions & activeSessions
  const stateRes = await api("GET", "/api/state?view=lite");
  assert.equal(stateRes.status, 200);
  assert.ok(stateRes.data.ceoSessions.some((s) => s.id === sessA.id));
  assert.ok(stateRes.data.ceoSessions.some((s) => s.id === sessB.id));

  // Verify maxActiveSessions cap (set to 2 temporarily -> 3rd topic rejected 409)
  app.configStore.saveConfig({ maxActiveSessions: 2 });
  const capRes = await api("POST", "/api/roles/ceo/sessions", { title: "超限话题" });
  assert.equal(capRes.status, 409);
  app.configStore.saveConfig({ maxActiveSessions: 8 });

  // Run Topic A & Topic B concurrently on CEO (gated so they overlap)
  const chatA = api("POST", "/api/ceo/chat", { sessionId: sessA.id, message: "启动压测 __GATE:ceoA__", wait: true });
  await until(() => fs.existsSync(path.join(app.paths.companyDir, "entered-ceoA")));
  const chatB = api("POST", "/api/ceo/chat", { sessionId: sessB.id, message: "评审多会话 __GATE:ceoB__", wait: true });
  await until(() => fs.existsSync(path.join(app.paths.companyDir, "entered-ceoB")));

  // Both topics are running simultaneously! Verify Topic B's prompt saw Topic A in [本人其他活跃会话]
  const startRuns = readRuns().filter((r) => r.event === "start");
  const runB = startRuns.find((r) => r.sess === sessB.id);
  assert.ok(runB, "Topic B run must receive AGENT_COMPANY_SESSION_ID = sessB.id");
  assert.match(runB.prompt, /\[本人其他活跃会话/);
  assert.ok(runB.prompt.includes(sessA.id) && runB.prompt.includes("多节点性能压测") && runB.prompt.includes("gpu:91-94"));

  release("ceoA");
  release("ceoB");
  const [outA, outB] = await Promise.all([chatA, chatB]);
  assert.equal(outA.status, 200);
  assert.equal(outB.status, 200);
  assert.notEqual(outA.data.sessionId, outB.data.sessionId, "Distinct topics must maintain separate provider sessions");

  // Async delegations from Topic A & Topic B -> callbacks must route strictly back to originating topic without coalescing
  const delA = await orch.delegateTask({
    fromRole: "ceo", toRole: "lead", callerSessionId: sessA.id,
    title: "A-子任务", description: "执行A任务", async: true, wakeCaller: true,
  });
  const delB = await orch.delegateTask({
    fromRole: "ceo", toRole: "lead", callerSessionId: sessB.id,
    title: "B-子任务", description: "执行B任务", async: true, wakeCaller: true,
  });
  assert.notEqual(delA.targetSessionId, delB.targetSessionId, "Multi-concurrency subordinate auto-opens separate topic sessions");
  await orch.waitForDrain();

  const cbRuns = app.db.listRunsByRole("ceo", 20).filter((r) => r.trigger_type === "async_delegate_callback");
  assert.equal(cbRuns.length, 2, "Callbacks for Topic A and Topic B must NOT coalesce into one run");
  const cbSessions = new Set(cbRuns.map((r) => r.session_id));
  assert.deepEqual(cbSessions, new Set([sessA.id, sessB.id]));

  // Reports & decisions + overview vs topic filtering
  orch.publishCeoReport({ content: "压测阶段性汇报", title: "压测进度", sessionId: sessA.id });
  const dec = orch.requestOwnerDecision({ title: "确认压测参数", context: "是否开启4P", options: ["开启", "暂缓"], sessionId: sessA.id });
  assert.equal(dec.sessionId, sessA.id);
  await orch.resolveOwnerDecision(dec.id, { answer: "开启", wait: true });

  const overview = await api("GET", "/api/ceo/messages?view=overview");
  assert.equal(overview.status, 200);
  assert.ok(overview.data.messages.some((m) => m.kind === "report" && m.session_id === sessA.id && m.session_title === "多节点性能压测"));
  assert.ok(overview.data.messages.some((m) => m.kind === "decision" && m.session_id === sessA.id));

  const topicAMsgs = await api("GET", `/api/ceo/messages?sessionId=${sessA.id}`);
  const topicBMsgs = await api("GET", `/api/ceo/messages?sessionId=${sessB.id}`);
  assert.ok(topicAMsgs.data.messages.every((m) => m.session_id === sessA.id));
  assert.ok(topicAMsgs.data.messages.some((m) => m.content.includes("已确认「确认压测参数」")), "Resolved decision routes back to Topic A");
  assert.ok(topicBMsgs.data.messages.every((m) => m.session_id === sessB.id));
  assert.ok(!topicBMsgs.data.messages.some((m) => m.content.includes("压测")), "Topic B has zero leakage from Topic A");

  // Legacy NULL session_id message remains visible under default CEO session
  app.db.addMessage({ channel: "ceo", sender: "owner", recipient: "ceo", sessionId: null, kind: "chat", content: "历史旧消息" });
  const defMsgs = await api("GET", `/api/ceo/messages?sessionId=${defaultRoleSessionId("ceo")}`);
  assert.ok(defMsgs.data.messages.some((m) => m.content === "历史旧消息"));

  // Per-session clearMessages: clearing Topic A must NOT touch Topic B or Default; clearing Archived returns 403
  const clrA = await api("POST", "/api/ceo/clear", { sessionId: sessA.id });
  assert.equal(clrA.status, 200);
  assert.equal((await api("GET", `/api/ceo/messages?sessionId=${sessA.id}`)).data.messages.length, 0);
  assert.ok((await api("GET", `/api/ceo/messages?sessionId=${sessB.id}`)).data.messages.length > 0, "Topic B untouched");
  assert.ok((await api("GET", `/api/ceo/messages?sessionId=${defaultRoleSessionId("ceo")}`)).data.messages.some((m) => m.content === "历史旧消息"), "Default untouched");

  // Clearing default session with omitted sessionId / empty body converges to default session only (never wipes Topic B);
  // malformed JSON returns 400!
  const badClrRes = await fetch(`http://127.0.0.1:${app.server.address().port}/api/ceo/clear`, {
    method: "POST",
    headers: { Authorization: "Bearer ms-test-token", "Content-Type": "application/json" },
    body: "{bad-json",
  });
  assert.equal(badClrRes.status, 400);

  const emptyClrRes = await fetch(`http://127.0.0.1:${app.server.address().port}/api/ceo/clear`, {
    method: "POST",
    headers: { Authorization: "Bearer ms-test-token" },
  });
  assert.equal(emptyClrRes.status, 200);
  assert.equal((await emptyClrRes.json()).sessionId, defaultRoleSessionId("ceo"));
  assert.equal((await api("GET", `/api/ceo/messages?sessionId=${defaultRoleSessionId("ceo")}`)).data.messages.length, 0);
  assert.ok((await api("GET", `/api/ceo/messages?sessionId=${sessB.id}`)).data.messages.length > 0, "Topic B still untouched after default empty-body clear");

  // Archived topic: both clear AND chat rejected 403 without auto-unarchiving (CEO & non-CEO roles)
  await api("PATCH", `/api/roles/ceo/sessions/${sessB.id}`, { status: "archived" });
  const clrArch = await api("POST", "/api/ceo/clear", { sessionId: sessB.id });
  assert.equal(clrArch.status, 403);
  const chatArch = await api("POST", "/api/ceo/chat", { sessionId: sessB.id, message: "不能写入归档话题" });
  assert.equal(chatArch.status, 403);
  assert.equal(app.db.getRoleSession(sessB.id).status, "archived", "Rejected chat must NOT auto-unarchive topic");
  assert.ok((await api("GET", `/api/ceo/messages?sessionId=${sessB.id}`)).data.messages.length > 0, "Archived topic preserved");

  const leadArch = orch.createRoleTopicSession("lead", { title: "Lead归档话题" });
  app.db.addMessage({ channel: "lead", sender: "owner", recipient: "lead", sessionId: leadArch.id, kind: "chat", content: "Lead归档历史" });
  app.db.addMessage({ channel: "lead", sender: "owner", recipient: "lead", sessionId: defaultRoleSessionId("lead"), kind: "chat", content: "Lead活跃消息" });
  orch.updateRoleTopicSession("lead", leadArch.id, { status: "archived" });
  const clrLeadArch = await api("POST", "/api/roles/lead/clear", { sessionId: leadArch.id });
  assert.equal(clrLeadArch.status, 403);
  // Default (omitted sessionId) clear on non-CEO role clears active messages while strictly preserving archived topic history
  const clrLeadDef = await api("POST", "/api/roles/lead/clear");
  assert.equal(clrLeadDef.status, 200);
  const leadRemaining = app.db.listMessages("lead", 20);
  assert.deepEqual(leadRemaining.map((m) => m.content), ["Lead归档历史"], "Default non-CEO clear must never delete archived topic messages");
});

test("4. Anti-conflict locks: explicit cwd write mutex (read-only unblocked) & declarative --lock tag queuing + release", async (t) => {
  const { orch, file, readRuns, release } = await createMultiSessionFixture(t);
  const sharedRepo = file("shared-repo");
  const otherRepo = file("other-repo");
  fs.mkdirSync(sharedRepo, { recursive: true });
  fs.mkdirSync(otherRepo, { recursive: true });

  // Fence 1: two writable topics targeting same explicit cwd serialize; read-only role runs concurrently!
  const sess1 = orch.createRoleTopicSession("ceo", { title: "写话题1" });
  const sess2 = orch.createRoleTopicSession("ceo", { title: "写话题2" });

  const w1 = orch.executeRoleRun({ roleId: "ceo", sessionId: sess1.id, cwd: sharedRepo, prompt: "write1 __GATE:w1__" });
  await until(() => fs.existsSync(file("entered-w1")));
  const w2 = orch.executeRoleRun({ roleId: "ceo", sessionId: sess2.id, cwd: sharedRepo, prompt: "write2 __GATE:w2__" });
  const ro = orch.executeRoleRun({ roleId: "reader", cwd: sharedRepo, prompt: "readonly check" });

  // Read-only finishes while w1 is still holding the cwd write lock, and w2 is blocked in queue
  await ro;
  await delay(60);
  assert.equal(fs.existsSync(file("entered-w2")), false, "Second writer on same explicit cwd must wait");
  assert.match(orch.getEmployeeState("ceo").queuedHead, /等待资源 cwd:/);

  release("w1");
  await w1;
  await until(() => fs.existsSync(file("entered-w2")));
  release("w2");
  await w2;

  const ends = readRuns().filter((r) => r.event === "end");
  const e1 = ends.find((r) => r.sess === sess1.id);
  const e2 = ends.find((r) => r.sess === sess2.id);
  assert.ok(e1.end <= e2.start, "Write runs on same explicit cwd must not overlap");

  // Fence 2: declarative --lock gpu:91-94 across DIFFERENT directories & DIFFERENT roles
  const g1 = orch.executeRoleRun({
    roleId: "ceo", sessionId: sess1.id, cwd: sharedRepo, resourceLocks: ["gpu:91-94"], prompt: "gpu1 __GATE:g1__",
  });
  await until(() => fs.existsSync(file("entered-g1")));
  const g2 = orch.executeRoleRun({
    roleId: "lead", cwd: otherRepo, resourceLocks: ["gpu:91-94"], prompt: "gpu2 __GATE:g2__",
  });
  await delay(60);
  assert.equal(fs.existsSync(file("entered-g2")), false, "Different role with same --lock must wait");
  assert.match(orch.getEmployeeState("lead").queuedHead, /等待资源 gpu:91-94/);

  release("g1");
  await g1;
  await until(() => fs.existsSync(file("entered-g2")));
  release("g2");
  await g2;
  assert.equal(orch.activeResourceOwners.size, 0, "All resource locks must be released after runs complete");
});

test("4b. workspaces/* skips auto cwd write lock (boundary-safe) & --sync parent-child in same repo never deadlocks", async (t) => {
  const { app, orch, file, release } = await createMultiSessionFixture(t);
  const wsCeoDir = file(path.join("workspaces", "ceo"));
  const wsSiblingRepo = file("workspaces-repo");
  const sharedRepo = file("shared-sync-repo");
  fs.mkdirSync(wsCeoDir, { recursive: true });
  fs.mkdirSync(wsSiblingRepo, { recursive: true });
  fs.mkdirSync(sharedRepo, { recursive: true });

  // 1) Two writable roles collaborating under companyDir/workspaces/ceo run in parallel without cwd: wait
  const ws1 = orch.executeRoleRun({ roleId: "ceo", cwd: wsCeoDir, prompt: "ws1 __GATE:ws1__" });
  const ws2 = orch.executeRoleRun({ roleId: "lead", cwd: wsCeoDir, prompt: "ws2 __GATE:ws2__" });
  await until(() => fs.existsSync(file("entered-ws1")) && fs.existsSync(file("entered-ws2")));
  assert.equal(orch.activeResourceOwners.size, 0, "workspaces/ceo must not acquire automatic cwd: write lock");
  release("ws1");
  release("ws2");
  await Promise.all([ws1, ws2]);

  // 1b) Path separator boundary: workspaces-repo is NOT inside workspaces/ and STILL acquires cwd: lock;
  //     explicit --lock inside workspaces/ceo STILL applies.
  const ceoRole = app.registry.get("ceo");
  assert.ok(
    orch._computeRequiredLocks(ceoRole, { cwd: wsSiblingRepo }).some((l) => l.startsWith("cwd:")),
    "workspaces-repo must not match workspaces/ prefix exemption"
  );
  assert.deepEqual(
    orch._computeRequiredLocks(ceoRole, { cwd: wsCeoDir, resourceLocks: ["doc:brief"] }),
    ["doc:brief"],
    "Explicit --lock tag still applies inside workspaces/ceo while auto cwd: is skipped"
  );

  // 2) Parent holding cwd:sharedRepo delegates --sync (async: false) to subordinate in SAME sharedRepo -> no deadlock,
  //    while an unrelated sibling task in sharedRepo stays blocked until parent finishes!
  const parentTask = app.db.createTask({
    id: "task-parent-sync",
    title: "父任务同仓协作",
    description: "parent holds sharedRepo",
    createdBy: "owner",
    assignedTo: "ceo",
    depth: 0,
  });
  const parentRun = orch.executeRoleRun({
    roleId: "ceo",
    taskId: parentTask.id,
    cwd: sharedRepo,
    prompt: "parent __GATE:syncParent__",
  });
  await until(() => fs.existsSync(file("entered-syncParent")));

  // Unrelated writer in same repo must STILL block on cwd:
  const sessOther = orch.createRoleTopicSession("ceo", { title: "无关同仓话题" });
  const unrelatedRun = orch.executeRoleRun({
    roleId: "ceo",
    sessionId: sessOther.id,
    cwd: sharedRepo,
    prompt: "unrelated __GATE:syncUnrel__",
  });

  // Sync child delegation from parentTask in same repo must pass through and complete immediately
  const childOut = await orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead",
    parentTaskId: parentTask.id,
    title: "子任务同仓同步派单",
    description: "sync child in same repo",
    cwd: sharedRepo,
    async: false,
  });
  assert.match(childOut.text, /DONE:lead:/);

  // Child completing must NOT have released parent's cwd: lock; unrelated writer is still waiting!
  await delay(50);
  assert.equal(fs.existsSync(file("entered-syncUnrel")), false, "Unrelated writer must remain blocked while parent still runs");

  // Async child delegation from SAME parent in SAME repo must NOT bypass cwd: lock (stays queued while parent holds lock)
  await orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead",
    parentTaskId: parentTask.id,
    title: "异步子任务不得绕锁",
    description: "async child __GATE:asyncChild__",
    cwd: sharedRepo,
    async: true,
    wakeCaller: false,
  });
  await delay(60);
  assert.equal(fs.existsSync(file("entered-asyncChild")), false, "Async child must NOT inherit parent's cwd: lock");

  release("syncParent");
  await parentRun;
  await until(() => fs.existsSync(file("entered-syncUnrel")));
  release("syncUnrel");
  await unrelatedRun;
  await until(() => fs.existsSync(file("entered-asyncChild")));
  release("asyncChild");
  await orch.waitForDrain();
  assert.equal(orch.activeResourceOwners.size, 0);

  // 3) Strict holder Set lifecycle: if parent exits while inherited sync child is still running,
  //    cwd: lock stays held by child until child exits (unrelated writer cannot sneak in!).
  const parent2 = app.db.createTask({
    id: "task-parent-early-exit",
    title: "父先退出子仍持锁",
    description: "parent exits before child",
    createdBy: "owner",
    assignedTo: "ceo",
    depth: 0,
  });
  const child2 = app.db.createTask({
    id: "task-child-still-writing",
    parentId: parent2.id,
    title: "子继续写入同仓",
    description: "child holds lock after parent exits",
    createdBy: "ceo",
    assignedTo: "lead",
    depth: 1,
  });
  const p2Run = orch.executeRoleRun({ roleId: "ceo", taskId: parent2.id, cwd: sharedRepo, prompt: "p2 __GATE:p2__" });
  await until(() => fs.existsSync(file("entered-p2")));
  const c2Run = orch.executeRoleRun({
    roleId: "lead",
    taskId: child2.id,
    cwd: sharedRepo,
    inheritCwdLock: true,
    prompt: "c2 __GATE:c2__",
  });
  await until(() => fs.existsSync(file("entered-c2")));

  const unrel2 = orch.executeRoleRun({
    roleId: "ceo",
    sessionId: sessOther.id,
    cwd: sharedRepo,
    prompt: "unrel2 __GATE:unrel2__",
  });

  // Parent exits BEFORE child finishes -> lock must STILL be held by child2!
  release("p2");
  await p2Run;
  await delay(60);
  assert.equal(fs.existsSync(file("entered-unrel2")), false, "Parent exiting must NOT release cwd: lock while inherited child is still running");

  release("c2");
  await c2Run;
  await until(() => fs.existsSync(file("entered-unrel2")));
  release("unrel2");
  await unrel2;
  assert.equal(orch.activeResourceOwners.size, 0);

  // 4) Two cross-role sync child tasks sharing same repo under same parent:
  //    when first child finishes (while parent still holds cwd: lock, holders.size > 0), second child wakes & completes!
  app.registry.saveRole({ id: "lead-b", name: "Lead B", tier: 2, reportsTo: "ceo", runtime: "codex", model: "gpt-6.3-astra", maxConcurrency: 2 });
  const parentMulti = app.db.createTask({
    id: "task-parent-multi-sync",
    title: "父任务双同步子任务",
    description: "parent with two cross-role sync children",
    createdBy: "owner",
    assignedTo: "ceo",
    depth: 0,
  });
  const pmRun = orch.executeRoleRun({ roleId: "ceo", taskId: parentMulti.id, cwd: sharedRepo, prompt: "pm __GATE:pm__" });
  await until(() => fs.existsSync(file("entered-pm")));

  const syncChild1 = orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead",
    parentTaskId: parentMulti.id,
    title: "同步子1",
    description: "sc1 __GATE:sc1__",
    cwd: sharedRepo,
    async: false,
  });
  await until(() => fs.existsSync(file("entered-sc1")));

  const syncChild2 = orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead-b",
    parentTaskId: parentMulti.id,
    title: "同步子2",
    description: "sc2",
    cwd: sharedRepo,
    async: false,
  });
  // While syncChild1 is still running, syncChild2 must wait (lead is NOT an ancestor of lead-b)
  await delay(50);
  assert.equal(
    orch.getEmployeeState("lead-b").queuedHead.includes("等待资源 cwd:"),
    true,
    "Second cross-role sync child waits while first child holds cwd: lock"
  );

  // Finishing syncChild1 wakes syncChild2 immediately even though parentMulti STILL holds cwd: lock!
  release("sc1");
  const [sc1Out, sc2Out] = await Promise.all([syncChild1, syncChild2]);
  assert.match(sc1Out.text, /DONE:lead:/);
  assert.match(sc2Out.text, /DONE:lead-b:/);

  release("pm");
  await pmRun;
  assert.equal(orch.activeResourceOwners.size, 0);

  // 5) Real run_event SSE broadcast includes sessionId
  const runEvents = [];
  orch.on("sse", (ev) => {
    if (ev.type === "run_event") runEvents.push(ev.data);
  });
  const sessEv = orch.createRoleTopicSession("ceo", { title: "事件分桶验证" });
  await orch.executeRoleRun({ roleId: "ceo", sessionId: sessEv.id, prompt: "emit events" });
  assert.ok(runEvents.some((e) => e.roleId === "ceo" && e.sessionId === sessEv.id), "run_event SSE must carry sessionId");
});

test("4c. steerRole (no taskId) holding external cwd lock allows 1-level & 2-level nested --sync without deadlock while blocking omitted/wrong callerSessionId & unrelated writers", async (t) => {
  const { app, orch, file, release } = await createMultiSessionFixture(t);
  app.registry.saveRole({ id: "dev", name: "Dev", tier: 3, reportsTo: "lead", runtime: "codex", model: "gpt-6.3-astra", maxConcurrency: 1 });
  const extRepo = file("steer-sync-repo");
  fs.mkdirSync(extRepo, { recursive: true });

  const steerSess = orch.createRoleTopicSession("ceo", { title: "Steer同仓话题", cwd: extRepo });
  const otherSess = orch.createRoleTopicSession("ceo", { title: "无关同仓话题", cwd: extRepo });

  // Trigger steerRole (taskId === null) -> acquires cwd:<extRepo> lock with lockHolder.taskId === null
  const steerOut = orch.steerRole("ceo", {
    requestedBy: "owner",
    sessionId: steerSess.id,
    message: "同仓排查 __GATE:steerHold__",
  });
  assert.equal(steerOut.ok, true);
  await until(() => fs.existsSync(file("entered-steerHold")));

  const cwdTag = [...orch.activeResourceOwners.keys()].find((k) => k.startsWith("cwd:"));
  assert.ok(cwdTag, "steer run must hold automatic cwd: lock for external repo");
  const holders = [...orch.activeResourceOwners.get(cwdTag)];
  assert.equal(holders.length, 1);
  assert.equal(holders[0].taskId, null);
  assert.equal(holders[0].roleId, "ceo");
  assert.equal(holders[0].sessionId, steerSess.id);

  // 1) Unrelated writer (non-sync) in same repo must remain blocked
  const unrelatedWriter = orch.executeRoleRun({
    roleId: "ceo",
    sessionId: otherSess.id,
    cwd: extRepo,
    prompt: "unrelated __GATE:steerUnrel__",
  });

  // 2) Sync delegation with OMITTED callerSessionId (defaults to sess-default-ceo) OR a DIFFERENT named session
  //    must NOT wildcard-borrow steerSess's cwd lock!
  const omittedSessSync = orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead",
    title: "缺省会话同步派单不得误借命名steer锁",
    description: "omitted sess sync __GATE:omittedSessSync__",
    cwd: extRepo,
    async: false,
  });
  const wrongSessSync = orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead",
    callerSessionId: otherSess.id,
    title: "不同会话同步派单不得借锁",
    description: "wrong sess sync __GATE:wrongSessSync__",
    cwd: extRepo,
    async: false,
  });

  // 3) 2-level nested sync chain: steer(ceo, steerSess) -> sync(lead) -> sync(dev) in same extRepo!
  const t0 = Date.now();
  const level1Lead = orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead",
    callerSessionId: steerSess.id,
    title: "steer下同仓1级同步派单",
    description: "sync level1 __GATE:nestedL1__",
    cwd: extRepo,
    async: false,
  });
  await until(() => fs.existsSync(file("entered-nestedL1")));
  const l1Task = app.db.listTasks(20).find((x) => x.title === "steer下同仓1级同步派单");
  assert.ok(l1Task);

  // Level 2 nested sync: lead -> dev with parentTaskId = l1Task.id while BOTH ceo(steer, taskId=null) and lead(l1Task) hold cwd: lock!
  const level2Out = await orch.delegateTask({
    fromRole: "lead",
    toRole: "dev",
    parentTaskId: l1Task.id,
    callerSessionId: l1Task.target_session_id,
    title: "steer下同仓2级嵌套同步派单",
    description: "sync level2 under steer->lead",
    cwd: extRepo,
    async: false,
  });
  assert.match(level2Out.text, /DONE:dev:/);

  release("nestedL1");
  const level1Out = await level1Lead;
  assert.match(level1Out.text, /DONE:lead:/);
  assert.ok(Date.now() - t0 < 3000, "2-level nested --sync under steer must complete promptly without deadlock");

  // Unrelated writer, omitted-session sync, & wrong-session sync are STILL blocked while steer holds the lock
  await delay(60);
  assert.equal(fs.existsSync(file("entered-steerUnrel")), false, "Unrelated writer must stay blocked while steer holds cwd lock");
  assert.equal(fs.existsSync(file("entered-omittedSessSync")), false, "Omitted callerSessionId sync must NOT wildcard-borrow named steer lock");
  assert.equal(fs.existsSync(file("entered-wrongSessSync")), false, "Different-session sync delegation must stay blocked");

  // Release steer -> blocked runs now proceed and finish cleanly
  release("steerHold");
  release("steerUnrel");
  release("omittedSessSync");
  release("wrongSessSync");
  await Promise.all([unrelatedWriter, omittedSessSync, wrongSessSync]);
  await orch.waitForDrain();
  assert.equal(orch.activeResourceOwners.size, 0);

  // 4) Deep (>10 levels, 12-level) parent_id chain must NOT break ancestor lookup for task-owned or steer-owned locks
  let prevId = null;
  for (let i = 0; i < 12; i++) {
    const id = `deep-chain-${i}`;
    app.db.createTask({
      id,
      parentId: prevId,
      title: id,
      description: id,
      createdBy: i === 0 ? "ceo" : "lead",
      assignedTo: "dev",
      callerSessionId: i === 0 ? steerSess.id : null,
      depth: i,
    });
    prevId = id;
  }
  assert.equal(orch._matchesCwdLockAncestor({ taskId: "deep-chain-0", roleId: "ceo", sessionId: steerSess.id }, "deep-chain-11"), true);
  assert.equal(orch._matchesCwdLockAncestor({ taskId: null, roleId: "ceo", sessionId: steerSess.id }, "deep-chain-11"), true);
  assert.equal(orch._matchesCwdLockAncestor({ taskId: null, roleId: "ceo", sessionId: otherSess.id }, "deep-chain-11"), false);
});

test("5. Single-topic abort --session stops only target topic while sibling topic completes", async (t) => {
  const { orch, file, cli, release } = await createMultiSessionFixture(t);
  const sessA = orch.createRoleTopicSession("ceo", { title: "要中止的话题" });
  const sessB = orch.createRoleTopicSession("ceo", { title: "正常推进的话题" });

  const runA = orch.executeRoleRun({ roleId: "ceo", sessionId: sessA.id, prompt: "taskA __GATE:abA__" })
    .then(() => "completed", (err) => err.code);
  const runB = orch.executeRoleRun({ roleId: "ceo", sessionId: sessB.id, prompt: "taskB __GATE:abB__" });
  await until(() => fs.existsSync(file("entered-abA")) && fs.existsSync(file("entered-abB")));

  const abortOut = await cli(["abort", "ceo", "--session", sessA.id, "--reason", "单话题止损"]);
  assert.match(abortOut, /已中止 ceo/);
  assert.equal(await runA, "ABORTED");

  // Sibling topic B is unaffected and completes cleanly
  release("abB");
  const resB = await runB;
  assert.match(resB.text, new RegExp(sessB.id));
});

test("6. Phase 3: 72h auto-archive guards active work, CLI session lifecycle & multi-session role-metrics aggregation", async (t) => {
  const { app, orch, dir, cli } = await createMultiSessionFixture(t);

  // CLI: co session new --topic / list / archive / unarchive
  const createdJson = JSON.parse(await cli(["session", "new", "ceo", "--topic", "CLI话题", "--lock", "gpu:95"]));
  const cliSess = createdJson.session;
  assert.equal(cliSess.title, "CLI话题");
  assert.deepEqual(cliSess.resourceLocks, ["gpu:95"]);

  const listOut = await cli(["session", "list", "ceo"]);
  assert.ok(listOut.includes(cliSess.id) && listOut.includes("CLI话题"));

  await cli(["session", "archive", cliSess.id]);
  assert.equal(app.db.getRoleSession(cliSess.id).status, "archived");
  await cli(["session", "unarchive", cliSess.id]);
  assert.equal(app.db.getRoleSession(cliSess.id).status, "active");

  // Auto-archive: create 4 old topics (80h ago) — 1 truly idle, 3 guarded by task / barrier / schedule
  const oldTs = new Date(Date.now() - 80 * 3600 * 1000).toISOString();
  const sIdle = orch.createRoleTopicSession("ceo", { title: "空闲超72h" });
  const sTask = orch.createRoleTopicSession("ceo", { title: "有在途任务" });
  const sBar = orch.createRoleTopicSession("ceo", { title: "有开放批次" });
  const sSched = orch.createRoleTopicSession("ceo", { title: "有待触发定时" });
  for (const s of [sIdle, sTask, sBar, sSched]) {
    app.db.db.prepare("UPDATE role_sessions SET updated_at = ?, provider_session_id = ? WHERE id = ?")
      .run(oldTs, "prov-" + s.id, s.id);
  }
  app.db.createTask({ id: "t-guard", title: "guard", description: "d", createdBy: "ceo", assignedTo: "lead", callerSessionId: sTask.id });
  app.db.createBarrier({ id: "b-guard", title: "bar", callerRole: "ceo", callerSessionId: sBar.id, expectedCount: 1, sealed: true });
  app.db.createScheduledJob({
    id: "j-guard", title: "sched", fromRole: "ceo", toRole: "lead", description: "d",
    callerSessionId: sSched.id, runAt: new Date(Date.now() + 3600_000).toISOString(),
  });

  const archived = app.scheduler.checkAutoArchiveSessions({ maxIdleHours: 72 });
  assert.deepEqual(archived.map((s) => s.id), [sIdle.id], "Only truly idle >72h topic is auto-archived");
  assert.equal(app.db.getRoleSession(sIdle.id).status, "archived");
  assert.equal(app.db.getRoleSession(sTask.id).status, "active");
  assert.equal(app.db.getRoleSession(sBar.id).status, "active");
  assert.equal(app.db.getRoleSession(sSched.id).status, "active");
  assert.equal(app.db.getRoleSession(defaultRoleSessionId("ceo")).status, "active");

  // Unarchive preserves provider_session_id seamlessly
  const reopened = orch.updateRoleTopicSession("ceo", sIdle.id, { status: "active" });
  assert.equal(reopened.status, "active");
  assert.equal(reopened.provider_session_id, "prov-" + sIdle.id);

  // Multi-session role-metrics aggregation across 2 Codex provider_session_ids owned by ceo in role_sessions
  const codexDir = path.join(dir, "mock-codex-home");
  const sessDir = path.join(codexDir, "sessions", "2026", "12", "10");
  fs.mkdirSync(sessDir, { recursive: true });
  const uuidA = "11111111-1111-4111-8111-111111111111";
  const uuidB = "22222222-2222-4222-8222-222222222222";
  app.db.updateRoleSession(sIdle.id, { runtime: "codex", providerSessionId: uuidA });
  app.db.updateRoleSession(sTask.id, { runtime: "codex", providerSessionId: uuidB });
  const writeRollout = (id, input, cached, output) => {
    fs.writeFileSync(
      path.join(sessDir, `rollout-2026-12-10-${id}.jsonl`),
      JSON.stringify({
        timestamp: "2026-12-10T05:00:00.000Z",
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } },
      }) + "\n"
    );
  };
  writeRollout(uuidA, 1000, 400, 120);
  writeRollout(uuidB, 2000, 500, 230);

  const metricsSvc = createRoleMetricsService({ db: app.db, registry: app.registry, codexDir, agyDir: path.join(dir, "no-agy") });
  const metrics = await metricsSvc.getMetrics(true);
  assert.equal(metrics.byRole.ceo.sessions, 2);
  assert.equal(metrics.byRole.ceo.uncachedInputTokens, (1000 - 400) + (2000 - 500));
  assert.equal(metrics.byRole.ceo.cacheReadTokens, 400 + 500);
  assert.equal(metrics.byRole.ceo.outputTokens, 120 + 230);
});

test("7. Phase 2 UI: overview/topic badges, archived read-only & unarchive, SSE routing, and Live Strip single-topic abort", async () => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevStore = {
    employees: store.employees,
    decisions: store.decisions,
    ceoSessions: store.ceoSessions,
    ceoArchivedSessions: store.ceoArchivedSessions,
    ceoShowArchived: store.ceoShowArchived,
    ceoViewMode: store.ceoViewMode,
    ceoViewInitialized: store.ceoViewInitialized,
    selectedCeoSessionId: store.selectedCeoSessionId,
    ceoMessages: store.ceoMessages,
    ceoMessagesHasMore: store.ceoMessagesHasMore,
    ceoUnreadSessions: store.ceoUnreadSessions,
    ceoDrafts: store.ceoDrafts,
    ceoDraft: store.ceoDraft,
    liveStripExpanded: store.liveStripExpanded,
    liveTurns: store.liveTurns,
    chatAttachments: store.chatAttachments,
    selectedRoleId: store.selectedRoleId,
    activeTab: store.activeTab,
  };

  const makeEl = (id = "") => ({
    id,
    innerHTML: "",
    textContent: "",
    value: "",
    disabled: false,
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 100,
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    onclick: null,
    oninput: null,
    onkeydown: null,
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => ({ before() {} }),
    contains: () => false,
    remove() {},
    focus() {},
  });
  const els = new Map();
  for (const id of [
    "mainBody", "ceoTopicBarBox", "ceoTrippedBannerBox", "chatList", "inlineLiveTurn",
    "liveStripBox", "ceoInput", "btnSendCeo", "btnClearChat", "btnPickImage",
    "btnUnarchiveTopic", "btnLoadOlderMessages",
  ]) {
    els.set(id, makeEl(id));
  }
  const abortButtons = [];
  els.get("liveStripBox").querySelectorAll = (sel) => (sel === ".btn-live-abort" ? abortButtons : []);
  const inlineBox = els.get("inlineLiveTurn");
  const inlineDetails = { open: false, ontoggle: null };
  const inlineSummary = { textContent: "" };
  const inlineOl = { dataset: {}, innerHTML: "" };
  const inlineReply = { hidden: true, _rendered: null, firstElementChild: { innerHTML: "" } };
  inlineBox.querySelector = (sel) =>
    sel === "details" ? inlineDetails : sel === "summary" ? inlineSummary : sel === "ol" ? inlineOl : sel === ".inline-reply" ? inlineReply : null;
  els.get("chatList").dataset = { role: "ceo" };
  els.get("chatList").insertBefore = () => {};
  els.get("chatList").lastElementChild = inlineBox;

  globalThis.document = {
    activeElement: null,
    body: {},
    getElementById: (id) => els.get(id) || null,
    createElement: (tag) => makeEl(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const fetchCalls = [];
  globalThis.fetch = async (url, opts = {}) => {
    fetchCalls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    if (url.startsWith("/api/roles/ceo/abort")) {
      return { ok: true, status: 200, json: async () => ({ aborted: true }) };
    }
    if (url.startsWith("/api/roles/ceo/sessions/sess-topic-1") && opts.method === "PATCH") {
      const nextStatus = JSON.parse(opts.body).status;
      return { ok: true, status: 200, json: async () => ({ ok: true, session: { id: "sess-topic-1", title: "多节点性能压测", kind: "topic", status: nextStatus } }) };
    }
    if (url.startsWith("/api/roles/ceo/sessions")) {
      const isArchivedNow = fetchCalls.some((c) => c.method === "PATCH" && c.body?.status === "archived") &&
        !fetchCalls.some((c) => c.method === "PATCH" && c.body?.status === "active");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          roleId: "ceo",
          sessions: [
            { id: "sess-default-ceo", title: "默认会话", kind: "default", status: "active" },
            { id: "sess-topic-1", title: "多节点性能压测", kind: "topic", status: isArchivedNow ? "archived" : "active" },
          ],
        }),
      };
    }
    if (url === "/api/state?view=lite") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          view: "lite",
          company: { name: "HQ", autonomyEnabled: true },
          stats: {},
          decisions: [],
          employees: [{ id: "ceo", name: "CEO", state: { status: "idle" } }],
          ceoSessions: [{ id: "sess-default-ceo", title: "默认会话", kind: "default", status: "active" }],
          ceoMessages: [
            { id: 1, sender: "owner", kind: "chat", session_id: "sess-default-ceo", content: "默认消息" },
            { id: 2, sender: "ceo", kind: "chat", session_id: "sess-archived-leak", content: "归档话题旧消息不应渗回" },
          ],
          ceoMessagesHasMore: false,
        }),
      };
    }
    if (url.startsWith("/api/ceo/messages")) {
      const isDefault = url.includes("sessionId=sess-default-ceo");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          messages: isDefault
            ? [{ id: 1, sender: "owner", kind: "chat", session_id: "sess-default-ceo", content: "默认消息", created_at: "2026-12-10T09:00:00Z" }]
            : [{ id: 101, sender: "ceo", kind: "report", session_id: "sess-topic-1", session_title: "多节点性能压测", content: "阶段进度", created_at: "2026-12-10T10:00:00Z" }],
          hasMore: false,
        }),
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    // 1) SSE ceo_message view routing
    assert.equal(ceoMessageMatchesView({ kind: "report", session_id: "sess-topic-1" }, { mode: "overview" }), true);
    assert.equal(ceoMessageMatchesView({ kind: "chat", session_id: "sess-topic-1" }, { mode: "overview" }), false);
    assert.equal(ceoMessageMatchesView({ kind: "chat", session_id: "sess-topic-1" }, { mode: "topic", sessionId: "sess-topic-1" }), true);
    assert.equal(ceoMessageMatchesView({ kind: "chat", session_id: "sess-topic-2" }, { mode: "topic", sessionId: "sess-topic-1" }), false);
    assert.equal(ceoMessageMatchesView({ kind: "chat", session_id: null }, { mode: "topic", sessionId: "sess-default-ceo" }), true);

    // 2) Live Strip per-topic rendering + single-topic abort payload
    store.liveStripExpanded = true;
    store.ceoSessions = [
      { id: "sess-default-ceo", title: "默认会话", kind: "default", status: "active", runtimeStatus: "idle" },
      { id: "sess-topic-1", title: "多节点性能压测", kind: "topic", status: "active", runtimeStatus: "working" },
      { id: "sess-topic-2", title: "多会话架构设计", kind: "topic", status: "active", runtimeStatus: "working" },
    ];
    store.ceoArchivedSessions = [{ id: "sess-old", title: "历史已归档话题", kind: "topic", status: "archived" }];
    store.employees = [
      {
        id: "ceo",
        name: "CEO",
        avatar: "👑",
        state: { status: "working", currentActivity: "并行推进中", activeCount: 2, queuedCount: 0, activeStartedAt: new Date(Date.now() - 90_000).toISOString() },
        activeSessions: [
          { id: "sess-topic-1", title: "多节点性能压测", kind: "topic", status: "active", runtimeStatus: "working", activeActivity: "汇总 4P 吞吐数据", activeStartedAt: new Date(Date.now() - 125_000).toISOString() },
          { id: "sess-topic-2", title: "多会话架构设计", kind: "topic", status: "active", runtimeStatus: "working", activeActivity: "审阅 Phase 2 方案", activeStartedAt: new Date(Date.now() - 35_000).toISOString() },
        ],
      },
    ];

    const fakeStopBtn = { dataset: { role: "ceo", session: "sess-topic-1" }, disabled: false, onclick: null };
    abortButtons.push(fakeStopBtn);
    renderLiveStrip();
    const liveHtml = els.get("liveStripBox").innerHTML;
    assert.match(liveHtml, /运行中 2/);
    assert.match(liveHtml, /CEO · 多节点性能压测/);
    assert.match(liveHtml, /CEO · 多会话架构设计/);
    assert.match(liveHtml, /data-role="ceo" data-session="sess-topic-1"/);
    assert.match(liveHtml, /data-role="ceo" data-session="sess-topic-2"/);

    await fakeStopBtn.onclick();
    const abortCall = fetchCalls.find((c) => c.url === "/api/roles/ceo/abort");
    assert.ok(abortCall, "Single-topic stop must POST /api/roles/ceo/abort");
    assert.equal(abortCall.body.sessionId, "sess-topic-1");

    // 3) Overview rendering shows clickable topic badges & disables Clear button
    store.selectedRoleId = "ceo";
    store.activeTab = "chat";
    store.ceoViewMode = "overview";
    store.decisions = [{ id: "dec-1", status: "pending", title: "是否开启 4P", context: "需要确认", options: ["开启"], sessionId: "sess-topic-1" }];
    store.ceoMessages = [{ id: 101, sender: "ceo", kind: "report", session_id: "sess-topic-1", session_title: "多节点性能压测", content: "报告完成", created_at: "2026-12-10T10:00:00Z" }];
    renderCeoChat(els.get("mainBody"));
    assert.match(els.get("ceoTopicBarBox").innerHTML, /📊 总汇报/);
    assert.match(els.get("ceoTopicBarBox").innerHTML, /多节点性能压测/);
    assert.match(els.get("ceoTopicBarBox").innerHTML, /已归档 \(1\)/);
    assert.match(els.get("mainBody").innerHTML, /data-jump-session="sess-topic-1"[^>]*>\[多节点性能压测\]/);
    assert.match(els.get("mainBody").innerHTML, /id="btnClearChat"[^>]*disabled/);

    // 4) Archived topic read-only banner + disabled composer + disabled Clear button
    store.ceoViewMode = "topic";
    store.selectedCeoSessionId = "sess-old";
    renderCeoChat(els.get("mainBody"));
    assert.match(els.get("mainBody").innerHTML, /id="archivedTopicBanner"/);
    assert.match(els.get("mainBody").innerHTML, /id="btnUnarchiveTopic"/);
    assert.match(els.get("mainBody").innerHTML, /id="ceoInput"[^>]*disabled/);
    assert.match(els.get("mainBody").innerHTML, /id="btnClearChat"[^>]*disabled/);

    // 5) switchCeoView / archiveCeoTopic / unarchiveCeoTopic HTTP round-trips
    await switchCeoView({ mode: "overview" });
    assert.ok(fetchCalls.some((c) => c.url.includes("/api/ceo/messages?view=overview")));
    await archiveCeoTopic("sess-topic-1");
    assert.ok(fetchCalls.some((c) => c.url === "/api/roles/ceo/sessions/sess-topic-1" && c.method === "PATCH" && c.body.status === "archived"));
    await unarchiveCeoTopic("sess-topic-1");
    assert.ok(fetchCalls.some((c) => c.url === "/api/roles/ceo/sessions/sess-topic-1" && c.method === "PATCH" && c.body.status === "active"));

    // 6) Default session isolation after archiving last topic: loadState fetches scoped default session messages
    //    and btnLoadOlderMessages passes sessionId=sess-default-ceo even with only 1 default session!
    store.ceoViewInitialized = false;
    store.ceoMessages = [];
    await loadState();
    assert.equal(store.ceoViewMode, "topic");
    assert.equal(store.selectedCeoSessionId, "sess-default-ceo");
    assert.ok(store.ceoMessages.every((m) => m.session_id === "sess-default-ceo"), "Archived topic messages must not leak into default session");
    store.ceoMessagesHasMore = true;
    renderCeoChat(els.get("mainBody"));
    await els.get("btnLoadOlderMessages").onclick();
    assert.ok(
      fetchCalls.some((c) => c.url === "/api/ceo/messages?sessionId=sess-default-ceo&beforeId=1&limit=20"),
      "Loading older messages in CEO default topic must pass sessionId"
    );

    // 7) CEO liveTurns & chatAttachments isolation across topics
    store.liveTurns = Object.create(null);
    store.chatAttachments = Object.create(null);
    store.ceoSessions = [
      { id: "sess-default-ceo", title: "默认会话", kind: "default", status: "active" },
      { id: "sess-topic-1", title: "多节点性能压测", kind: "topic", status: "active", activeRunId: "run-topic-1" },
      { id: "sess-topic-2", title: "多会话架构设计", kind: "topic", status: "active", activeRunId: null },
    ];
    recordLiveEvent({ roleId: "ceo", sessionId: "sess-topic-1", runId: "run-topic-1", taskId: "t1", id: 1, type: "tool_start", summary: "run bench", ts: "2026-12-10T10:00:00Z" });
    recordLiveEvent({ roleId: "ceo", sessionId: "sess-topic-1", runId: "run-topic-1", taskId: "t1", id: 2, type: "message", summary: "streaming", payload: { text: "Topic 1 流式回复" }, ts: "2026-12-10T10:00:01Z" });
    assert.ok(store.liveTurns[liveTurnKey("ceo", "sess-topic-1")]);
    assert.equal(store.liveTurns[liveTurnKey("ceo", "sess-topic-2")], undefined);

    store.ceoViewMode = "topic";
    store.selectedCeoSessionId = "sess-topic-1";
    renderInlineLiveTurn("ceo");
    assert.equal(inlineBox.hidden, false);
    assert.equal(inlineReply.hidden, false);
    assert.match(inlineReply.firstElementChild.innerHTML, /Topic 1 流式回复/);

    // Switching to Topic 2 hides Topic 1's live turn completely
    store.selectedCeoSessionId = "sess-topic-2";
    renderInlineLiveTurn("ceo");
    assert.equal(inlineBox.hidden, true);

    // Switching to Overview hides inline live turn
    store.ceoViewMode = "overview";
    renderInlineLiveTurn("ceo");
    assert.equal(inlineBox.hidden, true);

    // restoreLiveTurn buckets CEO runs by session_id
    restoreLiveTurn("ceo", {
      runs: [{ id: "run-topic-2", task_id: "t2", session_id: "sess-topic-2", status: "running" }],
      events: [{ id: 10, run_id: "run-topic-2", event_type: "thinking", summary: "Topic 2 thinking", payload_json: "{}", created_at: "2026-12-10T10:01:00Z" }],
    }, { activeRunId: "run-topic-1" });
    assert.equal(store.liveTurns[liveTurnKey("ceo", "sess-topic-2")]?.runId, "run-topic-2");

    // chatAttachments bucketed by CEO topic sessionId (image in Topic 1 does not leak to Topic 2)
    const k1 = chatAttachmentKey("ceo", "sess-topic-1");
    const k2 = chatAttachmentKey("ceo", "sess-topic-2");
    assert.notEqual(k1, k2);
    store.chatAttachments[k1] = { images: [{ path: "/tmp/a.png", url: "/api/files/raw?path=%2Ftmp%2Fa.png" }], uploading: 0, sending: false };
    store.ceoViewMode = "topic";
    store.selectedCeoSessionId = "sess-topic-2";
    assert.equal(chatAttachmentKey("ceo"), k2);
    assert.equal((store.chatAttachments[chatAttachmentKey("ceo")]?.images || []).length, 0);

    // 8) Topic-switch race isolation: stale send() & in-flight pagination bound to renderedViewMode/renderedSessionId
    store.ceoViewMode = "topic";
    store.selectedCeoSessionId = "sess-topic-1";
    store.ceoMessages = [{ id: 50, sender: "owner", kind: "chat", session_id: "sess-topic-1", content: "Topic 1 msg" }];
    store.ceoMessagesHasMore = true;
    renderCeoChat(els.get("mainBody"));
    const staleSend = els.get("btnSendCeo").onclick;
    els.get("ceoInput").value = "准备发往话题1的消息";

    // Simulate user switching to Topic 2 BEFORE stale send executes -> must abort without POST /api/ceo/chat!
    const chatCountBefore = fetchCalls.filter((c) => c.url === "/api/ceo/chat").length;
    store.selectedCeoSessionId = "sess-topic-2";
    store.ceoMessages = [{ id: 60, sender: "owner", kind: "chat", session_id: "sess-topic-2", content: "Topic 2 msg" }];
    await staleSend();
    assert.equal(fetchCalls.filter((c) => c.url === "/api/ceo/chat").length, chatCountBefore, "Stale send after topic switch must NOT post");

    // Simulate in-flight pagination started in Topic 1 resolving AFTER switching to Topic 2 -> must NOT overwrite Topic 2!
    store.selectedCeoSessionId = "sess-topic-1";
    store.ceoMessages = [{ id: 50, sender: "owner", kind: "chat", session_id: "sess-topic-1", content: "Topic 1 msg" }];
    store.ceoMessagesHasMore = true;
    renderCeoChat(els.get("mainBody"));
    const deferredOlder = Promise.withResolvers();
    const prevMockFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (url.includes("beforeId=50")) return deferredOlder.promise;
      return prevMockFetch(url);
    };
    const pendingOlder = els.get("btnLoadOlderMessages").onclick();
    store.selectedCeoSessionId = "sess-topic-2";
    store.ceoMessages = [{ id: 60, sender: "owner", kind: "chat", session_id: "sess-topic-2", content: "Topic 2 msg" }];
    deferredOlder.resolve({
      ok: true,
      status: 200,
      json: async () => ({ messages: [{ id: 40, sender: "ceo", kind: "chat", session_id: "sess-topic-1", content: "Stale Topic 1 older" }], hasMore: false }),
    });
    await pendingOlder;
    globalThis.fetch = prevMockFetch;
    assert.deepEqual(store.ceoMessages.map((m) => m.id), [60], "Stale pagination from Topic 1 must NOT pollute Topic 2 messages");

    // 9) Rapid A -> B -> A topic switch does NOT overwrite B's draft with A's stale input value
    store.ceoDrafts = Object.create(null);
    store.ceoDrafts["sess-topic-2"] = "Topic 2 原草稿";
    store.ceoViewMode = "topic";
    store.selectedCeoSessionId = "sess-topic-1";
    renderCeoChat(els.get("mainBody"));
    els.get("ceoInput").value = "Topic 1 新草稿";
    els.get("ceoInput").oninput();
    const slowSwitchB = Promise.withResolvers();
    const savedFetchForDraft = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (url.includes("sessionId=sess-topic-2")) return slowSwitchB.promise;
      return savedFetchForDraft(url, opts);
    };
    const pB = switchCeoView({ mode: "topic", sessionId: "sess-topic-2" });
    // Before B finishes loading (DOM ceoInput still holds "Topic 1 新草稿"), switch immediately back to A!
    await switchCeoView({ mode: "topic", sessionId: "sess-topic-1" });
    slowSwitchB.resolve({ ok: true, status: 200, json: async () => ({ messages: [], hasMore: false }) });
    await pB;
    globalThis.fetch = savedFetchForDraft;
    assert.equal(store.ceoDrafts["sess-topic-2"], "Topic 2 原草稿", "Fast A->B->A switch must NOT clobber B's draft with A's input");
    assert.equal(store.ceoDrafts["sess-topic-1"], "Topic 1 新草稿", "Topic 1 draft must remain intact");

    // 9b) Hard-reload save/restore preserves topic-scoped drafts without leaking into overview
    const memStorage = new Map();
    const fakeStorage = {
      getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
      setItem: (k, v) => memStorage.set(k, v),
      removeItem: (k) => memStorage.delete(k),
    };
    store.selectedRoleId = "ceo";
    store.ceoViewMode = "topic";
    store.selectedCeoSessionId = "sess-topic-1";
    els.get("ceoInput").value = "硬刷新保话题1草稿";
    reloadPagePreservingDraft({ storage: fakeStorage, loc: { reload() {} } });
    store.ceoDrafts = Object.create(null);
    store.ceoDraft = "";
    store.ceoViewMode = "overview";
    store.selectedCeoSessionId = "sess-default-ceo";
    restoreCeoDraftFromSession(fakeStorage);
    assert.equal(store.ceoViewMode, "topic");
    assert.equal(store.selectedCeoSessionId, "sess-topic-1");
    assert.equal(store.ceoDrafts["sess-topic-1"], "硬刷新保话题1草稿");
    // Overview must NOT inherit Topic 1's draft via store.ceoDraft fallback
    store.ceoViewMode = "overview";
    renderCeoChat(els.get("mainBody"));
    assert.equal(els.get("ceoInput").value, "", "Overview input must NOT inherit Topic 1's draft");

    // 10) Non-CEO btnClearChat mutates room in-place so view redraws and subsequent send works immediately
    const prevWin = globalThis.window;
    globalThis.window = { confirm: () => true };
    const leadRoom = { messages: [{ id: 1, sender: "owner", content: "old" }], hasMore: true, draft: "", loaded: true };
    store.roleMessages.lead = leadRoom;
    store.employees = [...store.employees, { id: "lead", name: "Lead", state: { status: "idle" } }];
    store.selectedRoleId = "lead";
    store.activeTab = "chat";
    const savedFetchLead = globalThis.fetch;
    const leadCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      leadCalls.push(url);
      if (url === "/api/roles/lead/clear" || url === "/api/roles/lead/chat") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return savedFetchLead(url, opts);
    };
    try {
      renderCeoChat(els.get("mainBody"), { roleId: "lead" });
      await els.get("btnClearChat").onclick();
      assert.equal(store.roleMessages.lead, leadRoom, "Non-CEO clear must preserve room object identity");
      assert.equal(leadRoom.messages.length, 0);
      assert.equal(leadRoom.hasMore, false);
      els.get("ceoInput").value = "清空后继续发消息";
      await els.get("btnSendCeo").onclick();
      assert.deepEqual(leadCalls, ["/api/roles/lead/clear", "/api/roles/lead/chat"]);
    } finally {
      globalThis.fetch = savedFetchLead;
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
      delete store.roleMessages.lead;
    }
  } finally {
    Object.assign(store, prevStore);
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test("8. Cut 1 (Plan A): same default session serializes consecutive stateful owner_chat turns while distinct topic sessions run concurrently", async (t) => {
  const { orch, file, readRuns, release } = await createMultiSessionFixture(t);
  const topicB = orch.createRoleTopicSession("ceo", { title: "并行话题B" });

  // Two consecutive stateful owner_chat turns on the SAME default CEO session (Codex: no L1 soft inject)
  const first = orch.executeRoleRun({ roleId: "ceo", triggerType: "owner_chat", prompt: "def1 __GATE:def1__" });
  await until(() => fs.existsSync(file("entered-def1")));

  const second = orch.executeRoleRun({ roleId: "ceo", triggerType: "owner_chat", prompt: "def2 __GATE:def2__" });
  // Meanwhile a DIFFERENT topic session on CEO runs concurrently!
  const sibling = orch.executeRoleRun({ roleId: "ceo", sessionId: topicB.id, triggerType: "owner_chat", prompt: "sib __GATE:sibB__" });
  await until(() => fs.existsSync(file("entered-sibB")));

  // 2nd default-session turn MUST stay queued (zero implicit stateless overflow!)
  assert.equal(fs.existsSync(file("entered-def2")), false, "Second stateful turn on same default session must queue, never overflow");
  assert.deepEqual([orch.getEmployeeState("ceo").activeCount, orch.getEmployeeState("ceo").queuedCount], [2, 1]);

  release("sibB");
  await sibling;

  release("def1");
  await first;
  await until(() => fs.existsSync(file("entered-def2")));
  release("def2");
  await second;

  const ends = readRuns().filter((r) => r.event === "end" && r.sess === defaultRoleSessionId("ceo"));
  assert.equal(ends.length, 2);
  assert.ok(ends[0].end <= ends[1].start, "Two turns on same default session must never overlap");
});

test("9. Cut 2: L1 soft-inject cwd check aligns with resolvedSession.cwd (hits when omitted, skips on explicit different cwd)", async (t) => {
  const { app, orch, file } = await createMultiSessionFixture(t);
  // Switch CEO to mock runtime (which exposes a real supportsSoftInject live channel)
  app.registry.saveRole({ ...app.registry.get("ceo"), runtime: "mock", model: "mock-1" });

  const taskSubDir = file("subtask-workspace");
  const otherDir = file("other-workspace");
  fs.mkdirSync(taskSubDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });

  const topic = orch.createRoleTopicSession("ceo", { title: "子目录软注入话题", cwd: taskSubDir });

  // Host turn starts in resolvedSession.cwd (taskSubDir)
  const hostPromise = orch.executeRoleRun({
    roleId: "ceo",
    sessionId: topic.id,
    triggerType: "owner_chat",
    prompt: "__SIMULATE_SLOW_MS:5000__",
  }).catch((err) => err.code);
  await until(() => orch.activeSessionChannels.has(topic.id));
  const hostLive = orch.activeSessionChannels.get(topic.id);

  // Follow-up owner_chat WITHOUT explicit cwd -> inherits topic.cwd (taskSubDir) -> MUST hit L1 soft inject!
  const hitRes = await orch.executeRoleRun({
    roleId: "ceo",
    sessionId: topic.id,
    triggerType: "owner_chat",
    prompt: "追问补充",
  });
  assert.equal(hitRes.softInjected, true, "Omitted cwd must align with resolvedSession.cwd and hit L1 soft inject");
  assert.equal(hitRes.runId, hostLive.runId);

  // Follow-up owner_chat WITH explicit DIFFERENT cwd -> MUST NOT soft-inject into host running in taskSubDir!
  const missPromise = orch.executeRoleRun({
    roleId: "ceo",
    sessionId: topic.id,
    triggerType: "owner_chat",
    cwd: otherDir,
    prompt: "换目录消息",
  });
  await delay(50);
  assert.equal(orch.getEmployeeState("ceo").queuedCount, 1, "Explicit different cwd must bypass L1 soft inject and queue cleanly");

  orch.abortRoleRun("ceo", { sessionId: topic.id });
  assert.equal(await hostPromise, "ABORTED");
  const missRes = await missPromise;
  assert.ok(!missRes.softInjected, "Explicit different cwd must run as its own turn, not soft-injected");
  assert.notEqual(missRes.runId, hostLive.runId);
});

test("10. Cut 3: CEO owner_chat slow notice, co report --progress preservation vs formal report dedup, and concurrent topic state isolation", async (t) => {
  const { app, orch, cli } = await createMultiSessionFixture(t);
  app.registry.saveRole({ ...app.registry.get("ceo"), runtime: "mock", model: "mock-1" });
  app.registry.saveRole({ ...app.registry.get("lead"), runtime: "mock", model: "mock-1" });

  const sseSlowNotices = [];
  orch.on("sse", (ev) => {
    if (ev.type === "run_event" && ev.data?.payload?.kind === "ceo_owner_chat_slow_notice") {
      sseSlowNotices.push(ev.data);
    }
  });

  // 1) CEO owner_chat exceeding threshold -> emits exactly 1 lightweight status event, zero live.inject(), zero fake chat message
  const t1 = app.db.createTask({ id: "t-ceo-slow-1", title: "慢响应验证", description: "slow", createdBy: "owner", assignedTo: "ceo" });
  const msgCountBefore = app.db.listMessages("ceo", 50).length;
  let injectCalled = 0;
  const run1 = orch.executeRoleRun({
    roleId: "ceo",
    taskId: t1.id,
    triggerType: "owner_chat",
    ownerChatSlowNoticeMs: 60,
    prompt: "__SIMULATE_SLOW_MS:260__",
  });
  await until(() => orch.activeLiveChannels.has("ceo"));
  const ch = orch.activeLiveChannels.get("ceo");
  const origInject = ch.inject.bind(ch);
  ch.inject = (...args) => { injectCalled++; return origInject(...args); };

  const out1 = await run1;
  assert.equal(injectCalled, 0, "Slow notice must NEVER call live.inject()");
  assert.equal(app.db.listMessages("ceo", 50).length, msgCountBefore, "Slow notice must NEVER insert fake CEO chat message");
  const dbSlow1 = app.db.listRunTraceEvents(out1.runId, 50).filter((e) => e.summary.includes("本轮已处理超过 2 分钟"));
  assert.equal(dbSlow1.length, 1, "Must persist exactly one lightweight status run_event");
  assert.equal(sseSlowNotices.length, 1);

  // 2) Real sendOwnerMessageToCeo + mid-turn real CLI `co report --progress` -> skips 120s slow notice AND preserves final reply (2 CEO msgs, excluded from overview)
  app.configStore.saveConfig({ ceoOwnerChatSlowNoticeSec: 0.15 });
  const topicProg = orch.createRoleTopicSession("ceo", { title: "短回执话题" });
  const progChat = orch.sendOwnerMessageToCeo("__SIMULATE_SLOW_MS:260__ 核查中", { sessionId: topicProg.id });
  await until(() => orch.activeSessionChannels.has(topicProg.id));
  const progTaskId = orch.activeSessionChannels.get(topicProg.id).taskId;
  const progCliOut = await cli(["report", "正在核查日志，稍后给完整结论。", "--progress"], {
    caller: "ceo", sessionId: topicProg.id, taskId: progTaskId,
  });
  assert.match(progCliOut, /已向老板推送阶段短回执/);
  const progOut = await progChat;
  const progCeoMsgs = app.db.listMessages("ceo", { sessionId: topicProg.id, limit: 20 })
    .filter((m) => m.sender === "ceo" && m.task_id === progOut.task.id);
  assert.equal(progCeoMsgs.length, 2, "co report --progress must NOT swallow the final CEO reply");
  assert.ok(progCeoMsgs.every((m) => m.kind === "chat"), "progress receipt and final reply stay kind=chat (not formal overview report)");
  assert.equal(app.db.listMessages("ceo", { view: "overview", limit: 50 }).some((m) => m.task_id === progOut.task.id), false);
  const progRun = app.db.listRunsByTask(progOut.task.id)[0];
  assert.equal(app.db.listRunTraceEvents(progRun.id, 50).filter((e) => e.summary.includes("本轮已处理超过 2 分钟")).length, 0);

  // 3) Real sendOwnerMessageToCeo + formal `co report` (without --progress) -> preserves T10-25 single-message dedup & skips slow notice
  const topicFormal = orch.createRoleTopicSession("ceo", { title: "正式汇报话题" });
  const formalChat = orch.sendOwnerMessageToCeo("__SIMULATE_SLOW_MS:220__ 正式总结", { sessionId: topicFormal.id });
  await until(() => orch.activeSessionChannels.has(topicFormal.id));
  const formalTaskId = orch.activeSessionChannels.get(topicFormal.id).taskId;
  orch.publishCeoReport({ content: "正式结论：全部指标已达标。", taskId: formalTaskId, sessionId: topicFormal.id });
  const formalOut = await formalChat;
  const formalCeoMsgs = app.db.listMessages("ceo", { sessionId: topicFormal.id, limit: 20 })
    .filter((m) => m.sender === "ceo" && m.task_id === formalOut.task.id);
  assert.equal(formalCeoMsgs.length, 1, "Formal co report without --progress must preserve single-message dedup");
  assert.equal(formalCeoMsgs[0].kind, "report");
  const formalRun = app.db.listRunsByTask(formalOut.task.id)[0];
  assert.equal(app.db.listRunTraceEvents(formalRun.id, 50).filter((e) => e.summary.includes("本轮已处理超过 2 分钟")).length, 0);
  app.configStore.saveConfig({ ceoOwnerChatSlowNoticeSec: 120 });

  // 4) Concurrent Topic A slow notice must NOT overwrite employeeState when activeRunId has already moved to Topic B
  const topicA = orch.createRoleTopicSession("ceo", { title: "并发慢话题A" });
  const topicB = orch.createRoleTopicSession("ceo", { title: "并发快话题B" });
  const runA = orch.executeRoleRun({
    roleId: "ceo",
    sessionId: topicA.id,
    triggerType: "owner_chat",
    ownerChatSlowNoticeMs: 90,
    prompt: "__SIMULATE_SLOW_MS:260__",
  });
  await until(() => orch.activeSessionChannels.has(topicA.id));
  const runB = orch.executeRoleRun({
    roleId: "ceo",
    sessionId: topicB.id,
    triggerType: "owner_chat",
    ownerChatSlowNoticeMs: 0,
    prompt: "__SIMULATE_SLOW_MS:260__",
  });
  await until(() => orch.activeSessionChannels.has(topicB.id));
  const runBId = orch.activeSessionChannels.get(topicB.id).runId;
  assert.equal(orch.getEmployeeState("ceo").activeRunId, runBId);
  await until(() => sseSlowNotices.some((e) => e.sessionId === topicA.id));
  assert.equal(orch.getEmployeeState("ceo").activeRunId, runBId, "Topic A slow notice must not alter Topic B activeRunId");
  assert.doesNotMatch(orch.getEmployeeState("ceo").currentActivity, /本轮已处理超过 2 分钟/, "Topic A slow notice must not overwrite Topic B currentActivity");
  await Promise.all([runA, runB]);

  // 5) L1 soft-injected CEO owner_chat follow-up also fires 1 slow notice when slow, and skips if progress receipt sent
  const topicInj = orch.createRoleTopicSession("ceo", { title: "软注入慢提示话题" });
  const hostInj = orch.executeRoleRun({
    roleId: "ceo",
    sessionId: topicInj.id,
    triggerType: "owner_chat",
    ownerChatSlowNoticeMs: 0,
    prompt: "__SIMULATE_SLOW_MS:5000__",
  }).catch((err) => err.code);
  await until(() => orch.activeSessionChannels.has(topicInj.id));
  const liveCh = orch.activeSessionChannels.get(topicInj.id);
  const origLiveInject = liveCh.inject.bind(liveCh);
  let slowResolve;
  liveCh.inject = (content, meta) => {
    if (String(content).includes("SLOW_INJECT")) {
      return {
        accepted: true,
        promise: new Promise((resolve) => {
          slowResolve = () => resolve({ text: "INJECTED_DONE", sessionId: liveCh.sessionId });
        }),
      };
    }
    return origLiveInject(content, meta);
  };
  const injTask1 = app.db.createTask({ id: "t-inj-slow", title: "软注入慢追问", description: "d", createdBy: "owner", assignedTo: "ceo" });
  const injSlowRun = orch.executeRoleRun({
    roleId: "ceo",
    sessionId: topicInj.id,
    taskId: injTask1.id,
    triggerType: "owner_chat",
    ownerChatSlowNoticeMs: 50,
    prompt: "SLOW_INJECT 1",
  });
  await until(() => sseSlowNotices.some((e) => e.taskId === injTask1.id));
  slowResolve();
  const injRes1 = await injSlowRun;
  assert.equal(injRes1.softInjected, true);
  assert.equal(sseSlowNotices.filter((e) => e.taskId === injTask1.id).length, 1);

  const injTask2 = app.db.createTask({ id: "t-inj-prog", title: "软注入短回执跳过", description: "d", createdBy: "owner", assignedTo: "ceo" });
  orch.publishCeoReport({ content: "软注入阶段短回执。", taskId: injTask2.id, sessionId: topicInj.id, progress: true });
  const injSkipRun = orch.executeRoleRun({
    roleId: "ceo",
    sessionId: topicInj.id,
    taskId: injTask2.id,
    triggerType: "owner_chat",
    ownerChatSlowNoticeMs: 40,
    prompt: "SLOW_INJECT 2",
  });
  await delay(90);
  slowResolve();
  await injSkipRun;
  assert.equal(sseSlowNotices.filter((e) => e.taskId === injTask2.id).length, 0);
  orch.abortRoleRun("ceo", { sessionId: topicInj.id });
  assert.equal(await hostInj, "ABORTED");

  // 6) Non-CEO owner_chat AND CEO non-owner_chat (delegation) -> NEVER trigger slow notice!
  const outLead = await orch.executeRoleRun({
    roleId: "lead",
    triggerType: "owner_chat",
    ownerChatSlowNoticeMs: 30,
    prompt: "__SIMULATE_SLOW_MS:120__",
  });
  const outCeoDel = await orch.executeRoleRun({
    roleId: "ceo",
    triggerType: "delegation",
    ownerChatSlowNoticeMs: 30,
    prompt: "__SIMULATE_SLOW_MS:120__",
  });
  assert.equal(app.db.listRunTraceEvents(outLead.runId, 50).filter((e) => e.summary.includes("本轮已处理超过 2 分钟")).length, 0);
  assert.equal(app.db.listRunTraceEvents(outCeoDel.runId, 50).filter((e) => e.summary.includes("本轮已处理超过 2 分钟")).length, 0);
  assert.equal(sseSlowNotices.length, 3);
});

test("11. P0 Indexer incident e2e: co ask --async ceo from subordinate child topic & single-session parentTaskId routes back to originating CEO topic A", async (t) => {
  const { app, orch, api, cli, readRuns } = await createMultiSessionFixture(t);
  app.registry.saveRole({
    id: "dev",
    name: "Single-Session Dev",
    tier: 3,
    reportsTo: "ceo",
    runtime: "codex",
    model: "gpt-6.3-astra",
    maxConcurrency: 1,
  });

  // CEO creates topic A ("Indexer 算子优化") and delegates to multi-session lead -> auto-opens child topic B
  const topicA = orch.createRoleTopicSession("ceo", { title: "Indexer 算子优化" });
  const delLead = await orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead",
    title: "第一波 Indexer 算子调研",
    description: "排查算子瓶颈",
    callerSessionId: topicA.id,
    async: false,
  });
  const childTopicB = delLead.targetSessionId;
  assert.notEqual(childTopicB, defaultRoleSessionId("lead"));

  // Simulate multi-turn later in childTopicB: lead calls `co ask --async ceo` WITHOUT parentTaskId (exact Indexer incident)
  const askOut = await cli(["ask", "ceo", "Indexer 第一波实测：带宽提升 22%，建议推进第二波。", "--async"], {
    caller: "lead",
    sessionId: childTopicB,
  });
  const collabId = askOut.match(/(collab-[a-z0-9-]+)/i)[1];
  await orch.waitForDrain();

  const collabTask = app.db.getTask(collabId);
  assert.equal(collabTask.caller_session_id, childTopicB);
  assert.equal(collabTask.target_session_id, topicA.id, "co ask from child topic B must resolve back to CEO topic A");

  const ceoAskRun = readRuns().find((r) => r.event === "start" && r.role === "ceo" && r.task === collabId);
  assert.ok(ceoAskRun, "CEO must execute peer_ask run");
  assert.equal(ceoAskRun.sess, topicA.id, "CEO peer_ask must run in topic A, NEVER sess-default-ceo");

  // CEO publishes report for that peer_ask task -> strictly lands in topic A, invisible in sess-default-ceo
  await cli(["report", "Indexer 第一波已完成：带宽提升 22%，正推进第二波优化。", "--title", "Indexer 第一波汇报"], {
    caller: "ceo",
    sessionId: topicA.id,
    taskId: collabId,
  });
  const topicAMsgs = await api("GET", `/api/ceo/messages?sessionId=${encodeURIComponent(topicA.id)}`);
  assert.ok(topicAMsgs.data.messages.some((m) => m.kind === "report" && m.session_id === topicA.id && m.content.includes("带宽提升 22%")));
  const defaultMsgs = await api("GET", "/api/ceo/messages?sessionId=sess-default-ceo");
  assert.equal(defaultMsgs.data.messages.some((m) => m.content.includes("带宽提升 22%")), false);

  // Single-session subordinate (`dev`, maxConcurrency=1) with parentTaskId routes `co ask ceo` back to topic A
  const delDev = await orch.delegateTask({
    fromRole: "ceo",
    toRole: "dev",
    title: "单会话核对脚本",
    description: "核对测试脚本",
    callerSessionId: topicA.id,
    async: false,
  });
  assert.equal(delDev.targetSessionId, defaultRoleSessionId("dev"));

  await cli(["ask", "ceo", "单会话核对完成，附指标。"], {
    caller: "dev",
    sessionId: defaultRoleSessionId("dev"),
    taskId: delDev.taskId,
  });
  const devCollabWithParent = app.db.listTasks({ limit: 10 }).find((x) => x.created_by === "dev" && x.assigned_to === "ceo");
  assert.equal(devCollabWithParent.target_session_id, topicA.id, "Single-session subordinate with parentTaskId must route back to topic A");
  assert.equal(app.db.listRunsByTask(devCollabWithParent.id)[0].session_id, topicA.id);

  // Single-session subordinate WITHOUT parentTaskId (default session kind='default') must NOT guess wrong -> falls back to sess-default-ceo
  await cli(["ask", "ceo", "无父任务的独立询问"], {
    caller: "dev",
    sessionId: defaultRoleSessionId("dev"),
  });
  const devCollabNoParent = app.db.listTasks({ limit: 10 }).find((x) => x.created_by === "dev" && x.description.includes("无父任务的独立询问"));
  assert.equal(devCollabNoParent.target_session_id, null);
  assert.equal(app.db.listRunsByTask(devCollabNoParent.id)[0].session_id, defaultRoleSessionId("ceo"));

  // Explicit invalid / cross-role targetSessionId on /api/internal/ask returns 400
  for (const badSess of ["sess-ghost-999", childTopicB]) {
    const badRes = await api("POST", "/api/internal/ask", {
      fromRole: "lead",
      toRole: "ceo",
      message: "非法目标会话测试",
      targetSessionId: badSess,
    });
    assert.equal(badRes.status, 400, `Expected 400 for invalid ask targetSessionId=${badSess}`);
  }
});

test("12. P0 session guards: co report/decide validation & taskId derivation, urgent triage back to topic, co steer child targeting, and topic inboxHint isolation", async (t) => {
  const { app, orch, api, cli, file, readRuns, release } = await createMultiSessionFixture(t);
  const topicA = orch.createRoleTopicSession("ceo", { title: "话题A-算子" });
  const topicB = orch.createRoleTopicSession("ceo", { title: "话题B-部署" });
  const leadOtherSess = orch.createRoleTopicSession("lead", { title: "Lead私聊" });

  // 1) co report / co decide explicit invalid or cross-role sessionId -> 400
  for (const badSess of ["sess-nonexistent", leadOtherSess.id]) {
    assert.throws(
      () => orch.publishCeoReport({ content: "正文正常", sessionId: badSess }),
      { status: 400 }
    );
    assert.throws(
      () => orch.requestOwnerDecision({ title: "确认项", context: "说明", sessionId: badSess }),
      { status: 400 }
    );
    const repRes = await api("POST", "/api/ceo/report", { callerRole: "ceo", content: "正文正常", sessionId: badSess });
    assert.equal(repRes.status, 400);
    const decRes = await api("POST", "/api/decisions", { title: "确认项", context: "说明", sessionId: badSess });
    assert.equal(decRes.status, 400);
  }

  // publishCeoReport without sessionId derives from CEO task's target_session_id, else defaults to sess-default-ceo
  const ceoTaskA = app.db.createTask({
    id: "task-ceo-topic-a",
    title: "话题A任务",
    description: "desc",
    createdBy: "owner",
    assignedTo: "ceo",
    targetSessionId: topicA.id,
  });
  const derivedRep = orch.publishCeoReport({ content: "按任务反推归属话题A的正式汇报。", taskId: ceoTaskA.id });
  assert.equal(derivedRep.message.session_id, topicA.id);
  const fallbackRep = orch.publishCeoReport({ content: "无会话无任务的默认汇报。" });
  assert.equal(fallbackRep.message.session_id, defaultRoleSessionId("ceo"));
  const fallbackDec = orch.requestOwnerDecision({ title: "默认会话拍板", context: "背景说明" });
  assert.equal(fallbackDec.sessionId, defaultRoleSessionId("ceo"));
  assert.equal(
    app.db.listMessages("ceo", { sessionId: defaultRoleSessionId("ceo"), limit: 20 }).some((m) => m.kind === "decision" && m.session_id === defaultRoleSessionId("ceo")),
    true
  );

  // 2) triageCeoUrgentItem inherits originating CEO topic A and publishes alert strictly to topic A
  const subTaskFromA = await orch.delegateTask({
    fromRole: "ceo",
    toRole: "lead",
    title: "话题A紧急源任务",
    description: "压测排查",
    callerSessionId: topicA.id,
    async: false,
  });
  const leadChildA = subTaskFromA.targetSessionId;
  assert.notEqual(leadChildA, defaultRoleSessionId("lead"));

  const urgentItem = app.db.addCeoInboxItem({
    fromRole: "lead",
    taskId: subTaskFromA.taskId,
    priority: "urgent",
    title: "显存溢出告警",
    summary: "卡4 OOM，需立即止损",
  });
  const alertMsg = await orch.triageCeoUrgentItem(urgentItem);
  assert.ok(alertMsg, "Urgent triage should publish alert");
  assert.equal(alertMsg.session_id, topicA.id, "Urgent alert must land strictly in originating topic A");
  assert.equal(app.db.listRunsByTask(alertMsg.task_id)[0].session_id, topicA.id);
  assert.equal(
    (await api("GET", `/api/ceo/messages?sessionId=${encodeURIComponent(topicB.id)}`)).data.messages.some((m) => m.id === alertMsg.id),
    false
  );
  assert.equal(
    (await api("GET", "/api/ceo/messages?sessionId=sess-default-ceo")).data.messages.some((m) => m.id === alertMsg.id),
    false
  );

  // 3) co steer from CEO topic A without --session targets lead's child topic A (NOT lead's default session running another job)
  const leadDefaultRun = orch.executeRoleRun({
    roleId: "lead",
    sessionId: defaultRoleSessionId("lead"),
    triggerType: "delegation",
    prompt: "__GATE:lead_default__ 独立默认会话任务",
  });
  await until(() => fs.existsSync(file("entered-lead_default")));

  const steerOut = await cli(["steer", "lead", "按话题A新参数调整"], {
    caller: "ceo",
    sessionId: topicA.id,
  });
  assert.match(steerOut, /纠偏 -> lead/);
  await until(() => readRuns().some((r) => r.event === "start" && r.role === "lead" && r.prompt.includes("按话题A新参数调整")));

  const steerRun = readRuns().find((r) => r.event === "start" && r.role === "lead" && r.prompt.includes("按话题A新参数调整"));
  assert.ok(steerRun, "Steer run must start");
  assert.equal(steerRun.sess, leadChildA, "co steer from topic A must hit lead's child topic A, NOT sess-default-lead");
  assert.equal(
    orch.roleQueues.get("lead")?.activeSessionIds?.has(defaultRoleSessionId("lead")),
    true,
    "lead's default session run must remain untouched by topic A steer"
  );
  release("lead_default");
  await leadDefaultRun;
  await orch.waitForDrain();

  // 4) sendOwnerMessageToCeo inboxHint isolation inside non-default topic sessions
  const taskTopicA = app.db.createTask({
    id: "task-inbox-a",
    title: "A关联任务",
    description: "a",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: topicA.id,
    targetSessionId: leadChildA,
  });
  const taskTopicB = app.db.createTask({
    id: "task-inbox-b",
    title: "B关联任务",
    description: "b",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: topicB.id,
    targetSessionId: leadOtherSess.id,
  });
  app.db.addCeoInboxItem({ fromRole: "lead", taskId: taskTopicA.id, priority: "routine", title: "ONLY_IN_TOPIC_A_HINT", summary: "a" });
  app.db.addCeoInboxItem({ fromRole: "lead", taskId: taskTopicB.id, priority: "routine", title: "ONLY_IN_TOPIC_B_HINT", summary: "b" });
  app.db.addCeoInboxItem({ fromRole: "system", taskId: null, priority: "routine", title: "GLOBAL_UNBOUND_HINT", summary: "g" });

  await orch.sendOwnerMessageToCeo("请看话题A当前状态", { sessionId: topicA.id });
  const topicAChatRun = readRuns().find((r) => r.event === "start" && r.role === "ceo" && r.sess === topicA.id && r.prompt.includes("请看话题A当前状态"));
  assert.ok(topicAChatRun);
  assert.match(topicAChatRun.prompt, /ONLY_IN_TOPIC_A_HINT/);
  assert.doesNotMatch(topicAChatRun.prompt, /ONLY_IN_TOPIC_B_HINT/, "Topic B inbox item must NOT leak into Topic A inboxHint");
  assert.doesNotMatch(topicAChatRun.prompt, /GLOBAL_UNBOUND_HINT/, "Unbound global inbox item must NOT leak into Topic A inboxHint");

  await orch.sendOwnerMessageToCeo("请看默认会话状态", { sessionId: defaultRoleSessionId("ceo") });
  const defaultChatRun = readRuns().find((r) => r.event === "start" && r.role === "ceo" && r.sess === defaultRoleSessionId("ceo") && r.prompt.includes("请看默认会话状态"));
  assert.ok(defaultChatRun);
  assert.match(defaultChatRun.prompt, /GLOBAL_UNBOUND_HINT/, "Default CEO session still sees full unread inboxHint");
});

test("13. P1-1/2/3/5 regression: shared-child ambiguity & archived non-penetration, askPeer callerSessionId dedup, liveTurnResolvers askPeer remap, and implicit steerRole 409 guard", async (t) => {
  const { app, orch, api, file, readRuns, release } = await createMultiSessionFixture(t);
  app.registry.saveRole({
    id: "dev",
    name: "Single-Session Dev",
    tier: 3,
    reportsTo: "ceo",
    runtime: "codex",
    model: "gpt-6.3-astra",
    maxConcurrency: 1,
  });

  const topicA = orch.createRoleTopicSession("ceo", { title: "话题A-源话题" });
  const topicB = orch.createRoleTopicSession("ceo", { title: "话题B-并行话题" });
  const sharedChildL = orch.createRoleTopicSession("lead", { title: "共享子话题L" });

  // --- P1-1: Shared child topic L delegated by BOTH topicA and topicB ---
  const mkDoneTask = (opts) => {
    const tsk = app.db.createTask(opts);
    return app.db.updateTask(tsk.id, { status: "done" });
  };
  const taskFromAOnL = mkDoneTask({
    id: "task-p11-a",
    title: "A派给L",
    description: "from A",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: topicA.id,
    targetSessionId: sharedChildL.id,
  });
  mkDoneTask({
    id: "task-p11-b",
    title: "B派给L",
    description: "from B",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: topicB.id,
    targetSessionId: sharedChildL.id,
  });
  assert.equal(
    app.db.findOriginatingSessionForChild(sharedChildL.id, "ceo"),
    null,
    "Shared child topic with >1 distinct caller sessions must return null instead of guessing B"
  );
  assert.equal(
    orch.resolveOriginatingSessionId({ targetRoleId: "ceo", callerSessionId: sharedChildL.id }),
    null
  );

  // Archive topicA while topicB remains active -> authoritative parent A must NOT penetrate into active topicB
  const exclusiveChildA = orch.createRoleTopicSession("lead", { title: "独占子话题A" });
  const taskExclusiveA = mkDoneTask({
    id: "task-p11-excl-a",
    title: "A独占子任务",
    description: "excl A",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: topicA.id,
    targetSessionId: exclusiveChildA.id,
  });
  assert.equal(app.db.findOriginatingSessionForChild(exclusiveChildA.id, "ceo")?.id, topicA.id);

  // Also test authoritative archived parent A MUST stop immediately and NOT penetrate to callerSessionId=onlyBChild (whose sole owner is active topicB!)
  const onlyBChild = orch.createRoleTopicSession("lead", { title: "仅B登记子话题" });
  mkDoneTask({
    id: "task-p11-only-b",
    title: "B独占任务",
    description: "b",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: topicB.id,
    targetSessionId: onlyBChild.id,
  });
  assert.equal(app.db.findOriginatingSessionForChild(onlyBChild.id, "ceo")?.id, topicB.id);

  app.db.archiveRoleSession(topicA.id);
  assert.equal(app.db.findOriginatingSessionForChild(exclusiveChildA.id, "ceo"), null, "Archived single owner must return null");
  assert.equal(
    orch.resolveOriginatingSessionId({ targetRoleId: "ceo", parentTaskId: taskFromAOnL.id, callerSessionId: sharedChildL.id }),
    null
  );
  assert.equal(
    orch.resolveOriginatingSessionId({ targetRoleId: "ceo", parentTaskId: taskExclusiveA.id, callerSessionId: onlyBChild.id }),
    null,
    "Authoritative archived parent A must stop immediately and NEVER penetrate to callerSessionId lookup (which would otherwise resolve topicB)"
  );

  // Urgent triage & askPeer from archived topicA fall back to sess-default-ceo (NEVER active topicB)
  const archivedUrgent = app.db.addCeoInboxItem({
    fromRole: "lead",
    taskId: taskFromAOnL.id,
    priority: "urgent",
    title: "归档话题A的紧急上报",
    summary: "不得穿透到活跃话题B",
  });
  const archivedAlert = await orch.triageCeoUrgentItem(archivedUrgent);
  assert.ok(archivedAlert);
  assert.equal(archivedAlert.session_id, null);
  assert.equal(app.db.listRunsByTask(archivedAlert.task_id)[0].session_id, defaultRoleSessionId("ceo"));
  assert.equal(
    (await api("GET", "/api/ceo/messages?sessionId=sess-default-ceo")).data.messages.some((m) => m.id === archivedAlert.id),
    true
  );
  assert.equal(
    (await api("GET", `/api/ceo/messages?sessionId=${encodeURIComponent(topicB.id)}`)).data.messages.some((m) => m.id === archivedAlert.id),
    false
  );

  const archivedAsk = await orch.askPeer({
    fromRole: "lead",
    toRole: "ceo",
    message: "归档话题A发起的询问",
    parentTaskId: taskExclusiveA.id,
    callerSessionId: exclusiveChildA.id,
    async: false,
  });
  assert.equal(archivedAsk.targetSessionId, null);
  assert.equal(app.db.listRunsByTask(archivedAsk.taskId)[0].session_id, defaultRoleSessionId("ceo"));

  // Reopen topicA for P1-2 / P1-3 / P1-5 tests
  app.db.unarchiveRoleSession(topicA.id);

  // --- P1-2: askPeer dedup key isolates callerSessionId while still deduplicating same-topic retry ---
  const sharedCwd = file("p12-shared-dir");
  fs.mkdirSync(sharedCwd, { recursive: true });
  const sameQuestion = "请核对同一目录下的性能基线数据";

  const askFromA1 = await orch.askPeer({
    fromRole: "ceo",
    toRole: "dev",
    message: sameQuestion,
    cwd: sharedCwd,
    callerSessionId: topicA.id,
    async: false,
  });
  const askFromB1 = await orch.askPeer({
    fromRole: "ceo",
    toRole: "dev",
    message: sameQuestion,
    cwd: sharedCwd,
    callerSessionId: topicB.id,
    async: false,
  });
  assert.equal(Boolean(askFromA1.duplicate), false);
  assert.equal(Boolean(askFromB1.duplicate), false);
  assert.notEqual(askFromA1.taskId, askFromB1.taskId, "Different CEO topics A/B must create distinct askPeer tasks");
  assert.equal(app.db.getTask(askFromA1.taskId).caller_session_id, topicA.id);
  assert.equal(app.db.getTask(askFromB1.taskId).caller_session_id, topicB.id);

  const askFromA2 = await orch.askPeer({
    fromRole: "ceo",
    toRole: "dev",
    message: sameQuestion,
    cwd: sharedCwd,
    callerSessionId: topicA.id,
    async: false,
  });
  assert.equal(askFromA2.duplicate, true, "Same-topic retry must still deduplicate");
  assert.equal(askFromA2.taskId, askFromA1.taskId);

  // --- P1-3: liveTurnResolvers remaps soft-injected turn A -> B for single-session dev askPeer ---
  const devTaskA = await orch.delegateTask({
    fromRole: "ceo",
    toRole: "dev",
    title: "单会话启动轮次A",
    description: "A启动任务",
    callerSessionId: topicA.id,
    async: false,
  });
  const devTaskB = await orch.delegateTask({
    fromRole: "ceo",
    toRole: "dev",
    title: "单会话软注入轮次B",
    description: "B软注入任务",
    callerSessionId: topicB.id,
    async: false,
  });
  orch.liveTurnResolvers.set(devTaskA.taskId, {
    runId: "run-live-dev-turn",
    getCurrentTaskId: () => devTaskB.taskId,
  });
  try {
    const liveAsk = await orch.askPeer({
      fromRole: "dev",
      toRole: "ceo",
      message: "软注入切到B轮次后回问CEO",
      callerSessionId: defaultRoleSessionId("dev"),
      parentTaskId: devTaskA.taskId,
      async: false,
    });
    assert.equal(liveAsk.targetSessionId, topicB.id, "askPeer must route back to active turn topicB, NOT initial topicA");
    assert.equal(app.db.getTask(liveAsk.taskId).parent_id, devTaskB.taskId, "collab task parent_id must record live turn taskB");
    assert.equal(app.db.listRunsByTask(liveAsk.taskId)[0].session_id, topicB.id);
  } finally {
    orch.liveTurnResolvers.delete(devTaskA.taskId);
  }

  // --- P1-5: Implicit steerRole from topicA MUST reject (409) when single-session dev default session is running/queuing topicB ---
  const devRunB1 = orch.delegateTask({
    fromRole: "ceo",
    toRole: "dev",
    title: "B在途任务1",
    description: "执行B1 __GATE:dev_b1__",
    callerSessionId: topicB.id,
    async: false,
  });
  await until(() => fs.existsSync(file("entered-dev_b1")));

  const devRunB2 = orch.delegateTask({
    fromRole: "ceo",
    toRole: "dev",
    title: "B排队任务2",
    description: "执行B2 __GATE:dev_b2__",
    callerSessionId: topicB.id,
    async: false,
  });
  await until(() => (orch.roleQueues.get("dev")?.pending.length || 0) >= 1);

  const b1Task = app.db.listTasks({ limit: 10 }).find((x) => x.title === "B在途任务1");
  const b2Task = app.db.listTasks({ limit: 10 }).find((x) => x.title === "B排队任务2");
  assert.ok(b1Task && b2Task);

  // Direct steerRole call from topicA without explicit sessionId -> 409
  assert.throws(
    () => orch.steerRole("dev", { requestedBy: "ceo", callerSessionId: topicA.id, message: "话题A越界隐式纠偏" }),
    (err) => err?.status === 409 && /其他话题/.test(err.message)
  );
  // HTTP API POST /api/roles/dev/steer from topicA without sessionId -> 409
  const steerHttpRes = await api("POST", "/api/roles/dev/steer", {
    callerRole: "ceo",
    callerSessionId: topicA.id,
    message: "话题A HTTP越界隐式纠偏",
  });
  assert.equal(steerHttpRes.status, 409);

  // Verify B's in-flight task B1 and queued task B2 remain completely intact!
  assert.equal(app.db.getTask(b1Task.id).status, "running", "Topic B's in-flight task must NOT be aborted");
  assert.equal(
    orch.roleQueues.get("dev")?.pending.some((item) => item.taskIds.includes(b2Task.id)),
    true,
    "Topic B's queued task must NOT be pruned"
  );

  // Same-topic B steer (queued) is allowed
  const sameTopicSteer = orch.steerRole("dev", {
    requestedBy: "ceo",
    callerSessionId: topicB.id,
    message: "话题B同话题排队纠偏",
    queue: true,
  });
  assert.equal(sameTopicSteer.ok, true);
  assert.equal(sameTopicSteer.sessionId, defaultRoleSessionId("dev"));

  release("dev_b1");
  release("dev_b2");
  const [resB1, resB2] = await Promise.all([devRunB1, devRunB2]);
  assert.match(resB1.text, /DONE:dev:/);
  assert.match(resB2.text, /DONE:dev:/);
  await orch.waitForDrain();
  assert.equal(app.db.getTask(b1Task.id).status, "done");
  assert.equal(app.db.getTask(b2Task.id).status, "done");

  // Explicit --session on default session still executes as requested (once idle or explicitly targeted)
  const explicitSteer = orch.steerRole("dev", {
    requestedBy: "ceo",
    callerSessionId: topicA.id,
    sessionId: defaultRoleSessionId("dev"),
    message: "显式指定默认会话纠偏",
  });
  assert.equal(explicitSteer.ok, true);
  assert.equal(explicitSteer.sessionId, defaultRoleSessionId("dev"));
  await until(() => readRuns().some((r) => r.event === "start" && r.role === "dev" && r.prompt.includes("显式指定默认会话纠偏")));
  await orch.waitForDrain();
});

test("14. P0 re-review micro-gaps: truncated deep parent chain non-penetration, no-taskId activeSessionChannels remap, and steerRole guard on taskless steers & cross-role topic tasks", async (t) => {
  const { app, orch, file, release } = await createMultiSessionFixture(t);
  app.registry.saveRole({
    id: "ops-lead",
    name: "Ops Lead",
    tier: 2,
    reportsTo: "ceo",
    runtime: "codex",
    model: "gpt-6.3-astra",
    maxConcurrency: 2,
  });
  app.registry.saveRole({
    id: "dev",
    name: "Single-Session Dev",
    tier: 3,
    reportsTo: "ops-lead",
    runtime: "codex",
    model: "gpt-6.3-astra",
    maxConcurrency: 1,
  });

  const topicA = orch.createRoleTopicSession("ceo", { title: "复审话题A" });
  const topicB = orch.createRoleTopicSession("ceo", { title: "复审话题B" });
  const onlyBChild = orch.createRoleTopicSession("lead", { title: "仅B登记子话题" });
  const mkDoneTask = (opts) => {
    const tsk = app.db.createTask(opts);
    return app.db.updateTask(tsk.id, { status: "done" });
  };
  mkDoneTask({
    id: "task-r2-only-b",
    title: "B独占任务",
    description: "b",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: topicB.id,
    targetSessionId: onlyBChild.id,
  });
  assert.equal(app.db.findOriginatingSessionForChild(onlyBChild.id, "ceo")?.id, topicB.id);

  // --- P1-1: Deep (>8 hops) chain under archived source A MUST NOT fall through to callerSessionId=onlyBChild ---
  let prevTaskId = mkDoneTask({
    id: "task-r2-root-a",
    title: "归档A根任务",
    description: "root A",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: topicA.id,
    targetSessionId: defaultRoleSessionId("lead"),
  }).id;
  for (let i = 1; i <= 9; i++) {
    prevTaskId = mkDoneTask({
      id: `task-r2-mid-${i}`,
      parentId: prevTaskId,
      title: `中间任务${i}`,
      description: `mid ${i}`,
      createdBy: "lead",
      assignedTo: "dev",
      callerSessionId: defaultRoleSessionId("lead"),
      targetSessionId: defaultRoleSessionId("dev"),
    }).id;
  }
  app.db.archiveRoleSession(topicA.id);
  assert.equal(
    orch.resolveOriginatingSessionId({
      targetRoleId: "ceo",
      parentTaskId: prevTaskId,
      callerSessionId: onlyBChild.id,
    }),
    null,
    "Truncated parent chain (>8 hops) must return null and NEVER penetrate to callerSessionId lookup (which would wrongly pick topicB)"
  );
  app.db.unarchiveRoleSession(topicA.id);

  // --- P1-3: No-taskId host (like steerRole) via activeSessionChannels resolves live task B on askPeer & publishCeoReport ---
  const devTaskB = await orch.delegateTask({
    fromRole: "ceo",
    toRole: "dev",
    title: "B派单给单会话dev",
    description: "B任务",
    callerSessionId: topicB.id,
    async: false,
  });
  const devDefSess = defaultRoleSessionId("dev");
  orch.activeSessionChannels.set(devDefSess, {
    roleId: "dev",
    roleSessionId: devDefSess,
    runId: "run-dev-steer-host",
    taskId: null,
    getCurrentTaskId: () => devTaskB.taskId,
  });
  try {
    const askNoParent = await orch.askPeer({
      fromRole: "dev",
      toRole: "ceo",
      message: "无taskId宿主切到B轮次后的询问",
      callerSessionId: devDefSess,
      parentTaskId: null,
      async: false,
    });
    assert.equal(askNoParent.targetSessionId, topicB.id, "askPeer(parentTaskId: null) must route back to topicB via activeSessionChannels");
    assert.equal(app.db.getTask(askNoParent.taskId).parent_id, devTaskB.taskId);
    assert.equal(app.db.listRunsByTask(askNoParent.taskId)[0].session_id, topicB.id);
  } finally {
    orch.activeSessionChannels.delete(devDefSess);
  }

  // publishCeoReport(taskId: null) on a no-taskId CEO host switched to a topicB task
  const ceoTaskB = app.db.createTask({
    id: "task-r2-ceo-b",
    title: "CEO话题B软注入轮次",
    description: "ceo B",
    createdBy: "owner",
    assignedTo: "ceo",
    targetSessionId: topicB.id,
  });
  orch.activeSessionChannels.set(topicB.id, {
    roleId: "ceo",
    roleSessionId: topicB.id,
    runId: "run-ceo-steer-host-b",
    taskId: null,
    getCurrentTaskId: () => ceoTaskB.id,
  });
  try {
    const rep = orch.publishCeoReport({
      content: "无taskId宿主在话题B软注入轮次的正式汇报。",
      taskId: null,
      sessionId: topicB.id,
    });
    assert.equal(rep.message.task_id, ceoTaskB.id, "publishCeoReport(taskId: null) must bind live task B from activeSessionChannels");
    assert.equal(rep.message.session_id, topicB.id);
  } finally {
    orch.activeSessionChannels.delete(topicB.id);
  }
  // Also verify default-session CEO host with taskId: null & sessionId: null resolves live task B and derives topicB
  const ceoTaskB2 = app.db.createTask({
    id: "task-r2-ceo-b2",
    title: "CEO默认通道切至B任务",
    description: "ceo B2",
    createdBy: "owner",
    assignedTo: "ceo",
    targetSessionId: topicB.id,
  });
  orch.activeSessionChannels.set(defaultRoleSessionId("ceo"), {
    roleId: "ceo",
    roleSessionId: defaultRoleSessionId("ceo"),
    runId: "run-ceo-steer-host-def",
    taskId: null,
    getCurrentTaskId: () => ceoTaskB2.id,
  });
  try {
    const rep2 = orch.publishCeoReport({
      content: "默认宿主无taskId无sessionId时自动归属到话题B的汇报。",
      taskId: null,
      sessionId: null,
    });
    assert.equal(rep2.message.task_id, ceoTaskB2.id);
    assert.equal(rep2.message.session_id, topicB.id);
  } finally {
    orch.activeSessionChannels.delete(defaultRoleSessionId("ceo"));
  }

  // --- P1-5a: Topic B issues taskless immediate steer + queued steer on single-session dev -> Topic A implicit steer gets 409 ---
  const bSteer1 = orch.steerRole("dev", {
    requestedBy: "ceo",
    callerSessionId: topicB.id,
    message: "B立即纠偏 __GATE:r2_b_steer1__",
  });
  assert.equal(bSteer1.ok, true);
  await until(() => fs.existsSync(file("entered-r2_b_steer1")));

  const bSteer2 = orch.steerRole("dev", {
    requestedBy: "ceo",
    callerSessionId: topicB.id,
    message: "B排队纠偏 __GATE:r2_b_steer2__",
    queue: true,
  });
  assert.equal(bSteer2.ok, true);
  await until(() => (orch.roleQueues.get("dev")?.pending.length || 0) >= 1);

  const bActiveCtrlEntry = [...orch.activeAbortControllers.values()].find((r) => r.roleId === "dev");
  assert.ok(bActiveCtrlEntry, "Topic B steer run must have activeAbortController");
  assert.equal(bActiveCtrlEntry.originSessionId, topicB.id);
  assert.equal(bActiveCtrlEntry.controller.signal.aborted, false);

  assert.throws(
    () => orch.steerRole("dev", { requestedBy: "ceo", callerSessionId: topicA.id, message: "A试图抢占B的无taskId纠偏" }),
    (err) => err?.status === 409
  );
  // B's in-flight steer was NOT aborted and B's queued steer remains intact!
  assert.equal(bActiveCtrlEntry.controller.signal.aborted, false, "Topic B steer abort signal must NOT fire on 409");
  assert.equal(
    orch.roleQueues.get("dev")?.pending.some((item) => item.triggerType === "steer" && item.originSessionId === topicB.id),
    true,
    "Topic B queued steer must remain untouched on 409"
  );

  release("r2_b_steer1");
  release("r2_b_steer2");
  await orch.waitForDrain();

  // --- P1-5b: Cross-role topic (ops-lead topic) occupies single-session dev default session -> CEO topic A implicit steer gets 409 ---
  const opsTopic = orch.createRoleTopicSession("ops-lead", { title: "Ops独立排查话题" });
  const opsRun1 = orch.delegateTask({
    fromRole: "ops-lead",
    toRole: "dev",
    title: "Ops话题在途任务",
    description: "Ops排查1 __GATE:r2_ops1__",
    callerSessionId: opsTopic.id,
    async: false,
  });
  await until(() => fs.existsSync(file("entered-r2_ops1")));

  const opsRun2 = orch.delegateTask({
    fromRole: "ops-lead",
    toRole: "dev",
    title: "Ops话题排队任务",
    description: "Ops排查2 __GATE:r2_ops2__",
    callerSessionId: opsTopic.id,
    async: false,
  });
  await until(() => (orch.roleQueues.get("dev")?.pending.length || 0) >= 1);

  const opsTask1 = app.db.listTasks({ limit: 10 }).find((x) => x.title === "Ops话题在途任务");
  const opsTask2 = app.db.listTasks({ limit: 10 }).find((x) => x.title === "Ops话题排队任务");
  assert.ok(opsTask1 && opsTask2);

  assert.throws(
    () => orch.steerRole("dev", { requestedBy: "ceo", callerSessionId: topicA.id, message: "CEO话题A抢占Ops话题的dev" }),
    (err) => err?.status === 409
  );
  assert.equal(app.db.getTask(opsTask1.id).status, "running", "Ops topic in-flight task must remain running");
  assert.equal(
    orch.roleQueues.get("dev")?.pending.some((item) => item.taskIds.includes(opsTask2.id)),
    true,
    "Ops topic queued task must remain intact"
  );

  release("r2_ops1");
  release("r2_ops2");
  await Promise.all([opsRun1, opsRun2]);
  await orch.waitForDrain();
  assert.equal(app.db.getTask(opsTask1.id).status, "done");
  assert.equal(app.db.getTask(opsTask2.id).status, "done");

  // --- P1-5c (Counterexample 1): Shared child topic L between topicA & topicB -> B's taskless immediate+queued steer on L blocks A's implicit steer (409) ---
  const sharedChildL = orch.createRoleTopicSession("lead", { title: "AB共享子话题L" });
  mkDoneTask({
    id: "task-r3-shared-l-a",
    title: "A派到共享L",
    description: "a",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: topicA.id,
    targetSessionId: sharedChildL.id,
  });
  mkDoneTask({
    id: "task-r3-shared-l-b",
    title: "B派到共享L",
    description: "b",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: topicB.id,
    targetSessionId: sharedChildL.id,
  });
  assert.equal(app.db.findActiveChildSessionForCaller(topicA.id, "lead")?.id, sharedChildL.id);
  assert.equal(app.db.findActiveChildSessionForCaller(topicB.id, "lead")?.id, sharedChildL.id);

  const sharedBSteer1 = orch.steerRole("lead", {
    requestedBy: "ceo",
    callerSessionId: topicB.id,
    message: "共享L上B立即纠偏 __GATE:r3_shared_b1__",
  });
  assert.equal(sharedBSteer1.ok, true);
  assert.equal(sharedBSteer1.sessionId, sharedChildL.id);
  await until(() => fs.existsSync(file("entered-r3_shared_b1")));

  const sharedBSteer2 = orch.steerRole("lead", {
    requestedBy: "ceo",
    callerSessionId: topicB.id,
    message: "共享L上B排队纠偏 __GATE:r3_shared_b2__",
    queue: true,
  });
  assert.equal(sharedBSteer2.ok, true);
  assert.equal(sharedBSteer2.sessionId, sharedChildL.id);
  await until(() => (orch.roleQueues.get("lead")?.pending.filter((i) => i.roleSessionId === sharedChildL.id).length || 0) === 1);

  const sharedBCtrl = [...orch.activeAbortControllers.values()].find(
    (r) => r.roleId === "lead" && r.roleSessionId === sharedChildL.id
  );
  assert.ok(sharedBCtrl);
  assert.equal(sharedBCtrl.originSessionId, topicB.id);
  assert.equal(sharedBCtrl.controller.signal.aborted, false);

  assert.throws(
    () => orch.steerRole("lead", { requestedBy: "ceo", callerSessionId: topicA.id, message: "共享L上A隐式抢占B纠偏" }),
    (err) => err?.status === 409
  );
  assert.equal(sharedBCtrl.controller.signal.aborted, false, "B's in-flight steer on shared child topic L must NOT be aborted");
  assert.equal(
    orch.roleQueues.get("lead")?.pending.filter((i) => i.roleSessionId === sharedChildL.id && i.originSessionId === topicB.id).length,
    1,
    "B's queued steer on shared child topic L must remain intact"
  );

  release("r3_shared_b1");
  release("r3_shared_b2");
  await orch.waitForDrain();

  // --- P1-5d (Counterexample 2): Multi-hop cross-role chain (opsTopic -> lead default -> dev default) blocks CEO topicA implicit steer on dev (409) ---
  app.registry.saveRole({ ...app.registry.get("dev"), reportsTo: "lead" });
  const opsToLeadTask = mkDoneTask({
    id: "task-r3-ops-to-lead",
    title: "Ops话题派给lead默认会话",
    description: "ops -> lead",
    createdBy: "ops-lead",
    assignedTo: "lead",
    callerSessionId: opsTopic.id,
    targetSessionId: defaultRoleSessionId("lead"),
  });
  const multiRun1 = orch.delegateTask({
    fromRole: "lead",
    toRole: "dev",
    parentTaskId: opsToLeadTask.id,
    callerSessionId: defaultRoleSessionId("lead"),
    title: "多跳Ops转派在途任务",
    description: "多跳在途 __GATE:r3_multi1__",
    async: false,
  });
  await until(() => fs.existsSync(file("entered-r3_multi1")));

  const multiRun2 = orch.delegateTask({
    fromRole: "lead",
    toRole: "dev",
    parentTaskId: opsToLeadTask.id,
    callerSessionId: defaultRoleSessionId("lead"),
    title: "多跳Ops转派排队任务",
    description: "多跳排队 __GATE:r3_multi2__",
    async: false,
  });
  await until(() => (orch.roleQueues.get("dev")?.pending.length || 0) >= 1);

  const multiTask1 = app.db.listTasks({ limit: 10 }).find((x) => x.title === "多跳Ops转派在途任务");
  const multiTask2 = app.db.listTasks({ limit: 10 }).find((x) => x.title === "多跳Ops转派排队任务");
  assert.ok(multiTask1 && multiTask2);
  assert.equal(multiTask1.caller_session_id, defaultRoleSessionId("lead"));
  assert.equal(multiTask1.parent_id, opsToLeadTask.id);
  const multiCtrl = [...orch.activeAbortControllers.values()].find((r) => r.roleId === "dev" && r.taskId === multiTask1.id);
  assert.ok(multiCtrl);
  assert.equal(multiCtrl.controller.signal.aborted, false);

  assert.throws(
    () => orch.steerRole("dev", { requestedBy: "ceo", callerSessionId: topicA.id, message: "CEO话题A抢占多跳Ops链的dev" }),
    (err) => err?.status === 409
  );
  assert.equal(multiCtrl.controller.signal.aborted, false, "Multi-hop Ops ancestor in-flight task must NOT be aborted");
  assert.equal(app.db.getTask(multiTask1.id).status, "running");
  assert.equal(
    orch.roleQueues.get("dev")?.pending.some((item) => item.taskIds.includes(multiTask2.id)),
    true,
    "Multi-hop Ops ancestor queued task must remain intact"
  );

  release("r3_multi1");
  release("r3_multi2");
  await Promise.all([multiRun1, multiRun2]);
  await orch.waitForDrain();
  assert.equal(app.db.getTask(multiTask1.id).status, "done");
  assert.equal(app.db.getTask(multiTask2.id).status, "done");
});

test("15. steerRole explicit taskId targets the task session even from another CEO topic, and validates task ownership/session", async (t) => {
  const { app, orch, release } = await createMultiSessionFixture(t);
  const topicA = orch.createRoleTopicSession("ceo", { title: "Topic A" });
  const topicB = orch.createRoleTopicSession("ceo", { title: "Topic B" });
  const childB = orch.createRoleTopicSession("lead", { title: "Lead Child B" });
  const seedB = app.db.createTask({
    id: "task-steer-seed-b",
    title: "seed child B",
    description: "seed",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: topicB.id,
    targetSessionId: childB.id,
  });
  app.db.updateTask(seedB.id, { status: "done" });

  // Start task in lead's default session from topic A.
  const defLead = defaultRoleSessionId("lead");
  const taskA = app.db.createTask({
    id: "task-steer-long-pull-a",
    title: "Long pull on default session",
    description: "Long pull",
    createdBy: "ceo",
    assignedTo: "lead",
    callerSessionId: topicA.id,
    targetSessionId: defLead,
  });
  const runPromise = orch.executeRoleRun({
    roleId: "lead",
    sessionId: defLead,
    originSessionId: topicA.id,
    taskId: taskA.id,
    prompt: "__GATE:steer_task_a__",
    triggerType: "delegation",
  });
  await until(() => [...orch.activeAbortControllers.values()].some((r) => r.roleId === "lead" && r.taskId === taskA.id));

  // Validation guards: missing task (404), wrong role (400), conflicting sessionId (400).
  assert.throws(
    () => orch.steerRole("lead", { requestedBy: "ceo", callerSessionId: topicB.id, taskId: "task-missing", message: "x" }),
    (err) => err?.status === 404
  );
  assert.throws(
    () => orch.steerRole("ceo", { requestedBy: "ceo", callerSessionId: topicB.id, taskId: taskA.id, message: "x" }),
    (err) => err?.status === 400
  );
  assert.throws(
    () => orch.steerRole("lead", { requestedBy: "ceo", callerSessionId: topicB.id, taskId: taskA.id, sessionId: childB.id, message: "x" }),
    (err) => err?.status === 400
  );

  // Cross-topic steer WITH explicit taskId interrupts defLead instead of silently hitting idle childB.
  const out = orch.steerRole("lead", {
    requestedBy: "ceo",
    callerSessionId: topicB.id,
    taskId: taskA.id,
    message: "停止阻塞拉取并交出机器",
  });
  assert.equal(out.sessionId, defLead);
  assert.equal(out.interrupted, true);
  assert.equal(out.queued, false);

  release("steer_task_a");
  await runPromise;
  await orch.waitForDrain();
});
