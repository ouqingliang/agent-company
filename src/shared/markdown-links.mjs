export const fencedCode = /```(?:[\w-]*\n)?([\s\S]*?)```/g;
export const fencedCodeWithLang = /```(?:([\w-]*)[ \t]*\n)?([\s\S]*?)```/g;
export const inlineCode = /`([^`\n]+)`/g;

// The reader keeps URL escapes until it requests the file. The report gate and
// the file endpoints decode the same destination before checking the filesystem.
export function localFileLinkPath(raw, decode = false) {
  let link = String(raw ?? "").trim().replace(/#.*$/, "").trim();
  if (/^file:\/\//i.test(link)) {
    link = link.replace(/^file:\/\/(?:localhost(?=\/))?/i, "").replace(/^\/([A-Za-z]:[\\/])/, "$1");
  }
  if (!decode) return link;
  try { return decodeURIComponent(link); } catch { return null; }
}

// The report gate and the reader must agree on the full destination of an inline link.
function closingDelimiter(text, start, open, close) {
  let depth = 1;
  let quote = "";
  for (let i = start; i < text.length && text[i] !== "\n"; i++) {
    const char = text[i];
    if (char === "\\") i++;
    else if (quote) {
      if (char === quote) quote = "";
    } else if (open === "(" && char === "<" && !text.slice(start, i).trim()) quote = ">";
    else if (open === "(" && /["']/.test(char) && /\s/.test(text[i - 1])) quote = char;
    else if (char === open) depth++;
    else if (char === close && --depth === 0) return i;
  }
  return -1;
}

export function* markdownLinks(text, images) {
  const marker = images ? /!\[/g : /\[/g;
  for (let match; (match = marker.exec(text)); ) {
    const labelStart = marker.lastIndex;
    const labelEnd = closingDelimiter(text, labelStart, "[", "]");
    if (labelEnd === -1 || text[labelEnd + 1] !== "(") continue;
    const start = labelEnd + 2;
    const end = closingDelimiter(text, start, "(", ")");
    if (end === -1) continue;
    marker.lastIndex = end + 1;
    const destination = text.slice(start, end).trim().replace(/\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/, "");
    yield {
      start: match.index, end: end + 1, label: text.slice(labelStart, labelEnd),
      target: destination.replace(/^<(.*)>$/, "$1").replace(/\\([()[\]])/g, "$1"),
    };
  }
}
