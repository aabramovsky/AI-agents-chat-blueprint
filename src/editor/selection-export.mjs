import { randomUUID } from 'node:crypto';
import { setImmediate as yieldIO } from 'node:timers/promises';
import { projected, verify, portableTurn, attachmentStore, conflict, LIFE } from './turn-view.mjs';
import { ExportFolder, copyChunks, sameCopy } from './selection-files.mjs';
import { info, describeTurn, markdown, yaml, contents, csv } from './selection-formats.mjs';

const json = value => [JSON.stringify(value, null, 2) + '\n'];

function check(set, signal) {
  signal.throwIfAborted();
  const parts = verify(set);
  if (set.damaged || set.journal.problem) conflict();
  return parts;
}

async function collectTurn(set, job, entry, parts) {
  const steps = portableTurn(set, entry, parts, job.full);
  for (;;) {
    await yieldIO();
    job.controller.signal.throwIfAborted();
    const step = steps.next();
    if (step.done) return step.value;
  }
}

async function inspectFiles(set, job) {
  const { signal } = job.controller;
  const store = attachmentStore(set);
  const parts = check(set, signal);
  const files = [], stamps = new Map();
  let declared = 0, size = 0, included = 0;
  for (const entry of set.entries) {
    const view = await collectTurn(set, job, entry, parts);
    for (const event of projected(view, parts, view.normal.filter(seq => view.links.has(seq)))) {
      for (const f of event.attachments) {
        await yieldIO();
        signal.throwIfAborted();
        const item = { turn: entry.number, inputSeq: event.seq, ...f };
        files.push(item);
        if (Number.isSafeInteger(f.size) && f.size >= 0) declared += f.size;
        if (f.mode === 'reference') item.status = 'reference';
        else if (!job.copies) item.status = 'excluded';
        else if (!set.member) item.status = 'invalid';
        else {
          try {
            const stamp = {};
            for await (const _ of copyChunks(store, f, signal, stamp)) { /* verify only */ }
            item.status = 'copy';
            item.sha256 = stamp.sha256;
            stamps.set(item, stamp);
            included++;
            size += f.size;
          } catch (error) {
            signal.throwIfAborted();
            item.status = ['ENOENT', 'not-found'].includes(error.code) ? 'missing' : 'invalid';
          }
        }
        job.files++;
      }
    }
    job.done++;
  }
  for (const [item, stamp] of stamps) {
    await yieldIO();
    signal.throwIfAborted();
    sameCopy(store, item, stamp);
  }
  check(set, signal);
  job.manifest = { id: randomUUID(), files, stamps, declared, size, included,
    pages: Array.from({ length: Math.ceil(files.length / 100) }, () => randomUUID()) };
}

async function saveFiles(set, job, manifest) {
  const { signal } = job.controller;
  const parts = check(set, signal);
  const store = attachmentStore(set);
  const folder = new ExportFolder(set);
  try {
    const context = info(set, job), rows = [], files = new Map();
    if (manifest.included) folder.mkdir('files');
    for (const item of manifest.files) {
      signal.throwIfAborted();
      const file = { ...item };
      if (file.status === 'copy') {
        const stamp = manifest.stamps.get(item);
        sameCopy(store, file, stamp);
        file.path = folder.attachment(job.files + 1, file.name);
        await folder.write(file.path, copyChunks(store, file, signal, {}), signal);
        sameCopy(store, file, stamp);
      }
      if (!files.has(file.inputSeq)) files.set(file.inputSeq, []);
      files.get(file.inputSeq).push(file);
      job.files++;
      if (job.files % 32 === 0) await yieldIO();
    }
    for (const entry of set.entries) {
      const view = await collectTurn(set, job, entry, parts);
      const row = describeTurn(view, entry, rows.at(-1));
      rows.push(row);
      folder.mkdir(row.folder);
      await folder.write(row.folder + '/turn.yaml', yaml(view, parts, files, context, row), signal);
      await folder.write(row.folder + '/dialogue.md', markdown(view, parts, files, row), signal);
      job.done++;
    }
    await folder.write('attachments.json', json([...files.values()].flat()), signal);
    await folder.write('usage.json', json({ ...context, summary: set.summary, rows }), signal);
    await folder.write('usage.csv', csv(rows), signal);
    await folder.write('README.md', contents(set, context, rows), signal);
    for (const [item, stamp] of manifest.stamps) {
      await yieldIO();
      signal.throwIfAborted();
      sameCopy(store, item, stamp);
    }
    job.path = folder.publish(() => check(set, signal));
  } finally {
    try { folder.discard(); } catch { job.leftover = true; }
  }
}

// Serialize preparation and writing so the HTTP loop never starts a burst
// of simultaneous reads. Cancellation remains observable between chunks.
export class SelectionJobs {
  constructor() {
    this.tail = Promise.resolve();
    this.pending = new Set();
  }

  start(set, options, manifest) {
    if (set.busy || this.pending.size >= 32) conflict();
    const job = { id: randomUUID(), ...options, controller: new AbortController(), state: 'running',
      done: 0, files: 0, count: set.entries.length, at: new Date().toISOString() };
    if (set.jobs.size >= 12) set.jobs.delete(set.jobs.keys().next().value);
    set.jobs.set(job.id, job);
    this.pending.add(job);
    set.busy = true;
    set.expires = Infinity;
    this.tail = this.tail.then(async () => {
      try {
        await yieldIO();
        if (manifest) await saveFiles(set, job, manifest);
        else await inspectFiles(set, job);
        job.state = manifest ? 'saved' : 'ready';
      } catch {
        job.state = job.controller.signal.aborted ? 'cancelled' : 'error';
      } finally {
        this.pending.delete(job);
        set.busy = false;
        set.expires = Date.now() + LIFE;
      }
    });
    return { jobId: job.id };
  }

  prepare(set, options) {
    const result = this.start(set, options);
    if (set.preview) {
      set.preview.controller.abort();
      set.preview.manifest = null;
      set.preview.state = 'cancelled';
    }
    set.preview = set.jobs.get(result.jobId);
    return result;
  }

  save(set, options) {
    // Only accepted saves carry a manifestId. Keep retries valid for the
    // lifetime of the job, independently of the currently displayed preview.
    for (const job of set.jobs.values()) {
      if (job.manifestId !== options.manifestId) continue;
      if (job.full !== options.full || job.copies !== options.copies) conflict();
      return { jobId: job.id };
    }
    const preview = set.preview;
    if (!preview || preview.state !== 'ready' || preview.controller.signal.aborted ||
        preview.manifest.id !== options.manifestId ||
        preview.copies !== options.copies || preview.full !== options.full) conflict();
    preview.save = this.start(set, options, preview.manifest);
    return preview.save;
  }

  status(job, cursor) {
    const { state, done, files, count, leftover, path } = job;
    const result = { state, done, files, count, leftover, path };
    if (state === 'ready') {
      const m = job.manifest;
      const first = cursor === undefined ? 0 : m.pages.indexOf(cursor) * 100;
      if (first < 0 || job.controller.signal.aborted) conflict();
      Object.assign(result, { manifestId: m.id, size: m.size, declared: m.declared, included: m.included,
        items: m.files.slice(first, first + 100), cursor: m.pages[first / 100 + 1] ?? null });
    } else if (cursor !== undefined) conflict();
    return result;
  }

  async drain() {
    for (const job of this.pending) job.controller.abort();
    await this.tail;
  }
}
