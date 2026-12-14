import { t, formatCount, formatDateTime } from './i18n.js';
import { metrics, turnSections } from './turn-view.js';

const names = {
  accepted:'ui.compare.accepted',
  acceptedAt:'ui.compare.acceptedAt',
  add:'ui.compare.add',
  agent:'ui.compare.agent',
  analysis:'ui.compare.analysis',
  any:'ui.compare.any',
  apply:'ui.compare.apply',
  assess:'ui.compare.assess',
  attempts:'ui.compare.attempts',
  auto:'ui.compare.auto',
  basis:'ui.compare.basis',
  cancelled:'ui.compare.cancelled',
  category:'ui.compare.category',
  changes:'ui.compare.changes',
  chats:'ui.compare.chats',
  choose:'ui.compare.choose',
  clear:'ui.compare.clear',
  compactions:'ui.compare.compactions',
  compareHint:'ui.compare.compareHint',
  complexity:'ui.compare.complexity',
  conditional:'ui.compare.conditional',
  confirm:'ui.compare.confirm',
  continued:'ui.compare.continued',
  coordination:'ui.compare.coordination',
  coordinator:'ui.compare.coordinator',
  cost:'ui.compare.cost',
  critical:'ui.compare.critical',
  data:'ui.compare.data',
  date:'ui.compare.date',
  days:'ui.compare.days',
  decision:'ui.compare.decision',
  defect:'ui.compare.defect',
  defects:'ui.compare.defects',
  details:'ui.compare.details',
  dialogue:'ui.compare.dialogue',
  duration:'ui.compare.duration',
  effort:'ui.compare.effort',
  elapsed:'ui.compare.elapsed',
  escalation:'ui.compare.escalation',
  estimate:'ui.compare.estimate',
  event:'ui.compare.event',
  example:'ui.compare.example',
  excluded:'ui.compare.excluded',
  facts:'ui.compare.facts',
  failed:'ui.compare.failed',
  familiar:'ui.compare.familiar',
  familiarity:'ui.compare.familiarity',
  filtered:'ui.compare.filtered',
  filters:'ui.compare.filters',
  fix:'ui.compare.fix',
  formula:'ui.compare.formula',
  fragments:'ui.compare.fragments',
  fresh:'ui.compare.fresh',
  from:'ui.compare.from',
  full:'ui.compare.full',
  group:'ui.compare.group',
  historical:'ui.compare.historical',
  implementer:'ui.compare.implementer',
  included:'ui.compare.included',
  intro:'ui.compare.intro',
  invalidFile:'ui.compare.invalidFile',
  known:'ui.compare.known',
  knownReviews:'ui.compare.knownReviews',
  limits:'ui.compare.limits',
  major:'ui.compare.major',
  matched:'ui.compare.matched',
  measured:'ui.compare.measured',
  median:'ui.compare.median',
  method:'ui.compare.method',
  minor:'ui.compare.minor',
  missing:'ui.compare.missing',
  mixed:'ui.compare.mixed',
  mixedTurns:'ui.compare.mixedTurns',
  model:'ui.compare.model',
  more:'ui.compare.more',
  moved:'ui.compare.moved',
  new:'ui.compare.new',
  next:'ui.compare.next',
  noModel:'ui.compare.noModel',
  noRate:'ui.compare.noRate',
  noRates:'ui.compare.noRates',
  noSplit:'ui.compare.noSplit',
  noTime:'ui.compare.noTime',
  noUsage:'ui.compare.noUsage',
  notClosed:'ui.compare.notClosed',
  observed:'ui.compare.observed',
  observedUntil:'ui.compare.observedUntil',
  open:'ui.compare.open',
  other:'ui.compare.other',
  overflow:'ui.compare.overflow',
  owner:'ui.compare.owner',
  pair:'ui.compare.pair',
  partial:'ui.compare.partial',
  per:'ui.compare.per',
  prepare:'ui.compare.prepare',
  preparing:'ui.compare.preparing',
  previous:'ui.compare.previous',
  prior:'ui.compare.prior',
  privacy:'ui.compare.privacy',
  range:'ui.compare.range',
  reason:'ui.compare.reason',
  recheck:'ui.compare.recheck',
  recorded:'ui.compare.recorded',
  recovered:'ui.compare.recovered',
  reference:'ui.compare.reference',
  refused:'ui.compare.refused',
  rejected:'ui.compare.rejected',
  related:'ui.compare.related',
  remove:'ui.compare.remove',
  repeats:'ui.compare.repeats',
  requirements:'ui.compare.requirements',
  resumed:'ui.compare.resumed',
  retry:'ui.compare.retry',
  review:'ui.compare.review',
  reviewTeam:'ui.compare.reviewTeam',
  reviewed:'ui.compare.reviewed',
  reviewer:'ui.compare.reviewer',
  reviews:'ui.compare.reviews',
  role:'ui.compare.role',
  save:'ui.compare.save',
  session:'ui.compare.session',
  sessionHint:'ui.compare.sessionHint',
  settings:'ui.compare.settings',
  severity:'ui.compare.severity',
  slice:'ui.compare.slice',
  snapshot:'ui.compare.snapshot',
  solo:'ui.compare.solo',
  source:'ui.compare.source',
  sourceRange:'ui.compare.sourceRange',
  span:'ui.compare.span',
  stage:'ui.compare.stage',
  stale:'ui.compare.stale',
  started:'ui.compare.started',
  switch:'ui.compare.switch',
  tariff:'ui.compare.tariff',
  team:'ui.compare.team',
  terms:'ui.compare.terms',
  timed:'ui.compare.timed',
  title:'ui.compare.title',
  total:'ui.compare.total',
  turnDate:'ui.compare.turnDate',
  turns:'ui.compare.turns',
  unassigned:'ui.compare.unassigned',
  units:'ui.compare.units',
  unknown:'ui.compare.unknown',
  unrated:'ui.compare.unrated',
  until:'ui.compare.until',
  version:'ui.compare.version',
  when:'ui.compare.when',
  without:'ui.compare.without',
  work:'ui.compare.work',
  write:'ui.compare.write',
};
const tr = k => t(names[k]);
const value = v => v === '?' ? tr('unknown') : v === '*' ? t('ui.tasks.many') : Object.hasOwn(names,v) ? tr(v) : v;
const numeric = v => v == null ? '—' : formatCount(v);
const seconds = v => v == null ? '—' : String(v/1000);
const ratio = p => p[1] ? p[0]+' / '+p[1]+' · '+(p[0]*100/p[1]).toFixed(1)+'%' : '— (0 / 0)';
const base='/api/comparisons/';
const code = v => JSON.stringify(v,null,2);
const today = () => new Date().toISOString().slice(0,10);
const sample={schema:1,version:'example',rates:[
  {id:'first',harness:'opencode',model:'test/demo',unit:'USD',from:'2026-01-01',until:'2026-07-01',input:'2',read:'0.5',write:'3',output:'4'},
  {id:'second',harness:'opencode',model:'test/demo',unit:'USD',from:'2026-07-01',until:null,input:'4',read:'1',write:'6',output:'8'}
]};

