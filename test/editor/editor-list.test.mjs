// Exercise the managed mailbox and real handoff checks without a provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { openChat, send } from '../../src/core/chat.mjs';
import { read } from '../../src/core/delivery.mjs';
import { core, ChatLink } from '../../src/editor/chat-bridge.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const ids = note => note?.batch.offered.map(m => m.id);

function mailbox(t) {
  const root = scratch('lists'), chatId = 'chat-00000000000000ab';
  t.after(() => cleanup(root));
  core.create(root,{chatId});
  const link = new ChatLink(null,core.open(root,{chatId}),{chatId});
  core.join(root,{chatId,id:'a',harness:'editor:fake',role:'sender'});
  const {run} = core.join(root,{chatId,id:'b',harness:'editor:fake',role:'recipient'});
  const ctx = openChat(root), state = ctx.state;
  const post = (size,urgent=false) => send(ctx,{me:'a',to:['b'],thread:'mail',type:'question',
    needsReply:true,urgent,body:'question\n'+'x'.repeat(size)}).id;
  const pick = (boundary='idle') => core.pending(root,{chatId,id:'b',run,boundary,context:true}).note;
  const hand = note => link.handoff('b',note,()=>{});
  const receipt = id => core.delivery(root,{chatId}).messages.find(m=>m.id===id).recipients[0];
  const consume = target => {
    const result=read(ctx,{me:'b',unreadOnly:true,...target});
    assert.equal(result.printed,1);
    result.commit();
  };
  return {ctx,state,run,post,pick,hand,receipt,consume};
}

test('tool passes a fresh urgent behind known urgent mail only when it fits the next batch',t=>{
  const {post,pick,hand}=mailbox(t);
  const first=post(45000,true), older=post(6000,true), other=post(5000,true);
  const list=pick();
  assert.deepEqual(ids(list),[first]);
  hand(list);
  assert.equal(pick('tool'),null);
  post(20);
  assert.equal(pick('tool'),null,'ordinary growth cannot trigger urgent mail');
  const fresh=post(64,true);
  const next=pick('tool');
  assert.deepEqual(ids(next),[older,other,fresh]);
  hand(next);
  assert.equal(pick('tool'),null);
});

for (const fail of ['index','new list','previous list']) test(`transfer keeps the urgent queue on failure of the ${fail}`,t=>{
  const {state,post,pick,hand,consume,receipt}=mailbox(t);
  const a=post(45000,true), b=post(6000,true);
  const first=pick();
  assert.deepEqual(ids(first),[a]);
  hand(first);
  const fresh=post(64,true);
  const original=state.batch('b',first.token);
  const oldPath=state.batchPath('b',first.token);
  const index=oldPath.replace(first.token+'.json','.offered'), before=readFileSync(index);
  const proto=Object.getPrototypeOf(state), save=proto.writeJson;
  proto.writeJson=function(file,value,...args){
    const kind=file.endsWith('.offered') ? 'index' : file===oldPath ? 'previous list' :
      value?.state==='offered' ? 'new list' : null;
    if (kind===fail) throw Object.assign(Error(fail),{code:'EPERM'});
    return save.call(this,file,value,...args);
  };
  try {
    assert.throws(()=>pick('tool'),{kind:'offer-write',code:'EPERM'});
  } finally { proto.writeJson=save; }
  assert.deepEqual(readFileSync(index),before);
  assert.deepEqual(state.batch('b',first.token),original);
  assert.deepEqual(state.activeBatches('b'),[original]);
  assert.deepEqual(state.batches('b').filter(item=>item.state==='offered'),[original]);
  assert.equal(receipt(b).reason,null);
  consume({id:fresh});
  assert.equal(pick('tool'),null);
  const later=post(64,true);
  const resumed=pick('tool');
  assert.deepEqual(ids(resumed),[b,later]);
  hand(resumed);
  assert.equal(pick('tool'),null);
  consume({token:first.token});
  assert.equal(receipt(a).status,'received');
});

