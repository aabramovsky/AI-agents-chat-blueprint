import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { setup } from './turn-fixture.mjs';
import { openManager } from '../../src/editor/manager.mjs';
import { join,openChat,send } from '../../src/core/chat.mjs';
import { read } from '../../src/core/delivery.mjs';
import { core } from '../../src/editor/chat-bridge.mjs';

async function until(condition) {
  for (let n=0;n<500;n++) {
    if (condition()) return;
    await delay(20);
  }
  assert.fail('condition timed out');
}

async function start(t) {
  const {manager:m,chat:{id},options,api} = await setup(t);
  m.pollMs = 60000;
  const chat=m.chat(id), agent=chat.agents.find(a=>a.id==='b');
  await m.startChat(id);
  const b=m.agentRuntime(id,'b'), link=m.chatRuntime(id).link;
  await b.deliveryTask;
  const ctx=openChat(chat.store);
  const post=(body,extra={})=>send(ctx,{me:'a',to:['b'],thread:'team',type:'note',body,...extra}).id;
  const check=()=>m.checkChat(chat,agent,true);
  const assigned=()=>m.storage.journal(id,'b').dialogue.team.flatMap(i=>i.batch.offered.map(x=>x.id));
  const status=async ref=>(await m.delivery(id,{limit:1})).messages.find(row=>row.id===ref)?.recipients[0];
  return {m,id,b,ctx,chat,link,post,check,assigned,status,options,api};
}

test('busy read mark stays local, accepted message survives Stop and recovery from the journal',async t=>{
  const {m,id,b,ctx,post,check,link,assigned,status}=await start(t);
  const first=post('first');
  link.delivered=async()=>{throw Object.assign(Error('busy'),{kind:'busy'});};
  await check();
  assert.equal(m.health(id).fault,null);
  assert.equal((await status(first)).reason,'markPending');
  m.sendInput(id,'a',{text:'other input'});
  await m.stopChat(id);
  assert.ok(b.acceptedDelivery);
  b.acceptedDelivery=null; // force the same reconciliation as a cold start
  const second=post('second');
  await m.startChat(id);
  await until(()=>ctx.state.participant('b').read[second]);
  assert.deepEqual(assigned(),[first,second]);
});

test('an idle recipient can start new and none before a delayed read mark',async t=>{
  const {m,id,chat,b,post,check,ctx,link,assigned}=await start(t);
  const delivered=link.delivered.bind(link);
  let release;
  link.delivered=async(...args)=>{
    await new Promise(resolve=>{release=resolve;});
    return delivered(...args);
  };
  const first=post('first'), transfer=check();
  try {
    await until(()=>release && b.session.isIdle());
    for (const mode of ['new','none']) {
      const {immediate,member,runId,boundary}=m.taskInputs.gate(chat,m.agent(chat,'b'),b);
      assert.equal(immediate,true);
      const request=randomUUID();
      const sent=m.sendInput(id,'b',{text:mode,taskIntent:{version:1,id:request,member,runId,boundary,
        mode,...(mode==='new'&&{source:'button',title:'New'})}});
      await until(()=>m.storage.journal(id,'b').dialogue.byRequest.has(request) && b.session.isIdle());
      assert.equal((await sent).queued,false);
      assert.ok(b.acceptedDelivery);
      assert.ok(!ctx.state.participant('b').read[first]);
    }
  } finally { release?.(); await transfer; }
  assert.ok(ctx.state.participant('b').read[first]);
  assert.deepEqual(assigned(),[first]);
});

for (const written of [false,true]) test('refusal write retries only the same grant after '+(written?'lost response':'busy'),async t=>{
  const {m,id,b,ctx,post,check,link,status}=await start(t);
  const refused=link.refused.bind(link), send=b.session.sendTracked.bind(b.session);
  const writes=[], prompts=[];
  let resume;
  link.refused=async (agent,note,next)=>{
    writes.push([note.token,note.batch.editorAttempt,next]);
    if (writes.length===1) {
      if (written) {
        await refused(agent,note,next);
        throw Object.assign(Error('lost response'),{kind:'busy'});
      }
      const lock=ctx.state.acquireLock();
      try { return await refused(agent,note,next); }
      finally { lock.release(); }
    }
    await new Promise(resolve=>{resume=resolve;});
    return refused(agent,note,next);
  };
  b.session.sendTracked=async(text,files,options)=>{
    prompts.push(options.inputId);
    if (prompts.length>1) return send(text,files,options);
    options.trace.attempt('turn');
    options.handoff(()=>{});
    return {status:'rejected',error:'refused'};
  };
  const first=post('first');
  await check();
  try {
    await until(()=>resume);
    const pending=await status(first);
    assert.equal(pending.reason,'refusalPending');
    assert.equal(pending.retry,undefined);
    const chat=m.chat(id);
    assert.equal(m.taskInputs.gate(chat,m.agent(chat,'b'),b).immediate,true);
    assert.equal(prompts.length,1);
    assert.equal(ctx.state.batch('b',writes[0][0]).handed,!written);
    assert.deepEqual(writes,[writes[0],writes[0]]);
  } finally { resume?.(); }
  await b.deliveryTask;
  const {retry}=await status(first);
  assert.ok(retry?.key);
  assert.equal(ctx.state.batch('b',writes[0][0]).editorAttempt,writes[0][2]);
  assert.equal(prompts.length,1);
  assert.deepEqual(m.retryDelivery(id,retry),{queued:true});
  await until(()=>ctx.state.participant('b').read[first]);
  assert.deepEqual(prompts,[prompts[0],prompts[0]]);
  assert.throws(()=>m.retryDelivery(id,retry),{code:'conflict'});
});

