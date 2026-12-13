import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";

import { store } from "../ui/js/store.js";
import {
  mergeCeoMessages,
  loadState,
  openMobileNotification,
  loadSelectedRoleDetail,
  ensureRuntimeCatalogLoaded,
} from "../ui/js/main.js";
import { renderTopbar } from "../ui/js/views/topbar.js";
import { bindDecisionGestures, renderCeoChat } from "../ui/js/views/ceo-office.js";
import { renderRoleEditor } from "../ui/js/views/role-editor.js";

const require = createRequire(import.meta.url);
const CODE_ROOT = path.resolve(import.meta.dirname, "..");

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle(c, force) {
      if (force === undefined) {
        if (set.has(c)) set.delete(c);
        else set.add(c);
        return set.has(c);
      }
      if (force) set.add(c);
      else set.delete(c);
      return Boolean(force);
    },
    contains: (c) => set.has(c),
  };
}

function createFakeDom(extraIds = []) {
  const elements = new Map();
  const makeEl = (id = "") => ({
    id,
    innerHTML: "",
    textContent: "",
    value: "",
    disabled: false,
    scrollTop: 0,
    scrollHeight: 100,
    style: {},
    dataset: {},
    classList: makeClassList(),
    onclick: null,
    onchange: null,
    oninput: null,
    onkeydown: null,
    querySelector: () => null,
    querySelectorAll: () => [],
    contains() { return false; },
    appendChild() {},
    remove() {},
    focus() {},
  });

  const ids = [
    "topbar",
    "reconnectBar",
    "roster",
    "mainTitle",
    "mainActions",
    "mainBody",
    "modalBackdrop",
    "modalContent",
    "confirmBackdrop",
    "confirmBox",
    "toastStack",
    "btnToggleSidebar",
    "btnLoadOlderMessages",
    "chatList",
    "liveStripBox",
    "ceoInput",
    "btnSendCeo",
    "btnClearChat",
    ...extraIds,
  ];
  for (const id of ids) elements.set(id, makeEl(id));

  const body = { classList: makeClassList() };
  const doc = {
    body,
    getElementById(id) {
      return elements.get(id) || null;
    },
    querySelectorAll() {
      return [];
    },
    createElement() {
      return makeEl("dynamic");
    },
  };
  return { elements, body, document: doc };
}

test("1. service-manager.cjs probes /api/health (never bare /api/state), decodes gzip, sets 11000ms remote timeout, and triggers reconnect after 2 heartbeat failures", async () => {
  const sm = require("../desktop/service-manager.cjs");
  const smSrc = fs.readFileSync(path.join(CODE_ROOT, "desktop/service-manager.cjs"), "utf8");
  assert.equal(/\/api\/state(?!\?view=lite)/.test(smSrc), false, "service-manager.cjs must never call bare /api/state");
  assert.ok(sm.REMOTE_PROBE_TIMEOUT_MS >= 10000 && sm.REMOTE_PROBE_TIMEOUT_MS <= 12000);
  assert.equal(sm.LOCAL_PROBE_TIMEOUT_MS, 2000);
  assert.equal(sm.HEARTBEAT_INTERVAL_MS, 30000);

  const requestedUrls = [];
  const sseClients = new Set();
  let healthFailuresLeft = 0;

  const server = http.createServer((req, res) => {
    requestedUrls.push({ url: req.url, acceptEncoding: req.headers["accept-encoding"] || "" });
    if (req.url === "/api/health") {
      if (healthFailuresLeft > 0) {
        healthFailuresLeft -= 1;
        res.writeHead(503, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "unhealthy" }));
      }
      const gz = zlib.gzipSync(JSON.stringify({ ok: true, underWatchdog: true, draining: false, serverTime: "2026-11-24T20:00:00Z", version: "1.0" }));
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
      return res.end(gz);
    }
    if (req.url === "/api/state?view=lite") {
      const gz = zlib.gzipSync(
        JSON.stringify({
          view: "lite",
          underWatchdog: true,
          company: { name: "AC", autonomyEnabled: true },
          employees: [{ id: "ceo", state: { status: "idle" } }],
          decisions: [],
          ceoMessages: [],
        })
      );
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
      return res.end(gz);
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
    remoteUrl: `http://127.0.0.1:${port}`,
    authToken: "tok",
    heartbeatIntervalMs: 70,
  });
  assert.equal(mgr.getProbeTimeoutMs(), 11000);

  const statuses = [];
  mgr.on("status", (snap) => statuses.push(snap.status));

  try {
    const startRes = await mgr.start();
    assert.ok(startRes);
    assert.equal(startRes.view, "lite");
    assert.equal(mgr.underWatchdog, true);
    assert.ok(requestedUrls.some((r) => r.url === "/api/health" && r.acceptEncoding.includes("gzip")));
    assert.equal(requestedUrls.some((r) => r.url === "/api/state"), false);

    // Force 2 consecutive heartbeat failures -> must transition to reconnecting, then recover when /api/health is 200 again
    healthFailuresLeft = 2;
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("Did not reconnect after 2 heartbeat failures")), 4000);
      mgr.once("reconnected", () => {
        clearTimeout(deadline);
        resolve();
      });
    });
    assert.ok(statuses.includes("reconnecting"));
    assert.equal(mgr.status, "online");
  } finally {
    mgr.stop();
    for (const c of sseClients) c.end();
    await new Promise((r) => server.close(r));
  }
});

