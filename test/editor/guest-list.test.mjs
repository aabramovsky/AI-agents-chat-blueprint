import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
import {randomUUID} from 'node:crypto';
import {initChat,join,send,snapshot,openChat} from '../../src/core/chat.mjs';
import {activateBinding,bridgeHead,exportBridgeRecords,importBridgeRecord,registerIdentities} from '../../src/core/bridge.mjs';
import {inbox,read} from '../../src/core/delivery.mjs';
import {State} from '../../src/core/state.mjs';
import {KeyedParticipants} from '../../src/core/keyed-participants.mjs';
import {Store,sha256} from '../../src/core/store.mjs';
import {core} from '../../src/editor/chat-bridge.mjs';
import {openManager} from '../../src/editor/manager.mjs';
import {startServer} from '../../src/editor/server.mjs';
import {fakeDriver} from '../../src/editor/providers/fake.mjs';
import {cleanup,message,scratch} from '../core/helpers.mjs';
import {Database,fixture} from '../core/keyed-fixture.mjs';

function setup(t) {
  const root=scratch('guests');
  t.after(()=>cleanup(root));
  const ctx=initChat(root);
  join(ctx,{me:'lead',session:'editor'});
  join(ctx,{me:'guest',session:'outside',name:'Guest'});
  return {root,ctx,list:()=>core.guests(root,{exclude:['lead']})};
}

test('the guest list reads the visible local participant once and reuses the verified view',t=>{
  const {ctx,list}=setup(t);
  const post=opts=>send(ctx,{me:'lead',thread:'work',body:'note',...opts}).id;
  const direct=post({to:['guest']});
  const broadcast=post({to:['all']});
  const latest=post({to:['guest'],supersedes:direct});
  join(ctx,{me:'hidden',session:'editor'});
  post({to:['hidden']});
  const file=ctx.state.participantPath('guest');
  ctx.state.updateParticipant('guest',p=>({...p,read:Object.fromEntries(
    Array.from({length:5000},(_,i)=>['old'+i,{sha256:'a'.repeat(64)}]))}));
  const binding=path.join(ctx.state.localDir,'adapters','guest','binding.json');
  ctx.state.writeJson(binding,{enabled:true,mode:'manual',harness:'outside'});
  snapshot(ctx);
  const original=State.prototype.participant, visits=[];
  t.mock.method(State.prototype,'participant',function(id,options){
    visits.push(id);
    return original.call(this,id,options);
  });
  const get=fs.readFileSync, loads=[];
  const stat=fs.lstatSync, checks=[];
  const versions=t.mock.method(fs,'lstatSync',(name,...args)=>{
    if (name===file || name===file+'.checkpoint') checks.push(name);
    return stat(name,...args);
  });
  const watch=t.mock.method(fs,'readFileSync',function(name,...args){
    if(name===file || name===file+'.checkpoint') loads.push(name);
    if(typeof name==='string') assert.doesNotMatch(name,/[\\/]adapters[\\/](lead|hidden)[\\/]/);
    return get(name,...args);
  });
  syncBuiltinESMExports();
  try {
    const [guest]=list();
    assert.equal(guest.name,'Guest');
    assert.equal(guest.subscription,'manual');
    assert.equal(guest.unread,2);
    assert.deepEqual(visits,['guest','hidden']);
    assert.deepEqual(loads,[file,file+'.checkpoint']);
    checks.length=0;
    assert.deepEqual(list(),[guest]);
    assert.deepEqual(loads,[file,file+'.checkpoint']);
    assert.deepEqual(checks,[file,file+'.checkpoint']);
  } finally { versions.mock.restore(); watch.mock.restore(); syncBuiltinESMExports(); }
  read(ctx,{me:'guest',id:broadcast}).commit();
  assert.equal(list()[0].unread,1);
  read(ctx,{me:'guest',id:latest}).commit();
  ctx.state.writeJson(binding,{enabled:false,stoppedReason:'owner-disconnected'});
  const [ended]=list();
  assert.equal(ended.unread,0);
  assert.equal(ended.subscription,'off');
  assert.equal(ended.subscriptionReason,'owner-disconnected');
  join(ctx,{me:'guest',session:'editor',takeover:true});
  assert.deepEqual(list(),[]);
});