for (const mode of ['busy release','lost release reply','second refusal']) test('a cold restart restores a confirmed refusal after '+mode,async t=>{
  const written=mode==='lost release reply', repeated=mode==='second refusal';
  const {m,id,b,ctx,post,check,link,status,options}=await start(t);
  const refused=link.refused.bind(link), prompts=[];
  let proof;
  link.refused=async(agent,note,next)=>{
    if (repeated && prompts.length===1) return refused(agent,note,next);
    proof={token:note.token,attempt:note.batch.editorAttempt,next};
    if (written) await refused(agent,note,next);
    throw Object.assign(Error('busy'),{kind:'busy'});
  };
  b.session.sendTracked=async(text,files,options)=>{
    prompts.push([options.inputId,text]);
    options.trace.attempt('turn');
    options.handoff(()=>{});
    return {status:'rejected',error:'refused'};
  };
  const first=post('cold refusal');
  await check();
  if (repeated) {
    const {retry}=await status(first);
    assert.deepEqual(m.retryDelivery(id,retry),{queued:true});
    await b.deliveryTask;
    assert.notEqual(proof.attempt,m.storage.journal(id,'b').dialogue.team[0].batch.editorAttempt);
  }
  assert.equal((await status(first)).reason,'refusalPending');
  await m.close({stopAgents:true});
  assert.equal(ctx.state.batch('b',proof.token).handed,!written);
  const fresh=await openManager({...options,pollMs:60000});
  try {
    await fresh.startChat(id);
    const recipient=fresh.agentRuntime(id,'b');
    await recipient.deliveryTask;
    const current=ctx.state.batch('b',proof.token);
    assert.equal(current.handed,false);
    assert.equal(current.editorAttempt,proof.next);
    const row=(await fresh.delivery(id)).messages.find(m=>m.id===first).recipients[0];
    assert.equal(row.reason,'rejected');
    assert.ok(row.retry.key);
    assert.equal(fresh.storage.journal(id,'b').dialogue.team.length,1);
    assert.equal(ctx.state.participant('b').read[first],undefined);
    const send=recipient.session.sendTracked.bind(recipient.session);
    recipient.session.sendTracked=(text,files,options)=>{
      prompts.push([options.inputId,text]);
      return send(text,files,options);
    };
    assert.deepEqual(fresh.retryDelivery(id,row.retry),{queued:true});
    assert.throws(()=>fresh.retryDelivery(id,row.retry),{code:'conflict'});
    await until(()=>ctx.state.participant('b').read[first]);
    assert.equal(prompts.length,repeated ? 3 : 2);
    assert.ok(prompts.every(([id])=>id===prompts[0][0]));
    assert.match(prompts.at(-1)[1],/cold refusal/);
    assert.throws(()=>fresh.retryDelivery(id,row.retry),{code:'conflict'});
  } finally { await fresh.close({stopAgents:true}); }
});

for (const mode of ['cold inline','cold list','warm list']) test('a new address map rebuilds refused input before retry and allows subsequent mail: '+mode,async t=>{
  const {m,id,b,link,ctx,post,check,options}=await start(t);
  const cold=mode.startsWith('cold'), list=mode.endsWith('list');
  const previousSend=b.session.sendTracked;
  let original;
  b.session.sendTracked=async(text,files,{trace,handoff,inputId})=>{
    original=inputId;
    trace.attempt('turn');
    handoff(()=>{});
    return {status:'rejected',error:'refused'};
  };
  if (cold) link.refused=async()=>{throw Object.assign(Error('busy'),{kind:'busy'});};
  const first=post('before activation'+(list?'\n'+'x'.repeat(4200):''));
  await check();
  b.session.sendTracked=previousSend;
  const batch=m.storage.journal(id,'b').dialogue.team[0].batch;
  assert.equal(batch.inline,!list);
  const old=cold ? null : (await m.delivery(id)).messages.find(m=>m.id===first).recipients[0].retry;
  if (cold) await m.close({stopAgents:true});
  const activated=core.bridgeActivate(ctx.root,{chatId:id,conversationId:randomUUID(),installationId:randomUUID(),address:'test',peers:[]});
  const fresh=cold ? await openManager({...options,pollMs:60000}) : m;
  try {
    if (cold) await fresh.startChat(id);
    else assert.throws(()=>fresh.retryDelivery(id,old),{code:'conflict'});
    const live=fresh.agentRuntime(id,'b');
    await live.deliveryTask;
    const row=(await fresh.delivery(id)).messages.find(m=>m.id===first).recipients[0];
    assert.equal(row.id,activated.localMap.b);
    assert.equal(row.reason,'rejected');
    assert.notEqual(row.retry.key,old?.key);
    assert.equal(live.session.turns,0);
    const prompts=[], sendTracked=live.session.sendTracked.bind(live.session);
    live.session.sendTracked=(text,files,opts)=>{ prompts.push({text,id:opts.inputId}); return sendTracked(text,files,opts); };
    assert.deepEqual(fresh.retryDelivery(id,row.retry),{queued:true});
    await until(()=>prompts.length && live.session.isIdle() && !live.deliveryTask);
    assert.equal(prompts[0].id,original);
    if (list) {
      assert.match(prompts[0].text,/от test-a/);
      assert.ok(prompts[0].text.includes('read '+batch.token+' --as b --unread-only'));
      assert.deepEqual(fresh.storage.journal(id,'b').dialogue.team.at(-1).batch.listed,[first]);
      assert.throws(()=>fresh.retryDelivery(id,row.retry),{code:'conflict'});
      assert.equal(ctx.state.participant('b').read[first],undefined);
      const announced=read(openChat(ctx.root),{me:'b',token:batch.token,unreadOnly:true});
      assert.equal(announced.printed,1);
      announced.commit();
    } else assert.match(prompts[0].text,/from: test-a · to: test-b/);
    assert.ok(ctx.state.participant('b').read[first]);
    assert.equal(fresh.storage.journal(id,'b').dialogue.team.at(-1).batch.recipient,activated.localMap.b);
    assert.throws(()=>fresh.retryDelivery(id,row.retry),{code:'conflict'});
    const next=send(openChat(ctx.root),{me:'a',to:[activated.localMap.b],thread:'team',type:'note',body:'next'}).id;
    await fresh.checkChat(fresh.chat(id),fresh.agent(fresh.chat(id),'b'),true);
    await until(()=>ctx.state.participant('b').read[next]);
    assert.equal(prompts.length,2);
    assert.doesNotMatch(prompts[1].text,/before activation/);
    assert.notEqual(prompts[1].id,original);
  } finally { if (cold) await fresh.close({stopAgents:true}); }
});

