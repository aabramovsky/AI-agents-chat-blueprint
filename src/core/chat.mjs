// One installed chat: opening, creating, joining, sending, status.
import { existsSync, readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Store, StoreError, sha256 } from './store.mjs';
import { bodyBytes, fileProofs, intentOf, receipt, sameReceipt, signature, validReceipt } from './message-intent.mjs';
import { State } from './state.mjs';
import { MAX_MESSAGE_BYTES, buildMessage, validateNew, parseMessage, localTimestamp, nameProblem } from './format.mjs';
import { makeId, resolveRef, slugify, isValidNewId, parseId, PARTICIPANT_RE, RefError, normalizeThread } from './ids.mjs';
import { buildIndex, owedBy, owedTo, isAddressedTo, requiresAction, currentSummaries, roster, withdrawnByAuthor,
  PARTICIPANTS_THREAD, RULES_THREAD } from './views.mjs';
import { readBinding, wireId, participantIdentity, ensureLocalIdentity, resumeActivation } from './identity.mjs';
import { conversationFiles } from './conversation-files.mjs';
import { fullHeaders, mailHeaders } from './mail-index.mjs';
import { readMark } from './keyed-participants.mjs';

export const EXIT = { OK: 0, USAGE: 1, NOTHING: 3, CONFLICT: 4, TRANSPORT: 5, INTERNAL: 10 };

export class ChatError extends Error {
  constructor(message, code = EXIT.USAGE, kind = 'error', details = undefined) {
    super(message); this.code = code; this.kind = kind; this.details = details;
  }
}

export const DEFAULT_LIMITS = {
  batchMessages: 10, batchBytes: 49152, announcements: 3, reminderIntervalSeconds: 120,
  chainNotifications: 5, sessionAliveSeconds: 900, readOutputBytes: 60000, noticeChars: 3000, inlineChars: 0,
};

export function openChat(root, { verifyStore } = {}) {
  const chatRoot = path.resolve(root);
  const files = conversationFiles(chatRoot);
  const { gitDir, localDir } = files;
  verifyStore?.(gitDir, files);
  if (!Store.exists(gitDir)) {
    if (files.isolated) throw new ChatError(`Cannot open ${path.join(gitDir,'HEAD')}`, EXIT.INTERNAL, 'store-unreadable');
    throw new ChatError(`not an agents-chat installation: ${chatRoot} (no store.git)`, EXIT.USAGE, 'no-chat');
  }
  const state = new State(localDir, files);
  const config = state.config();
  state.ensure();
  const ctx = { root: chatRoot, state, store: new Store(gitDir, { signalFile: state.signalFile }), config,
    limits: { ...DEFAULT_LIMITS, ...(config.limits ?? {}) } };
  if (readBinding(state)?.state === 'activating') {
    try { resumeActivation(ctx); }
    catch (error) { error.message = `Соединение не завершено (${path.join(localDir, 'bridge.json')}). Повторное открытие продолжит ту же операцию; файл привязки не удаляйте. ${error.message}`; throw error; }
  }
  return ctx;
}

/** Create the installation data. `adoptRemote(store)` fetches an existing chat and returns its head. */
export function initChat(root, { chatId, remote = null, adoptRemote = null } = {}) {
  const chatRoot = path.resolve(root);
  const { gitDir, localDir, isolated } = conversationFiles(chatRoot);
  if (isolated || Store.exists(gitDir)) {
    return { created: false, ...openChat(chatRoot) };
  }
  const state = new State(localDir);
  state.ensure();
  if (adoptRemote) Store.adopt(gitDir, adoptRemote, { signalFile: state.signalFile });
  else Store.create(gitDir, { chatId, signalFile: state.signalFile });
  state.updateConfig(config => ({
    v: 1, machine: config.machine ?? `m-${randomBytes(4).toString('hex')}-${os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 20)}`,
    ...config, transport: remote ? { name: 'git', remote } : (config.transport ?? null),
  }));
  return { created: true, adopted: Boolean(adoptRemote), ...openChat(chatRoot) };
}

