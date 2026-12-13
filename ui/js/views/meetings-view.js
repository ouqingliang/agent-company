import { api } from "../api.js";
import { showToast } from "../desktop-ux.js";
import { esc, renderMarkdown } from "../markdown.js";
import { store } from "../store.js";

let list = [], selected = "", detail = null, version = 0;
const visible = () => store.selectedRoleId === "ceo" && store.activeTab === "meetings";
const post = (url, body) => api(url, { method: "POST", body: JSON.stringify(body) });
const onError = err => showToast(err.message, "error");
const urlFor = id => "/api/meetings/" + encodeURIComponent(id);
const roleName = id => store.employees.find(e => e.id === id)?.name || id;
const statusText = m => ({ open: "待开会", running: `进行中 · 第 ${m.current_round}/${m.max_rounds} 轮`,
  converging: "收敛中", closed: "已结会", aborted: "已中止" })[m.status];
const label = count => "🏛️ 会议室" + (count ? ` (${count})` : "");
export const meetingTabLabel = () => label(store.stats.activeMeetingsCount);

export async function refreshMeetings(id = selected) {
  if (!visible()) return;
  const ticket = ++version;
  const page = await api("/api/meetings");
  const nextId = id || page.meetings[0]?.id || "";
  const result = nextId ? await api(urlFor(nextId)) : null;
  if (ticket !== version || !visible()) return;
  list = page.meetings;
  selected = nextId;
  detail = result;
  renderMeetings(document.getElementById("mainBody"));
}

export function meetingFeed(entries) {
  const groups = new Map();
  for (const e of entries) {
    if (e.entry_type === "summary") continue;
    if (!groups.has(e.round)) groups.set(e.round, []);
    const owner = e.entry_type === "owner_interjection";
    groups.get(e.round).push(`<article class="meeting-entry ${owner ? "meeting-owner" : ""}">
      <strong>${owner ? "👑 老板插话定调" : esc(e.speaker_name)}${e.is_temp ? " · 临时专家" : ""}</strong>
      ${e.status === "speaking" ? '<span class="meeting-speaking">发言中…</span>' :
        (e.status === "failed" ? '<span class="badge">发言中断</span>' : "") + renderMarkdown(e.content)}</article>`);
  }
  return [...groups].map(([round, items]) => `<section><h4>${round ? "第 " + round + " 轮" : "会前发言"}</h4>${items.join("")}</section>`).join("");
}

// Keep the same textarea node during live updates, including an active IME composition.
export function bindMeetingComposer(form, meeting, send) {
  const id = meeting?.id;
  form.hidden = !id || meeting.status === "aborted";
  if (form.hidden || form.dataset.meeting === id) return;
  form.dataset.meeting = id;
  const input = form.elements.content;
  input.value = store.meetingDrafts[id] || "";
  input.oninput = () => { store.meetingDrafts[id] = input.value; };
  input.onkeydown = e => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      form.requestSubmit();
    }
  };
  let sending = false;
  form.onsubmit = async e => {
    e.preventDefault();
    const text = input.value;
    if (sending || !text.trim()) return;
    sending = true;
    try {
      await send(id, text);
      if (store.meetingDrafts[id] === text) {
        delete store.meetingDrafts[id];
        if (form.dataset.meeting === id) input.value = "";
      }
    } catch (err) { onError(err); }
    finally { sending = false; }
  };
}

function mount(container) {
  const options = store.employees.map(e => `<option value="${esc(e.id)}"${e.id === "ceo" ? " selected" : ""}>${esc(e.name)}</option>`).join("");
  container.innerHTML = `<section class="meeting-room">
    <button class="primary" data-toggle>+ 发起会议</button>
    <form class="meeting-create" hidden>
      <label>议题<input name="topic" required></label><label>主持人<select name="hostRole">${options}</select></label>
      <fieldset><legend>常驻参会者</legend>${store.employees.map(e => `<label class="meeting-person"><input type="checkbox" name="participants" value="${esc(e.id)}">${esc(e.name)}</label>`).join("")}</fieldset>
      <label>临时专家（逗号分隔）<input name="experts"></label>
      <label>轮次<input name="rounds" type="number" min="1" max="3" value="2" required></label>
      <button class="primary">开始会议</button>
    </form>
    <div class="meeting-layout"><nav class="meeting-list" aria-label="会议列表"></nav>
    <section><div class="meeting-detail"></div><form class="meeting-composer" hidden>
      <label>老板插话定调<textarea name="content" rows="2"></textarea></label><button class="primary">发送</button>
    </form></section></div></section>`;
  const create = container.querySelector(".meeting-create");
  container.querySelector("[data-toggle]").onclick = () => {
    create.hidden = !create.hidden;
    if (create.hidden) return;
    create.elements.topic.focus();
  };
  create.onsubmit = async e => {
    e.preventDefault();
    const data = new FormData(create);
    const button = create.querySelector("button");
    button.disabled = true;
    try {
      const { meeting } = await post("/api/meetings", { topic: data.get("topic"), hostRole: data.get("hostRole"),
        participants: data.getAll("participants"), tempExperts: data.get("experts").split(",").map(v => v.trim()).filter(Boolean),
        rounds: Number(data.get("rounds")) });
      create.reset();
      create.hidden = true;
      selected = meeting.id;
      await refreshMeetings(selected);
    } catch (err) { onError(err); }
    finally { button.disabled = false; }
  };
}

export function renderMeetings(container) {
  if (!container.querySelector(".meeting-room")) mount(container);
  const nav = container.querySelector(".meeting-list");
  nav.innerHTML = list.map(m => `<button data-id="${esc(m.id)}" aria-current="${m.id === selected}">
    <strong>${esc(m.topic)}</strong><span>${esc(statusText(m))}</span>
    <small>${esc(roleName(m.host_role))} · ${m.participant_count} 人 · ${esc(new Date(m.updated_at).toLocaleString())}</small></button>`).join("") || "暂无会议";
  nav.onclick = e => {
    const id = e.target.closest("[data-id]")?.dataset.id;
    if (id) { selected = id; refreshMeetings(id).catch(onError); }
  };
  const m = detail?.meeting;
  const panel = container.querySelector(".meeting-detail");
  panel.innerHTML = m ? `<header><h3>${esc(m.topic)}</h3><span class="badge">${esc(statusText(m))}</span>
    <p>主持人 · ${esc(roleName(m.host_role))}</p>
    ${m.participants.map(p => `<span class="tag">${p.isTemp ? "临时专家 · " : ""}${esc(p.name)}${p.focus && p.focus !== p.name ? " · " + esc(p.focus) : ""}</span>`).join(" ")}
    <p><a class="md-doc-link" href="#" data-md-path="${esc(m.whiteboard_path)}">打开会议白板</a></p>
    ${["open", "running"].includes(m.status) ? '<button data-action="close">提前结会</button>' : ""}
    ${["open", "running", "converging"].includes(m.status) ? '<button data-action="abort">中止</button>' : ""}</header>
    ${m.summary ? `<article class="meeting-minutes"><h4>📋 会议纪要与行动项</h4>${renderMarkdown(m.summary)}</article>` : ""}
    ${meetingFeed(detail.entries)}` : "";
  panel.onclick = async e => {
    const action = e.target.closest("[data-action]")?.dataset.action;
    if (!action) return;
    try { await post(urlFor(m.id) + "/" + action, {}); await refreshMeetings(); } catch (err) { onError(err); }
  };
  bindMeetingComposer(container.querySelector(".meeting-composer"), m, async (id, content) => {
    await post(urlFor(id) + "/interject", { content });
    refreshMeetings().catch(onError);
  });
}
