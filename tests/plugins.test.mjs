import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createCompanyApp } from "../src/server.mjs";
import { getServiceQrState, listServices, runServiceAction } from "../src/services/service-registry.mjs";
import { renderServiceCard } from "../ui/js/views/services-view.js";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugins-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, PATH: dir, AGENT_COMPANY_CODE_DIR: dir, PI_CODING_AGENT_DIR: dir, CODEX_HOME: dir };
  const ctx = { paths: { companyDir: dir }, plugins: true, env, companyConfig: {} };
  const write = (file, data) => fs.writeFileSync(path.join(dir, file), typeof data === "string" ? data : JSON.stringify(data), { mode: 0o700 });
  return { dir, ctx, write };
}

test("four runtime cards plus Lark with explicit install steps, cached probes and no anonymous trials", async t => {
  const { ctx } = fixture(t);
  ctx.allowScriptProbe = false;
  const rows = await listServices(ctx);
  assert.equal(ctx.mode, "open");
  assert.deepEqual(rows.map(r => r.id), ["codex", "agy", "gemini", "pi", "lark"]);
  assert.deepEqual(rows.map(r => r.options.length), [1, 1, 1, 2, 1]);
  for (const row of rows) {
    assert.equal(row.status, "yellow");
    assert.ok(row.options.every(o => o.missing && o.install && o.login));
    const html = renderServiceCard(row, false);
    if (row.id === "pi") {
      assert.match(renderServiceCard(row), /data-action="manage"/);
      assert.doesNotMatch(html, /data-action="manage"/);
    } else {
      assert.match(html, /重新检测/);
      assert.match(html, /查看安装说明/);
    }
    assert.doesNotMatch(html, /data-action="(?:try|login)"/);
  }
  assert.deepEqual(await listServices({ ...ctx, plugins: false }), []);
  assert.equal(await listServices(ctx), rows);
});

test("old Pi aliases keep login semantics and restrictions inside one plugin", { skip: process.platform === "win32" }, async t => {
  const { ctx, dir, write } = fixture(t);
  const pi = provider => ({ id: "original-" + provider, controlLevel: "green_pi_login", probe: { type: "pi_auth", provider } });
  write("services.json", { services: [pi("google-ai-ultra"), pi("openai-codex")] });
  write("pi", fs.readFileSync(new URL("./fixtures/pi-auth-cli.mjs", import.meta.url), "utf8"));
  ctx.env.PATH += path.delimiter + path.dirname(process.execPath);
  ctx.companyConfig.runtimeDefaults = { piBin: path.join(dir, "pi") };
  ctx.runCmd = async () => ({ stdout: "" });
  const old = await listServices({ ...ctx, plugins: false });
  const rows = await listServices(ctx);
  assert.equal(rows.length, 5);
  assert.equal(old.length, 2);
  for (const [i, row] of old.entries()) {
    const o = rows[3].options[i];
    assert.equal(o.status, row.status);
    assert.equal(o.ttlText, "未登录");
    assert.equal(o.provider, row.provider);
    assert.equal(o.readonly, false);
    if (process.platform === "linux") assert.match(renderServiceCard(rows[3]), /data-action="manage"/);
    assert.equal((await runServiceAction("pi-" + row.provider, "start_pi_login", ctx)).status, 404);
  }
  write("services.local.json", { services: [
    { id: old[0].id, controlLevel: "red_readonly" },
    { id: "lark", controlLevel: "green_probe", check: "bad", verify: true },
  ] });
  assert.equal((await runServiceAction(old[0].id, "start_pi_login", ctx)).status, 403);
  assert.equal((await runServiceAction("pi", "start_pi_login", ctx, { provider: old[0].provider })).status, 403);
  assert.equal((await runServiceAction("lark", "verify_connection", ctx)).status, 403);
  assert.doesNotMatch(JSON.stringify(rows), /never-export-this/);
});

