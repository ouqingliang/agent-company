import { recordActivity, recordRequest, recordReply } from "./chat-activity.mjs";
import { deliverFeishuReplyIfBound, getFeishuReplyTarget } from "./feishu-reply.mjs";
import { execFile } from "node:child_process";
import { resolveCompanyWorkDir } from "../config/company-config.mjs";
import { defaultRoleSessionId } from "../storage/database.mjs";
import fs from "node:fs";
import path from "node:path";
import { resolveAllowedWorkspaceFile } from "./file-guard.mjs";
import { assertValidWorkingDir } from "../execution/adapters/process-utils.mjs";
import { loadOnDemandSkillContext } from "../execution/skills-loader.mjs";
import { BARRIER_STATUS, EMPLOYEE_STATUS, INBOX_PRIORITY, TASK_STATUS } from "../domain/types.mjs";

const STRIPPED_VERIFY_ENV = [
  "AGENT_COMPANY_DEPTH",
  "AGENT_COMPANY_TASK_ID",
  "AGENT_COMPANY_SESSION_ID",
  "AGENT_COMPANY_OBJECTIVE_ID",
  "AGENT_COMPANY_CALLER_ROLE",
  "AGENT_COMPANY_WORKER_TOKEN",
  "AGENT_COMPANY_AUTH_TOKEN",
];

export function normalizeResourceLocks(...inputs) {
  const out = [];
  for (const val of inputs) {
    if (!val) continue;
    const arr = Array.isArray(val) ? val : [val];
    for (const item of arr) {
      if (typeof item !== "string") continue;
      for (const part of item.split(",")) {
        const clean = part.trim();
        if (clean) out.push(clean);
      }
    }
  }
  return [...new Set(out)];
}

export function delegationSoftTimeout(options, defaults = {}) {
  const duration = options.softTimeoutSec ?? options.softTimeout ?? defaults.softTimeoutSec ?? defaults.softTimeout
    ?? options.timeoutSec ?? options.timeout ?? defaults.timeoutSec ?? defaults.timeout;
  return duration === "" ? undefined : duration;
}

export function runVerifyCommand(cmd, cwd, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const cleanEnv = { ...process.env };
    for (const k of STRIPPED_VERIFY_ENV) delete cleanEnv[k];
    execFile(
      "/bin/sh",
      ["-c", String(cmd || "")],
      { cwd: cwd || process.cwd(), env: cleanEnv, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const combined = [stdout || "", stderr || ""].filter(Boolean).join("\n").trim();
        const omittedChars = combined.length > 4000 ? combined.length - 4000 : 0;
        const clipped = omittedChars > 0 ? combined.slice(-4000) : combined;
        if (!err) {
          resolve({ ok: true, code: 0, output: clipped, ...(omittedChars ? { omittedChars } : {}) });
          return;
        }
        const code = typeof err.code === "number" ? err.code : 1;
        resolve({
          ok: false,
          code,
          output: clipped || err.message || `Command exited with code ${code}`,
          ...(omittedChars ? { omittedChars } : {}),
        });
      }
    );
  });
}

export function collectChangedFilesReceipt(cwd) {
  return new Promise((resolve) => {
    execFile("git", ["status", "--short"], { cwd: cwd || process.cwd(), timeout: 3000 }, (err, stdout) => {
      if (err || !stdout) return resolve("");
      const trimmed = String(stdout).trim();
      resolve(trimmed.length > 350 ? trimmed.slice(0, 349) + "…" : trimmed);
    });
  });
}

async function finalizeWithVerify(
  orch,
  {
    childTask,
    out,
    fromRole,
    toRole,
    targetSessionId = null,
    resourceLocks = [],
    cwd,
    depth,
    suppressCeoWake,
    verifyCmd,
    softTimeoutSec,
    inheritCwdLock = false,
  }
) {
  const cleanVerify = String(verifyCmd || "").trim();
  if (!cleanVerify) return out;

  const role = orch.registry.get(toRole);
  const liveCfg = orch.configStore.loadConfig();
  const effectiveCwd = cwd || role?.defaultDir || resolveCompanyWorkDir(orch.paths.companyDir, liveCfg.defaultCwd) || process.cwd();

  let verifyRes = await runVerifyCommand(cleanVerify, effectiveCwd);
  let verifyRetries = 0;
  let finalOut = out;

  if (!verifyRes.ok) {
    verifyRetries = 1;
    orch.db.addRunEvent(out.runId, toRole, "verify_retry", `验收未通过 (exit=${verifyRes.code})，同会话自动打回重试 1 次`);
    const retryPrompt = `[VERIFY_RETRY]\n你的交付未能通过显式验收命令 \`${cleanVerify}\`（exit=${verifyRes.code}）：\n\`\`\`\n${verifyRes.output}\n\`\`\`\n原任务要求：${childTask.description}\n请立即就地修复并确保 \`${cleanVerify}\` 返回 0（仅此 1 次自动打回机会）。`;
    finalOut = await orch.executeRoleRun({
      roleId: toRole,
      sessionId: targetSessionId,
      resourceLocks,
      prompt: retryPrompt,
      taskId: childTask.id,
      triggerType: "delegation_verify_retry",
      cwd,
      newSession: false,
      stateless: false,
      resetBy: fromRole,
      depth: depth + 1,
      suppressCeoWake,
      softTimeoutSec,
      notifyRole: fromRole,
      skipMarkTaskDone: true,
      inheritCwdLock,
    });
    verifyRes = await runVerifyCommand(cleanVerify, effectiveCwd);
  }

  if (!verifyRes.ok) {
    const rawOutput = String(verifyRes.output ?? "");
    const omitted = Number(verifyRes.omittedChars || 0) || Math.max(0, rawOutput.length - 4000);
    const outputTail = omitted > 0
      ? `…（已省略前 ${omitted} 字）…\n${rawOutput.slice(-4000)}`
      : rawOutput;
    const errMsg = `显式验收失败 (cmd=${cleanVerify}, exit=${verifyRes.code}): ${outputTail}`;
    orch.db.addRunEvent(finalOut.runId, toRole, "verify_failed", errMsg);
    orch.db.updateTask(childTask.id, {
      status: TASK_STATUS.FAILED,
      resultSummary: errMsg.slice(0, 1200),
      artifacts: {
        verifyCmd: cleanVerify,
        verifyPassed: false,
        verifyRetries,
        exitCode: verifyRes.code,
      },
    });
    orch.broadcast("task_updated", orch.db.getTask(childTask.id));
    orch.abortChildTasks({
      parentTaskId: childTask.id,
      requestedBy: "system",
      reason: `父任务 ${childTask.id} 验收失败，自动级联止损子任务`,
      excludeTaskIds: [childTask.id],
    });
    throw new Error(errMsg);
  }

  orch.db.addRunEvent(finalOut.runId, toRole, "verify_pass", `验收通过: ${cleanVerify}`);
  const changedFiles = await collectChangedFilesReceipt(effectiveCwd);
  const receiptNote = `\n\n[验收通过${verifyRetries ? " (重试后)" : ""} | 变更文件: ${changedFiles || "无改动"}]`;
  const finalText = `${finalOut.text || ""}${receiptNote}`;
  orch.db.updateTask(childTask.id, {
    status: TASK_STATUS.DONE,
    resultSummary: finalText.slice(0, 1200),
    artifacts: {
      verifyCmd: cleanVerify,
      verifyPassed: true,
      verifyRetries,
      changedFiles,
    },
  });
  orch.broadcast("task_updated", orch.db.getTask(childTask.id));
  orch._checkOrphanSubtasksOnDone?.({ taskId: childTask.id, roleId: toRole, runId: finalOut.runId, ownerFacing: false });
  return { ...finalOut, text: finalText };
}

