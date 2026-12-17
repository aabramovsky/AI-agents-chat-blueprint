import test from 'node:test';
import assert from 'node:assert/strict';
import { initChat, join, openChat, send, reply, snapshot, who } from '../../src/core/chat.mjs';
import { inbox, read } from '../../src/core/delivery.mjs';
import { scratch, cleanup } from './helpers.mjs';
import { message } from './helpers.mjs';

test('a limited thread reads its own branch and an exclusive cache writer cannot trigger full Git history',t=>{
  const Database=process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  if (!Database) return t.skip('SQLite unavailable');
  const dir=scratch('branch');
  t.after(()=>cleanup(dir));
  const ctx=initChat(dir);
  for (const me of ['a','b']) join(ctx,{me});
  for (const thread of ['test','test2','test/child'])
    send(ctx,{me:'a',to:['b'],thread,body:'body'});
  const snap=snapshot(ctx,{thread:'TEST',limit:1});
  assert.equal(snap.total,2);
  assert.deepEqual(snap.messages.map(m=>m.fields.thread),['test/child']);
  ctx.store.load=()=>assert.fail('full Git rebuild');
  const db=new Database(ctx.state.localDir+'/cache/mail-v2.sqlite');
  try {
    db.exec('BEGIN EXCLUSIVE');
    assert.throws(()=>snapshot(ctx,{refs:[]}),{kind:'busy'});
  } finally { db.close(); }
  assert.equal(snapshot(ctx,{thread:'test'}).messages.length,2);
});

test('a legacy path containing the literal Git type is absent from the pre-join tree', t=>{
  const dir=scratch('legacy-type');
  t.after(()=>cleanup(dir));
  const ctx=initChat(dir);
  for (const me of ['a','b']) join(ctx,{me});
  const id='20261216-145601_a_an old blob name.md';
  const {bytes}=message({from:'a',to:['b'],thread:'test',body:'legacy delivery'});
  ctx.store.publish({id,bytes,author:'a'});
  assert.equal(ctx.store.presentAt(ctx.state.participant('b').baseline,[id]).has(id),false);
  assert.equal(ctx.store.presentAt(ctx.store.head(),[id]).has(id),true);
  assert.ok(inbox(ctx,{me:'b',peek:true}).messages.some(m=>m.id===id));
});

test('cold indexed operations and an unobserved range preserve canonical order, links and per-recipient marks', t => {
  const dir = scratch('mail');
  t.after(()=>cleanup(dir));
  const ctx = initChat(dir);
  for (const me of ['a','b','c']) join(ctx,{me});
  snapshot(ctx);
  if (!process.getBuiltinModule?.('node:sqlite')) return;
  assert.ifError(ctx.indexError);
  const commands = [];
  function cold() {
    const c = openChat(dir), git = c.store.readGit;
    c.store.readGit = (dir,args,options) => { commands.push(args); return git(dir,args,options); };
    c.store.load = () => assert.fail('unexpected full rebuild');
    return c;
  }
  const options = { me:'a', to:['b'], thread:'test', body:'first' };
  const first = send(cold(),options);
  assert.equal(commands.filter(args=>args[0]==='ls-tree').length,0);
  assert.equal(commands.filter(args=>args[0]==='cat-file' && args[1]==='--batch').length,1);
  assert.equal(commands.filter(args=>args[0]==='rev-parse').length,2);
  const second = send(cold(),{...options,body:'second',supersedes:first.id});
  const third = send(cold(),{...options,to:['c'],body:'third'});
  const before = cold();
  const selected = snapshot(before,{refs:[second.id]});
  assert.ok(!selected.index.byId.has(third.id));
  assert.deepEqual(snapshot(before).messages,ctx.store.load());
  const tail = snapshot(before,{latest:1});
  assert.equal(tail.messages.filter(m=>m.fields.type!=='participant').at(-1).id,third.id);
  assert.equal(tail.total,3);
  assert.deepEqual(who(before),who(before,snapshot(before)));
  const batch = inbox(cold(),{me:'b'});
  assert.deepEqual(batch.messages.filter(m=>m.thread==='test').map(m=>m.id),[second.id]);
  const part = read(cold(),{me:'b',token:batch.token,unreadOnly:true});
  assert.match(part.text,/second/);
  part.commit();
  assert.equal(inbox(cold(),{me:'b'}).count,0);
  const state = ctx.state.participant('b');
  assert.ok(!state.read[first.id]);
  const settled = snapshot(cold(),{me:'b',read:state.read,baseline:state.baseline,version:state.markVersion});
  assert.ok(!settled.index.byId.has(first.id),'superseded mail held the reader behind settled rows');
  assert.ok(!settled.index.byId.has(second.id));
  const response = reply(cold(),{me:'b',ref:second.id.slice(-15,-3),body:'ok'});
  assert.equal(snapshot(cold()).index.byId.get(response.id).fields.inReplyTo,second.id);
  assert.equal(commands.filter(x=>x[0]==='log' && !x.at(-1).includes('..')).length,0);
});

test('replacing the sender before the final ref check prevents publication even with the same session id', t => {
  const dir = scratch('mail-rejoin');
  t.after(()=>cleanup(dir));
  const ctx = initChat(dir);
  for (const me of ['a','b']) join(ctx,{me});
  const old = ctx.store.head(), real = ctx.store.commitGuard.bind(ctx.store);
  ctx.store.commitGuard = fn => {
    join(openChat(dir),{me:'a'});
    return real(fn);
  };
  assert.throws(()=>send(ctx,{me:'a',to:['b'],thread:'test',body:'old'}),/session changed/);
  assert.equal(ctx.store.head(),old);
});

test('inbox and direct reading do not enumerate baseline trees or settled batches', t => {
  const dir = scratch('mail-direct');
  t.after(()=>cleanup(dir));
  const ctx = initChat(dir);
  for (const me of ['a','b']) join(ctx,{me});
  const post = body => send(ctx,{me:'a',to:['b'],thread:'test',body});
  post('settled');
  const batch = inbox(ctx,{me:'b'});
  read(ctx,{me:'b',token:batch.token}).commit();
  const item = post('pending');
  const cold = openChat(dir);
  cold.state.batches = () => assert.fail('scanned settled offers');
  if (process.getBuiltinModule?.('node:sqlite')) cold.store.listMessages=()=>assert.fail('full tree');
  const pending = inbox(cold,{me:'b'});
  assert.equal(pending.count,1);
  const result = read(cold,{me:'b',ref:item.id.slice(-15,-3)});
  assert.match(result.text,/pending/);
  result.commit();
  assert.equal(inbox(cold,{me:'b'}).count,0);
  assert.equal(cold.state.batch('b',batch.token).state,'read');
  const follow = post('follow');
  assert.deepEqual(inbox(openChat(dir),{me:'b',peek:true}).messages.map(x=>x.id),[follow.id]);
});