test("2. desktop/main.cjs removes all probeState calls and uses employeeStatuses Map + direct SSE handling", () => {
  const mainSrc = fs.readFileSync(path.join(CODE_ROOT, "desktop/main.cjs"), "utf8");
  assert.equal(mainSrc.includes("probeState"), false, "desktop/main.cjs must not call service.probeState");
  assert.match(mainSrc, /const employeeStatuses = new Map\(\)/);
  assert.match(mainSrc, /fetch\("\/api\/state\?view=lite"\)/);
  assert.match(mainSrc, /\/api\/roles\/.*liteEmp\.id/);
  assert.match(mainSrc, /alerts\.handleCeoInbox\(\[data\]\)/);
});

test("3. lite state boots without low-frequency tools; role detail and runtime catalog load on demand", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevState = { ...store, roleDetails: { ...store.roleDetails } };
  const prevLocation = globalThis.location;
  const prevHistory = globalThis.history;
  const dom = createFakeDom();
  globalThis.document = dom.document;
  globalThis.window = { innerWidth: 1280 };

  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (url === "/api/state?view=lite") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          view: "lite",
          company: { name: "TestCo", autonomyEnabled: true },
          stats: { objectivesTotal: 2, objectivesDone: 1, objectivesBlocked: 0, pendingDecisions: 0, ceoInboxUnread: 0 },
          underWatchdog: true,
          draining: null,
          decisions: [],
          ceoMessages: [{ id: 10, sender: "ceo", kind: "chat", content: "hi", created_at: "2026-11-24T10:00:00Z" }],
          ceoMessagesHasMore: true,
          employees: [
            { id: "ceo", name: "CEO", title: "Chief", tier: 1, reportsTo: "owner", enabled: true, runtime: "codex", model: "gpt", hasTriggers: true, state: { status: "idle" } },
            { id: "dev", name: "Dev", title: "Eng", tier: 3, reportsTo: "ceo", enabled: true, runtime: "codex", model: "gpt", hasTriggers: false, state: { status: "idle" } },
          ],
        }),
      };
    }
    if (url === "/api/roles/dev") return { ok: true, status: 200, json: async () => ({ role: { id: "dev", agentsMd: "Build", triggers: [] }, events: [], runs: [], availablePrechecks: ["git_workspace_delta"] }) };
    if (url === "/api/runtime-catalog") return { ok: true, status: 200, json: async () => ({ runtimes: { codex: { id: "codex", label: "Codex" } }, presets: [] }) };
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    store.runtimeCatalog = null;
    store.roleDetails = {};
    store.selectedRoleId = "ceo";
    store.activeTab = "chat";
    await loadState();
    assert.deepEqual(calls, ["/api/state?view=lite"]);
    assert.equal(store.ceoMessagesHasMore, true);
    assert.equal(store.runtimeCatalog, null);

    await loadSelectedRoleDetail("dev");
    assert.equal(store.roleDetails.dev.role.agentsMd, "Build");
    assert.deepEqual(store.availablePrechecks, ["git_workspace_delta"]);
    await ensureRuntimeCatalogLoaded();
    assert.ok(store.runtimeCatalog.runtimes.codex);
    assert.deepEqual(calls, ["/api/state?view=lite", "/api/roles/dev", "/api/runtime-catalog"]);

    // A detail read started from a notification must not reopen a card resolved by SSE.
    globalThis.location = new URL("http://localhost/#mobileChat=window");
    globalThis.history = { replaceState() {} };
    dom.document.querySelector = () => null;
    const detail = Promise.withResolvers();
    const requested = [];
    globalThis.fetch = (url) => { requested.push(url); return detail.promise; };
    const opening = openMobileNotification();
    assert.deepEqual(requested, ["/api/decisions/window"]);
    const confirmed = [{ id: "window", status: "confirmed", owner_answer: "今天" }];
    store.decisions = confirmed;
    detail.resolve(Response.json({ decision: { id: "window", status: "pending" } }));
    await opening;
    assert.deepEqual(store.decisions, confirmed);
  } finally {
    if (prevLocation === undefined) delete globalThis.location; else globalThis.location = prevLocation;
    if (prevHistory === undefined) delete globalThis.history; else globalThis.history = prevHistory;
    Object.assign(store, prevState);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  }
});

