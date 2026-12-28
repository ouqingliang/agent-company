#!/usr/bin/env bash
set -euo pipefail

IMAGE="${1:-${IMAGE:-agent-company:dev}}"
echo "=== Image Metadata ==="
docker image inspect --format 'Image={{.RepoTags}} Id={{.Id}} Size={{.Size}} User={{.Config.User}} Entrypoint={{.Config.Entrypoint}}' "$IMAGE"
docker images --format 'HumanSize={{.Size}}' "$IMAGE" | head -n 1

echo "=== Config Env Leak Check ==="
ENV_DUMP="$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$IMAGE")"
if echo "$ENV_DUMP" | grep -Eqi '^(AGENT_COMPANY_AUTH_TOKEN|AGENT_COMPANY_WORKER_TOKEN|SGLANG_LICENSE_KEY|GH_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|LARK_APP_SECRET|FEISHU_APP_SECRET)=.+'; then
  echo "FAIL: secret env var baked into image Config.Env!"
  exit 1
fi
echo "PASS: Config.Env clean"

echo "=== History Leak Check ==="
HIST="$(docker history --no-trunc "$IMAGE")"
if echo "$HIST" | grep -Eqi 'BEGIN [A-Z ]*PRIVATE KEY|SGLANG_LICENSE_KEY=|AGENT_COMPANY_AUTH_TOKEN=[^$]|/home/oql|/mnt/qjh000|ghp_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}'; then
  echo "FAIL: potential secret or host path found in docker history!"
  exit 1
fi
echo "PASS: docker history clean ($(echo "$HIST" | wc -l) layers checked)"

echo "=== Filesystem Secret, Non-Root & Host-Path Scan ==="
docker run --rm --entrypoint sh "$IMAGE" -c '
set -eu
FAIL=0
UID_NOW="$(id -u)"
echo "runtime_uid=$UID_NOW"
if [ "$UID_NOW" -eq 0 ]; then
  echo "FAIL: container defaults to root (uid=0)"
  FAIL=1
fi
for d in /home/agent/.local /home/agent/.local/share /home/agent/.config /home/agent/.claude /home/agent/.pi /home/agent/.pi/agent /home/agent/.local/share/lark-cli; do
  if [ ! -w "$d" ]; then
    echo "FAIL: directory not writable by runtime user: $d"
    FAIL=1
  fi
done
for d in /home/agent/.claude /home/agent/.pi /home/agent/.pi/agent /home/agent/.local/share/lark-cli; do
  DMODE="$(stat -c '%a' "$d")"
  if [ "$DMODE" != "700" ]; then
    echo "FAIL: $d mode expected 700, got $DMODE"
    FAIL=1
  fi
done
FORBIDDEN=$(find /app /home /workspace -path /app/node_modules -prune -o -type f \( \
  -name ".env" -o -name ".env.local" -o -name "company.local.json" -o -name "services.local.json" \
  -o -name "paths.json" -o -name "*.db" -o -name "*.db-wal" -o -name "*.db-shm" \
  -o -name "*.pem" -o -name "*.key" -o -name "*.jks" -o -name "*.keystore" \
  -o -name "*.cookie" -o -name "*.state" -o -name "id_rsa*" -o -name "id_ed25519*" \
  -o -name "hosts.yml" -o -name "console.json" -o -name "baas.json" -o -name "ops-credentials-index.json" \
\) -print 2>/dev/null || true)
if [ -n "$FORBIDDEN" ]; then
  echo "FAIL: forbidden files found in image:"
  echo "$FORBIDDEN"
  FAIL=1
fi
for d in /home/agent/.ssh /home/agent/.kube /home/agent/.gemini /home/agent/.codex /home/agent/.claude /home/agent/.pi/agent /home/agent/.config/mihomo /home/agent/.config/gh /home/agent/.config/bu-manage /home/agent/.baas /home/agent/.lark-cli /home/agent/.local/share/lark-cli /home/agent/.local/share/tailscale; do
  if [ -d "$d" ] && [ -n "$(ls -A "$d" 2>/dev/null)" ]; then
    echo "FAIL: non-empty credential dir in image: $d"
    FAIL=1
  fi