export function validateDelegationPermission(orch, fromRole, toRole, { allowSelf = false } = {}) {
  const target = orch.registry.get(toRole);
  if (!target) throw Object.assign(new Error(`目标岗位不存在: ${toRole}`), { status: 400 });
  if (fromRole === toRole) {
    if (allowSelf && Number(target.tier ?? 3) <= 2) return target;
    throw Object.assign(new Error("权限不足：仅管理岗可通过定时单自派"), { status: 403 });
  }
  if (fromRole !== "owner" && fromRole !== "ceo" && target.reportsTo !== fromRole) {
    throw new Error(`越级派单拦截：${toRole} 不是 ${fromRole} 的直接下属（如需跨部门协作请用 co ask）`);
  }
  return target;
}

export function validateNotifyRole({ fromRole, toRole, notifyRole, registry }) {
  if (notifyRole === undefined || notifyRole === null || notifyRole === "") return "";
  if (typeof notifyRole !== "string" || !notifyRole.trim()) {
    throw Object.assign(new Error("notifyRole 必须为非空岗位 ID"), { status: 400 });
  }
  const clean = notifyRole.trim();
  if (!registry.get(clean)) {
    throw Object.assign(new Error(`通知目标岗位不存在: ${clean}`), { status: 400 });
  }
  if (clean === toRole) {
    throw Object.assign(new Error(`notifyRole 不能等于目标岗位 toRole (${toRole})`), { status: 400 });
  }
  if (fromRole !== "owner" && fromRole !== "ceo") {
    const callerRoleObj = registry.get(fromRole);
    if (clean !== fromRole && clean !== callerRoleObj?.reportsTo) {
      throw Object.assign(new Error(`越权拦截：${fromRole} 仅可通知本人或直属上级，无权指定 ${clean}`), { status: 403 });
    }
  }
  return clean;
}

export function splitStringList(value, label, literalPaths = false) {
  const entries = Array.isArray(value) ? value : [value];
  if (entries.some((s) => typeof s !== "string")) {
    throw Object.assign(new Error(`${label} 必须为字符串或字符串数组`), { status: 400 });
  }
  const parts = entries.flatMap((s) => literalPaths && !s.includes(",") ? [s] : s.split(",").map((part) => part.trim()));
  if (parts.some((s) => !s.trim())) throw Object.assign(new Error(`${label} 含空项`), { status: 400 });
  return [...new Set(parts)];
}

export function resolveDelegationCwd(rawCwd, callerCwd) {
  const dir = typeof rawCwd === "string" && rawCwd.trim();
  if (dir && callerCwd && !path.isAbsolute(dir)) {
    if (typeof callerCwd !== "string") throw Object.assign(new Error("调用端目录必须为字符串"), { status: 400 });
    return path.resolve(callerCwd, dir);
  }
  return rawCwd ?? null;
}

export function validateDelegationCwd(cwd, { role, triggerType = "delegation" } = {}) {
  if (cwd == null) return null;
  try {
    return assertValidWorkingDir(cwd, { role, runtime: role?.runtime, triggerType });
  } catch (err) {
    if (err.code === "INVALID_CWD") err.status = 400;
    throw err;
  }
}

export function loadRefFileAnchors(refFiles = [], {
  cwd = null,
  fallbackCwd = null,
  paths = null,
  companyConfig = null,
  sectionTitle = "## 原始参考锚点（--ref-file，严禁偏离原分支不变量或臆测）",
  maxFiles = 10,
  perFileBytes = 64 * 1024,
  totalBytes = 192 * 1024,
} = {}) {
  const sections = new Map();
  const truncatedFiles = [];
  let remaining = totalBytes;
  for (const file of splitStringList(refFiles, "文件列表", true)) {
    const checked = resolveAllowedWorkspaceFile(file, { cwd: cwd || fallbackCwd, paths, companyConfig });
    if (!checked.ok) {
      throw Object.assign(new Error(`无法读取原始文件 ${file}：${checked.error}`), { status: checked.status === 404 ? 400 : checked.status });
    }
    const absolute = checked.realTarget;
    try {
      if (sections.has(absolute)) continue;
      if (sections.size >= maxFiles) throw new Error(`最多允许 ${maxFiles} 个文件`);
      // O_NONBLOCK also lets us reject a FIFO without waiting for a writer.
      const fd = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.dev !== checked.stat.dev || stat.ino !== checked.stat.ino) throw new Error("文件在读取前已变更");
        const buf = Buffer.alloc(Math.min(stat.size, perFileBytes, remaining));
        const read = fs.readSync(fd, buf, 0, buf.length, 0);
        remaining -= read;
        const body = new TextDecoder().decode(buf.subarray(0, read), { stream: read < stat.size });
        const clipped = read < stat.size ? `（已截取前 ${read}/${stat.size} 字节）` : "";
        if (read < stat.size) truncatedFiles.push({ path: absolute, read, size: stat.size });
        sections.set(absolute, `### ${absolute}${clipped}\n${body}`);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      throw Object.assign(new Error(`无法读取原始文件 ${file}：${err.message}`), { status: 400 });
    }
  }
  const warning = truncatedFiles.length
    ? `> 截断告警：${truncatedFiles.length} 个文件未完整内联（${truncatedFiles.map((f) => `${f.path}: ${f.read}/${f.size} 字节`).join("；")}）。请勿视为完整原件，需按切片补传或只读查证原文件。`
    : "";
  return sections.size ? [sectionTitle, warning, ...sections.values()].filter(Boolean).join("\n\n") : "";
}

const TIER_INSTRUCTIONS = {
  fast: "【验收档位: fast（探索快验）】仅核验核心正确性与目标切片收益；禁止因非目标极端形状或假想异常打回；最多打回 1 轮。",
  milestone: "【验收档位: milestone（阶段闭环）】执行完整切片与精度/回滚终审；严守审计三把锁（仅 P0/P1 阻断、P2 记账放行、最多打回 2 轮、第 3 轮交上级/CEO 裁决、复审锁死范围）；性能类闭环须过 perf-receipt-check 门禁。",
};

export function normalizeTaskTier(tier) {
  if (tier == null || tier === "") return "";
  const key = typeof tier === "string" && tier.trim().toLowerCase();
  if (Object.hasOwn(TIER_INSTRUCTIONS, key)) return key;
  throw Object.assign(new Error("tier 仅支持 fast 或 milestone"), { status: 400 });
}

export function formatTierInstruction(tier) {
  return TIER_INSTRUCTIONS[normalizeTaskTier(tier)] || "";
}