test('a new urgent beyond the byte limit does not wake a tool; idle can advance once',t=>{
  const {post,pick,hand,consume}=mailbox(t);
  const first=post(45000,true), older=post(44000,true);
  const list=pick();
  assert.deepEqual(ids(list),[first]);
  hand(list);
  const fresh=post(7000,true);
  assert.equal(pick('tool'),null);
  const next=pick();
  assert.deepEqual(ids(next),[older]);
  hand(next);
  assert.equal(pick('tool'),null);
  assert.equal(pick(),null);
  consume({token:next.token});
  assert.deepEqual(ids(pick('tool')),[fresh]);
});

test('a fresh urgent can replace another tail item without changing the size of the queue',t=>{
  const {post,pick,hand,consume}=mailbox(t);
  post(45000,true);
  const older=post(6000,true), earlier=post(5000,true);
  hand(pick('tool'));
  consume({id:earlier});
  const fresh=post(64,true);
  assert.deepEqual(ids(pick('tool')),[older,fresh]);
});

for (const urgent of [false,true]) test(`reading the first hidden ID does not announce the rest (urgent=${urgent})`,t=>{
  const {post,pick,hand,consume,state}=mailbox(t);
  const [a,b,c]=[1,2,3].map(()=>post(25000,urgent));
  const first=pick();
  assert.deepEqual(ids(first),[a]);
  hand(first);
  consume({id:b});
  assert.equal(pick('tool'),null);
  assert.equal(pick(),null);
  assert.deepEqual(state.activeBatches('b').map(x=>x.token),[first.token]);
  if (urgent) {
    const fresh=post(64,true);
    assert.deepEqual(ids(pick('tool')),[c,fresh]);
  } else {
    consume({token:first.token});
    assert.deepEqual(ids(pick()),[c]);
  }
});

for (const mode of ['by ID','after a hidden read','urgent only']) test('mixed list releases ordinary mail on read '+mode,t=>{
  const {ctx,state,post,pick,hand,consume}=mailbox(t);
  const [a,b,c,d]=[1,2,3,4].map(()=>post(25000));
  const first=pick();
  hand(first);
  assert.deepEqual(ids(first),[a]);
  const hidden=mode==='after a hidden read';
  if (hidden) {
    consume({id:b});
    assert.equal(pick(),null);
    post(25000);
  }
  const urgent=post(60,true), second=pick();
  assert.deepEqual(ids(second),[urgent,hidden?c:b]);
  hand(second);
  if (hidden) {
    const result=read(ctx,{me:'b',token:second.token,unreadOnly:true});
    assert.equal(result.printed,2);
    result.commit();
  } else {
    consume({id:urgent});
    if (mode==='by ID') consume({id:b});
  }
  const expected={'by ID':c,'after a hidden read':d,'urgent only':b};
  assert.deepEqual(ids(pick()),[expected[mode]]);
  assert.equal(state.batch('b',first.token).announcements,1);
  consume({token:first.token});
});

for (const boundary of ['tool','idle']) test('urgent alone keeps the ordinary list waiting at '+boundary,t=>{
  const {post,pick,hand,consume,state}=mailbox(t);
  const [a,b]=[1,2].map(()=>post(25000));
  const first=pick();
  hand(first);
  assert.deepEqual(ids(first),[a]);
  const urgent=post(boundary==='tool'?60:25000,true), second=pick(boundary);
  assert.deepEqual(ids(second),[urgent]);
  hand(second);
  assert.equal(state.batch('b',second.token).nextWaiting ?? null,null);
  consume({token:second.token});
  assert.equal(state.batch('b',first.token).nextWaiting,b);
  assert.equal(pick(),null);
  consume({token:first.token});
  assert.deepEqual(ids(pick()),[b]);
});

