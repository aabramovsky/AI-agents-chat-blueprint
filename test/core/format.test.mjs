import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseMessage, buildMessage, validateNew } from '../../src/core/format.mjs';
import { makeId, parseId, resolveRef, threadMatches, isValidThread, isValidNewId, RefError, normalizeThread, threadProblem } from '../../src/core/ids.mjs';

test('T1: version 3 round trip', () => {
  const fields = { createdAt: '2026-11-28T17:30:00+03:00', from: 'agent-1', to: ['codex', 'tester'], thread: 'square/review',
    type: 'review-request', needsReply: true, inReplyTo: '20261128-142000_codex_square-arch_0a1b2c3d4e5f.md',
    closes: ['20261128-141000_codex_a_0a1b2c3d4e50.md'], urgent: true };
  assert.deepEqual(validateNew(fields, 'Привет', { roster: ['agent-1', 'codex', 'tester'] }), []);
  const parsed = parseMessage(buildMessage(fields, 'Привет'));
  assert.equal(parsed.valid, true);
  assert.equal(parsed.version, 3);
  assert.deepEqual(parsed.fields.to, ['codex', 'tester']);
  assert.equal(parsed.fields.needsReply, true);
  assert.equal(parsed.fields.urgent, true);
  assert.equal(parsed.fields.inReplyTo, fields.inReplyTo);
  assert.deepEqual(parsed.fields.closes, fields.closes);
  assert.equal(parsed.body, 'Привет\n');
});

test('T1: legacy headers are read tolerantly', () => {
  const v2 = '---\nschema-version: 2\ncreated-at: "2026-11-02T01:36:35+03:00"\nfrom: legacy-executor\n'
    + 'to: [expert-codex, codex-sol]   # recipients\nthread: full-visual\nin-reply-to: none\ntype: question\nneeds-reply: yes\n---\nтекст\n';
  const p = parseMessage(v2);
  assert.equal(p.valid, true);
  assert.deepEqual(p.fields.to, ['expert-codex', 'codex-sol']);
  assert.equal(p.fields.needsReply, true);
  assert.equal(p.fields.inReplyTo, null);
  const v1 = parseMessage('\uFEFF---\r\nfrom: a\r\nthread: t\r\n---\r\nbody\r\n');
  assert.equal(v1.version, 1);
  assert.equal(v1.fields.toAll, true);
  assert.equal(v1.valid, true);
  assert.equal(parseMessage('---\nfrom: a\nto: all\nthread: t\n---\n').fields.toAll, true);
});

test('T1: malformed input never throws and is marked invalid', () => {
  for (const input of ['', 'no header at all', '---\nfrom: a\n', Buffer.from([0xff, 0xfe, 0x00]), '---\n---\n',
    '---\nfrom: a\nfrom: b\nthread: t\n---\n', '---\nschema-version: 3\nfrom: a\nto: b\n---\nno thread']) {
    const p = parseMessage(input);
    assert.equal(p.valid, false, JSON.stringify(String(input).slice(0, 30)));
    assert.ok(p.diagnostics.length > 0);
  }
  const unknown = parseMessage('---\nschema-version: 3\nfrom: a\nto: b\nthread: t\ntype: incident\nneeds-reply: false\n---\nx');
  assert.equal(unknown.valid, true);
  assert.equal(unknown.fields.type, 'note');
  assert.equal(unknown.fields.typeRaw, 'incident');
});

test('validation of new messages names every problem', () => {
  const errors = validateNew({ from: 'Agent-1', to: ['nobody'], thread: 'Bad Thread', type: 'status' }, 'x', { roster: ['codex'] });
  assert.equal(errors.length, 4);
  assert.match(errors.join('\n'), /unknown participant "nobody" \(known: codex\)/);
  assert.deepEqual(validateNew({ from: 'a', to: [], thread: 'meta/participants', type: 'participant', participant: 'a' }, 'role'), []);
});

test('identifiers and references', () => {
  const id = makeId({ from: 'agent-1', slug: 'review-r1', now: new Date(Date.UTC(2026, 10, 28, 14, 30, 0)) });
  assert.match(id, /^20261128-143000_agent-1_review-r1_[0-9a-f]{12}\.md$/);
  assert.equal(isValidNewId(id), true);
  assert.equal(parseId('20261102-013635_legacy-executor_remaining-extents-screen_7ae8204a.md').hex, '7ae8204a');
  assert.equal(parseId('20260925-215641_legacy-executor_protocol-extension-proposal.md').hex, null);
  const ids = ['20261128-120000_alice_one_aaaaaaaaaaaa.md', '20261128-120001_bob_two_aaaaaabbbbbb.md'];
  assert.equal(resolveRef('aaaaaabb', ids), ids[1]);
  assert.equal(resolveRef(ids[0].replace('.md', ''), ids), ids[0]);
  assert.throws(() => resolveRef('aaaaaa', ids), error => error instanceof RefError && error.kind === 'ambiguous');
  assert.throws(() => resolveRef('cccccc', ids), error => error.kind === 'not-found');
});