export function buildDelegationPrompt({
  fromRole, title, description, cwd, callerCwd, barrierId = null, prompt, refFiles, paths, companyConfig,
  refAnchors = loadRefFileAnchors(refFiles, { cwd, fallbackCwd: callerCwd, paths, companyConfig }),
  actionTags = [],
  tier, skillContext,
}) {
  const request = prompt ?? `来自 \`${fromRole}\` 的任务：\n标题：${title}\n${barrierId ? `所属并行批次：\`${barrierId}\`\n` : ""}详情：${description}\n${
    cwd ? `指定目录：${cwd}\n` : ""
  }\n请按分工对结果负责，用事实或 diff 简明汇报。`;
  const resolvedSkillContext =
    skillContext !== undefined
      ? skillContext
      : paths?.companyDir
      ? loadOnDemandSkillContext(paths.companyDir, {
          text: [title, description, prompt].filter(Boolean).join("\n"),
          actionTags,
        }).promptSection
      : "";
  return [formatTierInstruction(tier), request, refAnchors, resolvedSkillContext].filter(Boolean).join("\n\n");
}

async function withReply(orch, task, action, run) {
  let out;
  try {
    out = await run();
  } catch (error) {
    recordReply(orch, task, "failed", error.message);
    throw error;
  }
  recordReply(orch, task, action, out.text);
  return out;
}

export async function delegateTask(
  orch,
  {
    fromRole,
    toRole,
    title,
    description,
    cwd: rawCwd,
    dir,
    callerCwd = null,
    callerSessionId = null,
    targetSessionId = null,
    session = null,
    newTopic = "",
    resourceLocks = [],
    locks = [],
    lock = [],
    newSession = false,
    parentTaskId = null,
    depth = 0,
    async: isAsync = false,
    wakeCaller = false,
    independent = false,
    notifyRole = null,
    notifySessionId = null,
    barrierId = null,
    verifyCmd = "",
    refFiles = [],
    tier,
    actionTags = [],
    ...timeouts
  },
  permission
) {
  const targetRole = validateDelegationPermission(orch, fromRole, toRole, permission);
  const validatedNotifyRole = validateNotifyRole({ fromRole, toRole, notifyRole, registry: orch.registry }) || null;
  tier = normalizeTaskTier(tier);
  const softTimeoutSec = delegationSoftTimeout(timeouts);
  if (typeof description !== "string" || !description.trim()) {
    throw Object.assign(new Error("派单任务描述不能为空"), { status: 400 });
  }

  let resolvedCallerSessionId = callerSessionId || null;
  if (barrierId) {
    const barrier = orch.db.getBarrier(barrierId);
    if (!barrier) throw new Error(`Barrier 不存在: ${barrierId}`);
    if (fromRole !== "owner" && barrier.caller_role !== fromRole) {
      throw new Error(`权限不足：${fromRole} 不能向 ${barrier.caller_role} 的 Barrier 追加任务`);
    }
    if (![BARRIER_STATUS.COLLECTING, BARRIER_STATUS.WAITING].includes(barrier.status)) {
      throw new Error(`Barrier ${barrierId} 当前状态为 ${barrier.status}，无法追加新任务`);
    }
    if (!resolvedCallerSessionId && barrier.caller_session_id) resolvedCallerSessionId = barrier.caller_session_id;
    isAsync = true;
    wakeCaller = false;
  }

  if (!isAsync && !resolvedCallerSessionId && fromRole && fromRole !== "owner") {
    resolvedCallerSessionId = defaultRoleSessionId(fromRole);
  }
  const cwd = validateDelegationCwd(resolveDelegationCwd(rawCwd ?? dir, callerCwd), { role: targetRole });
  const cleanVerifyCmd = String(verifyCmd || "").trim();
  const normalizedLocks = normalizeResourceLocks(resourceLocks, locks, lock);
  const refAnchors = loadRefFileAnchors(refFiles, { cwd, fallbackCwd: callerCwd, paths: orch.paths, companyConfig: orch.configStore?.loadConfig?.() });
  const resolvedTargetSessionId = orch.resolveTargetSessionForDelegation({
    fromRole,
    toRole,
    callerSessionId: resolvedCallerSessionId,
    targetSessionId: targetSessionId || session || null,
    newTopic,
    title: title || description.slice(0, 50),
    cwd: cwd || "",
    resourceLocks: normalizedLocks,
  });
  const childTask = orch.db.createTask({
    id: orch._uid("task"),
    parentId: parentTaskId || null,
    barrierId: barrierId || null,
    title: title || description.slice(0, 50),
    description,
    createdBy: fromRole,
    assignedTo: toRole,
    depth: depth + 1,
    verifyCmd: cleanVerifyCmd,
    callerSessionId: resolvedCallerSessionId,
    targetSessionId: resolvedTargetSessionId,
    resourceLocks: normalizedLocks,
    independent: Boolean(independent),
    expectsCallback: Boolean(isAsync && (wakeCaller || barrierId)),
  });
  recordRequest(orch, childTask, barrierId ? "batch" : isAsync ? "delegate_async" : "delegate");
  orch.broadcast("task_updated", childTask);
  if (barrierId) {
    orch.broadcast("barrier_updated", orch.db.getBarrier(barrierId));
  }

  if (!isAsync) {
    const out = await withReply(orch, childTask, "reply", async () => {
      const initial = await orch.executeRoleRun({
        roleId: toRole,
        sessionId: resolvedTargetSessionId,
        resourceLocks: normalizedLocks,
        prompt: orch._buildDelegationPrompt({
          fromRole,
          title: childTask.title,
          description,
          cwd,
          barrierId,
          refAnchors,
          tier,
          actionTags,
        }),
        taskId: childTask.id,
        triggerType: "delegation",
        cwd,
        newSession,
        resetBy: fromRole,
        depth: depth + 1,
        softTimeoutSec,
        notifyRole: fromRole,
        skipMarkTaskDone: Boolean(cleanVerifyCmd),
        inheritCwdLock: true,
      });
      return finalizeWithVerify(orch, {
        childTask,
        out: initial,
        fromRole,
        toRole,
        targetSessionId: resolvedTargetSessionId,
        resourceLocks: normalizedLocks,
        cwd,
        depth,
        suppressCeoWake: false,
        verifyCmd: cleanVerifyCmd,
        softTimeoutSec,
        inheritCwdLock: true,
      });
    });
    return { taskId: childTask.id, sessionId: out.sessionId, targetSessionId: resolvedTargetSessionId, text: out.text };
  }

  startAsyncDelegation(orch, {
    fromRole,
    toRole,
    childTask,
    targetSessionId: resolvedTargetSessionId,
    resourceLocks: normalizedLocks,
    tier,
    refAnchors,
    cwd,
    newSession,
    depth,
    wakeCaller,
    notifyRole: validatedNotifyRole,
    notifySessionId: notifySessionId || null,
    barrierId,
    softTimeoutSec,
    verifyCmd: cleanVerifyCmd,
    actionTags,
  });

  return {
    ok: true,
    async: true,
    taskId: childTask.id,
    barrierId: barrierId || null,
    targetSessionId: resolvedTargetSessionId,
    toRole,
    status: TASK_STATUS.QUEUED,
  };
}

export function startAsyncDelegation(
  orch,
  {
    fromRole,
    toRole,
    childTask,
    targetSessionId = null,
    resourceLocks = [],
    cwd,
    callerCwd,
    newSession,
    depth,
    wakeCaller,
    notifyRole = null,
    notifySessionId = null,
    barrierId = null,
    softTimeoutSec = undefined,
    verifyCmd = "",
    refFiles,
    refAnchors,
    tier,
    actionTags = [],
    prompt: basePrompt,
  }
) {
  const resolvedTargetSessionId = targetSessionId || childTask?.target_session_id || null;
  const resolvedLocks = normalizeResourceLocks(resourceLocks);
  const prompt = orch._buildDelegationPrompt({
    fromRole, title: childTask.title, description: childTask.description, cwd, barrierId,
    prompt: basePrompt, refFiles, refAnchors, callerCwd, tier, actionTags,
  });
  const cleanVerifyCmd = String(verifyCmd || childTask?.verify_cmd || "").trim();
  const asyncExecId = orch._registerActiveExecution({
    roleId: toRole,
    sessionId: resolvedTargetSessionId,
    taskId: childTask.id,
    triggerType: barrierId ? "delegation_barrier" : "delegation_async",
  });
  const wakeTarget = String(notifyRole || "").trim() || fromRole;
  const willWake = () => !barrierId && wakeCaller && !orch.isDraining() && wakeTarget &&
    wakeTarget !== "owner" && wakeTarget !== toRole && orch.registry.get(wakeTarget);
  const suppressCeoWake = (fromRole === "ceo" || wakeTarget === "ceo") && Boolean(barrierId || wakeCaller);

  (async () => {
    try {
      if (orch.db.getTask(childTask.id)?.status === TASK_STATUS.FAILED) {
        return;
      }
      let out = await orch.executeRoleRun({
        roleId: toRole,
        sessionId: resolvedTargetSessionId,
        resourceLocks: resolvedLocks,
        prompt,
        taskId: childTask.id,
        triggerType: "delegation",
        cwd,
        newSession,
        resetBy: fromRole,
        depth: depth + 1,
        suppressCeoWake,
        softTimeoutSec,
        notifyRole: wakeTarget,
        skipMarkTaskDone: Boolean(cleanVerifyCmd),
      });
      if (out?.skippedCancelled || out?.skippedDeletedRole || out?.skippedSuperseded) {
        return;
      }
      out = await finalizeWithVerify(orch, {
        childTask,
        out,
        fromRole,
        toRole,
        targetSessionId: resolvedTargetSessionId,
        resourceLocks: resolvedLocks,
        cwd,
        depth,
        suppressCeoWake,
        verifyCmd: cleanVerifyCmd,
        softTimeoutSec,
      });

      const hasUrgent = out.urgentActions && out.urgentActions.length > 0;
      const shouldWake = willWake();
      const shouldNotifyCeoInbox =
        hasUrgent ||
        fromRole === "owner" ||
        (((fromRole === "ceo" && fromRole !== toRole) || (wakeTarget === "ceo" && wakeTarget !== toRole)) &&
          !barrierId &&
          !shouldWake);
      let inboxItem = null;
      if (shouldNotifyCeoInbox) {
        const priority = hasUrgent ? INBOX_PRIORITY.URGENT : INBOX_PRIORITY.ROUTINE;
        inboxItem = orch.db.addCeoInboxItem({
          fromRole: toRole,
          taskId: childTask.id,
          priority,
          title: hasUrgent ? `[异步派单紧急] ${out.urgentActions[0].title}` : `[异步派单完成] ${childTask.title}`,
          summary: hasUrgent
            ? `${out.urgentActions[0].summary}\n\n${out.text}`
            : out.text || "(下属已完成，无文本输出)",
        });
        orch.broadcast("ceo_inbox_updated", inboxItem);
      }
      orch.broadcast("task_completed", {
        taskId: childTask.id,
        barrierId: barrierId || null,
        fromRole,
        toRole,
        title: childTask.title,
        status: TASK_STATUS.DONE,
        sessionId: out.sessionId,
        summary: (out.text || "").slice(0, 1200),
        inboxItemId: inboxItem ? inboxItem.id : null,
      });
      orch.broadcast("stats_updated", orch.getCombinedStats());

      const hasPendingChildren =
        Boolean(barrierId || shouldWake) &&
        hasPendingSubtasksForOrigin(orch, childTask.id, { roleId: toRole });

      if (hasPendingChildren) {
        // Still waiting on nested subtasks/batches; defer final reply until they settle.
        orch._markExecutionHandoff?.(asyncExecId);
        if (hasUrgent && inboxItem && !orch.isDraining()) {
          await orch.triageCeoUrgentItem(inboxItem);
        }
        return;
      }

      if (!shouldWake || wakeTarget !== fromRole) {
        recordReply(orch, childTask, barrierId ? "batch_reply" : "reply", out.text);
      }
      orch._markExecutionHandoff?.(asyncExecId);
      if (barrierId) {
        const evalRes = await orch._evaluateBarrier(barrierId, {
          settledTaskId: childTask.id,
          urgentAction: hasUrgent ? out.urgentActions[0] : null,
        });
        if (evalRes?.alreadyTriggered && hasUrgent && inboxItem && !orch.isDraining()) {
          await orch.triageCeoUrgentItem(inboxItem);
        }
      } else if (shouldWake) {
        await wakeDelegationCaller(orch, {
          callerRoleId: wakeTarget,
          sourceCallerRole: fromRole,
          notifySessionId,
          toRole,
          task: childTask,
          cwd,
          depth,
          status: TASK_STATUS.DONE,
          summary: hasUrgent
            ? `[紧急升级: ${out.urgentActions[0].title}]\n${inboxItem ? inboxItem.summary : out.text || ""}`
            : out.text || "(已完成)",
          inboxItemId: inboxItem ? inboxItem.id : null,
        });
      } else if (hasUrgent && inboxItem && !orch.isDraining()) {
        await orch.triageCeoUrgentItem(inboxItem);
      }
    } catch (err) {
      const latestTask = orch.db.getTask(childTask.id);
      // A targeted withdrawal already returned its receipt to this caller.
      // Keep task history, other recipients, real failures and final batch results.
      // A contributor to a batch need not be its progress recipient.
      const recipient = barrierId ? orch.db.getBarrier(barrierId)?.caller_role : wakeTarget;
      const selfCancelled = err?.code === "ABORTED" && Boolean(recipient) && err.cancelledBy === recipient;
      let failureInboxId = err?.ceoInboxItemId || null;
      if (latestTask && latestTask.status !== TASK_STATUS.FAILED) {
        orch.db.updateTask(childTask.id, { status: TASK_STATUS.FAILED, resultSummary: `Error: ${err.message}` });
        orch.broadcast("task_updated", orch.db.getTask(childTask.id));
      }
      orch.abortChildTasks?.({
        parentTaskId: childTask.id,
        requestedBy: err?.cancelledBy || "system",
        reason: `父任务 ${childTask.id} 失败，自动级联止损子任务`,
        excludeTaskIds: [childTask.id],
      });
      // Directory and breaker rejections bypass worker failure escalation.
      if (!selfCancelled && latestTask && !failureInboxId && (err?.code === "INVALID_CWD" ||
          latestTask.status !== TASK_STATUS.FAILED || !orch.db.listRunsByTask(childTask.id).length)) {
        const targetRole = orch.registry.get(toRole);
        const reportsToCeo = !targetRole || !targetRole.reportsTo || targetRole.reportsTo === "ceo" || targetRole.reportsTo === "owner";
        if (fromRole === "ceo" || wakeTarget === "ceo" || reportsToCeo) {
          const fallbackInbox = orch.db.addCeoInboxItem({
            fromRole: toRole,
            taskId: childTask.id,
            priority: INBOX_PRIORITY.ROUTINE,
            title: `⚠️ 异步派单失败: ${childTask.title}`,
            summary: `目标岗位 \`${toRole}\` 未能执行任务（${childTask.id}）。\n原因：${err.message}`,
          });
          failureInboxId = fallbackInbox.id;
          orch.broadcast("ceo_inbox_updated", fallbackInbox);
        }
      }
      orch.broadcast("task_completed", {
        taskId: childTask.id,
        barrierId: barrierId || null,
        fromRole,
        toRole,
        title: childTask.title,
        status: TASK_STATUS.FAILED,
        error: err.message,
        inboxItemId: failureInboxId,
      });
      orch.broadcast("stats_updated", orch.getCombinedStats());

      if (selfCancelled || !willWake() || wakeTarget !== fromRole || err.code === "INVALID_CWD") {
        recordReply(orch, childTask, "failed", err.message);
      }
      orch._markExecutionHandoff?.(asyncExecId);
      if (barrierId) {
        await orch._evaluateBarrier(barrierId, { settledTaskId: selfCancelled ? null : childTask.id });
      } else if (!selfCancelled && willWake()) {
        await wakeDelegationCaller(orch, {
          callerRoleId: wakeTarget,
          sourceCallerRole: fromRole,
          notifySessionId,
          toRole,
          task: childTask,
          cwd,
          depth,
          status: TASK_STATUS.FAILED,
          summary: `执行失败：${err.message}`,
          inboxItemId: failureInboxId,
          sourceError: err,
        });
      }
    } finally {
      orch._finishActiveExecution(asyncExecId);
    }
  })().catch((err) => {
    console.error(`[Async delegation ${childTask.id} error]`, err.message);
  });
}

