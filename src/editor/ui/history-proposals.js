import { t, formatCount, formatDateTime } from './i18n.js';
import { details } from './turn-selection.js';

const strings = {
  title: 'ui.proposals.title',
  pick: 'ui.proposals.pick',
  intro: 'ui.proposals.intro',
  owner: 'ui.proposals.owner',
  answers: 'ui.proposals.answers',
  team: 'ui.proposals.team',
  from: 'ui.proposals.from',
  to: 'ui.proposals.to',
  range: 'ui.proposals.range',
  loading: 'ui.proposals.loading',
  count: 'ui.proposals.count',
  prepare: 'ui.proposals.prepare',
  clear: 'ui.proposals.clear',
  files: 'ui.proposals.files',
  source: 'ui.proposals.source',
  answer: 'ui.proposals.answer',
  use: 'ui.proposals.use',
  compare: 'ui.proposals.compare',
  back: 'ui.proposals.back',
  save: 'ui.proposals.save',
  copy: 'ui.proposals.copy',
  copied: 'ui.proposals.copied',
  warning: 'ui.proposals.warning',
  exact: 'ui.proposals.exact',
  size: 'ui.proposals.size',
  omissions: 'ui.proposals.omissions',
  instruction: 'ui.proposals.instruction',
  analysis: 'ui.proposals.analysis',
  analyse: 'ui.proposals.analyse',
  outside: 'ui.proposals.outside',
  missing: 'ui.proposals.missing',
  keep: 'ui.proposals.keep',
  accept: 'ui.proposals.accept',
  rename: 'ui.proposals.rename',
  create: 'ui.proposals.create',
  destination: 'ui.proposals.destination',
  detach: 'ui.proposals.detach',
  transfer: 'ui.proposals.transfer',
  prior: 'ui.proposals.prior',
  replace: 'ui.proposals.replace',
  disputed: 'ui.proposals.disputed',
  excluded: 'ui.proposals.excluded',
  unknown: 'ui.proposals.unknown',
  suggested: 'ui.proposals.suggested',
  move: 'ui.proposals.move',
  change: 'ui.proposals.change',
  label: 'ui.proposals.label',
  noChanges: 'ui.proposals.noChanges',
  summary: 'ui.proposals.summary',
  apply: 'ui.proposals.apply',
  done: 'ui.proposals.done',
  stale: 'ui.proposals.stale',
  required: 'ui.proposals.required',
  overflow: 'ui.proposals.overflow',
  beforeAfter: 'ui.proposals.beforeAfter',
  unmeasured: 'ui.proposals.unmeasured',
  page: 'ui.proposals.page',
  next: 'ui.proposals.next',
  previous: 'ui.proposals.previous',
  applying: 'ui.proposals.applying',
  reason: 'ui.proposals.reason',
  example: 'ui.proposals.example',
};
const tr = (k,args) => t(strings[k],args);
const required = () => { throw Error(tr('required')); };
const total = s => s?.overflow ? tr('overflow') : s?.total == null ? tr('missing') : formatCount(s.total);
const methods = { marker:'ui.marker.marked',choice:'ui.marker.choice', manual:'ui.marker.manual',
  inherited:'ui.marker.inherited',message:'ui.teamFlow.message' };
const wait = () => new Promise(r => setTimeout(r,110));
async function read(file,max) {
  if (!file) required();
  if (file.size > max) throw Error(t('errors.proposals.large'));
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (let i=0;i<bytes.length;i+=8192) text += String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(text);
}
function contents(source) {
  return new TextDecoder().decode(Uint8Array.from(atob(source),c => c.charCodeAt(0)));
}

