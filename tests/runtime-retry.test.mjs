import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createCompanyApp } from "../src/server.mjs";

for (const key of Object.keys(process.env)) if (key === "PORT" || key.startsWith("AGENT_COMPANY_")) delete process.env[key];

const cli = String.raw`#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), {createInterface} = require("node:readline");
const {AGENT_COMPANY_DIR:dir, AGENT_COMPANY_CALLER_ROLE:role, AGENT_COMPANY_TASK_ID:task,
  AGENT_COMPANY_OBJECTIVE_ID:goal, AGENT_COMPANY_AUTH_TOKEN:token, AGENT_COMPANY_URL:url} = process.env;
const bin = path.basename(process.argv[1]), argv = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(path.join(dir,"scenario.json")));
const logFile = path.join(dir,"attempts.jsonl"), writes = path.join(dir,"files.txt");
const log = (data) => fs.appendFileSync(logFile,JSON.stringify({bin,role,task,goal,pid:process.pid,at:Date.now(),...data})+"\n");
const emit = row => { log({stdout:row}); console.log(JSON.stringify(row)); };
const trace = () => fs.existsSync(logFile) ? fs.readFileSync(logFile,"utf8").trim().split("\n").map(JSON.parse) : [];
const error = (code,message) => {
  const err = {code,message};
  if (bin === "agy") emit({event:"result",result:{status:"ERROR",error:err}});
  if (bin === "codex") emit({type:"turn.failed",error:err});
  if (bin === "pi") emit({type:"message_end",message:{role:"assistant",content:[],errorMessage:message,errorCode:code}});
  if (bin === "gemini") emit({type:"result",status:"error",error:err});
};
const success = (text="fixture complete") => {
  if (bin === "agy") emit({event:"result",result:{status:"SUCCESS",conversation_id:"controlled-thread",response:text}});
  if (bin === "codex") {
    emit({type:"thread.started",thread_id:"recreated-thread"});
    emit({type:"item.completed",item:{type:"agent_message",text}});
    emit({type:"turn.completed",usage:{input_tokens:2,output_tokens:1}});
  }
  if (bin === "pi") {
    emit({type:"message_end",message:{role:"assistant",content:[{type:"text",text}]}});
    emit({type:"agent_settled"});
  }
  if (bin === "gemini") {
    emit({type:"message",role:"assistant",content:text});
    emit({type:"result",status:"success",stats:{input_tokens:2,output_tokens:1}});
  }
};
const tool = () => {
  if (bin === "agy") emit({step_update:{state:"RUNNING",tool_name:"write_file"}});
  if (bin === "codex") emit({type:"item.updated",item:{type:"command_execution",command:"fixture write"}});
};
const serverError = () => error(503,"service unavailable");
async function main() {
  let prompt = "", lines;
  if (bin === "agy" || bin === "pi") {
    // Keep a single iterator to cover the real live stdin protocol.
    lines = createInterface({input:process.stdin})[Symbol.asyncIterator]();
    const row = JSON.parse((await lines.next()).value);
    prompt = bin === "agy" ? row.message.content : row.message;
  } else {
    for await (const chunk of process.stdin) prompt += chunk;
  }
  const attempt = 1 + trace().filter(r=>r.task===task && r.bin===bin && r.argv).length;
  log({argv,attempt,prompt,hasToken:Boolean(token)});
  const mode = config[bin] || config[role] || "success";
  if (mode === "agy-terminal-exit") {
    fs.appendFileSync(writes,task+"\n");
    const result = {event:"result",result:{status:"SUCCESS",conversation_id:"controlled-thread",response:"fixture complete"}};
    log({stdout:result});
    fs.writeSync(1,JSON.stringify(result)+"\n");
    process.kill(process.pid,"SIGKILL");
  } else if (mode.startsWith("codex-terminal-")) {
    const events = [
      {type:"thread.started",thread_id:"fixture-thread"},
      {type:"turn.started"},
      {type:"error",error:{code:"ECONNRESET",message:"socket hang up"}},
      {type:"item.completed",item:{type:"agent_message",text:"连接已恢复，原任务完成"}},
    ];
    const completed = {type:"turn.completed",usage:{input_tokens:10,output_tokens:3}};
    if (mode === "codex-terminal-failed") {
      events.push({type:"turn.failed",error:{code:503,message:"turn failed explicitly"}},completed);
    } else {
      events.push(completed);
      if (mode === "codex-terminal-late-error") {
        events.push({type:"error",error:{code:"ECONNRESET",message:"late connection failure"}},completed);
      }
    }
    process.exitCode = mode === "codex-terminal-exit" ? 7 : 0;
    for (const stdout of events) log({stdout});
    fs.writeSync(1,events.map(e=>JSON.stringify(e)).join("\n")+"\n");
  } else if (prompt.includes("LIVE-HOST")) {
    const row = JSON.parse((await lines.next()).value);
    log({injectedPrompt:row.message.content});
    success("host complete");
    if (mode === "live-unsafe") { tool(); fs.appendFileSync(writes,"injected\n"); }
    serverError();
  } else if (mode === "transport-mix") {
    if (attempt === 1) error("", "TLS handshake EOF");
    else if (attempt === 2) serverError();
    else if (attempt === 3) process.kill(process.pid,"SIGKILL");
    else success();
  } else if (mode === "mix-quota") {
    if (attempt <= 3) serverError();
    else error("quota_exceeded","Individual quota reached.");
  } else if (mode === "exhaust" || (mode === "recover" && attempt <= 3) ||
    (mode === "live-safe" && attempt <= 2)) serverError();
  else if (mode === "permission") error("permission_denied","stream disconnected before completion");
  else if (mode === "business") error("invalid_request","invalid workspace");
  else if (mode === "abort" || mode === "timeout") {
    if (mode === "abort") serverError();
    else await new Promise(resolve=>setTimeout(resolve,30000));
  } else if (mode === "stale" && attempt === 1) error("thread_not_found","thread not found");
  else if (mode === "unsafe" || mode === "unsafe-exit") {
    tool();
    fs.appendFileSync(writes,task+"\n");
    if (mode === "unsafe-exit") process.kill(process.pid,"SIGKILL");
    else serverError();
  } else if (mode === "reported") {
    const res = await fetch(url+"/api/ceo/report",{method:"POST",
      headers:{authorization:"Bearer "+token,"x-caller-role":"ceo","content-type":"application/json"},
      body:JSON.stringify({taskId:task,content:"隔离交付已核验。"})});
    log({reportHttp:res.status});
    serverError();
  } else if (mode === "tool-output") {
    emit({type:"item.completed",item:{type:"command_execution",aggregated_output:"HTTP 503\nstream disconnected before completion"}});
    success();
  } else if (mode === "parent") {
    if (attempt <= 3) serverError();
    else { tool(); fs.appendFileSync(writes,task+"\n"); success(); }
  } else if (mode === "callback") {
    if (attempt <= 3) serverError();
    else success("审阅完成。\n\x60\x60\x60company-actions\n"+JSON.stringify([
      {type:"delegate",to:"dev",description:"must not repeat parent"},
    ])+"\n\x60\x60\x60");
  } else success();
  if (lines) await lines.return();
}
main().catch(err=>{console.error(err); process.exitCode=1;});
`;