export function assessmentForm({el,button,task,body,get,revision}) {
  const original=task.assessment;
  const stale=original && original.basis!==(task.acceptance?.id??null);
  const form=el('div',{class:'comparison-edit'});
  const field=(k,node)=>el('label',{class:'task-field'},tr(k),node);
  const choice=(keys,v)=>el('select',{},keys.map(k=>el('option',{value:k,selected:v===k},tr(k))));
  const dateInput=v=>el('input',{type:'datetime-local',step:'0.001',value:v?.slice(0,-1)??''});
  const dateOf=input=>input.value ? new Date(input.value+'Z').toISOString() : null;
  const familiarity=choice(['unknown','fresh','familiar','mixed'],original?.familiarity==='new'?'fresh':original?.familiarity);
  const reviewed=el('input',{type:'checkbox',checked:original?.reviewed});
  const tracked=el('input',{type:'checkbox',checked:original?.escalationsKnown});
  const accepted=dateInput(stale?null:original?.acceptedAt), observed=dateInput(stale?null:original?.observedUntil);
  const line=(...nodes)=>el('div',{class:'task-bar'},nodes);
  const events=new Map(), list=el('div',{}), turns=new Map();
  const check=(input,key)=>el('label',{class:'task-check'},input,tr(key));
  form.append(field('familiarity',familiarity),line(check(reviewed,'reviewed'),check(tracked,'known')));
  if (stale) form.append(el('p',{},tr('prior')));
  if (task.acceptance) form.append(el('p',{},tr('recorded'),' · ',formatDateTime(task.acceptance.at)),
    line(field('acceptedAt',accepted),field('observedUntil',observed)));
  const options = ['review','fix','recheck','escalation',...(task.acceptance?['defect']:[])];
  function redraw() {
    list.replaceChildren();
    let n=0;
    for (const e of events.values()) {
      const wrap=el('fieldset',{},el('legend',{},++n+' · '+tr(e.type)));
      const when=dateInput(e.at);
      when.oninput=()=>{ e.at=dateOf(when); };
      const ref=el('select',{onchange:x=>{e.key=x.target.value||null;}},el('option',{value:''},'—'),
        ...[...turns].map(([key,text])=>el('option',{value:key,selected:e.key===key},text)));
      if (e.key && !turns.has(e.key)) ref.append(el('option',{value:e.key,selected:true},tr('moved')));
      wrap.append(line(field('when',when),field('reference',ref)));
      if (['review','recheck'].includes(e.type)) {
        const outcome=choice(['accepted','changes'],e.outcome);
        outcome.onchange=()=>{e.outcome=outcome.value;redraw();};
        wrap.append(line(field('version',el('input',{maxlength:80,value:e.version,oninput:x=>{e.version=x.target.value;}})),field('decision',outcome)));
      }
      if (['fix','recheck'].includes(e.type)) {
        const linked=el('select',{},el('option',{value:''},'—'));
        let i=0;
        for (const other of events.values()) {
          i++;
          if ((e.type==='fix'?other.outcome==='changes':other.type==='fix') && other.id!==e.id)
            linked.append(el('option',{value:other.id,selected:e.related===other.id},i+' · '+tr(other.type)+' '+(other.version??'')));
        }
        linked.onchange=()=>{e.related=linked.value;};
        wrap.append(field('related',linked));
      }
      if (e.type==='defect') {
        const sev=choice(['minor','major','critical'],e.severity);
        sev.onchange=()=>{e.severity=sev.value;};
        wrap.append(field('severity',sev));
      }
      wrap.append(button(tr('remove'),()=>{events.delete(e.id);redraw();},'small quiet'));
      list.append(wrap);
    }
  }
  for (const e of original?.events??[]) if (!stale || e.type!=='defect') events.set(e.id,{...e});
  const type=choice(options,'review');
  form.append(list,line(field('event',type),button(tr('add'),()=>{
    const id=crypto.randomUUID(), kind=type.value;
    events.set(id,{id,type:kind,at:new Date().toISOString(),key:null,
      ...(['review','recheck'].includes(kind)&&{version:'',outcome:'accepted'}),...(kind==='defect'&&{severity:'minor'})});
    redraw();
  },'small')));
  body.append(form);
  redraw();
  (async()=>{
    let offset=0;
    do {
      const page=await get({taskId:task.id,section:'branch',revision,offset});
      for (const item of page.rows) turns.set(item.key,item.name+' · #'+item.number);
      offset=page.next;
    } while (offset!=null && form.isConnected);
    redraw();
  })().catch(err=>form.append(el('p',{},err.message)));
  return ()=>({kind:'assess',taskId:task.id,assessment:{
    familiarity:familiarity.value==='fresh'?'new':familiarity.value, reviewed:reviewed.checked,escalationsKnown:tracked.checked,
    acceptedAt:dateOf(accepted),observedUntil:dateOf(observed),events:[...events.values()]}});
}

