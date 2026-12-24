import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { inspectKnownMounts } from "../config/company-config.mjs";
import { hasSensitiveCredentialSegment, resolveAllowedWorkspaceFile } from "../core/file-guard.mjs";
import { localFileLinkPath } from "../shared/markdown-links.mjs";

import { checkPiProviderAuth } from "../execution/adapters/pi-adapter.mjs";
import { addPlugins, runPluginAction } from "./plugins.mjs";
import { cliEnv, getPiLoginState, loginBusy, PI_LOGIN_PROVIDERS, runPiLogin } from "./pi-login.mjs";

const run = promisify(execFile);
const UNIT = /^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/;
const PROTECTED = new Set(["agent-company", "agent-company.service"]);
const ACTIONS = new Set(["start", "stop", "restart", "start_qr_login"]);
const QR_DECISIONS = new Set(["confirm_authorize", "reject_authorize", "switch_account"]);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const SITE_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const PHASE = /^[a-z0-9_]{1,48}$/;
const phaseName = value => typeof value === "string" && PHASE.test(value) ? value : null;
const CACHE_MS = 15_000, HOUR = 3600_000;

const text = value => typeof value === "string" ? value : "";
const array = value => Array.isArray(value) ? value : [];
const iso = value => typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const sampleTime = data => iso(data?.checked_at) ?? iso(data?.updated_at);
const field = (obj, key = "") => text(key).split(".").reduce((o, k) => o && Object.hasOwn(o, k) ? o[k] : undefined, obj);
const relative = value => typeof value === "string" && value && !path.posix.isAbsolute(value) && !path.win32.isAbsolute(value) &&
  !value.includes(":") && !value.includes("\0") && !value.split(/[/\\]/).includes("..");
const state = (status, ttlText = "—", expiresAt = null) => ({ status, ttlText, expiresAt });
const fail = (status, error) => ({ ok: false, status, error });

function duration(ms) {
  const hours = Math.floor(ms / HOUR);
  if (hours >= 24) return `${Math.floor(hours / 24)}d${hours % 24}h`;
  return hours ? `${hours}h` : `${Math.max(1, Math.floor(ms / 60_000))}m`;
}

function expiry(expiresAt, warnHours, now) {
  const left = Date.parse(expiresAt) - now;
  return state(left <= 0 ? "red" : left < warnHours * HOUR ? "yellow" : "green",
    `${left <= 0 ? "已过期" : "余"} ${duration(Math.abs(left))}`, expiresAt);
}

function safeFile(raw, ext, ctx, { indexName, cwd } = {}) {
  // Reuse the single credential path guard, only exempting a baseline-declared metadata index basename and probe lease files.
  const sensitive = (file) => hasSensitiveCredentialSegment(file, { exemptMetadataBasename: indexName, blockDotConfig: true, allowLeaseJson: true });
  if (sensitive(text(raw))) return fail(403);
  const result = resolveAllowedWorkspaceFile(raw, { paths: ctx.paths, companyConfig: ctx.companyConfig, cwd, allowedExts: new Set([ext]) });
  return result.ok && sensitive(result.realTarget) ? fail(403) : result;
}

function readJson(raw, ctx, options) {
  const file = safeFile(raw, ".json", ctx, options);
  if (!file.ok) return file;
  if (file.stat.size > 512 * 1024) return { ...file, ...fail(413) };
  try { return { ...file, data: JSON.parse(fs.readFileSync(file.realTarget, "utf8")) }; }
  catch { return { ...file, ...fail(422) }; }
}

export function loadServiceRegistry(ctx, plugins = false, includeInactive = false) {
  const opts = { cwd: ctx.paths.companyDir };
  const baselineFile = readJson("services.json", ctx, opts);
  const base = baselineFile.realTarget === path.join(fs.realpathSync(opts.cwd), "services.json") ? baselineFile.data : null;
  const localFile = readJson("services.local.json", ctx, opts);
  const local = localFile.data;
  const entries = new Map();
  const valid = config => (config?.schemaVersion ?? 1) === 1 ? array(config?.services)
    .filter(item => /^[a-z0-9][a-z0-9_-]*$/.test(text(item?.id))) : [];
  const invalid = (file, config) => file.status !== 404 &&
    (!file.ok || !config || typeof config !== "object" || Array.isArray(config) ||
      (config.schemaVersion ?? 1) !== 1 || (config.services !== undefined &&
        (!Array.isArray(config.services) || valid(config).length !== config.services.length)));
  entries.invalid = invalid(baselineFile, base) || invalid(localFile, local);
  const overrides = new Map(valid(local).map(item => [item.id, item]));
  const baseline = new Map(valid(base).map(item => [item.id, item]));
  entries.mode = base?.mode === "open" || local?.mode === "open" ? "open" :
    base?.mode === "company" || baseline.size || overrides.size ? "company" : "open";
  for (const id of new Set([...baseline.keys(), ...overrides.keys()])) {
    const item = baseline.get(id), local = overrides.get(id);
    if (!includeInactive && (entries.mode === "open" || item?.enabled === false || local?.enabled === false)) continue;
    // Local configuration can describe services and read-only probes, never grant executable authority.
    const level = item?.controlLevel ?? "red_readonly";
    const session = ["green_qr_login", "green_managed_session", "green_pi_login"].includes(level);
    const probe = session || item?.probe?.script ? item.probe :
      local?.probe === null ? null : { ...item?.probe, ...local?.probe, script: item?.probe?.script, args: item?.probe?.args,
        siteLabels: item?.probe?.siteLabels, detailLabels: item?.probe?.detailLabels };
    entries.set(id, {
      ...item, ...local, id, probe, groupId: id,
      section: item?.lifecycle ? "history" : item?.category === "shared_auth" && item.probe?.type === "cred_meta" ? "optional" :
        item?.category === "platform" ? "system" : "operations",
      protected: Boolean(item?.selfProtected || local?.selfProtected || item?.category === "platform" ||
        [id, item?.systemdUnit, item?.probe?.unit, item?.qrLogin?.systemdUnit].some(unit => PROTECTED.has(unit))),
      controlLevel: local?.controlLevel === "red_readonly" ? "red_readonly" : level,
      _lockedReadonly: item?.selfProtected || item?.category === "cluster" ||
        [item?.systemdUnit, item?.probe?.unit, item?.qrLogin?.systemdUnit].some(unit => PROTECTED.has(unit)) ||
        (local?.qrLogin?.script !== undefined && local.qrLogin.script !== item?.qrLogin?.script),
      systemdUnit: item?.systemdUnit, qrLogin: item?.qrLogin, managedAction: item?.managedAction,
      passwordLogin: item?.passwordLogin,
      _trustedPasswordScript: item?.passwordLogin?.script, _trustedPasswordArgs: item?.passwordLogin?.args,
      _indexName: item?.probe?.type === "cred_meta" ? text(item.probe.path).split(/[/\\:]/).pop() : null,
      _trustedScript: item?.qrLogin?.script, _trustedPiProvider: item?.probe?.provider,
      _trustedSelfPath: item?.probe?.type === "http_health" ? item.probe.selfPath : undefined,
      _trustedProbeScript: item?.probe?.script, _trustedProbeArgs: item?.probe?.args,
      _trustedManagedScript: item?.managedAction?.script, _trustedManagedArgs: item?.managedAction?.args,
    });
  }
  // File guards still need the complete registry, including disabled QR paths.
  if (includeInactive) return entries;
  addPlugins(entries, control);
  const raw = ctx.db?.getSchedulerState?.("plugin_registration") ?? "{}";
  let choices;
  try { choices = JSON.parse(raw); } catch { choices = null; }
  if (!choices || typeof choices !== "object" || Array.isArray(choices) ||
      (Object.hasOwn(choices, "items") && (!choices.items || typeof choices.items !== "object" || Array.isArray(choices.items) ||
        Object.values(choices.items).some(v => !["enabled", "removed", "removed-off"].includes(v))))) {
    throw Object.assign(new Error("插件登记损坏，已暂停操作"), { status: 409 });
  }
  // A rewrite can reuse all file timestamps. The same content revision guards reads and writes.
  entries.version = createHash("sha256").update(JSON.stringify([base, local, raw])).digest("hex");
  entries.inactive = [];
  entries.choices = choices;
  for (const [id, service] of entries) {
    const saved = !service.protected && choices.items?.[id];
    const removed = saved === "removed" || saved === "removed-off";
    const off = ["history", "optional"].includes(service.section) && baseline.get(id)?.enabled !== true;
    if (!removed && (!off || saved === "enabled")) continue;
    entries.inactive.push({ id, name: text(service.name) || id, section: removed ? "removed" : service.section, protected: Boolean(service.protected) });
    entries.delete(id);
  }
  for (const [id, service] of entries.legacy) {
    if (!entries.has(service.groupId)) entries.legacy.delete(id);
  }
  if (plugins) return entries;
  entries.legacy.version = entries.version;
  entries.legacy.mode = entries.mode;
  return entries.legacy;
}

