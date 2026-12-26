import { ASTRA, selectedModel } from "../../../src/shared/model-id.mjs";
import { store } from "../store.js";
import { esc, renderMarkdown } from "../markdown.js";
import { renderMermaidBlocks } from "../mermaid-render.js";
import { api } from "../api.js";
import { cancelActiveResize, isDesktopApp, showToast, withChatScrollAnchor } from "../desktop-ux.js";
import {
  FALLBACK_RUNTIME_CATALOG,
  applyModelChange,
  applyRuntimeChange,
  getModelOptions,
  getRuntimeOptions,
  applyProviderChange,
  getPermissionModeOptions,
  getRuntimeSpec,
  getThinkingOptions,
} from "../role-form-model.js";
import {
  CUSTOM_PICKER_VALUE,
  formatAliasNotice,
  readPickerValue,
  renderPickerFieldHtml,
  syncCustomProviderState,
  syncSelectWithCustom,
  syncThinkingVisibility,
} from "../model-picker.js";

const $ = (id) => document.getElementById(id);
const bindClick = (id, fn) => {
  const el = $(id);
  if (el) el.onclick = fn;
};
const optHtml = (items, getVal, getLabel, selectedVal) =>
  items.map((x) => `<option value="${esc(getVal(x))}" ${getVal(x) === selectedVal ? "selected" : ""}>${esc(getLabel(x))}</option>`).join("");

let onModalClose;

function disposeModal() {
  const cleanup = onModalClose;
  onModalClose = undefined;
  cleanup?.();
}

export function openModal(html, onClose) {
  disposeModal();
  onModalClose = onClose;
  if ($("modalContent")) $("modalContent").innerHTML = html;
  $("modalBackdrop")?.classList?.add("open");
}

export function closeModal() {
  disposeModal();
  $("modalBackdrop")?.classList?.remove("open");
}