// Public full view and narrow command views share the same pinned index.
export function snapshot(ctx, query) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const binding = readBinding(ctx.state);
    const head = ctx.readHead ? ctx.readHead() : ctx.store.head();
    if (!head) throw new StoreError('Cannot read the conversation head','corrupt');
    const scope = query && {...query};
    const messages = mailHeaders(ctx,head,binding,scope);
    if (JSON.stringify(binding) !== JSON.stringify(readBinding(ctx.state))) continue;
    return { head, messages, index:scope?.index ?? buildIndex(messages), binding,
      ...(scope?.partialRoster && {partialRoster:true}),
      ...(scope?.candidates && {candidates:scope.candidates}),
      ...(scope?.afterBaseline && {afterBaseline:scope.afterBaseline}), ...(scope?.total!=null && {total:scope.total}) };
  }
  throw new ChatError('Связь чата меняется; повторите чтение', EXIT.CONFLICT, 'busy');
}

export function sessionAlive(session, limits, now = Date.now()) {
  return Boolean(session?.lastActive) && now - Date.parse(session.lastActive) <= limits.sessionAliveSeconds * 1000;
}

/** Participant state for a command; verifies the session binding and records activity. */
export function requireParticipant(ctx, me, session = null, { touch = true, activity = true } = {}) {
  if (!PARTICIPANT_RE.test(me ?? '')) throw new ChatError('a participant id is required: --as <id>', EXIT.USAGE, 'no-participant');
  const current = ctx.state.participant(me,{activity,shared:true});
  if (!current?.baseline) throw new ChatError(`participant ${me} has not completed joining on this machine: run join --as ${me}`, EXIT.CONFLICT, 'not-joined');
  if (session && !current.session?.sid) {
    throw new ChatError(`participant ${me} has no session bound: run join --as ${me} --session ${session}`, EXIT.CONFLICT, 'not-bound');
  }
  if (session && current.session.sid !== session) {
    throw new ChatError(`participant ${me} is bound to another session (${current.session.sid}); run join --as ${me} --session ${session}`
      + `${sessionAlive(current.session, ctx.limits) ? ' --takeover' : ''}`, EXIT.CONFLICT, 'session-mismatch');
  }
  if (!touch) return current;
  return ctx.state.updateParticipant(me, p => {
    if (p?.session?.sid !== current.session?.sid || p?.session?.run !== current.session?.run ||
        p?.session?.joinedAt !== current.session?.joinedAt)
      throw new ChatError('session binding changed', EXIT.CONFLICT, 'session-mismatch');
    return { ...p, session: { ...(p.session ?? {}), lastActive: new Date().toISOString() } };
  });
}

const ageOf = (message, now = Date.now()) => {
  const at = Date.parse(message.fields.createdAt ?? '') || message.arrival.committedAt * 1000 || now;
  return Math.max(0, Math.round((now - at) / 1000));
};

export const brief = (m, extra = {}) => ({ id: m.id, from: m.fields.from, thread: m.fields.thread, type: m.fields.type,
  needs_reply: m.fields.needsReply, urgent: m.fields.urgent, bytes: m.bytes, first_line: m.firstLine, ...extra });

export function mailboxQuery(me, state) {
  return {me,read:state.read,baseline:state.baseline,version:state.markVersion,previous:state.previousMark};
}

function unreadCandidates(snap, me, participantState, {excludeCards=false, messages=snap.messages} = {}) {
  me = wireId(snap.binding, me);
  const read = participantState.read ?? {};
  // A guest count already checked every ordinary candidate against this
  // exact reader. Cards, full views and new readers still need their checks.
  const checked = excludeCards && snap.candidates && snap.checkedRead===read;
  return messages.filter(m => (m.fields?.type === 'participant'
      ? !excludeCards : !snap.candidates || snap.candidates.has(m.id))
    && isAddressedTo(m, me, snap.index) && (checked || !readMark(read,m.id))
    && !snap.index.supersededBy.has(m.id)
    && !(m.fields.needsReply && withdrawnByAuthor(m, snap.index)));
}

function sinceJoin(ctx, snap, baseline, candidates) {
  const old = ctx.store.presentAt(baseline,
    candidates.filter(m=>!snap.afterBaseline?.has(m.id)).map(m=>m.id));
  return candidates.filter(m => !old.has(m.id));
}

