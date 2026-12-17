import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanup, scratch } from '../core/helpers.mjs';
import { ISOLATED_STORE, conversationFiles } from '../../src/core/conversation-files.mjs';
import { initChat, openChat, send, snapshot, join as joinChat } from '../../src/core/chat.mjs';
import { Store } from '../../src/core/store.mjs';
import { main as cliMain } from '../../src/cli/achat.mjs';
import { inbox, notify, read, wait } from '../../src/core/delivery.mjs';
import { activateBinding, readBinding } from '../../src/core/identity.mjs';
import { main as adapter } from '../../src/adapters/cli.mjs';
import { waitCommand } from '../../src/adapters/recovery.mjs';
import { ChatLink, core } from '../../src/editor/chat-bridge.mjs';
import { Storage } from '../../src/editor/storage.mjs';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { adapterIsEditorGuest } from '../../src/editor/installation-context.mjs';
import { Observation } from '../../src/editor/retained-files.mjs';
import { readOnly } from '../../src/editor/retained-git.mjs';

// An offline fixture, not a migration procedure. No running chat or launcher.
function isolate(root) {
  const local = join(root,'.local'), mail = join(root,'.mail'), marker = join(root,'store.git');
  renameSync(local,mail);
  renameSync(marker,join(mail,'git'));
  writeFileSync(marker,ISOLATED_STORE,{flag:'wx'});
  writeFileSync(local,'Use the updated launcher.\n',{flag:'wx'});
  return {mail,marker,local};
}

test('the link, subscriptions, reports and retained reader use the same isolated conversation', async t => {
  const base = scratch('iso'), storage = new Storage(join(base,'data')).open();
  t.after(() => { storage.close(); cleanup(base); });
  const project = storage.createProject({name:'K7',paths:[]});
  const chat = await storage.createChat({projectId:project.id,name:'K7',agents:[
    {id:'a',name:'A',provider:'fake',model:'standard',generation:'g-a',session:null,coordinator:true}
  ]},{createStore:(root,chatId)=>core.create(root,{chatId})});
  const {store:root,id:chatId} = chat;
  core.join(root,{chatId,id:'a',harness:'editor:fake',role:'sender'});
  const {run} = core.join(root,{chatId,id:'b',harness:'editor:fake',role:'recipient'});
  const old = openChat(root);
  const post = (ctx, to='b') => send(ctx,{me:'a',to:[to],type:'question',thread:'k7',needsReply:true,body:'question'});
  const {id,commit} = post(old);
  const dir = join(old.state.localDir,'adapters','b');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'binding.json'),JSON.stringify({enabled:true,guest:true,mode:'manual',harness:'fixture'}));
  const {mail,local} = isolate(root);
  assert.ok(storage.checkChat(chatId).ok);
  const ctx = openChat(root);
  assert.equal(ctx.state.localDir,mail);
  assert.equal(ctx.store.localDir,mail);
  assert.equal(snapshot(ctx).head,commit);
  const link = new ChatLink(null,core.open(root,{chatId}),{chatId});
  assert.equal(link.signalFile,ctx.state.signalFile);
  const note = core.pending(root,{chatId,id:'b',run,boundary:'idle',context:true}).note;
  let calls = 0;
  link.handoff('b',note,()=>calls++);
  assert.equal(calls,1);
  read(ctx,{me:'b',id}).commit();
  assert.ok(ctx.state.participant('b').read[id]);
  const history = core.historySources(root,{chatId,wanted:[id],bodies:[id]});
  const row = history.rows.get(id);
  assert.equal(row.body,'question\n');
  assert.equal(core.teamBody(root,{chatId,id,sha:row.sha}).body,row.body);
  assert.equal(readOnly(new Observation(storage),root).head(),commit);
  const args = ['--chat',root,'--as','b'];
  assert.equal((await adapter(['status',...args])).binding.enabled,true);
  assert.ok(waitCommand(root,'b','test').includes(join(mail,'adapters','b','busy')));
  await adapter(['disconnect',...args]);
  assert.equal((await adapter(['status',...args])).binding.enabled,false);
  activateBinding(ctx,{conversationId:randomUUID(),installationId:randomUUID(),address:'here'});
  assert.equal(readBinding(root).state,'active');
  assert.equal(readBinding(ctx.store).revision,readBinding(root).revision);
  const linkedHead = ctx.store.head();
  assert.notEqual(post(ctx,'here-b').commit,linkedHead);
  assert.equal(readFileSync(local,'utf8'),'Use the updated launcher.\n');
});

