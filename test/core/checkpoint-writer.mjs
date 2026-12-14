// Separate process for abrupt termination at real filesystem boundaries.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const [root, point] = process.argv.slice(2);
const file = path.join(root, 'state/participants/alice.json');
const rename = fs.renameSync, flush = fs.fsyncSync, read = fs.readFileSync;
let writes = 0;
fs.fsyncSync = fd => {
  flush(fd);
  if (point === 'after-temp-flush' && ++writes === 1) process.exit(73);
  if (point === 'flush-error') throw Object.assign(new Error('injected disk failure'), { code: 'EIO' });
};
fs.renameSync = (from, to) => {
  rename(from, to);
  if ((point === 'after-checkpoint' && to === `${file}.checkpoint`)
    || (point === 'after-primary' && to === file)) process.exit(73);
};
fs.readFileSync = (name, ...args) => {
  if (point === 'denied-primary' && name === file) throw Object.assign(new Error('injected access failure'), { code: 'EACCES' });
  return read(name, ...args);
};
syncBuiltinESMExports();
const { State } = await import('../../src/core/state.mjs');
const state = new State(root);
if (point === 'denied-primary') state.participant('alice');
else state.updateParticipant('alice', p => ({ ...p, read: { ...p.read, completed: { sha256: 'a'.repeat(64), by: 'ack' } } }));
