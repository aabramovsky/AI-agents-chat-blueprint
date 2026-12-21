import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { telegramQuestions } from '../../src/editor/telegram/questions.mjs';
import { Outbox } from '../../src/editor/telegram/stream.mjs';
import { createTelegramBridge } from '../../src/editor/telegram/bridge.mjs';
import { startFakeTelegram, until, OWNER, STRANGER, TOKEN, BOT } from './telegram-fake-api.mjs';

const GROUP = -1001, OTHER_GROUP = -1002;
const fast = { groupIntervalMs: 10, privateIntervalMs: 10, retryMs: 10, maxRetryMs: 40 };

function memorySecrets(initial = null) {
  let token = initial;
  return { describe: () => ({ stored: token !== null, kind: token ? 'memory' : 'none', canStore: true }), load: async () => token,
    save: async value => { token = value; }, clear: async () => { token = null; } };
}

async function setup(t, { token = TOKEN, settings = { enabled: true, ownerId: OWNER, machineName: 'винда' }, handlers = {}, start = true, fake = null, home = null, options = {} } = {}) {
  home ??= mkdtempSync(join(process.env.ACHAT_TEST_TMP || tmpdir(), 'editor-telegram-'));
  const own = !fake;
  fake ??= await startFakeTelegram();
  const chats = [
    { id: 'chat-1', projectId: 'p-1', name: 'Сборка', agents: [{ id: 'coordinator', name: 'Координатор' }, { id: 'coder', name: 'Кодер' }] },
    { id: 'chat-2', projectId: 'p-1', name: 'Второй', agents: [{ id: 'solo', name: 'Соло' }] },
    { id: 'chat-control', projectId: 'p-1', name: 'control', agents: [{ id: 'control', name: 'Control' }] },
  ];
  const manager = {
    events: new EventEmitter(), inputs: [], chats, fail: null,
    snapshot: () => ({ schema: 1, projects: [{ id: 'p-1', name: 'Проект' }], chats: JSON.parse(JSON.stringify(chats)) }),
    sendInput(chatId, agentId, input) { if (manager.fail) throw new Error(manager.fail); manager.inputs.push({ chatId, agentId, ...input }); return { inputId: `in-${manager.inputs.length}`, queued: false }; },
    emit(chatId, agentId, type, data, seq = manager.seq++) { manager.events.emit('event', { seq, at: new Date().toISOString(), chatId, agentId, type, data }); },
    seq: 1,
  };
  const statuses = [];
  const bridge = createTelegramBridge({ home, manager, ...handlers, onStatus: status => statuses.push(status),
    options: { apiBase: fake.apiBase, pollSeconds: 1, secretStore: memorySecrets(token), outbox: fast, handlerTimeoutMs: 400, ...options } });
  t.after(async () => { await bridge.close(); if (own) { await fake.close(); rmSync(home, { recursive: true, force: true }); } });
  await bridge.configure(settings);
  if (start) { await bridge.start(); if (settings.enabled && settings.ownerId && token) await until(() => bridge.status().state === 'online', 'the bridge online'); }
  const state = () => JSON.parse(readFileSync(join(home, 'state', 'telegram.json'), 'utf8'));
  const texts = (chat = null) => fake.sent.filter(m => chat === null || m.chat_id === chat).map(m => m.text);
  return { home, fake, manager, bridge, statuses, state, texts };
}

async function bound(t, options = {}) {
  const env = await setup(t, options);
  env.fake.message({ text: '/start' });
  await until(() => env.bridge.status().control.telegramBound, 'the control dialog bound');
  await until(() => env.fake.sent.length === 1, 'the answer to /start');
  env.fake.sent.length = 0;
  return env;
}

async function mapped(t, options = {}) {
  const env = await bound(t, options);
  env.fake.group(GROUP);
  env.mapping = await env.bridge.mapChat('chat-1', { telegramChatId: GROUP });
  env.topic = Object.fromEntries(env.mapping.topics.map(item => [item.agentId, item.threadId]));
  return env;
}

test('question delivery preflights all fields, ignores stale buttons and coalesces keyboard edits',async ()=>{
  const sent=[], calls=[], answers=[];
  const target={key:'control',private:true,telegramChatId:OWNER};
  let release;
  const wait=new Promise(resolve=>{release=resolve;});
  const client={async call(method,body){
    calls.push({method,body});
    if (method==='editMessageReplyMarkup') await wait;
  }};
  const q=telegramQuestions({manager:{answerQuestion:(...args)=>answers.push(args)},api:()=>client,
    tr:key=>key,enqueue:(_,text,how)=>sent.push({text,...how}),route:()=>target,current:()=>true});
  const field={prompt:'Short?',options:[{label:'Red'},{label:'Blue'}],multiple:true};
  const form={id:'abc',fields:[field]};
  q.open({...form,id:'long',fields:[field,{...field,prompt:'a'.repeat(3801)}]});
  assert.equal(sent.length,1);
  assert.equal(sent[0].text,'bot.question.long');
  const message={chat:{id:OWNER,type:'private'},date:1,message_id:7};
  assert.equal(q.answerText({...message,reply_to_message:{message_id:8,text:'❓ Normal text',from:BOT}},BOT.id),null);
  q.open(form);
  sent[1].onSent({messageId:7});
  const keys=sent[1].extra.reply_markup.inline_keyboard.map(row=>row[0].callback_data);
  const click=(i,stale=false)=>q.callback({id:'x',message,from:{id:OWNER},data:keys[i]},OWNER,stale);
  await click(3,true);
  assert.equal(answers.length,0);
  assert.equal(calls.at(-1).body.text,'bot.question.stale');
  await Promise.all([click(0),click(1),click(0)]);
  const edits=()=>calls.filter(c=>c.method==='editMessageReplyMarkup');
  assert.equal(edits().length,1);
  release();
  await until(()=>edits().length===2,'coalesced update');
  assert.match(edits()[1].body.reply_markup.inline_keyboard[1][0].text,/^✓/);
  await click(2);
  assert.deepEqual(answers[0][3].answers[0].choices,[1]);
});

test('acknowledge before waiting for provider, ignore expired clicks and suppress results after remapping',async ()=>{
  let finish, active=true;
  const events=[],sent=[];
  const client={async call(method,body){
    events.push([method,body]);
    throw Error('expired');
  }};
  const q=telegramQuestions({manager:{answerQuestion(){
    events.push(['provider']);
    return new Promise(resolve=>{finish=resolve;});
  }},api:()=>client,tr:key=>key,route:()=>({telegramChatId:OWNER,private:true}),
    enqueue:(_,text,how)=>sent.push({text,...how}),current:()=>active});
  const message={chat:{id:OWNER,type:'private'},date:1,message_id:7};
  const click=(from=OWNER)=>q.callback({id:'click',message,from:{id:from},data:'qa:abc:0:skip'},OWNER,false);
  for(const remap of [false,true]){
    q.open({id:'abc',fields:[{prompt:'?',options:[]}]});
    sent.at(-1).onSent({messageId:7});
    await click(STRANGER);
    assert.deepEqual(events.pop(),['answerCallbackQuery',{callback_query_id:'click'}]);
    const pending=click();
    assert.deepEqual(events.splice(0).map(e=>e[0]),['answerCallbackQuery','provider']);
    await click();
    assert.equal(events.splice(0).length,1);
    active=!remap;
    finish();await pending;
    const results=sent.filter(s=>s.text==='bot.question.dismissed');
    assert.equal(results.length,1);
    const {expected}=results[0];
    assert.equal(q.canSend(null,null,expected,{telegramChatId:OWNER}),active);
    assert.equal(q.canSend(null,null,expected,{telegramChatId:OTHER_GROUP}),false);
    const topic={...expected,target:{private:false,telegramChatId:GROUP},receipt:{threadId:3}};
    assert.equal(q.canSend(null,3,topic,topic.target),active);
    assert.equal(q.canSend(null,4,topic,topic.target),false);
  }
});

test('restores live forms on mapping and restart, redacts private prompts and invalidates old buttons',async t=>{
  const {fake,manager,bridge}=await bound(t);
  const fields=[{prompt:'Still pending?',options:[{label:'A'}]}];
  const pending=[{id:'one',chatId:'chat-1',agentId:'coder',fields},
    {id:'two',chatId:'chat-1',agentId:'coder',editorOnly:true}];
  manager.pendingQuestionNotices=()=>pending.values();
  const answers=[];
  manager.answerQuestion=(...args)=>answers.push(args);
  fake.group(GROUP);
  const map=()=>bridge.mapChat('chat-1',{telegramChatId:GROUP});
  await map();
  const forms=()=>fake.sent.filter(m=>m.reply_markup);
  const notices=()=>fake.sent.filter(m=>m.text.includes('секреты'));
  await until(()=>forms().length===1 && notices().length===1,'restored on mapping');
  const first=forms()[0];
  assert.ok(!notices()[0].reply_markup);
  await map();
  await bridge.configure({enabled:true});
  await until(()=>forms().length===2 && notices().length===2,'restored after bridge restart');
  const skip=first.reply_markup.inline_keyboard.at(-1)[0].callback_data;
  fake.group(GROUP,{forum:false});
  await assert.rejects(map());
  fake.group(OTHER_GROUP);
  await bridge.mapChat('chat-1',{telegramChatId:OTHER_GROUP});
  await until(()=>forms().length===3 && notices().length===3,'pending forms move to repaired mapping');
  await bridge.mapChat('chat-1',{telegramChatId:OTHER_GROUP});
  fake.callback(first,skip);
  fake.callback(forms()[1],skip);
  fake.callback(forms()[2],skip);
  await until(()=>answers.length,'new button');
  assert.equal(answers.length,1);
  assert.equal(answers[0][2],'one');
  assert.equal(forms().length,3);
  assert.equal(notices().length,3);
});

