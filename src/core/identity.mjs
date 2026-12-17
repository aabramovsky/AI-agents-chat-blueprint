// Local aliases never identify a remote session. Wire identity is resolved explicitly.
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { PARTICIPANT_RE, makeId } from './ids.mjs';
import { buildMessage, parseMessage, localTimestamp } from './format.mjs';
import { git } from './git.mjs';
import { conversationFiles } from './conversation-files.mjs';
import { PARTICIPANTS_THREAD } from './views.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = (text, kind = 'bridge-conflict') => { throw Object.assign(new Error(text), { kind }); };
// Open contexts pass the State or Store they already selected. Cold readers
// may also pass a launcher root.
export const bindingFile = source => path.join(typeof source === 'string' ? conversationFiles(source).localDir : source.localDir, 'bridge.json');
export function readBinding(source) {
  const file = bindingFile(source);
  let b;
  try { b = JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; fail(`Не читается ${file}. Остановите обмен и проверьте этот файл привязки; не удаляйте его для обхода ошибки. ${e.message}`); }
  if (b?.v !== 1 || !b.revision || !b.localMap || !b.registry || !['activating', 'active'].includes(b.state))
    fail(`Повреждена привязка ${file}. Остановите обмен и восстановите согласованную копию привязки и хранилища; не создавайте новую привязку поверх истории.`);
  return b;
}
export function wireId(binding, localId) {
  if (!binding) return localId;
  return Object.hasOwn(binding.localMap, localId) ? binding.localMap[localId]
    : fail(`Местный участник ${localId} не зарегистрирован в общей переписке`);
}
export function participantIdentity(binding, participantId) {
  if (!binding) return { participantId, installationId: null, localAgentId: participantId };
  const row = binding.registry[participantId];
  if (!row) return { participantId, installationId: null, localAgentId: null };
  const localAgentId = row.installationId === binding.installationId
    ? Object.keys(binding.localMap).find(id => binding.localMap[id] === participantId) ?? null : null;
  return { participantId, installationId: row.installationId, localAgentId };
}
function allocate(b, localId) {
  if (!PARTICIPANT_RE.test(localId ?? '')) fail('Неверный местный адрес участника');
  if (Object.hasOwn(b.localMap, localId)) return b.localMap[localId];
  let id = `${b.address}-${localId}`;
  if (!PARTICIPANT_RE.test(id) || b.registry[id]) {
    const suffix = hash(JSON.stringify([b.conversationId, b.installationId, localId])).slice(0, 8);
    id = `${b.address}-${localId}`.slice(0, 23).replace(/-+$/, '') + `-${suffix}`;
  }
  if (b.registry[id]) fail('Не удалось выделить уникальный общий адрес участника');
  b.localMap[localId] = id;
  b.registry[id] = { installationId: b.installationId, participantId: id, revision: 1 };
  return id;
}
export function ensureLocalIdentity(ctx, localId) {
  if (!readBinding(ctx.state)) return localId;
  return ctx.state.withLock(() => {
    const b = readBinding(ctx.state);
    if (b.state !== 'active') fail('Соединение чата ещё активируется', 'busy');
    const id = allocate(b, localId);
    ctx.state.writeJson(bindingFile(ctx.state), b);
    return id;
  });
}

// Called inside EVERY Store CAS attempt, after reading its expected parent.
export function guardPublication(source, { id, bytes, bridgeRevision }) {
  const b = readBinding(source);
  if (!b) {
    if (bridgeRevision) fail('Привязка соединения исчезла');
    return;
  }
  if (b.state === 'activating') {
    const card = b.activation.find(card => card.id === id);
    if (bridgeRevision !== b.revision || !card || hash(bytes) !== card.sha256)
      fail('Соединение чата активируется; повторите отправку', 'busy');
    return;
  }
  if (bridgeRevision !== b.revision)
    fail('Сообщение подготовлено до соединения чатов; отправьте его заново', 'stale-draft');
  const parsed = parseMessage(bytes);
  const f = parsed.fields;
  if (!parsed.valid || parsed.version !== 3 || f.toAll || !b.registry[f.from]
      || f.to.some(id => !b.registry[id]) || (f.participant && f.participant !== f.from))
    fail('Публикация требует зарегистрированных общих адресов');
}

