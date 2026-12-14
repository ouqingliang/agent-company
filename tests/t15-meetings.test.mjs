import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { createCompanyApp } from "../src/server.mjs";
import { CompanyDatabase } from "../src/storage/database.mjs";
import { meetingFeed, bindMeetingComposer } from "../ui/js/views/meetings-view.js";
import { store } from "../ui/js/store.js";

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "company-t15-"));
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const file = name => path.join(dir, name);
  fs.writeFileSync(file(".env.local"), "AGENT_COMPANY_AUTH_TOKEN=t15-local");
  for (const [id, tier, reportsTo] of [["ceo", 1, "owner"], ["lead", 2, "ceo"], ["dev", 3, "lead"]]) {
    app.registry.saveRole({ id, tier, reportsTo, runtime: "mock", charter: "所属岗位的领域知识" });
  }
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + app.server.address().port;
  const call = (url, body, caller = "owner") => fetch(base + url, {
    method: body === undefined ? "GET" : "POST", headers: { Authorization: "Bearer t15-local", "X-Caller-Role": caller },
    body: JSON.stringify(body),
  });
  const json = async (...args) => {
    const res = await call(...args);
    const data = await res.json();
    assert.ok(res.ok, JSON.stringify(data));
    return data;
  };
  const cli = async (...args) => (await promisify(execFile)(process.execPath, [path.resolve("bin/co.mjs"), "meeting", ...args],
    { cwd: dir, env: { ...process.env, AGENT_COMPANY_URL: base, AGENT_COMPANY_AUTH_TOKEN: "t15-local" } })).stdout;
  return { app, orch: app.orchestrator, file, call, json, cli };
}

async function until(check) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("Timed out waiting for meeting workers");
}

// A real child process records exactly what each worker receives and holds the blind round open.
function installWorkers({ app, file }) {
  const driver = file("worker.cjs");
  fs.writeFileSync(driver, `#!/usr/bin/env node
const fs = require("node:fs");
const text = fs.readFileSync(0, "utf8");
const prompt = text.split("\\n\\n---\\n\\n").at(-1);
const role = process.env.AGENT_COMPANY_CALLER_ROLE;
fs.appendFileSync("calls", JSON.stringify({ role, prompt, text, args: process.argv.slice(2), pid: process.pid,
  token: Boolean(process.env.AGENT_COMPANY_AUTH_TOKEN) }) + "\\n");
const timer = setInterval(() => {
  if (!fs.existsSync("release")) return;
  clearInterval(timer);
  console.log(JSON.stringify({type:"thread.started", thread_id:"isolated"}));
  console.log(JSON.stringify({type:"item.completed", item:{type:"agent_message", text:"论点-" + role}}));
}, 10);
`, { mode: 0o755 });
  const bin = process.platform === "win32" ? file("worker.cmd") : driver;
  if (bin !== driver) fs.writeFileSync(bin, `@"${process.execPath}" "${driver}" %*\r\n`);
  app.configStore.saveConfig({ runtimeDefaults: { codexBin: bin } });
  for (const id of ["dev", "ceo"]) app.registry.saveRole({ ...app.registry.get(id), runtime: "codex" });
  return () => (fs.existsSync(file("calls")) ? fs.readFileSync(file("calls"), "utf8").trim().split("\n").map(row => JSON.parse(row)) : []);
}

