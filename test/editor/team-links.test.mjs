import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { setup } from './turn-fixture.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { scratch, cleanup } from '../core/helpers.mjs';
import { claudeDriver } from '../../src/editor/providers/claude.mjs';
import { codexDriver } from '../../src/editor/providers/codex.mjs';
import { fakeDriver } from '../../src/editor/providers/fake.mjs';
import { finishTeamUpdate, importMessages, trackInputs, resolveMessages } from '../../src/editor/team-links.mjs';
import { command, summary } from '../../src/editor/task-commands.mjs';
import { isAssignment } from '../../src/core/format.mjs';
import { providerEnv } from '../../src/editor/providers/contract.mjs';
import { openManager } from '../../src/editor/manager.mjs';
import { activateBinding, registerIdentities, bridgeHead, exportBridgeRecords, importBridgeRecord } from '../../src/core/bridge.mjs';
import { initChat, openChat, send, reply, join, retryOutgoing } from '../../src/core/chat.mjs';
import { buildMessage, localTimestamp, MAX_MESSAGE_BYTES, parseMessage } from '../../src/core/format.mjs';
import { makeId } from '../../src/core/ids.mjs';

const cli = fileURLToPath(new URL('../../src/cli/achat.mjs', import.meta.url));
const base = '/../../tasks';
async function until(f) {
  for (let i = 0; i < 500; i++) { if (f()) return; await pause(25); }
  assert.fail('condition timed out');
}
async function start(t) {
  const f = await setup(t);
  const m = f.manager, chat = m.chat(f.chat.id);
  await m.startChat(chat.id);
  const ctx = openChat(chat.store);
  const live = id => m.agentRuntime(chat.id, id);
  const data = () => m.tasks.read(m.project(chat.projectId), chat).data;
  async function run(id, args, env = live(id).session.options.env) {
    const { stdout } = await promisify(execFile)(process.execPath,
      [cli, 'send', '--as', id, '--to', id === 'a' ? 'b' : 'a', '--thread', 'team', '--type', 'question',
        '--needs-reply','--body','work', '--json', ...args],
      { env, cwd: chat.store, windowsHide: true, timeout: 15000 });
    return JSON.parse(stdout);
  }
  return { ...f, m, chat, ctx, live, data, run };
}

test('CLI assignment is independent of concurrent owner input and a reply follows its explicit task', async t => {
  const { m, chat, ctx, live, data, run, json } = await start(t);
  const { member, runId, boundary, revision, current, currentVersion } = await json('/task-context');
  await json('/input', { text:'/hold', taskIntent: { version:1, id:randomUUID(), member,runId,boundary,revision,
    current,currentVersion, mode:'new', title:'A', source:'button' } });
  const owner = (await json('/task-context')).current;
  const sent = await run('a', ['--task','new']);
  const task = parseMessage(ctx.store.readMessageBytes(sent.id)).fields.taskId;
  assert.ok(owner && task && owner !== task);
  await until(() => Object.values(data().team?.turns ?? {}).length);
  assert.ok(Object.values(data().links).some(l => l.main.taskId === task));
  assert.equal((await json('/../b/task-context')).current, null);
  live('a').session.release();
  await until(() => live('a').session.isIdle());
  const answer = reply(ctx, { me:'b', ref:sent.id, body:'done', taskStage:'review' });
  await m.teamLinks.refresh(chat,{final:true});
  await until(() => Object.values(data().links).length >= 3);
  assert.equal(data().team.messages[answer.id].sources[0], sent.id);
  assert.equal(Object.values(data().links).filter(l => l.main.taskId === task).length, 2);
  assert.equal((await json(base+'?taskId='+task)).count, 2);
});