test('T13: thread prefixes match whole segments', () => {
  assert.equal(threadMatches('square/tests', 'square'), true);
  assert.equal(threadMatches('square', 'square'), true);
  assert.equal(threadMatches('square2/tests', 'square'), false);
  assert.equal(isValidThread('square/review'), true);
  assert.equal(isValidThread('square//review'), false);
  assert.equal(isValidThread('Square'), true, 'uppercase topics are now canonicalized on send');
});

test('Unicode topics have a canonical spelling and whole-segment queries', () => {
  for (const [input, expected] of [
    ['Команда/Перекличка', 'команда/перекличка'], ['Roll-Call', 'roll-call'],
    ['Ревью-API', 'ревью-api'], ['Йога/Проверка'.normalize('NFD'), 'йога/проверка'],
    ['ｍｅｔａ/ＲＵＬＥＳ', 'meta/rules'], ['Тема-①²', 'тема-12'],
    ['हिन्दी/ไทย', 'हिन्दी/ไทย'], ['İ', 'i\u0307'],
  ]) {
    assert.equal(isValidThread(input), true, input);
    assert.equal(normalizeThread(input), expected);
    assert.equal(normalizeThread(expected), expected, 'canonicalization is idempotent');
  }
  assert.equal(threadMatches('КОМАНДА/Перекличка', 'команда'), true);
  assert.equal(threadMatches('Йога/вопрос', 'ЙОГА'.normalize('NFD')), true);
  assert.equal(threadMatches('ｍｅｔａ/rules', 'META'), true);
  assert.equal(threadMatches('команда2/перекличка', 'КОМАНДА'), false);
  assert.equal(threadMatches('команда/перекличка', 'ком'), false);
  assert.equal(isValidThread('𐐀'.repeat(120)), true, 'count code points, not UTF-16 units');
  assert.equal(isValidThread('𐐀'.repeat(121)), false);
  assert.equal(isValidThread('ﬃ'.repeat(41)), false, 'check length after compatibility expansion');
});

test('topic validation rejects invisible and path/shell/header punctuation with useful diagnostics', () => {
  for (const invalid of [null, 5, '', '/тема', 'тема/', 'тема//ответ', '../тема', 'тема\\ответ',
    'тема с пробелом', 'тема_ответ', '\u0301тема', '-тема', 'тема\nfrom: bob', 'тема\u0000',
    'тема\u202e', 'тема\u034f', 'тема\ufe0f', 'тема\u200d', 'тема\u2060', 'тема\u00ad',
    'код–ревью', 'тема;ls', '$(cmd)', 'тема:ответ', '½', '〇', 'ᛮ', '😊']) {
    assert.equal(isValidThread(invalid), false, JSON.stringify(invalid));
  }
  assert.match(threadProblem('код–ревью'), /U\+2013/);
  assert.match(threadProblem('тема\ufe0f'), /invisible character U\+FE0F/);
  assert.match(threadProblem('\u0301тема'), /U\+0301.*start/);
  const raw = buildMessage({ from: 'alice', to: ['bob'], thread: 'КОМАНДА/Перекличка', type: 'note' }, 'Привет');
  assert.equal(parseMessage(raw).fields.thread, 'КОМАНДА/Перекличка', 'reading preserves original fields');
});

// Message directories of earlier chats serve as a regression corpus. They are named
// by ACHAT_TEST_CORPORA: directories separated by the platform path delimiter.
const CORPORA = (process.env.ACHAT_TEST_CORPORA ?? '').split(path.delimiter).map(dir => dir.trim()).filter(Boolean);
test('T1: legacy corpora parse without a single failure',
  { skip: CORPORA.length ? false : 'set ACHAT_TEST_CORPORA to message directories of earlier chats' }, () => {
    for (const dir of CORPORA) {
      assert.ok(existsSync(dir), `corpus directory is missing: ${dir}`);
      const files = readdirSync(dir).filter(f => f.endsWith('.md'));
      assert.ok(files.length > 0, `no messages in ${dir}`);
      let invalid = 0;
      for (const file of files) {
        assert.ok(parseId(file), `unreadable name: ${file}`);
        const bytes = readFileSync(path.join(dir, file));
        const p = parseMessage(bytes);
        if (!p.valid) invalid++;
        if (/^to:\s*\[/m.test(bytes.toString('utf8').slice(0, 600))) {
          assert.ok(p.fields.to.length > 0 && p.fields.to.every(id => /^[a-z0-9-]+$/.test(id)), `bad recipients in ${file}: ${p.fields.to}`);
        }
      }
      assert.equal(invalid, 0, `every historical message must parse: ${dir}`);
    }
  });
