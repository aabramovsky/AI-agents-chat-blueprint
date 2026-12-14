import { decimal, estimate, tariff, day } from './comparison-cost.mjs';
import { fields, invalid, label } from './task-commands.mjs';

const axes = ['role','stage','model','effort','session','agent'];
const code = s => s || '?';
const title = (provider,m) => provider && m ? provider+'/'+m : '?';
function dimensions(t) {
  const a=t.link?.main;
  const model=t.info.model ? title(t.provider,t.info.model) : t.info.models.length>1 ? '*' : '?';
  return { role:code(a?.role),stage:code(a?.stage),model,
    effort:t.configured || (t.requested ? '~'+t.requested : '?'),session:t.mode,
    agent:JSON.stringify([t.ref.chatId,t.ref.agentId,t.member]) };
}

function team(items) {
  const agents = new Map(), roles = new Set(), models = new Set();
  for (const {axes:d} of items) {
    models.add(d.model);
    if (agents.has(d.agent) && agents.get(d.agent)!==d.role) agents.set(d.agent,'?');
    else agents.set(d.agent,d.role);
    roles.add(d.role);
  }
  if (agents.size===1) return models.has('?') ? '?' : models.size===1 && !models.has('*') ? 'solo' : 'switch';
  if (!agents.size || [...agents.values()].includes('?')) return '?';
  if (roles.has('coordinator') && roles.has('implementer')) {
    if (agents.size===2) return 'pair';
    if (roles.has('reviewer')) return 'reviewTeam';
  }
  return 'other';
}

function amounts(items,field) {
  const sums=new Map();
  let known=0;
  for (const t of items) {
    const records=field==='cost' ? (t.metrics.cost ? [t.metrics.cost] : t.info.calls.map(c=>c.cost).filter(Boolean))
      : t[field].lines;
    if (field==='cost' ? t.metrics.cost && !t.info.partial : !t[field].reasons.length) known++;
    for (const r of records) if (r.amount != null) {
      const key=r.unit+(r.source ? '/'+r.source : '');
      if (!sums.has(key)) sums.set(key,[]);
      sums.get(key).push([r.amount]);
    }
  }
  return { known, amounts:[...sums].map(([unit,values])=>({ unit,amount:decimal(values) })) };
}

function sum(items) {
  let first=Infinity,last=-Infinity,measured=0,timed=0,incomplete=0,mixed=0,automatic=0,repeats=0;
  const amountsByKey={input:0,cached:0,output:0,reasoning:0,tokens:0,duration:0};
  const overflow=new Set();
  const plus=(key,value)=>{
    if (!Number.isSafeInteger(value+amountsByKey[key])) overflow.add(key);
    else amountsByKey[key]+=value;
  };
  let reasoningKnown=0, cacheKnown=0, cacheFragments=0, fragments=0, unavailable=0;
  for (const t of items) {
    const {usage:u,duration,started,finished}=t.metrics;
    if (t.link?.mixed) mixed++;
    if (t.available===false) unavailable++;
    if (t.link && !t.link.main.confirmed) automatic++;
    if (t.info.partial || t.info.total?.missing) incomplete++;
    for (const a of t.attempts) repeats+=a.repeats;
    if (u) {
      measured++;
      plus('input',u.input); plus('output',u.output);
      // Compatibility usage may fill an unobserved Claude counter with zero.
      const read=t.info.total ? t.info.total.read : u.cached;
      if (read!=null) { plus('cached',read); cacheKnown++; }
      plus('tokens',u.input+u.output);
      if (u.reasoning!=null) { plus('reasoning',u.reasoning); reasoningKnown++; }
    } else for (const c of t.info.calls) if (c.sample) {
      fragments++;
      plus('input',c.sample.input); plus('output',c.sample.output);
      if (c.sample.read!=null) { plus('cached',c.sample.read); cacheFragments++; }
      plus('tokens',c.sample.input+c.sample.output);
    }
    if (duration!=null) {
      timed++; plus('duration',duration);
      first=Math.min(first,Date.parse(started)); last=Math.max(last,Date.parse(finished));
    }
  }
  const coverage={duration:timed,reasoning:reasoningKnown,cached:cacheKnown+cacheFragments};
  for (const k of Object.keys(amountsByKey)) {
    if (overflow.has(k) || !(coverage[k] ?? measured+fragments)) amountsByKey[k]=null;
  }
  const comparable=cacheKnown===items.length && !incomplete && amountsByKey.input && amountsByKey.cached!=null;
  return { turns:items.length,measured,fragments,unavailable,timed,cacheKnown,cacheFragments,reasoningKnown,incomplete,mixed,automatic,repeats,
    ...amountsByKey,overflow:[...overflow],span:timed && Number.isSafeInteger(last-first)?last-first:null,
    start:timed?new Date(first).toISOString():null,cacheShare:comparable?
      amountsByKey.cached/amountsByKey.input:null,
    cost:amounts(items,'cost'),historical:amounts(items,'historical'),selected:amounts(items,'selected') };
}

