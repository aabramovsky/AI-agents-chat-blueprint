import { t, formatDateTime, formatCount } from './i18n.js';

const labels = {
  title:'ui.retained.title',
  readOnly:'ui.retained.readOnly',
  search:'ui.retained.search',
  list:'ui.retained.list',
  refresh:'ui.retained.refresh',
  loading:'ui.retained.loading',
  empty:'ui.retained.empty',
  emptyProject:'ui.retained.emptyProject',
  removed:'ui.retained.removed',
  former:'ui.retained.former',
  retired:'ui.retained.retired',
  coordinator:'ui.retained.coordinator',
  participant:'ui.retained.participant',
  unknown:'ui.retained.unknown',
  all:'ui.retained.all',
  ambiguous:'ui.retained.ambiguous',
  conversation:'ui.retained.conversation',
  legacy:'ui.retained.legacy',
  legacyNotice:'ui.retained.legacyNotice',
  invalid:'ui.retained.invalid',
  tasks:'ui.retained.tasks',
  issues:'ui.retained.issues',
  session:'ui.retained.session',
  kept:'ui.retained.kept',
  confirmed:'ui.retained.confirmed',
  unconfirmed:'ui.retained.unconfirmed',
  ok:'ui.retained.ok',
  partial:'ui.retained.partial',
  unavailable:'ui.retained.unavailable',
  external:'ui.retained.external',
  available:'ui.retained.available',
  blank:'ui.retained.blank',
  events:'ui.retained.events',
  turns:'ui.retained.turns',
  measured:'ui.retained.measured',
  tokens:'ui.retained.tokens',
  more:'ui.retained.more',
  previous:'ui.retained.previous',
  owner:'ui.retained.owner',
  system:'ui.retained.system',
  hidden:'ui.retained.hidden',
  copy:'ui.retained.copy',
  contents:'ui.retained.contents',
  privacy:'ui.retained.privacy',
  files:'ui.retained.files',
  bytes:'ui.retained.bytes',
  save:'ui.retained.save',
  cancelled:'ui.retained.cancelled',
  saving:'ui.retained.saving',
  saved:'ui.retained.saved',
  failed:'ui.retained.failed',
  uncertain:'ui.retained.uncertain',
  flush:'ui.retained.flush',
  turn:'ui.retained.turn',
  start:'ui.retained.start',
  end:'ui.retained.end',
  incompleteInput:'ui.retained.incompleteInput',
  input:'ui.retained.input',
  tool:'ui.retained.tool',
  approval:'ui.retained.approval',
  notice:'ui.retained.notice',
  status:'ui.retained.status',
  event:'ui.retained.event',
  chat:'ui.retained.chat',
  shared:'ui.retained.shared',
  output:'ui.retained.output',
  noDate:'ui.retained.noDate',
  taskAt:'ui.retained.taskAt',
  copyOnly:'ui.retained.copyOnly',
};
const tr = key => t(labels[key] || labels.unknown);
const at = value => value && Number.isFinite(Date.parse(value)) ? formatDateTime(value) : tr('noDate');
const sep = (...parts) => parts.filter(Boolean).join(' · ');
const wait = () => new Promise(resolve=>setTimeout(resolve,160));

