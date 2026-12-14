import { t } from '../i18n/node.mjs';
import { metricsFor } from './selection-totals.mjs';
import { projected } from './turn-view.mjs';

const literal = value => String(value ?? '').replace(/\r\n?|\n/g, '\n    ');
const iso = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const types = new Set(['input','owner','chat','system','tool','approval','notice']);
const basename = entry => 'turn-' + entry.number + '-' + entry.row.end;
const encode = value => JSON.stringify(value, (_, v) => v === undefined ? null : v)
  .replace(/[\u007f-\u009f\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

export function info(set, job) {
  return { schema: 1, exported: job.at, zone: 'UTC', mode: job.full ? 'full' : 'brief',
    taskRevision: set.taskRevision, asOf: set.asOf, digest: set.observed,
    project: { id: set.ref.projectId, name: set.projectName }, chat: { id: set.ref.chatId, name: set.chatName },
    agent: { id: set.ref.agentId, name: set.name } };
}

export function describeTurn(view, entry, prev) {
  const meta = metricsFor(entry.row);
  const h = view.header;
  return { turnRef: entry.ref, number: entry.number, skippedBefore: prev ? entry.number - prev.number - 1 : 0,
    ...meta, started: iso(meta.started), finished: iso(meta.finished), provider: h.provider || null,
    requested: h.requested ?? null, configured: h.configured ?? null, modelSteps: h.modelSteps,
    incomplete: h.incomplete || meta.incomplete, unresolvedInputs: view.unknown.length,
    tools: h.tools, toolErrors: h.errors, tasks: entry.tasks ?? null, folder: basename(entry) };
}

function* events(view, parts, files) {
  for (const e of projected(view, parts, view.normal)) {
    e.at = iso(e.at);
    if (e.type === 'input') {
      e.key = 'input-' + e.seq;
      e.queuedAt = iso(e.queuedAt);
      e.attempts = e.attempts.map(attempt => ({ ...attempt, at: iso(attempt.at) }));
      e.attachments = files.get(e.seq) ?? [];
    }
    yield e;
  }
}

// YAML 1.2 block mappings with JSON-quoted scalars and flow collections.
// Only fixed field names become YAML keys.
export function* yaml(view, parts, files, context, row) {
  for (const [key, value] of Object.entries({ ...context, ...row }))
    yield key + ': ' + encode(value) + '\n';
  yield view.normal.length ? 'events:\n' : 'events: []\n';
  for (const event of events(view, parts, files)) {
    let indent = '  - ';
    for (const [key, value] of Object.entries(event)) {
      yield indent + key + ': ' + encode(value) + '\n';
      indent = '    ';
    }
  }
}

export function* markdown(view, parts, files, row) {
  const label = (key, values) => t(view.language, key, values);
  yield '# ' + label('ui.turn.title', { n: row.number }) + '\n\n';
  if (row.incomplete) yield label('ui.turn.incomplete') + '\n\n';
  if (row.unresolvedInputs) yield label('ui.turn.excluded') + '\n\n';
  yield label('ui.turn.tools', { n: row.tools, failed: row.toolErrors }) + '\n\n';
  for (const e of events(view, parts, files)) {
    const kind = e.type === 'input' ? e.source : e.type;
    const author = e.type === 'text' ? view.name : label('ui.turn.' + (types.has(kind) ? kind : 'input'));
    yield '---\n\n    ' + literal(author) + ' · ' + literal(e.at) + ' · #' + e.seq + '\n';
    if (e.link) yield '    ' + label('ui.turn.' + e.link) + '\n';
    if (e.name || e.status || e.decision) yield '    ' + literal([e.name, e.status, e.decision].filter(Boolean).join(' · ')) + '\n';
    if (e.text) yield '    ' + literal(e.text) + '\n';
    for (const f of e.attachments ?? []) {
      yield '    ' + literal(f.name) + ' · ' + f.status + '\n';
      if (f.path) yield '\n[' + label('ui.turn.file') + '](../' + encodeURI(f.path) + ')\n\n';
    }
    yield '\n';
  }
}

export function* contents(set, context, rows) {
  const label = (key, values) => t(set.language, key, values);
  yield '# ' + label('ui.selection.title') + '\n\n';
  for (const field of [context.project, context.chat, context.agent])
    yield '    ' + literal(field.name) + ' · ' + literal(field.id) + '\n';
  yield '    ' + context.exported + ' · ' + context.zone + ' · v' + context.schema + ' · ' + context.mode + '\n\n';
  yield (context.taskRevision == null ? label('errors.tasks.storage') :
    label('ui.tasks.version', { n: context.taskRevision })) + '\n\n';
  const s = set.summary;
  yield label('ui.tokens.coverage', { measured: s.measured, turns: s.selected }) + '\n\n';
  for (const key of ['input', 'cached', 'output', 'reasoning', 'total'])
    yield '- ' + label('ui.tokens.' + key) + ' — ' + (s[key] ?? '—') + '\n';
  yield '- ' + label('ui.selection.coverage', { reason: s.knownReasoning, timed: s.timed, priced: s.priced }) + '\n';
  yield '- ' + label('ui.selection.outcomes', { ...s.outcomes, incomplete: s.incomplete }) + '\n';
  for (const [key, value] of [['ui.turn.fresh',s.freshInput], ['ui.selection.fresh',s.freshTotal],
      ['ui.tokens.cacheShare',s.share == null ? null : (s.share * 100).toFixed(1) + '%'],
      ['ui.selection.duration',s.duration], ['ui.selection.elapsed',s.elapsed]]) {
    const time = key === 'ui.selection.duration' || key === 'ui.selection.elapsed';
    yield '- ' + label(key) + ' — ' + (value == null ? '—' : time ? label('ui.turn.duration', { n: value / 1000 }) : value) + '\n';
  }
  for (const cost of s.costs) yield '- ' + cost.amount + ' ' + cost.unit + ' · ' + cost.source + ' (' + cost.measured + ')\n';
  yield '\n[JSON](usage.json) · [CSV](usage.csv) · [' + label('ui.selection.files') + '](attachments.json)\n\n';
  for (const row of rows) {
    if (row.skippedBefore) yield '- ' + label('ui.selection.skipped', { n: row.skippedBefore }) + '\n';
    yield '- [' + label('ui.turn.title', { n: row.number }) + '](' + row.folder + '/dialogue.md) · [YAML](' +
      row.folder + '/turn.yaml) · ' + (row.usage?.total ?? '—') + (row.incomplete ? ' · ' + label('ui.turn.incomplete') : '') + '\n';
  }
}

export function csvCell(value) {
  if (value == null) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const prefix = /^[\s\p{Cc}\p{Cf}]*[=+@\-＝＋－＠]|^[\t\r\n]/u.test(value) ? "'" : '';
  return '"' + prefix + String(value).replaceAll('"', '""') + '"';
}

export function* csv(rows) {
  const keys = ['input','cached','output','reasoning','total','freshInput','freshTotal','share'];
  yield '\ufeffprojectId,chatId,agentId,generation,endSeq,digest,number,started,finished,durationMs,outcome,incomplete,provider,model,effort,' +
    keys.join(',') + ',amount,unit,source\r\n';
  for (const r of rows) {
    const k = r.turnRef;
    yield [k.projectId,k.chatId,k.agentId,k.generation,k.endSeq,k.digest,r.number,r.started,r.finished,r.duration,
      r.outcome,r.incomplete,r.provider,r.model,r.configured?.effort,...keys.map(key => r.usage?.[key]),
      r.cost?.amount,r.cost?.unit,r.cost?.source].map(csvCell).join(',') + '\r\n';
  }
}