export function showComparison({el,button,api,messageText,state,chat,project,limits}) {
  const row=(...items)=>el('div',{class:'task-bar'},items);
  const field=(k,input)=>el('label',{class:'task-field'},tr(k),input);
  const fold=(text,...items)=>el('details',{class:'compare-fold'},el('summary',{},text),items);
  const paragraph=(...items)=>el('p',{},items);
  const details=data=>el('pre',{class:'compare-raw'},code(data));
  const dialog=title=>{
    const d=el('dialog',{class:'turn-dialog task-dialog comparison','aria-label':title});
    const content=el('div',{class:'turn-content',tabindex:0}), status=el('p',{class:'turn-note',role:'status'});
    d.append(el('div',{class:'dialog-head'},el('h2',{},title),button(t('ui.common.close'),()=>d.close(),'small quiet','close')),content,status);
    d.addEventListener('close',()=>d.remove(),{once:true});
    document.body.append(d);
    d.showModal();
    return {d,content,status};
  };
  const {d,content,status}=dialog(tr('title'));
  const picks=new Map(), filters=el('div',{}), output=el('div',{class:'comparison-output'}), changed=paragraph();
  const picker=fold(tr('chats'));
  picker.open=true;
  for (const p of state.projects) {
    const chats=state.chats.filter(c=>c.projectId===p.id && !c.control && !c.removing);
    if (!chats.length) continue;
    picker.append(el('strong',{},p.name));
    for (const c of chats) {
      const box=el('input',{type:'checkbox',checked:chat ? c.id===chat.id : p.id===project.id,onchange:invalidate});
      picks.set(c.id,box);
      picker.append(el('label',{class:'task-check'},box,c.name));
    }
  }
  let jobId, epoch=0, table, controls={}, revision=0;
  const watch=event=>{ if(jobId && (!event.detail || picks.get(event.detail)?.checked)) changed.textContent=tr('stale'); };
  window.addEventListener('comparison-change',watch);
  const cancel=id=>api(base+'jobs/'+id+'/cancel','POST',{}).catch(()=>{});
  function invalidate() {
    epoch++;
    revision++;
    if (jobId) cancel(jobId);
    jobId=null;
    changed.textContent=status.textContent='';
    filters.replaceChildren();
    output.replaceChildren();
    start.disabled=false;
    abort.hidden=true;
  }
  d.addEventListener('close',()=>{ window.removeEventListener('comparison-change',watch);invalidate(); });
  const abort=button(t('ui.common.cancel'),invalidate,'small');
  abort.hidden=true;
  const start=button(tr('prepare'),async()=>{
    invalidate();
    const chats=[...picks].filter(([,box])=>box.checked).map(([id])=>id);
    if (!chats.length) { status.textContent=tr('choose');return; }
    const serial=epoch;
    start.disabled=true;
    abort.hidden=false;
    status.textContent=tr('preparing');
    try {
      const job=await api(base+'prepare','POST',{chats});
      if (epoch!==serial) return cancel(job.jobId);
      jobId=job.jobId;
      while (epoch===serial) {
        const result=await api(base+'jobs/'+jobId);
        if (epoch!==serial) return;
        status.textContent=tr('preparing')+' · '+result.done+' / '+result.total;
        if (result.ready) break;
        await new Promise(resolve=>setTimeout(resolve,140));
      }
      if (epoch!==serial) return;
      picker.open=false;
      start.textContent=t('ui.common.refresh');
      controls={};
      await recalc(true);
    } catch(error) {
      if (epoch===serial) { invalidate();status.textContent=error.message+' '+tr('failed'); }
    } finally {
      if (epoch===serial) { start.disabled=false;abort.hidden=true; }
    }
  },'primary small');
  content.append(paragraph(tr('compareHint')),picker,row(start,abort,button(tr('limits'),limits.open,'small quiet')),changed,filters,output);

  function showFilters(result) {
    const inputs=[];
    for (const k of ['from','until','category','complexity','familiarity','team','model','role','effort','session','decision']) {
      const values=result.choices[k]??[];
      const input=['from','until'].includes(k) ? el('input',{type:'date'}) :
        el('select',{},el('option',{value:''},tr('any')),values.map(v=>el('option',{value:v},
          k==='familiarity'&&v==='new'?tr('fresh'):['category','complexity','model','effort'].includes(k)&&v!=='?'&&v!=='*'?v:value(v))));
      controls[k]=input;
      inputs.push(field(k,input));
    }
    const date=controls.date=el('input',{type:'date',value:result.date});
    const days=controls.days=el('input',{type:'number',min:1,max:365,value:result.days});
    const name=paragraph(table?.version??tr('noRates'));
    const file=el('input',{type:'file',accept:'.json,application/json'});
    const apply=button(tr('apply'),()=>recalc(false),'primary small');
    let read=0;
    file.onchange=async()=>{
      const f=file.files[0], id=++read;
      if (!f) return;
      try {
        if (f.size>262144) throw Error();
        const proposed=JSON.parse(await f.text());
        if (!proposed || !file.isConnected || read!==id) throw Error();
        if (await recalc(false,proposed)) { table=proposed;name.textContent=table.version; }
      } catch { if (file.isConnected) status.textContent=tr('invalidFile'); }
      finally { file.value=''; }
    };
    const clear=button(tr('clear'),async()=>{
      read++;
      if (await recalc(false,null)) {table=null;name.textContent=tr('noRates');}
    },'small');
    filters.replaceChildren(fold(tr('filters'),row(inputs,field('days',days),field('date',date)),
      paragraph(tr('sessionHint')),field('tariff',file),row(name,clear),fold(tr('example'),details(sample)),row(apply)));
  }

  async function recalc(first,proposed=table) {
    const id=++revision;
    const {date,days,...other}=controls;
    const filters=Object.fromEntries(Object.entries(other).filter(([,v])=>v.value).map(([k,v])=>[k,v.value]));
    try {
      const result=await api(base+'calculate','POST',{jobId,filters,table:proposed,date:date?.value??today(),days:Number(days?.value??14)});
      if (id!==revision) return false;
      const ref={jobId,calculationId:result.calculationId};
      const get=async route=>{
        let offset=0;
        const data=[];
        while (offset!=null && id===revision) {
          const res=await api(base+route+'?'+new URLSearchParams({...ref,offset}));
          data.push(...res.rows);
          offset=res.next;
        }
        return data;
      };
      const [tasks,turns,breakdown]=await Promise.all(['tasks','turns','breakdown'].map(get));
      if (id!==revision) return false;
      if (first) showFilters(result);
      render(result,ref,tasks,turns,breakdown);
      status.textContent='';
      return true;
    } catch(error) {
      if (id===revision) status.textContent=error.message+' '+tr(first?'failed':'invalidFile');
      return false;
    }
  }

  async function dialogue(ref,item) {
    const win=dialog(item.name+' · #'+item.number);
    const controller=new AbortController(), {signal}=controller;
    win.d.addEventListener('close',()=>controller.abort());
    const url=(params,route)=>base+(route?'preview':'dialogue')+'?'+new URLSearchParams({...ref,key:item.key,...params});
    const failure=e=>{win.status.textContent=e.message;};
    const section=turnSections({el,button,api,messageText,options:()=>({signal}),url,failure,pageUrl:(_,cursor)=>url({cursor})});
    try {
      const view=await api(url({}),'GET',undefined,{signal});
      if (signal.aborted) return;
      win.content.append(metrics(el,view.header),section(view,false,true,signal));
      if (view.unknown.length) win.content.append(fold(t('ui.turn.unknown'),section(view,true,false,signal)));
    } catch(error) { if (!signal.aborted) failure(error); }
  }

  function render(r,ref,tasks,turns,breakdown) {
    const {summary:s}=r;
    const index=new Map(turns.map(item=>[item.key,item]));
    const branch=new Map(tasks.flatMap(root=>[root,...root.children].map(item=>[root.chatId+'/'+item.id,item.title])));
    const chatLabel=id=>{
      const c=r.chats.find(c=>c.chatId===id);
      return c.project+' / '+c.title;
    };
    const grid=entries=>el('dl',{class:'compare-grid'},entries.map(([k,v])=>
      el('div',{},el('dt',{},k),el('dd',{},v??'—'))));
    const priced=x=>x.amounts.map(a=>a.amount+' '+a.unit).join(' · ')||'—';
    const priceLines=x=>x.lines.filter(l=>l.amount!=null).map(l=>l.amount+' '+l.unit).join(' + ')||'—';
    const fraction=p=>p===null?'—':numeric(p[0])+' ÷ '+p[1]+' = '+formatCount(p[0]/p[1],{maximumFractionDigits:2});
    const pricing=p=>p?p.amount+' '+p.unit+' ÷ '+p.denominator:'—';
    const lazy=(title,create)=>{
      const part=fold(title);
      part.addEventListener('toggle',()=>{if (part.open && part.childElementCount===1) part.append(create());});
      return part;
    };
    const list=(items,create)=>{
      const box=el('div',{class:'compare-list'});
      let offset=0;
      const more=button(tr('more'),append,'small');
      function append() {
        const page=items.slice(offset,offset+30);
        offset+=page.length;
        more.remove();
        box.append(...page.map(create));
        if (offset<items.length) box.append(more);
      }
      append();
      return box;
    };
    const coverage=stats=>grid([
      [tr('measured'),stats.measured+' / '+stats.turns],[tr('timed'),stats.timed+' / '+stats.turns],
      [tr('total'),numeric(stats.tokens)],[t('ui.tokens.input'),numeric(stats.input)],
      [t('ui.tokens.cached'),numeric(stats.cached)+' · '+stats.cacheKnown+'/'+stats.turns+
        (stats.cacheFragments?' · '+tr('fragments')+' '+stats.cacheFragments:'')],
      [t('ui.tokens.output'),numeric(stats.output)],
      [t('ui.tokens.reasoning'),numeric(stats.reasoning)+' · '+stats.reasoningKnown+'/'+stats.turns],
      [tr('duration'),seconds(stats.duration)],[tr('span'),seconds(stats.span)],
      [tr('mixedTurns'),stats.mixed],[tr('auto'),stats.automatic],[tr('repeats'),stats.repeats],
      [tr('partial'),stats.incomplete],[tr('fragments'),stats.fragments],[tr('missing'),stats.unavailable],
      ...['historical','selected','cost'].map(k=>[tr(k==='selected'?'estimate':k),priced(stats[k])+' · '+stats[k].known+'/'+stats.turns]),
      ...(stats.overflow.length?[[tr('overflow'),stats.overflow.join(', ')]]:[])]);
    const turn=item=>{
      const {info:i,axes:a,metrics:m}=item;
      const reasons=[...new Set([...item.historical.reasons,...item.selected.reasons])].map(tr);
      return lazy(item.name+' · #'+item.number+' · '+value(a.model)+' · '+numeric(m.usage?.total)+(item.link?.mixed?' · '+tr('mixed'):''),
        ()=>el('div',{},grid([[tr('turnDate'),formatDateTime(m.finished)],[tr('session'),value(item.mode)],
          [tr('role'),value(a.role)],[tr('stage'),value(a.stage)],[tr('effort'),value(a.effort)],
          [tr('settings'),item.labels?.join(', ')||'—'],[tr('source'),value(i.execution)],
          [tr('historical'),priceLines(item.historical)],[tr('estimate'),priceLines(item.selected)],
          [tr('write'),numeric(i.total?.write??(i.full&&i.calls.every(c=>c.sample.write!=null)?i.calls.reduce((n,c)=>n+c.sample.write,0):null))],
          [tr('compactions'),i.legacy?'—':i.compactions.length],[tr('reason'),reasons.join(' · ')||'—']]),
          (item.link?[item.link.main,...item.link.others]:[]).map(l=>paragraph(branch.get(item.ref.chatId+'/'+l.taskId),' · ',l.method)),
          fold(tr('facts'),details(item)),
          item.available?button(tr('dialogue'),()=>dialogue(ref,item),'small compare-dialogue'):paragraph(tr('missing'))));
    };
    const turnList=keys=>list(keys.map(k=>index.get(k)).filter(Boolean),turn);
    const task=item=>lazy(item.title+' · '+tr(item.decision)+' · '+numeric(item.stats.tokens),
      ()=>el('div',{},paragraph(chatLabel(item.chatId),' · ',tr(item.team==='?'?'unknown':item.team),' · ',item.category,' · ',item.complexity),
        coverage(item.stats),paragraph(tr(item.assessment?.acceptedAt && !item.assessment.stale?'acceptedAt':'recorded'),' · ',item.quality.since||'—'),
        (item.assessment?.events??[]).filter(e=>e.moved).map(e=>paragraph(tr('moved'),' · ',tr(e.type),' · ',formatDateTime(e.at))),
        fold(tr('owner'),details({assessment:item.assessment,quality:item.quality,children:item.children})),turnList(item.keys)));
    const groupStats=g=>el('div',{},coverage(g.stats),
      paragraph(tr('formula')),grid([[tr('per'),fraction(g.perAccepted.tokens)],
        [tr('historical'),pricing(g.perAccepted.historical)],[tr('estimate'),pricing(g.perAccepted.selected)],
        [tr('cost'),pricing(g.perAccepted.cost)],[tr('notClosed'),g.open],[tr('cancelled'),g.cancelled],
        [tr('changes'),g.changes],[tr('unrated'),g.unrated],[tr('reviews'),g.cycles+' / '+g.pending],
        [tr('knownReviews'),g.reviewed+' / '+g.tasks],[tr('defects'),ratio(g.defects)],[tr('without'),ratio(g.withoutEscalation)]]),
      paragraph(tr('median')),grid(Object.entries(g.distributions).map(([k,x])=>{
        const fmt=k==='tokens'?numeric:seconds;
        return [tr(k==='tokens'?'total':k),x.n?fmt(x.median)+' · '+fmt(x.min)+'–'+fmt(x.max)+' ('+x.n+')':'—'];
      })));
    const groupRows=[{title:tr('basis'),group:s.all,items:tasks.filter(x=>x.include)},
      ...s.composition.map(g=>({title:value(g.team),group:g.group,items:tasks.filter(x=>x.include&&x.team===g.team)})),
      {title:tr('filtered'),group:s.filtered,items:tasks.filter(x=>x.visible)}];
    function openGroup(g) {
      const sub=dialog(g.title);
      sub.content.append(groupStats(g.group),list(g.items,task));
    }
    const tableView=el('div',{class:'compare-table'},el('table',{},
      el('thead',{},el('tr',{},[tr('group'),t('ui.tasks.title'),tr('accepted'),tr('measured'),tr('total'),tr('per'),tr('estimate')].map(k=>el('th',{},k)))),
      el('tbody',{},groupRows.map(item=>{
        const g=item.group;
        return el('tr',{},[item.title,g.tasks,g.accepted,g.stats.measured+' / '+g.stats.turns,numeric(g.stats.tokens),
          g.perAccepted.tokens?formatCount(g.stats.tokens/g.accepted,{maximumFractionDigits:2}):'—',
          priced(g.stats.selected)+(g.stats.selected.known<g.stats.turns?' *':'')].map(cell=>
          el('td',{},button(cell,()=>openGroup(item),'quiet small'))));
      }))));
    const save=button(tr('save'),()=>{
      const sub=dialog(tr('confirm'));
      const submit=button(tr('save'),async()=>{
        submit.disabled=true;
        try {
          const result=await api(base+'save','POST',{...ref,hash:r.hash});
          sub.status.textContent=result.file;
        } catch(error) { submit.disabled=false;sub.status.textContent=error.message; }
      },'primary');
      sub.content.append(paragraph(tr('privacy')),paragraph(r.taskCount+' · '+r.turnCount+' · '+r.bytes+' B'),
        paragraph(r.hash),details(r.filters),submit);
    },'small');
    const subset=(key,part)=>lazy(tr(key)+' · '+part.keys.length,()=>el('div',{},coverage(part.stats),turnList(part.keys)));
    output.replaceChildren(row(el('strong',{},tr('snapshot'),' · ',formatDateTime(r.at)),r.tariffHash ? tr('date')+' · '+r.date : tr('noRates'),save),
      paragraph(tr('intro')),tableView,paragraph('* ',tr('partial'),' · ',tr('units')),
      fold(tr('details'),groupStats(s.all)),fold(tr('matched'),coverage(s.contribution)),
      lazy(tr('slice'),()=>list(breakdown,g=>lazy(tr(g.axis)+' · '+(g.axis==='agent'?index.get(g.keys[0])?.name:value(g.value))+' · '+numeric(g.stats.tokens),
        ()=>el('div',{},coverage(g.stats),turnList(g.keys))))),
      lazy(tr('included'),()=>list(tasks.filter(x=>x.visible),task)),
      lazy(tr('excluded'),()=>list(tasks.filter(x=>!x.visible),task)),
      subset('analysis',s.analysis),subset('unassigned',s.unassigned),
      lazy(tr('refused')+' · '+s.refused.length,()=>turnList(s.refused)),
      fold(tr('source'),details({chats:r.chats,filters:r.filters,days:r.days,tariffHash:r.tariffHash})));
  }
}
