import { performance } from "node:perf_hooks";
import { normalizeUsageModel } from "../shared/usage-model.mjs";

export const DEFAULT_USAGE_TIMEZONE = "Asia/Shanghai";
export const DEFAULT_USAGE_UTC_OFFSET = "+08:00";
export const USAGE_AUTO_HOURLY_MAX_DAYS = 3;
export const USAGE_HOURLY_MAX_DAYS = 14;
export const USAGE_DAILY_MAX_DAYS = 366;
export const USAGE_ROLLUP_SCHEMA_VERSION = 2;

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

const legacyChainStateKey = (roleId, model) => JSON.stringify([roleId, String(model || "").trim()]);

function getDateFormatter(timeZone) {
  let fmt = dateFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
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
  if (timeZone === DEFAULT_USAGE_TIMEZONE) return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
  return getDateFormatter(timeZone).format(new Date(ms));
}

export function toUsageHourKey(iso, timeZone = DEFAULT_USAGE_TIMEZONE) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  if (timeZone === DEFAULT_USAGE_TIMEZONE) {
    return `${new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 13).replace("T", " ")}:00`;
  }
  const map = {};
  for (const p of getHourFormatter(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  return `${map.year}-${map.month}-${map.day} ${map.hour === "24" ? "00" : map.hour}:00`;
}

function makeHttpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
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

function parseUsageQueryOptions(options = {}) {
  const timeZone = options.timeZone || DEFAULT_USAGE_TIMEZONE;
  const fromBound = parseBound(options.from);
  const toBound = parseBound(options.to);
  if (fromBound?.invalid) throw makeHttpError(`无效的起始日期 from: ${fromBound.raw}`);
  if (toBound?.invalid) throw makeHttpError(`无效的结束日期 to: ${toBound.raw}`);
  const requestedGranularity = String(options.granularity || "auto").trim().toLowerCase() || "auto";
  if (!VALID_GRANULARITIES.has(requestedGranularity)) {
    throw makeHttpError(`无效的时间粒度 granularity: ${requestedGranularity}（仅支持 auto / hour / day）`);
  }
  const filterModel = String(options.model || "").trim() ? normalizeUsageModel(options.model).key : null;
  const filterRole = String(options.role || "").trim() || null;
  const roleInfoMap = new Map(
    (Array.isArray(options.roles) ? options.roles : []).map((r) => [
      r.id,
      { id: r.id, name: r.name || r.id, title: r.title || "", tier: r.tier ?? 3, active: r.temporary !== true && r.enabled !== false },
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
  return !Number.isFinite(s) || !Number.isFinite(e) || e < s ? 0 : Math.floor((e - s) / 86_400_000) + 1;
}

function listDateKeys(minDate, maxDate, maxSpan = USAGE_DAILY_MAX_DAYS) {
  if (!minDate || !maxDate || minDate > maxDate) return [];
  const floorStart = addDays(maxDate, -(maxSpan - 1));
  const out = [];
  for (let c = minDate < floorStart ? floorStart : minDate; c <= maxDate; c = addDays(c, 1)) out.push(c);
  return out;
}

function listHourKeys(minDate, maxDate, maxDays = USAGE_HOURLY_MAX_DAYS) {
  if (!minDate || !maxDate || minDate > maxDate) return { keys: [], truncated: false, start: null, end: maxDate || null };
  const floorStart = addDays(maxDate, -(maxDays - 1));
  const truncated = minDate < floorStart;
  const start = truncated ? floorStart : minDate;
  const keys = [];
  for (let c = start; c <= maxDate; c = addDays(c, 1)) {
    for (let h = 0; h < 24; h += 1) keys.push({ bucket: `${c} ${String(h).padStart(2, "0")}:00`, date: c, hour: h });
  }
  return { keys, truncated, start, end: maxDate };
}

function makeBucket() {
  return { runs: 0, uncachedInputTokens: 0, cacheReadTokens: 0, outputTokens: 0, durationMs: 0, cacheCoveredRuns: 0, cacheNumerator: 0, cacheDenominator: 0, legacyEstimatedRuns: 0 };
}

function addStatsToBucket(bucket, stats) {
  bucket.runs += stats.runs;
  bucket.uncachedInputTokens += stats.uncachedInputTokens;
  bucket.cacheReadTokens += stats.cacheReadTokens;
  bucket.outputTokens += stats.outputTokens;
  bucket.durationMs += stats.durationMs;
  bucket.cacheCoveredRuns += stats.cacheCoveredRuns;
  bucket.cacheNumerator += stats.cacheNumerator;
  bucket.cacheDenominator += stats.cacheDenominator;
  bucket.legacyEstimatedRuns += stats.legacyEstimatedRuns;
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

const safeNonNeg = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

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
        } else {
          dIn = curIn - prev.in;
          dOut = curOut - prev.out;
          if (hasCache && prev.cache != null) {
            dCache = Math.max(0, curCache - prev.cache);
            cacheKnown = true;
          }
        }
        lastBySession.set(sid, { in: curIn, out: curOut, cache: hasCache ? curCache : null });
        touchedSessions.add(sid);
      } else {
        // Legacy Codex rows without session_id: greedy monotonic chain matching within (role_id, model).
        isLegacyEstimate = true;
        legacyEstimatedRuns += 1;
        if (dateKey && (!legacyWindowEnd || dateKey > legacyWindowEnd)) legacyWindowEnd = dateKey;

        const key = legacyChainStateKey(roleId, row.model);
        let chains = legacyChainsByKey.get(key);
        if (!chains) {
          chains = [];
          legacyChainsByKey.set(key, chains);
        }
        let best = null;
        for (const c of chains) {
          if (c.in <= curIn && c.out <= curOut && (!best || c.in > best.in || (c.in === best.in && c.out > best.out))) best = c;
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

function createAggregator(parsed) {
  return {
    parsed,
    minDate: null,
    maxDate: null,
    summaryBucket: makeBucket(),
    dailyMap: new Map(),
    hourlyMap: new Map(),
    modelMap: new Map(),
    roleMap: new Map(),
    allModels: new Map(),
    allRoles: new Map(),
    filteredChains: new Set(),
  };
}

function recordOption(agg, { modelKey, modelLabel, roleId, runs, totalTokens }) {
  let optModel = agg.allModels.get(modelKey);
  if (!optModel) {
    optModel = { key: modelKey, label: modelLabel, runs: 0, totalTokens: 0 };
    agg.allModels.set(modelKey, optModel);
  }
  optModel.runs += runs;
  optModel.totalTokens += totalTokens;

  let optRole = agg.allRoles.get(roleId);
  if (!optRole) {
    const info = agg.parsed.roleInfoMap.get(roleId);
    optRole = { id: roleId, name: info?.name || roleId, title: info?.title || "", tier: info?.tier ?? 3, active: info ? info.active : false, runs: 0, totalTokens: 0 };
    agg.allRoles.set(roleId, optRole);
  }
  optRole.runs += runs;
  optRole.totalTokens += totalTokens;
}

function mergeIntoAggregator(agg, item) {
  const { dateKey, hourKey, modelKey, modelLabel, roleId, stats, variants, runtimes, legacyChainIds } = item;
  const totalTokens = stats.uncachedInputTokens + stats.cacheReadTokens + stats.outputTokens;
  if (dateKey) {
    if (!agg.minDate || dateKey < agg.minDate) agg.minDate = dateKey;
    if (!agg.maxDate || dateKey > agg.maxDate) agg.maxDate = dateKey;
  }

  addStatsToBucket(agg.summaryBucket, stats);
  for (const cid of legacyChainIds) agg.filteredChains.add(cid);

  if (dateKey) {
    let dBucket = agg.dailyMap.get(dateKey);
    if (!dBucket) {
      dBucket = makeBucket();
      agg.dailyMap.set(dateKey, dBucket);
    }
    addStatsToBucket(dBucket, stats);
  }
  if (hourKey) {
    let hBucket = agg.hourlyMap.get(hourKey);
    if (!hBucket) {
      hBucket = makeBucket();
      agg.hourlyMap.set(hourKey, hBucket);
    }
    addStatsToBucket(hBucket, stats);
  }

  let mAgg = agg.modelMap.get(modelKey);
  if (!mAgg) {
    mAgg = { key: modelKey, label: modelLabel, variants: new Set(), runtimes: new Set(), roles: new Set(), bucket: makeBucket() };
    agg.modelMap.set(modelKey, mAgg);
  }
  for (const v of variants) mAgg.variants.add(v);
  for (const rt of runtimes) if (rt) mAgg.runtimes.add(rt);
  mAgg.roles.add(roleId);
  addStatsToBucket(mAgg.bucket, stats);

  let rAgg = agg.roleMap.get(roleId);
  if (!rAgg) {
    const info = agg.parsed.roleInfoMap.get(roleId);
    rAgg = { id: roleId, name: info?.name || roleId, title: info?.title || "", tier: info?.tier ?? 3, active: info ? info.active : false, bucket: makeBucket(), models: new Map() };
    agg.roleMap.set(roleId, rAgg);
  }
  addStatsToBucket(rAgg.bucket, stats);
  let rm = rAgg.models.get(modelKey);
  if (!rm) {
    rm = { key: modelKey, label: modelLabel, runs: 0, totalTokens: 0 };
    rAgg.models.set(modelKey, rm);
  }
  rm.runs += stats.runs;
  rm.totalTokens += totalTokens;
}

function entryToStats(e) {
  return {
    runs: 1,
    uncachedInputTokens: e.uncachedInputTokens,
    cacheReadTokens: e.cacheReadTokens,
    outputTokens: e.outputTokens,
    durationMs: e.durationMs,
    cacheCoveredRuns: e.cacheKnown ? 1 : 0,
    cacheNumerator: e.cacheKnown ? e.cacheReadTokens : 0,
    cacheDenominator: e.cacheKnown ? e.uncachedInputTokens + e.cacheReadTokens : 0,
    legacyEstimatedRuns: e.isLegacyEstimate ? 1 : 0,
  };
}

function matchesFilter(entry, parsed) {
  const { fromBound, toBound, filterModel, filterRole } = parsed;
  if (filterModel && entry.modelKey !== filterModel) return false;
  if (filterRole && entry.roleId !== filterRole) return false;
  if (fromBound) {
    if (fromBound.kind === "date") {
      if (!entry.dateKey || entry.dateKey < fromBound.value) return false;
    } else if (entry.startedMs == null || entry.startedMs < fromBound.ms) return false;
  }
  if (toBound) {
    if (toBound.kind === "date") {
      if (!entry.dateKey || entry.dateKey > toBound.value) return false;
    } else if (entry.startedMs == null || entry.startedMs > toBound.ms) return false;
  }
  return true;
}

function mergePendingEntry(agg, e) {
  if (e.dateKey) {
    if (!agg.minDate || e.dateKey < agg.minDate) agg.minDate = e.dateKey;
    if (!agg.maxDate || e.dateKey > agg.maxDate) agg.maxDate = e.dateKey;
  }
  recordOption(agg, { modelKey: e.modelKey, modelLabel: e.modelLabel, roleId: e.roleId, runs: 1, totalTokens: e.totalTokens });
  if (!matchesFilter(e, agg.parsed)) return;
  mergeIntoAggregator(agg, {
    dateKey: e.dateKey,
    hourKey: e.hourKey,
    modelKey: e.modelKey,
    modelLabel: e.modelLabel,
    roleId: e.roleId,
    stats: entryToStats(e),
    variants: [e.rawModel],
    runtimes: e.runtime ? [e.runtime] : [],
    legacyChainIds: e.legacyChainId != null ? [e.legacyChainId] : [],
  });
}

function resolveEffectiveGranularity(requestedGranularity, seriesStart, seriesEnd) {
  if (requestedGranularity === "hour" || requestedGranularity === "day") return requestedGranularity;
  if (seriesStart && seriesEnd && seriesStart <= seriesEnd) {
    return diffDaysInclusive(seriesStart, seriesEnd) <= USAGE_AUTO_HOURLY_MAX_DAYS ? "hour" : "day";
  }
  return "day";
}

function finalizePayload(agg, metaStats, cacheMode, startedPerfMs) {
  const { timeZone, fromBound, toBound, requestedGranularity, filterModel, filterRole } = agg.parsed;
  const summaryCore = finalizeBucket(agg.summaryBucket);
  const grandTotal = summaryCore.totalTokens;

  const filteredDates = [...agg.dailyMap.keys()].sort();
  let seriesStart = fromBound?.kind === "date" ? fromBound.value : filteredDates[0] || null;
  let seriesEnd = toBound?.kind === "date" ? toBound.value : filteredDates.at(-1) || null;
  if (seriesStart && !seriesEnd) seriesEnd = filteredDates.at(-1) || seriesStart;
  if (!seriesStart && seriesEnd) seriesStart = filteredDates[0] || seriesEnd;

  const hasData = filteredDates.length > 0;
  const effectiveGranularity = resolveEffectiveGranularity(requestedGranularity, seriesStart, seriesEnd);

  const dailyFloor = seriesEnd ? addDays(seriesEnd, -(USAGE_DAILY_MAX_DAYS - 1)) : null;
  const dailyKeys = hasData && seriesStart && seriesEnd && seriesStart <= seriesEnd ? listDateKeys(seriesStart, seriesEnd, USAGE_DAILY_MAX_DAYS) : [];
  const dailyTruncated = hasData && Boolean(dailyFloor && seriesStart && seriesStart < dailyFloor);
  const daily = dailyKeys.map((date) => ({
    bucket: date,
    date,
    rangeLabel: date,
    ...finalizeBucket(agg.dailyMap.get(date) || makeBucket()),
  }));

  let hourly = [];
  let hourlyTruncated = false;
  let hourlyStart = null;
  let hourlyEnd = null;
  if (effectiveGranularity === "hour" && hasData && seriesStart && seriesEnd && seriesStart <= seriesEnd) {
    const hRes = listHourKeys(seriesStart, seriesEnd, USAGE_HOURLY_MAX_DAYS);
    hourlyTruncated = hRes.truncated;
    hourlyStart = hRes.start;
    hourlyEnd = hRes.end;
    hourly = hRes.keys.map(({ bucket, date, hour }) => {
      const hh = String(hour).padStart(2, "0");
      return { bucket, date, hour, label: `${hh}:00`, rangeLabel: `${date} ${hh}:00 ~ ${hh}:59`, ...finalizeBucket(agg.hourlyMap.get(bucket) || makeBucket()) };
    });
  }

  const isHourly = effectiveGranularity === "hour";
  const series = isHourly ? hourly : daily;
  const seriesTruncated = isHourly ? hourlyTruncated : dailyTruncated;
  const seriesWindowStart = isHourly ? hourlyStart : dailyKeys[0] || null;
  const seriesWindowEnd = isHourly ? hourlyEnd : dailyKeys.at(-1) || null;
  const seriesNote = isHourly && hourlyTruncated
    ? `按小时视图最多连续展示 ${USAGE_HOURLY_MAX_DAYS} 天（${USAGE_HOURLY_MAX_DAYS * 24} 小时），当前已截取最近 ${USAGE_HOURLY_MAX_DAYS} 天：${hourlyStart} ~ ${hourlyEnd}`
    : !isHourly && dailyTruncated
      ? `按天视图最多连续展示 ${USAGE_DAILY_MAX_DAYS} 天，当前已截取最近 ${USAGE_DAILY_MAX_DAYS} 天：${seriesWindowStart} ~ ${seriesWindowEnd}`
      : null;

  const byKeyAsc = (a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.key.localeCompare(b.key);
  const byIdAsc = (a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs || a.id.localeCompare(b.id);

  const byModel = [...agg.modelMap.values()]
    .map((m) => {
      const core = finalizeBucket(m.bucket);
      return { key: m.key, label: m.label, variants: [...m.variants].sort(), runtimes: [...m.runtimes].sort(), roleCount: m.roles.size, share: grandTotal > 0 ? core.totalTokens / grandTotal : 0, ...core };
    })
    .sort(byKeyAsc);

  const byRole = [...agg.roleMap.values()]
    .map((r) => {
      const core = finalizeBucket(r.bucket);
      const topModelEntry = [...r.models.values()].sort(byKeyAsc)[0] || null;
      return { id: r.id, name: r.name, title: r.title, tier: r.tier, active: r.active, share: grandTotal > 0 ? core.totalTokens / grandTotal : 0, topModel: topModelEntry ? { key: topModelEntry.key, label: topModelEntry.label } : null, ...core };
    })
    .sort(byIdAsc);

  return {
    timezone: timeZone,
    utcOffset: timeZone === DEFAULT_USAGE_TIMEZONE ? DEFAULT_USAGE_UTC_OFFSET : null,
    granularity: effectiveGranularity,
    requestedGranularity,
    appliedFilters: {
      from: fromBound ? (fromBound.kind === "date" ? fromBound.value : fromBound.raw) : null,
      to: toBound ? (toBound.kind === "date" ? toBound.value : toBound.raw) : null,
      model: filterModel,
      role: filterRole,
      granularity: requestedGranularity,
    },
    dateRange: { min: agg.minDate, max: agg.maxDate },
    summary: { ...summaryCore, modelCount: byModel.length, roleCount: byRole.length },
    series,
    hourly,
    daily,
    byModel,
    byRole,
    options: {
      models: [...agg.allModels.values()].sort(byKeyAsc),
      roles: [...agg.allRoles.values()].sort(byIdAsc),
    },
    meta: {
      accounting: "codex-cumulative-dedup-and-delta",
      granularity: effectiveGranularity,
      requestedGranularity,
      seriesTruncated,
      seriesMaxDays: isHourly ? USAGE_HOURLY_MAX_DAYS : USAGE_DAILY_MAX_DAYS,
      seriesMaxBuckets: isHourly ? USAGE_HOURLY_MAX_DAYS * 24 : USAGE_DAILY_MAX_DAYS,
      seriesWindowStart,
      seriesWindowEnd,
      seriesNote,
      timezoneNote: `日期边界按 ${timeZone}${timeZone === DEFAULT_USAGE_TIMEZONE ? " (UTC+8)" : ""} 划分`,
      totalSourceRuns: metaStats.totalSourceRuns,
      legacyEstimatedRuns: agg.summaryBucket.legacyEstimatedRuns,
      legacyEstimatedChains: agg.filteredChains.size,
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

export function aggregateUsage(rows, options = {}) {
  const startedPerfMs = performance.now();
  const parsed = parseUsageQueryOptions(options);
  const computed = computeRunDeltas(rows, { timeZone: parsed.timeZone });
  const agg = createAggregator(parsed);
  for (const e of computed.entries) mergePendingEntry(agg, e);
  return finalizePayload(agg, computed, "direct", startedPerfMs);
}

// --- SQLite Incremental Materialized Pre-Aggregation (Asia/Shanghai) ---

function ensureUsageRollupSchemaInTx(sqliteDb) {
  let needsReset = false;
  try {
    const existing = sqliteDb.prepare("SELECT schema_version FROM usage_rollup_meta WHERE id = 1").get();
    if (!existing || Number(existing.schema_version) !== USAGE_ROLLUP_SCHEMA_VERSION) needsReset = true;
  } catch (err) {
    if (!isRollupSchemaError(err)) throw err;
    needsReset = true;
  }
  if (needsReset) {
    sqliteDb.exec(`
      DROP TABLE IF EXISTS usage_hourly_rollup;
      DROP TABLE IF EXISTS usage_codex_state;
      DROP TABLE IF EXISTS usage_rollup_meta;
    `);
  }

  sqliteDb.exec(`
    DROP TABLE IF EXISTS usage_run_deltas;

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
    CREATE INDEX IF NOT EXISTS idx_usage_hourly_date_cst ON usage_hourly_rollup(date_cst, model_key, role_id);
    CREATE INDEX IF NOT EXISTS idx_usage_hourly_model ON usage_hourly_rollup(model_key, date_cst);
    CREATE INDEX IF NOT EXISTS idx_usage_hourly_role ON usage_hourly_rollup(role_id, date_cst);

    DROP TRIGGER IF EXISTS trg_runs_usage_ai;
    CREATE TRIGGER trg_runs_usage_ai
    AFTER INSERT ON runs
    WHEN EXISTS (
      SELECT 1 FROM usage_rollup_meta
      WHERE id = 1 AND watermark_started_at IS NOT NULL AND dirty_rebuild = 0
        AND (NEW.started_at, NEW.rowid) <= (watermark_started_at, watermark_rowid)
    )
    BEGIN
      UPDATE usage_rollup_meta SET dirty_rebuild = 1 WHERE id = 1;
    END;

    DROP TRIGGER IF EXISTS trg_runs_usage_au;
    CREATE TRIGGER trg_runs_usage_au
    AFTER UPDATE OF role_id, session_id, runtime, model, status, input_tokens, cache_read_tokens, output_tokens, token_accounting, duration_ms, started_at ON runs
    WHEN EXISTS (
      SELECT 1 FROM usage_rollup_meta
      WHERE id = 1 AND watermark_started_at IS NOT NULL AND dirty_rebuild = 0
        AND (
          (OLD.started_at, OLD.rowid) <= (watermark_started_at, watermark_rowid)
          OR (NEW.started_at, NEW.rowid) <= (watermark_started_at, watermark_rowid)
        )
    )
    BEGIN
      UPDATE usage_rollup_meta SET dirty_rebuild = 1 WHERE id = 1;
    END;

    DROP TRIGGER IF EXISTS trg_runs_usage_ad;
    CREATE TRIGGER trg_runs_usage_ad
    AFTER DELETE ON runs
    WHEN EXISTS (
      SELECT 1 FROM usage_rollup_meta
      WHERE id = 1 AND watermark_started_at IS NOT NULL AND dirty_rebuild = 0
        AND (OLD.started_at, OLD.rowid) <= (watermark_started_at, watermark_rowid)
    )
    BEGIN
      UPDATE usage_rollup_meta SET dirty_rebuild = 1 WHERE id = 1;
    END;
  `);
}

export function ensureUsageRollupSchema(sqliteDb) {
  return runInTx(sqliteDb, "BEGIN IMMEDIATE", () => ensureUsageRollupSchemaInTx(sqliteDb));
}

function isRollupSchemaError(err) {
  return /no such table:|no such column:|has no column named|usage rollup schema mismatch/i.test(String(err?.message || ""));
}

function runInTx(sqliteDb, mode, fn) {
  sqliteDb.exec(mode);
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

function getEarliestRunning(sqliteDb) {
  return sqliteDb.prepare("SELECT rowid, started_at FROM runs WHERE status = 'running' ORDER BY started_at, rowid LIMIT 1").get();
}

function listSettleableRuns(sqliteDb, meta, earliestRunning) {
  const hasWm = meta?.watermark_started_at != null;
  if (!hasWm && !earliestRunning) {
    return sqliteDb.prepare(`SELECT ${RUN_SELECT_COLUMNS} FROM runs ORDER BY started_at, rowid`).all();
  }
  if (!hasWm) {
    return sqliteDb
      .prepare(`SELECT ${RUN_SELECT_COLUMNS} FROM runs WHERE (started_at, rowid) < (?, ?) ORDER BY started_at, rowid`)
      .all(earliestRunning.started_at, earliestRunning.rowid);
  }
  if (!earliestRunning) {
    return sqliteDb
      .prepare(`SELECT ${RUN_SELECT_COLUMNS} FROM runs WHERE (started_at, rowid) > (?, ?) ORDER BY started_at, rowid`)
      .all(meta.watermark_started_at, meta.watermark_rowid);
  }
  return sqliteDb
    .prepare(`SELECT ${RUN_SELECT_COLUMNS} FROM runs WHERE (started_at, rowid) > (?, ?) AND (started_at, rowid) < (?, ?) ORDER BY started_at, rowid`)
    .all(meta.watermark_started_at, meta.watermark_rowid, earliestRunning.started_at, earliestRunning.rowid);
}

function hasSettleableRun(sqliteDb, meta, earliestRunning) {
  const hasWm = meta?.watermark_started_at != null;
  if (!hasWm && !earliestRunning) return Boolean(sqliteDb.prepare("SELECT 1 FROM runs LIMIT 1").get());
  if (!hasWm) {
    return Boolean(sqliteDb.prepare("SELECT 1 FROM runs WHERE (started_at, rowid) < (?, ?) LIMIT 1").get(earliestRunning.started_at, earliestRunning.rowid));
  }
  if (!earliestRunning) {
    return Boolean(sqliteDb.prepare("SELECT 1 FROM runs WHERE (started_at, rowid) > (?, ?) LIMIT 1").get(meta.watermark_started_at, meta.watermark_rowid));
  }
  return Boolean(
    sqliteDb
      .prepare("SELECT 1 FROM runs WHERE (started_at, rowid) > (?, ?) AND (started_at, rowid) < (?, ?) LIMIT 1")
      .get(meta.watermark_started_at, meta.watermark_rowid, earliestRunning.started_at, earliestRunning.rowid)
  );
}

function listPendingTailRuns(sqliteDb, meta) {
  if (meta?.watermark_started_at != null) {
    return sqliteDb
      .prepare(`SELECT ${RUN_SELECT_COLUMNS} FROM runs WHERE (started_at, rowid) > (?, ?) ORDER BY started_at, rowid`)
      .all(meta.watermark_started_at, meta.watermark_rowid);
  }
  return sqliteDb.prepare(`SELECT ${RUN_SELECT_COLUMNS} FROM runs ORDER BY started_at, rowid`).all();
}

function needsFullRebuild(sqliteDb, meta, earliestRunning) {
  if (!meta) return true;
  if (Number(meta.schema_version) !== USAGE_ROLLUP_SCHEMA_VERSION) return true;
  if (meta.timezone !== DEFAULT_USAGE_TIMEZONE) return true;
  if (Number(meta.dirty_rebuild) !== 0) return true;
  if (meta.watermark_run_id != null) {
    const wmRow = sqliteDb.prepare("SELECT rowid, started_at FROM runs WHERE id = ?").get(meta.watermark_run_id);
    if (!wmRow || wmRow.rowid !== meta.watermark_rowid || wmRow.started_at !== meta.watermark_started_at) return true;
    if (
      earliestRunning &&
      (earliestRunning.started_at < meta.watermark_started_at ||
        (earliestRunning.started_at === meta.watermark_started_at && earliestRunning.rowid <= meta.watermark_rowid))
    ) {
      return true;
    }
  }
  return false;
}

function readCodexStateForRows(sqliteDb, rows, meta) {
  const sessionIds = new Set();
  const legacyKeys = new Set();
  for (const row of rows) {
    if (String(row.runtime || "").trim() === "codex" && row.token_accounting === "cumulative") {
      const sid = String(row.session_id || "").trim();
      if (sid) sessionIds.add(sid);
      else legacyKeys.add(legacyChainStateKey(String(row.role_id || "").trim() || "unknown", row.model));
    }
  }
  const lastBySession = new Map();
  const legacyChainsByKey = new Map();
  const getState = sqliteDb.prepare("SELECT state_json FROM usage_codex_state WHERE kind = ? AND state_key = ?");
  for (const sid of sessionIds) {
    const rec = getState.get("session", sid);
    if (rec) {
      const p = JSON.parse(rec.state_json);
      lastBySession.set(sid, { in: p.in, out: p.out, cache: p.cache ?? null });
    }
  }
  for (const key of legacyKeys) {
    const rec = getState.get("legacy", key);
    if (rec) legacyChainsByKey.set(key, JSON.parse(rec.state_json).map((c) => ({ ...c })));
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
    const hKey = `${hourCst}\0${e.modelKey}\0${e.roleId}`;
    let agg = hourlyBatch.get(hKey);
    if (!agg) {
      agg = { hourCst, dateCst, modelKey: e.modelKey, modelLabel: e.modelLabel, roleId: e.roleId, bucket: makeBucket(), variants: new Set(), runtimes: new Set(), legacyChainIds: new Set() };
      hourlyBatch.set(hKey, agg);
    }
    addStatsToBucket(agg.bucket, entryToStats(e));
    agg.variants.add(e.rawModel);
    if (e.runtime) agg.runtimes.add(e.runtime);
    if (e.legacyChainId != null) agg.legacyChainIds.add(e.legacyChainId);
  }

  const getHourly = sqliteDb.prepare("SELECT variants_json, runtimes_json, legacy_chain_ids_json FROM usage_hourly_rollup WHERE hour_cst = ? AND model_key = ? AND role_id = ?");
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
    const b = agg.bucket;
    upsertHourly.run(
      agg.hourCst, agg.dateCst, agg.modelKey, agg.modelLabel, agg.roleId,
      b.runs, b.uncachedInputTokens, b.cacheReadTokens, b.outputTokens, b.uncachedInputTokens + b.cacheReadTokens + b.outputTokens,
      b.durationMs, b.cacheCoveredRuns, b.cacheNumerator, b.cacheDenominator, b.legacyEstimatedRuns,
      JSON.stringify([...agg.variants]), JSON.stringify([...agg.runtimes]), JSON.stringify([...agg.legacyChainIds])
    );
  }

  const upsertState = sqliteDb.prepare("INSERT INTO usage_codex_state (kind, state_key, state_json) VALUES (?, ?, ?) ON CONFLICT(kind, state_key) DO UPDATE SET state_json = excluded.state_json");
  for (const sid of computed.state.touchedSessions) upsertState.run("session", sid, JSON.stringify(computed.state.lastBySession.get(sid)));
  for (const key of computed.state.touchedLegacyKeys) upsertState.run("legacy", key, JSON.stringify(computed.state.legacyChainsByKey.get(key)));

  const lastRow = rows.at(-1);
  sqliteDb.prepare(`
    INSERT INTO usage_rollup_meta (
      id, schema_version, timezone, watermark_started_at, watermark_rowid, watermark_run_id,
      legacy_chain_seq, total_source_runs, total_legacy_estimated_runs, total_legacy_estimated_chains,
      legacy_window_end, codex_session_reset_count, naive_total_input_tokens, naive_total_output_tokens,
      min_date_cst, max_date_cst, dirty_rebuild, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(id) DO UPDATE SET
      schema_version = excluded.schema_version, timezone = excluded.timezone,
      watermark_started_at = excluded.watermark_started_at, watermark_rowid = excluded.watermark_rowid, watermark_run_id = excluded.watermark_run_id,
      legacy_chain_seq = excluded.legacy_chain_seq, total_source_runs = excluded.total_source_runs,
      total_legacy_estimated_runs = excluded.total_legacy_estimated_runs, total_legacy_estimated_chains = excluded.total_legacy_estimated_chains,
      legacy_window_end = excluded.legacy_window_end, codex_session_reset_count = excluded.codex_session_reset_count,
      naive_total_input_tokens = excluded.naive_total_input_tokens, naive_total_output_tokens = excluded.naive_total_output_tokens,
      min_date_cst = excluded.min_date_cst, max_date_cst = excluded.max_date_cst, dirty_rebuild = 0, updated_at = excluded.updated_at
  `).run(
    USAGE_ROLLUP_SCHEMA_VERSION, DEFAULT_USAGE_TIMEZONE,
    lastRow ? lastRow.started_at : meta?.watermark_started_at ?? null,
    lastRow ? lastRow.rowid : meta?.watermark_rowid ?? null,
    lastRow ? lastRow.id : meta?.watermark_run_id ?? null,
    computed.state.legacyChainSeq, Number(meta?.total_source_runs || 0) + rows.length,
    computed.state.legacyEstimatedRuns, computed.state.legacyChainSeq, computed.state.legacyWindowEnd,
    computed.state.codexSessionResetCount, computed.state.naiveTotalInputTokens, computed.state.naiveTotalOutputTokens,
    minDate, maxDate, new Date().toISOString()
  );
}

function rebuildUsageRollupInTx(sqliteDb) {
  sqliteDb.exec("DELETE FROM usage_hourly_rollup; DELETE FROM usage_codex_state; DELETE FROM usage_rollup_meta;");
  const earliestRunning = getEarliestRunning(sqliteDb);
  const rowsToSettle = listSettleableRuns(sqliteDb, null, earliestRunning);
  const computed = computeRunDeltas(rowsToSettle, { timeZone: DEFAULT_USAGE_TIMEZONE });
  persistSettledBatch(sqliteDb, null, rowsToSettle, computed);
  return { cacheMode: "full-rebuild", settledRows: rowsToSettle.length, meta: sqliteDb.prepare("SELECT * FROM usage_rollup_meta WHERE id = 1").get() };
}

export function rebuildUsageRollup(sqliteDb) {
  return runInTx(sqliteDb, "BEGIN IMMEDIATE", () => {
    ensureUsageRollupSchemaInTx(sqliteDb);
    return rebuildUsageRollupInTx(sqliteDb);
  });
}

function syncRollupWrite(sqliteDb) {
  return runInTx(sqliteDb, "BEGIN IMMEDIATE", () => {
    const freshMeta = sqliteDb.prepare("SELECT * FROM usage_rollup_meta WHERE id = 1").get();
    if (!freshMeta || Number(freshMeta.schema_version) !== USAGE_ROLLUP_SCHEMA_VERSION) {
      throw new Error("usage rollup schema mismatch");
    }
    const freshEarliest = getEarliestRunning(sqliteDb);
    if (needsFullRebuild(sqliteDb, freshMeta, freshEarliest)) {
      return rebuildUsageRollupInTx(sqliteDb).cacheMode;
    }
    const settleableRows = listSettleableRuns(sqliteDb, freshMeta, freshEarliest);
    if (!settleableRows.length) return "incremental-hit";
    const initialState = readCodexStateForRows(sqliteDb, settleableRows, freshMeta);
    const computed = computeRunDeltas(settleableRows, { timeZone: DEFAULT_USAGE_TIMEZONE, initialState });
    persistSettledBatch(sqliteDb, freshMeta, settleableRows, computed);
    return "incremental-sync";
  });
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
  return { sql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

export function queryUsageFromDb(sqliteDb, options = {}) {
  const startedPerfMs = performance.now();
  const parsed = parseUsageQueryOptions(options);

  // Non-default timezones (including half-hour zones) or exact ISO timestamp bounds fall back cleanly to aggregateUsage.
  if (parsed.timeZone !== DEFAULT_USAGE_TIMEZONE || parsed.fromBound?.kind === "ts" || parsed.toBound?.kind === "ts") {
    const rows = sqliteDb.prepare(`SELECT ${RUN_SELECT_COLUMNS} FROM runs ORDER BY started_at, rowid`).all();
    return aggregateUsage(rows, options);
  }

  let cacheMode = "incremental-hit";
  const { sql: whereSql, params } = buildRollupFilterWhere(parsed);
  const hasFilters = Boolean(whereSql);

  let snapshot = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let needWriteSync = false;
    let needSchemaInit = false;
    try {
      snapshot = runInTx(sqliteDb, "BEGIN", () => {
        const meta = sqliteDb.prepare("SELECT * FROM usage_rollup_meta WHERE id = 1").get();
        if (!meta || Number(meta.schema_version) !== USAGE_ROLLUP_SCHEMA_VERSION) {
          needSchemaInit = true;
          return null;
        }
        const earliestRunning = getEarliestRunning(sqliteDb);
        if (needsFullRebuild(sqliteDb, meta, earliestRunning) || hasSettleableRun(sqliteDb, meta, earliestRunning)) {
          needWriteSync = true;
          return null;
        }
        const rollupRows = sqliteDb
          .prepare(
            `SELECT hour_cst, date_cst, model_key, model_label, role_id,
                    runs, uncached_input_tokens, cache_read_tokens, output_tokens,
                    duration_ms, cache_covered_runs, cache_numerator, cache_denominator,
                    legacy_estimated_runs, variants_json, runtimes_json, legacy_chain_ids_json
             FROM usage_hourly_rollup ${whereSql}`
          )
          .all(...params);
        const optionModels = hasFilters
          ? sqliteDb.prepare("SELECT model_key AS key, MIN(model_label) AS label, SUM(runs) AS runs, SUM(total_tokens) AS totalTokens FROM usage_hourly_rollup GROUP BY model_key").all()
          : null;
        const optionRoles = hasFilters
          ? sqliteDb.prepare("SELECT role_id AS id, SUM(runs) AS runs, SUM(total_tokens) AS totalTokens FROM usage_hourly_rollup GROUP BY role_id").all()
          : null;
        const pendingTailRows = earliestRunning ? listPendingTailRuns(sqliteDb, meta) : [];
        const pendingComputed = pendingTailRows.length
          ? computeRunDeltas(pendingTailRows, { timeZone: DEFAULT_USAGE_TIMEZONE, initialState: readCodexStateForRows(sqliteDb, pendingTailRows, meta) })
          : null;
        return { meta, rollupRows, optionModels, optionRoles, pendingComputed };
      });
    } catch (err) {
      if (!isRollupSchemaError(err)) throw err;
      needSchemaInit = true;
    }

    if (needSchemaInit) {
      cacheMode = rebuildUsageRollup(sqliteDb).cacheMode;
      continue;
    }
    if (needWriteSync) {
      try {
        cacheMode = syncRollupWrite(sqliteDb);
      } catch (err) {
        if (!isRollupSchemaError(err)) throw err;
        cacheMode = rebuildUsageRollup(sqliteDb).cacheMode;
      }
      continue;
    }
    break;
  }

  if (!snapshot) {
    // Fallback if repeated concurrent writes invalidated the snapshot all 3 attempts.
    const rows = sqliteDb.prepare(`SELECT ${RUN_SELECT_COLUMNS} FROM runs ORDER BY started_at, rowid`).all();
    return aggregateUsage(rows, options);
  }

  const { meta, rollupRows, optionModels, optionRoles, pendingComputed } = snapshot;
  const pendingEntries = pendingComputed?.entries || [];
  const pendingState = pendingComputed?.state || null;
  const agg = createAggregator(parsed);
  agg.minDate = meta.min_date_cst || null;
  agg.maxDate = meta.max_date_cst || null;

  for (const r of rollupRows) {
    const stats = {
      runs: Number(r.runs || 0),
      uncachedInputTokens: Number(r.uncached_input_tokens || 0),
      cacheReadTokens: Number(r.cache_read_tokens || 0),
      outputTokens: Number(r.output_tokens || 0),
      durationMs: Number(r.duration_ms || 0),
      cacheCoveredRuns: Number(r.cache_covered_runs || 0),
      cacheNumerator: Number(r.cache_numerator || 0),
      cacheDenominator: Number(r.cache_denominator || 0),
      legacyEstimatedRuns: Number(r.legacy_estimated_runs || 0),
    };
    mergeIntoAggregator(agg, {
      dateKey: r.date_cst || null,
      hourKey: r.hour_cst || null,
      modelKey: r.model_key,
      modelLabel: r.model_label,
      roleId: r.role_id,
      stats,
      variants: safeJsonArray(r.variants_json),
      runtimes: safeJsonArray(r.runtimes_json),
      legacyChainIds: stats.legacyEstimatedRuns > 0 ? safeJsonArray(r.legacy_chain_ids_json) : [],
    });
    if (!hasFilters) {
      recordOption(agg, {
        modelKey: r.model_key,
        modelLabel: r.model_label,
        roleId: r.role_id,
        runs: stats.runs,
        totalTokens: stats.uncachedInputTokens + stats.cacheReadTokens + stats.outputTokens,
      });
    }
  }

  if (hasFilters) {
    for (const m of optionModels) {
      agg.allModels.set(m.key, { key: m.key, label: m.label, runs: Number(m.runs || 0), totalTokens: Number(m.totalTokens || 0) });
    }
    for (const r of optionRoles) {
      const info = parsed.roleInfoMap.get(r.id);
      agg.allRoles.set(r.id, { id: r.id, name: info?.name || r.id, title: info?.title || "", tier: info?.tier ?? 3, active: info ? info.active : false, runs: Number(r.runs || 0), totalTokens: Number(r.totalTokens || 0) });
    }
  }

  for (const e of pendingEntries) mergePendingEntry(agg, e);

  const metaStats = {
    totalSourceRuns: Number(meta.total_source_runs || 0) + pendingEntries.length,
    totalLegacyEstimatedRuns: pendingState ? pendingState.legacyEstimatedRuns : Number(meta.total_legacy_estimated_runs || 0),
    totalLegacyEstimatedChains: pendingState ? pendingState.legacyChainSeq : Number(meta.total_legacy_estimated_chains || 0),
    legacyWindowEnd: pendingState ? pendingState.legacyWindowEnd : meta.legacy_window_end || null,
    codexSessionResetCount: pendingState ? pendingState.codexSessionResetCount : Number(meta.codex_session_reset_count || 0),
    naiveTotalInputTokens: pendingState ? pendingState.naiveTotalInputTokens : Number(meta.naive_total_input_tokens || 0),
    naiveTotalOutputTokens: pendingState ? pendingState.naiveTotalOutputTokens : Number(meta.naive_total_output_tokens || 0),
  };

  return finalizePayload(agg, metaStats, cacheMode, startedPerfMs);
}
