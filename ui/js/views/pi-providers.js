import { api, getAuthStatus } from "../api.js";
import { esc } from "../markdown.js";
import { store } from "../store.js";

const endpoint = "/api/pi/providers";
const titles = { deepseek: "DeepSeek", openai: "OpenAI", google: "Google", anthropic: "Anthropic" };

export function piModelRow(m = {}) {
  return `<div class="pi-model">
    <label>模型 ID<input required data-id maxlength="160" value="${esc(m.id)}" placeholder="模型 ID"></label>
    <label>显示名<input data-name maxlength="120" value="${esc(m.name)}" placeholder="可选"></label>
    <label>上下文上限<input data-context required type="number" min="1" max="100000000" value="${esc(m.contextWindow ?? 128000)}"></label>
    <label>输出上限<input data-output required type="number" min="1" value="${esc(m.maxTokens ?? 16384)}"></label>
    <label><input data-reasoning type="checkbox" ${m.reasoning ? "checked" : ""}> 推理</label>
    <button type="button" class="sm" data-remove>移除模型</button>
  </div>`;
}

export function mountPiProviders(refresh, signal) {
  const button = document.createElement("button");
  button.className = "sm";
  button.id = "piProviders";
  button.textContent = "Pi · API Key 与模型";
  refresh.before(button);
  button.onclick = () => openProviders(signal);
}

