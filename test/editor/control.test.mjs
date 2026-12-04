import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { createCommands } from '../../src/editor/commands.mjs';
import { createTelegramService } from '../../src/editor/telegram/service.mjs';
import { provisionTelegramGroup } from '../../src/editor/telegram/provisioner.mjs';
import { startServer } from '../../src/editor/server.mjs';
import { controlRequest } from '../../src/editor/control-cli.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

async function fixture(t) {
  const root = scratch('control'), home = path.join(root, 'Editor'), projectDir = path.join(root, 'Project');
  mkdirSync(projectDir, { recursive: true });
  const manager = await openManager({ home, drivers: { fake: fakeDriver({ step: 1 }) }, pollMs: 25 });
  t.after(async () => { await manager.close({ stopAgents: true }); cleanup(root); });
  return { root, home, projectDir, manager };
}
async function until(fn) { for (let i = 0; i < 1000; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 10)); } throw new Error('timeout'); }
const agent = { id: 'coordinator', name: 'Координатор', provider: 'fake', model: 'small', prompt: '', coordinator: true };

test('commands create/start a real Manager chat; mapping requires an explicit operation; origin survives queued input', async t => {
  const f = await fixture(t), mapped = [], cmd = createCommands({ manager: f.manager, telegram: () => ({ mapChat: (...args) => mapped.push(args) }) });
  const { project } = await cmd.execute({ operation: 'project.save', args: { name: 'Проект', paths: [f.projectDir] } });
  const { chat } = await cmd.execute({ operation: 'chat.create', args: { projectId: project.id, name: 'Работа', agents: [agent] } });
  assert.equal(mapped.length, 0);
  await cmd.execute({ operation: 'chat.start', args: { chatId: chat.id } });
  await until(() => f.manager.viewChat(f.manager.chat(chat.id)).agents[0].state === 'idle');
  await cmd.execute({ operation: 'agent.input', args: { chatId: chat.id, agentId: agent.id, text: '/hold' } });
  await until(() => f.manager.viewChat(f.manager.chat(chat.id)).agents[0].state === 'busy');
  const origin = { source: 'telegram', place: 'topic', telegramChatId: -1001234567890, fromId: 1234, messageId: 99, input: 'voice', speechEngine: 'whisper.cpp', speechLanguage: 'ru', speechSeconds: 4.64 };
  const input = await cmd.execute({ operation: 'agent.input', args: { chatId: chat.id, agentId: agent.id, text: 'queued', whenBusy: 'queue' } }, { origin });
  assert.equal(input.queued, true);
  f.manager.sendInput(chat.id, agent.id, { text: 'release' });
  await until(() => f.manager.history(chat.id, agent.id).events.some(e => e.data.inputId === input.inputId));
  const event = f.manager.history(chat.id, agent.id).events.find(e => e.data.inputId === input.inputId);
  assert.equal(event.data.source, 'owner'); assert.equal(event.data.origin.source, 'telegram'); assert.equal(event.data.origin.messageId, '99');
  assert.equal(event.data.origin.place, 'topic'); assert.equal(event.data.origin.fromId, undefined);
  assert.equal(event.data.origin.input, 'voice'); assert.equal(event.data.origin.speechEngine, 'whisper.cpp');
  assert.equal(event.data.origin.speechSeconds, '4.64');
  await cmd.execute({ operation: 'telegram.map', args: { chatId: chat.id, telegramChatId: '-1001234567890' } });
  assert.deepEqual(mapped, [[chat.id, { telegramChatId: -1001234567890 }]]);
  await assert.rejects(cmd.execute({ operation: 'shell', args: { command: 'anything' } }), /Неизвестная/);
});

test('local command boundary rejects absent keys and cross origin; CLI can use a running host', async t => {
  const f = await fixture(t), app = await startServer({ home: f.home, manager: f.manager });
  t.after(() => app.close());
  const denied = await fetch(app.origin + '/control/command', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"operation":"status"}' });
  assert.equal(denied.status, 401);
  const marker = JSON.parse(readFileSync(path.join(f.home, 'run', 'host.json'), 'utf8'));
  const cross = await fetch(app.origin + '/control/command', { method: 'POST', headers: { 'content-type': 'application/json', 'x-editor-control': marker.controlKey, origin: 'https://example.invalid' }, body: '{"operation":"status"}' });
  assert.equal(cross.status, 403);
  assert.deepEqual((await controlRequest(f.home, { operation: 'status' })).chats, []);
  const response = await controlRequest(f.home, { operation: 'project.save', args: { name: 'Remote', paths: [f.projectDir] } });
  assert.equal(response.project.name, 'Remote');
});

