import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mergeLegacyRoleDocs } from "../org/role-registry.mjs";
import { sharedAgentsPath } from "../core/file-guard.mjs";
import { resolveReportLimits } from "../core/report-gate.mjs";
import { loadPromptSkillsIndex } from "./skills-loader.mjs";
import { getAuthorityForRole } from "../domain/types.mjs";

const clip = (value, limit) => {
  const text = String(value ?? "").trim().replace(/\s+/g, " ");
  return text.length > limit ? text.slice(0, limit - 1) + "…" : text;
};

const NATIVE_AGENTS_RUNTIMES = new Set(["codex", "antigravity-cli"]);
const roleDocs = (role) => role?.agentsMd ?? mergeLegacyRoleDocs(role?.charter, role?.sop);

export function isCwdCoveredByRoleAgents(role, cwd) {
  if (!NATIVE_AGENTS_RUNTIMES.has(role?.runtime) || (role.agentsSource && role.agentsSource !== "workspace") || !role.agentsPath || !cwd) return false;
  try {
    if (!fs.lstatSync(role.agentsPath).isFile()) return false;
    const workspace = fs.realpathSync(path.dirname(role.agentsPath));
    const start = fs.realpathSync(cwd);
    const relative = path.relative(workspace, start);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) return false;
    if (fs.existsSync(path.join(workspace, "AGENTS.override.md"))) return false;
    if (start === workspace) return true;
    // Native discovery is bounded by the nearest Git root, including worktrees with a .git file.
    for (let dir = start; ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, ".git"))) {
        const fromWorkspace = path.relative(dir, workspace);
        return !path.isAbsolute(fromWorkspace) && fromWorkspace !== ".." && !fromWorkspace.startsWith(".." + path.sep);
      }
      if (path.dirname(dir) === dir) return false;
    }
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

const DEFAULT_OWNER_TITLE = "老板";
export const audienceRule = (ownerFacing, ownerTitle = DEFAULT_OWNER_TITLE) => ownerFacing
  ? `本轮直接回复${ownerTitle}，可自然称「您」或「${ownerTitle}」，无需每条问候。`
  : "本轮为内部工作。直接说事，必要时称岗位，不沿用先前对话的称呼。";

const DEFAULT_WRITING_RULE = "面向人读的文档由实际业务负责岗依原件撰写，用完整短句讲清因果、差异与结论；源码路径、实现细节与原始记录留原件或附录，发前按需用 co doc-lint 校验，勿为写稿唤醒无关部门。";
const DEFAULT_AUTONOMY = "老板明确交办的活默认即一次性闭环授权（起步开发/测试项目直接做到合入、部署、验通再报，禁重复发 co decide 或结尾反问）；日常权限内缺陷、修 Bug、内部只读查证与常规内务同样直接办完。仅真正高危操作先走 co decide：动线上生产业务、删数据或改他人资产、全平台核心架构改动、重要外群正式回复。单项目所处阶段与活规矩以该项目 project.json（stage/rules）为准。";
const DELEGATION = "禁用 CLI 内置 invoke_subagent / define_subagent / swarm；只派给直属下属。授权内单目标一次闭环授权，只给目标、边界与验收，不拆段或代写施工步骤。派单与纠偏须讲清前因后果与客观原因，禁拿「老板拍板」替代因果。遇异常先 co mem search 查历史根因再派单，严禁失忆重查。并行派 2 名及以上下属统一用 co batch（1 次汇总回调），严禁连发零散 co delegate --async。异步重活派完立即释放回合，不死等。原单回调足够时不再派回检。后台长跑用 co schedule --when-file --notify 监听交付结果，同一产物只留一个监听。派单默认不限时，严禁设硬超时中途砍停；同一目标和复盘沿原单更新，偏题或卡死时止损。";
const ASK_RULE = "co ask --async 也会建任务。无需回复的同步写回原单，不发询问。有来自同一上级的在途非批次派单时，沿原单推进，勿再用 co ask；确遇阻塞需立即裁决才用 --reason blocked。";
const T2_DELEGATION = "你是本部门技术负责人，直接对端到端结果负责。轻活小改直接自己办完，不层层转派；多路并行、长跑验证、专职隔离或大块研发默认一次派给在岗直属 T3，下属卡壳或紧耦合小缺口再亲自补位。一旦发出 co batch / co delegate --async，主回合立即收口释放会话接收回调，严禁在同回合跑长脚本堵死下属回执。暂停岗位不可派；抽查下属原件、复用已核实结果，不重复施工。";
const CEO_DELEGATION = "决策者直接交办或提问时，顺带发现权限内缺陷或轻量收尾直接就地闭环（或派单）再报结果，不反问要不要办；仅读长码、改复杂逻辑或长验证才派单并在 2 分钟内结束回合回复分工，确需亲自核查超 1~2 分钟先发 co report --progress 短回执再继续。";
const CEO_NO_ASK_ANCHOR = "权限内事直接办完再报结果，禁结尾反问要不要办；仅红线走co decide。";
const STEER_RULE = '纠偏用 co steer <岗位> "<指令>"，默认立即打断并保会话续跑，仅在需要等本轮跑完时加 --queue。须写清客观原因与影响，禁只写「老板/上面拍板」替代因果。先核原单和会话，换会话不会迁移排队任务，勿重复指派。';
const RESUME_DELEGATION_SHORT = "禁用内置 invoke_subagent / define_subagent / swarm；派单用 co delegate / co batch（发后立即释放回合收回调），纠偏用 co steer，按首轮规范执行。";

