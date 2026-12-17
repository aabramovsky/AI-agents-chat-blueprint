import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixture,Database} from './keyed-fixture.mjs';
import {join,openChat,send,initChat,snapshot,sessionAlive,mailboxQuery,unreadCounts} from '../../src/core/chat.mjs';
import {ack,inbox,markInline,read} from '../../src/core/delivery.mjs';
import {readMark,KeyedParticipants} from '../../src/core/keyed-participants.mjs';
import {ChatLink,core} from '../../src/editor/chat-bridge.mjs';

const post=(ctx,body)=>send(ctx,{me:'a',to:['b'],thread:'work',type:'question',needsReply:true,body}).id;
const mark=(ctx,id)=>readMark(ctx.state.participant('b').read,id);
const cli=fileURLToPath(new URL('../../src/cli/achat.mjs',import.meta.url));

test('offline conversation backup restores a committed WAL receipt and an open token',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const ctx=f.cutover(), seen=post(ctx,'seen'), next=post(ctx,'pending');
  const {token}=inbox(ctx,{me:'b'});
  const prepared=read(ctx,{me:'b',id:seen});
  await Promise.resolve();
  // Keep a connection open so the last receipt is only in WAL.
  const source=new Database(f.file);
  const copy=path.join(f.folder,'backup'), restored=path.join(f.folder,'restore');
  const relative=path.relative(f.root,f.file);
  try {
    source.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const before=fs.readFileSync(f.file);
    prepared.commit();
    assert(fs.statSync(f.file+'-wal').size>0);
    assert.deepEqual(fs.readFileSync(f.file),before);
    // No running agents or writers. Other files are stable. Copy the
    // committed database through SQLite instead of copying just its main file.
    const databaseFiles=new Set([f.file,f.file+'-wal',f.file+'-shm']);
    fs.cpSync(f.root,copy,{recursive:true,filter:file=>!databaseFiles.has(file)});
    await process.getBuiltinModule('node:sqlite').backup(source,path.join(copy,relative));
  } finally { source.close(); }
  fs.cpSync(copy,restored,{recursive:true});
  const verify=new Database(path.join(restored,relative));
  try {
    assert.equal(verify.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(verify.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
  } finally { verify.close(); }
  const active=openChat(restored);
  assert.equal(active.store.head(),ctx.store.head());
  assert.deepEqual(mark(active,seen),mark(ctx,seen));
  assert.deepEqual(active.state.participant('b').session,ctx.state.participant('b').session);
  assert.deepEqual(active.state.batch('b',token),ctx.state.batch('b',token));
  const result=read(active,{me:'b',token,unreadOnly:true});
  assert.deepEqual(result.messages.map(m=>m.id),[next]);
  result.commit();
  assert.equal(mark(ctx,next),undefined);
  assert.equal(read(openChat(restored),{me:'b',token,unreadOnly:true}).printed,0);
});

test('filtered CLI read ignores a bad receipt on the parent outside the token',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const ctx=f.cutover();
  const parent=post(ctx,'first');
  read(ctx,{me:'b',id:parent}).commit();
  const reply=send(ctx,{me:'a',to:['b'],thread:'work',type:'question',needsReply:true,replyTo:parent,body:'followup'}).id;
  const {token}=inbox(ctx,{me:'b'});
  assert.deepEqual(ctx.state.batch('b',token).ids.map(m=>m.id),[reply]);
  const db=new Database(f.file);
  try {
    assert.equal(db.prepare("UPDATE receipts SET body='{}' WHERE recipient='b' AND id=?").run(parent).changes,1);
  } finally { db.close(); }
  const run=(...flags)=>{
    const cmd=spawnSync(process.execPath,[cli,'read',token,'--chat',f.root,'--as','b','--json',...flags],
      {windowsHide:true,timeout:30000,encoding:'utf8'});
    assert.equal(cmd.status,0,cmd.stderr);
    return JSON.parse(cmd.stdout).messages.map(m=>m.id);
  };
  assert.deepEqual(run('--unread-only'),[reply]);
  const proof=mark(ctx,reply);
  assert.equal(proof.token,token);
  assert.deepEqual(run('--unread-only'),[]);
  assert.deepEqual(run(),[reply]);
  assert.deepEqual(mark(ctx,reply),proof);
  assert.throws(()=>read(ctx,{me:'b',id:parent,unreadOnly:true}),{kind:'corrupt'});
});

