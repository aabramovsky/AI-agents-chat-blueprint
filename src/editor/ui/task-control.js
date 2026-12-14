import { taskMarker } from './task-marker.js';
import { t, formatDateTime } from './i18n.js';

const states = new Map();
let active;

export function refreshTaskControl(chatId) {
  if (active && (!chatId || chatId === active.chatId) && active.bar.isConnected) active.load();
}

function cancellationKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, '0')).join('');
}

export function taskControl({ el, button, api, toast, agent, chatId, key, input, enabled, files, refresh }) {
  const url = '/api/chats/' + chatId + '/agents/' + agent.id;
  const gate = agent.taskGate;
  const state = states.get(key) ?? { epoch: 0 };
  states.set(key, state);
  const bar = el('div', { class: 'task-control' });
  const small = (label, fn) => button(label, fn, 'small quiet');
  const error = () => toast(t('errors.tasks.changed'), true);
  const defaultName = () => t('ui.tasks.task') + ' ' + formatDateTime(Date.now());
  const control = { bar, load, chatId, changed, keydown, prepare, posted, failed };
  const previous = active;
  active = control;

  function modal(title, body, ok, cancel) {
    return new Promise(resolve => {
      const d = el('dialog', { class: 'marker-dialog', 'aria-label': title });
      const agree = button(ok, () => {
        if (body.reportValidity && !body.reportValidity()) return;
        d.close('ok');
      }, 'primary');
      d.append(el('div', { class: 'dialog-head' }, el('h2', {}, title)),
        el('div', { class: 'dialog-body' }, body),
        el('div', { class: 'dialog-footer' }, button(cancel || t('ui.common.cancel'), () => d.close()), agree));
      d.addEventListener('close', () => {
        d.remove();
        resolve(d.returnValue === 'ok' && active?.chatId === chatId && active.bar.isConnected && input().isConnected);
      }, { once: true });
      document.body.append(d);
      d.showModal();
    });
  }

  function boundary(ctx) {
    const { runId, member, current, currentVersion, revision } = ctx;
    return { runId, member, current, currentVersion, revision, boundary: gate?.boundary ?? ctx.boundary };
  }
  function available() {
    return enabled && gate?.immediate && state.ctx?.runId === gate.runId && !state.uncertain;
  }
  async function load() {
    const epoch = ++state.epoch;
    const id = state.own?.id;
    try {
      const ctx = await api(url + '/task-context' + (id ? '?inputId=' + id : ''));
      if (epoch !== state.epoch) return;
      state.ctx = ctx;
      if (id && id === state.own?.id && ctx.result?.status !== 'queued') {
        if (!ctx.result || ['cancelled','refused'].includes(ctx.result.status)) toast(t('ui.marker.cancelled'), true);
        delete state.own;
      }
    } catch {
      if (epoch !== state.epoch) return;
      state.ctx = null;
    }
    if (active?.key === key) active.paint();
  }
  function mark() {
    if (!available()) { toast(t('ui.marker.wait')); return; }
    state.choice = { mode: 'new', title: state.title || defaultName(), source: 'button', ...boundary(state.ctx) };
    paint();
    input().focus();
  }
  function keydown(e) {
    if (!e.altKey || e.code !== 'KeyN' || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat ||
        e.isComposing || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    mark();
  }
  async function choose() {
    if (!available()) return;
    const initial = boundary(state.ctx);
    const select = el('select', { 'aria-label': t('ui.marker.choose') },
      el('option', { value: '' }, t('ui.tasks.none')));
    try {
      let offset = 0;
      do {
        const page = await api('/api/chats/' + chatId + '/tasks?offset=' + offset + '&revision=' + initial.revision);
        for (const task of page.rows) if (!task.closed)
          select.append(el('option', { value: task.id, selected: initial.current === task.id }, task.title));
        offset = page.next;
      } while (offset !== null && input().isConnected);
      if (!input().isConnected || !await modal(t('ui.marker.choose'), select, t('ui.marker.select'))) return;
      state.choice = select.value ? { mode: 'use', taskId: select.value,
        label: select.selectedOptions[0].textContent, ...initial } : { mode: 'none', ...initial };
      active.paint();
    } catch (e) { toast(e.message, true); }
  }
  async function rename() {
    const name = el('input', { value: state.choice?.title || state.title, maxlength: 160, required: '', 'aria-label': t('ui.tasks.name') });
    if (!await modal(t('ui.tasks.name'), name, t('ui.marker.select')) || !name.value.trim()) return;
    if (state.choice?.mode === 'new') state.choice.title = name.value.trim();
    else state.title = name.value.trim();
    active.paint();
  }
  async function cancel() {
    const own = state.own;
    if (!own) return;
    try {
      await api(url + '/task-context/cancel','POST',{ inputId: own.id, runId: own.runId, cancelKey: own.cancelKey });
      delete state.own;
      await refresh();
    } catch (e) { toast(e.message, true); }
    load();
  }
  function changed() {
    delete state.literal;
    paint();
  }
  function paint() {
    const choice = state.choice;
    const marker = taskMarker(input().value);
    const literal = state.literal === input().value;
    if (marker && !state.title) state.title = defaultName();
    const current = small(state.ctx?.title || (state.ctx === null ? t('ui.marker.unavailable') : t('ui.tasks.none')), choose);
    current.classList.add('task-current');
    const add = small('+ ' + t('ui.marker.new'), mark);
    add.classList.add('task-new');
    add.setAttribute('aria-keyshortcuts', 'Alt+N');
    current.disabled = add.disabled = !available();
    if (state.ctx === null) {
      current.disabled = false;
      current.onclick = load;
    }
    current.title = state.ctx === null ? t('ui.tasks.refresh') : t('ui.marker.choose');
    add.title = available() ? t('ui.marker.new') + ' (Alt+N)' : t('ui.marker.wait');
    bar.replaceChildren(current, add);
    const note = text => bar.append(el('span', { role: 'status' }, text));
    if (gate?.pending) {
      note(gate.phase === 'queued' ? t('ui.marker.pending') : t('ui.marker.confirming'));
      if (gate.behind) note(t('ui.marker.behind'));
      if (gate.pending === state.own?.id && gate.phase === 'queued') bar.append(small(t('ui.marker.cancel'),cancel));
    } else if (enabled && !gate?.immediate) {
      bar.append(el('span', { tabindex: 0, class: 'task-wait' }, t('ui.marker.wait')));
    }
    if (choice?.mode === 'new' || marker && !literal) {
      note(t('ui.marker.next'));
      bar.append(small(choice?.title || state.title, rename));
    }
    if (choice) {
      if (choice.mode !== 'new') note(t('ui.marker.switch', { name: choice.label || t('ui.tasks.none') }));
      bar.append(small(t('ui.marker.clear'), () => { delete state.choice; paint(); }));
    }
    if (marker) bar.append(small(t(literal ? 'ui.marker.literalOn' : 'ui.marker.literal'), () => {
      if (literal) delete state.literal;
      else { state.literal = input().value; delete state.choice; }
      paint();
    }));
    if (state.uncertain) note(t('ui.marker.check'));
  }
  async function prepare(text, attachments) {
    const prior = state.uncertain;
    if (prior) {
      const ctx = await api(url + '/task-context?inputId=' + prior.taskIntent.id);
      if (ctx.result && ['queued','accepted'].includes(ctx.result.status)) {
        posted(prior);
        return { recovered: true, prior };
      }
      if (ctx.result?.status === 'checking') { toast(t('ui.marker.confirming')); return; }
      if (!ctx.result && ctx.runId === prior.taskIntent.runId && prior.text === text &&
          JSON.stringify(prior.attachments) === JSON.stringify(attachments)) return prior;
      if (!await modal(t('ui.marker.check'), el('p', {}, t('ui.marker.risk')), t('ui.marker.independent'))) return;
      delete state.uncertain;
      active.paint();
      return;
    }
    if (!state.ctx || !gate) {
      if (state.choice || taskMarker(text)) { error(); return; }
      return { text: text.trim(), attachments };
    }
    const literal = text === state.literal;
    const marker = !literal && taskMarker(text);
    if (marker && !marker.body && !attachments.length) { toast(t('ui.marker.empty'),true); return; }
    const choice = state.choice;
    if (choice && marker && choice.mode !== 'new') { toast(t('ui.marker.conflict'),true); return; }
    if (choice && !available()) { error(); return; }
    const intent = { version: 1, id: crypto.randomUUID(), ...boundary(state.ctx), mode: 'continue', literal };
    if (choice) {
      const { label, ...values } = choice;
      Object.assign(intent, values);
    } else if (marker) {
      Object.assign(intent, { mode:'new', title: state.title || defaultName(), source:'marker' });
      if (!gate.immediate) {
        if (!gate.defer) { error(); return; }
        if (!await modal(t('ui.marker.wait'), el('p',{},t('ui.marker.queueHint')),t('ui.marker.defer'),t('ui.marker.back'))) return;
        intent.defer = true;
        intent.cancelKey = cancellationKey();
      }
    }
    if (!input().isConnected || active?.key !== key || text !== input().value ||
        JSON.stringify(attachments) !== JSON.stringify(files())) { error(); return; }
    return { text, attachments, taskIntent: intent };
  }
  function posted(body, result) {
    const intent = body.taskIntent;
    if (result && ['refused','cancelled','checking','unknown'].includes(result.status)) {
      if (['checking','unknown'].includes(result.status)) state.uncertain = body;
      throw new Error(t('ui.marker.check'));
    }
    delete state.uncertain;
    if (intent?.defer) state.own = intent;
    if (input().value === body.text) {
      delete state.choice;
      delete state.literal;
      delete state.title;
    }
    load();
  }
  function failed(body, failure) {
    if (body?.taskIntent && !failure.code) state.uncertain = body;
    load();
  }
  control.key = key;
  control.paint = paint;
  paint();
  const fingerprint = JSON.stringify(gate);
  if (previous?.key !== key || state.fingerprint !== fingerprint) {
    state.fingerprint = fingerprint;
    load();
  }
  return control;
}