test('a stale click cannot approve new addresses and a replaced registration stops pickup',async t=>{
  const {m,id,b,ctx,post,check,status}=await start(t);
  let calls=0;
  b.session.sendTracked=async()=>{ calls++; return {status:'rejected',error:'preflight failed'}; };
  const first=post('refused before activation');
  await check();
  const old=(await status(first)).retry;
  const mapping=core.bridgeActivate(ctx.root,{chatId:id,conversationId:randomUUID(),installationId:randomUUID(),address:'test',peers:[]});
  assert.throws(()=>m.retryDelivery(id,old),{code:'conflict'});
  await b.deliveryTask;
  const fresh=(await status(first)).retry;
  assert.ok(fresh?.key && fresh.key!==old.key);
  assert.equal(b.heldDelivery.note.batch.recipient,mapping.localMap.b);
  assert.match(b.heldDelivery.note.text,/from: test-a · to: test-b/);
  assert.throws(()=>m.retryDelivery(id,old),{code:'conflict'});
  core.join(ctx.root,{id:'b',chatId:id,role:'other receiver',harness:'editor:fake'});
  assert.throws(()=>m.retryDelivery(id,fresh),{code:'conflict'});
  assert.equal(b.inChat,false);
  assert.equal((await status(first)).retry,undefined);
  assert.equal(calls,1);
  assert.equal(ctx.state.participant('b').read[first],undefined);
});

for (const fault of ['replacement','offer-format']) test('refusal recovery stops checking a lost registration or an unrenderable offer: '+fault,async t=>{
  const {m,id,b,link,ctx,post,check,options}=await start(t);
  b.session.sendTracked=async(text,files,{trace,handoff})=>{
    trace.attempt('turn');
    handoff(()=>{});
    return {status:'rejected',error:'refused'};
  };
  link.refused=async()=>{throw Object.assign(Error('busy'),{kind:'busy'});};
  const first=post('refused before close');
  await check();
  await m.close({stopAgents:true});
  const fresh=await openManager({...options,pollMs:60000});
  const open=fresh.openLink.bind(fresh);
  let replacement, checks=0;
  fresh.openLink=async chat=>{
    const current=await open(chat), verify=current.verifyOffer.bind(current);
    current.verifyOffer=(who,...args)=>{
      if (who==='b') {
        checks++;
        if (fault==='offer-format') throw Object.assign(Error('fixture render failed'),{kind:fault});
        replacement=core.join(ctx.root,{id:'b',chatId:id,role:'new run',harness:'editor:fake'});
      }
      return verify(who,...args);
    };
    return current;
  };
  const row=async()=>(await fresh.delivery(id)).messages.find(m=>m.id===first).recipients[0];
  try {
    await fresh.startChat(id);
    const live=fresh.agentRuntime(id,'b');
    await live.deliveryTask;
    for (let i=0;i<3;i++) await fresh.checkChat(fresh.chat(id),fresh.agent(fresh.chat(id),'b'),true);
    assert.equal(checks,1);
    assert.equal(live.session.turns,0);
    assert.equal((await row()).retry,undefined);
    assert.equal((await row()).reason,replacement?'stopped':'formatFailed');
    assert.equal(live.releasingDelivery,null);
    await fresh.stopChat(id);
    assert.equal((await row()).reason,'stopped');
    if (replacement) {
      assert.equal(ctx.state.participant('b').session.run,replacement.run);
      core.leave(ctx.root,{id:'b',chatId:id,run:replacement.run});
      replacement=null;
    }
    fresh.openLink=open;
    await fresh.startChat(id);
    await live.deliveryTask;
    assert.equal((await row()).reason,'rejected');
    assert.ok((await row()).retry?.key);
    assert.equal(live.session.turns,0);
  } finally {
    await fresh.close({stopAgents:true});
    if (replacement) core.leave(ctx.root,{id:'b',chatId:id,run:replacement.run});
  }
});

test('a temporary offer write error delays only pickup and then delivers once',async t=>{
  const {b,post,check,ctx,link,assigned,status}=await start(t);
  const pending=link.pending.bind(link);
  let writes=0;
  link.pending=async(who,...args)=>{
    if (who==='b' && ++writes===1) throw Object.assign(Error('locked'),{kind:'offer-write',code:'EBUSY'});
    return pending(who,...args);
  };
  const mail=post('temporary');
  await check();
  await check();
  assert.equal(writes,1);
  assert.deepEqual(assigned(),[]);
  await until(()=>ctx.state.participant('b').read[mail]);
  assert.deepEqual(assigned(),[mail]);
  assert.equal((await status(mail)).reason,'inline');
  assert.equal(b.pickupFailure,null);
});

test('required offer write failure pauses one recipient until an explicit fresh pickup',async t=>{
  const {m,id,b,ctx,post,check,link,assigned,api,chat}=await start(t);
  const prior=post('healthy');
  await check();
  await until(()=>ctx.state.participant('b').read[prior] && b.session.isIdle() && !b.deliveryTask);
  const pending=link.pending.bind(link);
  let writes=0;
  link.pending=async(who,...args)=>{
    if (who==='b') {
      writes++;
      throw Object.assign(Error('a private file name'),{kind:'offer-write',code:'EBUSY'});
    }
    return pending(who,...args);
  };
  const first=post('first');
  await check();
  await until(()=>writes>1 && !b.deliveryTask);
  const next=post('second');
  for(let i=0;i<3;i++) await check();
  assert.equal(writes,2);
  assert.deepEqual(assigned(),[prior]);
  const other=send(ctx,{me:'b',to:['a'],thread:'team',type:'note',body:'other mailbox'}).id;
  await m.checkChat(chat,m.agent(chat,'a'),true);
  await until(()=>ctx.state.participant('a').read[other]);
  assert.equal(m.health(id).fault,null);
  const notices=m.storage.journal(id,'b').read({}).events.filter(e=>e.data.code==='offer-write');
  assert.equal(notices.length,1);
  assert.deepEqual(notices[0].data.i18n.params,{agent:'b',code:'EBUSY'});
  const page=async()=> (await api('/../../delivery')).json();
  const data=await page(), row=mid=>data.messages.find(msg=>msg.id===mid).recipients[0];
  assert.equal(row(first).reason,'pickupFailed');
  assert.equal(row(next).reason,'pickupFailed');
  assert.equal(row(prior).reason,'inline');
  assert.equal(row(other).reason,'inline');
  assert.equal(data.pickupFailures.length,1);
  const [{agentId,code,retry}]=data.pickupFailures;
  assert.deepEqual([agentId,code],['b','EBUSY']);
  assert.equal(JSON.stringify(data).includes('a private file name'),false);
  link.pending=pending;
  read(ctx,{me:'b',id:first}).commit();
  assert.equal((await api('/../../delivery',{...retry,agentId:'a'})).status,409);
  assert.equal((await api('/../../delivery',retry)).status,202);
  assert.equal((await api('/../../delivery',retry)).status,409);
  await until(()=>ctx.state.participant('b').read[next]);
  assert.deepEqual(assigned(),[prior,next]);
  assert.equal((await page()).pickupFailures,undefined);
});

