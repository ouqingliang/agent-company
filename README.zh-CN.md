# Agent Company

[English](README.md) · [架构](docs/architecture.md) · [安全](SECURITY.md) · [参与贡献](CONTRIBUTING.md)

用 Agent Company 在自己的机器上运行一支智能体团队。为每个岗位安排工作目录、职责和模型。任务交给具体岗位，运行过程有记录，需要取舍时由人确认。

- 同一话题按顺序执行。不同话题可以并行推进，复杂任务分派后统一收结果。
- Web 和 `co` CLI 使用同一套任务与审批记录。交付前可另起只读会话独立审阅。
- 岗位说明和公司知识写在 Markdown 里。SQLite 保存任务、会话、定时和运行记录。
- 浏览器、Windows 和 Android 都能访问同一控制台。桌面和手机客户端支持系统通知。

```mermaid
flowchart LR
    Client["Web · Windows · Android · co"] --> API["控制面 · HTTP / SSE"]
    API --> Roles["岗位 · 队列 · 审批"]
    Roles --> Engines["Codex · Pi · Antigravity · Mock"]
    Roles --> Data[("SQLite 运行记录")]
    API --> Org["公司目录 · 编制、策略、记忆"]
```

## 五分钟上手

安装 Node.js 24 或更高版本。在源码目录执行以下命令。Mock 在本机完成任务，无需 API Key。

```sh
npm ci
npm run init -- --mock
npm start
```

打开[本机控制台](http://localhost:4310)。进入 CEO 对话，或打开「组织架构」查看三个示例岗位。在另一个终端保持同一工作目录，试着派一次单。

```sh
node bin/co.mjs org
node bin/co.mjs delegate sample-engineer "整理一份项目上手清单" --sync
```

默认把示例公司放在源码目录旁的 `agent-hq`。要使用自定义目录，先设置 `AGENT_HQ_DIR`，再执行初始化和启动。已有岗位时初始化会保留配置。接入真实模型后，可在岗位设置中选择已完成认证的 Runtime 和模型。

## 插件

打开「系统 → 插件」。Mock 无需安装任何 CLI。缺少工具时按卡片说明在服务端安装，再点「重新检测」。要启用操作，请在公司私有的 `.env.local` 设置 `AGENT_COMPANY_AUTH_TOKEN`，使用该令牌登录控制台。

- **飞书**首次接入需配置应用。本人授权读取日历列表后，点「试读日历」查看首批可见日历数量，最多 50 个。平台不读取日程。
- **Codex**、**Agy（Antigravity）** 和 **Gemini** 各自登录。Codex 支持设备码。Agy 和 Gemini 按各自卡片里的命令在服务端终端登录。
- **Pi** 打开「登录与模型设置」，可用 Google AI Ultra 或 OpenAI Codex 账号登录，也可配置 API Key 和自定义模型。使用订阅账号时，先选模型再点「试问一句」。固定试问需本人确认，可能消耗额度。

所有插件在同一网格平铺。所有者可在卡片上点「移除」，确认后面板停止探活并关闭操作入口。软件、进程、凭据和岗位保持原样。在「已移除插件」点「恢复」可回到移除前的状态。历史登记默认未启用，可直接移除或按需启用。受保护的卡片不能移除。

在 `services.json` 中把 `mode` 设为 `open` 可隐藏公司插件，改回 `company` 可重新显示。切换模式会保留移除记录。详见[插件配置与撤销](docs/architecture.md#plugins)。

## 三端安装与构建

| 客户端 | 如何安装与连接 | 如何从源码构建 |
| --- | --- | --- |
| Web | 用浏览器打开已运行的控制面地址。 | 执行 `npm ci` 和 `npm start`。 |
| Windows x64 | 在 GitHub Releases 下载安装版或便携版 `.exe`。填写控制面地址，服务开启鉴权时再填访问口令。同一台机器上的服务可用 `http://localhost:4310`。 | 执行 `npm ci --prefix desktop` 和 `npm --prefix desktop run build:windows`。产物在 `desktop/dist/`。 |
| Android 8 及以上 | 从 GitHub Releases 下载 APK。进入「连接与通知设置」，填写服务器地址。远程访问使用 HTTPS。 | 安装 JDK 17、Gradle 8.10.2 和 Android SDK 35，执行 `gradle -p mobile assembleDebug lintRelease`。Debug APK 在 `mobile/app/build/outputs/apk/debug/`。 |

Windows 安装包连接已运行的服务。如果需要桌面端代管本机服务，在源码目录运行 `npm run desktop`。Android Debug APK 使用独立应用 ID，可以和正式签名包同时安装。Android 模拟器可通过宿主机别名用 HTTP 连接开发服务。

手动运行 Windows 和 Android 的 GitHub Actions 会产出可下载的 Artifact。推送 `v*` tag 时，流水线会把校验后的产物上传到对应的 Release。Windows 使用 `WIN_CSC_LINK` 和 `WIN_CSC_KEY_PASSWORD` 签名。Android 使用 `ANDROID_KEYSTORE_B64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS` 和 `ANDROID_KEY_PASSWORD`。未配置签名时，Windows 产出未签名程序，Android 产出可安装的 Debug APK。

主分支的正式签名 Android 包也会更新 `android-latest`，供使用固定下载地址的实例继续同步。

## co 速查

可以直接运行 `node bin/co.mjs`。执行 `npm link` 后也可以直接用 `co`。

| 命令 | 用途 |
| --- | --- |
| `co org` | 查看岗位和当前工作。 |
| `co delegate sample-engineer "检查运行手册" --async` | 派单并取得任务 ID。 |
| `co task list` | 查看最近任务及状态。 |
| `co batch --file tasks.json` | 将多件关联任务汇总验收。 |
| `co review "核对验收条件" --diff HEAD~1..HEAD` | 用已配置的 Runtime 发起独立审阅。 |
| `co doc-lint --external report.md` | 检查内网地址与已配置的内部用词。 |

## Pi 的 API Key 和模型

以控制台所有者身份登录，打开 **系统 → 插件 → Pi → 登录与模型设置**。选 **DeepSeek**，输入 Key，点 **保存并检查**。绿色表示 Pi 已识别本地凭据。这一步不调用模型。新建或编辑岗位时，选 **Pi**、**deepseek** 和模型，例如 **deepseek-flash**。

接入其他服务时，点 **新增自定义**，填写服务商 ID、协议、可信的服务地址、Key 和模型列表。可用 OpenAI 模板预填。保存后岗位下拉列表立即更新。编辑时 Key 留空沿用原值，改地址须重新输入。删除前请先调整使用该服务的岗位。点「设为 Pi 默认模型」后，平台会离线启动 Pi，核对它实际选中的服务商和模型。两者一致才保存并用于新选用 Pi 的岗位，否则保留原设置。已有岗位保持原选择。删除默认模型或对应 Key 前请先切换默认模型。详见[凭据与模型](docs/architecture.md#pi-credentials-and-models)。

## 配置与安全

公司目录保存组织、prompt 策略、文档校验规则和运行数据。管理员可在这个目录放入可信的 `co` 扩展和定时检查。字段与调用方式见[架构说明](docs/architecture.md)。

服务默认只监听本机。远程访问请使用 HTTPS 和访问口令。控制台文件接口限定在已配置的工作区。以完整权限启动的智能体进程拥有宿主用户的权限，共用服务器时应在独立系统账户下运行可信的岗位说明与扩展。详见[安全策略](SECURITY.md)。

[MIT 许可证](LICENSE)
