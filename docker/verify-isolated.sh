#!/usr/bin/env bash
set -euo pipefail

IMAGE="${1:-${IMAGE:-agent-company:dev}}"
HOST_PORT="${HOST_PORT:-14310}"
CONTAINER_PORT="${CONTAINER_PORT:-4310}"

case "$HOST_PORT" in
  4310|17890|11055|11056|4319)
    echo "FAIL: refusing to use live host port $HOST_PORT"
    exit 1
    ;;
esac

NAME="agent-company-iso-$$"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/agent-company-iso.XXXXXX")"
TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')"
MARKER="container-persist-$(date +%s)-$$"

cleanup() {
  local rc=$?
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf "$TMP_ROOT"
  exit "$rc"
}
trap cleanup EXIT

HQ="$TMP_ROOT/agent-hq"
mkdir -p "$HQ/roles/ceo" "$HQ/memory/journal" "$HQ/tools" "$HQ/workspaces/ceo" "$HQ/runtime/services/console-feishu-sso"
chmod 0700 "$HQ/runtime" "$HQ/runtime/services"

cat >"$HQ/company.json" <<'EOF'
{
  "name": "Isolated Smoke HQ",
  "owner": "smoke-test",
  "defaultCwd": "/workspace/agent-hq",
  "knownDirs": [],
  "port": 4310,
  "autonomyEnabled": false,
  "dailyBriefingTime": "off",
  "defaultPermissionMode": "full",
  "runtimeDefaults": {}
}
EOF

cat >"$HQ/company.local.json" <<'EOF'
{
  "defaultCwd": "/workspace/agent-hq",
  "port": 4310,
  "knownDirs": [],
  "runtimeDefaults": {
    "codexBin": "codex",
    "antigravityBin": "agy",
    "piBin": "/app/node_modules/.bin/pi"
  }
}
EOF

cat >"$HQ/.env.local" <<EOF
AGENT_COMPANY_AUTH_TOKEN=$TOKEN
EOF
chmod 0600 "$HQ/.env.local"

cat >"$HQ/roles/ceo/role.json" <<'EOF'
{
  "id": "ceo",
  "name": "CEO",
  "title": "Chief Executive Officer",
  "tier": 1,
  "reportsTo": "owner",
  "runtime": "mock",
  "model": "mock",
  "status": "idle"
}
EOF
echo "# CEO Smoke Instructions" >"$HQ/roles/ceo/AGENTS.md"
echo "# Memory Index" >"$HQ/memory/INDEX.md"

cat >"$HQ/services.json" <<'EOF'
{
  "schemaVersion": 1,
  "services": [
    {
      "id": "agent-company",
      "name": "Agent Company 主控制台",
      "ownerRole": "platform-lead",
      "category": "platform",
      "controlLevel": "red_readonly",
      "selfProtected": true,
      "probe": { "type": "systemd_user", "unit": "agent-company.service" }
    },
    {
      "id": "apk-download-ra1",
      "name": "Mock APK Service",
      "ownerRole": "game-lead",
      "category": "local_tool",
      "controlLevel": "green_controllable",
      "systemdUnit": "apk-download-ra1.service",
      "optional": true,
      "probe": { "type": "systemd_user", "unit": "apk-download-ra1.service" }
    },
    {
      "id": "mihomo-oql",
      "name": "Mihomo Proxy",
      "ownerRole": "ops-lead",
      "category": "local_tool",
      "controlLevel": "green_controllable",
      "systemdUnit": "mihomo-oql.service",
      "optional": true,
      "probe": { "type": "systemd_user", "unit": "mihomo-oql.service" }
    },
    {
      "id": "tailscaled-oql",
      "name": "Tailscale",
      "ownerRole": "ops-lead",
      "category": "network",
      "controlLevel": "red_readonly",
      "selfProtected": true,
      "optional": true,
      "probe": { "type": "systemd_user", "unit": "tailscaled-oql.service" }
    },
    {
      "id": "console-feishu-sso",
      "name": "Unified Portal SSO (Mock)",
      "ownerRole": "ops-lead",
      "category": "shared_auth",
      "controlLevel": "green_qr_login",
      "probe": {
        "type": "json_status_file",
        "path": "runtime/services/console-feishu-sso/health-status.json",
        "statusField": "status",
        "okValues": ["ok", "logged_in"],
        "pendingValues": ["starting", "waiting_for_scan"],
        "expiresField": "session_expires_at",
        "qrExpiresField": "expires_at",
        "warnHours": 4
      },
      "qrLogin": {
        "title": "Mock QR Login",
        "buttonLabel": "Mock QR Login",
        "script": "tools/console-qr-login.mjs",
        "args": ["--login", "--mock"],
        "statusPath": "runtime/services/console-feishu-sso/login-status.json",
        "qrImage": "runtime/services/console-feishu-sso/feishu-qr.png",
        "systemdUnit": "console-qr-login-once"
      }
    }
  ]
}
EOF

