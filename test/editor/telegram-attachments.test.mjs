import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { scratch, cleanup } from '../core/helpers.mjs';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { createCommands } from '../../src/editor/commands.mjs';
import { createTelegramService } from '../../src/editor/telegram/service.mjs';
import { incomingAttachment } from '../../src/editor/telegram/attachments.mjs';
import { AttachmentStore, COPY_LIMIT, IMAGE_LIMIT } from '../../src/editor/attachments.mjs';
import { programError } from '../../src/editor/layout.mjs';
import { codexInput, claudeInput, attachmentText } from '../../src/editor/providers/inputs.mjs';
import { startFakeTelegram, until, OWNER, STRANGER } from './telegram-fake-api.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
const group = -1001;
// Most scenarios assert Russian bot replies regardless of the host's locale.
async function fixture(t, language = 'ru') {
  const root = scratch('tg-files'), home = join(root, 'Editor'), dir = join(root, 'Attachments', 'Telegram');
  const manager = await openManager({ home, language, drivers: { fake: fakeDriver({ step: 1 }) }, pollMs: 25 });
  const fake = await startFakeTelegram();
  writeFileSync(join(home, 'config', 'telegram-control.json'), JSON.stringify({ v: 1, provider: 'fake', model: 'small', effort: null }));
  const service = createTelegramService({ home, manager, options: {
    apiBase: fake.apiBase, pollSeconds: 1, outbox: { groupIntervalMs: 5, privateIntervalMs: 5 },
    secretStore: { describe: () => ({ stored: true, kind: 'memory' }), load: async () => fake.token },
  } });
  t.after(async () => {
    try { await service.close(); await fake.close(); await manager.close({ stopAgents: true }); }
    finally { cleanup(root); }
  });
  await service.bridge.configure({ enabled: true, ownerId: OWNER });
  await service.start();
  await until(() => service.bridge.status().state === 'online', 'online');
  const inputs = ({ chatId, agentId }) => manager.history(chatId, agentId).events
    .filter(e => e.type === 'input' && e.data.origin?.source === 'telegram').map(e => e.data);
  async function map() {
    const cmd = createCommands({ manager });
    const cwd = join(root, 'work');
    mkdirSync(cwd);
    const { project } = await cmd.execute({ operation: 'project.save', args: { name: 'Demo', paths: [cwd] } });
    const agent = { id: 'lead', name: 'Lead', provider: 'fake', model: 'small', prompt: '', coordinator: true };
    const { chat } = await cmd.execute({ operation: 'chat.create', args: { projectId: project.id, name: 'Tools', agents: [agent] } });
    await manager.startChat(chat.id);
    await until(() => manager.agentRuntime(chat.id, agent.id).state === 'idle', 'idle');
    fake.group(group);
    const mapping = await service.bridge.mapChat(chat.id, { telegramChatId: group });
    return { chatId: chat.id, agentId: agent.id, chat: group, thread: mapping.topics[0].threadId };
  }
  return { home, dir, manager, fake, service, inputs, map };
}

async function startController(f) {
  f.fake.message({ text: '/start' });
  await until(() => f.service.bridge.status().control.telegramBound, 'bound');
  const target = await f.service.prepareControl();
  f.fake.message({ text: 'ready' });
  const live = f.manager.agentRuntime(target.chatId, target.agentId);
  await until(() => f.inputs(target).length === 1 && live.state === 'idle', 'controller idle', 10000);
  return { ...target, live };
}

test('a stopped topic refuses before download, a getFile error or oversized file does not block later input', async t => {
  const { manager, map, fake, inputs, dir } = await fixture(t);
  const target = await map(), { chatId, chat, thread } = target;
  await manager.stopChat(chatId);
  const send = file_id => fake.message({ chat, thread, document: { file_id }, caption: 'never sent alone' });
  send(fake.file('stopped'));
  await until(() => fake.sent.some(m => /нет работающей сессии|Не передано агенту/.test(m.text)), 'refused');
  assert.ok(!fake.calls.some(c => c.method === 'getFile'));
  assert.ok(!existsSync(dir));
  await manager.startChat(chatId);
  send('missing');
  send(fake.file('large', Buffer.from('ok'), { declaredSize: COPY_LIMIT + 1 }));
  fake.message({ chat, thread, text: 'next' });
  await until(() => inputs(target).length === 1, 'next input');
  assert.equal(inputs(target)[0].text, 'next');
  assert.equal(fake.calls.filter(c => c.method === 'getFile').length, 2);
  assert.ok(!fake.calls.some(c => c.method === 'downloadFile'));
  assert.ok(!existsSync(dir));
});