export function showProposals({el,button,api,chat,watchTasks}) {
  const url = '/api/chats/'+encodeURIComponent(chat.id)+'/history-proposals/';
  const post = (route,body) => api(url+route,'POST',body);
  const opener = document.activeElement;
  const dialog = el('dialog',{class:'turn-dialog task-dialog history-dialog','aria-label':tr('title')});
  const content = el('div',{class:'turn-content',tabindex:0}), note = el('p',{class:'turn-note',role:'status'});
  const footer = el('div',{class:'dialog-footer'}), heading = el('p',{},chat.name);
  const bar = (...children) => el('div',{class:'task-bar'},children);
  const field = (s,node) => el('label',{class:'task-field'},s,node);
  const text = (v,cls='') => el('p',{class:cls},v);
  const more = (s,...nodes) => el('details',{class:'task-expand'},el('summary',{},s),nodes);
  const stats = s => !s || s.overflow ? text(total(s)) : details(el,s);
  const choose = (values,current) => el('select',{},values.map(([value,title]) => el('option',{value,selected:value===current},title)));
  const check = (s,checked,fn) => el('label',{class:'task-check'},el('input',{type:'checkbox',checked,onchange:e=>fn(e.target.checked)}),s);
  const action = (s,fn,style='small') => button(s,()=>run(fn),style);
  const btn = (key,fn,style) => action(tr(key),fn,style);
  const pages = new Map(), chosen = new Map(), analysis = new Map();
  const options = {owner:true,answers:true,team:true};
  let busy=false, stop=false, pending, revision, team, prepared, source, answer, stale=false;
  const cancel = button(t('ui.common.cancel'),() => { stop=true; if (pending) post('jobs/'+pending+'/cancel',{}).catch(()=>{}); },'small quiet');
  cancel.hidden=true;
  dialog.append(el('div',{class:'dialog-head'},el('div',{},el('h2',{},tr('title')),heading),
    cancel,button(t('ui.common.close'),()=>dialog.close(),'small quiet','close')),content,note,footer);
  document.body.append(dialog);
  dialog.addEventListener('close',()=>{ if (pending) cancel.click();dialog.remove();opener?.focus(); },{once:true});
  dialog.showModal();
  watchTasks(dialog,chat.id,r=>{
    if (revision != null && r != null && r !== revision) { stale=true;note.textContent=tr('stale'); }
  });
  function screen(s,body,controls) {
    heading.textContent=chat.name+' · '+s;
    content.replaceChildren(...body); footer.replaceChildren(...controls);
    content.scrollTop=0;
    note.textContent=stale ? tr('stale') : '';
  }
  async function run(fn) {
    if (busy) return;
    busy=true;stop=false;
    content.inert=footer.inert=true;
    note.textContent='';
    try { await fn(); }
    catch (e) { note.textContent=stop ? '' : e.message; }
    finally {
      content.inert=footer.inert=busy=false;
      cancel.hidden=true;pending=null;
      if (!dialog.contains(document.activeElement)) content.focus();
    }
  }
  async function job(route,body) {
    cancel.hidden=false;
    pending=(await post(route,body)).jobId;
    let result;
    for (;;) {
      if (!dialog.open || stop) {
        await post('jobs/'+pending+'/cancel',{}).catch(()=>{});
        throw Error('');
      }
      result=await api(url+'jobs/'+pending);
      if (result.state==='ready') break;
      note.textContent=tr('loading',{done:result.done,total:result.total});
      await wait();
    }
    while (result.next != null) {
      const next=await api(url+'jobs/'+pending+'?offset='+result.next);
      result.rows.push(...next.rows);result.next=next.next;
    }
    if (route==='dialogue') await post('jobs/'+pending+'/cancel',{}).catch(()=>{});
    pending=null;cancel.hidden=true;note.textContent='';
    return result;
  }
  function picker(target,exclude=new Set()) {
    const box=el('div',{class:'history-picker'}), count=el('strong',{role:'status'});
    const areas=[];
    const refresh=()=>{count.textContent=tr('count',{count:target.size});for(const draw of areas)draw();};
    box.append(bar(count,btn('clear',()=>{target.clear();refresh();},'quiet small')));
    for (const a of chat.agents) {
      const page=pages.get(a.id);
      if (!page?.total) continue;
      const rows=el('div',{}), number=value=>el('input',{type:'number',min:1,max:page.total,value});
      const from=number(Math.max(1,page.total-19)),to=number(page.total);
      let offset=0;
      const load=async n=>{
        while(page.next && page.rows.at(-1).number>n){
          const p=await fetchPage(a,page.next);
          page.rows.push(...p.rows);page.next=p.next;
        }
      };
      const range=btn('range',async()=>{
        const lo=from.valueAsNumber,hi=to.valueAsNumber;
        if(!from.checkValidity()||!to.checkValidity()||!(hi>=lo)||hi-lo>=200) required();
        await load(lo);
        const items=page.rows.filter(r=>r.number>=lo && r.number<=hi && !exclude.has(r.key));
        if(new Set([...target.keys(),...items.map(r=>r.key)]).size>200) required();
        for(const r of items) target.set(r.key,{number:r.number,key:r.key});
        offset=Math.floor((page.total-hi)/20)*20;refresh();
      });
      const draw=()=>{
        rows.replaceChildren();
        for (const r of page.rows.slice(offset,offset+20)) {
          if (exclude.has(r.key)) continue;
          const title=['#'+r.number,formatDateTime(r.at),r.title,r.marker && tr('label')+' · '+r.marker,
            !r.measured && tr('unmeasured'),r.incomplete && t('ui.turn.incomplete')].filter(Boolean).join('  ·  ');
          rows.append(check(title,target.has(r.key),yes=>{
            if (yes && target.size<200) target.set(r.key,{number:r.number,key:r.key});
            else if (!yes) target.delete(r.key);
            else note.textContent=tr('required');
            count.textContent=tr('count',{count:target.size});
            if(yes && !target.has(r.key)) draw();
          }));
        }
        rows.append(bar(offset>0&&btn('previous',()=>{offset-=20;draw();}),
          tr('page',{n:1+offset/20,total:Math.ceil(page.total/20)}),
          offset+20<page.total&&btn('next',async()=>{await load(page.total-offset-39);offset+=20;draw();})));
      };
      areas.push(draw);
      const panel=more(a.name+' · '+page.total,bar(field(tr('from'),from),field(tr('to'),to),range),rows);
      panel.open=areas.length===1;
      box.append(panel);
    }
    refresh();
    return box;
  }
  async function fetchPage(a,before) {
    const p=await api(url+'turns?'+new URLSearchParams({agentId:a.id,...(before && {before})}));
    if ((revision!=null&&p.revision!==revision)||(team&&team!==p.team)) throw Error(tr('stale'));
    team=p.team;revision=p.revision;return p;
  }
  async function loadPages() {
    team=null;pages.clear();
    for(const a of chat.agents) pages.set(a.id,await fetchPage(a));
  }
  async function select() {
    stale=false;revision=null;prepared=null;source=null;
    screen(tr('pick'),[text(tr('intro'))],[btn('files',files)]);
    await loadPages();
    screen(tr('pick'),[text(tr('intro')),bar(Object.keys(options).map(k=>check(tr(k),options[k],v=>{options[k]=v;}))),picker(chosen)],
      [btn('files',files,'quiet'),btn('prepare',async()=>{
        if(!chosen.size) required();
        prepared=await job('prepare',{options,picks:[...chosen.values()],team,revision});
        source=prepared.source;
        inspect();
      },'primary')]);
  }
  function inspect() {
    const {rows,batch,jobId,size,messages}=prepared;
    const exact=contents(prepared.source), file=JSON.parse(exact);
    const instruction=tr('instruction')+'\n'+JSON.stringify({version:1,batch,groups:[{title:tr('example'),
      turns:['t1'],reason:tr('reason'),uncertain:[],children:[]}],unassigned:file.turns.slice(1).map(x=>x.id)},null,2);
    const output=el('pre',{}), pager=bar(), path=text('');
    const chunks=exact.match(/[\s\S]{1,6000}/gu);
    function show(n){
      output.textContent=chunks[n];output.scrollTop=0;
      pager.replaceChildren(...[n>0&&btn('previous',()=>show(n-1)),
        tr('page',{n:n+1,total:chunks.length}),n+1<chunks.length&&btn('next',()=>show(n+1))].filter(Boolean));
    }
    show(0);
    screen(tr('exact'),[el('strong',{},tr('size',{turns:rows.length,messages,bytes:formatCount(size)})),
      text(tr('warning'),'history-warning'),text(tr('omissions')),
      more(tr('pick'),rows.map((r,i)=>text([r.id,file.turns[i].agent,r.agent,'#'+file.turns[i].number,
        ...r.links.map((l,k)=>file.turns[i].tasks[k]+' · '+l.title)].join(' · ')))),
      pager,output,path,more(tr('copy'),el('pre',{},instruction))],
      [btn('back',select),btn('copy',async()=>{await navigator.clipboard.writeText(instruction);note.textContent=tr('copied');}),
        btn('save',async()=>{note.textContent=tr('applying');path.textContent=(await post('save',{jobId,batch})).file;note.textContent='';path.scrollIntoView({block:'nearest'});},'primary'),btn('files',files)]);
  }
  function files() {
    const input=()=>el('input',{type:'file',accept:'application/json,.json'});
    const a=input(),b=input();
    screen(tr('files'),[source&&prepared?text(tr('use')):text(tr('source')),
      field(tr('source'),a),field(tr('answer'),b),text(tr('outside'))],[btn('back',prepared?inspect:select),
      btn('compare',async()=>{
        if(a.files.length){source=await read(a.files[0],384*1024);prepared=null;}
        if(b.files.length)answer=await read(b.files[0],128*1024);
        if(!answer||!source)required();
        const result=await job('compare',{source,answer});
        stale=false;revision=result.revision;analysis.clear();
        await loadPages();
        compare(result);
      },'primary')]);
  }
  function compare(c) {
    const {groups,rows,compareId}=c;
    const task=id=>c.tasks.find(x=>x.id===id), names=id=>task(id)?.title+' · '+id.slice(0,6);
    const states=new Map(), turnRows=new Map(), list=el('div',{class:'history-rows'});
    const panels=[];
    function reset() {
      for(const item of turnRows.values()) {item.confirm=false;item.draw();}
    }
    for (const [i,g] of groups.entries()) {
      const state={accept:false,title:g.title,taskId:g.prior?.taskId||'',detach:false,transfer:false};
      states.set(g.groupKey,state);
      const title=el('input',{value:g.title,maxlength:160,type:'text',disabled:!!state.taskId});
      const dest=choose([['',tr('create')],...c.tasks.filter(x=>!x.closed||x.id===state.taskId).map(x=>[x.id,names(x.id)+(x.closed?' · '+t('ui.tasks.closed'):'')])],state.taskId);
      dest.onchange=()=>{state.taskId=dest.value;title.disabled=!!state.taskId;reset();};
      title.oninput=()=>{state.title=title.value;reset();};
      const box=el('section',{class:'history-group'+(g.parent?' history-child':'')},
        bar(el('strong',{},(i+1)+' · '+g.title),check(tr('accept'),false,v=>{state.accept=v;reset();})),
        text(g.reason),text(g.turns.join(', ')),
        bar(field(tr('rename'),title),field(tr('destination'),dest)),
        g.parent && check(tr('detach'),false,v=>{state.detach=v;reset();}),
        g.prior && text(tr('prior')+' · '+names(g.prior.taskId)+' · '+g.prior.turns.join(', ')),
        g.prior && check(tr('transfer'),false,v=>{state.transfer=v;reset();}));
      panels.push(box);
    }
    const original=JSON.parse(contents(source));
    const locations=groups.map((g,i)=>[g.groupKey,(i+1)+' · '+g.title]);
    for (const r of rows) {
      const suggested=groups.find(g=>g.turns.includes(r.id));
      const item={target:suggested?.groupKey ?? '',confirm:false};
      turnRows.set(r.id,item);
      const flags=[r.excluded&&tr('excluded'),r.uncertain&&tr('disputed'),r.mixed&&t('ui.tasks.mixed'),
        r.approximate&&t('ui.turn.approximate'),r.incomplete&&t('ui.turn.incomplete'),r.unknown&&tr('unknown'),
        r.marker&&tr('label')+' · '+r.marker].filter(Boolean);
      const choice=choose([['',tr('keep')],...locations],item.target), decision=bar();
      choice.onchange=()=>{item.target=choice.value;item.confirm=false;item.draw();};
      const old = r.links.map(l=>l.title+' ('+t(methods[l.method])+')').join(', ')||t('ui.tasks.none');
      item.draw=()=>{
        const s=states.get(item.target);
        const dest=s?.accept?(s.taskId?names(s.taskId):s.title):tr('keep');
        decision.replaceChildren(text(old+' → '+dest));
        const g=groups.find(g=>g.groupKey===item.target);
        if(s?.accept&&(r.uncertain||r.excluded||s.transfer||r.links.length&&r.links[0].taskId!==s.taskId||
            g.prior?.turns.includes(r.id)&&r.links[0]?.taskId!==s.taskId))
          decision.append(check(tr('replace'),item.confirm,v=>{item.confirm=v;}));
      };
      item.draw();
      const log=el('div',{});
      const open=async offset=>{
        const result=await job('dialogue',{compareId,id:r.id,offset});
        log.replaceChildren(...result.events.map(e=>el('p',{},el('strong',{},[e.source||e.channel||e.type,e.link].filter(Boolean).join(' · ')),
          e.text&&el('pre',{},e.text),e.name&&text(e.name))));
        if(offset)log.append(btn('previous',()=>open(offset-100)));
        if(result.next!=null)log.append(btn('next',()=>open(result.next)));
      };
      const raw=original.turns.find(x=>x.id===r.id);
      list.append(el('div',{class:'task-entry',id:'proposal-'+r.id,tabindex:-1},
        bar(el('strong',{},[r.id,r.agent,'#'+r.number].join(' · ')),el('time',{},formatDateTime(r.metrics.finished)),
          t('ui.tokens.total')+' · '+total(r.metrics.usage)),
        flags.length>0&&text(flags.join(' · '),'history-warning'),
        suggested?text(tr('suggested')+' · '+suggested.title+' · '+suggested.reason):text(tr('keep')),
        suggested&&field(tr('move'),choice),decision,
        more(t('ui.tasks.dialogue'),el('pre',{},[...raw.owner.map(o=>o.text),raw.lastAnswer?.text].filter(Boolean).join('\n')),
          action(t('ui.tasks.dialogue'),()=>open(0)),log)));
    }
    const jump=choose(rows.map(r=>[r.id,r.id+' · '+r.agent+' #'+r.number]),rows[0]?.id);
    const focus=id=>{const node=list.querySelector('#proposal-'+id);node?.focus();node?.scrollIntoView({block:'center'});};
    jump.onchange=()=>focus(jump.value);
    const controls=[btn('files',files),btn('change',async()=>{
      const decisions=[];
      for(const [groupKey,s] of states) if(s.accept){
        const turns=[...turnRows].filter(([,v])=>v.target===groupKey).map(([k])=>k);
        for(const id of turns) {
          const item=turnRows.get(id),r=rows.find(x=>x.id===id);
          if(!item.confirm && (r.uncertain||r.excluded||s.transfer||r.links.length&&r.links[0].taskId!==s.taskId)){
            focus(id);required();
          }
        }
        decisions.push({groupKey,turns,confirm:turns.filter(id=>turnRows.get(id).confirm),detach:s.detach,transfer:s.transfer,
          ...(s.taskId?{taskId:s.taskId}:{title:s.title})});
      }
      if(!decisions.length)required();
      const p=await job('preview',{compareId,revision,decisions,analysis:[...analysis.values()]});
      confirm(p,render);
    },'primary')];
    const body=[text(tr('noChanges'),'history-warning'),more(t('ui.tokens.total')+' · '+total(c.summary),stats(c.summary)),
      more(tr('analysis')+' · '+tr('missing'),text(tr('outside')),picker(analysis,new Set(original.turns.map(r=>r.key)))),
      ...panels,bar(field(t('ui.tasks.dialogue'),jump),btn('next',()=>focus(jump.value))),list];
    function render(){screen(tr('compare'),body,controls);}
    render();
  }
  function confirm(p,back) {
    const operationId=crypto.randomUUID();
    screen(tr('change'),[el('strong',{},tr('summary',{created:p.created,moves:p.moves.length,skipped:p.skipped})),
      more(t('ui.tokens.total')+' · '+total(p.summary),stats(p.summary)),
      more(tr('analysis')+' · '+total(p.analysis?.summary),stats(p.analysis?.summary)),
      ...p.moves.map(x=>text([x.id,x.agent,'#'+x.number,x.from||t('ui.tasks.none')].join(' · ')+' → '+x.to)),
      text(tr('beforeAfter')), ...p.totals.map(s=>more(s.title+' · '+total(s.before)+' → '+total(s.after),stats(s.before),stats(s.after)))],
      [btn('back',back),btn('apply',async()=>{
        note.textContent=tr('applying');
        const r=await post('commit',{previewId:p.previewId,revision:p.revision,operationId});
        revision=r.revision;stale=false;
        screen(tr('title'),[text(tr('done'))],[action(t('ui.common.close'),()=>dialog.close(),'primary')]);
      },'primary')]);
  }
  run(select);
}
