import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createCodexQuotaCache, fetchCodexQuotaLive, fetchJsonWithProxy } from "../src/services/codex-quota.mjs";
import { renderAgyMetrics } from "../ui/js/views/system-hub.js";
import { renderDiagnostics, renderRunExtras } from "../ui/js/views/modals.js";

function makeTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-quota-test-"));
  const codexHome = path.join(root, "codex");
  const piDir = path.join(root, "pi");
  fs.mkdirSync(path.join(codexHome, "sessions"), { recursive: true });
  fs.mkdirSync(piDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, codexHome, piDir, env: { CODEX_HOME: codexHome, PI_CODING_AGENT_DIR: piDir } };
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data), "utf8");
}

function writeSessionLog(codexHome, { timestamp, primary, secondary, credits }) {
  const file = path.join(codexHome, "sessions", "2026", "12", "25", "rollout.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      type: "event_msg",
      timestamp,
      payload: {
        type: "token_count",
        rate_limits: { primary, secondary, credits: credits != null ? { balance: credits } : undefined },
      },
    }) + "\n",
    "utf8"
  );
}

test("oauth_live parses primary+secondary sorted ascending, weekly-only promax, credits, and strips PII/tokens", async t => {
  const { codexHome, env } = makeTempEnv(t);
  writeJson(path.join(codexHome, "auth.json"), {
    tokens: { access_token: "SECRET_TOKEN_CODEX", account_id: "acct_secret_1" },
    email: "private@example.com",
    user_id: "usr_secret_1",
  });
  const nowIso = "2026-12-26T02:00:00.000Z";
  const nowMs = Date.parse(nowIso);
  let capturedHeaders = null;

  const res = await fetchCodexQuotaLive(env, {
    now: () => nowMs,
    fetchJson: async (url, opts) => {
      assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
      capturedHeaders = opts.headers;
      return {
        status: 200,
        body: {
          email: "leak@example.com",
          user_id: "usr_leak",
          account_id: "acct_leak",
          plan_type: "promax",
          rate_limit: {
            allowed: true,
            limit_reached: false,
            primary_window: { used_percent: 20, limit_window_seconds: 604800, reset_at: 1798855500 },
            secondary_window: { used_percent: 35.5, limit_window_seconds: 18000, reset_at: 1798255500 },
          },
          credits: { balance: "112.5975485000" },
          rate_limit_reset_credits: { available_count: 1 },
        },
      };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(capturedHeaders.Authorization, "Bearer SECRET_TOKEN_CODEX");
  assert.equal(capturedHeaders["ChatGPT-Account-Id"], "acct_secret_1");
  assert.equal(capturedHeaders["User-Agent"], "codex-cli/0.177.3");
  assert.deepEqual(res.value.windows.map(w => w.windowMinutes), [300, 10080]);
  assert.deepEqual(res.value.windows.map(w => w.remainingPct), [64.5, 80]);
  assert.equal(res.value.credits, "112.5975485000");
  assert.equal(res.value.planType, "promax");
  assert.equal(res.value.allowed, true);
  assert.equal(res.value.limitReached, false);
  assert.equal(res.value.resetCreditsAvailable, 1);
  assert.equal(res.value.source, "oauth_live");
  assert.equal(res.value.sampledAt, nowIso);
  assert.equal(res.value.stale, false);
  assert.equal(res.value.error, null);
  assert.doesNotMatch(JSON.stringify(res.value), /SECRET_TOKEN|acct_secret|acct_leak|usr_secret|usr_leak|private@|leak@/);

  // Weekly-only promax response
  const weeklyOnly = await fetchCodexQuotaLive(env, {
    now: () => nowMs,
    fetchJson: async () => ({
      status: 200,
      body: {
        plan_type: "promax",
        rate_limit: {
          primary_window: { used_percent: 0, limit_window_seconds: 604800, reset_at: 1798855500 },
          secondary_window: null,
        },
        credits: { balance: "112.5975485000" },
        rate_limit_reset_credits: { available_count: 1 },
      },
    }),
  });
  assert.equal(weeklyOnly.ok, true);
  assert.equal(weeklyOnly.value.windows.length, 1);
  assert.equal(weeklyOnly.value.windows[0].windowMinutes, 10080);
  assert.equal(weeklyOnly.value.windows[0].remainingPct, 100);
});

test("fetchJsonWithProxy uses HTTP CONNECT tunnel for HTTPS and bypasses proxy via NO_PROXY", async t => {
  const connectTargets = [];
  const proxyServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ via: "http-proxy", url: req.url }));
  });
  proxyServer.on("connect", (req, socket) => {
    connectTargets.push(req.url);
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.end();
  });

  const targetServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ via: "direct", path: req.url }));
  });

  await Promise.all([
    new Promise(r => proxyServer.listen(0, "127.0.0.1", r)),
    new Promise(r => targetServer.listen(0, "127.0.0.1", r)),
  ]);
  t.after(() => Promise.all([
    new Promise(r => proxyServer.close(r)),
    new Promise(r => targetServer.close(r)),
  ]));

  const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;
  const targetUrl = `http://127.0.0.1:${targetServer.address().port}/usage`;

  // HTTPS target goes through HTTP CONNECT tunnel
  await assert.rejects(
    () => fetchJsonWithProxy("https://example.test/backend-api/wham/usage", {
      timeoutMs: 2000,
      env: { HTTPS_PROXY: proxyUrl },
    }),
    /proxy_connect_failed/
  );
  assert.deepEqual(connectTargets, ["example.test:443"]);

  // HTTP target routes via proxy when NO_PROXY does not match
  const proxied = await fetchJsonWithProxy(targetUrl, {
    timeoutMs: 2000,
    env: { HTTP_PROXY: proxyUrl },
  });
  assert.equal(proxied.status, 200);
  assert.equal(proxied.body.via, "http-proxy");

  // NO_PROXY bypasses proxy and connects directly
  const direct = await fetchJsonWithProxy(targetUrl, {
    timeoutMs: 2000,
    env: { HTTP_PROXY: proxyUrl, NO_PROXY: "127.0.0.1,localhost" },
  });
  assert.equal(direct.status, 200);
  assert.equal(direct.body.via, "direct");

  // P1-01: NO_PROXY with mismatched port must NOT bypass proxy
  const mismatchedPort = await fetchJsonWithProxy(targetUrl, {
    timeoutMs: 2000,
    env: { HTTP_PROXY: proxyUrl, NO_PROXY: `127.0.0.1:${Number(new URL(targetUrl).port) + 1}` },
  });
  assert.equal(mismatchedPort.body.via, "http-proxy");

  // P1-01: NO_PROXY with matching port DOES bypass proxy
  const matchedPort = await fetchJsonWithProxy(targetUrl, {
    timeoutMs: 2000,
    env: { HTTP_PROXY: proxyUrl, NO_PROXY: `127.0.0.1:${new URL(targetUrl).port}` },
  });
  assert.equal(matchedPort.body.via, "direct");

  // P1-02 & P1-03: malformed proxy credentials & sync throw inside CONNECT reject cleanly without leaking timers/sockets
  await assert.rejects(
    () => fetchJsonWithProxy("https://example.test/backend-api/wham/usage", {
      timeoutMs: 2000,
      env: { HTTPS_PROXY: "http://%E0%A4%A:pw@127.0.0.1:1" },
    }),
    URIError
  );

  let closedTunnels = 0;
  let sawTlsClientHello = false;
  const tunnelSockets = new Set();
  const tunnelProxy = http.createServer();
  tunnelProxy.on("connect", (req, socket) => {
    tunnelSockets.add(socket);
    socket.on("end", () => { socket.end(); });
    socket.on("close", () => { tunnelSockets.delete(socket); closedTunnels++; });
    socket.once("data", chunk => {
      // TLS record header starts with 0x16 (Handshake) proving https.request runs TLS directly on tunnel socket
      sawTlsClientHello = chunk[0] === 0x16;
    });
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  });
  await new Promise(r => tunnelProxy.listen(0, "127.0.0.1", r));
  t.after(() => {
    for (const s of tunnelSockets) s.destroy();
    return new Promise(r => tunnelProxy.close(r));
  });
  const tunnelProxyUrl = `http://127.0.0.1:${tunnelProxy.address().port}`;

  // P1-02: invalid header char inside CONNECT callback rejects cleanly (no uncaughtException)
  await assert.rejects(
    () => fetchJsonWithProxy("https://example.test/backend-api/wham/usage", {
      headers: { Authorization: "Bearer bad\r\ninjected" },
      timeoutMs: 2000,
      env: { HTTPS_PROXY: tunnelProxyUrl },
    }),
    /Invalid character in header content/i
  );

  // P1-05: CONNECT 200 forwards TLS ClientHello directly and timeout destroys tunnel socket
  await assert.rejects(
    () => fetchJsonWithProxy("https://example.test/backend-api/wham/usage", {
      timeoutMs: 120,
      env: { HTTPS_PROXY: tunnelProxyUrl },
    }),
    { code: "ETIMEDOUT" }
  );
  await new Promise(r => setTimeout(r, 80));
  assert.equal(sawTlsClientHello, true, "expected direct TLS ClientHello over CONNECT tunnel");
  assert.equal(closedTunnels, 2, "expected both sync-error and timeout tunnel sockets closed cleanly");
});

