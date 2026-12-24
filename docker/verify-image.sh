#!/usr/bin/env bash
set -euo pipefail

IMAGE="${1:-${IMAGE:-agent-company:dev}}"
echo "=== Image Metadata ==="
docker image inspect --format 'Image={{.RepoTags}} Id={{.Id}} Size={{.Size}} User={{.Config.User}} Entrypoint={{.Config.Entrypoint}}' "$IMAGE"
docker images --format 'HumanSize={{.Size}}' "$IMAGE" | head -n 1

echo "=== History Leak Check ==="
HIST="$(docker history --no-trunc "$IMAGE")"
echo "$HIST" | head -n 30
if echo "$HIST" | grep -Eqi 'BEGIN [A-Z ]*PRIVATE KEY|SGLANG_LICENSE_KEY=|AGENT_COMPANY_AUTH_TOKEN=[^$]|/home/oql|/mnt/qjh000|ghp_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}'; then
  echo "FAIL: potential secret or host path found in docker history!"
  exit 1
fi
echo "PASS: docker history clean"

echo "=== Filesystem Secret & Host-Path Scan ==="
docker run --rm --entrypoint sh "$IMAGE" -c '
set -eu
FAIL=0
FORBIDDEN=$(find /app /home /workspace -maxdepth 5 \( \
  -name ".env" -o -name ".env.local" -o -name "company.local.json" -o -name "services.local.json" \
  -o -name "paths.json" -o -name "*.db" -o -name "*.db-wal" -o -name "*.db-shm" \
  -o -name "*.pem" -o -name "*.key" -o -name "*.jks" -o -name "*.keystore" \
  -o -name "*.cookie" -o -name "*.state" -o -name "id_rsa*" -o -name "id_ed25519*" \
  -o -name "hosts.yml" -o -name "console.json" -o -name "baas.json" -o -name "ops-credentials-index.json" \
\) 2>/dev/null || true)
if [ -n "$FORBIDDEN" ]; then
  echo "FAIL: forbidden files found in image:"
  echo "$FORBIDDEN"
  FAIL=1
fi
for d in /home/agent/.ssh /home/agent/.kube /home/agent/.gemini /home/agent/.codex /home/agent/.config/mihomo /home/agent/.config/gh /home/agent/.config/bu-manage /home/agent/.baas /home/agent/.lark-cli /home/agent/.local/share/tailscale; do
  if [ -d "$d" ] && [ -n "$(ls -A "$d" 2>/dev/null)" ]; then
    echo "FAIL: non-empty credential dir in image: $d"
    FAIL=1
  fi
done
if grep -rnE --exclude="verify-image.sh" "/mnt/qjh000/oql|/home/oql" /app/src /app/bin /app/docker /app/scripts /app/ui 2>/dev/null; then
  echo "FAIL: hardcoded host path found in /app runtime code!"
  FAIL=1
fi
if [ "$FAIL" -ne 0 ]; then exit 1; fi
echo "PASS: filesystem clean (zero secrets, zero credential files, zero hardcoded host paths)"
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
