import { openPiProviders } from "./pi-providers.js";
import { api } from "../api.js";
import { showConfirm, showToast } from "../desktop-ux.js";
import { esc } from "../markdown.js";

const CONTROLS = { start: "启动", stop: "停止", restart: "重启" };
const CHECKED = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const post = (url, action, signal) => api(url + "/action", { method: "POST", body: JSON.stringify({ action }), signal });

const SITE_STATUS = { green: "在线", yellow: "待处理", red: "离线" };
const CATEGORY = { runtime: "AI 引擎", shared_auth: "共享鉴权", cluster: "集群", platform: "平台", local_tool: "本地工具", network: "网络" };

function removeButton(item, owner) {
  if (!owner) return "";
  return item.protected ? '<span class="plugin-protected">受保护</span>' :
    `<button type="button" class="sm" data-registration="remove" data-id="${esc(item.id)}">移除</button>`;
}

function inactiveCard(item) {
  return `<article class="service-card" data-service="${esc(item.id)}" data-inactive>
    <div class="service-head"><h4>${esc(item.name)}</h4><span class="service-status">未启用</span></div>
    <p>${item.section === "history" ? "历史登记" : "选配插件"} · 当前不探活</p>
    <div class="service-actions">${item.protected ? "" :
      `<button type="button" class="sm" data-registration="enable" data-id="${esc(item.id)}">启用</button>`}${removeButton(item, true)}</div>
  </article>`;
}

export function renderServiceCard(item, owner = true) {
  if (item.id === "pi" && item.options) {
    const accounts = item.options.filter(o => o.signedIn).map(o => o.label);
    const manage = !owner ? "<span>登录所有者账号后可管理</span>" : item.options.every(o => o.readonly) ?
      "<span>仅供查看</span>" : '<button class="sm primary" data-action="manage">登录与模型设置</button>';
    return `<article class="service-card plugin-card" data-service="pi">
      <div class="service-head"><h4>Pi</h4>${accounts.length ? `<span class="service-status" data-status="yellow">${esc(item.ttlText)}</span>` : ""}</div>
      <p class="service-purpose">使用 Google AI Ultra 或 OpenAI Codex 登录。</p>
      <p>支持 DeepSeek、OpenAI、Anthropic、Google 的 API Key 和自定义模型服务。</p>
      ${accounts.length ? `<p>已登录 · ${esc(accounts.join("、"))}</p>` : ""}
      <div class="service-actions">${manage}${removeButton(item, owner)}</div>
    </article>`;
  }
  if (item.options) return pluginCard(item, item.options[0], owner);
  const button = (action, label, primary = false) =>
    `<button type="button" class="sm${primary ? " primary" : ""}" data-action="${action}">${esc(label)}</button>`;
  const category = Object.hasOwn(CATEGORY, item.category) ? CATEGORY[item.category] : item.category;
  const sites = (item.sites || []).map(site =>
    `<li data-status="${esc(site.status)}">${esc(site.label)}<span> · ${esc(site.detail || SITE_STATUS[site.status])}</span></li>`).join("");
  const probed = Date.parse(item.probedAt);
  const date = Number.isFinite(probed) ? probed : Date.parse(item.checkedAt);
  let actions = "";
  switch (item.controlLevel) {
    case "green_controllable": actions = Object.entries(CONTROLS).map(([k, v]) => button(k, v)).join(""); break;
    case "green_qr_login": actions = button("start_qr_login", item.actionLabel || "扫码登录", true); break;
    case "green_pi_login": if (item.canLogin !== false) actions = button("start_pi_login", "账号登录", true); break;
    case "green_managed_session": actions = button("renew_session", item.actionLabel || "静默续期", true); break;
  }
  if (item.passwordLogin && item.controlLevel !== "red_readonly") actions += button("password_login", item.passwordLogin.label);
  if (item.canProbe) actions += button("probe_now", "立即探活");
  return `<article class="service-card" data-service="${esc(item.id)}">
    <div class="service-head"><h4>${esc(item.name)}</h4><span class="service-status" data-status="${esc(item.status)}">${esc(item.statusLabel)}</span></div>
    <p class="service-meta">${esc([category, item.ownerRole && "负责人 " + item.ownerRole].filter(Boolean).join("　·　"))}</p>
    ${item.purpose ? `<p class="service-purpose">${esc(item.purpose)}</p>` : ""}
    ${item.hint ? `<p class="service-purpose">${esc(item.hint)}</p>` : ""}
    ${sites ? `<ul class="service-sites" aria-label="站点状态">${sites}</ul>` : ""}
    <div class="service-facts">${item.statusLabel !== item.ttlText ? `<strong class="service-ttl">${esc(item.ttlText)}</strong>` : ""}
      <small>${Number.isFinite(probed) ? "最近探活" : "列表刷新"}　${Number.isFinite(date) ? CHECKED.format(date) : "—"}</small></div>
    ${owner ? `<div class="service-actions">${actions || "<span>外部只读</span>"}${removeButton(item, owner)}</div>` : ""}
  </article>`;
}

