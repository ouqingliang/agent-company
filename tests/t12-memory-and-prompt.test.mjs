import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { createCompanyApp } from "../src/server.mjs";
import { MemoryStore } from "../src/memory/memory-store.mjs";
import { hasPendingLessonDelta, resetPrecheckState, runPrecheck } from "../src/autonomy/prechecks.mjs";
import { buildResumeRoleAnchor, buildRoleSystemPrompt, computeContextHash, sessionSummary } from "../src/execution/prompt-builder.mjs";
import { assertSafeWorkspaceWrite } from "../src/core/file-guard.mjs";
import { buildRoleFormState, serializeRoleFormState, FALLBACK_RUNTIME_CATALOG } from "../ui/js/role-form-model.js";
import { loadProgressiveSkillsIndex, loadPromptSkillsIndex } from "../src/execution/skills-loader.mjs";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("AGENT_COMPANY_")) delete process.env[key];
}

function company(t, { startApp = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-wave3-"));
  const app = startApp ? createCompanyApp({ companyDir: dir, startBackground: false }) : null;
  t.after(() => { app?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, app, write(rel, text) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  } };
}

test("T12-1. Prompt layers keep byte-identical prefixes and disclose only a bounded skill catalog", t => {
  const { dir, write } = company(t);
  assert.equal(loadProgressiveSkillsIndex(dir), "");
  const role = { id: "ceo", name: "CEO", reportsTo: "owner", tier: 1, charter: "统筹", sop: "核验结果", guardrails: { forbiddenActions: ["仅用已核证据"] } };
  const args = { role, companyConfig: { name: "总部", knownDirs: [{ alias: "业务", path: "/context/work" }] },
    paths: { codeDir: "/code", companyDir: dir }, directReports: [{ id: "lead", name: "总监", tier: 2, title: "主管" }],
    projects: [{ id: "a", name: "项目甲" }], memoryIndexText: "知识地图" + "表".repeat(2200), cwd: "/volatile/one",
    pendingDecisions: [{ id: "dec-one", title: "待批甲" }], unreadInboxCount: 9 };
  const one = write("skills/a/SKILL.md", '---\r\nname: "资料复核"\r\ndescription: \'交付前   核对原件\'\r\n---\r\n禁止注入的技能正文');
  write("skills/a-b/SKILL.md", "\n# 无声明的技能\n第二段同样不应注入");
  const catalog = loadProgressiveSkillsIndex(dir);
  assert.ok(catalog.indexOf("资料复核") < catalog.indexOf("无声明的技能"));
  assert.ok(catalog.includes(one) && catalog.includes("交付前 核对原件"));
  assert.doesNotMatch(catalog, /禁止注入|第二段/);
  assert.match(loadProgressiveSkillsIndex(dir, { maxSkills: 1 }), /已省略 1 项/);
  const short = loadProgressiveSkillsIndex(dir, { maxChars: 45 });
  assert.ok(short.length <= 45 && short.includes("已省略 2 项"));
  const a = buildRoleSystemPrompt(args);
  const manyDecisions = Array.from({ length: 10 }, (_, i) => ({ id: `dec-${i}`, title: `待拍板长标题-${"甲".repeat(25)}-${i}` }));
  const b = buildRoleSystemPrompt({ ...args, cwd: "/volatile/two",
    pendingDecisions: manyDecisions, unreadInboxCount: 42 });
  const prefix = (s, marker) => { assert.ok(s.includes(marker)); return Buffer.from(s.slice(0, s.indexOf(marker))); };
  assert.deepEqual(prefix(a, "本次启动目录"), prefix(b, "本次启动目录"));
  const c = buildRoleSystemPrompt({ ...args, projects: [{ id: "b", name: "其他项目" }], directReports: [], memoryIndexText: "新地图" });
  const stable = prefix(a, "项目原件见公司");
  assert.deepEqual(stable, prefix(c, "项目原件见公司"));
  const promptIndex = loadPromptSkillsIndex(dir);
  assert.ok(stable.toString().includes(promptIndex));
  assert.ok(a.includes('co mem search "<关键词>"'));
  const order = ["职级授权边界", "岗位说明", "岗位职责", "工作规范", "额外禁止", "管理者强制 Review", "公司协作命令", promptIndex,
    "项目原件见公司", "Agent 内部知识地图", "/volatile/two", "实时组织视图（动态注入）\n- lead", "dec-9", "42 条未读"];
  let last = -1;
  for (const item of order) { const index = b.indexOf(item); assert.ok(index > last, item); last = index; }
  assert.doesNotMatch(b, /禁止注入|第二段|dec-one|volatile\/one/);
  assert.ok(b.includes("表".repeat(2200)));
  assert.ok(b.includes(`待拍板长标题-${"甲".repeat(25)}-9`));
  assert.ok(!buildRoleSystemPrompt({ ...args, skillsIndexText: "" }).includes("可用技能索引"));
  t.diagnostic(`Byte-identical stable prefix: ${stable.length} bytes; skills catalog: ${promptIndex.length} characters.`);
});

test("T12-2. FTS5 migrates and ranks all six scopes, with Chinese and English hits via HTTP and CLI", async t => {
  const { dir, write } = company(t);
  const token = "isolated-search-token";
  write(".env.local", "AGENT_COMPANY_AUTH_TOKEN=" + token);
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  try {
    await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + app.server.address().port;
    const get = (q, extra = {}) => fetch(base + "/api/memory/search?" + new URLSearchParams({ q, ...extra }),
      { headers: { Authorization: "Bearer " + token } });
    const cli = (...args) => promisify(execFile)(process.execPath, [path.resolve(import.meta.dirname, "../bin/co.mjs"), "mem", "search", ...args],
      { env: { ...process.env, AGENT_COMPANY_URL: base, AGENT_COMPANY_AUTH_TOKEN: token } });
    const store = app.memoryStore, dbFile = path.join(dir, "runtime", "memory-fts.sqlite");
    assert.equal((await fetch(base + "/api/memory/search?q=test")).status, 401);
    assert.equal((await get("   ")).status, 400);
    assert.equal((await get("中文", { scope: "system" })).status, 400);
    assert.equal(fs.existsSync(dbFile), false);
    const legacy = new DatabaseSync(dbFile);
    legacy.exec("CREATE VIRTUAL TABLE memory_fts USING fts5(path UNINDEXED, scope UNINDEXED, mtime_ms UNINDEXED, size UNINDEXED, raw_content UNINDEXED, tokenized_content)");
    legacy.close();
    const text = "概述\n" + "背景".repeat(120) + "文档记录加班，池化流水线使用 FastCache 和 Cluster9。";
    const topic = write("memory/topics/plan.md", text);
    write("memory/topics/near.md", "池塘中的变化");
    for (const q of ["加班", "文档", "池化", "流水线", "FASTCACHE", "cluster9", "fastCache 池化"]) {
      const hits = store.search(q);
      assert.equal(hits.length, 1, q);
      const [h] = hits;
      assert.equal(h.path, "memory/topics/plan.md");
      assert.ok(h.scope === "topics" && h.score > 0 && h.line === 2 && h.snippet.includes("文档"), q);
    }
    const partialHit = store.search("astcach")[0];
    assert.equal(partialHit.path, "memory/topics/plan.md");
    assert.ok(partialHit.score > 0 && partialHit.score < 0.05);
    write("memory/journal/spacing.md", "池塘\n" + "🌱".repeat(160) + "\n第三行池化 PP 和 café。");
    for (const q of ["池化PP", "cafe"]) {
      const [hit] = store.search(q, { scope: "journal" });
      assert.equal(hit.line, 3);
      assert.match(hit.snippet, /第三行池化 PP 和 café/);
    }
    assert.equal(store.fts.prepare("PRAGMA user_version").get().user_version, 4);
    for (const q of ['"文档"', '(-:*)', 'OR NEAR "foo*', 'x\u0000" : NOT']) assert.equal((await get(q)).status, 200, q);

    const sources = { topics: "memory/INDEX.md", journal: `memory/journal/${new Date().toISOString().slice(0, 10)}.md`,
      archive: "archive/q4/week/log.md", skills: "skills/inspect/SKILL.md", experiments: "projects/p1/experiments.jsonl",
      projects: "projects/sycamore/README.md" };
    const common = "rankprobe " + "context ".repeat(24);
    for (const [scope, file] of Object.entries(sources)) {
      const term = scope === "projects" ? "补盲" : "交接";
      write(file, scope === "projects" ? `# 项目概览\n${term} ${common}` : JSON.stringify([{ note: term + common }]));
      assert.deepEqual(store.search(term, { scope }).map(r => r.path), [file]);
    }
    const older = "memory/journal/2000-01-01.md";
    write(older, JSON.stringify([{ note: "旧事" + common }]));
    const ranked = store.search("rankprobe", { includeArchive: true });
    assert.equal(store.search("rankprobe", { limit: 1 })[0].scope, "skills");
    assert.deepEqual(ranked.slice(1, 3).map(h => h.scope).sort(), ["projects", "topics"]);
    // Fresh journal outranks experiments & archive, while 2000-01-01 journal smoothly decays with a positive floor
    assert.deepEqual(ranked.slice(3).map(h => h.path), [sources.journal, sources.experiments, sources.archive, older]);
    assert.ok(ranked.every((h, i) => h.score > 0 && (!i || ranked[i - 1].score >= h.score)));
    assert.ok(store.search("sycamore")[0].score > 0);
    for (const [q, line] of [["ycamor", 1], ["ycamor ankprob", 2]]) {
      const hits = store.search(q);
      assert.deepEqual(hits.map(h => [h.path, h.line]), [[sources.projects, line]]);
      assert.ok(hits[0].score > 0 && hits[0].score < 0.05);
    }
    const http = await (await get("交接", { limit: 0 })).json();
    assert.equal(http.results.length, 1);
    const archive = await (await get("交接", { scope: "archive" })).json();
    const cliArchive = JSON.parse((await cli("--json", "交接", "--limit", "1", "--scope", "archive")).stdout);
    assert.equal(cliArchive.results.length, 1);
    assert.equal(cliArchive.results[0].path, archive.results[0].path);
    assert.equal(cliArchive.results[0].scope, archive.results[0].scope);
    assert.equal(cliArchive.results[0].line, archive.results[0].line);
    assert.equal(cliArchive.results[0].snippet, archive.results[0].snippet);
    assert.equal(cliArchive.results[0].accessCount, archive.results[0].accessCount + 1);
    assert.ok(cliArchive.results[0].score > archive.results[0].score);
    assert.match((await cli("交接", "--scope", "experiments")).stdout, /projects\/p1\/experiments\.jsonl:1[\s\S]*交接/);

    const stamp = new Date(1700000000000);
    fs.utimesSync(topic, stamp, stamp);
    assert.equal(store.search("fastcache").length, 1);
    fs.writeFileSync(topic, "内容已改为新版本");
    fs.utimesSync(topic, stamp, stamp);
    assert.deepEqual(store.search("fastcache"), []);
    assert.equal(store.search("新版本")[0].line, 1);
    fs.writeFileSync(topic, "内容已改为终版本");
    fs.utimesSync(topic, 1700000001, 1700000001);
    assert.deepEqual(store.search("新版本"), []);
    assert.equal(store.search("终版本").length, 1);
    fs.unlinkSync(topic);
    assert.deepEqual(store.search("终版本"), []);
    for (let i = 0; i < 51; i++) write("memory/topics/limit-" + i + ".md", "限幅");
    assert.equal((await (await get("限幅", { limit: 999 })).json()).results.length, 50);
  } finally { app.close(); }
  // A subsequent process can reuse the persisted index with the original one-argument API.
  const reopened = new MemoryStore(path.join(dir, "memory"));
  try {
    assert.equal(reopened.search("交接").length, 4);
    assert.equal(reopened.search("交接", { scope: "archive" }).length, 1);
    assert.equal(reopened.search("交接", { includeArchive: true }).length, 5);
  } finally { reopened.close(); }
});

test("T12c. buildResumeRoleAnchor refreshes live directReports and bans built-in invoke_subagent/swarm on resumed turns", () => {
  const ceoAnchor = buildResumeRoleAnchor({
    role: { id: "ceo", name: "CEO", tier: 1 },
    directReports: [
      { id: "ops-lead", name: "工程交付总监", tier: 2, title: "维护部署链路" },
      { id: "docs-lead", name: "文档总监", tier: 2, enabled: false },
    ],
    cwd: "/tmp",
  });
  assert.match(ceoAnchor, /实时组织视图（动态注入）\n- ops-lead（工程交付总监，Tier 2，在岗） 维护部署链路\n- docs-lead（文档总监，Tier 2，暂停）/);
  assert.match(ceoAnchor, /invoke_subagent/);
  assert.match(ceoAnchor, /co delegate/);

  const leaf = {
    role: { id: "doc-auditor", name: "文档巡检员", tier: 3 },
    directReports: [],
    cwd: "/tmp",
  };
  assert.match(buildResumeRoleAnchor(leaf), /^\[当前身份: doc-auditor .*当前目录: \/tmp\]\n本轮为内部工作/);
  assert.match(buildResumeRoleAnchor({ ...leaf, paths:{} }), /在途非批次派单.*co ask.*--reason blocked/);
});

test("T2 launch and Codex resume follow live duties, pauses, hires and removal", async t => {
  const fixture = company(t, { startApp: true });
  installCodexCapture(fixture);
  const { app } = fixture;
  const manager = app.registry.saveRole({ id: "lead", tier: 2, reportsTo: "ceo", runtime: "codex" });
  const save = spec => app.registry.saveRole({ tier: 3, reportsTo: "lead", runtime: "mock", ...spec });
  const render = async (first = false) => {
    const cold = app.orchestrator.buildRolePromptPreview(manager).defaultDirPrompt;
    await app.orchestrator.executeRoleRun({ roleId: "lead", prompt: "继续" });
    const received = fs.readFileSync(path.join(manager.defaultDir, "received"), "utf8");
    assert.ok(received.startsWith(first ? cold : "[当前身份: lead"));
    return [cold, received];
  };
  const hash = () => app.db.getActiveSession("lead").context_hash;
  for (const text of await render(true)) assert.doesNotMatch(text, /实时组织视图/);
  const before = hash();
  const dev = save({ id: "dev", name: "开发", title: "运行回归", temporary: true });
  const [coldWithDev, resumedWithDev] = await render();
  for (const text of [coldWithDev, resumedWithDev]) {
    assert.match(text, /dev（开发，Tier 3，在岗，临时） 运行回归/);
    assert.equal(text.match(/运行回归/g).length, 1);
  }
  assert.match(coldWithDev, /技术负责人.*在岗直属 T3/);
  assert.ok(coldWithDev.indexOf("运行回归") < coldWithDev.indexOf("实际业务负责岗依原件撰写"));
  assert.match(resumedWithDev, /co delegate.*co steer/);
  const hired = hash();
  assert.notEqual(hired, before);
  save({ ...dev, enabled: false, title: "检验回执" });
  for (const text of await render()) {
    assert.match(text, /Tier 3，暂停，临时） 检验回执/);
    assert.match(text, /授权范围内自行完成/);
    assert.doesNotMatch(text, /运行回归|co delegate|co steer|co session new/);
  }
  assert.notEqual(hash(), hired);
  save({ id: "qa", title: "核对日志" });
  const [coldWithQa, resumedWithQa] = await render();
  assert.match(coldWithQa, /核对日志[\s\S]*暂停岗位不可派[\s\S]*co steer/);
  assert.match(resumedWithQa, /核对日志[\s\S]*co steer/);
  app.registry.deleteRole("qa");
  app.registry.deleteRole("dev");
  for (const text of await render()) {
    assert.match(text, /授权范围内自行完成/);
    assert.doesNotMatch(text, /实时组织视图|核对日志|检验回执|co delegate/);
  }
  assert.equal(hash(), before);
});

function installCodexCapture({ dir, write, app }) {
  const driver = write("capture.cjs", `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync("received", fs.readFileSync(0));
console.log('{"type":"thread.started","thread_id":"t12"}');`);
  fs.chmodSync(driver, 0o755);
  const codexBin = process.platform === "win32" ? write("capture.cmd", `@"${process.execPath}" "${driver}" %*\r\n`) : driver;
  app.configStore.saveConfig({ defaultCwd: dir, runtimeDefaults: { codexBin } });
}

test("T12-3. A migrated Codex session sees rule changes on exactly one resumed turn", async t => {
  const fixture = company(t, { startApp: true });
  installCodexCapture(fixture);
  const { dir, write, app } = fixture;
  const roleId = "reader", session = { roleId, sessionId: "t12", runtime: "codex" };
  app.registry.saveRole({ id: roleId, runtime: "codex" });
  const run = async () => {
    await app.orchestrator.executeRoleRun({ roleId, prompt: "继续" });
    return fs.readFileSync(path.join(app.registry.get(roleId).defaultDir, "received"), "utf8");
  };
  const hash = () => app.db.getActiveSession(roleId).context_hash;
  assert.doesNotMatch(await run(), /\[上下文变更提示\]/);
  app.db.db.exec("ALTER TABLE employee_sessions DROP COLUMN context_hash");
  app.db.initSchema({ cleanupInterrupted: false });
  assert.equal(app.db.getActiveSession(roleId).context_hash, null);
  const stable = await run();
  assert.match(stable, /当前身份: reader.*当前目录/);
  assert.match(stable, /禁止在共享根创建或改写.*AGENTS\.md/);
  const changes = [
    [() => write("memory/INDEX.md", "# 索引更新")],
    [() => write("skills/check/SKILL.md", "# 新技能")],
    [() => app.registry.saveRole({ ...app.registry.get(roleId), agentsMd: "更新后的职责" }), "更新后的职责"],
    [() => app.registry.saveRole({ ...app.registry.get(roleId), agentsMd: "更新后的规范" }), "更新后的规范"],
    [() => write("memory/topics/owner-preferences.md", "# 核心口径更新")],
    [() => write("AGENTS.md", "# 局部工作区规则")],
  ];
  for (const [change, expected] of changes) {
    const prev = hash();
    change();
    const changed = await run(), next = hash();
    assert.match(next, /^[a-f0-9]{12}$/);
    assert.notEqual(next, prev);
    assert.ok(["[上下文变更提示]", prev, next, app.memoryStore.indexPath, 'co mem search "<关键词>"'].every(s => changed.includes(s)));
    if (expected) assert.ok(changed.includes(expected), changed);
    assert.equal(app.db.upsertActiveSession(session).context_hash, next);
    assert.equal(await run(), stable);
  }
  assert.equal(await run(), stable);
  assert.equal(app.db.upsertActiveSession({ ...session, contextHash: null }).context_hash, null);
});

test("Batch A blocks a managed CLI before spawn on shared-root rules but permits repository-local rules", async t => {
  const fixture = company(t);
  const dir = path.join(fixture.dir, "company");
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => app.close());
  installCodexCapture({ dir, app, write: (file, text) => fixture.write("company/" + file, text) });
  app.registry.saveRole({ id: "reader", runtime: "codex", circuitBreaker: { maxConsecutiveErrors: 4 } });
  const workspaceRules = fixture.write("company/workspaces/reader/AGENTS.md", "target workspace rules");
  const received = path.join(app.registry.get("reader").defaultDir, "received");
  const rootRules = fixture.write("AGENTS.md", "must never enter CLI");
  const run = () => app.orchestrator.executeRoleRun({ roleId: "reader", prompt: "继续" });
  await assert.rejects(run, { code: "SHARED_AGENTS_PRESENT" });
  assert.equal(fs.existsSync(received), false);
  assert.equal(fs.readFileSync(rootRules, "utf8"), "must never enter CLI");
  fs.unlinkSync(rootRules);
  if (process.platform !== "win32") {
    fs.symlinkSync(path.join(fixture.dir,"missing-rules"),rootRules);
    await assert.rejects(run, { code: "SHARED_AGENTS_PRESENT" });
    fs.unlinkSync(rootRules);
  }
  const mixedCase = fixture.write("aGeNtS.md", "must also be blocked");
  await assert.rejects(run, { code: "SHARED_AGENTS_PRESENT" });
  fs.unlinkSync(mixedCase);
  await run();
  assert.match(fs.readFileSync(received,"utf8"), /继续/);
  assert.equal(fs.readFileSync(workspaceRules,"utf8"), "target workspace rules");
});

