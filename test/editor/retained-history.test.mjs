import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, readFileSync, readdirSync, writeFileSync, appendFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { openManager } from '../../src/editor/manager.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { openChat, join, send } from '../../src/core/chat.mjs';
import { notify } from '../../src/core/delivery.mjs';
import { git } from '../../src/core/git.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const member = id => ({ id, name: id, provider: 'fake', model: 'small' });
const confirm = (target, chats) => ({ name: target.name, chats: chats.map(({ id, name, teamRevision }) =>
  ({ id, name, teamRevision: teamRevision ?? 0 })) });
async function setup(t) {
  const root = scratch('removal');
  const fake = fakeDriver({ step: 1 });
  const manager = await openManager({ home: path.join(root, 'data'), drivers: { fake }, pollMs: 100 });
  t.after(async () => {
    for (const job of manager.removalJobs.values()) { job.controller.abort(); await job.done; }
    await manager.close({ stopAgents: true });
    cleanup(root);
  });
  const project = manager.saveProject({name:'Тестовый проект',paths:[root]});
  const make = async (name, ...ids) => {
    const view = await manager.createChat({ projectId: project.id, name, agents: ids.map(member) });
    return manager.chat(view.id);
  };
  const begin = (target, chats = [target]) => {
    const { id } = manager.removeConfirmed(target.projectId ? 'chats' : 'projects', target.id, confirm(target, chats));
    return manager.removalJobs.get(id);
  };
  return { root, fake, m: manager, project, make, begin };
}

import { saveCopy } from '../../src/editor/retained-copy.mjs';
import { catalogue, hash } from '../../src/editor/retained-files.mjs';
import { openView, page, preview } from '../../src/editor/retained-view.mjs';

const signal = new AbortController().signal;
const lookup = async (m,chat,agent) => {
  const list = await catalogue(m.storage,signal);
  const item = list.entries.find(e=>e.chat?.id === chat.id);
  assert.ok(item,JSON.stringify(list));
  return openView(m,item,agent,signal);
};
const record = (m,c,id,text) => {
  m.record(c.id,id,'input',{source:'owner',text});
  m.record(c.id,id,'text',{text:'reply '+text});
  m.record(c.id,id,'turn-completed',{usage:{input:11,cached:5,output:3},outcome:'ok'});
};
const retire = async job => {
  await job.done;
  assert.equal(job.result.stage,'done',JSON.stringify(job.result));
  return job.result.folder;
};

test('retained history follows IDs across both renames, isolates former coordinator and reads pinned messages', async t=>{
  const {m,make,begin,project} = await setup(t);
  const chat = await make('Title','a','b');
  record(m,chat,'a','first');
  record(m,chat,'b','second-private');
  const ctx = openChat(chat.store);
  join(ctx,{me:'a',session:'local-a'});
  join(ctx,{me:'guest',session:'outside'});
  send(ctx,{me:'guest',session:'outside',to:['a'],thread:'test',type:'note',body:'hello shared'});
  await m.updateChat(chat.id,{agents:[member('b')],teamRevision:0});
  const before = await lookup(m,chat,'a');
  assert.equal(before.tabs.length,1);
  assert.equal(before.tabs[0].info.coordinator,true);
  assert.equal(before.tabs[0].info.summary.input,11);
  assert.match(JSON.stringify(page(before,before.tabs[0],0)),/first/);
  assert.doesNotMatch(JSON.stringify(before.details),/second-private/);
  const folder = await retire(begin(chat));
  assert.ok(existsSync(path.join(folder,'cleanup.json')));
  assert.throws(()=>page(before,before.tabs[0],0));
  for (const move of [false,true]) {
    if (move) await retire(begin(project,[]));
    const view = await lookup(m,chat);
    assert.deepEqual(view.issues,[]);
    assert.equal(view.copyable,true);
    assert.match(JSON.stringify(view.tabs.at(-1).rows),/hello shared/);
    assert.equal(view.tabs.find(x=>x.info?.id==='a').info.summary.turns,1);
    if (move) {
      const job = {done:0};
      const destination = await saveCopy(m,view,job,signal);
      const hidden=path.join(view.project.dir,'chats');
      renameSync(hidden,hidden+'-offline');
      try {
        const manifest = JSON.parse(readFileSync(path.join(destination,'history.json')));
        assert.equal(manifest.tabs.length,3);
        assert.match(readFileSync(path.join(destination,'team.ndjson'),'utf8'),/hello shared/);
        for (const {file,size,sha256} of manifest.contents) {
          const bytes = readFileSync(path.join(destination,file));
          assert.equal(bytes.length,size);
          assert.equal(hash(bytes),sha256);
        }
      } finally {renameSync(hidden+'-offline',hidden);}
    }
  }
});

