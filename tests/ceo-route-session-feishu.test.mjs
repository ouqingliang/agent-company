import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";

import { CompanyConfigStore, resolveCompanyPaths } from "../src/config/company-config.mjs";
import { CompanyDatabase, defaultRoleSessionId } from "../src/storage/database.mjs";
import { CompanyStateStore } from "../src/storage/company-state.mjs";
import { RoleRegistry } from "../src/org/role-registry.mjs";
import { CompanyOrchestrator } from "../src/core/orchestrator.mjs";
import { AutonomyScheduler } from "../src/autonomy/scheduler.mjs";
import { createRequestHandler } from "../src/api/router.mjs";
import {
  bindFeishuReplyTarget,
  deliverFeishuReplyIfBound,
  getFeishuReplyTarget,
  resolveNativeLarkCliBin,
  sanitizeForFeishuReply,
  validateFeishuRouteMeta,
} from "../src/core/feishu-reply.mjs";

const execFileAsync = promisify(execFile);
const CHAT = ["oc", "syntheticchat0001"].join("_");
const USER = ["ou", "syntheticowner01"].join("_");
const MSG = ["om", "syntheticmsg0001"].join("_");
const ALT_CHAT = ["oc", "abc123"].join("_");
const ALT_USER = ["ou", "xyz789"].join("_");
const ALT_MSG = ["om", "123abc"].join("_");
const SHORT_USER = ["ou", "abc"].join("_");

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "co-route-feishu-"));
  const codeDir = path.resolve(import.meta.dirname, "..");
  const companyDir = path.join(root, "company");
  fs.mkdirSync(path.join(companyDir, "roles"), { recursive: true });
  fs.mkdirSync(path.join(companyDir, "runtime"), { recursive: true });
  fs.writeFileSync(path.join(companyDir, "company.json"), JSON.stringify({ name: "TestCo" }));
  fs.writeFileSync(path.join(companyDir, ".env"), "AGENT_COMPANY_AUTH_TOKEN=test-master-token\n");
  fs.writeFileSync(path.join(companyDir, "local.env"), "AGENT_COMPANY_AUTH_TOKEN=test-master-token\n");
  const prevAuth = process.env.AGENT_COMPANY_AUTH_TOKEN;
  process.env.AGENT_COMPANY_AUTH_TOKEN = "test-master-token";
  const paths = resolveCompanyPaths({ codeDir, companyDir });
  const configStore = new CompanyConfigStore(paths);
  const db = new CompanyDatabase(path.join(companyDir, "runtime", "company.db"));
  const stateStore = new CompanyStateStore(companyDir);
  const registry = new RoleRegistry(paths.rolesDir, paths.companyDir);
  registry.saveRole({ id: "ceo", name: "CEO", title: "Chief Executive", tier: 1, runtime: "codex", enabled: true });
  registry.saveRole({ id: "platform-lead", name: "Platform Lead", title: "Lead", tier: 2, reportsTo: "ceo", runtime: "codex", enabled: true });
  registry.saveRole({ id: "ops-lead", name: "Ops Lead", title: "Ops", tier: 2, reportsTo: "ceo", runtime: "codex", enabled: true });

  const sent = [];
  const runCalls = [];
  const orchestrator = new CompanyOrchestrator({
    paths,
    configStore,
    db,
    stateStore,
    registry,
    broadcast: () => {},
  });
  orchestrator.workerTokens = new Map([
    ["ceo-worker-tok", "ceo"],
    ["lead-worker-tok", "platform-lead"],
  ]);
  orchestrator.feishuReplySender = async (payload) => {
    sent.push(payload);
    return { ok: true, messageId: `msg_sent_${sent.length}` };
  };
  const scheduler = new AutonomyScheduler({
    orchestrator,
    db,
    stateStore,
    registry,
    companyConfig: configStore.loadConfig(),
  });
  const handler = createRequestHandler({
    paths,
    db,
    stateStore,
    registry,
    configStore,
    memoryStore: null,
    orchestrator,
    scheduler,
    roleMetrics: { getSummary: () => ({}) },
    sseClients: new Map(),
    bootCommit: "testcommit12",
  });
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        root,
        paths,
        db,
        registry,
        orchestrator,
        server,
        sent,
        runCalls,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((done) => {
            orchestrator.dispose?.();
            server.close(() => {
              if (prevAuth === undefined) delete process.env.AGENT_COMPANY_AUTH_TOKEN;
              else process.env.AGENT_COMPANY_AUTH_TOKEN = prevAuth;
              db.close();
              fs.rmSync(root, { recursive: true, force: true });
              done();
            });
          }),
      });
    });
  });
}

