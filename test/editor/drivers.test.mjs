// Provider drivers against stand-in executables that speak the recorded protocols without a model:
// turn accounting, increments and results, tools, approvals, input during a turn, interrupt, resume.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { claudeDriver } from '../../src/editor/providers/claude.mjs';
import { codexDriver } from '../../src/editor/providers/codex.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

function checked({ measurement:m,...result }, source) {
  assert.ok(Number.isSafeInteger(m.sent) && m.sent <= m.observed);
  assert.deepEqual(m, { version:1,source,sent:m.sent,observed:m.observed,calls:[],compactions:[],
    execution:source === 'claude' ? 'unknown' : 'started', ...(source === 'codex' && { model:null }) });
  return result;
}

const CLAUDE = fileURLToPath(new URL('./stand-in-claude.mjs', import.meta.url));
const CODEX = fileURLToPath(new URL('./stand-in-codex.mjs', import.meta.url));

const until = async (check, what, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

function start(t, driver, executable, { env = {}, ...options } = {}) {
  const dir = scratch('achat-driver');
  t.after(() => cleanup(dir));
  const log = path.join(dir, 'log.ndjson');
  const events = [];
  const session = driver.open({ executable, cwd: dir, addDirs: [], model: 'haiku', effort: 'low', permissions: 'full', instructions: 'Ты проверочный агент.',
    resume: null, dataDir: dir, env: { ...process.env, STANDIN_LOG: log, ...env }, ...options }, (type, data) => events.push({ type, data }));
  t.after(() => session.close().catch(() => {}));
  const of = type => events.filter(e => e.type === type).map(e => e.data);
  return {
    session, events, of, dir,
    logged: () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    turns: n => until(() => of('turn-completed').length >= n && of('turn-completed'), `${n} completed turn(s)`),
    answers: () => of('text').filter(d => d.done && d.channel === 'answer').map(d => d.text),
  };
}

const sessionTitle = '[AC]Демо проект-Чат "Пример"-Участник';

test('Codex sends the title once before first input, tolerates rejection or silence and preserves names on resume', async t => {
  for (const mode of ['ok', 'reject', 'ignore', 'resume']) {
    const resume = mode === 'resume' ? 'thread-1' : null;
    const s = start(t, codexDriver(), CODEX, { sessionTitle, resume, env: { STANDIN_NAME: mode } });
    const { sessionId } = await s.session.ready;
    s.session.send('hello');
    assert.equal((await s.turns(1))[0].outcome, 'ok');
    const calls = s.logged().filter(e => ['thread/name/set', 'turn/start'].includes(e.method));
    assert.deepEqual(calls.map(e => e.method), resume ? ['turn/start'] : ['thread/name/set', 'turn/start']);
    if (!resume) assert.deepEqual(calls[0].params, { threadId: sessionId, name: sessionTitle });
    if (mode === 'ignore') {
      await new Promise(resolve => setTimeout(resolve, 2100));
      assert.equal(s.logged().filter(e => e.method === 'thread/name/set').length, 1);
    }
    await s.session.close();
  }
});

test('Claude passes one name argument only on supported fresh starts', async t => {
  const previous = '00000000-0000-4000-8000-000000000001';
  for (const [providerVersion, resume, named] of [
    ['2.1.76', null, true], ['2.1.353', null, true], ['2.1.75', null, false],
    [undefined, null, false], ['2.1.353', previous, false],
  ]) {
    const s = start(t, claudeDriver(), CLAUDE, { providerVersion, sessionTitle, resume });
    await s.session.ready;
    const { args } = s.logged()[0];
    assert.equal(args.includes('--name'), named);
    if (named) assert.equal(args[args.indexOf('--name') + 1], sessionTitle);
    await s.session.close();
  }
});

test('Claude rejects an answer after interrupt was written but before the result',async t=>{
  const s=start(t,claudeDriver(),CLAUDE);
  await s.session.ready;
  s.session.send('interactive');
  const q=await until(()=>s.of('question')[0],'request');
  await s.session.interrupt();
  assert.throws(()=>q.reply([['Red']]),{code:'conflict',questionPending:true});
  assert.equal((await s.turns(1))[0].outcome,'interrupted');
});

test('Claude only unlocks the live question on a matching interrupt refusal', async t=>{
  const s=start(t,claudeDriver(),CLAUDE);
  await s.session.ready;
  // Hold only interrupt commands to control the ordering of their replies.
  const write=s.session.write.bind(s.session), pending=[];
  s.session.write=event=>event.request?.subtype==='interrupt' ? pending.push(event.request_id) : write(event);
  const refuse=request_id=>s.session.onEvent({type:'control_response',response:{subtype:'error',request_id,error:'refused'}});
  for(const i of [0,1]){
    s.session.send('interactive');
    const q=await until(()=>s.of('question')[i],'request');
    await s.session.interrupt();
    await s.session.interrupt();
    assert.equal(pending.length,i+1);
    refuse(i ? pending[0] : 'other');
    assert.throws(()=>q.reply([['Red']]),{code:'conflict',questionPending:true});
    refuse(pending[i]);
    q.reply([['Blue']]);
    assert.equal((await s.turns(i+1))[i].outcome,'ok');
    assert.ok(s.answers()[i].endsWith('Blue'));
    assert.throws(()=>q.reply([['Red']]),{code:'conflict'});
  }
});

test('Claude holds new questions until the current interrupt is refused or the turn ends', async t=>{
  const s=start(t,claudeDriver(),CLAUDE);
  await s.session.ready;
  const write=s.session.write.bind(s.session), onRequest=s.session.onRequest.bind(s.session);
  const interrupts=[], requests=[], replies=[];
  s.session.write=event=>{
    if(event.request?.subtype==='interrupt') return interrupts.push(event);
    if(event.type==='control_response') replies.push(event.response);
    write(event);
  };
  s.session.onRequest=event=>{ requests.push(event); onRequest(event); };
  const refuse=request_id=>s.session.onEvent({type:'control_response',response:{subtype:'error',request_id}});
  for(const i of [0,1]){
    s.session.send('interactive');
    await s.session.interrupt();
    const ask=await until(()=>requests[i],'question during interrupt');
    const id=interrupts[i].request_id;
    refuse(i ? interrupts[0].request_id : 'unrelated');
    assert.equal(replies.length,i);
    assert.equal(s.of('question').length,i);
    if(i===0){
      onRequest({...ask, request_id:'cancelled'});
      s.session.onEvent({type:'control_cancel_request',request_id:'cancelled'});
      refuse(id);
      refuse(id);
      assert.deepEqual(s.of('question').map(q=>q.nativeId),[ask.request_id]);
      s.of('question')[0].reply([['Blue']]);
      assert.equal((await s.turns(1))[0].outcome,'ok');
      assert.ok(s.answers()[0].endsWith('Blue'));
    }else{
      s.session.onEvent({type:'control_response',response:{subtype:'success',request_id:id}});
      refuse(id);
      assert.equal(s.of('question').length,1);
      write(interrupts[i]);
      assert.equal((await s.turns(2))[1].outcome,'interrupted');
      refuse(id);
    }
  }
  assert.deepEqual(replies.map(r=>r.request_id),[requests[0].request_id]);
  assert.equal(s.of('question').length,1);
});

for (const provider of ['codex','claude']) test(provider+' questions reach the current turn even in Full Access',async t=>{
  const codex=provider==='codex';
  const s=codex?start(t,codexDriver(),CODEX,{model:'standin-large'}):start(t,claudeDriver(),CLAUDE);
  await s.session.ready;
  for (const i of [0,1]) {
    s.session.send('interactive');
    const q=await until(()=>s.of('question')[i],'request');
    assert.equal(q.fields[0].multiple,!codex);
    assert.equal(q.fields.at(-1).other,true);
    q.reply(i?null:codex?[['Dark'],['My note']]:[['Red','Blue']]);
    await s.turns(i+1);
    const expected=codex?(i?'{}':'{"theme":{"answers":["Dark"]},"comment":{"answers":["My note"]}}'):(i?'deny':'Red, Blue');
    assert.ok(s.answers()[i].endsWith(expected),s.answers()[i]);
  }
  assert.equal(s.of('approval').length,0);
  assert.equal(s.of('turn-started').length,2);
});

test('usage: one Codex turn includes every call once, excluding old and foreign notifications', async t => {
  const s = start(t, codexDriver(), CODEX, { model: 'standin-large' });
  await s.session.ready;
  s.session.send('measure-usage');
  assert.deepEqual((await s.turns(1))[0].usage, { input: 200, cached: 120, output: 20, reasoning: 8 });
  assert.deepEqual(s.of('context-window').map(e => e.contextWindow), [
    { used: 110, limit: 1000 }, { used: 110, limit: 1000 }, null, { used: 110, limit: 1000 },
  ]);
  s.session.send('no measurement');
  assert.equal((await s.turns(2))[1].usage, undefined);
});

test('Claude confirms only the exact top-level replay and settles an unanswered input on Stop',async t=>{
  const s = start(t,claudeDriver(),CLAUDE).session;
  await s.ready;
  const events = [], reports = [];
  const trace = {current:()=> 'k',attempt:()=>({report:status=>reports.push(status)})};
  s.write = e=>events.push(e);
  const ack = s.sendTracked('test',[],{trace});
  const replay = {...events[0],isReplay:true};
  for (const patch of [{session_id:'other'},{uuid:'other'},{parent_tool_use_id:'child'}])
    s.onUser({...replay,...patch});
  assert.deepEqual(reports,[]);
  s.onUser(replay);
  assert.equal((await ack).status,'accepted');
  const next = s.sendTracked('next',[],{trace});
  s.stopInput();
  assert.equal((await next).status,'unknown');
  assert.deepEqual(reports,['accepted','unknown']);
});

test('usage: Claude result includes cache reads and writes exactly once in the input', async t => {
  const s = start(t, claudeDriver(), CLAUDE);
  await s.session.ready;
  for (const n of [1, 2]) {
    s.session.send('measure-usage');
    assert.deepEqual((await s.turns(n))[n - 1].usage, { input: 72, cached: 15, output: 3, reasoning: 1 });
    assert.deepEqual(s.of('turn-completed')[n - 1].contextWindow, { used: 41, limit: 2000 });
    assert.deepEqual(s.of('context-window')[n - 1].contextWindow, { used: 41, limit: n === 1 ? null : 2000 });
  }
});

test('usage: Claude can supply counters only on the final assistant with the streaming ID',async t=>{
  const s=start(t,claudeDriver(),CLAUDE);
  await s.session.ready;
  s.session.send('usage-on-final');
  assert.equal(s.of('thinking').length,0,'sending alone does not confirm Claude execution');
  const first=(await s.turns(1))[0];
  assert.deepEqual(s.of('thinking'),[{turnId:'t1'}]);
  assert.equal(first.measurement.execution,'started');
  assert.equal(first.measurement.calls.length,1);
  assert.equal(first.measurement.calls[0].model,'claude-standin-1');
  assert.equal(first.measurement.calls[0].write,4);
  assert.deepEqual(first.measurement.calls[0].usage,{input:39,cached:10,output:2,reasoning:null});
  s.session.send('prior-message-replay');
  const repeated=(await s.turns(2))[1];
  assert.equal(repeated.measurement.execution,'unknown');
  assert.equal(s.of('thinking').length,1,'replaying a previous message cannot relight the indicator');
  assert.deepEqual(repeated.measurement.calls,[]);
});

// ---- Claude Code ---------------------------------------------------------------------------------

test('claude: failed process spawn rejects ready and close still completes', { timeout: 8000 }, async t => {
  const root = scratch('missing-cli'); t.after(() => cleanup(root));
  const s = start(t, claudeDriver(), path.join(root, 'nonexistent.exe'));
  await assert.rejects(s.session.ready, error => error.code === 'start-failed');
  await s.session.close();
});

test('claude: attachments reach the streaming process as image blocks and preserved paths', async t => {
  const root = scratch('achat-claude-image'); t.after(() => cleanup(root));
  const log = path.join(root, 'inputs.jsonl'), image = path.join(root, 'screen.png'); writeFileSync(image, 'image-bytes');
  const s = start(t, claudeDriver(), CLAUDE, { env: { STANDIN_INPUT_LOG: log } });
  await s.session.ready;
  s.session.send('look', [{ id: 'a', name: 'screen.png', path: image, mime: 'image/png', mode: 'image' }]);
  await s.turns(1);
  const content = JSON.parse(readFileSync(log, 'utf8').trim()).message.content;
  assert.equal(content[1].source.data, Buffer.from('image-bytes').toString('base64'));
  assert.equal(content[1].source.media_type, 'image/png');
  assert.ok(content[0].text.includes(JSON.stringify(image)));
});

test('codex: image input survives turn-start, rejected steer, and delivery on the next turn', async t => {
  const s = start(t, codexDriver(), CODEX, { model: 'standin-large' });
  await s.session.ready;
  const file = { id: 'a', name: 'screen.png', path: path.join(s.dir, 'screen.png'), mime: 'image/png', mode: 'image' };
  s.session.send('slow no-steer', [file]);
  await until(() => s.of('turn-started').length, 'started');
  s.session.send('followup', [file]);
  await s.turns(2);
  const calls = s.logged().filter(e => ['turn/start', 'turn/steer'].includes(e.method));
  assert.deepEqual(calls.map(e => e.method), ['turn/start', 'turn/steer', 'turn/start']);
  for (const call of calls) assert.deepEqual(call.params.input[1], { type: 'localImage', path: file.path });
});

test('claude: discovery reads the version and the model list without a turn', async () => {
  const found = await claudeDriver().discover({ executable: CLAUDE, explicit: true });
  assert.deepEqual([found.ok, found.version, found.executable], [true, '9.9.9', CLAUDE]);
  assert.deepEqual(found.models, [
    { id: 'haiku', resolvedModel: 'claude-standin-1', label: 'Stand-in Haiku (claude-standin-1)', efforts: ['low', 'high'], defaultEffort: null, isDefault: false },
    { id: 'sonnet', resolvedModel: 'claude-standin-2', label: 'Stand-in Sonnet (claude-standin-2)', efforts: ['low', 'high'], defaultEffort: null, isDefault: false },
    { id: 'default', resolvedModel: 'default', label: 'Default', efforts: [], defaultEffort: null, isDefault: true }]);
  const missing = await claudeDriver().discover({ executable: path.join(path.dirname(CLAUDE), 'absent.exe'), explicit: true });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /configured executable is missing/);
});

