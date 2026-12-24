import { esc } from "./markdown.js";

const LAYOUT_KEY = "agentCompany.desktopLayout.v1";

export function isDesktopApp() {
  return Boolean(window.agentDesktop && window.agentDesktop.isDesktop);
}

export function showToast(message, type = "info", durationMs = 3400) {
  const stack = document.getElementById("toastStack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = `toast toast-${type}`;
  const icon = type === "success" ? "✅" : type === "error" ? "⛔" : type === "warn" ? "⚠️" : "💡";
  el.innerHTML = `<span class="toast-icon">${icon}</span><span class="toast-msg">${esc(String(message || ""))}</span>`;
  stack.appendChild(el);
  requestAnimationFrame(() => el.classList.add("show"));
  const close = () => {
    el.classList.remove("show");
    setTimeout(() => el.remove(), 220);
  };
  el.onclick = close;
  if (durationMs > 0) setTimeout(close, durationMs);
}

export function showConfirm({
  title = "请确认操作",
  message = "",
  confirmText = "确认",
  cancelText = "取消",
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    const backdrop = document.getElementById("confirmBackdrop");
    const box = document.getElementById("confirmBox");
    if (!backdrop || !box) {
      resolve(window.confirm(message || title));
      return;
    }

    box.innerHTML = `
      <h3 style="font-size:14px;margin-bottom:4px;">${esc(title)}</h3>
      <div style="font-size:12.5px;color:var(--muted);line-height:1.6;">${esc(message)}</div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px;">
        <button id="cfCancel">${esc(cancelText)}</button>
        <button id="cfOk" class="${danger ? "danger" : "primary"}">${esc(confirmText)}</button>
      </div>
    `;
    backdrop.classList.add("open");

    const cleanup = (val) => {
      backdrop.classList.remove("open");
      window.removeEventListener("keydown", onKey, true);
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cleanup(false);
      } else if (e.key === "Enter") {
        e.preventDefault();
        cleanup(true);
      }
    };

    window.addEventListener("keydown", onKey, true);
    document.getElementById("cfCancel").onclick = () => cleanup(false);
    document.getElementById("cfOk").onclick = () => cleanup(true);
    backdrop.onclick = (e) => {
      if (e.target === backdrop) cleanup(false);
    };
    document.getElementById("cfOk").focus();
  });
}

export function updateReconnectBar(state, detail = "") {
  const bar = document.getElementById("reconnectBar");
  if (!bar) return;
  if (state === "online") {
    bar.classList.remove("visible");
    bar.innerHTML = "";
    return;
  }
  const text =
    detail ||
    (state === "reconnecting"
      ? "正在等待本地服务恢复（RSI 热升级或重启中），恢复后将自动无感重连..."
      : "正在连接 Agent Company 本地控制面...");
  bar.innerHTML = `
    <span class="reconnect-spinner"></span>
    <span>${esc(text)}</span>
  `;
  bar.classList.add("visible");
}

function loadLayoutPrefs() {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveLayoutPrefs(patch) {
  try {
    const next = { ...loadLayoutPrefs(), ...patch };
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(next));
  } catch {}
}

export const MIN_MAIN_WIDTH = 420;
export const MIN_FILE_PANEL_WIDTH = 320;
export const STICK_BOTTOM_THRESHOLD_PX = 24;
const RESIZERS_WIDTH = 8;

export function isChatPinnedToBottom(chatList) {
  return Boolean(chatList && chatList.scrollHeight - chatList.scrollTop - chatList.clientHeight <= STICK_BOTTOM_THRESHOLD_PX);
}

function findViewportAnchor(chatList) {
  if (!chatList || typeof chatList.querySelectorAll !== "function" || typeof chatList.getBoundingClientRect !== "function") {
    return null;
  }
  const listTop = chatList.getBoundingClientRect().top;
  // Prefer fine-grained block/link anchors inside long messages so reflow stays anchored to what the user is reading.
  const candidates = chatList.querySelectorAll(".msg-body a, .msg-body p, .msg-body li, .msg-body pre, .msg-body table, .msg-body .md-mermaid, .msg");
  for (const node of candidates) {
    const r = node.getBoundingClientRect();
    if (r.top >= listTop - 1 && r.bottom > listTop + 1) {
      return { node, top: r.top };
    }
  }
  for (const node of chatList.querySelectorAll(".msg")) {
    const r = node.getBoundingClientRect();
    if (r.bottom > listTop + 1) {
      return { node, top: r.top };
    }
  }
  return null;
}

