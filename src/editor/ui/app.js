import { questionCards } from "./questions.js";
import { showRetained } from "./retained.js";
import { taskControl, refreshTaskControl } from "./task-control.js";
import { showComparison } from "./comparisons.js";
import { showProposals } from "./history-proposals.js";
import { showTasks, tasksChanged, watchTasks } from "./tasks.js";
import { turnSelection } from "./turn-selection.js";
import { showTurn } from "./turn-view.js";
import { parseLinks } from "./links.js";
import { renderMarkdown } from "./markdown.js";
import { messageActions } from "./message-actions.js";
import { revealInDesktop, readClipboardInDesktop, filePathsInDesktop, pickFolderInDesktop } from "./desktop.js";
import { AttachmentDrafts, attachmentCaption, previewUrl, setAttachmentKey } from "./attachments.js";
import { canonicalPermission, permissionOptions } from "./permission-modes.js";
import { applyTheme, themeById } from "./themes.js";
import { DEFAULT_APPEARANCE, COLOR_PRESETS, FONT_OPTIONS, FONT_MIN, FONT_MAX, normalizeAppearance, contrast, applyAppearance } from "./appearance.js";
import { createSidebar, createSidebarReorder, orderedById, orderedProjectChats } from "./sidebar.js";
import { createLimits, displayCost } from "./limits.js";
import { createComposerResize } from "./composer-resize.js";
import { createHints } from "./hints.js";
import { createToolRail } from "./tool-rail.js";
import { createSounds } from "./sounds.js";
import { createDictation } from "./dictation.js";
import { t, tNodes, tStored, currentLanguage, setLanguage, loadCatalogs, localizeStatic, formatDateTime, formatCount } from "./i18n.js";

applyTheme(document.documentElement, document.documentElement.dataset.theme);
const $ = (selector) => document.querySelector(selector);
const icons = {
  microphone: '<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8"/>',
  hideDetails: '<path d="m3 3 18 18M9.7 5.3Q10.8 5 12 5c6 0 10 7 10 7a21 21 0 0 1-3.2 4M6.1 6.1C3.5 8.1 2 12 2 12s4 7 10 7c1.8 0 3.3-.5 4.7-1.3M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  tasks: '<path d="m3 6 2 2 3-4m-5 9 2 2 3-4m3-5h10m-10 7h10M3 20h18"/>',
  compare: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M6 9h3m6 0h3M6 13h2m7 0h3"/>',
  history: '<path d="M3 11a9 9 0 1 1 2.3 7M3 5v6h6m3-4v5l3 2"/>',
  invite: '<circle cx="9" cy="8" r="3.5"/><path d="M2 20a7 7 0 0 1 14 0m0-10h6m-3-3v6"/>',
  telegram: '<path d="m3 10 17-7a1 1 0 0 1 1 1L18 20l-7-5 6-7-9 5-5-2a.55.55 0 0 1 0-1Z"/>',
  trash: '<path d="M3 6h18M9 6V3h6v3M5 6l1 14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-14M10 10v7m4-7v7"/>',
  folder:
    '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  chat: '<path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8A8.5 8.5 0 0 1 8.7 3.9a8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z"/>',
  play: '<path d="m8 5 11 7-11 7Z"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  collapseAll: '<path d="m6 4 6 6 6-6M6 20l6-6 6 6"/>',
  expandAll: '<path d="m6 9 6-6 6 6M6 15l6 6 6-6"/>',
  chevronDown: '<path d="m5 9 7 7 7-7"/>',
  chevronLeft: '<path d="m15 5-7 7 7 7"/>',
  chevronRight: '<path d="m9 5 7 7-7 7"/>',
  arrow: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
  settings:
    '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>',
  gear: '<path d="m9.5 3-.5 2-2 .9-1.8-.6-2.5 4.3 1.4 1.4v2l-1.4 1.4 2.5 4.3 1.8-.6 2 .9.5 2h5l.5-2 2-.9 1.8.6 2.5-4.3-1.4-1.4v-2l1.4-1.4-2.5-4.3-1.8.6-2-.9-.5-2Z"/><circle cx="12" cy="12" r="3"/>',
  team: '<circle cx="9" cy="8" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3M16 5a3 3 0 0 1 0 6M21 21v-3a6 6 0 0 0-3-5"/>',
  refresh:
    '<path d="M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-2l2 3M4 16l2 3a7 7 0 0 0 12-2"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
  external: '<path d="M14 3h7v7M21 3l-9 9M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
};
function icon(name) {
  const x = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  x.setAttribute("viewBox", "0 0 24 24");
  x.setAttribute("fill", "none");
  x.setAttribute("stroke", "currentColor");
  x.setAttribute("stroke-width", "1.65");
  x.setAttribute("stroke-linecap", "round");
  x.setAttribute("stroke-linejoin", "round");
  x.setAttribute("aria-hidden", "true");
  x.innerHTML = icons[name] || icons.chat;
  return x;
}
function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n[k] = v;
    else if (k === "value") n.value = v;
    else if (["checked", "disabled", "selected", "readOnly"].includes(k)) n[k] = v;
    else n.setAttribute(k, v);
  }
  for (const x of children.flat(Infinity)) {
    if (x == null || x === false) continue;
    n.append(x instanceof Node ? x : document.createTextNode(String(x)));
  }
  return n;
}
function button(text, handler, style = "", ico) {
  return el(
    "button",
    { type: "button", class: `button ${style}`, onclick: handler },
    ico ? icon(ico) : null,
    text,
  );
}
// The program's own name of the control agent (defaultName) is shown in the window's language; a name the owner
// gave stays as written. Only the display changes: the stored name is what a saved team sends back.
const agentName = a => a?.defaultName === true ? t("ui.team.controlAgentName") : a?.name;
function avatar(a, size = "avatar") {
  return el(
    "span",
    { class: `${size} ${a.provider || ""}` },
    (agentName(a) || a.id || "?").slice(0, 2).toUpperCase(),
  );
}
const questions = questionCards({ el, button, t, act: async (path, body) => {
  try { return await api(path, 'POST', body); }
  catch (error) { showToast(error.message, true); }
  // Merge the HTTP completion and server state event into one refresh.
  finally { scheduleRefresh(); }
} });
// A send and its stream events share a snapshot. If more changes arrive
// during the read, one trailing read covers all of them.
let readingChanges = false, pendingRefresh = null;
function scheduleRefresh({ afterSend = false } = {}) {
  clearTimeout(refreshTimer);
  pendingRefresh ??= { afterSend: false };
  pendingRefresh.afterSend ||= afterSend;
  if (readingChanges) return;
  if (afterSend) void refreshChanges();
  else refreshTimer = setTimeout(refreshChanges, 150);
}
async function refreshChanges() {
  readingChanges = true;
  try {
    while (pendingRefresh) {
      const { afterSend } = pendingRefresh;
      pendingRefresh = null;
      // A stalled response body must not hold up later stream events.
      const signal = AbortSignal.timeout(10000);
      try { await refresh(signal); }
      catch (error) {
        if (afterSend && !(signal.aborted && pendingRefresh)) showToast(error.message, true);
      }
    }
  } finally { readingChanges = false; }
}
function questionBadge() {
  const title = t("ui.question.waiting");
  return el("span", { class: "question-badge", title, "aria-label": title }, "?");
}
function dot(state) {
  return el("span", {
    class: `status-dot ${state || ""}`,
    title: statusNames()[state] || state || t("ui.status.draft"),
    "aria-hidden": "true",
  });
}
const statusNames = () => ({
  draft: t("ui.status.draft"),
  stopped: t("ui.status.stopped"),
  starting: t("ui.status.starting"),
  running: t("ui.status.running"),
  busy: t("ui.status.running"),
  idle: t("ui.status.idle"),
  waiting: t("ui.status.waiting"),
  approval: t("ui.status.approval"),
  error: t("ui.status.error"),
  interrupted: t("ui.status.interrupted"),
  completed: t("ui.status.completed"),
  resuming: t("ui.status.resuming"),
  stopping: t("ui.status.stopping"),
  failed: t("ui.status.error"),
  "waiting-approval": t("ui.status.approval"),
  "needs-recovery": t("ui.status.needsRecovery"),
  disconnected: t("ui.status.disconnected"),
});
let state = { projects: [], chats: [], providers: [] },
  selectedProject = null,
  selectedChat = null,
  selectedAgent = null,
  events = [],
  connected = true,
  source = null,
  streamChat, historyReady = null,
  renderTimer,
  toastTimer,
  refreshTimer,
  deliveryRefresh = null,
  turnFocus = null,
  tokenRefresh = null,
  modalBusy = false;
const limits = createLimits({ el, button, api, selected: () => currentAgent()?.provider });
const hints = createHints();
// Scoped to the selected chat's live stream. History never supplies this state.
const thinkingAgents = new Set();
const chatRun = createChatRun();
const sounds = createSounds({ el, button, api: (...args) => api(...args),
  filePaths: files => filePathsInDesktop(files), toast: showToast });
const dictation = createDictation({ el, button, icon, field, api: (...args) => api(...args), toast: showToast });
const { render: renderTools, updateButton: updateToolButton } = createToolRail({ rail: $("#tool-rail"), el, icon, hints });
const sidebar = createSidebar({
  tools: $("#tool-rail"),
  shell: $("#app"), panel: $("#sidebar"), content: $("#sidebar-content"),
  divider: $("#sidebar-divider"), toggle: $("#sidebar-toggle"),
  read: () => api("/api/state"), save: changes => api("/api/settings/sidebar", "PATCH", changes),
  label: t, reportError: error => showToast(error.message
    ? t("ui.sidebar.saveFailed", { message: error.message }) : t("ui.sidebar.saveUnknown"), true),
});
const composerResize = createComposerResize({ main: $("#main"), label: t });
const sidebarReorder = createSidebarReorder($("#project-list"), saveSidebarOrder, renderSidebar, t);
const drafts = new Map();
const draftKey = (chatId, agent) => [chatId, agent?.id, agent?.generation].filter(Boolean).join('/');
const sending = new Set();
const attachmentDrafts = new AttachmentDrafts({
  changed: key => { if (key === draftKey(selectedChat, currentAgent())) renderMain(); },
  error: message => showToast(message, true),
});
const permissionRequests = new Set();

function attachmentCard(file, chatId, agentId, remove) {
  const open = async () => {
    try {
      const { attachment } = await api(`/api/chats/${encodeURIComponent(chatId)}/attachments/${encodeURIComponent(file.id)}`);
      showFileLink({ label: attachment.name, target: attachment.path }, { chatId, agentId });
    } catch (error) { showToast(error.message, true); }
  };
  return el("div", { class: "attachment-card", title: file.name },
    el("button", { type: "button", class: "attachment-open", onclick: open, "aria-label": t("ui.attachment.showPath", { name: file.name }) },
      file.mode === "image" ? el("img", { src: previewUrl(chatId, file.id), alt: file.name, loading: "lazy" }) : icon("folder"),
      el("span", {}, el("strong", {}, file.name), el("small", {}, attachmentCaption(file)))),
    remove ? el("button", { type: "button", class: "icon-button", onclick: remove, "aria-label": t("ui.attachment.remove", { name: file.name }) }, icon("close")) : null);
}

const optionLabel = option => option.labelKey ? t(option.labelKey, {}, option.label) : option.label;
// Stable short names across window languages. Show the localized expansion in the picker.
const permissionDetails = {
  "permissions.full": ["FA", "ui.permissions.fullHint"],
  "permissions.edits": ["AAE", "ui.permissions.editsHint"],
  "permissions.claude.manual": ["M", "ui.permissions.manualHint"],
  "permissions.claude.auto": ["A", "ui.permissions.autoHint"],
  "permissions.claude.plan": ["P", "ui.permissions.planHint"],
  "permissions.codex.ask": ["S", "ui.permissions.strictHint"],
  "permissions.codex.manual": ["SA", "ui.permissions.sandboxAskHint"],
  "permissions.codex.auto": ["SAA", "ui.permissions.sandboxAutoHint"],
  "permissions.opencode.ask": ["CA", "ui.permissions.confirmHint"],
  "permissions.fake.ask": ["AFP", "ui.permissions.askHint"],
};

function permissionControl(c, a) {
  const key = `${c.id}/${a.id}`;
  const live = ["idle", "busy", "waiting-approval"].includes(a.state);
  const p = a.permissionState || {};
  const selected = canonicalPermission(a.provider, a.permissions);
  const options = a.permissionOptions || permissionOptions(a.provider, p.unavailable);
  const option = mode => options.find(item => item.value === mode);
  const label = mode => optionLabel(option(mode) ?? {}) || (mode === "custom" ? t("ui.permissions.custom") : mode || t("ui.permissions.unconfirmed"));
  const details = mode => permissionDetails[option(mode)?.labelKey];
  const short = mode => details(mode)?.[0] ?? (mode === "custom" ? "PS" : "?");
  const hint = mode => details(mode) ? t(details(mode)[1]) : t("ui.permissions.otherHint");
  const current = live ? p.effective : selected;
  const pending = live && p.pending;
  const changing = a.permissionChanging || permissionRequests.has(key);
  const mismatch = !changing && live && current && !pending && selected !== current;
  const status = changing ? t("ui.permissions.applying")
    : !live ? t("ui.permissions.nextStart", { mode: label(selected) })
    : pending ? t("ui.permissions.pending", { mode: label(current), next: label(pending) })
    : !current ? t("ui.permissions.waiting", { requested: label(selected) })
    : mismatch ? t("ui.permissions.mismatch", { effective: label(current), requested: label(selected) })
    : t("ui.permissions.reported", { mode: label(current) });
  const summary = [status, mismatch && option(selected)?.reason].filter(Boolean).join(" ");
  const title = [summary, t("ui.permissions.purpose"), current && hint(current)].filter(Boolean).join("\n\n");
  const trigger = el("button", {
    id: "agent-permissions", type: "button", class: "button small permissions-trigger", title,
    "aria-haspopup": "dialog", "aria-label": `${t("ui.permissions.selectLabel", { name: agentName(a) })}. ${title}`,
    disabled: Boolean(c.storageFault || a.modelSettings?.blocking) || changing || ["starting", "stopping"].includes(c.state) || a.state === "starting",
    onclick: editPermissions,
  }, `${t("ui.permissions.label")}: ${short(current)}`, pending ? ` → ${short(pending)}` : null,
  mismatch ? el("span", { class: "permission-warning", "aria-hidden": "true" }, "!") : null, icon("chevronDown"));
  return el("div", { class: "permissions-bar agent-runtime" }, limits.control(), trigger, modelControls(c, a, live),
    ["busy", "running"].includes(a.state) ? button(t("ui.agent.interrupt"),
      () => act(`/api/chats/${c.id}/agents/${a.id}/interrupt`), "small quiet", "stop") : null);

  function editPermissions() {
    const initial = pending || current || selected;
    const choices = el("fieldset", { class: "permission-choices", role: "radiogroup", "aria-label": t("ui.permissions.label") },
      options.filter(item => !item.legacy || [selected, initial].includes(item.value)).map(item =>
        el("label", { class: "permission-choice" },
          el("input", { type: "radio", name: "permissions", value: item.value,
            checked: item.value === initial, disabled: item.disabled, autofocus: item.value === initial && !item.disabled ? "" : null }),
          el("span", {}, el("strong", {}, short(item.value), " · ", optionLabel(item), item.disabled ? t("ui.permissions.unavailableSuffix") : ""),
            el("small", {}, hint(item.value)),
            item.disabled && el("small", { class: "permission-reason" }, item.reason || t("ui.permissions.unavailable"))))));
    const body = el("div", { class: "permissions-form" },
      el("p", { class: "permission-status", role: "status" }, status), choices);
    const chosen = () => choices.querySelector("input:checked:enabled")?.value;
    const d = dialog(t("ui.permissions.label"), `${agentName(a)} · ${a.provider}`, body, async () => {
      const permissions = chosen();
      if (!permissions || permissions === initial) return;
      const latest = state.chats.find(chat => chat.id === c.id)?.agents.find(agent => agent.id === a.id);
      if (!latest || latest.generation !== a.generation || latest.provider !== a.provider)
        throw new Error(t("ui.permissions.agentChanged"));
      choices.disabled = true;
      permissionRequests.add(key);
      try { await api(`/api/chats/${c.id}/agents/${a.id}/permissions`, "POST", { permissions }); }
      finally {
        permissionRequests.delete(key);
        choices.disabled = false;
        await refresh();
      }
    }, t("ui.common.apply"), "", { refreshAfterSave: false });
    const apply = d.querySelector(".dialog-footer .primary");
    apply.disabled = true;
    choices.onchange = () => { apply.disabled = !chosen() || chosen() === initial; };
  }
}
function modelControls(chat, agent, live) {
  const settings = agent.modelSettings ?? {};
  const model = live ? settings.observed || settings.accepted?.model || agent.session?.model || agent.model : agent.model;
  const effort = live ? (settings.accepted ?? settings.startedWith ?? agent).effort : agent.effort;
  const disabled = Boolean(chat.storageFault) || ["starting", "stopping"].includes(chat.state) || agent.state === "starting";
  const modelText = model || t("ui.agent.defaultModel");
  const effortText = effort || (live && settings.forcedEffort
    ? t("ui.modelSettings.forced", { effort: settings.forcedEffort }) : t("ui.modelSettings.inherit"));
  const label = `${t("ui.modelSettings.title")} · ${modelText} · ${t("ui.agent.effort")} · ${effortText}`;
  const labels = { waiting: "ui.modelSettings.waiting", applying: "ui.modelSettings.applying",
    accepted: "ui.modelSettings.accepted", failed: "ui.modelSettings.failed",
    unknown: "ui.modelSettings.unknown", "next-start": "ui.modelSettings.nextStart" };
  const status = labels[settings.status] && t(labels[settings.status]);
  const selected = live && (settings.blocking || settings.status === "next-start");
  const acceptedModel = settings.accepted?.model;
  return el("div", { class: "model-settings-controls" },
    el("button", {
      type: "button", class: "button small model-settings-trigger", disabled,
      "aria-haspopup": "dialog", "aria-label": label, title: label, onclick: () => editModelSettings(chat, agent, live),
    }, el("span", { class: "model-name" }, modelText), el("span", { class: "model-effort" }, effortText), icon("chevronDown")),
    tokenControl(chat, agent),
    contextControl(chat, agent),
    status ? el("span", { class: "model-settings-status", role: "status", title: settings.error || status },
      status, selected ? ` · ${agent.model} / ${agent.effort || t("ui.modelSettings.inherit")}` : "",
      live && acceptedModel && acceptedModel !== model ? ` · ${t("ui.modelSettings.configured", { model: acceptedModel })}` : "",
      settings.error ? ` · ${settings.error}` : "") : null);
}

function tokenControl(c, agent) {
  const data = agent.tokenUsage;
  const total = data?.measured ? formatCount(data.input + data.output) : "—";
  return el("button", {
    type: "button", class: "button quiet small token-control", "aria-haspopup": "dialog",
    title: t("ui.tokens.hint", { name: agentName(agent) }), onclick: () => openTokenUsage(c, agent),
  }, t("ui.tokens.short"), el("strong", {}, total));
}

function contextLabel(window) {
  if (!window) return { value: "—", detail: t("ui.tokens.windowEmpty") };
  const used = formatCount(window.used);
  if (!window.limit) return { value: used, detail: t("ui.tokens.windowUnknown", { used }) };
  const fraction = window.used / window.limit;
  const percent = (fraction < 0.001 ? "<" : "") +
    formatCount(Math.max(fraction, 0.001), { style: "percent", maximumFractionDigits: 1 });
  return { value: used + " · " + percent,
    detail: t("ui.tokens.windowDetail", { used, limit: formatCount(window.limit), percent }) };
}

function contextControl(c, agent) {
  const window = agent.tokenUsage?.contextWindow;
  const label = contextLabel(window);
  const ring = window?.limit ? el("span", { class: "context-ring", "aria-hidden": "true" }) : null;
  if (ring) ring.style.setProperty("--filled", Math.min(100, 100 * window.used / window.limit) + "%");
  return el("button", {
    type: "button", class: "button quiet small context-control", "aria-haspopup": "dialog",
    title: label.detail, onclick: () => openTokenUsage(c, agent),
  }, ring, t("ui.tokens.window"), el("strong", {}, label.value));
}

function compareTool(project, chat) {
  return { id: "compare", label: t("ui.compare.open"), hint: t("ui.rail.compare"),
    run: () => showComparison({ el, button, api, messageText, state, chat, project, limits }) };
}

function openTasks(c, { source, initial } = {}) {
  return showTasks({ el, button, api, messageText, chat: c, source, initial });
}

// One bubble for the whole dialog, including older rows appended on demand.
function tokenHints(dialog) {
  const hint = el("div", { class: "token-hint", hidden: "", "aria-hidden": "true" });
  dialog.append(hint);
  let target, x;
  function hide() {
    if (!target) return;
    hints.release(hide);
    target = null;
    hint.hidden = true;
  }
  dialog.onpointerover = event => {
    if (event.pointerType === "touch") return;
    const node = event.target.closest("[aria-description], [data-cost-source]");
    x = event.clientX;
    if (node === target) return;
    hide();
    if (!node) return;
    target = node;
    hints.show(node, hide, () => {
      if (!dialog.open || !node.isConnected) return hide();
      const source = node.dataset.costSource;
      const text = node.closest("[aria-description]").getAttribute("aria-description");
      hint.textContent = source ? text + "\n" + t("ui.tokenHelp.costSource", { source }) : text;
      hint.hidden = false;
      const rect = node.getBoundingClientRect();
      const { width, height } = hint.getBoundingClientRect();
      const top = rect.bottom + height + 16 <= innerHeight ? rect.bottom + 8 : rect.top - height - 8;
      hint.style.left = Math.max(8, Math.min(x - width / 2, innerWidth - width - 8)) + "px";
      hint.style.top = Math.max(8, top) + "px";
    }, 400);
  };
  dialog.onpointerdown = dialog.onpointerleave = dialog.onkeydown = hide;
  dialog.addEventListener("scroll", hide, true);
  window.addEventListener("resize", hide);
  dialog.addEventListener("close", () => {
    hide();
    window.removeEventListener("resize", hide);
  }, { once: true });
  return hide;
}

