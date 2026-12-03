import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createPersonalConnector } from '../../src/editor/telegram/personal.mjs';
import { createConnectorClient } from '../../src/editor/telegram/connector-client.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

function fixture(overrides = {}) {
  const settings = { connectorMode: 'bundled', accessScope: 'program', account: 'owner' };
  const calls = [], saves = [], stops = [];
  const client = { status: () => ({ installed: true, root: 'test' }), stop: async () => { stops.push(1); }, call: async (method, args) => {
    calls.push({ method, args });
    return method === 'health' ? { authorized: true, account: 'new', ownerId: 123 }
      : method === 'program.folder' ? { folderId: 10, title: 'ИИ', changed: true } : { ok: true };
  }, ...overrides };
  const bridge = { status: () => ({ mappings: [{ chatId: 'work', telegramChatId: -100123 }] }), configure: async args => calls.push({ configure: args }), unmapChat: id => calls.push({ unmap: id }) };
  const connector = createPersonalConnector({ home: 'test/Editor', settings, save: () => saves.push({ ...settings }), changed: () => {}, bridge: () => bridge, client });
  return { connector, settings, calls, saves, stops };
}

test('personal scope elevation trusts only GUI or a direct owner command in control; forged args do not count', async () => {
  const f = fixture();
  for (const origin of [undefined, { channel: 'control-agent' }, { source: 'telegram', place: 'control', input: 'voice' }, { source: 'telegram', place: 'topic', directCommand: true }]) {
    await assert.rejects(f.connector.execute('telegram.access.set', { scope: 'personal', origin: { source: 'gui' } }, origin), e => e.code === 'forbidden');
  }
  await f.connector.execute('telegram.access.set', { scope: 'personal' }, { source: 'gui' });
  assert.equal(f.settings.accessScope, 'personal');
  await f.connector.execute('telegram.access.set', { scope: 'program' }, { channel: 'control-agent' });
  assert.equal(f.stops.length, 1);
  await f.connector.execute('telegram.access.set', { scope: 'personal' }, { source: 'telegram', place: 'control', directCommand: true });
  assert.equal(f.settings.accessScope, 'personal');
  assert.equal(f.settings.instructionRevision, 3);
});

test('program scope denies all generic tools and job results while allowing folders only for a known application mapping', async () => {
  const f = fixture();
  for (const operation of ['telegram.account.tools', 'telegram.account.call', 'telegram.account.jobs', 'telegram.account.cancel']) {
    await assert.rejects(f.connector.execute(operation, { tool: 'list_dialogs', arguments: {} }), e => e.code === 'forbidden');
  }
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.connector.execute('telegram.folder', { chatId: 'unknown', peerId: -999, folderName: 'ИИ' }), e => e.code === 'not-found');
  await f.connector.execute('telegram.folder', { chatId: 'work', peerId: -999, folderName: 'ИИ', remember: true });
  assert.equal(f.calls[0].args.peerId, -100123);
  assert.deepEqual(f.settings.defaultFolder, { folderId: 10, folderName: 'ИИ' });
  await f.connector.execute('telegram.group.delete', { chatId: 'work', confirm: true });
  assert.equal(f.calls[1].args.marker, 'Agents Chat binding: work');
  assert.deepEqual(f.calls[2], { unmap: 'work' });
});

test('lowering scope stops jobs and withholds a result already in flight; no replay', async () => {
  let finish;
  const f = fixture({ call: () => new Promise(resolve => { finish = resolve; }) });
  await f.connector.setAccess('personal', { source: 'gui' });
  const pending = f.connector.execute('telegram.account.call', { tool: 'read_messages', arguments: {} });
  await f.connector.setAccess('program', { channel: 'control-agent' });
  finish({ messages: ['private'] });
  await assert.rejects(pending, e => e.code === 'forbidden');
  assert.equal(f.stops.length, 1);
});

test('cancelled or unauthenticated migration preserves external provisioning selection; successful own login sets owner', async () => {
  const f = fixture({ call: async () => ({ authorized: false }) });
  f.settings.connectorMode = 'external'; f.settings.connectorRoot = 'foreign';
  await assert.rejects(f.connector.activate(), e => e.code === 'not-authorized');
  assert.equal(f.settings.connectorMode, 'external');
  assert.equal(f.settings.connectorRoot, 'foreign');
  const ready = fixture(); ready.settings.connectorMode = 'external';
  await ready.connector.activate();
  assert.equal(ready.settings.account, 'new');
  assert.equal(ready.settings.connectorMode, 'bundled');
  assert.deepEqual(ready.calls[1], { configure: { ownerId: 123 } });
});