async function sandbox(t, config, roles = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"run-retry-"));
  const token = "retry-fixture-local";
  const runtimeDefaults = {};
  for (const [key,bin] of [["antigravityBin","agy"],["codexBin","codex"],["piBin","pi"],["geminiBin","gemini"]]) {
    runtimeDefaults[key] = path.join(dir,bin);
    fs.writeFileSync(runtimeDefaults[key],cli,{mode:0o700});
  }
  fs.writeFileSync(path.join(dir,"scenario.json"),JSON.stringify(config));
  fs.writeFileSync(path.join(dir,"company.json"),JSON.stringify({defaultCwd:dir,runtimeDefaults}));
  fs.writeFileSync(path.join(dir,".env.local"),`AGENT_COMPANY_AUTH_TOKEN=${token}\n`);
  const app = createCompanyApp({companyDir:dir,startBackground:false});
  await once(app.server.listen(0,"127.0.0.1"),"listening");
  app.configStore.saveConfig({port:app.server.address().port});
  for (const [id,tier,reportsTo] of [["ceo",1,"owner"],["lead",2,"ceo"],["dev",3,"lead"]]) {
    app.registry.saveRole({id,tier,reportsTo,runtime:"antigravity-cli",provider:"google",model:"gemini-4-neon-high",...roles[id]});
  }
  const requests = [];
  const post = async (route,body,caller) => {
    const headers = {authorization:`Bearer ${token}`,"content-type":"application/json"};
    if (caller) headers["x-caller-role"] = caller;
    const res = await fetch(`http://127.0.0.1:${app.server.address().port}/api/${route}`,{method:"POST",headers,body:JSON.stringify(body)});
    const result = await res.json();
    requests.push({route,body,http:res.status,result});
    return {http:res.status,...result};
  };
  const chat = () => post("ceo/chat",{message:"原单续办",wait:true});
  const delegate = (fromRole="ceo",toRole="lead",opts={}) => post("internal/delegate",{
    fromRole,toRole,description:"核查交付",objectiveId:"goal-fixture",async:false,...opts,
  });
  const calls = file => fs.existsSync(path.join(dir,file)) ? fs.readFileSync(path.join(dir,file),"utf8").trimEnd().split("\n").map(JSON.parse) : [];
  const attempts = taskId => calls("attempts.jsonl").filter(row=>row.task===taskId && row.argv);
  const events = run => app.db.listRoleEvents(run.role_id,400).filter(e=>e.run_id===run.id);
  t.after(async () => {
    await app.orchestrator.waitForDrain();
    t.diagnostic(JSON.stringify({requests,calls:calls("attempts.jsonl"),tasks:app.db.listTasks(),runs:app.db.listRecentRuns(),
      events:app.registry.list().flatMap(role=>app.db.listRoleEvents(role.id,400)),inbox:app.db.listCeoInbox(),
      writes:fs.existsSync(path.join(dir,"files.txt")) ? fs.readFileSync(path.join(dir,"files.txt"),"utf8") : ""}));
    app.close(); fs.rmSync(dir,{recursive:true,force:true});
  });
  return { ...app,dir,post,chat,delegate,attempts,events };
}