const boundaryCache = new Map();
export function normalizeSnapshot(ctx, head, messages, binding) {
  if (!binding) return messages;
  if (binding.state !== 'active') fail('Соединение чата активируется', 'busy');
  if (!ctx.store.isAncestor(binding.boundaryCommit, head)) fail('История чата откатилась за границу соединения');
  const key = JSON.stringify([ctx.root, binding.revision, binding.boundaryCommit]);
  const cache = ctx.boundaryCache ?? boundaryCache;
  if (!cache.has(key)) {
    if (cache.size > 100) cache.clear();
    cache.set(key, new Set(ctx.store.listMessages(binding.boundaryCommit).map(m => m.id)));
  }
  const old = cache.get(key);
  const legacy = binding.legacyMap;
  const map = id => Object.hasOwn(legacy, id) ? legacy[id] : id;
  return messages.map(m => {
    if (!old.has(m.id)) return m;
    const f = m.fields;
    return { ...m, fields: { ...f, from: map(f.from), participant: f.participant ? map(f.participant) : f.participant,
      to: f.toAll ? Object.values(legacy).filter(id => id !== map(f.from)) : f.to.map(map), toAll: false } };
  });
}

export function activateBinding(ctx, { conversationId, installationId, address, displayName = null, peers = [], planId = randomUUID() }) {
  if (!/^[a-z][a-z0-9]{0,11}$/.test(address ?? '')) fail('Адрес машины: 1–12 латинских букв/цифр, начинается буквой');
  for (const id of [conversationId, installationId, planId])
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id ?? '')) fail('Нужен UUID соединения и установки');
  const labels = new Set([address]), owners = new Set([installationId]);
  for (const peer of peers) {
    if (!/^[a-z][a-z0-9]{0,11}$/.test(peer.address ?? '') || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(peer.installationId ?? '')
        || labels.has(peer.address) || owners.has(peer.installationId)) fail('Адреса и установки сторон должны различаться');
    labels.add(peer.address); owners.add(peer.installationId);
  }
  let b = readBinding(ctx.state);
  if (b) {
    if (b.conversationId !== conversationId || b.installationId !== installationId || b.address !== address)
      fail('Этот чат уже соединён с другим разговором');
    return resumeActivation(ctx);
  }
  if (ctx.state.outgoingIds().length) fail('Завершите подготовленные исходящие сообщения перед соединением');
  const messages = ctx.store.load();
  const locals = [...new Set(messages.filter(m => m.valid).flatMap(m => [m.fields.from, m.fields.participant, ...m.fields.to]).filter(Boolean)
    .concat(ctx.state.participants()))].sort();
  if (!locals.length) fail('До соединения добавьте хотя бы одного участника');
  b = { v: 1, revision: randomUUID(), state: 'activating', conversationId, installationId, address, displayName,
    planId, localChatId: ctx.store.chatInfo().chat_id, localMap: {}, registry: {}, peers, activation: [] };
  locals.forEach(id => allocate(b, id));
  for (const local of locals) {
    const id = b.localMap[local];
    const previous = messages.filter(m => m.valid && m.fields.type === 'participant' && m.fields.from === local).at(-1);
    const fields = { createdAt: localTimestamp(), from: id, participant: id,
      displayName: previous?.fields.displayName ?? local, to: Object.values(b.localMap).filter(x => x !== id),
      thread: PARTICIPANTS_THREAD, type: 'participant', needsReply: false, supersedes: previous?.id ?? null };
    const bytes = Buffer.from(buildMessage(fields, previous ? parseMessage(ctx.store.readMessageBytes(previous.id)).body : `Участник ${local}.`));
    b.activation.push({ id: makeId({ from: id, slug: 'participant' }), bytes: bytes.toString('base64'), sha256: hash(bytes) });
  }
  // Only the first card is the marker. The authoritative old roster is read from
  // its actual parent, including writers that won CAS just before the marker.
  b.activation = b.activation.slice(0, 1);
  ctx.state.withLock(() => {
    const current = readBinding(ctx.state);
    if (current) fail('Другая операция уже соединяет чат', 'busy');
    ctx.state.writeJson(bindingFile(ctx.state), b);
  });
  return resumeActivation(ctx);
}

