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
  assert.throws(() => parseFlags(["dev", "--dir=/tmp"]), /参数 --dir 不支持 "=" 写法，请改用 --dir <值>/);
  assert.throws(() => parseFlags(["dev", "--async=true"]), /布尔参数 --async 不接受 "=" 赋值/);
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
  await expectCoError(["doc-lint", "--file"], /--file 需要指定文件路径/, env);

  // Extension command still receives arbitrary unknown flags verbatim
  const toolsDir = path.join(dir, "tools");
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.writeFileSync(
    path.join(toolsDir, "co-custom-ext.mjs"),
    "console.log(JSON.stringify(process.argv.slice(2)));\n",
    "utf8"
  );
  const ext = await runCo(["custom-ext", "--cwd", "/x", "--bg"], env);
  assert.deepEqual(JSON.parse(ext.stdout), ["--cwd", "/x", "--bg"]);
});

test("CLI sends --file content intact for delegate and keeps combining requirement + --file for review", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "co-cli-ok-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const taskFile = path.join(dir, "task.md");
  fs.writeFileSync(taskFile, "完整文件任务正文\n第二行", "utf8");

  const requests = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ url: req.url, body: JSON.parse(body || "{}") });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/api/internal/delegate") {
        res.end(JSON.stringify({ async: true, toRole: "dev", taskId: "task-1", status: "queued" }));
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

  await runCo(["review", "内联要求", "--file", taskFile, "--dir", dir], env);
  assert.equal(requests[1].url, "/api/internal/review");
  assert.equal(requests[1].body.requirement, "内联要求\n\n完整文件任务正文\n第二行");
});