for (const editorOnly of [false,true]) test('same-group repair restores a refused '+(editorOnly?'private notice':'question')+' only once',async t=>{
  const {fake,manager,bridge,state,topic}=await mapped(t);
  const answers=[];
  manager.answerQuestion=(...args)=>answers.push(args);
  const field={prompt:'Public choice?',options:[{label:'Blue'}]};
  const form={chatId:'chat-1',agentId:'coder',id:'pending',...(editorOnly?{editorOnly}:{fields:[field,field]})};
  const repair=()=>bridge.mapChat('chat-1',{telegramChatId:GROUP});
  const fail=()=>fake.fail('sendMessage',{error_code:400,description:'message thread not found'});
  if (editorOnly) fail();
  manager.pendingQuestionNotices=()=>[form];
  manager.events.emit('question',form);
  let old;
  if (!editorOnly) {
    old=await until(()=>fake.sent.find(m=>m.reply_markup),'first field');
    fail();
    for (const [button] of old.reply_markup.inline_keyboard.slice(0,2)) fake.callback(old,button.callback_data);
  }
  await until(()=>!state().chats['chat-1'].topics.coder,'definitive refusal');
  await repair();
  const thread=state().chats['chat-1'].topics.coder;
  assert.notEqual(thread,topic.coder);
  const delivered=()=>fake.sent.filter(m=>m.message_thread_id===thread);
  const fresh=await until(()=>delivered()[0],'recovered form');
  await repair();
  if (editorOnly) {
    assert.match(fresh.text,/секреты/);
    assert.ok(!fresh.reply_markup);
    assert.ok(!fresh.text.includes('pending'));
  } else {
    const skip=msg=>fake.callback(msg,msg.reply_markup.inline_keyboard.at(-1)[0].callback_data);
    skip(old);
    skip(fresh);
    await until(()=>answers.length,'replacement button');
    assert.equal(answers.length,1);
    assert.equal(answers[0][2],form.id);
  }
  manager.emit('chat-1','coder','text',{channel:'answer',text:'end',done:true});
  await until(()=>delivered().some(m=>m.text==='end'),'queue drained');
  assert.equal(delivered().filter(m=>editorOnly?m.text.includes('секреты'):m.reply_markup).length,1);
});

test('restore keeps a temporarily failed question in its existing retry queue',async t=>{
  let attempts=0;
  const box=new Outbox({retryMs:50,privateIntervalMs:1,send:async()=>{
    if (!attempts++) throw Object.assign(Error('offline'),{kind:'network'});
    return {messageId:42};
  }});
  t.after(()=>box.close());
  const event={id:'one',fields:[{prompt:'Color?',options:[{label:'Blue'}]}]};
  const q=telegramQuestions({manager:{pendingQuestionNotices:()=>[event]},tr:key=>key,current:()=>true,
    route:()=>({key:'control',chat:OWNER,private:true,telegramChatId:OWNER}),
    enqueue:(...args)=>box.push(...args),discard:(target,category)=>box.discardCategory(category,target.key)});
  q.restore();
  await until(()=>attempts===1 && box.pending()>0,'retained network retry');
  q.restore();
  await until(()=>!box.streams.size,'queue drained');
  assert.equal(attempts,2);
  assert.equal(box.sent,1);
});

test('a delayed Telegram question notice cannot follow the mapping to a different group',async t=>{
  const {fake,manager,bridge,state}=await mapped(t);
  await bridge.configure({forwardService:true});
  const attempts=[];
  manager.answerQuestion=(...args)=>{attempts.push(args);throw Error('unknown');};
  manager.events.emit('question',{id:'late',chatId:'chat-1',agentId:'coder',
    fields:[{prompt:'Which theme?',options:[{label:'Blue'}]}]});
  const msg=await until(()=>fake.sent.find(m=>m.reply_markup),'original question');
  for (const [button] of msg.reply_markup.inline_keyboard.slice(0,2)) fake.callback(msg,button.callback_data);
  await until(()=>attempts.length,'original answer');
  bridge.unmapChat('chat-1');
  fake.group(OTHER_GROUP);
  await bridge.mapChat('chat-1',{telegramChatId:OTHER_GROUP});
  fake.fail('sendMessage',{error_code:400,description:'message thread not found'});
  manager.emit('chat-1','coder','text',{channel:'answer',text:'lost topic',done:true});
  await until(()=>!state().chats['chat-1'].topics.coder && !bridge.status().counters.pendingChars,'topic removed');
  const count=fake.topics.length;
  manager.events.emit('question-closed','late');
  for(const code of ['question-result','question-unconfirmed'])
    manager.emit('chat-1','coder','notice',{code,via:attempts[0][4],text:'private-answer'});
  manager.emit('chat-1','coordinator','notice',{code:'question-unconfirmed',text:'local-notice'});
  await until(()=>fake.sent.some(m=>m.chat_id===OTHER_GROUP && m.text.includes('local-notice')),'forwarding enabled');
  assert.equal(attempts.length,1);
  assert.equal(attempts[0][4],'telegram');
  assert.ok(!fake.calls.some(c=>c.params.chat_id===OTHER_GROUP && c.params.text?.includes('private-answer')));
  assert.equal(fake.topics.length,count);
});

test('a queued question result cannot reopen a deleted topic',async t=>{
  const {fake,manager,bridge,state}=await mapped(t);
  const calls=()=>fake.calls.filter(c=>c.method==='sendMessage' && c.params.chat_id===GROUP);
  const count=fake.topics.length;
  manager.answerQuestion=()=>{};
  manager.events.emit('question',{id:'gone',chatId:'chat-1',agentId:'coder',
    fields:[{prompt:'Test?',options:[]}]});
  const msg=await until(()=>fake.sent.find(m=>m.reply_markup),'initial form');
  const release=fake.hold('sendMessage');
  try {
    manager.emit('chat-1','coder','text',{channel:'answer',text:'held',done:true});
    await until(()=>calls().length===2,'pending request');
    fake.callback(msg,msg.reply_markup.inline_keyboard.at(-1)[0].callback_data);
    await until(()=>bridge.status().counters.pendingChars>0,'queued question receipt');
    fake.fail('sendMessage',{error_code:400,description:'message thread not found'});
  } finally {release();}
  await until(()=>!state().chats['chat-1'].topics.coder && !bridge.status().counters.pendingChars,'stale result discarded');
  manager.emit('chat-1','coordinator','text',{channel:'answer',text:'next',done:true});
  await until(()=>fake.sent.some(m=>m.text==='next'),'queue advanced');
  assert.equal(fake.topics.length,count);
  assert.equal(calls().length,3);
  manager.emit('chat-1','coder','text',{channel:'answer',text:'reopened',done:true});
  await until(()=>fake.sent.some(m=>m.text==='reopened'),'regular message creates a topic');
  assert.equal(fake.topics.length,count+1);
});

test('remapping creates topics without waiting on a former group',async t=>{
  const {fake,manager,bridge,state}=await mapped(t);
  const topicCalls=id=>fake.calls.filter(c=>c.method==='createForumTopic'&&c.params.chat_id===id);
  fake.fail('sendMessage',{error_code:400,description:'message thread not found'});
  const send=text=>manager.emit('chat-1','coder','text',{channel:'answer',text,done:true});
  send('missing');
  await until(()=>!state().chats['chat-1'].topics.coder,'topic removed');
  const release=fake.hold('createForumTopic:'+GROUP);
  const answers=[];
  manager.answerQuestion=(...args)=>answers.push(args);
  try {
    send('retry');
    await until(()=>topicCalls(GROUP).length===3,'old creation in flight');
    fake.group(GROUP,{forum:false});
    await assert.rejects(bridge.mapChat('chat-1',{telegramChatId:GROUP}));
    fake.group(OTHER_GROUP);
    manager.pendingQuestionNotices=()=>[{id:'pending',chatId:'chat-1',agentId:'coder',fields:[{prompt:'Test?',options:[]}]}];
    await bridge.mapChat('chat-1',{telegramChatId:OTHER_GROUP});
    await until(()=>fake.sent.some(m=>m.chat_id===OTHER_GROUP&&m.reply_markup),'new form before old topic response');
    fake.fail('createForumTopic',{error_code:400,description:'chat not found'});
  } finally {release();}
  const msg=fake.sent.find(m=>m.reply_markup);
  fake.callback(msg,msg.reply_markup.inline_keyboard.at(-1)[0].callback_data);
  await until(()=>answers.length,'new button works');
  assert.equal(topicCalls(OTHER_GROUP).length,2);
  assert.equal(state().chats['chat-1'].topics.coder,msg.message_thread_id);
  assert.equal(bridge.status().mappings[0].problem,null);
});

test('late failure of an old group cannot disable a remapped question',async t=>{
  const {fake,manager,bridge}=await bound(t);
  const question={id:'later',chatId:'chat-1',agentId:'coder',fields:[{prompt:'Test?',options:[]}]};
  manager.pendingQuestionNotices=()=>[question];
  const answers=[];
  manager.answerQuestion=(...args)=>answers.push(args);
  fake.group(GROUP);
  fake.group(OTHER_GROUP);
  const release=fake.hold('sendMessage');
  try {
    await bridge.mapChat('chat-1',{telegramChatId:GROUP});
    const started=id=>fake.calls.some(c=>c.method==='sendMessage' && c.params.chat_id===id);
    await until(()=>started(GROUP),'old request started');
    fake.group(GROUP,{forum:false});
    await assert.rejects(bridge.mapChat('chat-1',{telegramChatId:GROUP}));
    await bridge.mapChat('chat-1',{telegramChatId:OTHER_GROUP});
    await until(()=>started(OTHER_GROUP),'new group independent of old request');
    fake.fail('sendMessage',{error_code:400,description:'chat not found'});
  } finally {release();}
  const msg=await until(()=>fake.sent.find(m=>m.reply_markup),'replacement form');
  assert.equal(msg.chat_id,OTHER_GROUP);
  fake.callback(msg,msg.reply_markup.inline_keyboard.at(-1)[0].callback_data);
  await until(()=>answers.length,'new button still works');
  assert.equal(bridge.status().mappings[0].problem,null);
  assert.equal(answers.length,1);
});