test("P1-04: plan_type-only live payload is rejected so fallback session_log is preserved", async t => {
  const { codexHome, env } = makeTempEnv(t);
  writeJson(path.join(codexHome, "auth.json"), { tokens: { access_token: "TOK" } });
  writeSessionLog(codexHome, {
    timestamp: "2026-12-25T04:20:45.663Z",
    primary: { used_percent: 10, window_minutes: 10080, resets_at: 1798855500 },
    credits: "88.00",
  });
  const nowMs = Date.parse("2026-12-26T02:00:00.000Z");
  const get = createCodexQuotaCache(env, {
    now: () => nowMs,
    fetchJson: async () => ({ status: 200, body: { plan_type: "promax" } }),
  });
  const res = await get();
  assert.equal(res.source, "session_log");
  assert.equal(res.stale, true);
  assert.equal(res.credits, "88.00");
  assert.equal(res.error, "实时接口响应格式异常");
});

test("CODEX_HOME missing or 401 falls back to PI_CODING_AGENT_DIR without rewriting auth.json", async t => {
  const { codexHome, piDir, env } = makeTempEnv(t);
  const piAuthPath = path.join(piDir, "auth.json");
  const piRaw = JSON.stringify({ "openai-codex": { access: "PI_TOKEN_OK", accountId: "pi_acct_1" } });
  fs.writeFileSync(piAuthPath, piRaw, "utf8");

  // Case 1: CODEX_HOME auth.json missing -> uses PI_CODING_AGENT_DIR
  const seen = [];
  const resMissing = await fetchCodexQuotaLive(env, {
    fetchJson: async (_url, opts) => {
      seen.push(opts.headers.Authorization);
      return { status: 200, body: { plan_type: "plus", credits: { balance: "10" } } };
    },
  });
  assert.equal(resMissing.ok, true);
  assert.deepEqual(seen, ["Bearer PI_TOKEN_OK"]);

  // Case 2: CODEX_HOME returns 401 -> retries with PI_CODING_AGENT_DIR
  const codexAuthPath = path.join(codexHome, "auth.json");
  const codexRaw = JSON.stringify({ tokens: { access_token: "CODEX_EXPIRED", account_id: "codex_acct_1" } });
  fs.writeFileSync(codexAuthPath, codexRaw, "utf8");
  const attempts = [];
  const res401 = await fetchCodexQuotaLive(env, {
    fetchJson: async (_url, opts) => {
      attempts.push(opts.headers.Authorization);
      if (opts.headers.Authorization === "Bearer CODEX_EXPIRED") return { status: 401, body: {} };
      return { status: 200, body: { plan_type: "promax", credits: { balance: "50.5" } } };
    },
  });
  assert.equal(res401.ok, true);
  assert.equal(res401.value.credits, "50.5");
  assert.deepEqual(attempts, ["Bearer CODEX_EXPIRED", "Bearer PI_TOKEN_OK"]);
  assert.equal(fs.readFileSync(codexAuthPath, "utf8"), codexRaw);
  assert.equal(fs.readFileSync(piAuthPath, "utf8"), piRaw);
});

