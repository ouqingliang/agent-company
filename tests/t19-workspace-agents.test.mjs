import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { RoleRegistry, mergeLegacyRoleDocs } from "../src/org/role-registry.mjs";
import { buildResumeRoleAnchor, buildRoleSystemPrompt, computeContextHash, isCwdCoveredByRoleAgents } from "../src/execution/prompt-builder.mjs";
import { createCompanyApp } from "../src/server.mjs";

function company(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wave2-agents-"));
  const companyDir = path.join(root, "agent-hq");
  fs.mkdirSync(companyDir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return companyDir;
}

const charter = "负责角色说明验收。\r\n\r\n- 保留原格式。\r\n";
const sop = "## 运行规范\n\n完成后复核。\n";
const spec = { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock", provider: "mock" };
const agents = (dir, id = "ceo") => path.join(dir, "workspaces", id, "AGENTS.md");
const roles = dir => path.join(dir, "roles");

test("Wave 2 keeps legacy reads and migrates role documents without rewriting machine metadata", t => {
  const dir = company(t);
  const old = path.join(roles(dir), "ceo");
  fs.mkdirSync(old, { recursive: true });
  const metadata = JSON.stringify(spec);
  fs.writeFileSync(path.join(old, "role.json"), metadata);
  fs.writeFileSync(path.join(old, "charter.md"), charter);
  fs.writeFileSync(path.join(old, "sop.md"), sop);
  const registry = new RoleRegistry(roles(dir), dir);
  const merged = mergeLegacyRoleDocs(charter, sop);
  assert.ok(merged.includes(charter) && merged.includes(sop));
  assert.deepEqual([registry.get("ceo").agentsMd, registry.get("ceo").agentsPath, registry.get("ceo").agentsSource],
    [merged, agents(dir), "legacy"]);
  assert.equal(mergeLegacyRoleDocs("", "  仅工作规范 \n"), "仅工作规范");
  assert.deepEqual(registry.migrateRoleDocs(), ["ceo"]);
  assert.equal(registry.get("ceo").agentsSource, "workspace");
  assert.equal(fs.readFileSync(agents(dir), "utf8"), merged);
  assert.equal(fs.readFileSync(path.join(old, "role.json"), "utf8"), metadata);
  assert.deepEqual(fs.readdirSync(old), ["role.json"]);
  assert.deepEqual(registry.migrateRoleDocs(), ["ceo"]);
  assert.equal(fs.readFileSync(agents(dir), "utf8"), merged);
  fs.writeFileSync(path.join(old, "sop.md"), "过期规则");
  registry.saveRole({ ...registry.get("ceo"), agentsMd: "" });
  assert.equal(registry.get("ceo").agentsMd, "");
  assert.equal(fs.readFileSync(agents(dir), "utf8"), "");
  assert.deepEqual(fs.readdirSync(old), ["role.json"]);
  if (process.platform !== "win32") {
    fs.symlinkSync(path.dirname(dir), path.join(dir, "workspaces", "escaped"));
    assert.throws(() => registry.saveRole({ ...spec, id: "escaped", agentsMd: "拒绝写入" }), /岗位工作目录必须为真实目录/);
  }
  assert.equal(fs.existsSync(path.join(path.dirname(dir), "AGENTS.md")), false);
});

test("Wave 2 watches direct AGENTS.md changes, ignores task directories and creates rules for new roles", async t => {
  const dir = company(t);
  const registry = new RoleRegistry(roles(dir), dir);
  t.after(() => registry.stopWatch());
  registry.saveRole({ ...spec, agentsMd: charter });
  registry.startWatch();
  const taskDir = path.join(dir, "workspaces", "ceo", "task");
  fs.mkdirSync(taskDir);
  fs.writeFileSync(path.join(taskDir, "AGENTS.md"), "任务路径");
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(registry.reloadTimer, null);
  const reload = once(registry, "reloaded", { signal: AbortSignal.timeout(3000) });
  fs.writeFileSync(agents(dir) + ".tmp", sop);
  fs.renameSync(agents(dir) + ".tmp", agents(dir));
  await reload;
  assert.equal(registry.get("ceo").agentsMd, sop);
  registry.stopWatch();
  assert.equal(registry.workspaceWatchers.size, 0);
  assert.equal(registry.saveRole({ ...spec, id: "new-role", charter: "旧调用" }).agentsMd, "旧调用");
  assert.equal(fs.readFileSync(agents(dir, "new-role"), "utf8"), "旧调用");
  assert.deepEqual(fs.readdirSync(path.join(roles(dir), "new-role")), ["role.json"]);
});

test("Wave 2 skips duplicate native instructions within the Git workspace and injects for external or non-native runs", t => {
  const dir = company(t);
  execFileSync("git", ["init", "-q", dir]);
  const registry = new RoleRegistry(roles(dir), dir);
  const marker = "岗位说明唯一正文";
  const original = registry.saveRole({ ...spec, agentsMd: marker });
  const workspace = path.dirname(agents(dir));
  const child = path.join(workspace, "child");
  const sibling = path.join(dir, "workspaces", "ceo-other");
  const nestedRepo = path.join(child, "nested-repo");
  for (const dir of [sibling, nestedRepo]) fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", nestedRepo]);
  const count = prompt => prompt.split(marker).length - 1;
  for (const runtime of ["codex", "antigravity-cli", "mock", "pi", "gemini-cli"]) {
    const role = { ...original, runtime };
    const native = ["codex", "antigravity-cli"].includes(runtime);
    for (const cwd of [workspace, child, sibling, nestedRepo]) {
      const expected = native && [workspace, child].includes(cwd);
      assert.equal(isCwdCoveredByRoleAgents(role, cwd), expected, `${runtime} at ${cwd}`);
      const prompt = buildRoleSystemPrompt({ role, cwd, companyConfig: { name: "Fixture" } });
      assert.equal(count(prompt), expected ? 0 : 1);
      if (expected) assert.ok(prompt.includes(agents(dir)));
    }
  }
  const role = { ...original, runtime: "codex" };
  fs.writeFileSync(path.join(workspace, "AGENTS.override.md"), "覆盖");
  assert.equal(isCwdCoveredByRoleAgents(role, child), false);
  assert.notEqual(computeContextHash("", "", { role }), computeContextHash("", "", { role: { ...role, agentsMd: sop } }));
  assert.equal(count(buildResumeRoleAnchor({ role, cwd: child, contextDelta: { prevHash: "a", nextHash: "b" } })), 1);
});

test("Wave 2 owner API returns the actual two prompt variants and accepts one editable file", async t => {
  const dir = company(t);
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => app.close());
  app.registry.saveRole({ ...spec, runtime: "codex", model: "gpt-6.3-astra", agentsMd: charter });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const detail = await (await fetch(base + "/api/roles/ceo")).json();
  assert.equal(detail.promptPreview.nativeLoadedAtDefaultDir, true);
  assert.equal(detail.promptPreview.agentsPath, agents(dir));
  assert.ok(detail.promptPreview.externalDirPrompt.includes(charter));
  assert.ok(!detail.promptPreview.defaultDirPrompt.includes(charter));
  assert.match(detail.promptPreview.defaultDirPrompt, /公司协作命令/);
  const nonOwner = await (await fetch(base + "/api/roles/ceo", { headers: { "X-Caller-Role": "lead" } })).json();
  assert.equal("promptPreview" in nonOwner, false);
  const response = await fetch(base + "/api/roles", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...spec, id: "new-worker", tier: 3, reportsTo: "ceo", runtime: "codex",
      provider: "openai-codex", model: "gpt-6.3-astra", thinking: "max", agentsMd: sop }) });
  assert.equal(response.status, 200);
  assert.equal(fs.readFileSync(agents(dir, "new-worker"), "utf8"), sop);
  assert.equal((await response.json()).role.agentsSource, "workspace");
});

