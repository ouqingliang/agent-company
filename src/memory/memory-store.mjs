import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { companyFiles } from "../shared/company-files.mjs";
import { assertSafeWorkspaceWrite, hasSensitiveCredentialSegment } from "../core/file-guard.mjs";

const scopes = ["topics", "journal", "archive", "skills", "experiments", "projects", "workspaces"];
const MAX_WORKSPACE_DOC_BYTES = 200 * 1024;
const MEMORY_SCHEMA_VERSION = 3;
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
const JOURNAL_DATE_RE = /(?:^|\/)(\d{4}-\d{2}-\d{2})\.md$/;
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const allCjk = new RegExp(cjk, "gu");
const tokenize = text => text.replace(allCjk, " $& ");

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
  constructor(memoryDir, { companyDir = null, companyConfig, ftsDbPath = null } = {}) {
    this.memoryDir = path.resolve(memoryDir);
    this.companyDir = path.resolve(companyDir || path.dirname(this.memoryDir));
    this.companyConfig = companyConfig;
    this.ftsDbPath = ftsDbPath ?? path.join(this.companyDir, "runtime", "memory-fts.sqlite");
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

  _syncSearchIndex() {
    if (!this.fts) {
      fs.mkdirSync(path.dirname(this.ftsDbPath), { recursive: true });
      this.fts = new DatabaseSync(this.ftsDbPath);
      this.fts.exec("PRAGMA busy_timeout = 3000");
    }
    const db = this.fts;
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
    db.exec("BEGIN IMMEDIATE");
    try {
      const version = db.prepare("PRAGMA user_version").get().user_version;
      if (version < 2) {
        db.exec(`DROP TABLE IF EXISTS memory_fts;
          CREATE VIRTUAL TABLE memory_fts USING fts5(
            path UNINDEXED, scope UNINDEXED, mtime_ms UNINDEXED, size UNINDEXED,
            raw_content UNINDEXED, tokenized_content, tokenized_path, tokenize='unicode61 remove_diacritics 1');`);
      }
      if (version < MEMORY_SCHEMA_VERSION) {
        db.exec(`CREATE TABLE IF NOT EXISTS memory_meta (
          path TEXT PRIMARY KEY,
          access_count INTEGER NOT NULL DEFAULT 0,
          last_accessed_at INTEGER,
          importance REAL NOT NULL DEFAULT 1.0,
          status TEXT NOT NULL DEFAULT 'active',
          superseded_by TEXT NOT NULL DEFAULT ''
        );
        PRAGMA user_version = ${MEMORY_SCHEMA_VERSION}`);
      }
      const upsertMeta = db.prepare(`INSERT INTO memory_meta(path, access_count, last_accessed_at, importance, status, superseded_by)
        VALUES(?, 0, NULL, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
          importance = excluded.importance,
          status = excluded.status,
          superseded_by = excluded.superseded_by`);
      const removeMeta = db.prepare("DELETE FROM memory_meta WHERE path = ?");
      const metaPaths = new Set(db.prepare("SELECT path FROM memory_meta").all().map((r) => r.path));
      const known = new Map(db.prepare("SELECT rowid, path, mtime_ms, size, raw_content FROM memory_fts").all().map(row => [row.path, row]));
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
          const prev = known.get(rel);
          try {
            const stat = fs.statSync(file);
            if ((scope === "workspaces" || scope === "projects") && stat.size > MAX_WORKSPACE_DOC_BYTES) continue;
            if (!prev || prev.mtime_ms !== stat.mtimeMs || prev.size !== stat.size) {
              const raw = fs.readFileSync(file, "utf8");
              const meta = parseMemoryFrontmatter(raw);
              if (prev) remove.run(prev.rowid);
              insert.run(rel, scope, stat.mtimeMs, stat.size, raw, tokenize(raw), tokenize(rel));
              upsertMeta.run(rel, meta.importance, meta.status, meta.supersededBy);
              metaPaths.add(rel);
            } else if (!metaPaths.has(rel)) {
              const meta = parseMemoryFrontmatter(prev.raw_content);
              upsertMeta.run(rel, meta.importance, meta.status, meta.supersededBy);
              metaPaths.add(rel);
            }
            known.delete(rel);
          } catch (err) {
            if (err.code !== "ENOENT") throw err;
          }
        }
      }
      for (const row of known.values()) {
        remove.run(row.rowid);
        removeMeta.run(row.path);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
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

  search(query, { limit = 10, scope = "all", includeArchive = false, now = null } = {}) {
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

    const scoredHits = ftsRows.map((row) => {
      const bm25 = Math.max(1e-6, Number(row.bm25_relevance || 0));
      const score = bm25 * computeCompositeMultiplier(row, nowMs);
      return searchHit(row, terms, score);
    });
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
      const scoredPartials = [];
      for (const row of partialRows) {
        if (seen.has(row.path)) continue;
        const lower = (row.path + "\n" + row.raw_content).toLowerCase();
        if (!terms.every(term => lower.includes(term))) continue;
        const score = PARTIAL_BASE_RELEVANCE * computeCompositeMultiplier(row, nowMs);
        scoredPartials.push(searchHit(row, terms, score));
      }
      scoredPartials.sort((a, b) => (b.score - a.score) || a.path.localeCompare(b.path));
      for (const hit of scoredPartials) {
        results.push(hit);
        if (results.length === limit) break;
      }
    }

    this._recordSearchAccesses(db, results.map((hit) => hit.path), nowMs);
    return results;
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
