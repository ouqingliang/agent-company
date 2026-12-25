import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { createCompanyApp } from "../src/server.mjs";
import { resolveReadableMarkdownFile } from "../src/api/routes-ops.mjs";
import { renderMarkdown, normalizeMarkdownDocPath, isMarkdownDocHref, isInlineDocCode, isImageDocHref } from "../ui/js/markdown.js";
import {
  closeFilePanel,
  closeImageLightbox,
  closeModal,
  openFilePanel,
  openImageLightbox,
  openMarkdownReaderModal,
  openNewRoleModal,
} from "../ui/js/views/modals.js";
import { cancelActiveResize, clampFilePanelWidth, initDesktopLayout, initKeyboardShortcuts } from "../ui/js/desktop-ux.js";
import { buildMermaidConfig, sanitizeMermaidSvg, svgToDataUrl, validateMermaidSource } from "../ui/js/mermaid-render.js";
import { bindMarkdownReaderDelegation, shouldReloadForBootCommit } from "../ui/js/main.js";

delete process.env.AGENT_COMPANY_AUTH_TOKEN;
delete process.env.AGENT_COMPANY_DEPTH;
delete process.env.AGENT_COMPANY_TASK_ID;
delete process.env.AGENT_COMPANY_OBJECTIVE_ID;
delete process.env.AGENT_COMPANY_CALLER_ROLE;

function makeTempCompany() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t9-reader-"));
  const companyDir = path.join(base, "agent-hq");
  const runsDir = path.join(companyDir, "runs", "smg-dept");
  const memoryDir = path.join(companyDir, "memory");
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(
    path.join(companyDir, "company.json"),
    JSON.stringify({
      name: "T9 Reader HQ",
      defaultCwd: base,
      port: 0,
      autonomyEnabled: true,
      dailyBriefingTime: "18:00",
      runtimeDefaults: {},
    }),
    "utf8"
  );
  const app = createCompanyApp({ companyDir, startBackground: false });
  return { base, companyDir, runsDir, memoryDir, app };
}