test('control is one resumable managed chat; service does not create mappings or expose credentials', async t => {
  const f = await fixture(t);
  writeFileSync(path.join(f.home, 'config', 'telegram-control.json'), JSON.stringify({ v: 1, provider: 'fake', model: 'small', effort: null }));
  let callbacks, bound;
  const fakeBridge = { status: () => ({ enabled: true, control: { telegramBound: true } }), bindControl: item => { bound = item; }, start: async () => {}, stop: async () => {}, close: async () => {}, configure: async () => {} };
  const service = createTelegramService({ ...f, bridgeFactory: options => { callbacks = options; return fakeBridge; } });
  const [a, b] = await Promise.all([service.prepareControl(), service.prepareControl()]);
  assert.deepEqual(a, b); assert.equal(f.manager.snapshot().chats.length, 1); assert.deepEqual(bound, a);
  assert.equal(f.manager.chat(a.chatId).agents[0].name, 'Управляющий агент');
  await callbacks.onControl('hello', { source: 'telegram', fromId: 1234 });
  await until(() => f.manager.history(a.chatId, a.agentId).events.some(e => e.type === 'input' && e.data.text === 'hello'));
  assert.equal(service.status().controlAgent.model, 'small');
  const old = f.manager.chat(a.chatId).agents[0].session.id;
  await f.manager.stopChat(a.chatId); await callbacks.onControl('again', { source: 'telegram', fromId: 1234 });
  assert.equal(f.manager.chat(a.chatId).agents[0].session.id, old);
  // A connection can be invalidated while ensureControl awaits a model start.
  const startChat = f.manager.startChat.bind(f.manager);
  let current = true;
  f.manager.startChat = async (...args) => { const chat = await startChat(...args); current = false; return chat; };
  await callbacks.onControl('cancelled-after-start', {}, { isCurrent: () => current });
  assert.ok(!f.manager.history(a.chatId, a.agentId).events.some(e => e.type === 'input' && e.data.text === 'cancelled-after-start'));
  f.manager.startChat = startChat;
  const status = await callbacks.onCommand({ name: 'status' }, { source: 'telegram' });
  assert.match(status.text, /Telegram Control/);
  assert.equal(f.manager.snapshot().projects[0].paths[0], path.join(f.home, 'workspaces', 'control'));
  // A control chat created earlier keeps its participant name and session when it is ensured again.
  const existing = f.manager.chat(a.chatId), session = existing.agents[0].session.id;
  existing.agents[0].name = 'Прежнее имя · Control'; f.manager.storage.saveChat(a.chatId);
  assert.deepEqual(await service.prepareControl(), a);
  assert.equal(f.manager.chat(a.chatId).agents[0].name, 'Прежнее имя · Control');
  assert.equal(f.manager.chat(a.chatId).agents[0].session.id, session);
  assert.equal(f.manager.snapshot().chats.length, 1);
});

test('broken control settings leave the editor usable and can be repaired by saving settings', async t => {
  const f = await fixture(t);
  writeFileSync(path.join(f.home, 'config', 'telegram-control.json'), '{broken');
  const service = createTelegramService(f);
  t.after(() => service.close());
  const app = await startServer({ home: f.home, manager: f.manager, telegramService: service });
  t.after(() => app.close());
  assert.equal(service.status().state, 'error');
  assert.equal((await service.start()).state, 'error');
  await assert.rejects(service.prepareControl(), /Повреждён/);
  const result = await controlRequest(f.home, { operation: 'project.save', args: { name: 'Still usable', paths: [f.projectDir] } });
  assert.equal(result.project.name, 'Still usable');
  await service.configure({ enabled: false, connectorRoot: '', account: '' });
  assert.notEqual(service.status().state, 'error');
  assert.equal(JSON.parse(readFileSync(path.join(f.home, 'config', 'telegram-control.json'), 'utf8')).v, 1);
});

test('provisioning configuration failures report a definite failure before any helper starts', () => {
  assert.throws(() => provisionTelegramGroup({ connectorRoot: '' }), e => e.definite === true);
});