test('legacy inline batches recognise full headers only, keep prose in the copy and reject ambiguous boundaries',async t=>{
  const {m,make}=await setup(t);
  const c=await make('Batch','a','b','c');
  const ctx=openChat(c.store);
  for (const id of ['a','b','c']) join(ctx,{me:id,session:'native-'+id});
  const bodies=[
    'Summary\n\n[agents-chat] Ordinary quoted label.\n\nClosing paragraph.',
    'Example\n\n=== Plain section label\n\n=== 2/2  20261214-000000_c_example_abcdef123456.md\nNot a header\n\nEnd.'
  ];
  for (const body of bodies) send(ctx,{me:'c',session:'native-c',to:['a','b'],thread:'examples',type:'note',body});
  const deliver=me=>notify(ctx,{me,session:'native-'+me,boundary:'idle',inform:true,inlineChars:8192,excludeCards:true});
  const normal=deliver('a'), repeated=deliver('b');
  assert.ok(normal.inline && repeated.inline);
  assert.equal(normal.count,2);
  const expected=bodies.sort((a,b)=>normal.text.indexOf(a)-normal.text.indexOf(b)).map(s=>'c\n'+s).join('\n\n');
  m.record(c.id,'a','input',{source:'chat',text:normal.text});
  const second=repeated.text.match(/\n\n=== 2\/2  [^\n]+\nfrom: [^\n]+\n\n/)[0];
  m.record(c.id,'b','input',{source:'chat',text:repeated.text.replace(second,second+'Ambiguous'+second)});
  await m.updateChat(c.id,{agents:[member('c')],teamRevision:0});
  const good=await lookup(m,c,'a');
  assert.equal(page(good,good.tabs[0],0).rows[0].text,expected);
  const folder=await saveCopy(m,good,{done:0},signal);
  assert.equal(JSON.parse(readFileSync(path.join(folder,'tab-1.ndjson'),'utf8')).text,expected);
  const bad=await lookup(m,c,'b');
  assert.equal(page(bad,bad.tabs[0],0).rows[0].hidden,true);
  assert.ok(bad.issues.includes('incompleteInput'));
  assert.equal(bad.copyable,false);
  await assert.rejects(saveCopy(m,bad,{done:0},signal));
});

test('state marker failure after project cutover reports the moved chat, releases Git and leaves cleanup unconfirmed', async t=>{
  const {m,project,make,begin,fake}=await setup(t);
  const a=await make('First','a'), b=await make('Next','b');
  await m.startChat(a.id);
  await m.stopChat(a.id);
  let calls=0, marker;
  fake.deleteSession=async()=>{calls++;return true;};
  const unlink=fs.unlinkSync;
  fs.unlinkSync=function(file,...args) {
    if (typeof file==='string' && file.includes('.removed-'+a.id) && path.basename(path.dirname(file))==='lock.d') {
      marker=file;
      throw Object.assign(Error('Marker still busy'),{code:'EPERM'});
    }
    return unlink(file,...args);
  };
  syncBuiltinESMExports();
  let job;
  try {
    job=begin(project,[a,b]);
    await job.done;
  } finally { fs.unlinkSync=unlink; syncBuiltinESMExports(); }
  const {stage,removed,folder,unconfirmed,reason}=job.result;
  assert.equal(stage,'failed');
  assert.deepEqual(removed,[a.id]);
  assert.equal(path.dirname(folder),path.dirname(a.dir));
  assert.ok(marker.startsWith(folder+path.sep) && existsSync(marker));
  assert.match(reason,/archiv|архив/i);
  assert.equal(m.runtime.has(a.id),false);
  assert.deepEqual(m.catalog.chats.map(c=>c.id),[b.id]);
  assert.deepEqual(unconfirmed.map(u=>u.agent),['a']);
  assert.equal(calls,0);
  const repo=path.join(folder,'conversation','store.git');
  for(const lock of ['HEAD.lock','refs/heads/main.lock']) assert.equal(existsSync(path.join(repo,lock)),false);
  assert.equal(existsSync(path.join(folder,'cleanup.json')),false);
  const view=await lookup(m,a);
  assert.equal(view.tabs[0].info.cleanup,'unknown');
  assert.equal(calls,0);
});

