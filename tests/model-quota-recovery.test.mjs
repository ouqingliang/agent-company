import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCompanyApp } from "../src/server.mjs";

for (const key of Object.keys(process.env)) if (key === "PORT" || key.startsWith("AGENT_COMPANY_")) delete process.env[key];
const quota = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 102h16m3s.";
const backup = "gpt-6.3-astra";
// Two local executables implement the actual agy stream-json and codex exec protocols.
const provider = String.raw`#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const { createInterface } = require('node:readline');
(async () => {
  const env = process.env, dir = env.AGENT_COMPANY_DIR, role = env.AGENT_COMPANY_CALLER_ROLE;
  const task = env.AGENT_COMPANY_TASK_ID, bin = path.basename(process.argv[1]), args = process.argv.slice(2);
  const log = row => fs.appendFileSync(path.join(dir, 'provider.jsonl'), JSON.stringify({ bin, role, task, ...row }) + '\n');
  const send = row => { log({ stdout:row }); console.log(JSON.stringify(row)); };
  const fixture = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json')));
  const quota = fixture.quota;
  const primary = bin !== 'codex';
  const mode = primary ? fixture[role] || 'quota' : fixture.codex || 'ok';
  if (bin === 'agy' && mode === 'live-quota') {
    let turns = 0;
    for await (const line of createInterface({input:process.stdin})) {
      log({ argv:args, prompt:JSON.parse(line).message.content, turn:++turns });
      if (turns === 2) {
        send({event:'result',result:{status:'SUCCESS',response:'主轮结束',conversation_id:'primary-session'}});
        send({event:'result',result:{status:'ERROR',error:quota}});
        break;
      }
    }
    return;
  }
  let input = '';
  if (bin === 'agy' || bin === 'pi') {
    const stream = createInterface({input:process.stdin});
    for await (const line of stream) { input = bin === 'agy' ? JSON.parse(line).message.content : JSON.parse(line).message; break; }
  } else { for await (const chunk of process.stdin) input += chunk; }
  const start = { argv: args, cwd: process.cwd(), prompt: input, objective: env.AGENT_COMPANY_OBJECTIVE_ID, depth: env.AGENT_COMPANY_DEPTH };
  log(start);
  const attempt = fs.readFileSync(path.join(dir,'provider.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(x=>x.task===task && x.bin===bin && x.argv).length;
  if (mode === 'slow-quota' || mode === 'slow-ok') await new Promise(resolve => setTimeout(resolve, 750));
  if (mode === 'wait') await new Promise(resolve => setTimeout(resolve, 30000));
  let error = '';
  if (mode === 'transport-quota' && attempt === 1) error = 'TLS handshake EOF';
  else if (mode === 'thinking-quota') {
    send({event:'step_update',step_update:{type:'THINKING',state:'RUNNING',tool:null}});
    error = quota;
  }
  else if (['quota','transport-quota','slow-quota','write-quota','report-quota'].includes(mode)) error = quota;
  else if (mode === 'ordinary') error = 'Invalid workspace configuration';
  if (mode === 'write-quota' || mode === 'write-ok') {
    send({event:'step_update',step_update:{state:'RUNNING',tool_name:'write_file'}});
    fs.appendFileSync(path.join(dir,'deliveries.txt'), task + '\n');
  }
  if (mode === 'report-quota' || mode === 'retry-report') {
    if (primary) send({event:'step_update',step_update:{state:'RUNNING',tool_name:'run_command'}});
    const reply = await fetch(env.AGENT_COMPANY_URL + '/api/ceo/report', {method:'POST', headers:{'content-type':'application/json',
      'x-caller-role':role, authorization:'Bearer '+(env.AGENT_COMPANY_AUTH_TOKEN || '')}, body:JSON.stringify({taskId:task,content:'交付已核验。'})});
    log({ reportStatus:reply.status });
  }
  const text = mode === 'inject-delegate' || mode === 'retry-report'
    ? '已经核对交付。\n\x60\x60\x60company-actions\n{"actions":[{"type":"delegate","to":"dev","description":"repeat delivery"}]}\n\x60\x60\x60' : '交付完成。';
  if (bin === 'pi') send({type:'message_end',message:{role:'assistant',content:[],errorMessage:quota}});
  else if (bin === 'gemini') send({type:'result',status:'error',error:{code:'quota_exceeded',message:quota}});
  else if (primary) send({event:'result',result:error ? {status:'ERROR',error} : {status:'SUCCESS',response:text,conversation_id:'primary-session'}});
  else if (error) send({type:'turn.failed',error:{message:error}});
  else {
    send({type:'thread.started',thread_id:'backup-session'});
    send({type:'item.completed',item:{type:'agent_message',text}});
    send({type:'turn.completed',usage:{input_tokens:5,output_tokens:2}});
  }
})().catch(err => {console.error(err); process.exitCode = 1;});`;

