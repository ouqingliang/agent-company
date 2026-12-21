import fs from "node:fs";
import path from "node:path";
import { inspectKnownMounts, resolveCompanyWorkDir } from "../config/company-config.mjs";
import { isPlatformAdminRole } from "../domain/types.mjs";

export const MAX_READABLE_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_WORKSPACE_WRITE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME_TYPES = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
});
const ALLOWED_IMAGE_EXTS = new Set(Object.keys(IMAGE_MIME_TYPES));
export const SENSITIVE_PATH_SEGMENTS = Object.freeze([
  ".env", ".env.*", ".ssh", ".aws", "id_rsa", "id_rsa.*", "id_ed25519", "id_ed25519.*", "secrets",
]);

export const isAgentsRuleName = name => name.toLowerCase() === "agents.md";

// Resolve existing ancestors and dangling symlinks, including when AGENTS.md does not exist yet.
function resolveWriteTarget(file, links = 0) {
  try { return fs.realpathSync.native(file); }
  catch (err) { if (err.code !== "ENOENT") throw err; }
  const parent = path.dirname(file);
  if (parent === file) return file;
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    if (links >= 40) throw new Error("写入路径的软链接层级过深");
    const target = fs.readlinkSync(file);
    return resolveWriteTarget(path.isAbsolute(target) ? target : parent + path.sep + target, links + 1);
  }
  return path.join(resolveWriteTarget(parent, links), path.basename(file));
}

export function sharedAgentsPath(paths) {
  return paths?.companyDir ? path.join(path.dirname(resolveWriteTarget(path.resolve(paths.companyDir))), "AGENTS.md") : null;
}

export function assertSafeWorkspaceWrite(
  rawPath,
  { role, paths, companyConfig, cwd = process.cwd(), bytes = null, contentBytes = null, maxBytes = MAX_WORKSPACE_WRITE_BYTES } = {}
) {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    return { ok: false, status: 400, error: "非法或空的写入路径" };
  }
  try {
    const input = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd) + path.sep + rawPath;
    const realTarget = resolveWriteTarget(input);
    const shared = sharedAgentsPath(paths);
    const roots = [shared && path.dirname(shared), companyConfig?.defaultCwd && resolveWriteTarget(resolveCompanyWorkDir(paths?.companyDir, companyConfig.defaultCwd))].filter(Boolean);
    const entry = path.join(resolveWriteTarget(path.dirname(input)), path.basename(input));
    const protectedFile = [entry, realTarget].some(file => isAgentsRuleName(path.basename(file)) &&
      roots.some(root => path.relative(root, path.dirname(file)) === ""));
    if (protectedFile && !isPlatformAdminRole(role, companyConfig)) {
      return { ok: false, status: 403, error: "越权拦截：禁止业务岗位向共享根目录写入 AGENTS.md" };
    }
    if (paths?.companyDir) {
      const workspacesRoot = resolveWriteTarget(path.join(path.resolve(paths.companyDir), "workspaces"));
      const workspaceRels = [entry, realTarget]
        .filter(file => insideRoot(path, workspacesRoot, file))
        .map(file => path.relative(workspacesRoot, file))
        .filter(Boolean);
      if (workspaceRels.length > 0) {
        const hitsDotGit = workspaceRels.some(rel =>
          rel.split(/[\\/]+/).some(seg => seg.trim().toLowerCase() === ".git")
        );
        if (hitsDotGit) {
          return {
            ok: false,
            status: 403,
            error: "安全拦截：禁止向 workspaces/ 内写入 .git 目录或嵌套 Git 仓库（请将代码仓或工作树置于外部目录）",
          };
        }
        const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : MAX_WORKSPACE_WRITE_BYTES;
        const declared = bytes ?? contentBytes;
        const declaredNum = declared === null || declared === undefined ? NaN : Number(declared);
        if (Number.isFinite(declaredNum)) {
          if (declaredNum > limit) {
            const mb = (declaredNum / (1024 * 1024)).toFixed(1);
            return {
              ok: false,
              status: 413,
              error: `写入拦截：workspaces/ 禁止写入超过 ${Math.round(limit / (1024 * 1024))} MB 的大文件（当前 ${mb} MB，请存放至外部目录）`,
            };
          }
        } else {
          const existingStat = fs.statSync(realTarget, { throwIfNoEntry: false });
          if (existingStat?.isFile() && existingStat.size > limit) {
            const mb = (existingStat.size / (1024 * 1024)).toFixed(1);
            return {
              ok: false,
              status: 413,
              error: `写入拦截：workspaces/ 目标文件已超过 ${Math.round(limit / (1024 * 1024))} MB 上限（当前 ${mb} MB，请移至外部目录）`,
            };
          }
        }
      }
    }
    return { ok: true, realTarget };
  } catch (err) {
    return { ok: false, status: 400, error: `无法核实写入路径：${err.message}` };
  }
}

