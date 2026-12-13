#!/usr/bin/env node
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCompanyEnv, resolveCompanyPaths } from "../src/config/company-config.mjs";

const STRIP_ENV_KEYS = [
  "AGENT_COMPANY_DEPTH",
  "AGENT_COMPANY_TASK_ID",
  "AGENT_COMPANY_OBJECTIVE_ID",
  "AGENT_COMPANY_CALLER_ROLE",
  "AGENT_COMPANY_AUTH_TOKEN",
  "AGENT_COMPANY_WATCHDOG",
];

export function cleanSandboxEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const k of STRIP_ENV_KEYS) delete env[k];
  return env;
}

function mirrorWorkingTreeDelta(codeDir, worktreeDir, skipPaths = new Set()) {
  const raw = execFileSync("git", ["status", "--porcelain", "-z", "-uall"], {
    cwd: codeDir,
    encoding: "buffer",
    windowsHide: true,
  });
  const tokens = raw.toString("utf8").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const relPath = entry.slice(3);
    if (status.includes("R") || status.includes("C")) i += 1;
    if (!relPath || skipPaths.has(relPath) || relPath === "node_modules" || relPath.startsWith("node_modules/") || relPath.startsWith(".git/")) continue;

    const src = path.join(codeDir, relPath);
    const dst = path.join(worktreeDir, relPath);
    if (status.includes("D") || !fs.existsSync(src)) {
      fs.rmSync(dst, { recursive: true, force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (fs.statSync(src).isDirectory()) {
      fs.cpSync(src, dst, { recursive: true });
    } else {
      fs.copyFileSync(src, dst);
    }
  }
}

export function runWorktreeSandboxCheck({
  codeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  companyDir = null,
  ref = "HEAD",
  includeWorkingTree = true,
  skipVerify = false,
  testCmd = "npm test",
  verifyCmd = "npm run verify",
} = {}) {
  const resolvedCode = path.resolve(codeDir);
  const sandboxEnv = buildCompanyEnv(resolveCompanyPaths({ codeDir: resolvedCode, companyDir }), cleanSandboxEnv());
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-company-wt-"));
  const skipPaths = new Set(companyDir ? ["paths.json"] : []);
  let testOutput = "";
  let verifyOutput = "";

  try {
    execFileSync("git", ["worktree", "add", "--detach", worktreeDir, ref], {
      cwd: resolvedCode,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const nodeModulesSrc = path.join(resolvedCode, "node_modules");
    const nodeModulesDst = path.join(worktreeDir, "node_modules");
    if (fs.existsSync(nodeModulesSrc) && !fs.existsSync(nodeModulesDst)) {
      fs.symlinkSync(nodeModulesSrc, nodeModulesDst, process.platform === "win32" ? "junction" : "dir");
    }

    if (companyDir) {
      fs.writeFileSync(path.join(worktreeDir, "paths.json"), JSON.stringify({ companyDir }, null, 2) + "\n", "utf8");
    } else if (fs.existsSync(path.join(resolvedCode, "paths.json"))) {
      fs.copyFileSync(path.join(resolvedCode, "paths.json"), path.join(worktreeDir, "paths.json"));
    }

    if (includeWorkingTree) {
      mirrorWorkingTreeDelta(resolvedCode, worktreeDir, skipPaths);
    }

    testOutput = execSync(testCmd, { cwd: worktreeDir, env: sandboxEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
    if (!skipVerify) {
      verifyOutput = execSync(verifyCmd, { cwd: worktreeDir, env: sandboxEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
    }

    return { ok: true, worktreeDir, ref, includeWorkingTree, testOutput, verifyOutput };
  } finally {
    try {
      execFileSync("git", ["worktree", "remove", "--force", worktreeDir], { cwd: resolvedCode, stdio: "ignore", windowsHide: true });
    } catch {}
    try {
      fs.rmSync(worktreeDir, { recursive: true, force: true });
    } catch {}
    try {
      execFileSync("git", ["worktree", "prune"], { cwd: resolvedCode, stdio: "ignore", windowsHide: true });
    } catch {}
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const args = process.argv.slice(2);
  const val = (flag) => {
    const idx = args.indexOf(flag);
    return idx !== -1 ? args[idx + 1] : null;
  };
  try {
    const res = runWorktreeSandboxCheck({
      codeDir: val("--code-dir") || path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      companyDir: val("--company-dir"),
      ref: val("--ref") || "HEAD",
      includeWorkingTree: !args.includes("--no-working-tree"),
      skipVerify: args.includes("--skip-verify"),
    });
    console.log(JSON.stringify({ ok: res.ok, ref: res.ref, worktreeCleaned: !fs.existsSync(res.worktreeDir) }));
  } catch (err) {
    console.error(`[worktree-sandbox error] ${err.stderr || err.stdout || err.message}`);
    process.exit(1);
  }
}