for (const order of ['urgent first','mixed first','both hidden','ordinary only']) test('independent lists after reading a hidden urgent ID: '+order,t=>{
  const {ctx,post,pick,hand,consume}=mailbox(t);
  const [a,b,c,d]=[1,2,3,4].map(()=>post(25000));
  const ordinary=pick();
  assert.deepEqual(ids(ordinary),[a]);
  hand(ordinary);
  const large=post(45000,true), hidden=post(6000,true);
  const urgent=pick();
  assert.deepEqual(ids(urgent),[large]);
  hand(urgent);
  consume({id:hidden});
  if (order==='both hidden') consume({id:b});
  assert.equal(pick(),null);
  if (order==='ordinary only') {
    consume({token:ordinary.token});
    assert.deepEqual(ids(pick()),[b]);
    return;
  }
  const fresh=post(64,true), mixed=pick();
  assert.deepEqual(ids(mixed),[fresh,order==='both hidden'?c:b]);
  hand(mixed);
  if (order==='urgent first') {
    consume({token:urgent.token});
    assert.equal(pick(),null,'the unread mixed list still holds the ordinary queue');
  }
  const result=read(ctx,{me:'b',token:mixed.token,unreadOnly:true});
  assert.equal(result.printed,2);
  result.commit();
  const next=pick();
  assert.deepEqual(ids(next),[order==='both hidden'?d:c]);
  hand(next);
  if (order!=='urgent first') consume({token:urgent.token});
  assert.equal(pick(),null);
});

for (const [initial,transfer] of [['idle','tool'],['idle','idle'],['tool','tool']])
test(`urgent-only transfer preserves the ordinary queue of the original list (${initial} to ${transfer})`,t=>{
  const {state,post,pick,hand,consume}=mailbox(t);
  const q=post(25000), a=post(45000,true), b=post(6000,true);
  const first=pick(initial);
  assert.deepEqual(ids(first),[a]);
  hand(first);
  const before=state.batch('b',first.token);
  assert.equal(before.nextWaiting,b);
  assert.equal(before.tail,2);
  const c=post(transfer==='idle'?21000:64,true);
  const second=pick(transfer);
  assert.deepEqual(ids(second),[b,c]);
  hand(second);
  if (initial==='idle') {
    assert.equal(pick(),null);
    const saved=state.batch('b',first.token);
    assert.equal(saved.nextWaiting,q);
    assert.equal(saved.announcements,before.announcements);
    assert.equal(saved.tail,before.tail);
    assert.equal(state.batch('b',second.token).nextWaiting,null);
    consume({token:first.token});
  }
  const released=pick();
  assert.deepEqual(ids(released),[q]);
  hand(released);
  assert.equal(pick(),null);
});

test('a late reminder keeps the remaining ordinary position after an urgent transfer',t=>{
  const {state,post,pick,hand,consume}=mailbox(t);
  const q=post(25000), other=post(25000);
  post(45000,true);
  const old=post(6000,true);
  const first=pick();
  hand(first);
  const before=state.batch('b',first.token);
  assert.equal(before.nextWaiting,old);
  consume({id:q});
  const fresh=post(64,true), second=pick('tool');
  assert.deepEqual(ids(second),[old,fresh]);
  hand(second);
  assert.equal(state.batch('b',first.token).nextWaiting,other);
  // The reminder was prepared from the original list, before the tool delivery.
  state.saveBatch({...before,announcements:2,editorAttempt:'late-reminder',handed:false});
  const reminder=state.batch('b',first.token);
  assert.equal(reminder.nextWaiting,other);
  assert.equal(reminder.urgentThrough,undefined);
  assert.equal(reminder.ordinaryThrough,before.ordinaryThrough);
});

test('an urgent transfer cannot hold ordinary mail newer than the original list',t=>{
  const {post,pick,hand,consume}=mailbox(t);
  const q=post(25000);
  post(45000,true);
  const old=post(6000,true);
  hand(pick());
  consume({id:q});
  const later=post(25000), fresh=post(64,true), second=pick('tool');
  assert.deepEqual(ids(second),[old,fresh]);
  hand(second);
  assert.deepEqual(ids(pick()),[later]);
});

test('an idle list with a hidden urgent ID retains the unclaimed ordinary queue',t=>{
  const {post,pick,hand,consume}=mailbox(t);
  const ordinary=post(25000), large=post(45000,true), hidden=post(6000,true);
  const list=pick();
  assert.deepEqual(ids(list),[large]);
  hand(list);
  consume({id:hidden});
  assert.equal(pick(),null);
  consume({token:list.token});
  assert.deepEqual(ids(pick()),[ordinary]);
});