test('any joined member can create, stale session cannot, retries work offline', async t => {
  const { m, chat, ctx, live, data, run } = await start(t);
  const env = live('b').session.options.env;
  assert.equal(env.ACHAT_TASK_CHANNEL, undefined);
  await assert.rejects(run('a', ['--task','new','--session','stale'], env));
  const id = makeId({ from:'b', slug:'same' });
  const args = ['--task','new','--id',id];
  const result = await run('b', args);
  const task = parseMessage(ctx.store.readMessageBytes(result.id)).fields.taskId;
  assert.ok(task);
  await m.teamLinks.refresh(chat,{final:true});
  assert.equal(data().tasks[task].author,'b');
  await m.stopChat(chat.id);
  await assert.rejects(run('b', ['--task','new'], env));
  const duplicate = await run('b', args, env);
  assert.equal(duplicate.duplicate, true);
  assert.equal(Object.keys(data().tasks).length, 1);
  const options = { me:'a', to:['all'], thread:'team', body:'test', task:'none' };
  const plain = send(ctx, options);
  assert.equal(send(ctx, {...options,id:plain.id}).duplicate,true);
  assert.throws(() => send(ctx, {...options,id:plain.id,to:['b']}), {code:4});
  assert.throws(() => send(ctx, {...options,id:plain.id,task:undefined}), {code:4});
});
test('first draft freezes time and task, concurrent publication keeps the winning receipt', async t => {
  const { ctx, m, chat, live, data, run, home } = await start(t);
  const id = makeId({ from:'b', slug:'lost' }), file = path.join(home,'image.png');
  const args = { id, me:'b', to:['a'], body:'hello\n---\nworld', thread:'team', task:'new', attach:[file] };
  writeFileSync(file, 'original');
  const publish = ctx.store.publish;
  ctx.store.publish = () => { throw Error('lost'); };
  assert.throws(() => send(ctx,args), /lost/);
  ctx.store.publish = publish;
  const result = parseMessage(ctx.state.outgoing(id).bytes);
  assert.ok(result.fields.taskId);
  assert.equal(Object.keys(data().tasks).length, 0);
  assert.throws(()=>send(ctx,{ ...args, body:'other' }), { code:4 });
  writeFileSync(file, 'changed');
  assert.throws(()=>send(ctx,args), { code:4 });
  writeFileSync(file, 'original');
  send(ctx,{...args,now:new Date(0)});
  const actual = parseMessage(ctx.store.readMessageBytes(id)).fields;
  assert.equal(actual.createdAt,result.fields.createdAt);
  assert.equal(actual.taskId,result.fields.taskId);
  const next = makeId({ from:'b', slug:'race' });
  const both = await Promise.all([0,1].map(() => run('b',['--task','new','--id',next])));
  assert.equal(both.filter(r => r.duplicate).length,1);
  await m.teamLinks.refresh(chat,{final:true});
  assert.equal(Object.keys(data().tasks).length,2);
  assert.equal(ctx.state.outgoingIds().length,0);
});

test('a failed receipt write leaves the exact bytes for offline retry', async t => {
  const {ctx,chat,m} = await start(t);
  await m.stopChat(chat.id);
  for (const after of [false,true]) {
    const id = makeId({from:'a',slug:'fault'});
    const write = ctx.state.writeJson.bind(ctx.state);
    ctx.state.writeJson = (file,value) => {
      if (file !== ctx.state.sentPath(id)) return write(file,value);
      if (after) write(file,value);
      throw Object.assign(Error('test'), {code:'EBUSY'});
    };
    const options = { id, me:'a', to:['b'], body:'body', thread:'team' };
    assert.ok(send(ctx, options).cleanupPending);
    const head = ctx.store.head();
    assert.deepEqual(ctx.state.outgoing(id).bytes,ctx.store.readMessageBytes(id));
    ctx.state.writeJson = write;
    assert.equal(retryOutgoing(openChat(chat.store)).length,1);
    assert.ok(send(ctx,options).duplicate);
    assert.throws(()=>send(ctx,{...options,task:'none'}),{code:4});
    assert.equal(ctx.store.head(),head);
  }
});

test('short notice and CLI stdout redirected away from the model leave the turn available for manual attribution', async t => {
  const {ctx,m,chat,live,run,json,data} = await start(t);
  ctx.state.updateConfig(c => ({...c,limits:{...c.limits,inlineChars:1}}));
  const message = await run('a',['--task','new']);
  await until(() => Object.keys(data().team?.turns ?? {}).length);
  await m.teamLinks.refresh(chat,{final:true});
  const taskId = data().team.messages[message.id].direct;
  const [delivery] = Object.values(data().team.turns)[0];
  assert.equal(delivery.inline,false);
  const {stdout} = await promisify(execFile)(process.execPath, [cli,'read',delivery.token,'--as','b','--unread-only'],
    {env: live('b').session.options.env,cwd:chat.store,windowsHide:true});
  assert.match(stdout,/work/);
  assert.ok(ctx.state.participant('b').read[message.id]);
  const pending = await json(base+'?section=unresolved');
  assert.equal(pending.count,1);
  const key = pending.rows[0].key;
  assert.equal(data().links[key], undefined);
  const act = async body => {
    const {previewId,revision} = await json(base+'/preview',{revision:data().revision,...body});
    return json(base+'/commit',{previewId,revision,operationId:randomUUID()});
  };
  const {operationId} = await act({kind:'resolveTurn',keys:[key],taskId});
  assert.equal(data().links[key].main.taskId,taskId);
  await act({kind:'undo',operationId});
  assert.equal(data().links[key],undefined);
});