const PENDING_BARRIER_STATUSES = new Set([
  BARRIER_STATUS.COLLECTING,
  BARRIER_STATUS.WAITING,
  BARRIER_STATUS.TRIGGERED,
]);
const TERMINAL_BARRIER_STATUSES = new Set([
  BARRIER_STATUS.TRIGGERED,
  BARRIER_STATUS.COMPLETED,
  BARRIER_STATUS.FAILED,
]);
export const TERMINAL_SUMMARY_PREFIX_RE = /^(?:已中止|已取消|已核销|已被批次最终聚合汇报覆盖|已被上级新方向打断覆盖)(?:[:：\s]|$)/;

export function isCallbackReviewTask(task) {
  if (!task) return false;
  const title = String(task.title || "");
  return (
    title.startsWith("[异步回推审阅]") ||
    title.startsWith("[流式审阅") ||
    title.startsWith("[批次聚合汇报]")
  );
}

export function resolveOriginTaskForTurn(orch, task, roleId) {
  let cur = task?.id ? orch.db.getTask(task.id) || task : task;
  const visited = new Set();
  for (let hop = 0; hop < 32 && cur; hop++) {
    if (cur.id) {
      if (visited.has(cur.id)) return null;
      visited.add(cur.id);
    }
    if (cur.assigned_to === roleId && !isCallbackReviewTask(cur)) {
      return cur;
    }
    cur = cur.parent_id ? orch.db.getTask(cur.parent_id) : null;
  }
  return null;
}

