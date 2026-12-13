import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCompanyApp } from "../src/server.mjs";

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "withdraw-"));
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  const o = app.orchestrator, db = app.db;
  for (const [id, tier, reportsTo] of [["ceo", 1, "owner"], ["lead", 2, "ceo"], ["peer", 2, "ceo"]])
    app.registry.saveRole({ id, tier, reportsTo, runtime: "mock", maxConcurrency: 1, defaultDir: dir });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const cli = async (...args) => (await promisify(execFile)(process.execPath, [path.resolve("bin/co.mjs"), ...args],
    { cwd: dir, env: { ...process.env, AGENT_COMPANY_CALLER_ROLE: "ceo",
      AGENT_COMPANY_URL: "http://127.0.0.1:" + app.server.address().port } })).stdout;
  // A deterministic busy slot. Real scheduler, DB, routes, CLI, runtime and callbacks.
  let release;
  const busy = o.enqueueForRole("lead", () => new Promise(resolve => { release = resolve; }));
  const finish = async () => {
    release();
    await busy;
    await o.waitForDrain();
    // An older standalone steer schedules its reply after releasing its slot.
    await new Promise(resolve => setImmediate(resolve));
    await o.waitForDrain();
  };
  t.after(async () => { o.abortRoleRun("lead"); await finish(); app.close(); fs.rmSync(dir, {recursive:true,force:true}); });
  const cancel = (taskId, opts = {}) => o.abortRoleRun("lead", {taskId, requestedBy:"ceo", reason:"撤回旧单", ...opts});
  const delegate = (description, opts = {}) => o.delegateTask({fromRole:"ceo", toRole:"lead", description,
    async:true, wakeCaller:true, ...opts});
  const reviews = () => db.listTasks().filter(r => r.title.startsWith("[异步回推审阅]"));
  return {o, db, cli, cancel, delegate, reviews, finish, release};
}

test("a passively queued immediate steer keeps its reply when the original has not started", async t => {
  const {o,db,delegate,reviews,finish} = await setup(t);
  const callerSessionId = o.createRoleTopicSession("ceo", {title:"排队期间纠偏"}).id;
  const job = await delegate("待启动原单", {callerSessionId});
  assert.equal(db.listRunsByTask(job.taskId).length, 0);
  const sent = o.steerRole("lead", {requestedBy:"ceo", callerSessionId, sessionId:job.targetSessionId, message:"独立补核"});
  assert.ok(sent.queued && !sent.interrupted);
  await finish();
  assert.equal(db.getTask(job.taskId).status, "done");
  assert.deepEqual(db.listRunsByRole("lead").filter(r => r.trigger_type === "steer")
    .map(r => [r.session_id, r.task_id, r.status]), [[job.targetSessionId, null, "completed"]]);
  assert.equal(reviews().filter(r => r.parent_id === job.taskId).length, 1);
  assert.deepEqual(db.listRunsByRole("ceo").map(r => [r.session_id, r.status]), Array(2).fill([callerSessionId, "completed"]));
  assert.deepEqual(db.listCeoInbox().filter(i => i.title.startsWith("[纠偏完成]")).map(i => i.status), ["processed"]);
});

test("queued CLI --task withdraws only one assignment, no run, verify or self callback", async t => {
  const {o,db,cli,cancel,delegate,reviews,finish} = await setup(t);
  const old = await delegate("过时的回检", {verifyCmd:"exit 1"});
  const keep = await delegate("正常交付");
  assert.equal(cancel(old.taskId,{runId:"unrelated"}).aborted,false);
  assert.equal(cancel(old.taskId,{sessionId:"another"}).aborted,false);
  assert.equal(o.abortRoleRun("peer",{taskId:old.taskId}).aborted,false);
  assert.equal(o.abortRoleRun("lead").aborted,false);
  const msg = await cli("abort","lead","--task",old.taskId,"--session",old.targetSessionId,"--reason","撤回旧单");
  t.diagnostic(msg.trim());
  assert.match(msg,/已撤回.*排队/);
  assert.equal(o.getEmployeeState("lead").queuedCount,1);
  assert.equal(db.getTask(old.taskId).status,"failed");
  assert.match(db.getTask(old.taskId).result_summary,/撤回旧单.*ceo/);
  assert.equal(cancel(old.taskId).aborted,false);
  await finish();
  assert.equal(db.listRunsByTask(old.taskId).length,0);
  assert.deepEqual(reviews().map(x=>x.parent_id),[keep.taskId]);
  assert.equal(db.getTask(keep.taskId).status,"done");
  assert.equal(o.activeExecutions.size,0);
});