function spread(values) {
  const sorted=values.filter(Number.isFinite).sort((a,b)=>a-b), n=sorted.length;
  if (!n) return {n};
  return {n,min:sorted[0],max:sorted[n-1],median:sorted[(n-1)>>1]/2+sorted[n>>1]/2};
}

function quality(task,stats,days,asOf) {
  const a=task.assessment, accepted=task.decision==='accepted';
  const events=(a?.events ?? []).filter(e=>Date.parse(e.at)<=asOf);
  const receipt=accepted && (!a?.stale && a?.acceptedAt || task.acceptance?.at);
  const since=receipt && Date.parse(receipt)<=asOf ? receipt : null;
  const end=Date.parse(since)+days*86400000;
  const observed=!!(since && a && !a.stale && Math.min(asOf,Date.parse(a.observedUntil))>=end);
  const defects=events.filter(e=>e.type==='defect' && Date.parse(e.at)<=end && Date.parse(e.at)>Date.parse(since));
  const cycles=events.filter(e=>e.type==='recheck').length;
  const changes=events.filter(e=>e.outcome==='changes').length;
  const elapsed=Date.parse(since)-Date.parse(stats.start);
  return { accepted, since:since||null, elapsed:stats.timed===stats.turns && stats.turns && elapsed>=0 ? elapsed:null,
    observed, defective:observed ? defects.length>0:null,cycles,open:changes-cycles,
    reviewKnown:a?.reviewed===true, escalated:events.some(e=>e.type==='escalation')?true:a?.escalationsKnown?false:null };
}

const countWhere = (tasks,condition) => tasks.filter(t=>condition(t.quality)).length;
function group(tasks) {
  const items=tasks.flatMap(t=>t.items), stats=sum(items);
  const accepted=countWhere(tasks,q=>q.accepted);
  const covered=tasks.every(t=>t.stats.turns>0);
  const complete=covered && stats.turns===stats.measured && !stats.incomplete;
  const perAccepted={ tokens:complete && accepted && stats.tokens!=null ? [stats.tokens,accepted] : null };
  for (const k of ['historical','selected','cost']) {
    const a=stats[k];
    perAccepted[k]=covered && accepted && a.known===stats.turns && a.amounts.length===1 ?
      { ...a.amounts[0],denominator:accepted }:null;
  }
  const distributions={};
  for (const k of ['tokens','duration','span','elapsed']) distributions[k]=spread(tasks.map(t=>{
    const s=t.stats;
    if (!s.turns || (k==='tokens' ? s.incomplete || s.measured!==s.turns : s.timed!==s.turns)) return null;
    return k==='elapsed'?t.quality.elapsed:t.stats[k];
  }));
  return { tasks:tasks.length,accepted,stats,perAccepted,distributions,
    open:tasks.filter(t=>!t.closed).length, cancelled:tasks.filter(t=>t.decision==='cancelled').length,
    changes:tasks.filter(t=>t.decision==='changes').length,unrated:tasks.filter(t=>t.decision==='unrated').length,
    cycles:tasks.reduce((n,t)=>n+t.quality.cycles,0),pending:tasks.reduce((n,t)=>n+t.quality.open,0),
    reviewed:countWhere(tasks,q=>q.reviewKnown), withoutEscalation:[countWhere(tasks,q=>q.escalated===false),countWhere(tasks,q=>q.escalated!==null)],
    defects:[countWhere(tasks,q=>q.defective),countWhere(tasks,q=>q.observed)] };
}