export function unreadOf(ctx, snap, me, participantState, options) {
  return sinceJoin(ctx,snap,participantState.baseline,unreadCandidates(snap,me,participantState,options));
}

/** Load fresh readers inside each receipt snapshot. Null asks for a fresh roster. */
export function unreadCounts(ctx, roster, loadReaders) {
  if (typeof loadReaders !== 'function') throw new TypeError('Expected a guest reader factory');
  // The header index has its own transaction. Pin registrations and all
  // receipt lookups together even if the index is disabled.
  const collect = source => {
    const states = loadReaders();
    let views;
    if (states.size && source.partialRoster) {
      const query = {rosterIds:roster.index.rosterIds,
        mailboxes:Array.from(states,([me,state])=>({...mailboxQuery(me,state),countOnly:true}))};
      if (mailHeaders(ctx,roster.head,roster.binding,query) === null) return {missingIndex:true};
      if (query.stale) return null;
      views = query.views;
    }
    const selected = Array.from(states,([me,state])=>{
      const snap = views?.get(me) ?? source;
      return {me,snap,baseline:state.baseline,candidates:unreadCandidates(snap,me,state,{excludeCards:true})};
    });
    return {selected};
  };
  const page = source => ctx.state.keyed ? ctx.state.keyed.readPage(()=>collect(source)) : collect(source);
  let result = page(roster);
  if (result?.missingIndex) {
    // Release the first snapshot before Git, then start with fresh readers.
    const messages = fullHeaders(ctx,roster.head,roster.binding);
    result = page({messages,binding:roster.binding,index:buildIndex(messages)});
  }
  if (!result) return null;
  if (roster.partialRoster && result.selected.length &&
      JSON.stringify(roster.binding) !== JSON.stringify(readBinding(ctx.state))) return null;
  const counts = new Map();
  for (const {me,snap,baseline,candidates} of result.selected)
    counts.set(me,sinceJoin(ctx,snap,baseline,candidates).length);
  return counts;
}

/**
 * Bind this session to a participant, publish or refresh the participant card, and report where things stand.
 */
