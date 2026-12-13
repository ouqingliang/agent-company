import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createCompanyApp } from "../src/server.mjs";
import { CompanyDatabase } from "../src/storage/database.mjs";
import { buildResumeRoleAnchor, buildRoleSystemPrompt } from "../src/execution/prompt-builder.mjs";
import { sendOwnerMessageToRole } from "../src/core/ceo-ops.mjs";

async function setup(t, legacy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-activity-"));
  const dbPath = path.join(dir, "company.db");
  if (legacy) {
    const db = new CompanyDatabase(dbPath);
    legacy(db);
    db.close();
  }
  const opts = { startBackground: false, dbPath, companyDir: dir };
  const app = createCompanyApp(opts);
  t.after(() => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { orchestrator: orch, db } = app;
  for (const [id, tier, reportsTo] of [["ceo", 1, "owner"], ["lead", 2, "ceo"], ["peer", 2, "ceo"], ["dev", 3, "lead"]]) {
    app.registry.saveRole({ id, tier, reportsTo, runtime: "mock", maxConcurrency: 3, defaultDir: dir });
  }
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const events = [];
  orch.on("sse", e => {
    if (e.type !== "chat_activity") return;
    assert.equal(e.recipient, "owner");
    events.push(e.data.message);
  });
  const get = (role, query = "", caller = "owner") => fetch(
    `http://127.0.0.1:${app.server.address().port}/api/${role === "ceo" ? "ceo" : "roles/" + role}/messages${query}`,
    { headers: { "x-caller-role": caller } });
  const read = async (role, query) => (await (await get(role, query)).json()).messages;
  const topic = role => orch.createRoleTopicSession(role, { title: "独立话题", createdBy: "owner" }).id;
  return { db, orch, events, topic, get, read, opts };
}

test("the sender and receiver see a preemption once, with the original instruction, full detail and one callback", async t => {
  const { orch, db, events, topic, read, get } = await setup(t);
  const a = topic("ceo"), b = topic("ceo"), lead = topic("lead");
  const task = await orch.delegateTask({ fromRole:"ceo", callerSessionId:a, toRole:"lead", targetSessionId:lead,
    description:"先核对 __SIMULATE_SLOW_MS:200__", async:true, wakeCaller:true });
  const message = "<b>立即改用</b>" + "长内容".repeat(6800) + "末尾";
  assert.ok(orch.steerRole("lead", { requestedBy:"ceo", message, callerSessionId:a, sessionId:lead }).interrupted);
  await orch.waitForDrain();
  assert.equal(db.getTask(task.taskId).status, "done");
  for (const [role, session] of [["ceo", a], ["lead", lead]]) {
    const rows = await read(role, "?lite=1&sessionId=" + session);
    assert.deepEqual(rows.map(m => m.id), events.filter(m => m.channel === role).map(m => m.id));
    assert.deepEqual(rows.map(m => m.action), ["delegate_async","steer_interrupt","callback"]);
    assert.equal(rows[1].recipient, "lead");
    assert.ok(rows[1].truncated);
    assert.equal((await (await get(role, "/" + rows[1].id)).json()).message.content, message);
    assert.equal((await get(role, "/" + rows[1].id, "peer")).status, 403);
    assert.deepEqual((await read(role, "?limit=1&beforeId=" + rows[2].id)).map(m => m.id), [rows[1].id]);
  }
  assert.deepEqual(await read("ceo", "?sessionId=" + b), []);
  assert.equal((await read("ceo","?view=overview")).length, 3);
  assert.equal(db.listMessages("ceo").length, 0);
  assert.equal(db.hasCeoReplyForTask(task.taskId), false);
});

test("peer answers follow the request topic, failures close the exchange, owner steers stay private", async t => {
  const { orch, events, topic, read } = await setup(t);
  const a = topic("ceo"), l = topic("lead");
  await orch.delegateTask({ fromRole:"ceo", callerSessionId:a, toRole:"lead", targetSessionId:l, description:"对照" });
  const ask = { fromRole:"lead", callerSessionId:l, toRole:"peer", message:"口径一致吗", async:true };
  await orch.askPeer(ask);
  assert.equal((await orch.askPeer(ask)).duplicate, true);
  await orch.waitForDrain();
  await assert.rejects(orch.askPeer({ ...ask, async:false, message:"__SIMULATE_ERROR__" }));
  await assert.rejects(orch.delegateTask({ fromRole:"lead", callerSessionId:l, toRole:"dev", description:"__SIMULATE_ERROR__" }));
  await orch.waitForDrain();
  const ceo = (await read("ceo", "?sessionId=" + a)).filter(m => m.kind === "activity");
  assert.deepEqual(ceo.map(m => m.action), ["delegate","reply","ask_async","answer","ask","failed","delegate","failed"]);
  orch.steerRole("lead", { requestedBy:"owner", sessionId:l, message:"直连私有内容" });
  await orch.waitForDrain();
  assert.deepEqual(events.slice(-2).map(m => [m.channel,m.action]), [["lead","steer"],["lead","steer_reply"]]);
  assert.ok(!(await read("ceo")).some(m => m.content.includes("直连私有内容")));
});

test("each batch has one activity summary and formal delivery still requires CEO notify_owner", async t => {
  const { orch, db, topic, read } = await setup(t);
  for (const notifyOwner of [true,false]) {
    const a = topic("ceo");
    await orch.delegateBatch({ fromRole:"ceo", callerSessionId:a, notifyOwner, tasks:[
      {to:"lead", task:"复核"}, {to:"peer",task:"对照"},
    ] });
    await orch.waitForDrain();
    const rows = await read("ceo","?sessionId=" + a);
    assert.deepEqual(rows.filter(m => m.action).map(m => m.action), ["batch","batch","batch_reply","batch_reply","batch_callback"]);
    assert.equal(db.listMessages("ceo", { sessionId:a }).length, Number(notifyOwner));
  }
});

test("historical steer previews are marked, never redelivered and not re-imported after clearing", async t => {
  const { db, opts, events, read } = await setup(t, old => {
    old.createRun({ id:"old", triggerType:"steer", roleId:"lead", runtime:"mock", model:"mock",
      promptPreview:"[上级动态纠偏 · 来自 ceo]\n" + "复核".repeat(300) });
    old.finishRun("old", { status:"completed" });
  });
  const rows = await read("ceo");
  assert.equal(rows.length, 1);
  assert.match(rows[0].content, /旧记录仅存预览/);
  assert.deepEqual(events, []);
  db.clearMessages("ceo");
  const reopened = createCompanyApp(opts);
  try {
    assert.equal(reopened.db.listMessages("ceo",{chat:true}).length, 0);
    assert.equal(reopened.db.listMessages("lead",{chat:true}).length, 1);
  } finally { reopened.close(); }
});

test("cold historical preemptions never display the assignment as the correction", async t => {
  const { read } = await setup(t, old => {
    for (const [id, promptPreview] of [
      ["cold", "旧派单\n\n[上级动态纠偏 · 来自 ceo]\n只读本句"],
      ["truncated", "[老板直连指令]\n" + "旧派单".repeat(200) + "\n[上级动态纠偏 · 来自 owner]\n已截断"],
    ]) {
      old.createRun({ id, triggerType:"steer", roleId:"lead", runtime:"mock", model:"mock", promptPreview });
      old.finishRun(id, { status:"completed" });
    }
  });
  assert.deepEqual((await read("ceo")).map(m => m.content), ["只读本句"]);
  assert.deepEqual((await read("lead")).map(m => m.content), ["只读本句", "（旧记录未保留纠偏正文）"]);
});

test("cold, resumed and injected turns follow the reply audience across tiers", async t => {
  const { orch } = await setup(t);
  for (const id of ["ceo","lead","dev"]) {
    const role = orch.registry.get(id);
    for (const build of [buildRoleSystemPrompt, buildResumeRoleAnchor]) {
      const args = { role, companyConfig:{name:"验收"}, otherSessions:[{id:"s",lastSummary:"老板，旧回复"}] };
      assert.match(build(args), /本轮为内部工作/);
      assert.doesNotMatch(build(args), /统一称呼|本轮直接回复老板|老板，旧回复/);
      assert.match(build({ ...args, ownerFacing:true }), /本轮直接回复老板/);
    }
  }
  const host = orch.executeRoleRun({roleId:"lead",prompt:"__SIMULATE_SLOW_MS:300__"});
  const peer = await orch.askPeer({fromRole:"peer",toRole:"lead",message:"请核验"});
  assert.match(peer.text,/soft_injected.*[\s\S]*本轮为内部工作/);
  const direct = await sendOwnerMessageToRole(orch,"lead","回复本窗口");
  assert.match(direct.reply.content,/soft_injected.*[\s\S]*本轮直接回复老板/);
  await host;
});

test("two queued corrections coalesce once and an idle steer callback stays in the supervisor's topic", async t => {
  const { orch, db, events, topic } = await setup(t);
  const a = topic("ceo"), l = topic("lead"), d = topic("dev");
  const parent = await orch.delegateTask({fromRole:"ceo",callerSessionId:a,toRole:"lead",targetSessionId:l,description:"核查"});
  await orch.delegateTask({fromRole:"lead",callerSessionId:l,toRole:"dev",targetSessionId:d,
    async:true,parentTaskId:parent.taskId,description:"等待核验 __SIMULATE_SLOW_MS:220__"});
  const correct = (message,queue) => orch.steerRole("dev",{requestedBy:"lead",callerSessionId:l,sessionId:d,message,queue});
  assert.ok(correct("核对时间",true).queued);
  assert.ok(correct("附上对照",true).queued);
  await orch.waitForDrain();
  const callbacks = () => db.listRunsByRole("lead").filter(r => r.trigger_type === "async_delegate_callback");
  assert.deepEqual(callbacks().map(r => r.session_id), [l]);
  assert.match(db.listRunsByRole("dev").find(r => r.trigger_type === "steer").prompt_preview, /核对时间[\s\S]*附上对照/);
  correct("补记结果",false);
  await orch.waitForDrain();
  assert.deepEqual(callbacks().map(r => r.session_id), [l, l]);
  const ceo = events.filter(m => m.channel === "ceo");
  assert.ok(ceo.every(m => m.session_id === a));
  assert.deepEqual(ceo.map(m => m.action),
    ["delegate","reply","delegate_async","steer_queue","steer_queue","reply","callback","steer","callback"]);
});

const failSteer = "核对失败项".padEnd(64) + "__SIMULATE_ERROR__";

test("queued steer failure reaches the requesting topic once, busy or idle", async t => {
  const { orch, db, topic } = await setup(t);
  const d = topic("dev");
  for (const busy of [true, false]) {
    const callerSessionId = topic("lead");
    const host = busy && orch.executeRoleRun({ roleId:"dev", sessionId:d, prompt:"__SIMULATE_SLOW_MS:80__" });
    const result = orch.steerRole("dev", { requestedBy:"lead", callerSessionId, sessionId:d, queue:true,
      message:failSteer });
    assert.equal(result.queued, busy);
    await host;
    await orch.waitForDrain();
    const replies = db.listRunsByRole("lead").filter(r => r.trigger_type === "async_delegate_callback" && r.session_id === callerSessionId);
    assert.deepEqual(replies.map(r => r.status), ["completed"]);
    assert.match(replies[0].prompt_preview, /纠偏失败[\s\S]*Simulated worker failure/);
  }
});

test("a CEO steer reuses the failure receipt and wakes only its originating topic", async t => {
  const { orch, db, topic } = await setup(t);
  const callerSessionId = topic("ceo"), sessionId = topic("lead");
  const job = await orch.delegateTask({fromRole:"ceo", callerSessionId, toRole:"lead", targetSessionId:sessionId,
    title:"原单", description:"先核验 __SIMULATE_SLOW_MS:100__", async:true, wakeCaller:true});
  assert.ok(orch.steerRole("lead",{requestedBy:"ceo", callerSessionId, sessionId, queue:true, message:failSteer}).queued);
  await orch.waitForDrain();
  const runs = db.listRunsByRole("ceo");
  assert.deepEqual(runs.map(r => [r.trigger_type, r.session_id, r.status]),
    Array(2).fill(["async_delegate_callback", callerSessionId, "completed"]));
  assert.equal(runs.filter(r => db.getTask(r.task_id).parent_id === job.taskId).length, 1);
  const failed = db.listRunsByRole("lead").find(r => r.trigger_type === "steer");
  const inbox = db.listCeoInbox();
  assert.deepEqual(inbox.map(i => i.status), ["processed", "processed"]);
  const receipt = inbox.find(i => i.title.startsWith("[纠偏失败]"));
  assert.ok(receipt.summary.includes(failed.id));
  assert.match(receipt.summary, /Simulated worker failure/);
  assert.ok(runs.some(r => r.prompt_preview.includes(receipt.summary)));
});

test("steer deduplication retains circuit alerts and escalation to a different recipient", async t => {
  const { orch, db, topic } = await setup(t);
  const callerSessionId = topic("ceo");
  orch.registry.saveRole({...orch.registry.get("lead"), circuitBreaker:{maxConsecutiveErrors:1}});
  orch.steerRole("lead", {requestedBy:"ceo", callerSessionId, message:failSteer});
  await orch.waitForDrain();
  assert.equal(orch.getEmployeeState("lead").status, "tripped");
  assert.ok(db.listMessages("ceo").some(m => m.kind === "alert" && m.content.includes("熔断")));
  assert.ok(db.listCeoInbox().some(i => i.priority === "urgent" && i.title.includes("熔断")));
  assert.equal(db.listRunsByRole("ceo").filter(r => r.trigger_type === "ceo_urgent_triage").length, 1);
  // The disabled manager cannot self-heal. An escalation must still reach the CEO.
  orch.steerRole("dev", {requestedBy:"lead", message:failSteer});
  await orch.waitForDrain();
  assert.ok(db.listCeoInbox().some(i => i.from_role === "dev" && i.priority === "urgent"));
  assert.equal(db.listRunsByRole("ceo").filter(r => r.trigger_type === "ceo_urgent_triage").length, 2);

  // During triage cooldown the routine callback must not acknowledge an unseen trip.
  orch.registry.saveRole({...orch.registry.get("peer"), circuitBreaker:{maxConsecutiveErrors:2}});
  await assert.rejects(orch.executeRoleRun({roleId:"peer", prompt:failSteer}), /Simulated worker failure/);
  await orch.waitForDrain();
  orch.steerRole("peer", {requestedBy:"ceo", callerSessionId, message:failSteer});
  await orch.waitForDrain();
  const alert = db.listCeoInbox().find(i => i.from_role === "peer" && i.title.includes("熔断"));
  assert.equal(alert.status, "unread");
});

test("old corrections separate cold takeovers, merged queues and quotations, and use the original callback topic", async t => {
  const { read } = await setup(t, db => {
    const run = (id, promptPreview, taskId = null, triggerType = "steer", roleId = "lead") => {
      db.createRun({ id, roleId, taskId, triggerType, promptPreview, sessionId:"worker", runtime:"mock", model:"mock" });
      db.finishRun(id, { status:"completed" });
    };
    const wrap = text => "[上级动态纠偏 · 来自 ceo]\n" + text + "\n\n请基于当前既有上下文调整方向并继续推进，无需重开会话。";
    run("one", wrap("周一"));
    run("two", wrap("周一") + "\n\n" + wrap("周二"));
    run("queued", (wrap("甲") + "\n\n---\n\n" + wrap("乙")).replaceAll("调整方向","立即调整方向"));
    const quote = "旧派单\n\n" + wrap("引用") + "长原件".repeat(200);
    db.createTask({ id:"job", createdBy:"ceo", assignedTo:"lead", title:"原单", description:quote });
    run("initial", quote, "job", "delegation");
    run("quoted", quote + "\n\n" + wrap("正文已截断"), "job");
    db.createRoleSession({ id:"worker", roleId:"lead", title:"收件", kind:"topic" });
    db.createRoleSession({ id:"later", roleId:"ceo", title:"无关", kind:"topic" });
    db.createTask({ id:"review", createdBy:"lead", assignedTo:"ceo", targetSessionId:"origin",
      title:"[异步回推审阅] lead: [纠偏完成] 周二", description:"结果" });
    run("return", "审阅", "review", "async_delegate_callback", "ceo");
    db.createTask({ id:"later-job", createdBy:"ceo", assignedTo:"lead", title:"后来派单", description:"无关",
      callerSessionId:"later", targetSessionId:"worker" });
  });
  const corrections = async (role, query) => (await read(role, query)).filter(m => m.action === "steer_history").map(m => m.content);
  assert.deepEqual(await corrections("lead"), ["周一", "周二", "甲", "乙", "（旧记录未保留纠偏正文）"]);
  assert.deepEqual(await corrections("ceo", "?sessionId=origin"), ["周二"]);
  assert.deepEqual(await corrections("ceo", "?sessionId=later"), []);
});