test("Batch A write guard protects both designated roots, even absent or reached through a symlink", t => {
  const { dir, write } = company(t);
  const project = path.dirname(write("project/README.md", "repo"));
  const configRoot = path.dirname(write("default/README.md", "default workspace"));
  const paths = { companyDir: path.dirname(write("hq/README.md", "company")) };
  const companyConfig = { defaultCwd: configRoot, platformAdminRoles: ["platform-lead"] };
  const opts = { paths, companyConfig, cwd: project };
  const rootFile = path.join(dir, "AGENTS.md");
  const denied = { ok: false, status: 403, error: "越权拦截：禁止业务岗位向共享根目录写入 AGENTS.md" };
  for (const raw of [rootFile, "../AGENTS.md", "../aGeNtS.mD", "../default/agents.md"]) {
    assert.deepEqual(assertSafeWorkspaceWrite(raw, { ...opts, role: { id: "ops-lead" } }), denied);
    assert.deepEqual(assertSafeWorkspaceWrite(raw, opts), denied);
  }
  assert.deepEqual(assertSafeWorkspaceWrite("../AGENTS.md", { paths, companyConfig: { defaultCwd: configRoot }, cwd: project, role: "platform-lead" }), denied);
  assert.deepEqual(assertSafeWorkspaceWrite("agents.md", { ...opts, cwd: dir }), denied);
  assert.deepEqual(assertSafeWorkspaceWrite("../AGENTS.md", {
    paths, companyConfig, cwd: project, role: { id: "legacy-director", tier: 1 },
  }), denied);
  for (const role of ["owner", { id: "ceo" }, "platform-lead", { id: "custom-admin", authority: { canManagePlatform: true } }]) {
    assert.equal(assertSafeWorkspaceWrite("../AGENTS.md", { ...opts, role }).realTarget, rootFile);
  }
  assert.equal(assertSafeWorkspaceWrite("AGENTS.md", opts).realTarget, path.join(project, "AGENTS.md"));
  assert.equal(assertSafeWorkspaceWrite("", opts).status, 400);
  if (process.platform !== "win32") {
    fs.symlinkSync(rootFile, path.join(project, "notes.md"));
    fs.symlinkSync(dir, path.join(project, "root-alias"));
    assert.deepEqual(assertSafeWorkspaceWrite("notes.md", opts), denied);
    assert.deepEqual(assertSafeWorkspaceWrite("root-alias/AGENTS.md", opts), denied);
  }
  assert.equal(fs.existsSync(rootFile), false);
});