test('an indexed guest list skips unrelated headers and the fallback loads history only once',t=>{
  const {ctx,root,list}=setup(t);
  join(ctx,{me:'second',session:'outside'});
  send(ctx,{me:'lead',to:['guest'],thread:'work',body:'visible'});
  send(ctx,{me:'lead',to:['all'],thread:'work',body:'everyone'});
  snapshot(ctx);
  const Database=process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  const load=t.mock.method(Store.prototype,'load');
  const select=Database && t.mock.method(Database.prototype,'prepare');
  const visible=list();
  assert.deepEqual(visible.map(g=>[g.id,g.unread]),[['guest',2],['second',1]]);
  if (Database) {
    assert.equal(load.mock.callCount(),0);
    assert(!select.mock.calls.some(c=>/SELECT \* FROM headers ORDER BY pos/.test(c.arguments[0])));
    assert.equal(select.mock.calls.filter(c=>c.arguments[0]==='PRAGMA user_version').length,2,
      'one roster, then all visible readers in one transaction');
    select.mock.resetCalls();
    const compact=core.guests(root,{exclude:['lead'],unread:false});
    assert.deepEqual(compact,visible.map(({unread,...guest})=>guest));
    assert.equal(select.mock.calls.filter(c=>c.arguments[0]==='PRAGMA user_version').length,1);
    assert(!select.mock.calls.some(c=>/FROM (readers|targets)/.test(c.arguments[0])));
  }
  load.mock.resetCalls();
  const original=fs.lstatSync;
  const watch=t.mock.method(fs,'lstatSync',(name,...args)=>
    typeof name==='string' && name.endsWith('mail-v2.sqlite') ? {isFile:()=>false} : original(name,...args));
  syncBuiltinESMExports();
  try {
    assert.deepEqual(list(),visible);
    assert.equal(load.mock.callCount(),1);
  } finally { watch.mock.restore(); syncBuiltinESMExports(); }
});

test('a concurrent index advance refreshes the roster without rewinding the index or reloading a reader',t=>{
  if (!process.getBuiltinModule?.('node:sqlite')) return t.skip('SQLite unavailable');
  const {ctx,list}=setup(t);
  snapshot(ctx);
  const participant=State.prototype.participant;
  let visits=0;
  t.mock.method(State.prototype,'participant',function(id,options){
    const state=participant.call(this,id,options);
    if (id==='guest' && ++visits===1) {
      send(ctx,{me:'lead',to:['guest'],thread:'work',body:'between reads'});
      snapshot(ctx,{roster:true});
    }
    return state;
  });
  const load=t.mock.method(Store.prototype,'load');
  assert.equal(list()[0].unread,1);
  assert.equal(visits,1);
  assert.equal(load.mock.callCount(),0);
});

for (const mode of ['indexed','full','lost index']) test('guest count sees an atomic receipt batch, '+mode,{skip:!Database},t=>{
  const f=fixture();
  t.after(f.dispose);
  const writer=f.cutover();
  join(writer,{me:'guest',session:'outside'});
  const post=body=>send(writer,{me:'a',to:['guest'],thread:'work',body}).id;
  const first=post('first'), second=post('second');
  const {token}=inbox(writer,{me:'guest'});
  const batch=read(writer,{me:'guest',token,unreadOnly:true});
  assert.deepEqual(batch.messages.map(m=>m.id),[first,second]);
  const list=unread=>core.guests(f.root,{exclude:['a','b'],unread})[0];
  assert.equal(list(true).unread,2);
  const index=path.join(writer.state.localDir,'cache','mail-v2.sqlite');
  const disable=()=>{
    fs.renameSync(index,index+'.saved');
    fs.mkdirSync(index);
  };
  if (mode==='full') disable();
  const page=KeyedParticipants.prototype.readPage, get=KeyedParticipants.prototype.mark;
  const participant=State.prototype.participant;
  const keys=[];
  let active=false,committed=false,lost=false;
  t.mock.method(KeyedParticipants.prototype,'readPage',function(fn){
    active=true;
    try { return page.call(this,fn); } finally { active=false; }
  });
  t.mock.method(State.prototype,'participant',function(id,opts){
    const p=participant.call(this,id,opts);
    if (this!==writer.state && id==='guest' && mode==='lost index' && !lost) {
      lost=true;
      disable();
    }
    return p;
  });
  t.mock.method(KeyedParticipants.prototype,'mark',function(recipient,id){
    const mark=get.call(this,recipient,id);
    if (this!==writer.state.keyed) {
      assert(active);
      keys.push(id);
      if (!committed && id===first) {
        committed=true;
        batch.commit();
      }
    }
    return mark;
  });
  for (const name of ['load','presentAt']) {
    const original=Store.prototype[name];
    t.mock.method(Store.prototype,name,function(...args){
      assert.equal(active,false,name+' during receipt read');
      return original.apply(this,args);
    });
  }
  assert.equal(list(true).unread,2);
  assert(committed);
  assert.deepEqual(keys,[first,second]);
  assert.equal(list(true).unread,0);
  keys.length=0;
  assert.equal(list(false).unread,undefined);
  assert.deepEqual(keys,[]);
});

