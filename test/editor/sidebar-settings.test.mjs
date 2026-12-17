import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { startServer } from '../../src/editor/server.mjs';
import { orderedProjectChats } from '../../src/editor/ui/sidebar.js';
import { cleanup, scratch } from '../core/helpers.mjs';

async function fixture(t, drivers = {}) {
  const root = scratch('editor-sidebar');
  const home = path.join(root, 'Editor'), work = path.join(root, 'Work');
  mkdirSync(work);
  let manager = await openManager({ home, language: 'en', drivers });
  let host;
  t.after(async () => {
    await host?.close({ stopAgents: true });
    await manager.close({ stopAgents: true });
    cleanup(root);
  });
  const settings = path.join(home, 'config', 'settings.json');
  return { manager, work, settings,
    async reopen() {
      await host?.close();
      await manager.close({ stopAgents: true });
      this.manager = manager = await openManager({ home, drivers });
    },
    async connect() {
      host = await startServer({ home, manager });
      const key = new URLSearchParams(new URL(host.url).hash.slice(1)).get('key');
      const auth = await fetch(host.origin + '/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key }) });
      assert.equal(auth.status, 200);
      const cookie = auth.headers.get('set-cookie').split(';')[0];
      return { origin: host.origin, request: (route, changes, extra = {}) => fetch(host.origin + route, {
        method: changes === undefined ? 'GET' : 'PATCH',
        headers: { cookie, 'Content-Type': 'application/json', ...extra },
        body: changes === undefined ? undefined : JSON.stringify(changes),
      }) };
    },
  };
}

test('project order persists across restarts, skips control and leaves all project and chat data in place', async t => {
  const f = await fixture(t, { fake: fakeDriver() });
  const add = name => f.manager.saveProject({ name, paths: [f.work] });
  const [a, b, c] = ['A', 'B', 'C'].map(add);
  const control = f.manager.storage.createProject({ name: 'Control', paths: [f.work] }, { kind: 'control' });
  const team = await f.manager.createChat({ projectId: b.id, name: 'Team',
    agents: [{ id: 'a', provider: 'fake', model: 'small' }] });
  const live = await f.manager.startChat(team.id);
  const files = () => [
    ...[a,b,c,control].map(p => readFileSync(path.join(p.dir, 'project.json'), 'utf8')),
    readFileSync(path.join(f.manager.chat(team.id).dir, 'chat.json'), 'utf8'),
  ];
  const before = files(), initial = [a.id,b.id,c.id], moved = [b.id,c.id,a.id];
  const ids = () => f.manager.snapshot().projects.filter(p => p.kind !== 'control').map(p => p.id);
  f.manager.configureSidebar({ width: 333 });
  const { request } = await f.connect();
  const patch = (order, previous = initial) => request('/api/projects', { previous, order });
  const events = [];
  f.manager.events.on('state', event => events.push(event));
  for (const bad of [null, [a.id,b.id], [a.id,c.id,c.id], [a.id,b.id,control.id], [a.id,b.id,team.id]])
    assert.equal((await patch(bad)).status, 400);
  assert.equal((await patch(moved)).status, 200);
  assert.equal((await patch(initial)).status, 409);
  assert.equal((await patch(moved, moved)).status, 200);
  assert.deepEqual(events.filter(e => !e.chatId && !e.scope), [{ chatId: null }]);
  assert.deepEqual(files(), before);
  assert.deepEqual(ids(), moved);
  assert.equal(f.manager.viewChat(f.manager.chat(team.id)).agents[0].session.id, live.agents[0].session.id);
  await f.manager.stopChat(team.id);
  f.manager.saveProject({ id: b.id, name: 'Renamed', paths: [f.work] });
  f.manager.configureLanguage({ language: 'ru' });
  await f.reopen();
  assert.deepEqual(ids(), moved);
  assert.equal(f.manager.snapshot().sidebar.width, 333);
  const d = add('D');
  assert.deepEqual(ids(), [...moved,d.id]);
  await f.manager.deleteProject(c.id);
  await f.reopen();
  assert.deepEqual(ids(), [b.id,a.id,d.id]);
  assert.equal(f.manager.chat(team.id).projectId, b.id);
});

test('project order follows the actual settings file if a write fails before or after publication', async t => {
  const f = await fixture(t);
  const previous = ['A','B'].map(name => f.manager.saveProject({ name, paths: [f.work] }).id);
  const order = [...previous].reverse();
  const save = f.manager.storage.saveSettings.bind(f.manager.storage);
  for (const published of [false,true]) {
    f.manager.storage.saveSettings = () => { if (published) save(); throw new Error('injected'); };
    assert.throws(() => f.manager.reorderProjects({ previous, order }), /injected/);
    assert.deepEqual(f.manager.snapshot().projects.map(p => p.id), published ? order : previous);
  }
  f.manager.storage.saveSettings = save;
  f.manager.configureSidebar({ collapsed: true });
  assert.deepEqual(JSON.parse(readFileSync(f.settings, 'utf8')).projectOrder, order);
});

test('chat order is a project-local permutation and persists without changing chats or live sessions', async t => {
  const f = await fixture(t, { fake: fakeDriver() });
  const first = f.manager.saveProject({ name: 'First', paths: [f.work] });
  const other = f.manager.saveProject({ name: 'Other', paths: [f.work] });
  const add = async (project, name) => (await f.manager.createChat({
    projectId: project.id, name, agents: [{ id: 'a', provider: 'fake', model: 'small' }],
  })).id;
  const a = await add(first, 'A'), b = await add(first, 'B'), c = await add(first, 'C');
  const outside = await add(other, 'Outside');
  const ids = () => orderedProjectChats(f.manager.project(first.id), f.manager.catalog.chats).map(chat => chat.id);
  assert.deepEqual(ids(), [a,b,c]);
  const live = await f.manager.startChat(b);
  const descriptors = () => f.manager.catalog.chats.map(chat => readFileSync(path.join(chat.dir, 'chat.json'), 'utf8'));
  const before = descriptors();
  const { request } = await f.connect();
  const patch = (order, previous = [a,b,c]) => request('/api/projects/' + first.id + '/chats', { previous, order });
  for (const bad of [[a,b], [a,b,b], [a,b,outside], [a,b,c,c], null])
    assert.equal((await patch(bad)).status, 400);
  assert.equal((await patch([b,a,c])).status, 200);
  assert.equal((await patch([c,a,b])).status, 409);
  assert.deepEqual(ids(), [b,a,c]);
  assert.deepEqual(descriptors(), before);
  assert.equal(f.manager.viewChat(f.manager.chat(b)).agents[0].session.id, live.agents[0].session.id);
  assert.equal(f.manager.project(other.id).chatOrder, undefined);
  await f.manager.stopChat(b);
  await f.manager.updateChat(b, { name: 'Renamed' });
  await f.reopen();
  assert.deepEqual(ids(), [b,a,c]);
  const d = await add(first, 'D');
  assert.deepEqual(ids(), [b,a,c,d]);
  await f.manager.deleteChat(a);
  assert.deepEqual(ids(), [b,c,d]);
  f.manager.reorderChats(first.id, { previous: [b,c,d], order: [c,d,b] });
  await f.reopen();
  assert.deepEqual(ids(), [c,d,b]);
});

test('sidebar HTTP validates partial changes, publishes narrow state and persists across ports', async t => {
  const f = await fixture(t);
  const events = [];
  f.manager.events.on('state', event => events.push(event));
  const { origin, request } = await f.connect();
  const endpoint = '/api/settings/sidebar';
  const before = readFileSync(f.settings, 'utf8');
  assert.deepEqual((await (await request('/api/state')).json()).sidebar, { width: null, collapsed: false });
  assert.equal(readFileSync(f.settings, 'utf8'), before);
  assert.match((await request('/sidebar.js')).headers.get('content-type'), /javascript/);
  assert.equal((await fetch(origin + endpoint, { method: 'PATCH', body: '{}' })).status, 401);
  assert.equal((await request(endpoint, { collapsed: true }, { origin: 'http://example.invalid' })).status, 403);
  for (const changes of [[], {}, { width: 159 }, { width: 481 }, { width: 160.5 }, { width: '420' }, { collapsed: 1 }, { extra: true }])
    assert.equal((await request(endpoint, changes)).status, 400, JSON.stringify(changes));
  assert.equal(readFileSync(f.settings, 'utf8'), before);

  assert.deepEqual(await (await request(endpoint, { width: 420 })).json(), { sidebar: { width: 420, collapsed: false } });
  assert.deepEqual(await (await request(endpoint, { collapsed: true })).json(), { sidebar: { width: 420, collapsed: true } });
  assert.deepEqual(events, [{ chatId: null, scope: 'sidebar' }, { chatId: null, scope: 'sidebar' }]);
  f.manager.configureLanguage({ language: 'ru' });
  await f.reopen();
  const second = await f.connect();
  assert.notEqual(second.origin, origin);
  const state = await (await second.request('/api/state')).json();
  assert.equal(state.language, 'ru');
  assert.deepEqual(state.sidebar, { width: 420, collapsed: true });
  assert.deepEqual(await (await second.request(endpoint, { width: null })).json(), { sidebar: { width: null, collapsed: true } });
});

test('an invalid saved sidebar reads as adaptive and expanded without rewriting settings', async t => {
  const f = await fixture(t);
  const stored = { ...JSON.parse(readFileSync(f.settings)), sidebar: { width: 640, collapsed: true }, preserved: 'test' };
  const text = JSON.stringify(stored);
  writeFileSync(f.settings, text);
  await f.reopen();
  assert.deepEqual(f.manager.snapshot().sidebar, { width: null, collapsed: false });
  assert.equal(readFileSync(f.settings, 'utf8'), text);
  f.manager.configureSidebar({ width: 160 });
  assert.equal(JSON.parse(readFileSync(f.settings)).preserved, 'test');
});

test('failed saves reconcile the actual file before and after publication without rewriting it', async t => {
  const f = await fixture(t);
  const events = [];
  f.manager.events.on('state', event => events.push(event));
  const save = f.manager.storage.saveSettings.bind(f.manager.storage);
  const disk = () => readFileSync(f.settings, 'utf8');
  const initial = disk();
  let writes = 0, publish = false;
  f.manager.storage.saveSettings = () => {
    if (publish) { save(); writes++; }
    throw new Error('injected settings write error');
  };
  const { request } = await f.connect();
  const patch = changes => request('/api/settings/sidebar', changes);
  const first = await patch({ width: 400 });
  assert.equal(first.status, 500);
  assert.deepEqual((await first.json()).error.details.sidebar, { width: null, collapsed: false });
  assert.deepEqual(f.manager.snapshot().sidebar, { width: null, collapsed: false });
  assert.equal(disk(), initial);
  assert.deepEqual(events, []);

  publish = true;
  const second = await patch({ width: 420 });
  assert.equal(second.status, 500);
  assert.deepEqual((await second.json()).error.details.sidebar, { width: 420, collapsed: false });
  assert.deepEqual(f.manager.snapshot().sidebar, { width: 420, collapsed: false });
  assert.equal(JSON.parse(disk()).sidebar.width, 420);
  assert.deepEqual(events, [{ chatId: null, scope: 'sidebar' }]);
  assert.equal(writes, 1);
});

for (const trigger of ['GET state', 'PATCH sidebar', 'PATCH language']) {
  test('resolving an exposed unknown sidebar notifies once for an equal pair via ' + trigger, async t => {
    const f = await fixture(t);
    const original = { width: 300, collapsed: true };
    f.manager.configureSidebar(original);
    const previous = readFileSync(f.settings, 'utf8');
    const { request } = await f.connect();
    const event = { chatId: null, scope: 'sidebar' };
    const events = [];
    f.manager.events.on('state', update => events.push(update));
    const save = f.manager.storage.saveSettings.bind(f.manager.storage);
    f.manager.storage.saveSettings = () => {
      writeFileSync(f.settings, '{"temporarily":');
      throw new Error('injected pre-publication failure with unreadable file');
    };
    const attempt = await request('/api/settings/sidebar', { width: 380, collapsed: false });
    assert.equal((await attempt.json()).error.details.sidebarStatus, 'unknown');
    assert.equal((await (await request('/api/state')).json()).sidebarStatus, 'unknown');
    assert.deepEqual(events, []);

    let writes = 0;
    f.manager.storage.saveSettings = () => { writes++; save(); };
    writeFileSync(f.settings, previous);
    if (trigger === 'GET state') {
      const state = await (await request('/api/state')).json();
      assert.deepEqual(state.sidebar, original);
      assert.equal(state.sidebarStatus, undefined);
    } else if (trigger === 'PATCH sidebar') {
      assert.deepEqual(await (await request('/api/settings/sidebar', { collapsed: true })).json(), { sidebar: original });
    } else {
      assert.deepEqual(await (await request('/api/settings/language', { language: 'ru' })).json(), { language: 'ru' });
    }
    for (let i = 0; i < 3; i++) {
      const state = await (await request('/api/state')).json();
      assert.deepEqual(state.sidebar, original);
      assert.equal(state.sidebarStatus, undefined);
    }
    assert.deepEqual(events, trigger === 'PATCH language' ? [event, { chatId: null }] : [event]);
    assert.equal(writes, trigger === 'PATCH language' ? 1 : 0);
    if (trigger !== 'PATCH language') assert.equal(readFileSync(f.settings, 'utf8'), previous);
  });
}

test('an unknown sidebar defers cold fake discovery persistence and protects explicit settings saves', async t => {
  const fake = fakeDriver();
  let opened = 0;
  const f = await fixture(t, { fake: {
    ...fake,
    discover: async options => ({ ...await fake.discover(options), executable: 'auto-found-fake' }),
    open: (...args) => { opened++; return fake.open(...args); },
  } });
  const manager = f.manager;
  const project = manager.saveProject({ name: 'Sidebar project', paths: [f.work] });
  const chat = await manager.createChat({ projectId: project.id, name: 'Fake session', agents: [{ id: 'a', provider: 'fake', model: 'small' }] });
  const save = manager.storage.saveSettings.bind(manager.storage);
  let committed;
  manager.storage.saveSettings = () => {
    save();
    committed = readFileSync(f.settings, 'utf8');
    writeFileSync(f.settings, '{"temporarily":');
    throw new Error('injected failure after publishing sidebar');
  };
  assert.throws(() => manager.configureSidebar({ width: 420 }), /after publishing/);
  manager.storage.saveSettings = save;
  const unreadable = readFileSync(f.settings, 'utf8');
  assert.equal(manager.snapshot().sidebarStatus, 'unknown');
  assert.throws(() => manager.configureSidebar({ collapsed: true }), e => e.details.sidebarStatus === 'unknown');
  assert.throws(() => manager.configureLanguage({ language: 'ru' }), e => e.details.sidebarStatus === 'unknown');
  await assert.rejects(manager.configure({ executables: { fake: 'other' } }), e => e.details.sidebarStatus === 'unknown');
  assert.equal((await manager.startChat(chat.id)).state, 'running');
  assert.equal(opened, 1);
  assert.equal((await manager.discover())[0].executable, 'auto-found-fake');
  assert.equal(readFileSync(f.settings, 'utf8'), unreadable);
  assert.equal(manager.snapshot().sidebarStatus, 'unknown');
  writeFileSync(f.settings, committed);
  assert.deepEqual(manager.configureSidebar({ collapsed: true }), { width: 420, collapsed: true });
  const actual = JSON.parse(readFileSync(f.settings));
  assert.deepEqual(actual.sidebar, { width: 420, collapsed: true });
  assert.equal(actual.language, 'en');
  assert.equal(actual.executables.fake.path, 'auto-found-fake');
});

test('discover propagates a settings error outside the sidebar reconciliation guard', async t => {
  const fake = fakeDriver();
  const f = await fixture(t, { fake: { ...fake, discover: async () => ({ ok: true, executable: 'fake' }) } });
  f.manager.storage.saveSettings = () => { throw Error('ordinary settings failure'); };
  await assert.rejects(f.manager.discover(), /ordinary settings failure/);
});