test("Batch A routed journal sync and memory writes cannot create shared rules through a dangling link", { skip: process.platform === "win32" }, async t => {
  const fixture = company(t);
  const dir = path.join(fixture.dir, "hq");
  const root = path.join(fixture.dir, "AGENTS.md");
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => app.close());
  app.memoryStore.writeFile("topics/ok.md", "normal memory write");
  assert.equal(app.memoryStore.readFile("topics/ok.md"), "normal memory write");
  fs.symlinkSync(root, path.join(app.memoryStore.topicsDir, "alias.md"));
  assert.throws(() => app.memoryStore.writeFile("topics/alias.md", "not authorized"), { status: 403 });
  const day = new Date().toISOString().slice(0, 10);
  fs.symlinkSync(root, path.join(app.memoryStore.journalDir, `${day}.md`));
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const res = await fetch(`http://127.0.0.1:${app.server.address().port}/api/memory/journal`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ roleId: "owner", text: "not authorized" }),
  });
  assert.equal(res.status, 403);
  assert.equal(fs.existsSync(root), false);
  app.memoryStore.writeFile("topics/alias.md", "controlled fixture", { role: "ceo" });
  assert.equal(fs.readFileSync(root, "utf8"), "controlled fixture");
});

test("Batch A cold prompt shows eight complete skill rows without bodies and tolerates missing paths", t => {
  const { dir, write } = company(t);
  const names = ["eval-compare", "comm-timing", "serving-yaml", "docs-and-meeting",
    "quant-audit", "cluster-pod-lifecycle", "multirepo-verify", "writing-human-docs"];
  for (const name of names) write(`skills/${name}/SKILL.md`,
    `---\nname: ${name}\ndescription: 长描述${"原件".repeat(60)}\ntriggers: [触发, 回读]\n---\n禁止常驻的正文章节`);
  const options = { role: { id: "reader", name: "Reader", tier: 3 }, companyConfig: { name: "总部" } };
  const bare = buildRoleSystemPrompt(options);
  assert.doesNotMatch(bare, /可用技能索引|undefined.*分离/);
  const prompt = buildRoleSystemPrompt({ ...options, paths: { companyDir: dir } });
  const index = prompt.slice(prompt.indexOf("## 可用技能索引"), prompt.indexOf("项目原件见"));
  assert.equal(index.split("\n").filter(line => line.startsWith("- ")).length, 8);
  assert.ok(names.every(name => index.includes(name)));
  assert.doesNotMatch(index, /已省略|禁止常驻的正文章节/);
});

