import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Git-tracked Company Truth Store (lives inside `<companyDir>/`).
 * Holds durable business state that MUST survive machine migration & Git sync:
 *  - decisions.json  (pending & confirmed owner decisions)
 */
export class CompanyStateStore {
  constructor(companyDir) {
    this.companyDir = path.resolve(companyDir);
    this.decisionsPath = path.join(this.companyDir, "decisions.json");
    fs.mkdirSync(this.companyDir, { recursive: true });
  }

  now() {
    return new Date().toISOString();
  }

  readList(filePath) {
    if (!fs.existsSync(filePath)) return [];
    try {
      const data = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  writeList(filePath, list) {
    const tmp = `${filePath}.${randomUUID()}.tmp`;
    const mode = fs.statSync(filePath, { throwIfNoEntry: false })?.mode;
    try {
      fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n", { flag: "wx", mode });
      if (mode !== undefined) fs.chmodSync(tmp, mode & 0o777);
      fs.renameSync(tmp, filePath);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
  }

  // --- Decisions ---
  normalizeDecision(d) {
    const { objectiveId, objective_id, ...decision } = d;
    return {
      ...decision,
      owner_answer: d.ownerAnswer ?? d.owner_answer ?? "",
      created_by: d.createdBy ?? d.created_by ?? "ceo",
      created_at: d.createdAt ?? d.created_at ?? this.now(),
      resolved_at: d.resolvedAt ?? d.resolved_at ?? null,
      options: Array.isArray(d.options) ? d.options : [],
    };
  }

  listDecisions({ status = null, limit = 50, offset = 0 } = {}) {
    let list = this.readList(this.decisionsPath).map((d) => this.normalizeDecision(d));
    if (status) list = list.filter((d) => d.status === status);
    list.sort((a, b) => {
      const pa = a.status === "pending" ? 0 : 1;
      const pb = b.status === "pending" ? 0 : 1;
      if (pa !== pb) return pa - pb;
      return String(b.created_at).localeCompare(String(a.created_at));
    });
    const safeOffset = Number.isFinite(Number(offset)) && Number(offset) >= 0 ? Math.floor(Number(offset)) : 0;
    const safeLimit = limit != null && Number.isFinite(Number(limit)) && Number(limit) >= 1 ? Math.floor(Number(limit)) : null;
    if (safeLimit !== null) return list.slice(safeOffset, safeOffset + safeLimit);
    return safeOffset > 0 ? list.slice(safeOffset) : list;
  }

  getDecision(id) {
    return this.listDecisions({ limit: 500 }).find((d) => d.id === id) || null;
  }

  createDecision({ id, title, context, options = [], createdBy = "ceo", sessionId = null }) {
    const list = this.readList(this.decisionsPath);
    const rec = {
      id: id || `dec-${Date.now().toString(36)}`,
      title,
      context,
      options: Array.isArray(options) ? options : [],
      ...(sessionId ? { sessionId } : {}),
      status: "pending",
      ownerAnswer: "",
      createdBy,
      createdAt: this.now(),
      resolvedAt: null,
    };
    list.unshift(rec);
    this.writeList(this.decisionsPath, list);
    return this.normalizeDecision(rec);
  }

  resolveDecision(id, { answer, status = "confirmed" }) {
    const list = this.readList(this.decisionsPath);
    const idx = list.findIndex((d) => d.id === id);
    if (idx < 0) return null;
    const ownerAnswer = String(answer ?? "");
    if (list[idx].status !== "pending") {
      const saved = this.normalizeDecision(list[idx]);
      if (saved.status === status && saved.owner_answer === ownerAnswer) return { ...saved, alreadyResolved: true };
      throw Object.assign(new Error("该确认卡已有拍板结果，请查看原意见"), { status: 409 });
    }
    if (status === "pending") throw Object.assign(new Error("拍板后状态不能为待确认"), { status: 400 });
    list[idx] = {
      ...list[idx],
      status,
      ownerAnswer,
      resolvedAt: this.now(),
    };
    this.writeList(this.decisionsPath, list);
    return this.normalizeDecision(list[idx]);
  }

  getSummaryStats() {
    return { pendingDecisions: this.listDecisions({ status: "pending", limit: 500 }).length };
  }
}