test('guest counts neither move reader positions nor block on a parallel SQLite reader',{skip:!Database},t=>{
  const {ctx,list}=setup(t);
  const post=body=>send(ctx,{me:'lead',to:['guest'],thread:'work',body}).id;
  read(ctx,{me:'guest',id:post('seen')}).commit();
  post('waiting');
  const {head}=snapshot(ctx,{roster:true});
  const db=new Database(path.join(ctx.state.localDir,'cache','mail-v2.sqlite'),{readOnly:true});
  try {
    db.exec('BEGIN');
    assert.equal(db.prepare('SELECT head FROM cursor').get().head,head);
    const positions=()=>db.prepare('SELECT * FROM readers ORDER BY agent').all();
    const before=positions();
    assert.equal(list()[0].unread,1);
    db.exec('ROLLBACK');
    assert.equal(list()[0].unread,1);
    assert.deepEqual(positions(),before);
  } finally { db.close(); }
});

for (const replacement of ['supersedes','closes'])
  test('a context link cannot revive a question removed by '+replacement,{skip:!Database},t=>{
    const {ctx,list}=setup(t);
    const post=opts=>send(ctx,{me:'lead',to:['guest'],thread:'work',body:'note',...opts}).id;
    const id=post({body:'question',type:'question',needsReply:true});
    const answer=post(replacement==='closes'?{closes:[id]}:{supersedes:id});
    read(ctx,{me:'guest',id:answer}).commit();
    assert.equal(list()[0].unread,0);
    // Use a real inbox to move the reader beyond the retired question.
    assert.equal(inbox(ctx,{me:'guest',peek:true}).count,0);
    const follow=post({body:'new reply',replyTo:id});
    assert.equal(list()[0].unread,1);
    assert.deepEqual(inbox(ctx,{me:'guest',peek:true}).messages.map(m=>m.id),[follow]);
    assert.equal(list()[0].unread,1);
  });

for (const keyed of [false,true]) for (const takeover of [false,true])
  test('guest count refreshes changed '+(takeover?'registration':'marks')+' on roster retry, keyed='+keyed,{skip:!Database},t=>{
    const f=fixture();
    t.after(f.dispose);
    const ctx=keyed?f.cutover():f.old;
    join(ctx,{me:'guest',session:'outside'});
    const post=body=>send(ctx,{me:'a',to:['guest'],thread:'work',body}).id;
    const first=post('A');
    snapshot(ctx,{roster:true});
    const original=State.prototype.participant;
    let intercepted=false;
    t.mock.method(State.prototype,'participant',function(id,opts){
      const state=original.call(this,id,opts);
      if (id==='guest' && !intercepted) {
        intercepted=true;
        if (takeover) join(ctx,{me:'guest',session:'editor',takeover:true,name:'Managed'});
        else {
          read(ctx,{me:'guest',id:first}).commit();
          post('B');
        }
        snapshot(ctx,{roster:true});
      }
      return state;
    });
    const list=()=>core.guests(f.root,{exclude:['a','b']});
    const changed=list();
    assert(intercepted);
    assert.deepEqual(changed.map(g=>g.unread),takeover?[]:[1]);
    assert.deepEqual(changed,list());
  });

