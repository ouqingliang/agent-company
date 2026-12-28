import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createCompanyApp } from "../src/server.mjs";
import { buildRoleSystemPrompt } from "../src/execution/prompt-builder.mjs";
import {
  loadOnDemandSkillContext,
  loadProgressiveSkillsIndex,
  loadPromptSkillsIndex,
  loadSkillCatalog,
  matchSkillsForText,
} from "../src/execution/skills-loader.mjs";
import {
  DEFAULT_DOC_MAX_CHARS,
  formatDocLintReport,
  lintDoc,
} from "../src/shared/doc-lint.mjs";

const execFileAsync = promisify(execFile);

for (const k of [
  "PORT",
  "AGENT_COMPANY_URL",
  "AGENT_COMPANY_AUTH_TOKEN",
  "AGENT_COMPANY_DEPTH",
  "AGENT_COMPANY_TASK_ID",
  "AGENT_COMPANY_OBJECTIVE_ID",
  "AGENT_COMPANY_CALLER_ROLE",
]) {
  delete process.env[k];
}

function setupCompany(t, { startApp = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t13-"));
  const app = startApp ? createCompanyApp({ companyDir: dir, startBackground: false }) : null;
  t.after(() => {
    app?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    app,
    write(rel, content) {
      const file = path.join(dir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, "utf8");
      return file;
    },
  };
}

test("T13-1. Skill catalog emits all skills uncapped by default and honors explicit positive bounds with zero body leakage", (t) => {
  const { dir, write } = setupCompany(t);
  write(
    "skills/00-inline-array/SKILL.md",
    [
      "---",
      'name: "inline-array-skill"',
      'description: "用于数组触发词解析验证"',
      'triggers: [协作文档, "写文档", \'汇报文档\']',
      "---",
      "# Body",
      "SECRET_BODY_TOKEN_00",
    ].join("\n")
  );
  write(
    "skills/01-delimited/SKILL.md",
    [
      "---",
      "name: delimited-skill",
      "description: 用于分隔符触发词验证",
      "keywords: 跑分对比、样本 JSONL；配对 t 检验|A",
      "---",
      "SECRET_BODY_TOKEN_01",
    ].join("\n")
  );
  write(
    "skills/02-multiline/SKILL.md",
    [
      "---",
      "name: multiline-skill",
      "description: 用于多行列表触发词验证",
      "triggers:",
      "  - 多仓协同",
      "  - 跨仓验收",
      "---",
      "SECRET_BODY_TOKEN_02",
    ].join("\n")
  );
  write(
    "skills/03-prose-fallback/SKILL.md",
    [
      "---",
      "name: prose-fallback-skill",
      "description: 用于无 triggers 字段时的 trigger 兜底解析",
      "trigger: 整理排班表、核对会议纪要时按需加载，用完即放。",
      "---",
      "SECRET_BODY_TOKEN_03",
    ].join("\n")
  );
  for (let i = 4; i < 65; i++) {
    const slug = `z-skill-${String(i).padStart(2, "0")}`;
    write(
      `skills/${slug}/SKILL.md`,
      [
        "---",
        `name: ${slug}`,
        `description: 通用技能卡片编号 ${i} 的单行摘要`,
        `triggers: [触发词${i}, 标签${i}]`,
        "---",
        `BODY_LEAK_GUARD_${i}\n` + "冗余正文内容".repeat(40),
      ].join("\n")
    );
  }

  const catalog = loadSkillCatalog(dir);
  assert.equal(catalog.length, 65);
  assert.deepEqual(catalog[0].triggers, ["协作文档", "写文档", "汇报文档"]);
  assert.deepEqual(catalog[1].triggers, ["跑分对比", "样本 JSONL", "配对 t 检验"]);
  assert.deepEqual(catalog[2].triggers, ["多仓协同", "跨仓验收"]);
  assert.equal(catalog[3].trigger, "整理排班表、核对会议纪要时按需加载，用完即放。");

  const proseMatches = matchSkillsForText(dir, "请帮我整理排班表");
  assert.equal(proseMatches[0].name, "prose-fallback-skill");

  const fullIndex = loadProgressiveSkillsIndex(dir);
  assert.equal(fullIndex.split("\n").filter((l) => l.startsWith("- ")).length, 65);
  assert.doesNotMatch(fullIndex, /已省略|SECRET_BODY_TOKEN|BODY_LEAK_GUARD|冗余正文内容/);

  // Non-positive caps behave as unbounded; loadPromptSkillsIndex forwards explicit limits
  assert.equal(loadProgressiveSkillsIndex(dir, { maxChars: 0, maxSkills: 0, maxEntryChars: 0 }), fullIndex);
  assert.equal(loadPromptSkillsIndex(dir, { maxSkills: 1 }).split("\n").filter((l) => l.startsWith("- ")).length, 1);

  const index = loadProgressiveSkillsIndex(dir, { maxChars: 2400, maxSkills: 60, maxEntryChars: 110 });
  assert.ok(index.length <= 2400, `index length ${index.length} exceeded 2400`);
  assert.match(index, /可用技能索引/);
  assert.match(index, /\[触发: 协作文档\/写文档\/汇报文档\]/);
  assert.match(index, /已省略 \d+ 项技能/);
  assert.doesNotMatch(index, /SECRET_BODY_TOKEN|BODY_LEAK_GUARD|冗余正文内容/);

  const prompt = buildRoleSystemPrompt({
    role: { id: "docs-lead", name: "文档总监", tier: 2, title: "主管", reportsTo: "ceo", agentsMd: "负责文档核验" },
    companyConfig: { name: "总部" },
    paths: { codeDir: "/code", companyDir: dir },
    directReports: [],
    skillsIndexText: index,
  });
  assert.ok(prompt.includes("co doc-lint"));
  assert.doesNotMatch(prompt, /SECRET_BODY_TOKEN|BODY_LEAK_GUARD|冗余正文内容/);
});

test("T13-2. On-demand skill mounting fires on matching co delegate / batch / actionTags with zero cross-task pollution", async (t) => {
  const { dir, write, app } = setupCompany(t, { startApp: true });
  write(
    "skills/writing-human-docs/SKILL.md",
    [
      "---",
      "name: writing-human-docs",
      "description: 写给人看的文档与汇报规范",
      "triggers: [协作文档, 写文档, 汇报文档]",
      "---",
      "# 人读文档规范",
      "SENTINEL_HUMAN_DOCS_RULE_ONLY_ON_DEMAND",
    ].join("\n")
  );
  write(
    "skills/docs-and-meeting/SKILL.md",
    [
      "---",
      "name: docs-and-meeting",
      "description: 云文档编辑与会议排班核对规范",
      "triggers: [协作文档, 写文档, 汇报文档, 排班表]",
      "---",
      "# 文档操作规范",
      "SENTINEL_DOCS_MEETING_RULE_ONLY_ON_DEMAND",
    ].join("\n")
  );
  write(
    "skills/cluster-pod-lifecycle/SKILL.md",
    [
      "---",
      "name: cluster-pod-lifecycle",
      "description: 测试集群 Pod 启停与清场规范",
      "triggers: [ClusterPod, DevPod]",
      "---",
      "# 集群规范",
      "SENTINEL_CLUSTER_RULE_ONLY_ON_DEMAND",
    ].join("\n")
  );

  const captureLog = path.join(dir, "captured-prompts.jsonl");
  const driver = write(
    "capture-codex.cjs",
    `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ role: process.env.AGENT_COMPANY_CALLER_ROLE, prompt }) + "\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: "t13-sess" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "DONE" } }));
`
  );
  fs.chmodSync(driver, 0o755);
  const codexBin = process.platform === "win32"
    ? write("capture-codex.cmd", `@"${process.execPath}" "${driver}" %*\r\n`)
    : driver;
  app.configStore.saveConfig({ defaultCwd: dir, runtimeDefaults: { codexBin } });
  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, runtime: "codex", reportsTo: "owner" });
  app.registry.saveRole({ id: "docs-lead", name: "文档总监", tier: 2, runtime: "codex", reportsTo: "ceo" });
  app.registry.saveRole({ id: "ops-lead", name: "运维总监", tier: 2, runtime: "codex", reportsTo: "ceo" });

  await app.orchestrator.delegateTask({
    fromRole: "ceo",
    toRole: "docs-lead",
    title: "输出交付物",
    description: "请撰写一份面向决策者的协作文档总结本周改动",
    async: false,
  });

  await app.orchestrator.delegateTask({
    fromRole: "ceo",
    toRole: "docs-lead",
    title: "内部脚本修复",
    description: "修复数据库锁死并跑完单元测试",
    async: false,
  });

  const batchRes = await app.orchestrator.delegateBatch({
    fromRole: "ceo",
    title: "并行验收批",
    tasks: [
      { toRole: "docs-lead", title: "生成汇报文档", description: "整理一份汇报文档供审阅" },
      { toRole: "ops-lead", title: "重构日志模块", description: "重构本地日志轮转脚本" },
    ],
  });
  const waitDone = async (taskId) => {
    for (let i = 0; i < 60; i++) {
      const task = app.db.getTask(taskId);
      if (task && (task.status === "done" || task.status === "failed")) return task;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Timed out waiting for task ${taskId}`);
  };
  for (const tInfo of batchRes.tasks) {
    assert.equal((await waitDone(tInfo.taskId)).status, "done");
  }

  for (let i = 0; i < 80; i++) {
    const b = app.db.getBarrier(batchRes.barrierId);
    const active = app.orchestrator.getActiveWork();
    const logLines = fs.existsSync(captureLog) ? fs.readFileSync(captureLog, "utf8").trim().split("\n").filter(Boolean) : [];
    const hasCeoWake = logLines.some((l) => JSON.parse(l).role === "ceo");
    if (b && b.status === "triggered" && hasCeoWake && active.count === 0 && active.executionCount === 0) break;
    await new Promise((r) => setTimeout(r, 30));
  }

  await app.orchestrator.executeRoleRun({
    roleId: "ops-lead",
    prompt: "检查当前集群状态",
    actionTags: ["ClusterPod"],
  });

  for (let i = 0; i < 40; i++) {
    const active = app.orchestrator.getActiveWork();
    if (active.count === 0 && active.executionCount === 0) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const captured = fs
    .readFileSync(captureLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.role !== "ceo")
    .map((entry) => entry.prompt);
  assert.equal(captured.length, 5);

  const [turn1, turn2, batchDocOrOps1, batchDocOrOps2, turn5] = captured;
  const sep = "\n\n---\n\n";
  const [sysPrompt1, userTurn1] = turn1.split(sep);
  assert.ok(sysPrompt1.includes("可用技能索引"));
  assert.doesNotMatch(sysPrompt1, /SENTINEL_HUMAN_DOCS_RULE_ONLY_ON_DEMAND|SENTINEL_DOCS_MEETING_RULE_ONLY_ON_DEMAND/);
  assert.match(userTurn1, /本次任务按需挂载技能/);
  assert.match(userTurn1, /SENTINEL_HUMAN_DOCS_RULE_ONLY_ON_DEMAND/);
  assert.match(userTurn1, /SENTINEL_DOCS_MEETING_RULE_ONLY_ON_DEMAND/);
  assert.doesNotMatch(userTurn1, /SENTINEL_CLUSTER_RULE_ONLY_ON_DEMAND/);

  assert.doesNotMatch(turn2, /本次任务按需挂载技能|SENTINEL_HUMAN_DOCS_RULE_ONLY_ON_DEMAND|SENTINEL_DOCS_MEETING_RULE_ONLY_ON_DEMAND/);

  const batchDocPrompt = [batchDocOrOps1, batchDocOrOps2].find((p) => p.includes("标题：生成汇报文档"));
  const batchOpsPrompt = [batchDocOrOps1, batchDocOrOps2].find((p) => p.includes("标题：重构日志模块"));
  assert.ok(batchDocPrompt && batchOpsPrompt);
  assert.match(batchDocPrompt, /本次任务按需挂载技能/);
  assert.match(batchDocPrompt, /SENTINEL_HUMAN_DOCS_RULE_ONLY_ON_DEMAND/);
  assert.match(batchDocPrompt, /SENTINEL_DOCS_MEETING_RULE_ONLY_ON_DEMAND/);
  assert.doesNotMatch(batchOpsPrompt, /本次任务按需挂载技能|SENTINEL_HUMAN_DOCS_RULE_ONLY_ON_DEMAND|SENTINEL_CLUSTER_RULE_ONLY_ON_DEMAND/);

  assert.match(turn5, /SENTINEL_CLUSTER_RULE_ONLY_ON_DEMAND/);
  assert.doesNotMatch(turn5, /SENTINEL_HUMAN_DOCS_RULE_ONLY_ON_DEMAND/);

  assert.deepEqual(loadOnDemandSkillContext(dir, { text: "修一个普通的拼写错误" }), {
    matched: [],
    mountedSkills: [],
    promptSection: "",
  });
});

test("T13-3. Generic doc linter blocks bloat, internal IDs, local paths, and telegraphic jargon, and loads company overlay rules", (t) => {
  const { dir, write } = setupCompany(t);
  const cleanEngineeringDoc = [
    "# 本周版本上线参数与探活说明",
    "",
    "结论：本次上线沿用正式版本，支持 128K 长上下文，端到端延迟与吞吐均达标。",
    "",
    "| 参数项 | 改前 | 改后 | 说明 |",
    "| --- | --- | --- | --- |",
    "| --batch-size | 8192 | 16384 | 降低长上下文调度碎片 |",
    "| --health-check-timeout-secs | 5s | 130s | 避免探活超时摘除 |",
    "",
    "关联说明：参考 PR #389 与 https://docs.example.com/release/notes，不涉及 bar-chart、task-runner 或 foo/tmp/bar 相对目录。",
  ].join("\n");

  const cleanRes = lintDoc(cleanEngineeringDoc);
  const cleanReport = formatDocLintReport(cleanRes);
  assert.equal(cleanRes.ok, true, cleanReport);
  assert.deepEqual(cleanRes.errors, []);

  assert.equal(lintDoc("字".repeat(DEFAULT_DOC_MAX_CHARS)).ok, true);
  const bloated = "字".repeat(DEFAULT_DOC_MAX_CHARS + 1);
  // Default (no explicit --max-chars and no enforceMaxChars: true) is soft warning only.
  const bloatWarn = lintDoc(bloated);
  assert.equal(bloatWarn.ok, true);
  assert.deepEqual(bloatWarn.errors, []);
  assert.equal(bloatWarn.warnings[0].rule, "doc_length_bloat");

  // Explicit maxChars enforces error blocking unless allowLong is set.
  const bloatBlocked = lintDoc(bloated, { maxChars: DEFAULT_DOC_MAX_CHARS });
  assert.equal(bloatBlocked.ok, false);
  assert.equal(bloatBlocked.errors[0].rule, "doc_length_bloat");

  const bloatAllowed = lintDoc(bloated, { maxChars: DEFAULT_DOC_MAX_CHARS, allowLong: true });
  assert.equal(bloatAllowed.ok, true);
  assert.equal(bloatAllowed.warnings.length, 1);
  assert.equal(bloatAllowed.warnings[0].rule, "doc_length_bloat");

  // Company enforceMaxChars: true restores hard blocking.
  write("doc-lint.rules.json", JSON.stringify({ maxChars: 20, enforceMaxChars: true, rules: [] }));
  const cfgBlocked = lintDoc("字".repeat(21), { companyDir: dir });
  assert.equal(cfgBlocked.ok, false);
  assert.equal(cfgBlocked.errors[0].rule, "doc_length_bloat");
  assert.equal(lintDoc("字".repeat(21), { companyDir: dir, allowLong: true }).ok, true);
  fs.rmSync(path.join(dir, "doc-lint.rules.json"), { force: true });

  // Profiles: proposal & repo-doc emit soft warnings only; invalid profile throws.
  assert.throws(() => lintDoc("正文", { profile: "unknown" }), /无效的 --profile/);
  const bareProposal = lintDoc("# 改造方案\n\n纯文字方案说明。", { profile: "proposal" });
  assert.equal(bareProposal.ok, true);
  assert.deepEqual(bareProposal.warnings.map((w) => w.rule), ["proposal_missing_diagram", "proposal_missing_evidence_boundary"]);
  const archProposal = lintDoc("# 方案\n\n## 总体架构\n\n纯文字说明。", { profile: "proposal" });
  assert.equal(archProposal.ok, true);
  assert.deepEqual(archProposal.warnings.map((w) => w.rule), ["arch_missing_diagram", "proposal_missing_evidence_boundary"]);
  const completeProposal = lintDoc("# 方案\n\n```mermaid\nflowchart LR\nA-->B\n```\n\n基于 commit abc123 实测结论，未验证项已单列。", { profile: "proposal" });
  assert.equal(completeProposal.ok, true);
  assert.deepEqual(completeProposal.warnings, []);

  fs.mkdirSync(path.join(dir, "roles", "sample-dev-lead"), { recursive: true });
  const leakyRepoDoc = lintDoc(
    "# Guide\n\n见 agent-hq 与 daily-notes/2026-12-25.md，由 sample-dev-lead 跑 co delegate。\n\n公开链接 https://example.com/daily-notes/ok。\n",
    { profile: "repo-doc", companyDir: dir }
  );
  assert.equal(leakyRepoDoc.ok, true);
  const repoWarnRules = new Set(leakyRepoDoc.warnings.map((w) => w.rule));
  for (const r of ["repo_doc_private_dir", "repo_doc_internal_command", "repo_doc_internal_role_id"]) {
    assert.ok(repoWarnRules.has(r), `expected warning ${r}`);
  }
  const cleanRepoDoc = lintDoc("# Guide\n\nRun `npm test` before submitting a PR.\n", { profile: "repo-doc", companyDir: dir });
  assert.equal(cleanRepoDoc.ok, true);
  assert.deepEqual(cleanRepoDoc.warnings, []);

  // P2-1: companyDir basename only triggers in path context (e.g. `test/`), never on `npm test`.
  const namedTestRoot = path.join(dir, "test");
  fs.mkdirSync(namedTestRoot, { recursive: true });
  assert.deepEqual(lintDoc("Run `npm test` in CI.", { profile: "repo-doc", companyDir: namedTestRoot }).warnings, []);
  const pathLeak = lintDoc("See test/memory/INDEX.md for notes.", { profile: "repo-doc", companyDir: namedTestRoot });
  assert.ok(pathLeak.warnings.some((w) => w.rule === "repo_doc_private_dir"));

  const internalLeakDoc = [
    "任务 task-mx4d372v-538aac、协作 collab-mx123456-abc123 与批次 bar-mx4d372r-fb0af0 归属 goal-demo-1（关联 run-mx2h2lez-34710a）。",
    "原始回执落盘 /home/demo/secret.txt 与 /tmp/review-note.md。",
    "实验阶段 T1/T2/T3 下需遵守 SSOT，参数由 5s/50s→130s/4s 收口。",
  ].join("\n");
  const leakRes = lintDoc(internalLeakDoc);
  assert.equal(leakRes.ok, false);
  const leakRules = new Set(leakRes.errors.map((e) => e.rule));
  for (const rule of ["internal_id", "local_abs_path", "internal_tier_code", "internal_jargon_acronym", "telegraphic_slash_arrow"]) {
    assert.ok(leakRules.has(rule), `expected rule ${rule}`);
  }

  // Company-specific overlay via <companyDir>/doc-lint.rules.json
  write("doc-lint.rules.json", JSON.stringify({
    rules: [
      {
        rule: "custom_codename",
        label: "公司内部代号",
        external: true,
        patterns: [{ source: "(?<![a-z0-9])PROJECT_ALPHA(?![a-z0-9])", flags: "gi" }],
        messageTemplate: "对外稿含内部项目名（{matches}），请替换为公开名称",
      },
      {
        rule: "custom_warning",
        severity: "warning",
        patterns: [{ source: "生造黑话", flags: "g" }],
        messageTemplate: "请改写“{matches}”为直白表述",
      },
    ],
  }, null, 2));

  assert.equal(lintDoc("内部复盘 PROJECT_ALPHA 进展", { companyDir: dir }).ok, true);
  const extBlocked = lintDoc("对外分享 PROJECT_ALPHA 进展与生造黑话", { companyDir: dir, external: true });
  assert.equal(extBlocked.ok, false);
  assert.equal(extBlocked.errors[0].rule, "custom_codename");
  assert.equal(extBlocked.warnings[0].rule, "custom_warning");
  for (const invalid of ["{", JSON.stringify({ rules: [{ rule: "broken", patterns: ["("] }] })]) {
    write("doc-lint.rules.json", invalid);
    assert.deepEqual(lintDoc("公开文档", { companyDir: dir, external: true }).errors.map(issue => issue.rule), ["doc_lint_config"]);
  }
});

test("External checks cover links and registry addresses, and respect RFC1918 boundaries", () => {
  const draft = [
    "# 镜像与网络地址校验",
    `| [镜像](https://${[192, 168, 10, 20].join(".")}:5000/build/v2) |`,
    `${[10, 0, 0, 0].join(".")}、${[172, 16, 0, 1].join(".")}、${[172, 31, 255, 255].join(".")}、${[192, 168, 9, 9].join(".")}。`,
    "公网 192.0.2.1、198.51.100.1、203.0.113.1。其他编号 10.1.2.256、999.1.2.3。",
  ].join("\n");
  const internal = lintDoc(draft);
  assert.equal(internal.ok, true);
  assert.match(formatDocLintReport(internal), /--external/);
  const external = lintDoc(draft, { external: true });
  assert.deepEqual(external.errors.map(({ rule, line, matches }) => [rule, line, matches]), [
    ["external_private_ip", 2, [[192, 168, 10, 20].join(".")]],
    ["external_private_ip", 3, [[10, 0, 0, 0].join("."), [172, 16, 0, 1].join("."), [172, 31, 255, 255].join("."), [192, 168, 9, 9].join(".")]],
  ]);
});

test("T13-4. CLI `co doc-lint` supports company overlay, files, stdin, --external, and `co <ext-cmd>` discovery", async (t) => {
  const { dir, write } = setupCompany(t);
  const coBin = path.resolve(import.meta.dirname, "../bin/co.mjs");
  write("doc-lint.rules.json", JSON.stringify({
    rules: [
      {
        rule: "external_secret_codename",
        external: true,
        patterns: [{ source: "\\bINTERNAL_CODE\\b", flags: "g" }],
        messageTemplate: "对外稿含内部代号（{matches}）",
      },
    ],
  }));
  const cleanFile = write("good.md", "# 正常文档\n\n支持 128K 上下文与 INTERNAL_CODE 内部复盘，参考 PR #389。\n");
  const badFile = write("bad.md", "查看 /home/demo/runs/x.md 中的 T1 与 5s/50s→130s/4s。\n");
  const longFile = write("long.md", "正文".repeat(2300));
  const cliEnv = { ...process.env, AGENT_HQ_DIR: dir };

  const passRes = await execFileAsync(process.execPath, [coBin, "doc-lint", cleanFile, "--json"], { env: cliEnv });
  assert.equal(JSON.parse(passRes.stdout).ok, true);

  await assert.rejects(execFileAsync(process.execPath, [coBin, "doc-lint", "--external", cleanFile, "--json"], { env: cliEnv }), (err) => {
    assert.equal(err.code, 2);
    assert.deepEqual(JSON.parse(err.stdout).errors[0].matches, ["INTERNAL_CODE"]);
    return true;
  });

  await assert.rejects(execFileAsync(process.execPath, [coBin, "doc-lint", badFile, "--json"], { env: cliEnv }), (err) => {
    assert.equal(err.code, 2);
    assert.ok(JSON.parse(err.stdout).errors.length >= 3);
    return true;
  });

  // Default over-length doc warns with exit 0; explicit --max-chars enforces exit 2 unless --allow-long.
  const longWarnRes = await execFileAsync(process.execPath, [coBin, "doc-lint", longFile, "--json"], { env: cliEnv });
  const longWarnJson = JSON.parse(longWarnRes.stdout);
  assert.equal(longWarnJson.ok, true);
  assert.equal(longWarnJson.warnings[0].rule, "doc_length_bloat");

  await assert.rejects(execFileAsync(process.execPath, [coBin, "doc-lint", longFile, "--max-chars", "4500"], { env: cliEnv }), (err) => err.code === 2);

  const allowLongRes = await execFileAsync(process.execPath, [coBin, "doc-lint", longFile, "--max-chars", "4500", "--allow-long", "--json"], { env: cliEnv });
  const allowLongJson = JSON.parse(allowLongRes.stdout);
  assert.equal(allowLongJson.ok, true);
  assert.equal(allowLongJson.warnings[0].rule, "doc_length_bloat");

  await assert.rejects(execFileAsync(process.execPath, [coBin, "doc-lint", cleanFile, "--max-chars", "10"], { env: cliEnv }), (err) => err.code === 2);

  const profileRes = await execFileAsync(process.execPath, [coBin, "doc-lint", cleanFile, "--profile", "proposal", "--json"], { env: cliEnv });
  const profileJson = JSON.parse(profileRes.stdout);
  assert.equal(profileJson.ok, true);
  assert.equal(profileJson.profile, "proposal");
  assert.ok(profileJson.warnings.some((w) => w.rule === "proposal_missing_diagram"));

  await assert.rejects(execFileAsync(process.execPath, [coBin, "doc-lint", cleanFile, "--profile", "bad-profile"], { env: cliEnv }), (err) => {
    assert.equal(err.code, 1);
    assert.match(err.stderr, /无效的 --profile/);
    return true;
  });

  const helpRes = await execFileAsync(process.execPath, [coBin, "--help"], { env: cliEnv });
  assert.doesNotMatch(helpRes.stdout, /--max-chars 4500/);
  assert.match(helpRes.stdout, /--profile proposal\|repo-doc/);

  const stdinRes = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [coBin, "doc-lint", "-", "--json"], { env: cliEnv }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
    child.stdin.end("正常工程师中文汇报：维持 128K 上下文。");
  });
  assert.equal(JSON.parse(stdinRes.stdout).ok, true);

  // Generic company CLI extension discovery: <companyDir>/tools/co-<subcmd>.mjs
  write("tools/co-demo-check.mjs", 'console.log(JSON.stringify({ ok: true, args: process.argv.slice(2), hq: process.env.AGENT_HQ_DIR }));\n');
  const extRes = await execFileAsync(process.execPath, [coBin, "demo-check", "--flag", "42"], { env: cliEnv });
  const extOut = JSON.parse(extRes.stdout);
  assert.equal(extOut.ok, true);
  assert.deepEqual(extOut.args, ["--flag", "42"]);
  assert.equal(extOut.hq, dir);
});

