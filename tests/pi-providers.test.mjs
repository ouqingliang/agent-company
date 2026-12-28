import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { hasSensitiveCredentialSegment } from "../src/core/file-guard.mjs";
import { createCompanyApp } from "../src/server.mjs";
import { getRuntimeCatalog } from "../src/execution/runtime-catalog.mjs";
import { listPiProviders, savePiDefault, savePiProvider } from "../src/execution/pi-providers.mjs";
import { runPiWorker } from "../src/execution/adapters/pi-adapter.mjs";
import { piModel } from "../src/execution/pi-runtime.mjs";
import { applyRuntimeChange, applyProviderChange, getModelOptions, getThinkingOptions } from "../ui/js/role-form-model.js";
import { piModelRow } from "../ui/js/views/pi-providers.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-providers-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "agent");
  fs.mkdirSync(dir, { mode: 0o700 });
  const env = { HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: dir, AGENT_COMPANY_CODE_DIR: root, PATH: path.dirname(process.execPath) };
  const key = randomUUID();
  const file = name => path.join(dir, name + ".json");
  const read = name => JSON.parse(fs.readFileSync(file(name), "utf8"));
  const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value), { mode: 0o600 });
  const spec = { action: "save", provider: "example", api: "openai-completions", baseUrl: "https://api.example.org/v1",
    apiKey: key, models: [{ id: "local/model-1", name: "Model One", reasoning: true, contextWindow: 8192, maxTokens: 512 }] };
  return { root, dir, env, key, file, read, write, spec };
}

test("Pi editor projects all four protocols, scopes model metadata to provider and never pre-fills keys", t => {
  const { env, key, spec, write, read, file } = fixture(t);
  const old = { apiKey: randomUUID(), headers: { "X-Test": "external" }, models: [{ id: "local/model-1" }] };
  write("models", { providers: { prior: old }, extra: "kept" });
  const protocols = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];
  assert.deepEqual(listPiProviders(env).protocols, protocols);
  for (const api of protocols) {
    savePiProvider(env, { ...spec, api });
    const data = listPiProviders(env);
    const item = data.providers.find(p => p.provider === spec.provider);
    assert.ok(item.configured && !item.readonly);
    assert.equal(item.api, api);
    const cat = getRuntimeCatalog({}, env);
    const [model] = getModelOptions(cat, "pi", "", spec.provider);
    assert.equal(model.label, "Model One");
    assert.deepEqual([model.api, model.contextWindow, model.maxTokens, model.reasoning], [api, 8192, 512, true]);
    assert.ok(!JSON.stringify([data, cat]).includes(key) && !JSON.stringify([data, cat]).includes(old.apiKey));
    assert.deepEqual(read("models").providers.prior, old);
    assert.equal(read("models").extra, "kept");
    assert.equal(fs.statSync(file("models")).mode & 0o777, 0o600);
  }
  savePiProvider(env, { ...spec, apiKey: "", models: [{ ...spec.models[0], reasoning: false }] });
  assert.ok(read("models").providers.example.apiKey === key);
  const catalog = getRuntimeCatalog({}, env);
  const draft = applyProviderChange({ runtime: "pi", model: "previous", thinking: "high" }, "example", catalog);
  assert.deepEqual([draft.provider, draft.model, draft.thinking], ["example", "local/model-1", "off"]);
  assert.deepEqual(getThinkingOptions(catalog, "pi", draft.model, "", draft.provider).map(o => o.value), ["off"]);
  for (const [provider, model] of [["deepseek", "deepseek-flash"], ["anthropic", "claude-sonnet-5-5"], ["openai", "gpt-6.1-terra"]]) {
    assert.equal(piModel({ runtime: "pi", provider }), model);
    assert.equal(applyProviderChange({ runtime: "pi", provider: "openai-codex", model: "gpt-6.3-astra" }, provider, catalog).model, model);
  }
  assert.deepEqual(getThinkingOptions(catalog, "pi", "deepseek-v4-pro", "", "deepseek").map(o => o.value), ["off", "high", "max"]);
  assert.doesNotMatch(piModelRow({ name: '"><script>', apiKey: key }), /<script>|apiKey/);
  assert.ok(!piModelRow(spec).includes(key));
  const next = randomUUID();
  savePiProvider(env, { ...spec, apiKey: next });
  assert.ok(read("models").providers.example.apiKey === next);
  savePiProvider(env, { action: "delete", provider: "example" });
  assert.deepEqual(read("models").providers, { prior: old });
  assert.ok(!getRuntimeCatalog({}, env).runtimes.pi.providers.includes("example"));
});

