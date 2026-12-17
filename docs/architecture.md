# Agent Company architecture

A browser, the desktop and Android clients, and `co` all talk to the same Node.js server. HTTP handles commands and durable reads. Server-sent events (SSE) carry status and message updates. When a client reconnects, it reads the current state from the server.

```mermaid
flowchart TB
    Clients["Browser · Electron · Android · co"] --> API["Control plane · HTTP and SSE"]
    API --> Queue["Orchestrator and scheduler"]
    Queue --> Roles["Runtime adapters"]
    Queue --> DB[("SQLite · tasks, runs, sessions")]
    API --> Company["Company directory"]
    Company --> Queue
```

## Source, configuration and runtime

| Location | Responsibility |
| --- | --- |
| `src/api/`, `ui/`, `bin/co.mjs` | HTTP and SSE routes, native Web modules, CLI commands |
| `src/core/`, `src/autonomy/` | Delegation, session queues, task verification, independent reviews and persistent schedules |
| `src/execution/` | Prompt assembly, runtime adapters and retry limits |
| `src/config/`, `src/org/`, `src/storage/` | Company configuration, roles and SQLite |
| Company directory | `company.json`, `roles/<id>/role.json`, `workspaces/<id>/AGENTS.md`, `memory/`, `skills/` and optional extensions |
| Company `runtime/` | SQLite WAL, session records and local release files |

Set `AGENT_HQ_DIR` to an explicit company directory. `AGENT_COMPANY_DIR` remains a compatible alias. Set both only if they point to the same directory. With neither set, the platform reads the ignored local `paths.json` if present, or defaults to `../agent-hq`. `company.local.json` overrides shared settings and `.env.local` holds local credentials. A platform checkout may be upgraded or rolled back independently of company files.

New role instructions live in `workspaces/<id>/AGENTS.md`. The loader can read legacy role documents when the workspace file is absent. Saving that role writes the canonical workspace file.

## How a task runs

The caller selects a role, conversation and optional working directory. The server checks role and directory permissions, persists the task and adds it to the target role's queue. Runs within one conversation are serialized. Separate conversations can run concurrently within the role's limit. An optional verification command runs before delivery. A task may report back individually or complete as part of a batch. Human approval and independent review remain separate operations.

A scheduler can initiate work at a given time or after deterministic checks find a change. The Watchdog can restart an upgraded server after work drains. Company files and runtime state remain outside the platform checkout.

## Company extensions

| Extension | How to configure it |
| --- | --- |
| Prompt policy | Put shared Markdown in `prompts/policy.md`. Under `company.json.promptPolicy`, set `policyFile` for a different relative file, `all` for all roles, `manager` for Tier 1 and Tier 2, or `ceo` for the CEO. `ownerTitle`, `writingRule` and `autonomyRule` override default wording. The policy loads for new runs and resumed conversations. |
| Document rules | Add `doc-lint.rules.json` with a `rules` array. A rule contains `rule`, `patterns` (strings or objects with `source` and `flags`), and optional `messageTemplate`, `severity` or `external`. External-only rules run with `co doc-lint --external`. |
| Operator controls | List role IDs in `platformAdminRoles` or give a trusted role `authority.canManagePlatform`. The `canOperateRemoteInfra` field supersedes legacy `canOperateRemoteGpu`. `reportGate` can set `maxChars`, `maxLines` and `extraTerms` for owner-facing reports. |

For a CLI extension, write `tools/co-<command>.mjs` under the company directory. Built-in commands take precedence. Extensions receive the original arguments, company directory environment and exit status handling. For a precheck, put an ES module in `checks/` that exports a `name` and `check(context)`. A role trigger can use a check to decide whether to wake the model. A company can also run a check on the scheduler tick by adding an entry with `name` and optional `params` to `scheduledChecks`. Such checks can return a role notice without waking a model. Install extensions only from trusted sources because they run under the operating-system user of the platform.

