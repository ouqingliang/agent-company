import { EMPLOYEE_STATUS, INBOX_PRIORITY } from "../domain/types.mjs";
import { OWNER_DIRECT_TITLE } from "../domain/task-view.mjs";
import { CEO_NO_ASK_RETRY_PROMPT, detectCeoTrailingAsk } from "./report-gate.mjs";
import { bindFeishuReplyTarget, deliverFeishuReplyIfBound } from "./feishu-reply.mjs";
import { hasPendingSubtasksForOrigin } from "./delegation.mjs";

function publishRoleMessage(orch, roleId, message) {
  if (roleId === "ceo") orch.broadcast("ceo_message", message);
  orch.broadcast("role_message", { roleId, message }, "owner");
  return message;
}

function publishCeoTaskReply(orch, { taskId, sessionId = null, kind, content }) {
  const existing = orch.db.getCeoReportByTask(taskId);
  if (existing) return existing;
  const msg = orch.db.addMessage({ channel: "ceo", sender: "ceo", recipient: "owner", taskId, sessionId: sessionId || null, kind, content });
  return publishRoleMessage(orch, "ceo", msg);
}

export async function runAutonomousTask(
  orch,
  {
    roleId,
    triggerId,
    triggerName,
    reason,
    prompt,
    cwd = null,
    stateless = true,
    silentOnSuccess = false,
    timeoutSec = undefined,
  }
) {
  const autoTask = orch.db.createTask({
    id: orch._uid("task"),
    title: `[自动触发] ${triggerName}`,
    description: reason,
    createdBy: "scheduler",
    assignedTo: roleId,
    depth: 0,
  });
  orch.broadcast("task_updated", autoTask);

  const autoExecId = orch._registerActiveExecution({
    roleId,
    taskId: autoTask.id,
    triggerType: `auto:${triggerId}`,
  });

  try {
    const out = await orch.executeRoleRun({
      roleId,
      prompt,
      taskId: autoTask.id,
      triggerType: `auto:${triggerId}`,
      cwd,
      newSession: false,
      stateless,
      timeoutSec,
      depth: 0,
    });

    const hasUrgent = out.urgentActions && out.urgentActions.length > 0;
    const isSilentRoutine = !hasUrgent && (silentOnSuccess || triggerId === "distill-company-memory");
    const priority = hasUrgent ? INBOX_PRIORITY.URGENT : INBOX_PRIORITY.ROUTINE;
    const item = orch.db.addCeoInboxItem({
      fromRole: roleId,
      taskId: autoTask.id,
      priority,
      status: isSilentRoutine ? "processed" : "unread",
      title: hasUrgent ? out.urgentActions[0].title : `[${triggerName}] 自动巡检结果`,
      summary: hasUrgent ? `${out.urgentActions[0].summary}\n\n${out.text}` : out.text,
    });
    if (!isSilentRoutine) {
      orch.broadcast("ceo_inbox_updated", item);
    }
    orch.broadcast("stats_updated", orch.getCombinedStats());

    if (priority === INBOX_PRIORITY.URGENT && !orch.isDraining()) {
      await triageCeoUrgentItem(orch, item);
    }

    return { task: autoTask, inboxItem: item, output: out, archivedSilent: isSilentRoutine };
  } finally {
    orch._finishActiveExecution(autoExecId);
  }
}

