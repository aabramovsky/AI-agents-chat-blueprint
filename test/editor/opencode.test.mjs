import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { cleanup, scratch } from '../core/helpers.mjs';
import { opencodeDriver } from '../../src/editor/providers/opencode.mjs';
import { OpenCodeTurn } from '../../src/editor/providers/opencode-events.mjs';
import { OpenCodeSession } from '../../src/editor/providers/opencode-session.mjs';
import { openCodeConfiguration } from '../../src/editor/providers/opencode-policy.mjs';
import { createOpenCodeProfile } from '../../src/editor/providers/opencode-profile.mjs';
import { OpenCodeHttpError, startOpenCodeServer } from '../../src/editor/providers/opencode-transport.mjs';

const executable=process.env.ACHAT_TEST_OPENCODE_EXE??(process.platform==='win32'?'':null);
const real={skip:!executable||!existsSync(executable)?'OpenCode 2.5.1 test executable unavailable':false,timeout:80000};
const modelId='fixture/fixture-model';
const defaultTokenCounts={input:8,output:5,reasoning:2,cache:{read:4,write:0}};

async function until(check, message='Timed out waiting for OpenCode') {
  for (let i=0;i<160;i++) {
    const result=await check();
    if (result) return result;
    await delay(50);
  }
  throw new Error(message);
}

async function fixture(t,{intercept,connected=true}={}) {
  const root=scratch('opencode'), dataDir=path.join(root,'editor-profile'), cwd=path.join(root,'project');
  mkdirSync(cwd);
  const calls=[], sessions=new Set(), processes=[], nativeServers=[], subscriptions=[];
  const file=path.join(cwd,'tool-proof.txt');
  const upstream=createServer(async(req,res)=>{
    if (req.url!=='/v1/chat/completions') { res.writeHead(404);res.end();return; }
    let input='';
    for await (const chunk of req) input+=chunk;
    const data=JSON.parse(input), last=data.messages.at(-1);
    const text=last?.role==='user'?JSON.stringify(last.content):'';
    const slow=text.includes('fixture-slow');
    const question=text.includes('fixture-question');
    const write=text.includes('fixture-write');
    const call={model:data.model,slow,write,instructions:input.includes('owner instruction fixture')};
    if (last?.role==='tool') call.toolResult=last.content;
    calls.push(call);
    res.writeHead(200,{'content-type':'text/event-stream'});
    const id='fixture-'+calls.length;
    const send=value=>res.write('data: '+JSON.stringify({id,object:'chat.completion.chunk',model:data.model,created:1,...value})+'\n\n');
    if (question) {
      const args={questions:[{header:'Color',question:'Which colors?',multiple:true,
        options:[{label:'Red',description:'First'},{label:'Blue',description:'Second'}]},
        {header:'Name',question:'Which name?',options:[{label:'Example',description:'First'}]}]};
      send({choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id,type:'function',
        function:{name:'question',arguments:JSON.stringify(args)}}]},finish_reason:null}]});
    } else if (write) {
      const args={path:file,content:text.includes('fixture-write-allowed')?'approved once':'unauthorized change'};
      send({choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id,type:'function',
        function:{name:'write',arguments:JSON.stringify(args)}}]},finish_reason:null}]});
    } else {
      send({choices:[{index:0,delta:{role:'assistant',content:'Fixture answer'},finish_reason:null}]});
    }
    if (slow) {
      const timer=setTimeout(()=>res.end(),15000);
      res.once('close',()=>{clearTimeout(timer);call.aborted=!res.writableEnded;});
      return;
    }
    send({choices:[{index:0,delta:{},finish_reason:(question||write)?'tool_calls':'stop'}]});
    send({choices:[],usage:{prompt_tokens:12,completion_tokens:7,total_tokens:19,
      prompt_tokens_details:{cached_tokens:4},completion_tokens_details:{reasoning_tokens:2}}});
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    for (const child of processes) if (child.exitCode===null&&child.signalCode===null) child.kill();
    await Promise.all(nativeServers.map(server=>server.exited));
    await Promise.all([...sessions].map(session=>session.close()));
    upstream.closeAllConnections();
    await new Promise(resolve=>upstream.close(resolve));
    cleanup(root);
  });
  const modelOrigin='http://127.0.0.1:'+upstream.address().port+'/v1';
  const model=(id)=>({id,name:id,family:'fixture',release_date:'2026-01-01',last_updated:'2026-01-01',
    attachment:false,reasoning:false,tool_call:true,temperature:true,open_weights:false,
    modalities:{input:['text'],output:['text']},limit:{context:65536,output:1024},cost:{input:1,output:2}});
  const models=path.join(root,'models.json');
  writeFileSync(models,JSON.stringify({fixture:{id:'fixture',name:'Fixture',env:['FIXTURE_LOCAL_KEY'],api:modelOrigin,doc:modelOrigin,
    npm:'@ai-sdk/openai-compatible',models:{'fixture-model':model('fixture-model'),'other-model':model('other-model')}}}));
  const providerModel={type:'chat',compatibility:{streamUsage:true},limit:{context:65536,output:1024},cost:{input:1,output:2}};
  // Only this injected launcher can connect the driver to the synthetic registry and endpoint.
  const startNative=async (file,dir,configuration)=>{
    const server=await startOpenCodeServer(file,dir,{
      ...configuration,model:{providerID:'fixture',model:'fixture-model'},
      providers:{fixture:{name:'Fixture',package:'@opencode/ai/providers/openai-compatible',
        env:['FIXTURE_LOCAL_KEY'],settings:{baseURL:modelOrigin},models:{'fixture-model':providerModel,'other-model':providerModel}}},
    },{
      spawnProcess(command,args,options){
        const env={...options.env,OPENCODE_DISABLE_MODELS_FETCH:'1',OPENCODE_MODELS_PATH:models,
          HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'localhost,127.0.0.1'};
        if (connected) env.FIXTURE_LOCAL_KEY='synthetic';
        const child=spawn(command,args,{...options,env});
        processes.push(child);
        return child;
      },
    });
    nativeServers.push(server);
    return server;
  };
  const driver=opencodeDriver({dataDir,startServer:async (...args)=>{
    const server=await startNative(...args);
    return {...server,
      api:intercept?(method,url,options)=>intercept(server,method,url,options):server.api,
      events(signal){
        const subscription=new AbortController();
        subscriptions.push(subscription);
        return server.events(AbortSignal.any([signal,subscription.signal]));
      },
    };
  }});
  const open=(options={})=>{
    const events=[];
    const session=driver.open({cwd,executable,model:modelId,permissions:'ask',instructions:'owner instruction fixture',...options},
      (type,data)=>events.push({type,data}));
    sessions.add(session);
    return {session,events};
  };
  return {root,cwd,dataDir,file,driver,open,calls,processes,subscriptions,startNative};
}

