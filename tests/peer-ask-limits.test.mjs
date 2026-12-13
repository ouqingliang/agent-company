import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCompanyApp } from "../src/server.mjs";

test("co ask deduplicates concurrent sync/async requests and applies a rolling limit only to T3", async t => {
  for (const key of Object.keys(process.env)) if (key === "PORT" || key.startsWith("AGENT_COMPANY_")) delete process.env[key];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"peer-ask-"));
  const other = fs.mkdtempSync(path.join(dir,"other-"));
  fs.writeFileSync(path.join(dir,"company.json"),JSON.stringify({defaultCwd:dir}));
  fs.writeFileSync(path.join(dir,".env.local"),"AGENT_COMPANY_AUTH_TOKEN=peer-ask-fixture\n");
  const app = createCompanyApp({companyDir:dir,startBackground:false});
  t.after(async () => { await app.orchestrator.waitForDrain(); app.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  for (const [id,tier,reportsTo] of [["ceo",1,"owner"],["lead",2,"ceo"],["dev",3,"lead"],["qa",3,"lead"]]) {
    app.registry.saveRole({id,tier,reportsTo,runtime:"mock",model:"mock-1"});
  }
  const leadDefault = app.registry.get("lead").defaultDir;
  fs.mkdirSync(leadDefault, { recursive: true });
  fs.symlinkSync(leadDefault,path.join(other,"alias"),"junction");
  await new Promise(resolve=>app.server.listen(0,"127.0.0.1",resolve));
  const url = "http://127.0.0.1:" + app.server.address().port;
  const token = "peer-ask-fixture";
  const requests = [];
  const post = async (route,body,caller) => {
    const headers = {"content-type":"application/json",authorization:"Bearer "+token};
    if (caller) headers["x-caller-role"] = caller;
    const res = await fetch(url+"/api/internal/"+route,{method:"POST",
      headers,body:JSON.stringify(body)});
    const result = await res.json();
    requests.push({route,body,http:res.status,result});
    return {http:res.status,...result};
  };
  const ask = (body={}) => post("ask",{fromRole:"dev",toRole:"lead",message:"核对 __SIMULATE_SLOW_MS:180__",...body});
  const cli = (...args) => promisify(execFile)(process.execPath,[path.resolve("bin/co.mjs"),"ask",...args],
    {env:{...process.env,AGENT_COMPANY_URL:url,AGENT_COMPANY_AUTH_TOKEN:token,AGENT_COMPANY_CALLER_ROLE:"dev"}});
  let now = Date.now();
  t.mock.method(Date,"now",()=>now);

  const firstWave = await Promise.all([ask(),ask({async:true,cwd:leadDefault}),ask({cwd:path.join(other,"alias"),async:true})]);
  assert.ok(firstWave.every(x=>x.http===200));
  assert.equal(firstWave.filter(x=>!x.duplicate).length,1);
  const [{taskId}] = firstWave;
  assert.ok(firstWave.every(x=>x.taskId===taskId && ["queued","running","done"].includes(x.status)));
  await app.orchestrator.waitForDrain();
  assert.equal(app.db.listRunsByTask(taskId).length,1);
  assert.match((await cli("lead","核对 __SIMULATE_SLOW_MS:180__","--async")).stdout,new RegExp(taskId+" \\| status=done"));

  now += 60_000;
  const receiver = await ask({toRole:"ceo"});
  now += 60_000;
  const directory = await ask({cwd:other});
  assert.equal(new Set([taskId,receiver.taskId,directory.taskId]).size,3);
  assert.equal(receiver.http,200);
  assert.equal(directory.http,200);
  assert.equal((await ask({message:"不同正文"})).http,429);
  assert.equal((await ask({message:"不同正文",async:true})).http,429);
  assert.equal((await post("ask",{fromRole:"lead",toRole:"ceo",message:"仍属 T3"}, "dev")).http,429);
  assert.equal((await ask({cwd:other,async:true})).taskId,directory.taskId);
  assert.equal(app.db.listTasks().length,3);

  // The caller dimension is independent, and neither T2 nor delegation spends T3's budget.
  const otherCaller = await ask({fromRole:"qa"});
  assert.equal(otherCaller.http,200);
  assert.notEqual(otherCaller.taskId,taskId);
  for (let i=0;i<4;i++) assert.equal((await ask({fromRole:"lead",toRole:"ceo",message:"管理岗 "+i})).http,200);
  const delegated = await post("delegate",{fromRole:"lead",toRole:"dev",description:"校验派单独立"});
  assert.equal(delegated.http,200);
  assert.equal(app.db.getTask(delegated.taskId).status,"done");

  now += 59_999;
  assert.equal((await ask({message:"不同正文"})).http,429);
  now += 1;
  const recovered = await ask({message:"不同正文",async:true});
  assert.equal(recovered.http,200);
  assert.ok(!recovered.duplicate && recovered.taskId);
  assert.equal((await ask({message:"再下一笔"})).http,429);
  await app.orchestrator.waitForDrain();
  assert.equal(app.db.getTask(recovered.taskId).status,"done");
  assert.equal(app.db.listRunsByTask(taskId).length,1);
  t.diagnostic(JSON.stringify({firstWave,requests,tasks:app.db.listTasks().map(x=>[x.id,x.created_by,x.assigned_to,x.status])}));
});

