import { t, formatCount, formatDateTime } from './i18n.js';
import { assessmentForm } from './comparisons.js';
import { details } from './turn-selection.js';
import { showTurn } from './turn-view.js';

const watchers = new Map();
export function watchTasks(dialog, chatId, read) {
  watchers.set(dialog, { chatId, read });
  dialog.addEventListener('close', () => watchers.delete(dialog), { once: true });
}
export function tasksChanged(id, revision) {
  for (const [dialog, item] of watchers)
    if (dialog.open && (!id || item.chatId === id)) item.read(revision);
}
const taskKeys = {
  assess:'ui.compare.assess',
  historyProposal: 'ui.proposals.record',
  message: 'ui.teamFlow.message',
  flow: 'ui.teamFlow.flow',
  unresolved: 'ui.teamFlow.unresolved',
  unassigned: 'ui.teamFlow.unassigned',
  partial: 'ui.teamFlow.partial',
  pendingSource: 'ui.teamFlow.pendingSource',
  labelMessage: 'ui.teamFlow.labelMessage',
  resolveTurn: 'ui.teamFlow.resolveTurn',
  viewMessage: 'ui.teamFlow.viewMessage',
  original: 'ui.teamFlow.original',
  full: 'ui.teamFlow.full',
  listed: 'ui.teamFlow.listed',
  offered: 'ui.teamFlow.offered',
  work: 'ui.teamFlow.work',
  teamReview: 'ui.teamFlow.teamReview',
  fix: 'ui.teamFlow.fix',
  recheck: 'ui.teamFlow.recheck',
  escalation: 'ui.teamFlow.escalation',
  noMessages: 'ui.teamFlow.noMessages',
  noPending: 'ui.teamFlow.noPending',
  manualHint: 'ui.teamFlow.manualHint',
  linkIssue: 'ui.teamFlow.linkIssue',
  steer: 'ui.teamFlow.steer',
  startTurn: 'ui.teamFlow.startTurn',
  automatic: 'ui.marker.automatic', marker: 'ui.marker.marked', choice: 'ui.marker.choice',
  inherited: 'ui.marker.inherited', manual: 'ui.marker.manual',
  accepted: 'ui.tasks.accepted', agent: 'ui.tasks.agent', annotate: 'ui.tasks.annotate',
  assign: 'ui.tasks.assign', back: 'ui.tasks.back', branch: 'ui.tasks.branch',
  breakdown: 'ui.tasks.breakdown', cancelled: 'ui.tasks.cancelled', category: 'ui.tasks.category',
  changes: 'ui.tasks.changes', chosen: 'ui.tasks.chosen', closed: 'ui.tasks.closed',
  complexity: 'ui.tasks.complexity', configured: 'ui.tasks.configured', confirm: 'ui.tasks.confirm',
  create: 'ui.tasks.create', decision: 'ui.tasks.decision', destination: 'ui.tasks.destination',
  dialogue: 'ui.tasks.dialogue', edit: 'ui.tasks.edit', effort: 'ui.tasks.effort',
  empty: 'ui.tasks.empty', exclude: 'ui.tasks.exclude', group: 'ui.tasks.group',
  history: 'ui.tasks.history', many: 'ui.tasks.many', mixed: 'ui.tasks.mixed',
  mixedHint: 'ui.tasks.mixedHint', model: 'ui.tasks.model', more: 'ui.tasks.more',
  move: 'ui.tasks.move', name: 'ui.tasks.name', none: 'ui.tasks.none',
  note: 'ui.tasks.note', onlyMark: 'ui.tasks.onlyMark', open: 'ui.tasks.open',
  own: 'ui.tasks.own', owner: 'ui.tasks.owner', parent: 'ui.tasks.parent',
  rebind: 'ui.tasks.rebind', reference: 'ui.tasks.reference', refresh: 'ui.tasks.refresh',
  removeGroup: 'ui.tasks.removeGroup', requested: 'ui.tasks.requested', requirements: 'ui.tasks.requirements',
  review: 'ui.tasks.review', role: 'ui.tasks.role', roleExample: 'ui.tasks.roleExample',
  root: 'ui.tasks.root', search: 'ui.tasks.search', secondary: 'ui.tasks.secondary',
  split: 'ui.tasks.split', stage: 'ui.tasks.stage', stageExample: 'ui.tasks.stageExample',
  summaryOnly: 'ui.tasks.summaryOnly', task: 'ui.tasks.task', team: 'ui.tasks.team',
  title: 'ui.tasks.title', total: 'ui.tasks.total', undo: 'ui.tasks.undo',
  unknown: 'ui.tasks.unknown', unlink: 'ui.tasks.unlink', unmix: 'ui.tasks.unmix',
  unrated: 'ui.tasks.unrated', version: 'ui.tasks.version',
};
const tr = (key, params) => t(taskKeys[key], params);
const compact = s => s.overflow ? t('errors.selection.range') : tr('total', {
  n: s.selected, total: s.total == null ? '—' : formatCount(s.total), measured: s.measured });