test("T12-4. Daily journal and hourly lesson cooldowns are enforced by the scheduler", async t => {
  const { app } = company(t, { startApp: true });
  const precheck = "journal_needs_distillation", store = app.memoryStore;
  app.registry.saveRole({ id: "doc-auditor", runtime: "mock", triggers: [{ id: "distill", precheck, intervalSec: 86400 }] });
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const tick = async sec => {
    t.mock.timers.setTime(start + sec * 1000);
    const [event] = await app.scheduler.evaluateTriggers();
    assert.equal((await event?.promise)?.error, undefined);
    return event?.outcome;
  };
  store.appendJournal({ text: "[lesson] 已有经验" });
  assert.equal(await tick(0), "skipped_0token");
  store.appendJournal({ text: "普通流水" });
  assert.equal(await tick(86399), undefined);
  assert.equal(await tick(86400), "triggered");
  store.appendJournal({ text: "[lesson] 新偏好" });
  assert.equal(store.getJournalFingerprint().lessonCount, 2);
  assert.equal(await tick(86400 + 3599), undefined);
  assert.equal(hasPendingLessonDelta(store), true);
  assert.equal(await tick(86400 + 3600), "triggered");
  assert.equal(hasPendingLessonDelta(store), false);
  store.appendJournal({ text: "[lesson] 下一条" });
  assert.equal(runPrecheck(precheck, { memoryStore: store }).fastTrack, "lesson");
});

