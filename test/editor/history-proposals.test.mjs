import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readFileSync, existsSync, unlinkSync, readdirSync, writeFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { setup } from './turn-fixture.mjs';
import { openManager } from '../../src/editor/manager.mjs';
import { HistoryProposals } from '../../src/editor/history-proposals.mjs';
import { digest } from '../../src/editor/turn-history.mjs';
import { decode, excerpt } from '../../src/editor/history-format.mjs';
import { send,openChat } from '../../src/core/chat.mjs';
import { acquireOwnedLock } from '../../src/core/owned-lock.mjs';

const base = '/../../history-proposals/';
const encoded = v => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64');
const file = p => JSON.parse(Buffer.from(p.source,'base64'));
const options = {owner:true,answers:true,team:true};
const pick = ({key,number}) => ({key,number});
const group = (title,...turns) => ({title,turns,reason:'reason',uncertain:[]});
const answer = (p,groups,unassigned=[]) => ({source:p.source,answer:encoded({version:1,batch:p.batch,groups,unassigned,cost:99999})});
async function job(f,route,body,status=200) {
  const r = await f.api(base+route,body), v = await r.json();
  assert.equal(r.status,202,JSON.stringify(v));
  for (let i=0;i<500;i++) {
    const res = await f.api(base+'jobs/'+v.jobId), result = await res.json();
    if (result.state === 'running') { await pause(10);continue; }
    assert.equal(res.status,status,JSON.stringify(result).slice(0,400));
    return result;
  }
  assert.fail('job timeout');
}
async function list(f,id='a') { return f.json(base+'turns?agentId='+id); }
async function prepare(f,ids=['a']) {
  const pages = await Promise.all(ids.map(id => list(f,id)));
  return job(f,'prepare',{revision:pages[0].revision,picks:pages.flatMap(p => p.rows.map(pick)),options});
}
function turn(f,id='a',n=10) {
  const record = (type,data) => f.manager.record(f.chat.id,id,type,data);
  record('input',{source:'owner',delivery:'turn',text:'question\n~~~js\nHIDDEN\n~~~',attachments:[{name:'SECRET'}]});
  record('turn-started',{turnId:'t'+n});
  record('tool',{itemId:'x',status:'running',output:'SECRET'});
  record('tool',{itemId:'x',status:'done',output:'SECRET'});
  record('text',{channel:'answer',itemId:'x',text:'SECRET'});
  record('text',{channel:'answer',itemId:'x',text:'answer '+n});
  record('turn-completed',{outcome:'ok',model:'actual',...(n && {usage:{input:n,cached:0,output:1}})});
}
function edit(c,i,turns,extra={}) {
  const g = c.groups[i];
  return {groupKey:g.groupKey, ...(g.prior ? {taskId:g.prior.taskId} : {title:g.title}),turns,confirm:[],...extra};
}
const preview = (f,c,decisions,analysis=[]) => job(f,'preview',{compareId:c.compareId,revision:c.revision,decisions,analysis});
const command = p => ({previewId:p.previewId,operationId:randomUUID(),revision:p.revision});
const submit = (f,p) => f.json(base+'commit',command(p));

test('cold reader omits tools, fenced blocks and attachment metadata, no index writes, saves exact bytes once',async t => {
  const f = await setup(t);
  f.journal.partBytes = 1;
  turn(f); turn(f,'b',0);
  const {storage} = f.manager;
  const dir = path.dirname(f.journal.file);
  const index = readdirSync(dir).find(s => s.endsWith('.idx'));
  assert.ok(index);
  unlinkSync(path.join(dir,index));
  storage.journals.clear();
  const before = readdirSync(dir,{recursive:true});
  const p = await prepare(f,['a','b']), value = file(p);
  assert.equal(storage.journals.size,0);
  assert.deepEqual(readdirSync(dir,{recursive:true}),before);
  assert.equal(value.turns.length,2);
  assert.deepEqual(value.turns[0].models,['actual']);
  assert.equal(value.turns[0].tools,1);
  assert.equal(value.turns[0].owner[0].link,'approximate');
  assert.equal(value.turns[0].owner[0].text,'question');
  assert.doesNotMatch(JSON.stringify(value),/HIDDEN|SECRET/);
  assert.equal(existsSync(path.join(f.home,'exports')),false);
  const save = {jobId:p.jobId,batch:p.batch};
  const [a,b] = await Promise.all([1,2].map(()=>f.json(base+'save',save)));
  assert.deepEqual(a,b);
  assert.equal(readFileSync(a.file).toString('base64'),p.source);
  assert.equal(storage.journals.size,0);
});

