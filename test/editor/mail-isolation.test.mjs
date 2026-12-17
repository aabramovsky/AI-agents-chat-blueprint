import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { Accounting } from '../../src/editor/accounting.mjs';
import { setup } from './turn-fixture.mjs';
import { openChat, send, reply } from '../../src/core/chat.mjs';
import { chatPaths } from '../../src/editor/layout.mjs';

async function until(fn) {
  for (let i=0;i<600;i++) {
    if (fn()) return;
    await pause(25);
  }
  assert.fail('delivery timed out');
}

for (const failure of ['disabled','blocked','damaged']) test('chat and explicit owner starts survive accounting '+failure,async t=>{
  const f = await setup(t);
  const m=f.manager, id=f.chat.id, chat=m.chat(id), files=chatPaths(chat.dir);
  if (failure==='disabled') m.accounting.close();
  if (failure==='damaged') {
    mkdirSync(files.tasksDir,{recursive:true});
    writeFileSync(files.tasksFile,'{bad');
  }
  const read=m.tasks.read;
  let reads=0;
  m.tasks.read=()=>{ reads++; throw Error('report should not be opened'); };
  await m.startChat(id);
  const a=m.agentRuntime(id,'a'), b=m.agentRuntime(id,'b');
  await until(()=>a.session?.isIdle() && b.session?.isIdle() && !a.deliveryTask);
  if (failure==='blocked') {
    // An unresponsive report never settles its first job.
    m.accounting.close();
    m.accounting.disabled=false;
    m.accounting.start=()=>{m.accounting.child={send(){},kill(){}};};
    m.accounting.queue(id);
    await until(()=>m.accounting.busy);
  }
  const ctx=openChat(chat.store);
  const submit=async mode=>{
    await until(()=>m.taskInputs.gate(chat,chat.agents[0],a).immediate);
    const {runId,member,boundary}=m.taskInputs.gate(chat,chat.agents[0],a);
    const taskIntent={id:randomUUID(),version:1,runId,member,boundary,mode,
      ...(mode==='new'&&{source:'button',title:'Sample'})};
    const spec={text:'test',taskIntent};
    const first=await f.json('/input',spec);
    assert.equal((await f.json('/input',spec)).inputId,first.inputId);
    await until(()=>a.session.isIdle());
    assert.equal((await f.json('/input-status?inputId='+taskIntent.id)).result.status,'accepted');
  };
  await submit('new');
  await submit('none');
  const options={me:'a',to:['b'],thread:'team',body:'job',task:'new',type:'question',needsReply:true};
  const work=send(ctx,options);
  assert.equal(send(ctx,{...options,id:work.id}).duplicate,true);
  const link=m.chatRuntime(id).link, handoff=link.handoff.bind(link);
  let collisions=0;
  link.handoff=(agent,note,enqueue)=>{
    if (agent==='b' && collisions<2) {
      collisions++;
      throw Object.assign(Error('writer is active'),{kind:'busy'});
    }
    return handoff(agent,note,enqueue);
  };
  m.tick(id);
  await until(()=>ctx.state.participant('b').read?.[work.id]);
  assert.equal(collisions,2);
  const answer=reply(ctx,{me:'b',ref:work.id,body:'done'});
  m.tick(id);
  await until(()=>ctx.state.participant('a').read?.[answer.id]);
  await until(()=>a.session.isIdle() && b.session.isIdle());
  assert.equal(a.session.turns,3);
  assert.equal(b.session.turns,1);
  assert.equal((await m.delivery(id)).messages.some(msg=>msg.id===answer.id),true);
  if (failure==='blocked') {
    const calc=m.accounting, stalled=calc.busy, rt=m.chatRuntime(id);
    let killed=0;
    calc.child.kill=()=>killed++;
    delete calc.start;
    calc.queue(id);
    calc.expire(stalled);
    calc.expire(stalled);
    assert.equal(killed,1);
    assert.notEqual(calc.busy,stalled);
    await until(()=>Object.keys(m.tasks.cached(chat)?.links ?? {}).length===3);
    assert.ok(rt.calculatedAt);
    assert.equal(a.session.turns,3);
    assert.equal(b.session.turns,1);
  }
  await m.stopChat(id);
  assert.equal(reads,0);
  m.tasks.read=read;
  assert.equal(m.chatRuntime(id).state,'stopped');
  if (failure==='damaged') {
    assert.equal(readFileSync(files.tasksFile,'utf8'),'{bad');
    assert.throws(()=>m.tasks.read(m.project(chat.projectId),chat),{code:'conflict'});
    return;
  }
  await m.teamLinks.refresh(chat,{final:true});
  m.progress.ensure(chat);
  const state=()=>m.tasks.read(m.project(chat.projectId),chat).data;
  const revision=state().revision;
  assert.equal(Object.keys(state().tasks).length,2);
  assert.equal(Object.keys(state().links).length,3);
  m.progress.ensure(chat);
  assert.equal(state().revision,revision);
  assert.equal(m.storage.journal(id,'a').dialogue.state.rows.length,3);
  assert.equal(m.storage.journal(id,'b').dialogue.state.rows.length,1);
});