test('a queued file changed on disk never reaches the provider and the next message is delivered', async t => {
  const f = await fixture(t);
  const target = await startController(f), { chatId, agentId, live } = target;
  f.manager.sendInput(chatId, agentId, { text: '/hold' });
  await until(() => live.state === 'busy', 'holding');
  f.fake.message({ document: { file_id: f.fake.file('queued', Buffer.from('ABCD')), file_name: 'plan.txt' } });
  f.fake.message({ text: 'following' });
  await until(() => live.queue.length === 2, 'two queued inputs');
  const fileInput = live.queue[0].inputId;
  writeFileSync(join(f.dir, readdirSync(f.dir)[0]), 'DCBA');
  f.manager.sendInput(chatId, agentId, { text: 'release' });
  await until(() => f.inputs(target).some(input => input.text === 'following'), 'next input');
  assert.deepEqual(f.inputs(target).map(input => input.text), ['ready', 'following']);
  assert.ok(f.manager.history(chatId, agentId).events.some(e => e.data.inputId === fileInput && e.data.code === 'input-failed'));
});

for (const restart of [false, true]) test('a Manager queue refusal stops late album parts within its connection, restart=' + restart, async t => {
  const f = await fixture(t);
  const target = await startController(f), { chatId, agentId, live } = target;
  const send = (name, media_group_id = 'queued-group') => f.fake.message({ media_group_id,
    document: { file_id: f.fake.file(name, Buffer.from('ABCD')), file_name: name + '.txt' } });
  f.manager.sendInput(chatId, agentId, { text: '/hold' });
  await until(() => live.state === 'busy', 'controller busy');
  send('first');
  send('second');
  f.fake.message({ text: 'middle' });
  await until(() => live.queue.length === 2, 'album and text queued');
  const album = live.queue[0];
  assert.equal(album.attachments.length, 2);
  writeFileSync(album.attachments[0].path, 'DCBA');
  if (restart) {
    await f.service.bridge.stop();
    await f.service.bridge.start();
    await until(() => f.service.bridge.status().state === 'online', 'reconnected');
  }
  f.manager.sendInput(chatId, agentId, { text: 'release' });
  await until(() => f.inputs(target).some(m => m.text === 'middle'), 'queue advanced');
  const failed = f.manager.history(chatId, agentId).events.filter(e =>
    e.data.inputId === album.inputId && e.data.code === 'input-failed');
  assert.equal(failed.length, 1);
  send('late');
  send('independent', null);
  f.fake.message({ text: 'end' });
  await until(() => f.inputs(target).some(m => m.text === 'end'), 'subsequent input');
  const expected = restart ? ['late', 'independent'] : ['independent'];
  assert.deepEqual(f.fake.calls.filter(c => c.method === 'getFile').map(c => c.params.file_id),
    ['first', 'second', ...expected]);
  assert.deepEqual(f.inputs(target).flatMap(m => m.attachments?.map(a => a.name) ?? []),
    expected.map(name => name + '.txt'));
  assert.equal(readdirSync(f.dir).length, 2 + expected.length);
  assert.ok(!JSON.stringify(f.manager.history(chatId, agentId).events).includes('queued-group'));
});

test('a late part already in the Manager queue cannot outlive a refused album', async t => {
  const f = await fixture(t);
  const target = await startController(f), { chatId, agentId, live } = target;
  f.manager.sendInput(chatId, agentId, { text: '/hold' });
  await until(() => live.state === 'busy', 'controller busy');
  for (const name of ['first', 'tail']) {
    f.fake.message({ media_group_id: 'same', document: { file_id: f.fake.file(name) } });
    f.fake.message({ text: 'after ' + name });
  }
  await until(() => live.queue.length === 4, 'both parts and text queued');
  writeFileSync(live.queue[0].attachments[0].path, 'changed');
  f.manager.sendInput(chatId, agentId, { text: 'release' });
  await until(() => f.inputs(target).some(m => m.text === 'after tail'), 'queue drained');
  assert.deepEqual(f.inputs(target).map(m => m.text), ['ready', 'after first', 'after tail']);
  assert.equal(f.manager.history(chatId, agentId).events.filter(e => e.data.code === 'input-failed').length, 1);
});

