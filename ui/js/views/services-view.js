import { mountPiProviders } from "./pi-providers.js";
import { api } from "../api.js";
import { showConfirm, showToast } from "../desktop-ux.js";
import { esc } from "../markdown.js";

const CONTROLS = { start: "启动", stop: "停止", restart: "重启" };
const CHECKED = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const post = (url, action, signal) => api(url + "/action", { method: "POST", body: JSON.stringify({ action }), signal });

const SITE_STATUS = { green: "在线", yellow: "待处理", red: "离线" };
const CATEGORY = { runtime: "AI 引擎", shared_auth: "共享鉴权", cluster: "集群", platform: "平台", local_tool: "本地工具", network: "网络" };

export function renderServiceCard(item) {
  const button = (action, label, primary = false) =>
    `<button class="sm${primary ? " primary" : ""}" data-action="${action}">${esc(label)}</button>`;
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
    case "green_probe": if (item.canVerify) actions = button("verify_connection", "连通体检"); break;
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
    ${actions || !item.hint ? `<div class="service-actions">${actions || "<span>外部只读</span>"}</div>` : ""}
  </article>`;
}

export function renderPublicServices(root, signal, force = false) {
  root.innerHTML = `<section class="services-panel">
    <header class="services-toolbar">
      <p id="servicesSummary" role="status">正在检查插件…</p>
      <button class="sm" id="servicesRefresh">↻ 刷新状态</button>
    </header>
    <div class="services-grid"></div>
  </section>`;
  const grid = root.querySelector(".services-grid");
  const refresh = root.querySelector("#servicesRefresh");
  const summary = root.querySelector("#servicesSummary");
  let entries = new Map(), acting = false;
  const clock = setInterval(() => {
    for (const ttl of grid.querySelectorAll(".service-ttl")) {
      const item = entries.get(ttl.closest("[data-service]").dataset.service);
      if (item?.expiresAt && /^(余|已过期)/.test(item.ttlText)) ttl.textContent = timeLeft(item.expiresAt);
    }
  }, 60_000);
  signal.addEventListener("abort", () => clearInterval(clock), { once: true });
  mountPiProviders(refresh, signal);

  async function load(force = false) {
    refresh.disabled = true;
    grid.inert = true;
    try {
      const { services } = await api("/api/services?plugins=1" + (force ? "&refresh=1" : ""), { signal });
      if (signal.aborted) return;
      entries = new Map(services.map(item => [item.id, item]));
      paint();
    } catch (error) {
      if (!signal.aborted) summary.textContent = error.message;
    } finally { refresh.disabled = false; grid.inert = false; }
  }

  function paint() {
    const services = [...entries.values()];
    const healthy = services.filter(item => item.status === "green").length;
    summary.textContent = `${services.length} 项 · ${healthy} 正常 · ${services.length - healthy} 待查看`;
    grid.innerHTML = services.map(renderServiceCard).join("");
  }

  refresh.onclick = () => load(true);
  grid.onclick = async event => {
    const button = event.target.closest("button[data-action]");
    const item = entries.get(button?.closest("[data-service]")?.dataset.service);
    if (!item || acting) return;
    const action = button.dataset.action;
    if (action === "password_login") return openPasswordLogin(root, item, signal, load);
    if (action === "start_qr_login") {
      clearInterval(clock);
      return openQr(root, item, signal);
    }
    if (action === "start_pi_login") {
      clearInterval(clock);
      return openPiLogin(root, item, signal);
    }
    const managed = action === "probe_now" || action === "renew_session" || action === "verify_connection";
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
      if (action === "verify_connection") {
        const result = await post(url, action, signal);
        if (!signal.aborted) {
          entries.set(item.id, { ...item, hint: "", ...result, statusLabel: result.ttlText });
          paint();
        }
        return;
      }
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

async function openPiLogin(root, item, tabSignal) {
  const controller = new AbortController();
  const { signal } = controller;
  const url = "/api/services/" + encodeURIComponent(item.id);
  const command = `pi auth login ${item.provider} --no-browser`;
  const send = (action, data, keepalive = false) => api(url + "/action", {
    method: "POST", body: JSON.stringify({ action, ...data }), keepalive,
  });
  let timer, nonce;
  const cancel = () => {
    if (nonce) send("cancel_pi_login", { nonce }, true).catch(() => {});
    nonce = null;
  };
  tabSignal.addEventListener("abort", () => controller.abort(), { once: true, signal });
  window.addEventListener("pagehide", () => controller.abort(), { once: true, signal });
  signal.addEventListener("abort", () => { clearTimeout(timer); cancel(); }, { once: true });
  root.innerHTML = `<section class="service-qr">
    <header class="services-toolbar"><h3>Pi 账号登录</h3><button class="sm" id="piLoginBack">返回插件</button></header>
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
    renderPublicServices(root, tabSignal, true);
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
      const data = await api(url + "/qr", { signal, headers: { "X-Pi-Login-Nonce": nonce } });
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
        label.textContent = "已登录";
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
    ({ nonce } = await send("start_pi_login"));
    if (signal.aborted) cancel();
    else await poll();
  } catch (error) {
    if (!signal.aborted) label.textContent = error.message;
  }
}
