import { piRedactor } from "./pi-providers.mjs";

// Pi emits message_end to extensions before notifying RPC listeners and appending the message.
export default function protectSession(pi) {
  let redact;
  pi.on("before_provider_request", (_, ctx) => {
    // Capture the credential before a delayed response, even if it is rotated while waiting.
    redact = piRedactor(process.env, ctx.model?.provider);
  });
  pi.on("message_end", ({ message }, ctx) => {
    redact ??= piRedactor(process.env, message.provider || ctx.model?.provider);
    if (!redact) return;
    const json = JSON.stringify(message);
    if (redact(json) === json) return;
    const clean = JSON.parse(json, (_, v) => typeof v === "string" ? redact(v) : v);
    // Pi rejects replacements that change the role, even for a short local key.
    clean.role = message.role;
    return { message: clean };
  });
}