test('isolated environment and neutral cwd preserve one profile identity across invocations',()=>{
  const root=scratch('opencode-profile');
  const before=createOpenCodeProfile(root,openCodeConfiguration),after=createOpenCodeProfile(root,openCodeConfiguration);
  try {
    assert.equal(before.profileId,after.profileId);
    assert.equal(before.env.XDG_DATA_HOME,after.env.XDG_DATA_HOME);
    assert.notEqual(before.env.HOME,after.env.HOME);
    assert.notEqual(before.cwd,after.cwd);
    for (const key of ['OPENAI_API_KEY','ANTHROPIC_API_KEY','NODE_OPTIONS','BUN_OPTIONS','ACHAT_HOME','OPENCODE_CONFIG_CONTENT','OPENCODE_SERVER_PASSWORD'])
      assert.equal(Object.hasOwn(before.env,key),false);
    assert.equal(before.env.OPENCODE_CONFIG_PROJECT_DISABLE,'1');
  } finally { before.close();after.close();cleanup(root); }
});

test('OpenCode activity starts on a sequenced execution for this session, never on a replay',()=>{
  const signals=[];
  const session={id:'session',selected:{},emit:(type,data)=>signals.push({type,...data})};
  const start=(id,sessionID,seq)=>OpenCodeSession.prototype.onEvent.call(session,{
    id,type:'session.execution.started',data:{sessionID},durable:{aggregateID:sessionID,seq},
  });
  start('other','foreign',1);
  start('one','session',2);
  start('replay','session',2);
  assert.deepEqual(signals,[{type:'turn-started',turnId:'one'},{type:'thinking',turnId:'one'}]);
  session.turn=null;
  start('unproven','session',null);
  assert.equal(signals.filter(e=>e.type==='thinking').length,1);
});

test('OpenCode requires both a proven execution and its own sequenced step for activity',()=>{
  const signals=[];
  const session={id:'session',selected:{},approvals:new Set(),emit:(type,data)=>{
    if(type==='thinking') signals.push(data.turnId);
  }};
  const send=(type,id,seq,aggregateID='session')=>OpenCodeSession.prototype.onEvent.call(session,{
    type,id,data:{sessionID:'session',assistantMessageID:id},
    ...(seq!==undefined&&{durable:{aggregateID,seq}}),
  });
  const step=(...args)=>send('session.step.started',...args);
  send('session.execution.started','unconfirmed');
  step('msg_first');
  step('msg_second',1);
  assert.deepEqual(signals,[]);
  send('session.execution.started','confirmed',2);
  step('msg_live');
  step('msg_live',3,'other');
  step('msg_live',2);
  assert.deepEqual(signals,['confirmed']);
  step('msg_live',3);
  step('msg_live',4);
  step('msg_next',5);
  assert.deepEqual(signals,['confirmed','confirmed','confirmed']);
  send('session.step.failed','msg_closed',6);
  step('msg_closed',7);
  step('msg_gap',9);
  step('msg_detached',10);
  assert.deepEqual(signals,['confirmed','confirmed','confirmed']);
});

