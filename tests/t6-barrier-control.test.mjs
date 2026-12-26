import { testConsole } from "./fixtures/console-client.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createCompanyApp } from "../src/server.mjs";
import { BARRIER_TRIGGER_MODE, TASK_STATUS } from "../src/domain/types.mjs";
import { buildRoleSystemPrompt } from "../src/execution/prompt-builder.mjs";
import { parseFlags } from "../bin/co.mjs";

delete process.env.AGENT_COMPANY_AUTH_TOKEN;
delete process.env.AGENT_COMPANY_DEPTH;
delete process.env.AGENT_COMPANY_TASK_ID;
delete process.env.AGENT_COMPANY_OBJECTIVE_ID;
delete process.env.AGENT_COMPANY_CALLER_ROLE;

const execFileAsync = promisify(execFile);

function makeTempCompany() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t6-barrier-"));
  const companyDir = path.join(base, "agent-hq");
  fs.mkdirSync(companyDir, { recursive: true });
  fs.writeFileSync(
    path.join(companyDir, "company.json"),
    JSON.stringify({
      name: "T6 Control HQ",
      defaultCwd: base,
      port: 0,
      autonomyEnabled: true,
      dailyBriefingTime: "18:00",
      runtimeDefaults: {},
    }),
    "utf8"
  );
  const app = createCompanyApp({ companyDir, startBackground: false });
  app.registry.saveRole({
    id: "ceo",
    name: "CEO",
    title: "Chief Executive",
    tier: 1,
    reportsTo: "owner",
    runtime: "mock",
    model: "mock-1",
    charter: "Lead company",
    sop: "Review carefully",
  });
  app.registry.saveRole({
    id: "ops-lead",
    name: "Ops Lead",
    title: "Ops Lead",
    tier: 2,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
    charter: "Manage ops",
    sop: "Drive ops",
  });
  app.registry.saveRole({
    id: "research-lead",
    name: "Research Lead",
    title: "Research Lead",
    tier: 2,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
    charter: "Manage research",
    sop: "Drive research",
  });
  app.registry.saveRole({
    id: "doc-auditor",
    name: "Doc Auditor",
    title: "Doc Auditor",
    tier: 3,
    reportsTo: "ops-lead",
    runtime: "mock",
    model: "mock-1",
    charter: "Audit docs",
    sop: "Report honestly",
  });
  app.registry.saveRole({
    id: "platform-dev",
    name: "Platform Dev",
    title: "Platform Dev",
    tier: 3,
    reportsTo: "research-lead",
    runtime: "mock",
    model: "mock-1",
    charter: "Write code",
    sop: "Verify code",
  });
  return { base, companyDir, app };
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 20, label = "condition" } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("T6-1. first_hit race triggers immediately on first success, aborts slow sibling, and skips queued sibling", async () => {
  const { base, app } = makeTempCompany();
  const events = [];
  app.orchestrator.on("sse", (ev) => events.push(ev));

  try {
    const t0 = Date.now();
    const batch = await app.orchestrator.delegateBatch({
      fromRole: "ceo",
      title: "竞速查真因",
      triggerMode: BARRIER_TRIGGER_MODE.FIRST_HIT,
      tasks: [
        { toRole: "doc-auditor", title: "快路探针", description: "快速命中目标" },
        { toRole: "platform-dev", title: "慢路长跑", description: "慢速执行 __SIMULATE_SLOW_MS:2500__" },
        { toRole: "platform-dev", title: "排队冗余路", description: "排队中不应再跑 __SIMULATE_SLOW_MS:1500__" },
      ],
    });

    await waitFor(
      () => {
        const b = app.db.getBarrier(batch.barrierId);
        return b?.status === "completed" && app.orchestrator.getActiveWork().count === 0;
      },
      { timeoutMs: 4000, label: "first_hit barrier settled quickly" }
    );
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 1500, `Expected fast first_hit settlement < 1500ms, got ${elapsedMs}ms`);

    const finalBarrier = app.db.getBarrier(batch.barrierId);
    assert.equal(finalBarrier.trigger_reason, "first_hit");
    assert.equal(app.db.getTask(batch.tasks[0].taskId).status, TASK_STATUS.DONE);
    assert.equal(app.db.getTask(batch.tasks[1].taskId).status, TASK_STATUS.FAILED);
    assert.equal(app.db.getTask(batch.tasks[2].taskId).status, TASK_STATUS.FAILED);
    assert.equal(app.db.listRunsByTask(batch.tasks[2].taskId).length, 0, "Queued sibling must never spawn a run");

    const ownerReport = app.db.listMessages("ceo", 10).find((m) => m.kind === "report");
    assert.ok(ownerReport?.content.startsWith("📬"));
    assert.ok(events.some((e) => e.type === "barrier_triggered" && e.data?.triggerReason === "first_hit"));
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T6-2. each_done mode streams incremental barrier_progress + caller wake per arrival, then final aggregation", async t => {
  const { base, app } = makeTempCompany();
  const spy = t.mock.method(app.orchestrator, "executeRoleRun");
  const events = [];
  app.orchestrator.on("sse", (ev) => events.push(ev));

  try {
    const batch = await app.orchestrator.delegateBatch({
      fromRole: "ceo",
      title: "流式审阅批次",
      triggerMode: BARRIER_TRIGGER_MODE.EACH_DONE,
      tasks: [
        { toRole: "doc-auditor", title: "先到模块", description: "迅速完成" },
        { toRole: "platform-dev", title: "后到模块", description: "较慢完成 __SIMULATE_SLOW_MS:260__" },
      ],
    });

    await waitFor(
      () =>
        app.db.getBarrier(batch.barrierId)?.status === "completed" &&
        app.orchestrator.getActiveWork().count === 0,
      { timeoutMs: 5000, label: "each_done barrier settled" }
    );

    const progressEvs = events.filter((e) => e.type === "barrier_progress" && e.data?.barrierId === batch.barrierId);
    assert.equal(progressEvs.length, 1);
    assert.equal(progressEvs[0].data.settledTaskId, batch.tasks[0].taskId);

    const ceoRuns = app.db.listRunsByRole("ceo", 20);
    const streamRuns = ceoRuns.filter((r) => r.trigger_type === "barrier_each_done");
    const finalRuns = ceoRuns.filter((r) => r.trigger_type === "barrier_callback");
    assert.equal(streamRuns.length, 1, "Caller should receive 1 incremental wake while sibling is in flight");
    assert.equal(finalRuns.length, 1, "Caller should receive 1 final aggregation wake once all settle");
    const prompt = type => spy.mock.calls.find(c => c.arguments[0].triggerType === type).arguments[0].prompt;
    const stream = prompt("barrier_each_done");
    assert.match(stream, /沿原单只补缺口.*确实依赖.*才交接.*不重复通知/);
    assert.doesNotMatch(stream, /打回重做|立即.*转发|co delegate|co ask/);
    assert.match(stream, /co abort <roleId> --task <taskId>.*止损/);
    assert.match(prompt("barrier_callback"), /无新派子任务时，直接写出最终结论，系统会自动回传老板/);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T6-3. co abort and POST /api/roles/:id/abort enforce CEO/T2/T3 permission matrix", async () => {
  const { base, app } = makeTempCompany();
  const client = testConsole(app);
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const cliPath = path.join(app.paths.codeDir, "bin", "co.mjs");

  try {
    // Permission denials (403)
    const t3Deny = await client.fetch(`${baseUrl}/api/roles/platform-dev/abort`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "doc-auditor" },
      body: JSON.stringify({ reason: "越权" }),
    });
    assert.equal(t3Deny.status, 403);

    const t2DenyCeo = await client.fetch(`${baseUrl}/api/roles/ceo/abort`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
      body: JSON.stringify({ reason: "越权" }),
    });
    assert.equal(t2DenyCeo.status, 403);

    const t2DenyPeer = await client.fetch(`${baseUrl}/api/roles/research-lead/abort`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
      body: JSON.stringify({ reason: "越权" }),
    });
    assert.equal(t2DenyPeer.status, 403);

    const t2DenyOtherT3 = await client.fetch(`${baseUrl}/api/roles/platform-dev/abort`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
      body: JSON.stringify({ reason: "越权" }),
    });
    assert.equal(t2DenyOtherT3.status, 403);

    // T2 aborts direct T3 running task via `co abort` CLI (200)
    const t0 = Date.now();
    await app.orchestrator.delegateTask({
      fromRole: "ops-lead",
      toRole: "doc-auditor",
      title: "在途可中止任务",
      description: "长跑 __SIMULATE_SLOW_MS:2500__",
      async: true,
    });
    await waitFor(
      () => app.orchestrator.getEmployeeState("doc-auditor")?.status === "working",
      { label: "doc-auditor running" }
    );

    const abortCli = await execFileAsync(
      "node",
      [cliPath, "abort", "doc-auditor", "--reason", "跑偏止损"],
      { env: { ...process.env, AGENT_COMPANY_AUTH_TOKEN: client.token, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ops-lead" } }
    );
    assert.match(abortCli.stdout, /已中止 doc-auditor 当前运行任务/);

    await waitFor(() => app.orchestrator.getActiveWork().count === 0, { label: "aborted worker drained" });
    assert.ok(Date.now() - t0 < 1500, "Aborted worker should exit promptly");

    // CEO aborts any subordinate (200)
    const ceoAbortCli = await execFileAsync(
      "node",
      [cliPath, "abort", "ops-lead", "--reason", "CEO 检查"],
      { env: { ...process.env, AGENT_COMPANY_AUTH_TOKEN: client.token, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ceo" } }
    );
    assert.match(ceoAbortCli.stdout, /ops-lead/);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T6-4. co inbox list|read|ack CLI & includeUrgent permission boundary", async () => {
  const { base, app } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const cliPath = path.join(app.paths.codeDir, "bin", "co.mjs");

  try {
    const routineItem = app.db.addCeoInboxItem({
      fromRole: "doc-auditor",
      priority: "routine",
      title: "常规巡检项",
      summary: "常规详情内容",
    });
    const longUrgentSummary = "URGENT-FULL-" + "z".repeat(260);
    const urgentItem = app.db.addCeoInboxItem({
      fromRole: "ops-lead",
      priority: "urgent",
      title: "紧急待核销告警",
      summary: longUrgentSummary,
    });

    // Non-CEO/owner cannot pass includeUrgent:true -> 403
    const denyRes = await fetch(`${baseUrl}/api/ceo-inbox/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Caller-Role": "ops-lead" },
      body: JSON.stringify({ ids: [urgentItem.id], includeUrgent: true }),
    });
    assert.equal(denyRes.status, 403);

    // `co inbox ack routine` archives routine only and preserves urgent
    const ackRoutine = await execFileAsync("node", [cliPath, "inbox", "ack", "routine"], {
      env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ceo" },
    });
    assert.match(ackRoutine.stdout, /已归档常规未读收件箱 1 条，剩余未读 1 条/);
    assert.equal(app.db.getCeoInboxItem(routineItem.id)?.status, "archived");
    assert.equal(app.db.getCeoInboxItem(urgentItem.id)?.status, "unread");

    // `co inbox list` lists remaining unread urgent item
    const listOut = await execFileAsync("node", [cliPath, "inbox", "list"], {
      env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ceo" },
    });
    assert.match(listOut.stdout, new RegExp(`#${urgentItem.id} \\[urgent/unread\\]`));

    // `co inbox read <id>` prints full untruncated summary
    const readOut = await execFileAsync("node", [cliPath, "inbox", "read", String(urgentItem.id)], {
      env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ceo" },
    });
    assert.ok(readOut.stdout.includes(longUrgentSummary));

    // `co inbox ack <id>` by CEO archives even urgent items
    const ackUrgent = await execFileAsync("node", [cliPath, "inbox", "ack", String(urgentItem.id)], {
      env: { ...process.env, AGENT_COMPANY_URL: baseUrl, AGENT_COMPANY_CALLER_ROLE: "ceo" },
    });
    assert.match(ackUrgent.stdout, /已核销收件箱 1 条，剩余未读 0 条/);
    assert.equal(app.db.getCeoInboxItem(urgentItem.id)?.status, "archived");
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T6-5. buildRoleSystemPrompt injects mandatory Review gate and controls for CEO & T2 only", () => {
  const { base, app } = makeTempCompany();
  try {
    const commonArgs = {
      companyConfig: app.configStore.loadConfig(),
      projects: [],
      objectives: [],
      pendingDecisions: [],
      memoryIndexText: "",
      directReports: [],
      paths: app.paths,
      cwd: base,
    };
    const ceoPrompt = buildRoleSystemPrompt({ ...commonArgs, role: app.registry.get("ceo") });
    const t2 = app.registry.get("ops-lead");
    const t2Prompt = buildRoleSystemPrompt({ ...commonArgs, role: t2, directReports: [{ id: "ops-eng", tier: 3 }] });
    const t3Prompt = buildRoleSystemPrompt({ ...commonArgs, role: app.registry.get("doc-auditor") });

    for (const p of [ceoPrompt, t2Prompt]) {
      assert.match(p, /强制 Review 门槛/);
      assert.match(p, /严禁只看摘要直接放行/);
      assert.match(p, /first_hit/);
      assert.match(p, /each_done/);
      assert.match(p, /co abort/);
      assert.match(p, /co inbox/);
    }
    assert.doesNotMatch(t3Prompt, /管理者强制 Review 与调度止损规范/);
    assert.doesNotMatch(t3Prompt, /严禁只看摘要直接放行/);
    assert.doesNotMatch(buildRoleSystemPrompt({ ...commonArgs, role: t2 }), /管理者强制 Review|co delegate|co session new/);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T6-6. subcommand --help/-h intercepts cleanly", async () => {
  // 1. parseFlags treats --help/-h as boolean flags and never puts them in pos
  const f1 = parseFlags(["update", "--help"]);
  assert.equal(f1.flags.help, true);
  assert.deepEqual(f1.pos, ["update"]);

  const f2 = parseFlags(["create", "-h"]);
  assert.equal(f2.flags.help, true);
  assert.deepEqual(f2.pos, ["create"]);

  const { base, app } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const cliPath = path.join(app.paths.codeDir, "bin", "co.mjs");

  try {
    // 2. Subcommand --help/-h exits 0 with Usage without making any HTTP request (unreachable port 1)
    for (const args of [
      ["schedule", "-h"],
    ]) {
      const res = await execFileAsync("node", [cliPath, ...args], {
        env: { ...process.env, AGENT_COMPANY_URL: "http://127.0.0.1:1" },
      });
      assert.match(res.stdout, /Usage:/);
    }

  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