test('init refuses an incomplete isolated conversation without recreating either store', t => {
  const root = scratch('isobad');
  t.after(()=>cleanup(root));
  initChat(root);
  const {mail,marker} = isolate(root);
  assert.equal(initChat(root).created,false);
  renameSync(marker,join(root,'saved'));
  assert.throws(()=>initChat(root));
  assert.equal(existsSync(marker),false);
  writeFileSync(marker,'unknown');
  assert.throws(()=>conversationFiles(root));
  writeFileSync(marker,ISOLATED_STORE);
  renameSync(join(mail,'git'),join(mail,'old'));
  assert.throws(()=>initChat(root));
  assert.equal(existsSync(join(mail,'git')),false);
});

test('an incomplete isolated copy cannot be initialized over existing marks or settings', t => {
  const root = scratch('isoparts');
  t.after(() => cleanup(root));
  const chatId = 'chat-0123456789abcdef';
  core.create(root,{chatId});
  for (const id of ['a','b']) core.join(root,{chatId,id,harness:'editor:fake'});
  const ctx = openChat(root);
  const {id,commit} = send(ctx,{me:'a',to:['b'],type:'note',thread:'k7',body:'saved'});
  read(ctx,{me:'b',id}).commit();
  const {mail} = isolate(root);
  for (const part of ['state/participants','config.json','state/batches','state/outgoing','state',
    'git/HEAD','git/objects','git/refs','git/config']) {
    const file = join(mail,part), held = join(root,'held');
    renameSync(file,held);
    const diagnosed = e => e.message.includes(file);
    assert.throws(()=>openChat(root),diagnosed);
    assert.throws(()=>core.open(root,{chatId}),diagnosed);
    assert.throws(()=>initChat(root),diagnosed);
    assert.throws(()=>adapterIsEditorGuest(root),diagnosed);
    if (part === 'state/participants' || part === 'config.json') {
      const cli = fileURLToPath(new URL('../../src/cli/achat.mjs',import.meta.url));
      const result = spawnSync(process.execPath,[cli,'init','--chat',root],{encoding:'utf8',windowsHide:true,timeout:10000});
      assert.ifError(result.error);
      assert.notEqual(result.status,0);
      assert.ok((result.stdout + result.stderr).includes(file));
    }
    assert.equal(existsSync(file),false);
    renameSync(held,file);
  }
  const config = join(mail,'config.json'), original = readFileSync(config);
  writeFileSync(config,'null');
  assert.throws(()=>initChat(root),e=>e.message.includes(config));
  assert.throws(()=>adapterIsEditorGuest(root),e=>e.message.includes(config));
  writeFileSync(config,original);
  const reopened = initChat(root);
  assert.equal(reopened.created,false);
  assert.equal(reopened.config.editorManaged,true);
  assert.equal(adapterIsEditorGuest(root),true);
  assert.equal(reopened.store.head(),commit);
  assert.ok(reopened.state.participant('b').read[id]);
});

test('a running wait cannot recreate missing batch storage or supersede its token', async t => {
  const root = scratch('isowait');
  t.after(()=>cleanup(root));
  const initial = initChat(root);
  for (const me of ['a','b']) joinChat(initial,{me,session:'test-'+me,harness:'fixture'});
  const {id} = send(initial,{me:'a',to:['b'],type:'question',thread:'k7',needsReply:true,body:'waiting'});
  const {mail} = isolate(root), ctx = openChat(root);
  const options = {me:'b',session:'test-b',boundary:'idle',inlineChars:0};
  const {token} = notify(ctx,options);
  const batches = join(mail,'state','batches'), held = join(root,'held'), busyFile = join(root,'busy');
  const saved = readFileSync(ctx.state.batchPath('b',token));
  writeFileSync(busyFile,'busy');
  const waiting = wait(ctx,{...options,busyFile,pollMs:10,timeoutMs:3000});
  renameSync(batches,held);
  renameSync(busyFile,join(root,'released'));
  await assert.rejects(waiting,e=>e.message.includes(batches));
  assert.equal(existsSync(batches),false);
  renameSync(held,batches);
  assert.deepEqual(readFileSync(ctx.state.batchPath('b',token)),saved);
  const message = read(ctx,{me:'b',session:'test-b',token});
  assert.equal(message.printed,1);
  message.commit();
  assert.ok(ctx.state.participant('b').read[id]);
});

