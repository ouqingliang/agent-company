import { execSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { cleanSandboxEnv, runWorktreeSandboxCheck } from "../../scripts/worktree-sandbox.mjs";

export const UPGRADE_EXIT_CODE = 42;

function runCmd(cmd, cwd) {
  return execSync(cmd, {
    cwd,
    env: cleanSandboxEnv(process.env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

function tryRunGit(args, cwd) {
  try {
    return runGit(args, cwd);
  } catch {
    return null;
  }
}

export function getHeadCommit(rootDir) {
  if (!rootDir || !fs.existsSync(path.join(rootDir, ".git"))) return null;
  return tryRunGit(["rev-parse", "HEAD"], rootDir);
}

function runCompanyRegressionGate({ rootDir, companyDir }) {
  if (!companyDir) return { ok: true, skipped: true };
  const scriptPath = path.join(path.resolve(companyDir), "evals", "regression", "run-regression.mjs");
  if (!fs.existsSync(scriptPath)) return { ok: true, skipped: true };
  try {
    const resolvedCompany = path.resolve(companyDir);
    execFileSync(process.execPath, [scriptPath], {
      cwd: resolvedCompany,
      env: {
        ...cleanSandboxEnv(process.env),
        AGENT_COMPANY_DIR: resolvedCompany,
        AGENT_HQ_DIR: resolvedCompany,
        AGENT_CODE_DIR: path.resolve(rootDir),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return { ok: true, skipped: false, scriptPath };
  } catch (err) {
    const detail = `${err.stdout || ""}\n${err.stderr || err.message}`.trim();
    return {
      ok: false,
      stage: "company_regression",
      error: `公司级永久回归门禁失败，拒绝重启：\n${detail}`.trim(),
    };
  }
}

export function runQualityGate({
  rootDir,
  companyDir = null,
  worktree = false,
  skipVerify = false,
  includeWorkingTree = true,
} = {}) {
  if (worktree) {
    try {
      const res = runWorktreeSandboxCheck({ codeDir: rootDir, companyDir, includeWorkingTree, skipVerify });
      const regRes = runCompanyRegressionGate({ rootDir, companyDir });
      if (!regRes.ok) return regRes;
      return { ok: true, worktree: true, companyRegression: regRes, ...res };
    } catch (err) {
      const msg = `${err.stdout || ""}\n${err.stderr || err.message}`.trim();
      return { ok: false, stage: "worktree_sandbox", error: `Worktree 沙箱门禁失败，拒绝重启：\n${msg}` };
    }
  }

  try {
    runCmd("npm test", rootDir);
  } catch (err) {
    return {
      ok: false,
      stage: "npm_test",
      error: `自测门禁失败，拒绝重启：\n${(err.stdout || "") + "\n" + (err.stderr || err.message)}`.trim(),
    };
  }

  if (!skipVerify) {
    try {
      runCmd("npm run verify", rootDir);
    } catch (err) {
      return {
        ok: false,
        stage: "npm_verify",
        error: `接口核验失败，拒绝重启：\n${(err.stdout || "") + "\n" + (err.stderr || err.message)}`.trim(),
      };
    }
  }

  const regRes = runCompanyRegressionGate({ rootDir, companyDir });
  if (!regRes.ok) return regRes;
  return { ok: true, worktree: false, companyRegression: regRes };
}

/**
 * RSI Safe Self-Upgrade Gate:
 *  1. Runs `npm test` + `npm run verify` (optionally in detached git worktree sandbox)
 *  2. Preserves a valid `last-good` rollback tag (never mutates git in dryRun; never clobbers
 *     an existing `last-good` tag with unverified pre-committed HEAD commits!)
 *  3. Commits source code changes when working tree is dirty
 *  4. Signals Watchdog (exit code 42) to hot-restart + health-check / auto-rollback
 */
export function runSelfUpgradeGate({
  rootDir,
  requestedBy = "ceo",
  commitMessage = "",
  dryRun = false,
  bootCommit = null,
  worktree = false,
  companyDir = null,
}) {
  const gateRes = runQualityGate({ rootDir, companyDir, worktree });
  if (!gateRes.ok) return gateRes;

  const hasGit = fs.existsSync(path.join(rootDir, ".git"));
  let previousCommit = null;
  let newCommit = null;
  let rollbackCommit = null;
  let hadChanges = false;

  if (hasGit) {
    try {
      previousCommit = runGit(["rev-parse", "HEAD"], rootDir);
      const existingLastGood = tryRunGit(["rev-parse", "--verify", "refs/tags/last-good^{commit}"], rootDir);
      const validBootCommit =
        typeof bootCommit === "string" && /^[0-9a-f]{7,40}$/i.test(bootCommit)
          ? tryRunGit(["rev-parse", "--verify", `${bootCommit}^{commit}`], rootDir)
          : null;
      const status = runGit(["status", "--short"], rootDir);
      hadChanges = Boolean(status);

      if (dryRun) {
        rollbackCommit = existingLastGood || validBootCommit || previousCommit;
        newCommit = hadChanges ? null : previousCommit;
      } else {
        if (validBootCommit) {
          runGit(["tag", "-f", "last-good", validBootCommit], rootDir);
          rollbackCommit = validBootCommit;
        } else if (!existingLastGood) {
          runGit(["tag", "-f", "last-good", "HEAD"], rootDir);
          rollbackCommit = previousCommit;
        } else {
          rollbackCommit = existingLastGood;
        }

        if (hadChanges) {
          runGit(["add", "-A"], rootDir);
          const safeMsg = commitMessage || `RSI self-upgrade by ${requestedBy}`;
          runGit(["commit", "-m", safeMsg], rootDir);
          newCommit = runGit(["rev-parse", "HEAD"], rootDir);
        } else {
          newCommit = previousCommit;
        }
      }
    } catch (err) {
      return {
        ok: false,
        stage: "git_commit",
        error: `Git 提交/标记失败：${err.stderr || err.message}`,
      };
    }
  }

  return {
    ok: true,
    stage: "ready_to_reload",
    requestedBy,
    previousCommit,
    newCommit,
    rollbackCommit,
    hadChanges,
    underWatchdog: process.env.AGENT_COMPANY_WATCHDOG === "1",
    dryRun,
  };
}