test("live failure falls back to stale session_log with Chinese error, and double failure returns unavailable", async t => {
  const { codexHome, env } = makeTempEnv(t);
  writeJson(path.join(codexHome, "auth.json"), { tokens: { access_token: "TOK" } });
  const nowMs = Date.parse("2026-12-26T02:00:00.000Z");

  // No session log -> unavailable
  const getEmpty = createCodexQuotaCache(env, {
    now: () => nowMs,
    fetchJson: async () => { throw Object.assign(new Error("boom"), { code: "ETIMEDOUT" }); },
  });
  const unavail = await getEmpty();
  assert.equal(unavail.source, "unavailable");
  assert.deepEqual(unavail.windows, []);
  assert.equal(unavail.credits, null);
  assert.equal(unavail.stale, true);
  assert.equal(unavail.error, "实时接口超时");

  // With >60m old session log -> session_log with stale: true
  writeSessionLog(codexHome, {
    timestamp: "2026-12-25T04:20:45.663Z",
    primary: { used_percent: 0, window_minutes: 10080, resets_at: 1798855500 },
    credits: "152.42",
  });
  const getFallback = createCodexQuotaCache(env, {
    now: () => nowMs,
    fetchJson: async () => ({ status: 401, body: {} }),
  });
  const fb = await getFallback();
  assert.equal(fb.source, "session_log");
  assert.equal(fb.stale, true);
  assert.equal(fb.credits, "152.42");
  assert.equal(fb.error, "实时接口鉴权失效(401)");
});

