import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { setup } from './turn-fixture.mjs';
import { openManager } from '../../src/editor/manager.mjs';
import { chatPaths } from '../../src/editor/layout.mjs';
import { Tasks } from '../../src/editor/tasks.mjs';

const base = '/../../tasks';
const member = id => ({ id, name: id, provider: 'fake', model: 'small' });
const usage = (input, cached = 0, output = 0) => ({ input, cached, output });
const turn = (f, agent, measured, extra = {}) => {
  const record = (type, data) => f.manager.record(f.chat.id, agent, type, data);
  record('turn-started', { turnId: 'native', provider: 'fake', configured: { effort: 'high' } });
  record('turn-completed', { turnId: 'native', outcome: 'ok', model: 'first', usage: measured, ...extra });
};
const tasks = f => f.json(base);
const detail = (f, taskId, suffix = '') => f.json(base + '?taskId=' + taskId + suffix);
const preview = async (f, data, revision) => f.json(base + '/preview', { revision: revision ?? (await tasks(f)).revision, ...data });
const request = ({ revision, previewId }) => ({ revision, previewId, operationId: randomUUID() });
const commit = (f, input) => f.json(base + '/commit', input);
const act = async (f, body) => commit(f, request(await preview(f, body)));
async function select(f, id = 'a', count = 100) {
  const url = '/../' + id;
  const { rows, memberGeneration } = await f.json(url + '/token-usage?scope=all');
  const { projectId, generation } = rows[0].turnRef;
  return f.json(url + '/turn-selections', { projectId, generation, member: memberGeneration,
    refs: rows.slice(0, count).map(({ turnRef: { digest, endSeq } }) => ({ digest, endSeq })) });
}
async function assign(f, title, id = 'a', role = 'dev') {
  const { selectionId } = await select(f, id);
  return (await act(f, { kind: 'assign', title, selectionId, role, stage: 'fix' })).focus;
}
const taskFile = f => chatPaths(f.manager.chat(f.chat.id).dir).tasksFile;
const expect = async (f, route, body, status = 409, cookie) => {
  const response = await f.api(route, body, cookie);
  assert.equal(response.status, status, await response.text());
};