function control(service) {
  if (service._lockedReadonly === true || service.selfProtected === true || service.category === "cluster" ||
      [service.id, service.systemdUnit, service.probe?.unit, service.qrLogin?.systemdUnit].some(unit => PROTECTED.has(unit))) return "red_readonly";
  if (typeof service.option === "function") return "plugin";
  if (service.controlLevel === "green_controllable" && UNIT.test(text(service.systemdUnit))) return service.controlLevel;
  if (service.controlLevel === "green_qr_login" && service.qrLogin) return service.controlLevel;
  if (service.controlLevel === "green_managed_session" && service.managedAction?.action === "renew_session" &&
      service._trustedManagedScript) return service.controlLevel;
  if (service.controlLevel === "green_pi_login" && service.probe?.type === "pi_auth" &&
      service._trustedPiProvider === service.probe.provider && PI_LOGIN_PROVIDERS.has(service.probe.provider)) return service.controlLevel;
  return "red_readonly";
}

function privateStat(file, mode, dir, ctx) {
  try {
    const stat = (ctx.lstat || fs.lstatSync)(file);
    if ((dir ? stat.isDirectory() : stat.isFile()) && (stat.mode & 0o077) === 0 &&
        (mode == null || (stat.mode & 0o7777) === mode)) return stat;
  } catch {}
  return null;
}

