import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCompanyApp } from "../src/server.mjs";

function makeFakeAgy(t, scriptBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-agy-order-"));
  const bin = path.join(dir, "agy");
  fs.writeFileSync(bin, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, bin };
}

function makeTempCompany(t, agyBin) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "co-order-"));
  const companyDir = path.join(base, "hq");
  const codeDir = path.join(base, "code");
  fs.mkdirSync(path.join(companyDir, "roles", "ceo"), { recursive: true });
  fs.mkdirSync(path.join(companyDir, "workspaces", "ceo"), { recursive: true });
  fs.mkdirSync(codeDir, { recursive: true });
  fs.writeFileSync(
    path.join(companyDir, "roles", "ceo", "role.json"),
    JSON.stringify(
      {
        id: "ceo",
        name: "CEO",
        tier: 1,
        reportsTo: "owner",
        enabled: true,
        maxConcurrency: 3,
        defaultDir: "workspaces/ceo",
        runtime: "antigravity-cli",
        provider: "google",
        model: "gemini-4-neon-high",
        thinking: "high",
        guardrails: { permissionMode: "full" },
      },
      null,
      2
    )
  );
  const app = createCompanyApp({
    companyDir,
    codeDir,
    dbPath: path.join(base, "company.db"),
    startBackground: false,
  });
  app.configStore.saveConfig({
    defaultCwd: codeDir,
    runtimeDefaults: { antigravityBin: agyBin },
  });
  t.after(() => {
    app.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  });
  return { base, companyDir, codeDir, app };
}

async function waitUntil(pred, label, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

test("1. primary owner reply publishes immediately in FIFO order instead of waiting behind soft-injected follow-ups", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-state-1-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const spawnLog = path.join(stateDir, "spawns");
  const releaseA = path.join(stateDir, "release-a");
  const releaseB = path.join(stateDir, "release-b");
  const releaseC = path.join(stateDir, "release-c");
  const fake = makeFakeAgy(
    t,
    `
echo "$$" >> "${spawnLog}"
turn=0
while IFS= read -r line; do
  turn=$((turn + 1))
  touch "${stateDir}/saw-$turn"
  if [ "$turn" = "1" ]; then
    while [ ! -f "${releaseA}" ]; do sleep 0.02; done
    printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","conversation_id":"conv-order-1","response":"REPLY_A"}}'
  elif [ "$turn" = "2" ]; then
    while [ ! -f "${releaseB}" ]; do sleep 0.02; done
    printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","conversation_id":"conv-order-1","response":"REPLY_B"}}'
  elif [ "$turn" = "3" ]; then
    while [ ! -f "${releaseC}" ]; do sleep 0.02; done
    printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","conversation_id":"conv-order-1","response":"REPLY_C"}}'
  fi
done
`
  );
  const { app } = makeTempCompany(t, fake.bin);
  const orch = app.orchestrator;
  const session = orch.createRoleTopicSession("ceo", { title: "order-test" });

  const pA = orch.sendOwnerMessageToCeo("MSG_A", { sessionId: session.id });
  await waitUntil(() => fs.existsSync(path.join(stateDir, "saw-1")), "turn 1 started");
  await waitUntil(() => orch.activeSessionChannels.has(session.id), "live channel registered");

  const pB = orch.sendOwnerMessageToCeo("MSG_B", { sessionId: session.id });
  const pC = orch.sendOwnerMessageToCeo("MSG_C", { sessionId: session.id });
  await waitUntil(() => app.db.listRoleEvents("ceo").filter((e) => e.event_type === "soft_inject").length === 2, "B and C soft-injected");

  // Release only A; B and C remain blocked.
  fs.writeFileSync(releaseA, "1");
  await waitUntil(
    () => app.db.listMessages("ceo", { sessionId: session.id }).some((m) => m.sender === "ceo" && m.content === "REPLY_A"),
    "REPLY_A persisted while B and C are still running"
  );

  // Release B, confirm REPLY_B arrives while C is still running.
  fs.writeFileSync(releaseB, "1");
  await waitUntil(
    () => app.db.listMessages("ceo", { sessionId: session.id }).some((m) => m.sender === "ceo" && m.content === "REPLY_B"),
    "REPLY_B persisted while C is still running"
  );

  fs.writeFileSync(releaseC, "1");
  const [rA, rB, rC] = await Promise.all([pA, pB, pC]);
  await orch.waitForDrain();

  const ceoReplies = app.db.listMessages("ceo", { sessionId: session.id }).filter((m) => m.sender === "ceo");
  assert.deepEqual(
    ceoReplies.map((m) => m.content),
    ["REPLY_A", "REPLY_B", "REPLY_C"]
  );
  assert.ok(rA.reply.id < rB.reply.id && rB.reply.id < rC.reply.id);
  const spawns = fs.readFileSync(spawnLog, "utf8").trim().split(/\r?\n/).filter(Boolean);
  assert.equal(spawns.length, 1, "all 3 turns must share one warm CLI process");
  assert.equal(orch.activeSessionChannels.has(session.id), false);
});