test('legacy reused ID isolates only that address before and after a direct removal', async t=>{
  const {m,make}=await setup(t);
  const c=await make('Reused','a','b','c');
  record(m,c,'b','Independent response');
  await m.updateChat(c.id,{agents:[member('a'),member('c')],teamRevision:0});
  record(m,c,'a','CURRENT PRIVATE');
  const file=path.join(c.dir,'chat.json');
  const old=JSON.parse(readFileSync(file));
  delete old.formerAgents[0].retained;
  old.formerAgents.push({...member('a'),removedAt:'2026-01-01T00:00:00Z'});
  writeFileSync(file,JSON.stringify(old));
  for(const archived of [false,true]) {
    if(archived) m.deleteChat(c.id);
    const list=await catalogue(m.storage,signal);
    const entry=list.entries.find(e=>e.chat?.id===c.id);
    assert.deepEqual(entry.row.ambiguous,['a']);
    assert.equal(entry.row.members.some(a=>a.id==='a'),false);
    await assert.rejects(openView(m,entry,'a',signal));
    const independent=await openView(m,entry,'b',signal);
    assert.equal(independent.copyable,true);
    assert.match(JSON.stringify(page(independent,independent.tabs[0],0)),/Independent response/);
    if (archived) {
      const whole=await openView(m,entry,undefined,signal);
      assert.equal(whole.copyable,false);
      assert.ok(whole.issues.includes('ambiguous'));
      assert.equal(whole.tabs.some(t=>t.info?.id==='a'),false);
    }
  }
});

test('legacy inline delivery keeps only the recorded body. An undecodable shell notification blocks a full copy',async t=>{
  const {m,make}=await setup(t);
  const c=await make('Old messages','a','b','c');
  const ctx=openChat(c.store);
  for (const id of ['a','b','c']) join(ctx,{me:id,session:'native-'+id});
  const body='Saved question\n\n[agents-chat] Quoted label\n\n=== Примечание\n\nSecond paragraph';
  send(ctx,{me:'c',session:'native-c',to:['a','b'],thread:'legacy',type:'question',needsReply:true,body});
  const read=(me,inlineChars)=>notify(ctx,{me,session:'native-'+me,boundary:'idle',inform:true,inlineChars,excludeCards:true});
  const inline=read('a',8192), notice=read('b',0);
  assert.match(inline.text,/ reply /);
  assert.match(notice.text,/ read /);
  for (const [id,input] of [['a',inline],['b',notice]]) m.record(c.id,id,'input',{source:'chat',text:input.text});
  await m.updateChat(c.id,{agents:[member('c')],teamRevision:0});
  send(ctx,{me:'c',session:'native-c',to:['a'],thread:'legacy',type:'note',body:'UNRELATED MESSAGE'});
  const a=await lookup(m,c,'a');
  const rows=page(a,a.tabs[0],0).rows;
  assert.equal(rows[0].text,body);
  const folder=await saveCopy(m,a,{done:0},signal);
  const saved=readFileSync(path.join(folder,'tab-1.ndjson'),'utf8');
  assert.equal(JSON.parse(saved).text,body);
  assert.doesNotMatch(saved,/UNRELATED|reply |--as|chat\.ps1|body-file|native-/);
  const b=await lookup(m,c,'b');
  assert.equal(b.copyable,false);
  assert.ok(b.issues.includes('incompleteInput'));
  const hidden=page(b,b.tabs[0],0).rows[0];
  assert.equal(hidden.hidden,true);
  assert.equal(hidden.text,undefined);
  await assert.rejects(saveCopy(m,b,{done:0},signal));
});