test('a mixed list advances both queues when the urgent and ordinary heads have different owners',t=>{
  const {state,post,pick,hand,consume}=mailbox(t);
  const [a,b,c]=[1,2,3].map(()=>post(25000));
  const ordinary=pick();
  hand(ordinary);
  const large=post(45000,true), small=post(6000,true);
  const urgent=pick('tool');
  assert.deepEqual(ids(urgent),[large]);
  hand(urgent);
  const fresh=post(60,true);
  const before=state.activeBatches('b');
  const blocked=state.batchPath('b',urgent.token);
  const proto=Object.getPrototypeOf(state), save=proto.writeJson;
  proto.writeJson=function(file,...args){
    if (file===blocked) throw Object.assign(Error('second queue'),{code:'EPERM'});
    return save.call(this,file,...args);
  };
  try {
    assert.throws(()=>pick(),{kind:'offer-write',code:'EPERM'});
  } finally { proto.writeJson=save; }
  assert.deepEqual(state.activeBatches('b'),before);
  const mixed=pick();
  assert.deepEqual(ids(mixed),[small,fresh,b]);
  hand(mixed);
  for (const id of [small,fresh,b]) consume({id});
  assert.deepEqual(ids(pick()),[c]);
  for (const list of [ordinary,urgent]) assert.equal(state.batch('b',list.token).nextWaiting,null);
  consume({token:ordinary.token});
  assert.equal(state.participant('b').read[a].token,ordinary.token);
});

test('reading an announced second list by ID releases its own tail',t=>{
  const {post,pick,hand,consume}=mailbox(t);
  const [a,b,c]=[1,2,3].map(()=>post(25000));
  const first=pick();
  hand(first);
  assert.deepEqual(ids(first),[a]);
  post(25000);
  const second=pick();
  assert.deepEqual(ids(second),[b]);
  hand(second);
  assert.equal(pick(),null);
  consume({id:b});
  assert.deepEqual(ids(pick()),[c]);
});

test('the second list takes over a shortened queue even when its first anchor was read directly',t=>{
  const {state,post,pick,hand,consume}=mailbox(t);
  const [a,b,c,d]=[1,2,3,4].map(()=>post(25000));
  const first=pick();
  hand(first);
  assert.deepEqual(ids(first),[a]);
  consume({id:b});
  assert.equal(pick(),null);
  post(25000);
  post(25000);
  const second=pick();
  assert.deepEqual(ids(second),[c]);
  hand(second);
  assert.equal(pick(),null);
  consume({token:second.token});
  assert.deepEqual(ids(pick()),[d]);
  assert.equal(state.batch('b',first.token).announcements,1);
  consume({token:first.token});
  assert.equal(state.participant('b').read[a].token,first.token);
});

test('reading the last waiting urgent ID from a tool offer keeps ordinary mail eligible',t=>{
  const {post,pick,hand,consume}=mailbox(t);
  const ordinary=post(25000);
  post(25000,true);
  const b=post(25000,true);
  hand(pick('tool'));
  consume({id:b});
  assert.deepEqual(ids(pick()),[ordinary]);
});

test('one new list follows growth relative to the shorter queue shown by a reminder',t=>{
  const {state,post,pick,hand,consume}=mailbox(t);
  const [a,b,c]=[1,2,3].map(()=>post(25000));
  const first=pick();
  hand(first);
  assert.deepEqual(ids(first),[a]);
  assert.equal(state.batch('b',first.token).tail,2);
  consume({id:c});
  assert.equal(pick(),null);
  state.writeJson(state.batchPath('b',first.token),{
    ...state.batch('b',first.token),announcedAt:new Date(0).toISOString()
  });
  const reminder=pick();
  assert.equal(reminder.token,first.token);
  assert.match(reminder.text,/ещё в очереди — 1/);
  hand(reminder);
  assert.equal(state.batch('b',first.token).tail,1);
  assert.equal(pick(),null);
  post(25000);
  const next=pick();
  assert.deepEqual(ids(next),[b]);
  hand(next);
  assert.equal(pick(),null);
});

