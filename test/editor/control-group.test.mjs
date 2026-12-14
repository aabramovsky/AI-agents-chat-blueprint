import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { createCommands } from '../../src/editor/commands.mjs';
import { createTelegramService } from '../../src/editor/telegram/service.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

async function fixture(t) {
  const root = scratch('control-group'), home = join(root, 'Editor'), work = join(root, 'work');
  mkdirSync(work);
  let manager;
  const open = async () => manager = await openManager({ home, drivers: { fake: fakeDriver({ step: 1 }), other: { ...fakeDriver({ step: 1 }), id: 'other' } } });
  await open();
  t.after(async () => { await manager.close({ stopAgents: true }); cleanup(root); });
  const spec = (source = 'telegram', extra = {}) => ({ source, name: source + ' Control', paths: [work], agentId: 'controller',
    agent: { id: 'controller', name: 'Controller', provider: 'fake', model: 'small', coordinator: true, prompt: '' }, ...extra });
  return { root, home, work, manager, open, spec };
}
const conflict = error => error.code === 'conflict';
async function until(check) { for (let n = 0; n < 500; n++) { if (check()) return; await new Promise(r => setTimeout(r, 20)); } throw new Error('timeout'); }

test('sources share one service project; ordinary operations cannot create, delete or change its membership', async t => {
  const f = await fixture(t), m = f.manager;
  const [tg, again, discord] = await Promise.all([m.ensureControlChat(f.spec()), m.ensureControlChat(f.spec()), m.ensureControlChat(f.spec('discord'))]);
  assert.equal(tg.id, again.id); assert.equal(tg.projectId, discord.projectId);
  assert.equal(m.snapshot().projects.length, 1); assert.equal(m.snapshot().chats.length, 2);
  assert.equal(m.project(tg.projectId).kind, 'control');
  assert.throws(() => m.saveProject({ id: tg.projectId, name: 'Hijacked', paths: [f.work] }), conflict);
  assert.throws(() => m.deleteProject(tg.projectId), conflict);
  const commands = createCommands({ manager: m });
  await assert.rejects(commands.execute({ operation: 'chat.create', args: { projectId: tg.projectId, name: 'Manual', agents: [f.spec().agent], control: { source: 'slack' } } }), conflict);
  await assert.rejects(commands.execute({ operation: 'chat.remove', args: { chatId: tg.id } }), conflict);
  assert.throws(() => m.updateChat(tg.id, { agents: [{ ...f.spec().agent, id: 'replacement' }] }), conflict);
  assert.throws(() => m.addAgent(tg.id, { ...f.spec().agent, id: 'extra' }), conflict);
  await assert.rejects(m.inviteGuest(tg.id, { name: 'guest' }), conflict);
  await m.updateChat(tg.id, { agents: [{ ...f.spec().agent, model: 'large', effort: 'high', permissions: 'ask' }] });
  assert.equal(m.chat(tg.id).agents[0].model, 'large');
  m.setControlSource('telegram', true);
  assert.equal(m.viewChat(m.chat(tg.id)).controlConnected, true);
  assert.equal(m.viewChat(m.chat(discord.id)).controlConnected, false);
  await m.close({ stopAgents: true });
  const reopened = await f.open();
  assert.equal(reopened.project(tg.projectId).kind, 'control');
  assert.equal(reopened.chat(tg.id).control.source, 'telegram');
  assert.throws(() => reopened.deleteChat(tg.id), conflict);
  const ordinary = reopened.saveProject({ name: 'Ordinary', paths: [f.work], kind: 'control' });
  assert.equal(ordinary.kind, undefined);
  const manual = await reopened.createChat({ projectId: ordinary.id, name: 'Manual', agents: [f.spec().agent], control: { source: 'slack' } });
  assert.equal(manual.control, undefined);
});

test('legacy binding is adopted in place, keeps native session and settings, and preserves preexisting work chats', async t => {
  const f = await fixture(t), m = f.manager;
  const project = m.saveProject({ name: 'Renamed legacy group', paths: [f.work] });
  const old = await m.createChat({ projectId: project.id, name: 'Old control', agents: [f.spec().agent] });
  const work = await m.createChat({ projectId: project.id, name: 'valuable work', agents: [f.spec().agent] });
  await m.startChat(old.id); await m.stopChat(old.id);
  const session = m.chat(old.id).agents[0].session.id;
  const migrated = await m.ensureControlChat(f.spec('telegram', { projectId: project.id, chatId: old.id }));
  assert.equal(migrated.id, old.id); assert.equal(migrated.store, old.store); assert.equal(migrated.agents[0].session.id, session);
  assert.equal(m.chat(work.id).control, undefined); assert.equal(m.chat(work.id).projectId, project.id);
  const other = m.saveProject({ name: 'Mixed', paths: [f.work] });
  const a = await m.createChat({ projectId: other.id, name: 'candidate', agents: [f.spec().agent] });
  await m.createChat({ projectId: other.id, name: 'valuable work', agents: [f.spec().agent] });
  await assert.rejects(m.ensureControlChat(f.spec('slack', { chatId: a.id })), /другом проекте/);
  assert.equal(m.project(other.id).kind, undefined); assert.equal(m.chat(a.id).control, undefined);
});

