import fs from "node:fs/promises";
import { constants } from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const WHAM_USER_AGENT = "codex-cli/0.177.3";
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const SESSION_LOG_STALE_MS = 60 * 60 * 1000;
const CACHE_TTL_MS = 120_000;
const CREDITS_RE = /^\d{1,20}(?:\.\d{1,20})?$/;
const PLAN_TYPE_RE = /^[a-z0-9_-]{1,24}$/i;

function normalizeCredits(balance) {
  return (typeof balance === "string" || typeof balance === "number") && CREDITS_RE.test(String(balance))
    ? String(balance)
    : null;
}

function normalizePlanType(value) {
  return typeof value === "string" && PLAN_TYPE_RE.test(value.trim()) ? value.trim() : null;
}

function normalizeResetTime(epochSec) {
  return Number.isFinite(epochSec) && epochSec > 0 && epochSec < 8.64e12
    ? new Date(epochSec * 1000).toISOString()
    : null;
}

function normalizeBoolean(value) {
  return typeof value === "boolean" ? value : null;
}

function normalizeNonNegNumber(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function sortWindows(windows) {
  return [...windows].sort((a, b) => a.windowMinutes - b.windowMinutes);
}

function emptyQuotaResult({ source = "unavailable", error = null, sampledAt = null, stale = true } = {}) {
  return {
    windows: [],
    credits: null,
    planType: null,
    allowed: null,
    limitReached: null,
    resetCreditsAvailable: null,
    source,
    sampledAt,
    stale,
    error,
  };
}

function parseWhamUsage(body, sampledAtIso) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const rateLimit = body.rate_limit && typeof body.rate_limit === "object" ? body.rate_limit : null;
  const rawWindows = rateLimit ? [rateLimit.primary_window, rateLimit.secondary_window] : [];
  const windows = sortWindows(
    rawWindows
      .filter(
        w =>
          w &&
          Number.isFinite(w.used_percent) &&
          w.used_percent >= 0 &&
          w.used_percent <= 100 &&
          Number.isFinite(w.limit_window_seconds) &&
          w.limit_window_seconds > 0
      )
      .map(w => ({
        remainingPct: Number((100 - w.used_percent).toFixed(2)),
        windowMinutes: Math.round(w.limit_window_seconds / 60),
        resetTime: normalizeResetTime(w.reset_at),
      }))
  );
  const credits = normalizeCredits(body.credits?.balance);
  const planType = normalizePlanType(body.plan_type);
  const allowed = normalizeBoolean(rateLimit?.allowed);
  const limitReached = normalizeBoolean(rateLimit?.limit_reached);
  const resetCreditsAvailable = normalizeNonNegNumber(body.rate_limit_reset_credits?.available_count);
  if (!windows.length && credits === null) return null;
  return {
    windows,
    credits,
    planType,
    allowed,
    limitReached,
    resetCreditsAvailable,
    source: "oauth_live",
    sampledAt: sampledAtIso,
    stale: false,
    error: null,
  };
}

function projectReceipt(line) {
  if (!line.includes('"rate_limits"')) return null;
  try {
    const { type, payload, timestamp } = JSON.parse(line);
    if (
      type !== "event_msg" ||
      payload?.type !== "token_count" ||
      !payload.rate_limits ||
      !Number.isFinite(Date.parse(timestamp))
    ) {
      return null;
    }
    const limits = payload.rate_limits;
    const windows = sortWindows(
      [limits.primary, limits.secondary]
        .filter(
          w =>
            Number.isFinite(w?.used_percent) &&
            w.used_percent >= 0 &&
            w.used_percent <= 100 &&
            Number.isFinite(w.window_minutes) &&
            w.window_minutes > 0
        )
        .map(w => ({
          remainingPct: Number((100 - w.used_percent).toFixed(2)),
          windowMinutes: w.window_minutes,
          resetTime: normalizeResetTime(w.resets_at),
        }))
    );
    const credits = normalizeCredits(limits.credits?.balance);
    return windows.length || credits !== null
      ? { windows, credits, sampledAt: new Date(timestamp).toISOString() }
      : null;
  } catch {
    return null;
  }
}