test('partial proposal across agents, analysis, confirmed repeats after restart and undo',async t => {
  const f = await setup(t);
  turn(f);turn(f,'b',20);
  const p = await prepare(f,['a','b']);
  const request = answer(p,[group('A','t1'),group('B','t2')]);
  turn(f,'a',40);
  const analysis = pick((await list(f)).rows[0]);
  const a = await job(f,'compare',request);
  const first = await preview(f,a,[edit(a,0,['t1'])],[analysis]);
  assert.equal(first.analysis.summary.total,41);
  const body = command(first);
  const result = await f.json(base+'commit',body);
  assert.equal(result.revision,1);
  const {m,call,run} = await reopen(t,f);
  assert.deepEqual(await call('commit',body),result);
  await assert.rejects(call('commit',{...body,previewId:randomUUID()}));
  const c = await run('compare',request);
  assert.equal(c.groups[0].prior.taskId,result.taskIds[0]);
  const second = await run('preview',{compareId:c.compareId,revision:c.revision,decisions:[edit(c,0,['t1']),edit(c,1,['t2'])]});
  assert.equal(second.created,1);
  const done = await call('commit',command(second));
  const raw = m.chat(f.chat.id), read = () => m.tasks.read(m.project(raw.projectId),raw).data;
  assert.equal(Object.keys(read().tasks).length,2);
  assert.deepEqual(Object.values(read().facts).map(v => v.ref.agentId).sort(),['a','b']);
  assert.equal(Object.values(read().facts).reduce((s,v)=>s+v.metrics.usage.total,0),32);
  assert.equal(read().history[0].analysis.summary.total,41);
  assert.equal(done.revision,2);
  const { Comparisons } = await import('../../src/editor/comparisons.mjs');
  const reports = new Comparisons(m);
  try {
    const {jobId} = await reports.request('owner','prepare',new URLSearchParams(),{chats:[raw.id]});
    await reports.jobs.get(jobId).running;
    const {summary} = await reports.request('owner','calculate',new URLSearchParams(),{jobId,date:'2026-07-01'});
    assert.equal(summary.analysis.stats.tokens,41);
    assert.equal(summary.analysis.keys.length,1);
    assert.equal(summary.unassigned.stats.turns,0);
    assert.equal(summary.all.stats.tokens,32);
  } finally { reports.close(); }
  const { Tasks } = await import('../../src/editor/tasks.mjs');
  const service = new Tasks(m);
  const task = (route,b) => service.request('owner',raw.id,route,new URLSearchParams(),b);
  task('commit',command(task('preview',{revision:2,kind:'undo',operationId:done.operationId})));
  assert.equal(Object.keys(read().tasks).length,1);
  assert.equal(Object.keys(read().links).length,1);
  assert.deepEqual(await call('commit',body),result);
  assert.equal((await run('compare',request)).groups[1].prior,undefined);
});

