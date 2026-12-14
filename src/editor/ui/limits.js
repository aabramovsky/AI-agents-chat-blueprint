import { t, currentLanguage } from './i18n.js';

const names = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' };
const number = n => new Intl.NumberFormat(currentLanguage(), { maximumFractionDigits: 2 }).format(n);
const when = n => new Intl.DateTimeFormat(currentLanguage(), { dateStyle: 'short', timeStyle: 'short' }).format(n);
const usd = n => new Intl.NumberFormat(currentLanguage(), { style: 'currency', currency: 'USD', maximumFractionDigits: 8 }).format(n);

export function displayCost(cost) {
  if (!cost) return '—';
  if (cost.unit === 'USD') return usd(cost.amount);
  const amount = new Intl.NumberFormat(currentLanguage(), { maximumFractionDigits: 8 }).format(cost.amount);
  return t('ui.limits.credits', { amount });
}

export function limitingWindow(source, now) {
  return source?.current.filter(r => r.general && r.used != null && r.validUntil > now)
    .sort((a, b) => b.used - a.used || (a.reset ?? Infinity) - (b.reset ?? Infinity))[0];
}

function duration(ms) {
  const minutes = Math.ceil(ms / 60000);
  if (minutes >= 1440) return t('ui.limits.days', { n: Math.floor(minutes / 1440), hours: Math.floor(minutes / 60) % 24 });
  if (minutes >= 60) return t('ui.limits.hours', { n: Math.floor(minutes / 60), minutes: minutes % 60 });
  return t('ui.limits.minutes', { n: minutes });
}

const label = r => {
  if (r.window) return [r.name === 'codex' ? 'Codex' : r.name, r.minutes ? duration(r.minutes * 60000) : r.window].join(' · ');
  const known = { rolling: t('ui.limits.rolling'), weekly: t('ui.limits.weekly'), monthly: t('ui.limits.monthly') };
  if (r.name === 'five_hour') return duration(5 * 3600000);
  if (r.name === 'seven_day') return known.weekly;
  if (r.name === 'unknown') return 'Claude Code';
  if (Object.hasOwn(known, r.name)) return 'Go · ' + known[r.name];
  if (!r.scope) return r.name;
  return ['Console', r.scope === 'each' ? t('ui.limits.each') : t('ui.limits.combined'),
    r.per === 'model' ? t('ui.limits.perModel') : t('ui.limits.perSet'),
    r.shared && t('ui.limits.shared'), r.coverage === 'all' && t('ui.limits.all'),
    ...r.models.map(m => m.name + (m.spent == null ? '' : ' (' + usd(m.spent) + ')')),
    ...r.vendors, r.minPrice != null && t('ui.limits.minPrice', { value: usd(r.minPrice) })].filter(Boolean).join(' · ');
};
const stateText = r => r.status === 'rejected' ? t('ui.limits.blocked') :
  r.status === 'allowed_warning' ? t('ui.limits.warning') : r.status === 'allowed' ? t('ui.limits.allowed') : '—';
const remaining = r => r.used != null ? number(100 - r.used) + '%' :
  r.spent != null ? usd(Math.max(0, r.limit - r.spent)) : stateText(r);
const used = r => r.used != null ? number(r.used) + '%' :
  r.spent != null ? usd(r.spent) + ' / ' + usd(r.limit) : '—';