export function isEligibleOriginForReply(originTask, { roleId } = {}) {
  if (!originTask || !originTask.id) return false;
  if (isCallbackReviewTask(originTask)) return false;
  const caller = String(originTask.created_by || "").trim();
  if (!caller) return false;
  if (["owner", "scheduler", "system", "barrier"].includes(caller)) return false;
  if (caller === roleId || caller === originTask.assigned_to) return false;
  return Number(originTask.expects_callback) === 1;
}

export function hasPendingSubtasksForOrigin(
  orch,
  originTaskId,
  { roleId = null, excludeTaskIds = [], excludeBarrierIds = [] } = {}
) {
  if (!originTaskId) return false;
  const excludedTasks = new Set([originTaskId, ...excludeTaskIds].filter(Boolean));
  const excludedBarriers = new Set(excludeBarrierIds.filter(Boolean));
  const originTask = orch.db.getTask(originTaskId);
  const ownerRole = roleId || originTask?.assigned_to || null;

  const activeTaskIds = new Set();
  for (const exec of orch.activeExecutions?.values?.() || []) {
    if (exec?.taskId) activeTaskIds.add(exec.taskId);
  }

  const barrierCache = new Map();
  const getBarrierStatus = (bid) => {
    if (!bid) return null;
    if (!barrierCache.has(bid)) {
      barrierCache.set(bid, orch.db.getBarrier(bid)?.status || null);
    }
    return barrierCache.get(bid);
  };

  const visited = new Set([originTaskId]);
  const queue = [originTaskId];
  while (queue.length > 0 && visited.size <= 500) {
    const curId = queue.shift();
    if (typeof orch.db.listBarriersByParentTask === "function") {
      for (const b of orch.db.listBarriersByParentTask(curId)) {
        if (!excludedBarriers.has(b.id) && PENDING_BARRIER_STATUSES.has(b.status)) {
          return true;
        }
      }
    }
    for (const child of orch.db.listChildTasks(curId)) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      if (Number(child.independent) === 1 || child.created_by === "scheduler") continue;
      if (TERMINAL_SUMMARY_PREFIX_RE.test(String(child.result_summary || "").trim())) continue;

      const isReview = isCallbackReviewTask(child);
      const expectsCb = Number(child.expects_callback) === 1;
      const belongsToExcludedBarrier = Boolean(child.barrier_id && excludedBarriers.has(child.barrier_id));
      const inActiveBarrier = Boolean(
        child.barrier_id &&
        !belongsToExcludedBarrier &&
        PENDING_BARRIER_STATUSES.has(getBarrierStatus(child.barrier_id))
      );

      if (!excludedTasks.has(child.id) && !belongsToExcludedBarrier) {
        const isActiveStatus = child.status === TASK_STATUS.QUEUED || child.status === TASK_STATUS.RUNNING;
        if (isActiveStatus && (expectsCb || inActiveBarrier || (isReview && (!ownerRole || child.assigned_to === ownerRole)))) {
          return true;
        }
        if (!child.barrier_id && expectsCb && !child.upstream_reported_at && activeTaskIds.has(child.id)) {
          return true;
        }
      }

      if (isReview || expectsCb || Boolean(child.barrier_id)) {
        queue.push(child.id);
      }
    }
  }
  return false;
}