for (const open of [codexDriver,claudeDriver]) test(open.name+' allows task creation from an isolated CLI subprocess',async t => {
  const dir = scratch('tc'), driver = open();
  const executable = path.join(dir,'driver.mjs'), gate = path.join(dir,'ready'), report = path.join(dir,'out');
  const real = new URL('./stand-in-'+driver.id+'.mjs', import.meta.url).href;
  writeFileSync(executable,`
    import ${JSON.stringify(real)};
    import {existsSync,writeFileSync} from 'node:fs';
    import {execFile} from 'node:child_process';
    const timer = setInterval(() => {
      if (!existsSync(${JSON.stringify(gate)})) return;
      clearInterval(timer);
      execFile(process.execPath,[${JSON.stringify(cli)},'send','--as','a','--to','guest','--thread','demo',
        '--task','new','--body','job','--json'],{windowsHide:true},(err,out,stderr) =>
          writeFileSync(${JSON.stringify(report)},err ? JSON.stringify({error:stderr}) : out));
    },20);
    timer.unref();
  `);
  const f = await setup(t, { ...driver,discover:async()=>({ok:true,executable,models:[{id:'p/m',label:'M',efforts:[]}],permissions:['ask']}) });
  t.after(()=>cleanup(dir));
  const m = f.manager, chat = m.chat(f.chat.id);
  await m.startChat(chat.id);
  const ctx = openChat(chat.store);
  join(ctx,{me:'guest'});
  writeFileSync(gate,'1');
  await until(()=>existsSync(report));
  const result = JSON.parse(readFileSync(report,'utf8'));
  assert.ok(result.id, JSON.stringify(result));
  const task = parseMessage(ctx.store.readMessageBytes(result.id)).fields.taskId;
  assert.ok(task);
  await m.teamLinks.refresh(chat,{final:true});
  assert.equal(m.tasks.read(m.project(chat.projectId), chat).data.tasks[task].author,'a');
  const live = m.agentRuntime(chat.id,'a');
  await m.stopChat(chat.id);
  assert.equal(live.taskChannel,undefined);
});

test('two OpenCode sessions cannot acquire a private channel even with inherited environment',async t=>{
  const f = await setup(t), m = f.manager, chat = m.chat(f.chat.id);
  for (const agent of chat.agents) {
    const live = m.agentRuntime(chat.id, agent.id);
    assert.equal(providerEnv({ACHAT_TASK_CHANNEL:'parent'},{}).ACHAT_TASK_CHANNEL,undefined);
    assert.equal(live.taskChannel,undefined);
  }
});
test('only assignments inherit a running task',()=>{
  for (const [type, extra, want] of [
    ['question',{needsReply:true},true],['review-request',{},true],['note',{taskStage:'fix'},true],
    ['note',{},false],['status',{},false],['question',{},false],['note',{urgent:true},false],
    ['question',{needsReply:true,inReplyTo:'a'},false],['review-request',{supersedes:'a'},false],
  ]) assert.equal(isAssignment({type,to:['b'],...extra}),want);
});

test('offline accounting restores both owner and team turns of the replaced provider once',async t=>{
  const {m,chat,run,live,ctx,options,host}=await start(t);
  const id=chat.id, b=live('b');
  const {member,runId,boundary}=m.taskInputs.context(id,'b');
  m.accounting.close();
  await m.sendInput(id,'b',{text:'owner',taskIntent:{version:1,id:randomUUID(),member,runId,boundary,
    mode:'new',source:'button',title:'First'}});
  await until(()=>b.session.isIdle());
  const sent=await run('a',['--task','new']);
  await m.checkChat(chat,m.agent(chat,'b'),true);
  await until(()=>ctx.state.participant('b').read[sent.id] && b.session.isIdle());
  await m.stopChat(id);
  options.drivers.codex={...fakeDriver(),id:'codex'};
  await m.updateChat(id,{agents:[{id:'a',name:'a',provider:'fake',model:'small'},
    {id:'b',name:'b',provider:'codex',model:'small'}]});
  await host.close();
  const restored=await openManager(options);
  try {
    const current=restored.chat(id);
    assert.notEqual(restored.agent(current,'b').generation,member);
    for (let n=0;n<2;n++) {
      await restored.teamLinks.onOpen(current);
      await restored.progress.retained(current);
      restored.progress.ensure(current);
      assert.equal(restored.taskInputs.context(id,'b').current,null);
      const data=restored.tasks.read(restored.project(chat.projectId),current).data;
      assert.equal(Object.keys(data.tasks).length,2);
      assert.equal(Object.keys(data.team.turns).length,1);
      assert.deepEqual(Object.values(data.links).map(l=>l.main.method).sort(),['marker','message']);
      assert.deepEqual(Object.values(data.facts).map(f=>f.member),[member,member]);
    }
  } finally { await restored.close(); }
});