test('direct model selection preserves the role and recovers a changed provider without a GUI', async t => {
  const f = await fixture(t), m = f.manager;
  m.configureLanguage({ language: 'ru' });
  writeFileSync(join(f.home, 'config/telegram-control.json'), JSON.stringify({ v: 1, provider: 'fake', model: 'small' }));
  let callbacks;
  const state = { enabled: true, control: { telegramBound: true } };
  const bridge = { status: () => state, bindControl: b => Object.assign(state.control, b), close: async () => {} };
  const service = createTelegramService({ ...f, bridgeFactory: options => { callbacks = options; return bridge; } });
  t.after(() => service.close());
  const origin = { source: 'telegram', place: 'control', directCommand: true };
  const model = args => callbacks.onCommand({ name: 'model', args }, origin);
  assert.match((await model('')).text, /fake large/);
  const chat = m.chat(service.status().controlAgent.chatId), original = { ...chat.agents[0] };
  await assert.rejects(model('fake nonexistent'), /Неизвестная модель/);
  assert.equal(m.viewChat(chat).state, 'stopped');
  await callbacks.onControl('hello', origin);
  const session = chat.agents[0].session.id;
  await until(() => m.viewChat(chat).agents[0].state === 'idle');
  await callbacks.onControl('/crash', origin);
  await until(() => m.viewChat(chat).agents[0].state === 'failed');
  await callbacks.onControl('new request after crash', origin);
  assert.equal(chat.agents[0].session.id, session);
  await model('fake large high');
  assert.equal(chat.agents[0].session.id, session);
  assert.equal(chat.agents[0].name, original.name); assert.equal(chat.agents[0].prompt, original.prompt);
  assert.equal(chat.agents[0].effort, 'high');
  assert.equal(original.defaultName, true); assert.equal(chat.agents[0].defaultName, true); // A model change is no rename.
  assert.match((await model('other large low')).text, /новая сессия/);
  assert.notEqual(chat.agents[0].session.id, session);
  assert.equal(chat.agents[0].provider, 'other'); assert.equal(chat.agents[0].prompt, original.prompt);
  assert.equal(chat.agents[0].defaultName, true);
  assert.ok(['idle', 'busy'].includes(m.viewChat(chat).agents[0].state));
  await assert.rejects(callbacks.onCommand({ name: 'model', args: 'fake small' }, { ...origin, place: 'topic' }), /только в управляющем/);
  const commands = createCommands({ manager: m });
  await m.stopChat(chat.id);
  await m.updateChat(chat.id, { agents: [{ ...chat.agents[0], provider: 'fake', model: 'small' }] });
  await m.startChat(chat.id);
  assert.equal(m.viewChat(chat).agents[0].state, 'needs-recovery');
  await commands.execute({ operation: 'agent.recover', args: { chatId: chat.id, agentId: original.id } });
  assert.ok(['idle', 'busy'].includes(m.viewChat(chat).agents[0].state));
});

test('missing control can be recreated after reload; corrupted descriptors never silently create a replacement', async t => {
  const f = await fixture(t), m = f.manager;
  const old = await m.ensureControlChat(f.spec());
  const dir = m.storage.chatDir(old.id);
  await m.close({ stopAgents: true });
  // Delete only this test-created chat, then reopen the real storage catalog.
  rmSync(dir, { recursive: true });
  const second = await f.open();
  const replacement = await second.ensureControlChat(f.spec('telegram', { projectId: old.projectId, chatId: old.id }));
  assert.notEqual(replacement.id, old.id); assert.equal(replacement.projectId, old.projectId);
  const file = join(second.storage.chatDir(replacement.id), 'chat.json');
  await second.close({ stopAgents: true });
  writeFileSync(file, '{broken');
  const third = await f.open();
  await assert.rejects(third.ensureControlChat(f.spec('telegram', { projectId: old.projectId, chatId: replacement.id })), /непрочитанные папки/);
  assert.equal(third.snapshot().chats.length, 0); assert.equal(readFileSync(file, 'utf8'), '{broken');
});

