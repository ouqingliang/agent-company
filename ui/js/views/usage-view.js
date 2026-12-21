import { api } from "../api.js";
import { esc } from "../markdown.js";
import { formatBaseModelLabel } from "../../../src/shared/usage-model.mjs";

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const compactNum = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 2 });
const intNum = new Intl.NumberFormat("en");

const fmtTokens = (v) => (v == null || !Number.isFinite(v) ? "—" : v >= 1000 ? compactNum.format(v) : String(Math.round(v)));
const fmtExact = (v) => (v == null || !Number.isFinite(v) ? "—" : intNum.format(Math.round(v)));
const fmtPct = (v) => (v == null || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(1)}%`);
const fmtShare = (v) => {
  if (v == null || !Number.isFinite(v) || v <= 0) return "0%";
  if (v < 0.001) return "<0.1%";
  return `${(v * 100).toFixed(1)}%`;
};

function fmtDuration(ms) {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "0s";
  const sec = ms / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
  const min = sec / 60;
  if (min < 60) {
    const m = Math.floor(min);
    const s = Math.round(sec - m * 60);
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }
  const hrs = min / 60;
  return hrs >= 10 ? `${hrs.toFixed(1)} 小时` : `${hrs.toFixed(2)} 小时`;
}

function fmtDurationShort(ms) {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "0s";
  const sec = ms / 1000;
  if (sec < 60) return `${Math.round(sec)}s`;
  const min = sec / 60;
  if (min < 60) return `${min < 10 ? min.toFixed(1) : Math.round(min)}m`;
  return `${(min / 60).toFixed(1)}h`;
}

function shanghaiDateKey(offsetDays = 0) {
  return new Date(Date.now() + SHANGHAI_OFFSET_MS + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

function niceMax(value) {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exp = Math.floor(Math.log10(value));
  const frac = value / 10 ** exp;
  const nice = frac <= 1 ? 1 : frac <= 1.5 ? 1.5 : frac <= 2 ? 2 : frac <= 3 ? 3 : frac <= 4 ? 4 : frac <= 5 ? 5 : frac <= 6 ? 6 : frac <= 8 ? 8 : 10;
  return nice * 10 ** exp;
}

function hitClass(rate) {
  if (rate == null) return "is-none";
  if (rate >= 0.9) return "is-high";
  if (rate >= 0.7) return "is-mid";
  return "is-low";
}

function renderRoleLabel(role) {
  if (!role.name || role.name === role.id) {
    return `<span class="usage-role-name" title="${esc(role.id)}">${esc(role.id)}</span>`;
  }
  return `<span class="usage-role-name" title="${esc(`${role.name} (${role.id})`)}">${esc(role.name)}</span>
    <span class="usage-role-id">${esc(role.id)}</span>`;
}

function stackedBarHtml(uncached, cache, output, ratio = 1) {
  const total = uncached + cache + output;
  if (total <= 0) return `<div class="usage-stack-bar is-empty"></div>`;
  const clamped = Math.max(0.015, Math.min(1, ratio));
  const pUn = (uncached / total) * 100;
  const pCa = (cache / total) * 100;
  const pOut = (output / total) * 100;
  return `<div class="usage-stack-bar"><div class="usage-stack-fill" style="width:${(clamped * 100).toFixed(2)}%">
    ${pUn > 0 ? `<i class="seg-uncached" style="width:${pUn.toFixed(2)}%"></i>` : ""}
    ${pCa > 0 ? `<i class="seg-cache" style="width:${pCa.toFixed(2)}%"></i>` : ""}
    ${pOut > 0 ? `<i class="seg-output" style="width:${pOut.toFixed(2)}%"></i>` : ""}
  </div></div>`;
}

function buildTrendSvg(items, metric, granularity, width) {
  const chartW = Math.max(360, Math.floor(width || 960));
  const chartH = 268;
  const pad = { top: 20, right: 20, bottom: 34, left: 60 };
  const plotW = Math.max(120, chartW - pad.left - pad.right);
  const plotH = chartH - pad.top - pad.bottom;

  const isHourly = granularity === "hour";
  const valueOf = (d) => (metric === "runs" ? d.runs : metric === "duration" ? d.durationMs : d.totalTokens);
  const formatAxis = (v) =>
    metric === "runs" ? (v >= 1000 ? compactNum.format(v) : String(Math.round(v))) : metric === "duration" ? fmtDurationShort(v) : fmtTokens(v);

  const rawMax = Math.max(0, ...items.map(valueOf));
  const maxVal = metric === "duration" ? niceMax(rawMax / 60000) * 60000 : niceMax(rawMax);
  const tickCount = 4;

  const gridLines = [];
  for (let i = 0; i <= tickCount; i++) {
    const t = i / tickCount;
    const y = pad.top + plotH * (1 - t);
    const val = maxVal * t;
    gridLines.push(
      `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${chartW - pad.right}" y2="${y.toFixed(1)}" class="${i === 0 ? "usage-axis-base" : "usage-grid-line"}" />` +
        `<text x="${pad.left - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="usage-axis-label">${esc(formatAxis(val))}</text>`
    );
  }

  const n = items.length;
  const isSingleDayHourly = isHourly && n <= 24;
  const slotW = plotW / Math.max(1, n);
  const minBarW = n > 120 ? 1.5 : n > 48 ? 2 : 3;
  const barW = Math.max(minBarW, Math.min(isSingleDayHourly ? 26 : 34, slotW * (n > 120 ? 0.78 : 0.68)));
  const maxLabels = Math.max(4, Math.floor(plotW / (isSingleDayHourly ? 56 : 64)));
  const step = Math.max(1, Math.ceil(n / maxLabels));

  const dayDividers = [];
  const bars = [];
  const xLabels = [];
  let lastPlacedX = -Infinity;

  for (let i = 0; i < n; i++) {
    const d = items[i];
    const cx = pad.left + slotW * (i + 0.5);
    const x = cx - barW / 2;
    const v = valueOf(d);

    const isNewDay = isHourly && i > 0 && d.date !== items[i - 1].date;
    if (isNewDay) {
      const divX = pad.left + slotW * i;
      dayDividers.push(
        `<line x1="${divX.toFixed(1)}" y1="${pad.top}" x2="${divX.toFixed(1)}" y2="${(pad.top + plotH).toFixed(1)}" class="usage-day-divider" />`
      );
    }

    let barMarkup = "";
    if (v > 0) {
      const rx = barW >= 6 ? 3 : barW >= 3 ? 1.5 : 0;
      if (metric === "tokens") {
        const segs = [
          { key: "seg-uncached", val: d.uncachedInputTokens },
          { key: "seg-cache", val: d.cacheReadTokens },
          { key: "seg-output", val: d.outputTokens },
        ].filter((s) => s.val > 0);
        let yTop = pad.top + plotH;
        for (let sIdx = 0; sIdx < segs.length; sIdx++) {
          const seg = segs[sIdx];
          const prevYTop = yTop;
          const h = Math.max(1, (seg.val / maxVal) * plotH);
          yTop -= h;
          const clampedY = Math.max(pad.top, yTop);
          const clampedH = Math.max(0, prevYTop - clampedY);
          if (clampedH <= 0) break;
          const isTop = sIdx === segs.length - 1;
          barMarkup += `<rect x="${x.toFixed(1)}" y="${clampedY.toFixed(1)}" width="${barW.toFixed(1)}" height="${clampedH.toFixed(1)}" rx="${isTop ? rx : 0}" class="usage-bar ${seg.key}" />`;
        }
      } else {
        const h = Math.max(2, (v / maxVal) * plotH);
        const y = pad.top + plotH - h;
        const fill = metric === "runs" ? "url(#usageGradRuns)" : "url(#usageGradDur)";
        barMarkup = `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="${rx}" fill="${fill}" class="usage-bar" />`;
      }
    }

    const drillAttr = !isHourly ? ` data-bar-date="${esc(d.date)}"` : "";
    const barClass = `usage-day-group${!isHourly ? " is-drillable" : ""}`;
    bars.push(
      `<g class="${barClass}" data-bar-index="${i}"${drillAttr}>` +
        `<rect x="${(pad.left + slotW * i).toFixed(1)}" y="${pad.top}" width="${slotW.toFixed(1)}" height="${plotH}" class="usage-hit-band" />` +
        barMarkup +
        `</g>`
    );

    if (isSingleDayHourly) {
      const hourNum = d.hour ?? i;
      const showHour = hourNum % 3 === 0 || i === n - 1;
      if (showHour && cx - lastPlacedX >= 34) {
        lastPlacedX = cx;
        xLabels.push(
          `<text x="${cx.toFixed(1)}" y="${chartH - 10}" text-anchor="middle" class="usage-axis-label">${esc(d.label || `${String(hourNum).padStart(2, "0")}:00`)}</text>`
        );
      }
    } else if (isHourly) {
      const isDayStart = i === 0 || isNewDay;
      if (isDayStart && cx - lastPlacedX >= 48) {
        lastPlacedX = cx;
        const label = n <= 48 ? `${d.date.slice(5)} ${String(d.hour ?? 0).padStart(2, "0")}:00` : d.date.slice(5);
        xLabels.push(
          `<text x="${cx.toFixed(1)}" y="${chartH - 10}" text-anchor="middle" class="usage-axis-label">${esc(label)}</text>`
        );
      } else if (n <= 72 && d.hour === 12 && cx - lastPlacedX >= 42) {
        lastPlacedX = cx;
        xLabels.push(
          `<text x="${cx.toFixed(1)}" y="${chartH - 10}" text-anchor="middle" class="usage-axis-label usage-axis-label-dim">12:00</text>`
        );
      }
    } else if (i === 0 || i === n - 1 || i % step === 0) {
      if (i !== n - 1 && n - 1 - i < step * 0.7 && n > maxLabels) continue;
      xLabels.push(
        `<text x="${cx.toFixed(1)}" y="${chartH - 10}" text-anchor="middle" class="usage-axis-label">${esc(d.date.slice(5))}</text>`
      );
    }
  }

  const ariaLabel = isHourly ? "按小时使用量趋势图" : "按日期使用量趋势图";
  return `<svg class="usage-svg" width="${chartW}" height="${chartH}" viewBox="0 0 ${chartW} ${chartH}" role="img" aria-label="${ariaLabel}">
    <defs>
      <linearGradient id="usageGradRuns" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#818cf8" />
        <stop offset="100%" stop-color="#4f46e5" stop-opacity="0.72" />
      </linearGradient>
      <linearGradient id="usageGradDur" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#22d3ee" />
        <stop offset="100%" stop-color="#0891b2" stop-opacity="0.68" />
      </linearGradient>
    </defs>
    ${gridLines.join("")}
    ${dayDividers.join("")}
    ${bars.join("")}
    ${xLabels.join("")}
  </svg>`;
}

