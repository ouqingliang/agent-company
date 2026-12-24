import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { createCompanyApp } from "../src/server.mjs";
import { disposeServiceProcesses, getServiceQrState, listServices, loadServiceRegistry, runServiceAction } from "../src/services/service-registry.mjs";

delete process.env.AGENT_COMPANY_AUTH_TOKEN;
delete process.env.AGENT_COMPANY_WORKER_TOKEN;

const now = Date.parse("2026-12-07T10:00:00Z");
const at = h => new Date(now + h * 3600_000).toISOString();
const service = (id, type, probe, extra = {}) => ({ id, probe: { type, ...probe }, ...extra });
const login = service("login", "json_status_file", { path: "status.json", okValues: ["logged_in"], pendingValues: ["waiting_for_scan"],
  expiresField: "session_expires_at", qrExpiresField: "expires_at", warnHours: 4, fallbackSessionRel: ".config/session.json" },
{ controlLevel: "green_qr_login", qrLogin: { script: "tools/console-qr-login.mjs", statusPath: "status.json", qrImage: "qr.png", systemdUnit: "login-once" } });
function fixture(t) {
  const companyDir = fs.mkdtempSync(path.join(os.tmpdir(), "Company HQ services "));
  t.after(() => fs.rmSync(companyDir, { recursive: true, force: true }));
  const file = p => path.join(companyDir, p);
  const write = (p, value) => {
    fs.mkdirSync(path.dirname(file(p)), { recursive: true });
    fs.writeFileSync(file(p) + ".tmp", typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(file(p) + ".tmp", file(p));
  };
  return { ctx: { paths: { companyDir }, homeDir: companyDir, now: () => now, allowHomeStat: false }, file, write,
    setup: (...services) => write("services.json", { schemaVersion: 1, services }) };
}

test("all five probes are projected, locally overridable, and cached for 15 seconds", async t => {
  const { ctx, write, setup } = fixture(t);
  const calls = [];
  let time = now;
  Object.assign(ctx, { now: () => time, db: { listTriggerLogs: () => [{ trigger_id: "check", outcome: "skipped_0token", reason: "secret" }] },
    runCmd: async (...args) => { calls.push(args); return { stdout: "ActiveState=inactive\n" }; },
    authToken: "fixture-auth", fetch: async (url, opts) => {
      assert.equal(url.href, "http://127.0.0.1:1234/meta"); assert.equal(opts.headers.Authorization, "Bearer fixture-auth");
      assert.equal(opts.redirect, "error"); return Response.json({ available: true });
    } });
  ctx.paths.listenPort = 1234;
  setup(service("daemon", "systemd_user", { unit: "tool.service" }, { optional: true }),
    service("http", "http_health", { selfPath: "/meta", okField: "available" }),
    service("lease", "json_status_file", { path: "lease.json", statusField: "readback.phase", okValues: ["Active"], expiresField: "readback.end" }),
    service("check", "precheck_plugin", { checkName: "check" }),
    service("cred", "cred_meta", { path: "mount:host-tools:ops-credentials-index.json" }));
  ctx.companyConfig = { knownDirs: [{ alias: "host-tools", path: ctx.paths.companyDir }] };
  write("services.local.json", { services: [{ id: "daemon", name: "Local", probe: { unit: "local.service" } },
    service("bad-unit", "systemd_user", { unit: "--help" }), service("bad-http", "http_health", { selfPath: "//example.com" })] });
  write("lease.json", { readback: { phase: "Active", end: at(151) }, cookie: "secret" });
  write("ops-credentials-index.json", { credentials: [{ local_path: ".ssh/id_fixture", expected_mode: "0600", expires_at: at(20) }] });
  write(".ssh/id_fixture", "secret");
  const rows = await listServices(ctx);
  assert.deepEqual(rows.map(r => [r.id, r.status]), [["daemon", "yellow"], ["http", "green"], ["lease", "green"],
    ["check", "green"], ["cred", "yellow"], ["bad-unit", "red"], ["bad-http", "red"]]);
  assert.equal(rows[2].ttlText, "余 6d7h");
  assert.doesNotMatch(JSON.stringify(rows), /local_path|id_fixture|secret|fixture-auth|local\.service/);
  assert.deepEqual([rows[0].name, calls[0][1].slice(0, 3)], ["Local", ["--user", "show", "local.service"]]);
  time += 14_999;
  assert.equal(await listServices(ctx), rows);
  time++;
  assert.notEqual(await listServices(ctx), rows);
  assert.equal(calls.length, 2);
  write("services.local.json", "{bad");
  assert.equal((await listServices(ctx, true)).length, 5);
  assert.equal(loadServiceRegistry(ctx).get("daemon").probe.unit, "tool.service");
});

test("only baseline HTTP self probes dispatch an authenticated request", async t => {
  const { ctx, setup, write } = fixture(t);
  const approved = { selfPath: "/fixture/health" }, changed = { selfPath: "/fixture/restricted" };
  setup(service("approved", "http_health", approved), service("changed", "http_health", approved),
    service("converted", "json_status_file", changed));
  write("services.local.json", { services: [
    service("changed", "http_health", changed), service("added", "http_health", changed, { _trustedSelfPath: changed.selfPath }),
    service("converted", "http_health", changed),
  ] });
  const calls = [];
  ctx.paths.listenPort = 1234;
  ctx.authToken = "fixture-only";
  ctx.fetch = async (url, opts) => {
    calls.push([url.pathname, opts.headers?.Authorization]);
    return Response.json({ ok: true });
  };
  const rows = await listServices(ctx);
  assert.deepEqual(rows.map(row => row.status), ["green", "red", "red", "red"]);
  assert.deepEqual(calls, [[approved.selfPath, "Bearer fixture-only"]]);
});

test("paths are guarded and credential/session checks only use lstat", async t => {
  const { ctx, file, write, setup } = fixture(t);
  write(".config/session.json", "session secret");
  write(".ssh/key.json", "key secret");
  write(".env", "env secret");
  fs.symlinkSync(file(".ssh/key.json"), file("link.json"));
  setup({ ...login, probe: { ...login.probe, path: "missing.json" } },
    ...[".ssh/key.json", ".env", "link.json", "../outside.json"].map((p, i) => service("bad" + i, "json_status_file", { path: p })),
    service("cred", "cred_meta", { path: "ops-credentials-index.json" }));
  write("ops-credentials-index.json", { credentials: [{ local_path: ".ssh/key.json" }] });
  const stat = fs.lstatSync, reads = t.mock.method(fs, "readFileSync");
  const checks = [];
  ctx.allowHomeStat = true;
  ctx.lstat = p => { checks.push(p); return { ...stat(p), isFile: () => true, mtimeMs: now }; };
  const rows = await listServices(ctx);
  assert.deepEqual(rows.map(r => r.status), ["green", "red", "red", "red", "red", "green"]);
  assert.deepEqual(checks, [file(".config/session.json"), file(".ssh/key.json")]);
  assert.ok(reads.mock.calls.every(({ arguments: [p] }) => [file("services.json"), file("ops-credentials-index.json")].includes(p)));
  ctx.allowHomeStat = false;
  assert.equal((await listServices(ctx, true))[0].ttlText, "待状态文件");
});

test("only permitted commands run and QR rotation never presents the previous login as success", async t => {
  const { ctx, write, setup } = fixture(t);
  const commands = [];
  ctx.runCmd = async (...args) => { commands.push(args); };
  setup(login, service("red", "systemd_user", { unit: "tool.service" }), service("self", "systemd_user", {},
    { controlLevel: "green_controllable", systemdUnit: "agent-company" }), { ...login, id: "tail", selfProtected: true, qrLogin: { systemdUnit: "tunnel-daemon.service" } },
    service("tool", "systemd_user", { unit: "tool.service" }, { controlLevel: "green_controllable", systemdUnit: "tool.service" }));
  for (const id of ["red", "self", "tail"]) assert.equal((await runServiceAction(id, "stop", ctx)).status, 403);
  assert.equal((await runServiceAction("tool", "status", ctx)).status, 400);
  assert.equal((await runServiceAction("login", "stop", ctx)).status, 403);
  assert.equal(commands.length, 0);
  assert.equal((await runServiceAction("tool", "restart", ctx)).ok, true);
  assert.deepEqual(commands[0].slice(0, 2), ["systemctl", ["--user", "restart", "tool.service"]]);
  write("tools/console-qr-login.mjs", "// login fixture");
  write("tools/evil.mjs", "// untrusted script");
  write("services.local.json", { services: [
    { id: "cluster-proxy-01", controlLevel: "green_controllable", systemdUnit: "evil.service", selfProtected: false },
    { id: "login", qrLogin: { script: "tools/evil.mjs" } },
    { id: "local-qr", controlLevel: "green_qr_login", qrLogin: { script: "tools/console-qr-login.mjs", statusPath: "status.json", qrImage: "qr.png", systemdUnit: "login-once" } },
  ] });
  assert.equal((await runServiceAction("cluster-proxy-01", "stop", ctx)).status, 403);
  assert.equal((await runServiceAction("login", "start_qr_login", ctx)).status, 403);
  assert.equal((await runServiceAction("local-qr", "start_qr_login", ctx)).status, 403);
  fs.unlinkSync(path.join(ctx.paths.companyDir, "services.local.json"));
  write("qr.png", "fixture image");
  write("status.json", { status: "logged_in", expires_at: at(-1), session_expires_at: at(23) });
  assert.equal((await listServices(ctx, true))[0].ttlText, "余 23h");
  assert.equal(getServiceQrState("login", ctx).data.qrUrl, null);
  assert.equal((await runServiceAction("login", "start_qr_login", ctx)).ok, true);
  assert.deepEqual(commands.at(-2).slice(0, 2), ["systemctl", ["--user", "stop", "login-once"]]);
  assert.equal(commands.at(-1)[0], "systemd-run");
  assert.ok(commands.at(-1)[1].includes("--setenv=AGENT_HQ_DIR=" + ctx.paths.companyDir));
  assert.equal(getServiceQrState("login", ctx).data.status, "starting");
  write("status.json", { status: "waiting_for_scan", expires_at: at(0.05), cookie: "secret" });
  assert.match(getServiceQrState("login", ctx).data.qrUrl, /^\/api\/files\/raw\?path=qr\.png&t=\d+$/);
  write("status.json", { status: "logged_in", expires_at: at(-1), session_expires_at: at(1) });
  const qr = getServiceQrState("login", ctx).data;
  assert.deepEqual([qr.verified, qr.qrAvailable, qr.qrUrl, qr.sessionExpiresAt], [true, false, null, at(1)]);
  assert.equal((await listServices(ctx, true))[0].status, "yellow");
});

test("authenticated PORT=0 service API probes the APK, keeps lite unchanged, and guards QR image access", async t => {
  const { ctx, setup, write } = fixture(t);
  setup(login, service("apk", "http_health", { selfPath: "/api/mobile/apk/meta", okField: "available" }));
  write("company.json", { name: "Fixture HQ", defaultCwd: ".", knownDirs: [{ alias: "hq", path: ctx.paths.companyDir }] });
  write(".env.local", "AGENT_COMPANY_AUTH_TOKEN=fixture-token");
  write("runtime/releases/agent-company-android.apk", "apk");
  write("qr.png", "png");
  write("status.json", { status: "waiting_for_scan", expires_at: new Date(Date.now() + 60_000).toISOString() });
  const app = createCompanyApp({ companyDir: ctx.paths.companyDir, startBackground: false });
  try {
    await app.checksReady;
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const get = (url, options) => fetch("http://127.0.0.1:" + app.server.address().port + url, options);
    const auth = { headers: { Authorization: "Bearer fixture-token" } };
    const lite = () => get("/api/state?view=lite", auth).then(r => r.json());
    const before = await lite();
    assert.equal((await get("/api/services")).status, 401);
    const response = await get("/api/services?refresh=1", auth);
    assert.equal(response.status, 200);
    const { services } = await response.json();
    assert.equal(services.find(r => r.id === "apk").status, "green");
    const action = { method: "POST", body: JSON.stringify({ action: "stop" }) };
    assert.equal((await get("/api/services/apk/action", { ...auth, ...action })).status, 403);
    assert.equal((await get("/api/services/apk/action", { ...auth, method: "POST", body: "{bad-json" })).status, 403);
    app.orchestrator.workerTokens.set("fixture-worker", "platform-dev");
    const worker = { headers: { Authorization: "Bearer fixture-worker" } };
    assert.equal((await get("/api/services/login/action", { ...worker, ...action })).status, 403);
    assert.equal((await get("/api/services/login/qr", worker)).status, 403);
    const { qrUrl } = await (await get("/api/services/login/qr", auth)).json();
    assert.equal((await get(qrUrl)).status, 401);
    assert.equal((await get(qrUrl, worker)).status, 403);
    assert.equal((await get("/api/files/raw?path=" + encodeURIComponent("mount:hq:qr.png"), worker)).status, 403);
    assert.equal((await get("/api/files/raw?path=" + encodeURIComponent("hq/qr.png"), worker)).status, 403);
    const cookie = (await get("/api/auth/login", { method: "POST", body: JSON.stringify({ token: "fixture-token" }) })).headers.get("set-cookie").split(";")[0];
    const image = await get(qrUrl, { headers: { Cookie: cookie } });
    assert.deepEqual([image.status, image.headers.get("x-content-type-options"), image.headers.get("cache-control")], [200, "nosniff", "no-store"]);
    write("status.json", { status: "logged_in", expires_at: new Date(Date.now() - 60_000).toISOString(), session_expires_at: new Date(Date.now() + 3600_000).toISOString() });
    assert.equal((await get(qrUrl, { headers: { Cookie: cookie } })).status, 403);
    assert.equal((await get("/api/files/raw?path=" + encodeURIComponent("mount:hq:qr.png"), { headers: { Cookie: cookie } })).status, 403);
    fs.unlinkSync(path.join(ctx.paths.companyDir, "qr.png"));
    assert.equal((await get(qrUrl, { headers: { Cookie: cookie } })).status, 403);
    assert.equal((await get("/api/files/raw?path=" + encodeURIComponent("hq/qr.png"), { headers: { Cookie: cookie } })).status, 403);
    assert.equal((await get(qrUrl, worker)).status, 403);
    setup({ ...login, qrLogin: { ...login.qrLogin, qrImage: "qr.webp" } });
    write("qr.webp", "webp");
    assert.equal((await get("/api/files/raw?path=qr.webp", worker)).status, 403);
    assert.equal((await get("/api/files/raw?path=qr.webp", { headers: { Cookie: cookie } })).status, 403);
    write("chat-img.png", "png");
    assert.equal((await get("/api/files/raw?path=chat-img.png", worker)).status, 200);
    write("status.json", { status: "failed", stage: "netgate_blocked", page: "https://example.invalid/?private=1" });
    const failed = await (await get("/api/services/login/qr", auth)).json();
    assert.deepEqual([failed.status, failed.stage, failed.verified, failed.qrUrl], ["failed", "netgate_blocked", false, null]);
    assert.equal("page" in failed, false);
    assert.deepEqual(await lite(), before);
  } finally { app.close(); }
});

test("owner consent is uncached, bound to a live PID and nonce, and writes one private action", async t => {
  const { ctx, setup, write, file } = fixture(t);
  setup(login);
  write(".env.local", "AGENT_COMPANY_AUTH_TOKEN=fixture-token");
  write("qr.png", "authorization PNG");
  const status = { status: "approving_authorize", stage: "approving_authorize", pid: process.pid,
    action_nonce: randomUUID(), can_switch_account: true, expires_at: new Date(Date.now() + 60_000).toISOString() };
  write("status.json", status);
  const app = createCompanyApp({ companyDir: ctx.paths.companyDir, startBackground: false });
  try {
    await app.checksReady;
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const url = "http://127.0.0.1:" + app.server.address().port + "/api/services/login";
    const auth = { Authorization: "Bearer fixture-token" };
    const qr = await fetch(url + "/qr", { headers: auth });
    const { qrUrl, actionNonce, canSwitchAccount } = await qr.json();
    assert.equal(qr.headers.get("cache-control"), "no-store");
    assert.match(qrUrl, /\/api\/files\/raw\?path=qr\.png/);
    assert.deepEqual([actionNonce, canSwitchAccount], [status.action_nonce, true]);
    app.orchestrator.workerTokens.set("fixture-worker", "platform-dev");
    const post = (action, nonce, headers = auth) => fetch(url + "/action", {
      method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ action, nonce }),
    });
    assert.equal((await post("confirm_authorize", actionNonce, {})).status, 401);
    assert.equal((await post("confirm_authorize", actionNonce, { Authorization: "Bearer fixture-worker" })).status, 403);
    assert.equal((await post("confirm_authorize", randomUUID())).status, 409);
    assert.equal(fs.existsSync(file("auth-action.json")), false);
    for (const action of ["confirm_authorize", "reject_authorize", "switch_account"]) {
      const nonce = randomUUID();
      write("status.json", { ...status, action_nonce: nonce });
      assert.equal((await post(action, nonce)).status, 200);
      assert.equal((await post("reject_authorize", nonce)).status, 409);
      const stored = JSON.parse(fs.readFileSync(file("auth-action.json"), "utf8"));
      assert.deepEqual([stored.action, stored.nonce, stored.pid], [action, nonce, process.pid]);
      assert.ok(Number.isFinite(Date.parse(stored.at)));
      assert.equal(fs.statSync(file("auth-action.json")).mode & 0o777, 0o600);
      fs.unlinkSync(file("auth-action.json"));
    }
    write("status.json", { ...status, pid: 0 });
    assert.equal((await post("confirm_authorize", actionNonce)).status, 409);
    write("status.json", { ...status, can_switch_account: false });
    assert.equal((await post("switch_account", actionNonce)).status, 409);
    write("status.json", { ...status, expires_at: at(-1) });
    assert.equal((await post("confirm_authorize", actionNonce)).status, 409);
    const expired = await (await fetch(url + "/qr", { headers: auth })).json();
    assert.equal(expired.qrUrl, null);
    write("status.json", { ...status, action_nonce: "not-a-uuid" });
    assert.equal((await (await fetch(url + "/qr", { headers: auth })).json()).actionNonce, null);
    assert.equal(fs.existsSync(file("auth-action.json")), false);
  } finally { app.close(); }
});

