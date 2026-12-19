import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync, unlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { install } from '../../bootstrap/install.mjs';
import { finishEditorMail, prepareEditorMail, reserveEditorMail } from '../../bootstrap/editor-mail.mjs';
import { ISOLATED_STORE } from '../../src/core/conversation-files.mjs';
import { inbox, read, wait as waitForMail } from '../../src/core/delivery.mjs';
import { readMark } from '../../src/core/keyed-participants.mjs';
import { core } from '../../src/editor/chat-bridge.mjs';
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

async function mailUpgrade(t) {
  const f = fixture(t,{editor:true});
  f.finish(f.doInstall(packageFixture(f,spare[0])));
  const chats = await editorChats(f);
  for (const {store} of chats) {
    for (const [name,text] of Object.entries(directConversationFiles(f.node,path.join(f.target,f.select().app,'src/cli/achat.mjs')))) {
      publishRouteFile(path.join(store,name),text);
    }
  }
  const next = packageFixture(f,spare[1]), manifest = path.join(next,'release.json');
  writeJson(manifest,{...json(manifest),editorMailLayout:2});
  return {...f,chats,upgrade: hooks => f.doInstall(next,hooks)};
}

function keyedPackage(f) {
  const next=packageFixture(f,'0.93.0'), manifest=path.join(next,'release.json');
  writeJson(manifest,{...json(manifest),editorMailLayout:3});
  return next;
}

test('Keyed Editor refuses a runtime without SQLite before staging a transfer',async t=>{
  const f=await mailUpgrade(t), next=keyedPackage(f);
  const entry=pathToFileURL(path.join(next,'bootstrap/install.mjs')).href;
  const options={target:f.target,node:f.node,package:next,'data-scope':'editor','editor-home':f.home};
  const before=f.select();
  const attempt=spawnSync(f.node,['--no-experimental-sqlite','--input-type=module','-e',
    'import {install} from '+JSON.stringify(entry)+';install('+JSON.stringify(options)+');'],
    {encoding:'utf8',windowsHide:true,timeout:30000});
  assert.equal(attempt.status,1,attempt.stderr);
  assert.match(attempt.stderr,/requires a Node runtime with node:sqlite/);
  assert.deepEqual(f.select(),before);
  assert(!existsSync(transitionPath(f.target)));
  for(const chat of f.chats) assert.ok(statSync(path.join(chat.store,'store.git')).isDirectory());
});

test('Keyed Editor creates a new chat and retains its messages and receipts in the archive',async t=>{
  const f=fixture(t,{editor:true});
  f.finish(f.doInstall(keyedPackage(f)));
  const module=pathToFileURL(path.join(f.target,f.select().app,'src/editor/manager.mjs')).href;
  const archive=run(f.node,['--input-type=module','-e',`
    import {openManager} from ${JSON.stringify(module)};
    import {openChat,join,send} from ${JSON.stringify(new URL('../core/chat.mjs',module).href)};
    import {read} from ${JSON.stringify(new URL('../core/delivery.mjs',module).href)};
    const [application,home,work]=process.argv.slice(1);
    const m=await openManager({home,application});
    try {
      const project=m.saveProject({name:'Project',paths:[work]});
      const chat=await m.createChat({projectId:project.id,name:'Chat',agents:[
        {id:'a',name:'A',provider:'codex',coordinator:true,model:'default'}]});
      const ctx=openChat(chat.store);
      for (const me of ['a','b']) join(ctx,{me,session:'test-'+me});
      const {id}=send(ctx,{me:'a',to:['b'],thread:'test',body:'stored'});
      read(ctx,{me:'b',id}).commit();
      const head=ctx.store.head();
      const task=m.removeConfirmed('chats',chat.id,{name:chat.name,chats:[
        {id:chat.id,name:chat.name,teamRevision:chat.teamRevision??0}]});
      const job=m.removalJobs.get(task.id);
      await job.done;
      if(job.result.stage!=='done') throw Error(JSON.stringify(job.result));
      console.log(JSON.stringify({folder:job.result.folder,id,head,chatId:chat.id}));
    } finally {await m.close();}`,f.target,f.home,f.root]);
  const {folder,id,head,chatId}=JSON.parse(archive);
  const root=path.join(folder,'conversation'), ctx=openChat(root);
  assert(ctx.state.keyed);
  assert(readMark(ctx.state.participant('b').read,id));
  assert.equal(core.archive(root,{chatId,verifyOnly:true}).head,head);
  assert.equal(read(ctx,{me:'b',id,unreadOnly:true}).printed,0);
  await Promise.resolve();
});

