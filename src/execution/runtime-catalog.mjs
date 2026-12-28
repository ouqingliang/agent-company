import { piCatalogModels, piDefaults } from "./pi-providers.mjs";
import { ASTRA, defaultGptModel, getAgyFixedThinking, selectedModel, supportsExplicitThinking } from "../shared/model-id.mjs";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export { getAgyFixedThinking, supportsExplicitThinking };

export const ALL_THINKING_LEVELS = Object.freeze(["off", "low", "medium", "high", "xhigh", "max", "ultra"]);

export const THINKING_LABELS = Object.freeze({
  off: "off (关闭/默认)",
  low: "low (省流)",
  medium: "medium (均衡)",
  high: "high (深度)",
  xhigh: "xhigh (超高推理)",
  max: "max (极限推理)",
  ultra: "ultra (顶配深度)",
});

const AGY_THINKING = ["off", "low", "medium", "high", "xhigh", "max"];
const PI_THINKING = ["off", "low", "medium", "high", "xhigh"];
const GEMINI_THINKING = ["off", "low", "medium", "high"];

const PERMISSION_MODE_META = Object.freeze({
  full: { id: "full", label: "full · 完整读写与命令执行", enforcement: "enforced" },
  "workspace-write": { id: "workspace-write", label: "workspace-write · 仅工作区写入沙箱", enforcement: "enforced" },
  "read-only": { id: "read-only", label: "read-only · 只读模式（禁止修改与执行写操作）", enforcement: "enforced" },
  custom: { id: "custom", label: "custom · 按 allowedTools 白名单限制工具", enforcement: "enforced" },
});

const modesFromIds = (ids) => ids.map((id) => PERMISSION_MODE_META[id] || { id, label: id, enforcement: "enforced" });
const PI_MODES = modesFromIds(["full", "read-only", "custom"]);

const FALLBACK_CODEX_MODELS = [
  { id: ASTRA, label: "GPT-6.3-Astra", defaultThinking: "high", supportedThinking: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", defaultThinking: "low", supportedThinking: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { id: "gpt-6-luna", label: "GPT-6-Luna", defaultThinking: "low", supportedThinking: ["low", "medium", "high", "xhigh", "max"] },
];

const inferAgyDefaultThinking = (modelId) =>
  /orchestrator/i.test(String(modelId || "")) ? "off" : getAgyFixedThinking(modelId) || "high";

const inferAgySupportedThinking = (modelId) => {
  if (/^gemini-pro-orchestrator/i.test(String(modelId || "").trim())) return ["off"];
  const fixed = getAgyFixedThinking(modelId);
  return fixed ? ["off", fixed] : AGY_THINKING;
};

// Aligned with real `agy models` output (2026-12-25, 23 models).
export const FALLBACK_AGY_MODELS = [
  ["gemini-4-neon-high", "Gemini Neon (High)"],
  ["gemini-4-neon-xhigh", "Gemini Neon (XHigh)"],
  ["gemini-4-neon-medium", "Gemini Neon (Medium)"],
  ["gemini-4-neon-low", "Gemini Neon (Low)"],
  ["gemini-4-carbon-medium", "Gemini Carbon (Medium)"],
  ["gemini-4-carbon-high", "Gemini Carbon (High)"],
  ["gemini-4-carbon-low", "Gemini Carbon (Low)"],
  ["gemini-helium-high", "Gemini Helium (High)"],
  ["gemini-helium-xhigh", "Gemini Helium (XHigh)"],
  ["gemini-helium-medium", "Gemini Helium (Medium)"],
  ["gemini-helium-low", "Gemini Helium (Low)"],
  ["gemini-4-hydrogen-high", "Gemini Hydrogen (High)"],
  ["gemini-4-hydrogen-xhigh", "Gemini Hydrogen (XHigh)"],
  ["gemini-4-hydrogen-medium", "Gemini Hydrogen (Medium)"],
  ["gemini-4-hydrogen-low", "Gemini Hydrogen (Low)"],
  ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)"],
  ["gemini-pro-orchestrator", "Orchestrator (Carbon)"],
  ["claude-opus-5-5-low", "Claude Opus 5.5 (Low)"],
  ["claude-opus-5-5-medium", "Claude Opus 5.5 (Medium)"],
  ["claude-opus-5-5-high", "Claude Opus 5.5 (High)"],
  ["claude-sonnet-5-5-low", "Claude Sonnet 5.5 (Low)"],
  ["claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium)"],
  ["claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"],
].map(([id, label]) => ({
  id,
  label,
  defaultThinking: inferAgyDefaultThinking(id),
  supportedThinking: inferAgySupportedThinking(id),
}));