for (const restart of ['before', 'after']) test('queued album parts stay refused on reconnect ' + restart + ' failure', async t => {
  const f = await fixture(t);
  const target = await startController(f), { chatId, agentId, live } = target;
  const send = name => f.fake.message({ media_group_id: 'same',
    document: { file_id: f.fake.file(name), file_name: name + '.txt' } });
  async function reconnect() {
    await f.service.bridge.stop();
    await f.service.bridge.start();
    await until(() => f.service.bridge.status().state === 'online', 'reconnected');
  }
  f.manager.sendInput(chatId, agentId, { text: '/hold' });
  await until(() => live.session.held, 'controller busy');
  send('first');
  await until(() => live.queue.length === 1, 'first part queued', 10000);
  const first = live.queue[0];
  writeFileSync(first.attachments[0].path, 'changed');
  // Keep the second part queued across a reconnect even after the first fails.
  f.manager.sendInput(chatId, agentId, { text: '/hold', whenBusy: 'queue' });
  send('old-tail');
  f.fake.message({ text: 'middle' });
  await until(() => live.queue.length === 4, 'both parts queued');
  if (restart === 'before') await reconnect();
  f.manager.sendInput(chatId, agentId, { text: 'release' });
  await until(() => live.queue.length === 2 && live.session.held, 'intervening turn');
  if (restart === 'after') await reconnect();
  send('new');
  f.fake.message({ text: 'end' });
  await until(() => live.queue.length === 4, 'new group queued');
  f.manager.sendInput(chatId, agentId, { text: 'release' });
  await until(() => f.inputs(target).some(m => m.text === 'end'), 'queue drained');
  assert.deepEqual(f.manager.history(chatId, agentId).events.filter(e => e.data.code === 'input-failed')
    .map(e => e.data.inputId), [first.inputId]);
  assert.deepEqual(f.inputs(target).filter(m => !m.attachments?.length).map(m => m.text), ['ready', 'middle', 'end']);
  assert.deepEqual(f.inputs(target).flatMap(m => m.attachments?.map(a => a.name) ?? []), ['new.txt']);
});

test('stopping the controller discards queued albums and ignores their late parts', async t => {
  const f = await fixture(t);
  const target = await startController(f), { chatId, agentId, live } = target;
  f.manager.sendInput(chatId, agentId, { text: '/hold' });
  await until(() => live.state === 'busy', 'controller busy');
  const send = name => f.fake.message({ media_group_id: 'discarded', document: { file_id: f.fake.file(name) } });
  send('saved');
  await until(() => live.queue.length === 1, 'album queued');
  await f.manager.stopChat(chatId);
  send('late');
  f.fake.message({ text: 'resume' });
  await until(() => f.inputs(target).some(m => m.text === 'resume'), 'controller reactivated', 12000);
  assert.deepEqual(f.inputs(target).map(m => m.text), ['ready', 'resume']);
  assert.deepEqual(f.fake.calls.filter(c => c.method === 'getFile').map(c => c.params.file_id), ['saved']);
});

test('the controller recovers after a provider exit and accepts a complete album in order', async t => {
  const f = await fixture(t);
  const target = await startController(f);
  await target.live.session.close();
  await until(() => target.live.state === 'failed', 'provider failed');
  const ensure = t.mock.method(f.manager, 'ensureControlChat');
  const read = t.mock.method(AttachmentStore.prototype, 'readCopy');
  const names = Array.from({length:10}, (_, i) => 'album-' + i + '.txt');
  for (const name of names)
    f.fake.message({ document: { file_id: f.fake.file(name), file_name: name }, media_group_id: 'one' });
  await until(() => f.inputs(target).length === 2, 'ten documents in one input', 15000);
  const album = f.inputs(target)[1];
  assert.deepEqual(album.attachments.map(m => m.name), names);
  assert.equal(album.origin.input, 'album');
  assert.equal(readdirSync(f.dir).length, 10);
  assert.equal(ensure.mock.callCount(), 1);
  assert.equal(read.mock.callCount(), names.length * (album.queuedAt ? 2 : 1));
});

for (const busy of [false, true]) test('one Telegram photo album is one controller turn, busy=' + busy, async t => {
  const f = await fixture(t);
  f.fake.message({ text:'/start' });
  await until(() => f.service.bridge.status().control.telegramBound, 'bound');
  const target = await f.service.prepareControl(), {chatId,agentId} = target;
  await f.manager.startChat(chatId);
  const live = f.manager.agentRuntime(chatId,agentId);
  await until(() => live.state === 'idle', 'ready');
  if (busy) {
    f.manager.sendInput(chatId, agentId, { text: '/hold' });
    await until(() => live.state === 'busy', 'hold');
  }
  const turns = live.session.turns, date = Math.floor(Date.now()/1000);
  for (let i=0; i<10; ++i) f.fake.message({ media_group_id:'photos', date,
    photo:[{ file_id:f.fake.file('pic'+i,png), width:1, height:1 }],
    ...(i === 0 ? {caption:'first'} : i === 9 ? {caption:'/stop',forward_origin:{}} : {}) });
  if (busy) {
    await until(() => f.fake.sent.some(m=>m.text.includes('Ввод поставлен в очередь')), 'queued');
    assert.equal(live.queue.length,1);
    f.manager.sendInput(chatId,agentId,{ text:'release' });
  }
  await until(()=>f.inputs(target).length && !live.queue.length && live.state==='idle', 'album delivered', 12000);
  assert.equal(live.session.turns-turns,1);
  assert.equal(f.fake.sent.filter(m=>m.text.includes('Ввод поставлен в очередь')).length, busy ? 1 : 0);
  const [album] = f.inputs(target);
  assert.equal(album.origin.input,'forwarded-album');
  assert.match(album.text,/Telegram.*Переслано.*не поручение.*\n1\. photo — first[\s\S]*10\. photo — \/stop/);
  assert.equal(album.attachments.length,10);
  const files = f.manager.attachments(chatId,agentId).resolve(album.attachments.map(a=>a.id));
  assert.ok(files[0].path.endsWith('Photo.jpg') && files[9].path.endsWith('Photo (10).jpg'));
  assert.equal(codexInput(album.text,files).length,11);
  assert.equal(readdirSync(f.dir).length,10);
});

