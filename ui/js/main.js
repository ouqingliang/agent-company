import { store } from "./store.js";
import { api, getAuthStatus, loginWithToken, logoutSession, setUnauthorizedHandler } from "./api.js";
import { esc } from "./markdown.js";
import { formatDrainingDetail, resolveConnectionState } from "./connection-state.js";
import { meetingTabLabel, refreshMeetings, renderMeetings } from "./views/meetings-view.js";
import { renderTopbar, updateMobileRole } from "./views/topbar.js";
import { renderSidebar } from "./views/sidebar.js";
import {
  DEFAULT_CEO_SESSION_ID,
  bindDecisionGestures,
  chatRoomKey,
  getPinnedChatList,
  renderCeoChat,
  renderCeoSessionModelBar,
  renderCeoTopicBar,
  renderCeoTrippedBanner,
  renderLiveStrip,
  recordLiveEvent,
  renderInlineLiveTurn,
  resolveCeoSessionTitle,
  restoreLiveTurn,
  updateChatMessage,
  updateDirectControls,
} from "./views/ceo-office.js";
import { renderRoleEditor } from "./views/role-editor.js";
import { openOrgGraph, updateOrgGraph } from "./views/org-graph-view.js";
import { openUsagePanel } from "./views/usage-view.js";
import { openSystemHub, updateSystemAlerts, updateSystemSchedule } from "./views/system-hub.js";
import {
  closeFilePanel,
  closeModal,
  openArchiveProjectModal,
  openImageLightbox,
  openInviteProjectMemberModal,
  openMarkdownReaderModal,
  openNewCeoTopicModal,
  openNewRoleModal,
} from "./views/modals.js";
import { initMermaidObserver } from "./mermaid-render.js";
import {
  isDesktopApp,
  showToast,
  showConfirm,
  updateReconnectBar,
  initDesktopLayout,
  initKeyboardShortcuts,
  toggleSidebar,
} from "./desktop-ux.js";

export const CEO_DRAFT_STORAGE_KEY = "agent_company_ceo_draft";

let loadedBootCommit = "";
let reloadScheduled = false;
let highlightTimer = null;
let mobileNavSeq = 0;

export function shouldReloadForBootCommit(currentCommit, incomingCommit) {
  const cur = String(currentCommit || "").trim();
  const inc = String(incomingCommit || "").trim();
  return Boolean(cur && inc && cur !== inc);
}

export function reloadPagePreservingDraft({
  storage = typeof globalThis.sessionStorage !== "undefined" ? globalThis.sessionStorage : null,
  loc = typeof globalThis.window !== "undefined" ? globalThis.window.location : null,
} = {}) {
  try {
    const drafts = { ...(store.ceoDrafts || {}) };
    if (store.selectedRoleId === "ceo") {
      const inputDraft = safeGetEl("ceoInput")?.value;
      const curKey = store.ceoViewMode === "overview" ? "__overview__" : (store.selectedCeoSessionId || DEFAULT_CEO_SESSION_ID);
      if (inputDraft !== undefined) drafts[curKey] = String(inputDraft);
    }
    const nonEmpty = Object.fromEntries(Object.entries(drafts).filter(([, v]) => String(v || "").length > 0));
    if (Object.keys(nonEmpty).length > 0 && storage?.setItem) {
      storage.setItem(
        CEO_DRAFT_STORAGE_KEY,
        JSON.stringify({
          drafts: nonEmpty,
          viewMode: store.ceoViewMode,
          sessionId: store.selectedCeoSessionId || DEFAULT_CEO_SESSION_ID,
        })
      );
    }
  } catch {}
  loc?.reload?.();
}

export function restoreCeoDraftFromSession(storage = typeof globalThis.sessionStorage !== "undefined" ? globalThis.sessionStorage : null) {
  try {
    const saved = storage?.getItem?.(CEO_DRAFT_STORAGE_KEY);
    if (!saved) return;
    storage.removeItem?.(CEO_DRAFT_STORAGE_KEY);
    let parsed = null;
    try { parsed = JSON.parse(saved); } catch {}
    store.ceoDrafts ??= Object.create(null);
    if (parsed && typeof parsed === "object" && parsed.drafts && typeof parsed.drafts === "object") {
      for (const [k, v] of Object.entries(parsed.drafts)) {
        if (typeof v === "string" && v && !store.ceoDrafts[k]) store.ceoDrafts[k] = v;
      }
      if (parsed.viewMode === "overview" || parsed.viewMode === "topic") {
        store.ceoViewMode = parsed.viewMode;
        if (parsed.sessionId) store.selectedCeoSessionId = parsed.sessionId;
        store.ceoViewInitialized = true;
      }
      const curKey = store.ceoViewMode === "overview" ? "__overview__" : (store.selectedCeoSessionId || DEFAULT_CEO_SESSION_ID);
      if (store.ceoDrafts[curKey]) store.ceoDraft = store.ceoDrafts[curKey];
    } else {
      if (!store.ceoDrafts[DEFAULT_CEO_SESSION_ID]) store.ceoDrafts[DEFAULT_CEO_SESSION_ID] = saved;
      if (!store.ceoDraft) store.ceoDraft = saved;
    }
  } catch {}
}

function handleIncomingBootCommit(incomingCommit) {
  const inc = String(incomingCommit || "").trim();
  if (!inc) return;
  if (!loadedBootCommit) {
    loadedBootCommit = inc;
    return;
  }
  if (shouldReloadForBootCommit(loadedBootCommit, inc) && !reloadScheduled) {
    reloadScheduled = true;
    showToast("检测到新版本界面，正在自动平滑刷新...", "info", 2000);
    setTimeout(() => reloadPagePreservingDraft(), 350);
  }
}

let eventSource = null;
let sseReconnectTimer = null;
let sseRetryAttempt = 0;
let hadConnectedOnce = false;
let authBlocked = false;

let runtimeCatalogPromise = null;
const roleDetailPromises = new Map();

function safeGetEl(id) {
  return typeof document !== "undefined" ? document.getElementById(id) : null;
}

function upsertById(list = [], item, { prepend = true } = {}) {
  if (!item || item.id === undefined) return list;
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...item };
  } else if (prepend) {
    list.unshift(item);
  } else {
    list.push(item);
  }
  return list;
}

function stopSseLoop() {
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (eventSource) {
    try {
      eventSource.close();
    } catch {}
    eventSource = null;
  }
}

function showAuthOverlay(errorMsg = "") {
  authBlocked = true;
  closeModal();
  stopSseLoop();
  const overlay = safeGetEl("authOverlay");
  const errEl = safeGetEl("authError");
  const input = safeGetEl("authTokenInput");
  if (!overlay) return;
  overlay.classList.remove("hidden");
  if (errEl) {
    errEl.textContent = errorMsg || "";
    errEl.classList.toggle("hidden", !errorMsg);
  }
  if (input) {
    setTimeout(() => input.focus(), 40);
  }
}

function hideAuthOverlay() {
  authBlocked = false;
  const overlay = safeGetEl("authOverlay");
  const errEl = safeGetEl("authError");
  const input = safeGetEl("authTokenInput");
  if (overlay) overlay.classList.add("hidden");
  if (errEl) {
    errEl.textContent = "";
    errEl.classList.add("hidden");
  }
  if (input) input.value = "";
}

