import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { parseFlags } from "../bin/co.mjs";

const execFileAsync = promisify(execFile);
const CO_BIN = path.resolve(import.meta.dirname, "../bin/co.mjs");

function runCo(args, env = {}) {
  const baseEnv = { ...process.env };
  for (const key of Object.keys(baseEnv)) {
    if (/^(?:AGENT_COMPANY_|AGENT_HQ_)/.test(key)) delete baseEnv[key];
  }
  return execFileAsync(process.execPath, [CO_BIN, ...args], {
    env: { ...baseEnv, ...env },
  });
}

async function expectCoError(args, pattern, env = {}) {
  await assert.rejects(
    runCo(args, env),
    (err) => {
      assert.equal(err.code, 1, `expected exit code 1 for ${args.join(" ")}, got ${err.code}: ${err.stderr}`);
      assert.match(err.stderr, pattern, `stderr for ${args.join(" ")} did not match ${pattern}: ${err.stderr}`);
      return true;
    }
  );
}

test("parseFlags rejects unknown flags with hints and rejects '=' syntax on known flags", () => {
  assert.throws(() => parseFlags(["dev", "--cwd", "/tmp"]), /未知参数: --cwd（请改用 --dir）/);
  assert.throws(() => parseFlags(["dev", "--workdir", "/tmp"]), /未知参数: --workdir（请改用 --dir）/);
  assert.throws(() => parseFlags(["dev", "--bg"]), /未知参数: --bg（请改用 --async）/);
  assert.throws(() => parseFlags(["dev", "--background"]), /未知参数: --background（请改用 --async）/);
  assert.throws(() => parseFlags(["dev", "--detach"]), /未知参数: --detach（请改用 --async）/);
  assert.throws(() => parseFlags(["dev", "--body", "hi"]), /未知参数: --body（请改用 --file）/);
  assert.throws(() => parseFlags(["dev", "--ref", "a.md"]), /未知参数: --ref（请改用 --ref-file）/);
  assert.throws(() => parseFlags(["dev", "--target", "b.md"]), /未知参数: --target（请改用 --target-file）/);
  assert.throws(() => parseFlags(["dev", "--cwd=/tmp"]), /未知参数: --cwd=\/tmp（请改用 --dir）/);
  assert.throws(() => parseFlags(["dev", "--bogus"]), /^Error: 未知参数: --bogus$/);
  assert.throws(() => parseFlags(["--json", "-x", "list"], { jsonOutput: true }), /^Error: 未知参数: -x$/);
  assert.throws(() => parseFlags(["--json", "-h=true", "list"], { jsonOutput: true }), /布尔参数 -h 不接受 "=" 赋值/);
  assert.throws(() => parseFlags(["--json", "--pending_only", "list"], { jsonOutput: true }), /^Error: 未知参数: --pending_only$/);
  assert.throws(() => parseFlags(["--dry_run"]), /^Error: 未知参数: --dry_run$/);
  assert.throws(() => parseFlags(["--_dry_run"]), /^Error: 未知参数: --_dry_run$/);
  assert.throws(() => parseFlags(["---dry-run"]), /^Error: 未知参数: ---dry-run$/);
  assert.throws(() => parseFlags(["--json", "--_pending_only", "list"], { jsonOutput: true }), /^Error: 未知参数: --_pending_only$/);
  assert.throws(() => parseFlags(["dev", "--dir=/tmp"]), /参数 --dir 不支持 "=" 写法，请改用 --dir <值>/);
  assert.throws(() => parseFlags(["dev", "--async=true"]), /布尔参数 --async 不接受 "=" 赋值/);
  assert.throws(() => parseFlags(["--json=true"], { jsonOutput: true }), /布尔参数 --json 不接受 "=" 赋值/);
  assert.throws(() => parseFlags(["--json=[]"], { jsonOutput: false }), /参数 --json 不支持 "=" 写法，请改用 --json <值>/);
  assert.throws(() => parseFlags(["dev", "--goal", "--bg", "--file", "task.md"]), /未知参数: --bg（请改用 --async）/);
  assert.throws(() => parseFlags(["--text", "--bg"]), /未知参数: --bg（请改用 --async）/);
  assert.throws(() => parseFlags(["--text", "--async=true"]), /布尔参数 --async 不接受 "=" 赋值/);
  assert.throws(() => parseFlags(["--file", "--file", "a.md"]), /参数 --file 缺少值/);
  assert.throws(() => parseFlags(["--text", "--text", "hi"]), /参数 --text 缺少值/);
  assert.throws(() => parseFlags(["--ref-file", "--file", "a.md"]), /参数 --ref-file 缺少值/);
  assert.throws(() => parseFlags(["--text", "", "--text", "hi"]), /参数 --text 缺少值或为空/);
  assert.throws(() => parseFlags(["--text", "   ", "--text", "hi"]), /参数 --text 缺少值或为空/);
  assert.throws(() => parseFlags(["--file", "", "--file", "a.md"]), /参数 --file 缺少值或为空/);
  assert.throws(() => parseFlags(["正文", "--title", "--title"]), /参数 --title 缺少值或为空/);
  assert.throws(() => parseFlags(["正文", "--title", "", "--title", ""]), /参数 --title 缺少值或为空/);
  assert.throws(() => parseFlags(["正文", "--title", "", "--title", "   "]), /参数 --title 缺少值或为空/);
  assert.throws(() => parseFlags(["正文", "--title", "--title", ""]), /参数 --title 缺少值或为空/);
  assert.throws(() => parseFlags(["正文", "--title", "ok", "--title"]), /参数 --title 缺少值/);
  assert.deepEqual(parseFlags(["正文", "--goal", "-h"]), { pos: ["正文"], flags: { help: true } });
  assert.deepEqual(parseFlags(["dev", "任务", "--title", "-h"]), { pos: ["dev", "任务"], flags: { title: "", help: true } });
  assert.deepEqual(parseFlags(["--text", "-h"]), { pos: [], flags: { text: "", help: true } });
  assert.deepEqual(parseFlags(["--file", "--", "--literal"]), { pos: ["--literal"], flags: { file: "" } });
});