test("mode and opt-out apply to both lists, cache, probes and actions before any commands run", async t => {
  const {ctx, write} = fixture(t);
  const make = id => ({ id, systemdUnit: id, controlLevel: "green_controllable", probe: { type: "systemd_user", unit: id } });
  const base = { mode: "company", services: [make("example"), { ...make("optional"), enabled: false }] };
  write("services.json", base);
  write("services.local.json", { services: [{id:"optional", enabled:true}, {id:"example", name:"Local", controlLevel:"red_readonly"}] });
  const calls = [];
  ctx.runCmd = async (bin,args) => {
    if (bin === "systemctl") calls.push(args[2]);
    return {stdout:"ActiveState=active"};
  };
  const rows = await listServices(ctx);
  assert.equal(rows.length, 6);
  assert.equal(rows.at(-1).name, "Local");
  assert.equal((await runServiceAction("optional", "start", ctx)).status, 404);
  assert.equal((await runServiceAction("example", "start", ctx)).status, 403);
  write("services.json", { ...base, mode: "open" });
  assert.equal((await listServices(ctx)).length, 5);
  assert.deepEqual(await listServices({...ctx, plugins:false}), []);
  assert.equal((await runServiceAction("example", "start", ctx)).status, 404);
  assert.deepEqual(calls, ["example"]);
  base.services[1].enabled = true;
  write("services.json", base);
  assert.equal((await listServices(ctx)).length, 7);
  assert.deepEqual(calls, ["example","example","optional"]);
});

test("same inode and timestamps cannot reuse stale base or local service lists", async t => {
  const { ctx, dir, write } = fixture(t);
  const stat = fs.statSync;
  t.mock.method(fs, "statSync", (file, ...args) => {
    const value = stat(file, ...args);
    if (value && path.dirname(file) === dir) Object.assign(value, { mtimeMs: 1, ctimeMs: 1 });
    return value;
  });
  const services = [{ id: "example" }];
  write("services.json", { mode: "open", services });
  assert.equal((await listServices(ctx)).length, 5);
  write("services.json", { mode: "company", services });
  assert.equal((await listServices(ctx)).length, 6);
  for (const name of ["Alpha", "Bravo"]) {
    write("services.local.json", { services: [{ id: "example", name }] });
    for (const plugins of [true, false]) for (const allowScriptProbe of [true, false]) {
      assert.equal((await listServices({ ...ctx, plugins, allowScriptProbe })).at(-1).name, name);
    }
  }
});

test("login checks and historical quota never count as a successful trial", async t => {
  const { ctx, dir } = fixture(t);
  Object.assign(ctx.env, { AGENT_COMPANY_AUTH_TOKEN: "private-fixture", GEMINI_API_KEY: "private-fixture",
    HTTPS_PROXY: "http://private-fixture@example.org", HTTP_PROXY: "http://localhost:5510" });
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
  assert.match(rows[4].statusLabel, /用户未登录/);
  assert.match(rows[0].options[0].quota, /5h 剩余 0%/);
  assert.equal(rows[0].status, "yellow");
  assert.equal(rows[1].options[0].ttlText, "未登录");
  assert.match(rows[2].options[0].ttlText, /待试问/);
  assert.ok(calls.every(([, args, opts]) => !args.includes("--verify") && !opts.shell && opts.timeout && opts.maxBuffer && opts.env.HTTP_PROXY));
  assert.doesNotMatch(JSON.stringify([rows, calls.map(c => c[2].env)]), /private-fixture|AGENT_COMPANY_AUTH_TOKEN|GEMINI_API_KEY/);
  assert.ok(!JSON.stringify(rows).includes(dir));
  lark = { identity: "user", identities: { user: { available: true } }, verified: false };
  const verify = async () => (await runServiceAction("lark", "verify_connection", ctx)).data;
  assert.equal((await verify()).status, "yellow");
  lark.verified = true;
  assert.equal((await verify()).status, "green");
  assert.deepEqual(calls.at(-1).slice(0, 2), ["lark-cli", ["auth", "status", "--json", "--verify"]]);
  ctx.codexQuota = async () => ({ windows: [{ remainingPct: 0, windowMinutes: 300, resetTime: "2000-01-01T00:00:00Z" }] });
  const reset = (await listServices(ctx, true))[0];
  assert.equal(reset.status, "yellow");
  assert.equal(reset.options[0].quota, "");
  ctx.runCmd = async () => ({ stdout: "private-fixture" });
  assert.ok((await listServices(ctx, true)).every(r => r.status !== "green"));
  ctx.runCmd = async () => { throw { killed: true, stderr: "private-fixture" }; };
  assert.match((await verify()).ttlText, /超时/);
});

