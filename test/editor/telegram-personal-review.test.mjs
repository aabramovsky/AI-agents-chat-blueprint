// Regression cases found during the independent review of the personal connector.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { createTelegramBridge } from '../../src/editor/telegram/bridge.mjs';
import { createPersonalConnector } from '../../src/editor/telegram/personal.mjs';
import { createConnectorClient } from '../../src/editor/telegram/connector-client.mjs';
import { startFakeTelegram, until, OWNER, TOKEN } from './telegram-fake-api.mjs';

const scratch = () => mkdtempSync(join(process.env.ACHAT_TEST_TMP || tmpdir(), 'review-probe-'));
const secrets = token => ({ describe: () => ({ stored: true, kind: 'memory', canStore: true }), load: async () => token, save: async () => {}, clear: async () => {} });

async function controlBridge(t, onCommand) {
  const home = scratch(), fake = await startFakeTelegram();
  const manager = { events: new EventEmitter(), inputs: [], snapshot: () => ({ schema: 1, projects: [], chats: [] }),
    sendInput(chatId, agentId, input) { manager.inputs.push(input); return { inputId: 'in', queued: false }; } };
  const texts = [];
  const bridge = createTelegramBridge({ home, manager, onCommand, onControl: async (text, origin) => { texts.push({ text, origin }); }, onStatus: () => {},
    options: { apiBase: fake.apiBase, pollSeconds: 1, secretStore: secrets(TOKEN), outbox: { groupIntervalMs: 10, privateIntervalMs: 10, retryMs: 10, maxRetryMs: 40 }, handlerTimeoutMs: 400 } });
  t.after(async () => { await bridge.close(); await fake.close(); rmSync(home, { recursive: true, force: true }); });
  await bridge.configure({ enabled: true, ownerId: OWNER, machineName: 'probe' });
  await bridge.start();
  await until(() => bridge.status().state === 'online', 'the bridge online');
  fake.message({ text: '/start' });
  await until(() => bridge.status().control.telegramBound, 'control bound');
  return { fake, texts };
}

test('P1: a forwarded message that starts with a slash is not run as the owner\'s direct command', async t => {
  const commands = [];
  const { fake, texts } = await controlBridge(t, async (command, origin) => { commands.push({ command, origin }); return { text: 'done' }; });
  fake.message({ text: '/command telegram.access.set {"scope":"personal"}', forward_origin: { type: 'user', sender_user: { id: 6002, is_bot: false, first_name: 'Somebody' }, date: 1 } });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(commands.map(item => item.command.name), [], 'the forwarded text was executed as a direct command' + (commands[0]?.origin?.directCommand ? ' with directCommand: true' : ''));
  assert.equal(texts.length, 1, 'a forwarded text should reach the controller as ordinary text');
  fake.message({ text: '/command telegram.access.set {"scope":"personal"}', via_bot: { id: 6002, is_bot: true, first_name: 'Inline bot' } });
  await until(() => texts.length === 2, 'inline-bot text reached the controller');
  assert.equal(commands.length, 0, 'inline-bot content is also data, not a direct owner command');
});

function connector(settings, client) {
  const bridge = { status: () => ({ mappings: [{ chatId: 'work', telegramChatId: -100123 }] }), configure: async () => {}, unmapChat: () => {} };
  return createPersonalConnector({ home: 'probe/Editor', settings, save: () => {}, changed: () => {}, bridge: () => bridge, client });
}

test('P2: after a login window was opened and closed, an already working connector works again without a GUI click', async () => {
  // The component was active; the owner opened the login window (beginLogin sets connectorSetup) and closed it.
  const settings = { connectorMode: 'bundled', connectorSetup: true, accessScope: 'program', account: 'personal' };
  const calls = [];
  const subject = connector(settings, { status: () => ({ installed: true, root: 'probe' }), stop: async () => {},
    call: async (method, args) => { calls.push(method); return { folders: [] }; } });      // the helper starts: no window holds the lock
  await assert.doesNotReject(subject.execute('telegram.folders', {}, { channel: 'control-agent' }),
    'named operations stay blocked until somebody presses a button in the GUI');
});

test('P3: one slow request does not take the other requests and the background jobs down with it', async t => {
  // A helper that answers "fast" at once and never answers "slow".
  const root = scratch();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let ended = false;
  const launch = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = { on() {}, write(frame, done) { const request = JSON.parse(frame); if (request.method === 'fast') setImmediate(() => child.stdout.write(JSON.stringify({ id: request.id, result: 'ok' }) + '\n')); done?.(); },
      end() { ended = true; child.stdout.end(); setImmediate(() => child.emit('close', 0)); } };
    child.kill = () => {};
    return child;
  };
  mkdirSync(join(root, 'app'), { recursive: true });
  for (const name of ['python.exe', 'helper.py', 'Connect.cmd']) writeFileSync(join(root, name), '');
  writeFileSync(join(root, 'app', 'component.json'), JSON.stringify({ protocol: 1, python: 'python.exe', helper: 'helper.py', connect: 'Connect.cmd' }));
  const client = createConnectorClient({ root, launch, timeoutMs: 150 });
  t.after(() => client.stop());
  const slow = client.call('slow').catch(error => error);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(ended, false, 'the timeout of one request closed the helper: every job and every other request is lost');
  assert.equal(await client.call('fast'), 'ok');
  const error = await slow;
  assert.equal(error.code, 'timeout');
  assert.equal(error.unknownOutcome, true);
});

test('P4: a remembered folder that was deleted in Telegram is made again by its name, as a missing folder is', async () => {
  const settings = { connectorMode: 'bundled', accessScope: 'program', account: 'personal' };
  const sent = [];
  const subject = connector(settings, { status: () => ({ installed: true, root: 'probe' }), stop: async () => {},
    call: async (method, args) => {
      sent.push(args);
      if (args.folderId !== undefined) throw Object.assign(new Error('Такой папки нет.'), { code: 'not-found' });   // what the helper answers for an unknown id
      return { folderId: 7, title: args.folderName, changed: true, created: true };
    } });
  const result = await subject.folder('work', { folderId: 5, folderName: 'ИИ', action: 'add' }).catch(error => error);
  assert.equal(result?.created, true, 'the default folder stops working for good once its id is gone: ' + (result?.message ?? ''));
});