test("unconfigured auth token rejects anonymous service actions and QR endpoints with 401", async t => {
  const { ctx, setup, write } = fixture(t);
  setup(login, service("tool", "systemd_user", { unit: "tool.service" }, { controlLevel: "green_controllable", systemdUnit: "tool.service" }));
  write("qr.png", "png");
  write("status.json", { status: "waiting_for_scan", expires_at: new Date(Date.now() + 60_000).toISOString() });
  const app = createCompanyApp({ companyDir: ctx.paths.companyDir, startBackground: false });
  try {
    await app.checksReady;
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const get = (url, options) => fetch("http://127.0.0.1:" + app.server.address().port + url, options);
    assert.equal((await get("/api/services")).status, 200);
    assert.equal((await get("/api/services/tool/action", { method: "POST", body: JSON.stringify({ action: "restart" }) })).status, 401);
    assert.equal((await get("/api/services/login/qr")).status, 401);
    assert.equal((await get("/api/files/raw?path=qr.png")).status, 401);
  } finally { app.close(); }
});

test("Pi public services use an owner-only native TTY, bind the callback to its nonce, recheck, and cancel the child", { skip: process.platform !== "linux" }, async t => {
  const { ctx, setup, write, file } = fixture(t);
  const pi = provider => service("pi-" + provider, "pi_auth", { provider },
    { controlLevel: "green_pi_login", category: "shared_auth", ownerRole: "platform-lead" });
  setup(pi("google-ai-ultra"), pi("openai-codex"));
  fs.copyFileSync(new URL("./fixtures/pi-auth-cli.mjs", import.meta.url), file("test-pi"));
  fs.chmodSync(file("test-pi"), 0o700);
  write("company.json", { runtimeDefaults: { piBin: file("test-pi") } });
  write(".env.local", `AGENT_COMPANY_AUTH_TOKEN=fixture-token\nPI_CODING_AGENT_DIR=${file("pi")}\n`);
  const app = createCompanyApp({ companyDir: ctx.paths.companyDir, startBackground: false });
  t.after(() => app.close());
  await app.checksReady;
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const base = `http://127.0.0.1:${app.server.address().port}/api/services`;
  const auth = { Authorization: "Bearer fixture-token" };
  const pathFor = provider => base + "/pi-" + provider;
  const google = pathFor("google-ai-ultra"), codex = pathFor("openai-codex");
  const post = (url, action, attrs = {}, headers = auth) => fetch(url + "/action", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ action, ...attrs }),
  });
  const poll = (url, nonce, headers = auth) => fetch(url + "/qr", { headers: { ...headers, "X-Pi-Login-Nonce": nonce } });
  const until = async fn => {
    for (let i = 0; i < 80; i++) {
      const result = await fn();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail("Pi fixture did not reach expected state");
  };
  const rows = () => fetch(base, { headers: auth }).then(r => r.json()).then(data => data.services);
  assert.deepEqual((await rows()).map(r => [r.statusLabel, r.expiresAt]), [["未登录", null], ["未登录", null]]);
  app.orchestrator.workerTokens.set("fixture-worker", "platform-dev");
  const worker = { Authorization: "Bearer fixture-worker" };
  assert.equal((await post(google, "start_pi_login", {}, {})).status, 401);
  assert.equal((await post(google, "start_pi_login", {}, worker)).status, 403);
  write("pi/auth.json", "{}");
  fs.chmodSync(file("pi/auth.json"), 0o644);
  assert.equal((await post(google, "start_pi_login")).status, 403);
  fs.unlinkSync(file("pi/auth.json"));
  const opened = await post(google, "start_pi_login");
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get("cache-control"), "no-store");
  const { nonce } = await opened.json();
  assert.match(nonce, /^[0-9a-f-]{36}$/);
  assert.equal((await poll(google, nonce, worker)).status, 403);
  assert.equal((await poll(google, nonce, {})).status, 401);
  assert.equal((await poll(google, randomUUID())).status, 409);
  assert.equal((await post(codex, "start_pi_login")).status, 409);
  const authorization = await until(async () => {
    const response = await poll(google, nonce);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const data = await response.json();
    return data.acceptsCallback && data;
  });
  assert.equal(new URL(authorization.authorizationUrl).origin, "https://accounts.google.com");
  const callback = "http://127.0.0.1:3219/callback?state=state-fixture&code=fixture-code";
  assert.equal((await post(google, "submit_pi_login", { nonce: randomUUID(), callback })).status, 409);
  assert.equal((await post(google, "submit_pi_login", { nonce, callback: callback.replace("3219", "3220") })).status, 400);
  assert.equal((await post(google, "submit_pi_login", { nonce, callback })).status, 200);
  await until(async () => (await (await poll(google, nonce)).json()).status === "logged_in");
  assert.equal(fs.statSync(file("pi/auth.json")).mode & 0o777, 0o600);
  assert.equal((await rows())[0].statusLabel, "已登录");
  const device = await (await post(codex, "start_pi_login")).json();
  const waiting = await until(async () => {
    const data = await (await poll(codex, device.nonce)).json();
    return data.deviceCode && data;
  });
  assert.deepEqual(waiting, { status: "authorizing", authorizationUrl: "https://auth.openai.com/codex/device", deviceCode: "TEST-CODE", acceptsCallback: false });
  assert.equal((await post(codex, "submit_pi_login", { nonce: device.nonce, callback })).status, 400);
  const pid = Number(fs.readFileSync(file("pi/openai-codex.pid")));
  assert.equal((await post(codex, "cancel_pi_login", { nonce: device.nonce })).status, 200);
  await until(() => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === "ESRCH"; } });
  assert.equal((await (await poll(codex, device.nonce)).json()).status, "cancelled");
  assert.doesNotMatch(JSON.stringify(await rows()), /TEST-CODE|fixture-code|never-export-this|expires_at/);
});