function filterSettings(f) {
  fields(f,['from','until','category','complexity','familiarity','team','decision','role','model','effort','session']);
  for (const [k,v] of Object.entries(f)) {
    if (k==='from' || k==='until') { if (!day(v)) invalid(); }
    else label(v,512,true);
  }
  if (f.from && f.until && f.from>f.until) invalid();
}

export function calculate(snapshot,options) {
  fields(options,['filters','days','table','date']);
  const {filters:f={},days=14,table=null,date}=options;
  filterSettings(f);
  if (!day(date) || !Number.isInteger(days) || days<1 || days>365) invalid();
  const rates=tariff(table), asOf=Date.parse(snapshot.at);
  const choices={}, byRoot=new Map();
  function choice(key,value) {
    (choices[key]??=new Set()).add(value);
    return !f[key] || f[key]===value;
  }
  const turns=snapshot.turns.map(t=>{
    const d=dimensions(t);
    const matching=['role','model','effort','session'].map(k=>choice(k,d[k])).every(Boolean);
    const row={ ...t,axes:d,matching,historical:estimate(t.info,t.provider,rates),
      selected:estimate(t.info,t.provider,rates,date) };
    if (t.root && t.info.execution!=='rejected') {
      const id=t.ref.chatId+'/'+t.root;
      if (!byRoot.has(id)) byRoot.set(id,[]);
      byRoot.get(id).push(row);
    }
    return row;
  });
  const tasks=snapshot.tasks.map(task=>{
    const items=byRoot.get(task.chatId+'/'+task.id)??[], stats=sum(items);
    const composition=team(items), familiarity=task.assessment?.familiarity??'unknown';
    const start=stats.timed===stats.turns ? stats.start?.slice(0,10):null;
    const include=[choice('category',code(task.category)),choice('complexity',code(task.complexity)),
      choice('familiarity',familiarity),choice('team',composition)].every(Boolean) &&
      (!f.from || start && start>=f.from) && (!f.until || start && start<=f.until) &&
      (items.some(t=>t.matching) || !items.length && !(f.role||f.model||f.effort||f.session));
    const match=choice('decision',task.decision);
    const qualityData=quality(task,stats,days,asOf);
    return {...task,quality:qualityData,team:composition,items,stats,keys:items.map(t=>t.key),include:!!include,visible:!!include && match};
  });
  const base=tasks.filter(t=>t.include), shown=base.filter(t=>t.visible), items=shown.flatMap(t=>t.items);
  const breakdown=[];
  for (const axis of axes) for (const [value,group] of Map.groupBy(items,t=>t.axes[axis])) {
    breakdown.push({ axis,value,stats:sum(group),keys:group.map(t=>t.key) });
  }
  const composition=[...Map.groupBy(base,t=>t.team)].map(([team,all])=>({
    team,group:group(all),filtered:group(all.filter(t=>t.visible)),ids:all.map(t=>[t.chatId,t.id]) }));
  const subset=predicate=>{
    const list=turns.filter(predicate);
    return {stats:sum(list),keys:list.map(t=>t.key)};
  };
  const summary={all:group(base),filtered:group(shown),contribution:sum(items.filter(t=>t.matching)),
    analysis:subset(t=>t.analysis),unassigned:subset(t=>!t.root&&!t.analysis&&t.info.execution!=='rejected'),
    refused:turns.filter(t=>t.info.execution==='rejected').map(t=>t.key),composition };
  return { schema:1,at:snapshot.at,chats:snapshot.chats,filters:f,days,date,table,tariffHash:rates?.hash??null,summary,
    choices:Object.fromEntries(Object.entries(choices).map(([k,v])=>[k,[...v].sort()])),
    breakdown,tasks:tasks.map(({items,...task})=>task),turns };
}
