import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { companyFiles } from "../shared/company-files.mjs";
import { assertSafeWorkspaceWrite, hasSensitiveCredentialSegment } from "../core/file-guard.mjs";

const scopes = ["topics", "journal", "archive", "skills", "experiments", "projects", "workspaces"];
export const DEFAULT_MAX_WORKSPACE_DOC_BYTES = 200 * 1024;
const MEMORY_SCHEMA_VERSION = 4;
const DECAY_FLOOR = 0.25;
const DECAY_HALF_LIFE_DAYS = 30;
const DECAY_LAMBDA = Math.LN2 / DECAY_HALF_LIFE_DAYS;
const REINFORCEMENT_ALPHA = 0.15;
const PARTIAL_BASE_RELEVANCE = 0.01;
const SCOPE_WEIGHTS = Object.freeze({
  skills: 1.5,
  topics: 1.2,
  projects: 1.2,
  journal: 1.0,
  experiments: 0.9,
  workspaces: 0.85,
  archive: 0.5,
});
const STATUS_WEIGHTS = Object.freeze({
  active: 1.0,
  archived: 0.55,
  superseded: 0.3,
});
const VALID_STATUSES = new Set(Object.keys(STATUS_WEIGHTS));
const VALID_FACT_ACTIONS = new Set(["ADD", "UPDATE", "INVALIDATE", "NOOP"]);
const DEFAULT_RELAPSE_OUTCOMES = Object.freeze(["relapse", "relapsed", "corrected", "failed", "regression"]);
const JOURNAL_DATE_RE = /(?:^|\/)(\d{4}-\d{2}-\d{2})\.md$/;
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const allCjk = new RegExp(cjk, "gu");
const tokenize = text => text.replace(allCjk, " $& ");

function resolveMaxWorkspaceDocBytes(option, companyConfig) {
  const raw = option !== undefined ? option : companyConfig?.memory?.maxWorkspaceDocBytes;
  if (raw === undefined) return DEFAULT_MAX_WORKSPACE_DOC_BYTES;
  if (raw === null || raw === 0 || raw === Infinity) return Infinity;
  const num = Number(raw);
  if (Number.isFinite(num) && num > 0) return Math.floor(num);
  return DEFAULT_MAX_WORKSPACE_DOC_BYTES;
}

function splitTextIntoByteChunks(text, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || Buffer.byteLength(text, "utf8") <= maxBytes) {
    return [text];
  }
  const chunks = [];
  const lines = text.split(/(?<=\n)/);
  let current = "";
  let currentBytes = 0;

  const pushCurrent = () => {
    if (current) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
  };

  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (lineBytes <= maxBytes) {
      if (currentBytes + lineBytes > maxBytes) pushCurrent();
      current += line;
      currentBytes += lineBytes;
      continue;
    }
    pushCurrent();
    let part = "";
    let partBytes = 0;
    for (const ch of line) {
      const chBytes = Buffer.byteLength(ch, "utf8");
      if (part && partBytes + chBytes > maxBytes) {
        chunks.push(part);
        part = "";
        partBytes = 0;
      }
      part += ch;
      partBytes += chBytes;
    }
    if (part) chunks.push(part);
  }
  pushCurrent();
  return chunks.length ? chunks : [""];
}

export function parseMemoryFrontmatter(raw) {
  const defaults = { status: "active", supersededBy: "", importance: 1.0 };
  if (typeof raw !== "string" || !raw) return defaults;
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const head = text.slice(0, 4096);
  const openMatch = head.match(/^---[ \t]*\r?\n/);
  if (!openMatch) return defaults;
  const bodyStart = openMatch[0].length;
  const rest = head.slice(bodyStart);
  const closeMatch = rest.match(/(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/);
  if (!closeMatch) return defaults;
  const block = rest.slice(0, closeMatch.index);
  let status = "active";
  let supersededBy = "";
  let importance = 1.0;
  for (const line of block.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim().toLowerCase();
    let val = trimmed.slice(colon + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }
    if (key === "status") {
      const normalized = val.toLowerCase();
      if (VALID_STATUSES.has(normalized)) status = normalized;
    } else if (key === "superseded_by" || key === "supersededby") {
      supersededBy = val;
    } else if (key === "importance") {
      const parsed = Number(val);
      if (Number.isFinite(parsed) && parsed > 0) {
        importance = Math.min(100, Math.max(0.01, parsed));
      }
    }
  }
  return { status, supersededBy, importance };
}

export function computeTimeDecay(ageMs) {
  const ageDays = Math.max(0, Number(ageMs || 0) / 86_400_000);
  return DECAY_FLOOR + (1 - DECAY_FLOOR) * Math.exp(-DECAY_LAMBDA * ageDays);
}

export function computeAccessReinforcement(accessCount) {
  const count = Math.max(0, Number(accessCount || 0));
  return 1 + REINFORCEMENT_ALPHA * Math.log1p(count);
}

function effectiveDocumentTimestampMs(row) {
  const mtimeMs = Number(row.mtime_ms || 0);
  if (row.scope === "journal") {
    const m = JOURNAL_DATE_RE.exec(String(row.path || ""));
    if (m) {
      const parsed = Date.parse(`${m[1]}T23:59:59.999Z`);
      if (Number.isFinite(parsed)) {
        return mtimeMs > 0 ? Math.min(mtimeMs, parsed) : parsed;
      }
    }
  }
  return mtimeMs;
}

function computeCompositeMultiplier(row, nowMs) {
  const scopeWeight = SCOPE_WEIGHTS[row.scope] ?? 1.0;
  const rawImportance = Number(row.importance);
  const importance = Number.isFinite(rawImportance) && rawImportance > 0 ? rawImportance : 1.0;
  const docTs = effectiveDocumentTimestampMs(row);
  const ageMs = docTs > 0 ? Math.max(0, nowMs - docTs) : 0;
  const timeDecay = computeTimeDecay(ageMs);
  const reinforcement = computeAccessReinforcement(row.access_count);
  const statusWeight = STATUS_WEIGHTS[row.status] ?? 1.0;
  return scopeWeight * importance * timeDecay * reinforcement * statusWeight;
}

function searchHit(row, terms, score) {
  const raw = row.raw_content;
  let first = 0;
  if (row.token_offset != null && row.token_offset >= 0) {
    // SQLite counts code points in the indexed text, with two extra spaces per CJK character.
    let remaining = row.token_offset;
    for (const char of raw) {
      remaining -= cjk.test(char) ? 3 : 1;
      if (remaining < 0) break;
      first += char.length;
    }
  } else {
    const lower = raw.toLowerCase();
    const offsets = terms.map(term => lower.indexOf(term)).filter(offset => offset >= 0);
    first = offsets.length ? Math.min(...offsets) : 0;
  }
  const start = Math.max(0, first - 55), end = Math.min(raw.length, first + 120);
  const excerpt = raw.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "").replace(/\s+/g, " ").trim();
  const snippet = (start ? "…" : "") + excerpt + (end < raw.length ? "…" : "");
  const status = VALID_STATUSES.has(row.status) ? row.status : "active";
  const supersededBy = String(row.superseded_by || "").trim() || null;
  return {
    path: row.path,
    scope: row.scope,
    score,
    line: raw.slice(0, first).split(/\r\n|[\r\n]/).length,
    snippet,
    status,
    supersededBy,
    accessCount: Math.max(0, Number(row.access_count || 0)),
    importance: Number.isFinite(Number(row.importance)) && Number(row.importance) > 0 ? Number(row.importance) : 1.0,
  };
}

