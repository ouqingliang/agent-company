import { store } from "../store.js";
import { esc, renderMarkdown } from "../markdown.js";
import { api } from "../api.js";
import { isChatPinnedToBottom, showToast, showConfirm } from "../desktop-ux.js";
import { hydrateCachedMermaid } from "../mermaid-render.js";
import {
  FALLBACK_RUNTIME_CATALOG,
  applyModelChange,
  applyProviderChange,
  applyRuntimeChange,
  getModelOptions,
  getRuntimeOptions,
  getRuntimeSpec,
  getThinkingOptions,
} from "../role-form-model.js";
import {
  CUSTOM_PICKER_VALUE,
  formatAliasNotice,
  formatSessionModelBadge,
  readPickerValue,
  renderPickerFieldHtml,
  syncCustomProviderState,
  syncSelectWithCustom,
  syncThinkingVisibility,
} from "../model-picker.js";

const decisionButtons = ".dec-opt, .dec-submit";
const submittingDecisions = new Set();
export const DEFAULT_CEO_SESSION_ID = "sess-default-ceo";
let lastTopicHandlers = {};

const sessionModelNotices = new Map();
const sessionModelLastCommitted = new Map();
const sessionModelReqSeq = new Map();
const sessionModelInFlight = new Map();

export function defaultSessionIdForRole(roleId = "ceo") {
  return `sess-default-${roleId || "ceo"}`;
}

function getSessionsForRole(roleId = "ceo") {
  if (roleId === "ceo") return store.ceoSessions || [];
  const stored = store.roleSessions?.[roleId];
  if (Array.isArray(stored) && stored.length) return stored;
  const emp = (store.employees || []).find((e) => e.id === roleId);
  return Array.isArray(emp?.activeSessions) ? emp.activeSessions : [];
}

function getArchivedSessionsForRole(roleId = "ceo") {
  if (roleId === "ceo") return store.ceoArchivedSessions || [];
  return store.roleArchivedSessions?.[roleId] || [];
}

function getSelectedSessionIdForRole(roleId = "ceo") {
  if (roleId === "ceo") return store.selectedCeoSessionId || DEFAULT_CEO_SESSION_ID;
  return store.selectedSessionByRole?.[roleId] || defaultSessionIdForRole(roleId);
}

function getShowArchivedForRole(roleId = "ceo") {
  if (roleId === "ceo") return Boolean(store.ceoShowArchived);
  return Boolean(store.roleShowArchived?.[roleId]);
}

function getUnreadMapForRole(roleId = "ceo") {
  if (roleId === "ceo") return store.ceoUnreadSessions || {};
  return store.roleUnreadSessions?.[roleId] || {};
}

export function resetCeoSessionModelUiState() {
  sessionModelNotices.clear();
  sessionModelLastCommitted.clear();
  sessionModelReqSeq.clear();
  sessionModelInFlight.clear();
}

function extractSessionModel(session, ceoEmp = null) {
  return {
    runtime: session?.modelRuntime || session?.model_runtime || ceoEmp?.runtime || "codex",
    provider: session?.modelProvider || session?.model_provider || ceoEmp?.provider || "openai-codex",
    model: session?.modelId || session?.model_id || ceoEmp?.model || "",
    thinking: session?.modelThinking || session?.model_thinking || ceoEmp?.thinking || "off",
  };
}

export function findSessionForRole(roleId, sessionId) {
  if (!sessionId) return null;
  return (
    getSessionsForRole(roleId).find((s) => s.id === sessionId) ||
    getArchivedSessionsForRole(roleId).find((s) => s.id === sessionId) ||
    null
  );
}

export function findCeoSession(sessionId) {
  return findSessionForRole("ceo", sessionId);
}

export function findProjectBySlug(slug) {
  const clean = String(slug || "").trim();
  if (!clean) return null;
  return (store.projects || []).find((p) => p.slug === clean) || { slug: clean, name: clean, status: "active", members: [], tempMembers: [] };
}

export function resolveSessionTitle(roleId, sessionId, fallbackTitle = "") {
  if (fallbackTitle && String(fallbackTitle).trim()) return String(fallbackTitle).trim();
  const sess = findSessionForRole(roleId, sessionId);
  if (sess) return sess.kind === "default" ? "默认会话" : (sess.title || sess.id);
  if (!sessionId || sessionId === defaultSessionIdForRole(roleId)) return "默认会话";
  return sessionId;
}

export function resolveCeoSessionTitle(sessionId, fallbackTitle = "") {
  return resolveSessionTitle("ceo", sessionId, fallbackTitle);
}

function getSelectedCeoSession() {
  return store.ceoViewMode === "topic" ? findCeoSession(store.selectedCeoSessionId) : null;
}

function isSelectedCeoSessionArchived() {
  return Boolean(getSelectedCeoSession()?.status === "archived");
}

function getSelectedRoleSession(roleId) {
  if (roleId === "ceo") return getSelectedCeoSession();
  return findSessionForRole(roleId, getSelectedSessionIdForRole(roleId));
}

export function chatRoomKey(roleId, sessionId = null) {
  if (roleId === "ceo") return "ceo";
  const sid = sessionId || getSelectedSessionIdForRole(roleId);
  if (!sid || sid === defaultSessionIdForRole(roleId)) return roleId;
  return `${roleId}:${sid}`;
}

export function liveTurnKey(roleId, sessionId = null) {
  if (roleId === "ceo") return `ceo:${sessionId || store.selectedCeoSessionId || DEFAULT_CEO_SESSION_ID}`;
  const sid = sessionId || getSelectedSessionIdForRole(roleId);
  if (!sid || sid === defaultSessionIdForRole(roleId)) return roleId;
  return `${roleId}:${sid}`;
}

export function chatAttachmentKey(roleId, sessionId = null) {
  if (roleId === "ceo") {
    if (sessionId) return `ceo:${sessionId}`;
    return store.ceoViewMode === "overview"
      ? "ceo:__overview__"
      : `ceo:${store.selectedCeoSessionId || DEFAULT_CEO_SESSION_ID}`;
  }
  const sid = sessionId || getSelectedSessionIdForRole(roleId);
  if (!sid || sid === defaultSessionIdForRole(roleId)) return roleId;
  return `${roleId}:${sid}`;
}