test("2. follow-up sent after primary finishes but during pendingInjects drain still soft-injects into warm pipe", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-state-2-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const spawnLog = path.join(stateDir, "spawns");
  const releaseA = path.join(stateDir, "release-a");
  const releaseB = path.join(stateDir, "release-b");
  const releaseC = path.join(stateDir, "release-c");
  const fake = makeFakeAgy(
    t,
    `
echo "$$" >> "${spawnLog}"
turn=0
while IFS= read -r line; do
  turn=$((turn + 1))
  touch "${stateDir}/saw-$turn"
  if [ "$turn" = "1" ]; then
    while [ ! -f "${releaseA}" ]; do sleep 0.02; done
    printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","conversation_id":"conv-order-2","response":"REPLY_A"}}'
  elif [ "$turn" = "2" ]; then
    while [ ! -f "${releaseB}" ]; do sleep 0.02; done
    printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","conversation_id":"conv-order-2","response":"REPLY_B"}}'
  elif [ "$turn" = "3" ]; then
    while [ ! -f "${releaseC}" ]; do sleep 0.02; done
    printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","conversation_id":"conv-order-2","response":"REPLY_C"}}'
  fi
done
`
  );
  const { app } = makeTempCompany(t, fake.bin);
  const orch = app.orchestrator;
  const session = orch.createRoleTopicSession("ceo", { title: "drain-warm-pipe" });

  const pA = orch.sendOwnerMessageToCeo("MSG_A", { sessionId: session.id });
  await waitUntil(() => fs.existsSync(path.join(stateDir, "saw-1")), "turn 1 started");
  await waitUntil(() => orch.activeSessionChannels.has(session.id), "live channel registered");

  const pB = orch.sendOwnerMessageToCeo("MSG_B", { sessionId: session.id });
  await waitUntil(() => app.db.listRoleEvents("ceo").filter((e) => e.event_type === "soft_inject").length === 1, "B soft-injected");

  // Finish A so primary enters finally drain loop waiting on B.
  fs.writeFileSync(releaseA, "1");
  await waitUntil(
    () => app.db.listMessages("ceo", { sessionId: session.id }).some((m) => m.sender === "ceo" && m.content === "REPLY_A"),
    "REPLY_A persisted before B ends"
  );
  await waitUntil(() => fs.existsSync(path.join(stateDir, "saw-2")), "turn 2 active");

  // Send C during the drain window (exact #26394 scenario).
  assert.equal(orch.activeSessionChannels.has(session.id), true, "live channel must stay registered during pendingInjects drain");
  const pC = orch.sendOwnerMessageToCeo("MSG_C", { sessionId: session.id });
  await waitUntil(() => app.db.listRoleEvents("ceo").filter((e) => e.event_type === "soft_inject").length === 2, "C soft-injected during drain");

  fs.writeFileSync(releaseB, "1");
  await waitUntil(() => fs.existsSync(path.join(stateDir, "saw-3")), "turn 3 started on same warm pipe");
  // Drain must NOT release session channel until C completes.
  assert.equal(orch.activeSessionChannels.has(session.id), true, "channel must remain active until C completes");

  fs.writeFileSync(releaseC, "1");
  const [rA, rB, rC] = await Promise.all([pA, pB, pC]);
  await orch.waitForDrain();

  const ceoReplies = app.db.listMessages("ceo", { sessionId: session.id }).filter((m) => m.sender === "ceo");
  assert.deepEqual(
    ceoReplies.map((m) => m.content),
    ["REPLY_A", "REPLY_B", "REPLY_C"]
  );
  assert.ok(rA.reply.id < rB.reply.id && rB.reply.id < rC.reply.id);
  const spawns = fs.readFileSync(spawnLog, "utf8").trim().split(/\r?\n/).filter(Boolean);
  assert.equal(spawns.length, 1, "C must reuse the warm pipe instead of spawning a second CLI");
  assert.equal(orch.activeSessionChannels.has(session.id), false);
});