test('claude: a new session, its launch arguments, one turn with increments and a result', async t => {
  const extra = [scratch('achat-driver-a'), scratch('achat-driver-b')];
  t.after(() => extra.forEach(cleanup));
  const s = start(t, claudeDriver(), CLAUDE, { addDirs: extra, effort: 'high' });
  const ready = await s.session.ready;
  assert.match(ready.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-/);
  assert.equal(ready.model, 'claude-standin-1', 'the exact model behind the alias');
  s.session.send('привет');
  assert.deepEqual((await s.turns(1)).map(v => checked(v,'claude')), [{ turnId: 't1', outcome: 'ok' }]);
  assert.deepEqual(s.events.filter(e => e.type !== 'permissions').map(e => e.type).filter((type, i, all) => type !== all[i - 1]), ['turn-started', 'observed-model', 'text', 'turn-completed']);
  assert.deepEqual(s.of('observed-model'), [{ model: ready.model }]);
  const parts = s.of('text');
  assert.equal(parts.filter(d => !d.done).map(d => d.delta).join(''), 'echo: привет');
  assert.deepEqual(parts.at(-1), { itemId: parts[0].itemId, channel: 'answer', text: 'echo: привет', done: true });
  assert.deepEqual(s.of('notice'), [], 'the requested mode is in effect: nothing to report');

  const { args } = s.logged()[0];
  const after = flag => args[args.indexOf(flag) + 1];
  assert.deepEqual([after('--session-id'), after('--model'), after('--effort'), after('--append-system-prompt'), after('--permission-prompt-tool')],
    [ready.sessionId, 'haiku', 'high', 'Ты проверочный агент.', 'stdio']);
  assert.ok(args.includes('--dangerously-skip-permissions') && !args.includes('--resume'));
  assert.deepEqual(args.filter((_, i) => args[i - 1] === '--add-dir'), extra);
});

