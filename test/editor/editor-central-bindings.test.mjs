import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { resumeProblem, sessionBinding } from '../../src/editor/session-binding.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

test('native bindings preserve context for extra roots but reject a different project, path or participant', t => {
  const root = scratch('binding'); t.after(() => cleanup(root));
  const cwd = path.join(root, 'source'), extra = path.join(root, 'extra');
  mkdirSync(cwd); mkdirSync(extra);
  const chat = { id: 'chat-a' }, project = { id: 'p-a', paths: [cwd] };
  const agent = { id: 'alice', provider: 'fake', generation: 'generation-one' };
  agent.session = sessionBinding({ chat, project, agent, root, cwd, info: { sessionId: 'native-one', model: 'fake' }, origin: 'new' });
  assert.equal(resumeProblem(chat, project, agent, root), null);
  assert.equal(resumeProblem(chat, { ...project, paths: [cwd, extra] }, agent, root), null);
  assert.equal(resumeProblem(chat, { ...project, paths: [extra, cwd] }, agent, root), null);
  assert.match(resumeProblem(chat, project, { ...agent, paths: [extra, cwd] }, root), /Рабочая папка/);
  assert.match(resumeProblem(chat, { ...project, paths: [extra] }, agent, root), /Рабочая папка/);
  assert.match(resumeProblem(chat, { ...project, id: 'p-b' }, agent, root), /другой проект/);
  assert.match(resumeProblem(chat, project, agent, path.join(root, 'moved')), /перемещена/);
  assert.match(resumeProblem(chat, project, { ...agent, generation: 'generation-two' }, root), /поколению/);
  assert.match(resumeProblem(chat, project, { ...agent, provider: 'codex' }, root), /провайдер/);
  assert.match(resumeProblem({ id: 'chat-b' }, project, agent, root), /другому чату/);
});

test('explicit recovery keeps one previous binding without growing an unbounded chain', () => {
  const args = { chat: { id: 'chat-a' }, project: { id: 'p', paths: [process.cwd()] },
    agent: { id: 'alice', provider: 'fake', generation: 'g' }, root: process.cwd(), cwd: process.cwd(),
    info: { sessionId: 'third', model: 'fake' }, origin: 'recovered',
    previous: { id: 'second', startedAt: 'yesterday', previous: { id: 'first' } } };
  const binding = sessionBinding(args);
  assert.equal(binding.previous.id, 'second'); assert.equal(binding.previous.previous, undefined);
  const resumed = sessionBinding({ ...args, origin: 'resumed', previous: binding });
  assert.deepEqual(resumed.previous, binding.previous);
  assert.equal(resumed.startedAt, binding.startedAt);
});