test('damaged refusal state pauses only the affected mailbox until repair and restart',async t=>{
  const {m,id,b,ctx,post,check,link,status}=await start(t);
  let writes=0;
  link.refused=async()=>{
    writes++;
    throw Object.assign(Error('fixture-corrupt'),{kind:'corrupt'});
  };
  b.session.sendTracked=async(text,files,options)=>{
    options.trace.attempt('turn');
    options.handoff(()=>{});
    return {status:'rejected',error:'refused'};
  };
  const first=post('refusal');
  await check();
  const second=post('second');
  await check();
  const row=await status(first);
  assert.equal(row.reason,'mailboxDamaged');
  assert.equal(row.retry,undefined);
  assert.equal((await status(second)).reason,'mailboxDamaged');
  const notices=m.storage.journal(id,'b').read({}).events.filter(e=>e.data.code==='mailbox-damaged');
  assert.equal(notices.length,1);
  assert.deepEqual(notices[0].data.i18n.params,{agent:'b',detail:'fixture-corrupt'});
  const other=send(ctx,{me:'b',to:['a'],thread:'team',type:'note',body:'other mailbox'}).id;
  const chat=m.chat(id);
  await m.checkChat(chat,m.agent(chat,'a'),true);
  await until(()=>ctx.state.participant('a').read[other]);
  assert.equal(writes,1);
  assert.equal(ctx.state.participant('b').read[first],undefined);
  await m.stopChat(id);
  await m.startChat(id);
  await b.deliveryTask;
  assert.ok((await status(first)).retry?.key);
  assert.equal(ctx.state.participant('b').read[first],undefined);
});

test('delivery HTTP keeps confirmed marks when a real active batch or a local participant is damaged',async t=>{
  const {m,id,b,ctx,chat,link,post,check,api}=await start(t);
  const before=post('already read by b');
  await check();
  await until(()=>!b.deliveryTask && b.state==='idle' && b.session.isIdle() && ctx.state.participant('b').read[before]);
  const refused=link.refused.bind(link);
  const saved=new Map();
  const damage=file=>{
    saved.set(file,readFileSync(file));
    writeFileSync(file,'{broken');
  };
  const restore=()=>{
    for (const [file,bytes] of saved) writeFileSync(file,bytes);
    saved.clear();
  };
  link.refused=async(agent,note,next)=>{
    damage(ctx.state.batchPath(agent,note.token));
    return refused(agent,note,next);
  };
  b.session.sendTracked=async(text,files,options)=>{
    options.trace.attempt('turn');
    options.handoff(()=>{});
    return {status:'rejected',error:'refused'};
  };
  const first=post('refusal');
  try {
    await check();
    await until(()=>b.releasingDelivery?.halted);
    const other=send(ctx,{me:'b',to:['a'],thread:'team',type:'note',body:'unaffected'}).id;
    await m.checkChat(chat,m.agent(chat,'a'),true);
    await until(()=>ctx.state.participant('a').read[other]);
    const page=async()=>{
      const res=await api('/../../delivery');
      assert.equal(res.status,200);
      const data=await res.json();
      const row=ref=>data.messages.find(m=>m.id===ref).recipients[0];
      assert.equal(row(other).status,'received');
      assert.equal(row(first).reason,'mailboxDamaged');
      assert.equal(row(first).retry,undefined);
      for (const file of saved.keys()) assert.equal(readFileSync(file,'utf8'),'{broken');
      return row(before);
    };
    assert.equal((await page()).status,'received');
    const proto=Object.getPrototypeOf(ctx.state);
    const {participant,activeBatches}=proto, reads=[], batches=[];
    try {
      proto.participant=function(local,...args) {
        reads.push(local);
        return participant.call(this,local,...args);
      };
      proto.activeBatches=function(local) {
        batches.push(local);
        return activeBatches.call(this,local);
      };
      const data=core.delivery(chat.store,{chatId:id});
      assert.equal(data.messages.find(m=>m.id===first).recipients[0].reason,'mailboxDamaged');
      assert.deepEqual(reads.sort(),['a','b']);
      assert.deepEqual(batches,['b']);
    } finally {
      proto.participant=participant;
      proto.activeBatches=activeBatches;
    }
    const [[file,original]]=saved;
    writeFileSync(file,JSON.stringify({...JSON.parse(original),ids:null}));
    const malformed=core.delivery(chat.store,{chatId:id});
    assert.equal(malformed.messages.find(m=>m.id===first).recipients[0].reason,'mailboxDamaged');
    restore();
    const statePath=ctx.state.participantPath('b');
    damage(statePath);
    assert.equal((await page()).status,'received');
    damage(statePath+'.checkpoint');
    assert.equal((await page()).reason,'mailboxDamaged');
  } finally { restore(); }
});

test('a refused prompt leaves the owner free to start new and none before a controlled retry',async t=>{
  const {m,id,b,chat,ctx,post,check,status,link}=await start(t);
  const send=b.session.sendTracked.bind(b.session);
  b.session.sendTracked=async(text,files,options)=>{
    options.trace.attempt('turn');
    options.handoff(()=>{});
    return {status:'rejected',error:'refused'};
  };
  const first=post('manual retry');
  await check();
  const {retry}=await status(first);
  b.session.sendTracked=send;
  const verify=link.verifyOffer.bind(link);
  let resume;
  link.verifyOffer=async(...args)=>{
    await new Promise(resolve=>{resume=resolve;});
    return verify(...args);
  };
  const checking=check();
  try {
    const row=await status(first);
    assert.equal(row.reason,'retryWaiting');
    assert.equal(row.retry,undefined);
    assert.throws(()=>m.retryDelivery(id,retry),{code:'conflict'});
  } finally { resume?.(); await checking; link.verifyOffer=verify; }
  assert.deepEqual((await status(first)).retry,retry);
  for (const mode of ['new','none']) {
    const {immediate,member,runId,boundary}=m.taskInputs.gate(chat,m.agent(chat,'b'),b);
    assert.equal(immediate,true);
    const request=randomUUID();
    const sent=await m.sendInput(id,'b',{text:'/hold',taskIntent:{version:1,id:request,member,runId,boundary,
      mode,...(mode==='new'&&{source:'button',title:'New'})}});
    assert.equal(sent.queued,false);
    await until(()=>b.turn);
    const waiting=await status(first);
    assert.equal(waiting.reason,'retryWaiting');
    assert.equal(waiting.retry,undefined);
    assert.throws(()=>m.retryDelivery(id,retry),{code:'conflict'});
    b.session.release();
    await until(()=>b.session.isIdle() && !b.turn && !b.deliveryTask);
    assert.equal(ctx.state.participant('b').read[first],undefined);
  }
  assert.deepEqual(m.retryDelivery(id,retry),{queued:true});
  await until(()=>ctx.state.participant('b').read[first]);
  assert.throws(()=>m.retryDelivery(id,retry),{code:'conflict'});
});