async function fixture(t, scenario, specs = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quota-recovery-"));
  const token = "temporary-quota-test-only";
  for (const bin of ["agy", "codex", "pi", "gemini"]) fs.writeFileSync(path.join(dir,bin), provider, {mode:0o700});
  fs.writeFileSync(path.join(dir,"scenario.json"), JSON.stringify({quota, ...scenario}));
  fs.writeFileSync(path.join(dir,".env.local"), `AGENT_COMPANY_AUTH_TOKEN=${token}\n`);
  fs.writeFileSync(path.join(dir,"company.json"), JSON.stringify({ name:"Quota test", defaultCwd:dir,
    runtimeDefaults:Object.fromEntries([["antigravityBin","agy"],["codexBin","codex"],["geminiBin","gemini"],["piBin","pi"]].map(([key,bin])=>[key,path.join(dir,bin)])) }));
  const app = createCompanyApp({companyDir:dir, startBackground:false});
  await new Promise(resolve => app.server.listen(0,"127.0.0.1",resolve));
  const port = app.server.address().port;
  app.configStore.saveConfig({port});
  for (const [id,tier,reportsTo] of [["ceo",1,"owner"],["lead",2,"ceo"],["dev",3,"lead"]]) {
    app.registry.saveRole({id,tier,reportsTo,runtime:"antigravity-cli",provider:"google",model:"gemini-4-neon-high",thinking:"high",...specs[id]});
    app.db.upsertActiveSession({roleId:id,sessionId:id+"-old",runtime:app.registry.get(id).runtime,contextHash:"old"});
  }
  const post = (route,body) => fetch(`http://127.0.0.1:${port}/api/${route}`, {method:"POST", headers:{"content-type":"application/json",authorization:`Bearer ${token}`},body:JSON.stringify(body)});
  const trace = () => fs.readFileSync(path.join(dir,"provider.jsonl"),"utf8").trim().split("\n").map(JSON.parse);
  t.after(async () => {
    await app.orchestrator.waitForDrain();
    if (fs.existsSync(path.join(dir,"provider.jsonl"))) for (const row of trace()) t.diagnostic("provider " + JSON.stringify(row));
    for (const run of app.db.listRecentRuns()) t.diagnostic("scheduler " + JSON.stringify(run));
    for (const item of app.db.listCeoInbox()) t.diagnostic("inbox " + JSON.stringify(item));
    app.close(); fs.rmSync(dir,{recursive:true,force:true});
  });
  return { ...app, dir, post, trace, chat:() => post("ceo/chat",{message:"保留原指令，核实验收",wait:true}),
    delegate:(fromRole,toRole,extra={}) => post("internal/delegate",{fromRole,toRole,description:"原指令：核验交付",objectiveId:"goal-test",async:false,...extra}) };
}

function checkSwitch(app, taskId, who, readOnly = false) {
  const rows = app.trace().filter(x => x.task === taskId && x.argv);
  const target = rows.at(-1);
  assert.equal(target.role,who);
  assert.equal(target.bin,"codex");
  assert.ok(target.argv.includes("--ephemeral"));
  assert.equal(target.argv.includes("resume"),false);
  assert.equal(target.argv[target.argv.indexOf("-m")+1],backup);
  assert.ok(target.argv.includes('model_reasoning_effort="xhigh"'));
  assert.equal(target.cwd, app.registry.get(who).defaultDir);
  assert.equal(target.objective, undefined);
  assert.equal(rows[0].objective, undefined);
  assert.equal(target.depth,rows[0].depth);
  if (readOnly) { assert.ok(target.argv.includes("read-only")); assert.ok(!target.argv.includes("--dangerously-bypass-approvals-and-sandbox")); }
  const runs = app.db.listRunsByTask(taskId);
  assert.equal(runs.length,1);
  assert.equal(runs[0].model,backup);
  const switches = app.db.listRoleEvents(who).filter(e=>e.run_id===runs[0].id && e.event_type==="model_quota_switch");
  assert.equal(switches.length,1);
  assert.deepEqual(JSON.parse(switches[0].payload_json).target,{runtime:"codex",provider:"openai-codex",model:backup,thinking:"xhigh"});
  const notices = app.db.listCeoInbox().filter(i=>i.task_id===taskId && i.title.startsWith("[模型限额切换]"));
  assert.equal(notices.length,1);
  assert.equal(notices[0].from_role,who);
  assert.ok(notices[0].summary.includes(runs[0].id));
  assert.equal(app.db.getActiveSession(who).active_session_id,who+"-old");
  assert.equal(app.registry.get(who).model,"gemini-4-neon-high");
  return target;
}