export async function triageCeoUrgentItem(orch, item) {
  const sourceTask = item?.task_id ? orch.db.getTask(item.task_id) : null;
  const targetSessionId = sourceTask
    ? orch.resolveOriginatingSessionId({
        targetRoleId: "ceo",
        parentTaskId: sourceTask.id,
        callerSessionId: sourceTask.target_session_id || sourceTask.caller_session_id || null,
      })
    : null;
  const task = orch.db.createTask({
    id: orch._uid("task"),
    parentId: sourceTask?.id || null,
    title: `[CEO 紧急研判] ${item.title}`,
    description: item.summary,
    createdBy: item.from_role,
    assignedTo: "ceo",
    targetSessionId,
    depth: 0,
  });
  orch.broadcast("task_updated", task);

  const res = await orch.executeRoleRun({
    roleId: "ceo",
    sessionId: targetSessionId,
    prompt: `[CEO_URGENT_TRIAGE]\n下属 \`${item.from_role}\` 上报紧急事项：\n标题：${item.title}\n内容：${item.summary}\n\n先核实，能跨部门解决就直接派单闭环。仅遇不可绕过的红线或硬阻塞，再说明事实、代价与建议请老板拍板。\n若可内部消化、无需打扰老板，回复以 [SILENT] 开头（系统将静默核销收件箱，不推送老板）。仅真正需老板知晓的紧急事故才直接输出 3–5 行精炼简报。`,
    taskId: task.id,
    triggerType: "ceo_urgent_triage",
    depth: 0,
  });

  orch.db.markCeoInboxProcessed([item.id]);
  const text = res.text?.trim();
  const silent = !text || /^\[silent\]/i.test(text) || text.includes("无需打扰老板");
  const msg = silent ? null : publishCeoTaskReply(orch, {
    taskId: task.id,
    sessionId: targetSessionId,
    kind: "alert",
    content: `🚨 **CEO 紧急简报**（来源：\`${item.from_role}\`）\n\n${res.text}`,
  });
  orch.broadcast("stats_updated", orch.getCombinedStats());
  return msg;
}

export function archiveRoutineCeoInbox(orch, opts = {}) {
  const result = orch.db.archiveRoutineCeoInbox(opts);
  orch.broadcast("ceo_inbox_updated", result);
  orch.broadcast("stats_updated", orch.getCombinedStats());
  return { ok: true, ...result };
}

export async function runCeoDailyBriefing(orch) {
  archiveRoutineCeoInbox(orch, { olderThanHours: 24 });
  const unread = orch.db.listUnreadBriefingItems();
  const pendingDecs = orch.stateStore.listDecisions({ status: "pending" });
  if (unread.length === 0 && pendingDecs.length === 0) {
    return { skipped: true, reason: "暂无未读巡检项与待拍板事项" };
  }

  const digest = unread.map((x) => `- [${x.priority.toUpperCase()}][${x.from_role}] ${x.title}\n  ${x.summary}`).join("\n\n");

  const task = orch.db.createTask({
    id: orch._uid("task"),
    title: `[CEO 进展简报]`,
    description: `收件箱 ${unread.length} 条，待拍板 ${pendingDecs.length} 条`,
    createdBy: "scheduler",
    assignedTo: "ceo",
    depth: 0,
  });
  orch.broadcast("task_updated", task);

  const res = await orch.executeRoleRun({
    roleId: "ceo",
    prompt: `[CEO_DAILY_BRIEFING]\n请向老板汇报各部门核心交付、卡点与下一步动作。${
      pendingDecs.length ? `\n\n### 已发出的待确认事项\n${pendingDecs.map((d) => `- ${d.title}: ${d.context}`).join("\n")}` : ""
    }\n\n### 未读下属巡检 (${unread.length})\n${digest || "无"}`,
    taskId: task.id,
    triggerType: "ceo_daily_briefing",
    depth: 0,
  });

  orch.db.markCeoInboxProcessed(unread.map((u) => u.id));
  const msg = publishCeoTaskReply(orch, {
    taskId: task.id,
    kind: "briefing",
    content: `📋 **CEO 进展简报**\n\n${res.text}`,
  });
  orch.broadcast("ceo_inbox_updated", { processedCount: unread.length });
  orch.broadcast("stats_updated", orch.getCombinedStats());
  return { skipped: false, message: msg, processedCount: unread.length };
}

export function sendOwnerMessageToCeo(orch, text, opts) {
  return sendOwnerMessageToRole(orch, "ceo", text, opts);
}

