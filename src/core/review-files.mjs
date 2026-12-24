import { parentPort, workerData } from "node:worker_threads";
import { loadRefFileAnchors } from "./delegation.mjs";
import { resolveAllowedWorkspaceDir } from "./file-guard.mjs";

// Reuse the bounded, permission-checked reader off the HTTP event loop.
const { refFiles, targetFiles, cwd, callerCwd, ...options } = workerData;
try {
  const directory = resolveAllowedWorkspaceDir(cwd, { ...options, cwd: callerCwd ?? process.cwd() });
  const fileOptions = { ...options, cwd: directory, perFileBytes: 24 * 1024, totalBytes: 64 * 1024 };
  const refs = loadRefFileAnchors(refFiles, fileOptions);
  const targets = loadRefFileAnchors(targetFiles, { ...fileOptions, sectionTitle: "## 待审交付文件" });
  parentPort.postMessage({ cwd: directory, refs, targets });
} catch (err) {
  parentPort.postMessage({ error: err.message, status: err.status || 500 });
}
