import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execSync } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Pure, project-agnostic 0-Token Prechecks (Platform OS level).
 * Business-specific checks live inside `<companyDir>/checks/*.mjs` and are loaded dynamically!
 */
const stateStore = new Map();
const customPrechecks = new Map();
const loadedFileMeta = new Map();
const failedFileMeta = new Map();
const importingCheck = new AsyncLocalStorage();
let reloadSeq = 0;
let lastChecksDir = null;
let lastAutoReloadAt = 0;
let reloadInFlight = null;
const AUTO_RELOAD_DEBOUNCE_MS = 2000;

function checkFiles(dir) {
  const files = new Map();
  if (!dir) return files;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".mjs")) continue;
      const file = path.join(dir, name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat?.isFile()) files.set(file, { mtimeMs: stat.mtimeMs, size: stat.size });
    }
  } catch (err) {
    if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
  }
  return files;
}

function unchanged(file, stamp) {
  const prev = failedFileMeta.get(file) || loadedFileMeta.get(file);
  return prev?.mtimeMs === stamp.mtimeMs && prev.size === stamp.size &&
    (!prev.checkName || customPrechecks.has(prev.checkName));
}

export function hasCompanyChecksChanged(dir = lastChecksDir) {
  if (dir !== lastChecksDir) return true;
  const files = checkFiles(dir);
  return [...files].some(([file, stamp]) => !unchanged(file, stamp)) ||
    [...loadedFileMeta.keys(), ...failedFileMeta.keys()].some(file => !files.has(file));
}