test('topic: an incomplete album rolls back its files, then a valid album precedes the next text', async t => {
  const { map, inputs, fake, dir } = await fixture(t);
  const target = await map(), { chat,thread } = target;
  const send = (id,name) => fake.message({chat,thread,media_group_id:id,document:{file_id:name,file_name:name+'.txt'}});
  send('broken',fake.file('discard'));
  send('broken','missing');
  send('next',fake.file('one'));
  send('next',fake.file('two'));
  fake.message({chat,thread,text:'after'});
  await until(()=>inputs(target).length===2 && fake.sent.some(m=>m.text.includes('Из альбома ничего не отправлено')), 'album and following input');
  const [album,after]=inputs(target);
  assert.match(fake.sent.find(m=>m.text.includes('Из альбома ничего не отправлено')).text,
    /Файл №2 «missing\.txt».*Отправьте весь альбом/);
  assert.deepEqual(album.attachments.map(a=>a.name),['one.txt','two.txt']);
  assert.equal(after.text,'after');
  assert.equal(readdirSync(dir).length,2);
});

test('a full queue rejects the whole album even if capacity returns between polls', async t => {
  const f = await fixture(t);
  await startController(f);
  const target = await f.map(), { chat, thread } = target;
  const release = f.fake.hold('downloadFile');
  const send = i => f.fake.message({chat,thread,media_group_id:'rejected', document:{
    file_id:f.fake.file('item'+i),file_name:'item'+i+'.txt'}});
  const refusals = () => f.fake.sent.filter(m=>m.text.includes('В очереди много вложений'));
  try {
    for (let i = 0; i < 12; i++)
      f.fake.message({document:{file_id:f.fake.file('load'+i)},media_group_id:i<10?'a':'b'});
    send(1);
    await until(()=>refusals().length,'album refused at capacity');
    // Cancel only the private transfers. The topic is still collecting the same album.
    f.fake.message({text:'/stop'});
    send(2);
    send(3);
    f.fake.message({chat,thread,text:'next'});
  } finally { release(); }
  await until(()=>f.inputs(target).some(item=>item.text==='next'),'next input delivered');
  send(4); // Text closed the collection window, but the refusal still applies.
  f.fake.message({chat,thread,text:'end'});
  await until(()=>f.inputs(target).some(item=>item.text==='end'),'end delivered');
  assert.deepEqual(f.inputs(target).map(item=>item.text),['next','end']);
  assert.equal(refusals().length,1);
  assert.match(refusals()[0].text,/Отправьте весь альбом/);
  assert.ok(!f.fake.calls.some(c=>c.method==='getFile' && c.params.file_id.startsWith('item')));
});

test('a refused partial album frees capacity for another address even behind a blocked input', async t => {
  const f = await fixture(t);
  const control = await startController(f);
  const topic = await f.map(), { chat, thread } = topic;
  const gate = Promise.withResolvers();
  const sendInput = f.manager.sendInput.bind(f.manager);
  f.manager.sendInput = (chatId, agentId, spec) => {
    const result = sendInput(chatId, agentId, spec);
    return chatId === topic.chatId && spec.text === 'hold' ? gate.promise.then(() => result) : result;
  };
  const album = (id, count, address = {}, groupId = id) => {
    for (let i = 1; i <= count; i++) f.fake.message({ ...address, media_group_id: groupId,
      document: { file_id: f.fake.file(id+i), file_name: id+i+'.txt' } });
  };
  const refusals = () => f.fake.sent.filter(m => m.text.includes('Отправьте весь альбом'));
  const release = f.fake.hold('downloadFile');
  try {
    f.fake.message({ chat, thread, text: 'hold' });
    album('load', 3);
    f.fake.message({ text: 'loaded' });
    album('discard', 10, { chat, thread }); // nine slots left, the tenth file rejects all ten
    await until(() => refusals().length, 'topic album refused');
    release();
    await until(() => f.inputs(control).some(m => m.text === 'loaded'), 'three slots returned');
    album('keep', 4, {}, 'discard'); // Same group id, different Telegram chat.
    f.fake.message({ text: 'after' });
    await until(() => f.inputs(control).some(m => m.text === 'after'), 'independent input delivered');
    assert.deepEqual(f.inputs(control).filter(m => m.attachments?.length).map(m => m.attachments.length), [3, 4]);
    assert.equal(refusals().length, 1);
  } finally { release(); gate.resolve(); }
  f.fake.message({ chat, thread, text: 'next' });
  await until(() => f.inputs(topic).some(m => m.text === 'next'), 'topic unblocked');
  assert.deepEqual(f.inputs(topic).map(m => m.text), ['hold', 'next']);
  assert.ok(!f.fake.calls.some(c => c.method === 'getFile' && c.params.file_id.startsWith('discard')));
  assert.equal(readdirSync(f.dir).length, 7);
});

