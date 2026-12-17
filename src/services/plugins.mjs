import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveAntigravityBinary } from "../execution/adapters/antigravity-adapter.mjs";
import { resolveCodexBinary } from "../execution/adapters/codex-adapter.mjs";
import { checkPiProviderAuth, piCommand } from "../execution/adapters/pi-adapter.mjs";
import { hasPiModel } from "../execution/pi-providers.mjs";
import { getRuntimeCatalog } from "../execution/runtime-catalog.mjs";
import { piDefaultModel } from "../execution/pi-runtime.mjs";
import { execWorkerFile } from "../execution/adapters/process-utils.mjs";
import { cliEnv, PI_LOGIN_PROVIDERS, runCliLogin } from "./pi-login.mjs";

const scope = "calendar:calendar.calendar:readonly";
const question = "请只用阿拉伯数字回答 17 加 25 等于多少。不要调用工具。";
const pending = (ttlText, hint) => ({ status: "yellow", ttlText, hint });
const signedIn = () => ({ ...pending("已登录 · 待验证"), signedIn: true });
const fail = (status, error) => ({ ok: false, status, error });

const plugins = [
  ["codex", "Codex", [
    { provider: "codex", label: "Codex CLI", install: "@openai/codex", login: "codex login --device-auth", embedded: true },
  ]],
  ["agy", "Agy（Antigravity）", [
    { provider: "antigravity-cli", label: "Antigravity", install: "https://antigravity.google", login: "agy login --no-browser" },
  ]],
  ["gemini", "Gemini", [
    { provider: "gemini-cli", label: "Gemini CLI", install: "@google/gemini-cli", login: "gemini" },
  ]],
  ["pi", "Pi", Array.from(PI_LOGIN_PROVIDERS, provider => ({
    provider, label: provider === "google-ai-ultra" ? "Google AI Ultra" : "OpenAI Codex",
    install: "@earendil-works/pi-coding-agent", login: "pi auth login " + provider + " --no-browser", embedded: process.platform === "linux",
  }))],
  ["lark", "飞书 / Lark", [
    { provider: "lark", label: "飞书", install: "@larksuite/cli", login: "lark-cli auth login --scope " + scope,
      purpose: "只统计首批可见日历数量，最多 50 个。仅申请日历列表只读权限，不读取日程。", embedded: true },
  ]],
];

function binary(ctx, provider) {
  const defaults = ctx.companyConfig?.runtimeDefaults || {};
  switch (provider) {
    case "lark": return "lark-cli";
    case "codex": return resolveCodexBinary(defaults.codexBin, ctx.env, { readConfig: false, allowAppxLookup: false });
    case "antigravity-cli": return resolveAntigravityBinary(ctx.env, defaults.antigravityBin);
    case "gemini-cli": return defaults.geminiBin || "gemini";
    default: return defaults.piBin;
  }
}

function failure(error) {
  const text = error.stderr + "\n" + error.stdout;
  if (error.code === "ENOENT" || error.code === 127) return { ...pending("未找到 CLI"), missing: true };
  if (error.killed || error.code === "ABORT_ERR") return pending("操作超时或已取消", "请重新检测后重试。");
  if (/"subtype"\s*:\s*"not_configured"/.test(text)) return { ...pending("未配置", "先配置飞书应用，再授权日历只读权限。"), setup: true };
  if (/quota|usage.limit|rate.limit|\b429\b|resource_exhausted/i.test(text)) return pending("额度不足或限流", "查看额度，等待恢复后重试。");
  if (/insufficient.scope|permission.denied|forbidden|\b403\b|99991672|权限不足/i.test(text)) return pending("权限不足", "请确认账号权限并重新授权。");
  if (/not (logged|signed) in|unauthenticated|invalid.grant|authenticat(?:e|ion).required|\b401\b|auth method|auth type|login required|未登录|登录已失效/i.test(text)) return pending("未登录或登录已失效", "请登录后重试。");
  if (/network|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|timed? out|connection|网络/i.test(text)) return pending("网络连接失败", "请检查服务端网络后重试。");
  return pending("未能验证", "请检查 CLI 版本和登录状态后重试。");
}

