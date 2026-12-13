import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";

const CODEX = "codex", AGY = "antigravity-cli";
const uuid = /([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.jsonl(?:\.zst)?$/i;
const key = (runtime, id) => `${runtime}:${id}`;
const exists = (err) => { if (!["ENOENT", "ENOTDIR"].includes(err.code)) throw err; };
const dirs = async (dir, recursive = false) => (await fs.readdir(dir, { withFileTypes: true, recursive }).catch(exists)) ?? [];

async function sources(codexDir, agyDir) {
  const sources = new Map();
  for (const f of await dirs(path.join(codexDir, "sessions"), true)) {
    const id = f.isFile() && uuid.exec(f.name)?.[1];
    if (!id) continue;
    const compressed = f.name.endsWith(".zst");
    const k = key(CODEX, id);
    if (!sources.has(k) || (sources.get(k).compressed && !compressed)) {
      sources.set(k, { id, runtime: CODEX, file: path.join(f.parentPath, f.name), compressed });
    }
  }
  for (const f of await dirs(path.join(agyDir, "brain"))) {
    if (!f.isDirectory()) continue;
    sources.set(key(AGY, f.name), { id: f.name, runtime: AGY,
      file: path.join(f.parentPath, f.name, ".system_generated", "logs", "transcript.jsonl"), compressed: false });
  }
  return sources;
}

function readCodexOwners(codexDir, identity) {
  let db;
  const roles = new Map(), parents = new Map();
  try {
    db = new DatabaseSync(path.join(codexDir, "state_5.sqlite"), { readOnly: true });
    for (const row of db.prepare("SELECT id, first_user_message FROM threads").iterate()) {
      const role = identity(row.first_user_message || "");
      if (role) roles.set(row.id, role);
    }
    for (const row of db.prepare("SELECT child_thread_id, parent_thread_id FROM thread_spawn_edges").iterate()) {
      parents.set(row.child_thread_id, row.parent_thread_id);
    }
  } catch { /* Older or busy state databases are optional. */ }
  finally { db?.close(); }
  return { roles, parents };
}

const usage = (u, runtime) => {
  const input = Number(u.input_tokens) || 0;
  const cache = Number(runtime === CODEX ? u.cached_input_tokens : u.cache_read_tokens) || 0;
  return [runtime === CODEX ? Math.max(0, input - cache) : input,
    runtime === CODEX ? Math.min(input, cache) : cache, Number(u.output_tokens) || 0];
};
const tokenCols = ["uncached_input_tokens", "cache_read_tokens", "output_tokens"];
const tally = (row, values, runtime, before) => tokenCols.forEach((col, i) => {
  row[col] = runtime === CODEX ? Math.max(0, values[i] - before[i]) : row[col] + values[i];
});

function parse(buf, row, runtime, role, partial, { exactSince, identity }) {
  // A Codex session spanning the cutoff requires a full rescan to subtract pre-cutover cumulative usage.
  let before = [0, 0, 0], seenUser = Boolean(partial?.role_id), logRole;
  for (const line of buf.toString("utf8").split("\n")) {
    if (!line || (runtime === CODEX && !/"(?:token_count|compacted|session_meta|user_message|message)"/.test(line))) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const p = event.payload;
    const type = event.type;
    const ts = event.timestamp || event.created_at;
    const iso = ts ? new Date(ts).toISOString() : null;
    if (iso) {
      if (!row.first_ts || iso < row.first_ts) row.first_ts = iso;
      if (!row.last_ts || iso > row.last_ts) row.last_ts = iso;
    }
    if (!role && !seenUser) {
      if (runtime === AGY && type === "USER_INPUT") {
        seenUser = true;
        logRole = identity(event.content) || (/^\s*\[CEO_URGENT_TRIAGE\]/.test(event.content) ? "ceo" : null);
      } else if (runtime === CODEX && (p?.type === "user_message" || (p?.type === "message" && p.role === "user"))) {
        const msg = p.message ?? (Array.isArray(p.content) ? p.content.map(v => v.text || "").join("\n") : p.content);
        // Codex writes an injected environment/developer-context message ahead of the first prompt.
        if (typeof msg === "string" && !/^\s*(?:<environment_context>|# AGENTS\.md instructions)/.test(msg)) {
          seenUser = true;
          logRole = identity(msg);
        }
      }
    }
    const u = runtime === CODEX ? (p?.type === "token_count" ? p.info?.total_token_usage : null)
      : (type === "PLANNER_RESPONSE" || type === "CHECKPOINT" ? event : null);
    if (iso && iso < exactSince) {
      if (runtime === CODEX && u) before = usage(u, runtime);
      continue;
    }
    if (u) tally(row, usage(u, runtime), runtime, before);
    if (runtime === CODEX ? type === "compacted" :
      type === "CHECKPOINT" && event.content?.includes("Resuming from a compaction")) row.compact_count++;
  }
  row.role_id = role || logRole || partial?.role_id || null;
}

async function readSource(source, stat, old, role, now, options) {
  const { runtime, id, file, compressed } = source;
  const mtime_ms = Math.trunc(stat.mtimeMs), size_bytes = stat.size;
  if (old?.source_path === file && old.mtime_ms === mtime_ms && old.size_bytes === size_bytes) {
    return role && role !== old.role_id ? { ...old, role_id: role, updated_at: now } : null;
  }
  const tail = !compressed && old?.source_path === file && size_bytes > old.size_bytes && (old.role_id || role) &&
    old.byte_offset > 0 && (runtime !== CODEX || old.first_ts >= options.exactSince);
  const start = tail ? old.byte_offset : 0;
  let buf;
  if (start) {
    const handle = await fs.open(file, "r");
    try {
      buf = Buffer.allocUnsafe(size_bytes - start);
      const { bytesRead } = await handle.read(buf, 0, buf.length, start);
      buf = buf.subarray(0, bytesRead);
    } finally { await handle.close(); }
  } else {
    buf = (await fs.readFile(file)).subarray(0, size_bytes);
  }
  if (compressed) buf = zstdDecompressSync(buf);
  // An active transcript can end mid-record. Immutable archives may end on a complete un-delimited record.
  const length = compressed ? buf.length : buf.lastIndexOf(10) + 1;
  const row = { uncached_input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, compact_count: 0,
    first_ts: null, last_ts: null, ...(tail ? old : {}), runtime, session_id: id, source_path: file,
    mtime_ms, size_bytes, byte_offset: compressed ? size_bytes : start + length, updated_at: now };
  parse(buf.subarray(0, length), row, runtime, role, tail ? old : null, options);
  return row;
}

const blank = () => ({ sessions: 0, uncachedInputTokens: 0, cacheReadTokens: 0, outputTokens: 0, compactCount: 0 });
const fields = Object.keys(blank());
const add = (a, b) => { for (const field of fields) a[field] += b[field]; };
const totals = (x) => {
  const input = x.uncachedInputTokens + x.cacheReadTokens;
  return { ...x, totalTokens: input + x.outputTokens, cacheHitRate: input ? x.cacheReadTokens / input : null };
};

export function createRoleMetricsService({
  db, registry, codexDir = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  agyDir = path.join(os.homedir(), ".gemini", "antigravity-cli"), now = Date.now,
  companyName = "Agent Company", coverage = {},
}) {
  const cutoff = Date.parse(coverage?.exactSince);
  const exactSince = Number.isFinite(cutoff) ? new Date(cutoff).toISOString() : "";
  const roleHeader = new RegExp("^" + RegExp.escape(`你是 ${companyName} 的员工：`) +
    "[^\\n`]*?`([a-z0-9-]+)`", "m");
  const identity = text => typeof text === "string" ? roleHeader.exec(text)?.[1] : null;
  const scope = JSON.stringify([companyName, exactSince]);
  let inFlight, refreshedAt = null, checkedAt = -Infinity, scanMs = 0, preCutover, snapshot, rosterKey;
  async function scan() {
    const start = performance.now(), stamp = new Date(now()).toISOString();
    const previousScope = db.getSchedulerState("role_metrics_scope");
    const sameScope = previousScope === scope;
    const retain = sameScope || (!previousScope && coverage?.inheritExistingCache === true);
    const cache = new Map(retain ? db.listSessionMetricsCache().map(row => [key(row.runtime, row.session_id), row]) : []);
    const owners = new Map(db.listMetricsSessionOwners().map(row => [key(row.runtime, row.session_id), row.role_id]));
    const listing = await sources(codexDir, agyDir);
    const stats = await Promise.all([...listing].map(async ([k, source]) => [k, await fs.stat(source.file).catch(exists)]));
    // Ownership is session-stable; the on-disk state database is only needed for new/unmapped files.
    const needsCodexOwners = stats.some(([k, stat]) => {
      const row = cache.get(k);
      return k.startsWith("codex:") && stat?.isFile() && !owners.has(k) &&
        (!row || (!row.role_id && (row.size_bytes !== stat.size || row.mtime_ms !== Math.trunc(stat.mtimeMs))));
    });
    const { roles, parents } = needsCodexOwners ? readCodexOwners(codexDir, identity) : { roles: new Map(), parents: new Map() };
    function owner(runtime, id, seen = new Set()) {
      const k = key(runtime, id), direct = owners.get(k);
      if (direct || runtime !== CODEX) return direct;
      if (seen.has(id)) return null;
      seen.add(id);
      const parent = parents.get(id);
      return roles.get(id) || (parent && owner(runtime, parent, seen)) || cache.get(k)?.role_id;
    }
    const rows = [];
    for (const [k, stat] of stats) {
      if (!stat?.isFile()) continue;
      const source = listing.get(k);
      const role = owners.get(k) || (source.runtime === CODEX &&
        (roles.get(source.id) || (parents.has(source.id) && owner(CODEX, parents.get(source.id))))) || cache.get(k)?.role_id;
      const row = await readSource(source, stat, cache.get(k), role, stamp, { exactSince, identity }).catch(exists);
      if (row) rows.push(row);
    }
    for (const row of rows) cache.set(key(row.runtime, row.session_id), row);
    for (const row of rows) {
      if (!row.role_id && row.runtime === CODEX) row.role_id = owner(CODEX, row.session_id) || null;
    }
    db.upsertSessionMetricsCache(rows, { scope: sameScope ? null : scope, reset: !retain });
    snapshot = undefined;
    refreshedAt = stamp;
    checkedAt = now();
    scanMs = performance.now() - start;
  }

  function summarize() {
    preCutover ??= new Map(db.listPreCutoverRoleIds(exactSince).map(r => [r.role_id, r.runs]));
    const live = registry.list().filter(role => role.temporary !== true);
    const roster = live.map(role => role.id).join(",");
    if (snapshot && roster === rosterKey) return snapshot;
    rosterKey = roster;
    const split = () => ({ codex: blank(), antigravity: blank() });
    const make = () => ({ ...blank(), firstTs: null, lastTs: null, breakdown: split() });
    const roles = new Map(live.map(role => [role.id, make()]));
    const summary = blank(), other = blank(), historical = new Map();
    for (const row of db.summarizeSessionMetrics(exactSince)) {
      const r = roles.get(row.role_id) ?? historical.get(row.role_id) ?? make();
      const values = { sessions: row.sessions, uncachedInputTokens: row.uncached_input_tokens,
        cacheReadTokens: row.cache_read_tokens, outputTokens: row.output_tokens, compactCount: row.compact_count };
      const first = row.first_ts < exactSince ? exactSince : row.first_ts;
      if (!r.firstTs || first < r.firstTs) r.firstTs = first;
      if (!r.lastTs || row.last_ts > r.lastTs) r.lastTs = row.last_ts;
      add(r, values);
      add(r.breakdown[row.runtime === CODEX ? "codex" : "antigravity"], values);
      if (roles.has(row.role_id)) add(summary, values);
      else {
        add(other, values);
        historical.set(row.role_id, r);
      }
    }
    return snapshot = {
      coverage: {
        exactSince: exactSince || null,
        exactSinceLocal: exactSince ? coverage.exactSinceLocal || exactSince.slice(0, 10) : null,
        preCutoverWindow: exactSince ? coverage.preCutoverWindow || null : null,
        preCutoverRuns: [...preCutover.values()].reduce((a, b) => a + b, 0),
      },
      summary: { ...totals(summary), activeRoleCount: live.length },
      other: { ...totals(other), roleCount: historical.size,
        topRoles: [...historical].map(([id, r]) => ({ id, ...totals(r) })).sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 5) },
      byRole: Object.fromEntries([...roles].map(([id, r]) => [id, { ...totals(r), hasPreCutoverRuns: preCutover.has(id),
        breakdown: { codex: totals(r.breakdown.codex), antigravity: totals(r.breakdown.antigravity) } }])),
      refreshedAt, scanMs,
    };
  }

  return {
    async getMetrics(force = false) {
      if (!inFlight && (force || now() - checkedAt >= 15_000)) inFlight = scan().finally(() => { inFlight = null; });
      await inFlight;
      return summarize();
    },
    pending: () => inFlight,
  };
}