export function withChatScrollAnchor(chatList, mutate, { mutatedEl = null } = {}) {
  const el = chatList && typeof chatList.scrollHeight === "number" ? chatList : null;
  const prevScrollTop = el ? el.scrollTop : 0;
  const stickBottom = isChatPinnedToBottom(el);
  const canMeasure = Boolean(el && typeof el.getBoundingClientRect === "function");
  let mutatedAbove = false;
  let beforeMutatedHeight = 0;
  if (!stickBottom && canMeasure && mutatedEl && typeof mutatedEl.getBoundingClientRect === "function") {
    const listTop = el.getBoundingClientRect().top;
    const mr = mutatedEl.getBoundingClientRect();
    // Compensate when an element starting above or straddling the viewport top changes height (including inside a long message)
    if (mr.top <= listTop + 1) {
      mutatedAbove = true;
      beforeMutatedHeight = mr.height;
    }
  }
  const anchor = !stickBottom && !mutatedAbove ? findViewportAnchor(el) : null;
  mutate();
  if (!el) return;
  if (stickBottom) {
    el.scrollTop = el.scrollHeight;
  } else if (mutatedAbove && mutatedEl.isConnected) {
    // Compute from pre-mutation prevScrollTop so browser scrollTop clamping during shrink never double-subtracts delta.
    const delta = mutatedEl.getBoundingClientRect().height - beforeMutatedHeight;
    if (Math.abs(delta) > 0.5) el.scrollTop = Math.max(0, prevScrollTop + delta);
  } else if (anchor && anchor.node.isConnected) {
    const nextTop = anchor.node.getBoundingClientRect().top;
    const delta = nextTop - anchor.top;
    if (Math.abs(delta) > 0.5) el.scrollTop = Math.max(0, prevScrollTop + delta);
  }
}

export function clampFilePanelWidth(width, viewportWidth = 1440, sidebarWidth = 0) {
  const vp = Number(viewportWidth) || 1440;
  const sb = Math.max(0, Number(sidebarWidth) || 0);
  const availForPanel = vp - sb - MIN_MAIN_WIDTH - RESIZERS_WIDTH;
  const maxW = vp <= 1080
    ? Math.max(MIN_FILE_PANEL_WIDTH, Math.min(Math.floor(vp * 0.48), vp - 380))
    : Math.max(MIN_FILE_PANEL_WIDTH, Math.min(Math.floor(vp * 0.56), availForPanel));
  return Math.max(MIN_FILE_PANEL_WIDTH, Math.min(maxW, Math.round(Number(width) || 520)));
}

let activeResizeCleanup = null;

export function cancelActiveResize() {
  const cleanup = activeResizeCleanup;
  activeResizeCleanup = null;
  cleanup?.();
}

function getEffectiveSidebarWidth() {
  if (typeof document === "undefined" || typeof window === "undefined") return 0;
  if (window.innerWidth <= 1080 || document.body?.classList?.contains("sidebar-collapsed")) return 0;
  const sidebar = document.querySelector?.(".sidebar");
  return sidebar?.getBoundingClientRect?.().width || 0;
}

function syncFilePanelWidthPref(prefs = loadLayoutPrefs()) {
  if (!prefs.filePanelWidth) return;
  const vpW = typeof window !== "undefined" ? window.innerWidth : 1440;
  document.documentElement.style.setProperty(
    "--file-panel-w",
    `${clampFilePanelWidth(prefs.filePanelWidth, vpW, getEffectiveSidebarWidth())}px`
  );
}

export function applyLayoutPrefs() {
  const prefs = loadLayoutPrefs();
  if (prefs.sidebarWidth) document.documentElement.style.setProperty("--sidebar-w", `${prefs.sidebarWidth}px`);
  document.body.classList.toggle("sidebar-collapsed", Boolean(prefs.sidebarCollapsed));
  syncFilePanelWidthPref(prefs);
}

