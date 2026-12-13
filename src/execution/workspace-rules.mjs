import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isAgentsRuleName, sharedAgentsPath } from "../core/file-guard.mjs";

function realPath(file) {
  try { return fs.realpathSync(file); }
  catch (err) {
    if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
    return path.resolve(file);
  }
}

export function assertSharedAgentsClean(paths, cwd, extraDirs = []) {
  if (!paths?.companyDir) return;
  const file = sharedAgentsPath(paths);
  const root = path.dirname(file);
  const reachable = [cwd, ...extraDirs].some(dir => {
    const rel = path.relative(root, realPath(dir));
    return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
  });
  // This is a launch gate, not a filesystem sandbox for a worker sharing our UID.
  const name = reachable && fs.readdirSync(root).find(isAgentsRuleName);
  if (name) {
    throw Object.assign(new Error(`共享根规则文件 ${path.join(root, name)} 已出现，阻止启动以免将共享规则注入岗位。请由平台维护方清理。`),
      { code: "SHARED_AGENTS_PRESENT" });
  }
}

export function fingerprintWorkspaceRules(paths, cwd, refs = []) {
  const topics = path.join(paths.memoryDir, "topics");
  const files = new Set([path.join(topics, "owner-preferences.md")]);
  for (const ref of refs) {
    const file = path.resolve(paths.companyDir, ref.path);
    if (path.dirname(file) === topics && file.endsWith(".md")) files.add(file);
  }
  const root = path.dirname(sharedAgentsPath(paths));
  for (let dir = realPath(cwd); dir !== root; dir = path.dirname(dir)) {
    files.add(path.join(dir, "AGENTS.md"));
    if (path.dirname(dir) === dir) break;
  }
  return [...files].flatMap(file => {
    try {
      if (!fs.lstatSync(file).isFile()) return [];
      return [[file, createHash("sha256").update(fs.readFileSync(file)).digest("hex")]];
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
      return [];
    }
  });
}
