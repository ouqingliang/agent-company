import { api } from "../api.js";
import { showToast } from "../desktop-ux.js";
import { esc } from "../markdown.js";
import { store } from "../store.js";
import { closeModal, openModal, renderDiagnostics, renderRunExtras } from "./modals.js";
import { renderPublicServices } from "./services-view.js";

const tabs = { services: "插件", engines: "额度与引擎", run: "定时与运行" };
const pct = value => Number.isFinite(value) ? `${value}%` : "—";
const time = value => value ? new Date(value).toLocaleString() : "—";
const quotaClock = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const quotaTime = value => Number.isFinite(Date.parse(value)) ? quotaClock.format(new Date(value)) : "—";

let receiveSchedule;

export function updateSystemSchedule(job) {
  receiveSchedule?.(job);
}

export function updateSystemAlerts() {
  const pending = document.getElementById("systemPending");
  const count = store.stats.pendingDecisions ?? 0;
  if (pending) {
    pending.hidden = count <= 0;
    pending.textContent = `❓ 待确认 ${count}`;
  }
  const auto = document.getElementById("btnAutonomy");
  if (auto) {
    const paused = store.company.autonomyEnabled === false;
    auto.textContent = paused ? "恢复自动巡检" : "暂停自动巡检";
    document.getElementById("systemAutonomyStatus").textContent = paused ? "已暂停" : "运行中";
  }
}

export function openSystemHub(initialTab, { opener, onPending, onReload, onLogout }) {
  let active;
  openModal(`<section class="system-hub" role="dialog" aria-modal="true" aria-labelledby="systemTitle">
    <header class="system-header"><h3 id="systemTitle">系统</h3><button class="sm" id="systemClose">关闭</button></header>
    <nav class="system-tabs" aria-label="系统分页">
      ${Object.entries(tabs).map(([id, label]) => `<button data-system-tab="${id}">${label}</button>`).join("")}
    </nav>
    <button class="pending-pill" id="systemPending" hidden></button>
    <div class="system-content"></div>
  </section>`, () => {
    active?.abort();
    (opener?.isConnected ? opener : document.getElementById("btnSystemHub"))?.focus();
  });

  const root = document.querySelector(".system-content");
  const buttons = [...document.querySelectorAll("[data-system-tab]")];
  const close = document.getElementById("systemClose");
  close.onclick = closeModal;
  document.getElementById("systemPending").onclick = () => {
    closeModal();
    onPending();
  };

  function show(tab) {
    active?.abort();
    active = new AbortController();
    const { signal } = active;
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.systemTab === tab));
    root.replaceChildren();
    if (tab === "services") renderPublicServices(root, signal);
    else if (tab === "engines") {
      root.innerHTML = '<div id="systemQuota"></div><div class="system-diagnostics"></div>';
      renderAgyMetrics(root.querySelector("#systemQuota"), signal);
      const diagnostics = root.querySelector(".system-diagnostics");
      renderDiagnostics(diagnostics, signal).catch(error => {
        if (!signal.aborted) diagnostics.textContent = error.message;
      });
    } else {
      renderRun(root, signal, { onReload, onLogout });
    }
    updateSystemAlerts();
  }

  for (const button of buttons) button.onclick = () => show(button.dataset.systemTab);
  show(initialTab);
  close.focus();
}