// Display fields come from a public status document. Discard URLs, credential assignments and control characters.
function displayText(value, limit = 80) {
  const clean = text(value).trim();
  return /[\x00-\x1f\x7f]|:\/\/|\bbearer\s|eyJ[A-Za-z0-9_-]+|(?:cookie|token|password|secret|authorization|api[_-]?key|access[_-]?key|session(?:[_-]?id)?|passwd|private[_-]?key)["']?\s*[:=]/i.test(clean)
    ? "" : clean.slice(0, limit);
}

function mappedLabel(labels, key) {
  return labels && typeof labels === "object" && !Array.isArray(labels) && typeof key === "string" && Object.hasOwn(labels, key)
    ? displayText(labels[key]) : "";
}

function projectSites(raw, probe) {
  const entries = Array.isArray(raw) ? raw.map(site => [site?.id, site]) : Object.entries(raw ?? {});
  return entries.flatMap(([id, site]) => {
    if (!SITE_ID.test(text(id)) || !site || typeof site !== "object") return [];
    const value = typeof site.status === "string" ? site.status.trim().toLowerCase() : site.status ?? site.ok;
    const status = [true, "green", "ok", "online", "healthy", "ready", "up", "active", "logged_in"].includes(value) ? "green" :
      ["yellow", "pending", "warning", "degraded"].includes(value) ? "yellow" : "red";
    const rawDetail = site.detail ?? site.message;
    return [{ id, label: displayText(site.label) || mappedLabel(probe.siteLabels, id) || id, status,
      detail: mappedLabel(probe.detailLabels, rawDetail) || displayText(rawDetail),
      checkedAt: iso(site.checked_at ?? site.checkedAt) }];
  });
}

function loginResults(data, service) {
  const raw = data.login_results;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.entries(raw).map(([id, value]) => {
    const status = ["ok", "needs_auth", "not_attempted"].includes(value) ? value : "error";
    const detail = mappedLabel(service.probe?.detailLabels, data.login_details?.[id]) ||
      (status === "needs_auth" ? mappedLabel(service.qrLogin?.authHints, id) : "");
    return { label: mappedLabel(service.probe?.siteLabels, id) || "站点", status, detail };
  });
}

function loginStatus(phase, results) {
  const ok = results.filter(site => site.status === "ok").length;
  if (!ok) return "failed";
  return phase === "logged_in" && ok === results.length ? phase : "partial_success";
}

function qrPresentation(qr) {
  const stageLabels = Object.fromEntries(Object.entries(qr.stageLabels ?? {})
    .map(([key, value]) => [key, displayText(value)])
    .filter(([key, label]) => phaseName(key) && label));
  return { qrTitle: displayText(qr.title) || "统一门户扫码登录", actionLabel: displayText(qr.buttonLabel) || "扫码登录", stageLabels };
}

function jsonStatus(probe, ctx, now, file) {
  const warn = probe.warnHours ?? 24;
  if (file.status === 404 && relative(probe.fallbackSessionRel) && ctx.allowHomeStat !== false &&
      process.env.AGENT_COMPANY_DISABLE_HOME_FALLBACK !== "1") {
    const stat = privateStat(path.join(ctx.homeDir || os.homedir(), probe.fallbackSessionRel), null, false, ctx);
    if (stat) return expiry(new Date(stat.mtimeMs + (probe.fallbackSessionTtlHours || 24) * HOUR).toISOString(), warn, now);
  }
  if (!file.ok) return file.status === 404 ? state("yellow", "待状态文件") : state("red", "状态文件不可读");
  const data = file.data ?? {};
  const phase = field(data, probe.statusField ?? "status");
  const sites = projectSites(data.sites, probe);
  const extra = { probedAt: sampleTime(data), sites };
  const expiresAt = probe.expiresField ? iso(field(data, probe.expiresField)) : null;
  const lease = expiresAt ? expiry(expiresAt, warn, now) : null;
  let result;
  if (array(probe.pendingValues).includes(phase)) {
    const qrExpiry = iso(field(data, probe.qrExpiresField));
    result = state("yellow", qrExpiry ? expiry(qrExpiry, Infinity, now).ttlText : "待完成", qrExpiry);
  } else if (sites.length) {
    const online = sites.filter(site => site.status === "green").length;
    const all = online === sites.length;
    result = state(all ? lease?.status ?? "green" : online ? "yellow" : "red",
      `${online}/${sites.length} 站在线${all && lease ? " · " + lease.ttlText : ""}`, expiresAt);
  } else if (["logged_in", "partial_success"].includes(phase) && Object.hasOwn(data, "login_results")) {
    const results = loginResults(data, { probe });
    const online = results.filter(site => site.status === "ok").length;
    const status = loginStatus(phase, results);
    result = state(status === "logged_in" ? lease?.status ?? "green" : status === "partial_success" ? "yellow" : "red",
      `${online}/${results.length} 站已验证`, expiresAt);
  } else if (array(probe.okValues).includes(phase)) {
    result = lease ?? (probe.expiresField ? state("yellow", "有效期未知") : state("green", "常驻运行"));
  } else result = state(phase === "browser_closed" ? "yellow" : "red", phase === "browser_closed" ? "待扫码登录" : "状态异常");
  return { ...result, ...extra };
}

function credentials(probe, ctx, now, indexName) {
  const file = readJson(probe.path, ctx, { indexName });
  if (!file.ok) return file.status === 404 ? state("yellow", "待配置索引文件") : state("red", "索引不可读");
  const entries = array(file.data?.credentials);
  let nearest = null, warnings = false, violations = 0;
  for (const entry of entries) {
    const raw = text(entry?.local_path);
    const dir = entry?.is_dir === true;
    const mode = String(entry?.expected_mode ?? (dir ? "0700" : "0600"));
    const target = raw.startsWith("~/")
      ? relative(raw.slice(2)) && path.join(ctx.homeDir || os.homedir(), raw.slice(2))
      : path.isAbsolute(raw) ? !raw.includes("\0") && !raw.split(/[/\\]/).includes("..") && raw
      : relative(raw) && path.join(ctx.paths.companyDir, raw);
    const expiresAt = iso(entry?.expires_at);
    if (expiresAt && (!nearest || expiresAt < nearest)) nearest = expiresAt;
    if (expiresAt && Date.parse(expiresAt) - now < (entry.warn_days_before ?? 7) * 24 * HOUR) warnings = true;
    if (!target || !/^0?[0-7]{3}$/.test(mode) || !privateStat(target, parseInt(mode, 8), dir, ctx) ||
        (entry?.expires_at && (!expiresAt || Date.parse(expiresAt) <= now))) violations++;
  }
  if (violations) return state("red", `${violations} 项异常${nearest ? ` · ${expiry(nearest, 0, now).ttlText}` : ""}`, nearest);
  if (!entries.length) return state("yellow", "索引无条目");
  return state(warnings ? "yellow" : "green", nearest ? expiry(nearest, 0, now).ttlText : "权限合规", nearest);
}

function hasUserSystemd() {
  if (process.platform !== "linux") return false;
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  return Boolean(runtimeDir && fs.existsSync(path.join(runtimeDir, "systemd", "private")));
}

export function resolveServiceManager(ctx = {}) {
  const explicit = ctx.serviceManager ?? process.env.AGENT_COMPANY_SERVICE_MANAGER;
  if (explicit === "systemd" || explicit === "process") return explicit;
  // Preserve existing host/mock unit tests that inject runCmd without declaring a manager.
  if (typeof ctx.runCmd === "function") return "systemd";
  return hasUserSystemd() ? "systemd" : "process";
}

function supervisorDir(ctx) {
  const envDir = process.env.AGENT_SUPERVISOR_DIR?.trim();
  return path.resolve(envDir || path.join(ctx.paths.companyDir, "runtime", "services", ".supervisor"));
}

function qrPidsDir(ctx) {
  return path.join(ctx.paths.companyDir, "runtime", "services", ".pids");
}

function isSafeUnit(unit) {
  return typeof unit === "string" && UNIT.test(unit) && path.basename(unit) === unit && !unit.includes("..");
}

function isPidAliveNonZombie(pid, expectedStarted = null) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  if (process.platform === "linux") {
    const proc = procIdentity(pid);
    if (!proc || proc.state === "Z" || proc.state === "X") return false;
    // Fail-closed on Linux when caller expects identity verification but starttime is missing.
    if (expectedStarted != null && String(proc.started) !== String(expectedStarted)) return false;
    return true;
  }
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readPrivateJsonFile(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function probeSupervisorUnit(service, unit, ctx) {
  const data = readPrivateJsonFile(path.join(supervisorDir(ctx), `${unit}.json`));
  if (!data) return null;
  if (data.state === "active") {
    return isPidAliveNonZombie(data.pid, data.started)
      ? state("green", "进程托管运行")
      : state("red", "进程已退出");
  }
  if (data.state === "disabled") return state("yellow", "容器未启用");
  if (data.state === "starting" || data.state === "reloading") return state("yellow", "状态切换中");
  if (data.state === "inactive") return service.optional ? state("yellow", "按需下线") : state("red", "未运行");
  return state("red", "未运行");
}

async function probeNonSystemdUnit(service, unit, ctx) {
  if ((unit === "agent-company.service" || unit === "agent-company") && ctx.paths?.listenPort) {
    const token = ctx.authToken ?? process.env.AGENT_COMPANY_AUTH_TOKEN;
    const url = `http://127.0.0.1:${ctx.paths.listenPort}/api/health`;
    try {
      const res = await (ctx.fetch || fetch)(url, {
        redirect: "error",
        signal: AbortSignal.timeout(2500),
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      const ok = res.ok && (await res.json())?.ok === true;
      return ok ? state("green", "容器托管运行") : state("red", "探活未通过");
    } catch {
      return state("red", "探活未通过");
    }
  }
  const supervised = probeSupervisorUnit(service, unit, ctx);
  if (supervised) return supervised;
  const pidInfo = readPrivateJsonFile(path.join(qrPidsDir(ctx), `${unit}.pid`));
  if (pidInfo && isPidAliveNonZombie(pidInfo.pid, pidInfo.started)) return state("green", "进程托管运行");
  return service.optional ? state("yellow", "按需下线") : state("yellow", "无容器托管");
}

function sendSupervisorCommand(ctx, action, unit, timeoutMs = 15_000) {
  const sockPath = process.env.AGENT_SUPERVISOR_SOCK?.trim() || path.join(supervisorDir(ctx), "control.sock");
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    let buf = "";
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error("supervisor timeout")), timeoutMs);
    socket.on("error", err => finish(err));
    socket.on("connect", () => {
      socket.write(JSON.stringify({ action, unit }) + "\n");
    });
    socket.on("data", chunk => {
      buf += chunk.toString("utf8");
      if (buf.length > 64 * 1024) return finish(new Error("supervisor response too large"));
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      try {
        const res = JSON.parse(buf.slice(0, nl));
        finish(null, res);
      } catch (err) {
        finish(err);
      }
    });
    socket.on("end", () => {
      if (!settled) finish(new Error("supervisor closed without response"));
    });
  });
}