async function check(ctx, provider, refresh, verify = false) {
  const env = cliEnv(ctx.env), bin = binary(ctx, provider);
  if (PI_LOGIN_PROVIDERS.has(provider)) {
    const { status, missing } = await checkPiProviderAuth(bin, provider, env);
    if (missing) return failure({ code: "ENOENT" });
    if (status === "ready") return signedIn();
    return status === "unavailable" ? pending("登录状态未知", "请确认已安装正确的 Pi CLI。") :
      pending(status === "invalid" ? "登录已失效" : "未登录");
  }
  const args = { lark: ["auth", "status", "--json", ...(verify ? ["--verify"] : [])], codex: ["login", "status"],
    "antigravity-cli": ["login", "--status"], "gemini-cli": ["--version"] }[provider];
  try {
    const { stdout, stderr } = await (ctx.runCmd || execWorkerFile)(bin, args, {
      env, windowsHide: true, timeout: 6000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    });
    if (provider === "lark") {
      const { identity, identities, verified } = JSON.parse(stdout);
      const user = identities?.user;
      if (identity === "user" && user?.available && user.status !== "needs_refresh") {
        if (!verify) return signedIn();
        return (verified ?? user.verified) === true ? { status: "green", ttlText: "用户登录有效" } : pending("连通验证失败", "请检查网络或重新登录。");
      }
      return pending(identity === "bot" ? "仅机器人 · 用户未登录" : "用户未登录");
    }
    if (provider === "gemini-cli") return pending(/\d+\.\d+/.test(stdout) ? "已安装 · 待试问" : "版本未知", "首次登录请在终端输入 /auth。");
    if (provider === "antigravity-cli") return signedIn(); // agy login --status uses the exit code.
    if (!/^Logged in\b/im.test(stderr + "\n" + stdout)) return pending("登录状态未知");
    const quota = await Promise.race([ctx.codexQuota?.(refresh), delay(1000, null, { ref: false })]).catch(() => null);
    const windows = (quota?.windows || []).filter(w => !w.resetTime || Date.parse(w.resetTime) > Date.now());
    const detail = windows.map(w => `${w.windowMinutes % 60 ? w.windowMinutes + " 分钟" : w.windowMinutes / 60 + "h"} 剩余 ${w.remainingPct}%`);
    if (quota?.credits != null) detail.push("Credits " + quota.credits);
    return { ...signedIn(), quota: detail.join(" · "), sampledAt: quota?.sampledAt };
  } catch (error) {
    if (provider === "antigravity-cli" && error.code === 1) return pending("未登录");
    return failure(error);
  }
}

function trialCommand(ctx, provider, env, model) {
  const bin = binary(ctx, provider);
  switch (provider) {
    case "lark": return [bin, ["calendar", "calendars", "list", "--as", "user", "--page-size", "50",
      "--jq", "(.data.calendar_list // .calendar_list) | arrays | length"]];
    case "codex": return [bin, ["exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--json",
      "-s", "read-only", "-c", "features.shell_tool=false", "-c", "project_doc_max_bytes=0", question]];
    case "antigravity-cli": return [bin, ["--mode", "plan", "--sandbox", "--disable-slash-commands", "--output-format", "stream-json", "-p", question]];
    case "gemini-cli": return [bin, ["-e", "none", "--allowed-mcp-server-names", "none", "--approval-mode", "default", "--output-format", "json", "-p", question]];
    default: return piCommand(bin, ["--no-session", "--no-tools", "--no-extensions", "--no-mcp", "--no-skills",
      "--no-context-files", "--no-prompt-templates", "--no-approve", "--provider", provider, "--model", model || piDefaultModel(provider), "-p", question], env);
  }
}

function projectAnswer(provider, stdout) {
  if (provider === "gemini-cli") {
    const result = JSON.parse(stdout);
    if (!result.error) return result.response;
  } else if (provider === "codex" || provider === "antigravity-cli") {
    const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    const last = events.at(-1);
    if (provider === "codex" && last?.type === "turn.completed") {
      return events.findLast(e => e.type === "item.completed" && e.item?.type === "agent_message")?.item.text;
    }
    if (provider === "antigravity-cli" && last?.event === "result" && last.result?.status === "SUCCESS") return last.result.response;
  } else return stdout;
}

