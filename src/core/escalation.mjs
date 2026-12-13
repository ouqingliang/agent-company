import { EMPLOYEE_STATUS, INBOX_PRIORITY } from "../domain/types.mjs";

export function isManagerHealthyForEscalation(orch, managerId) {
  const mgr = orch.registry.get(managerId);
  if (!mgr) return { ok: false, reason: "岗位不存在" };
  if (!mgr.enabled) return { ok: false, reason: "已禁用" };
  const st = orch.employeeStates.get(managerId);
  if (st && [EMPLOYEE_STATUS.ERROR, EMPLOYEE_STATUS.TRIPPED, EMPLOYEE_STATUS.PAUSED].includes(st.status)) {
    return { ok: false, reason: `当前状态为 ${st.status}` };
  }
  return { ok: true, manager: mgr };
}

export function handleRoleFailureEscalation(
  orch,
  {
    role,
    err,
    fail,
    runId,
    taskId,
    triggerType,
    escalationDepth = 0,
    suppressCeoWake = false,
    steer = null,
  }
) {
  const escalationNotes = [];
  const seenManagers = new Set([role.id]);
  let cursor = role.reportsTo;

  while (cursor && cursor !== "owner" && cursor !== "ceo" && !seenManagers.has(cursor)) {
    seenManagers.add(cursor);
    const check = isManagerHealthyForEscalation(orch, cursor);
    if (check.ok) {
      if (orch.isDraining() || orch.disposed) {
        orch.db.addRunEvent(runId, role.id, "escalation_skipped", `控制面排空/关闭中，跳过向 ${cursor} 派发异常自愈单`);
        return;
      }
      if (escalationDepth >= orch.maxEscalationChainDepth) {
        escalationNotes.push(`自愈链达到最大深度上限 (${orch.maxEscalationChainDepth})，停止继续自愈并升级 CEO`);
        escalateFailureToCeo(orch, {
          role,
          err,
          fail,
          runId,
          taskId,
          triggerType,
          escalationDepth,
          escalationNotes,
          wakeCeo: !suppressCeoWake,
        });
        return;
      }
      const cooldownKey = `${role.id}->${cursor}`;
      const lastTs = orch.escalationCooldowns.get(cooldownKey) || 0;
      const now = Date.now();
      if (orch.escalationCooldownMs > 0 && now - lastTs < orch.escalationCooldownMs) {
        orch.db.addRunEvent(
          runId,
          role.id,
          "escalation_cooldown",
          `向直属上级 ${cursor} 派发自愈单处于冷却中（防止异常风暴）`
        );
        return;
      }
      orch.escalationCooldowns.set(cooldownKey, now);
      dispatchManagerSelfHeal(orch, {
        subordinateRole: role,
        managerRole: check.manager,
        err,
        fail,
        runId,
        taskId,
        triggerType,
        escalationDepth,
        skippedNotes: escalationNotes,
      });
      return;
    }
    escalationNotes.push(`直属上级 \`${cursor}\` 不可用（${check.reason}），越级向上查找`);
    cursor = orch.registry.get(cursor)?.reportsTo || "ceo";
  }

  // An ordinary failure of the CEO's own standalone steer returns through its topic callback.
  const ceoSteer = role.reportsTo === "ceo" && steer?.requestedBy === "ceo" && !fail.tripped;
  escalateFailureToCeo(orch, {
    role,
    err,
    fail,
    runId,
    taskId,
    triggerType,
    escalationDepth,
    escalationNotes,
    wakeCeo: !suppressCeoWake && !ceoSteer,
    steerTitle: ceoSteer ? steer.title : null,
  });
}

