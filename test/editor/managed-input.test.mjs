// Manager plus real chat worker. The fake OpenCode has independent inbox and history
// stores, preserves accepted input across restarts and loses the first reply.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { openManager } from '../../src/editor/manager.mjs';
import { chatPaths } from '../../src/editor/layout.mjs';
import { core } from '../../src/editor/chat-bridge.mjs';
import { openChat, send } from '../../src/core/chat.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

async function fixture(t, mode) {
  const root = scratch('oc-manager');
  const work = path.join(root, 'Work');
  mkdirSync(work);
  const state = { inbox: new Set(), history: new Set(), posts: [], lookups: [], opens: [], mode };
  const driver = {
    id: 'opencode', label: 'OpenCode',
    discover: async () => ({ ok: true, models: [{ id: 'p/m', label: 'Model', efforts: [] }], permissions: ['ask'] }),
    open(options, emit) {
      state.opens.push(options);
      const sessionId = options.resume ?? 'ses_1';
      state.emit = emit;
      const ack = inputId => ({ status: 'accepted', threadId: sessionId, turnId: inputId });
      return {
        ready: Promise.resolve({ sessionId, model: 'p/m', profileId: 'profile' }),
        async close() {}, stopInput() {}, canSendInline: () => true,
        send(text, files, { messageId, trace }) {
          state.owner = text;
          state.files = files;
          if (state.mode === 'owner-unknown') {
            assert.match(messageId, /^msg_/);
            state.posts.push(messageId);
            state.inbox.add(messageId);
            trace.attempt('turn').report('unknown', null);
          }
        },
        async inspectInput(id) {
          state.lookups.push(id);
          return state.inbox.has(id) ? 'inbox' : null;
        },
        async sendTracked(text, files, { inputId }) {
          const saved = state.binding().chatInput;
          assert.equal(saved.inputId, inputId);
          assert.ok(!JSON.stringify(saved).includes('unique delivery'));
          state.posts.push(inputId);
          if (state.mode === 'rejected') return { status: 'rejected', error: 'refused' };
          state.inbox.add(inputId);
          if (state.mode === 'history') { state.inbox.delete(inputId); state.history.add(inputId); }
          if (state.mode === 'ok') return ack(inputId);
          if (state.mode === 'wrong') return ack('msg_wrong');
          return { status: 'unknown' };
        },
        async lookupInput(id) {
          state.lookups.push(id);
          if (state.mode === 'wrong') return { ...ack(id), threadId: 'ses_foreign' };
          if (state.offline) return { status: 'unknown' };
          return state.inbox.has(id) || state.history.has(id) ? ack(id) : { status: 'unknown' };
        },
      };
    },
  };
  const options = { home: path.join(root, 'editor'), drivers: { opencode: driver }, pollMs: 120000 };
  let manager = await openManager(options);
  t.after(async () => { await manager.close({ stopAgents: true }); cleanup(root); });
  const project = manager.saveProject({ name: 'A', paths: [work] });
  const created = await manager.createChat({ projectId: project.id, name: 'Chat', agents: [
    { id: 'a', name: 'A', provider: 'opencode', model: 'p/m' },
  ] });
  const id = created.id, chat = manager.chat(id);
  state.binding = () => JSON.parse(readFileSync(chatPaths(manager.storage.chatDir(id)).bindingsFile, 'utf8')).agents.a;
  await manager.startChat(id);
  const live = () => manager.agentRuntime(id, 'a');
  await live().deliveryTask;
  assert.equal(live().state, 'idle');
  assert.equal(state.opens[0].permissions, 'ask');
  core.join(chat.store, { id: 'peer', chatId: id, role: 'Fixture', harness: 'editor:fake' });
  const post = () => send(openChat(chat.store), { me: 'peer', to: ['a'], thread: 'receipt', type: 'note', body: 'unique delivery' });
  const check = async () => { await manager.checkChat(manager.chat(id), manager.chat(id).agents[0], true); };
  const mark = note => openChat(chat.store).state.participant('a').read[note.id];
  const restart = async () => {
    await manager.close({ stopAgents: true });
    manager = await openManager(options);
    await manager.startChat(id);
    await live().deliveryTask;
    return manager;
  };
  return { state, check, post, mark, live, restart, manager, id, index: () => manager.storage.journal(id, 'a').dialogue };
}

