import { defaultRoleSessionId } from "../storage/database.mjs";

// A chat activity is an observation, never a delivery, notification or new prompt.
// Each participant has its own cursor and platform session. Private owner turns
// stay in that role's room. Only inter-role traffic is mirrored to the CEO.
export function recordActivity(orch, {
  sender, recipient, action, content, fromSession, toSession, taskId, parentId, createdAt, history = false,
}) {
  const rooms = new Map([[sender, fromSession], [recipient, toSession]]);
  if (!rooms.has("owner") && !rooms.has("ceo")) {
    // The answering role may only have a default session. Use the thread of
    // the original request, including after its topic has been archived.
    const returning = action.startsWith("callback") || action.endsWith("_reply") || action === "failed";
    const origin = orch.db.activityTopic(taskId) || orch.db.activityTopic(parentId);
    rooms.set("ceo", origin || orch.resolveOriginatingSessionId({
      targetRoleId: "ceo", parentTaskId: parentId || taskId, callerSessionId: returning ? toSession : fromSession,
    }));
  }
  rooms.delete("owner");
  rooms.delete("barrier");
  const save = () => [...rooms].map(([channel, sessionId]) => orch.db.addMessage({
    channel, sender, recipient, taskId, action, createdAt, sessionId: sessionId || defaultRoleSessionId(channel),
    kind: "activity", content: content || "（无文本）",
  }));
  if (history) return save();
  const messages = orch.db.transaction(save);
  for (const message of messages) {
    orch.broadcast("chat_activity", { roleId: message.channel, message }, "owner");
  }
}

export function recordRequest(orch, task, action, history = false) {
  if (task.created_by === task.assigned_to) return;
  const { title, description } = task;
  const content = action.startsWith("ask") || !title || description.startsWith(title)
    ? description : title + "\n\n" + description;
  recordActivity(orch, { action, content, taskId: task.id, parentId: task.parent_id,
    sender: task.created_by, recipient: task.assigned_to, fromSession: task.caller_session_id,
    toSession: task.target_session_id, createdAt: task.created_at, history });
}

export function recordReply(orch, task, action, content, history = false) {
  if (task.created_by === task.assigned_to) return;
  recordActivity(orch, { action, content, taskId: task.id, parentId: task.parent_id,
    sender: task.assigned_to, recipient: task.created_by, fromSession: task.target_session_id,
    toSession: task.caller_session_id, createdAt: history ? task.updated_at : undefined, history });
}

// A cold restart may prepend the original task or an interrupted correction.
// A merged queue uses a different separator and preserves all its requests.
function oldCorrections(run, original) {
  const raw = run.prompt_preview || "";
  const direct = raw.startsWith("[老板直连指令]\n");
  const strip = s => s.replace(/^\[老板直连指令\]\n/, "");
  let body = strip(raw);
  if (original) {
    const prefix = strip(original);
    if (prefix.startsWith(body)) body = "";
    else if (body.startsWith(prefix + "\n\n")) body = body.slice(prefix.length + 2);
  }
  const parts = body.split(/\n\n请基于当前既有上下文(?:立即)?调整方向并继续推进，无需重开会话。\n\n---\n\n/);
  return parts.map((part, i) => {
    const current = part.split(/\n\n请基于当前既有上下文(?:立即)?调整方向并继续推进，无需重开会话。\n\n/).at(-1);
    const match = current.match(/(?:^|\n\n)\[上级动态纠偏 · 来自 ([\w-]+)\]\n([\s\S]+)$/);
    if (!match || (direct && match[1] !== "owner")) return { direct };
    const [, sender, preview] = match;
    const text = preview.split("\n\n请基于当前既有上下文")[0];
    const clipped = i === parts.length - 1 && raw.length >= 500 && text === preview;
    return { sender, text, content: text + (clipped ? "…（旧记录仅存预览）" : "") };
  });
}