async function lastReceipt(file) {
  const fd = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    let { size } = await fd.stat();
    const buf = Buffer.allocUnsafe(64 * 1024);
    let tail = Buffer.alloc(0);
    while (size > 0) {
      const length = Math.min(size, buf.length);
      const { bytesRead } = await fd.read(buf, 0, length, size - length);
      size -= length;
      const chunk = Buffer.concat([buf.subarray(0, bytesRead), tail]);
      let end = chunk.length;
      for (let i = chunk.lastIndexOf(10); i !== -1; i = i === 0 ? -1 : chunk.lastIndexOf(10, i - 1)) {
        const receipt = projectReceipt(chunk.toString("utf8", i + 1, end));
        if (receipt) return receipt;
        end = i;
      }
      tail = chunk.subarray(0, end);
    }
    return projectReceipt(tail.toString("utf8"));
  } finally {
    await fd.close();
  }
}

export async function readCodexQuota(sessionsDir) {
  const entries = await fs.readdir(sessionsDir, { withFileTypes: true, recursive: true }).catch(() => []);
  const files = await Promise.all(
    entries
      .filter(e => e.isFile() && e.name.endsWith(".jsonl"))
      .map(async e => {
        const file = path.join(e.parentPath, e.name);
        const st = await fs.stat(file).catch(() => null);
        return st && { file, modified: st.mtimeMs };
      })
  );
  let best = null;
  for (const { file, modified } of files.filter(Boolean).sort((a, b) => b.modified - a.modified)) {
    if (best && modified < Date.parse(best.sampledAt)) break;
    const receipt = await lastReceipt(file).catch(() => null);
    if (receipt && (!best || receipt.sampledAt > best.sampledAt)) best = receipt;
  }
  return best;
}

function matchesNoProxy(targetUrl, noProxyValue) {
  if (!noProxyValue) return false;
  const host = String(targetUrl.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  const effectivePort = String(targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80));
  return String(noProxyValue)
    .split(",")
    .map(part => part.trim().toLowerCase())
    .filter(Boolean)
    .some(entry => {
      if (entry === "*") return true;
      let pattern = entry;
      let portConstraint = null;
      const ipv6Port = /^(\[[^\]]+\]):(\d+)$/.exec(entry);
      if (ipv6Port) {
        pattern = ipv6Port[1];
        portConstraint = ipv6Port[2];
      } else {
        const hostPort = /^([^:]+):(\d+)$/.exec(entry);
        if (hostPort) {
          pattern = hostPort[1];
          portConstraint = hostPort[2];
        }
      }
      if (portConstraint && portConstraint !== effectivePort) return false;
      pattern = pattern.replace(/^\[|\]$/g, "");
      if (!pattern) return false;
      if (pattern.startsWith(".")) return host === pattern.slice(1) || host.endsWith(pattern);
      return host === pattern || host.endsWith(`.${pattern}`);
    });
}