test("Pi creates a private profile from scratch and respects existing credential boundaries", t => {
  const { root, env, key, spec } = fixture(t);
  delete env.PI_CODING_AGENT_DIR;
  const dir = path.join(root, ".pi", "agent");
  assert.ok(listPiProviders(env).providers.every(p => !p.configured));
  assert.ok(!fs.existsSync(dir));
  const body = { action: "save", provider: "deepseek", apiKey: key };
  savePiProvider(env, body);
  savePiProvider(env, spec);
  for (const file of ["auth.json", "models.json"]) {
    assert.ok(hasSensitiveCredentialSegment(path.join(dir, file)));
    assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
  }
  const auth = path.join(dir, "auth.json");
  assert.throws(() => savePiProvider(env, { ...body, apiKey: false }));
  fs.chmodSync(auth, 0o644);
  savePiProvider(env, body);
  assert.equal(fs.statSync(auth).mode & 0o777, 0o600);
  assert.throws(() => savePiProvider({ ...env, PI_CODING_AGENT_DIR: "../bad" }, body));
  const unsafe = path.join(root, "shared");
  fs.mkdirSync(unsafe);
  fs.chmodSync(unsafe, 0o777);
  if (process.getuid) assert.throws(() => savePiProvider({ ...env, PI_CODING_AGENT_DIR: unsafe }, body));
  if (process.platform !== "win32") {
    fs.symlinkSync(dir, path.join(root, "alias"));
    assert.throws(() => savePiProvider({ ...env, PI_CODING_AGENT_DIR: path.join(root, "alias", "child") }, body));
    assert.ok(!fs.existsSync(path.join(dir, "child")));
  }
});