test('whole team, single-turn and group assignments, exact totals, roles, move, duplicate, cycle and undo', async t => {
  const f = await setup(t);
  turn(f, 'a', usage(10176356, 10155648, 11850));
  turn(f, 'b', usage(16338303, 16204416, 32706), { modelSteps: [{ model: 'other' }] });
  const originals = ['a','b'].map(a => f.manager.storage.journalFile(f.chat.id, a));
  const bytes = originals.map(file => fs.readFileSync(file));
  const ref = (await f.json('/token-usage')).rows[0].turnRef;
  const { snapshotId } = await f.json(f.turn(ref));
  const first = { kind: 'assign', title: 'A', snapshotId, role: 'Architect', stage: 'plan' };
  await expect(f, base + '/preview', { ...first, revision: 0 }, 409, await f.getCookie());
  const a = (await act(f, first)).focus;
  const b = await assign(f, 'B', 'b', 'reviewer');
  const parent = (await act(f, { kind: 'group', title: 'Combined', children: [a, b] })).focus;
  let row = (await detail(f, a)).rows[0];
  assert.equal(row.main.role, 'Architect');
  const keys = [row.key];
  await act(f, { kind: 'mixed', from: a, keys, mixed: true, secondary: b, role: 'QA' });
  assert.deepEqual((await f.json('/token-usage')).rows[0].task, { id: a, title: 'A', mixed: true, extra: 1 });
  const card = await detail(f, a, '&card=1');
  assert.deepEqual(card.titles, { [parent]: 'Combined', [b]: 'B' });
  assert.ok(Number.isFinite(Date.parse(card.calculatedAt)));
  assert.equal(typeof card.updating, 'boolean');
  const secondary = await detail(f, b, '&section=secondary');
  assert.equal(secondary.rows[0].main.taskId, a);
  assert.equal('groups' in secondary, false);
  assert.equal(secondary.own.selected, 1);
  assert.equal(secondary.summary.selected, 1);
  assert.ok(card.groups.some(group => group.axis === 'role'));
  await act(f, { kind: 'assign', taskId: a, snapshotId });
  assert.equal((await detail(f, a)).rows[0].main.role, 'Architect');
  const tree = await detail(f, parent, '&section=branch&card=1');
  assert.deepEqual(tree.titles, { [a]: 'A', [b]: 'B' });
  const nextPage = await detail(f, parent, '&section=branch&card=1&offset=1&revision='+tree.revision);
  assert.deepEqual(nextPage.rows, tree.rows.slice(1));
  for (const key of ['own','pending','groups','summary','secondary']) assert.equal(key in nextPage,false);
  assert.equal(nextPage.titles[nextPage.rows[0].main.taskId],tree.titles[nextPage.rows[0].main.taskId]);
  assert.equal(tree.own.selected, 0);
  assert.equal(tree.summary.total, 26559215);
  assert.equal(tree.summary.cached, 26360064);
  assert.equal(tree.summary.selected, 2);
  assert.equal(tree.groups.filter(g => g.axis === 'role').length, 2);
  assert.equal(tree.groups.find(g => g.axis === 'model' && g.label[1].length === 2).summary.selected, 1);
  const moved = await act(f, { kind: 'move', from: a, keys, taskId: b });
  assert.equal((await detail(f, b)).summary.total, tree.summary.total);
  assert.equal((await detail(f, a)).summary.selected, 0);
  await act(f, { kind: 'undo', operationId: moved.operationId });
  assert.equal((await detail(f, a)).rows[0].others[0].role, 'QA');
  assert.equal((await tasks(f)).summary.total, tree.summary.total);
  const edit = { kind: 'edit', taskId: parent, parent: a, title: 'P', category: 'ui', complexity: '2',
    closed: true, decision: 'changes' };
  await expect(f, base + '/preview', { ...edit, revision: (await tasks(f)).revision }, 400);
  await act(f, { ...edit, parent: null });
  await act(f, { kind: 'requirements', taskId: parent, note: 'new input' });
  await act(f, { ...edit, parent: null, closed: false });
  assert.equal((await detail(f, parent)).task.decision, 'changes');
  assert.equal((await detail(f, parent, '&section=history')).rows[1].note, 'new input');
  originals.forEach((file, i) => assert.deepEqual(fs.readFileSync(file), bytes[i]));
});

test('last excluded turn of retired member can be restored after restart, exactly once', async t => {
  const f = await setup(t);
  turn(f, 'a', usage(11, 8, 4)); turn(f, 'b'); turn(f, 'b');
  const a = await assign(f, 'A'), b = await assign(f, 'B','b');
  const keys = [(await detail(f, a)).rows[0].key];
  const split = await act(f, { kind: 'move', title: 'Split', from: b, keys: [(await detail(f, b)).rows[0].key] });
  for (const secondary of [b, split.focus])
    await act(f, { kind: 'mixed', from: a, mixed: true, keys, secondary, role: secondary, stage: 'read' });
  await f.manager.updateChat(f.chat.id, { agents: [member('b')] });
  const last = await act(f, { kind: 'exclude', from: a, keys });
  assert.equal((await tasks(f)).summary.total, null);
  await f.host.close();
  const manager = await openManager(f.options);
  try {
    const service = new Tasks(manager);
    const run = (route, body, q) => service.request('new owner cookie', f.chat.id, route, new URLSearchParams(q), body);
    const cmd = request(run('preview', { kind: 'undo', operationId: last.operationId, revision: last.revision }));
    const result = run('commit', cmd);
    assert.deepEqual(result, run('commit', cmd));
    const item = run('', null, { taskId: a }).rows[0];
    assert.deepEqual([item.main.role, item.main.stage, item.available, item.mixed], ['dev', 'fix', false, true]);
    assert.deepEqual(item.others.map(o => o.role), [b, split.focus]);
    assert.equal(run('').summary.total, 15);
  } finally { await manager.close(); }
});

