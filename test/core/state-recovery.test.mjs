import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { readFileSync, writeFileSync, readdirSync, unlinkSync, existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { State } from '../../src/core/state.mjs';
import { writeAtomic } from '../../src/core/atomic-file.mjs';
import { initChat, openChat, join, send, snapshot, unreadOf } from '../../src/core/chat.mjs';
import { read } from '../../src/core/delivery.mjs';
import { scratch, cleanup } from './helpers.mjs';
import { inspectExitedFixture } from './offline-fixture.mjs';

const worker = fileURLToPath(new URL('./checkpoint-writer.mjs', import.meta.url));
function setup(t) {
  const dir = scratch('state-recovery'); t.after(() => cleanup(dir));
  const state = new State(dir); state.ensure();
  state.updateParticipant('alice', () => ({ v: 1, participant: 'alice', baseline: 'b'.repeat(40), read: {}, chains: {}, session: null }));
  return { dir, state, file: state.participantPath('alice') };
}
test('atomic writes mark only errors after publication', t => {
  const dir = scratch('atomic-publish');
  t.after(() => cleanup(dir));
  const file = path.join(dir, 'test.json');
  writeFileSync(file, 'old');
  assert.throws(() => writeAtomic(file, 'first', { rename() { throw new Error('before'); } }),
    e => e.message === 'before' && !e.atomicPublished);
  assert.equal(readFileSync(file, 'utf8'), 'old');
  // Exercise the POSIX branch on Windows too. Only the directory open is simulated.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const original = fs.openSync;
  const watch = t.mock.method(fs, 'openSync', (name, ...args) => {
    if (name === dir) throw new Error('directory unavailable');
    return original(name, ...args);
  });
  syncBuiltinESMExports();
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    assert.throws(() => writeAtomic(file, 'second'), e => e.message === 'directory unavailable' && e.atomicPublished === true);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    watch.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(file, 'utf8'), 'second');
});

function crash(dir, point) {
  return spawnSync(process.execPath, [worker, dir, point], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
}

for (const kind of ['zeros', 'truncated', 'null', 'wrong-participant', 'missing']) {
  test(`recovers ${kind} primary without resetting read marks or baseline`, t => {
    const { state, file } = setup(t);
    state.updateParticipant('alice', p => ({ ...p, read: { delivered: { sha256: 'c'.repeat(64) } } }));
    const expected = state.participant('alice');
    const bad = kind === 'zeros' ? Buffer.alloc(2048) : kind === 'truncated' ? '{"v":' : kind === 'null' ? 'null'
      : JSON.stringify({ ...expected, participant: 'bob' });
    if (kind === 'missing') unlinkSync(file); else writeFileSync(file, bad);
    assert.deepEqual(state.participants(), ['alice']);
    assert.deepEqual(state.participant('alice'), expected);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), expected);
    const archives = readdirSync(path.dirname(file)).filter(n => n.includes('.recovery-'));
    assert.equal(archives.length, kind === 'missing' ? 0 : 1);
    if (archives.length) assert.deepEqual(readFileSync(path.join(path.dirname(file), archives[0])), Buffer.from(bad));
  });
}

for (const point of ['after-temp-flush', 'after-checkpoint', 'after-primary']) {
  test(`restart after process termination ${point} keeps the committed delivery state`, t => {
    const { dir, file } = setup(t);
    const result = crash(dir, point); assert.equal(result.status, 73, result.stderr);
    const fresh = new State(dir);
    inspectExitedFixture(path.join(fresh.stateDir, 'lock.d'), result.pid,
      () => fresh.acquireLock('lock.d', { waitMs: 0 }), { kind: 'busy' });
    const found = fresh.participant('alice');
    assert.equal(!!found.read.completed, point !== 'after-temp-flush');
    assert.equal(found.baseline, 'b'.repeat(40));
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), found);
    // A dead writer's lock can be reclaimed; a subsequent update retains its read marks.
    fresh.updateParticipant('alice', p => ({ ...p, session: { sid: 'resumed' } }));
    assert.equal(fresh.participant('alice').session.sid, 'resumed');
    assert.equal(!!fresh.participant('alice').read.completed, point !== 'after-temp-flush');
  });
}

