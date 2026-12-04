// Identity of this installation and its trusted neighbours (overview: docs/architecture.md, use: docs/editor.md).
//
// Files under the editor home:
//   config/machine.json                    { version, installationId, address, displayName }
//   config/connections/<pairId>.json       the pair: role, state, scopes, the neighbour, handshake results
//   config/connections/<pairId>.secret     the pair key, in the secret store
//   config/connections/<pairId>.invite.secret   the invitation secret, only until the handshake is done
// Keys never leave this module: frames are sealed and opened here. Nothing returned by peers(),
// getPeer() or an error carries a key or the invitation secret; invite() returns the secret once.
//
//   const registry = createMachineRegistry({ home, beforeWrite })
//     beforeWrite()  synchronous; called before every mkdir, JSON write and secret write or removal. A throw refuses
//                    the change before any side effect, so a missing or replaced data folder is never recreated here.
//   registry.identity()                     → { version, installationId, address, displayName }
//   await registry.configure({ address, displayName })   address is fixed once a connection exists
//   registry.peers(), registry.getPeer(pairId)
//   await registry.invite({ bot: { id, username }, scopes })   → { invitation, text }
//   await registry.accept(invitation | text, { bot })          → { pairId, peer, frame }   frame: hello, to send
//   await registry.handleHello(frame, { botId })               → { status, pairId, peer, reply }   reply: ready, to send
//   await registry.ready(frame, { botId })                     → { status, pairId, peer }
//   await registry.seal(pairId, { kind, body, packetId })      → { packetId, frame }
//   await registry.open(frame, { botId })                      → { pairId, header, body, peer }
//   await registry.revoke(pairId, { notify })                  → { pairId, state, frame }   frame: signed pair-revoked or null
//   registry.knownBot(botId) → pairId | null      registry.acceptsHello(pairId) → boolean     (for the Telegram door)
//   registry.pendingHellos() → [{ pairId, peer, expiresAt, frame }]   stored hellos to send again after a start; no keys
//
// Errors are RegistryError with `code`: invalid, conflict, unknown-pair, expired, consumed, self, bot-mismatch,
// wrong-target, mac, revoked, not-ready, storage.
//
// One bot is one installation: a bot of a ready neighbour, or of an invitation waiting for its ready frame, is not
// accepted for another installation, and this machine's own bot is never a neighbour. Scopes are bound to the
// invitation: hello and ready must carry exactly the stored canonical list.
import path from 'node:path';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { readJsonFile, writeJsonFile } from '../layout.mjs';
import { createSecretStore } from '../telegram/secret.mjs';
import { WireError, UUID_RE, encodeFrame, peekFrame, decodeFrame, encodeControl, decodeControl, newPacketId } from './wire.mjs';

export class RegistryError extends Error {
  constructor(code, message) { super(message); this.name = 'RegistryError'; this.code = code; }
}

export const ADDRESS_RE = /^[a-z][a-z0-9]{0,11}$/;
export const SCOPES = Object.freeze(['conversations', 'capabilities', 'link', 'mirror', 'start']);
const USERNAME_RE = /^[A-Za-z0-9_]{5,32}$/;
const INVITE_PREFIX = 'achat-invite:';
const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const REPEAT_TTL_MS = 24 * 60 * 60 * 1000;
const HKDF_INFO = Buffer.from('agents-chat/peer/v1', 'utf8');
const VERSION = 1;

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const isBotId = value => Number.isSafeInteger(value) && value > 0;
const toKey = text => {
  const key = typeof text === 'string' ? Buffer.from(text, 'base64url') : null;
  if (!key || key.length !== 32) throw new RegistryError('storage', 'Ключ пары в защищённом хранилище повреждён.');
  return key;
};
const clean = value => typeof value === 'string' ? value.trim().slice(0, 80) || null : null;

/** The key of a ready pair: HKDF-SHA256 of the invitation secret, salt = pairId, info = agents-chat/peer/v1. */
export function derivePairKey(inviteSecret, pairId) {
  return Buffer.from(hkdfSync('sha256', inviteSecret, Buffer.from(pairId, 'utf8'), HKDF_INFO, 32));
}