test('OpenCode receives a verified Telegram path as text, without enabling native uploads', async t => {
  const { manager, id, state } = await fixture(t);
  const store = manager.attachments(id, 'a');
  const data = { name: 'report.csv', bytes: Buffer.from('line') };
  const plain = await store.add(data);
  assert.throws(() => manager.sendInput(id, 'a', { text: 'read', attachments: [plain.id] }), {code:'invalid'});
  const file = await store.addTelegram({ ...data, date: new Date() });
  manager.sendInput(id, 'a', { text: '[Telegram · document]', attachments: [file.id], origin: { source:'telegram' } });
  assert.deepEqual(state.files, []);
  assert.ok(state.owner.includes(JSON.stringify(file.path)));
  assert.match(state.owner,/Telegram · document/);
});

test('Stop failure retains the exact OpenCode session, fences input and lets the owner retry', async t => {
  const { manager, id, state, live } = await fixture(t);
  const session = live().session;
  const emit = state.emit;
  const other = await manager.createChat({ projectId: manager.chat(id).projectId, name: 'Other',
    agents: [{ id: 'b', name: 'B', provider: 'opencode', model: 'p/m' }] });
  await manager.startChat(other.id);
  const neighbor = manager.agentRuntime(other.id, 'b').session;
  let calls = 0;
  session.close = async () => {
    if (++calls === 1) throw new Error('interrupt rejected');
    emit('exit', { expected: true, code: null });
  };
  emit('turn-started', { turnId: 't1' });
  await assert.rejects(manager.stopChat(id), { code: 'conflict' });
  const view = manager.viewChat(manager.chat(id));
  assert.equal(view.state, 'stopping');
  assert.equal(view.agents[0].stopUnconfirmed, true);
  assert.ok(view.agents[0].error);
  assert.equal(live().session, session);
  emit('turn-completed', { turnId: 't1', outcome: 'completed' });
  assert.equal(live().state, 'stopping');
  assert.throws(() => manager.sendInput(id, 'a', { text: 'blocked' }), { code: 'not-running' });
  assert.throws(() => manager.startChat(id), { code: 'conflict' });
  assert.equal((await manager.stopChat(id)).state, 'stopped');
  assert.equal(calls, 2);
  assert.equal(live().session, null);
  assert.equal(manager.agentRuntime(other.id, 'b').session, neighbor);
  manager.sendInput(other.id, 'b', { text: 'still working' });
  assert.match(state.owner, /still working/);
});

test('lost event stream and a failed Manager shutdown leave a visible, retryable stop', async t => {
  const { manager, id, state, live } = await fixture(t);
  const session = live().session;
  state.emit('stop-unconfirmed', {});
  assert.equal(live().state, 'stopping');
  assert.equal(manager.viewChat(manager.chat(id)).agents[0].stopUnconfirmed, true);
  assert.throws(() => manager.startMember(id, 'a'), { code: 'conflict' });
  session.close = async () => { throw new Error('offline'); };
  await assert.rejects(manager.close({ stopAgents: true }), { code: 'conflict' });
  assert.equal(live().session, session);
  assert.ok(!manager.closed && !manager.closing);
  session.close = async () => {};
  await manager.close({ stopAgents: true });
  assert.equal(manager.closed, true);
});

test('a confirmed server exit releases a previously unconfirmed OpenCode Stop', async t => {
  const { manager, id, state, live } = await fixture(t);
  live().session.close = async () => { throw new Error('offline'); };
  await assert.rejects(manager.stopChat(id), { code: 'conflict' });
  state.emit('exit', { expected: false, code: 1 });
  await manager.chatRuntime(id).stopTask;
  const chat = manager.viewChat(manager.chat(id));
  assert.equal(chat.state, 'stopped');
  assert.equal(chat.agents[0].stopUnconfirmed, undefined);
  assert.equal(chat.agents[0].error, null);
});

for (const mode of ['inbox', 'history']) test('lost OpenCode ACK reconciles in ' + mode + ' before a new pending', async t => {
  const f = await fixture(t, mode);
  const note = f.post();
  f.state.offline = true;
  await f.check();
  assert.equal(f.mark(note), undefined);
  const prior = f.state.binding().chatInput;
  assert.match(prior.inputId, /^msg_/);
  assert.equal(f.state.posts.length, 1);
  f.state.offline = false;
  await f.restart();
  assert.equal(f.live().state, 'idle');
  assert.equal(f.state.opens[1].profileId, 'profile');
  assert.equal(f.state.opens[1].resume, 'ses_1');
  assert.equal(f.state.binding().chatInput, undefined);
  assert.equal(f.mark(note)?.token, prior.token);
  assert.equal(f.mark(note)?.by, 'inline');
  assert.deepEqual(f.state.posts, [prior.inputId]);
  assert.deepEqual(f.state.lookups, [prior.inputId, prior.inputId]);
  const index = f.index();
  assert.equal(index.state.inputs.length, 1);
  f.state.emit('turn-started', { turnId: 'native' });
  f.state.emit('input-delivered', { messageId: prior.inputId });
  f.state.emit('turn-completed', { turnId: 'native', outcome: 'ok' });
  assert.equal(index.select(index.state.rows[0]).get(index.state.inputs[0].seq).link, 'confirmed');
  assert.deepEqual(f.state.posts, [prior.inputId]);
});

