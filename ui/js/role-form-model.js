import { ASTRA, defaultGptModel, selectedModel } from "../../src/shared/model-id.mjs";

const DEFAULT_THINKING_LABELS = {
  off: "off (关闭/默认)",
  low: "low (省流)",
  medium: "medium (均衡)",
  high: "high (深度)",
  xhigh: "xhigh (超高推理)",
  max: "max (极限推理)",
  ultra: "ultra (顶配深度)",
};

const ALL_LEVEL_ORDER = ["off", "low", "medium", "high", "xhigh", "max", "ultra"];
const PERM_FULL = { id: "full", label: "full · 完整读写与命令执行" };
const PERM_RO = { id: "read-only", label: "read-only · 只读模式" };

export const FALLBACK_RUNTIME_CATALOG = {
  thinkingLabels: DEFAULT_THINKING_LABELS,
  presets: [],
  runtimes: {
    codex: {
      id: "codex",
      primary: true,
      label: "codex (本地 Codex CLI)",
      usesProvider: false,
      defaultProvider: "openai-codex",
      providers: ["openai-codex"],
      defaultModel: ASTRA,
      defaultThinking: "high",
      models: [{ id: ASTRA, label: "GPT-6.3-Astra" }],
      supportedThinking: ALL_LEVEL_ORDER,
      defaultPermissionMode: "full",
      permissionModes: [PERM_FULL, { id: "workspace-write", label: "workspace-write · 仅工作区写入沙箱" }, PERM_RO],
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
      models: [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }],
      supportedThinking: ALL_LEVEL_ORDER.slice(0, 6),
      defaultPermissionMode: "full",
      permissionModes: [PERM_FULL, PERM_RO],
    },
    mock: {
      id: "mock",
      label: "Mock（离线测试）",
      defaultProvider: "mock",
      defaultModel: "mock-1",
      defaultThinking: "low",
      models: [{ id: "mock-1", label: "Mock" }],
      supportedThinking: ALL_LEVEL_ORDER,
      defaultPermissionMode: "full",
      permissionModes: [PERM_FULL, PERM_RO],
    },
    pi: {
      id: "pi",
      primary: true,
      label: "pi (Pi RPC · 自定义 Provider)",
      usesProvider: true,
      defaultProvider: "openai-codex",
      providers: ["openai-codex", "google-ai-ultra", "openai", "google", "google-vertex", "anthropic", "deepseek"],
      defaultModel: ASTRA,
      defaultThinking: "off",
      models: [
        ...["deepseek-flash", "deepseek-v4-pro"].map(id => ({ id, provider: "deepseek" })),
        ...["claude-sonnet-5-5", "claude-opus-5-5"].map(id => ({ id, provider: "anthropic" })),
        { id: ASTRA, provider: "openai-codex" },
        ...["gpt-6.1-terra", "gpt-6-luna", ASTRA].map(id => ({ id, provider: "openai" })),
        ...["gemini-3.8-flash", "gemini-4-neon", "gemini-4-hydrogen"].map(id => ({ id, provider: "google" })),
        ...["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"].map(id => ({ id, provider: "google-ai-ultra" })),
      ],
      supportedThinking: ALL_LEVEL_ORDER.slice(0, 5),
      defaultPermissionMode: "full",
      permissionModes: [PERM_FULL, PERM_RO, { id: "custom", label: "custom · 工具白名单" }],
    },
  },
};

const normalizeTimeout = (raw) =>
  raw === undefined || raw === null || raw === "" ? 0 : Math.max(0, Number(raw));

