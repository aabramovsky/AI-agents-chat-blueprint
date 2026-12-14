// Machine registry: identity, one-time invitation, handshake, frames of a ready pair, revocation.
// Secrets live in an in-memory store here; nothing is written to the real protected store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMachineRegistry, RegistryError, derivePairKey } from '../../src/editor/machines/registry.mjs';
import { encodeControl, decodeControl, encodeFrame, peekFrame } from '../../src/editor/machines/wire.mjs';

const BOT_A = { id: 710001, username: 'win_test_bot' }, BOT_B = { id: 710002, username: 'mac_test_bot' }, BOT_C = { id: 710003, username: 'vm_test_bot' };
const code = expected => error => error instanceof RegistryError && error.code === expected;

function fakeSecrets() {
  const values = new Map();
  return { values, factory: file => ({ async load() { return values.get(file) ?? null; }, async save(value) { values.set(file, value); }, async clear() { values.delete(file); } }) };
}

/** Secrets as files, written the way the protected store writes them: into an existing folder, creating none. */
function fileSecrets() {
  return { factory: file => ({ async load() { return existsSync(file) ? readFileSync(file, 'utf8') : null; },
    async save(value) { writeFileSync(file, value); }, async clear() { rmSync(file, { force: true }); } }) };
}

function stand(t) {
  const root = mkdtempSync(path.join(process.env.ACHAT_TEST_TMP ?? os.tmpdir(), 'machines-registry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const secrets = fakeSecrets();
  let clock = Date.parse('2026-12-04T12:00:00Z');
  const make = (name, store = secrets) => createMachineRegistry({ home: path.join(root, name), secretStoreFactory: store.factory, now: () => clock });
  return { root, secrets, make, now: () => clock, advance: ms => { clock += ms; } };
}

async function machine(make, name, address) {
  const registry = make(name);
  await registry.configure({ address, displayName: `${name} машина` });
  return registry;
}

/** Every file under a folder, as text: no secret may appear in any of them. */
function allText(folder) {
  return readdirSync(folder, { recursive: true }).map(name => path.join(folder, name)).filter(file => statSync(file).isFile())
    .map(file => readFileSync(file, 'utf8')).join('\n');
}

async function paired(t) {
  const s = stand(t);
  const a = await machine(s.make, 'a', 'win'), b = await machine(s.make, 'b', 'mac');
  const { invitation, text } = await a.invite({ bot: BOT_A });
  const accepted = await b.accept(text, { bot: BOT_B });
  const hello = await a.handleHello(accepted.frame, { botId: BOT_B.id });
  const done = await b.ready(hello.reply, { botId: BOT_A.id });
  return { ...s, a, b, invitation, text, accepted, hello, done };
}

test('identity is made once, kept, and never silently replaced', async t => {
  const { make, root } = stand(t);
  const first = make('a').identity();
  assert.match(first.installationId, /^[0-9a-f-]{36}$/);
  assert.equal(first.address, null);
  assert.equal(make('a').identity().installationId, first.installationId);
  await assert.rejects(make('a').configure({ address: 'Mac' }), code('invalid'));
  await assert.rejects(make('a').configure({ address: 'a'.repeat(13) }), code('invalid'));
  await assert.rejects(make('a').configure({ address: '1mac' }), code('invalid'));
  assert.equal((await make('a').configure({ address: 'win', displayName: '  Рабочий компьютер  ' })).displayName, 'Рабочий компьютер');
  writeFileSync(path.join(root, 'a', 'config', 'machine.json'), '{"version":1,"installationId":"broken"}');
  assert.throws(() => make('a').identity(), code('storage'));
  assert.match(readFileSync(path.join(root, 'a', 'config', 'machine.json'), 'utf8'), /broken/);
});

test('invitation, hello and ready connect two machines with the same key and no stored secret', async t => {
  const { a, b, invitation, hello, done, accepted, root, secrets } = await paired(t);
  assert.equal(hello.status, 'accepted');
  assert.equal(done.status, 'ready');
  assert.equal(a.getPeer(invitation.pairId).state, 'ready');
  assert.deepEqual(a.getPeer(invitation.pairId).peer, { installationId: b.identity().installationId, address: 'mac', displayName: 'b машина', botId: BOT_B.id, username: BOT_B.username });
  assert.deepEqual(b.getPeer(invitation.pairId).peer, { installationId: a.identity().installationId, address: 'win', displayName: 'a машина', botId: BOT_A.id, username: BOT_A.username });
  assert.equal(b.knownBot(BOT_A.id), invitation.pairId);
  assert.equal(a.knownBot(BOT_B.id), invitation.pairId);

  const sealed = await a.seal(invitation.pairId, { kind: 'heads', body: encodeControl({ heads: [] }) });
  const opened = await b.open(sealed.frame, { botId: BOT_A.id });
  assert.equal(opened.header.packetId, sealed.packetId);
  assert.deepEqual(decodeControl(opened.body), { heads: [] });
  const back = await b.seal(invitation.pairId, { kind: 'ack', body: encodeControl({ through: 1 }) });
  assert.equal((await a.open(back.frame, { botId: BOT_B.id })).peer.address, 'mac');

  // The invitation secret is gone after the handshake; only the derived pair keys remain, and only in the secret store.
  const stored = [...secrets.values.keys()].map(file => path.basename(file)).sort();
  assert.deepEqual(stored, [`${invitation.pairId}.secret`, `${invitation.pairId}.secret`]);
  const key = derivePairKey(Buffer.from(invitation.secret, 'base64url'), invitation.pairId).toString('base64url');
  const text = allText(root) + JSON.stringify([a.peers(), b.peers()]);
  assert.ok(!text.includes(invitation.secret));
  assert.ok(!text.includes(key));
  assert.ok(!text.includes(Buffer.from(invitation.secret, 'base64url').toString('base64')));
  assert.equal(accepted.frame.length > 0, true);
});

test('pending states survive a restart on both sides', async t => {
  const { make } = stand(t);
  await machine(make, 'a', 'win'); await machine(make, 'b', 'mac');
  const { text } = await make('a').invite({ bot: BOT_A });
  const accepted = await make('b').accept(text, { bot: BOT_B });
  assert.equal(make('b').getPeer(accepted.pairId).state, 'pending');
  const hello = await make('a').handleHello(accepted.frame, { botId: BOT_B.id });
  assert.equal(hello.status, 'accepted');
  assert.equal((await make('b').ready(hello.reply, { botId: BOT_A.id })).status, 'ready');
  const b = make('b');
  const sealed = await b.seal(accepted.pairId, { kind: 'ack', body: encodeControl({}) });
  assert.equal((await make('a').open(sealed.frame, { botId: BOT_B.id })).pairId, accepted.pairId);
});

test('repeats are answered the same way and change nothing', async t => {
  const { a, b, text, accepted, hello } = await paired(t);
  const again = await a.handleHello(accepted.frame, { botId: BOT_B.id });
  assert.equal(again.status, 'repeat');
  assert.ok(again.reply.equals(hello.reply));
  assert.equal((await b.ready(hello.reply, { botId: BOT_A.id })).status, 'repeat');
  const reaccepted = await b.accept(text, { bot: BOT_B });
  assert.equal(reaccepted.state, 'ready');
  assert.equal(reaccepted.frame, null);
});

test('the repeat window of the consuming hello closes after 24 hours and its traces are removed', async t => {
  const { a, accepted, invitation, advance, root } = await paired(t);
  advance(24 * 60 * 60 * 1000 + 1);
  assert.equal(a.acceptsHello(invitation.pairId), false);
  await assert.rejects(a.handleHello(accepted.frame, { botId: BOT_B.id }), code('consumed'));
  const stored = JSON.parse(readFileSync(path.join(root, 'a', 'config', 'connections', `${invitation.pairId}.json`), 'utf8'));
  assert.equal(stored.state, 'ready');
  assert.equal(stored.hello, undefined);
  assert.equal(stored.reply, undefined);
});

test('a start finds the stored hello of an accepted invitation until its ready frame arrives', async t => {
  const { make } = stand(t);
  const a = await machine(make, 'a', 'win'); await machine(make, 'b', 'mac');
  const { text } = await a.invite({ bot: BOT_A });
  const accepted = await make('b').accept(text, { bot: BOT_B });
  assert.deepEqual(a.pendingHellos(), []);                                  // the issuer has nothing to send
  const pending = make('b').pendingHellos();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].pairId, accepted.pairId);
  assert.ok(pending[0].frame.equals(accepted.frame));
  assert.deepEqual(Object.keys(pending[0]).sort(), ['expiresAt', 'frame', 'pairId', 'peer']);
  assert.equal(pending[0].peer.botId, BOT_A.id);
  const hello = await a.handleHello(pending[0].frame, { botId: BOT_B.id });
  await make('b').ready(hello.reply, { botId: BOT_A.id });
  assert.deepEqual(make('b').pendingHellos(), []);
});

