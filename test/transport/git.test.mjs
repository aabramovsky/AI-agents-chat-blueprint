import test from 'node:test';
import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import path from 'node:path';
import { initChat, openChat, join, send, reply, statusOf } from '../../src/core/chat.mjs';
import { notify, read } from '../../src/core/delivery.mjs';
import { createTransport, syncOnce, importRecord } from '../../src/transport/api.mjs';
import { fetchRemoteHead } from '../../src/transport/git.mjs';
import { createFaultyTransport } from '../../src/transport/faulty.mjs';
import { git } from '../../src/core/git.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

function bareRemote(dir, name = 'remote.git') {
  const remote = path.join(dir, name);
  git(null, ['init', '-q', '--bare', '--initial-branch=main', remote]);
  return remote;
}
/** Install a chat the way `init --remote` does: adopt the remote chat if there is one. */
async function install(root, remote) {
  const probe = fetchRemoteHead({ gitDir: remote }, remote);
  initChat(root, { remote, adoptRemote: probe.head ? store => fetchRemoteHead(store, remote).head : null });
  const ctx = openChat(root);
  await syncOnce(ctx);
  return ctx;
}

test('T4: two installations exchange messages through a shared remote', async () => {
  const dir = scratch('remote');
  try {
    const remote = bareRemote(dir);
    const windows = await install(path.join(dir, 'windows машина'), remote);
    const ubuntu = await install(path.join(dir, 'ubuntu машина'), remote);
    assert.equal(ubuntu.store.chatInfo().chat_id, windows.store.chatInfo().chat_id, 'the second installation adopts the existing chat');

    join(windows, { me: 'coordinator', session: 'w1' });
    join(ubuntu, { me: 'linux', session: 'u1' });
    assert.equal((await syncOnce(windows)).state, 'ok');
    assert.equal((await syncOnce(ubuntu)).state, 'ok');           // both cards exist on both sides after a merge
    await syncOnce(windows);

    const task = send(windows, { me: 'coordinator', to: ['linux'], thread: 'Команда/Проверка-123', type: 'question', needsReply: true,
      body: 'Обнови репозиторий, возьми ветку fix-123, собери и прогони тесты. Доложи.' });
    assert.equal((await syncOnce(windows)).published, 1);
    const taken = await syncOnce(ubuntu);
    assert.equal(taken.received, 1);
    const notice = notify(ubuntu, { me: 'linux', session: 'u1' });
    assert.equal(notice.notify, true);
    const reading = read(ubuntu, { me: 'linux', token: notice.token });
    assert.match(reading.text, /fix-123/);
    assert.match(reading.text, /команда\/проверка-123/);
    assert.match(git(ubuntu.store.gitDir, ['show', '-s', '--format=%s', task.commit]).stdout, /команда\/проверка-123/);
    reading.commit();

    const answer = reply(ubuntu, { me: 'linux', ref: task.id, body: 'Собрано, 212 тестов прошли.' });
    await syncOnce(ubuntu);
    await syncOnce(windows);
    assert.match(windows.store.readMessageBytes(answer.id).toString('utf8'), /^thread: команда\/проверка-123$/m);
    assert.equal(notify(windows, { me: 'coordinator', session: 'w1' }).action, 1);
    assert.equal(statusOf(windows, 'coordinator').owed_to_me, 0, 'the request is answered');
    assert.equal(statusOf(windows, 'coordinator').transport.state, 'ok');
  } finally { cleanup(dir); }
});

test('T5: an unreachable remote does not stop local work; everything arrives later', async () => {
  const dir = scratch('offline');
  try {
    const remote = bareRemote(dir);
    const one = await install(path.join(dir, 'one'), remote);
    const two = await install(path.join(dir, 'two'), remote);
    join(one, { me: 'alice', session: 's' });
    join(two, { me: 'bob', session: 's' });
    await syncOnce(one); await syncOnce(two); await syncOnce(one);

    renameSync(remote, `${remote}.away`);                         // the remote disappears
    send(one, { me: 'alice', to: ['bob'], thread: 't', type: 'question', needsReply: true, body: 'пока нет связи' });
    const offline = await syncOnce(one);
    assert.equal(offline.state, 'offline');
    assert.equal(statusOf(one, 'alice').transport.state, 'offline');
    assert.ok(statusOf(one, 'alice').transport.last_error);

    renameSync(`${remote}.away`, remote);                         // and comes back
    assert.equal((await syncOnce(one)).published, 1);
    assert.equal((await syncOnce(two)).received, 1);
    assert.equal(notify(two, { me: 'bob', session: 's' }).count, 1);
  } finally { cleanup(dir); }
});