export function join(ctx, { me, session = 'manual', harness = null, roleFile = null, roleText = null, name = null, takeover = false } = {}) {
  if (!PARTICIPANT_RE.test(me ?? '')) throw new ChatError('a valid participant id is required: --as <id>', EXIT.USAGE, 'no-participant');
  if (name !== null && nameProblem(name)) throw new ChatError(nameProblem(name), EXIT.USAGE, 'invalid-name');
  if (name !== null) name = name.trim().normalize('NFC');
  const sender = ensureLocalIdentity(ctx, me);
  const joinedAt = new Date().toISOString(), run = randomUUID();
  let existing;
  ctx.state.updateParticipant(me, p => {
    if (p?.session?.sid && p.session.sid !== session && sessionAlive(p.session, ctx.limits) && !takeover)
      throw new ChatError(`participant ${me} is already served by a live session (${p.session.sid}, ${p.session.harness ?? 'unknown harness'}); use --takeover to replace it`, EXIT.CONFLICT, 'occupied');
    existing = p;
    return { v: 1, participant: me, ...(p ?? {}),
      session: { sid: session, run, harness, joinedAt, lastActive: joinedAt } };
  });
  try {
    let snap = snapshot(ctx);
    let role = roleText ?? (roleFile ? readFileSync(roleFile, 'utf8') : null);
    const mine = (snap.index.cards.get(sender) ?? []).filter(card => card.fields.from === sender);
    const current = mine[mine.length - 1] ?? null;
    const currentBody = current ? parseMessage(ctx.store.readMessageBytes(current.id)).body : null;
    const displayName = name ?? current?.fields.displayName ?? null;
    let published = null;
    if (!current || displayName !== current.fields.displayName || (role !== null && normalizeBody(role) !== normalizeBody(currentBody))) {
      const body = role ?? currentBody ?? `Участник ${me}.`;
      const fields = { createdAt: localTimestamp(), from: sender, to: snap.index.rosterIds.filter(id => id !== sender), thread: PARTICIPANTS_THREAD,
        type: 'participant', needsReply: false, participant: sender, displayName, supersedes: current?.id ?? null };
      const id = makeId({ from: sender, slug: 'participant', existingIds: snap.messages.map(m => m.id) });
      ctx.store.publish({ id, bytes: buildMessage(fields, body), author: sender, subject: `${sender}: participant card`, bridgeRevision: snap.binding?.revision });
      published = id;
      snap = snapshot(ctx);
    }
    const firstTime = !existing?.baseline;
    const hadHistory = snap.messages.some(m => m.fields.type !== 'participant');
    const next = ctx.state.updateParticipant(me, p => {
      if (p?.session?.run !== run) throw new ChatError('session binding changed during join', EXIT.CONFLICT, 'occupied');
      return { v: 1, participant: me, read: {}, chains: {}, ...p,
        baseline: p.baseline ?? snap.head, baselineAt: p.baselineAt ?? new Date().toISOString() };
    });
    const unread = unreadOf(ctx, snap, me, next);
    const card = (snap.index.cards.get(sender) ?? []).at(-1);
    const rules = currentSummaries(snap.index, RULES_THREAD).at(-1);
    const now = Date.now();
    return {
      participant: me, name: displayName ?? me, session, run, joined_first_time: firstTime, card: card?.id ?? null, card_published: published,
      role: card ? parseMessage(ctx.store.readMessageBytes(card.id)).body.trim() : null,
      rules: rules ? parseMessage(ctx.store.readMessageBytes(rules.id)).body.trim() : null,
      unread: unread.length, action: unread.filter(m => requiresAction(m, sender, snap.index)).length,
      owed_by_me: owedBy(sender, snap.index).map(m => brief(m, { age_seconds: ageOf(m, now) })),
      owed_to_me: owedTo(sender, snap.index).map(o => brief(o.message, { waiting_for: o.waitingFor, age_seconds: ageOf(o.message, now) })),
      // A participant who joins a chat already in progress gets the current summaries of all threads as a way in.
      summaries: firstTime
        ? currentSummaries(snap.index, '').filter(s => s.fields.thread !== RULES_THREAD).slice(-5).map(s => ({ thread: s.fields.thread, id: s.id, first_line: s.firstLine }))
        : activeThreadSummaries(snap, sender),
      // After a lost state nothing is replayed automatically: the open requests are listed for the agent to judge.
      recovery: firstTime && hadHistory,
      history_count: snap.messages.filter(m => m.fields.type !== 'participant').length,
      roster: snap.index.rosterIds,
    };
  } catch (error) {
    ctx.state.updateParticipant(me, p => p?.session?.sid === session && p.session.run === run
      ? { ...p, session: existing?.session ?? null } : null);
    throw error;
  }
}

/**
 * End the binding of a session that is closing. Only the bound session can do it; for any other
 * session this is a no-op. After it a new session may join without --takeover.
 */
export function leave(ctx, { me, session, run } = {}) {
  if (!PARTICIPANT_RE.test(me ?? '')) throw new ChatError('a valid participant id is required: --as <id>', EXIT.USAGE, 'no-participant');
  if (!session) throw new ChatError('leave needs the id of the session that is ending: --session <sid>', EXIT.USAGE, 'no-session');
  // The check and the change happen under one lock: a late SessionEnd must not wipe a binding that
  // another session took in the meantime.
  let left = false;
  ctx.state.updateParticipant(me, p => {
    if (!p?.session?.sid || p.session.sid !== session || (run && p.session.run !== run)) return null;
    left = true;
    return { ...p, session: null, lastSession: { ...p.session, endedAt: new Date().toISOString() } };
  });
  return { participant: me, left, bound_session: left ? null : ctx.state.participant(me)?.session?.sid ?? null };
}

const normalizeBody = text => String(text ?? '').replace(/\r\n/g, '\n').trim();

function activeThreadSummaries(snap, me) {
  const threads = new Set();
  for (const m of owedBy(me, snap.index)) threads.add(m.fields.thread);
  for (const o of owedTo(me, snap.index)) threads.add(o.message.fields.thread);
  const result = [];
  for (const thread of threads) {
    for (const s of currentSummaries(snap.index, thread.split('/')[0])) {
      if (!result.some(r => r.id === s.id)) result.push({ thread: s.fields.thread, id: s.id, first_line: s.firstLine });
    }
  }
  return result;
}