export function openNewRoleModal({ onCreated, defaultScopeProject = "" }) {
  const catalog = store.runtimeCatalog || FALLBACK_RUNTIME_CATALOG;
  const firstRole = !store.employees.length;
  const activeProjects = (store.projects || []).filter((p) => p.status !== "archived");
  const specialistEngine = { runtime: "codex", provider: "openai-codex", model: ASTRA, thinking: "max" };
  const managerEngine = { runtime: "antigravity-cli", provider: "google", model: "gemini-4-neon-high", thinking: "high" };
  const starterEngine = { runtime: "mock", provider: "mock", model: "mock-1", thinking: "low" };
  let draft = { ...(firstRole ? starterEngine : specialistEngine), permissionMode: "full" };
  let userEditedEngine = false;
  const initIntern = Boolean(!firstRole && defaultScopeProject);

  openModal(`
    <h3>${firstRole ? "创建 CEO" : "新增岗位"}</h3>
    <div class="form-grid">
      <div class="field"><label>岗位 ID (小写字母与连字符)</label><input id="nrId" placeholder="例如 eng-lead" ${firstRole ? 'value="ceo" readonly' : ""} /></div>
      <div class="field"><label>岗位名称</label><input id="nrName" placeholder="例如工程负责人" ${firstRole ? 'value="CEO"' : ""} /></div>
      <div class="field"><label>职称</label><input id="nrTitle" placeholder="例如研发与交付" /></div>
      <div class="field"><label>汇报给</label><select id="nrReportsTo">${firstRole ? '<option value="owner">所有者</option>' : optHtml(store.employees.filter((e) => !e.scopeProject), (e) => e.id, (e) => `${e.name} (${e.id})`)}</select></div>
      <div class="field">
        <label>职级</label>
        <select id="nrTier">${firstRole ? '<option value="1">Tier 1 · CEO</option>' : `
          <option value="2">Tier 2 · 部门负责人</option>
          <option value="3" selected>Tier 3 · 执行专员</option>`}
        </select>
      </div>
      ${firstRole ? "" : `
      <div class="field full">
        <label>编制类型</label>
        <div class="role-scope-radios">
          <label><input type="radio" name="nrScopeKind" value="permanent"${initIntern ? "" : " checked"} /> 永久员工（进入全公司花名册）</label>
          <label><input type="radio" name="nrScopeKind" value="intern"${initIntern ? " checked" : ""} /> 实习生（临时成员，仅限绑定项目）</label>
        </div>
        <select id="nrScopeProject" style="margin-top:6px;${initIntern ? "" : "display:none;"}">
          ${activeProjects.length
            ? activeProjects.map((p) => `<option value="${esc(p.slug)}"${p.slug === defaultScopeProject ? " selected" : ""}>📁 ${esc(p.name)} (${esc(p.slug)})</option>`).join("")
            : '<option value="">请先创建项目空间</option>'}
        </select>
      </div>`}
      <div class="field">
        <label>执行引擎 (Runtime)</label>
        <select id="nrRuntime">${optHtml(getRuntimeOptions(catalog, draft.runtime), (rt) => rt.id, (rt) => rt.label, draft.runtime)}</select>
      </div>
      <div class="field" id="nrProviderWrap">
        <label id="nrProviderLabel">Provider</label>
        ${renderPickerFieldHtml({ id: "nrProvider", placeholder: "输入自定义 Provider", ariaLabel: "Provider" })}
      </div>
      <div class="field"><label>执行权限</label><select id="nrPermissionMode"></select></div>
      <div class="field">
        <label>模型</label>
        ${renderPickerFieldHtml({ id: "nrModel", placeholder: "输入自定义模型 ID", ariaLabel: "模型" })}
        <small id="nrModelAliasHint" class="picker-alias-hint" style="display:none;"></small>
      </div>
      <div class="field" id="nrThinkingWrap">
        <label>思考档位 (Thinking)</label>
        <select id="nrThinking"></select>
        <span id="nrThinkingHint" class="model-thinking-fixed" style="display:none;"></span>
      </div>
      <div class="field full"><label for="nrAgentsMd">岗位 AGENTS.md</label><textarea id="nrAgentsMd" rows="5" placeholder="岗位职责和工作规范。自动保存到 workspaces/&lt;id&gt;/AGENTS.md"></textarea></div>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button id="btnCancelModal">取消</button>
      <button class="primary" id="btnCreateConfirm">创建岗位</button>
    </div>
  `);

  const [
    nrRuntime,
    nrProviderWrap,
    nrProvider,
    nrProviderCustom,
    nrProviderCustomWrap,
    nrProviderResetList,
    nrModel,
    nrModelCustom,
    nrModelCustomWrap,
    nrModelResetList,
    nrModelAliasHint,
    nrThinkingWrap,
    nrThinking,
    nrThinkingHint,
    nrPermissionMode,
  ] = [
    "nrRuntime",
    "nrProviderWrap",
    "nrProvider",
    "nrProviderCustom",
    "nrProviderCustomWrap",
    "nrProviderResetList",
    "nrModel",
    "nrModelCustom",
    "nrModelCustomWrap",
    "nrModelResetList",
    "nrModelAliasHint",
    "nrThinkingWrap",
    "nrThinking",
    "nrThinkingHint",
    "nrPermissionMode",
  ].map($);
  let customProviderMode = false;
  let customModelMode = false;

  const updateAliasHint = (rawValue) => {
    if (!nrModelAliasHint) return;
    const notice = formatAliasNotice(rawValue);
    nrModelAliasHint.textContent = notice;
    if (nrModelAliasHint.style) nrModelAliasHint.style.display = notice ? "" : "none";
  };

  const syncThinkingOptions = (rt) => {
    const tOpts = getThinkingOptions(catalog, rt.id, draft.model, draft.thinking, draft.provider);
    nrThinking.innerHTML = optHtml(tOpts, (t) => t.value, (t) => t.label);
    if (!tOpts.some((t) => t.value === draft.thinking)) draft.thinking = rt.defaultThinking || tOpts[0]?.value || "low";
    nrThinking.value = draft.thinking;
    syncThinkingVisibility({ selectEl: nrThinking, hintEl: nrThinkingHint, wrapEl: nrThinkingWrap, runtimeId: rt.id, modelId: draft.model });
  };

  function syncModels(rt) {
    const modelOpts = getModelOptions(catalog, rt.id, draft.model, draft.provider)
      .map((m) => ({ value: m.id, label: m.label || m.id }));
    syncSelectWithCustom({
      selectEl: nrModel,
      customInputEl: nrModelCustom,
      customWrapEl: nrModelCustomWrap,
      options: modelOpts,
      currentValue: draft.model,
      customOptionLabel: "自定义模型 ID…",
      forceCustom: customModelMode,
    });
    updateAliasHint(draft.model);
    syncThinkingOptions(rt);
  }

  const syncModalControls = () => {
    const rt = getRuntimeSpec(catalog, draft.runtime);
    if (!rt) return;
    nrRuntime.value = draft.runtime;
    nrProviderWrap.style.display = rt.usesProvider ? "" : "none";
    const providerOpts = (rt.providers || []).map((p) => ({ value: p, label: p }));
    syncSelectWithCustom({
      selectEl: nrProvider,
      customInputEl: nrProviderCustom,
      customWrapEl: nrProviderCustomWrap,
      options: providerOpts,
      currentValue: rt.usesProvider ? draft.provider : rt.defaultProvider,
      customOptionLabel: "自定义 Provider…",
      forceCustom: rt.usesProvider && customProviderMode,
    });
    syncModels(rt);
    const pOpts = getPermissionModeOptions(catalog, rt.id, draft.permissionMode);
    nrPermissionMode.innerHTML = optHtml(pOpts, (m) => m.id, (m) => m.label);
    if (!pOpts.some((m) => m.id === draft.permissionMode)) draft.permissionMode = rt.defaultPermissionMode || "full";
    nrPermissionMode.value = draft.permissionMode;
  };

  const nrTier = $("nrTier");
  nrTier.onchange = () => {
    if (userEditedEngine) return;
    customProviderMode = false;
    customModelMode = false;
    Object.assign(draft, Number(nrTier.value) === 2 ? managerEngine : specialistEngine);
    syncModalControls();
  };
  nrRuntime.onchange = () => {
    userEditedEngine = true;
    customProviderMode = false;
    customModelMode = false;
    draft = applyRuntimeChange(draft, nrRuntime.value, catalog);
    syncModalControls();
  };
  const onProviderEdited = () => {
    if (nrProvider.value === CUSTOM_PICKER_VALUE) {
      if (customProviderMode) return;
      userEditedEngine = true;
      customProviderMode = true;
      if (nrProviderCustomWrap?.style) nrProviderCustomWrap.style.display = "";
      if (nrProvider.style) nrProvider.style.display = "none";
      if (nrProviderCustom) {
        nrProviderCustom.value = draft.provider || "";
        nrProviderCustom.focus?.();
      }
      return;
    }
    customProviderMode = false;
    const provider = readPickerValue(nrProvider, nrProviderCustom);
    if (provider === draft.provider) return;
    userEditedEngine = true;
    customModelMode = false;
    draft = applyProviderChange(draft, provider, catalog);
    const rt = getRuntimeSpec(catalog, draft.runtime);
    if (rt) syncModels(rt);
  };
  nrProvider.onchange = nrProvider.oninput = onProviderEdited;
  if (nrProviderCustom) {
    nrProviderCustom.oninput = () => {
      userEditedEngine = true;
      const synced = syncCustomProviderState(draft, nrProviderCustom.value, catalog, customModelMode);
      if (!synced.changed) return;
      draft = synced.state;
      customModelMode = synced.customModelMode;
      const rt = getRuntimeSpec(catalog, draft.runtime);
      if (rt) syncModels(rt);
    };
  }
  if (nrProviderResetList) {
    nrProviderResetList.onclick = () => {
      customProviderMode = false;
      const rt = getRuntimeSpec(catalog, draft.runtime);
      if (rt && !rt.providers?.includes(draft.provider)) {
        draft = applyProviderChange(draft, rt.defaultProvider, catalog);
      }
      syncModalControls();
    };
  }
  const onModelEdited = () => {
    if (nrModel.value === CUSTOM_PICKER_VALUE) {
      userEditedEngine = true;
      customModelMode = true;
      if (nrModelCustomWrap?.style) nrModelCustomWrap.style.display = "";
      if (nrModel.style) nrModel.style.display = "none";
      if (nrModelCustom) {
        nrModelCustom.value = draft.model || "";
        nrModelCustom.focus?.();
      }
      return;
    }
    userEditedEngine = true;
    customModelMode = false;
    const raw = readPickerValue(nrModel, nrModelCustom);
    updateAliasHint(raw);
    draft = applyModelChange(draft, raw, catalog);
    const rt = getRuntimeSpec(catalog, draft.runtime);
    if (rt) syncThinkingOptions(rt);
  };
  nrModel.oninput = nrModel.onchange = onModelEdited;
  if (nrModelCustom) {
    nrModelCustom.oninput = nrModelCustom.onchange = () => {
      userEditedEngine = true;
      const raw = nrModelCustom.value.trim();
      updateAliasHint(raw);
      draft = applyModelChange(draft, raw, catalog);
      const rt = getRuntimeSpec(catalog, draft.runtime);
      if (rt) syncThinkingOptions(rt);
    };
  }
  if (nrModelResetList) {
    nrModelResetList.onclick = () => {
      customModelMode = false;
      const rt = getRuntimeSpec(catalog, draft.runtime);
      if (rt) syncModels(rt);
    };
  }
  nrThinking.onchange = () => {
    userEditedEngine = true;
    draft.thinking = nrThinking.value;
  };
  nrPermissionMode.onchange = () => {
    draft.permissionMode = nrPermissionMode.value;
  };
  syncModalControls();
  const nrScopeProject = $("nrScopeProject");
  document.querySelectorAll?.('input[name="nrScopeKind"]')?.forEach((radio) => {
    radio.onchange = () => {
      if (nrScopeProject) nrScopeProject.style.display = radio.value === "intern" && radio.checked ? "" : "none";
    };
  });

  bindClick("btnCancelModal", closeModal);
  bindClick("btnCreateConfirm", async () => {
    const rt = getRuntimeSpec(catalog, nrRuntime.value);
    const selectedKind = document.querySelector?.('input[name="nrScopeKind"]:checked')?.value || "permanent";
    const scopeProject = selectedKind === "intern" ? nrScopeProject?.value?.trim() || "" : "";
    if (selectedKind === "intern" && !scopeProject) {
      showToast("实习生须绑定一个现役项目空间", "warn");
      return;
    }
    const payload = {
      id: $("nrId").value.trim(),
      name: $("nrName").value.trim(),
      title: $("nrTitle").value.trim() || (firstRole ? "首席执行官" : "专员"),
      tier: Number($("nrTier").value),
      reportsTo: $("nrReportsTo").value,
      ...(scopeProject ? { scopeProject, temporary: true } : {}),
      runtime: nrRuntime.value,
      provider: rt?.usesProvider ? readPickerValue(nrProvider, nrProviderCustom) || rt.defaultProvider : rt?.defaultProvider || "openai-codex",
      model: selectedModel(readPickerValue(nrModel, nrModelCustom) || rt?.defaultModel || draft.model),
      thinking: nrThinking.value,
      guardrails: { permissionMode: nrPermissionMode.value || "full" },
      agentsMd: $("nrAgentsMd").value,
    };
    try {
      await api("/api/roles", { method: "POST", body: JSON.stringify(payload) });
      closeModal();
      await onCreated(payload.id);
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

const OWNERSHIP_LABELS = {
  remote: "远程瘦客户端（不启动本地 Watchdog）",
  managed: "无黑框托管 Watchdog",
};

const ENGINE_LABELS = {
  antigravityCli: "Antigravity CLI",
  codexCli: "Codex CLI",
  piCodexOAuth: "Pi · OpenAI Codex",
  piGoogleUltra: "Pi · Google AI Ultra",
  piOpenAiChatGpt: "Pi · OpenAI",
  piGoogleApiKey: "Pi · Google API",
  piGoogleVertex: "Pi · Google Vertex",
};
const CORE_ENGINE_KEYS = new Set(["antigravityCli", "codexCli", "piCodexOAuth", "piGoogleUltra"]);

function isEngineReady(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.status === "string") return /^ready(?:\s|\(|$)/i.test(entry.status.trim());
  if (typeof entry.installed === "boolean") return entry.installed;
  return Boolean(entry.available);
}

function formatEngineNote(entry) {
  if (!entry || typeof entry !== "object") return "未检测到状态";
  const parts = [];
  if (entry.version) parts.push(`版本 ${entry.version}`);
  if (entry.source && entry.source !== "default") parts.push(entry.source);
  if (typeof entry.reason === "string" && entry.reason.trim()) parts.push(entry.reason.trim());
  else if (typeof entry.error === "string" && entry.error.trim()) parts.push(entry.error.trim());
  else if (!isEngineReady(entry) && typeof entry.detail === "string" && entry.detail.trim()) parts.push(entry.detail.trim().slice(0, 120));
  if (!parts.length) parts.push(isEngineReady(entry) ? "已就绪" : "未就绪或未登录");
  return parts.join(" · ");
}

export async function renderDiagnostics(root, signal) {
  root.innerHTML = '<p role="status">正在检测在用引擎…</p>';
  const diag = await api("/api/diagnostics", { signal });
  if (signal.aborted) return;
  const runtimes = diag?.runtimes && typeof diag.runtimes === "object" ? diag.runtimes : {};
  const entries = Object.entries(runtimes).filter(([key, value]) => CORE_ENGINE_KEYS.has(key) || isEngineReady(value));
  const rowsHtml = entries.length
    ? entries
        .map(([key, value]) => {
          const ready = isEngineReady(value);
          const label = ENGINE_LABELS[key] || key;
          const badgeClass = ready ? "done" : "failed";
          const badgeText = ready ? "就绪" : "异常";
          return `<div class="engine-row" data-engine="${esc(key)}" data-ready="${ready ? "true" : "false"}">
            <div class="engine-meta">
              <strong>${esc(label)}</strong>
              <small>${esc(formatEngineNote(value))}</small>
            </div>
            <span class="badge ${badgeClass}">${badgeText}</span>
          </div>`;
        })
        .join("")
    : '<p class="muted">暂无已启用的引擎记录</p>';
  root.innerHTML = `<section class="card">
    <div class="card-title"><h4>在用引擎</h4></div>
    <div class="engine-list">${rowsHtml}</div>
  </section>`;
}

export async function renderRunExtras(root, signal) {
  root.innerHTML = '<p role="status">正在读取仓库状态…</p>';
  const diag = await api("/api/diagnostics", { signal });
  const repos = diag.repos || {};
  const desktop = isDesktopApp();
  const desktopStatus = desktop ? await window.agentDesktop.getStatus().catch(() => null) : null;
  const connCfg = desktop && window.agentDesktop.getConnectionConfig
    ? await window.agentDesktop.getConnectionConfig().catch(() => null)
    : null;

  const renderRepoRow = (key, label, r) => `
    <div class="repo-row">
      <div style="min-width:0;">
        <strong>${esc(label)}</strong> <span class="tag">${esc(r?.head || "no-git")}</span>
        ${r?.dirtyCount ? `<span class="badge unread">${r.dirtyCount} 未提交</span>` : `<span class="badge done">clean</span>`}
        <div style="font-size:11px;color:var(--muted);font-family:var(--mono);margin-top:2px;">${esc(r?.dir || "")}</div>
        <div style="font-size:11px;color:${r?.remote ? "#6ee7b7" : "#fcd34d"};margin-top:2px;">
          GitHub: ${esc(r?.remote || "未绑定 remote（可用 gh repo create 绑定独立私有库）")}
        </div>
      </div>
      <div style="display:flex;gap:6px;flex-shrink:0;">
        ${desktop && desktopStatus?.ownership !== "remote" && r?.dir ? `<button class="sm repo-open" data-dir="${esc(r.dir)}">📂 目录</button>` : ""}
        <button class="sm repo-sync" data-repo="${key}" data-push="false">Commit</button>
        <button class="primary sm repo-sync" data-repo="${key}" data-push="true">Push</button>
      </div>
    </div>`;

  const isRemote = connCfg?.mode === "remote";
  const desktopCard = desktop
    ? `<div class="card" style="display:flex;flex-direction:column;gap:8px;">
        <div class="card-title">
          <span>🖥 Electron Windows 独立桌面 App 状态</span>
          <span class="badge done">Electron ${esc(window.agentDesktop.versions?.electron || "")}</span>
        </div>
        <div style="font-size:12px;color:var(--muted);line-height:1.6;">
          托管模式：<strong style="color:var(--text)">${OWNERSHIP_LABELS[desktopStatus?.ownership] || "已挂载现有后台服务"}</strong>
          · 当前地址：<code style="font-family:var(--mono)">${esc(desktopStatus?.baseUrl || `http://127.0.0.1:${desktopStatus?.port || 4310}`)}</code>
          · 托盘常驻：<strong>已开启（关窗退托盘不中断服务）</strong>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;">
          <button class="sm" id="btnDesktopNotifyTest">🔔 测试 Windows 原生通知</button>
          ${desktopStatus?.packaged ? "" : '<button class="sm" id="btnDesktopShortcuts">重建快捷方式</button>'}
          <button class="sm" id="btnDesktopTray">🔽 隐藏到系统托盘</button>
        </div>
      </div>
      <div class="card" style="display:flex;flex-direction:column;gap:8px;">
        <div class="card-title">
          <span>🌐 连接模式（本地 / 远程服务器）</span>
          ${connCfg?.envOverride
            ? `<span class="badge queued">环境变量已接管</span>`
            : `<span class="badge ${isRemote ? "running" : "done"}">${isRemote ? "远程模式" : "本地模式"}</span>`}
        </div>
        <div class="form-grid">
          <div class="field">
            <label>运行模式</label>
            <select id="desktopConnMode" ${connCfg?.addressFromEnv ? "disabled" : ""}>
              ${connCfg?.packaged ? "" : `<option value="local" ${!isRemote ? "selected" : ""}>本地服务（端口 ${esc(String(desktopStatus?.port || 4310))}）</option>`}
              <option value="remote" ${isRemote ? "selected" : ""}>连接服务器</option>
            </select>
          </div>
          <div class="field">
            <label>访问 Token / 密码（远程或开启鉴权时填写）</label>
            <input id="desktopConnToken" type="password" ${connCfg?.tokenFromEnv ? "disabled" : ""} placeholder="${
              connCfg?.hasSavedAuthToken ? "已保存 Token（留空则保持不变）" : "对应 AGENT_COMPANY_AUTH_TOKEN"
            }" />
          </div>
          <div class="field full" id="desktopRemoteUrlWrap" style="${isRemote ? "" : "display:none;"}">
            <label>远程服务器 URL</label>
            <input id="desktopConnRemoteUrl" ${connCfg?.addressFromEnv ? "readonly" : ""} value="${esc(connCfg?.remoteUrl || "")}" placeholder="例如 https://your-host.example.com 或 http://127.0.0.1:4310" />
          </div>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <span style="font-size:11px;color:var(--muted);">配置文件：<code>${esc(connCfg?.configPath || "desktop-config.json")}</code></span>
          <button class="primary sm" id="btnSaveDesktopConn">保存并重新连接</button>
        </div>
      </div>`
    : "";

  if (signal.aborted) return;
  root.innerHTML = `
    ${desktopCard}
    <div class="card" style="display:flex;flex-direction:column;gap:8px;">
      <div class="card-title"><span>平台与记忆仓</span></div>
      ${renderRepoRow("code", "① 平台代码仓 (code · OS 源码)", repos.code)}
      ${renderRepoRow("company", "② 公司本体仓 (company · 组织 + 记忆，忽略 runtime DB)", repos.company)}
    </div>
  `;

  root.querySelectorAll(".repo-open").forEach((b) => { b.onclick = () => window.agentDesktop.openPath(b.dataset.dir); });
  bindClick("btnDesktopNotifyTest", async () => {
    await window.agentDesktop.notifyTest();
    showToast("已触发 Windows 原生通知测试", "success");
  });
  bindClick("btnDesktopShortcuts", async () => {
    const res = await window.agentDesktop.installShortcuts();
    showToast(res.ok ? "已更新桌面与开始菜单快捷方式" : "快捷方式写入失败", res.ok ? "success" : "error");
  });
  bindClick("btnDesktopTray", () => {
    closeModal();
    window.agentDesktop.hideToTray();
  });

  const modeSel = $("desktopConnMode");
  const urlWrap = $("desktopRemoteUrlWrap");
  if (modeSel && urlWrap) {
    modeSel.onchange = () => { urlWrap.style.display = modeSel.value === "remote" ? "" : "none"; };
  }
  const saveConnBtn = $("btnSaveDesktopConn");
  if (saveConnBtn && window.agentDesktop?.saveConnectionConfig) {
    saveConnBtn.onclick = async () => {
      const mode = modeSel?.value || "local";
      const remoteUrl = $("desktopConnRemoteUrl")?.value?.trim() || "";
      const authToken = $("desktopConnToken")?.value || "";
      try {
        saveConnBtn.disabled = true;
        saveConnBtn.textContent = "正在重连...";
        await window.agentDesktop.saveConnectionConfig({ mode, remoteUrl, authToken, keepExistingToken: true });
        closeModal();
        showToast(mode === "remote" ? `已切换至远程服务 ${remoteUrl}` : "已切换回本地托管模式", "success", 3200);
      } catch (err) {
        saveConnBtn.disabled = false;
        saveConnBtn.textContent = "保存并重新连接";
        showToast(err.message || "保存远程连接配置失败", "error");
      }
    };
  }

  root.querySelectorAll(".repo-sync").forEach((btn) => {
    btn.onclick = async () => {
      try {
        const res = await api(`/api/repos/${btn.dataset.repo}/sync`, {
          method: "POST",
          body: JSON.stringify({ push: btn.dataset.push === "true", requestedBy: "owner" }),
        });
        showToast(
          `仓库 ${res.repo} (${res.head})：${res.committed ? "已提交" : "无新变更"}${
            res.pushed ? "，已推送到 GitHub！" : res.pushNote ? `；${res.pushNote}` : ""
          }`,
          "success",
          4200
        );
        if (!signal.aborted) await renderRunExtras(root, signal);
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  });
}

function isAbsoluteDocPath(p) {
  const s = String(p || "").trim();
  return s.startsWith("/") || /^file:\/\//i.test(s) || /^[A-Za-z]:[\\/]/.test(s);
}

function joinRelativeDocPath(baseDir, relPath) {
  const cleanRel = String(relPath || "").trim();
  if (!baseDir || isAbsoluteDocPath(cleanRel)) return cleanRel;
  const sep = baseDir.includes("\\") ? "\\" : "/";
  const parts = baseDir.replace(/[\\/]+$/, "").split(/[\\/]/);
  for (const seg of cleanRel.split(/[\\/]+/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 1) parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join(sep) || cleanRel;
}

function dirnameOfPath(p) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return idx > 0 ? s.slice(0, idx) : "";
}

function formatByteSize(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n < 1024) return `${Math.max(0, Math.round(n))} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

let filePanelRequestSeq = 0;

export function closeFilePanel() {
  filePanelRequestSeq += 1;
  cancelActiveResize();
  const panel = $("filePanel");
  const resizer = $("filePanelResizer");
  withChatScrollAnchor($("chatList"), () => {
    if (panel) panel.hidden = true;
    if (resizer) resizer.hidden = true;
    document.body?.classList?.remove("file-panel-open");
  });
}

export async function openFilePanel(filePath, { baseDir = "", history = [] } = {}) {
  const reqSeq = ++filePanelRequestSeq;
  const targetPath = joinRelativeDocPath(baseDir, filePath);
  const shortName = String(targetPath || filePath || "").split(/[\\/]/).pop() || "文件预览";
  const panel = $("filePanel");
  const resizer = $("filePanelResizer");
  const contentEl = $("filePanelContent");

  withChatScrollAnchor($("chatList"), () => {
    if (panel) panel.hidden = false;
    if (resizer) resizer.hidden = false;
    document.body?.classList?.add("file-panel-open");
  });

  const renderShell = (headerExtra, bodyHtml, { resolvedPath = targetPath, showCopyContent = false, scrollClass = "" } = {}) => {
    if (contentEl) {
      contentEl.innerHTML = `
        <div class="md-reader-header">
          <div class="md-reader-meta">
            <div class="md-reader-title">📄 ${esc(shortName)}${headerExtra ? ` <span class="tag">${esc(headerExtra)}</span>` : ""}</div>
            <div class="md-reader-path" title="${esc(resolvedPath)}">${esc(resolvedPath)}</div>
          </div>
          <div class="md-reader-actions">
            ${history.length > 0 ? `<button class="sm" id="btnMdReaderBack">← 返回</button>` : ""}
            <span class="md-reader-zoom" id="mdReaderZoom" style="display:none;" aria-label="HTML 缩放">
              <button class="sm" id="btnHtmlZoomOut" title="缩小">−</button>
              <button class="sm md-reader-zoom-val" id="btnHtmlZoomReset" title="重置为 100%">100%</button>
              <button class="sm" id="btnHtmlZoomIn" title="放大">+</button>
            </span>
            <button class="sm" id="btnMdReaderRefresh" title="重新读取最新文件内容">↻ 刷新</button>
            <button class="success sm" id="btnMdCopyContent" style="${showCopyContent ? "" : "display:none;"}">📋 复制全文</button>
            <button class="sm" id="btnMdCopyPath">📋 复制路径</button>
            <button class="sm" id="btnMdToggleRaw" style="display:none;">📝 源码</button>
            <button class="primary sm" id="btnMdReaderClose" title="收起右侧文件栏">✕ 关闭</button>
          </div>
        </div>
        <div class="file-panel-scroll${scrollClass ? ` ${scrollClass}` : ""}" id="filePanelScroll">${bodyHtml}</div>
      `;
    }
    bindClick("btnMdReaderClose", closeFilePanel);
    bindClick("btnMdReaderRefresh", () => openFilePanel(resolvedPath, { history }));
    bindClick("btnMdReaderBack", () => {
      const prev = history[history.length - 1];
      if (prev) openFilePanel(prev, { history: history.slice(0, -1) });
    });
    bindClick("btnMdCopyPath", async () => {
      try {
        await navigator.clipboard?.writeText(resolvedPath);
        showToast("已复制文件路径", "success", 2000);
      } catch {
        showToast(`路径：${resolvedPath}`, "info", 3200);
      }
    });
  };

  renderShell("", `<div style="color:var(--muted);padding:12px 0;">正在安全读取文件内容...</div>`);

  try {
    const data = await api(`/api/files/read?path=${encodeURIComponent(targetPath)}`);
    if (reqSeq !== filePanelRequestSeq) return;
    const resolvedPath = data.path || targetPath;
    const resolvedDir = dirnameOfPath(resolvedPath);
    const sizeLabel = `${formatByteSize(data.size)}${data.truncated ? " · 已截断至 512 KB" : ""}`;
    const isBinary = Boolean(data.binary || data.format === "binary");
    const isMarkdown = !isBinary && (data.format === "markdown" || (!data.format && /\.(?:md|markdown)$/i.test(resolvedPath)));
    const isHtml = !isBinary && !isMarkdown && (data.format === "html" || (!data.format && /\.(?:html|htm)$/i.test(resolvedPath)));
    const truncBanner = data.truncated
      ? `<div class="md-reader-banner">⚠️ 文件超过 512 KB 上限，已截断展示前 512 KB 内容（完整文件共 ${esc(
          formatByteSize(data.size)
        )}${isHtml ? "；HTML 截断可能影响排版" : ""}）。</div>`
      : "";

    if (isBinary) {
      const extLabel = data.ext || "二进制";
      renderShell(
        `${extLabel} · ${formatByteSize(data.size)}`,
        `<div class="md-reader-binary card" id="mdReaderBinary">
          <div class="card-title"><span>📦 二进制文件不支持纯文本预览</span><span class="tag">${esc(extLabel)}</span></div>
          <p>文件名：<strong>${esc(data.name || shortName)}</strong> · 大小：<strong>${esc(formatByteSize(data.size))}</strong></p>
          <p class="muted">检测到二进制特征，为避免乱码已跳过纯文本渲染。可点击上方「复制路径」使用本地工具查看。</p>
        </div>`,
        { resolvedPath }
      );
      return;
    }

    const contentText = data.content || "";
    const bodyHtml = isMarkdown
      ? `${truncBanner}
        <div class="md-reader-body msg-body" id="mdReaderBody" data-doc-path="${esc(resolvedPath)}" data-doc-dir="${esc(
          resolvedDir
        )}">${renderMarkdown(contentText, { baseDir: resolvedDir })}</div>
        <pre class="md-reader-raw" id="mdReaderRaw" style="display:none;">${esc(contentText)}</pre>`
      : isHtml
        ? `${truncBanner}
          <div class="md-reader-html-wrap" id="mdReaderHtmlWrap">
            <iframe class="md-reader-html-frame" id="mdReaderHtmlFrame" sandbox="" referrerpolicy="no-referrer" title="${esc(
              data.name || shortName
            )}" srcdoc="${esc(contentText)}"></iframe>
          </div>
          <pre class="md-reader-raw" id="mdReaderRaw" style="display:none;">${esc(contentText)}</pre>`
        : `${truncBanner}
          <pre class="md-reader-raw" id="mdReaderRaw">${esc(contentText)}</pre>`;

    renderShell(
      data.ext ? `${data.ext} · ${sizeLabel}` : sizeLabel,
      bodyHtml,
      { resolvedPath, showCopyContent: true, scrollClass: isHtml ? "is-html-preview" : "" }
    );

    bindClick("btnMdCopyContent", async () => {
      try {
        await navigator.clipboard?.writeText(contentText);
        showToast(`已复制全文（${contentText.length} 字符）`, "success", 2000);
      } catch {
        showToast("剪贴板不可用，请手动选中复制", "warn", 2600);
      }
    });

    if (isMarkdown) {
      const bodyEl = $("mdReaderBody");
      const rawEl = $("mdReaderRaw");
      const toggleBtn = $("btnMdToggleRaw");
      if (bodyEl) {
        bodyEl._mdHistory = [...history];
        if (typeof MutationObserver === "undefined") renderMermaidBlocks(bodyEl);
      }
      if (toggleBtn && bodyEl && rawEl) {
        toggleBtn.style.display = "";
        let showingRaw = false;
        toggleBtn.onclick = () => {
          showingRaw = !showingRaw;
          bodyEl.style.display = showingRaw ? "none" : "";
          rawEl.style.display = showingRaw ? "" : "none";
          toggleBtn.textContent = showingRaw ? "📖 排版" : "📝 源码";
        };
      }
    } else if (isHtml) {
      const wrapEl = $("mdReaderHtmlWrap");
      const frameEl = $("mdReaderHtmlFrame");
      const rawEl = $("mdReaderRaw");
      const toggleBtn = $("btnMdToggleRaw");
      const scrollEl = $("filePanelScroll");
      const zoomWrap = $("mdReaderZoom");
      const zoomOutBtn = $("btnHtmlZoomOut");
      const zoomResetBtn = $("btnHtmlZoomReset");
      const zoomInBtn = $("btnHtmlZoomIn");
      const zoomSteps = [0.5, 0.65, 0.8, 1, 1.25, 1.5];
      let zoomIdx = 3;
      const applyZoom = (nextIdx) => {
        zoomIdx = Math.max(0, Math.min(zoomSteps.length - 1, nextIdx));
        const z = zoomSteps[zoomIdx];
        if (frameEl?.style) {
          if (z === 1) {
            frameEl.style.width = "";
            frameEl.style.height = "";
            frameEl.style.transform = "";
          } else {
            const pct = `${(100 / z).toFixed(2)}%`;
            frameEl.style.width = pct;
            frameEl.style.height = pct;
            frameEl.style.transform = `scale(${z})`;
          }
        }
        if (zoomResetBtn) zoomResetBtn.textContent = `${Math.round(z * 100)}%`;
      };
      if (zoomWrap) zoomWrap.style.display = "";
      if (zoomOutBtn) zoomOutBtn.onclick = () => applyZoom(zoomIdx - 1);
      if (zoomResetBtn) zoomResetBtn.onclick = () => applyZoom(3);
      if (zoomInBtn) zoomInBtn.onclick = () => applyZoom(zoomIdx + 1);
      if (toggleBtn && frameEl && rawEl) {
        toggleBtn.style.display = "";
        let showingRaw = false;
        toggleBtn.onclick = () => {
          showingRaw = !showingRaw;
          if (wrapEl) wrapEl.style.display = showingRaw ? "none" : "";
          else frameEl.style.display = showingRaw ? "none" : "";
          rawEl.style.display = showingRaw ? "" : "none";
          if (zoomWrap) zoomWrap.style.display = showingRaw ? "none" : "";
          scrollEl?.classList?.toggle("is-html-preview", !showingRaw);
          toggleBtn.textContent = showingRaw ? "🌐 预览" : "📝 源码";
        };
      }
    }
  } catch (err) {
    if (reqSeq !== filePanelRequestSeq) return;
    renderShell(
      "读取失败",
      `<div class="md-reader-error">❌ 无法打开文件：${esc(err?.message || "未知错误")}</div>`
    );
  }
}

export const openMarkdownReaderModal = openFilePanel;

export function openNewCeoTopicModal({ onCreate, projects = [], roleLabel = "CEO" } = {}) {
  const activeProjects = (Array.isArray(projects) ? projects : []).filter((p) => p.status !== "archived");
  openModal(`
    <h3>💬 新建 ${esc(roleLabel)} 话题会话</h3>
    <div class="form-grid">
      <div class="field full">
        <label for="newTopicTitle">话题标题（必填）</label>
        <input id="newTopicTitle" placeholder="如：架构重构 / 缺陷排查 / 版本发布" autofocus />
      </div>
      <div class="field full">
        <label for="newTopicProject">绑定项目空间（可选）</label>
        <select id="newTopicProject">
          <option value="">不绑定项目（普通话题）</option>
          ${activeProjects.map((p) => `<option value="${esc(p.slug)}">📁 ${esc(p.name)} (${esc(p.slug)})</option>`).join("")}
        </select>
      </div>
      <div class="field full">
        <label for="newTopicCwd">工作目录（可选，留空沿用项目目录或默认目录）</label>
        <input id="newTopicCwd" placeholder="如：/path/to/workspace" />
      </div>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button id="btnCancelNewTopic">取消</button>
      <button class="primary" id="btnConfirmNewTopic">创建并进入话题</button>
    </div>
  `);
  const titleEl = $("newTopicTitle");
  const projEl = $("newTopicProject");
  const cwdEl = $("newTopicCwd");
  if (projEl && titleEl) {
    projEl.onchange = () => {
      const slug = projEl.value;
      if (slug && !titleEl.value.trim()) {
        const proj = activeProjects.find((p) => p.slug === slug);
        if (proj) titleEl.value = proj.name;
      }
    };
  }
  const submit = async () => {
    const title = titleEl?.value?.trim() || "";
    const cwd = cwdEl?.value?.trim() || "";
    const projectSlug = projEl?.value?.trim() || "";
    if (!title) {
      showToast("请先输入话题标题", "warn");
      titleEl?.focus?.();
      return;
    }
    const btn = $("btnConfirmNewTopic");
    if (btn) btn.disabled = true;
    try {
      await onCreate?.({ title, cwd, projectSlug });
      closeModal();
    } catch (err) {
      if (btn) btn.disabled = false;
      showToast(err?.message || "创建话题失败", "error");
    }
  };
  bindClick("btnCancelNewTopic", closeModal);
  bindClick("btnConfirmNewTopic", submit);
  if (titleEl) {
    titleEl.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    };
    setTimeout(() => titleEl.focus?.(), 20);
  }
}

export function openInviteProjectMemberModal({ project, roles = [], onInvite } = {}) {
  const existing = new Set([...(project?.members || []), ...(project?.tempMembers || [])]);
  if (project?.lead && project.lead !== "owner") existing.add(project.lead);
  const candidates = (Array.isArray(roles) ? roles : []).filter((r) => !r.scopeProject && !existing.has(r.id));
  openModal(`
    <h3>➕ 拉入成员至「${esc(project?.name || project?.slug || "")}」</h3>
    <div class="invite-member-list">
      ${
        candidates.length
          ? candidates
              .map(
                (r) => `<div class="invite-member-row">
                  <div>
                    <strong>${esc(r.avatar || "🤖")} ${esc(r.name)}</strong>
                    <span class="muted">(${esc(r.id)} · T${esc(r.tier)})</span>
                    <div class="muted" style="font-size:12px;">${esc(r.title || "专员")}</div>
                  </div>
                  <button class="primary sm" data-invite-role="${esc(r.id)}">拉入</button>
                </div>`
              )
              .join("")
          : '<p class="muted">所有永久员工均已在项目中。</p>'
      }
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
      <button id="btnCloseInviteModal">关闭</button>
    </div>
  `);
  bindClick("btnCloseInviteModal", closeModal);
  document.querySelectorAll?.("[data-invite-role]")?.forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await onInvite?.(btn.dataset.inviteRole);
        btn.textContent = "已拉入";
      } catch (err) {
        btn.disabled = false;
        showToast(err?.message || "拉入失败", "error");
      }
    };
  });
}