test('a previous refusal cannot release the next handed attempt with an unknown outcome',async t=>{
  const {m,id,b,ctx,post,check,status,options}=await start(t);
  let calls=0;
  b.session.sendTracked=async(text,files,options)=>{
    const attempt=options.trace.attempt('turn');
    options.handoff(()=>{});
    if (++calls===1) return {status:'rejected',error:'refused'};
    attempt.report('unknown',null);
    return {status:'unknown'};
  };
  const first=post('second attempt');
  await check();
  const {retry}=await status(first);
  m.retryDelivery(id,retry);
  await b.deliveryTask;
  const token=m.storage.journal(id,'b').dialogue.team[0].batch.token;
  const second=ctx.state.batch('b',token);
  assert.equal(second.handed,true);
  await m.close({stopAgents:true});
  const fresh=await openManager({...options,pollMs:60000});
  try {
    await fresh.startChat(id);
    await fresh.agentRuntime(id,'b').deliveryTask;
    const row=(await fresh.delivery(id)).messages.find(m=>m.id===first).recipients[0];
    assert.equal(row.reason,'unknown');
    assert.equal(row.retry.check,true);
    assert.throws(()=>fresh.retryDelivery(id,retry),{code:'conflict'});
    assert.deepEqual(ctx.state.batch('b',token),second);
    assert.equal(ctx.state.participant('b').read[first],undefined);
    assert.equal(fresh.storage.journal(id,'b').dialogue.team.length,1);
  } finally { await fresh.close({stopAgents:true}); }
});

test('a replaced refusal outside the page cannot be retried, manual read also releases the queue',async t=>{
  for (const replace of [false,true]) {
    const {m,id,b,ctx,post,check,assigned,status}=await start(t);
    const send=b.session.sendTracked.bind(b.session);
    b.session.sendTracked=async()=>({status:'rejected',error:'refused'});
    const first=post('first');
    await check();
    const stale=(await status(first)).retry;
    b.session.sendTracked=send;
    if (!replace) read(ctx,{me:'b',ref:first}).commit();
    const second=post('second',replace?{supersedes:first}:{});
    assert.ok(await status(first));
    if (replace) assert.throws(()=>m.retryDelivery(id,stale));
    else await check();
    await until(()=>ctx.state.participant('b').read[second]);
    assert.deepEqual(assigned(),[first,second]);
  }
});

test('inline pickup reuses the checked recipient until a participant file changes',async t=>{
  const {id,b,ctx,post,link}=await start(t);
  const first=post('first');
  const before=ctx.state.participantVersion('b');
  const note=await link.pending('b','idle',b.recipientRun);
  assert.ok(note.inline);
  assert.equal(ctx.state.participantVersion('b'),before);
  let inspected=0, sent=0;
  const proto=Object.getPrototypeOf(ctx.state), inspect=proto.inspectLocal;
  proto.inspectLocal=function(...args){inspected++;return inspect.apply(this,args);};
  try {
    link.handoff('b',note,()=>sent++);
    assert.equal(inspected,before ? 0 : 1);
    await link.delivered('b',note);
    const p=ctx.state.participant('b');
    assert.ok(p.read[first]);
    assert.equal(p.session.lastActive,p.read[first].at);
    const second=post('second');
    const next=await link.pending('b','idle',b.recipientRun);
    // A checkpoint-only change also invalidates the worker's observation.
    const checkpoint=ctx.state.participantPath('b')+'.checkpoint';
    ctx.state.writeJson(checkpoint,ctx.state.readJson(checkpoint));
    inspected=0;
    link.handoff('b',next,null,'validate');
    assert.equal(inspected,1);
    read(ctx,{me:'b',ref:second}).commit();
    assert.throws(()=>link.handoff('b',next,()=>sent++),{kind:'offer-changed'});
    assert.equal(sent,1);
  } finally { proto.inspectLocal=inspect; }
});

test('list pickup keeps the session live without rewriting marks and rechecks changes at handoff',async t=>{
  const {m,id,b,ctx,post,link}=await start(t);
  ctx.state.updateParticipant('b',p=>({...p,session:{...p.session,lastActive:new Date(0).toISOString()}}));
  post('first\n'+'x'.repeat(10000));
  const before=ctx.state.participantVersion('b');
  const note=await link.pending('b','idle',b.recipientRun);
  assert.equal(note.inline,false);
  assert.equal(ctx.state.participantVersion('b'),before);
  const proto=Object.getPrototypeOf(ctx.state), inspect=proto.inspectLocal;
  let inspected=0;
  proto.inspectLocal=function(...args){inspected++;return inspect.apply(this,args);};
  try {
    link.handoff('b',note,()=>{});
    assert.equal(inspected,before ? 0 : 1);
    assert.ok(Date.parse(ctx.state.participant('b').session.lastActive)>0);
    assert.throws(()=>join(ctx,{me:'b',session:'other'}),{kind:'occupied'});
    const second=post('second\n'+'y'.repeat(10000));
    const next=await link.pending('b','idle',b.recipientRun);
    const checkpoint=ctx.state.participantPath('b')+'.checkpoint';
    ctx.state.writeJson(checkpoint,ctx.state.readJson(checkpoint));
    inspected=0;
    link.handoff('b',next,null,'validate');
    assert.equal(inspected,1);
    read(ctx,{me:'b',ref:second}).commit();
    assert.throws(()=>link.handoff('b',next,()=>assert.fail()),{kind:'offer-changed'});
    const third=post('third\n'+'z'.repeat(10000));
    const last=await link.pending('b','idle',b.recipientRun);
    assert.equal(last.batch.offered[0].id,third);
    ctx.state.updateParticipant('b',p=>({...p,session:{...p.session,run:randomUUID(),lastActive:new Date(0).toISOString()}}));
    assert.equal(Date.parse(ctx.state.participant('b').session.lastActive),0);
    assert.throws(()=>link.handoff('b',last,()=>assert.fail()),{kind:'session-mismatch'});
  } finally { proto.inspectLocal=inspect; }
  await m.stopChat(id);
});