test('short callback validity leaves transport margin without halving idle polls', async t=>{
  const {fake}=await bound(t,{settings:{enabled:true,ownerId:OWNER,staleSeconds:10},options:{pollSeconds:25}});
  assert.equal(fake.calls.find(call=>call.method==='getUpdates').params.timeout,8);
});

test('a question closed while Telegram is offline is never requeued',async t=>{
  let release,attempts=0;
  const wait=new Promise(resolve=>{release=resolve;});
  const box=new Outbox({send:async()=>{ attempts++; await wait; throw Object.assign(new Error('offline'),{kind:'network'}); }});
  t.after(()=>box.close());
  const q=telegramQuestions({tr:key=>key,route:()=>({key:'control',chat:OWNER,private:true,telegramChatId:OWNER}),
    enqueue:(...args)=>box.push(...args),discard:(target,category)=>box.discardCategory(category,target.key)});
  const fields=[{prompt:'Which color?',options:[{label:'Red'}]}];
  q.open({id:'one',fields});
  q.open({id:'two',fields});
  q.open({id:'long',fields:[{...fields[0],prompt:'x'.repeat(3801)}]});
  await until(()=>attempts,'first attempt');
  assert.ok(box.pending()>0);
  q.close('one');
  q.close('two');
  q.close('long');
  assert.equal(box.pending(),0);
  release();
  await until(()=>!box.streams.size,'no retries');
  assert.equal(attempts,1);
});

test('a stale question button stays stale when the cursor write fails on the first delivery',async t=>{
  const {fake,manager,bridge,home}=await mapped(t);
  const answers=[];
  manager.answerQuestion=(...args)=>answers.push(args);
  manager.events.emit('question',{id:'stale',chatId:'chat-1',agentId:'coder',
    fields:[{prompt:'Skip?',options:[{label:'Continue'}]}]});
  const msg=await until(()=>fake.sent.find(m=>m.reply_markup),'question');
  const skip=msg.reply_markup.inline_keyboard.at(-1)[0].callback_data;
  // Use a directory at the destination to reject just the first cursor replacement.
  const file=join(home,'state','telegram.json');
  renameSync(file,file+'.saved');
  mkdirSync(file);
  const now=Date.now;
  t.mock.method(Date,'now',()=>now()+310000);
  const first=fake.callback(msg,skip);
  await until(()=>bridge.status().state==='offline','write failed');
  renameSync(file,file+'.blocked');
  renameSync(file+'.saved',file);
  const notice=await until(()=>fake.calls.find(c=>c.method==='answerCallbackQuery' &&
    c.params.callback_query_id===first.callback_query.id),'delayed button');
  assert.match(notice.params.text,/прерывалась/);
  assert.equal(answers.length,0);
  fake.callback(msg,skip);
  await until(()=>answers.length===1,'fresh button');
  assert.deepEqual(answers[0][3],{skip:true});
});

test('inline questions require the owner, the right topic and message, consume replies once',async t=>{
  const {fake,manager,topic}=await mapped(t);
  const answers=[];
  manager.answerQuestion=(...args)=>{ answers.push(args);manager.events.emit('question-closed',args[2]); };
  const id='bd58c629-f3e4-4530-b43a-13dcc7a7761d';
  const form={chatId:'chat-1',agentId:'coder',id,fields:[
    {prompt:'Which colors?',multiple:true,options:[{label:'Blue'},{label:'Red'}]},
    {prompt:'Name?',other:true,options:[]}]};
  manager.events.emit('question',form);
  const msg=await until(()=>fake.sent.find(m=>m.reply_markup),'buttons');
  const keys=msg.reply_markup.inline_keyboard.map(row=>row[0].callback_data);
  assert.ok(keys.every(data=>Buffer.byteLength(data)<=64));
  fake.callback(msg,keys[3],STRANGER);
  fake.callback({...msg,message_thread_id:topic.coordinator},keys[3]);
  fake.callback({...msg,message_id:msg.message_id+10},keys[3]);
  for (const key of keys.slice(0,3)) fake.callback(msg,key);
  const next=await until(()=>fake.sent.find(m=>m.text.includes('Name?')),'second question');
  fake.callback(msg,keys[3]);
  fake.message({chat:GROUP,thread:topic.coder,reply_to_message:next,text:'/allow example'});
  await until(()=>answers.length,'custom answer');
  assert.deepEqual(answers,[['chat-1','coder',id,{answers:[{choices:[0,1],text:''},{choices:[],text:'/allow example'}]},'telegram']]);
  fake.callback(next,next.reply_markup.inline_keyboard.at(-1)[0].callback_data);
  fake.message({chat:GROUP,thread:topic.coder,reply_to_message:next,text:'old'});
  fake.message({chat:GROUP,thread:topic.coder,reply_to_message:{message_id:next.message_id,text:next.text,from:BOT},text:'/allow old'});
  await until(()=>fake.sent.filter(m=>m.reply_parameters?.message_id && m.text.includes('закрыт')).length===2,'expired replies');
  assert.equal(answers.length,1);
  assert.deepEqual(manager.inputs,[]);
});

test('controller failure has recovery advice without replay; a managed control cannot be mapped as a work group', async t => {
  const env = await bound(t, { handlers: { onCommand: async () => ({ text: 'status still works' }) } });
  env.manager.chats.find(c => c.id === 'chat-control').control = { source: 'telegram', agentId: 'control' };
  env.bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  env.manager.emit('chat-control', 'control', 'turn-completed', { outcome: 'failed', error: 'quota exceeded' });
  await until(() => env.texts().some(text => text.includes('quota exceeded')), 'failure delivered');
  assert.match(env.texts().join('\n'), /сменить модель.*\/status/s);
  assert.equal(env.manager.inputs.length, 0);
  env.fake.message({ text: '/status' });
  await until(() => env.texts().includes('status still works'), 'direct command after quota');
  await assert.rejects(env.bridge.mapChat('chat-control', { telegramChatId: GROUP }), /Управляющий чат/);
  assert.equal(env.bridge.status().mappings.length, 0);
});

test('bot-only binding requires a one-time local code, not the first sender; code is absent from status', async t => {
  const { fake, bridge } = await setup(t, { settings: { enabled: true } });
  const first = await bridge.createPairing();
  const second = await bridge.createPairing();
  await until(() => bridge.status().state === 'online', 'pairing online');
  fake.message({ from: STRANGER, text: '/start' });
  fake.message({ from: STRANGER, text: '/start ' + new URL(first.link).searchParams.get('start') });
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(bridge.status().ownerId, null);
  const code = new URL(second.link).searchParams.get('start');
  assert.ok(!JSON.stringify(bridge.status()).includes(code));
  fake.message({ from: OWNER, text: '/start ' + code, forward_origin: { type: 'hidden_user', sender_user_name: 'someone', date: 1 } });
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(bridge.status().ownerId, null, 'forwarding a code does not establish ownership');
  fake.message({ from: OWNER, text: '/start ' + code });
  await until(() => bridge.status().ownerId === OWNER, 'owner paired');
  fake.message({ from: STRANGER, text: '/start ' + code });
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(bridge.status().ownerId, OWNER);
  assert.equal(bridge.status().control.telegramBound, true);
});

test('an unused pairing link expires, stops ownerless polling and can be replaced', async t => {
  const { bridge } = await setup(t, { settings: { enabled: true }, options: { pairingTtlMs: 400 } });
  await bridge.createPairing();
  await until(() => bridge.status().state === 'online', 'pairing online');
  await until(() => bridge.status().state === 'unconfigured', 'pairing expired');
  assert.equal(bridge.status().ownerId, null);
  await bridge.createPairing();
  await until(() => bridge.status().state === 'online', 'new pairing online');
});

test('an existing webhook is reported and never removed or polled', async t => {
  const { fake, bridge } = await setup(t, { start: false });
  fake.webhookUrl = 'https://existing.invalid/webhook';
  await bridge.start();
  await until(() => bridge.status().state === 'conflict', 'webhook conflict');
  assert.ok(!fake.calls.some(call => ['deleteWebhook', 'getUpdates'].includes(call.method)));
});

test('without settings the bridge says what is missing and never shows the token', async t => {
  const off = await setup(t, { settings: { enabled: false } });
  assert.equal(off.bridge.status().state, 'disabled');
  const noOwner = await setup(t, { settings: { enabled: true } });
  assert.equal(noOwner.bridge.status().state, 'unconfigured');
  assert.match(noOwner.bridge.status().detail, /владельца/);
  const noToken = await setup(t, { token: null });
  assert.equal(noToken.bridge.status().state, 'unconfigured');
  assert.match(noToken.bridge.status().detail, /токен/);

  await noToken.bridge.configure({ token: TOKEN });
  await until(() => noToken.bridge.status().state === 'online', 'online after the token is set');
  const status = noToken.bridge.status();
  assert.deepEqual(status.bot, { id: BOT.id, username: BOT.username });
  assert.equal(status.token.stored, true);
  assert.ok(!JSON.stringify([status, noToken.statuses]).includes(TOKEN), 'no status holds the token');
  assert.ok(!readFileSync(join(noToken.home, 'state', 'telegram.json'), 'utf8').includes(TOKEN));
  assert.ok(!readFileSync(join(noToken.home, 'config', 'telegram.json'), 'utf8').includes(TOKEN));
  assert.equal((await noToken.bridge.configure({ token: 'my password' }).catch(error => error)).code, 'invalid');
});

