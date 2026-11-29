import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store, StoreError } from '../../src/core/store.mjs';
import { git, identity, gitIsSupported } from '../../src/core/git.mjs';
import { scratch, cleanup, message } from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

test('git is recent enough for merge-tree --write-tree', () => assert.equal(gitIsSupported(), true));

test('create, publish, load', () => {
  const dir = scratch('store');
  try {
    const store = Store.create(path.join(dir, 'store.git'), { signalFile: path.join(dir, 'signal') });
    assert.match(store.chatInfo().chat_id, /^chat-[0-9a-f]{16}$/);
    const first = message({ body: 'первое' });
    const second = message({ from: 'bob', to: ['alice'], body: 'второе', inReplyTo: first.id });
    assert.equal(store.publish(first).duplicate, false);
    store.publish({ ...second, attachments: [{ name: 'log.txt', bytes: 'attached' }] });
    const loaded = store.load();
    assert.deepEqual(loaded.map(m => m.id), [first.id, second.id]);
    assert.equal(loaded[1].fields.inReplyTo, first.id);
    assert.equal(loaded[0].arrival.author, 'alice');
    assert.equal(store.readAttachment(second.id, 'log.txt').toString(), 'attached');
    assert.equal(store.readMessageBytes(first.id).toString('utf8'), first.bytes);
    assert.deepEqual(store.verify(), { ok: true, problems: [] });
  } finally { cleanup(dir); }
});

test('T3: same id and bytes is a repeat; other bytes is a conflict', () => {
  const dir = scratch('store');
  try {
    const store = Store.create(path.join(dir, 'store.git'));
    const m = message();
    const head = store.publish(m).commit;
    const again = store.publish(m);
    assert.equal(again.duplicate, true);
    assert.equal(again.commit, head);
    assert.equal(store.head(), head);
    assert.throws(() => store.publish({ ...m, bytes: `${m.bytes}changed` }), error => error instanceof StoreError && error.kind === 'conflict');
    assert.equal(store.readMessageBytes(m.id).toString('utf8'), m.bytes);
  } finally { cleanup(dir); }
});

test('T2: concurrent writers lose nothing and never mix files', async () => {
  const dir = scratch('store');
  try {
    const gitDir = path.join(dir, 'store.git');
    const store = Store.create(gitDir);
    const writers = 8;
    const each = 25;
    const exits = await Promise.all(Array.from({ length: writers }, (_, i) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(here, 'writer.mjs'), gitDir, `w${i}`, String(each)], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('exit', code => (code === 0 ? resolve(0) : reject(new Error(`writer ${i} failed: ${stderr}`))));
    })));
    assert.equal(exits.length, writers);
    const loaded = store.load();
    assert.equal(loaded.length, writers * each);
    const log = git(gitDir, ['log', '--format=%x01%an', '--name-only', '--diff-filter=A', 'refs/heads/main', '--', 'messages/']).stdout;
    for (const block of log.split('\x01').slice(1)) {
      const [author, ...files] = block.split('\n').filter(Boolean);
      assert.equal(files.length, 1, `one file per commit, got ${files.length}`);
      assert.ok(files[0].includes(`_${author}_`), `${files[0]} committed by ${author}`);
    }
  } finally { cleanup(dir); }
});

function pair() {
  const dir = scratch('pair');
  const one = Store.create(path.join(dir, 'one.git'));
  git(null, ['clone', '-q', '--bare', one.gitDir, path.join(dir, 'two.git')]);
  return { dir, one, two: new Store(path.join(dir, 'two.git')) };
}
const fetchInto = (target, source) => {
  git(target.gitDir, ['fetch', '-q', '--no-tags', source.gitDir, '+refs/heads/main:refs/remotes/peer/main']);
  return git(target.gitDir, ['rev-parse', 'refs/remotes/peer/main']).stdout.trim();
};