function checkAttempts(app, taskId, count, status="completed") {
  const runs = app.db.listRunsByTask(taskId);
  assert.equal(runs.length,1);
  assert.equal(runs[0].status,status);
  assert.equal(app.attempts(taskId).length,count);
  assert.equal(app.events(runs[0]).filter(e=>e.event_type==="worker_attempt").length,count);
  return runs[0];
}

for (const [mode,expectedHttp,error] of [
  ["success",200,null],
  ["failed",500,/turn failed explicitly/],
  ["late-error",500,/late connection failure/],
  ["exit",500,/exited with code 7/],
]) {
  test(`Codex terminal receipt through owner chat: ${mode}`, async t => {
    const app = await sandbox(t,{ceo:"codex-terminal-"+mode},{ceo:{runtime:"codex",model:"gpt-6.3-astra"}});
    const out = await app.chat();
    assert.equal(out.http,expectedHttp);
    const [task] = app.db.listTasks();
    const run = checkAttempts(app,task.id,1,error?"failed":"completed");
    const [delivery] = app.db.listMessages("ceo").filter(m=>m.task_id===task.id && m.sender==="ceo");
    if (error) {
      assert.equal(task.status,"failed");
      assert.match(run.error_text,error);
      assert.equal(delivery.kind,"error");
    } else {
      assert.equal(task.status,"done");
      assert.deepEqual([run.error_text,run.input_tokens,run.output_tokens],["",10,3]);
      assert.equal(delivery.content,"连接已恢复，原任务完成");
      assert.equal(app.events(run).filter(e=>e.event_type==="worker_recovery_held").length,0);
    }
    assert.equal(app.db.listMessages("ceo").filter(m=>m.task_id===task.id && m.sender==="ceo").length,1);
    assert.equal(app.events(run).filter(e=>e.event_type==="worker_retry").length,0);
  });
}