test('a list cannot borrow a newer check after a manual read or a registration change during pickup',async t=>{
  const {m,id,chat,ctx,post,link,b}=await start(t);
  const proto=Object.getPrototypeOf(ctx.state), save=proto.saveBatch;
  const pick=beforeSave=>{
    proto.saveBatch=function(...args){
      proto.saveBatch=save;
      beforeSave();
      return save.apply(this,args);
    };
    try { return core.pending(chat.store,{id:'b',context:true,boundary:'idle',chatId:id,run:b.recipientRun}).note; }
    finally { proto.saveBatch=save; }
  };
  const first=post('manual\n'+'a'.repeat(10000));
  const note=pick(()=>read(ctx,{me:'b',ref:first}).commit());
  assert.throws(()=>link.handoff('b',note,()=>assert.fail()),{kind:'offer-changed'});
  post('replacement\n'+'b'.repeat(10000));
  const replacement=randomUUID();
  assert.throws(()=>pick(()=>ctx.state.updateParticipant('b',p=>({...p,session:{
    ...p.session,run:replacement,lastActive:new Date(0).toISOString()
  }}))),{kind:'session-mismatch'});
  const session=ctx.state.participant('b').session;
  assert.equal(session.run,replacement);
  assert.equal(Date.parse(session.lastActive),0);
  await m.stopChat(id);
});

test('publication rejects two overlapping offers and handoff consumes one grant',async t=>{
  const {m,id,chat,ctx,post,link,b}=await start(t);
  post('shared');
  const args={id:'b',context:true,boundary:'idle',chatId:id,run:b.recipientRun};
  const proto=Object.getPrototypeOf(ctx.state), original=proto.saveBatch;
  let other;
  proto.saveBatch=function(batch){
    proto.saveBatch=original;
    other=core.pending(chat.store,args).note;
    return original.call(this,batch);
  };
  try { assert.throws(()=>core.pending(chat.store,args),{kind:'busy'}); }
  finally { proto.saveBatch=original; }
  let count=0;
  link.handoff('b',other,()=>count++);
  assert.throws(()=>link.handoff('b',other,()=>count++),{kind:'offer-changed'});
  const next=post('separate');
  const later=core.pending(chat.store,args).note;
  assert.deepEqual(later.batch.offered.map(x=>x.id),[next]);
  link.handoff('b',later,()=>count++);
  assert.equal(ctx.state.batch('b',other.token).state,'offered');
  assert.equal(count,2);
  await m.stopChat(id);
});

test('Editor backlog stays behind the first list until read, including after a reminder',async t=>{
  const {m,id,b,ctx,post,check,assigned}=await start(t);
  const ids=[1,2,3].map(i=>post('question '+i+'\n'+'x'.repeat(25000),{type:'question',needsReply:true}));
  const settle=async()=>{
    await check();
    await until(()=>b.session.isIdle()&&!b.deliveryTask);
  };
  await settle();
  await settle();
  assert.deepEqual(assigned(),[ids[0]]);
  const [first]=ctx.state.activeBatches('b');
  assert.equal(first.tail,2);
  ctx.state.writeJson(ctx.state.batchPath('b',first.token),{...first,announcedAt:new Date(0).toISOString()});
  await settle();
  await settle();
  assert.deepEqual(assigned(),[ids[0],ids[0]]);
  const reminder=ctx.state.batch('b',first.token);
  assert.deepEqual([reminder.announcements,reminder.tail],[2,2]);
  const result=read(ctx,{me:'b',token:first.token,unreadOnly:true});
  assert.equal(result.printed,1);
  result.commit();
  await settle();
  await settle();
  assert.deepEqual(assigned(),[ids[0],ids[0],ids[1]]);
  await m.stopChat(id);
});

test('Editor backlog admits fresh urgent mail and one new list when the tail grows',async t=>{
  const {m,id,chat,ctx,post,link,b}=await start(t);
  const pick=(boundary='idle')=>core.pending(chat.store,{id:'b',context:true,boundary,chatId:id,run:b.recipientRun}).note;
  const queued=[1,2,3].map(i=>post('waiting '+i+'\n'+'y'.repeat(25000)));
  const first=pick();
  link.handoff('b',first,()=>{});
  assert.equal(pick(),null);
  const urgent=post('urgent',{urgent:true}), control=pick('tool');
  assert.deepEqual(control.batch.offered.map(x=>x.id),[urgent]);
  link.handoff('b',control,()=>{});
  await link.delivered('b',control);
  assert.equal(pick(),null);
  const fresh=post('more\n'+'z'.repeat(25000));
  assert.equal(pick('tool'),null);
  const second=pick();
  assert.deepEqual(second.batch.offered.map(x=>x.id),[queued[1]]);
  link.handoff('b',second,()=>{});
  assert.equal(pick(),null);
  read(ctx,{me:'b',token:second.token,unreadOnly:true}).commit();
  const third=pick();
  assert.deepEqual(third.batch.offered.map(x=>x.id),[queued[2]]);
  assert.equal(ctx.state.participant('b').read[fresh],undefined);
  await m.stopChat(id);
});

test('Editor keeps ordinary mail behind the original idle list across an urgent tool delivery',async t=>{
  const {m,id,chat,b,ctx,post,check,assigned}=await start(t);
  const q=post('q'.repeat(25000));
  const first=post('a'.repeat(45000),{urgent:true}), second=post('b'.repeat(6000),{urgent:true});
  const settle=async()=>{
    await check();
    await until(()=>b.session.isIdle()&&!b.deliveryTask);
  };
  await settle();
  assert.deepEqual(assigned(),[first]);
  const [list]=ctx.state.activeBatches('b');
  const {member,runId,boundary}=m.taskInputs.gate(chat,m.agent(chat,'b'),b);
  await m.sendInput(id,'b',{text:'/hold',taskIntent:{
    version:1,id:randomUUID(),member,runId,boundary,mode:'new',source:'button',title:'fixture'
  }});
  await until(()=>b.session.held && b.turn);
  const fresh=post('urgent',{urgent:true});
  await settle();
  await settle();
  assert.deepEqual(assigned(),[first,second,fresh]);
  read(ctx,{me:'b',token:list.token,unreadOnly:true}).commit();
  await settle();
  await settle();
  assert.deepEqual(assigned(),[first,second,fresh,q]);
  await m.stopChat(id);
});