export function renderAgyMetrics(root, signal) {
  root.innerHTML = `<section class="card">
    <div class="card-title"><h4>剩余额度</h4>
      <button id="btnRefreshAgyMetrics" class="sm">↻ 手动刷新</button></div>
    <div role="status">正在读取额度与缓存…</div>
  </section>`;
  const status = root.querySelector("[role=status]");
  const refresh = root.querySelector("#btnRefreshAgyMetrics");
  let timer;
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  async function load(force = false) {
    clearTimeout(timer);
    refresh.disabled = true;
    refresh.textContent = "正在刷新…";
    try {
      const { quota, cache, updatedAt, refreshing, lastError, codexQuota, piUltraUsage } = await api(`/api/agy/metrics${force ? "?refresh=1" : ""}`, { signal });
      if (signal.aborted) return;
      const row = (label, bucket) => {
        const value = bucket?.remainingPct;
        const tone = !Number.isFinite(value) ? "unknown" : value >= 50 ? "good" : value >= 20 ? "low" : "critical";
        return `<div class="quota-row" data-tone="${tone}" aria-label="${esc(label)} 剩余 ${pct(value)}">
          <span>${esc(label)}</span><strong>${pct(value)}</strong>
          <div class="quota-track"><i style="width:${Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0}%"></i></div>
          <small>重置 ${esc(quotaTime(bucket?.resetTime))}</small></div>`;
      };
      const card = (name, subtitle, state, body, stats) => `<article class="quota-card">
        <header><h5>${name}</h5><span class="quota-state">${state}</span><small>${subtitle}</small></header>
        <div class="quota-body">${body}</div><footer>${stats.map(s => `<span>${s}</span>`).join("")}</footer></article>`;
      const hits = w => `${pct(w?.hitPct)}（${w?.coveredRuns ?? 0}/${w?.totalRuns ?? 0} 轮）`;
      const windows = codexQuota?.windows || [];
      const balance = codexQuota?.credits;
      const credits = balance != null && Number.isFinite(Number(balance)) ? Number(balance).toLocaleString("zh-CN", {
        minimumFractionDigits: 2, maximumFractionDigits: 2,
      }) : "—";
      const codexSource = codexQuota?.source || null;
      const codexState = !codexQuota
        ? "待回执"
        : codexSource === "oauth_live"
          ? "实时接口"
          : codexSource === "session_log"
            ? (codexQuota.stale ? "历史日志·已过期" : "历史日志")
            : codexSource === "unavailable"
              ? "拉取失败"
              : "共享池";
      const codexSourceLabel = codexSource === "oauth_live"
        ? "实时接口"
        : codexSource === "session_log"
          ? "历史日志"
          : codexSource === "unavailable"
            ? "不可用"
            : null;
      const codexSubtitle = `Codex 与 Pi 共用额度${codexQuota?.planType ? ` · ${esc(codexQuota.planType)}` : ""}`;
      const codexRows = windows.map(w => row(w.windowMinutes === 10080 ? "周" : w.windowMinutes % 60 === 0 ?
        `${w.windowMinutes / 60}h` : `${w.windowMinutes} 分钟`, w)).join("");
      const onlyWeekly = codexSource === "oauth_live" &&
        windows.some(w => w.windowMinutes === 10080) &&
        !windows.some(w => w.windowMinutes <= 360);
      const codexAlert = codexQuota?.error || (codexQuota?.stale && codexSource === "session_log" ? "当前展示历史日志，非实时额度" : "");
      const codexBody = [
        codexRows || `<p>${codexSource === "unavailable" ? "实时接口与历史日志均不可用" : "暂无额度窗口回执"}</p>`,
        onlyWeekly ? '<p class="quota-note">当前套餐仅提供周额度窗口</p>' : "",
        codexAlert ? `<p class="quota-warn" role="alert">${esc(codexAlert)}</p>` : "",
      ].join("");
      const codexFooter = [
        `Credits ${credits}`,
        ...(codexSourceLabel ? [`来源 ${codexSourceLabel}`] : []),
        `${codexSource ? "采样" : "回执"} ${esc(quotaTime(codexQuota?.sampledAt))}`,
      ];
      status.innerHTML = `<div class="quota-pools">
        ${card("Antigravity", "Google · AGY", quota ? "额度回执" : "待回执",
          row("5h", quota?.["5h"]) + row("周", quota?.weekly), [`近 1 小时缓存 ${hits(cache?.lastHour)}`, `今日缓存 ${hits(cache?.today)}`])}
        ${card("ChatGPT / Codex", codexSubtitle, codexState, codexBody, codexFooter)}
        ${card("Google AI Ultra", "Pi · Google", "本地统计", "<p>官方暂无余量接口</p>",
          [`今日 ${esc(piUltraUsage?.today ?? "—")} 轮`, `近 7 日 ${esc(piUltraUsage?.last7Days ?? "—")} 轮`])}
      </div><p class="quota-feedback">${refreshing ? "刷新中…" : `上次刷新 ${esc(quotaTime(updatedAt))}`}
        ${lastError ? `<strong>刷新失败 · ${esc(lastError)}</strong>` : ""}</p>`;
      if (refreshing) timer = setTimeout(load, 1000);
    } catch (error) {
      if (!signal.aborted) status.textContent = `读取额度失败 · ${error.message}`;
    } finally { refresh.disabled = false; refresh.textContent = "↻ 手动刷新"; }
  }
  refresh.onclick = () => load(true);
  return load();
}