function hasSensitivePathSegment(targetPath) {
  return targetPath.split(/[\\/]+/).some((part) => {
    const name = part.trim().toLowerCase();
    return SENSITIVE_PATH_SEGMENTS.some((rule) => rule.endsWith("*") ? name.startsWith(rule.slice(0, -1)) : name === rule);
  });
}

export function hasSensitiveCredentialSegment(targetPath, { exemptMetadataBasename = null, blockDotConfig = false, allowLeaseJson = false } = {}) {
  const parts = String(targetPath || "").split(/[\\/:]+/);
  return parts.some((part, idx) => {
    let name = part.trim().toLowerCase();
    if (!name) return false;
    // Allow an explicitly declared read-only metadata index filename (e.g. "*-credentials-index.json").
    if (idx === parts.length - 1 && exemptMetadataBasename && name === exemptMetadataBasename.toLowerCase()
        && /credentials-index\.json$/i.test(name)) {
      name = name.replace(/credentials-index\.json$/i, "index.json");
    }
    return (
      name.startsWith(".env") ||
      (blockDotConfig && (name === ".config" || name === ".git")) ||
      name === ".ssh" ||
      name === ".aws" ||
      name === ".netrc" ||
      name === ".lark-cli" ||
      name === "browser-profile" ||
      name === "browser-session" ||
      name === "auth.json" ||
      name === "models.json" ||
      name === "auth-action.json" ||
      (!allowLeaseJson && name === "lease.json") ||
      name.startsWith("id_rsa") ||
      name.startsWith("id_ed25519") ||
      name.includes("secret") ||
      name.includes("credential") ||
      name.includes("cookie") ||
      name.includes("password") ||
      name.includes("passwd") ||
      name.includes("private-key") ||
      name.includes("private_key") ||
      name.includes("privatekey") ||
      (blockDotConfig && name.includes("token")) ||
      (name.endsWith(".json") && (name.includes("session") || name.includes("token"))) ||
      /\.(?:pem|key|p12|pfx)$/.test(name)
    );
  });
}

function collectAllowedRoots(paths, mounts) {
  const candidates = [
    paths?.codeDir,
    paths?.companyDir,
    paths?.memoryDir,
    ...mounts.filter(m => m.status === "available").map(m => m.path),
    ...(process.env.AGENT_COMPANY_READABLE_ROOTS
      ? process.env.AGENT_COMPANY_READABLE_ROOTS.split(path.delimiter)
      : []),
  ];
  const roots = new Set();
  for (const dir of candidates) {
    if (typeof dir !== "string" || !dir.trim()) continue;
    try {
      const real = fs.realpathSync(dir);
      if (fs.statSync(real).isDirectory()) roots.add(real);
    } catch {
      // Safely skip non-existent or cross-platform paths
    }
  }
  return [...roots];
}

function insideRoot(platformPath, root, target) {
  const relative = platformPath.relative(root, target);
  return relative !== ".." && !relative.startsWith(".." + platformPath.sep) && !platformPath.isAbsolute(relative);
}