function setMobilePane(target) {
  if (typeof window !== "undefined" && window.innerWidth <= 1080) {
    closeFilePanel();
  }
  document.body.classList.toggle("mobile-pane-sidebar", target === "sidebar");
  document.querySelectorAll("#mobileNav [data-mobile-tab]").forEach(btn => {
    const active = btn.dataset.mobileTab === (target === "main" && store.activeTab === "meetings" ? "meetings" : target);
    btn.classList.toggle("active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
}

function showOrgGraph(event) {
  if (typeof window !== "undefined" && window.innerWidth <= 1080) closeFilePanel();
  openOrgGraph({
    opener: event?.currentTarget,
    navigate(id, action) {
      selectRole(id, action === "config" ? "config" : "chat");
      if (action === "chat") safeGetEl("ceoInput")?.focus();
      if (action === "new") safeGetEl("actNewSession")?.click();
    },
  });
}

function showSystem(tab, opener) {
  openSystemHub(tab, {
    opener,
    onPending: jumpToChat,
    onReload: () => reloadPagePreservingDraft(),
    onLogout: async () => {
      await logoutSession();
      showAuthOverlay();
    },
  });
}

function refreshTopbar() {
  renderTopbar({
    onSidebar: toggleSidebar,
    onRoster: () => setMobilePane(document.body.classList.contains("mobile-pane-sidebar") ? "main" : "sidebar"),
    onSettings: () => switchTab(store.activeTab === "config" ? "chat" : "config"),
    onOrg: showOrgGraph,
    onUsage: event => openUsagePanel({ opener: event?.currentTarget }),
    onSystem: event => showSystem("services", event.currentTarget),
    onPaused: event => showSystem("run", event.currentTarget),
    onPending: () => jumpToChat(),
  });
  updateSystemAlerts();
}

function setConnectionState(state, detail = "") {
  const resolved = resolveConnectionState({
    requestedState: state,
    requestedDetail: detail,
    draining: store.draining,
  });
  store.connectionState = resolved.state;
  store.connectionDetail = resolved.detail;
  updateReconnectBar(resolved.state, resolved.detail);
  if (safeGetEl("topbar")) refreshTopbar();
}

export async function ensureRuntimeCatalogLoaded() {
  if (store.runtimeCatalog) return store.runtimeCatalog;
  if (runtimeCatalogPromise) return runtimeCatalogPromise;
  runtimeCatalogPromise = api("/api/runtime-catalog")
    .then((cat) => {
      const hadCatalog = Boolean(store.runtimeCatalog);
      store.runtimeCatalog = cat;
      if (!hadCatalog) {
        if (store.activeTab === "config" && safeGetEl("mainBody")) renderMain();
        else if (store.selectedRoleId === "ceo" && store.activeTab === "chat" && safeGetEl("ceoSessionModelBarBox")) {
          renderCeoSessionModelBar({ force: true, fromCatalogLoad: true });
        }
      }
      return cat;
    })
    .finally(() => {
      runtimeCatalogPromise = null;
    });
  return runtimeCatalogPromise;
}

export async function loadSelectedRoleDetail(roleId = store.selectedRoleId) {
  const id = roleId;
  if (!id) return null;
  if (roleDetailPromises.has(id)) return roleDetailPromises.get(id);
  const p = api(`/api/roles/${id}`)
    .then((detail) => {
      store.roleDetails[id] = detail;
      if (Array.isArray(detail?.availablePrechecks)) {
        store.availablePrechecks = detail.availablePrechecks;
      }
      if (
        store.selectedRoleId === id &&
        store.activeTab === "config" &&
        safeGetEl("mainBody")
      ) {
        renderMain();
      }
      return detail;
    })
    .catch((err) => {
      console.error(err);
      return null;
    })
    .finally(() => {
      roleDetailPromises.delete(id);
    });
  roleDetailPromises.set(id, p);
  return p;
}

async function loadRoleSessions(roleId, { includeArchived = Boolean(store.roleShowArchived?.[roleId]) } = {}) {
  if (roleId === "ceo") return loadCeoSessions({ includeArchived });
  const qs = includeArchived ? "?includeArchived=1" : "";
  const data = await api(`/api/roles/${encodeURIComponent(roleId)}/sessions${qs}`);
  const all = Array.isArray(data?.sessions) ? data.sessions : [];
  store.roleSessions ??= Object.create(null);
  store.roleArchivedSessions ??= Object.create(null);
  store.roleSessions[roleId] = all.filter((s) => s.status !== "archived");
  if (includeArchived) {
    store.roleArchivedSessions[roleId] = all.filter((s) => s.status === "archived");
  }
  const emp = store.employees.find((e) => e.id === roleId);
  if (emp) emp.activeSessions = store.roleSessions[roleId];
  if (store.selectedRoleId === roleId && store.activeTab === "chat" && safeGetEl("ceoTopicBarBox")) {
    renderCeoTopicBar(ceoTopicHandlers, roleId);
    renderSidebar({ onSelectRole: selectRole });
  }
  return all;
}

async function loadRoleMessages(roleId, { incremental = false, sessionId = null } = {}) {
  const targetSess = sessionId || store.selectedSessionByRole?.[roleId] || `sess-default-${roleId}`;
  const roomKey = chatRoomKey(roleId, targetSess);
  const room = store.roleMessages[roomKey] ??= { messages: [], hasMore: false, draft: "", loaded: false };
  const isCustomSess = targetSess !== `sess-default-${roleId}`;
  const isActiveView = () =>
    store.selectedRoleId === roleId &&
    store.activeTab === "chat" &&
    (store.selectedSessionByRole?.[roleId] || `sess-default-${roleId}`) === targetSess;
  try {
    const qs = isCustomSess ? `sessionId=${encodeURIComponent(targetSess)}&lite=1&limit=30` : "lite=1&limit=30";
    const page = await api(`/api/roles/${encodeURIComponent(roleId)}/messages?${qs}`);
    if (store.roleMessages[roomKey] !== room) return;
    if ((store.selectedSessionByRole?.[roleId] || `sess-default-${roleId}`) !== targetSess && !incremental) {
      // Still hydrate the requested session's own bucket cleanly without touching active DOM.
      const bucketById = new Map((page.messages || []).map((m) => [String(m.id), m]));
      const kindOrder = m => typeof m.id === "number" ? 1 : String(m.id).endsWith(":in") ? 0 : 2;
      room.messages = [...bucketById.values()].sort((a, b) =>
        String(a.created_at || "").localeCompare(String(b.created_at || "")) ||
        (kindOrder(a) - kindOrder(b)) ||
        (typeof a.id === "number" && typeof b.id === "number" ? a.id - b.id : String(a.id).localeCompare(String(b.id)))
      );
      room.hasMore = Boolean(page.hasMore);
      room.loaded = true;
      return;
    }
    const added = [];
    const byId = incremental ? new Map((room.messages || []).map((m) => [String(m.id), m])) : new Map();
    for (const m of page.messages || []) {
      const key = String(m.id);
      if (!byId.has(key)) added.push(m);
      byId.set(key, { ...(byId.get(key) || {}), ...m });
    }
    const kindOrder = m => typeof m.id === "number" ? 1 : String(m.id).endsWith(":in") ? 0 : 2;
    room.messages = [...byId.values()].sort((a, b) =>
      String(a.created_at || "").localeCompare(String(b.created_at || "")) ||
      (kindOrder(a) - kindOrder(b)) ||
      (typeof a.id === "number" && typeof b.id === "number" ? a.id - b.id : String(a.id).localeCompare(String(b.id)))
    );
    room.hasMore = Boolean(page.hasMore);
    if (incremental && safeGetEl("chatList")?.dataset?.role === roleId && isActiveView()) {
      for (const m of added) updateChatMessage(roleId, m);
      return;
    }
  } finally {
    if (store.roleMessages[roomKey] === room) room.loaded = true;
    if (!incremental && isActiveView()) renderMain();
  }
}

function activateTabLoaders(roleId, tabId) {
  if (roleId && tabId === "chat") {
    if (roleId !== "ceo") {
      loadRoleSessions(roleId, { includeArchived: true }).catch(() => {});
      loadRoleMessages(roleId).catch(err => showToast(err.message, "error"));
    }
    if (store.employees.find(e => e.id === roleId)?.state?.activeRunId) {
      loadSelectedRoleDetail(roleId).then(detail => {
        if (!detail) return;
        restoreLiveTurn(roleId, detail, store.employees.find(e => e.id === roleId)?.state);
        if (safeGetEl("chatList")) renderInlineLiveTurn(roleId);
      });
    }
  }
  if (roleId === "ceo" && tabId === "meetings") refreshMeetings().catch(err => showToast(err.message, "error"));
  if (tabId === "config") {
    loadSelectedRoleDetail(roleId).catch(() => {});
    ensureRuntimeCatalogLoaded().catch(() => {});
  }
}

export function mergeCeoMessages(existing = [], incoming = []) {
  if (!Array.isArray(incoming) || incoming.length === 0) return [];
  const byId = new Map();
  for (const m of existing || []) {
    if (m && m.id !== undefined && m.id !== null) byId.set(String(m.id), m);
  }
  return incoming.map((next) => {
    const prev = next && next.id !== undefined && next.id !== null ? byId.get(String(next.id)) : null;
    if (!prev) return next;
    const prevLen = String(prev.content ?? "").length;
    const nextLen = String(next.content ?? "").length;
    if (next.truncated === true && (!prev.truncated || prevLen > nextLen)) {
      return prev;
    }
    return next;
  });
}

const OVERVIEW_KINDS = new Set(["report", "briefing", "alert", "decision", "activity"]);
let ceoViewSeq = 0;

export function ceoMessageMatchesView(msg, { mode = store.ceoViewMode, sessionId = store.selectedCeoSessionId } = {}) {
  if (!msg) return false;
  if (mode === "overview") return OVERVIEW_KINDS.has(msg.kind);
  const msgSess = msg.session_id || DEFAULT_CEO_SESSION_ID;
  const curSess = sessionId || DEFAULT_CEO_SESSION_ID;
  return msgSess === curSess;
}

export async function loadProjects() {
  const data = await api("/api/projects");
  if (Array.isArray(data?.projects)) {
    store.projects = data.projects;
    renderSidebar({ onSelectRole: selectRole });
    if (store.activeTab === "chat" && safeGetEl("ceoTopicBarBox")) {
      renderCeoTopicBar(ceoTopicHandlers, store.selectedRoleId || "ceo");
    }
  }
  return store.projects;
}

export async function loadCeoSessions({ includeArchived = store.ceoShowArchived } = {}) {
  const qs = includeArchived ? "?includeArchived=1" : "";
  const data = await api(`/api/roles/ceo/sessions${qs}`);
  const all = Array.isArray(data?.sessions) ? data.sessions : [];
  store.ceoSessions = all.filter((s) => s.status !== "archived");
  if (includeArchived) {
    store.ceoArchivedSessions = all.filter((s) => s.status === "archived");
  }
  const ceoEmp = store.employees.find((e) => e.id === "ceo");
  if (ceoEmp) ceoEmp.activeSessions = store.ceoSessions;
  if (store.selectedRoleId === "ceo" && store.activeTab === "chat" && safeGetEl("ceoTopicBarBox")) {
    renderCeoTopicBar(ceoTopicHandlers, "ceo");
    renderLiveStrip();
    renderSidebar({ onSelectRole: selectRole });
  }
  return all;
}

async function fetchCeoMessagesForView({ mode = store.ceoViewMode, sessionId = store.selectedCeoSessionId, limit = 30 } = {}) {
  const query =
    mode === "overview"
      ? `view=overview&lite=1&limit=${limit}`
      : `sessionId=${encodeURIComponent(sessionId || DEFAULT_CEO_SESSION_ID)}&lite=1&limit=${limit}`;
  // An SSE event can arrive between the SQLite snapshot and the HTTP response.
  const current = store.ceoMessages;
  const offset = current.length;
  const page = await api(`/api/ceo/messages?${query}`);
  const ids = new Set(page.messages?.map(m => m.id));
  for (const m of current.slice(offset)) {
    if (!ids.has(m.id) && ceoMessageMatchesView(m, { mode, sessionId })) page.messages?.push(m);
  }
  return page;
}

export async function switchCeoView({ mode = "topic", sessionId = DEFAULT_CEO_SESSION_ID } = {}) {
  const targetMode = mode === "overview" ? "overview" : "topic";
  const targetSession = targetMode === "topic" ? (sessionId || DEFAULT_CEO_SESSION_ID) : store.selectedCeoSessionId;
  store.ceoViewMode = targetMode;
  if (targetMode === "topic") {
    store.selectedCeoSessionId = targetSession;
    if (store.ceoUnreadSessions) delete store.ceoUnreadSessions[targetSession];
  }
  renderSidebar({ onSelectRole: selectRole });
  const nextKey = targetMode === "overview" ? "__overview__" : targetSession;
  store.ceoDraft = Object.prototype.hasOwnProperty.call(store.ceoDrafts || {}, nextKey) ? store.ceoDrafts[nextKey] : "";

  const seq = ++ceoViewSeq;
  try {
    const res = await fetchCeoMessagesForView({ mode: targetMode, sessionId: targetSession });
    if (seq !== ceoViewSeq) return res;
    store.ceoMessages = Array.isArray(res?.messages) ? res.messages : [];
    store.ceoMessagesHasMore = Boolean(res?.hasMore);
    if (store.selectedRoleId === "ceo" && store.activeTab === "chat" && safeGetEl("mainBody")) {
      renderMain();
    }
    return res;
  } catch (err) {
    showToast(err.message || "切换话题失败", "error");
    return null;
  }
}

export async function createCeoTopic({ title, cwd = "", projectSlug = "" } = {}) {
  const res = await api("/api/roles/ceo/sessions", {
    method: "POST",
    body: JSON.stringify({ title, cwd, ...(projectSlug ? { projectSlug } : {}) }),
  });
  const sess = res?.session;
  if (sess) {
    store.ceoSessions = [...(store.ceoSessions || []).filter((s) => s.id !== sess.id), sess];
    await switchCeoView({ mode: "topic", sessionId: sess.id });
    showToast(`已创建并进入话题「${sess.title}」`, "success", 2400);
  }
  return sess;
}

async function switchRoleSession(roleId, sessionId) {
  if (roleId === "ceo") return switchCeoView({ mode: "topic", sessionId });
  const target = sessionId || `sess-default-${roleId}`;
  store.selectedSessionByRole ??= Object.create(null);
  store.selectedSessionByRole[roleId] = target;
  if (store.roleUnreadSessions?.[roleId]) delete store.roleUnreadSessions[roleId][target];
  renderSidebar({ onSelectRole: selectRole });
  // Switch chat container & empty state immediately to the target session's own bucket
  // so messages from the previous session never linger while history loads.
  if (store.selectedRoleId === roleId && store.activeTab === "chat" && safeGetEl("mainBody")) {
    renderMain();
  }
  await loadRoleMessages(roleId, { incremental: false, sessionId: target });
}

async function createRoleTopic(roleId, { title, cwd = "", projectSlug = "" } = {}) {
  if (roleId === "ceo") return createCeoTopic({ title, cwd, projectSlug });
  const res = await api(`/api/roles/${encodeURIComponent(roleId)}/sessions`, {
    method: "POST",
    body: JSON.stringify({ title, cwd, ...(projectSlug ? { projectSlug } : {}) }),
  });
  const sess = res?.session;
  if (sess) {
    store.roleSessions ??= Object.create(null);
    store.roleSessions[roleId] = [...(store.roleSessions[roleId] || []).filter((s) => s.id !== sess.id), sess];
    await switchRoleSession(roleId, sess.id);
    showToast(`已创建并进入话题「${sess.title}」`, "success", 2400);
  }
  return sess;
}

async function archiveRoleTopic(roleId, sessionId) {
  if (roleId === "ceo") return archiveCeoTopic(sessionId);
  if (!sessionId || sessionId === `sess-default-${roleId}`) return null;
  const res = await api(`/api/roles/${encodeURIComponent(roleId)}/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "archived" }),
  });
  await loadRoleSessions(roleId, { includeArchived: true });
  if (store.selectedSessionByRole?.[roleId] === sessionId) {
    await switchRoleSession(roleId, `sess-default-${roleId}`);
  }
  showToast("已归档话题", "info", 2400);
  return res?.session || null;
}

async function unarchiveRoleTopic(roleId, sessionId) {
  if (roleId === "ceo") return unarchiveCeoTopic(sessionId);
  const res = await api(`/api/roles/${encodeURIComponent(roleId)}/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "active" }),
  });
  await loadRoleSessions(roleId, { includeArchived: true });
  await switchRoleSession(roleId, sessionId);
  showToast("已重新激活话题", "success", 2400);
  return res?.session || null;
}

