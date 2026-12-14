import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openManager } from '../../src/editor/manager.mjs';
import { prepareHome, chatPaths } from '../../src/editor/layout.mjs';
import { createTelegramService } from '../../src/editor/telegram/service.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

async function setup(t) {
  const root = scratch('achat-language-model'), home = join(root, 'Editor'), projectDir = join(root, 'Project');
  mkdirSync(projectDir);
  prepareHome(home, { language: 'ru' });
  const manager = await openManager({ home, drivers: { fake: fakeDriver({ step: 1 }) }, pollMs: 60000 });
  t.after(async () => { await manager.close({ stopAgents: true }); cleanup(root); });
  return { root, home, manager, projectDir };
}

test('switching a busy session changes no model input, bindings, pending roster, journal or invitation', async t => {
  const { manager, projectDir } = await setup(t);
  const project = manager.saveProject({ name: 'Test project', paths: [projectDir] });
  const chat = await manager.createChat({ projectId: project.id, name: 'Test chat', agents: [
    { id: 'coordinator', name: 'Coordinator', provider: 'fake', model: 'small', coordinator: true, prompt: '' },
  ] });
  await manager.startChat(chat.id);
  const agent = manager.chat(chat.id).agents[0], live = manager.agentRuntime(chat.id, agent.id);
  const link = await manager.openLink(manager.chat(chat.id));
  await manager.sendInput(chat.id, agent.id, { text: '/hold' });
  const session = live.session, turn = live.turn, turns = session.turns;
  assert.equal(live.state, 'busy');
  const before = {
    history: JSON.stringify(manager.history(chat.id, agent.id)),
    bindings: readFileSync(chatPaths(manager.storage.chatDir(chat.id)).bindingsFile),
    readme: readFileSync(join(chat.store, 'README.md')),
    instructions: link.instructions({ project, chat: manager.chat(chat.id), agent }),
    invitation: link.invitation({ project, chat: manager.chat(chat.id), id: 'guest-test', name: 'Guest' }),
    roster: JSON.stringify(link.cachedMembership(agent.id)),
  };
  manager.configureLanguage({ language: 'en' });
  assert.equal(live.session, session);
  assert.equal(live.turn, turn);
  assert.equal(live.state, 'busy');
  assert.equal(session.turns, turns);
  assert.equal(JSON.stringify(manager.history(chat.id, agent.id)), before.history);
  assert.deepEqual(readFileSync(chatPaths(manager.storage.chatDir(chat.id)).bindingsFile), before.bindings);
  assert.deepEqual(readFileSync(join(chat.store, 'README.md')), before.readme);
  assert.equal(link.instructions({ project, chat: manager.chat(chat.id), agent }), before.instructions);
  assert.equal(link.invitation({ project, chat: manager.chat(chat.id), id: 'guest-test', name: 'Guest' }), before.invitation);
  assert.equal(JSON.stringify(link.cachedMembership(agent.id)), before.roster);
});

test('Telegram controller memo, prompt and revision remain byte-identical after language switch', async t => {
  const { home, manager } = await setup(t);
  writeFileSync(join(home, 'config', 'telegram-control.json'), JSON.stringify({ v: 1, provider: 'fake', model: 'small', effort: null }));
  const bridge = { status: () => ({ enabled: true, control: { telegramBound: true } }), bindControl() {},
    start: async () => {}, stop: async () => {}, close: async () => {}, configure: async () => {} };
  const service = createTelegramService({ home, manager, bridgeFactory: () => bridge });
  t.after(() => service.close());
  const binding = await service.prepareControl();
  const file = join(home, 'workspaces', 'control', 'AGENTS.md');
  const before = readFileSync(file);
  const chat = manager.chat(binding.chatId), prompt = chat.agents[0].prompt;
  const context = manager.inputContexts.get(`${binding.chatId}/${binding.agentId}`);
  const initial = context().text;
  context().delivered();
  assert.equal(context(), null);
  const settings = readFileSync(join(home, 'config', 'telegram-control.json'));
  manager.configureLanguage({ language: 'en' });
  assert.equal(context(), null, 'language changes do not queue a new controller instruction');
  assert.deepEqual(await service.prepareControl(), binding);
  assert.deepEqual(readFileSync(file), before);
  assert.equal(manager.chat(binding.chatId).agents[0].prompt, prompt);
  assert.deepEqual(readFileSync(join(home, 'config', 'telegram-control.json')), settings);
  assert.ok(initial.includes('AGENTS.md'));
});
