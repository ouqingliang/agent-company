import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { checkPiProviderAuth, piCommand } from "../execution/adapters/pi-adapter.mjs";
import { killProcessTree, spawnWorkerProcess, waitForChildClose } from "../execution/adapters/process-utils.mjs";

export const PI_LOGIN_PROVIDERS = new Set(["google-ai-ultra", "openai-codex"]);
const sessions = new WeakMap();
const reply = data => ({ ok: true, status: 200, data });
const fail = (status, error) => ({ ok: false, status, error });
const stale = () => fail(409, "登录会话已失效，请重新打开登录");
const live = session => session?.child.pid > 0 && session.child.exitCode === null && session.child.signalCode === null;
const shellQuote = arg => "'" + arg.replaceAll("'", "'\\''") + "'";

function terminalPrompt(line, provider) {
  const clean = stripVTControlCharacters(line).trim();
  if (provider === "openai-codex") {
    const device = /^Open (https:\/\/auth\.openai\.com\/codex\/device) and enter code: ([A-Z0-9-]{4,24})$/i.exec(clean);
    return device ? { url: device[1], deviceCode: device[2] } : null;
  }
  try {
    const url = new URL(clean);
    if (url.origin !== "https://accounts.google.com" || url.pathname !== "/o/oauth2/v2/auth" ||
        url.username || url.password || url.hash || [...url.searchParams.keys()].some(k =>
          !["client_id", "redirect_uri", "response_type", "scope", "code_challenge", "code_challenge_method", "state", "nonce"].includes(k))) return null;
    const redirect = new URL(url.searchParams.get("redirect_uri"));
    const state = url.searchParams.get("state");
    if (redirect.protocol !== "http:" || redirect.hostname !== "127.0.0.1" || !redirect.port ||
        redirect.username || redirect.password || redirect.search || redirect.hash || !state ||
        url.searchParams.get("response_type") !== "code" || url.searchParams.get("code_challenge_method") !== "S256") return null;
    return { url: url.href, redirect, state };
  } catch { return null; }
}

function validCallback(prompt, input) {
  if (!prompt?.redirect || typeof input !== "string" || input.length > 4096 || /[\s\x00-\x1f]/.test(input)) return false;
  try {
    const url = new URL(input);
    return url.origin === prompt.redirect.origin && url.pathname === prompt.redirect.pathname &&
      !url.username && !url.password && !url.hash && url.searchParams.get("state") === prompt.state &&
      Boolean(url.searchParams.get("code") || url.searchParams.get("error"));
  } catch { return false; }
}

async function privateAuthFile(agentDir, allowMissing = false) {
  const file = path.join(agentDir, "auth.json");
  try {
    const stat = await fs.lstat(file);
    return stat.isFile() && (stat.mode & 0o777) === 0o600;
  } catch (error) { return allowMissing && error.code === "ENOENT"; }
}

function end(session, status, stop = false) {
  clearTimeout(session.timer);
  session.status = status;
  session.prompt = null;
  if (stop) killProcessTree(session.child);
}

function keepAlive(session) {
  clearTimeout(session.timer);
  // A lost tab or connection cannot leave a login process behind.
  session.timer = setTimeout(() => end(session, "failed", true),
    Math.max(0, Math.min(30_000, session.deadline - Date.now()))).unref();
}

export function disposePiLogin(paths) {
  const session = sessions.get(paths);
  if (session) end(session, "cancelled", true);
  sessions.delete(paths);
}

export function getPiLoginState(ctx, provider, nonce) {
  const session = sessions.get(ctx.paths);
  if (!session || session.provider !== provider || nonce !== session.nonce) return stale();
  if (live(session) && session.status !== "cancelled" && session.status !== "failed") {
    if (Date.now() >= session.deadline) end(session, "failed", true);
    else keepAlive(session);
  }
  const { status, prompt } = session;
  return reply({
    status,
    ...(prompt && { authorizationUrl: prompt.url, deviceCode: prompt.deviceCode, acceptsCallback: Boolean(prompt.redirect) }),
  });
}

