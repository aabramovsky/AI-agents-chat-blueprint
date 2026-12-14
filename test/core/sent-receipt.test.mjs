import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { makeId } from '../../src/core/ids.mjs';
import { initChat, join, openChat, retryOutgoing, send } from '../../src/core/chat.mjs';
import { cleanup, scratch } from './helpers.mjs';

function chat(t) {
  const root = scratch('sent');
  t.after(() => cleanup(root));
  const ctx = initChat(root);
  for (const me of ['a','b']) join(ctx, {me});
  return ctx;
}
const options = { me:'a', to:['all'], task:'none', thread:'team', body:'job' };

test('only a missing receipt permits legacy duplicate equivalence', t => {
  const ctx = chat(t);
  const {id} = send(ctx,options), file = ctx.state.sentPath(id);
  const original = ctx.state.readJson(file), head = ctx.store.head();
  const altered = {...options,id,to:['b'],task:undefined};
  for (const invalid of [null,false,0,'',[],{}, {...original,id:'other'}, {...original,hash:null},
    {...original,message:'bad'}, {...original,files:0}, {...original,v:2}]) {
    ctx.state.writeJson(file,invalid);
    const fresh = openChat(ctx.root);
    assert.throws(()=>send(fresh,altered),{code:4});
    assert.deepEqual(fresh.state.readJson(file,'absent'),invalid);
  }
  writeFileSync(file,'{');
  assert.throws(()=>send(ctx,altered),{kind:'corrupt'});
  unlinkSync(file);
  assert.equal(send(ctx,altered).duplicate,true);
  assert.equal(ctx.store.head(),head);
});

function interrupted(t) {
  const ctx = chat(t);
  const id = makeId({from:'a',slug:'draft'});
  const file = path.join(ctx.root,'sample.txt');
  writeFileSync(file,'attached');
  const request = {...options,id,attach:[file]};
  ctx.store.publish = () => { throw Error('interrupted'); };
  assert.throws(()=>send(ctx,request),/interrupted/);
  const identity = path.join(ctx.state.outgoingDir(id),'identity.json');
  return {ctx:openChat(ctx.root),id,request,identity,meta:ctx.state.readJson(identity)};
}

test('corrupt intent blocks both retries before Git and preserves the entire draft',t=>{
  const {ctx,id,request,identity,meta} = interrupted(t);
  const head = ctx.store.head(), original = ctx.state.outgoing(id);
  for (const intent of [null,false,0,'',{},[],{...meta.intent,id:'other'},
    {...meta.intent,hash:null},{...meta.intent,files:'0'.repeat(64)}]) {
    ctx.state.writeJson(identity,{...meta,intent});
    const saved = readFileSync(identity);
    assert.throws(()=>send(ctx,{...request,to:['b'],task:undefined}),{code:4});
    assert.throws(()=>send(ctx,request),{code:4});
    assert.throws(()=>retryOutgoing(ctx),{code:4});
    assert.equal(ctx.store.head(),head);
    assert.equal(existsSync(ctx.state.sentPath(id)),false);
    assert.deepEqual(readFileSync(identity),saved);
    assert.deepEqual(ctx.state.outgoing(id),{...original,intent});
  }
  ctx.state.writeJson(identity,null);
  assert.throws(()=>retryOutgoing(ctx),{kind:'corrupt'});
  assert.equal(ctx.store.head(),head);
  ctx.state.writeJson(identity,meta);
  assert.equal(retryOutgoing(ctx)[0].id,id);
  assert.deepEqual(ctx.state.readJson(ctx.state.sentPath(id)),meta.intent);
  assert.equal(ctx.state.outgoing(id),null);
});

test('an intent corrupted after Git publication blocks cleanup until repaired',t=>{
  const {ctx,id,request,identity,meta} = interrupted(t);
  const publish = ctx.store.publish.bind(ctx.store);
  ctx.store.publish = input => {
    const result = publish(input);
    ctx.state.writeJson(identity,{...meta,intent:null});
    return result;
  };
  assert.throws(()=>send(ctx,request),{code:4});
  const head = ctx.store.head();
  assert.deepEqual(ctx.store.readMessageBytes(id),ctx.state.outgoing(id).bytes);
  assert.equal(existsSync(ctx.state.sentPath(id)),false);
  ctx.store.publish = publish;
  assert.throws(()=>retryOutgoing(ctx),{code:4});
  ctx.state.writeJson(identity,meta);
  assert.equal(retryOutgoing(ctx)[0].duplicate,true);
  assert.equal(ctx.store.head(),head);
  assert.deepEqual(ctx.state.readJson(ctx.state.sentPath(id)),meta.intent);
  assert.equal(ctx.state.outgoing(id),null);
});

test('legacy drafts with only bridgeRevision or no identity file still publish',t=>{
  for (const preBridge of [false,true]) {
    const {ctx,id,request,identity,meta} = interrupted(t);
    const {bytes} = ctx.state.outgoing(id);
    if (preBridge) unlinkSync(identity);
    else ctx.state.writeJson(identity,{bridgeRevision:meta.bridgeRevision});
    const result = preBridge ? retryOutgoing(ctx)[0] : send(ctx,request);
    assert.equal(result.id,id);
    assert.deepEqual(ctx.store.readMessageBytes(id),bytes);
    assert.equal(ctx.state.outgoing(id),null);
    assert.equal(existsSync(ctx.state.sentPath(id)),false);
  }
});

test('invalid sent receipt blocks cleanup, retry and re-publication without deleting draft bytes',t=>{
  const ctx = chat(t);
  const write = ctx.state.writeJson.bind(ctx.state);
  let proof;
  ctx.state.writeJson = (file,data,...args) => {
    if (file === ctx.state.sentPath(data.id ?? '') && data.hash) {
      proof = data;
      return write(file,null);
    }
    return write(file,data,...args);
  };
  assert.throws(()=>send(ctx,options),{code:4});
  const {id} = proof, head = ctx.store.head(), bytes = ctx.store.readMessageBytes(id);
  const reopened = openChat(ctx.root);
  assert.throws(()=>retryOutgoing(reopened),{code:4});
  assert.throws(()=>send(reopened,{...options,id}),{code:4});
  assert.deepEqual(reopened.state.outgoing(id).bytes,bytes);
  assert.equal(reopened.state.readJson(reopened.state.sentPath(id),'absent'),null);
  write(ctx.state.sentPath(id),proof);
  assert.equal(retryOutgoing(reopened)[0].duplicate,true);
  assert.equal(reopened.state.outgoing(id),null);
  assert.equal(ctx.store.head(),head);
});