function normalizeTrigger(t, idx, serialize = false) {
  const defId = `trigger-${idx + 1}`;
  const id = serialize ? String(t?.id || defId).trim() || defId : t?.id || defId;
  const out = {
    ...t,
    id,
    name: serialize ? String(t?.name || t?.id || `自动巡检 #${idx + 1}`).trim() : t?.name || `自动巡检 #${idx + 1}`,
    enabled: Boolean(t?.enabled),
    intervalSec: serialize ? Math.max(5, Number(t?.intervalSec || 600)) : Number(t?.intervalSec || 600),
    precheck: t?.precheck || "git_workspace_delta",
    params: t?.params && typeof t.params === "object" ? { ...t.params } : { onlyOnChange: true },
    prompt: serialize ? String(t?.prompt ?? "") : t?.prompt || "",
  };
  if (serialize) {
    const dir = String(t?.targetDir || "").trim();
    if (dir) out.targetDir = dir;
    else delete out.targetDir;
  } else {
    out.targetDir = t?.targetDir || "";
  }
  return out;
}

export function getRuntimeSpec(catalog, runtimeId) {
  const runtimes = catalog?.runtimes || {};
  const rt = runtimes[runtimeId] || runtimes.codex || Object.values(runtimes)[0] || null;
  if (!rt || !["codex", "pi-codex"].includes(rt.id)) return rt;
  const defaultModel = defaultGptModel(rt.defaultModel);
  return defaultModel === rt.defaultModel ? rt : { ...rt, defaultModel };
}

export function getRuntimeOptions(catalog, currentRuntime) {
  return Object.values(catalog?.runtimes || {}).filter(rt =>
    rt.primary || ["codex", "antigravity-cli", "pi", currentRuntime].includes(rt.id));
}

export function getModelOptions(catalog, runtimeId, currentModel = "", provider) {
  const rt = getRuntimeSpec(catalog, runtimeId);
  const all = (rt?.models || []).filter(m => selectedModel(m.id) === m.id);
  const selectedProvider = provider || rt?.defaultProvider;
  const models = all.filter(m => !rt.usesProvider || !m.provider || m.provider === selectedProvider);
  const current = selectedModel(String(currentModel || "").trim());
  if (current && !all.some(m => m.id === current)) {
    models.unshift({ id: current, label: `${current} (当前)`, isCustom: true });
  }
  return models;
}

export function applyProviderChange(formState, provider, catalog) {
  const rt = getRuntimeSpec(catalog, formState.runtime);
  const models = getModelOptions(catalog, formState.runtime, "", provider);
  const current = selectedModel(formState.model);
  const preferred = provider === rt?.defaultProvider ? rt.defaultModel : "";
  const model = rt?.id === "pi" && formState.provider !== provider ? preferred || (provider === "openai-codex" ? ASTRA : models[0]?.id)
    : models.some(m => m.id === current) ? current
    : models.find(m => m.id === preferred)?.id ?? models[0]?.id ?? "";
  return applyModelChange({ ...formState, provider }, model, catalog);
}

const getAgyFixedThinking = (runtimeId, modelId) => {
  if (runtimeId !== "antigravity-cli") return null;
  const m = String(modelId || "").trim();
  return /^gemini-pro-orchestrator/i.test(m)
    ? null
    : m.match(/-(low|medium|high|xhigh|max)$/i)?.[1]?.toLowerCase() || null;
};

export function applyModelChange(formState, model, catalog) {
  const nextModel = selectedModel(String(model || "").trim());
  const rt = getRuntimeSpec(catalog, formState.runtime);
  if (!rt) return { ...formState, model: nextModel };
  const fixedAgy = getAgyFixedThinking(rt.id, nextModel);
  let thinking = formState.thinking;
  const pi = rt.id === "pi" && rt.models?.find(m => m.id === nextModel && m.provider === formState.provider);
  if (pi?.supportedThinking && !pi.supportedThinking.includes(thinking)) {
    thinking = pi.defaultThinking || "off";
  } else if (fixedAgy) {
    thinking = thinking === "off" ? "off" : fixedAgy;
  } else if (rt.id === "antigravity-cli" && /^gemini-pro-orchestrator/i.test(nextModel)) {
    thinking = "off";
  }
  return { ...formState, model: nextModel, thinking };
}