function pluginCard(item, option, owner, receipt, busy) {
  const { provider, label, missing, setup, install, login, embedded, signedIn, purpose, quota, sampledAt } = option;
  const read = item.id === "lark";
  const button = (action, text, primary = false) => `<button type="button" class="sm${primary ? " primary" : ""}" data-action="${action}">${esc(text)}</button>`;
  const result = receipt || option;
  const command = missing ? "npm install -g " + install : setup ? "lark-cli config init --new" : login;
  const installUrl = install.startsWith("https:") ? install : "https://www.npmjs.com/package/" + install;
  const canTry = owner && !option.readonly && !missing && !setup;
  const tryFirst = signedIn || provider === "gemini-cli";
  const authorize = canTry && embedded ? button("login", read ? "授权日历只读" : signedIn ? "重新登录" : "登录", !tryFirst) : "";
  const trial = canTry ? button("try", read ? "试读日历" : "试问一句", tryFirst) : "";
  const next = missing ? `<a href="${esc(installUrl)}" target="_blank" rel="noopener noreferrer">查看安装说明 ↗</a>` : "";
  const answer = receipt?.answer && (read ? "首批可见日历 " + receipt.answer + " 个" : label + " 回答 " + receipt.answer);
  const local = missing ? "在控制台所在机器上安装" : setup ? "配置飞书应用" : embedded ? "备用终端登录方式" : "在服务端终端登录";
  const details = missing && install.startsWith("https:") ? "" :
    `<details${missing || setup || (!embedded && !signedIn) ? " open" : ""}><summary>${local}</summary>
       <code>${esc(command)}</code> ${button("copy", "复制")}
       <p>${missing ? "安装后重新检测。" : setup ? "本人在官方网页完成配置，重新检测后再授权。" :
          provider === "gemini-cli" ? "启动后输入 /auth，选择账号并亲自授权，然后返回试问。" :
          "在服务端运行命令，亲自在官方页面确认。完成后重新检测。"}</p></details>`;
  return `<article class="service-card plugin-card" data-service="${esc(item.id)}">
    <div class="service-head"><h4>${esc(item.id === "pi" ? label : item.name)}</h4><span class="service-status" data-status="${esc(result.status)}">${esc(result.ttlText)}</span></div>
    <p class="service-purpose">${esc(purpose || "试问 17 + 25，确认后才发送固定问题，可能消耗额度。")}</p>
    ${result.hint ? `<p>${esc(result.hint)}</p>` : ""}
    ${quota ? `<p>历史额度 · ${sampledAt ? CHECKED.format(Date.parse(sampledAt)) : "采集时间未知"} · ${esc(quota)}</p>` : ""}
    ${details}
    ${receipt?.probedAt ? `<p role="status">${answer ? `<strong>${esc(answer)}</strong> · ` : ""}本次验证 ${CHECKED.format(Date.parse(receipt.probedAt))}</p>` : ""}
    <div class="service-actions">${busy ? button("cancel", "取消本次验证") :
      (option.readonly ? "<span>仅供查看</span>" : tryFirst ? trial + authorize : authorize + trial) + next + button("detect", "重新检测")}
      ${item.id === "pi" ? "" : removeButton(item, owner)}</div>
  </article>`;
}