test("T15-1. Blind resident and expert rounds share only previous arguments, then converge on the owner's direction", async t => {
  const fx = await fixture(t);
  const { app, orch, file, json } = fx;
  const calls = installWorkers(fx);
  fs.writeFileSync(file("ref.md"), "参考凭据");
  const session = app.db.upsertActiveSession({ roleId: "dev", sessionId: "business", runtime: "codex", contextHash: "original" });
  const { meeting } = await json("/api/meetings", { topic: "比较证据", participants: ["dev:精度"], tempExperts: ["吞吐"],
    refFiles: ["ref.md"], rounds: 2 });
  const url = "/api/meetings/" + meeting.id;
  await until(() => calls().length === 2);
  assert.deepEqual((await json(url)).entries.map(e => e.status), ["speaking", "speaking"]);
  const lite = await json("/api/state?view=lite");
  assert.deepEqual(lite.stats.activeMeetingRoles.sort(), ["ceo", "dev"]);
  assert.equal(lite.stats.activeMeetingsCount, 1);
  assert.ok(!("meetings" in lite) && !("entries" in lite));
  assert.ok(!JSON.stringify(lite.stats).includes("参考凭据"));
  const expert = meeting.participants.find(p => p.isTemp);
  for (const c of calls()) {
    assert.match(c.prompt, /参考凭据/);
    assert.doesNotMatch(c.prompt, /论点-/);
    assert.ok(c.args.includes("--ephemeral") && c.args.includes("read-only") && !c.token);
    if (c.role === "dev") {
      assert.match(c.text, /所属岗位的领域知识/);
      assert.match(c.prompt, /精度/);
      assert.doesNotMatch(c.prompt, /吞吐/);
    }
  }
  await json(url + "/interject", { content: "以准确率为准" });
  fs.writeFileSync(file("release"), "");
  const done = await json(url + "?wait=1");
  assert.equal(done.meeting.status, "closed");
  assert.equal(done.meeting.summary, "论点-ceo");
  const { args } = calls().find(c => c.role === expert.roleId);
  assert.equal(args[args.indexOf("-m") + 1], "gpt-6.3-astra");
  assert.ok(args.includes('model_reasoning_effort="high"'));
  const rounds = calls().slice(2);
  assert.equal(rounds.length, 3);
  for (const c of rounds) {
    assert.ok(c.prompt.startsWith("老板定调（最高优先级）\n以准确率为准"));
    assert.ok(c.prompt.includes("论点-dev") && c.prompt.includes("论点-" + expert.roleId));
  }
  assert.equal(done.entries.filter(e => e.entry_type === "summary").length, 1);
  const board = await json("/api/files/read?path=" + encodeURIComponent(meeting.whiteboard_path));
  assert.match(board.content, /老板插话定调[\s\S]*以准确率为准[\s\S]*会议纪要与行动项/);
  const journal = app.memoryStore.journalDir;
  assert.ok(fs.readFileSync(path.join(journal, fs.readdirSync(journal)[0]), "utf8").includes(meeting.whiteboard_path));
  assert.deepEqual(app.db.getActiveSession("dev"), session);
  assert.equal(app.db.getActiveSession("ceo"), null);
  assert.deepEqual(fs.readdirSync(file("roles")).sort(), ["ceo", "dev", "lead"]);
  assert.equal(orch.activeMeetingControllers.size, 0);
  fs.unlinkSync(file("release"));
  await json(url + "/interject", { content: "补录最终定调" });
  await until(() => calls().length === 6);
  await json(url + "/interject", { content: "主持人写纪要期间追加" });
  fs.writeFileSync(file("release"), "");
  const revised = await json(url + "?wait=1");
  assert.equal(revised.entries.filter(e => e.entry_type === "summary").length, 2);
  assert.equal(revised.meeting.current_round, 2);
  assert.match(calls().at(-1).prompt, /补录最终定调[\s\S]*主持人写纪要期间追加/);
});

test("T15-2. SSE, targeted abort, drain, early closure and interrupted DB recovery", async t => {
  const fx = await fixture(t);
  const { app, orch, file, call, json } = fx;
  const calls = installWorkers(fx);
  const opts = { topic: "提前结会", participants: ["dev"], rounds: 3 };
  const { meeting, runPromise } = orch.startMeeting(opts);
  await until(() => calls().length === 1);
  orch.closeMeeting(meeting.id);
  fs.writeFileSync(file("release"), "");
  assert.equal((await runPromise).status, "closed");
  assert.deepEqual(app.db.listMeetingEntries(meeting.id).map(e => [e.entry_type, e.status]), [["statement","failed"], ["summary","done"]]);
  fs.unlinkSync(file("release"));
  const open = orch.startMeeting({ ...opts, autoRun: false }).meeting;
  for (const status of ["running", "converging"]) {
    app.db.updateMeeting(open.id, { status });
    const recovered = new CompanyDatabase(app.paths.dbPath);
    try {
      assert.equal(recovered.getMeeting(open.id).status, "aborted");
      assert.ok(recovered.getMeeting(open.id).closed_at);
    } finally { recovered.close(); }
  }

  const stream = (await call("/api/events")).body.getReader();
  try {
    const { meeting } = await json("/api/meetings", { topic: "中止", participants: ["dev"], tempExperts: ["expert"] });
    const url = "/api/meetings/" + meeting.id;
    await until(() => calls().length === 4);
    let events = "";
    while (!events.includes("event: meeting_entry")) events += new TextDecoder().decode((await stream.read()).value);
    assert.match(events, /event: meeting_updated/);
    orch.beginDrain();
    assert.equal((await call("/api/meetings", { topic: "排空中", participants: ["dev"] })).status, 503);
    assert.equal((await json(url + "/interject", { content: "停止调查" })).entry.speaker_name, "老板");
    const drained = orch.waitForDrain();
    assert.equal((await json(url + "/abort", { reason: "停止调查" })).meeting.status, "aborted");
    await drained;
    for (const { pid } of calls().slice(-2)) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(orch.getActiveWork().count, 0);
    assert.equal(orch.activeMeetingPromises.size, 0);
    assert.ok((await json(url)).entries.every(e => e.status !== "speaking"));
  } finally { await stream.cancel(); }


});

