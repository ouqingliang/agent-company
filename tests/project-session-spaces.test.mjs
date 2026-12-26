import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCompanyApp } from "../src/server.mjs";
import { defaultRoleSessionId } from "../src/storage/database.mjs";
import { buildRoleSystemPrompt, computeContextHash } from "../src/execution/prompt-builder.mjs";
import { readProjectManifest } from "../src/core/projects.mjs";
import { store } from "../ui/js/store.js";
import { chatAttachmentKey, chatRoomKey, liveTurnKey, renderCeoChat, renderCeoTopicBar, updateChatMessage } from "../ui/js/views/ceo-office.js";
import { renderSidebar } from "../ui/js/views/sidebar.js";

function createTestApp(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "proj-spaces-"));
  const companyDir = path.join(tmp, "hq");
  fs.mkdirSync(path.join(companyDir, "projects"), { recursive: true });
  fs.mkdirSync(path.join(companyDir, "memory"), { recursive: true });
  fs.writeFileSync(path.join(companyDir, "memory", "INDEX.md"), "# Index\n");
  fs.writeFileSync(
    path.join(companyDir, "company.json"),
    JSON.stringify({ name: "TestCo", defaultCwd: companyDir, maxActiveSessions: 8 })
  );
  const app = createCompanyApp({
    companyDir,
    dbPath: path.join(tmp, "company.db"),
    startBackground: false,
  });
  app.registry.saveRole({
    id: "ceo",
    name: "CEO",
    title: "总负责",
    tier: 1,
    reportsTo: "owner",
    runtime: "mock",
    model: "mock-1",
    agentsMd: "CEO duties",
  });
  app.registry.saveRole({
    id: "alpha-lead",
    name: "Alpha Lead",
    title: "Alpha 负责人",
    tier: 2,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
    maxConcurrency: 1,
    agentsMd: "Alpha lead duties",
  });
  app.registry.saveRole({
    id: "beta-eng",
    name: "Beta Eng",
    title: "Beta 工程师",
    tier: 3,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
    maxConcurrency: 1,
    agentsMd: "Beta eng duties",
  });
  app.registry.saveRole({
    id: "solo-dev",
    name: "Solo Dev",
    title: "单并发研发",
    tier: 3,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
    maxConcurrency: 1,
    agentsMd: "Solo dev duties",
  });
  t.after(async () => {
    app.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  return { app, tmp, companyDir };
}

async function startHttp(t, app) {
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, route, body, headers = {}) => {
    const res = await fetch(`${base}${route}`, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };
  return { base, req };
}

test("1. maxConcurrency=1 role gets isolated project sessions, reuses per project, zero projects/ mutex lock, and plain topics stay compatible", async (t) => {
  const { app, companyDir } = createTestApp(t);
  const { req } = await startHttp(t, app);

  const pAlpha = await req("POST", "/api/projects", {
    slug: "alpha-proj",
    name: "Alpha 空间",
    members: ["ceo", "alpha-lead"],
  });
  assert.equal(pAlpha.status, 200);
  const pBeta = await req("POST", "/api/projects", {
    slug: "beta-proj",
    name: "Beta 空间",
    members: ["ceo", "beta-eng"],
  });
  assert.equal(pBeta.status, 200);

  const ceoAlphaSess = pAlpha.data.session;
  const ceoBetaSess = pBeta.data.session;
  assert.equal(ceoAlphaSess.project_slug, "alpha-proj");
  assert.equal(ceoBetaSess.project_slug, "beta-proj");

  // Delegate from Alpha and Beta to maxConcurrency=1 solo-dev
  const alphaTarget1 = app.orchestrator.resolveTargetSessionForDelegation({
    fromRole: "ceo",
    toRole: "solo-dev",
    callerSessionId: ceoAlphaSess.id,
    title: "任务甲",
  });
  const alphaTarget2 = app.orchestrator.resolveTargetSessionForDelegation({
    fromRole: "ceo",
    toRole: "solo-dev",
    callerSessionId: ceoAlphaSess.id,
    title: "任务乙",
  });
  const betaTarget = app.orchestrator.resolveTargetSessionForDelegation({
    fromRole: "ceo",
    toRole: "solo-dev",
    callerSessionId: ceoBetaSess.id,
    title: "Beta 任务",
  });

  assert.equal(alphaTarget1, alphaTarget2, "Same project must reuse the same dedicated session");
  assert.notEqual(alphaTarget1, betaTarget, "Different projects must NOT share a session even when maxConcurrency=1");
  assert.notEqual(alphaTarget1, defaultRoleSessionId("solo-dev"));
  assert.notEqual(betaTarget, defaultRoleSessionId("solo-dev"));

  const sessA = app.db.getRoleSession(alphaTarget1);
  const sessB = app.db.getRoleSession(betaTarget);
  assert.equal(sessA.title, "Alpha 空间");
  assert.equal(sessA.project_slug, "alpha-proj");
  assert.equal(sessA.cwd, path.join(companyDir, "projects", "alpha-proj"));
  assert.equal(sessB.title, "Beta 空间");
  assert.equal(sessB.project_slug, "beta-proj");

  // Zero cwd: mutex lock for projects/<slug>/ collaborative knowledge directory
  const devRole = app.registry.get("solo-dev");
  const locks = app.orchestrator._computeRequiredLocks(devRole, { cwd: sessA.cwd, roleSession: sessA });
  assert.deepEqual(locks, [], "projects/<slug>/ must NOT acquire cross-role cwd: mutex lock");

  // Plain non-project topic keeps existing maxConcurrency=1 fallback to default session
  const plainTopic = app.orchestrator.createRoleTopicSession("ceo", { title: "无目录普通话题" });
  assert.equal(plainTopic.project_slug, "");
  const plainTarget = app.orchestrator.resolveTargetSessionForDelegation({
    fromRole: "ceo",
    toRole: "solo-dev",
    callerSessionId: plainTopic.id,
    title: "普通派单",
  });
  assert.equal(plainTarget, defaultRoleSessionId("solo-dev"));
});

test("2. Roster invite, intern scopeProject isolation, prompt-builder org filtering, archive & deleteRole session cleanup", async (t) => {
  const { app, companyDir } = createTestApp(t);
  const { req } = await startHttp(t, app);

  const created = await req("POST", "/api/projects", {
    slug: "acc-demo",
    name: "ACC 演示项目",
    members: ["ceo", "alpha-lead"],
    summary: "演示项目空间",
  });
  assert.equal(created.status, 200);
  const ceoAccSess = created.data.session;

  // Create an intern scoped to acc-demo
  const internRes = await req("POST", "/api/roles", {
    id: "acc-intern",
    name: "ACC 实习生",
    title: "临时调研",
    tier: 3,
    reportsTo: "ceo",
    scopeProject: "acc-demo",
    runtime: "mock",
    model: "mock-1",
    agentsMd: "Temp intern for acc-demo",
  });
  assert.equal(internRes.status, 200);
  assert.equal(internRes.data.role.scopeProject, "acc-demo");
  assert.equal(internRes.data.role.temporary, true);
  assert.ok(internRes.data.session?.project_slug === "acc-demo");

  // Create a leftover file in intern's workspace to verify archive lists it without deleting
  const internWs = path.join(companyDir, "workspaces", "acc-intern");
  fs.mkdirSync(internWs, { recursive: true });
  const leftoverPath = path.join(internWs, "draft-notes.md");
  fs.writeFileSync(leftoverPath, "keep me for review\n");

  // Create a project file in projects/acc-demo/
  const projDoc = path.join(companyDir, "projects", "acc-demo", "deliverable.md");
  fs.writeFileSync(projDoc, "# Deliverable\n");

  // GET /api/roles hides intern globally and from other projects, shows in acc-demo
  const globalRoles = await req("GET", "/api/roles");
  assert.equal(globalRoles.data.roles.some((r) => r.id === "acc-intern"), false);
  const otherProjRoles = await req("GET", "/api/roles?scopeProject=other-proj");
  assert.equal(otherProjRoles.data.roles.some((r) => r.id === "acc-intern"), false);
  const accRoles = await req("GET", "/api/roles?scopeProject=acc-demo");
  assert.equal(accRoles.data.roles.some((r) => r.id === "acc-intern"), true);

  // Invite permanent role solo-dev to acc-demo -> auto creates project session
  const invite = await req("POST", "/api/projects/acc-demo/members", { roleId: "solo-dev" });
  assert.equal(invite.status, 200);
  assert.ok(invite.data.project.members.includes("solo-dev"));
  assert.equal(invite.data.session.project_slug, "acc-demo");
  assert.equal(invite.data.session.role_id, "solo-dev");

  // Prompt builder orgView filters to project members + tempMembers ONLY, and injects projects/<slug>/ hint
  const ceoRole = app.registry.get("ceo");
  const projInputs = app.orchestrator._rolePromptInputs(ceoRole, {}, { session: ceoAccSess });
  assert.deepEqual(
    projInputs.directReports.map((r) => r.id).sort(),
    ["acc-intern", "alpha-lead", "solo-dev"]
  );
  assert.equal(projInputs.directReports.some((r) => r.id === "beta-eng"), false);
  const projPrompt = buildRoleSystemPrompt({ ...projInputs, cwd: path.join(companyDir, "projects", "acc-demo") });
  assert.match(projPrompt, /projects\/acc-demo\//);
  assert.doesNotMatch(projPrompt, /- beta-eng（/);

  // Default session orgView shows all permanent roles and hides acc-intern
  const defaultInputs = app.orchestrator._rolePromptInputs(ceoRole, {}, { session: app.db.getRoleSession(defaultRoleSessionId("ceo")) });
  assert.equal(defaultInputs.directReports.some((r) => r.id === "beta-eng"), true);
  assert.equal(defaultInputs.directReports.some((r) => r.id === "acc-intern"), false);
  assert.notEqual(
    computeContextHash("", "", { role: ceoRole, directReports: projInputs.directReports, project: projInputs.project }),
    computeContextHash("", "", { role: ceoRole, directReports: defaultInputs.directReports, project: defaultInputs.project })
  );

  // All-role sessionId read/write/clear & archived read-only enforcement
  const devSess = invite.data.session;
  const chatRes = await req("POST", "/api/roles/solo-dev/chat", {
    message: "项目内消息",
    sessionId: devSess.id,
    wait: true,
  });
  assert.equal(chatRes.status, 200);
  const projMsgs = await req("GET", `/api/roles/solo-dev/messages?sessionId=${encodeURIComponent(devSess.id)}`);
  assert.ok(projMsgs.data.messages.some((m) => m.content.includes("项目内消息")));
  const defMsgs = await req("GET", `/api/roles/solo-dev/messages?sessionId=${encodeURIComponent(defaultRoleSessionId("solo-dev"))}`);
  assert.equal(defMsgs.data.messages.some((m) => m.content.includes("项目内消息")), false);

  // Archive project with retireTempMembers=true
  const arch = await req("POST", "/api/projects/acc-demo/archive", { retireTempMembers: true });
  assert.equal(arch.status, 200);
  assert.equal(arch.data.project.status, "archived");
  assert.ok(arch.data.archivedSessionIds.includes(ceoAccSess.id));
  assert.ok(arch.data.archivedSessionIds.includes(devSess.id));
  assert.deepEqual(arch.data.retiredTempRoles, ["acc-intern"]);
  assert.ok(arch.data.leftoverFiles.includes("workspaces/acc-intern/draft-notes.md"));
  assert.equal(fs.existsSync(projDoc), true, "projects/<slug>/ files must remain intact");
  assert.equal(fs.existsSync(leftoverPath), true, "workspace leftover files must NOT be auto-deleted");
  assert.equal(readProjectManifest(companyDir, "acc-demo").status, "archived");

  // Archived project session is read-only (403 on chat & clear)
  const blockedChat = await req("POST", "/api/roles/solo-dev/chat", { message: "写入已归档", sessionId: devSess.id });
  assert.equal(blockedChat.status, 403);
  const blockedClear = await req("POST", "/api/roles/solo-dev/clear", { sessionId: devSess.id });
  assert.equal(blockedClear.status, 403);

  // deleteRole directly archives residual active sessions for non-temp role
  const extraSess = app.orchestrator.createRoleTopicSession("beta-eng", { title: "遗留活跃话题" });
  const delOut = await app.orchestrator.deleteRole("beta-eng", { requestedBy: "owner" });
  assert.ok(delOut.archivedSessionIds.includes(extraSess.id));
  assert.equal(app.db.getRoleSession(extraSess.id).status, "archived");
});

test("3. UI topic bar, sidebar project filtering, and per-role liveTurn/attachment keys", () => {
  const prevDoc = globalThis.document;
  try {
    const els = new Map();
    const makeEl = (id) => ({
      id,
      innerHTML: "",
      onclick: null,
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    els.set("ceoTopicBarBox", makeEl("ceoTopicBarBox"));
    els.set("roster", makeEl("roster"));
    globalThis.document = { getElementById: (id) => els.get(id) || null };

    Object.assign(store, {
      selectedRoleId: "solo-dev",
      ceoViewMode: "topic",
      projects: [{ slug: "alpha", name: "Alpha 空间", status: "active", lead: "ceo", members: ["ceo", "solo-dev"], tempMembers: ["tmp-1"] }],
      employees: [
        { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", state: { status: "idle" } },
        { id: "solo-dev", name: "Solo", tier: 3, reportsTo: "ceo", state: { status: "idle" } },
        { id: "other-eng", name: "Other", tier: 3, reportsTo: "ceo", state: { status: "idle" } },
        { id: "tmp-1", name: "Intern", tier: 3, reportsTo: "ceo", scopeProject: "alpha", temporary: true, state: { status: "idle" } },
      ],
      roleSessions: {
        "solo-dev": [
          { id: "sess-default-solo-dev", title: "默认会话", kind: "default", status: "active" },
          { id: "sess-proj-alpha", title: "Alpha 空间", kind: "topic", status: "active", projectSlug: "alpha" },
        ],
      },
      selectedSessionByRole: { "solo-dev": "sess-proj-alpha" },
    });

    const barHtml = renderCeoTopicBar({}, "solo-dev");
    assert.match(barHtml, /📁 Alpha 空间/);
    assert.match(barHtml, /id="btnProjectInviteMember"/);
    assert.match(barHtml, /id="btnProjectNewMember"/);
    assert.match(barHtml, /id="btnProjectArchive"/);

    renderSidebar({ onSelectRole: () => {} });
    const projRoster = els.get("roster").innerHTML;
    assert.match(projRoster, /data-role="solo-dev"/);
    assert.match(projRoster, /data-role="tmp-1"/);
    assert.match(projRoster, /实习/);
    assert.doesNotMatch(projRoster, /data-role="other-eng"/);

    // Keys isolate topic session while preserving legacy default key
    assert.equal(liveTurnKey("solo-dev", "sess-proj-alpha"), "solo-dev:sess-proj-alpha");
    assert.equal(liveTurnKey("solo-dev", "sess-default-solo-dev"), "solo-dev");
    assert.equal(chatAttachmentKey("solo-dev", "sess-proj-alpha"), "solo-dev:sess-proj-alpha");
    assert.equal(chatAttachmentKey("solo-dev", "sess-default-solo-dev"), "solo-dev");

    // Switching back to default session shows full permanent roster and hides intern
    store.selectedSessionByRole["solo-dev"] = "sess-default-solo-dev";
    renderSidebar({ onSelectRole: () => {} });
    const defaultRoster = els.get("roster").innerHTML;
    assert.match(defaultRoster, /data-role="other-eng"/);
    assert.doesNotMatch(defaultRoster, /data-role="tmp-1"/);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("4. P1-1: tier2 cross-department 403 guards on create/bind, invite, and archive", async (t) => {
  const { app } = createTestApp(t);
  const { req } = await startHttp(t, app);
  app.registry.saveRole({
    id: "beta-lead",
    name: "Beta Lead",
    title: "Beta 负责人",
    tier: 2,
    reportsTo: "ceo",
    runtime: "mock",
    model: "mock-1",
    agentsMd: "Beta lead duties",
  });
  app.registry.saveRole({
    id: "alpha-dev",
    name: "Alpha Dev",
    title: "Alpha 研发",
    tier: 3,
    reportsTo: "alpha-lead",
    runtime: "mock",
    model: "mock-1",
    agentsMd: "Alpha dev duties",
  });

  // Alpha lead creates own project -> 200
  const okCreate = await req("POST", "/api/projects", {
    slug: "alpha-owned",
    name: "Alpha 专属项目",
    callerRole: "alpha-lead",
  });
  assert.equal(okCreate.status, 200);
  const alphaSessId = okCreate.data.session.id;

  // Beta lead tries to hijack alpha-lead as owner/roleId/lead/sessionId -> 403
  assert.equal(
    (await req("POST", "/api/projects", { slug: "hijack-1", name: "H1", roleId: "alpha-lead", callerRole: "beta-lead" })).status,
    403
  );
  assert.equal(
    (await req("POST", "/api/projects", { slug: "hijack-2", name: "H2", lead: "alpha-lead", callerRole: "beta-lead" })).status,
    403
  );
  assert.equal(
    (await req("POST", "/api/projects", { slug: "hijack-3", name: "H3", sessionId: alphaSessId, callerRole: "beta-lead" })).status,
    403
  );
  assert.equal(fs.existsSync(path.join(app.paths.companyDir, "projects", "hijack-1")), false);
  assert.equal(fs.existsSync(path.join(app.paths.companyDir, "projects", "hijack-2")), false);
  assert.equal(fs.existsSync(path.join(app.paths.companyDir, "projects", "hijack-3")), false);

  // Beta lead tries to invite into or archive alpha-owned -> 403
  assert.equal(
    (await req("POST", "/api/projects/alpha-owned/members", { roleId: "beta-eng", callerRole: "beta-lead" })).status,
    403
  );
  assert.equal(
    (await req("POST", "/api/projects/alpha-owned/archive", { callerRole: "beta-lead" })).status,
    403
  );

  // Alpha lead (project lead) can invite own subordinate and archive own project
  assert.equal(
    (await req("POST", "/api/projects/alpha-owned/members", { roleId: "alpha-dev", callerRole: "alpha-lead" })).status,
    200
  );
  assert.equal(
    (await req("POST", "/api/projects/alpha-owned/archive", { callerRole: "alpha-lead" })).status,
    200
  );
});

test("5. P1-2 & P1-3: slug validation (400), cross-project cwd rebind, intern cross-project rejection, and ignoring spoofed isTemp", async (t) => {
  const { app, companyDir, tmp } = createTestApp(t);
  const { req } = await startHttp(t, app);

  // Invalid slugs rejected with 400 in orchestrator helpers
  for (const badSlug of ["../escape", "_template", "BAD SLUG", "a/b"]) {
    assert.throws(
      () => app.orchestrator.createRoleTopicSession("ceo", { title: "坏项目", projectSlug: badSlug }),
      (err) => err.status === 400
    );
    assert.throws(
      () => app.orchestrator.resolveTargetSessionForDelegation({ fromRole: "ceo", toRole: "solo-dev", projectSlug: badSlug }),
      (err) => err.status === 400
    );
    const badCreate = await req("POST", "/api/projects", { slug: badSlug, name: "Bad" });
    assert.equal(badCreate.status, 400);
  }

  // Create two projects
  const pA = await req("POST", "/api/projects", { slug: "proj-a", name: "项目 A" });
  const pB = await req("POST", "/api/projects", { slug: "proj-b", name: "项目 B" });
  assert.equal(pA.status, 200);
  assert.equal(pB.status, 200);

  // Rebinding a session whose cwd is under projects/proj-a/ to proj-b resets cwd to projects/proj-b
  const sessInA = app.orchestrator.createRoleTopicSession("solo-dev", {
    title: "迁移测试",
    projectSlug: "proj-a",
  });
  assert.equal(sessInA.cwd, path.join(companyDir, "projects", "proj-a"));
  const rebound = app.orchestrator.updateRoleTopicSession("solo-dev", sessInA.id, { projectSlug: "proj-b" });
  assert.equal(rebound.project_slug, "proj-b");
  assert.equal(rebound.cwd, path.join(companyDir, "projects", "proj-b"));

  // Rebinding a session with a non-projects/ historical cwd preserves that cwd
  const histCwd = path.join(tmp, "external-run-dir");
  fs.mkdirSync(histCwd, { recursive: true });
  const histSess = app.orchestrator.createRoleTopicSession("solo-dev", { title: "历史目录会话", cwd: histCwd });
  const boundHist = await req("POST", "/api/projects", { slug: "proj-b", name: "项目 B", sessionId: histSess.id });
  assert.equal(boundHist.status, 200);
  assert.equal(boundHist.data.session.cwd, histCwd);

  // Create intern scoped to proj-a
  const internA = await req("POST", "/api/roles", {
    id: "intern-a",
    name: "A 实习生",
    tier: 3,
    reportsTo: "ceo",
    scopeProject: "proj-a",
    runtime: "mock",
    model: "mock-1",
    agentsMd: "Intern A",
  });
  assert.equal(internA.status, 200);

  // Cannot include intern-a in proj-c creation (as member OR lead) OR invite into proj-b -> 400
  const badInit = await req("POST", "/api/projects", { slug: "proj-c", name: "项目 C", members: ["ceo", "intern-a"] });
  assert.equal(badInit.status, 400);
  assert.equal(fs.existsSync(path.join(companyDir, "projects", "proj-c")), false);
  const badLead = await req("POST", "/api/projects", { slug: "proj-c", name: "项目 C", lead: "intern-a" });
  assert.equal(badLead.status, 400);
  assert.equal(fs.existsSync(path.join(companyDir, "projects", "proj-c")), false);
  const badInvite = await req("POST", "/api/projects/proj-b/members", { roleId: "intern-a" });
  assert.equal(badInvite.status, 400);

  // Spoofed body.isTemp is ignored both ways
  const spoofPermAsTemp = await req("POST", "/api/projects/proj-a/members", { roleId: "solo-dev", isTemp: true });
  assert.equal(spoofPermAsTemp.status, 200);
  assert.equal(spoofPermAsTemp.data.project.members.includes("solo-dev"), true);
  assert.equal(spoofPermAsTemp.data.project.tempMembers.includes("solo-dev"), false);

  const spoofInternAsPerm = await req("POST", "/api/projects/proj-a/members", { roleId: "intern-a", isTemp: false });
  assert.equal(spoofInternAsPerm.status, 200);
  assert.equal(spoofInternAsPerm.data.project.tempMembers.includes("intern-a"), true);
  assert.equal(spoofInternAsPerm.data.project.members.includes("intern-a"), false);
});

test("6. P1-4: non-CEO chatRoomKey buckets messages/drafts per session and updateChatMessage ignores cross-session DOM writes", () => {
  const prevDoc = globalThis.document;
  const prevCss = globalThis.CSS;
  try {
    assert.equal(chatRoomKey("solo-dev", "sess-default-solo-dev"), "solo-dev");
    assert.equal(chatRoomKey("solo-dev", "sess-proj-a"), "solo-dev:sess-proj-a");
    assert.equal(chatRoomKey("solo-dev", "sess-proj-b"), "solo-dev:sess-proj-b");

    const inserted = [];
    const list = {
      dataset: { role: "solo-dev", session: "sess-proj-a" },
      scrollHeight: 100,
      scrollTop: 100,
      clientHeight: 100,
      querySelector: () => null,
      insertAdjacentHTML: (_pos, html) => inserted.push(html),
    };
    const els = new Map([["chatList", list]]);
    globalThis.CSS = { escape: String };
    globalThis.document = {
      getElementById: (id) => els.get(id) || null,
      activeElement: null,
    };
    Object.assign(store, {
      selectedRoleId: "solo-dev",
      activeTab: "chat",
      selectedSessionByRole: { "solo-dev": "sess-proj-a" },
      roleMessages: {
        "solo-dev:sess-proj-a": { messages: [], hasMore: false, draft: "草稿 A", loaded: true },
        "solo-dev:sess-proj-b": { messages: [{ id: 99, sender: "owner", content: "B 会话消息" }], hasMore: false, draft: "草稿 B", loaded: true },
      },
      employees: [{ id: "solo-dev", name: "Solo", state: { status: "idle" } }],
    });

    // Cross-session message must NOT be injected into active proj-a DOM
    updateChatMessage("solo-dev", { id: 100, session_id: "sess-proj-b", sender: "solo-dev", content: "不应串入 A" });
    assert.equal(inserted.length, 0);

    // Same-session message renders normally
    updateChatMessage("solo-dev", { id: 101, session_id: "sess-proj-a", sender: "solo-dev", content: "属于 A 的消息" });
    assert.equal(inserted.length, 1);
    assert.match(inserted[0], /属于 A 的消息/);

    // renderCeoChat mounts data-session and reads isolated room draft/messages
    const container = {
      innerHTML: "",
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    els.set("ceoInput", { value: "", oninput: null, onpaste: null, onkeydown: null });
    els.set("btnSendCeo", { onclick: null });
    els.set("btnClearChat", { onclick: null });
    renderCeoChat(container, { roleId: "solo-dev" });
    assert.match(container.innerHTML, /data-session="sess-proj-a"/);
    assert.doesNotMatch(container.innerHTML, /B 会话消息/);
    assert.equal(els.get("ceoInput").value, "草稿 A");
  } finally {
    globalThis.document = prevDoc;
    globalThis.CSS = prevCss;
  }
});

test("project.json stage/rules persist, preserve on omit, inject into prompts, bump contextHash, and stay backward-compatible", async () => {
  const { createOrBindProject, readProjectManifest, addProjectMember } = await import("../src/core/projects.mjs");
  const { buildRoleSystemPrompt, buildResumeRoleAnchor, computeContextHash } = await import("../src/execution/prompt-builder.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "proj-stage-rules-"));
  try {
    // Legacy project.json without stage/rules
    const legacyDir = path.join(tmpDir, "projects", "legacy-proj");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "project.json"), JSON.stringify({ slug: "legacy-proj", name: "旧项目" }), "utf8");
    const legacy = readProjectManifest(tmpDir, "legacy-proj");
    assert.equal(legacy.stage, "");
    assert.deepEqual(legacy.rules, []);

    // Create/bind with stage + rules
    const { manifest } = createOrBindProject(tmpDir, {
      slug: "acc-test",
      name: "ACC 测试项目",
      stage: "起步开发",
      rules: ["老板交办默认闭环", "仅内部 5 人高频使用", "老板交办默认闭环"],
      members: ["ceo"],
    });
    assert.equal(manifest.stage, "起步开发");
    assert.deepEqual(manifest.rules, ["老板交办默认闭环", "仅内部 5 人高频使用"]);

    // Omit stage/rules on subsequent update or addProjectMember -> preserved
    const rebound = createOrBindProject(tmpDir, { slug: "acc-test", summary: "updated" }).manifest;
    assert.equal(rebound.stage, "起步开发");
    assert.deepEqual(rebound.rules, ["老板交办默认闭环", "仅内部 5 人高频使用"]);
    const withMember = addProjectMember(tmpDir, "acc-test", "platform-lead");
    assert.equal(withMember.stage, "起步开发");
    assert.deepEqual(withMember.rules, ["老板交办默认闭环", "仅内部 5 人高频使用"]);

    // Prompt injection & contextHash sensitivity
    const role = { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock" };
    const sysPrompt = buildRoleSystemPrompt({ role, project: manifest, cwd: tmpDir });
    const resumeAnchor = buildResumeRoleAnchor({ role, project: manifest, cwd: tmpDir });
    assert.match(sysPrompt, /当前项目空间：ACC 测试项目（`acc-test`）｜阶段：起步开发。/);
    assert.match(sysPrompt, /## 本项目活规矩（进入即生效）\n- 老板交办默认闭环\n- 仅内部 5 人高频使用/);
    assert.match(resumeAnchor, /阶段：起步开发/);
    assert.match(resumeAnchor, /本项目活规矩（进入即生效）/);

    const h1 = computeContextHash("", "", { role, rules: "r", project: manifest });
    const hStage = computeContextHash("", "", { role, rules: "r", project: { ...manifest, stage: "线上运行" } });
    const hRules = computeContextHash("", "", { role, rules: "r", project: { ...manifest, rules: [...manifest.rules, "新增规矩"] } });
    assert.notEqual(h1, hStage, "stage change must change contextHash");
    assert.notEqual(h1, hRules, "rules change must change contextHash");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