function openTokenUsage(c, agent) {
  const url = `/api/chats/${encodeURIComponent(c.id)}/agents/${encodeURIComponent(agent.id)}/token-usage`;
  const d = el("dialog", { class: "token-dialog", "aria-labelledby": "tokens-title" });
  const summary = el("div", { class: "token-summary" });
  const context = el("p", { class: "token-context" }, contextLabel(agent.tokenUsage?.contextWindow).detail);
  const note = el("p", { class: "token-note", role: "status" }, t("ui.tokens.loading"));
  const rows = el("tbody");
  const columns = [
    [t("ui.tokens.turn"), t("ui.tokenHelp.turn")], [t("ui.tokens.finished"), t("ui.tokenHelp.finished")],
    [t("ui.tokens.input"), t("ui.tokenHelp.input")], [t("ui.tokens.cached"), t("ui.tokenHelp.cached")],
    [t("ui.tokens.cacheShare"), t("ui.tokenHelp.cacheShare")], [t("ui.tokens.output"), t("ui.tokenHelp.output")],
    [t("ui.tokens.reasoning"), t("ui.tokenHelp.reasoning")], [t("ui.tokens.fresh"), t("ui.tokenHelp.fresh")],
    [t("ui.tokens.total"), t("ui.tokenHelp.total")], [t("ui.limits.cost"), t("ui.tokenHelp.cost")],
    [t("ui.limits.model"), t("ui.tokenHelp.model")], [t("ui.tasks.task"), t("ui.tokenHelp.task")],
  ];
  const list = el("div", { class: "token-list", hidden: "" }, el("table", {},
    el("thead", {}, el("tr", {}, columns.map(([label, hint]) =>
      el("th", { scope: "col", "aria-description": hint }, label)))), rows));
  let selected, viewer, applied;
  const all = el("input", { type: "checkbox", onchange: () => load() });
  const unassigned = el("input", { type: "checkbox", onchange: () => load() });
  const assign = source => openTasks(c, { source });
  const open = button(t("ui.turn.open"), () => showSelected(), "primary small");
  open.disabled = true;
  const current = () => d.open && chat()?.id === c.id && currentAgent()?.id === agent.id &&
    currentAgent()?.generation === agent.generation;
  function select(tr, row, focus = true) {
    if (selected?.tr !== tr) {
      selected?.tr.removeAttribute("aria-current");
      tr.setAttribute("aria-current", "true");
      selected = { tr, row };
      open.disabled = !row.turnRef;
    }
    if (focus) tr.focus({ preventScroll: true });
  }
  function showSelected(preferTask = false) {
    if (!current() || !selected?.row.turnRef || viewer) return;
    if (preferTask && selected.row.task?.id) return openTasks(c, { initial: selected.row.task.id });
    const top = list.scrollTop, left = list.scrollLeft;
    viewer = showTurn({ el, button, api, messageText, assign, ref: selected.row.turnRef, all: applied.all,
      onClose() {
        viewer = null;
        if (!current()) return;
        selected?.tr.focus({ preventScroll: true });
        list.scrollTop = top;
        list.scrollLeft = left;
      },
      onChat(section, view, controller) {
        if (!current()) { controller.abort(); return; }
        clearTurnFocus();
        const back = button(t("ui.turn.live"), () => {
          clearTurnFocus();
          renderTranscript();
          const transcript = $("#transcript");
          if (transcript) transcript.scrollTop = transcript.scrollHeight;
        }, "small");
        turnFocus = { chatId: c.id, agentId: agent.id, generation: agent.generation, controller,
          node: el("div", { class: "turn-focus" },
            el("div", { class: "turn-back" }, t("ui.turn.title", { n: view.header.number }), back), section) };
        d.close();
        renderTranscript();
        $("#transcript").scrollTop = 0;
      },
    });
  }
  const selection = turnSelection({ el, button, api, messageText, dialog: d, rows, current, assign, reload: () => load(),
    openOne: () => showSelected(true), focus: select, endpoint: url.replace(/token-usage$/, "turn-selections") });
  const more = button(t("ui.tokens.older"), () => load(before), "small");
  more.hidden = true;
  const number = new Intl.NumberFormat(currentLanguage());
  const percent = new Intl.NumberFormat(currentLanguage(), { style: "percent", maximumFractionDigits: 1 });
  const date = new Intl.DateTimeFormat(currentLanguage(), { dateStyle: "short", timeStyle: "medium" });
  const numeric = n => n == null ? "—" : number.format(n);
  const cacheShare = ({ input, cached }) => {
    if (!input) return "—";
    const share = cached / input;
    if (cached > 0 && share < 0.001) return "<" + percent.format(0.001);
    if (cached < input && share > 0.999) return ">" + percent.format(0.999);
    return percent.format(share);
  };
  const stat = (label, value, hint) => el("div", { "aria-description": hint },
    el("span", {}, label), el("strong", {}, value));
  let before, loaded = agent.tokenUsage?.turns ?? 0, request, taskRevision, older = false;
  let latestRevision, latestTurns = loaded, failedPage;
  const reading = () => viewer || selected || older || list.scrollTop || list.scrollLeft ||
    (selection.active() && rows.childElementCount);
  function refreshPage(reconnected = false) {
    if (request && reconnected) return load(); // replace a potentially abandoned request
    const unchangedFailure = failedPage && failedPage.turns === latestTurns && failedPage.revision === latestRevision;
    if (request || reading() || (!reconnected && unchangedFailure)) return selection.newer();
    load();
  }
  watchTasks(d, c.id, revision => {
    if (revision == null || taskRevision == null || revision > taskRevision) {
      if (revision != null) latestRevision = Math.max(latestRevision ?? 0, revision);
      refreshPage(revision == null);
    }
    selection.changed(revision);
  });
  async function load(cursor) {
    hideHint();
    request?.abort();
    const controller = request = new AbortController();
    more.disabled = true;
    // A pending first page may have different filters from the visible rows.
    const filters = cursor ? applied : { all: all.checked, unassigned: unassigned.checked };
    // A change that arrives during this request must still be eligible for a new read.
    const turns = latestTurns, revision = latestRevision;
    try {
      const query = new URLSearchParams({ scope: filters.all ? "all" : "measured" });
      if (filters.unassigned) query.set("unassigned", "1");
      if (cursor) {
        query.set("before", cursor);
        if (taskRevision != null) query.set("taskRevision", taskRevision);
      }
      const data = await api(url + "?" + query, "GET", undefined, { signal: controller.signal });
      if (controller.signal.aborted || !d.open) return;
      hideHint();
      const key = selected?.tr.dataset.key;
      const top = list.scrollTop, left = list.scrollLeft;
      const focused = selected?.tr.contains(document.activeElement);
      older = !!cursor;
      if (!cursor) {
        selected = undefined;
        open.disabled = true;
        applied = filters;
        failedPage = undefined;
        taskRevision = data.taskRevision;
        unassigned.disabled = taskRevision == null;
        loaded = data.turns;
        rows.replaceChildren();
      }
      const total = data.input + data.output;
      summary.replaceChildren(...(data.measured ? [
        stat(t("ui.tokens.total"), numeric(total), t("ui.tokenHelp.total")),
        stat(t("ui.tokens.cached"), numeric(data.cached), t("ui.tokenHelp.cached")),
        stat(t("ui.tokens.cacheShare"), cacheShare(data), t("ui.tokenHelp.shareSummary")),
        stat(t("ui.tokens.fresh"), numeric(total - data.cached), t("ui.tokenHelp.fresh")),
        ...(data.costs ?? []).map(cost => stat(t("ui.limits.coverage", { n: cost.measured, total: data.turns }),
          displayCost(cost), t("ui.tokenHelp.costSummary"))),
      ] : []));
      const coverage = data.turns
        ? t("ui.tokens.coverage", { measured: numeric(data.measured), turns: numeric(data.turns) })
        : t("ui.tokens.empty");
      note.textContent = [coverage, data.problem, taskRevision == null && t('errors.tasks.storage')].filter(Boolean).join(" ");
      list.hidden = !data.measured && !(filters.all && data.turns);
      for (const row of data.rows) {
        const end = new Date(row.at);
        const total = row.input == null ? null : row.input + row.output;
        const values = [row.output, row.reasoning, total == null ? null : total - row.cached, total];
        const tr = el("tr", { tabindex: "0", "aria-selected": "false" }, el("th", { scope: "row" }, numeric(row.number)),
          el("td", {}, Number.isFinite(end.getTime()) ? date.format(end) : "—"),
          el("td", {}, numeric(row.input)), el("td", {}, numeric(row.cached)), el("td", {}, cacheShare(row)),
          values.map(n => el("td", {}, numeric(n))),
          el("td", { "data-cost-source": row.cost?.source }, displayCost(row.cost)), el("td", {}, row.model || "—"),
          el("td", { class: "task-badge" }, row.task ? [row.task.title, row.task.mixed && t("ui.tasks.mixed"),
            row.task.extra && "+" + row.task.extra].filter(Boolean).join(" · ") :
            row.taskUnconfirmed ? t('ui.marker.unconfirmed') : "—"));
        selection.bind(tr, row);
        rows.append(tr);
        if (!cursor && key && key === tr.dataset.key) select(tr, row, focused);
      }
      selection.loaded(data, !cursor);
      if (!cursor) {
        list.scrollTop = top;
        list.scrollLeft = left;
        if (latestTurns > loaded || (taskRevision != null && latestRevision > taskRevision)) selection.newer();
      }
      before = data.before;
      more.textContent = t("ui.tokens.older");
      more.hidden = !before;
    } catch (error) {
      if (controller.signal.aborted || !d.open) return;
      if (cursor && error.code === 'conflict') {
        more.hidden = true;
        return selection.newer();
      }
      if (filters.unassigned && error.code === 'conflict') {
        unassigned.checked = false;
        return load();
      }
      if (!cursor) failedPage = { turns, revision };
      if (!cursor && applied) {
        all.checked = applied.all;
        unassigned.checked = applied.unassigned;
      }
      note.textContent = error.message;
      if (rows.childElementCount && !cursor) return selection.newer();
      more.hidden = false;
      more.textContent = t("ui.common.refresh");
    } finally {
      if (request === controller) {
        request = null;
        more.disabled = false;
      }
    }
  }
  d.append(el("div", { class: "dialog-head" },
    el("div", {}, el("h2", { id: "tokens-title" }, t("ui.tokens.title")),
      el("p", {}, agentName(agent), " · ", c.name)),
    button(t("ui.common.close"), () => d.close(), "quiet", "close")),
    context, summary, el("div", { class: "token-tools" }, note,
      el("label", {}, all, t("ui.turn.all")), el("label", {}, unassigned, t("ui.tasks.none"))), list, selection.panel, el("div", { class: "dialog-footer" }, el("p", { class: "dialog-note" },
      t("ui.tokens.explain"), " ", t("ui.limits.estimate")), more, open));
  const hideHint = tokenHints(d);
  document.body.append(d);
  d.addEventListener("close", () => {
    if (tokenRefresh === refreshUsage) tokenRefresh = null;
    viewer?.close();
    request?.abort();
    d.remove();
  }, { once: true });
  d.showModal();
  function refreshUsage() {
    if (!current()) return d.close();
    context.textContent = contextLabel(currentAgent().tokenUsage?.contextWindow).detail;
    const turns = currentAgent().tokenUsage?.turns;
    if (turns > loaded) {
      latestTurns = turns;
      refreshPage();
    }
  }
  tokenRefresh = refreshUsage;
  load();
}

function editModelSettings(chat, agent, live) {
  const revision = chat.teamRevision;
  const models = state.providers.find(item => item.id === agent.provider && item.available)?.models || [];
  if (!models.length) { showToast(t("ui.modelSettings.unavailable"), true); return; }
  const saved = models.find(item => item.id === agent.model);
  const model = el("select", { autofocus: "", "aria-label": t("ui.modelSettings.model") },
    saved ? null : el("option", { value: "", disabled: true }, agent.model),
    models.map(option => el("option", { value: option.id }, option.name || option.label)));
  model.value = saved?.id ?? "";
  const effort = el("select", { "aria-label": t("ui.agent.effort") });
  const modeHint = el("span", { id: "model-apply-hint", role: "status" });
  const mode = el("select", { "aria-label": t("ui.modelSettings.applyMode"), "aria-describedby": modeHint.id });
  const settings = agent.modelSettings ?? {};
  function updateEffort(previous) {
    const info = models.find(option => option.id === model.value);
    const efforts = info?.efforts ?? [];
    const inherit = !efforts.length || agent.provider !== "codex";
    effort.replaceChildren(inherit ? el("option", { value: "" }, t("ui.modelSettings.inherit")) : null,
      ...efforts.map(level => el("option", { value: level }, level)));
    effort.value = efforts.includes(previous) ? previous : previous === "" && inherit ? "" :
      info?.defaultEffort ?? (inherit ? "" : efforts[0]);
    updateModes(efforts);
  }
  function updateModeHint() {
    modeHint.textContent = mode.value === "when-idle" ? t("ui.modelSettings.whenIdleHint") :
      mode.value === "next-start" ? t("ui.modelSettings.saveForStartHint") : "";
  }
  function updateModes(efforts = models.find(option => option.id === model.value)?.efforts ?? []) {
    const forced = settings.forcedEffort && effort.value && effort.value !== settings.forcedEffort;
    const requiresStart = !live || forced || agent.provider === "opencode" || (agent.provider === "codex" && !efforts.length);
    const canApply = !requiresStart && settings.status !== "waiting" && settings.status !== "applying" && !settings.unresolved;
    const old = mode.value;
    mode.replaceChildren(
      canApply ? el("option", { value: "when-idle" }, t("ui.modelSettings.whenIdle")) : null,
      settings.canNextStart !== false ? el("option", { value: "next-start" }, t("ui.modelSettings.saveForStart")) : null);
    if ([...mode.options].some(option => option.value === old)) mode.value = old;
    updateModeHint();
  }
  model.onchange = () => updateEffort(effort.value);
  effort.onchange = () => updateModes();
  mode.onchange = updateModeHint;
  updateEffort(agent.effort ?? "");
  const body = el("div", { class: "model-settings-form" },
    field(t("ui.modelSettings.model"), model), field(t("ui.agent.effort"), effort),
    field(t("ui.modelSettings.applyMode"), mode, modeHint));
  dialog(t("ui.modelSettings.title"), `${agentName(agent)} · ${agent.provider}`, body, async () => {
    if (!model.value) throw Object.assign(new Error(t("ui.modelSettings.choose")), { field: model });
    if (!mode.value) throw new Error(settings.error || t("ui.modelSettings.waiting"));
    await api(`/api/chats/${chat.id}/agents/${agent.id}/model-settings`, "POST", {
      model: model.value, effort: effort.value || null, teamRevision: revision, mode: mode.value,
      retry: ["failed", "unknown"].includes(settings.status),
    });
  }, t("ui.modelSettings.apply"));
}

function project() {
  return state.projects.find((p) => p.id === selectedProject);
}
function chat() {
  return state.chats.find((c) => c.id === selectedChat);
}
function agents(c = chat()) {
  return [...(c?.agents || [])].sort(
    (a, b) => Number(!!b.coordinator) - Number(!!a.coordinator),
  );
}
function agentState(a, c = chat()) {
  return { ...a, status: a.state || "stopped", sessionId: a.session?.id };
}
function providers(value) {
  return (value || [])
    .map((p) => ({
      ...p,
      available: p.ok,
      name: p.label,
      models: (p.models || []).map((m) => ({ ...m, name: p.id === 'opencode'
        ? [m.label || m.id, m.label?.includes(m.id) ? null : m.id, m.free && !m.label?.includes('Free') && 'Free'].filter(Boolean).join(' · ')
        : m.label })),
    }))
    .sort(
      (a, b) =>
        (({ codex: 0, claude: 1 })[a.id] ?? 2) -
        ({ codex: 0, claude: 1 }[b.id] ?? 2),
    );
}
function currentAgent() {
  return agents().find((a) => a.id === selectedAgent) || agents()[0];
}
function remember() {
  sessionStorage.setItem(
    "selection",
    JSON.stringify({ selectedProject, selectedChat, selectedAgent }),
  );
}
function showToast(message, error = false) {
  clearTimeout(toastTimer);
  $("#toast").textContent = message;
  $("#toast").className = `toast${error ? " error" : ""}`;
  $("#toast").hidden = false;
  toastTimer = setTimeout(
    () => ($("#toast").hidden = true),
    error ? 7500 : 3500,
  );
}
async function api(path, method = "GET", body, options = {}) {
  const r = await fetch(path, {
    ...options,
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...options.headers },
    body: ArrayBuffer.isView(body) ? body : body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok)
    throw Object.assign(new Error(data.error?.message || data.error || `HTTP ${r.status}`),
      { details: data.error?.details, code: data.error?.code });
  return data;
}
async function act(path, body = {}, success) {
  try {
    const r = await api(path, "POST", body);
    if (success) showToast(success);
    await refresh();
    return r;
  } catch (e) {
    showToast(e.message, true);
  }
}
function messageText(text, context, markdown) {
  function renderLink(part) {
    const web = part.kind === "web";
    let opening = false;
    const activate = async (event) => {
      event.preventDefault();
      if (opening || (event.type === "auxclick" && event.button !== 1)) return;
      if (!web) return showFileLink(part, context, control.querySelector("img"));
      opening = true;
      try { await api("/api/links/open", "POST", { target: part.target, action: "browser" }); }
      catch (error) { showToast(error.message, true); }
      finally { opening = false; }
    };
    const control = el(web ? "a" : "button", {
      class: `message-link ${web ? "web-link" : "file-link"}`,
      ...(web ? { href: part.target, rel: "noreferrer noopener", onauxclick: activate } : { type: "button" }),
      title: `${web ? t("ui.link.openBrowser") : t("ui.link.showPath")}\n${part.target}`,
      onclick: activate,
    }, icon(web ? "external" : "folder"), part.label,
    web && part.label !== part.target ? el("span", { class: "link-host" }, ` (${new URL(part.target).host})`) : null);
    if (part.image && !web && context?.chatId && context.agentId) {
      const preview = el("chat-image", {}, control);
      preview.request = { chatId: context.chatId, agentId: context.agentId, target: part.target };
      return preview;
    }
    if (!web) return control;
    return el("span", { class: "web-link-group" }, control,
      el("button", { type: "button", class: "copy-link", title: t("ui.link.copyWeb"), "aria-label": t("ui.link.copyAddress", { target: part.target }), onclick: async () => {
        try { await navigator.clipboard.writeText(part.target); showToast(t("ui.link.copied")); }
        catch { showToast(t("ui.link.copyFailed"), true); }
      } }, icon("copy")));
  }
  if (markdown) return renderMarkdown(text, el, renderLink);
  return parseLinks(text).map(part => part.type === "text" ? part.text : renderLink(part));
}

async function showFileLink(part, context, preview) {
  const d = el("dialog", { class: "file-link-dialog", "aria-label": t("ui.link.fileOrFolder") });
  const content = el("div", { class: "dialog-body" }, el("p", {}, t("ui.link.checking")));
  const actions = el("div", { class: "dialog-footer" });
  d.append(el("div", { class: "dialog-head" }, el("div", {},
    el("h2", {}, part.label), el("p", {}, t("ui.link.fileOrFolder"))),
    el("button", { type: "button", class: "icon-button", "aria-label": t("ui.common.close"), onclick: () => d.close() }, icon("close"))), content, actions);
  d.addEventListener("close", () => d.remove());
  document.body.append(d);
  d.showModal();
  try {
    let data = { target: part.target, ...context };
    const render = (link) => {
    if (!d.isConnected) return;
    actions.replaceChildren();
    const pathField = (label, value) => el("label", { class: "link-path-field" },
      el("span", {}, label), el("input", { value, readonly: "", class: "link-path-value", onclick: e => e.target.select() }));
    const copy = button(t("ui.link.copyPath"), async () => {
      try { await navigator.clipboard.writeText(link.physicalPath || link.path); showToast(t("ui.link.pathCopied")); }
      catch { showToast(t("ui.link.copyManually"), true); }
    }, "", "copy");
    content.replaceChildren(pathField(t("ui.link.fullPath"), link.path));
    if (preview) content.prepend(preview.cloneNode());
    if (link.requiresNetworkCheck) {
      content.append(el("p", { class: "help" }, t("ui.link.networkHost", { host: link.networkHost })));
      const check = button(t("ui.link.checkNetwork"), async () => {
        check.disabled = true;
        try {
          data = { ...data, checkNetwork: true };
          render(await api("/api/links/resolve", "POST", data));
        } catch (error) { showToast(error.message, true); check.disabled = false; }
      }, "primary", "folder");
      actions.append(copy, check);
      return;
    }
    if (link.physicalPath && link.physicalPath !== link.path)
      content.append(pathField(t("ui.link.physicalPath"), link.physicalPath));
    if (link.base) content.append(el("p", { class: "help" }, t("ui.link.base", { base: link.base })));
    if (link.location) content.append(el("p", { class: "help" },
      (link.location.column ? t("ui.link.lineColumn", { line: link.location.line, column: link.location.column }) : t("ui.link.line", { line: link.location.line }))));
    content.append(el("p", { class: link.exists ? "help" : "form-error", role: "status" },
      link.exists ? (link.entryType === "directory" ? t("ui.link.folderExists") : t("ui.link.fileExists")) : link.error));
    const revealStatus = el("p", { class: "help", role: "status", hidden: true });
    content.append(revealStatus);
    const reveal = button(t("ui.link.reveal"), async () => {
      reveal.disabled = true;
      revealStatus.hidden = false;
      revealStatus.className = "help";
      revealStatus.textContent = t("ui.link.revealing");
      try {
        if (window.__agentsChatReveal && window.chrome?.webview) {
          const current = await api("/api/links/resolve", "POST", data);
          if (!current.exists || current.requiresNetworkCheck) throw new Error(current.error || t("ui.link.checkFirst"));
          await revealInDesktop(current.physicalPath);
          revealStatus.textContent = t("ui.link.revealed");
        } else {
          await api("/api/links/open", "POST", { ...data, action: "reveal" });
          revealStatus.textContent = t("ui.link.revealSent");
        }
      }
      catch (error) { revealStatus.className = "form-error"; revealStatus.textContent = error.message; }
      finally { reveal.disabled = !link.exists; }
    }, "primary", "folder");
    reveal.disabled = !link.exists;
    actions.append(copy, reveal);
    };
    render(await api("/api/links/resolve", "POST", data));
  } catch (error) {
    if (d.isConnected) content.replaceChildren(el("p", { class: "form-error", role: "alert" }, error.message),
      el("p", { class: "link-original-target" }, part.target));
  }
}
function chatStatus(c) {
  if (c.state) return c.state;
  if (c.status) return c.status;
  const statuses = c.agents.map((a) => agentState(a, c).status);
  return statuses.includes("error")
    ? "error"
    : statuses.some((x) => ["busy", "running", "starting"].includes(x))
      ? "running"
      : statuses.includes("idle")
        ? "idle"
        : "draft";
}
let issuedStateRead = 0, appliedStateRead = 0;
async function readState(signal) {
  const id = ++issuedStateRead;
  const reading = sidebar.beginRead();
  const snapshot = await api("/api/state", "GET", undefined, { signal });
  // api can return an HTTP fallback if JSON reading failed after headers.
  // Never adopt it as an empty catalogue when the read timed out.
  signal?.throwIfAborted();
  sidebar.adopt(reading, snapshot);
  return { id, snapshot };
}
// PATCH, state reads and the live stream can arrive in any order.
function applyAppearanceSettings({ appearance, appearanceRevision = 0 }) {
  if (!appearance || appearanceRevision <= (state.appearanceRevision ?? -1)) return;
  const fontChanged = state.appearance?.fontSize !== appearance.fontSize ||
    state.appearance?.fontFamily !== appearance.fontFamily;
  const log = fontChanged && $('#transcript');
  const atBottom = log && log.scrollHeight - log.clientHeight - log.scrollTop < 90;
  state.appearance = appearance;
  state.appearanceRevision = appearanceRevision;
  applyTheme(document.documentElement, appearance.theme);
  const session = $('#main .session');
  if (session) applyAppearance(session, appearance);
  if (fontChanged && session) composerResize.mount();
  if (atBottom) log.scrollTop = log.scrollHeight;
}
function applySoundSettings({ sounds: choices, soundRevision = 0 }) {
  if (!choices || soundRevision <= (state.soundRevision ?? -1)) return;
  state.sounds = choices;
  state.soundRevision = soundRevision;
  sounds.reconcile(choices);
}
// Compare against a snapshot actually used by this window. A failed later request
// must not discard a valid response still in flight.
function applyState({ id, snapshot }) {
  if (id <= appliedStateRead) return false;
  appliedStateRead = id;
  if ((snapshot.appearanceRevision ?? 0) < (state.appearanceRevision ?? 0)) {
    snapshot.appearance = state.appearance;
    snapshot.appearanceRevision = state.appearanceRevision;
  }
  applySoundSettings(snapshot);
  snapshot.sounds = state.sounds;
  snapshot.soundRevision = state.soundRevision;
  state = snapshot;
  questions.prune(snapshot.chats ?? []);
  return true;
}
async function refresh(signal) {
  if (!applyState(await readState(signal))) return;
  if (setLanguage(state.language ?? currentLanguage())) localizeChrome();
  state.projects ??= [];
  state.chats ??= [];
  state.providers = providers(state.providers);
  if (state.machines) adoptMachines(state.machines);
  if (selectedChat && !chat()) selectedChat = null;
  if (selectedProject && !project()) selectedProject = null;
  tokenRefresh?.();
  renderSidebar();
  renderMain();
  if (!source || streamChat !== selectedChat) connectEvents();
}
async function openProject(id) {
  selectedProject = id;
  selectedChat = null;
  selectedAgent = null;
  events = [];
  historyReady = null;
  remember();
  renderSidebar();
  renderMain();
  connectEvents();
}
async function openChat(id) {
  const c = state.chats.find((x) => x.id === id);
  if (!c) return;
  selectedChat = id;
  selectedProject = c.projectId;
  selectedAgent = c.agents.find(a => a.questions?.length)?.id ?? agents(c)[0]?.id;
  events = [];
  historyReady = null;
  remember();
  renderSidebar();
  renderMain();
  connectEvents();
}
let languageChanging = false;
/** Static markup and the language switch; the sidebar and the page are drawn by their own functions. */
function localizeChrome() {
  localizeStatic();
  sidebar.paint();
  for (const control of document.querySelectorAll(".language-switch [data-language]")) {
    control.setAttribute("aria-pressed", String(control.dataset.language === currentLanguage()));
    control.disabled = languageChanging;
  }
}
/** Drafts, attachments, selection and scroll survive: only labels are redrawn. An open dialog keeps its form. */
async function changeLanguage(language) {
  if (languageChanging || language === currentLanguage()) return;
  languageChanging = true;
  localizeChrome();
  try {
    const result = await api("/api/settings/language", "PATCH", { language });
    if (setLanguage(result.language)) { renderSidebar(); renderMain(); }
  } catch (error) {
    showToast(error.message, true);
  } finally {
    languageChanging = false;
    localizeChrome();
  }
}
for (const control of document.querySelectorAll(".language-switch [data-language]"))
  control.onclick = () => changeLanguage(control.dataset.language);