test("T15-2b. Cancelling queued and running meeting turns preserves the foreground live channel", async t => {
  const { app, orch } = await fixture(t);
  app.registry.saveRole({ ...app.registry.get("dev"), maxConcurrency: 2 });
  const primary = orch.executeRoleRun({ roleId: "dev", prompt: "__SIMULATE_SLOW_MS:5000__" }).catch(err => err.code);
  await until(() => orch.activeLiveChannels.has("dev"));
  const live = orch.activeLiveChannels.get("dev");
  const opts = { topic: "__SIMULATE_SLOW_MS:5000__", participants: ["dev"] };
  const first = orch.startMeeting(opts);
  const second = orch.startMeeting(opts);
  await until(() => orch.getEmployeeState("dev").queuedCount === 1);
  assert.equal(orch.activeLiveChannels.get("dev"), live);
  orch.abortMeeting(second.meeting.id);
  assert.equal((await second.runPromise).status, "aborted");
  assert.equal(orch.getEmployeeState("dev").queuedCount, 0);
  assert.equal(orch.getEmployeeState("dev").activeCount, 2);
  orch.abortMeeting(first.meeting.id);
  await first.runPromise;
  assert.equal(orch.getEmployeeState("dev").activeCount, 1);
  assert.equal(orch.activeLiveChannels.get("dev"), live);
  orch.abortRoleRun("dev", { runId: live.runId });
  assert.equal(await primary, "ABORTED");
});

test("T15-3. Meeting CLI, caller permissions, rendered owner notes and composer draft across updates", async t => {
  const { app, orch, cli, file, json, call } = await fixture(t);
  const command = async (...args) => JSON.parse(await cli(...args));
  assert.match(await cli("--help"), /co meeting start/);
  const meetingDir = file("relocated-room");
  fs.mkdirSync(meetingDir);
  const opts = { topic: "方案评审", hostRole: "dev", participants: ["dev"], autoRun: false,
    cwd: "relocated-room", callerCwd: path.dirname(meetingDir) + "-different" };
  assert.equal((await call("/api/meetings", opts, "dev")).status, 403);
  const bad = await call("/api/meetings", { ...opts, refFiles: [".env.local"] });
  assert.equal(bad.status, 403);
  const { meeting } = await json("/api/meetings", opts, "lead");
  assert.equal(meeting.cwd, "relocated-room");
  assert.equal(meeting.whiteboard_path, `runtime/meetings/${meeting.id}.md`);
  const run = t.mock.method(orch, "executeRoleRun");
  const url = "/api/meetings/" + meeting.id;
  assert.equal((await call(url + "/say", { content: "越权", speakerRole: "owner" }, "lead")).status, 403);
  assert.equal((await json(url + "/say", { content: "主持笔记", speakerRole: "owner" }, "dev")).entry.entry_type, "host_note");
  assert.equal((await command("say", meeting.id, "老板发言", "--interject")).entry.entry_type, "owner_interjection");
  assert.ok((await command("list", "--status", "open")).meetings.some(m => m.id === meeting.id));
  assert.equal((await command("show", meeting.id)).entries.length, 2);
  await command("close", meeting.id);
  await orch.waitForDrain();
  assert.equal(app.db.getMeeting(meeting.id).status, "closed");
  assert.equal(run.mock.calls.find(c => c.arguments[0].triggerType === "meeting_summary")?.arguments[0].cwd, meetingDir);
  assert.equal((await call(url + "/say", { content: "尝试重开", reopen: true }, "dev")).status, 403);
  assert.equal(app.db.getMeeting(meeting.id).status, "closed");
  fs.writeFileSync(file("资料 一.md"), "测试材料");
  const done = await command("start", "定案", "--host", "lead", "--participants", "dev", "--temp-experts", "专家",
    "--rounds", "9", "--ref-file", "资料 一.md", "--sync");
  assert.equal(done.meeting.current_round, 3);
  assert.equal(done.meeting.status, "closed");
  assert.deepEqual(done.meeting.refFiles, ["资料 一.md"]);
  const next = await command("start", "__SIMULATE_SLOW_MS:2000__", "--participants", "dev");
  assert.equal((await command("abort", next.meeting.id)).meeting.status, "aborted");
  const html = meetingFeed((await json(url)).entries);
  assert.match(html, /meeting-owner[\s\S]*老板插话定调[\s\S]*老板发言/);
  const input = { value: "" }, form = { dataset: {}, elements: { content: input } };
  let posted;
  const send = async (id, text) => { posted = [id, text]; };
  bindMeetingComposer(form, meeting, send);
  input.value = "仍在输入";
  input.oninput();
  bindMeetingComposer(form, { ...meeting, status: "running" }, send);
  assert.equal(form.elements.content, input);
  assert.equal(input.value, store.meetingDrafts[meeting.id]);
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(posted, [meeting.id, "仍在输入"]);
  assert.ok(!(meeting.id in store.meetingDrafts));
  orch.dispose();
  assert.equal((await call(url + "/interject", { content: "关机后插话" }, "owner")).status, 503);
  assert.equal(orch.activeMeetingPromises.size, 0);
});