export function renderPublicServices(root, signal, force = false, receipts = new Map(), account) {
  root.innerHTML = `<section class="services-panel">
    <header class="services-toolbar">
      <p id="servicesSummary" role="status">正在检查插件…</p>
      <details class="plugin-mode"><summary>如何切换模式</summary>
        在公司目录 services.json 中把 mode 设为 open，仅启用核心插件。改回 company 并刷新即可恢复公司插件。
        若 services.local.json 也设为 open，请一并恢复。切换模式不会启停服务。</details>
      <button class="sm" id="servicesRefresh">↻ 刷新状态</button>
    </header>
    <details class="plugin-owner" hidden><summary>当前仅供查看 · 如何启用所有者登录</summary>
      在公司目录的 .env.local 中设置 AGENT_COMPANY_AUTH_TOKEN。由管理员使配置生效，刷新控制台并使用该令牌登录。
      <button class="sm" id="pluginReload">重新进入控制台</button></details>
    <div class="plugin-list"></div>
  </section>`;
  const grid = root.querySelector(".plugin-list");
  const refresh = root.querySelector("#servicesRefresh");
  const summary = root.querySelector("#servicesSummary");
  root.querySelector("#pluginReload").onclick = () => window.location.reload();
  let entries = new Map(), acting = false, owner, mode, trial, management;
  const clock = setInterval(() => {
    for (const ttl of grid.querySelectorAll(".service-ttl")) {
      const item = entries.get(ttl.closest("[data-service]").dataset.service);
      if (item?.expiresAt && /^(余|已过期)/.test(item.ttlText)) ttl.textContent = timeLeft(item.expiresAt);
    }
  }, 60_000);
  signal.addEventListener("abort", () => clearInterval(clock), { once: true });

  async function load(force = false) {
    refresh.disabled = true;
    grid.inert = true;
    try {
      const response = await api("/api/services?plugins=1" + (force ? "&refresh=1" : ""), { signal });
      if (signal.aborted) return;
      ({ owner, mode, management } = response);
      root.querySelector(".plugin-owner").hidden = owner;
      if (!owner) receipts.clear();
      entries = new Map(response.services.map(item => [item.id, item]));
      if (account && owner && entries.has("pi")) managePi(account);
      else paint();
    } catch (error) {
      if (!signal.aborted) summary.textContent = error.message;
    } finally { refresh.disabled = false; grid.inert = false; }
  }

  function paint() {
    const services = [...entries.values()];
    const inactive = management?.inactive || [];
    const removed = inactive.filter(s => s.section === "removed");
    const paused = inactive.filter(s => s.section !== "removed");
    summary.textContent = (mode === "company" ? "公司模式" : "开源模式") + " · 已启用 " + services.length +
      (paused.length ? " · 未启用 " + paused.length : "");
    const cards = services.map(item => {
      if (!item.options || item.id === "pi") return renderServiceCard(item, owner);
      const option = item.options[0];
      return pluginCard(item, option, owner, receipts.get(option.provider), trial?.provider === option.provider);
    });
    grid.innerHTML = `<div class="services-grid">${cards.join("")}${paused.map(inactiveCard).join("")}</div>`;
    if (removed.length) grid.insertAdjacentHTML("beforeend", `<section class="removed-plugins">
      <h4>已移除插件 · ${removed.length}</h4>
      ${removed.map(item => `<div><span>${esc(item.name)}</span>
        <button type="button" class="sm" data-registration="restore" data-id="${esc(item.id)}">恢复</button></div>`).join("")}</section>`);
    refresh.disabled = Boolean(trial);
    if (trial) for (const control of grid.querySelectorAll('select, button:not([data-action="cancel"])')) control.disabled = true;
  }

  function managePi(initial) {
    clearInterval(clock);
    const item = entries.get("pi");
    openPiProviders(root, signal, {
      accounts: item.options, initial, back: () => renderPublicServices(root, signal, false, receipts),
      renderAccount(target, option) {
        const model = root.querySelector("#piModel");
        const repaint = () => {
          const receipt = receipts.get(option.provider);
          target.innerHTML = pluginCard(item, option, owner, receipt?.model === model.value ? receipt : null, Boolean(trial));
          for (const control of root.querySelectorAll("[data-close], [data-new], select")) control.disabled = Boolean(trial);
          const button = root.querySelector("[data-default]");
          if (button) button.hidden = Boolean(trial);
        };
        model.addEventListener("change", repaint);
        target.onclick = event => {
          const button = event.target.closest("button[data-action]");
          if (button) pluginAction(button, item, option, repaint);
        };
        repaint();
      },
    });
  }

  async function tryOnce(item, option, repaint) {
    const { provider, question, purpose, label } = option;
    const model = item.id === "pi" ? root.querySelector("#piModel").value : undefined;
    acting = true;
    try {
      if (!await showConfirm({ title: "使用 " + label + (model ? " · " + model : "") + (question ? " 试问" : " 试读"),
        message: question ? "只发送以下问题，可能消耗额度。「" + question + "」" : purpose,
        confirmText: question ? "发送试问" : "只读一次" }) || signal.aborted) return;
      const controller = new AbortController();
      trial = { provider, controller };
      receipts.set(provider, { model, ttlText: "正在验证…", status: "yellow" });
      repaint();
      const result = await api("/api/services/" + item.id + "/action", {
        method: "POST", signal: AbortSignal.any([signal, controller.signal]),
        body: JSON.stringify({ action: "try", provider, model, confirm: true }),
      });
      receipts.set(provider, { ...result, model });
    } catch (error) {
      receipts.set(provider, { model, ttlText: trial?.controller.signal.aborted ? "已取消 · 可重试" : "验证失败",
        status: "yellow", hint: error.name === "AbortError" ? "" : error.message });
    } finally { trial = null; acting = false; if (!signal.aborted) repaint(); }
  }

  async function pluginAction(button, item, option, repaint) {
    const action = button.dataset.action;
    if (action === "cancel") return trial?.controller.abort();
    if (acting) return;
    if (action === "manage") return managePi();
    if (action === "copy") {
      try {
        await navigator.clipboard.writeText(button.parentNode.querySelector("code").textContent);
        showToast("命令已复制", "success");
      } catch { showToast("请手动复制旁边的命令", "error"); }
      return;
    }
    if (action === "try") return tryOnce(item, option, repaint);
    receipts.delete(option.provider);
    const back = () => renderPublicServices(root, signal, true, receipts, item.id === "pi" ? option.provider : undefined);
    if (action === "detect") return item.id === "pi" ? back() : load(true);
    if (action === "login") {
      clearInterval(clock);
      return openPluginLogin(root, { ...item, ...option }, signal, back);
    }
  }

  async function register(button) {
    if (!management || acting) return;
    const { id, registration: action } = button.dataset;
    const item = entries.get(id) || management.inactive.find(s => s.id === id);
    const { revision } = management;
    acting = true;
    try {
      if (!await showConfirm({ title: button.textContent + "「" + item.name + "」",
        message: action === "remove" ? "移除后面板停止探活和操作。软件、进程、凭据和岗位不变。可从「已移除插件」恢复。" :
          action === "enable" ? "启用后面板将探活，并按原权限开放操作。" : "恢复移除前的启用或停用状态。",
        confirmText: button.textContent, danger: action === "remove" }) || signal.aborted) return;
      await api("/api/services/" + encodeURIComponent(id) + "/registration", {
        method: "POST", signal, body: JSON.stringify({ action, revision, confirm: true }),
      });
      receipts.clear();
      if (!signal.aborted) await load();
    } catch (error) {
      if (!signal.aborted) showToast(error.message, "error");
    } finally { acting = false; }
  }

  refresh.onclick = () => { receipts.clear(); load(true); };
  grid.onclick = async event => {
    const registration = event.target.closest("[data-registration]");
    if (registration) return register(registration);
    const button = event.target.closest("button[data-action]");
    const item = entries.get(button?.closest("[data-service]")?.dataset.service);
    if (!item) return;
    if (item.options) return pluginAction(button, item, item.options[0], paint);
    if (acting) return;
    const action = button.dataset.action;
    if (action === "password_login") return openPasswordLogin(root, item, signal, load);
    if (action === "start_qr_login") {
      clearInterval(clock);
      return openQr(root, item, signal);
    }
    if (action === "start_pi_login") {
      clearInterval(clock);
      return openPluginLogin(root, item, signal, () => renderPublicServices(root, signal, true));
    }
    const managed = action === "probe_now" || action === "renew_session";
    const verb = managed ? button.textContent : CONTROLS[action];
    if (!verb) return;
    acting = true;
    try {
      if (!managed && !await showConfirm({ title: `确认${verb}「${item.name}」`,
        message: (action === "stop" && item.confirmStopMessage) || `将${verb}本机服务，确认继续？`, danger: action === "stop" })) return;
      if (signal.aborted) return;
      for (const control of root.querySelectorAll("button")) control.disabled = true;
      button.textContent = action === "probe_now" ? "探活中…" : action === "renew_session" ? "续期中…" : "执行中…";
      const url = "/api/services/" + encodeURIComponent(item.id);
      try {
        await post(url, action, signal);
        if (!signal.aborted) showToast(`${item.name} · ${verb}完成`, "success");
      } finally {
        if (!signal.aborted) await load();
      }
    } catch (error) {
      if (!signal.aborted) showToast(error.message, "error");
    } finally {
      acting = false;
      button.textContent = verb;
      if (!signal.aborted) for (const control of root.querySelectorAll("button")) control.disabled = false;
    }
  };
  load(force);
}