for (const from of [1,2]) test('Keyed Editor mail resumes an upgrade from layout '+from+' with a committed checkpoint',async t=>{
  const f=await mailUpgrade(t);
  if (from===2) f.upgrade();
  const {store:root,id:chatId}=f.chats[0];
  const old=openChat(root);
  for (const me of ['a','b']) join(old,{me,session:'test-'+me});
  const post=body=>send(old,{me:'a',to:['b'],thread:'work',type:'question',needsReply:true,body}).id;
  const seen=post('seen');
  read(old,{me:'b',id:seen}).commit();
  const interrupted=post('receipt only in checkpoint');
  const fresh=post('fresh');
  const {token}=inbox(old,{me:'b'});
  const delayed=read(old,{me:'b',token});
  assert.deepEqual(delayed.messages.map(m=>m.id),[interrupted,fresh]);
  const receipt=read(old,{me:'b',id:interrupted});
  const file=old.state.participantPath('b'), primary=sha(file);
  withMailFaults(t,{renameSync:rename=>(from,to)=>{
    if (to===file) throw Error('paused after checkpoint');
    return rename(from,to);
  }},()=>assert.throws(()=>receipt.commit(),/paused after checkpoint/));
  // Avoid an ordinary participant read here: it would repair the primary.
  const checkpoint=sha(file+'.checkpoint'), saved=json(file+'.checkpoint').value;
  assert.equal(sha(file),primary);
  assert.equal(json(file+'.checkpoint').previousHash,primary);
  assert.equal(json(file).read[interrupted],undefined);
  assert.ok(saved.read[interrupted]);
  const header=old.store.head();
  const next=keyedPackage(f);
  const upgrade=hooks=>f.doInstall(next,hooks);
  const stop=()=>{throw Error('paused mail upgrade');};
  for(const hook of ['afterMailMove','afterMailSwitch','afterSelection']) {
    assert.throws(()=>upgrade({[hook]:stop}),/paused mail upgrade/);
    assert.ok(existsSync(transitionPath(f.target)));
  }
  const record=json(transitionPath(f.target)).mail.find(m=>m.id===chatId);
  const backup=path.join(root,record.folder,'l','state','participants','b.json');
  assert.equal(sha(backup),primary);
  assert.equal(sha(backup+'.checkpoint'),checkpoint);
  assert.equal(upgrade().version,'0.93.0');
  assert.equal(f.select().editorMailLayout,3);
  assert.throws(()=>delayed.commit());
  assert.throws(()=>post('late'));
  const active=openChat(root);
  assert.equal(active.store.head(),header);
  const {read:marks,...member}=active.state.participant('b');
  const {read:prior,...previous}=saved;
  assert.deepEqual(member,previous);
  assert.deepEqual(readMark(marks,seen),prior[seen]);
  assert.deepEqual(readMark(marks,interrupted),prior[interrupted]);
  assert.equal(readMark(marks,fresh),undefined);
  assert.equal(existsSync(active.state.participantPath('b')),false);
  const cli=path.join(f.target,f.select().app,'src/cli/achat.mjs');
  const fetch=()=>JSON.parse(run(f.node,[cli,'read',token,'--chat',root,'--as','b','--unread-only','--json']));
  assert.deepEqual(fetch().messages.map(m=>m.id),[fresh]);
  assert.equal(fetch().printed,0);
  assert.equal(sha(backup),primary);
  assert.equal(sha(backup+'.checkpoint'),checkpoint);
  assert.equal(core.archive(root,{chatId,verifyOnly:true}).head,header);
  assert.throws(()=>f.rollback(),/isolated Editor conversations|journal parts/);
  assert.equal(upgrade().version,'0.93.0');
});

