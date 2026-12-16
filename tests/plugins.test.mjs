import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createCompanyApp } from "../src/server.mjs";
import { listServices, runServiceAction } from "../src/services/service-registry.mjs";
import { renderServiceCard } from "../ui/js/views/services-view.js";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugins-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, PATH: dir, AGENT_COMPANY_CODE_DIR: dir, PI_CODING_AGENT_DIR: dir, CODEX_HOME: dir };
  const ctx = { paths: { companyDir: dir }, plugins: true, env, companyConfig: {} };
  const write = (file, data) => fs.writeFileSync(path.join(dir, file), typeof data === "string" ? data : JSON.stringify(data), { mode: 0o700 });
  return { dir, ctx, write };
}

test("empty company shows six install hints without granting anonymous actions or changing the old list", async t => {
  const { ctx } = fixture(t);
  ctx.allowScriptProbe = false;
  const rows = await listServices(ctx);
  assert.deepEqual(rows.map(r => r.id), ["lark", "codex", "pi-google-ai-ultra", "pi-openai-codex", "antigravity-cli", "gemini-cli"]);
  for (const row of rows) {
    assert.equal(row.status, "yellow");
    assert.match(row.statusLabel, /未找到/);
    assert.match(row.hint, /install|安装/);
    assert.doesNotMatch(renderServiceCard(row), /data-action/);
  }
  assert.deepEqual(await listServices({ ...ctx, plugins: false }), []);
  assert.equal(await listServices(ctx), rows);
});

test("Pi provider aliases keep their old status, login button and local restrictions", { skip: process.platform === "win32" }, async t => {
  const { ctx, dir, write } = fixture(t);
  const pi = provider => ({ id: "original-" + provider, controlLevel: "green_pi_login", probe: { type: "pi_auth", provider } });
  write("services.json", { services: [pi("google-ai-ultra"), pi("openai-codex")] });
  write("pi", fs.readFileSync(new URL("./fixtures/pi-auth-cli.mjs", import.meta.url), "utf8"));
  ctx.env.PATH += path.delimiter + path.dirname(process.execPath);
  ctx.companyConfig.runtimeDefaults = { piBin: path.join(dir, "pi") };
  ctx.runCmd = async () => ({ stdout: "" });
  const old = await listServices({ ...ctx, plugins: false });
  const rows = await listServices(ctx);
  assert.equal(rows.length, 6);
  for (const [i, row] of old.entries()) {
    assert.deepEqual(rows[i], { ...row, checkedAt: rows[i].checkedAt });
    assert.equal(rows[i].status, "red");
    assert.equal(rows[i].statusLabel, "未登录");
    assert.match(renderServiceCard(rows[i]), /start_pi_login/);
    assert.equal((await runServiceAction("pi-" + row.provider, "start_pi_login", ctx)).status, 404);
  }
  write("services.local.json", { services: [
    { id: old[0].id, controlLevel: "red_readonly" },
    { id: "lark", controlLevel: "green_probe", check: "bad", verify: true },
  ] });
  assert.equal((await runServiceAction(old[0].id, "start_pi_login", ctx)).status, 403);
  assert.equal((await runServiceAction("lark", "verify_connection", ctx)).status, 403);
  assert.doesNotMatch(JSON.stringify(rows), /never-export-this/);
});

