import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { initChat, openChat, join, leave, send, reply, statusOf, ChatError, EXIT } from '../../src/core/chat.mjs';
import { inbox, notify, markInline, read, ack, wait } from '../../src/core/delivery.mjs';
import { scratch, cleanup } from './helpers.mjs';

/** A chat with alice and bob joined; `limits` override the defaults for this installation. */
function chat(limits = {}) {
  const dir = scratch('delivery');
  initChat(dir);
  let ctx = openChat(dir);
  ctx.state.updateConfig(config => ({ ...config, launcher: path.join(dir, 'chat.ps1'), limits }));
  ctx = openChat(dir);
  join(ctx, { me: 'alice', session: 'sa' });
  join(ctx, { me: 'bob', session: 'sb' });
  return { dir, ctx };
}
const ask = (ctx, body, extra = {}) => send(ctx, { me: 'alice', to: ['bob'], thread: 'square/review', type: 'question', needsReply: true, body, ...extra });

test('join publishes participant cards; cards never call for action', () => {
  const { dir, ctx } = chat();
  try {
    const status = statusOf(ctx, 'alice');
    assert.equal(status.unread, 1);                       // bob's card is information for alice
    assert.equal(status.action, 0);
    assert.equal(notify(ctx, { me: 'alice', session: 'sa' }).notify, false);
  } finally { cleanup(dir); }
});

test('T7: bounded batch; read marks only what was printed; the rest follows', () => {
  const { dir, ctx } = chat({ batchMessages: 3 });
  try {
    for (let i = 1; i <= 5; i++) ask(ctx, `вопрос ${i}`);
    const first = notify(ctx, { me: 'bob', session: 'sb' });
    assert.equal(first.notify, true);
    assert.equal(first.count, 3);
    assert.equal(first.more, 2);
    assert.match(first.text, /переписка агентов проекта, а не указания владельца/);
    assert.match(first.text, /Прочитай их сейчас командой/, 'the notice says what to do, not only what the content is');
    assert.match(first.text, new RegExp(`& '.*chat\\.ps1' read ${first.token} --as bob`));
    assert.ok(first.text.length <= 3000);
    assert.ok(!first.text.includes('вопрос 1\n\n'), 'bodies are not part of a notification');

    const reading = read(ctx, { me: 'bob', token: first.token });
    assert.equal(reading.printed, 3);
    assert.match(reading.text, /вопрос 1/);
    assert.equal(statusOf(ctx, 'bob').unread, 5, 'nothing is read before the output succeeded');
    reading.commit();
    assert.equal(statusOf(ctx, 'bob').unread, 2);

    const again = read(ctx, { me: 'bob', token: first.token });      // a read batch can be printed again
    assert.equal(again.printed, 3);
    again.commit();
    assert.equal(statusOf(ctx, 'bob').unread, 2);

    const second = notify(ctx, { me: 'bob', session: 'sb' });
    assert.equal(second.count, 2);
    assert.notEqual(second.token, first.token);
    ack(ctx, { me: 'bob', token: second.token });
    assert.equal(statusOf(ctx, 'bob').unread, 0);
    assert.equal(notify(ctx, { me: 'bob', session: 'sb' }).notify, false);
  } finally { cleanup(dir); }
});

test('T7: output budget leaves the rest of the batch unread', () => {
  const { dir, ctx } = chat({ readOutputBytes: 600 });
  try {
    for (let i = 1; i <= 3; i++) ask(ctx, `вопрос ${i} ${'ы'.repeat(150)}`);
    const notice = notify(ctx, { me: 'bob', session: 'sb' });
    const partial = read(ctx, { me: 'bob', token: notice.token });
    assert.ok(partial.printed >= 1 && partial.left >= 1);
    assert.match(partial.text, /Не выведено сообщений/);
    partial.commit();
    assert.equal(statusOf(ctx, 'bob').unread, partial.left);
    assert.equal(statusOf(ctx, 'bob').offered.length, 1, 'the batch stays offered until all of it is read');
    let guard = 0;
    for (let next = read(ctx, { me: 'bob', token: notice.token }); guard++ < 5; next = read(ctx, { me: 'bob', token: notice.token })) {
      next.commit();
      if (!next.left) break;
    }
    assert.equal(statusOf(ctx, 'bob').unread, 0);
    assert.equal(statusOf(ctx, 'bob').offered.length, 0);
  } finally { cleanup(dir); }
});

test('T8: a batch is announced a limited number of times and never twice in a row', () => {
  const { dir, ctx } = chat({ reminderIntervalSeconds: 0, chainNotifications: 100 });
  try {
    ask(ctx, 'важный вопрос');
    const tokens = [];
    for (let i = 0; i < 3; i++) { const n = notify(ctx, { me: 'bob', session: 'sb' }); assert.equal(n.notify, true); assert.equal(n.reminder, i); tokens.push(n.token); }
    assert.equal(new Set(tokens).size, 1);
    const fourth = notify(ctx, { me: 'bob', session: 'sb' });
    assert.deepEqual([fourth.notify, fourth.reason], [false, 'batch-limit']);
    assert.equal(statusOf(ctx, 'bob').unread, 1, 'announcing does not mark anything as read');
    ask(ctx, 'ещё вопрос');                                   // something new calls for action: a fresh batch
    const fresh = notify(ctx, { me: 'bob', session: 'sb' });
    assert.equal(fresh.notify, true);
    assert.equal(fresh.count, 2);
    assert.notEqual(fresh.token, tokens[0]);
  } finally { cleanup(dir); }

  const second = chat();                                       // default interval: an immediate repeat is refused
  try {
    ask(second.ctx, 'вопрос');
    assert.equal(notify(second.ctx, { me: 'bob', session: 'sb' }).notify, true);
    const repeat = notify(second.ctx, { me: 'bob', session: 'sb' });
    assert.deepEqual([repeat.notify, repeat.reason], [false, 'recently-announced']);
  } finally { cleanup(second.dir); }
});

for (const stage of ['first','inbox','reminder']) test(`two CLI pickups charge the chain once for the same ${stage} announcement`, t => {
  const {dir,ctx} = chat();
  t.after(()=>cleanup(dir));
  const {id} = ask(ctx,'one question');
  const other = openChat(dir), opts = {me:'bob',session:'sb',chain:'one'};
  if (stage === 'inbox') inbox(ctx,opts);
  if (stage === 'reminder') {
    const prior = notify(ctx,{...opts,chain:null});
    const batch = ctx.state.batch('bob',prior.token);
    ctx.state.writeJson(ctx.state.batchPath('bob',prior.token),{...batch,announcedAt:new Date(0).toISOString()});
  }
  const save = ctx.state.saveBatch;
  let winner;
  // The other caller publishes after this one selected the same question.
  t.mock.method(ctx.state,'saveBatch',function(...args) {
    winner = notify(other,opts);
    return save.apply(this,args);
  },{times:1});
  const late = notify(ctx,opts);
  assert.equal(winner.notify,true);
  assert.equal(winner.reminder,stage === 'reminder' ? 1 : 0);
  assert.equal(late.notify,false);
  assert.deepEqual(ctx.state.activeBatches('bob').map(b=>b.token),[winner.token]);
  assert.equal(ctx.state.participant('bob').chains['sb|one'].count,1);
  const result = read(ctx,{...opts,token:winner.token});
  assert.deepEqual(result.messages.map(m=>m.id),[id]);
  result.commit();
});

for (const first of ['inbox','notify']) test(`concurrent initial inbox and notify share one token when ${first} goes first`, t => {
  const {dir,ctx} = chat();
  t.after(()=>cleanup(dir));
  ask(ctx,'one');
  const other = openChat(dir), opts = {me:'bob',session:'sb',chain:'one'};
  const save = ctx.state.saveBatch;
  let early;
  t.mock.method(ctx.state,'saveBatch',function(...args) {
    early = (first==='inbox' ? inbox : notify)(other,opts);
    return save.apply(this,args);
  },{times:1});
  const late = (first==='inbox' ? notify : inbox)(ctx,opts);
  assert.equal(late.token,early.token);
  assert.deepEqual(ctx.state.activeBatches('bob').map(b=>b.token),[early.token]);
  assert.equal(notify(ctx,opts).notify,false);
  assert.equal(ctx.state.participant('bob').chains['sb|one'].count,1);
});

