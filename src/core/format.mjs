// Message format: tolerant reading of versions 1-3, strict writing of version 3
// (specification, section 3). Parsing never throws on any input.
import { isReadableId, PARTICIPANT_RE, ATTACHMENT_NAME_RE, threadProblem } from './ids.mjs';

export const SCHEMA_VERSION = 3;
export const MAX_MESSAGE_BYTES = 262144;
export const TYPES = ['question', 'answer', 'review-request', 'review', 'note', 'status', 'summary', 'participant'];
export const STATUSES = ['in-progress', 'blocked', 'closed', 'cancelled'];
const NON_ANSWER_STATUSES = new Set(['in-progress', 'blocked']);
const CLOSING_STATUSES = new Set(['closed', 'cancelled']);
const HEADER_ORDER = ['schema-version', 'created-at', 'from', 'to', 'thread', 'type', 'needs-reply', 'status',
  'urgent', 'in-reply-to', 'closes', 'supersedes', 'participant', 'display-name', 'attachments', 'task-id', 'task-from', 'task-stage'];

export const TASK_STAGES = ['work','review','fix','recheck','requirements','escalation'];
export function validTaskFields(f) {
  const { taskId, taskFrom, taskStage } = f;
  if (taskId == null && taskFrom == null && taskStage == null) return true;
  return f.type !== 'participant' &&
    (taskId == null || !f.inReplyTo && !f.supersedes && typeof taskId === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(taskId)) &&
    (taskStage == null || TASK_STAGES.includes(taskStage)) &&
    (taskFrom == null || typeof taskFrom === 'string' && taskFrom.length <= 255 &&
      !/[\x00-\x1f]/.test(taskFrom) && isReadableId(taskFrom) && !taskId && !f.inReplyTo && !f.supersedes);
}
export function isAssignment(f) {
  return !f.inReplyTo && !f.supersedes && !f.taskFrom && f.to.length > 0 &&
    (f.type === 'review-request' || f.type === 'question' && f.needsReply || !!f.taskStage);
}

const diag = (level, code, message) => ({ level, code, message });