test("T13-7. Full 13-skill index, untruncated dual-card mount, owner_chat skill mount (skillText), and arch_missing_diagram warning", async (t) => {
  const { dir, write, app } = setupCompany(t, { startApp: true });
  const skills = [
    "baas-eval-compare", "chatdb-readonly", "comm-timing-attribution", "console-auth-storm-triage",
    "console-serving-yaml", "feishu-doc-and-meeting", "grafana-readonly", "m5-kernel-optimization",
    "pi-model-acceptance", "quant-backend-audit", "s5000-pod-lifecycle", "smg-multirepo-verify",
    "writing-human-docs",
  ];
  for (const name of skills) {
    if (name === "feishu-doc-and-meeting") {
      write(`skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: 修改飞书文档\ntriggers: [飞书文档, 正式方案]\n---\n${"规范正文".repeat(520)}\n尾部硬红线检查`);
    } else if (name === "writing-human-docs") {
      write(`skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: 写给人看的飞书文档\ntriggers: [飞书文档, 正式方案]\n---\n${"人读规范".repeat(400)}\n尾部发布前自检`);
    } else {
      write(`skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: ${name} 用途说明\ntriggers: [${name}]\n---\nbody`);
    }
  }

  // 1) loadPromptSkillsIndex and buildRoleSystemPrompt keep all 13 skills visible including writing-human-docs
  const idx = loadPromptSkillsIndex(dir);
  assert.ok(idx.includes("writing-human-docs"), idx);
  assert.ok(idx.includes("smg-multirepo-verify"), idx);
  assert.doesNotMatch(idx, /已省略/);
  const sysPrompt = buildRoleSystemPrompt({ role: { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner" }, paths: { companyDir: dir } });
  const sysSkillsSection = sysPrompt.slice(sysPrompt.indexOf("## 可用技能索引"), sysPrompt.indexOf("项目原件见"));
  for (const name of skills) assert.ok(sysSkillsSection.includes(name), `missing ${name} in system prompt index`);
  assert.doesNotMatch(sysSkillsSection, /已省略/);

  // 2) On-demand mount injects full bodies without arbitrary low-char truncation (and honors explicit positive maxChars)
  write(`skills/huge-sop/SKILL.md`, `---\nname: huge-sop\ndescription: 超长规范\ntriggers: [t1, t2, t3, t4, t5, 正式方案]\n---\n${"长".repeat(12000)}\n尾部终极验收线`);
  write(`skills/fourth-sop/SKILL.md`, `---\nname: fourth-sop\ndescription: 第四张命中卡\ntriggers: [正式方案]\n---\n第四张正文`);
  const boundedWithRoom = loadProgressiveSkillsIndex(dir, { maxEntryChars: 1000 });
  assert.match(boundedWithRoom, /\[触发: t1\/t2\/t3\/t4\/t5\/正式方案\]/);
  const exactFitDir = setupCompany(t).dir;
  fs.mkdirSync(path.join(exactFitDir, "skills/huge-sop"), { recursive: true });
  fs.writeFileSync(path.join(exactFitDir, "skills/huge-sop/SKILL.md"), "---\nname: huge-sop\ndescription: 超长规范\ntriggers: [t1, t2, t3, t4, t5, 正式方案]\n---\nbody");
  assert.match(loadProgressiveSkillsIndex(exactFitDir, { maxEntryChars: 30 }), /超长规范 \[触发: t1\/t2\/t3\/t4\/t5\/正式方案\]/);
  const totalOnlyDir = setupCompany(t).dir;
  fs.mkdirSync(path.join(totalOnlyDir, "skills/long-desc"), { recursive: true });
  fs.writeFileSync(path.join(totalOnlyDir, "skills/long-desc/SKILL.md"), `---\nname: long-desc\ndescription: ${"甲".repeat(200)}\ntriggers: [正式方案]\n---\nbody`);
  const totalOnlyIdx = loadProgressiveSkillsIndex(totalOnlyDir, { maxChars: 140, compact: true });
  assert.match(totalOnlyIdx, /\[触发: 正式方案\]/);
  const mounted = loadOnDemandSkillContext(dir, { text: "起草飞书文档正式方案" });
  assert.equal(mounted.matched.length, 4);
  assert.match(mounted.promptSection, /尾部硬红线检查/);
  assert.match(mounted.promptSection, /尾部发布前自检/);
  assert.match(mounted.promptSection, /尾部终极验收线/);
  assert.match(mounted.promptSection, /第四张正文/);
  assert.doesNotMatch(mounted.promptSection, /完整规范见上述/);
  assert.equal(loadOnDemandSkillContext(dir, { text: "起草飞书文档正式方案", maxChars: 0, maxTotalChars: 0, maxSkills: 0 }).matched.length, 4);
  const capped = loadOnDemandSkillContext(dir, { text: "起草飞书文档正式方案", maxChars: 200 });
  assert.match(capped.promptSection, /完整规范见上述/);
  const tiny = loadOnDemandSkillContext(dir, { text: "起草飞书文档正式方案", maxChars: 1, maxSkills: 1 });
  const tinyBody = tiny.promptSection.split("\n").slice(-1)[0];
  assert.equal(tinyBody.length, 1);

  // 3) owner_chat mounts skills from skillText and ignores inboxHint noise (both false-positive & suppression)
  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, runtime: "mock", reportsTo: "owner" });
  const capturedPrompts = [];
  t.mock.method(app.orchestrator, "_enqueueRoleRun", async (opts) => {
    capturedPrompts.push(opts.prompt);
    return { text: "ok", runId: "run-test" };
  });
  await app.orchestrator.executeRoleRun({
    roleId: "ceo",
    prompt: "老板消息：\n你好\n\n（未读：飞书文档正式方案）",
    skillText: "你好",
    triggerType: "owner_chat",
  });
  await app.orchestrator.executeRoleRun({
    roleId: "ceo",
    prompt: "老板消息：\n请起草飞书文档正式方案\n\n（未读：## 本次任务按需挂载技能）",
    skillText: "请起草飞书文档正式方案",
    triggerType: "owner_chat",
  });
  assert.doesNotMatch(capturedPrompts[0], /本次任务按需挂载技能/);
  assert.match(capturedPrompts[1], /writing-human-docs/);
  assert.match(capturedPrompts[1], /feishu-doc-and-meeting/);

  // 4) lintDoc emits non-blocking arch_missing_diagram warning pointing to exact line and recognizes all diagram syntaxes
  const missing = lintDoc("# 方案\n\n## 总体架构\n\n纯文字描述。");
  assert.equal(missing.ok, true);
  assert.equal(missing.warnings.length, 1);
  assert.equal(missing.warnings[0].rule, "arch_missing_diagram");
  assert.equal(missing.warnings[0].line, 3);
  for (const snippet of [
    '<whiteboard token="x"/>',
    "```mermaid\nflowchart LR\nA-->B\n```",
    "~~~mermaid\nflowchart LR\nA-->B\n~~~",
    "![架构图](arch.png)",
    "![架构图][arch]\n\n[arch]: arch.png",
    '<img src="arch.png" alt="架构图">',
    "<svg></svg>",
    "data:image/png;base64,AAAA",
  ]) {
    assert.equal(lintDoc(`# 方案\n\n## 总体架构\n\n${snippet}`).warnings.length, 0, snippet);
  }
});