const AGY_CACHE_TTL_MS = 5 * 60 * 1000;
export const AGY_MODELS_TIMEOUT_MS = 10_000;
let agyModelsCache = { ts: 0, bin: null, models: null };
let agyRefreshInFlight = null;

export function resetRuntimeCatalogCache() {
  agyModelsCache = { ts: 0, bin: null, models: null };
  agyRefreshInFlight = null;
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function resolveCodexHome(env = process.env) {
  return env?.CODEX_HOME || path.join(env?.USERPROFILE || os.homedir(), ".codex");
}

function resolveAgyBin(companyConfig = {}, env = process.env) {
  if (companyConfig?.runtimeDefaults?.antigravityBin) return companyConfig.runtimeDefaults.antigravityBin;
  const localAppData = env?.LOCALAPPDATA || process.env.LOCALAPPDATA;
  const winBin = localAppData && path.join(localAppData, "agy", "bin", "agy.exe");
  return winBin && fs.existsSync(winBin) ? winBin : "agy";
}

function loadCodexModels(env = process.env) {
  const raw = readJsonSafe(path.join(resolveCodexHome(env), "models_cache.json"));
  const models = (Array.isArray(raw?.models) ? raw.models : [])
    .filter((m) => m && typeof m.slug === "string" && m.slug.trim() && selectedModel(m.slug) === m.slug && m.visibility !== "hide")
    .map((m) => {
      const levels = Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.map((x) => String(x?.effort || "").trim()).filter((x) => ALL_THINKING_LEVELS.includes(x))
        : [];
      const supportedThinking = levels.length ? [...new Set(levels)] : ["low", "medium", "high", "xhigh", "max"];
      return {
        id: m.slug.trim(),
        label: m.display_name || m.slug.trim(),
        defaultThinking: supportedThinking.includes(m.default_reasoning_level) ? m.default_reasoning_level : supportedThinking[0],
        supportedThinking,
      };
    });
  if (!models.length) return FALLBACK_CODEX_MODELS;
  if (!models.some(m => m.id === ASTRA)) models.push(FALLBACK_CODEX_MODELS[0]);
  return models;
}

export function parseAgyModelsOutput(stdout = "") {
  const models = [];
  const seen = new Set();
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^(?:fetching\b|error:)/i.test(line)) continue;
    const parts = line.split(/\t+|\s{2,}/).map((s) => s.trim()).filter(Boolean);
    const id = parts[0];
    if (!id || selectedModel(id) !== id || !/^[a-z0-9._-]+$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: parts[1] || id,
      defaultThinking: inferAgyDefaultThinking(id),
      supportedThinking: inferAgySupportedThinking(id),
    });
  }
  return models;
}

export function refreshAntigravityModelsAsync(companyConfig = {}, env = process.env) {
  const bin = resolveAgyBin(companyConfig, env);
  if (agyModelsCache.models && agyModelsCache.bin === bin && Date.now() - agyModelsCache.ts < AGY_CACHE_TTL_MS) {
    return Promise.resolve({ source: "agy-cli-cache", models: agyModelsCache.models });
  }
  if (agyRefreshInFlight) return agyRefreshInFlight;
  agyRefreshInFlight = new Promise((resolve) => {
    execFile(bin, ["models"], { encoding: "utf8", env: { ...process.env, ...(env || {}) }, windowsHide: true, timeout: AGY_MODELS_TIMEOUT_MS }, (err, stdout) => {
      agyRefreshInFlight = null;
      const parsed = !err && stdout ? parseAgyModelsOutput(stdout) : [];
      if (parsed.length > 0) {
        agyModelsCache = { ts: Date.now(), bin, models: parsed };
        return resolve({ source: "agy-cli", models: parsed });
      }
      resolve({ source: agyModelsCache.models ? "agy-cli-stale-cache" : "fallback", models: agyModelsCache.models || FALLBACK_AGY_MODELS });
    });
  });
  return agyRefreshInFlight;
}