function projectChats(p) {
  return orderedProjectChats(p, state.chats).filter(c => !c.control || c.controlConnected);
}
async function saveSidebarOrder(projectId, previous, order) {
  const submitted = state;
  const route = projectId === null ? "/api/projects" : `/api/projects/${encodeURIComponent(projectId)}/chats`;
  try {
    await api(route, "PATCH", { previous, order });
  } catch (error) {
    showToast(error.message, true);
    await refresh().catch(() => {});
    return;
  }
  // An intervening snapshot could be from before this save or after another window's edit.
  if (state !== submitted || issuedStateRead > appliedStateRead) {
    await refresh().catch(error => showToast(error.message, true));
    return;
  }
  if (projectId === null) {
    state.projects = orderedById(state.projects, order);
    return;
  }
  const project = state.projects.find(p => p.id === projectId);
  if (project) project.chatOrder = order;
  if (selectedProject === projectId && !chat()) renderMain();
}
// The service group is shown by its kind in the window's language; its stored name and an owner's project
// with the same name stay as written.
const projectTitle = p => p.kind === "control" ? t("ui.project.control") : p.name;
const collapsedProjects = new Set();
function foldProject(row, collapsed) {
  const id = row.dataset.projectId;
  if (collapsed) collapsedProjects.add(id);
  else collapsedProjects.delete(id);
  row.setAttribute("aria-expanded", String(!collapsed));
}
function foldAllProjects(collapsed) {
  for (const row of document.querySelectorAll("#project-list .project-row")) foldProject(row, collapsed);
}
// A mouse double-click must not navigate away from the chat on the first click.
let projectOpenTimer;
function cancelProjectOpen() { clearTimeout(projectOpenTimer); }
document.addEventListener("pointerdown", cancelProjectOpen, true);
document.addEventListener("keydown", cancelProjectOpen, true);
function projectClick(event) {
  cancelProjectOpen();
  const id = event.currentTarget.dataset.projectId;
  if (!event.detail) return openProject(id); // Keyboard activation
  if (event.detail === 1) projectOpenTimer = setTimeout(() => {
    if (state.projects.some(p => p.id === id)) openProject(id);
  }, 450);
}
function sidebarLine(kind, item, row, protectedRow) {
  const line = el("div", { class: kind === "projects" ? "project-line" : "chat-line" }, row);
  if (protectedRow) return line;
  const title = t(kind === "projects" ? "ui.remove.project" : "ui.remove.chat", { name: item.name });
  line.append(el("button", { type: "button", class: "icon-button sidebar-delete", title, "aria-label": title,
    disabled: item.removing || (kind === 'projects' && projectChats(item).some(c => c.removing)),
    onclick: () => removeEntry(kind, item) }, icon("trash")));
  return line;
}
function renderSidebar() {
  renderRemovals();
  if (sidebarReorder.deferRedraw()) return;
  const list = $("#project-list");
  const scrollTop = list.scrollTop;
  list.replaceChildren();
  const projects = state.projects.filter(p => p.kind !== 'control' || projectChats(p).length)
    .sort((a, b) => Number(b.kind === 'control') - Number(a.kind === 'control'));
  const canReorderProjects = projects.filter(p => p.kind !== 'control').length > 1;
  if (!projects.length)
    list.append(
      el(
        "p",
        { class: "sidebar-empty" },
        t("ui.sidebar.empty"),
      ),
    );
  for (const p of projects) {
    const isControl = p.kind === 'control';
    const group = el("div", { class: `project-group${isControl ? " control-project" : ""}` });
    group.append(sidebarLine("projects", p,
      el(
        "button",
        {
          type: "button",
          class: `project-row${p.id === selectedProject ? " active" : ""}`,
          "data-project-id": p.id,
          "aria-expanded": String(!collapsedProjects.has(p.id)),
          onclick: projectClick,
          ondblclick: event => {
            cancelProjectOpen();
            foldProject(event.currentTarget, !collapsedProjects.has(p.id));
          },
          onkeydown: event => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            foldProject(event.currentTarget, event.key === "ArrowLeft");
          },
          title: [...p.paths, t("ui.sidebar.toggleProject"),
            ...(!isControl && canReorderProjects ? [t("ui.sidebar.dragProject")] : [])].join("\n"),
        },
        icon(isControl ? "settings" : "folder"),
        el("span", {}, projectTitle(p)),
      ), isControl));
    for (const c of projectChats(p)) {
      group.append(sidebarLine("chats", c,
        el(
          "button",
          {
            type: "button",
            class: `chat-row${c.id === selectedChat ? " active" : ""}`,
            "data-chat-id": isControl || c.control || c.removing || p.removing ? null : c.id,
            onclick: () => openChat(c.id),
          },
          c.agents.some(a => a.questions?.length) ? questionBadge() : dot(chatStatus(c)),
          el("span", {}, c.name),
        ), isControl || c.control));
    }
    if (p.id === selectedProject && !isControl)
      group.append(
        el(
          "button",
          {
            type: "button",
            class: "chat-row add-chat",
            onclick: () => editChat(null, p.id),
          },
          t("ui.sidebar.newChat"),
        ),
      );
    list.append(group);
  }
  list.scrollTop = scrollTop;
  $("#environment-dot").className =
    `status-dot ${state.providers.some((x) => x.available) ? "available" : ""}`;
}
// Keep the hover target mounted so streamed updates don't restart the delay.
function taskPicker(marker) {
  const hide = () => {
    hints.release(hide);
    picker.classList.remove("show-help");
  };
  const picker = el("div", {
    class: "task-picker",
    onpointerenter: event => {
      if (event.pointerType === "touch") return;
      hide();
      hints.show(picker, hide, () => {
        if (!picker.matches(":hover") || document.querySelector("dialog[open]")) return hide();
        picker.classList.add("show-help");
      }, 3000);
    },
    onpointerleave: hide, onpointerdown: hide, onpointercancel: hide, onclick: hide,
  }, marker && marker.bar);
  return picker;
}
// Keep button focus and the textarea's undo stack through SSE refreshes.
function retainComposer(main, next) {
  const oldSession = main.querySelector('.session'), newSession = next.querySelector('.session');
  const oldArea = oldSession?.querySelector('.composer-area'), newArea = newSession?.querySelector('.composer-area');
  if (!oldArea || !newArea) return false;
  oldSession.className = newSession.className;
  oldSession.style.cssText = newSession.style.cssText;
  copyAttribute(newSession, oldSession, 'aria-label');
  const oldInput = oldArea.querySelector('textarea'), newInput = newArea.querySelector('textarea');
  for (const name of ['disabled', 'readOnly', 'placeholder', 'oninput', 'onkeydown', 'onpaste']) oldInput[name] = newInput[name];
  copyAttribute(newInput, oldInput, 'aria-label');
  if (oldInput.value !== newInput.value) oldInput.value = newInput.value;
  newArea.bindInput(oldInput);
  const oldPicker = oldArea.querySelector('.task-picker');
  if (oldPicker) oldPicker.replaceChildren(...newArea.querySelector('.task-picker').childNodes);
  const oldBar = oldArea.querySelector('.permissions-bar'), newBar = newArea.querySelector('.permissions-bar');
  // Both buttons precede the changing model controls. Keep their order and keyboard focus.
  for (const selector of ['.limits-button', '#agent-permissions']) {
    const current = oldBar.querySelector(selector), fresh = newBar.querySelector(selector);
    if (!current || !fresh) continue;
    copyAttribute(fresh, current, 'aria-label');
    current.title = fresh.title;
    current.disabled = fresh.disabled;
    current.onclick = fresh.onclick;
    current.replaceChildren(...fresh.childNodes);
  }
  for (const child of [...oldBar.children]) if (!child.matches('.limits-button, #agent-permissions')) child.remove();
  for (const child of [...newBar.children]) if (!child.matches('.limits-button, #agent-permissions')) oldBar.append(child);
  const oldForm = oldArea.querySelector('.composer'), newForm = newArea.querySelector('.composer');
  for (const child of [...oldForm.children]) if (child !== oldInput) child.remove();
  for (const child of [...newForm.children]) {
    if (child === newInput) continue;
    if (child.classList.contains('attachment-list')) oldForm.insertBefore(child, oldInput);
    else oldForm.append(child);
  }
  oldArea.querySelector('.composer-hint').replaceWith(newArea.querySelector('.composer-hint'));
  newSession.bindSession(oldSession);
  for (const event of ['ondrop', 'ondragover', 'ondragleave']) oldSession[event] = newSession[event];
  // Reuse the transcript in place for the same composer key. Detaching it,
  // even briefly, loses focus and cancels clicks between pointerdown and up.
  const oldLog = oldSession.querySelector("#transcript"), newLog = newSession.querySelector("#transcript");
  oldLog.className = newLog.className;
  copyAttribute(newLog, oldLog, "aria-label");
  for (const child of [...oldSession.children]) if (child !== oldArea && child !== oldLog) child.remove();
  let before = oldLog;
  for (const child of [...newSession.children]) {
    if (child === newLog) before = oldArea;
    else if (child !== newArea) oldSession.insertBefore(child, before);
  }
  for (const child of [...main.children]) if (child !== oldSession) child.remove();
  for (const child of [...next.children]) if (child !== newSession) main.insertBefore(child, oldSession);
  return true;
}
/** Labels follow the language and the names; a label the new render does not set is removed, never "null". */
function copyAttribute(from, to, name) {
  const value = from.getAttribute(name);
  if (value == null) to.removeAttribute(name);
  else to.setAttribute(name, value);
}
function renderMain() {
  applyTheme(document.documentElement, state.appearance?.theme);
  const main = $("#main");
  const tabs = main.querySelector(".agent-tabs");
  const tabPosition = tabs && { ...tabs.dataset, left: tabs.scrollTarget ?? tabs.scrollLeft };
  const expanded = new Set(
    [...main.querySelectorAll("details[open][data-item]")].map(
      (node) => node.dataset.item,
    ),
  );
  const focus = document.activeElement;
  const isComposer = focus?.id === "message-input";
  const selection = isComposer
    ? [focus.selectionStart, focus.selectionEnd]
    : null;
  const oldLog = $("#transcript");
  const scroll = oldLog
    ? {
        top: oldLog.scrollTop,
        bottom: followTranscript(oldLog),
      }
    : null;
  const next = el('div');
  if (!connected)
    next.append(
      el(
        "div",
        { class: "offline-banner" },
        t("ui.main.offline"),
      ),
    );
  if (state.problems?.length) next.append(el('details', { class: 'offline-banner' },
    el('summary', {}, t("ui.main.problems", { count: state.problems.length })),
    state.problems.map(problem => el('p', {}, el('strong', {}, problem.path), el('br'), problem.detail))));
  const current = chat();
  if (!current || !currentAgent()) clearTurnFocus();
  if (current) renderChat(next, current);
  else if (project()) renderProject(next);
  else renderHome(next);
  const key = current ? draftKey(selectedChat, currentAgent()) : '';
  if (!key || main.dataset.composerKey !== key || !retainComposer(main, next)) main.replaceChildren(...next.childNodes);
  main.dataset.composerKey = key;
  const log = $("#transcript");
  if (log) fillTranscript(log, current, currentAgent());
  dictation.mounted(key);
  mountAgentTabs(main, tabPosition, focus);
  hints.prune();
  chatRun.mounted(current, tabPosition?.chat !== selectedChat, focus);
  questions.restore(focus);
  composerResize.mount();
  for (const node of main.querySelectorAll("details[data-item]"))
    if (expanded.has(node.dataset.item)) node.open = true;
  if (isComposer && $("#message-input") && document.activeElement !== $("#message-input")) {
    $("#message-input").focus();
    $("#message-input").setSelectionRange(...selection);
  }
  if (log)
    log.scrollTop = scroll && !scroll.bottom ? scroll.top : log.scrollHeight;
}
function renderHome(main) {
  renderTools([]);
  main.append(el("header", { class: "topbar" }, el("strong", {}, t("ui.home.title")), limits.control()));
  main.append(
    el(
      "div",
      { class: "empty-workspace" },
      el("div", { class: "hero-icon" }, icon("chat")),
      el("div", { class: "eyebrow" }, t("ui.home.eyebrow")),
      el(
        "h1",
        {},
        state.projects.length
          ? t("ui.home.headlineProjects")
          : t("ui.home.headlineEmpty"),
      ),
      el(
        "p",
        { class: "subtitle" },
        t("ui.home.lead"),
      ),
      button(t("ui.home.createProject"), () => editProject(), "primary large", "plus"),
      el(
        "div",
        { class: "steps" },
        [
          [
            "01",
            t("ui.home.step1Title"),
            t("ui.home.step1Text"),
          ],
          ["02", t("ui.home.step2Title"), t("ui.home.step2Text")],
          [
            "03",
            t("ui.home.step3Title"),
            t("ui.home.step3Text"),
          ],
        ].map(([num, title, text]) =>
          el(
            "div",
            {},
            el("div", { class: "step-number" }, num),
            el("h3", {}, title),
            el("p", {}, text),
          ),
        ),
      ),
    ),
  );
}
function renderProject(main) {
  const p = project();
  const managed = p.kind === 'control';
  renderTools(managed ? [
    { id: "telegram", label: t("ui.telegram.settings"), hint: t("ui.rail.telegramSettings"), run: showTelegramSettings },
  ] : [
    compareTool(p),
    { id: "plus", label: t("ui.chat.new"), hint: t("ui.rail.new"), run: () => editChat(null, p.id) },
    { id: "gear", label: t("ui.project.settings"), hint: t("ui.rail.project"), run: () => editProject(p) },
  ]);
  const page = el(
    "div",
    { class: "page-content" },
    el(
      "div",
      { class: "page-heading" },
      el(
        "div",
        {},
        el("div", { class: "eyebrow" }, managed ? t("ui.project.control") : t("ui.project.eyebrow")),
        el("h1", {}, projectTitle(p)),
        el(
          "p",
          { class: "subtitle" },
          managed ? t("ui.project.controlSubtitle") : t("ui.project.subtitle"),
        ),
      ),
      limits.control(),
    ),
    el(
      "div",
      { class: "path-list" },
      (managed ? [] : p.paths).map((path) =>
        el("span", { class: "path-chip" }, icon("folder"), path),
      ),
    ),
    el("div", { class: "section-label" }, t("ui.project.chats")),
  );
  const chats = projectChats(p);
  if (!chats.length)
    page.append(
      el(
        "div",
        { class: "empty-card" },
        el("h3", {}, managed ? t("ui.project.controlEmpty") : t("ui.project.empty")),
        el("p", {}, managed ? t("ui.project.controlEmptyText") : t("ui.project.emptyText")),
        managed ? null : button(
          t("ui.project.firstTeam"),
          () => editChat(null, p.id),
          "primary",
          "plus",
        ),
      ),
    );
  else
    page.append(
      el(
        "div",
        { class: "chat-cards" },
        chats.map((c) =>
          el(
            "button",
            {
              type: "button",
              class: "chat-card",
              onclick: () => openChat(c.id),
            },
            el(
              "div",
              { class: "chat-card-head" },
              el(
                "div",
                {},
                el("h3", {}, c.name),
                el(
                  "p",
                  {},
                  `${t("ui.project.memberCount", { count: c.agents.length })} · ${agentName(agents(c).find((a) => a.coordinator)) || t("ui.team.coordinator")}`,
                ),
              ),
              el(
                "span",
                { class: "badge" },
                dot(chatStatus(c)),
                statusNames()[chatStatus(c)] || chatStatus(c),
              ),
            ),
            el(
              "div",
              { class: "chat-card-footer" },
              el(
                "span",
                { class: "avatar-stack" },
                agents(c).map((a) => avatar(a, "mini-avatar")),
              ),
              el("span", {}, t("ui.project.openChat")),
            ),
          ),
        ),
      ),
    );
  main.append(page);
}
// Both start buttons share one command and one hint across tab and transcript updates.
function createChatRun() {
  const control = el("button", { type: "button", class: "chat-run-button" });
  const startLabel = el("span");
  const start = button(startLabel, null, "start-agents", "play");
  const center = el("div", { class: "session-start" }, start);
  const hint = el("div", { class: "chat-run-hint", role: "tooltip", hidden: "" });
  const box = el("div", { class: "chat-run" }, control, hint);
  let timer, path;
  function hide() {
    hints.release(hide);
    if (hint.hidden) return;
    clearTimeout(timer);
    timer = undefined;
    hint.hidden = true;
    if (hint.parentElement !== box) box.append(hint);
  }
  function positionHint() {
    // A banner above the tabs can disappear before the hint expires.
    const target = hint.parentElement === center ? start : control;
    hint.classList.toggle("above", target.getBoundingClientRect().top >= hint.offsetHeight + 16);
  }
  function show(target = control) {
    if (document.querySelector("dialog[open]")) return;
    hints.show(target, hide, () => {
      if (hint.parentElement !== target.parentElement) target.parentElement.append(hint);
      hint.hidden = false;
      positionHint();
    });
  }
  function transcriptMounted(focus) {
    if (!center.parentElement) return;
    if (!center.isConnected) {
      center.remove();
      if (hint.parentElement === center) hide();
    } else if (focus === start) start.focus({ preventScroll: true });
  }
  for (const target of [control, start]) {
    // Enter can repeat on the same control after Start has become Stop.
    target.onkeydown = event => {
      if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
    };
    target.onpointerenter = event => {
      if (event.pointerType === "touch") return;
      clearTimeout(timer);
      timer = undefined;
      show(target);
    };
    target.onfocus = event => { if (event.relatedTarget && target.matches(":focus-visible")) show(target); };
    target.onpointerleave = target.onblur = () => {
      if (!timer && hint.parentElement === target.parentElement) hide();
    };
    target.onclick = event => {
      if (event.detail > 1 || !target.isConnected || (target === start && control.dataset.tool !== "play")) return;
      if (target === start) control.focus({ preventScroll: true });
      hide();
      act(path);
    };
  }
  return {
    transcriptMounted,
    emptyStart() {
      const label = t("ui.chat.startAgents");
      if (startLabel.textContent !== label) startLabel.textContent = label;
      return center;
    },
    render(c, retry) {
      const stop = ["running", "starting", "stopping"].includes(c.state);
      const resume = !stop && c.agents.some(agent => agent.session?.id);
      const [label, description] = stop
        ? retry ? [t("ui.chat.retryStop"), t("ui.chat.retryStopHint")] : [t("ui.chat.stop"), t("ui.chat.stopHint")]
        : resume ? [t("ui.chat.continue"), t("ui.chat.continueHint")] : [t("ui.chat.start"), t("ui.chat.startHint")];
      const glyph = stop ? "stop" : "play";
      if (control.dataset.tool !== glyph) {
        hide();
        control.dataset.tool = glyph;
        control.replaceChildren(icon(glyph));
      }
      if (control.getAttribute("aria-label") !== label) {
        control.setAttribute("aria-label", label);
        control.setAttribute("aria-description", description);
        start.setAttribute("aria-description", description);
        hint.replaceChildren(el("strong", {}, label), description);
      }
      path = `/api/chats/${c.id}/${stop ? "stop" : "start"}`;
      return box;
    },
    mounted(current, entering, focus) {
      transcriptMounted(entering ? null : focus);
      if (!box.isConnected) {
        box.remove(); // Release the detached tab row when leaving a chat.
        return hide();
      }
      if (focus === control) control.focus({ preventScroll: true });
      if (!entering) {
        if (!hint.hidden) positionHint();
        return;
      }
      hide();
      if (current.state === "stopped") {
        show();
        if (!hint.hidden) timer = setTimeout(hide, 3500);
      }
    },
  };
}
let tabResize;
function mountAgentTabs(main, previous, focus) {
  tabResize?.disconnect();
  tabResize = null;
  const list = main.querySelector(".agent-tabs");
  if (!list) return;
  const strip = list.parentElement;
  function arrow(direction, label, glyph) {
    const control = button("", () => {
      const bounds = list.getBoundingClientRect();
      const edge = direction < 0 ? "left" : "right";
      const tabs = [...list.children];
      if (direction < 0) tabs.reverse();
      // Bring the first clipped tab fully into view, even with uneven name widths.
      let distance = list.clientWidth;
      for (const tab of tabs) {
        const delta = direction * (tab.getBoundingClientRect()[edge] - bounds[edge]);
        if (delta > 1) { distance = Math.min(delta, distance); break; }
      }
      // A state refresh can rebuild the row before the animation finishes.
      list.scrollTarget = list.scrollLeft + direction * distance;
      list.scrollTo({
        left: list.scrollTarget,
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
    }, "icon-button agent-tab-scroll", glyph);
    control.title = label;
    control.setAttribute("aria-label", label);
    control.dataset.direction = String(direction);
    return control;
  }
  const left = arrow(-1, t("ui.chat.scrollTabsLeft"), "chevronLeft");
  const right = arrow(1, t("ui.chat.scrollTabsRight"), "chevronRight");
  list.before(left);
  list.after(right);
  const active = list.querySelector(".active");
  function updateArrows() {
    left.disabled = list.scrollLeft < 1;
    right.disabled = list.scrollWidth - list.clientWidth - list.scrollLeft < 1;
  }
  const sameChat = previous?.chat === list.dataset.chat;
  let width;
  function layout() {
    // Measure against the whole strip, including the space occupied by both arrows.
    strip.classList.toggle("overflowing", list.scrollWidth > strip.clientWidth);
    const firstLayout = width === undefined;
    const revealActive = firstLayout ? !sameChat || previous.agent !== list.dataset.agent : width !== list.clientWidth;
    if (firstLayout && sameChat) list.scrollLeft = previous.left;
    if (revealActive) {
      const bounds = list.getBoundingClientRect(), tab = active.getBoundingClientRect();
      if (tab.left < bounds.left || tab.width > bounds.width) list.scrollLeft += tab.left - bounds.left;
      else if (tab.right > bounds.right) list.scrollLeft += tab.right - bounds.right;
    }
    width = list.clientWidth;
    updateArrows();
  }
  list.onscroll = updateArrows;
  list.onscrollend = () => { delete list.scrollTarget; };
  layout();
  if (sameChat && focus?.classList.contains("agent-tab-scroll"))
    (focus.dataset.direction === "-1" ? left : right).focus({ preventScroll: true });
  tabResize = new ResizeObserver(layout);
  tabResize.observe(strip.parentElement);
}
let hideDetails = false;
try { hideDetails = sessionStorage.getItem("hideDetails") === "true"; } catch { /* Window without storage. */ }
function detailsTool() {
  return { id: "hideDetails", label: t("ui.transcript.hideDetails"), pressed: hideDetails,
    hint: hideDetails ? t("ui.rail.showDetails") : t("ui.rail.hideDetails"), run: toggleDetails };
}
function toggleDetails(event) {
  const log = $("#transcript");
  if (!log) return;
  const bottom = log.scrollHeight - log.clientHeight - log.scrollTop < 90;
  hideDetails = !hideDetails;
  log.classList.toggle("hide-details", hideDetails);
  if (bottom) log.scrollTop = log.scrollHeight;
  try { sessionStorage.setItem("hideDetails", String(hideDetails)); } catch { /* In-memory preference. */ }
  updateToolButton(event.currentTarget, detailsTool());
}
function renderChatTools(c, p) {
  renderTools([
    { id: "tasks", label: t("ui.tasks.title"), hint: t("ui.rail.tasks"), run: () => openTasks(c) },
    !c.control && compareTool(p, c),
    !c.control && { id: "history", label: t("ui.proposals.title"), hint: t("ui.rail.history"),
      run: () => showProposals({ el, button, api, chat: c, watchTasks }) },
    { id: "chat", label: t("ui.chat.delivery"), hint: t("ui.rail.delivery"), run: () => openDelivery(c) },
    detailsTool(),
    { id: "team", label: c.control ? t("ui.chat.agentSettings") : t("ui.chat.team"),
      hint: c.control ? t("ui.rail.agent") : t("ui.rail.team"), run: () => editChat(c) },
    !c.control && { id: "invite", label: t("ui.chat.inviteExternal"), hint: t("ui.rail.invite"), run: () => openInvitation(c) },
    !c.control && p?.kind !== "control" && { id: "copy", label: t("ui.chat.copyTeam"), hint: t("ui.rail.copy"),
      run: () => editChat(null, c.projectId, c) },
    !c.control && { id: "telegram", label: "Telegram", hint: t("ui.rail.telegram"), run: () => mapTelegramChat(c) },
    machineChatTool(c),
    { id: "gear", label: t("ui.chat.settings"), hint: c.control ? t("ui.rail.appearance") : t("ui.rail.chat"),
      run: () => editChatSettings(c) },
  ]);
}
function renderChat(main, c) {
  const p = project(),
    a = currentAgent();
  if (!a) return renderTools([]);
  selectedAgent = a.id;
  const unconfirmed = c.agents.filter(x => x.stopUnconfirmed);
  renderChatTools(c, p);
  if (c.teamUncertain) main.append(el("div", { class: "offline-banner" }, t("ui.retained.uncertain")));
  const tabRow = el("div", { class: "agent-tabs-row" });
  main.append(tabRow);
  const strip = el("div", { class: "agent-tab-strip" });
  tabRow.append(strip);
  strip.append(
    el(
      "div",
      { class: "agent-tabs", role: "tablist", "aria-label": t("ui.chat.agentTabs"),
        "data-chat": c.id, "data-agent": a.id },
      agents(c).map((x) =>
        el(
          "button",
          {
            type: "button",
            role: "tab",
            "aria-selected": x.id === a.id ? "true" : "false",
            "aria-label": `${agentName(x)}: ${connected && x.questions?.length ? t("ui.question.waiting") : statusNames()[connected ? agentState(x, c).status : "disconnected"] || t("ui.status.draft")}`,
            class: `agent-tab${x.id === a.id ? " active" : ""}`,
            onclick: () => {
              selectedAgent = x.id;
              remember();
              renderMain();
            },
          },
          avatar(x),
          el(
            "span",
            {},
            el("strong", { title: agentName(x) }, agentName(x)),
            el(
              "small",
              {},
              x.coordinator
                ? t("ui.team.coordinator")
                : x.provider === "claude"
                  ? "Claude Code"
                  : x.provider === "codex"
                    ? "Codex"
                    : x.provider === "opencode"
                      ? "OpenCode"
                      : t("ui.chat.testAgent"),
            ),
          ),
          connected && x.questions?.length ? questionBadge() : dot(connected ? agentState(x, c).status : "disconnected"),
        ),
      ),
    ),
  );
  const add = button("", () => editChat(c, c.projectId, null, true), "agent-tab-add", "plus");
  add.setAttribute("aria-label", t("ui.chat.addAgent"));
  add.title = t("ui.chat.addAgent");
  add.disabled = !!c.removing || !!c.storageFault || !["running", "stopped"].includes(c.state);
  if (!c.control) tabRow.append(add);
  if (!c.removing) tabRow.append(chatRun.render(c, unconfirmed.length));
  const s = agentState(a, c);
  let session = el("section", {
    class: "session",
    role: "tabpanel",
    "aria-label": t("ui.session.label", { name: agentName(a) }),
  });
  applyAppearance(session, state.appearance);
  if (unconfirmed.length) session.append(el("div", { class: "approval-card", role: "alert" },
    el("strong", {}, unconfirmed.map(agentName).join(", ")),
    el("p", {}, unconfirmed[0].error)));
  if (c.state === "running" && ["failed", "stopped"].includes(s.status))
    session.append(el("div", { class: "approval-card" },
      el("p", {}, s.error || t("ui.session.notRunning")),
      button(t("ui.session.start"), () => act(`/api/chats/${c.id}/agents/${a.id}/start`), "small", "play")));
  if (c.storageFault) session.append(el('div', { class: 'approval-card', role: 'alert' },
    el('strong', {}, c.storageFault.phase === 'stopped' && !unconfirmed.length ? t('ui.storage.stopped') : t('ui.storage.unavailable')),
    el('p', {}, c.storageFault.detail || t('ui.storage.checkFolder')),
    c.storageFault.interruptErrors?.map(error => el('p', {}, t("ui.storage.interruptFailed", { agent: error.agentId, detail: error.detail }))),
    c.storageFault.discardedInputs ? el('p', {}, t("ui.storage.discarded", { count: c.storageFault.discardedInputs })) : null,
    c.storageFault.dropped ? el('p', {}, t("ui.storage.dropped", { count: c.storageFault.dropped })) : null,
    button(t('ui.storage.retry'), () => act(`/api/chats/${c.id}/retry-storage`), 'small')));
  if (s.status === "needs-recovery")
    session.append(
      el(
        "div",
        { class: "approval-card" },
        el("strong", {}, t("ui.recovery.title")),
        el(
          "p",
          {},
          t("ui.recovery.text"),
        ),
        button(
          t("ui.recovery.create"),
          () =>
            dialog(
              t("ui.recovery.dialogTitle"),
              t("ui.recovery.dialogText"),
              el(
                "p",
                {},
                t("ui.recovery.dialogNote"),
              ),
              async () => {
                await api(
                  `/api/chats/${c.id}/agents/${a.id}/recover`,
                  "POST",
                  {},
                );
              },
              t("ui.recovery.create"),
            ),
          "small",
        ),
      ),
    );
  const transcript = el("div", {
    class: hideDetails ? "transcript hide-details" : "transcript",
    id: "transcript",
    "aria-label": t("ui.session.output", { name: agentName(a) }),
  }, el("div", { class: "transcript-events" }));
  session.append(transcript);
  const key = draftKey(c.id, a),
    canInput = !c.removing && !c.storageFault && ["idle", "busy", "waiting-approval"].includes(s.status) && !sending.has(key);
  const nativeAttachments = window.__agentsChatAttachments && window.chrome?.webview;
  const redraw = () => { if (draftKey(selectedChat, currentAgent()) === key) renderMain(); };
  async function addFiles(files) {
    if (!canInput || !files.length) return;
    try {
      const list = Array.from(files);
      if (list.length > 10) throw new Error(t("ui.composer.tooMany"));
      let paths = [];
      if (nativeAttachments) {
        try { paths = (await filePathsInDesktop(list)).paths; }
        catch (error) { if (!/not a file on (the )?disk/i.test(error.message)) throw error; }
      }
      await attachmentDrafts.add(key, c.id, list.map((file, i) => paths[i] || file));
    } catch (error) { showToast(error.message, true); }
  }
  async function pasteNative() {
    const before = drafts.get(key) || "", start = textarea.selectionStart, end = textarea.selectionEnd;
    try {
      const data = await readClipboardInDesktop();
      if (data.paths?.length) await attachmentDrafts.add(key, c.id, data.paths);
      else if (data.text) {
        const current = drafts.get(key) || "";
        if (current === before && textarea.isConnected && document.activeElement === textarea &&
            document.execCommand('insertText', false, data.text)) return;
        drafts.set(key, current === before ? before.slice(0, start) + data.text + before.slice(end) : current + data.text);
        redraw();
        if (draftKey(selectedChat, currentAgent()) === key) {
          const input = $("#message-input"); input.focus();
          const caret = current === before ? start + data.text.length : input.value.length;
          input.setSelectionRange(caret, caret);
        }
      }
    } catch (error) { showToast(error.message, true); }
  }
  let textarea = el("textarea", {
    id: "message-input",
    placeholder: t("ui.composer.placeholder", { name: agentName(a) }),
    "aria-label": t("ui.composer.label", { name: agentName(a) }),
    rows: 2,
    value: drafts.get(key) || "",
    oninput: (e) => { drafts.set(key, e.target.value); if (marker) marker.changed(); },
    onkeydown: (e) => {
      if (marker) marker.keydown(e);
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        send();
      }
    },
    onpaste: e => {
      if (!canInput) return;
      if (nativeAttachments) { e.preventDefault(); pasteNative(); }
      else if (!e.clipboardData?.getData('text/plain') && e.clipboardData?.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); }
    },
  });
  const files = () => attachmentDrafts.get(key).map(entry => entry.file.id);
  const marker = (a.taskGate || a.generation) && typeof taskControl === 'function' && taskControl({ el, button, api, toast: showToast, agent: a, chatId: c.id,
    key, input: () => textarea, enabled: canInput, files, refresh });
  async function send() {
    if (!canInput || sending.has(key) || attachmentDrafts.pending(key)) return;
    if (dictation.finishing()) return showToast(t('ui.dictation.finishing'));
    const raw = textarea.value, attachments = files();
    if (!raw.trim() && !attachments.length) return;
    sending.add(key);
    let body, resumeDictation;
    try {
      resumeDictation = dictation.beginSend(textarea);
      const prepared = marker ? await marker.prepare(raw, attachments) : { text: raw.trim(), attachments };
      if (!prepared) return;
      body = prepared.prior ?? prepared;
      redraw();
      if (!prepared.recovered) {
        const result = await api(`/api/chats/${c.id}/agents/${a.id}/input`, "POST", body);
        if (marker) marker.posted(body, result);
      }
      if ((drafts.get(key) || '') === (body.taskIntent ? body.text : raw) &&
          JSON.stringify(files()) === JSON.stringify(body.attachments)) {
        drafts.delete(key);
        attachmentDrafts.clear(key);
      }
      body = null;
      // The send is settled. A slow state snapshot must not hold the next
      // spoken draft or keep the recording queue paused after acceptance.
      if (resumeDictation) scheduleRefresh({ afterSend: true });
      else await refresh();
    } catch (e) {
      if (marker) marker.failed(body, e);
      showToast(e.message, true);
    } finally {
      sending.delete(key);
      redraw();
      resumeDictation?.();
    }
  }
  const fileInput = el("input", { type: "file", multiple: "", hidden: "", onchange: e => addFiles(e.target.files) });
  const attach = button(t("ui.composer.attach"), () => fileInput.click(), "small quiet", "plus");
  attach.disabled = !canInput;
  const attachmentList = el("div", { class: "attachment-list", "aria-label": t("ui.composer.attachments") },
    attachmentDrafts.get(key).map(entry => entry.pending
      ? el("div", { class: "attachment-card pending", role: "status" }, el("span", {}, t("ui.composer.adding", { name: entry.name })),
          button(t("ui.common.remove"), () => attachmentDrafts.remove(key, entry), "small quiet"))
      : attachmentCard(entry.file, c.id, a.id, sending.has(key) ? null : () => attachmentDrafts.remove(key, entry))));
  const composer = el(
    "div",
    { class: "composer-area" },
    el("div", { class: "composer-resize", role: "separator", "aria-orientation": "horizontal", "aria-controls": "message-input", tabindex: 0 }),
    el("div", { class: "composer-tools" }, taskPicker(marker), permissionControl(c, a)),
    el(
      "div",
      { class: "composer" },
      attachmentList,
      textarea,
      marker && marker.feedback,
      el(
        "div",
        { class: "composer-footer" },
        fileInput, attach,
        el(
          "span",
          { class: "composer-destination" },
          c.removing ? t("ui.remove.blocked") : ["busy", "running"].includes(s.status)
            ? t("ui.composer.steer")
            : sending.has(key) ? t("ui.composer.sending") : canInput
              ? t("ui.composer.onlyThisAgent")
              : c.storageFault ? t("ui.composer.checkStorage") : t("ui.composer.startToContinue"),
        ),
        dictation.control(key, () => textarea, canInput && connected),
        el(
          "button",
          {
            type: "button",
            class: "send-button",
            "data-available": canInput && !attachmentDrafts.pending(key),
            "aria-label": t("ui.composer.send"),
            title: t("ui.composer.sendTitle"),
            onmousedown: event => { if (dictation.active()) event.preventDefault(); },
            onclick: send,
            disabled: !canInput || attachmentDrafts.pending(key),
          },
          icon("arrow"),
        ),
      ),
    ),
    el(
      "div",
      { class: "composer-hint" },
      el(
        "span",
        {},
        el("span", { class: "kbd" }, "Ctrl"),
        " + ",
        el("span", { class: "kbd" }, "Enter"),
        t("ui.composer.hint"),
      ),
      el(
        "span",
        {},
        s.sessionId ? t("ui.composer.sessionSaved") : t("ui.composer.contextAfterStart"),
      ),
    ),
  );
  textarea.disabled = Boolean(c.removing || c.storageFault) || !["idle", "busy", "waiting-approval"].includes(s.status);
  textarea.readOnly = sending.has(key);
  session.ondragover = e => {
    if (e.dataTransfer?.types.includes("Files")) { e.preventDefault(); e.dataTransfer.dropEffect = canInput ? "copy" : "none"; session.classList.add("file-dragover"); }
  };
  session.ondragleave = e => { if (!session.contains(e.relatedTarget)) session.classList.remove("file-dragover"); };
  session.ondrop = e => {
    if (e.dataTransfer?.types.includes("Files")) { e.preventDefault(); session.classList.remove("file-dragover"); addFiles(e.dataTransfer.files); }
  };
  composer.bindInput = node => { textarea = node; };
  session.bindSession = node => { session = node; };
  session.append(composer);
  main.append(session);
}
function openDelivery(c) {
  const names = new Map(c.agents.map((agent) => [agent.id, agentName(agent)]));
  const nameOf = (id) => names.get(id) || id;
  const d = el("dialog", {
    class: "delivery-dialog",
    "aria-labelledby": "delivery-title",
  });
  const list = el("div", { class: "dialog-body delivery-list" }, t("ui.delivery.loading"));
  const status = el("p", { class: "delivery-update", role: "status" });
  const controller = new AbortController();
  const originals = new Map();
  function original(sha) {
    if (!originals.has(sha)) {
      const path = `/api/chats/${encodeURIComponent(c.id)}/delivery?body=${encodeURIComponent(sha)}`;
      originals.set(sha, api(path, "GET", undefined, { signal: controller.signal })
        .then(result => result.body).finally(() => originals.delete(sha)));
    }
    return originals.get(sha);
  }
  let timer, busy = false, previous = null;
  const reasons = {
    due: t("ui.delivery.due"), busy: t("ui.delivery.busy"), offered: t("ui.delivery.offered"),
    markPending: t("ui.delivery.markPending"),
    refusalPending: t("ui.delivery.refusalPending"),
    mailboxDamaged: t("ui.delivery.mailboxDamaged"),
    pickupFailed: t("ui.delivery.pickupFailed"),
    formatFailed: t("ui.delivery.formatFailed"),
    providerPending: t("ui.delivery.providerPending"),
    unknown: t("ui.delivery.unknown"),
    rejected: t("ui.delivery.rejected"),
    retryWaiting: t("ui.delivery.retryWaiting"),
    stopped: t("ui.delivery.stopped"),
    external: t("ui.delivery.external"),
    superseded: t("ui.delivery.superseded"), withdrawn: t("ui.delivery.withdrawn"), "before-join": t("ui.delivery.beforeJoin"),
    inline: t("ui.delivery.inline"), read: t("ui.delivery.read"), ack: t("ui.delivery.ack"),
  };
  const refreshButton = button(t("ui.common.refresh"), () => update(), "small", "refresh");
  d.append(
    el("div", { class: "dialog-head" },
      el("div", {},
        el("h2", { id: "delivery-title" }, t("ui.delivery.title")),
        el("p", {}, t("ui.delivery.subtitle")),
      ),
      button(t("ui.common.close"), () => d.close(), "quiet", "close"),
    ),
    list,
    el("div", { class: "dialog-footer" }, status, refreshButton),
  );
  document.body.append(d);
  d.addEventListener("close", () => {
    clearTimeout(timer);
    deliveryRefresh = null;
    controller.abort();
    d.remove();
  }, { once: true });
  d.showModal();
  deliveryRefresh = chatId => {
    if (chatId && chatId !== c.id) return;
    if (!busy) { clearTimeout(timer); timer = setTimeout(update, 300); }
  };

  async function retry(request) {
    try { await api('/api/chats/'+encodeURIComponent(c.id)+'/delivery','POST',request); }
    catch (error) { showToast(error.message,true); }
    await update();
  }

  async function update() {
    if (busy || !d.open) return;
    clearTimeout(timer);
    busy = true;
    refreshButton.disabled = true;
    try {
      const data = await api(`/api/chats/${encodeURIComponent(c.id)}/delivery`, "GET", undefined, { signal: controller.signal });
      if (!d.open) return;
      const fingerprint = JSON.stringify(data);
      if (fingerprint !== previous) {
        previous = fingerprint;
        const top = list.scrollTop;
        for (const person of data.participants ?? []) {
          // A participant of this chat named by the program keeps the window's name; the shared chat's roster holds
          // the stored one. Guests and names the owner gave are shown as the roster has them.
          const own = (state.chats.find((x) => x.id === c.id) ?? c).agents.find((agent) => agent.id === person.id);
          if (own?.defaultName === true) names.set(person.id, agentName(own));
          else if (person.name) names.set(person.id, person.name);
        }
        const failures = (data.pickupFailures ?? []).map(failure =>
          el("div", { class: "form-error delivery-paused" },
            el("span", { role: "alert" },
              t("notices.delivery.offerWrite", { agent: nameOf(failure.agentId), code: failure.code })),
            button(t("ui.delivery.resume"), () => retry(failure.retry), "small", "refresh")));
        const cards = [...data.messages].reverse().map((message) => {
          const types = { question: t("ui.delivery.type.question"), answer: t("ui.delivery.type.answer"), note: t("ui.delivery.type.note"), status: t("ui.delivery.type.status"), "review-request": t("ui.delivery.type.reviewRequest"), review: t("ui.delivery.type.review"), summary: t("ui.delivery.type.summary") };
          return el("article", { class: "delivery-message" },
            el("div", { class: "delivery-message-heading" },
              el("strong", {}, nameOf(message.from)),
              el("span", { class: "badge" }, types[message.type] || message.type),
              el("time", {}, t("ui.delivery.published", { at: formatDateTime(message.at) })),
              messageActions(message.text, { markdown: true, fullText: message.truncated ? () => original(message.bodySha) : null }),
            ),
            el("div", { class: "delivery-recipients" },
              message.recipients.map((recipient) => el("span", {
                class: `delivery-recipient ${["received", "skipped"].includes(recipient.status) ? recipient.status : "pending"}`,
                title: recipient.at ? formatDateTime(recipient.at) : "",
              }, `${nameOf(recipient.id)} · ${reasons[recipient.reason] || (recipient.status === "received" ? t("ui.delivery.inline") : recipient.status === "skipped" ? t("ui.delivery.skipped") : t("ui.delivery.due"))}`,
              recipient.inputId ? el("code",{},recipient.inputId) : null,
              recipient.lookupPending ? el("span",{},t("ui.delivery.lookupPending")) : null,
              recipient.waiting ? el("span",{},t("ui.delivery.waiting")) :
                recipient.reason === "unknown" && !recipient.lookupPending ? el("span",{},t("ui.delivery.verify")) : null,
              recipient.retry ? button(recipient.retry.check ? t('ui.delivery.check') : t('ui.delivery.retry'),
                () => retry(recipient.retry), 'small quiet') : null)),
            ),
            el("div", { class: "delivery-text" }, messageText(message.text, { chatId: c.id, agentId: message.from }, true)),
            message.truncated ? el("p", { class: "help" }, t("ui.delivery.truncated")) : null,
            el("div", { class: "delivery-message-footer" },
              el("span", {}, t("ui.delivery.thread", { thread: message.thread })),
              message.task && button(message.task.title, () => openTasks(c, { initial: message.task.id }), "small quiet"),
              message.needsReply ? el("span", {}, t("ui.delivery.needsReply")) : null,
              message.urgent ? el("span", {}, t("ui.delivery.urgent")) : null,
            ),
          );
        });
        list.replaceChildren(...failures, ...(cards.length ? cards : [el("p", { class: "help" }, t("ui.delivery.empty"))]));
        list.scrollTop = top;
      }
      status.textContent = t("ui.delivery.shown", { shown: data.messages.length, total: data.total });
      status.classList.remove("error");
    } catch (error) {
      if (!controller.signal.aborted) {
        status.textContent = t("ui.delivery.refreshFailed", { error: error.message });
        status.classList.add("error");
      }
    } finally {
      busy = false;
      refreshButton.disabled = false;
      if (d.open) timer = setTimeout(update, 30000);
    }
  }
  update();
}