test('a locked update reads each participant file once and chains to a repaired primary', t => {
  const {state,file} = setup(t);
  const original = fs.readFileSync;
  const damaged = Buffer.from('truncated');
  for (const repair of [false,true]) {
    const before = original(file);
    if (repair) writeFileSync(file,damaged);
    const reads = [];
    const watch = t.mock.method(fs,'readFileSync',(name,...args)=>{
      if (name===file || name===file+'.checkpoint') reads.push(name);
      return original(name,...args);
    });
    syncBuiltinESMExports();
    try { state.updateParticipant('alice',p=>({...p,repair})); }
    finally { watch.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual(reads,[file,file+'.checkpoint']);
    writeFileSync(file,before);
    assert.equal(state.participant('alice').repair,repair);
  }
});

function largeMailbox(t) {
  const f=setup(t);
  f.state.updateParticipant('alice',p=>({...p,session:{sid:'editor',run:'first',lastActive:'2000-01-01T00:00:00.000Z'},
    read:Object.fromEntries(Array.from({length:512},(_,i)=>['m'+i,{sha256:'a'.repeat(64)}]))}));
  return f;
}

test('reopened mailboxes reuse a verified pair and keep callers and activity separate', t => {
  const {state,dir,file}=largeMailbox(t);
  const view=state.participant('alice',{shared:true});
  assert.throws(()=>{view.read.m0.sha256='bad';},TypeError);
  const mutable=state.participant('alice');
  mutable.read.m0.sha256='bad';
  const other=new State(dir);
  const original=fs.readFileSync, reads=[];
  const watch=t.mock.method(fs,'readFileSync',(name,...args)=>{
    if(name===file || name===file+'.checkpoint') reads.push(name);
    return original(name,...args);
  });
  syncBuiltinESMExports();
  try {
    const at='2001-01-01T00:00:00.000Z';
    state.writeJson(file+'.activity',{run:'first',at});
    assert.equal(other.participant('alice',{shared:true}).session.lastActive,at);
    assert.equal(other.inspectSession('alice').lastActive,view.session.lastActive);
    other.updateParticipant('alice',p=>{
      assert.equal(p.read.m0.sha256,'a'.repeat(64));
      return {...p,session:{...p.session,run:'after'}};
    });
    assert.deepEqual(reads,[]);
    assert.equal(state.inspectSession('alice').run,'after');
    assert.deepEqual(reads,[file,file+'.checkpoint']);
  } finally { watch.mock.restore(); syncBuiltinESMExports(); }
});

test('a checkpoint alone invalidates a warm mailbox before a concurrent read commits', t => {
  const {state,file}=largeMailbox(t);
  const before=readFileSync(file);
  state.updateParticipant('alice',p=>({...p,read:{...p.read,newer:{token:'other'}}}));
  const saved=readFileSync(file+'.checkpoint');
  writeAtomic(file,before);
  writeAtomic(file+'.checkpoint',Buffer.from('broken'));
  state.participant('alice'); // repair the old pair
  assert.equal(state.participant('alice',{shared:true}).read.newer,undefined);
  writeAtomic(file+'.checkpoint',saved);
  assert.equal(state.participant('alice',{repair:false,shared:true}).read.newer.token,'other');
  assert.deepEqual(readFileSync(file),before);
  state.updateParticipant('alice',p=>({...p,read:{...p.read,mine:{token:'mine'}}}));
  const after=state.participant('alice');
  assert.equal(after.read.newer.token,'other');
  assert.equal(after.read.mine.token,'mine');
});

test('a warm view never hides a replaced primary, a changed registration or a damaged pair', t => {
  const {state,file}=largeMailbox(t);
  const p=state.participant('alice',{shared:true});
  const other={...p,session:{...p.session,run:'other'}};
  writeAtomic(file,JSON.stringify(other,null,2)+'\n');
  assert.equal(state.inspectSession('alice').run,'other');
  assert.deepEqual(state.participant('alice'),other);
  state.participant('alice',{shared:true});
  writeAtomic(file,Buffer.alloc(readFileSync(file).length));
  writeAtomic(file+'.checkpoint',Buffer.alloc(readFileSync(file+'.checkpoint').length));
  assert.throws(()=>state.participant('alice'),/no valid participant/);
});

test('a replacement during inspection cannot cache old bytes under the new version', t => {
  const {state,file}=largeMailbox(t);
  const original=fs.readFileSync;
  let replaced=false;
  const watch=t.mock.method(fs,'readFileSync',(name,...args)=>{
    const bytes=original(name,...args);
    if (!replaced && name===file+'.checkpoint') {
      replaced=true;
      const other=JSON.parse(original(file));
      other.session.run='other';
      writeAtomic(file,JSON.stringify(other,null,2)+'\n');
    }
    return bytes;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(state.inspectSession('alice').run,'first');
  } finally { watch.mock.restore(); syncBuiltinESMExports(); }
  assert(replaced);
  assert.equal(state.inspectSession('alice').run,'other');
});

test('a legacy primary upgrades without changing its public format', t => {
  const { state, file } = setup(t); unlinkSync(`${file}.checkpoint`);
  const before = state.participant('alice');
  state.updateParticipant('alice', p => p);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), before);
  assert.equal(JSON.parse(readFileSync(`${file}.checkpoint`, 'utf8')).format, 1);
});