function resolveOrThrow(ref, ids, what) {
  try { return resolveRef(ref, ids); } catch (error) {
    if (error instanceof RefError) throw new ChatError(`${what}: ${error.message}${error.candidates.length ? `: ${error.candidates.join(', ')}` : ''}`, EXIT.USAGE, error.kind);
    throw error;
  }
}

const sameContent = (a, b) => {
  const pick = f => JSON.stringify([f.from, [...f.to].sort(), f.thread, f.type, f.needsReply, f.status ?? null, f.urgent, f.inReplyTo ?? null,
    [...f.closes].sort(), f.supersedes ?? null, f.participant ?? null, f.attachments.map(x => `${x.name}:${x.sha256}`).sort()]);
  return pick(a.fields) === pick(b.fields) && normalizeBody(a.body) === normalizeBody(b.body);
};

const collision = id => { throw new ChatError('Conflicting message or local receipt: ' + id, EXIT.CONFLICT, 'conflict'); };

// Legacy comparison is available only if the receipt file is absent.
// Falsy JSON (including null) in an existing file is not a legacy send.
const missingReceipt = Symbol('missing receipt');
function sentReceipt(ctx, id) {
  const saved = ctx.state.readJson(ctx.state.sentPath(id), missingReceipt);
  if (saved === missingReceipt) return null;
  if (!validReceipt(saved, id)) collision(id);
  return saved;
}

function checkDraft(draft) {
  const { id, intent, bytes, attachments } = draft;
  if (intent === undefined) return; // Only a missing field is legacy.
  if (!sameReceipt(intent, receipt(id, intent?.hash, bytes, attachments,
    intent?.v === 2 ? parseMessage(bytes).fields.taskId : undefined))) collision(id);
}

// Called with the per-ID lock held. Check the actual published attachments even
// when the Git CAS found an existing message and never wrote the caller's files.
function verifyPublished(ctx, id, bytes, head, proof) {
  const parsed = parseMessage(bytes);
  const files = parsed.fields.attachments.map(({ name, sha256: hash }) => {
    const content = ctx.store.readAttachment(id, name, head);
    if (!content || sha256(content) !== hash) collision(id);
    return { name, bytes: content };
  });
  if (proof && !sameReceipt(proof, receipt(id, proof.hash, bytes, files, proof.v === 2 ? parsed.fields.taskId : undefined))) collision(id);
  return parsed;
}

function publishDraft(ctx, draft) {
  const { id, bytes, attachments, bridgeRevision, intent } = draft;
  checkDraft(draft);
  const parsed = parseMessage(bytes);
  try {
    const check = () => {
      const origin = draft.origin;
      if (!origin) return; // previously prepared by a legacy client
      const current = ctx.state.inspectSession(origin.me);
      if ((current?.run ?? current?.joinedAt ?? null) !== origin.run ||
          wireId(readBinding(ctx.state),origin.me) !== parsed.fields.from)
        throw new ChatError('participant session changed before publication',EXIT.CONFLICT,'session-mismatch');
    };
    const result = ctx.store.publish({ id, bytes, attachments, author: parsed.fields.from, check,
      subject: parsed.fields.from + ': ' + (parsed.fields.thread || parseId(id)?.slug || 'message'), bridgeRevision });
    ctx.state.withOutgoing(id, () => {
      const head = parsed.fields.attachments.length ? ctx.store.head() : undefined;
      const actual = ctx.store.readMessageBytes(id, head);
      if (!actual?.equals(bytes)) collision(id);
      verifyPublished(ctx, id, actual, head, intent);
      const saved = ctx.state.outgoing(id);
      if (saved) {
        checkDraft(saved);
        if (!bytes.equals(saved.bytes) || (intent !== undefined || saved.intent !== undefined) &&
            !sameReceipt(intent, saved.intent)) collision(id);
      }
      const file = ctx.state.sentPath(id);
      const previous = sentReceipt(ctx, id);
      if (previous && !sameReceipt(previous, intent)) collision(id);
      if (intent && !previous) {
        try {
          ctx.state.writeJson(file, intent);
          if (!sameReceipt(intent, sentReceipt(ctx, id))) collision(id);
        } catch (error) {
          if (error instanceof ChatError) throw error;
          result.cleanupPending = true;
          return;
        }
      }
      if (saved) ctx.state.dropOutgoing(id);
    });
    return result;
  } catch (error) {
    if (error instanceof StoreError && error.kind === 'conflict') collision(id);
    if (error instanceof StoreError && error.kind === 'too-large') throw new ChatError(error.message, EXIT.USAGE, 'too-large');
    throw error;
  }
}

