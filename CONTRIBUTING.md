# Contributing to Agent Company

Thank you for your interest in contributing!

## Principles

1. **Less is More**: Prefer deleting dead code and simplifying abstractions over adding new frameworks or layers.
2. **Keep Engine Generic**: Never hardcode private hostnames, personal paths, private IP addresses, company-specific role IDs, or proprietary workflows into `agent-company`. Company-specific behavior belongs in the separate company directory via configuration or plugins (`checks/*.mjs`, `prompts/policy.md`, `doc-lint.rules.json`, `tools/co-<cmd>.mjs`).
3. **Zero-Build Native Stack**: Core uses Node.js 24+ built-ins (`node:sqlite`, `node:test`) and native ESM in `ui/`. Avoid adding heavy runtime dependencies unless strictly justified.

## Local Development

```bash
npm ci
AGENT_HQ_DIR="$(mktemp -d)"
export AGENT_HQ_DIR
npm run init -- --mock
npm run start:raw
```

## Required Checks Before Opening a PR

```bash
npm test
npm run verify
```

All tests must run completely isolated using temporary directories with zero dependency on any local company repository.