export function createLimits({ el, button, api, selected }) {
  let data, dialog, choice, content, error = false, revision = 0, count = 30;
  const source = id => data?.providers.find(p => p.provider === id);
  const active = () => Object.hasOwn(names, selected()) ? selected() : 'codex';
  const reset = (row, now) => row.reset ? when(row.reset) + (row.reset > now ? ' · ' +
    t('ui.limits.in', { time: duration(row.reset - now) }) : '') : '—';

  function paint(target, now = Date.now()) {
    const provider = active();
    const current = source(provider);
    const row = !error && limitingWindow(current, now);
    const status = current?.current.find(r => r.general && r.status && r.validUntil > now);
    const text = row ? remaining(row) : !error && status ? stateText(status) : '';
    const countdown = row?.reset ? duration(row.reset - now) : '';
    target.title = [names[provider], t('ui.limits.title'), row && label(row), row && reset(row, now)].filter(Boolean).join(' · ');
    target.replaceChildren(el('span', {}, t('ui.limits.button')),
      text && el('strong', {}, text), countdown && el('span', { class: 'limit-time' }, countdown));
  }

  function draw() {
    const now = Date.now();
    const target = document.querySelector('.limits-button');
    if (target) paint(target, now);
    if (!dialog?.open) return;
    const s = source(choice);
    const line = text => el('p', { class: 'limit-note' }, text);
    const empty = { codex: t('ui.limits.noCodex'), claude: t('ui.limits.noClaude'), opencode: t('ui.limits.noOpenCode') };
    const previous = content.scrollTop;
    const current = (s?.current ?? []).map(row => {
      const expired = error || row.validUntil <= now;
      return el('section', { class: 'limit-entry' },
        el('div', { class: 'limit-heading' }, el('strong', {}, label(row)),
          el('strong', { class: expired ? 'limit-stale' : '' }, expired ? t('ui.limits.stale')
            : row.status === 'rejected' ? stateText(row) : remaining(row))),
        row.used != null && el('progress', { max: 100, value: 100 - row.used, 'aria-label': t('ui.limits.remaining') }),
        row.used == null && row.spent == null ? expired && line(stateText(row))
          : line(t('ui.limits.split', { used: used(row), remaining: remaining(row) })),
        line(t('ui.limits.reset', { time: reset(row, now) })),
        line(t('ui.limits.measured', { time: when(row.at) })));
    });
    const history = s?.history ?? [];
    const table = el('div', { class: 'limit-table' }, el('table', {},
      el('thead', {}, el('tr', {}, [t('ui.limits.time'), t('ui.limits.period'), t('ui.limits.used'),
        t('ui.limits.remaining'), t('ui.limits.resetAt')].map(x => el('th', { scope: 'col' }, x)))),
      el('tbody', {}, history.slice(0, count).map((row, i) => el('tr',
        { class: i && history[i - 1].epoch !== row.epoch ? 'limit-series' : '' },
        el('td', {}, when(row.at)), el('td', {}, label(row)), el('td', {}, used(row)),
        el('td', {}, remaining(row)), el('td', {}, row.reset ? when(row.reset) : '—'))))));
    content.replaceChildren(...[
      data?.storageError && line(t('ui.limits.storageError')), (error || s?.error) && line(t('ui.limits.error')),
      s?.updating && line(t('ui.limits.loading')), ...current,
      !current.length && !s?.updating && line(empty[choice]),
      history.length && el('h3', {}, t('ui.limits.history')), history.length && table,
      history.length > count && button(t('ui.tokens.older'), () => { count += 50; draw(); }, 'small'),
    ].filter(Boolean));
    content.scrollTop = previous;
  }

  async function read(refresh = false) {
    const ticket = ++revision;
    try {
      const result = await api('/api/limits' + (dialog?.open ? '?history=1' : ''), refresh ? 'POST' : 'GET', refresh ? {} : undefined);
      if (ticket !== revision) return;
      data = result;
      error = false;
    } catch { if (ticket !== revision) return; error = true; }
    draw();
  }

  function open() {
    if (dialog?.open) return;
    choice = active();
    count = 30;
    dialog = el('dialog', { class: 'limits-dialog', 'aria-labelledby': 'limits-title' });
    content = el('div', { class: 'limits-content' });
    const tabs = el('div', { class: 'limit-tabs' });
    function select(id) {
      count = 30;
      choice = id;
      content.scrollTop = 0;
      for (const tab of tabs.children) tab.setAttribute('aria-pressed', String(tab.dataset.provider === choice));
      draw();
    }
    for (const [id, name] of Object.entries(names)) {
      const tab = button(name, () => select(id), 'small quiet');
      tab.dataset.provider = id;
      tabs.append(tab);
    }
    dialog.append(el('div', { class: 'dialog-head' }, el('div', {},
      el('h2', { id: 'limits-title' }, t('ui.limits.title')), el('p', {}, t('ui.limits.note'))),
      button(t('ui.common.close'), () => dialog.close(), 'quiet', 'close')),
      tabs, content, el('div', { class: 'dialog-footer' },
        button(t('ui.common.refresh'), () => read(true), 'small', 'refresh')));
    dialog.addEventListener('close', () => { dialog.remove(); dialog = null; }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    select(choice);
    read();
  }

  setInterval(draw, 30000); // only the local countdown
  return { read, open, control() {
    const result = button('', open, 'quiet small limits-button');
    result.setAttribute('aria-haspopup', 'dialog');
    paint(result);
    return result;
  } };
}