function checkBot(bot, what) {
  if (!isBotId(bot?.id)) throw new RegistryError('invalid', `${what}: нужен числовой id бота.`);
  if (bot.username !== undefined && bot.username !== null && !USERNAME_RE.test(bot.username)) throw new RegistryError('invalid', `${what}: неверное имя бота.`);
  return { id: bot.id, username: bot.username ?? null };
}

function checkScopes(scopes) {
  const list = scopes === undefined ? [...SCOPES] : scopes;
  if (!Array.isArray(list) || list.some(scope => !SCOPES.includes(scope))) throw new RegistryError('invalid', `Разрешения пары — подмножество: ${SCOPES.join(', ')}.`);
  return SCOPES.filter(scope => list.includes(scope));
}
/** v1: both sides hold the same canonical list; a hello or ready that names other scopes is refused, never merged. */
const sameScopes = (got, stored) => Array.isArray(got) && got.length === stored.length && got.every((scope, i) => scope === stored[i]);

export function createMachineRegistry({ home, secretStoreFactory = file => createSecretStore({ file, env: {} }), now = () => Date.now(), beforeWrite = () => {} } = {}) {
  if (!home) throw new RegistryError('invalid', 'Не задан каталог редактора.');
  if (typeof beforeWrite !== 'function') throw new RegistryError('invalid', 'beforeWrite — функция.');
  const guard = () => { beforeWrite(); };
  const configDir = path.join(home, 'config');
  const connectionsDir = path.join(configDir, 'connections');
  const machineFile = path.join(configDir, 'machine.json');
  const fileOf = pairId => path.join(connectionsDir, `${pairId}.json`);
  const pairSecret = pairId => secretStoreFactory(path.join(connectionsDir, `${pairId}.secret`));
  const inviteSecret = pairId => secretStoreFactory(path.join(connectionsDir, `${pairId}.invite.secret`));
  const keys = new Map();               // pairId → key of a ready pair, loaded once
  let connections = null;               // pairId → stored connection
  let me = null;
  let turn = Promise.resolve();
  // Every change runs alone; before it, handshake results older than 24 hours are dropped from the files.
  const serial = work => { const step = () => { pruneRepeats(); return work(); }; const run = turn.then(step, step); turn = run.catch(() => {}); return run; };
  const iso = (ms = now()) => new Date(ms).toISOString();

  // ---- storage ------------------------------------------------------------------------------------

  function loadConnections() {
    if (connections) return connections;
    const found = new Map();
    if (existsSync(connectionsDir)) {
      for (const name of readdirSync(connectionsDir)) {
        const match = /^(.+)\.json$/.exec(name);
        if (!match || !UUID_RE.test(match[1])) continue;
        const read = readJsonFile(path.join(connectionsDir, name));
        if (read.status !== 'ok' || read.value?.version !== VERSION || read.value.pairId !== match[1])
          throw new RegistryError('storage', `Файл соединения ${match[1]} повреждён; он не изменён.`);
        found.set(match[1], read.value);
      }
    }
    connections = found;
    return connections;
  }

  /** The digest of the consuming hello and the ready answer are kept 24 hours for an exact repeat, then removed. */
  function pruneRepeats() {
    let list;
    try { list = [...loadConnections().values()]; } catch { return; }     // a damaged file is reported by the operation itself
    for (const c of list) {
      if (c.role !== 'issuer' || !c.hello || Date.parse(c.hello.until) > now()) continue;
      const { hello, reply, ...rest } = c;
      save(rest);
    }
  }

  function save(connection) {
    guard();
    mkdirSync(connectionsDir, { recursive: true });
    writeJsonFile(fileOf(connection.pairId), connection);
    loadConnections().set(connection.pairId, connection);
  }

  function identity() {
    if (me) return { ...me };
    const read = readJsonFile(machineFile);
    if (read.status === 'ok') {
      const value = read.value;
      if (value?.version !== VERSION || !UUID_RE.test(value.installationId ?? '') || (value.address !== null && !ADDRESS_RE.test(value.address ?? '')))
        throw new RegistryError('storage', 'Файл идентичности машины повреждён; новый ID не создаётся, чтобы не потерять соседей.');
      me = { version: VERSION, installationId: value.installationId, address: value.address, displayName: value.displayName ?? null };
      return { ...me };
    }
    if (read.status !== 'missing') throw new RegistryError('storage', 'Файл идентичности машины не читается; новый ID не создаётся.');
    guard();
    mkdirSync(configDir, { recursive: true });
    const made = { version: VERSION, installationId: randomUUID(), address: null, displayName: null };
    writeJsonFile(machineFile, made);
    me = made;
    return { ...me };
  }

  function configure({ address, displayName } = {}) {
    return serial(() => {
      const current = identity();
      const next = { ...current };
      if (address !== undefined && address !== current.address) {
        if (typeof address !== 'string' || !ADDRESS_RE.test(address)) throw new RegistryError('invalid', 'Адрес машины: 1–12 строчных латинских букв и цифр, первая — буква.');
        if (loadConnections().size) throw new RegistryError('conflict', 'Адрес машины фиксируется с первым приглашением или соединением.');
        next.address = address;
      }
      if (displayName !== undefined) next.displayName = clean(displayName);
      guard();
      writeJsonFile(machineFile, next);
      me = next;
      return { ...me };
    });
  }

  function view(connection) {
    if (!connection) return null;
    return {
      pairId: connection.pairId, role: connection.role, state: connection.state, scopes: [...connection.scopes],
      createdAt: connection.createdAt, expiresAt: connection.expiresAt, readyAt: connection.readyAt ?? null, revokedAt: connection.revokedAt ?? null,
      peer: connection.peer ? { ...connection.peer } : null,
    };
  }
  const peers = () => [...loadConnections().values()].map(view);
  const getPeer = pairId => view(loadConnections().get(pairId));

  async function loadSecret(store, what) {
    let text;
    try { text = await store.load(); } catch { throw new RegistryError('storage', `${what} не читается из защищённого хранилища.`); }
    if (!text) throw new RegistryError('storage', `${what} отсутствует в защищённом хранилище.`);
    return toKey(text);
  }
  async function pairKey(pairId) {
    if (!keys.has(pairId)) keys.set(pairId, await loadSecret(pairSecret(pairId), 'Ключ пары'));
    return keys.get(pairId);
  }
  // A refused guard leaves the file: removing it would also be a change of a folder that is not ours any more.
  async function forget(store) { try { guard(); await store.clear(); } catch { /* left for the next attempt; it protects nothing new */ } }
  // Every secret of the registry lives next to the connection files. The protected store writes its file and
  // creates no folder, and the secret is written before the first connection: on a new home the folder is made here.
  async function keep(store, value) { guard(); mkdirSync(connectionsDir, { recursive: true }); await store.save(value); }

  // ---- the door -----------------------------------------------------------------------------------

  /** The pair a bot belongs to: a ready pair, or a pair waiting for the issuer's ready frame. */
  function knownBot(botId) {
    for (const c of loadConnections().values())
      if (c.peer?.botId === botId && (c.state === 'ready' || (c.state === 'pending' && c.role === 'acceptor'))) return c.pairId;
    return null;
  }
  /** An unknown bot may send a small hello only for an invitation that is still open, or repeat the one that consumed it. */
  function acceptsHello(pairId) {
    const c = loadConnections().get(pairId);
    if (c?.role !== 'issuer') return false;
    if (c.state === 'pending') return Date.parse(c.expiresAt) > now();
    return c.state === 'ready' && Boolean(c.hello) && Date.parse(c.hello.until) > now();
  }

  /** Accepted invitations still waiting for their ready frame, with the stored hello to send again after a start. */
  function pendingHellos() {
    return [...loadConnections().values()].filter(c => c.role === 'acceptor' && c.state === 'pending' && c.hello?.frame)
      .map(c => ({ pairId: c.pairId, peer: { ...c.peer }, expiresAt: c.expiresAt, frame: Buffer.from(c.hello.frame, 'base64') }));
  }

  // ---- invitation ---------------------------------------------------------------------------------

  function invite({ bot, scopes } = {}) {
    return serial(async () => {
      const self = identity();
      if (!self.address) throw new RegistryError('invalid', 'Сначала задайте адрес машины.');
      const own = checkBot(bot, 'Бот этой машины');
      if (!own.username) throw new RegistryError('invalid', 'Бот этой машины: нужно имя бота.');
      const pairId = randomUUID(), secret = randomBytes(32), created = now();
      const granted = checkScopes(scopes);
      const invitation = {
        v: VERSION, kind: 'achat-invite', pairId,
        issuer: { installationId: self.installationId, address: self.address, displayName: self.displayName },
        bot: { id: own.id, username: own.username }, secret: secret.toString('base64url'), expiresAt: iso(created + INVITE_TTL_MS), scopes: granted,
      };
      // The secret first: a crash then leaves an unused protected file, never an invitation nobody can check.
      await keep(inviteSecret(pairId), invitation.secret);
      try {
        save({ version: VERSION, pairId, role: 'issuer', state: 'pending', createdAt: iso(created), expiresAt: invitation.expiresAt,
          scopes: granted, self: { botId: own.id, username: own.username }, peer: null });
      } catch (error) { await forget(inviteSecret(pairId)); throw new RegistryError('storage', `Приглашение не сохранено: ${error.message}`); }
      return { invitation, text: INVITE_PREFIX + Buffer.from(JSON.stringify(invitation), 'utf8').toString('base64url') };
    });
  }

  function parseInvitation(input) {
    let value = input;
    if (typeof input === 'string') {
      const text = input.trim();
      if (!text.startsWith(INVITE_PREFIX)) throw new RegistryError('invalid', 'Это не приглашение Agents Chat.');
      try { value = JSON.parse(Buffer.from(text.slice(INVITE_PREFIX.length), 'base64url').toString('utf8')); }
      catch { throw new RegistryError('invalid', 'Приглашение повреждено.'); }
    }
    const fail = () => { throw new RegistryError('invalid', 'Приглашение повреждено или другой версии.'); };
    if (value?.v !== VERSION || value.kind !== 'achat-invite' || !UUID_RE.test(value.pairId ?? '')) fail();
    if (!UUID_RE.test(value.issuer?.installationId ?? '') || !ADDRESS_RE.test(value.issuer?.address ?? '')) fail();
    if (!isBotId(value.bot?.id) || !USERNAME_RE.test(value.bot?.username ?? '')) fail();
    const secret = typeof value.secret === 'string' ? Buffer.from(value.secret, 'base64url') : null;
    if (!secret || secret.length !== 32 || secret.toString('base64url') !== value.secret) fail();
    if (!Number.isFinite(Date.parse(value.expiresAt))) fail();
    return {
      pairId: value.pairId, issuer: { installationId: value.issuer.installationId, address: value.issuer.address, displayName: clean(value.issuer.displayName) },
      bot: { id: value.bot.id, username: value.bot.username }, secret, expiresAt: value.expiresAt, scopes: checkScopes(value.scopes),
    };
  }

  function checkNeighbour({ installationId, address, botId }, pairId) {
    const self = identity();
    if (installationId === self.installationId) throw new RegistryError('self', 'Это приглашение этой же установки (возможно, копии): соединение с собой не выполняется.');
    if (address === self.address) throw new RegistryError('conflict', `Адрес ${address} уже у этой машины; у соседа должен быть другой адрес.`);
    for (const c of loadConnections().values()) {
      if (c.pairId === pairId || c.state === 'revoked') continue;
      if (c.self?.botId === botId) throw new RegistryError('self', 'Это бот этой же машины; соседом он быть не может.');
      if (!c.peer) continue;
      // A bot already speaking for another installation would put two neighbours behind one token and one poller.
      if (c.peer.botId === botId && c.peer.installationId !== installationId && (c.state === 'ready' || c.role === 'acceptor'))
        throw new RegistryError('conflict', `Бот @${c.peer.username} уже принадлежит соседу ${c.peer.displayName ?? c.peer.address}.`);
      if (c.state !== 'ready') continue;
      if (c.peer.installationId === installationId) throw new RegistryError('conflict', `С этой установкой уже есть соединение ${c.pairId}.`);
      if (c.peer.address === address) throw new RegistryError('conflict', `Адрес ${address} уже занят соседом ${c.peer.displayName ?? c.peer.installationId}.`);
    }
  }

  function accept(input, { bot } = {}) {
    return serial(async () => {
      const invitation = parseInvitation(input);
      const self = identity();
      if (!self.address) throw new RegistryError('invalid', 'Сначала задайте адрес машины.');
      const own = checkBot(bot, 'Бот этой машины');
      if (!own.username) throw new RegistryError('invalid', 'Бот этой машины: нужно имя бота.');
      if (invitation.issuer.installationId === self.installationId) throw new RegistryError('self', 'Это приглашение этой же установки (возможно, копии): соединение с собой не выполняется.');
      if (own.id === invitation.bot.id) throw new RegistryError('self', 'Приглашение выдано ботом этой же машины.');
      // Only a hash is kept to recognize the same invitation on a repeat; the secret itself is not stored here.
      const fingerprint = digest(Buffer.from(JSON.stringify([invitation.pairId, invitation.issuer.installationId, invitation.bot.id, invitation.secret.toString('base64url'), invitation.scopes])));
      const known = loadConnections().get(invitation.pairId);
      if (known) {
        if (known.role !== 'acceptor' || known.inviteDigest !== fingerprint) throw new RegistryError('conflict', 'Соединение с этим pairId уже есть и получено из другого приглашения.');
        if (known.state === 'revoked') throw new RegistryError('revoked', 'Это соединение отозвано; нужно новое приглашение.');
        return { pairId: known.pairId, state: known.state, peer: { ...known.peer }, frame: known.state === 'pending' ? Buffer.from(known.hello.frame, 'base64') : null };
      }
      if (Date.parse(invitation.expiresAt) <= now()) throw new RegistryError('expired', 'Срок приглашения истёк; попросите новое.');
      checkNeighbour({ ...invitation.issuer, botId: invitation.bot.id }, invitation.pairId);
      const packetId = newPacketId();
      const body = encodeControl({
        installationId: self.installationId, address: self.address, displayName: self.displayName,
        bot: { id: own.id, username: own.username }, scopes: invitation.scopes,
      });
      const frame = encodeFrame({ kind: 'hello', pairId: invitation.pairId, from: self.installationId, to: invitation.issuer.installationId, packetId }, body, invitation.secret);
      await keep(inviteSecret(invitation.pairId), invitation.secret.toString('base64url'));
      const peer = { ...invitation.issuer, botId: invitation.bot.id, username: invitation.bot.username };
      try {
        save({ version: VERSION, pairId: invitation.pairId, role: 'acceptor', state: 'pending', createdAt: iso(), expiresAt: invitation.expiresAt,
          scopes: invitation.scopes, self: { botId: own.id, username: own.username }, peer, inviteDigest: fingerprint,
          hello: { packetId, frame: frame.toString('base64') } });
      } catch (error) { await forget(inviteSecret(invitation.pairId)); throw new RegistryError('storage', `Соединение не сохранено: ${error.message}`); }
      return { pairId: invitation.pairId, state: 'pending', peer: { ...peer }, frame };
    });
  }

  // ---- handshake ----------------------------------------------------------------------------------

  function peekKind(frame, kind) {
    let header;
    try { header = peekFrame(frame); } catch (error) { throw new RegistryError('invalid', `Кадр отклонён: ${error.message}`); }
    if (header.kind !== kind) throw new RegistryError('invalid', `Ожидался кадр ${kind}.`);
    return header;
  }
  function openWith(frame, key) {
    try { return decodeFrame(frame, key); }
    catch (error) { throw new RegistryError(error instanceof WireError && error.code === 'mac' ? 'mac' : 'invalid', `Кадр отклонён: ${error.message}`); }
  }
  function control(body) {
    try { return decodeControl(body); } catch (error) { throw new RegistryError('invalid', `Кадр отклонён: ${error.message}`); }
  }

  function handleHello(frame, { botId } = {}) {
    return serial(async () => {
      const header = peekKind(frame, 'hello');
      const c = loadConnections().get(header.pairId);
      if (c?.role !== 'issuer') throw new RegistryError('unknown-pair', 'Приглашение с таким pairId не выдавалось.');
      const self = identity();
      if (c.state === 'revoked') throw new RegistryError('revoked', 'Приглашение отозвано.');
      if (c.state === 'ready') {
        const repeat = c.hello && c.hello.digest === digest(frame) && c.hello.botId === botId && Date.parse(c.hello.until) > now();
        if (!repeat) throw new RegistryError('consumed', 'Приглашение уже принято другой установкой.');
        return { status: 'repeat', pairId: c.pairId, peer: { ...c.peer }, reply: Buffer.from(c.reply, 'base64') };
      }
      if (Date.parse(c.expiresAt) <= now()) throw new RegistryError('expired', 'Срок приглашения истёк.');
      if (header.to !== self.installationId) throw new RegistryError('wrong-target', 'Кадр адресован другой установке.');
      const secret = await loadSecret(inviteSecret(c.pairId), 'Секрет приглашения');
      const hello = control(openWith(frame, secret).body);
      if (hello.installationId !== header.from || !ADDRESS_RE.test(hello.address ?? '')) throw new RegistryError('invalid', 'Hello не совпадает с заголовком кадра.');
      if (!isBotId(botId) || hello.bot?.id !== botId) throw new RegistryError('bot-mismatch', 'Hello прислал не тот бот, который в нём назван.');
      if (botId === c.self.botId) throw new RegistryError('self', 'Hello прислал бот этой же машины.');
      if (!USERNAME_RE.test(hello.bot?.username ?? '')) throw new RegistryError('invalid', 'Hello: неверное имя бота.');
      if (!sameScopes(hello.scopes, c.scopes)) throw new RegistryError('invalid', 'Разрешения в hello не совпадают с выданным приглашением; соединение не создано.');
      checkNeighbour({ installationId: hello.installationId, address: hello.address, botId }, c.pairId);
      const key = derivePairKey(secret, c.pairId);
      const peer = { installationId: hello.installationId, address: hello.address, displayName: clean(hello.displayName), botId, username: hello.bot.username };
      const reply = encodeFrame({ kind: 'ready', pairId: c.pairId, from: self.installationId, to: peer.installationId, packetId: newPacketId() },
        encodeControl({ installationId: self.installationId, address: self.address, displayName: self.displayName,
          bot: { id: c.self.botId, username: c.self.username }, scopes: c.scopes, helloPacketId: header.packetId }), key);
      // The key is derived again on a repeat after a crash, so it can be written before the state.
      await keep(pairSecret(c.pairId), key.toString('base64url'));
      const at = now();
      save({ ...c, state: 'ready', readyAt: iso(at), peer, hello: { digest: digest(frame), botId, until: iso(at + REPEAT_TTL_MS) }, reply: reply.toString('base64') });
      keys.set(c.pairId, key);
      await forget(inviteSecret(c.pairId));
      return { status: 'accepted', pairId: c.pairId, peer: { ...peer }, reply };
    });
  }

  function ready(frame, { botId } = {}) {
    return serial(async () => {
      const header = peekKind(frame, 'ready');
      const c = loadConnections().get(header.pairId);
      if (c?.role !== 'acceptor') throw new RegistryError('unknown-pair', 'Это соединение не ожидает подтверждения.');
      if (c.state === 'revoked') throw new RegistryError('revoked', 'Соединение отозвано.');
      if (botId !== c.peer.botId) throw new RegistryError('bot-mismatch', 'Подтверждение прислал не бот из приглашения.');
      const self = identity();
      if (header.from !== c.peer.installationId || header.to !== self.installationId) throw new RegistryError('wrong-target', 'Подтверждение не от этого соседа или не этой установке.');
      if (c.state === 'ready') { openWith(frame, await pairKey(c.pairId)); return { status: 'repeat', pairId: c.pairId, peer: { ...c.peer } }; }
      const key = derivePairKey(await loadSecret(inviteSecret(c.pairId), 'Секрет приглашения'), c.pairId);
      const answer = control(openWith(frame, key).body);
      if (answer.installationId !== header.from || answer.helloPacketId !== c.hello.packetId || answer.bot?.id !== botId || answer.address !== c.peer.address)
        throw new RegistryError('invalid', 'Подтверждение не совпадает с приглашением.');
      if (!sameScopes(answer.scopes, c.scopes)) throw new RegistryError('invalid', 'Разрешения в подтверждении не совпадают с приглашением; соединение не готово.');
      await keep(pairSecret(c.pairId), key.toString('base64url'));
      const peer = { ...c.peer, displayName: clean(answer.displayName) ?? c.peer.displayName, username: USERNAME_RE.test(answer.bot?.username ?? '') ? answer.bot.username : c.peer.username };
      const { hello, ...rest } = c;
      save({ ...rest, state: 'ready', readyAt: iso(), peer });
      keys.set(c.pairId, key);
      await forget(inviteSecret(c.pairId));
      return { status: 'ready', pairId: c.pairId, peer: { ...peer } };
    });
  }

  // ---- frames of a ready pair ---------------------------------------------------------------------

  function readyPair(pairId) {
    const c = loadConnections().get(pairId);
    if (!c) throw new RegistryError('unknown-pair', 'Соединение не найдено.');
    if (c.state === 'revoked') throw new RegistryError('revoked', 'Соединение отозвано.');
    if (c.state !== 'ready') throw new RegistryError('not-ready', 'Соединение ещё не подтверждено.');
    return c;
  }

  async function seal(pairId, { kind, body, packetId = newPacketId() } = {}) {
    if (kind === 'hello' || kind === 'ready') throw new RegistryError('invalid', 'Hello и ready создаёт только рукопожатие.');
    const c = readyPair(pairId);
    try { return { packetId, frame: encodeFrame({ kind, pairId, from: identity().installationId, to: c.peer.installationId, packetId }, body, await pairKey(pairId)) }; }
    catch (error) { if (error instanceof RegistryError) throw error; throw new RegistryError('invalid', `Кадр не создан: ${error.message}`); }
  }

  async function open(frame, { botId } = {}) {
    let header;
    try { header = peekFrame(frame); } catch (error) { throw new RegistryError('invalid', `Кадр отклонён: ${error.message}`); }
    if (header.kind === 'hello' || header.kind === 'ready') throw new RegistryError('invalid', 'Hello и ready принимает только рукопожатие.');
    const c = readyPair(header.pairId);
    if (botId !== c.peer.botId) throw new RegistryError('bot-mismatch', 'Кадр прислал не бот этого соседа.');
    if (header.from !== c.peer.installationId || header.to !== identity().installationId) throw new RegistryError('wrong-target', 'Кадр не от этого соседа или не этой установке.');
    const { body } = openWith(frame, await pairKey(c.pairId));
    return { pairId: c.pairId, header, body, peer: { ...c.peer } };
  }

  function revoke(pairId, { notify = true } = {}) {
    return serial(async () => {
      const c = loadConnections().get(pairId);
      if (!c) throw new RegistryError('unknown-pair', 'Соединение не найдено.');
      if (c.state === 'revoked') return { pairId, state: 'revoked', frame: null };
      let frame = null;
      if (c.state === 'ready' && notify) frame = (await seal(pairId, { kind: 'result', body: encodeControl({ result: 'pair-revoked' }) })).frame;
      const { hello, reply, ...rest } = c;
      save({ ...rest, state: 'revoked', revokedAt: iso(), scopes: [] });
      keys.delete(pairId);
      await forget(pairSecret(pairId));
      await forget(inviteSecret(pairId));
      return { pairId, state: 'revoked', frame };
    });
  }

  return { identity, configure, peers, getPeer, invite, accept, handleHello, ready, seal, open, revoke, knownBot, acceptsHello, pendingHellos };
}