async function reqJson(baseUrl, method, p, { token = "test-master-token", caller = null, body = null } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (caller) headers["x-caller-role"] = caller;
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test("POST /api/ceo/chat stays owner-only and blocks non-owner header/body/worker tokens", async () => {
  const env = await makeTempEnv();
  try {
    env.orchestrator.executeRoleRun = async () => ({ runId: "run-1", text: "owner ok", sessionId: "s1" });

    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/chat", { token: "ceo-worker-tok", body: { message: "hi" } })).status, 403);
    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/chat", { token: "lead-worker-tok", body: { message: "hi" } })).status, 403);
    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/chat", { caller: "platform-lead", body: { message: "hi" } })).status, 403);
    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/chat", { caller: "ceo", body: { message: "hi" } })).status, 403);
    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/chat", { body: { callerRole: "ceo", message: "hi" } })).status, 403);

    const ownerRes = await reqJson(env.baseUrl, "POST", "/api/ceo/chat", { body: { message: "老板直连测试", wait: true } });
    assert.equal(ownerRes.status, 200);
    assert.equal(ownerRes.data.reply.content, "owner ok");
    assert.equal(env.sent.length, 0);
  } finally {
    await env.close();
  }
});

test("POST /api/ceo/route-session auth guards and validation", async () => {
  const env = await makeTempEnv();
  try {
    const topic = env.orchestrator.createRoleTopicSession("ceo", { title: "ACC 一期中转站", createdBy: "owner" });
    const archived = env.orchestrator.createRoleTopicSession("ceo", { title: "已归档话题", createdBy: "owner" });
    env.orchestrator.updateRoleTopicSession("ceo", archived.id, { status: "archived" });
    const leadSess = env.orchestrator.createRoleTopicSession("platform-lead", { title: "非 CEO 会话", createdBy: "owner" });

    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/route-session", { body: { sessionId: topic.id, message: "x" } })).status, 403);
    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/route-session", { caller: "owner", body: { sessionId: topic.id, message: "x" } })).status, 403);
    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/route-session", { token: "lead-worker-tok", body: { sessionId: topic.id, message: "x" } })).status, 403);
    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/route-session", { caller: "platform-lead", body: { sessionId: topic.id, message: "x" } })).status, 403);

    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/route-session", { caller: "ceo", body: { sessionId: archived.id, message: "x" } })).status, 403);
    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/route-session", { caller: "ceo", body: { sessionId: leadSess.id, message: "x" } })).status, 404);
    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/route-session", { caller: "ceo", body: { sessionId: topic.id, message: "x", source: "feishu_cli" } })).status, 400);
    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/route-session", { caller: "ceo", body: { sessionId: topic.id, message: "x", source: "feishu_cli", replyChannel: "   " } })).status, 400);
    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/route-session", { caller: "ceo", body: { sessionId: topic.id, message: "x", source: "feishu_cli", replyUserId: [USER] } })).status, 400);
    assert.equal((await reqJson(env.baseUrl, "POST", "/api/ceo/route-session", { caller: "ceo", body: { sessionId: topic.id, message: "x", source: "feishu_cli", replyChatId: "bad" } })).status, 400);

    const blankCh = validateFeishuRouteMeta({ source: "feishu_cli", replyChannel: "   " });
    assert.equal(blankCh.ok, false);
    const arrUser = validateFeishuRouteMeta({ source: "feishu_cli", replyUserId: [SHORT_USER] });
    assert.equal(arrUser.ok, false);

    const check = validateFeishuRouteMeta({ source: "feishu_cli", replyChatId: ALT_CHAT, replyUserId: ALT_USER, sourceMessageId: ALT_MSG });
    assert.equal(check.ok, true);
    assert.equal(check.binding.replyChannel, "feishu_cli");
  } finally {
    await env.close();
  }
});

test("route-session executes as owner_chat in target CEO topic and auto-replies to Feishu with topic prefix + redaction", async () => {
  const env = await makeTempEnv();
  try {
    const topic = env.orchestrator.createRoleTopicSession("ceo", { title: "DeepSeek V4.1 Flash", createdBy: "owner" });
    env.orchestrator.executeRoleRun = async (opts) => {
      env.runCalls.push(opts);
      return {
        runId: "run-route-1",
        sessionId: "rt-s1",
        text: "<think>内部推理不应外露</think>\n已完成清理，详情见 /home/alice/secret/log.txt 与 task-abc123-xyz，T2 已同步。",
      };
    };

    const res = await reqJson(env.baseUrl, "POST", "/api/ceo/route-session", {
      token: "ceo-worker-tok",
      body: {
        sessionId: topic.id,
        message: "1，旧日志清理一下",
        source: "feishu_cli",
        replyChatId: CHAT,
        replyUserId: USER,
        sourceMessageId: MSG,
        wait: true,
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.sessionId, topic.id);
    assert.equal(res.data.topicTitle, "DeepSeek V4.1 Flash");
    assert.equal(res.data.task.created_by, "owner");
    assert.equal(res.data.task.parent_id, null);
    assert.equal(res.data.task.target_session_id, topic.id);
    assert.equal(env.runCalls[0].triggerType, "owner_chat");
    assert.equal(env.runCalls[0].sessionId, topic.id);

    assert.equal(env.sent.length, 1);
    const out = env.sent[0];
    assert.equal(out.chatId, CHAT);
    assert.ok(out.text.startsWith("[DeepSeek V4.1 Flash]\n"), out.text);
    assert.ok(!out.text.includes("内部推理"), "must strip think block");
    assert.ok(!out.text.includes("/home/alice/"), "must redact local abs path");
    assert.ok(!out.text.includes("task-abc123-xyz"), "must redact internal task id");
    assert.ok(!out.text.includes("T2"), "must redact internal tier code");

    // Subsequent unrelated direct web-chat turn on same topic must NOT send to Feishu
    env.orchestrator.executeRoleRun = async () => ({ runId: "run-web-2", sessionId: "rt-s1", text: "网页直连回复" });
    const webRes = await reqJson(env.baseUrl, "POST", "/api/ceo/chat", {
      body: { sessionId: topic.id, message: "网页追问", wait: true },
    });
    assert.equal(webRes.status, 200);
    assert.equal(env.sent.length, 1, "unrelated owner web chat must not leak to feishu");
  } finally {
    await env.close();
  }
});

test("async subtask aggregation waits until all subtasks settle before sending final Feishu reply once", async () => {
  const env = await makeTempEnv();
  try {
    const topic = env.orchestrator.createRoleTopicSession("ceo", { title: "Moore 开会", createdBy: "owner" });
    let child1Id = null;
    let child2Id = null;
    env.orchestrator.executeRoleRun = async (opts) => {
      if (opts.triggerType === "owner_chat") {
        const c1 = env.db.createTask({
          id: "task-child-1",
          parentId: opts.taskId,
          title: "子任务1",
          description: "subtask 1",
          createdBy: "ceo",
          assignedTo: "platform-lead",
          expectsCallback: true,
        });
        const c2 = env.db.createTask({
          id: "task-child-2",
          parentId: opts.taskId,
          title: "子任务2",
          description: "subtask 2",
          createdBy: "ceo",
          assignedTo: "ops-lead",
          expectsCallback: true,
        });
        child1Id = c1.id;
        child2Id = c2.id;
        return { runId: "run-root", text: "已派单等待下属汇报" };
      }
      if (opts.triggerType === "async_delegate_callback") {
        env.db.updateTask(opts.taskId, { status: "done", resultSummary: "cb done" });
        return {
          runId: `run-cb-${opts.taskId}`,
          text: opts.prompt.includes("task-child-2") ? "双部门复核已全部完成，最终结论如下。" : "收到第一份结果，继续等另一份。",
        };
      }
      return { runId: "run-other", text: "ok" };
    };

    const routeRes = await reqJson(env.baseUrl, "POST", "/api/ceo/route-session", {
      caller: "ceo",
      body: {
        sessionId: topic.id,
        message: "3，多部门 review",
        source: "feishu_cli",
        replyChatId: CHAT,
        wait: true,
      },
    });
    assert.equal(routeRes.status, 200);
    assert.equal(env.sent.length, 0, "direct turn with pending subtasks must NOT send intermediate msg");

    const { wakeDelegationCaller } = await import("../src/core/delegation.mjs");
    env.db.updateTask(child1Id, { status: "done", resultSummary: "结论1" });
    await wakeDelegationCaller(env.orchestrator, {
      task: env.db.getTask(child1Id),
      callerRoleId: "ceo",
      toRole: "platform-lead",
      status: "done",
      summary: "结论1",
    });
    assert.equal(env.sent.length, 0, "first callback with sibling still running must wait");

    env.db.updateTask(child2Id, { status: "done", resultSummary: "结论2" });
    await wakeDelegationCaller(env.orchestrator, {
      task: env.db.getTask(child2Id),
      callerRoleId: "ceo",
      toRole: "ops-lead",
      status: "done",
      summary: "结论2",
    });
    assert.equal(env.sent.length, 1, "final callback after all subtasks settled must send once");
    assert.ok(env.sent[0].text.startsWith("[Moore 开会]\n双部门复核已全部完成"));
  } finally {
    await env.close();
  }
});

test("co report dedupes final Feishu reply and skips progress messages; failure rolls back dedupe key", async () => {
  const env = await makeTempEnv();
  try {
    const topic = env.orchestrator.createRoleTopicSession("ceo", { title: "ACC 一期中转站", createdBy: "owner" });
    const rootTask = env.db.createTask({
      id: "task-root-dedupe",
      title: "acc",
      description: "acc dedupe test",
      createdBy: "owner",
      assignedTo: "ceo",
      targetSessionId: topic.id,
    });
    bindFeishuReplyTarget(env.db, {
      sessionId: topic.id,
      taskId: rootTask.id,
      replyChannel: "feishu_cli",
      replyChatId: CHAT,
      topicTitle: "ACC 一期中转站",
    });

    // Progress report must be skipped
    env.orchestrator.publishCeoReport({ content: "处理中", taskId: rootTask.id, sessionId: topic.id, progress: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.sent.length, 0);

    // First final send fails -> marker rolled back
    env.orchestrator.feishuReplySender = async () => {
      throw new Error("transient network error");
    };
    const failRes = await deliverFeishuReplyIfBound(env.orchestrator, {
      taskId: rootTask.id,
      sessionId: topic.id,
      messageId: 101,
      content: "最终报告正文",
    });
    assert.equal(failRes.sent, false);

    // Retry succeeds and sends once
    env.orchestrator.feishuReplySender = async (p) => {
      env.sent.push(p);
      return { ok: true, messageId: "msg_retry_ok" };
    };
    const okRes = await deliverFeishuReplyIfBound(env.orchestrator, {
      taskId: rootTask.id,
      sessionId: topic.id,
      messageId: 101,
      content: "最终报告正文",
    });
    assert.equal(okRes.sent, true);
    const dupRes = await deliverFeishuReplyIfBound(env.orchestrator, {
      taskId: rootTask.id,
      sessionId: topic.id,
      messageId: 101,
      content: "最终报告正文",
    });
    assert.equal(dupRes.skipped, true);
    assert.equal(dupRes.reason, "already_sent");
    assert.equal(env.sent.length, 1);
  } finally {
    await env.close();
  }
});

test("co route-ceo CLI command forwards flags and returns cleanly", async () => {
  const env = await makeTempEnv();
  try {
    const topic = env.orchestrator.createRoleTopicSession("ceo", { title: "CLI 路由测试", createdBy: "owner" });
    env.orchestrator.executeRoleRun = async () => ({ runId: "run-cli", text: "CLI 已完成" });
    const coBin = path.resolve(import.meta.dirname, "..", "bin", "co.mjs");
    const { stdout } = await execFileAsync(process.execPath, [
      coBin,
      "route-ceo",
      topic.id,
      "你好，帮我查一下",
      "--source",
      "feishu_cli",
      "--reply-chat",
      CHAT,
      "--reply-user",
      USER,
      "--source-msg-id",
      MSG,
      "--wait",
    ], {
      env: {
        ...process.env,
        AGENT_COMPANY_URL: env.baseUrl,
        AGENT_COMPANY_AUTH_TOKEN: "test-master-token",
        AGENT_COMPANY_CALLER_ROLE: "ceo",
      },
    });
    assert.match(stdout, /已路由老板消息至 CEO 会话/);
    assert.equal(env.sent.length, 1);
    assert.ok(env.sent[0].text.startsWith("[CLI 路由测试]\nCLI 已完成"));

    const sanitizedSilent = sanitizeForFeishuReply("[SILENT] skip", { topicTitle: "X" });
    assert.equal(sanitizedSilent.skip, true);
    const sanitizedArrow = sanitizeForFeishuReply("旧参数 a/b -> c/d", { topicTitle: "X" });
    assert.equal(sanitizedArrow.docLintOk, true);
    assert.ok(sanitizedArrow.text.includes("a/b 改为 c/d"));
    assert.equal(getFeishuReplyTarget(env.db, { taskId: "nonexistent", sessionId: defaultRoleSessionId("ceo") }), null);
    assert.ok(typeof resolveNativeLarkCliBin("lark-cli") === "string");
  } finally {
    await env.close();
  }
});
