# Optional override via: docker build --build-context runtime-bins=/path/to/public-bins .
# Plain `docker build .` works with an empty stage (npm-managed pi/codex/co still included).
FROM scratch AS runtime-bins

FROM node:24-bookworm-slim AS app

ARG PUID=2020
ARG PGID=2020
ARG CLAUDE_CODE_VERSION=2.1.358
ARG LARK_CLI_VERSION=1.0.102

LABEL org.opencontainers.image.title="agent-company" \
      org.opencontainers.image.description="Containerized Agent Company control plane (external brain & credentials mounted at runtime)"

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      jq \
      libasound2 \
      libatk-bridge2.0-0 \
      libatk1.0-0 \
      libcups2 \
      libdbus-1-3 \
      libdrm2 \
      libfontconfig1 \
      libgbm1 \
      libnspr4 \
      libnss3 \
      libpango-1.0-0 \
      libxcomposite1 \
      libxdamage1 \
      libxfixes3 \
      libxkbcommon0 \
      libxrandr2 \
      openssh-client \
      procps \
      python3 \
      tini \
    && rm -rf /var/lib/apt/lists/*

# Create non-root runtime user matching typical host UID/GID for 0600/0700 bind mounts.
RUN if getent group "${PGID}" >/dev/null; then \
      GRP="$(getent group "${PGID}" | cut -d: -f1)"; \
    else \
      groupadd -g "${PGID}" agent && GRP=agent; \
    fi && \
    if getent passwd "${PUID}" >/dev/null; then \
      EXISTING_USER="$(getent passwd "${PUID}" | cut -d: -f1)"; \
      usermod -d /home/agent -m -s /bin/bash "${EXISTING_USER}" 2>/dev/null || true; \
      if [ "${EXISTING_USER}" != "agent" ]; then \
        usermod -l agent "${EXISTING_USER}" 2>/dev/null || true; \
      fi; \
    else \
      useradd -m -d /home/agent -u "${PUID}" -g "${GRP}" -s /bin/bash agent; \
    fi && \
    install -d -m 0700 -o "${PUID}" -g "${PGID}" \
      /home/agent/.config \
      /home/agent/.config/mihomo \
      /home/agent/.config/gh \
      /home/agent/.config/bu-manage \
      /home/agent/.local \
      /home/agent/.local/bin \
      /home/agent/.local/share \
      /home/agent/.local/share/tailscale \
      /home/agent/.ssh \
      /home/agent/.kube \
      /home/agent/.gemini \
      /home/agent/.codex \
      /home/agent/.claude \
      /home/agent/.baas \
      /home/agent/.lark-cli \
    && install -d -m 0755 -o "${PUID}" -g "${PGID}" /app /workspace

# Install global CLI runtimes before app COPY so code changes reuse this layer.
# Never run these with runtime credentials or write anything under /home/agent/.claude or .lark-cli.
RUN npm install -g --no-audit --no-fund \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "@larksuite/cli@${LARK_CLI_VERSION}" \
    && npm cache clean --force \
    && rm -rf /root/.npm /tmp/lark-cli*

WORKDIR /app

COPY --chown=${PUID}:${PGID} package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=${PUID}:${PGID} bin ./bin
COPY --chown=${PUID}:${PGID} src ./src
COPY --chown=${PUID}:${PGID} scripts ./scripts
COPY --chown=${PUID}:${PGID} ui ./ui
COPY --chown=${PUID}:${PGID} docker/supervisor.mjs ./docker/supervisor.mjs

# Optional public runtime binaries (mihomo, tailscaled, agy) supplied via --build-context runtime-bins=...
COPY --chmod=0755 --from=runtime-bins / /usr/local/bin/

RUN chmod +x /app/bin/co /app/bin/co.mjs /app/docker/supervisor.mjs && \
    ln -sf /app/bin/co.mjs /usr/local/bin/co && \
    ln -sf /app/node_modules/.bin/pi /usr/local/bin/pi && \
    ln -sf /app/node_modules/.bin/codex /usr/local/bin/codex && \
    install -d -m 0700 -o "${PUID}" -g "${PGID}" \
      /home/agent/.pi \
      /home/agent/.pi/agent \
      /home/agent/.local/share/lark-cli

ENV HOME=/home/agent \
    HOST=0.0.0.0 \
    PORT=4310 \
    AGENT_COMPANY_SERVICE_MANAGER=process \
    AGENT_COMPANY_CODE_DIR=/app \
    AGENT_COMPANY_CO_MJS=/app/bin/co.mjs \
    AGENT_ROOT=/workspace \
    AGENT_HQ_DIR=/workspace/agent-hq \
    AGENT_COMPANY_DIR=/workspace/agent-hq \
    NODE_ENV=production \
    PATH="/home/agent/.local/bin:/app/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

USER ${PUID}:${PGID}

EXPOSE 4310

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e 'const port = process.env.PORT || 4310; const tok = (process.env.AGENT_COMPANY_AUTH_TOKEN || "").trim(); const headers = tok ? { Authorization: "Bearer " + tok } : {}; fetch(`http://127.0.0.1:${port}/api/health`, { headers, signal: AbortSignal.timeout(4000) }).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));'

ENTRYPOINT ["/usr/bin/tini", "--", "node", "/app/docker/supervisor.mjs"]
