import { performance } from "node:perf_hooks";
import { normalizeUsageModel } from "../shared/usage-model.mjs";

export const DEFAULT_USAGE_TIMEZONE = "Asia/Shanghai";
export const DEFAULT_USAGE_UTC_OFFSET = "+08:00";
export const USAGE_AUTO_HOURLY_MAX_DAYS = 3;
export const USAGE_HOURLY_MAX_DAYS = 14;
export const USAGE_DAILY_MAX_DAYS = 366;
export const USAGE_ROLLUP_SCHEMA_VERSION = 1;

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const VALID_GRANULARITIES = new Set(["auto", "hour", "day"]);
const dateFormatters = new Map();
const hourFormatters = new Map();

const RUN_SELECT_COLUMNS = `
  rowid, id, role_id, session_id, runtime, model, status,
  input_tokens, cache_read_tokens, output_tokens, token_accounting,
  duration_ms, started_at
`;

function getDateFormatter(timeZone) {
  let fmt = dateFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dateFormatters.set(timeZone, fmt);
  }
  return fmt;
}

function getHourFormatter(timeZone) {
  let fmt = hourFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    });
    hourFormatters.set(timeZone, fmt);
  }
  return fmt;
}

export function toUsageDateKey(iso, timeZone = DEFAULT_USAGE_TIMEZONE) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  if (timeZone === DEFAULT_USAGE_TIMEZONE) {
    return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
  }
  return getDateFormatter(timeZone).format(new Date(ms));
}

export function toUsageHourKey(iso, timeZone = DEFAULT_USAGE_TIMEZONE) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  if (timeZone === DEFAULT_USAGE_TIMEZONE) {
    return `${new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 13).replace("T", " ")}:00`;
  }
  const parts = getHourFormatter(timeZone).formatToParts(new Date(ms));
  const map = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const hour = map.hour === "24" ? "00" : map.hour;
  return `${map.year}-${map.month}-${map.day} ${hour}:00`;
}