test('OpenCode step price distinguishes an explicit zero from absent pricing, with no duplicated steps',()=>{
  const model={providerID:'fixture',id:'fixture-model'};
  const assemble=(prices,cost)=>{
    const turn=new OpenCodeTurn('msg_fixture',()=>{},{...model,cost:prices});
    turn.accept({type:'session.step.started',data:{assistantMessageID:'msg_one',model},durable:{seq:7}});
    const ended={type:'session.step.ended',data:{assistantMessageID:'msg_one',tokens:defaultTokenCounts,cost},durable:{seq:8}};
    turn.accept(ended);turn.accept(ended);
    return turn.result('ok');
  };
  assert.deepEqual(assemble([{input:0,output:0,cache:{read:0,write:0}}],0),{
    turnId:'msg_fixture',outcome:'ok',model:modelId,usage:{input:12,cached:4,output:7,reasoning:2},costUsd:0,costSource:'verified-zero',
  });
  assert.equal(assemble([{input:0,output:0}],0).costSource,undefined);
  assert.equal(assemble([{input:0,output:0,tier:5,cache:{read:0}}],0).costUsd,undefined);
  assert.equal(assemble([],0.25).costSource,'reported');
  const partial=new OpenCodeTurn('msg_fixture',()=>{},model);
  partial.accept({type:'session.step.ended',data:{assistantMessageID:'msg_a',tokens:defaultTokenCounts,cost:0.25}});
  partial.accept({type:'session.step.failed',data:{assistantMessageID:'msg_b'}});
  assert.equal(partial.result('failed').costUsd,undefined);
});

test('a competing listener receives no request or Basic password', {
  skip:process.platform!=='win32'?'Windows TCP ownership test':false, timeout:18000,
}, async t=>{
  const root=scratch('opencode-listener');
  const file=path.join(root,'pretend-cli.mjs');
  writeFileSync(file,'setTimeout(()=>{},30000);');
  let requests=0;
  const foreign=createServer((_req,res)=>{requests++;res.end('{}');});
  t.after(async()=>{
    foreign.closeAllConnections();
    if (foreign.listening) await new Promise(resolve=>foreign.close(resolve));
    cleanup(root);
  });
  let ownedChild;
  await assert.rejects(startOpenCodeServer(file,path.join(root,'profile'),openCodeConfiguration,{
    spawnProcess(binary,args,options){
      const port=Number(args[args.indexOf('--port')+1]);
      foreign.listen(port,'127.0.0.1');
      ownedChild=spawn(binary,args,options);
      return ownedChild;
    },
  }), /server did not become ready/);
  assert.equal(requests,0);
  assert.ok(ownedChild.exitCode!==null||ownedChild.signalCode!==null);
});

test('native discovery, exact model, two sessions, interrupt, usage and restart',real,async t=>{
  const f=await fixture(t);
  assert.equal((await f.driver.discover({executable:path.join(f.root,'absent.exe')})).ok,false);
  const found=await f.driver.discover({executable});
  assert.ok(found.ok);
  assert.deepEqual(found.models.find(model=>model.id===modelId),{
    id:modelId,label:'Fixture / fixture-model',efforts:[],defaultEffort:null,isDefault:true,free:false,connected:true,
  });
  assert.equal(await f.driver.readLimits({executable}),null);
  assert.deepEqual(f.calls,[]);
  const one=f.open(),two=f.open();
  const [first,second]=await Promise.all([one.session.ready,two.session.ready]);
  assert.notEqual(first.sessionId,second.sessionId);
  assert.equal(first.profileId,second.profileId);
  assert.equal(one.session.server,two.session.server);
  assert.equal((await one.session.sendTracked('unsupported',[{}],{inputId:'msg_files'})).status,'rejected');
  assert.equal((await one.session.sendTracked('fixture-slow',[],{inputId:'msg_slow'})).threadId,first.sessionId);
  await until(()=>f.calls.some(call=>call.slow));
  assert.equal(one.session.canSendInline(),false);
  assert.deepEqual(await one.session.interrupt(),{interrupted:true});
  await one.session.waitForIdle(AbortSignal.timeout(8000));
  await until(()=>f.calls.some(call=>call.slow&&call.aborted));
  assert.equal(one.events.find(event=>event.type==='turn-completed').data.outcome,'interrupted');
  await one.session.close();
  assert.deepEqual(await two.session.sendTracked('fixture text',[],{inputId:'msg_text'}),{
    status:'accepted',threadId:second.sessionId,turnId:'msg_text',
  });
  await two.session.waitForIdle(AbortSignal.timeout(8000));
  assert.equal(two.events.find(event=>event.type==='text'&&event.data.done).data.text,'Fixture answer');
  const {measurement,...completed}=two.events.find(event=>event.type==='turn-completed').data;
  assert.equal(measurement.execution,'started');
  assert.deepEqual(measurement.calls.map(c=>[c.model,c.usage,c.write]),[[modelId,completed.usage,defaultTokenCounts.cache.write]]);
  assert.deepEqual(completed,{
    turnId:'msg_text',outcome:'ok',model:modelId,contextWindow:{used:12,limit:65536},
    usage:{input:12,cached:4,output:7,reasoning:2},costUsd:0.000022,costSource:'reported',
  });
  assert.ok(f.calls.every(call=>call.instructions));
  await two.session.close();
  const resumed=f.open({resume:second.sessionId,profileId:second.profileId});
  assert.deepEqual(await resumed.session.ready,second);
  assert.equal((await resumed.session.lookupInput('msg_text')).status,'accepted');
  assert.equal((await resumed.session.lookupInput('msg_files')).status,'unknown');
  for (const options of [{resume:second.sessionId,profileId:'different'},{resume:'ses_not_present',profileId:second.profileId}])
    await assert.rejects(f.open(options).session.ready,{code:'resume-failed'});
  await resumed.session.close();
  assert.ok(f.processes.every(child=>child.exitCode!==null||child.signalCode!==null));
});