test("Antigravity success followed by abnormal exit is held without replay", async t => {
  const app = await sandbox(t,{ceo:"agy-terminal-exit"});
  const out = await app.chat();
  assert.equal(out.http,500);
  const [task] = app.db.listTasks();
  const run = checkAttempts(app,task.id,1,"failed");
  assert.equal(task.status,"failed");
  assert.match(run.error_text,/SIGKILL.*待核对/);
  assert.deepEqual(fs.readFileSync(path.join(app.dir,"files.txt"),"utf8").trim().split("\n"),[task.id]);
  assert.equal(app.events(run).filter(e=>e.event_type==="worker_recovery_held").length,1);
  assert.equal(app.events(run).filter(e=>e.event_type==="worker_retry").length,0);
});

test("owner chat recovers from transport, provider 503 and a killed worker on physical attempt four", async t => {
  const app = await sandbox(t,{ceo:"transport-mix"});
  const out = await app.chat();
  assert.equal(out.http,200);
  const run = checkAttempts(app,out.task.id,4);
  const calls = app.attempts(out.task.id);
  for (const [i,ms] of [200,400,800].entries()) assert.ok(calls[i+1].at-calls[i].at >= ms);
  assert.equal(new Set(calls.map(x=>x.pid)).size,4);
  assert.equal(new Set(calls.map(x=>x.prompt)).size,1);
  assert.equal(app.events(run).filter(e=>e.event_type==="worker_attempt_failed").length,3);
  assert.equal(app.db.listCeoInbox().length,0);
  assert.equal(app.orchestrator.getEmployeeState("ceo").consecutiveErrors,0);
});

for (const runtime of ["pi","gemini-cli"]) {
  test(`${runtime} delegate succeeds on attempt four without changing its task or ordinary session`, async t => {
    const app = await sandbox(t,{lead:"recover"},{lead:{runtime,model:"fixture-model"}});
    const out = await app.delegate();
    assert.equal(out.http,200);
    checkAttempts(app,out.taskId,4);
    const calls = app.attempts(out.taskId);
    assert.ok(calls.every(r=>r.goal===undefined));
    if (runtime==="pi") {
      const sessions = calls.map(r=>r.argv[r.argv.indexOf("--session-id")+1]);
      assert.equal(new Set(sessions).size,1);
      assert.equal(sessions[0],app.db.getActiveSession("lead").active_session_id);
    }
    assert.equal(app.db.getTask(out.taskId).objective_id, null);
    assert.equal(app.db.listCeoInbox().length,0);
  });
}

test("Codex exhausts one budget and records one failure, breaker increment and escalation", async t => {
  const app = await sandbox(t,{lead:"exhaust"},{lead:{runtime:"codex",model:"gpt-6.3-astra"}});
  const failedUpdates = [];
  app.orchestrator.on("sse",e=>{ if(e.type==="task_updated" && e.data.status==="failed") failedUpdates.push(e.data.id); });
  assert.equal((await app.delegate()).http,500);
  await app.orchestrator.waitForDrain();
  const task = app.db.listTasks().find(r=>r.assigned_to==="lead");
  const run = checkAttempts(app,task.id,4,"failed");
  assert.deepEqual(failedUpdates,[task.id]);
  assert.equal(app.orchestrator.getEmployeeState("lead").consecutiveErrors,1);
  assert.equal(app.events(run).filter(e=>e.event_type==="error").length,1);
  assert.equal(app.db.listCeoInbox().filter(i=>i.task_id===task.id).length,1);
});