function openPasswordLogin(root, item, signal, load) {
  const { site, title, label } = item.passwordLogin;
  const dialog = document.createElement("dialog");
  dialog.className = "service-password-login";
  dialog.setAttribute("aria-labelledby", "serviceLoginTitle");
  dialog.innerHTML = `<form autocomplete="off">
    <h3 id="serviceLoginTitle">${esc(title || label)}</h3>
    <p>账号和密码仅用于本次登录，不会写入日志或以明文保存。</p>
    <fieldset>
      <label>账号<input name="username" type="text" autocomplete="off" spellcheck="false" maxlength="256" required autofocus></label>
      <label>密码<input name="password" type="password" autocomplete="off" maxlength="1024" required></label>
      <div role="status" aria-live="polite"></div>
      <footer><button type="button">取消</button><button type="submit" class="primary">登录</button></footer>
    </fieldset></form>`;
  const form = dialog.querySelector("form"), fields = form.querySelector("fieldset");
  const { username, password } = form.elements;
  const status = form.querySelector('[role="status"]');
  function close() {
    signal.removeEventListener("abort", close);
    window.removeEventListener("keydown", handleEscape, true);
    form.reset();
    dialog.close();
    dialog.remove();
  }
  function dismiss(event) {
    event.preventDefault();
    if (!fields.disabled) close();
  }
  form.querySelector('[type="button"]').onclick = dismiss;
  dialog.oncancel = dismiss;
  function handleEscape(event) { if (event.key === "Escape") dismiss(event); }
  window.addEventListener("keydown", handleEscape, true);
  dialog.onclick = event => { if (event.target === dialog) dismiss(event); };
  signal.addEventListener("abort", close, { once: true });
  form.onsubmit = async event => {
    event.preventDefault();
    if (fields.disabled) return;
    fields.disabled = true;
    status.textContent = "正在登录…";
    try {
      const request = api("/api/services/" + encodeURIComponent(item.id) + "/action", {
        method: "POST", signal, body: JSON.stringify({ action: "password_login", site, username: username.value, password: password.value }),
      });
      password.value = "";
      await request;
    } catch (error) {
      if (!signal.aborted) {
        status.textContent = error.message;
        fields.disabled = false;
        password.focus();
      }
      return;
    }
    if (signal.aborted) return;
    close();
    showToast("登录成功", "success");
    await load();
  };
  root.append(dialog);
  dialog.showModal();
}