test('a repeated accept before any answer gives the same hello', async t => {
  const { make } = stand(t);
  const a = await machine(make, 'a', 'win'), b = await machine(make, 'b', 'mac');
  const { text } = await a.invite({ bot: BOT_A });
  const first = await b.accept(text, { bot: BOT_B }), second = await make('b').accept(text, { bot: BOT_B });
  assert.ok(first.frame.equals(second.frame));
  assert.equal(peekFrame(second.frame).packetId, peekFrame(first.frame).packetId);
});

test('the invitation is consumed by the first valid hello; another claimant is refused', async t => {
  const { make, a, text, accepted, invitation } = await paired(t);
  const c = await machine(make, 'c', 'vm');
  const late = await c.accept(text, { bot: BOT_C });
  await assert.rejects(a.handleHello(late.frame, { botId: BOT_C.id }), code('consumed'));
  await assert.rejects(a.handleHello(accepted.frame, { botId: BOT_C.id }), code('consumed'));     // same bytes, other bot
  assert.equal(a.getPeer(invitation.pairId).peer.address, 'mac');
  assert.equal(a.acceptsHello(invitation.pairId), true);                                          // only the exact repeat
});

test('expired, forged, self and conflicting invitations are refused', async t => {
  const { make, advance, root } = stand(t);
  const a = await machine(make, 'a', 'win'), b = await machine(make, 'b', 'mac');
  const { invitation, text } = await a.invite({ bot: BOT_A });

  // Copy of the same installation, and the issuer itself.
  cpSync(path.join(root, 'a', 'config', 'machine.json'), path.join(root, 'copy', 'config', 'machine.json'), { recursive: true });
  await assert.rejects(make('copy').accept(text, { bot: BOT_C }), code('self'));
  await assert.rejects(a.accept(text, { bot: BOT_A }), code('self'));
  // Same short address as the issuer.
  const twin = await machine(make, 'twin', 'win');
  await assert.rejects(twin.accept(text, { bot: BOT_C }), code('conflict'));

  // Someone who knows the pairId but not the secret.
  const forged = { ...invitation, secret: Buffer.alloc(32, 7).toString('base64url') };
  const wrong = await b.accept(forged, { bot: BOT_B });
  await assert.rejects(a.handleHello(wrong.frame, { botId: BOT_B.id }), code('mac'));
  await assert.rejects(b.accept(text, { bot: BOT_B }), code('conflict'));      // b already holds another invitation under this pairId

  // A hello signed correctly but sent by another bot than it names.
  const c = await machine(make, 'c', 'vm');
  const honest = await c.accept(text, { bot: BOT_C });
  await assert.rejects(a.handleHello(honest.frame, { botId: BOT_B.id }), code('bot-mismatch'));

  // After 24 hours neither side goes on.
  advance(24 * 60 * 60 * 1000 + 1);
  assert.equal(a.acceptsHello(invitation.pairId), false);
  await assert.rejects(a.handleHello(honest.frame, { botId: BOT_C.id }), code('expired'));
  const d = await machine(make, 'd', 'vmtwo');
  await assert.rejects(d.accept(text, { bot: { id: 710004, username: 'vm2_test_bot' } }), code('expired'));
  await assert.rejects(make('e').accept('not an invitation', { bot: BOT_C }), code('invalid'));
});

