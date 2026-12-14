import { randomUUID } from 'node:crypto';
import { LIFE } from './turn-view.mjs';
import { conflict, fields, invalid, uuid } from './task-commands.mjs';
import { digest } from './turn-history.mjs';
import { options, picks, sourceFile, answerFile } from './history-format.mjs';
import { available, capture } from './history-capture.mjs';
import { compare, proposal } from './history-groups.mjs';
import { ExportFolder } from './selection-files.mjs';
import { confirmation } from './tasks.mjs';
import { editorError } from './layout.mjs';

const selected = file => file.turns.map(({number,key}) => ({number,key}));
const response = e => ({ revision:e.revision,operationId:e.id,taskIds:e.groups.map(g => g.taskId) });
const active = j => !!(j.running || j.writing);
const safe = e => e.i18n ? e : editorError('conflict','errors.tasks.changed');

export class HistoryProposals {
  constructor(manager) {
    this.m = manager;
    this.jobs = new Map();
    this.timer = setInterval(() => this.expire(),30000);
    this.timer.unref();
  }
  expire() {
    for (const j of this.jobs.values()) if (j.expires <= Date.now() && !j.writing) this.drop(j);
  }
  drop(job) {
    job.controller.abort();
    this.jobs.delete(job.id);
  }
  async pause() {
    this.paused = true;
    const pending = [];
    for (const j of this.jobs.values()) {
      if (j.running) this.drop(j);
      pending.push(j.running,j.writing);
    }
    await Promise.allSettled(pending);
  }
  resume() { this.paused = false; }
  close() {
    clearInterval(this.timer);
    for (const j of this.jobs.values()) this.drop(j);
  }