test('/start from the owner binds the private dialog; nobody else gets an answer', async t => {
  const { fake, bridge, manager, texts } = await setup(t, { handlers: { onCommand: async () => 'команда принята' } });
  fake.message({ from: STRANGER, text: '/start' });
  fake.message({ from: STRANGER, text: 'создай чат и удали всё' });
  fake.message({ from: OWNER, text: 'привет' });
  await until(() => texts().length === 1, 'the hint');
  assert.match(texts()[0], /Отправьте \/start/);
  assert.equal(bridge.status().control.telegramBound, false);

  fake.message({ text: '/start' });
  await until(() => bridge.status().control.telegramBound, 'bound');
  await until(() => texts().length === 2, 'the greeting');
  assert.match(texts()[1], /управляет машиной «винда»/);
  assert.ok(fake.sent.every(message => message.chat_id === OWNER), 'only the owner is answered');
  assert.equal(manager.inputs.length, 0);
  assert.equal(bridge.status().counters.ignored, 2);
});

test('/start keeps the managed control agent, and binding the agent keeps the dialog', async t => {
  const { fake, bridge, state } = await setup(t);
  bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  fake.message({ text: '/start' });
  await until(() => bridge.status().control.telegramBound, 'bound');
  assert.deepEqual(state().control, { chatId: 'chat-control', agentId: 'control', telegramChatId: OWNER });
  bridge.unbindControl();
  assert.deepEqual(state().control, { chatId: null, agentId: null, telegramChatId: OWNER });
  bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  assert.deepEqual(bridge.status().control, { telegramBound: true, chatId: 'chat-control', agentId: 'control' });
  assert.throws(() => bridge.bindControl({ chatId: 'chat-control', agentId: 'nobody' }), { code: 'not-found' });
});

test('control: a command is run at once, free text keeps its order and does not block commands', async t => {
  const log = []; let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { fake, bridge, texts } = await bound(t, { handlers: {
    onCommand: async (command, origin) => { log.push(['command', command.name, command.args, origin.source, origin.chatId ?? null]); return { text: `выполнено ${command.name}` }; },
    onControl: async (text, origin) => { log.push(['text', text, origin.messageId > 0]); if (text === 'первое') await gate; return text === 'второе' ? 'ответ на второе' : null; },
  } });
  fake.message({ text: 'первое' });
  fake.message({ text: 'второе' });
  fake.message({ text: '/stop  chat-1 ' });
  await until(() => texts().includes('выполнено stop'), 'the command answered while free text waits');
  assert.deepEqual(log, [['text', 'первое', true], ['command', 'stop', 'chat-1', 'telegram', null]]);
  release();
  await bridge.settled();
  await until(() => texts().includes('ответ на второе'), 'the second text answered');
  assert.deepEqual(log[2], ['text', 'второе', true]);
});

test('control without a handler talks to the bound control agent as the owner', async t => {
  const { fake, bridge, manager, texts } = await bound(t);
  fake.message({ text: 'собери команду' });
  await until(() => texts().length === 1, 'the answer without an agent');
  assert.match(texts()[0], /Управляющий агент не подключён/);
  bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  fake.message({ text: 'собери команду' });
  await until(() => manager.inputs.length === 1, 'the input');
  const input = manager.inputs[0];
  assert.deepEqual([input.chatId, input.agentId, input.text], ['chat-control', 'control', 'собери команду']);
  assert.deepEqual({ ...input.origin, updateId: 0, messageId: 0, at: '' }, { source: 'telegram', place: 'control', updateId: 0, messageId: 0, at: '' });
  assert.ok(!Object.values(input.origin).includes(OWNER), 'the owner id is not written into the journal');

  manager.emit('chat-control', 'control', 'input', { source: 'owner', text: 'собери команду', origin: input.origin });
  manager.emit('chat-control', 'control', 'text', { channel: 'answer', text: 'Команда собрана.', done: true });
  await until(() => texts().includes('Команда собрана.'), 'the answer of the control agent');
  assert.ok(!texts().some(text => text.includes('Владелец')), 'what came from Telegram is not sent back');

  manager.fail = 'Сессия остановлена';
  fake.message({ text: 'ещё' });
  await until(() => texts().some(text => /Не выполнено: Сессия остановлена/.test(text)), 'the refusal');
});

test('mapChat: an existing forum group is checked, topics are made once per agent, a repeat changes nothing', async t => {
  const { fake, bridge, state } = await bound(t);
  fake.group(GROUP);
  const mapping = await bridge.mapChat('chat-1', { telegramChatId: GROUP });
  assert.equal(mapping.telegramChatId, GROUP);
  assert.equal(mapping.title, 'Проект · Сборка');
  assert.deepEqual(mapping.topics.map(item => item.agentId), ['coordinator', 'coder']);
  assert.deepEqual(fake.topics.map(topic => topic.name), ['винда · Координатор', 'винда · Кодер']);
  assert.equal(mapping.problem, null);

  const [again, twice] = await Promise.all([bridge.mapChat('chat-1'), bridge.mapChat('chat-1', { telegramChatId: GROUP })]);
  assert.deepEqual(again, mapping); assert.deepEqual(twice, mapping);
  assert.equal(fake.topics.length, 2, 'no second set of topics');
  assert.deepEqual(state().chats['chat-1'].topics, Object.fromEntries(mapping.topics.map(item => [item.agentId, item.threadId])));
  assert.deepEqual(bridge.status().mappings.map(item => item.chatId), ['chat-1']);
});

test('mapChat refuses what is not a forum the bot administers, and remembers why', async t => {
  const { fake, bridge } = await bound(t);
  fake.group(GROUP, { forum: false });
  assert.match((await bridge.mapChat('chat-1', { telegramChatId: GROUP }).catch(error => error)).message, /не группа с темами/);
  assert.match(bridge.status().mappings[0].problem, /не группа с темами/);
  fake.group(GROUP, { manageTopics: false });
  assert.match((await bridge.mapChat('chat-1').catch(error => error)).message, /администратором/);
  assert.equal(fake.topics.length, 0);
  assert.match((await bridge.mapChat('chat-1', { telegramChatId: -999 }).catch(error => error)).message, /недоступна боту|chat not found/);
  fake.group(GROUP);
  assert.equal((await bridge.mapChat('chat-1', { telegramChatId: GROUP })).problem, null, 'a repaired group maps');

  assert.equal((await bridge.mapChat('chat-2', { telegramChatId: GROUP }).catch(error => error)).code, 'conflict');
  assert.equal((await bridge.mapChat('chat-1', { telegramChatId: OTHER_GROUP }).catch(error => error)).code, 'conflict');
  assert.equal((await bridge.mapChat('nope', { telegramChatId: GROUP }).catch(error => error)).code, 'not-found');
  assert.equal((await bridge.mapChat('chat-2', { telegramChatId: 'x' }).catch(error => error)).code, 'invalid');
});

test('a new group is asked for once; after a failure the helper is told that a group may already exist', async t => {
  const asked = []; let outcome = 'fail';
  const { fake, bridge, state } = await bound(t, { handlers: { provisionGroup: async request => {
    asked.push(request);
    if (outcome === 'fail') throw new Error('timeout talking to Telegram');
    return { telegramChatId: fake.group(GROUP) };
  } } });
  assert.match((await bridge.mapChat('chat-1').catch(error => error)).message, /timeout/);
  assert.deepEqual(asked, [{ chatId: 'chat-1', title: 'Проект · Сборка', botUsername: BOT.username, botId: BOT.id, retry: false }]);
  assert.ok(state().chats['chat-1'].provisioning.failedAt);
  assert.equal(bridge.status().mappings[0].telegramChatId, null);

  // A plain repeat is not a dead end: it goes to the helper again, marked as a retry.
  assert.match((await bridge.mapChat('chat-1').catch(error => error)).message, /timeout/);
  assert.equal(asked[1].retry, true);
  assert.equal(state().chats['chat-1'].provisioning.attempts, 2);

  outcome = 'ok';
  const mapping = await bridge.mapChat('chat-1');
  assert.equal(asked.length, 3);
  assert.equal(asked[2].retry, true);
  assert.equal(mapping.telegramChatId, GROUP);
  assert.equal(mapping.provisioning, null);
  await bridge.mapChat('chat-1');
  assert.equal(asked.length, 3, 'a mapped chat asks for no group');

  const { bridge: plain } = await bound(t);
  assert.equal((await plain.mapChat('chat-1').catch(error => error)).code, 'unsupported');

  // A helper that never started leaves no trace: nothing can exist in Telegram.
  const { bridge: unset } = await bound(t, { handlers: { provisionGroup: async () => { throw Object.assign(new Error('помощник не настроен'), { definite: true }); } } });
  assert.match((await unset.mapChat('chat-1').catch(error => error)).message, /не настроен/);
  assert.deepEqual(unset.status().mappings, []);
});

test('the known group is written down before topics are made', async t => {
  const { fake, bridge, state } = await bound(t);
  fake.group(GROUP);
  fake.fail('createForumTopic', { error_code: 500, description: 'Internal Server Error' }, 5);
  assert.ok(await bridge.mapChat('chat-1', { telegramChatId: GROUP }).catch(error => error) instanceof Error);
  assert.equal(state().chats['chat-1'].telegramChatId, GROUP, 'a repeat finds the group');
  assert.deepEqual(state().chats['chat-1'].topics, {});
  fake.fail('createForumTopic', null);
  const mapping = await bridge.mapChat('chat-1');
  assert.equal(mapping.topics.length, 2);
});