for (const check of ['guests','direct','all']) test('legacy addresses after the final card is superseded: '+check,{skip:!Database},t=>{
  const root=scratch('retired');
  t.after(()=>cleanup(root));
  const ctx=initChat(root);
  const {card}=join(ctx,{me:'lead',session:'editor'});
  const prior=message({from:'guest',to:['lead'],thread:'work'});
  ctx.store.publish(prior);
  const baseline=ctx.store.head();
  ctx.state.updateParticipant('guest',()=>({v:1,participant:'guest',baseline,read:{},
    session:{sid:'external',run:'guest-run',lastActive:new Date().toISOString()}}));
  const post=opts=>send(ctx,{me:'lead',thread:'work',to:['lead'],body:'note',...opts});
  post({supersedes:card});
  ctx.store.publish(message({from:'lead',to:['guest','reader'],thread:'work'}));
  post({replyTo:prior.id});
  const full=snapshot(ctx);
  assert.equal(full.index.cards.size,0);
  assert.deepEqual(full.index.rosterIds,['guest','lead','reader']);
  const load=t.mock.method(Store.prototype,'load');
  if (check==='guests') {
    const list=unread=>core.guests(root,{exclude:['lead'],unread});
    const compact=list(false);
    assert.deepEqual(compact.map(g=>g.id),['guest','reader']);
    const counted=list(true);
    assert.deepEqual(counted.map(({unread,...g})=>g),compact);
    assert.deepEqual(counted.map(g=>g.unread),[1,0]);
    assert.deepEqual(snapshot(ctx,{roster:true}).index.rosterIds,full.index.rosterIds);
  } else {
    const to=check==='direct'?['guest']:['all'];
    const sent=post({to});
    const recipients=snapshot(ctx,{refs:[sent.id]}).index.byId.get(sent.id).fields.to;
    assert.deepEqual(recipients,check==='direct'?['guest']:['guest','reader']);
  }
  assert.equal(load.mock.callCount(),0);
});

test('a cardless roster counts broadcasts, keeps explicit addressees and skips old private headers',{skip:!Database},t=>{
  const root=scratch('cardless');
  t.after(()=>cleanup(root));
  const ctx=initChat(root);
  ctx.store.publish(message({from:'guest',to:['lead']}));
  const baseline=ctx.store.head();
  ctx.state.updateParticipant('guest',()=>({v:1,participant:'guest',baseline,read:{},
    session:{sid:'external',run:'legacy',lastActive:new Date().toISOString()}}));
  const old=message({from:'lead',to:['reader']});
  ctx.store.publish(old);
  const broadcast=message({from:'lead',to:['all','copy']});
  ctx.store.publish(broadcast);
  ctx.store.publish(message({from:'lead',to:['lead']}));
  const full=snapshot(ctx);
  assert.deepEqual(full.index.rosterIds,['copy','guest','lead','reader']);
  const load=t.mock.method(Store.prototype,'load');
  const parse=JSON.parse;
  let broadcasts=0;
  t.mock.method(JSON,'parse',(...args)=>{
    const row=parse(...args);
    if (row?.fields) assert.notEqual(row.id,old.id);
    if (row?.fields && row.id===broadcast.id) broadcasts++;
    return row;
  });
  const narrow=snapshot(ctx,{roster:true});
  assert.deepEqual(narrow.index.rosterIds,full.index.rosterIds);
  assert.equal(narrow.messages.length,2);
  assert.equal(broadcasts,0);
  // An older cache kept only '*' for the broadcast. Upgrade in place.
  const file=path.join(ctx.state.localDir,'cache','mail-v2.sqlite');
  const db=new Database(file);
  try {
    assert.equal(db.prepare("DELETE FROM targets WHERE agent='copy'").run().changes,1);
    db.exec('PRAGMA user_version=2');
  } finally { db.close(); }
  assert.deepEqual(snapshot(ctx,{roster:true}).index.rosterIds,full.index.rosterIds);
  assert.equal(broadcasts,1);
  assert.deepEqual(snapshot(ctx,{refs:[]}).index.rosterIds,full.index.rosterIds);
  assert.equal(broadcasts,1);
  // An older writer can replace the index without changing user_version.
  const previous=new Database(file);
  try {
    previous.exec("DELETE FROM targets WHERE agent='copy'");
    previous.prepare('UPDATE cursor SET binding=?').run(sha256('null'));
  } finally { previous.close(); }
  assert.deepEqual(snapshot(ctx,{roster:true}).index.rosterIds,full.index.rosterIds);
  assert.equal(broadcasts,2);
  assert.deepEqual(snapshot(ctx,{refs:[]}).index.rosterIds,full.index.rosterIds);
  assert.equal(broadcasts,2);
  const guests=core.guests(root,{exclude:['lead']});
  assert.deepEqual(guests.map(g=>[g.id,g.unread]),[['copy',0],['guest',1],['reader',0]]);
  assert.deepEqual(inbox(ctx,{me:'guest',peek:true}).messages.map(m=>m.id),[broadcast.id]);
  assert.equal(load.mock.callCount(),0);
});

