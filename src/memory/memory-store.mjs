import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { companyFiles } from "../shared/company-files.mjs";
import { assertSafeWorkspaceWrite, hasSensitiveCredentialSegment } from "../core/file-guard.mjs";

const scopes = ["topics", "journal", "archive", "skills", "experiments", "projects", "workspaces"];
const MAX_WORKSPACE_DOC_BYTES = 200 * 1024;
const WORKSPACE_ACTIVE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const allCjk = new RegExp(cjk, "gu");
const tokenize = text => text.replace(allCjk, " $& ");

function searchHit(row, terms) {
  const raw = row.raw_content;
  let first = 0;
  if (row.token_offset != null) {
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
  return { path: row.path, scope: row.scope, score: row.score, line: raw.slice(0, first).split(/\r\n|[\r\n]/).length, snippet };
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
      ["workspaces", path.join(this.companyDir, "workspaces"), "*/SUMMARY.md"],
      ["workspaces", path.join(this.companyDir, "workspaces"), "*/*/SUMMARY.md"],
      ["workspaces", path.join(this.companyDir, "workspaces"), "*/*/*/SUMMARY.md"],
    ];
    db.exec("BEGIN IMMEDIATE");
    try {
      if (db.prepare("PRAGMA user_version").get().user_version < 2) {
        db.exec(`DROP TABLE IF EXISTS memory_fts;
          CREATE VIRTUAL TABLE memory_fts USING fts5(
            path UNINDEXED, scope UNINDEXED, mtime_ms UNINDEXED, size UNINDEXED,
            raw_content UNINDEXED, tokenized_content, tokenized_path, tokenize='unicode61 remove_diacritics 1');
          PRAGMA user_version = 2`);
      }
      const known = new Map(db.prepare("SELECT rowid, path, mtime_ms, size FROM memory_fts").all().map(row => [row.path, row]));
      const insert = db.prepare("INSERT INTO memory_fts(path, scope, mtime_ms, size, raw_content, tokenized_content, tokenized_path) VALUES(?,?,?,?,?,?,?)");
      const remove = db.prepare("DELETE FROM memory_fts WHERE rowid = ?");
      for (const [scope, dir, pattern] of sources) {
        for (const file of companyFiles(dir, pattern)) {
          const rel = path.relative(this.companyDir, file).split(path.sep).join("/");
          if (scope === "workspaces") {
            const parts = rel.split("/");
            const baseName = parts[parts.length - 1]?.toLowerCase() || "";
            if (baseName === "agents.md" || parts.some((p) => p === "evidence" || p === "logs") || hasSensitiveCredentialSegment(rel)) {
              continue;
            }
          }
          const prev = known.get(rel);
          try {
            const stat = fs.statSync(file);
            if (scope === "workspaces" && stat.size > MAX_WORKSPACE_DOC_BYTES) continue;
            if (!prev || prev.mtime_ms !== stat.mtimeMs || prev.size !== stat.size) {
              const raw = fs.readFileSync(file, "utf8");
              if (prev) remove.run(prev.rowid);
              insert.run(rel, scope, stat.mtimeMs, stat.size, raw, tokenize(raw), tokenize(rel));
            }
            known.delete(rel);
          } catch (err) {
            if (err.code !== "ENOENT") throw err;
          }
        }
      }
      for (const row of known.values()) remove.run(row.rowid);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return db;
  }

  search(query, { limit = 10, scope = "all", includeArchive = false } = {}) {
    const q = String(query ?? "").replaceAll("\0", " ").trim();
    if (!q) throw Object.assign(new Error("搜索词不能为空"), { status: 400 });
    if (scope !== "all" && !scopes.includes(scope)) throw Object.assign(new Error("无效的记忆检索范围"), { status: 400 });
    limit = Number.isFinite(Number(limit)) ? Math.min(50, Math.max(1, Math.trunc(Number(limit)))) : 10;
    const db = this._syncSearchIndex();
    const terms = [...new Set(q.toLowerCase().split(/\s+/))];
    const match = terms.map(term => '"' + tokenize(term).replaceAll('"', '""') + '"').join(" ");
    const wsCutoff = Date.now() - WORKSPACE_ACTIVE_WINDOW_MS;
    const scopeFilter = "(scope = $scope OR ($scope = 'archive' AND scope = 'workspaces' AND mtime_ms < $wsCutoff) OR ($scope = 'all' AND (scope != 'archive' OR $archive) AND (scope != 'workspaces' OR $archive OR mtime_ms >= $wsCutoff)))";
    const filters = { scope, archive: Number(includeArchive), wsCutoff };
    const weight = `CASE scope WHEN 'skills' THEN 1.5 WHEN 'journal' THEN
      CASE WHEN coalesce(date(substr(path, -13, 10)), date(mtime_ms / 1000, 'unixepoch')) BETWEEN date('now', '-6 days') AND date('now')
        THEN 1.05 ELSE 0.95 END WHEN 'experiments' THEN 0.9 WHEN 'workspaces' THEN 0.85 WHEN 'archive' THEN 0.5 ELSE 1.2 END`;
    const marker = crypto.randomUUID();
    const hits = db.prepare(`SELECT path, scope, raw_content, -rank * ${weight} AS score,
        instr(highlight(memory_fts, 5, ?, ''), ?) - 1 AS token_offset FROM memory_fts
      WHERE memory_fts MATCH ? AND ${scopeFilter} ORDER BY score DESC, path LIMIT ?`).all(filters, marker, marker, match, limit);
    const results = hits.map(row => searchHit(row, terms));
    if (results.length < limit) {
      const seen = new Set(results.map(hit => hit.path));
      const partials = db.prepare(`SELECT path, scope, raw_content, 0 AS score FROM memory_fts WHERE ${scopeFilter}
        AND (instr(lower(path), $term) OR instr(lower(raw_content), $term)) ORDER BY ${weight} DESC, path`)
        .iterate({ ...filters, term: terms[0] });
      for (const row of partials) {
        if (seen.has(row.path)) continue;
        const lower = (row.path + "\n" + row.raw_content).toLowerCase();
        if (!terms.every(term => lower.includes(term))) continue;
        results.push(searchHit(row, terms));
        if (results.length === limit) break;
      }
    }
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