test('legacy member gets a generation, task open and rebind check it before publishing', async t => {
  const f = await setup(t), m = f.manager, chat = m.chat(f.chat.id);
  const a = chat.agents[0];
  turn(f, 'a', usage(7));
  // Current storage forbids writing a new member without a generation. Exercise
  // the older nullable source field explicitly, without weakening that guard.
  const file = chatPaths(chat.dir).file, saved = fs.readFileSync(file);
  const descriptor = JSON.parse(saved);
  delete descriptor.agents[0].generation;
  const generation = a.generation;
  delete a.generation;
  fs.writeFileSync(file, JSON.stringify(descriptor));
  const taskId = await assign(f, 'Work');
  const { rows: [item], revision } = await detail(f, taskId);
  const open = taskRevision => f.turn(item.ref, { taskId, taskRevision, scope: 'all' });
  await f.json(open(revision));
  a.generation = generation;
  fs.writeFileSync(file, saved);
  await m.updateChat(chat.id, { agents: [{...member('a'), name:'renamed'}, member('b')] });
  await expect(f, open(revision));
  const fresh = async () => {
    const selected = await select(f);
    assert.equal(selected.rows[0].rebind.taskId, taskId);
    return preview(f, { kind: 'rebind', selectionId: selected.selectionId, from: taskId, keys: [item.key] });
  };
  const stale = await fresh();
  chat.agents[0].generation = randomUUID(); m.storage.saveChat(chat.id);
  await expect(f, base + '/commit', request(stale));
  const bound = await commit(f, request(await fresh()));
  await f.json(open(bound.revision));
  const updated = (await detail(f, taskId)).rows[0];
  assert.deepEqual(updated, item);
  await f.host.close();
  const m2 = await openManager(f.options);
  try {
    const { TurnViews } = await import('../../src/editor/turn-view.mjs');
    assert.equal(new TurnViews(m2).request('user', chat.id, 'a', String(item.ref.endSeq),
      new URLSearchParams(open(bound.revision).split('?')[1])).header.usage.input, 7);
  } finally { await m2.close(); }
});

test('two windows, stale cursor, conflict and lost commit response', async t => {
  const f = await setup(t);
  turn(f, 'a', usage(31));
  const selection = await select(f);
  const action = { kind: 'assign', title: 'X', selectionId: selection.selectionId };
  const other = await f.getCookie();
  const rival = await (await f.api(base + '/preview', { kind: 'assign', title: 'Y', revision: 0,
    selectionId: (await (await f.api('/turn-selections', { generation: selection.rows[0].turnRef.generation,
      member: (await f.json('/token-usage')).memberGeneration, projectId: f.chat.projectId,
      refs: selection.rows.map(r => ({ endSeq: r.turnRef.endSeq, digest: r.turnRef.digest })) }, other)).json()).selectionId }, other)).json();
  assert.ok(rival.previewId);
  const cmd = request(await preview(f, action));
  const saved = await commit(f, cmd);
  await expect(f, base + '/commit', request(rival), 409, other);
  assert.deepEqual(await commit(f, cmd), saved);
  await expect(f, base + '/commit', { ...cmd, previewId: randomUUID() });
  await expect(f, '/token-usage?unassigned=1&taskRevision=0');
  assert.equal((await f.json('/token-usage?unassigned=1')).rows.length, 0);
  assert.equal((await tasks(f)).summary.total, 31);
});

test('a confirmed duplicate survives restart without changing spend, undo or another open preview', async t => {
  const f = await setup(t);
  turn(f, 'a', usage(8, 0, 2));
  const taskId = await assign(f, 'Existing');
  const before = await detail(f, taskId);
  assert.equal(before.calculatedAt, undefined);
  assert.equal(before.titles, undefined);
  const undo = request(await preview(f, { kind: 'undo', operationId: before.undo.id }));
  const { selectionId } = await select(f);
  const duplicate = request(await preview(f, { kind: 'assign', taskId, selectionId, role: 'other', stage: 'other' }));
  const confirmed = await commit(f, duplicate);
  assert.deepEqual(confirmed, { revision: before.revision, operationId: duplicate.operationId, focus: taskId });
  assert.deepEqual(await detail(f, taskId), before);
  assert.equal(before.summary.total, 10);
  const saved = fs.readFileSync(taskFile(f));
  assert.deepEqual(await commit(f, duplicate), confirmed);
  await expect(f, base + '/commit', { ...duplicate, previewId: randomUUID() });
  assert.deepEqual(fs.readFileSync(taskFile(f)), saved);
  // A preview from before the receipt must not overwrite it when it is confirmed.
  const undone = await commit(f, undo);
  assert.equal(undone.revision, before.revision + 1);
  await f.host.close();
  const m = await openManager(f.options);
  try {
    const service = new Tasks(m);
    const run = (route, body) => service.request('fresh cookie', f.chat.id, route, new URLSearchParams(), body);
    assert.deepEqual(run('commit', duplicate), confirmed);
    assert.throws(() => run('commit', { ...duplicate, revision: undone.revision }), { code: 'conflict' });
    assert.equal(run('').revision, undone.revision);
    assert.equal(run('').summary.total, null);
  } finally { await m.close(); }
});