test('strict files and source reconstruction, unsafe decisions cannot write anything',async t => {
  const f = await setup(t);
  turn(f);
  const p = await prepare(f);
  const g = group('<img onerror=x>','t1');
  for (const a of [answer(p,[]),answer(p,[g,g]),answer(p,[{...g,path:'x'}]),answer(p,[g],['t1']),
      answer(p,[{...g,uncertain:['t2']}]),{source:p.source,answer:'/w=='},
      {source:p.source,answer:encoded('{"batch":"x","\\u0062atch":1}')}]) {
    assert.equal((await f.api(base+'compare',a)).status,400);
  }
  const v = file(p);
  delete v.batch;
  v.turns[0].lastAnswer.text = 'modified';
  const other = { ...v,batch:digest(v) };
  await job(f,'compare',answer({source:encoded(other),batch:other.batch},[g]),409);
  const c = await job(f,'compare',answer(p,[{...g,uncertain:['t1']}]));
  await job(f,'preview',{compareId:c.compareId,revision:c.revision,decisions:[edit(c,0,['t1'])]},409);
  assert.equal((await list(f)).revision,0);
  assert.throws(()=>decode(encoded('{"x":0,"\\u0078":1}'),100));
  assert.equal(excerpt('line\n> ~~~\nsecret').text,'line');
  assert.equal(Array.from(excerpt('😀'.repeat(2001)).text).length,2000);
});

test('delivered team source uses read-only Git, both publication paths reject a held State lock', async t => {
  const f = await setup(t), m = f.manager, chat = m.chat(f.chat.id);
  await m.startChat(chat.id);
  const ctx = openChat(chat.store);
  send(ctx,{me:'a',to:['b'],type:'question',thread:'test',body:'reviewed text'});
  const data = () => m.tasks.read(m.project(chat.projectId),chat).data;
  for (let i=0;i<200 && !Object.keys(data().team?.turns ?? {}).length;i++) await pause(30);
  assert.ok(Object.keys(data().team?.turns ?? {}).length);
  await m.stopChat(chat.id);
  const p = await prepare(f,['b']);
  assert.equal(file(p).messages[0].text,'reviewed text\n');
  const c = await job(f,'compare',answer(p,[group('team',...file(p).turns.map(t=>t.id))]));
  const plan = await preview(f,c,[edit(c,0,c.groups[0].turns)]);
  const held = acquireOwnedLock(path.join(chat.store,'.local','state','lock.d'),{waitMs:0,busy:()=>Error('busy')});
  const params = {jobId:p.jobId,batch:p.batch};
  const before = data().revision;
  try {
    assert.equal((await f.api(base+'save',params)).status,409);
    assert.equal((await f.api(base+'commit',command(plan))).status,409);
    assert.equal(data().revision,before);
  } finally { held.release(); }
  assert.ok((await f.json(base+'save',params)).file);
  assert.equal((await submit(f,plan)).revision,before+1);
});

test('subtasks total only unique local measurements, manual exclusions require explicit consent',async t=>{
  const f=await setup(t);
  for (const n of [9,19,29,39]) turn(f,n===19?'b':'a',n);
  const p=await prepare(f,['a','b']);
  const child=group('child','t2');
  const input=answer(p,[{...group('main','t1','t3'),uncertain:['t3'],children:[child],totals:{total:9999}}],['t4']);
  const c=await job(f,'compare',input);
  const plan=await preview(f,c,[edit(c,0,['t1','t3'],{confirm:['t3']}),edit(c,1,['t2'])]);
  assert.equal(plan.summary.total,60);
  assert.deepEqual(plan.totals.map(r=>r.after.total),[60,20]);
  const result=await submit(f,plan), task=result.taskIds[0];
  const root='/../../tasks';
  const view=await f.json(root+'?taskId='+task);
  assert.equal(view.own.total,40);
  assert.equal(view.summary.total,60);
  const k=view.rows.find(r=>r.number===1).key;
  const delta=await f.json(root+'/preview',{revision:1,kind:'exclude',from:task,keys:[k]});
  await f.json(root+'/commit',command(delta));
  const again=await job(f,'compare',input);
  assert.equal(again.rows[0].excluded,true);
  assert.deepEqual(again.groups[0].prior.turns,['t3']);
  const bad={compareId:again.compareId,revision:2,decisions:[edit(again,0,['t1'])]};
  await job(f,'preview',bad,409);
  const corrected=await preview(f,again,[edit(again,0,['t1'],{confirm:['t1']})]);
  assert.equal(corrected.created,0);
  assert.equal((await submit(f,corrected)).revision,3);
  assert.equal((await f.api(root+'/preview',{...bad,revision:3,kind:'historyProposal'})).status,400);
  const last=await job(f,'compare',input);
  const unchanged=await preview(f,last,[edit(last,0,['t1'])]);
  const same=await submit(f,unchanged);
  assert.equal(same.revision,3);
  assert.equal((await f.json(root)).undo.kind,'historyProposal');
});