test("Pi rejects command values, unsafe targets, overrides, invalid files and credential links without destructive edits", t => {
  const { root, dir, env, key, spec, write, file, read } = fixture(t);
  const oauth = { type: "oauth", access: randomUUID(), refresh: randomUUID(), expires: 1 };
  write("auth", { "openai-codex": oauth, anthropic: oauth, other: { type: "api_key", key } });
  write("models", { providers: { managed: { ...spec, headers: { example: "value" } } } });
  const before = fs.readFileSync(file("models"));
  for (const patch of [
    ...["../bad", "__proto__", "constructor", "prototype", "--help", "a b", "google-ai-ultra", "openai-codex", "other", "managed"].map(provider => ({ provider })),
    ...["!example", "$EXAMPLE", "bad\nline", "a b", "", "a".repeat(4097)].map(apiKey => ({ apiKey })),
    ...["file:///example", "http://example.org", "https://user@example.org", "https://example.org?q=value", "https://example.org/#x", "https://example.org/<bad>", "https://example.org/$VALUE"].map(baseUrl => ({ baseUrl })),
    { api: "unknown" }, { headers: {} }, { models: [] }, { models: [spec.models[0], spec.models[0]] },
    { models: [{ id: "--help" }] }, { models: [{ id: "a", maxTokens: 999, contextWindow: 1 }] },
    { models: [{ id: "a", name: key }] }, { models: [{ id: "a", headers: {} }] }, { models: [{ id: "a", reasoning: "true" }] },
  ]) assert.throws(() => savePiProvider(env, { ...spec, ...patch }));
  assert.throws(() => savePiProvider(env, { action: "save", provider: "anthropic", apiKey: key }));
  assert.ok(before.equals(fs.readFileSync(file("models"))));
  assert.deepEqual(read("auth").anthropic, oauth);
  savePiProvider(env, spec);
  assert.throws(() => savePiProvider(env, { ...spec, baseUrl: "https://changed.example.org", apiKey: "" }));
  assert.equal(read("models").providers.example.baseUrl, spec.baseUrl);
  const locked = file("models") + ".lock";
  fs.mkdirSync(locked);
  assert.throws(() => savePiProvider(env, spec));
  fs.rmdirSync(locked);
  fs.writeFileSync(file("models"), "{invalid");
  assert.throws(() => savePiProvider(env, spec));
  assert.equal(fs.readFileSync(file("models"), "utf8"), "{invalid");
  const target = path.join(root, "outside");
  fs.writeFileSync(target, "{}");
  fs.unlinkSync(file("models"));
  fs.linkSync(target, file("models"));
  assert.throws(() => savePiProvider(env, spec));
  if (process.platform !== "win32") {
    fs.unlinkSync(file("models"));
    fs.symlinkSync(target, file("models"));
    assert.throws(() => savePiProvider(env, spec));
    fs.unlinkSync(file("models"));
    fs.symlinkSync(dir, path.join(root, "alias"));
    assert.throws(() => savePiProvider({ ...env, PI_CODING_AGENT_DIR: path.join(root, "alias") }, spec));
  }
  assert.equal(fs.readFileSync(target, "utf8"), "{}");
});

test("Pi default requires the native startup pair and an unchanged private profile", async t => {
  const { dir, env, key, read, write, file } = fixture(t);
  const initial = { defaultProvider: "openai-codex", defaultModel: "gpt-6.1-terra", retry: { enabled: false } };
  const wanted = { action: "default", provider: "deepseek", model: "deepseek-v4-pro" };
  const auth = { deepseek: { type: "api_key", key } };
  const pi = () => getRuntimeCatalog({}, env).runtimes.pi;
  const save = probe => savePiDefault(env, wanted, pi().models, probe);
  assert.equal(pi().hasSavedDefault, false);
  write("settings", initial);
  const before = fs.readFileSync(file("settings"));
  await assert.rejects(save(() => assert.fail()), /先登录.*API Key/);
  write("auth", auth);
  for (const result of [undefined, null, { provider: "other", id: wanted.model }, { provider: wanted.provider, id: "other" }]) {
    await assert.rejects(save(scratch => {
      assert.equal(path.dirname(scratch), dir);
      assert.ok(hasSensitiveCredentialSegment(scratch));
      assert.equal(fs.statSync(scratch).mode & 0o777, 0o700);
      for (const name of fs.readdirSync(scratch)) assert.equal(fs.statSync(path.join(scratch, name)).mode & 0o777, 0o600);
      assert.deepEqual(read("settings"), initial);
      return result;
    }), /原默认设置未变/);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["auth.json", "settings.json"]);
    assert.ok(before.equals(fs.readFileSync(file("settings"))));
    assert.deepEqual(read("auth"), auth);
  }
  await assert.rejects(save(() => {
    write("auth", {});
    return { provider: wanted.provider, id: wanted.model };
  }), /配置已变化/);
  assert.ok(before.equals(fs.readFileSync(file("settings"))));
  assert.deepEqual(read("auth"), {});
});