export function getThinkingOptions(catalog, runtimeId, modelId = "", currentThinking = "", provider) {
  const rt = getRuntimeSpec(catalog, runtimeId);
  const labels = catalog?.thinkingLabels || DEFAULT_THINKING_LABELS;
  const fixedAgy = getAgyFixedThinking(rt?.id, modelId);
  const isAgyOrch = rt?.id === "antigravity-cli" && /^gemini-pro-orchestrator/i.test(String(modelId || "").trim());
  let set;
  if (fixedAgy) {
    set = new Set(["off", fixedAgy]);
  } else if (isAgyOrch) {
    set = new Set(["off"]);
  } else {
    const matched = (rt?.models || []).find((m) => m.id === modelId && (!provider || !m.provider || m.provider === provider));
    const baseLevels = matched?.supportedThinking?.length
      ? matched.supportedThinking
      : rt?.supportedThinking || ALL_LEVEL_ORDER;
    set = new Set(rt?.id === "pi" && matched ? baseLevels : [...(rt?.supportedThinking || []), ...baseLevels]);
    if (rt?.supportedThinking?.includes("off") || currentThinking === "off") set.add("off");
  }
  const cur = String(currentThinking || "").trim();
  if (cur) set.add(cur);
  const ordered = ALL_LEVEL_ORDER.filter((lvl) => set.has(lvl));
  for (const extra of set) {
    if (!ordered.includes(extra)) ordered.push(extra);
  }
  return ordered.map((value) => ({ value, label: labels[value] || value }));
}

export function getPermissionModeOptions(catalog, runtimeId, currentMode = "") {
  const rt = getRuntimeSpec(catalog, runtimeId);
  const modes = Array.isArray(rt?.permissionModes) ? [...rt.permissionModes] : [];
  const cur = String(currentMode || "").trim();
  if (cur && !modes.some((m) => m.id === cur)) {
    modes.push({ id: cur, label: `${cur} (当前配置)` });
  }
  return modes;
}

export function buildRoleFormState(emp, catalog) {
  const rt = getRuntimeSpec(catalog, emp?.runtime || "codex");
  const auth = { ...emp?.effectiveAuthority, ...emp?.authority };
  const thinking = emp?.thinking !== undefined && emp?.thinking !== null ? String(emp.thinking).trim() : "";
  return {
    name: emp?.name || "",
    title: emp?.title || "",
    reportsTo: emp?.reportsTo || "ceo",
    tier: Number(emp?.tier ?? 3),
    maxConcurrency: emp?.maxConcurrency ?? 1,
    runtime: emp?.runtime || rt?.id || "codex",
    provider: emp?.provider || rt?.defaultProvider || "openai-codex",
    model: selectedModel(emp?.model) || rt?.defaultModel || ASTRA,
    thinking: thinking || rt?.defaultThinking || "low",
    permissionMode: emp?.guardrails?.permissionMode || rt?.defaultPermissionMode || "full",
    canGitPush: auth.canGitPush,
    canOperateRemoteInfra: emp?.authority?.canOperateRemoteInfra ?? emp?.authority?.canOperateRemoteGpu ?? auth.canOperateRemoteInfra ?? auth.canOperateRemoteGpu,
    canManageOrg: auth.canManageOrg,
    agentsMd: emp?.agentsMd ?? "",
    maxConsecutiveErrors: Number(emp?.circuitBreaker?.maxConsecutiveErrors ?? 3),
    runTimeoutSec: normalizeTimeout(emp?.circuitBreaker?.runTimeoutSec),
    triggers: Array.isArray(emp?.triggers) ? emp.triggers.map((t, i) => normalizeTrigger(t, i, false)) : [],
  };
}

