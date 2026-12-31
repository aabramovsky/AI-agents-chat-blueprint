// Inlined in the isolated WebView2 page. Never read or change the system clipboard.
export async function checkMessageActions(check, member) {
  const text = "**Проверка** [ссылка](https://example.org/docs)\n\nA | Б\n---|---\n1 | 2";
  const agent = renderEvent({ type: "assistant", text, at: "2026-01-02T10:20:00Z" }, member);
  const user = renderEvent({ type: "input", text: "Мой текст" }, member);
  const root = el("div", { style: "width:220px;position:fixed;top:0;left:0" }, agent, user);
  document.body.append(root);
  const buttons = [...agent.querySelectorAll(".message-actions button")];
  check(buttons.length === 4 && buttons.every(b => b.querySelector("svg") && !b.textContent
    && b.title === b.getAttribute("aria-label") && b.getBoundingClientRect().width >= 24),
    "four named message icons with native focus targets");
  check(buttons.map(b => b.title).join(",") === "Копировать как текст,Копировать с форматированием,Сохранить как текст,Сохранить как HTML",
    "Russian tooltips distinguish text, rich copy and HTML");
  check(root.scrollWidth <= root.clientWidth && buttons.every(b => b.getBoundingClientRect().right <= root.getBoundingClientRect().right),
    "the action group wraps within a narrow transcript");
  const transcript = turnSections({ el, button, messageText })({
    turnRef: { chatId: "c1", agentId: member.id }, agentName: member.name,
    events: [{ type: "input", attempts: [], text: "test" }, { type: "text", text }, { type: "tool", name: "Tool" }],
  }, false, false, new AbortController().signal);
  check(transcript.querySelectorAll(".turn-event .message-actions").length === 2
    && !transcript.querySelector(".turn-tool .message-actions"), "history input and reply have actions, tool details do not");
  const files = [], copies = [];
  const click = async b => {
    b.querySelector("path").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    for (let i = 0; i < 50 && b.hasAttribute("aria-busy"); i++) await new Promise(r => setTimeout(r, 10));
    check(!b.hasAttribute("aria-busy"), "action settled");
  };
  const clipboard = {
    async writeText(value) { copies.push(value); },
    async write(items) { copies.push(items[0]); },
  };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
  const nativeItem = window.ClipboardItem;
  const nativePicker = window.showSaveFilePicker;
  window.ClipboardItem = class { constructor(blobs) { Object.assign(this, blobs); } };
  window.__agentsChatSave = true;
  window.saveMessageInDesktop = async (format, data) => { files.push({ format, data }); return true; };
  try {
    await click(user.querySelector(".message-actions button"));
    await click(buttons[0]);
    await click(buttons[1]);
    check(copies.length === 3 && copies[0] === "Мой текст" && copies[1] === "Проверка ссылка (https://example.org/docs)\n\nA\tБ\n1\t2",
      "only the chosen message is copied as text");
    const rich = await copies[2]["text/html"].text();
    check(await copies[2]["text/plain"].text() === copies[1] && rich.includes("<strong>Проверка</strong>")
      && rich.includes("<table ") && rich.includes('href="https://example.org/docs"') && !rich.includes("<button"),
      "one clipboard item holds matching plain and formatted content");
    await click(buttons[2]);
    await click(buttons[3]);
    check(files.length === 2 && files[0].format === "txt" && files[0].data === copies[1] &&
      files[1].format === "html" && files[1].data.includes('<meta charset="utf-8">') && files[1].data.includes(rich),
      "plain file and standalone HTML match the copies");
    document.querySelector("body > .toast:not(#toast)")?.remove();
    window.saveMessageInDesktop = async () => false;
    await click(buttons[2]);
    check(!document.querySelector("body > .toast:not(#toast)"), "cancellation is silent");
    clipboard.write = async () => { throw new Error("denied"); };
    await click(buttons[1]);
    check(copies.length === 3 && document.querySelector("body > .toast.error[role=alert]"),
      "a rich copy error is reported and never silently downgraded");
    const dialog = el("dialog");
    root.append(dialog);
    const prefix = "Я".repeat(6000);
    let reply, reads = 0;
    const long = messageActions(prefix, {
      markdown: true,
      fullText: () => { reads++; return new Promise(resolve => { reply = resolve; }); },
    });
    const other = messageActions("Новый выбор");
    dialog.append(long, other);
    dialog.showModal();
    check(!reads, "no read for a long message until clicked");
    long.firstChild.click();
    reply(prefix + " **полностью**");
    await new Promise(r => setTimeout(r, 10));
    check(copies.at(-1) === prefix + " полностью" && reads === 1, "copy includes the tail without the Markdown delimiters");
    long.firstChild.click();
    await click(other.firstChild);
    reply(prefix + " старое");
    await new Promise(r => setTimeout(r, 10));
    check(copies.at(-1) === "Новый выбор" && reads === 2, "a delayed original never overwrites a newer copy");
    long.firstChild.click();
    reply(prefix);
    await new Promise(r => setTimeout(r, 10));
    check(copies.at(-1) === "Новый выбор" && dialog.querySelector(".toast.error")?.textContent.includes("полный текст"),
      "a partial response reports an error and never copies the preview");
    long.firstChild.click();
    dialog.close();
    reply(prefix + " позже");
    await new Promise(r => setTimeout(r, 10));
    check(copies.at(-1) === "Новый выбор" && reads === 4, "closing the panel cancels pending copy");
    window.__agentsChatSave = false;
    let written, closed, pickerName;
    window.showSaveFilePicker = async options => {
      pickerName = options.suggestedName;
      return { name: pickerName, createWritable: async () => ({
        write: async value => { written = value; }, close: async () => { closed = true; },
      }) };
    };
    await click(buttons[3]);
    check(closed && pickerName.endsWith(".html") && written === files[1].data,
      "browser picker writes the same document as the desktop dialog");
    let aborted = false;
    window.showSaveFilePicker = async () => ({ name: "test.txt", createWritable: async () => ({
      write: async () => { throw new Error("disk full"); }, abort: async () => { aborted = true; },
    }) });
    await click(buttons[2]);
    check(aborted && document.querySelector("body > .toast.error[role=alert]"),
      "browser aborts a failed write and reports it");
    const original = events;
    const stream = delta => ({ type: "text", agentId: member.id, chatId: selectedChat, seq: events.length + 1,
      data: { itemId: "stream", delta } });
    events = [...events, stream("Часть")];
    renderTranscript();
    const bars = () => [...document.querySelectorAll("#transcript .message-actions")];
    const old = bars()[0].firstChild, live = bars().at(-1).firstChild;
    old.focus();
    old.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    events.push(stream(" вторая"));
    renderTranscript();
    renderMain();
    events.push(stream(" готова"));
    renderTranscript();
    check(old === bars()[0].firstChild && old.isConnected && document.activeElement === old,
      "a pressed action stays attached and focused across stream and state redraws");
    old.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await click(old);
    check(document.activeElement === old && copies.at(-1) === "Привет, команда", "copy preserves keyboard focus on an old message");
    const keys = old.parentElement;
    const arrow = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    arrow("ArrowRight"); arrow("ArrowRight");
    renderTranscript(); renderMain();
    check(document.activeElement === keys.children[2] && [...keys.children].filter(el => el.tabIndex === 0).length === 1,
      "one tab stop per toolbar and arrow focus survives refresh");
    arrow("End"); arrow("ArrowRight");
    check(document.activeElement === old, "arrow navigation wraps within the same message");
    check(bars().at(-1).firstChild === live, "the streaming reply also retains its buttons");
    await click(live);
    check(copies.at(-1) === "Часть вторая готова", "copy sees the latest visible deltas");
    events = original;
    renderTranscript();
    check(!live.isConnected, "removed replies release their action group");
    const previousChat = selectedChat;
    selectedChat = "c2"; renderMain();
    check(!old.isConnected && !document.querySelector("#transcript .message-actions"), "switching chats discards all old actions");
    selectedChat = previousChat; renderMain();
  } finally {
    root.remove();
    document.querySelector("body > .toast:not(#toast)")?.remove();
    delete navigator.clipboard;
    window.ClipboardItem = nativeItem;
    window.showSaveFilePicker = nativePicker;
    delete window.__agentsChatSave;
    delete window.saveMessageInDesktop;
  }
}