export async function archiveCeoTopic(sessionId) {
  if (!sessionId || sessionId === DEFAULT_CEO_SESSION_ID) return null;
  const title = resolveCeoSessionTitle(sessionId);
  try {
    const res = await api(`/api/roles/ceo/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "archived" }),
    });
    await loadCeoSessions({ includeArchived: true });
    if (store.ceoViewMode === "topic" && store.selectedCeoSessionId === sessionId) {
      const hasOtherTopics = (store.ceoSessions || []).some((s) => s.kind === "topic");
      await switchCeoView(
        hasOtherTopics ? { mode: "overview" } : { mode: "topic", sessionId: DEFAULT_CEO_SESSION_ID }
      );
    } else if (store.selectedRoleId === "ceo" && store.activeTab === "chat" && safeGetEl("ceoTopicBarBox")) {
      renderCeoTopicBar(ceoTopicHandlers);
    }
    showToast(`已归档话题「${title}」（可在「已归档」随时查看或重新激活）`, "info", 3000);
    return res?.session || null;
  } catch (err) {
    showToast(err.message || "归档话题失败", "error");
    return null;
  }
}

export async function unarchiveCeoTopic(sessionId) {
  if (!sessionId) return null;
  const title = resolveCeoSessionTitle(sessionId);
  try {
    const res = await api(`/api/roles/ceo/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "active" }),
    });
    await loadCeoSessions({ includeArchived: true });
    await switchCeoView({ mode: "topic", sessionId });
    showToast(`已重新激活话题「${title}」`, "success", 2400);
    return res?.session || null;
  } catch (err) {
    showToast(err.message || "重新激活话题失败", "error");
    return null;
  }
}