test('a filtered read checks only the requested key but still sees author withdrawal',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const ctx=f.cutover();
  const id=post(ctx,'request');
  const {token}=inbox(ctx,{me:'b'});
  const followup={me:'a',to:['b'],thread:'work',type:'note'};
  send(ctx,{...followup,replyTo:id,body:'clarification'});
  const checks=t.mock.method(KeyedParticipants.prototype,'mark').mock;
  assert.deepEqual(read(ctx,{me:'b',token,unreadOnly:true}).messages.map(m=>m.id),[id]);
  assert.deepEqual(checks.calls.map(c=>c.arguments[1]),[id]);
  send(ctx,{...followup,closes:[id],body:'withdrawn'});
  assert.equal(read(ctx,{me:'b',token,unreadOnly:true}).printed,0);
  assert.equal(mark(ctx,id),undefined);
  assert.equal(read(ctx,{me:'b',id}).printed,1);
});

test('a committed receipt is independent of a malformed mark in an open offer',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const ctx=f.cutover();
  const broken=post(ctx,'damaged receipt'), tail=post(ctx,'unread');
  const {token}=inbox(ctx,{me:'b'});
  read(ctx,{me:'b',id:broken}).commit();
  const healthy=post(ctx,'separate');
  const db=new Database(f.file);
  try {
    const update=db.prepare("UPDATE receipts SET body=? WHERE recipient='b' AND id=?");
    const saved=mark(ctx,broken);
    assert.equal(update.run('{}',broken).changes,1);
    const prepared=read(ctx,{me:'b',id:healthy,unreadOnly:true});
    const checked=t.mock.method(KeyedParticipants.prototype,'mark').mock;
    prepared.commit();
    prepared.commit();
    assert(!checked.calls.some(c=>c.arguments[1]===broken));
    assert.equal(read(ctx,{me:'b',id:healthy,unreadOnly:true}).printed,0);
    assert.equal(ctx.state.batch('b',token).state,'offered');
    // Now the receipt does overlap the offer. Its other key is still bad.
    read(ctx,{me:'b',id:tail}).commit();
    assert(mark(ctx,tail));
    assert.equal(ctx.state.batch('b',token).state,'offered');
    assert.throws(()=>ack(ctx,{me:'b',token}),{kind:'corrupt'});
    update.run(JSON.stringify(saved),broken);
    ack(ctx,{me:'b',token});
    assert.equal(ctx.state.batch('b',token).state,'read');
  } finally { db.close(); }
});

for (const keyed of [false,true]) test('a waiting ack cannot shorten the active registration, keyed='+keyed,{skip:keyed&&!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const ctx=keyed?f.cutover():f.old;
  const id=post(ctx,'race');
  const {token}=inbox(ctx,{me:'b'});
  const argsForAck={me:'b',token,session:'editor'};
  const other=openChat(f.root);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const acquire=ctx.state.acquireLock.bind(ctx.state);
  let first,activity;
  t.mock.method(ctx.state,'acquireLock',function(...args){
    t.mock.timers.tick(50);
    ack(other,argsForAck);
    activity=other.state.participant('b').session.lastActive;
    first=mark(other,id);
    return acquire(...args);
  },{times:1});
  ack(ctx,argsForAck);
  const session=ctx.state.participant('b').session;
  assert.deepEqual(mark(ctx,id),first);
  assert(session.lastActive>=activity);
  t.mock.timers.tick(ctx.limits.sessionAliveSeconds*1000-1);
  assert(sessionAlive(session,ctx.limits));
  assert.throws(()=>join(other,{me:'b',session:'other'}),{kind:'occupied'});
});