export function openArchiveProjectModal({ project, onArchive } = {}) {
  const tempCount = (project?.tempMembers || []).length;
  openModal(`
    <h3>📦 归档项目「${esc(project?.name || project?.slug || "")}」</h3>
    <p style="line-height:1.6;">将项目清单标为已归档，并批量归档全员同项目会话为只读。<code>projects/${esc(project?.slug || "")}/</code> 目录与全部历史消息完整保留，不自动删除任何文件。</p>
    ${
      tempCount > 0
        ? `<label style="display:flex;align-items:center;gap:8px;margin:10px 0;"><input type="checkbox" id="chkRetireTempMembers" /> 同时裁撤本项目 ${tempCount} 名实习生（回执将列出其工作区遗留文件）</label>`
        : ""
    }
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
      <button id="btnCancelArchiveProject">取消</button>
      <button class="danger" id="btnConfirmArchiveProject">确认归档</button>
    </div>
  `);
  bindClick("btnCancelArchiveProject", closeModal);
  bindClick("btnConfirmArchiveProject", async () => {
    const btn = $("btnConfirmArchiveProject");
    if (btn) btn.disabled = true;
    try {
      const retireTempMembers = Boolean($("chkRetireTempMembers")?.checked);
      await onArchive?.({ retireTempMembers });
      closeModal();
    } catch (err) {
      if (btn) btn.disabled = false;
      showToast(err?.message || "归档项目失败", "error");
    }
  });
}