test('an uncertain OpenCode receipt offers only lookup of the same prompt, even when lookup fails',async t=>{
  const f = await fixture(t,'history');
  const note = f.post();
  const recipient = async () => (await f.manager.delivery(f.id)).messages.find(m=>m.id===note.id).recipients[0];
  f.state.offline = true;
  await f.check();
  const prior = f.state.binding().chatInput;
  const {reason,inputId,retry,lookupPending} = await recipient();
  assert.equal(reason,'unknown');
  assert.equal(lookupPending,true);
  assert.equal(inputId,prior.inputId);
  assert.equal(retry.check,true);
  assert.throws(()=>f.manager.retryDelivery(f.id,{...retry,check:false}),{code:'conflict'});
  const session = f.live().session, lookup = session.lookupInput;
  session.lookupInput = async id=>{ assert.equal(id,inputId); throw Error('offline'); };
  f.manager.retryDelivery(f.id,retry);
  await f.live().deliveryTask;
  assert.equal((await recipient()).retry.key,retry.key);
  assert.equal(f.mark(note),undefined);
  session.lookupInput = lookup;
  f.state.offline = false;
  f.manager.retryDelivery(f.id,retry);
  f.manager.retryDelivery(f.id,retry);
  await f.live().deliveryTask;
  assert.equal(f.mark(note).token,prior.token);
  assert.equal(f.state.binding().chatInput,undefined);
  assert.equal((await recipient()).status,'received');
  assert.deepEqual(f.state.posts,[inputId]);
  assert.deepEqual(f.state.lookups,[inputId,inputId]);
  assert.throws(()=>f.manager.retryDelivery(f.id,retry),{code:'conflict'});
});

test('OpenCode owner input survives restart and is linked only when execution receives that ID', async t => {
  const f = await fixture(t, 'owner-unknown');
  f.manager.sendInput(f.id, 'a', { text: 'owner delivery' });
  const [messageId] = f.state.posts;
  assert.ok(messageId);
  await f.restart();
  const index = f.index();
  assert.equal(index.state.inputs.length, 1);
  const entry = index.state.inputs[0];
  assert.equal(entry.history.at(-1).status, 'admitted');
  for (const id of ['msg_other', messageId]) {
    f.state.emit('turn-started', { turnId: messageId });
    f.state.emit('input-delivered', { messageId: id });
    f.state.emit('turn-completed', { turnId: messageId, outcome: 'ok' });
  }
  assert.equal(index.select(index.state.rows[0]).has(entry.seq), false);
  assert.equal(index.select(index.state.rows[1]).get(entry.seq).link, 'confirmed');
  assert.deepEqual(f.state.posts, [messageId]);
  assert.deepEqual(f.state.lookups, [messageId]);
});

test('foreign OpenCode ACK is never a receipt and the unresolved batch blocks redelivery', async t => {
  const f = await fixture(t, 'wrong');
  const note = f.post();
  await f.check();
  await f.check();
  await f.restart();
  assert.equal(f.live().state, 'failed');
  assert.equal(f.mark(note), undefined);
  assert.equal(f.state.posts.length, 1);
  assert.ok(f.state.binding().chatInput);
});

test('OpenCode refusal keeps the same input ID on controlled retry, with one mark', async t => {
  const f = await fixture(t, 'rejected');
  const note = f.post();
  await f.check();
  assert.equal(f.mark(note), undefined);
  assert.equal(f.state.binding().chatInput.rejected, true);
  f.state.mode = 'ok';
  f.live().heldDelivery.retryBlocked = false;
  await f.check();
  assert.equal(f.mark(note)?.by, 'inline');
  assert.deepEqual(f.state.posts, [f.state.posts[0], f.state.posts[0]]);
  assert.equal(f.state.binding().chatInput, undefined);
});

