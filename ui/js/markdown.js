import { fencedCodeWithLang, inlineCode, localFileLinkPath, markdownLinks } from "../../src/shared/markdown-links.mjs";

export function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function unescBasic(str) {
  return String(str ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

const INLINE_FILE_EXT =
  /\.(?:md|markdown|yaml|yml|json|jsonl|py|sh|diff|patch|log|txt|csv|toml|ini|js|mjs|cjs|ts|tsx|jsx|rs|cc|cpp|cxx|hpp|html|htm|css|xml|sql|conf|cfg)$/i;
const INLINE_C_HDR_EXT = /(?:^|[/\\])[A-Za-z0-9_-]{2,}\.(?:c|h)$|[/\\][^/\\]+\.(?:c|h)$/i;
const INLINE_EXTENSIONLESS_FILE = /(?:^|[/\\])(?:Dockerfile|Makefile|Procfile|Jenkinsfile|Vagrantfile|LICENSE|README|CHANGELOG)$/i;

export function normalizeMarkdownDocPath(raw) {
  const s = unescBasic(raw).trim();
  if (!s) return "";
  if (/^(?:https?|mailto|javascript|data|vbscript|ftp|tel):/i.test(s)) {
    return "";
  }
  return localFileLinkPath(s);
}

export function isMarkdownDocHref(raw) {
  const clean = normalizeMarkdownDocPath(raw);
  if (!clean || /[\r\n\0]/.test(clean) || /[\\/]$/.test(clean)) return false;
  if (isImageDocHref(raw)) return false;
  return true;
}

export function isInlineDocCode(raw) {
  const unescaped = unescBasic(raw).trim();
  const clean = normalizeMarkdownDocPath(unescaped);
  if (!clean || /[\r\n\0]/.test(clean) || /[\\/]$/.test(clean) || isImageDocHref(unescaped)) return false;
  if (/^file:\/\//i.test(unescaped)) return true;
  if (/\s/.test(clean) || /[=;|&<>(){}$*?"',]/.test(clean)) return false;
  const base = clean.split(/[\\/]/).pop() || "";
  if (!base || base.startsWith(".") && !base.slice(1).includes(".")) return false;
  if (INLINE_FILE_EXT.test(base) || INLINE_C_HDR_EXT.test(clean) || INLINE_EXTENSIONLESS_FILE.test(clean)) return true;
  return /^(?:\/|\.\.?[\\/]|mount:|[A-Za-z]:[\\/]).+/.test(clean);
}

export function isImageDocHref(raw) {
  const clean = normalizeMarkdownDocPath(raw);
  if (!clean || /[\r\n\0]/.test(clean)) return false;
  return /\.(?:png|jpe?g|gif|webp|svg)$/i.test(clean);
}

export function resolveDocRelativePath(baseDir, relPath) {
  const cleanRel = String(relPath || "").trim();
  if (!cleanRel || !baseDir || cleanRel.startsWith("/") || /^file:\/\//i.test(cleanRel) || /^[A-Za-z]:[\\/]/.test(cleanRel)) {
    return cleanRel;
  }
  const sep = baseDir.includes("\\") ? "\\" : "/";
  const isPosixRoot = baseDir.startsWith("/");
  const baseParts = baseDir.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  for (const seg of cleanRel.split(/[\\/]+/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (baseParts.length > 0) baseParts.pop();
    } else {
      baseParts.push(seg);
    }
  }
  const joined = baseParts.join(sep);
  return isPosixRoot ? `/${joined}` : joined || cleanRel;
}

export function stripMarkdownPreview(str, maxLen = 90) {
  return String(str ?? "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*`#]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function replaceLinks(text, images, render) {
  let result = "";
  let cursor = 0;
  for (const { start, end, label, target } of markdownLinks(text, images)) {
    result += text.slice(cursor, start) + render(esc(label), target);
    cursor = end;
  }
  return result + text.slice(cursor);
}

function renderInline(escapedLine, { baseDir = "" } = {}) {
  const codeTokens = [];
  let line = escapedLine.replace(inlineCode, (_, inner) => {
    const html = isInlineDocCode(inner)
      ? (() => {
          const cleanPath = resolveDocRelativePath(baseDir, normalizeMarkdownDocPath(inner));
          return `<a href="#" class="md-doc-link md-doc-code" data-md-path="${esc(cleanPath)}" title="点击在内置阅读器打开：${esc(
            cleanPath
          )}">📄 <code>${inner}</code></a>`;
        })()
      : `<code>${inner}</code>`;
    const key = `\u0000INLINECODE_${codeTokens.length}\u0000`;
    codeTokens.push(html);
    return key;
  });

  const htmlTokens = [];
  const stashHtml = (snippet) => {
    const key = `\u0000INLINEHTML_${htmlTokens.length}\u0000`;
    htmlTokens.push(snippet);
    return key;
  };

  // Parse Markdown images ![alt](src "title") BEFORE normal links [label](url)
  line = replaceLinks(unescBasic(line), true, (alt, src) => {
    const safeAlt = String(alt || "").trim();
    let imgUrl = "";
    if (isImageDocHref(src)) {
      const resolvedPath = resolveDocRelativePath(baseDir, normalizeMarkdownDocPath(src));
      imgUrl = `/api/files/raw?path=${encodeURIComponent(resolvedPath)}`;
    } else if (/^https?:\/\//i.test(src)) {
      imgUrl = src;
    } else {
      return stashHtml(`<span class="md-safe-link" title="${esc(src)}">${safeAlt || "图片"}</span>`);
    }
    const imgTitle = `点击放大查看${safeAlt ? `：${safeAlt}` : ""}`;
    return stashHtml(
      `<figure class="md-figure"><img class="md-img" src="${esc(imgUrl)}" alt="${safeAlt}" title="${imgTitle}" loading="lazy" data-img-src="${esc(
        imgUrl
      )}" data-img-caption="${safeAlt}" />${safeAlt ? `<figcaption class="md-figcaption">${safeAlt}</figcaption>` : ""}</figure>`
    );
  });

  const restoreHtml = (text) => text.replace(/\u0000INLINEHTML_(\d+)\u0000/g, (_, idx) => htmlTokens[Number(idx)] || "");
  line = replaceLinks(line, false, (label, target) => {
    label = restoreHtml(label);
    if (isMarkdownDocHref(target)) {
      const cleanPath = resolveDocRelativePath(baseDir, normalizeMarkdownDocPath(target));
      return stashHtml(
        `<a href="#" class="md-doc-link" data-md-path="${esc(cleanPath)}" title="点击在内置阅读器打开：${esc(
          cleanPath
        )}">📄 ${label}</a>`
      );
    }
    if (/^https?:\/\//i.test(target)) {
      return stashHtml(
        `<a href="${esc(target)}" target="_blank" rel="noopener noreferrer" class="md-ext-link">${label}</a>`
      );
    }
    return stashHtml(`<span class="md-safe-link" title="${esc(target)}">${label}</span>`);
  });

  line = esc(line).replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  line = line.replace(/(^|[^\*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");

  line = restoreHtml(line);
  return line.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || "");
}

function splitTableRow(escapedLine) {
  let trimmed = escapedLine.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparatorLine(escapedLine) {
  const t = escapedLine.trim();
  if (!t.includes("|") || !t.includes("-")) return false;
  const cells = splitTableRow(t);
  return cells.length >= 1 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

export function renderMarkdown(raw, { baseDir = "" } = {}) {
  const inlineOpts = { baseDir };
  let text = esc(raw || "").replace(/\r\n/g, "\n");

  const fencedBlocks = [];
  text = text.replace(fencedCodeWithLang, (_, lang, code) => {
    const idx = fencedBlocks.length;
    const cleanCode = code.replace(/\n$/, "");
    if (String(lang || "").trim().toLowerCase() === "mermaid") {
      fencedBlocks.push(
        `<div class="md-mermaid" data-mermaid-source="${cleanCode}"><div class="md-mermaid-stage"><pre class="md-code-block md-mermaid-fallback"><code>${cleanCode}</code></pre></div></div>`
      );
    } else {
      fencedBlocks.push(`<pre class="md-code-block"><code>${cleanCode}</code></pre>`);
    }
    return `\n\u0000CODEBLOCK_${idx}\u0000\n`;
  });

  const lines = text.split("\n");
  const out = [];
  let listType = null;
  let quoteBuf = [];

  const closeList = () => {
    if (listType) {
      out.push(`</${listType}>`);
      listType = null;
    }
  };
  const flushQuote = () => {
    if (quoteBuf.length) {
      out.push(`<blockquote>${quoteBuf.map((q) => renderInline(q, inlineOpts)).join("<br/>")}</blockquote>`);
      quoteBuf = [];
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    const codeMatch = trimmed.match(/^\u0000CODEBLOCK_(\d+)\u0000$/);
    if (codeMatch) {
      closeList();
      flushQuote();
      out.push(fencedBlocks[Number(codeMatch[1])] || "");
      continue;
    }

    if (/^&gt;\s?/.test(trimmed)) {
      closeList();
      quoteBuf.push(trimmed.replace(/^&gt;\s?/, ""));
      continue;
    }
    flushQuote();

    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      closeList();
      out.push('<hr class="md-hr"/>');
      continue;
    }

    // Markdown table: header line containing '|' followed by '|---|---|' separator line
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      closeList();
      const headers = splitTableRow(trimmed);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim().includes("|") && !/^\u0000CODEBLOCK_/.test(lines[i].trim())) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      i -= 1;
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h, inlineOpts)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${bodyRows
        .map(
          (row) =>
            `<tr>${headers.map((_, colIdx) => `<td>${renderInline(row[colIdx] ?? "", inlineOpts)}</td>`).join("")}</tr>`
        )
        .join("")}</tbody>`;
      out.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      closeList();
      const level = headingMatch[1].length;
      out.push(`<h${level}>${renderInline(headingMatch[2], inlineOpts)}</h${level}>`);
      continue;
    }

    if (/^[-*+]\s+/.test(line)) {
      if (listType !== "ul") {
        closeList();
        out.push("<ul>");
        listType = "ul";
      }
      out.push(`<li>${renderInline(line.replace(/^[-*+]\s+/, ""), inlineOpts)}</li>`);
      continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      if (listType !== "ol") {
        closeList();
        out.push("<ol>");
        listType = "ol";
      }
      out.push(`<li>${renderInline(line.replace(/^\d+\.\s+/, ""), inlineOpts)}</li>`);
      continue;
    }

    closeList();
    out.push(line === "" ? "<br/>" : `${renderInline(line, inlineOpts)}<br/>`);
  }

  closeList();
  flushQuote();
  return out.join("");
}