let activeUsageDialog = null;

export function openUsagePanel({ opener = document.activeElement } = {}) {
  if (activeUsageDialog) return;
  const dialog = document.createElement("dialog");
  dialog.className = "usage-dialog";
  dialog.setAttribute("aria-labelledby", "usage-title");
  dialog.innerHTML = `
    <div class="usage-shell">
      <header class="usage-topbar">
        <div class="usage-title-group">
          <h2 id="usage-title">使用量</h2>
          <span class="usage-tz-pill" data-u="tz">Asia/Shanghai · UTC+8</span>
          <span class="usage-active-pill" data-u="activeFilter" hidden></span>
        </div>
        <div class="usage-topbar-actions">
          <button type="button" class="sm" data-u-action="refresh">↻ 刷新</button>
          <button type="button" class="sm usage-close-btn" data-u-action="close" autofocus>← 返回</button>
        </div>
      </header>

      <div class="usage-filters" aria-label="使用量筛选">
        <div class="usage-presets" role="group" aria-label="快捷日期范围">
          <button type="button" class="usage-chip" data-preset="today">今日</button>
          <button type="button" class="usage-chip" data-preset="7d">近 7 天</button>
          <button type="button" class="usage-chip" data-preset="30d">近 30 天</button>
          <button type="button" class="usage-chip active" data-preset="all">全部</button>
        </div>
        <div class="usage-date-range">
          <input type="date" data-u-filter="startDate" aria-label="开始日期" />
          <span class="usage-date-sep">至</span>
          <input type="date" data-u-filter="endDate" aria-label="结束日期" />
        </div>
        <label class="usage-select-wrap">
          <span>模型</span>
          <select data-u-filter="model" aria-label="按基础模型筛选">
            <option value="">全部模型</option>
          </select>
        </label>
        <label class="usage-select-wrap">
          <span>人员</span>
          <select data-u-filter="role" aria-label="按人员或岗位筛选">
            <option value="">全部人员</option>
          </select>
        </label>
        <button type="button" class="sm usage-reset-btn" data-u-action="reset">重置</button>
      </div>

      <div class="usage-content" data-u="content"></div>
    </div>
    <div class="usage-tooltip" data-u="tooltip" hidden role="status"></div>
  `;

  document.body.append(dialog);
  activeUsageDialog = dialog;

  const content = dialog.querySelector('[data-u="content"]');
  const tzPill = dialog.querySelector('[data-u="tz"]');
  const activeFilterPill = dialog.querySelector('[data-u="activeFilter"]');
  const refreshBtn = dialog.querySelector('[data-u-action="refresh"]');
  const fromInput = dialog.querySelector('[data-u-filter="startDate"]');
  const toInput = dialog.querySelector('[data-u-filter="endDate"]');
  const modelSelect = dialog.querySelector('[data-u-filter="model"]');
  const roleSelect = dialog.querySelector('[data-u-filter="role"]');
  const tooltip = dialog.querySelector('[data-u="tooltip"]');

  const state = {
    preset: "all",
    from: "",
    to: "",
    model: "",
    role: "",
    granularity: "auto",
    drillReturn: null,
    metric: "tokens",
    showAllRoles: false,
    loading: false,
    error: null,
    data: null,
    reqSeq: 0,
  };

  let lastChartWidth = 960;
  let tooltipVisible = false;

  function activeSeries() {
    if (!state.data) return [];
    if (Array.isArray(state.data.series)) return state.data.series;
    return state.data.daily || [];
  }

  function effectiveGranularity() {
    return state.data?.granularity === "hour" ? "hour" : "day";
  }

  function hideTooltip() {
    if (!tooltipVisible) return;
    tooltipVisible = false;
    tooltip.hidden = true;
    dialog.querySelectorAll(".usage-day-group.is-hovered").forEach((el) => el.classList.remove("is-hovered"));
  }

  function showTooltip(event, item) {
    if (!item) return;
    const target = event.target.closest(".usage-day-group");
    dialog.querySelectorAll(".usage-day-group.is-hovered").forEach((el) => {
      if (el !== target) el.classList.remove("is-hovered");
    });
    target?.classList.add("is-hovered");

    const isHourly = effectiveGranularity() === "hour";
    const headLabel = item.rangeLabel || item.bucket || item.date;
    const estBadge = item.legacyEstimatedRuns > 0 ? `<span class="usage-tip-est">含 ${esc(fmtExact(item.legacyEstimatedRuns))} 条历史去重估算</span>` : "";
    const drillHint = !isHourly ? `<div class="usage-tip-hint">点击查看当天 24 小时分布</div>` : "";
    tooltip.innerHTML = `
      <div class="usage-tip-head"><strong>${esc(headLabel)}</strong>${estBadge}</div>
      <div class="usage-tip-row"><span>总 Token</span><b>${esc(fmtExact(item.totalTokens))}</b></div>
      <div class="usage-tip-row"><i class="seg-uncached"></i><span>未缓存输入</span><b>${esc(fmtExact(item.uncachedInputTokens))}</b></div>
      <div class="usage-tip-row"><i class="seg-cache"></i><span>缓存命中读取</span><b>${esc(fmtExact(item.cacheReadTokens))}</b></div>
      <div class="usage-tip-row"><i class="seg-output"></i><span>输出</span><b>${esc(fmtExact(item.outputTokens))}</b></div>
      <div class="usage-tip-sep"></div>
      <div class="usage-tip-row"><span>缓存命中率</span><b>${esc(fmtPct(item.cacheHitRate))}</b></div>
      <div class="usage-tip-row"><span>运行次数</span><b>${esc(fmtExact(item.runs))}</b></div>
      <div class="usage-tip-row"><span>耗时</span><b>${esc(fmtDuration(item.durationMs))}</b></div>
      ${drillHint}
    `;
    tooltip.hidden = false;
    tooltipVisible = true;
    const rect = tooltip.getBoundingClientRect();
    const pad = 14;
    let left = event.clientX + pad;
    let top = event.clientY + pad;
    if (left + rect.width > window.innerWidth - 12) left = Math.max(12, event.clientX - rect.width - pad);
    if (top + rect.height > window.innerHeight - 12) top = Math.max(12, event.clientY - rect.height - pad);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  }

  function syncControls() {
    fromInput.value = state.from;
    toInput.value = state.to;
    dialog.querySelectorAll("[data-preset]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.preset === state.preset);
    });

    const data = state.data;
    if (data?.options) {
      const mOpts = ['<option value="">全部模型</option>'].concat(
        data.options.models.map(
          (m) =>
            `<option value="${esc(m.key)}"${m.key === state.model ? " selected" : ""}>${esc(m.label)} (${esc(fmtTokens(m.totalTokens))})</option>`
        )
      );
      modelSelect.innerHTML = mOpts.join("");
      modelSelect.value = state.model;

      const rOpts = ['<option value="">全部人员</option>'].concat(
        data.options.roles.map((r) => {
          const label = r.name && r.name !== r.id ? `${r.name} · ${r.id}` : r.id;
          return `<option value="${esc(r.id)}"${r.id === state.role ? " selected" : ""}>${esc(label)} (${esc(fmtTokens(r.totalTokens))})</option>`;
        })
      );
      roleSelect.innerHTML = rOpts.join("");
      roleSelect.value = state.role;
    }

    const activeLabels = [];
    if (state.from || state.to) activeLabels.push(`${state.from || "起点"} ~ ${state.to || "最新"}`);
    if (state.model) activeLabels.push(formatBaseModelLabel(state.model));
    if (state.role) {
      const match = data?.options?.roles?.find((r) => r.id === state.role);
      activeLabels.push(match?.name && match.name !== match.id ? match.name : state.role);
    }
    if (activeLabels.length > 0) {
      activeFilterPill.textContent = `已筛选：${activeLabels.join(" · ")}`;
      activeFilterPill.hidden = false;
    } else {
      activeFilterPill.hidden = true;
    }
  }

  function renderChartOnly() {
    const chartBox = content.querySelector('[data-u="chartBox"]');
    const items = activeSeries();
    if (!chartBox || !items.length) return;
    const gran = effectiveGranularity();
    lastChartWidth = Math.max(360, chartBox.clientWidth || lastChartWidth);
    chartBox.innerHTML = buildTrendSvg(items, state.metric, gran, lastChartWidth);
    content.querySelectorAll("[data-metric]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.metric === state.metric);
    });
    content.querySelectorAll("[data-granularity]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.granularity === gran);
    });
    const legend = content.querySelector('[data-u="chartLegend"]');
    if (legend) {
      const unitLabel = gran === "hour" ? "每小时" : "每日";
      legend.innerHTML =
        state.metric === "tokens"
          ? `<span><i class="seg-uncached"></i>未缓存输入</span><span><i class="seg-cache"></i>缓存命中读取</span><span><i class="seg-output"></i>输出</span>`
          : state.metric === "runs"
            ? `<span><i class="seg-cache"></i>${unitLabel}运行次数</span>`
            : `<span><i class="seg-uncached"></i>${unitLabel}累计耗时</span>`;
    }
  }

  function render() {
    hideTooltip();
    syncControls();
    content.classList.toggle("is-refreshing", state.loading && Boolean(state.data));
    if (state.data?.timezone) {
      tzPill.textContent = `${state.data.timezone}${state.data.utcOffset ? ` · UTC${state.data.utcOffset}` : ""}`;
    }

    if (state.error && !state.data) {
      content.innerHTML = `
        <div class="usage-state usage-error">
          <h3>加载使用量失败</h3>
          <p>${esc(state.error)}</p>
          <button type="button" class="primary sm" data-u-action="refresh">重试</button>
        </div>`;
      return;
    }

    if (state.loading && !state.data) {
      content.innerHTML = `
        <div class="usage-state">
          <div class="usage-spinner"></div>
          <p>正在聚合真实运行记录…</p>
        </div>`;
      return;
    }

    const data = state.data;
    if (!data) return;

    const { summary, daily, byModel, byRole, meta } = data;
    const gran = effectiveGranularity();
    const seriesItems = activeSeries();
    const isHourly = gran === "hour";
    const spanSub = isHourly
      ? seriesItems.length <= 24
        ? `${seriesItems.length} 小时分布`
        : `${daily.length} 天 · ${seriesItems.length} 小时`
      : `${daily.length} 天跨度`;
    const errorBanner = state.error
      ? `<div class="usage-notice is-warn">刷新失败：${esc(state.error)}（当前展示上次结果）</div>`
      : "";

    const legacyNote =
      meta?.legacyEstimatedRuns > 0
        ? `<div class="usage-notice">
            口径说明：${esc(meta.timezoneNote || "按 Asia/Shanghai 统计")}。Codex 累计行已按会话去重；${
              meta.legacyWindowEnd ? `${esc(meta.legacyWindowEnd)} 及以前` : "早期"
            }缺少会话 ID 的 ${esc(fmtExact(meta.legacyEstimatedRuns))} 条记录采用单调链去重估算（${esc(
              fmtExact(meta.legacyEstimatedChains)
            )} 条链）。缓存命中率仅统计已埋点记录（${esc(fmtExact(summary.cacheCoveredRuns))} 次），未埋点显示 —。
          </div>`
        : `<div class="usage-notice is-subtle">
            口径说明：${esc(meta?.timezoneNote || "按 Asia/Shanghai 统计")}。已按运行方式做去重增量计算；缓存命中率仅统计已埋点记录（${esc(
              fmtExact(summary.cacheCoveredRuns)
            )} 次），未埋点显示 —。
          </div>`;

    const drillBackBtn = state.drillReturn
      ? `<button type="button" class="sm usage-drill-back" data-u-action="drillBack">← 返回原范围</button>`
      : "";

    if (summary.runs === 0) {
      content.innerHTML = `${errorBanner}${legacyNote}
        <div class="usage-state">
          <h3>当前筛选条件下暂无记录</h3>
          <p>可以调整日期范围、模型或人员筛选后重试。</p>
          <div class="usage-state-actions">
            ${drillBackBtn}
            <button type="button" class="primary sm" data-u-action="reset">重置筛选</button>
          </div>
        </div>`;
      return;
    }

    const totalTok = summary.totalTokens;
    const unPct = totalTok > 0 ? (summary.uncachedInputTokens / totalTok) * 100 : 0;
    const caPct = totalTok > 0 ? (summary.cacheReadTokens / totalTok) * 100 : 0;
    const outPct = totalTok > 0 ? (summary.outputTokens / totalTok) * 100 : 0;

    const kpiHtml = `
      <section class="usage-kpis" aria-label="汇总指标">
        <article class="usage-kpi usage-kpi-wide">
          <div class="usage-kpi-top">
            <span class="usage-kpi-label">总 Token</span>
            <span class="usage-hit-badge ${hitClass(summary.cacheHitRate)}" title="仅在 ${esc(
              fmtExact(summary.cacheCoveredRuns)
            )} 条含缓存埋点的记录上计算">缓存命中 ${esc(fmtPct(summary.cacheHitRate))}</span>
          </div>
          <div class="usage-kpi-value" title="${esc(fmtExact(totalTok))} Token">${esc(fmtTokens(totalTok))}</div>
          <div class="usage-kpi-bar">
            ${unPct > 0 ? `<i class="seg-uncached" style="width:${unPct.toFixed(2)}%"></i>` : ""}
            ${caPct > 0 ? `<i class="seg-cache" style="width:${caPct.toFixed(2)}%"></i>` : ""}
            ${outPct > 0 ? `<i class="seg-output" style="width:${outPct.toFixed(2)}%"></i>` : ""}
          </div>
          <div class="usage-kpi-splits">
            <span title="${esc(fmtExact(summary.uncachedInputTokens))}"><i class="seg-uncached"></i>未缓存 <b>${esc(
              fmtTokens(summary.uncachedInputTokens)
            )}</b></span>
            <span title="${esc(fmtExact(summary.cacheReadTokens))}"><i class="seg-cache"></i>缓存读取 <b>${esc(
              fmtTokens(summary.cacheReadTokens)
            )}</b></span>
            <span title="${esc(fmtExact(summary.outputTokens))}"><i class="seg-output"></i>输出 <b>${esc(
              fmtTokens(summary.outputTokens)
            )}</b></span>
          </div>
        </article>
        <article class="usage-kpi">
          <span class="usage-kpi-label">运行次数</span>
          <div class="usage-kpi-value">${esc(fmtExact(summary.runs))}</div>
          <div class="usage-kpi-sub">${esc(spanSub)} · 覆盖 ${esc(fmtExact(summary.cacheCoveredRuns))} 次缓存</div>
        </article>
        <article class="usage-kpi">
          <span class="usage-kpi-label">总耗时</span>
          <div class="usage-kpi-value">${esc(fmtDuration(summary.durationMs))}</div>
          <div class="usage-kpi-sub">单次均值 ${esc(fmtDuration(summary.avgDurationMs))}</div>
        </article>
        <article class="usage-kpi">
          <span class="usage-kpi-label">涉及模型</span>
          <div class="usage-kpi-value">${esc(fmtExact(summary.modelCount))}</div>
          <div class="usage-kpi-sub">已合并思考档位</div>
        </article>
        <article class="usage-kpi">
          <span class="usage-kpi-label">涉及人员</span>
          <div class="usage-kpi-value">${esc(fmtExact(summary.roleCount))}</div>
          <div class="usage-kpi-sub">${state.role ? "当前聚焦单岗位" : "点击下方行可联动筛选"}</div>
        </article>
      </section>`;

    const rangeLabel = (() => {
      if (!seriesItems.length) return "";
      if (isHourly) {
        const first = seriesItems[0];
        const last = seriesItems.at(-1);
        return first.date === last.date
          ? `${first.date} · 00:00 ~ 23:00（${seriesItems.length} 小时）`
          : `${first.date} 00:00 ~ ${last.date} 23:00（${seriesItems.length} 小时）`;
      }
      return `${seriesItems[0].date} ~ ${seriesItems.at(-1).date} · 点击任意柱子可下钻当天 24 小时`;
    })();
    const seriesNotice =
      meta?.seriesTruncated && meta?.seriesNote
        ? `<div class="usage-chart-notice">${esc(meta.seriesNote)}</div>`
        : "";
    const chartHtml = `
      <section class="usage-card usage-chart-card">
        <div class="usage-card-head">
          <div class="usage-chart-head-title">
            <h3>${isHourly ? "按小时趋势" : "按日期趋势"}</h3>
            <span class="usage-card-sub">${esc(rangeLabel)}</span>
            ${drillBackBtn}
          </div>
          <div class="usage-chart-tools">
            <div class="usage-legend" data-u="chartLegend"></div>
            <div class="usage-seg" role="group" aria-label="时间粒度切换">
              <button type="button" data-granularity="hour" class="${isHourly ? "active" : ""}">按小时</button>
              <button type="button" data-granularity="day" class="${!isHourly ? "active" : ""}">按天</button>
            </div>
            <div class="usage-seg" role="group" aria-label="趋势指标切换">
              <button type="button" data-metric="tokens" class="${state.metric === "tokens" ? "active" : ""}">Token</button>
              <button type="button" data-metric="runs" class="${state.metric === "runs" ? "active" : ""}">运行次数</button>
              <button type="button" data-metric="duration" class="${state.metric === "duration" ? "active" : ""}">耗时</button>
            </div>
          </div>
        </div>
        ${seriesNotice}
        <div class="usage-chart-box" data-u="chartBox"></div>
      </section>`;

    const maxModelTok = Math.max(1, ...byModel.map((m) => m.totalTokens));
    const modelRows = byModel
      .map((m) => {
        const selected = state.model === m.key;
        const variantCount = m.variants.length;
        const variantHint = m.variants.join(", ");
        const variantBadge =
          variantCount > 1
            ? `<span class="usage-variant-pill" title="已合并：${esc(variantHint)}">${variantCount} 档</span>`
            : "";
        return `
          <tr class="usage-row${selected ? " is-selected" : ""}" data-select-model="${esc(m.key)}" title="点击${
            selected ? "取消" : ""
          }按 ${esc(m.label)} 筛选">
            <td class="col-name">
              <div class="usage-model-title">
                <span class="usage-model-name" title="${esc(variantHint)}">${esc(m.label)}</span>
                ${variantBadge}
              </div>
              <div class="usage-inline-bar">${stackedBarHtml(
                m.uncachedInputTokens,
                m.cacheReadTokens,
                m.outputTokens,
                m.totalTokens / maxModelTok
              )}</div>
            </td>
            <td class="col-num">
              <div class="usage-primary-num" title="${esc(fmtExact(m.totalTokens))} Token">${esc(fmtTokens(m.totalTokens))}</div>
              <div class="usage-sec-num">${esc(fmtShare(m.share))}</div>
            </td>
            <td class="col-num">${esc(fmtExact(m.runs))}</td>
            <td class="col-num"><span class="usage-hit-text ${hitClass(m.cacheHitRate)}">${esc(fmtPct(m.cacheHitRate))}</span></td>
          </tr>`;
      })
      .join("");

    const roleLimit = state.showAllRoles ? byRole.length : 15;
    const visibleRoles = byRole.slice(0, roleLimit);
    const maxRoleTok = Math.max(1, ...byRole.map((r) => r.totalTokens));
    const roleRows = visibleRoles
      .map((r, idx) => {
        const selected = state.role === r.id;
        return `
          <tr class="usage-row${selected ? " is-selected" : ""}" data-select-role="${esc(r.id)}" title="点击${
            selected ? "取消" : ""
          }按 ${esc(r.name || r.id)} 筛选">
            <td class="col-rank">${idx + 1}</td>
            <td class="col-name">
              <div class="usage-role-cell">${renderRoleLabel(r)}</div>
              <div class="usage-inline-bar">${stackedBarHtml(
                r.uncachedInputTokens,
                r.cacheReadTokens,
                r.outputTokens,
                r.totalTokens / maxRoleTok
              )}</div>
            </td>
            <td class="col-num">
              <div class="usage-primary-num" title="${esc(fmtExact(r.totalTokens))} Token">${esc(fmtTokens(r.totalTokens))}</div>
              <div class="usage-sec-num">${esc(fmtShare(r.share))}</div>
            </td>
            <td class="col-num">${esc(fmtExact(r.runs))}</td>
            <td class="col-num">${esc(fmtDurationShort(r.avgDurationMs))}</td>
            <td class="col-num"><span class="usage-hit-text ${hitClass(r.cacheHitRate)}">${esc(fmtPct(r.cacheHitRate))}</span></td>
            <td class="col-model">${
              r.topModel ? `<span class="usage-model-chip" title="${esc(r.topModel.label)}">${esc(r.topModel.label)}</span>` : "—"
            }</td>
          </tr>`;
      })
      .join("");

    const roleFooter =
      byRole.length > 15
        ? `<div class="usage-card-foot">
            <button type="button" class="sm" data-u-action="toggleRoles">${
              state.showAllRoles ? `收起至 Top 15` : `展开全部 ${byRole.length} 人/岗位`
            }</button>
          </div>`
        : "";

    const gridHtml = `
      <section class="usage-grid">
        <article class="usage-card">
          <div class="usage-card-head">
            <div>
              <h3>按模型分布</h3>
              <span class="usage-card-sub">不同思考档位已自动合并 · 点击行可筛选</span>
            </div>
          </div>
          <div class="usage-table-wrap">
            <table class="usage-table">
              <thead>
                <tr>
                  <th class="col-name">基础模型</th>
                  <th class="col-num">Token / 占比</th>
                  <th class="col-num">次数</th>
                  <th class="col-num">命中率</th>
                </tr>
              </thead>
              <tbody>${modelRows}</tbody>
            </table>
          </div>
        </article>

        <article class="usage-card">
          <div class="usage-card-head">
            <div>
              <h3>按人员/岗位分布</h3>
              <span class="usage-card-sub">共 ${esc(fmtExact(byRole.length))} 个岗位 · 点击行可筛选</span>
            </div>
          </div>
          <div class="usage-table-wrap">
            <table class="usage-table">
              <thead>
                <tr>
                  <th class="col-rank">#</th>
                  <th class="col-name">人员 / 岗位</th>
                  <th class="col-num">Token / 占比</th>
                  <th class="col-num">次数</th>
                  <th class="col-num">均耗时</th>
                  <th class="col-num">命中率</th>
                  <th class="col-model">常用模型</th>
                </tr>
              </thead>
              <tbody>${roleRows}</tbody>
            </table>
          </div>
          ${roleFooter}
        </article>
      </section>`;

    content.innerHTML = `${errorBanner}${legacyNote}${kpiHtml}${chartHtml}${gridHtml}`;
    renderChartOnly();
  }

  async function loadData() {
    const seq = ++state.reqSeq;
    state.loading = true;
    state.error = null;
    refreshBtn.disabled = true;
    refreshBtn.textContent = "刷新中…";
    render();

    const params = new URLSearchParams();
    if (state.from) params.set("from", state.from);
    if (state.to) params.set("to", state.to);
    if (state.model) params.set("model", state.model);
    if (state.role) params.set("role", state.role);
    if (state.granularity && state.granularity !== "auto") params.set("granularity", state.granularity);
    const qs = params.toString();

    try {
      const next = await api(`/api/usage${qs ? `?${qs}` : ""}`);
      if (seq !== state.reqSeq) return;
      state.data = next;
      state.error = null;
    } catch (err) {
      if (seq !== state.reqSeq) return;
      state.error = err?.message || "无法获取使用量数据";
    } finally {
      if (seq === state.reqSeq) {
        state.loading = false;
        refreshBtn.disabled = false;
        refreshBtn.textContent = "↻ 刷新";
        if (dialog.open) render();
      }
    }
  }

  function applyPreset(preset) {
    state.drillReturn = null;
    state.granularity = "auto";
    state.preset = preset;
    if (preset === "today") {
      const today = shanghaiDateKey(0);
      state.from = today;
      state.to = today;
    } else if (preset === "7d") {
      state.from = shanghaiDateKey(-6);
      state.to = shanghaiDateKey(0);
    } else if (preset === "30d") {
      state.from = shanghaiDateKey(-29);
      state.to = shanghaiDateKey(0);
    } else {
      state.from = "";
      state.to = "";
    }
    loadData();
  }

  function drillIntoDate(dateKey) {
    if (!dateKey || effectiveGranularity() === "hour") return;
    state.drillReturn = {
      preset: state.preset,
      from: state.from,
      to: state.to,
      granularity: state.granularity,
    };
    state.preset = "custom";
    state.from = dateKey;
    state.to = dateKey;
    state.granularity = "hour";
    loadData();
  }

  function returnFromDrill() {
    if (!state.drillReturn) return;
    const prev = state.drillReturn;
    state.drillReturn = null;
    state.preset = prev.preset;
    state.from = prev.from;
    state.to = prev.to;
    state.granularity = prev.granularity;
    loadData();
  }

  function resetFilters() {
    state.drillReturn = null;
    state.granularity = "auto";
    state.preset = "all";
    state.from = "";
    state.to = "";
    state.model = "";
    state.role = "";
    state.showAllRoles = false;
    loadData();
  }

  function close() {
    resizeObserver.disconnect();
    activeUsageDialog = null;
    if (dialog.open) dialog.close();
    dialog.remove();
    (opener?.isConnected ? opener : document.getElementById("btnUsage"))?.focus();
  }

  const resizeObserver = new ResizeObserver(() => {
    const chartBox = content.querySelector('[data-u="chartBox"]');
    if (chartBox && activeSeries().length) {
      const w = Math.floor(chartBox.clientWidth);
      if (w > 0 && Math.abs(w - lastChartWidth) > 8) renderChartOnly();
    }
  });
  resizeObserver.observe(dialog);

  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    close();
  });

  dialog.addEventListener("click", (e) => {
    const action = e.target.closest("[data-u-action]")?.dataset.uAction;
    if (action === "close") return close();
    if (action === "refresh") return loadData();
    if (action === "reset") return resetFilters();
    if (action === "drillBack") return returnFromDrill();
    if (action === "toggleRoles") {
      state.showAllRoles = !state.showAllRoles;
      return render();
    }

    const preset = e.target.closest("[data-preset]")?.dataset.preset;
    if (preset) return applyPreset(preset);

    const gran = e.target.closest("[data-granularity]")?.dataset.granularity;
    if (gran && gran !== effectiveGranularity()) {
      state.granularity = gran;
      return loadData();
    }

    const metric = e.target.closest("[data-metric]")?.dataset.metric;
    if (metric && metric !== state.metric) {
      state.metric = metric;
      return renderChartOnly();
    }

    const drillDate = e.target.closest("[data-bar-date]")?.dataset.barDate;
    if (drillDate) return drillIntoDate(drillDate);

    const modelKey = e.target.closest("[data-select-model]")?.dataset.selectModel;
    if (modelKey) {
      state.model = state.model === modelKey ? "" : modelKey;
      return loadData();
    }

    const roleId = e.target.closest("[data-select-role]")?.dataset.selectRole;
    if (roleId) {
      state.role = state.role === roleId ? "" : roleId;
      return loadData();
    }
  });

  fromInput.addEventListener("change", () => {
    state.drillReturn = null;
    state.granularity = "auto";
    state.preset = "custom";
    state.from = fromInput.value;
    loadData();
  });
  toInput.addEventListener("change", () => {
    state.drillReturn = null;
    state.granularity = "auto";
    state.preset = "custom";
    state.to = toInput.value;
    loadData();
  });
  modelSelect.addEventListener("change", () => {
    state.model = modelSelect.value;
    loadData();
  });
  roleSelect.addEventListener("change", () => {
    state.role = roleSelect.value;
    loadData();
  });

  content.addEventListener("pointermove", (e) => {
    const grp = e.target.closest(".usage-day-group");
    const items = activeSeries();
    if (!grp || !items.length) return hideTooltip();
    const idx = Number(grp.dataset.barIndex);
    showTooltip(e, items[idx]);
  });
  content.addEventListener("pointerleave", hideTooltip);

  dialog.showModal();
  loadData();
}