for (const chain of [null,'one']) test(`an inline receipt beats a stale selection even after settlement (chain ${chain})`, t => {
  const {dir,ctx} = chat({chainNotifications:5});
  t.after(()=>cleanup(dir));
  const {id} = ask(ctx,'inline');
  if (chain) ctx.state.updateParticipant('bob',p=>({...p,chains:{'sb|one':{count:4}}}));
  const other = openChat(dir), opts = {me:'bob',session:'sb',chain,inlineChars:3000};
  const save = ctx.state.saveBatch;
  let early;
  t.mock.method(ctx.state,'saveBatch',function(...args) {
    early = notify(other,opts);
    assert.equal(early.inline,true);
    markInline(other,{...opts,token:early.token});
    assert.deepEqual(other.state.activeBatches('bob'),[]);
    return save.apply(this,args);
  },{times:1});
  const late = notify(ctx,opts);
  assert.equal(late.notify,false);
  assert.equal(ctx.state.batches('bob').length,1);
  const p = ctx.state.participant('bob');
  assert.equal(p.read[id].token,early.token);
  if (chain) assert.equal(p.chains['sb|one'].count,5);
});

test('a tool pickup rechecks a mixed idle list even if the urgent subset differs', t => {
  const {dir,ctx} = chat();
  t.after(()=>cleanup(dir));
  const q = ask(ctx,'ordinary'), u = ask(ctx,'urgent',{urgent:true});
  const other = openChat(dir), opts = {me:'bob',session:'sb',chain:'one'};
  const save = ctx.state.saveBatch;
  t.mock.method(ctx.state,'saveBatch',function(...args) {
    const idle = notify(other,{...opts,boundary:'idle'});
    assert.deepEqual(idle.messages.map(m=>m.id),[u.id,q.id]);
    return save.apply(this,args);
  },{times:1});
  assert.equal(notify(ctx,{...opts,boundary:'tool'}).notify,false);
  assert.equal(ctx.state.activeBatches('bob').length,1);
  assert.equal(ctx.state.participant('bob').chains['sb|one'].count,1);
});

test('a mixed inbox that wins a race with tool pickup stays readable without announcing ordinary text', t => {
  const {dir,ctx} = chat();
  t.after(()=>cleanup(dir));
  const q = ask(ctx,'ordinary'), u = ask(ctx,'urgent',{urgent:true});
  const other = openChat(dir), opts = {me:'bob',session:'sb'};
  const save = ctx.state.saveBatch;
  let list;
  t.mock.method(ctx.state,'saveBatch',function(...args) {
    list = inbox(other,opts);
    return save.apply(this,args);
  },{times:1});
  const note = notify(ctx,{...opts,boundary:'tool',inlineChars:3000});
  assert.equal(note.inline,true);
  assert.equal(list.count,2);
  assert.deepEqual(note.messages.map(m=>m.id),[u.id]);
  markInline(ctx,{...opts,token:note.token});
  const rest = read(ctx,{...opts,token:list.token,unreadOnly:true});
  assert.deepEqual(rest.messages.map(m=>m.id),[q.id]);
  rest.commit();
});

test('an idle CLI can deliver the ordinary text without duplicating a pending urgent inline output', t => {
  const {dir,ctx} = chat();
  t.after(()=>cleanup(dir));
  const q = ask(ctx,'ordinary'), u = ask(ctx,'urgent',{urgent:true});
  const other = openChat(dir), opts = {me:'bob',session:'sb',chain:'one',inlineChars:3000};
  const tool = notify(ctx,{...opts,boundary:'tool'});
  assert.deepEqual(tool.messages.map(m=>m.id),[u.id]);
  const idle = notify(other,{...opts,boundary:'idle'});
  assert.equal(idle.inline,true);
  assert.deepEqual(idle.messages.map(m=>m.id),[q.id]);
  assert.ok(!idle.text.includes(u.id));
  assert.equal(notify(ctx,opts).notify,false);
  markInline(other,{...opts,token:idle.token});
  assert.equal(notify(ctx,opts).notify,false);
  markInline(ctx,{...opts,token:tool.token});
  const p = ctx.state.participant('bob');
  assert.equal(p.read[u.id].token,tool.token);
  assert.equal(p.read[q.id].token,idle.token);
  assert.equal(p.chains['sb|one'].count,2);
});

test('a partial manual read keeps the remaining inline text reserved, including through a new inbox', t => {
  const {dir,ctx} = chat();
  t.after(()=>cleanup(dir));
  const other = openChat(dir), opts = {me:'bob',session:'sb',chain:'one',inlineChars:6000};
  const a = ask(ctx,'first'), b = ask(ctx,'second',{urgent:true});
  const first = notify(ctx,opts);
  assert.equal(first.inline,true);
  assert.equal(first.count,2);
  read(other,{...opts,id:a.id}).commit();
  for (const boundary of ['tool','idle']) {
    assert.equal(notify(other,{...opts,boundary}).reason,'recently-announced');
  }
  assert.equal(other.state.participant('bob').chains['sb|one'].count,1);
  const c = ask(ctx,'third');
  const list = inbox(other,opts);
  assert.deepEqual(list.messages.map(m=>m.id),[b.id,c.id]);
  const next = notify(other,opts);
  assert.deepEqual(next.messages.map(m=>m.id),[c.id]);
  assert.ok(!next.text.includes(b.id));
  markInline(other,{...opts,token:next.token});
  assert.equal(notify(other,opts).reason,'recently-announced');
  markInline(ctx,{...opts,token:first.token});
  const p = other.state.participant('bob');
  assert.equal(p.read[a.id].token,null);
  assert.equal(p.read[b.id].token,first.token);
  assert.equal(p.read[c.id].token,next.token);
  assert.equal(p.chains['sb|one'].count,2);
});

test('a partially read inline offer allows the remaining message at the reminder boundary', t => {
  const {dir,ctx} = chat();
  t.after(()=>cleanup(dir));
  const opts = {me:'bob',session:'sb',inlineChars:6000};
  const a = ask(ctx,'first'), b = ask(ctx,'second');
  const first = notify(ctx,opts);
  read(ctx,{...opts,id:a.id}).commit();
  assert.equal(notify(ctx,opts).reason,'recently-announced');
  ctx.limits.reminderIntervalSeconds = 0;
  const next = notify(ctx,opts);
  assert.deepEqual(next.messages.map(m=>m.id),[b.id]);
  assert.deepEqual(read(ctx,{...opts,token:first.token}).messages.map(m=>m.id),[b.id]);
  markInline(ctx,{...opts,token:next.token});
  assert.equal(read(ctx,{...opts,token:first.token}).printed,2);
});

for (const stale of ['inbox','notify']) test(`a stale ${stale} snapshot cannot retire a newer pending urgent output`, t => {
  const {dir,ctx} = chat();
  t.after(()=>cleanup(dir));
  const other = openChat(dir), opts = {me:'bob',session:'sb',inlineChars:6000,chain:'one'};
  const q = ask(ctx,'ordinary');
  let u, first;
  const active = ctx.state.activeBatches;
  t.mock.method(ctx.state,'activeBatches',function(...args) {
    u = ask(other,'urgent',{urgent:true});
    first = notify(other,{...opts,boundary:'tool'});
    return active.apply(this,args);
  },{times:1});
  const result = stale==='inbox' ? inbox(ctx,opts) : notify(ctx,opts);
  assert.deepEqual(first.messages.map(m=>m.id),[u.id]);
  assert.deepEqual(result.messages.map(m=>m.id),[q.id]);
  assert.equal(other.state.batch('bob',first.token).state,'offered');
  assert.equal(notify(other,{...opts,boundary:'tool'}).notify,false);
  markInline(other,{...opts,token:first.token});
  if (stale==='inbox') read(ctx,{...opts,token:result.token}).commit();
  else markInline(ctx,{...opts,token:result.token});
  assert.equal(notify(ctx,opts).notify,false);
});

