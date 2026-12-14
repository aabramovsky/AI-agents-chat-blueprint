import { randomUUID } from 'node:crypto';
import { captureSelection, verify, selectedTurn, page, preview,
  invalid, conflict, missing, hash, uuid, positive, LIFE } from './turn-view.mjs';
import { metricsFor, totals } from './selection-totals.mjs';
import { SelectionJobs } from './selection-export.mjs';

const limit = 32;
function fields(obj, allowed) {
  if (!obj || Array.isArray(obj) || typeof obj !== 'object' ||
      Object.keys(obj).some(k => !allowed.includes(k))) invalid();
}

function summary(entry, previous) {
  return { number: entry.number, turnRef: entry.ref, skipped: previous ? entry.number - previous.number - 1 : 0,
    ...metricsFor(entry.row), tasks: entry.tasks ?? null, rebind: entry.rebind };
}

function listing(set, cursor) {
  const first = cursor !== undefined ? set.pages.indexOf(cursor) * 100 : 0;
  if (first < 0) conflict();
  return { rows: set.entries.slice(first, first + 100).map((e, i) => summary(e, set.entries[first + i - 1])),
    cursor: set.pages[first / 100 + 1] ?? null };
}

export class TurnSelections {
  constructor(manager) {
    this.manager = manager;
    this.sets = new Map();
    this.drafts = new Map();
    this.jobs = new SelectionJobs();
    this.timer = setInterval(() => this.expire(), 60000);
    this.timer.unref();
  }

  expire() {
    for (const pool of [this.drafts, this.sets]) for (const [id, value] of pool)
      if (Date.now() >= value.expires && !value.busy) pool.delete(id);
  }

  pause() {
    this.paused = true;
    return this.jobs.drain();
  }

  resume() {
    this.paused = false;
  }

  async close() {
    clearInterval(this.timer);
    await this.pause();
    this.drafts.clear();
    this.sets.clear();
  }

  insert(pool, id, value) {
    if (pool.size >= limit) {
      const oldest = [...pool].find(([, item]) => !item.busy);
      if (!oldest) conflict();
      pool.delete(oldest[0]);
    }
    pool.set(id, value);
  }

  create(owner, chatId, agentId, input) {
    fields(input, ['projectId', 'generation', 'member', 'refs', 'draftId', 'part', 'final']);
    const { projectId, generation, member, refs, draftId, part = 0, final = true } = input;
    if (!projectId || typeof projectId !== 'string' || !hash(generation) ||
        !(member === null || typeof member === 'string') || !Array.isArray(refs) || !refs.length ||
        refs.length > 500 || typeof final !== 'boolean' || !Number.isSafeInteger(part) || part < 0 ||
        (part === 0 ? draftId !== undefined : !uuid(draftId))) invalid();
    const scope = { projectId, generation, chatId, agentId };
    const key = JSON.stringify([scope, member]);
    const draft = draftId ? this.drafts.get(draftId) : { owner, key, next: 0, refs: new Map() };
    if (!draft || draft.key !== key || owner !== draft.owner || draft.next !== part) conflict();
    if (draftId) this.drafts.delete(draftId);
    for (const ref of refs) {
      fields(ref, ['endSeq', 'digest']);
      const { endSeq, digest } = ref;
      if (!Number.isSafeInteger(endSeq) || endSeq < 1 || !hash(digest)) invalid();
      if (draft.refs.has(endSeq) && draft.refs.get(endSeq) !== digest) conflict();
      draft.refs.set(endSeq, digest);
    }
    if (!final) {
      const id = draftId ?? randomUUID();
      draft.next++;
      draft.expires = Date.now() + LIFE;
      this.insert(this.drafts, id, draft);
      return { draftId: id };
    }
    const set = captureSelection(this.manager, owner, scope, member, draft.refs);
    const items = set.entries.map(e => metricsFor(e.row));
    const aggregate = totals(items);
    set.pages = Array.from({ length: Math.ceil(items.length / 100) }, () => randomUUID());
    set.summary = aggregate;
    set.jobs = new Map();
    this.insert(this.sets, set.snapshotId, set);
    return { selectionId: set.snapshotId, taskRevision: set.taskRevision, asOf: set.asOf, summary: aggregate,
      damaged: set.damaged, agentName: set.name, ...listing(set) };
  }

  request(owner, chatId, agentId, route, params, body) {
    if (this.paused) conflict();
    this.expire();
    const options = Object.fromEntries(params);
    if (params.size !== Object.keys(options).length || body && params.size) invalid();
    if (!route && body) return this.create(owner, chatId, agentId, body);
    const [id, action, index, sub, ...rest] = route.split('/');
    if (!uuid(id) || rest.length || action === '' || sub === '') invalid();
    const set = this.sets.get(id);
    if (!set || set.owner !== owner || set.ref.chatId !== chatId || set.ref.agentId !== agentId) conflict();
    if (!set.busy) set.expires = Date.now() + LIFE;
    this.sets.delete(id);
    this.sets.set(id, set);
    if (action === 'jobs' && uuid(index)) {
      let job = set.jobs.get(index);
      if (!job) missing();
      if (body && sub === 'cancel') {
        fields(body, []);
        // A lost export response leaves the window holding only the preview ID.
        // Cancelling it must also report a save that already won publication.
        if (job.save) job = set.jobs.get(job.save.jobId);
        if (!job) missing();
        if (job.state === 'running') job.controller.abort();
        if (job.state === 'ready' && !job.save) {
          job.controller.abort();
          job.manifest = null;
          job.state = 'cancelled';
        }
      } else if (body || sub) invalid();
      fields(options, ['cursor']);
      if (job.state === 'ready') verify(set);
      return this.jobs.status(job, options.cursor);
    }
    if (body && index === undefined) {
      if (action === 'release') {
        fields(body, []);
        for (const job of set.jobs.values()) job.controller.abort();
        this.sets.delete(id);
        return {};
      }
      if (action === 'preview') {
        fields(body, ['full', 'copies']);
        if (typeof body.full !== 'boolean' || typeof body.copies !== 'boolean') invalid();
        return this.jobs.prepare(set, body);
      }
      if (action === 'export') {
        fields(body, ['full', 'copies', 'manifestId']);
        if (!uuid(body.manifestId)) invalid();
        return this.jobs.save(set, body);
      }
    }
    if (body) invalid();
    const parts = verify(set);
    if (!action) {
      fields(options, ['cursor']);
      return listing(set, options.cursor);
    }
    if (action !== 'turn' || !positive(index)) invalid();
    const entry = set.entries[Number(index) - 1];
    if (!entry) missing();
    const view = entry.view ??= selectedTurn(set, entry, parts);
    if (sub === 'image') {
      fields(options, ['inputSeq', 'attachmentId']);
      if (!positive(options.inputSeq) || !uuid(options.attachmentId)) invalid();
      const image = preview(view, parts, Number(options.inputSeq), options.attachmentId);
      verify(set);
      return image;
    }
    if (sub) invalid();
    fields(options, ['cursor']);
    let result;
    if ('cursor' in options) {
      const offset = view.cursors.get(options.cursor);
      if (!offset) conflict();
      result = page(view, parts, offset.section, offset.offset);
    } else result = { turnRef: entry.ref, agentName: set.name, header: view.header, unknownCount: view.unknown.length,
      skipped: summary(entry, set.entries[Number(index) - 2]).skipped,
      ...page(view, parts, 'normal', 0), ...page(view, parts, 'unknown', 0) };
    verify(set);
    return result;
  }
}