test("owner API checks local readiness, preserves OAuth and rejects anonymous, worker and cross-site changes", async t => {
  const { root, env, key, file, read, write, spec } = fixture(t);
  const owner = randomUUID(), worker = randomUUID();
  const auth = { "google-ai-ultra": { type: "oauth", access: randomUUID(), refresh: randomUUID(), expires: 1 },
    "openai-codex": { type: "oauth", access: randomUUID(), refresh: randomUUID(), expires: 2 } };
  write("auth", auth);
  const cli = path.join(root, "test-pi");
  fs.writeFileSync(cli, `#!${process.execPath}
    const args = process.argv.slice(2);
    if (process.env.AGENT_COMPANY_AUTH_TOKEN || process.env.PI_OFFLINE !== "1") process.exit(1);
    if (args[0] === "--mode") {
      const fs = require("node:fs");
      if (args.join(" ") !== "--mode rpc --no-session --no-extensions --no-context-files --no-tools --no-skills --no-mcp") process.exit(1);
      const { id, type } = JSON.parse(fs.readFileSync(0, "utf8"));
      if (type !== "get_state") process.exit(1);
      const s = JSON.parse(fs.readFileSync(process.env.PI_CODING_AGENT_DIR + "/settings.json"));
      const model = { provider: s.defaultProvider, id: s.defaultModel === "gpt-6.3-astra" ? "gpt-6.2-sol" : s.defaultModel };
      console.log(JSON.stringify({ type: "response", command: type, id, success: true, data: { model } }));
      process.exit(0);
    }
    if (args.join(" ") !== "auth check --provider deepseek --json --no-refresh") process.exit(1);
    console.log(JSON.stringify({ status:"ready", detail:"ignored diagnostic" }));`, { mode: 0o700 });
  fs.writeFileSync(path.join(root, "company.json"), JSON.stringify({ runtimeDefaults: { piBin: cli } }));
  const configure = token => fs.writeFileSync(path.join(root, ".env.local"),
    Object.entries({ ...env, AGENT_COMPANY_AUTH_TOKEN: token }).map(([k,v]) => k+"="+v).join("\n"));
  configure("");
  const app = createCompanyApp({ companyDir: root, startBackground: false });
  t.after(() => app.close());
  await app.checksReady;
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const base = "http://127.0.0.1:" + app.server.address().port;
  const secrets = [key, auth["google-ai-ultra"].access, auth["openai-codex"].refresh];
  const call = async (want, body, headers = { Authorization: "Bearer " + owner }, url = "/api/pi/providers") => {
    const res = await fetch(base + url, { headers, ...(body && { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }) });
    assert.equal(res.status, want);
    const text = await res.text();
    assert.ok(!secrets.some(k => text.includes(k)) && !text.includes("ignored diagnostic"));
    if (url === "/api/pi/providers") assert.ok(!text.includes(root));
    return JSON.parse(text);
  };
  const body = { action: "save", provider: "deepseek", apiKey: key };
  await call(401, body, {});
  configure(owner);
  app.orchestrator.workerTokens.set(worker, "sample-engineer");
  for (const request of [null, body]) {
    await call(401, request, {});
    await call(403, request, { Authorization: "Bearer " + worker });
  }
  const login = await fetch(base+"/api/auth/login", { method:"POST", body:JSON.stringify({ token:owner }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const headers = { cookie, "Content-Type":"application/json" };
  await call(403, body, { ...headers, origin:"https://other.example.org" });
  await call(400, { ...body, script:key });
  await call(400, "{" + key);
  assert.deepEqual(read("auth"), auth);
  assert.equal((await call(200, body, headers)).status, "ready");
  assert.equal(fs.statSync(file("auth")).mode & 0o777, 0o600);
  assert.ok(read("auth").deepseek.key === key);
  secrets.push(randomUUID());
  await call(200, { ...body, apiKey: secrets.at(-1) });
  assert.ok(read("auth").deepseek.key === secrets.at(-1));
  await call(200, { action: "check", provider: "deepseek" });
  assert.equal((await call(200, spec)).status, "unavailable");
  const preferred = { action: "default", provider: spec.provider, model: spec.models[0].id };
  write("settings", { retry: { enabled: false } });
  await call(401, preferred, {});
  await call(403, preferred, { Authorization: "Bearer " + worker });
  await call(403, preferred, { ...headers, origin: "https://other.example.org" });
  await call(400, { ...preferred, model: "deepseek-flash" });
  await call(400, { ...preferred, apiKey: key });
  await call(400, { action: "default", provider: "openai", model: "gpt-6.3-astra" });
  assert.deepEqual(read("settings"), { retry: { enabled: false } });
  const codex = { action: "default", provider: "openai-codex", model: "gpt-6.1-terra" };
  await call(200, codex);
  const saved = fs.readFileSync(file("settings"));
  assert.match((await call(400, { ...codex, model: "gpt-6.3-astra" })).error, /模型目录/);
  await call(400, { ...codex, model: "gpt-6.2-sol" });
  assert.ok(saved.equals(fs.readFileSync(file("settings"))));
  assert.equal(getRuntimeCatalog({}, env).runtimes.pi.defaultModel, codex.model);
  await call(200, preferred);
  assert.deepEqual(read("settings"), { retry: { enabled: false }, defaultProvider: spec.provider, defaultModel: preferred.model });
  assert.equal(fs.statSync(file("settings")).mode & 0o777, 0o600);
  const draft = { runtime: "codex", provider: "openai-codex", model: "gpt-6.3-astra", thinking: "max" };
  const select = () => applyRuntimeChange(draft, "pi", getRuntimeCatalog({}, env));
  assert.deepEqual([select().provider, select().model, select().thinking], [spec.provider, preferred.model, "off"]);
  await call(200, { id: "pi-default", runtime: "pi", reportsTo: "ceo" }, undefined, "/api/roles");
  const created = app.registry.get("pi-default");
  assert.deepEqual([created.provider, created.model, created.thinking], [spec.provider, preferred.model, "off"]);
  await call(400, { action: "delete", provider: spec.provider });
  await call(400, { ...spec, models: [{ id: "other" }] });
  await call(200, { action: "default", provider: "deepseek", model: "deepseek-v4-pro" });
  assert.equal(select().model, "deepseek-v4-pro");
  assert.equal(applyProviderChange(select(), "openai-codex", getRuntimeCatalog({}, env)).model, "gpt-6.3-astra");
  await call(400, { action: "delete", provider: "deepseek" });
  const ultra = { action: "default", provider: "google-ai-ultra", model: "gemini-4-neon" };
  fs.writeFileSync(path.join(root, "services.json"), JSON.stringify({ services: [{ id: "pi-google-ai-ultra", controlLevel: "red_readonly" }] }));
  await call(400, ultra);
  fs.unlinkSync(path.join(root, "services.json"));
  await call(200, ultra);
  assert.equal(app.registry.get("pi-default").model, preferred.model);
  assert.equal(select().model, "gemini-4-neon");
  assert.deepEqual(read("auth")["google-ai-ultra"], auth["google-ai-ultra"]);
  fs.writeFileSync(cli, `#!${process.execPath}
    const data = require("node:fs").readFileSync(process.env.PI_CODING_AGENT_DIR + "/auth.json", "utf8");
    console.error(data);
    console.log(JSON.stringify({status:"invalid", detail:data}));
    process.exitCode = 1;`);
  const check = { action: "check", provider: "deepseek" };
  assert.equal((await call(200, check)).status, "invalid");
  assert.match((await call(400, preferred)).error, /无法确认/);
  assert.equal(read("settings").defaultModel, ultra.model);
  fs.unlinkSync(cli);
  configure(owner);
  fs.appendFileSync(path.join(root, ".env.local"), "\nPATH=" + root);
  assert.equal((await call(200, check)).status, "missing");
  assert.match((await call(400, preferred)).error, /无法确认/);
  assert.equal(read("settings").defaultModel, ultra.model);
  for (const url of ["/api/pi/providers", "/api/state", "/api/runtime-catalog?refresh=0"]) await call(200, null, undefined, url);
  await call(200, { action:"delete", provider:"deepseek" });
  assert.deepEqual(read("auth"), auth);
  fs.writeFileSync(file("models"), "{" + key);
  await call(409, spec);
});

test("Pi RPC diagnostics do not echo managed credentials", async t => {
  const { root, env, key, spec } = fixture(t);
  savePiProvider(env, spec);
  const cli = path.join(root, "test-pi");
  fs.writeFileSync(cli, `#!${process.execPath}
    import fs from "node:fs";
    const k=JSON.parse(fs.readFileSync(process.env.PI_CODING_AGENT_DIR+"/models.json")).providers.example.apiKey;
    console.log(JSON.stringify({type:"auto_retry_start",errorMessage:k}));
    console.log(JSON.stringify({type:"rpc_error",error:{message:k}}));`, { mode:0o700 });
  const events = [];
  await assert.rejects(runPiWorker({ piBin:cli, cwd:root, role:{ id:"test", provider:"example", model:"local/model-1" },
    env, prompt:"test", timeoutSec:5, onEvent:event=>events.push(event) }), err => !err.message.includes(key) && err.message.includes("[redacted]"));
  assert.ok(!JSON.stringify(events).includes(key));
});

test("Pi masks built-in and custom keys before session append, retry, cancellation and RPC delivery", async t => {
  const { root, env, key, spec } = fixture(t);
  const builtinKey = randomUUID();
  savePiProvider(env, { action: "save", provider: "deepseek", apiKey: builtinKey });
  savePiProvider(env, spec);
  const cli = path.join(root, "test-pi");
  fs.writeFileSync(cli, `#!${process.execPath}
    import fs from "node:fs";
    import { pathToFileURL } from "node:url";
    const arg = name => process.argv[process.argv.indexOf(name) + 1];
    const provider = arg("--provider");
    const read = name => JSON.parse(fs.readFileSync(process.env.PI_CODING_AGENT_DIR + "/" + name + ".json"));
    const key = read("auth")[provider]?.key || read("models").providers[provider].apiKey;
    if (process.argv.some(v => v.includes(key)) || !process.argv.includes("--extension")) process.exit(1);
    const hooks = {}, ctx = { model: { provider } };
    const register = (await import(pathToFileURL(arg("--extension")).href)).default;
    register({ on(name, fn) { hooks[name] = fn; } });
    const emit = obj => console.log(JSON.stringify(obj));
    const append = async msg => {
      const result = await hooks.message_end({ message: msg }, ctx);
      const message = result?.message || msg;
      fs.appendFileSync(arg("--session-dir") + "/history", JSON.stringify(message) + "\\n");
      emit({ type: "message_end", message });
    };
    await hooks.before_provider_request({}, ctx);
    await append({ role:"assistant", content:[], stopReason:"error", errorMessage:"503 " + key });
    emit({type:"auto_retry_start", attempt:1, errorMessage:key});
    if (process.env.TEST_CANCEL) setInterval(() => {}, 1000);
    else {
      await hooks.before_provider_request({}, ctx);
      await append({role:"assistant", content:[{type:"text", text:"ok " + key}], stopReason:"stop"});
      emit({type:"agent_settled"});
    }`, { mode: 0o700 });
  const sessionDir = path.join(root, "sessions"), history = path.join(sessionDir, "history");
  fs.mkdirSync(sessionDir);
  fs.writeFileSync(history, "prior message\n");
  const clean = data => !data.includes(key) && !data.includes(builtinKey);
  for (const provider of ["deepseek", spec.provider]) {
    const sessionId = randomUUID();
    for (const cancel of [true, false]) {
      const controller = new AbortController(), events = [];
      const before = fs.readFileSync(history, "utf8");
      const run = runPiWorker({ piBin: cli, cwd: root, sessionDir, sessionId, role: { id: "local", provider, runtime: "pi" },
        env: { ...env, TEST_CANCEL: cancel ? "1" : "" }, prompt: "test", timeoutSec: 5, signal: controller.signal,
        onEvent(event) {
          events.push(event);
          if (cancel && event.payload?.attempt) controller.abort("cancel " + (provider === "deepseek" ? builtinKey : key));
        } });
      if (cancel) await assert.rejects(run, e => e.code === "ABORTED" && clean(e.message));
      else {
        const reply = await run;
        assert.ok(reply.text === "ok [redacted]" && reply.sessionId === sessionId);
      }
      const after = fs.readFileSync(history, "utf8");
      assert.ok(after.startsWith(before) && after.slice(before.length).includes("503 [redacted]"));
      assert.ok(clean(after) && clean(JSON.stringify(events)));
    }
  }
});

test("custom Pi reasoning models preserve thinkingLevelMap across save/catalog and expose xhigh/max", t => {
  const { env, key, read } = fixture(t);
  const thinkingLevelMap = { xhigh: "xhigh", max: "max", medium: null };
  const base = {
    action: "save",
    provider: "acc-codex-pool",
    api: "openai-responses",
    baseUrl: "https://acc.example.org/v1",
    apiKey: key,
    models: [{
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      reasoning: true,
      contextWindow: 272000,
      maxTokens: 128000,
      thinkingLevelMap,
    }],
  };

  // Reject invalid keys/values or secret leak in thinkingLevelMap.
  for (const bad of [
    "xhigh",
    { ultra: "ultra" },
    { max: "" },
    { max: 123 },
    { max: "a".repeat(33) },
    { max: key },
    { max: "bad\nval" },
  ]) {
    assert.throws(() => savePiProvider(env, { ...base, models: [{ ...base.models[0], thinkingLevelMap: bad }] }));
  }

  // Save with thinkingLevelMap and verify catalog + UI dropdown options.
  savePiProvider(env, base);
  assert.deepEqual(read("models").providers["acc-codex-pool"].models[0].thinkingLevelMap, thinkingLevelMap);
  const cat1 = getRuntimeCatalog({}, env);
  const [m1] = getModelOptions(cat1, "pi", "", "acc-codex-pool");
  assert.deepEqual(m1.thinkingLevelMap, thinkingLevelMap);
  assert.deepEqual(m1.supportedThinking, ["off", "low", "high", "xhigh", "max"]);
  assert.deepEqual(
    getThinkingOptions(cat1, "pi", "gpt-6.3-astra", "", "acc-codex-pool").map(o => o.value),
    ["off", "low", "high", "xhigh", "max"],
  );
  assert.deepEqual(listPiProviders(env).providers.find(p => p.provider === "acc-codex-pool").models[0].thinkingLevelMap, thinkingLevelMap);

  // Round-trip save omitting thinkingLevelMap preserves existing map.
  const { thinkingLevelMap: _omitted, ...modelWithoutMap } = base.models[0];
  savePiProvider(env, { ...base, apiKey: "", models: [modelWithoutMap] });
  assert.deepEqual(read("models").providers["acc-codex-pool"].models[0].thinkingLevelMap, thinkingLevelMap);
  const cat2 = getRuntimeCatalog({}, env);
  assert.deepEqual(
    getThinkingOptions(cat2, "pi", "gpt-6.3-astra", "", "acc-codex-pool").map(o => o.value),
    ["off", "low", "high", "xhigh", "max"],
  );

  // Model without thinkingLevelMap keeps default ["off", "low", "medium", "high"].
  savePiProvider(env, {
    ...base,
    models: [{ id: "plain-reasoner", name: "Plain", reasoning: true, contextWindow: 128000, maxTokens: 16384 }],
  });
  const cat3 = getRuntimeCatalog({}, env);
  assert.deepEqual(
    getThinkingOptions(cat3, "pi", "plain-reasoner", "", "acc-codex-pool").map(o => o.value),
    ["off", "low", "medium", "high"],
  );
});