cat >"$HQ/tools/console-qr-login.mjs" <<'EOF'
import fs from "node:fs";
import path from "node:path";
const dir = process.env.AGENT_HQ_DIR || process.env.AGENT_COMPANY_DIR;
const stateDir = path.join(dir, "runtime", "services", "console-feishu-sso");
fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const statusPath = path.join(stateDir, "login-status.json");
const write = obj => fs.writeFileSync(statusPath, JSON.stringify({ ...obj, pid: process.pid, updated_at: new Date().toISOString() }), { mode: 0o600 });
write({ status: "waiting_for_scan", stage: "waiting_for_scan", expires_at: "2099-01-01T00:00:00Z", token_leaked: Boolean(process.env.AGENT_COMPANY_AUTH_TOKEN) });
process.on("SIGTERM", () => {
  write({ status: "browser_closed", stage: "stopped", expires_at: "2099-01-01T00:00:00Z" });
  process.exit(0);
});
setInterval(() => {}, 10000);
EOF

cat >"$HQ/tools/serve-single-apk.mjs" <<'EOF'
import http from "node:http";
const server = http.createServer((req, res) => { res.writeHead(200); res.end("mock-apk-ok"); });
server.listen(14319, "127.0.0.1", () => console.log("mock apk listening on 14319"));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
EOF

cat >"$HQ/workspaces/ceo/lint-smoke.md" <<'EOF'
# 隔离容器文档检查

本文用于确认容器内的文档检查工具可以正常读取挂载目录并返回通过结果。
EOF

echo "=== 1. Start isolated container (port 127.0.0.1:${HOST_PORT}) ==="
docker run -d \
  --name "$NAME" \
  -p "127.0.0.1:${HOST_PORT}:${CONTAINER_PORT}" \
  -v "$HQ:/workspace/agent-hq" \
  -e "PORT=${CONTAINER_PORT}" \
  -e "AGENT_COMPANY_AUTH_TOKEN=$TOKEN" \
  -e "AGENT_COMPANY_WORKER_TOKEN=smoke-worker-token-must-strip" \
  -e "ENABLE_MIHOMO=0" \
  -e "ENABLE_TAILSCALED=0" \
  -e "ENABLE_APK_SERVICE=1" \
  --stop-timeout 15 \
  "$IMAGE" >/dev/null

BASE="http://127.0.0.1:${HOST_PORT}"
AUTH="Authorization: Bearer ${TOKEN}"

echo "=== 2. Wait for /api/health ==="
HEALTH=""
for _ in $(seq 1 40); do
  if HEALTH="$(curl -fsS -H "$AUTH" "$BASE/api/health" 2>/dev/null)"; then
    break
  fi
  sleep 0.5
done
echo "health=$HEALTH"
echo "$HEALTH" | jq -e '.ok == true and .underWatchdog == true' >/dev/null

echo "=== 3. Verify no systemd & Web UI opens ==="
docker exec "$NAME" sh -c 'test ! -d /run/systemd/system && ! command -v systemctl >/dev/null 2>&1 && echo "PASS: no systemd in container"'
WEB_CODE="$(curl -sS -o "$TMP_ROOT/index.html" -w '%{http_code}' "$BASE/")"
echo "web_http_code=$WEB_CODE"
test "$WEB_CODE" -eq 200
grep -qi "<!doctype html\|<html" "$TMP_ROOT/index.html"
echo "PASS: Web UI served HTML 200"