function renderRun(root, signal, { onReload, onLogout }) {
  root.innerHTML = `<div class="system-run-toolbar">
    <span>自动巡检 <strong id="systemAutonomyStatus"></strong></span>
    <button class="sm" id="btnAutonomy"></button>
    <button class="sm" id="btnHardReload">↻ 刷新界面</button>
    ${store.authRequired ? '<button class="sm" id="btnLogout">退出登录</button>' : ""}
  </div><div class="system-run-extras"></div><div class="system-schedules"></div>`;
  const auto = root.querySelector("#btnAutonomy");
  auto.onclick = async () => {
    auto.disabled = true;
    try {
      const { autonomyEnabled } = await api("/api/company/autonomy", {
        method: "POST", body: JSON.stringify({ enabled: store.company.autonomyEnabled === false }),
      });
      store.company.autonomyEnabled = autonomyEnabled;
      updateSystemAlerts();
    } catch (error) {
      showToast(error.message, "error");
    } finally { auto.disabled = false; }
  };
  root.querySelector("#btnHardReload").onclick = onReload;
  const logout = root.querySelector("#btnLogout");
  if (logout) logout.onclick = onLogout;
  const extras = root.querySelector(".system-run-extras");
  renderRunExtras(extras, signal).catch(error => {
    if (!signal.aborted) extras.textContent = error.message;
  });
  return renderSchedules(root.querySelector(".system-schedules"), signal);
}

export async function renderSchedules(root, signal) {
  let pending = new Map();
  let periodic = [];
  let loaded = false;
  let cancelling;
  function paint() {
    const jobs = [...pending.values()].filter(job => job.status === "pending")
      .sort((a, b) => a.run_at.localeCompare(b.run_at)).slice(0, 30);
    root.innerHTML = `<h4>待触发定时（${jobs.length}）</h4>
      ${jobs.map(job => `<div class="schedule-row"><div><strong>${esc(job.to_role)} · ${esc(job.title)}</strong>
        <p>${esc(time(job.run_at))} · ${job.schedule_type === "daily" ? `每日 ${esc(job.daily_time)}` :
          job.schedule_type === "interval" ? `每 ${Number(job.interval_sec) / 60} 分钟` : "一次性"}</p></div>
        <button class="sm" data-schedule-cancel="${esc(job.id)}"${cancelling ? " disabled" : ""}>取消</button></div>`).join("") || '<p class="muted">暂无待触发定时</p>'}
      <h4>内置周期（${periodic.length}）</h4>
      ${periodic.map(job => `<div class="schedule-row"><div><strong>${esc(job.roleId)} · ${esc(job.name)}</strong>
        <p>只读${job.dailyTimes ? ` · 每日 ${esc(job.dailyTimes.join(" / "))}` : ""} · 下次计划 ${esc(time(job.nextRunAt))}
        · 上次记录 ${esc(job.kind === "daily_briefing" ? job.lastFiredAt || "—" : time(job.lastFiredAt))}</p></div></div>`).join("") || '<p class="muted">暂无内置周期</p>'}`;
    root.querySelectorAll("[data-schedule-cancel]").forEach(button => {
      button.onclick = async () => {
        if (cancelling) return;
        cancelling = true;
        button.disabled = true;
        try {
          const { job } = await api(`/api/schedules/${encodeURIComponent(button.dataset.scheduleCancel)}/cancel`, { method: "POST" });
          updateSystemSchedule(job);
        } catch (error) {
          showToast(error.message, "error");
        } finally {
          cancelling = false;
          if (!signal.aborted) paint();
        }
      };
    });
  }

  receiveSchedule = job => {
    if (!job?.id) return;
    if (!loaded || job.status === "pending") pending.set(job.id, job);
    else pending.delete(job.id);
    if (loaded) paint();
  };
  signal.addEventListener("abort", () => { receiveSchedule = undefined; }, { once: true });
  root.innerHTML = '<p role="status">正在读取定时任务…</p>';
  try {
    const data = await api("/api/schedules?status=pending&limit=30", { signal });
    if (signal.aborted) return;
    pending = new Map([...data.jobs.map(job => [job.id, job]), ...pending]);
    for (const [id, job] of pending) if (job.status !== "pending") pending.delete(id);
    periodic = data.periodic || [];
    loaded = true;
    paint();
  } catch (error) {
    if (!signal.aborted) root.textContent = error.message;
  }
}
