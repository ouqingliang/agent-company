/**
 * Canonical domain constants & Tier-based Authority Matrix.
 */

export const EMPLOYEE_STATUS = Object.freeze({
  IDLE: "idle",
  WORKING: "working",
  WAITING_SUBORDINATES: "waiting_subordinates",
  PAUSED: "paused",
  ERROR: "error",
  TRIPPED: "tripped",
});

export const TASK_STATUS = Object.freeze({
  QUEUED: "queued",
  RUNNING: "running",
  DONE: "done",
  FAILED: "failed",
});

export const BARRIER_STATUS = Object.freeze({
  COLLECTING: "collecting",
  WAITING: "waiting",
  TRIGGERED: "triggered",
  COMPLETED: "completed",
  FAILED: "failed",
});

export const BARRIER_TRIGGER_MODE = Object.freeze({
  ALL_OR_ANY_FAIL: "all_or_any_fail",
  ALL_SETTLED: "all_settled",
  EACH_DONE: "each_done",
  FIRST_HIT: "first_hit",
});

export const DECISION_STATUS = Object.freeze({
  PENDING: "pending",
  CONFIRMED: "confirmed",
  DISMISSED: "dismissed",
});

export const INBOX_PRIORITY = Object.freeze({
  URGENT: "urgent",
  ROUTINE: "routine",
});

export const AUTHORITY_BY_TIER = Object.freeze({
  1: Object.freeze({
    label: "Tier 1 · 决策与总负责 (CEO)",
    canDirectContactOwner: true,
    canManageOrg: true,
    canManagePlatform: false,
    canGitPush: true,
    canOperateRemoteInfra: true,
    canOperateRemoteGpu: true,
    canProactivelyModifyWorkspace: true,
  }),
  2: Object.freeze({
    label: "Tier 2 · 部门负责人 (Lead)",
    canDirectContactOwner: false,
    canManageOrg: true,
    canManagePlatform: false,
    canGitPush: true,
    canOperateRemoteInfra: true,
    canOperateRemoteGpu: true,
    canProactivelyModifyWorkspace: true,
  }),
  3: Object.freeze({
    label: "Tier 3 · 执行专员 (Specialist)",
    canDirectContactOwner: false,
    canManageOrg: false,
    canManagePlatform: false,
    canGitPush: false,
    canOperateRemoteInfra: false,
    canOperateRemoteGpu: false,
    canProactivelyModifyWorkspace: true,
  }),
});

export function getAuthorityForRole(role) {
  const tier = Number(role?.tier ?? 3);
  const base = AUTHORITY_BY_TIER[tier] || AUTHORITY_BY_TIER[3];
  const remoteInfra = role?.authority?.canOperateRemoteInfra ?? role?.authority?.canOperateRemoteGpu ?? base.canOperateRemoteInfra;
  return {
    ...base,
    canGitPush: role?.authority?.canGitPush ?? base.canGitPush,
    canOperateRemoteInfra: Boolean(remoteInfra),
    canOperateRemoteGpu: Boolean(remoteInfra),
    canManageOrg: role?.id === "ceo" ? true : Boolean(role?.authority?.canManageOrg ?? base.canManageOrg),
    canManagePlatform: role?.id === "ceo" ? true : Boolean(role?.authority?.canManagePlatform ?? base.canManagePlatform),
  };
}

export function isPlatformAdminRole(roleOrId, companyConfig = null) {
  const id = typeof roleOrId === "string" ? roleOrId.trim() : String(roleOrId?.id || "").trim();
  if (!id) return false;
  if (id === "owner" || id === "ceo") return true;
  if (typeof roleOrId === "object" && roleOrId) {
    const auth = roleOrId.effectiveAuthority || getAuthorityForRole(roleOrId);
    if (auth.canManagePlatform) return true;
  }
  const admins = Array.isArray(companyConfig?.platformAdminRoles) ? companyConfig.platformAdminRoles : [];
  return admins.some((entry) => typeof entry === "string" && entry.trim() === id);
}

/**
 * Hard contract for organization management (`POST /api/roles`, `DELETE /api/roles/:id`, inline role actions):
 * - owner / ceo: full control over all non-ceo roles.
 * - Tier 2 (with canManageOrg): create/update/delete ONLY direct Tier >= 3 reports (`reportsTo === callerId`),
 *   cannot promote to Tier < 3, transfer out, grant `canManageOrg`, or touch CEO / other T2 / other T2's T3.
 * - Tier 3 or roles without `canManageOrg`: denied (403).
 */