function resolveProxyUrl(targetUrl, env = {}) {
  if (matchesNoProxy(targetUrl, env.NO_PROXY || env.no_proxy)) return null;
  const isHttps = targetUrl.protocol === "https:";
  const raw = isHttps
    ? env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy
    : env.HTTP_PROXY || env.http_proxy || env.HTTPS_PROXY || env.https_proxy;
  if (!raw || !String(raw).trim()) return null;
  try {
    const parsed = new URL(String(raw).trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

function readStreamJson(res, reject, resolve) {
  const chunks = [];
  let total = 0;
  res.on("data", chunk => {
    total += chunk.length;
    if (total > MAX_RESPONSE_BYTES) {
      res.destroy();
      reject(Object.assign(new Error("response_too_large"), { code: "RESPONSE_TOO_LARGE" }));
      return;
    }
    chunks.push(chunk);
  });
  res.on("end", () => {
    const text = Buffer.concat(chunks).toString("utf8");
    let body = null;
    if (text.trim()) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    resolve({ status: res.statusCode || 0, body });
  });
  res.on("error", reject);
}

export function fetchJsonWithProxy(urlStr, { headers = {}, timeoutMs = REQUEST_TIMEOUT_MS, env = {} } = {}) {
  const target = new URL(urlStr);
  const isHttps = target.protocol === "https:";
  const targetPort = Number(target.port || (isHttps ? 443 : 80));
  const proxy = resolveProxyUrl(target, env);

  return new Promise((resolve, reject) => {
    let settled = false;
    let proxyReq = null;
    let activeReq = null;
    let tunnelSocket = null;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const cleanup = () => {
      activeReq?.destroy();
      proxyReq?.destroy();
      tunnelSocket?.destroy();
    };

    const timer = setTimeout(() => {
      const err = Object.assign(new Error("request_timeout"), { code: "ETIMEDOUT" });
      cleanup();
      finish(reject, err);
    }, timeoutMs);

    const failWith = err => {
      cleanup();
      finish(reject, err);
    };

    const requestPath = `${target.pathname}${target.search}`;
    const sendDirect = socket => {
      const transport = isHttps ? https : http;
      const reqOptions = {
        hostname: target.hostname,
        port: targetPort,
        path: requestPath,
        method: "GET",
        headers: { ...headers, Host: target.host },
        agent: false,
        ...(socket ? { socket, servername: target.hostname } : {}),
      };
      activeReq = transport.request(reqOptions, res => {
        readStreamJson(res, failWith, data => finish(resolve, data));
      });
      activeReq.on("error", failWith);
      activeReq.end();
    };

    try {
      if (!proxy) {
        sendDirect();
        return;
      }

      const proxyHeaders = { Host: `${target.hostname}:${targetPort}` };
      if (proxy.username || proxy.password) {
        const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
        proxyHeaders["Proxy-Authorization"] = `Basic ${Buffer.from(creds).toString("base64")}`;
      }

      const proxyTransport = proxy.protocol === "https:" ? https : http;
      const proxyPort = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80));
      if (!isHttps) {
        activeReq = proxyTransport.request(
          {
            hostname: proxy.hostname,
            port: proxyPort,
            path: target.href,
            method: "GET",
            headers: { ...proxyHeaders, ...headers, Host: target.host },
            agent: false,
          },
          res => readStreamJson(res, failWith, data => finish(resolve, data))
        );
        activeReq.on("error", failWith);
        activeReq.end();
        return;
      }

      proxyReq = proxyTransport.request({
        hostname: proxy.hostname,
        port: proxyPort,
        method: "CONNECT",
        path: `${target.hostname}:${targetPort}`,
        headers: proxyHeaders,
        agent: false,
      });
      proxyReq.on("connect", (res, socket, head) => {
        tunnelSocket = socket;
        if (res.statusCode !== 200) {
          failWith(Object.assign(new Error("proxy_connect_failed"), { code: "PROXY_CONNECT_FAILED" }));
          return;
        }
        try {
          if (head?.length) socket.unshift(head);
          socket.on("error", failWith);
          sendDirect(socket);
        } catch (err) {
          failWith(err);
        }
      });
      proxyReq.on("error", failWith);
      proxyReq.end();
    } catch (err) {
      failWith(err);
    }
  });
}

async function readJsonFile(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

async function readAuthCandidates(env = {}) {
  const codexHome = env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const piDir = env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const candidates = [];

  const codexAuth = await readJsonFile(path.join(codexHome, "auth.json"));
  const codexAccess = typeof codexAuth?.tokens?.access_token === "string" ? codexAuth.tokens.access_token.trim() : "";
  if (codexAccess) {
    const codexAccount = typeof codexAuth?.tokens?.account_id === "string" ? codexAuth.tokens.account_id.trim() : "";
    candidates.push({ accessToken: codexAccess, accountId: codexAccount || null });
  }

  const piAuth = await readJsonFile(path.join(piDir, "auth.json"));
  const piAccess = typeof piAuth?.["openai-codex"]?.access === "string" ? piAuth["openai-codex"].access.trim() : "";
  if (piAccess && piAccess !== codexAccess) {
    const piAccount = typeof piAuth?.["openai-codex"]?.accountId === "string" ? piAuth["openai-codex"].accountId.trim() : "";
    candidates.push({ accessToken: piAccess, accountId: piAccount || null });
  }
  return candidates;
}

function formatFetchError(err) {
  if (err?.code === "ETIMEDOUT" || err?.name === "TimeoutError" || /timeout/i.test(String(err?.message || ""))) {
    return "实时接口超时";
  }
  if (err?.code === "RESPONSE_TOO_LARGE") {
    return "实时接口响应异常";
  }
  return "实时接口连接失败";
}

function formatStatusError(status) {
  if (status === 401) return "实时接口鉴权失效(401)";
  if (status === 403) return "实时接口无访问权限(403)";
  if (status === 429) return "实时接口限流(429)";
  return `实时接口返回异常(${status || "未知"})`;
}

export async function fetchCodexQuotaLive(env = {}, { fetchJson = fetchJsonWithProxy, now = Date.now } = {}) {
  const candidates = await readAuthCandidates(env);
  if (!candidates.length) {
    return { ok: false, error: "未找到 Codex 登录凭据" };
  }

  let lastError = "实时接口连接失败";
  for (let i = 0; i < candidates.length; i++) {
    const { accessToken, accountId } = candidates[i];
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "User-Agent": WHAM_USER_AGENT,
      ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
    };
    try {
      const res = await fetchJson(WHAM_USAGE_URL, { headers, timeoutMs: REQUEST_TIMEOUT_MS, env });
      const status = Number(res?.status || 0);
      if (status === 401) {
        lastError = formatStatusError(401);
        continue;
      }
      if (status < 200 || status >= 300) {
        return { ok: false, error: formatStatusError(status) };
      }
      const parsed = parseWhamUsage(res?.body, new Date(now()).toISOString());
      if (!parsed) {
        return { ok: false, error: "实时接口响应格式异常" };
      }
      return { ok: true, value: parsed };
    } catch (err) {
      return { ok: false, error: formatFetchError(err) };
    }
  }
  return { ok: false, error: lastError };
}

export function createCodexQuotaCache(env = {}, { fetchJson = fetchJsonWithProxy, now = Date.now } = {}) {
  const sessionsDir = path.join(env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
  let pending = null;
  let checkedAt = -Infinity;
  let result = null;

  const refreshQuota = async () => {
    const live = await fetchCodexQuotaLive(env, { fetchJson, now });
    if (live.ok) return live.value;
    const fallback = await readCodexQuota(sessionsDir);
    if (fallback) {
      const ageMs = now() - Date.parse(fallback.sampledAt);
      return {
        ...emptyQuotaResult({
          source: "session_log",
          sampledAt: fallback.sampledAt,
          stale: !Number.isFinite(ageMs) || ageMs < -5 * 60_000 || ageMs > SESSION_LOG_STALE_MS,
          error: live.error,
        }),
        windows: fallback.windows,
        credits: fallback.credits,
      };
    }
    return emptyQuotaResult({ error: live.error });
  };

  return async (force = false) => {
    if (!pending && (force || now() - checkedAt > CACHE_TTL_MS)) {
      pending = refreshQuota()
        .then(value => {
          result = value;
        })
        .finally(() => {
          pending = null;
          checkedAt = now();
        });
    }
    await pending;
    return result;
  };
}
