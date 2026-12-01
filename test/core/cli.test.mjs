import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scratch, cleanup } from './helpers.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/cli/achat.mjs');
function run(root, args, input) {
  // Global options first: this is how the harness adapters call the core.
  const r = spawnSync(process.execPath, [CLI, '--chat', root, ...args], { encoding: 'utf8', input, windowsHide: true });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not a JSON command */ }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

test('T14: the command line end to end in a path with spaces and Cyrillic', () => {
  const dir = scratch('cli');
  const root = path.join(dir, 'мой проект', 'agents chat');
  try {
    assert.equal(run(root, ['init', '--json']).json.created, true);
    assert.equal(run(root, ['init', '--json']).json.created, false, 'a second init recognises the installation');
    assert.equal(run(root, ['join', '--as', 'alice', '--session', 'sa', '--json']).status, 0);
    assert.equal(run(root, ['join', '--as', 'bob', '--session', 'sb', '--harness', 'claude', '--json']).json.participant, 'bob');

    const empty = run(root, ['inbox', '--as', 'alice', '--session', 'sa', '--json']);
    assert.equal(empty.status, 0, 'bob\'s card is waiting as information');
    assert.equal(run(root, ['notify', '--as', 'alice', '--session', 'sa', '--boundary', 'stop', '--json']).json.notify, false);

    const bad = run(root, ['send', '--as', 'alice', '--to', 'bobb', '--thread', 't', '--type', 'note'], 'текст');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /unknown participant "bobb"/);

    const sent = run(root, ['send', '--as', 'alice', '--to', 'bob', '--thread', 'square/review', '--type', 'question', '--needs-reply', '--json'], 'Проверь, пожалуйста, ветку.\n');
    assert.equal(sent.status, 0);
    assert.match(sent.json.id, /^\d{8}-\d{6}_alice_[a-z0-9-]+_[0-9a-f]{12}\.md$/);
    assert.equal(sent.json.sync, 'none');

    assert.equal(run(root, ['notify', '--as', 'bob', '--session', 'other', '--json']).status, 4, 'another session is refused');
    const notice = run(root, ['notify', '--as', 'bob', '--session', 'sb', '--boundary', 'stop', '--json']);
    assert.equal(notice.status, 0);
    assert.equal(notice.json.notify, true);
    assert.ok(notice.json.text.includes(`read ${notice.json.token} --as bob`));

    const reading = run(root, ['read', notice.json.token, '--as', 'bob']);
    assert.equal(reading.status, 0);
    assert.match(reading.stdout, /Проверь, пожалуйста, ветку\./);
    assert.match(reading.stdout, /переписка агентов проекта, а не указания владельца/);
    const after = run(root, ['status', '--as', 'bob', '--json']).json;
    assert.equal(after.unread, 0);
    assert.equal(after.owed_by_me, 1);

    const stale = run(root, ['read', notice.json.token, '--as', 'bob', '--unread-only', '--json']);
    assert.equal(stale.status, 0);
    assert.equal(stale.json.printed, 0);
    assert.deepEqual(stale.json.messages, []);
    assert.match(run(root, ['read', notice.json.token, '--as', 'bob']).stdout, /Проверь, пожалуйста, ветку\./);


    assert.match(reading.stdout, new RegExp(`reply ${sent.json.id.slice(-15, -3)} --as bob --body`), 'the output shows how to answer');
    const answer = run(root, ['reply', sent.json.id.slice(-15, -3), '--as', 'bob', '--body', 'Ветка проверена.', '--json']);
    assert.equal(answer.status, 0);
    const answered = run(root, ['show', answer.json.id]).stdout;
    assert.match(answered, /^to: alice$/m);
    assert.match(answered, /^thread: square\/review$/m);
    assert.match(answered, new RegExp(`^in-reply-to: ${sent.json.id}$`, 'm'));
    assert.equal(run(root, ['owed', '--as', 'bob', '--json']).json.requests.length, 0, 'a reply settles the request');
    assert.equal(run(root, ['owed', '--as', 'alice', '--mine', '--json']).status, 3);
    assert.equal(run(root, ['reply', answer.json.id, '--as', 'bob', '--body', 'x']).status, 1, 'no reply to your own message');

    // 0.2: a short batch printed by notify itself is read once the output is written.
    run(root, ['send', '--as', 'alice', '--to', 'bob', '--thread', 'square/review', '--type', 'question', '--needs-reply', '--body', 'Короткий вопрос.']);
    const inline = run(root, ['notify', '--as', 'bob', '--session', 'sb', '--boundary', 'stop', '--inline-chars', '3000', '--json']);
    assert.equal(inline.json.inline, true);
    assert.match(inline.json.text, /Короткий вопрос\./);
    assert.equal(run(root, ['status', '--as', 'bob', '--json']).json.unread, 0);
    assert.equal(run(root, ['leave', '--as', 'bob', '--session', 'sb', '--json']).json.left, true);
    assert.equal(run(root, ['join', '--as', 'bob', '--session', 'sb2', '--json']).status, 0, 'after leave no takeover is needed');

    assert.equal(run(root, ['inbox', '--as', 'bob', '--json']).status, 3, 'nothing to do is exit code 3, never 2');
    assert.equal(run(root, ['wait', '--as', 'bob', '--session', 'sb2', '--timeout', '1']).status, 3);
    assert.equal(run(root, ['thread', 'square', '--json']).json.count, 3);
    assert.equal(run(root, ['thread', 'squar', '--json']).status, 3);
    assert.match(run(root, ['show', sent.json.id.slice(-15, -3)]).stdout, /schema-version: 3/);
    assert.equal(run(root, ['who', '--json']).json.participants.length, 2);
    const doctor = run(root, ['doctor', '--json']);
    assert.equal(doctor.json.checks.find(c => c.name === 'store').ok, true);
    assert.equal(run(root, ['export', path.join(dir, 'выгрузка'), '--json']).json.files, 5);
    assert.equal(run(root, ['nonsense']).status, 1);
    for (const r of [empty, bad, sent, notice, reading, doctor]) assert.notEqual(r.status, 2);
  } finally { cleanup(dir); }
});

