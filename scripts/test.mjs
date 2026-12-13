import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "company-test-home-"));
try {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:AGENT_COMPANY_|AGENT_HQ_|OPENAI_|ANTHROPIC_|GEMINI_|GOOGLE_)/.test(key)) delete env[key];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, ".codex"),
    PI_CODING_AGENT_DIR: path.join(home, ".pi"),
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_CACHE_HOME: path.join(home, "cache"),
  });
  const result = spawnSync(process.execPath, ["--test", ...process.argv.slice(2), "tests/*.test.mjs"], {
    cwd: root, env, stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
}
