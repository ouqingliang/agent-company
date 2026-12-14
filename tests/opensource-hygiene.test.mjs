import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { isIP } from "node:net";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

const PRIVATE_PATTERNS = [
  /\bARCH-\d{3,}\b/g,
  /(?:^|\s)[A-Za-z]:[\\/](?:Users|Work)[\\/]/gm,
  /\b(?:oc|om|ou)_[a-z0-9]{3,}\b/gi,
  /(?:[s]k-[A-Za-z0-9]{20,}|[g]hp_[A-Za-z0-9]{20,}|[A]Iza[0-9A-Za-z_-]{35}|[B]EGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY)/g,
];
const IPV4 = /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g;
const IPV6 = /(?<![\w:])(?:[a-f0-9]{0,4}:){2,7}[a-f0-9]{0,4}(?![\w:])/gi;
const EMULATOR_CONFIG = "mobile/app/src/main/res/xml/network_security_config.xml";

function isFixtureAddress(address, file) {
  return /^(?:127\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/.test(address) ||
    address === "0.0.0.0" || address === "::" || address === "::1" || /^2001:db8:/i.test(address) ||
    (file === EMULATOR_CONFIG && address === [10, 0, 2, 2].join("."));
}

function walkRepoFiles(dir, prefix = "", out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if ([".git", "node_modules", ".pi", ".gradle", ".kotlin", "build", "dist", "dist-android"].includes(ent.name)) continue;
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) walkRepoFiles(path.join(dir, ent.name), rel, out);
    else if (ent.isFile()) out.push(rel);
  }
  return out;
}

function listTrackedFiles() {
  if (fs.existsSync(path.join(ROOT, ".git"))) {
    return execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
  }
  return walkRepoFiles(ROOT);
}

test("OSS-1. Zero private hosts, IPs, personal paths, internal codenames, or secrets across all tracked files", () => {
  const hits = [];
  for (const rel of listTrackedFiles()) {
    const file = path.join(ROOT, rel);
    assert.ok(fs.lstatSync(file).isFile(), `Tracked entry must be a regular file: ${rel}`);
    const bytes = fs.readFileSync(file);
    const text = bytes.toString("utf8");
    // Match long identifiers and addresses in binary metadata as well as text.
    for (const pattern of PRIVATE_PATTERNS) {
      if ([...rel.matchAll(pattern), ...text.matchAll(pattern)].length) hits.push(`${rel}: identifier`);
    }
    for (const pattern of [IPV4, IPV6]) {
      if ([...rel.matchAll(pattern), ...text.matchAll(pattern)].some(([address]) =>
        isIP(address) && (address.includes(".") || /[0-9]/.test(address)) && !isFixtureAddress(address, rel))) hits.push(`${rel}: network address`);
    }
  }
  assert.deepEqual(hits, [], `Privacy redlines violated:\n${hits.join("\n")}`);
});

test("OSS-2. Repository hygiene: no tracked paths.json, no duplicate UI shared modules, no private docs", () => {
  const tracked = new Set(listTrackedFiles());
  for (const forbidden of [
    "paths.json",
    "ui/js/markdown-links.js",
    "ui/js/task-reviews.js",
    "src/shared/feishu-doc-lint.mjs",
    "src/execution/baseline-guard.mjs",
    "scripts/archive-retired-goals.mjs",
  ]) {
    assert.equal(tracked.has(forbidden), false, `Forbidden file is still tracked: ${forbidden}`);
  }
  assert.equal(tracked.has("paths.example.json"), true, "paths.example.json must be tracked");
  assert.equal(tracked.has("src/shared/doc-lint.mjs"), true, "src/shared/doc-lint.mjs must be tracked");
  assert.equal(tracked.has("src/core/report-gate.mjs"), true, "src/core/report-gate.mjs must be tracked");
});

test("Astra is the default for both lead and fast roles at non-mock initialization", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-seed-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  execFileSync(process.execPath, ["scripts/seed-roles.mjs", "--company-dir", tmp], { cwd: ROOT });
  for (const id of ["ceo", "sample-engineer", "knowledge-steward"]) {
    const role = JSON.parse(fs.readFileSync(path.join(tmp, "roles", id, "role.json")));
    assert.deepEqual([role.runtime, role.model, role.thinking], ["codex", "gpt-6.3-astra", id === "knowledge-steward" ? "low" : "medium"]);
  }
});

test("OSS-3. Cold-start `npm run init -- --mock` bootstraps modern AGENTS.md company cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-oss-init-"));
  try {
    const initScript = path.join(ROOT, "scripts", "seed-roles.mjs");
    execFileSync(process.execPath, [initScript, "--company-dir", tmp, "--mock"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(fs.existsSync(path.join(tmp, "company.json")), true);
    assert.equal(fs.existsSync(path.join(tmp, "memory", "INDEX.md")), true);
    assert.equal(fs.existsSync(path.join(tmp, "workspaces", "ceo", "AGENTS.md")), true);
    assert.equal(fs.existsSync(path.join(tmp, "workspaces", "sample-engineer", "AGENTS.md")), true);
    assert.equal(fs.existsSync(path.join(tmp, "roles", "ceo", "charter.md")), false);
    const ceoRole = JSON.parse(fs.readFileSync(path.join(tmp, "roles", "ceo", "role.json"), "utf8"));
    assert.equal(ceoRole.runtime, "mock");
    assert.equal(ceoRole.authority.canManagePlatform, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