test('turns and cancellation stay read-only in a cold chat, 100-row cursor, UTF-8 size limits and active appends',async t=>{
  const f=await setup(t);
  const j=f.journal, m=f.manager;
  j.partBytes=100000;
  for(let i=0;i<125;i++){
    f.record('turn-started',{turnId:'id'+i});
    f.record('text',{channel:'answer',text:'sample'.repeat(180)});
    f.record('turn-completed',{outcome:'ok'});
  }
  const idx=j.parts.paths.index;
  writeFileSync(idx,'bad index');
  m.storage.journals.clear();
  let bytes=0;
  m.storage.journalOptions={onRead:(_,size)=>{bytes+=size;}};
  for(const stage of ['first','repeat']){
    const start=performance.now();
    const p=await list(f);
    console.log(stage,'ms',Math.round(performance.now()-start),'journal bytes',bytes);
    bytes=0;
    assert.equal(p.next,26);
    assert.equal((await f.json(base+'turns?agentId=a&before=26')).rows.length,25);
    bytes=0;
  }
  const page=await list(f), spec={revision:0,options,picks:page.rows.map(pick)};
  const id=(await (await f.api(base+'prepare',spec)).json()).jobId;
  assert.equal((await f.api(base+'jobs/'+id,undefined,await f.getCookie())).status,409);
  assert.equal((await f.json(base+'jobs/'+id+'/cancel',{})).cancelled,true);
  assert.equal((await f.api(base+'jobs/'+id)).status,409);
  const off=await job(f,'prepare',{...spec,options:{owner:false,answers:false,team:false}});
  assert.equal(file(off).turns.length,100);
  assert.equal(file(off).turns[0].lastAnswer.omitted,true);
  const request=answer(off,[group('sample',...file(off).turns.map(t=>t.id))]);
  const c=await job(f,'compare',request);
  const d=await job(f,'dialogue',{compareId:c.compareId,id:'t1',offset:0});
  assert.ok(d.events.some(e=>e.text?.startsWith('sample')));
  assert.equal(m.storage.journals.size,0);
  assert.equal(readFileSync(idx,'utf8'),'bad index');
  assert.equal(existsSync(path.join(f.home,'exports')),false);
  assert.equal((await f.api(base+'compare',{...request,answer:Buffer.alloc(128*1024+1).toString('base64')})).status,413);
  assert.equal((await f.api(base+'compare',{...request,source:Buffer.alloc(384*1024+1).toString('base64')})).status,413);
  assert.throws(()=>decode(encoded('['.repeat(20)+']'.repeat(20)),100));
  const active=m.storage.journal(f.chat.id,'a');
  let fired=false;
  const h=new HistoryProposals(m);
  t.after(()=>h.close());
  const {jobId}=await h.request('owner',f.chat.id,'prepare',new URLSearchParams(),spec);
  setImmediate(()=>{active.partBytes=1;turn(f,'a',777);fired=true;});
  await h.jobs.get(jobId).running;
  assert.equal(fired,true);
  assert.equal(h.jobs.get(jobId).error,undefined);
  assert.equal(h.jobs.get(jobId).result.rows.length,100);
});

test('late ACK invalidates an exported unknown input, append alone does not, stale jobs cannot write',async t=>{
  const f=await setup(t);
  const input={runId:'x',inputId:'i',tracking:1,source:'owner',delivery:'turn',text:'private text'};
  f.record('input',input);
  f.record('turn-started',{turnKey:'key',turnId:'native'});
  f.record('turn-completed',{turnKey:'key',turnId:'native',outcome:'ok'});
  const p=await prepare(f);
  assert.equal(file(p).turns[0].unknown,1);
  assert.doesNotMatch(JSON.stringify(file(p)),/private text/);
  const request=answer(p,[group('one','t1')]);
  turn(f);
  const c=await job(f,'compare',request);
  const plan=await preview(f,c,[edit(c,0,['t1'])]);
  f.record('input-status',{runId:'x',inputId:'i',status:'accepted',delivery:'turn',turnKey:'key',attemptId:'a'});
  await job(f,'compare',request,409);
  assert.equal((await f.api(base+'commit',command(plan))).status,409);
  assert.equal((await f.api(base+'save',{jobId:p.jobId,batch:p.batch})).status,409);
  assert.equal((await list(f)).revision,0);
});