test('a mixed Editor list read by ID advances the journal without waiting for the first token',async t=>{
  const {m,id,b,ctx,post,check,assigned}=await start(t);
  const deliver=async()=>{
    await check();
    await until(()=>b.session.isIdle()&&!b.deliveryTask);
  };
  const [first,second,third]=[1,2,3].map(n=>post('Q'+n+'\n'+'x'.repeat(25000),{type:'question',needsReply:true}));
  await deliver();
  assert.deepEqual(assigned(),[first]);
  const urgent=post('now',{type:'question',needsReply:true,urgent:true});
  await deliver();
  assert.deepEqual(assigned(),[first,urgent,second]);
  for (const ref of [second,urgent]) read(ctx,{me:'b',ref,unreadOnly:true}).commit();
  await deliver();
  await deliver();
  assert.deepEqual(assigned(),[first,urgent,second,third]);
  await m.stopChat(id);
});

test('an urgent Editor list at a tool boundary leaves ordinary mail eligible at idle',async t=>{
  const {m,id,chat,ctx,post,link,b}=await start(t);
  const pick=boundary=>core.pending(chat.store,{id:'b',context:true,boundary,chatId:id,run:b.recipientRun}).note;
  const ordinary=post('normal'), urgent=post('urgent\n'+'x'.repeat(5000),{urgent:true});
  const first=pick('tool');
  assert.deepEqual(first.batch.listed,[urgent]);
  link.handoff('b',first,()=>{});
  const file=ctx.state.batchPath('b',first.token);
  ctx.state.writeJson(file,{...ctx.state.batch('b',first.token),announcedAt:new Date(0).toISOString()});
  const reminder=pick('tool');
  assert.equal(reminder.token,first.token);
  assert.deepEqual(reminder.batch.listed,[urgent]);
  link.handoff('b',reminder,()=>{});
  assert.equal(pick('tool'),null);
  assert.deepEqual(pick('idle').batch.offered.map(x=>x.id),[ordinary]);
  await m.stopChat(id);
});

test('a mixed Editor reminder waits for idle without delaying a new urgent message',async t=>{
  const {m,id,chat,ctx,post,link,b}=await start(t);
  const pick=boundary=>core.pending(chat.store,{id:'b',context:true,boundary,chatId:id,run:b.recipientRun}).note;
  const ordinary=post('normal\n'+'x'.repeat(5000)), urgent=post('urgent',{urgent:true});
  const first=pick('idle');
  assert.deepEqual(first.batch.listed,[urgent,ordinary]);
  link.handoff('b',first,()=>{});
  const file=ctx.state.batchPath('b',first.token);
  ctx.state.writeJson(file,{...ctx.state.batch('b',first.token),announcedAt:new Date(0).toISOString()});
  assert.equal(pick('tool'),null);
  assert.equal(ctx.state.batch('b',first.token).announcements,1);
  const fresh=post('urgent now',{urgent:true}), next=pick('tool');
  assert.deepEqual(next.batch.offered.map(m=>m.id),[fresh]);
  link.handoff('b',next,()=>{});
  await link.delivered('b',next);
  assert.equal(pick('tool'),null);
  const reminder=pick('idle');
  assert.equal(reminder.token,first.token);
  assert.equal(reminder.batch.reminder,1);
  assert.deepEqual(reminder.batch.listed,[urgent,ordinary]);
  await m.stopChat(id);
});

test('new mail never reannounces an outstanding Editor list, reminders retain their own tokens',async t=>{
  const {m,id,chat,ctx,post,link,b}=await start(t);
  const pick=()=>core.pending(chat.store,{id:'b',context:true,boundary:'idle',chatId:id,run:b.recipientRun}).note;
  const deliver=note=>link.handoff('b',note,()=>{});
  const age=note=>{
    const file=ctx.state.batchPath('b',note.token);
    ctx.state.writeJson(file,{...ctx.state.batch('b',note.token),announcedAt:new Date(0).toISOString()});
  };
  const first=post('first\n'+'x'.repeat(5000)), one=pick();
  assert.equal(one.inline,false);
  age(one);
  deliver(one);
  assert.equal(pick(),null);
  const second=post('second\n'+'y'.repeat(5000)), two=pick();
  assert.deepEqual(two.batch.offered.map(row=>row.id),[second]);
  deliver(two);
  assert.equal(pick(),null);
  age(one);
  age(two);
  const third=post('new'), fresh=pick();
  assert.equal(fresh.inline,true);
  assert.deepEqual(fresh.batch.offered.map(row=>row.id),[third]);
  deliver(fresh);
  await link.delivered('b',fresh);
  for (const original of [one,two]) {
    const reminder=pick();
    assert.equal(reminder.token,original.token);
    assert.equal(reminder.batch.reminder,1);
    deliver(reminder);
  }
  assert.equal(pick(),null);
  for (const [note,message] of [[one,first],[two,second]]) {
    assert.equal(ctx.state.participant('b').read[message],undefined);
    const result=read(ctx,{me:'b',token:note.token,unreadOnly:true});
    assert.equal(result.printed,1);
    result.commit();
    assert.ok(ctx.state.participant('b').read[message]);
  }
  assert.equal(pick(),null);
  await m.stopChat(id);
});

for (const list of [true,false]) test('partial manual read releases the rest of a '+(list?'list':'refused prompt'),async t=>{
  const {m,id,chat,ctx,post,link,b}=await start(t);
  const first=post(list?'x'.repeat(25000):'short'), second=post('second');
  const args={id:'b',context:true,boundary:'idle',chatId:id,run:b.recipientRun};
  const note=core.pending(chat.store,args).note;
  assert.equal(note.inline,!list);
  assert.equal(note.count,2);
  let count=0;
  link.handoff('b',note,()=>count++);
  if (!list) assert.ok(await link.refused('b',note));
  read(ctx,{me:'b',ref:first,unreadOnly:true}).commit();
  const third=post('third');
  const later=core.pending(chat.store,args).note;
  assert.deepEqual(later.batch.offered.map(x=>x.id).sort(),[second,third].sort());
  assert.equal(ctx.state.batch('b',note.token).state,'expired');
  assert.equal(read(ctx,{me:'b',token:note.token,unreadOnly:true}).printed,1);
  assert.throws(()=>link.handoff('b',note,()=>count++),{kind:'offer-changed'});
  assert.equal(count,1);
  await m.stopChat(id);
});

