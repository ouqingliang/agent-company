#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${IMAGE:-agent-company:dev}"
PUID="${PUID:-$(id -u)}"
PGID="${PGID:-$(id -g)}"
WITH_RUNTIME_BINS="${WITH_RUNTIME_BINS:-1}"
RECEIPT_FILE="${RECEIPT_FILE:-}"

STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agent-company-bins.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT

BIN_SUMMARY="none"
if [[ "$WITH_RUNTIME_BINS" == "1" ]]; then
  staged=()
  for name in mihomo tailscaled agy; do
    src="${RUNTIME_BIN_DIR:-$HOME/.local/bin}/$name"
    if [[ ! -x "$src" ]]; then
      src="$(command -v "$name" 2>/dev/null || true)"
    fi
    if [[ -n "$src" && -f "$src" && -r "$src" ]]; then
      ftype="$(file -bL "$src")"
      if [[ "$ftype" == *"ELF"* ]]; then
        cp -L "$src" "$STAGE_DIR/$name"
        chmod 0755 "$STAGE_DIR/$name"
        sha="$(sha256sum "$STAGE_DIR/$name" | awk '{print $1}')"
        staged+=("${name}:${sha:0:12}")
        echo "[build] staged public ELF binary: $name ($src, sha256=${sha:0:16}...)"
      else
        echo "[build] skipped non-ELF binary: $name ($ftype)"
      fi
    else
      echo "[build] optional binary not found, skipping: $name"
    fi
  done
  if ((${#staged[@]} > 0)); then
    BIN_SUMMARY="${staged[*]}"
  fi
fi

echo "[build] building image=$IMAGE (PUID=$PUID PGID=$PGID WITH_RUNTIME_BINS=$WITH_RUNTIME_BINS)"
DOCKER_BUILDKIT=1 docker build \
  --build-arg "PUID=$PUID" \
  --build-arg "PGID=$PGID" \
  --build-context "runtime-bins=$STAGE_DIR" \
  -t "$IMAGE" \
  "$REPO_ROOT"

IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$IMAGE")"
IMAGE_BYTES="$(docker image inspect --format '{{.Size}}' "$IMAGE")"
IMAGE_HUMAN="$(docker images --format '{{.Size}}' "$IMAGE" | head -n 1)"

echo "[build] OK image=$IMAGE id=$IMAGE_ID size=$IMAGE_HUMAN (${IMAGE_BYTES} bytes) bins=[$BIN_SUMMARY]"
if [[ -n "$RECEIPT_FILE" ]]; then
  mkdir -p "$(dirname "$RECEIPT_FILE")"
  cat >"$RECEIPT_FILE" <<EOF
image=$IMAGE
image_id=$IMAGE_ID
size_bytes=$IMAGE_BYTES
size_human=$IMAGE_HUMAN
puid=$PUID
pgid=$PGID
with_runtime_bins=$WITH_RUNTIME_BINS
staged_bins=$BIN_SUMMARY
built_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
EOF
fi
