import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemoryStore } from "../memory/memory-store.mjs";

const hash = () => createHash("sha256");
const absoluteStyle = value => /^(?:[A-Za-z]:[\\/]|\\\\)/.test(value) ? path.win32 : path;
function under(style, root, value) {
  if (!style.isAbsolute(value)) return null;
  const rel = style.relative(root, value);
  return style.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + style.sep) ? null : rel;
}

const auditFilters = {
  runs: "", run_events: "", messages: "", tasks: " WHERE status IN ('done','failed')",
  scheduler_jobs: " WHERE status != 'pending'", meetings: " WHERE status != 'open'",
};
const pathKeys = new Set(["path", "file", "report", "artifact", "artifactPath", "whiteboard", "whiteboardPath", "whiteboard_path"]);
const opaqueKeys = new Set(["note", "summary", "description", "title", "verifyCmd", "changedFiles"]);
const portable = (style, rel) => rel.split(style.sep).join("/") || ".";

function historical(db) {
  return Object.fromEntries(Object.entries(auditFilters).map(([table, filter]) => {
    const rows = db.prepare(`SELECT * FROM ${table}${filter} ORDER BY id`);
    rows.setReadBigInts(true);
    const digest = hash();
    let count = 0;
    for (const row of rows.iterate()) {
      digest.update(JSON.stringify(row, (_, v) => typeof v === "bigint" ? { integer: v.toString() } : v) + "\n");
      count++;
    }
    return [table, { count, sha256: digest.digest("hex") }];
  }));
}

function plan(db, oldRoot, newRoot) {
  const style = absoluteStyle(oldRoot);
  const ownRuns = style.join(oldRoot, "runs");
  const sharedRuns = style.join(style.dirname(oldRoot), "runs");
  const targetRuns = path.join(newRoot, "runs");
  const changes = [], warnings = [];
  function relocateArtifact(entry, warn) {
    if (/[\0\r\n]/.test(entry)) return entry;
    const relative = under(style, ownRuns, entry);
    if (relative != null) return relative ? "runs/" + portable(style, relative) : "runs";
    const shared = under(style, sharedRuns, entry);
    if (shared == null) return entry;
    try {
      const file = fs.realpathSync(path.join(targetRuns, ...shared.split(style.sep)));
      if (under(path, targetRuns, file) != null && fs.statSync(file).isFile()) return "runs/" + portable(style, shared);
    } catch {}
    warn("同级 runs 引用未认领，原样保留", entry);
    return entry;
  }

  for (const [table, column, filter] of [
    ["scheduler_jobs", "cwd", "status = 'pending'"],
    ["tasks", "artifacts_json", "status NOT IN ('done','failed')"],
    ["meetings", "cwd", "status = 'open'"],
  ]) {
    for (const { id, value } of db.prepare(`SELECT id, ${column} AS value FROM ${table} WHERE ${filter} ORDER BY id`).iterate()) {
      if (!value) continue;
      const warn = (reason, path) => warnings.push({ table, id, reason, ...(path && { path }) });
      if (column === "cwd") {
        const rel = under(style, oldRoot, value);
        if (rel != null) changes.push({ table, id, column, before: value, after: portable(style, rel) });
        else if (absoluteStyle(value).isAbsolute(value) && under(path, newRoot, value) == null) warn("cwd 不在旧根下，原样保留");
      } else {
        try {
          let changed = false;
          // Preserve the original precision of unrelated JSON numbers during serialization.
          const parsed = JSON.parse(value, (_, v, ctx) => typeof v === "number" ? JSON.rawJSON(ctx.source) : v);
          const rewrite = (entry, pathSlot = false) => {
            if (Array.isArray(entry)) return entry.map(item => rewrite(item, true));
            if (entry && typeof entry === "object" && !JSON.isRawJSON(entry)) {
              return Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, opaqueKeys.has(k) ? v : rewrite(v, pathKeys.has(k))]));
            }
            if (!pathSlot || typeof entry !== "string") return entry;
            const mapped = relocateArtifact(entry, warn);
            changed ||= mapped !== entry;
            return mapped;
          };
          const after = JSON.stringify(rewrite(parsed));
          if (changed) changes.push({ table, id, column, before: value, after });
        } catch { warn("artifacts_json 无效，原样保留"); }
      }
    }
  }
  return { changes, warnings };
}

function fileSha256(file) {
  const digest = hash();
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null));) digest.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return digest.digest("hex");
}