export function dispatchManagerSelfHeal(
  orch,
  {
    subordinateRole,
    managerRole,
    err,
    fail,
    runId,
    taskId,
    triggerType,
    escalationDepth = 0,
    skippedNotes = [],
  }
) {
  const managerId = managerRole.id;
  const statusLabel = fail.tripped
    ? `已触发非 Token 熔断 (${fail.consecutiveErrors}/${fail.maxConsecutiveErrors})`
    : `运行异常 (${fail.consecutiveErrors}/${fail.maxConsecutiveErrors})`;
  const healTask = orch.db.createTask({
    id: orch._uid("task"),
    parentId: taskId || null,
    title: `[下属异常自愈] ${subordinateRole.name} (${subordinateRole.id}) ${
      fail.tripped ? "已熔断" : `异常 ${fail.consecutiveErrors}/${fail.maxConsecutiveErrors}`
    }`,
    description: `runId=${runId} | trigger=${triggerType} | ${err.message}`,
    createdBy: subordinateRole.id,
    assignedTo: managerId,
    depth: 1,
  });
  orch.broadcast("task_updated", healTask);
  orch.broadcast("escalation_dispatched", {
    fromRole: subordinateRole.id,
    toManager: managerId,
    taskId: healTask.id,
    sourceRunId: runId,
    sourceTaskId: taskId,
    tripped: fail.tripped,
    escalationDepth: escalationDepth + 1,
  });

  const skippedBlock = skippedNotes.length ? `\n- 跳过路径：${skippedNotes.join("；")}` : "";
  const prompt = `[SUBORDINATE_SELF_HEAL]
你的直接下属 \`${subordinateRole.id}\` (${subordinateRole.name}) 执行发生异常，请先尝试在部门内排查并自愈：
- 当前状态：${statusLabel}
- 异常 Run ID：\`${runId}\`
- 关联 Task ID：${taskId ? `\`${taskId}\`` : "无"}
- 触发类型：${triggerType}${skippedBlock}
- 错误信息：
\`\`\`
${err.message}
\`\`\`

### 可用自愈动作（仅在你确认无法本级闭环时才上报 CEO）
1. 需要重开会话时执行 \`co session new ${subordinateRole.id} "异常自愈"\`，同时清零异常；保留会话时执行 \`co role reset ${subordinateRole.id}\`。
2. 重置后必须执行 \`co org\` 核验下属为 [idle] 且连续异常为 0。若仍在执行任务，待任务结束后复核；仍为 [error] 或 [tripped] 时继续排查。
3. **调整引擎/模型配置或补充指示**后再重派任务验证。
4. **若确认需 CEO 拍板或跨部门解决**，请在汇报中使用 \`escalate_urgent\` 动作块升级上报 CEO；若已本级修复或确认无需惊动 CEO，直接简明输出排查结论即可。`;

  const execId = orch._registerActiveExecution({
    roleId: managerId,
    taskId: healTask.id,
    triggerType: "subordinate_self_heal",
  });

  orch
    .executeRoleRun({
      roleId: managerId,
      prompt,
      taskId: healTask.id,
      triggerType: "subordinate_self_heal",
      newSession: false,
      depth: 1,
      escalationDepth: escalationDepth + 1,
    })
    .then(async (out) => {
      if (orch.disposed) return;
      const hasUrgent = out.urgentActions && out.urgentActions.length > 0;
      if (hasUrgent) {
        const urgent = out.urgentActions[0];
        const item = orch.db.addCeoInboxItem({
          fromRole: managerId,
          taskId: healTask.id,
          priority: INBOX_PRIORITY.URGENT,
          title: urgent.title || `[自愈升级] ${subordinateRole.name} 异常需 CEO 协调`,
          summary: `${urgent.summary || ""}\n\n来源下属：\`${subordinateRole.id}\` (runId=${runId})\n直属上级 \`${managerId}\` 研判：\n${out.text}`,
        });
        orch.broadcast("ceo_inbox_updated", item);
        orch.broadcast("stats_updated", orch.getCombinedStats());
        if (!orch.isDraining() && !orch.disposed) {
          await orch.triageCeoUrgentItem(item);
        }
      }
    })
    .catch((healErr) => {
      console.error(`[Self-heal ${subordinateRole.id} -> ${managerId} failed]`, healErr.message);
    })
    .finally(() => {
      orch._finishActiveExecution(execId);
    });
}

export function escalateFailureToCeo(
  orch,
  {
    role,
    err,
    fail,
    runId,
    taskId,
    triggerType,
    escalationDepth = 0,
    escalationNotes = [],
    wakeCeo = false,
    steerTitle = null,
  }
) {
  if (orch.disposed) return;
  const isUrgent = Boolean(fail.tripped || wakeCeo || escalationNotes.length || triggerType === "subordinate_self_heal");
  const noteLine = escalationNotes.length ? `\n升级链路说明：${escalationNotes.join("；")}` : "";
  const inboxItem = orch.db.addCeoInboxItem({
    fromRole: role.id,
    taskId,
    priority: isUrgent ? INBOX_PRIORITY.URGENT : INBOX_PRIORITY.ROUTINE,
    title: fail.tripped
      ? `岗位 ${role.name} 触发非 Token 熔断`
      : steerTitle ? `[纠偏失败] ${steerTitle}`
      : triggerType === "subordinate_self_heal"
      ? `⛔ 直属上级 ${role.name} 自愈异常升级`
      : `⚠️ 岗位 ${role.name} 执行异常 (${fail.consecutiveErrors}/${fail.maxConsecutiveErrors})`,
    summary: fail.tripped
      ? `连续失败 ${fail.consecutiveErrors} 次已自动挂起。Run=${runId}，触发类型=${triggerType}${noteLine}\n原因：${err.message}`
      : `触发类型：${triggerType} | Run=${runId}${taskId ? ` | 任务：${taskId}` : ""}${noteLine}\n错误原因：${err.message}`,
  });
  err.ceoInboxItemId = inboxItem.id;
  orch.broadcast("ceo_inbox_updated", inboxItem);

  if (fail.tripped) {
    const alertMsg = orch.db.addMessage({
      channel: "ceo",
      sender: "ceo",
      recipient: "owner",
      kind: "alert",
      content: `⛔ **CEO 紧急告警**：岗位 \`${role.name} (${role.id})\` 连续失败 ${fail.consecutiveErrors} 次已触发非 Token 熔断挂起。${noteLine ? `\n${noteLine}` : ""}\n原因：${err.message}`,
    });
    orch.broadcast("ceo_message", alertMsg);
  }

  orch.broadcast("stats_updated", orch.getCombinedStats());

  if (wakeCeo && !orch.isDraining() && !orch.disposed) {
    const ceoCooldownKey = `${role.id}->ceo`;
    const lastTs = orch.escalationCooldowns.get(ceoCooldownKey) || 0;
    const now = Date.now();
    if (orch.escalationCooldownMs > 0 && now - lastTs < orch.escalationCooldownMs) {
      orch.db.addRunEvent(runId, role.id, "escalation_cooldown", "升级唤醒 CEO 处于冷却窗口内，已抑制重复唤醒");
      return;
    }
    if (escalationDepth <= orch.maxEscalationChainDepth) {
      orch.escalationCooldowns.set(ceoCooldownKey, now);
      const execId = orch._registerActiveExecution({
        roleId: "ceo",
        taskId: null,
        triggerType: "ceo_urgent_triage",
      });
      orch
        .triageCeoUrgentItem(inboxItem)
        .catch((triageErr) => console.error("[CEO escalation triage error]", triageErr.message))
        .finally(() => orch._finishActiveExecution(execId));
    }
  }
}
