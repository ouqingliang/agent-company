import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createCompanyApp } from "../src/server.mjs";

delete process.env.AGENT_COMPANY_AUTH_TOKEN;

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arch045-"));
  const worker = path.join(dir, "worker.cjs");
  const starts = path.join(dir, "starts.jsonl");
  const valid = fs.mkdtempSync(path.join(dir, "valid-"));
  fs.writeFileSync(worker, `#!${process.execPath}
const fs = require("node:fs");
const input = fs.readFileSync(0,"utf8");
const {AGENT_COMPANY_CALLER_ROLE:role, AGENT_COMPANY_TASK_ID:task} = process.env;
fs.appendFileSync(${JSON.stringify(starts)}, JSON.stringify({role, task, cwd:process.cwd(),input})+"\\n");
const emit = row => console.log(JSON.stringify(row));
emit({type:"thread.started", thread_id:"session-"+role});
if (input.includes("hold fixture")) setInterval(() => {}, 30);
else {
  const text = role === "ceo" && input.includes("[SUBORDINATE_REPORTS]") ? "fixture synthesis"
    : role === "ceo" && input.includes("[ASYNC_DELEGATION_CALLBACK]") && input.includes("callback will queue")
      ? ${JSON.stringify('```company-actions\n{"type":"delegate","to":"lead","description":"inline follow-up"}\n```')}
      : "finished in "+process.cwd();
  emit({type:"item.completed",item:{type:"agent_message",text}});
  emit({type:"turn.completed"});
}
`, { mode:0o700 });
  fs.writeFileSync(path.join(dir, "company.json"),JSON.stringify({name:"isolated",defaultCwd:valid,
    runtimeDefaults:{codexBin:worker}}));
  const app = createCompanyApp({companyDir:dir,startBackground:false});
  for (const [id,tier,reportsTo] of [["ceo",1,"owner"],["lead",2,"ceo"],["dev",3,"lead"]]) {
    app.registry.saveRole({id,tier,reportsTo,runtime:"codex",defaultDir:path.join(dir,id+"-workspace")});
  }
  t.after(() => { app.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  await new Promise(resolve => app.server.listen(0,"127.0.0.1",resolve));
  const post = (route, body) => fetch("http://127.0.0.1:"+app.server.address().port+(route.startsWith("/") ? route : "/api/internal/"+route),{
    method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(body), signal:AbortSignal.timeout(10_000),
  });
  const calls = () => fs.existsSync(starts) ? fs.readFileSync(starts,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  const delegate = (description, opts = {}) => post("delegate",{fromRole:"ceo",toRole:"lead",description,async:true,wakeCaller:true,...opts});
  return {app,post,delegate,dir,valid,calls};
}

async function until(check) {
  for (let i=0; i<250; i++) {
    const value = check();
    if (value) return value;
    await sleep(12);
  }
  assert.fail("isolated gate did not reach expected state");
}

test("rejects invalid explicit directories over HTTP before creating tasks or barriers", async t => {
  const {app,post,dir,valid,calls} = await fixture(t);
  const missing = path.join(dir,"absent");
  const file = path.join(dir,"ordinary.txt");
  fs.writeFileSync(file,"not a directory");
  const created = [];
  app.orchestrator.on("sse", e => {
    if (["task_updated","barrier_updated"].includes(e.type)) created.push(e.type);
  });
  const delegate = {fromRole:"ceo",toRole:"lead",description:"fixture",async:false};
  const item = {toRole:"lead",description:"fixture"};
  const ask = {fromRole:"dev",toRole:"lead",message:"fixture",async:true};
  const cases = [
    ["delegate",{...delegate,cwd:missing}], ["delegate",{...delegate,dir:file,async:true}],
    ["delegate",{...delegate,cwd:""}], ["delegate",{...delegate,cwd:"  ",dir:valid}],
    ["delegate-batch",{fromRole:"ceo",cwd:missing,tasks:[{...item,cwd:valid}]}],
    ["delegate-batch",{fromRole:"ceo",cwd:valid,tasks:[item,{...item,dir:file}]}],
    ["ask",{...ask,cwd:"absent",callerCwd:dir}], ["ask",{...ask,cwd:file,async:false}],
    ["ask",{...ask,cwd:"  "}],
    ["/api/roles/lead/message",{message:"fixture",cwd:missing,triggerType:"barrier_callback"}],
    ["/api/ceo/message",{message:"fixture",cwd:file}],
  ];
  for (const [route,body] of cases) {
    const response = await post(route,body);
    assert.equal(response.status,400,route);
    assert.match((await response.json()).error,/工作目录/);
  }
  assert.deepEqual([app.db.listTasks().length,app.db.listBarriers().length,app.orchestrator.recentPeerAsks.size],[0,0,0]);
  assert.deepEqual(created,[]);
  assert.deepEqual(calls(),[]);
  t.diagnostic("eleven HTTP rejections, zero task/barrier writes, dedup entries or worker launches");
  const direct = await post("/api/roles/lead/message",{message:"valid direct",cwd:valid,wait:true});
  assert.equal(direct.status,200);
  assert.deepEqual(calls().map(c => [c.role,c.cwd]),[["lead",valid]]);
});

test("CLI preserves explicit empty and blank directories while omission still uses the default", async t => {
  const {app,dir,valid,calls} = await fixture(t);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_COMPANY_")));
  env.AGENT_COMPANY_URL = "http://127.0.0.1:" + app.server.address().port;
  const statuses = [];
  app.server.on("request", (_,res) => res.on("finish", () => statuses.push(res.statusCode)));
  const co = promisify(execFile);
  const cli = fileURLToPath(new URL("../bin/co.mjs", import.meta.url));
  const run = async args => {
    const result = await co(process.execPath,[cli,...args],{cwd:dir,env,timeout:10_000}).catch(error => error);
    await app.orchestrator.waitForDrain();
    return result;
  };
  const item = {toRole:"lead",description:"fixture"};
  const batch = spec => ["batch","--json",JSON.stringify(spec)];
  for (const value of ["", "   "]) {
    const cases = [
      ["delegate","lead","fixture","--dir",value],
      ["ask","lead","fixture","--dir",value],
      [...batch({cwd:valid,tasks:[item]}),"--dir",value],
      batch({cwd:value,dir:valid,tasks:[item]}),
      batch({dir:value,tasks:[item]}),
      batch({cwd:valid,tasks:[{...item,cwd:value,dir:valid}]}),
      batch({cwd:valid,tasks:[{...item,dir:value}]}),
    ];
    for (const args of cases) {
      const count = statuses.length;
      const {code,stderr} = await run(args);
      assert.equal(code,1,JSON.stringify(args));
      assert.match(stderr,/工作目录无效（空路径）/);
      assert.deepEqual(statuses.slice(count),[400]);
      assert.deepEqual([app.db.listTasks().length,app.db.listBarriers().length,calls().length],[0,0,0]);
    }
  }
  const omitted = await run(["delegate","lead","default fixture"]);
  assert.ifError(omitted instanceof Error ? omitted : null);
  assert.equal(statuses.at(-1),200);
  assert.deepEqual(calls().map(c => c.cwd),[path.join(dir,"lead-workspace")]);
  const relative = await run(["delegate","lead","relative fixture","--dir",path.basename(valid)]);
  assert.ifError(relative instanceof Error ? relative : null);
  assert.equal(calls().at(-1).cwd,valid);
  t.diagnostic("14 CLI rejections (HTTP 400 / exit 1), no tasks, barriers or launches; omitted and relative paths run normally");
});

test("queued directory loss fails the original task once without launching or tripping either role", async t => {
  const {app,delegate,dir,valid,calls} = await fixture(t);
  const orch = app.orchestrator;
  const lost = fs.mkdtempSync(path.join(dir,"queued-"));
  const state = id => orch.getEmployeeState(id);
  for (const roleId of ["ceo","lead"]) orch.setEmployeeState(roleId,{consecutiveErrors:2});
  app.db.upsertActiveSession({roleId:"lead",sessionId:"session-lead",runtime:"codex"});
  const blocking = orch.executeRoleRun({roleId:"lead",prompt:"hold fixture",cwd:valid,timeoutSec:8}).catch(e => e);
  try {
    await until(() => calls().length === 1);
    const response = await delegate("queued loss",{cwd:path.basename(lost),callerCwd:dir,newSession:true});
    assert.equal(response.status,200);
    const {taskId} = await response.json();
    assert.equal(app.db.getTask(taskId).status,"queued");
    fs.rmdirSync(lost);
    orch.abortRoleRun("lead");
    await blocking;
    await orch.waitForDrain();
    const [run] = app.db.listRunsByTask(taskId);
    const events = app.db.listRoleEvents("lead").filter(e => e.run_id === run.id);
    assert.deepEqual([run.status,run.activity,app.db.getTask(taskId).status],["failed","工作目录失效","failed"]);
    assert.match(app.db.getTask(taskId).result_summary,/工作目录不存在/);
    assert.deepEqual(events.map(e => e.event_type),["error","callback_skipped"]);
    assert.equal(calls().length,1);
    assert.equal(app.db.listTasks().length,1);
    assert.equal(app.db.listCeoInbox().filter(i => i.task_id === taskId).length,1);
    for (const id of ["ceo","lead"]) assert.deepEqual([state(id).status,state(id).consecutiveErrors],["idle",2]);
    assert.equal(app.db.getActiveSession("lead").active_session_id,"session-lead");
    assert.deepEqual(app.db.listSessionHistory("lead"),[]);
    const next = await delegate("new ordinary job",{async:false});
    assert.equal(next.status,200);
    assert.equal(calls().at(-1).cwd,path.join(dir,"lead-workspace"));
    t.diagnostic("queued loss: one error event, one skipped callback note, one inbox receipt, both failure counters unchanged");
  } finally { orch.abortRoleRun("lead"); await blocking; await orch.waitForDrain(); }
});

function assertFallback(call, original, fallback, label = "岗位默认目录") {
  assert.equal(call.cwd,fallback);
  assert.ok(call.input.includes(`[提示：原任务工作目录已清理或失效（${original}），已自动回退至${label}（${fallback}）]\n\n`));
}

test("directory loss after successful work falls back, while a valid callback still uses its own directory", async t => {
  const {app,delegate,dir,valid,calls} = await fixture(t);
  const orch = app.orchestrator;
  const lost = fs.mkdtempSync(path.join(dir,"completed-"));
  orch.on("sse", e => {
    if (e.type==="task_completed" && e.data.title==="lost before callback") fs.rmdirSync(lost);
  });
  const response = await delegate("lost before callback",{cwd:lost});
  assert.equal(response.status,200);
  const {taskId} = await response.json();
  await orch.waitForDrain();
  assert.equal(app.db.getTask(taskId).status,"done");
  const recovered = app.db.listTasks().find(task => task.parent_id===taskId);
  assert.equal(recovered.status,"done");
  assert.equal(app.db.listRunsByTask(recovered.id)[0].trigger_type,"async_delegate_callback");
  assert.deepEqual(calls().map(c => c.role),["lead","ceo"]);
  assertFallback(calls()[1],lost,path.join(dir,"ceo-workspace"));
  assert.equal(app.db.listCeoInbox().find(i => i.task_id===taskId).status,"processed");

  const ok = await delegate("valid callback",{cwd:valid});
  assert.equal(ok.status,200);
  const {taskId:okId} = await ok.json();
  await orch.waitForDrain();
  const review = app.db.listTasks().find(task => task.parent_id===okId);
  assert.equal(review.status,"done");
  assert.equal(app.db.listRunsByTask(review.id)[0].trigger_type,"async_delegate_callback");
  assert.deepEqual(calls().slice(2).map(c => [c.role,c.cwd]),[["lead",valid],["ceo",valid]]);
  assert.doesNotMatch(calls().at(-1).input,/原任务工作目录已清理或失效/);
  assert.equal(app.db.listCeoInbox().find(i => i.task_id===okId).status,"processed");
});

test("queued callback passes the recovered directory to inline delegation and synthesis", async t => {
  const {app,delegate,dir,valid,calls} = await fixture(t);
  const orch = app.orchestrator;
  const lost = fs.mkdtempSync(path.join(dir,"callback-"));
  orch.setEmployeeState("ceo",{consecutiveErrors:2});
  const blocking = orch.executeRoleRun({roleId:"ceo",prompt:"hold fixture",cwd:valid,timeoutSec:8}).catch(e => e);
  try {
    await until(() => calls().length===1);
    const res = await delegate("callback will queue",{cwd:lost});
    assert.equal(res.status,200);
    const {taskId} = await res.json();
    const review = await until(() => app.db.listTasks().find(task => task.parent_id===taskId));
    assert.equal(review.status,"queued");
    fs.rmdirSync(lost);
    orch.abortRoleRun("ceo");
    await blocking;
    await orch.waitForDrain();
    const [run] = app.db.listRunsByTask(review.id);
    const child = app.db.listTasks().find(task => task.parent_id===review.id);
    const synthesis = app.db.listRunsByRole("ceo").find(r => r.trigger_type==="synthesis");
    const fallback = path.join(dir,"ceo-workspace");
    assert.deepEqual([app.db.getTask(taskId).status,app.db.getTask(review.id).status,run.status,child?.status,synthesis?.status],
      ["done","done","completed","done","completed"]);
    assert.deepEqual(calls().map(c => [c.role,c.cwd]),[["ceo",valid],["lead",lost],["ceo",fallback],["lead",fallback],["ceo",fallback]]);
    assertFallback(calls()[2],lost,fallback);
    assert.ok(calls()[4].input.includes("finished in "+fallback));
    assert.equal(app.db.getTask(review.id).result_summary,"fixture synthesis");
    assert.equal(app.db.listCeoInbox().find(i => i.task_id===taskId).status,"processed");
    assert.deepEqual([orch.getEmployeeState("ceo").status,orch.getEmployeeState("ceo").consecutiveErrors],["idle",0]);
  } finally { orch.abortRoleRun("ceo"); await blocking; await orch.waitForDrain(); }
});

test("internal barrier and self-heal runs recover from missing or non-directory paths", async t => {
  const {app,dir,calls} = await fixture(t);
  const lost = path.join(dir,"removed");
  const fallback = path.join(dir,"ceo-workspace");
  assert.equal(fs.existsSync(fallback),false);
  for (const triggerType of ["barrier_callback","barrier_each_done","subordinate_self_heal"]) {
    await app.orchestrator.executeRoleRun({roleId:"ceo",prompt:"recover fixture",cwd:lost,triggerType});
    assertFallback(calls().at(-1),lost,fallback);
  }
  fs.rmdirSync(fallback);
  fs.writeFileSync(fallback,"invalid default");
  fs.writeFileSync(lost,"invalid original");
  await app.orchestrator.executeRoleRun({roleId:"ceo",prompt:"recover fixture",cwd:lost,triggerType:"subordinate_self_heal"});
  assertFallback(calls().at(-1),lost,dir,"公司目录");
});

test("stateless runs ignore stale default-session cwd, stateful default runs clear dead cwd, and explicit cwd still persists", async t => {
  const {app,dir,valid,calls} = await fixture(t);
  const lost = path.join(dir,"deleted-task-dir");
  const defaultDir = path.join(dir,"lead-workspace");
  app.db.ensureDefaultRoleSession("lead",{runtime:"codex"});
  app.db.updateRoleSession("sess-default-lead",{cwd:lost});
  await app.orchestrator.runAutonomousTask({
    roleId:"lead",triggerId:"digest",triggerName:"摘要",reason:"delta",prompt:"stateless fixture",cwd:null,stateless:true,
  });
  assert.equal(calls().at(-1).cwd,defaultDir);
  assert.equal(app.db.getRoleSession("sess-default-lead").cwd,lost);
  await app.orchestrator.runAutonomousTask({
    roleId:"lead",triggerId:"digest2",triggerName:"摘要2",reason:"delta",prompt:"stateless explicit fixture",cwd:valid,stateless:true,
  });
  assert.equal(calls().at(-1).cwd,valid);
  const taskId = "task-stale-default-cwd";
  app.db.createTask({id:taskId,title:"stale default",description:"stale default",assignedTo:"lead",createdBy:"ceo"});
  await app.orchestrator.executeRoleRun({roleId:"lead",taskId,prompt:"stateful fallback fixture"});
  assert.equal(calls().at(-1).cwd,defaultDir);
  assert.equal(app.db.getTask(taskId).cwd,defaultDir);
  assert.equal(app.db.getRoleSession("sess-default-lead").cwd,"");
  await app.orchestrator.executeRoleRun({roleId:"lead",prompt:"explicit dir fixture",cwd:valid});
  assert.equal(calls().at(-1).cwd,valid);
  assert.equal(app.db.getRoleSession("sess-default-lead").cwd,valid);
});
