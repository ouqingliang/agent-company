import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { createCompanyApp } from "../src/server.mjs";
import { defaultRoleSessionId } from "../src/storage/database.mjs";
import {
  FALLBACK_AGY_MODELS,
  getRuntimeCatalog,
  parseAgyModelsOutput,
  resetRuntimeCatalogCache,
} from "../src/execution/runtime-catalog.mjs";
import { buildAntigravityArgs } from "../src/execution/adapters/antigravity-adapter.mjs";
import { resolveModelAlias, supportsExplicitThinking } from "../src/shared/model-id.mjs";
import { resolveEffectiveRoleForSession } from "../src/core/orchestrator.mjs";
import { store } from "../ui/js/store.js";
import {
  CUSTOM_PICKER_VALUE,
  formatAliasNotice,
  formatSessionModelBadge,
  readPickerValue,
  syncCustomProviderState,
  syncSelectWithCustom,
  syncThinkingVisibility,
} from "../ui/js/model-picker.js";
import { renderRoleEditor } from "../ui/js/views/role-editor.js";
import { renderCeoSessionModelBar, resetCeoSessionModelUiState } from "../ui/js/views/ceo-office.js";

const cliFile = fileURLToPath(new URL("../bin/co.mjs", import.meta.url));
const runFile = promisify(execFile);

function makeTempDir(prefix = "company-smp-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeExecutable(filePath, script) {
  fs.writeFileSync(filePath, script, { mode: 0o755 });
  if (process.platform === "win32") {
    const cmd = filePath + ".cmd";
    fs.writeFileSync(cmd, `@"${process.execPath}" "${filePath}" %*\r\n`);
    return cmd;
  }
  return filePath;
}

function makeMockDom() {
  const els = new Map();
  const makeEl = (id = "") => ({
    id,
    value: "",
    innerHTML: "",
    textContent: "",
    style: {},
    dataset: {},
    checked: false,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
    focus() {},
    scrollIntoView() {},
    appendChild() {},
    remove() {},
    setAttribute() {},
    className: "",
  });
  return {
    els,
    doc: {
      activeElement: null,
      body: { appendChild() {} },
      createElement: () => makeEl(),
      getElementById(id) {
        if (!els.has(id)) els.set(id, makeEl(id));
        return els.get(id);
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    },
  };
}

function withMockDocument(doc, fn) {
  const prev = globalThis.document;
  globalThis.document = doc;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
}

async function withMockDocumentAsync(doc, fn) {
  const prev = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.document = doc;
  globalThis.requestAnimationFrame = () => 0;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  }
}