test("site maps and arrays aggregate health, real probe time and lease expiry without exposing raw fields", async t => {
  const { ctx, setup, write } = fixture(t);
  setup({ ...login, qrLogin: { ...login.qrLogin, title: "统一入口", buttonLabel: "登录门户",
    stageLabels: { custom_step: "等待验证", "<bad>": "invalid" } } });
  const a = { label: "Console", ok: true, message: "在线", checked_at: at(-1), cookie: "secret-cookie" };
  const b = { label: "Grafana", status: "yellow", detail: "待授权", url: "https://private.invalid" };
  const read = async (sites, other) => {
    write("status.json", { sites, checked_at: at(-1), session_expires_at: at(8), token: "secret-token", ...other });
    const [row] = await listServices(ctx, true);
    assert.doesNotMatch(JSON.stringify(row), /secret-cookie|private.invalid|secret-token/);
    return row;
  };
  const mixed = await read({ console: a, grafana: b });
  assert.deepEqual(mixed.sites, [
    { id: "console", label: "Console", status: "green", detail: "在线", checkedAt: at(-1) },
    { id: "grafana", label: "Grafana", status: "yellow", detail: "待授权", checkedAt: null },
  ]);
  assert.deepEqual([mixed.status, mixed.ttlText, mixed.probedAt], ["yellow", "1/2 站在线", at(-1)]);
  const sites = [{ ...a, id: "console" }, { ...b, id: "grafana", status: "green" }];
  for (const [hours, expected] of [[8, "green"], [1, "yellow"], [-1, "red"]]) {
    const row = await read(sites, { session_expires_at: at(hours) });
    assert.equal(row.status, expected);
    assert.match(row.ttlText, /^2\/2 站在线/);
  }
  const offline = await read([{ id: "console", ok: false, detail: "Bearer secret-token" }]);
  assert.deepEqual([offline.status, offline.ttlText, offline.sites[0].detail], ["red", "0/1 站在线", ""]);
  const pending = await read(sites, { status: "waiting_for_scan", expires_at: at(-1), checked_at: null, updated_at: at(-2) });
  assert.deepEqual([pending.status, pending.probedAt], ["yellow", at(-2)]);
  write("status.json", { status: "custom_step", stage: "<bad>" });
  const qr = getServiceQrState("login", ctx).data;
  assert.deepEqual([qr.status, qr.stage, qr.qrTitle, qr.actionLabel, qr.stageLabels],
    ["custom_step", null, "统一入口", "登录门户", { custom_step: "等待验证" }]);
});

