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

**系统 → 插件** loads `GET /api/services?plugins=1` on demand. Codex, Agy, Gemini, Pi and Lark come first, followed by company plugins in the same grid. The same registry supplies active company entries, checks, permissions and actions. The original `/api/services` lists active company entries under their configured IDs. Both support `refresh=1` and invalidate cached lists when either parsed configuration changes, even for writes with identical timestamps.

Add a service to the company’s `services.json`. This example displays the last result from an existing scheduler check.

```json
{
  "schemaVersion": 1,
  "mode": "company",
  "services": [
    { "id": "backup", "name": "Backup", "purpose": "Latest scheduled backup check",
      "probe": { "type": "precheck_plugin", "checkName": "backup" } }
  ]
}
```

With no mode, existing entries select company mode and an empty directory selects open mode. Set `mode` to `open` in either file to disable company entries. Restore the previous value and refresh to switch back. A service with `enabled: false` in either file stays out of both lists, probes and actions. Historical entries with a baseline `lifecycle` and shared authentication metadata indexes start inactive unless the baseline explicitly enables them. Owners can remove these cards directly or enable them. Local overrides cannot enable them.

The owner confirms **移除**, **恢复** or **启用** through `POST /api/services/<id>/registration` with `action` (`remove`, `restore`, `enable`), `confirm: true` and the current `management.revision`. A database transaction checks the revision of both parsed files and the saved choices, then records the change in `scheduler_state` under `plugin_registration`. Pending checks, actions or login and stale revisions return 409. Platform and self-protected entries cannot be removed. Removal stops panel checks and blocks the plugin, its aliases, QR access and any Pi settings entry for the removed Pi plugin. Existing roles, processes, installed software, credentials and configuration files stay intact. Restoration preserves the prior enabled or inactive state.

Keep the original definitions available for restoration. Back up both files before migrating aliases. Rolling back the files leaves owner choices intact. Builds predating registration controls ignore those choices and may resume checks.

The `checks/` and `tools/` contracts still apply. `services.local.json` can override labels and read-only settings or restrict control. It cannot grant commands or change trusted scripts. Reserve `lark`, `codex`, `agy`, `pi` and `gemini` for the core plugins. The panel groups existing `pi_auth` providers and CLI aliases into their respective cards. Configured Pi login endpoints remain available until their entries are removed.

| Plugin | Owner workflow |
| --- | --- |
| Feishu / Lark | If unconfigured, run `lark-cli config init --new` on the server and finish setup yourself. Authorize with `lark-cli auth login --scope calendar:calendar.calendar:readonly` or the card. The read action returns the first page count only. |
| Codex | Start device login from the card or run `codex login --device-auth`. A historical quota receipt has its own timestamp. Only the trial checks an actual answer. |
| Pi | Select Google AI Ultra or OpenAI Codex. Linux uses Pi’s native OAuth flow. On other platforms use the provider command on the card. Login checks use `--no-refresh`. |
| Agy | Run `agy login --no-browser` on the server for Antigravity. |
| Gemini | Run `gemini` and enter `/auth`. Complete authorization in the official flow, then try the selected tool. A version check alone leaves it unverified. |

Only an authenticated console owner can invoke `POST /api/services/<id>/action`. In-console authorization uses a short-lived session tied to the selected provider and a nonce. Only the user confirms on the official site. The trial accepts `action: "try"`, a fixed provider ID and `confirm: true`. Pi OAuth trials also accept a model from that provider’s catalog. The server runs one fixed read or arithmetic prompt in an empty temporary directory. The model call may consume quota. The UI displays only a numeric answer, a short status and the verification time for the current selection. Refresh clears trial results. Raw CLI diagnostics stay out of responses. To add a built-in, define its choices, fixed check and allowed action in `src/services/plugins.mjs`.

## Network and client trust

Protect remote traffic with TLS and an access token. The control plane supports Bearer authentication and an HTTP-only browser session. Workers use a per-run token for control-plane calls. HTTP file routes enforce allowed roots and screen credential paths. Operating-system permissions govern subprocesses and extensions.

Windows installation packages contain the Electron client and connect to an existing server. A source checkout can manage a local Watchdog as well. Android uses a WebView for the console and an optional foreground service for alerts. It defaults to HTTPS and allows cleartext only for loopback and the emulator host alias. Remote clients should connect only to company-controlled servers.

## Pi credentials and models

**系统 → 插件 → Pi → 登录与模型设置** offers Google AI Ultra and OpenAI Codex OAuth, built-in API keys and custom services in a single picker. GET and POST on `/api/pi/providers` require an authenticated console owner. Browser writes also require same-origin JSON. The list returns public fields and configuration flags. Saving or checking calls `pi auth check --provider … --json --no-refresh` and reports local readiness. Only a model call can confirm remote access and quota.

The server uses Pi's agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). All roles running under that Pi profile share credentials. Built-in DeepSeek, OpenAI, Anthropic and Google keys use `auth.json`. A custom provider keeps its key and models together in `models.json`. The default action starts Pi offline in a private temporary profile under the same directory. It stages the settings, credential files and model catalog with mode `0600`, reads RPC `get_state` without explicit model arguments, then removes the profile. It writes `defaultProvider` and `defaultModel` to `settings.json` only if both match and the source configuration is unchanged. This also sets the selection for new Pi roles. Existing roles keep their explicit choices. Switch defaults before deleting the active model or key. Each edit replaces one file atomically with mode `0600` on POSIX. OAuth, command-based keys and advanced settings are protected from editing. Use a separate provider ID for a different endpoint. Only HTTPS and local loopback HTTP endpoints are accepted.

Custom providers support `openai-completions`, `openai-responses`, `anthropic-messages` and `google-generative-ai`. Each model has an ID, display name, reasoning flag, context window and output limit in tokens. The role editor refreshes this catalog after changes. Workers pass the selected provider and model to Pi RPC. Pi resolves credentials on the server. For stored literal keys, a Pi extension masks echoed credentials at `message_end` before Pi appends to the session. The worker also filters RPC events and errors. Deleting a key removes the stored entry. Independently configured environment credentials may still be available to Pi.
