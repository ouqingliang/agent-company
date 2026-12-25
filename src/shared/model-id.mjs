export const ASTRA = "gpt-6.3-astra";

// Explicit choices stay intact except for the retired GPT-6.2 family.
export function selectedModel(id) {
  return /^gpt-6\.2(?:-|$)/i.test(String(id).trim()) ? ASTRA : id;
}

export function resolveModelAlias(id) {
  const raw = String(id ?? "").trim();
  if (!raw) return { model: "", aliasedFrom: null };
  const model = selectedModel(raw);
  return { model, aliasedFrom: model !== raw ? raw : null };
}

export function getAgyFixedThinking(modelId) {
  const m = String(modelId || "").trim();
  return /^gemini-pro-orchestrator/i.test(m)
    ? null
    : m.match(/-(low|medium|high|xhigh|max)$/i)?.[1]?.toLowerCase() || null;
}

// Mirrors antigravity-adapter.mjs omitsEffort: orchestrator & suffix-encoded AGY models ignore --effort.
export function supportsExplicitThinking(runtimeId, modelId = "") {
  if (runtimeId !== "antigravity-cli") return true;
  const m = String(modelId || "").trim();
  if (!m) return true;
  return !(/^gemini-pro-orchestrator/i.test(m) || /-(low|medium|high|xhigh|max)$/i.test(m));
}

// A cache may start with an older optional model. Only newer defaults take precedence.
export function defaultGptModel(id) {
  const [, major, minor] = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(id) || [];
  return major > 6 || (Number(major) === 6 && minor > 3) ? id : ASTRA;
}
