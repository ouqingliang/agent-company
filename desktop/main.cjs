"use strict";

const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, nativeImage, screen, session, shell } = require("electron");
const { resolveCompanyPaths } = require("../src/config/company-config.mjs");
const { WatchdogServiceManager } = require("./service-manager.cjs");
const { DesktopAlertTracker } = require("./notifier.cjs");
const { loadDesktopConfig, saveDesktopConfig } = require("./desktop-config.cjs");

const APP_ID = "com.agentcompany.desktop";
const APP_NAME = "Agent Company";
const CODE_ROOT = path.resolve(__dirname, "..");
const PRELOAD_PATH = path.join(__dirname, "preload.cjs");
const LOADING_HTML = path.join(__dirname, "loading.html");
const IS_INSTALL_SHORTCUTS_ONLY = process.argv.includes("--install-shortcuts");
const IS_SMOKE_MODE = process.env.AGENT_COMPANY_DESKTOP_SMOKE === "1";
const LOADING_URL = pathToFileURL(LOADING_HTML).href;
const urlOrigin = (value) => {
  try { return new URL(value).origin; } catch { return null; }
};
const isWebUrl = (value) => /^https?:\/\//i.test(value);
const SMOKE_REPORT_PATH = process.env.AGENT_COMPANY_SMOKE_REPORT || "";

const STATUS_ZH = { online: "在线", auth_required: "待登录鉴权", reconnecting: "重连中" };
const OWNERSHIP_ZH = { remote: "远程瘦客户端", managed: "无黑框托管 Watchdog", attached: "已挂载现有服务" };

app.setName(APP_NAME);
if (IS_SMOKE_MODE && SMOKE_REPORT_PATH) app.setPath("userData", path.dirname(SMOKE_REPORT_PATH));
if (process.platform === "win32") app.setAppUserModelId(APP_ID);

const getIconPath = (name) => path.join(__dirname, "assets", name);
const loadNativeIcon = (name) => {
  const full = getIconPath(name);
  return fs.existsSync(full) ? nativeImage.createFromPath(full) : nativeImage.createEmpty();
};

function installWindowsShortcuts() {
  if (process.platform !== "win32" || app.isPackaged) return { ok: false, reason: "仅源码运行模式支持此操作" };
  const electronExe = process.execPath;
  const mainEntry = path.join(__dirname, "main.cjs");
  const icoPath = getIconPath("app-icon.ico");
  const desktopDir = app.getPath("desktop");
  const startMenuDir = path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs");
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.mkdirSync(startMenuDir, { recursive: true });

  const shortcuts = [
    path.join(desktopDir, `${APP_NAME}.lnk`),
    path.join(startMenuDir, `${APP_NAME}.lnk`),
    path.join(CODE_ROOT, `${APP_NAME}.lnk`),
  ].map((shortcutPath) => ({
    path: shortcutPath,
    ok: shell.writeShortcutLink(shortcutPath, "create", {
      target: electronExe,
      args: `"${mainEntry}"`,
      cwd: CODE_ROOT,
      description: "Agent Company · 本地智能体公司独立桌面控制台",
      icon: icoPath,
      iconIndex: 0,
      appUserModelId: APP_ID,
    }),
  }));
  return { ok: shortcuts.every((r) => r.ok), electronExe, icon: icoPath, appUserModelId: APP_ID, shortcuts };
}

if (IS_INSTALL_SHORTCUTS_ONLY) {
  app.whenReady().then(() => {
    const res = installWindowsShortcuts();
    console.log(JSON.stringify(res, null, 2));
    app.exit(res.ok ? 0 : 1);
  });
} else if (!(IS_SMOKE_MODE ? true : app.requestSingleInstanceLock())) {
  app.quit();
} else {
  bootDesktopApp();
}