test("parseFlags supports '--' separator and preserves negative numbers, stdin '-', and legacy flags", () => {
  assert.deepEqual(parseFlags(["dev", "--dir", "/tmp", "--", "--literal", "--bg"]), {
    pos: ["dev", "--literal", "--bg"],
    flags: { dir: "/tmp" },
  });
  assert.deepEqual(parseFlags(["-", "-1", "--async"]), {
    pos: ["-", "-1"],
    flags: { async: true },
  });
  assert.deepEqual(parseFlags(["--text", "---\ntitle: 示例\n---\n正文", "--json"], { jsonOutput: true }), {
    pos: [],
    flags: { text: "---\ntitle: 示例\n---\n正文", json: true },
  });
  assert.deepEqual(parseFlags(["---", "- item"]), {
    pos: ["---", "- item"],
    flags: {},
  });
  assert.deepEqual(parseFlags(["q", "--json"], { jsonOutput: true }), {
    pos: ["q"],
    flags: { json: true },
  });
  assert.deepEqual(parseFlags(["--json", "[]"], { jsonOutput: false }), {
    pos: [],
    flags: { json: "[]" },
  });
  assert.deepEqual(parseFlags(["dev", "--interrupt", "--goal", "old"]), {
    pos: ["dev"],
    flags: {},
  });
});