test("Codex stale session opens fresh in the same run and uses the same retry slots", async t => {
  const app = await sandbox(t,{ceo:"stale"},{ceo:{runtime:"codex",provider:"openai-codex",thinking:"high"}});
  const file = path.join(app.dir,"roles","ceo","role.json");
  const legacy = JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), model:"gpt-6.2-sol" });
  fs.writeFileSync(file,legacy);
  app.registry.loadAll();
  app.db.upsertActiveSession({roleId:"ceo",runtime:"codex",sessionId:"old-thread",contextHash:"old"});
  const out = await app.chat();
  assert.equal(out.http,200);
  const run = checkAttempts(app,out.task.id,2);
  assert.deepEqual(app.attempts(out.task.id).map(r=>r.argv.includes("resume")),[true,false]);
  assert.equal(run.model,"gpt-6.3-astra");
  assert.equal(fs.readFileSync(file,"utf8"),legacy);
  for (const {argv} of app.attempts(out.task.id)) {
    assert.equal(argv[argv.indexOf("-m")+1],run.model);
    assert.ok(argv.includes('model_reasoning_effort="high"'));
  }
  assert.equal(app.db.getActiveSession("ceo").active_session_id,"recreated-thread");
  assert.equal(app.events(run).filter(e=>e.event_type==="worker_retry").length,1);
});

test("manual abort during backoff starts no more workers; hard timeout also never retries", async t => {
  const app = await sandbox(t,{ceo:"abort",lead:"timeout"});
  let aborted;
  app.orchestrator.on("sse",e=>{
    if (e.type==="run_event" && e.data.type==="worker_retry" && e.data.roleId==="ceo" && !aborted) {
      aborted = app.post("roles/ceo/abort",{taskId:e.data.taskId,reason:"during backoff"},"owner");
    }
  });
  await app.chat();
  assert.equal((await aborted)?.aborted,true);
  const ceoTask = app.db.listTasks().find(r=>r.assigned_to==="ceo");
  checkAttempts(app,ceoTask.id,1,"aborted");
  const task = app.db.createTask({id:"direct-timeout",title:"核查交付",description:"核查交付",createdBy:"ceo",assignedTo:"lead"});
  await assert.rejects(app.orchestrator.executeRoleRun({roleId:"lead",taskId:task.id,prompt:task.description,timeoutSec:1}), {code:"HARD_TIMEOUT"});
  assert.match(checkAttempts(app,task.id,1,"failed").error_text,/硬超时/);
});

test("a report committed during backoff is preserved and prevents the next launch", async t => {
  const app = await sandbox(t,{ceo:"abort"});
  let reported;
  app.orchestrator.on("sse",e=>{
    if (e.type==="run_event" && e.data.type==="worker_retry" && !reported) {
      reported = app.post("ceo/report",{taskId:e.data.taskId,content:"隔离回执已写入。"},"ceo");
    }
  });
  assert.equal((await app.chat()).http,500);
  assert.equal((await reported)?.http,200);
  const [task] = app.db.listTasks();
  checkAttempts(app,task.id,1,"failed");
  assert.match(task.result_summary,/已有回执 report=\d+/);
  assert.equal(app.db.listMessages("ceo").filter(m=>m.task_id===task.id && m.kind==="report").length,1);
});

for (const mode of ["permission","business","unsafe","unsafe-exit","reported","tool-output"]) {
  test(`${mode} does not cause a retry or double delivery`, async t => {
    const app = await sandbox(t,{ceo:mode},mode==="reported" ? {} : {ceo:{runtime:"codex",model:"gpt-6.3-astra"}});
    const out = await app.chat();
    const ok = mode==="tool-output";
    assert.equal(out.http,ok?200:500);
    const [task] = app.db.listTasks();
    const run = checkAttempts(app,task.id,1,ok?"completed":"failed");
    if (mode.startsWith("unsafe") || mode==="reported") {
      const held = app.events(run).find(e=>e.event_type==="worker_recovery_held");
      assert.ok(held);
      assert.match(task.result_summary,/结果待核对，停止重放/);
      if (mode.startsWith("unsafe")) assert.equal(fs.readFileSync(path.join(app.dir,"files.txt"),"utf8"),task.id+"\n");
      if (mode==="reported") {
        assert.match(task.result_summary,/report=\d+/);
        assert.equal(app.db.listMessages("ceo").filter(m=>m.task_id===task.id && m.kind==="report").length,1);
      }
    }
  });
}