test('claude: a mode the machine does not grant is reported once; manual is reported as default', async t => {
  const s = start(t, claudeDriver(), CLAUDE, { env: { STANDIN_NO_BYPASS: '1' } });
  await s.session.ready;
  s.session.send('раз');
  await s.turns(1);
  s.session.send('два');
  await s.turns(2);
  assert.deepEqual(s.of('notice').map(n => [n.level, n.code]), [['warning', 'permission-mode']]);
  assert.match(s.of('notice')[0].text, /bypassPermissions.*auto/);
});

test('claude: a permission request is answered with allow or deny', async t => {
  const s = start(t, claudeDriver(), CLAUDE, { permissions: 'ask' });
  await s.session.ready;
  s.session.send('use-tool');
  const [first] = await until(() => s.of('approval').length === 1 && s.of('approval'), 'the request');
  assert.deepEqual([first.status, first.title, first.detail], ['requested', 'Write: note.txt', 'Write note.txt']);
  s.session.approve(first.approvalId, 'deny');
  await s.turns(1);
  s.session.send('use-tool');
  const second = (await until(() => s.of('approval').length === 2 && s.of('approval'), 'the second request'))[1];
  s.session.approve(second.approvalId, 'allow');
  await s.turns(2);
  assert.deepEqual(s.of('tool').map(tool => [tool.name, tool.title, tool.status, tool.output ?? null]), [
    ['Write', 'Write: note.txt', 'started', null], ['Write', 'Write: note.txt', 'failed', 'Действие отклонено владельцем в окне редактора.'],
    ['Write', 'Write: note.txt', 'started', null], ['Write', 'Write: note.txt', 'completed', 'created note.txt']]);
  assert.deepEqual(s.of('notice'), [], '`manual` is reported back as `default`: not a mismatch');
  assert.ok(s.logged()[0].args.join(' ').includes('--permission-mode manual'));
});