function ftsReady(ftsPath, expectedSha256 = null) {
  try {
    if (!fs.statSync(ftsPath).isFile()) return false;
    if (expectedSha256 && fileSha256(ftsPath) !== expectedSha256) return false;
    const ftsDb = new DatabaseSync(ftsPath, { readOnly: true });
    try {
      const hasTable = ftsDb.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='memory_fts'").get()?.n === 1;
      if (!hasTable) return false;
      ftsDb.prepare("SELECT count(*) AS n FROM memory_fts").get();
      return true;
    } finally { ftsDb.close(); }
  } catch { return false; }
}

function cleanStagedFts(runtime) {
  try {
    for (const entry of fs.readdirSync(runtime)) {
      if (entry.startsWith(".fts-relocate-")) fs.rmSync(path.join(runtime, entry), { recursive: true, force: true });
    }
  } catch {}
}

function findStagedFts(runtime, expectedSha256) {
  try {
    for (const entry of fs.readdirSync(runtime)) {
      if (!entry.startsWith(".fts-relocate-")) continue;
      const candidate = path.join(runtime, entry, "memory-fts.sqlite");
      if (ftsReady(candidate, expectedSha256)) return candidate;
    }
  } catch {}
  return null;
}

function rebuildIndex(newRoot, rebuilt) {
  const memory = new MemoryStore(path.join(newRoot, "memory"), { companyDir: newRoot, ftsDbPath: rebuilt });
  try { memory._syncSearchIndex(); }
  finally { memory.close(); }
}