test('guest roster skips replies to latest posts but respects replacement of participant cards',{skip:!Database},t=>{
  const {root,ctx,list}=setup(t);
  join(ctx,{me:'past',session:'editor'});
  const card=snapshot(ctx).index.cards.get('guest').at(-1);
  send(ctx,{me:'guest',to:['lead'],thread:'work',body:'retire card',supersedes:card.id});
  send(ctx,{me:'guest',to:['lead'],thread:'work',body:'newer than the replacement'});
  const parent=send(ctx,{me:'lead',to:['past'],thread:'work',body:'unrelated'}).id;
  const replies=Array.from({length:6},(_,i)=>send(ctx,{me:'past',to:['lead'],thread:'work',body:'hidden '+i,replyTo:parent}).id);
  snapshot(ctx);
  const parse=JSON.parse, seen=new Set();
  t.mock.method(JSON,'parse',(...args)=>{
    const row=parse(...args);
    if (row?.fields && replies.includes(row.id)) seen.add(row.id);
    return row;
  });
  for (const rows of [core.guests(root,{exclude:['lead'],unread:false}),list()]) {
    assert.equal(rows[0].name,'guest');
    assert.deepEqual([...seen],[replies.at(-1)]);
  }
});

test('Editor excludes current agents before collecting guest details even without a running team',async t=>{
  const root=scratch('guest-window');
  const home=path.join(root,'data');
  const manager=await openManager({home,drivers:{fake:fakeDriver()}});
  let host;
  t.after(async()=>{
    if (host) await host.close({stopAgents:true});
    else await manager.close({stopAgents:true});
    cleanup(root);
  });
  const project=manager.saveProject({name:'Project',paths:[root]});
  const chat=await manager.createChat({projectId:project.id,name:'Chat',agents:[
    {id:'lead',name:'Lead',provider:'fake',model:'small',prompt:''}
  ]});
  const ctx=openChat(chat.store);
  join(ctx,{me:'lead',session:'editor'});
  join(ctx,{me:'guest',session:'outside'});
  send(ctx,{me:'lead',to:['guest'],thread:'work',body:'note'});
  const ignored=path.join(ctx.state.localDir,'adapters','lead');
  fs.mkdirSync(ignored,{recursive:true});
  fs.writeFileSync(path.join(ignored,'binding.json'),'{',{flag:'wx'});
  host=await startServer({home,manager,publish:false});
  const key=new URLSearchParams(new URL(host.url).hash.slice(1)).get('key');
  const auth=await fetch(host.origin+'/api/auth',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({key})});
  assert.equal(auth.status,200);
  const cookie=auth.headers.get('set-cookie').split(';')[0];
  const get=async suffix=>{
    const res=await fetch(host.origin+'/api/chats/'+chat.id+'/external'+suffix,{headers:{cookie}});
    assert.equal(res.status,200);
    return (await res.json()).guests;
  };
  const guests=await get('');
  assert.deepEqual(guests.map(g=>[g.id,g.unread]),[['guest',1]]);
  assert.deepEqual(await get('?unread=0'),guests.map(({unread,...guest})=>guest));
  assert.equal(manager.agentRuntime(chat.id,'lead').session,null);
});

test('a connected guest is counted locally without reading the remote namesake',t=>{
  const {ctx,list}=setup(t);
  const dir=scratch('remote');
  t.after(()=>cleanup(dir));
  const remote=initChat(dir);
  join(remote,{me:'guest',session:'outside'});
  const conversationId=randomUUID(), a=randomUUID(), b=randomUUID();
  activateBinding(ctx,{conversationId,installationId:a,address:'win',peers:[{installationId:b,address:'mac'}]});
  activateBinding(remote,{conversationId,installationId:b,address:'mac',peers:[{installationId:a,address:'win'}]});
  registerIdentities(ctx,{installationId:b,registrations:bridgeHead(remote).registrations});
  for(const record of exportBridgeRecords(remote)) importBridgeRecord(ctx,record,b);
  for(const to of ['mac-guest','win-guest']) send(ctx,{me:'lead',to:[to],thread:'work',body:'note'});
  assert.deepEqual(list().map(g=>[g.id,g.participantId,g.unread]),[['guest','win-guest',1]]);
});