async function probeService(service, ctx, now, refresh, cache) {
  if (typeof service.check === "function") return service.check(ctx, refresh);
  const p = service.probe ?? {};
  switch (p.type) {
    case "systemd_user": {
      if (!isSafeUnit(p.unit)) break;
      if (resolveServiceManager(ctx) === "process") {
        return probeNonSystemdUnit(service, p.unit, ctx);
      }
      const { stdout } = await (ctx.runCmd || run)("systemctl",
        ["--user", "show", p.unit, "--property=ActiveState"], { timeout: 2500 });
      const active = /^ActiveState=(.*)$/m.exec(stdout)?.[1]?.trim();
      if (active === "active") return state("green", "常驻运行");
      if (active === "activating" || active === "reloading") return state("yellow", "状态切换中");
      if (active === "inactive" && service.optional) return state("yellow", "按需下线");
      return state("red", "未运行");
    }
    case "http_health": {
      const self = p.selfPath !== undefined;
      if (self && (p.selfPath !== service._trustedSelfPath || !ctx.paths.listenPort ||
          !/^\/(?!\/)/.test(text(p.selfPath)) || p.selfPath.includes("\\"))) break;
      const origin = `http://127.0.0.1:${ctx.paths.listenPort}`;
      const url = new URL(self ? p.selfPath : p.url, self ? origin : undefined);
      if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
          url.username || url.password || (self && (url.origin !== origin || url.pathname.startsWith("/api/services")))) break;
      const token = ctx.authToken ?? process.env.AGENT_COMPANY_AUTH_TOKEN;
      const res = await (ctx.fetch || fetch)(url, { redirect: "error", signal: AbortSignal.timeout(2500),
        headers: self && token ? { Authorization: `Bearer ${token}` } : undefined });
      const ok = res.ok && (!p.okField || field(await res.json(), p.okField) === true);
      if (!res.bodyUsed) await res.body?.cancel();
      return ok ? state("green", text(p.ttlLabel) || "常驻运行") : state("red", "探活未通过");
    }
    case "json_status_file": {
      let file = readJson(p.path, ctx);
      if (service._trustedProbeScript && ctx.allowScriptProbe !== false) {
        const staleMs = (Number.isFinite(p.staleSec) ? Math.max(0, p.staleSec) : 300) * 1000;
        const staleAt = sample => {
          const checked = sampleTime(sample.data);
          return (checked ? Date.parse(checked) : sample.stat?.mtimeMs ?? 0) + staleMs;
        };
        if (file.status !== 403 && (refresh || file.status === 404 || (file.stat && now >= staleAt(file)))) {
          const result = await runScriptAction(service, "probe_now", ctx);
          if (result.ok) runtime(ctx).readCache = runtime(ctx).readPlugins = null;
          file = readJson(p.path, ctx);
          if (!result.ok && !file.ok) return state("red", "探活未完成");
          if (!result.ok && result.status !== 409) {
            const previous = jsonStatus(p, ctx, now, file);
            return { ...previous, status: previous.status === "red" ? "red" : "yellow", ttlText: previous.ttlText + " · 探活失败" };
          }
        }
        const next = staleAt(file);
        if (next > now || staleMs === 0) cache.until = Math.min(cache.until, next);
      }
      return jsonStatus(p, ctx, now, file);
    }
    case "pi_auth": {
      if (control(service) !== "green_pi_login") return state("red", "探针配置无效");
      const { status, missing } = await checkPiProviderAuth(ctx.companyConfig?.runtimeDefaults?.piBin, p.provider, cliEnv(ctx.env));
      if (ctx.plugins && missing) return { ...state("red", "探测失败"), hint: "未找到 Pi CLI，请运行 npm install -g @earendil-works/pi-coding-agent" };
      return status === "ready" ? state("green", "已登录") : state("red", status === "unavailable" ? "探测失败" : "未登录");
    }
    case "cred_meta": return credentials(p, ctx, now, service._indexName);
    case "precheck_plugin": {
      if (!UNIT.test(text(p.checkName))) break;
      const ids = new Set([p.checkName, ...array(ctx.registry?.list()).flatMap(role =>
        array(role.triggers).filter(trig => trig.precheck === p.checkName).map(trig => trig.id))]);
      const row = ctx.db?.listTriggerLogs({ limit: 50 }).find(log => ids.has(log.trigger_id));
      if (row) return state(row.outcome === "triggered" ? "yellow" : row.outcome === "skipped_0token" ? "green" : "red", "最近一次预检");
      return state("yellow", ctx.paths.checksDir && fs.existsSync(path.join(ctx.paths.checksDir, p.checkName + ".mjs")) ? "待首次预检" : "无预检缓存");
    }
  }
  return state("red", "探针配置无效");
}

const instances = new WeakMap();
function runtime(ctx) {
  if (!instances.has(ctx.paths)) instances.set(ctx.paths, { actions: new Map(), qrStarting: new Map(), qrChildren: new Map() });
  return instances.get(ctx.paths);
}

function writePrivatePidFile(dir, unit, record) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${unit}.pid`);
  const tmp = `${target}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, target);
  return target;
}

function removeMatchingPidFile(filePath, pid, started) {
  const existing = readPrivateJsonFile(filePath);
  if (!existing || existing.pid !== pid || (started != null && existing.started !== started)) return;
  try { fs.unlinkSync(filePath); } catch {}
}

async function stopQrProcess(rt, ctx, unit) {
  if (!isSafeUnit(unit)) return;
  const dir = qrPidsDir(ctx);
  const pidFile = path.join(dir, `${unit}.pid`);
  const tracked = rt.qrChildren.get(unit);
  const disk = readPrivateJsonFile(pidFile);
  const pid = tracked?.pid ?? disk?.pid;
  const started = tracked?.started ?? disk?.started ?? null;
  const canSignal = Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid &&
    (process.platform !== "linux" || started != null);
  if (canSignal && isPidAliveNonZombie(pid, started)) {
    const signalGroup = sig => {
      if (process.platform === "linux") {
        const cur = procIdentity(pid);
        if (!cur || String(cur.started) !== String(started)) return;
      }
      if (process.platform !== "win32") signalProcess(-pid, sig);
      signalProcess(pid, sig);
    };
    signalGroup("SIGTERM");
    for (let i = 0; i < 60 && isPidAliveNonZombie(pid, started); i++) await delay(50);
    if (isPidAliveNonZombie(pid, started)) {
      signalGroup("SIGKILL");
      for (let i = 0; i < 40 && isPidAliveNonZombie(pid, started); i++) await delay(25);
    }
  }
  rt.qrChildren.delete(unit);
  if (pid) removeMatchingPidFile(pidFile, pid, started);
  else { try { fs.unlinkSync(pidFile); } catch {} }
}

