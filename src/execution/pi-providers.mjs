import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { selectedModel } from "../shared/model-id.mjs";

const builtins = ["deepseek", "openai", "anthropic", "google"];
const reserved = new Set(["google-ai-ultra", "openai-codex", "gemini-cli-oauth", "google-vertex", "github-copilot", "radius"]);
const protocols = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];
const thinkingLevelKeys = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, fields) => object(value) && Object.keys(value).every(key => fields.includes(key));
const validProvider = id => typeof id === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(id) && !(id in Object.prototype) && id !== "prototype";
const literal = key => typeof key === "string" && /^[A-Za-z0-9._~+/=-]{1,4096}$/.test(key);
const label = name => typeof name === "string" && name.length <= 120 && !/[\x00-\x1f<>]/.test(name);
const modelId = id => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,159}$/.test(id) &&
  !id.includes("..") && selectedModel(id) === id;

export class PiConfigError extends Error {}
function requireValue(ok, message) {
  if (!ok) throw new PiConfigError(message);
}

function piAgentDir(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const dir = (env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent")).replace(/^~(?=\/|$)/, () => home);
  requireValue(path.isAbsolute(dir) && !dir.split(/[/\\]/).includes(".."), "Pi 目录必须是绝对路径");
  return path.resolve(dir);
}

function checkDirectory(dir, create = false) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) {
    if (!create) return false;
    checkDirectory(path.dirname(dir), true);
    fs.mkdirSync(dir, { mode: 0o700 });
  } else {
    requireValue(stat.isDirectory() && fs.realpathSync(dir) === dir, "Pi 目录不能使用符号链接");
  }
  return true;
}

function read(dir, name) {
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return {};
  requireValue(stat.isFile() && stat.nlink === 1 && stat.size <= 2 * 1024 * 1024 &&
    (!process.getuid || stat.uid === process.getuid()), "Pi 配置文件类型、归属或大小异常");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    let data;
    try { data = JSON.parse(fs.readFileSync(fd, "utf8").replace(/^\uFEFF/, "")); }
    catch { throw new Error("无法读取 Pi 配置"); }
    requireValue(object(data) && (name !== "models.json" || data.providers === undefined || object(data.providers)),
      "Pi 配置格式异常，已停止写入");
    return data;
  } finally { fs.closeSync(fd); }
}

function checkWritableDirectory(dir, create = true) {
  requireValue(checkDirectory(dir, create), "尚未接入 Pi，请先登录账号或保存 API Key。");
  const stat = fs.statSync(dir);
  requireValue(!process.getuid || (stat.uid === process.getuid() && !(stat.mode & 0o022)), "Pi 目录的归属或权限不安全");
}

// A single operation touches one file. Use the same lock directory as Pi's auth store.
function update(dir, name, mutate) {
  checkWritableDirectory(dir);
  const file = path.join(dir, name), lock = file + ".lock", tmp = file + "." + randomUUID();
  fs.mkdirSync(lock, { mode: 0o700 });
  try {
    const data = read(dir, name);
    mutate(data);
    const value = JSON.stringify(data, null, 2) + "\n";
    requireValue(Buffer.byteLength(value) <= 2 * 1024 * 1024, "Pi 配置过大");
    fs.writeFileSync(tmp, value, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmdirSync(lock);
  }
}

function endpoint(raw) {
  if (typeof raw !== "string" || raw.length > 512 || raw.includes("..") ||
      !/^https?:\/\/[a-zA-Z0-9\[\]][a-zA-Z0-9._~:/\[\]-]*$/.test(raw) || !URL.canParse(raw)) return "";
  const url = new URL(raw);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return "";
  return url.href.replace(/\/+$/, "");
}

function normalizeThinkingLevelMap(raw) {
  if (raw === undefined) return undefined;
  requireValue(object(raw), "thinkingLevelMap 必须是对象");
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    requireValue(thinkingLevelKeys.includes(key), `thinkingLevelMap 不支持档位 "${key}"`);
    requireValue(
      value === null || (typeof value === "string" && value.length > 0 && value.length <= 32 && !/[\x00-\x1f<>]/.test(value)),
      `thinkingLevelMap.${key} 必须是短字符串或 null`,
    );
    out[key] = value;
  }
  return out;
}

function model(m) {
  requireValue(only(m, ["id", "name", "reasoning", "contextWindow", "maxTokens", "thinkingLevelMap"]) && modelId(m.id) &&
    label(m.name ?? "") && typeof (m.reasoning ?? false) === "boolean", "请检查模型 ID、显示名和推理选项");
  const { contextWindow = 128000, maxTokens = 16384 } = m;
  requireValue(Number.isSafeInteger(contextWindow) && Number.isSafeInteger(maxTokens) &&
    contextWindow <= 100000000 && maxTokens > 0 && maxTokens <= contextWindow, "请填写正整数，输出上限不能超过上下文");
  const out = { id: m.id, name: m.name?.trim() || m.id, reasoning: m.reasoning ?? false, contextWindow, maxTokens };
  const thinkingLevelMap = normalizeThinkingLevelMap(m.thinkingLevelMap);
  if (thinkingLevelMap) out.thinkingLevelMap = thinkingLevelMap;
  return out;
}