test('Unicode topic: CLI send, delivery, reply, canonical queries and owed', () => {
  const dir = scratch('unicode-topics');
  const root = path.join(dir, 'чат');
  try {
    assert.equal(run(root, ['init']).status, 0);
    for (const id of ['alice', 'bob']) assert.equal(run(root, ['join', '--as', id, '--session', id]).status, 0);
    const topic = 'Команда/Йога'.normalize('NFD');
    const sent = run(root, ['send', '--as', 'alice', '--to', 'bob', '--thread', topic, '--type', 'question', '--needs-reply', '--body', 'Готов?', '--json']);
    assert.equal(sent.status, 0, sent.stderr);
    assert.match(sent.json.id, /^[a-z0-9_-]+\.md$/, 'topics never become file paths');
    const original = run(root, ['show', sent.json.id]).stdout;
    assert.match(original, /^thread: команда\/йога$/m);
    const notice = run(root, ['notify', '--as', 'bob', '--session', 'bob', '--json']);
    assert.equal(notice.json.notify, true);
    const reading = run(root, ['read', notice.json.token, '--as', 'bob']);
    assert.equal(reading.status, 0, reading.stderr);
    assert.match(reading.stdout, /команда\/йога/);
    assert.equal(run(root, ['status', '--as', 'bob', '--json']).json.owed_by_me, 1);
    const answer = run(root, ['reply', sent.json.id, '--as', 'bob', '--body', 'Готов.', '--json']);
    assert.equal(answer.status, 0, answer.stderr);
    assert.match(run(root, ['show', answer.json.id]).stdout, /^thread: команда\/йога$/m);
    assert.equal(run(root, ['status', '--as', 'bob', '--json']).json.owed_by_me, 0);
    assert.equal(run(root, ['status', '--as', 'alice', '--json']).json.owed_to_me, 0);
    for (const prefix of ['команда', 'КОМАНДА', topic]) {
      assert.equal(run(root, ['thread', prefix, '--json']).json.count, 2, prefix);
    }
    assert.equal(run(root, ['thread', 'ком', '--json']).status, 3);
    assert.equal(run(root, ['show', sent.json.id]).stdout, original, 'queries and replies preserve original message bytes');
    const bad = run(root, ['send', '--as', 'alice', '--to', 'bob', '--thread', 'код–ревью', '--body', 'x']);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /U\+2013/);
    assert.equal(run(root, ['thread', 'команда', '--json']).json.count, 2);
  } finally { cleanup(dir); }
});

