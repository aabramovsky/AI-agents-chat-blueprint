import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Journal } from '../../src/editor/storage.mjs';
import { CodexTurnUsage, claudeUsage, codexWindow, windowSample } from '../../src/editor/token-usage.mjs';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const usage = { input: 120, cached: 95, output: 12, reasoning: 3 };
const turn = { turnId: 't1', outcome: 'ok', usage };

test('token history: older than both caches, one durable event per turn, stable page after append and restart', t => {
  const root = scratch('usage');
  t.after(() => cleanup(root));
  const file = path.join(root, 'journal.ndjson');
  const journal = new Journal(file, { cache: 3 });
  journal.append('turn-completed', { turnId: 'legacy', outcome: 'ok' });
  journal.append('text', { text: 'private', usage });
  journal.append('turn-completed', { ...turn, usage: { ...usage, cached: 999 } });
  for (let i = 0; i < 204; i++) journal.append('turn-completed', turn);
  const page = journal.tokens.page();
  assert.equal(page.rows.length, 100);
  assert.equal(page.rows[0].number, 206);
  assert.equal(page.before, 104);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 207);
  const intact = readFileSync(file);
  appendFileSync(file, '{"seq":208,"type":"turn-com');
  const damaged = new Journal(file, { cache: 2 });
  assert.deepEqual(damaged.tokens.page(), page);
  assert.throws(() => damaged.append('turn-completed', turn), { code: 'storage-unavailable' });
  writeFileSync(file, intact);
  const again = new Journal(file, { cache: 2 });
  assert.deepEqual(again.tokens.page(), page);
  again.load = () => assert.fail('no full journal reads');
  again.append('turn-completed', { ...turn, outcome: 'interrupted' });
  const next = again.tokens.page(page.before);
  assert.equal(next.rows[0].number, 106);
  assert.equal(again.tokens.page(next.before).before, null);
  assert.deepEqual(again.tokens.summary(), { turns: 207, measured: 205, input: 24600, cached: 19475, output: 2460 });
});

test('token history: agents and chats have separate totals even with identical native turn IDs', async t => {
  const root = scratch('token-agent');
  t.after(() => cleanup(root));
  const work = path.join(root, 'work');
  mkdirSync(work);
  const options = { home: path.join(root, 'editor'), language: 'ru', drivers: { fake: fakeDriver() } };
  const manager = await openManager(options);
  t.after(() => manager.close({ stopAgents: true }));
  const project = manager.saveProject({ name: 'P', paths: [work] });
  const create = name => manager.createChat({ projectId: project.id, name,
    agents: ['lead', 'worker'].map(id => ({ id, name: id, provider: 'fake', model: 'small' })) });
  const a = await create('A'), b = await create('B');
  manager.record(a.id, 'lead', 'turn-completed', { ...turn, contextWindow: { used: 123, limit: 1000 } });
  manager.record(a.id, 'worker', 'turn-completed', { ...turn, usage: { ...usage, input: 250 } });
  manager.record(b.id, 'lead', 'turn-completed', { ...turn, usage: { ...usage, input: 500 } });
  assert.equal(manager.tokenHistory(a.id, 'worker').input, 250);
  assert.equal(manager.tokenHistory(b.id, 'lead').input, 500);
  assert.equal(manager.tokenHistory(b.id, 'worker').measured, 0);
  assert.throws(() => manager.tokenHistory(a.id, 'unknown'), { code: 'not-found' });
  const before = manager.tokenHistory(a.id, 'lead');
  assert.equal(before.input, 120);
  await manager.close();
  const restored = await openManager(options);
  t.after(() => restored.close());
  restored.history(a.id, 'lead', { tail: 200 });
  const agent = restored.snapshot().chats.find(c => c.id === a.id).agents.find(x => x.id === 'lead');
  assert.equal(agent.tokenUsage.input, 120);
  assert.deepEqual(agent.tokenUsage.contextWindow, { used: 123, limit: 1000 });
  assert.deepEqual(restored.tokenHistory(a.id, 'lead'), before);
  restored.record(a.id, 'lead', 'session', { origin: 'recovered' });
  const fresh = restored.snapshot().chats.find(c => c.id === a.id).agents.find(x => x.id === 'lead');
  assert.equal(fresh.tokenUsage.contextWindow, undefined);
  assert.equal(fresh.tokenUsage.input, 120);
});

test('context: last call, not accumulated usage; absent limits remain unknown', () => {
  const total = { totalTokens: 900000 };
  assert.deepEqual(codexWindow({ total, last: { totalTokens: 35000 }, modelContextWindow: 200000 }),
    { used: 35000, limit: 200000 });
  assert.deepEqual(codexWindow({ total, last: { totalTokens: 2500 } }), { used: 2500, limit: null });
  assert.equal(codexWindow({ total }), null);
  assert.equal(windowSample(-1, 1000), null);
  assert.deepEqual(windowSample(99, 0), { used: 99, limit: null });
});

test('context: only live turn updates the panel; one final sample survives without extra journal events', async t => {
  const root = scratch('context-live');
  t.after(() => cleanup(root));
  const work = path.join(root, 'work');
  mkdirSync(work);
  const manager = await openManager({ home: path.join(root, 'editor'), drivers: { fake: fakeDriver() } });
  t.after(() => manager.close({ stopAgents: true }));
  const project = manager.saveProject({ name: 'P', paths: [work] });
  const view = await manager.createChat({ projectId: project.id, name: 'A',
    agents: ['lead', 'worker'].map(id => ({ id, name: id, provider: 'fake', model: 'small' })) });
  await manager.startChat(view.id);
  const chat = manager.chat(view.id), agent = chat.agents[0], live = manager.agentRuntime(view.id, agent.id);
  const emit = (type, data) => manager.onDriver(chat, agent, live.session, type, { turnId: 't1', ...data });
  const read = i => manager.snapshot().chats[0].agents[i].tokenUsage?.contextWindow;
  emit('turn-started');
  const last = manager.history(view.id, agent.id).last;
  emit('context-window', { contextWindow: { used: 950, limit: 1000 } });
  emit('context-window', { turnId: 'old', contextWindow: { used: 1, limit: 1000 } });
  assert.equal(read(0).used, 950);
  assert.equal(read(1), undefined);
  emit('context-window', { contextWindow: null });
  assert.equal(read(0), null);
  emit('context-window', { contextWindow: { used: 100, limit: 1000 } });
  assert.equal(manager.history(view.id, agent.id).last, last);
  emit('turn-completed', turn);
  assert.equal(read(0).used, 100);
  assert.equal(manager.tokenHistory(view.id, agent.id).input, 120);
  live.configuredModel = { model: 'large' };
  assert.equal(read(0), undefined);
});

test('invalid, missing or decreasing provider samples are not reported as a zero turn', () => {
  const tally = new CodexTurnUsage();
  assert.equal(tally.result(), null);
  const part = inputTokens => ({ inputTokens, cachedInputTokens: 0, outputTokens: 3 });
  tally.observe({ total: part(30), last: part(20) });
  tally.observe({ total: part(29), last: part(19) });
  assert.equal(tally.result(), null);
  assert.equal(claudeUsage({ input_tokens: -1, output_tokens: 0 }), null);
  assert.equal(claudeUsage({ input_tokens: 3, output_tokens: 1, cache_read_input_tokens: '2' }), null);
  assert.equal(claudeUsage(), null);
});