test('ordinary offer selected before an owner turn waits for idle',async t=>{
  const {m,id,b,link,post,check,assigned}=await start(t);
  const pending=link.pending.bind(link);
  link.pending=async(...args)=>{
    const note=await pending(...args);
    if (note) m.sendInput(id,'b',{text:'/hold'});
    return note;
  };
  const first=post('after owner');
  await check();
  assert.deepEqual(assigned(),[]);
  b.session.release();
  await until(()=>assigned().length);
  assert.deepEqual(assigned(),[first]);
});

test('a stale Manager cannot take mail or unregister a replacement with the same sid',async t=>{
  const {m,id,chat,ctx,post,check,assigned}=await start(t);
  const next=core.join(chat.store,{id:'b',role:'new',harness:'editor:fake',chatId:id});
  post('for new run');
  await check();
  await m.stopChat(id);
  assert.deepEqual(assigned(),[]);
  assert.equal(ctx.state.participant('b').session.run,next.run);
});

test('unresolved receipt keeps its check key until the outcome changes',async t=>{
  const {m,id,b,ctx,post,check,status}=await start(t);
  const first=post('first');
  const send=b.session.sendTracked.bind(b.session);
  let release;
  b.session.sendTracked=async(_text,_files,{trace,handoff})=>{
    const attempt=trace.attempt('turn');
    handoff(()=>{});
    attempt.report('unknown',null);
    return new Promise(resolve=>{ release=resolve; });
  };
  const transfer=check();
  await until(()=>release);
  try {
    const waiting=await status(first);
    assert.equal(waiting.waiting,true);
    assert.equal(waiting.retry,undefined);
  } finally { release({status:'unknown'}); }
  await transfer;
  const {retry}=await status(first);
  assert.equal(retry.check,true);
  b.session.sendTracked=send;
  const next=post('later');
  await check();
  await until(()=>ctx.state.participant('b').read[next]);
  assert.deepEqual((await status(first)).retry,retry);
  assert.deepEqual(m.retryDelivery(id,retry),{checking:true});
  await b.deliveryTask;
  assert.deepEqual((await status(first)).retry,retry);
});

test('a manual read unpins only fully read disputes and retires the old check action',async t=>{
  const {m,id,b,ctx,post,check,assigned,status}=await start(t);
  const send=b.session.sendTracked.bind(b.session);
  b.session.sendTracked=async(_text,_files,{trace,handoff})=>{
    const attempt=trace.attempt('turn');
    handoff(()=>{});
    attempt.report('unknown',null);
    return {status:'unknown'};
  };
  const first=post('one'), second=post('two');
  await check();
  const {retry}=await status(second);
  assert.equal(retry.check,true);
  b.session.sendTracked=send;
  read(ctx,{me:'b',ref:first}).commit();
  const next=post('independent');
  await check();
  await until(()=>ctx.state.participant('b').read[next]);
  assert.deepEqual((await status(second)).retry,retry);
  assert.equal(b.disputes.size,1);
  read(ctx,{me:'b',ref:second}).commit();
  const pages=await Promise.all([m.delivery(id,{limit:1}),m.delivery(id,{limit:1})]);
  for (const page of pages) assert.deepEqual(page.messages.map(m=>m.id),[next]);
  assert.equal(b.disputes.size,0);
  assert.throws(()=>m.retryDelivery(id,retry),{code:'conflict'});
  assert.deepEqual(assigned(),[first,second,next]);
});

test('an earlier unknown input survives two restarts and does not hold independent mail',async t=>{
  const {m,id,b,ctx,post,check,assigned,status}=await start(t);
  b.session.sendTracked=async(_text,_files,{trace,handoff})=>{
    const attempt=trace.attempt('turn');
    handoff(()=>{});
    attempt.report('unknown',null);
    return {status:'unknown'};
  };
  const first=post('first');
  await check();
  const {retry}=await status(first);
  assert.ok(retry.check);
  await m.stopChat(id);
  await m.startChat(id);
  const second=post('independent');
  await check();
  await until(()=>ctx.state.participant('b').read[second]);
  assert.equal(ctx.state.participant('b').read[first],undefined);
  assert.deepEqual((await status(first)).retry,retry);
  await m.stopChat(id);
  await m.startChat(id);
  await b.deliveryTask;
  assert.deepEqual((await status(first)).retry,retry);
  const input=m.storage.journal(id,'b').dialogue.team[0];
  const [runId,inputId]=JSON.parse(input.id);
  const link=m.chatRuntime(id).link, delivered=link.delivered.bind(link);
  let resume;
  link.delivered=async(...args)=>{
    await delivered(...args);
    await new Promise(resolve=>{resume=resolve;});
  };
  m.record(id,'b','input-status',{version:1,runId,inputId,status:'accepted',
    delivery:'turn',attemptId:input.history[0].attempt,turnKey:input.history[0].key});
  m.retryDelivery(id,retry);
  try {
    await until(()=>resume);
    assert.ok(ctx.state.participant('b').read[first]);
    assert.throws(()=>m.retryDelivery(id,retry),{code:'conflict'});
  } finally { resume?.(); await b.deliveryTask; }
  assert.deepEqual(assigned(),[first,second]);
  assert.throws(()=>m.retryDelivery(id,retry),{code:'conflict'});
});

test('unknown receipt is checked without resending the original text',async t=>{
  const {m,id,b,ctx,post,check,assigned,status}=await start(t);
  const send=b.session.sendTracked.bind(b.session);
  b.session.sendTracked=async(...args)=>{await send(...args); return {status:'unknown'};};
  const first=post('first');
  await check();
  const dispute=await status(first);
  assert.equal(dispute.reason,'unknown');
  b.session.sendTracked=send;
  const second=post('second');
  m.retryDelivery(id,dispute.retry);
  await until(()=>ctx.state.participant('b').read[second]);
  assert.deepEqual(assigned(),[first,second]);
});