test("cache enforces 120s TTL, coalesces concurrent requests, and force=true refreshes immediately", async t => {
  const { codexHome, env } = makeTempEnv(t);
  writeJson(path.join(codexHome, "auth.json"), { tokens: { access_token: "TOK" } });
  let clock = Date.parse("2026-12-26T02:00:00.000Z");
  let calls = 0;
  let release;
  let markStarted;
  let started = new Promise(resolve => { markStarted = resolve; });
  const get = createCodexQuotaCache(env, {
    now: () => clock,
    fetchJson: async () => {
      calls++;
      markStarted();
      return new Promise(resolve => { release = resolve; });
    },
  });

  const p1 = get();
  const p2 = get(true);
  await started;
  assert.equal(calls, 1);
  release({ status: 200, body: { plan_type: "promax", credits: { balance: "100" } } });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.credits, "100");
  assert.deepEqual(r1, r2);

  clock += 60_000;
  assert.equal((await get()).credits, "100");
  assert.equal(calls, 1);

  started = new Promise(resolve => { markStarted = resolve; });
  const p3 = get(true);
  await started;
  assert.equal(calls, 2);
  release({ status: 200, body: { plan_type: "promax", credits: { balance: "99.5" } } });
  assert.equal((await p3).credits, "99.5");
});

test("UI contracts: engines tab hides APK/mounts/raw JSON/unused not_ready; run tab keeps repo sync", async t => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = {};
  globalThis.document = { getElementById: () => null };
  t.after(() => {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  });

  const status = {};
  const button = {};
  const quotaRoot = { querySelector: sel => sel === "[role=status]" ? status : button };
  const requested = [];
  t.mock.method(globalThis, "fetch", async url => {
    requested.push(url);
    if (url === "/api/agy/metrics") {
      return Response.json({
        quota: { "5h": { remainingPct: 80, resetTime: "2026-12-26T08:00:00Z" } },
        codexQuota: {
          source: "oauth_live",
          planType: "promax",
          windows: [{ remainingPct: 100, windowMinutes: 10080, resetTime: "2027-01-02T02:05:00Z" }],
          credits: "112.5975485000",
          sampledAt: "2026-12-26T02:00:00Z",
          stale: false,
          error: null,
        },
        cache: { lastHour: { hitPct: 88, coveredRuns: 12, totalRuns: 13 } },
        updatedAt: "2026-12-26T02:00:00Z",
      });
    }
    if (url === "/api/diagnostics") {
      return Response.json({
        runtimes: {
          antigravityCli: { installed: true, version: "1.2.3", status: "ready" },
          codexCli: { installed: true, version: "codex-cli 0.177.3", status: "ready (uses ~/.codex)" },
          piCodexOAuth: { status: "ready" },
          piGoogleUltra: { status: "not_ready", detail: "待登录" },
          piOpenAiChatGpt: { status: "not_ready" },
          piGoogleApiKey: { status: "not_ready" },
          piGoogleVertex: { status: "not_ready" },
        },
        mounts: [{ alias: "legacy-runs", path: "/mnt/legacy", status: "available" }],
        repos: {
          code: { head: "abc1234", dirtyCount: 0, dir: "/repo/code", remote: "origin" },
          company: { head: "def5678", dirtyCount: 1, dir: "/repo/company", remote: "" },
        },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  await renderAgyMetrics(quotaRoot, new AbortController().signal);
  assert.match(status.innerHTML, /实时接口/);
  assert.match(status.innerHTML, /promax/);
  assert.match(status.innerHTML, /当前套餐仅提供周额度窗口/);
  assert.match(status.innerHTML, /Credits 112\.60/);
  assert.match(status.innerHTML, /来源 实时接口/);

  const diagRoot = { innerHTML: "", querySelectorAll: () => [] };
  await renderDiagnostics(diagRoot, new AbortController().signal);
  assert.equal(requested.includes("/api/mobile/apk/meta"), false);
  assert.match(diagRoot.innerHTML, /在用引擎/);
  assert.match(diagRoot.innerHTML, /Antigravity CLI/);
  assert.match(diagRoot.innerHTML, /Codex CLI/);
  assert.match(diagRoot.innerHTML, /data-engine="codexCli" data-ready="true"/);
  assert.match(diagRoot.innerHTML, /data-engine="piGoogleUltra" data-ready="false"/);
  assert.match(diagRoot.innerHTML, /异常/);
  for (const banned of ["Android APK", "一键下载", "挂载路径", "legacy-runs", "piOpenAiChatGpt", "piGoogleApiKey", "piGoogleVertex", "<pre"]) {
    assert.equal(diagRoot.innerHTML.includes(banned), false, `engines diagnostics must not include ${banned}`);
  }

  const runRoot = { innerHTML: "", querySelectorAll: () => [] };
  await renderRunExtras(runRoot, new AbortController().signal);
  assert.match(runRoot.innerHTML, /平台与记忆仓/);
  assert.match(runRoot.innerHTML, /平台代码仓/);
  assert.match(runRoot.innerHTML, /公司本体仓/);
  assert.match(runRoot.innerHTML, /data-repo="code"/);
  assert.match(runRoot.innerHTML, /data-repo="company"/);
});