const textOf = invitation => 'achat-invite:' + Buffer.from(JSON.stringify(invitation), 'utf8').toString('base64url');
const invitationOf = text => JSON.parse(Buffer.from(text.slice('achat-invite:'.length), 'base64url').toString('utf8'));
/** A hello signed with the invitation secret, as only someone holding the invitation text can make it. */
function helloFrame(invitation, { installationId = crypto.randomUUID(), address = 'vm', bot = BOT_C, scopes = invitation.scopes } = {}) {
  return encodeFrame({ kind: 'hello', pairId: invitation.pairId, from: installationId, to: invitation.issuer.installationId, packetId: crypto.randomUUID() },
    encodeControl({ installationId, address, displayName: null, bot, scopes }), Buffer.from(invitation.secret, 'base64url'));
}

test('scopes are bound to the invitation: a changed list is refused before ready on either side', async t => {
  const { make } = stand(t);
  const a = await machine(make, 'a', 'win'), b = await machine(make, 'b', 'mac'), c = await machine(make, 'c', 'vm');
  const { invitation, text } = await a.invite({ bot: BOT_A, scopes: ['link', 'conversations'] });
  assert.deepEqual(invitation.scopes, ['conversations', 'link']);

  // The text changed on its way: the acceptor asks for more than was granted, the issuer refuses and stays open.
  const widened = textOf({ ...invitationOf(text), scopes: ['conversations', 'capabilities', 'link', 'mirror', 'start'] });
  const greedy = await b.accept(widened, { bot: BOT_B });
  await assert.rejects(a.handleHello(greedy.frame, { botId: BOT_B.id }), code('invalid'));
  await assert.rejects(a.handleHello(helloFrame(invitation, { scopes: ['conversations'] }), { botId: BOT_C.id }), code('invalid'));   // narrower is not equal either
  assert.equal(a.getPeer(invitation.pairId).state, 'pending');
  assert.equal(a.acceptsHello(invitation.pairId), true);
  await assert.rejects(b.accept(text, { bot: BOT_B }), code('conflict'));     // the same pairId from a different text is not silently mixed

  // A ready frame with other scopes than the acceptor holds is refused; the issuer's real one completes the pair.
  const honest = await c.accept(text, { bot: BOT_C });
  const answer = await a.handleHello(honest.frame, { botId: BOT_C.id });
  const key = derivePairKey(Buffer.from(invitation.secret, 'base64url'), invitation.pairId);
  const forgedReady = encodeFrame({ kind: 'ready', pairId: invitation.pairId, from: a.identity().installationId, to: c.identity().installationId, packetId: crypto.randomUUID() },
    encodeControl({ installationId: a.identity().installationId, address: 'win', displayName: null, bot: BOT_A, scopes: [...invitation.scopes, 'start'], helloPacketId: peekFrame(honest.frame).packetId }), key);
  await assert.rejects(c.ready(forgedReady, { botId: BOT_A.id }), code('invalid'));
  assert.equal(c.getPeer(invitation.pairId).state, 'pending');
  await c.ready(answer.reply, { botId: BOT_A.id });
  assert.deepEqual(c.getPeer(invitation.pairId).scopes, ['conversations', 'link']);
  assert.deepEqual(a.getPeer(invitation.pairId).scopes, ['conversations', 'link']);
});