export function bindDecisionGestures(root) {
  let pressed;
  const action = (event) => event.target.closest?.(decisionButtons)?.dataset;
  root.addEventListener("pointerdown", (event) => { pressed = event.isPrimary ? action(event) : null; }, true);
  root.addEventListener("pointercancel", () => { pressed = null; }, true);
  root.addEventListener("click", (event) => {
    const start = pressed;
    pressed = null;
    const end = action(event);
    // A touchscreen can retarget click after an SSE redraw. Keyboard clicks have no pointer.
    if (end && (event.detail || event.pointerType) && (start?.dec !== end.dec || start?.ans !== end.ans)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
}

export function formatElapsed(iso, nowMs = Date.now()) {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`;
}

function captureChatView(container) {
  const details = document.getElementById("liveStripDetails");
  if (details && store.liveStripExpanded) store.liveStripScrollTop = details.scrollTop;
  const stack = container.querySelector?.(".decisions-stack");
  const view = {};
  if (stack) {
    view.stackScroll = stack.scrollTop;
    view.decDrafts = new Map(Array.from(stack.querySelectorAll(".dec-input[id]"), input => [input.id, input.value]));
  }
  const el = document.activeElement;
  if (el && container.contains(el)) {
    if (el.id === "ceoInput" || el.matches(".dec-input[id]")) {
      view.focus = { id: el.id, start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection };
    } else if (el.id === "btnToggleLiveStrip") {
      view.focus = { id: el.id };
    } else if (el.matches(".btn-live-abort[data-role]")) {
      view.focus = { role: el.dataset.role, session: el.dataset.session || "" };
    }
  }
  return view;
}

function restoreChatFocus({ decDrafts, stackScroll, focus }) {
  if (decDrafts) {
    for (const [id, value] of decDrafts) {
      const input = document.getElementById(id);
      if (input) input.value = value;
    }
    const stack = document.querySelector(".decisions-stack");
    if (stack) stack.scrollTop = stackScroll;
  }
  if (!focus || (document.activeElement && document.activeElement !== document.body)) return;
  const target = focus.role
    ? (focus.session
        ? document.querySelector(
            `.btn-live-abort[data-role="${CSS.escape(focus.role)}"][data-session="${CSS.escape(focus.session)}"]`
          )
        : null) ||
      document.querySelector(`.btn-live-abort[data-role="${CSS.escape(focus.role)}"]`) ||
      document.getElementById("btnToggleLiveStrip")
    : document.getElementById(focus.id);
  target?.focus({ preventScroll: true });
  if (focus.start != null) target?.setSelectionRange(focus.start, focus.end, focus.direction);
}

export function getPinnedChatList() {
  const list = document.getElementById("chatList");
  return isChatPinnedToBottom(list) ? list : null;
}

export function renderCeoTopicBar(handlers = lastTopicHandlers, roleId = "ceo") {
  if (handlers) lastTopicHandlers = handlers;
  const box = document.getElementById("ceoTopicBarBox");
  if (!box) return "";
  const isCeo = roleId === "ceo";
  const defSessId = defaultSessionIdForRole(roleId);
  const selectedSessId = getSelectedSessionIdForRole(roleId);
  const activeSessions = getSessionsForRole(roleId).filter((s) => s.status !== "archived");
  const sessionsToShow = activeSessions.length
    ? [...activeSessions].sort((a, b) => (a.kind === "default" ? -1 : b.kind === "default" ? 1 : 0))
    : [{ id: defSessId, title: "默认会话", kind: "default", status: "active" }];
  const archivedSessions = getArchivedSessionsForRole(roleId).filter((s) => s.status === "archived");
  const showArchived = getShowArchivedForRole(roleId);
  const unreadMap = getUnreadMapForRole(roleId);
  const isOverview = isCeo && store.ceoViewMode === "overview";

  const pillHtml = sessionsToShow
    .map((s) => {
      const isSelected = !isOverview && selectedSessId === s.id;
      const isWorking = s.runtimeStatus === "working";
      const hasUnread = Boolean(!isSelected && unreadMap?.[s.id]);
      const pSlug = s.projectSlug || s.project_slug || "";
      const rawLabel = s.kind === "default" ? "默认会话" : (s.title || s.id);
      const label = pSlug ? `📁 ${rawLabel}` : rawLabel;
      const projCls = pSlug ? " is-project" : "";
      const dot = isWorking
        ? '<span class="topic-dot working" title="运行中"></span>'
        : hasUnread
        ? '<span class="topic-dot unread" title="有新消息"></span>'
        : "";
      if (s.kind === "topic") {
        return `<span class="topic-pill-group${isSelected ? " active" : ""}">
          <button type="button" class="topic-pill topic-pill-main${projCls}${isSelected ? " active" : ""}" data-ceo-view="topic" data-session-id="${esc(
            s.id
          )}" role="tab" aria-selected="${isSelected}">${dot}<span class="topic-pill-label">${esc(label)}</span></button>
          <button type="button" class="topic-archive-btn" data-archive-session="${esc(s.id)}" title="归档话题「${esc(
            rawLabel
          )}」" aria-label="归档 ${esc(rawLabel)}"><svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="2" y="3" width="12" height="3" rx="1"/><path d="M3 6v6.5A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V6"/><path d="M6.5 9.5h3"/></svg></button>
        </span>`;
      }
      return `<button type="button" class="topic-pill${projCls}${isSelected ? " active" : ""}" data-ceo-view="topic" data-session-id="${esc(
        s.id
      )}" role="tab" aria-selected="${isSelected}">${dot}<span class="topic-pill-label">${esc(label)}</span></button>`;
    })
    .join("");

  const archivedRowHtml = showArchived
    ? `<div class="archived-topics-row" id="archivedTopicsRow">
        <span class="archived-row-label">已归档：</span>
        ${
          archivedSessions.length
            ? archivedSessions
                .map((s) => {
                  const isSelected = !isOverview && selectedSessId === s.id;
                  const pSlug = s.projectSlug || s.project_slug || "";
                  return `<button type="button" class="topic-pill archived${pSlug ? " is-project" : ""}${isSelected ? " active" : ""}" data-ceo-view="topic" data-session-id="${esc(
                    s.id
                  )}" title="只读查看已归档话题「${esc(s.title || s.id)}」">${pSlug ? "📁" : "📦"} ${esc(s.title || s.id)}</button>`;
                })
                .join("")
            : '<span class="archived-empty">暂无已归档话题</span>'
        }
      </div>`
    : "";

  const currentSess = !isOverview ? findSessionForRole(roleId, selectedSessId) : null;
  const activeProjSlug = currentSess?.projectSlug || currentSess?.project_slug || "";
  const activeProj = activeProjSlug ? findProjectBySlug(activeProjSlug) : null;
  const projMemberCount = activeProj
    ? new Set([...(activeProj.members || []), ...(activeProj.tempMembers || []), ...(activeProj.lead && activeProj.lead !== "owner" ? [activeProj.lead] : [])]).size
    : 0;
  const projectMetaHtml = activeProj
    ? `<div class="project-meta-bar" id="projectMetaBar" data-project-slug="${esc(activeProj.slug)}">
        <span>📁 <strong>${esc(activeProj.name)}</strong> · <code>projects/${esc(activeProj.slug)}/</code> · ${projMemberCount} 人${activeProj.status === "archived" ? " · 已归档" : ""}</span>
        ${activeProj.status !== "archived"
          ? `<span class="project-meta-actions">
              <button type="button" class="sm" id="btnProjectInviteMember">+ 拉入成员</button>
              <button type="button" class="sm" id="btnProjectNewMember">+ 新建成员</button>
              <button type="button" class="sm danger" id="btnProjectArchive">归档项目</button>
            </span>`
          : ""}
      </div>`
    : "";

  box.innerHTML = `<div class="topic-bar" id="ceoTopicBar" role="tablist" aria-label="${esc(roleId)} 话题会话">
    ${isCeo ? `<button type="button" class="topic-pill topic-overview${isOverview ? " active" : ""}" data-ceo-view="overview" role="tab" aria-selected="${isOverview}">📊 总汇报</button>` : ""}
    ${pillHtml}
    <button type="button" class="topic-pill topic-add" id="btnNewCeoTopic" title="新建独立并行话题">+ 新话题</button>
    <button type="button" class="topic-pill topic-archived-toggle${showArchived ? " expanded" : ""}" id="btnToggleArchivedTopics" aria-expanded="${showArchived}">已归档${archivedSessions.length > 0 ? ` (${archivedSessions.length})` : ""}</button>
  </div>${archivedRowHtml}${projectMetaHtml}`;

  box.onclick = (event) => {
    if (event.target?.closest?.("#btnProjectInviteMember") && activeProj) {
      lastTopicHandlers?.onInviteProjectMember?.(activeProj);
      return;
    }
    if (event.target?.closest?.("#btnProjectNewMember") && activeProj) {
      lastTopicHandlers?.onNewProjectMember?.(activeProj);
      return;
    }
    if (event.target?.closest?.("#btnProjectArchive") && activeProj) {
      lastTopicHandlers?.onArchiveProject?.(activeProj);
      return;
    }
    const archiveBtn = event.target?.closest?.("[data-archive-session]");
    if (archiveBtn) {
      event.stopPropagation?.();
      lastTopicHandlers?.onArchiveTopic?.(archiveBtn.dataset.archiveSession, roleId);
      return;
    }
    if (event.target?.closest?.("#btnNewCeoTopic")) {
      lastTopicHandlers?.onNewTopic?.(roleId);
      return;
    }
    if (event.target?.closest?.("#btnToggleArchivedTopics")) {
      lastTopicHandlers?.onToggleArchived?.(roleId);
      return;
    }
    const tabBtn = event.target?.closest?.("[data-ceo-view]");
    if (tabBtn) {
      const mode = tabBtn.dataset.ceoView;
      const sessionId = tabBtn.dataset.sessionId || defSessId;
      lastTopicHandlers?.onSwitchView?.({ mode, sessionId, roleId });
    }
  };
  box.querySelector?.(".topic-pill.active, .topic-pill-group.active")?.scrollIntoView?.({
    inline: "nearest",
    block: "nearest",
  });
  if (isCeo) renderCeoSessionModelBar();
  return box.innerHTML;
}

export function renderCeoSessionModelBar({ force = false, fromCatalogLoad = false } = {}) {
  const box = document.getElementById("ceoSessionModelBarBox");
  if (!box) return "";
  const session = getSelectedCeoSession();
  if (!session) {
    box.innerHTML = "";
    if (box.dataset) box.dataset.sessionId = "";
    return "";
  }
  const ceoEmp = (store.employees || []).find((e) => e.id === "ceo") || null;
  const badgeText = formatSessionModelBadge(session, ceoEmp);
  const archivedLocked = session.status === "archived";

  // F-P1-3: archived readonly state ALWAYS takes precedence over focus preservation.
  if (archivedLocked) {
    sessionModelReqSeq.set(session.id, (sessionModelReqSeq.get(session.id) || 0) + 1);
    sessionModelInFlight.delete(session.id);
    if (box.dataset) box.dataset.sessionId = session.id;
    box.innerHTML = `<div class="session-model-bar readonly" id="ceoSessionModelBar">
      <span class="session-model-badge" id="sessModelBadge">${esc(badgeText || "未指定模型")}</span>
      <span class="session-model-note">已归档话题为只读，不可切换模型</span>
    </div>`;
    return box.innerHTML;
  }

  // E2E-1: lazily load real runtime catalog when opening CEO chat directly.
  if (!store.runtimeCatalog) {
    lastTopicHandlers?.onEnsureCatalog?.();
  }

  const inFlight = Boolean(sessionModelInFlight.get(session.id));
  if (fromCatalogLoad && inFlight) return box.innerHTML;
  if (!force && box.dataset?.sessionId === session.id && typeof document !== "undefined") {
    const active = document.activeElement;
    if (inFlight || (active && box.contains?.(active))) {
      const badgeEl = document.getElementById("sessModelBadge");
      if (badgeEl) badgeEl.textContent = badgeText;
      const noticeEl = document.getElementById("sessModelNotice");
      const savedNotice = sessionModelNotices.get(session.id) || "";
      if (noticeEl && savedNotice) {
        noticeEl.textContent = savedNotice;
        if (noticeEl.style) noticeEl.style.display = "";
      }
      return box.innerHTML;
    }
  }
  if (box.dataset) box.dataset.sessionId = session.id;

  const catalog = store.runtimeCatalog || FALLBACK_RUNTIME_CATALOG;
  const committedFromSession = extractSessionModel(session, ceoEmp);
  if (!inFlight) {
    sessionModelLastCommitted.set(session.id, committedFromSession);
  }
  let draft = { ...(sessionModelLastCommitted.get(session.id) || committedFromSession) };
  const runtimeList = getRuntimeOptions(catalog, draft.runtime);
  const activeRuntime = session.provider_session_id ? session.runtime : null;

  box.innerHTML = `<div class="session-model-bar" id="ceoSessionModelBar" data-session-id="${esc(session.id)}">
    <span class="session-model-badge" id="sessModelBadge" title="当前话题独立生效的模型配置">${esc(badgeText || "未指定模型")}</span>
    <div class="session-model-controls">
      <select id="sessModelRuntime" class="session-model-select" aria-label="当前话题引擎" title="切换当前话题执行引擎">
        ${runtimeList.map((rt) => `<option value="${esc(rt.id)}" ${draft.runtime === rt.id ? "selected" : ""}>${esc(rt.id)}</option>`).join("")}
      </select>
      <span id="sessModelProviderWrap" class="session-model-field">
        ${renderPickerFieldHtml({ id: "sessModelProvider", placeholder: "自定义 Provider", selectClass: "session-model-select", inputClass: "session-model-input", ariaLabel: "当前话题 Provider" })}
      </span>
      <span class="session-model-field">
        ${renderPickerFieldHtml({ id: "sessModelId", placeholder: "输入模型 ID", selectClass: "session-model-select", inputClass: "session-model-input", ariaLabel: "当前话题模型" })}
      </span>
      <span id="sessModelThinkingWrap" class="session-model-field">
        <select id="sessModelThinking" class="session-model-select" aria-label="当前话题思考档位" title="切换当前话题思考档位"></select>
        <span id="sessModelThinkingHint" class="model-thinking-fixed" style="display:none;"></span>
      </span>
      <button type="button" class="sm primary" id="sessModelApplyCustom" style="display:none;">应用</button>
    </div>
    <span id="sessModelNotice" class="session-model-notice" style="display:none;"></span>
  </div>`;

  const elRuntime = document.getElementById("sessModelRuntime");
  const elProviderWrap = document.getElementById("sessModelProviderWrap");
  const elProvider = document.getElementById("sessModelProvider");
  const elProviderCustom = document.getElementById("sessModelProviderCustom");
  const elProviderCustomWrap = document.getElementById("sessModelProviderCustomWrap");
  const elProviderResetList = document.getElementById("sessModelProviderResetList");
  const elModel = document.getElementById("sessModelId");
  const elModelCustom = document.getElementById("sessModelIdCustom");
  const elModelCustomWrap = document.getElementById("sessModelIdCustomWrap");
  const elModelResetList = document.getElementById("sessModelIdResetList");
  const elThinkingWrap = document.getElementById("sessModelThinkingWrap");
  const elThinking = document.getElementById("sessModelThinking");
  const elThinkingHint = document.getElementById("sessModelThinkingHint");
  const elApplyCustom = document.getElementById("sessModelApplyCustom");
  const elNotice = document.getElementById("sessModelNotice");
  const elBadge = document.getElementById("sessModelBadge");

  let customProviderMode = false;
  let customModelMode = false;

  const setNotice = (text, { persist = false } = {}) => {
    const clean = String(text || "");
    if (persist) {
      if (clean) sessionModelNotices.set(session.id, clean);
      else sessionModelNotices.delete(session.id);
    }
    if (!elNotice) return;
    elNotice.textContent = clean;
    if (elNotice.style) elNotice.style.display = clean ? "" : "none";
  };

  const setControlsDisabled = (disabled) => {
    for (const el of [
      elRuntime,
      elProvider,
      elProviderCustom,
      elProviderResetList,
      elModel,
      elModelCustom,
      elModelResetList,
      elThinking,
      elApplyCustom,
    ]) {
      if (el) el.disabled = Boolean(disabled);
    }
  };

  const syncThinkingControls = (rt = getRuntimeSpec(catalog, draft.runtime)) => {
    if (!rt) return;
    const tOpts = getThinkingOptions(catalog, rt.id, draft.model, draft.thinking, draft.provider);
    if (elThinking) {
      elThinking.innerHTML = tOpts.map((t) => `<option value="${esc(t.value)}">${esc(t.label)}</option>`).join("");
      if (!tOpts.some((t) => t.value === draft.thinking)) draft.thinking = rt.defaultThinking || tOpts[0]?.value || "off";
      elThinking.value = draft.thinking;
    }
    syncThinkingVisibility({ selectEl: elThinking, hintEl: elThinkingHint, wrapEl: elThinkingWrap, runtimeId: rt.id, modelId: draft.model });
  };

  const syncModelControls = (rt = getRuntimeSpec(catalog, draft.runtime)) => {
    if (!rt) return;
    const modelOpts = getModelOptions(catalog, rt.id, draft.model, draft.provider)
      .map((m) => ({ value: m.id, label: m.label || m.id }));
    syncSelectWithCustom({
      selectEl: elModel,
      customInputEl: elModelCustom,
      customWrapEl: elModelCustomWrap,
      options: modelOpts,
      currentValue: draft.model,
      customOptionLabel: "自定义模型 ID…",
      forceCustom: customModelMode,
    });
    syncThinkingControls(rt);
    if (elApplyCustom?.style) elApplyCustom.style.display = (customModelMode || customProviderMode) ? "" : "none";
  };

  const syncControls = () => {
    const rt = getRuntimeSpec(catalog, draft.runtime);
    if (!rt) return;
    if (elRuntime) elRuntime.value = rt.id;
    if (elProviderWrap?.style) elProviderWrap.style.display = rt.usesProvider ? "" : "none";
    syncSelectWithCustom({
      selectEl: elProvider,
      customInputEl: elProviderCustom,
      customWrapEl: elProviderCustomWrap,
      options: (rt.providers || []).map((p) => ({ value: p, label: p })),
      currentValue: rt.usesProvider ? draft.provider || rt.defaultProvider : rt.defaultProvider,
      customOptionLabel: "自定义 Provider…",
      forceCustom: rt.usesProvider && customProviderMode,
    });
    syncModelControls(rt);
    if (activeRuntime && activeRuntime !== rt.id) {
      setNotice("跨引擎切换仅重开本话题底层上下文，不影响其他话题");
    } else {
      setNotice(sessionModelNotices.get(session.id) || "");
    }
    setControlsDisabled(Boolean(sessionModelInFlight.get(session.id)));
  };

  const isDetached = () => elRuntime?.isConnected === false;

  const commitModel = async () => {
    // F-P1-3: never PATCH an archived session even if triggered via stale handlers.
    const liveSession = findCeoSession(session.id);
    if (!liveSession || liveSession.status === "archived") {
      renderCeoSessionModelBar({ force: true });
      return;
    }
    if (sessionModelInFlight.get(session.id)) return;
    const nextProvider = readPickerValue(elProvider, elProviderCustom);
    const nextModel = readPickerValue(elModel, elModelCustom);
    if (!nextModel) {
      showToast("模型 ID 不能为空", "warning");
      return;
    }
    const seq = (sessionModelReqSeq.get(session.id) || 0) + 1;
    sessionModelReqSeq.set(session.id, seq);
    sessionModelInFlight.set(session.id, true);
    setControlsDisabled(true);
    try {
      const res = await api(`/api/sessions/${encodeURIComponent(session.id)}/model`, {
        method: "PATCH",
        body: JSON.stringify({
          runtime: draft.runtime,
          provider: nextProvider,
          model: nextModel,
          thinking: draft.thinking,
        }),
      });
      if (sessionModelReqSeq.get(session.id) !== seq) return;
      if (findCeoSession(session.id)?.status === "archived") return;
      const confirmed = res?.session
        ? extractSessionModel(res.session, ceoEmp)
        : {
            runtime: res?.effectiveModel?.runtime || draft.runtime,
            provider: res?.effectiveModel?.provider || nextProvider,
            model: res?.effectiveModel?.model || nextModel,
            thinking: res?.effectiveModel?.thinking || draft.thinking,
          };
      sessionModelLastCommitted.set(session.id, confirmed);
      if (res?.session) {
        store.ceoSessions = (store.ceoSessions || []).map((s) => (s.id === session.id ? { ...s, ...res.session } : s));
      }
      const notices = [];
      if (res?.aliasedFrom) notices.push(`已将历史别名 ${res.aliasedFrom} 映射为 ${res.effectiveModel?.model}`);
      if (res?.willResetProviderSession) notices.push("跨引擎切换仅重开本话题底层上下文，不影响其他话题");
      const noticeText = notices.join("；");
      if (noticeText) {
        sessionModelNotices.set(session.id, noticeText);
        showToast(noticeText, "info", 4500);
      } else {
        sessionModelNotices.delete(session.id);
        showToast(`当前话题已切换为 ${formatSessionModelBadge(res?.session || { modelRuntime: confirmed.runtime, modelId: confirmed.model, modelThinking: confirmed.thinking }, ceoEmp)}`, "success");
      }
      if (getSelectedCeoSession()?.id !== session.id) return;
      draft = { ...confirmed };
      customProviderMode = false;
      customModelMode = false;
      if (isDetached()) {
        sessionModelInFlight.delete(session.id);
        renderCeoSessionModelBar({ force: true });
        return;
      }
      if (elBadge) elBadge.textContent = formatSessionModelBadge(res?.session || { modelRuntime: confirmed.runtime, modelId: confirmed.model, modelThinking: confirmed.thinking }, ceoEmp);
      syncControls();
      setNotice(noticeText);
    } catch (err) {
      if (sessionModelReqSeq.get(session.id) !== seq) return;
      if (findCeoSession(session.id)?.status === "archived") return;
      const errMsg = err?.message || "切换模型失败";
      const prevNotice = sessionModelNotices.get(session.id) || "";
      showToast(errMsg, "error");
      const rollback = sessionModelLastCommitted.get(session.id) || extractSessionModel(findCeoSession(session.id) || session, ceoEmp);
      if (getSelectedCeoSession()?.id !== session.id) return;
      draft = { ...rollback };
      customProviderMode = false;
      customModelMode = false;
      if (isDetached()) {
        sessionModelInFlight.delete(session.id);
        renderCeoSessionModelBar({ force: true });
        return;
      }
      if (elBadge) {
        elBadge.textContent = formatSessionModelBadge(
          { modelRuntime: rollback.runtime, modelId: rollback.model, modelThinking: rollback.thinking },
          ceoEmp
        );
      }
      syncControls();
      setNotice(prevNotice ? `${errMsg}（已恢复：${prevNotice}）` : errMsg);
    } finally {
      if (sessionModelReqSeq.get(session.id) === seq) {
        sessionModelInFlight.delete(session.id);
        if (getSelectedCeoSession()?.id === session.id) {
          if (isDetached()) {
            renderCeoSessionModelBar({ force: true });
          } else {
            setControlsDisabled(false);
          }
        }
      }
    }
  };

  if (elRuntime) {
    elRuntime.onchange = () => {
      customProviderMode = false;
      customModelMode = false;
      draft = applyRuntimeChange(draft, elRuntime.value, catalog);
      syncControls();
      return commitModel();
    };
  }
  if (elProvider) {
    elProvider.onchange = () => {
      if (elProvider.value === CUSTOM_PICKER_VALUE) {
        if (customProviderMode) return;
        customProviderMode = true;
        if (elProviderCustomWrap?.style) elProviderCustomWrap.style.display = "";
        if (elProvider.style) elProvider.style.display = "none";
        if (elApplyCustom?.style) elApplyCustom.style.display = "";
        if (elProviderCustom) {
          elProviderCustom.value = draft.provider || "";
          elProviderCustom.focus?.();
        }
        return;
      }
      customProviderMode = false;
      customModelMode = false;
      draft = applyProviderChange(draft, elProvider.value, catalog);
      syncControls();
      return commitModel();
    };
  }
  if (elProviderCustom) {
    elProviderCustom.oninput = () => {
      const synced = syncCustomProviderState(draft, elProviderCustom.value, catalog, customModelMode);
      if (!synced.changed) return;
      draft = synced.state;
      customModelMode = synced.customModelMode;
      syncModelControls();
    };
    elProviderCustom.onkeydown = (e) => {
      if (e.key === "Enter") { e.preventDefault(); return commitModel(); }
    };
  }
  if (elProviderResetList) {
    elProviderResetList.onclick = () => {
      customProviderMode = false;
      const rt = getRuntimeSpec(catalog, draft.runtime);
      if (rt && !rt.providers?.includes(draft.provider)) {
        draft = applyProviderChange(draft, rt.defaultProvider, catalog);
      }
      syncControls();
    };
  }
  if (elModel) {
    elModel.onchange = () => {
      if (elModel.value === CUSTOM_PICKER_VALUE) {
        if (customModelMode) return;
        customModelMode = true;
        if (elModelCustomWrap?.style) elModelCustomWrap.style.display = "";
        if (elModel.style) elModel.style.display = "none";
        if (elApplyCustom?.style) elApplyCustom.style.display = "";
        if (elModelCustom) {
          elModelCustom.value = draft.model || "";
          elModelCustom.focus?.();
        }
        return;
      }
      customModelMode = false;
      draft = applyModelChange(draft, elModel.value, catalog);
      syncControls();
      return commitModel();
    };
  }
  if (elModelResetList) {
    elModelResetList.onclick = () => {
      customModelMode = false;
      syncControls();
    };
  }
  if (elThinking) {
    elThinking.onchange = () => {
      draft.thinking = elThinking.value;
      return commitModel();
    };
  }
  if (elApplyCustom) elApplyCustom.onclick = () => commitModel();
  if (elModelCustom) {
    // F-P1-4: keep draft.model, thinking options, and visibility synced as user types custom model ID.
    elModelCustom.oninput = () => {
      const raw = elModelCustom.value.trim();
      const aliasMsg = formatAliasNotice(raw);
      if (aliasMsg) setNotice(aliasMsg);
      draft = applyModelChange(draft, raw, catalog);
      syncThinkingControls();
    };
    elModelCustom.onkeydown = (e) => {
      if (e.key === "Enter") { e.preventDefault(); return commitModel(); }
    };
  }

  syncControls();
  return box.innerHTML;
}

export function renderLiveStrip(pinnedList = getPinnedChatList()) {
  const box = document.getElementById("liveStripBox");
  if (!box) return "";
  const view = captureChatView(box);
  const active = (e) => ["working", "waiting_subordinates"].includes(e.state?.status);
  const workingSessionsOf = (e) =>
    Array.isArray(e.activeSessions) ? e.activeSessions.filter((s) => s.runtimeStatus === "working") : [];
  const busy = store.employees.filter((e) => active(e) || e.state?.queuedCount > 0 || workingSessionsOf(e).length > 0);
  if (!busy.length) {
    store.liveStripScrollTop = 0;
    box.innerHTML = "";
    if (pinnedList) pinnedList.scrollTop = pinnedList.scrollHeight;
    return "";
  }
  const running = busy.reduce((sum, e) => {
    const ws = workingSessionsOf(e);
    return sum + (ws.length > 0 ? ws.length : active(e) ? 1 : 0);
  }, 0);
  const queued = busy.reduce((sum, e) => sum + (e.state?.queuedCount || 0), 0);
  const count = [running && `运行中 ${running}`, queued && `排队 ${queued}`].filter(Boolean).join(" · ");
  const expanded = store.liveStripExpanded;
  const rowsHtml = busy
    .flatMap((e) => {
      const ws = workingSessionsOf(e);
      const usePerSession = ws.length > 1 || ws.some((s) => s.kind === "topic");
      const queueBadge =
        e.state?.queuedCount > 0
          ? ` <span class="badge unread" title="${esc(e.state.queuedHead || "")}">排队 ${e.state.queuedCount}${
              e.state.queuedHead ? ` (${esc(e.state.queuedHead)})` : ""
            }</span>`
          : "";
      if (usePerSession) {
        return ws.map((s, idx) => {
          const elapsed = formatElapsed(s.activeStartedAt || e.state?.activeStartedAt);
          const elapsedBadge = elapsed ? ` <span class="live-elapsed">⏱ ${esc(elapsed)}</span>` : "";
          const stuckBadge =
            e.state?.stuckSuspected ? ` <span class="live-stuck-badge">⏳ 疑似停滞</span>` : "";
          const topicTitle = s.kind === "default" ? "默认会话" : (s.title || s.id);
          const activity = s.activeActivity || e.state?.currentActivity || "运行中...";
          const jumpAttr = e.id === "ceo" ? ` data-jump-session="${esc(s.id)}"` : "";
          return `<div class="live-role" data-session-row="${esc(s.id)}">
            <button type="button" class="live-role-chat" data-chat-role="${esc(e.id)}"${jumpAttr}><strong>${esc(
              e.avatar || "🤖"
            )} ${esc(e.name)} · ${esc(topicTitle)}</strong>: ${esc(activity)}${elapsedBadge}${stuckBadge}${
            idx === ws.length - 1 ? queueBadge : ""
          }</button>
            <button class="danger sm btn-live-abort" data-role="${esc(e.id)}" data-session="${esc(
              s.id
            )}" title="仅中止此话题的当前运行，不影响同岗位其他并行话题">⏹ 停止</button>
          </div>`;
        });
      }
      const isWorking = e.state?.status === "working";
      const elapsed = isWorking ? formatElapsed(e.state.activeStartedAt) : "";
      const elapsedBadge = elapsed ? ` <span class="live-elapsed">⏱ ${esc(elapsed)}</span>` : "";
      const stuckBadge =
        isWorking && e.state.stuckSuspected
          ? ` <span class="live-stuck-badge">⏳ 疑似停滞</span>`
          : "";
      return [
        `<div class="live-role">
          <button type="button" class="live-role-chat" data-chat-role="${esc(e.id)}"><strong>${esc(
            e.avatar || "🤖"
          )} ${esc(e.name)}</strong>: ${esc(e.state?.currentActivity || "")}${elapsedBadge}${stuckBadge}${queueBadge}</button>
          ${
            active(e)
              ? `<button class="danger sm btn-live-abort" data-role="${esc(
                  e.id
                )}" title="立即中止当前运行，释放排队中的新消息">⏹ 停止</button>`
              : ""
          }
        </div>`,
      ];
    })
    .join("");

  box.innerHTML = `<div class="live-capsule">
    <span class="live-pulse" aria-hidden="true"></span><strong>${count}</strong>
    <span class="live-overview">${busy.map((e) => esc(e.name || e.id)).join("、")}</span>
    <button type="button" id="btnToggleLiveStrip" aria-expanded="${expanded}" aria-controls="liveStripDetails">${expanded ? "收起动态 ▴" : "展开动态 ▾"}</button>
  </div>
  <div class="live-strip-details" id="liveStripDetails"${expanded ? "" : " hidden"}>
    ${rowsHtml}
  </div>`;
  const details = document.getElementById("liveStripDetails");
  if (details) {
    if (expanded && store.liveStripScrollTop > 0) details.scrollTop = store.liveStripScrollTop;
    details.onscroll = () => {
      if (details.isConnected) store.liveStripScrollTop = details.scrollTop;
    };
  }
  if (pinnedList) pinnedList.scrollTop = pinnedList.scrollHeight;
  restoreChatFocus(view);
  box.onclick = (event) => {
    const chatBtn = event.target?.closest?.("[data-chat-role]");
    if (chatBtn) {
      const roleId = chatBtn.dataset.chatRole;
      const jumpSess = chatBtn.dataset.jumpSession;
      if (roleId === "ceo" && jumpSess && lastTopicHandlers?.onSwitchView) {
        lastTopicHandlers.onSwitchView({ mode: "topic", sessionId: jumpSess });
        return;
      }
      box.dispatchEvent(new CustomEvent("open-role-chat", { detail: roleId, bubbles: true }));
      return;
    }
    if (!event.target?.closest?.(".live-capsule")) return;
    store.liveStripExpanded = !store.liveStripExpanded;
    if (!store.liveStripExpanded) store.liveStripScrollTop = 0;
    renderLiveStrip();
    document.getElementById("btnToggleLiveStrip")?.focus({ preventScroll: true });
  };
  box.querySelectorAll(".btn-live-abort").forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      const sessionId = btn.dataset.session || "";
      try {
        const res = await api(`/api/roles/${btn.dataset.role}/abort`, {
          method: "POST",
          body: JSON.stringify({
            requestedBy: "owner",
            reason: sessionId ? `老板在对话区手动停止话题 (${sessionId})` : "老板在对话区手动停止当前任务",
            ...(sessionId ? { sessionId } : {}),
          }),
        });
        showToast(
          res.aborted
            ? `已中止 ${btn.dataset.role}${sessionId ? ` (${resolveCeoSessionTitle(sessionId)})` : ""} 当前任务`
            : res.reason || "无需中止",
          res.aborted ? "info" : "warning"
        );
      } catch (err) {
        showToast(err.message, "error");
        btn.disabled = false;
      }
    };
  });
}

function renderPendingDecisionsHtml() {
  const pending = (store.decisions || []).filter((d) => d.status === "pending");
  if (!pending.length) return "";
  return `<div class="decisions-stack">
    ${pending
      .map(
        (d) => `<div class="decision-card" data-dec="${esc(d.id)}">
          <div class="decision-top">
            <strong>❓ 待老板确认：${esc(d.title)}</strong>
            ${
              d.sessionId
                ? `<button type="button" class="topic-jump-badge" data-jump-session="${esc(
                    d.sessionId
                  )}" title="直达原话题「${esc(resolveCeoSessionTitle(d.sessionId))}」">[${esc(
                    resolveCeoSessionTitle(d.sessionId)
                  )}]</button>`
                : ""
            }
          </div>
          <div class="decision-ctx">${renderMarkdown(d.context)}</div>
          <fieldset class="decision-actions"${submittingDecisions.has(d.id) ? " disabled" : ""}>
            ${(d.options || [])
              .map(
                (opt) => `<button class="primary sm dec-opt" data-dec="${esc(d.id)}" data-ans="${esc(opt)}">${esc(opt)}</button>`
              )
              .join("")}
            <input class="dec-input" id="decInput-${esc(d.id)}" placeholder="或直接输入你的拍板决定..." />
            <button class="success sm dec-submit" data-dec="${esc(d.id)}">确认并通知 CEO</button>
          </fieldset>
        </div>`
      )
      .join("")}
  </div>`;
}

export function renderCeoTrippedBanner({ onRefresh, pinnedList = getPinnedChatList() } = {}) {
  const box = document.getElementById("ceoTrippedBannerBox");
  if (!box) return;
  const ceoEmp = store.employees.find((e) => e.id === "ceo");
  box.innerHTML =
    ceoEmp?.state?.status === "tripped"
      ? `<div class="banner ceo-tripped-banner">
          <span>⛔ <strong>CEO 已触发熔断</strong>（${esc(ceoEmp.state.lastError || "连续失败")}）— 发送新消息将自动尝试恢复，或先在「⚙️ 岗位与授权配置」切换可用引擎。</span>
          <button class="success sm" id="btnChatResetBreaker">🔄 立即重置熔断</button>
        </div>`
      : "";
  const resetBtn = document.getElementById("btnChatResetBreaker");
  if (resetBtn) {
    resetBtn.onclick = async () => {
      resetBtn.disabled = true;
      await api("/api/roles/ceo/reset-breaker", { method: "POST" });
      onRefresh?.();
    };
  }
  if (pinnedList) pinnedList.scrollTop = pinnedList.scrollHeight;
}

const chatImageTypes = ["image/png", "image/jpeg", "image/webp"];
function updateImageControls(roleId, attachKey = chatAttachmentKey(roleId)) {
  if (store.selectedRoleId !== roleId || store.activeTab !== "chat" || chatAttachmentKey(roleId) !== attachKey) return;
  const attachment = store.chatAttachments[attachKey] ??= { images: [], uploading: 0, sending: false };
  const { images, uploading, sending } = attachment;
  const archivedLocked = roleId === "ceo" && isSelectedCeoSessionArchived();
  const pick = document.getElementById("btnPickImage");
  if (!pick) return;
  pick.textContent = uploading ? "上传中…" : "🖼";
  pick.disabled = images.length + uploading >= 5 || sending || archivedLocked;
  const sendBtn = document.getElementById("btnSendCeo");
  if (sendBtn) sendBtn.disabled = Boolean(uploading || sending || archivedLocked);
  let tray = document.getElementById("ceoPendingImages");
  if (!images.length) {
    tray?.remove();
    return;
  }
  if (!tray) {
    tray = document.createElement("div");
    tray.id = "ceoPendingImages";
    pick.closest(".chat-composer").before(tray);
  }
  tray.innerHTML = images.map((img, i) => `<span><img src="${esc(img.url)}" alt="待发图片 ${i + 1}">
    <button type="button" aria-label="移除图片 ${i + 1}" data-index="${i}" ${sending ? "disabled" : ""}>×</button></span>`).join("");
  tray.onclick = e => {
    const button = e.target.closest("button[data-index]");
    if (!button || store.chatAttachments[attachKey]?.sending) return;
    images.splice(Number(button.dataset.index), 1);
    updateImageControls(roleId, attachKey);
  };
}

async function uploadChatImages(roleId, files, attachKey = chatAttachmentKey(roleId)) {
  const attachment = store.chatAttachments[attachKey] ??= { images: [], uploading: 0, sending: false };
  const { images, uploading, sending } = attachment;
  if (!files.length || sending) return;
  if (files.length + uploading + images.length > 5) return showToast("每条消息最多添加 5 张图片", "warn");
  if (files.some(f => !chatImageTypes.includes(f.type) || !f.size || f.size > 10 * 1024 * 1024)) {
    return showToast("请选择非空的 PNG、JPEG 或 WEBP 图片，单张最多 10 MB", "warn");
  }
  attachment.uploading += files.length;
  updateImageControls(roleId, attachKey);
  for (const file of files) {
    try {
      const { path, url, name, size } = await api("/api/ceo/upload-image", {
        method: "POST", headers: { "Content-Type": file.type }, body: file,
      });
      images.push({ path, url, name, size });
    } catch (err) {
      showToast(`图片上传失败：${err.message}`, "error");
    } finally {
      attachment.uploading--;
      updateImageControls(roleId, attachKey);
    }
  }
}

function empSessionTitle(roleId, id) {
  if (!id || id === "sess-default-" + roleId) return "";
  return store.employees.find(e => e.id === roleId)?.activeSessions?.find(s => s.id === id)?.title || id;
}

const actionNames = {
  delegate: "派单", delegate_async: "异步派单", reply: "任务回复", failed: "执行失败",
  ask: "跨岗询问", ask_async: "异步询问", answer: "协作答复",
  steer: "立即纠偏", steer_interrupt: "抢占纠偏", steer_queue: "排队纠偏", steer_reply: "纠偏回复",
  steer_history: "历史纠偏", callback: "异步回调", callback_failed: "失败回调",
  batch: "批量派单", batch_reply: "批次回复", batch_progress: "逐项回调", batch_callback: "批次汇总",
};
const participant = id => id === "ceo" ? "CEO" : id === "owner" ? "老板" : id === "barrier" ? "调度系统" : id === "unknown" ? "来源未留存" : id;

function chatMessageHtml(m, roleId) {
  const ceo = roleId === "ceo";
  const name = store.employees.find(e => e.id === roleId)?.name || roleId;
  const cls =
    m.sender === "owner"
      ? "owner"
      : m.kind === "instruction"
      ? "incoming"
      : m.kind === "briefing"
      ? "briefing"
      : m.kind === "report"
      ? "report"
      : m.kind === "decision"
      ? "decision-msg"
      : m.kind === "alert" || m.kind === "error"
      ? "alert"
      : "ceo";
  const label =
    m.sourceLabel ||
    (m.sender === "owner" ? "你（老板）" : m.kind === "report" ? "📬 CEO 主动汇报" : ceo ? "👑 CEO" : name);
  const topicBadgeHtml =
    ceo && store.ceoViewMode === "overview"
      ? (() => {
          const sessId = m.session_id || DEFAULT_CEO_SESSION_ID;
          const sessTitle = resolveCeoSessionTitle(sessId, m.session_title);
          return ` <button type="button" class="topic-jump-badge" data-jump-session="${esc(
            sessId
          )}" title="进入话题「${esc(sessTitle)}」查看完整对话并追问">[${esc(sessTitle)}]</button>`;
        })()
      : "";
  const expandHtml = m.truncated
    ? `<div class="msg-expand-wrap"><button class="sm msg-expand-btn" data-msg-id="${esc(String(m.id))}">📄 展开全文${
        m.fullLength ? `（共 ${m.fullLength} 字）` : ""
      }</button></div>`
    : "";
  const activeRunId = store.liveTurns?.[liveTurnKey(roleId)]?.runId || store.employees.find(e => e.id === roleId)?.state?.activeRunId;
  const traceHtml =
    m.trace &&
    (Number(m.trace.toolCount || 0) > 0 || Number(m.trace.eventCount || 0) > 0) &&
    m.trace.runId !== activeRunId
      ? `<details class="inline-trace historical-trace" data-run-id="${esc(String(m.trace.runId))}">
          <summary>⚙ 已执行 ${Number(m.trace.toolCount || 0)} 次工具 · 思考过程（点击展开）</summary>
          <ol><li class="muted">点击展开查看执行细节...</li></ol>
        </details>`
      : "";
  if (m.kind === "activity") {
    const summary = String(m.content || "").trim().replace(/\s+/g, " ").slice(0, 100);
    const route = participant(m.sender) + " → " + participant(m.recipient);
    const session = !ceo && empSessionTitle(roleId, m.session_id);
    const meta = [session, m.task_id].filter(Boolean).join(" · ");
    return `<details class="msg chat-activity" data-action="${esc(m.action)}" data-msg-id="${esc(String(m.id))}">
      <summary><b>${esc(actionNames[m.action] || m.action)}</b><span>${esc(route)}</span>
        <span class="activity-preview">${esc(summary)}</span><time>${esc((m.created_at || "").slice(11, 19))}</time></summary>
      <div class="msg-body">${esc(m.content)}</div>${expandHtml}
      <div class="msg-meta">${esc(meta)}${topicBadgeHtml}</div>${traceHtml}
    </details>`;
  }
  return `
    <div class="msg ${cls}" data-msg-id="${esc(String(m.id))}">
      <div class="msg-meta">${esc(label)} · ${esc((m.created_at || "").slice(11, 19))}${topicBadgeHtml}</div>
      <div class="msg-body">${renderMarkdown(m.content)}</div>
      ${expandHtml}
    </div>${traceHtml}
  `;
}