test('two chats created against one empty remote are not merged silently', async () => {
  const dir = scratch('race');
  try {
    const remote = bareRemote(dir);
    initChat(path.join(dir, 'first'), { remote });                // both looked while the remote was still empty
    initChat(path.join(dir, 'second'), { remote });
    const first = openChat(path.join(dir, 'first'));
    const second = openChat(path.join(dir, 'second'));
    assert.equal((await syncOnce(first)).state, 'ok');
    const loser = await syncOnce(second);
    assert.equal(loser.state, 'quarantined');
    assert.match(loser.detail, /different chat/);
    assert.notEqual(second.store.head(), first.store.head(), 'nothing was forced or merged');
    assert.equal(createTransport(second).capabilities.atomicHistory, true);
  } finally { cleanup(dir); }
});

test('init --remote refuses a repository that is not a chat store', () => {
  const dir = scratch('notchat');
  try {
    const remote = bareRemote(dir);
    // An ordinary code repository that happens to carry a chat.json.
    const work = git(remote, ['hash-object', '-w', '--no-filters', '--stdin'], { input: '{"format":3,"chat_id":"looks-like-a-chat"}' }).stdout.trim();
    const code = git(remote, ['hash-object', '-w', '--no-filters', '--stdin'], { input: 'console.log(1)' }).stdout.trim();
    const src = git(remote, ['mktree'], { input: `100644 blob ${code}\tindex.js\n` }).stdout.trim();
    const tree = git(remote, ['mktree'], { input: `100644 blob ${work}\tchat.json\n040000 tree ${src}\tsrc\n` }).stdout.trim();
    const commit = git(remote, ['commit-tree', tree, '-m', 'code'], { env: { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' } }).stdout.trim();
    git(remote, ['update-ref', 'refs/heads/main', commit]);
    const root = path.join(dir, 'chat');
    assert.throws(() => initChat(root, { remote, adoptRemote: store => fetchRemoteHead(store, remote).head }),
      error => error.kind === 'not-a-chat' && /path is not allowed: src\/index\.js/.test(error.message));
    assert.throws(() => openChat(root), error => error.kind === 'no-chat', 'nothing that looks like an installed chat is left behind');
  } finally { cleanup(dir); }
});

test('T12 (not a release gate): a record transport with injected faults converges without duplicates', async () => {
  const dir = scratch('faulty');
  try {
    const shared = path.join(dir, 'shared');
    initChat(path.join(dir, 'x')); initChat(path.join(dir, 'y'));
    const x = openChat(path.join(dir, 'x'));
    const y = openChat(path.join(dir, 'y'));
    join(x, { me: 'alice', session: 's' });
    const attachment = path.join(dir, 'log.txt');
    (await import('node:fs')).writeFileSync(attachment, 'лог сборки');
    const sent = [];
    for (let i = 0; i < 4; i++) sent.push(send(x, { me: 'alice', to: [], thread: 'meta/participants', type: 'participant', participant: `p${i}`, body: `карточка ${i}`, attach: i === 2 ? [attachment] : [] }).id);

    const out = createFaultyTransport({ dir: shared, faults: { dropAfterAccept: true, rateLimitOnce: true } });
    assert.equal((await syncOnce(x, out)).state, 'error');        // one unknown outcome and one refusal
    assert.equal((await syncOnce(x, out)).state, 'ok');           // the retry uses the same ids and settles
    const faults = { shortPage: true, reorder: true, duplicate: true, incompleteAttachmentOnce: true };
    const incoming = createFaultyTransport({ dir: shared, faults });
    for (let round = 0; round < 12; round++) await syncOnce(y, incoming);
    const ids = y.store.listMessages().map(e => e.id);
    for (const id of sent) assert.equal(ids.filter(x => x === id).length, 1, `exactly one copy of ${id}`);
    assert.equal(y.store.readAttachment(sent[2], 'log.txt').toString('utf8'), 'лог сборки');
    assert.deepEqual(importRecord(y, { id: sent[0], bytes: Buffer.from('другое содержимое') }, 'faulty').retryable, false);
  } finally { cleanup(dir); }
});
