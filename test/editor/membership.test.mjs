import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { unlinkSync } from 'node:fs';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { openChat, join, leave, send, who } from '../../src/core/chat.mjs';
import { connect } from '../../src/adapters/cli.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) { const end = Date.now() + 60000; while (Date.now() < end) { if (check()) return; await sleep(25); } throw Error('condition timed out'); }
const member = (id, prompt = '') => ({ id, name: id, provider: 'fake', model: 'small', prompt });
async function setup(t, driver = fakeDriver({ step: 1 })) {
  const root = scratch('live-team');
  const manager = await openManager({ home: path.join(root, 'data'), drivers: { fake: driver }, pollMs: 40 });
  t.after(async () => { await manager.close({ stopAgents: true }); cleanup(root); });
  const project = manager.saveProject({ name: 'Project', paths: [root] });
  const chat = await manager.createChat({ projectId: project.id, name: 'Chat', agents: [member('lead')] });
  const log = id => manager.history(chat.id, id).events;
  const live = id => manager.agentRuntime(chat.id, id);
  return { manager, project, chat, root, log, live, ctx: openChat(chat.store) };
}

test('live addition preserves the active turn, starts only the newcomer, and sends roster changes with real input', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  await m.addAgent(chat.id, member('before'));
  assert.equal(x.live('before').session, null);
  await m.startChat(chat.id);
  await m.sendInput(chat.id, 'lead', { text: '/hold' });
  const lead = x.live('lead').session, turn = x.live('lead').turn, before = x.live('before').session;
  const added = await m.addAgent(chat.id, member('later', 'Introduce yourself'));
  assert.equal(added.agents.length, 3);
  await until(() => x.live('later').state === 'idle');
  assert.equal(x.live('lead').session, lead); assert.equal(x.live('lead').turn, turn);
  assert.equal(x.live('before').session, before);
  assert.equal(x.log('lead').filter(e => e.type === 'input').length, 1, 'a role card does not start a turn');
  assert.equal(x.log('before').filter(e => e.type === 'input').length, 0);
  const initial = x.log('later').filter(e => e.type === 'input');
  assert.equal(initial.length, 1); assert.equal(initial[0].data.text, 'Introduce yourself');
  await m.sendInput(chat.id, 'lead', { text: 'Continue' });
  await until(() => x.live('lead').state === 'idle');
  assert.match(x.log('lead').filter(e => e.type === 'input').at(-1).data.membershipContext, /later/);
  await m.stopChat(chat.id); await m.startChat(chat.id);
  assert.equal(x.log('later').filter(e => e.type === 'input' && e.data.source === 'system').length, 1);
});

test('guest connects without project hooks; ordinary info arrives; subscription stop preserves history and permits reconnect by name', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  const invitation = await m.inviteGuest(chat.id, { name: 'Ревьюер' });
  assert.equal(who(x.ctx).length, 0, 'opening instructions joins nobody');
  assert.match(invitation.text, /--guest --inform/);
  await m.startChat(chat.id);
  await connect({ chat: chat.store, as: invitation.id, harness: 'claude', guest: true, inform: true, name: invitation.name, project: x.root }, { env: { CLAUDE_CODE_SESSION_ID: 'outside' } });
  const guests = (await m.guests(chat.id)).guests;
  assert.equal(guests[0].subscription, 'external-wait');
  assert.equal(guests[0].name, 'Ревьюер');
  const context = await m.chatRuntime(chat.id).link.membership('lead');
  assert.ok(context.roster.some(p => p.name === 'Ревьюер' && p.id === invitation.id));
  const note = send(x.ctx, { me: invitation.id, session: 'outside', to: ['lead'], thread: 'hello', type: 'note', body: 'Hello from guest' });
  await until(() => x.log('lead').some(e => e.type === 'input' && e.data.source === 'chat' && e.data.text.includes('Hello from guest')));
  await until(() => x.live('lead').state === 'idle');
  assert.ok(x.ctx.state.participant('lead').read[note.id]);
  await m.stopChat(chat.id);
  assert.equal(x.ctx.state.participant(invitation.id).session.sid, 'outside', 'stopping the team does not own the guest session');
  await m.disconnectGuest(chat.id, invitation.id);
  assert.equal((await m.guests(chat.id)).guests[0].subscription, 'off');
  assert.equal(join(x.ctx, { me: invitation.id, session: 'outside' }).name, 'Ревьюер');
  assert.equal((await m.delivery(chat.id)).messages.some(row => row.id === note.id), true);
  assert.equal(join(x.ctx, { me: 'lead', session: 'outside' }).participant, 'lead');
});

