import { t, formatCount, formatDateTime } from './i18n.js';
import { metrics, turnSections } from './turn-view.js';

const number = n => n == null ? '—' : formatCount(n);
const seconds = ms => ms == null ? '—' : t('ui.turn.duration', { n: number(ms / 1000) });
const key = ref => JSON.stringify([ref.projectId, ref.chatId, ref.agentId, ref.generation, ref.endSeq, ref.digest]);
const wait = () => new Promise(resolve => setTimeout(resolve, 110));

export function details(el, s) {
  const stats = [
    ['ui.tokens.input', number(s.input)], ['ui.tokens.cached', number(s.cached)],
    ['ui.tokens.cacheShare', s.share == null ? '—' : formatCount(s.share, { style: 'percent', maximumFractionDigits: 1 })],
    ['ui.turn.fresh', number(s.freshInput)], ['ui.tokens.output', number(s.output)],
    ['ui.tokens.reasoning', number(s.reasoning)], ['ui.tokens.total', number(s.total)],
    ['ui.selection.fresh', number(s.freshTotal)], ['ui.selection.duration', seconds(s.duration)],
    ['ui.selection.elapsed', seconds(s.elapsed)],
  ];
  return el('div', { class: 'selection-details' },
    el('p', {}, t('ui.tokens.coverage', { measured: s.measured, turns: s.selected })),
    el('p', {}, t('ui.selection.outcomes', { ...s.outcomes, incomplete: s.incomplete })),
    el('p', {}, t('ui.selection.coverage', { reason: s.knownReasoning, timed: s.timed, priced: s.priced })),
    el('div', { class: 'turn-values' }, stats.map(([name, value]) => el('div', {}, t(name), el('strong', {}, value)))),
    el('p', {}, t('ui.selection.explain')),
    s.costs.map(cost => el('p', {}, cost.amount + ' ' + cost.unit + ' · ' + cost.source + ' · ' + cost.measured + '/' + s.selected)));
}