done
if grep -rnE "/mnt/qjh000/oql|/home/oql" /app/src /app/bin /app/docker /app/scripts /app/ui 2>/dev/null; then
  echo "FAIL: hardcoded host path found in /app runtime code!"
  FAIL=1
fi
if [ "$FAIL" -ne 0 ]; then exit 1; fi
echo "PASS: filesystem clean (non-root, writable .local/.local/share/.config, zero secrets, zero hardcoded host paths)"
'

echo "=== Chromium Shared Libraries Check ==="
docker run --rm --entrypoint sh "$IMAGE" -c '
set -eu
LIBS="libnss3.so libnssutil3.so libnspr4.so libasound.so.2 libatk-1.0.so.0 libatk-bridge-2.0.so.0 libcups.so.2 libdbus-1.so.3 libdrm.so.2 libfontconfig.so.1 libgbm.so.1 libpango-1.0.so.0 libXcomposite.so.1 libXdamage.so.1 libXfixes.so.3 libxkbcommon.so.0 libXrandr.so.2"
CACHE="$(ldconfig -p)"
MISSING=""
for lib in $LIBS; do
  if ! echo "$CACHE" | grep -qF "$lib "; then
    MISSING="$MISSING $lib"
  fi
done
if [ -n "$MISSING" ]; then
  echo "FAIL: missing Chromium shared libraries:$MISSING"
  exit 1
fi
echo "PASS: all 17 Chromium shared libraries present in ldconfig cache"
'

echo "=== Runtime Binaries Smoke ==="
docker run --rm --entrypoint sh "$IMAGE" -c '
set -eu
echo "node: $(node -v)"
echo "python3: $(python3 --version)"
echo "git: $(git --version)"
echo "tini: $(/usr/bin/tini --version)"
echo "co: $(which co) -> $(co --help | head -n 2 | tr "\n" " ")"
echo "pi: $(which pi) ($(pi --version 2>/dev/null || echo present))"
echo "codex: $(which codex) ($(codex --version 2>/dev/null || echo present))"
CLAUDE_BIN="$(command -v claude)"
CLAUDE_VER_RAW="$(claude --version)"
echo "claude: $CLAUDE_BIN ($CLAUDE_VER_RAW)"
node -e "
const raw = process.argv[1];
const m = raw.match(/(\\d+)\\.(\\d+)\\.(\\d+)/);
if (!m) { console.error(\"FAIL: unparseable claude version:\", raw); process.exit(1); }
const cur = m.slice(1).map(Number);
const min = [2, 1, 321];
for (let i = 0; i < 3; i++) {
  if (cur[i] > min[i]) process.exit(0);
  if (cur[i] < min[i]) { console.error(\"FAIL: claude \" + cur.join(\".\") + \" < \" + min.join(\".\")); process.exit(1); }
}
" "$CLAUDE_VER_RAW"
LARK_BIN="$(command -v lark-cli)"
LARK_VER_RAW="$(lark-cli --version)"
echo "lark-cli: $LARK_BIN ($LARK_VER_RAW)"
test -n "$LARK_VER_RAW"
for b in mihomo tailscaled agy; do
  if command -v "$b" >/dev/null 2>&1; then
    case "$b" in
      mihomo) echo "mihomo: $(mihomo -v | head -n 1)" ;;
      tailscaled) echo "tailscaled: $(tailscaled --version | head -n 1)" ;;
      agy) echo "agy: $(agy --version | head -n 1)" ;;
    esac
  else
    echo "$b: (not staged in this build)"
  fi
done
echo "systemd check: $(command -v systemctl >/dev/null 2>&1 && echo PRESENT || echo ABSENT)"
'
echo "=== verify-image.sh COMPLETE ==="