test('failed save is retryable; removing from the launch team preserves history without assigning its old tab to a newcomer', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  const save = m.storage.saveChat.bind(m.storage);
  m.storage.saveChat = () => { throw Error('disk failure'); };
  await assert.rejects(m.addAgent(chat.id, member('fresh')), /disk failure/);
  assert.equal(x.ctx.state.participant('fresh'), null);
  m.storage.saveChat = save;
  await m.addAgent(chat.id, member('fresh'));
  await m.startChat(chat.id);
  await m.stopChat(chat.id);
  const before = x.ctx.store.head();
  await m.updateChat(chat.id, { agents: [member('lead')] });
  assert.equal(x.ctx.store.head(), before);
  assert.ok(who(x.ctx).some(a => a.id === 'fresh'));
  await assert.rejects(m.addAgent(chat.id, member('fresh')), /уже используется/);
  assert.equal(join(x.ctx, { me: 'fresh', session: 'outside' }).participant, 'fresh', 'a former team participant can still return externally');
  assert.ok((await m.guests(chat.id)).guests.some(p => p.id === 'fresh'));
});

test('parallel invitation and live addition do not register anyone before starting', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  m.chatRuntime(chat.id).link = null;
  const [added, invitation, guests] = await Promise.all([
    m.addAgent(chat.id, member('newcomer')), m.inviteGuest(chat.id, { name: 'Саша' }), m.guests(chat.id),
  ]);
  assert.ok(added.agents.some(a => a.id === 'newcomer'));
  assert.match(invitation.id, /^guest-/); assert.deepEqual(guests.guests, []);
  assert.equal(invitation.name, 'Саша'); assert.ok(invitation.text.includes(`--name-base64 ${Buffer.from('Саша').toString('base64')}`));
  assert.equal(x.ctx.state.participant('newcomer'), null);
});

test('stop interrupts a newcomer still waiting for provider readiness and never launches it afterwards', async t => {
  const driver = fakeDriver({ step: 1 }), original = driver.open;
  let closing = false;
  driver.open = (options, emit) => {
    const session = original(options, emit);
    if (options.model === 'delayed') {
      session.ready.catch(() => {});
      let rejectReady;
      session.ready = new Promise((resolve, reject) => { rejectReady = reject; });
      const close = session.close.bind(session);
      session.close = async () => { closing = true; rejectReady(Error('closed during startup')); await close(); };
    }
    return session;
  };
  const x = await setup(t, driver), { manager: m, chat } = x;
  await m.startChat(chat.id);
  await m.addAgent(chat.id, { ...member('slow'), model: 'delayed' });
  assert.equal(x.live('slow').state, 'starting');
  const stopping = m.stopChat(chat.id);
  await assert.rejects(async () => m.addAgent(chat.id, member('too-late')), /запуска или остановки/);
  await stopping;
  assert.equal(closing, true); assert.equal(x.live('slow').session, null);
  assert.equal(x.ctx.state.participant('slow').session, null);
  assert.equal(m.snapshot().chats[0].state, 'stopped');
  assert.equal(x.log('slow').some(e => e.type === 'input'), false);
  assert.equal(x.log('slow').some(e => e.type === 'session' && e.data.state === 'failed'), false);
});

test('owner input is synchronous and keeps steering when the chat helper is unavailable', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  await m.startChat(chat.id);
  m.sendInput(chat.id, 'lead', { text: '/hold' });
  const turn = x.live('lead').turn;
  await m.worker.close();
  const result = m.sendInput(chat.id, 'lead', { text: 'Continue this turn' });
  assert.equal(result.queued, false, 'input is handed over without waiting for the worker');
  assert.equal(x.log('lead').filter(e => e.type === 'input').at(-1).data.delivery, 'steer');
  assert.equal(x.live('lead').turn, turn);
  await until(() => x.live('lead').state === 'idle');
});

test('lost local chat binding resumes the saved provider session without an ownership procedure', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  await m.startChat(chat.id); const native = m.chat(chat.id).agents[0].session.id;
  await m.stopChat(chat.id); unlinkSync(x.ctx.state.participantPath('lead'));
  await m.startChat(chat.id);
  await until(() => x.live('lead').state === 'idle');
  assert.equal(m.chat(chat.id).agents[0].session.id, native);
});

test('an old full-team form cannot silently delete an added participant', async t => {
  const x = await setup(t), { manager: m, chat } = x;
  const revision = m.snapshot().chats[0].teamRevision;
  await m.addAgent(chat.id, member('newer'));
  await assert.rejects(m.updateChat(chat.id, { agents: [member('lead')], teamRevision: revision }), /другом окне/);
  assert.ok(m.chat(chat.id).agents.some(a => a.id === 'newer'));
});