export function checkOrgManagementPermission({
  callerId = "owner",
  callerRole = null,
  action,
  targetId = "",
  existingTarget = null,
  nextSpec = null,
  companyConfig = null,
}) {
  const caller = String(callerId || "owner").trim() || "owner";
  if (caller === "owner" || caller === "ceo") {
    if (action === "delete" && targetId === "ceo") {
      return { ok: false, status: 403, error: "无法删除 CEO 岗位" };
    }
    return { ok: true };
  }
  if (!callerRole) {
    return { ok: false, status: 403, error: `权限不足：未知调用方岗位 ${caller}` };
  }
  const auth = callerRole.effectiveAuthority || getAuthorityForRole(callerRole);
  const callerTier = Number(callerRole.tier ?? 3);
  if (!auth.canManageOrg || callerTier >= 3) {
    return { ok: false, status: 403, error: `权限不足：${caller} (Tier ${callerTier}) 无组织编制管理权限` };
  }
  const tid = targetId || nextSpec?.id || "";
  if (tid !== "ceo" && (isPlatformAdminRole(existingTarget || tid, companyConfig) || Boolean(nextSpec?.authority?.canManagePlatform))) {
    return { ok: false, status: 403, error: "平台管理员岗位及授权由所有者或 CEO 管理" };
  }
  if (callerTier <= 1) {
    if (action === "delete" && targetId === "ceo") {
      return { ok: false, status: 403, error: "无法删除 CEO 岗位" };
    }
    return { ok: true };
  }

  if (tid === "ceo") {
    return { ok: false, status: 403, error: "越权拦截：Tier 2 无权修改或删除 CEO 岗位" };
  }
  if (action === "delete") {
    if (!existingTarget) return { ok: true };
    if (Number(existingTarget.tier ?? 3) < 3 || existingTarget.reportsTo !== callerRole.id) {
      return { ok: false, status: 403, error: `越权拦截：Tier 2 (${caller}) 仅可删除直属 Tier 3 岗位` };
    }
    return { ok: true };
  }
  if (action === "create") {
    const nextTier = Number(nextSpec?.tier ?? 3);
    const nextReportsTo = nextSpec?.reportsTo ? String(nextSpec.reportsTo).trim() : callerRole.id;
    if (nextTier < 3) {
      return { ok: false, status: 403, error: `越权拦截：Tier 2 (${caller}) 仅可创建 Tier 3 及以下直属岗位` };
    }
    if (nextReportsTo !== callerRole.id) {
      return {
        ok: false,
        status: 403,
        error: `越权拦截：Tier 2 (${caller}) 仅可创建汇报给自己的直属岗位 (reportsTo 须为 ${caller})`,
      };
    }
    if (nextSpec?.authority?.canManageOrg === true) {
      return { ok: false, status: 403, error: "越权拦截：Tier 2 不可向 Tier 3 授予组织编制管理权限" };
    }
    return { ok: true };
  }
  if (action === "update") {
    if (!existingTarget || Number(existingTarget.tier ?? 3) < 3 || existingTarget.reportsTo !== callerRole.id) {
      return { ok: false, status: 403, error: `越权拦截：Tier 2 (${caller}) 仅可修改直属 Tier 3 岗位` };
    }
    const nextTier = Number(nextSpec?.tier ?? existingTarget.tier ?? 3);
    const nextReportsTo =
      nextSpec?.reportsTo !== undefined ? String(nextSpec.reportsTo).trim() : existingTarget.reportsTo;
    if (nextTier < 3) {
      return { ok: false, status: 403, error: `越权拦截：Tier 2 (${caller}) 不可将下属提拔为 Tier ${nextTier}` };
    }
    if (nextReportsTo !== callerRole.id) {
      return { ok: false, status: 403, error: `越权拦截：Tier 2 (${caller}) 不可将直属岗位划转给 ${nextReportsTo}` };
    }
    if (nextSpec?.authority?.canManageOrg === true) {
      return { ok: false, status: 403, error: "越权拦截：Tier 2 不可向 Tier 3 授予组织编制管理权限" };
    }
    return { ok: true };
  }
  return { ok: false, status: 403, error: `未知组织操作: ${action}` };
}
