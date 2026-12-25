import { ASTRA, selectedModel } from "../shared/model-id.mjs";
import { isPiRuntime, piDefaultModel, piProvider } from "../execution/pi-runtime.mjs";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { resolveCompanyWorkDir } from "../config/company-config.mjs";
import { getAuthorityForRole } from "../domain/types.mjs";

function roleModel({ runtime, provider, model }) {
  if (model) return selectedModel(model);
  if (!runtime || runtime === "codex") return ASTRA;
  if (isPiRuntime(runtime)) return piDefaultModel(piProvider({ runtime, provider: String(provider ?? "").trim() }));
  return model;
}

function readConcurrency(value = 1) {
  if (!Number.isInteger(value) || value < 1 || value > 8) throw new Error("maxConcurrency 必须为 1 到 8 的整数");
  return value;
}

function readScopeProject(value) {
  if (value == null || value === "") return "";
  if (typeof value !== "string") throw new Error("scopeProject 必须为字符串");
  const slug = value.trim();
  if (!slug) return "";
  if (slug === "_template" || !/^[a-z0-9][a-z0-9_-]*$/.test(slug)) {
    throw new Error(`非法 scopeProject: "${slug}"`);
  }
  return slug;
}

function readDomainRefs(value) {
  if (value == null || (Array.isArray(value) && value.length === 0)) return undefined;
  if (!Array.isArray(value) || value.length > 4) throw new Error("domainRefs 必须为最多 4 条部门参考指针的数组");
  return Array.from(value, ref => {
    if (typeof ref?.label !== "string" || !ref.label.trim() || typeof ref.path !== "string" || !ref.path.trim()) {
      throw new Error("domainRefs 每条指针的 label 和 path 必须为非空字符串");
    }
    return { label: ref.label.trim(), path: ref.path.trim() };
  });
}

export function mergeLegacyRoleDocs(charter = "", sop = "") {
  const hasCharter = charter.trim();
  const hasSop = sop.trim();
  return hasCharter && hasSop ? `## 岗位职责\n\n${charter}\n\n## 工作规范\n\n${sop}` : hasCharter || hasSop;
}

function readOptionalRegularFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) return undefined;
  return fs.readFileSync(file, "utf8");
}

function workspaceAgentsPath(companyDir, id) {
  const workspaces = path.join(companyDir, "workspaces");
  const workspace = path.join(workspaces, id);
  for (const dir of [workspaces, workspace]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`岗位工作目录必须为真实目录：${dir}`);
  }
  const file = path.join(workspace, "AGENTS.md");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`岗位说明必须为普通文件：${file}`);
  return file;
}