echo "=== 4. Verify /api/services (non-systemd probes) ==="
SVCS="$(curl -fsS -H "$AUTH" "$BASE/api/services?refresh=1")"
echo "$SVCS" | jq -c '.services[] | {id, status, ttlText, controlLevel}'
echo "$SVCS" | jq -e '.services[] | select(.id == "agent-company") | .status == "green"' >/dev/null
echo "$SVCS" | jq -e '.services[] | select(.id == "apk-download-ra1") | .status == "green"' >/dev/null
echo "$SVCS" | jq -e '.services[] | select(.id == "mihomo-oql") | .status == "yellow"' >/dev/null
echo "$SVCS" | jq -e '.services[] | select(.id == "tailscaled-oql") | .status == "yellow"' >/dev/null
echo "PASS: service probes healthy without systemctl"

echo "=== 5. Verify supervisor Unix socket control, sidecar env isolation & protected unit block ==="
APK_PID="$(jq -r '.pid' "$HQ/runtime/services/.supervisor/apk-download-ra1.service.json")"
test "$APK_PID" -gt 1
docker exec "$NAME" sh -c "tr '\0' '\n' < /proc/${APK_PID}/environ | grep -qE '^(AGENT_COMPANY_AUTH_TOKEN|AGENT_COMPANY_WORKER_TOKEN|AGENT_SUPERVISOR_SOCK|AGENT_SUPERVISOR_DIR)=' && exit 1 || echo 'PASS: sidecar env stripped (no tokens/supervisor vars)'"
PROT_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "$AUTH" -H 'Content-Type: application/json' -d '{"action":"stop"}' "$BASE/api/services/agent-company/action")"
echo "protected_stop_http=$PROT_CODE"
test "$PROT_CODE" -eq 403
curl -fsS -X POST -H "$AUTH" -H 'Content-Type: application/json' -d '{"action":"stop"}' "$BASE/api/services/apk-download-ra1/action" | jq -e '.ok == true' >/dev/null
sleep 0.5
curl -fsS -H "$AUTH" "$BASE/api/services?refresh=1" | jq -e '.services[] | select(.id == "apk-download-ra1") | .status == "yellow"' >/dev/null
curl -fsS -X POST -H "$AUTH" -H 'Content-Type: application/json' -d '{"action":"start"}' "$BASE/api/services/apk-download-ra1/action" | jq -e '.ok == true' >/dev/null
sleep 0.5
curl -fsS -H "$AUTH" "$BASE/api/services?refresh=1" | jq -e '.services[] | select(.id == "apk-download-ra1") | .status == "green"' >/dev/null
echo "PASS: supervisor socket stop/start & 403 guard verified"

echo "=== 6. Verify non-systemd console-qr-login start / replace / exit ==="
curl -fsS -X POST -H "$AUTH" -H 'Content-Type: application/json' -d '{"action":"start_qr_login"}' "$BASE/api/services/console-feishu-sso/action" | jq -e '.ok == true' >/dev/null
for _ in $(seq 1 20); do
  if test -f "$HQ/runtime/services/console-feishu-sso/login-status.json"; then break; fi
  sleep 0.25
done
PID1="$(jq -r '.pid' "$HQ/runtime/services/console-feishu-sso/login-status.json")"
LEAKED="$(jq -r '.token_leaked' "$HQ/runtime/services/console-feishu-sso/login-status.json")"
echo "qr_pid1=$PID1 token_leaked=$LEAKED"
test "$LEAKED" == "false"
test "$PID1" -gt 0
QR_STATE="$(curl -fsS -H "$AUTH" "$BASE/api/services/console-feishu-sso/qr")"
echo "qr_state=$(echo "$QR_STATE" | jq -c '{status, pending}')"
echo "$QR_STATE" | jq -e '.status == "waiting_for_scan" and .pending == true' >/dev/null

# Re-trigger QR login and verify old process exits cleanly (no duplicate)
curl -fsS -X POST -H "$AUTH" -H 'Content-Type: application/json' -d '{"action":"start_qr_login"}' "$BASE/api/services/console-feishu-sso/action" | jq -e '.ok == true' >/dev/null
for _ in $(seq 1 20); do
  PID2="$(jq -r '.pid' "$HQ/runtime/services/console-feishu-sso/login-status.json")"
  if [[ "$PID2" != "$PID1" && "$PID2" != "null" ]]; then break; fi
  sleep 0.25
done
echo "qr_pid2=$PID2"
test "$PID2" != "$PID1"
docker exec "$NAME" sh -c "! kill -0 $PID1 2>/dev/null || grep -q ' Z ' /proc/$PID1/stat"
echo "PASS: QR login spawn & clean replacement verified"