/**
 * Standalone Git-backed Agent Knowledge & Memory Repository.
 * NOTE: These `.md` files are the AGENTS' internal knowledge substrate —
 * humans interact with CEO, not by manually reading raw agent markdown files.
 */
export class MemoryStore {
  constructor(
    memoryDir,
    {
      companyDir = null,
      companyConfig,
      ftsDbPath = null,
      maxWorkspaceDocBytes = undefined,
      chunkOversized = undefined,
      onOversized = null,
    } = {}
  ) {
    this.memoryDir = path.resolve(memoryDir);
    this.companyDir = path.resolve(companyDir || path.dirname(this.memoryDir));
    this.companyConfig = companyConfig;
    this.ftsDbPath = ftsDbPath ?? path.join(this.companyDir, "runtime", "memory-fts.sqlite");
    this.maxWorkspaceDocBytes = resolveMaxWorkspaceDocBytes(maxWorkspaceDocBytes, companyConfig);
    this.chunkOversized = chunkOversized !== undefined
      ? Boolean(chunkOversized)
      : Boolean(companyConfig?.memory?.chunkOversized);
    this.onOversized = typeof onOversized === "function" ? onOversized : null;
    this.indexedSkippedOversized = [];
    this.indexedChunkedOversized = [];
    this._warnedOversizedKeys = new Set();
    this.fts = null;
    this.indexPath = path.join(this.memoryDir, "INDEX.md");
    this.topicsDir = path.join(this.memoryDir, "topics");
    this.journalDir = path.join(this.memoryDir, "journal");
    this.ensureDirs();
  }

  ensureDirs() {
    for (const d of [this.memoryDir, this.topicsDir, this.journalDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    if (!fs.existsSync(this.indexPath)) {
      fs.writeFileSync(this.checkedWritePath(this.indexPath), "# Agent Knowledge Index (INDEX.md)\n", "utf8");
    }
  }

  getIndexText() {
    this.ensureDirs();
    return fs.readFileSync(this.indexPath, "utf8");
  }

  listFiles() {
    this.ensureDirs();
    const out = [{ relPath: "INDEX.md", group: "index", name: "INDEX.md" }];
    for (const [dir, group] of [
      [this.topicsDir, "topics"],
      [this.journalDir, "journal"],
    ]) {
      if (!fs.existsSync(dir)) continue;
      const files = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".md"))
        .sort();
      if (group === "journal") files.reverse();
      for (const f of files) out.push({ relPath: `${group}/${f}`, group, name: f });
    }
    return out;
  }