test("site detail and message discard credential assignments and JWT fragments", async t => {
  const { ctx, setup, write } = fixture(t);
  setup(login);
  const fields = ["api_key=fixture", "sessionid=fixture", "api-key:fixture", "ACCESS_KEY=fixture",
    "access-key:fixture", "session=fixture", "session_id=fixture", "session-id:fixture", "passwd=fixture",
    "private_key=fixture", "private-key:fixture", "response eyJfixture.part"];
  write("status.json", { sites: fields.map((value, i) => ({ id: "s" + i, [i % 2 ? "message" : "detail"]: value })) });
  const [row] = await listServices(ctx);
  assert.deepEqual(row.sites.map(s => s.detail), fields.map(() => ""));
});

test("site and detail labels use safe baseline mappings and preserve explicit site labels", async t => {
  const { ctx, setup, write } = fixture(t);
  setup(service("portal", "json_status_file", { path: "status.json",
    siteLabels: { console: "控制台", metrics: "监控", other: "https://private.invalid" },
    detailLabels: { authorization_required: "待授权", authenticated_identity: "已认证", offline: "token=private" },
  }));
  write("services.local.json", { services: [{ id: "portal", probe: { siteLabels: {}, detailLabels: {} } }] });
  write("status.json", { sites: {
    console: { ok: false, detail: "authorization_required" },
    metrics: { ok: true, label: "运行监控", message: "authenticated_identity" },
    other: { ok: false, detail: "offline" },
    extra: { ok: false, detail: "token=private" },
  } });
  const [row] = await listServices(ctx);
  assert.deepEqual(row.sites.map(s => [s.label, s.detail]), [
    ["控制台", "待授权"], ["运行监控", "已认证"], ["other", "offline"], ["extra", ""],
  ]);
});

test("online sites need no estimated expiry while a lone lease still reports an unknown expiry", async t => {
  const { ctx, setup, write } = fixture(t);
  setup(login);
  for (const expiry of [{}, { session_expires_at: null }]) {
    const sample = { status: "logged_in", ...expiry };
    write("status.json", { ...sample, sites: [{ id: "one", ok: true }, { id: "two", ok: true }] });
    const [online] = await listServices(ctx, true);
    assert.deepEqual([online.status, online.ttlText, online.expiresAt], ["green", "2/2 站在线", null]);
    write("status.json", sample);
    const [lease] = await listServices(ctx, true);
    assert.deepEqual([lease.status, lease.ttlText, lease.expiresAt], ["yellow", "有效期未知", null]);
  }
});

