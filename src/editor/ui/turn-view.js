import { t, formatDateTime, formatCount } from "./i18n.js";
import { displayCost } from "./limits.js";
import { messageActions } from "./message-actions.js";

const labels = {
  input: "ui.turn.input", system: "ui.turn.system", owner: "ui.turn.owner", chat: "ui.turn.chat",
  tool: "ui.turn.tool", notice: "ui.turn.notice", approval: "ui.turn.approval",
  turn: "ui.turn.turn", steer: "ui.turn.steer", sent: "ui.turn.sent", accepted: "ui.turn.accepted",
  admitted: "ui.turn.admitted", rejected: "ui.turn.rejected", cancelled: "ui.turn.cancelled",
  retry: "ui.turn.retry", unknown: "ui.turn.unconfirmed", confirmed: "ui.turn.confirmed",
  approximate: "ui.turn.approximate", reference: "ui.turn.reference", copy: "ui.turn.copy", image: "ui.turn.image",
  ok: "ui.turn.ok", interrupted: "ui.turn.interrupted", failed: "ui.turn.failed",
  started: "ui.turn.started", completed: "ui.turn.completed", allow: "ui.turn.allow", deny: "ui.turn.deny",
};
const label = key => Object.hasOwn(labels, key) ? t(labels[key]) : "—";
const time = value => value && Number.isFinite(Date.parse(value))
  ? formatDateTime(value, { dateStyle: "short", timeStyle: "medium" }) : "—";
const count = n => n == null ? "—" : formatCount(n);
const pair = p => [p?.model, p?.effort].filter(Boolean).join(" / ") || "—";

export function metrics(el, header) {
  const u = header.usage;
  const total = u && u.input + u.output;
  const steps = new Map();
  for (const step of header.modelSteps) {
    const model = step.model || "—";
    const group = steps.get(model) || { measured: 0, total: 0, input: 0, output: 0 };
    group.total++;
    if (step.usage) {
      group.measured++;
      group.input += step.usage.input;
      group.output += step.usage.output;
    }
    steps.set(model, group);
  }
  const values = [
    [t("ui.tokens.input"), count(u?.input)], [t("ui.tokens.cached"), count(u?.cached)],
    [t("ui.tokens.cacheShare"), u?.input ? formatCount(u.cached / u.input, { style: "percent", maximumFractionDigits: 1 }) : "—"],
    [t("ui.turn.fresh"), count(u && u.input - u.cached)], [t("ui.tokens.output"), count(u?.output)],
    [t("ui.tokens.reasoning"), count(u?.reasoning)], [t("ui.tokens.total"), count(total)],
    [t("ui.limits.cost"), displayCost(header.cost)],
  ];
  return el("section", { class: "turn-metrics" },
    el("div", { class: "turn-values" }, values.map(([key, value]) => el("div", {}, key, el("strong", {}, value)))),
    el("p", {}, t("ui.turn.explain")),
    el("p", {}, t("ui.turn.requested"), " · ", pair(header.requested), "   /   ",
      t("ui.turn.configured"), " · ", pair(header.configured)),
    header.modelSteps.length ? el("details", {}, el("summary", {}, t("ui.turn.steps")),
      [...steps].map(([model, g]) => el("p", {}, model, " · ", g.measured, "/", g.total, " · ",
        t("ui.tokens.input"), " ", count(g.measured ? g.input : null),
        " · ", t("ui.tokens.output"), " ", count(g.measured ? g.output : null)))) : null,
    el("p", {}, t("ui.turn.tools", { n: header.tools, failed: header.errors })),
    header.incomplete && el("strong", { role: "alert" }, t("ui.turn.incomplete")));
}

function endpoint(ref, all, params = {}, action = "") {
  const { chatId, agentId, projectId, generation, digest, endSeq } = ref;
  const query = new URLSearchParams({ projectId, generation, digest, scope: all ? "all" : "measured", ...params });
  return "/api/chats/" + encodeURIComponent(chatId) + "/agents/" + encodeURIComponent(agentId)
    + "/turns/" + endSeq + action + "?" + query;
}

