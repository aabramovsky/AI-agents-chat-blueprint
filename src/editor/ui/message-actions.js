import { currentLanguage, t } from "./i18n.js";
import { classifyLink, parseLinks } from "./links.js";
import { renderMarkdown } from "./markdown.js";
import { saveMessageInDesktop } from "./desktop.js";

// Build only on demand from the same renderer as the transcript. No DOM
// selection, hidden preview addresses, controls or network requests.
function node(tag, attrs, ...children) {
  const items = children.flat(Infinity).filter(x => x != null);
  // Keep a task marker and its first line in the same paragraph when pasted.
  if (tag === "li" && items[0]?.tag === "input" && items[1]?.tag === "p") {
    const marker = items.shift();
    items[0].children.unshift(marker);
  }
  return { tag, attrs, children: items };
}
function link(part) {
  if (part.kind !== "web") return part.label;
  return node("a", { href: part.target }, part.label || part.target);
}

function plain(value) {
  if (typeof value === "string") return value;
  const { tag, attrs, children } = value;
  switch (tag) {
    case "a": {
      const label = children[0];
      return label === attrs.href || classifyLink(label)?.target === attrs.href ? label : `${label} (${attrs.href})`;
    }
    case "hr": return "---";
    case "input": return attrs.checked ? "[x] " : "[ ] ";
    case "ol": case "ul":
      return children.map((item, i) => {
        const prefix = item.attrs.class ? "" : tag === "ol" ? `${attrs.start + i}. ` : "• ";
        return prefix + plain(item).replaceAll("\n", "\n  ");
      }).join("\n");
    case "li": return children.map(plain).join("\n");
    case "tr": return children.map(plain).join("\t");
    case "table": case "thead": case "tbody": return children.map(plain).filter(Boolean).join("\n");
    case "blockquote": case "div": return children.map(plain).join("\n\n");
    default: return children.map(plain).join("");
  }
}