test('claude: input during a turn enters it; input the process takes later starts the next turn', async t => {
  const s = start(t, claudeDriver(), CLAUDE);
  await s.session.ready;
  s.session.send('slow');
  s.session.send('ещё');
  await s.turns(1);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual([s.of('turn-started').length, s.of('turn-completed').length], [1, 1], 'two inputs, one turn');
  assert.deepEqual(s.answers(), ['echo: slow +ещё']);

  s.session.send('slow late');
  s.session.send('потом');
  await s.turns(3);
  assert.deepEqual(s.of('turn-started').map(turn => turn.turnId), ['t1', 't2', 't3']);
  assert.deepEqual(s.of('turn-completed').map(turn => [turn.turnId, turn.outcome]), [['t2', 'ok'], ['t3', 'ok']].reduce((all, x) => [...all, x], [['t1', 'ok']]));
  assert.deepEqual(s.answers().slice(1), ['echo: slow late', 'echo: потом']);
  // Every completed turn was announced before it ended.
  const order = s.events.filter(e => e.type.startsWith('turn-')).map(e => `${e.type}:${e.data.turnId}`);
  assert.deepEqual(order, ['turn-started:t1', 'turn-completed:t1', 'turn-started:t2', 'turn-completed:t2', 'turn-started:t3', 'turn-completed:t3']);
});