test('one legacy ordinary list retains its tail without blocking fresh urgent mail',t=>{
  const {state,post,pick,hand,consume}=mailbox(t);
  const [a,b]=[post(25000),post(25000)];
  const first=pick();
  hand(first);
  const legacy=state.batch('b',first.token);
  delete legacy.nextWaiting;
  state.writeJson(state.batchPath('b',first.token),legacy);
  assert.deepEqual(ids(first),[a]);
  assert.equal(pick(),null);
  const urgent=post(100,true);
  const control=pick('tool');
  assert.deepEqual(ids(control),[urgent]);
  hand(control);
  consume({token:control.token});
  assert.equal(pick(),null);
  consume({token:first.token});
  assert.deepEqual(ids(pick()),[b]);
});

test('a damaged activity hint cannot hide a receipt, extend a session or prevent a token read',t=>{
  const {ctx,state,run,post,pick,hand,receipt,consume}=mailbox(t);
  const known=post(32);
  consume({id:known});
  const message=post(6000), list=pick();
  hand(list);
  const file=state.participantPath('b'), activity=file+'.activity';
  const raw=()=>[file,file+'.checkpoint'].map(f=>readFileSync(f));
  const before=raw(), base=state.participant('b',{activity:false}).session.lastActive;
  const healthy=receipt(known);
  assert.equal(healthy.status,'received');
  for (const at of ['invalid',new Date(Date.now()+86400000).toISOString(),['z']]) {
    state.writeJson(activity,{run,at});
    assert.equal(state.participant('b').session.lastActive,base);
  }
  writeFileSync(activity,'{');
  assert.deepEqual(receipt(known),healthy);
  assert.equal(state.participant('b').session.lastActive,base);
  assert.deepEqual(raw(),before);
  const prepared=read(ctx,{me:'b',token:list.token,unreadOnly:true});
  assert.equal(prepared.printed,1);
  assert.deepEqual(raw(),before);
  prepared.commit();
  assert.equal(receipt(message).status,'received');
  const after=state.participant('b');
  assert.equal(after.session.lastActive,after.read[message].at);
});

test('a prepared read neither touches the mailbox nor transfers activity to a replacement session',t=>{
  const {ctx,state,post}=mailbox(t);
  const id=post(32), before=state.participantVersion('b');
  assert.throws(()=>read(ctx,{me:'b',id,session:'wrong'}),{kind:'session-mismatch'});
  const result=read(ctx,{me:'b',id,session:'editor'});
  assert.equal(state.participantVersion('b'),before);
  assert.equal(state.participant('b').read[id],undefined);
  const epoch=new Date(0).toISOString();
  state.updateParticipant('b',p=>({...p,session:{...p.session,run:'replacement',lastActive:epoch}}));
  result.commit();
  const after=state.participant('b');
  assert.equal(after.session.lastActive,epoch);
  assert.equal(after.read[id].session,'editor');
});

test('only the activity hint may fail to write during a list announcement',t=>{
  const {state,post,pick,hand,consume,receipt}=mailbox(t);
  const proto=Object.getPrototypeOf(state), save=proto.writeJson;
  const activity=state.participantPath('b')+'.activity';
  let failed=0;
  proto.writeJson=function(file,...args){
    if (file===activity) {
      failed++;
      throw Object.assign(Error('read-only activity'),{code:'EPERM'});
    }
    return save.call(this,file,...args);
  };
  try {
    const id=post(6000), list=pick();
    assert.deepEqual(ids(list),[id]);
    hand(list);
    assert.equal(pick(),null);
    assert.equal(failed,1);
    consume({token:list.token});
    assert.equal(receipt(id).status,'received');
    post(6000);
    for (const fileKind of ['index','grant']) {
      proto.writeJson=function(file,value,...args){
        if (fileKind==='index' ? file.endsWith('.offered') : value?.state==='offered')
          throw Object.assign(Error('batch failed'),{code:'EPERM'});
        return save.call(this,file,value,...args);
      };
      assert.throws(()=>pick(),{kind:'offer-write',code:'EPERM'});
    }
  } finally { proto.writeJson=save; }
});