function loadAntigravityModels(companyConfig = {}, env = process.env, { backgroundRefresh = false } = {}) {
  const bin = resolveAgyBin(companyConfig, env);
  if (agyModelsCache.models && agyModelsCache.bin === bin && Date.now() - agyModelsCache.ts < AGY_CACHE_TTL_MS) {
    return agyModelsCache.models;
  }
  if (backgroundRefresh) refreshAntigravityModelsAsync(companyConfig, env);
  return agyModelsCache.models || FALLBACK_AGY_MODELS;
}

function loadPiCatalog(codexModels, env) {
  const withProvider = (provider, models) => models.map(model => ({
    ...model, provider, supportedThinking: PI_THINKING,
  }));
  const withIds = (provider, ids) => withProvider(provider, ids.map(id => ({ id, label: id, defaultThinking: "low" })));
  const ultra = withIds("google-ai-ultra", ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"]);
  const codex = withProvider("openai-codex", codexModels);
  const apiModels = withIds("google", ["gemini-3.8-flash", "gemini-4-neon", "gemini-4-hydrogen"]);
  const openai = withIds("openai", ["gpt-6.1-terra", "gpt-6-luna", ASTRA]);
  for (const model of openai) {
    if (model.id === ASTRA) model.legacy = true;
    else Object.assign(model, { api: "openai-responses", reasoning: true, contextWindow: 272000, maxTokens: 128000, supportedThinking: [...PI_THINKING, "max"] });
  }
  const vertex = withProvider("google-vertex", apiModels);
  for (const model of [...apiModels, ...ultra]) {
    const extended = ["gemini-4-neon", "gemini-4-hydrogen"].includes(model.id);
    Object.assign(model, { api: model.provider === "google" ? "google-generative-ai" : "google-interactions",
      reasoning: true, contextWindow: 1048576, maxTokens: 65536, supportedThinking: extended ? PI_THINKING : GEMINI_THINKING });
  }
  const builtins = [...codex, ...ultra, ...openai,
    ...apiModels, ...vertex];
  const key = model => JSON.stringify([model.provider, model.id]);
  const models = new Map(builtins.map(model => [key(model), model]));
  // Common API-key models from the bundled Pi catalog. Provider + model ID is the identity.
  const providers = new Set([...builtins.map(m => m.provider), "anthropic", "deepseek"]);
  const extra = [
    { provider: "deepseek", id: "deepseek-flash", label: "DeepSeek V4.1 Flash", api: "openai-completions",
      reasoning: true, contextWindow: 1000000, maxTokens: 384000, supportedThinking: ["off", "low", "high", "max"] },
    { provider: "deepseek", id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", api: "openai-completions",
      reasoning: true, contextWindow: 1000000, maxTokens: 384000, supportedThinking: ["off", "high", "max"] },
    ...["claude-sonnet-5-5", "claude-opus-5-5"].map(id => ({ provider: "anthropic", id, label: id, api: "anthropic-messages",
      reasoning: true, contextWindow: 1000000, maxTokens: 128000, supportedThinking: [...PI_THINKING, "max"] })),
  ];
  try { extra.push(...piCatalogModels(env)); } catch { /* Invalid private config must not block startup. */ }
  const inferPiSupportedThinking = (model) => {
    if (!model.reasoning) return ["off"];
    const map = model.thinkingLevelMap;
    if (!map || typeof map !== "object") return ["off", "low", "medium", "high"];
    return ALL_THINKING_LEVELS.filter((level) => {
      if (level === "ultra") return false;
      const mapped = map[level];
      if (mapped === null) return false;
      if (level === "xhigh" || level === "max") return mapped !== undefined;
      return true;
    });
  };
  for (const model of extra) {
    providers.add(model.provider);
    const levels = inferPiSupportedThinking(model);
    models.set(key(model), { defaultThinking: "off", supportedThinking: levels, ...model });
  }
  const catalog = { providers: [...providers], models: [...models.values()] };
  try { catalog.defaults = piDefaults(env, catalog.models); } catch { /* Keep serving models if settings are invalid. */ }
  return catalog;
}

export function getRuntimeCatalog(companyConfig = {}, env = process.env, { probeLiveCli = false, backgroundRefresh = false } = {}) {
  const codexModels = loadCodexModels(env);
  const agyModels = loadAntigravityModels(companyConfig, env, { backgroundRefresh: backgroundRefresh || probeLiveCli });
  const piLoaded = loadPiCatalog(codexModels, env);
  const codexThinkingUnion = [...new Set(["off", ...codexModels.flatMap((m) => m.supportedThinking || [])])];

  const runtimes = {
    codex: {
      id: "codex",
      primary: true,
      label: "codex (本地 Codex CLI)",
      usesProvider: false,
      defaultProvider: "openai-codex",
      providers: ["openai-codex"],
      defaultModel: defaultGptModel(codexModels[0].id),
      defaultThinking: "medium",
      models: codexModels,
      supportedThinking: codexThinkingUnion,
      defaultPermissionMode: "full",
      permissionModes: modesFromIds(["full", "workspace-write", "read-only"]),
    },
    "antigravity-cli": {
      id: "antigravity-cli",
      primary: true,
      label: "antigravity-cli (Google Antigravity CLI)",
      usesProvider: false,
      defaultProvider: "google",
      providers: ["google"],
      defaultModel: "gemini-4-neon-high",
      defaultThinking: "high",
      models: agyModels,
      supportedThinking: AGY_THINKING,
      defaultPermissionMode: "full",
      permissionModes: modesFromIds(["full", "read-only"]),
    },
    pi: {
      id: "pi",
      primary: true,
      label: "pi (Pi RPC · 通用/自定义 Provider)",
      usesProvider: true,
      defaultProvider: "openai-codex",
      providers: piLoaded.providers,
      defaultModel: ASTRA,
      hasSavedDefault: Boolean(piLoaded.defaults),
      ...piLoaded.defaults,
      defaultThinking: "off",
      models: piLoaded.models,
      supportedThinking: [...PI_THINKING, "max"],
      defaultPermissionMode: "full",
      permissionModes: PI_MODES,
    },
    "pi-gemini": {
      id: "pi-gemini",
      label: "pi-gemini (历史别名 · Google AI Ultra)",
      usesProvider: true,
      defaultProvider: "google-ai-ultra",
      providers: ["google-ai-ultra", "google", "google-vertex"],
      defaultModel: "gemini-4-hydrogen",
      defaultThinking: "low",
      models: piLoaded.models.filter(m => ["google-ai-ultra", "google", "google-vertex"].includes(m.provider)),
      supportedThinking: PI_THINKING,
      defaultPermissionMode: "full",
      permissionModes: PI_MODES,
    },
    "pi-codex": {
      id: "pi-codex",
      label: "pi-codex (历史别名 · Codex OAuth)",
      usesProvider: true,
      defaultProvider: "openai-codex",
      providers: ["openai-codex"],
      defaultModel: ASTRA,
      defaultThinking: "low",
      models: piLoaded.models.filter(m => m.provider === "openai-codex"),
      supportedThinking: PI_THINKING,
      defaultPermissionMode: "full",
      permissionModes: PI_MODES,
    },
    "gemini-cli": {
      id: "gemini-cli",
      label: "gemini-cli (官方 Gemini CLI OAuth)",
      usesProvider: false,
      defaultProvider: "google",
      providers: ["google"],
      defaultModel: "gemini-3.1-pro",
      defaultThinking: "off",
      models: [
        { id: "gemini-3.1-pro", label: "Gemini 3.1 Pro", defaultThinking: "off", supportedThinking: GEMINI_THINKING },
        { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", defaultThinking: "off", supportedThinking: GEMINI_THINKING },
      ],
      supportedThinking: GEMINI_THINKING,
      defaultPermissionMode: "full",
      permissionModes: modesFromIds(["full", "read-only"]),
    },
    mock: {
      id: "mock",
      label: "mock (离线测试模拟)",
      usesProvider: false,
      defaultProvider: "mock",
      providers: ["mock"],
      defaultModel: "mock-1",
      defaultThinking: "low",
      models: [
        { id: "mock-1", label: "Mock Default", defaultThinking: "low", supportedThinking: [...ALL_THINKING_LEVELS] },
        { id: "mock-fast", label: "Mock Fast", defaultThinking: "low", supportedThinking: [...ALL_THINKING_LEVELS] },
      ],
      supportedThinking: [...ALL_THINKING_LEVELS],
      defaultPermissionMode: "full",
      permissionModes: modesFromIds(["full", "workspace-write", "read-only", "custom"]),
    },
  };

  const presets = [
    { label: "Antigravity · Orchestrator (Neon)", runtime: "antigravity-cli", provider: "google", model: "gemini-pro-orchestrator-neon", thinking: "off" },
    { label: "Antigravity · Neon XHigh", runtime: "antigravity-cli", provider: "google", model: "gemini-4-neon-xhigh", thinking: "xhigh" },
    { label: "Antigravity · Neon High", runtime: "antigravity-cli", provider: "google", model: "gemini-4-neon-high", thinking: "high" },
    { label: "Codex · GPT-6.3 Astra (XHigh)", runtime: "codex", provider: "openai-codex", model: ASTRA, thinking: "xhigh" },
    { label: "Codex · GPT-6.3 Astra (High)", runtime: "codex", provider: "openai-codex", model: ASTRA, thinking: "high" },
    { label: "Codex · GPT-6.3 Astra (Low)", runtime: "codex", provider: "openai-codex", model: ASTRA, thinking: "low" },
    { label: "Pi · Gemini 4 Hydrogen", runtime: "pi", provider: "google-ai-ultra", model: "gemini-4-hydrogen", thinking: "low" },
  ];

  return {
    generatedAt: new Date().toISOString(),
    thinkingLevels: [...ALL_THINKING_LEVELS],
    thinkingLabels: THINKING_LABELS,
    runtimes,
    presets,
  };
}

export function validateRoleRuntimeConfig(spec, catalog) {
  const errors = [];
  const runtimeId = String(spec?.runtime || "codex").trim();
  const rt = catalog?.runtimes?.[runtimeId];
  if (!rt) {
    return {
      ok: false,
      errors: [`不支持的执行引擎 runtime="${runtimeId}"（合法值：${Object.keys(catalog?.runtimes || {}).join(", ")}）`],
    };
  }
  const permMode = String(spec?.guardrails?.permissionMode || rt.defaultPermissionMode || "full").trim();
  const allowedModes = (rt.permissionModes || []).map((m) => m.id);
  if (!allowedModes.includes(permMode)) {
    errors.push(`引擎 "${runtimeId}" 不支持 permissionMode="${permMode}"（仅支持：${allowedModes.join(", ")}）`);
  }
  const thinking =
    spec?.thinking !== undefined && spec?.thinking !== null && String(spec.thinking).trim() !== ""
      ? String(spec.thinking).trim()
      : rt.defaultThinking;
  const allowedThinking = rt.supportedThinking || ALL_THINKING_LEVELS;
  if (thinking && !allowedThinking.includes(thinking)) {
    errors.push(`引擎 "${runtimeId}" 不支持推理档位 thinking="${thinking}"（仅支持：${allowedThinking.join(", ")}）`);
  }
  const modelId = typeof spec?.model === "string" ? spec.model.trim() : "";
  const fixedAgyThinking = runtimeId === "antigravity-cli" ? getAgyFixedThinking(modelId) : null;
  if (fixedAgyThinking && thinking && thinking !== "off" && thinking !== fixedAgyThinking) {
    errors.push(`引擎 "antigravity-cli" 模型 "${modelId}" 仅支持匹配档位 thinking="${fixedAgyThinking}" 或 "off"（收到 "${thinking}"）`);
  }
  if (spec?.model !== undefined && (typeof spec.model !== "string" || !spec.model.trim())) {
    errors.push(typeof spec.model !== "string" ? "model 必须为字符串" : "model 不能为空字符串");
  }
  if (spec?.triggers !== undefined && !Array.isArray(spec.triggers)) {
    errors.push("triggers 必须为数组");
  }
  return { ok: errors.length === 0, errors };
}