test('one bot is one installation: the own bot is never a neighbour, and a bot of another neighbour is refused', async t => {
  const { make, a, b, invitation: first } = await paired(t);          // a (BOT_A) and b (BOT_B) are ready

  // The issuer refuses a hello made by its own bot, even when it is signed with the right secret.
  const second = await a.invite({ bot: BOT_A });
  await assert.rejects(a.handleHello(helloFrame(second.invitation, { bot: BOT_A }), { botId: BOT_A.id }), code('self'));
  // Another installation that names b's bot as its own is refused by the issuer.
  const c = await machine(make, 'c', 'vm');
  const impostor = await c.accept(second.text, { bot: BOT_B });
  await assert.rejects(a.handleHello(impostor.frame, { botId: BOT_B.id }), code('conflict'));
  assert.equal(a.getPeer(second.invitation.pairId).state, 'pending');
  assert.equal(a.knownBot(BOT_B.id), first.pairId);

  // The acceptor refuses an invitation whose bot already speaks for a ready neighbour of another installation…
  const d = await machine(make, 'd', 'vmtwo');
  const borrowed = await d.invite({ bot: BOT_A });
  await assert.rejects(b.accept(borrowed.text, { bot: BOT_B }), code('conflict'));
  // …or for an accepted invitation still waiting for its ready frame, and an invitation carrying its own bot.
  const e = await machine(make, 'e', 'vmthree');
  const waiting = await a.invite({ bot: BOT_A });
  await e.accept(waiting.text, { bot: BOT_C });
  await assert.rejects(e.accept(borrowed.text, { bot: BOT_C }), code('conflict'));
  const mine = await d.invite({ bot: BOT_C });
  await assert.rejects(e.accept(mine.text, { bot: { id: 710005, username: 'other_test_bot' } }), code('self'));
  // A revoked neighbour no longer holds its bot.
  await b.revoke(first.pairId, { notify: false });
  const again = await b.accept(borrowed.text, { bot: BOT_B });
  assert.equal(again.state, 'pending');
});