// A later delegation may reuse this window for an unrelated topic. Only
// use the original caller or a uniquely matching stored callback.
function oldSteerTopic(task, run, sender, text, callbacks) {
  if (task?.created_by === sender) return task.caller_session_id;
  if (task || !run.ended_at) return null;
  const stem = `[异步回推审阅] ${run.role_id}: [纠偏`;
  const matches = callbacks.filter(c => c.created_by === run.role_id && c.assigned_to === sender &&
    c.created_at >= run.ended_at && c.title.startsWith(stem) && c.title.endsWith("] " + text.slice(0, 60)));
  return matches.length === 1 ? matches[0].target_session_id : null;
}

// One atomic import for installations predating chat activity. Do not replay
// commands or emit SSE. A cleared conversation must stay cleared on restart.
export function importChatHistory(orch) {
  const { db } = orch;
  const key = "chat_activity_imported";
  if (db.getSchedulerState(key)) return;
  db.transaction(() => {
    const tasks = db.db.prepare(`SELECT t.*, r.trigger_type FROM tasks t JOIN runs r ON r.rowid =
      (SELECT min(rowid) FROM runs WHERE task_id = t.id)
      WHERE t.created_by != t.assigned_to AND r.trigger_type IN
        ('delegation','peer_ask','async_delegate_callback','barrier_each_done','barrier_callback')
      ORDER BY t.rowid`).all();
    const callbacks = new Set(tasks.filter(t => t.trigger_type === "async_delegate_callback").map(t => t.parent_id));
    for (const t of tasks) {
      const parent = t.parent_id && db.getTask(t.parent_id);
      if (t.trigger_type === "async_delegate_callback" || t.created_by === "barrier") {
        const batch = t.created_by === "barrier";
        const action = batch ? (parent ? "batch_progress" : "batch_callback")
          : parent?.status === "failed" ? "callback_failed" : "callback";
        recordActivity(orch, { action, sender: batch && parent ? parent.assigned_to : t.created_by,
          recipient: t.assigned_to, taskId: t.id, parentId: t.parent_id, fromSession: parent?.target_session_id,
          toSession: t.target_session_id, content: batch ? t.title + "\n" + t.description : t.description,
          createdAt: t.created_at, history: true });
        continue;
      }
      const ask = t.trigger_type === "peer_ask";
      recordRequest(orch, t, ask ? "ask" : t.barrier_id ? "batch" : callbacks.has(t.id) ? "delegate_async" : "delegate", true);
      if (callbacks.has(t.id) || !["done","failed"].includes(t.status)) continue;
      const last = db.listRunsByTask(t.id)[0];
      const result = t.status === "failed" ? t.result_summary || last?.error_text
        : last?.output_text || t.result_summary;
      recordReply(orch, t, t.status === "failed" ? "failed" : ask ? "answer" : t.barrier_id ? "batch_reply" : "reply", result, true);
    }
    const reviews = tasks.filter(t => t.trigger_type === "async_delegate_callback" && !t.parent_id);
    const steers = db.db.prepare("SELECT * FROM runs WHERE trigger_type = 'steer' ORDER BY rowid").all();
    const original = db.db.prepare("SELECT prompt_preview FROM runs WHERE task_id = ? AND trigger_type != 'steer' ORDER BY rowid LIMIT 1");
    for (const r of steers) {
      const task = r.task_id && db.getTask(r.task_id);
      const prefix = task && original.get(task.id)?.prompt_preview;
      for (const { sender, text, content, direct } of oldCorrections(r, prefix)) {
        if (!sender) {
          db.addMessage({ channel: r.role_id, sender: direct && task && task.created_by !== "owner" ? "owner" : "unknown",
            recipient: r.role_id, taskId: r.task_id, sessionId: r.session_id || defaultRoleSessionId(r.role_id),
            kind: "activity", action: "steer_history", createdAt: r.started_at, content: "（旧记录未保留纠偏正文）" });
          continue;
        }
        recordActivity(orch, { action: "steer_history", sender, recipient: r.role_id, taskId: r.task_id,
          fromSession: oldSteerTopic(task, r, sender, text, reviews), toSession: r.session_id,
          createdAt: r.started_at, content, history: true });
      }
    }
    db.setSchedulerState(key, db.now());
  });
}