function custom(spec) {
  const baseUrl = endpoint(spec.baseUrl);
  requireValue(baseUrl, "Base URL 需使用 HTTPS 或本机 HTTP，不能包含凭据、参数或片段");
  requireValue(protocols.includes(spec.api), "请选择支持的协议");
  requireValue(Array.isArray(spec.models) && spec.models.length > 0 && spec.models.length <= 100, "请填写 1 至 100 个模型");
  const models = spec.models.map(model);
  requireValue(new Set(models.map(m => m.id)).size === models.length, "同一 Provider 下的模型 ID 不能重复");
  return { api: spec.api, baseUrl, models };
}

function containsKey({ baseUrl, models }, key) {
  return baseUrl.includes(key) || models.some(m =>
    m.id.includes(key) || m.name.includes(key) ||
    Object.values(m.thinkingLevelMap || {}).some(v => typeof v === "string" && v.includes(key)));
}

// Existing OAuth, command-backed credentials and advanced configurations belong to Pi.
function describe(provider, auth, spec) {
  const builtin = builtins.includes(provider);
  const info = { provider, builtin, configured: false, readonly: true };
  if (builtin) {
    if (auth && (!only(auth, ["type", "key"]) || auth.type !== "api_key" || !literal(auth.key))) return info;
    if (spec && (!only(spec, ["baseUrl"]) || !endpoint(spec.baseUrl) || (auth && spec.baseUrl.includes(auth.key)))) return info;
    return { ...info, readonly: false, configured: Boolean(auth), baseUrl: spec?.baseUrl };
  }
  if (auth || !only(spec, ["baseUrl", "api", "apiKey", "models"]) || !literal(spec.apiKey)) return info;
  try {
    const fields = custom(spec);
    if (containsKey(fields, spec.apiKey)) return info;
    return { ...info, ...fields, readonly: false, configured: true };
  } catch { return info; }
}

export function listPiProviders(env) {
  const dir = piAgentDir(env);
  checkDirectory(dir);
  const auth = read(dir, "auth.json"), specs = read(dir, "models.json").providers || {};
  const providers = [...new Set([...builtins, ...Object.keys(specs), ...Object.keys(auth)])]
    .filter(id => validProvider(id) && !reserved.has(id))
    .map(id => describe(id, auth[id], specs[id]));
  return { providers, protocols };
}

export const hasPiModel = (models, provider, id) => validProvider(provider) && modelId(id) &&
  models.some(m => m.provider === provider && m.id === id && !m.legacy);

// Pi stores its default as a pair. Only project a pair from the public catalog.
export function piDefaults(env, models) {
  const dir = piAgentDir(env);
  if (!checkDirectory(dir)) return;
  const { defaultProvider, defaultModel } = read(dir, "settings.json");
  if (hasPiModel(models, defaultProvider, defaultModel)) {
    return { defaultProvider, defaultModel };
  }
}

export async function savePiDefault(env, body, models, startupModel) {
  const { provider, model } = body;
  requireValue(only(body, ["action", "provider", "model"]) && hasPiModel(models, provider, model), "请选择该服务商目录中的可用模型");

  // Let Pi resolve the candidate without explicit model flags or a temporary change to live settings.
  const dir = piAgentDir(env);
  checkWritableDirectory(dir, false);
  const snapshot = (settings = read(dir, "settings.json")) => ({
    "settings.json": settings, "auth.json": read(dir, "auth.json"),
    "models.json": read(dir, "models.json"), "models-store.json": read(dir, "models-store.json"),
  });
  const files = snapshot();
  requireValue(files["auth.json"][provider] || files["models.json"].providers?.[provider]?.apiKey,
    "此服务商尚未接入。请先登录账号或保存并检查 API Key。原默认设置未变。");
  const pair = { defaultProvider: provider, defaultModel: model };
  const scratch = fs.mkdtempSync(path.join(dir, ".pi-credentials-"));
  try {
    for (const [name, value] of Object.entries(files)) {
      const candidate = name === "settings.json" ? { ...value, ...pair } : value;
      fs.writeFileSync(path.join(scratch, name), JSON.stringify(candidate), { flag: "wx", mode: 0o600 });
    }
    const selected = await startupModel(scratch);
    requireValue(selected !== undefined, "无法确认 Pi 的启动模型。请检查本机 Pi 版本和配置后重试，原默认设置未变。");
    requireValue(selected?.provider === provider && selected.id === model,
      "本机 Pi 启动时未选中此模型。请核对 Pi 模型目录和登录状态，或换一个模型。原默认设置未变。");
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }

  update(dir, "settings.json", data => {
    requireValue(isDeepStrictEqual(files, snapshot(data)), "检查期间 Pi 配置已变化，请刷新后重试。");
    Object.assign(data, pair);
  });
}