test('frames of a ready pair are checked for bot, direction and pair', async t => {
  const { make, a, b, invitation } = await paired(t);
  const sealed = await a.seal(invitation.pairId, { kind: 'record', body: Buffer.from('opaque') });
  await assert.rejects(b.open(sealed.frame, { botId: BOT_C.id }), code('bot-mismatch'));
  await assert.rejects(a.open(sealed.frame, { botId: BOT_B.id }), code('wrong-target'));          // reflected back to its sender
  const changed = Buffer.from(sealed.frame); changed[changed.length - 1] ^= 1;
  await assert.rejects(b.open(changed, { botId: BOT_A.id }), code('mac'));
  await assert.rejects(a.seal(invitation.pairId, { kind: 'hello', body: encodeControl({}) }), code('invalid'));
  // A frame of an unknown pair, and one claiming to come from the right machine with another key.
  const stranger = encodeFrame({ ...peekFrame(sealed.frame), pairId: '00000000-0000-4000-8000-000000000000' }, Buffer.from('x'), Buffer.alloc(32));
  await assert.rejects(b.open(stranger, { botId: BOT_A.id }), code('unknown-pair'));
  const spoof = encodeFrame({ kind: 'ack', pairId: invitation.pairId, from: a.identity().installationId, to: b.identity().installationId, packetId: '00000000-0000-4000-8000-000000000001' }, Buffer.from('{}'), Buffer.alloc(32, 1));
  await assert.rejects(b.open(spoof, { botId: BOT_A.id }), code('mac'));
  // Address is fixed once a connection exists.
  await assert.rejects(a.configure({ address: 'other' }), code('conflict'));
  assert.equal((await make('a').configure({ displayName: 'новое имя' })).address, 'win');
});

test('revocation signs a notice, then forgets the key', async t => {
  const { a, b, invitation, secrets } = await paired(t);
  const revoked = await a.revoke(invitation.pairId);
  assert.equal(revoked.state, 'revoked');
  const notice = await b.open(revoked.frame, { botId: BOT_A.id });
  assert.equal(notice.header.kind, 'result');
  assert.deepEqual(decodeControl(notice.body), { result: 'pair-revoked' });
  assert.equal(a.getPeer(invitation.pairId).state, 'revoked');
  assert.deepEqual(a.getPeer(invitation.pairId).scopes, []);
  assert.equal(a.knownBot(BOT_B.id), null);
  await assert.rejects(a.seal(invitation.pairId, { kind: 'ack', body: encodeControl({}) }), code('revoked'));
  const late = await b.seal(invitation.pairId, { kind: 'ack', body: encodeControl({}) });
  await assert.rejects(a.open(late.frame, { botId: BOT_B.id }), code('revoked'));
  assert.equal([...secrets.values.keys()].filter(file => file.includes(path.join('a', 'config'))).length, 0);
  assert.equal((await b.revoke(invitation.pairId, { notify: false })).frame, null);
  assert.equal((await a.revoke(invitation.pairId)).frame, null);
});

