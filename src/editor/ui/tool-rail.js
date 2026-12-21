import { t } from "./i18n.js";

// The rail lives outside #main so streamed messages don't reset hover, focus or scroll.
export function createToolRail({ rail, el, icon, hints }) {
  const actions = el("div", { class: "rail-actions" });
  const hint = el("div", { class: "rail-hint", hidden: "", "aria-hidden": "true" });
  const toggle = makeButton("chevronLeft");
  toggle.onclick = () => {
    rail.classList.toggle("expanded");
    updateToggle();
  };
  rail.append(actions, toggle, hint);
  let target, quickUntil = 0;
  function hide() {
    hints.release(hide);
    target = null;
    hint.hidden = true;
    hint.replaceChildren();
  }
  function show(button, delay) {
    hide();
    target = button;
    hints.show(button, hide, () => {
      if (document.querySelector("dialog[open]")) return hide();
      const rect = button.getBoundingClientRect();
      hint.replaceChildren(el("strong", {}, button.getAttribute("aria-label")), button.getAttribute("aria-description"));
      hint.hidden = false;
      hint.style.right = (window.innerWidth - rect.left + 12) + "px";
      const height = hint.offsetHeight;
      hint.style.top = Math.max(8, Math.min(rect.top + (rect.height - height) / 2, window.innerHeight - height - 8)) + "px";
    }, delay);
  }
  actions.onscroll = hide;
  window.addEventListener("resize", hide);

  function makeButton(id, name = id) {
    const button = el("button", {
      class: "rail-tool", type: "button", "data-key": id, "data-tool": name,
      onpointerenter: event => {
        if (event.pointerType !== "touch") show(button, performance.now() < quickUntil ? 0 : 280);
      },
      onfocus: event => {
        // Restoring the window or closing a rebuilt dialog can focus the opener from nowhere.
        const from = event.relatedTarget;
        if (from && !from.closest("dialog") && button.matches(":focus-visible")) show(button, 0);
      },
      onpointerleave: () => {
        if (target !== button) return;
        if (!hint.hidden) quickUntil = performance.now() + 280;
        hide();
      },
      onblur: () => { if (target === button) hide(); },
      onpointerdown: hide,
    }, icon(name), el("span"));
    button.addEventListener("click", hide);
    return button;
  }
  function describe(button, label, description) {
    if (button.getAttribute("aria-label") === label && button.getAttribute("aria-description") === description) return;
    if (target === button) hide();
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-description", description);
    button.lastElementChild.textContent = label;
  }
  function updateToggle() {
    const expanded = rail.classList.contains("expanded");
    toggle.setAttribute("aria-expanded", String(expanded));
    describe(toggle, expanded ? t("ui.rail.collapse") : t("ui.rail.expand"),
      expanded ? t("ui.rail.collapseHint") : t("ui.rail.expandHint"));
  }
  function updateButton(button, { label, hint, pressed }) {
    describe(button, label, hint);
    const value = pressed == null ? null : String(pressed);
    if (button.getAttribute("aria-pressed") === value) return;
    if (value == null) button.removeAttribute("aria-pressed");
    else button.setAttribute("aria-pressed", value);
  }
  function render(tools) {
    const title = t("ui.rail.title");
    if (rail.getAttribute("aria-label") !== title) {
      rail.setAttribute("aria-label", title);
      updateToggle();
    }
    if (!tools.length) {
      if (rail.hidden) return;
      hide();
      actions.replaceChildren();
      rail.hidden = true;
      return;
    }
    if (rail.hidden) rail.hidden = false;
    // Remove departed tools first so a disappearing neighbour does not move a focused node.
    const old = new Map([...actions.children].map(button => [button.dataset.key, button]));
    const next = [];
    for (const tool of tools) {
      if (!tool) continue;
      const name = tool.icon ?? tool.id;
      const button = old.get(tool.id) || makeButton(tool.id, name);
      old.delete(tool.id);
      if (button.dataset.tool !== name) {
        button.dataset.tool = name;
        button.firstElementChild.replaceWith(icon(name));
      }
      updateButton(button, tool);
      button.onclick = tool.run;
      if (button.dataset.status !== tool.status) {
        if (tool.status) button.dataset.status = tool.status;
        else delete button.dataset.status;
      }
      next.push(button);
    }
    for (const button of old.values()) {
      hide();
      button.remove();
    }
    next.forEach((button, index) => {
      if (actions.children[index] === button) return;
      hide();
      actions.insertBefore(button, actions.children[index] || null);
    });
  }
  return { render, updateButton };
}