test('personal tools use the selected account with the helper catalog, including callers supplying another alias', async () => {
  const calls = [];
  const f = fixture({ call: async (method, args) => {
    calls.push({ method, args });
    return method === 'tools' ? { tools: [
      { name: 'read_messages', parameters: { account: { type: 'str', default: '' } } },
      { name: 'get_job', parameters: { job_id: { type: 'str' } } },
    ] } : { ok: true };
  } });
  await f.connector.setAccess('personal', { source: 'gui' });
  await f.connector.execute('telegram.account.call', { tool: 'read_messages', arguments: { account: 'other', chat: 'me' } });
  assert.deepEqual(calls.at(-1), { method: 'call', args: { tool: 'read_messages', args: { account: 'owner', chat: 'me' } } });
  await f.connector.execute('telegram.account.call', { tool: 'get_job', arguments: { job_id: 'job' } });
  assert.deepEqual(calls.at(-1), { method: 'call', args: { tool: 'get_job', args: { job_id: 'job' } } });
});

test('connector shares one process for requests/jobs, preserves request IDs and restarts only on a later explicit call', async t => {
  const root = scratch('telegram-helper'), app = join(root, 'app'); mkdirSync(app, { recursive: true });
  for (const name of ['python.exe', 'helper.py', 'Connect.cmd']) writeFileSync(join(app, name), '');
  writeFileSync(join(app, 'component.json'), JSON.stringify({ protocol: 1, python: 'app/python.exe', helper: 'app/helper.py', connect: 'app/Connect.cmd' }));
  const stub = join(root, 'stub.mjs');
  writeFileSync(stub, `import {createInterface} from 'node:readline';
    console.log(JSON.stringify({event:'ready',protocol:1}));
    const r=createInterface({input:process.stdin}); let count=0;
    r.on('line', line => {const q=JSON.parse(line); if(q.method==='crash')process.exit(2);
      setTimeout(()=>console.log(JSON.stringify({id:q.id,result:{method:q.method,count:++count}})),q.args.delay||0);});
    r.on('close',()=>process.exit(0));`);
  let launches = 0;
  const client = createConnectorClient({ root, launch: (_file, _args, options) => {
    launches++;
    assert.ok(!('ACHAT_TELEGRAM_BOT_TOKEN' in options.env));
    assert.ok(!('OPENAI_API_KEY' in options.env));
    return spawn(process.execPath, [stub], options);
  } });
  t.after(async () => { await client.stop(); cleanup(root); });
  const [a, b] = await Promise.all([client.call('slow', { delay: 50 }), client.call('fast')]);
  assert.equal(a.method, 'slow'); assert.equal(b.method, 'fast'); assert.equal(launches, 1);
  assert.equal(a.count, 2); assert.equal(b.count, 1);
  await assert.rejects(client.call('crash'), e => e.code === 'connector-lost');
  assert.equal(launches, 1);
  assert.equal((await client.call('later')).count, 1); assert.equal(launches, 2);
  await client.stop(); assert.equal(client.status().running, false);
});

test('login uses the validated component and only a startup grace period; cancellation needs no GUI reset', async t => {
  const root = scratch('login-component');
  t.after(() => cleanup(root));
  writeFileSync(join(root, 'Connect.cmd'), 'unrelated file');
  const client = createConnectorClient({ root });
  let opened = null;
  const settings = { connectorMode: 'bundled', accessScope: 'program' };
  const subject = createPersonalConnector({ home: join(root, 'Editor'), settings, client, save() {}, changed() {}, bridge() {}, openLogin: async file => { opened = file; } });
  await assert.rejects(subject.beginLogin(), e => e.code === 'not-installed');
  assert.equal(opened, null);
  let clock = 100;
  const ready = createPersonalConnector({ home: root, settings, save() {}, changed() {}, bridge() {}, now: () => clock,
    client: { connectFile: () => join(root, 'approved.cmd'), stop: async () => {}, call: async () => ({ folders: [] }), status: () => ({ installed: true }) },
    openLogin: async file => { opened = file; } });
  await ready.beginLogin();
  assert.equal(opened, join(root, 'approved.cmd'));
  await assert.rejects(ready.execute('telegram.folders', {}), e => e.code === 'busy');
  clock += 5001;
  assert.deepEqual(await ready.execute('telegram.folders', {}), { folders: [] });
  assert.equal(ready.status().setup, false);
});