export function toggleSidebar() {
  // Between 769px and 1080px, opening the file panel temporarily hides the left sidebar via CSS;
  // don't overwrite the user's persisted sidebarCollapsed preference while it is transiently hidden.
  if (
    typeof window !== "undefined" &&
    window.innerWidth >= 769 &&
    window.innerWidth <= 1080 &&
    document.body?.classList?.contains("file-panel-open")
  ) {
    document.getElementById("btnMdReaderClose")?.click?.();
    return;
  }
  const next = !document.body.classList.contains("sidebar-collapsed");
  document.body.classList.toggle("sidebar-collapsed", next);
  saveLayoutPrefs({ sidebarCollapsed: next });
}

export function initDesktopLayout() {
  if (isDesktopApp()) {
    document.body.classList.add("is-desktop");
  }
  applyLayoutPrefs();

  const startResize = (el, onMove) => {
    cancelActiveResize();
    el.classList.add("dragging");
    document.body.classList.add("resizing");
    const stop = () => {
      el.classList.remove("dragging");
      document.body.classList.remove("resizing");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", stop);
      window.removeEventListener("blur", stop);
      if (activeResizeCleanup === stop) activeResizeCleanup = null;
    };
    activeResizeCleanup = stop;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", stop);
    window.addEventListener("blur", stop);
  };

  const handle = document.getElementById("resizerLeft");
  if (handle) {
    handle.onmousedown = e => {
      e.preventDefault();
      startResize(handle, event => {
        const width = Math.max(210, Math.min(440, event.clientX));
        withChatScrollAnchor(document.getElementById("chatList"), () => {
          document.documentElement.style.setProperty("--sidebar-w", `${width}px`);
        });
        saveLayoutPrefs({ sidebarWidth: width });
      });
    };
  }

  const fileHandle = document.getElementById("filePanelResizer");
  if (fileHandle) {
    fileHandle.onmousedown = e => {
      e.preventDefault();
      startResize(fileHandle, event => {
        const vpW = window.innerWidth || 1440;
        const width = clampFilePanelWidth(vpW - event.clientX, vpW, getEffectiveSidebarWidth());
        withChatScrollAnchor(document.getElementById("chatList"), () => {
          document.documentElement.style.setProperty("--file-panel-w", `${width}px`);
        });
        saveLayoutPrefs({ filePanelWidth: width });
      });
    };
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("resize", () => syncFilePanelWidthPref());
  }
}

export function initKeyboardShortcuts({
  onSelectCeo,
  onSwitchTab,
  onRefresh,
  onHardReload,
  onCloseModal,
  onCloseFilePanel,
}) {
  window.addEventListener("keydown", (e) => {
    if (e.defaultPrevented) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (e.key === "Escape") {
      if (activeResizeCleanup) {
        e.preventDefault();
        cancelActiveResize();
        return;
      }
      const lightbox = document.getElementById("imgLightbox");
      if (lightbox && lightbox.classList.contains("open")) {
        e.preventDefault();
        lightbox.classList.remove("open");
        return;
      }
      const modal = document.getElementById("modalBackdrop");
      if (modal && modal.classList.contains("open")) {
        e.preventDefault();
        onCloseModal();
        return;
      }
      const panel = document.getElementById("filePanel");
      const tag = document.activeElement?.tagName;
      if (panel && !panel.hidden && onCloseFilePanel && tag !== "INPUT" && tag !== "TEXTAREA") {
        e.preventDefault();
        onCloseFilePanel();
        return;
      }
    }

    if (mod && !e.shiftKey && key === "b") {
      e.preventDefault();
      if (!e.repeat) toggleSidebar();
      return;
    }
    if (mod && e.shiftKey && key === "c") {
      e.preventDefault();
      onSelectCeo();
      return;
    }
    if (e.key === "F5" || (mod && !e.shiftKey && key === "r" && isDesktopApp()) || (mod && e.shiftKey && key === "r")) {
      e.preventDefault();
      if (onHardReload) onHardReload();
      else if (onRefresh) onRefresh(true);
      else window.location?.reload?.();
      return;
    }
    if (mod && !e.shiftKey && !e.altKey && /^[1-3]$/.test(key)) {
      const tag = document.activeElement?.tagName;
      if (tag !== "INPUT" && tag !== "TEXTAREA") {
        e.preventDefault();
        onSwitchTab(["chat", "meetings", "config"][Number(key) - 1]);
      }
    }
  });
}
