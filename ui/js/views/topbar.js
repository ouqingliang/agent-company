import { store } from "../store.js";
import { esc } from "../markdown.js";

export function updateMobileRole(emp) {
  const button = document.getElementById("btnMobileRole");
  if (!button) return;
  const name = emp?.name || emp?.id || "员工";
  button.title = name;
  button.setAttribute("aria-label", `${name} · ${store.activeTab === "config" ? "返回对话" : "岗位设置"}`);
  button.innerHTML = `<span class="dot ${esc(emp?.state?.status || "idle")}"></span>
    <span aria-hidden="true">${esc(emp?.avatar || "🤖")}</span><span class="role-name">${esc(name)}</span>`;
}

export function renderTopbar({ onSidebar, onRoster, onSettings, onOrg, onUsage, onSystem, onPaused, onPending }) {
  const el = document.getElementById("topbar");
  if (!store.company) return;
  const focused = el.contains(document.activeElement) ? document.activeElement.id : "";
  const paused = store.company.autonomyEnabled === false;
  const pending = store.stats.pendingDecisions ?? 0;
  const conn = store.connectionState;
  const connLabel = { online: "在线", reconnecting: "重连中", connecting: "连接中" }[conn];
  const alerts = [paused && "自动已暂停", pending > 0 && `待确认 ${pending}`].filter(Boolean).join(" · ");

  el.innerHTML = `
    <div class="brand">
      <button id="btnToggleSidebar" class="icon-btn sm" aria-label="切换员工栏" title="折叠/展开员工栏 (Ctrl+B)">◧</button>
      <img src="/app-icon.png" class="brand-logo" alt="" />
      <span class="brand-name">${esc(store.company.name)}</span>
      <span class="connection conn-${esc(conn)}" title="${esc(store.connectionDetail || connLabel)}">
        <span class="conn-dot"></span>${esc(connLabel)}
      </span>
    </div>
    <button id="btnMobileRoster" aria-label="切换员工列表">☰</button>
    ${store.employees.length ? '<button id="btnMobileRole"></button>' : ""}
    <div class="topbar-right">
      ${paused ? '<button id="btnAutoPaused" class="sm danger">⏸ 自动已暂停</button>' : ""}
      ${pending > 0 ? `<button id="btnPendingDec" class="sm pending-pill">❓ 待确认 <strong>${pending}</strong></button>` : ""}
      <button id="btnOrgGraph" class="sm">✦ 组织架构</button>
      <button id="btnUsage" class="sm">◔ 使用量</button>
      <button id="btnSystemHub" class="sm${paused ? " alert-paused" : pending > 0 ? " alert-pending" : ""}"
        aria-label="${esc(alerts ? `系统 · ${alerts}` : "系统")}"><span aria-hidden="true">⚙️</span><span class="system-label">系统</span></button>
    </div>`;

  for (const [id, handler] of Object.entries({
    btnToggleSidebar: onSidebar,
    btnMobileRoster: onRoster,
    btnMobileRole: onSettings,
    btnOrgGraph: onOrg,
    btnUsage: onUsage,
    btnSystemHub: onSystem,
    btnAutoPaused: onPaused,
    btnPendingDec: onPending,
  })) {
    const button = document.getElementById(id);
    if (button) button.onclick = handler;
  }
  updateMobileRole(store.employees.find(emp => emp.id === store.selectedRoleId));
  if (focused) document.getElementById(focused)?.focus();
}