function clearTurnFocus() {
  turnFocus?.controller.abort();
  turnFocus = null;
}
function followTranscript(log) {
  // A growing answer must not scroll a pressed action away from the pointer.
  return log.scrollHeight - log.clientHeight - log.scrollTop < 90 &&
    !document.activeElement?.matches(".message-actions button:active");
}
function updateThinking(log = $("#transcript"), follow = true) {
  if (!log) return;
  const row = log.lastElementChild;
  const visible = row?.classList.contains("model-thinking");
  const show = connected && !turnFocus && streamChat === selectedChat && log.dataset.chat === selectedChat &&
    log.dataset.activityAgent === selectedAgent && thinkingAgents.has(selectedAgent);
  if (!show) {
    if (visible) row.remove();
    return;
  }
  if (visible) return;
  const bottom = follow && followTranscript(log);
  const dots = el("span", { "aria-hidden": "true" }, "...");
  log.append(el("div", { class: "model-thinking", role: "status" }, t("ui.transcript.thinking"), dots));
  if (bottom) log.scrollTop = log.scrollHeight;
}
function renderMessages(entries, log, c, a) {
  // History appends events. Match the first immutable event of a message
  // by identity so a replay or a different agent cannot reuse stale actions.
  const language = currentLanguage(), author = agentName(a);
  let cursor = entries.firstElementChild;
  for (const event of groupEvents(log)) {
    const row = cursor;
    cursor = row?.nextElementSibling;
    const old = row?.messageState;
    if (old && old.first === event.first && old.language === language && old.author === author &&
        old.provider === a.provider && old.type === event.type) {
      if (old.text === event.text) continue;
      if (event.type === "assistant" && old.text && event.text) {
        row.querySelector(".message-text").replaceChildren(messageText(event.text, { chatId: c.id, agentId: a.id }, true));
        row.querySelector(".message-actions").updateText(event.text);
        old.text = event.text;
        continue;
      }
    }
    const rendered = renderEvent(event, a);
    if (event.first && rendered.matches("article.message"))
      rendered.messageState = { first: event.first, type: event.type, text: event.text, author, provider: a.provider, language };
    if (row) row.replaceWith(rendered);
    else entries.append(rendered);
  }
  // Discard stale rows and the previous questions/approvals after the messages.
  while (cursor) {
    const row = cursor;
    cursor = row.nextElementSibling;
    row.remove();
  }
}
function fillTranscript(transcript, c, a) {
  const entries = transcript.firstElementChild;
  if (turnFocus) {
    if (turnFocus.chatId === c.id && turnFocus.agentId === a.id && turnFocus.generation === a.generation) {
      updateThinking(transcript, false);
      if (entries.firstElementChild !== turnFocus.node) entries.replaceChildren(turnFocus.node);
      return;
    }
    clearTurnFocus();
  }
  const s = agentState(a, c);
  const log = events.filter((e) => e.agentId === a.id && e.chatId === c.id);
  if (!log.length)
    entries.replaceChildren(
      el(
        "div",
        { class: "session-empty" },
        avatar(a),
        el(
          "h3",
          {},
          (s.sessionId ? t("ui.session.readyToContinue", { name: agentName(a) }) : t("ui.session.waitingStart", { name: agentName(a) })),
        ),
        el(
          "p",
          {},
          s.sessionId
            ? t("ui.session.savedHistory")
            : t("ui.session.emptyText"),
        ),
        a.prompt ? el("div", { class: "role-preview" }, a.prompt) : null,
        historyReady === c.id && c.state === "stopped" && !c.removing ? chatRun.emptyStart() : null,
      ),
    );
  else renderMessages(entries, log, c, a);
  if (s.historyProblem)
    entries.append(renderEvent({ type: "error", text: s.historyProblem }, a));
  if (s.error)
    entries.append(renderEvent({ type: "error", text: s.error }, a));
  for (const request of s.questions || [])
    entries.append(questions.render(request, c.id, a.id));
  for (const approval of s.approvals || [])
    entries.append(renderApproval(approval, c, a));
  // A live edge can now target this pane without looking up chats or sorting the team.
  transcript.dataset.chat = c.id;
  transcript.dataset.activityAgent = c.state === "running" && !c.storageFault && !a.stopUnconfirmed &&
    !a.awaitingAnswer && !a.questions?.length && !a.approvals?.length ? a.id : "";
  // The caller restores scroll once, after all expanded cards have been restored.
  updateThinking(transcript, false);
}
function renderTranscript() {
  const transcript = $("#transcript"),
    c = chat(),
    a = currentAgent();
  if (!transcript || !c || !a) return;
  if (turnFocus && transcript.contains(turnFocus.node)) return;
  const bottom = followTranscript(transcript);
  const top = transcript.scrollTop;
  const expanded = new Set(
    [...transcript.querySelectorAll("details[open][data-item]")].map(
      (node) => node.dataset.item,
    ),
  );
  const focus = document.activeElement;
  fillTranscript(transcript, c, a);
  chatRun.transcriptMounted(focus);
  questions.restore(focus);
  for (const node of transcript.querySelectorAll("details[data-item]"))
    if (expanded.has(node.dataset.item)) node.open = true;
  transcript.scrollTop = bottom ? transcript.scrollHeight : top;
}
function groupEvents(log) {
  const out = [];
  const items = new Map();
  let turn = 0;
  for (const e of log) {
    const d = e.data || {};
    if (e.type === "turn-started" || (e.type === "session" && d.origin))
      turn = e.seq;
    if (e.type === "text" || e.type === "tool") {
      const key = `${turn}/${e.type}/${d.itemId}`;
      let item = items.get(key);
      if (!item) {
        item = {
          ...e,
          ...d,
          first: e,
          key,
          type:
            e.type === "text"
              ? d.channel === "reasoning"
                ? "reasoning"
                : "assistant"
              : "tool",
          text: "",
        };
        items.set(key, item);
        out.push(item);
      }
      if (e.type === "text") {
        if (d.done) {
          item.text = d.text || "";
          item.done = true;
        } else if (!item.done) item.text += d.delta || "";
      } else Object.assign(item, d, { text: tStored(d.outputI18n, d.output || "") });
    } else if (e.type === "input") {
      out.push({ ...e, ...d, type: "input", first: e });
    } else if (e.type === "notice") {
      out.push({ ...e, ...d, type: d.level === "error" ? "error" : "system", text: tStored(d.i18n, d.text), first: e });
    } else if (e.type === "turn-completed" && d.outcome !== "ok") {
      out.push({
        ...e,
        type: d.outcome === "failed" ? "error" : "system",
        first: e,
        text: tStored(d.errorI18n, d.error) || t("ui.transcript.turnInterrupted"),
      });
    }
  }
  return out;
}
function renderEvent(e, a) {
  const text =
    e.text ??
    (typeof e.data === "string"
      ? e.data
      : JSON.stringify(e.data ?? {}, null, 2));
  if (["tool", "reasoning"].includes(e.type))
    return el(
      "details",
      { class: "tool-event", "data-item": e.key || "" },
      el(
        "summary",
        {},
        e.type === "reasoning"
          ? t("ui.transcript.reasoning")
          : `${e.title || e.name || t("ui.transcript.action")}${e.status === "started" ? t("ui.transcript.running") : e.status === "failed" ? t("ui.transcript.failed") : ""}`,
      ),
      el("pre", {}, text),
    );
  if (["status", "system"].includes(e.type))
    return el(
      "div",
      { class: "message system" },
      dot(e.status),
      el("span", { class: e.code === 'question-result' ? 'question-result' : '' }, text),
    );
  const isUser = e.type === "user" || e.type === "input";
  const inputAuthor =
    e.source === "chat"
      ? t("ui.transcript.sharedChat")
      : e.source === "system"
        ? t("ui.transcript.system")
        : t("ui.transcript.you");
  const author = isUser ? { name: inputAuthor, provider: "user" } : a;
  return el(
    "article",
    {
      class: `message ${isUser ? "user" : e.type === "error" ? "error" : "assistant"}`,
    },
    avatar(author),
    el(
      "div",
      { class: "message-body" },
      el(
        "div",
        { class: "message-meta" },
        el(
          "strong",
          {},
          isUser ? inputAuthor : e.type === "error" ? t("ui.status.error") : agentName(a),
        ),
        e.at
          ? el(
              "time",
              {},
              formatDateTime(e.at, {
                hour: "2-digit",
                minute: "2-digit",
              }),
            )
          : null,
        messageActions(text, { markdown: e.type === "assistant", attachments: e.attachments }),
      ),
      text || !e.attachments?.length ? el("div", { class: "message-text" },
        messageText(text, { chatId: chat()?.id, agentId: a.id }, e.type === "assistant")) : null,
      e.attachments?.length ? el("div", { class: "attachment-list" }, e.attachments.map(file => attachmentCard(file, chat()?.id, a.id))) : null,
    ),
  );
}
function renderApproval(request, c, a) {
  return el(
    "div",
    { class: "approval-card" },
    el("strong", {}, t("ui.approval.title")),
    el("p", {}, request.title || request.tool || t("ui.approval.action")),
    el(
      "p",
      {},
      request.detail ||
        request.description ||
        JSON.stringify(request.input || request.data || {}, null, 2),
    ),
    el(
      "div",
      { class: "approval-actions" },
      button(
        t("ui.approval.allow"),
        () =>
          act(`/api/chats/${c.id}/agents/${a.id}/decision`, {
            id: request.approvalId || request.id,
            decision: "allow",
          }),
        "primary small",
      ),
      button(
        t("ui.approval.deny"),
        () =>
          act(`/api/chats/${c.id}/agents/${a.id}/decision`, {
            id: request.approvalId || request.id,
            decision: "deny",
          }),
        "small",
      ),
    ),
  );
}
function field(label, input, help) {
  const id = input.id || `field-${crypto.randomUUID()}`;
  input.id = id;
  return el(
    "div",
    { class: "field" },
    el("label", { for: id }, label),
    input,
    help ? el("small", { class: "help" }, help) : null,
  );
}
function dialog(
  title,
  description,
  body,
  onSave,
  saveLabel = t("ui.common.save"),
  note = "",
  { nested = false, refreshAfterSave = true } = {},
) {
  const d = nested ? el("dialog", { class: "folders-dialog" }) : $("#editor-dialog");
  const dialogId = nested ? `dialog-${crypto.randomUUID()}` : "dialog";
  d.setAttribute("aria-labelledby", `${dialogId}-title`);
  if (nested) {
    document.body.append(d);
    d.addEventListener("close", () => d.remove(), { once: true });
  }
  delete d.dataset.theme; // The shared dialog may have previewed a different palette.
  d.replaceChildren();
  const error = el("div", { id: `${dialogId}-form-error`, class: "form-error", role: "alert", hidden: "" });
  let invalidField;
  let previousDescription;
  function clearError() {
    if (invalidField) {
      invalidField.removeAttribute("aria-invalid");
      if (previousDescription === null) invalidField.removeAttribute("aria-describedby");
      else invalidField.setAttribute("aria-describedby", previousDescription);
      invalidField = null;
    }
    error.hidden = true;
  }
  const scrollBody = el("div", { class: "dialog-body", oninput: (e) => {
    if (e.target === invalidField) clearError();
  }, onchange: (e) => {
    if (e.target === invalidField) clearError();
  } }, error, body);
  const save = button(
    saveLabel,
    async () => {
      if (modalBusy) return;
      modalBusy = true;
      save.disabled = true;
      clearError();
      try {
        // DOM order matches the visible order, including dynamically added agents.
        const first = [...body.querySelectorAll("[data-required-message]")]
          .find(input => !input.disabled && !input.value.trim());
        if (first) throw Object.assign(new Error(first.dataset.requiredMessage), { field: first });
        await onSave();
        d.close();
        if (refreshAfterSave) await refresh();
      } catch (e) {
        error.textContent = e.message;
        error.hidden = false;
        if (e.field?.isConnected) {
          invalidField = e.field;
          previousDescription = invalidField.getAttribute("aria-describedby");
          invalidField.setAttribute("aria-invalid", "true");
          invalidField.setAttribute("aria-describedby", [previousDescription, error.id].filter(Boolean).join(" "));
          const group = invalidField.closest(".path-field-row, .field, .sound-controls") || invalidField;
          group.after(error);
          invalidField.focus({ preventScroll: true });
          group.scrollIntoView({ block: "center", behavior: "instant" });
          error.scrollIntoView({ block: "nearest", behavior: "instant" });
        } else {
          scrollBody.prepend(error);
          error.scrollIntoView({ block: "center", behavior: "instant" });
        }
      } finally {
        modalBusy = false;
        save.disabled = false;
      }
    },
    "primary",
  );
  d.append(
    el(
      "div",
      { class: "dialog-head" },
      el(
        "div",
        {},
        el("h2", { id: `${dialogId}-title` }, title),
        el("p", {}, description),
      ),
      el(
        "button",
        {
          type: "button",
          class: "icon-button",
          "aria-label": t("ui.common.close"),
          onclick: () => d.close(),
        },
        icon("close"),
      ),
    ),
    scrollBody,
    el(
      "div",
      { class: "dialog-footer" },
      el("p", { class: "dialog-note" }, note),
      el(
        "div",
        {},
        button(t("ui.common.cancel"), () => d.close()),
        save,
      ),
    ),
  );
  if (!d.open) d.showModal();
  return d;
}
function removeEntry(kind, entry) {
  cancelProjectOpen();
  const project = kind === 'projects';
  const chats = (project ? projectChats(entry) : [entry]).map(c =>
    ({ id: c.id, name: c.name, teamRevision: c.teamRevision ?? 0 }));
  const confirm = dialog(t(project ? 'ui.remove.projectTitle' : 'ui.remove.chatTitle', { name: entry.name }),
    project ? t('ui.remove.count', { count: chats.length }) : projectTitle(state.projects.find(p => p.id === entry.projectId)),
    el('div', { class: 'remove-info' },
      chats.length ? el('p', {}, t('ui.remove.text')) : null,
      el('p', { class: 'help' }, t('ui.remove.kept'))),
    async () => {
      await api(`/api/${kind}/${entry.id}/delete`, 'POST', { name: entry.name, chats });
    }, t('ui.remove.confirm'));
  confirm.querySelector('.dialog-footer .primary').classList.add('confirm-delete');
  confirm.querySelector('.dialog-footer button').focus();
}

