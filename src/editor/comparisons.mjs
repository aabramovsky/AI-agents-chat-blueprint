import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as pause } from 'node:timers/promises';
import { captureComparison, reportTurn } from './comparison-capture.mjs';
import { calculate } from './comparison-report.mjs';
import { context } from './history-capture.mjs';
import { ExportFolder } from './selection-files.mjs';
import { LIFE } from './turn-view.mjs';
import { fields, invalid, conflict } from './task-commands.mjs';

const name='comparison.json';
function access(m,j) {
  if (j.expires<=Date.now() || j.controller.signal.aborted) conflict();
  for (const {chat,team} of j.sources) if (context(m,chat)!==team) conflict();
}
function save(m,j,c) {
  if (c.writing) return c.writing;
  const receipt=()=>({ file:c.saved.confirmSingle(name,c.bytes) });
  if (c.saved) return receipt();
  const folder=new ExportFolder({manager:m,projectName:'comparison',chatName:'tasks',name:'v1'});
  c.writing=(async()=>{
    try {
      await folder.write(name,[c.bytes],j.controller.signal);
      try { folder.publish(()=>access(m,j)); }
      catch(error) {
        if (!folder.renameAttempted) throw error;
        c.saved=folder;
        if (folder.stillStaged()) { c.saved=null; throw error; }
      }
      c.saved=folder;
      return receipt();
    } finally { if (!c.saved) folder.discard(); }
  })().finally(()=>{ c.writing=null; });
  return c.writing;
}

export class Comparisons {
  constructor(m) {
    this.m=m;
    this.jobs=new Map();
    this.timer=setInterval(()=>this.expire(),30000);
    this.timer.unref();
  }
  drop(j) {
    j.controller.abort();
    this.jobs.delete(j.id);
  }
  expire() {
    for (const j of this.jobs.values()) if (j.expires<=Date.now() && ![...j.results.values()].some(c=>c.writing)) this.drop(j);
  }
  async pause() {
    this.paused=true;
    const pending=[];
    for (const j of this.jobs.values()) {
      if (j.running) { pending.push(j.running); this.drop(j); }
      for (const c of j.results.values()) pending.push(c.writing);
    }
    await Promise.allSettled(pending);
  }
  close() { clearInterval(this.timer); for (const j of this.jobs.values()) this.drop(j); }
  resume() { this.paused=false; }
  async request(owner,route,params,body) {
    const m=this.m;
    if (this.paused || m.closing || m.closed) conflict();
    this.expire();
    if (params.size!==new Set(params.keys()).size || body && params.size) invalid();
    if (route==='prepare' && body) {
      fields(body,['chats']);
      const ids=body.chats;
      if (!Array.isArray(ids) || !ids.length || ids.length>100 || new Set(ids).size!==ids.length ||
          ids.some(id=>typeof id!=='string'||m.chat(id).control)) invalid();
      if (this.jobs.size>=6) conflict();
      const id=randomUUID(),controller=new AbortController();
      const j={id,owner,controller,expires:Date.now()+LIFE,results:new Map(),views:new Map(),done:0,total:0,count:0,size:0};
      this.jobs.set(id,j);
      j.running=pause(undefined,{signal:controller.signal}).then(()=>captureComparison(m,j,ids))
        .then(value=>{j.snapshot=value;},error=>{ j.error=error; }).finally(()=>{j.running=null;});
      return { jobId:id,accepted:true };
    }
    const match=/^jobs\/([a-f0-9-]+)(\/cancel)?$/.exec(route);
    const id=match?.[1] ?? body?.jobId ?? params.get('jobId');
    const j=this.jobs.get(id);
    if (!j || j.owner!==owner || j.expires<=Date.now()) conflict();
    if (match) {
      if (match[2] && body) {
        fields(body,[]);
        if ([...j.results.values()].some(c=>c.writing)) conflict();
        this.drop(j);
        return {cancelled:true};
      }
      if (body || match[2] || params.size) invalid();
      if (j.error) throw j.error;
      return { done:j.done,total:j.total,ready:!!j.snapshot };
    }
    if (!j.snapshot) conflict();
    access(m,j);
    if (route==='calculate' && body) {
      const {jobId,...options}=body;
      const report=calculate(j.snapshot,options);
      const bytes=Buffer.from(JSON.stringify(report)+'\n');
      if (bytes.length>32*1024*1024) invalid();
      const hash=createHash('sha256').update(bytes).digest('hex');
      let c=j.results.get(hash);
      if (!c) {
        while (j.results.size>=10 || j.size+bytes.length>64*1024*1024) {
          const old=[...j.results.values()].find(row=>!row.saved && !row.writing);
          if (!old) conflict();
          j.results.delete(old.hash);
          j.size-=old.bytes.length;
        }
        c={hash,bytes,report,id:randomUUID(),keys:new Set(report.turns.map(t=>t.key))};
        j.results.set(hash,c);
        j.size+=bytes.length;
      }
      const {turns,tasks,breakdown,table,...rest}=report;
      return { ...rest,hash,calculationId:c.id,bytes:bytes.length,turnCount:turns.length,taskCount:tasks.length };
    }
    const calculationId=body?.calculationId ?? params.get('calculationId');
    const c=[...j.results.values()].find(r=>r.id===calculationId);
    if (!c) conflict();
    if (route==='save' && body) {
      fields(body,['jobId','calculationId','hash']);
      if (body.hash!==c.hash) conflict();
      return save(m,j,c);
    }
    if (body) invalid();
    const key=params.get('key');
    if (route==='dialogue' || route==='preview') {
      const allowed=route==='preview' ? ['inputSeq','attachmentId'] : ['cursor'];
      if (!c.keys.has(key) || [...params.keys()].some(k=>!['jobId','calculationId','key',...allowed].includes(k))) invalid();
      return reportTurn(m,j,key,params,route==='preview');
    }
    if (!['turns','tasks','breakdown'].includes(route) ||
        [...params.keys()].some(k=>!['jobId','calculationId','offset'].includes(k))) invalid();
    const offset=Number(params.get('offset')??0);
    const list=c.report[route];
    if (!Number.isSafeInteger(offset) || offset<0 || offset>list.length) invalid();
    return { rows:list.slice(offset,offset+100),next:offset+100<list.length?offset+100:null };
  }
}
