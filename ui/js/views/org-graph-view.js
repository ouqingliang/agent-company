import { api } from "../api.js";
import { esc, stripMarkdownPreview } from "../markdown.js";
import { store } from "../store.js";

const INNER = 255, OUTER = 425, LABEL_HEIGHT = 42;
const TOP = -Math.PI / 2, AISLE = 24 * Math.PI / 180;
const OWNER = { id: "owner", name: "所有者", title: "组织所有者", avatar: "♛", tier: 0 };
const pct = value => value == null ? "—" : `${(value * 100).toFixed(1)}%`;
const num = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 2 });
const tok = value => value == null ? "—" : num.format(value);
const count = value => value == null ? "—" : value.toLocaleString("en");
const color = value => value == null ? "" : value >= .9 ? "high" : value >= .7 ? "medium" : "low";
const date = value => value ? new Date(value).toLocaleDateString("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit" }) : "暂无";
const statuses = {
  idle: "待命", working: "运行中", waiting_subordinates: "等待下属", tripped: "熔断", paused: "暂停",
};
const status = employee => employee.state?.status || (employee.enabled === false ? "paused" : "idle");
const avatar = employee => employee.id === OWNER.id ? OWNER.avatar : employee.tier === 1 ? "CEO" : employee.id.split("-").map(part => part[0]).slice(-2).join("").toUpperCase();

const roleLabel = person => person.name || person.id;
const roleMetrics = (person, metrics) => person.id === OWNER.id ? metrics?.summary : metrics?.byRole[person.id];

export function layoutOrganization(employees, metrics) {
  const people = new Map([[OWNER.id, OWNER], ...employees.filter(e => !e.temporary && e.id !== OWNER.id).map(e => [e.id, e])]);
  const nodes = new Map([...people].map(([id, person]) => {
    const tokens = roleMetrics(person, metrics)?.totalTokens || 0;
    const size = Math.min(1, Math.log1p(tokens) / Math.log1p(2e9));
    const r = person.tier === 0 ? 29 : person.tier === 1 ? 34 : person.tier === 2 ? 23 + 6 * size : 18 + 5 * size;
    const nameWidth = [...roleLabel(person)].reduce((width, char) => width + (char.codePointAt(0) < 128 ? 8 : 14), 0);
    const halfWidth = Math.max(r + 7, nameWidth / 2 + 5, 43);
    return [id, { person, r, halfWidth, halfHeight: r + LABEL_HEIGHT / 2, children: [], x: 0, y: 0, vx: 0, vy: 0 }];
  }));
  const root = nodes.get(OWNER.id);
  for (const [id, node] of nodes) {
    if (node === root) continue;
    let parent = node.person.reportsTo;
    const visited = new Set([id]);
    for (let cursor = parent; cursor && people.has(cursor); cursor = people.get(cursor).reportsTo) {
      if (visited.has(cursor)) { parent = OWNER.id; break; }
      visited.add(cursor);
    }
    node.parent = nodes.get(parent) ?? root;
    node.parent.children.push(node);
  }
  const hub = root.children.length === 1 && root.children[0].person.tier === 1 ? root.children[0] : root;
  if (hub !== root) root.y = -114;
  function place(children, start, end, depth) {
    const weights = children.map(node => 1 + .65 * node.children.length);
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const arc = end - start;
    for (const [i, node] of children.entries()) {
      const span = arc * weights[i] / total;
      const angle = start + span / 2;
      let radius = depth === 1 ? INNER : OUTER + (depth - 2) * 155;
      if (depth > 1 && children.length >= 3) radius += i % 2 ? 28 : -22;
      node.x = radius * Math.cos(angle);
      node.y = radius * Math.sin(angle);
      place(node.children, start, start + span, depth + 1);
      start += span;
    }
  }
  const gap = hub === root ? 0 : AISLE;
  place(hub.children, TOP + gap, TOP + 2 * Math.PI - gap, 1);
  let width = 0, height = 0;
  for (const node of nodes.values()) {
    node.homeX = node.x;
    node.homeY = node.y;
    if (node.parent) node.length = Math.hypot(node.x - node.parent.x, node.y - node.parent.y);
    width = Math.max(width, 2 * (Math.abs(node.x) + node.halfWidth));
    height = Math.max(height, 2 * (Math.abs(node.y + LABEL_HEIGHT / 2) + node.halfHeight));
  }
  return { nodes, width, height, grabbed: null };
}