test("owner chat preserves native startup retry, original CEO session and a single non-waking self notice", async t => {
  const app = await fixture(t,{ceo:"transport-quota"});
  const res = await app.chat(); assert.equal(res.status,200);
  const {task} = await res.json();
  const calls = app.trace().filter(x=>x.argv);
  assert.deepEqual(calls.map(x=>x.bin),["agy","agy","codex"]);
  assert.ok(calls.slice(0,2).every(x=>x.argv.includes("ceo-old")));
  assert.match(checkSwitch(app,task.id,"ceo").prompt,/保留原指令，核实验收/);
  assert.equal(app.db.getTask(task.id).status,"done");
  assert.equal(app.db.listRunsByRole("ceo").length,1);
  assert.equal(app.db.listCeoInbox().length,1);
  assert.equal((await app.orchestrator.recoverPendingCeoWakeups()).recoveredCount,0);
  assert.equal((await app.scheduler.checkDailyBriefing({now:new Date(2026,11,1,23,59)})).outcome,"skipped_0token");
  assert.equal(app.db.listRunsByRole("ceo").length,1);
  assert.equal(app.db.listCeoInbox()[0].status,"unread");
});

test("owner chat switches once after a pure thinking step with zero operations", async t => {
  const app = await fixture(t, {ceo:"thinking-quota"});
  const res = await app.chat();
  assert.equal(res.status, 200);
  const { task } = await res.json();
  assert.equal(app.db.getTask(task.id).status, "done");
  assert.deepEqual(app.trace().filter(row => row.argv).map(row => [row.bin, row.task]), [["agy", task.id], ["codex", task.id]]);
  checkSwitch(app, task.id, "ceo");
  assert.equal(fs.existsSync(path.join(app.dir, "deliveries.txt")), false);
  assert.equal(app.trace().some(row => row.reportStatus), false);
});

test("terminal quota leaves T2 and T3 on their original models without new tasks or notices", async t => {
  const app = await fixture(t,{});
  for (const [from,to] of [["ceo","lead"],["lead","dev"]]) {
    const res = await app.delegate(from,to);
    assert.equal(res.status,500);
    const task = app.db.listTasks().find(row=>row.assigned_to===to);
    const [run] = app.db.listRunsByTask(task.id);
    assert.deepEqual([task.created_by,task.objective_id,task.status,run.model],[from,null,"failed","gemini-4-neon-high"]);
    assert.match(task.result_summary,new RegExp(task.id + ".*待续"));
    assert.deepEqual(app.trace().filter(row=>row.task===task.id && row.argv).map(row=>row.bin),["agy"]);
  }
  await app.orchestrator.waitForDrain();
  assert.equal(app.db.listTasks().length,2);
  assert.equal(app.db.listRunsByRole("ceo").length,0);
  assert.deepEqual(app.db.listCeoInbox(),[]);
});

test("live T2 ask quota closes the injected task without queueing or switching the host", async t => {
  const app = await fixture(t,{lead:"live-quota"}, {lead:{circuitBreaker:{runTimeoutSec:4}}});
  const host = app.delegate("ceo","lead");
  for (let i=0;i<200 && !app.orchestrator.activeLiveChannels.has("lead");i++) await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(app.orchestrator.activeLiveChannels.has("lead"));
  const res = await app.post("internal/ask",{fromRole:"dev",toRole:"lead",message:"主轮期间核对",async:true});
  assert.equal(res.status,200);
  const { taskId } = await res.json();
  assert.equal((await host).status,200);
  await app.orchestrator.waitForDrain();
  assert.equal(app.db.listTasks().length,2);
  assert.equal(app.db.listRunsByRole("lead").length,1);
  assert.equal(app.db.listRunsByRole("lead")[0].status,"completed");
  const task = app.db.getTask(taskId);
  assert.equal(task.status,"failed");
  assert.match(task.result_summary,new RegExp(taskId + ".*待续"));
  const events = app.db.listRoleEvents("lead");
  assert.ok(events.some(e=>e.event_type==="soft_inject" && JSON.parse(e.payload_json).taskId===taskId));
  const held = events.find(e=>e.event_type==="quota_recovery_held" && JSON.parse(e.payload_json).taskId===taskId);
  assert.ok(held);
  t.diagnostic(JSON.stringify({ task, held }));
  assert.ok(!events.some(e=>e.event_type==="soft_inject_requeued"));
  assert.deepEqual(app.trace().filter(row=>row.argv).map(row=>[row.bin,row.turn]),[["agy",1],["agy",2]]);
  assert.deepEqual(app.db.listCeoInbox(),[]);
});