export function turnSections({ el, button, api, messageText, options, url, failure, pageUrl }) {
  function attachment(event, file, preview) {
    const title = file.name + " · " + label(file.mode);
    if (file.unavailable) return el("span", { class: "turn-file" }, title, " · ", t("ui.turn.unavailable"));
    if (!preview || file.mode !== "image" || event.link === "unknown") return el("span", { class: "turn-file" }, title);
    const row = el("div");
    const picture = button(title, async () => {
      const { signal } = options();
      picture.disabled = true;
      try {
        const response = await fetch(url({ inputSeq: event.seq, attachmentId: file.id }, "/preview"), { signal });
        if (!response.ok) throw Error();
        const blob = await response.blob();
        if (signal.aborted) return;
        const src = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        });
        if (signal.aborted) return;
        row.append(el("img", { src, alt: file.name, onerror: () => {
          picture.textContent = t("ui.turn.unavailable");
        } }));
      } catch {
        if (!signal.aborted) picture.textContent = title + " · " + t("ui.turn.unavailable");
      }
    }, "quiet small");
    row.append(picture);
    return row;
  }

  // Tool start and result can be separated by a page break.
  function renderer(target, view, preview) {
    const tools = new Map();
    const context = { chatId: view.turnRef.chatId, agentId: view.turnRef.agentId };
    return items => {
      for (const e of items) {
        if (e.type === "tool") {
          let group = e.item && tools.get(e.item);
          if (!group || e.status === "started") {
            group = el("details", { class: "turn-tool" }, el("summary"));
            target.append(group);
            if (e.item) tools.set(e.item, group);
          }
          group.firstChild.textContent = [e.name || group.dataset.name || t("ui.turn.tool"), label(e.status), time(e.at)].join(" · ");
          if (e.name) group.dataset.name = e.name;
          if (e.text) group.append(el("pre", {}, e.text));
          if (e.status !== "started") tools.delete(e.item);
          continue;
        }
        const input = e.type === "input";
        const author = input ? label(e.source) : e.type === "text" ? view.agentName : label(e.type);
        const state = e.link === "unknown"
          ? (e.attempts.at(-1)?.status === "admitted" ? label("admitted") : t("ui.turn.unknown"))
          : e.link ? label(e.link) : e.decision ? label(e.decision) : "";
        const channel = ["answer", "final", "commentary", "reasoning"].includes(e.channel) ? "" : e.channel;
        const heading = [author, time(e.at), channel, state].filter(Boolean).join(" · ");
        const details = input && e.attempts.length ? el("details", { class: "turn-attempts" },
          el("summary", {}, t("ui.turn.attempts")),
          e.queuedAt ? el("p", {}, t("ui.turn.queued", { time: time(e.queuedAt) })) : null,
          e.attempts.map(a => el("p", {}, [time(a.at), a.delivery && label(a.delivery), label(a.status)].filter(Boolean).join(" · ")))) : null;
        const body = el("div", { class: "message-text" },
          e.type === "text" && e.channel !== "reasoning" ? messageText(e.text, context, true) : e.text);
        target.append(el("article", { class: "turn-event" + (input ? " turn-input" : e.channel === "reasoning" ? " turn-reasoning" : ""), "data-seq": e.seq },
          el("div", { class: "turn-event-heading" }, el("strong", {}, heading),
            (input || (e.type === "text" && e.channel !== "reasoning"))
              ? messageActions(e.text, { markdown: !input, attachments: e.attachments }) : null),
          e.name && el("p", {}, e.name),
          e.channel === "reasoning" ? el("details", {}, el("summary", {}, t("ui.transcript.reasoning")), body) : body,
          (e.attachments || []).map(f => attachment(e, f, preview)), details));
      }
    };
  }

  function section(view, unknown, preview, signal) {
    const node = el("div", { class: "turn-messages" });
    const render = renderer(node, view, preview);
    const key = unknown ? "unknown" : "events", cursor = unknown ? "unknownCursor" : "cursor";
    let token = view[cursor];
    render(view[key]);
    if (!view[key].length) node.append(el("p", {}, t("ui.turn.empty")));
    const more = button(t("ui.turn.more"), async () => {
      more.disabled = true;
      try {
        const page = await api(pageUrl(view, token), "GET", undefined, { signal });
        if (signal.aborted || !node.isConnected) return;
        render(page[key]);
        token = page[cursor];
        more.hidden = !token;
      } catch (error) {
        if (!signal.aborted) {
          if (preview) failure(error);
          else more.textContent = error.message;
        }
      } finally { more.disabled = false; }
    }, "small");
    more.hidden = !token;
    return el("div", { class: "turn-section" }, node, more);
  }

  return section;
}

