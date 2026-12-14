import { ASTRA } from "../shared/model-id.mjs";
import fs from "node:fs";
import path from "node:path";
import { resolveCompanyWorkDir, toCompanyRelativePath } from "../config/company-config.mjs";
import { runWorker } from "../execution/adapters/index.mjs";
import { loadRefFileAnchors, splitStringList } from "./delegation.mjs";
import { resolveAllowedWorkspaceDir } from "./file-guard.mjs";

const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const terminal = m => m.status === "closed" || m.status === "aborted";

function meetingById(orch, id) {
  const meeting = orch.db.getMeeting(id);
  if (!meeting) throw problem("会议不存在", 404);
  return meeting;
}

function heading(e) {
  if (e.entry_type === "owner_interjection") return "老板插话定调";
  if (e.entry_type === "summary") return "会议纪要与行动项";
  return `第 ${e.round} 轮 · ${e.speaker_name}${e.status === "failed" ? "（发言中断）" : ""}${e.is_temp ? "（临时专家）" : ""}${e.focus ? " · " + e.focus : ""}`;
}

const whiteboardName = id => `runtime/meetings/${id}.md`;

function portableWhiteboard(meeting) {
  if (!/^[a-z0-9-]+$/i.test(meeting.id)) return null;
  const name = whiteboardName(meeting.id);
  const recorded = (meeting.whiteboard_path || "").replaceAll("\\", "/");
  return recorded === name || recorded.endsWith("/" + name) ? name : null;
}

export function meetingView(meeting) {
  const relative = portableWhiteboard(meeting);
  return relative && relative !== meeting.whiteboard_path ? { ...meeting, whiteboard_path: relative } : meeting;
}