test('a missing data root keeps the old controller; a deleted sole service project is replaced under a healthy root', async t => {
  const f = await fixture(t), m = f.manager;
  const old = await m.ensureControlChat(f.spec()), binding = { chatId: old.id, projectId: old.projectId };
  const away = f.home + '-away';
  renameSync(f.home, away);
  try { await assert.rejects(m.ensureControlChat(f.spec('telegram', binding)), /Каталог данных недоступен/); }
  finally { renameSync(away, f.home); }
  assert.equal((await m.ensureControlChat(f.spec('telegram', binding))).id, old.id);
  await m.close({ stopAgents: true });
  const reopened = await f.open();
  assert.equal((await reopened.ensureControlChat(f.spec('telegram', binding))).id, old.id);
  rmSync(reopened.project(old.projectId).dir, { recursive: true });
  const made = await reopened.ensureControlChat(f.spec('telegram', binding));
  assert.notEqual(made.id, old.id); assert.notEqual(made.projectId, old.projectId);
});

test('a remnant without its descriptor is kept and does not block a replacement after reload', async t => {
  const f = await fixture(t), m = f.manager;
  const old = await m.ensureControlChat(f.spec()), dir = m.storage.chatDir(old.id);
  await m.close({ stopAgents: true });
  rmSync(join(dir, 'chat.json'));
  const reopened = await f.open();
  const made = await reopened.ensureControlChat(f.spec('telegram', { chatId: old.id, projectId: old.projectId }));
  assert.notEqual(made.id, old.id);
  assert.ok(existsSync(join(dir, 'conversation')));
  assert.equal(existsSync(join(dir, 'chat.json')), false);
});

test('connecting a source prepares its controller without starting a model; model failure leaves direct commands usable', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.home, 'config/telegram-control.json'), JSON.stringify({ v: 1, provider: 'fake', model: 'small' }));
  let callbacks, state = { enabled: false, control: { telegramBound: false } };
  const bridge = { status: () => state, bindControl: b => { state.control = { ...state.control, ...b }; callbacks.onStatus(state); }, close: async () => {} };
  const service = createTelegramService({ ...f, bridgeFactory: options => { callbacks = options; return bridge; } });
  t.after(() => service.close());
  await assert.rejects(service.prepareControl(), /Сначала включите/);
  assert.equal(f.manager.snapshot().projects.length, 0);
  state = { enabled: true, control: { telegramBound: true } }; callbacks.onStatus(state);
  const binding = await service.prepareControl();
  assert.equal(f.manager.snapshot().chats.length, 1);
  assert.equal(f.manager.viewChat(f.manager.chat(binding.chatId)).agents[0].state, 'stopped');
  f.manager.startChat = async () => { throw new Error('quota exceeded'); };
  await assert.rejects(callbacks.onControl('work', {}), /quota exceeded.*\/status/);
  assert.match((await callbacks.onCommand({ name: 'status' }, {})).text, /Telegram Control/);
  state.enabled = false; callbacks.onStatus(state);
  assert.equal(f.manager.snapshot().chats[0].controlConnected, false);
  assert.equal(f.manager.snapshot().chats.length, 1);
});

test('disabling a source stops its controller, preserves the native session, and enabling waits for the stop', async t => {
  const f = await fixture(t), m = f.manager;
  writeFileSync(join(f.home, 'config/telegram-control.json'), JSON.stringify({ v: 1, provider: 'fake', model: 'small' }));
  let callbacks;
  const state = { enabled: true, control: { telegramBound: true } };
  const bridge = { status: () => state, bindControl: b => { Object.assign(state.control, b); callbacks.onStatus(state); }, close: async () => {} };
  const service = createTelegramService({ ...f, bridgeFactory: options => { callbacks = options; return bridge; } });
  t.after(() => service.close());
  callbacks.onStatus(state);
  const pendingInput = callbacks.onControl('arrived while disconnecting', { place: 'control' });
  state.enabled = false; callbacks.onStatus(state);
  await pendingInput;
  const prepared = m.chat(service.status().controlAgent.chatId);
  await until(() => m.viewChat(prepared).state === 'stopped');
  assert.equal(prepared.agents[0].session, null, 'disabled source must not open a hidden native session');
  state.enabled = true; callbacks.onStatus(state);
  await callbacks.onControl('hello', { place: 'control' });
  const chat = m.chat(service.status().controlAgent.chatId), session = chat.agents[0].session.id;
  state.enabled = false; callbacks.onStatus(state);
  await until(() => m.viewChat(chat).state === 'stopped');
  assert.equal(m.viewChat(chat).controlConnected, false);
  state.enabled = true; callbacks.onStatus(state);
  await callbacks.onControl('back', { place: 'control' });
  assert.equal(chat.agents[0].session.id, session);
  // Disconnect while a direct model change is awaiting Manager work: no deadlock
  // and no invisible model left running after the change completes.
  const change = callbacks.onCommand({ name: 'model', args: 'fake large high' }, { place: 'control' });
  state.enabled = false; callbacks.onStatus(state);
  await change;
  await until(() => m.viewChat(chat).state === 'stopped');
  assert.equal(chat.agents[0].model, 'large');
  assert.equal(m.viewChat(chat).controlConnected, false);
});