test("SMP-1. Legacy role_sessions migration and one-time model backfill", () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, "legacy.db");

  // Create a legacy DB lacking model_runtime / model_provider / model_id / model_thinking
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    CREATE TABLE role_sessions (
      id TEXT PRIMARY KEY,
      role_id TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'topic',
      status TEXT NOT NULL DEFAULT 'active',
      runtime TEXT,
      provider_session_id TEXT,
      context_hash TEXT,
      turn_count INTEGER NOT NULL DEFAULT 0,
      cwd TEXT DEFAULT '',
      resource_locks_json TEXT DEFAULT '[]',
      last_summary TEXT DEFAULT '',
      created_by TEXT NOT NULL DEFAULT 'owner',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT
    );
    INSERT INTO role_sessions (id, role_id, title, kind, status, runtime, provider_session_id, created_at, updated_at)
    VALUES ('sess-default-ceo', 'ceo', '默认会话', 'default', 'active', 'codex', 'thr-legacy-1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    INSERT INTO role_sessions (id, role_id, title, kind, status, runtime, provider_session_id, created_at, updated_at)
    VALUES ('sess-old-topic', 'ceo', '老话题', 'topic', 'active', 'codex', 'thr-legacy-2', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z');
  `);
  rawDb.close();

  const wsDir = path.join(dir, "workspaces", "ceo");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, "AGENTS.md"), "CEO role.\n");
  const rolesDir = path.join(dir, "roles", "ceo");
  fs.mkdirSync(rolesDir, { recursive: true });
  fs.writeFileSync(
    path.join(rolesDir, "role.json"),
    JSON.stringify({
      id: "ceo",
      name: "CEO",
      tier: 1,
      reportsTo: "owner",
      runtime: "codex",
      provider: "openai-codex",
      model: "gpt-6.3-astra",
      thinking: "high",
      enabled: true,
    })
  );

  const app = createCompanyApp({ companyDir: dir, dbPath, startBackground: false });
  try {
    const cols = new Set(app.db.db.prepare("PRAGMA table_info(role_sessions)").all().map((c) => c.name));
    for (const c of ["model_runtime", "model_provider", "model_id", "model_thinking"]) {
      assert.ok(cols.has(c), `missing column ${c}`);
    }
    const def = app.db.getRoleSession("sess-default-ceo");
    const oldTopic = app.db.getRoleSession("sess-old-topic");
    assert.equal(def.model_runtime, "codex");
    assert.equal(def.model_provider, "openai-codex");
    assert.equal(def.model_id, "gpt-6.3-astra");
    assert.equal(def.model_thinking, "high");
    assert.equal(oldTopic.model_runtime, "codex");
    assert.equal(oldTopic.model_id, "gpt-6.3-astra");
    assert.equal(oldTopic.provider_session_id, "thr-legacy-2");

    // Changing CEO default model must NOT affect already backfilled sessions
    const ceo = app.registry.get("ceo");
    app.registry.saveRole({ ...ceo, runtime: "antigravity-cli", provider: "google", model: "gemini-4-neon-high", thinking: "high" });
    app.db.backfillRoleSessionModels(app.registry.list());
    assert.equal(app.db.getRoleSession("sess-default-ceo").model_runtime, "codex");
    assert.equal(app.db.getRoleSession("sess-old-topic").model_runtime, "codex");
    assert.equal(app.db.getRoleSession("sess-old-topic").model_id, "gpt-6.3-astra");

    // New topic created after change inherits NEW CEO default
    const newTopic = app.orchestrator.createRoleTopicSession("ceo", { title: "新话题" });
    assert.equal(newTopic.modelRuntime, "antigravity-cli");
    assert.equal(newTopic.modelProvider, "google");
    assert.equal(newTopic.modelId, "gemini-4-neon-high");
    assert.equal(newTopic.modelThinking, "high");
  } finally {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SMP-2. Parallel sessions use independent models/runtimes; same-runtime switch resumes, cross-runtime resets only target", async (t) => {
  const dir = makeTempDir();
  const logFile = path.join(dir, "invocations.jsonl");

  const codexDriver = makeExecutable(
    path.join(dir, "fake-codex.cjs"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const sess = process.env.AGENT_COMPANY_SESSION_ID || "";
const argv = process.argv.slice(2);
const resumeIdx = argv.indexOf("resume");
const modelIdx = argv.indexOf("-m");
const model = modelIdx >= 0 ? argv[modelIdx + 1] : "";
const threadId = resumeIdx >= 0 ? argv[argv.length - 2] : "codex-thr-" + sess;
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ runtime: "codex", sess, model, argv, resumed: resumeIdx >= 0, threadId }) + "\\n");
fs.readFileSync(0, "utf8");
console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "CODEX_OK:" + sess + ":" + model } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
`
  );

  const agyDriver = makeExecutable(
    path.join(dir, "fake-agy.cjs"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const sess = process.env.AGENT_COMPANY_SESSION_ID || "";
const argv = process.argv.slice(2);
const modelIdx = argv.indexOf("--model");
const convIdx = argv.indexOf("--conversation");
const model = modelIdx >= 0 ? argv[modelIdx + 1] : "";
const convId = convIdx >= 0 ? argv[convIdx + 1] : "agy-conv-" + sess;
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ runtime: "antigravity-cli", sess, model, argv, resumed: convIdx >= 0, convId }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.once("line", () => {
  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: convId, response: "AGY_OK:" + sess + ":" + model, usage: { input_tokens: 8, output_tokens: 4 } } }));
  process.exit(0);
});
`
  );

  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const cfg = app.configStore.loadConfig();
  cfg.runtimeDefaults = { ...cfg.runtimeDefaults, codexBin: codexDriver, antigravityBin: agyDriver };
  app.configStore.saveConfig(cfg);
  app.registry.saveRole({
    id: "ceo",
    name: "CEO",
    tier: 1,
    reportsTo: "owner",
    runtime: "codex",
    provider: "openai-codex",
    model: "gpt-6.3-astra",
    thinking: "high",
    maxConcurrency: 3,
    enabled: true,
    agentsMd: "Lead.",
  });

  const sessA = app.orchestrator.createRoleTopicSession("ceo", {
    title: "话题 A",
    modelRuntime: "codex",
    modelProvider: "openai-codex",
    modelId: "gpt-6.3-astra",
    modelThinking: "high",
  });
  const sessB = app.orchestrator.createRoleTopicSession("ceo", {
    title: "话题 B",
    modelRuntime: "antigravity-cli",
    modelProvider: "google",
    modelId: "gemini-4-neon-high",
    modelThinking: "high",
  });

  // Run both in parallel with different runtimes/models
  await Promise.all([
    app.orchestrator.executeRoleRun({ roleId: "ceo", sessionId: sessA.id, prompt: "hi A", cwd: dir }),
    app.orchestrator.executeRoleRun({ roleId: "ceo", sessionId: sessB.id, prompt: "hi B", cwd: dir }),
  ]);

  const after1A = app.db.getRoleSession(sessA.id);
  const after1B = app.db.getRoleSession(sessB.id);
  assert.equal(after1A.provider_session_id, `codex-thr-${sessA.id}`);
  assert.equal(after1B.provider_session_id, `agy-conv-${sessB.id}`);

  // Change CEO global default — must NOT affect A or B
  const ceo = app.registry.get("ceo");
  app.registry.saveRole({ ...ceo, runtime: "mock", provider: "mock", model: "mock-1", thinking: "low" });

  // Same-runtime switch on A (model & thinking) must PRESERVE provider_session_id and resume
  const sameRes = app.orchestrator.updateRoleSessionModel("ceo", sessA.id, {
    runtime: "codex",
    model: "gpt-6.1-terra",
    thinking: "low",
  });
  assert.equal(sameRes.willResetProviderSession, false);
  assert.equal(app.db.getRoleSession(sessA.id).provider_session_id, `codex-thr-${sessA.id}`);

  await app.orchestrator.executeRoleRun({ roleId: "ceo", sessionId: sessA.id, prompt: "hi A2", cwd: dir });
  const runs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const a2 = runs.find((r) => r.sess === sessA.id && r.model === "gpt-6.1-terra");
  assert.ok(a2, "Session A second run must use gpt-6.1-terra");
  assert.equal(a2.resumed, true, "Same-runtime switch must resume original provider_session_id");

  // Cross-runtime switch on A must reset ONLY A, leaving B untouched
  const crossRes = app.orchestrator.updateRoleSessionModel("ceo", sessA.id, {
    runtime: "antigravity-cli",
    model: "gemini-4-neon-xhigh",
  });
  assert.equal(crossRes.willResetProviderSession, true);
  assert.equal(crossRes.effectiveModel.thinking, "xhigh");
  assert.equal(app.db.getRoleSession(sessA.id).provider_session_id, null);
  assert.equal(app.db.getRoleSession(sessB.id).provider_session_id, `agy-conv-${sessB.id}`);

  await app.orchestrator.executeRoleRun({ roleId: "ceo", sessionId: sessA.id, prompt: "hi A3", cwd: dir });
  const runs2 = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const a3 = runs2.find((r) => r.sess === sessA.id && r.runtime === "antigravity-cli");
  assert.ok(a3, "Session A third run must execute on antigravity-cli");
  assert.equal(a3.resumed, false, "Cross-runtime switch must open fresh provider thread");
  assert.equal(a3.model, "gemini-4-neon-xhigh");
  assert.equal(app.db.getRoleSession(sessB.id).provider_session_id, `agy-conv-${sessB.id}`);

  // Direct helper fallback check
  const bareRole = { id: "r1", runtime: "codex", provider: "openai-codex", model: "gpt-6.3-astra", thinking: "high" };
  assert.equal(resolveEffectiveRoleForSession(bareRole, null), bareRole);
  assert.equal(resolveEffectiveRoleForSession(bareRole, { model_runtime: "" }), bareRole);
});

test("SMP-3. PATCH /api/sessions/:id/model validation, permissions, alias, CLI flags", async (t) => {
  const prevTok = process.env.AGENT_COMPANY_AUTH_TOKEN;
  process.env.AGENT_COMPANY_AUTH_TOKEN = "smp-tok";
  t.after(() => {
    if (prevTok === undefined) delete process.env.AGENT_COMPANY_AUTH_TOKEN;
    else process.env.AGENT_COMPANY_AUTH_TOKEN = prevTok;
  });
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, ".env.local"), "AGENT_COMPANY_AUTH_TOKEN=smp-tok\n");
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "codex", model: "gpt-6.3-astra", thinking: "high", agentsMd: "CEO" });
  app.registry.saveRole({ id: "worker-a", name: "Worker A", tier: 3, reportsTo: "ceo", runtime: "mock", model: "mock-1", thinking: "low", agentsMd: "Work" });
  await app.checksReady;
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(() => {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const api = async (method, urlPath, body, callerRole = "owner") => {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: {
        Authorization: "Bearer smp-tok",
        "Content-Type": "application/json",
        "x-caller-role": callerRole,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  // Create topic with explicit model override via API
  const created = await api("POST", "/api/roles/ceo/sessions", {
    title: "自定义模型话题",
    runtime: "antigravity-cli",
    model: "gemini-4-neon-medium",
    thinking: "medium",
  });
  assert.equal(created.status, 200);
  const sid = created.data.session.id;
  assert.equal(created.data.session.modelRuntime, "antigravity-cli");
  assert.equal(created.data.session.modelId, "gemini-4-neon-medium");

  // Unauthorized caller blocked
  const forbidden = await api("PATCH", `/api/sessions/${sid}/model`, { runtime: "codex", model: "gpt-6.3-astra" }, "worker-a");
  assert.equal(forbidden.status, 403);

  // Invalid runtime / empty model / mismatched fixed thinking -> 400
  assert.equal((await api("PATCH", `/api/sessions/${sid}/model`, { runtime: "bogus-rt" })).status, 400);
  assert.equal((await api("PATCH", `/api/sessions/${sid}/model`, { model: "" })).status, 400);
  assert.equal(
    (await api("PATCH", `/api/sessions/${sid}/model`, { runtime: "antigravity-cli", model: "gemini-4-neon-high", thinking: "low" })).status,
    400
  );

  // Alias mapping explicitly reported
  app.db.updateRoleSession(sid, { providerSessionId: "agy-conv-prev", runtime: "antigravity-cli" });
  const aliased = await api("PATCH", `/api/roles/ceo/sessions/${sid}/model`, {
    runtime: "codex",
    model: "gpt-6.2-sol",
    thinking: "high",
  });
  assert.equal(aliased.status, 200);
  assert.equal(aliased.data.aliasedFrom, "gpt-6.2-sol");
  assert.equal(aliased.data.effectiveModel.model, "gpt-6.3-astra");
  assert.equal(aliased.data.willResetProviderSession, true);
  assert.equal(aliased.data.session.provider_session_id, null);

  // Updating CEO default via POST /api/roles leaves existing session untouched
  const roleRes = await api("POST", "/api/roles", {
    id: "ceo",
    name: "CEO",
    tier: 1,
    reportsTo: "owner",
    runtime: "mock",
    provider: "mock",
    model: "mock-fast",
    thinking: "low",
  });
  assert.equal(roleRes.status, 200);
  assert.equal(app.db.getRoleSession(sid).model_runtime, "codex");
  assert.equal(app.db.getRoleSession(sid).model_id, "gpt-6.3-astra");

  // Archived session rejects model switch
  assert.equal((await api("PATCH", `/api/sessions/${sid}`, { status: "archived" })).status, 200);
  assert.equal((await api("PATCH", `/api/sessions/${sid}/model`, { runtime: "mock", model: "mock-1" })).status, 400);

  // CLI: co session new --topic with explicit model flags + co session list
  const env = {
    ...process.env,
    AGENT_HQ_DIR: dir,
    AGENT_COMPANY_DIR: dir,
    AGENT_COMPANY_URL: base,
    AGENT_COMPANY_AUTH_TOKEN: "smp-tok",
    AGENT_COMPANY_CALLER_ROLE: "owner",
  };
  delete env.AGENT_COMPANY_WORKER_TOKEN;
  const { stdout: newOut } = await runFile(
    process.execPath,
    [cliFile, "session", "new", "ceo", "--topic", "CLI话题", "--runtime", "codex", "--provider", "openai-codex", "--model", "gpt-6.1-terra", "--thinking", "low"],
    { env }
  );
  const cliCreated = JSON.parse(newOut);
  assert.equal(cliCreated.session.modelRuntime, "codex");
  assert.equal(cliCreated.session.modelId, "gpt-6.1-terra");
  const { stdout: listOut } = await runFile(process.execPath, [cliFile, "session", "list", "ceo"], { env });
  assert.match(listOut, /codex\/gpt-6\.1-terra/);

  // Ensure default CEO session exists & matches initial role snapshot
  assert.ok(app.db.getRoleSession(defaultRoleSessionId("ceo")));
});

test("SMP-4. Real FALLBACK_AGY_MODELS, supportsExplicitThinking parity, and non-blocking startup warmup", async () => {
  const ids = new Set(FALLBACK_AGY_MODELS.map((m) => m.id));
  assert.equal(FALLBACK_AGY_MODELS.length, 23);
  for (const removed of [
    "gemini-pro-orchestrator-argon",
    "gemini-4-argon-high",
    "gemini-3.8-flash-high",
    "gemini-3.8-flash-medium",
    "gemini-3.8-flash-low",
    "gpt-oss-120b-medium",
  ]) {
    assert.equal(ids.has(removed), false, `Removed fake model ${removed} must not remain`);
  }
  assert.equal(supportsExplicitThinking("antigravity-cli", "gemini-4-neon-high"), false);
  assert.equal(supportsExplicitThinking("antigravity-cli", "gemini-pro-orchestrator-neon"), false);
  assert.equal(supportsExplicitThinking("antigravity-cli", "gemini-4-custom"), true);
  assert.equal(supportsExplicitThinking("codex", "gpt-6.3-astra"), true);
  assert.equal(supportsExplicitThinking("pi", "deepseek-flash"), true);

  // Verify parity with buildAntigravityArgs
  const suffixedArgs = buildAntigravityArgs({ role: { model: "gemini-4-neon-high", thinking: "high" } });
  assert.equal(suffixedArgs.includes("--effort"), false);
  const orchArgs = buildAntigravityArgs({ role: { model: "gemini-pro-orchestrator-neon", thinking: "high" } });
  assert.equal(orchArgs.includes("--effort"), false);
  const customArgs = buildAntigravityArgs({ role: { model: "gemini-4-custom", thinking: "high" } });
  assert.equal(customArgs.includes("--effort"), true);

  assert.deepEqual(resolveModelAlias("gpt-6.2-sol"), { model: "gpt-6.3-astra", aliasedFrom: "gpt-6.2-sol" });
  const parsed = parseAgyModelsOutput("Fetching...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n");
  assert.equal(parsed.length, 2);

  // Slow AGY CLI must NOT block server listen
  resetRuntimeCatalogCache();
  const dir = makeTempDir();
  const slowAgy = makeExecutable(
    path.join(dir, "slow-agy.cjs"),
    `#!/usr/bin/env node\nsetTimeout(() => { console.log("gemini-4-neon-high\\tGemini Neon (High)"); process.exit(0); }, 2500);\n`
  );
  const cfgPath = path.join(dir, "company.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ name: "Warmup Test", runtimeDefaults: { antigravityBin: slowAgy } }));
  const t0 = Date.now();
  const app = createCompanyApp({ companyDir: dir, startBackground: true });
  try {
    await app.checksReady;
    await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
    assert.ok(Date.now() - t0 < 1500, "startup warmup must not block server listen");
  } finally {
    app.close();
    resetRuntimeCatalogCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SMP-5. UI model picker eliminates datalist, hides fake AGY thinking, shows CEO hint and session bar", () => {
  const root = path.resolve(import.meta.dirname, "..");
  for (const rel of ["ui/js/model-picker.js", "ui/js/views/role-editor.js", "ui/js/views/modals.js", "ui/js/views/ceo-office.js"]) {
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    assert.equal(src.includes("<datalist"), false, `${rel} must not contain <datalist>`);
  }

  // Alias notice & badge formatting
  assert.equal(formatAliasNotice("gpt-6.2-sol"), "已将历史别名 gpt-6.2-sol 映射为 gpt-6.3-astra");
  assert.equal(formatAliasNotice("gpt-6.3-astra"), "");
  assert.equal(
    formatSessionModelBadge({ modelRuntime: "antigravity-cli", modelId: "gemini-4-neon-high", modelThinking: "high" }),
    "antigravity-cli · gemini-4-neon-high"
  );
  assert.equal(
    formatSessionModelBadge({ modelRuntime: "codex", modelId: "gpt-6.3-astra", modelThinking: "xhigh" }),
    "codex · gpt-6.3-astra · xhigh"
  );

  // Custom model toggle & thinking visibility
  const { doc, els } = makeMockDom();
  const sel = doc.getElementById("mSel");
  const customInput = doc.getElementById("mCustom");
  const customWrap = doc.getElementById("mWrap");
  const res1 = syncSelectWithCustom({
    selectEl: sel,
    customInputEl: customInput,
    customWrapEl: customWrap,
    options: [{ value: "gpt-6.3-astra", label: "GPT-6.3 Astra" }],
    currentValue: "gpt-6.3-astra",
    customOptionLabel: "自定义模型 ID…",
  });
  assert.equal(res1.isCustom, false);
  assert.equal(readPickerValue(sel, customInput), "gpt-6.3-astra");
  assert.match(sel.innerHTML, /__custom__/);

  sel.value = CUSTOM_PICKER_VALUE;
  customInput.value = "my-custom-id";
  assert.equal(readPickerValue(sel, customInput), "my-custom-id");

  const tSel = doc.getElementById("tSel");
  const tHint = doc.getElementById("tHint");
  const tWrap = doc.getElementById("tWrap");
  assert.equal(syncThinkingVisibility({ selectEl: tSel, hintEl: tHint, wrapEl: tWrap, runtimeId: "antigravity-cli", modelId: "gemini-4-neon-high" }), false);
  assert.equal(tSel.style.display, "none");
  assert.equal(tHint.style.display, "");
  assert.match(tHint.textContent, /由模型名决定/);
  assert.equal(syncThinkingVisibility({ selectEl: tSel, hintEl: tHint, wrapEl: tWrap, runtimeId: "codex", modelId: "gpt-6.3-astra" }), true);
  assert.equal(tSel.style.display, "");
  assert.equal(tHint.style.display, "none");

  // role-editor shows CEO default hint only for ceo
  const catalog = getRuntimeCatalog({}, {}, { probeLiveCli: false });
  const prevCat = store.runtimeCatalog;
  const prevEmps = store.employees;
  const prevDetails = store.roleDetails;
  const prevView = store.ceoViewMode;
  const prevSessId = store.selectedCeoSessionId;
  const prevSessions = store.ceoSessions;
  const prevArchived = store.ceoArchivedSessions;
  try {
    store.runtimeCatalog = catalog;
    const ceo = { id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "antigravity-cli", provider: "google", model: "gemini-4-neon-high", thinking: "high", agentsMd: "Hi", triggers: [] };
    const dev = { id: "dev", name: "Dev", tier: 3, reportsTo: "ceo", runtime: "codex", provider: "openai-codex", model: "gpt-6.3-astra", thinking: "high", agentsMd: "Code", triggers: [] };
    store.employees = [ceo, dev];
    store.roleDetails = { ceo: { role: ceo }, dev: { role: dev } };
    withMockDocument(doc, () => {
      const box = doc.getElementById("editorBox");
      renderRoleEditor(box, ceo, { onSaved() {} });
      assert.match(box.innerHTML, /新建话题/);
      assert.equal(els.get("edThinking").style.display, "none");
      assert.equal(els.get("edThinkingHint").style.display, "");

      renderRoleEditor(box, dev, { onSaved() {} });
      assert.doesNotMatch(box.innerHTML, /新建话题/);
      assert.equal(els.get("edThinking").style.display, "");

      // CEO session model bar: overview clears, archived is readonly, active shows selects
      store.ceoSessions = [
        { id: "sess-a", title: "A", kind: "topic", status: "active", modelRuntime: "antigravity-cli", modelProvider: "google", modelId: "gemini-4-neon-high", modelThinking: "high" },
      ];
      store.ceoArchivedSessions = [
        { id: "sess-old", title: "Old", kind: "topic", status: "archived", modelRuntime: "codex", modelProvider: "openai-codex", modelId: "gpt-6.3-astra", modelThinking: "high" },
      ];
      store.ceoViewMode = "overview";
      assert.equal(renderCeoSessionModelBar({ force: true }), "");

      store.ceoViewMode = "topic";
      store.selectedCeoSessionId = "sess-old";
      const roHtml = renderCeoSessionModelBar({ force: true });
      assert.match(roHtml, /只读/);
      assert.doesNotMatch(roHtml, /<select/);

      store.selectedCeoSessionId = "sess-a";
      const activeHtml = renderCeoSessionModelBar({ force: true });
      assert.match(activeHtml, /sessModelRuntime/);
      assert.match(activeHtml, /sessModelId/);
      assert.equal(els.get("sessModelThinking").style.display, "none");
      assert.match(els.get("sessModelThinkingHint").textContent, /由模型名决定/);
    });
  } finally {
    store.runtimeCatalog = prevCat;
    store.employees = prevEmps;
    store.roleDetails = prevDetails;
    store.ceoViewMode = prevView;
    store.selectedCeoSessionId = prevSessId;
    store.ceoSessions = prevSessions;
    store.ceoArchivedSessions = prevArchived;
  }
});

