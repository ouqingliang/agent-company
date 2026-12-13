#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import assert from "node:assert/strict";

const [auth, command, provider] = process.argv.slice(2);
assert.equal(auth, "auth");
const root = process.env.PI_CODING_AGENT_DIR;
assert.ok(root);
const record = path.join(root, provider + ".pid");
const authFile = path.join(root, "auth.json");
if (command === "check") {
  assert.deepEqual(process.argv.slice(4), ["--provider", process.argv[5], "--json", "--no-refresh"]);
  const ready = process.argv[5] === "google-ai-ultra" && fs.existsSync(authFile);
  console.log(JSON.stringify({ status: ready ? "ready" : "not_ready", detail: "never-export-this" }));
  process.exit(ready ? 0 : 1);
}
assert.equal(command, "login");
assert.equal(process.argv[5], "--no-browser");
assert.ok(process.stdin.isTTY);
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
fs.writeFileSync(record, String(process.pid), { mode: 0o600 });
if (provider === "openai-codex") {
  console.log("Open https://auth.openai.com/codex/device and enter code: TEST-CODE");
  setInterval(() => {}, 1_000);
} else {
  console.log("https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A3219%2Fcallback&state=state-fixture&response_type=code&code_challenge_method=S256");
  const input = readline.createInterface({ input: process.stdin });
  input.once("line", line => {
    assert.equal(new URL(line).searchParams.get("code"), "fixture-code");
    fs.writeFileSync(authFile, "{}", { mode: 0o600 });
    input.close();
    process.exit(0);
  });
}