test("callback verifies its parent receipt without redispatching the parent file append", async t => {
  const app = await fixture(t,{dev:"write-ok",ceo:"quota",codex:"inject-delegate"});
  const res = await app.delegate("ceo","dev",{async:true,wakeCaller:true}); assert.equal(res.status,200);
  const parent = (await res.json()).taskId;
  await app.orchestrator.waitForDrain();
  const tasks = app.db.listTasks(); assert.equal(tasks.length,2);
  const review = tasks.find(x=>x.parent_id===parent);
  assert.equal(review.status,"done");
  assert.equal(app.db.getTask(parent).status,"done");
  assert.equal(app.db.listRunsByTask(review.id)[0].trigger_type,"async_delegate_callback");
  const target = checkSwitch(app,review.id,"ceo",true);
  assert.ok(target.prompt.includes('[ASYNC_DELEGATION_CALLBACK]') && target.prompt.includes('"kind":"parent"'));
  assert.equal(fs.readFileSync(path.join(app.dir,"deliveries.txt"),"utf8"),parent+"\n");
  assert.equal(app.db.listRunsByTask(parent).length,1);
  assert.doesNotMatch(target.prompt, /update_goal_progress|goal-test|co goal/);
  assert.match(review.result_summary, /已经核对交付/);
});

for (const mode of ["ordinary", "quota", "wait"]) {
  test("callback preserves failure or cancellation after standby: " + mode, async t => {
    const app = await fixture(t, {dev:"write-ok", ceo:"quota", codex:mode});
    const res = await app.delegate("ceo", "dev", {async:true, wakeCaller:true});
    assert.equal(res.status, 200);
    const parent = (await res.json()).taskId;
    if (mode === "wait") {
      const started = () => fs.existsSync(path.join(app.dir,"provider.jsonl")) && app.trace().some(row => row.bin === "codex" && row.argv);
      for (let i=0; i<200 && !started(); i++) await new Promise(resolve => setTimeout(resolve,15));
      assert.ok(started());
      app.orchestrator.abortRoleRun("ceo", {requestedBy:"owner", reason:"取消回执核对"});
    }
    await app.orchestrator.waitForDrain();
    const review = app.db.listTasks().find(task => task.parent_id === parent);
    const [run] = app.db.listRunsByTask(review.id);
    const delivery = fs.readFileSync(path.join(app.dir, "deliveries.txt"), "utf8");
    assert.equal(run.trigger_type, "async_delegate_callback");
    assert.equal(delivery, parent+"\n");
    assert.equal(review.status, "failed");
    if (mode === "wait") {
      assert.equal(run.status, "aborted");
      assert.match(review.result_summary, /已中止.*取消回执核对/);
    }
    if (mode === "ordinary") assert.match(review.result_summary, /Invalid workspace configuration/);
    if (mode === "quota") {
      assert.match(review.result_summary,/quota reached.*待续/);
      checkSwitch(app,review.id,"ceo",true);
      assert.equal(app.db.listTasks().length,2);
    }
  });
}

test("callback holds a quota failure after its own uncertain write despite a completed parent", async t => {
  const app = await fixture(t, { dev: "write-ok", ceo: "write-quota", codex: "inject-delegate" });
  const res = await app.delegate("ceo", "dev", { async: true, wakeCaller: true });
  assert.equal(res.status, 200);
  const parent = (await res.json()).taskId;
  await app.orchestrator.waitForDrain();
  const review = app.db.listTasks().find(task => task.parent_id === parent);
  assert.equal(review.status, "failed");
  assert.match(review.result_summary, /无法确认待办操作/);
  assert.deepEqual(app.trace().filter(row => row.task === review.id && row.argv).map(row => row.bin), ["agy"]);
  assert.equal(fs.readFileSync(path.join(app.dir, "deliveries.txt"), "utf8"), parent + "\n" + review.id + "\n");
});