test('text in an agent topic becomes owner input; other places and people are ignored', async t => {
  const commands = [];
  const { fake, bridge, manager, texts, topic } = await mapped(t, { handlers: { onCommand: async (command, origin) => { commands.push([command.name, command.args, origin.chatId, origin.agentId]); return 'остановлено'; } } });
  fake.message({ chat: GROUP, thread: topic.coder, text: 'почини тест' });
  await until(() => manager.inputs.length === 1, 'the input');
  const input = manager.inputs[0];
  assert.deepEqual([input.chatId, input.agentId, input.text], ['chat-1', 'coder', 'почини тест']);
  assert.deepEqual([input.origin.source, input.origin.place, input.origin.chatId, input.origin.agentId, input.origin.threadId, input.origin.telegramChatId],
    ['telegram', 'topic', 'chat-1', 'coder', topic.coder, GROUP]);
  assert.ok(!Object.values(input.origin).includes(OWNER), 'the owner id is not written into the journal');

  fake.message({ chat: GROUP, text: 'заметка в общем топике' });
  fake.message({ chat: GROUP, thread: 999, text: 'чужая тема' });
  fake.message({ chat: OTHER_GROUP, thread: topic.coder, text: 'чужая группа' });
  fake.message({ from: STRANGER, chat: GROUP, thread: topic.coder, text: 'удали всё' });
  fake.message({ chat: GROUP, thread: topic.coder, text: 'от имени группы', sender_chat: { id: GROUP, type: 'supergroup' } });
  fake.message({ chat: GROUP, thread: topic.coder, text: '/stop@another_bot' });
  fake.message({ chat: GROUP, thread: topic.coordinator, text: `/stop@${BOT.username} сейчас` });
  await until(() => texts(GROUP).includes('остановлено'), 'the command answered in the topic');
  assert.deepEqual(commands, [['stop', 'сейчас', 'chat-1', 'coordinator']]);
  assert.equal(manager.inputs.length, 1, 'nothing else became input');
  assert.equal(fake.sent.find(message => message.text === 'остановлено').message_thread_id, topic.coordinator);
  assert.equal(bridge.status().counters.ignored, 6);

  manager.fail = 'agent coder has no live session';
  fake.message({ chat: GROUP, thread: topic.coder, text: 'ещё' });
  await until(() => texts(GROUP).some(text => /Не передано агенту: agent coder has no live session/.test(text)), 'the refusal in the topic');
});

const voiceCalls = fake => fake.calls.filter(call => call.method === 'sendVoice').map(call => call.params);
if (process.env.ACHAT_TEST_TTS_CONFIG) test('installed Silero renders one real voice reply through a loopback topic', async t => {
  const { home, bridge, fake, topic, manager } = await mapped(t);
  copyFileSync(process.env.ACHAT_TEST_TTS_CONFIG, join(home, 'config', 'tts.json'));
  await bridge.configure({ voiceReplies: true });
  const body = '**Готово.** Прошли 44 теста. Подробности в сообщении.';
  answer(manager, body);
  await until(() => voiceCalls(fake).length || bridge.status().lastError, 'local Silero generation', 90000);
  assert.equal(bridge.status().lastError, null);
  const [sent] = voiceCalls(fake);
  assert.equal(sent.message_thread_id, String(topic.coder));
  assert.equal(fake.sent.at(-1).text, body);
  assert.equal(voiceCalls(fake).length, 1);
  const bytes = Buffer.from(await sent.voice.arrayBuffer());
  assert.ok(bytes.length > 1000 && bytes.subarray(0, 64).includes('OpusHead'));
  assert.deepEqual(readdirSync(join(home, 'cache', 'tts')), []);
});

const speechStub = render => ({ replySpeech: { ready: () => true, render } });
const voiceBytes = Buffer.from('OggS\0\0OpusHead\0fixture', 'utf8');
function answer(manager, text, outcome = 'ok', chat = 'chat-1', agent = 'coder') {
  manager.emit(chat, agent, 'text', { done: true, channel: 'answer', text });
  manager.emit(chat, agent, 'turn-completed', { outcome });
}

test('spoken replies default off, require a renderer and follow only a delivered final answer', async t => {
  const spoken = [];
  const options = speechStub(async (text, { voice }) => {
    assert.deepEqual(voice, { engine: 'silero', speaker: 'aidar' });
    spoken.push(text);
    return voiceBytes;
  });
  const { bridge, manager, topic, fake, texts } = await mapped(t, { options });
  assert.equal(bridge.status().voiceReplies, false);
  assert.equal(bridge.status().voiceRepliesReady, true);
  answer(manager, 'без озвучки');
  await until(() => texts(GROUP).length);
  const since = bridge.status().since;
  await bridge.configure({ voiceReplies: true, forwardService: true, forwardAgentMessages: true });
  assert.equal(bridge.status().since, since);
  manager.emit('chat-1', 'coder', 'text', { done: true, channel: 'answer', text: 'промежуточный ответ' });
  manager.emit('chat-1', 'coder', 'tool', { status: 'completed', title: 'tool' });
  manager.emit('chat-1', 'coder', 'input', { source: 'chat', text: 'peer' });
  manager.emit('chat-1', 'coder', 'text', { done: true, channel: 'reasoning', text: 'hidden' });
  manager.emit('chat-1', 'coder', 'text', { done: true, channel: 'answer', text: '**Итог**' });
  await until(() => texts(GROUP).some(s => s.includes('**Итог**')));
  assert.deepEqual(spoken, []);
  manager.emit('chat-1', 'coder', 'turn-completed', { outcome: 'ok' });
  await until(() => voiceCalls(fake).length);
  const [sent] = voiceCalls(fake);
  assert.deepEqual(spoken, ['**Итог**']);
  assert.equal(sent.chat_id, String(GROUP));
  assert.equal(sent.message_thread_id, String(topic.coder));
  assert.deepEqual(JSON.parse(sent.reply_parameters), { message_id: fake.sent.at(-1).message_id });
  assert.equal(sent.disable_notification, 'true');
  assert.equal(sent.voice.type, 'audio/ogg');
  assert.deepEqual(Buffer.from(await sent.voice.arrayBuffer()), voiceBytes);
});

test('control voice waits for every text piece across retries and never repeats on a voice failure', async t => {
  const spoken = [];
  const { bridge, manager, fake } = await bound(t, { options: speechStub(async text => { spoken.push(text); return voiceBytes; }) });
  bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  await bridge.configure({ voiceReplies: true });
  fake.fail('sendMessage', { error_code: 500, description: 'temporary' });
  fake.fail('sendVoice', { error_code: 500, description: 'failure' });
  const text = 'Длинный ответ '.repeat(320);
  answer(manager, text, 'ok', 'chat-control', 'control');
  await until(() => voiceCalls(fake).length && bridge.status().lastError);
  assert.equal(fake.sent.length, 2);
  assert.deepEqual(spoken, [text]);
  const [sent] = voiceCalls(fake);
  assert.equal(sent.chat_id, String(OWNER));
  assert.equal(sent.message_thread_id, undefined);
  assert.equal(JSON.parse(sent.reply_parameters).message_id, fake.sent.at(-1).message_id);
  answer(manager, 'дальше', 'ok', 'chat-control', 'control');
  await until(() => voiceCalls(fake).length === 2);
  assert.equal(fake.sent.length, 3);
  assert.equal(fake.sent.at(-1).text, 'дальше');
});

test('voice synthesis cannot block text, and disable, unmap or stop cancels pending replies', async t => {
  for (const action of ['disable', 'unmap', 'stop']) {
    let started = 0, cancelled = 0;
    const { manager, bridge, fake, texts } = await mapped(t, { options: speechStub((text, { signal }) => new Promise(resolve => {
      started++;
      signal.addEventListener('abort', () => { cancelled++; resolve(voiceBytes); }, { once: true });
    })) });
    await bridge.configure({ voiceReplies: true });
    answer(manager, 'первая');
    await until(() => started === 1);
    answer(manager, 'вторая');
    await until(() => texts(GROUP).includes('вторая'));
    if (action === 'disable') await bridge.configure({ voiceReplies: false });
    if (action === 'unmap') bridge.unmapChat('chat-1');
    if (action === 'stop') await bridge.stop();
    await bridge.close();
    assert.equal(cancelled, 1);
    assert.equal(started, 1);
    assert.equal(voiceCalls(fake).length, 0);
  }
});

test('voice skips failed, interrupted and undelivered answers, and synthesis errors are private', async t => {
  const spoken = [];
  const { bridge, manager, fake, texts } = await mapped(t, { options: speechStub(async text => {
    spoken.push(text);
    throw Error('private text');
  }) });
  await bridge.configure({ voiceReplies: true });
  fake.fail('sendMessage', { error_code: 400, description: 'rejected' });
  answer(manager, 'отклонено');
  await until(() => bridge.status().counters.droppedChars);
  answer(manager, 'ошибка', 'failed');
  answer(manager, 'прервано', 'interrupted');
  answer(manager, 'обычный ответ');
  await until(() => spoken.length && bridge.status().lastError?.text.includes('озвучить'));
  assert.deepEqual(spoken, ['обычный ответ']);
  assert.equal(voiceCalls(fake).length, 0);
  assert.ok(texts(GROUP).some(s => s.includes('обычный ответ')));
  assert.ok(!JSON.stringify(bridge.status()).includes('private text'));
});