test("SMP-6 (B-P1-1). Full 4-tuple backfill & strict session snapshot isolation", (t) => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, "b-p1-1.db");
  const wsDir = path.join(dir, "workspaces", "ceo");
  const rolesDir = path.join(dir, "roles", "ceo");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(rolesDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, "AGENTS.md"), "CEO.\n");
  // Legacy role omitting provider & thinking
  fs.writeFileSync(
    path.join(rolesDir, "role.json"),
    JSON.stringify({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "codex", model: "gpt-6.3-astra", enabled: true })
  );

  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    CREATE TABLE role_sessions (
      id TEXT PRIMARY KEY, role_id TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'topic',
      status TEXT NOT NULL DEFAULT 'active', runtime TEXT, provider_session_id TEXT,
      model_runtime TEXT, model_provider TEXT, model_id TEXT, model_thinking TEXT,
      context_hash TEXT, turn_count INTEGER NOT NULL DEFAULT 0, cwd TEXT DEFAULT '',
      resource_locks_json TEXT DEFAULT '[]', last_summary TEXT DEFAULT '', created_by TEXT NOT NULL DEFAULT 'owner',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT
    );
    INSERT INTO role_sessions (id, role_id, title, kind, status, runtime, created_at, updated_at)
    VALUES ('sess-partial-1', 'ceo', '旧话题', 'topic', 'active', 'codex', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  `);
  rawDb.close();

  const app = createCompanyApp({ companyDir: dir, dbPath, startBackground: false });
  t.after(() => {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const pinned = app.db.getRoleSession("sess-partial-1");
  assert.equal(pinned.model_runtime, "codex");
  assert.equal(pinned.model_provider, "openai-codex");
  assert.equal(pinned.model_id, "gpt-6.3-astra");
  assert.equal(pinned.model_thinking, "medium");

  // Later update role to add different provider/thinking/model — old session MUST NOT drift
  const updatedRole = app.registry.saveRole({
    ...app.registry.get("ceo"),
    provider: "custom-new-provider",
    model: "gpt-6.1-terra",
    thinking: "xhigh",
  });
  const eff = resolveEffectiveRoleForSession(updatedRole, app.db.getRoleSession("sess-partial-1"));
  assert.equal(eff.runtime, "codex");
  assert.equal(eff.provider, "openai-codex");
  assert.equal(eff.model, "gpt-6.3-astra");
  assert.equal(eff.thinking, "medium");

  // Even a partial pinned object with model_runtime set must NEVER dynamically inherit mutated role fields
  const partialEff = resolveEffectiveRoleForSession(updatedRole, { model_runtime: "codex" });
  assert.equal(partialEff.provider, "");
  assert.equal(partialEff.model, "");
  assert.equal(partialEff.thinking, "");
});

test("SMP-7 (B-P1-2). Cross-runtime epoch bump without provider_session_id & default legacy thread reset", (t) => {
  const dir = makeTempDir();
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "codex", provider: "openai-codex", model: "gpt-6.3-astra", thinking: "high", agentsMd: "CEO" });

  // Unstarted topic (no provider_session_id yet) switching runtime MUST still bump its own epoch only
  const t1 = app.orchestrator.createRoleTopicSession("ceo", { title: "未首跑话题1" });
  const t2 = app.orchestrator.createRoleTopicSession("ceo", { title: "未首跑话题2" });
  const e1Before = app.orchestrator._getSessionEpoch("ceo", t1.id);
  const e2Before = app.orchestrator._getSessionEpoch("ceo", t2.id);
  const res1 = app.orchestrator.updateRoleSessionModel("ceo", t1.id, { runtime: "antigravity-cli", model: "gemini-4-neon-high" });
  assert.equal(res1.willResetProviderSession, false);
  assert.notEqual(app.orchestrator._getSessionEpoch("ceo", t1.id), e1Before, "runtimeChanged without provider_session_id must bump epoch");
  assert.equal(app.orchestrator._getSessionEpoch("ceo", t2.id), e2Before, "sibling topic epoch must stay untouched");
  assert.equal(app.db.getRoleSession(t1.id).runtime, "antigravity-cli");

  // Default session with empty role_sessions.provider_session_id but legacy employee_sessions thread
  const defId = defaultRoleSessionId("ceo");
  app.db.updateRoleSession(defId, { providerSessionId: null, runtime: "codex" });
  app.db.db.prepare(
    `INSERT OR REPLACE INTO employee_sessions (role_id, active_session_id, runtime, turn_count, created_at, updated_at)
     VALUES ('ceo', 'legacy-codex-thr-99', 'codex', 3, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`
  ).run();
  const defEpochBefore = app.orchestrator._getSessionEpoch("ceo", defId);
  const defRes = app.orchestrator.updateRoleSessionModel("ceo", defId, { runtime: "antigravity-cli", model: "gemini-4-neon-high" });
  assert.equal(defRes.willResetProviderSession, true);
  assert.notEqual(app.orchestrator._getSessionEpoch("ceo", defId), defEpochBefore);
  assert.equal(app.db.getActiveSession("ceo"), null, "legacy employee_sessions row must be cleared");
  assert.equal(app.db.getRoleSession(defId).runtime, "antigravity-cli");
  assert.ok(app.db.listSessionHistory("ceo", 5).some((h) => h.session_id === "legacy-codex-thr-99"));
});

test("SMP-8 (B-P1-3). Soft-inject requires exact 4-tuple (runtime, provider, model, thinking) match", async (t) => {
  const dir = makeTempDir();
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  t.after(() => {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock", provider: "mock", model: "mock-1", thinking: "low", agentsMd: "CEO" });
  const sess = app.orchestrator.createRoleTopicSession("ceo", {
    title: "注入校验",
    modelRuntime: "mock",
    modelProvider: "mock",
    modelId: "mock-1",
    modelThinking: "low",
  });
  const realCwd = fs.realpathSync(dir);
  let injectCalls = 0;
  const registerFakeChannel = (fields) => {
    app.orchestrator.activeSessionChannels.set(sess.id, {
      supportsSoftInject: true,
      roleId: "ceo",
      roleSessionId: sess.id,
      cwd: realCwd,
      runId: "run-fake-host",
      inject() {
        injectCalls++;
        return { accepted: true, promise: Promise.resolve({ text: "INJECTED", sessionId: "s-inj" }) };
      },
      ...fields,
    });
  };

  // Mismatched thinking -> must NOT inject
  registerFakeChannel({ runtime: "mock", provider: "mock", model: "mock-1", thinking: "high" });
  await app.orchestrator.executeRoleRun({ roleId: "ceo", sessionId: sess.id, triggerType: "owner_chat", prompt: "hi thinking mismatch", cwd: dir });
  assert.equal(injectCalls, 0, "thinking mismatch must reject soft-inject");

  // Mismatched provider -> must NOT inject
  registerFakeChannel({ runtime: "mock", provider: "other-provider", model: "mock-1", thinking: "low" });
  await app.orchestrator.executeRoleRun({ roleId: "ceo", sessionId: sess.id, triggerType: "owner_chat", prompt: "hi provider mismatch", cwd: dir });
  assert.equal(injectCalls, 0, "provider mismatch must reject soft-inject");

  // Missing provider/thinking fields -> must NOT inject
  registerFakeChannel({ runtime: "mock", model: "mock-1" });
  await app.orchestrator.executeRoleRun({ roleId: "ceo", sessionId: sess.id, triggerType: "owner_chat", prompt: "hi missing fields", cwd: dir });
  assert.equal(injectCalls, 0, "missing 4-tuple fields must reject soft-inject");

  app.orchestrator.activeSessionChannels.delete(sess.id);
});

test("SMP-9 & SMP-10 (B-P1-4 & B-P1-5). No DB write before 403 auth; atomic composite PATCH", async (t) => {
  const prevTok = process.env.AGENT_COMPANY_AUTH_TOKEN;
  process.env.AGENT_COMPANY_AUTH_TOKEN = "smp-tok-2";
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, ".env.local"), "AGENT_COMPANY_AUTH_TOKEN=smp-tok-2\n");
  const app = createCompanyApp({ companyDir: dir, startBackground: false });
  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "codex", model: "gpt-6.3-astra", thinking: "high", agentsMd: "CEO" });
  app.registry.saveRole({ id: "worker-a", name: "Worker A", tier: 3, reportsTo: "ceo", runtime: "mock", model: "mock-1", thinking: "low", agentsMd: "Work" });
  await app.checksReady;
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(() => {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevTok === undefined) delete process.env.AGENT_COMPANY_AUTH_TOKEN;
    else process.env.AGENT_COMPANY_AUTH_TOKEN = prevTok;
  });

  const api = async (method, urlPath, body, callerRole = "owner") => {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: { Authorization: "Bearer smp-tok-2", "Content-Type": "application/json", "x-caller-role": callerRole },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  // B-P1-4: unauthorized PATCH /api/sessions/sess-default-ceo/model -> 403 and NO row written
  const defId = defaultRoleSessionId("ceo");
  assert.equal(app.db.getRoleSession(defId), null);
  const denied = await api("PATCH", `/api/sessions/${defId}/model`, { runtime: "mock", model: "mock-1" }, "worker-a");
  assert.equal(denied.status, 403);
  assert.equal(app.db.getRoleSession(defId), null, "403 must never insert default session row");

  // Direct composite PATCH on non-persisted default session: 403 zero-write, 404 unknown, 200 creates atomically
  const deniedComp = await api("PATCH", `/api/sessions/${defId}`, { projectSlug: "proj-x", model: "gpt-6.1-terra" }, "worker-a");
  assert.equal(deniedComp.status, 403);
  assert.equal(app.db.getRoleSession(defId), null, "403 composite PATCH must never insert default session row");
  const unknownComp = await api("PATCH", `/api/sessions/sess-no-such-id`, { title: "x" });
  assert.equal(unknownComp.status, 404);
  const okDefComp = await api("PATCH", `/api/sessions/${defId}`, { projectSlug: "proj-x", runtime: "codex", model: "gpt-6.1-terra", thinking: "low" });
  assert.equal(okDefComp.status, 200);
  assert.equal(app.db.getRoleSession(defId).project_slug, "proj-x");
  assert.equal(app.db.getRoleSession(defId).model_id, "gpt-6.1-terra");

  // B-P1-5: composite PATCH with valid title + invalid model fails atomically (zero write, zero broadcast)
  const topic = app.orchestrator.createRoleTopicSession("ceo", { title: "原标题", modelRuntime: "codex", modelProvider: "openai-codex", modelId: "gpt-6.3-astra", modelThinking: "high" });
  let broadcasts = 0;
  const onSse = (ev) => { if (ev.type === "sessions_updated") broadcasts++; };
  app.orchestrator.on("sse", onSse);
  try {
    const bad1 = await api("PATCH", `/api/roles/ceo/sessions/${topic.id}`, { title: "新标题不应落库", runtime: "no-such-rt" });
    assert.equal(bad1.status, 400);
    assert.equal(app.db.getRoleSession(topic.id).title, "原标题");
    assert.equal(app.db.getRoleSession(topic.id).model_runtime, "codex");
    assert.equal(broadcasts, 0);

    const bad2 = await api("PATCH", `/api/sessions/${topic.id}`, { title: "归档冲突标题", status: "archived", model: "gpt-6.1-terra" });
    assert.equal(bad2.status, 400);
    assert.equal(app.db.getRoleSession(topic.id).status, "active");
    assert.equal(app.db.getRoleSession(topic.id).title, "原标题");
    assert.equal(broadcasts, 0);

    // Valid composite PATCH commits atomically with 1 broadcast
    const good = await api("PATCH", `/api/sessions/${topic.id}`, { title: "原子新标题", model: "gpt-6.1-terra", thinking: "low" });
    assert.equal(good.status, 200);
    assert.equal(good.data.session.title, "原子新标题");
    assert.equal(good.data.session.modelId, "gpt-6.1-terra");
    assert.equal(broadcasts, 1);
  } finally {
    app.orchestrator.off("sse", onSse);
  }
});

test("SMP-11 (E2E-1/2 & F-P1-1~5). Session model bar rollback, persistent notice, archive priority, custom model/provider sync", async () => {
  const catalog = getRuntimeCatalog({}, {}, { probeLiveCli: false });
  const prevCat = store.runtimeCatalog;
  const prevEmps = store.employees;
  const prevView = store.ceoViewMode;
  const prevSessId = store.selectedCeoSessionId;
  const prevSessions = store.ceoSessions;
  const prevArchived = store.ceoArchivedSessions;
  const prevFetch = globalThis.fetch;
  resetCeoSessionModelUiState();
  try {
    store.runtimeCatalog = catalog;
    store.employees = [{ id: "ceo", name: "CEO", runtime: "codex", provider: "openai-codex", model: "gpt-6.3-astra", thinking: "high" }];
    store.ceoSessions = [
      { id: "sess-ui-a", title: "A", kind: "topic", status: "active", runtime: "codex", provider_session_id: "thr-1", modelRuntime: "codex", modelProvider: "openai-codex", modelId: "gpt-6.3-astra", modelThinking: "high" },
      { id: "sess-ui-b", title: "B", kind: "topic", status: "active", runtime: "mock", modelRuntime: "mock", modelProvider: "mock", modelId: "mock-1", modelThinking: "low" },
    ];
    store.ceoArchivedSessions = [];
    store.ceoViewMode = "topic";
    store.selectedCeoSessionId = "sess-ui-a";

    const { doc, els } = makeMockDom();
    const box = doc.getElementById("ceoSessionModelBarBox");
    box.contains = (el) => el === els.get("sessModelIdCustom");

    await withMockDocumentAsync(doc, async () => {
      // 1) A -> B (success with cross-engine notice) -> redraw preserves notice -> switch to B has no leak
      renderCeoSessionModelBar({ force: true });
      let failNext = false;
      globalThis.fetch = async (url, opts) => {
        const body = JSON.parse(opts.body);
        if (failNext) {
          return { ok: false, status: 400, json: async () => ({ error: "模型不可用" }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            willResetProviderSession: true,
            aliasedFrom: null,
            effectiveModel: body,
            session: {
              ...store.ceoSessions[0],
              runtime: body.runtime,
              provider_session_id: null,
              modelRuntime: body.runtime,
              modelProvider: body.provider,
              modelId: body.model,
              modelThinking: body.thinking,
            },
          }),
        };
      };

      els.get("sessModelRuntime").value = "antigravity-cli";
      await els.get("sessModelRuntime").onchange();
      assert.match(els.get("sessModelNotice").textContent, /跨引擎切换仅重开本话题底层上下文/);

      // Simulate SSE sessions_updated redraw — notice MUST persist (E2E-2)
      renderCeoSessionModelBar({ force: false });
      assert.match(els.get("sessModelNotice").textContent, /跨引擎切换仅重开本话题底层上下文/);

      // Switch to topic B — notice MUST NOT bleed
      store.selectedCeoSessionId = "sess-ui-b";
      renderCeoSessionModelBar({ force: true });
      assert.equal(els.get("sessModelNotice").textContent, "");

      // Switch back to A -> C fails -> MUST roll back to B (lastCommitted), NOT initial A (F-P1-1)
      store.selectedCeoSessionId = "sess-ui-a";
      renderCeoSessionModelBar({ force: true });
      failNext = true;
      els.get("sessModelRuntime").value = "mock";
      await els.get("sessModelRuntime").onchange();
      assert.equal(els.get("sessModelRuntime").value, "antigravity-cli");
      assert.match(els.get("sessModelBadge").textContent, /antigravity-cli/);
      assert.match(els.get("sessModelNotice").textContent, /模型不可用/);

      // F-P1-4: custom model oninput syncs thinking visibility for AGY suffixed model
      els.get("sessModelId").value = CUSTOM_PICKER_VALUE;
      els.get("sessModelId").onchange();
      els.get("sessModelIdCustom").value = "gemini-4-custom";
      els.get("sessModelIdCustom").oninput();
      assert.equal(els.get("sessModelThinking").style.display, "");
      els.get("sessModelIdCustom").value = "gemini-4-neon-xhigh";
      els.get("sessModelIdCustom").oninput();
      assert.equal(els.get("sessModelThinking").style.display, "none");
      assert.equal(els.get("sessModelThinking").value, "xhigh");

      // E2E-1: when runtimeCatalog is null, rendering CEO session model bar triggers onEnsureCatalog
      let catalogRequested = 0;
      const { renderCeoTopicBar } = await import("../ui/js/views/ceo-office.js");
      store.runtimeCatalog = null;
      renderCeoTopicBar({ onEnsureCatalog: () => { catalogRequested++; } });
      assert.ok(catalogRequested >= 1, "must request runtime catalog when store.runtimeCatalog is null");
      store.runtimeCatalog = catalog;

      // F-P1-3: archived status ALWAYS beats focus guard
      doc.activeElement = els.get("sessModelIdCustom");
      store.ceoSessions[0] = { ...store.ceoSessions[0], status: "archived" };
      const roHtml = renderCeoSessionModelBar({ force: false });
      assert.match(roHtml, /只读/);
      assert.doesNotMatch(roHtml, /<select/);

      // F-P1-2: in-flight disables controls
      let resolveSlow;
      store.ceoSessions[1] = { ...store.ceoSessions[1], status: "active" };
      store.selectedCeoSessionId = "sess-ui-b";
      renderCeoSessionModelBar({ force: true });
      failNext = false;
      globalThis.fetch = () => new Promise((r) => { resolveSlow = r; });
      els.get("sessModelThinking").value = "high";
      const pending = els.get("sessModelThinking").onchange();
      assert.equal(els.get("sessModelRuntime").disabled, true);
      assert.equal(els.get("sessModelThinking").disabled, true);
      resolveSlow({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          willResetProviderSession: false,
          aliasedFrom: null,
          effectiveModel: { runtime: "mock", provider: "mock", model: "mock-1", thinking: "high" },
          session: { ...store.ceoSessions[1], modelThinking: "high" },
        }),
      });
      await pending;
      assert.equal(els.get("sessModelRuntime").disabled, false);

      // F-P1-5: syncCustomProviderState handles known vs unknown providers
      const known = syncCustomProviderState({ runtime: "pi", provider: "openai-codex", model: "gpt-6.3-astra", thinking: "off" }, "deepseek", catalog, false);
      assert.equal(known.changed, true);
      assert.equal(known.customModelMode, false);
      assert.equal(known.state.model, "deepseek-flash");

      const unknown = syncCustomProviderState({ runtime: "pi", provider: "deepseek", model: "deepseek-flash", thinking: "off" }, "my-proxy", catalog, false);
      assert.equal(unknown.changed, true);
      assert.equal(unknown.customModelMode, true);
      assert.equal(unknown.state.provider, "my-proxy");
    });
  } finally {
    globalThis.fetch = prevFetch;
    store.runtimeCatalog = prevCat;
    store.employees = prevEmps;
    store.ceoViewMode = prevView;
    store.selectedCeoSessionId = prevSessId;
    store.ceoSessions = prevSessions;
    store.ceoArchivedSessions = prevArchived;
    resetCeoSessionModelUiState();
  }
});