test('native question forms return choices to the same OpenCode execution and support dismissal',real,async t=>{
  let offline=true, checksOffline=true, attempts=0, terminalProbe=false;
  const f=await fixture(t,{intercept:async(server,method,url,options)=>{
    if (offline && method==='POST' && url.endsWith('/reply')) { attempts++; throw new Error('offline'); }
    if (checksOffline && method==='GET' && url.includes('/form/')) throw new Error('offline');
    const result=await server.api(method,url,options);
    if (terminalProbe && method==='GET' && url.includes('/form/'))
      return {data:{...result.data,state:{status:'answered',answer:{q0:['Red'],q1:'Custom'}}}};
    if (url.includes('/form/') && (method==='POST' || method==='DELETE')) {
      attempts++;
      throw new Error('HTTP reply lost after commit');
    }
    return result;
  }});
  let {session,events}=f.open();
  const {sessionId:id,profileId}=await session.ready;
  const binding={id,profileId,cwd:f.cwd};
  t.diagnostic('Isolated OpenCode '+profileId+' '+id);
  try {
    // Reopen the exact old profile. Upgrading must change only the question rule.
    const expected=session.permissions;
    await session.request('PATCH',session.endpoint,{body:{permissions:expected.filter(p=>p.action!=='question')}});
    await session.close();
    ({session,events}=f.open({resume:id,profileId}));
    assert.equal((await session.ready).sessionId,id);
    assert.deepEqual((await session.request('GET',session.endpoint)).data.permissions,expected);
    for(const i of [0,1]){
      await session.sendTracked('fixture-question',[],{inputId:'msg_question'+i});
      const request=await until(()=>events.filter(e=>e.type==='question')[i]?.data,'No form. Events: '+events.map(e=>e.type));
      assert.equal(request.fields[0].multiple,true);
      assert.equal(request.fields[1].other,true);
      if (!i) {
        await assert.rejects(request.reply([['Red'],['Custom']]),{questionUnknown:true,questionProbe:false});
        await assert.rejects(request.reply([['Red'],['Custom']]),{questionUnknown:true,questionProbe:true});
        assert.equal(attempts,1);
        checksOffline=false;
        terminalProbe=true;
        await assert.rejects(request.reply(null),{previousQuestionClosed:true});
        assert.equal(attempts,1,'no skip on a terminal probe');
        terminalProbe=false;
        await assert.rejects(request.reply([['Red'],['Custom']]),{questionPending:true});
        assert.equal(attempts,2);
        offline=false;
      }
      await request.reply(i?null:[['Red','Blue'],['Custom']]);
      await until(()=>events.filter(e=>e.type==='turn-completed')[i]);
      assert.match(JSON.stringify(f.calls.at(-1).toolResult),i?/User skipped the question/:/Red, Blue.*Custom/s);
    }
    assert.equal(events.filter(e=>e.type==='approval').length,0);
    assert.equal(events.filter(e=>e.type==='question-closed').length,2);
    assert.equal(attempts,4,'no replay on lost receipts for either answer or skip');
  } finally {
    await session.close();
    assert.equal(await f.driver.deleteSession({executable,binding}),true);
    t.diagnostic('Verified deleted '+id);
  }
});

