// A deliberately small link parser. Everything else stays literal text, never HTML.
const drive = /^(?:\/)?[a-z]:[\\/]/i;
const scheme = /^[a-z][a-z\d+.-]*:/i;
export function classifyLink(value, { explicit = false, code = false } = {}) {
  if (typeof value !== "string" || !value || value.length > 8192 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)) return null;
  if (/^www\./i.test(value)) value = "https://" + value;
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (!url.hostname || url.username || url.password) return null;
      return { kind: "web", target: url.href };
    } catch { return null; }
  }
  if (drive.test(value) || /^file:\/\//i.test(value) || /^(?:\\\\|\/\/|\.\.?[\\/])/.test(value))
    return { kind: "file", target: value };
  if (code && /^(?:[\p{L}\p{N}_.-]+[\\/])+[\p{L}\p{N}_.-]+\.[\p{L}\p{N}.-]+(?::\d+(?::\d+)?)?$/u.test(value))
    return { kind: "file", target: value };
  const fileWithLine = /^[^:]+\.[^:./\\]+:\d+(?::\d+)?$/.test(value);
  if (explicit && (!scheme.test(value) || fileWithLine) && !value.startsWith("#") && !/[<>|"*?]/.test(value))
    return { kind: "file", target: value };
  return null;
}

function markdownAt(text, start) {
  let i = start + 1, level = 1;
  const limit = Math.min(text.length, start + 16384);
  for (; i < limit && text[i] !== "\n"; i++) {
    if (text[i] === "\\") { i++; continue; }
    if (text[i] === "[") level++;
    else if (text[i] === "]" && --level === 0) break;
  }
  if (level || text[i + 1] !== "(") return { end: Math.min(i + Number(!level), text.length), invalid: true };
  const label = text.slice(start + 1, i);
  let j = i + 2, angle = false, depth = 1;
  for (; j < limit && text[j] !== "\n"; j++) {
    const ch = text[j];
    if (ch === "<" && j === i + 2) angle = true;
    else if (ch === ">" && angle) angle = false;
    else if (!angle && ch === "(") depth++;
    else if (!angle && ch === ")" && --depth === 0) break;
  }
  if (depth || angle) return { end: j, invalid: true };
  let target = text.slice(i + 2, j).trim();
  if (target.startsWith("<")) {
    const end = target.indexOf(">", 1);
    if (end < 0 || !/^(?:\s+["'][^\n]*["'])?$/.test(target.slice(end + 1))) return { end: j + 1, invalid: true };
    target = target.slice(1, end);
  } else target = target.replace(/\s+["'][^\n]*["']$/, "");
  return { label, target, end: j + 1 };
}

function trimBare(value) {
  value = value.replace(/[.,;:!?]+$/, "");
  for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
    while (value.endsWith(close) && value.split(close).length > value.split(open).length)
      value = value.slice(0, -1);
  }
  return value;
}

export function parseLinks(text) {
  text = String(text ?? "");
  const parts = [], lastMarkdown = text.lastIndexOf("](");
  let literal = "", i = 0;
  const flush = () => { if (literal) parts.push({ type: "text", text: literal }); literal = ""; };
  const emit = (label, target, raw, explicit = false, code = false) => {
    const link = classifyLink(target, { explicit, code });
    if (!link) { literal += raw; return; }
    flush(); parts.push({ type: "link", label, ...link });
  };
  while (i < text.length) {
    // Fenced code is never autolinked. Preserve it, including an unfinished stream.
    if ((i === 0 || text[i - 1] === "\n") && /^(?:`{3,}|~{3,})/.test(text.slice(i))) {
      const fence = text.slice(i).match(/^(?:`{3,}|~{3,})/)[0];
      const end = text.indexOf("\n" + fence, i + fence.length);
      const stop = end < 0 ? text.length : end + 1 + fence.length;
      literal += text.slice(i, stop); i = stop; continue;
    }
    if (text[i] === "`") {
      const ticks = text.slice(i).match(/^`+/)[0], end = text.indexOf(ticks, i + ticks.length);
      if (end < 0) { literal += text.slice(i); break; }
      const value = text.slice(i + ticks.length, end);
      emit(value, value, text.slice(i, end + ticks.length), false, true);
      i = end + ticks.length; continue;
    }
    const image = text[i] === "!" && text[i + 1] === "[";
    if ((image || text[i] === "[") && i < lastMarkdown) {
      const found = markdownAt(text, i + Number(image));
      if (found) {
        const raw = text.slice(i, found.end);
        if (image || found.invalid) literal += raw;
        else emit(found.label, found.target, raw, true);
        i = found.end; continue;
      }
    }
    if (text[i] === "<") {
      const end = text.indexOf(">", i + 1);
      if (end >= 0) {
        const value = text.slice(i + 1, end);
        emit(value, value, text.slice(i, end + 1)); i = end + 1; continue;
      }
    }
    const boundary = i === 0 || /[\s([{«]/.test(text[i - 1]);
    const sourcePath = boundary && /^(?:[\p{L}\p{N}_.-]+[\\/])+[\p{L}\p{N}_.-]+\.[\p{L}\p{N}.-]+:\d+/u.test(text.slice(i));
    if (boundary && (sourcePath || /^(?:https?:\/\/|www\.|file:\/\/|[a-z]:[\\/]|\\\\|\.\.?[\\/])/i.test(text.slice(i)))) {
      const candidate = text.slice(i).match(/^[^\s<>"'`»]+/)[0];
      const value = trimBare(candidate);
      if (value) { emit(value, value, value, false, sourcePath); i += value.length; continue; }
    }
    literal += text[i++];
  }
  flush(); return parts;
}