for (const index of [0,1,2]) test("withdraw merged peer at position " + index + " and preserve other prompts", async t => {
  const {o,db,cancel,finish} = await setup(t);
  const names = ["first-message","middle-message","last-message"];
  const asks = await Promise.all(names.map(message=>o.askPeer({fromRole:"peer",toRole:"lead",message,async:true})));
  assert.equal(o.getEmployeeState("lead").queuedCount,1);
  assert.equal(cancel(asks[index].taskId).abortedCount,1);
  await finish();
  const runs = db.listRunsByRole("lead");
  assert.equal(runs.length,1);
  assert.equal(runs[0].task_id,asks[index===0?1:0].taskId);
  for (const [i,ask] of asks.entries()) {
    assert.equal(runs[0].prompt_preview.includes(names[i]),i!==index);
    assert.equal(db.getTask(ask.taskId).status,i===index?"failed":"done");
  }
  assert.equal(o.getEmployeeState("lead").queuedCount,0);
});

test("cancel by callback recipient is quiet while third-party cancellation still reaches assigner", async t => {
  const {o,db,cancel,delegate,reviews,finish,release} = await setup(t);
  release();
  await new Promise(resolve=>setImmediate(resolve));
  const old = await delegate("旧任务 __SIMULATE_SLOW_MS:1500__");
  const other = await delegate("需告知原派单人");
  assert.equal(cancel(other.taskId,{requestedBy:"owner"}).aborted,true);
  assert.equal(cancel(old.taskId).aborted,true);
  await finish();
  assert.equal(db.listRunsByTask(old.taskId)[0].status,"aborted");
  assert.deepEqual(reviews().map(x=>x.parent_id),[other.taskId]);
});

test("batch cancellation keeps siblings, final review and counts, without a partial echo", async t => {
  const {o,db,cancel,finish} = await setup(t);
  const batch = await o.delegateBatch({fromRole:"ceo",triggerMode:"each_done",notifyOwner:false,
    tasks:["过时","保留"].map(description=>({toRole:"lead",description}))});
  assert.equal(cancel(batch.tasks[0].taskId).aborted,true);
  await new Promise(resolve=>setImmediate(resolve));
  await finish();
  const b = db.getBarrier(batch.barrierId);
  assert.equal(b.status,"completed");
  assert.deepEqual([b.counts.done,b.counts.failed],[1,1]);
  assert.equal(db.listRunsByTask(batch.tasks[0].taskId).length,0);
  assert.deepEqual(db.listRunsByRole("ceo").map(r=>r.trigger_type),["barrier_callback"]);
});

test("original requester stopping a standalone steer by run leaves a record without a fresh review", async t => {
  const {o,db,release,finish,reviews} = await setup(t);
  release();
  await new Promise(resolve=>setImmediate(resolve));
  o.steerRole("lead",{requestedBy:"ceo",message:"过期纠偏 __SIMULATE_SLOW_MS:1500__"});
  const runId = o.getEmployeeState("lead").activeRunId;
  assert.ok(runId);
  assert.ok(o.abortRoleRun("lead",{runId,requestedBy:"ceo"}).aborted);
  await finish();
  assert.equal(db.getRun(runId).status,"aborted");
  assert.equal(reviews().length,0);
});

test("13 queued task IDs in 12 slots can be withdrawn before the first worker starts", async t => {
  const {o,db,cancel,delegate,finish,reviews} = await setup(t);
  const items = [];
  for (let i=0;i<6;i++) items.push(await delegate(i<3?"[定时派单] 回检 "+i:"普通派单 "+i));
  const lead = o.registry.get("lead");
  for (const dir of ["a","a","b","c","d","e","f"]) {
    const cwd = path.join(lead.defaultDir,dir);
    fs.mkdirSync(cwd,{recursive:true});
    items.push(await o.askPeer({fromRole:"peer",toRole:"lead",message:"交接 "+items.length,cwd,async:true}));
  }
  const slots = () => o.getEmployeeState("lead").queuedCount;
  assert.equal(slots(),12);
  for (const item of items) assert.ok(cancel(item.taskId).aborted);
  assert.equal(slots(),0);
  await finish();
  assert.ok(items.every(item=>db.getTask(item.taskId).status==="failed"));
  assert.equal(db.listRunsByRole("lead").length,0);
  assert.equal(reviews().length,0);
  assert.equal(o.activeExecutions.size,0);
  assert.equal(o.activeResourceOwners.size,0);
  t.diagnostic("13 queued IDs, 12 slots -> 0 pending, 0 executions, 0 caller reviews, 0 locks");
});