import { setup as http } from './turn-fixture.mjs';

test('HTTP snapshot, file scopes, portable copy, lost reply, independent cookie and changed copy',async t=>{
  const f=await http(t);
  const {manager:m,chat:c}=f;
  const file=await m.attachments(c.id,'a').add({name:'hello.txt',bytes:Buffer.from('local contents')});
  const {id,name,mode,size,mime}=file;
  const telegram=await m.attachments(c.id,'a').addTelegram({name:'plan.txt',bytes:Buffer.from('Telegram file'),date:new Date()});
  f.record('input',{source:'owner',text:'hello',attachments:[{id,name,mode,size,mime},
    {id:telegram.id,name:telegram.name,mode:telegram.mode,size:telegram.size,mime:telegram.mime}]});
  f.record('input',{source:'system',systemKind:'recovery',text:'HIDDEN_RECOVERY'});
  f.record('tool',{name:'tool',output:'SECRET_PATH'});
  record(m,c,'a','first');
  record(m,c,'b','OTHER_AGENT_ONLY');
  await m.updateChat(c.id,{teamRevision:0,agents:[member('b')]});
  const call=async(op,b={},code=200,cookie)=>{
    const res=await f.api('/../../../../retained/'+op,b,cookie);
    const result=await res.json();
    assert.equal(res.status,code,JSON.stringify(result));
    return result;
  };
  const list=await call('list');
  const req={list:list.id,key:list.rows[0].key,member:'a'};
  await call('open',req,409,await f.getCookie());
  const v=await call('open',req);
  const poll=async state=>{
    for(let i=0;i<200;i++) {
      const r=await call('status',v);
      if(r.state!==state) return r;
      await delay(25);
    }
    assert.fail(state);
  };
  const detail=await poll('opening');
  assert.ok(detail.copyable,JSON.stringify(detail));
  assert.equal(detail.plan.files[0].status,'available');
  assert.equal(detail.plan.files[1].status,'available');
  const tab=detail.tabs[0].key;
  await call('page',{...v,tab,cursor:'bogus'},409);
  const first=await call('page',{...v,tab});
  assert.doesNotMatch(JSON.stringify(first),/SECRET_PATH|HIDDEN_RECOVERY|OTHER_AGENT_ONLY/);
  const {confirm}=await call('prepare',v);
  assert.equal(existsSync(path.join(f.home,'exports')),false);
  const save={...v,confirm};
  await call('save',save);
  const result=await poll('saving');
  assert.equal(result.state,'saved',JSON.stringify(result));
  assert.deepEqual(await call('save',save),result);
  const root=result.folder;
  const all=readdirSync(root,{recursive:true}).filter(x=>x!=='files').map(x=>readFileSync(path.join(root,x),'utf8')).join('\n');
  assert.match(all,/local contents/);
  assert.match(all,/Telegram file/);
  assert.doesNotMatch(all,/SECRET_PATH|HIDDEN_RECOVERY|OTHER_AGENT_ONLY|memberGeneration/);
  assert.equal(JSON.parse(readFileSync(path.join(root,'history.json'))).tabs.length,1);
  appendFileSync(path.join(root,'history.json'),' ');
  await call('save',save,409);
  assert.equal(readdirSync(path.join(f.home,'exports')).length,1);
  await call('close',v);
});

