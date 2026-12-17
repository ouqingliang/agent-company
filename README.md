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

Open **系统 → 插件** (System → Plugins). Mock works without installing any CLI. Follow the install link on the server and click **重新检测**. To enable actions, set `AGENT_COMPANY_AUTH_TOKEN` in the company’s private `.env.local` and sign in to the console as its owner.

- **Feishu / Lark** counts up to 50 visible calendars on the first page. Configure the app once, authorize calendar list read access yourself, then click **试读日历**. It never requests events.
- **Codex**, **Agy (Antigravity)** and **Gemini** have separate sign-ins. Codex offers a device code. Follow the terminal instructions on the Agy and Gemini cards.
- **Pi** groups Google AI Ultra and OpenAI Codex sign-in, API keys and custom models under **登录与模型设置**. To try a subscription, select a model, click **试问一句** and confirm the possible quota cost.

All plugins share one grid. The console owner can click **移除** on a card to stop panel checks and disable its actions. Installed software, running processes, credentials and roles stay intact. Under **已移除插件**, choose **恢复** to return a card to its prior state. Historical entries start inactive and can be enabled or removed. Protected cards cannot be removed.

Use `"mode": "open"` in `services.json` to hide company plugins. Switching back to company mode preserves removal choices. See [configuration and rollback](docs/architecture.md#plugins).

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

Sign in as the console owner. Open **系统 → 插件 → Pi → 登录与模型设置**. Choose **DeepSeek**, enter the key and click **保存并检查**. A green result confirms that Pi recognizes a local credential. It makes no model request. In a new or existing role, choose **Pi**, **deepseek** and a model such as **deepseek-flash**.

Use **新增自定义** to add a compatible provider. Enter its ID, protocol, trusted Base URL, key and models or start from the OpenAI template. The model picker updates immediately. Leave the key blank to retain it when editing. Changing the endpoint requires re-entering the key. Check affected roles before deleting a provider. Choose **设为 Pi 默认模型** to check Pi’s startup selection offline. Only a matching provider and model become the default for Pi and roles switching to Pi. A mismatch leaves the previous setting intact. Existing roles keep their choices. Switch the default before removing its model or key. See [Pi credentials and models](docs/architecture.md#pi-credentials-and-models).

## Configure a company

Organizational settings belong in your own company directory. Extend the platform through company prompt policy, document lint rules and operator configuration. The same directory can supply trusted CLI commands and scheduler checks. The [architecture guide](docs/architecture.md) documents the configuration and entry points.

The server listens on loopback by default. Remote use requires an authenticated HTTPS deployment. Workspace views are limited to configured roots. An agent process with full permissions has the host user's access, so run trusted role instructions and extensions under a dedicated account when sharing the server. See [SECURITY.md](SECURITY.md) for the trust boundaries.

[MIT License](LICENSE)