async function startQrProcess(rt, ctx, id, unit, statusPath, command) {
  await stopQrProcess(rt, ctx, unit);
  rt.qrStarting.set(id, { stamp: stamp(safeFile(statusPath, ".json", ctx)), at: (ctx.now || Date.now)() });
  const env = { ...process.env, AGENT_HQ_DIR: ctx.paths.companyDir, AGENT_COMPANY_DIR: ctx.paths.companyDir };
  for (const key of ["AGENT_COMPANY_AUTH_TOKEN", "AGENT_COMPANY_WORKER_TOKEN", "AGENT_SUPERVISOR_SOCK", "AGENT_SUPERVISOR_DIR"]) {
    delete env[key];
  }
  const child = spawn(command.bin, command.args, {
    cwd: ctx.paths.companyDir,
    env,
    detached: process.platform !== "win32",
    stdio: "ignore",
  });
  let entry = null;
  let exitedEarly = false;
  // Attach exit listener before awaiting spawn so Node always reaps fast-exiting children.
  child.once("exit", () => {
    exitedEarly = true;
    if (entry && rt.qrChildren.get(unit) === entry) rt.qrChildren.delete(unit);
    if (entry) removeMatchingPidFile(entry.pidFile, entry.pid, entry.started);
  });
  await new Promise((resolve, reject) => {
    const onErr = err => reject(err);
    child.once("error", onErr);
    child.once("spawn", () => {
      child.off("error", onErr);
      resolve();
    });
  });
  if (exitedEarly || child.exitCode !== null || child.signalCode !== null || !child.pid || child.pid <= 1) {
    child.unref();
    return;
  }
  const started = process.platform === "linux" ? procIdentity(child.pid)?.started ?? null : null;
  if (process.platform === "linux" && started == null) {
    child.unref();
    return;
  }
  const pidFile = writePrivatePidFile(qrPidsDir(ctx), unit, {
    pid: child.pid,
    started,
    unit,
    startedAt: new Date((ctx.now || Date.now)()).toISOString(),
  });
  entry = { child, pid: child.pid, started, pidFile };
  rt.qrChildren.set(unit, entry);
  if (exitedEarly || child.exitCode !== null || child.signalCode !== null) {
    if (rt.qrChildren.get(unit) === entry) rt.qrChildren.delete(unit);
    removeMatchingPidFile(pidFile, entry.pid, entry.started);
  }
  child.unref();
}

export function disposeServiceProcesses(paths) {
  const rt = instances.get(paths);
  if (!rt) return;
  for (const [unit, entry] of rt.qrChildren) {
    try {
      const canSignal = Number.isSafeInteger(entry.pid) && entry.pid > 1 && entry.pid !== process.pid &&
        (process.platform !== "linux" || entry.started != null);
      if (canSignal && isPidAliveNonZombie(entry.pid, entry.started)) {
        if (process.platform !== "win32") signalProcess(-entry.pid, "SIGTERM");
        signalProcess(entry.pid, "SIGTERM");
      } else {
        removeMatchingPidFile(entry.pidFile, entry.pid, entry.started);
      }
    } catch {}
    rt.qrChildren.delete(unit);
  }
}

function serviceActionBusy(rt, id) {
  const stillStopping = rt.actions.get(id);
  if (stillStopping && !stillStopping()) rt.actions.delete(id);
  return rt.actions.has(id);
}

function invalidateLists(ctx) {
  const rt = runtime(ctx);
  rt.cache = rt.readCache = rt.plugins = rt.readPlugins = null;
}

export async function listServices(ctx, refresh = false) {
  const rt = runtime(ctx), now = (ctx.now || Date.now)();
  const key = ctx.plugins ? (ctx.allowScriptProbe === false ? "readPlugins" : "plugins") :
    (ctx.allowScriptProbe === false ? "readCache" : "cache");
  const registry = loadServiceRegistry(ctx, ctx.plugins);
  ctx.mode = registry.mode;
  if (ctx.plugins && ctx.allowScriptProbe) ctx.management = { revision: registry.version, inactive: registry.inactive };
  if (rt.version !== registry.version) {
    invalidateLists(ctx);
    rt.version = registry.version;
  }
  if (rt[key]?.pending || (!refresh && rt[key] && now < rt[key].until)) return rt[key].result;
  const cache = rt[key] = { pending: true, until: Infinity };
  cache.result = withServiceActivity(ctx, () => Promise.all([...registry.values()].map(async service => {
    const controlLevel = control(service);
    const result = await probeService(service, ctx, now, refresh, cache).catch(() => state("red", "探测失败"));
    return { ...(ctx.plugins && { section: service.section || "core", protected: Boolean(service.protected) }),
      id: service.id, name: text(service.name) || service.id, ownerRole: text(service.ownerRole),
      category: text(service.category), purpose: text(service.purpose), controlLevel, ...result,
      statusLabel: typeof service.check === "function" || controlLevel === "green_pi_login" ? result.ttlText : { green: "正常", yellow: "待处理", red: "异常" }[result.status],
      ...(controlLevel === "green_pi_login" && { provider: service.probe.provider }),
      ...(controlLevel === "green_qr_login" && qrPresentation(service.qrLogin)),
      ...(controlLevel === "green_managed_session" && { actionLabel: displayText(service.managedAction.label) || "静默续期" }),
      ...(controlLevel !== "red_readonly" && service._trustedPasswordScript && SITE_ID.test(text(service.passwordLogin.site)) && {
        passwordLogin: { site: service.passwordLogin.site, label: displayText(service.passwordLogin.label) || "账号登录",
          title: displayText(service.passwordLogin.title) || displayText(service.passwordLogin.label) || "账号登录" },
      }),
      canProbe: controlLevel !== "red_readonly" && Boolean(service._trustedProbeScript),
      checkedAt: new Date(now).toISOString(),
      optional: service.optional === true, confirmStopMessage: text(service.confirmStopMessage) };
  }))).finally(() => { cache.pending = false; cache.until = Math.min(cache.until, (ctx.now || Date.now)() + CACHE_MS); });
  return cache.result;
}

const QR_TIMEOUT = 30_000;
const stamp = file => file.ok ? `${file.stat.ino}:${file.stat.mtimeMs}` : null;

// This preference never edits a service definition, a credential or a machine service.
export function changeRegistration(id, ctx, body) {
  if (body?.confirm !== true || !["remove", "restore", "enable"].includes(body.action)) return fail(400, "请确认插件操作");
  return ctx.db.transaction(() => {
    const entries = loadServiceRegistry(ctx, true);
    if (entries.invalid || entries.version !== body.revision) return fail(409, "插件列表已变化，请刷新后重试");
    const active = entries.get(id), inactive = entries.inactive.find(item => item.id === id);
    if (!active && !inactive) return fail(404, "没有这个插件");
    if ((active || inactive).protected) return fail(403, "系统或自保护服务不可移除");
    const removed = inactive?.section === "removed";
    if (removed !== (body.action === "restore") || (body.action === "enable" && active)) return fail(409, "插件状态已变化");
    const rt = runtime(ctx);
    if (rt.inFlight || loginBusy(ctx.paths) ||
        serviceActionBusy(rt, id) || (rt.qrStarting.has(id) && Date.now() - rt.qrStarting.get(id).at < QR_TIMEOUT)) return fail(409, "检测或操作尚未结束，请稍后重试");
    const changes = new Map(Object.entries(entries.choices.items || {}));
    if (body.action === "remove") changes.set(id, active ? "removed" : "removed-off");
    else if (changes.get(id) === "removed-off") changes.delete(id);
    else changes.set(id, "enabled");
    ctx.db.setSchedulerState("plugin_registration", JSON.stringify({ revision: randomUUID(), items: Object.fromEntries(changes) }));
    invalidateLists(ctx);
    return { ok: true, status: 200 };
  });
}