function loadWindowState(statePath) {
  const area = screen.getPrimaryDisplay().workAreaSize;
  const fallback = { width: Math.min(1280, area.width), height: Math.min(840, area.height), isMaximized: false };
  try {
    if (!fs.existsSync(statePath)) return fallback;
    const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const state = {
      width: Math.max(720, Math.min(Number(saved.width) || fallback.width, area.width)),
      height: Math.max(480, Math.min(Number(saved.height) || fallback.height, area.height)),
      isMaximized: Boolean(saved.isMaximized),
    };
    if (typeof saved.x === "number" && typeof saved.y === "number") {
      const visible = screen.getAllDisplays().some(({ workArea: wa }) =>
        saved.x + 120 > wa.x && saved.x < wa.x + wa.width - 80 && saved.y + 80 > wa.y && saved.y < wa.y + wa.height - 60
      );
      if (visible) Object.assign(state, { x: saved.x, y: saved.y });
    }
    return state;
  } catch {
    return fallback;
  }
}

function saveWindowState(statePath, win) {
  if (!win || win.isDestroyed()) return;
  try {
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({ ...bounds, isMaximized }), "utf8");
  } catch {}
}

function bootDesktopApp() {
  let mainWindow = null;
  let tray = null;
  let isQuitting = false;
  let stopBackendOnQuit = false;
  let trayNoticeShown = false;
  let loadedAppUrl = false;
  let autonomyEnabled = true;
  let smokeAuditStarted = false;
  let connectionConfigured = false;
  const employeeStatuses = new Map();

  const smokeTelemetry = {
    startedAt: new Date().toISOString(),
    windowCreated: false,
    trayCreated: false,
    loadedMainApp: false,
    hiddenToTray: false,
    notificationsFired: [],
    statusTransitions: [],
    consoleErrors: [],
    roleEditorAudit: null,
    reconnectedCount: 0,
  };

  const winAlive = () => Boolean(mainWindow && !mainWindow.isDestroyed());
  const flushSmokeTelemetry = () => {
    if (!IS_SMOKE_MODE || !SMOKE_REPORT_PATH) return;
    try { fs.writeFileSync(SMOKE_REPORT_PATH, JSON.stringify(smokeTelemetry, null, 2), "utf8"); } catch {}
  };
  const quitApp = (stopBackend = false) => {
    isQuitting = true;
    stopBackendOnQuit = stopBackend;
    app.quit();
    return { ok: true };
  };

  const userDataDir = app.getPath("userData");
  const desktopConfigPath = path.join(userDataDir, "desktop-config.json");
  const windowStatePath = path.join(userDataDir, "window-state.json");
  const { companyDir } = resolveCompanyPaths({ codeDir: CODE_ROOT });
  let activeConfig = loadDesktopConfig({ configPath: desktopConfigPath, env: process.env });

  const service = new WatchdogServiceManager({
    codeDir: CODE_ROOT,
    companyDir,
    spawnWatchdog: !app.isPackaged && process.env.AGENT_COMPANY_NO_SPAWN !== "1",
    mode: activeConfig.mode,
    remoteUrl: activeConfig.remoteUrl,
    authToken: activeConfig.authToken,
  });
  connectionConfigured = !app.isPackaged || activeConfig.mode === "remote";
  const alerts = new DesktopAlertTracker();
  const isServiceUrl = (value) => isWebUrl(value) && urlOrigin(value) === urlOrigin(service.baseUrl);

  async function runSmokeRoleEditorAudit() {
    if (!IS_SMOKE_MODE || smokeAuditStarted || !winAlive()) return;
    smokeAuditStarted = true;
    try {
      smokeTelemetry.roleEditorAudit = await mainWindow.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const waitFor = async (fn, ms = 6000) => {
          const end = Date.now() + ms;
          while (Date.now() < end) { const v = fn(); if (v) return v; await wait(60); }
          return null;
        };
        const employees = (await (await fetch("/api/state?view=lite")).json()).employees || [];
        const checkedRoles = [], mismatches = [];
        for (const liteEmp of employees.slice(0, 2)) {
          const detail = await (await fetch(\`/api/roles/\${liteEmp.id}\`)).json();
          const emp = detail?.role || liteEmp;
          const roleEl = await waitFor(() => document.querySelector(\`.emp-card[data-role="\${emp.id}"]\`));
          if (!roleEl) { mismatches.push(\`\${emp.id}: sidebar item not found\`); continue; }
          roleEl.click();
          const settings = await waitFor(() => document.getElementById("btnRoleSettings"));
          if (!settings) { mismatches.push(\`\${emp.id}: settings button not found\`); continue; }
          settings.click();
          if (!await waitFor(() => document.getElementById("edRuntime"))) { mismatches.push(\`\${emp.id}: #edRuntime not rendered\`); continue; }
          await wait(50);
          const actual = {
            runtime: document.getElementById("edRuntime")?.value,
            provider: document.getElementById("edProvider")?.value,
            model: document.getElementById("edModel")?.value,
            thinking: document.getElementById("edThinking")?.value,
            permissionMode: document.getElementById("edPermissionMode")?.value,
            runTimeoutSec: Number(document.getElementById("edRunTimeout")?.value ?? -1),
            triggersCount: document.querySelectorAll("#triggerList .trigger-card").length,
          };
          checkedRoles.push({ id: emp.id, ...actual });
          for (const k of ["runtime", "model", "thinking"]) {
            if (actual[k] !== emp[k]) mismatches.push(\`\${emp.id}: \${k} \${actual[k]} != \${emp[k]}\`);
          }
          const expMode = emp.guardrails?.permissionMode || "full";
          if (actual.permissionMode !== expMode) mismatches.push(\`\${emp.id}: permissionMode \${actual.permissionMode} != \${expMode}\`);
          const expTimeout = Number(emp.circuitBreaker?.runTimeoutSec ?? 0);
          if (actual.runTimeoutSec !== expTimeout) mismatches.push(\`\${emp.id}: runTimeoutSec \${actual.runTimeoutSec} != \${expTimeout}\`);
          const expTrigs = Array.isArray(emp.triggers) ? emp.triggers.length : 0;
          if (actual.triggersCount !== expTrigs) mismatches.push(\`\${emp.id}: triggers \${actual.triggersCount} != \${expTrigs}\`);
        }
        return { ok: mismatches.length === 0 && checkedRoles.length > 0, checkedRoles, mismatches };
      })()`);
    } catch (err) {
      smokeTelemetry.roleEditorAudit = { ok: false, checkedRoles: [], mismatches: [String(err?.message || err)] };
    }
    flushSmokeTelemetry();
    if (process.env.AGENT_COMPANY_SMOKE_TRIGGER_CLOSE === "1" && winAlive()) mainWindow.close();
  }

  function showAndFocusWindow(navigate = null) {
    if (!winAlive()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
    mainWindow.flashFrame(false);
    if (navigate) mainWindow.webContents.send("desktop:navigate", navigate);
  }

  function updateTrayAndBadges() {
    const summary = alerts.getSummary();
    const snap = service.getSnapshot();

    if (tray && !tray.isDestroyed()) {
      const iconName = summary.hasUrgent ? "tray-urgent.png" : summary.hasPending || snap.status === "reconnecting" ? "tray-alert.png" : "tray-icon.png";
      tray.setImage(loadNativeIcon(iconName));
      const statusZh = STATUS_ZH[snap.status] || "启动中";
      tray.setToolTip(`${APP_NAME}${snap.mode === "remote" ? " [远程]" : ""} · ${statusZh} | 待确认: ${summary.pendingCount} | 忙碌员工: ${summary.busyCount}`);

      let endpointLabel = `:${snap.port}`;
      if (snap.mode === "remote" && snap.baseUrl) {
        try { endpointLabel = new URL(snap.baseUrl).host; } catch { endpointLabel = snap.baseUrl; }
      }
      const menuTemplate = [
        { label: `打开 ${APP_NAME} 主窗口`, click: () => showAndFocusWindow() },
        { label: "连接设置", click: () => { showAndFocusWindow(); if (winAlive()) mainWindow.loadFile(LOADING_HTML).catch(() => {}); } },
        { label: "💬 与 CEO 对话", click: () => showAndFocusWindow({ roleId: "ceo", tab: "chat" }) },
        { label: "✦ 组织架构星图", click: () => showAndFocusWindow({ openOrgGraph: true }) },
        {
          label: `❓ 待老板确认 (${summary.pendingCount})`,
          enabled: summary.pendingCount > 0,
          click: () => showAndFocusWindow({ roleId: "ceo", tab: "chat" }),
        },
        { type: "separator" },
        { label: `服务状态：${statusZh} (${OWNERSHIP_ZH[snap.ownership] || "连接中"} · ${endpointLabel})`, enabled: false },
        {
          label: autonomyEnabled ? "🟢 自动干活: ON" : "⏸ 自动干活: PAUSED",
          type: "checkbox",
          checked: autonomyEnabled,
          enabled: connectionConfigured && snap.status === "online",
          click: async (item) => {
            try {
              const res = await service.toggleAutonomy(item.checked);
              autonomyEnabled = Boolean(res.autonomyEnabled);
              updateTrayAndBadges();
            } catch {}
          },
        },
        { label: "重新加载控制台", enabled: connectionConfigured, click: () => winAlive() && mainWindow.loadURL(service.baseUrl).catch(() => {}) },
        ...(!app.isPackaged && snap.mode !== "remote"
          ? [
              { label: "📂 打开平台代码仓 (agent-company)", click: () => shell.openPath(CODE_ROOT) },
              { label: "📂 打开公司本体仓 (agent-hq)", click: () => shell.openPath(companyDir) },
            ]
          : []),
        { type: "separator" },
        { label: snap.mode === "remote" ? "退出远程桌面客户端" : "退出桌面窗口（保留后台公司服务）", click: () => quitApp(false) },
        ...(snap.ownership === "managed" ? [{ label: "完全退出（同时停止托管的后台服务）", click: () => quitApp(true) }] : []),
      ];
      tray.setContextMenu(Menu.buildFromTemplate(menuTemplate));
    }

    if (winAlive() && process.platform === "win32") {
      if (summary.hasUrgent) mainWindow.setOverlayIcon(loadNativeIcon("overlay-urgent.png"), "有新的 P0 紧急告警");
      else if (summary.hasPending) mainWindow.setOverlayIcon(loadNativeIcon("overlay-pending.png"), `${summary.pendingCount} 项待老板确认`);
      else mainWindow.setOverlayIcon(null, "");
    }
  }

  function emitNativeNotification(alert) {
    if (!alert) return;
    smokeTelemetry.notificationsFired.push({
      category: alert.category,
      id: alert.id,
      title: alert.title,
      body: alert.body,
      ts: new Date().toISOString(),
    });
    flushSmokeTelemetry();
    if (Notification.isSupported()) {
      const n = new Notification({
        title: alert.title,
        body: alert.body,
        icon: loadNativeIcon("app-icon.png"),
        urgency: alert.category === "decision" || alert.category === "ceo_report" ? "normal" : "critical",
      });
      n.on("click", () => showAndFocusWindow(alert.navigate || { roleId: "ceo", tab: "chat" }));
      n.show();
    }
    if (winAlive() && (!mainWindow.isVisible() || !mainWindow.isFocused())) mainWindow.flashFrame(true);
  }

  function createMainWindow() {
    const winState = loadWindowState(windowStatePath);
    mainWindow = new BrowserWindow({
      title: APP_NAME,
      ...winState,
      minWidth: 720,
      minHeight: 480,
      show: false,
      backgroundColor: "#0b0e14",
      icon: loadNativeIcon("app-icon.png"),
      autoHideMenuBar: true,
      titleBarStyle: "hidden",
      titleBarOverlay: { color: "#111622", symbolColor: "#e6edf7", height: 44 },
      webPreferences: { preload: PRELOAD_PATH, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
    });

    Menu.setApplicationMenu(null);
    smokeTelemetry.windowCreated = true;
    flushSmokeTelemetry();
    if (winState.isMaximized) mainWindow.maximize();

    const persistBounds = () => saveWindowState(windowStatePath, mainWindow);
    ["resized", "moved", "maximize", "unmaximize"].forEach((ev) => mainWindow.on(ev, persistBounds));
    mainWindow.on("focus", () => mainWindow?.flashFrame(false));
    mainWindow.on("close", (event) => {
      if (isQuitting) return persistBounds();
      event.preventDefault();
      mainWindow.hide();
      smokeTelemetry.hiddenToTray = true;
      flushSmokeTelemetry();
      if (!trayNoticeShown && !IS_SMOKE_MODE && Notification.isSupported()) {
        trayNoticeShown = true;
        new Notification({
          title: `${APP_NAME} 已最小化到系统托盘`,
          body: activeConfig.mode === "remote"
            ? "远程瘦客户端仍在托盘保持通知监听，点击托盘图标可随时恢复窗口。"
            : "公司后台 Watchdog 与员工巡检仍在持续运行，点击托盘图标可随时恢复窗口。",
          icon: loadNativeIcon("app-icon.png"),
        }).show();
      }
    });

    const wc = mainWindow.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      if (isServiceUrl(url)) return { action: "allow" };
      if (isWebUrl(url)) shell.openExternal(url).catch(() => {});
      return { action: "deny" };
    });
    const guardNavigation = (event, url) => {
      if (isServiceUrl(url) || url === LOADING_URL) return;
      event.preventDefault();
      if (isWebUrl(url)) shell.openExternal(url).catch(() => {});
    };
    wc.on("will-navigate", guardNavigation);
    wc.on("will-redirect", guardNavigation);
    wc.on("context-menu", (_ev, params) => {
      const items = params.isEditable
        ? [
            { label: "撤销", role: "undo" },
            { label: "重做", role: "redo" },
            { type: "separator" },
            { label: "剪切", role: "cut", enabled: params.editFlags.canCut },
            { label: "复制", role: "copy", enabled: params.editFlags.canCopy },
            { label: "粘贴", role: "paste", enabled: params.editFlags.canPaste },
            { label: "全选", role: "selectAll" },
          ]
        : params.selectionText?.trim()
        ? [{ label: "复制选中文本", role: "copy" }]
        : [];
      if (items.length) Menu.buildFromTemplate(items).popup({ window: mainWindow });
    });
    wc.on("did-fail-load", (_ev, errorCode, _desc, validatedURL, isMainFrame) => {
      if (isMainFrame && errorCode !== -3 && isServiceUrl(validatedURL)) {
        loadedAppUrl = false;
        mainWindow.loadFile(LOADING_HTML).catch(() => {});
      }
    });
    if (IS_SMOKE_MODE) {
      wc.on("console-message", (_ev, level, message, line, sourceId) => {
        if (level >= 3) { smokeTelemetry.consoleErrors.push({ level, message, line, sourceId }); flushSmokeTelemetry(); }
      });
      wc.on("render-process-gone", (_ev, details) => {
        smokeTelemetry.consoleErrors.push({ level: 3, message: `render-process-gone: ${details?.reason || "unknown"}` });
        flushSmokeTelemetry();
      });
    }
    wc.on("did-finish-load", () => {
      if (!isServiceUrl(wc.getURL())) return;
      loadedAppUrl = true;
      smokeTelemetry.loadedMainApp = true;
      flushSmokeTelemetry();
      wc.send("desktop:service-status", service.getSnapshot());
      if (IS_SMOKE_MODE && process.env.AGENT_COMPANY_SMOKE_CHECK_ROLE_EDITOR === "1") {
        setTimeout(() => runSmokeRoleEditorAudit(), 350);
      }
    });
    mainWindow.once("ready-to-show", () => { if (!IS_SMOKE_MODE) mainWindow.show(); });
    mainWindow.loadFile(LOADING_HTML).catch(() => {});
  }

  function createTray() {
    tray = new Tray(loadNativeIcon("tray-icon.png"));
    smokeTelemetry.trayCreated = true;
    flushSmokeTelemetry();
    tray.on("click", () => {
      if (!winAlive()) return;
      if (mainWindow.isVisible() && mainWindow.isFocused()) mainWindow.hide();
      else showAndFocusWindow();
    });
    tray.on("double-click", () => showAndFocusWindow());
    updateTrayAndBadges();
  }

  function bindServiceEvents() {
    service.on("status", (snap) => {
      smokeTelemetry.statusTransitions.push({ status: snap.status, detail: snap.detail, ts: new Date().toISOString() });
      flushSmokeTelemetry();
      if (winAlive()) {
        mainWindow.webContents.send("desktop:service-status", snap);
        if ((snap.status === "online" || snap.status === "auth_required") && !loadedAppUrl) {
          mainWindow.loadURL(service.baseUrl).catch(() => {});
        }
      }
      updateTrayAndBadges();
    });

    const syncBusyCountFromMap = () => {
      alerts.handleEmployeeState(Array.from(employeeStatuses.values(), (status) => ({ state: { status } })));
    };

    service.on("state", (state) => {
      if (!state) return;
      autonomyEnabled = Boolean(state.company?.autonomyEnabled ?? true);
      employeeStatuses.clear();
      for (const emp of state.employees || []) {
        employeeStatuses.set(emp.id, emp.state?.status || "idle");
      }
      alerts.seedFromState(state).forEach(emitNativeNotification);
      updateTrayAndBadges();
    });

    service.on("reconnected", (state) => {
      smokeTelemetry.reconnectedCount += 1;
      flushSmokeTelemetry();
      if (winAlive()) {
        if (!loadedAppUrl) mainWindow.loadURL(service.baseUrl).catch(() => {});
        else {
          mainWindow.webContents.send("desktop:service-reconnected", {
            ts: new Date().toISOString(),
            status: service.getSnapshot("RSI 热升级重连成功"),
            hasState: Boolean(state),
          });
        }
      }
      updateTrayAndBadges();
    });

    service.on("sse", ({ type, data }) => {
      if (type === "decisions_updated") {
        alerts.handleDecisions(data?.decisions || []).forEach(emitNativeNotification);
      } else if (type === "ceo_message") {
        emitNativeNotification(alerts.handleCeoMessage(data));
      } else if (type === "employee_state") {
        if (data?.roleId) {
          employeeStatuses.set(data.roleId, data.status || "idle");
          syncBusyCountFromMap();
        }
      } else if (type === "org_updated") {
        if (Array.isArray(data?.employees)) {
          employeeStatuses.clear();
          for (const emp of data.employees) {
            employeeStatuses.set(emp.id, emp.state?.status || "idle");
          }
          syncBusyCountFromMap();
        }
      } else if (type === "ceo_inbox_updated") {
        if (Array.isArray(data)) {
          alerts.handleCeoInbox(data).forEach(emitNativeNotification);
        } else if (data && (data.id || data.priority)) {
          alerts.handleCeoInbox([data]).forEach(emitNativeNotification);
        } else if (data && typeof data.processedCount === "number" && data.processedCount > 0) {
          alerts.handleCeoInbox([]);
        }
      } else if (type === "company_config" && typeof data?.autonomyEnabled === "boolean") {
        autonomyEnabled = data.autonomyEnabled;
      } else return;
      updateTrayAndBadges();
    });
  }

  function registerIpcHandlers() {
    const handlers = {
      "desktop:get-status": () => ({ ...service.getSnapshot(), ...alerts.getSummary(), companyDir, codeDir: CODE_ROOT, packaged: app.isPackaged, connectionConfigured }),
      "desktop:get-connection-config": () => ({
        mode: activeConfig.mode,
        packaged: app.isPackaged,
        remoteUrl: activeConfig.remoteUrl,
        hasSavedAuthToken: activeConfig.hasSavedAuthToken,
        hasActiveAuthToken: Boolean(activeConfig.authToken),
        envOverride: activeConfig.envOverride,
        addressFromEnv: activeConfig.addressFromEnv,
        tokenFromEnv: activeConfig.tokenFromEnv,
        configPath: activeConfig.configPath,
      }),
      "desktop:save-connection-config": async (_ev, payload = {}) => {
        const saved = saveDesktopConfig({
          configPath: desktopConfigPath,
          mode: app.isPackaged ? "remote" : payload.mode,
          remoteUrl: payload.remoteUrl,
          authToken: payload.authToken,
          keepExistingToken: payload.keepExistingToken !== false && !payload.clearAuthToken,
        });
        activeConfig = loadDesktopConfig({ configPath: desktopConfigPath, env: process.env });
        loadedAppUrl = false;
        connectionConfigured = true;
        updateTrayAndBadges();
        await service.reconfigure({ mode: activeConfig.mode, remoteUrl: activeConfig.remoteUrl, authToken: activeConfig.authToken });
        if (winAlive() && !loadedAppUrl && ["online", "auth_required"].includes(service.status)) {
          mainWindow.loadURL(service.baseUrl).catch(() => {});
        }
        return {
          ok: true,
          config: { mode: saved.mode, remoteUrl: saved.remoteUrl, hasSavedAuthToken: saved.hasSavedAuthToken, envOverride: activeConfig.envOverride },
          status: service.getSnapshot(),
        };
      },
      "desktop:hide-to-tray": () => (mainWindow?.hide(), { ok: true }),
      "desktop:quit-keep-service": () => quitApp(false),
      "desktop:quit-all": () => quitApp(true),
      "desktop:restart-service": () => !connectionConfigured ? null :
        service.ownership === "managed" ? service.restartManagedService() :
          service.reconfigure(activeConfig),
      "desktop:open-external": (_ev, url) => (typeof url === "string" && /^https?:\/\//i.test(url) ? shell.openExternal(url) : false),
      "desktop:open-path": (_ev, fsPath) => (!app.isPackaged && typeof fsPath === "string" && fsPath.trim() ? shell.openPath(fsPath) : ""),
      "desktop:install-shortcuts": () => installWindowsShortcuts(),
      "desktop:notify-test": () => {
        emitNativeNotification({
          category: "decision",
          id: `test-${Date.now()}`,
          title: "✅ Agent Company 原生桌面通知已就绪",
          body: "新的老板待确认卡片和 P0 紧急告警将通过 Windows 系统通知即时推送，点击即可直达控制台。",
          navigate: { roleId: "ceo", tab: "chat" },
        });
        return { ok: true };
      },
    };
    for (const [ch, fn] of Object.entries(handlers)) {
      ipcMain.handle(ch, (event, ...args) => {
        const frame = event.senderFrame;
        if (!frame || frame !== event.sender.mainFrame || (frame.url !== LOADING_URL && !isServiceUrl(frame.url))) {
          throw new Error("未经授权的桌面请求");
        }
        return fn(event, ...args);
      });
    }
  }

  app.on("second-instance", () => showAndFocusWindow());
  app.on("before-quit", () => { isQuitting = true; service.stop({ stopManagedBackend: stopBackendOnQuit }); });
  app.on("window-all-closed", () => { if (isQuitting) app.quit(); });

  app.whenReady().then(async () => {
    session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      let remoteOrigin = null;
      if (activeConfig?.mode === "remote" && activeConfig.remoteUrl) {
        try { remoteOrigin = new URL(activeConfig.remoteUrl).origin; } catch {}
      }
      const token = activeConfig?.authToken;
      if (remoteOrigin && token && urlOrigin(details.url) === remoteOrigin && !details.requestHeaders.Authorization && !details.requestHeaders.authorization) {
        return callback({ requestHeaders: { ...details.requestHeaders, Authorization: `Bearer ${token}` } });
      }
      callback({ requestHeaders: details.requestHeaders });
    });

    registerIpcHandlers();
    createMainWindow();
    createTray();
    bindServiceEvents();

    if (connectionConfigured) await service.start();
    if (IS_SMOKE_MODE && process.env.AGENT_COMPANY_SMOKE_TRIGGER_CLOSE === "1" && process.env.AGENT_COMPANY_SMOKE_CHECK_ROLE_EDITOR !== "1") {
      setTimeout(() => winAlive() && mainWindow.close(), 1200);
    }
  });
}