const traceIcon = { thinking: "💭", tool_start: "🛠", tool_end: "✓", status: "·" };

export function formatTraceStepsHtml(steps = []) {
  return steps.map(({ ts, type, summary, payload = {} }) => {
    const parsedPayload = typeof payload === "string"
      ? (() => { try { return JSON.parse(payload); } catch { return {}; } })()
      : (payload || {});
    const preview = parsedPayload.preview || (type === "thinking" ? parsedPayload.text :
      [parsedPayload.command ?? parsedPayload.args, parsedPayload.output ?? parsedPayload.result].filter(x => x != null)
        .map(x => typeof x === "string" ? x : JSON.stringify(x)).join("\n"));
    return `<li>${esc((ts || "").slice(11, 19))} ${traceIcon[type] || "·"} ${esc(summary || "")}${preview ? `<pre>${esc(preview.slice(0, 1800))}</pre>` : ""}</li>`;
  }).join("");
}

export function recordLiveEvent(ev) {
  if (!ev.runId || (!Object.hasOwn(traceIcon, ev.type) && ev.type !== "message")) return;
  const key = ev.roleId === "ceo"
    ? liveTurnKey("ceo", ev.sessionId || DEFAULT_CEO_SESSION_ID)
    : liveTurnKey(ev.roleId, ev.sessionId || null);
  let turn = store.liveTurns[key];
  if (!turn || turn.runId !== ev.runId || (ev.taskId && turn.taskId !== ev.taskId)) {
    if (turn && ev.id <= Math.max(turn.steps.at(-1)?.id ?? -1, turn.lastMessage?.id ?? -1)) return;
    turn = store.liveTurns[key] = {
      runId: ev.runId,
      taskId: ev.taskId,
      sessionId: ev.roleId === "ceo" ? (ev.sessionId || DEFAULT_CEO_SESSION_ID) : (ev.sessionId || null),
      steps: [],
      startedAt: ev.ts,
      open: false,
    };
  }
  if (ev.type === "message") {
    const hasFull = e => typeof e?.payload?.text === "string";
    if (!turn.lastMessage || ev.id > turn.lastMessage.id || (ev.id === turn.lastMessage.id && hasFull(ev) && !hasFull(turn.lastMessage))) {
      turn.lastMessage = ev;
    }
  } else if (!turn.steps.some(e => e.id === ev.id)) {
    turn.steps = [...turn.steps, ev].sort((a, b) => a.id - b.id).slice(-120);
  }
}