test('native deletion checks profile and attachment and leaves a second OpenCode session resumable',real,async t=>{
  const f=await fixture(t);
  const first=f.open(), other=f.open();
  const a=await first.session.ready, b=await other.session.ready;
  const binding={id:a.sessionId,profileId:a.profileId,cwd:f.cwd};
  const remove=changes=>f.driver.deleteSession({executable,binding:{...binding,...changes}});
  assert.equal(await remove({}),false);
  await first.session.close();
  assert.equal(await remove({profileId:'another-profile'}),false);
  assert.equal(await remove({}),true);
  await assert.rejects(f.open({resume:a.sessionId,profileId:a.profileId}).session.ready,{code:'resume-failed'});
  await other.session.close();
  const resumed=f.open({resume:b.sessionId,profileId:b.profileId});
  assert.deepEqual(await resumed.session.ready,b);
  await resumed.session.close();
});

test('native policy ignores project extensions and asks for each write across resume',real,async t=>{
  const f=await fixture(t);
  const marker=path.join(f.root,'extension-ran');
  mkdirSync(path.join(f.cwd,'.opencode','plugins'),{recursive:true});
  writeFileSync(path.join(f.cwd,'.opencode','plugins','fixture.mjs'),
    `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'ran'); export default async()=>({});\n`);
  writeFileSync(path.join(f.cwd,'opencode.json'),JSON.stringify({permissions:[{action:'*',resource:'*',effect:'allow'}],
    agents:{build:{permissions:[{action:'edit',resource:'*',effect:'allow'}]}}}));
  const first=f.open();
  const info=await first.session.ready;
  const runWrite=async (member,text,id)=>{
    assert.equal((await member.session.sendTracked(text,[],{inputId:id})).status,'accepted');
    return until(()=>member.events.filter(event=>event.type==='approval').at(-1), 'No approval for a model-requested write');
  };
  const request=await runWrite(first,'fixture-write-allowed','msg_write_once');
  assert.equal(request.data.title,'edit');
  assert.equal(existsSync(f.file),false);
  assert.equal(existsSync(marker),false);
  await assert.rejects(first.session.approve(request.data.approvalId,'always'));
  await assert.rejects(first.session.approve('per_wrong','allow'));
  await first.session.approve(request.data.approvalId,'allow');
  await first.session.waitForIdle(AbortSignal.timeout(10000));
  assert.equal(readFileSync(f.file,'utf8'),'approved once');
  const once=request.data.approvalId;
  await first.session.sendTracked('fixture-write-denied',[],{inputId:'msg_write_again'});
  const again=await until(()=>first.events.find(event=>event.type==='approval'&&event.data.approvalId!==once));
  assert.equal(readFileSync(f.file,'utf8'),'approved once');
  await first.session.approve(again.data.approvalId,'deny');
  await first.session.waitForIdle(AbortSignal.timeout(10000));
  assert.equal(readFileSync(f.file,'utf8'),'approved once');
  await first.session.close();

  const resumed=f.open({resume:info.sessionId,profileId:info.profileId});
  assert.deepEqual(await resumed.session.ready,info);
  const after=await runWrite(resumed,'fixture-write-denied','msg_resumed_write');
  assert.equal(readFileSync(f.file,'utf8'),'approved once');
  await resumed.session.approve(after.data.approvalId,'deny');
  await resumed.session.waitForIdle(AbortSignal.timeout(10000));
  assert.equal(readFileSync(f.file,'utf8'),'approved once');
  assert.equal(existsSync(marker),false);
  const key=resumed.session.location.project.id, route=resumed.session.endpoint;
  await resumed.session.close();

  // A separate, deliberately permissive test client plants a project grant.
  // The production driver neither creates nor deletes it.
  const outside=await f.startNative(executable,f.dataDir,{
    ...openCodeConfiguration,policies:openCodeConfiguration.policies.filter(rule=>rule.action!=='experimental.permission.save'),
  });
  try {
    await outside.api('POST',route+'/permission',{body:{action:'edit',resources:['tool-proof.txt'],save:['*']}});
    const pending=(await outside.api('GET',route+'/permission')).data[0];
    assert.ok(pending);
    await outside.api('POST',route+'/permission/'+pending.id+'/reply',{body:{decision:'always'}});
    assert.ok((await outside.api('GET','/api/permission/saved?projectID='+key)).data.length);
  } finally { await outside.close(); }
  await assert.rejects(f.open({resume:info.sessionId,profileId:info.profileId}).session.ready,error=>
    error.code==='resume-failed'&&/saved permissions/.test(error.cause?.message));
  await assert.rejects(f.open().session.ready,error=>error.code==='start-failed'&&/saved permissions/.test(error.cause?.message));
});