test('a published team is reconciled by exact bytes. Unknown outcome blocks both deletion paths and Start',async t=>{
  const {m,make,begin,project}=await setup(t);
  const chat=await make('team','first','b');
  const patch={agents:[member('b')],teamRevision:0};
  const old=m.storage.saveChat.bind(m.storage);
  const file=path.join(chat.dir,'chat.json'),before=readFileSync(file);
  m.storage.saveChat=()=>{throw Error('before rename');};
  await assert.rejects(m.updateChat(chat.id,patch),/before rename/);
  assert.deepEqual(readFileSync(file),before);
  assert.equal(chat.agents[0].id,'first');
  let bytes;
  m.storage.saveChat=id=>{
    old(id);
    bytes=readFileSync(file);
    writeFileSync(file,Buffer.concat([bytes,Buffer.from(' ')]));
    throw Error('unknown');
  };
  await assert.rejects(m.updateChat(chat.id,patch));
  assert.equal(m.viewChat(chat).teamUncertain,true);
  assert.throws(()=>m.startChat(chat.id));
  assert.throws(()=>m.updateChat(chat.id,patch));
  assert.throws(()=>m.deleteChat(chat.id));
  assert.throws(()=>begin(project,[chat]));
  assert.throws(()=>m.verifyTeam(chat.id));
  writeFileSync(file,before);
  assert.equal(m.verifyTeam(chat.id).agents.length,2);
  m.storage.saveChat=id=>{old(id);throw Error('directory fsync after rename');};
  const saved=await m.updateChat(chat.id,patch);
  assert.equal(saved.teamFlushWarning,true);
  assert.equal(saved.teamRevision,1);
  assert.deepEqual(saved.agents.map(a=>a.id),['b']);
  assert.equal(JSON.parse(readFileSync(file)).formerAgents.length,1);
  await assert.rejects(m.updateChat(chat.id,patch));
  assert.throws(()=>m.requireNewId(chat,'first'));
  assert.equal((await lookup(m,chat,'first')).tabs[0].info.status,'empty');
  assert.equal(existsSync(path.join(m.storage.home,'deleted-chats-history')),false);
});

test('saved proof isolates an omitted tail, rewritten chain, damaged active and an unaffected neighbour',async t=>{
  const {m,make}=await setup(t);
  m.storage.journalOptions={partBytes:160};
  const c=await make('parts','a','b','c');
  const j=m.storage.journal(c.id,'a');
  for (let i=0;i<4;i++) j.append('input',{source:'owner',text:'Proof-'+i+'x'.repeat(90)});
  record(m,c,'b','private');
  await m.updateChat(c.id,{agents:[member('c')],teamRevision:0});
  const active=j.activeFile, saved=readFileSync(active);
  appendFileSync(active,JSON.stringify({type:'text',seq:5,at:new Date().toISOString(),data:{text:'late'}})+'\n');
  const pinned=await lookup(m,c,'a');
  assert.equal(pinned.tabs[0].info.last,4);
  assert.doesNotMatch(JSON.stringify(page(pinned,pinned.tabs[0],0)),/late/);
  unlinkSync(active);
  const partial=await lookup(m,c,'a');
  assert.equal(partial.copyable,false);
  assert.equal(partial.tabs[0].info.status,'partial');
  assert.equal(partial.tabs[0].info.last,3);
  assert.equal(page(partial,partial.tabs[0],0).rows.length,3);
  const base=j.parts.pathOf(0);
  writeFileSync(base,readFileSync(base,'utf8').replace('Proof-0','Proof-X'));
  const chain=JSON.parse(readFileSync(j.parts.paths.chain));
  const {hash,fingerprint}=await import('../../src/editor/retained-files.mjs');
  chain.value.closed[0].sha256=hash(readFileSync(base));
  chain.sha256=fingerprint(chain.value);
  writeFileSync(j.parts.paths.chain,JSON.stringify(chain));
  const broken=await lookup(m,c,'a');
  assert.equal(broken.tabs[0].info.status,'unavailable');
  assert.equal(page(broken,broken.tabs[0],0).rows.length,0);
  assert.equal((await lookup(m,c,'b')).tabs[0].info.summary.turns,1);
  const file=path.join(c.dir,'chat.json'),desc=JSON.parse(readFileSync(file));
  delete desc.formerAgents[0].retained;
  writeFileSync(file,JSON.stringify(desc));
  const legacy=await lookup(m,c,'a');
  assert.equal(legacy.tabs[0].info.status,'unavailable');
  writeFileSync(active,Buffer.concat([saved,Buffer.from('{bad')]));
  assert.equal((await lookup(m,c,'a')).tabs[0].info.status,'unavailable');
});

