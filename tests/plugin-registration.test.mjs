import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { once } from "node:events";
import { createCompanyApp } from "../src/server.mjs";
import { listServices, changeRegistration, runServiceAction } from "../src/services/service-registry.mjs";

async function setup(t, services = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "management-"));
  const write = (name, data) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), typeof data === "string" ? data : JSON.stringify(data));
  };
  write(".env.local", `HOME=${dir}\nPATH=${dir}\nPI_CODING_AGENT_DIR=${dir}\nAGENT_COMPANY_AUTH_TOKEN=test-owner\n`);
  for (const id of ["ceo", "qa"]) write("roles/" + id + "/role.json", {
    id, name: id, runtime: "mock", maxConcurrency: 3, tier: id === "ceo" ? 1 : 2, reportsTo: id === "ceo" ? null : "ceo",
  });
  write("services.json", { services });
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await app.checksReady;
  app.orchestrator.workerTokens.set("test-worker", "qa");
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const call = (url, body, actor = "owner") => fetch("http://127.0.0.1:" + app.server.address().port + "/api/" + url, {
    method: body ? "POST" : "GET", headers: { Authorization: "Bearer test-" + actor }, body: JSON.stringify(body),
  });
  return { app, db: app.db, dir, write, call };
}

test("owner registration, old aliases, disabled history and local overrides share one active registry", async t => {
  const services = [
    { id: "obsolete", lifecycle: "temporary" },
    { id: "metadata", category: "shared_auth", probe: { type: "cred_meta" } },
    { id: "console", selfProtected: true },
    { id: "paused", enabled: false },
    { id: "old-login", controlLevel: "green_pi_login", probe: { type: "pi_auth", provider: "google-ai-ultra" } },
  ];
  const { call, dir, write } = await setup(t, services);
  const local = { services: [{ id: "metadata", enabled: true }, { id: "paused", enabled: true }] };
  write("services.local.json", local);
  const list = async () => (await call("services?plugins=1")).json();
  const post = (id, action, revision, actor) => call("services/" + id + "/registration", { action, confirm: true, revision }, actor);
  const initial = await list();
  const rev = initial.management.revision;
  assert.deepEqual(initial.services.map(s => s.id), ["codex", "agy", "gemini", "pi", "lark", "console"]);
  assert.deepEqual(initial.management.inactive.map(s => s.id), ["obsolete", "metadata"]);
  assert.equal((await post("console", "remove", rev)).status, 403);
  assert.equal((await post("pi", "remove", rev, "worker")).status, 403);
  assert.equal((await post("old-login", "remove", rev)).status, 404);
  assert.equal((await post("paused", "enable", rev)).status, 404);
  assert.deepEqual((await Promise.all([post("pi", "remove", rev), post("pi", "remove", rev)])).map(r => r.status).sort(), [200, 409]);
  assert.equal((await call("services/old-login/action", { action: "start_pi_login" })).status, 404);
  assert.equal((await call("services/pi/qr?provider=google-ai-ultra")).status, 404);
  assert.equal((await call("pi/providers")).status, 404);
  assert.deepEqual((await (await call("services")).json()).services.map(s => s.id), ["console"]);
  const change = async (id, action) => assert.equal((await post(id, action, (await list()).management.revision)).status, 200);
  await change("pi", "restore");
  await change("obsolete", "remove");
  await change("obsolete", "restore");
  await change("metadata", "enable");
  const after = await list();
  assert.equal(after.services.find(s => s.id === "metadata").controlLevel, "red_readonly");
  assert.equal(after.management.inactive[0].section, "history");
  assert.equal(after.services.filter(s => s.id === "pi").length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "services.json"))), { services });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "services.local.json"))), local);
  write("services.local.json", "{");
  assert.equal((await post("pi", "remove", (await list()).management.revision)).status, 409);
  write("services.local.json", { ...local, mode: "open" });
  assert.equal((await list()).services.length, 5);
  assert.deepEqual((await list()).management.inactive, []);
});

test("removed probes stay stopped on refresh, including the legacy list", async t => {
  const { db, dir } = await setup(t, [
    { id: "agent", probe: { type: "systemd_user", unit: "sample.service" } },
    { id: "retired", lifecycle: "ended", probe: { type: "systemd_user", unit: "retired.service" } },
  ]);
  const units = [];
  const ctx = { paths: { companyDir: dir }, db, env: { HOME: dir, PATH: dir }, companyConfig: {}, plugins: true,
    allowScriptProbe: true, runCmd: async (bin, args) => { if (bin === "systemctl") units.push(args[2]); return { stdout: "" }; } };
  const pending = listServices(ctx);
  const body = { action: "remove", confirm: true, revision: ctx.management.revision };
  assert.equal(changeRegistration("agent", ctx, body).status, 409);
  await pending;
  assert.deepEqual(units, ["sample.service"]);
  assert.equal(changeRegistration("agent", ctx, body).status, 200);
  await listServices(ctx, true);
  await listServices({ ...ctx, plugins: false }, true);
  assert.deepEqual(units, ["sample.service"]);
});