test("a real worker failure still wakes the requester", async t => {
  const {db,delegate,reviews,finish} = await setup(t);
  const failed = await delegate("异常 __SIMULATE_ERROR__", {title:"真实异常"});
  await finish();
  assert.equal(db.getTask(failed.taskId).status,"failed");
  assert.deepEqual(reviews().map(r=>r.parent_id),[failed.taskId]);
});

for (const requestedBy of ["owner", "ceo"]) {
  test("each_done compares " + requestedBy + " with the batch recipient, not the contributor", async t => {
    const {o,db,delegate,cancel,finish} = await setup(t);
    const batch = o.createBarrier({callerRole:"ceo",triggerMode:"each_done",expectedCount:2,notifyOwner:false});
    const old = await delegate("contributed", {fromRole:"owner",barrierId:batch.id});
    await delegate("keep", {barrierId:batch.id});
    await o.sealBarrier(batch.id, {callerRole:"ceo"});
    assert.ok(cancel(old.taskId, {requestedBy}).aborted);
    await new Promise(resolve => setImmediate(resolve));
    const count = type => db.listRunsByRole("ceo").filter(run => run.trigger_type === type).length;
    assert.equal(count("barrier_each_done"), requestedBy === "owner" ? 1 : 0);
    await finish();
    assert.equal(count("barrier_callback"), 1);
    const {done,failed} = db.getBarrier(batch.id).counts;
    assert.deepEqual([done,failed], [1,1]);
  });
}

for (const keepLock of [false, true]) {
  test("withdrawing merged head " + (keepLock ? "keeps the next lock" : "drops its obsolete lock"), async t => {
    const {o,db,cancel,release,finish} = await setup(t);
    const locks = ["dataset"];
    const topic = o.createRoleTopicSession("lead", {title:"update",resourceLocks:keepLock ? [] : locks});
    const ask = message => o.askPeer({fromRole:"peer",toRole:"lead",message,async:true,targetSessionId:topic.id});
    let unlock;
    const holder = o.enqueueForRole("peer", () => new Promise(resolve => { unlock = resolve; }), {requiredLocks:locks});
    let keep;
    try {
      const old = await ask("before");
      o.updateRoleTopicSession("lead", topic.id, {resourceLocks:keepLock ? locks : []});
      keep = await ask("after");
      assert.equal(o.getEmployeeState("lead").queuedCount, 1);
      assert.ok(cancel(old.taskId).aborted);
      release();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(o.getEmployeeState("lead").queuedCount, keepLock ? 1 : 0);
      assert.equal(db.listRunsByTask(keep.taskId).length, keepLock ? 0 : 1);
    } finally {
      unlock();
      await holder;
    }
    await finish();
    assert.equal(db.getTask(keep.taskId).status, "done");
    assert.equal(o.activeResourceOwners.size, 0);
  });
}

test("merged requests wait for a later member's lock until that member is withdrawn", async t => {
  const {o,db,cancel,release,finish} = await setup(t);
  const topic = o.createRoleTopicSession("lead", {title:"update"});
  const ask = message => o.askPeer({fromRole:"peer",toRole:"lead",message,async:true,targetSessionId:topic.id});
  const first = await ask("first");
  o.updateRoleTopicSession("lead", topic.id, {resourceLocks:["dataset"]});
  const last = await ask("last");
  let unlock;
  const holder = o.enqueueForRole("peer", () => new Promise(resolve => { unlock = resolve; }), {requiredLocks:["dataset"]});
  try {
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(o.getEmployeeState("lead").queuedCount, 1);
    assert.equal(db.listRunsByTask(first.taskId).length, 0);
    assert.ok(cancel(last.taskId).aborted);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(db.listRunsByTask(first.taskId).length, 1);
  } finally {
    unlock();
    await holder;
  }
  await finish();
  assert.equal(db.getTask(first.taskId).status, "done");
  assert.equal(db.getTask(last.taskId).status, "failed");
});