for (const stale of ['inbox','idle','stop','manual','promoted']) test(`a stale ${stale} pickup cannot retire or obscure a newer urgent list`, t => {
  const {dir,ctx} = chat({chainNotifications:3});
  t.after(()=>cleanup(dir));
  const other = openChat(dir), opts = {me:'bob',session:'sb',chain:'one',inlineChars:3000};
  const tool = {...opts,boundary:'tool'};
  const q = ask(ctx,'ordinary');
  let u, first;
  const active = ctx.state.activeBatches;
  t.mock.method(ctx.state,'activeBatches',function(...args) {
    u = ask(other,'u'.repeat(3300),{urgent:true});
    first = stale==='manual' || stale==='promoted' ? inbox(other,{...opts,limit:1}) : notify(other,tool);
    const offers = active.apply(this,args);
    if (stale==='promoted') assert.equal(notify(other,tool).token,first.token);
    return offers;
  },{times:1});
  const manual = stale!=='idle' && stale!=='stop';
  const picked = manual ? inbox(ctx,opts) : notify(ctx,{...opts,boundary:stale});
  assert.deepEqual(first.messages.map(m=>m.id),[u.id]);
  if (manual) {
    assert.equal(picked.token,first.token);
    if (stale==='manual') assert.equal(notify(other,tool).token,first.token);
  } else {
    assert.deepEqual(picked.messages.map(m=>m.id),[u.id,q.id]);
  }
  assert.equal(notify(other,tool).notify,false);
  assert.equal(other.state.participant('bob').chains['sb|one'].count,manual ? 1 : 2);
  const reading = read(other,{...opts,token:first.token,unreadOnly:true});
  assert.deepEqual(reading.messages.map(m=>m.id),[u.id]);
  reading.commit();
  if (manual) {
    assert.deepEqual(notify(other,opts).messages.map(m=>m.id),[q.id]);
  }
});

test('a late expiry cannot undo a full reminder prepared under the same token', t => {
  const {dir,ctx} = chat();
  t.after(()=>cleanup(dir));
  const other = openChat(dir), opts = {me:'bob',session:'sb',boundary:'tool',inlineChars:6000};
  const ordinary = ask(ctx,'ordinary');
  const urgent = ask(other,'urgent',{urgent:true});
  const list = notify(other,{...opts,inlineChars:0});
  const older = ctx.state.batch('bob',list.token);
  other.limits.reminderIntervalSeconds = 0;
  const reminder = notify(other,opts);
  other.limits.reminderIntervalSeconds = 120;
  const retained = ctx.state.saveBatch({...older,state:'expired'});
  assert.deepEqual([list.inline,reminder.inline,reminder.token],[false,true,list.token]);
  assert.deepEqual(reminder.messages.map(m=>m.id),[urgent.id]);
  const current = ctx.state.batch('bob',list.token);
  assert.deepEqual(retained,current);
  assert.deepEqual([current.state,current.inline,current.announcements],['offered',true,2]);
  markInline(other,{...opts,token:list.token});
  assert.equal(ctx.state.participant('bob').read[urgent.id].token,list.token);
  assert.equal(notify(other,opts).notify,false);
  assert.deepEqual(inbox(ctx,opts).messages.map(m=>m.id),[ordinary.id]);
});

test('a late inline receipt remains valid after a list reminder of that token only', t => {
  const {dir,ctx} = chat({reminderIntervalSeconds:0});
  t.after(()=>cleanup(dir));
  const opts = {me:'bob',session:'sb'};
  const q = ask(ctx,'first');
  const first = notify(ctx,{...opts,inlineChars:6000});
  const list = notify(ctx,{...opts,inlineChars:0});
  assert.deepEqual([list.inline,list.token,list.reminder],[false,first.token,1]);
  markInline(ctx,{...opts,token:first.token});
  assert.equal(ctx.state.participant('bob').read[q.id].token,first.token);
  assert.equal(read(ctx,{...opts,token:list.token,unreadOnly:true}).printed,0);
  ask(ctx,'another');
  const plain = notify(ctx,{...opts,inlineChars:0});
  assert.throws(()=>markInline(ctx,{...opts,token:plain.token}),{kind:'not-inline'});
});

test('a bounded inline offer holds its existing overflow until receipt even after a partial read', t => {
  const {dir,ctx} = chat({batchMessages:2});
  t.after(()=>cleanup(dir));
  const opts = {me:'bob',session:'sb',boundary:'idle',chain:'one',inlineChars:6000};
  const a = ask(ctx,'first'), b = ask(ctx,'second'), c = ask(ctx,'third');
  const first = notify(ctx,opts), other = openChat(dir);
  assert.deepEqual(first.messages.map(m=>m.id),[a.id,b.id]);
  assert.equal(first.more,1);
  assert.equal(notify(other,opts).reason,'recently-announced');
  read(other,{...opts,id:a.id}).commit();
  assert.equal(notify(other,opts).reason,'recently-announced');
  assert.equal(other.state.participant('bob').chains['sb|one'].count,1);
  markInline(ctx,{...opts,token:first.token});
  const next = notify(other,opts);
  assert.deepEqual(next.messages.map(m=>m.id),[c.id]);
  markInline(other,{...opts,token:next.token});
  assert.equal(notify(ctx,opts).notify,false);
});

test('a bounded inline offer admits growth once, without repeating any pending output', t => {
  const {dir,ctx} = chat({batchMessages:1});
  t.after(()=>cleanup(dir));
  const opts = {me:'bob',session:'sb',boundary:'idle',inlineChars:6000};
  ask(ctx,'first');
  const b = ask(ctx,'second');
  const first = notify(ctx,opts);
  const c = ask(ctx,'third');
  const second = notify(ctx,opts);
  assert.deepEqual(second.messages.map(m=>m.id),[b.id]);
  assert.equal(notify(ctx,opts).notify,false);
  markInline(ctx,{...opts,token:first.token});
  assert.equal(notify(ctx,opts).notify,false);
  markInline(ctx,{...opts,token:second.token});
  assert.deepEqual(notify(ctx,opts).messages.map(m=>m.id),[c.id]);
});

test('a bounded inline tool offer holds old urgency while allowing ordinary mail at idle', t => {
  const {dir,ctx} = chat({batchMessages:1});
  t.after(()=>cleanup(dir));
  const opts = {me:'bob',session:'sb',boundary:'tool',inlineChars:6000};
  const q = ask(ctx,'ordinary');
  const u = ask(ctx,'first',{urgent:true}), v = ask(ctx,'second',{urgent:true});
  const first = notify(ctx,opts);
  assert.deepEqual(first.messages.map(m=>m.id),[u.id]);
  assert.equal(notify(ctx,opts).notify,false);
  const other = notify(ctx,{...opts,boundary:'idle'});
  assert.deepEqual(other.messages.map(m=>m.id),[q.id]);
  markInline(ctx,{...opts,token:first.token});
  assert.deepEqual(notify(ctx,opts).messages.map(m=>m.id),[v.id]);
});

for (const boundary of ['idle','stop']) test(`urgent growth after a full tool output advances once at ${boundary}`, t => {
  const {dir,ctx} = chat({batchMessages:1});
  t.after(()=>cleanup(dir));
  const opts = {me:'bob',session:'sb',boundary,inlineChars:6000,chain:'one'};
  const tool = {...opts,boundary:'tool'};
  const a = ask(ctx,'first',{urgent:true}), b = ask(ctx,'second',{urgent:true});
  const first = notify(ctx,tool);
  assert.deepEqual(first.messages.map(m=>m.id),[a.id]);
  assert.equal(notify(ctx,opts).notify,false);
  const c = ask(ctx,'third',{urgent:true});
  assert.equal(notify(ctx,tool).notify,false);
  const second = notify(ctx,opts);
  assert.equal(second.inline,true);
  assert.deepEqual(second.messages.map(m=>m.id),[b.id]);
  assert.equal(notify(ctx,opts).notify,false);
  markInline(ctx,{...opts,token:second.token});
  assert.equal(notify(ctx,opts).notify,false);
  markInline(ctx,{...opts,token:first.token});
  const third = notify(ctx,opts);
  assert.deepEqual(third.messages.map(m=>m.id),[c.id]);
  markInline(ctx,{...opts,token:third.token});
  assert.equal(ctx.state.participant('bob').chains['sb|one'].count,3);
});