test('negative parent, activation and State writers across final export and task renames',async t=>{
  const f=await setup(t), m=f.manager, chat=m.chat(f.chat.id), ctx=openChat(chat.store);
  const parent='20261121-120001_b_prior.md', child='20261121-120002_a_reply.md';
  const bytes=Buffer.from('---\nfrom: a\nto: b\nthread: team\ntype: answer\nin-reply-to: '+parent+'\n---\npublic reply\n');
  ctx.store.publish({id:child,bytes,author:'a',subject:'work'});
  const {sha256}=await import('../../src/core/store.mjs');
  const {trackInputs,finishTeamUpdate}=await import('../../src/editor/team-links.mjs');
  const b=chat.agents[1],input={runId:'r',inputId:'i',tracking:1,source:'chat',delivery:'turn'};
  const rec=(type,d)=>m.record(chat.id,b.id,type,d);
  rec('input',{...input,text:'raw not exported',batch:{version:1,recipient:b.id,member:b.generation??null,inline:true,
    offered:[{id:child,sha256:sha256(bytes)}],listed:[child],token:'hidden',reminder:false}});
  rec('turn-started',{turnKey:'k',turnId:'t'});
  rec('input-status',{...input,turnKey:'k',status:'accepted',attemptId:randomUUID()});
  rec('turn-completed',{turnKey:'k',turnId:'t',outcome:'ok'});
  const project=m.project(chat.projectId),read=()=>m.tasks.read(project,chat),before=read();
  const data=structuredClone(before.data), changes=[];
  trackInputs(data,chat,b,m.storage.journal(chat.id,b.id),changes);
  if (finishTeamUpdate(data,changes,'b')) m.tasks.publish(project,chat,before,data,()=>{});
  m.storage.journals.clear();
  const p=await prepare(f,['b']);
  assert.equal(file(p).messages[0].outside,true);
  assert.doesNotMatch(JSON.stringify(file(p)),/raw not exported|hidden/);
  const c=await job(f,'compare',answer(p,[group('team','t1')]));
  const first=await preview(f,c,[edit(c,0,['t1'])]);
  const params={jobId:p.jobId,batch:p.batch};
  const binding=path.join(chat.store,'.local','bridge.json');
  const unfinished=JSON.stringify({v:1,revision:'1',state:'activating',localMap:{},registry:{}});
  writeFileSync(binding,unfinished);
  assert.equal((await f.api(base+'save',params)).status,409);
  assert.equal((await f.api(base+'commit',command(first))).status,409);
  assert.equal(readFileSync(binding,'utf8'),unfinished);
  unlinkSync(binding);
  ctx.store.publish({id:parent,bytes:Buffer.from('---\nfrom: b\nto: a\nthread: team\ntype: question\n---\nprivate\n'),author:'b',subject:'parent'});
  assert.equal((await f.api(base+'save',params)).status,409);
  assert.equal((await f.api(base+'commit',command(first))).status,409);
  assert.equal(read().data.revision,before.data.revision+(changes.length?1:0));
  const fresh=await prepare(f,['b']);
  assert.notEqual(fresh.batch,p.batch);
  assert.doesNotMatch(JSON.stringify(file(fresh)),/private/);
  const next=await job(f,'compare',answer(fresh,[group('team','t1')]));
  const plan=await preview(f,next,[edit(next,0,['t1'])]);
  ctx.store.publish({id:'20261121-120003_b_other.md',bytes:Buffer.from('---\nfrom: b\nto: a\nthread: team\ntype: note\n---\nother\n'),author:'b',subject:'other'});
  const {execFileSync}=await import('node:child_process'),{syncBuiltinESMExports}=await import('node:module');
  const fs=(await import('node:fs')).default, original=fs.renameSync, seen=[];
  const writer='import {State} from '+JSON.stringify(new URL('../../src/core/state.mjs',import.meta.url).href)+
    ';try{const h=new State(process.argv[1]).acquireLock("lock.d",{waitMs:0});h.release();console.log("free")}catch(e){console.log(e.kind)}';
  const probe=()=>execFileSync(process.execPath,['--input-type=module','-e',writer,path.dirname(binding)],{encoding:'utf8',windowsHide:true}).trim();
  fs.renameSync=(from,to)=>{
    if(path.basename(to).startsWith('set-') || to.endsWith(path.join('tasks','data.json'))) seen.push(probe());
    return original(from,to);
  };
  syncBuiltinESMExports();
  try {
    assert.ok((await f.json(base+'save',{jobId:fresh.jobId,batch:fresh.batch})).file);
    await submit(f,plan);
  } finally {fs.renameSync=original;syncBuiltinESMExports();}
  assert.deepEqual(seen,['busy','busy']);
  assert.equal(probe(),'free');
  assert.equal(m.storage.journals.size,0);
});

