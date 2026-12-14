import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";

import {
  FALLBACK_RUNTIME_CATALOG,
  getRuntimeSpec,
  getModelOptions,
  getThinkingOptions,
  getPermissionModeOptions,
  buildRoleFormState,
  applyModelChange,
  applyRuntimeChange,
  serializeRoleFormState,
  checkRoleCatalogCompatibility,
} from "../ui/js/role-form-model.js";

const require = createRequire(import.meta.url);
const CODE_ROOT = path.resolve(import.meta.dirname, "..");

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

test("1. ui/ has zero Command Palette residuals and desktop-ux keeps core exports", () => {
  const forbidden = [
    "createCommandPalette",
    "btnCmdPalette",
    "cmdBackdrop",
    "onOpenCommandPalette",
    "cmd-dialog",
    "cmd-trigger",
  ];
  for (const file of walkFiles(path.join(CODE_ROOT, "ui"))) {
    const content = fs.readFileSync(file, "utf8");
    for (const token of forbidden) {
      assert.equal(content.includes(token), false, `${path.relative(CODE_ROOT, file)} must not contain ${token}`);
    }
  }
  const desktopUxSrc = fs.readFileSync(path.join(CODE_ROOT, "ui/js/desktop-ux.js"), "utf8");
  for (const fn of ["isDesktopApp", "showToast", "showConfirm", "updateReconnectBar", "initDesktopLayout", "initKeyboardShortcuts"]) {
    assert.match(desktopUxSrc, new RegExp(`export function ${fn}\\b`));
  }
  assert.equal(/key\s*===\s*["']k["']/.test(desktopUxSrc), false, "Ctrl+K shortcut binding must be removed");
});

test("2. Responsive shell keeps one system entry, two panes and four mobile destinations", () => {
  const html = fs.readFileSync(path.join(CODE_ROOT, "ui/index.html"), "utf8");
  assert.deepEqual([...html.matchAll(/data-mobile-tab="([^"]+)"/g)].map(match => match[1]),
    ["main", "sidebar", "org", "meetings"]);
  assert.match(html, /id="resizerLeft"/);
  assert.doesNotMatch(html, /resizerRight|ops-panel|mainTabs/);
  const css = fs.readFileSync(path.join(CODE_ROOT, "ui/styles/app.css"), "utf8");
  assert.match(css, /\.topbar\s*\{\s*height: 44px/);
  assert.match(css, /@media \(max-width: 768px\)[\s\S]*height: 52px/);
  const shell = fs.readFileSync(path.join(CODE_ROOT, "desktop/main.cjs"), "utf8");
  assert.match(shell, /titleBarOverlay: \{[^}]*height: 44/);
  assert.match(shell, /showAndFocusWindow\(\{ openOrgGraph: true \}\)/);
  assert.match(shell, /getElementById\("btnRoleSettings"\)/);
  assert.doesNotMatch(shell, /目标与责任看板/);
});

test("3. main.js uses the lite state, updates alerts from stats and keeps role triggers in settings", () => {
  const mainSrc = fs.readFileSync(path.join(CODE_ROOT, "ui/js/main.js"), "utf8");
  assert.match(mainSrc, /api\("\/api\/state\?view=lite"\)/);
  assert.doesNotMatch(mainSrc, /api\("\/api\/state"\)/);
  assert.doesNotMatch(mainSrc, /\/api\/(tasks|ceo-inbox|trigger-logs|objectives|projects)\b/);
  assert.match(mainSrc, /addEventListener\("stats_updated"/);
  assert.match(mainSrc, /emp\.hasTriggers/);
  assert.match(mainSrc, /id="actTrigger"/);
});

test("4. role-form-model.js exports and lossless round-trip contracts remain intact", () => {
  for (const fn of [
    getRuntimeSpec,
    getModelOptions,
    getThinkingOptions,
    getPermissionModeOptions,
    buildRoleFormState,
    applyModelChange,
    applyRuntimeChange,
    serializeRoleFormState,
    checkRoleCatalogCompatibility,
  ]) {
    assert.equal(typeof fn, "function");
  }
  assert.ok(FALLBACK_RUNTIME_CATALOG?.runtimes?.codex);

  const sampleRoles = [
    {
      id: "r-codex",
      name: "Codex Role",
      title: "Dev",
      tier: 2,
      reportsTo: "ceo",
      runtime: "codex",
      provider: "openai-codex",
      model: "gpt-6.3-astra",
      thinking: "xhigh",
      authority: { canGitPush: true, canOperateRemoteGpu: false, canManageOrg: true },
      guardrails: { permissionMode: "workspace-write", forbiddenActions: ["force_push"] },
      circuitBreaker: { maxConsecutiveErrors: 4, runTimeoutSec: 0 },
      triggers: [
        { id: "t1", name: "Delta", enabled: true, intervalSec: 300, precheck: "git_workspace_delta", targetDir: "/tmp/repo", prompt: "check" },
        { id: "t2", name: "Idle", enabled: false, intervalSec: 600, precheck: "git_workspace_delta", prompt: "noop" },
      ],
    },
    {
      id: "r-agy",
      name: "Agy Role",
      title: "UI",
      tier: 3,
      reportsTo: "platform-lead",
      runtime: "antigravity-cli",
      provider: "google",
      model: "gemini-4-neon-high",
      thinking: "high",
      authority: { canGitPush: false, canOperateRemoteGpu: false, canManageOrg: false },
      guardrails: { permissionMode: "full", forbiddenActions: [] },
      circuitBreaker: { maxConsecutiveErrors: 3, runTimeoutSec: 120 },
      triggers: [],
    },
    {
      id: "r-pi",
      name: "Pi Role",
      title: "Research",
      tier: 3,
      reportsTo: "research-lead",
      runtime: "pi",
      provider: "google",
      model: "glm-5-1119",
      thinking: "off",
      authority: { canGitPush: false, canOperateRemoteGpu: false, canManageOrg: false },
      guardrails: { permissionMode: "custom", forbiddenActions: [] },
      circuitBreaker: { maxConsecutiveErrors: 2, runTimeoutSec: 0 },
      triggers: [],
    },
  ];

  for (const role of sampleRoles) {
    const check = checkRoleCatalogCompatibility(role, FALLBACK_RUNTIME_CATALOG);
    assert.equal(check.ok, true, `Expected lossless check for ${role.id}, got: ${check.violations.join("; ")}`);
    const roundTripped = serializeRoleFormState(role, buildRoleFormState(role, FALLBACK_RUNTIME_CATALOG), FALLBACK_RUNTIME_CATALOG);
    assert.equal(roundTripped.thinking, role.thinking);
    assert.equal(roundTripped.circuitBreaker.runTimeoutSec, role.circuitBreaker.runTimeoutSec);
  }

  // AGY fixed-suffix / orchestrator / custom model thinking linkage & options
  assert.deepEqual(
    getThinkingOptions(FALLBACK_RUNTIME_CATALOG, "antigravity-cli", "gemini-4-neon-xhigh").map((o) => o.value),
    ["off", "xhigh"]
  );
  assert.deepEqual(
    getThinkingOptions(FALLBACK_RUNTIME_CATALOG, "antigravity-cli", "gemini-pro-orchestrator-neon").map((o) => o.value),
    ["off"]
  );
  assert.deepEqual(
    getThinkingOptions(FALLBACK_RUNTIME_CATALOG, "antigravity-cli", "gemini-4-custom").map((o) => o.value),
    ["off", "low", "medium", "high", "xhigh", "max"]
  );
  assert.equal(
    applyModelChange({ runtime: "antigravity-cli", model: "gemini-4-neon-high", thinking: "high" }, "gemini-4-neon-xhigh", FALLBACK_RUNTIME_CATALOG).thinking,
    "xhigh"
  );
  assert.equal(
    applyModelChange({ runtime: "antigravity-cli", model: "gemini-4-neon-high", thinking: "off" }, "gemini-4-neon-xhigh", FALLBACK_RUNTIME_CATALOG).thinking,
    "off"
  );
  assert.equal(
    applyModelChange({ runtime: "antigravity-cli", model: "gemini-4-neon-high", thinking: "high" }, "gemini-pro-orchestrator-neon", FALLBACK_RUNTIME_CATALOG).thinking,
    "off"
  );
  assert.equal(
    applyModelChange({ runtime: "antigravity-cli", model: "gemini-4-neon-high", thinking: "high" }, "gemini-4-custom", FALLBACK_RUNTIME_CATALOG).thinking,
    "high"
  );
  const switchedToAgy = applyRuntimeChange(
    { runtime: "codex", provider: "openai-codex", model: "gpt-6.3-astra", thinking: "xhigh", permissionMode: "full" },
    "antigravity-cli",
    FALLBACK_RUNTIME_CATALOG
  );
  assert.deepEqual(
    [switchedToAgy.runtime, switchedToAgy.model, switchedToAgy.thinking],
    ["antigravity-cli", "gemini-4-neon-high", "high"]
  );
});

test("5. desktop/service-manager.cjs & desktop/main.cjs preserve exports, remote mode, IPC & smoke contracts", async () => {
  const sm = require("../desktop/service-manager.cjs");
  for (const name of ["WatchdogServiceManager", "resolvePort", "resolveNodeExecutable", "httpGetJson", "httpPostJson"]) {
    assert.ok(sm[name], `Missing export ${name} from desktop/service-manager.cjs`);
  }

  const sseClients = new Set();
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer test-secret") {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "unauthorized" }));
    }
    if (req.url === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, underWatchdog: true, draining: false, serverTime: new Date().toISOString(), version: "test" }));
    }
    if (req.url === "/api/state?view=lite") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ view: "lite", underWatchdog: true, company: { autonomyEnabled: true }, employees: [], decisions: [], ceoMessages: [] }));
    }
    if (req.url === "/api/state") {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "desktop service-manager must not probe bare /api/state" }));
    }
    if (req.url === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(": ok\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const mgr = new sm.WatchdogServiceManager({
    codeDir: CODE_ROOT,
    mode: "remote",
    remoteUrl: `http://127.0.0.1:${port}/`,
    authToken: "test-secret",
    spawnWatchdog: true,
  });

  try {
    const state = await mgr.start();
    assert.ok(state);
    assert.equal(mgr.mode, "remote");
    assert.equal(mgr.spawnWatchdog, false);
    assert.equal(mgr.ownership, "remote");
    assert.equal(mgr.status, "online");
    assert.equal(mgr.child, null);
    assert.equal(mgr.getSnapshot().hasAuthToken, true);
  } finally {
    mgr.stop();
    for (const res of sseClients) res.end();
    await new Promise((r) => server.close(r));
  }

  const mainSrc = fs.readFileSync(path.join(CODE_ROOT, "desktop/main.cjs"), "utf8");
  for (const ch of [
    "desktop:get-status",
    "desktop:get-connection-config",
    "desktop:save-connection-config",
    "desktop:hide-to-tray",
    "desktop:quit-keep-service",
    "desktop:quit-all",
    "desktop:restart-service",
    "desktop:open-external",
    "desktop:open-path",
    "desktop:install-shortcuts",
    "desktop:notify-test",
  ]) {
    assert.equal(mainSrc.includes(`"${ch}"`), true, `desktop/main.cjs missing IPC handler ${ch}`);
  }
  for (const key of [
    "windowCreated",
    "trayCreated",
    "loadedMainApp",
    "hiddenToTray",
    "roleEditorAudit",
    "notificationsFired",
    "reconnectedCount",
    "edRuntime",
    "edProvider",
    "edModel",
    "edThinking",
    "edPermissionMode",
    "edRunTimeout",
    "#triggerList .trigger-card",
  ]) {
    assert.equal(mainSrc.includes(key), true, `desktop/main.cjs missing smoke contract ${key}`);
  }
});