test('claude: interrupt, a failed turn, and the end of the process', async t => {
  const s = start(t, claudeDriver(), CLAUDE);
  await s.session.ready;
  s.session.send('slow');
  await s.session.interrupt();
  assert.deepEqual((await s.turns(1))[0].outcome, 'interrupted');
  s.session.send('fail');
  assert.deepEqual(checked((await s.turns(2))[1], 'claude'), { turnId: 't2', outcome: 'failed', error: 'turn limit reached' });
  s.session.send('снова');
  assert.equal((await s.turns(3))[2].outcome, 'ok');
  await s.session.close();
  assert.deepEqual(s.of('exit'), [{ code: 0, expected: true }]);
});

test('claude: resume keeps the session id; a session the provider does not have is refused', async t => {
  const id = '11111111-2222-4333-8444-555555555555';
  const s = start(t, claudeDriver(), CLAUDE, { resume: id });
  assert.deepEqual(await s.session.ready, { sessionId: id, model: 'claude-standin-1' });
  const { args } = s.logged()[0];
  assert.equal(args[args.indexOf('--resume') + 1], id);
  assert.ok(!args.includes('--session-id'));

  const lost = start(t, claudeDriver(), CLAUDE, { resume: '00000000-0000-4000-8000-00000000dead' });
  await assert.rejects(lost.session.ready, error => error.code === 'resume-failed' && /No conversation found/.test(error.message));
  assert.deepEqual(lost.of('exit'), [], 'a session that never became ready reports through the rejection only');
  const broken = start(t, claudeDriver(), path.join(path.dirname(CLAUDE), 'absent.mjs'));
  await assert.rejects(broken.session.ready, error => error.code === 'start-failed');
});

// ---- Codex ---------------------------------------------------------------------------------------

test('claude: a different session in the actual init event terminates resume instead of accepting its output', async t => {
  const s = start(t, claudeDriver(), CLAUDE, { resume: '11111111-2222-4333-8444-555555555555', env: { STANDIN_WRONG_SESSION: '1' } });
  await s.session.ready;
  s.session.send('identity check');
  await until(() => s.of('resume-failed').length, 'resume identity rejection');
  await until(() => s.of('exit').length, 'process exit');
  assert.deepEqual(s.answers(), []);
});