test("only fixed commands and numeric final responses pass the owner trial", async t => {
  const { ctx } = fixture(t);
  let output, called = 0;
  ctx.runCmd = async (bin, args, opts) => {
    called++;
    assert.deepEqual(fs.readdirSync(opts.cwd), []);
    assert.ok(!opts.shell && opts.timeout && opts.maxBuffer);
    if (bin === "lark-cli") assert.deepEqual(args.slice(0,8), ["calendar","calendars","list","--as","user","--page-size","50","--jq"]);
    else assert.match(args.at(-1), /17 加 25/);
    if (bin === "pi") assert.ok(["--no-tools","--no-session","--no-context-files","--no-extensions","--no-mcp"].every(k => args.includes(k)));
    if (output instanceof Error) throw output;
    return { stdout: output };
  };
  const attempt = (id, provider, extra) => runServiceAction(id, "try", ctx, { provider, confirm: true, ...extra });
  assert.equal((await attempt("pi", "codex")).status, 403);
  assert.equal((await attempt("pi", "google-ai-ultra", { model: "deepseek-flash" })).status, 400);
  assert.equal((await attempt("pi", "openai-codex", { model: "--help" })).status, 400);
  assert.equal((await attempt("codex", "codex", { model: "gpt-6.3-astra" })).status, 400);
  assert.equal((await attempt("gemini", "antigravity-cli")).status, 403);
  assert.equal((await attempt("agy", "gemini-cli")).status, 403);
  assert.equal((await attempt("codex", "codex", {confirm:false})).status, 400);
  assert.equal((await attempt("codex", "codex", {prompt:"ignored"})).status, 400);
  assert.equal(called, 0);
  for (const [id, provider, reply, answer] of [
    ["lark","lark","0\n","0"],
    ["codex","codex",'{"type":"item.completed","item":{"type":"agent_message","text":"42"}}\n{"type":"turn.completed"}',"42"],
    ["pi","google-ai-ultra","42","42"], ["pi","openai-codex","42","42"],
    ["agy","antigravity-cli",'{"event":"result","result":{"status":"SUCCESS","response":"42"}}',"42"],
    ["gemini","gemini-cli",'{"response":"42"}',"42"],
  ]) {
    output = reply;
    const { data } = await attempt(id, provider);
    assert.deepEqual([data.status,data.answer,data.provider], ["green",answer,provider]);
    assert.ok(Date.parse(data.probedAt));
  }
  let actualModel;
  const run = ctx.runCmd;
  ctx.runCmd = (...args) => { actualModel = args[1][args[1].indexOf("--model") + 1]; return run(...args); };
  output = "42";
  assert.equal((await attempt("pi", "google-ai-ultra", { model: "gemini-4-neon" })).data.answer, "42");
  assert.equal(actualModel, "gemini-4-neon");
  ctx.runCmd = run;
  output = '{"response":"41"}';
  const wrong = await attempt("gemini", "gemini-cli");
  assert.equal(wrong.data.answer, "41");
  assert.equal(wrong.data.status, "yellow");
  for (const [stderr, label] of [["401","未登录"],["403","权限"],["quota exceeded","额度"],["ECONNRESET","网络"]]) {
    output = Object.assign(new Error(), {stderr: stderr + " private-fixture"});
    const result = await attempt("codex", "codex");
    assert.ok(result.data.ttlText.includes(label));
    assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
  }
  output = '{"response":"private-fixture","error":"failed"}';
  assert.equal((await attempt("gemini", "gemini-cli")).data.status, "yellow");
  output = "51";
  assert.equal((await attempt("lark", "lark")).data.status, "yellow");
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
  assert.match(renderServiceCard(services[4]), /lark-cli config init --new/);
  assert.equal(services[4].options[0].login, "lark-cli auth login --scope calendar:calendar.calendar:readonly");
  for (const item of [services[4], await (await post("verify_connection")).json()]) {
    assert.equal(item.ttlText, "未配置");
    assert.match(item.options?.[0].hint || item.hint, /配置飞书应用/);
    assert.doesNotMatch(JSON.stringify(item), /private-fixture|not_configured/);
  }
});

