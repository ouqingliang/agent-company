export const ASTRA = "gpt-6.3-astra";

// Explicit choices stay intact except for the retired GPT-6.2 family.
export function selectedModel(id) {
  return /^gpt-6\.2(?:-|$)/i.test(String(id).trim()) ? ASTRA : id;
}

// A cache may start with an older optional model. Only newer defaults take precedence.
export function defaultGptModel(id) {
  const [, major, minor] = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(id) || [];
  return major > 6 || (Number(major) === 6 && minor > 3) ? id : ASTRA;
}