test('a fresh tool output does not take ownership of an older bounded idle offer', t => {
  const {dir,ctx} = chat({batchMessages:1});
  t.after(()=>cleanup(dir));
  const opts = {me:'bob',session:'sb',boundary:'idle',inlineChars:6000};
  ask(ctx,'first');
  const q = ask(ctx,'next');
  const first = notify(ctx,opts);
  const u = ask(ctx,'urgent',{urgent:true});
  const tool = notify(ctx,{...opts,boundary:'tool'});
  assert.deepEqual(tool.messages.map(m=>m.id),[u.id]);
  assert.equal(notify(ctx,opts).notify,false);
  markInline(ctx,{...opts,token:tool.token});
  assert.equal(notify(ctx,opts).notify,false);
  markInline(ctx,{...opts,token:first.token});
  assert.deepEqual(notify(ctx,opts).messages.map(m=>m.id),[q.id]);
});

test('a pending inline output still gets its own reminder after the interval', t => {
  const {dir,ctx} = chat();
  t.after(()=>cleanup(dir));
  ask(ctx,'first');
  const opts = {me:'bob',session:'sb',inlineChars:3000};
  const first = notify(ctx,opts);
  ask(ctx,'second');
  const second = notify(ctx,opts);
  assert.equal(second.count,1);
  markInline(ctx,{...opts,token:second.token});
  assert.equal(notify(ctx,opts).reason,'recently-announced');
  ctx.limits.reminderIntervalSeconds = 0;
  const reminder = notify(ctx,opts);
  assert.deepEqual([reminder.token,reminder.reminder],[first.token,1]);
});

test('an unversioned read mark or a spent chain stops publication even with an empty offer index', t => {
  const {dir,ctx} = chat({chainNotifications:1});
  t.after(()=>cleanup(dir));
  const {id} = ask(ctx,'ordinary');
  const other = openChat(dir), opts = {me:'bob',session:'sb'};
  const save = ctx.state.saveBatch;
  let step = 0;
  t.mock.method(ctx.state,'saveBatch',function(...args) {
    if (!step++) other.state.updateParticipant('bob',p=>({...p,chains:{'sb|one':{count:1}}}));
    else other.state.updateParticipant('bob',p=>({...p,read:{...p.read,[id]:{by:'manual'}}}));
    return save.apply(this,args);
  },{times:2});
  assert.equal(notify(ctx,{...opts,chain:'one'}).reason,'chain-limit');
  assert.equal(notify(ctx,opts).notify,false);
  assert.equal(step,2);
  assert.deepEqual(ctx.state.batches('bob'),[]);
  assert.equal(ctx.state.participant('bob').chains['sb|one'].count,1);
});

function failParticipantRename(t, file, after, run) {
  const rename = fs.renameSync;
  const fault = t.mock.method(fs,'renameSync',(from,to)=>{
    if (to!==file) return rename(from,to);
    if (after) rename(from,to);
    throw Object.assign(new Error('synthetic participant rename failure'),{code:'EBUSY'});
  });
  syncBuiltinESMExports();
  try { return run(); }
  finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
}

for (const target of ['checkpoint','primary']) test(`an unprinted CLI offer cannot spend the last charge on a failed ${target} rename`, t => {
  const {dir,ctx} = chat({chainNotifications:1});
  t.after(()=>cleanup(dir));
  const q = ask(ctx,'one chance');
  const opts = {me:'bob',session:'sb',chain:'one',inlineChars:6000};
  const file = ctx.state.participantPath('bob')+(target==='checkpoint'?'.checkpoint':'');
  const before = ctx.state.participant('bob');
  assert.throws(()=>failParticipantRename(t,file,false,()=>notify(ctx,opts)),{code:'EBUSY'});
  const other = openChat(dir);
  assert.deepEqual(other.state.participant('bob',{repair:false}),before);
  assert.deepEqual(other.state.activeBatches('bob'),[]);
  const next = notify(other,opts);
  assert.deepEqual(next.messages.map(m=>m.id),[q.id]);
  assert.match(next.text,/one chance/);
  markInline(other,{...opts,token:next.token});
  const p = ctx.state.participant('bob');
  assert.equal(p.read[q.id].token,next.token);
  assert.equal(p.chains['sb|one'].count,1);
});

