// The bridge to the chat core on the agreed layout: a message store is made by `create` alone; every other
// call works only on a store that is there and holds the chat the editor expects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdirSync, readdirSync, renameSync, rmSync, cpSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { core, ChatLink, ChatWorker } from '../../src/editor/chat-bridge.mjs';
import { Storage } from '../../src/editor/storage.mjs';
import { Store } from '../../src/core/store.mjs';
import { openChat, send } from '../../src/core/chat.mjs';
import { git, identity } from '../../src/core/git.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const ID_A = 'chat-00000000000000aa', ID_B = 'chat-00000000000000bb';
test('a cancelled teamBody leaves the page queue before Git work, without disturbing a running job', async t => {
  const worker = new ChatWorker();
  t.after(() => worker.close());
  const running = Promise.withResolvers(), finish = Promise.withResolvers(), seen = [];
  worker.reader = new ChatWorker(null, true);
  worker.reader.pool.push({
    call(op, root, args) {
      seen.push([op,root,args.id]);
      if (args.id === 'first') { running.resolve(); return finish.promise; }
      return Promise.resolve('next');
    },
    close() {},
  });
  const first = worker.call('teamBody', 'one', { id: 'first' });
  await running.promise;
  const stop = new AbortController();
  const pending = worker.call('teamBody', 'two', { id: 'cancelled' }, stop.signal);
  const next = worker.call('teamBody', 'two', { id: 'next' });
  stop.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(worker.call('teamBody', 'two', {}, stop.signal), { name: 'AbortError' });
  assert.equal(worker.reader.waiting.size, 2);
  finish.resolve('first');
  assert.deepEqual(await Promise.all([first,next]), ['first','next']);
  assert.deepEqual(seen, [['teamBody','one','first'],['teamBody','two','next']]);
});
const kind = expected => error => error.kind === expected;
const list = dir => readdirSync(dir).sort();
const team = (...ids) => ids.map(id => ({ id, name: id, provider: 'fake', model: 'standard', generation: `g-${id}`, session: null }));
function root(t, name = 'conversation') {
  const base = scratch('alb');
  t.after(() => cleanup(base));
  const dir = path.join(base, 'Чат с пробелом', name);
  mkdirSync(dir, { recursive: true });
  return dir;
}
const chatIdOf = dir => new Store(path.join(dir, 'store.git')).chatInfo().chat_id;

test('bridge: blocked state writer leaves a slot for a neighbour and checks share a head per wave', async t=>{
  const a = root(t), b = root(t), w = new ChatWorker();
  try {
    for (const [dir,chatId] of [[a,ID_A],[b,ID_B]]) {
      core.create(dir,{chatId});
      core.join(dir,{chatId,id:'a',role:'owner',harness:'editor:fake'});
    }
    core.join(b,{chatId:ID_B,id:'b',role:'peer',harness:'editor:fake'});
    const ctx = openChat(b);
    send(ctx,{me:'a',to:['b'],thread:'test',body:'second-chat'});
    const lock = openChat(a).state.acquireLock();
    let finished=false;
    const first = w.call('leave',a,{chatId:ID_A,id:'a'}).then(()=>{finished=true;});
    try {
      const [quiet,recipient] = await Promise.all(['a','b'].map(id=>w.call('pending',b,
        {chatId:ID_B,id,boundary:'idle',context:true})));
      assert.equal(quiet.note,null);
      assert.match(recipient.note.text,/second-chat/);
      assert.equal(w.pool.length,2);
      assert.equal(finished,false);
    } finally { lock.release(); await first; }
    const held = w.call('delivery',b,{chatId:ID_B});
    assert.ok(w.reader);
    await held;
    const helper = w.reader.pool[0];
    let release;
    helper.call = () => new Promise(resolve=>{release=resolve;});
    const blocked = w.call('teamPage',a,{chatId:ID_A});
    try {
      assert.equal(await w.call('pending',b,{chatId:ID_B,id:'a',boundary:'idle'}),null);
      assert.equal(typeof release,'function');
    } finally { release?.(); await blocked; }
    const head = Store.prototype.head;
    let calls = 0;
    Store.prototype.head = function(...args){ calls++; return head.apply(this,args); };
    try {
      const wave = core.pendingMany(b,{items:['a','b'].map(id=>({chatId:ID_B,id,boundary:'tool',context:true}))});
      assert.ok(wave.every(x=>!x.error), JSON.stringify(wave));
      assert.equal(calls,1);
    } finally { Store.prototype.head = head; }
  } finally { await w.close(); }
});