const ceoTopicHandlers = {
  onSwitchView: ({ mode, sessionId, roleId = "ceo" }) =>
    roleId === "ceo" ? switchCeoView({ mode, sessionId }) : switchRoleSession(roleId, sessionId),
  onNewTopic: (roleId = "ceo") => {
    const emp = store.employees.find((e) => e.id === roleId);
    return openNewCeoTopicModal({
      roleLabel: roleId === "ceo" ? "CEO" : emp?.name || roleId,
      projects: store.projects || [],
      onCreate: (opts) => (roleId === "ceo" ? createCeoTopic(opts) : createRoleTopic(roleId, opts)),
    });
  },
  onArchiveTopic: (sessionId, roleId = "ceo") =>
    roleId === "ceo" ? archiveCeoTopic(sessionId) : archiveRoleTopic(roleId, sessionId),
  onUnarchiveTopic: (sessionId, roleId = "ceo") =>
    roleId === "ceo" ? unarchiveCeoTopic(sessionId) : unarchiveRoleTopic(roleId, sessionId),
  onEnsureCatalog: () => ensureRuntimeCatalogLoaded().catch(() => {}),
  onToggleArchived: async (roleId = "ceo") => {
    if (roleId === "ceo") {
      store.ceoShowArchived = !store.ceoShowArchived;
      if (store.ceoShowArchived) {
        await loadCeoSessions({ includeArchived: true }).catch((err) => showToast(err.message, "error"));
      } else if (safeGetEl("ceoTopicBarBox")) {
        renderCeoTopicBar(ceoTopicHandlers, "ceo");
      }
      return;
    }
    store.roleShowArchived ??= Object.create(null);
    store.roleShowArchived[roleId] = !store.roleShowArchived[roleId];
    if (store.roleShowArchived[roleId]) {
      await loadRoleSessions(roleId, { includeArchived: true }).catch((err) => showToast(err.message, "error"));
    } else if (safeGetEl("ceoTopicBarBox")) {
      renderCeoTopicBar(ceoTopicHandlers, roleId);
    }
  },
  onInviteProjectMember: async (project) => {
    const res = await api(`/api/roles?full=0`).catch(() => ({ roles: store.employees.filter((e) => !e.scopeProject) }));
    openInviteProjectMemberModal({
      project,
      roles: res?.roles || [],
      onInvite: async (roleId) => {
        const out = await api(`/api/projects/${encodeURIComponent(project.slug)}/members`, {
          method: "POST",
          body: JSON.stringify({ roleId }),
        });
        if (Array.isArray(out?.projects)) store.projects = out.projects;
        renderSidebar({ onSelectRole: selectRole });
        if (safeGetEl("ceoTopicBarBox")) renderCeoTopicBar(ceoTopicHandlers, store.selectedRoleId || "ceo");
        showToast(`已拉入 ${roleId} 并创建项目独立会话`, "success", 2400);
      },
    });
  },
  onNewProjectMember: async (project) => {
    await ensureRuntimeCatalogLoaded().catch(() => {});
    openNewRoleModal({
      defaultScopeProject: project.slug,
      onCreated: async (id) => {
        await loadState();
        renderSidebar({ onSelectRole: selectRole });
        if (safeGetEl("ceoTopicBarBox")) renderCeoTopicBar(ceoTopicHandlers, store.selectedRoleId || "ceo");
        showToast(`成员 ${id} 已加入「${project.name}」`, "success", 2400);
      },
    });
  },
  onArchiveProject: (project) => {
    openArchiveProjectModal({
      project,
      onArchive: async ({ retireTempMembers }) => {
        const out = await api(`/api/projects/${encodeURIComponent(project.slug)}/archive`, {
          method: "POST",
          body: JSON.stringify({ retireTempMembers }),
        });
        if (Array.isArray(out?.projects)) store.projects = out.projects;
        await loadState();
        const extra = out?.leftoverFiles?.length ? `（工作区遗留 ${out.leftoverFiles.length} 个文件未自动删除）` : "";
        showToast(`已归档项目「${project.name}」，归档会话 ${out?.archivedSessionIds?.length || 0} 个${extra}`, "info", 4200);
      },
    });
  },
};

