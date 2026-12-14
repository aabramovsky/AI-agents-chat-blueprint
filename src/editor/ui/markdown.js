// Small Markdown subset for model output. Only fixed tags and attributes reach
// the DOM builder. Text, including raw HTML, is always appended as text.
import { parseLinks } from "./links.js";

const fence = /^ {0,3}(`{3,}(?!`)(?=[^`]*$)|~{3,})/;
const heading = /^ {0,3}(#{1,6})[ \t]+(.*)/;
const quote = /^ {0,3}>[ \t]?/;
const divider = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const marker = /^( {0,3})([-+*]|(\d{1,9})[.)])[ \t]+/;
const emphasis = { "*": "em", "_": "em", "**": "strong", "__": "strong", "~~": "del" };

// Keep delimiters open across inline code and links, but never parse their
// contents as prose. Unpaired delimiters stay visible during streaming.
function inline(text, node, link) {
  const parts = parseLinks(text, { markdown: true });
  const stack = [];
  let out = [];
  for (const [index, part] of parts.entries()) {
    if (part.type === "link") { out.push(link(part)); continue; }
    if (part.type === "code") { out.push(node("code", {}, part.text)); continue; }
    if (part.type === "literal") { out.push(part.text); continue; }
    const value = part.text;
    let start = 0;
    for (const match of value.matchAll(/\*+|_+|~+/g)) {
      const run = match[0], at = match.index;
      if (run.length > 3 || (run[0] === "~" && run !== "~~")) continue;
      const before = value[at - 1] ?? (index ? "!" : " ");
      const after = value[at + run.length] ?? (index + 1 < parts.length ? "!" : " ");
      if (run[0] === "_" && /[\p{L}\p{N}]/u.test(before) && /[\p{L}\p{N}]/u.test(after)) continue;
      if (start < at) out.push(value.slice(start, at));
      start = at + run.length;
      let rest = run;
      while (rest && stack.length && !/\s/.test(before) && rest.startsWith(stack.at(-1).mark)) {
        const { mark, parent } = stack.pop();
        parent.push(node(emphasis[mark], {}, out));
        out = parent;
        rest = rest.slice(mark.length);
      }
      if (!rest) continue;
      if (/\s/.test(after) || stack.length >= 16) { out.push(rest); continue; }
      for (const mark of rest.length === 3 ? [rest.slice(0, 2), rest[2]] : [rest]) {
        stack.push({ mark, parent: out });
        out = [];
      }
    }
    if (start < value.length) out.push(value.slice(start));
  }
  while (stack.length) {
    const { mark, parent } = stack.pop();
    parent.push(mark, out);
    out = parent;
  }
  return out;
}

// Split only on unescaped pipes outside code spans. Edge pipes are optional.
function cells(line) {
  const row = line.trim();
  let ticks = "", start = 0;
  const values = [];
  for (const { 0: token, index } of row.matchAll(/\\\||`+|\|/g)) {
    if (token[0] === "`") {
      if (!ticks) ticks = token;
      else if (ticks === token) ticks = "";
    } else if (!ticks && token === "|") {
      if (index) values.push(row.slice(start, index).trim());
      start = index + 1;
    }
  }
  if (!start) return null;
  if (start < row.length) values.push(row.slice(start).trim());
  return values;
}

function tableHeader(lines, i) {
  const rule = lines[i + 1];
  if (!rule || !lines[i].includes("|") || !rule.includes("|") || /[^|:\s-]/.test(rule)) return null;
  const spec = cells(rule);
  if (!spec?.length || spec.length > 128 || !spec.every(cell => /^:?-+:?$/.test(cell))) return null;
  const labels = cells(lines[i]);
  if (labels?.length !== spec.length) return null;
  const align = spec.map(cell => cell.endsWith(":") ? (cell.startsWith(":") ? "center" : "right") : "left");
  return { labels, align };
}

