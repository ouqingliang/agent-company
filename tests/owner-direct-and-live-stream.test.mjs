import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCompanyApp } from "../src/server.mjs";
import { renderSidebar } from "../ui/js/views/sidebar.js";
import { store } from "../ui/js/store.js";
import { recordLiveEvent, renderCeoChat, renderInlineLiveTurn, restoreLiveTurn, updateChatMessage } from "../ui/js/views/ceo-office.js";

const token = "test-only-owner-direct";
function fixture(t, runtimes = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-direct-"));
  const runtimeDefaults = {};
  for (const [option, source] of Object.entries(runtimes)) {
    const file = path.join(dir, option + ".cjs");
    fs.writeFileSync(file, `#!${process.execPath}\n${source}`, { mode: 0o700 });
    runtimeDefaults[option] = file;
  }
  fs.writeFileSync(path.join(dir, "company.json"), JSON.stringify({ name: "隔离样例", defaultCwd: dir, runtimeDefaults }));
  fs.writeFileSync(path.join(dir, ".env.local"), "AGENT_COMPANY_AUTH_TOKEN=" + token);
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return app;
}

test("owner direct chats with T2 and T3 persist isolated messages, including failures, without waking CEO", async t => {
  const app = fixture(t);
  for (const [id, tier, reportsTo] of [["ceo", 1, "owner"], ["lead", 2, "ceo"], ["eng", 3, "lead"]]) {
    app.registry.saveRole({ id, tier, reportsTo, runtime: "mock" });
  }
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const events = [];
  app.orchestrator.on("sse", e => events.push(e));
  const url = "http://127.0.0.1:" + app.server.address().port;
  const req = async (route, body, caller, method = body === undefined ? "GET" : "POST") => {
    const res = await fetch(url + "/api/" + route, {
      method, headers: { authorization: `Bearer ${token}`,
        "content-type": "application/json", ...(caller ? { "x-caller-role": caller } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  assert.equal((await fetch(url + "/api/roles/lead/messages")).status, 401);
  assert.equal((await req("roles/lead/chat", { message: "不能冒充", wait: true }, "eng")).status, 403);
  const roles = (await req("roles?full=1")).data.roles;
  assert.ok(roles.every(role => role.directOwnerContact === true));
  const internal = app.db.addMessage({ channel: "lead", sender: "eng", recipient: "lead", content: "内部工作消息" });
  for (const role of ["lead", "eng"]) {
    const { status, data: { task, reply } } = await req(`roles/${role}/chat`, { message: "进展如何", wait: true });
    assert.equal(status, 200);
    assert.deepEqual([task.created_by, task.assigned_to, reply.channel, reply.sender, reply.recipient], ["owner", role, role, role, "owner"]);
    assert.equal(app.db.getTask(task.id).status, "done");
  }
  const last = await req("roles/lead/messages?lite=1&limit=1");
  assert.equal(last.data.messages.length, 1);
  assert.equal(last.data.hasMore, true);
  const [reply] = last.data.messages;
  const earlier = await req(`roles/lead/messages?beforeId=${reply.id}&limit=1`);
  assert.equal(earlier.data.messages[0].sender, "owner");
  assert.equal(earlier.data.hasMore, true);
  const oldest = await req(`roles/lead/messages?beforeId=${earlier.data.messages[0].id}&limit=1`);
  assert.equal(oldest.data.messages[0].id, internal.id);
  assert.equal(oldest.data.hasMore, false);
  assert.equal((await req(`roles/eng/messages/${reply.id}`)).status, 404);
  assert.equal((await req(`roles/lead/messages/${reply.id}`)).data.message.id, reply.id);
  assert.equal((await req(`roles/lead/messages/${internal.id}`)).data.message.content, "内部工作消息");
  assert.equal((await req("roles/lead/chat", { message: "__SIMULATE_ERROR__", wait: true })).status, 500);
  assert.equal((await req("roles/eng/chat", { message: "__SIMULATE_ERROR__", wait: true })).status, 500);
  await app.orchestrator.waitForDrain();
  assert.equal(app.db.listCeoInbox().length, 0);
  assert.equal(app.db.listRunsByRole("ceo").length, 0);
  assert.equal(app.db.listMessages("ceo").length, 0);
  assert.equal(events.filter(e => e.type === "role_message" && e.recipient === "owner").length, 8);
  assert.equal(events.some(e => e.type === "ceo_message" || e.type === "ceo_inbox_updated"), false);
  await req("roles/lead/clear", {});
  assert.deepEqual((await req("roles/lead/messages")).data.messages.map(m => m.id), [internal.id]);
  assert.deepEqual(app.db.listMessages("lead").map(m => m.id), [internal.id]);
  assert.equal((await req("roles/eng/messages")).data.messages.length, 4);
  const { data: { job } } = await req("schedules", { toRole:"lead", description:"keep scheduled", in:"1h" });
  for (const [route, body, method] of [["config/keys", {}], ["memory"], ["repos"],
    [`schedules/${job.id}`, undefined, "DELETE"]]) {
    assert.equal((await req(route, body, undefined, method)).status, 404, route);
  }
  assert.equal(app.db.getScheduledJob(job.id).status, "pending");
  const alias = await req("roles/lead/message", { message: "直接给总监", wait: true });
  assert.equal(alias.status, 200);
  assert.deepEqual([alias.data.task.assigned_to, alias.data.reply.channel], ["lead", "lead"]);
  assert.equal((await req("roles/lead/message", { message: "冒充" }, "eng")).status, 403);
  const legacy = await req("ceo/message", { message: "旧入口", wait: true });
  assert.equal(legacy.status, 200);
  assert.deepEqual((await req("roles/ceo/messages")).data, (await req("ceo/messages")).data);
});

test("four CLI adapters publish useful payloads, with matched SSE and SQLite IDs and strict 4 KB cap", { skip: process.platform === "win32" }, async t => {
  const cmd = "printf 'complete-command' " + "arg ".repeat(24);
  const text = "受控工具轨迹 ".repeat(14);
  const output = "begin-" + "\u0001雨".repeat(2200) + "-tail";
  const send = frames => `for (const frame of ${JSON.stringify(frames)}) console.log(JSON.stringify(frame));`;
  const line = frames => `require("node:readline").createInterface({input:process.stdin}).once("line", () => { ${send(frames)} });`;
  const eof = frames => `require("node:fs").readFileSync(0); ${send(frames)}`;
  const command = { type: "command_execution", command: cmd };
  const roles = [
    ["codex", "codexBin", eof([{ type:"thread.started", thread_id:"local" },
      { type:"item.completed", item:{ type:"reasoning", text } }, { type:"item.started", item:command },
      { type:"item.completed", item:{ ...command, exit_code:7, aggregated_output:output } },
      { type:"item.updated", item:{ type:"agent_message", text:"do" } },
      { type:"item.completed", item:{ type:"agent_message", text:"done" } }, { type:"turn.completed" }])],
    ["antigravity-cli", "antigravityBin", line([
      { step_update:{ type:"THINKING", state:"RUNNING", text } },
      { step_update:{ state:"RUNNING", tool_name:"shell", tool_info:{ command:cmd } } },
      { step_update:{ state:"DONE", tool_name:"shell", output:"agy output", exit_code:4 } },
      { event:"result", result:{ status:"SUCCESS", conversation_id:"local", response:"done" } },
    ])],
    ["pi", "piBin", line([{ type:"message_update", assistantMessageEvent:{ type:"thinking_delta", delta:text } },
      { type:"tool_execution_start", toolName:"shell", args:{ command:cmd } },
      { type:"tool_execution_end", toolName:"shell", result:{ content:[{ text:"pi output" }] } },
      { type:"message_end", message:{ role:"assistant", content:[{ type:"text", text:"done" }] } },
      { type:"agent_settled" }])],
    ["gemini-cli", "geminiBin", eof([{ type:"thought", content:text }, { type:"tool_use", tool_name:"shell", parameters:{ command:cmd } },
      { type:"tool_result", tool_id:"shell", output:"gemini output", exit_code:5 },
      { type:"message", role:"assistant", content:"done" }, { type:"result", status:"success", stats:{} }])],
  ];
  const app = fixture(t, Object.fromEntries(roles.map(([, k, v]) => [k, v])));
  const sse = [];
  app.orchestrator.on("sse", e => { if (e.type === "run_event") sse.push(e.data); });
  for (const [runtime] of roles) {
    app.registry.saveRole({ id: runtime, runtime, model: "fixture" });
    await app.orchestrator.executeRoleRun({ roleId: runtime, prompt: "回放", stateless: true, timeoutSec: 5 });
    const run = sse.filter(e => e.roleId === runtime);
    if (runtime === "codex") assert.deepEqual(run.filter(e => e.type === "message").map(e => e.payload.text), ["do", "done"]);
    const start = run.find(e => e.type === "tool_start").payload;
    const end = run.find(e => e.type === "tool_end").payload;
    assert.equal(start.command ?? start.args.command, cmd);
    assert.equal(run.find(e => e.type === "thinking" && e.payload.text).payload.text, text);
    for (const e of run) {
      const row = app.db.listRoleEvents(runtime).find(row => row.id === e.id);
      assert.ok(row);
      assert.deepEqual(JSON.parse(row.payload_json), JSON.parse(JSON.stringify(e.payload)));
      assert.ok(Buffer.byteLength(row.payload_json) <= 4096);
    }
    if (runtime === "codex") assert.match(end.preview, /^\{"command":.*\[已截断\].*-tail"/s);
    if (runtime === "antigravity-cli") assert.deepEqual([end.output, end.exitCode], ["agy output", 4]);
    if (runtime === "pi") assert.equal(end.result.content[0].text, "pi output");
    if (runtime === "gemini-cli") assert.deepEqual([end.output, end.exitCode], ["gemini output", 5]);
  }
});

test("in-chat trace hydrates and deduplicates events, updates only its node and yields to the stored reply", t => {
  const roleId = "fixture", runId = "run-one", taskId = "task-one";
  const previous = { liveTurns: store.liveTurns, employees: store.employees, roleMessages: store.roleMessages };
  const globals = { document: globalThis.document, CSS: globalThis.CSS };
  t.after(() => { Object.assign(store, previous); Object.assign(globalThis, globals); });
  const state = { activeRunId: runId, activeTaskId: taskId };
  Object.assign(store, { liveTurns: {}, employees: [{ id: roleId, state }], roleMessages: { [roleId]: { messages: [] } } });
  const input = { selectionStart: 2, selectionEnd: 4, value: "draft" };
  const details = {}, summary = {}, bubble = { firstElementChild: {} };
  const steps = { dataset:{}, writes:0, set innerHTML(html) { this.html = html; this.writes++; }, get innerHTML() { return this.html; } };
  const box = { dataset: {}, querySelector: pattern => ({ details, summary, ol: steps, ".inline-reply": bubble })[pattern] };
  const list = { dataset: { role: roleId }, scrollHeight: 640, scrollTop: 50, clientHeight: 240,
    lastElementChild: box, querySelector: selector => selector.startsWith(".msg") ? list.reply : null,
    insertAdjacentHTML(_where, html) { this.reply = { html }; this.lastElementChild = this.reply; },
    insertBefore(node, anchor) { node.nextElementSibling = anchor; if (!anchor) this.lastElementChild = node; } };
  globalThis.CSS = { escape: String };
  globalThis.document = { activeElement: input, getElementById: id => ({ chatList: list, inlineLiveTurn: box })[id] };
  const feed = (id, type, payload) => ({ id, runId, taskId, roleId, type, payload, summary: type });
  const row = { id: 1, run_id: runId, event_type: "tool_start", summary: "开始", payload_json: '{"args":{"q":"<transcript>"}}' };
  recordLiveEvent(feed(2, "message", { text: "**部分回复**" }));
  restoreLiveTurn(roleId, { runs: [{ id: runId, task_id: taskId, status: "running" }], events: [row, { id: 2, run_id: runId, event_type: "message", summary: "截断", payload_json: JSON.stringify({ preview: "A".repeat(2800), liveTaskId: taskId }) }] }, state);
  assert.equal(store.liveTurns[roleId].lastMessage.payload.text, "**部分回复**");
  recordLiveEvent(feed(2, "message", { text: "ignored duplicate" }));
  recordLiveEvent(feed(3, "tool_end", { output:"fixture finished" }));
  assert.deepEqual(store.liveTurns[roleId].steps.map(ev => ev.id), [1, 3]);
  renderInlineLiveTurn(roleId);
  assert.match(box.innerHTML, /<details class="inline-trace">/);
  assert.match(summary.textContent, /1 次工具 · 进行中/);
  assert.match(steps.innerHTML, /&lt;transcript&gt;/);
  assert.match(bubble.firstElementChild.innerHTML, /<strong>部分回复<\/strong>/);
  const long = "雨".repeat(1500);
  for (let i=4; i<129; i++) {
    recordLiveEvent(feed(i, "message", { text:i === 128 ? long : "stream " + i }));
    renderInlineLiveTurn(roleId);
  }
  assert.deepEqual(store.liveTurns[roleId].steps.map(ev => ev.id), [1, 3]);
  assert.equal(steps.writes, 1);
  assert.ok(bubble.firstElementChild.innerHTML.includes(long));
  // Interleaving DB preview before full SSE of the same event ID also upgrades to full text.
  restoreLiveTurn(roleId, { runs: [{ id: runId, task_id: taskId, status: "running" }], events: [{ id: 129, run_id: runId, event_type: "message", summary: "preview", payload_json: JSON.stringify({ preview: "A".repeat(2800), liveTaskId: taskId }) }] }, state);
  recordLiveEvent(feed(129, "message", { text: long }));
  renderInlineLiveTurn(roleId);
  assert.ok(bubble.firstElementChild.innerHTML.includes(long));
  details.open = true;
  details.ontoggle();
  const reply = { id: 10, task_id: taskId, sender: roleId, content: "最终回执" };
  store.roleMessages[roleId].messages.push(reply);
  updateChatMessage(roleId, reply);
  assert.match(list.reply.html, /最终回执/);
  assert.equal(box.nextElementSibling, list.reply);
  assert.equal(bubble.hidden, true);
  assert.equal(details.open, true);
  assert.deepEqual([list.scrollTop, document.activeElement, input.selectionStart, input.selectionEnd], [50, input, 2, 4]);
  list.scrollTop = 390;
  renderInlineLiveTurn(roleId);
  assert.equal(list.scrollTop, 640);
});

test("employee roster keeps all tiers reachable and shows working and queued roles", t => {
  const { employees, selectedRoleId } = store;
  const previous = globalThis.document;
  t.after(() => {
    Object.assign(store, { employees, selectedRoleId });
    globalThis.document = previous;
  });
  store.employees = [{ id: "ceo", name: "CEO", tier: 1 }, { id: "lead", name: "总监", tier: 2, reportsTo: "ceo",
    state: { status: "working", queuedCount: 2, currentActivity: "进行中" } },
    { id: "eng", name: "专员", tier: 3, reportsTo: "lead" }];
  store.selectedRoleId = "eng";
  const items = store.employees.map(({ id }) => ({ dataset: { role: id } }));
  const roster = { querySelectorAll: () => items };
  globalThis.document = { getElementById: () => roster };
  const selected = [];
  renderSidebar({ onSelectRole: id => selected.push(id) });
  assert.match(roster.innerHTML, /data-role="ceo".*data-role="lead".*dot working.*排队 2.*data-role="eng" aria-current="true"/s);
  for (const item of items) item.onclick();
  assert.deepEqual(selected, ["ceo", "lead", "eng"]);
});

test("CEO chat offers a progress shortcut while non-CEO chat keeps its draft and steering controls", async t => {
  const roleId = "lead";
  const previous = { document:globalThis.document, fetch:globalThis.fetch, selectedRoleId:store.selectedRoleId,
    employees:store.employees, roleMessages:store.roleMessages, ceoDraft:store.ceoDraft };
  t.after(() => {
    Object.assign(store,{ selectedRoleId:previous.selectedRoleId, employees:previous.employees, roleMessages:previous.roleMessages, ceoDraft:previous.ceoDraft });
    Object.assign(globalThis,{ document:previous.document, fetch:previous.fetch });
  });
  const calls = [];
  globalThis.fetch = async (url, opts) => { calls.push([url, JSON.parse(opts.body)]); return { ok:true, json:async () => ({}) }; };
  const controls = ["interrupt","queue"].map(direct => ({ dataset:{ direct } }));
  const el = { ceoInput:{ value:"", isConnected:true }, btnSendCeo:{}, btnClearChat:{} };
  const container = { querySelectorAll: selector => selector === "[data-direct]" ? controls : [] };
  globalThis.document = { getElementById:id => el[id] };
  Object.assign(store,{ selectedRoleId:roleId, employees:[{ id:roleId, name:"总监", state:{ status:"working", activeRunId:"run-fixture" } }],
    roleMessages:{ [roleId]:{ messages:[], draft:"独立草稿" } }, ceoDraft:"保留 CEO 草稿" });
  renderCeoChat(container,{ roleId });
  assert.match(container.innerHTML, /直连 总监 · 不经 CEO 转述/);
  assert.match(container.innerHTML, /data-direct="interrupt"[^>]*>⚡ 立即纠偏/);
  assert.match(container.innerHTML, /data-direct="queue"[^>]*>⏳ 排队顺延/);
  assert.equal(el.ceoInput.value,"独立草稿");
  for (const action of controls) {
    el.ceoInput.value = "按实证续办";
    el.ceoInput.oninput();
    await action.onclick();
  }
  el.ceoInput.value = "按实证续办";
  await el.btnSendCeo.onclick();
  assert.deepEqual(calls, [
    ["/api/roles/lead/steer", { message:"按实证续办" }],
    ["/api/roles/lead/steer", { message:"按实证续办", queue:true }],
    ["/api/roles/lead/chat", { message:"按实证续办", images:[] }],
  ]);
  assert.equal(store.ceoDraft,"保留 CEO 草稿");
  renderCeoChat(container);
  assert.match(container.innerHTML, /data-q="[^"]*核心交付、卡点与下一步动作。"/);
  assert.doesNotMatch(container.innerHTML, /需要我拍板什么|列出不确定项请我确认/);
});

async function listen(app) {
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + app.server.address().port;
  const signal = AbortSignal.timeout(10_000);
  return (route, { bearer = token, headers = {}, body } = {}) => fetch(url + "/api/" + route, {
    method: body === undefined ? "GET" : "POST", signal,
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function until(check) {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("isolated worker did not reach the expected point");
}

test("Pi and Gemini CLI share steer semantics; stateless Codex is not aborted", async t => {
  const runtimes = [
    ["pi", "piBin", [{ type:"message_end", message:{ role:"assistant", content:[{ type:"text", text:"done" }] } }, { type:"agent_settled" }]],
    ["gemini-cli", "geminiBin", [{ type:"message", role:"assistant", content:"done" }, { type:"result", status:"success", stats:{} }]],
    ["codex", "codexBin", [{ type:"thread.started", thread_id:"ephemeral" }, { type:"turn.completed" }]],
  ];
  for (const [runtime, bin, frames] of runtimes) {
    const stateless = runtime === "codex";
    for (const interrupt of stateless ? [false] : [false, true]) await t.test(`${runtime} ${interrupt || stateless ? "default" : "explicit queue"}`, async t => {
      const app = fixture(t, { [bin]: `
        const fs = require("node:fs");
        const start = input => {
          const first = !fs.existsSync("starts.jsonl");
          fs.appendFileSync("starts.jsonl", JSON.stringify({pid:process.pid, argv:process.argv.slice(2), input}) + "\\n");
          const finish = () => { for (const frame of ${JSON.stringify(frames)}) console.log(JSON.stringify(frame)); };
          if (!first) return finish();
          const timer = setInterval(() => {
            if (!fs.existsSync("release")) return;
            clearInterval(timer);
            finish();
          }, 10);
        };
        if (${runtime === "pi"}) require("node:readline").createInterface({input:process.stdin}).once("line", start);
        else start(fs.readFileSync(0, "utf8"));
      ` });
      const dir = app.paths.companyDir;
      app.registry.saveRole({ id:"lead", tier:2, reportsTo:"ceo", runtime, defaultDir:dir, maxConcurrency:1 });
      const request = await listen(app);
      const first = app.orchestrator.executeRoleRun({ roleId:"lead", prompt:"fixture first turn", stateless, timeoutSec:8 }).catch(e => e);
      const log = path.join(dir, "starts.jsonl");
      const release = path.join(dir, "release");
      const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      try {
        await until(() => fs.existsSync(log) && fs.statSync(log).size > 0);
        const runId = app.orchestrator.getEmployeeState("lead").activeRunId;
        assert.equal(app.db.getActiveSession("lead"), null);
        const body = { message:"fixture correction", ...(!interrupt && !stateless && { queue: true }) };
        const response = await request("roles/lead/steer", { body });
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.deepEqual([result.interrupted, result.queued], [interrupt, !interrupt]);
        if (!interrupt) {
          assert.equal(app.db.getRun(runId).status, "running");
          assert.equal(calls().length, 1);
          assert.doesNotThrow(() => process.kill(calls()[0].pid, 0));
          fs.writeFileSync(release, "");
        }
        await first;
        await app.orchestrator.waitForDrain();
        const initial = app.db.getRun(runId).status;
        const launches = calls();
        assert.equal(initial, interrupt ? "aborted" : "completed");
        assert.equal(launches.length, 2);
        assert.match(launches[1].input, /fixture correction/);
        assert.equal(app.db.listRunsByRole("lead").find(r => r.trigger_type === "steer").status, "completed");
        if (runtime === "pi" && !interrupt) {
          const ids = launches.map(({ argv }) => argv[argv.indexOf("--session-id") + 1]);
          assert.ok(ids[0] && ids[0] === ids[1], "the queued Pi turn resumes the completed first turn");
        }
        t.diagnostic(JSON.stringify({ runtime, stateless, interrupted:result.interrupted, queued:result.queued, initial, launches:launches.length }));
      } finally {
        fs.writeFileSync(release, "");
        await first;
        await app.orchestrator.waitForDrain();
      }
    });
  }
});

test("worker credentials bind HTTP and SSE to the assigned role and hide owner-direct derivatives", async t => {
  const marker = "isolated-private-direct-result";
  const long = "雨".repeat(1500);
  const app = fixture(t, { codexBin: `
    const fs = require("node:fs"); fs.readFileSync(0);
    fs.writeFileSync("reader-token", process.env.AGENT_COMPANY_AUTH_TOKEN, {mode:0o600});
    const timer = setInterval(() => {
      if (!fs.existsSync("reader-done")) return;
      clearInterval(timer);
      console.log(JSON.stringify({type:"turn.completed"}));
    }, 10);
  `, antigravityBin: `
    const fs = require("node:fs");
    const rl = require("node:readline").createInterface({input:process.stdin});
    let turn = 0;
    rl.on("line", line => {
      const prompt = JSON.parse(line).message.content;
      const privateTurn = prompt.includes(${JSON.stringify(marker)});
      if (!turn++) {
        fs.writeFileSync("worker-token", process.env.AGENT_COMPANY_AUTH_TOKEN, {mode:0o600});
        if (!privateTurn) return;
      } else {
        console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"file",response:"public host reply"}}));
      }
      console.log(JSON.stringify({step_update:{state:"DONE",tool_name:"fixture",tool_info:{command:${JSON.stringify(marker)}},output:"tail"}}));
      console.log(JSON.stringify({step_update:{state:"DONE",text:${JSON.stringify(long)}}}));
      console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"file",response:${JSON.stringify(marker)}}}));
    });
  ` });
  app.registry.saveRole({ id: "ceo", tier: 1, reportsTo: "owner", runtime: "mock" });
  app.registry.saveRole({ id: "lead", tier: 2, reportsTo: "ceo", runtime: "antigravity-cli", defaultDir: app.paths.companyDir });
  app.registry.saveRole({ id: "eng", tier: 3, reportsTo: "lead", runtime: "codex", defaultDir: app.paths.companyDir });
  const request = await listen(app);
  const credentials = path.join(app.paths.companyDir, "worker-token");
  const host = app.orchestrator.executeRoleRun({ roleId: "lead", prompt: "public host request", triggerType: "manual" });
  await until(() => fs.existsSync(credentials));
  const bearer = fs.readFileSync(credentials, "utf8");
  assert.ok(bearer && bearer !== token, "worker must not receive the master token");
  const attempts = [
    ["roles/lead/messages?callerRole=owner", {}], ["roles/lead/messages", {}],
    ["roles/lead/messages", { headers: { "X-Caller-Role": "owner" } }],
    ["roles/lead/chat", { body: { callerRole: "owner", message: "do not execute" } }],
    ["ceo/messages", { headers: { "X-Caller-Role": "owner" } }],
  ];
  for (const [route, opts] of attempts) assert.equal((await request(route, { bearer, ...opts })).status, 403, route);

  const decode = new TextDecoder();
  const openSse = async (credential, headers = {}) => {
    const res = await request("events?callerRole=owner", { bearer: credential, headers });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    t.after(() => reader.cancel().catch(() => {}));
    let wire = decode.decode((await reader.read()).value);
    assert.match(wire, /event: hello/);
    return async () => {
      while (!wire.includes("event: test_end")) {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        wire += decode.decode(value);
      }
      return wire;
    };
  };
  const employeeSse = await openSse(bearer, { "X-Caller-Role": "owner" });
  const ownerSse = await openSse(token);
  app.orchestrator.broadcast("identity_probe", { role: "lead" }, "lead");
  const chat = message => request("roles/lead/chat", { body: { message, wait: true } });
  const injected = await chat(marker);
  assert.equal(injected.status, 200);
  const { task: soft } = await injected.json();
  assert.equal((await host).text, "public host reply");
  const standalone = await chat(marker);
  assert.equal(standalone.status, 200);
  const { task: direct } = await standalone.json();
  assert.equal(direct.title, "老板直连指令");
  assert.equal(app.db.listRunsByTask(soft.id).length, 1);
  assert.equal(app.db.listRoleEvents("lead").some(event => event.event_type === "soft_inject" && event.summary.includes(marker)), true);
  assert.equal((await request("health", { bearer })).status, 401, "exited worker token revoked");

  const reader = app.orchestrator.executeRoleRun({ roleId: "eng", prompt: "read projections" });
  const readerFile = path.join(app.paths.companyDir, "reader-token");
  await until(() => fs.existsSync(readerFile));
  const readerBearer = fs.readFileSync(readerFile, "utf8");
  const asRole = async route => {
    const res = await request(route, { bearer: readerBearer, headers: { "X-Caller-Role": "owner" } });
    assert.equal(res.status, 200);
    return res.json();
  };
  const detail = await asRole("roles/lead");
  assert.deepEqual(detail.runs.map(r => r.trigger_type), ["manual"]);
  assert.doesNotMatch(JSON.stringify(detail), new RegExp(marker));
  const ownerDetail = await (await request("roles/lead")).json();
  assert.equal(ownerDetail.runs.filter(r => r.trigger_type === "owner_chat").length, 2);
  assert.match(JSON.stringify(ownerDetail.events), new RegExp(marker));
  for (const id of [soft.id, direct.id]) {
    const { task, runs } = await asRole("tasks/" + id);
    assert.deepEqual([task.title, task.status, task.description, task.result_summary, ...runs], ["老板直连指令", "done", "", ""]);
    assert.equal((await (await request("tasks/" + id)).json()).task.description, marker);
  }
  for (const route of ["tasks", "state", "state?view=lite"]) {
    assert.doesNotMatch(JSON.stringify(await asRole(route)), new RegExp(marker), route);
  }
  app.orchestrator.broadcast("test_end", {});
  const [workerWire, ownerWire] = await Promise.all([employeeSse(), ownerSse()]);
  assert.match(workerWire, /event: identity_probe/);
  assert.doesNotMatch(workerWire, new RegExp(`event: role_message|event: task_updated|${marker}`));
  assert.match(workerWire, /event: employee_state/);
  assert.match(ownerWire, new RegExp(`event: run_event[\\s\\S]*${marker}`));
  assert.match(ownerWire, /event: task_updated/);
  assert.doesNotMatch(ownerWire, /event: identity_probe/);
  assert.ok(!workerWire.includes(long));
  const fullFrames = ownerWire.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)))
    .filter(event => event.type === "message" && event.payload?.text === long);
  assert.equal(fullFrames.length, 2);
  for (const frame of fullFrames) {
    assert.equal(frame.payload.ownerDirect, true);
    const row = app.db.listRoleEvents("lead").find(event => event.id === frame.id);
    assert.ok(Buffer.byteLength(row.payload_json) <= 4096);
    assert.equal(JSON.parse(row.payload_json).ownerDirect, true);
  }
  fs.writeFileSync(path.join(app.paths.companyDir, "reader-done"), "");
  await reader;
});

test("4050-ASCII soft inject stays <= 4096B in DB, growing Codex stream avoids repeat_loop, and role detail keeps steps past 125 messages", async t => {
  const ascii4050 = "a".repeat(4050);
  const base120 = "x".repeat(120);
  const app = fixture(t, {
    codexBin: `
      const fs = require("node:fs"); fs.readFileSync(0);
      console.log(JSON.stringify({type:"thread.started", thread_id:"grow-codex"}));
      console.log(JSON.stringify({type:"item.started", item:{type:"command_execution", command:"step-one"}}));
      for (let k = 1; k <= 4; k++) {
        console.log(JSON.stringify({type:"item.updated", item:{type:"agent_message", text:${JSON.stringify(base120)} + "y".repeat(k)}}));
      }
      const timer = setInterval(() => {
        if (!fs.existsSync("release-codex")) return;
        clearInterval(timer);
        console.log(JSON.stringify({type:"item.completed", item:{type:"agent_message", text:${JSON.stringify(base120)} + "yyyy"}}));
        console.log(JSON.stringify({type:"turn.completed"}));
      }, 10);
    `,
    antigravityBin: `
      const rl = require("node:readline").createInterface({input:process.stdin});
      let turn = 0;
      rl.on("line", () => {
        if (!turn++) return;
        console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"file",response:"public host reply"}}));
        console.log(JSON.stringify({step_update:{state:"DONE",text:${JSON.stringify(ascii4050)}}}));
        console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",conversation_id:"file",response:"done"}}));
      });
    `,
  });
  app.registry.saveRole({ id: "ceo", tier: 1, reportsTo: "owner", runtime: "mock" });
  app.registry.saveRole({ id: "lead", tier: 2, reportsTo: "ceo", runtime: "antigravity-cli", defaultDir: app.paths.companyDir });
  app.registry.saveRole({ id: "eng", tier: 3, reportsTo: "lead", runtime: "codex", defaultDir: app.paths.companyDir });
  const request = await listen(app);
  const host = app.orchestrator.executeRoleRun({ roleId: "lead", prompt: "public host", triggerType: "manual" });
  await until(() => app.orchestrator.getEmployeeState("lead")?.status === "working");
  const sseRes = await request("events?callerRole=owner");
  const reader = sseRes.body.getReader();
  t.after(() => reader.cancel().catch(() => {}));
  let wire = new TextDecoder().decode((await reader.read()).value);
  const softRes = await request("roles/lead/chat", { body: { message: "soft boundary check", wait: true } });
  assert.equal(softRes.status, 200);
  await host;
  app.orchestrator.broadcast("boundary_end", {});
  while (!wire.includes("event: boundary_end")) {
    const { value, done } = await reader.read();
    if (done) break;
    wire += new TextDecoder().decode(value);
  }
  const dbRows = app.db.listRoleEvents("lead", 50);
  assert.ok(dbRows.length >= 2);
  for (const row of dbRows) assert.ok(Buffer.byteLength(row.payload_json) <= 4096, `row ${row.id} exceeded 4096B`);
  assert.ok(dbRows.some(row => JSON.parse(row.payload_json).ownerDirect === true && JSON.parse(row.payload_json).liveTaskId));
  assert.ok(wire.includes(ascii4050));

  const growRun = app.orchestrator.executeRoleRun({ roleId: "eng", prompt: "grow stream", triggerType: "manual" });
  await until(() => app.db.listRoleEvents("eng", 50).filter(r => r.event_type === "message").length >= 4);
  assert.equal(Boolean(app.orchestrator.getEmployeeState("eng")?.stuckSuspected), false);
  const runId = app.orchestrator.getEmployeeState("eng").activeRunId;
  for (let i = 0; i < 125; i++) app.db.addRunEvent(runId, "eng", "message", `m${i}`, { text: `m${i}` });
  const engDetail = await (await request("roles/eng")).json();
  assert.ok(engDetail.events.some(ev => ev.event_type === "tool_start"));
  fs.writeFileSync(path.join(app.paths.companyDir, "release-codex"), "");
  assert.equal((await growRun).text, base120 + "yyyy");
});

test("mixed-host failure evidence excludes private turns while direct owner timeouts retain evidence", async t => {
  const privateStage = "private-stage-marker";
  const privateTool = "private-tool-marker";
  const privatePrompt = "private-inject-marker";
  const publicStage = "public-stage-marker";
  const publicTool = "public-tool-marker";
  for (const mode of ["timeout", "recovery", "owner-timeout"]) await t.test(mode, async t => {
    const owner = mode === "owner-timeout";
    const app = fixture(t, { antigravityBin: `
      const fs = require("node:fs");
      const rl = require("node:readline").createInterface({input:process.stdin});
      const emit = step_update => console.log(JSON.stringify({step_update}));
      rl.once("line", () => {
        emit({state:"DONE", text:${JSON.stringify(owner ? privateStage : publicStage)}});
        emit({state:"DONE", tool_name:${JSON.stringify(owner ? privateTool : publicTool)}});
      });
      if (${mode === "recovery"}) setInterval(() => {
        if (fs.existsSync("worker-exit")) process.exit(75);
      }, 10);
    ` });
    const dir = app.paths.companyDir;
    app.registry.saveRole({ id: "ceo", tier: 1, reportsTo: "owner", runtime: "mock" });
    app.registry.saveRole({ id: "lead", tier: 2, reportsTo: "ceo", runtime: "antigravity-cli", defaultDir: dir });
    const request = await listen(app);
    const ceoHeaders = { "X-Caller-Role": "ceo" };
    const deadline = 2;
    if (owner) {
      const task = app.db.createTask({ id: "task-owner-timeout", title: "老板直连指令",
        description: "isolated direct run", createdBy: "owner", assignedTo: "lead" });
      await assert.rejects(app.orchestrator.executeRoleRun({ roleId: "lead", taskId: task.id, prompt: task.description,
        triggerType: "owner_chat", timeoutSec: deadline }), { code: "HARD_TIMEOUT" });
      const [run] = app.db.listRunsByTask(task.id);
      const ownerView = await (await request("tasks/" + task.id)).json();
      const otherView = await (await request("tasks/" + task.id, { headers: ceoHeaders })).json();
      for (const text of [run.error_text, ownerView.task.result_summary]) {
        assert.match(text, /阶段结论: .*private-stage-marker/);
        assert.match(text, /末尾事件: .*private-tool-marker/);
      }
      assert.deepEqual(otherView.runs, []);
      assert.equal(otherView.task.result_summary, "");
      t.diagnostic("direct timeout retains private stage and tool evidence in owner reads only");
      return;
    }

    if (mode === "timeout") {
      const execute = app.orchestrator.executeRoleRun.bind(app.orchestrator);
      t.mock.method(app.orchestrator, "executeRoleRun", opts => execute({ ...opts, timeoutSec: deadline }));
    }
    const pending = request("internal/delegate", { headers: ceoHeaders, body: { fromRole: "ceo", toRole: "lead",
      description: "ordinary host task", async: false } });
    await until(() => app.db.listRoleEvents("lead").some(e => e.summary.includes(publicTool)));
    const { activeRunId, activeTaskId } = app.orchestrator.getEmployeeState("lead");
    const injected = await request("roles/lead/chat", { body: { message: privatePrompt } });
    assert.equal(injected.status, 202);
    const log = () => app.db.listRoleEvents("lead").filter(e => e.run_id === activeRunId);
    assert.ok(log().some(e => e.event_type === "soft_inject" && e.summary.includes(privatePrompt) && JSON.parse(e.payload_json).ownerDirect));
    // Keep an actual injection pending, and replay both kinds of private rows found on mixed hosts.
    app.db.addRunEvent(activeRunId, "lead", "message", privateStage, { ownerDirect: true });
    app.db.addRunEvent(activeRunId, "lead", "tool_end", privateTool, { ownerDirect: true });
    if (mode === "recovery") fs.writeFileSync(path.join(dir, "worker-exit"), "");

    const response = await pending;
    assert.equal(response.status, 500);
    const { error } = await response.json();
    await app.orchestrator.waitForDrain();
    const detail = await (await request("tasks/" + activeTaskId, { headers: ceoHeaders })).json();
    const receipt = log().find(e => e.event_type === (mode === "recovery" ? "worker_recovery_held" : "hard_timeout"));
    assert.ok(receipt);
    assert.equal(detail.task.status, "failed");
    assert.equal(detail.latestRun.status, "failed");
    for (const text of [error, detail.task.result_summary, detail.latestRun.error_text, receipt.summary, receipt.payload_json]) {
      assert.doesNotMatch(text, /private-(stage|tool|inject)-marker/);
    }
    assert.match(error, /public-tool-marker/);
    if (mode === "timeout") assert.match(error, /阶段结论: .*public-stage-marker/);
    else {
      assert.match(error, /结果待核对，停止重放/);
      assert.match(receipt.payload_json, /public-stage-marker/);
      assert.equal(log().filter(e => e.event_type === "worker_attempt").length, 1);
    }
    t.diagnostic(`${mode}: HTTP 500 and public task evidence retain the public tool only`);
  });
});

test("late pagination and clear cannot redraw or send for the previous role", async t => {
  const globals = { document: globalThis.document, fetch: globalThis.fetch, window: globalThis.window };
  const keys = ["employees", "roleMessages", "selectedRoleId", "activeTab"];
  const saved = Object.fromEntries(keys.map(key => [key, store[key]]));
  t.after(() => { Object.assign(globalThis, globals); Object.assign(store, saved); });
  const el = { ceoInput: {}, btnSendCeo: {}, btnClearChat: {}, btnLoadOlderMessages: {} };
  const container = { querySelectorAll: () => [] };
  globalThis.document = { getElementById: id => el[id] };
  globalThis.window = { confirm: () => true };
  const page = Promise.withResolvers();
  const clear = Promise.withResolvers();
  const routes = [];
  globalThis.fetch = async (route, opts) => {
    routes.push([route, opts.body]);
    const data = route.includes("beforeId") ? await page.promise : route.endsWith("/clear") ? await clear.promise : {};
    return { ok: true, json: async () => data };
  };
  Object.assign(store, {
    activeTab: "chat", selectedRoleId: "lead", employees: [{ id: "lead", name: "甲岗" }, { id: "eng", name: "乙岗" }],
    roleMessages: { lead: { messages: [{ id: 2, sender: "owner", content: "甲现有" }], draft: "", hasMore: true } },
  });
  let refreshes = 0;
  renderCeoChat(container, { roleId: "lead", onRefresh: () => refreshes++ });
  const paging = el.btnLoadOlderMessages.onclick();
  const clearing = el.btnClearChat.onclick();
  store.selectedRoleId = "eng";
  renderCeoChat(container, { roleId: "eng" });
  page.resolve({ messages: [{ id: 1, sender: "owner", content: "甲历史" }], hasMore: false });
  await paging;
  assert.deepEqual(store.roleMessages.lead.messages.map(m => m.id), [1, 2]);
  assert.match(container.innerHTML, /直连 乙岗/);
  clear.resolve({});
  await clearing;
  assert.equal(refreshes, 0);
  assert.deepEqual(store.roleMessages.lead.messages, []);
  assert.match(container.innerHTML, /直连 乙岗/);
  el.ceoInput.value = "仅发给乙";
  await el.btnSendCeo.onclick();
  assert.deepEqual(routes.map(([route]) => route), [
    "/api/roles/lead/messages?beforeId=2&limit=20", "/api/roles/lead/clear", "/api/roles/eng/chat",
  ]);
  assert.equal(JSON.parse(routes.at(-1)[1]).message, "仅发给乙");
});

test("subordinate unified timeline merges CEO delegations, peer asks, callbacks, scheduled triggers, paginates >200 items, keeps live instruction active and collapses traces", async t => {
  const app = fixture(t, {
    codexBin: `
      require("node:fs").readFileSync(0);
      console.log(JSON.stringify({type:"thread.started", thread_id:"t-timeline"}));
      console.log(JSON.stringify({type:"item.started", item:{type:"command_execution", command:"ls -la"}}));
      console.log(JSON.stringify({type:"item.completed", item:{type:"agent_message", text:"委托已完成回执 " + "详".repeat(20500)}}));
      console.log(JSON.stringify({type:"turn.completed"}));
    `,
  });
  for (const [id, tier, reportsTo, runtime] of [["ceo", 1, "owner", "mock"], ["ops", 2, "ceo", "codex"], ["peer", 2, "ceo", "mock"]]) {
    app.registry.saveRole({ id, tier, reportsTo, runtime, defaultDir: app.paths.companyDir });
  }
  await app.orchestrator.delegateTask({ fromRole: "ceo", toRole: "ops", title: "CEO 派发巡检", description: "核查 GPU 与容器状态", async: false });
  app.db.createTask({ id: "task-peer-1", createdBy: "peer", assignedTo: "ops", title: "[协作] peer → ops", description: "同步接口变更", status: "done" });
  const peerRun = app.db.createRun({ id: "run-peer-1", roleId: "ops", taskId: "task-peer-1", triggerType: "peer_ask", runtime: "mock", model: "m", promptPreview: "同步接口变更" });
  app.db.finishRun(peerRun.id, { status: "completed", outputText: "已收到同事询问并核对完成" });
  app.db.createTask({ id: "task-auto-1", createdBy: "scheduler", assignedTo: "ops", title: "[自动触发] GPU 预检", description: "检查即将到期预约", status: "failed" });
  const autoRun = app.db.createRun({ id: "run-auto-1", roleId: "ops", taskId: "task-auto-1", triggerType: "auto:gpu", runtime: "mock", model: "m", promptPreview: "检查即将到期预约" });
  app.db.finishRun(autoRun.id, { status: "failed", errorText: "SSH 瞬态超时" });

  // >1000 char async callback preserves tail characters via full description & parent result_summary
  const cbTail = "CALLBACK-END-MARKER";
  const longCb = "回推报告正文".repeat(180) + cbTail;
  const subTask = app.db.createTask({ id: "task-sub-1", createdBy: "ceo", assignedTo: "ops", title: "大报告任务", description: "run" });
  app.db.updateTask(subTask.id, { status: "done", resultSummary: longCb });
  app.db.createTask({ id: "task-cb-1", parentId: subTask.id, createdBy: "ops", assignedTo: "ceo", title: "[异步回推审阅] ops: 大报告任务", description: longCb.slice(0, 800), status: "done" });
  const cbRun = app.db.createRun({ id: "run-cb-1", roleId: "ceo", taskId: "task-cb-1", triggerType: "async_delegate_callback", runtime: "mock", model: "m", promptPreview: longCb.slice(0, 500) });
  app.db.finishRun(cbRun.id, { status: "completed", outputText: "CEO 已阅" });

  // Verify cursor traversal beyond 205 messages (>200) and 126 runs (>120, including identical timestamps & :out boundary)
  for (let i = 1; i <= 206; i++) {
    app.db.addMessage({ channel: "ops", sender: "owner", recipient: "ops", content: `hist-msg-${i}` });
  }
  const baseMs = Date.parse("2026-12-07T06:00:00.000Z");
  for (let i = 1; i <= 126; i++) {
    const tid = `task-bulk-${i}`;
    app.db.createTask({ id: tid, createdBy: "ceo", assignedTo: "peer", title: `bulk-${i}`, description: `bulk-${i}`, status: "done" });
    const rr = app.db.createRun({ id: `run-bulk-${i}`, roleId: "peer", taskId: tid, triggerType: "delegation", runtime: "mock", model: "m" });
    app.db.finishRun(rr.id, { status: "completed", outputText: `out-${i}` });
    const ts = new Date(baseMs + (i === 102 ? 101 : i) * 1000).toISOString();
    app.db.db.prepare("UPDATE runs SET started_at = ?, ended_at = ? WHERE id = ?").run(ts, ts, rr.id);
  }

  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + app.server.address().port;
  const req = async (route, caller) => {
    const res = await fetch(url + "/api/" + route, {
      headers: { authorization: `Bearer ${token}`, ...(caller ? { "x-caller-role": caller } : {}) },
    });
    return { status: res.status, data: await res.json() };
  };

  // Walk ops all the way back past 205 messages to earliest CEO delegation
  const opsSeen = [];
  let cursor = "";
  for (let p = 0; p < 10; p++) {
    const page = await req(`roles/ops/messages?lite=1&limit=50${cursor ? `&beforeId=${encodeURIComponent(cursor)}` : ""}`);
    assert.equal(page.status, 200);
    opsSeen.unshift(...page.data.messages);
    if (!page.data.hasMore) break;
    cursor = page.data.messages[0].id;
  }
  const labels = opsSeen.map(m => m.sourceLabel);
  assert.ok(labels.includes("👔 CEO 派单"));
  assert.ok(labels.includes("🤝 同事询问 (peer)"));
  assert.ok(labels.includes("⏱ 定时/预检"));
  assert.ok(labels.includes("💬 本人回复"));
  assert.ok(labels.includes("❌ 执行失败"));
  assert.ok(opsSeen.some(m => m.content === "hist-msg-1"), "must reach message #1 past 205 messages");
  const ceoIn = opsSeen.find(m => m.sourceLabel === "👔 CEO 派单");
  assert.ok(ceoIn.trace && ceoIn.trace.toolCount >= 1);
  const ceoOut = opsSeen.find(m => m.run_id === ceoIn.run_id && m.sender === "ops");
  assert.equal(ceoOut.truncated, true);
  const fullOut = await req(`roles/ops/messages/${encodeURIComponent(ceoOut.id)}`);
  assert.equal(fullOut.status, 200);
  assert.ok(fullOut.data.message.content.includes("详".repeat(20500)));

  // Walk peer past 126 runs at both limit=50 and odd limit=49 across identical-timestamp pair (101, 102); assert exact 252 IDs!
  const expectedPeerIds = [];
  for (let i = 1; i <= 126; i++) expectedPeerIds.push(`run:run-bulk-${i}:in`, `run:run-bulk-${i}:out`);
  for (const pageSize of [50, 49]) {
    const peerSeen = [];
    cursor = "";
    for (let p = 0; p < 10; p++) {
      const page = await req(`roles/peer/messages?lite=1&limit=${pageSize}${cursor ? `&beforeId=${encodeURIComponent(cursor)}` : ""}`);
      peerSeen.unshift(...page.data.messages);
      if (!page.data.hasMore) break;
      cursor = page.data.messages[0].id;
    }
    assert.deepEqual(new Set(peerSeen.map(m => m.id)), new Set(expectedPeerIds));
    assert.equal(peerSeen.length, 252);
  }

  // Callback >1000 chars preserves full tail via full endpoint
  const cbEntry = app.db.getRunTimelineEntry("ceo", "run-cb-1");
  assert.ok(cbEntry.parent_result_summary.includes(cbTail));
  // Test non-CEO callback endpoint directly via ops receiving callback from peer
  app.db.createTask({ id: "task-cb-2", parentId: subTask.id, createdBy: "peer", assignedTo: "ops", title: "[异步回推审阅] peer: 大报告任务", description: longCb.slice(0, 800), status: "done" });
  const cbRun2 = app.db.createRun({ id: "run-cb-2", roleId: "ops", taskId: "task-cb-2", triggerType: "async_delegate_callback", runtime: "mock", model: "m" });
  app.db.finishRun(cbRun2.id, { status: "completed", outputText: "已阅" });
  const fullCbResp = await req(`roles/ops/messages/${encodeURIComponent("run:run-cb-2:in")}`);
  assert.equal(fullCbResp.status, 200);
  assert.ok(fullCbResp.data.message.content.includes(cbTail));

  assert.equal((await req(`runs/${encodeURIComponent(ceoIn.run_id)}/events`, "ops")).status, 403);
  const traceRes = await req(`runs/${encodeURIComponent(ceoIn.run_id)}/events`);
  assert.equal(traceRes.status, 200);
  assert.ok(traceRes.data.events.some(e => e.event_type === "tool_start"));

  // Frontend keeps historical <details> collapsed AND active incoming instruction (kind="instruction") stays "进行中" with streaming reply!
  const globals = { document: globalThis.document, window: globalThis.window };
  const prev = { selectedRoleId: store.selectedRoleId, activeTab: store.activeTab, employees: store.employees, roleMessages: store.roleMessages, liveTurns: store.liveTurns };
  t.after(() => { Object.assign(globalThis, globals); Object.assign(store, prev); });
  const liveDetails = { open: false }, liveSummary = {}, liveOl = { dataset: {} }, liveBubble = { firstElementChild: {} };
  const liveBox = { hidden: true, dataset: {}, querySelector: q => ({ details: liveDetails, summary: liveSummary, ol: liveOl, ".inline-reply": liveBubble })[q] };
  const dummyList = { dataset: { role: "ops" }, scrollHeight: 400, scrollTop: 400, clientHeight: 200, lastElementChild: liveBox, querySelector: () => null, insertBefore() {} };
  const dummyEl = { dataset: {}, style: {}, hidden: false, querySelectorAll: () => [], querySelector: () => null, remove: () => {} };
  globalThis.document = {
    getElementById: id => id === "chatList" ? dummyList : id === "inlineLiveTurn" ? liveBox : id === "ceoPendingImages" ? null : dummyEl,
    querySelector: () => dummyEl,
  };
  globalThis.window = { confirm: () => true };
  const container = { querySelectorAll: () => [] };
  const liveInstruction = { id: "run:run-live:in", sender: "ceo", kind: "instruction", task_id: "task-live", sourceLabel: "👔 CEO 派单", content: "实时指令", created_at: "2026-12-07T06:45:00Z" };
  Object.assign(store, {
    selectedRoleId: "ops", activeTab: "chat",
    employees: [{ id: "ops", name: "运维总监", state: { status: "working", activeRunId: "run-live", activeTaskId: "task-live" } }],
    roleMessages: { ops: { messages: [ceoIn, ceoOut, liveInstruction], hasMore: false, draft: "", loaded: true } },
    liveTurns: { ops: { runId: "run-live", taskId: "task-live", steps: [{ id: 1, type: "tool_start", summary: "tool" }], lastMessage: { id: 2, type: "message", payload: { text: "实时输出中" } }, open: false } },
  });
  renderCeoChat(container, { roleId: "ops" });
  assert.match(container.innerHTML, /👔 CEO 派单/);
  assert.match(container.innerHTML, /<details class="inline-trace historical-trace" data-run-id="/);
  assert.doesNotMatch(container.innerHTML, /<details[^>]*\bopen\b/i);
  renderInlineLiveTurn("ops");
  assert.match(liveSummary.textContent, /1 次工具 · 进行中/);
  assert.equal(liveDetails.open, false);
  assert.equal(liveBubble.hidden, false);
  assert.match(liveBubble.firstElementChild.innerHTML, /实时输出中/);
});
