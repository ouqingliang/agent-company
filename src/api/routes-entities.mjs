import { listAvailablePrechecks } from "../autonomy/prechecks.mjs";
import {
  addProjectMember,
  archiveProjectManifest,
  createOrBindProject,
  listProjects,
  listRoleWorkspaceLeftovers,
  normalizeProjectSlug,
  projectDir,
  readProjectManifest,
} from "../core/projects.mjs";
import { REVIEWER } from "../core/review.mjs";
import { checkOrgManagementPermission } from "../domain/types.mjs";
import { isOwnerDirectRun, roleApiView } from "../domain/task-view.mjs";
import { getRuntimeCatalog, validateRoleRuntimeConfig } from "../execution/runtime-catalog.mjs";
import {
  getCallerRoleId,
  parseLimitOffset,
  readJsonBody,
  sendJson,
  slimDecision,
  slimEmployee,
} from "./http-helpers.mjs";

function checkRoleControlPermission(callerId, callerRole, targetRole) {
  if (callerId === "owner" || callerId === "ceo") return true;
  if (callerRole && Number(callerRole.tier ?? 3) === 2) {
    return Number(targetRole.tier ?? 3) >= 3 && targetRole.reportsTo === callerRole.id;
  }
  return false;
}

export async function handleEntityRoutes({
  req,
  res,
  url,
  pathname,
  paths,
  db,
  stateStore,
  registry,
  configStore,
  orchestrator,
  scheduler,
  rejectIfDraining,
}) {
  // CEO Pending Decisions
  if (req.method === "GET" && pathname === "/api/decisions") {
    const status = (url.searchParams.get("status") || "").trim() || null;
    const { limit, offset } = parseLimitOffset(url, { defaultLimit: 25, maxLimit: 200 });
    const rows = stateStore.listDecisions({ status, limit: limit + 1, offset });
    const hasMore = rows.length > limit;
    const decisions = (hasMore ? rows.slice(0, limit) : rows).map(slimDecision);
    sendJson(res, 200, { decisions, hasMore, limit, offset });
    return true;
  }
  const decMatch = pathname.match(/^\/api\/decisions\/([a-z0-9-]+)$/);
  if (decMatch && req.method === "GET") {
    const decision = stateStore.getDecision(decMatch[1]);
    if (!decision) {
      sendJson(res, 404, { error: "Decision not found" });
      return true;
    }
    sendJson(res, 200, { decision });
    return true;
  }
  if (req.method === "POST" && pathname === "/api/decisions") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req);
    if (!["owner", "ceo"].includes(getCallerRoleId(req, url, body))) {
      sendJson(res, 403, { error: "仅老板或 CEO 可提交决策" });
      return true;
    }
    if (!body.title) {
      sendJson(res, 400, { error: "title is required" });
      return true;
    }
    const dec = orchestrator.requestOwnerDecision(body);
    sendJson(res, 200, { decision: dec });
    return true;
  }
  const decResolve = pathname.match(/^\/api\/decisions\/([a-z0-9-]+)\/resolve$/);
  if (decResolve && req.method === "POST") {
    const body = await readJsonBody(req);
    if (req._authRole || getCallerRoleId(req, url, body) !== "owner") {
      sendJson(res, 403, { error: "仅老板可确认决策" });
      return true;
    }
    const decision = await orchestrator.resolveOwnerDecision(decResolve[1], {
      answer: body.answer || "",
      status: body.status || "confirmed",
      notifyCeo: body.notifyCeo !== false,
      wait: body.wait === true,
    });
    if (body.wait === true || decision.alreadyResolved) sendJson(res, 200, { decision });
    else sendJson(res, 202, { accepted: true });
    return true;
  }

  // Projects (lightweight manifest-backed project spaces)
  if (req.method === "GET" && pathname === "/api/projects") {
    const includeArchived = url.searchParams.get("includeArchived") !== "0";
    sendJson(res, 200, { projects: listProjects(paths.companyDir, { includeArchived }) });
    return true;
  }
  if (req.method === "POST" && pathname === "/api/projects") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req);
    const callerId = getCallerRoleId(req, url, body);
    const callerRole = callerId === "owner" ? null : registry.get(callerId);
    if (!["owner", "ceo"].includes(callerId) && Number(callerRole?.tier ?? 3) !== 2) {
      sendJson(res, 403, { error: "仅老板、CEO 或部门负责人可创建/绑定项目空间" });
      return true;
    }
    const slug = normalizeProjectSlug(body.slug);
    if (!slug) {
      sendJson(res, 400, { error: "项目 slug 不能为空" });
      return true;
    }
    const existingProject = readProjectManifest(paths.companyDir, slug);
    const canManageRole = (targetId) => {
      if (callerId === "owner" || callerId === "ceo") return true;
      if (!targetId) return false;
      if (targetId === callerId) return true;
      const targetRole = registry.get(targetId);
      return Boolean(targetRole && checkRoleControlPermission(callerId, callerRole, targetRole));
    };
    if (existingProject && callerId !== "owner" && callerId !== "ceo" && !canManageRole(existingProject.lead)) {
      sendJson(res, 403, { error: `权限不足：${callerId} 无权修改项目 ${slug}` });
      return true;
    }

    const ownerRoleId = body.roleId ? String(body.roleId).trim() : (callerId === "owner" ? "ceo" : callerId);
    const ownerRole = registry.get(ownerRoleId);
    if (!ownerRole) {
      sendJson(res, 404, { error: `岗位不存在: ${ownerRoleId}` });
      return true;
    }
    if (!canManageRole(ownerRoleId)) {
      sendJson(res, 403, { error: `越权拦截：${callerId} 无权为岗位 ${ownerRoleId} 创建/绑定项目会话` });
      return true;
    }

    const leadId = String(body.lead || (callerId === "owner" ? "ceo" : callerId)).trim();
    if (leadId !== "owner" && !canManageRole(leadId)) {
      sendJson(res, 403, { error: `越权拦截：${callerId} 无权将项目主责设为 ${leadId}` });
      return true;
    }
    if (callerId !== "owner" && callerId !== "ceo" && leadId === "owner") {
      sendJson(res, 403, { error: `越权拦截：${callerId} 无权将项目主责设为 owner` });
      return true;
    }
    const leadRole = leadId === "owner" ? null : registry.get(leadId);
    if (leadRole?.scopeProject && leadRole.scopeProject !== slug) {
      sendJson(res, 400, { error: `实习生 ${leadId} 已绑定项目 ${leadRole.scopeProject}，不能设为 ${slug} 主责` });
      return true;
    }

    const bindSessionId = String(body.sessionId || "").trim();
    let existingSess = null;
    if (bindSessionId) {
      existingSess = db.getRoleSession(bindSessionId);
      if (!existingSess) {
        sendJson(res, 404, { error: `会话不存在: ${bindSessionId}` });
        return true;
      }
      const sessRole = registry.get(existingSess.role_id);
      if (!sessRole) {
        sendJson(res, 404, { error: `会话所属岗位不存在: ${existingSess.role_id}` });
        return true;
      }
      if (!canManageRole(sessRole.id)) {
        sendJson(res, 403, { error: `越权拦截：${callerId} 无权绑定岗位 ${sessRole.id} 的会话` });
        return true;
      }
    }

    // Validate all initial members BEFORE writing project.json or modifying sessions
    const rawMembers = Array.isArray(body.members) ? body.members : [];
    const candidateIds = [...new Set([...rawMembers.map((x) => String(x || "").trim()).filter(Boolean), ownerRoleId])];
    const initialMembers = [];
    const initialTempMembers = [];
    for (const rid of candidateIds) {
      const r = registry.get(rid);
      if (!r) continue;
      if (r.scopeProject && r.scopeProject !== slug) {
        sendJson(res, 400, { error: `实习生 ${rid} 已绑定项目 ${r.scopeProject}，不能加入 ${slug}` });
        return true;
      }
      if (r.scopeProject === slug) initialTempMembers.push(rid);
      else initialMembers.push(rid);
    }

    const { manifest, dir } = createOrBindProject(paths.companyDir, {
      slug,
      name: body.name,
      ...(body.stage !== undefined ? { stage: body.stage } : {}),
      ...(body.rules !== undefined ? { rules: body.rules } : {}),
      lead: leadId,
      members: initialMembers,
      tempMembers: initialTempMembers,
      summary: body.summary || "",
      briefPath: body.briefPath,
    });
    let session = null;
    if (existingSess) {
      session = orchestrator.updateRoleTopicSession(existingSess.role_id, existingSess.id, {
        projectSlug: manifest.slug,
        title: body.keepTitle ? undefined : manifest.name,
      });
    } else if (body.createSession !== false) {
      session = db.findActiveSessionByProject(ownerRoleId, manifest.slug) || orchestrator.createRoleTopicSession(ownerRoleId, {
        title: manifest.name,
        cwd: dir,
        createdBy: callerId,
        projectSlug: manifest.slug,
      });
    }
    const projects = listProjects(paths.companyDir);
    orchestrator.broadcast("projects_updated", { projects });
    sendJson(res, 200, { ok: true, project: manifest, session, projects });
    return true;
  }
  const projectGetMatch = pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9_-]*)$/i);
  if (projectGetMatch && req.method === "GET") {
    const slug = normalizeProjectSlug(projectGetMatch[1]);
    const project = readProjectManifest(paths.companyDir, slug);
    if (!project) {
      sendJson(res, 404, { error: `项目不存在: ${slug}` });
      return true;
    }
    const sessions = db.db
      .prepare("SELECT * FROM role_sessions WHERE project_slug = ? ORDER BY updated_at DESC")
      .all(slug)
      .map((r) => db._hydrateRoleSession(r));
    sendJson(res, 200, { project, sessions });
    return true;
  }
  const projectMembersMatch = pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9_-]*)\/members$/i);
  if (projectMembersMatch && req.method === "POST") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req);
    const callerId = getCallerRoleId(req, url, body);
    const callerRole = callerId === "owner" ? null : registry.get(callerId);
    const slug = normalizeProjectSlug(projectMembersMatch[1]);
    const existing = readProjectManifest(paths.companyDir, slug);
    if (!existing) {
      sendJson(res, 404, { error: `项目不存在: ${slug}` });
      return true;
    }
    const leadRole = existing.lead && existing.lead !== "owner" ? registry.get(existing.lead) : null;
    const allowedToInvite =
      callerId === "owner" ||
      callerId === "ceo" ||
      callerId === existing.lead ||
      Boolean(leadRole && checkRoleControlPermission(callerId, callerRole, leadRole));
    if (!allowedToInvite) {
      sendJson(res, 403, { error: "权限不足：无权向项目拉入成员" });
      return true;
    }
    const roleId = String(body.roleId || "").trim();
    const role = registry.get(roleId);
    if (!role) {
      sendJson(res, 404, { error: `岗位不存在: ${roleId}` });
      return true;
    }
    if (role.scopeProject && role.scopeProject !== slug) {
      sendJson(res, 400, { error: `实习生 ${roleId} 已绑定项目 ${role.scopeProject}，不能拉入 ${slug}` });
      return true;
    }
    // Never trust body.isTemp to spoof permanent/intern status; derive strictly from role.scopeProject.
    const isTemp = Boolean(role.scopeProject === slug);
    const project = addProjectMember(paths.companyDir, slug, roleId, { isTemp });
    const dir = projectDir(paths.companyDir, slug);
    const session = db.findActiveSessionByProject(roleId, slug) || orchestrator.createRoleTopicSession(roleId, {
      title: project.name,
      cwd: dir,
      createdBy: callerId,
      projectSlug: slug,
    });
    const projects = listProjects(paths.companyDir);
    orchestrator.broadcast("projects_updated", { projects });
    orchestrator.broadcast("org_updated", { employees: orchestrator.getEmployeeSnapshots() });
    sendJson(res, 200, { ok: true, project, session, projects });
    return true;
  }
  const projectArchiveMatch = pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9_-]*)\/archive$/i);
  if (projectArchiveMatch && req.method === "POST") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req).catch(() => ({}));
    const callerId = getCallerRoleId(req, url, body);
    const slug = normalizeProjectSlug(projectArchiveMatch[1]);
    const existing = readProjectManifest(paths.companyDir, slug);
    if (!existing) {
      sendJson(res, 404, { error: `项目不存在: ${slug}` });
      return true;
    }
    if (callerId !== "owner" && callerId !== "ceo" && callerId !== existing.lead) {
      sendJson(res, 403, { error: "权限不足：仅老板、CEO 或项目主责可归档该项目" });
      return true;
    }
    const leftoverFiles = listRoleWorkspaceLeftovers(paths.companyDir, existing.tempMembers);
    const project = archiveProjectManifest(paths.companyDir, slug);
    const archivedSessions = db.archiveSessionsByProject(slug);
    const affectedRoles = new Set(archivedSessions.map((s) => s.role_id));
    for (const rid of affectedRoles) {
      orchestrator.broadcast("sessions_updated", { roleId: rid, sessions: orchestrator.getRoleSessions(rid) });
    }
    const retiredTempRoles = [];
    if (body.retireTempMembers === true || body.deleteTempMembers === true) {
      for (const tempId of existing.tempMembers) {
        const tempRole = registry.get(tempId);
        if (tempRole && tempRole.scopeProject === slug) {
          await orchestrator.deleteRole(tempId, {
            requestedBy: callerId,
            reason: `项目「${existing.name}」归档裁撤临时成员`,
          });
          retiredTempRoles.push(tempId);
        }
      }
    }
    const projects = listProjects(paths.companyDir);
    orchestrator.broadcast("projects_updated", { projects });
    orchestrator.broadcast("org_updated", { employees: orchestrator.getEmployeeSnapshots() });
    sendJson(res, 200, {
      ok: true,
      project,
      archivedSessionIds: archivedSessions.map((s) => s.id),
      retiredTempRoles,
      leftoverFiles,
      projects,
    });
    return true;
  }

  // Roles CRUD & actions
  if (req.method === "GET" && pathname === "/api/roles") {
    const full = url.searchParams.get("full") === "1" || url.searchParams.get("full") === "true";
    const includeInterns = url.searchParams.get("includeInterns") === "1" || url.searchParams.get("all") === "1";
    const scopeProject = (url.searchParams.get("scopeProject") || "").trim();
    const snapshots = orchestrator.getEmployeeSnapshots().filter((emp) => {
      if (includeInterns) return true;
      if (!emp.scopeProject) return true;
      return Boolean(scopeProject && emp.scopeProject === scopeProject);
    });
    sendJson(res, 200, {
      roles: full ? snapshots : snapshots.map(slimEmployee),
    });
    return true;
  }
  if (req.method === "POST" && pathname === "/api/roles") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req);
    const callerId = getCallerRoleId(req, url, body);
    const { callerRole: _omitCaller, requestedBy: _omitReq, ...roleSpec } = body || {};
    const callerRole = callerId === "owner" ? null : registry.get(callerId);
    const prev = roleSpec.id ? registry.get(roleSpec.id) : null;
    if (!prev && callerRole && Number(callerRole.tier) === 2) {
      if (roleSpec.reportsTo === undefined || roleSpec.reportsTo === "") roleSpec.reportsTo = callerRole.id;
      if (roleSpec.tier === undefined || roleSpec.tier === "") roleSpec.tier = 3;
    }
    const perm = checkOrgManagementPermission({
      callerId,
      callerRole,
      action: prev ? "update" : "create",
      targetId: roleSpec.id || "",
      existingTarget: prev,
      nextSpec: roleSpec,
      companyConfig: configStore.loadConfig(),
    });
    if (!perm.ok) {
      sendJson(res, perm.status || 403, { error: perm.error });
      return true;
    }
    const catalog = getRuntimeCatalog(configStore.loadConfig(), configStore.loadLocalEnv(), { probeLiveCli: false });
    const pi = catalog.runtimes.pi;
    if (!prev && roleSpec.runtime === "pi" && roleSpec.model === undefined &&
        (!roleSpec.provider || roleSpec.provider === pi.defaultProvider)) {
      roleSpec.provider = pi.defaultProvider;
      roleSpec.model = pi.defaultModel;
      roleSpec.thinking ??= pi.defaultThinking;
    }
    const validation = validateRoleRuntimeConfig(roleSpec, catalog);
    if (!validation.ok) {
      sendJson(res, 400, { error: validation.errors.join("；"), errors: validation.errors });
      return true;
    }
    let saved;
    try {
      saved = registry.saveRole(roleSpec);
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return true;
    }
    if (prev && (prev.runtime !== saved.runtime || prev.model !== saved.model || prev.provider !== saved.provider)) {
      orchestrator.resetCircuitBreaker(saved.id);
    }
    let projectSession = null;
    if (saved.scopeProject && readProjectManifest(paths.companyDir, saved.scopeProject)) {
      const proj = addProjectMember(paths.companyDir, saved.scopeProject, saved.id, { isTemp: true });
      projectSession = db.findActiveSessionByProject(saved.id, saved.scopeProject) || orchestrator.createRoleTopicSession(saved.id, {
        title: proj.name,
        cwd: projectDir(paths.companyDir, saved.scopeProject),
        createdBy: callerId,
        projectSlug: saved.scopeProject,
      });
      orchestrator.broadcast("projects_updated", { projects: listProjects(paths.companyDir) });
    }
    sendJson(res, 200, {
      role: roleApiView(saved),
      ...(projectSession ? { session: projectSession } : {}),
      employees: orchestrator.getEmployeeSnapshots(),
    });
    return true;
  }

  const runEventsMatch = pathname.match(/^\/api\/runs\/([a-z0-9-]+)\/events$/i);
  if (runEventsMatch && req.method === "GET") {
    if (getCallerRoleId(req, url) !== "owner") {
      sendJson(res, 403, { error: "仅老板可以查看运行轨迹明细" });
      return true;
    }
    const runId = runEventsMatch[1];
    const run = db.getRun(runId);
    if (!run) {
      sendJson(res, 404, { error: "Run not found" });
      return true;
    }
    sendJson(res, 200, { runId, events: db.listRunTraceEvents(runId, 120) });
    return true;
  }

  const roleMatch = pathname.match(/^\/api\/roles\/([a-z0-9-]+)$/);
  if (roleMatch && req.method === "GET") {
    const id = roleMatch[1];
    const role = registry.get(id);
    if (!role) {
      sendJson(res, 404, { error: "Role not found" });
      return true;
    }
    const owner = getCallerRoleId(req, url) === "owner";
    const state = orchestrator.getEmployeeState(id);
    const runs = db.listRunsByRole(id, 20);
    const events = db.listRoleRestoreEvents(id, state?.activeRunId, 100);
    const runById = new Map(runs.map(run => [run.id, run]));
    sendJson(res, 200, {
      role: roleApiView(role),
      ...(owner && { promptPreview: orchestrator.buildRolePromptPreview(role) }),
      activeSession: db.getActiveSession(id),
      sessionHistory: db.listSessionHistory(id, 10),
      state,
      runs: owner ? runs : runs.filter(run => !isOwnerDirectRun(run)),
      events: owner ? events : events.filter(event =>
        !JSON.parse(event.payload_json || "{}")?.ownerDirect &&
        !isOwnerDirectRun(runById.get(event.run_id) ?? db.getRun(event.run_id))),
      availablePrechecks: listAvailablePrechecks(),
    });
    return true;
  }
  if (roleMatch && req.method === "DELETE") {
    if (rejectIfDraining()) return true;
    const body = await readJsonBody(req).catch(() => ({}));
    const callerId = getCallerRoleId(req, url, body);
    const callerRole = callerId === "owner" ? null : registry.get(callerId);
    const targetId = roleMatch[1];
    const existing = registry.get(targetId);
    const perm = checkOrgManagementPermission({
      callerId,
      callerRole,
      action: "delete",
      targetId,
      existingTarget: existing,
      companyConfig: configStore.loadConfig(),
    });
    if (!perm.ok) {
      sendJson(res, perm.status || 403, { error: perm.error });
      return true;
    }
    if (!existing) {
      sendJson(res, 404, { error: "Role not found" });
      return true;
    }
    const cleanup = await orchestrator.deleteRole(targetId, { requestedBy: callerId });
    sendJson(res, 200, { ok: true, ...cleanup, employees: orchestrator.getEmployeeSnapshots() });
    return true;
  }

  const hasSessionModelFields = (body) =>
    ["runtime", "provider", "model", "thinking", "modelRuntime", "modelProvider", "modelId", "modelThinking"]
      .some((k) => body && body[k] !== undefined);

  const extractSessionModelInput = (body) => ({
    runtime: body?.runtime ?? body?.modelRuntime,
    provider: body?.provider ?? body?.modelProvider,
    model: body?.model ?? body?.modelId,
    thinking: body?.thinking ?? body?.modelThinking,
  });

  const checkSessionPermission = (callerId, role, res, verb = "修改") => {
    const callerRole = callerId === "owner" ? null : registry.get(callerId);
    if (callerId !== role.id && !checkRoleControlPermission(callerId, callerRole, role)) {
      sendJson(res, 403, { error: `权限不足：${callerId} 无权${verb}岗位 ${role.id} 的会话` });
      return false;
    }
    return true;
  };

  const handleSessionModelPatch = async (role, sessionId) => {
    const body = await readJsonBody(req);
    const callerId = getCallerRoleId(req, url, body);
    if (!checkSessionPermission(callerId, role, res, "切换")) return true;
    const result = orchestrator.updateRoleSessionModel(role.id, sessionId, {
      ...extractSessionModelInput(body),
      updatedBy: callerId,
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  };

  const handleSessionCompositePatch = async (role, sessionId) => {
    const body = await readJsonBody(req);
    const callerId = getCallerRoleId(req, url, body);
    if (!checkSessionPermission(callerId, role, res, "修改")) return true;
    const result = orchestrator.updateRoleTopicSessionWithModel(role.id, sessionId, {
      title: body.title,
      status: body.status,
      cwd: body.cwd,
      resourceLocks: body.resourceLocks,
      projectSlug: body.projectSlug ?? body.project_slug,
      modelPatch: hasSessionModelFields(body) ? extractSessionModelInput(body) : null,
      updatedBy: callerId,
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  };

  const resolveRoleForDirectSession = (sessionId) => {
    const existing = db.getRoleSession(sessionId);
    if (existing) {
      const role = registry.get(existing.role_id);
      return role ? { role, exists: true } : { errorStatus: 404, error: "Role not found" };
    }
    if (sessionId.startsWith("sess-default-")) {
      const guessedRoleId = sessionId.slice("sess-default-".length);
      const guessedRole = registry.get(guessedRoleId);
      if (guessedRole) return { role: guessedRole, exists: false };
    }
    return { errorStatus: 404, error: `Session not found: ${sessionId}` };
  };

  const roleSessionModelMatch = pathname.match(/^\/api\/roles\/([a-z0-9-]+)\/sessions\/([a-z0-9-]+)\/model$/i);
  if (roleSessionModelMatch && req.method === "PATCH") {
    const [, id, sessionId] = roleSessionModelMatch;
    const role = registry.get(id);
    if (!role) {
      sendJson(res, 404, { error: "Role not found" });
      return true;
    }
    return handleSessionModelPatch(role, sessionId);
  }

  const directSessionModelMatch = pathname.match(/^\/api\/sessions\/([a-z0-9-]+)\/model$/i);
  if (directSessionModelMatch && req.method === "PATCH") {
    const sessionId = directSessionModelMatch[1];
    const resolved = resolveRoleForDirectSession(sessionId);
    if (!resolved.role) {
      sendJson(res, resolved.errorStatus, { error: resolved.error });
      return true;
    }
    return handleSessionModelPatch(resolved.role, sessionId);
  }

  const roleSessionsMatch = pathname.match(/^\/api\/roles\/([a-z0-9-]+)\/sessions(?:\/([a-z0-9-]+))?$/i);
  if (roleSessionsMatch) {
    const [, id, sessionId] = roleSessionsMatch;
    const role = registry.get(id);
    if (!role) {
      sendJson(res, 404, { error: "Role not found" });
      return true;
    }
    if (req.method === "GET" && !sessionId) {
      const includeArchived =
        url.searchParams.get("includeArchived") === "1" || url.searchParams.get("includeArchived") === "true";
      sendJson(res, 200, { roleId: id, sessions: orchestrator.getRoleSessions(id, { includeArchived }) });
      return true;
    }
    if (req.method === "POST" && !sessionId) {
      if (rejectIfDraining()) return true;
      const body = await readJsonBody(req);
      const callerId = getCallerRoleId(req, url, body);
      if (!checkSessionPermission(callerId, role, res, "创建")) return true;
      const modelInput = hasSessionModelFields(body) ? extractSessionModelInput(body) : null;
      const session = orchestrator.createRoleTopicSession(id, {
        title: body.title,
        cwd: body.cwd || "",
        resourceLocks: body.resourceLocks || body.locks || [],
        createdBy: callerId,
        projectSlug: body.projectSlug || body.project_slug || "",
        ...(modelInput
          ? {
              modelRuntime: modelInput.runtime,
              modelProvider: modelInput.provider,
              modelId: modelInput.model,
              modelThinking: modelInput.thinking,
            }
          : {}),
      });
      sendJson(res, 200, { ok: true, session });
      return true;
    }
    if (req.method === "PATCH" && sessionId) {
      return handleSessionCompositePatch(role, sessionId);
    }
  }

  const directSessionPatch = pathname.match(/^\/api\/sessions\/([a-z0-9-]+)$/i);
  if (directSessionPatch && req.method === "PATCH") {
    const sessionId = directSessionPatch[1];
    const resolved = resolveRoleForDirectSession(sessionId);
    if (!resolved.role) {
      sendJson(res, resolved.errorStatus || 404, { error: resolved.error || `Session not found: ${sessionId}` });
      return true;
    }
    return handleSessionCompositePatch(resolved.role, sessionId);
  }

  const roleActionMatch = pathname.match(
    /^\/api\/roles\/([a-z0-9-]+)\/(trigger|pause|resume|reset-breaker|new-session|abort|steer)$/
  );
  if (roleActionMatch && req.method === "POST") {
    const [, id, action] = roleActionMatch;
    const role = registry.get(id);
    if (!role && !(id === REVIEWER && action === "abort")) {
      sendJson(res, 404, { error: "Role not found" });
      return true;
    }
    if (action === "abort") {
      const body = await readJsonBody(req);
      const reviewAbort = orchestrator.isReviewAbort(id, body?.taskId);
      const callerId = getCallerRoleId(req, url, body);
      const callerRole = callerId === "owner" ? null : registry.get(callerId);
      const privileged = callerId === "owner" || callerId === "ceo";
      const allowed = reviewAbort ? privileged || Number(callerRole?.tier) === 2 : checkRoleControlPermission(callerId, callerRole, role);
      if (!allowed) {
        sendJson(res, 403, { error: `越权拦截：${callerId} 无权中止岗位 ${id} 的当前任务` });
        return true;
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw Object.assign(new Error("中止请求必须为对象"), { status: 400 });
      }
      for (const key of ["taskId", "runId", "sessionId"]) {
        if (key in body && body[key] !== undefined && (typeof body[key] !== "string" || !body[key].trim())) {
          throw Object.assign(new Error(`${key} 必须为非空字符串`), { status: 400 });
        }
      }
      const result = orchestrator.abortRoleRun(id, {
        requestedBy: callerId, reason: body.reason || `由 ${callerId} 手动中止当前任务`, taskId: body.taskId, runId: body.runId, sessionId: body.sessionId ?? null,
      });
      if (reviewAbort && !privileged && !result.aborted && orchestrator.activeReviewControllers.size > 0) {
        sendJson(res, 403, { error: "越权拦截：仅可中止自己发起的独立审阅" });
        return true;
      }
      sendJson(res, 200, result);
      return true;
    }
    if (action === "steer") {
      const body = await readJsonBody(req).catch(() => ({}));
      const callerId = getCallerRoleId(req, url, body);
      const callerRole = callerId === "owner" ? null : registry.get(callerId);
      if (!checkRoleControlPermission(callerId, callerRole, role)) {
        sendJson(res, 403, { error: `越权拦截：${callerId} 无权纠偏岗位 ${id}` });
        return true;
      }
      const message = String(body.message || "").trim();
      if (!message) {
        sendJson(res, 400, { error: "纠偏指令 message 不能为空" });
        return true;
      }
      sendJson(
        res,
        200,
        orchestrator.steerRole(id, {
          requestedBy: callerId,
          message,
          taskId: body.taskId || null,
          sessionId: body.sessionId || null,
          callerSessionId: body.callerSessionId || null,
          queue: body.queue === true || ["queue", "queue_coalesce"].includes(String(body.deliveryMode || "").trim().toLowerCase()),
        })
      );
      return true;
    }
    if (action === "new-session" || action === "reset-breaker") {
      const session = action === "new-session";
      const body = session ? await readJsonBody(req) : await readJsonBody(req).catch(() => ({}));
      const legacyCaller = session && body?.resetBy && !url.searchParams.get("callerRole");
      const callerId = getCallerRoleId(req, url, legacyCaller ? { ...body, requestedBy: body.requestedBy || body.resetBy } : body);
      const callerRole = registry.get(callerId);
      const permittedTarget = callerId === "owner" || callerId === "ceo" || Number(role.tier ?? 3) === 3;
      if (!permittedTarget || !checkRoleControlPermission(callerId, callerRole, role)) {
        sendJson(res, 403, { error: `权限不足：${callerId} 无权重置岗位 ${id}` });
        return true;
      }
      const result = session
        ? orchestrator.resetEmployeeSession(id, { resetBy: callerId, reason: body?.reason || "手动开启新会话", sessionId: body?.sessionId || null })
        : { ok: true, state: orchestrator.resetCircuitBreaker(id) };
      sendJson(res, 200, result);
      return true;
    }
    const body = await readJsonBody(req);
    const callerId = getCallerRoleId(req, url, body);
    if (!checkRoleControlPermission(callerId, registry.get(callerId), role)) {
      sendJson(res, 403, { error: `权限不足：${callerId} 无权控制岗位 ${id}` });
      return true;
    }
    if (action === "pause") {
      registry.saveRole({ ...role, enabled: false });
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (action === "resume") {
      registry.saveRole({ ...role, enabled: true });
      orchestrator.resetCircuitBreaker(id);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (action === "trigger") {
      if (rejectIfDraining()) return true;
      const resList = await scheduler.evaluateTriggers({ forceRoleId: id, ignoreCooldown: true });
      sendJson(res, 200, { results: resList.map(({ promise, ...rest }) => rest) });
      return true;
    }
  }

  return false;
}
