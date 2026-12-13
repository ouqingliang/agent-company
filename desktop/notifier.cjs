"use strict";

function stripPlain(text, maxLen = 150) {
  const s = String(text || "")
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/[#>*_`~-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

/**
 * Pure stateful detector for Windows native desktop notifications:
 *  - New pending CEO confirmation cards (`decisions_updated`)
 *  - New P0 / urgent alerts (`ceo_message` with kind alert/error, or new urgent `ceo_inbox` items)
 *  - New proactive CEO task/barrier reports (`ceo_message` with kind report)
 * Seeds from initial `/api/state` so startup never spams historical notifications.
 */
class DesktopAlertTracker {
  constructor() {
    this.seeded = false;
    this.seenPendingDecisions = new Set();
    this.seenAlertMessages = new Set();
    this.seenReportMessages = new Set();
    this.seenUrgentInbox = new Set();
    this.pendingCount = 0;
    this.urgentUnreadCount = 0;
    this.busyCount = 0;
  }

  seedFromState(state) {
    if (!state) return [];
    const decisions = state.decisions || [];
    const pending = decisions.filter((d) => d.status === "pending");
    const messages = state.ceoMessages || [];
    const inbox = state.ceoInbox || [];
    const employees = state.employees || [];

    this.pendingCount = pending.length;
    this.busyCount = employees.filter(
      (e) => e.state && (e.state.status === "working" || e.state.status === "waiting_subordinates")
    ).length;

    const urgentItems = inbox.filter((i) => i.priority === "urgent" && i.status === "unread");
    this.urgentUnreadCount = urgentItems.length;

    if (!this.seeded) {
      for (const d of pending) this.seenPendingDecisions.add(d.id);
      for (const m of messages) {
        if (m.kind === "alert" || m.kind === "error") this.seenAlertMessages.add(m.id);
        else if (m.kind === "report") this.seenReportMessages.add(m.id);
      }
      for (const item of urgentItems) this.seenUrgentInbox.add(item.id);
      this.seeded = true;
      return [];
    }

    // On reconnect resync, emit notifications for anything new that arrived while disconnected
    const alerts = [];
    alerts.push(...this.handleDecisions(decisions));
    for (const m of messages) {
      const a = this.handleCeoMessage(m);
      if (a) alerts.push(a);
    }
    alerts.push(...this.handleCeoInbox(inbox));
    return alerts;
  }

  handleDecisions(decisions = []) {
    const pending = decisions.filter((d) => d.status === "pending");
    this.pendingCount = pending.length;
    const alerts = [];
    for (const d of pending) {
      if (!this.seenPendingDecisions.has(d.id)) {
        this.seenPendingDecisions.add(d.id);
        alerts.push({
          category: "decision",
          id: d.id,
          title: "❓ CEO 待老板拍板确认",
          body: d.title,
          navigate: { roleId: "ceo", tab: "chat", decisionId: d.id },
        });
      }
    }
    return alerts;
  }

  handleCeoMessage(msg) {
    if (!msg || !msg.id) return null;
    if (msg.kind === "report") {
      if (this.seenReportMessages.has(msg.id)) return null;
      this.seenReportMessages.add(msg.id);
      const firstLine = String(msg.content || "").split(/\r?\n/)[0] || "";
      const isFailureReport = /⚠️|异常|失败/.test(firstLine);
      return {
        category: "ceo_report",
        id: msg.id,
        title: isFailureReport ? "⚠️ CEO 批次异常汇报" : "📬 CEO 主动汇报已送达",
        body: stripPlain(msg.content, 160),
        navigate: { roleId: "ceo", tab: "chat" },
      };
    }
    if (msg.kind !== "alert" && msg.kind !== "error") return null;
    if (this.seenAlertMessages.has(msg.id)) return null;
    this.seenAlertMessages.add(msg.id);
    return {
      category: "p0_alert",
      id: msg.id,
      title: msg.kind === "alert" ? "🚨 Agent Company P0 紧急告警" : "⚠️ Agent Company 执行异常告警",
      body: stripPlain(msg.content, 160),
      navigate: { roleId: "ceo", tab: "chat" },
    };
  }

  handleCeoInbox(inbox = []) {
    const urgent = inbox.filter((i) => i.priority === "urgent" && i.status === "unread");
    this.urgentUnreadCount = urgent.length;
    const alerts = [];
    for (const item of urgent) {
      if (!this.seenUrgentInbox.has(item.id)) {
        this.seenUrgentInbox.add(item.id);
        alerts.push({
          category: "p0_inbox",
          id: item.id,
          title: `🚨 P0 紧急升级 · ${item.from_role || "系统"}`,
          body: `${item.title} — ${stripPlain(item.summary, 130)}`,
          navigate: { roleId: "ceo", tab: "chat" },
        });
      }
    }
    return alerts;
  }

  handleEmployeeState(employees = []) {
    this.busyCount = employees.filter(
      (e) => e.state && (e.state.status === "working" || e.state.status === "waiting_subordinates")
    ).length;
    return this.getSummary();
  }

  getSummary() {
    return {
      pendingCount: this.pendingCount,
      urgentUnreadCount: this.urgentUnreadCount,
      busyCount: this.busyCount,
      hasUrgent: this.urgentUnreadCount > 0,
      hasPending: this.pendingCount > 0,
    };
  }
}

module.exports = { DesktopAlertTracker, stripPlain };
