import { execFile, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoStatusCache = new Map();
const repoRefreshInFlight = new Map();

function tryGit(cmd, cwd) {
  try {
    return execSync(`git ${cmd}`, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return null;
  }
}

async function tryGitAsync(args, cwd) {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

export function getRepoStatus(name, dir) {
  if (!dir || !fs.existsSync(dir)) return { name, dir, exists: false, isGit: false };
  const isGit = fs.existsSync(path.join(dir, ".git"));
  if (!isGit) return { name, dir, exists: true, isGit: false };
  const branch = tryGit("rev-parse --abbrev-ref HEAD", dir);
  const head = tryGit("rev-parse --short HEAD", dir);
  const remote = tryGit("remote get-url origin", dir);
  const status = tryGit("status --short", dir) || "";
  return {
    name,
    dir,
    exists: true,
    isGit: true,
    branch,
    head,
    remote: remote || null,
    dirtyCount: status ? status.split(/\r?\n/).filter(Boolean).length : 0,
  };
}

export async function getRepoStatusAsync(name, dir) {
  if (!dir || !fs.existsSync(dir)) return { name, dir, exists: false, isGit: false };
  const isGit = fs.existsSync(path.join(dir, ".git"));
  if (!isGit) return { name, dir, exists: true, isGit: false };
  const [branch, head, remote, status] = await Promise.all([
    tryGitAsync(["rev-parse", "--abbrev-ref", "HEAD"], dir),
    tryGitAsync(["rev-parse", "--short", "HEAD"], dir),
    tryGitAsync(["remote", "get-url", "origin"], dir),
    tryGitAsync(["status", "--short"], dir),
  ]);
  return {
    name,
    dir,
    exists: true,
    isGit: true,
    branch,
    head,
    remote: remote || null,
    dirtyCount: status ? status.split(/\r?\n/).filter(Boolean).length : 0,
  };
}

function getRepoColdStub(name, dir) {
  if (!dir || !fs.existsSync(dir)) return { name, dir, exists: false, isGit: false };
  const isGit = fs.existsSync(path.join(dir, ".git"));
  if (!isGit) return { name, dir, exists: true, isGit: false };
  return { name, dir, exists: true, isGit: true, branch: null, head: null, remote: null, dirtyCount: 0, loading: true };
}

function cacheKey(paths) {
  return `${paths?.codeDir || ""}|${paths?.companyDir || ""}`;
}

export function getAllReposStatus(paths) {
  return {
    code: getRepoStatus("code", paths.codeDir),
    company: getRepoStatus("company", paths.companyDir),
  };
}

export async function getAllReposStatusAsync(paths) {
  const [code, company] = await Promise.all([
    getRepoStatusAsync("code", paths.codeDir),
    getRepoStatusAsync("company", paths.companyDir),
  ]);
  const repos = { code, company };
  repoStatusCache.set(cacheKey(paths), { ts: Date.now(), repos });
  return repos;
}

export function invalidateRepoStatusCache(paths = null) {
  if (paths) repoStatusCache.delete(cacheKey(paths));
  else repoStatusCache.clear();
}

export function getAllReposStatusCached(paths, { ttlMs = 30000 } = {}) {
  const key = cacheKey(paths);
  const cached = repoStatusCache.get(key);
  if (cached && Date.now() - cached.ts < ttlMs) {
    return cached.repos;
  }
  if (!repoRefreshInFlight.has(key)) {
    const pending = getAllReposStatusAsync(paths)
      .catch(() => cached?.repos || null)
      .finally(() => repoRefreshInFlight.delete(key));
    repoRefreshInFlight.set(key, pending);
  }
  if (cached) return cached.repos;
  return {
    code: getRepoColdStub("code", paths.codeDir),
    company: getRepoColdStub("company", paths.companyDir),
  };
}

export function syncRepo({ dir, message = "chore: sync updates", push = false }) {
  if (!fs.existsSync(path.join(dir, ".git"))) {
    throw new Error(`${dir} 不是 Git 仓库`);
  }
  const status = tryGit("status --short", dir) || "";
  let committed = false;
  if (status) {
    execSync("git add -A", { cwd: dir, stdio: "pipe" });
    const safeMsg = message.replace(/"/g, "'");
    execSync(`git commit -m "${safeMsg}"`, { cwd: dir, stdio: "pipe" });
    committed = true;
  }
  const head = tryGit("rev-parse --short HEAD", dir);
  let pushed = false;
  let pushNote = "";
  if (push) {
    const remote = tryGit("remote get-url origin", dir);
    if (!remote) {
      pushNote = "尚未绑定 GitHub origin remote（请先在 GitHub 建库并 git remote add origin）";
    } else {
      execSync("git push", { cwd: dir, stdio: "pipe" });
      pushed = true;
    }
  }
  invalidateRepoStatusCache();
  return { dir, head, committed, pushed, pushNote };
}