test("registration rollback on a partial write and invalid state never re-enables a hidden entry", async t => {
  const { db, dir, call } = await setup(t);
  const { management } = await (await call("services?plugins=1")).json();
  const ctx = { paths: { companyDir: dir }, db, companyConfig: {} };
  const save = db.setSchedulerState.bind(db);
  const mock = t.mock.method(db, "setSchedulerState", (...args) => { save(...args); throw Error("rollback"); });
  assert.throws(() => changeRegistration("pi", ctx, { action: "remove", confirm: true, revision: management.revision }), /rollback/);
  mock.mock.restore();
  assert.equal(db.getSchedulerState("plugin_registration"), null);
  db.setSchedulerState("plugin_registration", "{");
  assert.equal((await call("services?plugins=1")).status, 409);
  assert.equal((await call("services/pi/action", { action: "try" })).status, 409);
  assert.equal(db.getSchedulerState("plugin_registration"), "{");
});

test("owner confirmation, cross-site, protected aliases and stale revisions guard writes", async t => {
  const { app, call, write } = await setup(t, [
    { id: "agent-company" }, { id: "builtin", category: "platform" },
    { id: "also", systemdUnit: "agent-company.service" }, { id: "antigravity", selfProtected: true },
    { id: "gemini-cli" }, { id: "pi-google-ai-ultra" }, { id: "pi-openai-codex" },
  ]);
  const list = async () => (await (await call("services?plugins=1")).json());
  const { management: { revision } } = await list();
  const body = { action: "remove", revision, confirm: true };
  for (const id of ["agent-company", "builtin", "also", "agy"]) assert.equal((await call("services/" + id + "/registration", body)).status, 403);
  const url = "services/gemini/registration";
  const base = "http://127.0.0.1:" + app.server.address().port + "/api/";
  const login = await fetch(base + "auth/login", { method: "POST", body: JSON.stringify({ token: "test-owner" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const send = headers => fetch(base + url, { method: "POST", body: JSON.stringify(body), headers });
  assert.equal((await send({})).status, 401);
  assert.equal((await send({ cookie, "Content-Type": "application/json", origin: "https://other.example.org" })).status, 403);
  assert.equal((await call(url, { ...body, confirm: false })).status, 400);
  assert.equal((await call(url, { ...body, action: "restore" })).status, 409);
  assert.equal((await call("pi/providers", { action: "save", provider: "deepseek", apiKey: "fake" })).status, 403);
  assert.equal((await call(url, body)).status, 200);
  const legacy = () => call("services").then(r => r.json()).then(data => data.services.map(s => s.id));
  assert.ok(!(await legacy()).includes("gemini-cli"));
  assert.ok((await legacy()).includes("antigravity"));
  const next = { ...body, action: "restore", revision: (await list()).management.revision };
  write("services.local.json", { services: [{ id: "builtin", name: "Changed" }] });
  assert.equal((await call(url, next)).status, 409);
  assert.equal((await call(url, { ...next, revision: (await list()).management.revision })).status, 200);
  assert.ok((await legacy()).includes("gemini-cli"));
  assert.equal((await call(url, body)).status, 409);
});

test("removed QR entry denies both the panel and already issued image URL", async t => {
  const { write, call } = await setup(t, [{ id: "portal", controlLevel: "green_qr_login",
    qrLogin: { statusPath: "state.json", qrImage: "test.png", script: "tools/test.mjs" } }]);
  write("state.json", { status: "waiting_for_scan", expires_at: new Date(Date.now() + 60000).toISOString() });
  write("test.png", "fixture");
  const { qrUrl } = await (await call("services/portal/qr")).json();
  const image = () => call(qrUrl.slice("/api/".length));
  assert.equal((await image()).status, 200);
  const { management: { revision } } = await (await call("services?plugins=1")).json();
  assert.equal((await call("services/portal/registration", { action: "remove", confirm: true, revision })).status, 200);
  assert.equal((await call("services/portal/qr")).status, 404);
  assert.equal((await image()).status, 403);
});

test("active requests block removal and the restored service resumes only its original controls", async t => {
  const { app, db, call } = await setup(t, [{ id: "sample", lifecycle: "temporary", controlLevel: "green_controllable", systemdUnit: "demo.service" }]);
  const { promise, resolve } = Promise.withResolvers();
  const ctx = { paths: app.paths, db, companyConfig: {}, runCmd: () => promise };
  const change = async action => {
    const { management: { revision } } = await (await call("services?plugins=1")).json();
    return changeRegistration("sample", ctx, { action, confirm: true, revision }).status;
  };
  assert.equal(await change("enable"), 200);
  const pending = runServiceAction("sample", "start", ctx);
  assert.equal(await change("remove"), 409);
  resolve({});
  assert.equal((await pending).status, 200);
  assert.equal(await change("remove"), 200);
  assert.equal((await runServiceAction("sample", "start", ctx)).status, 404);
  assert.equal(await change("restore"), 200);
  assert.equal((await runServiceAction("sample", "start", ctx)).status, 200);
});