test("T9-1. GET /api/files/read serves workspace text/config/code/patch files (.md/.yaml/.json/.patch/.py/Dockerfile) & handles binary cleanly", async () => {
  const { base, runsDir, memoryDir, app } = makeTempCompany();
  const sampleReport = path.join(runsDir, "smg-plan-20261125.md");
  const memoryDoc = path.join(memoryDir, "guide.markdown");
  const yamlFile = path.join(runsDir, "serving-4p.yaml");
  const ymlFile = path.join(runsDir, "pipeline.yml");
  const jsonFile = path.join(runsDir, "metrics.json");
  const patchFile = path.join(runsDir, "fix-rope.patch");
  const pyFile = path.join(runsDir, "bench.py");
  const dockerFile = path.join(runsDir, "Dockerfile");
  const binFile = path.join(runsDir, "weights.bin");
  const nonNulBinFile = path.join(runsDir, "payload.br");
  const badBoundaryC0 = path.join(runsDir, "bad-c0-boundary.txt");
  const badBoundaryE0 = path.join(runsDir, "bad-e0-boundary.txt");
  const hugeDoc = path.join(runsDir, "huge-report.md");
  const hugeUtf8Doc = path.join(runsDir, "huge-zh.txt");
  fs.writeFileSync(sampleReport, "\uFEFF# SMG 规划报告\n\n- 关键结论：PASS\n", "utf8");
  fs.writeFileSync(memoryDoc, "## Memory Guide\n\nContent OK\n", "utf8");
  fs.writeFileSync(yamlFile, "apiVersion: v1\nkind: Serving\nreplicas: 4\n", "utf8");
  fs.writeFileSync(ymlFile, "stage: verify\nok: true\n", "utf8");
  fs.writeFileSync(jsonFile, JSON.stringify({ ok: true, tp: 8 }, null, 2), "utf8");
  fs.writeFileSync(patchFile, "--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-old\n+new\n", "utf8");
  fs.writeFileSync(pyFile, "print('ok')\n", "utf8");
  fs.writeFileSync(dockerFile, "FROM ubuntu:24.04\nRUN echo ok\n", "utf8");
  fs.writeFileSync(binFile, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x03]));
  const rawBr = zlib.brotliCompressSync(Buffer.from("agent-company-brotli-binary-test-".repeat(80)));
  const nonNulBytes = Buffer.from([...rawBr].filter((b) => b !== 0).concat([0xff, 0xfe, 0x80, 0xc3, 0x28]));
  assert.equal(nonNulBytes.includes(0), false, "Non-NUL binary fixture must contain zero NUL bytes");
  fs.writeFileSync(nonNulBinFile, nonNulBytes);
  fs.writeFileSync(badBoundaryC0, Buffer.concat([Buffer.alloc(512 * 1024 - 1, 0x41), Buffer.from([0xc0, 0xaf])]));
  fs.writeFileSync(badBoundaryE0, Buffer.concat([Buffer.alloc(512 * 1024 - 2, 0x41), Buffer.from([0xe0, 0x80, 0xaf])]));
  fs.writeFileSync(hugeDoc, "A".repeat(600 * 1024), "utf8");
  fs.writeFileSync(hugeUtf8Doc, "汉".repeat(200_000), "utf8");

  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const prevToken = process.env.AGENT_COMPANY_AUTH_TOKEN;

  try {
    // 1) Absolute path + file://#L10-L20 + relative path + .markdown -> format: "markdown"
    for (const reqPath of [
      sampleReport,
      `file://${sampleReport}#L10-L20`,
      "runs/smg-dept/smg-plan-20261125.md",
      memoryDoc,
    ]) {
      const r = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(reqPath)}`);
      assert.equal(r.status, 200, `Expected 200 for ${reqPath}, got ${r.status}`);
      const json = await r.json();
      assert.equal(json.ok, true);
      assert.equal(json.binary, false);
      assert.equal(json.format, "markdown");
      assert.equal(json.truncated, false);
      assert.ok(json.content.length > 0);
      assert.ok(!json.content.startsWith("\uFEFF"), "BOM must be stripped cleanly");
    }

    // 1b) Non-markdown text/config/code/patch/extensionless files -> 200 + format: "text"
    for (const [reqPath, expectedExt, expectedSubstr] of [
      [yamlFile, ".yaml", "replicas: 4"],
      [ymlFile, ".yml", "stage: verify"],
      [jsonFile, ".json", '"tp": 8'],
      [patchFile, ".patch", "+new"],
      [pyFile, ".py", "print('ok')"],
      [dockerFile, "", "FROM ubuntu:24.04"],
      ["runs/smg-dept/serving-4p.yaml", ".yaml", "apiVersion: v1"],
    ]) {
      const r = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(reqPath)}`);
      assert.equal(r.status, 200, `Expected 200 for ${reqPath}, got ${r.status}`);
      const json = await r.json();
      assert.equal(json.ok, true);
      assert.equal(json.binary, false);
      assert.equal(json.format, "text");
      assert.equal(json.ext, expectedExt);
      assert.ok(json.content.includes(expectedSubstr));
    }

    // 1c) Real binary files (with NUL byte AND non-NUL invalid UTF-8 / Brotli) -> 200 + binary: true, empty content
    const binRes = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(binFile)}`);
    assert.equal(binRes.status, 200);
    const binJson = await binRes.json();
    assert.equal(binJson.ok, true);
    assert.equal(binJson.binary, true);
    assert.equal(binJson.format, "binary");
    assert.equal(binJson.ext, ".bin");
    assert.equal(binJson.size, 8);
    assert.equal(binJson.content, "");

    const nonNulRes = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(nonNulBinFile)}`);
    assert.equal(nonNulRes.status, 200);
    const nonNulJson = await nonNulRes.json();
    assert.equal(nonNulJson.ok, true);
    assert.equal(nonNulJson.binary, true);
    assert.equal(nonNulJson.format, "binary");
    assert.equal(nonNulJson.ext, ".br");
    assert.equal(nonNulJson.content, "");

    // Illegal RFC 3629 UTF-8 lead/continuation bytes right at 512KB boundary (0xC0, 0xE0 0x80) must NOT be trimmed away
    for (const badFile of [badBoundaryC0, badBoundaryE0]) {
      const r = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(badFile)}`);
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.binary, true, `Expected binary:true for ${path.basename(badFile)}`);
      assert.equal(j.format, "binary");
      assert.equal(j.content, "");
    }

    // 2) Missing file -> 404
    const missRes = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(path.join(runsDir, "missing.md"))}`);
    assert.equal(missRes.status, 404);

    // 3) Oversized files (>512KB, including split multi-byte UTF-8 boundary) -> truncated cleanly without false binary
    const hugeRes = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(hugeDoc)}`);
    assert.equal(hugeRes.status, 200);
    const hugeJson = await hugeRes.json();
    assert.equal(hugeJson.truncated, true);
    assert.equal(Buffer.byteLength(hugeJson.content, "utf8"), 512 * 1024);

    const hugeUtf8Res = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(hugeUtf8Doc)}`);
    assert.equal(hugeUtf8Res.status, 200);
    const hugeUtf8Json = await hugeUtf8Res.json();
    assert.equal(hugeUtf8Json.binary, false);
    assert.equal(hugeUtf8Json.format, "text");
    assert.equal(hugeUtf8Json.truncated, true);
    assert.ok(hugeUtf8Json.content.startsWith("汉汉汉"));

    // 4) Auth protection & gzip compression
    process.env.AGENT_COMPANY_AUTH_TOKEN = "t9-secret-token";
    const unauth = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(sampleReport)}`);
    assert.equal(unauth.status, 401);

    const authGzip = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(hugeDoc)}`, {
      headers: {
        Authorization: "Bearer t9-secret-token",
        "Accept-Encoding": "gzip",
      },
    });
    assert.equal(authGzip.status, 200);
    assert.equal(authGzip.headers.get("content-encoding"), "gzip");
    const parsedGzip = await authGzip.json();
    assert.equal(parsedGzip.ok, true);
    assert.equal(parsedGzip.truncated, true);
    delete process.env.AGENT_COMPANY_AUTH_TOKEN;

    // 5) Draining must NEVER block read-only report viewing
    app.orchestrator.beginDrain({ requestedBy: "owner", reason: "test_drain_read" });
    const drainRead = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(sampleReport)}`);
    assert.equal(drainRead.status, 200);
    assert.match((await drainRead.json()).content, /SMG 规划报告/);
  } finally {
    if (prevToken === undefined) delete process.env.AGENT_COMPANY_AUTH_TOKEN;
    else process.env.AGENT_COMPANY_AUTH_TOKEN = prevToken;
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T9-2. GET /api/files/read blocks ../ traversal, symlinks escaping root, directories, sensitive credentials & null bytes", async () => {
  const { base, companyDir, runsDir, app } = makeTempCompany();
  const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t9-outside-"));
  const externalMd = path.join(externalDir, "secret-outside.md");
  fs.writeFileSync(externalMd, "# Outside Secret\n", "utf8");
  const parentFile = path.join(base, "parent-private.md");
  fs.writeFileSync(parentFile, "# Parent private\n");

  const symlinkEscape = path.join(runsDir, "escape-link.md");
  fs.symlinkSync(externalMd, symlinkEscape);

  const serviceRuntimeStatus = path.join(companyDir, "runtime", "services", "console-login", "status.json");
  const qrStatusFile = path.join(runsDir, "qr-login", "status.json");
  const qrAuthActionFile = path.join(runsDir, "qr-login", "auth-action.json");
  fs.mkdirSync(path.dirname(serviceRuntimeStatus), { recursive: true });
  fs.mkdirSync(path.dirname(qrStatusFile), { recursive: true });
  fs.writeFileSync(serviceRuntimeStatus, JSON.stringify({ status: "approving_authorize", action_nonce: "11111111-1111-4111-8111-111111111111" }), "utf8");
  fs.writeFileSync(qrStatusFile, JSON.stringify({ status: "approving_authorize", action_nonce: "22222222-2222-4222-8222-222222222222" }), "utf8");
  fs.writeFileSync(qrAuthActionFile, JSON.stringify({ action: "confirm_authorize" }), "utf8");
  fs.writeFileSync(
    path.join(companyDir, "services.json"),
    JSON.stringify({
      services: [
        {
          id: "console-qr-test",
          name: "Console QR",
          controlLevel: "green_qr_login",
          probe: { type: "json_expiry", path: "runs/smg-dept/qr-login/status.json" },
          qrLogin: { statusPath: "runs/smg-dept/qr-login/status.json", qrImage: "runs/smg-dept/qr-login/qr.png", script: "tools/qr.mjs", systemdUnit: "qr.service" },
        },
      ],
    }),
    "utf8"
  );

  const sensitiveFiles = [
    path.join(runsDir, ".env"),
    path.join(runsDir, ".env.local"),
    path.join(runsDir, ".netrc"),
    path.join(runsDir, ".lark-cli", "state.json"),
    path.join(runsDir, "privatekey"),
    path.join(runsDir, ".aws", "credentials"),
    path.join(runsDir, "browser-profile", "prefs.json"),
    path.join(runsDir, "browser-session", "data.json"),
    path.join(runsDir, "lease.json"),
    path.join(runsDir, "browser-cookie.txt"),
    path.join(runsDir, "db-password.txt"),
    path.join(runsDir, "shadow-passwd.conf"),
    path.join(runsDir, "server.key"),
    path.join(runsDir, "tls-cert.pem"),
    path.join(runsDir, "client.p12"),
    path.join(runsDir, "app-secret.yaml"),
    path.join(runsDir, "prod-credentials.json"),
    path.join(runsDir, "auth.json"),
    path.join(runsDir, "auth-action.json"),
    path.join(runsDir, "pi-session.json"),
    path.join(runsDir, "oauth-token.json"),
    path.join(runsDir, "id_rsa"),
    path.join(runsDir, "id_ed25519"),
    path.join(runsDir, "id_ed25519.pub"),
    path.join(runsDir, ".ssh", "config"),
    path.join(runsDir, ".aws", "config"),
    path.join(runsDir, "secrets", "token.md"),
    serviceRuntimeStatus,
    qrStatusFile,
    qrAuthActionFile,
  ];
  for (const f of sensitiveFiles) {
    if (fs.existsSync(f)) continue;
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, "SENSITIVE=1\n", "utf8");
  }
  const symlinkToSensitive = path.join(runsDir, "innocent.yaml");
  fs.symlinkSync(path.join(runsDir, "auth.json"), symlinkToSensitive);

  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    // Expect 403 for all unauthorized targets
    const blocked403 = [
      "../secret-outside.md",
      `${runsDir}/../../../${path.basename(externalDir)}/secret-outside.md`,
      path.join(runsDir, "..", "..", "..", "..", path.basename(externalDir), "secret-outside.md"),
      symlinkEscape,
      symlinkToSensitive,
      externalMd,
      parentFile,
      ...sensitiveFiles,
      "/etc/passwd",
      runsDir,
    ];
    for (const target of blocked403) {
      const r = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(target)}`);
      assert.equal(r.status, 403, `Expected 403 for blocked path ${target}, got ${r.status}`);
    }

    assert.equal((await fetch(`${baseUrl}/api/files/read?path=parent-private.md`)).status, 404);

    // Null byte / malformed encoding -> 400
    const nullRes = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(path.join(runsDir, "a.md\0.md"))}`);
    assert.ok([400, 403].includes(nullRes.status));
    assert.equal((await fetch(`${baseUrl}/api/files/read?path=`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/files/read?path=%E0%A4%A`)).status, 400);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(externalDir, { recursive: true, force: true });
  }
});

