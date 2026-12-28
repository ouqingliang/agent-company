import fs from "node:fs";
import path from "node:path";

export function resolveEnvCompanyDir(env = process.env) {
  const hq = env.AGENT_HQ_DIR?.trim() ? path.resolve(env.AGENT_HQ_DIR) : null;
  const legacy = env.AGENT_COMPANY_DIR?.trim() ? path.resolve(env.AGENT_COMPANY_DIR) : null;
  if (hq && legacy && hq !== legacy) throw new Error("AGENT_HQ_DIR 与 AGENT_COMPANY_DIR 指向不同目录");
  return hq ?? legacy;
}

export function buildCompanyEnv(paths, baseEnv = process.env) {
  const companyDir = paths?.companyDir ?? resolveEnvCompanyDir(baseEnv);
  return companyDir ? { ...baseEnv, AGENT_HQ_DIR: companyDir, AGENT_COMPANY_DIR: companyDir } : { ...baseEnv };
}

export function resolveCompanyWorkDir(companyDir, cwd) {
  return cwd ? path.resolve(companyDir || process.cwd(), cwd) : null;
}

export function toCompanyRelativePath(companyDir, targetPath) {
  if (!companyDir || typeof targetPath !== "string" || !targetPath) return targetPath;
  const rel = path.relative(companyDir, resolveCompanyWorkDir(companyDir, targetPath));
  return path.isAbsolute(rel) || rel.split(path.sep)[0] === ".." ? targetPath : rel.split(path.sep).join("/") || ".";
}

export function inspectKnownMounts(companyConfig) {
  return (Array.isArray(companyConfig?.knownDirs) ? companyConfig.knownDirs : []).map(mount => {
    const dir = mount?.path;
    const alias = mount?.alias || mount?.name || dir || "(未命名)";
    let reason = "未配置路径";
    if (typeof dir === "string" && dir.trim()) {
      try { reason = fs.statSync(dir).isDirectory() ? null : "路径不是目录"; }
      catch (err) { reason = ["ENOENT", "ENOTDIR"].includes(err.code) ? "路径不存在" : `无法访问（${err.code || "未知错误"}）`; }
    }
    return { alias, path: dir ?? null, status: reason ? "unavailable" : "available", reason };
  });
}

/**
 * Clean 2-Repo Separation:
 *  1. codeDir    (`agent-company`): 100% project-agnostic Platform OS code (safe for RSI rollback).
 *  2. companyDir (e.g. `agent-hq`): Personal Company Brain private repo
 *     (company.json, decisions.json, roles/, memory/, checks/)
 *     + gitignored runtime/ (SQLite runtime logs, sessions, .env.local).
 */
export function resolveCompanyPaths({ codeDir, companyDir = null } = {}) {
  const pointersPath = path.join(codeDir, "paths.json");
  let pointers = {};
  if (fs.existsSync(pointersPath)) {
    try {
      pointers = JSON.parse(fs.readFileSync(pointersPath, "utf8").replace(/^\uFEFF/, ""));
    } catch {}
  }

  const envCompanyDir = resolveEnvCompanyDir();
  const resolvedCompanyDir = companyDir ? path.resolve(companyDir)
    : envCompanyDir ?? path.resolve(codeDir, pointers.companyDir || "../agent-hq");
  const runtimeDir = path.join(resolvedCompanyDir, "runtime");

  return {
    codeDir: path.resolve(codeDir),
    companyDir: resolvedCompanyDir,
    rolesDir: path.join(resolvedCompanyDir, "roles"),
    memoryDir: path.join(resolvedCompanyDir, "memory"),
    checksDir: path.join(resolvedCompanyDir, "checks"),
    runtimeDir,
    dbPath: path.join(runtimeDir, "company.db"),
    sessionsDir: path.join(runtimeDir, "sessions"),
  };
}

export class CompanyConfigStore {
  constructor(paths) {
    this.paths = paths;
    this.configPath = path.join(paths.companyDir, "company.json");
    this.localConfigPath = path.join(paths.companyDir, "company.local.json");
    this.envPath = path.join(paths.companyDir, ".env.local");
    fs.mkdirSync(paths.companyDir, { recursive: true });
    fs.mkdirSync(paths.runtimeDir, { recursive: true });
  }