export function turnSelection({ el, button, api, messageText, dialog, rows, current, openOne, focus, endpoint, assign }) {
  const chosen = new Map();
  let anchor, set, epoch = 0, timer, request, popup, member;
  const count = el('span', { class: 'selection-count' });
  const amount = el('strong', { role: 'status' });
  const add = button(t('ui.tasks.assign'), () => assign({ selectionId: set.selectionId, count: chosen.size, rebind: chosen.size === 1 && set.rows[0].rebind,
    hidden: chosen.size - rows.querySelectorAll('tr[aria-selected=true]').length }), 'small');
  const revision = el('span', { class: 'task-version' });
  const group = button(t('ui.selection.open'), () => show(false), 'small');
  const save = button(t('ui.selection.export'), () => show(true), 'small');
  const clear = button(t('ui.selection.clear'), () => { chosen.clear(); anchor = null; schedule(); }, 'quiet small');
  const refresh = button(t('ui.common.refresh'), () => schedule(), 'quiet small');
  const list = el('div', { class: 'selection-rows' });
  const summary = el('div');
  const panel = el('section', { class: 'selection-panel' },
    el('div', { class: 'selection-bar' }, count, amount, group, add, save, clear),
    el('details', { class: 'selection-expand' }, el('summary', {}, t('ui.selection.details')), refresh, revision, summary, list));
  const newer = el('span', { class: 'selection-new', hidden: '' }, t('ui.selection.newer'));
  panel.append(newer);

  function paint() {
    let visible = 0;
    for (const tr of rows.children) {
      const on = chosen.has(tr.dataset.key);
      if (on) visible++;
      tr.setAttribute('aria-selected', String(on));
      tr.querySelector('input').checked = on;
    }
    count.textContent = t('ui.selection.count', { n: chosen.size, hidden: chosen.size - visible });
    panel.querySelector('details').hidden = !chosen.size;
    clear.disabled = refresh.disabled = !chosen.size;
    group.disabled = !set;
    save.disabled = add.disabled = !set || set.damaged;
  }

  function schedule() {
    const version = ++epoch;
    clearTimeout(single);
    clearTimeout(timer);
    request?.abort();
    if (set) api(set.url + '/release', 'POST', {}).catch(() => {});
    set = null;
    paint();
    revision.textContent = '';
    amount.textContent = chosen.size ? t('ui.tokens.loading') : '';
    summary.replaceChildren();
    list.replaceChildren();
    for (const [id, row] of chosen) {
      const chip = button('№ ' + row.number + ' ×', () => { chosen.delete(id); schedule(); }, 'quiet small');
      chip.setAttribute('aria-label', t('ui.selection.remove', { n: row.number }));
      list.append(chip);
    }
    if (!chosen.size) return;
    timer = setTimeout(async () => {
      if (!current() || version !== epoch) return;
      request = new AbortController();
      const { signal } = request;
      const refs = [...chosen.values()].map(row => row.turnRef);
      const { projectId, generation } = refs[0];
      try {
        if (refs.some(ref => ref.generation !== generation || ref.projectId !== projectId)) throw Error(t('errors.turn.changed'));
        let result;
        for (let i = 0; i < refs.length; i += 500) {
          result = await api(endpoint, 'POST', { projectId, generation, member,
            part: i / 500, final: i + 500 >= refs.length, draftId: result?.draftId,
            refs: refs.slice(i, i + 500).map(({ endSeq, digest }) => ({ endSeq, digest })) }, { signal });
          if (!current() || signal.aborted || version !== epoch) return;
        }
        const numbers = [...chosen.values()].map(row => row.number).sort((a, b) => a - b);
        const gaps = numbers.slice(1).map((n, i) => n - numbers[i] - 1).filter(n => n > 0);
        set = { ...result, gaps, url: endpoint + '/' + result.selectionId };
        const s = result.summary;
        revision.textContent = taskVersion(result);
        amount.textContent = t('ui.selection.total', { total: number(s.total), measured: s.measured, n: s.selected });
        summary.replaceChildren(details(el, s));
        if (set.damaged) summary.prepend(el('p', {}, t('ui.turn.incomplete')));
        paint();
      } catch (error) {
        if (!signal.aborted && current() && version === epoch) amount.textContent = error.message;
      }
    }, 100);
  }

  function select(tr, event, toggle = false) {
    const ctrl = event.ctrlKey || event.metaKey;
    const range = event.shiftKey && anchor && rows.contains(anchor);
    if (range) {
      const i = anchor.sectionRowIndex, j = tr.sectionRowIndex;
      if (!ctrl) chosen.clear();
      for (const item of [...rows.children].slice(Math.min(i, j), Math.max(i, j) + 1))
        if (item.dataset.key) chosen.set(item.dataset.key, item.turnRow);
    } else {
      anchor = tr;
      const id = tr.dataset.key;
      if (ctrl || toggle) {
        if (chosen.has(id)) chosen.delete(id);
        else chosen.set(id, tr.turnRow);
      } else if (!chosen.has(id) || chosen.size === 1) {
        chosen.clear();
        chosen.set(id, tr.turnRow);
      } else if (event.detail === 1) {
        // Wait briefly before collapsing a selection. The second click opens
        // just this row and must leave the other selected turns intact.
        clearTimeout(single);
        single = setTimeout(() => {
          if (rows.contains(tr) && !popup && current()) {
            chosen.clear(); chosen.set(id, tr.turnRow); schedule();
          }
        }, 500);
        return;
      }
    }
    schedule();
  }
  let single;
  function bind(tr, row) {
    tr.turnRow = row;
    if (row.turnRef) tr.dataset.key = key(row.turnRef);
    const box = el('input', { type: 'checkbox', disabled: !row.turnRef,
      'aria-label': t('ui.selection.choose', { n: row.number }) });
    tr.firstElementChild.prepend(box);
    if (row.excludedFromTotal) {
      tr.title = t('ui.selection.overflow');
      tr.firstElementChild.append(el('span', { 'aria-label': tr.title }, ' *'));
    }
    tr.onclick = e => {
      clearTimeout(single);
      focus(tr, row);
      if (row.turnRef && (e.detail < 2 || e.target === box)) select(tr, e, e.target === box);
    };
    tr.ondblclick = e => {
      clearTimeout(single);
      if (e.target !== box) { focus(tr, row); openOne(); }
    };
    tr.onkeydown = e => {
      if (!['ArrowUp', 'ArrowDown', 'Enter', ' '].includes(e.key)) return;
      e.preventDefault();
      clearTimeout(single);
      if (e.key === 'Enter') { focus(tr, row); openOne(); return; }
      if (e.key === ' ') {
        focus(tr, row);
        if (row.turnRef) select(tr, e, true);
        return;
      }
      const target = e.key === 'ArrowUp' ? tr.previousElementSibling : tr.nextElementSibling;
      if (!target) return;
      if (!anchor) anchor = tr;
      focus(target, target.turnRow);
      target.scrollIntoView({ block: 'nearest' });
      if (target.dataset.key && e.shiftKey) select(target, e);
    };
  }

  function show(exporting) {
    if (!set || popup || !current()) return;
    clearTimeout(single);
    const options = { el, button, api, messageText, set };
    popup = exporting ? exportDialog(options) : selectionDialog(options);
    popup.addEventListener('close', () => { popup = null; }, { once: true });
  }

  dialog.addEventListener('close', () => {
    clearTimeout(single);
    clearTimeout(timer);
    request?.abort();
    popup?.close();
    if (set) api(set.url + '/release', 'POST', {}).catch(() => {});
  }, { once: true });
  paint();
  return { panel, bind, active: () => chosen.size > 0,
    changed: latest => {
      if (set && (latest == null || set.taskRevision !== latest))
        revision.textContent = taskVersion(set) + ' · ' + t('ui.tasks.refresh');
    },
    newer: () => { newer.hidden = false; },
    loaded(data, first) {
      if (first) { newer.hidden = true; anchor = null; }
      member = data.memberGeneration;
      paint();
    } };
}