test("A pointer click must match the pressed decision and answer across redraws", () => {
  const root = new EventTarget();
  bindDecisionGestures(root);
  const fire = (type, dec, ans, detail = 1) => {
    root.closest = () => ({ dataset: { dec, ans } });
    return root.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { isPrimary: true, detail }));
  };
  fire("pointerdown", "north", "同意");
  assert.equal(fire("click", "south", "同意"), false);
  fire("pointerdown", "north", "同意");
  assert.equal(fire("click", "north", "暂缓"), false);
  fire("pointerdown", "north", "同意");
  assert.equal(fire("click", "north", "同意"), true);
  assert.equal(fire("click", "south", "同意", 0), true, "keyboard activation works without pointerdown");
});

test("4. ceo-office.js supports loading older messages and expanding truncated messages", async () => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevState = { ...store };
  const dom = createFakeDom(["chatList", "liveStripBox", "ceoInput", "btnSendCeo", "btnClearChat"]);

  const expandBtn = {
    dataset: { msgId: "20" },
    disabled: false,
    textContent: "",
    onclick: null,
    closest(sel) {
      if (sel === ".msg-expand-btn") return this;
      if (sel === ".msg") return { querySelector: (s) => (s === ".msg-body" ? msgBodyEl : null) };
      if (sel === ".msg-expand-wrap") return { remove: () => { expandRemoved = true; } };
      return null;
    },
  };
  let expandRemoved = false;
  const msgBodyEl = { innerHTML: "" };
  const mainBody = dom.elements.get("mainBody");

  globalThis.document = dom.document;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (url === "/api/ceo/messages?beforeId=20&limit=20") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          messages: [{ id: 10, sender: "owner", kind: "chat", content: "older msg", created_at: "2026-11-24T09:00:00Z" }],
          hasMore: false,
        }),
      };
    }
    if (url === "/api/ceo/messages/20") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          message: { id: 20, sender: "ceo", kind: "report", content: "FULL CONTENT EXPANDED", truncated: false, fullLength: 21 },
        }),
      };
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  try {
    store.employees = [{ id: "ceo", name: "CEO", state: { status: "idle" } }];
    store.decisions = [];
    store.stats = { ceoInboxUnread: 0 };
    store.ceoMessagesHasMore = true;
    store.ceoMessages = [
      { id: 20, sender: "ceo", kind: "report", content: "truncated...", truncated: true, fullLength: 21, created_at: "2026-11-24T10:00:00Z" },
    ];

    renderCeoChat(mainBody, { onRefresh: () => {} });
    assert.match(mainBody.innerHTML, /id="btnLoadOlderMessages"/);
    assert.match(mainBody.innerHTML, /展开全文（共 21 字）/);

    await dom.elements.get("chatList").onclick({ target: expandBtn });
    assert.ok(calls.includes("/api/ceo/messages/20"));
    assert.equal(store.ceoMessages[0].truncated, false);
    assert.equal(store.ceoMessages[0].content, "FULL CONTENT EXPANDED");
    assert.equal(expandRemoved, true);

    await dom.elements.get("btnLoadOlderMessages").onclick();
    assert.ok(calls.includes("/api/ceo/messages?beforeId=20&limit=20"));
    assert.equal(store.ceoMessages.length, 2);
    assert.equal(store.ceoMessages[0].id, 10);
    assert.equal(store.ceoMessagesHasMore, false);

    // mergeCeoMessages never downgrades an already-expanded/full message back to a truncated preview
    const mergedNoDowngrade = mergeCeoMessages(
      [{ id: 20, content: "FULL 25000 CHAR BODY", truncated: false, fullLength: 21 }],
      [{ id: 20, content: "short...", truncated: true, fullLength: 21 }, { id: 21, content: "new msg", truncated: false }]
    );
    assert.equal(mergedNoDowngrade[0].content, "FULL 25000 CHAR BODY");
    assert.equal(mergedNoDowngrade[0].truncated, false);
    assert.equal(mergedNoDowngrade[1].id, 21);

    const mergedUpgrade = mergeCeoMessages(
      [{ id: 20, content: "short...", truncated: true, fullLength: 21 }],
      [{ id: 20, content: "FULL UPDATED", truncated: false, fullLength: 12 }]
    );
    assert.equal(mergedUpgrade[0].content, "FULL UPDATED");
    assert.equal(mergedUpgrade[0].truncated, false);
  } finally {
    Object.assign(store, prevState);
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test("5. topbar shows contextual actions and the lite role editor waits for configuration", async () => {
  const topbarSrc = fs.readFileSync(path.join(CODE_ROOT, "ui/js/views/topbar.js"), "utf8");
  assert.equal(topbarSrc.includes("0-Token"), false);
  assert.equal(topbarSrc.includes("dailyBriefingTime"), false);

  const editorSrc = fs.readFileSync(path.join(CODE_ROOT, "ui/js/views/role-editor.js"), "utf8");
  assert.equal(editorSrc.includes("enforcement-section"), false);
  assert.equal(editorSrc.includes("edCanGpu"), false);
  assert.equal(editorSrc.includes("edModelSelect"), false);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevState = { ...store, roleDetails: { ...store.roleDetails } };
  const dom = createFakeDom(["btnSystemHub", "btnOrgGraph", "btnAutoPaused", "btnPendingDec"]);
  globalThis.document = dom.document;
  globalThis.window = { innerWidth: 1280 };

  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (url === "/api/roles/lite-emp") {
      return { ok: true, status: 200, json: async () => ({ role: { id: "lite-emp", name: "Lite", title: "Dev", tier: 3, reportsTo: "ceo", runtime: "codex", provider: "openai-codex", model: "gpt", thinking: "high", guardrails: { permissionMode: "full" }, circuitBreaker: { maxConsecutiveErrors: 3, runTimeoutSec: 0 }, triggers: [], agentsMd: "hi" } }) };
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  try {
    store.company = { name: "AC", autonomyEnabled: true };
    store.stats = { pendingDecisions: 0 };
    const actions = [];
    const handlers = { onSystem: () => actions.push("system"), onOrg: () => actions.push("org"),
      onPending: () => actions.push("pending"), onPaused: () => actions.push("paused") };
    renderTopbar(handlers);
    const topbar = dom.elements.get("topbar");
    assert.doesNotMatch(topbar.innerHTML, /btnAutoPaused|btnPendingDec|目标|省流/);
    dom.elements.get("btnSystemHub").onclick();
    dom.elements.get("btnOrgGraph").onclick();

    store.company.autonomyEnabled = false;
    store.stats.pendingDecisions = 2;
    renderTopbar(handlers);
    assert.match(topbar.innerHTML, /自动已暂停/);
    assert.match(topbar.innerHTML, /待确认 <strong>2<\/strong>/);
    dom.elements.get("btnPendingDec").onclick();
    dom.elements.get("btnAutoPaused").onclick();
    assert.deepEqual(actions, ["system", "org", "pending", "paused"]);

    // Lite role editor shows loading placeholder without #edRuntime until /api/roles/:id finishes
    store.selectedRoleId = "lite-emp";
    store.activeTab = "config";
    store.roleDetails = {};
    const mainBody = dom.elements.get("mainBody");
    renderRoleEditor(mainBody, { id: "lite-emp", name: "Lite", title: "Dev", tier: 3, reportsTo: "ceo", runtime: "codex", model: "gpt", hasTriggers: false }, { onSaved: () => {} });
    assert.equal(mainBody.innerHTML.includes('id="edRuntime"'), false);
    assert.match(mainBody.innerHTML, /正在按需加载岗位完整配置/);
    assert.deepEqual(calls, []);
    store.activeTab = "chat";
    assert.equal((await loadSelectedRoleDetail("lite-emp")).role.agentsMd, "hi");
    assert.deepEqual(calls, ["/api/roles/lite-emp"]);
  } finally {
    Object.assign(store, prevState);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  }
});
