import { api } from "../api.js";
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

export async function openPiProviders(root, signal, { accounts, initial, back, renderAccount }) {
  root.innerHTML = `<section class="pi-providers">
    <header class="services-toolbar"><h3>Pi · 登录与模型设置</h3>
      <button class="sm" type="button" data-close>返回插件</button></header>
    <p>使用同一 Pi 目录的岗位共享账号和密钥。默认模型用于 Pi 和新选用 Pi 的岗位，已有岗位保持原选择。</p>
    <form autocomplete="off"><fieldset hidden></fieldset></form>
    <p role="status">正在加载…</p>
  </section>`;
  const panel = root.querySelector(".pi-providers");
  const form = panel.querySelector("form"), fields = form.querySelector("fieldset");
  const status = panel.querySelector('[role="status"]');
  panel.querySelector("[data-close]").onclick = back;
  async function catalog(refresh = false) {
    store.runtimeCatalog = await api("/api/runtime-catalog?refresh=0");
    if (refresh) document.getElementById("edProvider")?.dispatchEvent(new Event("pi-catalog"));
    return store.runtimeCatalog.runtimes.pi;
  }
  let runtime;
  let data;
  function markEdited() {
    status.removeAttribute("data-status");
    status.textContent = "修改尚未保存。请保存后检查本地凭据。";
    for (const el of fields.querySelectorAll("[data-check], [data-default], #piModel")) el.disabled = true;
  }
  form.oninput = e => { if (!e.target.matches("#piChoice, #piModel")) markEdited(); };

  const isDefault = (provider, model) => runtime.hasSavedDefault && provider === runtime.defaultProvider && model === runtime.defaultModel;
  function showModels(id, readonly) {
    const models = runtime.models.filter(m => m.provider === id && !m.legacy);
    if (!models.length) return;
    fields.insertAdjacentHTML("beforeend", `<div class="pi-choice pi-default">
      <label>模型<select id="piModel">${models.map(m => {
        const selected = isDefault(id, m.id);
        const name = m.label === m.id ? m.id : m.label + " · " + m.id;
        return `<option value="${esc(m.id)}"${selected ? " selected" : ""}>${esc(name)}${selected ? "（默认）" : ""}</option>`;
      }).join("")}</select></label>
      ${readonly ? "" : '<button type="button" data-default>设为 Pi 默认模型</button>'}</div><p data-capabilities></p>`);
    const select = fields.querySelector("#piModel");
    const button = fields.querySelector("[data-default]");
    select.onchange = () => {
      const m = models.find(m => m.id === select.value);
      const levels = m.supportedThinking.filter(level => level !== "off");
      fields.querySelector("[data-capabilities]").textContent = [
        id === "openai-codex" && "来自 Codex 目录，实际可用性请试问确认",
        levels.length ? "推理档位 " + levels.join(" / ") : "不支持推理",
        m.contextWindow && "上下文 " + m.contextWindow + " token", m.maxTokens && "输出上限 " + m.maxTokens + " token",
      ].filter(Boolean).join(" · ");
      if (button) button.disabled = isDefault(id, m.id);
    };
    select.onchange();
    if (button) button.onclick = () => submit("default");
  }

  function paint(id) {
    const account = accounts.find(p => p.provider === id);
    const current = account || data.providers.find(p => p.provider === id);
    const custom = !account && !current?.builtin;
    const configured = current?.configured;
    status.textContent = current?.readonly ? "此项由外部配置管理，仅供查看。" : account ? "" :
      configured ? "已保存。可检查 Pi 是否识别该凭据。" : "保存后可在岗位中选择此服务商和模型。";
    status.removeAttribute("data-status");
    fields.hidden = false;
    const choice = p => `<option value="${esc(p.provider)}"${id === p.provider ? " selected" : ""}>${esc(p.label || titles[p.provider] || p.provider)}${p.configured ? " · 已保存" : ""}</option>`;
    fields.innerHTML = `<div class="pi-choice"><label>接入方式<select id="piChoice">
        <optgroup label="账号登录 · OAuth">${accounts.map(choice).join("")}</optgroup>
        <optgroup label="内置 API Key">${data.providers.filter(p => p.builtin).map(choice).join("")}</optgroup>
        <optgroup label="自定义服务">${data.providers.filter(p => !p.builtin).map(choice).join("")}
          <option value="" ${!current ? "selected" : ""}>新增自定义服务</option></optgroup>
      </select></label><button type="button" data-new>＋ 新增自定义</button></div>
      <p>${runtime.hasSavedDefault ? "当前默认" : "未设置 Pi 默认模型，岗位预选"} · ${esc(runtime.defaultProvider)} / ${esc(runtime.defaultModel)}</p>`;
    fields.querySelector("#piChoice").onchange = e => paint(e.target.value);
    fields.querySelector("[data-new]").onclick = () => paint("");
    if (current) showModels(id, current.readonly);
    if (account) {
      const target = document.createElement("div");
      fields.append(target);
      renderAccount(target, account);
    }
    if (account || current?.readonly) return;
    if (custom) fields.insertAdjacentHTML("beforeend", `
      ${current ? "" : '<button type="button" class="sm" data-template>填入 OpenAI 模板</button>'}
      <div class="pi-choice">
      <label>服务商 ID<input id="piId" required maxlength="64" pattern="[a-z][a-z0-9_\\-]*" placeholder="小写英文，如 my-team" value="${esc(id)}" ${current ? "readonly" : ""}></label>
      <label>协议<select id="piApi">${data.protocols.map(a => `<option ${current?.api === a ? "selected" : ""}>${esc(a)}</option>`).join("")}</select></label></div>
      <label>服务地址<input id="piBase" required type="url" maxlength="512" value="${esc(current?.baseUrl)}" placeholder="https://api.example.com/v1"></label>
      <p>请确认服务地址可信。改地址时需重新输入 Key。</p>`);
    else fields.insertAdjacentHTML("beforeend", `<p>${current.baseUrl ? "已指定服务地址 " + esc(current.baseUrl) :
      "使用 Pi 内置服务地址。"}</p>`);
    fields.insertAdjacentHTML("beforeend", `<label>API Key<input id="piKey" type="password" maxlength="4096" spellcheck="false"
      autocomplete="new-password" ${configured ? 'placeholder="留空沿用已保存的 Key"' : 'required placeholder="输入 API Key"'}></label>
      ${custom ? `<div data-models>${(current?.models || [{}]).map(piModelRow).join("")}</div>
        <button type="button" class="sm" data-add>＋ 添加模型</button>` : ""}
      <p>只检查本地凭据，不发送模型请求。请在岗位设置中选择 Pi 和对应的服务商。</p>
      <div class="service-actions"><button class="primary" type="submit">保存并检查</button>
      ${configured ? `<button type="button" data-check>重新检查</button>
        <button type="button" data-delete>删除${custom ? "服务商" : " Key"}</button>` : ""}</div>`);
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
      status.textContent = "服务商已存在，请从列表选择后编辑。";
      return;
    }
    const body = { action, provider };
    if (action === "default") body.model = fields.querySelector("#piModel").value;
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
    if (key) key.value = "";
    fields.disabled = true;
    panel.querySelector("[data-close]").disabled = true;
    status.removeAttribute("data-status");
    status.textContent = "正在处理…";
    try {
      const request = api(endpoint, { method: "POST", body: JSON.stringify(body) });
      delete body.apiKey;
      data = await request;
      if (action !== "check") runtime = await catalog(true);
      if (!panel.isConnected) return;
      paint(action === "delete" ? "deepseek" : provider);
      if (action === "default") {
        if (!isDefault(provider, body.model)) throw new Error("岗位目录与所选模型不一致，请刷新后核对 Pi 默认设置。");
        status.dataset.status = "green";
        status.textContent = "已更新 Pi 默认模型，已有岗位保持原选择。";
        return;
      }
      const ready = data.status === "ready";
      status.dataset.status = ready ? "green" : "yellow";
      status.textContent = action === "delete" ? "已删除，岗位模型目录已刷新。" :
        (action === "save" ? "已保存。 " : "") + (ready ? "Pi 本地凭据就绪。" :
          data.status === "missing" ? "未找到 Pi CLI，请在服务端安装后重新检查。" : "Pi 未确认凭据就绪，请检查 Key 或 CLI 配置。");
    } catch (error) { status.textContent = error.message; }
    finally { fields.disabled = panel.querySelector("[data-close]").disabled = false; }
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (!fields.disabled && fields.querySelector("#piKey")) submit("save");
  };
  try {
    [data, runtime] = await Promise.all([api(endpoint, { signal }), catalog()]);
    const preferred = [...accounts, ...data.providers].some(p => p.provider === runtime.defaultProvider);
    if (panel.isConnected) paint(initial || (preferred ? runtime.defaultProvider : accounts[0].provider));
  } catch (error) { status.textContent = error.message; }
}