  getLocalConfigPath() {
    return this.localConfigPath;
  }

  loadBaseConfig() {
    if (!fs.existsSync(this.configPath)) {
      const defaults = {
        name: "Agent Company",
        defaultCwd: ".",
        knownDirs: [],
        port: 4310,
        autonomyEnabled: true,
        dailyBriefingTime: "18:00",
        runtimeDefaults: {},
      };
      fs.writeFileSync(this.configPath, JSON.stringify(defaults, null, 2) + "\n", "utf8");
      return defaults;
    }
    return JSON.parse(fs.readFileSync(this.configPath, "utf8").replace(/^\uFEFF/, ""));
  }

  loadLocalConfig() {
    if (!fs.existsSync(this.localConfigPath)) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(this.localConfigPath, "utf8").replace(/^\uFEFF/, ""));
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch {
      return {};
    }
  }

  loadConfig() {
    const base = this.loadBaseConfig();
    const local = this.loadLocalConfig();
    if (!Object.keys(local).length) return base;
    return {
      ...base,
      ...local,
      runtimeDefaults: {
        ...(base.runtimeDefaults && typeof base.runtimeDefaults === "object" ? base.runtimeDefaults : {}),
        ...(local.runtimeDefaults && typeof local.runtimeDefaults === "object" ? local.runtimeDefaults : {}),
      },
      ...(base.harness || local.harness
        ? {
            harness: {
              ...(base.harness && typeof base.harness === "object" ? base.harness : {}),
              ...(local.harness && typeof local.harness === "object" ? local.harness : {}),
            },
          }
        : {}),
    };
  }

  saveConfig(patch) {
    const base = this.loadBaseConfig();
    const local = this.loadLocalConfig();
    const effective = this.loadConfig();
    const nextEffective = {
      ...effective,
      ...patch,
      runtimeDefaults:
        patch && patch.runtimeDefaults && typeof patch.runtimeDefaults === "object"
          ? { ...(effective.runtimeDefaults || {}), ...patch.runtimeDefaults }
          : effective.runtimeDefaults,
      ...(patch && patch.harness && typeof patch.harness === "object"
        ? { harness: { ...(effective.harness || {}), ...patch.harness } }
        : effective.harness !== undefined
          ? { harness: effective.harness }
          : {}),
    };

    if (!Object.keys(local).length) {
      fs.writeFileSync(this.configPath, JSON.stringify(nextEffective, null, 2) + "\n", "utf8");
      return nextEffective;
    }

    const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const nextBase = { ...base, ...nextEffective };
    for (const [k, localVal] of Object.entries(local)) {
      if ((k === "runtimeDefaults" || k === "harness") && localVal && typeof localVal === "object") {
        const mergedObj = { ...(base[k] || {}), ...(nextEffective[k] || {}) };
        for (const [rk, rv] of Object.entries(localVal)) {
          if (eq(mergedObj[rk], rv)) {
            if (base[k] && Object.prototype.hasOwnProperty.call(base[k], rk)) {
              mergedObj[rk] = base[k][rk];
            } else {
              delete mergedObj[rk];
            }
          }
        }
        nextBase[k] = mergedObj;
      } else if (eq(nextEffective[k], localVal)) {
        if (Object.prototype.hasOwnProperty.call(base, k)) {
          nextBase[k] = base[k];
        } else {
          delete nextBase[k];
        }
      }
    }

    fs.writeFileSync(this.configPath, JSON.stringify(nextBase, null, 2) + "\n", "utf8");
    return this.loadConfig();
  }

  loadLocalEnv() {
    const env = { ...process.env };
    if (!fs.existsSync(this.envPath)) return env;
    for (const raw of fs.readFileSync(this.envPath, "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq > 0) {
        const k = line.slice(0, eq).trim();
        const v = line.slice(eq + 1).trim();
        if (k && v) env[k] = v;
      }
    }
    return env;
  }

}