test('a page sees the entire batch together and reads only addressed pairs',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const ctx=f.cutover();
  join(ctx,{me:'c',session:'manual'});
  const a=post(ctx,'first'), b=post(ctx,'second');
  const c=send(ctx,{me:'a',to:['c'],thread:'work',body:'separate',type:'note'}).id;
  const {token}=inbox(ctx,{me:'b'});
  const prepared=read(ctx,{me:'b',token});
  const page=()=>core.delivery(f.root,{chatId:f.chatId,limit:3}).messages.map(m=>m.recipients[0]);
  const lookup=KeyedParticipants.prototype.mark, pairs=[];
  t.mock.method(KeyedParticipants.prototype,'mark',function(recipient,id){
    const value=lookup.call(this,recipient,id);
    if (this!==ctx.state.keyed) {
      pairs.push([recipient,id]);
      if (pairs.length===1) prepared.commit();
    }
    return value;
  });
  assert.deepEqual(page().map(r=>r.status),['pending','pending','pending']);
  assert.deepEqual(pairs,[['b',a],['b',b],['c',c]]);
  assert.deepEqual(page().map(r=>r.status),['received','received','pending']);
  const fault=()=>{throw Object.assign(Error('database I/O failed'),{errcode:10});};
  KeyedParticipants.prototype.mark.mock.mockImplementationOnce(fault);
  assert.throws(page,{kind:'store-unreadable',message:/receipts\.sqlite/});
  ctx.store.load=()=>assert.fail('receipt failure must not rebuild history');
  KeyedParticipants.prototype.mark.mock.mockImplementationOnce(fault);
  assert.throws(()=>inbox(ctx,{me:'b',peek:true}),{kind:'store-unreadable'});
  const db=new Database(f.file);
  try {
    const change=db.prepare('UPDATE receipts SET body=? WHERE recipient=? AND id=?');
    for (const invalid of ['{','null','{}']) {
      change.run(invalid,'b',b);
      const rows=page();
      assert.equal(rows[0].status,'received');
      assert.equal(rows[1].reason,'mailboxDamaged');
      assert.equal(rows[2].reason,null);
      assert.throws(()=>ack(ctx,{me:'b',token}),{kind:'corrupt',message:/receipts\.sqlite/});
      assert.throws(()=>read(ctx,{me:'b',id:b,unreadOnly:true}),{kind:'corrupt'});
    }
  } finally { db.close(); }
});

test('the offline copy follows legacy selection without repairing either participant file',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const id=post(f.old,'receipt');
  read(f.old,{me:'b',id}).commit();
  const a=f.old.state.participantPath('a'), b=f.old.state.participantPath('b');
  const value=file=>JSON.parse(fs.readFileSync(file,'utf8'));
  // An older CLI changed one valid primary without updating its sidecar.
  const later=value(a);
  later.session.run='later-run';
  fs.writeFileSync(a,JSON.stringify(later));
  const proof=value(b).read[id];
  const priorVersion=value(b).markVersion;
  fs.unlinkSync(b);
  const retained=[a,a+'.checkpoint',b+'.checkpoint'].map(file=>[path.basename(file),fs.readFileSync(file)]);
  const ctx=f.cutover();
  assert.equal(ctx.state.participant('a').session.run,'later-run');
  assert.equal(ctx.state.participant('b').markVersion,priorVersion);
  assert.deepEqual(mark(ctx,id),proof);
  const saved=path.join(f.backup,'l','state','participants');
  assert(!fs.existsSync(path.join(saved,'b.json')));
  for (const [name,bytes] of retained) assert.deepEqual(fs.readFileSync(path.join(saved,name)),bytes);
});

test('the offline copy stops if neither participant file is valid',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const file=f.old.state.participantPath('b');
  fs.writeFileSync(file,'null');
  fs.writeFileSync(file+'.checkpoint','broken');
  assert.throws(f.cutover,/no valid participant state or checkpoint/);
  assert.equal(fs.readFileSync(file,'utf8'),'null');
  assert.equal(fs.readFileSync(file+'.checkpoint','utf8'),'broken');
  assert(!fs.existsSync(f.file));
});

test('the offline copy rejects an invalid mark before switching paths',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const id=post(f.old,'broken');
  f.old.state.updateParticipant('b',p=>({...p,read:{[id]:null}}));
  assert.throws(f.cutover,/Invalid read receipt/);
  assert.equal(f.backup,undefined);
  assert(!fs.existsSync(f.file));
  assert(fs.existsSync(f.old.state.participantPath('b')));
});

