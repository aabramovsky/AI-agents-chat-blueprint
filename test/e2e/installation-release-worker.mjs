import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const [request, receipt, stop] = process.argv.slice(2);
const { options, fault, lock, paths } = JSON.parse(fs.readFileSync(request, 'utf8'));
const { readdirSync, renameSync, unlinkSync, rmSync } = fs;
const attempted = [];
let armed = false;

function failed(operation) {
  return Object.assign(new Error(`injected ${operation} failure`), { code: 'EBUSY' });
}

fs.readdirSync = (file, ...args) => {
  if (armed && paths.includes(file)) attempted.push({ operation: 'read', path: file });
  if (armed && fault === 'read' && file === lock) throw failed('owner read');
  return readdirSync(file, ...args);
};
fs.renameSync = (source, destination) => {
  if (armed && paths.includes(source) && destination.endsWith('.gone')) attempted.push({ operation: 'rename', path: source });
  if (armed && fault === 'remove-owner' && source === lock && destination.endsWith('.gone')) throw failed('lock rename');
  return renameSync(source, destination);
};
fs.unlinkSync = file => {
  if (armed && fault === 'remove-owner' && path.dirname(file) === lock && path.basename(file).startsWith('owner.v2.')) {
    attempted.push({ operation: 'unlink', path: lock });
    throw failed('owner unlink');
  }
  if (armed && fault === 'install-lock' && file === lock) throw failed('install lock unlink');
  return unlinkSync(file);
};
fs.rmSync = (file, ...args) => {
  if (armed && fault === 'private' && file.startsWith(`${lock}.`) && file.endsWith('.gone')) throw failed('private cleanup');
  return rmSync(file, ...args);
};
syncBuiltinESMExports();

const { install } = await import('../../bootstrap/install.mjs');
const arm = () => { armed = true; };
let result;
try { result = { ok: true, value: install(options, { afterSelection: arm, afterIdentity: arm, afterMailCopy: arm }) }; }
catch (error) { result = { ok: false, error: error.message }; }
fs.writeFileSync(receipt, JSON.stringify({ ...result, attempted, remaining: paths.filter(file => fs.existsSync(file)) }));
if (stop) {
  const until = Date.now() + 30000;
  while (!fs.existsSync(stop)) {
    if (Date.now() > until) throw new Error('Missing test signal to exit');
    await wait(20);
  }
}