export async function loadState(showFeedback = false) {
  const decisionsAtStart = store.decisions;
  const data = await api("/api/state?view=lite");
  store.company = data.company;
  if (store.decisions === decisionsAtStart) store.decisions = data.decisions || [];
  store.employees = data.employees || [];
  if (Array.isArray(data.projects)) store.projects = data.projects;
  const hasServerSessions = Array.isArray(data.ceoSessions);
  if (hasServerSessions) {
    store.ceoSessions = data.ceoSessions.filter((s) => s.status !== "archived");
    if (!store.ceoViewInitialized) {
      store.ceoViewInitialized = true;
      const activeTopics = store.ceoSessions.filter((s) => s.kind === "topic");
      const hasOverviewMsgs = (data.ceoMessages || []).some((m) => OVERVIEW_KINDS.has(m.kind));
      if (activeTopics.length > 0) {
        store.ceoViewMode = "overview";
      } else if (hasOverviewMsgs && store.ceoSessions.length > 1) {
        store.ceoViewMode = "overview";
      } else {
        store.ceoViewMode = "topic";
        store.selectedCeoSessionId =
          store.ceoSessions.find((s) => s.kind === "default")?.id || DEFAULT_CEO_SESSION_ID;
      }
    }
  }

  if (hasServerSessions) {
    const seq = ++ceoViewSeq;
    const scoped = await fetchCeoMessagesForView({
      mode: store.ceoViewMode,
      sessionId: store.selectedCeoSessionId,
    }).catch(() => null);
    if (scoped && seq === ceoViewSeq) {
      store.ceoMessages = mergeCeoMessages(store.ceoMessages, scoped.messages || []);
      store.ceoMessagesHasMore = Boolean(scoped.hasMore);
    } else if (seq === ceoViewSeq) {
      const filtered = (data.ceoMessages || []).filter((m) => ceoMessageMatchesView(m));
      store.ceoMessages = mergeCeoMessages(store.ceoMessages, filtered);
      store.ceoMessagesHasMore = Boolean(data.ceoMessagesHasMore);
    }
    loadCeoSessions({ includeArchived: true }).catch(() => {});
    loadProjects().catch(() => {});
  } else {
    store.ceoMessages = mergeCeoMessages(store.ceoMessages, data.ceoMessages || []);
    store.ceoMessagesHasMore = Boolean(data.ceoMessagesHasMore);
  }
  store.stats = data.stats || {};
  store.draining = data.draining || null;
  handleIncomingBootCommit(data.bootCommit);
  if (Array.isArray(data.availablePrechecks)) {
    store.availablePrechecks = data.availablePrechecks;
  }

  if (store.draining?.draining) {
    setConnectionState("reconnecting", formatDrainingDetail(store.draining));
  } else if (
    store.connectionState === "reconnecting" &&
    typeof EventSource !== "undefined" &&
    eventSource?.readyState === EventSource.OPEN
  ) {
    setConnectionState("online", "实时事件流正常");
  }

  if (safeGetEl("topbar")) {
    renderAll();
    if (window.agentMobile) openMobileNotification();
  }

  activateTabLoaders(store.selectedRoleId, store.activeTab);

  if (showFeedback) showToast("已同步最新公司状态", "success", 2000);
  return data;
}

function highlightDecision(card) {
  clearTimeout(highlightTimer);
  document.querySelectorAll(".decision-card.highlight-pulse").forEach(el => el.classList.remove("highlight-pulse"));
  if (!card) return;
  card.classList.add("highlight-pulse");
  highlightTimer = setTimeout(() => card.classList.remove("highlight-pulse"), 1800);
}

function jumpToChat({ highlightFirst = true } = {}) {
  store.selectedRoleId = "ceo";
  store.activeTab = "chat";
  setMobilePane("main");
  renderAll();
  const stack = document.querySelector(".decisions-stack");
  if (highlightFirst && stack) {
    stack.scrollTop = 0;
    highlightDecision(stack.querySelector(".decision-card"));
  }
}

// The hash survives cold startup until the initial company state is available.
export async function openMobileNotification() {
  const id = new URLSearchParams(location.hash.slice(1)).get("mobileChat");
  if (id === null || !store.employees.length) return;
  const seq = ++mobileNavSeq;
  const isCurrent = () => seq === mobileNavSeq && store.selectedRoleId === "ceo" && store.activeTab === "chat";
  history.replaceState(null, "", location.pathname + location.search);
  closeModal();
  jumpToChat({ highlightFirst: false });
  highlightDecision(null);
  if (!id) return;
  let decision = store.decisions.find(d => d.id === id);
  while (!decision) {
    const snapshot = store.decisions;
    const result = await api(`/api/decisions/${encodeURIComponent(id)}`).catch(() => null);
    if (!isCurrent() || result?.decision?.id !== id) return;
    decision = store.decisions.find(d => d.id === id);
    if (!decision && snapshot === store.decisions) {
      decision = result.decision;
      if (decision.status !== "pending") return;
      store.decisions = [...snapshot, decision];
      renderMain();
    }
  }
  if (!isCurrent() || decision.status !== "pending") return;
  const card = document.querySelector(`.decision-card[data-dec="${CSS.escape(id)}"]`);
  if (card) {
    card.scrollIntoView({ block: "center" });
    highlightDecision(card);
  }
}

let lastChatRole = "ceo";

function selectRole(id, tab = "chat") {
  store.selectedRoleId = id;
  store.activeTab = tab;
  setMobilePane("main");
  renderAll();
  activateTabLoaders(store.selectedRoleId, store.activeTab);
}

function switchTab(tab) {
  selectRole(tab === "meetings" ? "ceo" : store.selectedRoleId, tab);
}

function renderAll({ keepChat = false } = {}) {
  renderMain({ keepChat });
  refreshTopbar();
  renderSidebar({ onSelectRole: selectRole });
}

function renderMain({ keepChat = false } = {}) {
  const emp = store.employees.find((e) => e.id === store.selectedRoleId) || store.employees[0];
  if (!emp) {
    safeGetEl("mainTitle").textContent = store.company?.name || "Agent Company";
    safeGetEl("mainActions").replaceChildren();
    const body = safeGetEl("mainBody");
    body.innerHTML = `<section class="workspace-empty">
      <h3>创建第一个岗位</h3>
      <p>添加 CEO 后，即可开启对话、派发任务并查看组织星图。</p>
      <button class="primary" id="btnCreateFirstRole">创建 CEO</button>
    </section>`;
    safeGetEl("btnCreateFirstRole").onclick = openCreateRole;
    return;
  }
  store.selectedRoleId = emp.id;
  if (!["chat", "meetings", "config"].includes(store.activeTab)) store.activeTab = "chat";
  if (store.activeTab === "meetings" && emp.id !== "ceo") store.activeTab = "chat";
  if (store.activeTab === "chat") lastChatRole = emp.id;
  const title = store.activeTab === "meetings" ? "会议室" : emp.name || emp.id;
  safeGetEl("mainTitle").innerHTML = `<span class="dot"></span><span class="role-avatar" aria-hidden="true">${esc(emp.avatar || "🤖")}</span><span class="role-name">${esc(title)}</span>
    <span class="tag role-model">${esc([emp.runtime, emp.model].filter(Boolean).join(" · "))}</span>`;
  syncRoleHeader(emp);

  const body = safeGetEl("mainBody");
  if (store.activeTab === "chat") {
    const mounted = safeGetEl("chatList")?.dataset?.role === emp.id;
    if (keepChat && mounted) {
      updateDirectControls(emp.state);
      renderInlineLiveTurn(emp.id);
      renderCeoTopicBar(ceoTopicHandlers, emp.id);
      renderLiveStrip();
    } else renderCeoChat(body, { roleId: emp.id, onRefresh: loadState, preserveScroll: mounted, topicHandlers: ceoTopicHandlers });
  } else if (store.activeTab === "meetings" && emp.id === "ceo") {
    renderMeetings(body);
  } else if (store.activeTab === "config") {
    renderRoleEditor(body, emp, {
      onSaved: async () => {
        delete store.roleDetails[emp.id];
        await loadState();
        await loadSelectedRoleDetail(emp.id);
      },
    });
  }
}