export function showTurn({ el, button, api, messageText, ref, all, onClose, onChat, assign, task }) {
  const d = el("dialog", { class: "turn-dialog", "aria-labelledby": "turn-title" });
  const heading = el("h2", { id: "turn-title" });
  const sub = el("p");
  const content = el("div", { class: "turn-content", tabindex: "0" });
  const note = el("div", { class: "turn-note", role: "status" });
  const previous = button(t("ui.turn.previous"), () => navigate(data.previous), "small");
  const next = button(t("ui.turn.next"), () => navigate(data.next), "small");
  const refresh = button(t("ui.common.refresh"), () => navigate(ref), "quiet small");
  const jump = button(t("ui.turn.inChat"), jumpToChat, "small");
  const add = button(t("ui.tasks.assign"), () => assign({ snapshotId: data.snapshotId, count: 1 }), "small");
  const save = button(t("ui.turn.export"), askExport, "primary small");
  const close = button(t("ui.common.close"), () => d.close(), "quiet small", "close");
  let controller, data;
  const ready = () => d.open && data && !controller.signal.aborted;
  const options = () => ({ signal: controller.signal });
  const url = (params, action) => endpoint(ref, all, { snapshotId: data.snapshotId, ...params }, action);
  function controls() {
    previous.disabled = !data?.previous;
    next.disabled = !data?.next;
    jump.disabled = save.disabled = add.disabled = !data;
  }
  function failure(error) { note.textContent = error.message; }

  const section = turnSections({ el, button, api, messageText, options, url, failure,
    pageUrl: (view, token) => endpoint(view.turnRef, all, { snapshotId: view.snapshotId, cursor: token }) });

  function askExport() {
    const { signal } = options();
    const target = url({}, "/export");
    const cancel = button(t("ui.common.cancel"), () => note.replaceChildren(), "quiet small");
    const confirm = button(t("ui.turn.save"), async () => {
      confirm.disabled = cancel.disabled = true;
      try {
        const result = await api(target, "POST", {}, { signal });
        if (!signal.aborted) note.textContent = t("ui.turn.saved", result);
      } catch (error) { if (!signal.aborted) failure(error); }
    }, "primary small");
    note.replaceChildren(el("p", {}, t("ui.turn.privacy")), cancel, confirm);
    cancel.focus();
  }

  async function jumpToChat() {
    const { signal } = options();
    jump.disabled = true;
    try {
      const view = await api(url({}), "GET", undefined, { signal });
      if (signal.aborted || !ready()) return;
      const slice = new AbortController();
      onChat(section(view, false, false, slice.signal), view, slice);
      d.close();
    } catch (error) { if (!signal.aborted) failure(error); }
    finally { if (!signal.aborted) jump.disabled = false; }
  }

  async function navigate(nextRef) {
    if (!nextRef) return;
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    data = null;
    ref = nextRef;
    controls();
    heading.textContent = t("ui.tokens.loading");
    sub.textContent = note.textContent = "";
    content.replaceChildren();
    try {
      const view = await api(endpoint(ref, all, task), "GET", undefined, { signal });
      if (signal.aborted || !d.open) return;
      data = view;
      const h = data.header;
      heading.textContent = t("ui.turn.title", { n: h.number }) + " · " + view.agentName;
      sub.textContent = [h.provider, t("ui.turn.model") + " · " + (h.model || "—"),
        h.configured?.effort, label(h.outcome),
        time(h.started) + " – " + time(h.finished),
        h.duration != null && t("ui.turn.duration", { n: formatCount(h.duration / 1000) })].filter(Boolean).join("  /  ");
      content.append(metrics(el, h), section(view, false, true, signal));
      if (view.unknownCount) content.append(el("details", { class: "turn-unknown" },
        el("summary", {}, t("ui.turn.unassigned", { n: view.unknownCount })),
        el("p", {}, t("ui.turn.excluded")), section(view, true, true, signal)));
      content.scrollTop = 0;
      controls();
      content.focus({ preventScroll: true });
    } catch (error) {
      if (signal.aborted) return;
      heading.textContent = t("ui.turn.open");
      failure(error);
    }
  }

  d.append(el("div", { class: "dialog-head" }, el("div", {}, heading, sub), close), content, note,
    el("div", { class: "dialog-footer" }, el("div", {}, !task && [previous, next]), el("div", {}, refresh, assign && add, onChat && jump, save)));
  document.body.append(d);
  d.addEventListener("keydown", e => {
    if (e.key === 'Escape') { e.preventDefault(); if (!e.repeat) d.close(); return; }
    if (task || !ready() || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
        e.target.closest("button,input,a,select,summary,textarea,[contenteditable]")) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      navigate(e.key === "ArrowLeft" ? data.previous : data.next);
    }
  });
  d.addEventListener("close", () => { controller.abort(); d.remove(); onClose(); }, { once: true });
  d.showModal();
  navigate(ref);
  return d;
}