export function retryOutgoing(ctx) {
  const results = [];
  for (const id of ctx.state.outgoingIds()) {
    if (!isValidNewId(id)) collision(id);
    const draft = ctx.state.withOutgoing(id, () => {
      const candidate = ctx.state.outgoing(id);
      const known = sentReceipt(ctx, id);
      if (candidate && known && (!sameReceipt(known, candidate.intent) || !ctx.store.readMessageBytes(id))) collision(id);
      return candidate;
    });
    if (draft) results.push({ id, ...publishDraft(ctx, draft) });
  }
  return results;
}

/**
 * Validate and publish a message (specification, section 4.2 and command `send`).
 * The exact bytes are stored as a draft before publication, so a repeated call with the same id
 * republishes the same message instead of creating another one.
 */
function prepare(ctx, options, pinned) {
  const { me, id: givenId = null } = options;
  const participant = requireParticipant(ctx, me, options.session ?? null);
  const originSession = {me, run:participant.session?.run ?? participant.session?.joinedAt ?? null};
  const refs = [givenId,options.replyTo,options.taskFrom,options.supersedes,
    ...(options.closes ?? []).flatMap(v=>String(v).split(','))];
  const suffix = givenId ? null : pinned?.suffix ?? randomBytes(6).toString('hex');
  const snap = pinned?.snap ?? snapshot(ctx,{refs:[...refs,suffix]}), sender = wireId(snap.binding, me);
  if (givenId) {
    if (!isValidNewId(givenId) || parseId(givenId).from !== sender) throw new ChatError(`--id must be a message id of ${sender}`, EXIT.USAGE, 'bad-id');
  }
  const ids = snap.messages.map(m => m.id);
  const rosterIds = snap.index.rosterIds;
  let to = [...new Set((options.to ?? []).flatMap(v => String(v).split(',')).map(s => s.trim()).filter(Boolean))];
  const all = to.includes('all');
  if (all) to = rosterIds.filter(id => id !== sender);
  const attachments = (options.attach ?? []).map(file => {
    if (!existsSync(file)) throw new ChatError(`attachment not found: ${file}`, EXIT.USAGE, 'no-attachment');
    const bytes = readFileSync(file);
    return { name: path.basename(file), bytes, sha256: sha256(bytes) };
  });
  const fields = {
    createdAt: localTimestamp(options.now ?? new Date()), from: sender, to, thread: options.thread, type: options.type ?? 'note',
    needsReply: Boolean(options.needsReply), urgent: Boolean(options.urgent), status: options.status ?? null,
    inReplyTo: options.replyTo ? resolveOrThrow(options.replyTo, ids, '--reply-to') : null,
    closes: (options.closes ?? []).flatMap(v => String(v).split(',')).map(s => s.trim()).filter(Boolean).map(ref => resolveOrThrow(ref, ids, '--closes')),
    supersedes: options.supersedes ? resolveOrThrow(options.supersedes, ids, '--supersedes') : null,
    participant: options.participant ? wireId(snap.binding, options.participant) : null,
    attachments: attachments.map(a => ({ name: a.name, sha256: a.sha256 })),
  };
  const mode = options.task ?? 'auto';
  const origin = fields.inReplyTo ?? fields.supersedes;
  if (options.task != null && !['new','none'].includes(mode) ||
      (origin || options.taskFrom != null) && mode !== 'auto' ||
      options.taskFrom != null && origin || mode === 'none' && options.taskStage != null ||
      fields.type === 'participant' && (mode !== 'auto' || options.taskFrom != null || options.taskStage != null))
    throw new ChatError('incompatible task options');
  if (options.taskStage != null) fields.taskStage = options.taskStage;
  if (options.taskFrom != null) {
    const source = resolveOrThrow(options.taskFrom, ids, '--task-from');
    const original = snap.index.byId.get(source);
    if (!original?.valid || original.fields.type === 'participant' ||
        original.fields.from !== sender && !isAddressedTo(original, sender, snap.index))
      throw new ChatError('task source is not available');
    fields.taskFrom = source;
  }
  const body = options.body ?? '';
  if (!normalizeBody(body) && fields.type !== 'status') throw new ChatError('the message body is empty', EXIT.USAGE, 'empty-body');
  const errors = validateNew(fields, body, { roster: rosterIds });
  if (fields.supersedes && snap.index.byId.get(fields.supersedes)?.fields.from !== sender) errors.push('supersedes: only your own message can be replaced');
  if (errors.length) throw new ChatError(errors.join('\n'), EXIT.USAGE, 'invalid', errors);
  fields.thread = normalizeThread(fields.thread);

  const id = givenId ?? makeId({ from: sender, slug: options.slug ? slugify(options.slug) : slugify(normalizeBody(body).split('\n')[0] || fields.type),
    now: options.now ?? new Date(), existingIds: ids, suffix });
  const bridgeRevision = snap.binding?.revision ?? null;
  const request = { id, fields, mode, all, machine: ctx.config.machine, bridgeRevision,
    body: signature(bodyBytes(body)), files: fileProofs(attachments) };
  const hash = intentOf(request);
  return { request, hash, attachments, body, snap, me, originSession };
}

