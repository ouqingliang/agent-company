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
          <input id="edProvider" list="edProviderList" value="${esc(formState.provider)}" />
          <datalist id="edProviderList"></datalist>
        </div>
        <div class="field">
          <label>模型 (选择预设或直接输入)</label>
          <input id="edModel" list="edModelList" value="${esc(formState.model)}" placeholder="选择或输入模型 ID" />
          <datalist id="edModelList"></datalist>
        </div>
        <div class="field">
          <label>思考档位 (Thinking)</label>
          <select id="edThinking"></select>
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
  const edProviderList = document.getElementById("edProviderList");
  const edModel = document.getElementById("edModel");
  const edModelList = document.getElementById("edModelList");
  const edThinking = document.getElementById("edThinking");
  const edPermissionMode = document.getElementById("edPermissionMode");
  const triggerListEl = document.getElementById("triggerList");

  function syncThinkingOptions(rt) {
    const thinkingOpts = getThinkingOptions(catalog, rt.id, formState.model, formState.thinking, formState.provider);
    edThinking.innerHTML = thinkingOpts.map((t) => `<option value="${esc(t.value)}">${esc(t.label)}</option>`).join("");
    if (!thinkingOpts.some((t) => t.value === formState.thinking)) {
      formState.thinking = rt.defaultThinking || thinkingOpts[0]?.value || "low";
    }
    edThinking.value = formState.thinking;
  }

  function syncModels(rt) {
    const modelOpts = getModelOptions(catalog, rt.id, formState.model, formState.provider);
    edModelList.innerHTML = modelOpts.map((m) => `<option value="${esc(m.id)}">${esc(m.label || m.id)}</option>`).join("");
    edModel.value = formState.model;

    syncThinkingOptions(rt);
  }

  function syncCapabilityControls() {
    const rt = getRuntimeSpec(catalog, formState.runtime);
    if (!rt) return;

    edRuntime.value = rt.id;
    edProviderWrap.style.display = rt.usesProvider ? "" : "none";
    edProviderList.innerHTML = (rt.providers || []).map((p) => `<option value="${esc(p)}"></option>`).join("");
    edProvider.value = rt.usesProvider ? formState.provider || rt.defaultProvider || "" : rt.defaultProvider || "";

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
  edProvider.addEventListener("pi-catalog", () => {
    catalog = store.runtimeCatalog;
    if (formState.runtime === "pi") {
      formState = applyModelChange(formState, formState.model, catalog);
      syncCapabilityControls();
    }
  });
  edRuntime.onchange = () => {
    formState = applyRuntimeChange(formState, edRuntime.value, catalog);
    syncCapabilityControls();
  };
  edProvider.oninput = () => {
    const provider = edProvider.value.trim();
    if (provider === formState.provider) return;
    formState = applyProviderChange(formState, provider, catalog);
    const rt = getRuntimeSpec(catalog, formState.runtime);
    if (rt) syncModels(rt);
  };
  const onModelEdited = () => {
    formState = applyModelChange(formState, edModel.value, catalog);
    const rt = getRuntimeSpec(catalog, formState.runtime);
    if (rt) syncThinkingOptions(rt);
  };
  edModel.oninput = onModelEdited;
  edModel.onchange = onModelEdited;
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
    formState.provider = edProvider.value.trim();
    formState.model = edModel.value.trim();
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
