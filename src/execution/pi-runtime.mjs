import { ASTRA, selectedModel } from "../shared/model-id.mjs";
export const isPiRuntime = runtime => ["pi", "pi-codex", "pi-gemini"].includes(runtime);

export function piProvider({ provider, runtime }) {
  if (provider === "gemini-cli-oauth") return "google-ai-ultra";
  return provider || (runtime === "pi-gemini" ? "google-ai-ultra" : "openai-codex");
}

export function piDefaultModel(provider) {
  if (provider === "openai") return "gpt-6.1-terra";
  if (provider === "deepseek") return "deepseek-flash";
  if (provider === "anthropic") return "claude-sonnet-5-5";
  if (provider === "google-ai-ultra") return "gemini-4-hydrogen";
  if (provider === "google" || provider === "google-vertex") return "gemini-3.8-flash";
  return ASTRA;
}

export function piModel(role, provider = piProvider(role)) {
  const legacy = role.runtime === "pi-gemini" || role.provider === "gemini-cli-oauth";
  if (legacy && provider === "google-ai-ultra" &&
      ["gpt-6-luna", "gemini-3.8-flash", "gemini-3.1-pro-preview"].includes(role.model)) {
    return piDefaultModel(provider);
  }
  return selectedModel(role.model) || piDefaultModel(provider);
}