export async function sendOwnerMessageToRole(orch, roleId, text, { sessionId = null, displayText = null, images = [], cwd = null, feishuReply = null } = {}) {
  const ceo = roleId === "ceo";
  const resolvedSession = orch._resolvePlatformSession(roleId, sessionId);
  const platformSessionId = resolvedSession?.id || null;
  const links = images.map(file => `![图片](<${file.replace(/[%#<>`\r\n]/g, encodeURIComponent)}>)`);
  const ownerText = displayText || [text, ...links].filter(Boolean).join("\n");
  const promptText = images.length
    ? [text || "请查看以下老板发送的图片：", "请使用 read_file 查看以下本地图片绝对路径：", ...images].join("\n")
    : text;
  if (orch.employeeStates.get(roleId)?.status === EMPLOYEE_STATUS.TRIPPED) {
    orch.resetCircuitBreaker(roleId);
  }

  const ownerMsg = orch.db.addMessage({
    channel: roleId,
    sender: "owner",
    recipient: roleId,
    sessionId: platformSessionId,
    kind: "chat",
    content: ownerText,
  });
  publishRoleMessage(orch, roleId, ownerMsg);
  orch.idleConsolidator?.schedule(roleId, platformSessionId, {
    roleId,
    projectSlug: resolvedSession?.project_slug || "",
  });

  const task = orch.db.createTask({
    id: orch._uid("task"),
    title: ceo ? ownerText.slice(0, 60) : OWNER_DIRECT_TITLE,
    description: promptText,
    createdBy: "owner",
    assignedTo: roleId,
    targetSessionId: platformSessionId,
    depth: 0,
  });
  orch.broadcast("task_updated", task);

  const feishuBinding = ceo && feishuReply?.replyChannel === "feishu_cli"
    ? bindFeishuReplyTarget(orch.db, {
        sessionId: platformSessionId,
        taskId: task.id,
        replyChannel: feishuReply.replyChannel,
        replyChatId: feishuReply.replyChatId,
        replyUserId: feishuReply.replyUserId,
        sourceMessageId: feishuReply.sourceMessageId,
        topicTitle: feishuReply.topicTitle || resolvedSession?.title || "CEO 话题",
      })
    : null;

  const outerExecId = orch._registerActiveExecution({
    roleId,
    sessionId: platformSessionId,
    taskId: task.id,
    triggerType: "owner_chat",
  });

  const unread = ceo
    ? orch.db.listCeoInbox({
        status: "unread",
        limit: 6,
        sessionId: resolvedSession?.kind === "topic" ? platformSessionId : null,
      })
    : [];
  const inboxHint = unread.length
    ? `\n\n（当前 CEO 收件箱有 ${unread.length} 条未读下属记录：${unread.map((u) => `[${u.from_role}] ${u.title}`).join("；")}）`
    : "";
  const feishuHint = feishuBinding
    ? `\n\n（本条消息由老板从飞书 CLI 1v1 私聊转入本话题「${feishuBinding.topicTitle}」；最终结论将自动带 [${feishuBinding.topicTitle}] 标签回传老板飞书私聊。请直接按正常老板对话干活收口，勿输出内部思考或中间态。）`
    : "";

  let primaryPublishState = null;
  const finalizeAndPublish = async (result, { hasPendingInjects = false } = {}) => {
    let content = result.text || (ceo ? "(CEO 已完成处理)" : "(已完成处理)");
    const alreadyReported = ceo && Boolean(orch.db.getCeoReportByTask(task.id));
    if (ceo && result.text && !alreadyReported) {
      const noAskCheck = detectCeoTrailingAsk(result.text, { hasDecision: orch._hasRecentCeoDecision(task.id) });
      if (noAskCheck.hit) {
        const eventRunId = result.runId || task.id;
        orch.db.addRunEvent(eventRunId, "ceo", "auto_chat_no_ask_blocked", `末尾反问自检命中：${noAskCheck.matched}`, {
          taskId: task.id,
          channel: "owner_chat",
          matched: noAskCheck.matched,
        });
        if (hasPendingInjects) {
          // Session lock is still held while draining soft-injected turns; skip inline retry to avoid deadlock and preserve FIFO reply order.
          orch.db.addRunEvent(eventRunId, "ceo", "auto_chat_no_ask_passthrough", "存在在途追问，跳过末尾反问回炉以即时保序投递", {
            taskId: task.id,
            channel: "owner_chat",
            matched: noAskCheck.matched,
          });
        } else {
          // Use a dedicated child task so a retry error never marks the completed parent failed or kills its children.
          const retryTask = orch.db.createTask({
            id: orch._uid("task"),
            parentId: task.id,
            title: "末尾反问自检回炉",
            description: `命中：${noAskCheck.matched}`,
            createdBy: "system",
            assignedTo: "ceo",
            targetSessionId: platformSessionId,
            depth: 0,
          });
          orch.broadcast("task_updated", retryTask);
          try {
            const retryRes = await orch.executeRoleRun({
              roleId: "ceo",
              sessionId: platformSessionId,
              prompt: `${CEO_NO_ASK_RETRY_PROMPT}\n\n上一条草稿：\n${result.text}`,
              taskId: retryTask.id,
              triggerType: "ceo_no_ask_retry",
              ownerFacing: true,
              newSession: false,
              cwd,
              depth: 0,
            });
            const retryText = String(retryRes?.text || "").trim();
            if (retryText) {
              const recheck = detectCeoTrailingAsk(retryText, { hasDecision: orch._hasRecentCeoDecision(task.id) });
              content = retryText;
              orch.db.addRunEvent(
                retryRes.runId || eventRunId,
                "ceo",
                recheck.hit ? "auto_chat_no_ask_passthrough" : "auto_chat_no_ask_healed",
                recheck.hit ? `二次自检仍命中(${recheck.matched})，已放行防死循环` : "回炉改写后已消除末尾反问",
                { taskId: task.id, retryTaskId: retryTask.id, channel: "owner_chat", matched: recheck.matched || null }
              );
            } else {
              orch.db.addRunEvent(eventRunId, "ceo", "auto_chat_no_ask_passthrough", "回炉结果为空，保留原稿放行", {
                taskId: task.id,
                retryTaskId: retryTask.id,
                channel: "owner_chat",
              });
            }
          } catch (retryErr) {
            if (retryErr?.code === "ABORTED") throw retryErr;
            orch.db.addRunEvent(eventRunId, "ceo", "auto_chat_no_ask_passthrough", `回炉异常(${retryErr.message})，保留原稿放行`, {
              taskId: task.id,
              retryTaskId: retryTask.id,
              channel: "owner_chat",
            });
          }
        }
      }
    }
    const replyMsg = ceo ? publishCeoTaskReply(orch, { taskId: task.id, sessionId: platformSessionId, kind: "chat", content }) :
      publishRoleMessage(orch, roleId, orch.db.addMessage({ channel: roleId, sender: roleId, recipient: "owner",
        taskId: task.id, sessionId: platformSessionId, kind: "chat", content }));
    if (ceo && feishuBinding) {
      const hasPendingSubtasks = hasPendingSubtasksForOrigin(orch, task.id, { roleId: "ceo", excludeTaskIds: [task.id] });
      if (!hasPendingSubtasks) {
        await deliverFeishuReplyIfBound(orch, {
          taskId: task.id,
          sessionId: platformSessionId,
          messageId: replyMsg?.id || null,
          kind: "chat",
          content: replyMsg?.content || content,
          isFinal: true,
          sender: "ceo",
        });
      }
    }
    return replyMsg;
  };

  try {
    const result = await orch.executeRoleRun({
      roleId,
      sessionId: platformSessionId,
      prompt: `老板消息/指令：\n${promptText}${inboxHint}${feishuHint}${ceo ? "" : "\n\n当前为老板直接对话，请直接答复老板并在本轮收口，结果自动回到本岗位直连窗口。禁止调用 co report 或 co decide。"}`,
      skillText: promptText,
      taskId: task.id,
      triggerType: "owner_chat",
      cwd,
      depth: 0,
      onPrimaryResult: async (primaryResult, meta) => {
        try {
          const replyMsg = await finalizeAndPublish(primaryResult, meta);
          primaryPublishState = { replyMsg };
        } catch (pubErr) {
          primaryPublishState = { error: pubErr };
        }
      },
    });

    if (primaryPublishState?.error) throw primaryPublishState.error;
    const replyMsg = primaryPublishState?.replyMsg ?? await finalizeAndPublish(result, { hasPendingInjects: false });
    return { task, reply: replyMsg, sessionId: result.sessionId, roleSessionId: platformSessionId };
  } catch (err) {
    const isAborted = err?.code === "ABORTED";
    const errMsg = orch.db.addMessage({
      channel: roleId,
      sender: roleId,
      recipient: "owner",
      taskId: task.id,
      sessionId: platformSessionId,
      kind: isAborted ? "chat" : "error",
      content: isAborted ? `⏹ 已中止当前 ${ceo ? "CEO" : roleId} 任务：${err.message}` : `${ceo ? "CEO" : roleId} 执行失败：${err.message}`,
    });
    publishRoleMessage(orch, roleId, errMsg);
    throw err;
  } finally {
    orch._finishActiveExecution(outerExecId);
  }
}