test("RoleRegistry warns and falls back when workspace AGENTS.md is empty or whitespace-only", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wave2-agents-fallback-"));
  const dir = path.join(root, "company");
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", dir]);
  const roleDir = path.join(roles(dir), "hub-lead");
  fs.mkdirSync(roleDir, { recursive: true });
  fs.mkdirSync(path.join(dir, "workspaces", "hub-lead"), { recursive: true });
  fs.writeFileSync(path.join(roleDir, "role.json"), JSON.stringify({
    id: "hub-lead", name: "Hub Lead", tier: 2, reportsTo: "ceo", runtime: "codex", provider: "openai-codex",
  }));
  const fallbackDoc = "来自 roles 目录的有效规范\n";
  fs.writeFileSync(path.join(roleDir, "AGENTS.md"), fallbackDoc);
  fs.writeFileSync(agents(dir, "hub-lead"), "");

  // Legacy role with empty workspace AGENTS.md
  const legDir = path.join(roles(dir), "leg-eng");
  fs.mkdirSync(legDir, { recursive: true });
  fs.mkdirSync(path.join(dir, "workspaces", "leg-eng"), { recursive: true });
  fs.writeFileSync(path.join(legDir, "role.json"), JSON.stringify({
    id: "leg-eng", name: "Leg Eng", tier: 3, reportsTo: "hub-lead", runtime: "codex",
  }));
  fs.writeFileSync(path.join(legDir, "charter.md"), "旧版职责正文");
  fs.writeFileSync(agents(dir, "leg-eng"), "   \n\t ");

  // Empty workspace AGENTS.md with NO fallback (Codex runtime must NOT trust empty file as covered)
  const emptyDir = path.join(roles(dir), "empty-codex");
  fs.mkdirSync(emptyDir, { recursive: true });
  fs.mkdirSync(path.join(dir, "workspaces", "empty-codex"), { recursive: true });
  fs.writeFileSync(path.join(emptyDir, "role.json"), JSON.stringify({
    id: "empty-codex", name: "Empty Codex", tier: 3, reportsTo: "hub-lead", runtime: "codex",
  }));
  fs.writeFileSync(agents(dir, "empty-codex"), "  \n ");

  // Symlink in roles/<id>/AGENTS.md must be ignored safely (stays within isolated temp root)
  if (process.platform !== "win32") {
    const symDir = path.join(roles(dir), "sym-eng");
    fs.mkdirSync(symDir, { recursive: true });
    fs.mkdirSync(path.join(dir, "workspaces", "sym-eng"), { recursive: true });
    const outside = path.join(root, "secret.md");
    fs.writeFileSync(outside, "不应跟随符号链接");
    fs.symlinkSync(outside, path.join(symDir, "AGENTS.md"));
    fs.writeFileSync(path.join(symDir, "role.json"), JSON.stringify({
      id: "sym-eng", name: "Sym Eng", tier: 3, reportsTo: "hub-lead", runtime: "mock",
    }));
    fs.writeFileSync(agents(dir, "sym-eng"), "");
  }

  // Non-empty workspace AGENTS.md must NOT be overridden
  const okDir = path.join(roles(dir), "ok-eng");
  fs.mkdirSync(okDir, { recursive: true });
  fs.mkdirSync(path.join(dir, "workspaces", "ok-eng"), { recursive: true });
  fs.writeFileSync(path.join(okDir, "role.json"), JSON.stringify({
    id: "ok-eng", name: "Ok Eng", tier: 3, reportsTo: "hub-lead", runtime: "codex",
  }));
  fs.writeFileSync(path.join(okDir, "AGENTS.md"), "不应覆盖");
  fs.writeFileSync(agents(dir, "ok-eng"), "有效工作区规范");

  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  const registry = new RoleRegistry(roles(dir), dir);

  const hub = registry.get("hub-lead");
  assert.equal(hub.agentsMd, fallbackDoc);
  assert.equal(hub.agentsSource, "role-dir");
  assert.equal(isCwdCoveredByRoleAgents(hub, path.dirname(hub.agentsPath)), false);
  assert.match(buildRoleSystemPrompt({ role: hub, cwd: path.dirname(hub.agentsPath) }), /来自 roles 目录的有效规范/);
  assert.ok(warnings.some((w) => w.includes("hub-lead") && w.includes("AGENTS.md")));

  const leg = registry.get("leg-eng");
  assert.equal(leg.agentsMd, "旧版职责正文");
  assert.equal(leg.agentsSource, "legacy");
  assert.ok(warnings.some((w) => w.includes("leg-eng") && w.includes("legacy")));

  const emptyRole = registry.get("empty-codex");
  assert.equal(emptyRole.agentsMd, "  \n ");
  assert.equal(emptyRole.agentsSource, "empty");
  assert.equal(isCwdCoveredByRoleAgents(emptyRole, path.dirname(emptyRole.agentsPath)), false);
  assert.ok(warnings.some((w) => w.includes("empty-codex") && w.includes("未找到可用")));

  if (process.platform !== "win32") {
    const sym = registry.get("sym-eng");
    assert.equal(sym.agentsMd, "");
    assert.equal(sym.agentsSource, "empty");
    assert.ok(warnings.some((w) => w.includes("sym-eng") && w.includes("未找到可用")));
  }

  const ok = registry.get("ok-eng");
  assert.equal(ok.agentsMd, "有效工作区规范");
  assert.equal(ok.agentsSource, "workspace");
  assert.ok(!warnings.some((w) => w.includes("ok-eng")));

  // Metadata-only saveRole on legacy role with whitespace workspace AGENTS.md must persist LIVE disk docs (not stale cache)
  fs.writeFileSync(path.join(dir, "roles", "leg-eng", "charter.md"), "磁盘更新后的职责正文 B");
  const { agentsMd: _omit, ...legMeta } = registry.get("leg-eng");
  registry.saveRole({ ...legMeta, title: "新标题" });
  registry.loadAll();
  const legAfter = registry.get("leg-eng");
  assert.equal(legAfter.title, "新标题");
  assert.equal(legAfter.agentsMd, "磁盘更新后的职责正文 B");
  assert.equal(fs.readFileSync(agents(dir, "leg-eng"), "utf8"), "磁盘更新后的职责正文 B");
  assert.equal(legAfter.agentsSource, "workspace");
  assert.equal(fs.existsSync(path.join(dir, "roles", "leg-eng", "charter.md")), false);

  // migrateRoleDocs writes fallback role-dir doc into empty workspace AGENTS.md
  registry.migrateRoleDocs();
  assert.equal(fs.readFileSync(agents(dir, "hub-lead"), "utf8"), fallbackDoc);
  assert.equal(registry.get("hub-lead").agentsSource, "workspace");
});