test('late Git resolution, repeated ACK, steer, closed tasks and unique measured turns',()=>{
  const A = randomUUID(), B = randomUUID();
  const chat = {id:randomUUID(),projectId:randomUUID()};
  const msgs = [A,B].map((taskId,i) => ({
    id:makeId({from:'x',slug:'job'}), from:'x', to:['a','b'], sha:String(i).repeat(64), stage:'review',
    sources:[], thread:'job', claim:{taskId},
  }));
  const data = {revision:0, history:[], tasks:{[A]:{id:A}, [B]:{id:B}}, links:{}, sources:{}, facts:{},
    issues:Object.fromEntries(msgs.map(m=>[m.id,{claim:m.claim,mode:'auto'}]))};
  const merge = (d,rows) => {
    const changes = [];
    importMessages(d,rows,changes);
    finishTeamUpdate(d,changes,'team');
  };
  function measure(d,id,number,total,offers,extra={}) {
    const at = '2026-12-14T00:01:00.000Z', key = id+number;
    const journal = {dialogue:{state:{generation:'9'.repeat(64),rows:[{key,hash:'a'.repeat(64),end:number,
      started:at,at,outcome:'ok',usage:{input:total,cached:0,output:0}}]},
      team:offers.map(([i,delivery='turn'],n) => {
        const h = {key,attempt:randomUUID(),delivery,status:'accepted'};
        return {seq:n+1,batch:{member:null,recipient:id,inline:true,offered:[{id:msgs[i].id,sha256:msgs[i].sha}],
          listed:[],...extra},history:[h,h]};
      })}};
    const changes = [];
    for (let i=0;i<2;i++) trackInputs(d,chat,{id,name:id},journal,changes);
    finishTeamUpdate(d, changes, id);
    return Object.keys(d.facts).at(-1);
  }
  const sum = () => summary(data,Object.keys(data.links)).total;
  merge(data,msgs);
  const first = measure(data,'a',1,42,[[0],[0]]);
  measure(data,'b',1,220,[[0]]);
  assert.equal(sum(),262);
  data.tasks[A].closed = true;
  const steer = measure(data,'a',2,17,[[0],[1,'steer']]);
  assert.equal(sum(),279);
  assert.equal(data.links[first].main.taskId,A);
  assert.equal(data.links[steer].main.taskId,A);
  assert.equal(data.links[steer].others[0].taskId,B);
  const unresolved = measure(data,'a',3,100,[[0],[1]]);
  assert.equal(data.links[unresolved],undefined);
  assert.equal(sum(),279);
  for (const i of [0,1]) {
    const copy = structuredClone(data);
    delete copy.team.messages[msgs[i].id];
    merge(copy,[msgs[i]]);
    assert.deepEqual(copy.links,data.links);
    const manual = command(copy,{kind:'resolveTurn',keys:[unresolved],taskId:B});
    assert.equal(manual.draft.links[unresolved].main.taskId,B);
    assert.equal(manual.draft.links[unresolved].others[0].taskId,A);
    assert.equal(summary(manual.draft,Object.keys(manual.draft.links)).total,379);
  }
  const forged = {...msgs[0],id:makeId({from:'x',slug:'forged'})};
  merge(data,[forged]);
  assert.equal(resolveMessages(data).get(forged.id).taskId,null);
  const count = Object.keys(data.facts).length;
  measure(data,'b',3,56,[[0]],{claude:true});
  measure(data,'b',4,86,[[0]],{member:randomUUID()});
  assert.equal(Object.keys(data.facts).length,count);
});
test('after connecting installations pre-bridge deliveries survive, a peer reply follows its source and a foreign grant is ignored',async t=>{
  const {m,chat,ctx,data,run,json,host,options} = await start(t);
  const local = await run('a',['--task','new']);
  await until(()=>Object.keys(data().links).length === 1);
  const [key] = Object.keys(data().links);
  const original = data().links[key].main.taskId;
  await m.stopChat(chat.id);
  const dir = scratch('twins');
  t.after(()=>cleanup(dir));
  const peer = initChat(path.join(dir,'peer'));
  join(peer,{me:'a'});
  const conversationId = randomUUID(), first = randomUUID(), second = randomUUID();
  activateBinding(ctx,{conversationId,installationId:first,address:'win',peers:[{installationId:second,address:'mac'}]});
  activateBinding(peer,{conversationId,installationId:second,address:'mac',peers:[{installationId:first,address:'win'}]});
  const sync = () => {
    registerIdentities(ctx,{installationId:second,registrations:bridgeHead(peer).registrations});
    registerIdentities(peer,{installationId:first,registrations:bridgeHead(ctx).registrations});
    for (const record of exportBridgeRecords(ctx)) importBridgeRecord(peer,record,first);
    for (const record of exportBridgeRecords(peer)) importBridgeRecord(ctx,record,second);
  };
  sync();
  const extended = send(ctx,{me:'a',to:['mac-a'],thread:'follow',body:'check',taskFrom:local.id,taskStage:'fix'});
  sync();
  const answer = reply(peer,{me:'a',ref:extended.id,body:'checked',taskStage:'recheck'});
  const forged = send(peer,{me:'a',to:['win-a'],thread:'other',body:'job',task:'new'});
  sync();
  await json(base);
  assert.equal(data().links[key].main.taskId,original);
  assert.equal(resolveMessages(data()).get(answer.id).taskId,original);
  assert.equal(data().team.messages[forged.id].bad,true);
  assert.equal(resolveMessages(data()).get(forged.id).taskId,null);
  const before = data();
  await host.close();
  await m.close({stopAgents:true});
  const next = await openManager(options);
  try {
    const first = await next.teamLinks.onOpen(next.chat(chat.id));
    const saved = next.tasks.read(next.project(chat.projectId),next.chat(chat.id)).data;
    // The cold reader can import both sides of the bridge in one batch.
    // Compare the actual evidence and assignments across the rebuild.
    assert.deepEqual(saved.team,before.team);
    assert.deepEqual(saved.links,before.links);
    assert.deepEqual(saved.facts,before.facts);
    assert.equal(saved.revision,first.revision);
    assert.equal((await next.teamLinks.onOpen(next.chat(chat.id))).revision,first.revision);
    assert.equal(saved.links[key].main.taskId,original);
  } finally { await next.close({stopAgents:true}); }
});
test('three agents, handoff, late review for A while B is selected, fix and recheck',async t=>{
  const {m,chat,ctx,live,data,json,run} = await start(t);
  await m.addAgent(chat.id,{id:'c',name:'reviewer',provider:'fake',model:'small'});
  await until(()=>live('c').inChat && live('c').session?.isIdle());
  const begin = async title => {
    const { member,runId,boundary,revision,current,currentVersion } = await json('/task-context');
    await json('/input',{text:'/hold',taskIntent:{ version:1,id:randomUUID(),member,runId,boundary,
      revision,current,currentVersion,mode:'new',title,source:'button' }});
    await until(()=>live('a').session.held);
    return (await json('/task-context')).current;
  };
  const release = async () => {
    live('a').session.release();
    await until(()=>live('a').session.isIdle());
  };
  const ownerA = await begin('A');
  const work = await run('a',['--task','new']);
  const A = parseMessage(ctx.store.readMessageBytes(work.id)).fields.taskId;
  assert.notEqual(ownerA,A);
  const original = ctx.store.head();
  const again = await run('a',['--task','new','--id',work.id]);
  assert.ok(again.duplicate);
  assert.equal(ctx.store.head(),original);
  await release();
  const sent = (me,to,origin,stage) => send(ctx,{me,to:[to],taskFrom:origin.id,taskStage:stage,
    thread:'test',body:stage,type:stage === 'review' ? 'review-request':'note'});
  const delivered = async (msg,recipient) => {
    await until(()=>Object.values(data().team?.turns ?? {}).some(ds=>ds.some(d=>
      d.recipient===recipient && d.offered.some(ref=>ref.id === msg.id))));
    await m.teamLinks.refresh(chat,{final:true});
    assert.equal(resolveMessages(data()).get(msg.id).taskId,A);
  };
  await delivered(work,'b');
  const review = sent('b','c',work,'review');
  await delivered(review,'c');
  const B = await begin('B');
  assert.notEqual(A,B);
  await release();
  const late = sent('c','a',review,'review');
  await delivered(late,'a');
  assert.equal((await json('/task-context')).current,B);
  const fix = sent('a','b',late,'fix');
  await delivered(fix,'b');
  const recheck = sent('b','c',fix,'recheck');
  await delivered(recheck,'c');
  const page = await json(base+'?taskId='+A+'&section=team');
  assert.equal(page.count,5);
  assert.equal((await json(base+'?taskId='+A)).count,5);
  assert.equal((await json(base+'?taskId='+B)).count,1);
  const independent = await run('c',['--task','new']);
  await m.teamLinks.refresh(chat,{final:true});
  assert.equal(data().tasks[data().team.messages[independent.id].direct].author,'c');
});
test('ordinary CLI never guesses a task by timing and explicit metadata never truncates the body',async t=>{
  const { m,chat,ctx,live,json,data } = await start(t);
  const { member,runId,boundary,revision,current,currentVersion } = await json('/task-context');
  await json('/input',{text:'/hold',taskIntent:{version:1,id:randomUUID(),member,runId,boundary,
    revision,current,currentVersion,mode:'new',title:'A',source:'button'}});
  const options = {me:'a',to:['b'],thread:'work',body:'body',type:'question',needsReply:true};
  const id = makeId({from:'a',slug:'race'}), args = {...options,id};
  send(ctx,args);
  const bytes = ctx.store.readMessageBytes(id);
  assert.equal(parseMessage(bytes).fields.taskId,undefined);
  assert.ok(send(ctx,args).duplicate);
  await m.teamLinks.refresh(chat,{final:true});
  assert.equal(!!data().team.messages[id].direct,false);
  assert.deepEqual(ctx.store.readMessageBytes(id),bytes);
  const now = new Date();
  const size = Buffer.byteLength(buildMessage({ ...options,createdAt:localTimestamp(now),from:'a' },''));
  const body = 'a'.repeat(MAX_MESSAGE_BYTES-size);
  const limit = send(ctx,{ ...options,body,now });
  assert.equal(ctx.store.readMessageBytes(limit.id).length, MAX_MESSAGE_BYTES);
  assert.throws(()=>send(ctx,{ ...options,body,now,task:'new' }),{kind:'too-large'});
  assert.equal(ctx.state.outgoingIds().length,0);
  live('a').session.release();
});
test('v1 broadcast and v2 all use the verified roster, preserve inline evidence and carry replies',async t=>{
  const {ctx,m,chat,data,json} = await start(t);
  const inlineTurn = (recipient,id) => {
    const {turns} = data().team;
    return Object.keys(turns).find(key=>turns[key].some(d=>
      d.inline && d.recipient === recipient && d.offered.some(ref=>ref.id===id)));
  };
  for (const version of [1,2]) {
    const id = '20261121-12000'+version+'_a_legacy.md';
    const wide = version === 1 ? '' : 'schema-version: 2\nto: all\n';
    const bytes = Buffer.from('---\n'+wide+'from: a\nthread: team\ntype: question\nneeds-reply: true\n---\nwork\n');
    ctx.store.publish({id,bytes,author:'a',subject:'work'});
    await m.teamLinks.refresh(chat,{final:true});
    await until(()=>inlineTurn('b',id));
    const {previewId,revision} = await json(base+'/preview',{kind:'labelMessage',revision:data().revision,
      messageId:id,title:'Job '+version,stage:'work'});
    const {focus} = await json(base+'/commit',{previewId,revision,operationId:randomUUID()});
    assert.equal(data().links[inlineTurn('b',id)].main.taskId,focus);
    const answer = reply(ctx,{me:'b',ref:id,body:'done'});
    await m.teamLinks.refresh(chat,{final:true});
    // The reply's turn also advances the revision checked by the next preview.
    await until(()=>inlineTurn('a',answer.id));
    const page = await json(base+'?section=team&taskId='+focus);
    const source = page.rows.find(r=>r.id===id);
    assert.deepEqual(source.to,['b']);
    assert.equal(source.visits.length,1);
    assert.ok(page.rows.some(r=>r.id===answer.id));
    assert.deepEqual(ctx.store.readMessageBytes(id),bytes);
  }
  join(ctx,{me:'guest'});
  await m.teamLinks.refresh(chat,{final:true});
  const broadcasts = Object.values(data().team.messages).filter(m=>m.broadcast);
  assert.equal(broadcasts.length,2);
  for (const msg of broadcasts) assert.deepEqual(msg.to,['b','guest']);
  await m.stopChat(chat.id);
});