test('durable task commit handles failed rename, lost receipt, restart, invalid and missing document', async t => {
  const f = await setup(t);
  turn(f, 'a', usage(5));
  const id = await assign(f, 'A');
  const file = taskFile(f);
  const cmd = request(await preview(f, { kind: 'requirements', taskId: id, note: 'tracked' }));
  const duplicate = request(await preview(f, { kind: 'assign', taskId: id, selectionId: (await select(f)).selectionId }));
  const original = fs.readFileSync(file);
  const rename = fs.renameSync;
  let after = false, injected = 0;
  fs.renameSync = (from, to) => {
    if (to !== file) return rename(from, to);
    injected++;
    if (after) rename(from, to);
    throw Object.assign(new Error('fault'), { code: 'EIO' });
  };
  syncBuiltinESMExports();
  let result, confirmed;
  try {
    await expect(f, base + '/commit', duplicate);
    await expect(f, base + '/commit', cmd);
    assert.deepEqual(fs.readFileSync(file), original);
    after = true;
    confirmed = await commit(f, duplicate);
    assert.equal(confirmed.revision, 1);
    result = await commit(f, cmd);
    assert.equal(result.revision, 2);
    assert.equal(injected, 4);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  const latest = fs.readFileSync(file);
  fs.writeFileSync(file, original);
  await expect(f, base);
  fs.writeFileSync(file, latest);
  await f.host.close();
  const m = await openManager(f.options);
  try {
    const service = new Tasks(m);
    const run = (route, body) => service.request('owner', f.chat.id, route, new URLSearchParams(), body);
    assert.deepEqual(run('commit', cmd), result);
    assert.deepEqual(run('commit', duplicate), confirmed);
    assert.equal(run('').rows[0].requirements, 1);
    fs.unlinkSync(file);
    assert.throws(() => run(''), { code: 'conflict' });
    fs.writeFileSync(file, '{');
    assert.throws(() => m.deleteChat(f.chat.id), { code: 'conflict' });
    assert.equal(m.tokenHistory(f.chat.id, 'a').rows.length, 1);
    fs.writeFileSync(file, latest);
    assert.equal(run('').summary.total, 5);
  } finally { await m.close(); }
});

test('selected references are frozen in YAML, cost-only and missing usage survive, private task notes stay local', async t => {
  const f = await setup(t);
  turn(f, 'a', null, { cost: { unit: 'USD', amount: 0.025, source: 'opencode-reported' } });
  const id = await assign(f, 'Private task title');
  await act(f, { kind: 'requirements', taskId: id, note: 'Private notes' });
  const s = await select(f);
  assert.equal(s.summary.measured, 0);
  assert.equal(s.summary.costs[0].amount, '0.025');
  const url = '/turn-selections/' + s.selectionId;
  async function job(action, args, state) {
    const r = await f.api(url + action, { full: false, copies: false, ...args });
    const result = await r.json();
    assert.equal(r.status, 202, JSON.stringify(result));
    for (let i = 0; i < 300; i++) {
      const response = await f.json(url + '/jobs/' + result.jobId);
      if (response.state !== 'running') {
        assert.equal(response.state, state, JSON.stringify(response));
        return response;
      }
      await pause(10);
    }
    assert.fail('timeout');
  }
  const { manifestId } = await job('/preview', {}, 'ready');
  await act(f, { kind:'exclude', from: id, keys: [(await detail(f, id)).rows[0].key] });
  const file = (await job('/export', { manifestId }, 'saved')).path;
  const folder = path.dirname(file);
  const json = JSON.parse(fs.readFileSync(path.join(folder,'usage.json')));
  const yaml = fs.readFileSync(path.join(folder, json.rows[0].folder, 'turn.yaml'), 'utf8');
  assert.doesNotMatch(yaml, /Private task|Private notes/);
  assert.equal(json.taskRevision, s.taskRevision);
  assert.equal(json.rows[0].tasks[0].taskId, id);
  assert.equal(json.rows[0].tasks[0].role, 'dev');
  assert.equal(json.rows[0].tasks[0].primary, true);
  assert.deepEqual(JSON.parse(yaml.match(/^tasks: (.+)$/m)[1]), json.rows[0].tasks);
  if (process.env.ACHAT_TEST_YAML)
    assert.deepEqual(createRequire(import.meta.url)(process.env.ACHAT_TEST_YAML).parse(yaml).tasks, json.rows[0].tasks);
  assert.equal((await tasks(f)).summary.selected, 0);
});

test('unassigned filter keeps original numbers, pagination and separate measurement scopes across rotation', async t => {
  const f = await setup(t);
  f.journal.partBytes = 2500;
  for (let i = 1; i <= 112; i++) turn(f, 'a', i === 2 ? null : usage(i));
  const { selectionId } = await select(f, 'a', 5);
  await act(f, { kind: 'assign', title: 'sample', selectionId });
  for (const scope of ['all', 'measured']) {
    const url = '/token-usage?unassigned=1&scope=' + scope;
    const page = await f.json(url);
    assert.equal(page.rows.length, 100);
    assert.equal(page.rows[0].number, 107);
    const second = await f.json(url + '&before=' + page.before + '&taskRevision=' + page.taskRevision);
    assert.deepEqual(second.rows.map(row => row.number), scope === 'all' ? [7,6,5,4,3,2,1] : [7,6,5,4,3,1]);
  }
  const id = (await tasks(f)).rows[0].id;
  const action = request(await preview(f, { kind: 'assign', taskId: id, selectionId: (await select(f)).selectionId }));
  const first = fs.readFileSync(f.journal.file);
  fs.writeFileSync(f.journal.file, Buffer.from(first.toString().replace('fake','FAKE')));
  await expect(f, base + '/commit', action);
  fs.writeFileSync(f.journal.file, first);
  assert.equal((await tasks(f)).summary.selected, 5);
});

test('whole project rejects changes in second and archived chats before retiring the first, direct DELETE is guarded', async t => {
  const f = await setup(t), m = f.manager, first = m.chat(f.chat.id), project = m.project(first.projectId);
  const make = async name => m.chat((await m.createChat({ name, projectId: project.id, agents: [member('a')] })).id);
  const second = await make('B'), old = await make('C');
  for (const chat of [first, second, old]) {
    m.record(chat.id, 'a','turn-completed', { outcome:'ok', usage:usage(15) });
    const { TurnSelections } = await import('../../src/editor/turn-selections.mjs');
    const selections = new TurnSelections(m);
    try {
      const svc = new Tasks(m, null, selections);
      const { rows, memberGeneration } = m.tokenHistory(chat.id,'a');
      const { generation, endSeq, digest } = rows[0].turnRef;
      const { selectionId } = selections.create('window', chat.id, 'a',
        { projectId: project.id, generation, member: memberGeneration, refs:[{ endSeq, digest }] });
      const pre = svc.request('window',chat.id,'preview',new URLSearchParams(),{ kind:'assign', revision:0, title:chat.name, selectionId });
      svc.request('window',chat.id,'commit',new URLSearchParams(),request(pre));
    } finally { await selections.close(); }
  }
  const archived = m.deleteChat(old.id).path;
  const secondFile = chatPaths(second.dir).tasksFile, archivedFile = chatPaths(archived).tasksFile;
  const saved = [secondFile, archivedFile].map(file => fs.readFileSync(file));
  const removed = [];
  m.drivers.fake.deleteSession = async ({binding}) => { removed.push(binding.chatId); return true; };
  const begin = () => {
    const { id } = m.removeConfirmed('projects', project.id, { name: project.name,
      chats: [first,second].map(c => ({ id:c.id, name:c.name, teamRevision:c.teamRevision ?? 0 })) });
    return m.removalJobs.get(id);
  };
  await m.startChat(first.id);
  for (const [i,file] of [secondFile, archivedFile].entries()) {
    const job = begin();
    fs.appendFileSync(file, ' ');
    await job.done;
    assert.equal(job.result.stage, 'failed');
    assert.deepEqual(job.result.removed, []);
    assert.deepEqual(removed, []);
    assert.equal(m.catalog.chats.length, 2);
    if (i === 0) assert.throws(() => m.deleteChat(second.id), {code:'conflict'});
    fs.writeFileSync(file, saved[i]);
  }
  const clean = m.drivers.fake.deleteSession;
  m.drivers.fake.deleteSession = async options => {
    fs.appendFileSync(secondFile,' ');
    return clean(options);
  };
  const late = begin();
  await late.done;
  assert.equal(late.result.stage, 'failed');
  assert.deepEqual(late.result.removed, [first.id]);
  assert.ok(removed.length > 0 && removed.every(id => id === first.id));
  fs.writeFileSync(secondFile,saved[0]);
  const kept = m.deleteChat(second.id).path;
  assert.deepEqual(fs.readFileSync(chatPaths(kept).tasksFile), saved[0]);
  fs.appendFileSync(archivedFile,' ');
  assert.throws(() => m.deleteProject(project.id), { code:'conflict' });
  fs.writeFileSync(archivedFile, saved[1]);
  const result = m.deleteProject(project.id);
  assert.deepEqual(fs.readFileSync(path.join(result.path, path.relative(project.dir, archivedFile))), saved[1]);
});

test('overflow in another task never obscures the smaller one, partial outcomes and stages remain distinct', async t => {
  const f = await setup(t);
  turn(f, 'a', usage(Number.MAX_SAFE_INTEGER));
  turn(f, 'b', usage(20, 2, 2), { outcome: 'interrupted', incomplete: true });
  const a = await assign(f, 'First');
  const b = await assign(f, 'Second', 'b');
  const list = await tasks(f);
  assert.equal(list.summary.overflow, true);
  const small = await detail(f, b);
  assert.equal(small.summary.total, 22);
  assert.equal(small.summary.outcomes.interrupted, 1);
  assert.equal(small.summary.incomplete, 1);
  const keys = [small.rows[0].key];
  await act(f, {kind:'annotate', from:b, keys, role:'review', stage:'verification'});
  const item = (await detail(f,b)).rows[0];
  assert.equal(item.main.stage, 'verification');
  assert.equal(item.main.role, 'review');
  assert.equal((await detail(f,a)).rows[0].main.stage, 'fix');
  await act(f,{kind:'exclude',from:b,keys});
  assert.equal((await tasks(f)).summary.total, Number.MAX_SAFE_INTEGER);
});

test('task reads reject substituted folders and foreign scope, plain statistics remain readable', async t => {
  const f = await setup(t);
  turn(f, 'a', usage(5));
  await assign(f, 'test');
  const file = taskFile(f), dir = path.dirname(file), saved = dir + '-saved';
  fs.renameSync(dir, saved);
  await expect(f, base);
  fs.symlinkSync(saved, dir, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await expect(f, base);
    const page = await f.json('/token-usage');
    assert.equal(page.taskRevision, null);
    assert.equal(page.measured, 1);
    const set = await select(f);
    assert.equal(set.rows[0].tasks, null);
    await expect(f, base + '/preview', {kind:'assign', title:'untrusted', revision:0, selectionId:set.selectionId});
  } finally {
    fs.unlinkSync(dir);
    fs.renameSync(saved, dir);
  }
  await f.host.close();
  const changed = JSON.parse(fs.readFileSync(file));
  changed.data.rootId = 'foreign';
  const {createHash} = await import('node:crypto');
  changed.sha256 = createHash('sha256').update(JSON.stringify(changed.data)).digest('hex');
  fs.writeFileSync(file, JSON.stringify(changed));
  const m = await openManager(f.options);
  try {
    assert.equal(m.tokenHistory(f.chat.id,'a').taskRevision, null);
    assert.throws(() => m.deleteChat(f.chat.id), { code: 'conflict' });
  } finally { await m.close(); }
});