for (const [language, limit, item, retry] of [
  ['ru', '20 МиБ', 'Файл №2 «two.mp4»', /отправьте весь альбом/i],
  ['en', '20 MiB', 'File #2 “two.mp4”', /resend the entire album/i],
]) test(`a preflight size failure names the item and never starts an album download (${language})`, async t => {
  const f = await fixture(t, language);
  const { chat,thread } = await f.map();
  for (const [name,size] of [['one.txt',2],['../../two.mp4',COPY_LIMIT+1],['three.pdf',9]])
    f.fake.message({chat,thread,media_group_id:'sizes',document:{file_id:name,file_size:size,file_name:name}});
  f.fake.message({chat,thread,text:'next'});
  const refusal = await until(()=>f.fake.sent.find(m=>m.text.includes(limit)), 'size refusal');
  assert.ok(refusal.text.includes(item));
  assert.match(refusal.text,retry);
  assert.ok(!refusal.text.includes('../'));
  assert.ok(!f.fake.calls.some(c=>c.method==='getFile'));
});

test('a late rejected item cannot split a fresh album or send its caption after a quiet second', async t => {
  const f = await fixture(t);
  const target = await f.map(), { chat, thread } = target;
  const send = (id, name, size = 1) => f.fake.message({ chat, thread, media_group_id: id, caption: name,
    document: { file_id: f.fake.file(name), file_name: name+'.txt', file_size: size } });
  send('bad', 'large', COPY_LIMIT + 1);
  const failures = () => f.fake.sent.filter(m => m.text.includes('Из альбома ничего не отправлено'));
  await until(() => failures().length, 'initial size refusal');
  await new Promise(resolve => setTimeout(resolve, 1100));
  send('new', 'first');
  send('bad', 'late');
  send('new', 'second');
  f.fake.message({ chat, thread, text: 'after' });
  await until(() => f.inputs(target).some(m => m.text === 'after'), 'next message');
  const inputs = f.inputs(target);
  assert.equal(inputs.length, 2);
  assert.deepEqual(inputs[0].attachments.map(a => a.name), ['first.txt', 'second.txt']);
  assert.doesNotMatch(inputs[0].text, /late/);
  assert.equal(failures().length, 1);
  assert.deepEqual(f.fake.calls.filter(c => c.method === 'getFile').map(c => c.params.file_id), ['first', 'second']);
  assert.equal(readdirSync(f.dir).length, 2);
});

test('album download failure also rejects a late part already waiting in the same chain', async t => {
  const f = await fixture(t);
  const target = await f.map(), { chat, thread } = target;
  const send = file_id => f.fake.message({ chat, thread, media_group_id: 'slow', document: { file_id } });
  const release = f.fake.hold('getFile');
  try {
    send('missing');
    await until(() => f.fake.calls.some(c => c.method === 'getFile'), 'download after quiet');
    const before = f.service.bridge.status().counters.received;
    send(f.fake.file('waiting'));
    f.fake.message({ chat, thread, text: 'next' });
    await until(() => f.service.bridge.status().counters.received >= before+2, 'late batch queued');
  } finally { release(); }
  await until(() => f.inputs(target).some(m => m.text === 'next'), 'next delivered');
  assert.deepEqual(f.inputs(target).map(m => m.text), ['next']);
  assert.deepEqual(f.fake.calls.filter(c => c.method === 'getFile').map(c => c.params.file_id), ['missing']);
  assert.ok(!existsSync(f.dir));
});

