export function roleApiView(role) {
  const { canGitPush, canManageOrg, canOperateRemoteInfra } = role.effectiveAuthority;
  return {
    ...role,
    charter: role.agentsMd,
    authority: { ...role.authority, canGitPush, canManageOrg, canOperateRemoteInfra, canOperateRemoteGpu: canOperateRemoteInfra },
  };
}

export const OWNER_DIRECT_TITLE = "老板直连指令";

export function isOwnerDirectTask(task, loadRuns) {
  return task?.created_by === "owner" && task.assigned_to !== "ceo" &&
    (task.title === OWNER_DIRECT_TITLE || loadRuns?.(task.id).some(isOwnerDirectRun));
}

export function isOwnerDirectRun(run) {
  return run && run.role_id !== "ceo" && (run.trigger_type === "owner_chat" ||
    (run.trigger_type === "steer" && (run.prompt_preview?.startsWith("[上级动态纠偏 · 来自 owner]") || run.prompt_preview?.startsWith(`[${OWNER_DIRECT_TITLE}]`))));
}

export function visibleTask(task, caller, loadRuns) {
  return caller === "owner" || !isOwnerDirectTask(task, loadRuns) ? task : {
    ...task, title: OWNER_DIRECT_TITLE, description: "", result_summary: "", artifacts_json: null, artifacts: null, verify_cmd: "",
  };
}

export function summarizeText(str, maxLen = 160) {
  if (str == null) return "";
  const s = String(str).trim();
  if (s.length <= maxLen) return s;
  if (maxLen <= 1) return s.slice(0, Math.max(0, maxLen));
  return `${s.slice(0, maxLen - 1)}…`;
}

export function slimTask(task) {
  const { description, result_summary, artifacts_json, artifacts, ...rest } = task;
  return {
    ...rest,
    result_summary: summarizeText(result_summary || "", 160),
    hasDetail: true,
  };
}
