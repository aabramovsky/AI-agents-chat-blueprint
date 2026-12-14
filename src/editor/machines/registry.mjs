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
import { programText, readJsonFile, writeJsonFile } from '../layout.mjs';
import { createSecretStore } from '../telegram/secret.mjs';
import { WireError, UUID_RE, encodeFrame, peekFrame, decodeFrame, encodeControl, decodeControl, newPacketId } from './wire.mjs';

/** `code` as listed above; the message is canonical Russian, `i18n` its catalog descriptor for a person. */
export class RegistryError extends Error {
  constructor(code, message, i18n) { super(message); this.name = 'RegistryError'; this.code = code; if (i18n) this.i18n = i18n; }
}

/** A RegistryError of this program: `code` as before, the canonical Russian message and its catalog descriptor. */
const registryError = (code, key, params, labels) => { const { text, i18n } = programText(key, params, labels); return new RegistryError(code, text, i18n); };

export const ADDRESS_RE = /^[a-z][a-z0-9]{0,11}$/;
export const SCOPES = Object.freeze(['conversations', 'capabilities', 'link', 'mirror', 'start']);
const USERNAME_RE = /^[A-Za-z0-9_]{5,32}$/;
const INVITE_PREFIX = 'achat-invite:';
const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const REPEAT_TTL_MS = 24 * 60 * 60 * 1000;
const HKDF_INFO = Buffer.from('agents-chat/peer/v1', 'utf8');
const VERSION = 1;
// The two secrets of the registry, named by the refusals a person reads when the protected store does not give one.
const PAIR_KEY = Object.freeze({ unreadable: 'errors.machines.pairKeyUnreadable', missing: 'errors.machines.pairKeyMissing' });
const INVITE_SECRET = Object.freeze({ unreadable: 'errors.machines.inviteSecretUnreadable', missing: 'errors.machines.inviteSecretMissing' });

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const isBotId = value => Number.isSafeInteger(value) && value > 0;
const toKey = text => {
  const key = typeof text === 'string' ? Buffer.from(text, 'base64url') : null;
  if (!key || key.length !== 32) throw registryError('storage', 'errors.machines.pairKeyDamaged');
  return key;
};
const clean = value => typeof value === 'string' ? value.trim().slice(0, 80) || null : null;

/** The key of a ready pair: HKDF-SHA256 of the invitation secret, salt = pairId, info = agents-chat/peer/v1. */
export function derivePairKey(inviteSecret, pairId) {
  return Buffer.from(hkdfSync('sha256', inviteSecret, Buffer.from(pairId, 'utf8'), HKDF_INFO, 32));
}

function checkBot(bot) {
  if (!isBotId(bot?.id)) throw registryError('invalid', 'errors.machines.ownBotId');
  if (bot.username !== undefined && bot.username !== null && !USERNAME_RE.test(bot.username)) throw registryError('invalid', 'errors.machines.ownBotNameInvalid');
  return { id: bot.id, username: bot.username ?? null };
}

function checkScopes(scopes) {
  const list = scopes === undefined ? [...SCOPES] : scopes;
  if (!Array.isArray(list) || list.some(scope => !SCOPES.includes(scope))) throw registryError('invalid', 'errors.machines.scopesSubset', { scopes: SCOPES.join(', ') });
  return SCOPES.filter(scope => list.includes(scope));
}
/** v1: both sides hold the same canonical list; a hello or ready that names other scopes is refused, never merged. */
const sameScopes = (got, stored) => Array.isArray(got) && got.length === stored.length && got.every((scope, i) => scope === stored[i]);