test('Keyed Editor retries a failed database publication and detects a missing staged receipt before switching',async t=>{
  const f=await mailUpgrade(t), next=keyedPackage(f);
  const upgrade=hooks=>f.doInstall(next,hooks);
  const {store:root,id}=f.chats[0], ctx=openChat(root);
  for (const me of ['a','b']) join(ctx,{me,session:'test-'+me});
  const post=send(ctx,{me:'a',to:['b'],thread:'test',body:'seen'}).id;
  read(ctx,{me:'b',id:post}).commit();
  const original=path.join(root,'.local/state/participants/b.json'), before=sha(original);
  const taken=path.join(root,'.mail-v3');
  mkdirSync(taken);
  assert.throws(()=>upgrade(),/destination is occupied/);
  assert(!existsSync(transitionPath(f.target)));
  renameSync(taken,path.join(f.root,'held'));
  const attempted=[];
  withMailFaults(t,{renameSync: rename=>(from,to)=>{
    if (path.basename(to)==='receipts.sqlite') {
      attempted.push(from);
      throw new Error('paused database publication');
    }
    return rename(from,to);
  }},()=>{
    for (let i=0;i<2;i++) {
      assert.throws(()=>upgrade(),/paused database publication/);
      assert.equal(attempted.length,i+1);
      assert(!existsSync(attempted[i]));
    }
  });
  const stage=json(transitionPath(f.target)).mailStage.find(m=>m.id===id);
  const dbFile=path.join(root,stage.folder,'n/state/receipts.sqlite');
  assert(!existsSync(dbFile));
  // A Windows sharing lock can deny rename and then rm on the same file.
  // Retry from the journal without creating a second copy in that directory.
  const pending=attempted[0], neighbor=path.join(path.dirname(pending),'receipts-neighbor.sqlite');
  writeFileSync(neighbor,'keep',{flag:'wx'});
  let cleanups=0;
  withMailFaults(t,{
    renameSync:rename=>(from,to)=>{
      if (path.basename(to)!=='receipts.sqlite') return rename(from,to);
      assert.equal(from,pending);
      throw Object.assign(Error('database is busy'),{code:'EBUSY',syscall:'rename'});
    },
    rmSync:rm=>(file,...args)=>{
      if (file!==pending) return rm(file,...args);
      cleanups++;
      throw Object.assign(Error('sharing violation'),{code:'EPERM'});
    },
  },()=>{
    assert.throws(()=>upgrade(),{code:'EBUSY',syscall:'rename',message:/database is busy.*sharing violation/});
    const bytes=sha(pending);
    assert.throws(()=>upgrade(),{code:'EBUSY',syscall:'rename'});
    assert.equal(sha(pending),bytes);
    assert.equal(cleanups,1);
  });
  const saved=readFileSync(pending);
  const changed=new (process.getBuiltinModule('node:sqlite').DatabaseSync)(pending);
  try { changed.exec("INSERT INTO participants VALUES('unexpected','{}')"); }
  finally { changed.close(); }
  const mismatch=sha(pending);
  assert.throws(()=>upgrade(),/Temporary database differs/);
  assert.equal(sha(pending),mismatch);
  assert.equal(sha(original),before);
  writeFileSync(pending,saved);
  // A reconstruction can preserve every row and pass integrity_check
  // while losing the keys used by ON CONFLICT on the first real write.
  function rejectMissingKey(file,table) {
    const bytes=readFileSync(file);
    const db=new (process.getBuiltinModule('node:sqlite').DatabaseSync)(file);
    try {
      const rows=()=>db.prepare('SELECT * FROM '+table+' ORDER BY 1,2').all();
      const prior=rows();
      db.exec('BEGIN; CREATE TABLE copy AS SELECT * FROM '+table+
        '; DROP TABLE '+table+'; ALTER TABLE copy RENAME TO '+table+'; COMMIT');
      assert.deepEqual(rows(),prior);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    } finally { db.close(); }
    const modified=sha(file);
    assert.throws(()=>upgrade(),error=>/Unexpected receipt database schema/.test(error.message) && error.message.includes(file));
    assert.equal(sha(file),modified);
    assert.equal(sha(original),before);
    assert(!existsSync(taken));
    assert.equal(f.select().version,spare[0]);
    writeFileSync(file,bytes);
  }
  rejectMissingKey(pending,'receipts');
  assert.throws(()=>upgrade({afterMailCopy(){throw Error('paused after copy');}}),/paused after copy/);
  assert(!existsSync(pending));
  assert.equal(readFileSync(neighbor,'utf8'),'keep');
  rejectMissingKey(dbFile,'participants');
  const db=new (process.getBuiltinModule('node:sqlite').DatabaseSync)(dbFile);
  try { assert.equal(db.prepare('DELETE FROM receipts WHERE recipient=? AND id=?').run('b',post).changes,1); }
  finally { db.close(); }
  assert.throws(()=>upgrade(),/copy differs/);
  assert.equal(sha(original),before);
  assert.ok(statSync(path.join(root,'store.git')).isDirectory());
  assert(!existsSync(taken));
  assert.equal(f.select().version,spare[0]);
});

function withMailFaults(t, methods, run) {
  const faults = Object.entries(methods).map(([name,wrap])=>t.mock.method(fs,name,wrap(fs[name])));
  syncBuiltinESMExports();
  try { run(); }
  finally {
    for (const fault of faults) fault.mock.restore();
    syncBuiltinESMExports();
  }
}

test('Editor mail checks link support in each chat before closing the previous installation', async t => {
  const f = await mailUpgrade(t), roots = f.chats.map(chat=>chat.store).sort();
  const before = roots.map(root => [readdirSync(root),readFileSync(path.join(root,'chat.ps1'))]);
  const blocked = roots.at(-1);
  withMailFaults(t,{linkSync: original => (from,to) => {
    if (to.startsWith(blocked+path.sep)) throw Object.assign(new Error('unsupported link'),{code:'ENOTSUP'});
    return original(from,to);
  }},()=>{
    for (let pass=0;pass<2;pass++) {
      assert.throws(()=>f.upgrade(),e=>e.code==='ENOTSUP' && e.message.includes(blocked));
      assert.equal(existsSync(transitionPath(f.target)),false);
      assert.equal(f.select().version,spare[0]);
      for (const [i,root] of roots.entries()) {
        assert.deepEqual([readdirSync(root),readFileSync(path.join(root,'chat.ps1'))],before[i]);
        assert.ok(statSync(path.join(root,'.local/config.json')).isFile());
        assert.ok(statSync(path.join(root,'store.git/HEAD')).isFile());
      }
    }
  });
  assert.equal(f.upgrade().version,spare[1]);
});

