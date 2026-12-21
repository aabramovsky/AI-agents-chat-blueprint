import { constants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';

const kinds = ['finished', 'attention'];
const maxBytes = 2 * 1024 * 1024;
const localPath = path => typeof path === 'string' && path.length <= 4096 &&
  isAbsolute(path) && !/^[\\/]{2}|[\x00-\x1f]/.test(path) &&
  (process.platform !== 'win32' || (/^[a-z]:[\\/]/i.test(path) && !path.slice(2).includes(':'))) &&
  /\.(wav|mp3|ogg)$/i.test(path);

export function soundSettings(settings) {
  return Object.fromEntries(kinds.map(kind => {
    const value = settings?.[kind];
    return [kind, { enabled: value?.enabled !== false, path: localPath(value?.path) ? value.path : '' }];
  }));
}

export function validSoundChanges(changes) {
  return changes && typeof changes === 'object' && !Array.isArray(changes) &&
    Object.entries(changes).every(([kind, value]) => kinds.includes(kind) &&
      value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0 &&
      Object.entries(value).every(([field, entry]) => field === 'enabled' ? typeof entry === 'boolean'
        : field === 'path' && (entry === '' || localPath(entry))));
}

// The authenticated editor can preview a local sound before saving it. Bound
// the read even if the file grows, and never serve a directory or arbitrary text.
export async function readRegularFile(path, { signal, openFile = open } = {}) {
  if (signal?.aborted) return null;
  const before = await lstat(path, { bigint: true });
  if (signal?.aborted || !before.isFile()) return null;
  const file = await openFile(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (signal?.aborted) return null;
    const stat = await file.stat({ bigint: true });
    if (signal?.aborted || !stat.isFile() || before.dev !== stat.dev || before.ino !== stat.ino ||
        stat.size < 12 || stat.size > maxBytes) return null;
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      // An outstanding OS read cannot be recalled. Bound the work between checks.
      const length = Math.min(512 * 1024, bytes.length - offset);
      const { bytesRead } = await file.read(bytes, offset, length, offset);
      if (signal?.aborted || !bytesRead) return null;
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

export async function readSound(path, readBytes, signal) {
  if (!localPath(path)) return null;
  const bytes = await readBytes(path, { signal });
  if (signal?.aborted || !bytes || bytes.length < 12 || bytes.length > maxBytes) return null;
  switch (extname(path).toLowerCase()) {
    case '.wav': return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE' ? bytes : null;
    case '.ogg': return bytes.toString('latin1', 0, 4) === 'OggS' ? bytes : null;
    case '.mp3': return bytes.toString('latin1', 0, 3) === 'ID3' || (bytes.readUInt16BE() & 0xffe0) === 0xffe0 ? bytes : null;
    default: return null;
  }
}
