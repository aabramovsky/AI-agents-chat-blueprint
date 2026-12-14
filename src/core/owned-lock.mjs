import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { processDomain, processGone } from './process-domain.mjs';

const OWNER = /^owner\.v2\.([0-9a-f]{64}|unknown)\.([1-9]\d{0,9})\.([0-9a-f]{16})$/;
const RETRY = new Set(['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES', 'EBUSY']);
const timer = new Int32Array(new SharedArrayBuffer(4));

export function readLockOwner(lock) {
  let files;
  try {
    if (!lstatSync(lock).isDirectory()) return { state: 'unclear' };
    files = readdirSync(lock, { withFileTypes: true });
  }
  catch (error) {
    if (error.code === 'ENOENT') return { state: 'absent' };
    throw error;
  }
  if (!files.length) return { state: 'empty' };
  if (files.length !== 1 || !files[0].isFile()) return { state: 'unclear' };
  const match = OWNER.exec(files[0].name);
  if (!match) return { state: 'unclear' };
  const [name, domain, pidText, token] = match;
  const pid = Number(pidText);
  if (pid > 0x7fffffff) return { state: 'unclear' };
  let host;
  try {
    const note = JSON.parse(readFileSync(join(lock, name), 'utf8'));
    if (typeof note?.host === 'string' && note.host.length <= 255) host = note.host;
  } catch { /* The name establishes ownership even if the note is unavailable. */ }
  return { state: 'held', name, domain, pid, token, host };
}

export function acquireOwnedLock(lock, { waitMs, busy, rejectHeld, hooks = {}, domain = processDomain(), gone = processGone }) {
  const token = randomBytes(8).toString('hex');
  const ownerName = `owner.v2.${domain ?? 'unknown'}.${process.pid}.${token}`;
  const ownerPath = join(lock, ownerName);
  const note = JSON.stringify({ host: hostname(), pid: process.pid, startedAt: new Date().toISOString() });
  const deadline = Date.now() + waitMs;
  let released = false;
  function releasePath() {
    const found = readLockOwner(lock);
    if (found.state === 'absent' || (found.state === 'held' && found.name !== ownerName)) return;
    if (found.state === 'unclear') throw new Error('Cannot verify the current lock owner');
    if (found.state === 'empty') {
      try { rmdirSync(lock); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      return;
    }
    const leftover = `${lock}.${token}.gone`;
    try { renameSync(lock, leftover); }
    catch (moveError) {
      try {
        unlinkSync(ownerPath);
        try { rmdirSync(lock); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      } catch (removeError) {
        // A failed fallback is observable. An empty directory can still be removed on retry.
        throw new AggregateError([moveError, removeError], `${moveError.message}\n${removeError.message}`, { cause: moveError });
      }
      return;
    }
    try {
      hooks.afterRelease?.(leftover);
      rmSync(leftover, { recursive: true, force: true });
    } catch { /* The only remaining cleanup concerns this token's private path. */ }
  }
  const held = { token, path: lock, release() {
    if (!released) {
      try { releasePath(); }
      catch (cause) {
        return { released: false, error: new Error(`Could not release lock ${lock}: ${cause.message}`, { cause }) };
      }
      released = true;
    }
    return { released: true };
  } };
  for (;;) {
    const found = readLockOwner(lock);
    if (found.state === 'absent') {
      const staged = `${lock}.${token}.new`;
      mkdirSync(staged);
      try {
        writeFileSync(join(staged, ownerName), note, { flag: 'wx' });
        try { renameSync(staged, lock); return held; }
        catch (error) { if (!RETRY.has(error.code)) throw error; }
      } finally {
        try { rmSync(staged, { recursive: true, force: true }); } catch { /* Only this token's stage stays. */ }
      }
    } else if (found.state === 'empty') {
      try { rmdirSync(lock); continue; }
      catch (error) { if (!RETRY.has(error.code)) throw error; }
    } else if (found.state === 'held') {
      const sameDomain = Boolean(domain && found.domain === domain);
      if (sameDomain && gone(found.pid)) {
        hooks.beforeTakeover?.(found);
        try {
          renameSync(join(lock, found.name), ownerPath);
          try { writeFileSync(ownerPath, note); } catch { /* The name was already published. */ }
          return held;
        } catch (error) { if (!RETRY.has(error.code)) throw error; }
      } else if (rejectHeld) {
        throw rejectHeld(found, sameDomain);
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw busy(found);
    Atomics.wait(timer, 0, 0, Math.min(20, remaining));
  }
}