export function stepOrgPhysics(sim) {
  const nodes = [...sim.nodes.values()];
  for (const node of nodes) {
    const home = sim.grabbed ? .035 : .065;
    node.fx = (node.homeX - node.x) * home;
    node.fy = (node.homeY - node.y) * home;
  }
  function push(a, b, fx, fy) {
    a.fx += fx;
    a.fy += fy;
    b.fx -= fx;
    b.fy -= fy;
  }
  for (const node of nodes) {
    const p = node.parent;
    if (!p) continue;
    const dx = node.x - p.x, dy = node.y - p.y, distance = Math.hypot(dx, dy) || 1;
    const pull = .10 * (distance - node.length) / distance;
    push(p, node, dx * pull, dy * pull);
  }
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j], dx = a.x - b.x, dy = a.y - b.y;
      const overlapX = a.halfWidth + b.halfWidth - Math.abs(dx);
      const overlapY = a.halfHeight + b.halfHeight - Math.abs(dy);
      if (overlapX <= 0 || overlapY <= 0) continue;
      if (overlapX < overlapY) push(a, b, (dx < 0 ? -1 : 1) * overlapX * .28, 0);
      else push(a, b, 0, (dy < 0 ? -1 : 1) * overlapY * .28);
    }
  }
  let energy = 0;
  for (const node of nodes) {
    if (node.person.id === sim.grabbed) { node.vx = node.vy = 0; continue; }
    node.vx = (node.vx + node.fx) * .83;
    node.vy = (node.vy + node.fy) * .83;
    node.x += node.vx;
    node.y += node.vy;
    energy += node.vx ** 2 + node.vy ** 2;
  }
  return energy;
}

function orb(node, metrics) {
  const e = node.person, id = esc(e.id), m = roleMetrics(e, metrics), name = esc(roleLabel(e));
  const queued = Number(e.state?.queuedCount);
  return `<button class="org-orb tier-${Number(e.tier) || 0}" data-node="${id}" aria-label="${name}" style="--orb-size:${2 * node.r}px">
    <span class="org-orb-icon" aria-hidden="true">${esc(avatar(e))}</span>
    <i class="org-dot" data-state="${esc(status(e))}" title="${statuses[status(e)] ?? ""}"></i>
    <em class="org-queue" ${queued ? "" : "hidden"}>${queued || ""}</em>
    <span class="org-orb-label" aria-hidden="true"><strong>${name}</strong><small>${tok(m?.totalTokens)} · <b class="${color(m?.cacheHitRate)}">${pct(m?.cacheHitRate)}</b></small></span></button>`;
}

function edge(node) {
  const p = node.parent;
  const dx = node.x - p.x, dy = node.y - p.y, length = Math.hypot(dx, dy) || 1;
  const bend = Math.min(24, length * .09) / length;
  const cx = (p.x + node.x) / 2 - dy * bend, cy = (p.y + node.y) / 2 + dx * bend;
  const from = (p.r + 5) / (Math.hypot(cx - p.x, cy - p.y) || 1);
  const to = (node.r + 8) / (Math.hypot(cx - node.x, cy - node.y) || 1);
  return `M${p.x + (cx - p.x) * from},${p.y + (cy - p.y) * from} Q${cx},${cy} ${node.x + (cx - node.x) * to},${node.y + (cy - node.y) * to}`;
}