async function importChangedChecks(dir) {
  if (dir !== lastChecksDir) {
    customPrechecks.clear();
    loadedFileMeta.clear();
    failedFileMeta.clear();
    lastChecksDir = dir;
  }
  const files = checkFiles(dir);
  for (const [file, { checkName }] of loadedFileMeta) {
    if (files.has(file)) continue;
    loadedFileMeta.delete(file);
    customPrechecks.delete(checkName);
  }
  for (const file of failedFileMeta.keys()) {
    if (!files.has(file)) failedFileMeta.delete(file);
  }
  for (const [file, stamp] of files) {
    if (unchanged(file, stamp)) continue;
    try {
      const previous = loadedFileMeta.get(file);
      if (!/\bexport(?:\s+(?:async\s+)?(?:function|const|let|var|default)\b|\s*\{|\s*\*)/.test(fs.readFileSync(file, "utf8"))) {
        if (previous?.checkName) customPrechecks.delete(previous.checkName);
        loadedFileMeta.set(file, stamp);
        failedFileMeta.delete(file);
        continue;
      }
      const originalExit = process.exit;
      const url = `${pathToFileURL(file).href}?t=${stamp.mtimeMs}-${stamp.size}-${++reloadSeq}`;
      let mod;
      try {
        process.exit = (...args) => {
          if (importingCheck.getStore() === url) throw new Error(`预检模块加载时禁止调用 process.exit(${args[0]})`);
          return originalExit.apply(process, args);
        };
        mod = await importingCheck.run(url, () => import(url));
      } finally {
        process.exit = originalExit;
      }
      const fn = mod.check || mod.default;
      if (typeof fn !== "function") throw new Error("预检模块缺少检查函数");
      const checkName = mod.name || path.basename(file, ".mjs");
      if (previous && previous.checkName !== checkName) customPrechecks.delete(previous.checkName);
      customPrechecks.set(checkName, fn);
      loadedFileMeta.set(file, { ...stamp, checkName });
      failedFileMeta.delete(file);
    } catch (err) {
      failedFileMeta.set(file, stamp);
      console.error(`[Prechecks] Failed to load company check ${file}:`, err.message);
    }
  }
  return Array.from(customPrechecks.keys());
}

export function reloadCompanyChecks(dir = lastChecksDir) {
  if (reloadInFlight) return reloadInFlight.then(() => ensureCompanyChecksFresh(dir));
  reloadInFlight = importChangedChecks(dir).finally(() => { reloadInFlight = null; });
  return reloadInFlight;
}

export async function ensureCompanyChecksFresh(dir = lastChecksDir) {
  if (reloadInFlight) await reloadInFlight;
  if (hasCompanyChecksChanged(dir)) return reloadCompanyChecks(dir);
  return Array.from(customPrechecks.keys());
}

export function loadCompanyChecks(checksDir) {
  lastAutoReloadAt = 0;
  return reloadCompanyChecks(checksDir || null);
}

export function getPendingChecksReload() {
  return reloadInFlight;
}

export function listAvailablePrechecks() {
  return [...Object.keys(PRECHECKS), ...Array.from(customPrechecks.keys())];
}

export function runPrecheck(checkName, context = {}) {
  const fn = customPrechecks.get(checkName) || PRECHECKS[checkName];
  const now = Date.now();
  if (lastChecksDir && !reloadInFlight && now - lastAutoReloadAt >= AUTO_RELOAD_DEBOUNCE_MS &&
      (!fn || hasCompanyChecksChanged())) {
    lastAutoReloadAt = now;
    reloadCompanyChecks().catch(err => console.error("[Prechecks]", err.message));
  }
  if (!fn) {
    return { shouldWake: true, reason: `未知预检器 ${checkName}`, context: {}, estimatedTokensSaved: 0 };
  }
  return fn({ db: null, params: {}, ...context });
}

const precheckDbs = new WeakMap();

export function bindPrecheckDb(memoryStore, db) {
  if (memoryStore && db) precheckDbs.set(memoryStore, db);
}

function getJournalState(memoryStore, db, key) {
  const storeDb = db || (memoryStore && precheckDbs.get(memoryStore));
  return typeof storeDb?.getSchedulerState === "function"
    ? storeDb.getSchedulerState(`precheck:${key}`)
    : stateStore.get(key);
}

function setJournalState(memoryStore, db, key, val) {
  const storeDb = db || (memoryStore && precheckDbs.get(memoryStore));
  if (typeof storeDb?.setSchedulerState === "function") storeDb.setSchedulerState(`precheck:${key}`, val);
  else stateStore.set(key, val);
}

export function hasPendingLessonDelta(memoryStore, db = null) {
  const prev = getJournalState(memoryStore, db, "journal_lesson_hash");
  return Boolean(prev && memoryStore && prev !== memoryStore.getJournalFingerprint().lessonHash);
}

export const PRECHECKS = {
  journal_needs_distillation({ memoryStore, db = null }) {
    if (!memoryStore) {
      return { shouldWake: false, reason: "0-token 预检跳过：未提供 memoryStore", context: {}, estimatedTokensSaved: 3000 };
    }
    const { files, hash, lessonHash } = memoryStore.getJournalFingerprint();
    const prev = getJournalState(memoryStore, db, "journal_needs_distillation");
    const prevLesson = getJournalState(memoryStore, db, "journal_lesson_hash");
    setJournalState(memoryStore, db, "journal_needs_distillation", hash);
    setJournalState(memoryStore, db, "journal_lesson_hash", lessonHash);
    if (!files.length) {
      return { shouldWake: false, reason: "0-token 预检：尚无流水日志", context: {}, estimatedTokensSaved: 3000 };
    }
    if (!prev || prev === hash) {
      const reason = prev ? "memory/journal 无新增流水" : "已建立流水基线";
      return { shouldWake: false, reason: `0-token 预检：${reason} (${files.length} 份)`, context: { files }, estimatedTokensSaved: 3500 };
    }
    return {
      shouldWake: true,
      ...(prevLesson && prevLesson !== lessonHash ? { fastTrack: "lesson" } : {}),
      reason: `检测到 memory/journal/ 有新流水待提炼进 memory/topics/ (${files.at(-1)})`,
      context: { files },
      estimatedTokensSaved: 0,
    };
  },

  git_workspace_delta({ targetDir, params = {} }) {
    const dir = targetDir || params.targetDir;
    if (!dir || !fs.existsSync(dir)) {
      return { shouldWake: false, reason: "0-token 预检跳过：未配置有效 targetDir", context: {}, estimatedTokensSaved: 2000 };
    }
    try {
      const head = execSync("git rev-parse --short HEAD", { cwd: dir, encoding: "utf8" }).trim();
      const status = execSync("git status --short", { cwd: dir, encoding: "utf8" }).trim();
      const sig = `${dir}|${head}|${status}`;
      const prev = stateStore.get(`git_workspace_delta:${dir}`);
      if (prev === sig) {
        return {
          shouldWake: false,
          reason: `0-token 预检：${path.basename(dir)} 无新变更 (HEAD=${head})`,
          context: { head, targetDir: dir },
          estimatedTokensSaved: 3000,
        };
      }
      stateStore.set(`git_workspace_delta:${dir}`, sig);
      if (!prev && !status) {
        return {
          shouldWake: false,
          reason: `0-token 预检：已建立 ${path.basename(dir)} 初始基线 (HEAD=${head})`,
          context: { head, targetDir: dir },
          estimatedTokensSaved: 3000,
        };
      }
      return {
        shouldWake: true,
        reason: `检测到 ${path.basename(dir)} 仓库变化 (HEAD=${head}, 未提交项=${status ? status.split("\n").length : 0})`,
        context: { head, status, targetDir: dir },
        estimatedTokensSaved: 0,
      };
    } catch (err) {
      return { shouldWake: false, reason: `git 预检跳过: ${err.message}`, context: {}, estimatedTokensSaved: 2000 };
    }
  },

  always_wake({ targetDir }) {
    return { shouldWake: true, reason: "定时例行任务到达触发时间", context: { targetDir }, estimatedTokensSaved: 0 };
  },
};

export function resetPrecheckState() {
  stateStore.clear();
  lastAutoReloadAt = 0;
}