function taskVersion(set) {
  return set.taskRevision == null ? t('errors.tasks.storage') : t('ui.tasks.version', { n: set.taskRevision });
}

function selectionDialog({ el, button, api, messageText, set }) {
  const d = el('dialog', { class: 'turn-dialog selection-dialog', 'aria-label': t('ui.selection.title') });
  const content = el('div', { class: 'turn-content', tabindex: '0' });
  const note = el('div', { class: 'turn-note', role: 'status' });
  const previous = button(t('ui.turn.previous'), () => go(position - 1), 'small');
  const next = button(t('ui.turn.next'), () => go(position + 1), 'small');
  const more = button(t('ui.turn.more'), () => go(nodes.length + 1), 'small');
  const close = button(t('ui.common.close'), () => d.close(), 'quiet small', 'close');
  const controller = new AbortController();
  const { signal } = controller;
  const nodes = [], last = set.summary.selected;
  let position = 1, loading;
  const failure = error => { note.textContent = error.message; };
  const indicator = el('span');
  function controls() {
    previous.disabled = loading || position <= 1;
    next.disabled = loading || position === last;
    more.hidden = nodes.length >= last;
    more.disabled = !!loading;
    indicator.textContent = position + ' / ' + last;
  }

  async function go(n) {
    if (loading || n < 1 || n > last) return;
    loading = true;
    controls();
    note.textContent = '';
    try {
      if (n > nodes.length) {
        note.textContent = t('ui.tokens.loading');
        for (let i = nodes.length + 1; i < n + 3 && i <= last; i++) {
          const base = set.url + '/turn/' + i;
          const view = await api(base, 'GET', undefined, { signal });
          if (signal.aborted) return;
          const section = turnSections({ el, button, api, messageText, options: () => ({ signal }), failure,
            url: params => base + '/image?' + new URLSearchParams(params),
            pageUrl: (_, cursor) => base + '?cursor=' + encodeURIComponent(cursor) });
          const h = view.header;
          const node = el('section', { class: 'selection-turn' },
            view.skipped > 0 && el('p', { class: 'selection-gap' }, t('ui.selection.skipped', { n: view.skipped })),
            el('h3', {}, t('ui.turn.title', { n: h.number }) + ' · ' + view.agentName),
            el('p', {}, [h.model || h.provider, h.configured?.effort, outcome(h.outcome),
              h.finished && formatDateTime(h.finished, { dateStyle: 'short', timeStyle: 'medium' }),
              seconds(h.duration)].filter(Boolean).join('  /  ')),
            h.incomplete && el('strong', { role: 'alert' }, t('ui.turn.incomplete')),
            el('details', { class: 'selection-breakdown' }, el('summary', {},
              t('ui.tokens.total') + ' · ' + number(h.usage && h.usage.input + h.usage.output) + '   /   ' +
              t('ui.turn.tools', { n: h.tools, failed: h.errors })), metrics(el, h)),
            section(view, false, true, signal));
          if (view.unknownCount) node.append(el('details', { class: 'turn-unknown' },
            el('summary', {}, t('ui.turn.unassigned', { n: view.unknownCount })),
            el('p', {}, t('ui.turn.excluded')), section(view, true, true, signal)));
          nodes.push(node);
          more.before(node);
        }
        note.textContent = '';
      }
      position = n;
      content.focus({ preventScroll: true });
      if (n === 1) content.scrollTop = 0;
      else nodes[n - 1].scrollIntoView({ block: 'start' });
    } catch (error) { if (!signal.aborted) failure(error); }
    finally { loading = false; controls(); }
  }

  content.append(more);
  d.append(el('div', { class: 'dialog-head' }, el('h2', {}, t('ui.selection.title')), close), content, note,
    el('div', { class: 'dialog-footer' }, previous, indicator, next));
  content.onscroll = () => {
    const top = content.getBoundingClientRect().top;
    const i = nodes.findIndex(node => node.getBoundingClientRect().bottom > top + 15);
    if (content.scrollHeight > content.clientHeight && content.scrollTop + content.clientHeight >= content.scrollHeight - 1)
      position = nodes.length;
    else if (i >= 0) position = i + 1;
    controls();
  };
  d.onkeydown = e => {
    if (e.target.closest('button,a,summary,input') || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      go(position + (e.key === 'ArrowLeft' ? -1 : 1));
    }
  };
  d.onclose = () => { controller.abort(); d.remove(); };
  document.body.append(d);
  d.showModal();
  go(1);
  return d;
}

