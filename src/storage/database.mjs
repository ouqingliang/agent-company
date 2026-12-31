import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { ensureUsageRollupSchema, queryUsageFromDb, rebuildUsageRollup } from "../core/usage-analytics.mjs";

const PENDING_STARTUP_TASKS = "pending_startup_interrupted_tasks";

export const defaultRoleSessionId = (roleId) => `sess-default-${roleId}`;

const excludeQuotaNotice = `NOT EXISTS (
  SELECT 1 FROM runs r JOIN run_events e ON e.run_id = r.id
  WHERE r.task_id IS ci.task_id AND e.event_type = 'model_quota_switch' AND json_extract(e.payload_json, '$.inboxItemId') = ci.id)`;

// Use a plain connection so maintenance never runs startup recovery or migrations.
export function pruneRuntimeHistory(db, { apply = false, now = Date.now(), compact = false } = {}) {
  const cutoff = days => new Date(now - days * 86400000).toISOString();
  const rules = [
    ["run_events", "created_at < ? AND event_type != 'model_quota_switch' AND run_id IN (SELECT id FROM runs WHERE status IN ('completed','failed','aborted','interrupted'))", cutoff(7)],
    ["trigger_logs", "(outcome = 'skipped_0token' AND created_at < ?) OR (outcome IN ('triggered','failed') AND created_at < ?)", cutoff(7), cutoff(30)],
    ["scheduler_jobs", "status IN ('fired','cancelled') AND updated_at < ?", cutoff(14)],
  ];
  const payloadTrimWhere = "created_at < ? AND event_type IN ('tool_start','tool_end') AND payload_json != '{}' AND payload_json != '' AND COALESCE(json_extract(payload_json, '$.ownerDirect'), 0) != 1 AND run_id IN (SELECT id FROM runs WHERE status IN ('completed','failed','aborted','interrupted'))";
  const rows = {};
  db.exec(apply ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    for (const [table, where, ...params] of rules) {
      rows[table] = apply ? db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(...params).changes
        : db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get(...params).n;
    }
    rows.tool_payloads_trimmed = apply
      ? db.prepare(`UPDATE run_events SET payload_json = '{}' WHERE ${payloadTrimWhere}`).run(cutoff(2)).changes
      : db.prepare(`SELECT count(*) AS n FROM run_events WHERE ${payloadTrimWhere}`).get(cutoff(2)).n;
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (apply && compact && (Object.values(rows).some(Boolean) || db.prepare("PRAGMA freelist_count").get().freelist_count)) {
    db.exec("VACUUM");
    rows.checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  }
  return rows;
}

export class CompanyDatabase {
  constructor(dbPath, { cleanupInterrupted = true } = {}) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema({ cleanupInterrupted });
  }

  initSchema({ cleanupInterrupted = true } = {}) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        objective_id TEXT,
        barrier_id TEXT,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        created_by TEXT NOT NULL,
        assigned_to TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        depth INTEGER NOT NULL DEFAULT 0,
        turns INTEGER NOT NULL DEFAULT 0,
        result_summary TEXT,
        artifacts_json TEXT DEFAULT '[]',
        verify_cmd TEXT DEFAULT '',
        independent INTEGER NOT NULL DEFAULT 0,
        expects_callback INTEGER NOT NULL DEFAULT 0,
        upstream_reported_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS delegation_barriers (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        caller_role TEXT NOT NULL,
        caller_session_id TEXT,
        parent_task_id TEXT,
        objective_id TEXT,
        trigger_mode TEXT NOT NULL DEFAULT 'all_or_any_fail',
        expected_count INTEGER NOT NULL DEFAULT 0,
        sealed INTEGER NOT NULL DEFAULT 0,
        notify_owner INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'waiting',
        trigger_reason TEXT DEFAULT '',
        review_task_id TEXT,
        owner_message_id INTEGER,
        summary TEXT DEFAULT '',
        results_json TEXT DEFAULT '[]',
        created_at TEXT NOT NULL,
        triggered_at TEXT,
        completed_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meetings (
        id TEXT PRIMARY KEY, topic TEXT NOT NULL, host_role TEXT NOT NULL,
        participants_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'open',
        current_round INTEGER NOT NULL DEFAULT 0, max_rounds INTEGER NOT NULL DEFAULT 2 CHECK(max_rounds BETWEEN 1 AND 3),
        cwd TEXT DEFAULT '', ref_files_json TEXT DEFAULT '[]', objective_id TEXT, whiteboard_path TEXT DEFAULT '',
        summary TEXT DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS meeting_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT NOT NULL REFERENCES meetings(id),
        round INTEGER NOT NULL DEFAULT 0, entry_type TEXT NOT NULL, speaker_role TEXT NOT NULL,
        speaker_name TEXT DEFAULT '', focus TEXT DEFAULT '', is_temp INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'done', content TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS entries_by_meeting ON meeting_entries(meeting_id, id);
      CREATE INDEX IF NOT EXISTS meetings_by_status ON meetings(status);

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        role_id TEXT NOT NULL,
        task_id TEXT,
        trigger_type TEXT NOT NULL,
        runtime TEXT NOT NULL,
        provider TEXT,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        activity TEXT DEFAULT '',
        prompt_preview TEXT DEFAULT '',
        output_text TEXT DEFAULT '',
        error_text TEXT DEFAULT '',
        input_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER,
        output_tokens INTEGER DEFAULT 0,
        token_accounting TEXT NOT NULL DEFAULT 'delta',
        duration_ms INTEGER DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );

      CREATE TABLE IF NOT EXISTS run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload_json TEXT DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        task_id TEXT,
        objective_id TEXT,
        kind TEXT NOT NULL DEFAULT 'chat',
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trigger_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role_id TEXT NOT NULL,
        trigger_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        reason TEXT NOT NULL,
        tokens_saved_estimate INTEGER DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ceo_inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_role TEXT NOT NULL,
        task_id TEXT,
        priority TEXT NOT NULL DEFAULT 'routine',
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'unread',
        created_at TEXT NOT NULL,
        processed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS employee_sessions (
        role_id TEXT PRIMARY KEY,
        active_session_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        turn_count INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        context_hash TEXT
      );

      CREATE TABLE IF NOT EXISTS role_sessions (
        id TEXT PRIMARY KEY,
        role_id TEXT NOT NULL,
        title TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'topic',
        status TEXT NOT NULL DEFAULT 'active',
        runtime TEXT,
        provider_session_id TEXT,
        model_runtime TEXT,
        model_provider TEXT,
        model_id TEXT,
        model_thinking TEXT,
        context_hash TEXT,
        turn_count INTEGER NOT NULL DEFAULT 0,
        cwd TEXT DEFAULT '',
        resource_locks_json TEXT DEFAULT '[]',
        last_summary TEXT DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'owner',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        project_slug TEXT DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_role_sessions_role_status ON role_sessions(role_id, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS session_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        reset_by TEXT NOT NULL,
        reason TEXT DEFAULT '',
        archived_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_metrics_cache (
        runtime TEXT NOT NULL, session_id TEXT NOT NULL, source_path TEXT NOT NULL,
        role_id TEXT, mtime_ms INTEGER NOT NULL, size_bytes INTEGER NOT NULL, byte_offset INTEGER NOT NULL DEFAULT 0,
        uncached_input_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0, compact_count INTEGER NOT NULL DEFAULT 0,
        first_ts TEXT, last_ts TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY (runtime, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_session_metrics_role ON session_metrics_cache(role_id);
      CREATE INDEX IF NOT EXISTS idx_session_metrics_path ON session_metrics_cache(source_path);

      CREATE TABLE IF NOT EXISTS scheduler_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scheduler_jobs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        from_role TEXT NOT NULL,
        to_role TEXT NOT NULL,
        description TEXT NOT NULL,
        objective_id TEXT,
        cwd TEXT,
        new_session INTEGER NOT NULL DEFAULT 0,
        silent INTEGER DEFAULT 0,
        caller_session_id TEXT,
        target_session_id TEXT,
        parent_task_id TEXT,
        watch_file TEXT DEFAULT '',
        notify_role TEXT DEFAULT '',
        notify_session_id TEXT,
        schedule_type TEXT NOT NULL DEFAULT 'once',
        run_at TEXT NOT NULL,
        interval_sec INTEGER DEFAULT 0,
        daily_time TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        fire_count INTEGER NOT NULL DEFAULT 0,
        last_fired_at TEXT,
        last_task_id TEXT,
        last_error TEXT DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    if (!this.db.prepare("PRAGMA table_info(trigger_logs)").all().some(col => col.name === "sample_count")) {
      this.db.exec("ALTER TABLE trigger_logs ADD COLUMN sample_count INTEGER NOT NULL DEFAULT 1");
    }
    const runColumns = new Set(this.db.prepare("PRAGMA table_info(runs)").all().map(col => col.name));
    for (const [col, type] of [["cache_read_tokens", "INTEGER"], ["provider", "TEXT"], ["session_id", "TEXT"]]) {
      if (!runColumns.has(col)) this.db.exec(`ALTER TABLE runs ADD COLUMN ${col} ${type}`);
    }
    if (!runColumns.has("token_accounting")) {
      this.transaction(() => {
        this.db.exec("ALTER TABLE runs ADD COLUMN token_accounting TEXT NOT NULL DEFAULT 'delta'");
        this.db.exec("UPDATE runs SET token_accounting = 'cumulative' WHERE runtime = 'codex'");
      });
    }
    const schedCols = new Set(this.db.prepare("PRAGMA table_info(scheduler_jobs)").all().map(col => col.name));
    for (const [col, type] of [
      ["silent", "INTEGER DEFAULT 0"],
      ["caller_session_id", "TEXT"],
      ["target_session_id", "TEXT"],
      ["parent_task_id", "TEXT"],
      ["watch_file", "TEXT DEFAULT ''"],
      ["notify_role", "TEXT DEFAULT ''"],
      ["notify_session_id", "TEXT"],
    ]) {
      if (!schedCols.has(col)) this.db.exec(`ALTER TABLE scheduler_jobs ADD COLUMN ${col} ${type}`);
    }
    // Safe migration for pre-v4/v5 databases lacking tasks.objective_id or tasks.barrier_id
    const cols = new Set(this.db.prepare("PRAGMA table_info(tasks)").all().map((c) => c.name));
    for (const [col, type] of [
      ["objective_id", "TEXT"],
      ["barrier_id", "TEXT"],
      ["verify_cmd", "TEXT DEFAULT ''"],
      ["cwd", "TEXT"],
      ["caller_session_id", "TEXT"],
      ["target_session_id", "TEXT"],
      ["resource_locks_json", "TEXT DEFAULT '[]'"],
      ["independent", "INTEGER NOT NULL DEFAULT 0"],
      ["expects_callback", "INTEGER NOT NULL DEFAULT 0"],
      ["upstream_reported_at", "TEXT"],
    ]) {
      if (!cols.has(col)) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`);
    }
    const msgCols = new Set(this.db.prepare("PRAGMA table_info(messages)").all().map((c) => c.name));
    for (const [col, type] of [["objective_id", "TEXT"], ["session_id", "TEXT"], ["action", "TEXT"]]) {
      if (!msgCols.has(col)) this.db.exec(`ALTER TABLE messages ADD COLUMN ${col} ${type}`);
    }
    const roleSessCols = new Set(this.db.prepare("PRAGMA table_info(role_sessions)").all().map((c) => c.name));
    for (const [col, type] of [
      ["summary_normalized", "INTEGER NOT NULL DEFAULT 0"],
      ["model_runtime", "TEXT"],
      ["model_provider", "TEXT"],
      ["model_id", "TEXT"],
      ["model_thinking", "TEXT"],
    ]) {
      if (!roleSessCols.has(col)) this.db.exec(`ALTER TABLE role_sessions ADD COLUMN ${col} ${type}`);
    }
    if (!roleSessCols.has("project_slug")) {
      this.db.exec("ALTER TABLE role_sessions ADD COLUMN project_slug TEXT DEFAULT ''");
    }
    const barrierCols = new Set(this.db.prepare("PRAGMA table_info(delegation_barriers)").all().map((c) => c.name));
    if (!barrierCols.has("caller_session_id")) {
      this.db.exec("ALTER TABLE delegation_barriers ADD COLUMN caller_session_id TEXT");
    }
    if (!barrierCols.has("parent_task_id")) {
      this.db.exec("ALTER TABLE delegation_barriers ADD COLUMN parent_task_id TEXT");
    }
    const hadEmpCtxHash = this.db.prepare("PRAGMA table_info(employee_sessions)").all().some(c => c.name === "context_hash");
    if (!hadEmpCtxHash) {
      this.db.exec("ALTER TABLE employee_sessions ADD COLUMN context_hash TEXT");
      this.db.exec("UPDATE role_sessions SET context_hash = NULL WHERE kind = 'default' AND role_id IN (SELECT role_id FROM employee_sessions WHERE context_hash IS NULL)");
    }

    // Idempotently migrate legacy employee_sessions into default role_sessions rows
    this.db.exec(`
      INSERT OR IGNORE INTO role_sessions
        (id, role_id, title, kind, status, runtime, provider_session_id, context_hash, turn_count, created_by, created_at, updated_at)
      SELECT 'sess-default-' || role_id, role_id, '默认会话', 'default', 'active', runtime, active_session_id, context_hash, turn_count, 'system', created_at, updated_at
      FROM employee_sessions;
    `);

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS tasks_by_parent ON tasks(parent_id);
      CREATE INDEX IF NOT EXISTS runs_by_task ON runs(task_id);
      CREATE INDEX IF NOT EXISTS trigger_logs_by_source ON trigger_logs(role_id, trigger_id, id);
      CREATE INDEX IF NOT EXISTS events_by_run ON run_events(run_id, id);
      CREATE INDEX IF NOT EXISTS messages_by_time ON messages(channel, created_at, id);
      CREATE INDEX IF NOT EXISTS activity_by_task ON messages(task_id, channel, action) WHERE action IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_channel_session ON messages(channel, session_id, id);
      CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_caller_session ON tasks(caller_session_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_target_session ON tasks(target_session_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_created_by_status ON tasks(created_by, status);
      CREATE INDEX IF NOT EXISTS idx_barriers_parent_task ON delegation_barriers(parent_task_id);
      CREATE INDEX IF NOT EXISTS idx_role_sessions_project ON role_sessions(project_slug, role_id, status);
    `);

    ensureUsageRollupSchema(this.db);

    // Cleanup any zombie 'running' runs/tasks/barriers left over from previous crash/restart
    if (cleanupInterrupted) {
      this.cleanupInterruptedRuns();
      const now = this.now();
      this.db.prepare("UPDATE meeting_entries SET status='failed', content='服务重启，发言中断' WHERE status='speaking'").run();
      this.interruptedMeetings = this.db.prepare("UPDATE meetings SET status='aborted', closed_at=?, updated_at=? WHERE status IN ('running','converging') RETURNING id").all(now, now);
    }
  }

  cleanupInterruptedRuns() {
    return this.transaction(() => {
      const ts = this.now();
      this.db.prepare("UPDATE runs SET status = 'interrupted', activity = '因服务重启中断', ended_at = ? WHERE status = 'running'").run(ts);
      const interrupted = this.db.prepare(
        "UPDATE tasks SET status = 'failed', result_summary = COALESCE(result_summary, CASE WHEN status = 'queued' THEN '因服务重启中断（重启前尚未开始执行）' ELSE '因服务重启中断' END), updated_at = ? WHERE status IN ('running', 'queued') RETURNING id, title, created_by, assigned_to, objective_id, status, result_summary"
      ).all(ts);
      this.db.prepare(
        "UPDATE delegation_barriers SET status = 'failed', trigger_reason = CASE WHEN trigger_reason = '' THEN 'server_restart' ELSE trigger_reason END, summary = CASE WHEN summary = '' THEN '因服务重启中断' ELSE summary END, completed_at = COALESCE(completed_at, ?), updated_at = ? WHERE status IN ('collecting', 'waiting', 'triggered')"
      ).run(ts, ts);
      if (interrupted.length) {
        const pending = new Map(this.listPendingStartupTasks().map(task => [task.id, task]));
        for (const task of interrupted) {
          if (task.created_by === "system" && task.assigned_to === "ceo" && task.title.startsWith("[重启补偿唤醒]")) continue;
          pending.set(task.id, task);
        }
        this.savePendingStartupTasks([...pending.values()]);
      }
      return interrupted;
    });
  }

  cleanupTasksForDeletedRole(roleId, reason = "岗位已撤销，任务自动中止清理") {
    const ts = this.now();
    const pendingTasks = this.db
      .prepare("SELECT id FROM tasks WHERE assigned_to = ? AND status IN ('running', 'queued')")
      .all(roleId);
    const updStmt = this.db.prepare(
      "UPDATE tasks SET status = 'failed', result_summary = ?, updated_at = ? WHERE id = ?"
    );
    const cancelledTasks = [];
    for (const row of pendingTasks) {
      updStmt.run(reason, ts, row.id);
      const updated = this.getTask(row.id);
      if (updated) cancelledTasks.push(updated);
    }
    const runRes = this.db
      .prepare("UPDATE runs SET status = 'interrupted', activity = ?, ended_at = ? WHERE role_id = ? AND status = 'running'")
      .run(reason, ts, roleId);
    return {
      cancelledTasks,
      cancelledRunCount: Number(runRes.changes || 0),
    };
  }

  cleanupOrphanedRoleTasks(validRoleIds, reason = "关联岗位已不存在，任务自动清理") {
    const ts = this.now();
    const validSet = new Set(validRoleIds || []);
    const activeTasks = this.db.prepare("SELECT id, assigned_to FROM tasks WHERE status IN ('running', 'queued')").all();
    const updTask = this.db.prepare(
      "UPDATE tasks SET status = 'failed', result_summary = ?, updated_at = ? WHERE id = ?"
    );
    const cancelledTasks = [];
    for (const t of activeTasks) {
      if (!validSet.has(t.assigned_to)) {
        updTask.run(reason, ts, t.id);
        const updated = this.getTask(t.id);
        if (updated) cancelledTasks.push(updated);
      }
    }
    const activeRuns = this.db.prepare("SELECT id, role_id FROM runs WHERE status = 'running'").all();
    const updRun = this.db.prepare("UPDATE runs SET status = 'interrupted', activity = ?, ended_at = ? WHERE id = ?");
    let cancelledRunCount = 0;
    for (const r of activeRuns) {
      if (!validSet.has(r.role_id)) {
        updRun.run(reason, ts, r.id);
        cancelledRunCount += 1;
      }
    }
    return { cancelledTasks, cancelledRunCount };
  }

  now() {
    return new Date().toISOString();
  }

  close() {
    try {
      this.db.close();
    } catch {}
  }

  // --- Tasks ---
  createTask({
    id,
    parentId = null,
    objectiveId = null,
    barrierId = null,
    title,
    description,
    createdBy,
    assignedTo,
    depth = 0,
    verifyCmd = "",
    callerSessionId = null,
    targetSessionId = null,
    resourceLocks = [],
    independent = false,
    expectsCallback = false,
  }) {
    const ts = this.now();
    const locksJson = JSON.stringify(Array.isArray(resourceLocks) ? resourceLocks.filter(Boolean) : []);
    this.db
      .prepare(
        `INSERT INTO tasks (id, parent_id, objective_id, barrier_id, title, description, created_by, assigned_to, status, depth, turns, verify_cmd, caller_session_id, target_session_id, resource_locks_json, independent, expects_callback, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, parentId, objectiveId, barrierId, title, description, createdBy, assignedTo, depth, String(verifyCmd || ""), callerSessionId || null, targetSessionId || null, locksJson, independent ? 1 : 0, expectsCallback ? 1 : 0, ts, ts);
    return this.getTask(id);
  }

  getTask(id) {
    return this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
  }

  findActiveDelegation(fromRole, toRole) {
    return this.db.prepare(`SELECT id FROM tasks WHERE created_by = ? AND assigned_to = ?
      AND status IN ('queued', 'running') AND COALESCE(barrier_id, '') = '' AND id NOT GLOB 'collab-*'
      ORDER BY created_at DESC LIMIT 1`).get(fromRole, toRole);
  }

  _parsePage(limitOrOpts, defaultLimit) {
    if (typeof limitOrOpts === "object" && limitOrOpts !== null) {
      const limit = Number.isFinite(Number(limitOrOpts.limit)) && Number(limitOrOpts.limit) >= 1
        ? Math.floor(Number(limitOrOpts.limit))
        : defaultLimit;
      const offset = Number.isFinite(Number(limitOrOpts.offset)) && Number(limitOrOpts.offset) >= 0
        ? Math.floor(Number(limitOrOpts.offset))
        : 0;
      return { limit, offset };
    }
    const limit = Number.isFinite(Number(limitOrOpts)) && Number(limitOrOpts) >= 1
      ? Math.floor(Number(limitOrOpts))
      : defaultLimit;
    return { limit, offset: 0 };
  }

  listTasks(limitOrOpts = 80) {
    const { limit, offset } = this._parsePage(limitOrOpts, 80);
    return this.db.prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ? OFFSET ?").all(limit, offset);
  }

  listTasksByBarrier(barrierId) {
    return this.db
      .prepare("SELECT * FROM tasks WHERE barrier_id = ? ORDER BY created_at ASC, id ASC")
      .all(barrierId);
  }

  listChildTasks(parentId) {
    if (!parentId) return [];
    return this.db
      .prepare("SELECT * FROM tasks WHERE parent_id = ? ORDER BY created_at ASC, id ASC")
      .all(parentId);
  }

  listTasksCreatedBy(roleId, { activeOnly = false, excludeSelf = true } = {}) {
    if (!roleId) return [];
    const where = ["created_by = ?"];
    const args = [roleId];
    if (excludeSelf) {
      where.push("assigned_to != ?");
      args.push(roleId);
    }
    if (activeOnly) {
      where.push("status IN ('queued', 'running')");
    }
    return this.db
      .prepare(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY created_at ASC, id ASC`)
      .all(...args);
  }

  getLatestRunStartedAtByTasks(taskIds = []) {
    const ids = [...new Set((Array.isArray(taskIds) ? taskIds : []).filter(Boolean))];
    const map = new Map();
    if (!ids.length) return map;
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT task_id, MAX(started_at) AS started_at FROM runs WHERE task_id IN (${placeholders}) GROUP BY task_id`)
      .all(...ids);
    for (const r of rows) {
      if (r.task_id && r.started_at) map.set(r.task_id, r.started_at);
    }
    return map;
  }

  hasActiveOrRecentChildTask(parentTaskId, sinceIso) {
    return Boolean(parentTaskId && this.db.prepare(`
      SELECT 1 FROM tasks t WHERE t.parent_id = ? AND (
        t.status IN ('queued', 'running') OR t.updated_at >= ? OR EXISTS (
          SELECT 1 FROM runs r JOIN run_events e ON e.run_id = r.id
          WHERE r.task_id = t.id AND e.created_at >= ?
        )
      ) LIMIT 1`).get(parentTaskId, sinceIso, sinceIso));
  }

  tryClaimUpstreamReport(taskId) {
    if (!taskId) return false;
    const ts = this.now();
    const res = this.db
      .prepare("UPDATE tasks SET upstream_reported_at = ?, updated_at = ? WHERE id = ? AND upstream_reported_at IS NULL")
      .run(ts, ts, taskId);
    return Number(res.changes || 0) === 1;
  }

  updateTask(id, patch) {
    const existing = this.getTask(id);
    if (!existing) return null;
    this.db
      .prepare(`UPDATE tasks SET status = ?, turns = ?, result_summary = ?, artifacts_json = ?, updated_at = ? WHERE id = ?`)
      .run(
        patch.status ?? existing.status,
        patch.turns ?? existing.turns,
        patch.resultSummary ?? existing.result_summary,
        patch.artifacts ? JSON.stringify(patch.artifacts) : existing.artifacts_json,
        this.now(),
        id
      );
    return this.getTask(id);
  }

  // --- Delegation Barriers (Multi-department Async Fan-Out / Fan-In) ---
  _hydrateBarrier(row) {
    if (!row) return null;
    const tasks = this.listTasksByBarrier(row.id);
    const counts = {
      total: tasks.length,
      expected: Number(row.expected_count || 0),
      done: 0,
      failed: 0,
      running: 0,
      queued: 0,
    };
    for (const t of tasks) {
      if (t.status === "done") counts.done += 1;
      else if (t.status === "failed") counts.failed += 1;
      else if (t.status === "running") counts.running += 1;
      else counts.queued += 1;
    }
    let results = [];
    try {
      results = JSON.parse(row.results_json || "[]");
    } catch {
      results = [];
    }
    return {
      ...row,
      sealed: Boolean(row.sealed),
      notify_owner: Boolean(row.notify_owner),
      results,
      counts,
      taskIds: tasks.map((t) => t.id),
      roles: [...new Set(tasks.map((t) => t.assigned_to))],
    };
  }

  createBarrier({
    id,
    title,
    callerRole = "ceo",
    callerSessionId = null,
    parentTaskId = null,
    objectiveId = null,
    triggerMode = "all_or_any_fail",
    expectedCount = 0,
    sealed = false,
    notifyOwner = true,
  }) {
    const ts = this.now();
    const exp = Math.max(0, Math.floor(Number(expectedCount) || 0));
    const isSealed = Boolean(sealed || exp > 0);
    const initialStatus = isSealed ? "waiting" : "collecting";
    this.db
      .prepare(
        `INSERT INTO delegation_barriers
         (id, title, caller_role, caller_session_id, parent_task_id, objective_id, trigger_mode, expected_count, sealed, notify_owner, status, trigger_reason, summary, results_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '[]', ?, ?)`
      )
      .run(
        id,
        title || "多部门并行批次",
        callerRole,
        callerSessionId || null,
        parentTaskId || null,
        objectiveId,
        triggerMode,
        exp,
        isSealed ? 1 : 0,
        notifyOwner ? 1 : 0,
        initialStatus,
        ts,
        ts
      );
    return this.getBarrier(id);
  }

  listBarriersByParentTask(parentTaskId) {
    if (!parentTaskId) return [];
    const rows = this.db
      .prepare("SELECT * FROM delegation_barriers WHERE parent_task_id = ? ORDER BY created_at ASC, id ASC")
      .all(parentTaskId);
    return rows.map((r) => this._hydrateBarrier(r));
  }

  getBarrier(id) {
    const row = this.db.prepare("SELECT * FROM delegation_barriers WHERE id = ?").get(id);
    return this._hydrateBarrier(row);
  }

  listBarriers(limitOrOpts = 30) {
    const { limit, offset } = this._parsePage(limitOrOpts, 30);
    const rows = this.db
      .prepare("SELECT * FROM delegation_barriers ORDER BY created_at DESC LIMIT ? OFFSET ?")
      .all(limit, offset);
    return rows.map((r) => this._hydrateBarrier(r));
  }

  sealBarrier(id, { expectedCount = null } = {}) {
    const existing = this.db.prepare("SELECT * FROM delegation_barriers WHERE id = ?").get(id);
    if (!existing) return null;
    const tasks = this.listTasksByBarrier(id);
    const nextExpected =
      expectedCount !== null && expectedCount !== undefined
        ? Math.max(tasks.length, Math.floor(Number(expectedCount) || 0))
        : Math.max(tasks.length, Number(existing.expected_count || 0));
    const nextStatus = existing.status === "collecting" ? "waiting" : existing.status;
    this.db
      .prepare("UPDATE delegation_barriers SET sealed = 1, expected_count = ?, status = ?, updated_at = ? WHERE id = ?")
      .run(nextExpected, nextStatus, this.now(), id);
    return this.getBarrier(id);
  }

  tryClaimBarrierTrigger(id, { triggerReason, results = [] }) {
    const ts = this.now();
    const res = this.db
      .prepare(
        `UPDATE delegation_barriers
         SET status = 'triggered', trigger_reason = ?, results_json = ?, triggered_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('collecting', 'waiting')`
      )
      .run(triggerReason, JSON.stringify(results), ts, ts, id);
    return Number(res.changes || 0) === 1;
  }

  updateBarrier(id, patch = {}) {
    const existing = this.db.prepare("SELECT * FROM delegation_barriers WHERE id = ?").get(id);
    if (!existing) return null;
    const ts = this.now();
    this.db
      .prepare(
        `UPDATE delegation_barriers
         SET status = ?, trigger_reason = ?, review_task_id = ?, owner_message_id = ?,
             summary = ?, results_json = ?, completed_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.status ?? existing.status,
        patch.triggerReason !== undefined ? patch.triggerReason : existing.trigger_reason,
        patch.reviewTaskId !== undefined ? patch.reviewTaskId : existing.review_task_id,
        patch.ownerMessageId !== undefined ? patch.ownerMessageId : existing.owner_message_id,
        patch.summary !== undefined ? patch.summary : existing.summary,
        patch.results !== undefined ? JSON.stringify(patch.results) : existing.results_json,
        patch.completedAt !== undefined ? patch.completedAt : existing.completed_at,
        ts,
        id
      );
    return this.getBarrier(id);
  }

  // --- Runs & Events ---
  createRun({ id, roleId, taskId = null, sessionId = null, triggerType = "manual", runtime, provider = null, model, promptPreview = "", activity = "启动中..." }) {
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO runs (id, role_id, task_id, session_id, trigger_type, runtime, provider, model, status, activity, prompt_preview, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`
      )
      .run(id, roleId, taskId, sessionId || null, triggerType, runtime, provider, model, activity, promptPreview.slice(0, 500), ts);
    return this.getRun(id);
  }

  quotaRecoveryReceipts(taskId, triggerType) {
    if (!taskId) return [];
    const receipts = this.db.prepare("SELECT id, status, title, assigned_to FROM tasks WHERE parent_id = ? ORDER BY created_at").all(taskId)
      .map(row => ({ kind: "child", ...row }));
    const report = this.getCeoReportByTask(taskId);
    if (report) receipts.push({ kind: "report", id: report.id, content: report.content });
    if (triggerType === "async_delegate_callback") {
      const parentId = this.getTask(taskId)?.parent_id;
      const parent = parentId && this.getTask(parentId);
      if (parent && ["done", "failed"].includes(parent.status)) {
        receipts.push({ kind: "parent", id: parent.id, status: parent.status, summary: parent.result_summary });
      }
    }
    return receipts;
  }

  getTaskQuotaSwitch(taskId) {
    return taskId && this.db.prepare(`SELECT e.run_id, json_extract(e.payload_json, '$.target.model') AS target_model
      FROM run_events e JOIN runs r ON r.id = e.run_id
      WHERE r.task_id = ? AND e.event_type = 'model_quota_switch' LIMIT 1`).get(taskId);
  }

  setRunModel(runId, { runtime, model }) {
    this.db.prepare("UPDATE runs SET runtime = ?, model = ? WHERE id = ?").run(runtime, model, runId);
  }

  recordQuotaSwitch(runId, roleId, title, evidence) {
    return this.transaction(() => {
      const { taskId, target, reason } = evidence;
      if (this.getTaskQuotaSwitch(taskId)) return null;
      const item = this.addCeoInboxItem({ fromRole: roleId, taskId, title, summary: `run=${runId} task=${taskId || "无"}\n${reason}` });
      this.addRunEvent(runId, roleId, "model_quota_switch", title, { ...evidence, inboxItemId: item.id });
      this.setRunModel(runId, target);
      return item;
    });
  }

  getRun(id) {
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
  }

  updateRunActivity(id, activity) {
    this.db.prepare("UPDATE runs SET activity = ? WHERE id = ?").run(activity, id);
  }

  finishRun(id, { status, outputText = "", errorText = "", inputTokens = 0, outputTokens = 0, cacheReadTokens = null, durationMs = 0, activity = "" }) {
    this.db
      .prepare(
        `UPDATE runs SET status = ?, output_text = ?, error_text = ?, input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, duration_ms = ?, activity = ?, ended_at = ? WHERE id = ?`
      )
      .run(status, outputText, errorText, inputTokens, outputTokens, cacheReadTokens == null ? null : Number(cacheReadTokens), durationMs, activity, this.now(), id);
    return this.getRun(id);
  }

  getPiUltraUsage(now = new Date()) {
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const since = new Date(now.getTime() - 7 * 86_400_000).toISOString();
    return this.db.prepare(`SELECT COUNT(CASE WHEN started_at >= ? THEN 1 END) AS today, COUNT(*) AS last7Days
      FROM runs WHERE runtime IN ('pi', 'pi-gemini', 'pi-codex') AND provider = 'google-ai-ultra'
      AND started_at BETWEEN ? AND ?`).get(midnight, since, now.toISOString());
  }

  getAgyCacheStats(now = new Date()) {
    const query = this.db.prepare(`SELECT COUNT(*) AS totalRuns, COUNT(cache_read_tokens) AS coveredRuns,
      SUM(CASE WHEN cache_read_tokens IS NOT NULL THEN input_tokens END) AS inputTokens, SUM(cache_read_tokens) AS cacheReadTokens
      FROM runs WHERE runtime = 'antigravity-cli' AND status = 'completed' AND COALESCE(ended_at, started_at) BETWEEN ? AND ?`);
    const window = start => {
      const row = query.get(start.toISOString(), now.toISOString());
      const sum = row.inputTokens + row.cacheReadTokens;
      const hitRate = row.coveredRuns > 0 && sum > 0 ? row.cacheReadTokens / sum : null;
      return { ...row, hitRate, hitPct: hitRate === null ? null : Math.round(hitRate * 100) };
    };
    return { lastHour: window(new Date(now.getTime() - 3_600_000)), today: window(new Date(now.getFullYear(), now.getMonth(), now.getDate())) };
  }

  listRunsByRole(roleId, limit = 20) {
    return this.db.prepare("SELECT * FROM runs WHERE role_id = ? ORDER BY started_at DESC LIMIT ?").all(roleId, limit);
  }

  listRunsByTask(taskId) {
    return this.db.prepare("SELECT * FROM runs WHERE task_id = ? ORDER BY started_at DESC").all(taskId);
  }

  listRecentRuns(limit = 50) {
    return this.db.prepare("SELECT * FROM runs ORDER BY started_at DESC LIMIT ?").all(limit);
  }

  addRunEvent(runId, roleId, eventType, summary, payload = {}) {
    return this.db
      .prepare(`INSERT INTO run_events (run_id, role_id, event_type, summary, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(runId, roleId, eventType, summary, JSON.stringify(payload), this.now()).lastInsertRowid;
  }

  listRoleEvents(roleId, limit = 80) {
    return this.db.prepare("SELECT * FROM run_events WHERE role_id = ? ORDER BY id DESC LIMIT ?").all(roleId, limit).reverse();
  }

  listRoleRestoreEvents(roleId, activeRunId = null, limit = 100) {
    const recent = this.listRoleEvents(roleId, limit);
    if (!activeRunId) return recent;
    const seen = new Set(recent.map((e) => e.id));
    const steps = this.db
      .prepare("SELECT * FROM run_events WHERE role_id = ? AND run_id = ? AND event_type != 'message' ORDER BY id DESC LIMIT 120")
      .all(roleId, activeRunId);
    const missing = steps.filter((e) => !seen.has(e.id));
    return missing.length ? [...recent, ...missing].sort((a, b) => a.id - b.id) : recent;
  }

  listRunTraceEvents(runId, limit = 120) {
    return this.db
      .prepare("SELECT id, run_id, role_id, event_type, summary, payload_json, created_at FROM run_events WHERE run_id = ? AND event_type != 'message' ORDER BY id ASC LIMIT ?")
      .all(runId, limit);
  }

  listRoleTimelineRuns(roleId, { limit = 40, sessionId = null, beforeTs = null, beforeRunRowId = null } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 40));
    let where = `WHERE r.role_id = ? AND r.trigger_type NOT IN ('owner_chat','steer')
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.task_id = r.task_id AND m.channel = r.role_id AND m.action IS NOT NULL)`;
    const args = [roleId];
    if (sessionId) {
      where += " AND coalesce(r.session_id, ?) = ?";
      args.push(defaultRoleSessionId(roleId), sessionId);
    }
    if (beforeTs != null && beforeRunRowId != null) {
      where += " AND (r.started_at < ? OR (r.started_at = ? AND r.rowid <= ?))";
      args.push(beforeTs, beforeTs, Math.floor(Number(beforeRunRowId)));
    } else if (beforeTs != null) {
      where += " AND r.started_at <= ?";
      args.push(beforeTs);
    }
    args.push(safeLimit);
    return this.db
      .prepare(`
        SELECT r.rowid AS run_rowid, r.id, r.session_id, r.task_id, r.trigger_type, r.status,
               r.prompt_preview, r.output_text, r.error_text, r.started_at, r.ended_at,
               t.created_by AS task_created_by, t.title AS task_title, t.description AS task_description,
               pt.result_summary AS parent_result_summary,
               (SELECT COUNT(*) FROM run_events e WHERE e.run_id = r.id AND e.event_type != 'message') AS trace_count,
               (SELECT COUNT(*) FROM run_events e WHERE e.run_id = r.id AND e.event_type = 'tool_start') AS tool_count
        FROM runs r
        LEFT JOIN tasks t ON t.id = r.task_id
        LEFT JOIN tasks pt ON pt.id = t.parent_id
        ${where}
        ORDER BY r.started_at DESC, r.rowid DESC
        LIMIT ?
      `)
      .all(...args)
      .reverse();
  }

  getRunTimelineEntry(roleId, runId) {
    return this.db
      .prepare(`
        SELECT r.rowid AS run_rowid, r.id, r.session_id, r.task_id, r.trigger_type, r.status,
               r.prompt_preview, r.output_text, r.error_text, r.started_at, r.ended_at,
               t.created_by AS task_created_by, t.title AS task_title, t.description AS task_description,
               pt.result_summary AS parent_result_summary
        FROM runs r
        LEFT JOIN tasks t ON t.id = r.task_id
        LEFT JOIN tasks pt ON pt.id = t.parent_id
        WHERE r.role_id = ? AND r.id = ?
      `)
      .get(roleId, runId) || null;
  }

  activityTopic(taskId) {
    return taskId && this.db.prepare(`SELECT session_id FROM messages WHERE
      channel = 'ceo' AND task_id = ? AND action IS NOT NULL ORDER BY id LIMIT 1`).get(taskId)?.session_id;
  }

  chatRun(roleId, taskId, action) {
    return this.db.prepare(`SELECT r.id, r.status,
        (SELECT COUNT(*) FROM run_events WHERE run_id = r.id AND event_type != 'message') AS trace_count,
        (SELECT COUNT(*) FROM run_events WHERE run_id = r.id AND event_type = 'tool_start') AS tool_count
      FROM runs r WHERE r.role_id = ? AND r.task_id = ?
      ORDER BY r.rowid ${["delegate", "delegate_async", "batch", "ask", "ask_async"].includes(action) ? "ASC" : "DESC"} LIMIT 1`)
      .get(roleId, taskId);
  }

  getTimeoutEvidence(runId, { includeOwnerDirect = false } = {}) {
    const visibility = includeOwnerDirect ? "" : "AND COALESCE(json_extract(payload_json, '$.ownerDirect'), 0) != 1";
    const stages = filter => this.db.prepare(`
      SELECT id, event_type, summary FROM run_events WHERE run_id = ? ${visibility}
        AND trim(summary, char(9,10,11,12,13,32,160,12288)) != '' AND ${filter}
      ORDER BY id DESC LIMIT 2`).all(runId).reverse();
    const preferred = stages("event_type IN ('message', 'checkpoint', 'progress')");
    const conclusions = preferred.length ? preferred : stages(`
      event_type NOT IN ('tool_start','tool_end','usage','soft_timeout','soft_timeout_wrapup_injected','stuck_suspected')
      AND NOT (event_type = 'status' AND summary LIKE '启动 %')`);
    const tail = this.db.prepare(`SELECT event_type, summary FROM run_events WHERE run_id = ? ${visibility} ORDER BY id DESC LIMIT 3`)
      .all(runId).reverse();
    return { conclusions, tail };
  }

  // --- Messages ---
  addMessage({ channel, sender, recipient, taskId = null, objectiveId = null, sessionId = null, kind = "chat", content, action = null, createdAt = this.now() }) {
    return this.db
      .prepare(`INSERT INTO messages (channel, sender, recipient, task_id, objective_id, session_id, kind, content, created_at, action) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`)
      .get(channel, sender, recipient, taskId, objectiveId, sessionId || null, kind, content, createdAt, action);
  }

  listMessages(channel, limitOrOpts = 100) {
    const { limit } = this._parsePage(limitOrOpts, 100);
    const isObj = typeof limitOrOpts === "object" && limitOrOpts !== null;
    const beforeId = isObj && limitOrOpts.beforeId != null ? Number(limitOrOpts.beforeId) : null;
    const ownerOnly = isObj && limitOrOpts.ownerOnly ? " AND (m.sender = 'owner' OR m.recipient = 'owner')" : "";
    const view = isObj ? String(limitOrOpts.view || "").trim().toLowerCase() : "";
    const sessionId = isObj && limitOrOpts.sessionId ? String(limitOrOpts.sessionId).trim() : "";
    const where = ["m.channel = ?"];
    const args = [channel];
    // Only the owner chat APIs opt in. Activity never counts as a CEO delivery.
    const chat = isObj && limitOrOpts.chat;
    if (!chat) where.push("m.action IS NULL");
    if (view === "overview") {
      where.push("m.kind IN ('report', 'briefing', 'alert', 'decision', 'activity')");
    } else if (sessionId) {
      if (sessionId === defaultRoleSessionId(channel)) {
        where.push("(m.session_id = ? OR m.session_id IS NULL)");
        args.push(sessionId);
      } else {
        where.push("m.session_id = ?");
        args.push(sessionId);
      }
    }
    if (chat && limitOrOpts.beforeTs) {
      where.push("(m.created_at, m.id) <= (?, ?)");
      args.push(limitOrOpts.beforeTs, beforeId ?? Number.MAX_SAFE_INTEGER);
    } else if (Number.isFinite(beforeId)) {
      where.push("m.id < ?");
      args.push(Math.floor(beforeId));
    }
    const joinSelect = view === "overview"
      ? "SELECT m.*, COALESCE(rs.title, '默认会话') AS session_title FROM messages m LEFT JOIN role_sessions rs ON rs.id = m.session_id"
      : "SELECT m.* FROM messages m";
    return this.db
      .prepare(`${joinSelect} WHERE ${where.join(" AND ")}${ownerOnly} ORDER BY ${chat ? "m.created_at DESC, " : ""}m.id DESC LIMIT ?`)
      .all(...args, limit)
      .reverse();
  }

  getMessage(id) {
    const numId = Number(id);
    if (!Number.isFinite(numId)) return null;
    return this.db.prepare("SELECT * FROM messages WHERE id = ?").get(Math.floor(numId)) || null;
  }

  getCeoReportByTask(taskId) {
    return this.db.prepare("SELECT * FROM messages WHERE channel = 'ceo' AND kind = 'report' AND task_id = ? ORDER BY id LIMIT 1").get(taskId);
  }

  hasCeoReplyForTask(taskId) {
    return Boolean(taskId && this.db.prepare("SELECT 1 FROM messages WHERE channel = 'ceo' AND action IS NULL AND sender = 'ceo' AND task_id = ? LIMIT 1").get(taskId));
  }

  clearMessages(channel, { ownerOnly = false, sessionId = null } = {}) {
    const where = ["channel = ?"];
    const args = [channel];
    if (ownerOnly) where.push("(sender = 'owner' OR recipient = 'owner')");
    const cleanSess = typeof sessionId === "string" ? sessionId.trim() : "";
    if (cleanSess) {
      where.push(cleanSess === defaultRoleSessionId(channel) ? "(session_id = ? OR session_id IS NULL)" : "session_id = ?");
      args.push(cleanSess);
    } else {
      where.push("(session_id IS NULL OR session_id NOT IN (SELECT id FROM role_sessions WHERE role_id = ? AND status = 'archived'))");
      args.push(channel);
    }
    this.db.prepare(`DELETE FROM messages WHERE ${where.join(" AND ")}`).run(...args);
  }

  // --- CEO Inbox ---
  addCeoInboxItem({ fromRole, taskId = null, priority = "routine", title, summary, status = "unread" }) {
    const ts = this.now();
    const isProcessed = status === "processed";
    const res = this.db
      .prepare(
        `INSERT INTO ceo_inbox (from_role, task_id, priority, title, summary, status, created_at, processed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(fromRole, taskId, priority, title, summary, isProcessed ? "processed" : "unread", ts, isProcessed ? ts : null);
    return this.db.prepare("SELECT * FROM ceo_inbox WHERE id = ?").get(Number(res.lastInsertRowid));
  }

  listCeoInbox({ status = null, limit = 60, offset = 0, sessionId = null } = {}) {
    const safeLimit = Number.isFinite(Number(limit)) && Number(limit) >= 1 ? Math.floor(Number(limit)) : 60;
    const safeOffset = Number.isFinite(Number(offset)) && Number(offset) >= 0 ? Math.floor(Number(offset)) : 0;
    const cleanSess = typeof sessionId === "string" ? sessionId.trim() : "";
    if (cleanSess) {
      const where = ["(t.caller_session_id = ? OR t.target_session_id = ?)"];
      const args = [cleanSess, cleanSess];
      if (status) {
        where.unshift("ci.status = ?");
        args.unshift(status);
      }
      return this.db
        .prepare(
          `SELECT ci.* FROM ceo_inbox ci
           INNER JOIN tasks t ON t.id = ci.task_id
           WHERE ${where.join(" AND ")}
           ORDER BY ci.id DESC LIMIT ? OFFSET ?`
        )
        .all(...args, safeLimit, safeOffset);
    }
    return status
      ? this.db.prepare("SELECT * FROM ceo_inbox WHERE status = ? ORDER BY id DESC LIMIT ? OFFSET ?").all(status, safeLimit, safeOffset)
      : this.db.prepare("SELECT * FROM ceo_inbox ORDER BY id DESC LIMIT ? OFFSET ?").all(safeLimit, safeOffset);
  }

  listUnreadBriefingItems() {
    return this.db.prepare(`SELECT ci.* FROM ceo_inbox ci WHERE ci.status = 'unread' AND ${excludeQuotaNotice}
      ORDER BY ci.id DESC LIMIT 60`).all();
  }

  getCeoInboxItem(id) {
    const numId = Number(id);
    if (!Number.isFinite(numId)) return null;
    return this.db.prepare("SELECT * FROM ceo_inbox WHERE id = ?").get(Math.floor(numId)) || null;
  }

  updateCeoInboxSummary(id, summary) {
    this.db.prepare("UPDATE ceo_inbox SET summary = ? WHERE id = ?").run(summary, id);
  }

  listRecentUnreadTaskInbox({ withinMs = 2 * 60 * 60 * 1000, now = Date.now(), minId = 0, limit = 20 } = {}) {
    const cutoffIso = new Date(now - Math.max(0, Number(withinMs) || 0)).toISOString();
    const safeMinId = Number.isFinite(Number(minId)) ? Math.max(0, Math.floor(Number(minId))) : 0;
    const safeLimit = Number.isFinite(Number(limit)) && Number(limit) >= 1 ? Math.floor(Number(limit)) : 20;
    return this.db
      .prepare(
        `SELECT ci.*, t.status AS task_status, t.objective_id AS objective_id, t.created_by AS task_created_by, t.title AS task_title
         FROM ceo_inbox ci
         INNER JOIN tasks t ON t.id = ci.task_id
         WHERE ci.status = 'unread'
           AND ci.id > ?
           AND ci.from_role != 'ceo'
           AND ${excludeQuotaNotice}
           AND ci.task_id IS NOT NULL
           AND ci.task_id != ''
           AND t.status IN ('done', 'failed')
           AND (t.created_by = 'ceo' OR ci.priority = 'urgent' OR ci.title LIKE '[异步派单%')
           AND ci.created_at >= ?
         ORDER BY ci.id ASC
         LIMIT ?`
      )
      .all(safeMinId, cutoffIso, safeLimit);
  }

  markCeoInboxProcessed(ids) {
    if (!ids?.length) return;
    const ts = this.now();
    const stmt = this.db.prepare("UPDATE ceo_inbox SET status = 'processed', processed_at = ? WHERE id = ?");
    for (const id of ids) stmt.run(ts, id);
  }

  markCeoInboxProcessedByTaskIds(taskIds) {
    if (!taskIds?.length) return 0;
    const ts = this.now();
    const stmt = this.db.prepare(
      "UPDATE ceo_inbox SET status = 'processed', processed_at = ? WHERE task_id = ? AND status = 'unread'"
    );
    let updated = 0;
    for (const tid of taskIds) {
      if (!tid) continue;
      const res = stmt.run(ts, tid);
      updated += Number(res.changes || 0);
    }
    return updated;
  }

  archiveRoutineCeoInbox({ ids = null, olderThanHours = 0, includeUrgent = false } = {}) {
    const ts = this.now();
    const allowUrgent = Boolean(includeUrgent && Array.isArray(ids) && ids.length > 0);
    const where = allowUrgent ? ["status = 'unread'"] : ["status = 'unread'", "priority != 'urgent'"];
    const params = [ts];

    if (Array.isArray(ids) && ids.length > 0) {
      const validIds = ids.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0);
      if (validIds.length === 0) {
        const unreadCount = Number(
          this.db.prepare("SELECT COUNT(*) AS count FROM ceo_inbox WHERE status = 'unread'").get()?.count || 0
        );
        return { archivedCount: 0, unreadCount };
      }
      where.push(`id IN (${validIds.map(() => "?").join(", ")})`);
      params.push(...validIds);
    }

    const hours = Number(olderThanHours) || 0;
    if (hours > 0) {
      const cutoffIso = new Date(Date.now() - hours * 3600 * 1000).toISOString();
      where.push("created_at <= ?");
      params.push(cutoffIso);
    }

    const sql = `UPDATE ceo_inbox SET status = 'archived', processed_at = ? WHERE ${where.join(" AND ")}`;
    const res = this.db.prepare(sql).run(...params);
    const unreadCount = Number(
      this.db.prepare("SELECT COUNT(*) AS count FROM ceo_inbox WHERE status = 'unread'").get()?.count || 0
    );
    return {
      archivedCount: Number(res.changes || 0),
      unreadCount,
    };
  }

  // --- Persistent Employee Sessions ---
  listSessionMetricsCache() {
    return this.db.prepare("SELECT * FROM session_metrics_cache").all();
  }

  upsertSessionMetricsCache(rows, { scope = null, reset = false } = {}) {
    if (!rows.length && scope === null) return;
    const cols = "runtime session_id source_path role_id mtime_ms size_bytes byte_offset uncached_input_tokens cache_read_tokens output_tokens compact_count first_ts last_ts updated_at".split(" ");
    const save = this.db.prepare(`INSERT INTO session_metrics_cache (${cols.join(",")})
      VALUES (${cols.map(() => "?").join(",")}) ON CONFLICT(runtime, session_id) DO UPDATE SET
      ${cols.slice(2).map(c => `${c}=excluded.${c}`).join(",")}`);
    this.transaction(() => {
      if (reset) this.db.exec("DELETE FROM session_metrics_cache");
      for (const row of rows) save.run(...cols.map(c => row[c] ?? null));
      if (scope !== null) this.setSchedulerState("role_metrics_scope", scope);
    });
  }

  listMetricsSessionOwners() {
    return this.db.prepare(`SELECT runtime, session_id, role_id FROM session_history
      UNION ALL SELECT runtime, active_session_id, role_id FROM employee_sessions
      UNION ALL SELECT runtime, provider_session_id, role_id FROM role_sessions
        WHERE provider_session_id IS NOT NULL AND provider_session_id != '' AND runtime IS NOT NULL AND runtime != ''`).all();
  }

  // --- Role Sessions (Multi-Session Topics) ---
  _hydrateRoleSession(row) {
    if (!row) return null;
    let resourceLocks = [];
    try {
      const parsed = JSON.parse(row.resource_locks_json || "[]");
      if (Array.isArray(parsed)) resourceLocks = parsed.filter(Boolean).map(String);
    } catch {}
    return {
      ...row,
      resourceLocks,
      modelRuntime: row.model_runtime || null,
      modelProvider: row.model_provider || null,
      modelId: row.model_id || null,
      modelThinking: row.model_thinking || null,
    };
  }

  backfillRoleSessionModels(roles = [], resolveModel = null) {
    const roleMap = new Map(roles.filter((r) => r?.id).map((r) => [r.id, r]));
    const rows = this.db
      .prepare(
        `SELECT id, role_id, runtime, model_runtime, model_provider, model_id, model_thinking
         FROM role_sessions
         WHERE model_runtime IS NULL OR model_runtime = ''
            OR model_provider IS NULL OR model_provider = ''
            OR model_id IS NULL OR model_id = ''
            OR model_thinking IS NULL OR model_thinking = ''`
      )
      .all();
    if (!rows.length) return 0;
    const stmt = this.db.prepare(
      `UPDATE role_sessions
       SET model_runtime = ?, model_provider = ?, model_id = ?, model_thinking = ?
       WHERE id = ?`
    );
    let updated = 0;
    this.transaction(() => {
      for (const row of rows) {
        const role = roleMap.get(row.role_id);
        const hasPinnedRuntime = Boolean(String(row.model_runtime || "").trim());
        if (!hasPinnedRuntime && !role) continue;
        const resolved = resolveModel
          ? resolveModel(role || null, row)
          : {
              runtime: hasPinnedRuntime ? row.model_runtime : role?.runtime || null,
              provider: row.model_provider || (!hasPinnedRuntime ? role?.provider || null : null),
              model: row.model_id || (!hasPinnedRuntime ? role?.model || null : null),
              thinking: row.model_thinking || (!hasPinnedRuntime ? role?.thinking || null : null),
            };
        const nextRuntime = hasPinnedRuntime ? row.model_runtime : resolved?.runtime || null;
        const nextProvider = row.model_provider || resolved?.provider || null;
        const nextModel = row.model_id || resolved?.model || null;
        const nextThinking = row.model_thinking || resolved?.thinking || null;
        if (
          nextRuntime === row.model_runtime &&
          nextProvider === row.model_provider &&
          nextModel === row.model_id &&
          nextThinking === row.model_thinking
        ) {
          continue;
        }
        const info = stmt.run(nextRuntime, nextProvider, nextModel, nextThinking, row.id);
        updated += Number(info.changes || 0);
      }
    });
    return updated;
  }

  ensureDefaultRoleSession(
    roleId,
    { runtime = null, cwd = "", modelRuntime = null, modelProvider = null, modelId = null, modelThinking = null } = {}
  ) {
    const id = defaultRoleSessionId(roleId);
    const existing = this.getRoleSession(id);
    if (existing) return existing;
    const legacy = this.db.prepare("SELECT * FROM employee_sessions WHERE role_id = ?").get(roleId);
    const ts = this.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO role_sessions
         (id, role_id, title, kind, status, runtime, provider_session_id, model_runtime, model_provider, model_id, model_thinking, context_hash, turn_count, cwd, resource_locks_json, last_summary, created_by, created_at, updated_at)
         VALUES (?, ?, '默认会话', 'default', 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '', 'system', ?, ?)`
      )
      .run(
        id,
        roleId,
        legacy?.runtime || runtime || null,
        legacy?.active_session_id || null,
        modelRuntime || null,
        modelProvider || null,
        modelId || null,
        modelThinking || null,
        legacy?.context_hash || null,
        Number(legacy?.turn_count || 0),
        String(cwd || ""),
        legacy?.created_at || ts,
        legacy?.updated_at || ts
      );
    return this.getRoleSession(id);
  }

  getRoleSession(id) {
    if (!id) return null;
    return this._hydrateRoleSession(this.db.prepare("SELECT * FROM role_sessions WHERE id = ?").get(id) || null);
  }

  listRoleSessions(roleId, { includeArchived = false } = {}) {
    const where = includeArchived ? "WHERE role_id = ?" : "WHERE role_id = ? AND status = 'active'";
    return this.db
      .prepare(`SELECT * FROM role_sessions ${where} ORDER BY CASE WHEN kind = 'default' THEN 0 ELSE 1 END ASC, updated_at DESC`)
      .all(roleId)
      .map((r) => this._hydrateRoleSession(r));
  }

  countActiveTopicSessions(roleId) {
    return Number(
      this.db.prepare("SELECT COUNT(*) AS n FROM role_sessions WHERE role_id = ? AND kind = 'topic' AND status = 'active'").get(roleId)?.n || 0
    );
  }

  createRoleSession({
    id,
    roleId,
    title,
    kind = "topic",
    runtime = null,
    cwd = "",
    resourceLocks = [],
    createdBy = "owner",
    projectSlug = "",
    modelRuntime = null,
    modelProvider = null,
    modelId = null,
    modelThinking = null,
  }) {
    const ts = this.now();
    const locks = [...new Set((Array.isArray(resourceLocks) ? resourceLocks : []).map((s) => String(s || "").trim()).filter(Boolean))];
    const cleanProjectSlug = String(projectSlug || "").trim();
    this.db
      .prepare(
        `INSERT INTO role_sessions
         (id, role_id, title, kind, status, runtime, provider_session_id, model_runtime, model_provider, model_id, model_thinking, context_hash, turn_count, cwd, resource_locks_json, last_summary, created_by, created_at, updated_at, project_slug)
         VALUES (?, ?, ?, ?, 'active', ?, NULL, ?, ?, ?, ?, NULL, 0, ?, ?, '', ?, ?, ?, ?)`
      )
      .run(
        id,
        roleId,
        String(title || "新话题").trim(),
        kind,
        runtime || null,
        modelRuntime || null,
        modelProvider || null,
        modelId || null,
        modelThinking || null,
        String(cwd || ""),
        JSON.stringify(locks),
        createdBy || "owner",
        ts,
        ts,
        cleanProjectSlug
      );
    return this.getRoleSession(id);
  }

  updateRoleSession(id, patch = {}) {
    const existing = this.getRoleSession(id);
    if (!existing) return null;
    const ts = patch.updatedAt ?? this.now();
    const locks =
      patch.resourceLocks !== undefined
        ? JSON.stringify([...new Set((Array.isArray(patch.resourceLocks) ? patch.resourceLocks : []).map((s) => String(s || "").trim()).filter(Boolean))])
        : patch.resource_locks_json !== undefined
        ? patch.resource_locks_json
        : existing.resource_locks_json;
    const nextStatus = patch.status ?? existing.status;
    const archivedAt =
      patch.archivedAt !== undefined
        ? patch.archivedAt
        : nextStatus === "archived"
        ? existing.archived_at || ts
        : nextStatus === "active"
        ? null
        : existing.archived_at;
    const nextProjectSlug =
      patch.projectSlug !== undefined
        ? String(patch.projectSlug || "").trim()
        : patch.project_slug !== undefined
        ? String(patch.project_slug || "").trim()
        : String(existing.project_slug || "");
    const nextModelRuntime =
      patch.modelRuntime !== undefined ? patch.modelRuntime : patch.model_runtime !== undefined ? patch.model_runtime : existing.model_runtime;
    const nextModelProvider =
      patch.modelProvider !== undefined ? patch.modelProvider : patch.model_provider !== undefined ? patch.model_provider : existing.model_provider;
    const nextModelId =
      patch.modelId !== undefined ? patch.modelId : patch.model_id !== undefined ? patch.model_id : existing.model_id;
    const nextModelThinking =
      patch.modelThinking !== undefined ? patch.modelThinking : patch.model_thinking !== undefined ? patch.model_thinking : existing.model_thinking;
    this.db
      .prepare(
        `UPDATE role_sessions
         SET title = ?, status = ?, runtime = ?, provider_session_id = ?,
             model_runtime = ?, model_provider = ?, model_id = ?, model_thinking = ?,
             context_hash = ?, turn_count = ?, cwd = ?, resource_locks_json = ?,
             last_summary = ?, summary_normalized = ?, archived_at = ?, updated_at = ?, project_slug = ?
         WHERE id = ?`
      )
      .run(
        patch.title !== undefined ? String(patch.title).trim() || existing.title : existing.title,
        nextStatus,
        patch.runtime !== undefined ? patch.runtime : existing.runtime,
        patch.providerSessionId !== undefined ? patch.providerSessionId : existing.provider_session_id,
        nextModelRuntime ?? null,
        nextModelProvider ?? null,
        nextModelId ?? null,
        nextModelThinking ?? null,
        patch.contextHash !== undefined ? patch.contextHash : existing.context_hash,
        patch.turnCount !== undefined ? Number(patch.turnCount) : existing.turn_count,
        patch.cwd !== undefined ? String(patch.cwd || "") : existing.cwd,
        locks,
        patch.lastSummary !== undefined ? String(patch.lastSummary || "").slice(0, 80) : existing.last_summary,
        patch.lastSummary !== undefined ? Number(Boolean(patch.summaryNormalized)) : existing.summary_normalized,
        archivedAt,
        ts,
        nextProjectSlug,
        id
      );
    return this.getRoleSession(id);
  }

  upsertRoleSessionProvider({ sessionId, roleId, providerSessionId, runtime, contextHash, cwd, lastSummary }) {
    if (!providerSessionId) return null;
    const targetId = sessionId || defaultRoleSessionId(roleId);
    let existing = this.getRoleSession(targetId);
    if (!existing && targetId === defaultRoleSessionId(roleId)) {
      existing = this.ensureDefaultRoleSession(roleId, { runtime, cwd });
    }
    if (!existing) return null;
    const ts = this.now();
    const sameProvider = existing.provider_session_id && existing.provider_session_id === providerSessionId;
    const nextTurns = sameProvider ? Number(existing.turn_count || 0) + 1 : 1;
    const nextCtxHash = contextHash !== undefined ? contextHash : existing.context_hash;
    const updated = this.updateRoleSession(targetId, {
      runtime: runtime || existing.runtime,
      providerSessionId,
      contextHash: nextCtxHash,
      turnCount: nextTurns,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(lastSummary !== undefined ? { lastSummary } : {}),
      updatedAt: ts,
    });
    if (existing.kind === "default") {
      this.db
        .prepare(
          `INSERT INTO employee_sessions (role_id, active_session_id, runtime, turn_count, created_at, updated_at, context_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(role_id) DO UPDATE SET
             active_session_id = excluded.active_session_id, runtime = excluded.runtime,
             turn_count = excluded.turn_count, updated_at = excluded.updated_at, context_hash = excluded.context_hash`
        )
        .run(roleId, providerSessionId, runtime || existing.runtime || "", nextTurns, existing.created_at || ts, ts, nextCtxHash ?? null);
    }
    return updated;
  }

  resetRoleSessionProvider({ sessionId = null, roleId, resetBy = "owner", reason = "" }) {
    const targetId = sessionId || defaultRoleSessionId(roleId);
    const existing = this.getRoleSession(targetId);
    const legacy =
      !sessionId || existing?.kind === "default"
        ? this.db.prepare("SELECT * FROM employee_sessions WHERE role_id = ?").get(roleId)
        : null;
    const oldProviderId = existing?.provider_session_id || legacy?.active_session_id || null;
    const oldRuntime = existing?.runtime || legacy?.runtime || "";
    if (oldProviderId) {
      this.db
        .prepare(`INSERT INTO session_history (role_id, session_id, runtime, reset_by, reason, archived_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(roleId, oldProviderId, oldRuntime, resetBy, reason, this.now());
    }
    if (existing) {
      this.updateRoleSession(targetId, { providerSessionId: null, contextHash: null, turnCount: 0 });
    }
    if (!sessionId || existing?.kind === "default") {
      this.db.prepare("DELETE FROM employee_sessions WHERE role_id = ?").run(roleId);
    }
    return oldProviderId ? { role_id: roleId, active_session_id: oldProviderId, runtime: oldRuntime, id: targetId } : null;
  }

  archiveRoleSession(id) {
    const existing = this.getRoleSession(id);
    if (!existing) return null;
    if (existing.kind === "default") {
      throw Object.assign(new Error("默认兜底会话不可归档"), { status: 400 });
    }
    return this.updateRoleSession(id, { status: "archived", archivedAt: this.now() });
  }

  unarchiveRoleSession(id) {
    const existing = this.getRoleSession(id);
    if (!existing) return null;
    return this.updateRoleSession(id, { status: "active", archivedAt: null });
  }

  findActiveSessionByProject(roleId, projectSlug) {
    const slug = String(projectSlug || "").trim();
    if (!roleId || !slug) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM role_sessions
         WHERE role_id = ? AND project_slug = ? AND status = 'active'
         ORDER BY CASE WHEN kind = 'topic' THEN 0 ELSE 1 END ASC, updated_at DESC LIMIT 1`
      )
      .get(roleId, slug);
    return this._hydrateRoleSession(row || null);
  }

  archiveSessionsByProject(projectSlug) {
    const slug = String(projectSlug || "").trim();
    if (!slug) return [];
    const ts = this.now();
    const rows = this.db
      .prepare("SELECT * FROM role_sessions WHERE project_slug = ? AND status = 'active' AND kind != 'default'")
      .all(slug);
    if (!rows.length) return [];
    this.db
      .prepare("UPDATE role_sessions SET status = 'archived', archived_at = ?, updated_at = ? WHERE project_slug = ? AND status = 'active' AND kind != 'default'")
      .run(ts, ts, slug);
    return rows.map((r) => this._hydrateRoleSession({ ...r, status: "archived", archived_at: ts, updated_at: ts }));
  }

  archiveSessionsByRole(roleId) {
    const cleanRoleId = String(roleId || "").trim();
    if (!cleanRoleId) return [];
    const ts = this.now();
    const rows = this.db
      .prepare("SELECT * FROM role_sessions WHERE role_id = ? AND status = 'active'")
      .all(cleanRoleId);
    if (!rows.length) return [];
    this.db
      .prepare("UPDATE role_sessions SET status = 'archived', archived_at = ?, updated_at = ? WHERE role_id = ? AND status = 'active'")
      .run(ts, ts, cleanRoleId);
    return rows.map((r) => this._hydrateRoleSession({ ...r, status: "archived", archived_at: ts, updated_at: ts }));
  }

  findActiveChildSessionForCaller(callerSessionId, targetRoleId) {
    if (!callerSessionId || !targetRoleId) return null;
    const row = this.db
      .prepare(
        `SELECT rs.* FROM tasks t
         INNER JOIN role_sessions rs ON rs.id = t.target_session_id
         WHERE t.caller_session_id = ? AND t.assigned_to = ?
           AND rs.role_id = ? AND rs.status = 'active' AND rs.kind = 'topic'
         ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1`
      )
      .get(callerSessionId, targetRoleId, targetRoleId);
    return this._hydrateRoleSession(row || null);
  }

  findOriginatingSessionForChild(childSessionId, targetRoleId) {
    if (!childSessionId || !targetRoleId) return null;
    const child = this.getRoleSession(childSessionId);
    if (!child || child.kind !== "topic") return null;
    const rows = this.db
      .prepare(
        `SELECT DISTINCT t.caller_session_id FROM tasks t
         WHERE t.target_session_id = ?
           AND t.created_by = ?
           AND t.caller_session_id IS NOT NULL
         LIMIT 2`
      )
      .all(childSessionId, targetRoleId);
    if (rows.length !== 1) return null;
    const origin = this.getRoleSession(rows[0].caller_session_id);
    if (!origin || origin.role_id !== targetRoleId || origin.status !== "active") return null;
    return origin;
  }

  listStaleActiveTopicSessions(cutoffIso) {
    return this.db
      .prepare(
        `SELECT rs.* FROM role_sessions rs
         WHERE rs.kind = 'topic' AND rs.status = 'active' AND rs.updated_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM tasks t
             WHERE (t.caller_session_id = rs.id OR t.target_session_id = rs.id) AND t.status IN ('queued', 'running')
           )
           AND NOT EXISTS (
             SELECT 1 FROM delegation_barriers b
             WHERE b.caller_session_id = rs.id AND b.status IN ('collecting', 'waiting', 'triggered')
           )
           AND NOT EXISTS (
             SELECT 1 FROM scheduler_jobs j
             WHERE (j.caller_session_id = rs.id OR j.target_session_id = rs.id OR j.notify_session_id = rs.id) AND j.status = 'pending'
           )
           AND NOT EXISTS (
             SELECT 1 FROM runs r
             WHERE r.session_id = rs.id AND r.status = 'running'
           )
         ORDER BY rs.updated_at ASC`
      )
      .all(cutoffIso)
      .map((r) => this._hydrateRoleSession(r));
  }

  listPreCutoverRoleIds(cutoffIso) {
    return this.db.prepare("SELECT role_id, COUNT(*) AS runs FROM runs WHERE started_at < ? GROUP BY role_id").all(cutoffIso);
  }

  summarizeSessionMetrics(cutoffIso) {
    return this.db.prepare(`SELECT role_id, runtime, COUNT(*) AS sessions, MIN(first_ts) AS first_ts, MAX(last_ts) AS last_ts,
      SUM(uncached_input_tokens) AS uncached_input_tokens, SUM(cache_read_tokens) AS cache_read_tokens,
      SUM(output_tokens) AS output_tokens, SUM(compact_count) AS compact_count
      FROM session_metrics_cache WHERE role_id IS NOT NULL AND last_ts >= ? GROUP BY role_id, runtime`).all(cutoffIso);
  }

  getActiveSession(roleId) {
    const def = this.getRoleSession(defaultRoleSessionId(roleId));
    if (def?.provider_session_id) {
      return {
        role_id: roleId,
        active_session_id: def.provider_session_id,
        runtime: def.runtime,
        turn_count: def.turn_count,
        created_at: def.created_at,
        updated_at: def.updated_at,
        context_hash: def.context_hash,
        id: def.id,
      };
    }
    return this.db.prepare("SELECT * FROM employee_sessions WHERE role_id = ?").get(roleId) || null;
  }

  upsertActiveSession({ roleId, sessionId, runtime, contextHash }) {
    if (!sessionId) return null;
    this.upsertRoleSessionProvider({
      sessionId: defaultRoleSessionId(roleId),
      roleId,
      providerSessionId: sessionId,
      runtime,
      contextHash,
    });
    return this.getActiveSession(roleId);
  }

  resetActiveSession({ roleId, resetBy = "owner", reason = "" }) {
    return this.resetRoleSessionProvider({ roleId, resetBy, reason });
  }

  listSessionHistory(roleId, limit = 10) {
    return this.db.prepare("SELECT * FROM session_history WHERE role_id = ? ORDER BY id DESC LIMIT ?").all(roleId, limit);
  }

  // --- Persistent Scheduler State ---
  listPendingStartupTasks() {
    return JSON.parse(this.getSchedulerState(PENDING_STARTUP_TASKS) || "[]");
  }

  savePendingStartupTasks(tasks) {
    if (tasks.length) this.setSchedulerState(PENDING_STARTUP_TASKS, JSON.stringify(tasks));
    else this.deleteSchedulerState(PENDING_STARTUP_TASKS);
  }

  listPendingCeoReports() {
    return this.db.prepare("SELECT value FROM scheduler_state WHERE key GLOB 'pending_ceo_report:*' ORDER BY key")
      .all().map(row => JSON.parse(row.value));
  }

  transaction(work) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getSchedulerState(key) {
    const row = this.db.prepare("SELECT value FROM scheduler_state WHERE key = ?").get(key);
    return row ? row.value : null;
  }

  setSchedulerState(key, value) {
    const ts = this.now();
    this.db
      .prepare("INSERT OR REPLACE INTO scheduler_state (key, value, updated_at) VALUES (?, ?, ?)")
      .run(key, String(value ?? ""), ts);
  }

  deleteSchedulerState(key) {
    this.db.prepare("DELETE FROM scheduler_state WHERE key = ?").run(key);
  }

  deleteSchedulerStateByPrefix(prefix) {
    const clean = String(prefix || "");
    if (!clean) return;
    this.db.prepare("DELETE FROM scheduler_state WHERE key LIKE ? ESCAPE '\\'").run(
      `${clean.replace(/[\\%_]/g, "\\$&")}%`
    );
  }

  // --- Trigger logs & stats ---
  addTriggerLog(roleId, triggerId, outcome, reason, tokensSavedEstimate = 0) {
    // Keep the first sample. All further repeats update the second row atomically.
    this.db.prepare(`INSERT INTO trigger_logs (id, role_id, trigger_id, outcome, reason, tokens_saved_estimate, created_at)
      VALUES (CASE WHEN ? = 'skipped_0token' THEN (
        SELECT max(id) FROM (SELECT id, outcome, reason FROM trigger_logs WHERE role_id=? AND trigger_id=? ORDER BY id DESC LIMIT 2)
        HAVING count(*)=2 AND min(outcome='skipped_0token' AND reason=?)=1
      ) END, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at, sample_count=sample_count+1,
        tokens_saved_estimate=tokens_saved_estimate+excluded.tokens_saved_estimate`)
      .run(outcome, roleId, triggerId, reason, roleId, triggerId, outcome, reason, tokensSavedEstimate, this.now());
  }

  listTriggerLogs(limitOrOpts = 60) {
    const { limit, offset } = this._parsePage(limitOrOpts, 60);
    return this.db.prepare("SELECT * FROM trigger_logs ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?").all(limit, offset);
  }

  createMeeting({ id, topic, hostRole, participants, maxRounds, cwd, refFiles, objectiveId = null, whiteboardPath }) {
    const now = this.now();
    this.db.prepare(`INSERT INTO meetings (id, topic, host_role, participants_json, max_rounds, cwd,
      ref_files_json, objective_id, whiteboard_path, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, topic, hostRole, JSON.stringify(participants), maxRounds, cwd, JSON.stringify(refFiles), objectiveId, whiteboardPath, now, now);
    return this.getMeeting(id);
  }

  getMeeting(id) {
    const row = this.db.prepare("SELECT * FROM meetings WHERE id=?").get(id);
    if (!row) return null;
    const { participants_json, ref_files_json, ...meeting } = row;
    return { ...meeting, participants: JSON.parse(participants_json), refFiles: JSON.parse(ref_files_json) };
  }

  listMeetings({ status = null, limit = 30, offset = 0 } = {}) {
    const filter = status ? "WHERE status=?" : "";
    const args = status ? [status] : [];
    const { total } = this.db.prepare(`SELECT COUNT(*) AS total FROM meetings ${filter}`).get(...args);
    const meetings = this.db.prepare(`SELECT id, topic, host_role, status, current_round, max_rounds,
      json_array_length(participants_json) AS participant_count, updated_at FROM meetings ${filter}
      ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
    return { meetings, total, hasMore: offset + meetings.length < total };
  }

  countActiveMeetings() {
    return this.db.prepare("SELECT COUNT(*) AS n FROM meetings WHERE status IN ('running','converging')").get().n;
  }

  getActiveMeetingRoles() {
    const rows = this.db.prepare("SELECT host_role, participants_json FROM meetings WHERE status IN ('running','converging')").all();
    const roles = new Set();
    for (const row of rows) {
      roles.add(row.host_role);
      for (const p of JSON.parse(row.participants_json)) if (!p.isTemp) roles.add(p.roleId);
    }
    return [...roles];
  }

  updateMeeting(id, patch = {}) {
    const m = this.getMeeting(id);
    if (!m) return null;
    const { status, current_round, summary, closed_at } = { ...m, ...patch };
    this.db.prepare("UPDATE meetings SET status=?, current_round=?, summary=?, closed_at=?, updated_at=? WHERE id=?")
      .run(status, current_round, summary, closed_at, this.now(), id);
    return this.getMeeting(id);
  }

  addMeetingEntry(meetingId, { round, entry_type, speaker_role, speaker_name, focus = "", is_temp = false, status = "done", content = "" }) {
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO meeting_entries
      (meeting_id, round, entry_type, speaker_role, speaker_name, focus, is_temp, status, content, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(meetingId, round, entry_type, speaker_role, speaker_name, focus, Number(is_temp), status, content, this.now());
    return this.db.prepare("SELECT * FROM meeting_entries WHERE id=?").get(lastInsertRowid);
  }

  updateMeetingEntry(id, { status, content }) {
    return this.db.prepare("UPDATE meeting_entries SET status=?, content=? WHERE id=? RETURNING *").get(status, content, id);
  }

  listMeetingEntries(id) {
    return this.db.prepare("SELECT * FROM meeting_entries WHERE meeting_id=? ORDER BY id").all(id);
  }

  getCodexSessionUsageBaseline(providerSessionId, platformSessionId = null) {
    const cleanId = String(providerSessionId || "").trim();
    if (cleanId) {
      const raw = this.getSchedulerState(`codex_usage:${cleanId}`);
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object") return parsed;
        } catch {}
      }
    }
    const cleanPlatform = String(platformSessionId || "").trim();
    if (cleanPlatform) {
      const legacy = this.db
        .prepare(
          `SELECT input_tokens, output_tokens, cache_read_tokens FROM runs
           WHERE runtime = 'codex' AND session_id = ? AND token_accounting = 'cumulative'
             AND (input_tokens > 0 OR output_tokens > 0)
           ORDER BY started_at DESC, rowid DESC LIMIT 1`
        )
        .get(cleanPlatform);
      if (legacy) {
        return {
          inputTokens: Number(legacy.input_tokens || 0),
          outputTokens: Number(legacy.output_tokens || 0),
          cacheReadTokens: legacy.cache_read_tokens == null ? null : Number(legacy.cache_read_tokens),
        };
      }
    }
    return null;
  }

  saveCodexSessionUsageBaseline(providerSessionId, usage) {
    const cleanId = String(providerSessionId || "").trim();
    if (!cleanId || !usage) return;
    this.setSchedulerState(
      `codex_usage:${cleanId}`,
      JSON.stringify({
        inputTokens: Math.max(0, Number(usage.inputTokens || 0)),
        outputTokens: Math.max(0, Number(usage.outputTokens || 0)),
        cacheReadTokens: usage.cacheReadTokens == null ? null : Math.max(0, Number(usage.cacheReadTokens)),
      })
    );
  }

  listRunsForUsage() {
    return this.db
      .prepare(`
        SELECT rowid, id, role_id, session_id, runtime, model, status,
               input_tokens, cache_read_tokens, output_tokens, token_accounting,
               duration_ms, started_at
        FROM runs
        ORDER BY started_at, rowid
      `)
      .all();
  }

  queryUsage(options = {}) {
    return queryUsageFromDb(this.db, options);
  }

  rebuildUsageRollup() {
    return rebuildUsageRollup(this.db);
  }

  getStats() {
    const skipped = this.db
      .prepare("SELECT COALESCE(SUM(sample_count), 0) as count, COALESCE(SUM(tokens_saved_estimate), 0) as saved FROM trigger_logs WHERE outcome = 'skipped_0token'")
      .get();
    const woken = this.db.prepare("SELECT COUNT(*) as count FROM trigger_logs WHERE outcome = 'triggered'").get();
    const runs = this.db
      .prepare(`
        WITH cumulative_codex AS (
          SELECT
            input_tokens,
            output_tokens,
            LAG(input_tokens) OVER (
              PARTITION BY COALESCE(NULLIF(session_id, ''), id)
              ORDER BY started_at, rowid
            ) AS prev_in,
            LAG(output_tokens) OVER (
              PARTITION BY COALESCE(NULLIF(session_id, ''), id)
              ORDER BY started_at, rowid
            ) AS prev_out
          FROM runs
          WHERE runtime = 'codex' AND token_accounting = 'cumulative'
            AND (input_tokens > 0 OR output_tokens > 0)
        ),
        delta_runs AS (
          SELECT
            COALESCE(SUM(input_tokens), 0) AS inTok,
            COALESCE(SUM(output_tokens), 0) AS outTok
          FROM runs
          WHERE NOT (runtime = 'codex' AND token_accounting = 'cumulative')
        ),
        dedup_codex AS (
          SELECT
            COALESCE(SUM(CASE WHEN prev_in IS NULL OR input_tokens < prev_in OR output_tokens < prev_out THEN input_tokens ELSE input_tokens - prev_in END), 0) AS inTok,
            COALESCE(SUM(CASE WHEN prev_out IS NULL OR input_tokens < prev_in OR output_tokens < prev_out THEN output_tokens ELSE output_tokens - prev_out END), 0) AS outTok
          FROM cumulative_codex
        )
        SELECT
          (SELECT COUNT(*) FROM runs) AS count,
          delta_runs.inTok + dedup_codex.inTok AS inTok,
          delta_runs.outTok + dedup_codex.outTok AS outTok
        FROM delta_runs, dedup_codex
      `)
      .get();
    const unreadInbox = this.db.prepare("SELECT COUNT(*) as count FROM ceo_inbox WHERE status = 'unread'").get();

    return {
      activeMeetingsCount: this.countActiveMeetings(),
      prechecksSkipped: skipped.count,
      estimatedTokensSaved: skipped.saved,
      autoTriggeredRuns: woken.count,
      totalRuns: runs.count,
      totalInputTokens: runs.inTok,
      totalOutputTokens: runs.outTok,
      ceoInboxUnread: unreadInbox.count,
    };
  }

  // --- Scheduled Jobs (Native Persistent Dispatcher) ---
  _hydrateScheduledJob(row) {
    if (!row) return null;
    return {
      ...row,
      new_session: Boolean(row.new_session),
      parent_task_id: row.parent_task_id || null,
      watch_file: row.watch_file || "",
      notify_role: row.notify_role || "",
      notify_session_id: row.notify_session_id || null,
    };
  }

  createScheduledJob({
    id = null,
    title,
    fromRole,
    toRole,
    description,
    objectiveId = null,
    cwd = null,
    newSession = false,
    silent = fromRole === "ceo" && toRole === "ceo",
    callerSessionId = null,
    targetSessionId = null,
    parentTaskId = null,
    watchFile = "",
    notifyRole = "",
    notifySessionId = null,
    scheduleType = "once",
    runAt,
    intervalSec = 0,
    dailyTime = "",
    status = "pending",
  }) {
    const jobId = id || `sched-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO scheduler_jobs
         (id, title, from_role, to_role, description, objective_id, cwd, new_session, silent, caller_session_id, target_session_id, parent_task_id, watch_file, notify_role, notify_session_id, schedule_type, run_at, interval_sec, daily_time, status, fire_count, last_fired_at, last_task_id, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, '', ?, ?)`
      )
      .run(
        jobId,
        String(title || String(description || "").slice(0, 50)),
        fromRole,
        toRole,
        description,
        objectiveId,
        cwd,
        newSession ? 1 : 0,
        silent ? 1 : 0,
        callerSessionId || null,
        targetSessionId || null,
        parentTaskId || null,
        String(watchFile || "").trim(),
        String(notifyRole || "").trim(),
        notifySessionId || null,
        scheduleType,
        runAt,
        Number(intervalSec) || 0,
        dailyTime || "",
        status,
        ts,
        ts
      );
    return this.getScheduledJob(jobId);
  }

  countPendingSelfSchedules(roleId) {
    return this.db.prepare("SELECT COUNT(*) AS n FROM scheduler_jobs WHERE from_role = ? AND to_role = from_role AND status = 'pending'").get(roleId).n;
  }

  getScheduledJob(id) {
    const row = this.db.prepare("SELECT * FROM scheduler_jobs WHERE id = ?").get(id);
    return this._hydrateScheduledJob(row);
  }

  listScheduledJobs({ status = null, limit = 50, offset = 0 } = {}) {
    const page = this._parsePage({ limit, offset }, 50);
    const rows = status
      ? this.db
          .prepare(
            "SELECT * FROM scheduler_jobs WHERE status = ? ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END ASC, run_at ASC, created_at DESC LIMIT ? OFFSET ?"
          )
          .all(status, page.limit, page.offset)
      : this.db
          .prepare(
            "SELECT * FROM scheduler_jobs ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END ASC, run_at ASC, created_at DESC LIMIT ? OFFSET ?"
          )
          .all(page.limit, page.offset);
    return rows.map((r) => this._hydrateScheduledJob(r));
  }

  listDueScheduledJobs(nowIso = this.now()) {
    const rows = this.db
      .prepare("SELECT * FROM scheduler_jobs WHERE status = 'pending' AND (run_at <= ? OR COALESCE(watch_file, '') != '') ORDER BY run_at ASC")
      .all(nowIso);
    return rows.map((r) => this._hydrateScheduledJob(r));
  }

  updateScheduledJob(id, patch = {}) {
    const existing = this.db.prepare("SELECT * FROM scheduler_jobs WHERE id = ?").get(id);
    if (!existing) return null;
    const ts = this.now();
    this.db
      .prepare(
        `UPDATE scheduler_jobs
         SET title = ?, description = ?, objective_id = ?, cwd = ?, new_session = ?,
             caller_session_id = ?, target_session_id = ?, parent_task_id = ?,
             watch_file = ?, notify_role = ?, notify_session_id = ?,
             schedule_type = ?, run_at = ?, interval_sec = ?, daily_time = ?,
             status = ?, fire_count = ?, last_fired_at = ?, last_task_id = ?, last_error = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.title !== undefined ? patch.title : existing.title,
        patch.description !== undefined ? patch.description : existing.description,
        patch.objectiveId !== undefined
          ? patch.objectiveId
          : patch.objective_id !== undefined
          ? patch.objective_id
          : existing.objective_id,
        patch.cwd !== undefined ? patch.cwd : existing.cwd,
        patch.newSession !== undefined
          ? patch.newSession
            ? 1
            : 0
          : patch.new_session !== undefined
          ? patch.new_session
            ? 1
            : 0
          : existing.new_session,
        patch.callerSessionId !== undefined
          ? patch.callerSessionId || null
          : patch.caller_session_id !== undefined
          ? patch.caller_session_id || null
          : existing.caller_session_id || null,
        patch.targetSessionId !== undefined
          ? patch.targetSessionId || null
          : patch.target_session_id !== undefined
          ? patch.target_session_id || null
          : existing.target_session_id || null,
        patch.parentTaskId !== undefined
          ? patch.parentTaskId || null
          : patch.parent_task_id !== undefined
          ? patch.parent_task_id || null
          : existing.parent_task_id || null,
        patch.watchFile !== undefined
          ? String(patch.watchFile || "").trim()
          : patch.watch_file !== undefined
          ? String(patch.watch_file || "").trim()
          : existing.watch_file || "",
        patch.notifyRole !== undefined
          ? String(patch.notifyRole || "").trim()
          : patch.notify_role !== undefined
          ? String(patch.notify_role || "").trim()
          : existing.notify_role || "",
        patch.notifySessionId !== undefined
          ? patch.notifySessionId || null
          : patch.notify_session_id !== undefined
          ? patch.notify_session_id || null
          : existing.notify_session_id || null,
        patch.scheduleType ?? patch.schedule_type ?? existing.schedule_type,
        patch.runAt ?? patch.run_at ?? existing.run_at,
        patch.intervalSec !== undefined
          ? patch.intervalSec
          : patch.interval_sec !== undefined
          ? patch.interval_sec
          : existing.interval_sec,
        patch.dailyTime !== undefined
          ? patch.dailyTime
          : patch.daily_time !== undefined
          ? patch.daily_time
          : existing.daily_time,
        patch.status ?? existing.status,
        patch.fireCount !== undefined
          ? patch.fireCount
          : patch.fire_count !== undefined
          ? patch.fire_count
          : existing.fire_count,
        patch.lastFiredAt !== undefined
          ? patch.lastFiredAt
          : patch.last_fired_at !== undefined
          ? patch.last_fired_at
          : existing.last_fired_at,
        patch.lastTaskId !== undefined
          ? patch.lastTaskId
          : patch.last_task_id !== undefined
          ? patch.last_task_id
          : existing.last_task_id,
        patch.lastError !== undefined
          ? patch.lastError
          : patch.last_error !== undefined
          ? patch.last_error
          : existing.last_error,
        ts,
        id
      );
    return this.getScheduledJob(id);
  }

  cancelScheduledJob(id) {
    const existing = this.db.prepare("SELECT * FROM scheduler_jobs WHERE id = ?").get(id);
    if (!existing) return null;
    this.db
      .prepare("UPDATE scheduler_jobs SET status = 'cancelled', updated_at = ? WHERE id = ?")
      .run(this.now(), id);
    return this.getScheduledJob(id);
  }
}
