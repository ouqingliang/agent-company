import { esc } from "./markdown.js";
import {
  applyModelChange,
  applyProviderChange,
  getModelOptions,
  resolveModelAlias,
  supportsExplicitThinking,
} from "./role-form-model.js";

export const CUSTOM_PICKER_VALUE = "__custom__";

export function syncCustomProviderState(state, provider, catalog, prevCustomModelMode = false) {
  const nextProvider = String(provider ?? "").trim();
  if (nextProvider === state.provider) {
    return { state, customModelMode: prevCustomModelMode, changed: false };
  }
  const matched = getModelOptions(catalog, state.runtime, "", nextProvider);
  if (matched.length > 0) {
    if (matched.some((m) => m.id === state.model)) {
      return {
        state: applyModelChange({ ...state, provider: nextProvider }, state.model, catalog),
        customModelMode: false,
        changed: true,
      };
    }
    return {
      state: applyProviderChange(state, nextProvider, catalog),
      customModelMode: false,
      changed: true,
    };
  }
  return {
    state: applyModelChange({ ...state, provider: nextProvider }, state.model, catalog),
    customModelMode: true,
    changed: true,
  };
}

export function formatAliasNotice(rawModel) {
  const { model, aliasedFrom } = resolveModelAlias(rawModel);
  if (!aliasedFrom) return "";
  return `已将历史别名 ${aliasedFrom} 映射为 ${model}`;
}

export function thinkingHintText(runtimeId, modelId) {
  if (supportsExplicitThinking(runtimeId, modelId)) return "";
  return /^gemini-pro-orchestrator/i.test(String(modelId || "").trim())
    ? "思考档位由编排器决定"
    : "思考档位由模型名决定";
}

export function formatSessionModelBadge(session, fallbackEmp = null) {
  const runtime = session?.modelRuntime || session?.model_runtime || fallbackEmp?.runtime || "";
  const model = session?.modelId || session?.model_id || fallbackEmp?.model || "";
  const thinking = session?.modelThinking || session?.model_thinking || fallbackEmp?.thinking || "";
  const parts = [runtime, model].filter(Boolean);
  if (runtime && supportsExplicitThinking(runtime, model) && thinking && thinking !== "off") {
    parts.push(thinking);
  }
  return parts.join(" · ");
}

export function renderPickerFieldHtml({
  id,
  customId = `${id}Custom`,
  resetId = `${id}ResetList`,
  placeholder = "",
  selectClass = "",
  inputClass = "",
  ariaLabel = "",
} = {}) {
  const cls = selectClass ? ` class="${esc(selectClass)}"` : "";
  const iCls = inputClass ? ` class="${esc(inputClass)}"` : "";
  const aria = ariaLabel ? ` aria-label="${esc(ariaLabel)}"` : "";
  return `<div class="picker-combo">
    <select id="${esc(id)}"${cls}${aria}></select>
    <div id="${esc(customId)}Wrap" class="picker-custom-wrap" style="display:none;">
      <input id="${esc(customId)}"${iCls}${aria} placeholder="${esc(placeholder)}" />
      <button type="button" class="sm picker-back-btn" id="${esc(resetId)}" title="返回下拉列表">↩ 列表</button>
    </div>
  </div>`;
}

export function syncSelectWithCustom({
  selectEl,
  customInputEl,
  customWrapEl,
  options,
  currentValue,
  customOptionLabel = "自定义…",
  forceCustom = false,
}) {
  if (!selectEl) return { isCustom: false, value: String(currentValue || "").trim() };
  const val = String(currentValue || "").trim();
  const hasOption = options.some((o) => o.value === val);
  const optRows = [
    ...options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`),
    `<option value="${CUSTOM_PICKER_VALUE}">${esc(customOptionLabel)}</option>`,
  ];
  selectEl.innerHTML = optRows.join("");
  const showCustom = Boolean(forceCustom || (val && !hasOption));
  if (customWrapEl?.style) customWrapEl.style.display = showCustom ? "" : "none";
  if (selectEl.style) selectEl.style.display = showCustom ? "none" : "";
  if (showCustom) {
    selectEl.value = CUSTOM_PICKER_VALUE;
    if (customInputEl) customInputEl.value = val;
  } else {
    selectEl.value = hasOption ? val : options[0]?.value || "";
    if (customInputEl) customInputEl.value = "";
  }
  return { isCustom: showCustom, value: showCustom ? val : selectEl.value };
}

export function readPickerValue(selectEl, customInputEl) {
  if (!selectEl) return "";
  if (selectEl.value === CUSTOM_PICKER_VALUE) return String(customInputEl?.value || "").trim();
  return String(selectEl.value || "").trim();
}

export function syncThinkingVisibility({ selectEl, hintEl, wrapEl, runtimeId, modelId }) {
  const showSelect = supportsExplicitThinking(runtimeId, modelId);
  if (selectEl?.style) selectEl.style.display = showSelect ? "" : "none";
  if (hintEl) {
    const text = thinkingHintText(runtimeId, modelId);
    hintEl.textContent = text;
    if (hintEl.style) hintEl.style.display = showSelect ? "none" : "";
  }
  if (wrapEl?.dataset) wrapEl.dataset.thinkingFixed = showSelect ? "0" : "1";
  return showSelect;
}