test('busy after handoff retries just the receipt, and a locked page reports the database',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const ctx=f.cutover(), id=post(ctx,'one input');
  const link=new ChatLink(null,{root:f.root},{chatId:f.chatId});
  const args={chatId:f.chatId,id:'b'};
  const note=core.pending(f.root,{...args,context:true,boundary:'idle'}).note;
  let sent=0;
  link.handoff('b',note,()=>++sent);
  const confirm=()=>core.delivered(f.root,{...args,run:note.recipientRun,token:note.token});
  const busy={kind:'busy',errcode:5,message:/receipts\.sqlite/};
  await Promise.resolve();
  const db=new Database(f.file);
  try {
    db.exec('BEGIN IMMEDIATE');
    assert.throws(confirm,busy);
    assert(!fs.existsSync(path.join(ctx.state.stateDir,'lock.d')));
    assert.equal(mark(ctx,id),undefined);
    db.exec('ROLLBACK');
    confirm();
    assert.equal(mark(ctx,id).token,note.token);
    assert.equal(sent,1);
  } finally { db.close(); }
  await Promise.resolve();
  const lock=new Database(f.file);
  try {
    lock.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN IMMEDIATE');
    assert.throws(()=>core.delivery(f.root,{chatId:f.chatId}),busy);
  } finally { lock.close(); }
});

test('ack commits once, unknown tokens and failed inserts leave activity unchanged',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const ctx=f.cutover(), id=post(ctx,'confirm');
  const {token}=inbox(ctx,{me:'b'});
  const db=new Database(f.file);
  try {
    const session=()=>ctx.state.participant('b').session;
    const before=session();
    const calls=t.mock.method(Database.prototype,'exec').mock;
    assert.throws(()=>ack(ctx,{me:'b',token:'missing'}),{kind:'no-batch'});
    assert.deepEqual(session(),before);
    db.exec("CREATE TRIGGER stop BEFORE INSERT ON receipts BEGIN SELECT raise(ABORT,'receipt failed'); END");
    assert.throws(()=>ack(ctx,{me:'b',token}),/receipt failed/);
    assert.deepEqual(session(),before);
    assert.equal(mark(ctx,id),undefined);
    db.exec('DROP TRIGGER stop');
    assert.deepEqual(ack(ctx,{me:'b',token}),{token,marked:1});
    assert.equal(calls.calls.filter(c=>c.arguments[0]==='COMMIT').length,1);
    assert.equal(mark(ctx,id).by,'ack');
  } finally { db.close(); }
});

test('an unversioned import bookmarks later receipts before the first write and survives an append',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const first=post(f.old,'old question');
  const rows=snapshot(f.old).messages;
  const original=rows.find(m=>m.id===first);
  const copy=i=>({...original,id:first.slice(0,-15)+i.toString(16).padStart(12,'0')+'.md',
    arrival:{...original.arrival,order:original.arrival.order+i}});
  const marks={};
  for (let i=1;i<=5000;i++) {
    const m=copy(i);
    rows.push(m);
    marks[m.id]={sha256:'a'.repeat(64),session:'editor',at:'2026-12-16T13:11:01.000Z'};
  }
  f.old.state.updateParticipant('b',p=>({...p,read:marks,markVersion:undefined}));
  assert.equal(f.old.state.participant('b').markVersion,undefined);
  const ctx=f.cutover();
  let head='a'.repeat(40);
  ctx.readHead=()=>head;
  ctx.store.additions=()=>null;
  ctx.store.load=()=>rows;
  assert.equal(snapshot(ctx).messages.length,rows.length);
  ctx.store.load=()=>assert.fail('unexpected full rebuild');
  const peek=()=>inbox(ctx,{me:'b',peek:true}).messages.map(m=>m.id);
  const checked=t.mock.method(KeyedParticipants.prototype,'mark').mock;
  assert.deepEqual(peek(),[first]);
  assert(checked.callCount()>=5000);
  checked.resetCalls();
  await Promise.resolve();
  assert.deepEqual(peek(),[first]);
  assert.deepEqual(checked.calls.map(c=>c.arguments[1]),[first]);
  const added=copy(5001);
  ctx.store.additions=()=>[added];
  head='b'.repeat(40);
  checked.resetCalls();
  assert.deepEqual(peek(),[first,added.id]);
  assert.deepEqual(checked.calls.map(c=>c.arguments[1]),[first,added.id]);
  read(ctx,{me:'b',id:first}).commit();
  checked.resetCalls();
  assert.deepEqual(peek(),[added.id]);
  assert.equal(checked.callCount(),2);
  assert.ifError(ctx.indexError);
});

