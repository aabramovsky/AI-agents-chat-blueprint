// Atomic visibility and durable contents are different guarantees. Flush the new
// file before publishing its name; POSIX also needs the directory entry flushed.
import { fchmodSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export function writeAtomic(file, bytes, { rename = renameSync, durable = true, mode, temporaryDirectory } = {}) {
  // A caller verifying a whole tree can keep scratch names outside it on
  // the same filesystem. Flush the published file's directory either way.
  const base = temporaryDirectory === undefined ? file : path.join(temporaryDirectory,path.basename(file));
  const temporary = `${base}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  let owned = false;
  try {
    const fd = openSync(temporary, 'wx', mode);
    owned = true;
    try {
      if (mode !== undefined && process.platform !== 'win32') fchmodSync(fd, mode);
      writeFileSync(fd, bytes);
      if (durable) fsyncSync(fd);
    } finally { closeSync(fd); }
    rename(temporary, file);
    owned = false;
    // Node cannot open/flush a directory handle this way on Windows. The file
    // contents are still flushed there; this is not a hardware-failure guarantee.
    if (durable && process.platform !== 'win32') {
      try {
        const dir = openSync(path.dirname(file), 'r');
        try { fsyncSync(dir); } finally { closeSync(dir); }
      } catch (error) {
        // Callers must not infer that the previous contents are still visible.
        error.atomicPublished = true;
        throw error;
      }
    }
  } finally {
    if (owned) { try { unlinkSync(temporary); } catch { /* retain the original failure */ } }
  }
}
