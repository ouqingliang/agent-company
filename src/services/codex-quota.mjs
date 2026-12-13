import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";

function projectReceipt(line) {
  if (!line.includes('"rate_limits"')) return null;
  try {
    const { type, payload, timestamp } = JSON.parse(line);
    if (type !== "event_msg" || payload?.type !== "token_count" || !payload.rate_limits ||
        !Number.isFinite(Date.parse(timestamp))) return null;
    const limits = payload.rate_limits;
    const windows = [limits.primary, limits.secondary].filter(w => Number.isFinite(w?.used_percent) &&
      w.used_percent >= 0 && w.used_percent <= 100 && Number.isFinite(w.window_minutes)).map(w => ({
      remainingPct: Number((100 - w.used_percent).toFixed(2)),
      windowMinutes: w.window_minutes,
      resetTime: w.resets_at > 0 && w.resets_at < 8.64e12 ? new Date(w.resets_at * 1000).toISOString() : null,
    }));
    const balance = limits.credits?.balance;
    const credits = (typeof balance === "string" || typeof balance === "number") && /^\d{1,20}(?:\.\d{1,20})?$/.test(balance)
      ? String(balance) : null;
    return windows.length || credits !== null ? { windows, credits, sampledAt: new Date(timestamp).toISOString() } : null;
  } catch { return null; }
}

async function lastReceipt(file) {
  const fd = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    let { size } = await fd.stat();
    const buf = Buffer.allocUnsafe(64 * 1024);
    let tail = Buffer.alloc(0);
    while (size > 0) {
      const length = Math.min(size, buf.length);
      const { bytesRead } = await fd.read(buf, 0, length, size - length);
      size -= length;
      const chunk = Buffer.concat([buf.subarray(0, bytesRead), tail]);
      let end = chunk.length;
      for (let i = chunk.lastIndexOf(10); i !== -1; i = i === 0 ? -1 : chunk.lastIndexOf(10, i - 1)) {
        const receipt = projectReceipt(chunk.toString("utf8", i + 1, end));
        if (receipt) return receipt;
        end = i;
      }
      tail = chunk.subarray(0, end);
    }
    return projectReceipt(tail.toString("utf8"));
  } finally { await fd.close(); }
}

export async function readCodexQuota(sessionsDir) {
  const entries = await fs.readdir(sessionsDir, { withFileTypes: true, recursive: true }).catch(() => []);
  const files = await Promise.all(entries.filter(e => e.isFile() && e.name.endsWith(".jsonl"))
    .map(async e => {
      const file = path.join(e.parentPath, e.name);
      const st = await fs.stat(file).catch(() => null);
      return st && { file, modified: st.mtimeMs };
    }));
  let best = null;
  for (const { file, modified } of files.filter(Boolean).sort((a, b) => b.modified - a.modified)) {
    if (best && modified < Date.parse(best.sampledAt)) break;
    const receipt = await lastReceipt(file).catch(() => null);
    if (receipt && (!best || receipt.sampledAt > best.sampledAt)) best = receipt;
  }
  return best;
}

export function createCodexQuotaCache(env) {
  const dir = path.join(env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
  let pending, checkedAt = -Infinity, result = null;
  return async (force = false) => {
    if (!pending && (force || Date.now() - checkedAt > 120_000)) {
      pending = readCodexQuota(dir).then(value => { result = value; }).finally(() => {
        pending = null;
        checkedAt = Date.now();
      });
    }
    await pending;
    return result;
  };
}