for (const retried of [false,true]) test('OpenCode retains a preflight refusal on restart, prior rejection: '+retried,async t=>{
  const f=await fixture(t,'rejected');
  const status=async(manager,id)=>(await manager.delivery(f.id)).messages.find(row=>row.id===id).recipients[0];
  const refuse=async()=>({status:'rejected',error:'preflight failed',retryable:false});
  const original=f.live().session.sendTracked;
  f.live().session.sendTracked=retried ? (text,files,options)=>{
    options.trace.attempt('turn');
    return options.handoff(()=>original(text,files,options));
  } : refuse;
  const note=f.post();
  await f.check();
  if (retried) {
    f.live().session.sendTracked=refuse;
    f.manager.retryDelivery(f.id,(await status(f.manager,note.id)).retry);
    await f.live().deliveryTask;
  }
  const prior=f.state.binding().chatInput;
  const stale=(await status(f.manager,note.id)).retry;
  assert.ok(stale?.key && prior.rejected);
  const posts=f.state.posts.slice();
  f.state.mode='ok';
  const current=await f.restart();
  const row=await status(current,note.id);
  assert.equal(row.reason,'rejected');
  assert.ok(row.retry?.key);
  assert.throws(()=>current.retryDelivery(f.id,stale),{code:'conflict'});
  const next=f.post();
  await f.check();
  assert.deepEqual(f.state.posts,posts);
  assert.equal(f.mark(note),undefined);
  assert.deepEqual(f.state.lookups,[]);
  current.retryDelivery(f.id,row.retry);
  await f.live().deliveryTask;
  assert.deepEqual(f.state.posts,[...posts,prior.inputId]);
  assert.equal(f.mark(note)?.by,'inline');
  assert.equal(f.mark(next),undefined);
});

test('OpenCode restores a refused grant on restart without posting or looking up an unknown input',async t=>{
  const f=await fixture(t,'rejected');
  const original=f.live().session.sendTracked;
  f.live().session.sendTracked=(text,files,options)=>{
    options.trace.attempt('turn');
    return options.handoff(()=>original(text,files,options));
  };
  f.manager.chatRuntime(f.id).link.refused=async()=>{throw Object.assign(Error('busy'),{kind:'busy'});};
  const note=f.post();
  await f.check();
  const previous=f.state.binding().chatInput;
  assert.ok(previous.rejected);
  f.state.mode='ok';
  const current=await f.restart();
  const row=(await current.delivery(f.id)).messages.find(m=>m.id===note.id).recipients[0];
  assert.equal(row.reason,'rejected');
  assert.deepEqual(f.state.lookups,[]);
  assert.deepEqual(f.state.posts,[previous.inputId]);
  assert.deepEqual(current.retryDelivery(f.id,row.retry),{queued:true});
  await f.live().deliveryTask;
  assert.equal(f.mark(note).by,'inline');
  assert.deepEqual(f.state.posts,[previous.inputId,previous.inputId]);
  assert.equal(f.state.binding().chatInput,undefined);
});

test('storage retry after a valid OpenCode ACK only retries the original mark', async t => {
  const f = await fixture(t, 'ok');
  const link = f.manager.chatRuntime(f.id).link;
  const deliver = link.delivered.bind(link);
  const tokens = [];
  link.delivered = async (agent, batch) => {
    tokens.push(batch.token);
    if (tokens.length === 1) throw new Error('test mark unavailable');
    return deliver(agent, batch);
  };
  const note = f.post();
  await f.check();
  assert.equal(f.mark(note), undefined);
  assert.ok(f.live().acceptedDelivery);
  const pending = f.state.binding().chatInput;
  await f.manager.retryStorage(f.id);
  await f.live().deliveryTask;
  assert.equal(f.mark(note)?.by, 'inline');
  assert.deepEqual(tokens, [pending.token, pending.token]);
  assert.deepEqual(f.state.posts, [pending.inputId]);
  assert.equal(f.state.binding().chatInput, undefined);
});

test('OpenCode busy input is queued and a completed turn records normalized cost once', async t => {
  const f = await fixture(t, 'ok');
  f.state.emit('turn-started', { turnId: 'one' });
  assert.equal(f.manager.sendInput(f.id, 'a', { text: 'next', whenBusy: 'steer' }).queued, true);
  assert.equal(f.state.owner, undefined);
  f.state.emit('turn-completed', { turnId: 'one', outcome: 'ok', model: 'p/m', costUsd: 0.013,
    costSource: 'reported', usage: { input: 12, cached: 5, output: 8, reasoning: 1 } });
  await Promise.resolve(); // drainInput dispatches in a microtask
  assert.match(f.state.owner, /next/);
  const page = f.manager.tokenHistory(f.id, 'a');
  assert.equal(page.rows[0].model, 'p/m');
  assert.equal(page.costs[0].amount, 0.013);
});
