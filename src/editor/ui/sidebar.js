export const SIDEBAR_MIN = 160;
export const SIDEBAR_MAX = 480;
const MAIN_MIN = 320;
const STEP = 10;

// Retired IDs drop out and new entries follow the saved list in catalog order.
export function orderedById(rows, order) {
  if (!Array.isArray(order)) return rows;
  const rank = new Map(order.map((id, i) => [id, i]));
  const position = row => rank.get(row.id) ?? order.length;
  return [...rows].sort((a, b) => position(a) - position(b));
}

export function orderedProjectChats(project, chats) {
  return orderedById(chats.filter(chat => chat.projectId === project.id), project.chatOrder);
}

/** Reorder whole project groups, or only the chat lines of one group. */
export function createSidebarReorder(list, save, redraw, label) {
  const doc = list.ownerDocument, win = doc.defaultView;
  let drag, frame, saving = false, suppressClick = false;

  function place() {
    if (!drag?.ghost) return;
    const { rows, marker, y } = drag;
    // A remote collapse can arrive before release, even before the resize callback.
    if (!list.clientHeight || !rows[0].offsetHeight) { void finish(false); return; }
    const index = rows.findIndex(row => {
      const rect = row.getBoundingClientRect();
      return y < rect.top + rect.height / 2;
    });
    drag.index = index < 0 ? rows.length : index;
    marker.classList.toggle('at-end', index < 0);
    const target = index < 0 ? rows.at(-1) : rows[index];
    if (marker.parentElement !== target) target.append(marker);

    const bounds = list.getBoundingClientRect();
    const { ghost, hint } = drag;
    if (hint) {
      // A tall group may fill the whole viewport. Name the neighbour on
      // the pointer's side of the gap, even when another group follows it.
      const line = marker.getBoundingClientRect();
      let text = '';
      if (line.top < bounds.top || line.bottom > bounds.bottom) {
        const after = index < 0 || (index > 0 && line.bottom > bounds.bottom);
        const neighbour = after ? rows[drag.index - 1] : target;
        const name = neighbour.querySelector('.project-row > span').textContent;
        text = label(after ? 'ui.sidebar.dropAfter' : 'ui.sidebar.dropBefore', { name });
      }
      if (hint.textContent !== text) hint.textContent = text;
    }
    // Keep the entire copy in view as scrolling adds or removes the hint.
    const left = bounds.right + 8;
    ghost.style.maxWidth = Math.max(100, win.innerWidth - left - 8) + 'px';
    const x = Math.min(left, win.innerWidth - ghost.offsetWidth - 8);
    const top = Math.min(win.innerHeight - ghost.offsetHeight, Math.max(0, y - drag.offsetY));
    ghost.style.transform = `translate(${x}px, ${top}px)`;
  }

  // Row centres also move under a stationary pointer when the user turns the wheel.
  list.addEventListener('scroll', place);
  const resize = new win.ResizeObserver(place);

  function autoScroll() {
    frame = null;
    const { rows, y } = drag;
    const bounds = list.getBoundingClientRect();
    const up = Math.min(bounds.top + 8 - rows[0].getBoundingClientRect().top, bounds.top + 28 - y);
    const down = Math.min(rows.at(-1).getBoundingClientRect().bottom - bounds.bottom + 8, y - bounds.bottom + 28);
    const previous = list.scrollTop;
    if (up > 0) list.scrollTop -= Math.min(12, Math.ceil(up));
    else if (down > 0) list.scrollTop += Math.min(12, Math.ceil(down));
    if (previous !== list.scrollTop) {
      place();
      if (drag) frame = win.requestAnimationFrame(autoScroll);
    }
  }

  list.addEventListener('pointerdown', event => {
    suppressClick = false;
    if (drag || saving || event.button !== 0 || !event.isPrimary || event.pointerType !== 'mouse') return;
    const row = event.target.closest('.project-row[data-project-id], .chat-row[data-chat-id]');
    if (!row) return;
    const group = row.closest('.project-group');
    if (group.classList.contains('control-project')) return;
    const project = row.classList.contains('project-row');
    // Each group's box includes its visible chat list and the optional New chat button.
    const rows = project ? [...list.querySelectorAll(':scope > .project-group:not(.control-project)')]
      : [...group.querySelectorAll('.chat-line')];
    if (rows.length < 2) return;
    const previous = rows.map(item => project ? item.querySelector('.project-row').dataset.projectId
      : item.querySelector('.chat-row').dataset.chatId);
    if (previous.some(id => !id)) return;
    drag = { pointer: event.pointerId, y: event.clientY, row, line: project ? group : row.parentElement,
      projectId: project ? null : group.querySelector('.project-row').dataset.projectId,
      id: project ? row.dataset.projectId : row.dataset.chatId, project, group, rows, previous };
  });
  doc.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.pointer) return;
    const d = drag;
    if (!(event.buttons & 1)) { void finish(false); return; }
    if (!d.ghost) {
      if (!d.row.offsetHeight || !list.clientHeight) { void finish(false); return; }
      if (Math.abs(event.clientY - d.y) < 5) return;
      list.setPointerCapture(d.pointer);
      suppressClick = true;
      const rect = d.row.getBoundingClientRect();
      d.offsetY = rect.height / 2;
      d.ghost = d.row.cloneNode(true);
      delete d.ghost.dataset.chatId;
      delete d.ghost.dataset.projectId;
      d.ghost.removeAttribute('aria-expanded');
      d.ghost.removeAttribute('title');
      d.ghost.inert = true;
      d.ghost.className = (d.project ? 'project-row' : 'chat-row') + ' chat-drag-ghost';
      d.ghost.style.width = Math.min(300, Math.max(210, rect.width)) + 'px';
      d.ghost.style.fontSize = win.getComputedStyle(d.row).fontSize;
      if (d.project) {
        d.hint = doc.createElement('small');
        d.hint.className = 'project-drop-hint';
        d.ghost.append(d.hint);
      }
      doc.body.append(d.ghost);
      d.marker = doc.createElement('div');
      d.marker.className = d.project ? 'chat-insertion project-insertion' : 'chat-insertion';
      d.rows = d.rows.filter(line => line !== d.line);
      doc.documentElement.classList.add('chat-dragging');
      d.line.classList.add('chat-drag-source');
      resize.observe(list);
      if (d.project) for (const group of d.rows) resize.observe(group);
      else resize.observe(d.group);
    }
    d.y = event.clientY;
    place();
    if (drag && !frame) frame = win.requestAnimationFrame(autoScroll);
  });

  async function finish(drop) {
    const d = drag;
    drag = null;
    if (!d?.ghost) {
      // Keep the original button alive through the click that follows pointerup.
      if (d?.deferred) win.setTimeout(redraw, 0);
      return;
    }
    resize.disconnect();
    win.cancelAnimationFrame(frame);
    frame = null;
    if (list.hasPointerCapture(d.pointer)) list.releasePointerCapture(d.pointer);
    doc.documentElement.classList.remove('chat-dragging');
    d.ghost.remove();
    d.marker.remove();
    d.line.classList.remove('chat-drag-source');
    const id = d.id;
    if (!drop || d.previous.indexOf(id) === d.index) { redraw(); return; }
    const order = d.previous.filter(item => item !== id);
    order.splice(d.index, 0, id);
    if (d.index === d.rows.length) d.rows.at(-1).after(d.line);
    else d.rows[d.index].before(d.line);
    (d.project ? d.row : d.line).scrollIntoView({ block: 'nearest', inline: 'nearest' });
    saving = true;
    try { await save(d.projectId, d.previous, order); }
    finally { saving = false; redraw(); }
  }
  doc.addEventListener('pointerup', event => {
    if (event.pointerId !== drag?.pointer) return;
    if (drag.ghost) { drag.y = event.clientY; place(); }
    void finish(event.button === 0);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) list.addEventListener(type, event => {
    if (event.pointerId === drag?.pointer) void finish(false);
  });
  win.addEventListener('blur', () => finish(false));
  doc.addEventListener('keydown', event => {
    if (event.key === 'Escape' && drag?.ghost) {
      event.preventDefault();
      event.stopPropagation();
      void finish(false);
    }
  }, true);
  list.addEventListener('click', event => {
    if (suppressClick && event.detail) { event.preventDefault(); event.stopPropagation(); }
  }, true);
  function deferRedraw() {
    if (drag) drag.deferred = true;
    return Boolean(drag || saving);
  }
  return { deferRedraw };
}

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
export function createSidebar({ shell, panel, content, toggle, divider, tools, read, save, label, reportError }) {
  const root = shell.ownerDocument.documentElement;
  let base = normalizeSidebar(null);
  let tentative = {};
  const pending = {};
  let saving = false, drag = null, generation = 0, readId = 0, needsRead = false, readQueued = false;
  const busy = () => Boolean(drag || saving || Object.keys(pending).length);
  const maxWidth = () => Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, shell.clientWidth - tools.offsetWidth - MAIN_MIN));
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
  const resize = new ResizeObserver(paint);
  resize.observe(shell);
  resize.observe(tools);
  paint();
  return { beginRead, adopt, requestRead, paint };
}