export function applyRuntimeChange(formState, nextRuntime, catalog) {
  const rt = getRuntimeSpec(catalog, nextRuntime);
  if (!rt) return { ...formState, runtime: nextRuntime };
  const provider = rt.id !== "pi" && rt.usesProvider && rt.providers?.includes(formState.provider) ? formState.provider : rt.defaultProvider;
  const aligned = rt.id === "pi"
    ? applyModelChange({ ...formState, runtime: rt.id, provider, thinking: rt.defaultThinking }, rt.defaultModel, catalog)
    : applyProviderChange({ ...formState, runtime: rt.id }, provider, catalog);
  const nextModel = aligned.model;
  const thinkingOpts = getThinkingOptions(catalog, rt.id, nextModel, aligned.thinking, provider);
  const validThinking = new Set((rt.supportedThinking || []).map(String));
  const nextThinking = validThinking.has(aligned.thinking)
    ? aligned.thinking
    : thinkingOpts.some((o) => o.value === rt.defaultThinking)
    ? rt.defaultThinking
    : thinkingOpts[0]?.value || "low";
  const allowedModes = (rt.permissionModes || []).map((m) => m.id);
  return {
    ...formState,
    runtime: rt.id,
    provider,
    model: nextModel,
    thinking: nextThinking,
    permissionMode: allowedModes.includes(formState.permissionMode)
      ? formState.permissionMode
      : rt.defaultPermissionMode || allowedModes[0] || "full",
  };
}

export function serializeRoleFormState(baseEmp, formState, catalog) {
  const rt = getRuntimeSpec(catalog, formState.runtime);
  const baseAuth = baseEmp?.authority || {};
  const authority = {
    ...baseAuth,
    canGitPush: Boolean(formState.canGitPush ?? baseAuth.canGitPush),
    canOperateRemoteInfra: Boolean(formState.canOperateRemoteInfra ?? baseAuth.canOperateRemoteInfra ?? baseAuth.canOperateRemoteGpu),
    canManageOrg: Boolean(formState.canManageOrg ?? baseAuth.canManageOrg),
  };
  return {
    ...baseEmp,
    name: String(formState.name || baseEmp?.name || baseEmp?.id || "").trim(),
    title: String(formState.title ?? baseEmp?.title ?? "").trim(),
    reportsTo: formState.reportsTo || baseEmp?.reportsTo || "ceo",
    tier: Number(formState.tier ?? baseEmp?.tier ?? 3),
    maxConcurrency: formState.maxConcurrency ?? baseEmp?.maxConcurrency ?? 1,
    runtime: formState.runtime,
    provider: rt?.usesProvider
      ? String(formState.provider || rt.defaultProvider || "").trim() || rt.defaultProvider
      : rt?.defaultProvider || String(formState.provider || baseEmp?.provider || "openai-codex").trim(),
    model: selectedModel(String(formState.model || rt?.defaultModel || "").trim()),
    thinking: String(formState.thinking || rt?.defaultThinking || "low").trim(),
    authority,
    agentsMd: String(formState.agentsMd ?? ""),
    guardrails: {
      ...(baseEmp?.guardrails || {}),
      permissionMode: formState.permissionMode || rt?.defaultPermissionMode || "full",
      forbiddenActions: Array.isArray(baseEmp?.guardrails?.forbiddenActions) ? [...baseEmp.guardrails.forbiddenActions] : [],
    },
    circuitBreaker: {
      ...(baseEmp?.circuitBreaker || {}),
      maxConsecutiveErrors: Math.max(1, Number(formState.maxConsecutiveErrors ?? 3)),
      runTimeoutSec: normalizeTimeout(formState.runTimeoutSec),
    },
    triggers: (formState.triggers || []).map((t, idx) => normalizeTrigger(t, idx, true)),
  };
}