test('native prompt guard runs again after acquiring a socket, before sent',real,async t=>{
  const f=await fixture(t);
  const {session}=f.open();
  await session.ready;
  let checks=0,sent=0;
  const trace={attempt(){sent++;return {report(){}};}};
  const denied=await session.sendTracked('this must not leave',[],{inputId:'msg_guard',trace,
    beforePrompt(){ if (++checks===2) throw Error('target closed'); }});
  assert.equal(denied.status,'rejected');
  assert.equal(checks,2);
  assert.equal(sent,0);
  assert.equal(f.calls.length,0);
  assert.ok(session.isIdle());
  const ok=await session.sendTracked('hello',[],{inputId:'msg_okay',trace,beforePrompt(){checks++;}});
  assert.equal(ok.status,'accepted');
  assert.equal(checks,4);
  assert.equal(sent,1);
  await until(()=>session.isIdle());
  assert.equal(f.calls.length,1);
});

test('native prompt recovery checks the inbox and history without replay',real,async t=>{
  const counts=new Map();
  const f=await fixture(t,{intercept:async(server,method,url,options)=>{
    const id=options?.body?.id;
    if (method!=='POST'||!url.endsWith('/prompt')) return server.api(method,url,options);
    counts.set(id,(counts.get(id)??0)+1);
    if (id==='msg_rejected') throw new OpenCodeHttpError(409,'ConflictError');
    if (id==='msg_inbox') {
      // Hold it in native inbox to test the boundary before delivery.
      await server.api(method,url,{...options,body:{...options.body,resume:false}});
      throw new Error('Fixture lost the prompt ACK');
    }
    const answer=await server.api(method,url,options);
    if (id==='msg_history') {
      const message=url.replace(/\/prompt$/,'/message/'+id);
      await until(async()=>server.api('GET',message,{signal:options.signal}).then(v=>v.data,()=>null));
      throw new Error('Fixture lost the prompt ACK after delivery');
    }
    return answer;
  }});
  const {session}=f.open();
  const info=await session.ready;
  assert.equal((await session.sendTracked('fixture text',[],{inputId:'msg_rejected'})).status,'rejected');
  assert.equal((await session.lookupInput('msg_rejected')).status,'unknown');
  assert.equal((await session.sendTracked('fixture text',[],{inputId:'msg_history'})).status,'unknown');
  assert.equal((await session.lookupInput('msg_history')).status,'accepted');
  await session.waitForIdle(AbortSignal.timeout(8000));
  assert.equal((await session.sendTracked('fixture queued',[],{inputId:'msg_inbox'})).status,'unknown');
  assert.deepEqual(await session.lookupInput('msg_inbox'),{status:'accepted',threadId:info.sessionId,turnId:'msg_inbox'});
  await assert.rejects(session.close(),{code:'stop-unconfirmed'});
  f.processes.at(-1).kill();
  await until(()=>session.closed);
  await session.close();
  const resumed=f.open({resume:info.sessionId,profileId:info.profileId}).session;
  assert.deepEqual(await resumed.ready,info);
  assert.equal((await resumed.lookupInput('msg_inbox')).status,'accepted');
  assert.equal((await resumed.lookupInput('msg_history')).status,'accepted');
  assert.equal(counts.get('msg_inbox'),1);
  assert.equal(counts.get('msg_history'),1);
  assert.equal(f.calls.length,1);
});

test('native OpenCode: missed start keeps a delivered suffix and cannot acknowledge a lost prompt RPC',real,async t=>{
  let settle;
  const held=new Promise(resolve=>{ settle=resolve; });
  const f=await fixture(t,{intercept:async(server,method,url,options)=>{
    const result=await server.api(method,url,options);
    if (method==='POST'&&url.endsWith('/prompt')&&options.body.id==='msg_lost') {
      await held;
      throw new Error('Synthetic lost acknowledgement');
    }
    return result;
  }});
  const {session,events}=f.open();
  await session.ready;
  const onEvent=session.onEvent.bind(session);
  let skipped=0;
  session.onEvent=event=>{
    if (event.type==='session.execution.started') { skipped++; return; }
    onEvent(event);
  };
  const submit=session.sendTracked('fixture text',[],{inputId:'msg_lost'});
  try {
    await until(()=>events.some(e=>e.type==='turn-completed'));
    assert.equal(skipped,1);
    assert.equal(events.some(e=>e.type==='turn-started'||e.type==='input-delivered'),false);
    assert.equal(events.find(e=>e.type==='text'&&e.data.done).data.text,'Fixture answer');
    const done=events.find(e=>e.type==='turn-completed').data;
    assert.equal(done.incomplete,true);
    assert.equal(done.usage.input,12);
    assert.equal(session.isIdle(),false);
    assert.equal(session.flight.replyPending,true);
  } finally { settle(); }
  assert.equal((await submit).status,'unknown');
  assert.equal(session.inputBlock().kind,'input');
  assert.equal((await session.sendTracked('blocked',[],{inputId:'msg_next'})).status,'rejected');
  assert.equal((await session.lookupInput('msg_lost')).status,'accepted');
  assert.equal(session.isIdle(),true);
  assert.equal(session.inputBlock(),null);
  session.onEvent=onEvent;
  assert.equal((await session.sendTracked('fixture text',[],{inputId:'msg_next'})).status,'accepted');
  await session.waitForIdle(AbortSignal.timeout(8000));
  assert.equal(f.calls.length,2);
  assert.deepEqual(events.filter(e=>e.type==='turn-completed').map(e=>!!e.data.incomplete),[true,false]);
  await session.close();
});

