export const SIDEBAR_MIN = 160;
export const SIDEBAR_MAX = 480;
const MAIN_MIN = 320;
const STEP = 10;
const validWidth = width => width === null || (Number.isInteger(width) && width >= SIDEBAR_MIN && width <= SIDEBAR_MAX);

export function sidebarProblem(changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length)
    return 'settings.sidebar.invalid';
  for (const key of Object.keys(changes)) {
    if (key === 'width' && validWidth(changes.width)) continue;
    if (key === 'collapsed' && typeof changes.collapsed === 'boolean') continue;
    return key === 'width' ? 'settings.sidebar.width' : key === 'collapsed'
      ? 'settings.sidebar.collapsed' : 'settings.sidebar.invalid';
  }
  return null;
}

export function normalizeSidebar(value) {
  return !sidebarProblem(value) && Object.hasOwn(value, 'width') && Object.hasOwn(value, 'collapsed')
    ? { width: value.width, collapsed: value.collapsed } : { width: null, collapsed: false };
}

/** Sidebar geometry and saves live outside the application's page rendering. */
export function createSidebar({ shell, panel, content, toggle, divider, read, save, label, reportError }) {
  const root = shell.ownerDocument.documentElement;
  let base = normalizeSidebar(null);
  let tentative = {};
  const pending = {};
  let saving = false, drag = null, generation = 0, readId = 0, needsRead = false, readQueued = false;
  const busy = () => Boolean(drag || saving || Object.keys(pending).length);
  const maxWidth = () => Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, shell.clientWidth - MAIN_MIN));
  const clamp = width => Math.min(maxWidth(), Math.max(SIDEBAR_MIN, Math.round(width)));
  const px = () => Math.round(panel.getBoundingClientRect().width);

  function paint() {
    const width = pending.width ? pending.width.value : Object.hasOwn(tentative, 'width') ? tentative.width : base.width;
    const collapsed = pending.collapsed?.value ?? tentative.collapsed ?? base.collapsed;
    const preview = drag && drag.delta !== 0 ? drag.width + drag.delta : width;
    if (collapsed && panel.contains(shell.ownerDocument.activeElement) && shell.ownerDocument.activeElement !== toggle)
      toggle.focus({ preventScroll: true });
    panel.classList.toggle('sidebar-collapsed', collapsed);
    content.hidden = divider.hidden = collapsed;
    if (collapsed || preview !== null) root.style.setProperty('--sidebar-width', (collapsed ? 44 : clamp(preview)) + 'px');
    else root.style.removeProperty('--sidebar-width');
    panel.classList.toggle('sidebar-compact', px() <= 210);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.title = label(collapsed ? 'ui.sidebar.expand' : 'ui.sidebar.collapse');
    toggle.setAttribute('aria-label', toggle.title);
    divider.setAttribute('aria-label', label('ui.sidebar.resize'));
    divider.setAttribute('aria-valuemin', String(SIDEBAR_MIN));
    divider.setAttribute('aria-valuemax', String(maxWidth()));
    divider.setAttribute('aria-valuenow', String(px()));
  }

  function beginRead() { return { generation, id: ++readId }; }
  function adopt(ticket, state) {
    if (ticket.id !== readId) return;
    if (ticket.generation !== generation || busy()) { requestRead(); return; }
    if (state.sidebarStatus === 'unknown') { needsRead = true; return; }
    base = normalizeSidebar(state.sidebar);
    tentative = {};
    needsRead = false;
    paint();
  }

  function requestRead() {
    needsRead = true;
    if (readQueued || busy()) return;
    readQueued = true;
    queueMicrotask(async () => {
      readQueued = false;
      if (!needsRead || busy()) return;
      const ticket = beginRead();
      try { adopt(ticket, await read()); }
      catch { /* Keep the need for a fresh read until another event or action. */ }
    });
  }

  async function flush() {
    if (saving || drag || !Object.keys(pending).length) return;
    saving = true;
    const sent = { ...pending };
    const changes = Object.fromEntries(Object.entries(sent).map(([key, intent]) => [key, intent.value]));
    try {
      const result = await save(changes);
      if (sidebarProblem(result.sidebar) || !Object.hasOwn(result.sidebar, 'width') || !Object.hasOwn(result.sidebar, 'collapsed'))
        throw new Error();
      base = normalizeSidebar(result.sidebar);
      tentative = {};
    } catch (error) {
      if (error.details?.sidebar) {
        base = normalizeSidebar(error.details.sidebar);
        tentative = {};
      } else if (!error.code || error.details?.sidebarStatus === 'unknown') {
        Object.assign(tentative, changes);
      }
      reportError(error);
    } finally {
      generation++;
      for (const [key, intent] of Object.entries(sent)) if (pending[key] === intent) delete pending[key];
      saving = false;
      paint();
      if (Object.keys(pending).length) void flush();
      else requestRead();
    }
  }

  function choose(key, value) {
    generation++;
    pending[key] = { value };
    paint();
    void flush();
  }

  function finishDrag(commit = false) {
    if (!drag) return;
    const { id, width, delta } = drag;
    drag = null;
    generation++;
    root.classList.remove('sidebar-dragging');
    if (divider.hasPointerCapture(id)) divider.releasePointerCapture(id);
    if (commit && clamp(width + delta) !== clamp(width)) choose('width', clamp(width + delta));
    else {
      paint();
      if (Object.keys(pending).length) void flush();
      else if (needsRead) requestRead();
    }
  }

  divider.addEventListener('pointerdown', event => {
    if (drag || !event.isPrimary || event.button !== 0) return;
    divider.setPointerCapture(event.pointerId);
    divider.focus({ preventScroll: true });
    event.preventDefault();
    generation++;
    drag = { id: event.pointerId, start: event.clientX, width: px(), delta: 0 };
    root.classList.add('sidebar-dragging');
  });
  divider.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.id) return;
    drag.delta = event.clientX - drag.start;
    paint();
  });
  divider.addEventListener('pointerup', event => {
    if (event.pointerId !== drag?.id) return;
    drag.delta = event.clientX - drag.start;
    finishDrag(true);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) divider.addEventListener(type, event => {
    if (event.pointerId === drag?.id) finishDrag();
  });
  shell.ownerDocument.defaultView.addEventListener('blur', () => finishDrag());
  shell.ownerDocument.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !drag) return;
    event.preventDefault();
    event.stopPropagation();
    finishDrag();
  }, true);
  divider.addEventListener('keydown', event => {
    if (drag || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const width = px();
    const target = { ArrowLeft: width - STEP, ArrowRight: width + STEP, Home: SIDEBAR_MIN, End: maxWidth() }[event.key];
    if (clamp(target) !== width) choose('width', clamp(target));
    else if (needsRead) requestRead();
  });
  toggle.addEventListener('click', () => {
    const collapsed = toggle.getAttribute('aria-expanded') === 'true';
    finishDrag();
    choose('collapsed', collapsed);
  });
  new ResizeObserver(paint).observe(shell);
  paint();
  return { beginRead, adopt, requestRead, paint };
}