test('two report windows share one background page while another chat accepts input',async t=>{
  const f = await setup(t);
  const m = f.manager, calc = m.accounting, report = m.chat(f.chat.id);
  const other = await m.createChat({name:'Neighbour',projectId:report.projectId,
    agents:[{id:'a',name:'A',provider:'fake',model:'small'}]});
  await m.startChat(other.id);
  const live = m.agentRuntime(other.id,'a');
  await until(()=>live.session?.isIdle() && !live.deliveryTask);
  const read = m.tasks.read, ensure = m.progress.ensure, retained = m.progress.retained;
  const fail = ()=>assert.fail('report read in the Manager');
  const finish = calc.finish.bind(calc);
  let release, calls=0;
  calc.finish = result=>{
    if (!calc.busy?.page) return finish(result);
    calls++;
    release = ()=>finish(result);
  };
  m.tasks.read = m.progress.ensure = m.progress.retained = fail;
  try {
    const first = f.json('/../../tasks');
    await until(()=>release);
    const second = calc.page(report,{});
    assert.equal(calc.pages.size,1);
    m.sendInput(other.id,'a',{text:'independent'});
    await until(()=>live.session.turns===1 && live.session.isIdle());
    assert.equal(calc.busy.id,report.id);
    release();
    release = null;
    const [a,b] = await Promise.all([first,second]);
    assert.deepEqual(a,b);
    assert.ok(Date.parse(a.calculatedAt));
    assert.equal(a.count,0);
    assert.equal(calls,1);
  } finally {
    calc.finish=finish;
    release?.();
    m.tasks.read=read;
    m.progress.ensure=ensure;
    m.progress.retained=retained;
  }
});

test('report message reads one checked body and rejects changes during the read',async t=>{
  const f=await setup(t);
  const m=f.manager, chat=m.chat(f.chat.id), rt=m.chatRuntime(chat.id);
  await m.startChat(chat.id);
  const ctx=openChat(chat.store);
  const msg=send(ctx,{me:'a',to:['b'],thread:'team',body:'single body',task:'new'});
  m.tick(chat.id);
  await until(()=>ctx.state.participant('b').read?.[msg.id]);
  await m.stopChat(chat.id);
  const {revision}=await f.json('/../../tasks');
  const endpoint='/../../tasks?messageId='+encodeURIComponent(msg.id)+'&revision='+revision;
  const read=m.tasks.read, ensure=m.progress.ensure, page=m.accounting.page;
  const worker=m.worker, call=worker.call.bind(worker);
  const calls=[];
  let release;
  let rebuilds=0;
  const fail=()=>{ rebuilds++; assert.fail('unexpected report calculation'); };
  try {
    m.tasks.read=m.progress.ensure=fail;
    // Direct cold requests may recover from the separate reader.
    delete rt.readyReport;
    rt.link=null;
    const readme=chat.store+'/README.md';
    writeFileSync(readme,'Unchanged on read');
    worker.call=(op,...args)=>{
      assert.notEqual(op,'open');
      return call(op,...args);
    };
    assert.equal((await f.json(endpoint)).body,'single body\n');
    assert.equal(readFileSync(readme,'utf8'),'Unchanged on read');
    assert.equal(rt.link,null);
    m.accounting.page=fail;
    worker.call=async(op,root,args)=>{
      if (op==='teamBody') {
        calls.push(args);
        if (calls.length===2) await new Promise(resolve=>{release=resolve;});
      }
      return call(op,root,args);
    };
    assert.equal((await f.json(endpoint)).body,'single body\n');
    assert.deepEqual(calls,[{chatId:chat.id,id:msg.id,sha:m.tasks.cached(chat).team.messages[msg.id].sha}]);
    assert.equal((await f.api(endpoint+'0')).status,409);
    assert.equal((await f.api(endpoint+'&messageId=x')).status,400);
    const pending=f.api(endpoint);
    await until(()=>release);
    const at=chatPaths(chat.dir);
    assert.equal(m.tasks.version(chat),null);
    mkdirSync(at.tasksDir);
    writeFileSync(at.tasksFile,'changed');
    release();
    assert.equal((await pending).status,409);
    assert.equal(calls.length,2);
    assert.equal(rebuilds,0);
  } finally {
    release?.();
    worker.call=call;
    m.tasks.read=read;
    m.progress.ensure=ensure;
    m.accounting.page=page;
  }
});

