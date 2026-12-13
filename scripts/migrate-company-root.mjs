#!/usr/bin/env node
import { parseArgs } from "node:util";
import { relocateCompany } from "../src/storage/relocate-company.mjs";

try {
  const { values } = parseArgs({ options: {
    "old-root": { type: "string" }, "new-root": { type: "string" },
    "snapshot-dir": { type: "string" }, manifest: { type: "string" },
    "dry-run": { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage (offline copied HQ): node scripts/migrate-company-root.mjs --old-root <dir> --new-root <dir> [--dry-run] [--snapshot-dir <dir>] [--manifest <file.json>] [--json]");
  } else {
    const report = relocateCompany({ oldRoot: values["old-root"], newRoot: values["new-root"],
      snapshotDir: values["snapshot-dir"], manifest: values.manifest, dryRun: values["dry-run"] });
    if (values.json || report.dryRun) console.log(JSON.stringify(report, null, 2));
    else console.log(`已迁移 ${report.changes.length} 行。快照：${report.snapshotPath}\n清单：${report.manifestPath}`);
  }
} catch (err) {
  console.error(`迁移失败：${err.message}`);
  process.exitCode = 1;
}
