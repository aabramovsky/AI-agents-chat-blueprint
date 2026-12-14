import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { install } from '../../bootstrap/install.mjs';
import { initChat, join, openChat, send, snapshot, unreadOf } from '../../src/core/chat.mjs';
import { acquireLock, chatPaths, homePaths } from '../../src/editor/layout.mjs';
import { Storage } from '../../src/editor/storage.mjs';
import { directConversationFiles, publishRouteFile } from '../../src/editor/managed-routes.mjs';
import { selectionPath, transitionPath } from '../../src/editor/installation-context.mjs';
import { openManager } from '../../src/editor/manager.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';
import { inspectExitedFixture } from '../core/offline-fixture.mjs';

const base = fileURLToPath(new URL('../..', import.meta.url));
const releaseWorker = fileURLToPath(new URL('./installation-release-worker.mjs', import.meta.url));
const archiveCommit = process.env.ACHAT_TEST_LEGACY_COMMIT ?? '';
const release012 = process.env.ACHAT_TEST_EDITOR_012_COMMIT ?? '';
const canArchive = Boolean(archiveCommit) && spawnSync('git', ['cat-file', '-e', `${archiveCommit}^{commit}`], { cwd: base, windowsHide: true }).status === 0;
const spare = ['0.91.0', '0.92.0'];
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');

function files(root, prefix = '') {
  return readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    const file = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? files(root, file) : [file];
  });
}

function run(file, args, options) {
  const result = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 45000, ...options });
  assert.equal(result.status, 0, `${result.error ?? result.stderr}\n${result.stdout}`);
  return result.stdout;
}

