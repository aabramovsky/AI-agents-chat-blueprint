import { fork } from 'node:child_process';
import { editorError } from './layout.mjs';

const changed = () => editorError('conflict','errors.tasks.changed');

const refreshMs = 30000;

// One in-flight computation for the Editor. A slow reader has no claim on
// the mail queue. A missed prefix can always be reread from the journal.
export class Accounting {
  constructor(manager) {
    this.m = manager;
    this.dirty = new Map(); // chat -> already retried after losing a reader
    this.pending = new Map();
    this.pages = new Map();
  }
  // All windows share this reader. One outstanding request per page and
  // input version, including when a stopped chat has no delivery worker.
  page(chat,options) {
    const m = this.m, id = chat.id, rt = m.chatRuntime(id);
    if (m.closed || m.closing || this.disabled || rt.removing || rt.membershipTask) throw changed();
    if (options.revision !== undefined && Number(options.revision) < m.tasks.cached(chat)?.revision) throw changed();
    const version = m.tasks.version(chat);
    const key = JSON.stringify([id,chat.teamRevision,version,rt.observedSignal,
      chat.agents.map(a=>m.storage.journals.get(id+'/'+a.id)?.last),options]);
    const existing = this.pages.get(key);
    if (existing) return existing.promise;
    if (this.pages.size >= 32) throw changed();
    const page = {id,key,chat,options,version};
    page.promise = new Promise((resolve,reject)=>Object.assign(page,{resolve,reject}));
    this.pages.set(key,page);
    this.queue(id);
    this.timer?.ref();
    return page.promise;
  }
  endPage(page,value,error) {
    if (!page || !this.pages.delete(page.key)) return;
    if (value) page.resolve(value);
    else page.reject(error ?? changed());
  }
  append(id,agent,event) {
    if (this.disabled || this.m.closed || this.m.runtime.get(id)?.state === 'stopped') return;
    let list = this.pending.get(id);
    if (!list) this.pending.set(id,list=[]);
    if (list.length < 128) list.push([agent,event]);
    if (['input-status','turn-started','turn-completed'].includes(event.type)) this.queue(id);
  }
  schedule(chat, hint) {
    const rt = this.m.chatRuntime(chat.id);
    if (chat.control || !rt.link || rt.removing || this.disabled) return;
    const signal = hint === undefined ? rt.link.signal() : hint;
    if (rt.observedSignal === signal && rt.observedAt && Date.now()-rt.observedAt < refreshMs) return;
    rt.observedAt = Date.now();
    rt.observedSignal = signal;
    this.queue(chat.id);
  }
  queue(id) {
    if (this.m.closed || this.disabled) return;
    this.dirty.set(id,false);
    if (this.busy || this.timer) return;
    this.timer = setTimeout(()=>{ this.timer=null; this.next(); },60);
    this.timer.unref();
  }
  start() {
    const child = fork(new URL('./accounting-worker.mjs',import.meta.url),[],{
      execArgv:[],serialization:'advanced',stdio:['ignore','ignore','ignore','ipc'],windowsHide:true
    });
    this.child = child;
    child.unref();
    child.channel?.unref();
    child.on('message',value=>{
      if (this.child!==child) return;
      const job = this.busy;
      if (value.result?.needProjection && job?.projection) {
        const projection = job.projection;
        job.projection = null;
        try { child.send({...job.message,projection}); }
        catch { this.finish({failed:true}); }
        return;
      }
      this.finish(value);
    });
    const lost = () => {
      if (this.child!==child) return;
      this.child = null;
      this.finish({failed:true,lost:true});
    };
    child.on('exit',lost);
    child.on('error',lost);
  }
  next() {
    const m = this.m;
    if (this.busy || this.disabled || m.closed || m.closing) return;
    for (const [id,retried] of this.dirty) {
      this.dirty.delete(id);
      const events = this.pending.get(id) ?? [];
      this.pending.delete(id);
      const rt = m.runtime.get(id);
      const pages = [...this.pages.values()].filter(p=>p.id===id);
      const page = pages[0];
      if (!rt || (!page && (!rt.link || rt.health?.fault)) || rt.removing || rt.membershipTask) {
        for (const p of pages) this.endPage(p);
        continue;
      }
      try {
        const c = m.chat(id);
        if (!page && c.control) continue;
        if (pages.length > 1) this.dirty.set(id,false);
        if (page && page.chat!==c) throw changed();
        const {dir,store,teamRevision,projectId} = c;
        const agents = c.agents.map(({id,generation,name})=>({id,generation,name}));
        const live = {};
        for (const a of agents) {
          const j = m.storage.journals.get(id+'/'+a.id);
          if (j && !j.problem) live[a.id] = {last:j.dialogue.state.last,hash:j.dialogue.state.hash};
        }
        const job = this.busy = {id,rt,c,teamRevision,retried,page};
        if (!this.child) this.start();
        const report = page && {options:page.options,version:page.version,home:m.storage.home,
          layout:m.storage.layout,projectDir:m.project(projectId).dir};
        const projection = m.tasks?.derived.get(projectId+'/'+id);
        const message = {rootId:m.storage.rootId,report,chat:{id,dir,store,teamRevision,projectId,agents,
          control:Boolean(c.control),formerAgents:page && c.formerAgents},
          live,events,signal:rt.observedSignal};
        // Send only the version in normal operation. A fresh reader may
        // need the prior projection to retain the same revision history.
        if (projection) {
          message.projected = {stamp:projection.stamp,revision:projection.data.revision};
          job.message = message;
          job.projection = projection;
        }
        this.child.send(message);
        job.deadline = setTimeout(()=>this.expire(job),2*refreshMs);
        if (!page) job.deadline.unref();
        return;
      } catch { this.busy = null; this.endPage(page); m.progress.failures.add(id); }
    }
  }
  // This deadline belongs only to the disposable reader. No user action
  // waits for it. A new reader can use the journal to catch up.
  expire(job) {
    if (this.busy!==job) return;
    const stalled = this.child;
    this.child = null;
    try { stalled?.kill(); } catch { /* Already detached. */ }
    this.finish({failed:true,lost:true});
  }
  finish({failed,result,lost,invalid}) {
    const m = this.m, job = this.busy;
    clearTimeout(job?.deadline);
    this.busy = null;
    if (!job || m.closed) return;
    const {rt,id,c,teamRevision,page} = job;
    if (m.runtime.get(id)===rt && !rt.removing && !rt.membershipTask && c.teamRevision===teamRevision) {
      if (invalid) {
        this.endPage(page,null,editorError('invalid','errors.tasks.invalid'));
      } else if (failed) {
        // Respect the normal idle interval even for a damaged report.
        // A new signal or input can still schedule an earlier pass.
        rt.observedAt = Date.now();
        m.progress.failures.add(id);
        // A stopped chat has no more ticks. Carry its last job once to
        // the back of the queue unless a newer job is already waiting.
        if (lost && !job.retried && !this.dirty.has(id)) this.dirty.set(id,true);
      } else if (!page || this.current(page,result)) {
        rt.calculatedAt = new Date().toISOString();
        if (result.data && m.tasks.offer(c,result)) {
          m.events.emit('state',{scope:'tasks',chatId:id,revision:result.data.revision});
        }
        if (page && result.pageError) {
          this.endPage(page,null,result.pageError === 'invalid' ? editorError('invalid','errors.tasks.invalid') : changed());
        } else if (page) {
          rt.readyReport = {revision:result.page.revision,version:page.version,teamRevision};
          const first = !Object.keys(page.options).length || (page.options.card === '1' && page.options.revision === undefined);
          this.endPage(page,!first ? result.page :
            {...result.page,calculatedAt:rt.calculatedAt,updating:this.dirty.has(id) && this.pending.has(id)});
        }
      }
    }
    this.endPage(page);
    this.next();
  }
  current({chat,version},result) {
    try {
      const {tasks} = this.m, key = chat.projectId+'/'+chat.id;
      const known = tasks.known.get(key) ?? tasks.derived.get(key);
      return this.m.chat(chat.id)===chat && tasks.version(chat)===version && !tasks.pending.has(key) &&
        (!known || known.stamp===result.stamp) && (tasks.cached(chat)?.revision ?? 0)<=result.page.revision;
    } catch { return false; }
  }
  close() {
    this.disabled = true;
    clearTimeout(this.timer);
    this.timer = null;
    clearTimeout(this.busy?.deadline);
    this.dirty.clear();
    this.pending.clear();
    for (const page of this.pages.values()) this.endPage(page);
    const child = this.child;
    this.child = this.busy = null;
    child?.kill();
  }
}
