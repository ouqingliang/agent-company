import { getRuntimeCatalog } from "../execution/runtime-catalog.mjs";
import { listPiProviders, PiConfigError, savePiDefault, savePiProvider } from "../execution/pi-providers.mjs";
import { checkPiProviderAuth, readPiStartupModel } from "../execution/adapters/pi-adapter.mjs";
import { createCodexQuotaCache } from "../services/codex-quota.mjs";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { inspectKnownMounts } from "../config/company-config.mjs";
import { isPlatformAdminRole } from "../domain/types.mjs";
import { resolveAllowedWorkspaceFile, resolveReadableImageFile as readWorkspaceImage } from "../core/file-guard.mjs";
import { localFileLinkPath } from "../shared/markdown-links.mjs";
import { resolveAntigravityBinary } from "../execution/adapters/antigravity-adapter.mjs";
import { getRuntimeDiagnostics } from "../execution/adapters/index.mjs";
import { getAllReposStatusAsync, invalidateRepoStatusCache, syncRepo } from "../system/git-sync.mjs";
import { changeRegistration, loadServiceRegistry, withServiceActivity, checkServiceAccess, getServiceQrState, guardServicePrivateReadRequest, guardServiceQrRawRequest, listServices, runServiceAction } from "../services/service-registry.mjs";
import { getCallerRoleId, hasOwnerBearer, isRequestAuthenticated, parseLimitOffset, readJsonBody, sendJson, slimTriggerLog } from "./http-helpers.mjs";

const MAX_READABLE_MD_BYTES = 512 * 1024;
const BINARY_SAMPLE_BYTES = 8 * 1024;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const APK_FILENAME = "agent-company-android.apk";

function allowsCookieServiceAction(headers) {
  const { host, origin, "sec-fetch-site": site, "content-type": type } = headers;
  return type?.split(";", 1)[0].trim().toLowerCase() === "application/json" &&
    (origin === undefined || origin === `http://${host}` || origin === `https://${host}`) &&
    (site === undefined || site === "same-origin" || site === "none");
}

function trimTrailingIncompleteUtf8(buf) {
  const len = buf.length;
  if (len === 0) return buf;
  let cont = 0;
  while (cont < 3 && cont < len && (buf[len - 1 - cont] & 0xc0) === 0x80) cont++;
  const leadIdx = len - 1 - cont;
  if (leadIdx < 0) return buf;
  const lead = buf[leadIdx];
  let expected = 0;
  if (lead >= 0xc2 && lead <= 0xdf) expected = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) expected = 4;
  else return buf;
  if (len - leadIdx >= expected) return buf;
  if (cont >= 1) {
    const c1 = buf[leadIdx + 1];
    if (
      (lead === 0xe0 && c1 < 0xa0) ||
      (lead === 0xed && c1 > 0x9f) ||
      (lead === 0xf0 && c1 < 0x90) ||
      (lead === 0xf4 && c1 > 0x8f)
    ) {
      return buf;
    }
  }
  return buf.subarray(0, leadIdx);
}
let cachedApkHash;

const agyQuotaCaches = new WeakMap();
const codexQuotaCaches = new WeakMap();
const runAgy = promisify(execFile);

function codexReceipt(configStore, force) {
  if (!codexQuotaCaches.has(configStore)) {
    codexQuotaCaches.set(configStore, createCodexQuotaCache(configStore.loadLocalEnv()));
  }
  return codexQuotaCaches.get(configStore)(force);
}