const PHASE = {
  idle: "等待登录脚本写入状态", starting: "正在启动登录脚本", browser_launch: "正在启动浏览器",
  find_qr: "正在获取二维码", waiting_for_scan: "请扫描二维码", approving_authorize: "请核对授权页后确认",
  verifying_authorize: "正在核验会话", authorize_rejected: "本次授权已拒绝", browser_closed: "浏览器已关闭",
  partial_success: "部分站点已验证", expired: "本次登录已过期，请返回后重试",
  qr_not_verified: "未能获取有效二维码", scan_or_callback_not_completed: "扫码或回调未完成", failed: "登录未完成，请返回后重试",
};

function timeLeft(value, seconds = false) {
  const left = Date.parse(value) - Date.now();
  if (!Number.isFinite(left)) return "有效期未知";
  if (seconds) return left <= 0 ? "已过期" : `余 ${Math.ceil(left / 1000)} 秒`;
  const min = Math.max(1, Math.floor(Math.abs(left) / 60_000)), hours = Math.floor(min / 60);
  const duration = hours >= 24 ? `${Math.floor(hours / 24)}d${hours % 24}h` : hours ? `${hours}h` : `${min}m`;
  return `${left <= 0 ? "已过期" : "余"} ${duration}`;
}

async function openQr(root, item, tabSignal) {
  const controller = new AbortController();
  const { signal } = controller;
  tabSignal.addEventListener("abort", () => controller.abort(), { once: true, signal });
  const url = "/api/services/" + encodeURIComponent(item.id);
  let timer, approval, submittedNonce;
  root.innerHTML = `<section class="service-qr">
    <header class="services-toolbar"><h3>${esc(item.qrTitle || "统一门户扫码登录")}</h3><button class="sm" id="qrBack">返回插件</button></header>
    <p>${esc(item.name)}</p><p id="qrStatus" role="status">正在启动登录脚本…</p>
    <ul id="qrResults" hidden></ul>
    <img id="loginQrImage" alt="登录二维码" hidden>
    <a id="qrPreview" target="_blank" rel="noopener noreferrer" hidden>放大查看授权页</a>
    <fieldset id="qrActions" class="service-actions" hidden disabled>
      <button class="primary sm" data-decision="confirm_authorize">确认授权</button>
      <button class="sm" data-decision="reject_authorize">拒绝</button>
      <button class="sm" data-decision="switch_account">切换账号重新扫码</button>
    </fieldset>
  </section>`;
  const image = root.querySelector("#loginQrImage");
  const label = root.querySelector("#qrStatus");
  const preview = root.querySelector("#qrPreview");
  const actions = root.querySelector("#qrActions");
  const switchButton = actions.querySelector('[data-decision="switch_account"]');
  const updateActions = () => {
    actions.disabled = !approval || signal.aborted || submittedNonce === approval.nonce ||
      Date.parse(approval.expiresAt) <= Date.now() || !image.complete || !image.naturalWidth;
  };
  image.onload = image.onerror = updateActions;
  actions.onclick = async event => {
    const action = event.target.closest("button[data-decision]")?.dataset.decision;
    updateActions();
    if (!action || actions.disabled || (action === "switch_account" && !approval.canSwitchAccount)) return;
    const { nonce } = approval;
    submittedNonce = nonce;
    updateActions();
    try {
      await api(url + "/action", { method: "POST", body: JSON.stringify({ action, nonce }), signal });
    } catch (error) {
      if (submittedNonce === nonce) submittedNonce = null;
      if (!signal.aborted) showToast(error.message, "error");
      updateActions();
    }
  };
  signal.addEventListener("abort", () => {
    clearTimeout(timer);
    image.removeAttribute("src");
  }, { once: true });
  root.querySelector("#qrBack").onclick = () => {
    controller.abort();
    renderPublicServices(root, tabSignal, true);
  };
  const deadline = Date.now() + 6 * 60_000;

  async function poll() {
    try {
      const data = await api(url + "/qr", { signal, cache: "no-store" });
      if (signal.aborted) return;
      const labels = data.stageLabels ?? item.stageLabels ?? {};
      const phaseLabel = key => Object.hasOwn(labels, key) ? labels[key] : Object.hasOwn(PHASE, key) ? PHASE[key] : "";
      const verified = data.verified === true;
      const results = data.results ?? [];
      const list = root.querySelector("#qrResults");
      list.hidden = !results.length || data.pending;
      const outcomeLabels = { ok: "已验证", needs_auth: "待授权", error: "验证失败", not_attempted: "未验证" };
      list.innerHTML = results.map(site => `<li>${esc(site.label)} · ${outcomeLabels[site.status] || "未验证"}${site.detail ? " · " + esc(site.detail) : ""}</li>`).join("");
      const expired = data.status === "expired" || (data.pending && Date.parse(data.expiresAt) <= Date.now());
      const src = !verified && !expired && data.qrAvailable && data.qrUrl?.startsWith("/api/files/raw?") ? data.qrUrl : "";
      const needsApproval = data.status === "approving_authorize";
      approval = src && needsApproval && data.actionNonce
        ? { nonce: data.actionNonce, expiresAt: data.expiresAt, canSwitchAccount: data.canSwitchAccount } : null;
      image.hidden = !src;
      image.classList.toggle("is-authorization", needsApproval);
      image.alt = needsApproval ? "授权确认页" : "登录二维码";
      if (!src) image.removeAttribute("src");
      else if (image.getAttribute("src") !== src) image.src = src;
      actions.hidden = preview.hidden = !approval;
      switchButton.hidden = !approval?.canSwitchAccount;
      if (approval) preview.href = src;
      else preview.removeAttribute("href");
      updateActions();
      const timeout = Date.now() >= deadline;
      const valid = Date.parse(data.sessionExpiresAt) > Date.now();
      if (verified || data.status === "partial_success") label.dataset.status = verified && valid ? "green" : "yellow";
      label.textContent = verified ? `${valid ? "已登录 · 会话有效" : "已登录"} · ${timeLeft(data.sessionExpiresAt)}`
        : data.status === "partial_success" ? phaseLabel(data.status)
        : expired ? phaseLabel("expired")
        : timeout ? "等待登录超时，请返回后重试"
        : (phaseLabel(data.stage) || phaseLabel(data.status) || (data.pending ? "正在登录" : "登录未完成")) +
          (src ? ` · ${timeLeft(data.expiresAt, true)}` : "");
      // After a scan expires the runner may still be checking the other selected sites.
      const finishing = expired && Date.parse(data.expiresAt) + 10_000 > Date.now();
      if (!timeout && (finishing || (data.pending && !expired))) timer = setTimeout(poll, 1500);
    } catch (error) {
      if (!signal.aborted) { approval = null; updateActions(); actions.hidden = preview.hidden = image.hidden = true; image.removeAttribute("src"); label.textContent = error.message; }
    }
  }

  try {
    await post(url, "start_qr_login", signal);
    if (!signal.aborted) await poll();
  } catch (error) {
    if (!signal.aborted) label.textContent = error.message;
  }
}

