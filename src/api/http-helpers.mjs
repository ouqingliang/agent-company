import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { summarizeText } from "../domain/task-view.mjs";

export { summarizeText, slimTask } from "../domain/task-view.mjs";

export const SESSION_COOKIE_NAME = "agent_company_session";
export const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;
const GZIP_MIN_BYTES = 256;
const GZIP_TEXT_EXTS = new Set([".html", ".css", ".js", ".mjs", ".json", ".webmanifest", ".svg"]);

export const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function computeSessionCookieValue(token) {
  return crypto.createHmac("sha256", token).update("agent-company-session-v1").digest("hex");
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function buildSessionCookie(req, value, maxAgeSeconds) {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const isSecure = proto === "https" || Boolean(req.socket?.encrypted);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isSecure) parts.push("Secure");
  return parts.join("; ");
}

export function hasOwnerBearer(req, token) {
  const match = String(req.headers.authorization || "").trim().match(/^Bearer\s+(.+)$/i);
  return Boolean(token && match && safeEqual(match[1], token));
}

export function isRequestAuthenticated(req, token) {
  if (!token || hasOwnerBearer(req, token)) return true;
  const sessionVal = parseCookies(req)[SESSION_COOKIE_NAME];
  return Boolean(sessionVal && safeEqual(sessionVal, computeSessionCookieValue(token)));
}

