// Both plain and formatted messages use the same link policy. The Markdown
// renderer also needs to distinguish code and opaque spans from normal prose.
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
    if (!value.endsWith(close)) continue;
    let extra = value.split(close).length - value.split(open).length;
    while (extra-- > 0 && value.endsWith(close))
      value = value.slice(0, -1);
  }
  return value;
}

export function parseLinks(text, { markdown = false } = {}) {
  text = String(text ?? "");
  const parts = [], lastMarkdown = text.lastIndexOf("]("), lastAngle = text.lastIndexOf(">");
  let literal = "", i = 0;
  const flush = () => { if (literal) parts.push({ type: "text", text: literal }); literal = ""; };
  const protect = (raw, type = "literal") => {
    if (!markdown) { literal += raw; return; }
    flush(); parts.push({ type, text: raw });
  };
  const emit = (label, target, raw, { explicit, code, image } = {}) => {
    const link = classifyLink(target, { explicit, code });
    if (!link) { protect(raw); return; }
    if (image && link.kind === "file" && !/^file:/i.test(target) && target.includes("%")) {
      // Markdown authors often encode spaces. file: URLs are decoded on the server.
      try {
        const decoded = classifyLink(decodeURI(target), { explicit });
        if (decoded?.kind === "file") link.target = decoded.target;
      } catch { /* A literal % is a valid character in a filename. */ }
    }
    flush(); parts.push({ type: "link", label: image && !label ? link.target : label, ...link, ...(image && { image: true }) });
  };
  while (i < text.length) {
    if (markdown && text[i] === "\\" && "`*_~#|>[]!+-".includes(text[i + 1])) {
      protect(text[i + 1]); i += 2; continue;
    }
    // Fenced code is never autolinked. Preserve it, including an unfinished stream.
    if ((i === 0 || text[i - 1] === "\n") && /^(?:`{3,}|~{3,})/.test(text.slice(i))) {
      const fence = text.slice(i).match(/^(?:`{3,}|~{3,})/)[0];
      const end = text.indexOf("\n" + fence, i + fence.length);
      const stop = end < 0 ? text.length : end + 1 + fence.length;
      protect(text.slice(i, stop)); i = stop; continue;
    }
    if (text[i] === "`") {
      const ticks = text.slice(i).match(/^`+/)[0], end = text.indexOf(ticks, i + ticks.length);
      if (end < 0) { protect(text.slice(i)); break; }
      const value = text.slice(i + ticks.length, end);
      const link = classifyLink(value, { code: true });
      if (link) { flush(); parts.push({ type: "link", label: value, ...link }); }
      else if (markdown) protect(value, "code");
      else literal += text.slice(i, end + ticks.length);
      i = end + ticks.length; continue;
    }
    const image = text[i] === "!" && text[i + 1] === "[";
    if ((image || text[i] === "[") && i < lastMarkdown) {
      const found = markdownAt(text, i + Number(image));
      if (found) {
        const raw = text.slice(i, found.end);
        if (found.invalid || (image && !markdown)) protect(raw);
        else emit(found.label, found.target, raw, { explicit: true, image });
        i = found.end; continue;
      }
    }
    if (text[i] === "<" && i < lastAngle) {
      const end = text.indexOf(">", i + 1);
      if (end >= 0) {
        const value = text.slice(i + 1, end);
        emit(value, value, text.slice(i, end + 1)); i = end + 1; continue;
      }
    }
    const wrapper = markdown && /[*_~]/.test(text[i - 1]) &&
      text.slice(Math.max(0, i - 4), i).match(/(?:^|[\s([{«])(\*{1,3}|_{1,3}|~~)$/)?.[1];
    const boundary = i === 0 || /[\s([{«]/.test(text[i - 1]) || wrapper;
    const sourcePath = boundary && /^(?:[\p{L}\p{N}_.-]+[\\/])+[\p{L}\p{N}_.-]+\.[\p{L}\p{N}-]+:\d+/u.test(text.slice(i));
    if (boundary && (sourcePath || /^(?:https?:\/\/|www\.|file:\/\/|[a-z]:[\\/]|\\\\|\.\.?[\\/])/i.test(text.slice(i)))) {
      const candidate = text.slice(i).match(/^[^\s<>"'`»]+/)[0];
      let value = trimBare(candidate);
      if (wrapper && value.endsWith(wrapper)) value = value.slice(0, -wrapper.length);
      if (value) { emit(value, value, value, { code: sourcePath }); i += value.length; continue; }
    }
    literal += text[i++];
  }
  flush(); return parts;
}