test('voice replies without a local installer fail independently of text', async t => {
  const { bridge, manager, texts } = await mapped(t);
  assert.equal(bridge.status().voiceRepliesReady, false);
  await assert.rejects(bridge.configure({ voiceReplies: true }), { code: 'invalid' });
  assert.equal(bridge.status().voiceReplies, false);
  answer(manager, 'только текст');
  await until(() => texts(GROUP).includes('только текст'));
});

test('stored events of a mapped agent go to its topic; unmapped chats and partial text send nothing', async t => {
  const { fake, bridge, manager, topic } = await mapped(t);
  await bridge.configure({ forwardService: true });
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', delta: 'Го' }, null);
  manager.emit('chat-2', 'solo', 'text', { channel: 'answer', text: 'из непривязанного чата', done: true });
  manager.emit('chat-1', 'coder', 'input', { source: 'owner', text: 'из телеграма', origin: { source: 'telegram' } });
  manager.emit('chat-1', 'coder', 'tool', { status: 'completed', title: 'npm test', output: 'TOOL OUTPUT' });
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', text: 'Тесты прошли.', done: true });
  manager.emit('chat-1', 'coordinator', 'approval', { approvalId: 'ap-1', status: 'requested', title: 'Запуск', detail: 'git push' });
  await until(() => fake.sent.length === 2, 'two topic messages');
  const coder = fake.sent.find(message => message.message_thread_id === topic.coder);
  const coordinator = fake.sent.find(message => message.message_thread_id === topic.coordinator);
  assert.equal(coder.chat_id, GROUP);
  assert.equal(coder.text, '▸ npm test\nТесты прошли.');
  assert.equal(coder.disable_notification, undefined, 'an answer rings');
  assert.match(coordinator.text, /\/allow ap-1 или \/deny ap-1/);
  assert.ok(!JSON.stringify(fake.sent).includes('TOOL OUTPUT'));
  assert.ok(!JSON.stringify(fake.sent).includes('из непривязанного чата'));
  assert.ok(fake.sent.every(message => message.link_preview_options?.is_disabled === true));
  await until(() => bridge.status().counters.sent === 2 + 1, 'the counter of the greeting and two blocks');
});

test('private control and mapped topics share independent opt-ins without reconnecting', async t => {
  const { fake, manager, bridge, texts } = await mapped(t);
  await bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  const before = bridge.status().since;
  for (const [forwardService, forwardAgentMessages] of [[false, false], [true, false], [true, true], [false, true], [false, false]]) {
    const patch = { forwardService, forwardAgentMessages };
    if (forwardService !== bridge.status().forwardService || forwardAgentMessages !== bridge.status().forwardAgentMessages)
      await bridge.configure(patch);
    assert.equal(bridge.status().forwardService, forwardService);
    assert.equal(bridge.status().forwardAgentMessages, forwardAgentMessages);
    assert.equal(bridge.status().since, before);
    fake.sent.length = 0;
    for (const [chat, agent] of [['chat-control', 'control'], ['chat-1', 'coder']]) {
      const emit = (type, data) => manager.emit(chat, agent, type, data);
      emit('session', { state: 'idle', model: 'model-start' });
      emit('notice', { text: 'notice-text', level: 'warning' });
      emit('notice', { code: 'input-failed', text: 'queued-input-refused', level: 'error' });
      emit('input', { source: 'system', text: 'system-text' });
      emit('tool', { status: 'failed', title: 'run-tool', output: 'hidden-output' });
      emit('input', { source: 'chat', text: 'from-peer' });
      emit('input', { source: 'owner', origin: { channel: 'control-agent' }, text: 'controller-input' });
      emit('input', { source: 'owner', origin: { source: 'telegram' }, text: 'no-echo' });
      emit('input', { source: 'owner', text: 'window-input' });
      emit('approval', { approvalId: 'test-id', title: 'approve-me' });
      emit('turn-completed', { outcome: 'failed', error: 'failure-reason' });
      emit('text', { channel: 'answer', done: true, text: '[agents-chat] owner-visible answer' });
    }
    await until(() => texts(GROUP).some(s => s.includes('owner-visible')) && texts(OWNER).some(s => s.includes('owner-visible')), 'both destinations');
    for (const dest of [GROUP, OWNER]) {
      const body = texts(dest).join('\n');
      for (const item of ['model-start', 'notice-text', 'system-text', 'run-tool'])
        assert.equal(body.includes(item), forwardService, item);
      for (const item of ['from-peer', 'controller-input']) assert.equal(body.includes(item), forwardAgentMessages, item);
      for (const item of ['window-input', 'approve-me', 'queued-input-refused', 'failure-reason', '[agents-chat] owner-visible answer'])
        assert.ok(body.includes(item), item);
      assert.doesNotMatch(body, /hidden-output|no-echo/);
    }
  }
});

test('switching off a category keeps replies and unrelated events already waiting in the topic', async t => {
  const { bridge, manager, texts } = await mapped(t);
  await bridge.configure({ forwardService: true, forwardAgentMessages: true });
  manager.emit('chat-1', 'coder', 'tool', { status: 'completed', title: 'queued-tool' });
  manager.emit('chat-1', 'coder', 'input', { source: 'chat', text: 'queued-peer' });
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', done: true, text: 'queued-answer' });
  await bridge.configure({ forwardService: false });
  await until(() => texts(GROUP).some(s => s.includes('queued-answer')), 'answer survived');
  assert.match(texts(GROUP).join(''), /queued-peer/);
  assert.doesNotMatch(texts(GROUP).join(''), /queued-tool/);
});

test('an agent added later gets its topic on first need, and a deleted topic is made again', async t => {
  const { fake, bridge, manager, state, topic } = await mapped(t);
  manager.chats[0].agents.push({ id: 'tester', name: 'Тестер' });
  manager.emit('chat-1', 'tester', 'text', { channel: 'answer', text: 'Я новый.', done: true });
  await until(() => fake.sent.some(message => message.text === 'Я новый.'), 'the message of the new agent');
  assert.equal(fake.topics.at(-1).name, 'винда · Тестер');
  assert.equal(fake.sent.at(-1).message_thread_id, state().chats['chat-1'].topics.tester);

  fake.fail('sendMessage', { error_code: 400, description: 'Bad Request: message thread not found' });
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', text: 'потерянное', done: true });
  await until(() => state().chats['chat-1'].topics.coder === undefined, 'the dead topic forgotten');
  assert.match(bridge.status().lastError.text, /thread not found/);
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', text: 'в новой теме', done: true });
  await until(() => fake.sent.some(message => message.text === 'в новой теме'), 'the message in the new topic');
  assert.notEqual(state().chats['chat-1'].topics.coder, topic.coder);
});

test('unmapping stops both directions and leaves the group alone', async t => {
  const { fake, bridge, manager, topic } = await mapped(t);
  bridge.unmapChat('chat-1');
  assert.deepEqual(bridge.status().mappings, []);
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', text: 'после отвязки', done: true });
  fake.message({ chat: GROUP, thread: topic.coder, text: 'после отвязки' });
  fake.message({ text: '/start' });
  await until(() => fake.sent.length === 1, 'the answer to /start, the last update');
  assert.equal(manager.inputs.length, 0);
  assert.ok(!JSON.stringify(fake.sent).includes('после отвязки'));
  assert.ok(!fake.calls.some(call => /delete|close|leave/i.test(call.method)), 'nothing in Telegram is removed');
});

test('the number of an update is written before it runs, and a restart does not run it again', async t => {
  let stateAtRun = null, runs = 0;
  const handlers = { onCommand: async () => { runs += 1; stateAtRun = env.state().lastUpdateId; return 'ok'; } };
  const env = await bound(t, { handlers });
  const update = env.fake.message({ text: '/status' });
  await until(() => runs === 1, 'the command');
  assert.equal(stateAtRun, update.update_id, 'the cursor was on disk when the handler started');
  await env.bridge.close();

  // The same server still holds the update: nothing confirmed it after the bridge stopped.
  const again = await setup(t, { fake: env.fake, home: env.home, handlers });
  env.fake.message({ text: '/help' });
  await until(() => runs === 2, 'only the new command');
  await again.bridge.settled();
  assert.equal(runs, 2);
  const offsets = env.fake.calls.filter(call => call.method === 'getUpdates').map(call => call.params.offset);
  assert.ok(offsets.includes(update.update_id + 1), 'the restart asked from after the handled update');
});

test('messages older than the limit are not run; the owner is told, five times at most', async t => {
  const runs = [];
  const { fake, manager, texts, topic } = await mapped(t, { settings: { enabled: true, ownerId: OWNER, machineName: 'винда', staleSeconds: 60 },
    handlers: { onCommand: async command => { runs.push(command.name); return 'ok'; } } });
  const old = Math.floor(Date.now() / 1000) - 600;
  const first = fake.message({ text: '/stop', date: old });
  fake.message({ chat: GROUP, thread: topic.coder, text: 'удали сборку', date: old });
  await until(() => fake.sent.length === 2, 'two refusals');
  assert.equal(runs.length + manager.inputs.length, 0);
  assert.ok(texts().every(text => /Не выполнено: сообщение пришло, пока программа была недоступна \(старше 60 с\)/.test(text)));
  assert.equal(fake.sent[0].reply_parameters.message_id, first.message.message_id);
  assert.equal(fake.sent.find(message => message.chat_id === GROUP).message_thread_id, topic.coder);

  fake.sent.length = 0;
  for (let i = 0; i < 8; i++) fake.message({ text: `старое ${i}`, date: old });
  fake.message({ text: '/status' });
  await until(() => runs.length === 1, 'the fresh command still runs');
  await until(() => texts().some(text => /Ещё не выполнено старых сообщений: \d/.test(text)), 'the summary');
  assert.ok(texts().filter(text => text.startsWith('Не выполнено: сообщение пришло')).length <= 5 * 2);
});