test('a refusing beforeWrite stops every change before any side effect, and reads go on', async t => {
  const { root, secrets, make, now } = stand(t);
  let refuse = false, asked = 0;
  const beforeWrite = () => { asked += 1; if (refuse) throw Object.assign(new Error('Папка данных подменена'), { code: 'home-moved' }); };
  const guarded = name => createMachineRegistry({ home: path.join(root, name), secretStoreFactory: secrets.factory, beforeWrite, now });
  const a = guarded('a'); await a.configure({ address: 'win', displayName: 'A' });
  const b = await machine(make, 'b', 'mac'), c = await machine(make, 'c', 'vm');
  const { invitation, text } = await a.invite({ bot: BOT_A });
  const accepted = await b.accept(text, { bot: BOT_B });
  const pending = await a.invite({ bot: BOT_A });
  const late = await c.accept(pending.text, { bot: BOT_C });
  assert.ok(asked > 0, 'the guard is asked on ordinary writes');

  const files = () => readdirSync(path.join(root, 'a'), { recursive: true }).sort().map(name => {
    const file = path.join(root, 'a', name);
    return statSync(file).isFile() ? `${name}:${readFileSync(file, 'utf8')}` : name;
  });
  const ownSecrets = () => JSON.stringify([...secrets.values].filter(([file]) => file.startsWith(path.join(root, 'a'))));
  const before = files(), secretsBefore = ownSecrets();
  refuse = true;
  const refused = error => error?.code === 'home-moved';
  await assert.rejects(a.configure({ displayName: 'B' }), refused);
  await assert.rejects(a.invite({ bot: BOT_A }), refused);
  await assert.rejects(a.handleHello(accepted.frame, { botId: BOT_B.id }), refused);
  await assert.rejects(a.revoke(pending.invitation.pairId), refused);
  const other = await c.invite({ bot: BOT_C });
  await assert.rejects(a.accept(other.text, { bot: BOT_A }), refused);
  assert.deepEqual(files(), before, 'no file was created, changed or removed');
  assert.equal(ownSecrets(), secretsBefore, 'no secret was written or removed');
  assert.equal(a.getPeer(invitation.pairId).state, 'pending');
  assert.equal(a.acceptsHello(pending.invitation.pairId), true);

  // When the guard passes again, the same handshake completes.
  refuse = false;
  const hello = await a.handleHello(late.frame, { botId: BOT_C.id });
  await c.ready(hello.reply, { botId: BOT_A.id });
  assert.equal(a.getPeer(pending.invitation.pairId).state, 'ready');
  refuse = true;
  const sealed = await a.seal(pending.invitation.pairId, { kind: 'heads', body: encodeControl({ heads: [] }) });
  assert.equal((await c.open(sealed.frame, { botId: BOT_A.id })).pairId, pending.invitation.pairId, 'sealing and opening write nothing');

  // A data folder that is missing is not created, not even for the identity.
  const missing = path.join(root, 'gone');
  const fresh = createMachineRegistry({ home: missing, secretStoreFactory: secrets.factory, beforeWrite: () => { throw new Error('нет папки данных'); } });
  assert.throws(() => fresh.identity(), /нет папки данных/);
  assert.equal(existsSync(missing), false);
  assert.throws(() => createMachineRegistry({ home: missing, beforeWrite: 'no' }), code('invalid'));
});

test('a new home pairs with a store that writes secret files and creates no folder', async t => {
  // The first invitation and the first acceptance store a secret before any connection file exists.
  const s = stand(t), store = fileSecrets();
  const a = s.make('a', store), b = s.make('b', store);
  await a.configure({ address: 'win' }); await b.configure({ address: 'mac' });
  assert.equal(existsSync(path.join(s.root, 'a', 'config', 'connections')), false);
  const { text } = await a.invite({ bot: BOT_A });
  const accepted = await b.accept(text, { bot: BOT_B });
  const hello = await a.handleHello(accepted.frame, { botId: BOT_B.id });
  await b.ready(hello.reply, { botId: BOT_A.id });
  assert.deepEqual([a.peers()[0].state, b.peers()[0].state], ['ready', 'ready']);
  for (const side of ['a', 'b']) {
    const names = readdirSync(path.join(s.root, side, 'config', 'connections'));
    assert.ok(names.some(name => name.endsWith('.secret') && !name.includes('invite')), `${side} keeps the pair key in its own file`);
    assert.equal(names.filter(name => name.endsWith('.tmp')).length, 0);
  }
});