function outcome(value) {
  return ({ ok: t('ui.turn.ok'), failed: t('ui.turn.failed'), interrupted: t('ui.turn.interrupted') })[value] || '—';
}

function exportDialog({ el, button, api, set }) {
  const title = t('ui.selection.export');
  const d = el('dialog', { class: 'turn-dialog selection-export', 'aria-label': title });
  const full = el('select', { 'aria-label': t('ui.selection.mode') },
    el('option', { value: 'brief' }, t('ui.selection.brief')),
    el('option', { value: 'full' }, t('ui.selection.full')));
  const copies = el('input', { type: 'checkbox' });
  const note = el('div', { class: 'turn-note', role: 'status' });
  const list = el('div', { class: 'selection-files' });
  const size = el('p');
  const more = button(t('ui.turn.more'), nextPage, 'small');
  const confirm = button(t('ui.selection.save'), () => run(true), 'primary small');
  const cancel = button(t('ui.common.cancel'), () => stop(true), 'quiet small');
  const retry = button(t('ui.common.refresh'), () => {
    if (finished) { finished = false; cancel.textContent = t('ui.common.cancel'); }
    run(!!saving, job);
  }, 'small');
  let version = 0, job, previewJob, cursor, ready, saving, stopping, finished, changing;
  const options = () => ({ full: full.value === 'full', copies: copies.checked });
  const errorText = e => e.message || t('ui.selection.failed');
  function render(result) {
    for (const item of result.items) {
      const status = { copy: t('ui.turn.copy'), excluded: t('ui.selection.excluded'),
        reference: t('ui.turn.reference'), missing: t('ui.selection.missing'), invalid: t('ui.turn.unavailable') };
      list.append(el('p', {}, '№ ' + item.turn + ' · ' + item.name + ' · ' + number(item.size) + ' ' +
        t('ui.selection.bytes') + ' · ' + status[item.status]));
    }
    cursor = result.cursor;
    more.hidden = !cursor;
  }

  async function nextPage() {
    const epoch = version;
    more.disabled = true;
    try {
      const data = await api(job + '?cursor=' + encodeURIComponent(cursor));
      if (version === epoch && ready === data.manifestId) render(data);
    } catch (e) { if (epoch === version) note.textContent = errorText(e); }
    finally { more.disabled = false; }
  }

  // Only the server's terminal state decides whether cancellation won.
  async function run(write, resumeJob) {
    const epoch = ++version;
    confirm.disabled = true;
    retry.hidden = true;
    full.disabled = copies.disabled = write;
    if (write) saving ??= { ...options(), manifestId: ready };
    else {
      saving = ready = null;
      list.replaceChildren();
      more.hidden = true;
      size.textContent = '';
    }
    note.textContent = t('ui.tokens.loading');
    job = resumeJob;
    try {
      if (!job) {
        const { jobId } = await api(set.url + (write ? '/export' : '/preview'), 'POST', saving || options());
        job = set.url + '/jobs/' + jobId;
        if (!write) previewJob = job;
      }
      if (!d.open) { await api(job + '/cancel', 'POST', {}); return; }
      let result;
      do {
        const cancelling = stopping || changing;
        result = cancelling ? await api(job + '/cancel', 'POST', {}) : await api(job);
        if (!cancelling && (stopping || changing) && result.state === 'ready')
          result = await api(job + '/cancel', 'POST', {});
        if (epoch !== version || !d.open) return;
        if (result.state === 'running') {
          note.textContent = t('ui.selection.progress', result);
          await wait();
        }
      } while (result.state === 'running');
      if (result.state === 'saved') {
        finished = true;
        note.textContent = t('ui.turn.saved', result);
        confirm.hidden = true;
        cancel.textContent = t('ui.common.close');
      } else if (result.leftover) {
        note.textContent = t('ui.selection.leftover');
        finished = true;
        cancel.textContent = t('ui.common.close');
      } else if (stopping) d.close();
      else if (changing) { changing = false; run(false); }
      else if (result.state === 'ready') {
        ready = result.manifestId;
        confirm.disabled = false;
        size.textContent = t('ui.selection.size', { files: result.files, included: result.included,
          declared: number(result.declared), size: number(result.size), excluded: number(result.declared - result.size) });
        render(result);
        note.textContent = '';
      } else {
        saving = job = null;
        retry.hidden = false;
        full.disabled = copies.disabled = false;
        note.textContent = t('ui.selection.failed');
      }
    } catch (e) {
      if (epoch !== version || !d.open) return;
      note.textContent = errorText(e);
      retry.hidden = false;
      if (stopping) {
        finished = true;
        cancel.textContent = t('ui.common.close');
        note.textContent = t('ui.selection.uncertain');
      }
    } finally {
      if (version === epoch) cancel.disabled = false;
    }
  }

  async function stop(close) {
    if (finished) { d.close(); return; }
    if (stopping || changing && !close) return;
    if (close) { stopping = true; cancel.disabled = true; }
    else changing = true;
    confirm.disabled = true;
    if (saving && !retry.hidden) {
      run(true, job || previewJob);
      return;
    }
    if ((ready && !saving) || !retry.hidden) { // No polling loop is active.
      ++version;
      try { if (job) await api(job + '/cancel', 'POST', {}); }
      catch (e) { note.textContent = errorText(e); }
      if (stopping) d.close();
      else { changing = false; run(false); }
    }
  }

  full.onchange = copies.onchange = () => stop(false);
  d.oncancel = e => { e.preventDefault(); stop(true); };
  d.onclose = () => { ++version; d.remove(); };
  d.append(el('div', { class: 'dialog-head' }, el('h2', {}, title)),
    el('div', { class: 'turn-content' },
      el('strong', {}, set.agentName + ' · ' + t('ui.selection.title') + ' · ' + set.summary.selected),
      set.gaps.length > 0 && el('p', {}, t('ui.selection.skipped', { n: set.gaps.reduce((n, gap) => n + gap, 0) })),
      el('p', {}, t('ui.selection.warning')), el('p', {}, taskVersion(set)), details(el, set.summary),
      el('div', { class: 'selection-bar' }, full, el('label', {}, copies, t('ui.selection.copies'))),
      size, list, more),
    note, el('div', { class: 'dialog-footer' }, cancel, retry, confirm));
  document.body.append(d);
  d.showModal();
  run(false);
  return d;
}
