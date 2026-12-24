import { esc } from "./markdown.js";
import { withChatScrollAnchor } from "./desktop-ux.js";

const MERMAID_SCRIPT_URL = "/vendor/mermaid.min.js";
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
const ALLOWED_XMLNS_VALUES = new Set([
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/1999/xhtml",
  "http://www.w3.org/1999/xlink",
]);
const FORBIDDEN_SOURCE_PATTERNS = [
  /^\s*---\s*(?:\r?\n|$)/,
  /<\s*(?:script|iframe|object|embed|link|meta|img|image|audio|video|source|form|input|button|textarea|select)\b/i,
  /\bon[a-z]+\s*=/i,
  /\b(?:javascript|vbscript|file)\s*:/i,
  /\bdata\s*:\s*text\/html/i,
  /\/\//,
  /@import\b/i,
  /\burl\s*\(\s*['"]?\s*(?!#)/i,
  /%%\s*\{[\s\S]*?\}\s*%%/,
];

// Quote-aware scan for Mermaid v11 @{ ... } attribute blocks and JSON-style participant configs
// so string literals containing '}' cannot bypass img/icon/escape checks and trailing <br/> is never mis-rejected.
function hasUnsafeAttributeBlock(raw) {
  const s = String(raw || "");
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== "@" || s[i + 1] !== "{") continue;
    let j = i + 2;
    let quote = "";
    while (j < s.length) {
      const ch = s[j];
      if (quote) {
        if (ch === "\\") {
          return true; // block YAML/string escapes inside @{...}
        }
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "}") {
        break;
      } else if (ch === "\\" || ch === "/") {
        return true;
      }
      j += 1;
    }
    const block = s.slice(i + 2, j);
    if (/["']?\b(?:img|icon)\b["']?\s*:/i.test(block)) return true;
    i = j;
  }
  // Sequence diagram participant/actor icon or image attributes (e.g., participant A@{ "icon": ... } or "image": ...)
  if (/^\s*(?:participant|actor)\b[^\n]*["']?\b(?:img|icon|image|src)\b["']?\s*:/im.test(s)) return true;
  if (/^\s*(?:participant|actor)\b[^\n]*@\{/im.test(s)) return true;
  return false;
}
const MAX_SVG_CACHE = 64;
const renderedSvgCache = new Map();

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
  if (hasUnsafeAttributeBlock(raw)) {
    return { ok: false, reason: "检测到不允许的外部资源、指令或 HTML 标签" };
  }
  for (const pat of FORBIDDEN_SOURCE_PATTERNS) {
    if (pat.test(raw)) {
      return { ok: false, reason: "检测到不允许的外部资源、指令或 HTML 标签" };
    }
  }
  return { ok: true, reason: "" };
}

function sanitizeDeclarations(cssText) {
  return String(cssText || "")
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/url\s*\(\s*['"]?\s*(?!#)[^)]*\)/gi, "none")
    .replace(/expression\s*\([^)]*\)/gi, "none")
    .replace(/\bposition\s*:\s*(?:fixed|absolute)/gi, "position:static");
}

function scopeSelectorList(selectorText, scopeId) {
  const prefix = `#${scopeId}`;
  const exactDescendant = new RegExp(`^#${scopeId}(?:[\\s>]|$)`);
  return String(selectorText || "")
    .split(",")
    .map((raw) => {
      const s = raw.trim();
      if (!s) return "";
      // Disallow sibling combinators (+, ~) anywhere and top-level document selectors so styles can never escape #scopeId
      if (/[+~]/.test(s)) return "";
      if (/^(?:html|body|\*|:root)(?:[\s>.:[#]|$)/i.test(s)) return "";
      return exactDescendant.test(s) ? s : `${prefix} ${s}`;
    })
    .filter(Boolean)
    .join(", ");
}

function sanitizeStyleText(cssText, scopeId = "") {
  const cleaned = sanitizeDeclarations(cssText);
  if (!scopeId) return "";
  if (typeof CSSStyleSheet === "function") {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(cleaned);
      const emitRules = (ruleList) => {
        const out = [];
        for (const rule of [...ruleList]) {
          if (rule.type === 1 && rule.selectorText) {
            const scoped = scopeSelectorList(rule.selectorText, scopeId);
            if (scoped) out.push(`${scoped}{${sanitizeDeclarations(rule.style?.cssText || "")}}`);
          } else if (rule.type === 4 && rule.cssRules) {
            const inner = emitRules(rule.cssRules);
            if (inner) out.push(`@media ${rule.conditionText || rule.media?.mediaText || "all"}{${inner}}`);
          } else if (rule.type === 12 && rule.cssRules) {
            const inner = emitRules(rule.cssRules);
            if (inner) out.push(`@supports ${rule.conditionText}{${inner}}`);
          }
        }
        return out.join("");
      };
      return emitRules(sheet.cssRules);
    } catch {}
  }
  // If browser CSSStyleSheet parser is unavailable or fails, drop <style> safely rather than using fragile regex scoping.
  return "";
}

function isSafeRefValue(val) {
  return String(val || "").trim().startsWith("#");
}

function sanitizeElementAttrs(el) {
  for (const attr of [...el.attributes]) {
    const name = attr.name.toLowerCase();
    const val = String(attr.value || "");
    if (name === "xmlns" || name === "xmlns:xlink") {
      if (!ALLOWED_XMLNS_VALUES.has(val.trim())) el.removeAttribute(attr.name);
      continue;
    }
    if (name.startsWith("on") || name === "src" || name === "srcset" || name === "action" || name === "formaction") {
      el.removeAttribute(attr.name);
    } else if (name === "href" || name === "xlink:href") {
      if (!isSafeRefValue(val)) el.removeAttribute(attr.name);
    } else if (name === "style") {
      el.setAttribute(attr.name, sanitizeDeclarations(val));
    } else if (/url\s*\(\s*['"]?\s*(?!#)/i.test(val) || /\/\//.test(val) || /javascript:|vbscript:|data:text\/html/i.test(val)) {
      el.removeAttribute(attr.name);
    }
  }
}

export function sanitizeMermaidSvg(svgText) {
  const raw = String(svgText || "");
  if (!raw || typeof DOMParser === "undefined") return "";
  const parser = new DOMParser();
  const parsed = parser.parseFromString(raw, "text/html");
  const svgEl = parsed.querySelector("svg");
  if (!svgEl) return "";
  const scopeId = String(svgEl.getAttribute("id") || "").replace(/[^A-Za-z0-9_-]/g, "");

  const walk = (el) => {
    sanitizeElementAttrs(el);
    for (const child of [...el.children]) {
      const tag = child.tagName.toLowerCase();
      const inHtml = child.namespaceURI === "http://www.w3.org/1999/xhtml";
      const allowed = inHtml ? ALLOWED_HTML_TAGS.has(tag) : ALLOWED_SVG_TAGS.has(tag);
      if (!allowed) {
        child.remove();
        continue;
      }
      if (tag === "style") {
        const scopedCss = sanitizeStyleText(child.textContent, scopeId);
        if (!scopedCss) {
          child.remove();
          continue;
        }
        child.textContent = scopedCss;
      }
      walk(child);
    }
  };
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

function mountFallbackIntoStage(el, source, reason, key = "") {
  const stage = el.querySelector(".md-mermaid-stage") || el;
  const note = reason ? `<div class="md-mermaid-error">⚠️ Mermaid 图表渲染失败，已回退显示源码：${esc(reason)}</div>` : "";
  stage.innerHTML = `${note}<pre class="md-code-block md-mermaid-fallback"><code>${esc(source)}</code></pre>`;
  el.dataset.mermaidState = "failed";
  if (key) el.dataset.mermaidRendered = key;
}

function showFallback(container, source, reason, key = "") {
  withChatScrollAnchor(
    container?.closest?.("#chatList"),
    () => {
      mountFallbackIntoStage(container, source, reason, key);
      if (key) cacheRenderedEntry(key, { error: reason });
    },
    { mutatedEl: container }
  );
}

export function svgToDataUrl(svgHtml, theme = resolveMermaidTheme()) {
  let xml = String(svgHtml || "");
  if (!/<svg\b[^>]*\bxmlns=/.test(xml)) {
    xml = xml.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  // Ensure XHTML namespace is present on direct HTML children inside <foreignObject> for standalone <img> rendering
  xml = xml.replace(/(<foreignObject\b[^>]*>\s*<(div|span|p)\b)(?![^>]*\bxmlns=)/gi, '$1 xmlns="http://www.w3.org/1999/xhtml"');
  const bg = theme === "dark" ? "#0b0e14" : "#ffffff";
  if (/style="([^"]*)"/.test(xml)) {
    xml = xml.replace(/<svg([^>]*?)style="([^"]*)"/, `<svg$1style="background:${bg};$2"`);
  } else {
    xml = xml.replace("<svg", `<svg style="background:${bg};"`);
  }
  xml = xml.replace(/<br(\s[^>]*)?(?<!\/)>/gi, "<br$1/>");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
}

function mountSvgIntoStage(el, safeSvg, key, theme) {
  const stage = el.querySelector(".md-mermaid-stage") || el;
  stage.innerHTML = `<div class="md-mermaid-svg-wrap">${safeSvg}</div><button type="button" class="sm md-mermaid-zoom" title="放大查看图表">⤢ 放大</button>`;
  const zoomBtn = stage.querySelector(".md-mermaid-zoom");
  if (zoomBtn) {
    zoomBtn.onclick = (e) => {
      e?.stopPropagation?.();
      onZoomHandler?.(svgToDataUrl(safeSvg, theme), "Mermaid 图表预览");
    };
  }
  el.dataset.mermaidRendered = key;
  el.dataset.mermaidState = "ready";
}

function cacheRenderedEntry(key, entry) {
  if (renderedSvgCache.size >= MAX_SVG_CACHE) {
    const oldest = renderedSvgCache.keys().next().value;
    renderedSvgCache.delete(oldest);
  }
  renderedSvgCache.set(key, entry);
}

function mountCachedEntry(el, cached, source, key, theme) {
  if (cached.svg) mountSvgIntoStage(el, cached.svg, key, theme);
  else mountFallbackIntoStage(el, source, cached.error, key);
}

function mermaidCacheKey(theme, source) {
  return `${theme}:${hashSource(source)}`;
}

// Synchronously restores already-rendered SVGs or fallback error banners after chatList innerHTML rebuild
// so scroll height stays identical and scrollTop is never double-compensated.
export function hydrateCachedMermaid(root = typeof document !== "undefined" ? document : null) {
  if (!root || typeof root.querySelectorAll !== "function") return 0;
  const theme = resolveMermaidTheme();
  let restored = 0;
  for (const el of root.querySelectorAll(".md-mermaid[data-mermaid-source]")) {
    const source = el.dataset.mermaidSource || "";
    const key = mermaidCacheKey(theme, source);
    if (el.dataset.mermaidRendered === key) continue;
    const cached = renderedSvgCache.get(key);
    if (!cached) continue;
    mountCachedEntry(el, cached, source, key, theme);
    restored += 1;
  }
  return restored;
}

export function renderMermaidBlocks(root = typeof document !== "undefined" ? document : null) {
  if (!root || typeof root.querySelectorAll !== "function") return Promise.resolve();
  const blocks = [...root.querySelectorAll(".md-mermaid[data-mermaid-source]")];
  if (!blocks.length) return Promise.resolve();
  const theme = resolveMermaidTheme();
  const pending = blocks.filter((el) => {
    const src = el.dataset.mermaidSource || "";
    const key = mermaidCacheKey(theme, src);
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
      const key = mermaidCacheKey(theme, source);
      if (el.dataset.mermaidRendered === key) continue;

      const check = validateMermaidSource(source);
      if (!check.ok) {
        showFallback(el, source, check.reason, key);
        continue;
      }

      const cached = renderedSvgCache.get(key);
      if (cached) {
        withChatScrollAnchor(
          el?.closest?.("#chatList"),
          () => mountCachedEntry(el, cached, source, key, theme),
          { mutatedEl: el }
        );
        continue;
      }

      const id = `ac_mermaid_${Date.now().toString(36)}_${++renderSeq}`;
      try {
        const result = await mermaid.render(id, source);
        const safeSvg = sanitizeMermaidSvg(result?.svg || "");
        if (!safeSvg) throw new Error("SVG 输出为空或未通过安全校验");
        cacheRenderedEntry(key, { svg: safeSvg });
        withChatScrollAnchor(
          el?.closest?.("#chatList"),
          () => mountSvgIntoStage(el, safeSvg, key, theme),
          { mutatedEl: el }
        );
      } catch (err) {
        try {
          document.getElementById(`d${id}`)?.remove?.();
        } catch {}
        showFallback(el, source, String(err?.message || "语法错误").split("\n")[0].slice(0, 140), key);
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