function cleanLegacy(value) {
  let v = value.replace(/\s+#.*$/, '').trim();
  if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1).trim();
  return v;
}
function cleanV3(value) {
  const v = value.trim();
  return /^".*"$/.test(v) ? v.slice(1, -1) : v;
}
const splitList = (value, legacy) => (legacy
  ? value.replace(/["'\[\]]/g, '').split(/[,\s]+/)
  : value.split(',')).map(s => s.trim()).filter(Boolean);
const refOrNull = value => (!value || /^(none|null|~)$/i.test(value) ? null : value);

/**
 * Parse message bytes or text.
 * Returns { version, raw, fields, body, firstLine, diagnostics, valid }.
 * `valid` is false when the message cannot take part in addressed delivery.
 */
export function parseMessage(input) {
  const diagnostics = [];
  let text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input ?? '');
  if (text.charCodeAt(0) === 0xFEFF) { text = text.slice(1); diagnostics.push(diag('warn', 'bom', 'byte order mark')); }
  const normalized = text.replace(/\r\n/g, '\n');
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  const empty = { version: 1, raw: {}, fields: emptyFields(), body: normalized, firstLine: firstLineOf(normalized) };
  if (!match) {
    return { ...empty, diagnostics: [...diagnostics, diag('error', 'no-header', 'the file does not start with a header')], valid: false };
  }
  const raw = {};
  for (const line of match[1].split('\n')) {
    if (!line.trim()) continue;
    const kv = /^([A-Za-z][A-Za-z0-9_-]*)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!kv) { diagnostics.push(diag('warn', 'bad-line', `unreadable header line: ${line.slice(0, 80)}`)); continue; }
    const key = kv[1].toLowerCase();
    if (Object.hasOwn(raw, key)) { diagnostics.push(diag('error', 'duplicate-key', `duplicate header key: ${key}`)); continue; }
    raw[key] = kv[2];
  }
  const body = normalized.slice(match[0].length);
  let version = 1;
  if (raw['schema-version'] !== undefined) {
    const n = Number.parseInt(cleanLegacy(raw['schema-version']), 10);
    if (Number.isInteger(n) && n >= 1) version = n;
    else diagnostics.push(diag('warn', 'bad-version', `unreadable schema-version: ${raw['schema-version']}`));
  }
  const legacy = version < 3;
  const clean = legacy ? cleanLegacy : cleanV3;
  const get = key => (raw[key] === undefined ? undefined : clean(raw[key]));
  if (version > SCHEMA_VERSION) diagnostics.push(diag('warn', 'newer-version', `schema-version ${version} is newer than this tool understands`));

  const fields = emptyFields();
  fields.createdAt = get('created-at') ?? null;
  fields.from = get('from') ?? null;
  if (!fields.from) diagnostics.push(diag('error', 'no-from', 'no sender'));

  const to = get('to');
  if (to === undefined || to === '') {
    if (legacy) fields.toAll = true;
  } else {
    const list = splitList(to, legacy);
    if (list.includes('all')) fields.toAll = true;
    fields.to = list.filter(id => id !== 'all');
  }

  fields.thread = get('thread') ?? '';
  if (!fields.thread) diagnostics.push(diag(legacy ? 'warn' : 'error', 'no-thread', 'no thread'));

  const type = get('type');
  fields.typeRaw = type ?? null;
  if (TYPES.includes(type)) fields.type = type;
  else { fields.type = 'note'; if (type !== undefined) diagnostics.push(diag('warn', 'unknown-type', `unknown type read as note: ${type}`)); }

  const needs = (get('needs-reply') ?? '').toLowerCase();
  fields.needsReply = needs === 'true' || needs === 'yes';
  fields.urgent = (get('urgent') ?? '').toLowerCase() === 'true';
  fields.status = get('status') ?? null;
  fields.inReplyTo = refOrNull(get('in-reply-to'));
  fields.supersedes = refOrNull(get('supersedes'));
  const closes = get('closes');
  fields.closes = closes ? splitList(closes, legacy).filter(id => refOrNull(id)) : [];
  fields.participant = get('participant') ?? null;
  if (raw['display-name'] !== undefined) {
    try { fields.displayName = JSON.parse(raw['display-name']); }
    catch { fields.displayName = get('display-name'); }
    if (typeof fields.displayName !== 'string') fields.displayName = null;
  }
  if (version === 3 && ['task-id','task-stage','task-from'].some(k => Object.hasOwn(raw, k))) {
    const task = {};
    for (const [name, key] of [['task-id','taskId'],['task-stage','taskStage'],['task-from','taskFrom']])
      if (Object.hasOwn(raw, name)) task[key] = get(name);
    if (validTaskFields({ ...fields, ...task })) Object.assign(fields, task);
    else diagnostics.push(diag('warn', 'bad-task', 'invalid task metadata'));
  }
  const attachments = get('attachments');
  if (attachments) {
    for (const item of splitList(attachments, false)) {
      const at = /^([^:]+):([0-9a-f]{64})$/.exec(item);
      if (at) fields.attachments.push({ name: at[1], sha256: at[2] });
      else diagnostics.push(diag('warn', 'bad-attachment', `unreadable attachment entry: ${item.slice(0, 80)}`));
    }
  }
  if (fields.type === 'participant' && !fields.participant) diagnostics.push(diag('error', 'no-participant', 'participant card without a participant id'));

  return { version, raw, fields, body, firstLine: firstLineOf(body), diagnostics,
    valid: !diagnostics.some(d => d.level === 'error') };
}

function emptyFields() {
  return { createdAt: null, from: null, to: [], toAll: false, thread: '', type: 'note', typeRaw: null,
    needsReply: false, urgent: false, status: null, inReplyTo: null, closes: [], supersedes: null,
    participant: null, displayName: null, attachments: [] };
}

