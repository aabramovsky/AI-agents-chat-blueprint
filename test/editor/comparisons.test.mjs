import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openManager } from '../../src/editor/manager.mjs';
import { Tasks } from '../../src/editor/tasks.mjs';
import { chatPaths } from '../../src/editor/layout.mjs';
import { randomUUID } from 'node:crypto';
import { readFileSync,writeFileSync,existsSync,unlinkSync,renameSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { setup } from './turn-fixture.mjs';
import { tariff, estimate, evidence } from '../../src/editor/comparison-cost.mjs';
import { calculate } from '../../src/editor/comparison-report.mjs';
import { Measurement } from '../../src/editor/measurement.mjs';

const base='/../../../../comparisons/', tasks='/../../tasks';
const rates=['2','4'].map((input,i)=>({id:String(i),model:'test/demo',harness:'opencode',unit:'USD',
  from:i?'2026-07-01':'2026-01-01',until:i?null:'2026-07-01',input,read:i?'1':'0.5',write:i?'6':'3',output:i?'8':'4'}));
const table={schema:1,version:'sample',rates}, date='2026-07-01', june=Date.parse(date)-1;
const u={input:1000,cached:300,output:200,reasoning:40};
function measurement(from=june,to=june) {
  return { version:1,source:'opencode',execution:'started',sent:from,observed:to,
    calls:[{model:'test/demo',usage:u,write:100,observed:to}] };
}
test('two dated prices, time bounds, independent evidence and untrusted legacy labels',()=>{
  const t=tariff(table);
  const run=(m,d)=>estimate(evidence('opencode',{measurement:m},{usage:u}),'opencode',t,d);
  assert.equal(run(measurement()).lines[0].amount,'0.00245');
  assert.equal(run(measurement(),date).lines[0].amount,'0.0049');
  assert.deepEqual(run(measurement(june,june+1)).reasons,['noTime']);
  assert.equal(run(measurement(june+1,june+10)).lines[0].amount,'0.0049');
  assert.equal(run(measurement(june,june+10),date).lines[0].amount,'0.0049');
  for (const id of ['codex','claude']) {
    const legacy=evidence(id,{model:'test/demo'},{usage:u});
    assert.equal(legacy.model,null);
    assert.deepEqual(estimate(legacy,id,t,date).reasons,['noModel']);
  }
  const old=evidence('opencode',{model:'test/demo'},{usage:u});
  assert.deepEqual(estimate(old,'opencode',t,date).reasons,['noSplit']);
  const same=tariff({...table,rates:rates.map(r=>({...r,write:r.input}))});
  assert.equal(estimate(old,'opencode',same,date).lines[0].amount,'0.0047');
  assert.throws(()=>tariff({...table,rates:[rates[0],{...rates[0],id:'X'}]}));
  assert.throws(()=>tariff({...table,rates:[{...rates[0],extra:1}]}));
});
test('separate cache classes, deduplicated calls, compression and truncation',()=>{
  const m=new Measurement('claude',june);
  const raw={input_tokens:600,cache_read_input_tokens:300,cache_creation_input_tokens:100,
    cache_creation:{ephemeral_5m_input_tokens:30,ephemeral_1h_input_tokens:70},output_tokens:200};
  m.claude({id:'a',usage:raw,model:'test/demo'},true);
  m.claude({id:'a',usage:raw,model:'test/demo'},true);
  m.compact(); m.compact();
  const result=m.finish({raw});
  assert.equal(result.calls.length,1);
  assert.equal(result.compactions.length,1);
  assert.deepEqual([result.write,result.five,result.hour],[100,30,70]);
  for(let i=0;i<300;i++) m.add(String(i),'model',u);
  assert.ok(m.finish().truncated);
});
function record(f,id,amount=1000) {
  const put=(type,data)=>f.manager.record(f.chat.id,id,type,data);
  put('turn-started',{turnId:'n',runId:'r',provider:'opencode'});
  put('text',{channel:'answer',done:true,text:'PRIVATE ANSWER'});
  put('turn-completed',{turnId:'n',runId:'r',outcome:'ok',model:'test/demo',usage:amount===1000?u:{input:amount,cached:0,output:0},
    measurement:amount===1000?measurement():undefined});
}
async function send(f,body) {
  const revision=(await f.json(tasks)).revision;
  const {previewId}=await f.json(tasks+'/preview',{revision,...body});
  return f.json(tasks+'/commit',{revision,previewId,operationId:randomUUID()});
}
async function assign(f,id,amount,decision) {
  record(f,id,amount);
  const row=(await f.json('/../'+id+'/token-usage?scope=all')).rows[0];
  const {snapshotId}=await f.json(f.turn(row.turnRef).replace('/turns/','/../'+id+'/turns/'));
  const {focus:taskId}=await send(f,{kind:'assign',snapshotId,title:'T',role:'implementer',stage:'work'});
  await send(f,{kind:'edit',taskId,parent:null,title:'T',category:'ui',complexity:'small',decision,closed:true});
  return taskId;
}
async function prepare(f,ids=[f.chat.id]) {
  const response=await f.api(base+'prepare',{chats:ids});
  assert.equal(response.status,202);
  const {jobId}=await response.json();
  for (let i=0;i<100;i++) {
    if ((await f.json(base+'jobs/'+jobId)).ready) return jobId;
    await pause(10);
  }
  assert.fail('timeout');
}
test('HTTP comparison, assessment on closed task, filters, immutable preview, dialogue, one export',async t=>{
  const f=await setup(t);
  const first=await assign(f,'a',1000,'accepted');
  await assign(f,'b',600,'cancelled');
  await assign(f,'a',300,'accepted');
  const assessment={familiarity:'new',reviewed:true,escalationsKnown:true,acceptedAt:'2020-01-01T00:00:00.000Z',
    observedUntil:'2020-02-01T00:00:00.000Z',events:[1,2].map(i=>({id:randomUUID(),type:'defect',key:null,
      severity:'major',at:'2020-01-0'+(i+1)+'T00:00:00.000Z'}))};
  await send(f,{kind:'assess',taskId:first,assessment});
  const jobId=await prepare(f);
  const result=await f.json(base+'calculate',{jobId,date,table,filters:{decision:'accepted'}});
  assert.deepEqual(result.summary.all.perAccepted.tokens,[2100,2]);
  assert.equal(result.summary.filtered.stats.tokens,1500);
  assert.deepEqual(result.summary.all.defects,[1,1]);
  assert.deepEqual(result.summary.all.distributions.tokens,{n:3,min:300,max:1200,median:600});
  const {calculationId,hash}=result, q='?jobId='+jobId+'&calculationId='+calculationId;
  const row=(await f.json(base+'turns'+q)).rows.find(r=>r.link.main.taskId===first);
  assert.equal(row.selected.lines[0].amount,'0.0049');
  assert.equal((await f.api(base+'turns'+q,null,await f.getCookie())).status,409);
  record(f,'a');
  const view=await f.json(base+'dialogue'+q+'&key='+row.key);
  assert.equal(view.events[0].text,'PRIVATE ANSWER');
  const save=()=>f.json(base+'save',{jobId,calculationId,hash});
  const [a,b]=await Promise.all([save(),save()]);
  assert.deepEqual(a,b);
  const bytes=readFileSync(a.file,'utf8');
  assert.ok(!bytes.includes('PRIVATE ANSWER'));
  assert.deepEqual(JSON.parse(bytes).summary,result.summary);
  await f.json(base+'calculate',{jobId,date,filters:{category:'other'}});
  assert.deepEqual(await save(),a);
  writeFileSync(a.file,bytes.replace('2100','2101'));
  assert.equal((await f.api(base+'save',{jobId,calculationId,hash})).status,409);
  await f.json(base+'jobs/'+jobId+'/cancel',{});
  assert.equal((await f.api(base+'tasks'+q)).status,409);
});

test('OpenCode exit after an observed step preserves only its fragment once, terminal beats exit',async t=>{
  const { OpenCodeSession }=await import('../../src/editor/providers/opencode-session.mjs');
  const f=await setup(t), m=f.manager, chat=m.chat(f.chat.id), agent={...m.agent(chat,'a'),provider:'opencode'};
  const live=m.agentRuntime(chat.id,'a');
  const first=()=>f.journal.read({tail:100}).events.filter(e=>e.type==='turn-completed').map(e=>e.data);
  for (const mode of ['lost','price','normal']) {
    const session=Object.assign(Object.create(OpenCodeSession.prototype),{
      id:'sesTest',selected:{model:{},ref:{}},input:new AbortController(),lifecycle:new AbortController(),
      idle:{changed(){}},unconfirmedPrompts:new Map(),approvals:new Set(),
      emit:(type,data)=>m.onDriver(chat,agent,session,type,data),
    });
    const before=first().length;
    Object.assign(live,{session,state:'idle',runId:randomUUID(),taskBoundary:0,receipts:new Map()});
    const send=(seq,type,data={})=>session.onEvent({type,data:{sessionID:session.id,...data},durable:{aggregateID:session.id,seq}});
    send(1,'session.execution.started');
    send(2,'session.step.started',{assistantMessageID:'abc',model:{providerID:'test',id:'demo'}});
    const step={assistantMessageID:'abc',cost:0.5,...(mode!=='price'&&{tokens:{input:4,output:1,reasoning:1,cache:{read:1,write:2}}})};
    send(3,'session.step.ended',step);
    send(3,'session.step.ended',step);
    m.onDriver(chat,agent,{},'exit',{code:1});
    if (mode==='normal') send(4,'session.execution.succeeded');
    await session.finishClose(false);
    await session.finishClose(false);
    const events=first();
    assert.equal(events.length,before+1);
    const end=events.at(-1);
    assert.equal(end.measurement.calls.length,1);
    const call=end.measurement.calls[0];
    assert.equal(call.cost.amount,0.5);
    assert.equal(call.usage?.input,mode==='price'?undefined:7);
    assert.equal(end.usage?.input,mode==='normal'?7:undefined);
    assert.equal(!!end.incomplete,mode!=='normal');
    assert.equal(end.outcome,mode==='normal'?'ok':'failed');
  }
  const jobId=await prepare(f);
  const result=await f.json(base+'calculate',{jobId,date,table});
  const s=result.summary.unassigned.stats;
  assert.equal(s.tokens,18);
  assert.equal(s.measured,1);
  assert.equal(s.fragments,1);
  assert.equal(s.cost.amounts[0].amount,'1.5');
});

test('cold segmented journal: preparation and dialogue do not create missing index, old dialogue stays fixed',async t=>{
  const f=await setup(t), m=f.manager;
  f.journal.partBytes=2000;
  const put=(type,data)=>f.record(type,{...data,runId:'r'});
  put('session',{state:'idle',origin:'new'});
  put('turn-started',{provider:'codex',turnId:'fail'});
  put('turn-completed',{turnId:'fail',outcome:'failed',measurement:{source:'codex',version:1,execution:'rejected',calls:[]}});
  put('turn-started',{provider:'codex',turnId:'real'});
  for (let i=0;i<204;i++) put('text',{text:'answer'+i,done:true,channel:'answer'});
  put('turn-completed',{turnId:'real',outcome:'ok',usage:u,
    measurement:{source:'codex',version:1,execution:'started',model:'A',calls:[]}});
  const path=f.journal.parts.paths.index;
  assert.ok(existsSync(path));
  const files=[f.journal.file,f.journal.activeFile,f.journal.parts.paths.chain];
  const bytes=files.map(file=>readFileSync(file));
  unlinkSync(path);
  m.storage.journals.clear();
  const writer=m.storage.journal;
  let calls=0;
  m.storage.journal=()=>{calls++;throw Error('writing during comparison');};
  try {
    const jobId=await prepare(f);
    const result=await f.json(base+'calculate',{jobId,date});
    const q='?jobId='+jobId+'&calculationId='+result.calculationId;
    const {rows}=await f.json(base+'turns'+q);
    assert.deepEqual(rows.map(r=>[r.number,r.mode]),[[1,'rejected'],[2,'new']]);
    assert.equal(result.summary.refused.length,1);
    const endpoint=base+'dialogue'+q+'&key='+rows[1].key;
    const view=await f.json(endpoint);
    assert.equal(view.events.length,200);
    assert.equal((await f.json(endpoint+'&cursor='+view.cursor)).events.length,4);
    assert.equal(calls,0);
    assert.equal(existsSync(path),false);
    assert.deepEqual(files.map(file=>readFileSync(file)),bytes);
    const edited=Buffer.from(bytes[0]); edited[edited.length-2]^=1;
    writeFileSync(files[0],edited);
    assert.equal((await f.api(endpoint)).status,409);
    assert.equal(calls,0);
    writeFileSync(files[0],bytes[0]);
  } finally { m.storage.journal=writer; }
});

test('team roles, outcome denominators, parallel time and exact subsets on the same turn',()=>{
  const task=(id,decision)=>({id,chatId:'c',children:[],decision});
  const turn=(key,root,role,model,extra={})=>({
    key,root,ref:{agentId:key,chatId:'c'},link:{main:{taskId:root,role,confirmed:true},mixed:key==='a'},
    attempts:[],provider:'codex',mode:'continued',info:{model,execution:'started',calls:[],total:null},
    metrics:{started:'2020-01-01T00:00:00Z',finished:'2020-01-01T00:10:00Z',duration:600000,usage:{...u}},...extra});
  const snapshot={tasks:[task('1','accepted'),task('2','cancelled'),task('3','changes')],turns:[
    turn('a','1','coordinator','A'), turn('b','1','implementer','B'),
    turn('c','2','implementer','B'),turn('d','3','coordinator','A'),
    turn('e','3','implementer','B'),turn('f','3','reviewer','C')]};
  const report=filters=>calculate(snapshot,{date,filters});
  const r=report({});
  assert.deepEqual(r.tasks.map(t=>t.team),['pair','solo','reviewTeam']);
  assert.deepEqual([r.tasks[0].stats.span,r.tasks[0].stats.duration],[600000,1200000]);
  assert.deepEqual(r.summary.all.perAccepted.tokens,[7200,1]);
  assert.equal(r.summary.all.stats.mixed,1);
  assert.equal(report({team:'solo'}).summary.all.perAccepted.tokens,null);
  assert.equal(report({model:'codex/B',role:'coordinator'}).summary.all.tasks,0);
  assert.equal(report({model:'codex/B'}).summary.contribution.tokens,3600);
  snapshot.turns[0].metrics.usage=null;
  assert.equal(report({}).summary.all.perAccepted.tokens,null);
  snapshot.turns[0].metrics.usage={input:Number.MAX_SAFE_INTEGER,cached:0,output:0};
  assert.ok(report({}).summary.all.stats.overflow.includes('tokens'));
});

test('an interval does not inherit the last Codex model, one step can still have a price',()=>{
  const t=tariff({...table,rates:rates.map(({write,...r})=>({...r,harness:'codex'}))});
  const m=new Measurement('codex',june,'started');
  m.codex({usage:u},'test/demo',4000);
  m.codex({usage:u,interval:true},'test/demo',4000);
  const end={measurement:m.finish({model:'test/demo'})};
  const info=evidence('codex',end,{usage:{input:2000,cached:600,output:400,reasoning:80}});
  assert.equal(info.model,null);
  assert.equal(info.calls[0].context,1000);
  assert.equal(info.calls[1].context,null);
  const result=estimate(info,'codex',t,date);
  assert.equal(result.lines[0].amount,'0.0047');
  assert.deepEqual(result.reasons,['noModel']);
  assert.equal(evidence('opencode',{measurement:{version:2},model:'test/demo'},{usage:u}).model,null);
});

test('review, fix, recheck, escalation and observation survive undo, restart and retirement',async t=>{
  const f=await setup(t);
  const taskId=await assign(f,'a',1000,'accepted');
  const event=(type,n,detail)=>({id:randomUUID(),type,key:null,at:'2020-01-0'+n+'T00:00:00.000Z',...detail});
  const review=event('review',1,{version:'1',outcome:'changes'});
  const fix=event('fix',2,{related:review.id});
  const assessment={familiarity:'familiar',reviewed:true,escalationsKnown:true,acceptedAt:event('',5).at,
    observedUntil:'2020-03-01T00:00:00.000Z',events:[review,fix,
      event('recheck',3,{related:fix.id,version:'2',outcome:'accepted'}),event('escalation',4)]};
  const revision=(await f.json(tasks)).revision;
  const preview=a=>f.api(tasks+'/preview',{kind:'assess',revision,taskId,assessment:a});
  assert.equal((await preview({...assessment,observedUntil:'9999-01-01T00:00:00.000Z'})).status,400);
  assert.equal((await preview({...assessment,events:[review,review]})).status,400);
  const {previewId}=await (await preview(assessment)).json();
  const req={revision,previewId,operationId:randomUUID()};
  const saved=await f.json(tasks+'/commit',req);
  const change=decision=>send(f,{kind:'edit',taskId,parent:null,title:'T',category:'ui',complexity:'small',decision,closed:true});
  const report=async()=> (await f.json(base+'calculate',{jobId:await prepare(f),date})).summary.all;
  const first=await report();
  assert.deepEqual([first.cycles,first.pending,first.reviewed],[1,0,1]);
  assert.deepEqual(first.withoutEscalation,[0,1]);
  assert.deepEqual(first.defects,[0,1]);
  const changed=await change('changes');
  await send(f,{kind:'undo',operationId:changed.operationId});
  assert.deepEqual((await report()).defects,[0,1]);
  await change('changes');
  await change('accepted');
  assert.deepEqual((await report()).defects,[0,0]);
  const accepted=await change('changes');
  await send(f,{kind:'undo',operationId:accepted.operationId});
  assert.deepEqual((await report()).defects,[0,0]);
  await f.manager.updateChat(f.chat.id,{agents:[{id:'b',name:'b',provider:'fake',model:'small'}]});
  const after=await report();
  assert.equal(after.stats.unavailable,1);
  assert.equal(after.stats.tokens,1200);
  await f.host.close();
  const m=await openManager(f.options);
  try {
    const service=new Tasks(m);
    const run=(route,body)=>service.request('after restart',f.chat.id,route,new URLSearchParams(),body);
    assert.deepEqual(run('commit',req),saved);
    const chat=m.chat(f.chat.id), project=m.project(chat.projectId);
    const bytes=readFileSync(chatPaths(chat.dir).tasksFile);
    assert.equal(JSON.parse(bytes).data.tasks[taskId].assessment.events.length,4);
    const removed=m.deleteChat(chat.id);
    assert.deepEqual(readFileSync(chatPaths(removed.path).tasksFile),bytes);
    const relative=path.relative(project.dir,removed.path);
    const archived=m.deleteProject(project.id);
    assert.deepEqual(readFileSync(chatPaths(path.join(archived.path,relative)).tasksFile),bytes);
  } finally { await m.close({stopAgents:true}); }
});

test('preparing a segmented history allows live input and SSE, cancellation and a repeat with no more input',
    {timeout:40000},async t=>{
  const {Journal}=await import('../../src/editor/journal.mjs');
  const f=await setup(t), {manager:m,chat,journal}=f;
  const other=await m.createChat({projectId:chat.projectId,name:'Active',
    agents:[{id:'b',name:'b',provider:'fake',model:'small'}]});
  journal.partBytes=384*1024;
  for (let i=0;i<105;i++) {
    f.record('turn-started',{turnId:String(i),provider:'fake'});
    f.record('text',{channel:'answer',text:'x'.repeat(16*1024),done:true});
    f.record('turn-completed',{turnId:String(i),usage:u,outcome:'ok'});
  }
  assert.ok(journal.number>=4);
  // Let pooled HTTP sockets see idle timeouts after the synchronous fsync fixture.
  await pause(80);
  m.storage.journals.delete(chat.id+'/a');
  await m.startChat(other.id);
  const original=Journal.reader, gate=Promise.withResolvers(), waiting=Promise.withResolvers();
  const abort=new AbortController();
  const timer=setTimeout(()=>{gate.resolve();abort.abort();},15000);
  let bytes=0;
  Journal.reader=async (file,opts,signal)=>{
    if (file===journal.file) {
      waiting.resolve();
      await gate.promise;
      signal.throwIfAborted();
      opts={...opts,onRead:(_,n)=>{bytes+=n;}};
    }
    return original(file,opts,signal);
  };
  try {
    const response=await fetch(f.host.origin+'/api/events?chat='+other.id,{
      headers:{cookie:await f.getCookie()},signal:abort.signal});
    const stream=response.body.getReader();
    t.diagnostic('SSE connected');
    const post=await f.api(base+'prepare',{chats:[chat.id]});
    const {jobId}=await post.json();
    await waiting.promise;
    assert.equal((await f.json(base+'jobs/'+jobId)).ready,false);
    m.sendInput(other.id,'b',{text:'live during comparison'});
    let events='';
    while(!events.split('\n').some(line=>line.includes('"agentId":"b"')&&line.includes('"type":"turn-completed"'))) {
      const {value,done}=await stream.read();
      assert.equal(done,false);
      events+=Buffer.from(value).toString();
    }
    assert.equal((await f.json(base+'jobs/'+jobId+'/cancel',{})).cancelled,true);
    gate.resolve();
    abort.abort();
    t.diagnostic('input and cancellation complete');
    const start=performance.now();
    const ready=await prepare(f);
    const result=await f.json(base+'calculate',{jobId:ready,date});
    t.diagnostic(JSON.stringify({parts:journal.number+1,readBytes:bytes,ms:Math.round(performance.now()-start)}));
    assert.equal(result.summary.unassigned.stats.tokens,105*1200);
    const query='?jobId='+ready+'&calculationId='+result.calculationId;
    assert.equal((await f.json(base+'turns'+query+'&offset=100')).rows.length,5);
    assert.equal((await f.api(base+'tasks'+query+'&extra=x')).status,400);
    assert.equal((await f.api(base+'calculate',{jobId:ready,date,filters:{other:'x'}})).status,400);
    assert.equal((await f.api(base+'jobs/'+jobId)).status,409);
    assert.ok(bytes>=105*16384);
    const live=m.storage.journal(other.id,'b').read({tail:100}).events;
    assert.equal(live.filter(e=>e.type==='input').length,1);
  } finally {
    clearTimeout(timer);gate.resolve();abort.abort();Journal.reader=original;
  }
});

test('independent windows, addressable image and immutable prices across rebuilding two equal-named chats',async t=>{
  const {Comparisons}=await import('../../src/editor/comparisons.mjs');
  const f=await setup(t);
  const m=f.manager, a=f.chat, j=f.journal;
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==','base64');
  const {id,name,mode,size,mime}=await m.attachments(a.id,'a').add({name:'input.png',bytes:png});
  j.partBytes=500;
  const input={runId:'r',inputId:'i',tracking:1,delivery:'turn',source:'owner'};
  f.record('input',{...input,text:'owner',attachments:[{id,name,mode,size,mime}]});
  f.record('turn-started',{turnKey:'k',provider:'opencode'});
  f.record('input-status',{...input,turnKey:'k',status:'accepted'});
  f.record('turn-completed',{turnKey:'k',outcome:'ok',usage:u,measurement:measurement()});
  const taskId=await assign(f,'a',1000,'accepted');
  const peer=await f.getCookie();
  const revision=(await f.json(tasks)).revision;
  const assessment={familiarity:'new',reviewed:false,escalationsKnown:false,acceptedAt:null,
    observedUntil:null,events:[]};
  const request={kind:'assess',taskId,revision,assessment};
  const next=await f.json(tasks+'/preview',request,peer);
  await send(f,{...request,assessment:{...assessment,familiarity:'mixed'}});
  assert.equal((await f.api(tasks+'/commit',{previewId:next.previewId,revision,operationId:randomUUID()},peer)).status,409);
  const project=m.saveProject({name:'P2',paths:m.project(a.projectId).paths});
  const chat=await m.createChat({name:a.name,projectId:project.id,agents:[{id:'a',name:'a',provider:'fake',model:'small'}]});
  record({...f,chat},'a');
  const chats=[a.id,chat.id];
  const jobId=await prepare(f,chats);
  const before=await f.json(base+'calculate',{jobId,date,table});
  assert.equal(before.turnCount,3);
  assert.equal(before.summary.all.stats.selected.amounts[0].amount,'0.0049');
  assert.equal(before.summary.unassigned.stats.historical.amounts[0].amount,'0.0049');
  await f.host.close();
  const index=j.parts.paths.index;
  assert.ok(existsSync(index));
  unlinkSync(index);
  const fresh=await openManager(f.options);
  const service=new Comparisons(fresh);
  try {
    const call=(route,body,query)=>service.request('new',route,new URLSearchParams(query),body);
    const {jobId:job}=await call('prepare',{chats});
    await service.jobs.get(job).running;
    const after=await call('calculate',{jobId:job,date,table});
    assert.deepEqual(after.summary,before.summary);
    const ref={jobId:job,calculationId:after.calculationId};
    const {rows}=await call('turns',null,ref);
    assert.notEqual(rows[0].key,rows[2].key);
    assert.equal(rows[0].historical.lines[0].amount,'0.00245');
    const image=await call('preview',null,{...ref,key:rows[0].key,inputSeq:1,attachmentId:id});
    assert.deepEqual(image.bytes,png);
    assert.equal(existsSync(index),false);
    service.jobs.get(job).expires=Date.now()-1;
    await assert.rejects(call('turns',null,ref),{code:'conflict'});
  } finally {service.close(); await fresh.close({stopAgents:true});}
});

test('an incomplete OpenCode aggregate keeps a verified step price without pricing the whole turn',()=>{
  const end={measurement:measurement(june+1,june+2),incomplete:true};
  end.measurement.partial=true;
  const info=evidence('opencode',end,{usage:u,incomplete:true});
  assert.equal(info.model,null);
  assert.equal(info.full,false);
  const rates=tariff(table);
  for (const at of [null,date]) {
    const price=estimate(info,'opencode',rates,at);
    assert.deepEqual(price.reasons,['partial']);
    assert.deepEqual(price.lines.map(l=>[l.ordinal,l.amount]),[[1,'0.0049']]);
  }
  const task={id:'t',chatId:'c',decision:'accepted',children:[]};
  const turn={key:'t1',root:'t',ref:{chatId:'c',agentId:'a'},attempts:[],provider:'opencode',info,
    metrics:{usage:u,incomplete:true}};
  const result=calculate({tasks:[task],turns:[turn]},{date,table}).summary.all;
  assert.equal(result.stats.tokens,1200);
  assert.deepEqual(result.stats.selected,{known:0,amounts:[{unit:'USD',amount:'0.0049'}]});
  assert.equal(result.perAccepted.selected,null);
});

test('cache read coverage does not change the independently measured elapsed time',()=>{
  const started='2020-06-01T00:00:00.000Z',finished='2020-06-01T00:00:01.000Z';
  const task={id:'t',chatId:'c',decision:'accepted',acceptance:{at:finished},children:[]};
  function turn(key,read) {
    const usage={input:600,cached:read??0,output:200,reasoning:null};
    const raw={input_tokens:600-(read??0),cache_creation_input_tokens:0,output_tokens:200,
      ...(read!=null && {cache_read_input_tokens:read})};
    const m=new Measurement('claude',june);
    m.claude({id:key,model:'test/demo',usage:raw},true);
    const metrics={usage,duration:1000,started,finished};
    return {key,ref:{chatId:'c',agentId:'a'},root:'t',provider:'claude',metrics,attempts:[],
      info:evidence('claude',{measurement:m.finish({raw})},metrics)};
  }
  const report=turns=>calculate({at:finished,tasks:[task],turns},{date}).summary.all;
  const unknown=turn('1'), zero=turn('2',0), known=turn('3',100);
  const {stats,distributions}=report([unknown]);
  assert.deepEqual([stats.cached,stats.cacheKnown,stats.cacheShare],[null,0,null]);
  assert.equal(distributions.tokens.n,0);
  for (const key of ['duration','span','elapsed']) assert.equal(distributions[key].median,1000);
  assert.equal(report([zero]).stats.cacheShare,0);
  assert.equal(evidence('claude',null,zero.metrics).total.read,null);
  assert.equal(evidence('claude',{},known.metrics).total.read,100);
  const mixed=report([unknown,zero,known]).stats;
  assert.deepEqual([mixed.cached,mixed.cacheKnown,mixed.cacheShare],[100,2,null]);
  assert.equal(report([zero,known]).stats.cacheShare,100/1200);
});

test('quality uses only the observation period elapsed at the snapshot, including its last instant',()=>{
  const task={id:'t',chatId:'c',decision:'accepted',acceptance:{at:'2020-06-01T00:00:00.000Z'},
    assessment:{observedUntil:'2020-06-20T00:00:00.000Z',events:[
      {type:'defect',at:'2020-06-10T00:00:00.000Z'},{type:'escalation',at:'2020-06-10T00:00:00.000Z'}]}};
  const result=(at,days=14)=>calculate({at,tasks:[task],turns:[]},{date,days}).summary.all;
  assert.deepEqual(result('2020-06-08T00:00:00.000Z').defects,[0,0]);
  assert.deepEqual(result('2020-06-08T00:00:00.000Z').withoutEscalation,[0,0]);
  assert.deepEqual(result('2020-06-08T00:00:00.000Z',7).defects,[0,1]);
  assert.deepEqual(result('2020-06-14T23:59:59.999Z').defects,[0,0]);
  assert.deepEqual(result('2020-06-15T00:00:00.000Z').defects,[1,1]);
});

test('a missing journal exposes only saved facts with and without a writer, changed bytes fail closed',async t=>{
  const f=await setup(t);
  await assign(f,'a',800,'accepted');
  const {manager:m,journal:j}=f, key=f.chat.id+'/a', saved=readFileSync(j.file);
  const writer=m.storage.journals.get(key);
  const old=await prepare(f);
  const before=await f.json(base+'calculate',{jobId:old,date});
  const q='?jobId='+old+'&calculationId='+before.calculationId;
  const [source]=(await f.json(base+'turns'+q)).rows;
  unlinkSync(j.file);
  try {
    assert.equal((await f.api(base+'dialogue'+q+'&key='+source.key)).status,409);
    for (const warm of [true,false]) {
      if (!warm) m.storage.journals.delete(key);
      const jobId=await prepare(f);
      const report=await f.json(base+'calculate',{jobId,date});
      assert.equal(report.summary.all.stats.unavailable,1);
      assert.equal(report.summary.all.stats.tokens,800);
      assert.equal(report.chats[0].journals[0].unavailable,true);
      const params='?jobId='+jobId+'&calculationId='+report.calculationId;
      const [row]=(await f.json(base+'turns'+params)).rows;
      assert.equal(row.available,false);
      assert.equal((await f.api(base+'dialogue'+params+'&key='+row.key)).status,409);
      assert.equal(existsSync(j.file),false);
      assert.equal(m.storage.journals.get(key),warm?writer:undefined);
    }
    // A writer opened during absence has no active handle. It cannot prove
    // a replacement file absent once that path exists again.
    const empty=m.storage.journal(f.chat.id,'a');
    assert.ok(!empty.active);
    writeFileSync(j.file,saved.toString().replace('PRIVATE ANSWER','REVISED ANSWER'));
    const pending=await f.api(base+'prepare',{chats:[f.chat.id]});
    await untilRejected(f,(await pending.json()).jobId);
    m.storage.journals.delete(key);
    for (const changed of [saved.toString().replace('PRIVATE ANSWER','REVISED ANSWER'),'{broken']) {
      assert.notEqual(changed,saved.toString());
      writeFileSync(j.file,changed);
      const {jobId}=await (await f.api(base+'prepare',{chats:[f.chat.id]})).json();
      await untilRejected(f,jobId);
    }
  } finally { writeFileSync(j.file,saved); }
});

async function untilRejected(f,jobId) {
  for (let i=0;i<100;i++) {
    const response=await f.api(base+'jobs/'+jobId);
    if (response.status===409) {
      await f.json(base+'jobs/'+jobId+'/cancel',{});
      return;
    }
    assert.equal(response.status,200);
    assert.equal((await response.json()).ready,false);
    await pause(10);
  }
  assert.fail('missing rejection');
}

test('an absent segmented journal yields saved facts only, any incomplete set remains a conflict',async t=>{
  const f=await setup(t), {journal,manager,chat}=f;
  journal.partBytes=1;
  await assign(f,'a',800,'accepted');
  assert.ok(journal.number>0);
  const {base:first,parts,chain,index}=journal.parts.paths;
  const files=[first,parts,chain,index], key=chat.id+'/a', cache=manager.storage.journals;
  assert.ok(files.every(file=>existsSync(file)));
  async function without(paths,check) {
    const held=[];
    try {
      for (const file of paths) {
        renameSync(file,file+'.held');
        held.push(file);
      }
      for (const warm of [true,false]) {
        if (warm) cache.set(key,journal);
        else cache.delete(key);
        await check();
        assert.equal(cache.get(key),warm?journal:undefined);
        assert.ok(paths.every(file=>!existsSync(file)));
      }
    } finally {
      for (const file of held.reverse()) renameSync(file+'.held',file);
    }
  }
  // A lone sidecar or directory is still evidence of an incomplete source.
  for (const paths of [[journal.activeFile],[first],[first,parts,chain],[first,index,chain],[first,index,parts]]) {
    await without(paths,async()=>{
      const req=await f.api(base+'prepare',{chats:[chat.id]});
      assert.equal(req.status,202);
      await untilRejected(f,(await req.json()).jobId);
    });
  }
  await without(files,async()=>{
    const jobId=await prepare(f);
    const report=await f.json(base+'calculate',{jobId,date});
    const {stats,tasks}=report.summary.all;
    assert.deepEqual([tasks,stats.tokens,stats.unavailable],[1,800,1]);
    assert.equal(report.chats[0].journals[0].unavailable,true);
    const query='?jobId='+jobId+'&calculationId='+report.calculationId;
    const [row]=(await f.json(base+'turns'+query)).rows;
    assert.equal(row.available,false);
    assert.equal((await f.api(base+'dialogue'+query+'&key='+row.key)).status,409);
    await f.json(base+'jobs/'+jobId+'/cancel',{});
  });
});
