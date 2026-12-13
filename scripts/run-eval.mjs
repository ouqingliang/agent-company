#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const CLEAN_ENV = { ...process.env };
for (const k of [
  "AGENT_COMPANY_DEPTH",
  "AGENT_COMPANY_TASK_ID",
  "AGENT_COMPANY_CALLER_ROLE",
  "AGENT_COMPANY_AUTH_TOKEN",
]) {
  delete CLEAN_ENV[k];
}

const EVAL_SUITES = [
  {
    name: "会话复活竞态防护",
    args: ["--test", "--test-name-pattern", "40\\. P1 session resurrection", "tests/company.test.mjs"],
  },
  {
    name: "预检降噪、冷却持久化与收件箱隔离",
    args: ["--test", "tests/t3-hygiene.test.mjs"],
  },
  {
    name: "原生定时派单、失败告警与防回声",
    args: ["--test", "tests/t5-schedule.test.mjs"],
  },
  {
    name: "Lite API / Gzip / 负载预算",
    args: ["--test", "tests/t4-lite-api.test.mjs"],
  },
  {
    name: "批次屏障模式、中止与 CLI --help 防护",
    args: ["--test", "tests/t6-barrier-control.test.mjs"],
  },
  {
    name: "软提醒、StuckDetector、保会话 Steer 与 --verify 自动打回",
    args: ["--test", "tests/t7-anti-blind-run.test.mjs"],
  },
  {
    name: "三级消息投递、深度兜底与删岗僵尸清理",
    args: ["--test", "tests/t8-delivery-and-hygiene.test.mjs"],
  },
  {
    name: "内置 Markdown 阅读器与受控读取 API",
    args: ["--test", "tests/t9-markdown-reader.test.mjs"],
  },
  {
    name: "参考原件锚定、独立只读审阅与正式汇报门禁",
    args: ["--test", "tests/t10-review-and-gates.test.mjs"],
  },
  {
    name: "分层提示词、按需技能目录与 FTS5 记忆检索",
    args: ["--test", "tests/t12-memory-and-prompt.test.mjs"],
  },
];

let passed = 0;
const tAll = Date.now();

console.log(`[Eval] Running ${EVAL_SUITES.length} regression suites...`);

for (const suite of EVAL_SUITES) {
  const t0 = Date.now();
  const res = spawnSync(process.execPath, suite.args, {
    cwd: ROOT,
    env: CLEAN_ENV,
    encoding: "utf8",
  });
  const ms = Date.now() - t0;
  const zeroTests = /ℹ tests 0\b/.test(res.stdout || "");
  const ok = res.status === 0 && !zeroTests;
  if (ok) {
    passed += 1;
    console.log(`PASS | ${suite.name} (${ms}ms)`);
  } else {
    console.error(`FAIL | ${suite.name} (${ms}ms) exit=${res.status}`);
    if (res.stdout) process.stderr.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  }
}

const totalMs = Date.now() - tAll;
console.log(`EVAL SUMMARY: ${passed}/${EVAL_SUITES.length} PASS | totalMs=${totalMs}`);
process.exit(passed === EVAL_SUITES.length ? 0 : 1);