test('publication faults, competing previews, lost response and partial addition to the same edited group',async t=>{
  const f=await setup(t);
  turn(f);turn(f,'a',30);
  const p=await prepare(f);
  const input=answer(p,[group('suggested','t1','t2')]);
  const c=await job(f,'compare',input);
  const first=command(await preview(f,c,[edit(c,0,['t1'],{title:'edited'})]));
  const other=command(await preview(f,c,[edit(c,0,['t2'])]));
  const fs=(await import('node:fs')).default, original=fs.renameSync;
  const {syncBuiltinESMExports}=await import('node:module');
  let mode='before';
  fs.renameSync=(from,to)=>{
    const target=path.basename(to)==='tasks';
    if(target && mode==='before')throw Error('synthetic write failure');
    const result=original(from,to);
    if(target && mode==='after')throw Error('synthetic lost ACK');
    return result;
  };
  syncBuiltinESMExports();
  let ok;
  try {
    assert.equal((await f.api(base+'commit',first)).status,409);
    assert.equal((await list(f)).revision,0);
    mode='after';
    const [a,b]=await Promise.all([1,2].map(()=>f.json(base+'commit',first)));
    assert.deepEqual(a,b);
    ok=a;
  }finally{fs.renameSync=original;syncBuiltinESMExports();}
  assert.equal((await f.api(base+'commit',other)).status,409);
  const next=await job(f,'compare',input);
  assert.equal(next.tasks[0].title,'edited');
  assert.deepEqual(next.groups[0].prior.turns,['t1']);
  const rest=await preview(f,next,[edit(next,0,['t2'])]);
  assert.equal(rest.totals[0].after.total,42);
  assert.equal(rest.created,0);
  assert.deepEqual((await submit(f,rest)).taskIds,ok.taskIds);
  assert.deepEqual(await f.json(base+'commit',first),ok);
  const last=await job(f,'compare',input);
  assert.equal(last.tasks.length,1);
  assert.deepEqual(last.groups[0].prior.turns,['t1','t2']);
});

async function reopen(t,f) {
  await f.host.close();
  const m = await openManager(f.options), h = new HistoryProposals(m);
  t.after(async()=>{h.close();await m.close({stopAgents:true});});
  const call = (route,b) => h.request('owner',f.chat.id,route,new URLSearchParams(),b ?? null);
  async function run(route,body) {
    const {jobId} = await call(route,body);
    await h.jobs.get(jobId).running;
    return call('jobs/'+jobId);
  }
  return {m,call,run};
}