test('wait rechecks a restored announcement before issuing a new token', async t => {
  const root = scratch('isoreturn');
  t.after(()=>cleanup(root));
  const initial = initChat(root);
  for (const me of ['a','b']) joinChat(initial,{me,session:'test-'+me,harness:'fixture'});
  const {mail} = isolate(root), ctx = openChat(root);
  const post = body=>send(ctx,{me:'a',to:['b'],type:'question',thread:'k7',needsReply:true,body}).id;
  const firstId = post('first'), opts = {me:'b',session:'test-b',boundary:'idle',inlineChars:0};
  const first = notify(ctx,opts);
  const batches = join(mail,'state','batches'), held = join(root,'held');
  const tokenFile = ctx.state.batchPath('b',first.token);
  const before = readFileSync(tokenFile), index = join(batches,'b','.offered'), previous = readFileSync(index);
  // Both evaluations miss the list, then the original is back for the locked write.
  const save = ctx.state.saveBatch;
  t.mock.method(ctx.state,'saveBatch',function(...args) {
    renameSync(held,batches);
    return save.apply(this,args);
  },{times:1});
  renameSync(batches,held);
  const result = await wait(ctx,{...opts,timeoutMs:1,pollMs:1});
  assert.equal(existsSync(held),false);
  assert.equal(result.wake,false);
  assert.deepEqual(readFileSync(index),previous);
  assert.deepEqual(readFileSync(tokenFile),before);
  assert.equal(inbox(ctx,opts).token,first.token);
  ctx.limits.reminderIntervalSeconds = 0;
  const reminder = notify(ctx,opts);
  assert.deepEqual([reminder.token,reminder.reminder],[first.token,1]);
  ctx.limits.batchMessages = 1;
  const secondId = post('next');
  const growth = notify(ctx,opts);
  assert.notEqual(growth.token,first.token);
  assert.deepEqual(growth.messages.map(m=>m.id),[firstId]);
  read(ctx,{...opts,token:first.token}).commit();
  assert.deepEqual(notify(ctx,opts).messages.map(m=>m.id),[secondId]);
});

test('a pending read reports the missing participant file and can commit after restoration', t => {
  const root = scratch('isoread');
  t.after(()=>cleanup(root));
  const initial = initChat(root);
  for (const me of ['a','b']) joinChat(initial,{me,session:'test-'+me,harness:'fixture'});
  const {id} = send(initial,{me:'a',to:['b'],type:'question',thread:'k7',needsReply:true,body:'waiting'});
  const {mail} = isolate(root), ctx = openChat(root);
  const pending = read(ctx,{me:'b',id,session:'test-b'});
  const participants = join(mail,'state','participants'), held = join(root,'held');
  renameSync(participants,held);
  assert.throws(()=>pending.commit(),e=>e.kind==='corrupt' && e.message.includes(ctx.state.participantPath('b')));
  assert.equal(existsSync(participants),false);
  renameSync(held,participants);
  assert.ok(!ctx.state.participant('b').read[id]);
  pending.commit();
  assert.ok(ctx.state.participant('b').read[id]);
});

