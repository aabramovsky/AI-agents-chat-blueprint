import { parseLinks } from "./links.js";
import { revealInDesktop, readClipboardInDesktop, filePathsInDesktop, pickFolderInDesktop } from "./desktop.js";
import { AttachmentDrafts, attachmentCaption, previewUrl, setAttachmentKey } from "./attachments.js";
import { canonicalPermission, permissionOptions } from "./permission-modes.js";

const $ = (selector) => document.querySelector(selector);
const icons = {
  folder:
    '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  chat: '<path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8A8.5 8.5 0 0 1 8.7 3.9a8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z"/>',
  play: '<path d="m8 5 11 7-11 7Z"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  arrow: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
  settings:
    '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>',
  refresh:
    '<path d="M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-2l2 3M4 16l2 3a7 7 0 0 0 12-2"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
  external: '<path d="M14 3h7v7M21 3l-9 9M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5"/>',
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
    else if (k === "checked" || k === "disabled") n[k] = v;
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
function avatar(a, size = "avatar") {
  return el(
    "span",
    { class: `${size} ${a.provider || ""}` },
    (a.name || a.id || "?").slice(0, 2).toUpperCase(),
  );
}
function dot(state) {
  return el("span", {
    class: `status-dot ${state || ""}`,
    title: statusNames[state] || state || "Не запущен",
    "aria-hidden": "true",
  });
}
const statusNames = {
  draft: "Не запущен",
  stopped: "Остановлен",
  starting: "Запускается",
  running: "Работает",
  busy: "Работает",
  idle: "На связи",
  waiting: "Ждёт ответа",
  approval: "Нужно разрешение",
  error: "Ошибка",
  interrupted: "Прерван",
  completed: "Ход завершён",
  resuming: "Восстанавливается",
  stopping: "Останавливается",
  failed: "Ошибка",
  "waiting-approval": "Нужно разрешение",
  "needs-recovery": "Контекст недоступен",
  disconnected: "Нет связи с редактором",
};
let state = { projects: [], chats: [], providers: [] },
  selectedProject = null,
  selectedChat = null,
  selectedAgent = null,
  events = [],
  connected = true,
  source = null,
  streamChat,
  renderTimer,
  toastTimer,
  refreshTimer,
  deliveryRefresh = null,
  modalBusy = false;
const drafts = new Map();
const sending = new Set();
const attachmentDrafts = new AttachmentDrafts({
  changed: key => { if (key === `${selectedChat}/${currentAgent()?.id}`) renderMain(); },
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
    el("button", { type: "button", class: "attachment-open", onclick: open, "aria-label": `Показать путь: ${file.name}` },
      file.mode === "image" ? el("img", { src: previewUrl(chatId, file.id), alt: file.name, loading: "lazy" }) : icon("folder"),
      el("span", {}, el("strong", {}, file.name), el("small", {}, attachmentCaption(file)))),
    remove ? el("button", { type: "button", class: "icon-button", onclick: remove, "aria-label": `Убрать ${file.name}` }, icon("close")) : null);
}

function permissionControl(c, a) {
  const key = `${c.id}/${a.id}`;
  const live = ["idle", "busy", "waiting-approval"].includes(a.state);
  const p = a.permissionState || {};
  const selected = canonicalPermission(a.provider, a.permissions);
  const options = a.permissionOptions || permissionOptions(a.provider);
  const label = mode => options.find(option => option.value === mode)?.label || (mode === "custom" ? "Особые настройки провайдера" : mode || "ещё не подтверждён");
  const displayed = live ? p.pending || p.effective || selected : selected;
  const changing = a.permissionChanging || permissionRequests.has(key);
  const select = el("select", {
    id: "agent-permissions", "aria-label": `Разрешения: ${a.name}`,
    disabled: Boolean(c.storageFault) || changing || ["starting", "stopping"].includes(c.state) || a.state === "starting",
    onchange: async event => {
      const permissions = event.target.value;
      permissionRequests.add(key);
      event.target.disabled = true;
      try { await api(`/api/chats/${c.id}/agents/${a.id}/permissions`, "POST", { permissions }); }
      catch (error) { showToast(error.message, true); }
      finally { permissionRequests.delete(key); await refresh(); }
    },
  }, options.filter(option => !option.legacy || [selected, displayed].includes(option.value)).map(option =>
    el("option", { value: option.value, disabled: option.disabled, title: option.reason || "" }, option.label, option.disabled ? " · недоступно" : "")));
  if (!options.some(option => option.value === displayed)) select.append(el("option", { value: displayed, disabled: true }, label(displayed)));
  select.value = displayed;
  const status = changing ? "Применяем…" : !live ? "Сохранится для следующего запуска"
    : p.pending ? `Сейчас: ${label(p.effective)}. Выбранный режим — со следующего хода.`
    : !p.effective ? "Ожидаем режим от провайдера"
    : selected !== p.effective ? `Фактически: ${label(p.effective)}. Запрошено: ${label(selected)}.`
    : `Провайдер сообщил режим: ${label(p.effective)}`;
  const unavailable = options.filter(option => option.disabled).map(option => `${option.label}: ${option.reason}`).join("\n");
  return el("div", { class: "permissions-bar" },
    el("label", { for: "agent-permissions" }, "Разрешения", select),
    el("span", { class: "permission-status", role: "status", title: unavailable || status }, status),
    el("div", { class: "agent-runtime" },
      el("span", { class: "model-name", title: a.session?.model || a.model }, a.session?.model || a.model || "По умолчанию"),
      a.effort ? el("span", { class: "badge", title: "Уровень рассуждения" }, a.effort) : null,
      ["busy", "running"].includes(a.state) ? button("Прервать ход",
        () => act(`/api/chats/${c.id}/agents/${a.id}/interrupt`), "small quiet", "stop") : null),
    unavailable ? el("details", { class: "permission-unavailable" }, el("summary", {}, "Недоступные режимы"), el("span", {}, unavailable)) : null);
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
      models: (p.models || []).map((m) => ({ ...m, name: m.label })),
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
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok)
    throw new Error(data.error?.message || data.error || `HTTP ${r.status}`);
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
function linkedText(text, context = {}) {
  return parseLinks(text).map((part) => {
    if (part.type === "text") return part.text;
    const web = part.kind === "web";
    let opening = false;
    const activate = async (event) => {
      event.preventDefault();
      if (opening || (event.type === "auxclick" && event.button !== 1)) return;
      if (!web) return showFileLink(part, context);
      opening = true;
      try { await api("/api/links/open", "POST", { target: part.target, action: "browser" }); }
      catch (error) { showToast(error.message, true); }
      finally { opening = false; }
    };
    const control = el(web ? "a" : "button", {
      class: `message-link ${web ? "web-link" : "file-link"}`,
      ...(web ? { href: part.target, rel: "noreferrer noopener", onauxclick: activate } : { type: "button" }),
      title: `${web ? "Открыть в браузере" : "Посмотреть путь к файлу или папке"}\n${part.target}`,
      onclick: activate,
    }, icon(web ? "external" : "folder"), part.label,
    web && part.label !== part.target ? el("span", { class: "link-host" }, ` (${new URL(part.target).host})`) : null);
    if (!web) return control;
    return el("span", { class: "web-link-group" }, control,
      el("button", { type: "button", class: "copy-link", title: "Копировать веб-адрес", "aria-label": `Копировать адрес ${part.target}`, onclick: async () => {
        try { await navigator.clipboard.writeText(part.target); showToast("Адрес скопирован"); }
        catch { showToast("Не удалось скопировать адрес.", true); }
      } }, icon("copy")));
  });
}

async function showFileLink(part, context) {
  const d = el("dialog", { class: "file-link-dialog", "aria-label": "Файл или папка" });
  const content = el("div", { class: "dialog-body" }, el("p", {}, "Проверяю расположение…"));
  const actions = el("div", { class: "dialog-footer" });
  d.append(el("div", { class: "dialog-head" }, el("div", {},
    el("h2", {}, part.label), el("p", {}, "Файл или папка")),
    el("button", { type: "button", class: "icon-button", "aria-label": "Закрыть", onclick: () => d.close() }, icon("close"))), content, actions);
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
    const copy = button("Копировать путь", async () => {
      try { await navigator.clipboard.writeText(link.physicalPath || link.path); showToast("Путь скопирован"); }
      catch { showToast("Выделите путь и скопируйте его через Ctrl+C.", true); }
    }, "", "copy");
    content.replaceChildren(pathField("Полный путь", link.path));
    if (link.requiresNetworkCheck) {
      content.append(el("p", { class: "help" }, `Сетевой узел: ${link.networkHost}. Проверка обратится к этому узлу.`));
      const check = button("Проверить сетевой путь", async () => {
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
      content.append(pathField("Фактический путь (после перехода по символьным ссылкам)", link.physicalPath));
    if (link.base) content.append(el("p", { class: "help" }, `От рабочей папки агента: ${link.base}`));
    if (link.location) content.append(el("p", { class: "help" },
      `Строка ${link.location.line}${link.location.column ? `, столбец ${link.location.column}` : ""}. В Проводнике будет выделен сам файл.`));
    content.append(el("p", { class: link.exists ? "help" : "form-error", role: "status" },
      link.exists ? (link.entryType === "directory" ? "Папка существует." : "Файл существует.") : link.error));
    const revealStatus = el("p", { class: "help", role: "status", hidden: true });
    content.append(revealStatus);
    const reveal = button("Показать в Проводнике", async () => {
      reveal.disabled = true;
      revealStatus.hidden = false;
      revealStatus.className = "help";
      revealStatus.textContent = "Открываю папку в Проводнике…";
      try {
        if (window.__agentsChatReveal && window.chrome?.webview) {
          const current = await api("/api/links/resolve", "POST", data);
          if (!current.exists || current.requiresNetworkCheck) throw new Error(current.error || "Сначала проверьте путь.");
          await revealInDesktop(current.physicalPath);
          revealStatus.textContent = "Проводник открыт на переднем плане.";
        } else {
          await api("/api/links/open", "POST", { ...data, action: "reveal" });
          revealStatus.textContent = "Команда передана Проводнику.";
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
async function refresh() {
  state = await api("/api/state");
  state.projects ??= [];
  state.chats ??= [];
  state.providers = providers(state.providers);
  if (selectedChat && !chat()) selectedChat = null;
  if (selectedProject && !project()) selectedProject = null;
  renderSidebar();
  renderMain();
  if (!source || streamChat !== selectedChat) connectEvents();
}
async function openProject(id) {
  selectedProject = id;
  selectedChat = null;
  selectedAgent = null;
  events = [];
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
  selectedAgent = agents(c)[0]?.id;
  events = [];
  remember();
  renderSidebar();
  renderMain();
  connectEvents();
}
function renderSidebar() {
  const list = $("#project-list");
  list.replaceChildren();
  if (!state.projects.length)
    list.append(
      el(
        "p",
        { class: "sidebar-empty" },
        "Создайте проект и добавьте папки, с которыми будет работать команда.",
      ),
    );
  for (const p of state.projects) {
    const group = el("div", { class: "project-group" });
    group.append(
      el(
        "button",
        {
          type: "button",
          class: `project-row${p.id === selectedProject ? " active" : ""}`,
          onclick: () => openProject(p.id),
          title: p.paths.join("\n"),
        },
        icon("folder"),
        el("span", {}, p.name),
      ),
    );
    for (const c of state.chats.filter((x) => x.projectId === p.id)) {
      group.append(
        el(
          "button",
          {
            type: "button",
            class: `chat-row${c.id === selectedChat ? " active" : ""}`,
            onclick: () => openChat(c.id),
          },
          dot(chatStatus(c)),
          el("span", {}, c.name),
        ),
      );
    }
    if (p.id === selectedProject)
      group.append(
        el(
          "button",
          {
            type: "button",
            class: "chat-row add-chat",
            onclick: () => editChat(null, p.id),
          },
          "+ Новый чат",
        ),
      );
    list.append(group);
  }
  $("#environment-dot").className =
    `status-dot ${state.providers.some((x) => x.available) ? "available" : ""}`;
}
function topbar(parts, actions = []) {
  return el(
    "header",
    { class: "topbar" },
    el(
      "div",
      { class: "breadcrumb" },
      parts.flatMap((part, i) => [
        i ? el("span", { class: "divider" }, "/") : null,
        el(i === parts.length - 1 ? "strong" : "span", {}, part),
      ]),
    ),
    el("div", { class: "topbar-actions" }, actions),
  );
}
// Keep native form controls mounted through SSE refreshes: selection popups and
// the browser's textarea undo stack belong to the existing DOM nodes.
function retainComposer(main, next) {
  const oldSession = main.querySelector('.session'), newSession = next.querySelector('.session');
  const oldArea = oldSession?.querySelector('.composer-area'), newArea = newSession?.querySelector('.composer-area');
  if (!oldArea || !newArea) return false;
  const oldInput = oldArea.querySelector('textarea'), newInput = newArea.querySelector('textarea');
  for (const name of ['disabled', 'readOnly', 'placeholder', 'oninput', 'onkeydown', 'onpaste']) oldInput[name] = newInput[name];
  if (oldInput.value !== newInput.value) oldInput.value = newInput.value;
  newArea.bindInput(oldInput);
  const oldBar = oldArea.querySelector('.permissions-bar'), newBar = newArea.querySelector('.permissions-bar');
  const oldSelect = oldBar.querySelector('select'), newSelect = newBar.querySelector('select');
  oldSelect.disabled = newSelect.disabled;
  oldSelect.onchange = newSelect.onchange;
  if (document.activeElement !== oldSelect) {
    const selectedValue = newSelect.value;
    oldSelect.replaceChildren(...newSelect.childNodes); oldSelect.value = selectedValue;
  } else oldSelect.onblur = () => { oldSelect.onblur = null; refresh().catch(() => {}); };
  for (const child of [...oldBar.children]) if (child.tagName !== 'LABEL') child.remove();
  for (const child of [...newBar.children]) if (child.tagName !== 'LABEL') oldBar.append(child);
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
  for (const child of [...oldSession.children]) if (child !== oldArea) child.remove();
  for (const child of [...newSession.children]) if (child !== newArea) oldSession.insertBefore(child, oldArea);
  for (const child of [...main.children]) if (child !== oldSession) child.remove();
  for (const child of [...next.children]) if (child !== newSession) main.insertBefore(child, oldSession);
  return true;
}
function renderMain() {
  const main = $("#main");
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
        bottom:
          oldLog.scrollHeight - oldLog.clientHeight - oldLog.scrollTop < 90,
      }
    : null;
  const next = el('div');
  if (!connected)
    next.append(
      el(
        "div",
        { class: "offline-banner" },
        "Связь с редактором прервана. Пробуем подключиться снова…",
      ),
    );
  if (state.problems?.length) next.append(el('details', { class: 'offline-banner' },
    el('summary', {}, `Проблемы с данными: ${state.problems.length}. Часть проектов или чатов недоступна.`),
    state.problems.map(problem => el('p', {}, el('strong', {}, problem.path), el('br'), problem.detail))));
  if (chat()) renderChat(next);
  else if (project()) renderProject(next);
  else renderHome(next);
  const key = chat() ? `${selectedChat}/${currentAgent()?.id}` : '';
  if (!key || main.dataset.composerKey !== key || !retainComposer(main, next)) main.replaceChildren(...next.childNodes);
  main.dataset.composerKey = key;
  for (const node of main.querySelectorAll("details[data-item]"))
    if (expanded.has(node.dataset.item)) node.open = true;
  if (isComposer && $("#message-input") && document.activeElement !== $("#message-input")) {
    $("#message-input").focus();
    $("#message-input").setSelectionRange(...selection);
  }
  const log = $("#transcript");
  if (log)
    log.scrollTop = scroll && !scroll.bottom ? scroll.top : log.scrollHeight;
}
function renderHome(main) {
  main.append(topbar(["Рабочее пространство"]));
  main.append(
    el(
      "div",
      { class: "empty-workspace" },
      el("div", { class: "hero-icon" }, icon("chat")),
      el("div", { class: "eyebrow" }, "Агенты работают вместе"),
      el(
        "h1",
        {},
        state.projects.length
          ? "Выберите проект. Продолжите разговор."
          : "Один проект. Вся ваша команда.",
      ),
      el(
        "p",
        { class: "subtitle" },
        "Соберите Codex и Claude в одном рабочем пространстве. Задайте роли, наблюдайте за работой и возвращайтесь к сохранённым разговорам.",
      ),
      button("Создать проект", () => editProject(), "primary large", "plus"),
      el(
        "div",
        { class: "steps" },
        [
          [
            "01",
            "Добавьте папки",
            "Один проект может объединять несколько каталогов.",
          ],
          ["02", "Соберите команду", "Выберите модели, роли и координатора."],
          [
            "03",
            "Начните разговор",
            "У каждого агента своя вкладка и сохранённый контекст.",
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
  main.append(
    topbar(
      ["Проекты", p.name],
      [
        button("Настройки", () => editProject(p), "quiet", "settings"),
        button("Новый чат", () => editChat(null, p.id), "primary", "plus"),
      ],
    ),
  );
  const page = el(
    "div",
    { class: "page-content" },
    el(
      "div",
      { class: "page-heading" },
      el(
        "div",
        {},
        el("div", { class: "eyebrow" }, "Проект"),
        el("h1", {}, p.name),
        el(
          "p",
          { class: "subtitle" },
          "Папки проекта доступны каждому участнику команды.",
        ),
      ),
    ),
    el(
      "div",
      { class: "path-list" },
      p.paths.map((path) =>
        el("span", { class: "path-chip" }, icon("folder"), path),
      ),
    ),
    el("div", { class: "section-label" }, "Чаты проекта"),
  );
  const chats = state.chats.filter((c) => c.projectId === p.id);
  if (!chats.length)
    page.append(
      el(
        "div",
        { class: "empty-card" },
        el("h3", {}, "Здесь появятся ваши команды"),
        el("p", {}, "Создайте чат, выберите агентов и распределите роли."),
        button(
          "Собрать первую команду",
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
                  `${c.agents.length} ${c.agents.length === 1 ? "участник" : "участника"} · ${agents(c).find((a) => a.coordinator)?.name || "Координатор"}`,
                ),
              ),
              el(
                "span",
                { class: "badge" },
                dot(chatStatus(c)),
                statusNames[chatStatus(c)] || chatStatus(c),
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
              el("span", {}, "Открыть чат →"),
            ),
          ),
        ),
      ),
    );
  main.append(page);
}
function renderChat(main) {
  const c = chat(),
    p = project(),
    a = currentAgent();
  if (!a) return;
  selectedAgent = a.id;
  const running = ["running", "starting", "stopping"].includes(c.state);
  const hasContext = c.agents.some((x) => agentState(x, c).sessionId);
  main.append(
    topbar(
      [p?.name || "Проект", c.name],
      [
        button("Переписка", () => openDelivery(c), "quiet", "chat"),
        button("Команда", () => editChat(c), "quiet", "settings"),
        button(
          "Копировать состав",
          () => editChat(null, c.projectId, c),
          "quiet",
          "copy",
        ),
        running
          ? button(
              "Остановить",
              () => act(`/api/chats/${c.id}/stop`),
              "",
              "stop",
            )
          : button(
              hasContext ? "Продолжить чат" : "Запустить чат",
              () => act(`/api/chats/${c.id}/start`),
              "primary",
              "play",
            ),
      ],
    ),
  );
  main.append(
    el(
      "div",
      { class: "agent-tabs", role: "tablist", "aria-label": "Агенты" },
      agents(c).map((x) =>
        el(
          "button",
          {
            type: "button",
            role: "tab",
            "aria-selected": x.id === a.id ? "true" : "false",
            "aria-label": `${x.name}: ${statusNames[connected ? agentState(x, c).status : "disconnected"] || "Не запущен"}`,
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
            el("strong", {}, x.name),
            el(
              "small",
              {},
              x.coordinator
                ? "Координатор"
                : x.provider === "claude"
                  ? "Claude Code"
                  : x.provider === "codex"
                    ? "Codex"
                    : "Тестовый агент",
            ),
          ),
          dot(connected ? agentState(x, c).status : "disconnected"),
        ),
      ),
    ),
  );
  const s = agentState(a, c);
  let session = el("section", {
    class: "session",
    role: "tabpanel",
    "aria-label": `Сессия ${a.name}`,
  });
  if (c.storageFault) session.append(el('div', { class: 'approval-card', role: 'alert' },
    el('strong', {}, c.storageFault.phase === 'stopped' ? 'Хранилище пропало или заменено — этот чат остановлен' : 'Хранилище недоступно — ввод и доставка приостановлены'),
    el('p', {}, c.storageFault.detail || 'Проверьте доступность папки чата.'),
    c.storageFault.interruptErrors?.map(error => el('p', {}, `Не удалось прервать ${error.agentId}: ${error.detail}`)),
    c.storageFault.discardedInputs ? el('p', {}, `При остановке убрано неотправленных сообщений из очереди: ${c.storageFault.discardedInputs}.`) : null,
    c.storageFault.dropped ? el('p', {}, `В журнале будет отмечен пропуск событий: ${c.storageFault.dropped}.`) : null,
    button('Проверить доступность', () => act(`/api/chats/${c.id}/retry-storage`), 'small')));
  if (s.status === "needs-recovery")
    session.append(
      el(
        "div",
        { class: "approval-card" },
        el("strong", {}, "Не удалось восстановить сессию"),
        el(
          "p",
          {},
          "История чата сохранена. Повторите запуск или явно создайте новую сессию для этого участника.",
        ),
        button(
          "Создать новую сессию",
          () =>
            dialog(
              "Новая сессия",
              "Предыдущий контекст недоступен.",
              el(
                "p",
                {},
                "Агент получит исходный промпт и доступ к сообщениям общего чата. Его прежний внутренний контекст не переносится.",
              ),
              async () => {
                await api(
                  `/api/chats/${c.id}/agents/${a.id}/recover`,
                  "POST",
                  {},
                );
              },
              "Создать новую сессию",
            ),
          "small",
        ),
      ),
    );
  const transcript = el("div", {
    class: "transcript",
    id: "transcript",
    "aria-label": `Вывод ${a.name}`,
  });
  fillTranscript(transcript, c, a);
  session.append(transcript);
  const key = `${c.id}/${a.id}`,
    canInput = !c.storageFault && ["idle", "busy", "waiting-approval"].includes(s.status) && !sending.has(key);
  const nativeAttachments = window.__agentsChatAttachments && window.chrome?.webview;
  const redraw = () => { if (`${selectedChat}/${currentAgent()?.id}` === key) renderMain(); };
  async function addFiles(files) {
    if (!canInput || !files.length) return;
    try {
      const list = Array.from(files);
      if (list.length > 10) throw new Error("Можно прикрепить не больше 10 файлов за раз");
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
        if (`${selectedChat}/${currentAgent()?.id}` === key) {
          const input = $("#message-input"); input.focus();
          const caret = current === before ? start + data.text.length : input.value.length;
          input.setSelectionRange(caret, caret);
        }
      }
    } catch (error) { showToast(error.message, true); }
  }
  let textarea = el("textarea", {
    id: "message-input",
    placeholder: `Сообщение для ${a.name}…`,
    "aria-label": `Сообщение для ${a.name}`,
    rows: 2,
    value: drafts.get(key) || "",
    oninput: (e) => drafts.set(key, e.target.value),
    onkeydown: (e) => {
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
  async function send() {
    if (!canInput || sending.has(key) || attachmentDrafts.pending(key)) return;
    const text = textarea.value.trim();
    const attachments = attachmentDrafts.get(key).map(entry => entry.file.id);
    if (!text && !attachments.length) return;
    sending.add(key); redraw();
    try {
      await api(`/api/chats/${c.id}/agents/${a.id}/input`, "POST", { text, attachments });
      drafts.delete(key);
      attachmentDrafts.clear(key);
      await refresh();
    } catch (e) {
      showToast(e.message, true);
    } finally { sending.delete(key); redraw(); }
  }
  const fileInput = el("input", { type: "file", multiple: "", hidden: "", onchange: e => addFiles(e.target.files) });
  const attach = button("Прикрепить", () => fileInput.click(), "small quiet", "plus");
  attach.disabled = !canInput;
  const attachmentList = el("div", { class: "attachment-list", "aria-label": "Вложения к сообщению" },
    attachmentDrafts.get(key).map(entry => entry.pending
      ? el("div", { class: "attachment-card pending", role: "status" }, el("span", {}, `Добавляем ${entry.name}…`),
          button("Убрать", () => attachmentDrafts.remove(key, entry), "small quiet"))
      : attachmentCard(entry.file, c.id, a.id, sending.has(key) ? null : () => attachmentDrafts.remove(key, entry))));
  const composer = el(
    "div",
    { class: "composer-area" },
    permissionControl(c, a),
    el(
      "div",
      { class: "composer" },
      attachmentList,
      textarea,
      el(
        "div",
        { class: "composer-footer" },
        fileInput, attach,
        el(
          "span",
          {},
          ["busy", "running"].includes(s.status)
            ? "Уточнение для текущей работы агента"
            : sending.has(key) ? "Отправляем…" : canInput
              ? "Только этому агенту"
              : c.storageFault ? "Проверьте доступность хранилища" : "Запустите чат, чтобы продолжить",
        ),
        el(
          "button",
          {
            type: "button",
            class: "send-button",
            "aria-label": "Отправить сообщение",
            title: "Отправить · Ctrl+Enter",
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
        " — отправить · Ctrl+V или перетащите файлы сюда",
      ),
      el(
        "span",
        {},
        s.sessionId ? "Сессия сохранена" : "Контекст появится после запуска",
      ),
    ),
  );
  textarea.disabled = Boolean(c.storageFault) || !["idle", "busy", "waiting-approval"].includes(s.status);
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
  const names = new Map(c.agents.map((agent) => [agent.id, agent.name]));
  const nameOf = (id) => names.get(id) || id;
  const d = el("dialog", {
    class: "delivery-dialog",
    "aria-labelledby": "delivery-title",
  });
  const list = el("div", { class: "dialog-body delivery-list" }, "Загрузка сообщений…");
  const status = el("p", { class: "delivery-update", role: "status" });
  const controller = new AbortController();
  let timer, busy = false, previous = null;
  const reasons = {
    due: "Ожидает передачи", busy: "После текущего хода", offered: "Ожидает чтения агентом",
    stopped: "Агент остановлен",
    superseded: "Заменено новым сообщением", withdrawn: "Отозвано автором", "before-join": "До подключения участника",
    inline: "Передано в сессию", read: "Прочитано командой чата", ack: "Отмечено полученным",
  };
  const refreshButton = button("Обновить", () => update(), "small", "refresh");
  d.append(
    el("div", { class: "dialog-head" },
      el("div", {},
        el("h2", { id: "delivery-title" }, "Переписка команды"),
        el("p", {}, "Фактические адресаты и состояние доставки. Передача в сессию не означает выполнение поручения."),
      ),
      button("Закрыть", () => d.close(), "quiet", "close"),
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
  deliveryRefresh = () => {
    if (!busy) { clearTimeout(timer); timer = setTimeout(update, 300); }
  };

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
        const cards = [...data.messages].reverse().map((message) => {
          const types = { question: "Вопрос", answer: "Ответ", note: "Информация", status: "Статус", "review-request": "Запрос проверки", review: "Проверка", summary: "Итог" };
          return el("article", { class: "delivery-message" },
            el("div", { class: "delivery-message-heading" },
              el("strong", {}, nameOf(message.from)),
              el("span", { class: "badge" }, types[message.type] || message.type),
              el("time", {}, `Опубликовано ${new Date(message.at).toLocaleString("ru-RU")}`),
            ),
            el("div", { class: "delivery-recipients" },
              message.recipients.map((recipient) => el("span", {
                class: `delivery-recipient ${["received", "skipped"].includes(recipient.status) ? recipient.status : "pending"}`,
                title: recipient.at ? new Date(recipient.at).toLocaleString("ru-RU") : "",
              }, `${nameOf(recipient.id)} · ${reasons[recipient.reason] || (recipient.status === "received" ? "Передано в сессию" : recipient.status === "skipped" ? "Не подлежит доставке" : "Ожидает передачи")}`)),
            ),
            el("p", { class: "delivery-text" }, linkedText(message.text, { chatId: c.id, agentId: message.from })),
            message.truncated ? el("p", { class: "help" }, "Показаны первые 6000 знаков. Полный текст сохранён в чате.") : null,
            el("div", { class: "delivery-message-footer" },
              el("span", {}, `Тема: ${message.thread}`),
              message.needsReply ? el("span", {}, "Нужен ответ") : null,
              message.urgent ? el("span", {}, "Срочно") : null,
            ),
          );
        });
        list.replaceChildren(...(cards.length ? cards : [el("p", { class: "help" }, "Сообщений команды пока нет.")]));
        list.scrollTop = top;
      }
      status.textContent = `Показано ${data.messages.length} из ${data.total} · обновляется автоматически`;
      status.classList.remove("error");
    } catch (error) {
      if (!controller.signal.aborted) {
        status.textContent = `Не удалось обновить: ${error.message}`;
        status.classList.add("error");
      }
    } finally {
      busy = false;
      refreshButton.disabled = false;
      if (d.open) timer = setTimeout(update, 10000);
    }
  }
  update();
}

function fillTranscript(transcript, c, a) {
  const s = agentState(a, c);
  const log = events.filter((e) => e.agentId === a.id && e.chatId === c.id);
  if (!log.length)
    transcript.append(
      el(
        "div",
        { class: "session-empty" },
        avatar(a),
        el(
          "h3",
          {},
          `${a.name} ${s.sessionId ? "готов продолжить" : "ждёт запуска"}`,
        ),
        el(
          "p",
          {},
          s.sessionId
            ? "История сессии сохранена. Продолжите чат, чтобы вернуться к работе."
            : "После запуска здесь появится работа агента. Вы сможете отправлять ему сообщения и уточнять задачу.",
        ),
        a.prompt ? el("div", { class: "role-preview" }, a.prompt) : null,
      ),
    );
  else for (const e of groupEvents(log)) transcript.append(renderEvent(e, a));
  if (s.error)
    transcript.append(renderEvent({ type: "error", text: s.error }, a));
  for (const approval of s.approvals || [])
    transcript.append(renderApproval(approval, c, a));
}
function renderTranscript() {
  const transcript = $("#transcript"),
    c = chat(),
    a = currentAgent();
  if (!transcript || !c || !a) return;
  const bottom =
    transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop <
    90;
  const top = transcript.scrollTop;
  const expanded = new Set(
    [...transcript.querySelectorAll("details[open][data-item]")].map(
      (node) => node.dataset.item,
    ),
  );
  transcript.replaceChildren();
  fillTranscript(transcript, c, a);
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
      } else Object.assign(item, d, { text: d.output || "" });
    } else if (e.type === "input") {
      out.push({ ...e, ...d, type: "input" });
    } else if (e.type === "notice") {
      out.push({ ...e, ...d, type: d.level === "error" ? "error" : "system" });
    } else if (e.type === "turn-completed" && d.outcome !== "ok") {
      out.push({
        ...e,
        type: d.outcome === "failed" ? "error" : "system",
        text: d.error || "Ход прерван",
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
          ? "Рассуждение"
          : `${e.title || e.name || "Действие агента"}${e.status === "started" ? " · выполняется" : e.status === "failed" ? " · ошибка" : ""}`,
      ),
      el("pre", {}, text),
    );
  if (["status", "system"].includes(e.type))
    return el(
      "div",
      { class: "message system" },
      dot(e.status),
      el("span", {}, text),
    );
  const isUser = e.type === "user" || e.type === "input";
  const inputAuthor =
    e.source === "chat"
      ? "Общий чат"
      : e.source === "system"
        ? "Задача и инструкции"
        : "Вы";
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
          isUser ? inputAuthor : e.type === "error" ? "Ошибка" : a.name,
        ),
        e.at
          ? el(
              "time",
              {},
              new Date(e.at).toLocaleTimeString("ru-RU", {
                hour: "2-digit",
                minute: "2-digit",
              }),
            )
          : null,
      ),
      text || !e.attachments?.length ? el("div", { class: "message-text" }, linkedText(text, { chatId: chat()?.id, agentId: a.id })) : null,
      e.attachments?.length ? el("div", { class: "attachment-list" }, e.attachments.map(file => attachmentCard(file, chat()?.id, a.id))) : null,
    ),
  );
}
function renderApproval(request, c, a) {
  return el(
    "div",
    { class: "approval-card" },
    el("strong", {}, "Агенту нужно ваше решение"),
    el("p", {}, request.title || request.tool || "Разрешение действия"),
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
        "Разрешить",
        () =>
          act(`/api/chats/${c.id}/agents/${a.id}/decision`, {
            id: request.approvalId || request.id,
            decision: "allow",
          }),
        "primary small",
      ),
      button(
        "Отклонить",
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
  saveLabel = "Сохранить",
  note = "",
) {
  const d = $("#editor-dialog");
  d.replaceChildren();
  const error = el("div", { class: "form-error", role: "alert", hidden: "" });
  const save = button(
    saveLabel,
    async () => {
      if (modalBusy) return;
      modalBusy = true;
      save.disabled = true;
      error.hidden = true;
      try {
        await onSave();
        d.close();
        await refresh();
      } catch (e) {
        error.textContent = e.message;
        error.hidden = false;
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
        el("h2", { id: "dialog-title" }, title),
        el("p", {}, description),
      ),
      el(
        "button",
        {
          type: "button",
          class: "icon-button",
          "aria-label": "Закрыть",
          onclick: () => d.close(),
        },
        icon("close"),
      ),
    ),
    el("div", { class: "dialog-body" }, error, body),
    el(
      "div",
      { class: "dialog-footer" },
      el("p", { class: "dialog-note" }, note),
      el(
        "div",
        {},
        button("Отмена", () => d.close()),
        save,
      ),
    ),
  );
  if (!d.open) d.showModal();
  return d;
}
function removeEntry(kind, entry) {
  dialog('Убрать из списка', entry.name,
    el('p', {}, 'Файлы останутся в хранилище в папке .removed. Переписка, журналы и вложения сохранятся; прежнее имя папки не будет выдано другому чату.'),
    async () => {
      const result = await api(`/api/${kind}/${entry.id}`, 'DELETE');
      await refresh();
      // Show the actual returned location after the confirmation dialog has closed.
      setTimeout(() => {
        if (result.removed?.path) showFileLink({ kind: 'file', target: result.removed.path, label: 'Сохранённые файлы' });
        else showToast('Запись убрана из списка. Папка уже недоступна.');
      }, 0);
    }, 'Убрать, сохранив файлы');
}
function editProject(p) {
  const rootsLocked = p && state.chats.some(c => c.projectId === p.id && c.state !== 'stopped');
  const name = el("input", {
    value: p?.name || "",
    placeholder: "Например, новый продукт",
    maxlength: 120,
  });
  const pathBox = el("div");
  const pickerError = el("p", { class: "form-error", role: "alert", hidden: true });
  const pickerButtons = new Set();
  let selectingFolder = false;
  function pathRow(value = "") {
    const input = el("input", {
      value,
      placeholder: "P:\\Projects\\my-project",
      "aria-label": "Путь к папке проекта",
    });
    const choose = button("Выбрать", async () => {
      if (selectingFolder) return;
      selectingFolder = true;
      for (const b of pickerButtons) b.disabled = true;
      choose.textContent = "Выбор папки…";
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
        choose.textContent = "Выбрать";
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
          "aria-label": "Убрать папку",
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
  const addFolder = button('Добавить папку', () => pathRow(), 'quiet', 'plus');
  addFolder.disabled = Boolean(rootsLocked);
  const body = el(
    "div",
    {},
    field("Название проекта", name),
    el(
      "div",
      { class: "field" },
      el("span", {}, "Папки проекта"),
      pathBox,
      pickerError,
      addFolder,
      el(
        "small",
        { class: "help" },
        rootsLocked ? 'Остановите все чаты проекта, чтобы изменить папки. Название можно менять сейчас.' : "Агенты получат все пути и инструкцию прочитать AGENTS.md в каждой папке.",
      ),
    ),
  );
  if (p) {
    const remove = button('Убрать проект из списка', () => removeEntry('projects', p), 'quiet');
    remove.disabled = state.chats.some(c => c.projectId === p.id);
    body.append(remove);
  }
  dialog(
    p ? "Настройки проекта" : "Новый проект",
    "Объедините нужные папки в одном рабочем пространстве.",
    body,
    async () => {
      const paths = [...pathBox.querySelectorAll("input")]
        .map((x) => x.value.trim())
        .filter(Boolean);
      if (!name.value.trim()) throw new Error("Укажите название проекта.");
      if (!paths.length)
        throw new Error("Добавьте хотя бы одну папку проекта.");
      const r = await api("/api/projects", "POST", {
        ...(p ? { id: p.id } : {}),
        name: name.value.trim(),
        paths,
      });
      selectedProject = r.project?.id || r.id || p?.id;
      selectedChat = null;
      remember();
    },
    "Сохранить проект",
  );
}
function providerOptions() {
  return state.providers.filter((p) => p.available);
}
function editChat(c, projectId = selectedProject, copy) {
  if (!projectId) return editProject();
  const initial = c || copy;
  const name = el("input", {
    value: c?.name || (copy ? `${copy.name} — копия` : ""),
    placeholder: "Например, архитектура и реализация",
    maxlength: 120,
  });
  let members = structuredClone(initial?.agents || []).map((a) => ({ ...a }));
  if (!members.length) {
    const available = providerOptions();
    members = [
      {
        id: "coordinator",
        name: "Координатор",
        provider: available[0]?.id || "codex",
        model: available[0]?.models?.[0]?.id || "",
        effort: "high",
        prompt:
          "Координируй работу команды. Общайся с владельцем, распределяй задачи и собирай результаты.",
        coordinator: true,
        permissions: "full",
      },
    ];
  }
  members = members.map(
    ({
      id,
      name,
      provider,
      model,
      effort,
      prompt,
      coordinator,
      permissions,
    }) => ({
      id,
      name,
      provider,
      model,
      effort,
      prompt,
      coordinator,
      permissions: permissions || "full",
    }),
  );
  const list = el("div", { class: "team-list" });
  const locked = !!c && c.state !== 'stopped';
  function draw() {
    list.replaceChildren();
    members.forEach((member, index) => {
      const provider = state.providers.find((p) => p.id === member.provider);
      const models = provider?.models || [];
      if (!member.model && models.length) member.model = models[0].id;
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
            `Участник ${index + 1}`,
          ),
          el("label", { class: "coordinator-select" }, radio, "Координатор"),
          el(
            "button",
            {
              type: "button",
              class: "icon-button",
              "aria-label": `Убрать участника ${index + 1}`,
              disabled: locked || members.length === 1,
              onclick: () => {
                members.splice(index, 1);
                if (!members.some((x) => x.coordinator))
                  members[0].coordinator = true;
                draw();
              },
            },
            icon("close"),
          ),
        ),
      );
      const memberName = el("input", {
        value: member.name,
        maxlength: 80,
        disabled: locked,
        oninput: (e) => (member.name = e.target.value),
      });
      const providers = el(
        "select",
        {
          "aria-label": `Среда участника ${index + 1}`,
          disabled: locked,
          onchange: (e) => {
            member.provider = e.target.value;
            member.model = "";
            member.permissions = "full";
            draw();
          },
        },
        state.providers.map((p) =>
          el(
            "option",
            { value: p.id, disabled: !p.available },
            p.name || p.id,
            p.available ? "" : " · не найден",
          ),
        ),
      );
      providers.value = member.provider;
      const model = el(
        "select",
        {
          "aria-label": `Модель участника ${index + 1}`,
          disabled: locked,
          onchange: (e) => {
            member.model = e.target.value;
            draw();
          },
        },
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
          "aria-label": `Уровень reasoning участника ${index + 1}`,
          disabled: locked,
          onchange: (e) => (member.effort = e.target.value),
        },
        efforts.map((x) => el("option", { value: x }, x)),
      );
      effort.value = member.effort;
      const prompt = el("textarea", {
        value: member.prompt || "",
        placeholder: "Роль, задача, ограничения и ожидаемый результат…",
        disabled: locked,
        oninput: (e) => (member.prompt = e.target.value),
      });
      const permissions = el(
        "select",
        {
          disabled: locked,
          "aria-label": `Разрешения участника ${index + 1}`,
          onchange: (e) => {
            member.permissions = e.target.value;
          },
        },
        permissionOptions(member.provider)
          .filter(option => !option.legacy || option.value === member.permissions)
          .map(({ value, label }) => el("option", { value }, label)),
      );
      member.permissions = canonicalPermission(member.provider, member.permissions);
      permissions.value = member.permissions;
      card.append(
        field("Имя в чате", memberName),
        el(
          "div",
          { class: "team-controls" },
          field("Среда", providers),
          field("Модель", model),
          field("Reasoning", effort),
        ),
        field("Входной промпт", prompt),
        field("Разрешения", permissions),
      );
      list.append(card);
    });
  }
  draw();
  const body = el(
    "div",
    {},
    field("Название чата", name),
    el("div", { class: "section-label" }, "Команда"),
    list,
    el(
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
            name: `Агент ${members.length + 1}`,
            provider: p?.id || "claude",
            model: p?.models?.[0]?.id || "",
            effort: "high",
            prompt: "",
            coordinator: false,
            permissions: "full",
          });
          draw();
        },
      },
      "+ Добавить агента",
    ),
  );
  if (c) {
    const remove = button('Убрать чат из списка', () => removeEntry('chats', c), 'quiet');
    remove.disabled = locked;
    body.append(remove);
  }
  dialog(
    c ? "Команда чата" : "Новый чат",
    "Одна вкладка на агента. Координатор всегда находится первым слева.",
    body,
    async () => {
      if (!name.value.trim()) throw new Error("Укажите название чата.");
      if (!members.every((x) => x.name.trim() && x.model))
        throw new Error("Укажите имя и модель каждого участника.");
      const r = await api(
        c ? `/api/chats/${c.id}` : "/api/chats",
        c ? "PATCH" : "POST",
        {
          name: name.value.trim(),
          projectId,
          ...(locked ? {} : { agents: members }),
        },
      );
      selectedChat = r.chat?.id || r.id || c?.id;
      selectedProject = projectId;
      selectedAgent = members.find((x) => x.coordinator)?.id;
      events = c ? events : [];
      source?.close();
      source = null;
      remember();
    },
    "Сохранить чат",
    locked
      ? "Остановите чат, чтобы изменить команду. Для отдельного диалога используйте «Копировать состав»."
      : c ? "Смена среды или повторное добавление участника потребует явного восстановления его сессии. Изменённый входной промпт получит только новая сессия."
        : "Сохранение создаёт состав команды. Агенты начнут работать после нажатия «Запустить чат».",
  );
}
async function showEnvironment() {
  const body = el("div");
  function draw() {
    body.replaceChildren();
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
              p.available ? "Доступен" : "Не найден",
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
        "Обновить список",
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
          el("dt", {}, "Проекты и сохранённые чаты"),
          el("dd", {}, state.dataDir),
        ),
      );
  }
  draw();
  dialog(
    "Среда и модели",
    "Используются установленные на этой машине Codex и Claude.",
    body,
    async () => {},
    "Готово",
    "Вход в аккаунт выполняется в соответствующем CLI. Редактор не хранит ваши пароли.",
  );
}
function connectEvents() {
  source?.close();
  const target = selectedChat;
  streamChat = target;
  const cursors = {};
  for (const e of events)
    if (e.chatId === target && Number.isInteger(e.seq))
      cursors[e.agentId] = Math.max(cursors[e.agentId] || 0, e.seq);
  const query = new URLSearchParams();
  if (target) query.set("chat", target);
  if (Object.keys(cursors).length)
    query.set(
      "after",
      Object.entries(cursors)
        .map(([id, seq]) => `${id}:${seq}`)
        .join(","),
    );
  source = new EventSource(`/api/events?${query}`);
  source.onopen = () => {
    if (!connected) {
      connected = true;
      refresh().catch((e) => showToast(e.message, true));
    }
  };
  source.onerror = () => {
    if (connected) {
      connected = false;
      renderMain();
    }
  };
  source.addEventListener("agent", (e) => {
    try {
      const event = JSON.parse(e.data);
      if (target === selectedChat && event.chatId === target && event.agentId) {
        if (
          event.seq === null ||
          !events.some(
            (x) => x.agentId === event.agentId && x.seq === event.seq,
          )
        )
          events.push(event);
        if (!renderTimer)
          renderTimer = setTimeout(() => {
            renderTimer = null;
            renderTranscript();
          }, 80);
      }
    } catch {}
  });
  source.addEventListener("state", () => {
    deliveryRefresh?.();
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => refresh().catch(() => {}), 150);
  });
}
$("#new-project").onclick = () => editProject();
$("#environment-button").onclick = showEnvironment;
$("#home-link").onclick = (e) => {
  e.preventDefault();
  selectedProject = selectedChat = selectedAgent = null;
  remember();
  renderSidebar();
  renderMain();
  connectEvents();
};
async function boot() {
  try {
    const key = new URLSearchParams(location.hash.slice(1)).get("key");
    if (key) {
      const auth = await api("/api/auth", "POST", { key });
      sessionStorage.setItem('attachment-key', auth.attachmentKey || '');
      history.replaceState(null, "", location.pathname);
    }
    setAttachmentKey(sessionStorage.getItem('attachment-key'));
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
    state.providers = providers(catalog.providers);
    renderSidebar();
    renderMain();
  } catch (e) {
    $("#main").replaceChildren(
      el(
        "div",
        { class: "error-state" },
        el("h2", {}, "Не удалось открыть редактор"),
        el("p", {}, e.message),
        el(
          "p",
          {},
          "Откройте приложение через launch-editor ещё раз, чтобы восстановить подключение.",
        ),
        button("Повторить", boot, "primary", "refresh"),
      ),
    );
  }
}
boot();