export async function runPluginAction(ctx, option, action, body, invalidate) {
  const { provider, embedded } = option;
  const env = cliEnv(ctx.env);
  if (embedded && ["start_login", "cancel_login"].includes(action)) {
    const args = provider === "lark" ? ["auth", "login", "--scope", scope] : ["login", "--device-auth"];
    return runCliLogin(ctx, provider, action, body, invalidate,
      { bin: binary(ctx, provider), args, env, verify: async () => (await check(ctx, provider))?.signedIn });
  }
  if (provider === "lark" && action === "verify_connection") {
    const result = await check(ctx, provider, false, true);
    return { ok: true, status: 200, data: { ...result, probedAt: new Date().toISOString() } };
  }
  if (action !== "try") return fail(403, "该插件不支持此操作");
  if (body?.confirm !== true || Object.keys(body).some(k => !["action", "provider", "confirm", "model"].includes(k))) return fail(400, "请确认本次固定试用");
  if (body.model !== undefined && (!PI_LOGIN_PROVIDERS.has(provider) ||
      !hasPiModel(getRuntimeCatalog(ctx.companyConfig, env).runtimes.pi.models, provider, body.model))) return fail(400, "请选择该账号的模型");
  if (ctx.signal?.aborted) return fail(409, "已取消本次验证");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "plugin-"));
  let result;
  try {
    const request = (ctx.runCmd || execWorkerFile)(...trialCommand(ctx, provider, env, body.model), {
      cwd, env, signal: ctx.signal, windowsHide: true, timeout: 90_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
    });
    request.child?.stdin?.end();
    const output = await request;
    const answer = projectAnswer(provider, output.stdout)?.trim();
    // Return only the count or the model's short numeric answer. Discard all other CLI output.
    if (!/^\d{1,4}$/.test(answer) || (provider === "lark" && Number(answer) > 50)) result = failure(output);
    else if (provider !== "lark" && answer !== "42") result = { ...pending("回答不符", "请重新试问。"), answer };
    else result = { status: "green", ttlText: provider === "lark" ? "试读成功" : "试问成功", answer };
  } catch (error) { result = failure(error); }
  finally { await rm(cwd, { recursive: true, force: true }); }
  return { ok: true, status: 200, data: { ...result, provider, probedAt: new Date().toISOString() } };
}

export function addPlugins(entries, control) {
  const legacy = entries.legacy = new Map(entries);
  const grouped = new Set();
  entries.clear();
  for (const [id, name, variants] of plugins) {
    let protectedGroup = false;
    const options = variants.map(variant => {
      const { provider } = variant;
      const aliases = [...legacy.values()].filter(s => s.id === id ||
        (id === "pi" && (s.id === "pi-" + provider || (s.probe?.type === "pi_auth" && s.probe.provider === provider))) ||
        (id === "gemini" && s.id === provider) || (id === "agy" && [provider, "antigravity"].includes(s.id)));
      for (const alias of aliases) {
        grouped.add(alias.id);
        alias.groupId = id;
        protectedGroup ||= alias.protected;
      }
      const readonly = aliases.some(s => control(s) !== "green_pi_login" || s.probe.provider !== provider);
      return { ...variant, readonly, legacyPi: id === "pi" && aliases.length > 0, ...(id !== "lark" && { question }) };
    });
    entries.set(id, {
      id, name, protected: protectedGroup, category: id === "lark" ? "local_tool" : "runtime",
      option: provider => options.find(o => o.provider === (provider ?? (options.length === 1 ? options[0].provider : id))),
      async check(ctx, refresh) {
        const choices = await Promise.all(options.map(async o => {
          const result = await check(ctx, o.provider, refresh);
          if (o.legacyPi && !result.signedIn) result.status = "red";
          return { ...o, ...result };
        }));
        if (id === "pi") {
          const count = choices.filter(o => o.signedIn).length;
          return { ...pending(count ? count + " 个账号已登录" : "账号与模型"), options: choices };
        }
        return { status: choices[0].status, ttlText: choices[0].ttlText, options: choices };
      },
    });
  }
  for (const [id, item] of legacy) if (!grouped.has(id)) entries.set(id, item);
}