test('loss of HEAD after selection never authorizes create, remote probing or adoption', async t => {
  const root = scratch('isogap'), chatId = 'chat-0123456789abcdef';
  t.after(()=>cleanup(root));
  const head = initChat(root,{chatId}).store.head();
  const {mail} = isolate(root);
  const probe = join(mail,'probe.git');
  writeFileSync(probe,'reserved',{flag:'wx'});
  const missing = t.mock.method(Store,'exists',()=>false);
  const unexpected = () => assert.fail('isolated store entered creation');
  const create = t.mock.method(Store,'create',unexpected), adopt = t.mock.method(Store,'adopt',unexpected);
  assert.throws(()=>initChat(root),{kind:'store-unreadable'});
  assert.throws(()=>initChat(root,{adoptRemote:unexpected}),{kind:'store-unreadable'});
  assert.throws(()=>core.create(root,{chatId}),{kind:'store-exists'});
  for (const call of [core.open,core.verify,core.participants]) {
    assert.throws(()=>call(root,{chatId}),e=>e.kind==='store-unreadable' && e.message.includes(join(mail,'git','HEAD')));
  }
  const errors = [];
  const stderr = t.mock.method(process.stderr,'write',message=>{ errors.push(message); return true; });
  try {
    assert.equal(await cliMain(['init','--chat',root,'--remote',join(root,'unused')]),10);
  } finally { stderr.mock.restore(); }
  assert.ok(errors.join('').includes(join(mail,'git','HEAD')));
  assert.equal(readFileSync(probe,'utf8'),'reserved');
  assert.equal(create.mock.callCount()+adopt.mock.callCount(),0);
  missing.mock.restore();
  assert.equal(openChat(root).store.head(),head);
});

test('a partial isolated control chat stays registered under its original ID until restored', async t => {
  const base = scratch('isoctrl'), work = join(base,'work');
  mkdirSync(work);
  const open = () => openManager({home:join(base,'Editor'),drivers:{fake:fakeDriver({step:1})}});
  let manager = await open();
  t.after(async () => { await manager.close({stopAgents:true}); cleanup(base); });
  const spec = {source:'fixture',name:'Control',paths:[work],agentId:'controller',
    agent:{id:'controller',name:'Controller',provider:'fake',model:'small',coordinator:true,prompt:''}};
  const {id,projectId} = await manager.ensureControlChat(spec);
  const root = manager.storage.chatStore(id);
  await manager.close({stopAgents:true});
  const {mail} = isolate(root);
  const held = join(base,'held'), git = join(mail,'git');
  renameSync(git,held);
  manager = await open();
  const claim = {...spec,chatId:id,projectId};
  for (const part of ['git','config.json','state','state/participants','git/HEAD']) {
    const file = join(mail,part);
    if (part !== 'git') renameSync(file,held);
    const health = manager.storage.checkChat(id);
    assert.equal(health.kind,'unreadable');
    assert.equal(health.definite,false);
    assert.ok(health.detail.includes(file));
    await assert.rejects(manager.ensureControlChat(claim),{code:'storage-unavailable'});
    assert.deepEqual(manager.catalog.chats.map(c => c.id),[id]);
    assert.ok(existsSync(root));
    assert.equal(existsSync(file),false);
    renameSync(held,file);
    assert.equal((await manager.ensureControlChat(claim)).id,id);
  }

  // A cached writer still checks the actual folder on every event. An input
  // must fail closed while an output can be buffered and replayed once.
  const health = manager.health(id), writer = manager.storage.journal(id,'controller');
  const checked = t.mock.method(manager.storage,'checkChat');
  const last = writer.last;
  health.record('controller','notice',{text:'ok'},{required:true});
  assert.equal(checked.mock.callCount(),1);
  assert.equal(writer.last,last+1);
  const state = join(mail,'state');
  renameSync(state,held);
  try {
    assert.throws(()=>health.record('controller','input',{text:'rejected'},{required:true}),{code:'storage-unavailable'});
    assert.equal(health.view().kind,'unreadable');
    assert.equal(health.view().definite,false);
    assert.ok(health.view().detail.includes(state));
    assert.equal(health.record('controller','notice',{text:'delayed'}),null);
    assert.equal(health.view().buffered,1);
    assert.equal(writer.last,last+1);
  } finally { renameSync(held,state); }
  await health.retry();
  assert.equal(health.view(),null);
  assert.equal(writer.last,last+2);
  assert.equal(writer.events.at(-1).data.text,'delayed');
});