The organization view reads role metrics using the configured company name. Set `orgMetrics.exactSince` to an ISO timestamp when older runtime logs should be excluded, and optionally set `exactSinceLocal` as its display label.

## Plugins

**系统 → 插件** loads `GET /api/services?plugins=1` on demand. The original `/api/services` lists only company entries. Both accept `refresh=1`. The plugin view appends built-ins from `src/services/plugins.mjs` after merging company files. A company ID takes precedence, and an existing `pi_auth` provider keeps its own ID, status and login controls. No migration or installer runs.

Add a card to `services.json` in the company directory. This example shows the last result of an existing scheduler check.

```json
{
  "schemaVersion": 1,
  "services": [
    { "id": "backup", "name": "Backup", "purpose": "Latest scheduled backup check",
      "probe": { "type": "precheck_plugin", "checkName": "backup" } }
  ]
}
```

The existing `checks/` and `tools/` contracts still apply. `services.local.json` can override labels and read-only settings or restrict control. It cannot grant commands or change trusted scripts. New built-ins supply an ID, name and a fixed check that returns a status, a short label (`ttlText`) and an optional `hint`. Keep raw CLI output out of the API. Only an authenticated console owner can invoke actions through `POST /api/services/<id>/action`.

| Built-in | What the card checks |
| --- | --- |
| `lark` | `lark-cli auth status --json` distinguishes user and bot identity. **连通体检** adds `--verify` for a network check. |
| `codex` | `codex login status` checks login independently of cached quota receipts. A receipt can predate the current login. |
| `pi-google-ai-ultra`, `pi-openai-codex` | Pi checks each provider with `--no-refresh`. Linux console login uses the existing owner-only OAuth session. |
| `antigravity-cli` | `agy login --status` checks the primary Google runtime. |
| `gemini-cli` | The separate Gemini adapter checks CLI version and local configuration metadata. Only the interactive CLI can confirm login. |

## Network and client trust

Protect remote traffic with TLS and an access token. The control plane supports Bearer authentication and an HTTP-only browser session. Workers use a per-run token for control-plane calls. HTTP file routes enforce allowed roots and screen credential paths. Operating-system permissions govern subprocesses and extensions.

Windows installation packages contain the Electron client and connect to an existing server. A source checkout can manage a local Watchdog as well. Android uses a WebView for the console and an optional foreground service for alerts. It defaults to HTTPS and allows cleartext only for loopback and the emulator host alias. Remote clients should connect only to company-controlled servers.

## Pi credentials and models

Google AI Ultra and OpenAI Codex use the existing owner-confirmed Pi OAuth flow. **系统 → 插件 → Pi · API Key 与模型** manages API keys separately. GET and POST on `/api/pi/providers` require an authenticated console owner. Browser writes also require same-origin JSON. The list returns public fields and configuration flags. Saving or checking calls `pi auth check --provider … --json --no-refresh` and reports local readiness. Only a model call can confirm remote access and quota.

The server uses Pi's agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). All roles running under that Pi profile share credentials. Built-in DeepSeek, OpenAI, Anthropic and Google keys use `auth.json`. A custom provider keeps its key and models together in `models.json`. Each edit replaces one file atomically with mode `0600` on POSIX. OAuth, command-based keys and advanced settings are protected from editing. Use a separate provider ID for a different endpoint. Only HTTPS and local loopback HTTP endpoints are accepted.

Custom providers support `openai-completions`, `openai-responses`, `anthropic-messages` and `google-generative-ai`. Each model has an ID, display name, reasoning flag, context window and output limit in tokens. The role editor refreshes this catalog after changes. Workers pass the selected provider and model to Pi RPC. Pi resolves credentials on the server. For stored literal keys, a Pi extension masks echoed credentials at `message_end` before Pi appends to the session. The worker also filters RPC events and errors. Deleting a key removes the stored entry. Independently configured environment credentials may still be available to Pi.