export function createMachineRegistry({ home, secretStoreFactory = file => createSecretStore({ file, env: {} }), now = () => Date.now(), beforeWrite = () => {} } = {}) {
  if (!home) throw registryError('invalid', 'errors.machines.homeMissing');
  if (typeof beforeWrite !== 'function') throw registryError('invalid', 'errors.machines.beforeWriteFunction');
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
          throw registryError('storage', 'errors.machines.connectionDamaged', { pairId: match[1] });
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
        throw registryError('storage', 'errors.machines.identityDamaged');
      me = { version: VERSION, installationId: value.installationId, address: value.address, displayName: value.displayName ?? null };
      return { ...me };
    }
    if (read.status !== 'missing') throw registryError('storage', 'errors.machines.identityUnreadable');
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
        if (typeof address !== 'string' || !ADDRESS_RE.test(address)) throw registryError('invalid', 'errors.machines.addressRule');
        if (loadConnections().size) throw registryError('conflict', 'errors.machines.addressFixed');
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
    try { text = await store.load(); } catch { throw registryError('storage', what.unreadable); }
    if (!text) throw registryError('storage', what.missing);
    return toKey(text);
  }
  async function pairKey(pairId) {
    if (!keys.has(pairId)) keys.set(pairId, await loadSecret(pairSecret(pairId), PAIR_KEY));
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
      if (!self.address) throw registryError('invalid', 'errors.machines.addressFirst');
      const own = checkBot(bot);
      if (!own.username) throw registryError('invalid', 'errors.machines.ownBotNameMissing');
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
      } catch (error) { await forget(inviteSecret(pairId)); throw registryError('storage', 'errors.machines.inviteNotSaved', { detail: error.message }, { detail: error.i18n }); }
      return { invitation, text: INVITE_PREFIX + Buffer.from(JSON.stringify(invitation), 'utf8').toString('base64url') };
    });
  }

  function parseInvitation(input) {
    let value = input;
    if (typeof input === 'string') {
      const text = input.trim();
      if (!text.startsWith(INVITE_PREFIX)) throw registryError('invalid', 'errors.machines.notInvite');
      try { value = JSON.parse(Buffer.from(text.slice(INVITE_PREFIX.length), 'base64url').toString('utf8')); }
      catch { throw registryError('invalid', 'errors.machines.inviteDamaged'); }
    }
    const fail = () => { throw registryError('invalid', 'errors.machines.inviteVersion'); };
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
    if (installationId === self.installationId) throw registryError('self', 'errors.machines.selfInvite');
    if (address === self.address) throw registryError('conflict', 'errors.machines.addressOwn', { address });
    for (const c of loadConnections().values()) {
      if (c.pairId === pairId || c.state === 'revoked') continue;
      if (c.self?.botId === botId) throw registryError('self', 'errors.machines.selfBot');
      if (!c.peer) continue;
      // A bot already speaking for another installation would put two neighbours behind one token and one poller.
      if (c.peer.botId === botId && c.peer.installationId !== installationId && (c.state === 'ready' || c.role === 'acceptor'))
        throw registryError('conflict', 'errors.machines.botTaken', { username: c.peer.username, neighbour: c.peer.displayName ?? c.peer.address });
      if (c.state !== 'ready') continue;
      if (c.peer.installationId === installationId) throw registryError('conflict', 'errors.machines.alreadyConnected', { pairId: c.pairId });
      if (c.peer.address === address) throw registryError('conflict', 'errors.machines.addressTaken', { address, neighbour: c.peer.displayName ?? c.peer.installationId });
    }
  }

  function accept(input, { bot } = {}) {
    return serial(async () => {
      const invitation = parseInvitation(input);
      const self = identity();
      if (!self.address) throw registryError('invalid', 'errors.machines.addressFirst');
      const own = checkBot(bot);
      if (!own.username) throw registryError('invalid', 'errors.machines.ownBotNameMissing');
      if (invitation.issuer.installationId === self.installationId) throw registryError('self', 'errors.machines.selfInvite');
      if (own.id === invitation.bot.id) throw registryError('self', 'errors.machines.inviteSelfBot');
      // Only a hash is kept to recognize the same invitation on a repeat; the secret itself is not stored here.
      const fingerprint = digest(Buffer.from(JSON.stringify([invitation.pairId, invitation.issuer.installationId, invitation.bot.id, invitation.secret.toString('base64url'), invitation.scopes])));
      const known = loadConnections().get(invitation.pairId);
      if (known) {
        if (known.role !== 'acceptor' || known.inviteDigest !== fingerprint) throw registryError('conflict', 'errors.machines.otherInvite');
        if (known.state === 'revoked') throw registryError('revoked', 'errors.machines.revokedNewInvite');
        return { pairId: known.pairId, state: known.state, peer: { ...known.peer }, frame: known.state === 'pending' ? Buffer.from(known.hello.frame, 'base64') : null };
      }
      if (Date.parse(invitation.expiresAt) <= now()) throw registryError('expired', 'errors.machines.inviteExpiredAsk');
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
      } catch (error) { await forget(inviteSecret(invitation.pairId)); throw registryError('storage', 'errors.machines.connectionNotSaved', { detail: error.message }, { detail: error.i18n }); }
      return { pairId: invitation.pairId, state: 'pending', peer: { ...peer }, frame };
    });
  }

  // ---- handshake ----------------------------------------------------------------------------------

  function peekKind(frame, kind) {
    let header;
    try { header = peekFrame(frame); } catch (error) { throw registryError('invalid', 'errors.machines.frameRejected', { detail: error.message }); }
    if (header.kind !== kind) throw registryError('invalid', 'errors.machines.frameExpected', { kind });
    return header;
  }
  function openWith(frame, key) {
    try { return decodeFrame(frame, key); }
    catch (error) { throw registryError(error instanceof WireError && error.code === 'mac' ? 'mac' : 'invalid', 'errors.machines.frameRejected', { detail: error.message }); }
  }
  function control(body) {
    try { return decodeControl(body); } catch (error) { throw registryError('invalid', 'errors.machines.frameRejected', { detail: error.message }); }
  }

  function handleHello(frame, { botId } = {}) {
    return serial(async () => {
      const header = peekKind(frame, 'hello');
      const c = loadConnections().get(header.pairId);
      if (c?.role !== 'issuer') throw registryError('unknown-pair', 'errors.machines.inviteUnknown');
      const self = identity();
      if (c.state === 'revoked') throw registryError('revoked', 'errors.machines.inviteRevoked');
      if (c.state === 'ready') {
        const repeat = c.hello && c.hello.digest === digest(frame) && c.hello.botId === botId && Date.parse(c.hello.until) > now();
        if (!repeat) throw registryError('consumed', 'errors.machines.inviteConsumed');
        return { status: 'repeat', pairId: c.pairId, peer: { ...c.peer }, reply: Buffer.from(c.reply, 'base64') };
      }
      if (Date.parse(c.expiresAt) <= now()) throw registryError('expired', 'errors.machines.inviteExpired');
      if (header.to !== self.installationId) throw registryError('wrong-target', 'errors.machines.frameOtherTarget');
      const secret = await loadSecret(inviteSecret(c.pairId), INVITE_SECRET);
      const hello = control(openWith(frame, secret).body);
      if (hello.installationId !== header.from || !ADDRESS_RE.test(hello.address ?? '')) throw registryError('invalid', 'errors.machines.helloHeader');
      if (!isBotId(botId) || hello.bot?.id !== botId) throw registryError('bot-mismatch', 'errors.machines.helloOtherBot');
      if (botId === c.self.botId) throw registryError('self', 'errors.machines.helloSelfBot');
      if (!USERNAME_RE.test(hello.bot?.username ?? '')) throw registryError('invalid', 'errors.machines.helloBotName');
      if (!sameScopes(hello.scopes, c.scopes)) throw registryError('invalid', 'errors.machines.helloScopes');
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
      if (c?.role !== 'acceptor') throw registryError('unknown-pair', 'errors.machines.notAwaitingReady');
      if (c.state === 'revoked') throw registryError('revoked', 'errors.machines.revoked');
      if (botId !== c.peer.botId) throw registryError('bot-mismatch', 'errors.machines.readyOtherBot');
      const self = identity();
      if (header.from !== c.peer.installationId || header.to !== self.installationId) throw registryError('wrong-target', 'errors.machines.readyWrongTarget');
      if (c.state === 'ready') { openWith(frame, await pairKey(c.pairId)); return { status: 'repeat', pairId: c.pairId, peer: { ...c.peer } }; }
      const key = derivePairKey(await loadSecret(inviteSecret(c.pairId), INVITE_SECRET), c.pairId);
      const answer = control(openWith(frame, key).body);
      if (answer.installationId !== header.from || answer.helloPacketId !== c.hello.packetId || answer.bot?.id !== botId || answer.address !== c.peer.address)
        throw registryError('invalid', 'errors.machines.readyMismatch');
      if (!sameScopes(answer.scopes, c.scopes)) throw registryError('invalid', 'errors.machines.readyScopes');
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
    if (!c) throw registryError('unknown-pair', 'errors.machines.notFound');
    if (c.state === 'revoked') throw registryError('revoked', 'errors.machines.revoked');
    if (c.state !== 'ready') throw registryError('not-ready', 'errors.machines.notReady');
    return c;
  }

  async function seal(pairId, { kind, body, packetId = newPacketId() } = {}) {
    if (kind === 'hello' || kind === 'ready') throw registryError('invalid', 'errors.machines.handshakeSeal');
    const c = readyPair(pairId);
    try { return { packetId, frame: encodeFrame({ kind, pairId, from: identity().installationId, to: c.peer.installationId, packetId }, body, await pairKey(pairId)) }; }
    catch (error) { if (error instanceof RegistryError) throw error; throw registryError('invalid', 'errors.machines.frameNotCreated', { detail: error.message }); }
  }

  async function open(frame, { botId } = {}) {
    let header;
    try { header = peekFrame(frame); } catch (error) { throw registryError('invalid', 'errors.machines.frameRejected', { detail: error.message }); }
    if (header.kind === 'hello' || header.kind === 'ready') throw registryError('invalid', 'errors.machines.handshakeOpen');
    const c = readyPair(header.pairId);
    if (botId !== c.peer.botId) throw registryError('bot-mismatch', 'errors.machines.frameOtherBot');
    if (header.from !== c.peer.installationId || header.to !== identity().installationId) throw registryError('wrong-target', 'errors.machines.frameWrongTarget');
    const { body } = openWith(frame, await pairKey(c.pairId));
    return { pairId: c.pairId, header, body, peer: { ...c.peer } };
  }

  function revoke(pairId, { notify = true } = {}) {
    return serial(async () => {
      const c = loadConnections().get(pairId);
      if (!c) throw registryError('unknown-pair', 'errors.machines.notFound');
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