test('a guest count reloads the whole batch after an index error during the first receipt snapshot',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const writer=f.cutover(), first=post(writer,'one'), second=post(writer,'two');
  const {token}=inbox(writer,{me:'b'});
  const batch=read(writer,{me:'b',token,unreadOnly:true});
  assert.deepEqual(batch.messages.map(m=>m.id),[first,second]);
  const ctx=openChat(f.root), roster=snapshot(ctx,{roster:true});
  assert(roster.partialRoster);
  const readers=()=>new Map([['b',ctx.state.participant('b',{activity:false})]]);
  const pages=t.mock.method(ctx.state.keyed,'readPage').mock;
  // A prepared map could keep a cached absence across two transactions.
  assert.throws(()=>unreadCounts(ctx,roster,readers()),{name:'TypeError',message:/reader factory/});
  assert.equal(pages.callCount(),0);
  const index=new Database(path.join(ctx.state.localDir,'cache','mail-v2.sqlite'));
  try { assert.equal(index.prepare("UPDATE headers SET digest='bad' WHERE id=?").run(first).changes,1); }
  finally { index.close(); }
  const lookup=ctx.state.keyed.mark, keys=[];
  const load=()=>{ keys.push([]); return readers(); };
  t.mock.method(ctx.state.keyed,'mark',function(recipient,id){
    const value=lookup.call(this,recipient,id);
    keys.at(-1).push(id);
    if (keys.length===1 && keys[0].length===1) batch.commit();
    return value;
  });
  const loads=t.mock.method(ctx.store,'load').mock;
  assert.equal(unreadCounts(ctx,roster,load).get('b'),0);
  assert.equal(loads.callCount(),1);
  assert.equal(pages.callCount(),2);
  assert.equal(keys[0][0],first);
  assert.deepEqual(keys[1],[first,second]);
});

test('a mixed broadcast costs one lookup per guest and message beyond the 128-key window',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const id=post(f.old,'broadcast');
  const rows=snapshot(f.old).messages;
  const seed=rows.find(m=>m.id===id), marks={};
  const mixed=Array.from({length:258},(_,i)=>{
    const key=id.slice(0,-15)+i.toString(16).padStart(12,'0')+'.md';
    if (i<129) marks[key]={sha256:seed.sha256,session:'editor',at:'2026-12-16T13:11:01.000Z'};
    return {...seed,id:key,arrival:{...seed.arrival,order:seed.arrival.order+i},
      fields:{...seed.fields,toAll:true,to:['b']}};
  });
  f.old.state.updateParticipant('b',p=>({...p,read:marks,markVersion:'before'}));
  const ctx=f.cutover();
  ctx.readHead=()=>'a'.repeat(40);
  ctx.store.additions=()=>null;
  ctx.store.load=()=>rows.filter(m=>m.id!==id).concat(mixed);
  const roster=snapshot(ctx,{roster:true});
  ctx.store.load=()=>assert.fail('unexpected rebuild');
  const checked=t.mock.method(KeyedParticipants.prototype,'mark').mock;
  const counts=unreadCounts(ctx,roster,()=>new Map([['b',ctx.state.participant('b')]]));
  assert.equal(counts.get('b'),129);
  assert.equal(checked.callCount(),mixed.length);
  assert.deepEqual(checked.calls.map(c=>c.arguments[1]),mixed.map(m=>m.id));
  assert.ifError(ctx.indexError);
});

