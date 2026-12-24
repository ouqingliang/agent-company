import { esc } from "./markdown.js";

const MERMAID_SCRIPT_URL = "/vendor/mermaid.min.js";
const STICK_BOTTOM_THRESHOLD_PX = 24;
const DARK_THEME_VARS = {
  background: "transparent",
  fontFamily: '"Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif',
  primaryColor: "#1e293b",
  primaryTextColor: "#e6edf7",
  primaryBorderColor: "#6366f1",
  secondaryColor: "#172033",
  secondaryTextColor: "#e6edf7",
  secondaryBorderColor: "#475569",
  tertiaryColor: "#111827",
  tertiaryTextColor: "#cbd5e1",
  tertiaryBorderColor: "#334155",
  lineColor: "#94a3b8",
  textColor: "#e6edf7",
  edgeLabelBackground: "#111622",
  clusterBkg: "rgba(30, 41, 59, 0.55)",
  clusterBorder: "#475569",
  actorBkg: "#1e293b",
  actorBorder: "#6366f1",
  actorTextColor: "#e6edf7",
  signalColor: "#94a3b8",
  signalTextColor: "#e6edf7",
  noteBkgColor: "#1f2937",
  noteTextColor: "#e6edf7",
  noteBorderColor: "#64748b",
};

const ALLOWED_SVG_TAGS = new Set([
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "text", "tspan", "defs", "marker", "clippath", "lineargradient", "radialgradient",
  "stop", "pattern", "mask", "title", "desc", "style", "foreignobject", "symbol", "use",
]);
const ALLOWED_HTML_TAGS = new Set([
  "div", "span", "p", "br", "b", "strong", "i", "em", "u", "small", "sub", "sup", "code", "ul", "ol", "li",
]);
const FORBIDDEN_SOURCE_PATTERNS = [
  /<\s*(?:script|iframe|object|embed|link|meta|img|image|audio|video|source|form|input|button|textarea|select)\b/i,
  /\bon[a-z]+\s*=/i,
  /\b(?:javascript|vbscript|file)\s*:/i,
  /\bdata\s*:\s*text\/html/i,
  /\bhttps?:\/\//i,
  /@import\b/i,
  /\burl\s*\(\s*['"]?\s*(?!#)/i,
  /%%\s*\{[\s\S]*?\}\s*%%/,
];

let mermaidLoadPromise = null;
let initializedTheme = null;
let renderSeq = 0;
let renderQueue = Promise.resolve();
let observerBound = false;
let observerTimer = null;
let onZoomHandler = null;

function hashSource(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export function resolveMermaidTheme() {
  if (typeof document !== "undefined") {
    const dt = document.documentElement?.dataset?.theme || "";
    if (dt === "light" || document.body?.classList?.contains("theme-light")) return "default";
    if (dt === "dark" || document.body?.classList?.contains("theme-dark")) return "dark";
  }
  return "dark";
}

export function buildMermaidConfig(theme = resolveMermaidTheme()) {
  const isDark = theme === "dark";
  return {
    startOnLoad: false,
    securityLevel: "strict",
    theme: isDark ? "dark" : "default",
    ...(isDark ? { themeVariables: DARK_THEME_VARS } : {}),
    flowchart: { htmlLabels: true, curve: "basis" },
    sequence: { useMaxWidth: true },
    state: { useMaxWidth: true },
    suppressErrorRendering: true,
  };
}

export function validateMermaidSource(source) {
  const raw = String(source || "");
  if (!raw.trim()) return { ok: false, reason: "图表内容为空" };
  for (const pat of FORBIDDEN_SOURCE_PATTERNS) {
    if (pat.test(raw)) {
      return { ok: false, reason: "检测到不允许的外部资源、指令或 HTML 标签，已出于安全原因回退源码" };
    }
  }
  return { ok: true, reason: "" };
}

function sanitizeStyleText(cssText) {
  return String(cssText || "")
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/url\s*\(\s*['"]?\s*(?!#)[^)]*\)/gi, "none")
    .replace(/expression\s*\([^)]*\)/gi, "none");
}

function isSafeRefValue(val) {
  const v = String(val || "").trim();
  if (!v) return false;
  return v.startsWith("#");
}

export function sanitizeMermaidSvg(svgText) {
  const raw = String(svgText || "");
  if (!raw || typeof DOMParser === "undefined") return "";
  const parser = new DOMParser();
  const parsed = parser.parseFromString(raw, "text/html");
  const svgEl = parsed.querySelector("svg");
  if (!svgEl) return "";

  const walk = (el) => {
    for (const child of [...el.children]) {
      const tag = child.tagName.toLowerCase();
      const inHtml = child.namespaceURI === "http://www.w3.org/1999/xhtml";
      const allowed = inHtml ? ALLOWED_HTML_TAGS.has(tag) : ALLOWED_SVG_TAGS.has(tag);
      if (!allowed) {
        child.remove();
        continue;
      }
      if (tag === "style") {
        child.textContent = sanitizeStyleText(child.textContent);
      }
      for (const attr of [...child.attributes]) {
        const name = attr.name.toLowerCase();
        const val = String(attr.value || "");
        if (name.startsWith("on") || name === "src" || name === "srcset" || name === "action" || name === "formaction") {
          child.removeAttribute(attr.name);
        } else if (name === "href" || name === "xlink:href") {
          if (!isSafeRefValue(val)) child.removeAttribute(attr.name);
        } else if (name === "style") {
          child.setAttribute(attr.name, sanitizeStyleText(val));
        } else if (/url\s*\(\s*['"]?\s*(?!#)/i.test(val) || /javascript:|vbscript:|data:text\/html/i.test(val)) {
          child.removeAttribute(attr.name);
        }
      }
      walk(child);
    }
  };
  for (const attr of [...svgEl.attributes]) {
    const name = attr.name.toLowerCase();
    if (name.startsWith("on") || name === "href" || name === "xlink:href") {
      svgEl.removeAttribute(attr.name);
    } else if (name === "style") {
      svgEl.setAttribute(attr.name, sanitizeStyleText(attr.value));
    }
  }
  walk(svgEl);
  return svgEl.outerHTML;
}

function loadMermaid() {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.reject(new Error("mermaid requires browser DOM"));
  }
  if (window.mermaid?.render) return Promise.resolve(window.mermaid);
  if (mermaidLoadPromise) return mermaidLoadPromise;
  mermaidLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-vendor-mermaid="1"]`);
    if (existing) {
      existing.addEventListener("load", () => (window.mermaid?.render ? resolve(window.mermaid) : reject(new Error("mermaid global missing"))), { once: true });
      existing.addEventListener("error", () => reject(new Error("无法加载本地 Mermaid 渲染库")), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = MERMAID_SCRIPT_URL;
    script.async = true;
    script.dataset.vendorMermaid = "1";
    script.onload = () => {
      if (window.mermaid?.render) resolve(window.mermaid);
      else reject(new Error("mermaid global missing"));
    };
    script.onerror = () => {
      script.remove();
      mermaidLoadPromise = null;
      reject(new Error("无法加载本地 Mermaid 渲染库"));
    };
    (document.head || document.body || document.documentElement).appendChild(script);
  });
  return mermaidLoadPromise;
}

function withChatScrollAnchor(el, mutate) {
  const chatList = el?.closest?.("#chatList");
  const stickBottom = Boolean(
    chatList && chatList.scrollHeight - chatList.scrollTop - chatList.clientHeight <= STICK_BOTTOM_THRESHOLD_PX
  );
  mutate();
  if (stickBottom && chatList) {
    chatList.scrollTop = chatList.scrollHeight;
  }
}

function showFallback(container, source, reason) {
  const stage = container.querySelector(".md-mermaid-stage") || container;
  const note = reason ? `<div class="md-mermaid-error">⚠️ Mermaid 图表渲染失败，已回退显示源码：${esc(reason)}</div>` : "";
  withChatScrollAnchor(container, () => {
    stage.innerHTML = `${note}<pre class="md-code-block md-mermaid-fallback"><code>${esc(source)}</code></pre>`;
    container.classList.add("md-mermaid-failed");
    container.classList.remove("md-mermaid-ready");
  });
}

export function svgToDataUrl(svgHtml, theme = resolveMermaidTheme()) {
  let xml = String(svgHtml || "");
  if (!/xmlns=/.test(xml)) {
    xml = xml.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  const bg = theme === "dark" ? "#0b0e14" : "#ffffff";
  if (/style="([^"]*)"/.test(xml)) {
    xml = xml.replace(/<svg([^>]*?)style="([^"]*)"/, `<svg$1style="background:${bg};$2"`);
  } else {
    xml = xml.replace("<svg", `<svg style="background:${bg};"`);
  }
  xml = xml.replace(/<(br|hr)(\s[^>]*)?(?<!\/)>/gi, "<$1$2/>");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
}

export function renderMermaidBlocks(root = typeof document !== "undefined" ? document : null) {
  if (!root || typeof root.querySelectorAll !== "function") return Promise.resolve();
  const blocks = [...root.querySelectorAll(".md-mermaid[data-mermaid-source]")];
  if (!blocks.length) return Promise.resolve();
  const theme = resolveMermaidTheme();
  const pending = blocks.filter((el) => {
    const src = el.dataset.mermaidSource || "";
    const key = `${theme}:${hashSource(src)}`;
    return Boolean(src.trim()) && el.dataset.mermaidRendered !== key;
  });
  if (!pending.length) return Promise.resolve();

  const run = async () => {
    let mermaid;
    try {
      mermaid = await loadMermaid();
    } catch (err) {
      for (const el of pending) {
        if (!el.isConnected) continue;
        showFallback(el, el.dataset.mermaidSource || "", err?.message || "加载失败");
      }
      return;
    }

    if (initializedTheme !== theme) {
      mermaid.initialize(buildMermaidConfig(theme));
      initializedTheme = theme;
    }

    for (const el of pending) {
      if (!el.isConnected) continue;
      const source = el.dataset.mermaidSource || "";
      const key = `${theme}:${hashSource(source)}`;
      if (el.dataset.mermaidRendered === key) continue;

      const check = validateMermaidSource(source);
      if (!check.ok) {
        el.dataset.mermaidRendered = key;
        showFallback(el, source, check.reason);
        continue;
      }

      const id = `ac_mermaid_${Date.now().toString(36)}_${++renderSeq}`;
      try {
        const result = await mermaid.render(id, source);
        const safeSvg = sanitizeMermaidSvg(result?.svg || "");
        if (!safeSvg) throw new Error("SVG 输出为空或未通过安全校验");
        const stage = el.querySelector(".md-mermaid-stage") || el;
        withChatScrollAnchor(el, () => {
          stage.innerHTML = `<div class="md-mermaid-svg-wrap">${safeSvg}</div><button type="button" class="sm md-mermaid-zoom" title="放大查看图表">⤢ 放大</button>`;
          const zoomBtn = stage.querySelector(".md-mermaid-zoom");
          if (zoomBtn) {
            zoomBtn.onclick = (e) => {
              e?.stopPropagation?.();
              onZoomHandler?.(svgToDataUrl(safeSvg, theme), "Mermaid 图表预览");
            };
          }
          el.dataset.mermaidRendered = key;
          el.classList.add("md-mermaid-ready");
          el.classList.remove("md-mermaid-failed");
        });
      } catch (err) {
        try {
          document.getElementById(`d${id}`)?.remove?.();
        } catch {}
        el.dataset.mermaidRendered = key;
        showFallback(el, source, String(err?.message || "语法错误").split("\n")[0].slice(0, 140));
      }
    }
  };

  renderQueue = renderQueue.then(run, run);
  return renderQueue;
}

export function initMermaidObserver(doc = typeof document !== "undefined" ? document : null, { onZoom = null } = {}) {
  if (onZoom) onZoomHandler = onZoom;
  if (!doc || !doc.body || typeof MutationObserver === "undefined") return;
  if (doc === document && observerBound) {
    renderMermaidBlocks(doc);
    return;
  }
  if (doc === document) observerBound = true;

  const schedule = () => {
    clearTimeout(observerTimer);
    observerTimer = setTimeout(() => renderMermaidBlocks(doc), 40);
  };

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "attributes") {
        schedule();
        return;
      }
      for (const node of m.addedNodes) {
        if (node?.nodeType !== 1) continue;
        if (node.matches?.(".md-mermaid[data-mermaid-source]") || node.querySelector?.(".md-mermaid[data-mermaid-source]")) {
          schedule();
          return;
        }
      }
    }
  });
  observer.observe(doc.body, { childList: true, subtree: true });
  observer.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  renderMermaidBlocks(doc);
}
