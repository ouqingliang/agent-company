import { lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveAntigravityBinary } from "../execution/adapters/antigravity-adapter.mjs";
import { resolveCodexBinary } from "../execution/adapters/codex-adapter.mjs";
import { checkPiProviderAuth } from "../execution/adapters/pi-adapter.mjs";
import { execWorkerFile } from "../execution/adapters/process-utils.mjs";
import { PI_LOGIN_PROVIDERS } from "./pi-login.mjs";

const pending = (ttlText, hint) => ({ status: "yellow", ttlText, hint });
const ready = (ttlText, hint) => ({ status: "green", ttlText, hint });
const installPi = "npm install -g @earendil-works/pi-coding-agent";
const larkLogin = "lark-cli auth login --scope 权限名";

// Do not forward the console token, provider keys or unrelated company settings to probes.
function probeEnv(source = process.env) {
  const env = { LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1" };
  for (const key of ["PATH", "Path", "HOME", "USERPROFILE", "SystemRoot", "APPDATA", "LOCALAPPDATA", "TMPDIR", "LANG",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
    "CODEX_HOME", "PI_CODING_AGENT_DIR", "AGENT_COMPANY_CODE_DIR", "LARK_CLI_CONFIG_DIR"]) {
    if (source[key] != null) env[key] = source[key];
  }
  return env;
}

async function pi(ctx, provider) {
  const { status, missing } = await checkPiProviderAuth(ctx.companyConfig?.runtimeDefaults?.piBin, provider, probeEnv(ctx.env));
  const hint = `在终端运行 pi auth login ${provider}`;
  if (missing) return { ...pending("未找到 Pi CLI", installPi), canLogin: false };
  const result = status === "ready" ? ready("已登录") :
    status === "unavailable" ? pending("无法确认登录状态", "请检查 Pi CLI 版本或重新安装。 " + installPi) :
    pending(status === "invalid" ? "登录已失效" : "未登录", hint);
  return { ...result, canLogin: status !== "unavailable" && ctx.allowScriptProbe !== false && process.platform === "linux" };
}

// Only code-defined checks can run commands. Never copy CLI output or errors into a card.
async function check(ctx, bin, args, install, login, project) {
  const env = probeEnv(ctx.env);
  try {
    const result = await (ctx.runCmd || execWorkerFile)(bin, args, {
      env, windowsHide: true, timeout: 3500, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    });
    return await project(result);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === 127) return pending("未找到 CLI", install);
    const output = error.stderr + "\n" + error.stdout;
    if (error.code === 1 && /\bnot (logged|signed) in\b/i.test(output)) return pending("未登录", login);
    // Lark reports its structured configuration error on stderr even with --json.
    if (bin === "lark-cli" && error.code === 3 && /"subtype"\s*:\s*"not_configured"/.test(output)) {
      return pending("未配置", "先运行 lark-cli config init，再按需运行 " + larkLogin);
    }
    return pending(error.killed ? "检查超时" : "状态未知", login);
  }
}

function lark(ctx, verify = false) {
  const login = "在终端运行 " + larkLogin;
  return check(ctx, "lark-cli", ["auth", "status", "--json", ...(verify ? ["--verify"] : [])],
    "npm install -g @larksuite/cli", login, ({ stdout }) => {
      const { identities, identity, verified } = JSON.parse(stdout);
      const user = identities?.user;
      if (identity === "user" && user?.available !== false) {
        if (verified === false || user?.verified === false) return pending("连通验证失败", "运行 lark-cli doctor 检查网络和登录状态");
        if (verified === true || user?.verified === true) return ready("用户已登录 · 连通正常");
        if (user?.status === "needs_refresh") return pending("登录待刷新", login);
        if (!verify && user?.available === true) return ready("用户已登录 · 未验证连通性");
      }
      if (identity === "bot" || identity === "none") return pending(identity === "bot" ? "仅机器人 · 用户未登录" : "用户未登录", login);
      return pending("登录状态待确认", "在终端运行 lark-cli doctor");
    });
}