test('repairing control configuration reuses the durable bridge binding instead of duplicating its chat', async t => {
  const f = await fixture(t);
  const project = f.manager.saveProject({ name: 'Existing controller', paths: [f.projectDir] });
  const chat = await f.manager.createChat({ projectId: project.id, name: 'Keep context', agents: [agent] });
  writeFileSync(path.join(f.home, 'config', 'telegram-control.json'), '{broken');
  const bridge = { status: () => ({ control: { chatId: chat.id, agentId: agent.id } }), configure: async () => {}, bindControl: () => {} };
  const service = createTelegramService({ ...f, bridgeFactory: () => bridge });
  await service.configure({ enabled: false });
  assert.deepEqual(await service.prepareControl(), { chatId: chat.id, agentId: agent.id });
  assert.equal(f.manager.snapshot().chats.length, 1);
  assert.equal(f.manager.snapshot().projects.length, 1);
});

test('owner-authorized controller and direct owner commands can approve and change permissions', async () => {
  const calls = [];
  const manager = { snapshot: () => ({ chats: [{ id: 'chat', agents: [{ id: 'agent', permissions: 'manual' }] }] }),
    resolveApproval: (...args) => calls.push(args), setPermissions: (...args) => calls.push(args), updateChat: (...args) => calls.push(args) };
  const cmd = createCommands({ manager });
  const approval = { operation: 'agent.approval', args: { chatId: 'chat', agentId: 'agent', approvalId: 'ask', decision: 'allow' } };
  const permissions = { operation: 'agent.permissions', args: { chatId: 'chat', agentId: 'agent', permissions: 'full' } };
  await cmd.execute(approval);
  await cmd.execute(permissions);
  assert.equal(calls.length, 2);
  await cmd.execute(approval, { origin: { source: 'telegram', place: 'topic' } });
  await cmd.execute(permissions, { origin: { source: 'gui' } });
  assert.equal(calls.length, 4);
});

test('updated controller instructions arrive once on next real GUI input, survive restart, and do not start a turn on change', async t => {
  const f = await fixture(t);
  writeFileSync(path.join(f.home, 'config', 'telegram-control.json'), JSON.stringify({ v: 1, provider: 'fake', model: 'small' }));
  const bridge = { status: () => ({ enabled: true, control: { telegramBound: true } }), bindControl() {}, configure: async () => {}, close: async () => {} };
  const service = createTelegramService({ ...f, bridgeFactory: () => bridge });
  t.after(() => service.close());
  const binding = await service.prepareControl();
  await f.manager.startChat(binding.chatId);
  await until(() => f.manager.viewChat(f.manager.chat(binding.chatId)).agents[0].state === 'idle');
  const before = f.manager.history(binding.chatId, binding.agentId).events.filter(e => e.type === 'input').length;
  await service.configure({ enabled: false, accessScope: 'personal' });
  assert.equal(f.manager.history(binding.chatId, binding.agentId).events.filter(e => e.type === 'input').length, before);
  f.manager.sendInput(binding.chatId, binding.agentId, { text: 'GUI request' });
  const first = f.manager.history(binding.chatId, binding.agentId).events.find(e => e.data.text === 'GUI request');
  assert.match(first.data.membershipContext, /личная переписка/);
  await until(() => f.manager.viewChat(f.manager.chat(binding.chatId)).agents[0].state === 'idle');
  f.manager.sendInput(binding.chatId, binding.agentId, { text: 'another request' });
  const second = f.manager.history(binding.chatId, binding.agentId).events.find(e => e.data.text === 'another request');
  assert.ok(!second.data.membershipContext?.includes('Инструкции управляющего'));
  const saved = JSON.parse(readFileSync(path.join(f.home, 'config', 'telegram-control.json')));
  assert.match(saved.deliveredInstructionRevision, /personal/);
});

test('HTTP control request cannot forge the GUI origin to elevate Telegram scope', async t => {
  const f = await fixture(t);
  const bridge = { status: () => ({ mappings: [] }), close: async () => {} };
  const service = createTelegramService({ ...f, bridgeFactory: () => bridge });
  const app = await startServer({ home: f.home, manager: f.manager, telegramService: service });
  t.after(() => app.close());
  await assert.rejects(controlRequest(f.home, { operation: 'telegram.access.set', args: { scope: 'personal', origin: { source: 'gui' } }, origin: { source: 'gui' } }), /Расширить доступ/);
  assert.equal(service.status().personal.scope, 'program');
});