export function writeWhiteboard(meeting, entries, paths) {
  const relative = portableWhiteboard(meeting);
  if (!relative) return;
  const file = path.join(paths.companyDir, relative);
  const blocks = entries.map(e => `## ${heading(e)}\n\n${e.status === "speaking" ? "发言中…" : e.content}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".tmp", [`# ${meeting.topic}`, `主持人 ${meeting.host_role} · ${meeting.status}`, ...blocks, ""].join("\n\n"), { mode: 0o600 });
  fs.renameSync(file + ".tmp", file);
}

function publish(orch, id, patch, entry) {
  const meeting = meetingView(orch.db.updateMeeting(id, patch));
  writeWhiteboard(meeting, orch.db.listMeetingEntries(id), orch.paths);
  if (entry) orch.broadcast("meeting_entry", entry);
  orch.broadcast("meeting_updated", { meeting, activeMeetingRoles: orch.getActiveMeetingRoles(), activeMeetingsCount: orch.db.countActiveMeetings() });
  return meeting;
}

function discussionPrompt(m, entries, refs, summary) {
  const notes = entries.filter(e => e.entry_type === "owner_interjection");
  const board = entries.filter(e => summary ? e.entry_type !== "owner_interjection" && e.status !== "speaking" :
    e.entry_type === "host_note" || (e.entry_type === "statement" && e.status === "done" && e.round < m.current_round));
  return [
    notes.length && "老板定调（最高优先级）\n" + notes.map(e => e.content).join("\n"),
    "议题：" + m.topic, refs,
    ...board.map(e => heading(e) + "\n" + (summary ? e.content : e.content.slice(0, 1500))),
    summary ? "请通读白板并回应全部老板定调，用一屏纪要列出核心共识、未决分歧与下一步行动项。"
      : m.current_round === 1 ? "请独立提出你的立场和证据。"
      : "请回应老板定调，说明你赞同或质疑哪条论点，并补充代码或数据反证。",
    "仅作只读讨论。请直接给出发言，不调用公司协作命令，也不自行读取本场会议记录。",
  ].filter(Boolean).join("\n\n");
}

async function speak(orch, meeting, person, prompt, tempRuntime, summary = false) {
  const controllers = orch.activeMeetingControllers.get(meeting.id);
  const controller = new AbortController();
  controllers.add(controller);
  try {
    const triggerType = summary ? "meeting_summary" : "meeting_round";
    const opts = { prompt, cwd: resolveCompanyWorkDir(orch.paths.companyDir, meeting.cwd), stateless: true, triggerType };
    if (!person.isTemp) {
      return (await orch.executeRoleRun({ ...opts, roleId: person.roleId, queueTitle: "会议 · " + meeting.topic, meetingSignal: controller.signal, suppressCeoWake: true })).text;
    }
    const companyConfig = orch.configStore.loadConfig();
    const env = orch.configStore.loadLocalEnv();
    delete env.AGENT_COMPANY_WORKER_TOKEN;
    delete env.AGENT_COMPANY_AUTH_TOKEN;
    const runtime = tempRuntime || (orch.registry.get(meeting.host_role)?.runtime === "mock" || companyConfig.defaultRuntime === "mock" ? "mock" : "codex");
    const role = { id: person.roleId, name: person.name, tier: 3, runtime, model: ASTRA, thinking: "high",
      guardrails: { permissionMode: "read-only", allowedTools: ["read", "grep", "find", "ls"] } };
    return (await runWorker({ ...opts, role, paths: orch.paths, companyConfig, env, signal: controller.signal,
      systemPrompt: "你是参加本场会议的临时只读专家。请独立核查证据，只在白板发言。" })).text;
  } finally {
    controllers.delete(controller);
  }
}

async function runMeeting(orch, id, refs, tempRuntime) {
  const db = orch.db;
  let m = meetingById(orch, id);
  while (m.status === "running" && m.current_round < m.max_rounds) {
    m = publish(orch, id, { current_round: m.current_round + 1 });
    const prompt = discussionPrompt(m, db.listMeetingEntries(id), refs, false);
    const entries = m.participants.map(p => {
      const entry = db.addMeetingEntry(id, { round: m.current_round, entry_type: "statement", speaker_role: p.roleId,
        speaker_name: p.name, focus: p.focus, is_temp: p.isTemp, status: "speaking" });
      orch.broadcast("meeting_entry", entry);
      return entry;
    });
    writeWhiteboard(m, db.listMeetingEntries(id), orch.paths);
    const results = await Promise.allSettled(m.participants.map(async (p, i) => {
      let patch;
      try {
        const content = await speak(orch, m, p, prompt + "\n\n本次视角：" + (p.focus || p.name), tempRuntime);
        patch = { content, status: "done" };
      } catch (err) {
        patch = { content: err.message, status: "failed" };
      }
      if (meetingById(orch, id).status === "running") publish(orch, id, {}, db.updateMeetingEntry(entries[i].id, patch));
    }));
    const failed = results.find(r => r.status === "rejected");
    if (failed) throw failed.reason;
    m = meetingById(orch, id);
  }
  if (m.status === "running") m = publish(orch, id, { status: "converging" });
  while (m.status === "converging") {
    const entries = db.listMeetingEntries(id);
    const host = { roleId: m.host_role };
    let content;
    try {
      content = await speak(orch, m, host, discussionPrompt(m, entries, refs, true), tempRuntime, true);
    } catch (err) {
      m = meetingById(orch, id);
      if (terminal(m)) break;
      if (err.code === "ABORTED" && db.listMeetingEntries(id).at(-1)?.id !== entries.at(-1)?.id) continue;
      throw err;
    }
    m = meetingById(orch, id);
    if (m.status !== "converging") break;
    // A direction received while the host was writing must reach the final minutes.
    if (db.listMeetingEntries(id).at(-1)?.id !== entries.at(-1)?.id) continue;
    const summary = db.addMeetingEntry(id, { round: m.current_round, entry_type: "summary",
      speaker_role: m.host_role, speaker_name: orch.registry.get(m.host_role)?.name || m.host_role, content });
    orch.memoryStore?.appendJournal({ roleId: m.host_role, text: `会议《${m.topic}》\n${content.slice(0, 1500)}\n白板：${whiteboardName(m.id)}` });
    m = publish(orch, id, { status: "closed", summary: content, closed_at: db.now() }, summary);
  }
  return m;
}

function launch(orch, meeting, refs, tempRuntime) {
  if (orch.disposed) return null;
  const id = meeting.id;
  const existing = orch.activeMeetingPromises.get(id);
  if (existing) return existing;
  const exec = orch._registerActiveExecution({ roleId: meeting.host_role, taskId: id, triggerType: "meeting" });
  orch.activeMeetingControllers.set(id, new Set());
  const promise = Promise.resolve().then(() => runMeeting(orch, id, refs, tempRuntime)).catch(err => {
    return abortMeeting(orch, id, { requestedBy: meeting.host_role, reason: err.message });
  }).finally(() => {
    orch.activeMeetingPromises.delete(id);
    orch.activeMeetingControllers.delete(id);
    orch._finishActiveExecution(exec);
  });
  orch.activeMeetingPromises.set(id, promise);
  return promise;
}

export function startMeeting(orch, { topic, hostRole = "ceo", participants = [], tempExperts = [], rounds = 2,
  refFiles = [], cwd = null, callerCwd, autoRun = true, tempRuntime = null, requestedBy = "owner", sync = false } = {}) {
  if (orch.isDraining() || orch.disposed) throw problem("系统正在排空，暂不接受新会议", 503);
  if (typeof topic !== "string" || !topic.trim()) throw problem("请填写会议议题");
  if (!orch.registry.get(hostRole)) throw problem("主持岗位不存在");
  if (tempRuntime && !["mock", "codex"].includes(tempRuntime)) throw problem("临时专家运行时无效");
  const people = splitStringList(participants, "参会岗位").map(spec => {
    const [rawRole, ...rest] = spec.split(":");
    const role = orch.registry.get(rawRole.trim());
    if (!role) throw problem(`参会岗位不存在：${rawRole}`);
    return { roleId: role.id, name: role.name, focus: rest.join(":").trim(), isTemp: false };
  });
  if (new Set(people.map(p => p.roleId)).size !== people.length) throw problem("参会岗位重复");
  for (const name of splitStringList(tempExperts, "临时专家")) {
    people.push({ roleId: orch._uid("meeting-expert"), name, focus: name, isTemp: true });
  }
  if (!people.length) throw problem("请至少选择一名参会者");
  if (sync && (hostRole === requestedBy || people.some(p => p.roleId === requestedBy)) &&
      orch.getEmployeeState(requestedBy)?.activeCount >= (orch.registry.get(requestedBy)?.maxConcurrency || 1)) {
    throw problem("调用岗位的执行槽已满，请异步发起会议以释放当前槽位", 409);
  }
  const opts = { paths: orch.paths, companyConfig: orch.configStore.loadConfig(), cwd: orch.paths.companyDir };
  cwd = resolveAllowedWorkspaceDir(cwd || callerCwd || orch.paths.companyDir, opts);
  refFiles = splitStringList(refFiles, "参考文件", true);
  const refs = loadRefFileAnchors(refFiles, { ...opts, cwd });
  const id = orch._uid("meeting");
  const meeting = orch.db.createMeeting({ id, topic: topic.trim(), hostRole, participants: people,
    cwd: toCompanyRelativePath(orch.paths.companyDir, cwd), refFiles,
    maxRounds: Math.min(3, Math.max(1, Math.floor(Number(rounds) || 2))), whiteboardPath: whiteboardName(id) });
  const current = publish(orch, id, { status: autoRun === false ? "open" : "running" });
  return { ok: true, meeting: current, runPromise: autoRun === false ? null : launch(orch, meeting, refs, tempRuntime) };
}

function stopSpeakers(orch, id, reason) {
  for (const controller of orch.activeMeetingControllers.get(id) || []) controller.abort(reason);
  for (const e of orch.db.listMeetingEntries(id)) {
    if (e.status === "speaking") orch.broadcast("meeting_entry", orch.db.updateMeetingEntry(e.id, { status: "failed", content: reason }));
  }
}

export function closeMeeting(orch, id, { summarize = true } = {}) {
  if (orch.disposed) throw problem("服务正在关闭", 503);
  const m = meetingById(orch, id);
  if (terminal(m) || (m.status === "converging" && summarize)) return m;
  stopSpeakers(orch, id, "主持人提前结会");
  const next = publish(orch, id, summarize ? { status: "converging" } : { status: "closed", closed_at: orch.db.now() });
  if (summarize) launch(orch, next, m.refFiles.join("\n"));
  return next;
}

export function abortMeeting(orch, id, { reason = "会议已中止", requestedBy = "owner" } = {}) {
  const m = meetingById(orch, id);
  if (terminal(m)) return m;
  if (typeof reason !== "string") throw problem("中止原因必须为文本");
  stopSpeakers(orch, id, reason);
  const entry = orch.db.addMeetingEntry(id, { round: m.current_round, entry_type: "host_note", speaker_role: requestedBy,
    speaker_name: requestedBy === "owner" ? "老板" : requestedBy, content: reason });
  return publish(orch, id, { status: "aborted", closed_at: orch.db.now() }, entry);
}

export function interjectMeeting(orch, id, { content, speakerRole = "owner", reopen = speakerRole === "owner" }) {
  if (orch.disposed) throw problem("服务正在关闭", 503);
  const m = meetingById(orch, id);
  if (m.status === "aborted") throw problem("会议已中止", 409);
  if (typeof content !== "string" || !content.trim()) throw problem("请填写发言内容");
  if (reopen && speakerRole !== "owner") throw problem("仅老板可重开已结会议", 403);
  const reconvene = m.status === "closed" && speakerRole === "owner" && Boolean(reopen);
  const entry = orch.db.addMeetingEntry(id, { round: m.current_round, speaker_role: speakerRole,
    speaker_name: speakerRole === "owner" ? "老板" : orch.registry.get(speakerRole)?.name || speakerRole,
    entry_type: speakerRole === "owner" ? "owner_interjection" : "host_note", content: content.trim() });
  const meeting = publish(orch, id, reconvene ? { status: "converging", closed_at: null } : {}, entry);
  if (reconvene) launch(orch, meeting, m.refFiles.join("\n"));
  return { ok: true, entry, meeting };
}