function renderRemovals() {
  let bar = $('#removal-status');
  if (!state.removals?.length) { bar?.remove(); return; }
  const key = JSON.stringify([currentLanguage(), state.removals]);
  if (bar?.dataset.snapshot === key) return;
  if (!bar) {
    bar = el('div', { id: 'removal-status', role: 'status' });
    document.body.prepend(bar);
  }
  bar.dataset.snapshot = key;
  bar.replaceChildren();
  for (const job of state.removals) {
    const { id, stage, name, chatId, chatName, removed, total, unconfirmed, folder, reason } = job;
    const args = { name, chat: chatName || name, count: removed.length, total, reason };
    const waiting = stage === 'waiting', busy = waiting || stage === 'saving';
    const message = waiting ? t('ui.remove.waiting', args) : stage === 'saving' ? t('ui.remove.saving', args)
      : stage === 'failed' ? t('ui.remove.failed', args) : stage === 'cancelled' ? t('ui.remove.cancelled', args)
      : t('ui.remove.done', args);
    const row = el('div', { class: 'removal-status-row' }, el('span', {}, message));
    if (waiting) {
      if (chatId !== selectedChat) row.append(button(t('ui.remove.open'), () => openChat(chatId), 'small'));
      row.append(button(t('ui.remove.cancel'), () => act('/api/removals/' + id + '/cancel'), 'small'));
    }
    if (!busy) {
      if (unconfirmed.length) row.append(el('strong', {}, t('ui.remove.unconfirmed', {
        list: unconfirmed.map(u => u.chat + ' / ' + u.agent + ' (' + u.provider + ')').join(', ') })));
      if (folder) row.append(button(t('ui.remove.savedFiles'),
        () => showFileLink({ target: folder, label: t('ui.remove.savedFiles') }), 'small', 'folder'));
      row.append(button(t('ui.common.close'), () => act('/api/removals/' + id + '/dismiss'), 'small quiet'));
    }
    bar.append(row);
  }
}
function editProject(p) {
  if (p?.kind === 'control') return showToast(t('ui.project.controlManaged'));
  const rootsLocked = p && state.chats.some(c => c.projectId === p.id && c.state !== 'stopped');
  const name = el("input", {
    value: p?.name || "",
    placeholder: t("ui.projectForm.namePlaceholder"),
    maxlength: 120,
    "data-required-message": t("ui.projectForm.nameRequired"),
  });
  const pathBox = el("div");
  const pickerError = el("p", { class: "form-error", role: "alert", hidden: true });
  const pickerButtons = new Set();
  let selectingFolder = false;
  function pathRow(value = "") {
    const input = el("input", {
      value,
      placeholder: "P:\\Projects\\my-project",
      "aria-label": t("ui.projectForm.pathLabel"),
    });
    const choose = button(t("ui.common.choose"), async () => {
      if (selectingFolder) return;
      selectingFolder = true;
      for (const b of pickerButtons) b.disabled = true;
      choose.textContent = t("ui.common.choosing");
      pickerError.hidden = true;
      try {
        const r = window.__agentsChatFolders && window.chrome?.webview
          ? await pickFolderInDesktop(input.value)
          : await api("/api/pick-folder", "POST", {});
        if (r.path && input.isConnected) input.value = r.path;
      } catch (e) {
        pickerError.textContent = e.message;
        pickerError.hidden = false;
      } finally {
        selectingFolder = false;
        for (const b of pickerButtons) b.disabled = false;
        choose.textContent = t("ui.common.choose");
        if (choose.isConnected) choose.focus();
      }
    });
    pickerButtons.add(choose);
    choose.disabled = selectingFolder;
    const row = el(
      "div",
      { class: "path-field-row" },
      input,
      choose,
      el(
        "button",
        {
          type: "button",
          class: "icon-button",
          "aria-label": t("ui.projectForm.removeFolder"),
          onclick: () => {
            if (pathBox.children.length > 1) { row.remove(); pickerButtons.delete(choose); }
            else input.value = "";
          },
        },
        icon("close"),
      ),
    );
    pathBox.append(row);
  }
  for (const path of p?.paths || [""]) pathRow(path);
  if (rootsLocked) for (const input of pathBox.querySelectorAll('input, button')) input.disabled = true;
  const addFolder = button(t('ui.common.addFolder'), () => pathRow(), 'quiet', 'plus');
  addFolder.disabled = Boolean(rootsLocked);
  const body = el(
    "div",
    {},
    field(t("ui.projectForm.name"), name),
    el(
      "div",
      { class: "field" },
      el("span", {}, t("ui.projectForm.folders")),
      pathBox,
      pickerError,
      addFolder,
      el(
        "small",
        { class: "help" },
        rootsLocked ? t('ui.projectForm.rootsLocked') : t("ui.projectForm.rootsHelp"),
      ),
    ),
  );
  if (p) {
    const remove = button(t('ui.projectForm.remove'), () => removeEntry('projects', p), 'danger', 'trash');
    body.append(remove);
  }
  dialog(
    p ? t("ui.project.settings") : t("ui.projectForm.new"),
    t("ui.projectForm.subtitle"),
    body,
    async () => {
      const paths = [...pathBox.querySelectorAll("input")]
        .map((x) => x.value.trim())
        .filter(Boolean);
      if (!paths.length)
        throw Object.assign(new Error(t("ui.projectForm.needFolder")), { field: pathBox.querySelector("input") });
      const r = await api("/api/projects", "POST", {
        ...(p ? { id: p.id } : {}),
        name: name.value.trim(),
        paths,
      });
      selectedProject = r.project?.id || r.id || p?.id;
      selectedChat = null;
      remember();
    },
    t("ui.projectForm.save"),
  );
}
function providerOptions() {
  return state.providers.filter((p) => p.available);
}
function initialModel(provider) {
  const models = provider?.models ?? [];
  return (provider?.id === 'opencode' ? models.find(m => m.free) : models[0])?.id ?? "";
}
function editAgentFolders(member, project, onApply, session) {
  // Work on a draft: Cancel/Escape must not change the team behind this dialog.
  let paths = [...(member.paths ?? project.paths)];
  let picking = false;
  const inherited = el("input", { type: "checkbox", checked: member.paths == null, onchange: draw });
  const rows = el("div");
  const pickerError = el("p", { class: "form-error", role: "alert", hidden: "" });
  const add = button(t("ui.common.addFolder"), () => { paths.push(""); draw(); rows.lastElementChild.querySelector("input").focus(); }, "quiet", "plus");
  function draw() {
    rows.replaceChildren();
    const shown = inherited.checked ? project.paths : paths;
    const disabled = inherited.checked || picking;
    inherited.disabled = picking;
    add.disabled = disabled;
    shown.forEach((value, index) => {
      const input = el("input", { value, placeholder: t("ui.folders.pathPlaceholder"), disabled,
        "aria-label": index === 0 ? t("ui.folders.workingLabel") : t("ui.folders.extraLabel", { number: index }),
        "data-required-message": t("ui.folders.required"),
        oninput: e => { paths[index] = e.target.value; } });
      const choose = button(t("ui.common.choose"), async () => {
        if (picking) return;
        picking = true; pickerError.hidden = true; draw();
        try {
          const result = window.__agentsChatFolders && window.chrome?.webview
            ? await pickFolderInDesktop(paths[index]) : await api("/api/pick-folder", "POST", {});
          if (result.path) paths[index] = result.path;
        } catch (error) { pickerError.textContent = error.message; pickerError.hidden = false; }
        finally { picking = false; draw(); }
      });
      choose.disabled = disabled;
      const remove = button("", () => { if (paths.length > 1) paths.splice(index, 1); else paths[0] = ""; draw(); }, "icon-button", "close");
      remove.setAttribute("aria-label", t("ui.folders.remove", { number: index + 1 })); remove.disabled = disabled;
      const first = index > 0 ? button(t("ui.folders.makeWorking"), () => { paths.unshift(...paths.splice(index, 1)); draw(); }, "quiet") : null;
      if (first) first.disabled = disabled;
      rows.append(el("div", { class: "field" },
        el("div", { class: "folder-row-label" }, index === 0 ? t("ui.folders.working") : t("ui.folders.extra"), first),
        el("div", { class: "path-field-row" }, input, choose, remove)));
    });
  }
  draw();
  dialog(t("ui.folders.title", { name: agentName(member) || t("ui.folders.someone") }),
    t("ui.folders.subtitle"),
    el("div", {}, el("label", { class: "inherit-folders" }, inherited, t("ui.folders.inherit")),
      session?.cwd ? el("p", { class: "help saved-agent-folder" }, t("ui.folders.savedSession"), el("code", {}, session.cwd)) : null,
      rows, pickerError, add),
    async () => {
      if (picking) throw new Error(t("ui.folders.finishPicking"));
      onApply(inherited.checked ? null : paths.map(p => p.trim()));
    }, t("ui.common.apply"),
    session ? t("ui.folders.noteSession") : t("ui.folders.noteNew"),
    { nested: true, refreshAfterSave: false });
}
async function openInvitation(c) {
  const name = el("input", { placeholder: t("ui.invite.namePlaceholder"), maxlength: 80,
    "aria-label": t("ui.invite.nameLabel") });
  const error = el("p", { class: "form-error", role: "alert", hidden: true });
  const instruction = el("textarea", { class: "guest-instruction", readOnly: true, hidden: true,
    "aria-label": t("ui.invite.instructionLabel") });
  const copy = button(t("ui.invite.copy"), async () => {
    try { await navigator.clipboard.writeText(instruction.value); showToast(t("ui.invite.copied")); }
    catch { instruction.focus(); instruction.select(); showToast(t("ui.invite.copyManually")); }
  }, "", "copy");
  copy.hidden = true;
  name.addEventListener("input", () => { instruction.hidden = copy.hidden = error.hidden = true; error.textContent = ""; });
  const generate = button(t("ui.invite.generate"), async () => {
    if (!name.value.trim()) { error.hidden = false; error.textContent = t("ui.invite.nameRequired"); name.focus(); return; }
    generate.disabled = true;
    const requestedName = name.value.trim();
    try {
      const invitation = await api(`/api/chats/${c.id}/invitation`, "POST", { name: requestedName });
      if (name.value.trim() !== requestedName) return;
      instruction.value = invitation.text;
      instruction.hidden = copy.hidden = false; error.textContent = ""; error.hidden = true;
    } catch (e) { error.hidden = false; error.textContent = e.message; }
    finally { generate.disabled = false; }
  }, "primary");
  const list = el("div", { class: "guest-list", "aria-live": "polite" });
  const labels = { off: t("ui.invite.subscription.off"), manual: t("ui.invite.subscription.manual"), "external-wait": t("ui.invite.subscription.externalWait"), watching: t("ui.invite.subscription.watching") };
  async function reload() {
    const { guests } = await api(`/api/chats/${c.id}/external?unread=0`);
    list.replaceChildren(el("h3", {}, t("ui.invite.guests")));
    if (!guests.length) list.append(el("p", {}, t("ui.invite.noGuests")));
    for (const guest of guests) {
      const row = el("div", { class: "guest-row" },
        el("strong", { title: t("ui.invite.address", { id: guest.id }) }, guest.name || guest.id),
        el("p", {}, `${guest.harness || t("ui.invite.noHarness")} · ${labels[guest.subscription] || guest.subscription}`),
        el("p", {}, t("ui.invite.lastActivity", { at: guest.lastActivity ? formatDateTime(guest.lastActivity) : t("ui.invite.unknown") })));
      if (guest.subscription !== "off") {
        const disconnect = button(t("ui.invite.disconnect"), async () => {
          disconnect.disabled = true;
          try { await api(`/api/chats/${c.id}/external/${guest.id}/disconnect`, "POST", {}); await reload(); }
          catch (e) { showToast(e.message, true); disconnect.disabled = false; }
        }, "small");
        row.append(disconnect);
      }
      list.append(row);
    }
  }
  const body = el("div", {},
    el("p", {}, t("ui.invite.intro")),
    field(t("ui.invite.nameField"), name, t("ui.invite.nameHelp")), error, generate,
    c.state === "stopped" ? el("p", { class: "help" }, t("ui.invite.teamStopped")) : null,
    instruction, copy, list,
    button(t("ui.common.refreshList"), () => reload().catch(e => showToast(e.message, true)), "quiet"));
  dialog(t("ui.chat.inviteExternal"), c.name, body, async () => {}, t("ui.common.done"),
    t("ui.invite.note"));
  name.focus();
  try { await reload(); } catch (e) { showToast(e.message, true); }
}
function editChatSettings(c) {
  let baseline = normalizeAppearance(state.appearance), savedName = c.name, resetRequested = false;
  let theme = baseline.theme, paletteChosen = false;
  const name = el('input', { value: c.name, maxlength: 120, 'aria-label': t('ui.chatSettings.name'), 'data-required-message': t('ui.chatSettings.nameRequired') });
  const family = el('select', { 'aria-label': t('ui.appearance.fontFamily') },
    [...new Set([...FONT_OPTIONS, baseline.fontFamily])].map(font => el('option', { value: font }, font === 'default' ? t('ui.appearance.defaultFont') : font)));
  const size = el('input', { type: 'number', min: FONT_MIN, max: FONT_MAX, step: 1, 'aria-label': t('ui.appearance.fontSize'), class: 'appearance-size' });
  const slider = el('input', { type: 'range', min: FONT_MIN, max: FONT_MAX, step: 1, 'aria-label': t('ui.appearance.fontSizeSlider') });
  const color = el('input', { type: 'color', 'aria-label': t('ui.appearance.background'), class: 'appearance-color' });
  const hex = el('input', { maxlength: 7, 'aria-label': t('ui.appearance.backgroundHex'), class: 'appearance-hex', spellcheck: 'false' });
  const textColor = el('input', { type: 'color', 'aria-label': t('ui.appearance.text'), class: 'appearance-color' });
  const textHex = el('input', { maxlength: 7, 'aria-label': t('ui.appearance.textHex'), class: 'appearance-hex', spellcheck: 'false' });
  const textAuto = el('input', { type: 'checkbox', 'aria-label': t('ui.appearance.textAuto') });
  const contrastHint = el('p', { class: 'appearance-contrast', hidden: true, 'aria-live': 'polite' },
    t('ui.appearance.lowContrast'));
  const presets = el('div', { class: 'appearance-presets', role: 'radiogroup', 'aria-label': t('ui.appearance.presets') });
  const preview = el('div', { class: 'appearance-preview', 'aria-label': t('ui.appearance.preview') },
    el('div', { class: 'message' }, avatar({ name: t('ui.appearance.sampleAgent') }), el('div', { class: 'message-body' },
      el('div', { class: 'message-meta' }, el('strong', {}, t('ui.appearance.sampleAgent')), el('time', {}, '12:30')),
      el('div', { class: 'message-text' }, tNodes('ui.appearance.sampleText', { web: el('span', { class: 'message-link web-link' }, icon('external'), t('ui.appearance.sampleWeb')), file: el('span', { class: 'message-link file-link' }, icon('folder'), t('ui.appearance.sampleFile')) })))),
    el('div', { class: 'message user' }, el('div', { class: 'message-body' }, el('div', { class: 'message-text' }, t('ui.appearance.sampleUser')))),
    el('details', { class: 'tool-event' }, el('summary', {}, t('ui.appearance.sampleTool')), el('pre', {}, 'README.md  —  OK')),
    el('div', { class: 'composer' }, el('textarea', { readOnly: true, rows: 1, 'aria-label': t('ui.appearance.sampleComposer'), placeholder: t('ui.appearance.samplePlaceholder') })));
  const readDraft = () => ({ theme, fontFamily: family.value, fontSize: Number(size.value), backgroundColor: hex.value.toLowerCase(), textColor: textAuto.checked ? 'auto' : textHex.value.toLowerCase() });
  const draw = () => {
    const draft = normalizeAppearance(readDraft());
    for (const b of presets.children) {
      const selected = b.dataset.themeId === theme;
      b.setAttribute('aria-checked', String(selected));
      b.tabIndex = selected ? 0 : -1;
    }
    const settings = preview.closest('dialog');
    if (settings) applyTheme(settings, theme);
    applyTheme(preview, theme);
    const custom = applyAppearance(preview, draft);
    const palette = themeById(theme).colors;
    const ink = custom?.ink ?? (textAuto.checked ? palette.ink : draft.textColor);
    if (textAuto.checked) textColor.value = textHex.value = ink;
    const surfaces = custom ? [custom.background, custom.surface] : [palette.bg, palette.field, palette.bubble];
    contrastHint.hidden = surfaces.every(surface => contrast(ink, surface) >= 4.5);
  };
  function setDraft(value) {
    theme = value.theme;
    family.value = value.fontFamily; size.value = slider.value = value.fontSize;
    color.value = hex.value = value.backgroundColor;
    textAuto.checked = value.textColor === 'auto';
    if (!textAuto.checked) textColor.value = textHex.value = value.textColor;
    draw();
  }
  const clampSize = () => {
    const value = size.value === '' ? DEFAULT_APPEARANCE.fontSize : Number(size.value);
    size.value = slider.value = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(Number.isFinite(value) ? value : DEFAULT_APPEARANCE.fontSize)));
    draw();
  };
  size.oninput = () => { if (size.validity.valid && size.value !== '') { slider.value = size.value; draw(); } };
  size.onblur = clampSize;
  slider.oninput = () => { size.value = slider.value; draw(); };
  family.onchange = draw;
  color.oninput = () => { hex.value = color.value; draw(); };
  hex.oninput = () => { if (/^#[0-9a-f]{6}$/i.test(hex.value)) { color.value = hex.value; draw(); } };
  textColor.oninput = () => { textAuto.checked = false; textHex.value = textColor.value; draw(); };
  textHex.oninput = () => { textAuto.checked = false; if (/^#[0-9a-f]{6}$/i.test(textHex.value)) { textColor.value = textHex.value; draw(); } };
  textAuto.onchange = draw;
  for (const preset of COLOR_PRESETS) {
    const label = t(preset.nameKey);
    const miniature = el('span', { class: 'theme-mini', 'aria-hidden': 'true' },
      el('span', { class: 'mini-nav' }), el('span', { class: 'mini-chat' }), el('span', { class: 'mini-rail' }));
    applyTheme(miniature, preset.id);
    const b = button([miniature, el('span', {}, label)], () => {
      paletteChosen = true;
      setDraft({ ...readDraft(), theme: preset.id, backgroundColor: preset.backgroundColor, textColor: preset.textColor });
    }, 'theme-option');
    b.dataset.themeId = preset.id;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-label', t('ui.appearance.presetLabel', { name: label }));
    presets.append(b);
  }
  presets.onkeydown = event => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[event.key];
    if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
    const options = [...presets.children], index = options.indexOf(event.target);
    if (index < 0) return;
    event.preventDefault();
    const next = options[(index + step + options.length) % options.length];
    next.click();
    next.focus();
  };
  const reset = button(t('ui.appearance.reset'), () => { resetRequested = true; setDraft(DEFAULT_APPEARANCE); }, 'quiet', 'refresh');
  reset.title = t('ui.appearance.resetTitle', { name: t(themeById(DEFAULT_APPEARANCE.theme).nameKey) });
  const common = el('section', { class: 'appearance-section' },
    el('div', { class: 'appearance-heading' }, el('h3', {}, t('ui.appearance.heading')), reset),
    el('p', { class: 'help' }, t('ui.appearance.scope')),
    el('div', { class: 'section-label' }, t('ui.appearance.presets')), presets,
    field(t('ui.appearance.font'), family),
    field(t('ui.appearance.fontSize'), el('div', { class: 'appearance-size-row' }, size, el('span', {}, 'px'), slider)),
    field(t('ui.appearance.backgroundField'), el('div', { class: 'appearance-color-row' }, color, hex)),
    field(t('ui.appearance.textField'), el('div', {}, el('div', { class: 'appearance-color-row' }, textColor, textHex),
      el('label', { class: 'appearance-auto' }, textAuto, t('ui.appearance.auto')))),
    contrastHint, el('div', { class: 'section-label' }, t('ui.appearance.previewHeading')), preview);
  const body = el('div');
  if (!c.control) {
    const remove = button(t('ui.chatSettings.remove'), () => removeEntry('chats', c), 'danger', 'trash');
    body.append(el('section', { class: 'appearance-section' }, el('h3', {}, t('ui.chatSettings.thisChat')), field(t('ui.chatSettings.name'), name), remove));
  }
  const soundForm = sounds.edit(state.sounds);
  const voiceForm = dictation.edit(state.dictationMinutes);
  body.append(common, voiceForm.section, soundForm.section);
  dialog(t('ui.chat.settings'), c.name, body, async () => {
    clampSize();
    const draft = readDraft();
    let nameSaved = false, appearanceSaved = false, nameError, appearanceError;
    if (!/^#[0-9a-f]{6}$/i.test(draft.backgroundColor)) throw Object.assign(new Error(t('ui.appearance.colorFormat')), { field: hex });
    if (draft.textColor !== 'auto' && !/^#[0-9a-f]{6}$/i.test(draft.textColor)) throw Object.assign(new Error(t('ui.appearance.textColorFormat')), { field: textHex });
    const updatedSounds = await soundForm.save();
    if (updatedSounds) applySoundSettings(updatedSounds);
    const savedMinutes = await voiceForm.save();
    if (savedMinutes !== undefined) state.dictationMinutes = savedMinutes;
    if (!c.control && name.value.trim() !== savedName) {
      try {
        await api(`/api/chats/${c.id}`, 'PATCH', { name: name.value.trim() });
        savedName = name.value.trim(); nameSaved = true;
        scheduleRefresh();
      } catch (error) { nameError = error; }
    }
    // Explicitly reselecting a palette restores its colors even after a change
    // in another window. Untouched fields still belong to the original draft.
    const latest = normalizeAppearance(state.appearance);
    const fontBase = resetRequested ? latest : baseline;
    const colorBase = resetRequested || paletteChosen ? latest : baseline;
    const changes = {};
    for (const key of ['fontFamily', 'fontSize'])
      if (draft[key] !== fontBase[key]) changes[key] = draft[key];
    const colors = { theme: draft.theme, backgroundColor: draft.backgroundColor, textColor: draft.textColor };
    if (Object.keys(colors).some(key => colors[key] !== colorBase[key])) Object.assign(changes, colors);
    if (Object.keys(changes).length) {
      try {
        const result = await api('/api/settings/appearance', 'PATCH', changes);
        applyAppearanceSettings(result);
        appearanceSaved = true;
      } catch (error) {
        appearanceError = error;
      }
    }
    // A matching palette is settled too. Retrying a rename must not replay
    // a previous selection over colors that another window saved meanwhile.
    if (!appearanceError) {
      baseline = draft;
      resetRequested = false;
      paletteChosen = false;
    }
    if (nameError || appearanceError) {
      const messages = [];
      if (updatedSounds) messages.push(t("ui.sounds.saved"));
      if (nameError) messages.push(t("ui.chatSettings.nameFailed", { error: nameError.message }));
      else if (nameSaved) messages.push(t('ui.chatSettings.nameSaved'));
      if (appearanceError) messages.push(t("ui.appearance.saveFailed", { error: appearanceError.message }));
      else if (appearanceSaved) messages.push(t('ui.appearance.saved'));
      const field = nameError ? name : { fontFamily: family, fontSize: size, backgroundColor: hex, textColor: textHex }[appearanceError.details?.field] || family;
      throw Object.assign(new Error(messages.join('\n')), { field });
    }
  }, t('ui.common.save'), t('ui.chatSettings.note'), { refreshAfterSave: false });
  // Attach the preview before drawing, so the dialog gets the draft's theme immediately.
  setDraft(baseline);
}

function editChat(c, projectId = selectedProject, copy, addOnly = false) {
  if (c?.teamUncertain) {
    void act("/api/chats/" + c.id + "/verify-team").then(r => {
      if (r?.chat) editChat(r.chat, projectId, copy, addOnly);
    });
    return;
  }
  if (!projectId) return editProject();
  if ((!c || (addOnly && c.control)) && state.projects.find(p => p.id === projectId)?.kind === 'control')
    return showToast(t('ui.team.controlManaged'));
  const initial = c || copy;
  const name = el("input", {
    value: c?.name || (copy ? t("ui.team.copyName", { name: copy.name }) : ""),
    placeholder: t("ui.team.namePlaceholder"),
    maxlength: 120,
    "data-required-message": t("ui.chatSettings.nameRequired"),
  });
  let members = structuredClone(initial?.agents || []).map((a) => ({ ...a }));
  if (addOnly) {
    const provider = providerOptions()[0];
    members = [{ id: `agent-${crypto.randomUUID().slice(0, 8)}`, name: t("ui.team.defaultMember", { number: c.agents.length + 1 }),
      provider: provider?.id || "codex", model: initialModel(provider), effort: "high",
      prompt: "", coordinator: false, permissions: "full" }];
  }
  if (!members.length) {
    const available = providerOptions();
    members = [
      {
        id: "coordinator",
        name: t("ui.team.coordinator"),
        provider: available[0]?.id || "codex",
        model: initialModel(available[0]),
        effort: "high",
        // Filled once in the window's language when the form opens; from then on it is the owner's text, so
        // a language switch keeps it. An edited or copied team keeps its stored prompt and gets no template.
        prompt: t("ui.team.coordinatorPrompt"),
        coordinator: true,
        permissions: "full",
      },
    ];
  }
  members = members.map(
    ({
      id,
      name,
      defaultName,
      provider,
      model,
      effort,
      prompt,
      coordinator,
      permissions,
      paths,
    }) => ({
      id,
      name,
      // Only an edited team sends the mark back with the stored name; a copy or a new agent names its own participant.
      ...(c && !addOnly && defaultName === true ? { defaultName } : {}),
      provider,
      model,
      effort,
      prompt,
      coordinator,
      permissions: permissions || "full",
      paths: paths ?? null,
    }),
  );
  const list = el("div", { class: "team-list" });
  const locked = !!c && !addOnly && c.state !== 'stopped';
  const folderButtons = new Map();
  const removals = new Set();
  const pendingRemoval = el("div", { class: "team-removals", role: "status" });
  function removeButton(member, index) {
    if (addOnly || c?.control) return null;
    const saved = c?.agents.find(agent => agent.id === member.id);
    const remove = () => {
      members.splice(index, 1);
      if (!members.some(x => x.coordinator)) members[0].coordinator = true;
      draw();
    };
    const ask = () => {
      if (!saved) return remove();
      const successor = member.coordinator && members.find(other => other !== member);
      const confirm = dialog(t("ui.team.removeTitle", { name: agentName(saved) }), c.name,
        el("div", { class: "member-removal" },
          successor ? el("p", {}, t("ui.team.newCoordinator", { name: agentName(successor) || successor.id })) : null,
          el("p", {}, t("ui.team.historyHelp"))),
        () => { removals.add(saved.id); remove(); },
        t("ui.team.remove"), t("ui.team.applyRemoval"), { nested: true, refreshAfterSave: false });
      confirm.classList.add("member-removal-dialog");
      confirm.querySelector('.dialog-footer button').focus();
    };
    const action = saved ? button(t("ui.team.remove"), ask, "small danger remove-member")
      : el("button", { type: "button", class: "icon-button", onclick: ask }, icon("close"));
    action.setAttribute("aria-label", t("ui.team.removeMember", { number: index + 1 }));
    action.disabled = locked || members.length === 1;
    if (action.disabled) action.title = locked ? t("ui.team.lockedNote") : t("ui.team.lastMember");
    return action;
  }
  function draw() {
    list.replaceChildren();
    pendingRemoval.replaceChildren();
    for (const id of removals) {
      const name = agentName(c.agents.find(agent => agent.id === id));
      pendingRemoval.append(el("p", {}, t("ui.team.pendingRemoval", { name })));
    }
    folderButtons.clear();
    members.forEach((member, index) => {
      const provider = state.providers.find((p) => p.id === member.provider);
      const models = provider?.models || [];
      if (!member.model) member.model = initialModel(provider);
      const card = el("div", {
        class: `team-card${member.coordinator ? " coordinator" : ""}`,
      });
      const radio = el("input", {
        type: "radio",
        name: "coordinator",
        checked: !!member.coordinator,
        disabled: locked,
        onchange: () => {
          members.forEach((x) => (x.coordinator = x === member));
          draw();
        },
      });
      card.append(
        el(
          "div",
          { class: "team-card-header" },
          el(
            "div",
            { class: "team-card-name" },
            avatar(member),
            t("ui.team.member", { number: index + 1 }),
          ),
          addOnly || c?.control ? null : el("label", { class: "coordinator-select" }, radio, t("ui.team.coordinator")),
          removeButton(member, index),
        ),
      );
      // The program's name is shown in the window's language and saved back unchanged; any edit of the field makes
      // the name the owner's, even when the typed text equals a translation.
      const memberName = el("input", {
        value: agentName(member),
        maxlength: 80,
        "data-required-message": t("ui.team.nameRequired", { number: index + 1 }),
        disabled: locked,
        oninput: (e) => {
          member.name = e.target.value;
          if (member.defaultName) member.defaultName = false;
        },
      });
      const providers = el(
        "select",
        {
          "aria-label": t("ui.team.providerLabel", { number: index + 1 }),
          disabled: locked,
          onchange: (e) => {
            member.provider = e.target.value;
            member.model = "";
            member.permissions = member.provider === 'opencode' ? 'ask' : 'full';
            draw();
          },
        },
        state.providers.map((p) =>
          el(
            "option",
            { value: p.id, disabled: !p.available },
            p.name || p.id,
            p.available ? "" : t("ui.team.notFound"),
          ),
        ),
      );
      providers.value = member.provider;
      const model = el(
        "select",
        {
          "aria-label": t("ui.team.modelLabel", { number: index + 1 }),
          "data-required-message": t("ui.team.modelRequired", { number: index + 1 }),
          disabled: locked,
          onchange: (e) => {
            member.model = e.target.value;
            draw();
          },
        },
        !member.model && el("option", { value: "", disabled: true }, t("ui.team.chooseModel")),
        models.map((m) => el("option", { value: m.id }, m.name || m.id)),
      );
      if (!models.some((m) => m.id === member.model) && member.model)
        model.append(el("option", { value: member.model }, member.model));
      model.value = member.model;
      const efforts = models.find((m) => m.id === member.model)?.efforts || [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ];
      if (!efforts.includes(member.effort))
        member.effort = efforts.includes("high") ? "high" : efforts[0] || "";
      const effort = el(
        "select",
        {
          "aria-label": t("ui.team.effortLabel", { number: index + 1 }),
          disabled: locked,
          onchange: (e) => (member.effort = e.target.value),
        },
        efforts.map((x) => el("option", { value: x }, x)),
      );
      effort.value = member.effort;
      const prompt = el("textarea", {
        value: member.prompt || "",
        placeholder: t("ui.team.promptPlaceholder"),
        disabled: locked,
        oninput: (e) => (member.prompt = e.target.value),
      });
      const permissions = el(
        "select",
        {
          disabled: locked,
          "aria-label": t("ui.team.permissionsLabel", { number: index + 1 }),
          onchange: (e) => {
            member.permissions = e.target.value;
          },
        },
        permissionOptions(member.provider)
          .filter(option => !option.legacy || option.value === member.permissions)
          .map(option => el("option", { value: option.value }, optionLabel(option))),
      );
      member.permissions = member.provider === 'opencode' ? 'ask' : canonicalPermission(member.provider, member.permissions);
      permissions.value = member.permissions;
      const folders = button("", () => editAgentFolders(member, state.projects.find(p => p.id === projectId), paths => {
        member.paths = paths;
        updateFolders();
      }, c?.agents.find(a => a.id === member.id)?.session), "quiet agent-folders", "folder");
      function updateFolders() {
        folders.replaceChildren(icon("folder"), el("span", {}, member.paths == null ? t("ui.team.foldersProject") : t("ui.team.foldersOwn", { count: member.paths.length })),
          el("span", { class: "folder-action" }, t("ui.common.change")));
      }
      updateFolders();
      folders.disabled = locked;
      if (locked) folders.title = t("ui.team.foldersLocked");
      folderButtons.set(member.id, folders);
      card.append(
        field(t("ui.team.name"), memberName),
        el(
          "div",
          { class: "team-controls" },
          field(t("ui.team.provider"), providers),
          field(t("ui.team.model"), model),
          field("Reasoning", effort),
        ),
        field(t("ui.team.prompt"), prompt),
        field(t("ui.permissions.label"), permissions),
        el("div", { class: "field" }, folders),
      );
      list.append(card);
    });
  }
  draw();
  const body = el(
    "div",
    {},
    addOnly || c ? null : field(t("ui.chatSettings.name"), name),
    el("div", { class: "section-label" }, addOnly ? t("ui.team.newMember") : t("ui.chat.team")),
    pendingRemoval,
    list,
    addOnly || c?.control ? null : el(
      "button",
      {
        type: "button",
        class: "add-agent",
        disabled: locked,
        onclick: () => {
          const available = providerOptions();
          const p =
            available.find((x) => x.id !== members[0].provider) || available[0];
          members.push({
            id: `agent-${crypto.randomUUID().slice(0, 8)}`,
            name: t("ui.team.defaultMember", { number: members.length + 1 }),
            provider: p?.id || "claude",
            model: initialModel(p),
            effort: "high",
            prompt: "",
            coordinator: false,
            permissions: "full",
          });
          draw();
        },
      },
      t("ui.team.addMember"),
    ),
  );
  dialog(
    addOnly ? t("ui.team.addTitle") : c?.control ? t("ui.team.controlTitle") : c ? t("ui.team.chatTeam") : t("ui.chat.new"),
    c?.control ? t("ui.team.controlSubtitle") : addOnly ? t("ui.team.addSubtitle") : t("ui.team.subtitle"),
    body,
    async () => {
      if (c && locked) return; // No editable team fields while it is running.
      let r;
      try { r = await api(
        addOnly ? `/api/chats/${c.id}/agents` : c ? `/api/chats/${c.id}` : "/api/chats",
        addOnly || !c ? "POST" : "PATCH",
        addOnly ? members[0] : {
          ...(c ? {} : { name: name.value.trim(), projectId }),
          ...(locked ? {} : { agents: members, ...(c ? { teamRevision: c.teamRevision ?? 0 } : {}) }),
        },
      ); } catch (error) {
        const folderButton = folderButtons.get(error.details?.agentId);
        if (folderButton) { error.field = folderButton; throw error; }
        if (!addOnly) throw error;
        // A lost HTTP response must not encourage creating a second agent.
        const read = await readState();
        const latest = read.id > appliedStateRead ? read.snapshot : state;
        const updated = latest.chats.find(item => item.id === c.id);
        const found = updated?.agents.find(item => item.id === members[0].id);
        const normalize = (agent, key) => ['name', 'model'].includes(key) ? String(agent[key] ?? '').trim()
          : key === 'effort' ? agent[key] || null : agent[key] ?? null;
        const foldersEqual = (found?.paths == null && members[0].paths == null) || JSON.stringify(found?.paths) === JSON.stringify(members[0].paths);
        if (!found || !foldersEqual || ['name', 'provider', 'model', 'effort', 'prompt', 'permissions'].some(key => normalize(found, key) !== normalize(members[0], key))) throw error;
        r = { chat: updated };
        applyState(read);
      }
      if (r.chat?.teamFlushWarning) showToast(t("ui.retained.flush"), true);
      selectedChat = r.chat?.id || r.id || c?.id;
      selectedProject = projectId;
      selectedAgent = addOnly ? members[0].id : c && members.some(x => x.id === selectedAgent)
        ? selectedAgent : members.find((x) => x.coordinator)?.id;
      events = c ? events : [];
      source?.close();
      source = null;
      remember();
    },
    addOnly ? (c.state === "running" ? t("ui.team.addAndStart") : t("ui.team.add")) : c ? (locked ? t("ui.common.done") : t("ui.team.save")) : t("ui.team.saveChat"),
    addOnly ? (c.state === "running" ? t("ui.team.addRunningNote") : t("ui.team.addStoppedNote")) : locked
      ? t("ui.team.lockedNote")
      : c ? t("ui.team.editNote")
        : t("ui.team.createNote"),
  );
}
async function showEnvironment() {
  const body = el("div");
  function draw() {
    body.replaceChildren(button(t('ui.dictation.settings'), () => {
      const voice = dictation.edit(state.dictationMinutes, true);
      dialog(t('ui.dictation.settings'), t('ui.dictation.title'), voice.section, async () => {
        const minutes = await voice.save();
        if (minutes !== undefined) state.dictationMinutes = minutes;
      }, t('ui.common.save'), '', { nested: true, refreshAfterSave: false });
    }, 'quiet', 'microphone'));
    for (const p of state.providers) {
      body.append(
        el(
          "div",
          { class: "provider-card" },
          el(
            "div",
            { class: "provider-card-head" },
            el("h3", {}, p.name || p.id),
            el(
              "span",
              { class: `badge ${p.available ? "green" : ""}` },
              dot(p.available ? "available" : "error"),
              p.available ? t("ui.environment.available") : t("ui.environment.notFound"),
            ),
          ),
          el("p", {}, p.version || p.error || ""),
          p.executable ? el("p", { class: "path-chip" }, p.executable) : null,
          el(
            "div",
            { class: "provider-models" },
            (p.models || []).map((m) => el("span", {}, m.name || m.id)),
          ),
        ),
      );
    }
    body.append(
      button(
        t("ui.common.refreshList"),
        async () => {
          try {
            const r = await api("/api/discover", "POST", {});
            state.providers = providers(r.providers || r);
            draw();
            renderSidebar();
          } catch (e) {
            showToast(e.message, true);
          }
        },
        "",
        "refresh",
      ),
    );
    if (state.dataDir)
      body.append(
        el(
          "dl",
          { class: "settings-list" },
          el("dt", {}, t("ui.environment.dataDir")),
          el("dd", {}, state.dataDir),
        ),
      );
  }
  draw();
  dialog(
    t("ui.environment.title"),
    t("ui.environment.subtitle"),
    body,
    async () => {},
    t("ui.common.done"),
    t("ui.environment.note"),
  );
}
async function showTelegramSettings() {
  try {
    const tg = await api('/api/telegram');
    const field = (label, input, hint) => el('label', { class: 'field' }, el('span', {}, label), input, hint ? el('small', {}, hint) : null);
    const token = el('input', { type: 'password', autocomplete: 'new-password', placeholder: tg.token?.stored ? t('ui.telegram.tokenStored') : t('ui.telegram.tokenPlaceholder') });
    const owner = el('input', { value: tg.ownerId || '', inputmode: 'numeric', placeholder: t('ui.telegram.ownerPlaceholder'), readOnly: Boolean(tg.personal?.active) });
    const machine = el('input', { value: tg.machineName || 'Windows', 'data-required-message': t('ui.telegram.machineRequired') });
    const connector = el('input', { value: tg.provisioner?.connectorRoot || '', placeholder: t('ui.telegram.connectorPlaceholder') });
    const account = el('input', { value: tg.provisioner?.account || '', placeholder: t('ui.telegram.accountPlaceholder') });
    const scope = el('select', {}, el('option', { value: 'program', selected: tg.personal?.scope !== 'personal' }, t('ui.telegram.scopeProgram')), el('option', { value: 'personal', selected: tg.personal?.scope === 'personal' }, t('ui.telegram.scopePersonal')));
    const folder = el('input', { value: tg.personal?.defaultFolder?.folderName || '', placeholder: t('ui.telegram.folderPlaceholder') });
    const connect = button(tg.personal?.active ? t('ui.telegram.checkPersonal') : t('ui.telegram.connectAfterLogin'), async () => {
      try { await api('/api/telegram/activate', 'POST', {}); $('#editor-dialog').close(); void showTelegramSettings(); }
      catch (e) { showToast(e.message, true); }
    });
    const enabled = el('input', { type: 'checkbox', checked: tg.enabled !== false });
    const forwardService = el('input', { type: 'checkbox', name: 'forwardService', checked: tg.forwardService === true });
    const forwardAgents = el('input', { type: 'checkbox', name: 'forwardAgentMessages', checked: tg.forwardAgentMessages === true });
    const voiceReplies = el('input', { type: 'checkbox', name: 'voiceReplies', checked: tg.voiceReplies === true,
      disabled: !tg.voiceRepliesReady && !tg.voiceReplies });
    const voiceEnabled = el('input', { type: 'checkbox', checked: Boolean(tg.speech?.enabled), disabled: !tg.speech?.ready });
    const connection = () => [owner.value, machine.value, connector.value, account.value, scope.value, folder.value, enabled.checked, voiceEnabled.checked];
    const original = connection();
    const status = el('p', { class: 'dialog-note' }, tg.controlAgent?.error || tg.detail || tg.lastError?.text || (tg.state === 'online' ? t('ui.telegram.online') : t('ui.telegram.state', { state: tg.state || t('ui.telegram.notStarted') })));
    const body = el('div', { class: 'telegram-settings' }, status,
      el('fieldset', { class: 'telegram-forwarding' },
        el('legend', {}, t('ui.telegram.forwarding')),
        el('label', { class: 'check-row' }, forwardService, t('ui.telegram.forwardService')),
        el('label', { class: 'check-row' }, forwardAgents, t('ui.telegram.forwardAgentMessages')),
        el('p', { class: 'dialog-note' }, t('ui.telegram.forwardHelp')),
        el('label', { class: 'check-row' }, voiceReplies, t('ui.telegram.voiceReplies')),
        el('p', { class: 'dialog-note' }, t(tg.voiceRepliesReady ? 'ui.telegram.voiceRepliesHelp' : 'errors.telegram.ttsMissing'))),
      field(t('ui.telegram.machineName'), machine), field(t('ui.telegram.ownerId'), owner, t('ui.telegram.ownerHelp')),
      field(t('ui.telegram.token'), token, t('ui.telegram.tokenHelp')),
      field(t('ui.telegram.scope'), scope, t('ui.telegram.scopeHelp')),
      field(t('ui.telegram.folder'), folder, t('ui.telegram.folderHelp')),
      el('p', { class: 'dialog-note' }, tg.personal?.active ? t("ui.telegram.personalActive", { account: tg.personal.account }) : tg.personal?.installed ? t("ui.telegram.personalInstalled", { root: tg.personal.root }) : t('ui.telegram.personalMissing')),
      tg.personal?.installed ? connect : null,
      tg.personal?.installed ? button(t('ui.telegram.openLogin'), async () => {
        try { await api('/api/telegram/login', 'POST', {}); showToast(t('ui.telegram.loginOpened')); } catch (e) { showToast(e.message, true); }
      }, 'quiet') : null,
      el('label', { class: 'check-row' }, enabled, t('ui.telegram.enable')),
      el('label', { class: 'check-row' }, voiceEnabled, t('ui.telegram.voice')),
      el('p', { class: 'dialog-note' }, tg.speech?.ready
        ? t('ui.telegram.voiceHelp')
        : (tg.speech?.detail || t('ui.telegram.voiceMissing'))),
      tg.speech?.last ? el('p', { class: 'dialog-note' }, t(tg.speech.last.fallback ? 'ui.telegram.speechLastFallback' : 'ui.telegram.speechLast', { device: tg.speech.last.device.toUpperCase(), seconds: formatCount(tg.speech.last.elapsedMs / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })) : null,
      el('p', {}, t("ui.telegram.controlAgent", { model: tg.controlAgent?.model || 'gpt-6.2-astra', effort: tg.controlAgent?.effort || 'xhigh' })),
      el('details', {}, el('summary', {}, t('ui.telegram.legacy')),
        field(t('ui.telegram.legacyFolder'), connector), field(t('ui.telegram.legacyAccount'), account),
        el('p', { class: 'dialog-note' }, t('ui.telegram.legacyHelp'))),
      el('p', { class: 'dialog-note' }, t('ui.telegram.chatsNote')));
    if (tg.bot?.username) body.append(button(t("ui.telegram.openBot", { username: tg.bot.username }), async () => {
      try { await api('/api/links/open', 'POST', { target: `https://t.me/${tg.bot.username}`, action: 'browser' }); } catch (e) { showToast(e.message, true); }
    }, '', 'external'), el('p', {}, t('ui.telegram.sendStart')));
    dialog('Telegram', t('ui.telegram.subtitle'), body, async () => {
      const forwarding = {};
      for (const box of [forwardService, forwardAgents, voiceReplies])
        if (box.checked !== (tg[box.name] === true)) forwarding[box.name] = box.checked;
      if (Object.keys(forwarding).length && !token.value.trim() && connection().every((value, i) => value === original[i])) {
        await api('/api/telegram/configure', 'POST', forwarding);
        showToast(t('ui.telegram.forwardSaved'));
        return;
      }
      const data = { ...forwarding, ...(owner.value.trim() ? { ownerId: owner.value.trim() } : {}), machineName: machine.value.trim(), connectorRoot: connector.value.trim(), account: account.value.trim(), enabled: enabled.checked, accessScope: scope.value };
      if (folder.value.trim() !== (tg.personal?.defaultFolder?.folderName || '')) data.defaultFolder = { folderName: folder.value.trim() };
      if (tg.speech?.ready) data.speech = { enabled: voiceEnabled.checked };
      if (token.value.trim()) data.token = token.value.trim();
      await api('/api/telegram/configure', 'POST', data);
      const result = await api(enabled.checked ? '/api/telegram/start' : '/api/telegram/stop', 'POST', {});
      if (enabled.checked && result.control?.telegramBound) await api('/api/telegram/control', 'POST', {});
      token.value = '';
      if (enabled.checked && !result.ownerId && !result.personal?.active) {
        const binding = await api('/api/telegram/pair', 'POST', {});
        await api('/api/links/open', 'POST', { target: binding.link, action: 'browser' });
        showToast(t('ui.telegram.pressStart'));
        return;
      }
      showToast(enabled.checked ? (result.bot?.username ? t('ui.telegram.startedBot', { bot: '@' + result.bot.username }) : t('ui.telegram.started')) : t('ui.telegram.disabled'));
    }, t('ui.common.save'), t('ui.telegram.note'));
    if (tg.personal?.active && tg.bot?.username) body.append(button(t('ui.telegram.autoControl'), async () => {
      try { await api('/api/telegram/start-bot', 'POST', {}); showToast(t('ui.telegram.startSent')); } catch (e) { showToast(e.message, true); }
    }));
    if (!tg.personal?.active && tg.token?.stored) body.append(button(t('ui.telegram.linkWithoutId'), async () => {
      try {
        const binding = await api('/api/telegram/pair', 'POST', {});
        await api('/api/links/open', 'POST', { target: binding.link, action: 'browser' });
        showToast(t('ui.telegram.pressStart'));
      } catch (e) { showToast(e.message, true); }
    }));
  } catch (e) { showToast(e.message, true); }
}

async function mapTelegramChat(c) {
  try {
    const tg = await api('/api/telegram');
    const mapping = tg.mappings?.find(item => item.chatId === c.id);
    const id = el('input', { value: mapping?.telegramChatId || '', placeholder: t('ui.telegramChat.idPlaceholder') });
    const body = el('div', {}, el('p', {}, t("ui.telegramChat.topics", { name: c.name, count: c.agents.length })),
      el('label', { class: 'field' }, el('span', {}, t('ui.telegramChat.idLabel')), id),
      el('p', { class: 'dialog-note' }, t('ui.telegramChat.existingHelp')));
    if (mapping?.problem || mapping?.provisioning) body.append(el('p', { class: 'dialog-note' }, mapping.problem || mapping.provisioning.detail || t('ui.telegramChat.unfinished')));
    if (mapping?.telegramChatId) body.append(el('p', {}, mapping.problem ? t('ui.telegramChat.savedNotConnected') : t('ui.telegramChat.linked')), button(t('ui.telegramChat.unmap'), async () => {
      try { await api('/api/telegram/unmap', 'POST', { chatId: c.id }); $('#editor-dialog').close(); showToast(t('ui.telegramChat.unmapped')); }
      catch (e) { showToast(e.message, true); }
    }), button(t('ui.telegramChat.openGroup'), async () => {
      const number = String(mapping.telegramChatId).replace(/^-100/, '');
      try { await api('/api/links/open', 'POST', { target: `https://t.me/c/${number}/1`, action: 'browser' }); }
      catch (e) { showToast(e.message, true); }
    }, '', 'external'));
    body.append(button(t('ui.telegram.settings'), () => { $('#editor-dialog').close(); void showTelegramSettings(); }, 'quiet', 'settings'));
    dialog(t('ui.telegramChat.title'), t('ui.telegramChat.subtitle'), body, async () => {
      const result = await api('/api/telegram/map', 'POST', { chatId: c.id, ...(id.value.trim() ? { telegramChatId: id.value.trim() } : {}) });
      showToast((result.folder?.ok === false ? t('ui.telegramChat.readyFolderFailed', { title: result.title || c.name, error: result.folder.error }) : t('ui.telegramChat.ready', { title: result.title || c.name })), result.folder?.ok === false);
    }, mapping?.telegramChatId ? t('ui.telegramChat.updateTopics') : t('ui.telegramChat.connect'));
  } catch (e) { showToast(e.message, true); }
}

// ---- machines -----------------------------------------------------------------------------------
// Another installation is shown by its name and short address, never by its UUID. An invitation text is
// shown only in the field of the dialog that made it; it is kept nowhere else and is gone when the dialog
// closes. The pairs and links come with every /api/state, so an ordinary state event updates the chat button;
// operations and their results are read on demand, and re-read on a timer only while a machines dialog is open
// and something there is still pending.
let machines = null;                    // the last machine.status, or null before the first answer
const remoteCatalogs = new Map();       // pairId → the neighbour's last catalog, for chat names
const command = (operation, args = {}) => api("/api/command", "POST", { operation, args });
const ADDRESS_RULE = /^[a-z][a-z0-9]{0,11}$/;
const pairStates = () => ({ pending: t("ui.machines.pair.pending"), ready: t("ui.machines.pair.ready"), revoked: t("ui.machines.pair.revoked") });
const linkStates = () => ({ preparing: t("ui.chatLink.state.preparing"), active: t("ui.chatLink.state.active"), paused: t("ui.chatLink.state.paused"), error: t("ui.chatLink.state.error") });
const linkState = link => link.reconciling && link.state === "active" ? t("ui.chatLink.state.reconciling") : linkStates()[link.state] || link.state;
const brokenMachines = () => machines?.error ? el("p", { class: "form-error", role: "alert" }, t("ui.machines.unavailable", { error: machines.error })) : null;
const operationStates = () => ({ pending: t("ui.machines.op.pending"), done: t("ui.machines.op.done"), error: t("ui.machines.op.error"), uncertain: t("ui.machines.op.uncertain") });
const operationNames = () => ({ catalog: t("ui.machines.op.catalog"), capabilities: t("ui.machines.op.capabilities"), "project.bind": t("ui.machines.op.projectBind"),
  "conversation.prepare": t("ui.machines.op.prepare"), "conversation.activate": t("ui.machines.op.activate"), "conversation.pause": t("ui.machines.op.pause"),
  "conversation.resume": t("ui.machines.op.resume"), "team.mirror.plan": t("ui.machines.op.mirrorPlan"), "team.mirror.apply": t("ui.machines.op.mirrorApply"), "team.start": t("ui.machines.op.teamStart") });

/** What the chat's own button shows: a ready neighbour, and the state of each link. */
const machinesShown = () => JSON.stringify([hasReadyPeer(), (machines?.links ?? []).map(link => [link.chatId, link.state, Boolean(link.reconciling)])]);
async function loadMachines() {
  const status = await command("machine.status");
  // A damaged optional machines config answers with `error` and empty lists: say so, never show an empty window.
  status.peers ??= []; status.links ??= []; status.operations ??= []; status.error ??= null;
  const shown = machinesShown();
  machines = status;
  for (const op of status.operations)
    if (op.state === "done" && op.operation === "catalog" && op.pairId && op.result) remoteCatalogs.set(op.pairId, op.result);
  // A dialog's re-read may be the first to see a pair become ready or a link change: the chat button follows.
  if (machinesShown() !== shown) renderMain();
  return machines;
}
/** The compact summary of /api/state: pairs, links and the error; the operations of the last full read stay. */
function adoptMachines(summary) {
  machines = { operations: [], ...machines, identity: summary.identity ?? null, peers: summary.peers ?? [], links: summary.links ?? [], error: summary.error ?? null };
}
function peerTitle(pair) {
  if (!pair?.peer) return pair?.role === "issuer" ? t("ui.machines.unanswered") : t("ui.machines.unnamed");
  return pair.peer.displayName || pair.peer.address;
}
const peerLabel = pair => pair?.peer ? t("ui.machines.peerLabel", { name: peerTitle(pair), address: pair.peer.address }) : peerTitle(pair);
const linkOf = chatId => machines?.links?.find(link => link.chatId === chatId) ?? null;
const peerReady = pair => pair.state === "ready";
const hasReadyPeer = () => (machines?.peers ?? []).some(peerReady);
const operationOf = id => (id && machines?.operations?.find(op => op.operationId === id)) || null;

/** A dialog of machines: a session that ends when it closes, and a timer that runs only while `waiting()`. */
function machineSession(d, waiting, draw, intervalMs = 2500) {
  const session = crypto.randomUUID();
  d.dataset.machines = session;
  let timer = null;
  const current = () => d.open && d.dataset.machines === session;
  const tick = async () => {
    timer = null;
    if (!current()) return;
    try { await loadMachines(); } catch { /* the last status stays on screen */ }
    if (current()) draw();
  };
  d.addEventListener("close", () => { clearTimeout(timer); timer = null; }, { once: true });
  return {
    current,
    schedule() { if (!timer && current() && waiting()) timer = setTimeout(tick, intervalMs); },
    async reload() { clearTimeout(timer); timer = null; await tick(); },
  };
}

// A confirmation that survives a redraw: the timer of a waiting dialog rebuilds its rows, and an armed or
// running button must come back armed or disabled instead of asking for the first click again.
const steps = new Map();                // key → { timer } while armed, { busy: true } while running
function twoStep(key, label, confirmLabel, run) {
  const show = (node, armed) => { node.lastChild.textContent = armed ? confirmLabel : label; node.classList.toggle("danger", armed); };
  const all = () => document.querySelectorAll(`[data-step="${CSS.escape(key)}"]`);
  const control = button(label, async () => {
    const step = steps.get(key);
    if (step?.busy) return;
    if (!step) {
      steps.set(key, { timer: setTimeout(() => { steps.delete(key); all().forEach(n => show(n, false)); }, 6000) });
      all().forEach(n => show(n, true));
      return;
    }
    clearTimeout(step.timer);
    steps.set(key, { busy: true });
    all().forEach(n => { n.disabled = true; });
    try { await run(); } catch (e) { showToast(e.message, true); }
    finally { steps.delete(key); all().forEach(n => { n.disabled = false; show(n, false); }); }
  }, "small");
  control.dataset.step = key;
  const step = steps.get(key);
  if (step) { show(control, !step.busy); control.disabled = Boolean(step.busy); }
  return control;
}

async function showMachines() {
  let failure = null, issued = null, inviting = false, accepting = false;
  try { await loadMachines(); } catch (e) { failure = e.message; }
  const body = el("div", { class: "machines" });
  const d = dialog(t("ui.machines.title"), t("ui.machines.subtitle"), body, async () => {}, t("ui.common.done"),
    t("ui.machines.note"), { refreshAfterSave: false });
  const live = machineSession(d, () => (machines?.peers ?? []).some(p => p.state === "pending")
    || (machines?.operations ?? []).some(op => op.state === "pending"), draw);
  d.addEventListener("close", () => { issued = null; inviteText.value = ""; }, { once: true });

  // Fields are made once, so a redraw from the timer never takes away what the owner is typing.
  const name = el("input", { maxlength: 80, "aria-label": t("ui.machines.nameLabel"), placeholder: t("ui.machines.namePlaceholder"), value: machines?.identity?.displayName || "" });
  const address = el("input", { maxlength: 12, "aria-label": t("ui.machines.addressLabel"), placeholder: t("ui.machines.addressPlaceholder"), value: machines?.identity?.address || "", autocomplete: "off", spellcheck: "false" });
  const identityError = el("p", { class: "form-error", role: "alert", hidden: true });
  const inviteText = el("textarea", { class: "machine-invite", readOnly: true, "aria-label": t("ui.machines.inviteOut") });
  const acceptText = el("textarea", { class: "machine-invite", "aria-label": t("ui.machines.inviteIn"), placeholder: "achat-invite:…", spellcheck: "false" });

  async function saveIdentity() {
    identityError.hidden = true;
    const locked = (machines?.peers ?? []).length > 0;
    const next = address.value.trim();
    if (!locked && !ADDRESS_RULE.test(next)) {
      identityError.textContent = t("ui.machines.addressRule");
      identityError.hidden = false; address.focus(); return;
    }
    const args = { displayName: name.value.trim() };
    if (!locked) args.address = next;
    const identity = await command("machine.configure", args);
    name.value = identity?.displayName ?? args.displayName;
    if (identity?.address) address.value = identity.address;
    showToast(t("ui.machines.identitySaved"));
    await live.reload();
  }

  function draw() {
    if (!live.current()) return;
    if (!machines) {
      body.replaceChildren(el("p", { class: "form-error", role: "alert" }, t("ui.machines.statusUnavailable", { error: failure || t("ui.machines.noAnswer") })),
        button(t("ui.common.refresh"), () => live.reload(), "quiet", "refresh"));
      return;
    }
    if (machines.error) {
      body.replaceChildren(brokenMachines(), el("p", { class: "help" }, t("ui.machines.configBroken")),
        button(t("ui.common.refresh"), () => live.reload(), "quiet", "refresh"));
      return;
    }
    const peers = machines.peers, me = machines.identity || {};
    const locked = peers.length > 0;
    address.disabled = locked;
    const rows = peers.length ? peers.map(pair => {
      const what = pair.state === "pending"
        ? (pair.role === "issuer" ? t("ui.machines.inviteUntil", { at: formatDateTime(pair.expiresAt) }) : t("ui.machines.awaiting"))
        : pair.state === "revoked" ? t("ui.machines.revokedNote") : null;
      return el("div", { class: "machine-row" },
        el("div", { class: "machine-name" }, el("strong", {}, peerTitle(pair)), pair.peer ? el("small", {}, t("ui.machines.address", { address: pair.peer.address })) : null,
          what ? el("small", {}, what) : null),
        el("span", { class: `badge ${pair.state === "ready" ? "green" : pair.state === "pending" ? "accent" : ""}` }, pairStates()[pair.state] || pair.state),
        pair.state === "revoked" ? null : twoStep(`revoke:${pair.pairId}`, pair.state === "ready" ? t("ui.machines.revoke") : t("ui.machines.cancelInvite"), t("ui.machines.confirmRevoke"), async () => {
          await command("machine.revoke", { pairId: pair.pairId });
          showToast(t("ui.machines.revoked", { name: peerTitle(pair) }));
          await live.reload(); renderMain();
        }));
    }) : [el("p", { class: "help" }, t("ui.machines.none"))];
    // The last few unfinished operations; finished ones show their result where they were asked for.
    const pending = machines.operations.filter(op => op.state !== "done").slice(-5).map(op =>
      el("p", { class: op.state === "pending" ? "help" : "form-error" }, `${operationNames()[op.operation] || op.operation}: ${operationStates()[op.state] || op.state}${op.error ? ` ${op.error}` : ""}`));
    // A redraw rebuilds these buttons, so whether a request is running is kept in the dialog, not the button.
    const invite = button(t("ui.machines.createInvite"), async () => {
      if (inviting) return;
      inviting = true; invite.disabled = true;
      try {
        const result = await command("machine.invite");
        issued = result.text; inviteText.value = issued;
      } catch (e) { showToast(e.message, true); }
      inviting = false;
      await live.reload();
    }, "", "plus");
    invite.disabled = !me.address || inviting;
    const accept = button(t("ui.machines.acceptInvite"), async () => {
      const text = acceptText.value.trim();
      if (!text) { showToast(t("ui.machines.pasteInvite"), true); acceptText.focus(); return; }
      if (accepting) return;
      accepting = true; accept.disabled = true;
      try {
        await command("machine.accept", { invitation: text });
        acceptText.value = "";
        showToast(t("ui.machines.accepted"));
      } catch (e) { showToast(e.message, true); }
      accepting = false;
      await live.reload();
    }, "primary");
    accept.disabled = accepting;
    body.replaceChildren(...[
      el("h3", {}, t("ui.machines.thisMachine")),
      field(t("ui.machines.name"), name, t("ui.machines.nameHelp")),
      field(t("ui.machines.addressField"), address, locked ? t("ui.machines.addressLocked") : t("ui.machines.addressHelp")),
      identityError,
      el("div", { class: "machine-actions" }, button(t("ui.machines.saveIdentity"), () => saveIdentity().catch(e => showToast(e.message, true)), "small"),
        el("span", { class: "help" }, machines.transport?.online ? t("ui.machines.transportOnline") : t("ui.machines.transportOffline"))),
      el("h3", {}, t("ui.machines.others")), ...rows, ...pending,
      el("h3", {}, t("ui.machines.invite")),
      el("p", { class: "help" }, me.address ? t("ui.machines.inviteHelp") : t("ui.machines.saveAddressFirst")),
      invite, issued ? [inviteText, el("div", { class: "machine-actions" }, button(t("ui.machines.copyInvite"), async () => {
        try { await navigator.clipboard.writeText(inviteText.value); showToast(t("ui.machines.inviteCopied")); }
        catch { inviteText.focus(); inviteText.select(); showToast(t("ui.machines.copyManually")); }
      }, "small", "copy"))] : null,
      el("h3", {}, t("ui.machines.acceptInvite")), acceptText, el("div", { class: "machine-actions" }, accept,
        button(t("ui.common.refresh"), () => live.reload(), "quiet", "refresh")),
    ].flat().filter(Boolean));
    live.schedule();
  }
  draw();
}

function machineChatTool(c) {
  const link = linkOf(c.id);
  if (!link && !hasReadyPeer()) return null;
  return { id: "link", label: link ? t("ui.chatLink.button", { state: linkState(link) }) : t("ui.chatLink.connectButton"),
    status: link?.reconciling ? "preparing" : link?.state,
    hint: link ? t("ui.rail.linkExisting") : t("ui.rail.link"), run: () => showChatLink(c) };
}

async function showChatLink(c) {
  let failure = null, catalogOp = null, linkOp = null, pairId = null, busy = false;
  try { await loadMachines(); } catch (e) { failure = e.message; }
  const body = el("div", { class: "machines" });
  const d = dialog(t("ui.chatLink.title"), c.name, body, async () => {}, t("ui.common.done"),
    t("ui.chatLink.note"),
    { refreshAfterSave: false });
  const live = machineSession(d, () => [catalogOp, linkOp].some(id => operationOf(id)?.state === "pending")
    || linkOf(c.id)?.state === "preparing" || Boolean(linkOf(c.id)?.reconciling && linkOf(c.id)?.state === "active"), draw);
  const peerSelect = el("select", { "aria-label": t("ui.chatLink.peerLabel"), onchange: () => { pairId = peerSelect.value; catalogOp = null; draw(); } });
  const chatSelect = el("select", { "aria-label": t("ui.chatLink.remoteChat") });
  const notice = op => op && op.state !== "done"
    ? el("div", { class: "machine-actions" },
      el("span", { class: op.state === "pending" ? "help" : "form-error", role: op.state === "pending" ? "status" : "alert" },
        `${op.text || operationStates()[op.state] || op.state}${op.error ? ` ${op.error}` : ""}`),
      op.state === "pending" ? button(t("ui.common.refresh"), () => live.reload(), "quiet small", "refresh") : null) : null;

  function linked(link) {
    const pair = machines.peers.find(p => p.pairId === link.pairId);
    const remote = remoteCatalogs.get(link.pairId)?.chats?.find(x => x.id === link.remoteChatId);
    const act = (operation, label, toast) => {
      const control = button(label, async () => {
        if (busy) return;
        busy = true; control.disabled = true;
        try { const next = await command(operation, { chatId: c.id }); showToast(toast(next)); }
        catch (e) { showToast(e.message, true); }
        busy = false;
        await live.reload(); renderMain();
      }, "small");
      control.disabled = busy;
      return control;
    };
    // Resuming asks for a fresh reconciliation first: delivery is not claimed until it is over.
    const resumed = next => next?.reconciling ? t("ui.chatLink.reconcilingNote") : t("ui.chatLink.resumed");
    const reconciling = link.reconciling && link.state === "active";
    // One waiting line: the link request's own failure if it has one, otherwise the preparing or reconciling state.
    const op = operationOf(linkOp);
    const waiting = link.state === "preparing" ? { state: "pending" } : reconciling ? { state: "pending", text: t("ui.chatLink.reconciling") } : null;
    const cancel = ["preparing", "error"].includes(link.state) ? twoStep(`cancel:${c.id}`, t("ui.chatLink.cancel"), t("ui.chatLink.confirmCancel"), async () => {
      await command("bridge.cancel", { chatId: c.id });
      showToast(t("ui.chatLink.cancelled"));
      await live.reload(); renderMain();
    }) : null;
    return [
      el("div", { class: "machine-row" },
        el("div", { class: "machine-name" }, el("strong", {}, peerTitle(pair)), el("small", {}, remote ? t("ui.chatLink.remoteName", { name: remote.name }) : t("ui.chatLink.remoteUnknown"))),
        el("span", { class: `badge ${link.state === "active" && !reconciling ? "green" : link.state === "error" ? "" : "accent"}` }, linkState(link))),
      link.error ? el("p", { class: "form-error", role: "alert" }, link.error) : null,
      notice(op && op.state !== "pending" && op.state !== "done" ? op : waiting),
      el("div", { class: "machine-actions" },
        link.state === "active" ? act("bridge.pause", t("ui.chatLink.pause"), () => t("ui.chatLink.paused")) : null,
        link.state === "paused" ? act("bridge.resume", t("ui.chatLink.resume"), resumed) : null,
        link.state === "error" ? act("bridge.resume", t("ui.chatLink.reconcileResume"), resumed) : null,
        cancel,
        button(t("ui.common.refresh"), () => live.reload(), "quiet", "refresh")),
    ];
  }

  function choose() {
    const peers = (machines?.peers ?? []).filter(peerReady);
    if (!peers.length) return [el("p", {}, t("ui.chatLink.pairFirst")),
      button(t("ui.chatLink.openMachines"), () => { d.close(); void showMachines(); }, "quiet")];
    if (!peers.some(p => p.pairId === pairId)) pairId = peers[0].pairId;
    peerSelect.replaceChildren(...peers.map(p => el("option", { value: p.pairId, selected: p.pairId === pairId }, peerLabel(p))));
    const op = operationOf(catalogOp);
    if (op?.state === "done" && op.result) remoteCatalogs.set(pairId, op.result);
    const catalog = remoteCatalogs.get(pairId);
    const ask = button(catalog ? t("ui.chatLink.refreshCatalog") : t("ui.chatLink.requestCatalog"), async () => {
      if (busy) return;
      busy = true; ask.disabled = true;
      try {
        const started = await command("machine.remote", { pairId, operation: "catalog", args: {} });
        catalogOp = started.operationId;
        if (started.state === "done" && started.result) remoteCatalogs.set(pairId, started.result);
      } catch (e) { showToast(e.message, true); }
      busy = false;
      await live.reload();
    }, catalog ? "quiet" : "");
    ask.disabled = busy || op?.state === "pending";
    const parts = [field(t("ui.chatLink.machine"), peerSelect), el("div", { class: "machine-actions" }, ask), notice(op)];
    if (catalog) {
      const chosen = chatSelect.value;
      // A control chat may be linked too, explicitly; it is marked so it is never taken for a work chat.
      const projects = new Map((catalog.projects ?? []).map(p => [p.id, p.kind === "control" ? t("ui.chatLink.controlProject", { name: projectTitle(p) }) : p.name]));
      const groups = new Map();
      for (const item of catalog.chats ?? []) {
        const key = projects.get(item.projectId) || t("ui.chatLink.noProject");
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(el("option", { value: item.id, selected: item.id === chosen },
          `${item.name}${item.agents?.length ? ` · ${t("ui.project.memberCount", { count: item.agents.length })}` : ""}`));
      }
      chatSelect.replaceChildren(...[...groups].map(([label, options]) => el("optgroup", { label }, options)));
      const connect = button(t("ui.chatLink.connect"), async () => {
        if (!chatSelect.value) { showToast(t("ui.chatLink.chooseChat"), true); return; }
        if (busy) return;
        busy = true; connect.disabled = true;
        try {
          const started = await command("bridge.link", { pairId, chatId: c.id, remoteChatId: chatSelect.value });
          linkOp = started.operationId;
        } catch (e) { showToast(e.message, true); }
        busy = false;
        await live.reload(); renderMain();
      }, "primary", "link");
      connect.disabled = busy;
      parts.push(groups.size ? field(t("ui.chatLink.remoteChat"), chatSelect, t("ui.chatLink.remoteHelp")) : el("p", { class: "help" }, t("ui.chatLink.noRemoteChats")),
        groups.size ? el("p", { class: "dialog-note" }, t("ui.chatLink.addressNote")) : null,
        groups.size ? connect : null, notice(operationOf(linkOp)));
    }
    return parts;
  }

  function draw() {
    if (!live.current()) return;
    if (!machines) {
      body.replaceChildren(el("p", { class: "form-error", role: "alert" }, t("ui.machines.statusUnavailable", { error: failure || t("ui.machines.noAnswer") })),
        button(t("ui.common.refresh"), () => live.reload(), "quiet", "refresh"));
      return;
    }
    if (machines.error) {
      body.replaceChildren(brokenMachines(), button(t("ui.common.refresh"), () => live.reload(), "quiet", "refresh"));
      return;
    }
    const link = linkOf(c.id);
    body.replaceChildren(...(link ? linked(link) : choose()).flat().filter(Boolean));
    live.schedule();
  }
  draw();
}

function connectEvents() {
  source?.close();
  sounds.listen(null);
  thinkingAgents.clear();
  updateThinking();
  const target = selectedChat;
  streamChat = target;
  const cursors = {};
  for (const e of events)
    if (e.chatId === target && Number.isInteger(e.seq))
      cursors[e.agentId] = Math.max(cursors[e.agentId] || 0, e.seq);
  const query = new URLSearchParams({ sounds: "1" });
  if (target) query.set("chat", target);
  if (Object.keys(cursors).length)
    query.set(
      "after",
      Object.entries(cursors)
        .map(([id, seq]) => `${id}:${seq}`)
        .join(","),
    );
  source = new EventSource(`/api/events?${query}`);
  source.onopen = (e) => {
    if (source !== e.currentTarget || target !== selectedChat) return;
    tasksChanged();
    if (typeof refreshTaskControl === "function") refreshTaskControl();
    limits.read();
    sidebar.requestRead();
    if (!connected) {
      connected = true;
      refresh().catch((e) => showToast(e.message, true));
    }
  };
  source.onerror = (e) => {
    if (source !== e.currentTarget || target !== selectedChat) return;
    dictation.cancel();
    sounds.listen(null);
    thinkingAgents.clear();
    if (connected) {
      connected = false;
      renderMain();
    }
  };
  source.addEventListener("sound", e => {
    if (source !== e.currentTarget || !connected) return;
    const cue = JSON.parse(e.data);
    // Settings precede their cues on this stream. A faster HTTP response
    // may already have superseded a cue that was in transit.
    const choice = state.sounds?.[cue.kind];
    if (!choice || (choice.enabled && choice.path === cue.path)) sounds.notify(cue);
  });
  source.addEventListener("thinking", e => {
    if (source !== e.currentTarget || target !== selectedChat || !connected) return;
    const { chatId, agentId, active } = JSON.parse(e.data);
    if (chatId !== target) return;
    if (active) thinkingAgents.add(agentId);
    else thinkingAgents.delete(agentId);
    if (agentId === selectedAgent) updateThinking();
  });
  source.addEventListener("agent", (e) => {
    if (source !== e.currentTarget) return;
    try {
      const event = JSON.parse(e.data);
      if (event.type === "turn-completed") window.dispatchEvent(new CustomEvent("comparison-change",{detail:event.chatId}));
      if (target === selectedChat && event.chatId === target && event.agentId) {
        if (
          event.seq === null ||
          !events.some(
            (x) => x.agentId === event.agentId && x.seq === event.seq,
          )
        )
          events.push(event);
        // Other tabs render their accumulated events when selected.
        if (event.agentId !== selectedAgent) return;
        if (event.data?.code === 'question-result') return; // state follows and rebuilds the transcript
        if (!renderTimer)
          renderTimer = setTimeout(() => {
            renderTimer = null;
            renderTranscript();
          }, 80);
      }
    } catch {}
  });
  source.addEventListener("state", event => {
    if (source !== event.currentTarget || target !== selectedChat) return;
    // The server emits the first state after replaying this chat's history.
    historyReady = target;
    let update;
    try { update = JSON.parse(event.data); } catch { /* General state update. */ }
    const { scope, chatId, thinking, soundChannel } = update ?? {};
    if (update?.dictationGeneration !== undefined) dictation.observeGeneration(update.dictationGeneration);
    if (soundChannel) sounds.listen(soundChannel);
    if (update?.appearance) applyAppearanceSettings(update);
    if (scope === 'appearance') return;
    if (update?.sounds) applySoundSettings(update);
    if (scope === 'sounds') return;
    if (scope === 'dictation') {
      if (update.unloaded) dictation.unloaded(update.id);
      if (update.minutes !== undefined) state.dictationMinutes = update.minutes;
      return;
    }
    if (Array.isArray(thinking)) {
      thinkingAgents.clear();
      for (const id of thinking) thinkingAgents.add(id);
      updateThinking();
    }
    if (scope === 'sidebar') { sidebar.requestRead(); return; }
    if (scope === 'limits') { limits.read(); return; }
    if (scope === 'tasks') {
      const { revision } = update;
      tasksChanged(chatId, revision);
      window.dispatchEvent(new CustomEvent("comparison-change",{detail:chatId}));
      if (typeof refreshTaskControl === "function") refreshTaskControl(chatId);
      return;
    }
    deliveryRefresh?.(chatId);
    scheduleRefresh();
  });
}
$("#collapse-projects").append(icon("collapseAll"));
$("#expand-projects").append(icon("expandAll"));
$("#collapse-projects").onclick = () => foldAllProjects(true);
$("#expand-projects").onclick = () => foldAllProjects(false);
$("#new-project").onclick = () => editProject();
$("#retained-button").onclick = () => showRetained({ el, button, api });
$("#environment-button").onclick = showEnvironment;
$("#telegram-button").onclick = showTelegramSettings;
$("#machines-button").onclick = () => showMachines();
$("#home-link").onclick = (e) => {
  e.preventDefault();
  selectedProject = selectedChat = selectedAgent = null;
  remember();
  renderSidebar();
  renderMain();
  connectEvents();
};
// A cold launch must wait for the previous Set-Cookie, even in the first two
// windows of a new profile. Never redeem the one-use key outside that lock.
async function exchangeWindowKey(key, locks = navigator.locks, timeoutMs = 15000) {
  if (typeof locks?.request !== "function")
    throw Object.assign(new Error(t("ui.boot.webLocks")), { code: "web-locks-unavailable" });
  return locks.request("editor-login", async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const auth = await api("/api/auth", "POST", { key }, { signal: controller.signal });
      if (!auth?.attachmentKey) throw new Error(t("ui.boot.loginIncomplete"));
      return auth;
    } catch (error) {
      if (controller.signal.aborted) throw new Error(t("ui.boot.loginIncomplete"));
      throw error;
    } finally {
      clearTimeout(timer);
    }
  });
}

async function boot() {
  try {
    await loadCatalogs();
    localizeChrome();
    const key = new URLSearchParams(location.hash.slice(1)).get("key");
    if (key) {
      const auth = await exchangeWindowKey(key);
      sessionStorage.setItem('attachment-key', auth.attachmentKey || '');
      history.replaceState(null, "", location.pathname);
    }
    const windowKey = sessionStorage.getItem('attachment-key');
    setAttachmentKey(windowKey);
    sounds.setWindowKey(windowKey);
    dictation.setWindowKey(windowKey);
    try {
      const selection = JSON.parse(sessionStorage.getItem("selection"));
      if (selection) {
        selectedProject = selection.selectedProject;
        selectedChat = selection.selectedChat;
        selectedAgent = selection.selectedAgent;
      }
    } catch {}
    await refresh();
    const catalog = await api("/api/catalog");
    limits.read();
    state.providers = providers(catalog.providers);
    renderSidebar();
    renderMain();
    // Once, for the neighbours' chat catalogs; the chat buttons already came with the state.
    loadMachines().catch(() => {});
  } catch (e) {
    renderTools([]);
    $("#main").replaceChildren(
      el(
        "div",
        { class: "error-state" },
        el("h2", {}, t("ui.boot.failed")),
        el("p", {}, e.message),
        e.code === "web-locks-unavailable" ? null : el("p", {}, t("ui.boot.reopen")),
        e.code === "web-locks-unavailable" ? null : button(t("ui.boot.retry"), event => {
          // A failed attempt renders a fresh button. Never queue a second use of this window's key.
          if (event.currentTarget.disabled) return;
          event.currentTarget.disabled = true;
          boot();
        }, "primary", "refresh"),
      ),
    );
    composerResize.mount();
  }
}
boot();