test('retired Git uses local packed objects only, ignores replacements, refuses alternates before reading',async t=>{
  const {m,make,begin}=await setup(t);
  const c=await make('Git','a');
  record(m,c,'a','test');
  const ctx=openChat(c.store);
  join(ctx,{me:'a',session:'a'});
  join(ctx,{me:'guest',session:'b'});
  const image=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
  const source=path.join(m.storage.home,'pixel.gif');
  writeFileSync(source,image);
  send(ctx,{me:'guest',session:'b',to:['a'],thread:'one',type:'note',body:'ORIGINAL',attach:[source]});
  unlinkSync(source);
  const folder=await retire(begin(c));
  const repo=path.join(folder,'conversation','store.git');
  git(repo,['gc','--quiet']);
  const current=await lookup(m,c);
  assert.equal(current.issues.length,0);
  const id=current.tabs.at(-1).rows[0].id;
  const blob=git(repo,['rev-parse','HEAD:messages/'+id]).stdout.trim();
  const alt=git(repo,['hash-object','-w','--stdin'],{input:'NOT THE BODY'}).stdout.trim();
  git(repo,['replace',blob,alt]);
  const intact=await lookup(m,c);
  assert.equal(intact.tabs.at(-1).rows[0].text,'ORIGINAL\n');
  const picture=intact.tabs.at(-1).rows[0].files[0];
  assert.deepEqual(await preview(intact,picture.key,signal),{mime:'image/gif',bytes:image});
  const output=await saveCopy(m,intact,{done:0},signal);
  const copy=JSON.parse(readFileSync(path.join(output,'team.ndjson'),'utf8'));
  assert.deepEqual(readFileSync(path.join(output,copy.files[0].file)),image);
  const target=path.join(repo,'objects','info','alternates');
  writeFileSync(target,'../unknown\n');
  const absent=await lookup(m,c);
  assert.equal(absent.copyable,false);
  assert.deepEqual(absent.issues,['conversation']);
  assert.equal(absent.tabs[0].info.summary.turns,1);
  assert.throws(()=>page(intact,intact.tabs[0],0));
  await assert.rejects(saveCopy(m,intact,{done:0},signal));
  await assert.rejects(preview(intact,picture.key,signal));
  unlinkSync(target);
  const bridge=path.join(folder,'conversation','.local','bridge.json');
  const pending=JSON.stringify({v:1,state:'activating',revision:'pending',localMap:{},registry:{}});
  writeFileSync(bridge,pending);
  const before=readdirSync(folder,{recursive:true});
  const waiting=await lookup(m,c);
  assert.deepEqual(waiting.issues,['conversation']);
  assert.equal(waiting.tabs[0].info.summary.turns,1);
  assert.deepEqual(readdirSync(folder,{recursive:true}),before);
  assert.equal(readFileSync(bridge,'utf8'),pending);
  unlinkSync(bridge);
  const packDir=path.join(repo,'objects','pack');
  const pack=path.join(packDir,readdirSync(packDir).find(f=>f.endsWith('.pack')));
  renameSync(pack,pack+'.away');
  assert.deepEqual((await lookup(m,c)).issues,['conversation']);
});

test('legacy exports survive without sources, standalone invalid JSON stays inert and byte identical',async t=>{
  const {m}=await setup(t);
  const dir=path.join(m.storage.home,'deleted-chats-history','p-1111111111111111','chat-2222222222222222');
  mkdirSync(dir,{recursive:true});
  writeFileSync(path.join(dir,'conversation-aaaaaaaa.txt'),'old');
  writeFileSync(path.join(dir,'a-12345678.txt'),'pair');
  writeFileSync(path.join(dir,'a-12345678.usage.json'),JSON.stringify({projectId:'p-1111111111111111',chatId:'chat-2222222222222222',agentId:'a'}));
  writeFileSync(path.join(dir,'b-aaaaaaaa.usage.json'),'{unavailable');
  const catalog=await catalogue(m.storage,signal);
  assert.equal(catalog.entries.length,3);
  for (const entry of catalog.entries) {
    const view=await openView(m,entry,null,signal);
    assert.equal(view.copyable,false);
    const tab=view.tabs[0];
    assert.equal(tab.invalid,entry.row.legacy.startsWith('b-'));
    assert.ok(page(view,tab,0).rows.length);
    if (entry.row.legacy.startsWith('a-')) assert.equal(tab.rows.length,2);
  }
  assert.equal(readFileSync(path.join(dir,'b-aaaaaaaa.usage.json'),'utf8'),'{unavailable');
});