function breakdown(m, coverage) {
  if (!m) return '<p class="org-note">统计加载中…</p>';
  const pieces = [["缓存读取", m.cacheReadTokens, "cache"], ["未缓存输入", m.uncachedInputTokens, "fresh"], ["输出", m.outputTokens, "out"]];
  return `<section class="org-detail-metrics"><header><span>累计 Token</span><strong>${count(m.totalTokens)}</strong></header>
    <div class="org-stack" aria-hidden="true">${pieces.map(([, v, cls]) => `<i class="${cls}" style="flex-grow:${v}"></i>`).join("")}</div>
    <div class="org-legend">${pieces.map(([label, v, cls]) => `<span><i class="${cls}"></i>${label} <b>${count(v)}</b></span>`).join("")}</div>
    <div class="org-detail-grid"><div><small>Cache 命中率</small><strong class="${color(m.cacheHitRate)}">${pct(m.cacheHitRate)}</strong>
      <progress max="1" value="${m.cacheHitRate ?? 0}"></progress><small>缓存读取 ÷ 总输入</small></div>
      <div><small>Compact 次数</small><strong>${count(m.compactCount)}</strong>
      ${m.breakdown ? `<small>Codex ${count(m.breakdown.codex.compactCount)} · AGY ${count(m.breakdown.antigravity.compactCount)}</small>` : ""}</div></div>
    ${m.breakdown?.codex.sessions && m.breakdown.antigravity.sessions ? '<div class="org-engines">' +
      [["Codex", m.breakdown.codex], ["AGY", m.breakdown.antigravity]].map(([label, v]) =>
        `<div><b>${label}</b><span>${v.sessions} 会话</span><span>${tok(v.totalTokens)} Token</span><span>${pct(v.cacheHitRate)}</span><span>${v.compactCount} 次</span></div>`).join("") + "</div>" : ""}
    <p class="org-note">${m.firstTs ? `岗位自 ${date(m.firstTs)} · ` : ""}覆盖 ${m.sessions} 个会话
      ${m.hasPreCutoverRuns && coverage.exactSinceLocal ? `<br>统计从 ${esc(coverage.exactSinceLocal)} 起。` : ""}</p></section>`;
}