const textOrEmpty = (v) => (typeof v === "string" ? v.trim() : "");

function readOptionalPolicyFile(companyDir, relPath = "prompts/policy.md") {
  if (!companyDir) return "";
  const file = path.resolve(companyDir, relPath);
  const relative = path.relative(companyDir, file);
  if (path.isAbsolute(relative) || relative.split(path.sep)[0] === "..") return "";
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return "";
    return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim();
  } catch {
    return "";
  }
}

export function loadCompanyPromptPolicy({ companyConfig = null, paths = null } = {}) {
  const cfg = companyConfig?.promptPolicy && typeof companyConfig.promptPolicy === "object"
    ? companyConfig.promptPolicy
    : {};
  const ownerTitle = textOrEmpty(cfg.ownerTitle) || DEFAULT_OWNER_TITLE;
  const writingRule = textOrEmpty(cfg.writingRule) || DEFAULT_WRITING_RULE;
  const autonomyRule = textOrEmpty(cfg.autonomyRule) || DEFAULT_AUTONOMY;
  const filePolicy = readOptionalPolicyFile(paths?.companyDir, textOrEmpty(cfg.policyFile) || "prompts/policy.md");
  const extraAll = textOrEmpty(cfg.all);
  const extraManager = textOrEmpty(cfg.manager);
  const extraCeo = textOrEmpty(cfg.ceo);
  return { ownerTitle, writingRule, autonomyRule, filePolicy, extraAll, extraManager, extraCeo };
}

export function computeContextHash(memoryIndexText = "", skillsIndexText = "", { role, rules, directReports = [], project = null, companyConfig = null, paths = null,
    policy = companyConfig || paths ? loadCompanyPromptPolicy({ companyConfig, paths }) : null } = {}) {
  return createHash("sha256").update(JSON.stringify([memoryIndexText, skillsIndexText,
    roleDocs(role), role?.domainRefs, role?.guardrails, rules, roster(directReports), project?.slug || "", project?.stage || "", Array.isArray(project?.rules) ? project.rules : [], policy])).digest("hex").slice(0, 12);
}

const projectHint = (project) => {
  if (!project?.slug) return "";
  const stage = String(project.stage || "").trim();
  const rules = (Array.isArray(project.rules) ? project.rules : [])
    .map((r) => String(r || "").trim())
    .filter(Boolean);
  const head = `当前项目空间：${project.name || project.slug}（\`${project.slug}\`）${stage ? `｜阶段：${stage}` : ""}。项目产出请直接写入 \`projects/${project.slug}/\`。`;
  if (!rules.length) return head;
  return `${head}\n## 本项目活规矩（进入即生效）\n${rules.map((r) => `- ${r}`).join("\n")}`;
};