test('task source, selection, history, offline export and retired view never invoke the provider',async t=>{
  const f=await http(t);
  const {manager:m,chat:c}=f;
  const calls=[];
  const driver=m.drivers.fake;
  for (const name of ['open','deleteSession']) {
    const fn=driver[name];
    driver[name]=function(...params){calls.push(name); return fn.apply(this,params);};
  }
  f.record('turn-started',{turnId:'native',provider:'fake'});
  f.record('turn-completed',{turnId:'native',outcome:'ok',usage:{input:5,cached:3,output:2}});
  const {rows,memberGeneration}=await f.json('/token-usage?scope=all');
  const {projectId,generation,endSeq,digest}=rows[0].turnRef;
  const {selectionId}=await f.json('/turn-selections',{projectId,generation,member:memberGeneration,refs:[{endSeq,digest}]});
  const cmd=await f.json('/../../tasks/preview',{kind:'assign',title:'Manual test',role:'dev',stage:'fix',selectionId,revision:0});
  await f.json('/../../tasks/commit',{revision:0,operationId:randomUUID(),previewId:cmd.previewId});
  const next=await f.json('/turn-selections',{projectId,generation,member:memberGeneration,refs:[{endSeq,digest}]});
  const url='/turn-selections/'+next.selectionId;
  async function job(op,params) {
    const r=await f.api(url+'/'+op,{full:false,copies:false,...params});
    assert.equal(r.status,202);
    const {jobId}=await r.json();
    for (let i=0;i<200;i++) {
      const result=await f.json(url+'/jobs/'+jobId);
      if (result.state!=='running') return result;
      await delay(15);
    }
    assert.fail('selection did not finish');
  }
  const pre=await job('preview',{});
  assert.equal(pre.state,'ready');
  assert.equal((await job('export',{manifestId:pre.manifestId})).state,'saved');
  const journal=m.storage.journalFile(c.id,'a');
  renameSync(journal,journal+'.away');
  try {
    await assert.rejects(m.updateChat(c.id,{teamRevision:0,agents:[member('b')]}));
    assert.equal(c.agents.length,2);
  } finally {renameSync(journal+'.away',journal);}
  await m.updateChat(c.id,{teamRevision:0,agents:[member('b')]});
  const view=await lookup(m,c,'a');
  assert.equal(view.tabs[0].info.tasks[0].title,'Manual test');
  assert.equal(page(view,view.tabs[0],0).rows.at(-1).links[0].role,'dev');
  assert.deepEqual(calls,[]);
  console.log('Provider calls during selection, grouping, save and retained dialogue:',calls.length);
});

test('unavailable external file, wrong generation, signature failure and equal names do not expose unrelated data',async t=>{
  const {m,make,root}=await setup(t);
  const c=await make('shared','a','b');
  const file=path.join(root,'outside.bin');
  writeFileSync(file,'x'); fs.truncateSync(file,22*1024**2);
  const a=m.attachments(c.id,'a');
  const refs=await Promise.all([a.add({path:file}),a.add({name:'same.txt',bytes:Buffer.from('do not read')}),
    a.add({name:'same.txt',bytes:Buffer.from('changed')})]);
  unlinkSync(file);
  const descriptors=refs.map(({name,mode,size,mime,id})=>({name,mode,size,mime,id}));
  descriptors[1].memberGeneration='not-this-member';
  m.record(c.id,'a','input',{source:'owner',text:'hello',attachments:descriptors});
  await m.updateChat(c.id,{teamRevision:0,agents:[member('b')]});
  const rec=path.join(a.records,refs[2].id+'.json');
  writeFileSync(rec,readFileSync(rec,'utf8').replace('same.txt','diff.txt'));
  const view=await lookup(m,c,'a');
  const files=page(view,view.tabs[0],0).rows[0].files;
  assert.deepEqual(files.map(f=>f.status),['external','unavailable','unavailable']);
  assert.equal(files[0].name,'outside.bin');
  assert.doesNotMatch(JSON.stringify(files),/diff.txt|outside\.bin.*[\\\/]outside/);
  const second=await make('shared','a','b');
  await m.updateChat(second.id,{teamRevision:0,agents:[member('b')]});
  const list=await catalogue(m.storage,signal);
  assert.equal(list.entries.length,2);
  const alias=path.join(path.dirname(c.dir),'duplicate');
  mkdirSync(alias);fs.copyFileSync(path.join(c.dir,'chat.json'),path.join(alias,'chat.json'));
  await assert.rejects(openView(m,list.entries.find(e=>e.chat.id===c.id),'a',signal));
  assert.equal((await catalogue(m.storage,signal)).entries.length,1);
});