test("T9-3. renderMarkdown makes local text/config/code/patch links & inline code clickable, avoids false positives, and prevents XSS", () => {
  assert.equal(normalizeMarkdownDocPath("file:///srv/workspace/runs/a.md#L10-L20"), "/srv/workspace/runs/a.md");
  assert.equal(isMarkdownDocHref("file:///srv/workspace/runs/a.md#L10"), true);
  assert.equal(isMarkdownDocHref("runs/smg-dept/smg-plan-20261125.md"), true);
  assert.equal(isMarkdownDocHref("deploy/serving-4p.yaml"), true);
  assert.equal(isMarkdownDocHref("Dockerfile"), true);
  assert.equal(isMarkdownDocHref("chart.png"), false);
  assert.equal(isMarkdownDocHref("https://example.com/a.md"), false);
  assert.equal(isMarkdownDocHref("javascript:alert(1)//a.md"), false);

  // Inline code recognition vs expression false-positive prevention
  assert.equal(isInlineDocCode("runs/smg-dept/smg-plan-20261125.md"), true);
  assert.equal(isInlineDocCode("deploy/serving-4p.yaml"), true);
  assert.equal(isInlineDocCode("fix.patch"), true);
  assert.equal(isInlineDocCode("bench.py"), true);
  assert.equal(isInlineDocCode("Dockerfile"), true);
  assert.equal(isInlineDocCode("a.b"), false);
  assert.equal(isInlineDocCode("PASS"), false);
  assert.equal(isInlineDocCode("res.ok"), false);
  assert.equal(isInlineDocCode("npm run test"), false);

  const sample = [
    "# 一级标题",
    "## 二级标题",
    "> 引用说明 **加粗** 与 *斜体*",
    "---",
    "查看 [正式报告](file:///srv/workspace/runs/report.md#L12) 或 [同目录](/srv/workspace/runs/other.markdown#L1-L5) 以及 `runs/smg-dept/smg-plan-20261125.md`。",
    "配置文件：[服务配置](deploy/serving-4p.yaml)、[构建脚本](Dockerfile)、补丁 `patches/rope.patch`、表达式 `a.b`。",
    "外部链接：[站点](https://example.com/docs)",
    "危险输入：[点我](javascript:alert(1)) <script>window.pwn=1</script>",
    "",
    "| 模块 | 状态 |",
    "| :--- | :--- |",
    "| Reader | `PASS` |",
    "",
    "1. 第一项",
    "2. 第二项",
    "",
    "```markdown",
    "# 代码块内不要变成标题",
    "| 不是表格 |",
    "[not-link](file:///fake.md)",
    "```",
  ].join("\n");

  const html = renderMarkdown(sample);
  assert.match(html, /<h1>一级标题<\/h1>/);
  assert.match(html, /<h2>二级标题<\/h2>/);
  assert.match(html, /<blockquote>引用说明 <strong>加粗<\/strong> 与 <em>斜体<\/em><\/blockquote>/);
  assert.match(html, /<hr class="md-hr"\/>/);
  assert.match(html, /class="md-doc-link" data-md-path="\/srv\/workspace\/runs\/report\.md"/);
  assert.match(html, /class="md-doc-link" data-md-path="\/srv\/workspace\/runs\/other\.markdown"/);
  assert.match(html, /class="md-doc-link md-doc-code" data-md-path="runs\/smg-dept\/smg-plan-20261125\.md"/);
  assert.match(html, /class="md-doc-link" data-md-path="deploy\/serving-4p\.yaml"/);
  assert.match(html, /class="md-doc-link" data-md-path="Dockerfile"/);
  assert.match(html, /class="md-doc-link md-doc-code" data-md-path="patches\/rope\.patch"/);
  assert.ok(html.includes("表达式 <code>a.b</code>"), "Inline code expression a.b must NOT become a file link");
  assert.match(html, /class="md-ext-link"/);
  assert.match(html, /<div class="md-table-wrap"><table class="md-table"><thead><tr><th>模块<\/th><th>状态<\/th><\/tr><\/thead><tbody><tr><td>Reader<\/td><td><code>PASS<\/code><\/td><\/tr><\/tbody><\/table><\/div>/);
  assert.match(html, /<ol><li>第一项<\/li><li>第二项<\/li><\/ol>/);

  // Security: no raw <script>, no javascript: href
  assert.ok(!html.includes("<script>"));
  assert.ok(!/href="javascript:/i.test(html));
  assert.ok(html.includes("&lt;script&gt;"));

  // Code fence content remains inside <pre class="md-code-block"> untouched
  assert.match(html, /<pre class="md-code-block"><code># 代码块内不要变成标题\n\| 不是表格 \|\n\[not-link\]\(file:\/\/\/fake\.md\)<\/code><\/pre>/);
});

function makeMockClassList(set = new Set()) {
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    toggle: (c, f) => (f === undefined ? (set.has(c) ? (set.delete(c), false) : (set.add(c), true)) : f ? (set.add(c), true) : (set.delete(c), false)),
    contains: (c) => set.has(c),
  };
}

test("T9-4. modals.js & main.js reader contract: non-blocking side panel, refresh/race-safety, text/markdown/binary rendering & global .md-doc-link delegation", async () => {
  assert.equal(typeof openMarkdownReaderModal, "function");
  assert.equal(openMarkdownReaderModal, openFilePanel);
  assert.equal(typeof closeFilePanel, "function");
  assert.equal(typeof openNewRoleModal, "function");

  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const backdropClasses = new Set();
  const bodyClasses = new Set();
  const modalContent = { innerHTML: "", classList: makeMockClassList() };
  const modalBackdrop = { classList: makeMockClassList(backdropClasses) };
  const filePanel = { hidden: true, classList: makeMockClassList() };
  const filePanelResizer = { hidden: true };
  const filePanelContent = { innerHTML: "", querySelector: () => null };
  const elMap = {
    modalContent,
    modalBackdrop,
    filePanel,
    filePanelResizer,
    filePanelContent,
  };
  globalThis.document = {
    body: { classList: makeMockClassList(bodyClasses) },
    getElementById: (id) => elMap[id] || null,
  };

  try {
    closeModal();
    assert.equal(backdropClasses.has("open"), false);

    // 1) YAML text file opens in non-blocking right side panel without touching modalBackdrop
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        binary: false,
        format: "text",
        ext: ".yaml",
        path: "/ws/serving.yaml",
        name: "serving.yaml",
        size: 32,
        truncated: false,
        content: "kind: Serving\nreplicas: 4\n",
      }),
    });
    await openMarkdownReaderModal("/ws/serving.yaml");
    assert.equal(filePanel.hidden, false, "side panel must open");
    assert.equal(filePanelResizer.hidden, false, "side panel resizer must be visible");
    assert.equal(bodyClasses.has("file-panel-open"), true);
    assert.equal(backdropClasses.has("open"), false, "opening file panel must NOT open modal backdrop");
    assert.match(filePanelContent.innerHTML, /<pre class="md-reader-raw" id="mdReaderRaw">kind: Serving\nreplicas: 4\n<\/pre>/);
    assert.match(filePanelContent.innerHTML, /id="btnMdReaderRefresh"/);
    assert.match(filePanelContent.innerHTML, /id="btnMdCopyContent" style="">📋 复制全文/);
    assert.match(filePanelContent.innerHTML, /id="btnMdToggleRaw" style="display:none;"/);
    assert.doesNotMatch(filePanelContent.innerHTML, /id="mdReaderBody"/);

    // 2) Binary file updates side panel smoothly without garbled text or Copy Full button
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        binary: true,
        format: "binary",
        ext: ".bin",
        path: "/ws/model.bin",
        name: "model.bin",
        size: 2048,
        truncated: false,
        content: "",
      }),
    });
    await openMarkdownReaderModal("/ws/model.bin");
    assert.match(filePanelContent.innerHTML, /id="mdReaderBinary"/);
    assert.match(filePanelContent.innerHTML, /二进制文件不支持纯文本预览/);
    assert.match(filePanelContent.innerHTML, /id="btnMdCopyContent" style="display:none;"/);

    // 3) Race safety: slow older request must NOT overwrite newer file selection
    let resolveFirst;
    let callIdx = 0;
    globalThis.fetch = async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise((resolve) => {
          resolveFirst = () =>
            resolve({
              ok: true,
              status: 200,
              json: async () => ({ ok: true, format: "text", ext: ".txt", path: "/ws/old.txt", name: "old.txt", size: 3, content: "OLD" }),
            });
        });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, format: "text", ext: ".txt", path: "/ws/new.txt", name: "new.txt", size: 3, content: "NEW" }),
      };
    };
    const pOld = openFilePanel("/ws/old.txt");
    await openFilePanel("/ws/new.txt");
    resolveFirst();
    await pOld;
    assert.match(filePanelContent.innerHTML, /new\.txt/);
    assert.doesNotMatch(filePanelContent.innerHTML, /old\.txt/);

    closeFilePanel();
    assert.equal(filePanel.hidden, true);
    assert.equal(filePanelResizer.hidden, true);
    assert.equal(bodyClasses.has("file-panel-open"), false);

    // Delegation test with mock document listener
    const listeners = [];
    const opened = [];
    const mockDoc = {
      addEventListener: (ev, fn) => listeners.push({ ev, fn }),
    };
    bindMarkdownReaderDelegation(mockDoc, (p, opts) => opened.push({ p, opts }));
    assert.equal(listeners.length, 1);
    assert.equal(listeners[0].ev, "click");

    let prevented = false;
    const readerBody = {
      dataset: { docDir: "/srv/workspace/runs", docPath: "/srv/workspace/runs/index.md" },
      _mdHistory: ["/srv/workspace/runs/root.md"],
    };
    listeners[0].fn({
      preventDefault: () => { prevented = true; },
      target: {
        closest: (sel) => {
          if (sel === "a.md-doc-link") {
            return {
              dataset: { mdPath: "detail.md" },
              closest: (s2) => (s2 === ".md-reader-body" ? readerBody : null),
            };
          }
          return null;
        },
      },
    });
    assert.equal(prevented, true);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].p, "detail.md");
    assert.equal(opened[0].opts.baseDir, "/srv/workspace/runs");
    assert.deepEqual(opened[0].opts.history, ["/srv/workspace/runs/root.md", "/srv/workspace/runs/index.md"]);
  } finally {
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test("T9-5. bootCommit exposed on /api/health (<200B), /api/state?view=lite, /api/state, and SSE hello + reload trigger", async () => {
  assert.equal(shouldReloadForBootCommit("", "abc"), false);
  assert.equal(shouldReloadForBootCommit("abc", ""), false);
  assert.equal(shouldReloadForBootCommit("abc123", "abc123"), false);
  assert.equal(shouldReloadForBootCommit("abc123", "def456"), true);

  const { base, app } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.ok(Buffer.byteLength(healthText, "utf8") < 200, `/api/health grew too large: ${Buffer.byteLength(healthText)}B`);
    const healthJson = JSON.parse(healthText);
    assert.equal(typeof healthJson.bootCommit, "string");
    if (fs.existsSync(path.join(app.paths.codeDir, ".git"))) {
      assert.ok(healthJson.bootCommit.length > 0);
    }

    const liteJson = await (await fetch(`${baseUrl}/api/state?view=lite`)).json();
    assert.equal(liteJson.bootCommit, healthJson.bootCommit);
    assert.equal("bootCommit" in liteJson.company, false, "bootCommit must sit at top-level, not inside lite.company");

    const fullJson = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(fullJson.bootCommit, healthJson.bootCommit);

    // Check SSE hello event includes bootCommit
    const ssePayload = await new Promise((resolve, reject) => {
      const ac = new AbortController();
      fetch(`${baseUrl}/api/events`, { signal: ac.signal })
        .then(async (r) => {
          const reader = r.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const m = buf.match(/event:\s*hello\s*\ndata:\s*([^\n]+)/);
            if (m) {
              ac.abort();
              resolve(JSON.parse(m[1]));
              return;
            }
          }
          reject(new Error("SSE hello not received"));
        })
        .catch((err) => {
          if (err?.name !== "AbortError") reject(err);
        });
    });
    assert.equal(ssePayload.ok, true);
    assert.equal(ssePayload.bootCommit, healthJson.bootCommit);
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T9-6. GET /api/files/raw serves images safely with cookie auth, MIME, nosniff, SVG sandbox, 403 isolation & 413 cap", async () => {
  const { base, companyDir, runsDir, app } = makeTempCompany();
  const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-t9-raw-outside-"));
  const externalPng = path.join(externalDir, "secret.png");
  const validPng = path.join(runsDir, "chart.png");
  const validSvg = path.join(runsDir, "diagram.svg");
  const bigPng = path.join(runsDir, "oversize.png");
  const symlinkPng = path.join(runsDir, "escape.png");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  fs.writeFileSync(validPng, pngBytes);
  fs.writeFileSync(validSvg, '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>', "utf8");
  fs.writeFileSync(externalPng, pngBytes);
  fs.symlinkSync(externalPng, symlinkPng);
  const fd = fs.openSync(bigPng, "w");
  fs.ftruncateSync(fd, 10 * 1024 * 1024 + 64);
  fs.closeSync(fd);

  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const prevToken = process.env.AGENT_COMPANY_AUTH_TOKEN;

  try {
    // 1) Auth gate + Cookie login (how <img src="/api/files/raw?..."> authenticates in browser/Electron)
    process.env.AGENT_COMPANY_AUTH_TOKEN = "t9-img-cookie-secret";
    const unauth = await fetch(`${baseUrl}/api/files/raw?path=${encodeURIComponent(validPng)}`);
    assert.equal(unauth.status, 401);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "t9-img-cookie-secret" }),
    });
    assert.equal(loginRes.status, 200);
    const cookieHeader = String(loginRes.headers.get("set-cookie") || "").split(";")[0];
    assert.ok(cookieHeader.includes("agent_company_session="));

    const pngRes = await fetch(`${baseUrl}/api/files/raw?path=${encodeURIComponent(validPng)}`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get("content-type"), "image/png");
    assert.equal(pngRes.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), pngBytes);
    delete process.env.AGENT_COMPANY_AUTH_TOKEN;

    // 2) SVG sandbox CSP + allowed during draining
    app.orchestrator.beginDrain({ requestedBy: "owner", reason: "test_raw_drain" });
    const svgRes = await fetch(`${baseUrl}/api/files/raw?path=${encodeURIComponent(validSvg)}`);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get("content-type"), "image/svg+xml");
    assert.match(String(svgRes.headers.get("content-security-policy") || ""), /sandbox/);

    // 3) Security rejections (403) + oversized (413)
    const sampleMd = path.join(runsDir, "note.md");
    fs.writeFileSync(sampleMd, "# md", "utf8");
    for (const bad of [
      "../escape.png",
      `${runsDir}/../../../${path.basename(externalDir)}/secret.png`,
      symlinkPng,
      externalPng,
      sampleMd,
      path.join(companyDir, "company.json"),
    ]) {
      const r = await fetch(`${baseUrl}/api/files/raw?path=${encodeURIComponent(bad)}`);
      assert.equal(r.status, 403, `Expected 403 for ${bad}, got ${r.status}`);
    }

    const bigRes = await fetch(`${baseUrl}/api/files/raw?path=${encodeURIComponent(bigPng)}`);
    assert.equal(bigRes.status, 413);
  } finally {
    if (prevToken === undefined) delete process.env.AGENT_COMPANY_AUTH_TOKEN;
    else process.env.AGENT_COMPANY_AUTH_TOKEN = prevToken;
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(externalDir, { recursive: true, force: true });
  }
});