function escape(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

// Only tag names fixed by markdown.js and the attributes below are emitted.
// Inline styles also travel with the fragment when pasted into a document.
function html(value, pre = false) {
  if (typeof value === "string") return pre ? escape(value) : escape(value).replace(/\r\n?|\n/g, "<br>");
  const { tag, attrs, children } = value;
  let extra = "";
  switch (tag) {
    case "input": return attrs.checked ? "☑ " : "☐ ";
    case "hr": return "<hr>";
    case "a": extra = ` href="${escape(attrs.href)}" rel="noreferrer noopener"`; break;
    case "p": extra = ' style="white-space:pre-wrap"'; break;
    case "ol": extra = ` start="${attrs.start}"`; break;
    case "li": if (attrs.class) extra = ' style="list-style:none"'; break;
    case "table": extra = ' style="border-collapse:collapse"'; break;
    case "th": case "td":
      extra = ` style="border:1px solid #abb4be;padding:5px 9px;text-align:${attrs.class.slice(3)}"`;
      break;
  }
  const body = children.map(child => html(child, pre || tag === "pre")).join("");
  return `<${tag}${extra}>${body}</${tag}>`;
}

export function messageContent(text, { markdown, attachments } = {}, format = "both") {
  const names = attachments?.map(file => file.name).join("\n");
  const content = markdown ? renderMarkdown(text, node, link) : text;
  const result = { plain: undefined, html: undefined };
  if (format !== "html") {
    // Owner input is literal, including Markdown punctuation and path spellings.
    result.plain = plain(content);
    if (names) result.plain += (text ? "\n\n" : "") + names;
  }
  if (format !== "txt") {
    let body = markdown ? content : node("p", {}, parseLinks(text).map(part => part.type === "link" ? link(part) : part.text));
    if (typeof body === "string") body = node("p", {}, body);
    if (names) body = node("div", {}, text ? body : null, node("p", {}, names));
    result.html = html(body);
  }
  return result;
}

function htmlDocument(fragment) {
  return `<!doctype html>
<html lang="${currentLanguage()}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agents Chat</title>
<style>
body{font:16px/1.55 system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;overflow-wrap:anywhere}
pre,blockquote{background:#f4f6f8;padding:.8rem 1rem;margin:1em 0}
pre{white-space:pre-wrap}blockquote{border-left:3px solid #abb4be}
li>p{margin:.2em 0}th{background:#edf1f5}div:has(>table){overflow:auto}
</style></head><body>${fragment}</body></html>`;
}

async function copy(content) {
  if (!content.html) return navigator.clipboard.writeText(content.plain);
  await navigator.clipboard.write([new ClipboardItem({
    "text/html": new Blob([content.html], { type: "text/html" }),
    "text/plain": new Blob([content.plain], { type: "text/plain" }),
  })]);
}

async function save(format, content) {
  const data = format === "html" ? htmlDocument(content.html) : content.plain;
  if (window.__agentsChatSave) return await saveMessageInDesktop(format, data) ? t("ui.message.saved") : null;
  const name = `message-${new Date().toISOString().replace(/[:.]/g, "-")}.${format}`;
  const mime = format === "html" ? "text/html" : "text/plain";
  if (window.showSaveFilePicker) {
    let file;
    try {
      file = await window.showSaveFilePicker({
        suggestedName: name, excludeAcceptAllOption: true, types: [{ accept: { [mime]: ["." + format] } }],
      });
    } catch (error) {
      if (error.name === "AbortError") return null;
      throw error;
    }
    if (!file.name.toLowerCase().endsWith("." + format)) throw new Error();
    const writer = await file.createWritable();
    try {
      await writer.write(data);
      await writer.close();
    } catch (error) {
      await writer.abort().catch(() => {});
      throw error;
    }
    return t("ui.message.saved");
  }
  const anchor = document.createElement("a");
  anchor.href = URL.createObjectURL(new Blob([data], { type: mime + ";charset=utf-8" }));
  anchor.download = name;
  try { anchor.click(); }
  finally { setTimeout(() => URL.revokeObjectURL(anchor.href), 30000); }
  return t("ui.message.download");
}

const sheets = "M16 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h1 M9 6h11a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z ";
const file = "M5 2h10l5 5v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z M14 2v6h6 ";
const actions = [
  ["ui.message.copyText", "txt", sheets + "M11 10h7m-3.5 0v8"],
  ["ui.message.copyRich", "both", sheets + "M12 10h3.4a2 2 0 0 1 0 4H12h4a2 2 0 0 1 0 4h-4Z"],
  ["ui.message.saveText", "txt", file + "M8.5 11h7M12 11v8", true],
  ["ui.message.saveHtml", "html", file + "M10 12l-3 3 3 3m4-6 3 3-3 3", true],
];
const templates = new Map();
function toolbar() {
  const key = currentLanguage();
  if (!templates.has(key)) {
    const bar = document.createElement("span");
    bar.className = "message-actions";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", t("ui.message.actions"));
    for (const [index, [label, , path]] of actions.entries()) {
      const button = document.createElement("button");
      button.type = "button";
      button.tabIndex = index ? -1 : 0;
      button.dataset.index = index;
      button.title = t(label);
      button.setAttribute("aria-label", button.title);
      button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
      bar.append(button);
    }
    templates.set(key, bar);
  }
  return templates.get(key).cloneNode(true);
}

let notice, copyRequest = 0;
function moveFocus(event) {
  const buttons = event.currentTarget.children;
  const index = Number(event.target.dataset.index);
  let next;
  switch (event.key) {
    case "Home": next = 0; break;
    case "End": next = buttons.length - 1; break;
    case "ArrowRight": next = (index + 1) % buttons.length; break;
    case "ArrowLeft": next = (index + buttons.length - 1) % buttons.length; break;
    default: return;
  }
  event.preventDefault();
  event.stopPropagation();
  buttons[next].focus();
}
function rememberFocus(event) {
  for (const btn of event.currentTarget.children) btn.tabIndex = btn === event.target ? 0 : -1;
}

function notify(parent, message, error = false) {
  notice?.remove();
  const box = document.createElement("div");
  box.className = error ? "toast error" : "toast";
  box.setAttribute("role", error ? "alert" : "status");
  (parent?.open ? parent : document.body).append(box);
  box.textContent = message;
  notice = box;
  setTimeout(() => box.remove(), error ? 7000 : 3000);
}

export function messageActions(text, options = {}) {
  if (!text && !options.attachments?.length) return null;
  const bar = toolbar();
  bar.onkeydown = moveFocus;
  bar.addEventListener("focusin", rememberFocus);
  bar.updateText = value => { text = value; };
  bar.onclick = async event => {
    const button = event.target.closest("button");
    if (!button || button.hasAttribute("aria-busy")) return;
    const [, format, , saving] = actions[button.dataset.index];
    const dialog = bar.closest("dialog");
    const request = saving ? null : ++copyRequest;
    const stale = () => (options.fullText && !dialog?.open) || (!saving && request !== copyRequest);
    let loading = Boolean(options.fullText);
    button.setAttribute("aria-busy", "true");
    try {
      const source = options.fullText ? await options.fullText() : text ?? "";
      if (stale()) return;
      if (loading && (typeof source !== "string" || source.length <= text.length || !source.startsWith(text)))
        return notify(dialog, t("ui.message.loadFailed"), true);
      loading = false;
      const content = messageContent(source, options, format);
      if (saving) {
        const result = await save(format, content);
        if (result) notify(dialog, result);
      } else {
        await copy(content);
        if (!stale()) notify(dialog, t("ui.message.copied"));
      }
    } catch (error) {
      if (stale()) return;
      if (error?.code === "picker-busy") return notify(dialog, t("native.error.pickerBusy"), true);
      notify(dialog, t(loading ? "ui.message.loadFailed" : saving ? "ui.message.saveFailed" : "ui.message.copyFailed"), true);
    } finally { button.removeAttribute("aria-busy"); }
  };
  return bar;
}