test('codex: a different thread returned by resume is rejected without starting a fresh thread', async t => {
  const s = start(t, codexDriver(), CODEX, { model: 'standin-large', resume: 'thread-7', env: { STANDIN_WRONG_SESSION: '1' } });
  await assert.rejects(s.session.ready, error => error.code === 'resume-failed' && /different/.test(error.message));
  assert.equal(s.logged().some(message => message.method === 'thread/start'), false);
});

test('codex: discovery lists the visible models with their effort levels', async () => {
  const found = await codexDriver().discover({ executable: CODEX, explicit: true });
  assert.deepEqual([found.ok, found.version, found.executable], [true, '9.9.9', CODEX]);
  assert.deepEqual(found.models, [{ id: 'standin-large', label: 'Stand-in Large', efforts: ['low', 'high'], defaultEffort: 'low', isDefault: true }]);
});

test('codex: a new thread with explicit policy and folders, one turn with increments and a result', async t => {
  const extra = scratch('achat-driver-extra');
  t.after(() => cleanup(extra));
  const s = start(t, codexDriver(), CODEX, { model: 'standin-large', addDirs: [extra] });
  assert.deepEqual(await s.session.ready, { sessionId: 'thread-1', model: 'standin-large' });
  s.session.send('привет');
  assert.deepEqual((await s.turns(1)).map(v => checked(v,'codex')), [{ turnId: 'turn-1', outcome: 'ok' }]);
  assert.deepEqual(s.of('turn-started'), [{ turnId: 'turn-1' }], 'the answer to turn/start and the notification name the same turn once');
  assert.deepEqual(s.of('thinking'), [{ turnId: 'turn-1' }]);
  const parts = s.of('text');
  assert.equal(parts.filter(d => !d.done).map(d => d.delta).join(''), 'echo: привет');
  assert.deepEqual(parts.at(-1), { itemId: 'msg-turn-1', channel: 'answer', text: 'echo: привет', done: true });

  const log = s.logged();
  assert.deepEqual(log.map(m => m.method), ['initialize', 'initialized', 'thread/start', 'turn/start']);
  const thread = log[2].params;
  assert.deepEqual([thread.model, thread.cwd, thread.approvalPolicy, thread.sandbox, thread.developerInstructions, thread.ephemeral],
    ['standin-large', s.dir, 'never', 'danger-full-access', 'Ты проверочный агент.', false]);
  assert.deepEqual(thread.runtimeWorkspaceRoots, [s.dir, extra]);
  assert.deepEqual([log[3].params.threadId, log[3].params.effort, log[3].params.input[0].text], ['thread-1', 'low', 'привет']);
});

test('codex: an approval request is answered with accept or decline', async t => {
  const s = start(t, codexDriver(), CODEX, { model: 'standin-large', permissions: 'ask' });
  await s.session.ready;
  s.session.send('use-tool');
  const [first] = await until(() => s.of('approval').length === 1 && s.of('approval'), 'the request');
  assert.deepEqual([first.status, first.title], ['requested', 'Shell: Set-Content note.txt x']);
  assert.deepEqual([first.detail, first.detailI18n?.key, 'titleI18n' in first], ['Папка: .', 'notices.driver.approvalFolder', false],
    'the folder note is a text of the driver; the command title is not');
  s.session.approve(first.approvalId, 'allow');
  await s.turns(1);
  s.session.send('use-tool');
  const second = (await until(() => s.of('approval').length === 2 && s.of('approval'), 'the second request'))[1];
  s.session.approve(second.approvalId, 'deny');
  await s.turns(2);
  assert.deepEqual(s.of('tool').map(tool => [tool.name, tool.status, tool.output ?? null]), [
    ['Shell', 'started', null], ['Shell', 'completed', 'done\r\n'], ['Shell', 'started', null], ['Shell', 'failed', 'exec command rejected by user']]);
  const log = s.logged();
  assert.deepEqual([log[2].params.approvalPolicy, log[2].params.sandbox], ['untrusted', 'workspace-write']);
  assert.deepEqual(log.filter(m => !m.method).map(m => m.result), [{ decision: 'accept' }, { decision: 'decline' }]);
});