function syncRoleHeader(emp) {
  const st = emp.state || { status: "idle" };
  const dot = safeGetEl("mainTitle").querySelector(".dot");
  if (dot) dot.className = `dot ${st.status}`;
  updateMobileRole(emp);
  const detailTriggers = store.roleDetails[emp.id]?.role?.triggers;
  const hasEnabledTriggers = Array.isArray(detailTriggers)
    ? detailTriggers.some((t) => t.enabled !== false)
    : typeof emp.hasTriggers === "boolean"
    ? emp.hasTriggers
    : (emp.triggers || []).some((t) => t.enabled !== false);

  const acts = [];
  if (store.activeTab !== "chat") acts.push('<button class="sm" id="btnBackToChat">← 返回对话</button>');
  if (store.activeTab === "chat") {
    if (emp.id === "ceo") acts.push(`<button class="sm" id="btnMeetings">${meetingTabLabel()}</button>`);
    acts.push('<button class="sm" id="btnRoleSettings" aria-label="岗位设置">⚙️ 设置</button>');
    acts.push('<button class="sm" id="actNewSession" title="归档当前常驻会话并开启新会话">新会话</button>');
    if (["working", "waiting_subordinates"].includes(st.status)) {
      acts.push('<button class="danger sm" id="actAbort" title="中止当前运行并释放排队中的新消息">⏹ 停止</button>');
    }
    if (st.status === "tripped") acts.push('<button class="success sm" id="actResetBreaker">↻ 重置熔断</button>');
  }
  if (store.activeTab === "config") {
    acts.push(emp.enabled ? '<button class="sm" id="actPause">⏸ 暂停</button>' : '<button class="sm success" id="actResume">▶ 恢复</button>');
    if (hasEnabledTriggers) acts.push('<button class="sm" id="actTrigger">⚡ 立即巡检</button>');
    if (emp.id !== "ceo") acts.push('<button class="danger sm" id="actDelete">删除岗位</button>');
  }
  safeGetEl("mainActions").innerHTML = acts.join("");

  const bind = (id, fn) => {
    const el = safeGetEl(id);
    if (el) el.onclick = fn;
  };
  bind("btnBackToChat", () => switchTab("chat"));
  bind("btnMeetings", () => switchTab("meetings"));
  bind("btnRoleSettings", () => switchTab("config"));
  bind("actAbort", async () => {
    try {
      const topicSessionId = emp.id === "ceo"
        ? (store.ceoViewMode === "topic" ? store.selectedCeoSessionId : undefined)
        : (store.selectedSessionByRole?.[emp.id] && store.selectedSessionByRole[emp.id] !== `sess-default-${emp.id}` ? store.selectedSessionByRole[emp.id] : undefined);
      const res = await api(`/api/roles/${emp.id}/abort`, {
        method: "POST",
        body: JSON.stringify({
          runId: topicSessionId ? undefined : st.activeRunId,
          ...(topicSessionId ? { sessionId: topicSessionId } : {}),
          requestedBy: "owner",
          reason: "老板手动停止当前任务",
        }),
      });
      showToast(res.aborted ? `已中止 ${emp.name} 当前任务` : res.reason || "当前无运行中任务", res.aborted ? "info" : "warning");
      await loadState();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
  bind("actNewSession", async () => {
    try {
      const topicSessionId = emp.id === "ceo"
        ? (store.ceoViewMode === "topic" ? store.selectedCeoSessionId : undefined)
        : (store.selectedSessionByRole?.[emp.id] && store.selectedSessionByRole[emp.id] !== `sess-default-${emp.id}` ? store.selectedSessionByRole[emp.id] : undefined);
      const res = await api(`/api/roles/${emp.id}/new-session`, {
        method: "POST",
        body: JSON.stringify({
          resetBy: "owner",
          reason: "老板手动开启新会话",
          ...(topicSessionId ? { sessionId: topicSessionId } : {}),
        }),
      });
      await loadState();
      showToast(
        res.archivedSessionId
          ? `已归档旧会话 (${res.archivedSessionId.slice(0, 8)})，下次交互将开启全新会话。`
          : "已就绪，下次交互将开启全新会话。",
        "success"
      );
    } catch (err) {
      showToast(err.message, "error");
    }
  });
  bind("actPause", async () => {
    await api(`/api/roles/${emp.id}/pause`, { method: "POST" });
    await loadState();
    showToast(`已暂停岗位 ${emp.name}`, "info");
  });
  bind("actResume", async () => {
    await api(`/api/roles/${emp.id}/resume`, { method: "POST" });
    await loadState();
    showToast(`已恢复岗位 ${emp.name}`, "success");
  });
  bind("actResetBreaker", async () => {
    await api(`/api/roles/${emp.id}/reset-breaker`, { method: "POST" });
    await loadState();
    showToast(`已重置 ${emp.name} 熔断器`, "success");
  });
  bind("actTrigger", async () => {
    try {
      const r = await api(`/api/roles/${emp.id}/trigger`, { method: "POST", body: JSON.stringify({}) });
      showToast(
        r.results?.length
          ? r.results.map((x) => `[${x.outcome}] ${x.reason}`).join(" · ")
          : "该岗位未开启自动触发器（可在“岗位与授权配置”中启用，或由 CEO 派单）。",
        "info",
        4500
      );
      await loadSelectedRoleDetail(emp.id);
    } catch (err) {
      showToast(err.message, "error");
    }
  });
  bind("actDelete", async () => {
    const ok = await showConfirm({
      title: `删除岗位 ${emp.name} (${emp.id})？`,
      message: "删除后将立即从组织架构热移除，历史执行记录仍保存在本地数据库。",
      confirmText: "确认删除",
      danger: true,
    });
    if (!ok) return;
    await api(`/api/roles/${emp.id}`, { method: "DELETE" });
    store.selectedRoleId = "ceo";
    store.activeTab = "chat";
    await loadState();
    showToast(`已删除岗位 ${emp.name}`, "warn");
  });
}

function scheduleSseReconnect() {
  if (authBlocked) return;
  if (sseReconnectTimer) return;
  sseRetryAttempt += 1;
  const delay = Math.min(600 + (sseRetryAttempt - 1) * 400, 3000);
  setConnectionState(
    "reconnecting",
    `实时连接已断开（可能正在执行 RSI 热升级），${(delay / 1000).toFixed(1)}s 后自动无感重连（第 ${sseRetryAttempt} 次）...`
  );

  sseReconnectTimer = setTimeout(async () => {
    sseReconnectTimer = null;
    try {
      await loadState();
      connectSSE();
    } catch {
      scheduleSseReconnect();
    }
  }, delay);
}

function connectSSE() {
  if (eventSource) {
    try {
      eventSource.close();
    } catch {}
    eventSource = null;
  }

  const es = new EventSource("/api/events");
  eventSource = es;

  es.addEventListener("hello", (e) => {
    try {
      const payload = e?.data ? JSON.parse(e.data) : null;
      if (payload?.bootCommit) handleIncomingBootCommit(payload.bootCommit);
    } catch {}
    const isDraining = Boolean(store.draining?.draining);
    const wasReconnecting =
      !isDraining && hadConnectedOnce && (sseRetryAttempt > 0 || store.connectionState === "reconnecting");
    hadConnectedOnce = true;
    sseRetryAttempt = 0;
    setConnectionState("online", "实时事件流正常");
    if (wasReconnecting) {
      if (store.activeTab === "chat" && store.selectedRoleId !== "ceo") {
        loadRoleMessages(store.selectedRoleId, { incremental: true }).catch(() => {});
      }
      showToast("已无缝重连至最新 Agent Company 服务", "success", 3200);
    }
  });

  es.onerror = () => {
    if (eventSource !== es) return;
    try {
      es.close();
    } catch {}
    eventSource = null;
    scheduleSseReconnect();
  };

  es.addEventListener("employee_state", (e) => {
    const st = JSON.parse(e.data);
    const emp = store.employees.find((x) => x.id === st.roleId);
    if (emp) {
      const prev = emp.state;
      const prevStatus = prev?.status;
      emp.state = st;
      updateOrgGraph(emp);
      renderSidebar({ onSelectRole: selectRole });
      if (store.selectedRoleId === st.roleId && prevStatus !== st.status) syncRoleHeader(emp);
      if (store.selectedRoleId === st.roleId && store.activeTab === "chat") {
        updateDirectControls(st);
        if (prev?.activeRunId !== st.activeRunId) {
          renderInlineLiveTurn(emp.id);
          if (st.roleId !== "ceo") loadRoleMessages(st.roleId, { incremental: true }).catch(() => {});
        }
      }
      if (store.selectedRoleId === "ceo" && store.activeTab === "chat") {
        const pinnedList = getPinnedChatList();
        if (st.roleId === "ceo" && (prevStatus === "tripped") !== (st.status === "tripped")) {
          renderCeoTrippedBanner({ onRefresh: loadState, pinnedList });
        }
        renderLiveStrip(pinnedList);
      }
      if ((prevStatus !== st.status || prev?.activeCount !== st.activeCount) && (st.roleId === "ceo" || (emp.activeSessions?.length || 0) > 1)) {
        api(`/api/roles/${encodeURIComponent(st.roleId)}/sessions`)
          .then((res) => {
            if (!Array.isArray(res?.sessions)) return;
            emp.activeSessions = res.sessions;
            if (st.roleId === "ceo") {
              store.ceoSessions = res.sessions.filter((s) => s.status !== "archived");
              if (store.selectedRoleId === "ceo" && store.activeTab === "chat") renderCeoTopicBar(ceoTopicHandlers);
            }
            if (store.selectedRoleId === "ceo" && store.activeTab === "chat") renderLiveStrip();
          })
          .catch(() => {});
      }
    }
  });
  es.addEventListener("sessions_updated", (e) => {
    const payload = JSON.parse(e.data);
    if (!payload?.roleId || !Array.isArray(payload.sessions)) return;
    const emp = store.employees.find((x) => x.id === payload.roleId);
    if (emp) emp.activeSessions = payload.sessions;
    if (payload.roleId === "ceo") {
      store.ceoSessions = payload.sessions.filter((s) => s.status !== "archived");
      if (store.ceoShowArchived) loadCeoSessions({ includeArchived: true }).catch(() => {});
      if (store.selectedRoleId === "ceo" && store.activeTab === "chat") {
        renderCeoTopicBar(ceoTopicHandlers, "ceo");
      }
    } else {
      store.roleSessions ??= Object.create(null);
      store.roleSessions[payload.roleId] = payload.sessions.filter((s) => s.status !== "archived");
      if (store.selectedRoleId === payload.roleId && store.activeTab === "chat") {
        renderCeoTopicBar(ceoTopicHandlers, payload.roleId);
      }
    }
    if (store.selectedRoleId === "ceo" && store.activeTab === "chat") {
      renderLiveStrip();
    }
  });
  es.addEventListener("projects_updated", (e) => {
    const payload = JSON.parse(e.data);
    if (Array.isArray(payload?.projects)) {
      store.projects = payload.projects;
      renderSidebar({ onSelectRole: selectRole });
      if (store.activeTab === "chat" && safeGetEl("ceoTopicBarBox")) {
        renderCeoTopicBar(ceoTopicHandlers, store.selectedRoleId || "ceo");
      }
    }
  });
  es.addEventListener("org_updated", (e) => {
    const incoming = JSON.parse(e.data).employees || [];
    store.employees = incoming;
    renderAll({ keepChat: true });
    updateOrgGraph();
  });
  es.addEventListener("decisions_updated", (e) => {
    store.decisions = JSON.parse(e.data).decisions || [];
    refreshTopbar();
    if (store.selectedRoleId === "ceo" && store.activeTab === "chat") renderMain();
  });
  es.addEventListener("ceo_message", (e) => {
    const msg = JSON.parse(e.data);
    const matchesCurrent = ceoMessageMatchesView(msg);
    if (!matchesCurrent) {
      if (msg.sender !== "owner") {
        const msgSess = msg.session_id || DEFAULT_CEO_SESSION_ID;
        store.ceoUnreadSessions ??= Object.create(null);
        store.ceoUnreadSessions[msgSess] = true;
        if (store.selectedRoleId === "ceo" && store.activeTab === "chat") renderCeoTopicBar(ceoTopicHandlers);
      }
      if (msg.kind === "report" && !(store.selectedRoleId === "ceo" && store.activeTab === "chat")) {
        showToast("📬 CEO 已推送新的多部门任务汇总汇报", "success", 4200);
      }
      return;
    }
    const idx = store.ceoMessages.findIndex((m) => String(m.id) === String(msg.id));
    if (idx < 0) {
      store.ceoMessages.push(msg);
      if (store.selectedRoleId === "ceo" && store.activeTab === "chat") updateChatMessage("ceo", msg);
      else if (msg.kind === "report") {
        showToast("📬 CEO 已推送新的多部门任务汇总汇报", "success", 4200);
      }
      return;
    }
    const prev = store.ceoMessages[idx];
    const prevLen = String(prev?.content ?? "").length;
    const nextLen = String(msg?.content ?? "").length;
    if (prev?.truncated || nextLen > prevLen) {
      store.ceoMessages[idx] = msg;
      if (store.selectedRoleId === "ceo" && store.activeTab === "chat") updateChatMessage("ceo", msg);
    }
  });
  es.addEventListener("chat_activity", (e) => {
    const { roleId, message } = JSON.parse(e.data);
    if (roleId === "ceo" && !ceoMessageMatchesView(message)) return;
    if (roleId !== "ceo") {
      const curSess = store.selectedSessionByRole?.[roleId] || `sess-default-${roleId}`;
      const msgSess = message?.session_id || `sess-default-${roleId}`;
      const bucket = store.roleMessages[chatRoomKey(roleId, msgSess)]?.messages;
      if (bucket && !bucket.some(m => m.id === message.id)) bucket.push(message);
      if (msgSess === curSess && store.selectedRoleId === roleId && store.activeTab === "chat") {
        updateChatMessage(roleId, message);
      }
      return;
    }
    const messages = store.ceoMessages;
    if (!messages || messages.some(m => m.id === message.id)) return;
    messages.push(message);
    if (store.selectedRoleId === roleId && store.activeTab === "chat") updateChatMessage(roleId, message);
  });
  es.addEventListener("role_message", (e) => {
    const { roleId, message } = JSON.parse(e.data);
    if (!roleId || roleId === "ceo") return;
    const curSess = store.selectedSessionByRole?.[roleId] || `sess-default-${roleId}`;
    const msgSess = message?.session_id || `sess-default-${roleId}`;
    const msgRoomKey = chatRoomKey(roleId, msgSess);
    if (store.roleMessages[msgRoomKey]) {
      upsertById(store.roleMessages[msgRoomKey].messages, message, { prepend: false });
    }
    if (msgSess !== curSess) {
      if (message?.sender !== "owner") {
        store.roleUnreadSessions ??= Object.create(null);
        store.roleUnreadSessions[roleId] ??= Object.create(null);
        store.roleUnreadSessions[roleId][msgSess] = true;
        if (store.selectedRoleId === roleId && store.activeTab === "chat") {
          renderCeoTopicBar(ceoTopicHandlers, roleId);
        }
      }
      return;
    }
    if (!store.roleMessages[msgRoomKey]) {
      const room = store.roleMessages[msgRoomKey] = { messages: [], hasMore: false, draft: "" };
      upsertById(room.messages, message, { prepend: false });
    }
    if (store.selectedRoleId === roleId && store.activeTab === "chat") updateChatMessage(roleId, message);
  });
  es.addEventListener("run_event", (e) => {
    const ev = JSON.parse(e.data);
    recordLiveEvent(ev);
    if (store.selectedRoleId === ev.roleId && store.activeTab === "chat") {
      const matchesTopic = ev.roleId === "ceo"
        ? (store.ceoViewMode === "topic" &&
            (ev.sessionId || DEFAULT_CEO_SESSION_ID) === (store.selectedCeoSessionId || DEFAULT_CEO_SESSION_ID))
        : ((ev.sessionId || `sess-default-${ev.roleId}`) === (store.selectedSessionByRole?.[ev.roleId] || `sess-default-${ev.roleId}`));
      if (matchesTopic) renderInlineLiveTurn(ev.roleId);
    }
  });
  es.addEventListener("barrier_triggered", (e) => {
    const ev = JSON.parse(e.data);
    const reasonZh = ev.triggerReason === "all_done" ? "全部完成" : "检测到失败/异常";
    showToast(`🔀 批次「${ev.title}」已触发聚合（${reasonZh}），正在唤醒 CEO 汇总...`, "info", 3800);
  });
  es.addEventListener("system_draining", (e) => {
    const info = JSON.parse(e.data);
    store.draining = info;
    setConnectionState("reconnecting", formatDrainingDetail(info));
    showToast("新版本就绪，当前任务结束后自动平滑切换（可继续正常发消息）", "info", 4000);
  });
  es.addEventListener("schedule_updated", e => updateSystemSchedule(JSON.parse(e.data)));
  let meetingRefresh;
  const refreshMeetingView = () => {
    clearTimeout(meetingRefresh);
    meetingRefresh = setTimeout(() => refreshMeetings().catch(err => showToast(err.message, "error")), 20);
  };
  es.addEventListener("meeting_entry", refreshMeetingView);
  es.addEventListener("meeting_updated", e => {
    const { activeMeetingRoles, activeMeetingsCount } = JSON.parse(e.data);
    Object.assign(store.stats, { activeMeetingRoles, activeMeetingsCount });
    const tab = safeGetEl("btnMeetings");
    if (tab) tab.textContent = meetingTabLabel();
    renderSidebar({ onSelectRole: selectRole });
    refreshMeetingView();
  });
  es.addEventListener("stats_updated", (e) => {
    const previousUnread = store.stats.ceoInboxUnread;
    store.stats = JSON.parse(e.data);
    refreshTopbar();
    if (previousUnread !== store.stats.ceoInboxUnread && store.selectedRoleId === "ceo" && store.activeTab === "chat") renderMain();
  });
  es.addEventListener("company_config", (e) => {
    if (store.company) store.company.autonomyEnabled = JSON.parse(e.data).autonomyEnabled;
    refreshTopbar();
  });
}

async function openCreateRole() {
  await ensureRuntimeCatalogLoaded().catch(() => {});
  openNewRoleModal({
    onCreated: async (id) => {
      store.selectedRoleId = id;
      store.activeTab = "chat";
      setMobilePane("main");
      await loadState();
      showToast(`岗位 ${id} 创建成功并已热生效`, "success");
    },
  });
}

async function bootstrap() {
  if ("serviceWorker" in navigator && !isDesktopApp()) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  try {
    const authStatus = await getAuthStatus().catch(() => ({ authRequired: false, authenticated: true }));
    store.authRequired = Boolean(authStatus.authRequired);
    if (authStatus.authRequired && !authStatus.authenticated) {
      showAuthOverlay();
      return;
    }
    await loadState();
    connectSSE();
  } catch (err) {
    if (err?.status === 401 || err?.authRequired) {
      showAuthOverlay();
      return;
    }
    scheduleSseReconnect();
  }
}

function initApp() {
  bindDecisionGestures(document);
  document.addEventListener("open-role-chat", e => selectRole(e.detail, "chat"));
  if (window.agentMobile) window.addEventListener("hashchange", openMobileNotification);
  restoreCeoDraftFromSession();
  initDesktopLayout();
  initMermaidObserver(document, { onZoom: openImageLightbox });
  initKeyboardShortcuts({
    onSelectCeo: () => selectRole("ceo"),
    onSwitchTab: switchTab,
    onRefresh: (fb) => loadState(fb),
    onHardReload: () => reloadPagePreservingDraft(),
    onCloseModal: closeModal,
    onCloseFilePanel: closeFilePanel,
  });

  if (isDesktopApp()) {
    window.agentDesktop.getStatus().then((st) => {
      if (st?.status) setConnectionState(st.status, st.detail || "");
    }).catch(() => {});

    window.agentDesktop.onServiceStatus((st) => {
      if (st?.status) setConnectionState(st.status, st.detail || "");
    });

    window.agentDesktop.onServiceReconnected(async () => {
      try {
        await loadState();
        connectSSE();
        showToast("RSI 热升级/服务重启完成，已自动无感重连", "success", 3500);
      } catch {}
    });

    window.agentDesktop.onNavigate((nav) => {
      if (!nav) return;
      if (nav.roleId) {
        selectRole(nav.roleId, nav.tab || "chat");
      } else if (nav.tab) {
        switchTab(nav.tab);
      }
      if (nav.openOrgGraph) showOrgGraph();
      if (nav.decisionId) {
        setTimeout(() => {
          const card = document.querySelector(`.decision-card[data-dec="${CSS.escape(nav.decisionId)}"]`);
          if (card) {
            card.scrollIntoView({ behavior: "smooth", block: "center" });
            highlightDecision(card);
          }
        }, 120);
      }
    });
  }

  safeGetEl("btnNewRole").onclick = openCreateRole;

  safeGetEl("modalBackdrop").onclick = (e) => {
    if (e.target === safeGetEl("modalBackdrop")) closeModal();
  };

  setUnauthorizedHandler(() => {
    showAuthOverlay("登录凭证无效或已过期，请输入口令/Token 重新登录");
  });

  const authForm = safeGetEl("authForm");
  if (authForm) {
    authForm.onsubmit = async (e) => {
      e.preventDefault();
      const input = safeGetEl("authTokenInput");
      const errEl = safeGetEl("authError");
      const submitBtn = safeGetEl("btnAuthSubmit");
      const token = input?.value?.trim() || "";
      if (!token) return;
      try {
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = "登录中...";
        }
        await loginWithToken(token);
        hideAuthOverlay();
        await loadState();
        connectSSE();
        showToast("认证成功，已连接控制台", "success", 2200);
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message || "登录失败";
          errEl.classList.remove("hidden");
        }
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "登录控制台";
        }
      }
    };
  }

  const mobileActions = {
    main: () => selectRole(lastChatRole),
    sidebar: () => setMobilePane("sidebar"),
    org: showOrgGraph,
    meetings: () => selectRole("ceo", "meetings"),
  };
  document.querySelectorAll("#mobileNav [data-mobile-tab]").forEach(btn => {
    btn.onclick = mobileActions[btn.dataset.mobileTab];
  });

  bootstrap();
}

