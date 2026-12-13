"use strict";

const { spawn, execFileSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const zlib = require("node:zlib");
const { resolveCompanyPaths, buildCompanyEnv } = require("../src/config/company-config.mjs");

const LOCAL_PROBE_TIMEOUT_MS = 2000;
const REMOTE_PROBE_TIMEOUT_MS = 11000;
const HEARTBEAT_INTERVAL_MS = 30000;
const HEARTBEAT_FAIL_THRESHOLD = 2;

const getTransport = (u) => (u.protocol === "https:" ? https : http);
const getPortFromUrl = (u) => (u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80);

function resolvePort(codeDir, companyDir = resolveCompanyPaths({ codeDir }).companyDir) {
  if (process.env.AGENT_COMPANY_PORT !== undefined && process.env.AGENT_COMPANY_PORT !== "") return Number(process.env.AGENT_COMPANY_PORT);
  if (process.env.PORT !== undefined && process.env.PORT !== "") return Number(process.env.PORT);
  try {
    for (const f of ["company.local.json", "company.json"]) {
      const cfgPath = path.join(companyDir, f);
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
        if (cfg.port != null && cfg.port !== "") return Number(cfg.port);
      }
    }
  } catch {}
  return 4310;
}

function resolveNodeExecutable() {
  if (process.env.AGENT_COMPANY_NODE_BIN) return process.env.AGENT_COMPANY_NODE_BIN;
  if (process.platform === "win32") {
    try {
      const out = execFileSync("where.exe", ["node.exe"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      const first = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s));
      if (first) return first;
    } catch {}
  }
  return "node";
}