function parseBound(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (DATE_KEY_RE.test(value)) {
    const check = new Date(`${value}T00:00:00Z`);
    if (!Number.isFinite(check.getTime()) || check.toISOString().slice(0, 10) !== value) {
      return { invalid: true, raw: value };
    }
    return { kind: "date", value };
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return { invalid: true, raw: value };
  return { kind: "ts", ms, raw: value };
}

function makeHttpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseGranularity(raw) {
  const value = String(raw || "auto").trim().toLowerCase() || "auto";
  if (!VALID_GRANULARITIES.has(value)) {
    throw makeHttpError(`无效的时间粒度 granularity: ${value}（仅支持 auto / hour / day）`, 400);
  }
  return value;
}

function parseUsageQueryOptions(options = {}) {
  const timeZone = options.timeZone || DEFAULT_USAGE_TIMEZONE;
  const fromBound = parseBound(options.from);
  const toBound = parseBound(options.to);
  if (fromBound?.invalid) throw makeHttpError(`无效的起始日期 from: ${fromBound.raw}`, 400);
  if (toBound?.invalid) throw makeHttpError(`无效的结束日期 to: ${toBound.raw}`, 400);
  const requestedGranularity = parseGranularity(options.granularity);
  const filterModel = String(options.model || "").trim() ? normalizeUsageModel(options.model).key : null;
  const filterRole = String(options.role || "").trim() || null;
  const roleList = Array.isArray(options.roles) ? options.roles : [];
  const roleInfoMap = new Map(
    roleList.map((r) => [
      r.id,
      {
        id: r.id,
        name: r.name || r.id,
        title: r.title || "",
        tier: r.tier ?? 3,
        active: r.temporary !== true && r.enabled !== false,
        temporary: r.temporary === true,
      },
    ])
  );
  return { timeZone, fromBound, toBound, requestedGranularity, filterModel, filterRole, roleInfoMap };
}

function addDays(dateKey, days) {
  const d = new Date(`${dateKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function diffDaysInclusive(startDate, endDate) {
  const s = Date.parse(`${startDate}T00:00:00Z`);
  const e = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return 0;
  return Math.floor((e - s) / 86_400_000) + 1;
}

function listDateKeys(minDate, maxDate, maxSpan = USAGE_DAILY_MAX_DAYS) {
  if (!minDate || !maxDate || minDate > maxDate) return [];
  const floorStart = addDays(maxDate, -(maxSpan - 1));
  const out = [];
  let cursor = minDate < floorStart ? floorStart : minDate;
  while (cursor <= maxDate) {
    out.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return out;
}

function listHourKeys(minDate, maxDate, maxDays = USAGE_HOURLY_MAX_DAYS) {
  if (!minDate || !maxDate || minDate > maxDate) return { keys: [], truncated: false, start: null, end: maxDate || null };
  const floorStart = addDays(maxDate, -(maxDays - 1));
  const truncated = minDate < floorStart;
  const start = truncated ? floorStart : minDate;
  const keys = [];
  let cursor = start;
  while (cursor <= maxDate) {
    for (let h = 0; h < 24; h += 1) {
      keys.push({
        bucket: `${cursor} ${String(h).padStart(2, "0")}:00`,
        date: cursor,
        hour: h,
      });
    }
    cursor = addDays(cursor, 1);
  }
  return { keys, truncated, start, end: maxDate };
}

function makeBucket() {
  return {
    runs: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    durationMs: 0,
    cacheCoveredRuns: 0,
    cacheNumerator: 0,
    cacheDenominator: 0,
    legacyEstimatedRuns: 0,
  };
}

function addToBucket(bucket, entry) {
  bucket.runs += 1;
  bucket.uncachedInputTokens += entry.uncachedInputTokens;
  bucket.cacheReadTokens += entry.cacheReadTokens;
  bucket.outputTokens += entry.outputTokens;
  bucket.durationMs += entry.durationMs;
  if (entry.cacheKnown) {
    bucket.cacheCoveredRuns += 1;
    bucket.cacheNumerator += entry.cacheReadTokens;
    bucket.cacheDenominator += entry.uncachedInputTokens + entry.cacheReadTokens;
  }
  if (entry.isLegacyEstimate) {
    bucket.legacyEstimatedRuns += 1;
  }
}

function addRollupRowToBucket(bucket, row) {
  bucket.runs += Number(row.runs || 0);
  bucket.uncachedInputTokens += Number(row.uncached_input_tokens || 0);
  bucket.cacheReadTokens += Number(row.cache_read_tokens || 0);
  bucket.outputTokens += Number(row.output_tokens || 0);
  bucket.durationMs += Number(row.duration_ms || 0);
  bucket.cacheCoveredRuns += Number(row.cache_covered_runs || 0);
  bucket.cacheNumerator += Number(row.cache_numerator || 0);
  bucket.cacheDenominator += Number(row.cache_denominator || 0);
  bucket.legacyEstimatedRuns += Number(row.legacy_estimated_runs || 0);
}

function finalizeBucket(bucket) {
  const totalTokens = bucket.uncachedInputTokens + bucket.cacheReadTokens + bucket.outputTokens;
  return {
    runs: bucket.runs,
    uncachedInputTokens: bucket.uncachedInputTokens,
    cacheReadTokens: bucket.cacheReadTokens,
    outputTokens: bucket.outputTokens,
    totalTokens,
    durationMs: bucket.durationMs,
    avgDurationMs: bucket.runs > 0 ? Math.round(bucket.durationMs / bucket.runs) : 0,
    cacheCoveredRuns: bucket.cacheCoveredRuns,
    cacheHitRate: bucket.cacheDenominator > 0 ? bucket.cacheNumerator / bucket.cacheDenominator : null,
    legacyEstimatedRuns: bucket.legacyEstimatedRuns,
  };
}

function safeNonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function safeJsonArray(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Deduplicate runs BEFORE applying any date/model/role filter so cumulative Codex
 * baselines never break across filter boundaries. Accepts optional `initialState`
 * so incremental rollup sync reuses the exact same accounting logic.
 */
export function computeRunDeltas(rows, { timeZone = DEFAULT_USAGE_TIMEZONE, initialState = null } = {}) {
  const lastBySession = initialState?.lastBySession ? new Map(initialState.lastBySession) : new Map();
  const legacyChainsByKey = initialState?.legacyChainsByKey ? new Map(initialState.legacyChainsByKey) : new Map();
  let legacyChainSeq = initialState?.legacyChainSeq ?? 0;
  let legacyEstimatedRuns = initialState?.legacyEstimatedRuns ?? 0;
  let legacyWindowEnd = initialState?.legacyWindowEnd ?? null;
  let codexSessionResetCount = initialState?.codexSessionResetCount ?? 0;
  let naiveTotalInputTokens = initialState?.naiveTotalInputTokens ?? 0;
  let naiveTotalOutputTokens = initialState?.naiveTotalOutputTokens ?? 0;
  const touchedSessions = new Set();
  const touchedLegacyKeys = new Set();

  const entries = [];
  for (const row of rows) {
    const runtime = String(row.runtime || "").trim();
    const isCumulativeCodex = runtime === "codex" && row.token_accounting === "cumulative";
    const curIn = safeNonNeg(row.input_tokens);
    const curOut = safeNonNeg(row.output_tokens);
    const hasCache = row.cache_read_tokens != null && Number.isFinite(Number(row.cache_read_tokens));
    const curCache = hasCache ? safeNonNeg(row.cache_read_tokens) : 0;
    const durationMs = safeNonNeg(row.duration_ms);
    const startedMs = Date.parse(row.started_at);
    const dateKey = Number.isFinite(startedMs) ? toUsageDateKey(row.started_at, timeZone) : null;
    const hourKey = Number.isFinite(startedMs) ? toUsageHourKey(row.started_at, timeZone) : null;
    const modelInfo = normalizeUsageModel(row.model);
    const roleId = String(row.role_id || "").trim() || "unknown";

    naiveTotalInputTokens += curIn;
    naiveTotalOutputTokens += curOut;

    let uncachedInputTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let cacheKnown = false;
    let isLegacyEstimate = false;
    let legacyChainId = null;

    if (!isCumulativeCodex) {
      if (runtime === "codex") {
        // Codex delta rows keep subset semantics: cache_read_tokens is a subset of input_tokens.
        cacheReadTokens = hasCache ? Math.min(curIn, curCache) : 0;
        uncachedInputTokens = hasCache ? Math.max(0, curIn - cacheReadTokens) : curIn;
      } else {
        // Other delta runtimes (antigravity-cli, pi, ...): cache_read_tokens is SEPARATE from input_tokens.
        uncachedInputTokens = curIn;
        cacheReadTokens = hasCache ? curCache : 0;
      }
      outputTokens = curOut;
      cacheKnown = hasCache;
    } else if (curIn > 0 || curOut > 0) {
      const sid = String(row.session_id || "").trim();
      let dIn = 0;
      let dOut = 0;
      let dCache = 0;

      if (sid) {
        const prev = lastBySession.get(sid);
        const reset = !prev || curIn < prev.in || curOut < prev.out;
        if (reset) {
          if (prev) codexSessionResetCount += 1;
          dIn = curIn;
          dOut = curOut;
          if (hasCache) {
            dCache = curCache;
            cacheKnown = true;
          }
          lastBySession.set(sid, { in: curIn, out: curOut, cache: hasCache ? curCache : null });
        } else {
          dIn = curIn - prev.in;
          dOut = curOut - prev.out;
          if (hasCache && prev.cache != null) {
            dCache = Math.max(0, curCache - prev.cache);
            cacheKnown = true;
          }
          lastBySession.set(sid, {
            in: curIn,
            out: curOut,
            cache: hasCache ? curCache : null,
          });
        }
        touchedSessions.add(sid);
      } else {
        // Legacy Codex rows without session_id: greedy monotonic chain matching within (role_id, model).
        isLegacyEstimate = true;
        legacyEstimatedRuns += 1;
        if (dateKey && (!legacyWindowEnd || dateKey > legacyWindowEnd)) legacyWindowEnd = dateKey;

        const key = `${roleId}\0${String(row.model || "").trim()}`;
        let chains = legacyChainsByKey.get(key);
        if (!chains) {
          chains = [];
          legacyChainsByKey.set(key, chains);
        }
        let best = null;
        for (const c of chains) {
          if (c.in <= curIn && c.out <= curOut) {
            if (!best || c.in > best.in || (c.in === best.in && c.out > best.out)) best = c;
          }
        }
        if (best) {
          dIn = curIn - best.in;
          dOut = curOut - best.out;
          if (hasCache && best.cache != null) {
            dCache = Math.max(0, curCache - best.cache);
            cacheKnown = true;
          }
          best.in = curIn;
          best.out = curOut;
          best.cache = hasCache ? curCache : null;
          legacyChainId = best.chainId;
        } else {
          legacyChainSeq += 1;
          legacyChainId = legacyChainSeq;
          dIn = curIn;
          dOut = curOut;
          if (hasCache) {
            dCache = curCache;
            cacheKnown = true;
          }
          chains.push({ in: curIn, out: curOut, cache: hasCache ? curCache : null, chainId: legacyChainId });
        }
        touchedLegacyKeys.add(key);
      }

      // Codex subset semantics: cache_read_tokens is a subset of input_tokens.
      cacheReadTokens = cacheKnown ? Math.min(dIn, dCache) : 0;
      uncachedInputTokens = cacheKnown ? Math.max(0, dIn - cacheReadTokens) : dIn;
      outputTokens = dOut;
    }

    entries.push({
      rowid: row.rowid,
      id: row.id,
      roleId,
      runtime,
      modelKey: modelInfo.key,
      modelLabel: modelInfo.label,
      rawModel: modelInfo.raw,
      startedAt: row.started_at || "",
      startedMs: Number.isFinite(startedMs) ? startedMs : null,
      dateKey,
      hourKey,
      durationMs,
      uncachedInputTokens,
      cacheReadTokens,
      outputTokens,
      totalTokens: uncachedInputTokens + cacheReadTokens + outputTokens,
      cacheKnown,
      isLegacyEstimate,
      legacyChainId,
    });
  }

  return {
    entries,
    totalSourceRuns: rows.length,
    totalLegacyEstimatedRuns: legacyEstimatedRuns,
    totalLegacyEstimatedChains: legacyChainSeq,
    legacyWindowEnd,
    codexSessionResetCount,
    naiveTotalInputTokens,
    naiveTotalOutputTokens,
    state: {
      lastBySession,
      legacyChainsByKey,
      legacyChainSeq,
      legacyEstimatedRuns,
      legacyWindowEnd,
      codexSessionResetCount,
      naiveTotalInputTokens,
      naiveTotalOutputTokens,
      touchedSessions,
      touchedLegacyKeys,
    },
  };
}

function resolveEffectiveGranularity(requestedGranularity, seriesStart, seriesEnd) {
  if (requestedGranularity === "hour" || requestedGranularity === "day") return requestedGranularity;
  if (seriesStart && seriesEnd && seriesStart <= seriesEnd) {
    return diffDaysInclusive(seriesStart, seriesEnd) <= USAGE_AUTO_HOURLY_MAX_DAYS ? "hour" : "day";
  }
  return "day";
}

function buildDailySeries(dailyMap, seriesStart, seriesEnd, hasData) {
  if (!seriesStart || !seriesEnd || seriesStart > seriesEnd || !hasData) {
    return { items: [], truncated: false, start: null, end: null };
  }
  const floorStart = addDays(seriesEnd, -(USAGE_DAILY_MAX_DAYS - 1));
  const truncated = seriesStart < floorStart;
  const keys = listDateKeys(seriesStart, seriesEnd, USAGE_DAILY_MAX_DAYS);
  const items = keys.map((date) => ({
    bucket: date,
    date,
    rangeLabel: date,
    ...finalizeBucket(dailyMap.get(date) || makeBucket()),
  }));
  return { items, truncated, start: keys[0] || null, end: keys.at(-1) || null };
}

function buildHourlySeries(hourlyMap, seriesStart, seriesEnd, hasData) {
  if (!seriesStart || !seriesEnd || seriesStart > seriesEnd || !hasData) {
    return { items: [], truncated: false, start: null, end: null };
  }
  const { keys, truncated, start, end } = listHourKeys(seriesStart, seriesEnd, USAGE_HOURLY_MAX_DAYS);
  const items = keys.map(({ bucket, date, hour }) => {
    const hh = String(hour).padStart(2, "0");
    return {
      bucket,
      date,
      hour,
      label: `${hh}:00`,
      rangeLabel: `${date} ${hh}:00 ~ ${hh}:59`,
      ...finalizeBucket(hourlyMap.get(bucket) || makeBucket()),
    };
  });
  return { items, truncated, start, end };
}

function formatSeriesPayload({
  parsed,
  minDate,
  maxDate,
  summaryBucket,
  dailyMap,
  hourlyMap,
  modelMap,
  roleMap,
  allModels,
  allRoles,
  filteredLegacyChainsCount,
  metaStats,
  cacheMode,
  startedPerfMs,
}) {
  const { timeZone, fromBound, toBound, requestedGranularity } = parsed;
  const summaryCore = finalizeBucket(summaryBucket);
  const grandTotal = summaryCore.totalTokens;

  const filteredDates = [...dailyMap.keys()].sort();
  let seriesStart = fromBound?.kind === "date" ? fromBound.value : filteredDates[0] || null;
  let seriesEnd = toBound?.kind === "date" ? toBound.value : filteredDates.at(-1) || null;
  if (seriesStart && !seriesEnd) seriesEnd = filteredDates.at(-1) || seriesStart;
  if (!seriesStart && seriesEnd) seriesStart = filteredDates[0] || seriesEnd;

  const hasData = filteredDates.length > 0;
  const effectiveGranularity = resolveEffectiveGranularity(requestedGranularity, seriesStart, seriesEnd);
  const dailyResult = buildDailySeries(dailyMap, seriesStart, seriesEnd, hasData);
  const hourlyResult =
    effectiveGranularity === "hour"
      ? buildHourlySeries(hourlyMap, seriesStart, seriesEnd, hasData)
      : { items: [], truncated: false, start: null, end: null };

  const activeSeriesResult = effectiveGranularity === "hour" ? hourlyResult : dailyResult;
  const seriesNote =
    effectiveGranularity === "hour" && hourlyResult.truncated
      ? `按小时视图最多连续展示 ${USAGE_HOURLY_MAX_DAYS} 天（${USAGE_HOURLY_MAX_DAYS * 24} 小时），当前已截取最近 ${USAGE_HOURLY_MAX_DAYS} 天：${hourlyResult.start} ~ ${hourlyResult.end}`
      : effectiveGranularity === "day" && dailyResult.truncated
        ? `按天视图最多连续展示 ${USAGE_DAILY_MAX_DAYS} 天，当前已截取最近 ${USAGE_DAILY_MAX_DAYS} 天：${dailyResult.start} ~ ${dailyResult.end}`
        : null;

  const byModel = [...modelMap.values()]
    .map((m) => {
      const core = finalizeBucket(m.bucket);
      return {
        key: m.key,
        label: m.label,
        variants: [...m.variants].sort(),
        runtimes: [...m.runtimes].sort(),
        roleCount: m.roles.size,
        share: grandTotal > 0 ? core.totalTokens / grandTotal : 0,
        ...core,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.key.localeCompare(b.key));

  const byRole = [...roleMap.values()]
    .map((r) => {
      const core = finalizeBucket(r.bucket);
      const topModelEntry =
        [...r.models.values()].sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.key.localeCompare(b.key))[0] || null;
      return {
        id: r.id,
        name: r.name,
        title: r.title,
        tier: r.tier,
        active: r.active,
        share: grandTotal > 0 ? core.totalTokens / grandTotal : 0,
        topModel: topModelEntry ? { key: topModelEntry.key, label: topModelEntry.label } : null,
        ...core,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.id.localeCompare(b.id));

  const optionModels = [...allModels.values()].sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.key.localeCompare(b.key));
  const optionRoles = [...allRoles.values()].sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.id.localeCompare(b.id));

  return {
    timezone: timeZone,
    utcOffset: timeZone === DEFAULT_USAGE_TIMEZONE ? DEFAULT_USAGE_UTC_OFFSET : null,
    granularity: effectiveGranularity,
    requestedGranularity,
    appliedFilters: {
      from: fromBound ? (fromBound.kind === "date" ? fromBound.value : fromBound.raw) : null,
      to: toBound ? (toBound.kind === "date" ? toBound.value : toBound.raw) : null,
      model: parsed.filterModel,
      role: parsed.filterRole,
      granularity: requestedGranularity,
    },
    dateRange: { min: minDate, max: maxDate },
    summary: {
      ...summaryCore,
      modelCount: byModel.length,
      roleCount: byRole.length,
    },
    series: activeSeriesResult.items,
    hourly: hourlyResult.items,
    daily: dailyResult.items,
    byModel,
    byRole,
    options: {
      models: optionModels,
      roles: optionRoles,
    },
    meta: {
      accounting: "codex-cumulative-dedup-and-delta",
      granularity: effectiveGranularity,
      requestedGranularity,
      seriesTruncated: activeSeriesResult.truncated,
      seriesMaxDays: effectiveGranularity === "hour" ? USAGE_HOURLY_MAX_DAYS : USAGE_DAILY_MAX_DAYS,
      seriesMaxBuckets: effectiveGranularity === "hour" ? USAGE_HOURLY_MAX_DAYS * 24 : USAGE_DAILY_MAX_DAYS,
      seriesWindowStart: activeSeriesResult.start,
      seriesWindowEnd: activeSeriesResult.end,
      seriesNote,
      timezoneNote: `日期边界按 ${timeZone}${timeZone === DEFAULT_USAGE_TIMEZONE ? " (UTC+8)" : ""} 划分`,
      totalSourceRuns: metaStats.totalSourceRuns,
      legacyEstimatedRuns: summaryBucket.legacyEstimatedRuns,
      legacyEstimatedChains: filteredLegacyChainsCount,
      totalLegacyEstimatedRuns: metaStats.totalLegacyEstimatedRuns,
      totalLegacyEstimatedChains: metaStats.totalLegacyEstimatedChains,
      legacyWindowEnd: metaStats.legacyWindowEnd,
      codexSessionResetCount: metaStats.codexSessionResetCount,
      naiveTotalInputTokens: metaStats.naiveTotalInputTokens,
      naiveTotalOutputTokens: metaStats.naiveTotalOutputTokens,
      cacheMode,
      queryMs: Number((performance.now() - startedPerfMs).toFixed(3)),
      generatedAt: new Date().toISOString(),
    },
  };
}

function aggregateEntriesInMemory(entries, parsed, metaStats, cacheMode, startedPerfMs) {
  const { fromBound, toBound, filterModel, filterRole, roleInfoMap } = parsed;
  const allModels = new Map();
  const allRoles = new Map();
  let minDate = null;
  let maxDate = null;

  const summaryBucket = makeBucket();
  const dailyMap = new Map();
  const hourlyMap = new Map();
  const modelMap = new Map();
  const roleMap = new Map();
  const filteredChains = new Set();

  for (const e of entries) {
    if (e.dateKey) {
      if (!minDate || e.dateKey < minDate) minDate = e.dateKey;
      if (!maxDate || e.dateKey > maxDate) maxDate = e.dateKey;
    }

    let optModel = allModels.get(e.modelKey);
    if (!optModel) {
      optModel = { key: e.modelKey, label: e.modelLabel, runs: 0, totalTokens: 0 };
      allModels.set(e.modelKey, optModel);
    }
    optModel.runs += 1;
    optModel.totalTokens += e.totalTokens;

    let optRole = allRoles.get(e.roleId);
    if (!optRole) {
      const info = roleInfoMap.get(e.roleId);
      optRole = {
        id: e.roleId,
        name: info?.name || e.roleId,
        title: info?.title || "",
        tier: info?.tier ?? 3,
        active: info ? info.active : false,
        runs: 0,
        totalTokens: 0,
      };
      allRoles.set(e.roleId, optRole);
    }
    optRole.runs += 1;
    optRole.totalTokens += e.totalTokens;

    if (filterModel && e.modelKey !== filterModel) continue;
    if (filterRole && e.roleId !== filterRole) continue;
    if (fromBound) {
      if (fromBound.kind === "date") {
        if (!e.dateKey || e.dateKey < fromBound.value) continue;
      } else if (e.startedMs == null || e.startedMs < fromBound.ms) {
        continue;
      }
    }
    if (toBound) {
      if (toBound.kind === "date") {
        if (!e.dateKey || e.dateKey > toBound.value) continue;
      } else if (e.startedMs == null || e.startedMs > toBound.ms) {
        continue;
      }
    }

    addToBucket(summaryBucket, e);
    if (e.legacyChainId != null) filteredChains.add(e.legacyChainId);

    if (e.dateKey) {
      let dBucket = dailyMap.get(e.dateKey);
      if (!dBucket) {
        dBucket = makeBucket();
        dailyMap.set(e.dateKey, dBucket);
      }
      addToBucket(dBucket, e);
    }
    if (e.hourKey) {
      let hBucket = hourlyMap.get(e.hourKey);
      if (!hBucket) {
        hBucket = makeBucket();
        hourlyMap.set(e.hourKey, hBucket);
      }
      addToBucket(hBucket, e);
    }

    let mAgg = modelMap.get(e.modelKey);
    if (!mAgg) {
      mAgg = {
        key: e.modelKey,
        label: e.modelLabel,
        variants: new Set(),
        runtimes: new Set(),
        roles: new Set(),
        bucket: makeBucket(),
      };
      modelMap.set(e.modelKey, mAgg);
    }
    mAgg.variants.add(e.rawModel);
    if (e.runtime) mAgg.runtimes.add(e.runtime);
    mAgg.roles.add(e.roleId);
    addToBucket(mAgg.bucket, e);

    let rAgg = roleMap.get(e.roleId);
    if (!rAgg) {
      const info = roleInfoMap.get(e.roleId);
      rAgg = {
        id: e.roleId,
        name: info?.name || e.roleId,
        title: info?.title || "",
        tier: info?.tier ?? 3,
        active: info ? info.active : false,
        bucket: makeBucket(),
        models: new Map(),
      };
      roleMap.set(e.roleId, rAgg);
    }
    addToBucket(rAgg.bucket, e);
    const prevModelAgg = rAgg.models.get(e.modelKey) || { key: e.modelKey, label: e.modelLabel, runs: 0, totalTokens: 0 };
    prevModelAgg.runs += 1;
    prevModelAgg.totalTokens += e.totalTokens;
    rAgg.models.set(e.modelKey, prevModelAgg);
  }

  return formatSeriesPayload({
    parsed,
    minDate,
    maxDate,
    summaryBucket,
    dailyMap,
    hourlyMap,
    modelMap,
    roleMap,
    allModels,
    allRoles,
    filteredLegacyChainsCount: filteredChains.size,
    metaStats,
    cacheMode,
    startedPerfMs,
  });
}

export function aggregateUsage(rows, options = {}) {
  const startedPerfMs = performance.now();
  const parsed = parseUsageQueryOptions(options);
  const computed = computeRunDeltas(rows, { timeZone: parsed.timeZone });
  return aggregateEntriesInMemory(computed.entries, parsed, computed, "direct", startedPerfMs);
}

// --- SQLite Incremental Materialized Pre-Aggregation ---

export function ensureUsageRollupSchema(sqliteDb) {
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS usage_rollup_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      schema_version INTEGER NOT NULL,
      timezone TEXT NOT NULL,
      watermark_started_at TEXT,
      watermark_rowid INTEGER,
      watermark_run_id TEXT,
      legacy_chain_seq INTEGER NOT NULL DEFAULT 0,
      total_source_runs INTEGER NOT NULL DEFAULT 0,
      total_legacy_estimated_runs INTEGER NOT NULL DEFAULT 0,
      total_legacy_estimated_chains INTEGER NOT NULL DEFAULT 0,
      legacy_window_end TEXT,
      codex_session_reset_count INTEGER NOT NULL DEFAULT 0,
      naive_total_input_tokens INTEGER NOT NULL DEFAULT 0,
      naive_total_output_tokens INTEGER NOT NULL DEFAULT 0,
      min_date_cst TEXT,
      max_date_cst TEXT,
      dirty_rebuild INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS usage_codex_state (
      kind TEXT NOT NULL,
      state_key TEXT NOT NULL,
      state_json TEXT NOT NULL,
      PRIMARY KEY (kind, state_key)
    );

    CREATE TABLE IF NOT EXISTS usage_run_deltas (
      run_rowid INTEGER PRIMARY KEY,
      run_id TEXT NOT NULL UNIQUE,
      started_at TEXT NOT NULL,
      started_ms INTEGER,
      date_cst TEXT NOT NULL,
      hour_cst TEXT NOT NULL,
      role_id TEXT NOT NULL,
      runtime TEXT NOT NULL,
      model_key TEXT NOT NULL,
      model_label TEXT NOT NULL,
      raw_model TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      uncached_input_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL,
      cache_known INTEGER NOT NULL,
      is_legacy_estimate INTEGER NOT NULL,
      legacy_chain_id INTEGER
    );

    CREATE TABLE IF NOT EXISTS usage_hourly_rollup (
      hour_cst TEXT NOT NULL,
      date_cst TEXT NOT NULL,
      model_key TEXT NOT NULL,
      model_label TEXT NOT NULL,
      role_id TEXT NOT NULL,
      runs INTEGER NOT NULL DEFAULT 0,
      uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      cache_covered_runs INTEGER NOT NULL DEFAULT 0,
      cache_numerator INTEGER NOT NULL DEFAULT 0,
      cache_denominator INTEGER NOT NULL DEFAULT 0,
      legacy_estimated_runs INTEGER NOT NULL DEFAULT 0,
      variants_json TEXT NOT NULL DEFAULT '[]',
      runtimes_json TEXT NOT NULL DEFAULT '[]',
      legacy_chain_ids_json TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (hour_cst, model_key, role_id)
    );

    CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at);
    CREATE INDEX IF NOT EXISTS idx_runs_running_started_at ON runs(started_at) WHERE status = 'running';
    CREATE INDEX IF NOT EXISTS idx_usage_deltas_date_cst ON usage_run_deltas(date_cst);
    CREATE INDEX IF NOT EXISTS idx_usage_hourly_date_cst ON usage_hourly_rollup(date_cst, model_key, role_id);
    CREATE INDEX IF NOT EXISTS idx_usage_hourly_model ON usage_hourly_rollup(model_key, date_cst);
    CREATE INDEX IF NOT EXISTS idx_usage_hourly_role ON usage_hourly_rollup(role_id, date_cst);

    CREATE TRIGGER IF NOT EXISTS trg_runs_usage_ai
    AFTER INSERT ON runs
    WHEN EXISTS (
      SELECT 1 FROM usage_rollup_meta
      WHERE id = 1 AND watermark_started_at IS NOT NULL AND dirty_rebuild = 0
        AND (NEW.started_at < watermark_started_at OR (NEW.started_at = watermark_started_at AND NEW.rowid <= watermark_rowid))
    )
    BEGIN
      UPDATE usage_rollup_meta SET dirty_rebuild = 1 WHERE id = 1;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_runs_usage_au
    AFTER UPDATE OF role_id, session_id, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at ON runs
    WHEN EXISTS (
      SELECT 1 FROM usage_rollup_meta
      WHERE id = 1 AND watermark_started_at IS NOT NULL AND dirty_rebuild = 0
        AND (
          OLD.started_at < watermark_started_at
          OR (OLD.started_at = watermark_started_at AND OLD.rowid <= watermark_rowid)
          OR NEW.started_at < watermark_started_at
          OR (NEW.started_at = watermark_started_at AND NEW.rowid <= watermark_rowid)
        )
    )
    BEGIN
      UPDATE usage_rollup_meta SET dirty_rebuild = 1 WHERE id = 1;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_runs_usage_ad
    AFTER DELETE ON runs
    WHEN EXISTS (
      SELECT 1 FROM usage_rollup_meta
      WHERE id = 1 AND watermark_started_at IS NOT NULL AND dirty_rebuild = 0
        AND (OLD.started_at < watermark_started_at OR (OLD.started_at = watermark_started_at AND OLD.rowid <= watermark_rowid))
    )
    BEGIN
      UPDATE usage_rollup_meta SET dirty_rebuild = 1 WHERE id = 1;
    END;
  `);
}

function compareCursor(aTs, aRowid, bTs, bRowid) {
  if (aTs < bTs) return -1;
  if (aTs > bTs) return 1;
  if (aRowid < bRowid) return -1;
  if (aRowid > bRowid) return 1;
  return 0;
}

function readCodexStateForRows(sqliteDb, rows, meta) {
  const sessionIds = new Set();
  const legacyKeys = new Set();
  for (const row of rows) {
    if (String(row.runtime || "").trim() === "codex" && row.token_accounting === "cumulative") {
      const sid = String(row.session_id || "").trim();
      if (sid) {
        sessionIds.add(sid);
      } else {
        const roleId = String(row.role_id || "").trim() || "unknown";
        legacyKeys.add(`${roleId}\0${String(row.model || "").trim()}`);
      }
    }
  }

  const lastBySession = new Map();
  const legacyChainsByKey = new Map();
  const getStateStmt = sqliteDb.prepare("SELECT state_json FROM usage_codex_state WHERE kind = ? AND state_key = ?");

  for (const sid of sessionIds) {
    const rec = getStateStmt.get("session", sid);
    if (rec) {
      const parsed = JSON.parse(rec.state_json);
      lastBySession.set(sid, { in: parsed.in, out: parsed.out, cache: parsed.cache ?? null });
    }
  }
  for (const key of legacyKeys) {
    const rec = getStateStmt.get("legacy", key);
    if (rec) {
      const chains = JSON.parse(rec.state_json);
      legacyChainsByKey.set(key, chains.map((c) => ({ ...c })));
    }
  }

  return {
    lastBySession,
    legacyChainsByKey,
    legacyChainSeq: meta ? Number(meta.legacy_chain_seq || 0) : 0,
    legacyEstimatedRuns: meta ? Number(meta.total_legacy_estimated_runs || 0) : 0,
    legacyWindowEnd: meta?.legacy_window_end || null,
    codexSessionResetCount: meta ? Number(meta.codex_session_reset_count || 0) : 0,
    naiveTotalInputTokens: meta ? Number(meta.naive_total_input_tokens || 0) : 0,
    naiveTotalOutputTokens: meta ? Number(meta.naive_total_output_tokens || 0) : 0,
  };
}

function persistSettledBatch(sqliteDb, meta, rows, computed) {
  const insertDelta = sqliteDb.prepare(`
    INSERT INTO usage_run_deltas (
      run_rowid, run_id, started_at, started_ms, date_cst, hour_cst,
      role_id, runtime, model_key, model_label, raw_model, duration_ms,
      uncached_input_tokens, cache_read_tokens, output_tokens, total_tokens,
      cache_known, is_legacy_estimate, legacy_chain_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const hourlyBatch = new Map();
  let minDate = meta?.min_date_cst || null;
  let maxDate = meta?.max_date_cst || null;

  for (const e of computed.entries) {
    const dateCst = e.dateKey || "";
    const hourCst = e.hourKey || "";
    if (dateCst) {
      if (!minDate || dateCst < minDate) minDate = dateCst;
      if (!maxDate || dateCst > maxDate) maxDate = dateCst;
    }

    insertDelta.run(
      e.rowid,
      e.id,
      e.startedAt,
      e.startedMs,
      dateCst,
      hourCst,
      e.roleId,
      e.runtime,
      e.modelKey,
      e.modelLabel,
      e.rawModel,
      e.durationMs,
      e.uncachedInputTokens,
      e.cacheReadTokens,
      e.outputTokens,
      e.totalTokens,
      e.cacheKnown ? 1 : 0,
      e.isLegacyEstimate ? 1 : 0,
      e.legacyChainId
    );

    const hKey = `${hourCst}\0${e.modelKey}\0${e.roleId}`;
    let agg = hourlyBatch.get(hKey);
    if (!agg) {
      agg = {
        hourCst,
        dateCst,
        modelKey: e.modelKey,
        modelLabel: e.modelLabel,
        roleId: e.roleId,
        bucket: makeBucket(),
        variants: new Set(),
        runtimes: new Set(),
        legacyChainIds: new Set(),
      };
      hourlyBatch.set(hKey, agg);
    }
    addToBucket(agg.bucket, e);
    agg.variants.add(e.rawModel);
    if (e.runtime) agg.runtimes.add(e.runtime);
    if (e.legacyChainId != null) agg.legacyChainIds.add(e.legacyChainId);
  }

  const getHourly = sqliteDb.prepare(
    `SELECT variants_json, runtimes_json, legacy_chain_ids_json FROM usage_hourly_rollup WHERE hour_cst = ? AND model_key = ? AND role_id = ?`
  );
  const upsertHourly = sqliteDb.prepare(`
    INSERT INTO usage_hourly_rollup (
      hour_cst, date_cst, model_key, model_label, role_id,
      runs, uncached_input_tokens, cache_read_tokens, output_tokens, total_tokens,
      duration_ms, cache_covered_runs, cache_numerator, cache_denominator,
      legacy_estimated_runs, variants_json, runtimes_json, legacy_chain_ids_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(hour_cst, model_key, role_id) DO UPDATE SET
      model_label = excluded.model_label,
      runs = usage_hourly_rollup.runs + excluded.runs,
      uncached_input_tokens = usage_hourly_rollup.uncached_input_tokens + excluded.uncached_input_tokens,
      cache_read_tokens = usage_hourly_rollup.cache_read_tokens + excluded.cache_read_tokens,
      output_tokens = usage_hourly_rollup.output_tokens + excluded.output_tokens,
      total_tokens = usage_hourly_rollup.total_tokens + excluded.total_tokens,
      duration_ms = usage_hourly_rollup.duration_ms + excluded.duration_ms,
      cache_covered_runs = usage_hourly_rollup.cache_covered_runs + excluded.cache_covered_runs,
      cache_numerator = usage_hourly_rollup.cache_numerator + excluded.cache_numerator,
      cache_denominator = usage_hourly_rollup.cache_denominator + excluded.cache_denominator,
      legacy_estimated_runs = usage_hourly_rollup.legacy_estimated_runs + excluded.legacy_estimated_runs,
      variants_json = excluded.variants_json,
      runtimes_json = excluded.runtimes_json,
      legacy_chain_ids_json = excluded.legacy_chain_ids_json
  `);

  for (const agg of hourlyBatch.values()) {
    const existing = meta?.watermark_started_at != null ? getHourly.get(agg.hourCst, agg.modelKey, agg.roleId) : null;
    if (existing) {
      for (const v of safeJsonArray(existing.variants_json)) agg.variants.add(v);
      for (const rt of safeJsonArray(existing.runtimes_json)) agg.runtimes.add(rt);
      for (const cid of safeJsonArray(existing.legacy_chain_ids_json)) agg.legacyChainIds.add(cid);
    }
    const totalTokens = agg.bucket.uncachedInputTokens + agg.bucket.cacheReadTokens + agg.bucket.outputTokens;
    upsertHourly.run(
      agg.hourCst,
      agg.dateCst,
      agg.modelKey,
      agg.modelLabel,
      agg.roleId,
      agg.bucket.runs,
      agg.bucket.uncachedInputTokens,
      agg.bucket.cacheReadTokens,
      agg.bucket.outputTokens,
      totalTokens,
      agg.bucket.durationMs,
      agg.bucket.cacheCoveredRuns,
      agg.bucket.cacheNumerator,
      agg.bucket.cacheDenominator,
      agg.bucket.legacyEstimatedRuns,
      JSON.stringify([...agg.variants]),
      JSON.stringify([...agg.runtimes]),
      JSON.stringify([...agg.legacyChainIds])
    );
  }

  const upsertState = sqliteDb.prepare(`
    INSERT INTO usage_codex_state (kind, state_key, state_json) VALUES (?, ?, ?)
    ON CONFLICT(kind, state_key) DO UPDATE SET state_json = excluded.state_json
  `);
  for (const sid of computed.state.touchedSessions) {
    upsertState.run("session", sid, JSON.stringify(computed.state.lastBySession.get(sid)));
  }
  for (const key of computed.state.touchedLegacyKeys) {
    upsertState.run("legacy", key, JSON.stringify(computed.state.legacyChainsByKey.get(key)));
  }

  const lastRow = rows.at(-1);
  const nextWatermarkTs = lastRow ? lastRow.started_at : meta?.watermark_started_at ?? null;
  const nextWatermarkRowid = lastRow ? lastRow.rowid : meta?.watermark_rowid ?? null;
  const nextWatermarkRunId = lastRow ? lastRow.id : meta?.watermark_run_id ?? null;
  const nextTotalSourceRuns = Number(meta?.total_source_runs || 0) + rows.length;

  sqliteDb.prepare(`
    INSERT INTO usage_rollup_meta (
      id, schema_version, timezone,
      watermark_started_at, watermark_rowid, watermark_run_id,
      legacy_chain_seq, total_source_runs, total_legacy_estimated_runs,
      total_legacy_estimated_chains, legacy_window_end, codex_session_reset_count,
      naive_total_input_tokens, naive_total_output_tokens,
      min_date_cst, max_date_cst, dirty_rebuild, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(id) DO UPDATE SET
      schema_version = excluded.schema_version,
      timezone = excluded.timezone,
      watermark_started_at = excluded.watermark_started_at,
      watermark_rowid = excluded.watermark_rowid,
      watermark_run_id = excluded.watermark_run_id,
      legacy_chain_seq = excluded.legacy_chain_seq,
      total_source_runs = excluded.total_source_runs,
      total_legacy_estimated_runs = excluded.total_legacy_estimated_runs,
      total_legacy_estimated_chains = excluded.total_legacy_estimated_chains,
      legacy_window_end = excluded.legacy_window_end,
      codex_session_reset_count = excluded.codex_session_reset_count,
      naive_total_input_tokens = excluded.naive_total_input_tokens,
      naive_total_output_tokens = excluded.naive_total_output_tokens,
      min_date_cst = excluded.min_date_cst,
      max_date_cst = excluded.max_date_cst,
      dirty_rebuild = 0,
      updated_at = excluded.updated_at
  `).run(
    USAGE_ROLLUP_SCHEMA_VERSION,
    DEFAULT_USAGE_TIMEZONE,
    nextWatermarkTs,
    nextWatermarkRowid,
    nextWatermarkRunId,
    computed.state.legacyChainSeq,
    nextTotalSourceRuns,
    computed.state.legacyEstimatedRuns,
    computed.state.legacyChainSeq,
    computed.state.legacyWindowEnd,
    computed.state.codexSessionResetCount,
    computed.state.naiveTotalInputTokens,
    computed.state.naiveTotalOutputTokens,
    minDate,
    maxDate,
    new Date().toISOString()
  );
}

function clearRollupTables(sqliteDb) {
  sqliteDb.exec(`
    DELETE FROM usage_hourly_rollup;
    DELETE FROM usage_run_deltas;
    DELETE FROM usage_codex_state;
    DELETE FROM usage_rollup_meta;
  `);
}

function runInTransaction(sqliteDb, fn) {
  sqliteDb.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    sqliteDb.exec("COMMIT");
    return out;
  } catch (err) {
    try {
      sqliteDb.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

function needsFullRebuild(sqliteDb, meta, earliestRunning) {
  if (!meta) return true;
  if (Number(meta.schema_version) !== USAGE_ROLLUP_SCHEMA_VERSION) return true;
  if (meta.timezone !== DEFAULT_USAGE_TIMEZONE) return true;
  if (Number(meta.dirty_rebuild) !== 0) return true;

  if (meta.watermark_run_id != null) {
    const wmRow = sqliteDb.prepare("SELECT rowid, started_at FROM runs WHERE id = ?").get(meta.watermark_run_id);
    if (!wmRow || wmRow.rowid !== meta.watermark_rowid || wmRow.started_at !== meta.watermark_started_at) {
      return true;
    }
    if (
      earliestRunning &&
      compareCursor(earliestRunning.started_at, earliestRunning.rowid, meta.watermark_started_at, meta.watermark_rowid) <= 0
    ) {
      return true;
    }
  }
  return false;
}

export function rebuildUsageRollup(sqliteDb) {
  ensureUsageRollupSchema(sqliteDb);
  return runInTransaction(sqliteDb, () => {
    clearRollupTables(sqliteDb);
    const earliestRunning = sqliteDb
      .prepare("SELECT rowid, started_at FROM runs WHERE status = 'running' ORDER BY started_at, rowid LIMIT 1")
      .get();
    const rowsToSettle = earliestRunning
      ? sqliteDb
          .prepare(
            `SELECT ${RUN_SELECT_COLUMNS} FROM runs
             WHERE started_at < ? OR (started_at = ? AND rowid < ?)
             ORDER BY started_at, rowid`
          )
          .all(earliestRunning.started_at, earliestRunning.started_at, earliestRunning.rowid)
      : sqliteDb.prepare(`SELECT ${RUN_SELECT_COLUMNS} FROM runs ORDER BY started_at, rowid`).all();

    const computed = computeRunDeltas(rowsToSettle, { timeZone: DEFAULT_USAGE_TIMEZONE });
    persistSettledBatch(sqliteDb, null, rowsToSettle, computed);
    return {
      cacheMode: "full-rebuild",
      settledRows: rowsToSettle.length,
      meta: sqliteDb.prepare("SELECT * FROM usage_rollup_meta WHERE id = 1").get(),
    };
  });
}

export function syncUsageRollup(sqliteDb) {
  ensureUsageRollupSchema(sqliteDb);
  let meta = sqliteDb.prepare("SELECT * FROM usage_rollup_meta WHERE id = 1").get();
  const earliestRunning = sqliteDb
    .prepare("SELECT rowid, started_at FROM runs WHERE status = 'running' ORDER BY started_at, rowid LIMIT 1")
    .get();

  let cacheMode = "incremental-hit";

  if (needsFullRebuild(sqliteDb, meta, earliestRunning)) {
    const rebuilt = rebuildUsageRollup(sqliteDb);
    meta = rebuilt.meta;
    cacheMode = "full-rebuild";
  } else {
    const hasWatermark = meta.watermark_started_at != null;
    const settleableRows = (() => {
      if (!hasWatermark && !earliestRunning) {
        return sqliteDb.prepare(`SELECT ${RUN_SELECT_COLUMNS} FROM runs ORDER BY started_at, rowid`).all();
      }
      if (!hasWatermark && earliestRunning) {
        return sqliteDb
          .prepare(
            `SELECT ${RUN_SELECT_COLUMNS} FROM runs
             WHERE started_at < ? OR (started_at = ? AND rowid < ?)
             ORDER BY started_at, rowid`
          )
          .all(earliestRunning.started_at, earliestRunning.started_at, earliestRunning.rowid);
      }
      if (hasWatermark && !earliestRunning) {
        return sqliteDb
          .prepare(
            `SELECT ${RUN_SELECT_COLUMNS} FROM runs
             WHERE started_at > ? OR (started_at = ? AND rowid > ?)
             ORDER BY started_at, rowid`
          )
          .all(meta.watermark_started_at, meta.watermark_started_at, meta.watermark_rowid);
      }
      return sqliteDb
        .prepare(
          `SELECT ${RUN_SELECT_COLUMNS} FROM runs
           WHERE (started_at > ? OR (started_at = ? AND rowid > ?))
             AND (started_at < ? OR (started_at = ? AND rowid < ?))
           ORDER BY started_at, rowid`
        )
        .all(
          meta.watermark_started_at,
          meta.watermark_started_at,
          meta.watermark_rowid,
          earliestRunning.started_at,
          earliestRunning.started_at,
          earliestRunning.rowid
        );
    })();

    if (settleableRows.length > 0) {
      runInTransaction(sqliteDb, () => {
        const freshMeta = sqliteDb.prepare("SELECT * FROM usage_rollup_meta WHERE id = 1").get();
        if (needsFullRebuild(sqliteDb, freshMeta, earliestRunning)) {
          rebuildUsageRollup(sqliteDb);
          cacheMode = "full-rebuild";
          return;
        }
        const initialState = readCodexStateForRows(sqliteDb, settleableRows, freshMeta);
        const computed = computeRunDeltas(settleableRows, { timeZone: DEFAULT_USAGE_TIMEZONE, initialState });
        persistSettledBatch(sqliteDb, freshMeta, settleableRows, computed);
        cacheMode = "incremental-sync";
      });
      meta = sqliteDb.prepare("SELECT * FROM usage_rollup_meta WHERE id = 1").get();
    }
  }

  // Read any pending tail (from the earliest running run onward) without mutating persisted state.
  let pendingTailRows = [];
  if (earliestRunning) {
    pendingTailRows = sqliteDb
      .prepare(
        `SELECT ${RUN_SELECT_COLUMNS} FROM runs
         WHERE started_at > ? OR (started_at = ? AND rowid >= ?)
         ORDER BY started_at, rowid`
      )
      .all(earliestRunning.started_at, earliestRunning.started_at, earliestRunning.rowid);
  }

  let pendingComputed = null;
  if (pendingTailRows.length > 0) {
    const initialState = readCodexStateForRows(sqliteDb, pendingTailRows, meta);
    pendingComputed = computeRunDeltas(pendingTailRows, { timeZone: DEFAULT_USAGE_TIMEZONE, initialState });
  }

  return { meta, cacheMode, pendingEntries: pendingComputed?.entries || [], pendingState: pendingComputed?.state || null };
}

function buildRollupFilterWhere(parsed) {
  const clauses = [];
  const params = [];
  if (parsed.filterModel) {
    clauses.push("model_key = ?");
    params.push(parsed.filterModel);
  }
  if (parsed.filterRole) {
    clauses.push("role_id = ?");
    params.push(parsed.filterRole);
  }
  if (parsed.fromBound?.kind === "date") {
    clauses.push("date_cst != '' AND date_cst >= ?");
    params.push(parsed.fromBound.value);
  }
  if (parsed.toBound?.kind === "date") {
    clauses.push("date_cst != '' AND date_cst <= ?");
    params.push(parsed.toBound.value);
  }
  return {
    sql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

function matchesDateFilters(entry, parsed) {
  if (parsed.filterModel && entry.modelKey !== parsed.filterModel) return false;
  if (parsed.filterRole && entry.roleId !== parsed.filterRole) return false;
  if (parsed.fromBound?.kind === "date") {
    if (!entry.dateKey || entry.dateKey < parsed.fromBound.value) return false;
  }
  if (parsed.toBound?.kind === "date") {
    if (!entry.dateKey || entry.dateKey > parsed.toBound.value) return false;
  }
  return true;
}

export function queryUsageFromDb(sqliteDb, options = {}) {
  const startedPerfMs = performance.now();
  const parsed = parseUsageQueryOptions(options);
  const { meta, cacheMode, pendingEntries, pendingState } = syncUsageRollup(sqliteDb);

  const metaStats = {
    totalSourceRuns: Number(meta.total_source_runs || 0) + pendingEntries.length,
    totalLegacyEstimatedRuns: pendingState ? pendingState.legacyEstimatedRuns : Number(meta.total_legacy_estimated_runs || 0),
    totalLegacyEstimatedChains: pendingState ? pendingState.legacyChainSeq : Number(meta.total_legacy_estimated_chains || 0),
    legacyWindowEnd: pendingState ? pendingState.legacyWindowEnd : meta.legacy_window_end || null,
    codexSessionResetCount: pendingState ? pendingState.codexSessionResetCount : Number(meta.codex_session_reset_count || 0),
    naiveTotalInputTokens: pendingState ? pendingState.naiveTotalInputTokens : Number(meta.naive_total_input_tokens || 0),
    naiveTotalOutputTokens: pendingState ? pendingState.naiveTotalOutputTokens : Number(meta.naive_total_output_tokens || 0),
  };

  // Non-default timezone or ISO timestamp bounds read pre-deduplicated rows (never re-scanning `runs`).
  const needsExactTimestamps =
    parsed.timeZone !== DEFAULT_USAGE_TIMEZONE ||
    parsed.fromBound?.kind === "ts" ||
    parsed.toBound?.kind === "ts";

  if (needsExactTimestamps) {
    const deltaRows = sqliteDb
      .prepare("SELECT * FROM usage_run_deltas ORDER BY started_at, run_rowid")
      .all();
    const useCustomTz = parsed.timeZone !== DEFAULT_USAGE_TIMEZONE;
    const tzCache = useCustomTz ? new Map() : null;
    const resolveTzKeys = (iso, startedMs) => {
      if (startedMs == null) return { dateKey: null, hourKey: null };
      const cacheKey = iso.length >= 13 ? iso.slice(0, 13) : iso;
      let hit = tzCache.get(cacheKey);
      if (!hit) {
        const hourKey = toUsageHourKey(iso, parsed.timeZone);
        hit = { dateKey: hourKey ? hourKey.slice(0, 10) : null, hourKey };
        tzCache.set(cacheKey, hit);
      }
      return hit;
    };
    const entries = deltaRows.map((r) => {
      const startedMs = r.started_ms == null ? null : Number(r.started_ms);
      const iso = r.started_at;
      const tzKeys = useCustomTz ? resolveTzKeys(iso, startedMs) : null;
      return {
        rowid: r.run_rowid,
        id: r.run_id,
        roleId: r.role_id,
        runtime: r.runtime,
        modelKey: r.model_key,
        modelLabel: r.model_label,
        rawModel: r.raw_model,
        startedAt: iso,
        startedMs,
        dateKey: useCustomTz ? tzKeys.dateKey : r.date_cst || null,
        hourKey: useCustomTz ? tzKeys.hourKey : r.hour_cst || null,
        durationMs: Number(r.duration_ms || 0),
        uncachedInputTokens: Number(r.uncached_input_tokens || 0),
        cacheReadTokens: Number(r.cache_read_tokens || 0),
        outputTokens: Number(r.output_tokens || 0),
        totalTokens: Number(r.total_tokens || 0),
        cacheKnown: Boolean(r.cache_known),
        isLegacyEstimate: Boolean(r.is_legacy_estimate),
        legacyChainId: r.legacy_chain_id,
      };
    });
    for (const p of pendingEntries) {
      const tzKeys = useCustomTz ? resolveTzKeys(p.startedAt, p.startedMs) : null;
      entries.push({
        ...p,
        dateKey: useCustomTz ? tzKeys.dateKey : p.dateKey,
        hourKey: useCustomTz ? tzKeys.hourKey : p.hourKey,
      });
    }
    return aggregateEntriesInMemory(entries, parsed, metaStats, "deltas-table", startedPerfMs);
  }

  // Fast path: indexed SQL aggregation over `usage_hourly_rollup`.
  const { sql: whereSql, params } = buildRollupFilterWhere(parsed);

  const summaryRow = sqliteDb
    .prepare(
      `SELECT
         COALESCE(SUM(runs), 0) AS runs,
         COALESCE(SUM(uncached_input_tokens), 0) AS uncached_input_tokens,
         COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(duration_ms), 0) AS duration_ms,
         COALESCE(SUM(cache_covered_runs), 0) AS cache_covered_runs,
         COALESCE(SUM(cache_numerator), 0) AS cache_numerator,
         COALESCE(SUM(cache_denominator), 0) AS cache_denominator,
         COALESCE(SUM(legacy_estimated_runs), 0) AS legacy_estimated_runs
       FROM usage_hourly_rollup ${whereSql}`
    )
    .get(...params);

  const summaryBucket = makeBucket();
  addRollupRowToBucket(summaryBucket, summaryRow);

  const dailyRows = sqliteDb
    .prepare(
      `SELECT
         date_cst,
         SUM(runs) AS runs,
         SUM(uncached_input_tokens) AS uncached_input_tokens,
         SUM(cache_read_tokens) AS cache_read_tokens,
         SUM(output_tokens) AS output_tokens,
         SUM(duration_ms) AS duration_ms,
         SUM(cache_covered_runs) AS cache_covered_runs,
         SUM(cache_numerator) AS cache_numerator,
         SUM(cache_denominator) AS cache_denominator,
         SUM(legacy_estimated_runs) AS legacy_estimated_runs
       FROM usage_hourly_rollup
       ${whereSql ? `${whereSql} AND date_cst != ''` : "WHERE date_cst != ''"}
       GROUP BY date_cst
       ORDER BY date_cst`
    )
    .all(...params);

  const dailyMap = new Map();
  for (const r of dailyRows) {
    const b = makeBucket();
    addRollupRowToBucket(b, r);
    dailyMap.set(r.date_cst, b);
  }

  // Decide granularity before querying hourly buckets so wide daily-only views skip hourly rows.
  let provisionalStart = parsed.fromBound?.kind === "date" ? parsed.fromBound.value : dailyRows[0]?.date_cst || null;
  let provisionalEnd = parsed.toBound?.kind === "date" ? parsed.toBound.value : dailyRows.at(-1)?.date_cst || null;
  for (const p of pendingEntries) {
    if (!matchesDateFilters(p, parsed) || !p.dateKey) continue;
    if (parsed.fromBound?.kind !== "date" && (!provisionalStart || p.dateKey < provisionalStart)) provisionalStart = p.dateKey;
    if (parsed.toBound?.kind !== "date" && (!provisionalEnd || p.dateKey > provisionalEnd)) provisionalEnd = p.dateKey;
  }
  const willNeedHourly =
    resolveEffectiveGranularity(parsed.requestedGranularity, provisionalStart, provisionalEnd) === "hour";

  const hourlyMap = new Map();
  if (willNeedHourly) {
    const hourlyClauses = ["hour_cst != ''"];
    const hourlyParams = [...params];
    if (provisionalEnd) {
      const floorStart = addDays(provisionalEnd, -(USAGE_HOURLY_MAX_DAYS - 1));
      hourlyClauses.push("date_cst >= ?");
      hourlyParams.push(floorStart);
    }
    const hourlyWhere = whereSql ? `${whereSql} AND ${hourlyClauses.join(" AND ")}` : `WHERE ${hourlyClauses.join(" AND ")}`;
    const hourlyRows = sqliteDb
      .prepare(
        `SELECT
           hour_cst,
           SUM(runs) AS runs,
           SUM(uncached_input_tokens) AS uncached_input_tokens,
           SUM(cache_read_tokens) AS cache_read_tokens,
           SUM(output_tokens) AS output_tokens,
           SUM(duration_ms) AS duration_ms,
           SUM(cache_covered_runs) AS cache_covered_runs,
           SUM(cache_numerator) AS cache_numerator,
           SUM(cache_denominator) AS cache_denominator,
           SUM(legacy_estimated_runs) AS legacy_estimated_runs
         FROM usage_hourly_rollup
         ${hourlyWhere}
         GROUP BY hour_cst
         ORDER BY hour_cst`
      )
      .all(...hourlyParams);
    for (const r of hourlyRows) {
      const b = makeBucket();
      addRollupRowToBucket(b, r);
      hourlyMap.set(r.hour_cst, b);
    }
  }

  const modelRows = sqliteDb
    .prepare(
      `SELECT
         model_key,
         MIN(model_label) AS model_label,
         COUNT(DISTINCT role_id) AS role_count,
         SUM(runs) AS runs,
         SUM(uncached_input_tokens) AS uncached_input_tokens,
         SUM(cache_read_tokens) AS cache_read_tokens,
         SUM(output_tokens) AS output_tokens,
         SUM(duration_ms) AS duration_ms,
         SUM(cache_covered_runs) AS cache_covered_runs,
         SUM(cache_numerator) AS cache_numerator,
         SUM(cache_denominator) AS cache_denominator,
         SUM(legacy_estimated_runs) AS legacy_estimated_runs
       FROM usage_hourly_rollup ${whereSql}
       GROUP BY model_key`
    )
    .all(...params);

  const modelMap = new Map();
  for (const r of modelRows) {
    const b = makeBucket();
    addRollupRowToBucket(b, r);
    modelMap.set(r.model_key, {
      key: r.model_key,
      label: r.model_label,
      variants: new Set(),
      runtimes: new Set(),
      roles: new Set(),
      bucket: b,
    });
  }

  if (modelMap.size > 0) {
    const metaRows = sqliteDb
      .prepare(
        `SELECT DISTINCT model_key, variants_json, runtimes_json
         FROM usage_hourly_rollup ${whereSql}`
      )
      .all(...params);
    for (const mr of metaRows) {
      const entry = modelMap.get(mr.model_key);
      if (!entry) continue;
      for (const v of safeJsonArray(mr.variants_json)) entry.variants.add(v);
      for (const rt of safeJsonArray(mr.runtimes_json)) entry.runtimes.add(rt);
    }

    const modelRolePairs = sqliteDb
      .prepare(`SELECT DISTINCT model_key, role_id FROM usage_hourly_rollup ${whereSql}`)
      .all(...params);
    for (const mr of modelRolePairs) modelMap.get(mr.model_key)?.roles.add(mr.role_id);
  }

  const roleRows = sqliteDb
    .prepare(
      `SELECT
         role_id,
         SUM(runs) AS runs,
         SUM(uncached_input_tokens) AS uncached_input_tokens,
         SUM(cache_read_tokens) AS cache_read_tokens,
         SUM(output_tokens) AS output_tokens,
         SUM(duration_ms) AS duration_ms,
         SUM(cache_covered_runs) AS cache_covered_runs,
         SUM(cache_numerator) AS cache_numerator,
         SUM(cache_denominator) AS cache_denominator,
         SUM(legacy_estimated_runs) AS legacy_estimated_runs
       FROM usage_hourly_rollup ${whereSql}
       GROUP BY role_id`
    )
    .all(...params);

  const roleMap = new Map();
  for (const r of roleRows) {
    const info = parsed.roleInfoMap.get(r.role_id);
    const b = makeBucket();
    addRollupRowToBucket(b, r);
    roleMap.set(r.role_id, {
      id: r.role_id,
      name: info?.name || r.role_id,
      title: info?.title || "",
      tier: info?.tier ?? 3,
      active: info ? info.active : false,
      bucket: b,
      models: new Map(),
    });
  }

  if (roleMap.size > 0) {
    const roleModelRows = sqliteDb
      .prepare(
        `SELECT role_id, model_key, MIN(model_label) AS model_label, SUM(runs) AS runs, SUM(total_tokens) AS total_tokens
         FROM usage_hourly_rollup ${whereSql}
         GROUP BY role_id, model_key`
      )
      .all(...params);
    for (const rm of roleModelRows) {
      roleMap.get(rm.role_id)?.models.set(rm.model_key, {
        key: rm.model_key,
        label: rm.model_label,
        runs: Number(rm.runs || 0),
        totalTokens: Number(rm.total_tokens || 0),
      });
    }
  }

  const legacyChainSet = new Set();
  if (Number(summaryRow.legacy_estimated_runs || 0) > 0) {
    const legacyWhere = whereSql ? `${whereSql} AND legacy_estimated_runs > 0` : "WHERE legacy_estimated_runs > 0";
    const chainRows = sqliteDb
      .prepare(`SELECT DISTINCT legacy_chain_ids_json FROM usage_hourly_rollup ${legacyWhere}`)
      .all(...params);
    for (const cr of chainRows) {
      for (const cid of safeJsonArray(cr.legacy_chain_ids_json)) legacyChainSet.add(cid);
    }
  }

  // Unfiltered option lists: reuse already-aggregated maps when no filters are active.
  const hasFilters = Boolean(whereSql);
  const allModels = new Map();
  if (hasFilters) {
    for (const m of sqliteDb
      .prepare(
        `SELECT model_key AS key, MIN(model_label) AS label, SUM(runs) AS runs, SUM(total_tokens) AS totalTokens
         FROM usage_hourly_rollup GROUP BY model_key`
      )
      .all()) {
      allModels.set(m.key, {
        key: m.key,
        label: m.label,
        runs: Number(m.runs || 0),
        totalTokens: Number(m.totalTokens || 0),
      });
    }
  } else {
    for (const m of modelMap.values()) {
      allModels.set(m.key, {
        key: m.key,
        label: m.label,
        runs: m.bucket.runs,
        totalTokens: m.bucket.uncachedInputTokens + m.bucket.cacheReadTokens + m.bucket.outputTokens,
      });
    }
  }

  const allRoles = new Map();
  if (hasFilters) {
    for (const r of sqliteDb
      .prepare(`SELECT role_id AS id, SUM(runs) AS runs, SUM(total_tokens) AS totalTokens FROM usage_hourly_rollup GROUP BY role_id`)
      .all()) {
      const info = parsed.roleInfoMap.get(r.id);
      allRoles.set(r.id, {
        id: r.id,
        name: info?.name || r.id,
        title: info?.title || "",
        tier: info?.tier ?? 3,
        active: info ? info.active : false,
        runs: Number(r.runs || 0),
        totalTokens: Number(r.totalTokens || 0),
      });
    }
  } else {
    for (const r of roleMap.values()) {
      allRoles.set(r.id, {
        id: r.id,
        name: r.name,
        title: r.title,
        tier: r.tier,
        active: r.active,
        runs: r.bucket.runs,
        totalTokens: r.bucket.uncachedInputTokens + r.bucket.cacheReadTokens + r.bucket.outputTokens,
      });
    }
  }

  let minDate = meta.min_date_cst || null;
  let maxDate = meta.max_date_cst || null;

  // Merge any tiny pending tail (in-flight runs and rows after them).
  for (const e of pendingEntries) {
    if (e.dateKey) {
      if (!minDate || e.dateKey < minDate) minDate = e.dateKey;
      if (!maxDate || e.dateKey > maxDate) maxDate = e.dateKey;
    }

    let optModel = allModels.get(e.modelKey);
    if (!optModel) {
      optModel = { key: e.modelKey, label: e.modelLabel, runs: 0, totalTokens: 0 };
      allModels.set(e.modelKey, optModel);
    }
    optModel.runs += 1;
    optModel.totalTokens += e.totalTokens;

    let optRole = allRoles.get(e.roleId);
    if (!optRole) {
      const info = parsed.roleInfoMap.get(e.roleId);
      optRole = {
        id: e.roleId,
        name: info?.name || e.roleId,
        title: info?.title || "",
        tier: info?.tier ?? 3,
        active: info ? info.active : false,
        runs: 0,
        totalTokens: 0,
      };
      allRoles.set(e.roleId, optRole);
    }
    optRole.runs += 1;
    optRole.totalTokens += e.totalTokens;

    if (!matchesDateFilters(e, parsed)) continue;

    addToBucket(summaryBucket, e);
    if (e.legacyChainId != null) legacyChainSet.add(e.legacyChainId);

    if (e.dateKey) {
      let dBucket = dailyMap.get(e.dateKey);
      if (!dBucket) {
        dBucket = makeBucket();
        dailyMap.set(e.dateKey, dBucket);
      }
      addToBucket(dBucket, e);
    }
    if (willNeedHourly && e.hourKey) {
      let hBucket = hourlyMap.get(e.hourKey);
      if (!hBucket) {
        hBucket = makeBucket();
        hourlyMap.set(e.hourKey, hBucket);
      }
      addToBucket(hBucket, e);
    }

    let mAgg = modelMap.get(e.modelKey);
    if (!mAgg) {
      mAgg = {
        key: e.modelKey,
        label: e.modelLabel,
        variants: new Set(),
        runtimes: new Set(),
        roles: new Set(),
        bucket: makeBucket(),
      };
      modelMap.set(e.modelKey, mAgg);
    }
    mAgg.variants.add(e.rawModel);
    if (e.runtime) mAgg.runtimes.add(e.runtime);
    mAgg.roles.add(e.roleId);
    addToBucket(mAgg.bucket, e);

    let rAgg = roleMap.get(e.roleId);
    if (!rAgg) {
      const info = parsed.roleInfoMap.get(e.roleId);
      rAgg = {
        id: e.roleId,
        name: info?.name || e.roleId,
        title: info?.title || "",
        tier: info?.tier ?? 3,
        active: info ? info.active : false,
        bucket: makeBucket(),
        models: new Map(),
      };
      roleMap.set(e.roleId, rAgg);
    }
    addToBucket(rAgg.bucket, e);
    const prevModelAgg = rAgg.models.get(e.modelKey) || { key: e.modelKey, label: e.modelLabel, runs: 0, totalTokens: 0 };
    prevModelAgg.runs += 1;
    prevModelAgg.totalTokens += e.totalTokens;
    rAgg.models.set(e.modelKey, prevModelAgg);
  }

  return formatSeriesPayload({
    parsed,
    minDate,
    maxDate,
    summaryBucket,
    dailyMap,
    hourlyMap,
    modelMap,
    roleMap,
    allModels,
    allRoles,
    filteredLegacyChainsCount: legacyChainSet.size,
    metaStats,
    cacheMode,
    startedPerfMs,
  });
}
