/**
 * Structured company-actions parser.
 * Accepts:
 *  - {"actions": [{...}, {...}]}
 *  - [{...}, {...}]
 *  - {"type": "delegate", ...}
 */
export function parseCompanyActions(text) {
  const actions = [];
  if (!text) return actions;
  const regex = /```company-actions\s*([\s\S]*?)```/gi;
  let match;
  while ((match = regex.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (Array.isArray(parsed)) {
        actions.push(...parsed);
      } else if (Array.isArray(parsed?.actions)) {
        actions.push(...parsed.actions);
      } else if (parsed && typeof parsed === "object" && parsed.type) {
        actions.push(parsed);
      }
    } catch (err) {
      console.warn("[ActionParser] Failed to parse company-actions block:", err.message);
    }
  }
  return actions.filter((a) => a && typeof a.type === "string");
}

export function stripCompanyActionBlocks(text) {
  return String(text || "")
    .replace(/```company-actions\s*[\s\S]*?```/gi, "")
    .trim();
}