async function faultInstaller(t, f, name, { options, fault, lock, paths }, { live = true } = {}) {
  const request = path.join(f.root, `${name}-request.json`), receipt = path.join(f.root, `${name}-receipt.json`);
  const stop = live ? path.join(f.root, `${name}-stop`) : null;
  writeJson(request, { options, fault, lock, paths });
  const child = spawn(process.execPath, [releaseWorker, request, receipt, ...(stop ? [stop] : [])], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  const closed = new Promise(resolve => {
    child.once('error', error => resolve({ error }));
    child.once('close', (status, signal) => resolve({ status, signal, stderr }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  const deadline = Date.now() + 25000;
  let result;
  while (!result && Date.now() < deadline && child.signalCode === null) {
    try { result = json(receipt); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    if (!result && child.exitCode !== null) break;
    if (!result) await delay(20);
  }
  assert.ok(result, `Installer fault worker ${name} produced no receipt: ${stderr}`);
  const finish = async () => {
    if (stop) writeFileSync(stop, 'exit');
    const exited = await closed;
    assert.equal(exited.status, 0, exited.stderr ?? String(exited.error));
  };
  if (!live) await finish();
  return { result, child, finish };
}

function fixture(t, { editor = false } = {}) {
  const root = scratch('at'), target = path.join(root, 'Application');
  t.after(() => cleanup(root));
  const home = path.join(root, 'Редактор'), node = path.join(target, '.local', 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  mkdirSync(path.dirname(node), { recursive: true });
  cpSync(process.execPath, node);
  if (process.platform !== 'win32') chmodSync(node, 0o755);
  const scope = editor ? { 'data-scope': 'editor', 'editor-home': home } : {};
  const select = () => json(selectionPath(target));
  const doInstall = (pkg, hooks) => install({ target, node, package: pkg, ...scope }, hooks);
  const finish = (receipt, hooks, extra) => install({ target, finalize: true, 'expected-version': receipt.version,
    operation: receipt.editorOperation, ...scope, ...extra }, hooks);
  const rollback = (hooks, extra) => install({ target, rollback: true, ...scope, ...extra }, hooks);
  return { root, target, home, node, doInstall, finish, rollback, select };
}

function packageFixture(f, version, { old = false, probe = false, archiveCommit: exact = archiveCommit } = {}) {
  const pkg = path.join(f.root, `package-${version}`);
  mkdirSync(pkg);
  if (old) {
    const archive = path.join(f.root, `${version}.tar`);
    run('git', ['archive', '--format=tar', `--output=${archive}`, exact, 'src', 'bootstrap', 'package.json'], { cwd: base });
    run('tar', ['-xf', archive, '-C', pkg]);
  } else {
    for (const dir of ['src', 'bootstrap']) cpSync(path.join(base, dir), path.join(pkg, dir), { recursive: true });
    cpSync(path.join(base, 'package.json'), path.join(pkg, 'package.json'));
  }
  if (probe) for (const [entry, kind] of [['src/cli/achat.mjs', 'cli'], ['src/adapters/cli.mjs', 'adapter']]) {
    writeFileSync(path.join(pkg, entry), `let input=''; for await (const data of process.stdin) input+=data;
      console.log(JSON.stringify({ version: ${JSON.stringify(version)}, kind: '${kind}', args: process.argv.slice(2), input, nodeOptions: process.env.NODE_OPTIONS ?? null }));`);
  }
  writeJson(path.join(pkg, 'runtime-lock.json'), { version: process.version, platforms: { [`${process.platform}-${process.arch}`]: {} } });
  writeJson(path.join(pkg, 'release.json'), { format: 1, version, files: files(pkg).map(file => ({ path: file, sha256: sha(path.join(pkg, file)) })) });
  return pkg;
}

test('Editor journal parts bar rollback and old source while preserving a forward installation and guest routes', {
  skip: !release012 || spawnSync('git', ['cat-file', '-e', `${release012}^{commit}`], { cwd: base, windowsHide: true }).status !== 0
    ? 'Previous Editor source fixture is unavailable' : false,
}, async t => {
  const f = fixture(t, { editor: true });
  const oldPackage = packageFixture(f, '0.12.0', { old: true, archiveCommit: release012 });
  f.finish(f.doInstall(oldPackage));
  const oldManager = pathToFileURL(path.join(oldPackage, 'src/editor/manager.mjs')).href;
  const installedOld = pathToFileURL(path.join(f.target, f.select().app, 'src/editor/manager.mjs')).href;
  const oldSource = (script, module = oldManager) => spawnSync(f.node, ['--input-type=module', '-e',
    `import {openManager} from ${JSON.stringify(module)}; ${script}`, f.home, f.root, f.target], { encoding: 'utf8', windowsHide: true });
  const seeded = oldSource(`const [home, work, application] = process.argv.slice(1);
    const manager = await openManager({home, application});
    try {
      const project = manager.saveProject({name:'Legacy',paths:[work]});
      const agents = [{id:'lead',name:'Lead',provider:'codex',model:'default'}];
      const first = await manager.createChat({projectId:project.id,name:'History',agents});
      const sibling = await manager.createChat({projectId:project.id,name:'Stopped',agents});
      manager.storage.journal(first.id,'lead').append('input',{text:'исходная история'});
      console.log(JSON.stringify([project.id,first,sibling]));
    } finally { await manager.close(); }`, installedOld);
  assert.equal(seeded.status, 0, seeded.stderr);
  const [projectId, first, sibling] = JSON.parse(seeded.stdout.trim().split(/\r?\n/).at(-1));
  const journal = chatPaths(path.dirname(first.store)).journalFile('lead');
  const original = readFileSync(journal).subarray(0, -1);
  writeFileSync(journal, original);
  assert.equal(f.doInstall(packageFixture(f, spare[0])).version, spare[0]);
  const filesAt = homePaths(f.home);
  const legacyGuard = readFileSync(filesAt.guardFile);
  const firstOpen = new Storage(f.home, { journalOptions: { partBytes: 100 } }).open();
  try {
    assert.equal(firstOpen.journal(first.id, 'lead').last, 1);
    assert.equal(json(filesAt.storageFile).schema, 1);
    firstOpen.journal(first.id, 'lead').append('input', { text: 'разделение' });
  } finally { firstOpen.close(); }
  const newGuard = readFileSync(filesAt.guardFile);
  const files = [selectionPath(f.target), filesAt.storageFile, filesAt.guardFile, journal,
    path.join(first.store, process.platform === 'win32' ? 'chat.ps1' : 'chat.sh'),
    path.join(sibling.store, process.platform === 'win32' ? 'chat.ps1' : 'chat.sh')];
  const installLock = path.join(f.target, '.local', 'install.lock');
  for (const guard of [legacyGuard, newGuard]) {
    writeFileSync(filesAt.guardFile, guard);
    const before = files.map(file => readFileSync(file));
    assert.throws(() => f.rollback(), /поддержкой частей журналов|supports journal parts/);
    assert.deepEqual(files.map(file => readFileSync(file)), before);
    assert.equal(existsSync(transitionPath(f.target)), false);
    assert.equal(existsSync(installLock), false);
    assert.equal(existsSync(filesAt.lockDir), false);
    const prior = oldSource(`const manager = await openManager({home:process.argv[1]});
      try { await manager.removeConfirmed('projects', ${JSON.stringify(projectId)}, {name:'Legacy',chats:[]}); }
      finally { await manager.close(); }`);
    assert.notEqual(prior.status, 0);
    assert.match(prior.stderr, /storage\.json has layout 2|знает раскладку|newer/);
    assert.deepEqual(files.map(file => readFileSync(file)), before);
  }
  const pending = transitionPath(f.target);
  writeJson(pending, { schema: 1, rollback: true, files: [], roots: [], previous: f.select(),
    scope: { dataScope: 'editor', editorHome: f.select().editorHome, editorStatus: 'bound', editorRootId: f.select().editorRootId },
    selectionBefore: sha(selectionPath(f.target)) });
  const savedTransition = readFileSync(pending);
  assert.throws(() => f.rollback(), /поддержкой частей журналов|supports journal parts/);
  assert.deepEqual(readFileSync(pending), savedTransition);
  assert.equal(existsSync(installLock), false);
  assert.equal(existsSync(filesAt.lockDir), false);
  unlinkSync(pending);
  assert.deepEqual(readFileSync(journal), original);
  const adapter = (...args) => JSON.parse(command(first.store, 'chat', ['adapter', ...args]));
  assert.equal(adapter('connect', '--as', 'guest', '--harness', 'claude', '--session', 'synthetic-id', '--project', f.root).instructions, null);
  assert.equal(adapter('resume', '--as', 'guest', '--harness', 'claude', '--session', 'synthetic-id').hooks, undefined);
  for (const operation of ['install-hooks', 'install-instructions'])
    assert.throws(() => adapter(operation, '--as', 'guest', '--project', f.root), /guests do not install/);
  assert.equal(f.doInstall(packageFixture(f, spare[1])).version, spare[1]);
  const mounted = pathToFileURL(path.join(f.target, f.select().app, 'src/editor/manager.mjs')).href;
  const output = run(f.node, ['--input-type=module', '-e', `import {openManager} from ${JSON.stringify(mounted)};
    const [application,home,first,sibling]=process.argv.slice(1);
    const manager=await openManager({application,home});
    try {
      const journal=manager.storage.journal(first,'lead');
      const saved=[...journal.iterate()].map(event=>event.seq);
      const seq=journal.append('text',{text:'совместимое обновление'}).seq;
      console.log(JSON.stringify({saved,seq,peer:manager.history(sibling,'lead').last,rootId:manager.storage.rootId}));
    } finally {await manager.close();}`, f.target, f.home, first.id, sibling.id]);
  assert.deepEqual(JSON.parse(output), { saved: [1, 2], seq: 3, peer: 0, rootId: json(filesAt.storageFile).rootId });
  assert.deepEqual(readFileSync(journal), original);
});

function command(root, file, args, options = {}) {
  if (process.platform === 'win32') return run(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, `${file}.ps1`), ...args], options);
  return run('/bin/sh', [path.join(root, `${file}.sh`), ...args], options);
}

async function editorChats(f) {
  const manager = await openManager({ home: f.home });
  try {
    const project = manager.saveProject({ name: 'Общий проект', paths: [f.root] });
    const team = [{ id: 'lead', name: 'Лид', provider: 'codex', coordinator: true, model: 'default' }];
    return [await manager.createChat({ projectId: project.id, name: 'Первый чат', agents: team }),
      await manager.createChat({ projectId: project.id, name: 'Остановленный чат', agents: team })];
  } finally { await manager.close(); }
}

function offered(root) {
  const ctx = openChat(root);
  join(ctx, { me: 'alice', session: 'sender' }); join(ctx, { me: 'bob', session: 'receiver' });
  const tokens = ['aaa', 'bbb', 'ccc'];
  const ids = tokens.map(body => send(ctx, { me: 'alice', to: ['bob'], thread: 'work', body }).id);
  const index = snapshot(ctx).index;
  for (const [i, token] of tokens.entries()) ctx.state.saveBatch({ participant: 'bob', token, state: 'offered', session: 'receiver',
    createdAt: new Date().toISOString(), ids: [{ id: ids[i], sha256: index.byId.get(ids[i]).sha256 }] });
  const bob = ctx.state.participantPath('bob'), alice = ctx.state.participantPath('alice');
  const before = readFileSync(bob);
  ctx.state.updateParticipant('bob', previous => ({ ...previous, read: {
    ...previous.read, [ids[0]]: { sha256: index.byId.get(ids[0]).sha256, by: 'inline', token: tokens[0], at: new Date().toISOString() },
  } }));
  writeFileSync(bob, before);
  unlinkSync(alice);
  return { ctx, ids, bob, alice, before };
}

for (const editor of [false, true]) {
  test(`rollback prepares both participant copies before the actual legacy CLI writes (${editor ? 'Editor' : 'standalone'})`, { skip: !canArchive }, async t => {
    const f = fixture(t, { editor });
    if (editor) {
      // The old package predates binding. Start with an already prepared GUI area.
      const home = await openManager({ home: f.home }); await home.close();
    } else initChat(f.target);
    const [old, next] = spare.map((version, i) => packageFixture(f, version, { old: i === 0 }));
    f.doInstall(old);
    const roots = editor ? (await editorChats(f)).map(chat => chat.store) : [f.target];
    // Match the launcher bodies a legacy Editor writes using its selected executable.
    if (editor) for (const root of roots) {
      for (const [name, content] of Object.entries(directConversationFiles(f.node, path.join(f.target, f.select().app, 'src/cli/achat.mjs')))) {
        publishRouteFile(path.join(root, name), content);
      }
    }
    f.doInstall(next);
    const states = roots.map(offered);
    const update = f.select();
    f.rollback({ afterSelection() {
      assert.equal(f.select().version, spare[0]);
      assert.ok(existsSync(path.join(f.target, '.local', 'install.lock')));
      for (const { bob, alice, ids, ctx } of states) {
        assert.ok(existsSync(path.join(ctx.state.stateDir, 'lock.d')));
        assert.ok(existsSync(alice));
        assert.ok(json(bob).read[ids[0]]);
      }
    } });
    assert.notEqual(f.select().version, update.version);
    assert.equal(existsSync(path.join(f.target, '.local', 'install.lock')), false);
    if (editor) assert.equal(existsSync(homePaths(f.home).lockDir), false);
    for (const [i, state] of states.entries()) {
      const { ctx, ids, bob, before } = state;
      assert.equal(existsSync(path.join(ctx.state.stateDir, 'lock.d')), false);
      assert.equal(existsSync(path.join(ctx.state.stateDir, 'bridge-import.d')), false);
      assert.ok(readdirSync(path.dirname(bob)).some(file => file.startsWith('bob.json.recovery-')
        && readFileSync(path.join(path.dirname(bob), file)).equals(before)));
      const output = command(roots[i], 'chat', ['read', 'bbb', '--as', 'bob', '--session', 'receiver', '--unread-only', '--json']);
      assert.deepEqual(JSON.parse(output).messages.map(message => message.id), [ids[1]]);
      const restarted = openChat(roots[i]);
      const value = restarted.state.participant('bob');
      assert.deepEqual(ids.slice(0, 2).map(id => Boolean(value.read[id])), [true, true]);
      assert.deepEqual(unreadOf(restarted, snapshot(restarted), 'bob', value).filter(message => ids.includes(message.id)).map(message => message.id), [ids[2]]);
    }
  });
}

test('a pending first Editor binding rejects rollback and a stale finalizer and confirms a rename that already happened', t => {
  const f = fixture(t, { editor: true });
  const first = packageFixture(f, spare[0]);
  const pending = f.doInstall(first), selection = f.select();
  assert.equal(pending.editorStatus, 'pending');
  assert.equal(existsSync(f.home), false);
  assert.throws(() => f.rollback(), /pending/i);
  assert.throws(() => f.doInstall(packageFixture(f, spare[1])), /complete.*pending/i);
  assert.equal(existsSync(path.join(f.target, 'app', 'releases', spare[1])), false);
  writeJson(selectionPath(f.target), { ...selection, editorOperation: 'another-operation' });
  assert.throws(() => f.finish(pending), /does not match/);
  writeJson(selectionPath(f.target), selection);
  assert.throws(() => f.finish(pending, { afterIdentity() { throw new Error('lost identity acknowledgment'); } }), /lost identity/);
  assert.equal(f.select().editorStatus, 'bound');
  assert.equal(f.finish(pending).editorStatus, 'bound');
  assert.equal(f.select().editorRootId, json(homePaths(f.home).storageFile).rootId);
});

test('an interruption before identity publication fails closed on a now non-empty Editor', t => {
  const f = fixture(t, { editor: true });
  const pending = f.doInstall(packageFixture(f, spare[0]));
  assert.throws(() => f.finish(pending, { beforeIdentity() { throw new Error('interrupted identity'); } }), /interrupted identity/);
  assert.equal(f.select().editorStatus, 'pending');
  assert.throws(() => f.finish(pending), /already contains data/);
  assert.throws(() => f.rollback(), /pending/i);
});

test('an unfinished release keeps the journal until all three primary lock paths are absent', { skip: !canArchive }, async t => {
  const f = fixture(t, { editor: true });
  const old = packageFixture(f, spare[0], { old: true }), next = packageFixture(f, spare[1]);
  f.finish(f.doInstall(old));
  const [first, stopped] = await editorChats(f);
  const roots = [first.store, stopped.store];
  const cli = path.join(f.target, f.select().app, 'src/cli/achat.mjs');
  for (const root of roots) for (const [name, content] of Object.entries(directConversationFiles(f.node, cli))) {
    publishRouteFile(path.join(root, name), content);
  }
  const homeLock = homePaths(f.home).lockDir;
  const core = (root, name) => path.join(root, '.local', 'state', name);
  const paths = [homeLock, ...roots.flatMap(root => [core(root, 'lock.d'), core(root, 'bridge-import.d')])];
  const update = { target: f.target, node: f.node, package: next, 'data-scope': 'editor' };
  const rollback = { target: f.target, rollback: true, 'data-scope': 'editor' };
  for (const item of [
    { name: 'state', options: update, lock: core(first.store, 'lock.d'), fault: 'remove-owner', version: spare[1] },
    { name: 'bridge', options: rollback, lock: core(stopped.store, 'bridge-import.d'), fault: 'remove-owner', version: spare[0] },
    { name: 'home', options: rollback, lock: homeLock, fault: 'read', version: spare[0] },
  ]) {
    if (item.options.rollback && f.select().version === spare[0]) f.doInstall(next);
    const attempt = await faultInstaller(t, f, item.name, { ...item, paths });
    assert.equal(attempt.result.ok, false);
    assert.match(attempt.result.error, /injected (?:owner read|lock rename) failure/);
    if (item.fault === 'remove-owner') assert.match(attempt.result.error, /injected owner unlink failure/);
    assert.ok(attempt.result.error.includes(item.lock));
    assert.deepEqual(attempt.result.remaining, [item.lock]);
    for (const file of paths) assert.ok(attempt.result.attempted.some(event => event.operation === 'read' && event.path === file));
    assert.equal(f.select().version, item.version, 'selection was published before the release fault');
    const journal = readFileSync(transitionPath(f.target));
    const [owner] = readdirSync(item.lock);
    const ownerPath = path.join(item.lock, owner), ownerBytes = readFileSync(ownerPath);
    assert.equal(json(ownerPath).pid, attempt.child.pid);
    assert.equal(attempt.child.exitCode, null);
    assert.throws(() => install(item.options), /local state is busy|directory is in use/);
    assert.deepEqual(readFileSync(ownerPath), ownerBytes);
    assert.deepEqual(readFileSync(transitionPath(f.target)), journal);

    await attempt.finish();
    assert.equal(install(item.options).version, item.version);
    assert.equal(existsSync(path.join(f.target, '.local', 'install.lock')), false);
    assert.equal(existsSync(transitionPath(f.target)), false);
    assert.ok(paths.every(file => !existsSync(file)));
    if (item.options.rollback) {
      const previous = await import(pathToFileURL(path.join(f.target, f.select().app, 'src/editor/layout.mjs')).href);
      previous.acquireLock(homeLock, { waitMs: 0 }).release();
      JSON.parse(command(stopped.store, 'chat', ['who', '--json']));
    }
  }

  const privateFailure = await faultInstaller(t, f, 'private', { options: update, fault: 'private', lock: homeLock, paths }, { live: false });
  assert.equal(privateFailure.result.ok, true);
  assert.deepEqual(privateFailure.result.remaining, []);
  assert.equal(existsSync(transitionPath(f.target)), false);
  assert.ok(readdirSync(path.dirname(homeLock)).some(name => /^manager\.lock\.[a-f0-9]+\.gone$/.test(name)));
});

test('finalize-editor retains its published identity and reports a failed home release', async t => {
  const f = fixture(t, { editor: true });
  const pending = f.doInstall(packageFixture(f, spare[0]));
  const lock = homePaths(f.home).lockDir;
  const options = { target: f.target, finalize: true, 'editor-home': f.home, 'expected-version': pending.version, operation: pending.editorOperation };
  const attempt = await faultInstaller(t, f, 'finalizer', { options, fault: 'remove-owner', lock, paths: [lock] });
  assert.equal(attempt.result.ok, false);
  assert.match(attempt.result.error, /injected owner unlink failure/);
  assert.deepEqual(attempt.result.remaining, [lock]);
  const identity = f.select();
  assert.equal(identity.editorStatus, 'bound');
  assert.equal(identity.editorOperation, pending.editorOperation);
  assert.equal(identity.editorRootId, json(homePaths(f.home).storageFile).rootId);
  assert.throws(() => f.finish(pending), /directory is in use/);
  await attempt.finish();
  inspectExitedFixture(lock, attempt.child.pid, () => f.finish(pending), /directory is in use/);
  assert.equal(f.finish(pending).editorStatus, 'bound');
  assert.deepEqual(f.select(), identity);
  assert.equal(existsSync(lock), false);
});

test('failure to remove install.lock produces a diagnostic with a published selection', async t => {
  const f = fixture(t);
  const old = packageFixture(f, spare[0]), next = packageFixture(f, spare[1]);
  f.doInstall(old);
  const lock = path.join(f.target, '.local', 'install.lock');
  const options = { target: f.target, node: f.node, package: next };
  const { result } = await faultInstaller(t, f, 'install', { options, fault: 'install-lock', lock, paths: [lock] }, { live: false });
  assert.equal(result.ok, false);
  assert.match(result.error, /Could not release installation lock.*injected install lock unlink failure/);
  assert.deepEqual(result.remaining, [lock]);
  assert.equal(f.select().version, spare[1]);
  assert.throws(() => install(options), /Inspect before removing this lock/);
});

test('scope ambiguity, a different rootId, a live Manager and a watcher marker block version selection', async t => {
  const f = fixture(t, { editor: true });
  const first = packageFixture(f, spare[0]), second = packageFixture(f, spare[1]);
  f.finish(f.doInstall(first));
  const original = readFileSync(selectionPath(f.target));
  const { dataScope, editorHome, editorStatus, editorRootId, ...old } = f.select();
  writeJson(selectionPath(f.target), old);
  assert.throws(() => install({ target: f.target, package: second, node: f.node }), /data-scope/);
  assert.deepEqual(f.select(), old);
  writeFileSync(selectionPath(f.target), original);
  const manager = acquireLock(homePaths(f.home).lockDir);
  try { assert.throws(() => f.doInstall(second), /directory is in use/); }
  finally { manager.release(); }
  const [chat] = await editorChats(f);
  const adapter = path.join(chat.store, '.local', 'adapters', 'alice');
  mkdirSync(adapter, { recursive: true });
  const watcher = path.join(adapter, 'watcher.lock');
  writeFileSync(watcher, 'unknown watcher owner');
  assert.throws(() => f.doInstall(second), /watcher/);
  assert.equal(readFileSync(watcher, 'utf8'), 'unknown watcher owner');
  unlinkSync(watcher);
  const storage = homePaths(f.home).storageFile, guard = homePaths(f.home).guardFile;
  for (const file of [storage, guard]) writeJson(file, { ...json(file), rootId: 'c'.repeat(32) });
  assert.throws(() => f.doInstall(second), /rootId/);
  assert.deepEqual(readFileSync(selectionPath(f.target)), original);
});

test('journal finishes managed hook ownership without duplicates and recognizes selection after an uncertain write', async t => {
  const f = fixture(t);
  const old = packageFixture(f, spare[0], { probe: true }), next = packageFixture(f, spare[1], { probe: true });
  f.doInstall(old);
  initChat(f.target);
  const project = path.join(f.root, 'Папка hooks'), config = path.join(project, '.claude', 'settings.local.json');
  mkdirSync(path.dirname(config), { recursive: true });
  const custom = { hooks: [{ type: 'command', command: 'keep-local-custom-hook' }] };
  const customSetting = 'user-owned config field kept outside the journal';
  writeJson(config, { hooks: { Stop: [custom] }, permissions: { allow: ['custom permission'] }, env: { LOCAL_SETTING: customSetting }, other: true });
  const ownerships = [];
  for (const i of [0, 1]) {
    const id = `tester-${i}`, folder = path.join(f.target, '.local', 'adapters', id);
    mkdirSync(folder, { recursive: true });
    writeJson(path.join(folder, 'binding.json'), { harness: 'claude', session: id });
    const installedModule = pathToFileURL(path.join(f.target, f.select().app, 'src/adapters/hooks.mjs')).href;
    run(f.node, ['--input-type=module', '-e', `import {installHooks} from ${JSON.stringify(installedModule)};
      installHooks(process.argv[1], process.argv[2], process.argv[3], { isolatedEnv: process.argv[4] === 'true' });`, f.target, id, project, String(Boolean(i))]);
    ownerships.push(path.join(folder, 'hooks-installation.json'));
  }
  const originalConfig = json(config);
  const duplicateConfig = structuredClone(originalConfig);
  duplicateConfig.hooks.Stop.push(duplicateConfig.hooks.Stop[1]);
  writeJson(config, duplicateConfig);
  assert.throws(() => f.doInstall(next), /ambiguous managed hook/);
  assert.equal(existsSync(transitionPath(f.target)), false);
  assert.deepEqual(json(config), duplicateConfig);
  writeJson(config, originalConfig);
  if (process.platform !== 'win32') chmodSync(config, 0o640);
  const initialMode = statSync(config).mode & 0o777;
  assert.throws(() => f.doInstall(next, { afterRouteFile(file) { if (file === config) throw new Error('after hook settings'); } }), /after hook settings/);
  assert.equal(f.select().version, spare[0]);
  assert.ok(existsSync(transitionPath(f.target)));
  const plan = json(transitionPath(f.target));
  assert.ok(plan.files.find(entry => entry.file === config).json.hooks.length > 0);
  assert.ok(!JSON.stringify(plan).includes(customSetting));
  assert.equal(statSync(config).mode & 0o777, initialMode);
  for (const record of ownerships) assert.match(JSON.stringify(json(record)), /app[/\\]+releases|node/);
  assert.throws(() => command(f.target, 'chat', ['probe']), /requires completion/);
  const planned = readFileSync(config);
  writeJson(config, { ...json(config), foreignEdit: true });
  assert.throws(() => f.doInstall(next), /planned installation file changed/);
  writeFileSync(config, planned);
  assert.throws(() => f.doInstall(next, { afterSelection() { throw new Error('after selection rename'); } }), /after selection rename/);
  assert.equal(f.select().version, spare[1]);
  assert.ok(existsSync(transitionPath(f.target)));
  assert.equal(f.doInstall(next).version, spare[1]);
  assert.equal(existsSync(transitionPath(f.target)), false);
  const configured = json(config);
  assert.deepEqual(configured.hooks.Stop[0], custom);
  assert.ok(configured.permissions.allow.includes('custom permission'));
  assert.equal(configured.other, true);
  assert.equal(configured.env.LOCAL_SETTING, customSetting);
  assert.equal(configured.hooks.Stop.length, 3);
  const direct = JSON.parse(command(f.target, 'chat', ['probe', '--name', 'русский текст'], { env: { ...process.env, NODE_OPTIONS: '--invalid-node-option' } }));
  assert.deepEqual(direct.args, ['probe', '--name', 'русский текст', '--chat', f.target]);
  assert.equal(direct.version, spare[1]); assert.equal(direct.nodeOptions, null);
  const hook = JSON.parse(command(f.target, 'hook', process.platform === 'win32' ? ['-Agent', 'tester-1'] : ['tester-1'], { input: '{"event":"текст"}\n' }));
  assert.equal(hook.kind, 'adapter'); assert.equal(hook.version, spare[1]);
  assert.equal(JSON.parse(hook.input).event, 'текст');
  assert.deepEqual(hook.args, ['hook', '--as', 'tester-1', '--chat', f.target]);
  assert.equal(f.rollback().version, spare[0]);
  assert.equal(JSON.parse(command(f.target, 'chat', ['probe'])).version, spare[0]);
  assert.deepEqual(json(config), configured);
});

test('rollback preserves the selected release through enumeration, damaged pairs and interruption after repair', { skip: !canArchive }, t => {
  const f = fixture(t);
  initChat(f.target);
  const old = packageFixture(f, spare[0], { old: true }), next = packageFixture(f, spare[1]);
  f.doInstall(old);
  f.doInstall(next);
  const { ids, bob, before } = offered(f.target);
  const selection = readFileSync(selectionPath(f.target));
  const participants = path.dirname(bob), moved = `${participants}.saved`;
  const stateDir = path.dirname(participants), stateSaved = `${stateDir}.saved`;
  renameSync(stateDir, stateSaved);
  assert.throws(() => f.rollback(), /ENOENT/);
  renameSync(stateSaved, stateDir);
  assert.deepEqual(readFileSync(selectionPath(f.target)), selection);
  renameSync(participants, moved); writeFileSync(participants, 'not an enumerable directory');
  assert.throws(() => f.rollback(), /expected a directory/i);
  unlinkSync(participants); renameSync(moved, participants);
  assert.deepEqual(readFileSync(selectionPath(f.target)), selection);
  const checkpoint = `${bob}.checkpoint`, after = readFileSync(checkpoint);
  writeFileSync(bob, 'corrupt primary'); writeFileSync(checkpoint, 'corrupt checkpoint');
  assert.throws(() => f.rollback(), /no valid participant state or checkpoint/);
  assert.deepEqual(readFileSync(selectionPath(f.target)), selection);
  assert.equal(readFileSync(bob, 'utf8'), 'corrupt primary');
  assert.equal(readFileSync(checkpoint, 'utf8'), 'corrupt checkpoint');
  writeFileSync(bob, before); writeFileSync(checkpoint, after);
  assert.throws(() => f.rollback({ afterRouteFile() { throw new Error('interrupted after state recovery'); } }), /interrupted after state recovery/);
  assert.deepEqual(readFileSync(selectionPath(f.target)), selection);
  assert.ok(json(bob).read[ids[0]]);
  assert.equal(f.rollback().version, spare[0]);
  assert.ok(json(bob).read[ids[0]]);
});

test('installed Manager routes a fresh chat and preserves the GUI guest boundary on both resume and install-hooks', t => {
  const f = fixture(t, { editor: true });
  f.finish(f.doInstall(packageFixture(f, spare[0])));
  const managerModule = pathToFileURL(path.join(f.target, f.select().app, 'src/editor/manager.mjs')).href;
  const output = run(f.node, ['--input-type=module', '-e', `import {openManager} from ${JSON.stringify(managerModule)};
    const [application, home, projectPath] = process.argv.slice(1);
    const manager = await openManager({ application, home });
    const project = manager.saveProject({ name: 'Fresh', paths: [projectPath] });
    const chat = await manager.createChat({ projectId: project.id, name: 'Fresh chat', agents: [{id:'lead',name:'Lead',model:'default',provider:'codex'}] });
    await manager.openLink(chat);
    await manager.close();
    console.log(JSON.stringify({root:chat.store}));`, f.target, f.home, f.root]);
  const { root } = JSON.parse(output);
  const script = path.join(root, process.platform === 'win32' ? 'chat.ps1' : 'chat.sh');
  assert.ok(readFileSync(script, 'utf8').includes('installation.json'));
  assert.doesNotMatch(readFileSync(script, 'utf8'), /app[/\\]releases/);
  const ctx = openChat(root);
  const folder = path.join(root, '.local', 'adapters', 'legacy');
  const binding = path.join(folder, 'binding.json');
  join(ctx, { me: 'legacy', session: 'claude-test' });
  mkdirSync(folder, { recursive: true });
  const prior = { harness: 'claude', session: 'claude-test', enabled: true, mode: 'after-turn', generation: 'legacy' };
  const adapterCall = (...args) => JSON.parse(command(root, 'chat', ['adapter', ...args]));
  writeJson(binding, prior);
  assert.throws(() => adapterCall('install-hooks', '--as', 'legacy', '--project', f.root), /guests do not install/);
  writeJson(binding, { ...prior, guest: false });
  assert.throws(() => adapterCall('install-hooks', '--as', 'legacy', '--project', f.root), /guests do not install/);
  const ownership = path.join(folder, 'hooks-installation.json');
  const configFile = path.join(f.root, '.claude', 'settings.local.json');
  mkdirSync(path.dirname(configFile), { recursive: true });
  writeJson(configFile, {});
  writeJson(binding, { ...prior, guest: false, project: f.root });
  writeJson(ownership, { configFile, entries: [{ event: 'Stop', group: { hooks: [] } }] });
  const before = readFileSync(ownership);
  const resumed = adapterCall('resume', '--as', 'legacy', '--session', 'claude-test', '--harness', 'claude', '--takeover');
  assert.equal(resumed.hooks, undefined);
  assert.equal(json(binding).guest, true);
  assert.deepEqual(readFileSync(ownership), before);
  assert.throws(() => f.doInstall(packageFixture(f, spare[1])), /guests cannot own project hooks/);
  assert.equal(f.select().version, spare[0]);
});

function historic042(node, cli) {
  // Independent fixture from the 0.4.2 generator.
  const args = `'${node}' '${cli}'`;
  return {
    'chat.ps1': ["$ErrorActionPreference = 'Stop'", '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      '$OutputEncoding = [Text.UTF8Encoding]::new($false)', '$oldOptions = $env:NODE_OPTIONS; $oldNodePath = $env:NODE_PATH',
      'try {', '    $env:NODE_OPTIONS = $null; $env:NODE_PATH = $null', `    & ${args} @args --chat $PSScriptRoot`,
      '    $achatExit = $LASTEXITCODE', '} finally { $env:NODE_OPTIONS = $oldOptions; $env:NODE_PATH = $oldNodePath }',
      'exit $achatExit', ''].join('\r\n'),
    'chat.sh': ['#!/bin/sh', 'dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
      `NODE_OPTIONS= NODE_PATH= exec ${args} "$@" --chat "$dir"`, ''].join('\n'),
  };
}

test('mixed historical and current chat routes follow update, rollback and repeat with one selected CLI and adapter', async t => {
  const f = fixture(t, { editor: true });
  const historical = packageFixture(f, '0.4.2', { probe: true });
  const old = packageFixture(f, spare[0], { probe: true }), next = packageFixture(f, spare[1], { probe: true });
  f.finish(f.doInstall(historical));
  f.doInstall(old);
  const roots = (await editorChats(f)).map(chat => chat.store);
  const historic = historic042(f.node, path.join(f.target, 'app/releases/0.4.2/src/cli/achat.mjs'));
  const contemporary = directConversationFiles(f.node, path.join(f.target, f.select().app, 'src/cli/achat.mjs'));
  for (const [i, templates] of [historic, contemporary].entries()) {
    for (const [name, content] of Object.entries(templates)) publishRouteFile(path.join(roots[i], name), content);
  }
  const previous = readFileSync(selectionPath(f.target));
  for (const [name, script] of Object.entries(historic)) {
    const file = path.join(roots[0], name);
    const foreign = `${script}# user edit\n`;
    publishRouteFile(file, foreign);
    assert.throws(() => f.doInstall(next), error => error.message === `Unrecognised managed route: ${file}`);
    assert.deepEqual(readFileSync(selectionPath(f.target)), previous);
    assert.equal(existsSync(transitionPath(f.target)), false);
    assert.equal(readFileSync(file, 'utf8'), foreign);
    for (const [other, text] of Object.entries(historic)) if (other !== name) {
      assert.equal(readFileSync(path.join(roots[0], other), 'utf8'), text);
    }
    for (const [other, text] of Object.entries(contemporary)) assert.equal(readFileSync(path.join(roots[1], other), 'utf8'), text);
    publishRouteFile(file, script);
  }
  const probe = (root, version, call = command) => {
    for (const kind of ['cli', 'adapter']) {
      const args = ['probe', '--literal', 'значение с пробелом', '--chat', 'an earlier chat option'];
      const output = JSON.parse(call(root, 'chat', kind === 'adapter' ? ['adapter', ...args] : args));
      assert.equal(output.version, version);
      assert.equal(output.kind, kind);
      assert.deepEqual(output.args, [...args, '--chat', root]);
    }
  };
  probe(roots[1], spare[0]);
  f.doInstall(next);
  for (const root of roots) probe(root, spare[1]);
  if (process.platform === 'win32' && process.env.ACHAT_TEST_GIT_BASH) {
    for (const root of roots) {
      const output = run(process.env.ACHAT_TEST_GIT_BASH, [path.join(root, 'chat.sh'), 'adapter', 'probe']);
      const value = JSON.parse(output);
      assert.equal(value.version, spare[1]);
      assert.equal(value.kind, 'adapter');
      assert.equal(path.resolve(value.args.at(-1)), path.resolve(root));
    }
  }
  f.rollback();
  for (const root of roots) probe(root, spare[0]);
  f.doInstall(next);
  for (const root of roots) probe(root, spare[1]);
});

test('a stopped migrated chat already enforces Editor guest rules with an absent or false flag', async t => {
  const f = fixture(t, { editor: true });
  f.finish(f.doInstall(packageFixture(f, spare[0])));
  const [first, stopped] = await editorChats(f);
  const chatRoots = [first.store, stopped.store];
  for (const [i, root] of chatRoots.entries()) {
    const cli = path.join(f.target, f.select().app, 'src/cli/achat.mjs');
    for (const [name, content] of Object.entries(directConversationFiles(f.node, cli))) publishRouteFile(path.join(root, name), content);
    const ctx = openChat(root);
    join(ctx, { me: 'legacy', session: 'legacy-session' });
    ctx.state.updateConfig(({ editorManaged, ...config }) => i ? { ...config, editorManaged: false } : config);
    const folder = path.join(root, '.local', 'adapters', 'legacy');
    mkdirSync(folder, { recursive: true });
    writeJson(path.join(folder, 'binding.json'), {
      guest: false, harness: 'claude', session: 'legacy-session', enabled: true, mode: 'after-turn', generation: 'legacy', project: f.root,
    });
  }
  const configFiles = chatRoots.map(root => path.join(root, '.local', 'config.json'));
  const originalConfigs = configFiles.map(file => readFileSync(file));
  f.doInstall(packageFixture(f, spare[1]));
  assert.deepEqual(configFiles.map(file => readFileSync(file)), originalConfigs);
  for (const root of chatRoots) {
    const binding = id => path.join(root, '.local', 'adapters', id, 'binding.json');
    const adapter = (...args) => JSON.parse(command(root, 'chat', ['adapter', ...args]));
    for (const op of ['install-hooks', 'install-instructions']) {
      assert.throws(() => adapter(op, '--as', 'legacy', '--project', f.root), /guests do not install/);
    }
    assert.equal(json(binding('legacy')).guest, false, 'the denial does not rewrite the old binding');
    assert.throws(() => adapter('connect', '--as', 'immediate', '--harness', 'claude', '--session', 'new-immediate', '--mode', 'immediate'),
      /guests use after-turn or manual delivery/);
    assert.equal(existsSync(binding('immediate')), false);
    const fresh = adapter('connect', '--as', 'fresh', '--harness', 'claude', '--session', 'fresh-session', '--project', f.root);
    assert.equal(json(binding('fresh')).guest, true);
    assert.equal(fresh.instructions, null);
    assert.equal(fresh.nextStep, undefined);
    const prior = adapter('resume', '--as', 'legacy', '--harness', 'claude', '--session', 'legacy-session');
    assert.equal(json(binding('legacy')).guest, true);
    assert.equal(prior.instructions, null);
    assert.equal(prior.hooks, undefined);
    assert.equal(existsSync(path.join(root, '.local', 'adapters', 'legacy', 'hooks-installation.json')), false);
  }
  assert.equal(existsSync(path.join(f.root, '.claude')), false);
  assert.equal(existsSync(path.join(f.root, 'CLAUDE.md')), false);
  assert.deepEqual(configFiles.map(file => json(file).editorManaged), [undefined, false]);

  const outOfScope = path.join(f.root, 'outside');
  initChat(outOfScope);
  const cli = path.join(f.target, f.select().app, 'src', 'adapters', 'cli.mjs');
  const refused = spawnSync(f.node, [cli, 'connect', '--chat', outOfScope, '--as', 'visitor', '--harness', 'claude', '--session', 'outside'], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, ACHAT_APPLICATION: f.target },
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /outside the selected Editor/);
  assert.equal(existsSync(path.join(outOfScope, '.local', 'adapters')), false);
});

test('fresh standalone hooks, resume, explicit uninstall and watcher use the installed route', async t => {
  const f = fixture(t);
  f.doInstall(packageFixture(f, spare[0]));
  const root = f.target, ctx = initChat(root);
  join(ctx, { me: 'legacy', session: 'claude-test' });
  const adapter = path.join(root, '.local', 'adapters');
  const put = (id, value) => {
    const dir = path.join(adapter, id); mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, 'binding.json'), value); return dir;
  };
  const common = { harness: 'claude', session: 'claude-test', enabled: true, mode: 'after-turn', project: f.root };
  const legacy = put('legacy', { ...common, generation: 'old-claude-binding', guest: false });
  put('guest', { ...common, guest: true });
  const record = path.join(legacy, 'hooks-installation.json');
  const adapterCall = (...args) => JSON.parse(command(root, 'chat', ['adapter', ...args]));
  for (const extra of [[], ['--isolated-env']]) {
    const fresh = adapterCall('install-hooks', '--as', 'legacy', '--project', f.root, ...extra);
    assert.equal(fresh.launch, 'managed-conversation-wrapper');
    const [{ group }] = json(record).entries;
    assert.ok(group.hooks[0].args.some(arg => arg === path.join(root, process.platform === 'win32' ? 'hook.ps1' : 'hook.sh')));
  }
  const resumed = adapterCall('resume', '--as', 'legacy', '--session', 'claude-test', '--harness', 'claude');
  assert.equal(resumed.hooks.launch, 'managed-conversation-wrapper');
  const configPath = json(record).configFile;
  assert.equal(json(configPath).hooks.Stop.length, 1);
  const configuration = json(configPath);
  const duplicate = structuredClone(configuration);
  duplicate.hooks.Stop.push(duplicate.hooks.Stop[0]);
  writeJson(configPath, duplicate);
  assert.throws(() => adapterCall('uninstall-hooks', '--as', 'legacy'), /ambiguous managed hook ownership/i);
  assert.deepEqual(json(configPath), duplicate);
  writeJson(configPath, configuration);
  assert.equal(adapterCall('uninstall-hooks', '--as', 'legacy').removed, 5);
  assert.deepEqual(json(record).entries, []);
  const resumedAfterUninstall = adapterCall('resume', '--as', 'legacy', '--session', 'claude-test', '--harness', 'claude');
  assert.equal(resumedAfterUninstall.hooks, undefined);
  assert.deepEqual(json(configPath).hooks.Stop, []);
  assert.throws(() => adapterCall('install-hooks', '--as', 'guest', '--project', f.root), /guests do not install/);
  assert.equal(existsSync(path.join(adapter, 'guest', 'hooks-installation.json')), false);
  join(ctx, { me: 'watcher', session: 'watcher-session' });
  const watcher = put('watcher', { harness: 'codex', session: 'watcher-session', enabled: true, mode: 'after-turn', generation: 'watcher-generation' });
  const marker = path.join(watcher, 'watcher.lock');
  const started = adapterCall('start', '--as', 'watcher');
  assert.equal(started.started, true);
  const waitFor = async condition => {
    const deadline = Date.now() + 12000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('Watcher did not reach its expected state');
      await delay(30);
    }
  };
  try { await waitFor(() => existsSync(marker)); }
  finally { adapterCall('disconnect', '--as', 'watcher'); }
  await waitFor(() => !existsSync(marker) && json(path.join(watcher, 'watcher.json')).stopped);
  assert.equal(json(path.join(watcher, 'watcher.json')).pid, started.pid);
});
