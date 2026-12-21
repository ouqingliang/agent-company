import { normalizeUsageModel } from "../shared/usage-model.mjs";

export const DEFAULT_USAGE_TIMEZONE = "Asia/Shanghai";
export const DEFAULT_USAGE_UTC_OFFSET = "+08:00";

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const formatters = new Map();

function getDateFormatter(timeZone) {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    formatters.set(timeZone, fmt);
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

function addDays(dateKey, days) {
  const d = new Date(`${dateKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function listDateKeys(minDate, maxDate, maxSpan = 366) {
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

/**
 * Deduplicate runs BEFORE applying any date/model/role filter so cumulative Codex
 * baselines never break across filter boundaries.
 */
export function computeRunDeltas(rows, { timeZone = DEFAULT_USAGE_TIMEZONE } = {}) {
  const lastBySession = new Map();
  const legacyChainsByKey = new Map();
  let legacyChainSeq = 0;
  let legacyEstimatedRuns = 0;
  let legacyWindowEnd = null;
  let codexSessionResetCount = 0;
  let naiveTotalInputTokens = 0;
  let naiveTotalOutputTokens = 0;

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
      }

      // Codex subset semantics: cache_read_tokens is a subset of input_tokens.
      cacheReadTokens = cacheKnown ? Math.min(dIn, dCache) : 0;
      uncachedInputTokens = cacheKnown ? Math.max(0, dIn - cacheReadTokens) : dIn;
      outputTokens = dOut;
    }

    entries.push({
      id: row.id,
      roleId,
      runtime,
      modelKey: modelInfo.key,
      modelLabel: modelInfo.label,
      rawModel: modelInfo.raw,
      startedMs: Number.isFinite(startedMs) ? startedMs : null,
      dateKey,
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
  };
}

export function aggregateUsage(rows, options = {}) {
  const timeZone = options.timeZone || DEFAULT_USAGE_TIMEZONE;
  const fromBound = parseBound(options.from);
  const toBound = parseBound(options.to);
  if (fromBound?.invalid) {
    const err = new Error(`无效的起始日期 from: ${fromBound.raw}`);
    err.status = 400;
    throw err;
  }
  if (toBound?.invalid) {
    const err = new Error(`无效的结束日期 to: ${toBound.raw}`);
    err.status = 400;
    throw err;
  }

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

  const computed = computeRunDeltas(rows, { timeZone });

  const allModels = new Map();
  const allRoles = new Map();
  let minDate = null;
  let maxDate = null;

  const summaryBucket = makeBucket();
  const dailyMap = new Map();
  const modelMap = new Map();
  const roleMap = new Map();
  const filteredChains = new Set();

  for (const e of computed.entries) {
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

  const summaryCore = finalizeBucket(summaryBucket);
  const grandTotal = summaryCore.totalTokens;

  // Build continuous daily series over the visible date window.
  const filteredDates = [...dailyMap.keys()].sort();
  let seriesStart = fromBound?.kind === "date" ? fromBound.value : filteredDates[0] || null;
  let seriesEnd = toBound?.kind === "date" ? toBound.value : filteredDates.at(-1) || null;
  if (seriesStart && !seriesEnd) seriesEnd = filteredDates.at(-1) || seriesStart;
  if (!seriesStart && seriesEnd) seriesStart = filteredDates[0] || seriesEnd;
  const daily =
    seriesStart && seriesEnd && seriesStart <= seriesEnd && filteredDates.length > 0
      ? listDateKeys(seriesStart, seriesEnd).map((date) => ({
          date,
          ...finalizeBucket(dailyMap.get(date) || makeBucket()),
        }))
      : [];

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
    .sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs);

  const byRole = [...roleMap.values()]
    .map((r) => {
      const core = finalizeBucket(r.bucket);
      const topModelEntry = [...r.models.values()].sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs)[0] || null;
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
    .sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs);

  const optionModels = [...allModels.values()].sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs);
  const optionRoles = [...allRoles.values()].sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs);

  return {
    timezone: timeZone,
    utcOffset: timeZone === DEFAULT_USAGE_TIMEZONE ? DEFAULT_USAGE_UTC_OFFSET : null,
    appliedFilters: {
      from: fromBound ? (fromBound.kind === "date" ? fromBound.value : fromBound.raw) : null,
      to: toBound ? (toBound.kind === "date" ? toBound.value : toBound.raw) : null,
      model: filterModel,
      role: filterRole,
    },
    dateRange: { min: minDate, max: maxDate },
    summary: {
      ...summaryCore,
      modelCount: byModel.length,
      roleCount: byRole.length,
    },
    daily,
    byModel,
    byRole,
    options: {
      models: optionModels,
      roles: optionRoles,
    },
    meta: {
      accounting: "codex-cumulative-dedup-and-delta",
      timezoneNote: `日期边界按 ${timeZone}${timeZone === DEFAULT_USAGE_TIMEZONE ? " (UTC+8)" : ""} 划分`,
      totalSourceRuns: computed.totalSourceRuns,
      legacyEstimatedRuns: summaryBucket.legacyEstimatedRuns,
      legacyEstimatedChains: filteredChains.size,
      totalLegacyEstimatedRuns: computed.totalLegacyEstimatedRuns,
      totalLegacyEstimatedChains: computed.totalLegacyEstimatedChains,
      legacyWindowEnd: computed.legacyWindowEnd,
      codexSessionResetCount: computed.codexSessionResetCount,
      naiveTotalInputTokens: computed.naiveTotalInputTokens,
      naiveTotalOutputTokens: computed.naiveTotalOutputTokens,
      generatedAt: new Date().toISOString(),
    },
  };
}