test('cold read over two rotation thresholds has no side effects and remains paginated',async t=>{
  const {m,make}=await setup(t);
  const c=await make('large','a','b');
  const j=m.storage.journal(c.id,'a');
  const chunk='x'.repeat(100*1024);
  for(let seq=0;seq<210;seq++) j.append('text',{text:chunk});
  assert.ok(j.number>=2);
  await m.updateChat(c.id,{teamRevision:0,agents:[member('b')]});
  fs.rmSync(j.parts.paths.index,{force:true});
  const before=()=>readdirSync(c.dir,{recursive:true}).map(name=>{
    const s=fs.statSync(path.join(c.dir,name),{bigint:true});
    return [name,s.ino,s.size,s.mtimeNs];
  });
  const original=before();
  for (const attempt of [1,2]) {
    let bytes=0;
    const previous=fs.readFileSync;
    fs.readFileSync=function(...args){
      const result=previous(...args);bytes+=Buffer.byteLength(result);return result;
    };
    syncBuiltinESMExports();
    try {
      const start=performance.now();
      const list=await catalogue(m.storage,signal);
      const found=performance.now(),listBytes=bytes;
      const view=await openView(m,list.entries[0],'a',signal);
      const part=page(view,view.tabs[0],0);
      const end=performance.now();
      console.log(JSON.stringify({attempt,searchMs:found-start,firstPageMs:end-found,listBytes,bytes}));
      assert.equal(part.rows.length,60);
      assert.equal(page(view,view.tabs[0],part.next).rows[0].seq,61);
    } finally {fs.readFileSync=previous;syncBuiltinESMExports();}
  }
  assert.deepEqual(before(),original);
});

test('copy cancels or fails without publishing, and reconciles a lost rename acknowledgement',async t=>{
  const {m,make}=await setup(t);
  const c=await make('copy','a','b');
  record(m,c,'a','x'.repeat(100*1024));
  await m.updateChat(c.id,{teamRevision:0,agents:[member('b')]});
  const view=await lookup(m,c,'a');
  const ctrl=new AbortController(), job={done:0};
  const writing=saveCopy(m,view,job,ctrl.signal);
  ctrl.abort();
  await assert.rejects(writing);
  assert.deepEqual(readdirSync(job.folder.root),[]);
  const original=fs.renameSync;
  for (const after of [false,true]) {
    fs.renameSync=(from,to)=>{
      if (path.dirname(from)!==job.folder.root) return original(from,to);
      if (after) original(from,to);
      throw Object.assign(Error('injected'),{code:'EIO'});
    };
    syncBuiltinESMExports();
    try {
      const attempt={done:0};
      const saving=saveCopy(m,view,attempt,signal);
      if (!after) {
        await assert.rejects(saving);
        assert.deepEqual(readdirSync(job.folder.root),[]);
      } else {
        const dest=await saving;
        assert.deepEqual(readdirSync(job.folder.root),[path.basename(dest)]);
        assert.equal(dest,attempt.folder.confirmPublished());
      }
    } finally { fs.renameSync=original;syncBuiltinESMExports(); }
  }
});