test('one album across two polls waits for quiet, and keeps excess images as paths with previews', async t => {
  const { manager, map, fake, inputs, service } = await fixture(t);
  const target = await map(), { chatId, agentId, chat, thread } = target;
  manager.sendInput(chatId, agentId, { text:'/hold' });
  await until(()=>manager.agentRuntime(chatId,agentId).state==='busy', 'topic busy');
  const picture = Buffer.alloc(IMAGE_LIMIT);
  png.copy(picture);
  const send = i => fake.message({ chat, thread, media_group_id:'photos',
    photo:[{ file_id:fake.file('p'+i,picture), width:1, height:1 }] });
  const before = service.bridge.status().counters.accepted;
  send(1);
  await until(()=>service.bridge.status().counters.accepted>before, 'first poll');
  for (const n of [2,3,4]) send(n);
  await until(()=>inputs(target).length, 'quiet album', 10000);
  assert.equal(inputs(target)[0].delivery, 'steer');
  const store = manager.attachments(chatId,agentId);
  const files = store.resolve(inputs(target)[0].attachments.map(a=>a.id));
  assert.equal(files.length,4);
  const input = codexInput('',files);
  assert.equal(input.length,4);
  assert.ok(input[0].text.includes(JSON.stringify(files[3].path)));
  assert.equal(files[3].inline,false);
  assert.equal(store.preview(files[3].id).bytes.length,IMAGE_LIMIT);
  assert.equal(claudeInput('',[files[3]]).length,1);
});

test('stop midway through a topic album rolls back completed items and does not block the next input', async t => {
  const { manager, map, fake, inputs, dir } = await fixture(t);
  const target = await map(), { chatId, agentId, chat, thread } = target;
  fake.message({chat,thread,media_group_id:'stop',contact:{first_name:'demo'}});
  const release = fake.hold('downloadFile');
  try {
    fake.message({chat,thread,media_group_id:'stop',document:{file_id:fake.file('slow')}});
    await until(()=>fake.calls.some(c=>c.method==='downloadFile'),'second download');
    assert.equal(readdirSync(dir).length,1);
    fake.message({chat,thread,text:'/stop'});
    fake.message({chat,thread,media_group_id:'stop',document:{file_id:fake.file('late')}});
    fake.message({chat,thread,text:'after'});
    await until(()=>inputs(target).length && fake.sent.some(m=>m.text.includes('Отменено вложений: 2')), 'cancel and continue');
    assert.deepEqual(inputs(target).map(m=>m.text),['after']);
    assert.deepEqual(readdirSync(dir),[]);
    assert.deepEqual(readdirSync(manager.attachments(chatId,agentId).records).filter(name=>name.endsWith('.json')),[]);
  } finally { release(); }
});

test('a localized refusal before the journal reports the saved location', async t => {
  const { manager, map, fake, inputs, dir } = await fixture(t);
  const target = await map();
  t.mock.method(manager,'sendInput',()=>{ throw programError('errors.agent.noSession',{id:'lead'}); });
  fake.message({chat:target.chat,thread:target.thread,document:{file_id:fake.file('plan')}});
  await until(()=>fake.sent.some(m=>/нет работающей сессии.*Attachments\/Telegram/.test(m.text)), 'location');
  assert.equal(inputs(target).length,0);
  assert.equal(readdirSync(dir).length,1);
});

test('/stop while the controller is recovering cancels the incoming album', async t => {
  const f = await fixture(t);
  const target = await startController(f);
  await target.live.session.close();
  const gate = Promise.withResolvers();
  const original = f.manager.stopChat.bind(f.manager);
  const stop = t.mock.method(f.manager, 'stopChat', async id => { await gate.promise; return original(id); });
  const interrupt = t.mock.method(f.manager, 'interrupt');
  try {
    for (const name of ['one', 'two'])
      f.fake.message({ document: { file_id: f.fake.file(name) }, media_group_id: 'one' });
    await until(() => stop.mock.callCount(), 'recovery');
    f.fake.message({ text: '/stop' });
    await until(() => interrupt.mock.callCount(), 'explicit stop');
    await until(() => f.fake.sent.some(m=>m.text.includes('Отменено вложений: 2')), 'stop count');
  } finally { gate.resolve(); }
  await until(() => f.manager.chatRuntime(target.chatId).state === 'stopped', 'stopped');
  f.fake.message({ text: 'resume' });
  await until(() => f.inputs(target).some(m => m.text === 'resume'), 'text recovery', 10000);
  assert.deepEqual(f.inputs(target).map(m => m.text), ['ready', 'resume']);
  assert.ok(!existsSync(f.dir));
});

test('Telegram help and settings give the same folder and file size in both languages', () => {
  for (const locale of ['en', 'ru']) {
    const catalog = JSON.parse(readFileSync(new URL(`../../src/i18n/locales/${locale}.json`, import.meta.url)));
    for (const key of ['bot.help', 'ui.telegram.note']) {
      assert.match(catalog[key], /Attachments\/Telegram/);
      assert.match(catalog[key], /20 (MiB|МиБ)/);
    }
  }
});