export async function deliverUnifiedReply(
  orch,
  {
    originTask,
    currentTaskId = null,
    roleId,
    status = TASK_STATUS.DONE,
    text = "",
    excludeTaskIds = [],
    excludeBarrierIds = [],
  }
) {
  const freshOrigin = originTask?.id ? orch.db.getTask(originTask.id) || originTask : null;
  if (!isEligibleOriginForReply(freshOrigin, { roleId })) {
    return { delivered: false, ineligible: true };
  }
  if (freshOrigin.upstream_reported_at) {
    return { delivered: false, duplicate: true };
  }
  const excluded = [freshOrigin.id, currentTaskId, ...excludeTaskIds].filter(Boolean);
  if (
    hasPendingSubtasksForOrigin(orch, freshOrigin.id, {
      roleId,
      excludeTaskIds: excluded,
      excludeBarrierIds,
    })
  ) {
    return { delivered: false, deferred: true };
  }

  const finalText = String(text || (status === TASK_STATUS.FAILED ? "执行失败" : "(已完成)")).trim();
  const claimed = orch.db.tryClaimUpstreamReport(freshOrigin.id);
  if (!claimed) {
    return { delivered: false, duplicate: true };
  }
  const nextStatus = status === TASK_STATUS.FAILED ? TASK_STATUS.FAILED : freshOrigin.status;
  const updated = orch.db.updateTask(freshOrigin.id, {
    status: nextStatus,
    resultSummary: finalText,
  });
  if (updated) orch.broadcast("task_updated", updated);
  const latestOrigin = updated || freshOrigin;

  if (latestOrigin.barrier_id) {
    recordReply(orch, latestOrigin, status === TASK_STATUS.FAILED ? "failed" : "batch_reply", finalText);
    await orch._evaluateBarrier(latestOrigin.barrier_id, { settledTaskId: latestOrigin.id });
    return { delivered: true, barrierId: latestOrigin.barrier_id, originTaskId: latestOrigin.id };
  }

  const callerRoleId = latestOrigin.created_by;
  if (!callerRoleId || callerRoleId === "owner" || callerRoleId === roleId || !orch.registry.get(callerRoleId)) {
    return { delivered: false, noRecipient: true };
  }

  await wakeDelegationCaller(orch, {
    callerRoleId,
    sourceCallerRole: callerRoleId,
    notifySessionId: latestOrigin.caller_session_id || null,
    toRole: roleId,
    task: latestOrigin,
    cwd: latestOrigin.cwd || null,
    depth: Math.max(0, Number(latestOrigin.depth || 1) - 1),
    status,
    summary: finalText,
    alreadyClaimed: true,
  });
  return { delivered: true, callerRoleId, originTaskId: latestOrigin.id };
}

function findStaleCallbackReason(orch, { task, alreadyClaimed = false }) {
  const latestTask = task?.id ? orch.db.getTask(task.id) : null;
  if (!alreadyClaimed && latestTask?.upstream_reported_at) {
    return `任务 ${latestTask.id} 已完成回传 (${latestTask.upstream_reported_at})`;
  }

  const parentId = latestTask?.parent_id || task?.parent_id || null;
  if (!parentId) return null;
  const parent = orch.db.getTask(parentId);
  if (!parent) return null;

  if (parent.barrier_id) {
    const barrier = orch.db.getBarrier(parent.barrier_id);
    if (barrier && TERMINAL_BARRIER_STATUSES.has(barrier.status)) {
      return `父任务所属批次 ${parent.barrier_id} 已进入终态 (${barrier.status})`;
    }
  }

  const taskTitle = String(latestTask?.title || task?.title || "");
  const isScheduledTask =
    taskTitle.startsWith("[定时派单]") || latestTask?.created_by === "scheduler" || task?.created_by === "scheduler";
  const parentIsReview = isCallbackReviewTask(parent);

  if (parent.status === TASK_STATUS.FAILED) {
    if (parentIsReview || isScheduledTask) return null;
    const cancelled = /^(?:已中止|已取消)|ABORTED/i.test(String(parent.result_summary || "").trim());
    return `父任务 ${parent.id} 已进入终态 (${cancelled ? "已中止取消" : "failed"})`;
  }

  if (TERMINAL_SUMMARY_PREFIX_RE.test(String(parent.result_summary || "").trim()) && !isScheduledTask) {
    return `父任务 ${parent.id} 已标记终结 (${String(parent.result_summary || "").trim().slice(0, 40)})`;
  }
  return null;
}