function blocks(lines, node, span, depth = 0) {
  if (depth >= 12) return [node("p", {}, lines.join("\n"))];
  const result = [];
  const nested = body => blocks(body, node, span, depth + 1);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const opening = line.match(fence)?.[1];
    if (opening) {
      const start = ++i;
      while (i < lines.length) {
        const end = lines[i].trim();
        if (end.startsWith(opening) && /^(?:`+|~+)$/.test(end)) break;
        i++;
      }
      result.push(node("pre", {}, node("code", {}, lines.slice(start, i).join("\n"))));
      i++;
      continue;
    }
    const title = line.match(heading);
    if (title) {
      result.push(node("h" + title[1].length, {}, span(title[2].trimEnd().replace(/(?<=\s)#+$/, "").trimEnd())));
      i++;
      continue;
    }
    if (divider.test(line)) { result.push(node("hr", {})); i++; continue; }
    if (quote.test(line)) {
      const body = [];
      while (i < lines.length && quote.test(lines[i])) body.push(lines[i++].replace(quote, ""));
      result.push(node("blockquote", {}, nested(body)));
      continue;
    }
    const first = line.match(marker);
    if (first) {
      const ordered = Boolean(first[3]), items = [];
      while (i < lines.length) {
        const item = lines[i].match(marker);
        if (!item || item[1] !== first[1] || Boolean(item[3]) !== ordered || divider.test(lines[i])) break;
        const indent = " ".repeat(item[0].length);
        const body = [lines[i++].slice(indent.length)];
        while (i < lines.length) {
          const next = lines[i];
          if (!next.trim()) { body.push(""); i++; continue; }
          if (!next.startsWith(indent)) break;
          body.push(next.slice(indent.length));
          i++;
        }
        const task = body[0].match(/^\[([ xX])\]\s+/);
        if (task) body[0] = body[0].slice(task[0].length);
        items.push(node("li", task ? { class: "md-task" } : {},
          task ? node("input", { type: "checkbox", disabled: true, checked: task[1] !== " " }) : null,
          nested(body)));
      }
      result.push(node(ordered ? "ol" : "ul", ordered ? { start: Number(first[3]) } : {}, items));
      continue;
    }
    const header = tableHeader(lines, i);
    if (header) {
      const row = (values, tag) => node("tr", {}, header.align.map((align, j) =>
        node(tag, { class: "md-" + align, scope: tag === "th" ? "col" : null }, span(values[j] ?? ""))));
      const head = row(header.labels, "th"), rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && !fence.test(lines[i])) {
        const values = cells(lines[i]);
        if (!values || values.length > header.align.length) break;
        rows.push(row(values, "td"));
        i++;
      }
      result.push(node("div", { class: "md-table" },
        node("table", {}, node("thead", {}, head), node("tbody", {}, rows))));
      continue;
    }
    const start = i++;
    while (i < lines.length && lines[i].trim() && !fence.test(lines[i]) && !heading.test(lines[i]) &&
      !divider.test(lines[i]) && !quote.test(lines[i]) && !marker.test(lines[i]) && !tableHeader(lines, i)) i++;
    result.push(node("p", {}, span(lines.slice(start, i).join("\n"))));
  }
  return result;
}

export function renderMarkdown(source, create, renderLink) {
  const text = String(source ?? "").replace(/\r\n?/g, "\n");
  // Limit expansion of very large or deeply nested replies, including sparse
  // tables. Keep the complete original text if a message exceeds the budget.
  let remaining = 8000;
  const limit = new Error("Markdown node limit");
  function node(...args) {
    if (--remaining < 0) throw limit;
    return create(...args);
  }
  try {
    const span = value => inline(value, node, part => {
      if (--remaining < 0) throw limit;
      return renderLink(part);
    });
    return node("div", { class: "markdown" }, blocks(text.split("\n"), node, span));
  } catch (error) {
    if (error !== limit) throw error;
    return text;
  }
}