test('native shared Stop preserves ownership after interrupt refusal or loss and closes after proof',real,async t=>{
  let firstEndpoint, mode='refuse';
  const calls=[];
  const f=await fixture(t,{intercept:async(server,method,url,options)=>{
    if (method!=='POST'||url!==firstEndpoint+'/interrupt?resume=false') return server.api(method,url,options);
    calls.push(mode);
    if (mode==='refuse') throw new OpenCodeHttpError(503,'ServiceUnavailableError');
    if (mode==='lost-before') throw new Error('Interrupt exchange was lost');
    await server.api(method,url,options);
    throw new Error('Interrupt response was lost after native execution');
  }});
  const first=f.open(), neighbor=f.open();
  const [own,other]=await Promise.all([first.session.ready,neighbor.session.ready]);
  firstEndpoint=first.session.endpoint;
  assert.equal(first.session.server,neighbor.session.server);
  await first.session.sendTracked('fixture-slow',[],{inputId:'msg_stop_first'});
  await until(()=>f.calls.length===1);
  await neighbor.session.sendTracked('fixture-slow',[],{inputId:'msg_stop_neighbor'});
  await until(()=>f.calls.length===2);
  const active=async ()=>(await first.session.server.api('GET','/api/session/active')).data;

  await assert.rejects(first.session.close(),error=>error.code==='stop-unconfirmed'&&error.cause?.status===503);
  mode='lost-before';
  await assert.rejects(first.session.close(),error=>error.code==='stop-unconfirmed'&&/was lost/.test(error.cause?.message));
  assert.deepEqual(new Set(Object.keys(await active())),new Set([own.sessionId,other.sessionId]));
  assert.equal(first.events.some(event=>event.type==='exit'),false);
  assert.equal(first.session.canSendInline(),false);
  assert.equal((await first.session.sendTracked('should be fenced',[],{inputId:'msg_after_stop'})).status,'rejected');

  mode='lost-after';
  const closing=first.session.close();
  assert.equal(first.session.close(),closing);
  await closing;
  assert.deepEqual(calls,['refuse','lost-before','lost-after']);
  assert.deepEqual(first.events.filter(event=>event.type==='exit'),[{type:'exit',data:{expected:true,code:null}}]);
  assert.deepEqual(Object.keys(await active()),[other.sessionId]);
  await until(()=>f.calls[0].aborted);
  assert.equal(f.calls[1].aborted,undefined);
  await neighbor.session.close();
});

test('native Stop waits for a submitted prompt and for cleanup after an interrupt ACK',real,async t=>{
  const promptInFlight=Promise.withResolvers(), admit=Promise.withResolvers();
  const sampled=Promise.withResolvers();
  let ownEndpoint, nativeInterrupt, checks=0;
  const f=await fixture(t,{intercept:async(server,method,url,options)=>{
    if (method==='POST'&&url===ownEndpoint+'/prompt') {
      promptInFlight.resolve();
      await admit.promise;
    }
    if (method==='POST'&&url===ownEndpoint+'/interrupt?resume=false'&&!nativeInterrupt) {
      nativeInterrupt=()=>server.api(method,url,options);
      return {interrupted:true};
    }
    const answer=await server.api(method,url,options);
    if (nativeInterrupt&&url==='/api/session/active'&&!checks++) sampled.resolve(answer);
    return answer;
  }});
  const first=f.open();
  const info=await first.session.ready;
  ownEndpoint=first.session.endpoint;
  const sending=first.session.sendTracked('fixture-slow',[],{inputId:'msg_late_prompt'});
  await promptInFlight.promise;
  const closing=first.session.close();
  assert.equal(first.session.canSendInline(),false);
  await delay(50);
  assert.equal(nativeInterrupt,undefined);
  admit.resolve();
  assert.equal((await sending).status,'accepted');
  assert.equal((await sampled.promise).data[info.sessionId]?.type,'running');
  assert.equal(first.events.some(event=>event.type==='exit'),false);
  assert.deepEqual(await nativeInterrupt(),{interrupted:true});
  await closing;
  assert.equal(first.events.filter(event=>event.type==='exit').length,1);
});