export function closeImageLightbox() {
  $("imgLightbox")?.classList?.remove("open");
}

export function openImageLightbox(src, caption = "") {
  if (!src || typeof document === "undefined") return;
  let lb = $("imgLightbox");
  if (!lb) {
    lb = document.createElement("div");
    lb.id = "imgLightbox";
    lb.className = "img-lightbox";
    document.body?.appendChild?.(lb);
  }
  lb.innerHTML = `
    <div class="img-lightbox-bar">
      <span class="img-lightbox-caption">${esc(caption || "图片预览")}</span>
      <div style="display:flex;gap:6px;flex-shrink:0;">
        <button class="sm" id="btnLightboxZoom">🔍 100% 原始尺寸</button>
        <button class="primary sm" id="btnLightboxClose">✕ 关闭</button>
      </div>
    </div>
    <div class="img-lightbox-stage" id="imgLightboxStage">
      <img class="img-lightbox-img" id="imgLightboxImg" src="${esc(src)}" alt="${esc(caption)}" />
    </div>
  `;
  lb.classList?.add("open");

  const imgEl = $("imgLightboxImg");
  const zoomBtn = $("btnLightboxZoom");
  const toggleZoom = () => {
    if (!imgEl) return;
    const zoomed = imgEl.classList?.toggle("zoomed");
    if (zoomBtn) zoomBtn.textContent = zoomed ? "🪟 适应窗口" : "🔍 100% 原始尺寸";
  };
  if (imgEl) imgEl.onclick = (e) => { e?.stopPropagation?.(); toggleZoom(); };
  if (zoomBtn) zoomBtn.onclick = (e) => { e?.stopPropagation?.(); toggleZoom(); };
  bindClick("btnLightboxClose", closeImageLightbox);
  const stage = $("imgLightboxStage");
  if (stage) {
    stage.onclick = (e) => {
      if (e.target === stage) closeImageLightbox();
    };
  }
  lb.onclick = (e) => {
    if (e.target === lb) closeImageLightbox();
  };
}