test("peer ask without cwd never injects or coalesces into another task's explicit directory", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peer-ask-cwd-"));
  const [hostDir, other] = ["host", "other"].map(name => fs.mkdtempSync(path.join(dir, name)));
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  const orch = app.orchestrator;
  for (const [id, tier] of [["dev", 3], ["reader", 2]]) app.registry.saveRole({ id, tier, runtime: "mock", maxConcurrency: 1 });
  t.after(async () => { orch.abortRoleRun("reader"); await orch.waitForDrain(); app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + app.server.address().port + "/api/internal/ask";
  const ask = async opts => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json",
      "X-Caller-Role": "dev", Authorization: "Bearer " + (process.env.AGENT_COMPANY_AUTH_TOKEN || "") },
      body: JSON.stringify({ toRole: "reader", message: "核对工作位置", ...opts }) });
    assert.equal(res.status, 200);
    return res.json();
  };
  const host = orch.executeRoleRun({ roleId: "reader", cwd: hostDir, prompt: "__SIMULATE_SLOW_MS:5000__" }).catch(err => err.code);
  for (let i = 0; i < 100 && !orch.activeLiveChannels.has("reader"); i++) await delay(10);
  const live = orch.activeLiveChannels.get("reader");
  assert.ok(live);
  const same = await ask({ cwd: hostDir });
  const implicit = await ask({ async: true });
  const different = await ask({ cwd: other, async: true });
  assert.deepEqual([implicit.status, different.status, orch.getEmployeeState("reader").queuedCount], ["queued", "queued", 2]);
  assert.deepEqual(app.db.listRoleEvents("reader").filter(e => e.event_type === "soft_inject")
    .map(e => [e.run_id, JSON.parse(e.payload_json).taskId]), [[live.runId, same.taskId]]);
  orch.abortRoleRun("reader", { runId: live.runId });
  assert.equal(await host, "ABORTED");
  await orch.waitForDrain();
  for (const [taskId, expected] of [[implicit.taskId, app.registry.get("reader").defaultDir], [different.taskId, other]]) {
    const [run] = app.db.listRunsByTask(taskId);
    assert.ok(run.output_text.includes(`[cwd=${expected}]`));
    assert.equal(app.db.getTask(taskId).status, "done");
  }
});

test("persisted non-barrier delegations suppress repeat asks regardless of wakeCaller, with a blocked escape", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peer-ask-callback-"));
  fs.writeFileSync(path.join(dir, "company.json"), JSON.stringify({ defaultCwd: dir }));
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  const orch = app.orchestrator;
  t.after(async () => { orch.abortRoleRun("lead"); await orch.waitForDrain(); app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const [id, tier, reportsTo] of [["ceo", 1, "owner"], ["lead", 2, "ceo"]]) {
    app.registry.saveRole({ id, tier, reportsTo, runtime: "mock", defaultDir: dir });
  }
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + app.server.address().port;
  const ask = (message, reason) => fetch(url + "/api/internal/ask", {
    method: "POST", headers: { "content-type": "application/json", "x-caller-role": "lead" },
    body: JSON.stringify({ toRole: "ceo", message, reason }),
  });
  const delegate = wakeCaller => orch.delegateTask({
    fromRole: "ceo", toRole: "lead", description: "__SIMULATE_SLOW_MS:3000__", async: true, wakeCaller,
  });
  const first = await delegate(true);
  const denied = await ask("结单提前汇报");
  assert.equal(denied.status, 409);
  assert.match((await denied.json()).error, new RegExp(first.taskId));
  assert.equal(app.db.listRunsByRole("ceo").length, 0);
  const cli = await promisify(execFile)(process.execPath, ["bin/co.mjs", "ask", "ceo", "确有阻塞", "--reason", "blocked", "--async"],
    { env: { ...process.env, AGENT_COMPANY_URL: url, AGENT_COMPANY_CALLER_ROLE: "lead" } });
  assert.match(cli.stdout, /已异步询问 ceo/);
  const waitLead = async () => {
    for (let i = 0; i < 100 && !orch.getEmployeeState("lead").activeRunId; i++) await delay(10);
    assert.ok(orch.getEmployeeState("lead").activeRunId);
  };
  await waitLead();
  orch.abortRoleRun("lead");
  await orch.waitForDrain();
  assert.ok(app.db.listRunsByRole("ceo").some(run => run.trigger_type === "async_delegate_callback"));
  const quiet = await delegate(false);
  await waitLead();
  const quietDenied = await ask("无回推同样不重复询问");
  assert.equal(quietDenied.status, 409);
  assert.match((await quietDenied.json()).error, new RegExp(quiet.taskId));
  orch.abortRoleRun("lead");
  await orch.waitForDrain();
  const stored = app.db.createTask({ id:"task-persisted-only", createdBy:"ceo", assignedTo:"lead", title:"fixture", description:"fixture" });
  assert.equal(orch.activeExecutions.size, 0);
  const storedDenied = await ask("仅落库仍拦截");
  assert.equal(storedDenied.status, 409);
  assert.match((await storedDenied.json()).error, new RegExp(stored.id));
  assert.equal((await ask("确有阻塞再次询问", "blocked")).status, 200);
  app.db.updateTask(stored.id, { status:"done" });
  app.db.createTask({ id:"collab-fixture", createdBy:"ceo", assignedTo:"lead", title:"fixture", description:"fixture" });
  assert.equal((await ask("协作卡不当作派单")).status, 200);
});