export function restoreLiveTurn(roleId, { runs = [], events = [] }, state) {
  const runningRuns = runs.filter((r) => r.status === "running");
  for (const run of runningRuns) {
    const taskId = (run.id === state?.activeRunId && state?.activeTaskId) || run.task_id;
    const sessionId = roleId === "ceo" ? (run.session_id || DEFAULT_CEO_SESSION_ID) : (run.session_id || null);
    for (const row of events) {
      if (row.run_id !== run.id) continue;
      const payload = JSON.parse(row.payload_json || "{}");
      const eventTaskId = payload.liveTaskId ?? run.task_id;
      if (eventTaskId !== taskId) continue;
      recordLiveEvent({
        roleId,
        sessionId,
        runId: run.id,
        taskId,
        id: row.id,
        type: row.event_type,
        summary: row.summary,
        payload,
        ts: row.created_at,
      });
    }
  }
}

export function renderInlineLiveTurn(roleId) {
  const list = document.getElementById("chatList");
  const box = document.getElementById("inlineLiveTurn");
  if (list?.dataset?.role !== roleId || !box) return;
  if (roleId === "ceo" && store.ceoViewMode === "overview") {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  const pinned = getPinnedChatList();
  const turnKey = liveTurnKey(roleId);
  const turn = store.liveTurns[turnKey];
  const messages = roleId === "ceo" ? store.ceoMessages : store.roleMessages[chatRoomKey(roleId)]?.messages;
  const reply = turn?.taskId && messages?.findLast(m => m.task_id === turn.taskId && m.sender !== "owner" && m.kind !== "instruction" && m.kind !== "activity");
  const emp = store.employees.find(e => e.id === roleId);
  const selectedSid = getSelectedSessionIdForRole(roleId);
  const isDefaultSid = selectedSid === defaultSessionIdForRole(roleId);
  const expectedRunId = findSessionForRole(roleId, selectedSid)?.activeRunId ?? (isDefaultSid ? emp?.state?.activeRunId : null);
  const active = !reply && Boolean(turn?.runId && turn.runId === expectedRunId);
  box.hidden = !turn || (!turn.steps.length && !turn.lastMessage);
  if (box.hidden) {
    box.innerHTML = "";
    return;
  }
  if (box.dataset.run !== turn.runId || box.dataset.task !== (turn.taskId || "")) {
    box.dataset.run = turn.runId;
    box.dataset.task = turn.taskId || "";
    box.innerHTML = `<details class="inline-trace"><summary></summary><ol></ol></details>
      <div class="msg ceo inline-reply" hidden><div class="msg-body"></div></div>`;
    const details = box.querySelector("details");
    details.open = turn.open;
    details.ontoggle = () => { turn.open = details.open; };
  }
  const { steps, lastMessage } = turn;
  const tools = steps.filter(e => e.type === "tool_start").length;
  const elapsed = formatElapsed(turn.startedAt);
  box.querySelector("summary").textContent = `⚙ 思考与工具 · ${tools} 次工具 · ${active ? "进行中 · 点击展开" : "已结束 · 点击展开"}${elapsed && active ? ` · ${elapsed}` : ""}`;
  const trace = box.querySelector("ol");
  const key = `${steps.length}/${steps.at(-1)?.id ?? ""}`;
  if (trace.dataset.steps !== key) {
    trace.dataset.steps = key;
    trace.innerHTML = formatTraceStepsHtml(steps);
  }
  const streamText = active ? (lastMessage?.payload?.text || lastMessage?.payload?.preview || lastMessage?.summary || "") : "";
  const bubble = box.querySelector(".inline-reply");
  bubble.hidden = !streamText;
  if (bubble._rendered !== streamText) {
    bubble._rendered = streamText;
    bubble.firstElementChild.innerHTML = streamText ? renderMarkdown(streamText) : "";
    if (streamText) hydrateCachedMermaid(bubble.firstElementChild);
  }
  const replyNode = reply && list.querySelector(`.msg[data-msg-id="${CSS.escape(String(reply.id))}"]`);
  if (replyNode ? box.nextElementSibling !== replyNode : list.lastElementChild !== box) {
    list.insertBefore(box, replyNode || null);
  }
  if (pinned) list.scrollTop = list.scrollHeight;
}

export function updateChatMessage(roleId, message) {
  const list = document.getElementById("chatList");
  if (list?.dataset?.role !== roleId) return;
  if (roleId !== "ceo" && list.dataset.session && message?.session_id) {
    if (message.session_id !== list.dataset.session) return;
  }
  const pinned = getPinnedChatList();
  const msgSel = `.msg[data-msg-id="${CSS.escape(String(message.id))}"]`;
  const previous = list.querySelector(msgSel);
  if (previous) previous.outerHTML = chatMessageHtml(message, roleId);
  else {
    list.querySelector("[data-chat-empty]")?.remove();
    list.insertAdjacentHTML("beforeend", chatMessageHtml(message, roleId));
  }
  const mounted = list.querySelector(msgSel);
  if (mounted) hydrateCachedMermaid(mounted);
  renderInlineLiveTurn(roleId);
  if (pinned) list.scrollTop = list.scrollHeight;
}

export function updateDirectControls(state) {
  const status = document.getElementById("directStatus");
  if (!status) return;
  const busy = ["working", "waiting_subordinates"].includes(state?.status);
  status.textContent = [busy ? state.currentActivity || "工作中" : "待命", state?.queuedCount ? `排队 ${state.queuedCount}` : ""].filter(Boolean).join(" · ");
  for (const action of ["interrupt", "queue"]) document.querySelector(`[data-direct="${action}"]`).hidden = !busy;
}

export function renderCeoChat(container, { roleId = "ceo", onRefresh, preserveScroll = false, topicHandlers = lastTopicHandlers } = {}) {
  if (topicHandlers) lastTopicHandlers = topicHandlers;
  const ceo = roleId === "ceo";
  const emp = store.employees.find(e => e.id === roleId);
  const name = ceo ? "CEO" : emp?.name || roleId;
  const endpoint = ceo ? "/api/ceo" : `/api/roles/${encodeURIComponent(roleId)}`;
  const renderedViewMode = ceo ? store.ceoViewMode : "topic";
  const renderedSessionId = ceo ? (store.selectedCeoSessionId || DEFAULT_CEO_SESSION_ID) : getSelectedSessionIdForRole(roleId);
  const isRoleTopicSession = !ceo && renderedSessionId !== defaultSessionIdForRole(roleId);
  const roomKey = ceo ? null : chatRoomKey(roleId, renderedSessionId);
  const room = ceo ? null : (store.roleMessages[roomKey] ??= { messages: [], hasMore: false, draft: "" });
  const renderedDraftKey = ceo ? (renderedViewMode === "overview" ? "__overview__" : renderedSessionId) : renderedSessionId;
  const messages = () => ceo ? store.ceoMessages : room.messages;
  const attachKey = chatAttachmentKey(roleId);
  const attachment = store.chatAttachments[attachKey] ??= { images: [], uploading: 0, sending: false };
  const draft = () => {
    if (!ceo) return room.draft;
    return Object.prototype.hasOwnProperty.call(store.ceoDrafts || {}, renderedDraftKey)
      ? store.ceoDrafts[renderedDraftKey]
      : "";
  };
  const setDraft = value => {
    if (ceo) {
      store.ceoDrafts ??= Object.create(null);
      store.ceoDrafts[renderedDraftKey] = value;
      if (roomIsCurrent()) store.ceoDraft = value;
    } else room.draft = value;
  };
  const isShowing = () => store.selectedRoleId === roleId && store.activeTab === "chat";
  const roomIsCurrent = () =>
    ceo
      ? store.ceoViewMode === renderedViewMode && (store.selectedCeoSessionId || DEFAULT_CEO_SESSION_ID) === renderedSessionId
      : store.roleMessages[roomKey] === room && getSelectedSessionIdForRole(roleId) === renderedSessionId;
  const render = (preserveScroll = true) => {
    if (isShowing() && roomIsCurrent()) renderCeoChat(container, { roleId, onRefresh, preserveScroll, topicHandlers: lastTopicHandlers });
  };
  const view = captureChatView(container);
  const unread = ceo ? store.stats.ceoInboxUnread ?? 0 : 0;
  const selectedCeoSession = getSelectedRoleSession(roleId);
  const archivedLocked = Boolean(selectedCeoSession?.status === "archived");
  const isOverview = ceo && store.ceoViewMode === "overview";
  const prevList = preserveScroll ? document.getElementById("chatList") : null;
  const prevScrollHeight = prevList ? prevList.scrollHeight : 0;
  const prevScrollTop = prevList ? prevList.scrollTop : 0;
  const wasPinned = Boolean(getPinnedChatList());
  const prepended = preserveScroll === "prepend";

  const olderBtnHtml = (ceo ? store.ceoMessagesHasMore : room.hasMore)
    ? `<div class="chat-load-more-wrap"><button class="sm chat-load-more" id="btnLoadOlderMessages">⬆ 加载更早消息</button></div>`
    : "";

  const msgs = messages().map(m => chatMessageHtml(m, roleId)).join("");

  const inboxNotice =
    unread > 0
      ? `<div class="banner compact" title="CEO 收件箱 · 每日 ${esc(store.company?.dailyBriefingTime || "18:00")} 定时汇总">
          <span>📥 未读 <strong>${unread}</strong></span>
          <button class="primary sm" id="btnBriefNow" title="让 CEO 立刻汇总当前进展">立即汇报</button>
        </div>`
      : "";

  const archivedBannerHtml = archivedLocked
    ? `<div class="banner archived-topic-banner" id="archivedTopicBanner">
        <span>📦 话题「${esc(selectedCeoSession.title || selectedCeoSession.id)}」已归档（只读查看，完整上下文已保留）</span>
        <button class="success sm" id="btnUnarchiveTopic">🔄 重新激活</button>
      </div>`
    : "";

  const emptyCeoHtml = isOverview
    ? `<div class="card" data-chat-empty style="color:var(--muted);line-height:1.75;">
        <strong>📊 总汇报聚合流</strong> · 这里汇总各话题的正式汇报、简报、待确认卡、告警与岗位间交流。点击上方话题可进入具体对话，或直接下方发言（默认进入默认会话）。
      </div>`
    : `<div class="card" data-chat-empty style="color:var(--muted);line-height:1.75;">
        <strong>你好，老板。</strong> 你可以直接和我对话，也可以从员工列表选择岗位。
      </div>`;

  const inputPlaceholder = archivedLocked
    ? "已归档（只读），点击上方「重新激活」继续"
    : isOverview
    ? "发往默认会话，或点上方话题"
    : "输入消息";

  container.innerHTML = `
    <div class="chat-wrap">
      ${ceo ? `<div id="ceoTopicBarBox"></div><div id="ceoSessionModelBarBox"></div><div id="ceoTrippedBannerBox"></div>${archivedBannerHtml}${renderPendingDecisionsHtml()}` :
        `<div id="ceoTopicBarBox"></div><div class="banner">直连 ${esc(name)} · 不经 CEO 转述</div>${archivedBannerHtml}`}
      <div class="chat-list" id="chatList" data-role="${esc(roleId)}" data-session="${esc(renderedSessionId)}">
        ${olderBtnHtml}
        ${
          msgs || (ceo
          ? emptyCeoHtml : (room.loaded ? '<div class="card" data-chat-empty>暂无对话或运行记录。</div>' : '<div class="card" data-chat-empty>⏳ 正在加载完整对话与运行记录...</div>'))
        }
        <div id="inlineLiveTurn" hidden></div>
      </div>
      ${ceo ? `<div class="chat-statusbar"><div id="liveStripBox"></div>${inboxNotice}</div>` : ""}
      <div class="chat-footer${archivedLocked ? " is-archived" : ""}">
        ${ceo ? `<div id="quickChips" class="quick-chips${store.quickChipsExpanded ? " expanded" : ""}">
          <button class="chip" data-q="请汇报各部门当前核心交付、卡点与下一步动作。"${archivedLocked ? " disabled" : ""}>📋 汇报当前核心进展与卡点</button>
          <button class="chip" id="btnClearChat" style="margin-left:auto;"${archivedLocked || isOverview ? " disabled" : ""}${archivedLocked ? ' title="已归档话题为只读，不可清空"' : isOverview ? ' title="请切入具体活跃话题后清空该话题对话"' : ""}>🗑 清空对话</button>
        </div>` : `<div class="chat-composer direct-controls">
          <button hidden data-direct="interrupt" class="sm">⚡ 立即纠偏</button><button hidden data-direct="queue" class="sm">⏳ 排队顺延</button>
          <button class="sm" id="btnClearChat"${archivedLocked ? " disabled" : ""}>🗑 清空对话</button>
          <span id="directStatus" class="muted"></span>
        </div>`}
        <div class="chat-composer">
          ${ceo ? `<button type="button" id="btnToggleQuickChips" aria-label="快捷指令" title="快捷指令" aria-controls="quickChips" aria-expanded="${store.quickChipsExpanded}">⚡</button>` : ""}
          <button type="button" id="btnPickImage" aria-label="添加图片" title="添加图片"${archivedLocked ? " disabled" : ""}>🖼</button>
          <input type="file" id="ceoImageInput" accept="image/png,image/jpeg,image/webp" multiple hidden>
          <textarea id="ceoInput" rows="1" aria-label="给 ${esc(name)} 的消息" placeholder="${esc(inputPlaceholder)}" title="Ctrl+Enter 发送"${archivedLocked ? " disabled" : ""}></textarea>
          <button class="primary" id="btnSendCeo" aria-label="发送给 ${esc(name)}"${archivedLocked ? " disabled" : ""}>发送</button>
        </div>
      </div>
    </div>
  `;

  updateDirectControls(emp?.state);
  renderInlineLiveTurn(roleId);
  if (ceo) { renderCeoTopicBar(lastTopicHandlers, "ceo"); renderCeoTrippedBanner({ onRefresh }); renderLiveStrip(); }
  else { renderCeoTopicBar(lastTopicHandlers, roleId); }
  const unarchiveBtn = document.getElementById("btnUnarchiveTopic");
  if (unarchiveBtn && selectedCeoSession) {
    unarchiveBtn.onclick = () => {
      unarchiveBtn.disabled = true;
      lastTopicHandlers?.onUnarchiveTopic?.(selectedCeoSession.id, roleId);
    };
  }
  const quickToggle = document.getElementById("btnToggleQuickChips");
  if (quickToggle) quickToggle.onclick = () => {
    store.quickChipsExpanded = !store.quickChipsExpanded;
    document.getElementById("quickChips").classList.toggle("expanded", store.quickChipsExpanded);
    quickToggle.setAttribute("aria-expanded", String(store.quickChipsExpanded));
  };
  const list = document.getElementById("chatList");
  if (list) {
    hydrateCachedMermaid(list);
    if (prevList && (prepended || !wasPinned)) {
      list.scrollTop = Math.max(0, prevScrollTop + (prepended ? list.scrollHeight - prevScrollHeight : 0));
    } else {
      list.scrollTop = list.scrollHeight;
    }
  }

  const olderBtn = document.getElementById("btnLoadOlderMessages");
  if (olderBtn) {
    olderBtn.onclick = async () => {
      if (!isShowing() || !roomIsCurrent()) return;
      const oldestId = messages()[0]?.id;
      if (oldestId === undefined || oldestId === null) return;
      olderBtn.disabled = true;
      olderBtn.textContent = "加载中...";
      try {
        const viewQuery = ceo
          ? renderedViewMode === "overview"
            ? "view=overview&"
            : (store.ceoSessions?.length > 0 || renderedSessionId !== DEFAULT_CEO_SESSION_ID)
            ? `sessionId=${encodeURIComponent(renderedSessionId)}&`
            : ""
          : isRoleTopicSession
          ? `sessionId=${encodeURIComponent(renderedSessionId)}&`
          : "";
        const res = await api(`${endpoint}/messages?${viewQuery}beforeId=${encodeURIComponent(oldestId)}&limit=20`);
        if (!roomIsCurrent()) return;
        const incoming = Array.isArray(res.messages) ? res.messages : [];
        const existingIds = new Set(messages().map((m) => String(m.id)));
        const older = incoming.filter((m) => !existingIds.has(String(m.id)));
        const merged = [...older, ...messages()];
        if (ceo) {
          store.ceoMessages = merged;
          store.ceoMessagesHasMore = Boolean(res.hasMore);
        } else Object.assign(room, { messages: merged, hasMore: Boolean(res.hasMore) });
        render("prepend");
      } catch (err) {
        if (roomIsCurrent()) {
          olderBtn.disabled = false;
          olderBtn.textContent = "⬆ 加载更早消息";
        }
        showToast(err.message || "加载更早消息失败", "error");
      }
    };
  }

  if (list?.addEventListener) list.addEventListener("toggle", async (e) => {
    const details = e.target;
    if (!details?.classList?.contains("historical-trace") || !details.open || details.dataset.loaded) return;
    const runId = details.dataset.runId;
    if (!runId) return;
    details.dataset.loaded = "loading";
    const ol = details.querySelector("ol");
    try {
      const res = await api(`/api/runs/${encodeURIComponent(runId)}/events`);
      if (!roomIsCurrent() || !isShowing()) return;
      const steps = Array.isArray(res?.events) ? res.events.map(row => ({
        id: row.id, ts: row.created_at, type: row.event_type, summary: row.summary, payload: row.payload_json,
      })) : [];
      if (ol) ol.innerHTML = steps.length ? formatTraceStepsHtml(steps) : '<li class="muted">无工具或思考细节记录。</li>';
      details.dataset.loaded = "1";
    } catch (err) {
      delete details.dataset.loaded;
      if (ol) ol.innerHTML = `<li class="muted">加载明细失败：${esc(err.message)}</li>`;
    }
  }, true);

  if (list) list.onclick = async e => {
    const jumpBtn = e.target?.closest?.("[data-jump-session]");
    if (jumpBtn) {
      lastTopicHandlers?.onSwitchView?.({ mode: "topic", sessionId: jumpBtn.dataset.jumpSession });
      return;
    }
    const btn = e.target.closest(".msg-expand-btn");
    if (!btn) return;
    const msgId = btn.dataset.msgId;
    btn.disabled = true;
    btn.textContent = "加载全文中...";
    try {
      const res = await api(`${endpoint}/messages/${encodeURIComponent(msgId)}`);
      if (!roomIsCurrent()) return;
      const full = res?.message;
      const targetMsg = messages().find((m) => String(m.id) === String(msgId));
      if (targetMsg && full) {
        targetMsg.content = full.content;
        targetMsg.truncated = false;
        if (full.fullLength !== undefined) targetMsg.fullLength = full.fullLength;
      }
      if (!isShowing()) return;
      const curList = document.getElementById("chatList");
      const msgEl = btn.isConnected !== false
        ? btn.closest(".msg")
        : curList?.querySelector(`.msg[data-msg-id="${CSS.escape(String(msgId))}"]`);
      const bodyEl = msgEl && msgEl.isConnected !== false ? msgEl.querySelector(".msg-body") : null;
      if (bodyEl && full) {
        if (full.kind === "activity") bodyEl.textContent = full.content;
        else {
          bodyEl.innerHTML = renderMarkdown(full.content);
          hydrateCachedMermaid(bodyEl);
        }
        (btn.isConnected !== false ? btn.closest(".msg-expand-wrap") : msgEl.querySelector(".msg-expand-wrap"))?.remove();
      } else {
        render();
      }
    } catch (err) {
      btn.disabled = false;
      btn.textContent = "📄 展开全文";
      showToast(err.message || "展开全文失败", "error");
    }
  };

  const ceoInput = document.getElementById("ceoInput");
  const picker = document.getElementById("ceoImageInput");
  if (picker) {
    document.getElementById("btnPickImage").onclick = () => picker.click();
    picker.onchange = () => {
      const files = Array.from(picker.files);
      picker.value = "";
      return uploadChatImages(roleId, files, attachKey);
    };
  }
  updateImageControls(roleId, attachKey);
  ceoInput.value = draft() || "";
  ceoInput.oninput = () => setDraft(ceoInput.value);
  ceoInput.onpaste = e => {
    const files = Array.from(e.clipboardData?.items || []).filter(item => item.kind === "file" && chatImageTypes.includes(item.type))
      .map(item => item.getAsFile()).filter(Boolean);
    if (files.length) {
      e.preventDefault();
      return uploadChatImages(roleId, files, attachKey);
    }
  };
  restoreChatFocus(view);

  container.querySelectorAll(".decisions-stack [data-jump-session]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation?.();
      lastTopicHandlers?.onSwitchView?.({ mode: "topic", sessionId: btn.dataset.jumpSession });
    };
  });

  container.querySelectorAll(decisionButtons).forEach((btn) => {
    btn.onclick = async () => {
      const { dec: id, ans: option } = btn.dataset;
      if (submittingDecisions.has(id)) return;
      const inputId = `decInput-${id}`;
      const answer = option ?? document.getElementById(inputId)?.value.trim();
      if (!answer) return showToast("请输入你的拍板决定，或直接点上方选项按钮", "warn");
      submittingDecisions.add(id);
      btn.closest("fieldset").disabled = true;
      try {
        const { decision } = await api(`/api/decisions/${encodeURIComponent(id)}/resolve`, {
          method: "POST",
          body: JSON.stringify({ answer, status: "confirmed" }),
        });
        if (store.decisions.some(d => d.id === id && d.status === "pending")) {
          store.decisions = store.decisions.map(d => d.id === id ? decision ?? { ...d, status: "confirmed", owner_answer: answer } : d);
          if (document.getElementById(inputId)) renderCeoChat(container, { onRefresh, preserveScroll: true });
        }
        showToast("已确认拍板并通知 CEO 执行", "success");
      } catch (err) {
        showToast(err.message, "error");
        if (err.status === 409) await onRefresh?.();
      } finally {
        submittingDecisions.delete(id);
        const current = document.getElementById(inputId)?.closest("fieldset");
        if (current) current.disabled = false;
      }
    };
  });

  const briefBtn = document.getElementById("btnBriefNow");
  if (briefBtn) {
    briefBtn.onclick = async () => {
      briefBtn.disabled = true;
      briefBtn.textContent = "汇总中…";
      await api("/api/ceo/briefing", { method: "POST", body: JSON.stringify({}) });
    };
  }

  container.querySelectorAll(".chip[data-q]").forEach((c) => {
    c.onclick = () => {
      const inp = document.getElementById("ceoInput");
      inp.value = c.dataset.q;
      setDraft(inp.value);
      inp.focus();
    };
  });

  document.getElementById("btnClearChat").onclick = async () => {
    if (!isShowing() || !roomIsCurrent()) return;
    if (archivedLocked || isOverview) return;
    const targetSessionId = ceo ? renderedSessionId : (isRoleTopicSession ? renderedSessionId : null);
    const topicTitle = (ceo || isRoleTopicSession) ? resolveSessionTitle(roleId, targetSessionId) : name;
    const ok = await showConfirm({
      title: (ceo || isRoleTopicSession) ? `清空话题「${topicTitle}」的对话历史？` : `清空 ${name} 对话历史？`,
      message: (ceo || isRoleTopicSession)
        ? "仅清空当前话题的聊天展示，不影响其他话题、待确认项与独立记忆仓。"
        : "仅清空当前聊天展示；待确认项与独立记忆仓将完整保留。",
      confirmText: "清空对话",
      danger: true,
    });
    if (!ok || !roomIsCurrent()) return;
    await api(`${endpoint}/clear`, {
      method: "POST",
      ...(targetSessionId ? { body: JSON.stringify({ sessionId: targetSessionId }) } : {}),
    });
    delete store.liveTurns[liveTurnKey(roleId, targetSessionId)];
    if (!roomIsCurrent()) return;
    if (ceo) {
      store.ceoMessages = [];
      store.ceoMessagesHasMore = false;
    } else {
      room.messages.length = 0;
      room.hasMore = false;
    }
    if (isShowing()) renderCeoChat(container, { roleId, onRefresh, topicHandlers: lastTopicHandlers });
    showToast((ceo || isRoleTopicSession) ? `已清空话题「${topicTitle}」对话展示` : `已清空 ${name} 对话展示`, "info");
  };

  if (!ceo) container.querySelectorAll("[data-direct]").forEach(btn => {
    btn.onclick = async () => {
      const action = btn.dataset.direct;
      const message = ceoInput.value.trim();
      if (!message) return showToast("请先在输入框填入纠偏指令", "warn");
      try {
        const out = await api(`${endpoint}/steer`, { method: "POST",
          body: JSON.stringify(action === "queue" ? { message, queue: true } : { message }) });
        if (room.draft.trim() === message) {
          room.draft = "";
          if (isShowing() && roomIsCurrent() && ceoInput.isConnected) ceoInput.value = "";
        }
        showToast(out.interrupted
          ? (out.preservedSessionId ? "已打断并保会话重续" : "已打断，正在启动纠偏")
          : out.queued ? "已排队顺延" : "已提交纠偏", "info");
      } catch (err) { showToast(err.message, "error"); }
    };
  });

  const send = async () => {
    if (attachment.uploading || attachment.sending || archivedLocked || !isShowing() || !roomIsCurrent()) return;
    const textDraft = document.getElementById("ceoInput").value;
    const text = textDraft.trim();
    const images = attachment.images.map(img => img.path);
    if (!text && !images.length) return;
    const targetSessionId = ceo
      ? renderedViewMode === "overview"
        ? DEFAULT_CEO_SESSION_ID
        : renderedSessionId
      : isRoleTopicSession
      ? renderedSessionId
      : null;
    const sendingFromOverview = ceo && renderedViewMode === "overview";
    setDraft(textDraft);
    attachment.sending = true;
    updateImageControls(roleId, attachKey);
    try {
      await api(`${endpoint}/chat`, {
        method: "POST",
        body: JSON.stringify({ message: text, images, ...(targetSessionId ? { sessionId: targetSessionId } : {}) }),
      });
      attachment.images.length = 0;
      if (draft() === textDraft) {
        setDraft("");
        const current = isShowing() && roomIsCurrent() && document.getElementById("ceoInput");
        if (current) current.value = "";
      }
      if (sendingFromOverview && isShowing() && roomIsCurrent()) {
        await lastTopicHandlers?.onSwitchView?.({ mode: "topic", sessionId: DEFAULT_CEO_SESSION_ID });
      }
    } catch (err) {
      showToast(`发送失败：${err.message}`, "error");
    } finally {
      attachment.sending = false;
      updateImageControls(roleId, attachKey);
    }
  };
  document.getElementById("btnSendCeo").onclick = send;
  document.getElementById("ceoInput").onkeydown = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      return send();
    }
  };
}
