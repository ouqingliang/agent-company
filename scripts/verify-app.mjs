import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCompanyApp } from "../src/server.mjs";
import { checkRoleCatalogCompatibility } from "../ui/js/role-form-model.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-verify-"));
const companyDir = path.join(tempDir, "company");
const codeDir = path.resolve(import.meta.dirname, "..");
for (const key of Object.keys(process.env)) {
  if (key.startsWith("AGENT_COMPANY_") || key === "AGENT_HQ_DIR") delete process.env[key];
}
const piDir = path.join(tempDir, "pi");
fs.mkdirSync(piDir);
process.env.PI_CODING_AGENT_DIR = piDir;
process.env.CODEX_HOME = path.join(tempDir, "codex");
const env = { ...process.env };
execFileSync(process.execPath, ["scripts/seed-roles.mjs", "--company-dir", companyDir, "--mock"], { cwd: codeDir, env });

const piBin = path.join(tempDir, "pi-fixture.mjs");
fs.copyFileSync(path.join(codeDir, "tests/fixtures/pi-auth-cli.mjs"), piBin);
fs.chmodSync(piBin, 0o700);
const configPath = path.join(companyDir, "company.json");
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
config.runtimeDefaults = { piBin, codexBin: process.execPath, antigravityBin: process.execPath };
fs.writeFileSync(configPath, JSON.stringify(config));

const app = createCompanyApp({
  companyDir,
  startBackground: false,
  dbPath: path.join(tempDir, "verify.db"),
});
app.registry.saveRole({
  id: "catalog-example",
  name: "Catalog Example",
  tier: 3,
  reportsTo: "sample-engineer",
  runtime: "codex",
  model: "gpt-6.3-astra",
  thinking: "medium",
  agentsMd: "Verify role configuration round trips.",
});
await app.checksReady;

await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
const { port } = app.server.address();
const base = `http://127.0.0.1:${port}`;
const authToken = String(app.configStore.loadLocalEnv().AGENT_COMPANY_AUTH_TOKEN || "").trim();

async function checkedFetch(reqPath) {
  const headers = authToken && reqPath.startsWith("/api/") ? { Authorization: `Bearer ${authToken}` } : {};
  const response = await fetch(`${base}${reqPath}`, { headers });
  if (!response.ok) throw new Error(`GET ${reqPath} -> HTTP ${response.status}`);
  return response;
}

try {
  if (authToken) {
    const unauth = await fetch(`${base}/api/state`);
    if (unauth.status !== 401) {
      throw new Error(`Expected unauthenticated GET /api/state -> 401 when auth token is set, got ${unauth.status}`);
    }
    console.log("AUTH GUARD CHECK -> 401 without token (PASS)");
  }
  for (const asset of [
    "/",
    "/styles/app.css",
    "/js/main.js",
    "/js/markdown.js",
    "/src/shared/markdown-links.mjs",
    "/src/shared/model-id.mjs",
    "/src/shared/usage-model.mjs",
    "/js/desktop-ux.js",
    "/js/role-form-model.js",
    "/js/model-picker.js",
    "/js/views/role-editor.js",
    "/js/views/system-hub.js",
    "/js/views/meetings-view.js",
    "/js/views/ceo-office.js",
    "/js/views/usage-view.js",
    "/manifest.webmanifest",
    "/sw.js",
    "/app-icon.png",
    "/favicon.ico",
  ]) {
    const r = await checkedFetch(asset);
    console.log(`GET ${asset} ->`, r.status, r.headers.get("content-type"));
  }
  const healthResponse = await checkedFetch("/api/health");
  const health = await healthResponse.json();
  if (!health.ok) throw new Error("/api/health returned ok=false");
  const stateResponse = await checkedFetch("/api/state");
  console.log("GET /api/state ->", stateResponse.status);
  const st = await stateResponse.json();
  const catalogResponse = await checkedFetch("/api/runtime-catalog");
  const catalog = await catalogResponse.json();
  console.log("GET /api/runtime-catalog ->", catalogResponse.status, "runtimes=", Object.keys(catalog.runtimes || {}));
  if (!catalog.runtimes || Object.keys(catalog.runtimes).length === 0) {
    throw new Error("/api/runtime-catalog returned empty runtimes");
  }
  const primary = Object.values(catalog.runtimes).filter((rt) => rt.primary).map((rt) => rt.id);
  if (primary.join(",") !== "codex,antigravity-cli,pi") throw new Error("Expected three primary runtimes");
  const contractFailures = [];
  for (const emp of st.employees || []) {
    const check = checkRoleCatalogCompatibility(emp, catalog);
    if (!check.ok) contractFailures.push(...check.violations);
  }
  if (contractFailures.length > 0) {
    console.error("ROLE CONTRACT AUDIT FAILED:\n - " + contractFailures.join("\n - "));
    process.exitCode = 1;
    throw new Error(`Role contract audit failed with ${contractFailures.length} violation(s)`);
  }
  console.log(`ROLE CONTRACT AUDIT -> PASS (${(st.employees || []).length}/${(st.employees || []).length} roles lossless)`);
  console.log("PATHS ->", st.paths);
  console.log("DECISIONS ->", st.decisions.length);
  const marker = "Check cold-start task delivery";
  const { stdout } = await promisify(execFile)(process.execPath, [
    "bin/co.mjs", "delegate", "sample-engineer", marker, "--sync",
  ], {
    cwd: codeDir, env: { ...env, AGENT_HQ_DIR: companyDir, AGENT_COMPANY_URL: base, AGENT_COMPANY_AUTH_TOKEN: authToken },
  });
  assert.match(stdout, /mock-sess-sample-engineer-/);
  const task = app.db.listTasks().find(task => task.title === marker);
  assert.equal(task?.status, "done");
  console.log("MOCK DELEGATION -> PASS (co CLI, completed task in SQLite)");
  console.log("PRECHECKS ->", st.availablePrechecks);
  console.log("REPOS ->", Object.keys(st.repos));
  console.log(
    "EMPLOYEES ->",
    st.employees.map((e) => `${e.id}(T${e.tier},push=${e.effectiveAuthority.canGitPush},infra=${e.effectiveAuthority.canOperateRemoteInfra})`)
  );
  const diagnosticsResponse = await checkedFetch("/api/diagnostics");
  const diagnostics = await diagnosticsResponse.json();
  if (diagnostics.runtimes?.piGoogleUltra?.provider !== "google-ai-ultra" ||
      diagnostics.runtimes?.piOpenAiChatGpt?.provider !== "openai" ||
      diagnostics.runtimes?.piCodexOAuth?.provider !== "openai-codex") throw new Error("Pi provider diagnostics mismatch");
  console.log(
    "GET /api/diagnostics ->",
    diagnosticsResponse.status,
    "runtimes=",
    Object.keys(diagnostics.runtimes || {}),
    "codex=",
    diagnostics.runtimes?.codexCli?.status,
    "antigravity=",
    diagnostics.runtimes?.antigravityCli?.status,
    "repos=",
    Object.keys(diagnostics.repos || {})
  );
} finally {
  app.close();
  try {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {}
}