export function checkServiceAccess(id, endpoint, ctx) {
  const registry = loadServiceRegistry(ctx, true);
  const service = registry.get(id) ?? registry.legacy.get(id);
  if (!service) return fail(404, "服务不存在");
  const level = control(service);
  if (endpoint === "qr") {
    return ["green_qr_login", "green_pi_login", "plugin"].includes(level) ? { ok: true, status: 200, service } : fail(403, "该服务不支持登录面板");
  }
  if (level === "red_readonly") return fail(403, "越权拦截：外部或只读/自保护服务禁止从控制台启停");
  return { ok: true, status: 200, service, level };
}

function realOrParent(candidate) {
  try { return fs.realpathSync(candidate); } catch {}
  try { return path.join(fs.realpathSync(path.dirname(candidate)), path.basename(candidate)); }
  catch { return path.resolve(candidate); }
}

function resolveCandidateTargets(rawPath, ctx) {
  const clean = localFileLinkPath(text(rawPath), true);
  if (!clean || clean.includes("\0") || clean.split(/[/\\]/).includes("..")) return [];
  const mounts = inspectKnownMounts(ctx.companyConfig);
  const reference = /^mount:([^:]+)(?::(.*))?$/.exec(clean);
  const [, prefix, tail] = /^([^/\\]+)[/\\]?(.*)$/.exec(clean) || [];
  const absolute = path.isAbsolute(clean) || /^[A-Za-z]:[\\/]/.test(clean);
  const mount = !absolute && mounts.find(m => m.alias === (reference ? reference[1] : prefix));
  if (mount) {
    if (mount.status !== "available" || !mount.path) return [];
    const rel = reference ? reference[2] || "" : tail;
    if (path.isAbsolute(rel) || path.win32.isAbsolute(rel)) return [];
    return [realOrParent(path.join(mount.path, rel))];
  }
  if (reference) return [];
  if (absolute) return [realOrParent(clean)];
  return [ctx.paths?.companyDir, ctx.paths?.codeDir].filter(Boolean).map(dir => realOrParent(path.resolve(dir, clean)));
}

export function guardServicePrivateReadRequest(rawPath, ctx) {
  const targets = resolveCandidateTargets(rawPath, ctx);
  if (!targets.length) return { ok: true };
  const isPrivatePath = (file) => hasSensitiveCredentialSegment(file, { blockDotConfig: true });
  if (isPrivatePath(text(rawPath)) || targets.some(isPrivatePath)) return fail(403, "禁止读取服务私有文件");
  const serviceRuntimeDir = path.join(realOrParent(ctx.paths.companyDir), "runtime", "services");
  if (targets.some((t) => t === serviceRuntimeDir || t.startsWith(serviceRuntimeDir + path.sep))) {
    return fail(403, "安全拦截：禁止读取公共服务运行态或登录状态文件");
  }
  for (const service of loadServiceRegistry(ctx, false, true).values()) {
    if (!service.qrLogin && !service.managedAction) continue;
    const statusTargets = resolveCandidateTargets(service.qrLogin?.statusPath ?? service.probe?.path, ctx);
    const probeTargets = resolveCandidateTargets(service.probe?.path, ctx);
    const qrTargets = resolveCandidateTargets(service.qrLogin?.qrImage, ctx);
    const authActionTargets = [...new Set([...statusTargets, ...probeTargets])].map((p) =>
      path.join(path.dirname(p), "auth-action.json")
    );
    const protectedSet = new Set([...statusTargets, ...probeTargets, ...qrTargets, ...authActionTargets]);
    if (targets.some((t) => protectedSet.has(t))) {
      return fail(403, "安全拦截：禁止读取公共服务登录状态或授权凭据文件");
    }
  }
  return { ok: true };
}

export function guardServiceQrRawRequest(rawPath, ctx, { isWorker = false, isOwnerAuth = false } = {}) {
  const targets = resolveCandidateTargets(rawPath, ctx);
  if (!targets.length) return { ok: true, isQrAsset: false };
  const rootReal = realOrParent(ctx.paths.companyDir);
  const serviceRuntimeDir = path.join(rootReal, "runtime", "services") + path.sep;
  const entries = [...loadServiceRegistry(ctx, false, true).values()];
  const matches = entries.filter(service => {
    const img = text(service.qrLogin?.qrImage);
    if (!img) return false;
    const imgTargets = resolveCandidateTargets(img, ctx);
    return targets.some(t => imgTargets.includes(t));
  });
  if (!matches.length && !targets.some(t => t.startsWith(serviceRuntimeDir))) return { ok: true, isQrAsset: false };
  if (isWorker) return fail(403, "仅控制台会话可查看登录二维码");
  if (!isOwnerAuth) return fail(401, "未配置或未通过控制台访问令牌认证，已拒绝读取登录二维码");
  const active = matches.some(service => control(service) === "green_qr_login" && getServiceQrState(service.id, ctx)?.data?.qrAvailable);
  return active ? { ok: true, isQrAsset: true } : fail(403, "登录二维码已失效或尚未就绪");
}

function submitQrDecision(id, service, action, ctx, body) {
  const file = readJson(service.qrLogin.statusPath ?? service.probe?.path, ctx);
  const now = (ctx.now || Date.now)();
  const { status, expires_at, pid, action_nonce: nonce, can_switch_account: canSwitch } = file.data ?? {};
  const previous = runtime(ctx).qrStarting.get(id);
  const stale = fail(409, "授权页已变化、过期或已提交，请等页面刷新");
  if (!file.ok || (previous && previous.stamp === stamp(file)) || status !== "approving_authorize" ||
      !(Date.parse(expires_at) > now) || !UUID.test(text(nonce)) || body?.nonce !== nonce ||
      !Number.isSafeInteger(pid) || pid <= 0 || (action === "switch_account" && canSwitch !== true)) return stale;
  try {
    if (ctx.isPidAlive ? !ctx.isPidAlive(pid) : !process.kill(pid, 0)) return stale;
  } catch { return stale; }
  const target = path.join(path.dirname(file.realTarget), "auth-action.json");
  const temp = target + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify({ action, nonce, pid, at: new Date(now).toISOString() }), { mode: 0o600, flag: "wx" });
    fs.linkSync(temp, target); // Publish atomically without replacing a decision already queued.
    return { ok: true, status: 200 };
  } catch (error) {
    return error.code === "EEXIST" ? stale : fail(502, "提交授权操作失败");
  } finally { try { fs.unlinkSync(temp); } catch {} }
}

function scriptCommand(script, args = [], ctx) {
  const ext = path.extname(text(script));
  if (![".mjs", ".py"].includes(ext) || !Array.isArray(args) ||
      !args.every(arg => typeof arg === "string" && !arg.includes("\0"))) return null;
  const root = fs.realpathSync(ctx.paths.companyDir);
  const target = safeFile(script, ext, ctx, { cwd: root });
  if (!target.ok || !target.realTarget.startsWith(path.join(root, "tools") + path.sep) ||
      target.realTarget !== path.resolve(root, script)) return null;
  return { bin: ext === ".py" ? "python3" : process.execPath, args: [target.realTarget, ...args] };
}

function procIdentity(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { pid, state: fields[0], parent: Number(fields[1]), group: Number(fields[2]), started: fields[19] };
  } catch { return null; }
}