function finish(ctx, prepared) {
  const { request, hash, attachments, body, snap } = prepared;
  const { id, mode, fields, bridgeRevision } = request;
  const chosen = ctx.state.withOutgoing(id, () => {
    const head = ctx.store.head(), draft = ctx.state.outgoing(id);
    if (draft) checkDraft(draft);
    const stored = sentReceipt(ctx, id);
    const proof = draft?.intent ?? stored;
    if (proof && proof.hash !== hash || stored && draft && !sameReceipt(stored, draft.intent)) collision(id);
    const published = snap.head === head && !snap.index.byId.has(id) && !stored ? null : ctx.store.readMessageBytes(id, head);
    if (stored && !published) collision(id);
    if (published || draft) {
      const parsed = published ? verifyPublished(ctx, id, published, head, proof) : parseMessage(draft.bytes);
      if (published && draft && !published.equals(draft.bytes)) collision(id);
      if (!proof && (!sameContent(parsed, { fields, body }) || mode === 'new' ||
          mode === 'none' && parsed.fields.taskId || parsed.fields.taskFrom !== fields.taskFrom ||
          parsed.fields.taskStage !== fields.taskStage)) collision(id);
      if (draft) return { draft, retried: true };
      return { id, commit: snap.index.byId.get(id)?.arrival.commit ?? head, duplicate: true, retried: true };
    }
    if ((readBinding(ctx.state)?.revision ?? null) !== bridgeRevision) collision(id);
    // The first draft wins, including its timestamp and task ID. No Editor,
    // report, or per-platform credential service participates in publication.
    if (mode === 'new' && !ctx.state.participant(prepared.me)?.session?.joinedAt)
      throw new ChatError('Join before starting a task', EXIT.CONFLICT, 'not-bound');
    const final = mode === 'new' ? { ...fields, taskId: randomUUID() } : fields;
    const bytes = Buffer.from(buildMessage(final, body));
    if (bytes.length > MAX_MESSAGE_BYTES) throw new ChatError('message too large', EXIT.USAGE, 'too-large');
    const intent = receipt(id, hash, bytes, attachments, final.taskId);
    const origin = prepared.originSession;
    ctx.state.saveOutgoing(id,bytes,attachments,bridgeRevision,intent,origin);
    return { draft:{ id,bytes,attachments,bridgeRevision,intent,origin }, retried:false };
  });
  if (!chosen.draft) return chosen;
  return { id, ...publishDraft(ctx, chosen.draft), retried: chosen.retried };
}

export function send(ctx, options) {
  return finish(ctx, prepare(ctx, options));
}