test("T9-7. renderMarkdown image parsing, lightbox modal, system reload button & F5/Ctrl+R shortcuts", () => {
  assert.equal(isImageDocHref("./charts/arch.png"), true);
  assert.equal(isImageDocHref("data:image/png;base64,AAA"), false);

  const md = [
    "![图1](./charts/arch.png)",
    "![外部图](https://example.com/demo.webp)",
    "![危险图](javascript:alert(1))",
    "![内联数据图](data:text/html,<script>alert(1)</script>)",
  ].join("\n");

  const html = renderMarkdown(md, { baseDir: "/srv/workspace/runs/smg" });
  const expectedApi = "/api/files/raw?path=%2Fsrv%2Fworkspace%2Fruns%2Fsmg%2Fcharts%2Farch.png";
  assert.ok(!html.includes("!<"), "Image syntax must not leave a stray leading bang");
  assert.ok(html.includes(`<img class="md-img" src="${expectedApi}"`));
  assert.match(html, /<figure class="md-figure">.*<figcaption class="md-figcaption">图1<\/figcaption><\/figure>/);
  assert.ok(html.includes(`<img class="md-img" src="https://example.com/demo.webp"`));
  // Unsafe protocols must never emit <img>
  const imgCount = (html.match(/<img\b/g) || []).length;
  assert.equal(imgCount, 2);

  // Lightbox and Esc priority contract
  assert.equal(typeof openImageLightbox, "function");
  assert.equal(typeof closeImageLightbox, "function");

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const elements = new Map();
  const keyListeners = [];
  const makeEl = (id) => {
    const cls = new Set();
    const el = {
      id,
      innerHTML: "",
      textContent: "",
      style: {},
      classList: {
        add: (c) => cls.add(c),
        remove: (c) => cls.delete(c),
        toggle: (c) => (cls.has(c) ? (cls.delete(c), false) : (cls.add(c), true)),
        contains: (c) => cls.has(c),
      },
      onclick: null,
    };
    elements.set(id, el);
    return el;
  };
  const systemSrc = fs.readFileSync(new URL("../ui/js/views/system-hub.js", import.meta.url), "utf8");
  assert.match(systemSrc, /id="btnHardReload"/);
  assert.match(systemSrc, /querySelector\("#btnHardReload"\)\.onclick = onReload/);
  makeEl("modalBackdrop");
  const lbEl = makeEl("imgLightbox");
  lbEl.classList.add("open");
  elements.get("modalBackdrop").classList.add("open");

  globalThis.document = {
    activeElement: null,
    body: { appendChild: () => {} },
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => makeEl(tag),
  };
  let reloaded = 0;
  let closedModal = 0;
  globalThis.window = {
    agentDesktop: { isDesktop: true },
    addEventListener: (ev, fn) => {
      if (ev === "keydown") keyListeners.push(fn);
    },
  };

  initKeyboardShortcuts({
    onSelectCeo: () => {},
    onSwitchTab: () => {},
    onRefresh: () => {},
    onHardReload: () => { reloaded += 1; },
    onCloseModal: () => { closedModal += 1; },
  });

  // Escape prioritizes closing #imgLightbox without closing underlying modal
  keyListeners[0]({ key: "Escape", preventDefault: () => {} });
  assert.equal(lbEl.classList.contains("open"), false);
  assert.equal(closedModal, 0);

  // F5 and Ctrl+R trigger onHardReload in Desktop App
  keyListeners[0]({ key: "F5", preventDefault: () => {} });
  keyListeners[0]({ key: "r", ctrlKey: true, shiftKey: false, preventDefault: () => {} });
  assert.equal(reloaded, 2);

  globalThis.document = prevDoc;
  globalThis.window = prevWin;
});