// Filesystem inputs are literal. URL and Markdown destinations are decoded at their entry points.
function resolveWorkspacePath(rawPath, { paths, companyConfig, cwd, allowedExts, disallowedExtMsg, blockCredentials = false } = {}, directory = false) {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    return { ok: false, status: 400, error: "非法或空的路径参数" };
  }
  const mounts = inspectKnownMounts(companyConfig);
  const reference = /^mount:([^:]+)(?::(.*))?$/.exec(rawPath);
  const [, prefix, tail] = /^([^/\\]+)[/\\]?(.*)$/.exec(rawPath) || [];
  const absolute = path.isAbsolute(rawPath) || /^[A-Za-z]:[\\/]/.test(rawPath);
  const mount = !absolute && mounts.find(m => m.alias === (reference ? reference[1] : prefix));
  if (reference && !mount) return { ok: false, status: 404, error: `外部挂载 ${reference[1]} 不可用：未配置` };
  if (mount && mount.status === "unavailable") {
    return { ok: false, status: 404, error: `外部挂载 ${mount.alias} 不可用：${mount.reason}` };
  }
  const rel = mount ? (reference ? reference[2] || "" : tail) : rawPath;
  if (mount && (path.isAbsolute(rel) || path.win32.isAbsolute(rel))) {
    return { ok: false, status: 403, error: "外部挂载仅接受相对路径" };
  }
  const base = mount ? mount.path : absolute ? null : cwd;
  if (base != null && (typeof base !== "string" || base.includes("\0"))) {
    return { ok: false, status: 400, error: "非法的参考文件基准目录" };
  }
  const input = base ? base + path.sep + rel : rel;
  if (input.split(/[\\/]+/).includes("..")) {
    return { ok: false, status: 403, error: "越权拦截：禁止使用 .. 目录穿越" };
  }
  if (hasSensitivePathSegment(input) || (blockCredentials && hasSensitiveCredentialSegment(input))) {
    return { ok: false, status: 403, error: "安全拦截：禁止读取敏感路径或凭据文件" };
  }
  const inputExt = path.extname(rel).toLowerCase();
  if (allowedExts && !allowedExts.has(inputExt)) {
    return { ok: false, status: 403, error: `${disallowedExtMsg}：${inputExt || "(无后缀)"}` };
  }

  let candidate = input;
  if (!absolute && !base && paths) {
    const searchBases = [paths.companyDir, paths.codeDir];
    candidate = searchBases.filter(Boolean).map((dir) => path.resolve(dir, rawPath)).find((file) => fs.existsSync(file));
  }
  if (!candidate) return { ok: false, status: directory ? 400 : 404, error: `路径不存在：${rawPath}` };
  const unavailable = mounts.find(m => {
    if (m.status !== "unavailable" || typeof m.path !== "string" || !m.path.trim()) return false;
    const platformPath = /^[A-Za-z]:[\\/]/.test(m.path) ? path.win32 : path;
    return insideRoot(platformPath, platformPath.resolve(m.path), platformPath.resolve(candidate));
  });
  if (unavailable) {
    return { ok: false, status: directory ? 400 : 404, error: `外部挂载 ${unavailable.alias} 不可用：${unavailable.reason}` };
  }
  let realTarget, stat;
  try {
    realTarget = fs.realpathSync(candidate);
    if (mount && !insideRoot(path, fs.realpathSync(mount.path), realTarget)) {
      return { ok: false, status: 403, error: "外部挂载目标超出挂载目录" };
    }
    stat = fs.statSync(realTarget);
  } catch {
    return { ok: false, status: directory ? 400 : 404, error: `无法访问${directory ? "目录" : "文件"}：${rawPath}` };
  }

  const ext = path.extname(realTarget).toLowerCase();
  const isSensitiveTarget = (p) => hasSensitivePathSegment(p) || (blockCredentials && hasSensitiveCredentialSegment(p));
  if (isSensitiveTarget(candidate) || isSensitiveTarget(realTarget) || (allowedExts && !allowedExts.has(ext))) {
    return { ok: false, status: 403, error: "安全拦截：目标类型或路径不在允许范围内" };
  }
  if (paths || companyConfig || allowedExts || blockCredentials || directory) {
    const roots = collectAllowedRoots(paths, mounts);
    if (!roots.some(root => insideRoot(path, root, realTarget))) {
      return { ok: false, status: 403, error: "越权拦截：目标不在公司允许只读的工作区目录白名单内" };
    }
  }
  if (directory ? !stat.isDirectory() : !stat.isFile()) {
    return { ok: false, status: allowedExts || blockCredentials ? 403 : 400, error: directory ? "工作路径不是目录" : "仅允许读取普通文件" };
  }
  return { ok: true, realTarget, stat, ext };
}

export function resolveAllowedWorkspaceFile(rawPath, options) {
  return resolveWorkspacePath(rawPath, options);
}

export function resolveAllowedWorkspaceDir(rawDir, options) {
  const result = resolveWorkspacePath(rawDir, options, true);
  if (!result.ok) throw Object.assign(new Error(result.error), { status: result.status });
  return result.realTarget;
}

export function resolveReadableImageFile(rawPath, { paths, companyConfig, readContent = true } = {}) {
  const checked = resolveAllowedWorkspaceFile(rawPath, {
    paths,
    companyConfig,
    allowedExts: ALLOWED_IMAGE_EXTS,
    disallowedExtMsg: "仅允许读取常见图片 (.png/.jpg/.jpeg/.gif/.webp/.svg) 文件，已拒绝",
  });
  if (!checked.ok) return checked;
  const { realTarget, stat, ext } = checked;

  if (stat.size > MAX_READABLE_IMAGE_BYTES) {
    return { ok: false, status: 413, error: `图片超过 10 MB 大小上限 (${Math.round(stat.size / (1024 * 1024))} MB)` };
  }

  let buffer;
  try {
    if (readContent) buffer = fs.readFileSync(realTarget);
    else fs.accessSync(realTarget, fs.constants.R_OK);
  } catch (err) {
    return { ok: false, status: 403, error: `无法读取图片：${err.message}` };
  }
  return {
    ok: true,
    status: 200,
    path: realTarget,
    name: path.basename(realTarget),
    size: stat.size,
    contentType: IMAGE_MIME_TYPES[ext] || "application/octet-stream",
    buffer,
  };
}
