# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Agent Company (such as authentication bypass, path traversal in `/api/files/*`, command injection, or credential exposure), please **do not** open a public issue.

Instead, report it privately through GitHub Security Advisories on this repository with:
- A clear description of the issue and affected files
- Minimal reproduction steps
- Suggested remediation (if any)

## Security Architecture Notes

- Always keep the server bound to `127.0.0.1` unless fronted by a zero-trust tunnel (e.g., Tailscale Serve / Cloudflare Tunnel / reverse proxy with TLS) **and** `AGENT_COMPANY_AUTH_TOKEN` configured in `<companyDir>/.env.local` (`chmod 600`).
- Never commit `.env.local`, `company.local.json`, `paths.json`, or `runtime/` into Git.
- Never place secrets or private keys inside readable workspace roots exposed via `knownDirs`.