export async function runPiLogin(ctx, provider, action, body, invalidate) {
  const session = sessions.get(ctx.paths);
  if (action === "start_pi_login") {
    if (session?.status === "cancelled" || session?.status === "failed") await waitForChildClose(session.child);
    else if (live(session) || session?.status === "checking") return fail(409, "已有 Pi 登录正在进行");
    if (process.platform !== "linux") return fail(501, "内嵌登录需要 Linux 服务器，请使用终端命令");
    const env = { ...process.env, ...ctx.env, NO_COLOR: "1", TERM: "dumb" };
    const userDir = env.HOME || os.homedir();
    const configuredDir = env.PI_CODING_AGENT_DIR || path.join(userDir, ".pi", "agent");
    const agentDir = path.resolve(ctx.paths.codeDir, configuredDir.replace(/^~(?=\/|$)/, () => userDir));
    env.PI_CODING_AGENT_DIR = agentDir;
    if (!await privateAuthFile(agentDir, true)) return fail(403, "Pi auth.json 必须是权限为 0600 的普通文件");
    if (sessions.get(ctx.paths) !== session) return fail(409, "已有 Pi 登录正在进行");
    const bin = ctx.companyConfig?.runtimeDefaults?.piBin;
    const [file, args] = piCommand(bin, ["auth", "login", provider, "--no-browser"], env);
    // Pi requires a TTY. script owns the PTY and forwards termination; there is no transcript.
    const child = spawnWorkerProcess("script", ["-qef", "-E", "never", "-c",
      "exec " + [file, ...args].map(shellQuote).join(" "), "/dev/null"], {
      cwd: ctx.paths.codeDir, env: { ...env, SHELL: "/bin/sh" }, stdio: ["pipe", "pipe", "ignore"],
    });
    const current = { nonce: randomUUID(), provider, child, deadline: Date.now() + 5 * 60_000, status: "starting" };
    sessions.set(ctx.paths, current);
    keepAlive(current);
    let buffer = "";
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8").on("data", chunk => {
      if (current.status !== "starting") return;
      buffer += chunk;
      let eol;
      while ((eol = buffer.indexOf("\n")) !== -1) {
        const prompt = terminalPrompt(buffer.slice(0, eol), provider);
        buffer = buffer.slice(eol + 1);
        if (!prompt) continue;
        buffer = "";
        current.prompt = prompt;
        current.status = "authorizing";
        break;
      }
      if (buffer.length > 8192) buffer = "";
    });
    child.on("error", () => end(current, "failed"));
    child.on("close", async code => {
      if (current.status === "cancelled" || current.status === "failed") return;
      end(current, code === 0 ? "checking" : "failed");
      if (code === 0) {
        const result = await checkPiProviderAuth(bin, provider, env);
        const ready = result.status === "ready" && await privateAuthFile(agentDir);
        if (current.status === "checking") end(current, ready ? "logged_in" : "failed");
      }
      invalidate();
    });
    return reply({ nonce: current.nonce, status: current.status });
  }
  if (action !== "submit_pi_login" && action !== "cancel_pi_login") return fail(400, "不支持的 Pi 登录操作");
  if (!live(session) || session.provider !== provider || body?.nonce !== session.nonce ||
      session.deadline <= Date.now() || !["starting", "authorizing", "verifying"].includes(session.status)) return stale();
  if (action === "cancel_pi_login") {
    end(session, "cancelled", true);
    await waitForChildClose(session.child);
  } else {
    if (session.status !== "authorizing" || !validCallback(session.prompt, body?.callback)) {
      return fail(400, "回调 URL 与本次官方授权不匹配");
    }
    session.status = "verifying";
    session.prompt = null;
    session.child.stdin.write(body.callback + "\n");
  }
  return reply({ status: session.status });
}