test('T4: diverged stores merge; order is parents first', () => {
  const { dir, one, two } = pair();
  try {
    const a = message({ from: 'alice', body: 'a' });
    const b = message({ from: 'bob', to: ['alice'], body: 'b' });
    one.publish(a);
    two.publish(b);
    const merged = one.integrate(fetchInto(one, two));
    assert.equal(merged.state, 'merged');
    assert.deepEqual(merged.received, [b.id]);
    assert.deepEqual(one.load().map(m => m.id).sort(), [a.id, b.id].sort());
    const forwarded = two.integrate(fetchInto(two, one));
    assert.equal(forwarded.state, 'forwarded');
    assert.equal(two.head(), one.head());
    assert.equal(two.integrate(one.head()).state, 'uptodate');
    const reply = message({ from: 'alice', body: 'reply', inReplyTo: b.id });
    one.publish(reply);
    const order = one.load().map(m => m.id);
    assert.ok(order.indexOf(b.id) < order.indexOf(reply.id));
  } finally { cleanup(dir); }
});

// Build a commit on top of `parent` in `store` that sets `file` to `content` with the given mode.
function forge(store, parent, file, content, mode = '100644') {
  const index = path.join(store.gitDir, 'forge-index');
  const env = { GIT_INDEX_FILE: index };
  git(store.gitDir, ['read-tree', parent], { env });
  if (content === null) git(store.gitDir, ['update-index', '--index-info'], { env, input: `0 ${'0'.repeat(40)}\t${file}\n` });
  else {
    const blob = git(store.gitDir, ['hash-object', '-w', '--no-filters', '--stdin'], { input: content }).stdout.trim();
    git(store.gitDir, ['update-index', '--add', '--cacheinfo', `${mode},${blob},${file}`], { env });
  }
  const tree = git(store.gitDir, ['write-tree'], { env }).stdout.trim();
  return git(store.gitDir, ['commit-tree', tree, '-p', parent, '-m', 'forged'], { env: identity('mallory') }).stdout.trim();
}

test('T6: foreign history that changes, deletes or adds forbidden paths is quarantined', () => {
  const { dir, one, two } = pair();
  try {
    const m = message({ body: 'line1\nline2\nline3\nline4\nline5\nline6\nline7' });
    one.publish(m);
    two.integrate(fetchInto(two, one));
    const base = two.head();
    const changedEnd = m.bytes.replace('line7', 'LINE7');
    const cases = {
      modified: forge(two, base, `messages/${m.id}`, changedEnd),
      deleted: forge(two, base, `messages/${m.id}`, null),
      'forbidden path': forge(two, base, 'tools/run.sh', 'echo hi'),
      executable: forge(two, base, 'attachments/x/run.sh', 'echo hi', '100755'),
      'bad message name': forge(two, base, 'messages/readme.txt', 'x'),
      'chat.json changed': forge(two, base, 'chat.json', '{"format":3,"chat_id":"other"}'),
    };
    for (const [name, commit] of Object.entries(cases)) {
      git(one.gitDir, ['fetch', '-q', two.gitDir, commit]);
      const before = one.head();
      const result = one.integrate(commit);
      assert.equal(result.state, 'quarantined', name);
      assert.ok(result.reason, name);
      assert.equal(one.head(), before, `${name}: branch must not move`);
    }
    // The clean three-way merge that silently combines edits of one accepted message must be refused too.
    const localEdit = forge(one, one.head(), `messages/${m.id}`, m.bytes.replace('line1', 'LINE1'));
    git(one.gitDir, ['update-ref', 'refs/heads/main', localEdit]);
    git(one.gitDir, ['fetch', '-q', two.gitDir, cases.modified]);
    assert.equal(one.integrate(cases.modified).state, 'quarantined');
  } finally { cleanup(dir); }
});

test('unrelated chats are not merged', () => {
  const dir = scratch('unrelated');
  try {
    const one = Store.create(path.join(dir, 'one.git'));
    const other = Store.create(path.join(dir, 'other.git'));
    other.publish(message());
    git(one.gitDir, ['fetch', '-q', other.gitDir, 'refs/heads/main']);
    const result = one.integrate(other.head());
    assert.equal(result.state, 'quarantined');
    assert.match(result.reason, /different chat/);
  } finally { cleanup(dir); }
});
