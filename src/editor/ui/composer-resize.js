const TRANSCRIPT_MIN = 150;
const STEP = 10;
const SIZE_PROPERTY = '--composer-input-height';

function naturalHeight(input, width) {
  // Measure the same rows and styles out of flow, leaving the live value, selection and scroll alone.
  const probe = input.cloneNode(false);
  probe.removeAttribute('id');
  probe.setAttribute('aria-hidden', 'true');
  probe.tabIndex = -1;
  probe.value = '';
  probe.style.removeProperty(SIZE_PROPERTY);
  Object.assign(probe.style, { position: 'absolute', top: '0', left: '0', width: width + 'px', visibility: 'hidden' });
  input.after(probe);
  try { return probe.getBoundingClientRect().height; }
  finally { probe.remove(); }
}

/** One height preference per window. Only mounted chat controls are observed. */
export function createComposerResize({ main, label }) {
  const doc = main.ownerDocument, win = doc.defaultView;
  let panel, input, divider, session, transcript, fontKey, baseline, geometry, maxExtra;
  let preferred = 0, drag = null, frame = null, binding;
  const observed = new Set();
  const observer = new win.ResizeObserver(() => {
    if (frame === null) frame = win.requestAnimationFrame(() => { frame = null; measure(); });
  });

  const clamp = extra => Math.max(0, Math.min(maxExtra, Math.round(extra)));
  const visibleExtra = () => clamp(preferred);
  const dragExtra = () => clamp(drag.extra + drag.startY - drag.y);

  function paint() {
    const extra = drag ? dragExtra() : visibleExtra();
    const size = extra ? (baseline + extra) + 'px' : '';
    if (input.style.getPropertyValue(SIZE_PROPERTY) !== size) {
      if (size) input.style.setProperty(SIZE_PROPERTY, size);
      else input.style.removeProperty(SIZE_PROPERTY);
    }
    divider.setAttribute('aria-valuemin', String(baseline));
    divider.setAttribute('aria-valuemax', String(baseline + maxExtra));
    divider.setAttribute('aria-valuenow', String(baseline + extra));
  }

  function releaseDrag() {
    const { id } = drag;
    drag = null;
    doc.documentElement.classList.remove('composer-resizing');
    if (divider.hasPointerCapture(id)) divider.releasePointerCapture(id);
  }

  function finish(commit = false) {
    if (!drag) return;
    const next = dragExtra();
    if (commit && next !== drag.extra) preferred = next;
    releaseDrag();
    paint();
  }

  function measure() {
    if (!panel?.isConnected) return;
    const style = win.getComputedStyle(input), box = input.getBoundingClientRect();
    const nextFontKey = [box.width, input.rows, style.fontFamily, style.fontSize, style.lineHeight,
      style.boxSizing, style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth, style.minHeight].join('|');
    if (fontKey !== nextFontKey) {
      fontKey = nextFontKey;
      baseline = naturalHeight(input, box.width);
    }
    // Use the session's position in main's layout, even when the user has scrolled main.
    const sessionTop = session.getBoundingClientRect().top;
    const start = sessionTop - main.getBoundingClientRect().top + main.scrollTop - main.clientTop;
    const before = transcript.getBoundingClientRect().top - sessionTop;
    const controls = panel.getBoundingClientRect().height - box.height;
    const inputs = [main.clientWidth, main.clientHeight, start, before, controls, fontKey];
    if (drag && inputs.some((dimension, i) => dimension !== geometry[i])) releaseDrag();
    geometry = inputs;
    maxExtra = Math.max(0, Math.floor(main.clientHeight - start - before - controls - baseline - TRANSCRIPT_MIN));
    paint();
  }

  function observeMounted() {
    const next = new Set([main, panel, ...[...main.children].filter(node => node !== session),
      ...[...session.children].filter(node => node !== panel && node !== transcript)]);
    for (const node of observed) {
      if (next.has(node)) continue;
      observer.unobserve(node);
      observed.delete(node);
    }
    for (const node of next) {
      if (observed.has(node)) continue;
      observer.observe(node);
      observed.add(node);
    }
  }

  function startDrag(event) {
    if (drag || !event.isPrimary || event.button !== 0) return;
    measure();
    divider.setPointerCapture(event.pointerId);
    event.preventDefault();
    drag = { id: event.pointerId, startY: event.clientY, y: event.clientY, extra: visibleExtra() };
    doc.documentElement.classList.add('composer-resizing');
  }

  function moveDrag(event) {
    if (event.pointerId !== drag?.id) return;
    measure();
    if (!drag) return;
    drag.y = event.clientY;
    paint();
  }

  function endDrag(event) {
    if (event.pointerId !== drag?.id) return;
    measure();
    if (!drag) return;
    drag.y = event.clientY;
    finish(true);
  }

  function pointerCancelled(event) {
    if (event.pointerId === drag?.id) finish();
  }

  function reset() {
    preferred = 0;
    if (drag) finish();
    else measure();
  }

  function resizeByKey(event) {
    if (drag || !['ArrowUp', 'ArrowDown', 'Home', 'End', 'Enter'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Home' || event.key === 'Enter') { reset(); return; }
    measure();
    const extra = visibleExtra(), target = { ArrowUp: extra + STEP, ArrowDown: extra - STEP, End: maxExtra }[event.key];
    if (clamp(target) !== extra) preferred = clamp(target);
    paint();
  }

  function escapeDrag(event) {
    if (!drag || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    finish();
  }

  function mount() {
    const mounted = main.querySelector('.composer-area');
    if (mounted !== panel) {
      if (drag) releaseDrag();
      binding?.abort();
      observer.disconnect();
      observed.clear();
      fontKey = null;
      panel = mounted;
      if (!panel) return;
      input = panel.querySelector('textarea');
      divider = panel.querySelector('.composer-resize');
      binding = new AbortController();
      const options = { signal: binding.signal };
      divider.addEventListener('pointerdown', startDrag, options);
      divider.addEventListener('pointermove', moveDrag, options);
      divider.addEventListener('pointerup', endDrag, options);
      divider.addEventListener('pointercancel', pointerCancelled, options);
      divider.addEventListener('lostpointercapture', pointerCancelled, options);
      divider.addEventListener('dblclick', reset, options);
      divider.addEventListener('keydown', resizeByKey, options);
      win.addEventListener('blur', () => finish(), options);
      doc.addEventListener('keydown', escapeDrag, { ...options, capture: true });
    }
    if (!panel) return;
    // retainComposer keeps the panel mounted but replaces the transcript and its other neighbors.
    session = panel.parentElement;
    transcript = session.querySelector('.transcript');
    divider.setAttribute('aria-label', label('ui.composer.resize'));
    divider.title = label('ui.composer.resizeHint');
    observeMounted();
    measure();
  }

  return { mount };
}