export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => (body += c.toString("utf8")));
    req.on("end", () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

export function sendCompressedPayload(res, status, headers, rawBuf, { compressible = true } = {}) {
  const outHeaders = { ...headers };
  if (compressible) {
    outHeaders.Vary = "Accept-Encoding";
  }
  if (compressible && res._acceptsGzip && rawBuf.length >= GZIP_MIN_BYTES) {
    const compressed = zlib.gzipSync(rawBuf, { level: 6 });
    outHeaders["Content-Encoding"] = "gzip";
    outHeaders["Content-Length"] = String(compressed.length);
    res.writeHead(status, outHeaders);
    res.end(compressed);
    return;
  }
  outHeaders["Content-Length"] = String(rawBuf.length);
  res.writeHead(status, outHeaders);
  res.end(rawBuf);
}

export function serializeApiData(data) {
  // Retain retired metadata in SQLite and historical artifacts on disk only.
  return JSON.stringify(data, (key, value) => key === "objective_id" || key === "objectiveId" ? undefined : value);
}

export function sendJson(res, status, data) {
  const buf = Buffer.from(serializeApiData(data), "utf8");
  sendCompressedPayload(
    res,
    status,
    {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
    buf,
    { compressible: true }
  );
}

export function parseLimitOffset(url, { defaultLimit = 25, maxLimit = 200 } = {}) {
  const rawLimit = Number(url.searchParams.get("limit"));
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(maxLimit, Math.floor(rawLimit)) : defaultLimit;
  const rawOffset = Number(url.searchParams.get("offset"));
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
  return { limit, offset };
}

export const CEO_MSG_MAX_LEN = 20000;

export function slimMessage(msg, maxLen = 240) {
  const raw = String(msg?.content ?? "");
  const truncated = raw.length > maxLen;
  return {
    id: msg.id,
    sender: msg.sender,
    kind: msg.kind,
    action: msg.action,
    ...(msg.action ? { recipient: msg.recipient, task_id: msg.task_id } : {}),
    ...(msg.session_id ? { session_id: msg.session_id } : {}),
    ...(msg.session_title ? { session_title: msg.session_title } : {}),
    created_at: msg.created_at,
    content: truncated ? summarizeText(raw, maxLen) : raw,
    truncated,
    fullLength: raw.length,
  };
}

export function slimEmployee(emp) {
  const st = emp.state || {};
  const hasTriggers = Array.isArray(emp.triggers) ? emp.triggers.length > 0 : Boolean(emp.hasTriggers);
  return {
    id: emp.id,
    name: emp.name,
    avatar: emp.avatar,
    tier: emp.tier,
    reportsTo: emp.reportsTo,
    enabled: emp.enabled,
    title: emp.title,
    ...(emp.temporary === true ? { temporary: true } : {}),
    ...(emp.scopeProject ? { scopeProject: emp.scopeProject } : {}),
    runtime: emp.runtime,
    model: emp.model,
    hasTriggers,
    effectiveAuthority: emp.effectiveAuthority ?? null,
    ...(Array.isArray(emp.activeSessions) ? { activeSessions: emp.activeSessions } : {}),
    state: {
      roleId: st.roleId || emp.id,
      status: st.status || (emp.enabled ? "idle" : "paused"),
      currentActivity: st.currentActivity || "",
      activeCount: Number(st.activeCount || 0),
      queuedCount: Number(st.queuedCount || 0),
      queuedHead: st.queuedHead || "",
      lastError: st.lastError || "",
      activeStartedAt: st.activeStartedAt || null,
      lastEventAt: st.lastEventAt || null,
      stuckSuspected: Boolean(st.stuckSuspected),
    },
  };
}

export function slimBarrier(barrier) {
  const { results_json, results, summary, ...rest } = barrier;
  return {
    ...rest,
    summary: summarizeText(summary || "", 160),
    hasDetail: true,
  };
}

export function slimCeoInboxItem(item) {
  const { summary, ...rest } = item;
  return {
    ...rest,
    summary: summarizeText(summary || "", 160),
    hasDetail: true,
  };
}

export function slimTriggerLog(log) {
  const { reason, ...rest } = log;
  return {
    ...rest,
    reason: summarizeText(reason || "", 160),
  };
}

export function slimDecision(dec) {
  if (dec.status === "pending") return dec;
  return {
    ...dec,
    context: summarizeText(dec.context || "", 160),
    hasDetail: true,
  };
}

export function slimScheduledJob(job) {
  const { description, ...rest } = job;
  return {
    ...rest,
    description: summarizeText(description || "", 160),
    hasDetail: true,
  };
}

export function getCallerRoleId(req, url, body = null) {
  if (req._authRole) return req._authRole;
  return (
    String(
      req.headers["x-caller-role"] ||
        body?.callerRole ||
        body?.requestedBy ||
        url.searchParams.get("callerRole") ||
        "owner"
    ).trim() || "owner"
  );
}

export function tryServeStaticAsset(req, res, pathname, paths, assetRoot) {
  if (req.method !== "GET") return false;
  if (pathname === "/app-icon.png" || pathname === "/favicon.ico") {
    const assetFile = pathname === "/favicon.ico" ? "app-icon.ico" : "app-icon.png";
    const iconPath = path.join(paths.codeDir, "desktop", "assets", assetFile);
    if (fs.existsSync(iconPath)) {
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[path.extname(iconPath)] || "application/octet-stream",
        "Cache-Control": "public, max-age=300",
      });
      res.end(fs.readFileSync(iconPath));
      return true;
    }
  }
  if (!pathname.startsWith("/api/")) {
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const filePath = path.resolve(assetRoot, rel);
    if (!filePath.startsWith(path.join(assetRoot, path.sep)) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404);
      res.end("Not found");
      return true;
    }
    const ext = path.extname(filePath);
    const buf = fs.readFileSync(filePath);
    const cacheControl = pathname.startsWith("/vendor/") ? "public, max-age=86400" : "no-store";
    sendCompressedPayload(
      res,
      200,
      {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": cacheControl,
      },
      buf,
      { compressible: GZIP_TEXT_EXTS.has(ext) }
    );
    return true;
  }
  return false;
}

export async function tryHandleAuthRoute(req, res, pathname, getConfiguredAuthToken) {
  if (req.method === "GET" && pathname === "/api/auth/status") {
    const token = getConfiguredAuthToken();
    sendJson(res, 200, { authRequired: Boolean(token), authenticated: isRequestAuthenticated(req, token) });
    return true;
  }
  if (req.method === "POST" && pathname === "/api/auth/login") {
    const token = getConfiguredAuthToken();
    const body = await readJsonBody(req);
    const candidate = String(body.token ?? body.password ?? "").trim();
    if (token && !safeEqual(candidate, token)) {
      sendJson(res, 401, { error: "口令或 Token 不正确", authRequired: true });
      return true;
    }
    const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
    if (token) {
      headers["Set-Cookie"] = buildSessionCookie(req, computeSessionCookieValue(token), SESSION_MAX_AGE_SEC);
    }
    res.writeHead(200, headers);
    res.end(JSON.stringify({ ok: true, authenticated: true }));
    return true;
  }
  if (req.method === "POST" && pathname === "/api/auth/logout") {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Set-Cookie": buildSessionCookie(req, "", 0),
    });
    res.end(JSON.stringify({ ok: true, authenticated: false }));
    return true;
  }
  return false;
}
