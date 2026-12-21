import test from 'node:test';

test('Editor protocol matches the imported Foundry operations',async ()=>{
  const {commonOperations}=await import('../../src/editor/browser/foundry/operations.mjs');
  const {tabActions}=await import('../../src/editor/browser/foundry/tabs.mjs');
  assert.deepEqual(protocol.commonOperations,commonOperations);
  assert.deepEqual(protocol.tabActions,tabActions);
});
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {connect} from 'node:net';
import {join} from 'node:path';
import {existsSync,mkdirSync,readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import * as protocol from '../../src/editor/browser/protocol.mjs';
import {BrowserBroker} from '../../src/editor/browser/broker.mjs';
import {codexBrowserTool} from '../../src/editor/browser/codex-tool.mjs';
import {codexDriver} from '../../src/editor/providers/codex.mjs';
import {sendFrame,receive,pipePath,callBrowser} from '../../src/editor/browser/framing.mjs';
import {openManager} from '../../src/editor/manager.mjs';
import {fakeDriver} from '../../src/editor/providers/fake.mjs';
import {scratch,cleanup} from '../core/helpers.mjs';

const random=n=>randomBytes(n).toString('hex');
const options=()=>({pipe:'bf-'+random(16),secret:random(32)});
function setup(t) {
  const config=options(),broker=new BrowserBroker(config);
  t.after(()=>broker.close());
  return {config,broker};
}
async function peer({pipe,secret}){
  const socket=connect(pipePath(pipe));
  await once(socket,'connect');
  const send=value=>sendFrame(socket,value);
  const messages=[],waiting=[];
  receive(socket,msg=>waiting.length?waiting.shift()(msg):messages.push(msg));
  const next=()=>messages.length?Promise.resolve(messages.shift()):new Promise(resolve=>waiting.push(resolve));
  send({native:secret});
  send({type:'agents'});
  const {agents,supportsGroups}=await next();
  return {socket,send,next,agents,supportsGroups,async select(i,version=1){
    send({type:'select',version,run:agents[i].id});return next();
  }};
}
const local=process.platform==='win32'||process.platform==='linux';
const check=(title,fn)=>test(title,{skip:!local,timeout:15000},fn);

async function chooseGroup(p,run,mode='one'){
  p.send({type:'select',run,version:1,mode,browser:'firefox',profile:'Work'});
  const ack=await p.next();
  assert.equal(ack.type,'selected');
  assert.equal(ack.run,run);
  return ack.connection;
}
const sessions=async a=>(await callBrowser(a.channel,{op:'sessions'})).sessions;

async function durable(p){
  p.send({type:'agents',persistent:true});
  const {agents,authority}=await p.next();
  assert.match(authority,/^[a-f0-9]{64}$/);
  return {agents,authority,async select(run,editor=authority){
    p.send({type:'select',run,version:1,authority:editor,mode:'all',browser:'chrome'});
    return p.next();
  }};
}

check('background binding skips a roster larger than a frame, menus can still revoke',async t=>{
  const {config,broker}=setup(t);
  const p=await peer(config);
  let checks=0;
  for(let i=0;i<600;i++)broker.register('x'.repeat(200),()=>{checks++;return true},
    'Chat','codex',{chat:'c',id:String(i),generation:randomUUID()});
  p.send({type:'agents',persistent:true,bindingOnly:true});
  const binding=await p.next();
  assert.equal(checks,0);
  assert.equal(binding.bindingOnly,true);
  assert.deepEqual(binding.agents,[]);
  p.send({type:'select',run:'*',version:1,authority:binding.authority,mode:'all'});
  assert.equal((await p.next()).type,'selected');
  p.send({type:'agents',persistent:true});
  const limited=await p.next();
  assert.equal(limited.oversized,true);
  assert.deepEqual(limited.agents,[]);
  assert.equal(checks,600);
  p.send({type:'agents',persistent:true,bindingOnly:true});
  assert.deepEqual(await p.next(),binding);
  assert.equal(checks,600);
});

check('persistent access follows just the same Editor member, even when selected before start',async t=>{
  const {config,broker}=setup(t);
  const identity={chat:'c',id:'owner',generation:randomUUID()};
  const a=broker.register('A',()=>true,'Lead','codex',identity);
  const p=await peer(config), list=await durable(p);
  const member=list.agents[0].id;
  assert.match(member,/^member:[0-9a-f]{64}$/);
  assert.notEqual(member,p.agents[0].id);
  const {connection}=await list.select(member);
  assert.deepEqual(await sessions(a),[connection]);
  a.close();
  for(const [info,provider] of [[{chat:'d'},'codex'],[{id:'other'},'codex'],[{generation:randomUUID()},'codex'],[{},'claude']]){
    const b=broker.register('A',()=>true,'Lead',provider,{...identity,...info});
    assert.deepEqual(await sessions(b),[]);
    b.close();
  }
  const rebound=broker.register('New name',()=>true,'Lead','codex',identity);
  assert.deepEqual(await sessions(rebound),[connection]);
  assert.equal((await list.select('*','0'.repeat(64))).type,'stop');
  assert.deepEqual(await sessions(rebound),[]);
  assert.equal((await list.select('member:fake')).type,'stop');
  assert.equal((await list.select(p.agents[0].id)).type,'stop');
  const again=new BrowserBroker({...config,pipe:options().pipe});
  t.after(()=>again.close());
  const second=await durable(await peer({...config,pipe:again.pipe}));
  assert.equal(second.authority,list.authority);
  assert.deepEqual(second.agents,[]);
  const restored=await second.select(member);
  const next=again.register('A',()=>true,'Lead','codex',identity);
  assert.deepEqual(await sessions(next),[restored.connection]);
  assert.notEqual(connection,restored.connection);
  assert.equal((await callBrowser(next.channel,{op:'click',connection})).error,'connection-changed');
});

for(const mode of ['member','group','legacy']){
  check('timeout, late answer and abandoned caller preserve '+mode+' selection without replay',async t=>{
    const config=options(),broker=new BrowserBroker(config,180);
    t.after(()=>broker.close());
    const a=broker.register('A',()=>true,'Lead','codex',{chat:'c',id:'owner',generation:randomUUID()});
    const p=await peer(config),list=await durable(p);
    const {connection}=await (mode==='legacy'?p.select(0):list.select(mode==='group'?'*':list.agents[0].id));
    const slow=callBrowser(a.channel,{op:'click',connection});
    const first=await p.next();
    assert.equal((await callBrowser(a.channel,{op:'read',connection})).error,'busy');
    assert.equal((await slow).error,'timeout-check-before-retry');
    if(mode!=='legacy')assert.deepEqual(await p.next(),{type:'expired',id:first.id});
    const other=broker.register('B',()=>true,'Second','codex');
    assert.equal((await callBrowser(a.channel,{op:'inspect',connection})).error,'busy');
    assert.equal((await callBrowser(other.channel,{op:'read',connection})).error,mode==='group'?'busy':'denied');
    assert.deepEqual(await sessions(a),[connection]);
    p.send({type:'response',id:first.id,result:{old:true}});
    p.send({type:'agents'});
    assert.equal((await p.next()).type,'agents');
    const fresh=callBrowser(a.channel,{op:'read',connection});
    const second=await p.next();
    assert.equal(second.command.op,'read');
    p.send({type:'response',id:second.id,result:{ok:true}});
    assert.deepEqual(await fresh,{ok:true});
    const client=connect(pipePath(config.pipe));
    await once(client,'connect');
    sendFrame(client,{token:a.channel.split(':')[1],command:{op:'read',connection}});
    const lost=await p.next();
    client.destroy();
    p.send({type:'response',id:lost.id,result:{ok:true}});
    assert.deepEqual(await sessions(a),[connection]);
  });
}

for(const legacy of [false,true])check('reselection during an expired operation, legacy='+legacy,async t=>{
  const config=options(),broker=new BrowserBroker(config,150);
  t.after(()=>broker.close());
  const a=broker.register('A',()=>true,'Lead','codex',{chat:'c',id:'owner',generation:randomUUID()});
  const b=broker.register('B',()=>true,'Next','claude');
  const p=await peer(config),list=await durable(p);
  const initial=await (legacy?p.select(0):list.select(list.agents[0].id));
  const slow=callBrowser(a.channel,{op:'click',connection:initial.connection});
  const old=await p.next();
  assert.equal((await slow).error,'timeout-check-before-retry');
  if(legacy){
    assert.equal((await p.select(1)).reason,'busy-check-before-retry');
    assert.deepEqual(await sessions(b),[]);
    return;
  }
  assert.equal((await p.next()).type,'expired');
  const {connection}=await list.select('*:claude');
  assert.equal((await callBrowser(b.channel,{op:'read',connection})).error,'busy');
  p.send({type:'response',id:old.id,result:{error:'expired'}});
  p.send({type:'agents'});assert.equal((await p.next()).type,'agents');
  const fresh=callBrowser(b.channel,{op:'read',connection});
  const q=await p.next();
  p.send({type:'response',id:q.id,result:{ok:true}});
  assert.deepEqual(await fresh,{ok:true});
});

check('any agent can be selected before registration, outlive all agents and be revoked for future runs',async t=>{
  const {broker,config}=setup(t);
  const p=await peer(config);
  assert.equal(p.supportsGroups,true);
  assert.deepEqual(p.agents,[]);
  const connection=await chooseGroup(p,'*');
  const a=broker.register('A',()=>true,'A','codex');
  const b=broker.register('B',()=>true,'B','claude');
  for(const actor of [a,b])assert.deepEqual(await sessions(actor),[connection]);
  const response=callBrowser(b.channel,{op:'tabs',connection});
  const q=await p.next();
  assert.equal((await callBrowser(a.channel,{op:'tabs',connection})).error,'busy');
  b.close();
  assert.deepEqual(await response,{error:'revoked'});
  assert.equal((await callBrowser(a.channel,{op:'tabs',connection})).error,'busy');
  p.send({type:'response',id:q.id,result:{tabs:['old']}});
  a.close();
  assert.equal((await callBrowser(a.channel,{op:'tabs'})).error,'denied');
  const future=broker.register('new',()=>true,'new','codex');
  assert.deepEqual(await sessions(future),[connection]);
  const read=callBrowser(future.channel,{op:'tabs'});
  const fresh=await p.next();
  assert.notEqual(fresh.id,q.id);
  p.send({type:'response',id:fresh.id,result:{tabs:['new']}});
  assert.deepEqual(await read,{connection,tabs:['new']});
  const closed=once(p.socket,'close');p.socket.destroy();await closed;
  for(const actor of [future,broker.register('later',()=>true)])assert.deepEqual(await sessions(actor),[]);
});

check('provider groups use live registration, never names, guessed connections or command metadata',async t=>{
  const {broker,config}=setup(t);
  const a=broker.register('claude',()=>true,'claude','codex');
  const b=broker.register('codex',()=>true,'codex','claude');
  const fake=broker.register('codex',()=>true);
  const p=await peer(config);
  const first=await chooseGroup(p,'*:codex','all');
  const next=broker.register('future',()=>true,undefined,'codex');
  for(const actor of [a,next])assert.deepEqual(await sessions(actor),[first]);
  for(const actor of [b,fake]){
    assert.deepEqual(await sessions(actor),[]);
    assert.equal((await callBrowser(actor.channel,{op:'tabs',provider:'codex',connection:first})).error,'denied');
  }
  const second=await chooseGroup(p,'*:claude','all');
  assert.notEqual(second,first);
  let live=true;
  const added=broker.register('also new',()=>live,undefined,'claude');
  for(const actor of [b,added])assert.deepEqual(await sessions(actor),[second]);
  for(const actor of [a,next])assert.deepEqual(await sessions(actor),[]);
  const pending=callBrowser(added.channel,{op:'tabs'});
  const q=await p.next();live=false;
  p.send({type:'response',id:q.id,result:{tabs:[42]}});
  assert.equal((await pending).error,'revoked');
  assert.equal((await callBrowser(added.channel,{op:'sessions'})).error,'denied');
  assert.deepEqual(await sessions(b),[second]);
  const personal=await p.select(0);
  assert.deepEqual(await sessions(a),[personal.connection]);
  assert.deepEqual(await sessions(next),[]);
  assert.deepEqual(await sessions(b),[]);
});

check('a group does not apply to the dedicated console, unknown identifiers or missing scope',async t=>{
  const {broker,config}=setup(t);
  const actor=broker.register('A',()=>true,'A','codex'),p=await peer(config);
  for(const selection of [{run:'*',mode:'all',foundry:true},{run:'*'},{run:'*:unknown',mode:'one'}]){
    p.send({type:'select',version:1,...selection});
    assert.equal((await p.next()).type,'stop');
    assert.deepEqual(await sessions(actor),[]);
  }
});

check('one live agent, no grant by default, version mismatch and revoked pending request',async t=>{
  const {config,broker}=setup(t);
  const a=broker.register('A',()=>true),b=broker.register('B',()=>true);
  broker.register('C',()=>false);
  const p=await peer(config);
  assert.deepEqual(p.agents.map(a=>a.label),['A','B']);
  const ask=(who=a)=>callBrowser(who.channel,{op:'tabs'});
  assert.equal((await ask()).error,'denied');
  assert.equal((await p.select(0,2)).type,'stop');
  assert.equal((await p.select(0)).type,'selected');
  assert.equal((await ask(b)).error,'denied');
  const response=ask();
  const q=await p.next();
  assert.equal(q.command.op,'tabs');
  assert.equal((await ask()).error,'busy');
  a.close();
  assert.equal((await response).error,'revoked');
  assert.equal((await p.next()).type,'stop');
  assert.equal((await ask()).error,'denied');
});

check('offline diagnostics include a socket code without the channel or its path',async()=>{
  const {pipe,secret}=options();
  await assert.rejects(callBrowser(pipe+':'+secret,{op:'tabs'}),{
    message:/^browser control offline \(E[A-Z0-9_]+\)$/
  });
});

check('sessions list only my grants, including duplicate labels, without browser calls',async t=>{
  const {config,broker}=setup(t);
  const a=broker.register('A',()=>true),b=broker.register('B',()=>true);
  const p=await peer(config),other=await peer(config);
  const grant=async (p,i,browser,profile)=>{
    p.send({type:'select',version:1,run:p.agents[i].id,browser,profile,mode:'one'});
    const result=await p.next();
    assert.equal(result.type,'selected');
    return result.connection;
  };
  const first=await grant(p,0,'chrome','Рабочий');
  const second=await grant(other,0,'chrome','Рабочий');
  const ask=codexBrowserTool(a.channel).call;
  const list=()=>ask({op:'sessions'});
  assert.notEqual(first,second);
  const detail=connection=>({connection,browser:'chrome',profile:'Рабочий',mode:'one'});
  assert.deepEqual(await list(),{sessions:[first,second],browsers:[detail(first),detail(second)]});
  assert.equal((await ask({op:'capabilities'})).error,'choose-connection');
  for(const connection of ['Рабочий',first.slice(0,8),'',first+'x']){
    assert.equal((await ask({op:'tabs',connection})).error,'invalid-connection');
    assert.equal((await ask({op:'activate',tab:7,connection})).error,'invalid-connection');
  }
  for(const connection of [null,12]){
    assert.equal((await ask({op:'tabs',connection})).error,'invalid-arguments');
    assert.equal((await callBrowser(a.channel,{op:'tabs',connection})).error,'invalid-connection');
  }
  const reply=ask({op:'capabilities',connection:second});
  const request=await other.next();
  assert.deepEqual(request.command,{op:'capabilities',connection:second});
  other.send({type:'response',id:request.id,result:{browser:'chrome',profile:'Рабочий',mode:'one'}});
  assert.deepEqual(await reply,detail(second));
  const next=await grant(p,1,'edge','Личный');
  assert.deepEqual(await list(),{sessions:[second],browsers:[detail(second)]});
  const own=await callBrowser(b.channel,{op:'sessions'});
  assert.deepEqual(own.browsers,[{connection:next,browser:'edge',profile:'Личный',mode:'one'}]);
  assert.equal((await ask({op:'tabs',connection:next})).error,'denied');
  const legacy=await p.select(0);
  assert.deepEqual((await list()).browsers.at(-1),{connection:legacy.connection,browser:null,profile:null,mode:null});
  const invalid=await grant(p,0,'unknown','line\nbreak');
  assert.deepEqual((await list()).browsers.at(-1),{connection:invalid,browser:null,profile:null,mode:'one'});
});

check('no implicit routing with two profiles, no replay on disconnect',async t=>{
  const {config,broker}=setup(t);
  const a=broker.register('A',()=>true);
  const p=await peer(config),other=await peer(config);
  await p.select(0);await other.select(0);
  const ask=cmd=>callBrowser(a.channel,cmd);
  const {sessions}=await ask({op:'sessions'});
  assert.equal(sessions.length,2);
  assert.equal((await ask({op:'capabilities'})).error,'choose-connection');
  const caps=ask({op:'capabilities',connection:sessions[1]});
  const request=await other.next();
  assert.equal(request.command.op,'capabilities');
  other.send({type:'response',id:request.id,result:{mode:'one',operations:['tabs']}});
  assert.equal((await caps).mode,'one');
  assert.equal((await ask({op:'tabs'})).error,'choose-connection');
  const response=ask({op:'click',connection:sessions[0]});
  const q=await p.next();
  assert.equal(q.command.op,'click');
  p.socket.destroy();
  assert.equal((await response).error,'revoked');
  assert.equal((await ask({op:'click',connection:sessions[0]})).error,'connection-changed');
  const last=ask({op:'tabs',connection:sessions[1]});
  const next=await other.next();
  assert.equal(next.command.op,'tabs');
  other.send({type:'response',id:next.id,result:{tabs:[3]}});
  assert.deepEqual(await last,{tabs:[3],connection:sessions[1]});
});

check('a different sole browser cannot take over tab actions after discovery',async t=>{
  const {config,broker}=setup(t);
  const a=broker.register('A',()=>true);
  const ask=command=>callBrowser(a.channel,command);
  const first=await peer(config);
  const old=await first.select(0);
  const list=ask({op:'tabs'});
  const firstQuery=await first.next();
  first.send({type:'response',id:firstQuery.id,result:{tabs:[{id:7}]}});
  assert.equal((await list).connection,old.connection);
  assert.equal((await first.select(0,2)).type,'stop');
  const second=await peer(config);
  const selected=await second.select(0);
  for(const op of ['open','activate','move','moveRight','close']){
    assert.equal((await ask({op,tab:7})).error,'connection-required');
    assert.equal((await ask({op,tab:7,connection:old.connection})).error,'connection-changed');
  }
  const capabilities=ask({op:'capabilities'});
  const q=await second.next();
  assert.equal(q.command.op,'capabilities');
  second.send({type:'response',id:q.id,result:{mode:'all',connection:'wrong'}});
  const {connection}=await capabilities;
  assert.equal(connection,selected.connection);
  const action=ask({op:'activate',tab:7,connection});
  const fresh=await second.next();
  assert.equal(fresh.command.connection,connection);
  second.send({type:'response',id:fresh.id,result:{active:true}});
  assert.ok((await action).active);
  assert.notEqual((await second.select(0)).connection,connection);
  assert.equal((await ask({op:'activate',tab:7,connection})).error,'connection-changed');
});

check('ONE to ALL on the same connection requires fresh discovery, never replays the action',async t=>{
  const {config,broker}=setup(t);
  const a=broker.register('A',()=>true),b=broker.register('B',()=>true);
  const ask=codexBrowserTool(a.channel).call;
  const p=await peer(config);
  const discover=async mode=>{
    const response=ask({op:'capabilities'});
    const q=await p.next();
    assert.deepEqual(q.command,{op:'capabilities'});
    p.send({type:'response',id:q.id,result:{mode}});
    return response;
  };
  await p.select(0);
  const one=await discover('one');
  const grant=await p.select(0);
  assert.notEqual(grant.connection,one.connection);
  for(const command of [{op:'capabilities'},{op:'moveRight',domain:'mail.ru'}]){
    assert.deepEqual(await ask({...command,connection:one.connection}),{error:'connection-changed'});
  }
  assert.deepEqual(await discover('all'),{mode:'all',connection:grant.connection});
  const other=await peer(config);
  const foreign=await other.select(1);
  assert.equal((await ask({op:'tabs',connection:foreign.connection})).error,'denied');
  assert.equal((await callBrowser(b.channel,{op:'tabs',connection:grant.connection})).error,'denied');
  // A replacement could also be ambiguous. Do not choose one, even for discovery.
  await other.select(0);
  assert.equal((await ask({op:'capabilities',connection:one.connection})).error,'connection-changed');
  assert.equal((await ask({op:'capabilities'})).error,'choose-connection');
  // Without any current grant there is nothing to rediscover.
  await other.select(1);
  await p.select(1);
  assert.equal((await ask({op:'capabilities',connection:grant.connection})).error,'denied');
  assert.equal((await ask({op:'capabilities'})).error,'denied');
});

check('two consoles cannot share the dedicated browser, another profile stays independent',async t=>{
  const {config,broker}=setup(t);
  const a=broker.register('A',()=>true),b=broker.register('B',()=>true);
  const first=await peer(config),second=await peer(config),regular=await peer(config);
  const choose=async(p,i)=>{
    p.send({type:'select',version:1,run:p.agents[i].id,foundry:true});
    return p.next();
  };
  const grant=await choose(first,0);
  assert.equal(grant.type,'selected');
  assert.equal((await callBrowser(a.channel,{op:'sessions'})).browsers[0].browser,'foundry');
  assert.equal((await choose(second,1)).reason,'already-sharing');
  assert.deepEqual(await callBrowser(b.channel,{op:'sessions'}),{sessions:[]});
  assert.equal((await regular.select(1)).type,'selected');
  assert.equal((await callBrowser(b.channel,{op:'tabs',connection:grant.connection})).error,'denied');
  const active=callBrowser(a.channel,{op:'tabs',connection:grant.connection});
  assert.equal((await first.next()).type,'request');
  first.socket.destroy();
  assert.equal((await active).error,'revoked');
  assert.equal((await choose(second,1)).type,'selected');
  assert.equal((await callBrowser(b.channel,{op:'sessions'})).sessions.length,2);
});

check('invalid frames, secret and unsolicited replies cannot acquire access',async t=>{
  const {config,broker}=setup(t);
  const a=broker.register('A',()=>true);
  for(const bytes of [Buffer.from([0,0,0,0]),Buffer.from([1,0,2,0]),Buffer.from([1,0,0,0,91])]){
    const s=connect(pipePath(config.pipe));s.on('error',()=>{});
    const closed=new Promise(r=>s.on('close',r));
    s.write(bytes);await closed;
  }
  const p=await peer(config);
  await p.select(0);
  assert.equal((await callBrowser(config.pipe+':'+random(32),{op:'tabs'})).error,'denied');
  const closed=once(p.socket,'close');
  p.send({type:'response',id:randomUUID(),result:{tabs:[4]}});
  await closed;
  assert.equal((await callBrowser(a.channel,{op:'tabs'})).error,'denied');
});

check('stream returns a reply per line, then stops before a buffered action after a refusal',async t=>{
  const {broker,config}=setup(t);
  const a=broker.register('A',()=>true);
  const p=await peer(config);
  const {connection}=await p.select(0);
  const cli=fileURLToPath(new URL('../../src/cli/achat.mjs',import.meta.url));
  const child=spawn(process.execPath,[cli,'browser','--stream'],
    {env:{...process.env,ACHAT_BROWSER_CHANNEL:a.channel},windowsHide:true});
  const done=once(child,'close');
  let output='';
  child.stdout.on('data',b=>output+=b);
  child.stdin.write('{"op":"ta');
  child.stdin.end('bs"}\r\n{"op":"read"}\n{"op":"click"}\n');
  for(const [op,result] of [['tabs',{tabs:[]}],['read',{error:'denied'}]]){
    const q=await p.next();
    assert.equal(q.command.op,op);
    p.send({type:'response',id:q.id,result});
  }
  assert.equal((await done)[0],4);
  assert.deepEqual(output.trim().split('\n').map(line=>JSON.parse(line)),[{tabs:[],connection},{error:'denied'}]);
  a.close();
  assert.equal((await p.next()).type,'stop');
});

check('Codex browser tool uses only the active turn and the current grant',async t=>{
  const root=scratch('browser-dynamic');
  t.after(()=>cleanup(root));
  const {config,broker}=setup(t);
  const a=broker.register('A',()=>true);
  const b=broker.register('B',()=>true);
  const p=await peer(config);
  const log=join(root,'rpc.log');
  const spec=codexBrowserTool(a.channel).spec;
  const open=async (registration,resume)=>{
    let finish,reply;
    const session=codexDriver().open({
      cwd:root,executable:fileURLToPath(new URL('./stand-in-codex.mjs',import.meta.url)),
      permissions:'ask',env:{...process.env,STANDIN_LOG:log},model:'standin-large',resume,
      browserTool:registration && codexBrowserTool(registration.channel),
    },(type,data)=>{
      if(type==='text' && data.done && data.channel==='answer')reply=data.text;
      if(type==='turn-completed')finish();
    });
    const {sessionId}=await session.ready;
    return {sessionId,close:()=>session.close(),async request(overrides={}){
      const done=new Promise(resolve=>{finish=resolve});
      const text='browser-call '+JSON.stringify({tool:spec.name,namespace:null,arguments:{op:'tabs'},...overrides});
      reply=null;
      session.send(text);
      await done;
      return JSON.parse(reply);
    }};
  };
  const error=reply=>JSON.parse(reply.contentItems[0].text).error;
  const first=await open(a);
  try {
    const start=readFileSync(log,'utf8').trim().split('\n').map(JSON.parse).find(x=>x.method==='thread/start');
    assert.equal(start.params.sandbox,'workspace-write');
    assert.equal(start.params.approvalPolicy,'untrusted');
    assert.deepEqual(start.params.dynamicTools,[spec]);
    assert.ok(!JSON.stringify(start).includes(a.channel.split(':')[1]));
    assert.equal(error(await first.request({arguments:{op:'capabilities'}})),'denied');
    assert.equal(error(await first.request()),'denied');
    const {connection}=await p.select(0);
    for(const bad of [{threadId:'wrong'},{turnId:'old'},{namespace:'foreign'},{tool:'other'}])
      assert.ok((await first.request(bad)).error);
    for(const args of [{op:'execute'},{op:'tabs',token:'x'},{op:'inspect',tab:'1'},{op:'fill',text:'a'.repeat(32769)},
      {op:'open',active:'true'},{op:'move',index:1.2},{op:'moveRight',domain:['mail.ru']}])
      assert.equal(error(await first.request({arguments:args})),'invalid-arguments');
    for(const args of [{op:'capabilities'},{op:'tabs',domain:'mail.ru',offset:80},
      {op:'open',text:'https://example.test',windowId:41,active:false},{op:'activate',tab:7},
      {op:'move',tab:7,index:-1},{op:'moveRight',domain:'mail.ru'},{op:'inspect',tab:7,limit:0},
      {op:'close',tab:7,site:'https://mail.ru',documentKey:'current'}]){
      const reply=first.request({arguments:{...args,connection}});
      const msg=await p.next();
      assert.deepEqual(msg.command,{...args,connection});
      p.send({type:'response',id:msg.id,result:{ok:true}});
      assert.equal((await reply).success,true);
    }
    const active=first.request();
    const q=await p.next();
    assert.deepEqual(q.command,{op:'tabs'});
    p.send({type:'response',id:q.id,result:{tabs:[42]}});
    assert.deepEqual(await active,{success:true,contentItems:[{type:'inputText',text:JSON.stringify({tabs:[42],connection})}]});
    const pending=first.request();
    await p.next();
    a.close();
    assert.equal(error(await pending),'revoked');
    assert.equal((await p.next()).type,'stop');
  } finally {await first.close()}
  const resumed=await open(b,first.sessionId);
  try {
    assert.equal(error(await resumed.request()),'denied');
    const resume=readFileSync(log,'utf8').trim().split('\n').map(JSON.parse).find(x=>x.method==='thread/resume');
    assert.equal(resume.params.dynamicTools,undefined);
    await p.select(1);
    const active=resumed.request();
    const q=await p.next();
    p.send({type:'response',id:q.id,result:{tabs:[]}});
    assert.equal((await active).success,true);
  } finally {await resumed.close()}
  const disabled=await open(null,first.sessionId);
  try {assert.ok((await disabled.request()).error)} finally {await disabled.close()}
});

check('Manager replaces run tokens on resume and keeps only member and group selections',async()=>{
  const root=scratch('browser-manager'),repo=join(root,'workspace');
  mkdirSync(repo);
  const channels=[],tools=[],instructions=[];
  // The in-memory driver never creates a native provider session or registry.
  const driver={...fakeDriver(),id:'codex',open(opts){
    channels.push(opts.env.ACHAT_BROWSER_CHANNEL);
    tools.push(opts.browserTool);
    instructions.push(opts.instructions);
    return {ready:Promise.resolve({sessionId:opts.resume||randomUUID(),model:'large'}),
      close:async()=>{},isIdle:()=>true,interrupt:async()=>{}};
  }};
  const manager=await openManager({home:join(root,'data'),drivers:{codex:driver},
    env:{...process.env,ACHAT_BROWSER_CHANNEL:'foreign'}});
  try{
    assert.equal(manager.env.ACHAT_BROWSER_CHANNEL,undefined);
    assert.equal(manager.browser,undefined);
    const config=options();
    manager.browser=new BrowserBroker(config);
    const project=manager.saveProject({name:'Lab',paths:[repo]});
    const chat=await manager.createChat({projectId:project.id,name:'Tab',agents:[
      {id:'owner',name:'Lead',provider:'codex',model:'large',prompt:'',coordinator:true,permissions:'full'}
    ]});
    await manager.startChat(chat.id);
    const p=await peer(config);
    assert.equal(p.agents.length,1);
    assert.match(p.agents[0].label,/^owner \/ codex \/ [0-9a-f]{8} \/ Lab \/ Tab \/ Lead$/);
    assert.ok(channels[0]);
    assert.equal(tools[0],undefined);
    assert.ok(!JSON.stringify(manager.snapshot()).includes(channels[0]));
    const {connection}=await p.select(0);
    const cli=fileURLToPath(new URL('../../src/cli/achat.mjs',import.meta.url));
    const child=spawn(process.execPath,[cli,'browser','--stdin','--chat',chat.store],
      {env:{...process.env,ACHAT_BROWSER_CHANNEL:channels[0]},windowsHide:true});
    let output='';
    child.stdout.on('data',b=>output+=b);
    const done=once(child,'close');
    child.stdin.end('{"op":"tabs"}');
    const query=await p.next();
    p.send({type:'response',id:query.id,result:{tabs:[{id:9}]}});
    assert.equal((await done)[0],0);
    assert.deepEqual(JSON.parse(output),{tabs:[{id:9}],connection});
    const saved=await durable(await peer(config));
    const bound=await saved.select(saved.agents[0].id);
    await manager.stopChat(chat.id);
    assert.equal((await p.next()).type,'stop');
    await manager.startChat(chat.id);
    assert.notEqual(channels[0],channels[1]);
    assert.match(instructions[1],/agents_chat_browser/);
    for(const text of [...instructions,tools[1].spec.description]){
      assert.match(text,/Use capabilities/);
      assert.match(text,/sessions.*browser.*profile label.*Stop on denied.*confirm the connection prefix/);
      assert.match(text,/connection-changed.*capabilities without connection.*recheck browser and target.*never replay/i);
      assert.doesNotMatch(text,/Start with (browser )?tabs/i);
    }
    assert.equal((await callBrowser(channels[0],{op:'tabs'})).error,'denied');
    assert.deepEqual(await sessions({channel:channels[1]}),[bound.connection]);
    const group=await chooseGroup(p,'*:codex');
    assert.deepEqual(await sessions({channel:channels[1]}),[bound.connection,group]);
    await manager.stopChat(chat.id);
    await manager.startChat(chat.id);
    assert.deepEqual(await sessions({channel:channels[2]}),[bound.connection,group]);
    assert.equal((await callBrowser(channels[1],{op:'sessions'})).error,'denied');
  }finally{
    try{await manager.close({stopAgents:true})}finally{cleanup(root);assert.equal(existsSync(root),false)}
  }
});
