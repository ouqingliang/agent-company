import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveCompanyPaths } from "../src/config/company-config.mjs";
import { pruneRuntimeHistory } from "../src/storage/database.mjs";

const day = 86400000;
const dirs = dir => fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(dir, e.name));

function workspaceGuard(db, root) {
  const paths = db.prepare(`SELECT cwd FROM role_sessions WHERE kind='topic' AND status='active'
    UNION SELECT cwd FROM scheduler_jobs WHERE status='pending'
    UNION SELECT watch_file FROM scheduler_jobs WHERE status='pending'
    UNION SELECT s.cwd FROM role_sessions s JOIN tasks t ON s.id IN (t.target_session_id,t.caller_session_id)
      WHERE t.status IN ('running','queued')`).all().filter(r => r.cwd).map(r => path.resolve(root, r.cwd));
  const active = db.prepare(`SELECT t.*, r.prompt_preview FROM tasks t LEFT JOIN runs r ON r.task_id=t.id
    WHERE t.status IN ('running','queued') UNION ALL SELECT t.*, r.prompt_preview FROM runs r
    LEFT JOIN tasks t ON t.id=r.task_id WHERE r.status='running'`).all();
  const live = active.map(row => Object.values(row).join("\n"));
  for (const row of active) if (row.cwd) paths.push(path.resolve(root, row.cwd));
  const missingCwd = active.some(row => row.id && !row.cwd && ["running", "queued"].includes(row.status));
  for (const p of [...paths]) {
    // A watch file can still be absent beneath a symlinked workspace path.
    let parent = p;
    while (!fs.existsSync(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent);
    paths.push(path.join(fs.realpathSync(parent), path.relative(parent, p)));
  }
  const ended = db.prepare(`SELECT 1 FROM tasks WHERE status IN ('done','failed')
    AND (id=? OR instr(description,?) OR instr(artifacts_json,?)) LIMIT 1`);
  return project => {
    const name = path.basename(project);
    if (missingCwd) return "active task without recorded cwd";
    if (paths.some(p => p === project || p.startsWith(project + path.sep) || project.startsWith(p + path.sep)) ||
        live.some(text => text.includes(name))) return "active";
    return ended.get(name, path.relative(root, project), path.relative(root, project)) ? "" : "closure unknown";
  };
}

function recentlyChanged(file, cutoff) {
  const stat = fs.lstatSync(file);
  return stat.mtimeMs >= cutoff || (stat.isDirectory() && fs.readdirSync(file).some(n => recentlyChanged(path.join(file, n), cutoff)));
}

function inspectProject(project, cutoff) {
  const candidates = [];
  const rawBySize = new Map();
  const bare = new Map();
  function visit(file) {
    const stat = fs.lstatSync(file);
    if (stat.mtimeMs >= cutoff) return false;
    const rel = path.relative(project, file).split(path.sep).join("/");
    const repo = rel.match(/^sources\/[^/]+\.git(?=\/|$)/)?.[0];
    if (repo && rel === repo && stat.isDirectory()) bare.set(repo, { file, bytes: 0, ino: stat.ino, mtimeMs: stat.mtimeMs, directory: true });
    if (repo && bare.has(repo)) {
      if (stat.isSymbolicLink() || /\.(?:json|md)$/i.test(file)) bare.delete(repo);
      else if (stat.isFile()) bare.get(repo).bytes += stat.size;
    }
    if (stat.isDirectory()) return fs.readdirSync(file).every(name => visit(path.join(file, name)));
    if (!stat.isFile() || stat.size < 16 * 1024 ** 2) return true;
    const entry = { file, bytes: stat.size, ino: stat.ino, mtimeMs: stat.mtimeMs };
    if (/^(?:evidence\/registry\/blobs\/[0-9a-f]{64}|packaging\/(?:test-deps|sdk-recovery)\/.+\.(?:so|tgz|whl))$/.test(rel)) candidates.push(entry);
    if (/^evidence\/.+\.jsonl$/.test(rel)) {
      const group = rawBySize.get(stat.size) || [];
      group.push(entry);
      rawBySize.set(stat.size, group);
    }
    return true;
  }
  if (!visit(project)) return null;
  for (const entry of bare.values()) {
    if (entry.bytes >= 16 * 1024 ** 2 && fs.existsSync(path.join(entry.file, "objects")) &&
        fs.existsSync(path.join(entry.file, "HEAD")) && fs.existsSync(path.join(entry.file, "config")) &&
        /^\s*bare\s*=\s*true\s*$/m.test(fs.readFileSync(path.join(entry.file, "config"), "utf8"))) candidates.push(entry);
  }
  for (const group of rawBySize.values()) {
    if (group.length < 2) continue;
    const seen = new Set();
    for (const entry of group) {
      const hash = createHash("sha256");
      const fd = fs.openSync(entry.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const buf = Buffer.allocUnsafe(256 * 1024);
        let n;
        while ((n = fs.readSync(fd, buf)) > 0) hash.update(buf.subarray(0, n));
      } finally { fs.closeSync(fd); }
      const digest = hash.digest("hex");
      if (seen.has(digest)) candidates.push(entry);
      seen.add(digest);
    }
  }
  return candidates;
}

export function collectRuntime({ companyDir, dbPath, apply = false, now = Date.now() }) {
  const root = fs.realpathSync(companyDir);
  fs.accessSync(dbPath); // Never create a database at a misspelled path.
  const db = new DatabaseSync(dbPath, { readOnly: !apply });
  const result = { apply, history: null, archived: [], protected: [] };
  try {
    db.exec("PRAGMA busy_timeout=1000");
    result.history = pruneRuntimeHistory(db, { apply, now, compact: true });
    const guard = workspaceGuard(db, root);
    const cutoff = now - 2 * day;
    const archive = path.join(root, "runtime", "archive", "runtime-gc", new Date(now).toISOString().replaceAll(":", "-"));
    const workspaces = path.join(root, "workspaces");
    if (fs.realpathSync(workspaces) !== workspaces) throw new Error("workspaces must be a physical directory");
    for (const role of dirs(workspaces)) {
      for (const project of dirs(role)) {
        const rel = path.relative(root, project);
        let reason = guard(project);
        const files = reason ? [] : inspectProject(project, cutoff);
        if (!files) reason = "modified within 48h";
        if (reason) { result.protected.push({ path: rel, reason }); continue; }
        if (!files.length) continue;
        if (apply && (workspaceGuard(db, root)(project) || recentlyChanged(project, cutoff))) {
          result.protected.push({ path: rel, reason: "became active" });
          continue;
        }
        for (const { file, bytes, ino, mtimeMs, directory } of files) {
          const source = path.relative(root, file);
          const target = path.join(archive, source);
          if (apply) {
            fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
            if (fs.realpathSync(path.dirname(target)) !== path.dirname(target) || fs.existsSync(target)) throw new Error("unsafe archive destination");
            if (workspaceGuard(db, root)(project)) {
              result.protected.push({ path: rel, reason: "became active" });
              break;
            }
            const st = fs.lstatSync(file, { throwIfNoEntry: false });
            if (!st || !(directory ? st.isDirectory() : st.isFile()) || st.ino !== ino || st.mtimeMs !== mtimeMs || fs.realpathSync(file) !== file) continue;
            fs.renameSync(file, target);
          }
          result.archived.push({ source, bytes, target: path.relative(root, target) });
        }
      }
    }
    return result;
  } finally { db.close(); }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !["--apply", "--dry-run"].includes(args[0])) throw new Error("usage: node scripts/runtime-gc.mjs --dry-run | --apply");
  const paths = resolveCompanyPaths({ codeDir: path.resolve(import.meta.dirname, "..") });
  console.log(JSON.stringify(collectRuntime({ ...paths, apply: args[0] === "--apply" }), null, 2));
}