test("3. trailing-ask primary reply with pending soft-inject skips inline retry to avoid deadlock and preserves FIFO order", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-state-3-"));
  const releaseA = path.join(stateDir, "release-a");
  const releaseB = path.join(stateDir, "release-b");
  t.after(() => {
    try { fs.writeFileSync(releaseA, "1"); } catch {}
    try { fs.writeFileSync(releaseB, "1"); } catch {}
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const fake = makeFakeAgy(
    t,
    `
turn=0
while IFS= read -r line; do
  turn=$((turn + 1))
  touch "${stateDir}/saw-$turn"
  if [ "$turn" = "1" ]; then
    while [ ! -f "${releaseA}" ]; do sleep 0.02; done
    printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","conversation_id":"conv-order-3","response":"已处理完，您看要不要我直接继续？"}}'
  elif [ "$turn" = "2" ]; then
    while [ ! -f "${releaseB}" ]; do sleep 0.02; done
    printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","conversation_id":"conv-order-3","response":"REPLY_B"}}'
  fi
done
`
  );
  const { app } = makeTempCompany(t, fake.bin);
  const orch = app.orchestrator;
  const session = orch.createRoleTopicSession("ceo", { title: "no-ask-passthrough" });

  const pA = orch.sendOwnerMessageToCeo("MSG_A", { sessionId: session.id });
  await waitUntil(() => fs.existsSync(path.join(stateDir, "saw-1")), "turn 1 started");
  await waitUntil(() => orch.activeSessionChannels.has(session.id), "live channel registered");

  const pB = orch.sendOwnerMessageToCeo("MSG_B", { sessionId: session.id });
  await waitUntil(() => app.db.listRoleEvents("ceo").filter((e) => e.event_type === "soft_inject").length === 1, "B soft-injected");

  fs.writeFileSync(releaseA, "1");
  await waitUntil(
    () => app.db.listMessages("ceo", { sessionId: session.id }).some((m) => m.sender === "ceo" && m.content.includes("已处理完")),
    "REPLY_A published immediately without deadlocking on no_ask_retry"
  );
  assert.ok(
    app.db.listRoleEvents("ceo").some((e) => e.event_type === "auto_chat_no_ask_passthrough" && e.summary.includes("在途追问")),
    "expected auto_chat_no_ask_passthrough event"
  );

  fs.writeFileSync(releaseB, "1");
  const [rA, rB] = await Promise.all([pA, pB]);
  await orch.waitForDrain();
  assert.ok(rA.reply.id < rB.reply.id);
});

test("4. primary failure with pending soft-inject drops live channels immediately", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-state-4-"));
  const releaseA = path.join(stateDir, "release-a");
  t.after(() => {
    try { fs.writeFileSync(releaseA, "1"); } catch {}
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const fake = makeFakeAgy(
    t,
    `
IFS= read -r line
touch "${stateDir}/saw-1"
while [ ! -f "${releaseA}" ]; do sleep 0.02; done
echo "boom" >&2
exit 1
`
  );
  const { app } = makeTempCompany(t, fake.bin);
  const orch = app.orchestrator;
  const session = orch.createRoleTopicSession("ceo", { title: "primary-fail" });

  const pA = orch.sendOwnerMessageToCeo("MSG_A", { sessionId: session.id }).catch((e) => e);
  await waitUntil(() => fs.existsSync(path.join(stateDir, "saw-1")), "turn 1 started");
  await waitUntil(() => orch.activeSessionChannels.has(session.id), "live channel registered");

  const pB = orch.sendOwnerMessageToCeo("MSG_B", { sessionId: session.id }).catch((e) => e);
  await waitUntil(() => app.db.listRoleEvents("ceo").filter((e) => e.event_type === "soft_inject").length === 1, "B soft-injected");

  fs.writeFileSync(releaseA, "1");
  const [rA, rB] = await Promise.all([pA, pB]);
  await orch.waitForDrain();
  assert.ok(rA instanceof Error);
  assert.ok(rB instanceof Error);
  assert.equal(orch.activeSessionChannels.has(session.id), false);
  assert.equal(orch.activeLiveChannels.has("ceo"), false);
});
