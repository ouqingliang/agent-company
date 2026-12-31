#!/usr/bin/env node
import { ASTRA } from "../src/shared/model-id.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CompanyConfigStore, resolveCompanyPaths } from "../src/config/company-config.mjs";
import { RoleRegistry } from "../src/org/role-registry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODE_ROOT = path.resolve(__dirname, "..");

const { values } = parseArgs({
  options: {
    "company-dir": { type: "string" },
    mock: { type: "boolean", default: false },
    force: { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
  allowPositionals: true,
});

if (values.help) {
  console.log("Usage: node scripts/seed-roles.mjs [--company-dir <dir>] [--mock] [--force]");
  process.exit(0);
}

const paths = resolveCompanyPaths({ codeDir: CODE_ROOT, companyDir: values["company-dir"] || null });
const configStore = new CompanyConfigStore(paths);
configStore.loadBaseConfig();

fs.mkdirSync(path.join(paths.memoryDir, "topics"), { recursive: true });
fs.mkdirSync(path.join(paths.memoryDir, "journal"), { recursive: true });
fs.mkdirSync(paths.checksDir, { recursive: true });
fs.mkdirSync(path.join(paths.companyDir, "skills"), { recursive: true });
fs.mkdirSync(path.join(paths.companyDir, "prompts"), { recursive: true });

const indexPath = path.join(paths.memoryDir, "INDEX.md");
if (!fs.existsSync(indexPath)) {
  fs.writeFileSync(
    indexPath,
    `# Company Knowledge Map\n\n> Keep this index concise (<= 1,400 chars). Search full history via \`co mem search "<query>"\`.\n\n- \`journal/\`: Daily execution logs\n- \`topics/\`: Distilled long-term knowledge notes\n`,
    "utf8"
  );
}

const registry = new RoleRegistry(paths.rolesDir, paths.companyDir);

// Non-destructive bootstrap unless --force is passed.
if (registry.list().length > 0 && !values.force) {
  console.log(`Company already has ${registry.list().length} roles in ${paths.rolesDir}; skipping seed (use --force to overwrite).`);
  process.exit(0);
}

const useMock = Boolean(values.mock);
const runtime = useMock ? "mock" : "codex";
const provider = useMock ? "mock" : "openai-codex";
const leadModel = useMock ? "mock-1" : ASTRA;

const STARTER_ROLES = [
  {
    id: "ceo",
    name: "CEO · 首席执行官",
    title: "公司总负责人 / 唯一对决策者接口",
    avatar: "👑",
    tier: 1,
    reportsTo: "owner",
    directOwnerContact: true,
    enabled: true,
    runtime,
    provider,
    model: leadModel,
    thinking: useMock ? "low" : "medium",
    authority: { canGitPush: true, canOperateRemoteInfra: true, canManageOrg: true, canManagePlatform: true },
    guardrails: {
      permissionMode: "full",
      forbiddenActions: ["优先通过 co delegate / co batch 派发任务给直属岗位并行推进，不长时间独占单回合闷头读大段日志"],
    },
    circuitBreaker: { maxConsecutiveErrors: 3, maxDelegationDepth: 4, maxTurnsPerTask: 6, runTimeoutSec: 0, cooldownSec: 15 },
    triggers: [],
    agentsMd: `# CEO 岗位说明

你是本公司 CEO，直接向决策者汇报，也是默认对话与汇报主接口。

## 核心职责
- 将高层目标拆解为明确交付项，指定责任岗位并跟踪端到端闭环。
- 遇到目标优先级不清、重大架构取舍或高风险发布前，使用 \`co decide\` 发起结构化确认卡，绝不盲猜。
- 按业务需要使用 \`co role hire/update/delete\` 组建或调整团队编制。

## 工作规范
1. 新目标下达后先明确交付标准与责任人，并行派单后快速回报分工。
2. 每日汇报按「核心进展与责任人 / 卡点待确认 / 巡检摘要」结论先行。`,
  },
  {
    id: "sample-engineer",
    name: "工程研发总监",
    title: "技术方案、代码实现与质量验收",
    avatar: "🧭",
    tier: 2,
    reportsTo: "ceo",
    directOwnerContact: true,
    enabled: true,
    runtime,
    provider,
    model: leadModel,
    thinking: useMock ? "low" : "medium",
    authority: { canGitPush: true, canOperateRemoteInfra: true, canManageOrg: true },
    guardrails: { permissionMode: "full", forbiddenActions: [] },
    circuitBreaker: { maxConsecutiveErrors: 3, maxDelegationDepth: 4, maxTurnsPerTask: 6, runTimeoutSec: 0, cooldownSec: 30 },
    triggers: [],
    agentsMd: `# 工程研发总监岗位说明

负责代码架构、功能实现与回归验证，对真实 diff 与自动化测试结果负责。

## 工作规范
1. 坚持先减法后加法，最小改动闭环问题。
2. 交付前必须亲核真实 diff 与测试输出，必要时调用 \`co review\` 独立审阅。`,
  },
  {
    id: "knowledge-steward",
    name: "知识与巡检专员",
    title: "自主值守 · 0-Token 预检与记忆提炼",
    avatar: "🛡️",
    tier: 3,
    reportsTo: "ceo",
    directOwnerContact: true,
    enabled: true,
    runtime,
    provider,
    model: useMock ? "mock-fast" : ASTRA,
    thinking: "low",
    authority: { canGitPush: false, canOperateRemoteInfra: false, canManageOrg: false },
    guardrails: { permissionMode: "full", forbiddenActions: [] },
    circuitBreaker: { maxConsecutiveErrors: 3, maxDelegationDepth: 3, maxTurnsPerTask: 3, runTimeoutSec: 0, cooldownSec: 60 },
    triggers: [
      {
        id: "distill-company-memory",
        name: "公司记忆提炼 (journal → topics)",
        enabled: true,
        intervalSec: 900,
        precheck: "journal_needs_distillation",
        targetDir: "memory",
        params: {},
        prompt: "0-token 预检发现 memory/journal/ 有新增流水。请阅读最新流水，把可复用的结论与踩坑提炼进 memory/topics/*.md，并保持 memory/INDEX.md 精炼（纯导航指针，不设机械字数上限）；用 3 行汇报提炼条目。",
      },
    ],
    agentsMd: `# 知识与巡检专员岗位说明

通过 0-Token 确定性预检监测公司记忆流水与仓库变化；无变化绝不唤醒模型；有真实增量时提炼高信噪比知识供全公司复用。

## 工作规范
1. 仅针对预检器传入的差异做定向处理。
2. 常规汇报控制在 5 行以内（自动进入 CEO 收件箱）。`,
  },
];

for (const r of STARTER_ROLES) registry.saveRole(r);
console.log(`Bootstrapped ${STARTER_ROLES.length} starter roles (${useMock ? "mock" : runtime}) -> ${paths.companyDir}`);
