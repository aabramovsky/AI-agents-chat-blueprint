import { randomUUID } from 'node:crypto';
import { catalogue, check } from './retained-files.mjs';
import { openView, page, preview } from './retained-view.mjs';
import { plan, saveCopy } from './retained-copy.mjs';

const life = 15*60*1000;
const status = job => ({state:job.state,done:job.done,total:job.total,
  ...(job.state==='saved' && {folder:job.folder.confirmPublished()})});

export class RetainedHistory {
  lists = new Map();
  views = new Map();
  paused = false;
  constructor(manager) {
    this.manager = manager;
    this.timer = setInterval(()=>this.expire(),60000);
    this.timer.unref();
  }
  expire() {
    for (const table of [this.views,this.lists]) for (const [id,record] of table) {
      if (record.expires < Date.now()) {
        record.controller?.abort();
        record.job?.controller.abort();
        table.delete(id);
      }
    }
  }
  take(table,id,owner) {
    const record = table.get(id);
    check(record && record.owner===owner && record.expires>=Date.now());
    record.expires = Date.now()+life;
    return record;
  }
  async request(owner,op,b) {
    check(owner && !this.paused && b && typeof b==='object' && !Array.isArray(b));
    this.expire();
    if (op==='list') {
      const id = randomUUID(), controller = new AbortController();
      check(this.lists.size<32);
      const record = {owner,expires:Date.now()+life,controller,entries:new Map()};
      this.lists.set(id,record);
      try {
        const {entries,issues} = await catalogue(this.manager.storage,controller.signal);
        const rows = entries.map(item=>{
          const key = randomUUID();
          record.entries.set(key,item);
          return {key,...item.row};
        });
        return {id,rows,issues};
      } catch (error) { this.lists.delete(id); throw error; }
    }
    if (op==='release') {
      const list = this.take(this.lists,b.list,owner);
      list.controller.abort(); this.lists.delete(b.list);
      return {};
    }
    if (op==='open') {
      const list = this.take(this.lists,b.list,owner), item = list.entries.get(b.key);
      check(item && !item.row.empty && this.views.size<16 &&
        (b.member===undefined || item.row.members?.some(a=>a.id===b.member)));
      const id = randomUUID(), controller = new AbortController();
      const r = {owner,expires:Date.now()+life,controller,cursors:new Map(),list:b.list};
      this.views.set(id,r);
      r.work = openView(this.manager,item,b.member,controller.signal).then(view=>{
        controller.signal.throwIfAborted();
        r.view=view;
      }).catch(()=>{ r.error=true; });
      return {id};
    }
    const r = this.take(this.views,b.id,owner);
    const {view} = r;
    if (op==='close') {
      r.controller.abort();
      r.job?.controller.abort();
      this.views.delete(b.id);
      await r.work;
      return {};
    }
    if (op==='status') {
      check(!r.error);
      if (!view) return {state:'opening'};
      if (r.job) return status(r.job);
      view.obs.guard();
      return {state:'ready',...view.details,plan:plan(view)};
    }
    check(view);
    if (op==='save' && r.job) {
      check(b.confirm===r.confirm);
      return status(r.job);
    }
    if (op==='cancel') {
      if (r.job?.state==='saving') r.job.controller.abort();
      await r.work;
      return r.job ? status(r.job) : {};
    }
    view.obs.guard();
    check(!this.manager.runtime.get(view.chat?.id)?.unsettled);
    if (op==='page') {
      const t = view.tabs.find(tab=>tab.key===b.tab);
      const cursor = b.cursor ? r.cursors.get(b.cursor) : {tab:b.tab,start:0};
      check(t && cursor?.tab===b.tab);
      const {rows,next} = page(view,t,cursor.start);
      let more;
      if (next!==null) {
        more=randomUUID();
        if (r.cursors.size>=512) r.cursors.delete(r.cursors.keys().next().value);
        r.cursors.set(more,{tab:b.tab,start:next});
      }
      return {rows,more};
    }
    if (op==='preview') return preview(view,b.file,r.controller.signal);
    if (op==='prepare') {
      check(view.copyable && !r.job);
      r.confirm ??= randomUUID();
      return {confirm:r.confirm,...plan(view)};
    }
    check(op==='save' && b.confirm && b.confirm===r.confirm && view.copyable);
    const controller = new AbortController();
    const job = r.job = {state:'saving',controller,done:0,total:view.tabs.length+1+
      [...view.files.values()].filter(i=>i.info.status==='available').length};
    r.work = saveCopy(this.manager,view,job,controller.signal)
      .then(()=>{job.state='saved';})
      .catch(()=>{job.state=controller.signal.aborted?'cancelled':'failed';});
    return status(job);
  }
  async pause() {
    this.paused=true;
    for (const r of this.lists.values()) r.controller.abort();
    const waits=[];
    for (const r of this.views.values()) {
      if (!r.view) r.controller.abort();
      r.job?.controller.abort();
      waits.push(r.work);
    }
    await Promise.allSettled(waits);
  }
  resume() { this.paused=false; }
  close() { clearInterval(this.timer); this.views.clear(); this.lists.clear(); }
}
