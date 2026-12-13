import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { createCompanyApp } from "../src/server.mjs";
import { CEO_MSG_MAX_LEN } from "../src/api/http-helpers.mjs";

delete process.env.AGENT_COMPANY_AUTH_TOKEN;
delete process.env.AGENT_COMPANY_DEPTH;
delete process.env.AGENT_COMPANY_TASK_ID;
delete process.env.AGENT_COMPANY_OBJECTIVE_ID;
delete process.env.AGENT_COMPANY_CALLER_ROLE;

function makeTempCompany(opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t4-test-"));
  const companyDir = path.join(base, "agent-hq");
  fs.mkdirSync(companyDir, { recursive: true });
  fs.writeFileSync(
    path.join(companyDir, "company.json"),
    JSON.stringify({
      name: "T4 Lite API HQ",
      defaultCwd: base,
      port: 0,
      dailyBriefingTime: "09:00",
      runtimeDefaults: {},
    }),
    "utf8"
  );
  const app = createCompanyApp({ companyDir, startBackground: false, ...opts });
  app.registry.saveRole({
    id: "ceo",
    name: "CEO",
    title: "Chief Executive Officer",
    tier: 1,
    reportsTo: "owner",
    runtime: "mock",
    model: "mock-1",
    charter: "Long charter ".repeat(40),
    sop: "Long SOP ".repeat(40),
  });
  app.registry.saveRole({
    id: "ops-lead",
    name: "Ops Lead",
    title: "Operations Lead",
    tier: 2,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
    triggers: [{ id: "t-check", name: "Hourly check", type: "interval", minutes: 60, enabled: true }],
    charter: "Lead charter ".repeat(40),
  });
  return { base, companyDir, app };
}

