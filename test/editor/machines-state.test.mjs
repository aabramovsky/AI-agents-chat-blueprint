// /api/state carries a compact machines summary: pairs, links and the error, so an ordinary state event updates
// the chat's link button. Operations and their results (catalogs, plans) are not in it, and a failing bridge
// leaves the state of local chats intact.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startServer } from '../../src/editor/server.mjs';

async function host(t, telegramService) {
  const home = mkdtempSync(join(process.env.ACHAT_TEST_TMP || tmpdir(), 'machines-state-'));
  const manager = {
    events: new EventEmitter(),
    snapshot: () => ({ schema: 1, projects: [{ id: 'p', paths: [home] }], chats: [{ id: 'c', projectId: 'p', agents: [] }] }),
    discover: async () => [],
    close: async () => {},
  };
  const server = await startServer({ home, manager, telegramService, folderPicker: async () => null });
  t.after(async () => { await server.close(); rmSync(home, { recursive: true, force: true }); });
  const key = new URLSearchParams(new URL(server.url).hash.slice(1)).get('key');
  const auth = await fetch(server.origin + '/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }) });
  assert.equal(auth.status, 200);
  const cookie = auth.headers.get('set-cookie').split(';')[0];
  return async () => {
    const response = await fetch(server.origin + '/api/state', { headers: { cookie } });
    assert.equal(response.status, 200);
    return response.json();
  };
}

const identity = { version: 1, installationId: '00000000-0000-4000-8000-000000000001', address: 'win', displayName: 'Windows' };
const peers = [{ pairId: '00000000-0000-4000-8000-000000000002', role: 'issuer', state: 'ready', scopes: ['conversations'],
  peer: { installationId: '00000000-0000-4000-8000-000000000003', address: 'mac', displayName: 'Mac' } }];
const links = [{ chatId: 'c', remoteChatId: 'r', pairId: peers[0].pairId, conversationId: '00000000-0000-4000-8000-000000000004', state: 'active', reconciling: true }];

test('the state carries pairs, links and the error of the machines, without operations or their results', async t => {
  let status = { identity, peers, links, error: null, transport: { online: true, pending: 0 },
    operations: [{ operationId: '00000000-0000-4000-8000-000000000005', operation: 'catalog', state: 'done', result: { chats: [{ id: 'secret-catalog' }] } }] };
  const service = { machines: { status: () => status }, status: () => ({}), close: async () => {} };
  const state = await host(t, service);

  const first = await state();
  assert.deepEqual(first.machines, { identity, peers, links, error: null });
  assert.equal(JSON.stringify(first).includes('secret-catalog'), false, 'a catalog result is not in the state');
  assert.equal(first.chats.length, 1);

  // A link changed elsewhere is in the next state.
  status = { ...status, links: [{ ...links[0], state: 'paused', reconciling: false }] };
  assert.equal((await state()).machines.links[0].state, 'paused');

  // A failing bridge is reported as its error; local chats are still there.
  service.machines.status = () => { throw new Error('Повреждён state/machines/links.json'); };
  const broken = await state();
  assert.deepEqual(broken.machines, { identity: null, peers: [], links: [], error: 'Повреждён state/machines/links.json' });
  assert.equal(broken.chats.length, 1);
});

test('a host without the bridge says so with null', async t => {
  const state = await host(t, null);
  assert.equal((await state()).machines, null);
});