function httpRequestJson(method, urlStr, { payload, timeoutMs = 2000, extraHeaders = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const data = method === "POST" ? JSON.stringify(payload || {}) : null;
    const baseHeaders = { "Accept-Encoding": "gzip" };
    const headers = data
      ? { ...baseHeaders, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), ...extraHeaders }
      : { ...baseHeaders, ...extraHeaders };
    const req = getTransport(u).request(
      { hostname: u.hostname, port: getPortFromUrl(u), path: u.pathname + u.search, method, timeout: timeoutMs, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          try {
            let rawBuf = Buffer.concat(chunks);
            const enc = String(res.headers["content-encoding"] || "").toLowerCase();
            if (enc.includes("gzip") && rawBuf.length > 0) {
              rawBuf = zlib.gunzipSync(rawBuf);
            }
            const body = rawBuf.toString("utf8");
            const parsed = body ? JSON.parse(body) : {};
            if (res.statusCode >= 200 && res.statusCode < 300) return resolve(parsed);
            const err = new Error((method === "POST" && parsed.error) || `HTTP ${res.statusCode}`);
            err.statusCode = res.statusCode;
            reject(err);
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("Request timed out")));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

const httpGetJson = (urlStr, timeoutMs = 2000, extraHeaders = {}) =>
  httpRequestJson("GET", urlStr, { timeoutMs, extraHeaders });

const httpPostJson = (urlStr, payload = {}, timeoutMs = 4000, extraHeaders = {}) =>
  httpRequestJson("POST", urlStr, { payload, timeoutMs, extraHeaders });

/**
 * Manages the hidden Watchdog backend process (or attaches cleanly to an already-running
 * or remote Agent Company server) and handles RSI hot-upgrade reconnection seamlessly.
 */
class WatchdogServiceManager extends EventEmitter {
  constructor({ codeDir, companyDir = null, port = null, nodeBin = null, spawnWatchdog = true, mode = "local", remoteUrl = "", authToken = "", heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS } = {}) {
    super();
    this.codeDir = codeDir;
    this.paths = resolveCompanyPaths({ codeDir, companyDir });
    this.requestedPort = this.port = port ?? resolvePort(codeDir, this.paths.companyDir);
    this.nodeBin = nodeBin || resolveNodeExecutable();
    this.requestedSpawnWatchdog = spawnWatchdog;
    this.heartbeatIntervalMs = Math.max(50, Number(heartbeatIntervalMs) || HEARTBEAT_INTERVAL_MS);
    this.status = "starting";
    this.child = null;
    this.logs = [];
    this.stopping = false;
    this.sseReq = null;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.heartbeatFailures = 0;
    this._heartbeatInFlight = false;
    this.lastState = null;
    this.lastHealth = null;
    this._applyConfig({ mode, remoteUrl, authToken });
  }

  _applyConfig({ mode = "local", remoteUrl = "", authToken = "" }) {
    this.mode = mode === "remote" ? "remote" : "local";
    this.remoteUrl = String(remoteUrl || "").trim().replace(/\/+$/, "");
    this.authToken = String(authToken || "").trim();
    this.spawnWatchdog = this.mode === "remote" ? false : Boolean(this.requestedSpawnWatchdog);
    this.baseUrl = this.computeBaseUrl();
    this.ownership = this.mode === "remote" ? "remote" : "none";
    this.underWatchdog = false;
    this.reconnectAttempt = 0;
    this.heartbeatFailures = 0;
    this.lastProbeErrorStatus = null;
  }

  getProbeTimeoutMs() {
    return this.mode === "remote" ? REMOTE_PROBE_TIMEOUT_MS : LOCAL_PROBE_TIMEOUT_MS;
  }

  computeBaseUrl() {
    return this.mode === "remote" && this.remoteUrl ? this.remoteUrl.replace(/\/+$/, "") : `http://127.0.0.1:${this.port}`;
  }

  getBaseUrl() {
    return this.baseUrl;
  }

  getAuthHeaders() {
    return this.authToken ? { Authorization: `Bearer ${this.authToken}` } : {};
  }

  appendLog(stream, chunk) {
    const ts = new Date().toISOString().slice(11, 19);
    for (const line of String(chunk || "").split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean)) {
      this.logs.push(`[${ts}][${stream}] ${line}`);
      if (this.logs.length > 200) this.logs.shift();
    }
  }

  setStatus(nextStatus, detail = "") {
    if (this.status === nextStatus && !detail) return;
    this.status = nextStatus;
    this.emit("status", this.getSnapshot(detail));
  }

  getSnapshot(detail = "") {
    return {
      status: this.status,
      detail,
      mode: this.mode,
      port: this.port,
      baseUrl: this.baseUrl,
      remoteUrl: this.remoteUrl,
      hasAuthToken: Boolean(this.authToken),
      ownership: this.ownership,
      underWatchdog: this.underWatchdog,
      pid: this.child?.pid || null,
      reconnectAttempt: this.reconnectAttempt,
      logs: this.logs.slice(-60),
    };
  }

  async probeHealth(timeoutMs = this.getProbeTimeoutMs()) {
    if (this.mode === "local" && this.port === 0) return null;
    try {
      const health = await httpGetJson(`${this.baseUrl}/api/health`, timeoutMs, this.getAuthHeaders());
      if (!health || health.ok === false) {
        this.lastProbeErrorStatus = null;
        return null;
      }
      this.lastProbeErrorStatus = null;
      this.lastHealth = health;
      if (typeof health.underWatchdog === "boolean") {
        this.underWatchdog = health.underWatchdog;
      }
      return health;
    } catch (err) {
      this.lastProbeErrorStatus = err?.statusCode || null;
      return null;
    }
  }

  async fetchLiteState(timeoutMs = this.getProbeTimeoutMs()) {
    try {
      const state = await httpGetJson(`${this.baseUrl}/api/state?view=lite`, timeoutMs, this.getAuthHeaders());
      this.lastProbeErrorStatus = null;
      this.lastState = state;
      this.underWatchdog = Boolean(state.underWatchdog);
      return state;
    } catch (err) {
      this.lastProbeErrorStatus = err?.statusCode || null;
      return null;
    }
  }

  async waitForHealthy(timeoutMs = 15000, intervalMs = 350) {
    const deadline = Date.now() + timeoutMs;
    const probeTimeout = this.getProbeTimeoutMs();
    while (Date.now() < deadline && !this.stopping) {
      const health = await this.probeHealth(probeTimeout);
      if (health) return health;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    return null;
  }

  _clearHeartbeatTimer() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.heartbeatFailures = 0;
  }

  startHeartbeat() {
    this._clearHeartbeatTimer();
    if (this.stopping) return;
    this.heartbeatTimer = setInterval(async () => {
      if (this._heartbeatInFlight || this.stopping) return;
      if (this.status === "reconnecting" || this.status === "auth_required") return;
      this._heartbeatInFlight = true;
      try {
        const health = await this.probeHealth(this.getProbeTimeoutMs());
        if (this.stopping) return;
        if (health) {
          this.heartbeatFailures = 0;
          return;
        }
        if (this.lastProbeErrorStatus === 401) {
          this._clearHeartbeatTimer();
          this.closeSse();
          this.setStatus("auth_required", "认证失败或会话过期，请重新登录");
          return;
        }
        this.heartbeatFailures += 1;
        this.appendLog("desktop", `Heartbeat /api/health failed (${this.heartbeatFailures}/${HEARTBEAT_FAIL_THRESHOLD})`);
        if (this.heartbeatFailures >= HEARTBEAT_FAIL_THRESHOLD) {
          this._clearHeartbeatTimer();
          this.closeSse();
          this.scheduleReconnect("periodic health check failed");
        }
      } finally {
        this._heartbeatInFlight = false;
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  spawnHiddenWatchdog() {
    if (this.mode === "remote" || (this.child && !this.child.killed)) return;
    const entry = path.join(this.codeDir, "src", "watchdog.mjs");
    this.port = this.requestedPort;
    this.baseUrl = this.computeBaseUrl();
    this.appendLog("desktop", `Spawning hidden Watchdog: ${this.nodeBin} ${entry} (port=${this.port})`);
    const child = spawn(this.nodeBin, [entry], {
      cwd: this.codeDir,
      windowsHide: true,
      detached: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildCompanyEnv(this.paths, { ...process.env, PORT: String(this.port) }),
    });
    this.child = child;
    this.ownership = "managed";
    let partial = "";
    child.stdout?.on("data", d => {
      this.appendLog("stdout", d);
      const lines = (partial + d).split(/\r?\n/);
      partial = lines.pop().slice(-512);
      for (const line of lines) {
        const match = /Listening on http:\/\/[^\s]+:(\d+)$/.exec(line);
        if (!match || this.child !== child || this.mode !== "local" || this.requestedPort !== 0) continue;
        this.port = Number(match[1]);
        this.baseUrl = this.computeBaseUrl();
      }
    });
    child.stderr?.on("data", (d) => this.appendLog("stderr", d));
    child.on("error", (err) => this.appendLog("error", `Failed to spawn Watchdog: ${err.message}`));
    child.on("exit", (code, signal) => {
      this.appendLog("desktop", `Managed Watchdog exited (code=${code}, signal=${signal})`);
      if (this.child === child) this.child = null;
      if (!this.stopping && this.ownership === "managed") this.scheduleReconnect("Watchdog exited unexpectedly");
    });
  }

  async start() {
    this.stopping = false;
    const isRemote = this.mode === "remote";
    const probeTimeout = this.getProbeTimeoutMs();
    let health = null;
    if (isRemote) {
      this.ownership = "remote";
      this.spawnWatchdog = false;
      this.setStatus("starting", `正在连接远程服务 ${this.baseUrl}...`);
      health = await this.probeHealth(probeTimeout);
    } else {
      this.setStatus("starting", "正在检测 Agent Company 本地服务...");
      health = await this.probeHealth(probeTimeout);
      if (health) {
        this.ownership = "attached";
        this.appendLog("desktop", `Attached to existing Agent Company server on ${this.baseUrl}`);
      } else if (this.spawnWatchdog) {
        this.setStatus("starting", "正在无黑框启动 Watchdog 后台服务...");
        this.spawnHiddenWatchdog();
        health = await this.waitForHealthy(15000, 350);
      }
    }

    if (!health) {
      if (this.lastProbeErrorStatus === 401) {
        this.setStatus("auth_required", isRemote ? "远程服务器需要 Token 鉴权，请在连接界面登录" : "本地服务已开启认证，请提供 Token 登录");
        return null;
      }
      this.setStatus("reconnecting", isRemote ? `等待远程服务 ${this.baseUrl} 响应...` : "等待本地服务就绪...");
      this.scheduleReconnect(isRemote ? "remote probe pending" : "initial startup pending");
      return null;
    }

    this.reconnectAttempt = 0;
    this.heartbeatFailures = 0;
    this.setStatus("online", isRemote ? "远程服务运行正常" : "服务运行正常");
    const liteState = await this.fetchLiteState(probeTimeout);
    if (liteState) this.emit("state", liteState);
    this.startHeartbeat();
    this.connectSse();
    return liteState || health;
  }

  async reconfigure({ mode = "local", remoteUrl = "", authToken = "" } = {}) {
    this._clearHeartbeatTimer();
    this._clearReconnectTimer();
    this.closeSse();
    if (this.ownership === "managed" && mode === "remote") this.killManagedChild();
    this._applyConfig({ mode, remoteUrl, authToken });
    return this.start();
  }

  connectSse() {
    if (this.stopping) return;
    this.closeSse();
    const sseUrl = `${this.baseUrl}/api/events`;
    const req = getTransport(new URL(sseUrl)).get(
      sseUrl,
      { headers: { Accept: "text/event-stream", "Cache-Control": "no-cache", ...this.getAuthHeaders() } },
      (res) => {
        if (res.statusCode === 401) {
          res.resume();
          this._clearHeartbeatTimer();
          return this.setStatus("auth_required", "认证失败或会话过期，请重新登录");
        }
        if (res.statusCode !== 200) {
          res.resume();
          this._clearHeartbeatTimer();
          return this.scheduleReconnect(`SSE HTTP ${res.statusCode}`);
        }
        const wasReconnecting = this.status === "reconnecting" || this.reconnectAttempt > 0;
        this.reconnectAttempt = 0;
        this.heartbeatFailures = 0;
        this.setStatus("online", wasReconnecting ? "RSI 热升级重连成功" : "实时事件流已连接");
        this.startHeartbeat();
        if (wasReconnecting) {
          this.fetchLiteState(this.getProbeTimeoutMs()).then((st) => {
            if (st) this.emit("state", st);
            this.emit("reconnected", st);
          });
        }
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          const frames = buffer.split("\n\n");
          buffer = frames.pop() || "";
          for (const frame of frames) this.parseSseFrame(frame);
        });
        const onDrop = (reason) => {
          if (this.sseReq === req) this.sseReq = null;
          if (!this.stopping) {
            this._clearHeartbeatTimer();
            this.scheduleReconnect(reason);
          }
        };
        res.on("end", () => onDrop("SSE stream closed (possible RSI hot-upgrade)"));
        res.on("error", (err) => onDrop(`SSE stream error: ${err.message}`));
      }
    );
    req.on("error", (err) => {
      if (this.sseReq === req) this.sseReq = null;
      if (!this.stopping) {
        this._clearHeartbeatTimer();
        this.scheduleReconnect(`SSE connect failed: ${err.message}`);
      }
    });
    this.sseReq = req;
  }

  parseSseFrame(frame) {
    let eventName = "message";
    const dataLines = [];
    for (const rawLine of frame.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) return;
    const rawData = dataLines.join("\n");
    let data = rawData;
    try { data = JSON.parse(rawData); } catch {}
    this.emit("sse", { type: eventName, data });
  }

  closeSse() {
    if (!this.sseReq) return;
    try { this.sseReq.destroy(); } catch {}
    this.sseReq = null;
  }

  _clearReconnectTimer() {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  scheduleReconnect(reason = "") {
    if (this.stopping || this.reconnectTimer) return;
    this._clearHeartbeatTimer();
    this.reconnectAttempt += 1;
    const delayMs = Math.min(450 + (this.reconnectAttempt - 1) * 350, 2500);
    this.setStatus("reconnecting", `服务重连中（RSI 热升级或重启恢复，第 ${this.reconnectAttempt} 次）...`);
    this.appendLog("desktop", `Reconnecting in ${delayMs}ms (${reason})`);

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.stopping) return;
      const health = await this.probeHealth(this.getProbeTimeoutMs());
      if (health) {
        return this.connectSse();
      }
      if (this.lastProbeErrorStatus === 401) {
        return this.setStatus("auth_required", "服务需要 Token 鉴权，请先登录");
      }
      if (this.ownership === "managed" && !this.child && this.spawnWatchdog && this.reconnectAttempt >= 3) {
        this.spawnHiddenWatchdog();
      }
      this.scheduleReconnect("health probe still unavailable");
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  toggleAutonomy(enabled) {
    return httpPostJson(`${this.baseUrl}/api/company/autonomy`, { enabled }, 4000, this.getAuthHeaders());
  }

  async restartManagedService() {
    const probeTimeout = this.getProbeTimeoutMs();
    if (this.ownership !== "managed") {
      const health = await this.probeHealth(probeTimeout);
      if (health) {
        const st = await this.fetchLiteState(probeTimeout);
        if (st) this.emit("state", st);
        this.startHeartbeat();
        this.connectSse();
      }
      return { ok: true, mode: "attached-reconnected" };
    }
    this._clearHeartbeatTimer();
    this.closeSse();
    this.killManagedChild();
    await new Promise((r) => setTimeout(r, 500));
    this.spawnHiddenWatchdog();
    const health = await this.waitForHealthy(15000, 350);
    if (health) {
      this.setStatus("online", "托管服务已重启");
      const st = await this.fetchLiteState(probeTimeout);
      if (st) this.emit("state", st);
      this.startHeartbeat();
      this.connectSse();
      return { ok: true, mode: "managed-restarted" };
    }
    this.scheduleReconnect("restart health check pending");
    return { ok: false, mode: "managed-restarting" };
  }

  killManagedChild() {
    if (!this.child) return;
    const pid = this.child.pid;
    this.child = null;
    if (!pid) return;
    try {
      if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else process.kill(pid, "SIGTERM");
    } catch {}
  }

  stop({ stopManagedBackend = false } = {}) {
    this.stopping = true;
    this._clearHeartbeatTimer();
    this._clearReconnectTimer();
    this.closeSse();
    if (stopManagedBackend && this.ownership === "managed") this.killManagedChild();
  }
}

module.exports = {
  WatchdogServiceManager,
  resolvePort,
  resolveNodeExecutable,
  httpGetJson,
  httpPostJson,
  LOCAL_PROBE_TIMEOUT_MS,
  REMOTE_PROBE_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
};
