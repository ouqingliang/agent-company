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

export function clampFilePanelWidth(width, viewportWidth = 1440) {
  const maxW = Math.max(480, Math.floor((Number(viewportWidth) || 1440) * 0.62));
  return Math.max(320, Math.min(maxW, Math.round(Number(width) || 520)));
}

export function applyLayoutPrefs() {
  const prefs = loadLayoutPrefs();
  const root = document.documentElement;
  if (prefs.sidebarWidth) root.style.setProperty("--sidebar-w", `${prefs.sidebarWidth}px`);
  if (prefs.filePanelWidth) {
    const vpW = typeof window !== "undefined" ? window.innerWidth : 1440;
    root.style.setProperty("--file-panel-w", `${clampFilePanelWidth(prefs.filePanelWidth, vpW)}px`);
  }
  document.body.classList.toggle("sidebar-collapsed", Boolean(prefs.sidebarCollapsed));
}

export function toggleSidebar() {
  const next = !document.body.classList.contains("sidebar-collapsed");
  document.body.classList.toggle("sidebar-collapsed", next);
  saveLayoutPrefs({ sidebarCollapsed: next });
}

export function initDesktopLayout() {
  if (isDesktopApp()) {
    document.body.classList.add("is-desktop");
  }
  applyLayoutPrefs();

  const handle = document.getElementById("resizerLeft");
  if (handle) {
    handle.onmousedown = e => {
      e.preventDefault();
      handle.classList.add("dragging");
      document.body.classList.add("resizing");
      const onMove = event => {
        const width = Math.max(210, Math.min(440, event.clientX));
        document.documentElement.style.setProperty("--sidebar-w", `${width}px`);
        saveLayoutPrefs({ sidebarWidth: width });
      };
      const onUp = () => {
        handle.classList.remove("dragging");
        document.body.classList.remove("resizing");
        window.removeEventListener("mousemove", onMove);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp, { once: true });
    };
  }

  const fileHandle = document.getElementById("filePanelResizer");
  if (fileHandle) {
    fileHandle.onmousedown = e => {
      e.preventDefault();
      fileHandle.classList.add("dragging");
      document.body.classList.add("resizing");
      const onMove = event => {
        const vpW = window.innerWidth || 1440;
        const width = clampFilePanelWidth(vpW - event.clientX, vpW);
        document.documentElement.style.setProperty("--file-panel-w", `${width}px`);
        saveLayoutPrefs({ filePanelWidth: width });
      };
      const onUp = () => {
        fileHandle.classList.remove("dragging");
        document.body.classList.remove("resizing");
        window.removeEventListener("mousemove", onMove);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp, { once: true });
    };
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
      toggleSidebar();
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
