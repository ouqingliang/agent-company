import { store } from "../store.js";
import { esc } from "../markdown.js";
import { api } from "../api.js";
import { showToast } from "../desktop-ux.js";
import {
  FALLBACK_RUNTIME_CATALOG,
  applyModelChange,
  applyRuntimeChange,
  buildRoleFormState,
  getModelOptions,
  getRuntimeOptions,
  applyProviderChange,
  getPermissionModeOptions,
  getRuntimeSpec,
  getThinkingOptions,
  serializeRoleFormState,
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

export function renderRoleEditor(container, emp, { onSaved }) {
  const detail = store.roleDetails[emp.id];
  const detailRole = detail?.role;
  const resolvedEmp = detailRole ? { ...emp, ...detailRole } : emp;

  if (!detailRole && resolvedEmp.agentsMd === undefined && !Array.isArray(resolvedEmp.triggers)) {
    container.innerHTML = `<div class="card" style="color:var(--muted)">⏳ 正在按需加载岗位完整配置与触发器...</div>`;
    return;
  }

  let catalog = store.runtimeCatalog || FALLBACK_RUNTIME_CATALOG;
  let formState = buildRoleFormState(resolvedEmp, catalog);

  const mgrOptions = [
    `<option value="owner" ${formState.reportsTo === "owner" ? "selected" : ""}>老板（你）</option>`,
    ...store.employees
      .filter((e) => e.id !== emp.id)
      .map((e) => `<option value="${esc(e.id)}" ${formState.reportsTo === e.id ? "selected" : ""}>${esc(e.name)} (${esc(e.id)})</option>`),
  ].join("");

  const session = detail?.activeSession || resolvedEmp.activeSession;
  const presets = Array.isArray(catalog.presets) ? catalog.presets : [];
  const runtimeList = getRuntimeOptions(catalog, formState.runtime);
  const preview = detail?.promptPreview;

  container.innerHTML = `
    <div class="card role-basics">
      <div class="card-title"><h3>基本信息与模型</h3></div>
      ${emp.id === "ceo" ? `<div class="role-model-hint" id="edCeoDefaultHint">此处修改为<strong>新建话题</strong>的默认模型，不影响已存在的老话题。切换已有话题请到 CEO 对话顶部。</div>` : ""}
      <div class="form-grid">
        <div class="field"><label>岗位名称</label><input id="edName" value="${esc(formState.name)}" /></div>
        <div class="field"><label>职称</label><input id="edTitle" value="${esc(formState.title)}" /></div>
        <div class="field"><label>汇报上级</label><select id="edReportsTo">${mgrOptions}</select></div>
        <div class="field"><label>职级 (Tier)</label><input id="edTier" type="number" min="1" max="5" value="${formState.tier}" /></div>
      </div>
      ${presets.length ? `<div class="quick-chips">${presets.map((p, idx) => `<button class="chip" data-preset="${idx}">⚡ ${esc(p.label)}</button>`).join("")}</div>` : ""}
      <div class="form-grid">
        <div class="field">
          <label>执行引擎 (Runtime)</label>
          <select id="edRuntime">
            ${runtimeList.map((rt) => `<option value="${esc(rt.id)}" ${formState.runtime === rt.id ? "selected" : ""}>${esc(rt.label)}</option>`).join("")}
          </select>
        </div>
        <div class="field" id="edProviderWrap">
          <label>Provider</label>
          ${renderPickerFieldHtml({ id: "edProvider", placeholder: "输入自定义 Provider", ariaLabel: "Provider" })}
        </div>
        <div class="field">
          <label>模型</label>
          ${renderPickerFieldHtml({ id: "edModel", placeholder: "输入自定义模型 ID", ariaLabel: "模型" })}
          <small id="edModelAliasHint" class="picker-alias-hint" style="display:none;"></small>
        </div>
        <div class="field" id="edThinkingWrap">
          <label>思考档位 (Thinking)</label>
          <select id="edThinking"></select>
          <span id="edThinkingHint" class="model-thinking-fixed" style="display:none;"></span>
        </div>
        <div class="field">
          <label>执行权限</label>
          <select id="edPermissionMode"></select>
        </div>
      </div>
    </div>

    <section class="card role-agents">
      <div class="card-title"><label for="edAgentsMd">岗位 AGENTS.md</label><small>保存即热生效</small></div>
      <code class="field-hint">workspaces/${esc(emp.id)}/AGENTS.md</code>
      <textarea id="edAgentsMd" rows="7" spellcheck="false"></textarea>
      ${preview ? `<details class="prompt-preview">
        <summary>👁️ 预览实际注入的完整系统提示词</summary>
        <div class="prompt-preview-toolbar">
          <label for="edPromptMode">启动目录</label>
          <select id="edPromptMode"><option value="externalDirPrompt">外部代码目录</option><option value="defaultDirPrompt">岗位默认目录</option></select>
          <span class="field-hint">${preview.nativeLoadedAtDefaultDir ? "默认目录由引擎原生加载岗位说明" : "默认目录由平台注入岗位说明"} · 当前已保存配置</span>
        </div>
        <pre id="edPromptText" tabindex="0"></pre>
      </details>` : ""}
    </section>

    <details class="card role-advanced">
      <summary>高级设置</summary>
      <div class="field-hint">
        <p>常驻会话 · ${session ? esc(session.active_session_id) + "（" + Number(session.turn_count) + " 轮）" : "尚无"}</p>
        <p>连续失败 · ${Number(emp.state?.consecutiveErrors || 0)} 次</p>
        <p>授权 · ${resolvedEmp.effectiveAuthority?.canGitPush ? "可推送代码" : "本地开发"} · ${resolvedEmp.effectiveAuthority?.canOperateRemoteInfra ? "可操作远程基础设施" : "无远程基础设施授权"}</p>
      </div>
      <div class="card-title">
        <h4>定时触发器</h4>
        <button class="sm" id="btnAddTrigger">+ 新增触发器</button>
      </div>
      <div id="triggerList" class="trigger-list"></div>
      <div class="form-grid" style="margin-top:10px;">
        <div class="field"><label>连续失败熔断阈值</label><input id="edMaxErr" type="number" min="1" value="${formState.maxConsecutiveErrors}" /></div>
        <div class="field"><label>单轮超时秒数 (0 = 不限)</label><input id="edRunTimeout" type="number" min="0" value="${formState.runTimeoutSec}" /></div>
      </div>
    </details>
    <footer class="role-save"><button class="primary" id="btnSaveRole">保存并热生效</button></footer>
  `;

  const edAgentsMd = document.getElementById("edAgentsMd");
  edAgentsMd.value = formState.agentsMd;
  const originalEditorText = edAgentsMd.value;
  if (preview) {
    const mode = document.getElementById("edPromptMode");
    const text = document.getElementById("edPromptText");
    mode.onchange = () => { text.textContent = preview[mode.value]; };
    mode.onchange();
  }

  const edRuntime = document.getElementById("edRuntime");
  const edProviderWrap = document.getElementById("edProviderWrap");
  const edProvider = document.getElementById("edProvider");
  const edProviderCustom = document.getElementById("edProviderCustom");
  const edProviderCustomWrap = document.getElementById("edProviderCustomWrap");
  const edProviderResetList = document.getElementById("edProviderResetList");
  const edModel = document.getElementById("edModel");
  const edModelCustom = document.getElementById("edModelCustom");
  const edModelCustomWrap = document.getElementById("edModelCustomWrap");
  const edModelResetList = document.getElementById("edModelResetList");
  const edModelAliasHint = document.getElementById("edModelAliasHint");
  const edThinkingWrap = document.getElementById("edThinkingWrap");
  const edThinking = document.getElementById("edThinking");
  const edThinkingHint = document.getElementById("edThinkingHint");
  const edPermissionMode = document.getElementById("edPermissionMode");
  const triggerListEl = document.getElementById("triggerList");

  let customProviderMode = false;
  let customModelMode = false;

  function updateAliasHint(rawValue) {
    if (!edModelAliasHint) return;
    const notice = formatAliasNotice(rawValue);
    edModelAliasHint.textContent = notice;
    if (edModelAliasHint.style) edModelAliasHint.style.display = notice ? "" : "none";
  }

  function syncThinkingOptions(rt) {
    const thinkingOpts = getThinkingOptions(catalog, rt.id, formState.model, formState.thinking, formState.provider);
    edThinking.innerHTML = thinkingOpts.map((t) => `<option value="${esc(t.value)}">${esc(t.label)}</option>`).join("");
    if (!thinkingOpts.some((t) => t.value === formState.thinking)) {
      formState.thinking = rt.defaultThinking || thinkingOpts[0]?.value || "low";
    }
    edThinking.value = formState.thinking;
    syncThinkingVisibility({ selectEl: edThinking, hintEl: edThinkingHint, wrapEl: edThinkingWrap, runtimeId: rt.id, modelId: formState.model });
  }

  function syncModels(rt) {
    const modelOpts = getModelOptions(catalog, rt.id, formState.model, formState.provider)
      .map((m) => ({ value: m.id, label: m.label || m.id }));
    syncSelectWithCustom({
      selectEl: edModel,
      customInputEl: edModelCustom,
      customWrapEl: edModelCustomWrap,
      options: modelOpts,
      currentValue: formState.model,
      customOptionLabel: "自定义模型 ID…",
      forceCustom: customModelMode,
    });
    updateAliasHint(formState.model);
    syncThinkingOptions(rt);
  }

  function syncCapabilityControls() {
    const rt = getRuntimeSpec(catalog, formState.runtime);
    if (!rt) return;

    edRuntime.value = rt.id;
    edProviderWrap.style.display = rt.usesProvider ? "" : "none";
    const providerOpts = (rt.providers || []).map((p) => ({ value: p, label: p }));
    syncSelectWithCustom({
      selectEl: edProvider,
      customInputEl: edProviderCustom,
      customWrapEl: edProviderCustomWrap,
      options: providerOpts,
      currentValue: rt.usesProvider ? formState.provider || rt.defaultProvider || "" : rt.defaultProvider || "",
      customOptionLabel: "自定义 Provider…",
      forceCustom: rt.usesProvider && customProviderMode,
    });

    syncModels(rt);

    const permOpts = getPermissionModeOptions(catalog, rt.id, formState.permissionMode);
    edPermissionMode.innerHTML = permOpts.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join("");
    if (!permOpts.some((m) => m.id === formState.permissionMode)) {
      formState.permissionMode = rt.defaultPermissionMode || permOpts[0]?.id || "full";
    }
    edPermissionMode.value = formState.permissionMode;
  }

  function renderTriggers() {
    if (!formState.triggers.length) {
      triggerListEl.innerHTML = `<div class="field-hint" style="padding:6px 0;">暂无自动触发器（点击右上角「+ 新增触发器」添加）。</div>`;
      return;
    }

    triggerListEl.innerHTML = formState.triggers
      .map((trig, idx) => {
        const prechecks = [...new Set([...(store.availablePrechecks || []), trig.precheck].filter(Boolean))];
        const precheckOpts = prechecks.map((p) => `<option value="${esc(p)}" ${trig.precheck === p ? "selected" : ""}>${esc(p)}</option>`).join("");
        return `
          <div class="trigger-card" data-trig-idx="${idx}">
            <div class="trigger-card-head">
              <strong>触发器 #${idx + 1} · ${esc(trig.id || `trigger-${idx + 1}`)}</strong>
              <div style="display:flex;gap:8px;align-items:center;">
                <label style="display:flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;">
                  <input type="checkbox" class="trig-enabled" ${trig.enabled ? "checked" : ""} /> 启用
                </label>
                <button type="button" class="danger sm trig-delete" data-del-idx="${idx}">删除</button>
              </div>
            </div>
            <div class="form-grid">
              <div class="field"><label>触发器 ID</label><input class="trig-id" value="${esc(trig.id)}" /></div>
              <div class="field"><label>显示名称</label><input class="trig-name" value="${esc(trig.name)}" /></div>
              <div class="field"><label>0-Token 预检器</label><select class="trig-precheck">${precheckOpts}</select></div>
              <div class="field"><label>巡检周期 (秒)</label><input class="trig-interval" type="number" min="5" value="${Number(trig.intervalSec || 600)}" /></div>
              <div class="field full"><label>目标目录</label><input class="trig-dir" value="${esc(trig.targetDir || "")}" placeholder="/path/to/workspace" /></div>
              <div class="field full"><label>执行指令 (prompt)</label><textarea class="trig-prompt" rows="2">${esc(trig.prompt || "")}</textarea></div>
            </div>
          </div>
        `;
      })
      .join("");

    triggerListEl.querySelectorAll(".trigger-card").forEach((card) => {
      const idx = Number(card.dataset.trigIdx);
      const syncCardToState = () => {
        const cur = formState.triggers[idx];
        if (!cur) return;
        cur.id = card.querySelector(".trig-id").value.trim() || `trigger-${idx + 1}`;
        cur.name = card.querySelector(".trig-name").value.trim() || cur.id;
        cur.enabled = card.querySelector(".trig-enabled").checked;
        cur.precheck = card.querySelector(".trig-precheck").value;
        cur.intervalSec = Math.max(5, Number(card.querySelector(".trig-interval").value || 600));
        cur.targetDir = card.querySelector(".trig-dir").value.trim();
        cur.prompt = card.querySelector(".trig-prompt").value;
      };
      card.querySelectorAll("input, select, textarea").forEach((el) => {
        el.onchange = syncCardToState;
        el.oninput = syncCardToState;
      });
    });

    triggerListEl.querySelectorAll(".trig-delete").forEach((btn) => {
      btn.onclick = () => {
        formState.triggers.splice(Number(btn.dataset.delIdx), 1);
        renderTriggers();
      };
    });
  }

  // The plugins dialog can open over an unsaved role. Refresh just its model controls.
  edProvider.addEventListener?.("pi-catalog", () => {
    catalog = store.runtimeCatalog;
    if (formState.runtime === "pi") {
      formState = applyModelChange(formState, formState.model, catalog);
      syncCapabilityControls();
    }
  });
  edRuntime.onchange = () => {
    customProviderMode = false;
    customModelMode = false;
    formState = applyRuntimeChange(formState, edRuntime.value, catalog);
    syncCapabilityControls();
  };
  const onProviderEdited = () => {
    if (edProvider.value === CUSTOM_PICKER_VALUE) {
      if (customProviderMode) return;
      customProviderMode = true;
      if (edProviderCustomWrap?.style) edProviderCustomWrap.style.display = "";
      if (edProvider.style) edProvider.style.display = "none";
      if (edProviderCustom) {
        edProviderCustom.value = formState.provider || "";
        edProviderCustom.focus?.();
      }
      return;
    }
    customProviderMode = false;
    const provider = readPickerValue(edProvider, edProviderCustom);
    if (provider === formState.provider) return;
    customModelMode = false;
    formState = applyProviderChange(formState, provider, catalog);
    const rt = getRuntimeSpec(catalog, formState.runtime);
    if (rt) syncModels(rt);
  };
  edProvider.onchange = onProviderEdited;
  edProvider.oninput = onProviderEdited;
  if (edProviderCustom) {
    const onCustomProvider = () => {
      const synced = syncCustomProviderState(formState, edProviderCustom.value, catalog, customModelMode);
      if (!synced.changed) return;
      formState = synced.state;
      customModelMode = synced.customModelMode;
      const rt = getRuntimeSpec(catalog, formState.runtime);
      if (rt) syncModels(rt);
    };
    edProviderCustom.oninput = onCustomProvider;
  }
  if (edProviderResetList) {
    edProviderResetList.onclick = () => {
      customProviderMode = false;
      const rt = getRuntimeSpec(catalog, formState.runtime);
      if (rt && !rt.providers?.includes(formState.provider)) {
        formState = applyProviderChange(formState, rt.defaultProvider, catalog);
      }
      syncCapabilityControls();
    };
  }
  const onModelEdited = () => {
    if (edModel.value === CUSTOM_PICKER_VALUE) {
      customModelMode = true;
      if (edModelCustomWrap?.style) edModelCustomWrap.style.display = "";
      if (edModel.style) edModel.style.display = "none";
      if (edModelCustom) {
        edModelCustom.value = formState.model || "";
        edModelCustom.focus?.();
      }
      return;
    }
    customModelMode = false;
    const raw = readPickerValue(edModel, edModelCustom);
    updateAliasHint(raw);
    formState = applyModelChange(formState, raw, catalog);
    const rt = getRuntimeSpec(catalog, formState.runtime);
    if (rt) syncThinkingOptions(rt);
  };
  edModel.oninput = onModelEdited;
  edModel.onchange = onModelEdited;
  if (edModelCustom) {
    const onCustomModelInput = () => {
      const raw = edModelCustom.value.trim();
      updateAliasHint(raw);
      formState = applyModelChange(formState, raw, catalog);
      const rt = getRuntimeSpec(catalog, formState.runtime);
      if (rt) syncThinkingOptions(rt);
    };
    edModelCustom.oninput = onCustomModelInput;
    edModelCustom.onchange = onCustomModelInput;
  }
  if (edModelResetList) {
    edModelResetList.onclick = () => {
      customModelMode = false;
      const rt = getRuntimeSpec(catalog, formState.runtime);
      if (rt) syncModels(rt);
    };
  }
  edThinking.onchange = () => {
    formState.thinking = edThinking.value;
  };
  edPermissionMode.onchange = () => {
    formState.permissionMode = edPermissionMode.value;
  };

  container.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.onclick = () => {
      const p = presets[Number(btn.dataset.preset)];
      if (!p) return;
      customProviderMode = false;
      customModelMode = false;
      Object.assign(formState, { runtime: p.runtime, provider: p.provider, model: p.model, thinking: p.thinking });
      syncCapabilityControls();
    };
  });

  document.getElementById("btnAddTrigger").onclick = () => {
    const nextIdx = formState.triggers.length + 1;
    formState.triggers.push({
      id: `auto-check-${nextIdx}`,
      name: `自动巡检 #${nextIdx}`,
      enabled: true,
      intervalSec: 1800,
      precheck: (store.availablePrechecks || [])[0] || "git_workspace_delta",
      targetDir: "",
      params: { onlyOnChange: true },
      prompt: "执行自动巡检并将发现汇报 CEO 收件箱。",
    });
    renderTriggers();
  };

  syncCapabilityControls();
  renderTriggers();

  document.getElementById("btnSaveRole").onclick = async () => {
    formState.name = document.getElementById("edName").value.trim();
    formState.title = document.getElementById("edTitle").value.trim();
    formState.reportsTo = document.getElementById("edReportsTo").value;
    formState.tier = Number(document.getElementById("edTier").value);
    formState.runtime = edRuntime.value;
    formState.provider = readPickerValue(edProvider, edProviderCustom);
    formState.model = readPickerValue(edModel, edModelCustom);
    formState.thinking = edThinking.value;
    formState.permissionMode = edPermissionMode.value;
    if (edAgentsMd.value !== originalEditorText) formState.agentsMd = edAgentsMd.value;
    formState.maxConsecutiveErrors = Number(document.getElementById("edMaxErr").value || 3);
    const rawTimeout = document.getElementById("edRunTimeout").value;
    formState.runTimeoutSec = rawTimeout === "" ? 0 : Math.max(0, Number(rawTimeout));

    const updated = serializeRoleFormState(resolvedEmp, formState, catalog);
    try {
      await api("/api/roles", { method: "POST", body: JSON.stringify(updated) });
      await onSaved();
      showToast(`岗位 ${updated.name} 已热更新生效！`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  };
}