function writeAgents(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, contents, { flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function readFallbackRoleDocs(roleDir) {
  const roleAgentsFile = path.join(roleDir, "AGENTS.md");
  const roleAgentsDocs = readOptionalRegularFile(roleAgentsFile);
  if (roleAgentsDocs?.trim()) return { text: roleAgentsDocs, source: "role-dir", file: roleAgentsFile };
  const legacyDocsMerged = mergeLegacyRoleDocs(...legacyDocs.map(name => readOptionalRegularFile(path.join(roleDir, name))));
  if (legacyDocsMerged.trim()) return { text: legacyDocsMerged, source: "legacy", file: roleDir };
  return null;
}

const legacyDocs = ["charter.md", "sop.md"];
const removeLegacyDocs = roleDir => legacyDocs.forEach(name => fs.rmSync(path.join(roleDir, name), { force: true }));

export class RoleRegistry extends EventEmitter {
  constructor(rolesDir, companyDir = path.dirname(path.resolve(rolesDir))) {
    super();
    this.rolesDir = rolesDir;
    this.companyDir = companyDir;
    this.roles = new Map();
    this.watcher = null;
    this.workspaceWatchers = new Map();
    this.reloadTimer = null;
    fs.mkdirSync(this.rolesDir, { recursive: true });
    this.loadAll();
  }

  loadRoleFromDir(roleDir) {
    const jsonPath = path.join(roleDir, "role.json");
    if (!fs.existsSync(jsonPath)) return null;
    const { domainRefs: rawRefs, guardrails, ...raw } = JSON.parse(fs.readFileSync(jsonPath, "utf8").replace(/^\uFEFF/, ""));
    if (typeof raw.id !== "string" || !/^[a-z0-9-]+$/.test(raw.id)) throw new Error("非法岗位 ID");
    const { workspaceScope: _unusedScope, ...guard } = guardrails || {};
    const agentsPath = workspaceAgentsPath(this.companyDir, raw.id);
    const workspaceDocs = readOptionalRegularFile(agentsPath);
    let agentsMd = workspaceDocs;
    let agentsSource = "workspace";
    if (workspaceDocs === undefined || !workspaceDocs.trim()) {
      const fallback = readFallbackRoleDocs(roleDir);
      if (fallback) {
        if (workspaceDocs !== undefined) {
          const fallbackTarget = fallback.source === "role-dir" ? fallback.file : `${fallback.file} 下的 legacy 规范`;
          console.warn(`[RoleRegistry] 岗位 ${raw.id} 的 ${agentsPath} 为空或仅含空白，已回退加载 ${fallbackTarget}`);
        }
        agentsMd = fallback.text;
        agentsSource = fallback.source;
      } else if (workspaceDocs !== undefined) {
        console.warn(`[RoleRegistry] 岗位 ${raw.id} 的 ${agentsPath} 为空或仅含空白，且未找到可用的 roles/AGENTS.md 或 legacy 规范`);
        agentsSource = "empty";
      } else {
        agentsMd = "";
        agentsSource = "legacy";
      }
    }
    const domainRefs = readDomainRefs(rawRefs);
    const scopeProject = readScopeProject(raw.scopeProject);
    const role = {
      ...raw,
      model: roleModel(raw),
      directOwnerContact: true,
      defaultDir: resolveCompanyWorkDir(this.companyDir, raw.defaultDir || (scopeProject ? `projects/${scopeProject}` : `workspaces/${raw.id}`)),
      guardrails: guard,
      ...(scopeProject && { scopeProject, temporary: true }),
      ...(domainRefs && { domainRefs }),
      maxConcurrency: readConcurrency(raw.maxConcurrency),
      agentsMd,
      agentsPath,
      agentsSource,
      _dir: roleDir,
      _loadedAt: new Date().toISOString(),
    };
    role.effectiveAuthority = getAuthorityForRole(role);
    return role;
  }

  loadAll() {
    const next = new Map();
    for (const ent of fs.readdirSync(this.rolesDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      try {
        const role = this.loadRoleFromDir(path.join(this.rolesDir, ent.name));
        if (role?.id) next.set(role.id, role);
      } catch (err) {
        console.error(`[RoleRegistry] Failed to load ${ent.name}:`, err.message);
      }
    }
    this.roles = next;
    this.syncWorkspaceWatchers();
    this.emit("reloaded", this.list());
    return this.list();
  }

  queueReload() {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => this.loadAll(), 180);
  }

  syncWorkspaceWatchers() {
    if (!this.watcher) return;
    const dirs = new Set(this.list().map(role => path.dirname(role.agentsPath)).filter(dir => fs.existsSync(dir)));
    for (const [dir, watcher] of this.workspaceWatchers) {
      if (dirs.has(dir)) continue;
      watcher.close();
      this.workspaceWatchers.delete(dir);
    }
    for (const dir of dirs) {
      if (this.workspaceWatchers.has(dir)) continue;
      try {
        this.workspaceWatchers.set(dir, fs.watch(dir, (_, filename) => {
          if (filename === "AGENTS.md") this.queueReload();
        }));
      } catch (error) {
        console.error("[RoleRegistry] 工作目录监听失败:", error.message);
      }
    }
  }

  startWatch() {
    if (this.watcher) return;
    try {
      this.watcher = fs.watch(this.rolesDir, { recursive: true }, () => this.queueReload());
      this.syncWorkspaceWatchers();
    } catch (err) {
      console.error("[RoleRegistry] fs.watch unavailable:", err.message);
    }
  }

  stopWatch() {
    clearTimeout(this.reloadTimer);
    this.watcher?.close();
    this.watcher = null;
    for (const watcher of this.workspaceWatchers.values()) watcher.close();
    this.workspaceWatchers.clear();
  }

  list() {
    return Array.from(this.roles.values()).sort((a, b) => {
      if ((a.tier ?? 9) !== (b.tier ?? 9)) return (a.tier ?? 9) - (b.tier ?? 9);
      return a.id.localeCompare(b.id);
    });
  }

  get(id) {
    return this.roles.get(id) || null;
  }

  getDirectReports(managerId) {
    return this.list().filter((r) => r.reportsTo === managerId);
  }

  validateHierarchy(roleId, reportsTo) {
    if (!reportsTo || reportsTo === "owner") return;
    if (reportsTo === roleId) throw new Error(`汇报关系非法：${roleId} 不能向自己汇报`);
    let cursor = reportsTo;
    const seen = new Set([roleId]);
    while (cursor && cursor !== "owner") {
      if (seen.has(cursor)) {
        throw new Error(`检测到循环汇报链：${roleId} -> ${reportsTo}`);
      }
      seen.add(cursor);
      cursor = this.roles.get(cursor)?.reportsTo;
    }
  }

  saveRole(spec) {
    if (!spec?.id || !/^[a-z0-9-]+$/.test(spec.id)) {
      throw new Error("岗位 ID 仅支持小写字母、数字和连字符 (/^[a-z0-9-]+$/)");
    }
    const reportsTo = spec.id === "ceo" ? "owner" : spec.reportsTo || "ceo";
    this.validateHierarchy(spec.id, reportsTo);

    const domainRefs = readDomainRefs(spec.domainRefs);
    const scopeProject = spec.scopeProject !== undefined
      ? readScopeProject(spec.scopeProject)
      : readScopeProject(this.get(spec.id)?.scopeProject);
    const defaultDir = spec.defaultDir === undefined
      ? (this.get(spec.id)?.defaultDir ?? (scopeProject ? `projects/${scopeProject}` : undefined))
      : spec.defaultDir;
    if (defaultDir != null && typeof defaultDir !== "string") throw new Error("defaultDir 必须为目录字符串");
    const configuredDir = defaultDir?.trim() || null;
    const relative = configuredDir && path.relative(this.companyDir, resolveCompanyWorkDir(this.companyDir, configuredDir));
    const localDir = relative != null && !path.isAbsolute(relative) && !relative.split(path.sep).includes("..");
    const maxConcurrency = readConcurrency(spec.maxConcurrency);
    const roleDir = path.join(this.rolesDir, spec.id);

    const { agentsMd, charter, sop, memory, _dir, _loadedAt, effectiveAuthority, state, ...meta } = spec;
    const file = workspaceAgentsPath(this.companyDir, spec.id);
    const explicitDocs = agentsMd !== undefined || charter !== undefined || sop !== undefined;
    const workspaceFileDocs = explicitDocs ? undefined : readOptionalRegularFile(file);
    const docs = agentsMd !== undefined ? agentsMd
      : charter !== undefined || sop !== undefined ? mergeLegacyRoleDocs(charter, sop)
      : (workspaceFileDocs?.trim()
        ? workspaceFileDocs
        : readFallbackRoleDocs(roleDir)?.text ?? this.get(spec.id)?.agentsMd ?? workspaceFileDocs ?? "");
    if (typeof docs !== "string") throw new Error("AGENTS.md 正文必须为字符串");
    const tier = spec.id === "ceo" ? 1 : Number(meta.tier ?? 3);
    const previousAuthority = this.get(spec.id)?.authority;
    const authority = {
      ...meta.authority,
      canManagePlatform: meta.authority?.canManagePlatform ?? previousAuthority?.canManagePlatform,
    };
    const defaultAuth = getAuthorityForRole({ id: spec.id, tier, authority });

    const runtime = meta.runtime || "codex";
    const specialistCodex = tier >= 3 && runtime === "codex";
    const [defaultProvider, defaultModel] = {
      "antigravity-cli": ["google", "gemini-4-neon-high"],
      "gemini-cli": ["google", "gemini-3.1-pro"],
      mock: ["mock", "mock-1"],
    }[runtime] || [piProvider({ runtime })];
    const rawTimeout = meta.circuitBreaker?.runTimeoutSec;
    const runTimeoutSec =
      rawTimeout === undefined || rawTimeout === null || rawTimeout === "" ? 0 : Math.max(0, Number(rawTimeout));
    const thinking = String(meta.thinking ?? "").trim() || (specialistCodex ? "max" : "low");

    const normalized = {
      id: meta.id,
      name: meta.name || meta.id,
      title: meta.title || "专员",
      avatar: meta.avatar || (tier === 1 ? "👑" : tier === 2 ? "🧭" : "🧩"),
      tier,
      reportsTo,
      directOwnerContact: true,
      enabled: meta.enabled !== false,
      ...((meta.temporary === true || Boolean(scopeProject)) && { temporary: true }),
      ...(scopeProject && { scopeProject }),
      defaultDir: localDir ? relative.split(path.sep).join("/") || "." : configuredDir,
      ...(domainRefs && { domainRefs }),
      ...(maxConcurrency > 1 && { maxConcurrency }),
      runtime,
      provider:
        meta.provider !== undefined && String(meta.provider).trim() !== ""
          ? String(meta.provider).trim()
          : defaultProvider,
      model: roleModel(meta) || defaultModel,
      thinking,
      authority: {
        canGitPush: defaultAuth.canGitPush,
        canOperateRemoteInfra: defaultAuth.canOperateRemoteInfra,
        canManageOrg: defaultAuth.canManageOrg,
        ...(defaultAuth.canManagePlatform ? { canManagePlatform: true } : {}),
      },
      guardrails: {
        permissionMode: meta.guardrails?.permissionMode || "full",
        allowedTools: meta.guardrails?.allowedTools || [
          "read",
          "write",
          "edit",
          "bash",
          "powershell",
          "grep",
          "find",
          "ls",
        ],
        forbiddenActions: Array.isArray(meta.guardrails?.forbiddenActions) ? meta.guardrails.forbiddenActions : [],
      },
      circuitBreaker: {
        // 明确不管理 Token 预算，默认不设硬性执行超时（runTimeoutSec=0 表示无超时）
        maxConsecutiveErrors: Number(meta.circuitBreaker?.maxConsecutiveErrors ?? 3),
        maxDelegationDepth: (() => {
          const rawDepth = Number(meta.circuitBreaker?.maxDelegationDepth);
          const minSafeDepth = Number(tier) >= 3 ? 3 : 2;
          return Math.max(minSafeDepth, Number.isFinite(rawDepth) ? rawDepth : 4);
        })(),
        maxTurnsPerTask: Number(meta.circuitBreaker?.maxTurnsPerTask ?? 6),
        runTimeoutSec,
        cooldownSec: Number(meta.circuitBreaker?.cooldownSec ?? 30),
      },
      triggers: Array.isArray(meta.triggers) ? meta.triggers.map((t) => ({ ...t })) : [],
    };

    if (readOptionalRegularFile(file) !== docs) writeAgents(file, docs);
    fs.mkdirSync(roleDir, { recursive: true });
    fs.writeFileSync(path.join(roleDir, "role.json"), JSON.stringify(normalized, null, 2) + "\n", "utf8");
    if (explicitDocs || docs.trim()) removeLegacyDocs(roleDir);

    this.loadAll();
    return this.get(spec.id);
  }

  migrateRoleDocs() {
    const roles = this.list();
    for (const role of roles) {
      if (role.agentsSource === "legacy" || role.agentsSource === "role-dir") writeAgents(role.agentsPath, role.agentsMd);
      removeLegacyDocs(role._dir);
    }
    this.loadAll();
    return roles.map(role => role.id);
  }

  deleteRole(id) {
    if (id === "ceo") throw new Error("无法删除 CEO 岗位");
    const role = this.get(id);
    if (!role) return;
    const file = workspaceAgentsPath(this.companyDir, id);
    const roleDir = role._dir;
    if (fs.existsSync(roleDir)) {
      fs.rmSync(roleDir, { recursive: true, force: true });
    }
    fs.rmSync(file, { force: true });
    // Re-parent any orphaned direct reports to ceo
    for (const r of this.list()) {
      if (r.reportsTo === id) {
        this.saveRole({ ...r, reportsTo: "ceo" });
      }
    }
    this.loadAll();
  }
}
