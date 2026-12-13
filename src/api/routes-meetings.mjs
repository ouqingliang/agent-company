import { meetingView } from "../core/meetings.mjs";
import { getCallerRoleId, parseLimitOffset, readJsonBody, sendJson } from "./http-helpers.mjs";

export async function handleMeetingRoutes({ req, res, url, pathname, orchestrator: orch, db, registry, rejectIfDraining }) {
  const match = /^\/api\/meetings(?:\/([^/]+)(?:\/(interject|say|close|abort))?)?$/.exec(pathname);
  if (!match) return false;
  const [, id, action] = match;
  const meeting = id && db.getMeeting(id);
  if (id && !meeting) throw Object.assign(new Error("会议不存在"), { status: 404 });
  if (req.method === "GET" && !action) {
    if (id) {
      if (url.searchParams.get("wait") === "1") await orch.activeMeetingPromises.get(id);
      sendJson(res, 200, { meeting: meetingView(db.getMeeting(id)), entries: db.listMeetingEntries(id) });
    } else {
      sendJson(res, 200, { ...db.listMeetings({ ...parseLimitOffset(url, { defaultLimit: 30 }), status: url.searchParams.get("status") }),
        activeCount: db.countActiveMeetings() });
    }
    return true;
  }
  if (req.method !== "POST" || (id && !action)) return false;
  const body = await readJsonBody(req);
  if (orch.disposed) throw Object.assign(new Error("服务正在关闭"), { status: 503 });
  if (!body || typeof body !== "object" || Array.isArray(body)) throw Object.assign(new Error("会议参数必须为对象"), { status: 400 });
  const caller = getCallerRoleId(req, url, body);
  const manager = caller === "owner" || caller === "ceo" || registry.get(caller)?.tier === 2;
  const note = action === "interject" || action === "say";
  const host = meeting?.host_role === caller;
  if (note ? caller !== "owner" && !host : !manager && !host) {
    throw Object.assign(new Error("当前岗位无权执行此会议操作"), { status: 403 });
  }
  if ((!id || (note && caller !== "owner")) && rejectIfDraining()) return true;
  if (!id) {
    const { meeting } = orch.startMeeting({ ...body, requestedBy: caller });
    sendJson(res, 201, { ok: true, meeting });
  } else if (note) {
    sendJson(res, 200, orch.interjectMeeting(id, { content: body.content, reopen: body.reopen, speakerRole: caller }));
  } else {
    const updated = action === "abort" ? orch.abortMeeting(id, { requestedBy: caller, reason: body.reason })
      : orch.closeMeeting(id, { requestedBy: caller, summarize: body.summarize });
    sendJson(res, 200, { ok: true, meeting: updated });
  }
  return true;
}