// Run against a copied HQ with its service stopped. Never open the old database.
export function relocateCompany({ oldRoot, newRoot, dryRun = false, snapshotDir, manifest }) {
  if (!oldRoot || !newRoot) throw new Error("必须指定 --old-root 与 --new-root");
  oldRoot = absoluteStyle(oldRoot).resolve(oldRoot);
  newRoot = fs.realpathSync(newRoot);
  if (oldRoot === newRoot) throw new Error("新旧根不得相同");
  const runtime = path.join(newRoot, "runtime");
  const dbPath = path.join(runtime, "company.db");
  const stat = fs.statSync(dbPath);
  if (fs.realpathSync(dbPath) !== dbPath || !stat.isFile() || stat.nlink !== 1)
    throw new Error("新根必须包含独立的 runtime/company.db（不接受软/硬链接）");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (fs.lstatSync(dbPath + suffix, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error("不允许使用符号链接指向 SQLite 辅助文件");
  }
  const snapshots = path.resolve(snapshotDir ?? path.join(runtime, "migrations"));
  const tag = `${Date.now()}-${randomUUID()}`;
  const manifestPath = manifest ? path.resolve(manifest) : dryRun ? null : path.join(snapshots, `company-relocate-${tag}.json`);
  if (manifestPath && path.extname(manifestPath) !== ".json") throw new Error("迁移清单须使用 .json 文件");
  const existing = manifestPath && fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : null;
  if (existing && (existing.oldRoot !== oldRoot || existing.newRoot !== newRoot || !Array.isArray(existing.changes)))
    throw new Error("拒绝覆盖非本次迁移的清单");
  if (dryRun && existing && !existing.dryRun) throw new Error("dry-run 不得覆盖正式迁移清单");
  const db = new DatabaseSync(dbPath, { readOnly: dryRun });
  const tempManifest = manifestPath && manifestPath + "." + tag + ".tmp";
  const ftsPath = path.join(runtime, "memory-fts.sqlite");
  let tempFtsDir, rebuilt, committed = false, published = false;
  let inTransaction = false;
  try {
    db.exec("PRAGMA busy_timeout = 3000");
    let snapshotPath = null, snapshotSha256 = null;
    const version = db.prepare("PRAGMA data_version");
    const initial = version.get().data_version;
    if (!dryRun) {
      fs.mkdirSync(snapshots, { recursive: true, mode: 0o700 });
      snapshotPath = path.join(snapshots, `company-pre-relocate-${tag}.sqlite`);
      fs.writeFileSync(snapshotPath, "", { flag: "wx", mode: 0o600 });
      db.prepare("VACUUM INTO ?").run(snapshotPath);
      const snapshot = new DatabaseSync(snapshotPath, { readOnly: true });
      try {
        if (snapshot.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") throw new Error("迁移快照完整性校验失败");
      } finally { snapshot.close(); }
      snapshotSha256 = fileSha256(snapshotPath);
    }
    db.exec(dryRun ? "BEGIN" : "BEGIN IMMEDIATE");
    inTransaction = true;
    if (initial !== version.get().data_version) throw new Error("快照期间检测到并发写入，请停止新根服务后再迁移");
    const before = historical(db);
    const { changes, warnings } = plan(db, oldRoot, newRoot);
    if (!dryRun && existing && !existing.dryRun && changes.length === 0) {
      // Preserve the first manifest and avoid leaving an unused second recovery snapshot.
      fs.unlinkSync(snapshotPath);
      let recoveredFts = false;
      if (!ftsReady(ftsPath, existing.ftsSha256)) {
        for (const file of [ftsPath, ...["-wal", "-shm", "-journal"].map(s => ftsPath + s)]) {
          const stat = fs.lstatSync(file, { throwIfNoEntry: false });
          if (stat && !stat.isFile()) throw new Error(`FTS 目标不是普通文件：${file}`);
        }
        const staged = findStagedFts(runtime, existing.ftsSha256);
        let source = staged;
        if (!source) {
          tempFtsDir = fs.mkdtempSync(path.join(runtime, ".fts-relocate-"));
          rebuilt = path.join(tempFtsDir, "memory-fts.sqlite");
          rebuildIndex(newRoot, rebuilt);
          source = rebuilt;
        }
        for (const suffix of ["-wal", "-shm", "-journal"]) fs.rmSync(ftsPath + suffix, { force: true });
        fs.renameSync(source, ftsPath);
        if (!ftsReady(ftsPath, existing.ftsSha256)) throw new Error("FTS 索引修复后与首次清单摘要不一致或校验失败");
        recoveredFts = true;
      }
      cleanStagedFts(runtime);
      return { ...existing, rerunChanges: 0, preservedManifest: true, ...(recoveredFts && { recoveredFts: true }) };
    }
    const items = [];
    const oldStyle = absoluteStyle(oldRoot);
    for (const table of ["scheduler_jobs", "meetings"]) {
      for (const { id, status, cwd } of db.prepare(`SELECT id, status, cwd FROM ${table}${auditFilters[table]} ORDER BY id`).iterate()) {
        const rel = cwd && under(oldStyle, oldRoot, cwd);
        items.push({ table, id, status, cwd, mappedRelative: rel == null || !cwd ? null : portable(oldStyle, rel) });
      }
    }
    const auditOnlySkipped = { ...Object.fromEntries(Object.entries(before).map(([key, { count }]) => [key, count])), items };
    if (!dryRun) for (const { table, column, id, after } of changes) db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(after, id);
    const after = dryRun ? before : historical(db);
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("历史审计行哈希变更，事务已拒绝");
    const report = { oldRoot, newRoot, dryRun, snapshotPath, snapshotSha256, manifestPath,
      changes, auditOnlySkipped, historicalHashes: { before, after }, warnings };
    if (!dryRun) {
      for (const file of [ftsPath, ...["-wal", "-shm", "-journal"].map(s => ftsPath + s)]) {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat && !stat.isFile()) throw new Error(`FTS 目标不是普通文件：${file}`);
      }
      tempFtsDir = fs.mkdtempSync(path.join(runtime, ".fts-relocate-"));
      rebuilt = path.join(tempFtsDir, "memory-fts.sqlite");
      rebuildIndex(newRoot, rebuilt);
      report.ftsPath = ftsPath;
      report.ftsSha256 = fileSha256(rebuilt);
    }
    if (tempManifest) {
      fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
      fs.writeFileSync(tempManifest, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx", flush: true });
    }
    db.exec("COMMIT");
    inTransaction = false;
    committed = !dryRun;
    if (tempManifest) fs.renameSync(tempManifest, manifestPath);
    if (rebuilt) {
      for (const suffix of ["-wal", "-shm", "-journal"]) fs.rmSync(ftsPath + suffix, { force: true });
      fs.renameSync(rebuilt, ftsPath);
    }
    published = true;
    return report;
  } catch (error) {
    if (committed && !published) {
      const rollback = fs.existsSync(tempManifest) ? tempManifest : manifestPath;
      throw new Error(`提交后发布文件失败，保留回滚清单 ${rollback} 与待发布 FTS ${rebuilt}：${error.message}`, { cause: error });
    }
    throw error;
  } finally {
    try { if (inTransaction) db.exec("ROLLBACK"); }
    finally { db.close(); }
    if (!committed || published) {
      if (tempManifest) fs.rmSync(tempManifest, { force: true });
      if (tempFtsDir) fs.rmSync(tempFtsDir, { recursive: true, force: true });
    }
  }
}