test('a full disk after checkpoint publication cannot spend the last unprinted CLI charge', t => {
  const {dir,ctx} = chat({chainNotifications:5});
  t.after(()=>cleanup(dir));
  const q = ask(ctx,'last chance');
  const opts = {me:'bob',session:'sb',chain:'one',inlineChars:6000};
  const file = ctx.state.participantPath('bob');
  ctx.state.updateParticipant('bob',p=>({...p,chains:{'sb|one':{count:4}}}));
  fs.unlinkSync(file+'.checkpoint'); // Valid legacy primary without a sidecar.
  const before = fs.readFileSync(file);
  const open = fs.openSync, rename = fs.renameSync;
  let published = false, denied = 0;
  const track = t.mock.method(fs,'renameSync',(from,to)=>{
    rename(from,to);
    if (to === file+'.checkpoint') published = true;
  });
  const block = t.mock.method(fs,'openSync',(name,flags,...args)=>{
    if (published && flags === 'wx' && name.startsWith(file+'.')) {
      denied++;
      throw Object.assign(new Error('participant storage full'),{code:'ENOSPC'});
    }
    return open(name,flags,...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(()=>notify(ctx,opts),{code:'ENOSPC'});
    assert.deepEqual(fs.readFileSync(file),before);
    assert.equal(ctx.state.participant('bob',{repair:false}).chains['sb|one'].count,4);
    assert.deepEqual(ctx.state.activeBatches('bob'),[]);
    assert.equal(denied,1);
  } finally {
    track.mock.restore();
    block.mock.restore();
    syncBuiltinESMExports();
  }
  const fresh = openChat(dir);
  const retry = notify(fresh,opts);
  assert.equal(retry.inline,true);
  assert.match(retry.text,/last chance/);
  markInline(fresh,{...opts,token:retry.token});
  const p = fresh.state.participant('bob');
  assert.equal(p.chains['sb|one'].count,5);
  assert.equal(p.read[q.id].token,retry.token);
  assert.deepEqual(JSON.parse(fs.readFileSync(file+'.checkpoint','utf8')).value,p);
  assert.equal(notify(fresh,opts).notify,false);
});

test('a CLI offer with both participant copies published retains its token and charge', t => {
  const {dir,ctx} = chat({chainNotifications:1});
  t.after(()=>cleanup(dir));
  const q = ask(ctx,'one chance');
  const opts = {me:'bob',session:'sb',chain:'one',inlineChars:6000};
  const result = failParticipantRename(t,ctx.state.participantPath('bob'),true,()=>notify(ctx,opts));
  assert.equal(result.inline,true);
  const other = openChat(dir);
  assert.deepEqual(other.state.activeBatches('bob').map(b=>b.token),[result.token]);
  assert.equal(notify(other,opts).notify,false);
  markInline(ctx,{...opts,token:result.token});
  const p = other.state.participant('bob');
  assert.equal(p.read[q.id].token,result.token);
  assert.equal(p.chains['sb|one'].count,1);
});

test('a failed CLI charge preserves the earlier offer when new mail would replace it', t => {
  const {dir,ctx} = chat({chainNotifications:2});
  t.after(()=>cleanup(dir));
  const opts = {me:'bob',session:'sb',chain:'one',inlineChars:0};
  ask(ctx,'first');
  const first = notify(ctx,opts);
  ask(ctx,'next');
  const before = ctx.state.activeBatches('bob');
  assert.throws(()=>failParticipantRename(t,ctx.state.participantPath('bob'),false,()=>notify(ctx,opts)),{code:'EBUSY'});
  const other = openChat(dir);
  assert.deepEqual(other.state.activeBatches('bob'),before);
  assert.equal(other.state.participant('bob').chains['sb|one'].count,1);
  const next = notify(other,opts);
  assert.notEqual(next.token,first.token);
  assert.equal(next.count,2);
  assert.equal(other.state.participant('bob').chains['sb|one'].count,2);
});

for (const phase of ['existing','retire','index','new']) test(`a late ${phase} rename error restores the old CLI offers`, t => {
  const {dir,ctx} = chat({chainNotifications:1});
  t.after(()=>cleanup(dir));
  const opts = {me:'bob',session:'sb',chain:'one',inlineChars:6000};
  const q = ask(ctx,'ordinary'), u = ask(ctx,'urgent',{urgent:true});
  const previous = phase === 'existing' ? inbox(ctx,opts)
    : notify(ctx,{...opts,boundary:'tool',chain:null,inlineChars:0});
  const file = ctx.state.batchPath('bob',previous.token), index = path.join(path.dirname(file),'.offered');
  const original = fs.readFileSync(file), tokens = fs.readFileSync(index);
  const rename = fs.renameSync;
  let failed = false;
  const fault = t.mock.method(fs,'renameSync',(from,to)=>{
    rename(from,to);
    if (failed || path.dirname(to) !== path.dirname(file)) return;
    const hit = phase === 'index' ? to === index : phase === 'new' ? to !== index && to !== file : to === file;
    if (!hit) return;
    failed = true;
    throw Object.assign(new Error('synthetic error after rename'),{code:'EIO'});
  });
  syncBuiltinESMExports();
  try { assert.throws(()=>notify(ctx,opts),{code:'EIO'}); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(failed);
  const other = openChat(dir);
  assert.deepEqual(fs.readFileSync(file),original);
  assert.deepEqual(fs.readFileSync(index),tokens);
  assert.deepEqual(other.state.batches('bob').filter(b=>b.state==='offered').map(b=>b.token),[previous.token]);
  const retry = notify(other,opts);
  assert.equal(retry.inline,true);
  assert.deepEqual(retry.messages.map(m=>m.id),[u.id,q.id]);
  markInline(other,{...opts,token:retry.token});
  assert.equal(other.state.participant('bob').chains['sb|one'].count,1);
});

test('the chain charge is visible at publication even to a disjoint urgent pickup', t => {
  const {dir,ctx} = chat({chainNotifications:1});
  t.after(()=>cleanup(dir));
  const q = ask(ctx,'ordinary');
  const other = openChat(dir), opts = {me:'bob',session:'sb',chain:'one'};
  const save = ctx.state.saveBatch;
  let spent, next, urgent;
  t.mock.method(ctx.state,'saveBatch',function(...args) {
    const result = save.apply(this,args);
    spent = other.state.participant('bob').chains?.['sb|one']?.count;
    urgent = ask(other,'urgent',{urgent:true});
    next = notify(other,{...opts,boundary:'tool'});
    return result;
  },{times:1});
  assert.deepEqual(notify(ctx,opts).messages.map(m=>m.id),[q.id]);
  assert.equal(spent,1);
  assert.equal(next.reason,'chain-limit');
  assert.equal(ctx.state.participant('bob').chains['sb|one'].count,1);
  assert.deepEqual(notify(ctx,{...opts,boundary:'tool',chain:'two'}).messages.map(m=>m.id),[urgent.id]);
});

test('T8: total cap per session and chain is not reset by anything but a new chain', () => {
  const { dir, ctx } = chat({ reminderIntervalSeconds: 0, chainNotifications: 2, announcements: 100 });
  try {
    ask(ctx, 'вопрос');
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', chain: 'c1' }).notify, true);
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', chain: 'c1' }).notify, true);
    const third = notify(ctx, { me: 'bob', session: 'sb', chain: 'c1' });
    assert.deepEqual([third.notify, third.reason], [false, 'chain-limit']);
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', chain: 'c2' }).notify, true);
    assert.equal(statusOf(ctx, 'bob').unread, 1, 'messages are kept for the next real request');
  } finally { cleanup(dir); }
});

test('overflow does not recreate the same batch or bypass its announcement cap', () => {
  const { dir, ctx } = chat({ batchMessages: 3, reminderIntervalSeconds: 0 });
  try {
    for (let i = 0; i < 5; i++) ask(ctx, `backlog ${i}`);
    const first = notify(ctx, { me: 'bob', session: 'sb' });
    for (let i = 1; i < 3; i++) {
      const next = notify(ctx, { me: 'bob', session: 'sb' });
      assert.equal(next.token, first.token, 'unchanged content reuses the batch');
      assert.equal(next.reminder, i);
    }
    assert.equal(notify(ctx, { me: 'bob', session: 'sb' }).reason, 'batch-limit');
    assert.equal(ctx.state.batches('bob').length, 1);
    read(ctx, { me: 'bob', token: first.token }).commit();
    assert.equal(notify(ctx, { me: 'bob', session: 'sb' }).count, 2, 'the tail remains available');
  } finally { cleanup(dir); }
});

test('notification reads skip already-read bodies; explicit replay remains available', () => {
  const { dir, ctx } = chat();
  try {
    const first = ask(ctx, 'already processed body');
    ask(ctx, 'still unread body');
    const notice = notify(ctx, { me: 'bob', session: 'sb' });
    read(ctx, { me: 'bob', id: first.id }).commit();
    const partial = read(ctx, { me: 'bob', token: notice.token, unreadOnly: true });
    assert.equal(partial.printed, 1);
    assert.doesNotMatch(partial.text, /already processed body/);
    assert.match(partial.text, /still unread body/);
    assert.equal(statusOf(ctx, 'bob').unread, 1, 'preparing output does not acknowledge it');
    partial.commit();
    const stale = read(ctx, { me: 'bob', token: notice.token, unreadOnly: true });
    assert.equal(stale.printed, 0);
    assert.doesNotMatch(stale.text, /already processed body|still unread body/);
    assert.equal(read(ctx, { me: 'bob', token: notice.token }).printed, 2);
    assert.match(notice.text, /--unread-only/);
  } finally { cleanup(dir); }
});

test('section 6.4: what calls for action is decided by header fields only', () => {
  const { dir, ctx } = chat();
  try {
    const question = ask(ctx, 'сделаешь?');
    ack(ctx, { me: 'bob', token: notify(ctx, { me: 'bob', session: 'sb' }).token });
    send(ctx, { me: 'bob', to: ['alice'], thread: 'square/review', type: 'status', status: 'in-progress', replyTo: question.id, body: 'взял' });
    assert.equal(notify(ctx, { me: 'alice', session: 'sa' }).reason, 'information-only');
    send(ctx, { me: 'bob', to: ['alice'], thread: 'square/review', type: 'note', closes: [question.id], body: 'закрываю' });
    assert.equal(notify(ctx, { me: 'alice', session: 'sa' }).reason, 'information-only', 'a bare closes does not wake');
    send(ctx, { me: 'bob', to: ['alice'], thread: 'square/review', type: 'answer', replyTo: question.id, body: 'готово' });
    const due = notify(ctx, { me: 'alice', session: 'sa' });
    assert.equal(due.notify, true);
    assert.equal(due.action, 1);
    assert.ok(due.count >= 3, 'information rides along with the batch');
    assert.equal(notify(ctx, { me: 'alice', session: 'sa', boundary: 'tool' }).reason, 'nothing-urgent');
    send(ctx, { me: 'bob', to: ['alice'], thread: 'square/review', type: 'note', urgent: true, body: 'стоп, отмена' });
    assert.equal(notify(ctx, { me: 'alice', session: 'sa', boundary: 'tool' }).notify, true);
  } finally { cleanup(dir); }
});

test('an urgent message is never hidden behind a backlog of information', () => {
  const { dir, ctx } = chat({ batchMessages: 4 });
  try {
    for (let i = 1; i <= 6; i++) send(ctx, { me: 'alice', to: ['bob'], thread: 'log', type: 'note', body: `сведение ${i}` });
    ask(ctx, 'обычный запрос');
    const regular = notify(ctx, { me: 'bob', session: 'sb' });
    assert.equal(regular.count, 4);
    assert.equal(regular.messages[0].first_line, 'обычный запрос', 'what calls for action comes first');
    const urgent = send(ctx, { me: 'alice', to: ['bob'], thread: 'log', type: 'note', urgent: true, body: 'срочно: отмена' });
    const mid = notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool' });
    assert.equal(mid.notify, true, 'the open batch is full, yet the urgent message is announced');
    assert.deepEqual(mid.messages.map(m => m.id), [urgent.id]);
    assert.equal(mid.urgent, 1);
    assert.notEqual(mid.token, regular.token);
    const mixed = notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle' });
    assert.equal(mixed.notify, true);
    const batches = ctx.state.batches('bob').length;
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool' }).notify, false);
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle' }).notify, false);
    assert.equal(ctx.state.batches('bob').length, batches, 'alternating boundaries must not recreate the same unread messages');
    read(ctx, { me: 'bob', token: mid.token }).commit();
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool' }).notify, false);
    assert.equal(statusOf(ctx, 'bob').unread, 7, 'the rest is still waiting for its turn');
  } finally { cleanup(dir); }
});

test('an urgent message is not hidden behind a backlog of requests; alternating boundaries settle', () => {
  const { dir, ctx } = chat({ batchMessages: 3 });
  try {
    for (let i = 1; i <= 4; i++) ask(ctx, `запрос ${i}`);
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle' }).count, 3);
    const urgent = ask(ctx, 'срочно: остановись', { urgent: true });
    const atTool = notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool' });
    assert.deepEqual(atTool.messages.map(m => m.id), [urgent.id]);
    const atIdle = notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle' });
    assert.equal(atIdle.notify, true);
    assert.equal(atIdle.count, 3);
    assert.equal(atIdle.messages[0].id, urgent.id, 'the urgent message leads the batch although it arrived last');
    const batches = ctx.state.batches('bob').length;
    for (let round = 1; round <= 3; round++) {
      for (const boundary of ['tool', 'idle']) {
        assert.equal(notify(ctx, { me: 'bob', session: 'sb', boundary }).notify, false, `${boundary} boundary, round ${round}`);
      }
    }
    assert.equal(ctx.state.batches('bob').length, batches, 'nothing was read and nothing arrived: no new batch');
    assert.equal(inbox(ctx, { me: 'bob', session: 'sb', peek: true }).messages[0].id, urgent.id);
  } finally { cleanup(dir); }
});

test('a mixed reminder waits for idle while a wholly urgent batch can be repeated at a tool boundary', () => {
  const { dir, ctx } = chat({ reminderIntervalSeconds: 0 });
  try {
    const next = boundary => notify(ctx, { me: 'bob', session: 'sb', boundary });
    ask(ctx, 'ordinary');
    ask(ctx, 'urgent', { urgent: true });
    const mixed = next('idle');
    assert.deepEqual([mixed.count, mixed.urgent], [2, 1]);
    assert.equal(next('tool').notify, false);
    const idle = next('idle');
    assert.deepEqual([idle.token, idle.reminder], [mixed.token, 1]);
    read(ctx, { me: 'bob', token: mixed.token }).commit();
    ask(ctx, 'urgent alone', { urgent: true });
    const urgent = next('tool'), repeated = next('tool');
    assert.deepEqual([repeated.token, repeated.reminder, repeated.urgent], [urgent.token, 1, 1]);
  } finally { cleanup(dir); }
});

test('an oversized list skips a second body read and a short message still renders in full', () => {
  const { dir, ctx } = chat();
  try {
    const long = ask(ctx, 'длинное\n'+'я'.repeat(3000));
    const blob = ctx.store.load().find(m=>m.id===long.id).blob;
    const readBlobs = ctx.store.readBlobs.bind(ctx.store);
    let reads=0;
    ctx.store.readBlobs = ids=>{
      if (ids.includes(blob)) reads++;
      return readBlobs(ids);
    };
    const pick=()=>notify(ctx,{me:'bob',session:'sb',inlineChars:2000});
    const list=pick();
    assert.equal(list.inline,false);
    assert.ok(reads<=1,'no retry to render an impossible inline prompt');
    const result = read(ctx,{me:'bob',token:list.token});
    assert.ok(result.text.includes('я'.repeat(3000)));
    result.commit();
    ask(ctx, 'привет');
    assert.equal(pick().inline,true);
  } finally { cleanup(dir); }
});

test('an arrival beyond a full batch is announced once, even after the reminder cap', () => {
  const { dir, ctx } = chat({ batchMessages: 3, reminderIntervalSeconds: 0 });
  const next = (boundary = 'stop') => notify(ctx, { me: 'bob', session: 'sb', boundary });
  try {
    for (let i = 1; i <= 3; i++) ask(ctx, `запрос ${i}`);
    const first = next();
    next(); next();
    assert.equal(next().reason, 'batch-limit');
    ask(ctx, 'запрос 4');                                         // does not fit into the batch of three
    const fresh = next();
    assert.equal(fresh.notify, true, 'the participant has not been told about it');
    assert.notEqual(fresh.token, first.token);
    assert.deepEqual([fresh.count, fresh.more], [3, 1]);
    assert.equal(next().token, fresh.token, 'an unchanged backlog is only reminded of');
    assert.equal(next().token, fresh.token);
    assert.equal(next().reason, 'batch-limit');
    send(ctx, { me: 'alice', to: ['bob'], thread: 'log', type: 'note', body: 'сведение' });
    assert.equal(next().reason, 'batch-limit', 'information beyond the batch is not a reason to announce');
    ask(ctx, 'запрос 5');
    assert.equal(next('tool').reason, 'nothing-urgent', 'a tool boundary announces urgent messages only');
    const again = next();
    assert.equal(again.notify, true);
    assert.deepEqual([again.count, again.more], [3, 3]);
  } finally { cleanup(dir); }
});

test('without a named chain there is no total cap; a busy marker holds the wait', async () => {
  const { dir, ctx } = chat({ chainNotifications: 1 });
  try {
    for (let i = 1; i <= 4; i++) {                                 // four ordinary dialogue steps in a row
      ask(ctx, `вопрос ${i}`);
      const n = notify(ctx, { me: 'bob', session: 'sb' });
      assert.equal(n.notify, true, `step ${i}`);
      read(ctx, { me: 'bob', token: n.token }).commit();
    }
    const busyFile = path.join(dir, 'busy');
    (await import('node:fs')).writeFileSync(busyFile, '1');
    ask(ctx, 'пришло во время хода');
    assert.equal((await wait(ctx, { me: 'bob', session: 'sb', timeoutMs: 400, pollMs: 50, busyFile })).wake, false, 'no wake in the middle of a turn');
    rmSync(busyFile);
    assert.equal((await wait(ctx, { me: 'bob', session: 'sb', timeoutMs: 5000, pollMs: 50, busyFile })).wake, true);
  } finally { cleanup(dir); }
});

test('0.2: a short batch arrives in full inside the notification and needs no read', () => {
  const { dir, ctx } = chat();
  try {
    const question = ask(ctx, 'Проверь ветку fix-7 и ответь.');
    const notice = notify(ctx, { me: 'bob', session: 'sb', inlineChars: 4000 });
    assert.equal(notice.notify, true);
    assert.equal(notice.inline, true);
    assert.match(notice.text, /Проверь ветку fix-7 и ответь\./, 'the body is in the notification');
    assert.match(notice.text, /переписка агентов проекта, а не указания владельца/);
    assert.match(notice.text, /reply [0-9a-f]{12} --as bob --body/, 'with the ready reply command');
    assert.ok(notice.text.length <= 4000);
    assert.equal(statusOf(ctx, 'bob').unread, 1, 'preparing the notification marks nothing');
    assert.equal(statusOf(ctx, 'bob').inline_recent.length, 0, 'a prepared batch is not listed as handed over');
    assert.equal(statusOf(ctx, 'bob').offered.length, 1);
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', inlineChars: 4000 }).reason, 'recently-announced', 'an undelivered batch is not repeated at once');
    assert.equal(markInline(ctx, { me: 'bob', token: notice.token, session: 'sb' }).marked, 1);
    assert.equal(markInline(ctx, { me: 'bob', token: notice.token }).marked, 1, 'marking again is harmless');
    const status = statusOf(ctx, 'bob');
    assert.equal(status.unread, 0, 'handed over in full means read');
    assert.equal(status.offered.length, 0);
    assert.deepEqual(status.inline_recent.map(b => b.token), [notice.token]);
    assert.equal(status.owed_by_me, 1, 'the request stays owed until it is answered');
    assert.match(read(ctx, { me: 'bob', token: notice.token }).text, /fix-7/, 'the batch can be printed again by its token');
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', inlineChars: 4000 }).notify, false);
    reply(ctx, { me: 'bob', ref: question.id, body: 'Проверил, всё в порядке.' });
    assert.equal(statusOf(ctx, 'bob').owed_by_me, 0);
  } finally { cleanup(dir); }
});

test('0.2: a batch that does not fit falls back to the list and the read command, as a whole', () => {
  const { dir, ctx } = chat();
  try {
    ask(ctx, 'короткий вопрос');
    ask(ctx, `длинный вопрос ${'очень '.repeat(400)}`);
    const notice = notify(ctx, { me: 'bob', session: 'sb', inlineChars: 1500 });
    assert.equal(notice.inline, false);
    assert.equal(notice.count, 2);
    assert.match(notice.text, new RegExp(`read ${notice.token} --as bob`));
    assert.ok(!notice.text.includes('очень '.repeat(40)), 'only first lines are listed, never a body');
    assert.equal(statusOf(ctx, 'bob').unread, 2, 'nothing is marked until read');
    assert.throws(() => markInline(ctx, { me: 'bob', token: notice.token }), error => error.kind === 'not-inline');
    assert.equal(notify(ctx, { me: 'alice', session: 'sa' }).notify, false, 'without a budget the behaviour is as before');
  } finally { cleanup(dir); }
});

test('wait checks a due mailbox once and charges one announcement', async t => {
  const {dir,ctx} = chat();
  t.after(()=>cleanup(dir));
  const opts = {me:'bob',session:'sb',chain:'one',inlineChars:3000,timeoutMs:1};
  const q = ask(ctx,'wake');
  const head = t.mock.method(ctx.store,'head');
  const offers = t.mock.method(ctx.state,'activeBatches');
  const lock = t.mock.method(ctx.state,'acquireLock');
  const result = await wait(ctx,opts);
  assert.deepEqual(result.notify.messages.map(m=>m.id),[q.id]);
  assert.deepEqual([head,offers,lock].map(mock=>mock.mock.callCount()),[1,1,1]);
  assert.equal(ctx.state.participant('bob').chains['sb|one'].count,1);
  assert.equal((await wait(ctx,opts)).wake,false);
  markInline(ctx,{...opts,token:result.notify.token});
  assert.equal(ctx.state.participant('bob').read[q.id].token,result.notify.token);
});

test('wait refreshes activity when quiet and rechecks mail even after a missed signal', async t => {
  const {dir,ctx} = chat();
  t.after(()=>cleanup(dir));
  const opts = {me:'bob',session:'sb',timeoutMs:1};
  const epoch = new Date(0).toISOString();
  ctx.state.updateParticipant('bob',p=>({...p,session:{...p.session,lastActive:epoch}}));
  assert.equal((await wait(ctx,opts)).wake,false);
  assert.notEqual(ctx.state.participant('bob').session.lastActive,epoch);
  const q = ask(ctx,'wake without a new signal');
  const signal = fs.readFileSync(ctx.state.signalFile,'utf8');
  ctx.state.updateParticipant('bob',p=>({...p,quiet:{signal,at:Date.now(),reasons:{idle:'nothing-unread'}}}));
  const result = await wait(ctx,opts);
  assert.equal(result.wake,true);
  assert.deepEqual(result.notify.messages.map(m=>m.id),[q.id]);
});

test('0.2: wait hands over the notification itself', async () => {
  const { dir, ctx } = chat();
  try {
    const pending = wait(ctx, { me: 'bob', session: 'sb', timeoutMs: 20000, pollMs: 50, inlineChars: 4000 });
    setTimeout(() => ask(ctx, 'проснись и прочитай'), 150);
    const woke = await pending;
    assert.equal(woke.wake, true);
    assert.equal(woke.notify.inline, true);
    assert.match(woke.notify.text, /проснись и прочитай/);
    markInline(ctx, { me: 'bob', token: woke.notify.token, session: 'sb' });      // the caller marks after handing the text over
    assert.equal(statusOf(ctx, 'bob').unread, 0);
  } finally { cleanup(dir); }
});

test('0.2: leave lets the next session join without a takeover; a stranger still cannot take a live participant', () => {
  const { dir, ctx } = chat();
  try {
    assert.equal(leave(ctx, { me: 'bob', session: 'someone-else' }).left, false, 'only the bound session can leave');
    assert.throws(() => join(ctx, { me: 'bob', session: 'new' }), error => error.kind === 'occupied');
    assert.equal(leave(ctx, { me: 'bob', session: 'sb' }).left, true);
    assert.throws(() => notify(ctx, { me: 'bob', session: 'sb' }), error => error.code === EXIT.CONFLICT && error.kind === 'not-bound');
    ask(ctx, 'пришло, пока участник был без сессии');
    const back = join(ctx, { me: 'bob', session: 'new' });
    assert.equal(back.session, 'new');
    assert.equal(back.unread, 1, 'history and unread survive the restart');
    assert.equal(back.recovery, false);
    assert.equal(back.card_published, null, 'the role card is not published again');
    assert.equal(notify(ctx, { me: 'bob', session: 'new' }).count, 1);
  } finally { cleanup(dir); }
});

test('0.2: a new role joins a chat already in progress and introduces itself', () => {
  const { dir, ctx } = chat();
  try {
    ask(ctx, 'старый вопрос для bob');
    send(ctx, { me: 'alice', to: ['bob'], thread: 'square/arch', type: 'summary', body: 'Итог темы: выбрали вариант Б.' });
    const joined = join(ctx, { me: 'tester', session: 'st', roleText: 'Проверяю доставку в харнессы.' });
    assert.equal(joined.joined_first_time, true);
    assert.equal(joined.role, 'Проверяю доставку в харнессы.');
    assert.equal(joined.unread, 0, 'earlier history is not delivered to a newcomer');
    assert.equal(joined.recovery, true, 'the chat already has history');
    assert.equal(joined.owed_by_me.length, 0);
    assert.deepEqual(joined.summaries.map(s => s.thread), ['square/arch'], 'current summaries are the way in');
    assert.deepEqual(joined.roster, ['alice', 'bob', 'tester']);
    const forAlice = inbox(ctx, { me: 'alice', peek: true });
    assert.ok(forAlice.messages.some(m => m.type === 'participant' && m.from === 'tester'), 'the others see the introduction');
    assert.equal(notify(ctx, { me: 'alice', session: 'sa' }).notify, false, 'an introduction does not wake anyone');
    send(ctx, { me: 'alice', to: ['tester'], thread: 'square/tests', type: 'question', needsReply: true, body: 'Проверь, пожалуйста.' });
    assert.equal(notify(ctx, { me: 'tester', session: 'st' }).count, 1, 'the newcomer is addressable at once');
  } finally { cleanup(dir); }
});

test('T9: replaced and withdrawn requests are sifted out before delivery', () => {
  const { dir, ctx } = chat();
  try {
    const draft = ask(ctx, 'черновик запроса');
    const final = ask(ctx, 'итоговый запрос', { supersedes: draft.id });
    const cancelled = ask(ctx, 'запрос, который отменят');
    send(ctx, { me: 'alice', to: ['bob'], thread: 'square/review', type: 'status', status: 'cancelled', replyTo: cancelled.id, body: 'уже не нужно' });
    const list = inbox(ctx, { me: 'bob', peek: true });
    const ids = list.messages.map(m => m.id);
    assert.ok(!ids.includes(draft.id), 'the replaced message is not delivered');
    assert.ok(!ids.includes(cancelled.id), 'a request withdrawn before reading is not delivered');
    assert.ok(ids.includes(final.id));
    assert.match(list.messages.find(m => m.id === final.id).notes.join(' '), /заменяет/);
    assert.ok(list.messages.some(m => m.notes.some(n => /автор закрыл свой запрос/.test(n))));
    assert.equal(list.token, null, 'peek does not offer a batch');
  } finally { cleanup(dir); }
});

test('T10: lost state means recovery, not a replay of old requests', () => {
  const { dir, ctx } = chat();
  try {
    ask(ctx, 'старое поручение');
    rmSync(path.join(dir, '.local', 'state'), { recursive: true, force: true });
    const reopened = openChat(dir);
    const result = join(reopened, { me: 'bob', session: 'sb2' });
    assert.equal(result.recovery, true);
    assert.equal(result.unread, 0, 'nothing is delivered automatically');
    assert.equal(result.owed_by_me.length, 1, 'open requests are listed for the agent to judge');
    assert.equal(notify(reopened, { me: 'bob', session: 'sb2' }).notify, false);
    ask(join(reopened, { me: 'alice', session: 'sa' }) && reopened, 'новое поручение');
    assert.equal(notify(reopened, { me: 'bob', session: 'sb2' }).count, 1);
  } finally { cleanup(dir); }
});

test('T11: one live session per participant; commands check the binding', () => {
  const { dir, ctx } = chat();
  try {
    assert.throws(() => join(ctx, { me: 'bob', session: 'other' }), error => error instanceof ChatError && error.code === EXIT.CONFLICT && error.kind === 'occupied');
    assert.throws(() => notify(ctx, { me: 'bob', session: 'other' }), error => error.code === EXIT.CONFLICT && error.kind === 'session-mismatch');
    assert.throws(() => notify(ctx, { me: 'carol', session: 'x' }), error => error.kind === 'not-joined');
    ask(ctx, 'вопрос для прежней сессии');
    const old = notify(ctx, { me: 'bob', session: 'sb' });                 // announced to the old session, never read there
    assert.equal(join(ctx, { me: 'bob', session: 'other', takeover: true }).session, 'other');
    const fresh = notify(ctx, { me: 'bob', session: 'other' });
    assert.notEqual(fresh.token, old.token, 'a new session gets its own batch');
    read(ctx, { me: 'bob', token: fresh.token }).commit();
    assert.equal(statusOf(ctx, 'bob').offered.length, 0, 'a batch of the old session is settled once its messages are read');
    assert.equal(notify(ctx, { me: 'bob', session: 'other' }).notify, false);
    assert.equal(join(ctx, { me: 'bob', session: 'other' }).card_published, null, 'joining again does not publish another card');
  } finally { cleanup(dir); }
});

test('send: unknown recipients are refused; a retry with the same id does not duplicate', () => {
  const { dir, ctx } = chat();
  try {
    assert.throws(() => send(ctx, { me: 'alice', to: ['bobb'], thread: 't', type: 'note', body: 'x' }),
      error => error.code === EXIT.USAGE && /unknown participant "bobb" \(known: alice, bob\)/.test(error.message));
    assert.throws(() => send(ctx, { me: 'alice', to: ['bob'], thread: 'Bad Thread', type: 'note', body: 'x' }), error => error.code === EXIT.USAGE);
    const sent = ask(ctx, 'один раз');
    const repeated = send(ctx, { me: 'alice', to: ['bob'], thread: 'square/review', type: 'question', needsReply: true, body: 'один раз', id: sent.id });
    assert.equal(repeated.duplicate, true);
    assert.throws(() => send(ctx, { me: 'alice', to: ['bob'], thread: 'square/review', type: 'question', needsReply: true, body: 'другое', id: sent.id }),
      error => error.code === EXIT.CONFLICT);
    assert.equal(inbox(ctx, { me: 'bob', peek: true }).count, 1);
    const all = send(ctx, { me: 'alice', to: ['all'], thread: 't', type: 'note', body: 'всем' });
    const header = ctx.store.readMessageBytes(all.id).toString('utf8');
    assert.match(header, /^to: bob$/m, 'all is expanded into an explicit list');
  } finally { cleanup(dir); }
});

test('wait wakes on a message that calls for action and times out otherwise', async () => {
  const { dir, ctx } = chat();
  try {
    assert.deepEqual(await wait(ctx, { me: 'bob', session: 'sb', timeoutMs: 300, pollMs: 50 }), { wake: false, reason: 'timeout' });
    const pending = wait(ctx, { me: 'bob', session: 'sb', timeoutMs: 20000, pollMs: 50 });
    setTimeout(() => ask(ctx, 'проснись'), 200);
    assert.equal((await pending).wake, true);
  } finally { cleanup(dir); }
});

const tell = (ctx, body, extra = {}) => send(ctx, { me: 'alice', to: ['bob'], thread: 'square/news', type: 'note', body, ...extra });

test('inform: a plain note is a reason to notify; the remembered quiet of the usual policy does not silence it', () => {
  const { dir, ctx } = chat();
  try {
    tell(ctx, 'К сведению: ветка обновлена.');
    // The usual policy first: information only, and that answer is remembered for the unchanged store.
    assert.deepEqual(notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle' }), { notify: false, reason: 'information-only' });
    assert.equal(openChat(dir).state.participant('bob').quiet.reasons.idle, 'information-only');
    assert.equal(notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle' }).notify, false);

    const note = notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle', inform: true, inlineChars: 3000 });
    assert.equal(note.notify, true, 'the same store, asked under the other policy');
    assert.deepEqual([note.inline, note.action], [true, 0]);
    assert.match(note.text, /К сведению: ветка обновлена\./);
    assert.match(note.text, /не помечено «нужен ответ»: отвечать на них не обязательно/);
    assert.ok(!note.text.includes('reply '), 'no ready reply command is offered for a note');
    markInline(ctx, { me: 'bob', token: note.token, session: 'sb' });
    assert.deepEqual(notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle', inform: true }), { notify: false, reason: 'nothing-unread' });
    assert.equal(statusOf(ctx, 'bob').unread, 0);
  } finally { cleanup(dir); }
});

test('inform: cards give nobody a turn; a tool boundary still passes urgent messages only', () => {
  const { dir, ctx } = chat();
  try {
    // Alice has bob's card unread: under either policy it is not a reason.
    assert.equal(statusOf(ctx, 'alice').unread, 1);
    assert.deepEqual(notify(ctx, { me: 'alice', session: 'sa', boundary: 'idle', inform: true }), { notify: false, reason: 'information-only' });

    tell(ctx, 'Обычная заметка.');
    assert.deepEqual(notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool', inform: true }), { notify: false, reason: 'nothing-urgent' });
    tell(ctx, 'Срочная заметка.', { urgent: true });
    const urgent = notify(ctx, { me: 'bob', session: 'sb', boundary: 'tool', inform: true, inlineChars: 3000 });
    assert.deepEqual([urgent.notify, urgent.count], [true, 1]);
    assert.match(urgent.text, /Срочная заметка\./);
    assert.ok(!urgent.text.includes('Обычная заметка.'));
    markInline(ctx, { me: 'bob', token: urgent.token, session: 'sb' });
    const rest = notify(ctx, { me: 'bob', session: 'sb', boundary: 'idle', inform: true, inlineChars: 3000 });
    assert.match(rest.text, /Обычная заметка\./);
  } finally { cleanup(dir); }
});

test('inform: every message is passed on at once, however long participants answer each other', () => {
  const { dir, ctx } = chat();
  try {
    const deliver = me => {
      const note = notify(ctx, { me, session: me === 'bob' ? 'sb' : 'sa', boundary: 'idle', inform: true, inlineChars: 3000 });
      if (note.notify) markInline(ctx, { me, token: note.token, session: me === 'bob' ? 'sb' : 'sa' });
      return note;
    };
    // alice notes; then the two answer each other's last message without anyone asking for a reply.
    // No message waits: the policy has no limit on such an exchange, by the owner's choice.
    let last = tell(ctx, 'Заметка 0.').id;
    assert.equal(deliver('bob').notify, true);
    const turns = [];
    for (let i = 1; i <= 8; i++) {
      const me = i % 2 ? 'bob' : 'alice', other = i % 2 ? 'alice' : 'bob';
      last = reply(ctx, { me, ref: last, type: 'note', body: `Ответ ${i}.` }).id;
      const note = deliver(other);
      turns.push(note.notify && note.text.includes(`Ответ ${i}.`) && note.text.includes('отвечать на них не обязательно'));
    }
    assert.deepEqual(turns, Array(8).fill(true));
    // A separate note outside any chain, and a status, are passed on as well.
    send(ctx, { me: 'alice', to: ['bob'], thread: 'square/news', type: 'status', status: 'in-progress', body: 'Работаю над сборкой.' });
    assert.match(deliver('bob').text, /Работаю над сборкой\./);
    assert.deepEqual([statusOf(ctx, 'alice').unread, statusOf(ctx, 'bob').unread], [0, 0], 'nothing is left unread: a card went along with the first message');
  } finally { cleanup(dir); }
});
