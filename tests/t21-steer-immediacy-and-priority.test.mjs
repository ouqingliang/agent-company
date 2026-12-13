import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isOwnerDirectRun } from "../src/domain/task-view.mjs";
import { createCompanyApp } from "../src/server.mjs";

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

async function listen(app) {
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + app.server.address().port;
  const signal = AbortSignal.timeout(10_000);
  return (route, { bearer = token, headers = {}, body, method = body === undefined ? "GET" : "POST" } = {}) => fetch(url + "/api/" + route, {
    method, signal,
    headers: { ...(bearer && { authorization: `Bearer ${bearer}` }), "content-type": "application/json", ...headers },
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

test("Codex and Antigravity stop blocked workers and resume their native session, or wait when requested", async t => {
  for (const agy of [false, true]) {
    const runtime = agy ? "antigravity-cli" : "codex";
    for (const [label, mode, queue] of [["default", {}, false], ["queue", { queue: true }, true],
      ["legacy interrupt", { interrupt: true }, false],
      ["legacy soft", { deliveryMode: "soft_inject" }, false], ["legacy queue", { deliveryMode: "queue_coalesce" }, true]]) {
      await t.test(`${runtime} ${label}`, async t => {
        const app = fixture(t, { [agy ? "antigravityBin" : "codexBin"]: `
          const fs = require("node:fs");
          const args = process.argv.slice(2);
          const agy = ${agy};
          const emit = e => console.log(JSON.stringify(e));
          let turns = 0;
          const start = input => {
            fs.appendFileSync("calls.jsonl", JSON.stringify({ args, input, pid: process.pid, ts: Date.now() }) + "\\n");
            if (++turns > 1) return; // A soft push cannot unblock this worker.
            if (!agy) emit({type:"thread.started", thread_id:"native-thread"});
            const finish = () => {
              if (agy) emit({event:"result",result:{status:"SUCCESS",conversation_id:"native-thread",response:"fixture done"}});
              else {
                emit({type:"item.completed",item:{type:"agent_message",text:"fixture done"}});
                emit({type:"turn.completed"});
              }
            };
            if (!input.includes("BLOCK_UNTIL_RELEASED")) return finish();
            if (agy) emit({step_update:{state:"RUNNING",tool_name:"bash"}});
            else emit({type:"item.started",item:{type:"command_execution",command:"blocked command"}});
            const timer = setInterval(() => {
              if (!fs.existsSync("release")) return;
              clearInterval(timer);
              finish();
            }, 10);
          };
          if (agy) require("node:readline").createInterface({input:process.stdin}).on("line", line => start(JSON.parse(line).message.content));
          else start(fs.readFileSync(0,"utf8"));
        ` });
        const dir = app.paths.companyDir;
        const orch = app.orchestrator;
        app.registry.saveRole({ id: "lead", tier: 2, reportsTo: "ceo", runtime, defaultDir: dir });
        const request = await listen(app);
        // agy reports an ID at its first result, while Codex announces it before the first tool call.
        if (agy) await orch.executeRoleRun({ roleId: "lead", prompt: "establish native conversation" });
        const first = orch.executeRoleRun({ roleId: "lead", prompt: "BLOCK_UNTIL_RELEASED", timeoutSec: 8 }).catch(e => e);
        const calls = () => fs.readFileSync(path.join(dir, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
        const release = path.join(dir, "release");
        try {
          await until(() => app.db.listRoleEvents("lead").some(e => e.event_type === "tool_start"));
          const original = orch.getEmployeeState("lead").activeRunId;
          assert.equal(app.db.getActiveSession("lead")?.active_session_id, "native-thread");
          if (agy) assert.ok(orch.activeLiveChannels.has("lead"));
          const t0 = Date.now();
          const response = await request("roles/lead/steer", { body: { message: "correct direction", ...mode } });
          assert.equal(response.status, 200);
          const result = await response.json();
          assert.deepEqual([result.deliveryMode, result.interrupted, result.queued, result.preservedSessionId],
            [queue ? "queue_coalesce" : "interrupt", !queue, queue, "native-thread"]);
          const before = agy ? 2 : 1;
          if (queue) {
            assert.equal(app.db.getRun(original).status, "running");
            assert.equal(calls().length, before);
            fs.writeFileSync(release, "");
          }
          await until(() => calls().length > before);
          const launches = calls();
          const correction = launches.at(-1);
          assert.equal(launches.length, before + 1);
          assert.notEqual(correction.pid, launches.at(-2).pid);
          if (agy) {
            assert.ok(correction.args.includes("--conversation"));
            assert.equal(correction.args[correction.args.indexOf("--conversation") + 1], "native-thread");
          } else {
            assert.deepEqual(correction.args.slice(0, 2), ["exec", "resume"]);
            assert.deepEqual(correction.args.slice(-2), ["native-thread", "-"]);
          }
          assert.match(correction.input, /上级动态纠偏[\s\S]*correct direction/);
          assert.equal(app.db.getRun(original).status, queue ? "completed" : "aborted");
          assert.equal(fs.existsSync(release), queue);
          await first;
          await orch.waitForDrain();
          assert.equal(app.db.listRunsByRole("lead").find(r => r.trigger_type === "steer").status, "completed");
          assert.equal(app.db.getActiveSession("lead").active_session_id, "native-thread");
          assert.ok(!app.db.listRoleEvents("lead").some(e => e.event_type === "soft_inject"));
          t.diagnostic(JSON.stringify({ oldRun: app.db.getRun(original).status, startMs: correction.ts - t0,
            resumed: result.preservedSessionId }));
        } finally {
          fs.writeFileSync(release, "");
          await first;
          await orch.waitForDrain();
        }
      });
    }
  }
});


test("worker identity takes precedence at every privileged write with and without a console token", async t => {
  for (const master of [false, true]) await t.test(String(master), async t => {
    const app = fixture(t, { codexBin: `
      const fs = require("node:fs");
      const { AGENT_COMPANY_WORKER_TOKEN: worker, AGENT_COMPANY_AUTH_TOKEN: compat } = process.env;
      fs.writeFileSync("worker-ready", String(!!worker && worker === compat));
      process.stdin.resume();
      setInterval(() => {}, 1000);` });
    if (!master) fs.unlinkSync(path.join(app.paths.companyDir, ".env.local"));
    const request = await listen(app);
    for (const [id, tier, reportsTo] of [["ceo", 1, "owner"], ["lead", 2, "ceo"], ["dev", 3, "lead"]]) {
      app.registry.saveRole({ id, tier, reportsTo, runtime: "codex", defaultDir: app.paths.companyDir });
    }
    const orch = app.orchestrator;
    const running = orch.executeRoleRun({ roleId: "dev", prompt: "identity fixture", timeoutSec: 8 }).catch(e => e);
    try {
      const file = path.join(app.paths.companyDir, "worker-ready");
      await until(() => fs.existsSync(file));
      assert.equal(fs.readFileSync(file, "utf8"), "true");
      const [[bearer, role]] = orch.workerTokens;
      assert.equal(role, "dev");
      const topic = orch.createRoleTopicSession("ceo", { title: "归档权限测试" });
      assert.equal(topic.status, "active");
      for (const route of [`sessions/${topic.id}`, `roles/ceo/sessions/${topic.id}`]) {
        const res = await request(route, { method: "PATCH", bearer: null, body: { status: "archived" } });
        assert.equal(res.status, 401, route);
        assert.equal(app.db.getRoleSession(topic.id).status, "active", route);
      }
      for (const route of ["roles", "roles/lead/pause", "roles/lead/resume", "roles/lead/trigger", "decisions",
        "decisions/sample/resolve", "company/autonomy", "system/upgrade", "repos/code/sync", "repos/company/sync"]) {
        const anonymous = await request(route, { bearer: null, body: {} });
        assert.equal(anonymous.status, 401, route);
        const res = await request(route, { bearer, headers: { "x-caller-role": "owner" },
          body: { requestedBy: "owner", title: "sample", dryRun: true, id: "another" } });
        assert.equal(res.status, 403, route);
      }
      assert.equal((await request("roles/lead", { method: "DELETE", bearer: null })).status, 401);
      assert.equal((await request("decisions", { bearer: null, headers: { cookie: "session=invalid" }, body: {} })).status, 401);
      assert.equal((await request("health", { bearer: null })).status, master ? 401 : 200);
    } finally {
      orch.abortRoleRun("dev");
      await running;
      assert.equal(orch.workerTokens.size, 0);
      const unlocked = await request("company/autonomy", { bearer: null, body: { enabled: false } });
      assert.equal(unlocked.status, master ? 401 : 200);
    }
  });
});

test("two interrupt steers preserve task, verification and batch callback; idle steers notify their requester", async t => {
  const app = fixture(t), orch = app.orchestrator;
  for (const [id, tier, reportsTo] of [["ceo", 1, "owner"], ["lead", 2, "ceo"], ["dev", 3, "lead"]]) {
    app.registry.saveRole({ id, tier, reportsTo, runtime: "mock", defaultDir: app.paths.companyDir });
  }
  await orch.executeRoleRun({ roleId: "dev", prompt: "warm session" });
  const result = await orch.delegateBatch({ fromRole: "lead", notifyOwner: false, tasks: [
    { toRole: "dev", description: "original __SIMULATE_SLOW_MS:1500__", verifyCmd: "echo verified > passed", cwd: app.paths.companyDir },
  ] });
  const id = result.tasks[0].taskId;
  for (const [count, message] of [[1, "first __SIMULATE_SLOW_MS:1500__"], [2, "final direction"]]) {
    await until(() => app.db.listRunsByTask(id).length === count && orch.workerTokens.size > 0);
    assert.equal(orch.steerRole("dev", { requestedBy: "lead", message }).interrupted, true);
    assert.equal(app.db.getTask(id).status, "running");
  }
  await until(() => app.db.getBarrier(result.barrierId).status === "completed");
  assert.deepEqual(app.db.listRunsByTask(id).map(r => r.status).sort(), ["aborted", "aborted", "completed"]);
  assert.equal(app.db.getTask(id).status, "done");
  assert.equal(fs.readFileSync(path.join(app.paths.companyDir, "passed"), "utf8").trim(), "verified");
  assert.equal(app.db.listRunsByRole("lead").filter(r => r.trigger_type === "barrier_callback").length, 1);
  for (const requester of ["lead", "ceo"]) {
    orch.steerRole("dev", { requestedBy: requester, message: "idle follow-up" });
    await until(() => app.db.listRunsByRole(requester).some(r => r.trigger_type === "async_delegate_callback" && r.status === "completed"));
  }
  assert.ok(app.db.listCeoInbox().some(i => i.title.includes("纠偏完成")));
  await orch.waitForDrain();
});

test("idle steer delivers the terminal outcome only to the final requester and topic", async t => {
  for (const scenario of ["failure", "owner takeover", "superior takeover"]) await t.test(scenario, async t => {
    const app = fixture(t), orch = app.orchestrator;
    for (const [id, tier, reportsTo] of [["ceo", 1, "owner"], ["lead", 2, "ceo"], ["dev", 3, "lead"]]) {
      app.registry.saveRole({ id, tier, reportsTo, runtime: "mock", defaultDir: app.paths.companyDir });
    }
    const leadTopic = orch.createRoleTopicSession("lead", { title: "原发起话题" }).id;
    const ceoTopic = orch.createRoleTopicSession("ceo", { title: "接管话题" }).id;
    const callback = id => app.db.listRunsByRole(id).filter(r => r.trigger_type === "async_delegate_callback");
    const fail = scenario === "failure";
    const start = orch.steerRole("dev", { requestedBy: "lead", callerSessionId: leadTopic,
      message: "检查交付状态".padEnd(64, " ") + (fail ? "__SIMULATE_ERROR__" : "__SIMULATE_SLOW_MS:1500__") });
    if (fail) {
      await until(() => callback("lead").some(r => r.status === "completed"));
      const [run] = callback("lead");
      assert.equal(run.session_id, leadTopic);
      assert.match(run.prompt_preview, /纠偏失败/);
      assert.match(run.prompt_preview, /最终状态：failed/);
      assert.match(run.prompt_preview, /Simulated worker failure/);
    } else {
      await until(() => orch.workerTokens.size > 0);
      const owner = scenario === "owner takeover";
      assert.equal(orch.steerRole("dev", { requestedBy: owner ? "owner" : "ceo", message: "接管后交付",
        callerSessionId: owner ? null : ceoTopic, sessionId: start.sessionId }).interrupted, true);
      await until(() => app.db.listRunsByRole("dev").some(r => r.status === "completed"));
      if (!owner) await until(() => callback("ceo").some(r => r.status === "completed"));
      await orch.waitForDrain();
      const final = app.db.listRunsByRole("dev").find(r => r.status === "completed");
      assert.equal(isOwnerDirectRun(final), owner);
      assert.deepEqual(callback("lead"), []);
      assert.deepEqual(callback("ceo").map(r => r.session_id), owner ? [] : [ceoTopic]);
      assert.equal(app.db.listCeoInbox().filter(i => i.title.includes("[纠偏完成] 接管后交付")).length, owner ? 0 : 1);
    }
    await orch.waitForDrain();
  });
});
