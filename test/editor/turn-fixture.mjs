import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '../../src/editor/server.mjs';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

export const refs = ({ projectId, generation, digest }, extra = {}) => new URLSearchParams({ projectId, generation, digest, ...extra });

export async function setup(t, driver) {
  const root = scratch('turns');
  const home = path.join(root, 'editor'), work = path.join(root, 'work');
  mkdirSync(work);
  const options = { home, language: 'en', drivers: driver ? { [driver.id]: driver } : { fake: fakeDriver() } };
  const manager = await openManager(options);
  t.after(async () => { await manager.close({ stopAgents: true }); cleanup(root); });
  const project = manager.saveProject({ name: 'P', paths: [work] });
  const chat = await manager.createChat({ name: 'C', projectId: project.id,
    agents: driver ? [{ id: 'a', name: 'a', provider: driver.id, model: 'p/m' }] : ['a','b'].map(id => ({ id, name: id, provider: 'fake', model: 'small' })) });
  const host = await startServer({ home, manager });
  t.after(() => host.close());
  const freshKey = () => new URLSearchParams(new URL(host.windowUrl()).hash.slice(1)).get('key');
  // Synchronous fixture setup can outlast the idle timeout before the first API call.
  // Close the login connection now so fetch cannot reuse it while its timer is pending.
  const getCookie = async () => (await fetch(host.origin + '/api/auth', {
    method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ key: freshKey() }),
  })).headers.get('set-cookie').split(';')[0];
  const auth = await getCookie();
  const url = host.origin + '/api/chats/' + chat.id + '/agents/a';
  const api = (endpoint, body, cookie = auth) => fetch(url + endpoint, {
    headers: { cookie, 'content-type': 'application/json' }, method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
  });
  async function json(endpoint, body) {
    const response = await api(endpoint, body);
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data.error));
    return data;
  }
  const turn = (ref, extra = {}, action = '') => '/turns/' + ref.endSeq + action + '?' + refs(ref, extra);
  return { manager, chat, home, options, api, json, turn, getCookie, host,
    record: (type, data) => manager.record(chat.id, 'a', type, data),
    journal: manager.storage.journal(chat.id, 'a') };
}