async function openPluginLogin(root, item, tabSignal, back) {
  const controller = new AbortController();
  const { signal } = controller;
  const url = "/api/services/" + encodeURIComponent(item.id);
  const isPi = item.id === "pi" || item.controlLevel === "green_pi_login";
  const command = item.login || `pi auth login ${item.provider} --no-browser`;
  const send = (action, data, keepalive = false) => api(url + "/action", {
    method: "POST", body: JSON.stringify({ action, provider: item.provider, ...data }), keepalive,
  });
  let timer, nonce;
  const cancel = () => {
    if (nonce) send(isPi ? "cancel_pi_login" : "cancel_login", { nonce }, true).catch(() => {});
    nonce = null;
  };
  tabSignal.addEventListener("abort", () => controller.abort(), { once: true, signal });
  window.addEventListener("pagehide", () => controller.abort(), { once: true, signal });
  signal.addEventListener("abort", () => { clearTimeout(timer); cancel(); }, { once: true });
  root.innerHTML = `<section class="service-qr">
    <header class="services-toolbar"><h3>${esc(item.label || item.name)} · 官方授权</h3><button class="sm" id="piLoginBack">取消并返回${item.id === "pi" ? " Pi" : "插件"}</button></header>
    <p>${esc([item.name, item.purpose].filter(Boolean).join(" · "))}</p>
    <p id="piLoginStatus" role="status">正在启动官方登录…</p>
    <p><a id="piAuthorizationUrl" target="_blank" rel="noopener noreferrer" hidden>打开官方授权页面</a></p>
    <p id="piDeviceCode" hidden></p>
    <form id="piCallback" class="field" hidden>
      <label for="piCallbackUrl">粘贴浏览器地址栏的完整回调 URL</label>
      <input id="piCallbackUrl" type="text" autocomplete="off" spellcheck="false" required>
      <button class="sm primary" type="submit">提交回调</button>
    </form>
    <p><button class="sm" id="piCopyLogin">复制终端登录命令</button> <code>${esc(command)}</code></p>
  </section>`;
  const label = root.querySelector("#piLoginStatus");
  const link = root.querySelector("#piAuthorizationUrl");
  const code = root.querySelector("#piDeviceCode");
  const form = root.querySelector("#piCallback");
  const input = root.querySelector("#piCallbackUrl");
  const submit = form.querySelector("button");
  root.querySelector("#piLoginBack").onclick = () => {
    controller.abort();
    back();
  };
  root.querySelector("#piCopyLogin").onclick = async () => {
    try {
      await navigator.clipboard.writeText(command);
      showToast("已复制终端登录命令", "success");
    } catch { showToast("请复制旁边的终端命令", "error"); }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!nonce || submit.disabled) return;
    submit.disabled = true;
    try {
      await send("submit_pi_login", { nonce, callback: input.value.trim() });
      form.hidden = true;
    } catch (error) {
      if (!signal.aborted) showToast(error.message, "error");
    } finally { input.value = ""; submit.disabled = false; }
  };
  async function poll() {
    try {
      const data = await api(url + "/qr?provider=" + encodeURIComponent(item.provider), { signal, headers: { "X-Pi-Login-Nonce": nonce } });
      if (signal.aborted) return;
      const authorizing = data.status === "authorizing";
      link.hidden = !authorizing || !data.authorizationUrl;
      if (link.hidden) link.removeAttribute("href");
      else link.href = data.authorizationUrl;
      code.hidden = !authorizing || !data.deviceCode;
      code.textContent = code.hidden ? "" : `设备码：${data.deviceCode}，请在官方页面输入。`;
      form.hidden = !authorizing || !data.acceptsCallback;
      if (data.status === "logged_in") {
        nonce = null;
        root.querySelector("#piLoginBack").textContent = item.id === "pi" ? "返回 Pi" : "返回插件";
        label.textContent = "已登录，请返回插件验证。";
        label.dataset.status = "green";
        label.classList.add("service-status");
        return;
      }
      const message = {
        starting: "正在获取官方授权链接…", authorizing: "请在官方页面自行授权，平台不会代为确认。",
        verifying: "正在核验登录…", checking: "正在核验登录…",
      }[data.status];
      label.textContent = message || "登录未完成，请返回后重试或使用终端命令。";
      if (message) timer = setTimeout(poll, 800);
      else nonce = null;
    } catch (error) {
      if (!signal.aborted) {
        cancel();
        form.hidden = link.hidden = code.hidden = true;
        link.removeAttribute("href");
        code.textContent = "";
        label.textContent = error.message;
      }
    }
  }
  try {
    ({ nonce } = await send(isPi ? "start_pi_login" : "start_login"));
    if (signal.aborted) cancel();
    else await poll();
  } catch (error) {
    if (!signal.aborted) label.textContent = error.message;
  }
}