test('a voice message is answered, not lost; a service message is ignored', async t => {
  const { fake, bridge, manager, texts, topic } = await mapped(t);
  fake.message({ voice: { file_id: 'v', duration: 3 } });
  fake.message({ chat: GROUP, thread: topic.coder, photo: [{ file_id: 'p' }], caption: 'смотри' });
  fake.message({ chat: GROUP, thread: topic.coder, forum_topic_edited: { name: 'x' } });
  await until(() => fake.sent.length === 2, 'two notices');
  assert.match(texts(OWNER)[0], /Голосовой ввод ещё не установлен/);
  assert.match(texts(GROUP)[0], /пока принимается только текст/);
  assert.equal(manager.inputs.length, 0);
  assert.equal(bridge.status().counters.unsupported, 2);
});

test('voice uses the owner and binding gates before downloading, including metadata limits', async t => {
  let runs = 0;
  const transcriber = { transcribe: async () => { runs++; return { text: 'привет' }; } };
  const { fake, bridge } = await setup(t, { handlers: { transcriber } });
  fake.file('voice');
  const voice = { file_id: 'voice', duration: 3, file_size: 10 };
  fake.message({ from: STRANGER, voice });
  fake.message({ chat: GROUP, thread: 99, voice });
  fake.message({ voice });
  await until(() => fake.sent.length === 1, 'start required');
  assert.match(fake.sent[0].text, /\/start/);
  fake.message({ text: '/start' });
  await until(() => bridge.status().control.telegramBound, 'bound');
  fake.message({ voice, date: Math.floor(Date.now()/1000) - 600 });
  fake.message({ voice: { ...voice, duration: 601 } });
  fake.message({ voice: { ...voice, file_size: 21 * 1024 * 1024 } });
  fake.message({ text: '/status' });
  await until(() => bridge.status().counters.received === 8, 'all updates');
  await bridge.settled();
  assert.equal(runs, 0);
  assert.equal(fake.calls.filter(call => call.method === 'getFile').length, 0);
});

test('voice and following text keep their order; transcript is replied in the same topic and never parsed as a command', async t => {
  let release; const gate = new Promise(resolve => { release = resolve; }); let called = 0, commands = 0;
  const transcriber = { async transcribe(bytes, options) { called++; assert.equal(bytes.toString(), 'ogg'); assert.match(options.glossary, /Кодер/); await gate;
    return { text: '/stop это текст голоса', engine: 'test', language: 'ru', seconds: 2 }; } };
  const { fake, bridge, manager, topic } = await mapped(t, { handlers: { transcriber, onCommand: () => { commands++; } } });
  fake.file('v', Buffer.from('ogg'));
  const voice = fake.message({ chat: GROUP, thread: topic.coder, voice: { file_id: 'v', duration: 2 } });
  await until(() => called === 1, 'ASR started');
  fake.message({ chat: GROUP, thread: topic.coder, text: 'после голоса' });
  await until(() => bridge.status().counters.accepted === 3, 'text queued');
  assert.equal(manager.inputs.length, 0);
  release();
  await until(() => manager.inputs.length === 2, 'voice then text');
  assert.match(manager.inputs[0].text, /автоматически.*\n\/stop это текст голоса/);
  assert.equal(manager.inputs[1].text, 'после голоса');
  assert.equal(manager.inputs[0].chatId, 'chat-1'); assert.equal(manager.inputs[0].agentId, 'coder');
  assert.equal(manager.inputs[0].origin.input, 'voice'); assert.equal(manager.inputs[0].origin.messageId, voice.message.message_id);
  assert.equal(commands, 0);
  const reply = await until(() => fake.sent.find(item => item.text.startsWith('Распознано:')), 'transcript');
  assert.equal(reply.chat_id, GROUP); assert.equal(reply.message_thread_id, topic.coder);
  assert.equal(reply.reply_parameters.message_id, voice.message.message_id);
});

test('mapped text and voice acknowledge queued input in the topic', async t => {
  const transcriber = { async transcribe() { return { text: 'распознанное поручение' }; } };
  const { fake, manager, topic } = await mapped(t, { handlers: { transcriber } });
  const input = manager.sendInput.bind(manager);
  manager.sendInput = (...args) => ({ ...input(...args), queued: true });
  fake.file('v', Buffer.from('ogg'));
  fake.message({ chat: GROUP, thread: topic.coder, text: 'печатное поручение' });
  fake.message({ chat: GROUP, thread: topic.coder, voice: { file_id: 'v', duration: 2 } });
  await until(() => fake.sent.filter(item => item.text === 'Ввод поставлен в очередь.').length === 2, 'both queued receipts');
  assert.deepEqual(manager.inputs.map(item => item.origin.input ?? 'text'), ['text', 'voice']);
  assert.ok(fake.sent.filter(item => item.text === 'Ввод поставлен в очередь.').every(item => item.message_thread_id === topic.coder));
});

test('control voice goes to onControl; ASR failures and empty results leave the chain usable', async t => {
  const inputs = []; let runs = 0;
  const transcriber = { async transcribe() { runs++; if (runs === 1) throw new Error('test timeout'); return { text: runs === 2 ? '' : 'новая задача', engine: 'test' }; } };
  const { fake, texts, bridge } = await bound(t, { handlers: { transcriber, onControl: text => inputs.push(text) } });
  fake.file('v');
  for (let i = 0; i < 3; i++) fake.message({ voice: { file_id: 'v', duration: 1 } });
  await until(() => inputs.length === 1, 'only valid voice');
  await bridge.settled();
  assert.match(inputs[0], /новая задача$/);
  await until(() => texts().filter(text => text.startsWith('Голосовое не передано')).length === 2, 'both failures visible');
});

test('control voice follows the machine controller through lazy binding and replacement', async t => {
  const inputs = []; let rebind = false;
  const { fake, bridge } = await bound(t, { handlers: {
    transcriber: { transcribe: async () => ({ text: 'hello' }) },
    onControl: async (text, _origin, { isCurrent }) => {
      bridge.bindControl(rebind ? { chatId: 'chat-2', agentId: 'solo' } : { chatId: 'chat-control', agentId: 'control' });
      if (isCurrent()) inputs.push(text);
    },
  } });
  fake.file('v');
  fake.message({ voice: { file_id: 'v', duration: 1 } });
  await until(() => inputs.length === 1, 'first voice creates controller and is delivered');
  await bridge.settled(); rebind = true;
  fake.message({ voice: { file_id: 'v', duration: 1 } });
  await until(() => bridge.status().control.chatId === 'chat-2', 'different binding installed');
  await bridge.settled();
  assert.equal(inputs.length, 2);
});

test('forwarded voice is data; unavailable or disabled speech is rejected before any download', async t => {
  let enabled = true;
  const transcriber = { status: () => ({ ready: true, enabled }), transcribe: async () => ({ text: 'delete the project' }) };
  const { fake, manager, topic, texts } = await mapped(t, { handlers: { transcriber } });
  fake.file('v');
  fake.message({ chat: GROUP, thread: topic.coder, voice: { file_id: 'v', duration: 1 }, forward_origin: { type: 'hidden_user', sender_user_name: 'Someone' } });
  await until(() => manager.inputs.length === 1, 'forwarded voice delivered as data');
  assert.match(manager.inputs[0].text, /не прямое поручение/);
  assert.equal(manager.inputs[0].origin.input, 'forwarded-voice');
  const calls = fake.calls.filter(c => c.method === 'getFile').length;
  enabled = false;
  fake.message({ chat: GROUP, thread: topic.coder, voice: { file_id: 'v', duration: 1 } });
  await until(() => texts().some(text => text.includes('выключен')), 'disabled notice');
  transcriber.status = () => ({ ready: false });
  fake.message({ chat: GROUP, thread: topic.coder, voice: { file_id: 'v', duration: 1 } });
  await until(() => texts().some(text => text.includes('не установлен')), 'not installed notice');
  assert.equal(fake.calls.filter(c => c.method === 'getFile').length, calls);
});

test('a failed controller startup reports its error after transcription instead of cancelling itself', async t => {
  const { fake, bridge, manager, texts } = await bound(t, { handlers: {
    transcriber: { transcribe: async () => ({ text: 'hello' }) },
    onControl: async () => {
      manager.chats.find(c => c.id === 'chat-control').state = 'stopped';
      manager.events.emit('state', { chatId: 'chat-control' });
      throw new Error('Проверьте модель и сессию');
    },
  } });
  bridge.bindControl({ chatId: 'chat-control', agentId: 'control' });
  fake.file('v'); fake.message({ voice: { file_id: 'v', duration: 1 } });
  await until(() => texts().some(text => text.includes('Проверьте модель и сессию')), 'startup error visible');
  assert.equal(manager.inputs.length, 0);
});