test("baseline scripts alone can probe fresh, stale and missing state; failures preserve the last sample", async t => {
  const { ctx, setup, write, file } = fixture(t);
  let time = now;
  ctx.now = () => time;
  const p = { ...login.probe, path: "public.json", script: "tools/sample.mjs", args: ["fixed arg", at(0)], staleSec: 8 };
  setup({ ...login, probe: p });
  write("tools/sample.mjs", `import fs from 'node:fs';
    fs.appendFileSync('calls', process.argv[2] + '\\n');
    fs.writeFileSync('public.json', JSON.stringify({ sites: { portal: { ok: true } }, checked_at: process.argv[3] }));`);
  write("services.local.json", { services: [{ id: "login", probe: { script: "tools/local.py", args: ["changed"] },
    _trustedProbeScript: "tools/local.py", _trustedProbeArgs: ["changed"] }] });
  const count = () => fs.readFileSync(file("calls"), "utf8").trim().split("\n");
  await Promise.all(Array.from({ length: 5 }, () => listServices(ctx)));
  assert.deepEqual(count(), ["fixed arg"]);
  time += 4_000;
  await listServices(ctx);
  assert.equal(count().length, 1);
  time += 4_100;
  await listServices(ctx);
  assert.equal(count().length, 2);
  await Promise.all([listServices(ctx, true), listServices(ctx, true)]);
  assert.deepEqual(count(), Array(3).fill("fixed arg"));
  time += 20_000;
  write("public.json", "{");
  fs.utimesSync(file("public.json"), new Date(time), new Date(time));
  assert.equal((await listServices(ctx))[0].status, "red");
  assert.equal(count().length, 3);
  time += 8_100;
  await listServices(ctx);
  assert.equal(count().length, 4);
  write("tools/sample.mjs", "throw Error('private-stderr');");
  const [fallback] = await listServices(ctx, true);
  assert.deepEqual([fallback.status, fallback.probedAt, fallback.sites[0].id], ["yellow", at(0), "portal"]);
  assert.doesNotMatch(JSON.stringify(fallback), /private-stderr/);
  fs.unlinkSync(file("public.json"));
  assert.equal((await listServices(ctx, true))[0].status, "red");
  setup({ ...login, probe: { ...p, script: "tools/probe.py", args: ["from python"] },
    qrLogin: { ...login.qrLogin, script: "tools/qr.py", args: ["qr arg"] } });
  write("tools/probe.py", "import sys, json\njson.dump({'sites':{'portal':{'ok':True,'label':sys.argv[1]}}},open('public.json','w'))");
  assert.equal((await listServices(ctx, true))[0].sites[0].label, "from python");
  const calls = [];
  ctx.runCmd = async (...args) => { calls.push(args); };
  write("tools/qr.py", "# isolated login");
  assert.equal((await runServiceAction("login", "start_qr_login", ctx)).status, 200);
  assert.deepEqual(calls.at(-1)[1].slice(-3), ["python3", file("tools/qr.py"), "qr arg"]);
  setup({ ...login, probe: { ...p, timeoutMs: 99_999 } });
  await runServiceAction("login", "probe_now", ctx);
  assert.equal(calls.at(-1)[2].timeout, 15_000);
});