test("Lark distinguishes bot, user and verified connectivity. CLI errors and quota receipts stay projected", async t => {
  const { ctx, dir } = fixture(t);
  ctx.env.AGENT_COMPANY_AUTH_TOKEN = "private-fixture";
  ctx.env.GEMINI_API_KEY = "private-fixture";
  const calls = [];
  let lark = { identity: "bot", verified: true };
  ctx.runCmd = async (bin, args, options) => {
    calls.push([bin, args, options]);
    if (bin === "lark-cli") return { stdout: JSON.stringify({ ...lark, note: "private-fixture" }) };
    if (bin === "codex") return { stderr: "Logged in using ChatGPT\nprivate-fixture" };
    if (bin === "agy") throw { code: 1, stderr: "Error: not signed in\nprivate-fixture" };
    return { stdout: "1.0.0" };
  };
  ctx.codexQuota = async () => ({ windows: [{ remainingPct: 0, windowMinutes: 300 }], ignored: "private-fixture" });
  const rows = await listServices(ctx);
  assert.match(rows[0].statusLabel, /用户未登录/);
  assert.match(rows[1].hint, /5h 剩余 0%/);
  assert.equal(rows[1].status, "yellow");
  assert.match(rows[4].hint, /agy login/);
  assert.match(rows[5].statusLabel, /登录待确认/);
  assert.ok(calls.every(([, args, opts]) => !args.includes("--verify") && !opts.shell && opts.timeout && opts.maxBuffer));
  assert.doesNotMatch(JSON.stringify([rows, calls.map(c => Object.keys(c[2].env))]), /private-fixture|AGENT_COMPANY_AUTH_TOKEN|GEMINI_API_KEY/);
  assert.ok(!JSON.stringify(rows).includes(dir));
  lark = { identity: "user", identities: { user: { available: true } }, verified: false };
  const verify = async () => (await runServiceAction("lark", "verify_connection", ctx)).data;
  assert.equal((await verify()).status, "yellow");
  lark.verified = true;
  assert.equal((await verify()).status, "green");
  assert.deepEqual(calls.at(-1).slice(0, 2), ["lark-cli", ["auth", "status", "--json", "--verify"]]);
  ctx.codexQuota = async () => ({ windows: [{ remainingPct: 0, windowMinutes: 300, resetTime: "2000-01-01T00:00:00Z" }] });
  const reset = (await listServices(ctx, true))[1];
  assert.equal(reset.status, "green");
  assert.doesNotMatch(reset.hint, /0%/);
  ctx.runCmd = async () => ({ stdout: "private-fixture" });
  assert.ok((await listServices(ctx, true)).every(r => r.status !== "green"));
  ctx.runCmd = async () => { throw { killed: true, stderr: "private-fixture" }; };
  assert.equal((await verify()).ttlText, "检查超时");
});

test("owner API handles Lark exit 3 with not_configured on stderr and keeps probes read-only", { skip: process.platform === "win32" }, async t => {
  const { dir, ctx, write } = fixture(t);
  write("lark-cli", `#!/bin/sh
echo '{"error":{"subtype":"not_configured","hint":"private-fixture"}}' >&2
exit 3
`);
  write(".env.local", Object.entries({ ...ctx.env, AGENT_COMPANY_AUTH_TOKEN: "fixture-owner" }).map(([k, v]) => k + "=" + v).join("\n"));
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => app.close());
  await app.checksReady;
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const url = "http://127.0.0.1:" + app.server.address().port + "/api/services";
  const headers = { Authorization: "Bearer fixture-owner" };
  const post = (action, auth = headers) => fetch(url + "/lark/action", { method: "POST", headers: auth, body: JSON.stringify({ action }) });
  app.orchestrator.workerTokens.set("fixture-worker", "sample-engineer");
  const worker = { Authorization: "Bearer fixture-worker" };
  assert.equal((await post("verify_connection", {})).status, 401);
  assert.equal((await post("verify_connection", worker)).status, 403);
  assert.equal((await post("restart")).status, 403);
  assert.equal((await fetch(url + "?plugins=1", { headers: worker })).status, 403);
  const { services } = await (await fetch(url + "?plugins=1", { headers })).json();
  for (const item of [services[0], await (await post("verify_connection")).json()]) {
    assert.equal(item.ttlText, "未配置");
    assert.match(item.hint, /lark-cli config init.*lark-cli auth login/);
    assert.doesNotMatch(JSON.stringify(item), /private-fixture|not_configured/);
  }
});
