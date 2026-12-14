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