test("T9-8. Offline Mermaid rendering contract, strict security mode, SVG sanitizer, vendor asset serving & side-panel Escape/width prefs", async () => {
  const sample = [
    "# 架构图",
    "",
    "```mermaid  ",
    "flowchart LR",
    '  subgraph P["入口层"]',
    '    A["飞书 / SSO<br/>个人身份"] --> B["网关"]',
    "  end",
    "```",
    "",
    "```mermaid",
    "sequenceDiagram",
    "  A->>B: hello",
    "```",
    "",
    "```js",
    "const x = 1;",
    "```",
  ].join("\n");

  const html = renderMarkdown(sample);
  const mermaidMatches = html.match(/class="md-mermaid" data-mermaid-source="/g) || [];
  assert.equal(mermaidMatches.length, 2, "Both mermaid blocks (including trailing spaces) must produce .md-mermaid placeholders");
  assert.match(html, /class="md-code-block"><code>const x = 1;<\/code><\/pre>/);
  assert.match(html, /data-mermaid-source="flowchart LR\n  subgraph P\[&quot;入口层&quot;\]/);
  assert.match(html, /&lt;br\/&gt;/);

  // Strict security mode & htmlLabels enabled for <br/> line breaks
  const darkCfg = buildMermaidConfig("dark");
  assert.equal(darkCfg.securityLevel, "strict");
  assert.equal(darkCfg.startOnLoad, false);
  assert.equal(darkCfg.theme, "dark");
  assert.equal(darkCfg.flowchart.htmlLabels, true);
  assert.equal(buildMermaidConfig("default").theme, "default");

  // Source pre-validation blocks external resources (incl. relative/protocol-relative img nodes, frontmatter config), directives & dangerous HTML before mermaid.render()
  assert.equal(validateMermaidSource('flowchart LR\n  A["OK<br/>换行"] --> B').ok, true);
  assert.equal(validateMermaidSource('flowchart LR\n  A@{ shape: rect } --> B["入口<br/>SSO"]').ok, true);
  assert.equal(validateMermaidSource('flowchart LR\n  A@{ shape: rect }\n  A --> B\n  %% a/b').ok, true);
  assert.equal(validateMermaidSource('sequenceDiagram\n  participant A as Alice\n  A->>B: hi').ok, true);
  for (const unsafe of [
    'flowchart LR\n  A["<img src=https://evil.example/x.png>"]',
    'flowchart LR\n  A["<image href=https://evil.example/x.png/>"]',
    'flowchart LR\n  A@{ img: "/local/leak.png", label: "x" }',
    'flowchart LR\n  A@{ "img": "/local/leak.png", label: "x" }',
    "flowchart LR\n  A@{ 'img': '/local/leak.png', label: 'x' }",
    'flowchart LR\n  A["//evil.example/x.png"]',
    '---   \nconfig:\n  theme: base\n---\nflowchart LR\n  A-->B',
    '---\u00A0\nconfig:\n  theme: base\n---\nflowchart LR\n  A-->B',
    '---\u3000\nconfig:\n  theme: base\n---\nflowchart LR\n  A-->B',
    'flowchart LR\n  A@{ "im\\u0067": "/leak.png", label: "x" }',
    'flowchart LR\n  A@{ label: "a}b", img: "/leak.png" }',
    'sequenceDiagram\n  participant A@{ "icon": "custom" }',
    '---\nconfig:\n  theme: base\n---\nflowchart LR\n  A-->B',
    'flowchart LR\n  A["click"]\n  style A background:url(https://evil.example/bg.png)',
    '%%{init: {"securityLevel": "loose"}}%%\nflowchart LR\n  A-->B',
    'flowchart LR\n  A["<script>alert(1)</script>"]',
    'flowchart LR\n  A["<a href=javascript:alert(1)>x</a>"]',
  ]) {
    assert.equal(validateMermaidSource(unsafe).ok, false, `Must reject unsafe source: ${unsafe}`);
  }

  // svgToDataUrl preserves/restores XHTML namespace on direct <foreignObject> HTML children for standalone <img> rendering
  const dataUrl = svgToDataUrl('<svg><foreignObject><div>飞书<br>归属</div></foreignObject></svg>', "dark");
  const decodedSvg = decodeURIComponent(dataUrl.replace(/^data:image\/svg\+xml;charset=utf-8,/, ""));
  assert.match(decodedSvg, /<svg[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(decodedSvg, /<div xmlns="http:\/\/www\.w3\.org\/1999\/xhtml"/);
  assert.match(decodedSvg, /<br\s*\/>/);

  // Without browser DOMParser, sanitizeMermaidSvg refuses to emit unparsed SVG (real DOMParser branch is tested in headless Chromium)
  assert.equal(sanitizeMermaidSvg("<svg><text>OK</text></svg>"), "");

  // File panel width clamping reserves >=420px for main conversation pane on desktop & >=380px on 769-1080px two-pane mode
  assert.equal(clampFilePanelWidth(120, 1440, 290), 320);
  assert.equal(clampFilePanelWidth(520, 1440, 290), 520);
  assert.equal(clampFilePanelWidth(1200, 1440, 440), 1440 - 440 - 420 - 8);
  assert.equal(clampFilePanelWidth(1200, 1440, 0), Math.floor(1440 * 0.56));
  assert.equal(clampFilePanelWidth(900, 800, 0), Math.floor(800 * 0.48));

  // Drag lifecycle cleanup: Esc cancels active resize even while focus stays in TEXTAREA (without closing panel)
  const prevDocDrag = globalThis.document;
  const prevWinDrag = globalThis.window;
  const prevLS = globalThis.localStorage;
  const winListeners = new Map();
  const savedPrefs = {};
  const dragBodyClasses = new Set();
  const handleClasses = new Set();
  const resizerEl = { classList: makeMockClassList(handleClasses), onmousedown: null };
  const panelEl = { hidden: false };
  const modalEl = { classList: makeMockClassList() };
  const lbEl = { classList: makeMockClassList() };
  globalThis.localStorage = {
    getItem: () => JSON.stringify(savedPrefs),
    setItem: (_, v) => Object.assign(savedPrefs, JSON.parse(v)),
  };
  globalThis.document = {
    activeElement: { tagName: "TEXTAREA" },
    documentElement: { style: { setProperty: () => {} } },
    body: { classList: makeMockClassList(dragBodyClasses) },
    querySelector: () => ({ getBoundingClientRect: () => ({ width: 290 }) }),
    getElementById: (id) => (id === "filePanelResizer" ? resizerEl : id === "filePanel" ? panelEl : id === "modalBackdrop" ? modalEl : id === "imgLightbox" ? lbEl : null),
  };
  globalThis.window = {
    innerWidth: 1440,
    addEventListener: (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, new Set());
      winListeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => winListeners.get(ev)?.delete(fn),
  };
  let closedPanelDuringInputEsc = 0;
  initDesktopLayout();
  initKeyboardShortcuts({
    onSelectCeo: () => {},
    onSwitchTab: () => {},
    onRefresh: () => {},
    onCloseModal: () => {},
    onCloseFilePanel: () => { closedPanelDuringInputEsc += 1; },
  });
  resizerEl.onmousedown({ preventDefault: () => {} });
  assert.equal(dragBodyClasses.has("resizing"), true);
  assert.equal(handleClasses.has("dragging"), true);
  for (const fn of [...(winListeners.get("mousemove") || [])]) fn({ clientX: 1440 - 600 });
  assert.equal(savedPrefs.filePanelWidth, 600);
  // Press Escape while focused inside TEXTAREA -> cancels resize, keeps panel open
  for (const fn of [...(winListeners.get("keydown") || [])]) fn({ key: "Escape", preventDefault: () => {} });
  assert.equal(dragBodyClasses.has("resizing"), false);
  assert.equal(handleClasses.has("dragging"), false);
  assert.equal(closedPanelDuringInputEsc, 0);
  for (const fn of [...(winListeners.get("mousemove") || [])]) fn({ clientX: 1440 - 800 });
  assert.equal(savedPrefs.filePanelWidth, 600, "width must not change after Escape cancelled resize");
  // Also verify cancelActiveResize & blur stop resize
  resizerEl.onmousedown({ preventDefault: () => {} });
  cancelActiveResize();
  assert.equal(dragBodyClasses.has("resizing"), false);
  resizerEl.onmousedown({ preventDefault: () => {} });
  for (const fn of [...(winListeners.get("blur") || [])]) fn();
  assert.equal(dragBodyClasses.has("resizing"), false);
  globalThis.document = prevDocDrag;
  globalThis.window = prevWinDrag;
  globalThis.localStorage = prevLS;

  // Escape priority: lightbox > modal > filePanel (ignored when typing in input/textarea)
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const keyListeners = [];
  const filePanel = { hidden: false };
  const modalBackdrop = { classList: { contains: () => false } };
  const imgLightbox = { classList: { contains: () => false } };
  globalThis.document = {
    activeElement: { tagName: "BODY" },
    getElementById: (id) => (id === "filePanel" ? filePanel : id === "modalBackdrop" ? modalBackdrop : id === "imgLightbox" ? imgLightbox : null),
  };
  globalThis.window = {
    addEventListener: (ev, fn) => {
      if (ev === "keydown") keyListeners.push(fn);
    },
  };
  let closedPanel = 0;
  initKeyboardShortcuts({
    onSelectCeo: () => {},
    onSwitchTab: () => {},
    onRefresh: () => {},
    onCloseModal: () => {},
    onCloseFilePanel: () => { closedPanel += 1; },
  });
  globalThis.document.activeElement = { tagName: "TEXTAREA" };
  keyListeners[0]({ key: "Escape", preventDefault: () => {} });
  assert.equal(closedPanel, 0, "Escape inside textarea must not dismiss side panel");
  globalThis.document.activeElement = { tagName: "BODY" };
  keyListeners[0]({ key: "Escape", preventDefault: () => {} });
  assert.equal(closedPanel, 1);
  globalThis.document = prevDoc;
  globalThis.window = prevWin;

  // Local vendored mermaid bundle served offline with gzip & cache header
  const { base, app } = makeTempCompany();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const res = await fetch(`${baseUrl}/vendor/mermaid.min.js`, { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(res.status, 200);
    assert.match(String(res.headers.get("content-type") || ""), /javascript/);
    assert.match(String(res.headers.get("cache-control") || ""), /max-age=86400/);
    assert.equal(res.headers.get("content-encoding"), "gzip");
    const body = await res.text();
    assert.ok(body.length > 500_000, "vendored mermaid.min.js must be complete");
  } finally {
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("T9-html. HTML/HTM preview: backend format='html', strict empty sandbox iframe, XSS escaping, source toggle, zoom & real report", async () => {
  const { base, runsDir, app } = makeTempCompany();
  const htmlFile = path.join(runsDir, "report.html");
  const htmFile = path.join(runsDir, "mini.htm");
  const binHtmlFile = path.join(runsDir, "corrupt.html");
  const hugeHtmlFile = path.join(runsDir, "huge.html");
  const xssPayload = '<!DOCTYPE html><html><body><h1>报告</h1><script>alert("xss")</script><img src="x" onerror="fetch(\'/api/state\')"><svg viewBox="0 0 100 40"><rect width="100" height="40"/></svg></body></html>';
  fs.writeFileSync(htmlFile, "\uFEFF" + xssPayload, "utf8");
  fs.writeFileSync(htmFile, "<html><body><p>HTM OK</p></body></html>", "utf8");
  fs.writeFileSync(binHtmlFile, Buffer.from([0x3c, 0x68, 0x74, 0x00, 0x6d, 0x6c, 0x3e]));
  fs.writeFileSync(hugeHtmlFile, "<html><body>" + "X".repeat(600 * 1024) + "</body></html>", "utf8");

  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;

  try {
    // 1) Backend returns format: "html" for .html/.htm, keeps binary detection & 512KB truncation
    for (const [reqPath, expectedExt, expectedSubstr] of [
      [htmlFile, ".html", "<svg viewBox="],
      [`file://${htmlFile}#L1-L2`, ".html", "<h1>报告</h1>"],
      [htmFile, ".htm", "HTM OK"],
      ["runs/smg-dept/report.html", ".html", "<h1>报告</h1>"],
    ]) {
      const r = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(reqPath)}`);
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.ok, true);
      assert.equal(j.binary, false);
      assert.equal(j.format, "html");
      assert.equal(j.ext, expectedExt);
      assert.equal(j.truncated, false);
      assert.ok(!j.content.startsWith("\uFEFF"), "BOM must be stripped");
      assert.ok(j.content.includes(expectedSubstr));
    }

    const rBin = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(binHtmlFile)}`);
    const jBin = await rBin.json();
    assert.equal(jBin.binary, true);
    assert.equal(jBin.format, "binary");

    const rHuge = await fetch(`${baseUrl}/api/files/read?path=${encodeURIComponent(hugeHtmlFile)}`);
    const jHuge = await rHuge.json();
    assert.equal(jHuge.format, "html");
    assert.equal(jHuge.truncated, true);

    // 2) Real report fixture check (if present on this host) via backend resolver against real companyDir
    const realReport = "/mnt/qjh000/oql/agent-hq/workspaces/feishu-lead/task-my08nlkk-a9746a/taili-501-report-20261223.html";
    if (fs.existsSync(realReport)) {
      const rReal = resolveReadableMarkdownFile(realReport, {
        paths: { companyDir: "/mnt/qjh000/oql/agent-hq" },
        companyConfig: { defaultCwd: "/mnt/qjh000/oql/agent-hq" },
      });
      assert.equal(rReal.ok, true);
      assert.equal(rReal.status, 200);
      assert.equal(rReal.data.binary, false);
      assert.equal(rReal.data.format, "html");
      assert.equal(rReal.data.truncated, false);
      assert.match(rReal.data.content, /<svg viewBox="0 0 1660 895"/);
      assert.doesNotMatch(rReal.data.content, /<script\b/i);
    }

    // 3) Frontend contract: strict empty sandbox="", no allow-same-origin/allow-scripts, escaped srcdoc, toggle & zoom
    const bodyClasses = new Set();
    const scrollClasses = new Set();
    const makeEl = (extra = {}) => ({
      innerHTML: "",
      textContent: "",
      style: {},
      onclick: null,
      classList: makeMockClassList(),
      ...extra,
    });
    let elMap = {};
    const filePanel = makeEl({ hidden: true });
    const filePanelResizer = makeEl({ hidden: true });
    const filePanelContent = makeEl({ querySelector: () => null });
    const bindDynamicEls = () => {
      elMap = {
        filePanel,
        filePanelResizer,
        filePanelContent,
        filePanelScroll: makeEl({ classList: makeMockClassList(scrollClasses) }),
        mdReaderHtmlWrap: makeEl(),
        mdReaderHtmlFrame: makeEl(),
        mdReaderRaw: makeEl({ style: { display: "none" } }),
        btnMdToggleRaw: makeEl({ style: { display: "none" }, textContent: "📝 源码" }),
        mdReaderZoom: makeEl({ style: { display: "none" } }),
        btnHtmlZoomOut: makeEl(),
        btnHtmlZoomReset: makeEl({ textContent: "100%" }),
        btnHtmlZoomIn: makeEl(),
        btnMdCopyContent: makeEl(),
        btnMdCopyPath: makeEl(),
        btnMdReaderRefresh: makeEl(),
        btnMdReaderClose: makeEl(),
      };
    };
    globalThis.document = {
      body: { classList: makeMockClassList(bodyClasses) },
      getElementById: (id) => {
        if (id === "filePanelContent") return filePanelContent;
        return elMap[id] || null;
      },
    };
    bindDynamicEls();
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        binary: false,
        format: "html",
        ext: ".html",
        path: htmlFile,
        name: "report.html",
        size: Buffer.byteLength(xssPayload),
        truncated: false,
        content: xssPayload,
      }),
    });

    await openFilePanel(htmlFile);
    const rendered = filePanelContent.innerHTML;
    assert.match(rendered, /class="file-panel-scroll is-html-preview"/);
    assert.match(rendered, /<iframe class="md-reader-html-frame" id="mdReaderHtmlFrame" sandbox="" referrerpolicy="no-referrer"/);
    assert.doesNotMatch(rendered, /allow-same-origin|allow-scripts|allow-top-navigation|allow-forms|allow-popups/i);
    assert.ok(!rendered.includes('<script>alert("xss")</script>'), "raw <script> must be escaped inside srcdoc");
    assert.ok(rendered.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), "XSS payload must be entity-escaped inside srcdoc");
    assert.match(rendered, /id="btnMdCopyContent" style="">📋 复制全文/);
    assert.equal(elMap.btnMdToggleRaw.style.display, "");
    assert.equal(elMap.mdReaderZoom.style.display, "");

    // Zoom out (1 -> 0.8), reset (1), zoom in (1 -> 1.25)
    elMap.btnHtmlZoomOut.onclick();
    assert.equal(elMap.btnHtmlZoomReset.textContent, "80%");
    assert.equal(elMap.mdReaderHtmlFrame.style.transform, "scale(0.8)");
    assert.equal(elMap.mdReaderHtmlFrame.style.width, "125.00%");
    elMap.btnHtmlZoomReset.onclick();
    assert.equal(elMap.btnHtmlZoomReset.textContent, "100%");
    assert.equal(elMap.mdReaderHtmlFrame.style.transform, "");
    elMap.btnHtmlZoomIn.onclick();
    assert.equal(elMap.btnHtmlZoomReset.textContent, "125%");
    assert.equal(elMap.mdReaderHtmlFrame.style.width, "80.00%");

    // Toggle preview -> raw -> preview
    elMap.btnMdToggleRaw.onclick();
    assert.equal(elMap.mdReaderHtmlWrap.style.display, "none");
    assert.equal(elMap.mdReaderRaw.style.display, "");
    assert.equal(elMap.mdReaderZoom.style.display, "none");
    assert.equal(elMap.btnMdToggleRaw.textContent, "🌐 预览");
    assert.equal(scrollClasses.has("is-html-preview"), false);

    elMap.btnMdToggleRaw.onclick();
    assert.equal(elMap.mdReaderHtmlWrap.style.display, "");
    assert.equal(elMap.mdReaderRaw.style.display, "none");
    assert.equal(elMap.mdReaderZoom.style.display, "");
    assert.equal(elMap.btnMdToggleRaw.textContent, "📝 源码");
    assert.equal(scrollClasses.has("is-html-preview"), true);

    // 4) Truncated HTML shows clear warning banner
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        binary: false,
        format: "html",
        ext: ".html",
        path: hugeHtmlFile,
        name: "huge.html",
        size: 600 * 1024,
        truncated: true,
        content: "<html><body>truncated",
      }),
    });
    await openFilePanel(hugeHtmlFile);
    assert.match(filePanelContent.innerHTML, /已截断展示前 512 KB 内容.*HTML 截断可能影响排版/);
  } finally {
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
    app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
