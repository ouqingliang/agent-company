import { store } from "../store.js";
import { esc, stripMarkdownPreview } from "../markdown.js";

function buildOrgOrder(employees) {
  const byParent = new Map();
  for (const e of employees) {
    const p = e.reportsTo || "owner";
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p).push(e);
  }
  const out = [];
  const visited = new Set();
  function walk(parentId, depth) {
    for (const emp of byParent.get(parentId) || []) {
      if (visited.has(emp.id)) continue;
      visited.add(emp.id);
      out.push({ emp, depth });
      walk(emp.id, depth + 1);
    }
  }
  walk("owner", 0);
  for (const e of employees) {
    if (!visited.has(e.id)) out.push({ emp: e, depth: Math.max(0, (e.tier || 1) - 1) });
  }
  return out;
}

export function renderSidebar({ onSelectRole }) {
  const roster = document.getElementById("roster");
  const ordered = buildOrgOrder(store.employees);

  roster.innerHTML = ordered
    .map(({ emp, depth }) => {
      const st = emp.state || { status: "idle", currentActivity: "待命中" };
      const isWorking = st.status === "working" || st.status === "waiting_subordinates";
      const isTripped = st.status === "tripped" || st.status === "error";
      const active = emp.id === store.selectedRoleId ? "active" : "";
      const indent = Math.min(depth * 14, 42);
      const actText = stripMarkdownPreview(isWorking || isTripped ? st.currentActivity : emp.title || "待命中", 56);

      return `
        <button type="button" class="emp-card ${active}" style="margin-left:${indent}px" data-role="${esc(emp.id)}"${active ? ' aria-current="true"' : ""}>
          <span class="emp-top">
            <span class="emp-name-wrap">
              <span class="dot ${esc(st.status)}"></span>
              <span>${esc(emp.avatar || "🤖")}</span>
              <span class="emp-name">${esc(emp.name)}</span>
            </span>
            <span>
              ${store.stats.activeMeetingRoles?.includes(emp.id) ? '<span class="badge">在会</span>' : ""}
              ${st.queuedCount > 0 ? `<span class="badge unread" title="${esc(st.queuedHead || "")}">排队 ${st.queuedCount}</span>` : ""}
              ${st.status === "tripped" ? '<span class="badge">熔断</span>' : ""}
            </span>
          </span>
          <span class="emp-activity ${isWorking ? "working" : isTripped ? "tripped" : ""}" title="${esc(actText)}">
            ${isWorking ? "⚡ " : ""}${esc(actText)}
          </span>
        </button>
      `;
    })
    .join("") || '<p class="roster-empty">暂无岗位</p>';

  roster.querySelectorAll(".emp-card").forEach((el) => {
    el.onclick = () => onSelectRole(el.dataset.role);
  });
}