test('Editor mail resumes across both renames and publication without replacing a chat or its data', async t => {
  const f = await mailUpgrade(t), [first] = f.chats;
  const ctx = openChat(first.store);
  join(ctx,{me:'alice',session:'synthetic'});
  join(ctx,{me:'bob',session:'synthetic-b'});
  const {id} = send(ctx,{me:'alice',to:['bob'],thread:'work',body:'retained'});
  const original = readFileSync(ctx.state.participantPath('alice'));
  const journal = transitionPath(f.target);
  const interrupted = () => { throw new Error('synthetic interruption'); };
  for (const hook of ['afterMailMove','afterMailMove','afterMailSwitch','afterSelection']) {
    assert.throws(()=>f.upgrade({[hook]:interrupted}),/synthetic interruption/);
    assert.equal(json(journal).mail.length,2);
    assert.equal(f.select().version,hook === 'afterSelection' ? spare[1] : spare[0]);
    assert.equal(existsSync(homePaths(f.home).lockDir),false);
  }
  const saved = json(journal).mail.find(item=>item.id===first.id);
  f.upgrade();
  assert.equal(existsSync(journal),false);
  for (const {store} of f.chats) {
    for (const name of ['store.git','.local']) assert.ok(statSync(path.join(store,name)).isFile());
  }
  const active = path.join(first.store,'.mail/state/participants/alice.json');
  assert.deepEqual(readFileSync(active),original);
  const prior = path.join(first.store,saved.folder,'l/state/participants/alice.json');
  assert.deepEqual(readFileSync(prior),original);
  const fresh = openChat(first.store);
  assert.ok(snapshot(fresh).index.byId.has(id));
  fresh.state.updateParticipant('alice',p=>({...p,note:'test'}));
  assert.deepEqual(readFileSync(prior),original);
  assert.throws(()=>f.rollback(),/isolated Editor conversations/);
  assert.equal(existsSync(journal),false);
  f.upgrade();
  assert.equal(openChat(first.store).state.participant('alice').note,'test');
});