test("T12-4b. Lesson baseline and 3599/3600s debounce survive process restart on the same companyDir", async t => {
  const { dir, app } = company(t, { startApp: true });
  const precheck = "journal_needs_distillation";
  app.registry.saveRole({ id: "doc-auditor", runtime: "mock", triggers: [{ id: "distill", precheck, intervalSec: 86400 }] });
  const t0 = Date.parse("2026-11-27T06:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: t0 - 86400 * 1000 });
  const tickWith = async (targetApp, sec) => {
    t.mock.timers.setTime(t0 + sec * 1000);
    const [ev] = await targetApp.scheduler.evaluateTriggers();
    assert.equal((await ev?.promise)?.error, undefined);
    return ev?.outcome;
  };
  app.memoryStore.appendJournal({ text: "原有普通流水" });
  assert.equal(await tickWith(app, -86400), "skipped_0token");
  app.memoryStore.appendJournal({ text: "每日蒸馏普通流水" });
  assert.equal(await tickWith(app, 0), "triggered");
  app.close();

  // Simulate fresh scheduler process reopening the same companyDir with clean in-memory state.
  resetPrecheckState();
  const restarted = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => restarted.close());
  assert.equal(await tickWith(restarted, 10), undefined);
  restarted.memoryStore.appendJournal({ text: "[lesson] 跨重启高优经验" });
  assert.equal(hasPendingLessonDelta(restarted.memoryStore), true);
  assert.equal(await tickWith(restarted, 3599), undefined);
  assert.equal(await tickWith(restarted, 3600), "triggered");
  assert.equal(hasPendingLessonDelta(restarted.memoryStore), false);
  assert.equal(await tickWith(restarted, 86400), undefined);
  assert.equal(await tickWith(restarted, 172800), "skipped_0token");
});