test('a newer valid legacy write is not rolled back to an old checkpoint', t => {
  const { state, file } = setup(t);
  const expected = { ...state.participant('alice'), read: { newer: { sha256: 'd'.repeat(64) } } };
  writeFileSync(file, JSON.stringify(expected));
  assert.deepEqual(state.participant('alice'), expected);
  writeFileSync(file, Buffer.alloc(1024));
  assert.deepEqual(state.participant('alice'), expected);
});

test('a bad checkpoint is repaired from the good primary, not silently used', t => {
  const { state, file } = setup(t); const expected = state.participant('alice');
  const c = JSON.parse(readFileSync(`${file}.checkpoint`, 'utf8')); c.value.baseline = 'd'.repeat(40);
  writeFileSync(`${file}.checkpoint`, JSON.stringify(c));
  assert.deepEqual(state.participant('alice'), expected);
  writeFileSync(file, Buffer.alloc(1024));
  assert.deepEqual(state.participant('alice'), expected);
});

test('checkpoint metadata is covered by its checksum too', t => {
  const { state, file } = setup(t); const expected = state.participant('alice');
  const c = JSON.parse(readFileSync(`${file}.checkpoint`, 'utf8')); c.previousHash = 'f'.repeat(64);
  writeFileSync(`${file}.checkpoint`, JSON.stringify(c));
  assert.deepEqual(state.participant('alice'), expected);
  assert.ok(readdirSync(path.dirname(file)).some(n => n.startsWith('alice.json.checkpoint.recovery-')));
});

test('both copies damaged fail closed and preserve the evidence', t => {
  const { state, file } = setup(t);
  writeFileSync(file, 'null'); writeFileSync(`${file}.checkpoint`, 'broken');
  assert.throws(() => state.participant('alice'), /no valid participant state/);
  assert.throws(() => state.updateParticipant('alice', () => ({ v: 1, participant: 'alice' })), /no valid participant state/);
  assert.equal(readFileSync(file, 'utf8'), 'null');
  assert.equal(readFileSync(`${file}.checkpoint`, 'utf8'), 'broken');
});

for (const point of ['flush-error', 'denied-primary']) {
  test(`${point} is not mistaken for missing or recoverable data`, t => {
    const { dir, file } = setup(t);
    const before = readFileSync(file), saved = readFileSync(`${file}.checkpoint`);
    const result = crash(dir, point); assert.notEqual(result.status, 0);
    assert.match(result.stderr, /injected/);
    assert.deepEqual(readFileSync(file), before);
    assert.deepEqual(readFileSync(`${file}.checkpoint`), saved);
  });
}

test('failed publication keeps the previous file and removes only its own temporary file', t => {
  const dir = scratch('atomic'); t.after(() => cleanup(dir));
  const file = path.join(dir, 'settings.json'); writeFileSync(file, 'previous');
  const foreign = `${file}.another-writer.tmp`; writeFileSync(foreign, 'foreign');
  assert.throws(() => writeAtomic(file, 'next', { rename: () => { throw new Error('rename failed'); } }), /rename failed/);
  assert.equal(readFileSync(file, 'utf8'), 'previous');
  assert.ok(existsSync(foreign));
  assert.deepEqual(readdirSync(dir).sort(), ['settings.json', 'settings.json.another-writer.tmp']);
});

test('recovery neither replays delivered work nor loses still-unread work', t => {
  const dir = scratch('recovered-delivery'); t.after(() => cleanup(dir));
  const ctx = initChat(dir);
  join(ctx, { me: 'alice', session: 'writer' });
  join(ctx, { me: 'bob', session: 'receiver' });
  const delivered = send(ctx, { me: 'alice', to: ['bob'], thread: 'work', body: 'First task' });
  const pending = send(ctx, { me: 'alice', to: ['bob'], thread: 'work', body: 'Second task' });
  read(ctx, { me: 'bob', id: delivered.id }).commit();
  const before = ctx.state.participant('bob');
  writeFileSync(ctx.state.participantPath('bob'), Buffer.alloc(4096));
  const fresh = openChat(dir);
  join(fresh, { me: 'bob', session: 'receiver' });
  const after = fresh.state.participant('bob');
  assert.equal(after.baseline, before.baseline);
  assert.deepEqual(after.read[delivered.id], before.read[delivered.id]);
  const unread = unreadOf(fresh, snapshot(fresh), 'bob', after).filter(m => m.fields.type !== 'participant');
  assert.deepEqual(unread.map(m => m.id), [pending.id]);
});
