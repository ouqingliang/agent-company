const THINKING_SUFFIX_RE = /-(?:xhigh|high|medium|low|minimal|none|max)$/i;

const TOKEN_LABELS = {
  gpt: "GPT",
  glm: "GLM",
  api: "API",
  cli: "CLI",
  pro: "Pro",
  flash: "Flash",
  mini: "Mini",
  nano: "Nano",
  o: "o",
};

export function normalizeBaseModelKey(rawModel) {
  let key = String(rawModel || "").trim().toLowerCase();
  if (!key) return "unknown";
  let prev;
  do {
    prev = key;
    key = key.replace(THINKING_SUFFIX_RE, "");
  } while (key !== prev && key.length > 0);
  return key || String(rawModel).trim().toLowerCase();
}

export function formatBaseModelLabel(rawModel) {
  const key = normalizeBaseModelKey(rawModel);
  if (key === "unknown") return "未知模型";
  const parts = key.split("-").filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const mapped = TOKEN_LABELS[part];
    if ((part === "gpt" || part === "glm") && i + 1 < parts.length && /^\d/.test(parts[i + 1])) {
      out.push(`${mapped}-${parts[i + 1]}`);
      i += 1;
      continue;
    }
    if (mapped) {
      out.push(mapped);
    } else if (/^\d+(?:\.\d+)*$/.test(part)) {
      out.push(part);
    } else {
      out.push(part.charAt(0).toUpperCase() + part.slice(1));
    }
  }
  return out.join(" ");
}

export function normalizeUsageModel(rawModel) {
  const raw = String(rawModel || "").trim() || "unknown";
  const key = normalizeBaseModelKey(raw);
  return { key, label: formatBaseModelLabel(key), raw };
}