const props = task => [task.category, task.complexity, tr(task.closed ? 'closed' : 'open'), tr(task.decision)].filter(Boolean).join(' · ');
const ownSource = ({ snapshotId, selectionId }) => snapshotId ? { snapshotId } : { selectionId };

export function showTasks({ el, button, api, messageText, chat, source, initial = null }) {
  const url = '/api/chats/' + encodeURIComponent(chat.id) + '/tasks';
  const small = (key, handler, style = 'small') => button(tr(key), handler, style);
  const row = (...args) => el('div', { class: 'task-bar' }, args);
  const text = (value, size = 80) => el('input', { type: 'text', maxlength: size, value });
  const field = (name, control) => el('label', { class: 'task-field' }, tr(name), control);
  const choice = (items, value) => el('select', {}, items.map(([id, title]) =>
    el('option', { value: id, selected: id === value }, title)));
  const box = (title, selected, change) => el('label', { class: 'task-check' },
    el('input', { type: 'checkbox', checked: selected, onchange: e => change(e.target.checked) }), title);
  const metrics = s => s.overflow ? el('p', {}, compact(s)) : details(el, s);
  const more = (label, ...children) => el('details', { class: 'task-expand' }, el('summary', {}, label), children);
  const get = options => api(url + '?' + new URLSearchParams(options));
  function windowFor(title, short = false) {
    const d = el('dialog', { class: 'turn-dialog task-dialog' + (short ? ' task-short' : ''), 'aria-label': title });
    const content = el('div', { class: 'turn-content', tabindex: 0 });
    const note = el('p', { class: 'turn-note', role: 'status' });
    const controls = el('div', { class: 'dialog-footer' });
    const heading = el('h2', {}, title);
    d.append(el('div', { class: 'dialog-head' }, el('div', {}, heading, el('p', {}, chat.name)),
      button(t('ui.common.close'), () => d.close(), 'quiet small', 'close')), content, note, controls);
    document.body.append(d);
    // Multiple modal dialogs opened without a fresh user activation can
    // share a browser close request. Keep Escape local to the top one.
    d.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); if (!e.repeat) d.close(); }
    });
    d.addEventListener('close', () => d.remove(), { once: true });
    d.showModal();
    return { d, content, heading, note, controls };
  }

  const ui = windowFor(tr(source ? 'assign' : 'title'), Boolean(source));
  const { d, content, note, controls } = ui;
  let version, epoch = 0, busy = false, form, viewer, section = 'own', current = initial, requested = initial, search = '';
  const selected = new Map(), groups = new Set();
  let tasks = new Map(), loaded, pendingRevision;
  const name = id => id ? (tasks.get(id)?.title ?? '') + ' · ' + id.slice(0, 6) : tr('none');
  const options = (except, closed = false) => [...tasks.values()].filter(a => a.id !== except && (closed || !a.closed))
    .map(task => [task.id, name(task.id)]);
  function refreshButton() {
    return button(t('ui.common.refresh'), () => load(current, { explicit: true }), 'quiet small');
  }

  function target(body, except, create = 'create') {
    const dest = choice([['', tr(create)], ...options(except)], '');
    const title = text('', 160), input = field('name', title);
    dest.onchange = () => { input.hidden = Boolean(dest.value); };
    body.append(field('destination', dest), input);
    return () => dest.value ? { taskId: dest.value } : { title: title.value };
  }
  function roleFields(body, old = {}) {
    const role = text(old.role ?? ''), stage = text(old.stage ?? '');
    for (const [input,codes] of [[role,['coordinator','implementer','reviewer']],
      [stage,['work','review','recheck','fix','retry','coordination','requirements','escalation']]]) {
      const id='suggest-'+crypto.randomUUID();
      input.setAttribute('list',id);
      body.append(el('datalist',{id},codes.map(value=>el('option',{value}))));
    }
    role.placeholder = tr('roleExample');
    stage.placeholder = tr('stageExample');
    body.append(row(field('role', role), field('stage', stage)));
    return () => ({ role: role.value, stage: stage.value });
  }
  function describe(link, title = name) {
    const format = a => [title(a.taskId), a.method && tr(a.method), a.role, a.stage].filter(Boolean).join(' · ');
    return !link ? tr('none') : [format(link.main), link.mixed && tr('mixed'),
      ...link.others.map(a => tr('reference') + ' ' + format(a))].filter(Boolean).join(' / ');
  }

  async function directory(serial, revision, owner = d) {
    const all = await get(revision == null ? {} : { revision });
    const entries = new Map();
    let part = all;
    while (d.open && owner.open && serial === epoch) {
      for (const task of part.rows) entries.set(task.id, task);
      if (part.next == null) return { all, entries };
      part = await get({ offset: part.next, revision: all.revision });
    }
  }

  // Only forms with task pickers and cross-task previews need the directory.
  // Never mix these with a different revision of the open task.
  async function ensureDirectory(caller) {
    const serial = epoch;
    try {
      const result = await directory(serial, version, caller.d);
      if (!result || serial !== epoch || !caller.d.open) return false;
      loaded = result.all;
      tasks = result.entries;
      return true;
    } catch (e) {
      if (serial === epoch) caller.note.textContent = e.message;
      return false;
    }
  }

  async function review(body, caller) {
    if (busy) return;
    busy = true;
    caller.note.textContent = '';
    const revision = version;
    try {
      if (!loaded && current && !source && !['requirements','assess','annotate'].includes(body.kind) &&
          !await ensureDirectory(caller)) return;
      const preview = await api(url + '/preview', 'POST', { ...body, revision });
      if (!caller.d.open || !d.open) return;
      const confirm = windowFor(tr('review'));
      const names = new Map(preview.changes.map(change => [change.key, (change.after ?? change.before).title]));
      const title = id => names.get(id) || name(id);
      const changes = el('div', { class: 'task-list' });
      const show = data => {
        for (const line of data.rows) {
          const desc = item => describe(item, title);
          changes.append(el('p', {}, el('strong', {}, line.agent + ' · № ' + line.number + '  '),
            desc(line.before), ' → ', desc(line.after)));
        }
        next.hidden = data.next == null;
        next.onclick = async () => {
          next.disabled = true;
          try { show(await get({ revision, previewId: preview.previewId, offset: data.next })); }
          catch (e) { confirm.note.textContent = e.message; }
          finally { next.disabled = false; }
        };
      };
      const next = small('more', null);
      confirm.content.append(el('h3', {}, tr(preview.kind)),
        source && el('p', {}, t('ui.selection.count', { n: source.count, hidden: source.hidden ?? 0 })),
        preview.changes.map(c => {
          const state = task => [task.title, props(task), task.parent && title(task.parent)].filter(Boolean).join(' · ');
          return el('p', {}, c.before && state(c.before) + ' → ',
            el('strong', {}, c.after ? state(c.after) : tr('removeGroup')));
        }),
        body.assessment && el('pre',{class:'compare-raw'},JSON.stringify(body.assessment,null,2)),
        body.note && el('p', {}, body.note),
        body.messageId && el('p', {}, body.messageId, ' → ', title(preview.focus), ' · ', stageName(body.stage)),
        preview.moves.map(m => el('p', {}, title(m.from), ' → ', title(m.to), ' · ', m.count)),
        preview.count > 0 && el('strong', {}, compact(preview.summary)), changes, next);
      show(preview);
      const request = { operationId: crypto.randomUUID(), previewId: preview.previewId, revision };
      const save = small('confirm', async () => {
        save.disabled = true;
        try {
          const result = await api(url + '/commit', 'POST', request);
          confirm.d.close();
          if (form) form.d.close();
          tasksChanged(chat.id, result.revision);
          if (source) d.close();
          else {
            selected.clear(); groups.clear(); section = 'own';
            loaded = null;
            await load(result.focus);
          }
        } catch (error) {
          confirm.note.textContent = error.message;
          save.disabled = false;
        }
      }, 'primary');
      confirm.controls.append(button(t('ui.common.cancel'), () => confirm.d.close(), 'quiet'), save);
    } catch (error) { caller.note.textContent = error.message; }
    finally { busy = false; }
  }

  async function edit(kind) {
    const x = form = windowFor(tr(kind), true);
    x.d.addEventListener('close', () => { form = null; }, { once: true });
    if (!loaded && ['edit','move','mixed','group'].includes(kind)) {
      x.note.textContent = t('ui.tasks.calculating');
      if (!await ensureDirectory(x)) return;
      x.note.textContent = '';
    }
    const task = tasks.get(current);
    const keys = [...selected.keys()];
    const body = { kind, from: current, keys };
    let build = () => body;
    if (kind === 'assess') build=assessmentForm({el,button,task,body:x.content,get,revision:version});
    else if (kind === 'edit') {
      const title = text(task.title, 160), category = text(task.category), complexity = text(task.complexity);
      const parent = choice([['', tr('root')], ...options(current, true)], task.parent ?? '');
      const decision = choice(['unrated','accepted','changes','cancelled'].map(k => [k, tr(k)]), task.decision);
      let closed = task.closed;
      x.content.append(field('name', title), field('parent', parent), row(field('category', category), field('complexity', complexity)),
        field('decision', decision), box(tr('closed'), closed, val => { closed = val; }));
      build = () => ({ kind, taskId: current, title: title.value, parent: parent.value || null,
        category: category.value, complexity: complexity.value, decision: decision.value, closed });
    } else if (kind === 'requirements') {
      const input = text('', 500);
      x.content.append(field('note', input));
      build = () => ({ kind, taskId: current, note: input.value });
    } else if (kind === 'group') {
      const title = text('', 160);
      x.content.append(el('p', {}, [...groups].map(name).join(' · ')), field('name', title));
      build = () => ({ kind, children: [...groups], title: title.value });
    } else {
      x.content.append(el('p', {}, tr('chosen', { n: keys.length })));
      if (kind === 'move') {
        const to = target(x.content, current, 'split');
        build = () => ({ ...body, ...to() });
      }
      if (kind === 'annotate') {
        const labels = roleFields(x.content, keys.length === 1 ? selected.get(keys[0]).main : {});
        build = () => ({ ...body, ...labels() });
      }
      if (kind === 'mixed') {
        const dest = choice([['', tr('onlyMark')], ...options(current)], '');
        x.content.append(field('reference', dest), el('p', {}, tr('mixedHint')));
        const labels = roleFields(x.content);
        build = () => ({ ...body, mixed: true, secondary: dest.value || undefined, ...labels() });
      }
    }
    x.controls.append(button(t('ui.common.cancel'), () => x.d.close(), 'quiet'), refreshButton(),
      small('review', () => review(build(), x), 'primary'));
  }

  function assignment() {
    content.append(el('p', {}, t('ui.selection.count', { n: source.count, hidden: source.hidden ?? 0 })));
    const dest = target(content), labels = roleFields(content);
    const rebind = source.rebind && small('rebind', () => review({
      kind: 'rebind', from: source.rebind.taskId, keys: [source.rebind.key], ...ownSource(source),
    }, ui));
    controls.append(row(refreshButton(), rebind), small('review', () =>
      review({ kind: 'assign', ...ownSource(source), ...dest(), ...labels() }, ui), 'primary'));
  }

  const stageName = stage => stage === 'review' ? tr('teamReview') : tr(stage);
  function messageBody(id) {
    const x = windowFor(tr('viewMessage'));
    x.content.append(el('p', { class: 'turn-note' }, id));
    get({ messageId: id, revision: version }).then(result => {
      if (x.d.open) x.content.append(el('div', { class: 'delivery-text' }, result.body));
    }).catch(e => { x.note.textContent = e.message; });
  }

  function linkEditor(item, kind) {
    const x = form = windowFor(tr(kind), true);
    const message = kind === 'labelMessage';
    x.content.append(el('strong', {}, message ? item.from + ' → ' + item.to.join(', ') : item.agent + ' · № ' + item.number));
    const dest = target(x.content);
    const stage = choice(['work','review','fix','recheck','requirements','escalation'].map(id => [id, stageName(id)]), item.stage);
    if (message) x.content.append(field('stage', stage));
    x.controls.append(button(t('ui.common.cancel'), () => x.d.close(), 'quiet'),
      small('review', () => review({ kind, ...dest(),
        ...(message ? { messageId: item.id, stage: stage.value } : { keys: [item.key] }) }, x), 'primary'));
    x.d.addEventListener('close', () => { form = null; }, { once: true });
  }

  function teamSection(data, serial) {
    const next = small('more', null), list = el('div', { class: 'task-list' });
    const query = { section, revision: version, ...(current && { taskId: current }) };
    const visit = item => {
      const label = item.agent + ' · № ' + item.number;
      const open = item.available ? small('dialogue', () => {
        viewer = showTurn({ el, button, api, messageText, ref: item.ref, all: true,
          task: { teamTurn: item.key, taskRevision: version },
          onClose: () => { viewer = null; open.focus({ preventScroll: true }); } });
      }) : el('span', {}, tr('summaryOnly'));
      const description = [item.kind && tr(item.kind),
        item.delivery && tr(item.delivery === 'steer' ? 'steer' : 'startTurn'),
        item.metrics.usage && t('ui.tokens.total') + ' · ' + formatCount(item.metrics.usage.total)].filter(Boolean).join(' · ');
      return row(el('strong', {}, label), el('span', {}, description), open);
    };
    const append = chunk => {
      if (!d.open || epoch !== serial) return;
      for (const item of chunk.rows) {
        if (section === 'team') {
          list.append(el('div', { class:'task-entry' },
            row(el('strong', {}, item.from + ' → ' + item.to.join(', ')), el('span', {}, item.thread),
              item.at && Number.isFinite(Date.parse(item.at)) && el('time', {}, formatDateTime(item.at)),
              small('viewMessage', () => messageBody(item.id))),
            row(el('span', {}, stageName(item.stage)), item.bad && tr('linkIssue'),
              item.taskId ? button(name(item.taskId), () => { section = 'own'; load(item.taskId); }, 'quiet small') : tr('none'),
              small('labelMessage', () => linkEditor(item, 'labelMessage'))),
            item.sources.map(id => button(tr('original') + ' · ' + id.slice(-15, -3), () => messageBody(id), 'quiet small')),
            item.visits.map(visit)));
        } else list.append(el('div', { class:'task-entry' }, visit(item),
          row(el('span', {}, [...item.related.map(name), ...(item.pendingSource ? [tr('pendingSource')] : [])].join(' · ') || tr('none')),
            small('resolveTurn', () => linkEditor(item, 'resolveTurn')))));
      }
      next.hidden = chunk.next == null;
      next.onclick = async () => {
        next.disabled = true;
        try { append(await get({ ...query, offset: chunk.next })); }
        catch (e) { note.textContent = e.message; } finally { next.disabled = false; }
      };
    };
    content.append(row(small('back', () => { section = 'own'; load(current); }),
      ...['flow','unresolved'].map(k => small(k, () => { section = k === 'flow' ? 'team' : k; load(current); },
        (k === 'flow') === (section === 'team') ? 'primary small' : 'small'))));
    if (!data.count) content.append(el('p', {}, tr(section === 'team' ? 'noMessages' : 'noPending')));
    if (section === 'team' && data.rows.some(m => m.visits.some(v => v.kind !== 'full')))
      content.append(el('p', { class: 'turn-note' }, tr('manualHint')));
    content.append(list, next);
    append(data);
  }
  const teamTabs = () => [small('flow', () => { section = 'team'; load(current); }),
    small('unresolved', () => { section = 'unresolved'; load(current); })];

  function list(summary, unassigned) {
    const tree = el('div', { class: 'task-list' });
    const group = small('group', () => edit('group'));
    const filter = el('input', { type: 'search', placeholder: tr('search'), 'aria-label': tr('search'), value: search });
    const children = new Map();
    for (const task of tasks.values()) {
      if (!children.has(task.parent)) children.set(task.parent, []);
      children.get(task.parent).push(task);
    }
    const draw = () => {
      tree.replaceChildren();
      group.disabled = groups.size < 2;
      function branch(parent, level) {
        for (const item of children.get(parent) ?? []) {
          if (!search || (item.title + ' ' + item.id).toLowerCase().includes(search.toLowerCase())) {
            const open = button(name(item.id), () => { section = 'own'; selected.clear(); load(item.id); }, 'quiet task-name');
            const line = el('div', { class: 'task-node' },
              box(el('span', { class: 'task-sr' }, name(item.id)), groups.has(item.id), checked => {
                if (checked) groups.add(item.id); else groups.delete(item.id);
                group.disabled = groups.size < 2;
              }), el('div', {}, open, el('p', {}, props(item))), el('span', {}, compact(item.summary)));
            line.style.paddingInlineStart = 8 + 16 * Math.min(5, level) + 'px';
            tree.append(line);
          }
          branch(item.id, level + 1);
        }
      }
      branch(null, 0);
    };
    filter.oninput = () => { search = filter.value; draw(); };
    draw();
    content.append(el('div', { class: 'task-sums' },
      more(tr('team') + ' · ' + compact(summary), metrics(summary)),
      more(tr('unassigned') + ' · ' + compact(unassigned), metrics(unassigned))),
      row(...teamTabs(), unassigned.partial && tr('partial')), row(filter, group), tree);
    if (!tasks.size) content.append(el('p', { class: 'task-empty' }, tr('empty')));
  }

  function groupLabel(g) {
    if (g.axis === 'model') {
      const [provider, models] = g.label;
      return [provider, models.length > 1 && tr('many'), ...models].filter(Boolean).join(' · ') || tr('unknown');
    }
    if (g.axis === 'effort') {
      const [configured, requested] = g.label;
      return configured ? tr('configured') + ' · ' + configured : requested ? tr('requested') + ' · ' + requested : tr('unknown');
    }
    return g.label || tr('unknown');
  }

  function detail(data, serial) {
    function rememberTitles(chunk) {
      if (chunk.titles && !loaded) for (const [id, title] of Object.entries(chunk.titles)) tasks.set(id, { id, title });
    }
    rememberTitles(data);
    for (const item of data.rows) if (item.key && selected.has(item.key)) selected.set(item.key, item);
    const task = data.task;
    const tabs = ['own', 'branch', 'secondary', 'history'].map(id =>
      small(id, () => { section = id; selected.clear(); load(current); }, id === section ? 'primary small' : 'small'));
    const back = small('back', () => { selected.clear(); load(null); });
    content.append(row(back, small('edit', () => edit('edit')), small('assess', () => edit('assess')), small('requirements', () => edit('requirements'))),
      el('p', {}, props(task), ' · ', task.author === 'owner' ? tr('owner') : task.author, ' · ', formatDateTime(task.created),
        task.parent && ' · ' + name(task.parent)));
    if (section !== 'history') {
      if (data.pending) content.append(el('p', {}, t('ui.marker.unfinished', { n: data.pending })));
      const stats = el('div', { class: 'task-sums' });
      stats.append(more(tr('own') + ' · ' + compact(data.own), metrics(data.own)),
        more(tr('branch') + ' · ' + compact(data.summary), metrics(data.summary)));
      content.append(stats);
      if (section !== 'secondary') {
        const axes = ['stage','role','agent','model','effort'].map(axis =>
          more(tr(axis), data.groups.filter(g => g.axis === axis).map(g =>
            more(groupLabel(g) + ' · ' + compact(g.summary), metrics(g.summary)))));
        content.append(more(tr('breakdown') + ' · ' + tr(section), axes));
      }
    }
    const lines = el('div', { class: 'task-list' });
    const next = small('more', null);
    content.append(row(tabs, ...teamTabs()), lines, next);
    const actions = row();
    if (section === 'own') controls.prepend(actions);
    const repaint = () => {
      actions.replaceChildren();
      if (!selected.size) return;
      const from = current, keys = [...selected.keys()];
      actions.append(el('strong', {}, tr('chosen', { n: keys.length })),
        small('move', () => edit('move')), small('annotate', () => edit('annotate')),
        small('mixed', () => edit('mixed')), small('unmix', () => review({ kind: 'mixed', from, keys, mixed: false }, ui)),
        small('exclude', () => review({ kind: 'exclude', from, keys }, ui)));
    };
    repaint();
    const append = chunk => {
      if (serial !== epoch || !d.open) return;
      for (const item of chunk.rows) {
        if (section === 'history') {
          lines.append(el('p', {}, formatDateTime(item.at) + ' · ' + tr(item.kind) + ' · ' + item.title + ' · ' +
            tr(item.decision) + ' · ' + tr(item.closed ? 'closed' : 'open'), item.note && ' · ' + item.note));
          continue;
        }
        const label = item.name + ' (' + item.ref.agentId + ') · № ' + item.number;
        const pick = section === 'own' && box(label, selected.has(item.key), checked => {
          if (checked) selected.set(item.key, item); else selected.delete(item.key);
          repaint();
        });
        const open = item.available ? small('dialogue', () => {
          viewer = showTurn({ el, button, api, messageText, ref: item.ref, all: true,
            task: { taskId: section === 'branch' ? item.main.taskId : current, taskRevision: version },
            onClose: () => { viewer = null; open.focus({ preventScroll: true }); } });
        }) : el('span', {}, tr('summaryOnly'));
        lines.append(el('div', { class: 'task-entry' }, row(pick || el('strong', {}, label),
          el('span', {}, formatDateTime(item.metrics.finished)),
          el('strong', {}, t('ui.tokens.total') + ' · ' + (item.metrics.usage ? formatCount(item.metrics.usage.total) : '—')), open),
          el('p', {}, describe(item)),
          section === 'own' && item.others.map(a => button(tr('unlink') + ' · ' + name(a.taskId),
            () => review({ kind: 'unlink', from: current, taskId: a.taskId, keys: [item.key] }, ui), 'small quiet'))));
      }
      next.hidden = chunk.next == null;
      next.onclick = async () => {
        next.disabled = true;
        try {
          const page = await get({ taskId: current, revision: version, offset: chunk.next, section, ...(!loaded && { card: 1 }) });
          if (serial !== epoch || !d.open) return;
          rememberTitles(page);
          append(page);
        }
        catch (e) { note.textContent = e.message; }
        finally { next.disabled = false; }
      };
    };
    append(data);
  }

  async function load(id, { explicit = false, verifyTarget = false, revision } = {}) {
    requested = id;
    pendingRevision = revision;
    const serial = ++epoch;
    note.textContent = t('ui.tasks.calculating');
    const team = section === 'team' || section === 'unresolved';
    const fromDirectory = !explicit && !!loaded;
    try {
      const preservePosition = !explicit && id === current && !source &&
        content.dataset.section === section && version !== undefined;
      const top = content.scrollTop, focus = preservePosition && d.contains(document.activeElement)
        ? [...d.querySelectorAll('button,input,select')].indexOf(document.activeElement) : -1;
      // A direct link needs only the card. Back, team and assignment views
      // use the full directory and share it for the rest of this revision.
      let catalog = fromDirectory ? { all: loaded, entries: tasks } : null;
      if (!catalog && (!id || team || source || verifyTarget)) {
        catalog = await directory(serial);
        if (!catalog || serial !== epoch || !d.open) return;
      }
      if (catalog && !catalog.entries.has(id)) id = null;
      const data = (team || id) && await get({ ...(id && { taskId: id }), section,
        ...(catalog ? { revision: catalog.all.revision } : { card: 1 }) });
      if (!d.open || serial !== epoch) return;
      const all = catalog?.all ?? data;
      if (version !== undefined && all.revision < version) return;
      if (current !== id) selected.clear();
      const preserve = source && version !== undefined;
      const inputs = preserve ? [...content.querySelectorAll('input,select')].map(e => e.value) : [];
      version = all.revision;
      loaded = catalog?.all;
      current = requested = id;
      tasks = catalog?.entries ?? new Map([[id, data.task]]);
      if (catalog) for (const key of groups) if (!tasks.has(key)) groups.delete(key);
      if (!team && !id && section !== 'own') section = 'own';
      ui.heading.textContent = source ? tr('assign') : id ? name(id) : tr('title');
      content.replaceChildren(); controls.replaceChildren();
      note.textContent = tr('version', { n: version });
      if (all.calculatedAt) note.textContent += ' · ' + t('ui.tasks.calculated', { at: formatDateTime(all.calculatedAt) });
      if (all.updating) note.textContent += ' · ' + t('ui.tasks.calculating');
      if (source) {
        assignment();
        if (preserve) {
          const controls = [...content.querySelectorAll('input,select')];
          controls.forEach((e, i) => { e.value = inputs[i]; });
          controls[0].onchange();
        }
      } else {
        controls.append(row(refreshButton(), all.undo &&
          button(tr('undo') + ' · ' + tr(all.undo.kind), () => review({ kind: 'undo', operationId: all.undo.id }, ui), 'small')));
        if (team) teamSection(data, serial);
        else if (id) detail(data, serial);
        else list(all.summary, all.unassigned);
      }
      if (explicit && form) form.note.textContent = note.textContent;
      content.dataset.section = section;
      if (preservePosition) {
        content.scrollTop = top;
        if (focus >= 0) d.querySelectorAll('button,input,select')[focus]?.focus({ preventScroll: true });
      } else if (explicit || !source) content.scrollTop = 0;
    } catch (e) {
      if (serial !== epoch) return;
      loaded = null;
      // A cached revision may be stale. Retry that card without the revision
      // first. A direct read has no revision to drop, so check the directory.
      if (id && !verifyTarget && !source && !form && !viewer && !team
          && ['conflict','not-found'].includes(e.code)) {
        const staleRevision = fromDirectory && e.code === 'conflict';
        return load(id, { explicit: true, verifyTarget: !staleRevision, revision });
      }
      requested = current;
      note.textContent = e.message;
      if (!controls.childElementCount) {
        controls.append(refreshButton());
        if (id && !source) controls.append(small('back', () => load(null)));
      }
    } finally {
      if (serial === epoch) pendingRevision = undefined;
    }
  }

  watchTasks(d, chat.id, revision => {
    if (revision != null && revision <= version) return;
    loaded = null;
    if (source || form || viewer || selected.size || groups.size || busy) {
      if (form) form.note.textContent = tr('refresh');
      note.textContent = tr('refresh');
    } else if (revision == null || revision !== pendingRevision) {
      // Navigation resets pendingRevision. Only coalesce notifications for the ongoing read.
      load(requested, { revision });
    }
  });
  d.addEventListener('close', () => { viewer?.close(); form?.d.close(); }, { once: true });
  load(initial);
  return d;
}