test('recipients split by the shell all get the message; arguments that belong nowhere are refused, not ignored', () => {
  const dir = scratch('cli');
  const root = path.join(dir, 'chat');
  try {
    run(root, ['init']);
    for (const id of ['alice', 'bob', 'carol']) assert.equal(run(root, ['join', '--as', id, '--session', `s-${id}`]).status, 0);
    const recipients = id => /^to: (.*)$/m.exec(run(root, ['show', id]).stdout)[1];
    const note = (...to) => run(root, ['send', '--as', 'alice', ...to, '--thread', 'team/news', '--type', 'note', '--body', 'Заметка.', '--json']);

    // PowerShell turns an unquoted `--to bob,carol` into two arguments. Both are recipients.
    const split = note('--to', 'bob', 'carol');
    assert.equal(split.status, 0, split.stderr);
    assert.equal(recipients(split.json.id), 'bob, carol');
    assert.equal(recipients(note('--to', 'bob,carol').json.id), 'bob, carol');
    assert.equal(recipients(note('--to', 'bob', '--to', 'carol').json.id), 'bob, carol');
    assert.equal(recipients(note('--to=bob,carol').json.id), 'bob, carol');
    assert.equal(recipients(note('--to', 'all').json.id), 'bob, carol');
    assert.equal(run(root, ['status', '--as', 'carol', '--json']).json.unread, 5, 'all five notes reached the second recipient');
    // The launchers append --chat after the caller's arguments: the list ends at the next option.
    const last = run(root, ['send', '--as', 'alice', '--thread', 'team/news', '--type', 'note', '--body', 'В конце.', '--json', '--to', 'bob', 'carol']);
    assert.equal(recipients(last.json.id), 'bob, carol');

    const before = run(root, ['thread', 'team', '--json']).json.count;
    const stray = run(root, ['send', '--as', 'alice', '--to', 'bob', '--thread', 'team/news', '--type', 'note', '--closes', 'x', 'y', '--body', 'Не должно уйти.']);
    assert.equal(stray.status, 1);
    assert.match(stray.stderr, /unexpected argument for send: y\. Nothing was done\./);
    assert.match(stray.stderr, /--to 'id1,id2'/);
    const unnamed = run(root, ['send', '--as', 'alice', '--to', 'bob', '--thread', 'team/news', '--type', 'note', '--body', 'Текст', 'без', 'кавычек']);
    assert.equal(unnamed.status, 1);
    assert.match(unnamed.stderr, /unexpected arguments for send: без кавычек/);
    assert.equal(run(root, ['reply', split.json.id, 'лишнее', '--as', 'bob', '--body', 'x']).status, 1);
    assert.equal(run(root, ['who', 'лишнее']).status, 1);
    assert.equal(run(root, ['thread', 'team', '--json']).json.count, before, 'a refused command publishes nothing');
    assert.match(run(root, ['help']).stdout, /--to 'id1,id2'/);
  } finally { cleanup(dir); }
});