export function resumeActivation(ctx) {
  let b = readBinding(ctx.state);
  if (!b || b.state === 'active') return b;
  const marker = b.activation[0], markerBytes = Buffer.from(marker.bytes, 'base64');
  ctx.store.publish({ id: marker.id, bytes: markerBytes, author: parseMessage(markerBytes).fields.from, bridgeRevision: b.revision });
  const first = ctx.store.arrival().get(b.activation[0].id);
  if (!first) fail('Не найдена граница соединения');
  const parent = git(ctx.store.gitDir, ['rev-parse', `${first.commit}^`]).stdout.trim();
  b = ctx.state.withLock(() => {
    const current = readBinding(ctx.state);
    if (current.boundaryCommit) return current;
    const old = ctx.store.load(parent);
    const locals = [...new Set(old.filter(m => m.valid).flatMap(m => [m.fields.from, m.fields.participant, ...m.fields.to]).filter(Boolean)
      .concat(Object.keys(current.localMap)))].sort();
    locals.forEach(id => allocate(current, id));
    current.legacyMap = { ...current.localMap };
    current.boundaryCommit = parent;
    for (const local of locals) {
      const sender = current.localMap[local];
      const previous = old.filter(m => m.valid && m.fields.type === 'participant' && m.fields.from === local).at(-1);
      const fields = { createdAt: localTimestamp(), from: sender, participant: sender, displayName: previous?.fields.displayName ?? local,
        to: Object.values(current.localMap).filter(id => id !== sender), thread: PARTICIPANTS_THREAD, type: 'participant', needsReply: false,
        supersedes: sender === parseMessage(markerBytes).fields.from ? marker.id : previous?.id ?? null };
      const bytes = Buffer.from(buildMessage(fields, previous ? parseMessage(ctx.store.readMessageBytes(previous.id, parent)).body : `Участник ${local}.`));
      current.activation.push({ id: makeId({ from: sender, slug: 'participant' }), bytes: bytes.toString('base64'), sha256: hash(bytes) });
    }
    ctx.state.writeJson(bindingFile(ctx.state), current);
    return current;
  });
  for (const card of b.activation.slice(1)) {
    const bytes = Buffer.from(card.bytes, 'base64');
    ctx.store.publish({ id: card.id, bytes, author: parseMessage(bytes).fields.from, bridgeRevision: b.revision });
  }
  return ctx.state.withLock(() => {
    b = readBinding(ctx.state);
    if (b.state === 'active') return b;
    b.boundaryCommit = parent; b.state = 'active';
    ctx.state.writeJson(bindingFile(ctx.state), b);
    return b;
  });
}

export function registerIdentities(ctx, { installationId, registrations }) {
  return ctx.state.withLock(() => {
    const b = readBinding(ctx.state);
    const peer = b?.peers.find(p => p.installationId === installationId);
    if (!peer || b.state !== 'active') fail('Установка не подключена к этому чату');
    for (const row of registrations) {
      if (row.installationId !== installationId || !PARTICIPANT_RE.test(row.participantId ?? '')
          || !row.participantId.startsWith(`${peer.address}-`) || !Number.isSafeInteger(row.revision) || row.revision < 1)
        fail('Некорректная регистрация участника');
      const old = b.registry[row.participantId];
      if (old && old.installationId !== installationId) fail('Адрес участника принадлежит другой установке');
      if (!old || row.revision > old.revision)
        b.registry[row.participantId] = { installationId, participantId: row.participantId, revision: row.revision };
    }
    ctx.state.writeJson(bindingFile(ctx.state), b);
    return b;
  });
}