function firstLineOf(body) {
  for (const line of String(body).split('\n')) {
    const text = line.replace(/^#+\s*/, '').trim();
    if (text) return text.length > 160 ? `${text.slice(0, 157)}...` : text;
  }
  return '';
}

/** Is this message a reply that settles a request, as opposed to "working on it"? */
export const isProgressStatus = fields => fields.type === 'status' && NON_ANSWER_STATUSES.has(fields.status ?? '');
export const isClosingStatus = fields => fields.type === 'status' && CLOSING_STATUSES.has(fields.status ?? '');

export function nameProblem(value) {
  return typeof value !== 'string' || !value.trim() || value.length > 80 || /[\u0000-\u001f\u007f]/.test(value)
    ? 'name must be 1–80 characters on one line' : null;
}

/** Problems that prevent publishing a new version-3 message; an empty array means it may be sent. */
export function validateNew(fields, body, { roster } = {}) {
  const errors = [];
  if (!PARTICIPANT_RE.test(fields.from ?? '')) errors.push(`from: invalid participant id "${fields.from ?? ''}"`);
  if (!TYPES.includes(fields.type)) errors.push(`type: must be one of ${TYPES.join(', ')}`);
  const to = fields.to ?? [];
  if (!to.length && fields.type !== 'participant') errors.push('to: at least one recipient is required');
  for (const id of to) {
    if (!PARTICIPANT_RE.test(id)) errors.push(`to: invalid participant id "${id}"`);
    else if (roster && !roster.includes(id)) errors.push(`to: unknown participant "${id}" (known: ${roster.join(', ') || 'none'})`);
  }
  if (new Set(to).size !== to.length) errors.push('to: a recipient is listed twice');
  const topicError = threadProblem(fields.thread);
  if (topicError) errors.push(`thread: ${topicError}; use letters/digits, combining marks after the first character, hyphens and / (e.g. команда/перекличка)`);
  if (fields.type === 'status' && !STATUSES.includes(fields.status)) errors.push(`status: must be one of ${STATUSES.join(', ')}`);
  if (fields.type !== 'status' && fields.status) errors.push('status: only allowed with type status');
  if (fields.type === 'participant' && !PARTICIPANT_RE.test(fields.participant ?? '')) errors.push('participant: a valid participant id is required for a card');
  if (fields.displayName !== null && fields.displayName !== undefined && (fields.type !== 'participant' || nameProblem(fields.displayName)))
    errors.push('display-name: only a participant card with a valid name is allowed');
  for (const a of fields.attachments ?? []) {
    if (!ATTACHMENT_NAME_RE.test(a.name)) errors.push(`attachments: invalid file name "${a.name}"`);
    if (!/^[0-9a-f]{64}$/.test(a.sha256 ?? '')) errors.push(`attachments: missing sha256 for "${a.name}"`);
  }
  for (const key of ['createdAt', 'thread', 'from']) {
    if (/[\r\n]/.test(String(fields[key] ?? ''))) errors.push(`${key}: line breaks are not allowed`);
  }
  if (!validTaskFields(fields)) errors.push('invalid task metadata');
  if (Buffer.byteLength(buildMessage(fields, body), 'utf8') > MAX_MESSAGE_BYTES) errors.push(`message is larger than ${MAX_MESSAGE_BYTES} bytes`);
  return errors;
}

/** Serialize a version-3 message. Call validateNew first. */
export function buildMessage(fields, body) {
  const header = {
    'schema-version': String(SCHEMA_VERSION),
    'created-at': fields.createdAt,
    from: fields.from,
    to: (fields.to ?? []).join(', '),
    thread: fields.thread,
    type: fields.type,
    'needs-reply': fields.needsReply ? 'true' : 'false',
    status: fields.status || undefined,
    urgent: fields.urgent ? 'true' : undefined,
    'in-reply-to': fields.inReplyTo || undefined,
    closes: fields.closes?.length ? fields.closes.join(', ') : undefined,
    supersedes: fields.supersedes || undefined,
    participant: fields.participant || undefined,
    'display-name': fields.displayName === null || fields.displayName === undefined ? undefined : JSON.stringify(fields.displayName),
    'task-id': fields.taskId, 'task-from': fields.taskFrom, 'task-stage': fields.taskStage,
    attachments: fields.attachments?.length ? fields.attachments.map(a => `${a.name}:${a.sha256}`).join(', ') : undefined,
  };
  const lines = ['---'];
  for (const key of HEADER_ORDER) if (header[key] !== undefined && header[key] !== null) lines.push(`${key}: ${header[key]}`);
  lines.push('---');
  return lines.join('\n') + '\n' + canonicalBody(body);
}

export function canonicalBody(body) {
  let text = String(body ?? '').replace(/\r\n/g, '\n').replace(/^﻿/, '');
  if (!text.endsWith('\n')) text += '\n';
  return text;
}

/** Local time with offset, e.g. 2026-11-28T17:30:00+03:00. */
export function localTimestamp(now = new Date()) {
  const pad = n => String(Math.abs(n)).padStart(2, '0');
  const offset = -now.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
    + `${sign}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`;
}