test('a stale report page keeps the cached projections of both chats',async t=>{
  const f=await setup(t);
  const m=f.manager, a=m.chat(f.chat.id);
  const b=m.chat((await m.createChat({name:'Second',projectId:a.projectId,
    agents:[{id:'a',name:'A',provider:'fake',model:'small'}]})).id);
  for (const chat of [a,b]) {
    await m.startChat(chat.id);
    const live=m.agentRuntime(chat.id,'a'), agent=m.agent(chat,'a');
    await until(()=>m.taskInputs.gate(chat,agent,live).immediate);
    const {runId,member,boundary}=m.taskInputs.gate(chat,agent,live);
    await m.sendInput(chat.id,'a',{text:'first',taskIntent:{id:randomUUID(),version:1,mode:'new',
      runId,member,boundary,source:'button',title:chat.name}});
    await until(()=>live.session.isIdle());
    await m.stopChat(chat.id);
    assert.equal((await m.accounting.page(chat,{})).count,1);
    assert.ok(m.tasks.derived.has(chat.projectId+'/'+chat.id));
  }
  const child=m.accounting.child, send=child.send.bind(child);
  let copies=0;
  child.send=(job,...rest)=>{
    if (job.projection) copies++;
    return send(job,...rest);
  };
  assert.equal((await f.api('/../../tasks?revision=0&offset=1')).status,409);
  assert.equal((await f.api('/../../tasks?revision=999&offset=1')).status,409);
  for (const chat of [b,a]) assert.equal((await m.accounting.page(chat,{})).count,1);
  assert.equal(copies,0);
  assert.equal(m.accounting.child,child);
  assert.equal(m.progress.failures.has(a.id),false);
});

test('replacement reader keeps separately observed start and finish revisions',async t=>{
  const f=await setup(t);
  const m=f.manager, chat=m.chat(f.chat.id);
  await m.startChat(chat.id);
  const live=m.agentRuntime(chat.id,'a'), agent=m.agent(chat,'a');
  await until(()=>m.taskInputs.gate(chat,agent,live).immediate);
  const {member,runId,boundary}=m.taskInputs.gate(chat,agent,live);
  await m.sendInput(chat.id,'a',{text:'/hold',taskIntent:{version:1,id:randomUUID(),member,runId,boundary,
    mode:'new',source:'button',title:'A'}});
  await until(()=>live.turn);
  const start=await m.accounting.page(chat,{});
  live.session.release();
  await until(()=>live.session.isIdle());
  const finish=await m.accounting.page(chat,{});
  assert.ok(finish.revision>start.revision);
  assert.equal(finish.count,1);
  m.accounting.close();
  m.accounting=new Accounting(m);
  const after=await m.accounting.page(chat,{});
  assert.equal(after.revision,finish.revision);
  assert.equal(after.count,1);
  assert.equal(live.session.turns,1);
});

test('a lost reader gets one replacement after Stop without a tick or a new event', async t=>{
  const rt={state:'running',link:{}}, chat={id:'c',agents:[]};
  const calc=new Accounting({runtime:new Map([['c',rt]]),chat:()=>chat,
    storage:{rootId:'root'},progress:{failures:new Set()}});
  t.after(()=>calc.close());
  let sent=0, killed=0;
  calc.start=()=>{ calc.child={send(){sent++;},kill(){killed++;}}; };
  calc.queue('c');
  await until(()=>calc.busy);
  rt.state='stopped';
  const initial=calc.busy;
  assert.equal(calc.dirty.size,0);
  calc.expire(initial);
  assert.equal(sent,2);
  assert.equal(killed,1);
  calc.expire(initial);
  assert.equal(killed,1);
  calc.expire(calc.busy);
  assert.equal(sent,2);
  assert.equal(calc.busy,null);
  assert.equal(calc.dirty.size,0);
});