export function createAgyQuotaCache({ run = runAgy, now = Date.now, bin = () => resolveAntigravityBinary(process.env) } = {}) {
  let snapshot = { quota: null, updatedAt: null, lastError: null }, checkedAt = -Infinity, pending;
  return async (force = false) => {
    if (!pending && (force || now() - checkedAt > 120_000)) {
      pending = Promise.resolve().then(() => run(bin(), ["usage", "--json"], { timeout: 15_000, windowsHide: true, encoding: "utf8" }))
        .then(({ stdout }) => {
          const data = JSON.parse(stdout);
          const groups = data.command?.data?.groups;
          const group = groups?.find(g => g.name === "Gemini Models") ??
            groups?.find(g => g.buckets?.some(b => b.window === "5h" || b.window === "weekly"));
          if ((data.status && data.status !== "SUCCESS") || !Array.isArray(group?.buckets)) throw new Error("Missing quota");
          const quota = Object.fromEntries(["5h", "weekly"].map(window => {
            const b = group.buckets.find(item => item.window === window);
            const remainingFraction = Number.isFinite(b?.remaining_fraction) ? b.remaining_fraction : null;
            return [window, { remainingFraction, remainingPct: remainingFraction === null ? null : Math.round(remainingFraction * 100), resetTime: b?.reset_time ?? null }];
          }));
          if (Object.values(quota).every(bucket => bucket.remainingFraction === null)) throw new Error("Missing quota");
          snapshot = { quota, updatedAt: new Date(now()).toISOString(), lastError: null };
        }).catch(err => {
          snapshot = { ...snapshot, lastError: err?.killed ? "agy 额度刷新超时" : "agy 额度刷新失败" };
        }).finally(() => { checkedAt = now(); pending = null; });
    }
    if (force) await pending;
    return { ...snapshot, refreshing: Boolean(pending) };
  };
}

async function hashApk(file) {
  const hash = createHash("sha256");
  for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
  return hash.digest("hex");
}

async function resolveMobileApkInfo(paths, file, stat) {
  let metadata = {};
  let sha256 = null;
  if (stat) {
    const key = `${stat.ino}:${stat.size}:${Math.trunc(stat.mtimeMs)}:${stat.dev}:${stat.ctimeMs}`;
    if (cachedApkHash?.key !== key) cachedApkHash = { key, digest: hashApk(file) };
    const entry = cachedApkHash;
    try {
      sha256 = await entry.digest;
    } catch (err) {
      if (cachedApkHash === entry) cachedApkHash = null;
      throw err;
    }
    const manifest = path.join(paths.companyDir, "runtime", "releases", "agent-company-android.json");
    try {
      const candidate = JSON.parse(await fs.promises.readFile(manifest, "utf8"));
      if (candidate?.sha256 === sha256) metadata = candidate;
    } catch {}
  }
  return {
    available: Boolean(stat), filename: APK_FILENAME, downloadUrl: "/api/mobile/apk",
    size: stat?.size ?? 0, builtAt: metadata.builtAt || stat?.mtime.toISOString() || null,
    versionName: metadata.versionName ?? null, versionCode: metadata.versionCode ?? null,
    sha256, commit: metadata.commit ?? null,
  };
}

export function resolveReadableMarkdownFile(rawPath, { paths, companyConfig } = {}) {
  const checked = resolveAllowedWorkspaceFile(localFileLinkPath(rawPath, true), {
    paths,
    companyConfig,
    blockCredentials: true,
  });
  if (!checked.ok) return checked;
  const { realTarget, stat, ext = "" } = checked;

  const bytesToRead = Math.min(stat.size, MAX_READABLE_MD_BYTES);
  const buf = Buffer.alloc(bytesToRead);
  const fd = fs.openSync(realTarget, "r");
  let actualRead = 0;
  try {
    actualRead = bytesToRead > 0 ? fs.readSync(fd, buf, 0, bytesToRead, 0) : 0;
  } finally {
    fs.closeSync(fd);
  }
  const rawSlice = buf.subarray(0, actualRead);
  const sample = rawSlice.subarray(0, Math.min(actualRead, BINARY_SAMPLE_BYTES));
  const truncated = stat.size > MAX_READABLE_MD_BYTES;
  const binaryResp = () => ({
    ok: true,
    status: 200,
    data: {
      ok: true,
      binary: true,
      format: "binary",
      ext,
      path: realTarget,
      name: path.basename(realTarget),
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      truncated: false,
      content: "",
    },
  });
  if (sample.includes(0)) return binaryResp();

  let content;
  try {
    const decodable = truncated ? trimTrailingIncompleteUtf8(rawSlice) : rawSlice;
    content = STRICT_UTF8_DECODER.decode(decodable).replace(/^\uFEFF/, "");
  } catch {
    return binaryResp();
  }
  const format = /^\.(?:md|markdown)$/i.test(ext)
    ? "markdown"
    : /^\.(?:html|htm)$/i.test(ext)
      ? "html"
      : "text";

  return {
    ok: true,
    status: 200,
    data: {
      ok: true,
      binary: false,
      format,
      ext,
      path: realTarget,
      name: path.basename(realTarget),
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      truncated,
      content,
    },
  };
}