test('bridge: managed launchers route adapter commands with spaces and Cyrillic in both program and chat roots', t => {
  const dir = root(t);
  const program = path.join(dir, 'Программа');
  cpSync(new URL('../../src/', import.meta.url), path.join(program, 'src'), { recursive: true });
  copyFileSync(new URL('../../package.json', import.meta.url), path.join(program, 'package.json'));
  core.create(dir, { chatId: ID_A, cli: path.join(program, 'src/cli/achat.mjs') });
  const windows = process.platform === 'win32';
  const result = spawnSync(windows ? 'powershell.exe' : 'sh', windows
    ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'chat.ps1'), 'adapter', 'status', '--as', 'guest']
    : [path.join(dir, 'chat.sh'), 'adapter', 'status', '--as', 'guest'],
  { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.doesNotMatch(result.stdout, /unknown command/i);
  assert.deepEqual(JSON.parse(result.stdout), { binding: null, pendingWake: null, watcher: null, attempts: [] });
});

test('bridge: create makes the store with the chat id of the editor, once, inside an existing folder', t => {
  const dir = root(t);
  const made = core.create(dir, { chatId: ID_A });
  assert.equal(chatIdOf(dir), ID_A);
  assert.deepEqual(list(dir), ['.local', 'README.md', 'chat.ps1', 'chat.sh', 'store.git']);
  assert.equal(made.root, dir);
  assert.ok(made.launcher.includes(path.join(dir, process.platform === 'win32' ? 'chat.ps1' : 'chat.sh')));
  const readme = readFileSync(path.join(dir, 'README.md'), 'utf8');
  assert.ok(readme.includes(ID_A) && readme.includes(path.join(dir, 'chat.ps1')), 'the readme names the chat and the command at this very place');
  assert.throws(() => core.create(dir, { chatId: ID_A }), kind('store-exists'));
  assert.throws(() => core.create(dir, { chatId: ID_B }), kind('store-exists'));
  assert.equal(chatIdOf(dir), ID_A);
  assert.throws(() => core.create(path.join(dir, 'no such folder'), { chatId: ID_A }), kind('store-missing'), 'the folder itself is never made');
  assert.equal(existsSync(path.join(dir, 'no such folder')), false);
  assert.throws(() => core.create(root(t), {}), kind('invalid'));
  assert.throws(() => core.create(root(t), { chatId: 'not a chat id' }), kind('invalid'));
});

test('bridge: open never creates; a missing store and a store of another chat are refused before anything is written', t => {
  const empty = root(t);
  assert.throws(() => core.open(empty, { chatId: ID_A }), kind('store-missing'));
  assert.deepEqual(list(empty), [], 'no store, no launchers, no local state appear');
  assert.throws(() => core.open(path.join(empty, 'gone'), { chatId: ID_A }), kind('store-missing'));
  assert.equal(existsSync(path.join(empty, 'gone')), false);
  assert.throws(() => core.open(empty, {}), kind('invalid'), 'the expected chat id is not optional');

  // A bare store of another chat, with nothing of the editor around it yet.
  const other = root(t);
  Store.create(path.join(other, 'store.git'), { chatId: ID_B });
  assert.throws(() => core.open(other, { chatId: ID_A }), kind('store-mismatch'));
  assert.deepEqual(list(other), ['store.git'], 'the refusal comes before launchers and local state are written');
  const opened = core.open(other, { chatId: ID_B });
  assert.equal(opened.root, other);
  assert.deepEqual(list(other), ['.local', 'README.md', 'chat.ps1', 'chat.sh', 'store.git']);
});