function httpRaw(targetUrl, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const bodyBuffer = Buffer.concat(chunks);
          const isGzip = String(res.headers["content-encoding"] || "").toLowerCase() === "gzip";
          const decodedBuf = isGzip ? zlib.gunzipSync(bodyBuffer) : bodyBuffer;
          const text = decodedBuf.toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({
            status: res.statusCode,
            headers: res.headers,
            rawBytes: bodyBuffer.length,
            decodedBytes: decodedBuf.length,
            bodyBuffer,
            text,
            json,
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function copyDirIfExists(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyDirIfExists(s, d);
    else fs.copyFileSync(s, d);
  }
}

test("T4-1. GET /api/health auth & <200B + gzip JSON and static asset compression", async () => {
  const { app, base } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const prevToken = process.env.AGENT_COMPANY_AUTH_TOKEN;

  try {
    process.env.AGENT_COMPANY_AUTH_TOKEN = "secret-t4-token";

    // Unauthenticated /api/health must return 401 so auth_required continues working
    const unauth = await httpRaw(`${baseUrl}/api/health`, {
      headers: { "Accept-Encoding": "gzip" },
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json?.authRequired, true);

    // Authenticated /api/health returns compact payload < 200B without gzip (< 256B threshold)
    const health = await httpRaw(`${baseUrl}/api/health`, {
      headers: {
        Authorization: "Bearer secret-t4-token",
        "Accept-Encoding": "gzip",
      },
    });
    assert.equal(health.status, 200);
    assert.equal(health.json?.ok, true);
    assert.equal(health.json?.version, "5.0.0");
    assert.equal(typeof health.json?.underWatchdog, "boolean");
    assert.equal(typeof health.json?.draining, "boolean");
    assert.ok(Date.parse(health.json?.serverTime) > 0);
    assert.ok(health.rawBytes < 200, `Expected /api/health < 200B, got ${health.rawBytes}`);
    assert.equal(health.headers["content-encoding"], undefined);
    assert.match(String(health.headers.vary || ""), /Accept-Encoding/i);

    // JSON > 256B with Accept-Encoding: gzip compresses cleanly
    const rolesGz = await httpRaw(`${baseUrl}/api/roles?full=1`, {
      headers: {
        Authorization: "Bearer secret-t4-token",
        "Accept-Encoding": "gzip",
      },
    });
    assert.equal(rolesGz.status, 200);
    assert.equal(rolesGz.headers["content-encoding"], "gzip");
    assert.match(String(rolesGz.headers.vary || ""), /Accept-Encoding/i);
    assert.ok(rolesGz.rawBytes < rolesGz.decodedBytes);
    assert.equal(rolesGz.json?.roles?.length, 2);

    const rolesPlain = await httpRaw(`${baseUrl}/api/roles?full=1`, {
      headers: {
        Authorization: "Bearer secret-t4-token",
        "Accept-Encoding": "identity",
      },
    });
    assert.equal(rolesPlain.status, 200);
    assert.equal(rolesPlain.headers["content-encoding"], undefined);
    assert.equal(rolesPlain.rawBytes, rolesPlain.decodedBytes);

    // Text static asset compression
    const indexGz = await httpRaw(`${baseUrl}/`, {
      headers: { "Accept-Encoding": "gzip" },
    });
    assert.equal(indexGz.status, 200);
    assert.equal(indexGz.headers["content-encoding"], "gzip");
    assert.match(String(indexGz.headers.vary || ""), /Accept-Encoding/i);
    assert.ok(indexGz.rawBytes < indexGz.decodedBytes);
    assert.match(indexGz.text, /<!doctype html>|<html/i);
  } finally {
    if (prevToken === undefined) delete process.env.AGENT_COMPANY_AUTH_TOKEN;
    else process.env.AGENT_COMPANY_AUTH_TOKEN = prevToken;
    app.db.close();
    await new Promise((r) => app.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T4-2. Populated isolated DB (<120KB plain, <40KB gzip) & deterministic 20x2000 baseline (<80KB gzip)", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t4-populated-"));
  const tempCompanyDir = path.join(base, "company");
  fs.mkdirSync(path.join(tempCompanyDir, "runtime"), { recursive: true });
  fs.writeFileSync(
    path.join(tempCompanyDir, "company.json"),
    JSON.stringify({ name: "Populated Test Company", defaultCwd: base, knownDirs: [], port: 0, autonomyEnabled: true, dailyBriefingTime: "18:00" }),
    "utf8"
  );

  const app = createCompanyApp({ companyDir: tempCompanyDir, startBackground: false });
  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock", model: "mock-1", agentsMd: "Lead." });
  for (let i = 0; i < 12; i++) {
    app.registry.saveRole({ id: `lead-${i}`, name: `Lead ${i}`, tier: 2, reportsTo: "ceo", runtime: "mock", model: "mock-1", agentsMd: `Own area ${i}.` });
  }
  for (let i = 0; i < 12; i++) {
    app.stateStore.createDecision({ title: `Decision ${i}`, context: `Background for decision ${i}`, options: ["A", "B"] });
  }
  for (let i = 0; i < 30; i++) {
    app.db.addMessage({ channel: "ceo", sender: i % 2 ? "ceo" : "owner", recipient: i % 2 ? "owner" : "ceo", kind: "chat", content: `消息 ${i}：` + "内容摘要".repeat(80) });
  }
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    const litePlain = await httpRaw(`${baseUrl}/api/state?view=lite`, {
      headers: { "Accept-Encoding": "identity" },
    });
    assert.equal(litePlain.status, 200);
    assert.equal(litePlain.headers["content-encoding"], undefined);
    assert.ok(
      litePlain.rawBytes < 120 * 1024,
      `Expected /api/state?view=lite plaintext < 120 KB, got ${litePlain.rawBytes} bytes`
    );

    const liteGz = await httpRaw(`${baseUrl}/api/state?view=lite`, {
      headers: { "Accept-Encoding": "gzip" },
    });
    assert.equal(liteGz.status, 200);
    assert.equal(liteGz.headers["content-encoding"], "gzip");
    console.log(
      `[T4-2 prod-copy /api/state?view=lite] plain=${litePlain.rawBytes}B gzip=${liteGz.rawBytes}B pendingDecisions=${liteGz.json?.decisions?.length ?? 0}`
    );
    assert.ok(
      liteGz.rawBytes < 40 * 1024,
      `Expected real prod DB /api/state?view=lite gzip < 40 KB, got ${liteGz.rawBytes} bytes`
    );

    const lite = liteGz.json;
    assert.equal(lite.view, "lite");
    assert.deepEqual(Object.keys(lite.company).sort(), ["autonomyEnabled", "dailyBriefingTime", "name"]);

    for (const forbidden of [
      "barriers",
      "tasks",
      "ceoInbox",
      "triggerLogs",
      "runtimeCatalog",
      "projects",
      "objectives",
      "repos",
      "paths",
      "availablePrechecks",
    ]) {
      assert.equal(forbidden in lite, false, `Unexpected field ${forbidden} in /api/state?view=lite`);
    }

    assert.ok(lite.decisions.length <= 10);
    for (const dec of lite.decisions) {
      assert.equal(dec.status, "pending");
    }

    assert.ok(lite.ceoMessages.length <= 20);
    for (let i = 0; i < lite.ceoMessages.length; i += 1) {
      const m = lite.ceoMessages[i];
      assert.ok(m.content.length <= CEO_MSG_MAX_LEN, `Msg index ${i} length ${m.content.length} exceeds ${CEO_MSG_MAX_LEN}`);
      assert.equal(typeof m.truncated, "boolean");
      assert.equal(typeof m.fullLength, "number");
      if (i > 0) assert.ok(m.id > lite.ceoMessages[i - 1].id, "ceoMessages should be ascending");
    }

    for (const emp of lite.employees) {
      assert.equal("agentsMd" in emp, false);
      assert.equal("charter" in emp, false);
      assert.equal("sop" in emp, false);
      assert.equal("triggers" in emp, false);
      assert.equal("guardrails" in emp, false);
      assert.equal("circuitBreaker" in emp, false);
      assert.equal("activeSession" in emp, false);
      assert.equal(typeof emp.hasTriggers, "boolean");
      assert.ok(emp.state && typeof emp.state.status === "string");
    }

    // Default /api/state stays backward-compatible while shrinking much smaller than legacy unbounded responses
    const defaultPlain = await httpRaw(`${baseUrl}/api/state`, {
      headers: { "Accept-Encoding": "identity" },
    });
    assert.equal(defaultPlain.status, 200);
    const fullState = defaultPlain.json;
    for (const expectedKey of [
      "company",
      "paths",
      "repos",
      "employees",
      "stats",
      "availablePrechecks",
      "runtimeCatalog",
      "underWatchdog",
      "draining",
      "tasks",
      "barriers",
      "ceoInbox",
      "triggerLogs",
      "decisions",
      "ceoMessages",
    ]) {
      assert.equal(expectedKey in fullState, true, `Missing ${expectedKey} in default /api/state`);
    }
    assert.ok(fullState.tasks.length <= 25);
    assert.ok(fullState.barriers.length <= 20);
    assert.ok(fullState.ceoInbox.length <= 25);
    assert.ok(fullState.triggerLogs.length <= 25);
    assert.ok(fullState.decisions.length <= 20);
    assert.ok(fullState.ceoMessages.length <= 25);
    assert.ok(litePlain.rawBytes < defaultPlain.rawBytes);
  } finally {
    app.db.close();
    await new Promise((r) => app.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }

  // Deterministic full-load baseline: 20 high-entropy 2000-char Chinese messages, 0 pending decisions -> gzip < 6 KB
  const baseEnv = makeTempCompany();
  await new Promise((r) => baseEnv.app.server.listen(0, "127.0.0.1", r));
  const baselineUrl = `http://127.0.0.1:${baseEnv.app.server.address().port}`;
  try {
    const zhPool =
      "公司治理目标责任账本控制面调度执行异步派单并行屏障熔断恢复双仓分离记忆提炼巡检异常告警确认卡片推理引擎算力节点集群验收测试基线门禁延迟吞吐压缩传输序列化结构路由鉴权日志状态快照";
    let seed = 0x9e3779b9;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    for (let i = 0; i < 20; i += 1) {
      let buf = `消息${String(i + 1).padStart(2, "0")}：`;
      while (buf.length < 2000) {
        buf += zhPool[nextRand() % zhPool.length];
      }
      baseEnv.app.db.addMessage({
        channel: "ceo",
        sender: i % 2 === 0 ? "owner" : "ceo",
        recipient: i % 2 === 0 ? "ceo" : "owner",
        kind: "chat",
        content: buf.slice(0, 2000),
      });
    }

    const basePlain = await httpRaw(`${baselineUrl}/api/state?view=lite`, {
      headers: { "Accept-Encoding": "identity" },
    });
    const baseGz = await httpRaw(`${baselineUrl}/api/state?view=lite`, {
      headers: { "Accept-Encoding": "gzip" },
    });
    console.log(
      `[T4-2 deterministic-baseline /api/state?view=lite] plain=${basePlain.rawBytes}B gzip=${baseGz.rawBytes}B`
    );
    assert.equal(basePlain.status, 200);
    assert.equal(baseGz.status, 200);
    assert.equal(baseGz.headers["content-encoding"], "gzip");
    assert.ok(basePlain.rawBytes < 200 * 1024, `Baseline plain ${basePlain.rawBytes}B >= 200KB`);
    assert.ok(baseGz.rawBytes < 80 * 1024, `Baseline gzip ${baseGz.rawBytes}B >= 80KB`);
    assert.equal(baseGz.json.decisions.length, 0);
    assert.equal(baseGz.json.ceoMessages.length, 20);
    assert.equal(baseGz.json.ceoMessages[0].content.length, 2000);
    assert.equal(baseGz.json.ceoMessages[0].truncated, false);
    assert.equal(baseGz.json.ceoMessages[18].content.length, 2000);
    assert.equal(baseGz.json.ceoMessages[19].content.length, 2000);
    assert.equal(baseGz.json.ceoMessages[19].truncated, false);

    // Explicit regression: 1800-char report is never truncated; 22000-char extreme msg truncates at 20000 with full fallback
    baseEnv.app.db.addMessage({
      channel: "ceo",
      sender: "ceo",
      recipient: "owner",
      kind: "report",
      content: "R".repeat(1800),
    });
    const extremeMsg = baseEnv.app.db.addMessage({
      channel: "ceo",
      sender: "ceo",
      recipient: "owner",
      kind: "report",
      content: "E".repeat(22000),
    });

    const liteCheck = (await httpRaw(`${baselineUrl}/api/state?view=lite`)).json;
    const fullCheck = (await httpRaw(`${baselineUrl}/api/state`)).json;
    const lite1800 = liteCheck.ceoMessages.find((m) => m.fullLength === 1800);
    const full1800 = fullCheck.ceoMessages.find((m) => m.fullLength === 1800);
    assert.equal(lite1800?.content.length, 1800);
    assert.equal(lite1800?.truncated, false);
    assert.equal(full1800?.content.length, 1800);
    assert.equal(full1800?.truncated, false);

    const liteExtreme = liteCheck.ceoMessages.find((m) => m.id === extremeMsg.id);
    assert.equal(liteExtreme?.content.length, CEO_MSG_MAX_LEN);
    assert.equal(liteExtreme?.truncated, true);
    assert.equal(liteExtreme?.fullLength, 22000);

    const detailExtreme = (await httpRaw(`${baselineUrl}/api/ceo/messages/${extremeMsg.id}`)).json;
    assert.equal(detailExtreme.message.content.length, 22000);
  } finally {
    baseEnv.app.db.close();
    await new Promise((r) => baseEnv.app.server.close(r));
    fs.rmSync(baseEnv.base, { recursive: true, force: true });
  }
});

test("T4-3. Mode B paginated slim list endpoints, single-item detail endpoints, and /api/roles", async () => {
  const { app, base } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    // Seed 30 CEO messages of 1200 chars each
    const msgIds = [];
    for (let i = 1; i <= 30; i += 1) {
      const m = app.db.addMessage({
        channel: "ceo",
        sender: i % 2 === 0 ? "ceo" : "owner",
        recipient: i % 2 === 0 ? "owner" : "ceo",
        kind: "chat",
        content: `M${String(i).padStart(2, "0")}-` + "x".repeat(1196),
      });
      msgIds.push(m.id);
    }

    // Seed 25 barriers with 500-char summary & results
    for (let i = 1; i <= 25; i += 1) {
      const id = `t4-barrier-${String(i).padStart(2, "0")}`;
      app.db.createBarrier({
        id,
        callerRole: "ceo",
        title: `Barrier ${i}`,
        expectedCount: 1,
      });
      app.db.updateBarrier(id, {
        summary: `BAR-${i}-` + "b".repeat(500),
        results: [{ taskId: `t4-task-${String(i).padStart(2, "0")}`, summary: "huge ".repeat(100) }],
      });
    }

    // Seed 30 tasks with 500-char description & resultSummary
    for (let i = 1; i <= 30; i += 1) {
      const id = `t4-task-${String(i).padStart(2, "0")}`;
      app.db.createTask({
        id,
        barrierId: i <= 25 ? `t4-barrier-${String(i).padStart(2, "0")}` : null,
        title: `Task ${i}`,
        description: `DESC-${i}-` + "d".repeat(500),
        createdBy: "ceo",
        assignedTo: "ops-lead",
      });
      app.db.updateTask(id, {
        status: "done",
        resultSummary: `RES-${i}-` + "r".repeat(500),
      });
    }

    // Seed 30 CEO inbox items
    const inboxIds = [];
    for (let i = 1; i <= 30; i += 1) {
      const item = app.db.addCeoInboxItem({
        fromRole: "ops-lead",
        title: `Inbox ${i}`,
        summary: `INBOX-${i}-` + "i".repeat(500),
        priority: "routine",
        status: i <= 5 ? "unread" : "processed",
      });
      inboxIds.push(item.id);
    }

    // Seed 30 trigger logs
    for (let i = 1; i <= 30; i += 1) {
      app.db.addTriggerLog("ops-lead", "t-check", "triggered", `TRIG-${i}-` + "t".repeat(500), 1200);
    }

    // Seed decisions (pending + confirmed with 500-char context)
    const decPending = app.stateStore.createDecision({
      id: "dec-pending-1",
      title: "Pending Decision",
      context: "PENDING-CTX-" + "p".repeat(500),
    });
    app.stateStore.createDecision({
      id: "dec-confirmed-1",
      title: "Confirmed Decision",
      context: "CONFIRMED-CTX-" + "c".repeat(500),
    });
    const decConfirmed = app.stateStore.resolveDecision("dec-confirmed-1", {
      answer: "Approved",
      status: "confirmed",
    });

    // 1. /api/state?view=lite & /api/ceo/messages?lite=1 pass 1200-char messages cleanly without truncation
    const liteRes = (await httpRaw(`${baseUrl}/api/state?view=lite`)).json;
    assert.equal(liteRes.ceoMessages.length, 20);
    assert.equal(liteRes.ceoMessagesHasMore, true);
    assert.equal(liteRes.ceoMessages[0].content.length, 1200);
    assert.equal(liteRes.ceoMessages[0].truncated, false);
    assert.equal(liteRes.ceoMessages[0].fullLength, 1200);
    assert.equal(liteRes.ceoMessages[18].content.length, 1200);
    assert.equal(liteRes.ceoMessages[19].content.length, 1200);

    // 2. /api/ceo/messages pagination & /api/ceo/messages/:id
    const firstLiteId = liteRes.ceoMessages[0].id;
    const msgPageLite = (await httpRaw(`${baseUrl}/api/ceo/messages?beforeId=${firstLiteId}&limit=5&lite=1`)).json;
    assert.equal(msgPageLite.messages.length, 5);
    assert.equal(msgPageLite.hasMore, true);
    assert.ok(msgPageLite.messages[4].id < firstLiteId);
    assert.equal(msgPageLite.messages[0].content.length, 1200);
    assert.equal(msgPageLite.messages[0].truncated, false);

    const msgPageFull = (await httpRaw(`${baseUrl}/api/ceo/messages?beforeId=${firstLiteId}&limit=10`)).json;
    assert.equal(msgPageFull.messages.length, 10);
    assert.equal(msgPageFull.hasMore, false);
    assert.equal(msgPageFull.messages[0].content.length, 1200);

    const msgDetail = await httpRaw(`${baseUrl}/api/ceo/messages/${msgIds[0]}`);
    assert.equal(msgDetail.status, 200);
    assert.equal(msgDetail.json.message.content.length, 1200);
    assert.equal((await httpRaw(`${baseUrl}/api/ceo/messages/999999`)).status, 404);

    // 3. /api/tasks paginated & /api/tasks/:id full
    const taskPage1 = (await httpRaw(`${baseUrl}/api/tasks?limit=10&offset=0`)).json;
    assert.equal(taskPage1.tasks.length, 10);
    assert.equal(taskPage1.hasMore, true);
    assert.equal(taskPage1.limit, 10);
    assert.equal(taskPage1.offset, 0);
    assert.equal("description" in taskPage1.tasks[0], false);
    assert.ok(taskPage1.tasks[0].result_summary.length <= 160);
    assert.equal(taskPage1.tasks[0].hasDetail, true);

    const taskDetail = (await httpRaw(`${baseUrl}/api/tasks/t4-task-01`)).json;
    assert.ok(taskDetail.task.description.length > 500);
    assert.ok(taskDetail.task.result_summary.length > 500);

    // 4. /api/barriers paginated & /api/barriers/:id full
    const barrierPage = (await httpRaw(`${baseUrl}/api/barriers?limit=10&offset=0`)).json;
    assert.equal(barrierPage.barriers.length, 10);
    assert.equal(barrierPage.hasMore, true);
    assert.equal("results" in barrierPage.barriers[0], false);
    assert.equal("results_json" in barrierPage.barriers[0], false);
    assert.equal(barrierPage.barriers[0].counts.done, 1);
    assert.ok(barrierPage.barriers[0].summary.length <= 160);
    assert.equal(barrierPage.barriers[0].hasDetail, true);

    const barrierDetail = (await httpRaw(`${baseUrl}/api/barriers/t4-barrier-01`)).json;
    assert.ok(barrierDetail.barrier.summary.length > 500);
    assert.equal(barrierDetail.barrier.results.length, 1);

    // 5. /api/ceo-inbox paginated & /api/ceo-inbox/:id
    const inboxPage = (await httpRaw(`${baseUrl}/api/ceo-inbox?limit=10&offset=0`)).json;
    assert.equal(inboxPage.ceoInbox.length, 10);
    assert.equal(inboxPage.hasMore, true);
    assert.ok(inboxPage.ceoInbox[0].summary.length <= 160);
    assert.equal(inboxPage.ceoInbox[0].hasDetail, true);
    assert.equal(inboxPage.stats.ceoInboxUnread, 5);

    const inboxDetail = await httpRaw(`${baseUrl}/api/ceo-inbox/${inboxIds[0]}`);
    assert.equal(inboxDetail.status, 200);
    assert.ok(inboxDetail.json.item.summary.length > 500);
    assert.equal((await httpRaw(`${baseUrl}/api/ceo-inbox/999999`)).status, 404);

    // 6. /api/trigger-logs paginated
    const trigPage = (await httpRaw(`${baseUrl}/api/trigger-logs?limit=10&offset=0`)).json;
    assert.equal(trigPage.triggerLogs.length, 10);
    assert.equal(trigPage.hasMore, true);
    assert.ok(trigPage.triggerLogs[0].reason.length <= 160);

    // 7. /api/decisions paginated & /api/decisions/:id
    const decPage = (await httpRaw(`${baseUrl}/api/decisions?limit=10&offset=0`)).json;
    assert.equal(decPage.decisions.length, 2);
    assert.equal(decPage.hasMore, false);
    const pendingRow = decPage.decisions.find((d) => d.id === decPending.id);
    const confirmedRow = decPage.decisions.find((d) => d.id === decConfirmed.id);
    assert.ok(pendingRow.context.length > 500, "Pending decision should preserve full context");
    assert.ok(confirmedRow.context.length <= 160, "Resolved decision context should be <= 160 chars");
    assert.equal(confirmedRow.hasDetail, true);

    const decDetail = await httpRaw(`${baseUrl}/api/decisions/${decConfirmed.id}`);
    assert.equal(decDetail.status, 200);
    assert.ok(decDetail.json.decision.context.length > 500);
    assert.equal((await httpRaw(`${baseUrl}/api/decisions/non-existent`)).status, 404);

    // 9. /api/roles (lite vs full=1) & /api/roles/:id availablePrechecks
    const rolesLite = (await httpRaw(`${baseUrl}/api/roles`)).json;
    assert.equal(rolesLite.roles.length, 2);
    assert.equal("agentsMd" in rolesLite.roles[0], false);
    assert.equal("charter" in rolesLite.roles[0], false);
    assert.equal("sop" in rolesLite.roles[0], false);
    assert.equal("activeSession" in rolesLite.roles[0], false);
    const leadLite = rolesLite.roles.find((r) => r.id === "ops-lead");
    assert.equal(leadLite.hasTriggers, true);

    const rolesFull = (await httpRaw(`${baseUrl}/api/roles?full=1`)).json;
    assert.ok(rolesFull.roles.find((r) => r.id === "ceo").agentsMd.length > 100);

    const ceoDetail = (await httpRaw(`${baseUrl}/api/roles/ceo`)).json;
    assert.ok(ceoDetail.role.agentsMd.length > 100);
    assert.equal(ceoDetail.role.charter, ceoDetail.role.agentsMd);
    assert.ok(Array.isArray(ceoDetail.availablePrechecks));
  } finally {
    app.db.close();
    await new Promise((r) => app.server.close(r));
    fs.rmSync(base, { recursive: true, force: true });
  }
});
