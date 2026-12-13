import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createCompanyApp } from "../src/server.mjs";
import { CompanyDatabase } from "../src/storage/database.mjs";
import { buildResumeRoleAnchor, buildRoleSystemPrompt, computeContextHash } from "../src/execution/prompt-builder.mjs";

const codeDir = path.resolve(import.meta.dirname, "..");
const cliFile = path.join(codeDir, "bin", "co.mjs");
const archiveScript = path.join(codeDir, "scripts", "archive-retired-goals.mjs");
const checksum = bytes => createHash("sha256").update(bytes).digest("hex");
const legacy = "goal-retired-fixture";

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wave3-retirement-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start(t, companyDir, dbPath) {
  const app = createCompanyApp({ companyDir, dbPath, startBackground: false });
  t.after(() => app.close());
  app.registry.saveRole({ id: "ceo", tier: 1, runtime: "mock", provider: "mock", model: "mock-1" });
  app.registry.saveRole({ id: "lead", tier: 2, runtime: "mock", provider: "mock", model: "mock-1" });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = (route, method = "GET", data = {}) => fetch(base + route, {
    method, ...(method !== "GET" && { headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
  });
  return { app, base, call };
}

test("Wave 3 opens legacy SQLite unchanged and serves state, messages, tasks and meetings without goal metadata", async t => {
  const dir = temp(t);
  const dbPath = path.join(dir, "company.db");
  const old = new CompanyDatabase(dbPath, { cleanupInterrupted: false });
  old.createBarrier({ id: "legacy-bar", title: "历史批次", callerRole: "ceo", expectedCount: 1, objectiveId: legacy });
  old.createTask({ id: "legacy-task", title: "历史交付", description: "历史正文", createdBy: "ceo", assignedTo: "lead",
    barrierId: "legacy-bar", objectiveId: legacy });
  old.addMessage({ channel: "ceo", sender: "ceo", recipient: "owner", content: "历史消息", objectiveId: legacy });
  old.createMeeting({ id: "legacy-meeting", topic: "历史会议", hostRole: "ceo", participants: [], maxRounds: 1,
    cwd: dir, refFiles: [], objectiveId: legacy, whiteboardPath: path.join(dir, "whiteboard.md") });
  old.createScheduledJob({ id: "legacy-schedule", title: "历史定时", fromRole: "ceo", toRole: "lead",
    description: "仍可读取", runAt: new Date(Date.now() + 864e5).toISOString(), objectiveId: legacy });
  const tables = ["tasks", "messages", "meetings", "scheduler_jobs", "delegation_barriers"];
  const snapshot = db => tables.map(table => ({
    schema: db.db.prepare(`PRAGMA table_info(${table})`).all(),
    records: db.db.prepare(`SELECT * FROM ${table}`).all(),
  }));
  const before = snapshot(old);
  old.close();
  assert.ok(before.every(({ records }) => records.length === 1 && records[0].objective_id === legacy));

  const { app, call } = await start(t, dir, dbPath);
  assert.deepEqual(snapshot(app.db), before);
  for (const route of ["/api/state", "/api/state?view=lite", "/api/tasks/legacy-task",
    "/api/barriers/legacy-bar", "/api/schedules/legacy-schedule", "/api/meetings/legacy-meeting"]) {
    const response = await call(route);
    assert.equal(response.status, 200, route);
    const body = await response.text();
    assert.doesNotMatch(body, /"objective_id"|"objectiveId"|"objectives"|"projects"|goal-retired-fixture/);
  }
  for (const route of ["/api/objectives", "/api/projects"]) {
    for (const method of ["GET", "POST"]) assert.equal((await call(route, method)).status, 404);
  }
  assert.equal((await call("/api/objectives/" + legacy, "DELETE")).status, 404);
  assert.ok(["objectives.json", "projects.json"].every(name => !fs.existsSync(path.join(dir, name))));

  const response = await call("/api/meetings", "POST", { topic: "验证会议保留", participants: ["lead"], hostRole: "ceo",
    rounds: 1, autoRun: false, objectiveId: legacy });
  assert.equal(response.status, 201);
  const { meeting } = await response.json();
  assert.equal(app.db.getMeeting(meeting.id).objective_id, null);
  const note = await call(`/api/meetings/${meeting.id}/interject`, "POST", { content: "请核验白板" });
  assert.equal(note.status, 200);
  assert.doesNotMatch(fs.readFileSync(path.join(codeDir, "ui/js/views/meetings-view.js"), "utf8"), /\/api\/objectives|objectiveId/);
});

test("Wave 3 drops old goal context for CEO and leads, and a pending decision alone can trigger the daily briefing", async t => {
  const { app } = await start(t, temp(t));
  for (const id of ["ceo", "lead"]) {
    const role = app.registry.get(id);
    const config = app.configStore.loadConfig();
    const args = { role, companyConfig: config, objectiveId: legacy, objectives: [{ id: legacy }], cwd: role.defaultDir,
      contextDelta: { prevHash: "old", nextHash: "new", goal: legacy } };
    const external = buildRoleSystemPrompt(args);
    const resumed = buildResumeRoleAnchor(args);
    assert.doesNotMatch(external + resumed, /当前目标|关联目标|co goal|goal-retired-fixture/);
    const hash = computeContextHash("", "", { role });
    assert.match(hash, /^[a-f0-9]{12}$/);
    assert.equal(hash, computeContextHash("", "", { role, goals: [{ id: legacy }] }));
    assert.notEqual(hash, computeContextHash("", "", { role: { ...role, agentsMd: "岗位规则更新" } }));
  }
  assert.equal(app.scheduler.checkObjectives, undefined);
  await app.scheduler.tick();
  const day = date => new Date(2030, 0, date, 23, 45);
  assert.equal((await app.scheduler.checkDailyBriefing({ now: day(1) })).outcome, "skipped_0token");
  app.orchestrator.requestOwnerDecision({ title: "是否批准下周窗口", context: "等待拍板" });
  const sent = await app.scheduler.checkDailyBriefing({ now: day(2) });
  assert.equal(sent.outcome, "sent");
  const run = app.db.listRunsByRole("ceo").find(row => row.trigger_type === "ceo_daily_briefing");
  assert.match(run.prompt_preview, /已发出的待确认事项[\s\S]*是否批准下周窗口/);
  assert.doesNotMatch(run.prompt_preview, /目标账本|co goal/);
  assert.equal((await app.scheduler.checkDailyBriefing({ now: day(2) })).outcome, "already_sent");
});

test("Wave 3 CLI consumes historical --goal flags, preserves work and no longer offers the goals command", async t => {
  const { app, base } = await start(t, temp(t));
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_COMPANY_")));
  const cli = (...args) => promisify(execFile)(process.execPath, [cliFile, ...args], {
    env: { ...cleanEnv, AGENT_COMPANY_URL: base, AGENT_COMPANY_CALLER_ROLE: "ceo" }, timeout: 10000,
  });
  assert.doesNotMatch((await cli("--help")).stdout, /co goal|--goal/);
  await assert.rejects(cli("goal", "list"), error => error.code !== 0 && /goal/.test(error.stderr));
  for (const args of [
    ["delegate", "lead", "核对交付", "--goal", legacy, "--sync"],
    ["decide", "请批准窗口", "--goal", legacy, "--context", "等待确认"],
    ["schedule", "add", "lead", "定时核对", "--goal", legacy, "--in", "5m"],
    ["report", "交付已核验。", "--goal", legacy, "--title", "验收"],
  ]) assert.doesNotMatch((await cli(...args)).stdout, /goal-retired-fixture/);
  assert.equal(app.db.listTasks()[0].objective_id, null);
  assert.equal(app.db.listScheduledJobs()[0].objective_id, null);
  assert.equal(app.db.listMessages("ceo").find(message => message.kind === "report").objective_id, null);
  assert.equal(app.stateStore.listDecisions()[0].context, "等待确认");
});