export async function wakeDelegationCaller(
  orch,
  { callerRoleId, sourceCallerRole = null, notifySessionId = null, toRole, task, cwd, depth, status, summary, inboxItemId, sourceError, alreadyClaimed = false }
) {
  let reviewTask;
  try {
    // Keep 's skip receipt when the original task itself could not start.
    if (sourceError?.code === "INVALID_CWD") throw sourceError;
    const staleReason = findStaleCallbackReason(orch, { task, alreadyClaimed });
    if (staleReason) {
      const note = `拦截过时异步回推（未唤醒 ${callerRoleId}）：${staleReason}`;
      const [run] = task?.id ? orch.db.listRunsByTask(task.id) : [];
      if (run) {
        orch.db.addRunEvent(run.id, toRole, "callback_skipped", note, {
          callerRoleId,
          taskId: task?.id || null,
          parentId: task?.parent_id || null,
          reason: staleReason,
        });
      } else if (task?.id) {
        const latest = orch.db.getTask(task.id);
        if (latest) {
          const updated = orch.db.updateTask(task.id, {
            resultSummary: [latest.result_summary, note].filter(Boolean).join("\n").slice(0, 1200),
          });
          if (updated) orch.broadcast("task_updated", updated);
        }
      }
      recordActivity(orch, {
        action: "callback_skipped",
        sender: toRole,
        recipient: callerRoleId,
        fromSession: task?.target_session_id,
        parentId: task?.id || null,
        taskId: task?.id || null,
        content: note,
      });
      if (callerRoleId === "ceo" && inboxItemId) {
        const item = orch.db.getCeoInboxItem(inboxItemId);
        if (item && item.priority !== INBOX_PRIORITY.URGENT) {
          orch.db.markCeoInboxProcessed([inboxItemId]);
          orch.broadcast("ceo_inbox_updated", { processedCount: 1 });
        }
      }
      orch.broadcast("stats_updated", orch.getCombinedStats());
      return { skippedStale: true, reason: staleReason };
    }
    const triggerType = "async_delegate_callback";
    const workingDir = cwd == null ? { cwd, promptPrefix: "" }
      : orch._resolveRunWorkingDir(orch.registry.get(callerRoleId), cwd, triggerType);
    const isValidActiveSession = (sid) => {
      const clean = String(sid || "").trim();
      if (!clean) return null;
      const sess = orch.db.getRoleSession(clean);
      if (sess) return sess.role_id === callerRoleId && sess.status === "active" ? sess.id : null;
      return clean === defaultRoleSessionId(callerRoleId) ? clean : null;
    };
    const sameCaller = !sourceCallerRole || sourceCallerRole === callerRoleId;
    let callerSessionId = null;
    if (notifySessionId) {
      callerSessionId = isValidActiveSession(notifySessionId);
    } else if (sameCaller && task.caller_session_id) {
      callerSessionId = isValidActiveSession(task.caller_session_id);
    } else {
      callerSessionId = orch.resolveOriginatingSessionId({
        targetRoleId: callerRoleId,
        parentTaskId: task.id,
        callerSessionId: task.target_session_id || task.caller_session_id || null,
      });
    }
    const txRes = orch.db.transaction(() => {
      if (!alreadyClaimed && task?.id) {
        const claimed = orch.db.tryClaimUpstreamReport(task.id);
        if (!claimed) return { duplicate: true };
      }
      const created = orch.db.createTask({
        id: orch._uid("task"),
        parentId: task.id,
        title: `[异步回推审阅] ${toRole}: ${task.title}`,
        description: String(summary || ""),
        createdBy: toRole,
        assignedTo: callerRoleId,
        targetSessionId: callerSessionId,
        depth: Math.max(0, Number(depth) || 0),
      });
      return { duplicate: false, reviewTask: created };
    });
    if (txRes.duplicate) {
      return { skippedStale: true, duplicate: true, reason: `任务 ${task.id} 已完成回传` };
    }
    reviewTask = txRes.reviewTask;
    recordActivity(orch, { action: status === TASK_STATUS.DONE ? "callback" : "callback_failed",
      sender: toRole, recipient: callerRoleId, fromSession: task.target_session_id, toSession: callerSessionId,
      parentId: task.id, taskId: reviewTask.id, content: summary });
    orch.broadcast("task_updated", reviewTask);

    const originTask = resolveOriginTaskForTurn(orch, reviewTask, callerRoleId);
    const hasUpstreamCaller = isEligibleOriginForReply(originTask, { roleId: callerRoleId });
    const intro = !task.id ? `你发给 \`${toRole}\` 的纠偏指令已结束：` : sameCaller
      ? `你异步派发给 \`${toRole}\` 的任务已结束：`
      : `下属 \`${toRole}\` 的定时任务已结束并通知你审阅：`;
    const closingHint = hasUpstreamCaller
      ? "若仍需补派请直接派单（全部收口后再交卷）；无新派子任务时，直接写出最终结论，系统会自动回传原派单人。"
      : callerRoleId === "ceo"
      ? "请核实并收口；中途进展才用 co report --progress。"
      : "请核实并收口本轮结果。";
    const res = await orch.executeRoleRun({
      roleId: callerRoleId,
      sessionId: callerSessionId,
      prompt: `${workingDir.promptPrefix}[ASYNC_DELEGATION_CALLBACK]\n${intro}${task.id ? `\n- Task ID: \`${task.id}\`` : ""}\n- 标题：${task.title}\n- 最终状态：${status}\n- 下属汇报：\n${summary}\n\n${closingHint}`,
      taskId: reviewTask.id,
      triggerType,
      coalesceKey: `async_delegate_callback:${callerRoleId}:${callerSessionId || "default"}`,
      cwd: workingDir.cwd,
      newSession: false,
      depth: Math.max(0, Number(depth) || 0),
    });
    if (res?.skippedSuperseded || res?.skippedDeletedRole) {
      return;
    }

    if (callerRoleId === "ceo") {
      if (inboxItemId) {
        orch.db.markCeoInboxProcessed([inboxItemId]);
        orch.broadcast("ceo_inbox_updated", { processedCount: 1 });
      }
      orch.broadcast("stats_updated", orch.getCombinedStats());
      if (!orch.db.getCeoReportByTask(reviewTask.id) && String(res?.text || "").trim()) {
        const feishuTarget = getFeishuReplyTarget(orch.db, { taskId: reviewTask.id, sessionId: callerSessionId });
        if (feishuTarget) {
          const checkRootId = feishuTarget.taskId || reviewTask.id;
          const hasPending = hasPendingSubtasksForOrigin(orch, checkRootId, { roleId: "ceo", excludeTaskIds: [reviewTask.id] });
          if (!hasPending) {
            await deliverFeishuReplyIfBound(orch, {
              taskId: reviewTask.id,
              sessionId: callerSessionId,
              messageId: null,
              kind: "callback",
              content: res.text,
              isFinal: true,
              sender: "ceo",
            });
          }
        }
      }
    }

    if (hasUpstreamCaller) {
      await deliverUnifiedReply(orch, {
        originTask,
        currentTaskId: reviewTask.id,
        roleId: callerRoleId,
        status: TASK_STATUS.DONE,
        text: res.text || "(已完成)",
      });
    }
  } catch (err) {
    if (!reviewTask && err?.code === "INVALID_CWD") {
      const note = `工作目录失效，已跳过异步回推：${err.message}`;
      const [run] = orch.db.listRunsByTask(task.id);
      if (run) {
        orch.db.addRunEvent(run.id, toRole, "callback_skipped", note);
      } else {
        const latest = orch.db.getTask(task.id);
        const updated = orch.db.updateTask(task.id, { resultSummary: [latest?.result_summary, note].filter(Boolean).join("\n") });
        if (updated) orch.broadcast("task_updated", updated);
      }
      if (callerRoleId === "ceo") {
        const item = inboxItemId && orch.db.getCeoInboxItem(inboxItemId);
        if (!item) {
          orch.broadcast("ceo_inbox_updated", orch.db.addCeoInboxItem({
            fromRole: toRole, taskId: task.id, title: `[异步回推跳过] ${task.title}`, summary: note,
          }));
        } else if (status === TASK_STATUS.DONE) {
          orch.db.updateCeoInboxSummary(item.id, `${item.summary}\n${note}`);
          orch.broadcast("ceo_inbox_updated", orch.db.getCeoInboxItem(item.id));
        }
      }
      return;
    }
    console.error(`[Async delegate wakeCaller ${callerRoleId} error]`, err.message);
    if (reviewTask?.id) {
      const latestRev = orch.db.getTask(reviewTask.id);
      if (latestRev && [TASK_STATUS.QUEUED, TASK_STATUS.RUNNING].includes(latestRev.status)) {
        const updatedRev = orch.db.updateTask(reviewTask.id, {
          status: TASK_STATUS.FAILED,
          resultSummary: `Error: ${err.message}`,
        });
        if (updatedRev) orch.broadcast("task_updated", updatedRev);
      }
    }
    if (reviewTask) {
      const originTask = resolveOriginTaskForTurn(orch, reviewTask, callerRoleId);
      const cancelledByUpstream = err?.code === "ABORTED" && err.cancelledBy === originTask?.created_by;
      if (isEligibleOriginForReply(originTask, { roleId: callerRoleId }) && !cancelledByUpstream) {
        await deliverUnifiedReply(orch, {
          originTask,
          currentTaskId: reviewTask.id,
          roleId: callerRoleId,
          status: TASK_STATUS.FAILED,
          text: `执行失败：${err.message}`,
        });
      }
    }
  }
}

export async function askPeer(orch, { fromRole, toRole, message, cwd = null, callerCwd = null, callerSessionId = null, targetSessionId = null, session = null, parentTaskId = null, depth = 0, async: isAsync = false, reason = "" }) {
  if (fromRole === toRole) throw new Error("不能向自己发起协作询问");
  const target = orch.registry.get(toRole);
  if (!target) throw new Error(`同事岗位不存在: ${toRole}`);
  cwd = validateDelegationCwd(resolveDelegationCwd(cwd, callerCwd), { role: target, triggerType: "peer_ask" });
  const liveParentTaskId =
    typeof orch.resolveLiveTaskId === "function"
      ? orch.resolveLiveTaskId(parentTaskId, callerSessionId)
      : String(parentTaskId || "").trim() || null;
  const explicitTarget = String(targetSessionId ?? session ?? "").trim();
  let resolvedTargetSessionId = null;
  if (explicitTarget) {
    const defTargetId = defaultRoleSessionId(toRole);
    if (explicitTarget === defTargetId) {
      resolvedTargetSessionId = orch.db.ensureDefaultRoleSession(toRole, { runtime: target.runtime }).id;
    } else {
      const existingSess = orch.db.getRoleSession(explicitTarget);
      if (!existingSess || existingSess.role_id !== toRole) {
        throw Object.assign(new Error(`指定会话 ${explicitTarget} 不存在或不属于岗位 ${toRole}`), { status: 400 });
      }
      resolvedTargetSessionId = existingSess.id;
    }
  } else {
    resolvedTargetSessionId = orch.resolveOriginatingSessionId({
      targetRoleId: toRole,
      parentTaskId: liveParentTaskId,
      callerSessionId: callerSessionId || null,
    });
  }

  if (reason !== "blocked") {
    const active = orch.db.findActiveDelegation(toRole, fromRole);
    if (active) {
      throw Object.assign(new Error(`你当前仍有来自 ${toRole} 的在途派单（${active.id}），请沿原单推进。确遇阻塞需立即裁决时请加 --reason blocked。`), { status: 409 });
    }
  }

  const dir = cwd || target.defaultDir || resolveCompanyWorkDir(orch.paths.companyDir, orch.configStore.loadConfig().defaultCwd) || process.cwd();
  let effectiveDir = dir;
  if (typeof dir === "string" && dir.trim()) {
    effectiveDir = path.resolve(dir.trim());
    try { effectiveDir = fs.realpathSync(effectiveDir); } catch { /* The role default may not exist yet. */ }
  }
  const key = JSON.stringify([fromRole, callerSessionId || "", toRole, resolvedTargetSessionId || "", effectiveDir, message]);
  const now = Date.now(), cutoff = now - 180_000;
  let recentCount = 0;
  for (const [request, entry] of orch.recentPeerAsks) {
    if (entry.createdAt <= cutoff) {
      const status = orch.db.getTask(entry.taskId)?.status;
      if (status !== TASK_STATUS.QUEUED && status !== TASK_STATUS.RUNNING) orch.recentPeerAsks.delete(request);
    } else if (entry.fromRole === fromRole) recentCount++;
  }
  const matching = orch.recentPeerAsks.get(key);
  const existing = matching && orch.db.getTask(matching.taskId);
  if (existing) return { ok: true, async: isAsync, duplicate: true, fromRole, toRole, taskId: existing.id, targetSessionId: existing.target_session_id || resolvedTargetSessionId, status: existing.status };
  if (Number(orch.registry.get(fromRole)?.tier) === 3 && recentCount >= 3) {
    throw Object.assign(new Error("协作限流：T3 每 180 秒最多发起 3 个新询问"), { status: 429 });
  }

  const task = orch.db.createTask({
    id: orch._uid("collab"),
    parentId: liveParentTaskId,
    title: `[协作] ${fromRole} → ${toRole}`,
    description: message,
    createdBy: fromRole,
    assignedTo: toRole,
    callerSessionId: callerSessionId || null,
    targetSessionId: resolvedTargetSessionId,
    depth: depth + 1,
  });
  recordRequest(orch, task, isAsync ? "ask_async" : "ask");
  orch.recentPeerAsks.set(key, { fromRole, createdAt: now, taskId: task.id });
  orch.broadcast("task_updated", task);

  const prompt = `同事 \`${fromRole}\` 向你发起跨岗协作询问：\n${message}\n\n请基于事实简明答复。`;

  const execute = () => withReply(orch, task, "answer", () => orch.executeRoleRun({
    roleId: toRole,
    sessionId: resolvedTargetSessionId,
    prompt,
    taskId: task.id,
    triggerType: "peer_ask",
    cwd,
    newSession: false,
    depth: depth + 1,
  }));

  if (isAsync) {
    const asyncExecId =
      typeof orch._registerActiveExecution === "function"
        ? orch._registerActiveExecution({
            roleId: toRole,
            sessionId: resolvedTargetSessionId,
            taskId: task.id,
            triggerType: "peer_ask_async",
          })
        : null;

    Promise.resolve()
      .then(execute)
      .then((out) => {
        const latestTask = orch.db.getTask(task.id);
        if (latestTask && latestTask.status !== TASK_STATUS.DONE) {
          orch.db.updateTask(task.id, {
            status: TASK_STATUS.DONE,
            resultSummary: String(out?.text || "").slice(0, 1200),
          });
          orch.broadcast("task_updated", orch.db.getTask(task.id));
        }
        orch.broadcast("task_completed", {
          taskId: task.id,
          fromRole,
          toRole,
          title: task.title,
          status: TASK_STATUS.DONE,
          sessionId: out?.sessionId || null,
          summary: String(out?.text || "").slice(0, 1200),
        });
        if (typeof orch.getCombinedStats === "function") {
          orch.broadcast("stats_updated", orch.getCombinedStats());
        }
      })
      .catch((err) => {
        const latestTask = orch.db.getTask(task.id);
        if (latestTask && latestTask.status !== TASK_STATUS.FAILED) {
          orch.db.updateTask(task.id, {
            status: TASK_STATUS.FAILED,
            resultSummary: `Error: ${err?.message || String(err)}`,
          });
          orch.broadcast("task_updated", orch.db.getTask(task.id));
        }
        orch.broadcast("task_completed", {
          taskId: task.id,
          fromRole,
          toRole,
          title: task.title,
          status: TASK_STATUS.FAILED,
          error: err?.message || String(err),
        });
        if (typeof orch.getCombinedStats === "function") {
          orch.broadcast("stats_updated", orch.getCombinedStats());
        }
        if (!err?.cancelledBy) console.error(`[Async askPeer ${task.id} error]`, err?.message || String(err));
      })
      .finally(() => {
        if (asyncExecId && typeof orch._finishActiveExecution === "function") {
          orch._finishActiveExecution(asyncExecId);
        }
      });

    return {
      ok: true,
      async: true,
      fromRole,
      toRole,
      taskId: task.id,
      targetSessionId: resolvedTargetSessionId,
      status: TASK_STATUS.QUEUED,
    };
  }

  const out = await execute();
  return { ok: true, fromRole, toRole, taskId: task.id, targetSessionId: resolvedTargetSessionId, status: orch.db.getTask(task.id).status, text: out.text };
}

export async function handleInlineDelegations(
  orch,
  { managerRole, ownerFacing, originalPrompt, parentTaskId, callerSessionId = null, cwd, depth, delegateActions }
) {
  const roleId = managerRole.id;
  orch.setEmployeeState(roleId, {
    status: EMPLOYEE_STATUS.WAITING_SUBORDINATES,
    currentActivity: `等待 ${delegateActions.map((d) => d.to).join(", ")} 汇报...`,
  });

  const subResults = await Promise.all(
    delegateActions.map(async (d) => {
      try {
        const out = await delegateTask(orch, {
          fromRole: roleId,
          toRole: d.to,
          title: d.title || "子任务",
          description: d.description || "",
          cwd: d.dir || d.cwd || cwd,
          callerSessionId,
          newSession: Boolean(d.newSession),
          parentTaskId,
          depth,
        });
        return { to: d.to, taskId: out.taskId, ok: true, text: out.text };
      } catch (err) {
        return { to: d.to, ok: false, error: err.message };
      }
    })
  );

  const reportBundle = subResults
    .map((r) => (r.ok ? `### 下属 \`${r.to}\` 汇报\n${r.text}` : `### 下属 \`${r.to}\` 失败\n${r.error}`))
    .join("\n\n");

  const synthRes = await orch._runRoleSerial({
    roleId,
    sessionId: callerSessionId,
    prompt: `[SUBORDINATE_REPORTS]\n原始任务：${originalPrompt}\n\n以下是下属返回结果，请过滤核验后输出精炼结论（本轮不再 delegate）：\n\n${reportBundle}`,
    taskId: null,
    triggerType: "synthesis", ownerFacing,
    cwd,
    newSession: false,
    depth,
  });
  return synthRes.text;
}