test("owner device login exposes only official prompts and cancellation is bound to the selected CLI", { skip: process.platform === "win32" }, async t => {
  const { ctx, dir, write } = fixture(t);
  ctx.paths.codeDir = dir;
  ctx.env.AGENT_COMPANY_AUTH_TOKEN = "private-fixture";
  const deviceUrl = "https://auth.openai.com/codex/device";
  for (const [id, file, args, lines, url] of [
    ["codex", "codex", ["login", "--device-auth"], [deviceUrl, "ABCD-EFGH"], deviceUrl],
    ["codex", "codex", ["login", "--device-auth"], [
      "https://example.org/codex/device", "AAAA-AAAA", deviceUrl + "?extra", "BBBB-BBBBB",
      "https://example.org/" + deviceUrl, "CCCC-CCCC", deviceUrl, "ABCD-EFG", "ABCDE-FGHI", "ABCD-EFGHIJ", "ABCD-EFGH1",
    ], deviceUrl],
    ["lark", "lark-cli", ["auth", "login", "--scope", "calendar:calendar.calendar:readonly"],
      ["https://accounts.feishu.cn/oauth/device?user_code=fixture"], "https://accounts.feishu.cn/oauth/device?user_code=fixture"],
  ]) {
    write(file, `#!${process.execPath}
      if (process.env.AGENT_COMPANY_AUTH_TOKEN || JSON.stringify(process.argv.slice(2)) !== '${JSON.stringify(args)}') process.exit(1);
      console.error("https://example.org/device?secret=private-fixture");
      console.error("https://accounts.feishu.cn/oauth/device?token=private-fixture");
      for (const line of ${JSON.stringify(lines)}) console.error(line);
      setInterval(() => {}, 1000);`);
    const started = await runServiceAction(id, "start_login", ctx, {});
    assert.equal(started.status, 200);
    const { nonce } = started.data;
    const cancel = () => runServiceAction(id, "cancel_login", ctx, { nonce });
    try {
      assert.equal(getServiceQrState(id, ctx, "wrong").status, 409);
      assert.equal(getServiceQrState(id === "codex" ? "lark" : "codex", ctx, nonce).status, 409);
      let prompt;
      for (let n = 0; n < 100; n++) {
        prompt = getServiceQrState(id, ctx, nonce).data;
        if (prompt?.status !== "starting") break;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      assert.equal(prompt.authorizationUrl, url);
      if (id === "codex") assert.equal(prompt.deviceCode, lines.at(-1));
      assert.doesNotMatch(JSON.stringify(prompt), /private-fixture/);
      assert.equal((await runServiceAction(id, "cancel_login", ctx, { nonce: "wrong" })).status, 409);
    } finally { await cancel(); }
    assert.equal(getServiceQrState(id, ctx, nonce).data.status, "cancelled");
  }
});