function codex(ctx, refresh) {
  const bin = resolveCodexBinary(ctx.companyConfig?.runtimeDefaults?.codexBin, ctx.env, { readConfig: false, allowAppxLookup: false });
  return check(ctx, bin, ["login", "status"], "npm install -g @openai/codex", "在终端运行 codex login", async ({ stdout, stderr }) => {
    if (!/^Logged in\b/im.test(stderr + "\n" + stdout)) return pending("登录状态待确认", "在终端运行 codex login status");
    const quota = await Promise.race([ctx.codexQuota?.(refresh), delay(1000, null, { ref: false })]).catch(() => null);
    const windows = (quota?.windows || []).filter(w => !w.resetTime || Date.parse(w.resetTime) > Date.now());
    const detail = windows.map(w => `${w.windowMinutes % 60 ? w.windowMinutes + " 分钟" : w.windowMinutes / 60 + "h"} 剩余 ${w.remainingPct}%`);
    if (quota?.credits != null) detail.push(`Credits ${quota.credits}`);
    const hint = detail.length ? "最近额度回执 · " + detail.join(" · ") : "暂无有效额度回执，可在「额度与引擎」查看。";
    return (windows.some(w => w.remainingPct === 0) ? pending : ready)("已登录", hint);
  });
}

function antigravity(ctx) {
  const bin = resolveAntigravityBinary(ctx.env, ctx.companyConfig?.runtimeDefaults?.antigravityBin);
  return check(ctx, bin, ["login", "--status"], "从 antigravity.google 下载并安装 agy", "在终端运行 agy login",
    ({ stdout, stderr }) => /^(?:you are )?(?:signed|logged) in\b/im.test(stdout + "\n" + stderr)
      ? ready("已登录") : pending("登录状态待确认", "在终端运行 agy login --status"));
}

function gemini(ctx) {
  const login = "运行 gemini，输入 /auth 确认登录";
  return check(ctx, ctx.companyConfig?.runtimeDefaults?.geminiBin || "gemini", ["--version"],
    "npm install -g @google/gemini-cli", login, async ({ stdout }) => {
      if (!/\d+\.\d+/.test(stdout)) return pending("CLI 版本未知", login);
      // Gemini's /auth is interactive. A local file or env setting cannot prove a live session.
      const env = ctx.env || process.env;
      const file = path.join(env.HOME || os.homedir(), ".gemini", "oauth_creds.json");
      const stat = ctx.allowHomeStat === false ? null : await lstat(file).catch(() => null);
      const configured = (stat?.isFile() && stat.size > 0) || Object.hasOwn(env, "GEMINI_API_KEY") || Object.hasOwn(env, "GOOGLE_API_KEY");
      return pending(configured ? "已配置 · 登录待确认" : "未检测到本地登录配置", login);
    });
}

const plugins = [
  { id: "lark", name: "飞书 / Lark", category: "local_tool", check: ctx => lark(ctx), verify: ctx => lark(ctx, true) },
  { id: "codex", name: "Codex", check: codex },
  ...Array.from(PI_LOGIN_PROVIDERS, provider => ({
    id: "pi-" + provider, name: "Pi · " + provider, controlLevel: "green_pi_login",
    probe: { type: "pi_auth", provider }, _trustedPiProvider: provider, check: ctx => pi(ctx, provider),
  })),
  { id: "antigravity-cli", name: "Antigravity CLI · agy", check: antigravity },
  { id: "gemini-cli", name: "Gemini CLI", check: gemini },
];

export function addPlugins(entries) {
  const providers = new Set([...entries.values()].filter(s => s.probe?.type === "pi_auth").map(s => s.probe.provider));
  for (const plugin of plugins) {
    if (entries.has(plugin.id) || (plugin.probe && providers.has(plugin.probe.provider))) continue;
    entries.set(plugin.id, { category: "runtime", ...plugin });
  }
}