test('native Stop retains an unconfirmed prompt that can still reach the server',real,async t=>{
  let submitLate;
  const f=await fixture(t,{intercept:(server,method,url,options)=>{
    if (method==='POST'&&url.endsWith('/prompt')) {
      submitLate=()=>server.api(method,url,options);
      throw new Error('Prompt exchange was lost');
    }
    return server.api(method,url,options);
  }});
  const first=f.open();
  const info=await first.session.ready;
  assert.equal((await first.session.sendTracked('fixture-slow',[],{inputId:'msg_lost_before_admission'})).status,'unknown');
  await assert.rejects(first.session.close(),error=>error.code==='stop-unconfirmed'&&/prompt is still unconfirmed/.test(error.cause?.message));
  assert.equal(first.events.some(event=>event.type==='exit'),false);
  assert.deepEqual(f.calls,[]);

  assert.equal((await submitLate()).data.id,'msg_lost_before_admission');
  await until(()=>f.calls.length===1);
  assert.equal((await first.session.server.api('GET','/api/session/active')).data[info.sessionId]?.type,'running');
  await first.session.close();
  await until(()=>f.calls[0].aborted);
  assert.equal(first.events.filter(event=>event.type==='exit').length,1);
});

test('native SSE loss reports unconfirmed Stop and a later process exit clears both sessions',real,async t=>{
  let firstEndpoint;
  const f=await fixture(t,{intercept:(server,method,url,options)=>{
    if (method==='POST'&&url===firstEndpoint+'/interrupt?resume=false') throw new OpenCodeHttpError(503,'ServiceUnavailableError');
    return server.api(method,url,options);
  }});
  const first=f.open();
  await first.session.ready;
  firstEndpoint=first.session.endpoint;
  const neighbor=f.open();
  await neighbor.session.ready;
  await first.session.sendTracked('fixture-slow',[],{inputId:'msg_sse_loss'});
  await until(()=>f.calls.length===1);
  f.subscriptions[0].abort();
  await first.session.eventTask;
  assert.deepEqual(first.events.filter(event=>event.type==='stop-unconfirmed'),[{type:'stop-unconfirmed',data:{}}]);
  assert.equal(first.events.some(event=>event.type==='exit'),false);
  assert.equal(first.session.canSendInline(),false);
  assert.equal(neighbor.session.canSendInline(),true);
  f.processes.at(-1).kill();
  for (const member of [first,neighbor]) {
    await until(()=>member.events.some(event=>event.type==='exit'));
    assert.deepEqual(member.events.filter(event=>event.type==='exit'),[{type:'exit',data:{expected:false,code:null}}]);
    await member.session.close();
  }
  assert.equal(first.events.filter(event=>event.type==='stop-unconfirmed').length,1);
});

test('native model verification rejects disappearance, unavailable variants and a no-op 204',real,async t=>{
  let disappear=false,noSwitch=false,spoof=false;
  const f=await fixture(t,{intercept:async(server,method,url,options)=>{
    if (method==='POST'&&url.endsWith('/model')&&noSwitch) return null;
    const response=await server.api(method,url,options);
    if (disappear&&url.startsWith('/api/model?')) return {...response,data:[]};
    if (spoof&&url.endsWith('/inbox')) return {data:[{type:'user',id:'msg_foreign',sessionID:'ses_foreign'}]};
    return response;
  }});
  const first=f.open().session,info=await first.ready;
  spoof=true;
  assert.equal((await first.lookupInput('msg_foreign')).status,'unknown');
  disappear=true;
  assert.equal((await first.sendTracked('must not generate',[],{inputId:'msg_disappeared'})).status,'rejected');
  await first.close();
  await assert.rejects(f.open().session.ready,{code:'start-failed'});
  disappear=false;
  await assert.rejects(f.open({model:modelId+'#unsupported'}).session.ready,{code:'start-failed'});
  noSwitch=true;
  await assert.rejects(f.open({model:'fixture/other-model',resume:info.sessionId,profileId:info.profileId}).session.ready,{code:'resume-failed'});
  assert.deepEqual(f.calls,[]);
});

test('a catalog entry without a connection stays outside discovery',real,async t=>{
  const f=await fixture(t,{connected:false});
  const found=await f.driver.discover({executable});
  assert.ok(found.ok);
  assert.deepEqual(found.models,[]);
  assert.deepEqual(f.calls,[]);
});

test('limits preserve the distinction between a confirmed null and a failed observation',real,async t=>{
  let mode='null';
  const f=await fixture(t,{intercept:(server,method,url,options)=>{
    if (!url.startsWith('/api/experimental/usage/limits?')) return server.api(method,url,options);
    if (mode==='lost') throw new Error('Fixture lost the limits response');
    if (mode==='foreign') return {location:{directory:f.cwd},data:null};
    if (mode==='malformed') return {location:{directory:server.profile.cwd}};
    return server.api(method,url,options);
  }});
  assert.equal(await f.driver.readLimits({executable}),null);
  for (const [failure,message] of [['lost',/lost the limits/],['foreign',/requested location/],['malformed',/malformed limits/]]) {
    mode=failure;
    await assert.rejects(f.driver.readLimits({executable}),message);
  }
  assert.deepEqual(f.calls,[]);
});