  async request(owner,chatId,route,params,body) {
    if (this.paused) conflict();
    this.expire();
    const m = this.m,chat = m.chat(chatId),project = m.project(chat.projectId);
    if (chat.control) invalid();
    const read = () => m.tasks.read(project,chat);
    const get = (id,kind) => {
      const j = this.jobs.get(id);
      if (!j || j.owner !== owner || j.chat !== chat || kind && (kind !== j.kind || !j.result)) conflict();
      return j;
    };
    const jobRoute = /^jobs\/([a-f0-9-]+)(\/cancel)?$/.exec(route);
    if (jobRoute) {
      const j = get(jobRoute[1]);
      if (jobRoute[2]) {
        fields(body,[]);
        if (j.writing) conflict();
        this.drop(j);
        return { cancelled:true };
      }
      if (body) invalid();
      if (j.error) throw j.error;
      if (!j.result) return { state:'running', done:j.done, total:j.total };
      const offset = Number(params.get('offset') ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) invalid();
      const { rows,...rest } = j.result;
      const next = offset+50;
      return { state:'ready',jobId:j.id,...rest,...(rows && {rows:rows.slice(offset,next),next:next < rows.length ? next : null}) };
    }
    const { data } = read();
    if (route === 'turns' && body === null) return available(m,chat,data,params);
    if (params.size || !body) invalid();
    const check = rev => { if (rev !== data.revision) conflict(); };
    const load = (j,detail) => capture(m,chat,data,j,j.picks,j.options,j.file,j.analysis,detail);
    const start = (settings,work) => {
      if ([...this.jobs.values()].filter(active).length >= 3) conflict();
      if (this.jobs.size >= 16) {
        const oldest = [...this.jobs.values()].find(j => !active(j) && !j.saved);
        if (!oldest) conflict();
        this.drop(oldest);
      }
      const job = { id:randomUUID(),kind:route,owner,chat,controller:new AbortController(),revision:data.revision,
        expires:Date.now()+LIFE,...settings };
      this.jobs.set(job.id,job);
      job.running = work(job).then(result => { job.result = result; },e => { job.error = safe(e); })
        .finally(() => { job.running = null; });
      return { accepted:true,jobId:job.id };
    };

    if (route === 'prepare') {
      fields(body,['picks','options','revision','team']);
      check(body.revision);
      return start({ picks:picks(body.picks),options:options(body.options),team:body.team },async j => {
        const {built,bytes,entries} = await load(j);
        j.file = built;
        return { revision:data.revision,batch:built.batch,source:bytes.toString('base64'),size:bytes.length,
          messages:built.messages.length,rows:entries.map(e => ({ id:e.id,agent:e.fact.name,links:e.links })) };
      });
    }
    if (route === 'save') {
      fields(body,['jobId','batch']);
      const j = get(body.jobId,'prepare');
      if (body.batch !== j.file.batch) conflict();
      if (j.writing) return j.writing;
      const receipt = () => ({ jobId:j.id, file:j.saved.confirmSingle('history.json',Buffer.from(j.result.source,'base64')) });
      if (j.saved) return receipt();
      check(j.revision);
      j.writing = (async () => {
        const cap = await load(j);
        if (cap.built.batch !== body.batch || cap.bytes.toString('base64') !== j.result.source) conflict();
        const folder = new ExportFolder({ manager:m,projectName:'history',chatName:'analysis',name:'v1' });
        try {
          await folder.write('history.json',[cap.bytes],j.controller.signal);
          await cap.publish(guard => {
            try { folder.publish(guard); }
            catch (error) {
              if (!folder.renameAttempted) throw error;
              // Pin a possibly completed operation before any fallible read.
              // Only a proven pre-rename failure permits a fresh attempt.
              j.saved = folder;
              if (folder.stillStaged()) { j.saved = null; throw error; }
            }
            j.saved = folder;
          });
          return receipt();
        } finally { if (!j.saved) folder.discard(); }
      })().finally(() => { j.writing = null; });
      return j.writing;
    }
    if (route === 'compare') {
      fields(body,['source','answer']);
      const file = sourceFile(body.source), answer = answerFile(body.answer,file);
      return start({file,answer,picks:selected(file),options:file.options},async j =>
        ({compareId:j.id,...compare(data,file,answer,await load(j))}));
    }
    if (route === 'dialogue') {
      fields(body,['compareId','id','offset']);
      const j = get(body.compareId,'compare');
      check(j.revision);
      const key = j.file.turns.find(t => t.id === body.id)?.key;
      if (!key || !Number.isSafeInteger(body.offset) || body.offset < 0) invalid();
      return start({ file:j.file,picks:j.picks,options:j.options,team:j.team },async detail => {
        const cap = await load(detail,{key,offset:body.offset});
        return cap.entries.find(e => e.publicKey === key).detail;
      });
    }
    if (route === 'preview') {
      fields(body,['compareId','revision','decisions','analysis']);
      const j = get(body.compareId,'compare');
      check(body.revision);
      check(j.revision);
      const { file,answer,team } = j;
      return start({file,answer,team,picks:j.picks,options:file.options,analysis:picks(body.analysis ?? [],true),
        decisions:body.decisions},async p => {
        const cap = await load(p);
        p.analysisProof = cap.analysisProof;
        p.plan = proposal(data,file,answer,cap,p.decisions);
        p.receipts = digest((data.noops ?? []).filter(r => r.batch === file.batch));
        return { previewId:p.id,...p.plan.result };
      });
    }
    if (route !== 'commit') invalid();
    fields(body,['revision','previewId','operationId']);
    if (!uuid(body.operationId) || !uuid(body.previewId)) invalid();
    const known = data.history.find(e => e.id === body.operationId) ?? data.noops?.find(e => e.id === body.operationId);
    if (known) {
      if (known.kind !== 'historyProposal' || known.receipt !== digest(body)) conflict();
      return response(known);
    }
    const p = get(body.previewId,'preview');
    check(p.revision);
    check(body.revision);
    if (p.writing) {
      if (p.request !== digest(body)) conflict();
      return p.writing;
    }
    if (p.applied) conflict();
    p.request = digest(body);
    p.writing = (async () => {
      const cap = await load(p);
      if (p.analysisProof !== cap.analysisProof || digest(cap.analysisReport) !== digest(p.plan.record.analysis)) conflict();
      const state = read();
      if (state.data.revision !== p.revision || p.receipts !== digest((state.data.noops ?? []).filter(r => r.batch === p.file.batch))) conflict();
      const {draft,entry,changed} = confirmation(state.data,p.plan,body);
      await m.tasks.publishGuarded(project,chat,state,draft,cap.publish);
      p.applied = true;
      if (changed) m.events.emit('state',{scope:'tasks',chatId,revision:entry.revision});
      return response(entry);
    })().finally(() => { p.writing = null; });
    return p.writing;
  }
}