export function checkRoleCatalogCompatibility(emp, catalog) {
  const violations = [];
  if (!emp?.id) return { ok: false, violations: ["岗位缺少 id"] };
  const rt = catalog?.runtimes?.[emp.runtime];
  if (!rt) return { ok: false, violations: [`岗位 ${emp.id}: runtime "${emp.runtime}" 未在 /api/runtime-catalog 注册`] };

  const thinking = emp.thinking || rt.defaultThinking;
  if (rt.supportedThinking && !rt.supportedThinking.includes(thinking)) {
    violations.push(`岗位 ${emp.id}: thinking "${thinking}" 不在 ${emp.runtime} 支持列表`);
  }
  if (!getThinkingOptions(catalog, emp.runtime, emp.model, emp.thinking).some((o) => o.value === thinking)) {
    violations.push(`岗位 ${emp.id}: 前端推理选项缺少 "${thinking}"`);
  }
  const permMode = emp.guardrails?.permissionMode || "full";
  if (!(rt.permissionModes || []).some((m) => m.id === permMode)) {
    violations.push(`岗位 ${emp.id}: permissionMode "${permMode}" 不在 ${emp.runtime} 支持列表`);
  }

  const rtOut = serializeRoleFormState(emp, buildRoleFormState(emp, catalog), catalog);
  for (const field of ["runtime", "model", "thinking", "defaultDir"]) {
    if (rtOut[field] !== emp[field]) violations.push(`岗位 ${emp.id}: round-trip ${field} 变化 (${emp[field]} -> ${rtOut[field]})`);
  }
  if (rtOut.agentsMd !== (emp.agentsMd ?? "")) violations.push(`岗位 ${emp.id}: round-trip AGENTS.md 变化`);
  if (rtOut.maxConcurrency !== (emp.maxConcurrency ?? 1)) violations.push(`岗位 ${emp.id}: round-trip maxConcurrency 变化`);
  if ((rtOut.provider || "") !== (emp.provider || "")) {
    violations.push(`岗位 ${emp.id}: round-trip provider 变化 (${emp.provider} -> ${rtOut.provider})`);
  }
  if ((rtOut.guardrails?.permissionMode || "full") !== permMode) violations.push(`岗位 ${emp.id}: round-trip permissionMode 退化`);
  if (JSON.stringify(rtOut.guardrails?.forbiddenActions || []) !== JSON.stringify(emp.guardrails?.forbiddenActions || [])) {
    violations.push(`岗位 ${emp.id}: round-trip forbiddenActions 变化`);
  }
  for (const k of ["canGitPush", "canOperateRemoteInfra", "canManageOrg", "canManagePlatform"]) {
    const expected = emp.authority?.[k] ?? (k === "canOperateRemoteInfra" && emp.authority?.canOperateRemoteGpu);
    if (Boolean(rtOut.authority?.[k]) !== Boolean(expected)) {
      violations.push(`岗位 ${emp.id}: round-trip authority.${k} 变化`);
    }
  }
  for (const [k, def] of [["maxConsecutiveErrors", 3], ["runTimeoutSec", 0]]) {
    if ((rtOut.circuitBreaker?.[k] ?? def) !== (emp.circuitBreaker?.[k] ?? def)) {
      violations.push(`岗位 ${emp.id}: round-trip ${k} 变化`);
    }
  }
  const origTrigs = Array.isArray(emp.triggers) ? emp.triggers : [];
  if (rtOut.triggers.length !== origTrigs.length) {
    violations.push(`岗位 ${emp.id}: round-trip triggers 数量丢失 (${origTrigs.length} -> ${rtOut.triggers.length})`);
  } else {
    origTrigs.forEach((a, i) => {
      const b = rtOut.triggers[i];
      if (
        a.id !== b.id ||
        Boolean(a.enabled) !== Boolean(b.enabled) ||
        a.precheck !== b.precheck ||
        (a.targetDir || "") !== (b.targetDir || "") ||
        Number(a.intervalSec || 600) !== Number(b.intervalSec || 600) ||
        a.timeoutSec !== b.timeoutSec ||
        (a.prompt || "") !== (b.prompt || "")
      ) {
        violations.push(`岗位 ${emp.id}: trigger[${i}] (${a.id}) 往返字段不一致`);
      }
    });
  }
  return { ok: violations.length === 0, violations };
}