test('Editor mail blocks legacy init before retiring Git and never exposes a short marker', async t => {
  const f = await mailUpgrade(t);
  const original = fs.writeFileSync;
  let markers = 0;
  const fault = t.mock.method(fs,'writeFileSync',(file,bytes,...args) => {
    if (bytes === ISOLATED_STORE && ++markers === 2) {
      original(file,bytes.slice(0,4),...args);
      throw Object.assign(new Error('synthetic disk full'),{code:'ENOSPC'});
    }
    return original(file,bytes,...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(()=>f.upgrade(),{code:'ENOSPC'});
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  const {roots} = json(transitionPath(f.target)), root = roots[0].root;
  assert.equal(readFileSync(path.join(root,'.local'),'utf8'),ISOLATED_STORE);
  assert.ok(statSync(path.join(root,'store.git/HEAD')).isFile());
  assert.equal(f.select().version,spare[0]);
  assert.equal(f.upgrade().version,spare[1]);
  assert.equal(readFileSync(path.join(root,'store.git'),'utf8'),ISOLATED_STORE);
});

test('Editor mail preflights every target and reuses the registered copy across failed attempts', async t => {
  const f = await mailUpgrade(t), journal = transitionPath(f.target);
  const [a,b] = f.chats.map(chat=>chat.store).sort();
  const stages = root=>readdirSync(root).filter(name=>name.startsWith('.v1-'));
  const obstruction = path.join(b,'.mail');
  mkdirSync(obstruction);
  for (let i=0;i<2;i++) {
    assert.throws(()=>f.upgrade(),/destination is occupied/);
    assert.deepEqual(stages(a),[]);
  }
  renameSync(obstruction,path.join(f.root,'held'));
  const reserved = path.join(b,'.local/git');
  mkdirSync(reserved);
  assert.throws(()=>f.upgrade(),/Reserved conversation path/);
  const records = json(journal).mailStage;
  const copy = path.join(a,records[0].folder,'n/git/HEAD');
  const inode = statSync(copy).ino;
  assert.throws(()=>f.upgrade(),/Reserved conversation path/);
  assert.deepEqual(json(journal).mailStage,records);
  assert.equal(statSync(copy).ino,inode);
  renameSync(reserved,path.join(f.root,'saved'));
  f.upgrade();
  for (const [i,root] of [a,b].entries()) assert.deepEqual(stages(root),[records[i].folder]);
  assert.equal(statSync(path.join(a,'.mail/git/HEAD')).ino,inode);
});

test('Editor mail resumes a short registered copy only when its bytes match the source', async t => {
  const f = await mailUpgrade(t), journal = transitionPath(f.target);
  let partial, dest;
  withMailFaults(t,{
    openSync: original => (file,flags,...args) => {
      const fd = original(file,flags,...args);
      if (flags==='wx' && file.endsWith(path.sep+path.join('n','git','HEAD'))) {
        partial = file;
        dest = fd;
      }
      return fd;
    },
    writeSync: original => (fd,buffer,...args) => {
      if (fd!==dest) return original(fd,buffer,...args);
      dest = undefined;
      original(fd,buffer,0,4);
      throw Object.assign(new Error('synthetic disk full'),{code:'ENOSPC'});
    },
    unlinkSync: original => file => {
      if (file===partial) throw Object.assign(new Error('synthetic cleanup busy'),{code:'EBUSY'});
      return original(file);
    }
  },()=>assert.throws(()=>f.upgrade(),{code:'ENOSPC'}));
  const {roots,mailStage} = json(journal), root = roots[0].root;
  const source = readFileSync(path.join(root,'store.git/HEAD'));
  assert.equal(partial,path.join(root,mailStage[0].folder,'n/git/HEAD'));
  assert.deepEqual(readFileSync(partial),source.subarray(0,4));
  const inode = statSync(partial).ino;
  writeFileSync(partial,'oops');
  assert.throws(()=>f.upgrade(),/Unexpected staged conversation file/);
  assert.equal(readFileSync(partial,'utf8'),'oops');
  assert.deepEqual(readFileSync(path.join(root,'store.git/HEAD')),source);
  assert.deepEqual(json(journal).mailStage,mailStage);
  writeFileSync(partial,source.subarray(0,4));
  assert.equal(f.upgrade().version,spare[1]);
  assert.equal(statSync(path.join(root,'.mail/git/HEAD')).ino,inode);
  assert.deepEqual(readFileSync(path.join(root,'.mail/git/HEAD')),source);
});

test('Editor mail checks the whole prefix across buffer boundaries before extending a read-only object', t => {
  const root = scratch('part'), roots = [{root,id:'chat'}];
  t.after(()=>cleanup(root));
  initChat(root);
  const file = path.join(root,'store.git/objects/test-data');
  const bytes = Buffer.alloc(300000,97), interrupted = 150001;
  writeFileSync(file,bytes);
  chmodSync(file,0o444);
  const stages = reserveEditorMail(roots);
  const object = path.join(root,stages[0].folder,'n/git/objects/test-data');
  let dest;
  withMailFaults(t,{
    openSync: original => (name,...args) => {
      const fd = original(name,...args);
      if (name===object) dest = fd;
      return fd;
    },
    writeSync: original => (fd,buffer,offset,length,...args) => {
      if (fd!==dest) return original(fd,buffer,offset,length,...args);
      const remaining = interrupted-fs.fstatSync(fd).size;
      if (!remaining) throw new Error('short object');
      return original(fd,buffer,offset,Math.min(remaining,length));
    }
  },()=>assert.throws(()=>prepareEditorMail(roots,stages),/short object/));
  const short = readFileSync(object);
  assert.equal(short.length,interrupted);
  short[interrupted-1]++;
  writeFileSync(object,short);
  assert.throws(()=>prepareEditorMail(roots,stages),/Unexpected staged conversation file/);
  assert.deepEqual(readFileSync(object),short);
  writeFileSync(object,bytes.subarray(0,interrupted));
  prepareEditorMail(roots,stages);
  assert.deepEqual(readFileSync(object),bytes);
  assert.equal(statSync(object).mode & 0o200,0);
});

test('Editor mail resumes only after the lock owner exits on either side of selection', async t => {
  const f = await mailUpgrade(t);
  const options = {target:f.target,node:f.node,package:path.join(f.root,'package-'+spare[1]),'data-scope':'editor'};
  for (const [at,dir,name] of [[0,'.local','bridge-import.d'],[1,'.mail','lock.d']]) {
    const lock = path.join(f.chats[0].store,dir,'state',name);
    const attempt = await faultInstaller(t,f,'mail-'+at,{options,lock,paths:[lock],fault:'remove-owner'});
    try {
      assert.equal(attempt.result.ok,false);
      assert.match(attempt.result.error,/injected owner unlink failure/);
      assert.deepEqual(attempt.result.remaining,[lock]);
      assert.equal(f.select().version,spare[at]);
      const owners = readdirSync(lock);
      assert.throws(()=>f.upgrade(),/Conversation lock is occupied/);
      assert.deepEqual(readdirSync(lock),owners);
    } finally { await attempt.finish(); }
    // Keep evidence outside the conversation trees covered by the migration digest.
    inspectExitedFixture(lock,attempt.child.pid,()=>f.upgrade(),/Conversation lock is occupied/,path.join(f.root,name));
  }
  assert.equal(f.upgrade().version,spare[1]);
  assert.equal(existsSync(transitionPath(f.target)),false);
});

test('Editor mail retries interrupted time and permission updates after copying the last byte', t => {
  const root = scratch('busy'), roots = [{root,id:'chat'}];
  t.after(()=>cleanup(root));
  initChat(root);
  const name = path.join('adapters','b','busy'), source = path.join(root,'.local',name);
  mkdirSync(path.dirname(source),{recursive:true});
  writeFileSync(source,'busy');
  const time = new Date(Date.now()-45*60000);
  fs.utimesSync(source,time,time);
  chmodSync(source,0o444);
  const stages = reserveEditorMail(roots), file = path.join(root,stages[0].folder,'n',name);
  const resume = ()=>prepareEditorMail(roots,stages);
  withMailFaults(t,{
    futimesSync: () => () => { throw new Error('busy time failed'); }
  },()=>assert.throws(resume,/busy time failed/));
  assert.equal(readFileSync(file,'utf8'),'busy');
  const inode = statSync(file).ino;
  withMailFaults(t,{
    chmodSync: original => (target,mode) => {
      if (target===file) throw new Error('permission update failed');
      return original(target,mode);
    }
  },()=>assert.throws(resume,/permission update failed/));
  assert.equal(Math.round(statSync(file).mtimeMs),time.getTime());
  resume();
  assert.equal(statSync(file).ino,inode);
  assert.equal(statSync(file).mode & 0o200,0);
  assert.equal(Math.round(statSync(file).mtimeMs),time.getTime());
});

test('Editor mail preserves the age of busy markers for idle and active guests', async t => {
  const f = await mailUpgrade(t), root = f.chats[0].store, ctx = openChat(root);
  for (const me of ['a','b','c']) join(ctx,{me,session:me});
  const markers = [];
  for (const [me,minutes] of [['b',45],['c',1]]) {
    send(ctx,{me:'a',to:[me],type:'question',thread:'test',needsReply:true,body:me});
    const name = path.join('adapters',me,'busy'), file = path.join(root,'.local',name);
    mkdirSync(path.dirname(file),{recursive:true});
    writeFileSync(file,'busy');
    const time = new Date(Date.now()-minutes*60000);
    fs.utimesSync(file,time,time);
    markers.push({me,name,time});
  }
  f.upgrade();
  const live = openChat(root);
  for (const {me,name,time} of markers) {
    const busyFile = path.join(root,'.mail',name);
    assert.equal(Math.round(statSync(busyFile).mtimeMs),time.getTime());
    const result = await waitForMail(live,{me,session:me,busyFile,timeoutMs:5,pollMs:5});
    assert.equal(result.wake,me==='b');
  }
});

test('Editor mail indexes only open legacy batches and rechecks the index before resuming', async t => {
  const f = await mailUpgrade(t), root = f.chats[0].store;
  const {state} = openChat(root);
  const put = (participant,token,createdAt,status='offered') =>
    state.writeJson(state.batchPath(participant,token),{participant,token,createdAt,state:status});
  put('a','b1','2026-06-03');
  put('a','b2','2026-06-01');
  put('a','b3','2026-06-02','read');
  put('b','b4','2026-06-02','expired');
  put('c','b5','2026-06-01');
  const original = '  [ "b5" ]\n';
  writeFileSync(path.join(root,'.local/state/batches/c/.offered'),original);
  assert.throws(()=>f.upgrade({afterSelection(){throw new Error('stop after selection');}}),/stop after selection/);
  const index = id=>path.join(root,'.mail/state/batches',id,'.offered');
  assert.deepEqual(json(index('a')),['b2','b1']);
  assert.deepEqual(json(index('b')),[]);
  assert.equal(readFileSync(index('c'),'utf8'),original);
  const saved = readFileSync(index('a'));
  writeFileSync(index('a'),'[]');
  assert.throws(()=>f.upgrade(),/Unexpected conversation batch index/);
  writeFileSync(index('a'),saved);
  f.upgrade();
  const live = openChat(root);
  t.mock.method(live.state,'batches',()=>assert.fail('scanned historical batches'));
  assert.deepEqual(live.state.activeBatches('a').map(item=>item.token),['b2','b1']);
  assert.deepEqual(live.state.activeBatches('b'),[]);
  assert.equal(live.state.batch('a','b3').state,'read');
});

test('Editor mail resumes a published index after its temporary name could not be removed', async t => {
  const f = await mailUpgrade(t), {store:root,id} = f.chats[0];
  const {state} = openChat(root);
  state.writeJson(state.batchPath('b','b1'),{participant:'b',token:'b1',state:'offered',createdAt:'2026-06-01'});
  let scratchFile;
  withMailFaults(t,{
    unlinkSync: original => file => {
      if (file.startsWith(root+path.sep) && path.basename(file).startsWith('.offered.')) {
        scratchFile = file;
        throw Object.assign(new Error('synthetic cleanup busy'),{code:'EBUSY'});
      }
      return original(file);
    }
  },()=>assert.throws(()=>f.upgrade(),{code:'EBUSY'}));
  const record = json(transitionPath(f.target)).mail.find(item=>item.id===id);
  const backup = path.join(root,record.folder), index = path.join(backup,'n/state/batches/b/.offered');
  assert.deepEqual(json(index),['b1']);
  assert.equal(statSync(scratchFile).ino,statSync(index).ino);
  assert.equal(path.dirname(scratchFile),backup);
  const other = index+'.unknown.tmp';
  writeFileSync(other,'keep',{flag:'wx'});
  assert.throws(()=>f.upgrade(),/Conversation copy differs/);
  assert.equal(readFileSync(other,'utf8'),'keep');
  renameSync(other,path.join(f.root,'preserved'));
  assert.equal(f.upgrade().version,spare[1]);
  assert.equal(statSync(path.join(root,'.mail/state/batches/b/.offered')).nlink,1);
  assert.deepEqual(openChat(root).state.activeBatches('b').map(item=>item.token),['b1']);
});

for (const published of [false,true]) {
  test(`Editor mail rejects a hard link to the original in the ${published ? 'published' : 'staged'} copy`, t => {
    const root = scratch('alias'), roots = [{root,id:'chat'}];
    t.after(()=>cleanup(root));
    initChat(root);
    const records = prepareEditorMail(roots), backup = path.join(root,records[0].folder);
    if (published) finishEditorMail(roots,records,{},false);
    const source = path.join(published ? path.join(backup,'l') : path.join(root,'.local'),'config.json');
    const target = path.join(published ? path.join(root,'.mail') : path.join(backup,'n'),'config.json');
    const saved = path.join(backup,'saved-config'), bytes = readFileSync(source);
    renameSync(target,saved);
    fs.linkSync(source,target);
    const resume = ()=>finishEditorMail(roots,records,{},true);
    assert.throws(resume,error=>error.message.includes('independent') && error.message.includes(target));
    assert.equal(existsSync(path.join(root,'.mail')),published);
    assert.equal(statSync(path.join(root,'store.git')).isDirectory(),!published);
    assert.deepEqual(readFileSync(source),bytes);
    renameSync(target,path.join(backup,'preserved-link'));
    renameSync(saved,target);
    resume();
    const active = path.join(root,'.mail/config.json');
    assert.equal(statSync(active).nlink,1);
    assert.deepEqual(readFileSync(active),bytes);
    assert.deepEqual(readFileSync(path.join(backup,'l/config.json')),bytes);
  });
}

test('Editor mail refuses a late change to the old data and preserves both versions for inspection', async t => {
  const f = await mailUpgrade(t);
  const root = f.chats[0].store, file = path.join(root,'.local/config.json');
  const original = readFileSync(file);
  const changed = Buffer.concat([original,Buffer.from(' ')]);
  assert.throws(()=>f.upgrade({afterMailCopy:()=>writeFileSync(file,changed)}),/changed during transition/);
  const record = json(transitionPath(f.target)).mail.find(item=>item.id===f.chats[0].id);
  assert.deepEqual(readFileSync(path.join(root,record.folder,'l/config.json')),changed);
  assert.deepEqual(readFileSync(path.join(root,record.folder,'n/config.json')),original);
  assert.equal(existsSync(path.join(root,'.mail')),false);
  assert.throws(()=>f.upgrade(),/changed during transition/);
  assert.equal(f.select().version,spare[0]);
});

test('Editor mail rechecks the bundled runtime after copying and verifies the saved copy before retry', async t => {
  const f = await mailUpgrade(t), journal = transitionPath(f.target);
  let processUnderTest, exited;
  try {
    assert.throws(()=>f.upgrade({afterMailCopy() {
      processUnderTest = spawn(f.node,['-e','process.stdin.resume()'],{windowsHide:true,stdio:['pipe','ignore','inherit']});
      exited = new Promise(resolve=>processUnderTest.once('close',resolve));
    }}),error=>error.code==='ACHAT_RUNTIME_BUSY' && error.pids.includes(processUnderTest.pid) && !error.cleanDeferral);
  } finally {
    processUnderTest?.stdin.end();
    assert.equal(await exited,0);
  }
  assert.equal(f.select().version,spare[0]);
  const {roots,mail} = json(journal);
  const copy = path.join(roots[0].root,mail[0].folder,'n/config.json'), saved = readFileSync(copy);
  writeFileSync(copy,Buffer.concat([saved,Buffer.from(' ')]));
  assert.throws(()=>f.upgrade(),/copy differs/);
  assert.ok(roots.every(({root})=>existsSync(path.join(root,'store.git/HEAD'))));
  writeFileSync(copy,saved);
  f.upgrade();
  assert.equal(f.select().version,spare[1]);
});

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

test('an active bundled runtime defers an upgrade without changing the selected version or a pending plan', async t => {
  const f = fixture(t), other = fixture(t);
  const first = packageFixture(f, spare[0]), second = packageFixture(f, spare[1]);
  f.doInstall(first);
  const before = readFileSync(selectionPath(f.target));
  const journal = transitionPath(f.target);
  async function holding(node, check) {
    const child = spawn(node, ['-e', "process.stdin.resume(); process.stdout.write('ready')"],
      { windowsHide:true, stdio:['pipe','pipe','inherit'] });
    const exited = new Promise(resolve => child.once('close',resolve));
    try {
      await new Promise((resolve,reject) => {
        child.once('error',reject);
        child.once('close',()=>reject(new Error('Runtime stopped before readiness')));
        child.stdout.once('data',resolve);
      });
      check(child.pid);
    } finally {
      child.stdin.end();
      assert.equal(await exited,0);
    }
  }
  const alias = path.join(f.root,'alias');
  symlinkSync(f.target,alias,process.platform==='win32'?'junction':'dir');
  const aliasNode = path.join(alias,path.relative(f.target,f.node));
  const throughAlias = () => install({target:alias, node:aliasNode, package:second});
  const external = path.join(f.target, 'external');
  symlinkSync(other.target,external,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>install({target:alias,node:path.join(alias,'external',path.relative(other.target,other.node)),package:second}),
    /Invalid package path|Path escapes installation/);
  assert.deepEqual(readFileSync(selectionPath(f.target)),before);
  for (const node of [f.node,aliasNode]) await holding(node,pid=>{
    assert.throws(node===f.node ? throughAlias : ()=>f.doInstall(second),error=>error.code==='ACHAT_RUNTIME_BUSY'
      && error.pids.includes(pid) && error.cleanDeferral===true);
    assert.deepEqual(readFileSync(selectionPath(f.target)),before);
    assert.equal(existsSync(journal),false);
    assert.equal(existsSync(path.join(f.target,'.local','install.lock')),false);
  });
  // Enter the resumable path with an interruption after writing the selection.
  assert.throws(()=>f.doInstall(second,{afterSelection(){throw Error('interrupted');}}),/interrupted/);
  const pending=readFileSync(journal);
  await holding(f.node,pid=>{
    assert.throws(()=>f.doInstall(second),error=>error.code==='ACHAT_RUNTIME_BUSY'
      && error.pids.includes(pid) && !error.cleanDeferral);
    assert.deepEqual(readFileSync(journal),pending);
  });
  await holding(other.node,()=>{
    assert.equal(throughAlias().version,spare[1]);
    assert.equal(f.select().node, JSON.parse(before).node);
    assert.equal(existsSync(journal),false);
  });
});

test('an internal runtime alias remains usable across consecutive updates and rollback', t => {
  const f = fixture(t);
  const [first, second, third] = [...spare,'0.93.0'].map(v => packageFixture(f,v));
  f.doInstall(first);
  const selected = f.select().node;
  const runtime = path.dirname(f.node), moved = runtime + ' actual';
  renameSync(runtime,moved);
  symlinkSync(moved,runtime,process.platform === 'win32' ? 'junction' : 'dir');
  const alias = path.join(f.root,'alias');
  symlinkSync(f.target,alias,process.platform === 'win32' ? 'junction' : 'dir');
  const node = path.join(alias,selected);
  assert.equal(install({target:alias,node,package:second}).version,spare[1]);
  assert.equal(f.select().node,selected);
  assert.equal(f.doInstall(third).version,'0.93.0');
  assert.equal(f.select().node,selected);
  assert.equal(f.rollback().version,spare[1]);
  assert.equal(f.select().node,selected);
});

test('an alias with two dots keeps a runtime name accepted by both launchers', t => {
  const f = fixture(t);
  const [first,second] = spare.map(v => packageFixture(f,v,{probe:true}));
  f.doInstall(first);
  const original = f.select().node;
  const alias = path.join(f.target,'.local','runtime..alias');
  symlinkSync(path.dirname(f.node),alias,process.platform === 'win32' ? 'junction' : 'dir');
  const node = path.join(alias,path.basename(f.node));
  assert.equal(install({target:f.target,node,package:second}).version,spare[1]);
  assert.equal(JSON.parse(command(f.target,'chat',['probe'])).version,spare[1]);
  if (process.platform === 'win32' && process.env.ACHAT_TEST_GIT_BASH) {
    const result = run(process.env.ACHAT_TEST_GIT_BASH,['--noprofile','--norc',path.join(f.target,'chat.sh'),'probe']);
    assert.equal(JSON.parse(result).version,spare[1]);
  }
  assert.equal(f.select().node,original);
});

test('rollback refuses a previous runtime redirected to an identical copy in another installation', t => {
  const f = fixture(t), other = fixture(t);
  const [first,second] = spare.map(v => packageFixture(f,v,{probe:true}));
  const old = path.join(f.target,'.local','older'), moved = old + ' runtime';
  const link = process.platform === 'win32' ? 'junction' : 'dir';
  mkdirSync(moved);
  const name = path.basename(f.node);
  cpSync(f.node,path.join(moved,name));
  symlinkSync(moved,old,link);
  install({target:f.target,node:path.join(old,name),package:first});
  f.doInstall(second);
  const before = readFileSync(selectionPath(f.target));
  assert.equal(f.select().previous.nodeSha256,sha(other.node));
  const saved = old + '-saved';
  renameSync(old,saved);
  symlinkSync(path.dirname(other.node),old,link);
  assert.throws(()=>f.rollback(),/Invalid package path|Path escapes installation/);
  assert.deepEqual(readFileSync(selectionPath(f.target)),before);
  assert.equal(existsSync(transitionPath(f.target)),false);
  assert.equal(existsSync(path.join(f.target,'.local','install.lock')),false);
  assert.equal(JSON.parse(command(f.target,'chat',['probe'])).version,spare[1]);
  renameSync(old,old+'-redirected');
  renameSync(saved,old);
  assert.equal(f.rollback().version,spare[0]);
  assert.equal(JSON.parse(command(f.target,'chat',['probe'])).version,spare[0]);
});

test('a runtime name unsupported by the launcher fails before publishing a selection', t => {
  const f = fixture(t), first = packageFixture(f,spare[0]);
  let runtime = path.dirname(f.node);
  for (const moved of [runtime + ' actual',runtime + '..actual']) {
    renameSync(runtime,moved);
    runtime = moved;
    assert.throws(()=>install({target:f.target,node:path.join(moved,path.basename(f.node)),package:first}),
      /Invalid relative installation path/);
  }
  for (const file of [selectionPath(f.target),transitionPath(f.target),path.join(f.target,'.local','install.lock'),
    path.join(f.target,'app','releases',spare[0])]) assert.equal(existsSync(file),false);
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