test('a full bookmark keeps both the verified prefix and later settled ranges',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const first=post(f.old,'old');
  const rows=snapshot(f.old).messages, template=rows.find(r=>r.id===first);
  const wanted=[first], marks={};
  const add=(i,unread)=>{
    const id=first.slice(0,-15)+i.toString(16).padStart(12,'0')+'.md';
    const m={...template,id,arrival:{...template.arrival,order:template.arrival.order+i}};
    rows.push(m);
    if (unread) wanted.push(id);
    else marks[id]={sha256:'a'.repeat(64),session:'editor',at:'2026-12-16T13:11:01.000Z'};
    return m;
  };
  for (let i=1;i<=200;i++) add(i,i<=32 || i===90);
  f.old.state.updateParticipant('b',p=>({...p,read:marks,markVersion:'base'}));
  const ctx=f.cutover();
  let head='a'.repeat(40);
  ctx.readHead=()=>head;
  ctx.store.additions=()=>null;
  ctx.store.load=()=>rows;
  const view=()=>[...snapshot(ctx,mailboxQuery('b',ctx.state.participant('b'))).candidates.keys()];
  assert.deepEqual(view(),wanted);
  ctx.store.load=()=>assert.fail('unexpected full rebuild');
  const checked=t.mock.method(KeyedParticipants.prototype,'mark').mock;
  assert.deepEqual(view(),wanted);
  assert.equal(checked.callCount(),wanted.length);
  checked.resetCalls();
  const counts=unreadCounts(ctx,snapshot(ctx,{roster:true}),()=>new Map([['b',ctx.state.participant('b')]]));
  assert.equal(counts.get('b'),wanted.length);
  assert.equal(checked.callCount(),wanted.length);
  const appended=add(201,true);
  head='b'.repeat(40);
  ctx.store.additions=()=>[appended];
  assert.deepEqual(view(),wanted);
  read(ctx,{me:'b',id:first}).commit();
  wanted.shift();
  assert.deepEqual(view(),wanted);
  checked.resetCalls();
  assert.deepEqual(view(),wanted);
  assert.equal(checked.callCount(),wanted.length);
  assert.ifError(ctx.indexError);
});

for (const layout of [1,2]) test('keyed receipts preserve tokens, first receipt and backup from layout '+layout,{skip:!Database},async t=>{
  const f=fixture(layout);
  t.after(f.dispose);
  const seen=post(f.old,'seen');
  read(f.old,{me:'b',id:seen}).commit();
  const before=mark(f.old,seen);
  const fresh=post(f.old,'new');
  const {token}=inbox(f.old,{me:'b'});
  const prepared=read(f.old,{me:'b',id:fresh});
  const oldPath=f.old.state.participantPath('b');
  const backup=fs.readFileSync(oldPath);
  const ctx=f.cutover();
  assert.throws(()=>prepared.commit());
  assert.deepEqual(mark(ctx,seen),before);
  assert.equal(mark(ctx,fresh),undefined);
  const command=()=>spawnSync(process.execPath,[cli,'read',token,'--chat',f.root,'--as','b','--unread-only','--json'],
    {windowsHide:true,timeout:30000,encoding:'utf8'});
  const first=command();
  assert.equal(first.status,0,first.stderr);
  assert.deepEqual(JSON.parse(first.stdout).messages.map(m=>m.id),[fresh]);
  const proof=mark(ctx,fresh);
  assert.equal(proof.token,token);
  const second=command();
  assert.equal(second.status,0,second.stderr);
  assert.equal(JSON.parse(second.stdout).printed,0);
  assert.deepEqual(mark(ctx,fresh),proof);
  assert.deepEqual(fs.readFileSync(path.join(f.backup,'l',path.relative(f.old.state.localDir,oldPath))),backup);
  assert.equal(inbox(ctx,{me:'b',peek:true}).count,0);
  const status=core.delivery(f.root,{chatId:f.chatId,limit:2});
  assert.deepEqual(status.messages.map(m=>m.recipients[0].status),['received','received']);
  assert.equal(initChat(f.root).created,false);
});