test("CLI rejects unknown flags and --file/positional conflicts across subcommands", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "co-cli-flags-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const taskFile = path.join(dir, "task.md");
  const jsonFile = path.join(dir, "batch.json");
  fs.writeFileSync(taskFile, "来自文件的真实正文\n", "utf8");
  fs.writeFileSync(jsonFile, JSON.stringify([{ toRole: "dev", description: "x" }]), "utf8");
  const env = { AGENT_HQ_DIR: dir, AGENT_COMPANY_URL: "http://127.0.0.1:9" };

  // Original incident repros
  await expectCoError(["delegate", "dev", "--cwd", dir, "--bg", "--file", taskFile], /未知参数: --cwd（请改用 --dir）/, env);
  await expectCoError(["delegate", "dev", "--bg", "--file", taskFile], /未知参数: --bg（请改用 --async）/, env);
  await expectCoError(["review", "检查", "--cwd", dir], /未知参数: --cwd（请改用 --dir）/, env);
  await expectCoError(["decide", "标题", "--bogus"], /未知参数: --bogus/, env);
  await expectCoError(["unknown-cmd", "--flag", "1"], /未知子命令: unknown-cmd/, env);

  // --file conflicts & empty values
  await expectCoError(["delegate", "dev", "正文", "--file", taskFile], /--file 与位置参数正文不能同时使用/, env);
  await expectCoError(["delegate", "dev", "--file"], /--file 需要指定文件路径/, env);
  await expectCoError(["delegate", "dev", "--file", taskFile, "--", "--literal"], /--file 与位置参数正文不能同时使用/, env);
  await expectCoError(["report", "正文", "--file", taskFile], /--file 与位置参数正文不能同时使用/, env);
  await expectCoError(["report", "--file"], /--file 需要指定文件路径/, env);
  await expectCoError(["schedule", "add", "dev", "任务", "--file", taskFile, "--in", "5m"], /--file 与位置参数正文不能同时使用/, env);
  await expectCoError(["schedule", "add", "dev", "--file", "--in", "5m"], /--file 需要指定文件路径/, env);
  await expectCoError(["batch", "--file", jsonFile, "--json", "[]"], /--file、--json 与位置参数 JSON 不能同时使用/, env);
  await expectCoError(["batch", "--file", jsonFile, "[]"], /--file、--json 与位置参数 JSON 不能同时使用/, env);
  await expectCoError(["batch", "--json", "[]", "[]"], /--file、--json 与位置参数 JSON 不能同时使用/, env);
  await expectCoError(["batch", "--file"], /--file 需要指定文件路径/, env);
  await expectCoError(["batch", "--json"], /--json 需要指定 JSON 内容/, env);
  await expectCoError(["review", "要求", "--file"], /--file 需要指定文件路径/, env);
  await expectCoError(["doc-lint", "--file", taskFile, taskFile], /--text、--file 与位置参数路径不能同时使用/, env);
  await expectCoError(["doc-lint", "--text", "hi", "--file", taskFile], /--text、--file 与位置参数路径不能同时使用/, env);
  await expectCoError(["doc-lint", "--text", "hi", taskFile], /--text、--file 与位置参数路径不能同时使用/, env);
  await expectCoError(["doc-lint", "--text"], /--text 需要指定正文内容/, env);
  await expectCoError(["doc-lint", "--text", "   "], /--text 需要指定正文内容/, env);
  await expectCoError(["doc-lint", "--text", "--bg"], /未知参数: --bg（请改用 --async）/, env);
  await expectCoError(["doc-lint", "--text", "--async=true"], /布尔参数 --async 不接受 "=" 赋值/, env);
  await expectCoError(["doc-lint", "--file", "--", "--literal"], /--file 需要指定文件路径/, env);
  await expectCoError(["doc-lint", "--file", "--file", taskFile], /参数 --file 缺少值/, env);
  await expectCoError(["doc-lint", "--file", "", "--file", taskFile], /参数 --file 缺少值或为空/, env);
  await expectCoError(["doc-lint", "--text", "", "--text", "hi"], /参数 --text 缺少值或为空/, env);
  await expectCoError(["doc-lint", "--text", "   ", "--text", "hi"], /参数 --text 缺少值或为空/, env);
  await expectCoError(["report", "正文", "--title", "--title"], /参数 --title 缺少值或为空/, env);
  await expectCoError(["report", "正文", "--title", "", "--title", ""], /参数 --title 缺少值或为空/, env);
  await expectCoError(["report", "正文", "--title", "", "--title", "   "], /参数 --title 缺少值或为空/, env);
  await expectCoError(["report", "正文", "--title", "--title", ""], /参数 --title 缺少值或为空/, env);
  await expectCoError(["decide", "--json", "list", "keyword"], /用法: co decide list/, env);
  await expectCoError(["decide", "--json", "-x", "list"], /未知参数: -x/, env);
  await expectCoError(["decide", "--json", "-h=true", "list"], /布尔参数 -h 不接受 "=" 赋值/, env);
  await expectCoError(["decide", "--json", "--pending_only", "list"], /未知参数: --pending_only/, env);
  await expectCoError(["self-upgrade", "--dry_run"], /未知参数: --dry_run/, env);
  await expectCoError(["self-upgrade", "--_dry_run"], /未知参数: --_dry_run/, env);
  await expectCoError(["self-upgrade", "---dry-run"], /未知参数: ---dry-run/, env);
  await expectCoError(["self-upgrade", "bogus"], /用法: co self-upgrade/, env);
  await expectCoError(["self-upgrade", "status", "extra"], /用法: co self-upgrade/, env);
  await expectCoError(["self-upgrade", "cancel", "status"], /用法: co self-upgrade/, env);
  await expectCoError(["self-upgrade", "--status", "bogus"], /用法: co self-upgrade/, env);
  await expectCoError(["self-upgrade", "--json", "status"], /self-upgrade 不支持参数 --json/, env);
  await expectCoError(["self-upgrade", "--json", "cancel"], /self-upgrade 不支持参数 --json/, env);
  await expectCoError(["self-upgrade", "--status=true"], /布尔参数 --status 不接受 "=" 赋值/, env);
  await expectCoError(["self-upgrade", "--goal", "status"], /self-upgrade 不支持参数 --goal/, env);
  await expectCoError(["self-upgrade", "--goal", "cancel"], /self-upgrade 不支持参数 --goal/, env);
  await expectCoError(["self-upgrade", "--interrupt"], /self-upgrade 不支持参数 --interrupt/, env);
  await expectCoError(["self-upgrade", "--", "--goal"], /用法: co self-upgrade/, env);
  await expectCoError(["decide", "--json", "--_pending_only", "list"], /未知参数: --_pending_only/, env);
  const frontMatter = await runCo(["doc-lint", "--text", "---\ntitle: 示例\n---\n正文", "--json"], env);
  assert.equal(JSON.parse(frontMatter.stdout).ok, true);
  await expectCoError(["doc-lint", "--json=true", taskFile], /布尔参数 --json 不接受 "=" 赋值/, env);
  await expectCoError(["mem", "--scope", "all", "search", "q", "--json=true"], /布尔参数 --json 不接受 "=" 赋值/, env);
  await expectCoError(["doc-lint", taskFile, jsonFile], /用法: co doc-lint/, env);
  await expectCoError(["doc-lint", "--file"], /--file 需要指定文件路径/, env);
  await expectCoError(["mem"], /用法: co mem/, env);
  await expectCoError(["mem", "typo"], /用法: co mem/, env);

  // Known short option '-h' must never be swallowed by preceding value flags
  for (const helpArgs of [
    ["report", "正文", "--goal", "-h"],
    ["delegate", "dev", "任务", "--title", "-h"],
    ["doc-lint", "--text", "-h"],
  ]) {
    const res = await runCo(helpArgs, env);
    assert.match(res.stdout, /^Usage:/, `expected Usage help for ${helpArgs.join(" ")}`);
  }

  // Extension command still receives arbitrary unknown flags verbatim and preserves exit status
  const toolsDir = path.join(dir, "tools");
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.writeFileSync(
    path.join(toolsDir, "co-custom-ext.mjs"),
    "console.log(JSON.stringify(process.argv.slice(2)));\n",
    "utf8"
  );
  const ext = await runCo(["custom-ext", "--cwd", "/x", "--bg", "--help", "--", "--x=y"], env);
  assert.deepEqual(JSON.parse(ext.stdout), ["--cwd", "/x", "--bg", "--help", "--", "--x=y"]);

  fs.writeFileSync(path.join(toolsDir, "co-custom-fail.mjs"), "process.exit(7);\n", "utf8");
  await assert.rejects(runCo(["custom-fail", "--flag"], env), (err) => {
    assert.equal(err.code, 7);
    return true;
  });
});