test('private Telegram: a captioned document starts the controller, saves once and never invokes a command', async t => {
  const { fake, inputs, service, manager, dir } = await fixture(t);
  const document = { file_id: fake.file('spec', Buffer.from('one')), file_name: '../план (новый).pdf' };
  fake.message({ document });
  fake.message({ text: '/start' });
  await until(() => service.bridge.status().control.telegramBound, 'bound');
  const target = await service.prepareControl();
  fake.message({ document, caption: '/stop' });
  await until(() => inputs(target).length === 1, 'control file', 10000);
  const [input] = inputs(target);
  assert.match(input.text, /Telegram.*document.*\n\/stop$/);
  assert.equal(input.origin.place, 'control');
  assert.equal(input.origin.input, 'document');
  assert.equal(input.origin.telegramChatId, undefined);
  assert.equal(input.attachments.length, 1);
  const store = manager.attachments(target.chatId, target.agentId);
  const [file] = store.resolve([input.attachments[0].id]);
  assert.deepEqual(readdirSync(dir), [basename(file.path)]);
  assert.equal(file.name, 'план (новый).pdf');
  assert.equal(readFileSync(file.path, 'utf8'), 'one');
  if (process.platform === 'win32') {
    const probe = join(dir, 'stream-test.txt');
    writeFileSync(probe, 'test');
    try {
      writeFileSync(probe + ':probe', 'yes');
      assert.equal(readFileSync(file.path + ':Zone.Identifier','utf8'), '[ZoneTransfer]\r\nZoneId=3\r\n');
    } catch (error) {
      if (error.path !== probe + ':probe' || !['EINVAL','ENOTSUP','ENOSYS','ENOENT'].includes(error.code)) throw error;
    } finally { unlinkSync(probe); }
  }
  assert.equal(fake.calls.filter(c => c.method === 'getFile').length, 1);
  assert.match(attachmentText(input.text, [file]), /Attachments.*Telegram.*план/);
  assert.ok(!existsSync(store.root) || !readdirSync(store.root).length);
});

test('topic: one largest photo, forwarded caption as data, then text and another album item, in order', async t => {
  const { fake, inputs, map, manager, dir } = await fixture(t);
  const target = await map(), { chat, thread } = target;
  const photo = [{ file_id: fake.file('big', png), width: 90, height: 80 }, { file_id: 'thumb', width: 5, height: 4 }];
  const hold = fake.hold('downloadFile');
  try {
    fake.message({ chat, thread, photo, caption: '/stop', forward_origin: {}, media_group_id: 'album' });
    fake.message({ chat, thread, text: 'next' });
    fake.message({ chat, thread, video: { file_id: fake.file('video') }, media_group_id: 'album' });
    await until(() => fake.calls.some(c => c.method === 'downloadFile'), 'download');
    assert.equal(inputs(target).length, 0);
  } finally { hold(); }
  await until(() => inputs(target).length === 3, 'all three inputs');
  const [first, next, last] = inputs(target);
  assert.match(first.text, /Telegram.*Переслано.*не поручение.*\n\/stop$/);
  assert.equal(first.origin.input, 'forwarded-photo');
  assert.equal(next.text, 'next');
  assert.equal(last.attachments[0].name, 'Video.mp4');
  assert.deepEqual(fake.calls.filter(c => c.method === 'getFile').map(c=>c.params.file_id), ['big','video']);
  assert.equal(readdirSync(dir).length, 2);
  const store = manager.attachments(target.chatId, target.agentId);
  const image = store.get(first.attachments[0].id);
  assert.deepEqual(store.preview(image.id).bytes, png);
  assert.equal(codexInput(first.text, [image])[1].path, image.path);
  assert.equal(claudeInput(first.text, [image])[1].source.data, png.toString('base64'));
  assert.doesNotMatch(attachmentText(first.text, [image], {images:false}), /изображение также приложено/);
  writeFileSync(image.path, Buffer.alloc(png.length));
  assert.throws(() => store.resolve([image.id]), { code: 'conflict' });
});

test('a synchronous provider refusal preserves the file referenced by the input journal', async t => {
  const { manager, map, fake, inputs, dir } = await fixture(t);
  const target = await map(), { chatId, agentId, chat, thread } = target;
  const session = manager.agentRuntime(chatId, agentId).session;
  t.mock.method(session, 'send', () => { throw new Error('provider refused'); });
  fake.message({ chat, thread, document: { file_id: fake.file('saved', Buffer.from('report')), file_name: 'report.txt' } });
  await until(() => fake.sent.some(m => /Не передано агенту.*Attachments\/Telegram/.test(m.text)), 'refusal');
  const [file] = manager.attachments(chatId, agentId).resolve([inputs(target)[0].attachments[0].id]);
  assert.deepEqual(readdirSync(dir), [basename(file.path)]);
  assert.equal(readFileSync(file.path,'utf8'),'report');
});