echo "=== 7. Verify co, claude, lark-cli & .claude dir inside container ==="
docker exec -e "AGENT_COMPANY_URL=http://127.0.0.1:${CONTAINER_PORT}" -e "AGENT_COMPANY_AUTH_TOKEN=$TOKEN" -e "AGENT_COMPANY_WORKER_TOKEN=" "$NAME" co org
docker exec -e "AGENT_COMPANY_URL=http://127.0.0.1:${CONTAINER_PORT}" -e "AGENT_COMPANY_AUTH_TOKEN=$TOKEN" -e "AGENT_COMPANY_WORKER_TOKEN=" "$NAME" co mem log "$MARKER"
docker exec -e "AGENT_COMPANY_URL=http://127.0.0.1:${CONTAINER_PORT}" -e "AGENT_COMPANY_AUTH_TOKEN=$TOKEN" -e "AGENT_COMPANY_WORKER_TOKEN=" "$NAME" co mem search "$MARKER" | grep -q "$MARKER"
docker exec -e "AGENT_COMPANY_URL=http://127.0.0.1:${CONTAINER_PORT}" -e "AGENT_COMPANY_AUTH_TOKEN=$TOKEN" -e "AGENT_COMPANY_WORKER_TOKEN=" "$NAME" co doc-lint /workspace/agent-hq/workspaces/ceo/lint-smoke.md
docker exec "$NAME" sh -c '
set -eu
for d in /home/agent/.claude /home/agent/.pi/agent /home/agent/.local/share/lark-cli; do
  test "$(stat -c "%a" "$d")" = "700"
  test -z "$(ls -A "$d")"
done
CLAUDE_VER="$(claude --version)"
LARK_VER="$(lark-cli --version)"
echo "claude=$CLAUDE_VER"
echo "lark-cli=$LARK_VER"
test -n "$LARK_VER"
node -e "
const m = process.argv[1].match(/(\\d+)\\.(\\d+)\\.(\\d+)/);
if (!m) process.exit(1);
const cur = m.slice(1).map(Number), min = [2, 1, 321];
for (let i = 0; i < 3; i++) { if (cur[i] > min[i]) process.exit(0); if (cur[i] < min[i]) process.exit(1); }
" "$CLAUDE_VER"
'
echo "PASS: co CLI, claude, lark-cli, empty 0700 .claude & mounted volume read/write verified"

echo "=== 8. Verify zero zombies & clean persistence across docker restart ==="
echo "--- ps before restart ---"
docker exec "$NAME" ps -eo pid,ppid,stat,comm
ZOMBIES_BEFORE="$(docker exec "$NAME" ps -eo stat | awk 'NR>1 && $1 ~ /^Z/' | wc -l)"
test "$ZOMBIES_BEFORE" -eq 0

docker restart "$NAME" >/dev/null
for _ in $(seq 1 40); do
  if curl -fsS -H "$AUTH" "$BASE/api/health" >/dev/null 2>&1; then break; fi
  sleep 0.5
done
curl -fsS -H "$AUTH" "$BASE/api/health" | jq -e '.ok == true and .underWatchdog == true' >/dev/null
docker exec -e "AGENT_COMPANY_URL=http://127.0.0.1:${CONTAINER_PORT}" -e "AGENT_COMPANY_AUTH_TOKEN=$TOKEN" -e "AGENT_COMPANY_WORKER_TOKEN=" "$NAME" co mem search "$MARKER" | grep -q "$MARKER"
echo "--- ps after restart ---"
docker exec "$NAME" ps -eo pid,ppid,stat,comm
ZOMBIES_AFTER="$(docker exec "$NAME" ps -eo stat | awk 'NR>1 && $1 ~ /^Z/' | wc -l)"
test "$ZOMBIES_AFTER" -eq 0
echo "PASS: persistence & zero zombies across restart verified (marker=$MARKER)"

echo "=== 9. Verify clean docker stop ==="
STOP_RC=0
docker stop "$NAME" >/dev/null
EXIT_CODE="$(docker inspect --format '{{.State.ExitCode}}' "$NAME")"
echo "container_exit_code=$EXIT_CODE"
test "$EXIT_CODE" -eq 0
echo "PASS: clean exit (code=0)"
echo "=== verify-isolated.sh COMPLETE ==="