async function openProviders(signal) {
  const dialog = document.createElement("dialog");
  dialog.className = "pi-providers";
  dialog.setAttribute("aria-labelledby", "piTitle");
  dialog.innerHTML = `<header class="services-toolbar"><h3 id="piTitle">Pi · API Key 与模型</h3>
      <button class="sm" type="button" data-close>关闭</button></header>
    <p>Google AI Ultra 和 OpenAI Codex 沿用插件里的 OAuth 登录。这里管理服务端 Pi 的 API Key，使用同一 Pi 目录的岗位共享配置。</p>
    <form autocomplete="off"><fieldset hidden></fieldset></form>
    <p role="status">正在加载…</p>`;
  const form = dialog.querySelector("form"), fields = form.querySelector("fieldset");
  const status = dialog.querySelector('[role="status"]');
  const close = () => dialog.close();
  signal.addEventListener("abort", close, { once: true });
  dialog.querySelector("[data-close]").onclick = close;
  dialog.onclose = () => {
    signal.removeEventListener("abort", close);
    form.reset();
    dialog.remove();
  };
  document.body.append(dialog);
  dialog.showModal();
  let data;
  function markEdited() {
    status.removeAttribute("data-status");
    status.textContent = "修改尚未保存。请保存后检查本地凭据。";
    const check = fields.querySelector("[data-check]");
    if (check) check.disabled = true;
  }
  form.oninput = e => { if (e.target.id !== "piChoice") markEdited(); };
  function paint(id) {
    const current = data.providers.find(p => p.provider === id);
    const custom = !current?.builtin;
    const configured = current?.configured;
    const label = current?.readonly ? "由 Pi 管理，已保护原配置。请使用其他 Provider ID。" :
      configured ? "已保存。可检查 Pi 是否识别该凭据。" : "保存后可在新建或编辑岗位时选择 Pi 和对应模型。";
    status.textContent = label;
    status.removeAttribute("data-status");
    fields.hidden = false;
    fields.innerHTML = `<div class="pi-choice"><label>Provider<select id="piChoice">
        ${data.providers.map(p => `<option value="${esc(p.provider)}"${id === p.provider ? " selected" : ""}>${esc(titles[p.provider] || p.provider)}${p.configured ? " · 已保存" : ""}</option>`).join("")}
        <option value="" ${!current ? "selected" : ""}>新增自定义 Provider</option>
      </select></label><button type="button" data-new>＋ 新增自定义</button></div>`;
    fields.querySelector("#piChoice").onchange = e => paint(e.target.value);
    fields.querySelector("[data-new]").onclick = () => paint("");
    if (current?.readonly) return;
    if (custom) fields.insertAdjacentHTML("beforeend", `
      ${current ? "" : '<button type="button" class="sm" data-template>填入 OpenAI 模板</button>'}
      <div class="pi-choice">
      <label>Provider ID<input id="piId" required maxlength="64" pattern="[a-z][a-z0-9_\\-]*" placeholder="小写英文，如 my-team" value="${esc(id)}" ${current ? "readonly" : ""}></label>
      <label>协议<select id="piApi">${data.protocols.map(a => `<option ${current?.api === a ? "selected" : ""}>${esc(a)}</option>`).join("")}</select></label></div>
      <label>Base URL<input id="piBase" required type="url" maxlength="512" value="${esc(current?.baseUrl)}" placeholder="https://api.example.com/v1"></label>
      <p>请确认服务地址可信。改地址时需重新输入 Key。</p>`);
    else fields.insertAdjacentHTML("beforeend", `<p>${current.baseUrl ? "已指定服务地址 " + esc(current.baseUrl) :
      "使用 Pi 内置服务地址。"}${id === "deepseek" ? " 可选 deepseek-flash 和 deepseek-v4-pro。" : ""}</p>`);
    fields.insertAdjacentHTML("beforeend", `<label>API Key<input id="piKey" type="password" maxlength="4096" spellcheck="false"
      autocomplete="new-password" ${configured ? 'placeholder="留空沿用已保存的 Key"' : 'required placeholder="输入 API Key"'}></label>
      ${custom ? `<div data-models>${(current?.models || [{}]).map(piModelRow).join("")}</div>
        <button type="button" class="sm" data-add>＋ 添加模型</button>` : ""}
      <p>只检查本地凭据，不发送模型请求。请在岗位设置中选择 Pi 和对应的 Provider。</p>
      <div class="service-actions"><button class="primary" type="submit">保存并检查</button>
      ${configured ? `<button type="button" data-check>重新检查</button>
        <button type="button" data-delete>删除${custom ? " Provider" : " Key"}</button>` : ""}</div>`);
    if (custom) {
      const models = fields.querySelector("[data-models]");
      if (!current) fields.querySelector("[data-template]").onclick = () => {
        markEdited();
        fields.querySelector("#piKey").value = "";
        fields.querySelector("#piId").value = "my-openai";
        fields.querySelector("#piApi").value = "openai-responses";
        fields.querySelector("#piBase").value = "https://api.openai.com/v1";
        models.innerHTML = piModelRow({ id: "gpt-5.5", name: "GPT-5.5", reasoning: true, contextWindow: 272000, maxTokens: 128000 });
      };
      fields.querySelector("[data-add]").onclick = () => {
        markEdited();
        models.insertAdjacentHTML("beforeend", piModelRow());
      };
      models.onclick = e => {
        if (!e.target.matches("[data-remove]")) return;
        markEdited();
        e.target.closest(".pi-model").remove();
      };
    }
    if (configured) {
      fields.querySelector("[data-check]").onclick = () => submit("check");
      fields.querySelector("[data-delete]").onclick = () => {
        if (window.confirm("确认删除 " + id + (custom ? " 的模型和 Key" : " 的 Key") + "？已使用它的岗位可能无法运行。")) submit("delete");
      };
    }
  }

  async function submit(action) {
    const id = fields.querySelector("#piChoice").value;
    const provider = id || fields.querySelector("#piId").value.trim();
    const key = fields.querySelector("#piKey");
    if (!id && data.providers.some(p => p.provider === provider)) {
      key.value = "";
      status.textContent = "Provider 已存在，请从列表选择后编辑。";
      return;
    }
    const body = { action, provider };
    if (action === "save") {
      if (key.value) body.apiKey = key.value;
      if (fields.querySelector("#piApi")) {
        body.api = fields.querySelector("#piApi").value;
        body.baseUrl = fields.querySelector("#piBase").value.trim();
        body.models = [...fields.querySelectorAll(".pi-model")].map(row => ({
          id: row.querySelector("[data-id]").value.trim(), name: row.querySelector("[data-name]").value.trim(),
          reasoning: row.querySelector("[data-reasoning]").checked,
          contextWindow: row.querySelector("[data-context]").valueAsNumber, maxTokens: row.querySelector("[data-output]").valueAsNumber,
        }));
      }
    }
    key.value = "";
    fields.disabled = true;
    status.removeAttribute("data-status");
    status.textContent = "正在处理…";
    try {
      const request = api(endpoint, { method: "POST", body: JSON.stringify(body) });
      delete body.apiKey;
      data = await request;
      if (action !== "check") {
        store.runtimeCatalog = null;
        store.runtimeCatalog = await api("/api/runtime-catalog?refresh=0");
        document.getElementById("edProvider")?.dispatchEvent(new Event("pi-catalog"));
      }
      if (!dialog.open) return;
      paint(action === "delete" ? "deepseek" : provider);
      const ready = data.status === "ready";
      status.dataset.status = ready ? "green" : "yellow";
      status.textContent = action === "delete" ? "已删除，岗位模型目录已刷新。" :
        (action === "save" ? "已保存。 " : "") + (ready ? "Pi 本地凭据就绪。" :
          data.status === "missing" ? "未找到 Pi CLI，请在服务端安装后重新检查。" : "Pi 未确认凭据就绪，请检查 Key 或 CLI 配置。");
    } catch (error) { status.textContent = error.message; }
    finally { fields.disabled = false; }
  }

  form.onsubmit = event => { event.preventDefault(); submit("save"); };
  try {
    const auth = await getAuthStatus();
    if (!auth.authRequired || !auth.authenticated) {
      status.textContent = "请先启用控制台所有者认证并登录。";
      return;
    }
    data = await api(endpoint, { signal });
    if (dialog.open) paint("deepseek");
  } catch (error) { status.textContent = error.message; }
}