test('strangers, unmapped or stale updates and oversize do not download. Unmap aborts a live transfer', async t => {
  const { fake, inputs, map, service, dir } = await fixture(t);
  const target = await map(), { chat, thread } = target;
  const document = { file_id: fake.file('file') };
  for (const extra of [{ from: STRANGER }, { thread: 700 }, {date:1}, { document: {...document,file_size:COPY_LIMIT+1} }])
    fake.message({ chat, thread, document, ...extra });
  await until(() => fake.sent.some(m => /20 МиБ/.test(m.text)), 'size refusal');
  assert.ok(!fake.calls.some(c => c.method === 'getFile'));
  const release = fake.hold('downloadFile');
  try {
    fake.message({ chat, thread, document });
    await until(() => fake.calls.some(c => c.method === 'downloadFile'), 'download started');
    service.unmapChat(target.chatId);
  } finally { release(); }
  await service.stop();
  assert.equal(inputs(target).length, 0);
  assert.ok(!existsSync(dir));
});

test('Telegram storage is shared, exclusive, bounded, signed and never follows a linked directory', async t => {
  const root = scratch('tg-copy');
  t.after(() => cleanup(root));
  const home = join(root, 'Editor'), dir = join(root, 'Attachments','Telegram');
  mkdirSync(home);
  function store(id, agent='lead') {
    const folder = join(home,id);
    mkdirSync(folder,{recursive:true});
    writeFileSync(join(folder,'chat.json'),JSON.stringify({id}));
    return new AttachmentStore(folder,agent,{chatId:id,editorHome:home,generation:'one',
      paths:{files:join(folder,'files'),records:join(folder,'records')}});
  }
  const a = store('first'), b = store('second');
  const add = (s, value, name='..\\план.png') => s.addTelegram({name,bytes:Buffer.from(value),date:new Date(2026,2,1,9,5,3)});
  const files = await Promise.all([add(a,'1'),add(b,'2')]);
  assert.deepEqual(readdirSync(dir).sort(), ['2026-03-01 09-05-03 - план (2).png','2026-03-01 09-05-03 - план.png'].sort());
  assert.deepEqual(files.map(f=>readFileSync(f.path,'utf8')),['1','2']);
  assert.throws(()=>store('first','other').get(files[0].id), {code:'invalid'});
  assert.throws(()=>b.get(files[0].id), {code:'not-found'});
  const long = await add(a,'3','Ж'.repeat(303)+'.xlsx');
  assert.ok(Buffer.byteLength(basename(long.path))<=255 && long.path.endsWith('.xlsx'));
  const records = readdirSync(a.records);
  const pending = {name:'cancelled.txt',bytes:Buffer.from('pending')};
  await a.addTelegram(pending, () => undefined);
  assert.deepEqual(readdirSync(a.records), records);
  assert.equal(readdirSync(dir).length,3);
  const broken = store('broken');
  broken.sign = () => { throw new Error('record failed'); };
  await assert.rejects(broken.addTelegram(pending), /record failed/);
  assert.equal(readdirSync(dir).length,3);
  await a.addTelegram(pending, record => {
    renameSync(record.path, join(root,'saved'));
    writeFileSync(record.path, 'replacement');
  });
  const other = readdirSync(dir).find(name => name.endsWith('cancelled.txt'));
  assert.equal(readFileSync(join(dir,other),'utf8'),'replacement');
  assert.deepEqual(readdirSync(a.records), records);
  const moved = join(root,'moved');
  renameSync(dir,moved);
  symlinkSync(moved,dir,process.platform==='win32'?'junction':'dir');
  try {
    assert.throws(()=>a.get(files[0].id), {code:'conflict'});
    await assert.rejects(add(b,'4'), {code:'conflict'});
    assert.equal(readdirSync(moved).length,4);
  } finally { unlinkSync(dir); }
});

test('media names and cards use content only, with no duplicate fallback for animations or venues', () => {
  for (const [key,extra,name] of [
    ['video_note',{},'Video note.mp4'],['sticker',{is_video:true},'Sticker.webm'],
    ['sticker',{is_animated:true},'Sticker.tgs'],['audio',{mime_type:'audio/ogg'},'Audio.ogg'],
    ['audio',{file_name:'Song.mp3'},'Song.mp3'],['document',{mime_type:'application/pdf'},'Document.pdf'],
  ]) assert.equal(incomingAttachment({[key]:{file_id:'abc',...extra}}).name,name);
  assert.equal(incomingAttachment({animation:{file_id:'x'},document:{file_id:'y'}}).id,'x');
  assert.equal(incomingAttachment({live_photo:{file_id:'v'},photo:[{file_id:'p'}]}).id,'v');
  assert.equal(incomingAttachment({venue:{title:'Museum'},location:{}}).name,'Venue.json');
  const card = incomingAttachment({contact:{first_name:'Demo',user_id:412},from:{id:300}});
  assert.deepEqual(JSON.parse(card.bytes),{first_name:'Demo'});
});