/**
 * Answer a message: recipient, thread and the link to the request are taken from the message itself,
 * so the reply is always counted as the answer to it.
 */
export function reply(ctx, { me, ref, type = null, body, session = null, needsReply = false, urgent = false, closes = [], attach = [], taskStage } = {}) {
  requireParticipant(ctx, me, session, { touch: false });
  const suffix = randomBytes(6).toString('hex');
  const snap = snapshot(ctx,{refs:[ref,suffix,...closes.flatMap(v=>String(v).split(','))]});
  const id = resolveOrThrow(ref, snap.messages.map(m => m.id), 'reply');
  const original = snap.index.byId.get(id);
  if (original.fields.from === wireId(snap.binding, me)) throw new ChatError('this is your own message: use send to follow up on it', EXIT.USAGE, 'own-message');
  return finish(ctx,prepare(ctx, { me, session, to: [original.fields.from], thread: original.fields.thread,
    type: type ?? (original.fields.type === 'review-request' ? 'review' : 'answer'), replyTo: id, needsReply, urgent, closes, attach, body, taskStage },{suffix,snap}));
}

/** Counters and warnings for one participant. */
export function statusOf(ctx, me, session = null) {
  const participantState = requireParticipant(ctx, me, session, { touch: false });
  const snap = snapshot(ctx);
  const unread = unreadOf(ctx, snap, me, participantState);
  const sender = wireId(snap.binding, me);
  const transport = ctx.state.transport();
  const warnings = [];
  const drafts = ctx.state.outgoingIds();
  if (drafts.length) warnings.push(`${drafts.length} message(s) were prepared but not published: run send --retry`);
  if (transport.quarantined) warnings.push(`remote history is quarantined: ${transport.quarantined.reason}`);
  const batches = ctx.state.batches(me);
  const offered = batches.filter(b => b.state === 'offered');
  // The last batches delivered in full inside a notification: `read <token>` prints them again if the agent missed one.
  // Only batches that were actually handed over: a prepared one that never left is still in `offered`.
  const inlineRecent = batches.filter(b => b.inline && b.state === 'read').slice(-3).map(b => ({ token: b.token, at: b.readAt, count: b.ids.length }));
  return {
    participant: me, session: participantState.session?.sid ?? null,
    session_alive: sessionAlive(participantState.session, ctx.limits),
    unread: unread.length, action: unread.filter(m => requiresAction(m, sender, snap.index)).length,
    offered: offered.map(b => ({ token: b.token, count: b.ids.length, offered_at: b.offeredAt, announcements: b.announcements })),
    inline_recent: inlineRecent,
    owed_by_me: owedBy(sender, snap.index).length, owed_to_me: owedTo(sender, snap.index).length,
    transport: {
      name: ctx.config.transport?.name ?? null,
      state: !ctx.config.transport ? 'none' : transport.quarantined ? 'quarantined' : (transport.state ?? 'unknown'),
      ahead: transport.ahead ?? null, behind: transport.behind ?? null, last_ok: transport.lastOk ?? null, last_error: transport.lastError ?? null,
    },
    store: { head: snap.head, messages: snap.messages.length, chat_id: ctx.store.chatInfo()?.chat_id ?? null },
    warnings,
  };
}

export function who(ctx, snap = snapshot(ctx,{roster:true}), readLocal = id => ctx.state.participant(id,{shared:true})) {
  return roster(snap.index).map(row => {
    const identity = participantIdentity(snap.binding, row.id);
    const machine = identity.installationId === snap.binding?.installationId ? snap.binding
      : snap.binding?.peers.find(p => p.installationId === identity.installationId);
    const state = identity.localAgentId ? readLocal(identity.localAgentId) : null;
    const card = row.cards.filter(c => c.fields.from === row.id).at(-1);
    return { id: row.id, ...identity, machineAddress: machine?.address ?? null, machineName: machine?.displayName ?? machine?.address ?? null,
      name: card?.fields.displayName ?? row.id, cards: row.cards.map(c => c.id), last_message_at: row.lastMessageAt,
      local_session: state?.session ? { sid: state.session.sid, harness: state.session.harness ?? null,
        last_active: state.session.lastActive, alive: sessionAlive(state.session, ctx.limits) } : null };
  });
}