test("persisted quota notices alone wake neither startup replay nor the daily briefing", async t => {
  const app = await fixture(t,{});
  const res = await app.chat();
  assert.equal(res.status,200);
  const { task: { id:taskId } } = await res.json();
  const [notice] = app.db.listCeoInbox();
  const briefing = day => app.scheduler.checkDailyBriefing({now:new Date(2026,11,day,23,59)});
  assert.equal((await app.orchestrator.recoverPendingCeoWakeups()).recoveredCount,0);
  assert.equal((await briefing(1)).outcome,"skipped_0token");
  assert.equal(app.db.listRunsByRole("ceo").length,1);
  assert.equal(app.db.getCeoInboxItem(notice.id).status,"unread");

  fs.writeFileSync(path.join(app.dir,"scenario.json"),JSON.stringify({quota,ceo:"ok"}));
  const item = () => app.db.addCeoInboxItem({fromRole:"lead",taskId,priority:"urgent",title:notice.title,summary:"普通未读"});
  const normal = item();
  assert.deepEqual((await app.orchestrator.recoverPendingCeoWakeups()).inboxIds,[normal.id]);
  assert.equal(app.db.getCeoInboxItem(normal.id).status,"processed");
  item();
  assert.equal((await briefing(2)).outcome,"sent");
  app.orchestrator.requestOwnerDecision({ title: "待确认事项" });
  assert.equal((await briefing(3)).outcome,"sent");
  assert.deepEqual(app.db.listRunsByRole("ceo").map(r => r.trigger_type).sort(),
    ["ceo_daily_briefing","ceo_daily_briefing","owner_chat","startup_recovery_wakeup"]);
  assert.equal(app.db.getCeoInboxItem(notice.id).status,"unread");
});

test("a delivered CEO report is authoritative; the replacement cannot repeat the API write or inline action", async t => {
  const app = await fixture(t,{ceo:"report-quota",codex:"retry-report"});
  const res = await app.chat(); assert.equal(res.status,200);
  const { task } = await res.json();
  assert.ok(checkSwitch(app,task.id,"ceo",true).prompt.includes('"kind":"report"'));
  assert.deepEqual(app.trace().filter(r=>r.reportStatus).map(r=>r.reportStatus),[200,401]);
  assert.deepEqual(app.db.listMessages("ceo").filter(m=>m.task_id===task.id).map(m=>m.kind),["report"]);
  assert.equal(app.db.listTasks().length,1);
});

test("unknown file side effect is held with evidence and exactly one physical write", async t => {
  const app = await fixture(t,{ceo:"write-quota"});
  const res = await app.chat(); assert.equal(res.status,500);
  const [task] = app.db.listTasks(); assert.equal(task.status,"failed");
  assert.deepEqual(app.trace().filter(x=>x.argv).map(x=>x.bin),["agy"]);
  assert.ok(app.db.listRoleEvents("ceo").some(e=>e.event_type==="quota_recovery_held"));
  assert.equal(fs.readFileSync(path.join(app.dir,"deliveries.txt"),"utf8"),task.id+"\n");
});

for (const scenario of ["ordinary","backup-ordinary","double-quota","already-backup"]) {
  test("terminal path: " + scenario, async t => {
    const already = scenario==="already-backup", ordinary = scenario==="ordinary";
    const app = await fixture(t,{ceo:ordinary?"ordinary":"quota",codex:scenario==="backup-ordinary"?"ordinary":"quota"},
      already ? {ceo:{runtime:"codex",provider:"openai-codex",model:backup,thinking:"xhigh"}} : {});
    const res = await app.chat(); assert.equal(res.status,500);
    const [task] = app.db.listTasks(); assert.equal(task.status,"failed");
    const expected = already ? ["codex"] : ordinary ? ["agy"] : ["agy","codex"];
    assert.deepEqual(app.trace().filter(x=>x.argv).map(x=>x.bin),expected);
    assert.equal(app.db.listCeoInbox().length,expected.length-1);
    const [run] = app.db.listRunsByTask(task.id);
    if (scenario.includes("ordinary")) assert.equal(run.error_text,"Invalid workspace configuration");
    else {
      assert.ok(run.error_text.startsWith(quota));
      assert.match(task.result_summary,new RegExp(task.id + ".*待续"));
      if (!already) checkSwitch(app,task.id,"ceo");
      assert.deepEqual(app.db.listRecentUnreadTaskInbox(),[]);
    }
  });
}