export function showRetained({el,button,api}) {
  const dialog = el('dialog',{class:'turn-dialog task-dialog past-dialog','aria-label':tr('title')});
  const toolbar = el('div',{class:'past-tools'});
  const content = el('div',{class:'turn-content past-content',tabindex:0});
  const status = el('div',{class:'past-status',role:'status'});
  const name = el('h2',{},tr('title'));
  const call=(op,data={})=>api('/api/retained/'+op,'POST',data);
  const close=button(t('ui.common.close'),()=>dialog.close(),'small quiet','close');
  dialog.append(el('div',{class:'dialog-head'},el('div',{},name,el('small',{},tr('readOnly'))),close),
    toolbar,content,status);
  let list, current, version=0, filter='';
  const line=(...kids)=>el('div',{class:'past-line'},...kids);
  const small=s=>el('small',{},s);
  const warn=s=>el('div',{class:'past-warning'},s);
  const title=(s,info)=>el('div',{class:'past-name'},el('strong',{},s),small(info));
  const btn=(label,action,style='small quiet')=>button(label,()=>run(action),style);
  function run(fn) {
    const v=version;
    Promise.resolve().then(fn).catch(()=>{
      if (dialog.open && version===v) retryList();
    });
  }
  function retryList() {
    status.textContent=tr('failed');
    toolbar.replaceChildren(btn(tr('refresh'),()=>showList(true)));
  }
  function release() {
    version++;
    if (current) void call('close',current).catch(()=>{});
    current=null;
  }
  function forget() {
    if (list) void call('release',{list:list.id}).catch(()=>{});
    list=null;
  }
  dialog.onclose=()=>{ release(); forget(); dialog.remove(); };
  document.body.append(dialog);
  dialog.showModal();
  const search=el('input',{type:'search',placeholder:tr('search'),'aria-label':tr('search')});
  function showList(refresh=false) {
    release();
    if (refresh) forget();
    name.textContent=tr('title');
    toolbar.replaceChildren(search,btn(tr('refresh'),()=>showList(true)));
    search.value=filter;
    search.focus();
    content.replaceChildren();
    const v=version;
    if (list) return draw();
    status.textContent=tr('loading');
    call('list').then(data=>{
      if (v!==version) return call('release',{list:data.id});
      list=data;
      draw();
    }).catch(()=>{ if (v===version) status.textContent=tr('failed'); });
  }
  search.oninput=()=>{filter=search.value;draw();};
  function draw() {
    if (!list) return;
    const query=filter.trim().toLocaleLowerCase();
    content.replaceChildren();
    status.textContent=list.issues ? sep(tr('issues'),formatCount(list.issues)) : '';
    let group;
    for (const row of list.rows) {
      const {project:p,chat:c,legacy,members=[]}=row;
      const tags=[p.name,p.id,c?.name,c?.id,legacy,...members.flatMap(a=>[a.name,a.id])];
      if (query && !tags.some(s=>s?.toLocaleLowerCase().includes(query))) continue;
      if (group!==p.id || legacy) {
        content.append(line(title(p.name,sep(p.id,p.removed && tr('removed'),p.removed && at(p.removedAt)))));
        group=p.id;
      }
      if (row.empty) { content.append(small(tr('emptyProject'))); continue; }
      const card=el('section',{class:'past-card'});
      const go=member=>open(row,member);
      card.append(line(title(c.name,sep(c.id,c.removed && tr('removed'),c.removed && at(c.removedAt))),
        legacy ? btn(tr('legacy'),()=>go(),'small') : c.removed ? btn(tr('all'),()=>go(),'small') : null));
      if (legacy) card.append(small(legacy));
      if (row.ambiguous?.length) card.append(warn(sep(tr('ambiguous'),row.ambiguous.join(', '))));
      for (const a of members) card.append(line(btn(a.name,()=>go(a.id)),
        small(sep(a.id,tr(a.former?'former':'retired'),at(a.removedAt || c.removedAt)))));
      content.append(card);
    }
    if (!content.childElementCount) content.append(small(tr('empty')));
    content.scrollTop=0;
  }

  function summary(tab) {
    const a=tab.info;
    if (!a) return tab.invalid ? warn(tr('invalid')) : small(tr(tab.kind));
    const s=a.summary;
    const block=el('section',{class:'past-card'},title(a.name,sep(a.id,
      tr(a.coordinator==null?'unknown':a.coordinator?'coordinator':'participant'),a.provider,a.model)),
      small(sep(tr(a.former?'former':'retired'),a.removedAt && at(a.removedAt),tr('session'),tr(a.cleanup))));
    if (a.legacy) block.append(warn(tr('legacyNotice')));
    block.append(line(el('b',{},tr(a.status==='empty'?'blank':a.status)),
      small(sep(a.expected && tr('events')+' '+a.last+' / '+a.expected,
        s && tr('turns')+' '+s.turns,s && tr('measured')+' '+s.measured,
        s?.measured && tr('tokens')+' '+formatCount(s.input+s.output)))));
    if (a.tasks?.length) block.append(el('details',{},el('summary',{},tr('tasks')+' · '+a.tasks.length),
      a.tasks.map(x=>el('p',{},sep('№ '+x.turn,x.title,x.role,x.stage)))));
    return block;
  }

  async function image(f,node) {
    const res=await fetch('/api/retained/preview',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...current,file:f.key})});
    if (!res.ok) throw Error();
    const reader=new FileReader();
    reader.onload=()=>{ if (node.isConnected) node.replaceChildren(el('img',{src:reader.result,alt:f.name})); };
    reader.readAsDataURL(await res.blob());
  }
  function file(f) {
    const node=line(small(sep(f.name,tr(f.status),Number.isInteger(f.size) && formatCount(f.size)+' '+tr('bytes'))));
    if (f.image) node.append(btn(f.name,()=>image(f,node)));
    return node;
  }
  function event(r,tab) {
    if (tab.kind==='legacy') return el('pre',{},r.text);
    const actor=r.from ? r.from+' → '+r.to.join(', ') : r.type==='input' ? tr(r.source || 'input')
      : r.type==='text' ? tab.info.name : tr(({'turn-completed':'end','turn-started':'start',
        'input-status':'status',tool:'tool',notice:'notice',approval:'approval',session:'session'})[r.type] || 'event');
    const bubble=el('article',{class:'past-event'+(r.source==='owner'?' past-owner':'')},
      line(el('strong',{},actor),small(sep(r.seq && '#'+r.seq,at(r.at),r.thread,r.turn && tr('turn')+' '+r.turn))),
      r.text ? el('div',{class:'past-text'},r.text) : small(sep(r.hidden && tr('hidden'),r.status,r.outcome,r.model,
        r.usage && tr('tokens')+' '+formatCount(r.usage.input+r.usage.output),r.cost && r.cost.amount+' '+r.cost.unit)));
    if (r.files) bubble.append(...r.files.map(file));
    if (r.links?.length) bubble.append(small(r.links.map(x=>x.title).join(' · ')));
    return bubble;
  }

  async function open(row,member) {
    release();
    const v=version;
    const back=btn(tr('list'),()=>showList());
    toolbar.replaceChildren(back);
    back.focus();
    content.replaceChildren();
    name.textContent=sep(row.project.name,row.chat.name);
    status.textContent=tr('loading');
    try {
      const req=await call('open',{list:list.id,key:row.key,member});
      if (v!==version) return call('close',req);
      current=req;
      let data;
      do {
        await wait();
        if (v!==version) return;
        data=await call('status',req);
      } while(data.state==='opening');
      if (v!==version) return;
      let currentTab=data.tabs[0], cursors=[null], number=0, serial=0;
      const select=el('select',{'aria-label':tr('readOnly')},data.tabs.map(tab=>
        el('option',{value:tab.key},tab.info ? sep(tab.info.name,tab.info.id) : tr(tab.kind))));
      select.onchange=()=>{
        currentTab=data.tabs.find(x=>x.key===select.value);
        cursors=[null]; number=0;
        run(load);
      };
      const copy=btn(member ? tr('copyOnly') : tr('copy'),prepare,'small primary');
      const tools=()=>toolbar.replaceChildren(back,select,...(data.copyable?[copy]:[]));
      async function load() {
        const n=++serial;
        tools();
        status.textContent=tr('loading');
        const result=await call('page',{...req,tab:currentTab.key,cursor:cursors[number]});
        if (v!==version || n!==serial) return;
        status.textContent=data.issues.map(s=>s==='legacy' ? tr('legacyNotice') :
          s==='incompleteInput' || s==='ambiguous' ? tr(s) : sep(tr(s),tr('unavailable'))).join(' · ');
        const step=by=>()=>{ number+=by; return load(); };
        const nav=()=>line(number ? btn(tr('previous'),step(-1)) : null,small(String(number+1)),
          result.more ? btn(tr('more'),step(1),'small') : null);
        cursors[number+1]=result.more;
        const pages=!!(number || result.more);
        content.replaceChildren(summary(currentTab),...(pages?[nav()]:[]),
          ...result.rows.map(r=>event(r,currentTab)),...(pages?[nav()]:[]));
        content.scrollTop=0;
        content.focus();
      }
      async function prepare() {
        const n=++serial;
        const plan=await call('prepare',req);
        if (v!==version || n!==serial) return;
        toolbar.replaceChildren(back,btn(t('ui.common.cancel'),load));
        status.textContent='';
        const save=btn(tr('save'),async()=>{
          const cancel=btn(t('ui.common.cancel'),()=>call('cancel',req));
          toolbar.replaceChildren(cancel);
          save.disabled=true;
          let r=await call('save',{...req,confirm:plan.confirm});
          while (r.state==='saving' && v===version) {
            status.textContent=sep(tr('saving'),r.done+' / '+r.total);
            await wait();
            r=await call('status',req);
          }
          if (v!==version) return;
          toolbar.replaceChildren(back);
          status.textContent=sep(tr(r.state),r.folder);
          back.focus();
        },'primary');
        content.replaceChildren(el('h3',{},tr('contents')),warn(tr('privacy')),
          small(sep(at(plan.at),tr('taskAt')+' № '+(data.taskRevision ?? '—'))),
          ...data.tabs.map(summary),
          el('b',{},sep(tr('files')+' '+plan.files.length,formatCount(plan.bytes)+' '+tr('bytes'))),
          ...plan.files.map(file),line(save));
        content.scrollTop=0;
        content.focus();
      }
      await load();
    } catch {
      if (v===version) retryList();
    }
  }
  showList();
}