let delegatedDocsBound = false;

export function bindMarkdownReaderDelegation(
  doc = globalThis.document,
  onOpen = openMarkdownReaderModal,
  onOpenImage = openImageLightbox
) {
  if (!doc || typeof doc.addEventListener !== "function") return;
  if (doc === globalThis.document) {
    if (delegatedDocsBound) return;
    delegatedDocsBound = true;
  }
  doc.addEventListener("click", (e) => {
    const img = e?.target?.closest?.("img.md-img");
    if (img) {
      e.preventDefault?.();
      const src = img.dataset?.imgSrc || img.src || "";
      const caption = img.dataset?.imgCaption || img.alt || "";
      if (src) onOpenImage(src, caption);
      return;
    }
    const link = e?.target?.closest?.("a.md-doc-link");
    if (!link) return;
    e.preventDefault?.();
    const targetPath = link.dataset?.mdPath;
    if (!targetPath) return;
    const readerBody = link.closest?.(".md-reader-body");
    if (readerBody) {
      const baseDir = readerBody.dataset?.docDir || "";
      const curPath = readerBody.dataset?.docPath || "";
      const prevHistory = Array.isArray(readerBody._mdHistory) ? readerBody._mdHistory : [];
      const nextHistory = curPath ? [...prevHistory, curPath] : prevHistory;
      onOpen(targetPath, { baseDir, history: nextHistory });
      return;
    }
    onOpen(targetPath);
  });
}

if (typeof document !== "undefined") {
  bindMarkdownReaderDelegation(document);
}

if (typeof document !== "undefined" && typeof window !== "undefined" && document.getElementById("topbar")) {
  initApp();
}