let activeGraph;
export function openOrgGraph({ navigate, opener = document.activeElement }) {
  if (activeGraph) return;
  const dialog = document.createElement("dialog");
  dialog.className = "org-graph";
  dialog.setAttribute("aria-labelledby", "org-graph-title");
  dialog.innerHTML = `<header class="org-bar">
    <div class="org-heading"><h2 id="org-graph-title">组织架构</h2><span data-org="coverage"></span></div>
    <div class="org-summary" data-org="summary" aria-live="polite"></div>
    <div class="org-controls">
      <button data-action="minus" aria-label="缩小">−</button><button data-action="actual" aria-label="恢复 100%">100%</button>
      <button data-action="plus" aria-label="放大">+</button><button data-action="fit">适应全屏</button>
      <button data-action="reset">✦ 重排</button><button data-action="refresh">↻ 刷新</button><button class="org-return" data-action="close" autofocus>← 返回</button>
    </div>
    </header><div class="org-viewport"><div class="org-scene"></div></div>
    <aside class="org-drawer" aria-label="组织架构岗位详情" hidden></aside>
    <div class="org-hint">拖动星体联动 · 拖动画布平移 · 滚轮缩放</div>`;
  document.body.append(dialog);
  const header = dialog.querySelector(".org-bar"), viewport = dialog.querySelector(".org-viewport");
  const scene = dialog.querySelector(".org-scene"), drawer = dialog.querySelector(".org-drawer");
  const coverage = dialog.querySelector('[data-org="coverage"]'), summary = dialog.querySelector('[data-org="summary"]');
  const actual = dialog.querySelector('[data-action="actual"]'), refresh = dialog.querySelector('[data-action="refresh"]');
  let tree, metrics, busy, error, selected, hovered, drag, frame, fitArea, x = 0, y = 0, scale = 1;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const details = new Map();

  function transform() {
    scene.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
    actual.textContent = `${Math.round(scale * 100)}%`;
  }
  function fit() {
    const top = header.getBoundingClientRect().bottom + 17;
    drawer.style.top = `${top}px`;
    const w = !drawer.hidden && viewport.clientWidth > 768 ? drawer.offsetLeft : viewport.clientWidth;
    const h = Math.max(100, viewport.clientHeight - top - 48);
    const padding = viewport.clientWidth <= 768 ? 80 : 40;
    fitArea = { width: Math.max(40, w - padding), height: h };
    x = w / 2;
    y = top + h / 2;
    fitScale();
  }
  function fitScale() {
    let width = tree.width, height = tree.height;
    for (const node of tree.nodes.values()) {
      width = Math.max(width, 2 * (Math.abs(node.x) + node.halfWidth));
      height = Math.max(height, 2 * (Math.abs(node.y + LABEL_HEIGHT / 2) + node.halfHeight));
    }
    scale = Math.min(1, fitArea.width / width, fitArea.height / height);
    transform();
  }
  function zoom(next, ox = viewport.clientWidth / 2, oy = viewport.clientHeight / 2) {
    fitArea = null;
    next = Math.min(2, Math.max(Math.min(.35, scale), next));
    x = ox - (ox - x) * next / scale; y = oy - (oy - y) * next / scale;
    scale = next; transform();
  }
  function chain(node) {
    const lit = new Set();
    if (node) {
      for (let n = node; n; n = n.parent) lit.add(n.person.id);
      function down(n) { for (const c of n.children) { lit.add(c.person.id); down(c); } }
      down(node);
    }
    return lit;
  }
  function highlight() {
    const node = tree.nodes.get(hovered || selected), lit = chain(node);
    scene.classList.toggle("org-focused", Boolean(node));
    for (const el of scene.querySelectorAll("[data-node],[data-edge]")) {
      el.classList.toggle("related", lit.has(el.dataset.node || el.dataset.edge));
      if (el.dataset.node) el.classList.toggle("selected", el.dataset.node === selected);
    }
  }
  function paintSummary() {
    const s = metrics?.summary, o = metrics?.other;
    coverage.textContent = s ? `${s.activeRoleCount} 个在编岗位${metrics.coverage.exactSinceLocal ? ` · 统计自 ${metrics.coverage.exactSinceLocal}` : ""}` : "汇报关系 · 历史用量";
    if (!s) { summary.textContent = error || "正在读取历史指标…"; return; }
    summary.innerHTML = `<div class="org-totals"><span><small>累计 Token</small><b>${tok(s.totalTokens)}</b></span>
      <span><small>Cache 命中率</small><b class="${color(s.cacheHitRate)}">${pct(s.cacheHitRate)}</b></span>
      <span><small>Compact 次数</small><b>${count(s.compactCount)}</b></span></div>
      <details class="org-other"><summary>其他（已撤销/临时 ${o.roleCount} 岗）<b>${tok(o.totalTokens)} · ${pct(o.cacheHitRate)} · ${o.compactCount} 次</b></summary>
        <div><p>不计入在编汇总，不画入组织图。</p>${o.topRoles.map(r => `<p><span>${esc(r.id)}</span><b>${tok(r.totalTokens)} Token</b></p>`).join("")}</div>
      </details>${error ? `<small class="org-error">${esc(error)}</small>` : ""}`;
  }
  const link = node => `<button data-focus="${esc(node.person.id)}">${esc(node.person.name || node.person.id)}</button>`;
  function paintDrawer() {
    const node = tree.nodes.get(selected);
    drawer.hidden = !node;
    if (!node) return;
    const e = node.person, owner = e.id === OWNER.id;
    const detail = details.get(e.id), profile = detail?.role ?? e;
    const st = e.state ?? detail?.state, sid = detail?.activeSession?.active_session_id ?? e.activeSession?.active_session_id;
    const auth = profile.effectiveAuthority || {};
    const roleSummary = stripMarkdownPreview(profile.agentsMd, 320);
    drawer.innerHTML = `<header class="org-detail-head"><span class="org-avatar">${esc(avatar(e))}</span>
      <div><h3>${esc(e.name || e.id)}</h3><small>${esc(e.title || e.id)} · ${esc(e.id)} ${e.tier ? `· T${Number(e.tier)}` : ""}</small></div>
      <button data-action="dismiss" aria-label="收起岗位详情">✕</button></header>
      ${owner ? "" : `<p class="org-activity"><i class="org-dot" data-state="${esc(status(e))}"></i><b>${statuses[status(e)] || "未知"}</b>
        ${esc(st?.currentActivity || "")}<br><small>活动 ${Number(st?.activeCount) || 0} · 排队 ${Number(st?.queuedCount) || 0}${sid ? ` · 会话 ${esc(sid.slice(0, 8))}` : ""}</small></p>`}
      <div class="org-links">${node.parent ? `<span>汇报上级 ${link(node.parent)}</span>` : ""}
        <span>直属下属 ${node.children.map(link).join("") || "无"}</span></div>
      ${breakdown(owner ? metrics?.summary : metrics?.byRole[e.id], metrics?.coverage)}
      ${owner ? "" : `<section class="org-profile"><h4>模型配置与职责</h4><p>${esc(profile.runtime || "—")} · ${esc(profile.model || "—")}</p>
        <small>思考 ${esc(profile.thinking || "默认")} · 权限 ${esc(profile.guardrails?.permissionMode || "默认")}</small>
        <div class="org-authority"><span>Git 推送 ${auth.canGitPush ? "允许" : "无授权"}</span><span>远程基础设施 ${auth.canOperateRemoteInfra ? "允许" : "无授权"}</span></div>
        <p>${esc(roleSummary || (detail ? "暂无职责说明。" : "加载职责…"))}</p></section>`}
      <footer>${owner ? (tree.nodes.has("ceo") ? `<button data-focus="ceo">查看 CEO 岗位 →</button>` : "") :
        `<button class="org-primary" data-action="chat">与「${esc(e.name || e.id)}」直接对话 →</button>
        <div><button data-action="config">岗位配置</button><button data-action="new">开新会话</button></div>`}</footer>`;
  }
  function paintPositions() {
    if (fitArea) fitScale();
    for (const node of tree.nodes.values()) {
      node.orb.style.transform = `translate3d(${node.x - node.r}px, ${node.y - node.r}px, 0)`;
      node.line?.setAttribute("d", edge(node));
    }
  }
  function animate() {
    frame = null;
    const energy = stepOrgPhysics(tree);
    paintPositions();
    if (tree.grabbed || energy >= .04) wake();
  }
  function wake() {
    if (frame == null) frame = requestAnimationFrame(animate);
  }
  function reset() {
    const start = reducedMotion.matches ? 1 : .22;
    for (const node of tree.nodes.values()) {
      node.x = node.homeX * start;
      node.y = node.homeY * start;
      node.vx = node.vy = 0;
    }
    paintPositions();
    if (!reducedMotion.matches) wake();
  }
  function render() {
    const previous = tree;
    tree = layoutOrganization(store.employees, metrics);
    if (!tree.nodes.has(selected)) selected = null;
    if (drag?.node && !tree.nodes.has(drag.node)) drag = null;
    if (previous?.grabbed && tree.nodes.has(previous.grabbed)) tree.grabbed = previous.grabbed;
    scene.innerHTML = `<svg width="1" height="1" aria-hidden="true">
      <defs><marker id="org-arrow" markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto" markerUnits="userSpaceOnUse">
        <path d="M0 0 L6 3 L0 6 Z" fill="context-stroke"/></marker></defs>
      <circle r="${INNER}"/><circle r="${OUTER}"/>
      ${[...tree.nodes.values()].filter(n => n.parent).map(n =>
        `<path data-edge="${esc(n.person.id)}" class="${n.parent.person.id === OWNER.id ? "org-core-edge" : ""}" marker-end="url(#org-arrow)"/>`).join("")}</svg>
      ${[...tree.nodes.values()].map(n => orb(n, metrics)).join("")}`;
    for (const el of scene.querySelectorAll("[data-node],[data-edge]")) {
      const node = tree.nodes.get(el.dataset.node || el.dataset.edge);
      if (el.dataset.node) {
        node.orb = el;
        const old = previous?.nodes.get(el.dataset.node);
        if (old) { node.x = old.x; node.y = old.y; node.vx = old.vx; node.vy = old.vy; }
      } else node.line = el;
    }
    paintSummary(); paintDrawer(); highlight();
    if (!previous) reset();
    else {
      paintPositions();
      if (!reducedMotion.matches || tree.grabbed) wake();
    }
  }
  function choose(id) {
    const first = !selected;
    selected = id;
    paintDrawer(); highlight();
    if (first) fit();
    if (id === OWNER.id || details.has(id)) return;
    api(`/api/roles/${encodeURIComponent(id)}`).then(data => {
      details.set(id, data);
      if (selected === id && dialog.open) paintDrawer();
    }).catch(() => {
      details.set(id, {});
      if (selected === id && dialog.open) paintDrawer();
    });
  }
  function updateEmployee(e) {
    const el = scene.querySelector(`[data-node="${CSS.escape(e.id)}"]`);
    if (!el) return;
    tree.nodes.get(e.id).person = e;
    const dot = el.querySelector(".org-dot"), q = el.querySelector(".org-queue");
    dot.dataset.state = status(e); dot.title = statuses[status(e)] ?? "";
    q.hidden = !e.state?.queuedCount; q.textContent = e.state?.queuedCount || "";
    if (selected === e.id) paintDrawer();
  }
  async function load(force = false) {
    if (busy) return;
    busy = true; refresh.disabled = true; refresh.textContent = "刷新中…";
    try { metrics = await api(`/api/org/metrics${force ? "?refresh=1" : ""}`); error = null; }
    catch { error = "指标读取失败 · 可点击刷新重试"; }
    finally { busy = false; refresh.textContent = "↻ 刷新"; refresh.disabled = false; }
    if (dialog.open) render();
  }
  function close(restore = true) {
    activeGraph = null;
    resize.disconnect();
    if (frame != null) cancelAnimationFrame(frame);
    dialog.close(); dialog.remove();
    if (restore) (opener?.isConnected ? opener : document.getElementById("btnOrgGraph"))?.focus();
  }
  const resize = new ResizeObserver(() => fit());
  dialog.addEventListener("cancel", e => { e.preventDefault(); close(); });
  dialog.addEventListener("click", e => {
    const node = e.target.closest("[data-node]")?.dataset.node;
    const focus = e.target.closest("[data-focus]")?.dataset.focus;
    const action = e.target.closest("[data-action]")?.dataset.action;
    if (focus || (node && e.detail === 0)) choose(focus || node);
    else if (action === "close") close();
    else if (action === "refresh") load(true);
    else if (action === "fit") fit();
    else if (action === "reset") { reset(); fit(); }
    else if (action === "plus") zoom(scale * 1.18);
    else if (action === "minus") zoom(scale / 1.18);
    else if (action === "actual") zoom(1);
    else if (["chat", "config", "new"].includes(action)) { const id = selected; close(false); navigate(id, action); }
    else if (action === "dismiss") {
      const prior = selected;
      selected = null;
      paintDrawer(); highlight(); fit();
      tree.nodes.get(prior)?.orb.focus();
    }
  });
  scene.addEventListener("pointerover", e => {
    const next = e.target.closest("[data-node]")?.dataset.node;
    if (!drag && next !== hovered) { hovered = next; highlight(); }
  });
  scene.addEventListener("pointerout", e => {
    if (!drag && !e.relatedTarget?.closest?.("[data-node]")) { hovered = null; highlight(); }
  });
  viewport.addEventListener("wheel", e => {
    e.preventDefault();
    if (!drag) zoom(scale * Math.exp(-e.deltaY * .0015), e.clientX, e.clientY);
  }, { passive: false });
  viewport.addEventListener("pointerdown", e => {
    if (e.button !== 0 || drag) return;
    const id = e.target.closest("[data-node]")?.dataset.node;
    const node = tree.nodes.get(id);
    drag = { pointer: e.pointerId, node: id, startX: e.clientX, startY: e.clientY,
      x: node?.x ?? x, y: node?.y ?? y, moved: false };
    viewport.setPointerCapture(e.pointerId);
  });
  viewport.addEventListener("pointermove", e => {
    if (drag?.pointer !== e.pointerId) return;
    const dx = e.clientX - drag.startX, dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) <= 5) return;
    drag.moved = true;
    fitArea = null;
    const node = tree.nodes.get(drag.node);
    if (node) {
      tree.grabbed = drag.node;
      node.x = drag.x + dx / scale;
      node.y = drag.y + dy / scale;
      wake();
    } else {
      x = drag.x + dx;
      y = drag.y + dy;
      transform();
    }
  });
  function finishDrag(e) {
    if (drag?.pointer !== e.pointerId) return;
    const { node, moved } = drag;
    drag = null;
    if (tree.grabbed) { tree.grabbed = null; wake(); }
    if (moved || e.type !== "pointerup") return;
    if (node) choose(node);
    else if (selected) {
      selected = null;
      paintDrawer(); highlight(); fit();
    }
  }
  viewport.addEventListener("pointerup", finishDrag);
  viewport.addEventListener("lostpointercapture", finishDrag);
  activeGraph = { render, updateEmployee };
  dialog.showModal();
  render(); fit(); resize.observe(viewport); resize.observe(header);
  load();
}

export function updateOrgGraph(employee) {
  if (employee) activeGraph?.updateEmployee(employee);
  else activeGraph?.render();
}