export function resolveReadableImageFile(rawPath, options) {
  return readWorkspaceImage(localFileLinkPath(rawPath, true), options);
}

export async function handleOpsRoutes({
  req,
  res,
  url,
  pathname,
  paths,
  db,
  registry,
  configStore,
  memoryStore,
  orchestrator,
  scheduler,
  roleMetrics,
  bootCommit,
  upgradeGateFn,
  isUnderWatchdog,
  scheduleUpgradeExit,
}) {
  if (pathname === "/api/pi/providers" && ["GET", "POST"].includes(req.method)) {
    res.setHeader("Cache-Control", "no-store");
    const env = configStore.loadLocalEnv();
    const token = String(process.env.AGENT_COMPANY_AUTH_TOKEN || env.AGENT_COMPANY_AUTH_TOKEN || "").trim();
    if (req._authRole) sendJson(res, 403, { error: "仅控制台所有者可管理 Pi" });
    else if (!token || !isRequestAuthenticated(req, token)) sendJson(res, 401, { error: "请启用所有者认证并登录控制台" });
    else if (req.method === "POST" && !hasOwnerBearer(req, token) && !allowsCookieServiceAction(req.headers)) {
      sendJson(res, 403, { error: "请在当前控制台提交" });
    } else {
      try {
        const body = req.method === "POST" ? await readJsonBody(req) : null;
        const companyConfig = configStore.loadConfig();
        const ctx = { paths, db, companyConfig };
        const pi = loadServiceRegistry(ctx, true).get("pi");
        if (!pi) {
          sendJson(res, 404, { error: "请先恢复 Pi 插件" });
          return true;
        }
        let status;
        if (req.method === "POST") {
          if (pi.option("google-ai-ultra").readonly && pi.option("openai-codex").readonly) {
            sendJson(res, 403, { error: "Pi 插件只读" });
            return true;
          }
          const probe = { PI_OFFLINE: "1" };
          for (const k of ["PATH", "Path", "SystemRoot", "HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "AGENT_COMPANY_CODE_DIR"]) {
            if (env[k]) probe[k] = env[k];
          }
          if (body?.action === "default") {
            const account = pi.option(body.provider);
            if (account?.readonly || (!account && !listPiProviders(env).providers.some(p => p.provider === body.provider && !p.readonly))) {
              throw new PiConfigError("请选择可管理的 Pi 账号或服务商");
            }
            await withServiceActivity(ctx, () => savePiDefault(env, body, getRuntimeCatalog(companyConfig, env).runtimes.pi.models, dir =>
              readPiStartupModel(companyConfig.runtimeDefaults?.piBin, { ...probe, PI_CODING_AGENT_DIR: dir })));
          } else savePiProvider(env, body);
          if (["save", "check"].includes(body.action)) {
            const result = await withServiceActivity(ctx, () => checkPiProviderAuth(companyConfig.runtimeDefaults?.piBin, body.provider, probe));
            status = result.missing ? "missing" : result.status;
          }
        }
        sendJson(res, 200, { ...listPiProviders(env), status });
      } catch (error) {
        const invalid = error instanceof PiConfigError;
        sendJson(res, invalid || error.status === 400 ? 400 : 409, {
          error: invalid ? error.message : "无法处理 Pi 配置。请检查文件格式、权限或稍后重试。",
        });
      }
    }
    return true;
  }
  const serviceRoute = /^\/api\/services\/([a-z0-9_-]+)\/(action|qr|registration)$/.exec(pathname);
  const serviceList = req.method === "GET" && pathname === "/api/services";
  if (serviceList || (serviceRoute && req.method === (serviceRoute[2] === "qr" ? "GET" : "POST"))) {
    res.setHeader("Cache-Control", "no-store");
    const ctx = { paths, db, registry, companyConfig: configStore.loadConfig(), env: configStore.loadLocalEnv() };
    const masterToken = String(process.env.AGENT_COMPANY_AUTH_TOKEN || ctx.env.AGENT_COMPANY_AUTH_TOKEN || "").trim();
    if (serviceList) {
      ctx.plugins = url.searchParams.get("plugins") === "1";
      if (ctx.plugins && req._authRole) {
        sendJson(res, 403, { error: "仅控制台可查看插件" });
        return true;
      }
      ctx.codexQuota = force => codexReceipt(configStore, force);
      ctx.authToken = masterToken;
      ctx.allowScriptProbe = !req._authRole && Boolean(masterToken && isRequestAuthenticated(req, masterToken));
      const services = await listServices(ctx, url.searchParams.get("refresh") === "1");
      sendJson(res, 200, { services, ...(ctx.plugins && { mode: ctx.mode, owner: ctx.allowScriptProbe, management: ctx.management }) });
    } else {
      const [, id, endpoint] = serviceRoute;
      let result;
      if (req._authRole) {
        result = { status: 403, error: "仅控制台会话可操作服务或查看登录二维码" };
      } else if (!masterToken || !isRequestAuthenticated(req, masterToken)) {
        result = { status: 401, error: "未配置或未通过控制台访问令牌认证，已拒绝服务控制与扫码访问" };
      } else if (endpoint !== "qr" && !hasOwnerBearer(req, masterToken) && !allowsCookieServiceAction(req.headers)) {
        result = { status: 403, error: "请在当前控制台提交服务操作" };
      } else if (endpoint === "registration") {
        result = changeRegistration(id, ctx, await readJsonBody(req));
      } else {
        const access = checkServiceAccess(id, endpoint, ctx);
        if (!access.ok) result = access;
        else if (endpoint === "qr") result = getServiceQrState(id, ctx, req.headers["x-pi-login-nonce"], url.searchParams.get("provider"));
        else {
          const body = await readJsonBody(req);
          const controller = new AbortController();
          res.once("close", () => { if (!res.writableEnded) controller.abort(); });
          ctx.signal = controller.signal;
          result = await runServiceAction(id, body?.action, ctx, body);
        }
      }
      sendJson(res, result.status, result.ok ? result.data ?? { ok: true } : { error: result.error });
    }
    return true;
  }
  if (req.method === "GET" && pathname === "/api/org/metrics") {
    res.setHeader("Cache-Control", "no-store");
    if (req._authRole) sendJson(res, 403, { error: "仅控制台会话可查看组织指标" });
    else {
      try {
        sendJson(res, 200, await roleMetrics.getMetrics(url.searchParams.get("refresh") === "1"));
      } catch {
        sendJson(res, 503, { error: "暂时无法刷新组织指标，请稍后重试" });
      }
    }
    return true;
  }
  if (req.method === "GET" && pathname === "/api/usage") {
    res.setHeader("Cache-Control", "no-store");
    if (req._authRole) {
      sendJson(res, 403, { error: "仅控制台会话可查看使用量" });
    } else {
      const payload = db.queryUsage({
        from: url.searchParams.get("from"),
        to: url.searchParams.get("to"),
        model: url.searchParams.get("model"),
        role: url.searchParams.get("role"),
        granularity: url.searchParams.get("granularity"),
        roles: registry.list(),
      });
      sendJson(res, 200, payload);
    }
    return true;
  }
  if (req.method === "GET" && pathname === "/api/agy/metrics") {
    if (!agyQuotaCaches.has(configStore)) agyQuotaCaches.set(configStore, createAgyQuotaCache({
      bin: () => resolveAntigravityBinary(process.env, configStore.loadConfig().runtimeDefaults?.antigravityBin),
    }));
    const force = url.searchParams.get("refresh") === "1";
    const [quotaStatus, codexQuota] = await Promise.all([
      agyQuotaCaches.get(configStore)(force), codexReceipt(configStore, force),
    ]);
    sendJson(res, 200, { ...quotaStatus, cache: db.getAgyCacheStats(), codexQuota, piUltraUsage: db.getPiUltraUsage() });
    return true;
  }
  if (req.method === "GET" && (pathname === "/api/mobile/apk" || pathname === "/api/mobile/apk/meta")) {
    const file = await fs.promises.open(path.join(paths.companyDir, "runtime", "releases", APK_FILENAME), "r").catch(err => {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
      throw err;
    });
    try {
      const stat = await file?.stat();
      if (pathname.endsWith("/meta")) {
        sendJson(res, 200, await resolveMobileApkInfo(paths, file, stat?.isFile() ? stat : null));
      } else if (!stat?.isFile()) {
        sendJson(res, 404, { error: "Android APK 尚未同步到服务器，请先运行 GitHub Actions 发布构建" });
      } else {
        res.writeHead(200, {
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Disposition": `attachment; filename="${APK_FILENAME}"`,
          "Content-Length": stat.size,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        });
        // Stat and stream the same open file, including during a release replacement.
        await pipeline(file.createReadStream(), res).catch(() => res.destroy());
      }
    } finally { await file?.close(); }
    return true;
  }

  if (req.method === "GET" && pathname === "/api/files/read") {
    const rawPath = url.searchParams.get("path");
    const companyConfig = configStore.loadConfig();
    const svcGuard = guardServicePrivateReadRequest(rawPath, { paths, companyConfig });
    if (!svcGuard.ok) {
      sendJson(res, svcGuard.status, { error: svcGuard.error });
      return true;
    }
    const result = resolveReadableMarkdownFile(rawPath, {
      paths,
      companyConfig,
    });
    sendJson(res, result.status, result.ok ? result.data : { error: result.error });
    return true;
  }
  if (req.method === "GET" && pathname === "/api/files/raw") {
    const rawPath = url.searchParams.get("path");
    const companyConfig = configStore.loadConfig();
    const masterToken = String(process.env.AGENT_COMPANY_AUTH_TOKEN || configStore.loadLocalEnv().AGENT_COMPANY_AUTH_TOKEN || "").trim();
    const qrGuard = guardServiceQrRawRequest(rawPath, { paths, db, companyConfig }, {
      isWorker: Boolean(req._authRole),
      isOwnerAuth: Boolean(masterToken && isRequestAuthenticated(req, masterToken)),
    });
    if (!qrGuard.ok) {
      sendJson(res, qrGuard.status, { error: qrGuard.error });
      return true;
    }
    const result = resolveReadableImageFile(rawPath, {
      paths,
      companyConfig,
    });
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    res.writeHead(200, {
      "Content-Type": result.contentType,
      "Content-Length": String(result.buffer.length),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": qrGuard.isQrAsset ? "no-store" : "private, max-age=60",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
    res.end(result.buffer);
    return true;
  }

  if (req.method === "GET" && pathname === "/api/trigger-logs") {
    const store = db || orchestrator.db;
    const { limit, offset } = parseLimitOffset(url, { defaultLimit: 25, maxLimit: 200 });
    const rows = store.listTriggerLogs({ limit: limit + 1, offset });
    const hasMore = rows.length > limit;
    const triggerLogs = (hasMore ? rows.slice(0, limit) : rows).map(slimTriggerLog);
    sendJson(res, 200, { triggerLogs, hasMore, limit, offset });
    return true;
  }
  if (req.method === "GET" && pathname === "/api/diagnostics") {
    const config = configStore.loadConfig();
    sendJson(res, 200, {
      runtimes: await getRuntimeDiagnostics(config, configStore.loadLocalEnv()),
      mounts: inspectKnownMounts(config),
      repos: await getAllReposStatusAsync(paths),
    });
    return true;
  }

  if (req.method === "GET" && pathname === "/api/repos/status") {
    sendJson(res, 200, { repos: await getAllReposStatusAsync(paths) });
    return true;
  }

  const repoSync = pathname.match(/^\/api\/repos\/(code|company)\/sync$/);
  if (repoSync && req.method === "POST") {
    const repoName = repoSync[1];
    const body = await readJsonBody(req);
    const caller = getCallerRoleId(req, url, body);
    if (caller !== "owner" && caller !== "ceo") {
      const r = registry.get(caller);
      if (!r || Number(r.tier) >= 3 || !r.effectiveAuthority?.canGitPush) {
        sendJson(res, 403, { error: `权限不足：${caller} 无 git push 权限（仅 T1/T2 可推送）` });
        return true;
      }
    }
    const dir = repoName === "code" ? paths.codeDir : paths.companyDir;
    const result = syncRepo({ dir, message: body.message, push: Boolean(body.push) });
    invalidateRepoStatusCache(paths);
    sendJson(res, 200, { repo: repoName, ...result, repos: await getAllReposStatusAsync(paths) });
    return true;
  }

  if (req.method === "POST" && pathname === "/api/company/autonomy") {
    const body = await readJsonBody(req);
    const caller = getCallerRoleId(req, url, body);
    const callerRole = registry.get(caller) || caller;
    if (!isPlatformAdminRole(callerRole, configStore.loadConfig())) {
      sendJson(res, 403, { error: "仅老板、CEO 或平台管理员可切换自主运行" });
      return true;
    }
    sendJson(res, 200, { autonomyEnabled: scheduler.setEnabled(body.enabled) });
    return true;
  }
  if (req.method === "GET" && pathname === "/api/memory/search") {
    const { searchParams } = url;
    const rawArchive = searchParams.get("includeArchive");
    const includeArchive = rawArchive === "1" || rawArchive === "true";
    const rawNoTrack = searchParams.get("noTrack");
    const noTrack = rawNoTrack === "1" || rawNoTrack === "true";
    const results = memoryStore.search(searchParams.get("q"), {
      limit: searchParams.get("limit") ?? 10,
      scope: searchParams.get("scope") ?? "all",
      includeArchive,
      noTrack,
    });
    const skipped = memoryStore.indexedSkippedOversized || [];
    sendJson(res, 200, skipped.length ? { results, skippedOversized: skipped } : { results });
    return true;
  }
  if (req.method === "POST" && pathname === "/api/memory/journal") {
    const body = await readJsonBody(req);
    sendJson(res, 200, memoryStore.appendJournal({ roleId: body.roleId || "system", text: body.text }));
    return true;
  }

  if (req.method === "GET" && pathname === "/api/system/upgrade") {
    sendJson(res, 200, {
      ok: true,
      draining: orchestrator.isDraining(),
      drainState: orchestrator.getDrainState(),
      pendingUpgrade: orchestrator.getPendingUpgrade(),
      lastPendingUpgradeError: orchestrator.lastPendingUpgradeError || null,
      underWatchdog: isUnderWatchdog(),
    });
    return true;
  }

  if (req.method === "DELETE" && pathname === "/api/system/upgrade") {
    const caller = getCallerRoleId(req, url, {});
    if (caller !== "owner" && caller !== "ceo") {
      const r = registry.get(caller);
      if (!r || Number(r.tier) > 2) {
        sendJson(res, 403, { error: "权限不足：仅老板、CEO 或 Tier 2 架构负责人可取消 self-upgrade 队列" });
        return true;
      }
    }
    sendJson(res, 200, orchestrator.cancelPendingUpgrade({ requestedBy: caller }));
    return true;
  }

  if (req.method === "POST" && pathname === "/api/system/upgrade") {
    const body = await readJsonBody(req);
    const caller = getCallerRoleId(req, url, body);
    if (caller !== "owner" && caller !== "ceo") {
      const r = registry.get(caller);
      if (!r || Number(r.tier) > 2) {
        sendJson(res, 403, { error: "权限不足：仅老板、CEO 或 Tier 2 架构负责人可执行 self-upgrade" });
        return true;
      }
    }
    if (body.cancel) {
      sendJson(res, 200, orchestrator.cancelPendingUpgrade({ requestedBy: caller }));
      return true;
    }
    const dryRun = Boolean(body.dryRun);
    const force = Boolean(body.force);
    const waitForIdle = Boolean(body.waitForIdle || body.wait);
    const underWatchdog = isUnderWatchdog();

    if (orchestrator.isDraining() && !dryRun) {
      const drainState = orchestrator.getDrainState();
      if (force && underWatchdog) {
        sendJson(res, 200, { ok: true, stage: "reloading", forced: true, alreadyDraining: true, underWatchdog: true, ...drainState });
        scheduleUpgradeExit({ force: true });
        return true;
      }
      sendJson(res, 200, { ok: true, stage: "draining", alreadyDraining: true, underWatchdog, ...drainState });
      return true;
    }

    if (!dryRun && !force) {
      const active = orchestrator.getActiveWork();
      const otherRoles = active.roles.filter(role => role !== caller);
      const shouldWaitIdle = waitForIdle && (otherRoles.length > 0 || (caller === "owner" && active.count > 0));
      if (shouldWaitIdle) {
        const queued = orchestrator.queueIdleUpgrade({
          requestedBy: caller,
          commitMessage: body.commitMessage,
          onIdle: () => {
            const gate = upgradeGateFn({
              rootDir: paths.codeDir,
              requestedBy: caller,
              commitMessage: body.commitMessage,
              dryRun: false,
              bootCommit,
            });
            if (!gate.ok) {
              throw new Error(gate.error || "升级门禁校验未通过");
            }
            if (!isUnderWatchdog()) return gate;
            const drainState = orchestrator.beginDrain({ requestedBy: caller, reason: "system_upgrade" });
            if (drainState.activeCount === 0) {
              scheduleUpgradeExit({ force: false });
            } else {
              orchestrator.waitForDrain().then(() => scheduleUpgradeExit({ force: false }));
            }
            return gate;
          },
        });
        sendJson(res, 200, { ok: true, underWatchdog, ...queued });
        return true;
      }
      if (caller !== "owner" && otherRoles.length) {
        sendJson(res, 409, {
          ok: false, stage: "blocked_by_active_work",
          error: `其他岗位仍有在途任务（${otherRoles.join("、")}），已阻断热升级排空；可使用 --wait 登记 0-Token 等空闲自动升级，待其闲置后再升级，或确认安全后使用 --force`,
          activeCount: active.count, activeRoles: active.roles, otherActiveRoles: otherRoles, activeTaskIds: active.taskIds,
        });
        return true;
      }
    }
    const gate = upgradeGateFn({
      rootDir: paths.codeDir,
      requestedBy: caller,
      commitMessage: body.commitMessage,
      dryRun,
      bootCommit,
    });
    if (!gate.ok) {
      sendJson(res, 400, gate);
      return true;
    }
    if (dryRun || !underWatchdog) {
      sendJson(res, 200, { ...gate, underWatchdog, draining: false });
      return true;
    }
    if (force) {
      const active = orchestrator.getActiveWork();
      sendJson(res, 200, {
        ...gate,
        stage: "reloading",
        underWatchdog: true,
        forced: true,
        draining: false,
        activeCount: active.count,
        activeRoles: active.roles,
        activeTaskIds: active.taskIds,
      });
      scheduleUpgradeExit({ force: true });
      return true;
    }

    const drainState = orchestrator.beginDrain({ requestedBy: caller, reason: "system_upgrade" });
    if (drainState.activeCount === 0) {
      sendJson(res, 200, {
        ...gate,
        stage: "ready_to_reload",
        underWatchdog: true,
        draining: true,
        activeCount: 0,
        activeRoles: [],
        activeTaskIds: [],
      });
      scheduleUpgradeExit({ force: false });
      return true;
    }

    sendJson(res, 200, {
      ...gate,
      stage: "draining",
      underWatchdog: true,
      draining: true,
      activeCount: drainState.activeCount,
      activeRoles: drainState.activeRoles,
      activeTaskIds: drainState.activeTaskIds,
    });
    orchestrator.waitForDrain().then(() => scheduleUpgradeExit({ force: false }));
    return true;
  }

  return false;
}