test("T12-5. T2 co delegate defaults to async+wake (--sync still sync), T2-with-T3 hint is scoped, and co review defaults to thinking=high", async (t) => {
  const { dir, app } = company(t, { startApp: true });
  const role = { id: "ops-lead", name: "运维总监", tier: 2, reportsTo: "ceo" };
  const reports = [{ id: "ops-eng", name: "运维脚本工程师", tier: 3, title: "工程师" }];
  const ceo = { id: "ceo", tier: 1, reportsTo: "owner" };
  const args = { cwd: dir, companyConfig: { name: "总部" }, paths: { codeDir: dir, companyDir: dir },
    pendingDecisions: [{ id: "schedule", title: "确认排期" }] };
  const address = "统一称呼「老板」";
  const prompt = (roleArg, directReports) => buildRoleSystemPrompt({ ...args, role: roleArg, directReports });
  const withT3 = prompt(role, reports);
  const ceoPrompts = [prompt(ceo, [role]), prompt(ceo, [])];
  for (const text of [withT3, ...ceoPrompts]) {
    assert.ok(!text.includes(address));
    assert.match(text, /本轮为内部工作/);
    assert.match(text, /一次闭环授权，只给目标、边界与验收/);
    assert.doesNotMatch(text, /董事长|包办多步调研、排查或改代码/);
  }
  for (const text of ceoPrompts) assert.match(text, /轻量收尾直接就地闭环/);
  assert.doesNotMatch(withT3, /轻量收尾直接就地闭环/);
  for (const text of [withT3, ...ceoPrompts, prompt(role, []), prompt(reports[0], [])]) {
    assert.match(text, /实际业务负责岗依原件撰写.*讲清因果、差异与结论.*co doc-lint.*勿为写稿唤醒无关部门/);
    assert.doesNotMatch(text, /严禁让 Codex 写给人看的文档或回复|T2 Neon 亲自写/);
  }
  for (const phrase of ["co schedule", "invoke_subagent", "原单回调足够时不再派回检", "偏题或卡死时止损", "勿重复指派"]) {
    assert.ok(withT3.includes(phrase), phrase);
  }
  assert.match(withT3, /技术负责人.*端到端结果负责.*轻活小改直接自己办完/);
  assert.match(withT3, /多路并行.*默认一次派给在岗直属 T3/);
  assert.match(withT3, /一旦发出 co batch \/ co delegate --async.*立即收口释放会话接收回调/);
  assert.match(withT3, /暂停岗位不可派.*抽查下属原件.*复用已核实结果.*不重复施工/);
  assert.doesNotMatch(withT3, /你像 CEO 一样统筹本部门|一线实战主力|严禁当纯传话调度器|不死等超过 5 分钟|通用 T3 做传话|职能拆分或硬核并行|<300s|>=600s/);
  for (const text of [prompt(role, []), prompt(role, [{ id: "lead", tier: 2 }])]) {
    assert.match(text, /暂停岗位不可派.*授权范围内自行完成/);
    assert.doesNotMatch(text, /co delegate|co steer|通用 T3 做传话|董事长|让 Codex 写给人看的|<300s/);
  }
  for (const text of [...ceoPrompts, prompt(reports[0], [])]) {
    assert.doesNotMatch(text, /在岗直属 T3|一线实战主力|严禁当纯传话调度器|合并纠偏|授权范围内自行完成|董事长|让 Codex 写给人看的|通用 T3 做传话|<300s/);
  }
  // Resumed anchor stays slim when !contextDelta (no static policy walls) while preserving core guards & live org view.
  const resumeWithT3 = buildResumeRoleAnchor({ ...args, role, directReports: reports });
  const resumeCeo = buildResumeRoleAnchor({ ...args, role: ceo, directReports: [role] });
  const resumeNoT3 = buildResumeRoleAnchor({ ...args, role, directReports: [] });
  for (const text of [resumeWithT3, resumeCeo]) {
    assert.match(text, /本轮为内部工作/);
    assert.match(text, /invoke_subagent/);
    assert.match(text, /co delegate/);
    assert.match(text, /立即释放回合/);
    assert.doesNotMatch(text, /实际业务负责岗依原件撰写|默认全部直接办完再报结果/);
  }
  assert.match(resumeCeo, /权限内事直接办完再报结果，禁结尾反问要不要办；仅红线走co decide。/);
  assert.doesNotMatch(resumeWithT3, /禁结尾反问要不要办/);
  assert.match(resumeNoT3, /暂停岗位不可派.*授权范围内自行完成/);
  assert.doesNotMatch(resumeNoT3, /co delegate|co steer/);
  const ceoSystem = buildRoleSystemPrompt({ ...args, role: ceo, directReports: [role] });
  for (const phrase of [
    "汇报对象：老板",
    "当前待老板确认事项 (1)",
    "立即释放回合",
    "仅真正需要决策者拍板的重大改动才用 co decide",
    "最终答复直接写出正文自动回传，中途进展才用 co report --progress（给老板说大白话主干结论与动作，底层细节留原件链接，硬上限 4000 字/90 行）。",
  ]) {
    assert.ok(ceoSystem.includes(phrase), phrase);
  }

  for (const manager of [ceo, role]) {
    const sysPrompt = buildRoleSystemPrompt({ ...args, role: manager, directReports: [] });
    assert.match(sysPrompt, manager === ceo ? /CEO 全局自治/ : /仅限自主增删改直属 Tier 3 岗位/);
    assert.match(sysPrompt, /自主权与审批边界[\s\S]*一次性闭环授权.*禁重复发 co decide 或结尾反问.*修 Bug.*仅真正高危操作先走 co decide.*动线上生产业务.*全平台核心架构改动.*project\.json（stage\/rules）/);
    assert.doesNotMatch(sysPrompt, /🟢|🟡|🔴|三色自主权边界/);
    for (const directReports of [[], reports]) {
      const steadyAnchor = buildResumeRoleAnchor({ ...args, role: manager, directReports });
      assert.doesNotMatch(steadyAnchor, /默认全部直接办完再报结果|🟢|🟡|🔴/);
      if (manager === ceo) assert.match(steadyAnchor, /禁结尾反问要不要办/);
      else assert.doesNotMatch(steadyAnchor, /禁结尾反问要不要办/);
      const deltaAnchor = buildResumeRoleAnchor({
        ...args,
        role: manager,
        directReports,
        contextDelta: { prevHash: "aaaa11112222", nextHash: "bbbb33334444" },
      });
      assert.match(deltaAnchor, /一次性闭环授权.*禁重复发 co decide 或结尾反问.*修 Bug.*仅真正高危操作先走 co decide.*动线上生产业务.*全平台核心架构改动.*project\.json（stage\/rules）/);
      assert.doesNotMatch(deltaAnchor, /🟢|🟡|🔴/);
    }
  }
  assert.doesNotMatch(buildRoleSystemPrompt({ ...args, role: reports[0], directReports: [] }), /自主权与审批边界/);
  // Verify company-level promptPolicy and prompts/policy.md injection + context hash sensitivity.
  const customCfg = {
    name: "Custom Corp",
    promptPolicy: {
      ownerTitle: "创始人",
      writingRule: "自定义写作口径：结论先行。",
      autonomyRule: "🟢 自定义绿灯规则 🟡 自定义黄灯规则 🔴 自定义红灯规则",
      manager: "管理者附加规范：每日复盘。",
    },
  };
  const customPrompt = buildRoleSystemPrompt({ ...args, role: ceo, companyConfig: customCfg, directReports: [role] });
  assert.match(customPrompt, /本轮为内部工作/);
  assert.equal(sessionSummary("C# 组长，\n核验完成", "C# 组长"), "核验完成");
  assert.equal(sessionSummary("C# 组长，", "C# 组长"), "");
  assert.equal(sessionSummary("C 组长：已签收", "C# 组长"), "C 组长：已签收");
  assert.equal(sessionSummary("**C# 组长**，已签收", "C# 组长"), "已签收");
  const session = app.db.createRoleSession({ id: "summary-test", roleId: "ceo", title: "Summary" });
  app.db.updateRoleSession(session.id, { lastSummary: sessionSummary("老板，老板：已签收"), summaryNormalized: true });
  app.db.updateRoleSession(session.id, { title: "Updated" });
  const siblings = app.orchestrator._getSiblingSessionsForPrompt("ceo", "other");
  assert.match(buildResumeRoleAnchor({ ...args, role: ceo, otherSessions: siblings }), /最新:老板：已签收/);
  const storedSummary = sessionSummary("董事长，创始人：已签收，乙方：待确认", "董事长");
  assert.equal(storedSummary, "创始人：已签收，乙方：待确认");
  assert.equal(sessionSummary("**董事长，**\n\n核验完成\n下一行", "董事长"), "核验完成");
  assert.equal(sessionSummary("董事长，", "董事长"), "");
  assert.equal(sessionSummary("本周，完成两项", "董事长"), "本周，完成两项");
  for (const build of [buildRoleSystemPrompt, buildResumeRoleAnchor]) {
    const direct = build({ ...args, role: ceo, companyConfig: customCfg, ownerFacing: true,
      otherSessions: [
        { id: "past", lastSummary: sessionSummary("创始人，处理完成", "创始人") },
        { id: "legacy", lastSummary: "老板，历史核验完成" },
        { id: "previous", lastSummary: "老板直连已完成" },
        { id: "renamed", lastSummary: storedSummary },
      ] });
    assert.match(direct, /本轮直接回复创始人/);
    assert.doesNotMatch(direct, /创始人，处理完成|老板，历史核验完成/);
    assert.match(direct, /legacy .*最新:历史核验完成/);
    assert.match(direct, /最新:直连会话已完成/);
    assert.match(direct, /renamed .*最新:创始人：已签收，乙方：待确认/);
    assert.match(direct, /最新:处理完成/);
  }
  assert.match(customPrompt, /自定义写作口径：结论先行。/);
  assert.match(customPrompt, /自定义绿灯规则/);
  assert.match(customPrompt, /管理者附加规范：每日复盘。/);
  assert.notEqual(
    computeContextHash("", "", { role: ceo, companyConfig: args.companyConfig }),
    computeContextHash("", "", { role: ceo, companyConfig: customCfg })
  );
  const reviewSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/core/review.mjs"), "utf8");
  assert.match(reviewSrc, /thinking\s*=\s*"high"/);

  app.registry.saveRole({ id: "ops-lead", name: "运维总监", tier: 2, reportsTo: "ceo", runtime: "mock" });
  app.registry.saveRole({ id: "ops-eng", name: "运维脚本工程师", tier: 3, reportsTo: "ops-lead", runtime: "mock" });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + app.server.address().port;
  const coBin = path.resolve(import.meta.dirname, "../bin/co.mjs");
  const runCli = (args, extraEnv = {}) =>
    promisify(execFile)(process.execPath, [coBin, ...args], {
      env: { ...process.env, AGENT_COMPANY_URL: base, AGENT_COMPANY_CALLER_ROLE: "ops-lead", ...extraEnv },
    });

  const asyncOut = await runCli(["delegate", "ops-eng", "解析日志样本"]);
  assert.match(asyncOut.stdout, /已异步派单给 ops-eng/);
  assert.match(asyncOut.stdout, /自动唤醒你审阅/);

  const noWakeOut = await runCli(["delegate", "ops-eng", "解析日志样本2", "--no-wake"]);
  assert.match(noWakeOut.stdout, /已异步派单给 ops-eng/);
  assert.match(noWakeOut.stdout, /回推 CEO 收件箱/);

  const syncOut = await runCli(["delegate", "ops-eng", "极短单", "--sync"]);
  assert.doesNotMatch(syncOut.stdout, /已异步派单给/);
  await app.orchestrator.waitForDrain();

  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock" });
  const spy = t.mock.method(app.orchestrator, "executeRoleRun");
  await app.orchestrator.delegateTask({
    fromRole: "ceo", toRole: "ops-lead", description: "核验异步回推翻译要求", async: true, wakeCaller: true,
  });
  await app.orchestrator.waitForDrain();
  const ceoCallback = spy.mock.calls.map(({ arguments: [run] }) => run)
    .find(run => run.roleId === "ceo" && run.triggerType === "async_delegate_callback");
  assert.ok(ceoCallback, "expected CEO async_delegate_callback run");
  assert.ok(ceoCallback.prompt.includes("请核实并收口；中途进展才用 co report --progress。"));
});