function collectManagedTree(root) {
  const members = new Map();
  function visit(pid, parent) {
    const proc = procIdentity(pid);
    if (!proc || members.has(pid) || proc.parent !== parent || (pid === root.pid && proc.started !== root.started)) return;
    members.set(pid, proc);
    // Linux records children separately for each thread, including browser launcher threads.
    const tasks = `/proc/${pid}/task`;
    let tids;
    try { tids = fs.readdirSync(tasks); } catch { return; }
    for (const tid of tids) {
      let children;
      try { children = fs.readFileSync(`${tasks}/${tid}/children`, "utf8"); } catch { continue; }
      for (const child of children.match(/\d+/g) || []) visit(Number(child), pid);
    }
  }
  if (root) visit(root.pid, process.pid);
  return [...members.values()].reverse();
}

function signalProcess(pid, signal) {
  try { process.kill(pid, signal); } catch { /* Exit is verified against the captured process identity. */ }
}

async function stopManagedTree(child, root) {
  if (process.platform !== "linux") {
    if (process.platform !== "win32") signalProcess(-child.pid, "SIGKILL");
    child.kill("SIGKILL");
    return;
  }
  const members = collectManagedTree(root);
  const groups = new Map(members.filter(p => p.pid === p.group).map(p => [p.pid, p.started]));
  groups.set(child.pid, root?.started);
  const remaining = () => members.filter(p => procIdentity(p.pid)?.started === p.started);
  function signalAll(signal) {
    for (const [group, started] of groups) {
      // A group can still hold pipes after its leader exits. Never signal a recycled leader PID.
      const leader = procIdentity(group);
      if (!leader || leader.started === started) signalProcess(-group, signal);
    }
    for (const proc of remaining()) signalProcess(proc.pid, signal);
  }
  signalAll("SIGTERM");
  await delay(250);
  signalAll("SIGKILL");
  for (let i = 0; i < 40 && remaining().length; i++) await delay(25);
  if (remaining().length) return () => remaining().length > 0;
}

