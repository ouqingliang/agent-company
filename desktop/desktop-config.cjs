"use strict";

const fs = require("node:fs");
const path = require("node:path");

function normalizeRemoteUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("远程服务器地址不能为空");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("远程服务器地址格式无效，请输入完整的 http:// 或 https:// URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("远程服务器地址仅支持 http:// 或 https:// 协议");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("服务器地址不能包含用户名、密码、查询参数或链接片段");
  }
  return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""));
}

function loadDesktopConfig({ configPath, env = process.env } = {}) {
  let saved = { mode: "local", remoteUrl: "", authToken: "" };
  if (configPath && fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        saved = {
          mode: parsed.mode === "remote" ? "remote" : "local",
          remoteUrl: parsed.remoteUrl ? normalizeRemoteUrl(parsed.remoteUrl) : "",
          authToken: parsed.authToken ? String(parsed.authToken).trim() : "",
        };
      }
    } catch {}
  }

  const envRemote = String(env.AGENT_COMPANY_REMOTE_URL || "").trim();
  const envToken = String(env.AGENT_COMPANY_AUTH_TOKEN || "").trim();
  let mode = saved.mode;
  let remoteUrl = saved.remoteUrl;

  if (envRemote) {
    mode = "remote";
    remoteUrl = normalizeRemoteUrl(envRemote);
  } else if (mode === "remote" && remoteUrl) {
    remoteUrl = normalizeRemoteUrl(remoteUrl);
  } else if (mode === "remote" && !remoteUrl) {
    mode = "local";
  }

  const savedForActiveServer = !envRemote || (saved.remoteUrl && new URL(remoteUrl).origin === new URL(saved.remoteUrl).origin);
  const authToken = envToken || (savedForActiveServer ? saved.authToken : "");

  return {
    mode,
    remoteUrl,
    authToken,
    savedMode: saved.mode,
    savedRemoteUrl: saved.remoteUrl,
    hasSavedAuthToken: Boolean(saved.authToken),
    envOverride: Boolean(envRemote || envToken),
    addressFromEnv: Boolean(envRemote),
    tokenFromEnv: Boolean(envToken),
    configPath: configPath || null,
  };
}

function saveDesktopConfig({ configPath, mode = "local", remoteUrl = "", authToken = "", keepExistingToken = false } = {}) {
  if (!configPath) throw new Error("configPath is required");
  const normalizedMode = mode === "remote" ? "remote" : "local";
  const normalizedUrl = normalizedMode === "remote" ? normalizeRemoteUrl(remoteUrl) : (remoteUrl ? normalizeRemoteUrl(remoteUrl) : "");

  let nextToken = String(authToken || "").trim();
  if (keepExistingToken && !nextToken && fs.existsSync(configPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (prev?.mode === normalizedMode && (
        normalizedMode === "local" || new URL(prev.remoteUrl).origin === new URL(normalizedUrl).origin
      )) nextToken = String(prev?.authToken || "").trim();
    } catch {}
  }

  const data = {
    mode: normalizedMode,
    remoteUrl: normalizedUrl,
    authToken: nextToken,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  return loadDesktopConfig({ configPath, env: {} });
}

module.exports = {
  normalizeRemoteUrl,
  loadDesktopConfig,
  saveDesktopConfig,
};