test("T12-6. Single, async and batch delegation pass only soft timeouts to execution", async t => {
  const fixture = company(t, { startApp: true });
  const { app } = fixture, orch = app.orchestrator;
  app.registry.saveRole({ id: "ceo", runtime: "mock", tier: 1 });
  app.registry.saveRole({ id: "dev", runtime: "mock", tier: 3 });
  const spy = t.mock.method(orch, "executeRoleRun");
  const defaults = { fromRole: "ceo", timeoutSec: 180 };
  const tasks = [{}, { timeoutSec: 360 }, { timeoutSec: 1, softTimeoutSec: 0 }]
    .map(task => ({ toRole: "dev", description: "核验派单时限", ...task }));
  const groups = [];
  for (const async of [false, true]) {
    const singles = [];
    for (const task of tasks) singles.push(await orch.delegateTask({ ...defaults, ...task, async }));
    groups.push(singles);
  }
  groups.push((await orch.delegateBatch({ ...defaults, tasks, notifyOwner: false })).tasks);
  const preferred = await orch.delegateBatch({ ...defaults, softTimeoutSec: 15, tasks: [tasks[1]], notifyOwner: false });
  await orch.waitForDrain();
  const runs = new Map(spy.mock.calls.map(({ arguments: [run] }) => [run.taskId, run]));
  assert.equal(runs.get(preferred.tasks[0].taskId).softTimeoutSec, 15);
  for (const group of groups) {
    assert.deepEqual(group.map(({ taskId }) => runs.get(taskId).softTimeoutSec), [180, 360, 0]);
    assert.ok(group.every(({ taskId }) => !Object.hasOwn(runs.get(taskId), "timeoutSec") && app.db.getTask(taskId).status === "done"));
  }
});

test("Domain references round-trip through the role editor and reach fresh and resumed workers as pointers", async t => {
  const fix = company(t, { startApp: true });
  const { app, write } = fix;
  installCodexCapture(fix);
  const registry = app.registry;
  const save = domainRefs => registry.saveRole({ id: "reader", runtime: "codex", domainRefs });
  const disk = () => JSON.parse(fs.readFileSync(path.join(app.paths.rolesDir, "reader/role.json"), "utf8"));
  for (const empty of [undefined, null, []]) {
    assert.equal(Object.hasOwn(save(empty), "domainRefs"), false);
    assert.equal(Object.hasOwn(disk(), "domainRefs"), false);
  }
  const refs = ["甲", "乙", "丙", "丁"].map(label => ({ label, path: write(label + ".md", "PRIVATE_REFERENCE_BODY") }));
  assert.deepEqual(save([refs[0]]).domainRefs, [refs[0]]);
  const role = save(refs.map(ref => ({ label: " " + ref.label, path: ref.path + " " })));
  const form = buildRoleFormState(role, FALLBACK_RUNTIME_CATALOG);
  registry.saveRole(serializeRoleFormState(role, form, FALLBACK_RUNTIME_CATALOG));
  for (const invalid of [[...refs, refs[0]], [{}], [{ path: "p", label: " " }], [{ label: "参考", path: 3 }], "file"]) {
    assert.throws(() => save(invalid), /domainRefs/);
  }
  assert.deepEqual(disk().domainRefs, refs);
  registry.loadAll();
  const run = async () => {
    await app.orchestrator.executeRoleRun({ roleId: "reader", prompt: "核对" });
    return fs.readFileSync(path.join(registry.get("reader").defaultDir, "received"), "utf8");
  };
  const fresh = await run(), resumed = await run();
  assert.ok(fresh.includes("## 本部门核心参考锚点"));
  for (const ref of refs) assert.ok(fresh.includes(`- **${ref.label}**: \`${ref.path}\``));
  assert.ok(resumed.includes("[部门核心参考: " + refs.map(ref => `${ref.label}(${ref.path})`).join(" | ") + "]"));
  assert.doesNotMatch(fresh + resumed, /PRIVATE_REFERENCE_BODY/);
});