async function runManagedCommand(bin, args, { cwd, env, timeout, maxBuffer, stdinText }) {
  const grouped = process.platform !== "win32";
  const child = spawn(bin, args, { cwd, env, detached: grouped, stdio: [stdinText === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
  const root = process.platform === "linux" && child.pid ? procIdentity(child.pid) : null;
  const closed = new Promise(resolve => child.once("close", resolve));
  let stopping, startedCleanup;
  const interrupted = new Promise(resolve => { startedCleanup = resolve; });
  const stop = () => {
    if (stopping || !child.pid) return;
    stopping = stopManagedTree(child, root);
    startedCleanup();
  };
  const output = [];
  let bytes = 0;
  for (const stream of [child.stdout, child.stderr]) {
    let streamBytes = 0;
    stream.on("data", chunk => {
      bytes += chunk.length;
      streamBytes += chunk.length;
      if ((stdinText === undefined ? streamBytes : bytes) > maxBuffer) stop();
      else if (stdinText !== undefined && stream === child.stdout) output.push(chunk);
    });
  }
  if (child.stdin) {
    child.stdin.on("error", stop);
    child.stdin.end(stdinText);
  }
  const timer = setTimeout(stop, timeout);
  try {
    child.once("error", stop);
    const code = await Promise.race([closed, interrupted]);
    if (stopping) {
      const stillStopping = await stopping;
      if (process.platform !== "linux") await closed;
      throw Object.assign(new Error("服务脚本已中止"), { stillStopping });
    }
    if (code === null || (stdinText === undefined && code !== 0)) throw new Error("服务脚本未完成");
    if (stdinText !== undefined) return { code, stdout: Buffer.concat(output).toString("utf8") };
  } finally { clearTimeout(timer); }
}

function passwordLoginResult({ stdout, code }, site) {
  // Child output is private. Translate only known outcomes into public messages.
  for (const line of stdout.trim().split("\n").reverse()) {
    let receipt;
    try { receipt = JSON.parse(line); } catch { continue; }
    if (receipt?.site !== site) break;
    if (code === 0 && receipt.ok === true && receipt.status === "green") return { ok: true, status: 200 };
    if (receipt.ok === false && receipt.status === "red") {
      switch (displayText(receipt.detail)) {
        case "captcha_required": return fail(502, "登录需要人工完成验证码。");
        case "invalid_credentials": return fail(502, "账号或密码错误。");
        case "network_error": return fail(502, "登录服务连接失败，请稍后重试。");
      }
    }
    break;
  }
  return fail(502, "未能确认登录成功，请核对账号或稍后重试。");
}

async function runScriptAction(service, action, ctx, body) {
  const rt = runtime(ctx), id = service.id;
  if (serviceActionBusy(rt, id)) return fail(409, "操作正在执行");
  const invoke = async operation => {
    const probe = operation === "probe_now", login = operation === "password_login";
    const config = probe ? service.probe : login ? service.passwordLogin : service.managedAction;
    const script = probe ? service._trustedProbeScript : login ? service._trustedPasswordScript : service._trustedManagedScript;
    const args = probe ? service._trustedProbeArgs : login ? service._trustedPasswordArgs : service._trustedManagedArgs;
    const command = scriptCommand(script, args, ctx);
    if (!command) return fail(403, "服务脚本未经基线授权或配置无效");
    let stdinText;
    if (login) {
      if (!SITE_ID.test(text(config.site)) || (body?.site !== undefined && body.site !== config.site)) return fail(400, "登录站点无效");
      const username = text(body?.username).trim(), password = text(body?.password);
      if (!username || username.length > 256 || /[\x00-\x1f\x7f-\x9f]/.test(body.username) ||
          !password || password.length > 1024 || password.includes("\0")) return fail(400, "请输入有效的账号和密码");
      stdinText = JSON.stringify({ username, password }) + "\n";
    }
    const limit = probe ? 15_000 : 30_000;
    const ms = config?.timeoutMs;
    const cwd = ctx.paths.companyDir;
    const env = { ...process.env, AGENT_HQ_DIR: cwd, AGENT_COMPANY_DIR: cwd };
    delete env.AGENT_COMPANY_AUTH_TOKEN;
    delete env.AGENT_COMPANY_WORKER_TOKEN;
    const receipt = await (ctx.runCmd || runManagedCommand)(command.bin, command.args, {
      cwd, env, timeout: Number.isSafeInteger(ms) && ms > 0 ? Math.min(ms, limit) : limit,
      killSignal: "SIGKILL", maxBuffer: 64 * 1024, stdinText,
    });
    return login ? passwordLoginResult(receipt, config.site) : { ok: true, status: 200 };
  };
  rt.actions.set(id, null);
  try {
    const result = await invoke(action);
    if (result.ok && action === "renew_session" && service._trustedProbeScript) return await invoke("probe_now");
    return result;
  } catch (error) {
    if (error.stillStopping) rt.actions.set(id, error.stillStopping);
    return fail(502, "服务脚本执行失败或超时");
  } finally { if (!rt.actions.get(id)) rt.actions.delete(id); }
}

export async function withServiceActivity(ctx, work) {
  const rt = runtime(ctx);
  rt.inFlight = (rt.inFlight || 0) + 1;
  try { return await work(); }
  finally { rt.inFlight--; }
}

export function runServiceAction(id, action, ctx, body) {
  return withServiceActivity(ctx, () => performServiceAction(id, action, ctx, body));
}

async function performServiceAction(id, action, ctx, body) {
  const access = checkServiceAccess(id, "action", ctx);
  if (!access.ok) return access;
  const { service, level } = access;
  if (level === "plugin") {
    const option = service.option(body?.provider);
    if (!option || option.readonly || ctx.allowScriptProbe === false) return fail(403, "请检查操作权限及所选账号");
    if (id === "pi" && action !== "try") return runPiLogin(ctx, option.provider, action, body, () => invalidateLists(ctx));
    const rt = runtime(ctx);
    if (serviceActionBusy(rt, id)) return fail(409, "操作正在执行");
    rt.actions.set(id, null);
    try { return await runPluginAction(ctx, option, action, body, () => invalidateLists(ctx)); }
    finally { rt.actions.delete(id); }
  }
  if (action === "probe_now" || action === "renew_session" || action === "password_login") {
    if (action === "renew_session" && level !== "green_managed_session") return fail(403, "该服务未授权续期");
    const result = await runScriptAction(service, action, ctx, body);
    if (result.status !== 409) invalidateLists(ctx);
    return result;
  }
  if (level === "green_managed_session") return fail(403, "该服务未授权此操作");
  if (level === "green_pi_login") {
    return runPiLogin(ctx, service.probe.provider, action, body, () => invalidateLists(ctx));
  }
  const decision = QR_DECISIONS.has(action);
  if (!ACTIONS.has(action) && !decision) return fail(400, "不支持的服务操作");
  const qr = action === "start_qr_login" || decision;
  if (qr !== (level === "green_qr_login")) return fail(403, "不允许对该服务执行此操作");
  const rt = runtime(ctx), cmd = ctx.runCmd || run;
  if (serviceActionBusy(rt, id)) return fail(409, "操作正在执行");
  if (decision) {
    if (!service._trustedScript || service._trustedScript !== service.qrLogin.script) return fail(403, "扫码脚本未经基线授权");
    return submitQrDecision(id, service, action, ctx, body);
  }
  rt.actions.set(id, null);
  try {
    const manager = resolveServiceManager(ctx);
    if (qr) {
      const { script, systemdUnit: unit, statusPath } = service.qrLogin;
      const trustedScript = service._trustedScript;
      if (!trustedScript || text(script) !== trustedScript) return fail(403, "扫码脚本未经基线授权");
      const command = scriptCommand(script, service.qrLogin.args, ctx);
      if (!command || !isSafeUnit(unit)) return fail(403, "扫码登录配置无效");
      if (manager === "process") {
        await startQrProcess(rt, ctx, id, unit, statusPath ?? service.probe?.path, command);
      } else {
        await cmd("systemctl", ["--user", "stop", unit], { timeout: 5000 }).catch(() => {});
        rt.qrStarting.set(id, { stamp: stamp(safeFile(statusPath ?? service.probe?.path, ".json", ctx)), at: (ctx.now || Date.now)() });
        const env = { ...process.env, AGENT_HQ_DIR: ctx.paths.companyDir, AGENT_COMPANY_DIR: ctx.paths.companyDir };
        // The user manager launches the child, so CLI environment alone is not inherited.
        await cmd("systemd-run", ["--user", "--unit=" + unit, "--collect", "--property=Type=exec",
          "--setenv=AGENT_HQ_DIR=" + env.AGENT_HQ_DIR, "--setenv=AGENT_COMPANY_DIR=" + env.AGENT_COMPANY_DIR,
          "--", command.bin, ...command.args], { env, timeout: 5000 });
      }
    } else if (manager === "process") {
      if (!isSafeUnit(service.systemdUnit)) return fail(403, "服务单元配置无效");
      const resp = await sendSupervisorCommand(ctx, action, service.systemdUnit);
      if (!resp?.ok) return fail(resp?.status || 502, displayText(resp?.error) || "容器服务控制失败");
    } else await cmd("systemctl", ["--user", action, service.systemdUnit], { timeout: 10_000 });
    return { ok: true, status: 200 };
  } catch (err) {
    if (qr) rt.qrStarting.delete(id);
    if (err?.code === "ENOENT" || err?.code === "ECONNREFUSED") {
      return fail(503, "当前容器未启用进程托管控制通道");
    }
    return fail(502, "服务操作失败，请检查本机运行状态");
  } finally { rt.actions.delete(id); invalidateLists(ctx); }
}

export function getServiceQrState(id, ctx, nonce, provider) {
  const registry = loadServiceRegistry(ctx, true);
  const service = registry.get(id) ?? registry.legacy.get(id);
  if (!service) return fail(404, "服务不存在");
  const level = control(service);
  if (level === "plugin") {
    const option = service.option(provider);
    if (!option || option.readonly || !option.embedded) return fail(403, "未启用内嵌登录");
    return getPiLoginState(ctx, option.provider, nonce);
  }
  if (level === "green_pi_login") return getPiLoginState(ctx, service.probe.provider, nonce);
  if (level !== "green_qr_login") return fail(403, "该服务不支持扫码登录");
  const { statusPath, qrImage } = service.qrLogin;
  const file = readJson(statusPath ?? service.probe?.path, ctx);
  const starting = runtime(ctx).qrStarting;
  const previous = starting.get(id);
  const waiting = previous && (!file.ok || previous.stamp === stamp(file));
  if (previous && !waiting) {
    starting.delete(id);
    invalidateLists(ctx);
  }
  const now = (ctx.now || Date.now)();
  const data = waiting ? {} : file.data ?? {};
  let status = waiting ? now - previous.at < QR_TIMEOUT ? "starting" : "failed"
    : phaseName(data.status) ?? (file.status === 404 ? "idle" : "failed");
  const expiresAt = iso(data.expires_at);
  const results = loginResults(data, service);
  let stage = phaseName(data.stage);
  if (["logged_in", "partial_success"].includes(status) && Object.hasOwn(data, "login_results")) {
    status = loginStatus(status, results);
    if (stage === "verified" && status !== "logged_in") stage = status;
  }
  const sessionExpiresAt = iso(data.session_expires_at);
  if ((["waiting_for_scan", "approving_authorize"].includes(status) && Date.parse(expiresAt) <= now) ||
      (status === "logged_in" && Date.parse(sessionExpiresAt) <= now)) {
    stage = status = "expired";
  }
  const approving = status === "approving_authorize";
  const image = (status === "waiting_for_scan" || approving) && Date.parse(expiresAt) > now &&
    qrImage === localFileLinkPath(qrImage, true) && safeFile(qrImage, ".png", ctx);
  const qrAvailable = image?.ok === true;
  return { ok: true, status: 200, data: { id, status, stage, results,
    ...qrPresentation(service.qrLogin), pending: ["idle", "starting", "browser_launch", "find_qr", "waiting_for_scan",
      "approving_authorize", "verifying_authorize", ...array(service.probe?.pendingValues)].includes(status),
    expiresAt, sessionExpiresAt, updatedAt: iso(data.updated_at), verified: status === "logged_in",
    errorClass: ["TimeoutError", "TypeError", "Error"].includes(data.error_class) ? data.error_class : null,
    qrAvailable, qrUrl: qrAvailable ? "/api/files/raw?path=" + encodeURIComponent(qrImage) + "&t=" + Math.trunc(image.stat.mtimeMs) : null,
    ...(approving ? { actionNonce: UUID.test(text(data.action_nonce)) ? data.action_nonce : null, canSwitchAccount: data.can_switch_account === true } : {}) } };
}