test('codex: input during a turn is steered into it; refused steering waits for the next turn', async t => {
  const s = start(t, codexDriver(), CODEX, { model: 'standin-large' });
  await s.session.ready;
  s.session.send('slow');
  s.session.send('сразу');                                         // sent before the turn id is known
  await until(() => s.of('turn-started').length === 1, 'the turn');
  s.session.send('ещё');
  await s.turns(1);
  assert.deepEqual(s.answers(), ['echo: slow +сразу +ещё']);
  const steers = s.logged().filter(m => m.method === 'turn/steer').map(m => [m.params.expectedTurnId, m.params.input[0].text]);
  assert.deepEqual(steers, [['turn-1', 'сразу'], ['turn-1', 'ещё']]);

  s.session.send('slow no-steer');
  await until(() => s.of('turn-started').length === 2, 'the second turn');
  s.session.send('позже');
  await s.turns(3);
  assert.deepEqual(s.answers().slice(1), ['echo: slow no-steer', 'echo: позже'], 'the refused text is not lost: it starts the next turn');
  assert.deepEqual(s.of('turn-completed').map(turn => turn.outcome), ['ok', 'ok', 'ok']);
  assert.deepEqual(s.of('notice').map(n => n.code), ['input-deferred'], 'the owner is told that the input waits');
  assert.equal(s.logged().filter(m => m.method === 'turn/steer' && m.params.input[0].text === 'позже').length, 1, 'a refused steering is not repeated');
});

test('codex: interrupt, a failed turn, a refused turn, and a request the client does not support', async t => {
  const s = start(t, codexDriver(), CODEX, { model: 'standin-large' });
  await s.session.ready;
  s.session.send('slow');
  await until(() => s.of('tool').length === 1, 'the running command');
  await s.session.interrupt();
  assert.deepEqual(checked((await s.turns(1))[0], 'codex'), { turnId: 'turn-1', outcome: 'interrupted' });
  assert.deepEqual(s.logged().find(m => m.method === 'turn/interrupt').params, { threadId: 'thread-1', turnId: 'turn-1' });

  s.session.send('fail');
  assert.deepEqual(checked((await s.turns(2))[1], 'codex'), { turnId: 'turn-2', outcome: 'failed', error: 'model refused' });
  s.session.send('refuse-turn');
  const refused = (await s.turns(3))[2];
  assert.deepEqual([refused.outcome, refused.error], ['failed', 'the model is not available']);
  assert.equal(s.of('turn-started').length, 3, 'a refused turn is still opened and closed for the manager');
  assert.equal(s.of('thinking').length, 2, 'a rejected RPC did not start model work');

  assert.equal(refused.measurement.execution,'rejected');
  assert.equal(refused.modelError, true);
  assert.throws(() => s.session.send('ask-user'), { code: 'conflict' });
  await s.session.waitForIdle(new AbortController().signal);
  assert.equal(s.logged().filter(message => message.method === 'turn/start').length, 3, 'the next input is held after a configuration error');
  await s.session.setModelSettings({ model: 'standin-large', effort: 'high' }, { beforeControl() {} });
  s.session.resumeModelInput();
  s.session.send('ask-user');
  await s.turns(4);
  assert.deepEqual(s.answers().at(-1), 'echo: ask-user +refused:-32601', 'the request got an explicit refusal, not silence');
  assert.deepEqual(s.of('notice').map(n => n.code), ['unsupported-request']);
  await s.session.close();
  assert.equal(s.of('exit').at(-1).expected, true);
});

test('codex: resume keeps the thread id; a thread the provider does not have is refused', async t => {
  const s = start(t, codexDriver(), CODEX, { model: 'standin-large', resume: 'thread-7' });
  assert.deepEqual(await s.session.ready, { sessionId: 'thread-7', model: 'standin-large' });
  const resume = s.logged().find(m => m.method === 'thread/resume').params;
  assert.deepEqual([resume.threadId, resume.excludeTurns, resume.approvalPolicy], ['thread-7', true, 'never']);
  s.session.send('после возобновления');
  await s.turns(1);
  assert.deepEqual(s.answers(), ['echo: после возобновления']);

  const lost = start(t, codexDriver(), CODEX, { model: 'standin-large', resume: 'thread-missing' });
  await assert.rejects(lost.session.ready, error => error.code === 'resume-failed' && /thread not found/.test(error.message));
});
