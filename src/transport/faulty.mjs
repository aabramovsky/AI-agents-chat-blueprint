// Test transport (specification, section 9.3): a directory shared by several stores, with failures
// injected on request. Not for users.
//
// Layout of the shared directory: log.json (ordered list of record ids) and records/<id>/{message.md,<attachments>}.
// `faults` is a mutable object: { duplicate, reorder, dropAfterAccept, shortPage, incompleteAttachmentOnce, rateLimitOnce }.
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync } from 'node:fs';
import path from 'node:path';

export function createFaultyTransport({ dir, faults = {} }) {
  mkdirSync(path.join(dir, 'records'), { recursive: true });
  const logPath = path.join(dir, 'log.json');
  const readLog = () => (existsSync(logPath) ? JSON.parse(readFileSync(logPath, 'utf8')) : []);
  const writeLog = log => { writeFileSync(`${logPath}.tmp`, JSON.stringify(log)); renameSync(`${logPath}.tmp`, logPath); };
  const recordDir = id => path.join(dir, 'records', id.replace(/\.md$/, ''));

  function load(id) {
    const base = recordDir(id);
    const attachments = readdirSync(base).filter(name => name !== 'message.md')
      .map(name => ({ name, bytes: readFileSync(path.join(base, name)) }));
    return { id, bytes: readFileSync(path.join(base, 'message.md')), attachments };
  }

  return {
    name: 'faulty',
    capabilities: { maxPayloadBytes: faults.maxPayloadBytes ?? 16 * 1024 * 1024, attachments: true, backfill: 'full',
      backfillWindowSeconds: null, senderIdentity: 'none (test transport)' },

    async publish(records) {
      const results = [];
      for (const record of records) {
        if (faults.rateLimitOnce) { faults.rateLimitOnce = false; results.push({ id: record.id, result: 'rejected', retryable: true, detail: 'rate limited, retry in 1 s' }); continue; }
        const base = recordDir(record.id);
        const log = readLog();
        if (!log.includes(record.id)) {
          mkdirSync(base, { recursive: true });
          for (const a of record.attachments) writeFileSync(path.join(base, a.name), a.bytes);
          writeFileSync(path.join(base, 'message.md'), record.bytes);
          writeLog([...log, record.id]);
        }
        // The record is stored, but the sender is told nothing: the outcome is unknown to it.
        if (faults.dropAfterAccept) { faults.dropAfterAccept = false; results.push({ id: record.id, result: 'unknown', retryable: true, detail: 'connection dropped' }); continue; }
        results.push({ id: record.id, result: 'accepted', retryable: false, detail: null });
      }
      return results;
    },

    async receive({ position }, { limit }) {
      const log = readLog();
      const from = Number.isInteger(position) ? position : 0;
      const size = faults.shortPage ? 1 : limit;
      let ids = log.slice(from, from + size);
      const next = from + ids.length;
      if (faults.reorder) ids = [...ids].reverse();
      if (faults.duplicate && ids.length) ids = [...ids, ids[0]];
      const records = ids.map(load);
      if (faults.incompleteAttachmentOnce) {
        const target = records.find(r => r.attachments.length);
        if (target) { faults.incompleteAttachmentOnce = false; target.attachments = []; }
      }
      return { records, done: next >= log.length, gap: false, detail: null, position: next };
    },
  };
}