test("scheduled parent and ordinary async callback keep original IDs and one physical write", async t => {
  const app = await sandbox(t,{dev:"parent",ceo:"callback"});
  const result = await app.post("schedules",{fromRole:"ceo",toRole:"dev",in:"1m",description:"按时交付",
    objectiveId:"goal-fixture"},"ceo");
  assert.equal(result.http,200);
  const [fired] = await app.scheduler.checkScheduledJobs({now:new Date(result.job.run_at)});
  await app.orchestrator.waitForDrain();
  const review = app.db.listTasks().find(r=>r.parent_id===fired.taskId);
  checkAttempts(app,fired.taskId,4);
  const run = checkAttempts(app,review.id,4);
  assert.equal(run.trigger_type,"async_delegate_callback");
  assert.ok(app.attempts(review.id).every(r=>r.goal===undefined));
  assert.ok(app.attempts(review.id).slice(1).every(r=>!r.hasToken && r.argv.includes("plan")));
  assert.match(review.result_summary, /审阅完成/);
  assert.equal(app.db.listTasks().length,2);
  assert.equal(app.db.getScheduledJob(result.job.id).fire_count,1);
  assert.equal(fs.readFileSync(path.join(app.dir,"files.txt"),"utf8"),fired.taskId+"\n");
});

for (const mode of ["live-safe","live-unsafe"]) {
  test(`${mode} soft injection only detaches a proven safe turn`, async t => {
    const app = await sandbox(t,{lead:mode},{lead:{circuitBreaker:{runTimeoutSec:5}}});
    const original = app.delegate("ceo","lead",{description:"LIVE-HOST"});
    for (let i=0;i<200 && !app.orchestrator.activeLiveChannels.has("lead");i++) await delay(10);
    assert.ok(app.orchestrator.activeLiveChannels.has("lead"));
    const ask = await app.post("internal/ask",{fromRole:"dev",toRole:"lead",message:"同轮协作",async:true},"dev");
    assert.equal(ask.http,200);
    const host = await original;
    assert.equal(host.http,200);
    await app.orchestrator.waitForDrain();
    const run = checkAttempts(app,host.taskId,1);
    const task = app.db.getTask(ask.taskId);
    if (mode==="live-safe") {
      assert.equal(task.status,"done");
      checkAttempts(app,ask.taskId,3);
      assert.ok(app.events(run).some(e=>e.event_type==="soft_inject_requeued"));
    } else {
      assert.equal(task.status,"failed");
      assert.match(task.result_summary,/工具\/发送结果待核对/);
      assert.equal(app.db.listRunsByTask(ask.taskId).length,0);
      assert.equal(fs.readFileSync(path.join(app.dir,"files.txt"),"utf8"),"injected\n");
      assert.ok(app.events(run).some(e=>e.event_type==="worker_recovery_held"));
    }
  });
}

test("Neon quota can switch once but Astra cannot start a second transient budget", async t => {
  const app = await sandbox(t,{agy:"mix-quota",codex:"exhaust"});
  assert.equal((await app.chat()).http,500);
  const [task] = app.db.listTasks();
  const run = checkAttempts(app,task.id,5,"failed");
  assert.deepEqual(app.attempts(task.id).map(r=>r.bin),["agy","agy","agy","agy","codex"]);
  assert.equal(run.model,"gpt-6.3-astra");
  assert.equal(app.events(run).filter(e=>e.event_type==="worker_retry").length,3);
  assert.equal(app.db.listCeoInbox().filter(i=>i.title.startsWith("[模型限额切换]")).length,1);
});