test('bridge: every call checks the store again when its folder is not the one that was read', t => {
  const a = root(t), b = root(t);
  core.create(a, { chatId: ID_A });
  core.create(b, { chatId: ID_B });
  const joined = core.join(a, { id: 'lead', role: 'Ведущий', harness: 'editor:fake', chatId: ID_A });
  assert.equal(typeof joined.card, 'string');
  assert.equal(core.pending(a, { id: 'lead', boundary: 'idle', chatId: ID_A }), null);
  assert.equal(core.delivery(a, { limit: 10, chatId: ID_A }).total, 0);

  // The store of chat A is replaced by the store of chat B behind the back of the running program.
  renameSync(path.join(a, 'store.git'), path.join(a, 'store.git.away'));
  assert.throws(() => core.join(a, { id: 'lead', role: 'Ведущий', harness: 'editor:fake', chatId: ID_A }), kind('store-missing'));
  assert.throws(() => core.pending(a, { id: 'lead', boundary: 'idle', chatId: ID_A }), kind('store-missing'));
  assert.equal(existsSync(path.join(a, 'store.git')), false, 'no empty store is started in its place');
  renameSync(path.join(b, 'store.git'), path.join(a, 'store.git'));
  for (const call of [
    () => core.join(a, { id: 'lead', role: 'Ведущий', harness: 'editor:fake', chatId: ID_A }),
    () => core.leave(a, { id: 'lead', chatId: ID_A }),
    () => core.pending(a, { id: 'lead', boundary: 'idle', chatId: ID_A }),
    () => core.delivered(a, { id: 'lead', token: 'abc', chatId: ID_A }),
    () => core.delivery(a, { limit: 10, chatId: ID_A }),
    () => core.open(a, { chatId: ID_A }),
  ]) assert.throws(call, kind('store-mismatch'));
  assert.equal(new Store(path.join(a, 'store.git')).listMessages().length, 0, 'nothing was published into the other chat');
  // Put back, it is accepted again.
  rmSync(path.join(a, 'store.git'), { recursive: true });
  renameSync(path.join(a, 'store.git.away'), path.join(a, 'store.git'));
  assert.equal(core.delivery(a, { limit: 10, chatId: ID_A }).total, 0);

  // The same swap in one step: no call falls into the gap, so only the look at the store folder can notice it.
  const c = root(t);
  core.create(c, { chatId: ID_B });
  renameSync(path.join(a, 'store.git'), path.join(a, 'store.git.away'));
  renameSync(path.join(c, 'store.git'), path.join(a, 'store.git'));
  assert.throws(() => core.join(a, { id: 'lead', role: 'Ведущий', harness: 'editor:fake', chatId: ID_A }), kind('store-mismatch'));
  assert.equal(new Store(path.join(a, 'store.git')).listMessages().length, 0);
});

test('bridge: verify reads the chat id from Git anew and writes nothing; an id that cannot be read is not called another chat', t => {
  const a = root(t), b = root(t);
  core.create(a, { chatId: ID_A });
  core.create(b, { chatId: ID_B });
  assert.deepEqual(core.verify(a, { chatId: ID_A }), { ok: true });
  assert.throws(() => core.verify(a, { chatId: ID_B }), kind('store-mismatch'));
  assert.throws(() => core.verify(path.join(a, 'none'), { chatId: ID_A }), kind('store-missing'));
  assert.throws(() => core.verify(a, {}), kind('invalid'));

  // A Git repository at the place of the store that carries no chat description at all.
  const bare = root(t);
  const gitDir = path.join(bare, 'store.git');
  git(null, ['init', '-q', '--bare', '--initial-branch=main', gitDir]);
  const blob = git(gitDir, ['hash-object', '-w', '--stdin'], { input: 'not a chat' }).stdout.trim();
  const tree = git(gitDir, ['mktree'], { input: `100644 blob ${blob}\tnotes.txt\n` }).stdout.trim();
  const commit = git(gitDir, ['commit-tree', tree, '-m', 'something else'], { env: identity('someone') }).stdout.trim();
  git(gitDir, ['update-ref', 'refs/heads/main', commit]);
  for (const call of [() => core.verify(bare, { chatId: ID_A }), () => core.open(bare, { chatId: ID_A }), () => core.delivery(bare, { limit: 5, chatId: ID_A })]) {
    assert.throws(call, kind('store-unreadable'));
  }
  assert.deepEqual(list(bare), ['store.git'], 'and nothing is written next to it');

  // A link asks the helper past the guard of the manager: it is the question to ask while the guard refuses.
  const asked = [];
  const worker = { call: async (op, at, args) => { asked.push([op, args.chatId]); return op === 'open' ? { root: at, launcher: 'run', bash: null, signalFile: 'none' } : { ok: true }; } };
  let refusing = false;
  return ChatLink.open(worker, a, { chatId: ID_A, guard: () => { if (refusing) throw new Error('refused'); } }).then(async link => {
    refusing = true;
    assert.deepEqual(await link.verify(), { ok: true });
    await assert.rejects(link.delivery(5), /refused/);
    assert.deepEqual(asked, [['open', ID_A], ['verify', ID_A]]);
  });
});