export function savePiProvider(env, body) {
  const { action, provider, apiKey } = body || {};
  const builtin = builtins.includes(provider);
  requireValue(validProvider(provider) && !reserved.has(provider), "请填写有效的 Provider ID，不能使用 OAuth 保留名");
  const fields = ["action", "provider"];
  if (action === "save") fields.push("apiKey", ...(builtin ? [] : ["api", "baseUrl", "models"]));
  requireValue(["save", "delete", "check"].includes(action) && only(body, fields), "不支持的操作或字段");
  const dir = piAgentDir(env);
  const current = listPiProviders(env).providers.find(p => p.provider === provider);
  requireValue(!current?.readonly, "已有外部配置或 OAuth，请保留原配置并换用其他 ID");
  if (action !== "save") requireValue(current?.configured, "此 Provider 尚未保存 API Key");
  if (action === "check") return;
  if (action === "save") {
    const reuse = current?.configured && (apiKey === undefined || apiKey === "");
    requireValue(literal(apiKey) || reuse, "请输入有效的 API Key，不支持命令或变量");
  }

  const settings = read(dir, "settings.json");
  if (provider === settings.defaultProvider && settings.defaultModel) {
    requireValue(action !== "delete" && (builtin || (Array.isArray(body.models) &&
      body.models.some(m => m?.id === settings.defaultModel))), "请先切换 Pi 默认模型，再删除当前模型或凭据");
  }
  if (builtin) {
    update(dir, "auth.json", auth => {
      requireValue(!describe(provider, auth[provider]).readonly, "已有凭据由 Pi 管理");
      if (action === "delete") delete auth[provider];
      else {
        const key = apiKey || auth[provider].key;
        requireValue(!current.baseUrl?.includes(key), "请勿在公开字段中填写 API Key");
        auth[provider] = { type: "api_key", key };
      }
    });
  } else {
    update(dir, "models.json", data => {
      const specs = data.providers ??= {};
      const prior = specs[provider];
      requireValue(!prior || !describe(provider, null, prior).readonly, "已有高级配置，请换用其他 ID");
      if (action === "delete") { delete specs[provider]; return; }
      const fields = custom(body);
      // Preserve existing thinkingLevelMap when an edit omits it so UI saves do not silently strip xhigh/max.
      if (Array.isArray(prior?.models)) {
        const priorMaps = new Map(prior.models
          .filter(pm => modelId(pm?.id) && pm.thinkingLevelMap !== undefined)
          .map(pm => [pm.id, pm.thinkingLevelMap]));
        fields.models = fields.models.map(m => {
          if (m.thinkingLevelMap !== undefined || !m.reasoning) return m;
          const prev = priorMaps.get(m.id);
          if (prev === undefined) return m;
          try {
            return { ...m, thinkingLevelMap: normalizeThinkingLevelMap(prev) };
          } catch {
            return m;
          }
        });
      }
      requireValue(apiKey || fields.baseUrl === endpoint(prior?.baseUrl), "更改 Base URL 需重新输入 API Key");
      const key = apiKey || prior.apiKey;
      requireValue(!provider.includes(key) && !containsKey(fields, key), "请勿在公开字段中填写 API Key");
      specs[provider] = { ...fields, apiKey: key };
    });
  }
}

export function piCatalogModels(env) {
  const dir = piAgentDir(env);
  if (!checkDirectory(dir)) return [];
  const out = [];
  for (const [provider, spec] of Object.entries(read(dir, "models.json").providers || {})) {
    if (!validProvider(provider) || !Array.isArray(spec?.models)) continue;
    for (const m of spec.models) {
      if (!modelId(m?.id)) continue;
      const entry = { provider, id: m.id, label: label(m.name) && m.name || m.id, reasoning: m.reasoning === true };
      for (const key of ["contextWindow", "maxTokens"]) if (Number.isSafeInteger(m[key])) entry[key] = m[key];
      const api = m.api || spec.api;
      if (protocols.includes(api)) entry.api = api;
      if (m.thinkingLevelMap !== undefined) {
        try {
          entry.thinkingLevelMap = normalizeThinkingLevelMap(m.thinkingLevelMap);
        } catch { /* Ignore invalid optional thinkingLevelMap in catalog projection. */ }
      }
      const leakedInMap = Object.values(entry.thinkingLevelMap || {}).some(v => typeof v === "string" && spec.apiKey && v.includes(spec.apiKey));
      if (!leakedInMap && (!spec.apiKey || ![provider, entry.id, entry.label].some(s => s.includes(spec.apiKey)))) out.push(entry);
    }
  }
  return out;
}

// Some providers include the submitted key in an error. Scrub before emitting RPC events.
export function piRedactor(env, provider) {
  if (!validProvider(provider) || reserved.has(provider)) return;
  try {
    const dir = piAgentDir(env);
    if (!checkDirectory(dir)) return;
    const auth = read(dir, "auth.json")[provider];
    const key = auth?.type === "api_key" ? auth.key : read(dir, "models.json").providers?.[provider]?.apiKey;
    if (literal(key)) return value => value.replaceAll(key, "[redacted]");
  } catch { /* Leave invalid configuration handling to Pi. */ }
}