test("CLI sends --file content intact for delegate/report/schedule/batch and keeps combining requirement + --file for review", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "co-cli-ok-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const taskFile = path.join(dir, "task.md");
  const jsonFile = path.join(dir, "batch.json");
  fs.writeFileSync(taskFile, "完整文件任务正文\n第二行", "utf8");
  fs.writeFileSync(jsonFile, JSON.stringify([{ toRole: "dev", description: "batch-item" }]), "utf8");

  const requests = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ url: req.url, body: JSON.parse(body || "{}") });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/api/internal/delegate") {
        res.end(JSON.stringify({ async: true, toRole: "dev", taskId: "task-1", status: "queued" }));
      } else if (req.url === "/api/ceo/report") {
        res.end(JSON.stringify({ message: { id: 1 } }));
      } else if (req.url === "/api/schedules") {
        res.end(JSON.stringify({ job: { id: "sched-1", from_role: "platform-lead", to_role: "dev", schedule_type: "once", run_at: "2026-12-25T00:00:00Z" } }));
      } else if (req.url === "/api/internal/delegate-batch") {
        res.end(JSON.stringify({ barrierId: "bar-1", barrier: { trigger_mode: "all_settled" }, tasks: [{ taskId: "t1", toRole: "dev", title: "x" }] }));
      } else if (req.url.startsWith("/api/memory/search")) {
        res.end(JSON.stringify({ results: [] }));
      } else if (req.url.startsWith("/api/tasks/children")) {
        res.end(JSON.stringify({ tasks: [] }));
      } else if (req.url.startsWith("/api/roles/") && req.url.endsWith("/steer")) {
        res.end(JSON.stringify({ ok: true, roleId: "dev", interrupted: true, queued: false, preservedSessionId: "sess-1" }));
      } else {
        res.end(JSON.stringify({ verdict: "PASS", taskId: "rev-1", passed: true, reviews: [] }));
      }
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}`;
  const env = { AGENT_HQ_DIR: dir, AGENT_COMPANY_URL: url, AGENT_COMPANY_CALLER_ROLE: "platform-lead" };

  await runCo(["delegate", "dev", "--file", taskFile, "--dir", dir, "--async"], env);
  assert.equal(requests[0].url, "/api/internal/delegate");
  assert.equal(requests[0].body.description, "完整文件任务正文\n第二行");
  assert.equal(requests[0].body.cwd, path.resolve(dir));
  assert.equal(requests[0].body.async, true);

  await runCo(["report", "--file", taskFile], env);
  assert.equal(requests[1].url, "/api/ceo/report");
  assert.equal(requests[1].body.content, "完整文件任务正文\n第二行");

  await runCo(["schedule", "add", "dev", "--file", taskFile, "--in", "5m"], env);
  assert.equal(requests[2].url, "/api/schedules");
  assert.equal(requests[2].body.description, "完整文件任务正文\n第二行");

  await runCo(["batch", "--file", jsonFile], env);
  assert.equal(requests[3].url, "/api/internal/delegate-batch");
  assert.deepEqual(requests[3].body.tasks, [{ toRole: "dev", description: "batch-item" }]);

  await runCo(["review", "内联要求", "--file", taskFile, "--dir", dir], env);
  assert.equal(requests[4].url, "/api/internal/review");
  assert.equal(requests[4].body.requirement, "内联要求\n\n完整文件任务正文\n第二行");

  await runCo(["mem", "--scope", "all", "search", "--json", "keyword"], env);
  assert.equal(requests[5].url, "/api/memory/search?q=keyword&scope=all");

  await runCo(["mem", "--scope", "all", "--json", "search", "log", "entry"], env);
  assert.equal(requests[6].url, "/api/memory/search?q=log+entry&scope=all");

  await runCo(["task", "--json", "mine"], env);
  assert.match(requests[7].url, /^\/api\/tasks\/children\?/);

  await runCo(["steer", "dev", "停止阻塞拉取", "--task", "task-xyz"], env);
  assert.equal(requests[8].url, "/api/roles/dev/steer");
  assert.equal(requests[8].body.taskId, "task-xyz");
  assert.equal(requests[8].body.message, "停止阻塞拉取");
});
