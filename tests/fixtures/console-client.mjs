import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";

export function testConsole(app) {
  const token = randomUUID();
  writeFileSync(path.join(app.paths.companyDir, ".env.local"), "AGENT_COMPANY_AUTH_TOKEN=" + token, { mode: 0o600 });
  return { token, fetch: (url, opts) => fetch(url, {
    ...opts, headers: { ...opts.headers, authorization: "Bearer " + token },
  }) };
}
