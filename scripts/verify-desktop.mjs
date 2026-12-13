import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildCompanyEnv } from "../src/config/company-config.mjs";
import { createCompanyApp } from "../src/server.mjs";

const require = createRequire(import.meta.url);
const CODE_ROOT = path.resolve(import.meta.dirname, "..");
const packagedExe = process.env.AGENT_COMPANY_DESKTOP_EXE;
for (const key of Object.keys(process.env)) {
  if (key.startsWith("AGENT_COMPANY_") || key === "AGENT_HQ_DIR") delete process.env[key];
}
const ELECTRON_EXE = packagedExe || (() => {
  try {
    return require("electron");
  } catch {
    const bin = process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron";
    return path.join(CODE_ROOT, "node_modules", "electron", "dist", bin);
  }
})();
const MAIN_CJS = path.join(CODE_ROOT, "desktop", "main.cjs");

async function main() {
  assert.ok(fs.existsSync(ELECTRON_EXE), `Electron binary missing: ${ELECTRON_EXE}`);
  assert.ok(fs.existsSync(MAIN_CJS), `Desktop main missing: ${MAIN_CJS}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-desktop-smoke-"));
  const companyDir = path.join(tmpDir, "company");
  const dbPath = path.join(tmpDir, "company.db");
  const reportPath = path.join(tmpDir, "smoke-report.json");

  const app = createCompanyApp({ companyDir, startBackground: false, dbPath });
  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock", model: "mock-1", agentsMd: "Lead." });
  app.registry.saveRole({ id: "eng-lead", name: "Eng Lead", tier: 2, reportsTo: "ceo", runtime: "mock", model: "mock-1", agentsMd: "Build." });
  await app.checksReady;
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const port = app.server.address().port;

  const childEnv = buildCompanyEnv({ companyDir });
  const child = spawn(ELECTRON_EXE, packagedExe ? [] : [MAIN_CJS], {
    cwd: CODE_ROOT,
    env: {
      ...childEnv,
      AGENT_COMPANY_REMOTE_URL: `http://127.0.0.1:${port}`,
      AGENT_COMPANY_NO_SPAWN: "1",
      AGENT_COMPANY_PORT: String(port),
      AGENT_COMPANY_DESKTOP_SMOKE: "1",
      AGENT_COMPANY_SMOKE_REPORT: reportPath,
      AGENT_COMPANY_SMOKE_TRIGGER_CLOSE: "1",
      AGENT_COMPANY_SMOKE_CHECK_ROLE_EDITOR: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d.toString("utf8")));

  const readReport = () => {
    try {
      return fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, "utf8")) : null;
    } catch {
      return null;
    }
  };

  try {
    const deadline = Date.now() + 20000;
    let report = null;
    while (Date.now() < deadline) {
      report = readReport();
      if (
        report?.windowCreated &&
        report?.trayCreated &&
        report?.loadedMainApp &&
        report?.roleEditorAudit &&
        report?.hiddenToTray
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    assert.ok(report, `Desktop smoke report not written. stderr=${stderr}`);
    assert.equal(report.windowCreated, true, "Main BrowserWindow should be created");
    assert.equal(report.trayCreated, true, "System Tray should be created");
    assert.equal(report.loadedMainApp, true, "Desktop window should load live app URL");
    assert.ok(report.roleEditorAudit, "Role Editor DOM contract audit should have run");
    assert.equal(
      report.roleEditorAudit.ok,
      true,
      `Role Editor DOM contract audit failed: ${JSON.stringify(report.roleEditorAudit)}`
    );
    assert.equal((report.consoleErrors || []).length, 0, `Unexpected console errors: ${JSON.stringify(report.consoleErrors)}`);
    assert.equal(report.hiddenToTray, true, "Closing window should hide to tray without quitting");
    assert.equal(child.exitCode, null, "Electron app must stay alive in tray after close");

    // Verify proactive CEO report triggers a real Electron native desktop notification via SSE
    const reportMsg = app.db.addMessage({
      channel: "ceo",
      sender: "ceo",
      recipient: "owner",
      kind: "report",
      content: "📬 **CEO 批次主动汇报 · 桌面通知实机验收**（全部完成 2/2）\n\n所有下属任务均已汇总完毕。",
    });
    app.orchestrator.broadcast("ceo_message", reportMsg);

    const notifyDeadline = Date.now() + 8000;
    while (Date.now() < notifyDeadline) {
      report = readReport();
      if ((report?.notificationsFired || []).some((n) => n.category === "ceo_report" && n.id === reportMsg.id)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(
      (report?.notificationsFired || []).some((n) => n.category === "ceo_report" && n.id === reportMsg.id),
      `Expected ceo_report native notification in smoke report, got ${JSON.stringify(report?.notificationsFired)}`
    );

    // Verify RSI reconnect by cycling the isolated HTTP server on the same port
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
    await new Promise((r) => setTimeout(r, 400));
    await new Promise((r) => app.server.listen(port, "127.0.0.1", r));

    const reconnectDeadline = Date.now() + 15000;
    while (Date.now() < reconnectDeadline) {
      report = readReport();
      if ((report?.reconnectedCount || 0) >= 1) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.ok((report?.reconnectedCount || 0) >= 1, `Expected RSI reconnect >= 1, got ${JSON.stringify(report)}`);

    console.log("DESKTOP SMOKE PASS ->", JSON.stringify({
      windowCreated: report.windowCreated,
      trayCreated: report.trayCreated,
      loadedMainApp: report.loadedMainApp,
      hiddenToTray: report.hiddenToTray,
      roleEditorAudit: report.roleEditorAudit,
      consoleErrors: (report.consoleErrors || []).length,
      ceoReportNotified: (report.notificationsFired || []).some((n) => n.category === "ceo_report"),
      reconnectedCount: report.reconnectedCount,
    }));
  } finally {
    try {
      child.kill();
    } catch {}
    app.close();
    await new Promise((r) => setTimeout(r, 400));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
}

main().catch((err) => {
  console.error("DESKTOP SMOKE FAILED:", err);
  process.exit(1);
});