  resolveSafePath(relPath) {
    const cleaned = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleaned.endsWith(".md")) throw new Error("仅允许访问 .md 记忆文件");
    const full = path.resolve(this.memoryDir, cleaned);
    if (!full.startsWith(this.memoryDir)) throw new Error("非法记忆路径");
    return full;
  }

  readFile(relPath) {
    const full = this.resolveSafePath(relPath);
    if (!fs.existsSync(full)) throw new Error(`记忆文件不存在: ${relPath}`);
    return fs.readFileSync(full, "utf8");
  }

  checkedWritePath(file, role, { bytes = null } = {}) {
    const checked = assertSafeWorkspaceWrite(file, {
      paths: { companyDir: this.companyDir },
      companyConfig: this.companyConfig,
      role,
      ...(bytes !== null ? { bytes } : {}),
    });
    if (!checked.ok) throw Object.assign(new Error(checked.error), { status: checked.status });
    return file;
  }

  writeFile(relPath, content, { role } = {}) {
    const text = String(content ?? "");
    const bytes = Buffer.byteLength(text, "utf8");
    const full = this.checkedWritePath(this.resolveSafePath(relPath), role, { bytes });
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text, "utf8");
    return { relPath, bytes };
  }

  appendJournal({ roleId = "system", text }) {
    this.ensureDirs();
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const hhmm = now.toISOString().slice(11, 16);
    const filePath = this.checkedWritePath(path.join(this.journalDir, `${day}.md`));
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, `# ${day} 公司流水日志\n\n`, "utf8");
    }
    const line = `- [${hhmm}][${roleId}] ${String(text || "").trim()}\n`;
    fs.appendFileSync(filePath, line, "utf8");
    return { relPath: `journal/${day}.md`, line };
  }

  close() {
    this.fts?.close();
    this.fts = null;
  }

  _migrateSchema(db) {
    const version = db.prepare("PRAGMA user_version").get().user_version;
    if (version < 2) {
      db.exec(`DROP TABLE IF EXISTS memory_fts;
        CREATE VIRTUAL TABLE memory_fts USING fts5(
          path UNINDEXED, scope UNINDEXED, mtime_ms UNINDEXED, size UNINDEXED,
          raw_content UNINDEXED, tokenized_content, tokenized_path, tokenize='unicode61 remove_diacritics 1');`);
    }
    if (version < 3) {
      db.exec(`CREATE TABLE IF NOT EXISTS memory_meta (
        path TEXT PRIMARY KEY,
        access_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at INTEGER,
        importance REAL NOT NULL DEFAULT 1.0,
        status TEXT NOT NULL DEFAULT 'active',
        superseded_by TEXT NOT NULL DEFAULT ''
      );`);
    }
    if (version < MEMORY_SCHEMA_VERSION) {
      db.exec(`CREATE TABLE IF NOT EXISTS memory_facts (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        fact_key TEXT NOT NULL,
        content TEXT NOT NULL,
        source_ref TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        valid_at INTEGER NOT NULL,
        invalid_at INTEGER,
        superseded_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_facts_active_key
        ON memory_facts(topic, subject, fact_key, status);
      CREATE TABLE IF NOT EXISTS rule_telemetry (
        id TEXT PRIMARY KEY,
        rule_id TEXT NOT NULL,
        run_id TEXT NOT NULL DEFAULT '',
        role_id TEXT NOT NULL DEFAULT '',
        project_slug TEXT NOT NULL DEFAULT '',
        mounted_at INTEGER NOT NULL,
        outcome TEXT NOT NULL DEFAULT 'mounted',
        feedback_event_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_rule_telemetry_rule_mounted
        ON rule_telemetry(rule_id, mounted_at DESC);
      CREATE INDEX IF NOT EXISTS idx_rule_telemetry_run
        ON rule_telemetry(run_id, rule_id);
      PRAGMA user_version = ${MEMORY_SCHEMA_VERSION}`);
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_rule_telemetry_rule_feedback
      ON rule_telemetry(rule_id, feedback_event_id)
      WHERE feedback_event_id IS NOT NULL`);
  }

  _openDb() {
    if (!this.fts) {
      fs.mkdirSync(path.dirname(this.ftsDbPath), { recursive: true });
      this.fts = new DatabaseSync(this.ftsDbPath);
      this.fts.exec("PRAGMA busy_timeout = 3000");
    }
    const db = this.fts;
    const version = db.prepare("PRAGMA user_version").get().user_version;
    if (version < MEMORY_SCHEMA_VERSION) {
      db.exec("BEGIN IMMEDIATE");
      try {
        this._migrateSchema(db);
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    }
    return db;
  }

  _emitOversizedWarning(entry) {
    const key = `${entry.path}:${entry.mtimeMs}:${entry.size}:${entry.mode}`;
    if (this._warnedOversizedKeys.has(key)) return;
    this._warnedOversizedKeys.add(key);
    if (this.onOversized) {
      this.onOversized(entry);
    } else if (entry.mode === "skipped") {
      console.warn(
        `[memory-store] 跳过超大文档索引: ${entry.path} (${entry.size}B > ${entry.maxBytes}B)，可调大 maxWorkspaceDocBytes 或启用 chunkOversized`
      );
    }
  }

  _syncSearchIndex() {
    const db = this._openDb();
    const sources = [
      ["topics", this.memoryDir, "INDEX.md"], ["topics", this.topicsDir, "*.md"], ["journal", this.journalDir, "*.md"],
      ["archive", path.join(this.companyDir, "archive"), "**/*.md"], ["skills", path.join(this.companyDir, "skills"), "*/SKILL.md"],
      ["experiments", path.join(this.companyDir, "projects"), "*/experiments.jsonl"],
      ["projects", path.join(this.companyDir, "projects"), "*/README.md"],
      ["projects", path.join(this.companyDir, "projects"), "*/doc/**/*.md"],
      ["projects", path.join(this.companyDir, "projects"), "*/daily-notes/*.md"],
      ["workspaces", path.join(this.companyDir, "workspaces"), "*/SUMMARY.md"],
      ["workspaces", path.join(this.companyDir, "workspaces"), "*/*/SUMMARY.md"],
      ["workspaces", path.join(this.companyDir, "workspaces"), "*/*/*/SUMMARY.md"],
    ];
    const skippedOversized = [];
    const chunkedOversized = [];
    const pendingWarnings = [];
    db.exec("BEGIN IMMEDIATE");
    try {
      this._migrateSchema(db);
      const upsertMeta = db.prepare(`INSERT INTO memory_meta(path, access_count, last_accessed_at, importance, status, superseded_by)
        VALUES(?, 0, NULL, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
          importance = excluded.importance,
          status = excluded.status,
          superseded_by = excluded.superseded_by`);
      const removeMeta = db.prepare("DELETE FROM memory_meta WHERE path = ?");
      const metaPaths = new Set(db.prepare("SELECT path FROM memory_meta").all().map((r) => r.path));
      const known = new Map();
      for (const row of db.prepare("SELECT rowid, path, mtime_ms, size, raw_content FROM memory_fts").all()) {
        const list = known.get(row.path);
        if (list) list.push(row);
        else known.set(row.path, [row]);
      }
      const insert = db.prepare("INSERT INTO memory_fts(path, scope, mtime_ms, size, raw_content, tokenized_content, tokenized_path) VALUES(?,?,?,?,?,?,?)");
      const remove = db.prepare("DELETE FROM memory_fts WHERE rowid = ?");
      for (const [scope, dir, pattern] of sources) {
        for (const file of companyFiles(dir, pattern)) {
          const rel = path.relative(this.companyDir, file).split(path.sep).join("/");
          if (scope === "workspaces" || scope === "projects") {
            const parts = rel.split("/");
            if (parts.some((p) => p === "evidence" || p === "logs") || hasSensitiveCredentialSegment(rel)) {
              continue;
            }
          }
          const prevRows = known.get(rel);
          const prev = prevRows?.[0];
          try {
            const stat = fs.statSync(file);
            const isOversized = (scope === "workspaces" || scope === "projects")
              && Number.isFinite(this.maxWorkspaceDocBytes)
              && stat.size > this.maxWorkspaceDocBytes;
            if (isOversized && !this.chunkOversized) {
              const entry = {
                path: rel,
                scope,
                size: stat.size,
                mtimeMs: stat.mtimeMs,
                maxBytes: this.maxWorkspaceDocBytes,
                mode: "skipped",
              };
              skippedOversized.push(entry);
              pendingWarnings.push(entry);
              if (prevRows) {
                for (const row of prevRows) remove.run(row.rowid);
                removeMeta.run(rel);
                known.delete(rel);
              }
              continue;
            }
            const unchanged = prev
              && prev.mtime_ms === stat.mtimeMs
              && prev.size === stat.size
              && (isOversized ? prevRows.length > 1 : prevRows.length === 1);
            if (!unchanged) {
              const raw = fs.readFileSync(file, "utf8");
              const meta = parseMemoryFrontmatter(raw);
              if (prevRows) {
                for (const row of prevRows) remove.run(row.rowid);
              }
              if (isOversized && this.chunkOversized) {
                const chunks = splitTextIntoByteChunks(raw, this.maxWorkspaceDocBytes);
                for (const chunk of chunks) {
                  insert.run(rel, scope, stat.mtimeMs, stat.size, chunk, tokenize(chunk), tokenize(rel));
                }
                const entry = {
                  path: rel,
                  scope,
                  size: stat.size,
                  mtimeMs: stat.mtimeMs,
                  maxBytes: this.maxWorkspaceDocBytes,
                  chunks: chunks.length,
                  mode: "chunked",
                };
                chunkedOversized.push(entry);
                pendingWarnings.push(entry);
              } else {
                insert.run(rel, scope, stat.mtimeMs, stat.size, raw, tokenize(raw), tokenize(rel));
              }
              upsertMeta.run(rel, meta.importance, meta.status, meta.supersededBy);
              metaPaths.add(rel);
            } else {
              if (isOversized && this.chunkOversized) {
                chunkedOversized.push({
                  path: rel,
                  scope,
                  size: stat.size,
                  mtimeMs: stat.mtimeMs,
                  maxBytes: this.maxWorkspaceDocBytes,
                  chunks: prevRows.length,
                  mode: "chunked",
                });
              }
              if (!metaPaths.has(rel)) {
                const meta = parseMemoryFrontmatter(prev.raw_content);
                upsertMeta.run(rel, meta.importance, meta.status, meta.supersededBy);
                metaPaths.add(rel);
              }
            }
            known.delete(rel);
          } catch (err) {
            if (err.code !== "ENOENT") throw err;
          }
        }
      }
      for (const rows of known.values()) {
        for (const row of rows) {
          remove.run(row.rowid);
          removeMeta.run(row.path);
        }
      }
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    this.indexedSkippedOversized = skippedOversized;
    this.indexedChunkedOversized = chunkedOversized;
    for (const entry of pendingWarnings) this._emitOversizedWarning(entry);
    return db;
  }

  _recordSearchAccesses(db, paths, nowMs) {
    if (!paths.length) return;
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const stmt = db.prepare("UPDATE memory_meta SET access_count = access_count + 1, last_accessed_at = ? WHERE path = ?");
        for (const p of paths) stmt.run(nowMs, p);
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    } catch {
      // Never block search results on concurrent lock / read-only DB errors.
    }
  }

  search(query, { limit = 10, scope = "all", includeArchive = false, now = null, noTrack = false } = {}) {
    const q = String(query ?? "").replaceAll("\0", " ").trim();
    if (!q) throw Object.assign(new Error("搜索词不能为空"), { status: 400 });
    if (scope !== "all" && !scopes.includes(scope)) throw Object.assign(new Error("无效的记忆检索范围"), { status: 400 });
    limit = Number.isFinite(Number(limit)) ? Math.min(50, Math.max(1, Math.trunc(Number(limit)))) : 10;
    const nowMs = now != null && Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const db = this._syncSearchIndex();
    const terms = [...new Set(q.toLowerCase().split(/\s+/))];
    const match = terms.map(term => '"' + tokenize(term).replaceAll('"', '""') + '"').join(" ");
    const scopeFilter = "(f.scope = $scope OR ($scope = 'all' AND (f.scope != 'archive' OR $archive)))";
    const filters = { scope, archive: Number(includeArchive) };
    const candidateLimit = Math.min(1000, Math.max(limit * 20, 200));
    const marker = crypto.randomUUID();
    const ftsRows = db.prepare(`SELECT f.path, f.scope, f.mtime_ms, f.raw_content,
        -f.rank AS bm25_relevance,
        instr(highlight(memory_fts, 5, ?, ''), ?) - 1 AS token_offset,
        COALESCE(m.access_count, 0) AS access_count,
        COALESCE(m.importance, 1.0) AS importance,
        COALESCE(m.status, 'active') AS status,
        COALESCE(m.superseded_by, '') AS superseded_by
      FROM memory_fts f
      LEFT JOIN memory_meta m ON m.path = f.path
      WHERE memory_fts MATCH ? AND ${scopeFilter}
      ORDER BY f.rank ASC, f.path ASC
      LIMIT ?`).all(filters, marker, marker, match, candidateLimit);

    const bestByPath = new Map();
    for (const row of ftsRows) {
      const bm25 = Math.max(1e-6, Number(row.bm25_relevance || 0));
      const score = bm25 * computeCompositeMultiplier(row, nowMs);
      const hit = searchHit(row, terms, score);
      const prev = bestByPath.get(hit.path);
      if (!prev || hit.score > prev.score) bestByPath.set(hit.path, hit);
    }
    const scoredHits = [...bestByPath.values()];
    scoredHits.sort((a, b) => (b.score - a.score) || a.path.localeCompare(b.path));
    const results = scoredHits.slice(0, limit);

    if (results.length < limit) {
      const seen = new Set(results.map(hit => hit.path));
      const partialRows = db.prepare(`SELECT f.path, f.scope, f.mtime_ms, f.raw_content,
          COALESCE(m.access_count, 0) AS access_count,
          COALESCE(m.importance, 1.0) AS importance,
          COALESCE(m.status, 'active') AS status,
          COALESCE(m.superseded_by, '') AS superseded_by
        FROM memory_fts f
        LEFT JOIN memory_meta m ON m.path = f.path
        WHERE ${scopeFilter}
          AND (instr(lower(f.path), $term) OR instr(lower(f.raw_content), $term))`)
        .all({ ...filters, term: terms[0] });
      const bestPartialByPath = new Map();
      for (const row of partialRows) {
        if (seen.has(row.path)) continue;
        const lower = (row.path + "\n" + row.raw_content).toLowerCase();
        if (!terms.every(term => lower.includes(term))) continue;
        const score = PARTIAL_BASE_RELEVANCE * computeCompositeMultiplier(row, nowMs);
        const hit = searchHit(row, terms, score);
        const prev = bestPartialByPath.get(hit.path);
        if (!prev || hit.score > prev.score) bestPartialByPath.set(hit.path, hit);
      }
      const scoredPartials = [...bestPartialByPath.values()];
      scoredPartials.sort((a, b) => (b.score - a.score) || a.path.localeCompare(b.path));
      for (const hit of scoredPartials) {
        results.push(hit);
        if (results.length === limit) break;
      }
    }

    if (!noTrack) {
      this._recordSearchAccesses(db, results.map((hit) => hit.path), nowMs);
    }
    return results;
  }

  _decideFactActionLocked(db, input = {}) {
    const topic = String(input.topic ?? "").trim();
    const subject = String(input.subject ?? "").trim();
    const factKey = String(input.factKey ?? input.fact_key ?? "").trim();
    const content = String(input.content ?? "").trim();
    const explicitAction = input.action ? String(input.action).trim().toUpperCase() : null;
    if (explicitAction && !VALID_FACT_ACTIONS.has(explicitAction)) {
      throw Object.assign(new Error(`无效的事实动作: ${explicitAction}`), { status: 400 });
    }
    if (!factKey) {
      throw Object.assign(new Error("factKey 不能为空"), { status: 400 });
    }
    const rawTopK = input.topK ?? this.companyConfig?.memory?.dedupTopK;
    const topK = Number.isFinite(Number(rawTopK)) && Number(rawTopK) > 0 ? Math.floor(Number(rawTopK)) : null;

    let candidates;
    if (Array.isArray(input.existingFacts)) {
      candidates = input.existingFacts.filter((f) =>
        f && f.status === "active"
        && String(f.topic ?? "").trim() === topic
        && String(f.subject ?? "").trim() === subject
        && String(f.fact_key ?? f.factKey ?? "").trim() === factKey
      );
      if (topK) candidates = candidates.slice(0, topK);
    } else {
      const sql = `SELECT * FROM memory_facts
        WHERE status = 'active' AND topic = ? AND subject = ? AND fact_key = ?
        ORDER BY valid_at DESC, created_at DESC` + (topK ? " LIMIT ?" : "");
      candidates = topK
        ? db.prepare(sql).all(topic, subject, factKey, topK)
        : db.prepare(sql).all(topic, subject, factKey);
    }
    const target = candidates[0] || null;

    if (explicitAction) {
      if (explicitAction === "INVALIDATE" && !target) {
        return { action: "NOOP", target: null, candidates, reason: "no_active_fact" };
      }
      if (explicitAction === "UPDATE" && !target) {
        return { action: "ADD", target: null, candidates, reason: "no_active_fact_to_update" };
      }
      return { action: explicitAction, target, candidates, reason: "explicit" };
    }
    if (input.invalidate === true || String(input.status || "").trim().toLowerCase() === "invalidated") {
      return target
        ? { action: "INVALIDATE", target, candidates, reason: "explicit_invalidate" }
        : { action: "NOOP", target: null, candidates, reason: "no_active_fact" };
    }
    if (!target) {
      return { action: "ADD", target: null, candidates, reason: "new_fact" };
    }
    if (String(target.content ?? "").trim() === content) {
      return { action: "NOOP", target, candidates, reason: "identical_content" };
    }
    return { action: "UPDATE", target, candidates, reason: "content_changed" };
  }

  decideFactAction(input = {}) {
    const db = this._openDb();
    return this._decideFactActionLocked(db, input);
  }

  upsertFact(input = {}) {
    const db = this._openDb();
    const topic = String(input.topic ?? "").trim();
    const subject = String(input.subject ?? "").trim();
    const factKey = String(input.factKey ?? input.fact_key ?? "").trim();
    const content = String(input.content ?? "").trim();
    const sourceRef = String(input.sourceRef ?? input.source_ref ?? "").trim();
    const nowMs = input.now != null && Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
    const validAt = input.validAt != null && Number.isFinite(Number(input.validAt))
      ? Number(input.validAt)
      : input.valid_at != null && Number.isFinite(Number(input.valid_at))
        ? Number(input.valid_at)
        : nowMs;

    db.exec("BEGIN IMMEDIATE");
    try {
      const decision = this._decideFactActionLocked(db, { ...input, topic, subject, factKey, content });
      if (decision.action === "NOOP") {
        db.exec("COMMIT");
        return { action: "NOOP", reason: decision.reason, fact: decision.target, supersededId: null };
      }

      if (decision.action === "INVALIDATE") {
        const ids = decision.candidates.map((c) => c.id);
        const stmt = db.prepare(`UPDATE memory_facts
          SET status = 'invalidated', invalid_at = ?, updated_at = ?
          WHERE id = ?`);
        for (const id of ids) stmt.run(nowMs, nowMs, id);
        const updated = db.prepare("SELECT * FROM memory_facts WHERE id = ?").get(decision.target.id);
        db.exec("COMMIT");
        return { action: "INVALIDATE", reason: decision.reason, fact: updated, invalidatedIds: ids, supersededId: decision.target.id };
      }

      const newId = String(input.id || `fact-${crypto.randomUUID()}`);
      let supersededIds = [];
      if (decision.action === "UPDATE") {
        supersededIds = decision.candidates.map((c) => c.id);
        const supersedeStmt = db.prepare(`UPDATE memory_facts
          SET status = 'superseded', invalid_at = ?, superseded_by = ?, updated_at = ?
          WHERE id = ?`);
        for (const oldId of supersededIds) {
          supersedeStmt.run(nowMs, newId, nowMs, oldId);
        }
      }
      db.prepare(`INSERT INTO memory_facts
        (id, topic, subject, fact_key, content, source_ref, status, valid_at, invalid_at, superseded_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', ?, NULL, NULL, ?, ?)`).run(
        newId, topic, subject, factKey, content, sourceRef, validAt, nowMs, nowMs
      );
      const inserted = db.prepare("SELECT * FROM memory_facts WHERE id = ?").get(newId);
      db.exec("COMMIT");
      return {
        action: decision.action,
        reason: decision.reason,
        fact: inserted,
        supersededId: supersededIds[0] || null,
        supersededIds,
      };
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  listFacts({ topic, subject, factKey, fact_key, status = "active", includeHistory = false } = {}) {
    const db = this._openDb();
    const where = [];
    const params = [];
    if (topic !== undefined && topic !== null) {
      where.push("topic = ?");
      params.push(String(topic).trim());
    }
    if (subject !== undefined && subject !== null) {
      where.push("subject = ?");
      params.push(String(subject).trim());
    }
    const fk = factKey ?? fact_key;
    if (fk !== undefined && fk !== null) {
      where.push("fact_key = ?");
      params.push(String(fk).trim());
    }
    if (!includeHistory && status) {
      where.push("status = ?");
      params.push(String(status).trim());
    }
    const sql = `SELECT * FROM memory_facts${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY valid_at DESC, created_at DESC`;
    return db.prepare(sql).all(...params);
  }

  recordRuleMount({
    id,
    ruleId,
    rule_id,
    runId,
    run_id,
    roleId,
    role_id,
    projectSlug,
    project_slug,
    mountedAt,
    mounted_at,
    outcome = "mounted",
    feedbackEventId = null,
    feedback_event_id = null,
  } = {}) {
    const db = this._openDb();
    const resolvedRuleId = String(ruleId ?? rule_id ?? "").trim();
    if (!resolvedRuleId) throw Object.assign(new Error("ruleId 不能为空"), { status: 400 });
    const rowId = String(id || `rt-${crypto.randomUUID()}`);
    const ts = mountedAt ?? mounted_at;
    const resolvedMountedAt = ts != null && Number.isFinite(Number(ts)) ? Number(ts) : Date.now();
    const resolvedRunId = String(runId ?? run_id ?? "").trim();
    const resolvedRoleId = String(roleId ?? role_id ?? "").trim();
    const resolvedProjectSlug = String(projectSlug ?? project_slug ?? "").trim();
    const resolvedOutcome = String(outcome || "mounted").trim();
    const resolvedFeedbackId = feedbackEventId ?? feedback_event_id ?? null;

    db.prepare(`INSERT INTO rule_telemetry
      (id, rule_id, run_id, role_id, project_slug, mounted_at, outcome, feedback_event_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      rowId, resolvedRuleId, resolvedRunId, resolvedRoleId, resolvedProjectSlug, resolvedMountedAt, resolvedOutcome, resolvedFeedbackId
    );
    return db.prepare("SELECT * FROM rule_telemetry WHERE id = ?").get(rowId);
  }

  recordRuleFeedback({
    id,
    ruleId,
    rule_id,
    runId,
    run_id,
    roleId,
    role_id,
    projectSlug,
    project_slug,
    mountedAt,
    mounted_at,
    outcome,
    feedbackEventId = null,
    feedback_event_id = null,
  } = {}) {
    const db = this._openDb();
    const resolvedOutcome = String(outcome ?? "").trim();
    if (!resolvedOutcome) throw Object.assign(new Error("outcome 不能为空"), { status: 400 });
    const resolvedFeedbackId = feedbackEventId ?? feedback_event_id ?? null;
    const resolvedFeedbackKey = resolvedFeedbackId !== null && resolvedFeedbackId !== undefined
      ? String(resolvedFeedbackId).trim() || null
      : null;
    const resolvedRuleId = String(ruleId ?? rule_id ?? "").trim();
    const resolvedRunId = String(runId ?? run_id ?? "").trim();
    const resolvedRoleId = String(roleId ?? role_id ?? "").trim();
    const resolvedProjectSlug = String(projectSlug ?? project_slug ?? "").trim();
    const ts = mountedAt ?? mounted_at;
    const resolvedMountedAt = ts != null && Number.isFinite(Number(ts)) ? Number(ts) : Date.now();

    db.exec("BEGIN IMMEDIATE");
    try {
      // Idempotency guard: never double-record the same feedbackEventId for the same rule.
      if (resolvedFeedbackKey && resolvedRuleId) {
        const dup = db.prepare(
          "SELECT * FROM rule_telemetry WHERE rule_id = ? AND feedback_event_id = ? LIMIT 1"
        ).get(resolvedRuleId, resolvedFeedbackKey);
        if (dup) {
          db.exec("COMMIT");
          return dup;
        }
      }

      if (id) {
        const existing = db.prepare("SELECT * FROM rule_telemetry WHERE id = ?").get(String(id));
        if (existing) {
          const targetRuleId = resolvedRuleId || existing.rule_id;
          if (resolvedFeedbackKey && targetRuleId !== resolvedRuleId) {
            const dup = db.prepare(
              "SELECT * FROM rule_telemetry WHERE rule_id = ? AND feedback_event_id = ? LIMIT 1"
            ).get(targetRuleId, resolvedFeedbackKey);
            if (dup) {
              db.exec("COMMIT");
              return dup;
            }
          }
          const hasExistingFeedback = existing.feedback_event_id !== null && String(existing.feedback_event_id).trim() !== "";
          // Never overwrite an existing row that already carries a non-empty feedback_event_id
          // when called with a blank/missing or different feedback_event_id.
          if (hasExistingFeedback && !resolvedFeedbackKey) {
            db.exec("COMMIT");
            return existing;
          }
          if (!hasExistingFeedback) {
            db.prepare("UPDATE rule_telemetry SET outcome = ?, feedback_event_id = ? WHERE id = ?").run(
              resolvedOutcome, resolvedFeedbackKey, existing.id
            );
            const updated = db.prepare("SELECT * FROM rule_telemetry WHERE id = ?").get(existing.id);
            db.exec("COMMIT");
            return updated;
          }
          const newId = `rt-${crypto.randomUUID()}`;
          db.prepare(`INSERT INTO rule_telemetry
            (id, rule_id, run_id, role_id, project_slug, mounted_at, outcome, feedback_event_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
            newId,
            targetRuleId,
            resolvedRunId || existing.run_id || "",
            resolvedRoleId || existing.role_id || "",
            resolvedProjectSlug || existing.project_slug || "",
            resolvedMountedAt,
            resolvedOutcome,
            resolvedFeedbackKey
          );
          const inserted = db.prepare("SELECT * FROM rule_telemetry WHERE id = ?").get(newId);
          db.exec("COMMIT");
          return inserted;
        }
      }

      if (resolvedRunId && resolvedRuleId) {
        const unannotated = db.prepare(
          "SELECT * FROM rule_telemetry WHERE run_id = ? AND rule_id = ? AND feedback_event_id IS NULL ORDER BY mounted_at DESC LIMIT 1"
        ).get(resolvedRunId, resolvedRuleId);
        if (unannotated) {
          db.prepare("UPDATE rule_telemetry SET outcome = ?, feedback_event_id = ? WHERE id = ?").run(
            resolvedOutcome, resolvedFeedbackKey ?? unannotated.feedback_event_id, unannotated.id
          );
          const updated = db.prepare("SELECT * FROM rule_telemetry WHERE id = ?").get(unannotated.id);
          db.exec("COMMIT");
          return updated;
        }
        // If all rows for this run+rule already have a different feedbackEventId, insert a separate feedback record
        // so distinct owner corrections aren't overwritten.
        if (!resolvedFeedbackKey) {
          const latest = db.prepare(
            "SELECT * FROM rule_telemetry WHERE run_id = ? AND rule_id = ? ORDER BY mounted_at DESC LIMIT 1"
          ).get(resolvedRunId, resolvedRuleId);
          if (latest) {
            db.prepare("UPDATE rule_telemetry SET outcome = ? WHERE id = ?").run(resolvedOutcome, latest.id);
            const updated = db.prepare("SELECT * FROM rule_telemetry WHERE id = ?").get(latest.id);
            db.exec("COMMIT");
            return updated;
          }
        }
      }

      if (!resolvedRuleId) throw Object.assign(new Error("ruleId 不能为空"), { status: 400 });
      const rowId = String(id || `rt-${crypto.randomUUID()}`);
      db.prepare(`INSERT INTO rule_telemetry
        (id, rule_id, run_id, role_id, project_slug, mounted_at, outcome, feedback_event_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        rowId, resolvedRuleId, resolvedRunId, resolvedRoleId, resolvedProjectSlug, resolvedMountedAt, resolvedOutcome, resolvedFeedbackKey
      );
      const inserted = db.prepare("SELECT * FROM rule_telemetry WHERE id = ?").get(rowId);
      db.exec("COMMIT");
      return inserted;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      if (resolvedFeedbackKey && resolvedRuleId && /UNIQUE constraint failed/i.test(String(err?.message || ""))) {
        const dup = db.prepare(
          "SELECT * FROM rule_telemetry WHERE rule_id = ? AND feedback_event_id = ? LIMIT 1"
        ).get(resolvedRuleId, resolvedFeedbackKey);
        if (dup) return dup;
      }
      throw err;
    }
  }

  listRecentMountedRules({
    roleId = "",
    role_id = "",
    projectSlug = "",
    project_slug = "",
    runIds = undefined,
    sinceMs = null,
    beforeMs = null,
    limit = null,
  } = {}) {
    const db = this._openDb();
    const resolvedRole = String(roleId || role_id || "").trim();
    const resolvedProject = String(projectSlug || project_slug || "").trim();
    const hasRunIdsScope = Array.isArray(runIds);
    const cleanRunIds = hasRunIdsScope
      ? [...new Set(runIds.map((x) => String(x || "").trim()).filter(Boolean))]
      : [];
    const cap = limit !== null && limit !== undefined && Number.isFinite(Number(limit)) && Number(limit) > 0
      ? Math.floor(Number(limit))
      : null;

    const dedupeByRule = (rows) => {
      const out = [];
      const seen = new Set();
      for (const row of rows) {
        if (!row?.rule_id || seen.has(row.rule_id)) continue;
        seen.add(row.rule_id);
        out.push(row);
        if (cap && out.length >= cap) break;
      }
      return out;
    };

    const hasSince = sinceMs !== null && sinceMs !== undefined && Number.isFinite(Number(sinceMs));
    const hasBefore = beforeMs !== null && beforeMs !== undefined && Number.isFinite(Number(beforeMs));
    const orderBy = "ORDER BY CASE WHEN feedback_event_id IS NULL THEN 0 ELSE 1 END, mounted_at DESC";
    const queryPrioritized = (whereParts, params) => {
      const sql = `SELECT * FROM rule_telemetry${whereParts.length ? " WHERE " + whereParts.join(" AND ") : ""} ${orderBy}`;
      return db.prepare(sql).all(...params);
    };
    if (hasRunIdsScope) {
      if (cleanRunIds.length === 0) return [];
      const placeholders = cleanRunIds.map(() => "?").join(", ");
      const where = [`run_id IN (${placeholders})`];
      const params = [...cleanRunIds];
      if (hasSince) {
        where.push("mounted_at >= ?");
        params.push(Number(sinceMs));
      }
      if (hasBefore) {
        where.push("mounted_at <= ?");
        params.push(Number(beforeMs));
      }
      return dedupeByRule(queryPrioritized(where, params));
    }

    const where = [];
    const params = [];
    if (resolvedRole) {
      where.push("role_id = ?");
      params.push(resolvedRole);
    }
    if (resolvedProject) {
      where.push("(project_slug = ? OR project_slug = '')");
      params.push(resolvedProject);
    }
    if (hasSince) {
      where.push("mounted_at >= ?");
      params.push(Number(sinceMs));
    }
    if (hasBefore) {
      where.push("mounted_at <= ?");
      params.push(Number(beforeMs));
    }
    return dedupeByRule(queryPrioritized(where, params));
  }

  getRuleTelemetry({
    ruleId,
    rule_id,
    projectSlug,
    project_slug,
    roleId,
    role_id,
    sinceMs = null,
    relapseOutcomes = null,
    relapseMinFeedback = null,
    relapseRateThreshold = null,
  } = {}) {
    const db = this._openDb();
    const where = [];
    const params = [];
    const fk = ruleId ?? rule_id;
    if (fk !== undefined && fk !== null && String(fk).trim()) {
      where.push("rule_id = ?");
      params.push(String(fk).trim());
    }
    const proj = projectSlug ?? project_slug;
    if (proj !== undefined && proj !== null && String(proj).trim()) {
      where.push("project_slug = ?");
      params.push(String(proj).trim());
    }
    const role = roleId ?? role_id;
    if (role !== undefined && role !== null && String(role).trim()) {
      where.push("role_id = ?");
      params.push(String(role).trim());
    }
    if (sinceMs !== null && sinceMs !== undefined && Number.isFinite(Number(sinceMs))) {
      where.push("mounted_at >= ?");
      params.push(Number(sinceMs));
    }
    const sql = `SELECT * FROM rule_telemetry${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY mounted_at DESC`;
    const events = db.prepare(sql).all(...params);
    const harnessCfg = this.companyConfig?.harness;
    const rawOutcomes = Array.isArray(relapseOutcomes) && relapseOutcomes.length
      ? relapseOutcomes
      : Array.isArray(harnessCfg?.relapseOutcomes) && harnessCfg.relapseOutcomes.length
        ? harnessCfg.relapseOutcomes
        : DEFAULT_RELAPSE_OUTCOMES;
    const relapseSet = new Set(rawOutcomes.map((x) => String(x).toLowerCase()));
    const byRule = new Map();
    let totalFeedback = 0;
    let totalRelapses = 0;

    for (const ev of events) {
      const outcomeLower = String(ev.outcome || "").toLowerCase();
      const hasFeedback = Boolean(ev.feedback_event_id) || outcomeLower !== "mounted";
      const isRelapse = relapseSet.has(outcomeLower);
      if (hasFeedback) totalFeedback++;
      if (isRelapse) totalRelapses++;

      let agg = byRule.get(ev.rule_id);
      if (!agg) {
        agg = {
          ruleId: ev.rule_id,
          mounts: 0,
          feedbackCount: 0,
          relapseCount: 0,
          relapseRate: 0,
          feedbackRelapseRate: 0,
          lastMountedAt: ev.mounted_at,
          outcomes: {},
        };
        byRule.set(ev.rule_id, agg);
      }
      agg.mounts++;
      if (hasFeedback) agg.feedbackCount++;
      if (isRelapse) agg.relapseCount++;
      if (ev.mounted_at > agg.lastMountedAt) agg.lastMountedAt = ev.mounted_at;
      agg.outcomes[ev.outcome] = (agg.outcomes[ev.outcome] || 0) + 1;
    }

    const rules = [...byRule.values()]
      .map((agg) => ({
        ...agg,
        relapseRate: agg.mounts > 0 ? agg.relapseCount / agg.mounts : 0,
        feedbackRelapseRate: agg.feedbackCount > 0 ? agg.relapseCount / agg.feedbackCount : 0,
      }))
      .sort((a, b) => a.ruleId.localeCompare(b.ruleId));

    const resolvedMinFbRaw = relapseMinFeedback ?? harnessCfg?.relapseMinFeedback;
    const resolvedRateRaw = relapseRateThreshold ?? harnessCfg?.relapseRateThreshold;
    const hasMinFb = resolvedMinFbRaw !== null && resolvedMinFbRaw !== undefined && Number.isFinite(Number(resolvedMinFbRaw)) && Number(resolvedMinFbRaw) > 0;
    const hasRate = resolvedRateRaw !== null && resolvedRateRaw !== undefined && Number.isFinite(Number(resolvedRateRaw)) && Number(resolvedRateRaw) >= 0 && Number(resolvedRateRaw) <= 1;
    const minFb = hasMinFb ? Math.floor(Number(resolvedMinFbRaw)) : null;
    const rateTh = hasRate ? Number(resolvedRateRaw) : null;

    const retirementCandidates = (minFb !== null && rateTh !== null)
      ? rules
          .filter((agg) => agg.feedbackCount >= minFb && agg.feedbackRelapseRate >= rateTh)
          .map((agg) => ({
            ruleId: agg.ruleId,
            mounts: agg.mounts,
            feedbackCount: agg.feedbackCount,
            relapseCount: agg.relapseCount,
            relapseRate: agg.relapseRate,
            feedbackRelapseRate: agg.feedbackRelapseRate,
            lastMountedAt: agg.lastMountedAt,
            thresholdBasis: {
              relapseMinFeedback: minFb,
              relapseRateThreshold: rateTh,
              basis: "feedback",
            },
            recommendation: "低效文字补丁，建议淘汰并升格为代码硬门禁",
          }))
      : [];

    return {
      totalMounts: events.length,
      totalFeedback,
      relapseCount: totalRelapses,
      relapseRate: events.length > 0 ? totalRelapses / events.length : 0,
      feedbackRelapseRate: totalFeedback > 0 ? totalRelapses / totalFeedback : 0,
      rules,
      retirementCandidates,
      events,
    };
  }

  getJournalFingerprint() {
    this.ensureDirs();
    const files = fs
      .readdirSync(this.journalDir)
      .filter((f) => f.endsWith(".md"))
      .sort()
      .slice(-7);
    const hash = crypto.createHash("sha256");
    const lessonHash = crypto.createHash("sha256");
    let lessonCount = 0;
    for (const f of files) {
      const raw = fs.readFileSync(path.join(this.journalDir, f), "utf8");
      hash.update(f + ":" + raw + "\n");
      for (const [line] of raw.matchAll(/^.*\[lesson\].*$/gm)) {
        lessonHash.update(f + ":" + line + "\n");
        lessonCount++;
      }
    }
    return { files, hash: hash.digest("hex"), lessonHash: lessonHash.digest("hex"), lessonCount };
  }
}