test('bridge: after the chat folder is moved, opening brings launchers, the readme and the recorded command up to date', t => {
  const dir = root(t, 'conversation');
  const before = core.create(dir, { chatId: ID_A });
  core.join(dir, { id: 'lead', role: 'Ведущий', harness: 'editor:fake', chatId: ID_A });
  const moved = path.join(path.dirname(path.dirname(dir)), 'Переименованный чат', 'conversation');
  mkdirSync(path.dirname(moved));
  renameSync(dir, moved);
  const config = () => JSON.parse(readFileSync(path.join(moved, '.local', 'config.json'), 'utf8')).launcher;
  assert.ok(config().startsWith(dir), 'the local state still names the old place');
  const after = core.open(moved, { chatId: ID_A });
  assert.ok(config().startsWith(moved));
  assert.notEqual(after.launcher, before.launcher);
  assert.ok(after.launcher.includes(moved));
  assert.ok(readFileSync(path.join(moved, 'README.md'), 'utf8').includes(path.join(moved, 'chat.ps1')));
  assert.equal(core.join(moved, { id: 'lead', role: 'Ведущий', harness: 'editor:fake', chatId: ID_A }).published, null, 'the participant and its card came along');
});

test('bridge: a link runs the guard of the manager before every call, and what the guard throws is the outcome', async () => {
  const calls = [];
  const worker = { call: async (op, at, args) => { calls.push([op, at, args.chatId]); return op === 'open' ? { root: at, launcher: 'run', bash: null, signalFile: path.join(at, 'none') } : `${op} done`; } };
  let state = null;
  const guard = () => { if (state) throw Object.assign(new Error(`chat folder is ${state}`), { code: 'storage-unavailable' }); };
  await assert.rejects(ChatLink.open(worker, 'R', {}), /chat id is required/);
  const link = await ChatLink.open(worker, 'R', { chatId: ID_A, guard });
  assert.equal(await link.join('lead', { role: 'r', harness: 'h' }), 'join done');
  assert.equal(await link.pending('lead', 'idle'), 'pending done');
  assert.equal(await link.delivery(5), 'delivery done');
  assert.equal(await link.delivered('lead', { inline: true, token: 't' }), 'delivered done');
  assert.deepEqual(calls.map(c => c[0]), ['open', 'join', 'pending', 'delivery', 'delivered']);
  assert.equal(calls.every(c => c[1] === 'R' && c[2] === ID_A), true, 'every call carries the expected chat id');

  state = 'missing';
  calls.length = 0;
  for (const call of [() => link.join('lead', { role: 'r', harness: 'h' }), () => link.pending('lead', 'idle'), () => link.delivery(5), () => link.delivered('lead', { inline: true, token: 't' })]) {
    await assert.rejects(call(), error => error.code === 'storage-unavailable');
  }
  assert.equal(await link.leave('lead'), null, 'leaving a chat that is gone is not an error of its own');
  await assert.rejects(ChatLink.open(worker, 'R', { chatId: ID_A, guard }), error => error.code === 'storage-unavailable');
  assert.deepEqual(calls, [], 'the core is not reached');
});

test('bridge: the storage creates a chat through the helper process; its store carries the id of the descriptor', async t => {
  const home = path.join(scratch('alb'), 'data');
  const storage = new Storage(home).open();
  const worker = new ChatWorker();
  t.after(async () => { await worker.close(); storage.close(); cleanup(path.dirname(home)); });
  const project = storage.createProject({ name: 'Проект с чатом', paths: [] });
  const chat = await storage.createChat({ projectId: project.id, name: 'Обсуждение архитектуры', agents: team('lead', 'worker') },
    { createStore: (at, chatId) => ChatLink.create(worker, at, { chatId }) });
  assert.equal(chatIdOf(chat.store), chat.id, 'one id for the descriptor and for the Git store');
  assert.equal(path.basename(chat.dir), 'Обсуждение архитектуры');
  assert.deepEqual(list(chat.dir), ['chat.json', 'conversation', 'sessions']);

  const link = await ChatLink.open(worker, chat.store, { chatId: chat.id, guard: () => storage.guardChat(chat.id) });
  assert.ok(link.launcher.includes(chat.store), 'the command names the final place, not the folder the chat was put together in');
  assert.ok(!link.launcher.includes('.new-'));
  assert.ok(!readFileSync(path.join(chat.store, 'README.md'), 'utf8').includes('.new-'));
  await link.join('lead', { role: 'Ведущий', harness: 'editor:fake' });
  assert.equal((await link.delivery(10)).total, 0);
  assert.equal(link.instructions({ project, chat, agent: chat.agents[0] }).includes(link.launcher), true);

  // The helper refuses a store of another chat; the manager's guard refuses a folder that has gone.
  await assert.rejects(ChatLink.open(worker, chat.store, { chatId: ID_B }), kind('store-mismatch'));
  const moved = `${chat.dir} (перенесён)`;
  renameSync(chat.dir, moved);
  await assert.rejects(link.join('lead', { role: 'Ведущий', harness: 'editor:fake' }), error => error.code === 'storage-unavailable' && error.details.kind === 'missing');
  assert.equal(existsSync(chat.dir), false);
});
