import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const [mode, root, markers, token, label] = process.argv.slice(2);
const local = path.join(root, '.local');
const lock = path.join(local, 'state', 'lock.d');
const primary = path.join(local, 'state', 'participants', 'bob.json');
const timer = new Int32Array(new SharedArrayBuffer(4));
const signal = (name, value = {}) => fs.writeFileSync(path.join(markers, name), JSON.stringify({ pid: process.pid, ...value }));
function wait(name) {
  const deadline = Date.now() + 18000;
  while (!fs.existsSync(path.join(markers, name))) {
    if (Date.now() > deadline) throw new Error(`Missing test barrier ${name}`);
    Atomics.wait(timer, 0, 0, 10);
  }
}

const rename = fs.renameSync, list = fs.readdirSync;
let firstTakeover = true;
fs.renameSync = (from, to) => {
  const compete = mode === 'mark' && firstTakeover && path.dirname(from) === lock && path.dirname(to) === lock;
  if (compete) {
    firstTakeover = false;
    signal(`${label}-before`, { owner: path.basename(from) });
    wait(`${label}-take`);
  }
  if (mode === 'failure' && to === primary) throw Object.assign(new Error('primary rename blocked by test'), { code: 'EIO' });
  try { rename(from, to); }
  catch (error) {
    if (compete) signal(`${label}-lost`, { code: error.code });
    throw error;
  }
  if (compete && label === 'A') {
    signal('A-owns');
    wait('A-finish');
  }
  if (mode === 'write' && to === `${primary}.checkpoint`) {
    signal('checkpoint-written');
    wait('writer-finish');
  }
};
if (mode === 'read') fs.readdirSync = (file, options) => {
  if (file === lock && !fs.existsSync(path.join(markers, 'reader-reached-lock'))) signal('reader-reached-lock');
  return list(file, options);
};
syncBuiltinESMExports();

const { State } = await import('../../src/core/state.mjs');
const { openChat } = await import('../../src/core/chat.mjs');
const { markInline } = await import('../../src/core/delivery.mjs');

if (mode === 'hold') new State(local).withLock(() => { signal('owner-held'); wait('owner-finish'); });
else if (mode === 'read') signal('reader-result', { value: new State(local).participant('bob') });
else signal(`${label}-result`, { receipt: markInline(openChat(root), { me: 'bob', token, session: 'receiver' }) });
