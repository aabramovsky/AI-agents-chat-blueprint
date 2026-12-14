import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
let domain;

function machineId() {
  try { return readFileSync('/etc/machine-id', 'utf8').trim(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return readFileSync('/var/lib/dbus/machine-id', 'utf8').trim();
  }
}

function fingerprint() {
  if (process.platform === 'win32') {
    const reg = join(process.env.SystemRoot || 'C:/Windows', 'System32', 'reg.exe');
    const output = execFileSync(reg, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'], {
      encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const guid = /^\s*MachineGuid\s+REG_SZ\s+(\S+)\s*$/im.exec(output)?.[1];
    if (guid && UUID.test(guid)) return ['win32', guid.toLowerCase()];
  }
  if (process.platform === 'linux') {
    const machine = machineId();
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const namespace = readlinkSync('/proc/self/ns/pid');
    if (/^[0-9a-f]{32}$/i.test(machine) && UUID.test(boot) && /^pid:\[\d+\]$/.test(namespace)) {
      return ['linux', machine.toLowerCase(), boot.toLowerCase(), namespace];
    }
  }
  return null;
}

export function processDomain() {
  if (domain !== undefined) return domain;
  try {
    const identifiers = fingerprint();
    domain = identifiers && createHash('sha256').update(JSON.stringify(identifiers)).digest('hex');
  } catch { domain = null; }
  return domain;
}

export function processGone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}