test("T12-7. Workspaces search indexes depth 2-4 SUMMARY.md (<=200KB), ignores plain drafts, keeps >14d docs recallable via continuous decay, and ranks below topics/journal", async (t) => {
  const { dir, write } = company(t);
  const token = "ws-search-token";
  write(".env.local", "AGENT_COMPANY_AUTH_TOKEN=" + token);
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => app.close());

  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + app.server.address().port;
  const cli = (...args) =>
    promisify(execFile)(process.execPath, [path.resolve(import.meta.dirname, "../bin/co.mjs"), "mem", "search", ...args], {
      env: { ...process.env, AGENT_COMPANY_URL: base, AGENT_COMPANY_AUTH_TOKEN: token },
    });

  // 1) Depth 2, 3, 4 SUMMARY.md under workspaces/ -> indexed
  const depth2Rel = "workspaces/ops-lead/SUMMARY.md";
  const depth3Rel = "workspaces/ops-lead/task-4p-drop/SUMMARY.md";
  const depth4Rel = "workspaces/ops-lead/task-4p-drop/phase-a/SUMMARY.md";
  write(depth2Rel, "# Role Summary\ndepthTwoSummaryUnique 岗位汇总。\n");
  write(depth3Rel, "# Cold Ratio Double RCA\n\ncoldRatioDoubleUnique 根因：prefix cache cold ratio 翻倍导致吞吐掉点。\n");
  write(depth4Rel, "# Phase A Summary\ndepthFourSummaryUnique 四层交付总结。\n");

  // 2) Excluded files: plain draft .md, depth-5 SUMMARY.md, evidence/logs subdirs, AGENTS.md, >200KB giant file, sensitive path, symlink
  write("workspaces/ops-lead/task-4p-drop/cold-ratio-draft.md", "excludedPlainDraftToken 普通过程草稿不应入索引\n");
  write("workspaces/ops-lead/task-4p-drop/a/b/SUMMARY.md", "excludedDepthFiveToken 超过4层不应入索引\n");
  write("workspaces/ops-lead/task-4p-drop/evidence/SUMMARY.md", "excludedEvidenceToken 原始证据不应入索引\n");
  write("workspaces/ceo/evidence/SUMMARY.md", "excludedTopEvidenceToken 顶层evidence目录不应入索引\n");
  write("workspaces/ceo/logs/SUMMARY.md", "excludedTopLogsToken 顶层logs目录不应入索引\n");
  write("workspaces/ops-lead/AGENTS.md", "excludedAgentsToken 岗位说明书不应入索引\n");
  write("workspaces/ceo/task/AGENTS.md", "excludedTaskAgentsToken 任务目录AGENTS不应入索引\n");
  write("workspaces/ops-lead/giant-task/SUMMARY.md", "excludedGiantToken " + "x".repeat(205 * 1024));
  write("workspaces/ops-lead/secret-task/SUMMARY.md", "excludedSecretToken 凭据不应入索引\n");
  const outsideFile = write("outside-rca.md", "excludedSymlinkToken 软链不应入索引\n");
  fs.symlinkSync(outsideFile, path.join(dir, "workspaces/ops-lead/task-4p-drop/SUMMARY-link.md"));

  // Default scope=all & explicit scope=workspaces both find depth 2/3/4 SUMMARY.md via CLI
  for (const [tokenStr, expectedRel] of [
    ["depthTwoSummaryUnique", depth2Rel],
    ["coldRatioDoubleUnique", depth3Rel],
    ["depthFourSummaryUnique", depth4Rel],
  ]) {
    const cliAll = JSON.parse((await cli(tokenStr, "--json")).stdout);
    assert.equal(cliAll.results.length, 1, tokenStr);
    assert.equal(cliAll.results[0].path, expectedRel);
    assert.equal(cliAll.results[0].scope, "workspaces");

    const cliWs = JSON.parse((await cli(tokenStr, "--scope", "workspaces", "--json")).stdout);
    assert.equal(cliWs.results.length, 1, tokenStr);
    assert.equal(cliWs.results[0].path, expectedRel);
  }

  for (const excluded of [
    "excludedPlainDraftToken",
    "excludedDepthFiveToken",
    "excludedEvidenceToken",
    "excludedTopEvidenceToken",
    "excludedTopLogsToken",
    "excludedAgentsToken",
    "excludedTaskAgentsToken",
    "excludedGiantToken",
    "excludedSecretToken",
    "excludedSymlinkToken",
  ]) {
    assert.deepEqual(app.memoryStore.search(excluded), [], `${excluded} must not be indexed`);
    assert.deepEqual(app.memoryStore.search(excluded, { scope: "workspaces" }), [], `${excluded} must not be indexed in workspaces`);
  }

  // 3) >14d workspaces SUMMARY.md stays recallable in default search (no 14-day hard cutoff), decays smoothly below fresh docs, and stays in workspaces scope
  const stalePath = write("workspaces/ops-lead/old-task/SUMMARY.md", "staleWorkspaceSummaryUnique 超过14天的历史工作区摘要\n");
  const oldTime = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
  fs.utimesSync(stalePath, oldTime, oldTime);
  const staleDefault = app.memoryStore.search("staleWorkspaceSummaryUnique");
  assert.equal(staleDefault.length, 1);
  assert.equal(staleDefault[0].scope, "workspaces");
  assert.ok(staleDefault[0].score > 0);
  assert.equal(app.memoryStore.search("staleWorkspaceSummaryUnique", { includeArchive: true }).length, 1);
  assert.equal(app.memoryStore.search("staleWorkspaceSummaryUnique", { scope: "archive" }).length, 0);
  assert.equal(app.memoryStore.search("staleWorkspaceSummaryUnique", { scope: "workspaces" }).length, 1);

  // 4) Ranking: topics (1.2) > journal (1.05/0.95) > workspaces (0.85) > archive (0.5)
  const probe = "wsrankprobe " + "filler ".repeat(20);
  const today = new Date().toISOString().slice(0, 10);
  write("memory/topics/rca-topic.md", `topic ${probe}`);
  write(`memory/journal/${today}.md`, `journal ${probe}`);
  write("workspaces/ops-lead/task-rank/SUMMARY.md", `workspace ${probe}`);
  write("archive/old/rca-archive.md", `archive ${probe}`);
  const ranked = app.memoryStore.search("wsrankprobe", { includeArchive: true });
  assert.deepEqual(
    ranked.map((r) => r.scope),
    ["topics", "journal", "workspaces", "archive"]
  );

  // 5) Prompt discipline present in cold system prompt; resumed anchor stays slim without repeating static policy blocks
  const ceo = { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner" };
  const reports = [{ id: "ops-lead", name: "Ops Lead", tier: 2 }];
  const cold = buildRoleSystemPrompt({
    role: ceo,
    companyConfig: { name: "HQ" },
    directReports: reports,
    paths: { codeDir: "/code", companyDir: dir },
    cwd: dir,
  });
  const resumed = buildResumeRoleAnchor({
    role: ceo,
    directReports: reports,
    paths: { codeDir: "/code", companyDir: dir },
    cwd: dir,
  });
  assert.match(cold, /co mem search 查历史根因/);
  assert.match(cold, /co schedule --when-file --notify/);
  assert.match(cold, /2 分钟内结束回合回复分工/);
  assert.match(cold, /先发 co report --progress 短回执再继续/);
  assert.match(resumed, /invoke_subagent/);
  assert.match(resumed, /实时组织视图/);
  assert.ok(resumed.length < cold.length / 2);
});

test("MemoryStore indexes projects/*/doc/**/*.md and projects/*/daily-notes/*.md with safety exclusions", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t12-projects-idx-"));
  const write = (rel, content) => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, "utf8");
    return file;
  };
  const store = new MemoryStore(path.join(dir, "memory"), { companyDir: dir });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  write("projects/alpha/doc/overview.md", "projDocTopUnique 顶层项目专题文档\n");
  write("projects/alpha/doc/sop/deploy.md", "projDocNestedUnique 嵌套部署手册\n");
  write("projects/alpha/daily-notes/2026-12-25.md", "projDailyNoteUnique 当日实验流水记录\n");
  write("projects/alpha/doc/evidence/raw.md", "projExcludedEvidenceUnique\n");
  write("projects/alpha/doc/logs/trace.md", "projExcludedLogsUnique\n");
  write("projects/alpha/doc/credentials/token.md", "projExcludedCredUnique\n");
  write("projects/alpha/doc/huge.md", "projExcludedHugeUnique\n" + "x".repeat(205 * 1024));

  for (const [token, expectedPath] of [
    ["projDocTopUnique", "projects/alpha/doc/overview.md"],
    ["projDocNestedUnique", "projects/alpha/doc/sop/deploy.md"],
    ["projDailyNoteUnique", "projects/alpha/daily-notes/2026-12-25.md"],
  ]) {
    const hits = store.search(token, { scope: "projects" });
    assert.equal(hits.length, 1, token);
    assert.equal(hits[0].path, expectedPath);
    assert.equal(hits[0].scope, "projects");
  }
  for (const excluded of [
    "projExcludedEvidenceUnique",
    "projExcludedLogsUnique",
    "projExcludedCredUnique",
    "projExcludedHugeUnique",
  ]) {
    assert.deepEqual(store.search(excluded, { scope: "projects" }), [], `${excluded} must be excluded`);
  }
});