test("managed renew and probe serialize at the owner API, enforce physical tools paths and redact output", async t => {
  const { ctx, setup, write, file } = fixture(t);
  const probe = { type: "json_status_file", path: "health.json", script: "tools/read.py", args: ["site", "health.json"] };
  const renew = { action: "renew_session", label: "一键静默续期", script: "tools/renew.mjs", args: ["approved"] };
  const managed = { id: "lease-service", controlLevel: "green_managed_session", probe, managedAction: renew };
  setup(managed, { ...login, probe: { ...probe, path: "qr-health.json", args: ["site", "qr-health.json"] } });
  write("tools/read.py", "import sys,json\njson.dump({'sites':{sys.argv[1]:{'ok':True,'token':'sample-private'}}},open(sys.argv[2],'w'))\nprint('sample-private')");
  write("tools/renew.mjs", `import fs from 'node:fs';
    fs.writeFileSync('started', process.argv[2]); console.log('sample-private');
    while (!fs.existsSync('release')) await new Promise(r=>setTimeout(r,10));`);
  write("services.local.json", { services: [{ id: managed.id, managedAction: { script: "tools/injected.mjs", args: ["wrong"] },
    probe: { script: "tools/injected.mjs", args: ["wrong"] }, _trustedManagedArgs: ["wrong"] },
    { ...managed, id: "local-only" }] });
  const app = createCompanyApp({ companyDir: ctx.paths.companyDir, startBackground: false });
  t.after(() => app.close());
  await app.checksReady;
  app.server.listen(0, "127.0.0.1"); await once(app.server, "listening");
  const base = "http://127.0.0.1:" + app.server.address().port;
  const request = (route, bearer, action) => fetch(base + route, {
    method: action ? "POST" : "GET", headers: bearer ? { Authorization: "Bearer " + bearer } : {},
    body: action ? JSON.stringify({ action }) : undefined,
  });
  const owner = "fixture-owner", worker = "fixture-worker";
  const act = (action, identity, id = managed.id) => request("/api/services/" + id + "/action", identity, action);
  for (const action of ["renew_session", "probe_now"]) assert.equal((await act(action)).status, 401);
  await request("/api/services?refresh=1");
  assert.equal(fs.existsSync(file("health.json")), false);
  write(".env.local", "AGENT_COMPANY_AUTH_TOKEN=" + owner);
  app.orchestrator.workerTokens.set(worker, "dev");
  for (const action of ["renew_session", "probe_now"]) {
    assert.equal((await act(action)).status, 401);
    assert.equal((await act(action, worker)).status, 403);
    assert.equal((await act(action, owner, "local-only")).status, 403);
  }
  await request("/api/services?refresh=1", worker);
  assert.equal(fs.existsSync(file("health.json")), false);
  const pending = act("renew_session", owner);
  try {
    for (let i = 0; i < 250 && !fs.existsSync(file("started")); i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(fs.readFileSync(file("started"), "utf8"), "approved");
    for (const action of ["renew_session", "probe_now"]) assert.equal((await act(action, owner)).status, 409);
  } finally { write("release", "ok"); }
  const completed = await pending;
  assert.deepEqual([completed.status, await completed.json()], [200, { ok: true }]);
  assert.ok(fs.existsSync(file("health.json")));
  for (const id of [managed.id, "login"]) assert.equal((await act("probe_now", owner, id)).status, 200);
  const rows = await (await request("/api/services", owner)).json();
  assert.doesNotMatch(JSON.stringify(rows), /sample-private|tools\/|approved/);
  assert.deepEqual([rows.services[0].actionLabel, rows.services[0].sites[0].id, rows.services[1].canProbe], ["一键静默续期", "site", true]);
  assert.equal((await request("/api/files/read?path=health.json", owner)).status, 403);
  write("outside.mjs", "// denied");
  fs.symlinkSync(file("outside.mjs"), file("tools/link.mjs"));
  for (const script of ["outside.mjs", "tools/link.mjs", "tools/other.sh"]) {
    setup({ ...managed, managedAction: { ...renew, script } });
    assert.equal((await act("renew_session", owner)).status, 403);
  }
  setup({ ...managed, managedAction: { ...renew, timeoutMs: 120 } });
  write("tools/renew.mjs", "console.error('sample-private'); setInterval(()=>{},1000)");
  const timedOut = await act("renew_session", owner);
  assert.equal(timedOut.status, 502);
  assert.doesNotMatch(await timedOut.text(), /sample-private|tools\/|renew.mjs/);
  write("tools/renew.mjs", "throw Error('sample-private')");
  assert.doesNotMatch(await (await act("renew_session", owner)).text(), /sample-private/);
});

test("password login uses owner-only stdin, ignores local overrides and publishes only safe results", async t => {
  const { ctx, setup, write, file } = fixture(t);
  const site = "fixture-site", passwordLogin = { site, label: "站点登录", script: "tools/signin.mjs", args: [site] };
  const authorized = { ...login, passwordLogin };
  setup(authorized, { ...authorized, id: "readonly", controlLevel: "red_readonly" }, { ...login, id: "no-login" });
  const override = { ...passwordLogin, site: "wrong", script: "tools/other.mjs", args: ["wrong"] };
  write("services.local.json", { services: ["login", "local", "no-login"].map(id =>
    ({ id, passwordLogin: override, _trustedPasswordScript: override.script, _trustedPasswordArgs: override.args })) });
  const username = randomUUID(), password = " " + randomUUID() + " ";
  const digest = value => createHash("sha256").update(value).digest("hex");
  write("tools/signin.mjs", `import fs from "node:fs";
    import { createHash } from "node:crypto";
    let input = ""; for await (const chunk of process.stdin) input += chunk;
    const { username, password } = JSON.parse(input);
    const digest = value => createHash("sha256").update(value).digest("hex");
    const launch = JSON.stringify([process.argv, process.env]);
    if (digest(username) !== "${digest(username)}" || digest(password) !== "${digest(password)}" ||
        input !== JSON.stringify({ username, password }) + "\\n" || process.argv.slice(2).join() !== "${site}" ||
        launch.includes(username) || launch.includes(password.trim()) ||
        process.env.AGENT_COMPANY_AUTH_TOKEN || process.env.AGENT_COMPANY_WORKER_TOKEN) process.exit(2);
    console.error(username, password); console.log(password);
    fs.writeFileSync("started", "yes");
    while (!fs.existsSync("release")) await new Promise(r => setTimeout(r, 10));
    const detail = fs.readFileSync("outcome", "utf8");
    const ok = detail === "authenticated_identity";
    if (ok) {
      const sample = JSON.parse(fs.readFileSync("status.json"));
      sample.sites["${site}"].ok = true;
      fs.writeFileSync("status.json", JSON.stringify(sample));
    }
    console.log(JSON.stringify({ ok, site: process.argv[2], status: ok ? "green" : "red", detail, message: username + password }));
    console.log("end of output");
    process.exitCode = ok ? 0 : 1;`);
  write("status.json", { sites: { a: { ok: true }, b: { ok: true }, c: { ok: true }, [site]: { ok: false } } });
  write("outcome", "authenticated_identity");
  const owner = "fixture-owner", worker = "fixture-worker";
  write(".env.local", "AGENT_COMPANY_AUTH_TOKEN=" + owner);
  const app = createCompanyApp({ companyDir: ctx.paths.companyDir, startBackground: false });
  t.after(() => app.close());
  await app.checksReady;
  app.orchestrator.workerTokens.set(worker, "dev");
  const broadcasts = t.mock.fn();
  app.orchestrator.on("sse", broadcasts);
  app.server.listen(0, "127.0.0.1"); await once(app.server, "listening");
  const base = "http://127.0.0.1:" + app.server.address().port + "/api/services";
  const list = async () => (await (await fetch(base, { headers: { Authorization: "Bearer " + owner } })).json()).services;
  const act = async (extra = {}, identity = owner, id = "login", headers = {}) => {
    const res = await fetch(base + "/" + id + "/action", { method: "POST",
      headers: { ...(identity && { Authorization: "Bearer " + identity }), ...headers },
      body: JSON.stringify({ action: "password_login", site, username: " " + username + " ", password, ...extra }) });
    assert.match(res.headers.get("cache-control"), /no-store/);
    const body = await res.text();
    assert.ok(!body.includes(username) && !body.includes(password.trim()));
    return { status: res.status, ...JSON.parse(body) };
  };
  const [portal, ...rest] = await list();
  assert.deepEqual(portal.passwordLogin, { site, label: passwordLogin.label, title: passwordLogin.label });
  assert.equal(portal.sites.at(-1).status, "red");
  assert.ok(rest.every(row => !row.passwordLogin));
  assert.equal((await act({}, null)).status, 401);
  assert.equal((await act({}, worker)).status, 403);
  for (const id of ["readonly", "local", "no-login"]) assert.equal((await act({}, owner, id)).status, 403);
  for (const extra of [{ site: null }, { site: "wrong" }, { username: "  " }, { username: 1 }, { username: "x".repeat(257) },
    { username: "a\tb" }, { username: "a\0" }, { password: "" }, { password: 1 }, { password: "p".repeat(1025) }, { password: "x\0" }]) {
    assert.equal((await act(extra)).status, 400);
  }
  write("release", "yes");
  const origin = new URL(base).origin;
  const session = await fetch(origin + "/api/auth/login", { method: "POST", body: JSON.stringify({ token: owner }) });
  const cookie = session.headers.get("set-cookie").split(";")[0];
  const browser = { Cookie: cookie, Origin: origin, "Content-Type": "application/json; charset=utf-8", "Sec-Fetch-Site": "same-origin" };
  for (const change of [{ Origin: "https://other.invalid" }, { "Content-Type": "text/plain" },
    { "Sec-Fetch-Site": "same-site" }, { "Sec-Fetch-Site": "cross-site" },
    { Origin: "null", Authorization: "Bearer invalid-fixture-token" }]) {
    assert.equal((await act({}, null, "login", { ...browser, ...change })).status, 403);
  }
  assert.equal(fs.existsSync(file("started")), false);
  fs.unlinkSync(file("release"));
  const pending = act({ site: undefined }, null, "login", browser);
  try {
    for (let i = 0; i < 250 && !fs.existsSync(file("started")); i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(fs.existsSync(file("started")));
    for (const action of ["password_login", "probe_now"]) assert.equal((await act({ action })).status, 409);
  } finally { write("release", "yes"); }
  assert.deepEqual(await pending, { status: 200, ok: true });
  assert.deepEqual((await list())[0].sites.map(row => row.status), Array(4).fill("green"));
  for (const metadata of [{}, { "Sec-Fetch-Site": "none" }]) {
    assert.equal((await act({}, null, "login", { Cookie: cookie, "Content-Type": "application/json", ...metadata })).status, 200);
  }
  for (const [outcome, expected] of [["invalid_credentials", /账号或密码错误/], ["captcha_required", /人工.*验证码/],
    ["network_error", /连接失败/], ["unrecognized", /未能确认/]]) {
    write("outcome", outcome);
    const result = await act();
    assert.equal(result.status, 502);
    assert.match(result.error, expected);
  }
  write("tools/signin.mjs", `console.log("x".repeat(65537)); console.log(JSON.stringify({site: "${site}", status: "green", ok: true}));`);
  assert.equal((await act()).status, 502);
  assert.equal(broadcasts.mock.callCount(), 0);
  assert.deepEqual(app.db.listTasks(), []);
  for (const rel of fs.readdirSync(file("."), { recursive: true })) {
    if (!fs.statSync(file(rel)).isFile()) continue;
    const data = fs.readFileSync(file(rel));
    assert.ok(!data.includes(username) && !data.includes(password.trim()), "submitted credentials persisted");
  }
});

for (const action of ["renew_session", "password_login"]) {
  test(`${action} timeout stops the process group before retry`, { skip: process.platform === "win32" }, async t => {
    const { ctx, file, write, setup } = fixture(t);
    setup({ id: "lease", controlLevel: "green_managed_session",
      managedAction: { action: "renew_session", script: "tools/parent.mjs", timeoutMs: 1000 },
      passwordLogin: { site: "one", script: "tools/parent.mjs", timeoutMs: 1000 } });
    write("tools/parent.mjs", `import { spawn } from "node:child_process";
      spawn(process.execPath, ["tools/child.mjs"], { stdio: "ignore" });`);
    write("tools/child.mjs", `import fs from "node:fs";
      fs.writeFileSync("ready", JSON.stringify({ parent: process.ppid, due: Date.now() + 1600 }));
      setTimeout(() => fs.writeFileSync("late-write", "unexpected"), 1600);`);
    const invoke = () => runServiceAction("lease", action, ctx, { username: "fixture", password: "sample" });
    const pending = invoke();
    for (let i = 0; i < 100 && !fs.existsSync(file("ready")); i++) await new Promise(r => setTimeout(r, 10));
    const { parent, due } = JSON.parse(fs.readFileSync(file("ready"), "utf8"));
    assert.equal((await invoke()).status, 409);
    assert.equal((await pending).status, 502);
    assert.throws(() => process.kill(parent, 0), { code: "ESRCH" });
    write("tools/parent.mjs", `process.stdin.resume(); console.log(JSON.stringify({ok:true, site:"one", status:"green"}));`);
    assert.equal((await invoke()).status, 200);
    await new Promise(r => setTimeout(r, Math.max(0, due - Date.now()) + 150));
    assert.equal(fs.existsSync(file("late-write")), false);
  });
}

for (const cause of ["timeout", "excess output"]) {
  test(`password login reaps a detached browser subtree on ${cause} before retry`, { skip: process.platform !== "linux" }, async t => {
    const { ctx, file, write, setup } = fixture(t);
    const site = "fixture";
    setup({ ...login, passwordLogin: { site, script: "tools/parent.mjs", timeoutMs: cause === "timeout" ? 1000 : 5000 } });
    write("tools/parent.mjs", `import { spawn } from "node:child_process";
      import fs from "node:fs"; fs.writeFileSync("root-pid", String(process.pid));
      spawn(process.execPath, ["tools/launcher.mjs"], {stdio: ["ignore", "inherit", "inherit"]});`);
    write("tools/launcher.mjs", `import { spawn } from "node:child_process";
      spawn(process.execPath, ["tools/browser.mjs"], {detached: true, stdio: ${cause === "timeout" ? '"ignore"' : '["ignore", "inherit", "ignore"]'}});`);
    write("tools/browser.mjs", `import fs from "node:fs";
      process.on("SIGTERM", () => fs.writeFileSync("term", "yes"));
      fs.writeFileSync("pids", JSON.stringify([process.pid, process.ppid]));
      if (${cause === "excess output"}) process.stdout.write("x".repeat(65537));
      setTimeout(() => {}, 8000);`);
    const invoke = () => runServiceAction(login.id, "password_login", ctx, { username: "test", password: "example" });
    const pending = invoke();
    for (let i = 0; i < 250 && !fs.existsSync(file("term")); i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(fs.existsSync(file("term")));
    assert.equal((await invoke()).status, 409);
    assert.equal((await pending).status, 502);
    for (const pid of [Number(fs.readFileSync(file("root-pid"))), ...JSON.parse(fs.readFileSync(file("pids")))]) {
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    write("tools/parent.mjs", `process.stdin.resume(); console.log(JSON.stringify({ok:true, site:"fixture", status:"green"}));`);
    assert.equal((await invoke()).status, 200);
  });
}

test("cards escape labels and details and show only configured actions with the real probe timestamp", async () => {
  const { renderServiceCard } = await import("../ui/js/views/services-view.js");
  const row = { id: "portal", name: "<image>", controlLevel: "green_qr_login", status: "yellow", actionLabel: "<扫码>",
    canProbe: true, sites: [{ label: "<portal>", status: "green", detail: "<在线>" }], probedAt: at(0), checkedAt: at(3) };
  const qr = renderServiceCard(row);
  assert.match(qr, /service-sites/);
  assert.match(qr, /&lt;portal&gt;.*&lt;在线&gt;/);
  assert.match(qr, /start_qr_login.*&lt;扫码&gt;/);
  assert.match(qr, /probe_now/);
  assert.doesNotMatch(qr, /password_login/);
  const configured = { ...row, passwordLogin: { label: "<站点登录>" } };
  assert.match(renderServiceCard(configured), /password_login.*&lt;站点登录&gt;/);
  assert.doesNotMatch(renderServiceCard({ ...configured, controlLevel: "red_readonly" }), /password_login/);
  assert.match(qr, /最近探活/);
  assert.doesNotMatch(qr, /列表刷新|<image>|飞书/);
  const managed = renderServiceCard({ ...row, controlLevel: "green_managed_session", canProbe: false, actionLabel: "静默续期" });
  assert.match(managed, /renew_session.*静默续期/);
  assert.doesNotMatch(managed, /start_qr_login|probe_now/);
  assert.match(renderServiceCard({ ...row, actionLabel: null }), />扫码登录</);
  for (const [category, label] of [["local_tool", "本地工具"], ["network", "网络"]]) {
    assert.ok(renderServiceCard({ ...row, category }).includes(`class="service-meta">${label}</p>`));
  }
});

test("local metadata cannot grant a different control level, systemd unit or QR arguments", async t => {
  const { ctx, setup, write } = fixture(t);
  const controllable = { id: "daemon", controlLevel: "green_controllable", systemdUnit: "baseline.service" };
  const elevate = { controlLevel: "green_controllable", systemdUnit: "another.service" };
  setup(controllable, { id: "snapshot", controlLevel: "red_readonly" }, { id: "unassigned" },
    { ...controllable, id: "cluster", category: "cluster" }, { ...controllable, id: "core", selfProtected: true },
    { ...login, qrLogin: { ...login.qrLogin, args: ["fixed"] } });
  const commands = [];
  ctx.runCmd = async (...args) => { commands.push(args); };
  write("tools/console-qr-login.mjs", "// fixture");
  write("services.local.json", { services: [
    ...["daemon", "snapshot", "unassigned", "extra", "core", "cluster"].map(id =>
      ({ id, ...elevate, category: "platform", selfProtected: false, _lockedReadonly: false })),
    { id: "login", ...elevate, qrLogin: { systemdUnit: "another", args: ["changed"] } },
  ] });
  for (const id of ["extra", "snapshot", "unassigned", "core", "cluster", "login"]) {
    assert.equal((await runServiceAction(id, "restart", ctx)).status, 403);
  }
  assert.equal((await runServiceAction("daemon", "restart", ctx)).status, 200);
  assert.deepEqual(commands[0][1], ["--user", "restart", "baseline.service"]);
  assert.equal((await runServiceAction("login", "start_qr_login", ctx)).status, 200);
  assert.ok(commands.at(-1)[1].includes("--unit=login-once"));
  assert.equal(commands.at(-1)[1].at(-1), "fixed");
});

test("QR receipt recomputes legacy mixed success and limits site hints to baseline labels", async t => {
  const { ctx, setup, write } = fixture(t);
  setup({ ...login, probe: { ...login.probe, siteLabels: { a: "站甲", b: "站乙" }, detailLabels: { gateway: "需独立网关" } },
    qrLogin: { ...login.qrLogin, authHints: { a: "请核对授权页" } } });
  const read = (results, extra) => {
    write("status.json", { status: "logged_in", stage: "verified", login_results: results, ...extra });
    return getServiceQrState("login", ctx).data;
  };
  for (const phase of ["logged_in", "partial_success"]) {
    const partial = read({ a: "needs_auth", b: "ok" }, { status: phase, login_details: { a: "undisclosed_fixture" } });
    assert.deepEqual([partial.status, partial.stage, partial.verified, partial.pending], ["partial_success", "partial_success", false, false]);
    assert.deepEqual(partial.results, [{ label: "站甲", status: "needs_auth", detail: "请核对授权页" }, { label: "站乙", status: "ok", detail: "" }]);
    assert.doesNotMatch(JSON.stringify(partial), /undisclosed_fixture/);
    assert.equal((await listServices(ctx, true))[0].status, "yellow");
  }
  const none = read({ a: "error", b: "needs_auth" }, { login_details: { b: "gateway" } });
  assert.equal(none.results[1].detail, "需独立网关");
  assert.deepEqual([none.status, none.verified], ["failed", false]);
  assert.equal(read({}).verified, false);
  assert.equal(read({ b: "ok" }).verified, true);
  assert.equal(read({ a: "ok", b: "ok" }).verified, true);
  const expired = read({ a: "ok" }, { session_expires_at: at(-1) });
  assert.deepEqual([expired.status, expired.verified, expired.pending], ["expired", false, false]);
});

test("process (non-systemd) service manager probes supervisor/health, controls via Unix socket, and runs/stops QR login cleanly", async t => {
  const { ctx, file, write, setup } = fixture(t);
  ctx.serviceManager = "process";
  ctx.paths.listenPort = 4399;
  ctx.fetch = async url => {
    assert.equal(url, "http://127.0.0.1:4399/api/health");
    return Response.json({ ok: true });
  };
  const supDir = path.join(ctx.paths.companyDir, "runtime", "services", ".supervisor");
  fs.mkdirSync(supDir, { recursive: true, mode: 0o700 });
  const sockPath = path.join(supDir, "control.sock");
  const prevSock = process.env.AGENT_SUPERVISOR_SOCK;
  process.env.AGENT_SUPERVISOR_SOCK = sockPath;
  t.after(() => {
    if (prevSock === undefined) delete process.env.AGENT_SUPERVISOR_SOCK;
    else process.env.AGENT_SUPERVISOR_SOCK = prevSock;
  });

  const received = [];
  const server = net.createServer(conn => {
    let buf = "";
    conn.on("data", chunk => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      received.push(req);
      conn.end(JSON.stringify({ ok: true, status: 200 }) + "\n");
    });
  });
  await new Promise(resolve => server.listen(sockPath, resolve));
  t.after(() => server.close());

  write("runtime/services/.supervisor/proxy.service.json", { unit: "proxy.service", state: "active", pid: process.ppid });
  write("runtime/services/.supervisor/apk.service.json", { unit: "apk.service", state: "disabled", optional: true });
  write("runtime/services/.supervisor/dead.service.json", { unit: "dead.service", state: "active", pid: 999999 });
  setup(
    service("agent-company", "systemd_user", { unit: "agent-company.service" }, { selfProtected: true }),
    service("proxy", "systemd_user", { unit: "proxy.service" }, { controlLevel: "green_controllable", systemdUnit: "proxy.service" }),
    service("apk", "systemd_user", { unit: "apk.service" }, { optional: true }),
    service("dead", "systemd_user", { unit: "dead.service" }),
    service("unmanaged", "systemd_user", { unit: "unmanaged.service" }),
    login,
  );
  const rows = await listServices(ctx, true);
  assert.deepEqual(
    rows.map(r => [r.id, r.status, r.ttlText]),
    [
      ["agent-company", "green", "容器托管运行"],
      ["proxy", "green", "进程托管运行"],
      ["apk", "yellow", "容器未启用"],
      ["dead", "red", "进程已退出"],
      ["unmanaged", "yellow", "无容器托管"],
      ["login", "yellow", "待状态文件"],
    ],
  );

  // Controllable service goes through supervisor socket; protected unit stays blocked.
  assert.equal((await runServiceAction("agent-company", "stop", ctx)).status, 403);
  assert.equal((await runServiceAction("proxy", "restart", ctx)).ok, true);
  assert.deepEqual(received, [{ action: "restart", unit: "proxy.service" }]);

  // QR login spawns directly without systemd-run and cleans up cleanly on re-trigger & dispose.
  const qrScript = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const dir = process.env.AGENT_HQ_DIR;',
    'const statusFile = path.join(dir, "status.json");',
    'fs.writeFileSync(statusFile, JSON.stringify({ status: "waiting_for_scan", pid: process.pid, hasAuthToken: Boolean(process.env.AGENT_COMPANY_AUTH_TOKEN), expires_at: "2099-01-01T00:00:00Z" }));',
    'setInterval(() => {}, 10000);',
  ].join("\n");
  write("tools/console-qr-login.mjs", qrScript);
  assert.equal((await runServiceAction("login", "start_qr_login", ctx)).ok, true);
  const pidFile = file("runtime/services/.pids/login-once.pid");
  let firstPid = null;
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(file("status.json")) && fs.existsSync(pidFile)) {
      firstPid = JSON.parse(fs.readFileSync(pidFile, "utf8")).pid;
      break;
    }
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(Number.isInteger(firstPid) && firstPid > 0);
  const st = JSON.parse(fs.readFileSync(file("status.json"), "utf8"));
  assert.equal(st.pid, firstPid);
  assert.equal(st.hasAuthToken, false);

  // Re-trigger replaces the first process cleanly; dispose terminates the second cleanly.
  assert.equal((await runServiceAction("login", "start_qr_login", ctx)).ok, true);
  const secondPid = JSON.parse(fs.readFileSync(pidFile, "utf8")).pid;
  assert.notEqual(secondPid, firstPid);
  assert.throws(() => process.kill(firstPid, 0));

  disposeServiceProcesses(ctx.paths);
  for (let i = 0; i < 40; i++) {
    try { process.kill(secondPid, 0); await new Promise(r => setTimeout(r, 50)); }
    catch { break; }
  }
  assert.throws(() => process.kill(secondPid, 0));

  // Fail-closed: a corrupt pidfile with started=null must never signal an unrelated live process (e.g. parent/self).
  write("runtime/services/.pids/login-once.pid", { pid: process.ppid, started: null, unit: "login-once" });
  assert.equal((await runServiceAction("login", "start_qr_login", ctx)).ok, true);
  assert.doesNotThrow(() => process.kill(process.ppid, 0));
  disposeServiceProcesses(ctx.paths);
});
