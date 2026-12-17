# Agent Company

[简体中文](README.zh-CN.md) · [Architecture](docs/architecture.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

A local-first control plane for teams of AI agents. Give each role a workspace, instructions and a model. Delegate work, follow the execution, and keep the final decision in human hands.

- Run independent conversation threads in parallel while preserving the order of work within each thread.
- Assign work through the Web console or the `co` CLI, then collect results and run an independent review.
- Keep role instructions and company knowledge in Markdown. SQLite tracks tasks, sessions, messages and scheduled work.
- Use the same console in a browser, in the Windows desktop app or on Android. Both native clients can surface notifications.

```mermaid
flowchart LR
    Clients["Web · Windows · Android · co"] --> Control["HTTP / SSE control plane"]
    Control --> Work["Roles · Task queues · Approvals"]
    Work --> Engines["Codex · Pi · Antigravity · Mock"]
    Work --> Runtime[("SQLite runtime")]
    Control --> Company["Company directory · roles, policy, memory"]
```

## Try it in five minutes

With Node.js 24+ and npm, run the following from the source checkout or a source archive. Mock mode runs without an API key and executes locally.

```sh
npm ci
npm run init -- --mock
npm start
```

Open [the local console](http://localhost:4310). Start a conversation with the CEO or open **组织架构** (Organization) to see the three starter roles. In another terminal, with the same working directory, delegate a task.

```sh
node bin/co.mjs org
node bin/co.mjs delegate sample-engineer "Summarize the onboarding checklist" --sync
```

The starter company lives in a sibling `agent-hq` directory. To use a different directory, set `AGENT_HQ_DIR` before running both initialization and startup. When returning to an existing company, `init` preserves its current roles. Set a real runtime and model in role settings once you have working provider credentials. The shipped console uses Chinese labels.

## Plugins

Open **系统 → 插件** (System → Plugins) on the server console. Even in mock mode you can check Feishu / Lark, Codex, Pi (Google AI Ultra and OpenAI Codex), Antigravity CLI (`agy`) and Gemini CLI (`gemini`). Follow the card's instructions in a terminal on the server, then refresh. Mock mode works without these tools.

Lark checks locally until you request **连通体检**. Replace `权限名` after `--scope` with the permission you need. Codex shows the latest quota receipt when available. Gemini needs interactive confirmation with `/auth`. With console authentication enabled, the owner can start Pi OAuth on Linux. Existing company cards keep their actions. See [plugin configuration](docs/architecture.md#plugins).

## Install the clients

| Client | Install and connect | Build from source |
| --- | --- | --- |
| Web | Open the running server in a browser. | `npm ci`, then `npm start`. |
| Windows x64 | Download the setup or portable `.exe` from GitHub Releases. Enter the control plane URL and its access token if enabled. A server on your own PC can use `http://localhost:4310`. | `npm ci --prefix desktop`, then `npm --prefix desktop run build:windows`. The client packages are in `desktop/dist/`. |
| Android 8+ | Install the APK from GitHub Releases. Open **连接与通知设置** (Connection and notifications) and enter the server URL. Use HTTPS for a remote server. | With JDK 17, Gradle 8.10.2 and Android SDK 35, run `gradle -p mobile assembleDebug lintRelease`. The debug APK is under `mobile/app/build/outputs/apk/debug/`. |

Windows packages connect to an existing server. Use `npm run desktop` from a source checkout if you want Electron to start and manage a local server. On Android, a debug APK uses a separate application ID so it can coexist with the signed release. The Android emulator can connect to a development server on the host over HTTP using the emulator's host alias.

The Windows and Android GitHub Actions workflows publish verified files as workflow artifacts on manual runs and attach them to a `v*` tag's Release. Windows signing uses the `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` secrets. Android release signing uses `ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. With no signing secrets, the workflows produce unsigned Windows executables and an installable, debug-signed APK.

The signed Android build on the main branch also updates the existing `android-latest` release for installations that track it.

## Work from the CLI

Use `node bin/co.mjs` as shown above, or `co` if you have linked the project with `npm link`.

| Command | Use it to |
| --- | --- |
| `co org` | See roles and current work. |
| `co delegate sample-engineer "Review the runbook" --async` | Assign work and receive a task ID. |
| `co task list` | Inspect recent tasks and their status. |
| `co batch --file tasks.json` | Group related tasks and collect one result. |
| `co review "Check the acceptance criteria" --diff HEAD~1..HEAD` | Request an independent review with a configured runtime. |
| `co doc-lint --external report.md` | Check text for private addresses and configured internal identifiers. |

## Pi API keys and models

Sign in as the console owner. Open **系统 → 插件 → Pi · API Key 与模型**. Choose **DeepSeek**, enter the key and click **保存并检查**. A green result confirms that Pi recognizes a local credential. It makes no model request. In a new or existing role, choose **Pi**, **deepseek** and a model such as **deepseek-flash**.

Use **新增自定义** to add a compatible provider. Enter its ID, protocol, trusted Base URL, key and models or start from the OpenAI template. The model picker updates immediately. Leave the key blank to retain it when editing. Changing the endpoint requires re-entering the key. Check affected roles before deleting a provider. Google AI Ultra and OpenAI Codex still use the Pi OAuth controls. See [Pi credentials and models](docs/architecture.md#pi-credentials-and-models).

## Configure a company

Organizational settings belong in your own company directory. Extend the platform through company prompt policy, document lint rules and operator configuration. The same directory can supply trusted CLI commands and scheduler checks. The [architecture guide](docs/architecture.md) documents the configuration and entry points.

The server listens on loopback by default. Remote use requires an authenticated HTTPS deployment. Workspace views are limited to configured roots. An agent process with full permissions has the host user's access, so run trusted role instructions and extensions under a dedicated account when sharing the server. See [SECURITY.md](SECURITY.md) for the trust boundaries.

[MIT License](LICENSE)