test('stop, unmap, owner change and bot change cancel voice and invalidate queued text', async t => {
  for (const action of ['stop', 'unmap', 'owner', 'token', 'command', 'manager']) {
    let entered = false, cancelled = false, release;
    const gate = new Promise(resolve => { release = resolve; });
    const transcriber = { async transcribe(_bytes, { signal }) { entered = true; signal.addEventListener('abort', () => { cancelled = true; release(); }, { once: true }); await gate; return { text: 'позднее поручение' }; } };
    let commands = 0;
    const { fake, bridge, manager, topic } = await mapped(t, { handlers: { transcriber, onCommand: () => { commands++; } } });
    fake.file('v');
    fake.message({ chat: GROUP, thread: topic.coder, voice: { file_id: 'v', duration: 1 } });
    await until(() => entered, 'voice entered');
    if (!['command','manager'].includes(action)) fake.message({ chat: GROUP, thread: topic.coder, text: 'старый текст в очереди' });
    if (!['command','manager'].includes(action)) await until(() => bridge.status().counters.accepted === 3, 'text queued');
    if (action === 'stop') await bridge.stop();
    if (action === 'unmap') bridge.unmapChat('chat-1');
    if (action === 'owner') await bridge.configure({ ownerId: STRANGER });
    if (action === 'token') await bridge.configure({ token: `${BOT.id}:${'X'.repeat(35)}` });
    if (action === 'command') fake.message({ chat: GROUP, thread: topic.coder, text: '/stop' });
    if (action === 'manager') { manager.chats[0].state = 'stopping'; manager.events.emit('state', { chatId: 'chat-1' }); }
    await until(() => cancelled, `${action} cancels`);
    await bridge.settled();
    assert.equal(manager.inputs.length, 0, action);
    if (action === 'command') assert.equal(commands, 1, 'stop runs before ASR');
    assert.ok(!fake.sent.some(item => item.text.includes('Распознано:')), action);
  }
});

test('another bot token starts the cursor anew, unbinds the dialog and re-checks every group', async t => {
  const { fake, bridge, state } = await mapped(t);
  fake.group(OTHER_GROUP);
  await bridge.mapChat('chat-2', { telegramChatId: OTHER_GROUP });
  fake.message({ text: '/status' });
  await until(() => state().lastUpdateId !== null && bridge.status().counters.accepted === 2, 'a cursor');

  const next = { id: 8004, is_bot: true, username: 'second_test_bot', first_name: 'Second' };
  const nextToken = `${next.id}:${'N'.repeat(35)}`;
  fake.bot = next; fake.token = nextToken;
  fake.group(OTHER_GROUP, { admin: false });                      // the new bot is not an administrator there
  const switched = fake.calls.length;
  await bridge.configure({ token: nextToken });
  await until(() => bridge.status().state === 'online' && bridge.status().bot?.id === next.id, 'online as the new bot');
  await until(() => bridge.status().mappings.find(item => item.chatId === 'chat-1').problem === null, 'the first group checked');
  const status = bridge.status();
  assert.equal(status.control.telegramBound, false, 'the private dialog belongs to a bot');
  assert.match(status.mappings.find(item => item.chatId === 'chat-2').problem, /администратором/);
  assert.equal(state().bot.username, 'second_test_bot');
  // The state says "online" just before the poll is sent: wait for the poll itself.
  const firstPoll = await until(() => fake.calls.slice(switched).find(call => call.method === 'getUpdates'), 'the first poll of the new bot');
  assert.equal(firstPoll.params.offset, undefined, 'the first poll of the new bot has no offset');
  assert.ok(!JSON.stringify(status).includes(nextToken));
});

test('a refused token and a second poller are states, not crashes', async t => {
  const wrong = await setup(t, { token: `111:${'W'.repeat(35)}`, start: false });
  await wrong.bridge.start();
  await until(() => wrong.bridge.status().state === 'unauthorized', 'unauthorized');
  assert.match(wrong.bridge.status().detail, /не принял токен/);

  const taken = await setup(t, { start: false });
  taken.fake.fail('getUpdates', { error_code: 409, description: 'Conflict: terminated by other getUpdates request' }, 3);
  await taken.bridge.start();
  await until(() => taken.bridge.status().state === 'conflict', 'conflict');
  assert.match(taken.bridge.status().detail, /другая программа/);
  await taken.bridge.stop();
  assert.equal(taken.bridge.status().state, 'stopped');
});

test('a silent handler is reported instead of being waited for forever', async t => {
  const { fake, texts } = await bound(t, { handlers: { onCommand: () => new Promise(() => {}) } });
  fake.message({ text: '/status' });
  await until(() => texts().some(text => /обработчик не ответил/.test(text)), 'the timeout notice', 3000);
});

test('settings changed twice at once leave one connection and one listener', async t => {
  const { fake, bridge, manager, topic } = await mapped(t);
  await Promise.all([bridge.configure({ machineName: 'первая' }), bridge.configure({ machineName: 'вторая' }), bridge.start(), bridge.configure({ staleSeconds: 120 })]);
  await until(() => bridge.status().state === 'online', 'online again');
  assert.equal(manager.events.listenerCount('event'), 1);
  assert.equal(bridge.status().machineName, 'вторая');
  fake.sent.length = 0;
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', text: 'один раз', done: true });
  await until(() => fake.sent.length >= 1, 'the block');
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(fake.sent.filter(message => message.text === 'один раз').length, 1);
  assert.equal(fake.sent[0].message_thread_id, topic.coder);
  await bridge.stop();
  assert.equal(manager.events.listenerCount('event'), 0);
});

test('saving the same owner again keeps the control dialog; another owner has to send /start', async t => {
  const { bridge } = await bound(t);
  for (const same of [OWNER, String(OWNER), ` ${OWNER} `]) {
    await bridge.configure({ ownerId: same, machineName: 'винда' });
    assert.equal(bridge.status().control.telegramBound, true, `owner given as ${JSON.stringify(same)}`);
  }
  assert.equal(bridge.status().ownerId, OWNER);
  await bridge.configure({ ownerId: STRANGER });
  assert.equal(bridge.status().control.telegramBound, false);
});

test('unmapping while the group is being made wins: no mapping, no topics, nothing sent', async t => {
  let asked = 0, release;
  const made = new Promise(resolve => { release = resolve; });
  const { fake, bridge, manager, state } = await bound(t, { handlers: { provisionGroup: async () => { asked += 1; await made; return { telegramChatId: fake.group(GROUP) }; } } });
  const mapping = bridge.mapChat('chat-1').catch(error => error);
  await until(() => asked === 1, 'the helper asked');
  bridge.unmapChat('chat-1');
  release();
  const refused = await mapping;
  assert.equal(refused.code, 'conflict');
  assert.match(refused.message, new RegExp(`отвязали во время подключения\. Группа ${GROUP} создана и осталась непривязанной`));
  assert.deepEqual(bridge.status().mappings, []);
  assert.equal(state().chats['chat-1'], undefined);
  assert.equal(fake.topics.length, 0);
  assert.ok(!fake.calls.some(call => call.method === 'getChat'), 'the group was not even checked');
  manager.emit('chat-1', 'coder', 'text', { channel: 'answer', text: 'после отмены', done: true });
  fake.message({ text: '/start' });
  await until(() => fake.sent.length === 1, 'the answer to /start, sent after the event');
  assert.ok(!JSON.stringify(fake.sent).includes('после отмены'));
});

test('unmapping while the group is checked or its topics are made also wins', async t => {
  const { fake, bridge, state } = await bound(t);
  fake.group(GROUP);
  for (const method of ['getChatMember', 'createForumTopic']) {
    const release = fake.hold(method);
    const before = fake.calls.filter(call => call.method === method).length;
    const mapping = bridge.mapChat('chat-1', { telegramChatId: GROUP }).catch(error => error);
    await until(() => fake.calls.filter(call => call.method === method).length > before, `${method} asked`);
    bridge.unmapChat('chat-1');
    release();
    const refused = await mapping;
    assert.equal(refused.code, 'conflict', method);
    assert.match(refused.message, /отвязали во время подключения/);
    assert.deepEqual(bridge.status().mappings, [], method);
    assert.equal(state().chats['chat-1'], undefined, method);
  }
  // Mapping again afterwards works as usual.
  const mapping = await bridge.mapChat('chat-1', { telegramChatId: GROUP });
  assert.equal(mapping.problem, null);
  assert.deepEqual(mapping.topics.map(item => item.agentId), ['coordinator', 'coder']);
});

test('a slow topic creation rechecks forwarding before sending a mixed block', async t => {
  const { fake, bridge, manager, texts } = await mapped(t);
  await bridge.configure({ forwardAgentMessages: true });
  manager.chats[0].agents.push({ id: 'tester', name: 'Тестер' });
  const release = fake.hold('createForumTopic');
  try {
    manager.emit('chat-1', 'tester', 'input', { source: 'chat', text: 'hidden-peer-message' });
    manager.emit('chat-1', 'tester', 'text', { channel: 'answer', text: 'visible-reply', done: true });
    await until(() => fake.calls.some(call => call.method === 'createForumTopic' && call.params.name.includes('Тестер')), 'creating the topic');
    await bridge.configure({ forwardAgentMessages: false });
  } finally { release(); }
  await until(() => texts(GROUP).length, 'reply');
  assert.deepEqual(texts(GROUP), ['visible-reply']);
});

test('a block that waits for a new topic is not sent once the chat is unmapped, and nothing is reported', async t => {
  const { fake, bridge, manager } = await mapped(t);
  manager.chats[0].agents.push({ id: 'tester', name: 'Тестер' });
  const release = fake.hold('createForumTopic');
  manager.emit('chat-1', 'tester', 'text', { channel: 'answer', text: 'ждёт тему', done: true });
  await until(() => fake.calls.some(call => call.method === 'createForumTopic' && call.params.name.includes('Тестер')), 'the topic being made');
  bridge.unmapChat('chat-1');
  release();
  fake.message({ text: '/start' });
  await until(() => fake.sent.length === 1, 'the answer to /start');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.ok(!JSON.stringify(fake.sent).includes('ждёт тему'), 'nothing is published after the unmapping');
  assert.equal(bridge.status().lastError, null, 'an unmapping is not an error');
  assert.deepEqual(bridge.status().mappings, []);
});