const decisionRule = "co decide 由 CEO 提交，其他岗位沿原单报上级。";
const roster = (reports) => reports.map((r) =>
  `- ${r.id}（${r.name}，Tier ${r.tier}，${r.enabled === false ? "暂停" : "在岗"}${r.temporary ? "，临时" : ""}） ${r.title || ""}`.trimEnd()
).join("\n");
const orgView = (reports) => reports.length && `## 实时组织视图（动态注入）\n${roster(reports)}`;
function management(role, reports) {
  const ceo = role.id === "ceo";
  const t2 = !ceo && Number(role.tier) === 2;
  const staffed = t2 && reports.some(r => Number(r.tier) === 3 && r.enabled !== false);
  return {
    ceo, manager: ceo || t2,
    brief: t2 && [
      orgView(reports),
      staffed ? T2_DELEGATION : "当前没有在岗直属 T3，暂停岗位不可派。请在授权范围内自行完成。",
    ].filter(Boolean).join("\n"),
    delegation: ceo ? DELEGATION + CEO_DELEGATION : staffed && DELEGATION,
  };
}
const rootRule = (paths) => paths?.companyDir ? `禁止在共享根创建或改写 \`${sharedAgentsPath(paths)}\`。临时交接留在任务目录。` : "";

// Remove the greeting before taking the first non-empty line. A later
// title change must not reinterpret a saved summary as a new greeting.
export function sessionSummary(text, ownerTitle = DEFAULT_OWNER_TITLE) {
  let body = String(text || "").trim();
  // Only ignore leading Markdown decoration. Punctuation inside a name is significant.
  const line = body.startsWith(ownerTitle) ? body : body.replace(/^(?:#{1,6}\s+|[*`]+)+/, "");
  if (line.startsWith(ownerTitle)) {
    const rest = line.slice(ownerTitle.length).replace(/^[*`]+/, "");
    if (/^[，,：:]/.test(rest)) body = rest.slice(1);
  }
  return body.replace(/[*`#]/g, "").trim().split(/\r?\n/, 1)[0].trim().slice(0, 80);
}

export function formatSiblingSessionsSection(otherSessions = [], maxSlots = 4) {
  const list = (Array.isArray(otherSessions) ? otherSessions : []).slice(0, 5);
  if (!list.length) return "";
  const cap = Math.max(list.length, Number(maxSlots) || 4);
  const lines = list.map((s) => {
    // Previous installations only used the default owner title.
    let summary = s.lastSummary || "";
    if (!s.summaryNormalized) {
      summary = summary === "老板直连已完成" ? "直连会话已完成" : summary.replace(/^老板[，,：:]\s*/, "");
    }
    const parts = [
      s.id,
      clip(s.title || "未命名话题", 24),
      s.status || "idle",
      s.cwd ? `目录:${clip(s.cwd, 32)}` : "",
      s.locks?.length ? `锁:${s.locks.join(",")}` : "",
      summary ? `最新:${clip(summary, 40)}` : "",
    ].filter(Boolean);
    return `- ${parts.join(" | ")}`;
  });
  return [
    `[本人其他活跃会话 (${list.length}/${cap})]`,
    ...lines,
    "（仅作态势感知，勿臆测其他会话细节；确需交叉核对请查对应任务目录或 co mem search）",
  ].join("\n");
}

export function formatElapsedCompact(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec ? `${min}m${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin ? `${hr}h${remMin}m` : `${hr}h`;
}

export function formatActiveSubtasksSection(activeSubtasks = []) {
  const list = Array.isArray(activeSubtasks) ? activeSubtasks : [];
  if (!list.length) return "";
  const lines = list.map((t) => {
    const indent = "  ".repeat(Math.min(4, Math.max(0, Number(t.treeDepth || 0))));
    const elapsed = formatElapsedCompact(t.elapsedMs ?? (Number(t.elapsedSec || 0) * 1000));
    const statusLabel = t.status === "queued" ? `queued · 等待 ${elapsed}` : `${t.status} · 已运行 ${elapsed}`;
    return `${indent}- ${t.id} | ${t.assignedTo || t.assigned_to} | ${clip(t.title || "未命名任务", 40)} | ${statusLabel}`;
  });
  return [
    `[名下在途子任务 (${list.length})]`,
    ...lines,
    "（查明细用 `co task children`，不再需要时用 `co abort --children` 或 `co abort <岗位> --task <taskId>` 立即止损）",
  ].join("\n");
}

export function buildResumeRoleAnchor({
  role, directReports = [], project = null, cwd = "", contextDelta = null, paths, companyConfig = null, otherSessions = [],
  activeSubtasks = [],
  ownerFacing = false, policy = loadCompanyPromptPolicy({ companyConfig, paths }),
}) {
  const { manager, delegation } = management(role, directReports);
  const t2NoT3 = role.id !== "ceo" && Number(role.tier) === 2 &&
    !directReports.some(r => Number(r.tier) === 3 && r.enabled !== false);
  const docs = roleDocs(role);
  const refs = role.domainRefs?.map(({ label, path: p }) => `${label}(${p})`).join(" | ");
  const siblingSection = formatSiblingSessionsSection(otherSessions, Math.max(role?.maxConcurrency || 1, 4));
  const activeSubtasksSection = formatActiveSubtasksSection(activeSubtasks);
  return [
    `[当前身份: ${role.id} (${role.name}, T${role.tier}) | 当前目录: ${cwd}]`,
    projectHint(project),
    audienceRule(ownerFacing, policy.ownerTitle),
    orgView(directReports),
    t2NoT3 && "当前没有在岗直属 T3，暂停岗位不可派。请在授权范围内自行完成。",
    rootRule(paths),
    paths && role.id !== "ceo" && ASK_RULE,
    delegation && RESUME_DELEGATION_SHORT,
    role.id === "ceo" && CEO_NO_ASK_ANCHOR,
    refs && `[部门核心参考: ${refs}]`,
    siblingSection,
    activeSubtasksSection,
    contextDelta && [
      `[上下文变更提示] 岗位规则或知识指纹由 ${contextDelta.prevHash} 变为 ${contextDelta.nextHash}（仅变化当轮提示一次）。`,
      docs.trim() && `当前岗位说明 (AGENTS.md)：\n${docs}`,
      manager && policy.writingRule,
      manager && policy.autonomyRule,
      manager && decisionRule,
      policy.filePolicy && `## 公司补充规范\n${policy.filePolicy}`,
      policy.extraAll,
      manager && policy.extraManager,
      role.id === "ceo" && policy.extraCeo,
      `以上述当前规则为准。按需查阅 ${contextDelta.indexPath || "memory/INDEX.md"} 或用 \`co mem search "<关键词>"\` 检索。`,
    ].filter(Boolean).join("\n"),
  ].filter(Boolean).join("\n");
}

export function buildRoleSystemPrompt({
  role, companyConfig = {}, pendingDecisions = [],
  memoryIndexText = "", skillsIndexText, directReports = [], project = null, paths, cwd, unreadInboxCount = 0, otherSessions = [],
  activeSubtasks = [],
  ownerFacing = false, policy = loadCompanyPromptPolicy({ companyConfig, paths }),
}) {
  const { ceo, manager, brief, delegation } = management(role, directReports);
  const auth = getAuthorityForRole(role);
  const docs = roleDocs(role);
  const { effectiveMaxChars: reportMaxChars, effectiveMaxLines: reportMaxLines } = resolveReportLimits(companyConfig);
  const commands = [
    "co org/task 查状态，co ask --async 协作，co mem search/log 查记忆，co doc-lint 验收人读稿。",
    !ceo && ASK_RULE,
    delegation && `co delegate/batch 附 --ref-file、--verify；co review 独审；co task children 查名下子任务，co abort --children / --task 级联止损；co session new 重开下属会话。
${STEER_RULE}`,
    manager && "co schedule 自定时回检，co inbox 核销，co role reset 后用 co org 核验。",
    auth.canManageOrg && `co role hire/update/delete 管编制${ceo ? "" : `（tier: 3、reportsTo: "${role.id}"）`}。`,
    ceo && `仅真正需要决策者拍板的重大改动才用 co decide（用人话讲清前因后果、选项差异与风险，禁堆哈希/路径）；最终答复直接写出正文自动回传，中途进展才用 co report --progress（给${policy.ownerTitle}说大白话主干结论与动作，底层细节留原件链接，硬上限 ${reportMaxChars} 字/${reportMaxLines} 行）。`,
    auth.canGitPush && "co sync 可做双仓同步，co self-upgrade 按权限门禁。",
    "参数查 co <命令> --help。",
  ].filter(Boolean).join("\n");
  return [
    `你是 ${companyConfig?.name || "Agent Company"} 的员工：${role.name}（\`${role.id}\`，Tier ${role.tier}，${role.title || "专员"}）。`,
    `汇报对象：${role.reportsTo === "owner" ? policy.ownerTitle : `\`${role.reportsTo}\``}。`,
    audienceRule(ownerFacing, policy.ownerTitle), brief, policy.writingRule, rootRule(paths),
    paths?.codeDir && paths?.companyDir && `代码仓 \`${paths.codeDir}\` 与公司本体 \`${paths.companyDir}\` 分离。回滚不得改动公司记忆。`,
    "## 职级授权边界",
    `${auth.label}。Git push ${auth.canGitPush ? "允许" : "交上级"}，远程基础设施 ${auth.canOperateRemoteInfra ? "按授权执行" : "交上级"}。组织编制：${ceo ? "CEO 全局自治，事后报备" : auth.canManageOrg ? "仅限自主增删改直属 Tier 3 岗位" : "无授权"}。`,
    docs.trim() && `## 岗位说明 (AGENTS.md)\n${isCwdCoveredByRoleAgents(role, cwd)
      ? `当前工作目录原生加载 \`${role.agentsPath}\`，以该文件为准。` : docs}`,
    policy.filePolicy && `## 公司补充规范\n${policy.filePolicy}`,
    policy.extraAll,
    manager && policy.extraManager,
    ceo && policy.extraCeo,
    role.domainRefs?.length && `## 本部门核心参考锚点（动手前核原件）\n${role.domainRefs.map(({ label, path: p }) => `- **${label}**: \`${p}\``).join("\n")}`,
    role.guardrails?.forbiddenActions?.length && `## 额外禁止事项\n${role.guardrails.forbiddenActions.map((x) => `- ${x}`).join("\n")}`,
    manager && `## 自主权与审批边界\n${policy.autonomyRule}\n${decisionRule}`,
    delegation && [
      "## 管理者强制 Review 与调度止损规范", delegation,
      "强制 Review 门槛：抽检真实 diff、原始日志或回执，严禁只看摘要直接放行。竞速用 first_hit，流式用 each_done，异步不阻塞。",
    ].join("\n"),
    "## 公司协作命令 co", commands,
    skillsIndexText ?? loadPromptSkillsIndex(paths?.companyDir),
    '项目原件见公司 projects/，知识地图见 memory/INDEX.md（co mem search "<关键词>" 检索）。',
    memoryIndexText && `## Agent 内部知识地图（只读指针）\n${memoryIndexText}`,
    `本次启动目录：\`${cwd || companyConfig?.defaultCwd || process.cwd()}\`。`,
    projectHint(project),
    !brief && orgView(directReports),
    ceo && pendingDecisions.length && `当前待${policy.ownerTitle}确认事项 (${pendingDecisions.length})：${pendingDecisions.map((d) => `${d.id} ${d.title}`).join(" | ")}`,
    ceo && unreadInboxCount > 0 && `CEO 收件箱有 ${unreadInboxCount} 条未读。`,
    formatSiblingSessionsSection(otherSessions, Math.max(role?.maxConcurrency || 1, 4)),
    formatActiveSubtasksSection(activeSubtasks),
  ].filter(Boolean).join("\n");
}