test('a no-op receipt replays after undo without reinstating a transfer to another existing task',async t=>{
  const f=await setup(t);
  turn(f,'b',2);turn(f,'b',4);
  const seeds=await job(f,'compare',answer(await prepare(f,['b']),[group('A','t1'),group('B','t2')]));
  const {taskIds:[a,b]}=await submit(f,await preview(f,seeds,[edit(seeds,0,['t1']),edit(seeds,1,['t2'])]));
  turn(f,'a',11);turn(f,'a',23);
  const input=answer(await prepare(f),[group('pair','t1','t2')]);
  const c=await job(f,'compare',input);
  await submit(f,await preview(f,c,[edit(c,0,['t1'],{title:undefined,taskId:a})]));
  const before=await job(f,'compare',input);
  const moved=await submit(f,await preview(f,before,[edit(before,0,['t1'],{taskId:b,transfer:true,confirm:['t1']})]));
  const after=await job(f,'compare',input);
  const repeat=command(await preview(f,after,[edit(after,0,['t1'])]));
  const receipt=await f.json(base+'commit',repeat);
  assert.equal(receipt.revision,moved.revision);
  assert.deepEqual(receipt.taskIds,[b]);
  const undo=await f.json('/../../tasks/preview',{kind:'undo',revision:moved.revision,operationId:moved.operationId});
  await f.json('/../../tasks/commit',command(undo));

  const {call,run}=await reopen(t,f);
  assert.deepEqual(await call('commit',repeat),receipt);
  const current=await run('compare',input);
  assert.equal(current.groups[0].prior.taskId,a);
  assert.deepEqual(current.groups[0].prior.turns,['t1']);
  const action=extra=>run('preview',{compareId:current.compareId,revision:current.revision,
    decisions:[edit(current,0,['t2'],extra)]});
  await assert.rejects(action({taskId:b}),{code:'conflict'});
  const extension=await action({});
  assert.equal(extension.created,0);
  assert.deepEqual((await call('commit',command(extension))).taskIds,[a]);
  const check=await run('compare',input);
  assert.deepEqual(check.rows.map(r=>r.links[0].taskId),[a,a]);
  assert.deepEqual(check.groups[0].prior.turns,['t1','t2']);
  assert.equal(check.summary.total,36);
});

test('save distinguishes a failed rename, a lost acknowledgement and an unverified destination',async t=>{
  const f=await setup(t);
  turn(f);
  const root=path.join(f.home,'exports');
  const fs=(await import('node:fs')).default, rename=fs.renameSync;
  const {syncBuiltinESMExports}=await import('node:module');
  for(const mode of ['before','after','changed','replaced']){
    const p=await prepare(f), request={jobId:p.jobId,batch:p.batch};
    let destination, attempts=0;
    fs.renameSync=(from,to)=>{
      if(path.dirname(to)!==root || !path.basename(to).startsWith('set-')) return rename(from,to);
      attempts++;
      destination=to;
      if(mode==='before') throw Error('no rename');
      rename(from,to);
      const file=path.join(to,'history.json');
      if(mode==='changed'){
        const bytes=readFileSync(file);
        bytes[0]^=1;
        writeFileSync(file,bytes);
      }
      if(mode==='replaced'){
        rename(to,to+'-moved');
        fs.mkdirSync(to);
        writeFileSync(file,Buffer.from(p.source,'base64'));
      }
      throw Error('lost acknowledgement');
    };
    syncBuiltinESMExports();
    let first;
    try {first=await f.api(base+'save',request);}
    finally {fs.renameSync=rename;syncBuiltinESMExports();}
    assert.equal(attempts,1);
    assert.equal(first.status,mode==='after'?200:409);
    const dirs=readdirSync(root);
    assert.ok(dirs.every(name=>name.startsWith('set-')));
    if(mode==='before'){
      assert.equal(dirs.length,0);
      assert.ok((await f.json(base+'save',request)).file);
      continue;
    }
    const retry=await f.api(base+'save',request);
    assert.equal(retry.status,first.status);
    assert.deepEqual(readdirSync(root),dirs);
    if(mode==='after'){
      const saved=await first.json();
      assert.deepEqual(await retry.json(),saved);
      assert.equal(saved.file,path.join(destination,'history.json'));
      assert.equal(readFileSync(saved.file).toString('base64'),p.source);
    }
  }
});