test("replacement shares the original role deadline", async t => {
  const app = await fixture(t,{ceo:"slow-quota",codex:"slow-ok"},{ceo:{circuitBreaker:{runTimeoutSec:1.35}}});
  const res = await app.chat(); assert.equal(res.status,500);
  assert.match((await res.json()).error,/超时/);
  assert.deepEqual(app.trace().filter(x=>x.argv).map(x=>x.bin),["agy","codex"]);
});

test("cancellation reaches the replacement process and never starts another attempt", async t => {
  const app = await fixture(t,{codex:"wait"});
  const request = app.chat();
  const log = path.join(app.dir,"provider.jsonl");
  for (let i=0;i<200 && !(fs.existsSync(log) && app.trace().some(x=>x.bin==="codex" && x.argv));i++) await new Promise(r=>setTimeout(r,15));
  assert.ok(app.trace().some(x=>x.bin==="codex" && x.argv));
  app.orchestrator.abortRoleRun("ceo",{requestedBy:"owner",reason:"取消限额接续"});
  await request;
  assert.equal(app.db.listRunsByRole("ceo")[0].status,"aborted");
  assert.deepEqual(app.trace().filter(x=>x.argv).map(x=>x.bin),["agy","codex"]);
});

test("an existing Sol quota receipt continues on Astra once without rewriting history or replaying delivery", async t => {
  const app = await fixture(t,{ceo:"report-quota"});
  const { task } = await (await app.chat()).json();
  app.db.db.prepare(`UPDATE run_events SET payload_json=json_set(payload_json, '$.target.model', ?)
    WHERE event_type='model_quota_switch'`).run("gpt-6.2-sol");
  await app.orchestrator.executeRoleRun({roleId:"ceo",taskId:task.id,prompt:"核对已交付结果"});
  const calls = app.trace().filter(row => row.argv);
  assert.deepEqual(calls.map(r => r.bin), ["agy", "codex", "codex"]);
  const {argv} = calls.at(-1);
  assert.equal(argv[argv.indexOf("-m")+1], backup);
  assert.ok(argv.includes("read-only") && argv.includes('model_reasoning_effort="xhigh"'));
  assert.equal(app.db.getTaskQuotaSwitch(task.id).target_model, "gpt-6.2-sol");
  assert.equal(app.db.listCeoInbox().length, 1);
  assert.equal(app.trace().filter(row => row.reportStatus).length, 1);
});

test("failed verification uses the already chosen standby for the repair turn without another notice", async t => {
  const app = await fixture(t,{});
  const res = await app.delegate("owner","ceo",{cwd:app.dir,verifyCmd:"test -f checked || { touch checked && exit 1; }"});
  assert.equal(res.status,200);
  const { taskId } = await res.json();
  const task = app.db.getTask(taskId);
  assert.equal(task.status,"done");
  assert.equal(JSON.parse(task.artifacts_json).verifyRetries,1);
  assert.deepEqual(app.trace().filter(x=>x.argv).map(x=>[x.bin,x.task]),[["agy",taskId],["codex",taskId],["codex",taskId]]);
  assert.ok(app.trace().filter(x=>x.argv).at(-1).prompt.includes("[VERIFY_RETRY]"));
  assert.deepEqual(app.db.listRunsByTask(taskId).map(r=>r.model),[backup,backup]);
  assert.equal(app.db.listCeoInbox().filter(i=>i.task_id===taskId).length,1);
  assert.deepEqual(app.db.listRecentUnreadTaskInbox(),[]);
});

for (const [runtime, binary] of [["pi","pi"], ["gemini-cli","gemini"]]) {
  test(runtime + " terminal provider quota has no approved standby", async t => {
    const app = await fixture(t,{}, {ceo:{runtime,provider:"google"}});
    const res = await app.chat(); assert.equal(res.status,500);
    const [task] = app.db.listTasks();
    assert.deepEqual(app.trace().filter(x=>x.argv).map(x=>[x.bin,x.task]),[[binary,task.id]]);
    assert.match(task.result_summary,/无备用路线.*待续/);
    assert.deepEqual(app.db.listCeoInbox(),[]);
  });
}