test('manual read and takeover invalidate a keyed Editor offer under lock',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const ctx=f.cutover();
  const link=new ChatLink(null,{root:f.root},{chatId:f.chatId});
  const pending=()=>core.pending(f.root,{chatId:f.chatId,id:'b',context:true,boundary:'idle'}).note;
  const id=post(ctx,'manual wins');
  const first=pending();
  assert.equal(first.inline,true);
  let puts=0;
  const enqueue=()=>++puts;
  read(ctx,{me:'b',id}).commit();
  assert.throws(()=>link.handoff('b',first,enqueue),{kind:'offer-changed'});
  const another=post(ctx,'new run');
  const stale=pending();
  join(ctx,{me:'b',session:'editor',takeover:true});
  assert.throws(()=>link.handoff('b',stale,enqueue),{kind:'session-mismatch'});
  assert.equal(puts,0);
  ack(ctx,{me:'b',token:stale.token});
  assert.equal(mark(ctx,another).by,'ack');
  const last=post(ctx,'accepted');
  const good=pending();
  link.handoff('b',good,enqueue);
  assert.equal(puts,1);
  const confirm=()=>markInline(ctx,{me:'b',token:good.token,activeRun:good.recipientRun});
  confirm();
  const saved=mark(ctx,last);
  assert.equal(saved.by,'inline');
  confirm();
  assert.deepEqual(mark(ctx,last),saved);
  assert.equal(pending(),null);
});

test('a failed keyed write rolls back the entire batch and an absent database never initializes a new mailbox',{skip:!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const ctx=f.cutover();
  const ids=[post(ctx,'alpha'),post(ctx,'beta')];
  const {token}=inbox(ctx,{me:'b'});
  const prepared=read(ctx,{me:'b',token});
  const db=new Database(f.file);
  try {
    db.exec("CREATE TRIGGER stop BEFORE UPDATE ON participants BEGIN SELECT raise(ABORT,'synthetic write failure'); END");
    assert.throws(()=>prepared.commit(),/synthetic write failure/);
    for(const id of ids) assert.equal(mark(ctx,id),undefined);
    db.exec('DROP TRIGGER stop');
    prepared.commit();
    for(const id of ids) assert.equal(mark(ctx,id).token,token);
  } finally { db.close(); }
  await Promise.resolve();
  fs.renameSync(f.file,f.file+'.copy');
  assert.throws(()=>initChat(f.root),/receipts.sqlite/);
  assert.throws(()=>ctx.state.participant('b'));
  assert(!fs.existsSync(f.file));
  fs.renameSync(f.file+'.copy',f.file);
  assert.equal(inbox(openChat(f.root),{me:'b',peek:true}).count,0);
});

for (const keyed of [false,true]) test('membership, list activity and manual confirmation share the right registration, keyed='+keyed,{skip:keyed&&!Database},async t=>{
  const f=fixture();
  t.after(f.dispose);
  const ctx=keyed?f.cutover():f.old;
  const id=post(ctx,'list'.repeat(2500));
  const args={chatId:f.chatId,id:'b'};
  const run=ctx.state.participant('b').session.run;
  const note=core.pending(f.root,{...args,context:true,boundary:'idle'}).note;
  assert.equal(note.inline,false);
  const activity=ctx.state.readJson(ctx.state.participantPath('b')+'.activity');
  assert.equal(activity.run,run);
  const pending=read(ctx,{me:'b',token:note.token});
  join(ctx,{me:'guest',session:'outside'});
  const {cards}=core.membership(f.root,args);
  assert.equal(cards.length,1);
  core.membershipDelivered(f.root,{...args,cards});
  assert.equal(mark(ctx,cards[0].id).by,'membership-context');
  assert.deepEqual(core.membership(f.root,args).cards,[]);
  const replacement=join(ctx,{me:'b',session:'editor',takeover:true});
  const current=ctx.state.participant('b').session;
  assert.equal(current.run,replacement.run);
  assert.notEqual(current.run,run);
  pending.commit();
  assert.deepEqual(ctx.state.participant('b').session,current);
  assert.equal(mark(ctx,id).token,note.token);
  assert.equal(mark(ctx,cards[0].id).by,'membership-context');
});
