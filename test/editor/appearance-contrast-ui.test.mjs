// Regression check: chat controls stay readable on user-chosen backgrounds.
// Run with the pinned Node: node --test test/editor/appearance-contrast-ui.test.mjs
// It renders the real chat page in WebView2 and measures, for several user
// backgrounds, the contrast of every text-bearing control inside the chat area
// against the background that is actually painted behind it.
// A check passes when the control is at least as readable as on the stock page
// or reaches 4.5:1. ACHAT_PROBE_PRINT=1 prints the whole table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { scratch, cleanup } from '../core/helpers.mjs';
import { prepareDesktop } from '../../src/editor/native/desktop.mjs';
import { i18nSupport, editorStyles } from './fixtures/ui-i18n.mjs';

const BACKGROUNDS = ['#ffffff', '#121722', '#000000', '#808080', '#0b3d91', '#ffe08a'];

test('appearance probe: controls inside the chat area stay readable on user backgrounds', {
  skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 120000,
}, async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url)), temp = scratch('achat-appearance-probe');
  t.after(() => cleanup(temp));
  const executable = await prepareDesktop(temp);
  const read = file => readFileSync(join(root, file), 'utf8');
  const moduleSource = (file, names) => `const {${names}} = (()=>{${read('src/editor/' + file).replace(/^import .*;\r?\n/gm, '').replace(/\bexport /g, '')}\nreturn {${names}};})();`;
  const support = i18nSupport() + moduleSource('ui/appearance.js', 'DEFAULT_APPEARANCE,COLOR_PRESETS,FONT_OPTIONS,FONT_MIN,FONT_MAX,normalizeAppearance,appearanceColors,contrast,applyAppearance')
    + moduleSource('ui/attachments.js', 'AttachmentDrafts,attachmentCaption,previewUrl,setAttachmentKey')
    + moduleSource('ui/task-marker.js', 'taskMarker') + moduleSource('ui/task-control.js', 'taskControl,refreshTaskControl')
    + moduleSource('permissions.mjs', 'canonicalPermission,permissionOptions') + moduleSource('ui/links.js', 'parseLinks');
  const app = read('src/editor/ui/app.js').replace(/^import .*;\r?\n/gm, '').replace(/boot\(\);\s*$/, '');
  const checks = `
(async()=>{
 const out={rows:[],fonts:{}};
 try{
 if(!crypto.randomUUID){let n=0;crypto.randomUUID=()=>String(++n).padStart(8,'0')+'-0000-4000-8000-000000000000';}
 const busy={id:'lead',name:'Координатор',provider:'codex',model:'test-model',effort:'high',permissions:'full',coordinator:true,state:'busy'};
 const failed={...busy,id:'w',name:'Исполнитель',coordinator:false,state:'failed',error:'Провайдер отказал'};
 state={appearance:{...DEFAULT_APPEARANCE},projects:[{id:'p1',name:'Проект',paths:['P:/Work']}],
  chats:[{id:'c1',projectId:'p1',name:'Чат один',state:'running',agents:[busy,failed]}],
  providers:[{id:'codex',available:true,models:[{id:'test-model',efforts:['high']}]}]};
 api=async()=>{throw new Error('no api in the probe');};
 const refreshWindow=refresh;
 refresh=async()=>{renderSidebar();renderMain();}; connectEvents=()=>{};
 selectedProject='p1';selectedChat='c1';connected=true;
 const parse=s=>{const p=s.match(/rgba?\\(([^)]+)\\)/)[1].split(/[, /]+/).map(Number);return {r:p[0],g:p[1],b:p[2],a:p.length>3?p[3]:1};};
 const lum=c=>{const f=v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;};return .2126*f(c.r)+.7152*f(c.g)+.0722*f(c.b);};
 const ratio=(a,b)=>{const x=lum(a),y=lum(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
 const hex=c=>'#'+[c.r,c.g,c.b].map(v=>Math.round(v).toString(16).padStart(2,'0')).join('');
 const behind=node=>{for(let n=node;n;n=n.parentElement){const c=parse(getComputedStyle(n).backgroundColor);if(c.a>.99)return c;}return {r:255,g:255,b:255,a:1};};
 const targets=[['lead','.composer-footer .button.quiet','кнопка «Прикрепить»'],['lead','.agent-runtime > .button.quiet:not(.limits-button)','кнопка «Прервать ход»'],
  ['lead','.limits-button','кнопка «Лимиты»'],['lead','.kbd','клавиши Ctrl/Enter в подсказке'],['lead','.model-effort','уровень рассуждения'],
  ['lead','.model-name','название модели'],['lead','#agent-permissions','кнопка разрешений'],
  ['lead','#message-input','текст в поле ввода'],['lead','.composer-footer > span','подпись под полем ввода'],['lead','.composer-hint','подсказка под вводом'],
  ['lead','.session-empty h3','заголовок пустого чата'],['lead','.session-empty p','текст пустого чата'],
  ['w','.approval-card .button','кнопка в карточке сбоя'],['w','.approval-card p','текст карточки сбоя']];
 const measure=(background,stock)=>{
  for(const agent of ['lead','w']){
   selectedAgent=agent;renderMain();
   const session=document.querySelector('.session');
   if(stock){session.classList.remove('chat-appearance');session.removeAttribute('style');}
   for(const [who,selector,label] of targets){ if(who!==agent)continue;
    const node=document.querySelector('.session '+selector)||document.querySelector(selector);
    if(!node){out.rows.push({background,stock,label,missing:true});continue;}
    const style=getComputedStyle(node),ink=parse(style.color),paper=behind(node);
    out.rows.push({background,stock,label,color:hex(ink),on:hex(paper),ratio:Math.round(ratio(ink,paper)*100)/100,size:style.fontSize});
   }
  }
 };
 state.appearance={...DEFAULT_APPEARANCE};measure('stock',true);
 for(const background of ${JSON.stringify(BACKGROUNDS)}){state.appearance={...DEFAULT_APPEARANCE,backgroundColor:background,textColor:'auto'};measure(background,false);}
 for(const preset of COLOR_PRESETS){state.appearance={...DEFAULT_APPEARANCE,...preset,theme:preset.id};measure(preset.nameKey,false);}
 // Error cards use their own background even when the chat paper is inverted.
 for(const [theme,backgroundColor] of [['graphite','#ffffff'],['sage','#000000']]){
   state.appearance={theme,backgroundColor,textColor:'auto'};selectedAgent='lead';renderMain();
   const card=renderEvent({type:'error',text:'https://example.org/help P:/Work/README.md'},busy);
   document.querySelector('.transcript').append(card);
   for(const selector of ['.web-link','.file-link','.copy-link','.message-meta strong']){
     const node=card.querySelector(selector);
     if(!node || ratio(parse(getComputedStyle(node).color),behind(node))<4.5)
       throw new Error('error card contrast: '+theme+' '+selector);
   }
   card.remove();
 }
 state.appearance={...DEFAULT_APPEARANCE,fontFamily:'Georgia',fontSize:20};selectedAgent='lead';renderMain();
 const trigger=document.querySelector('.model-name').closest('button');
 const effort=trigger.querySelector('.model-effort'),arrow=trigger.querySelector('svg');
 const style=getComputedStyle(trigger);
 out.modelButton={model:trigger.querySelector('.model-name').textContent,effort:effort.textContent,
  dialog:trigger.getAttribute('aria-haspopup'),rounded:parseFloat(style.borderRadius)>0,
  bordered:parseFloat(style.borderWidth)>0&&parse(style.borderColor).a>0,opened:[]};
 for(const part of [trigger.querySelector('.model-name'),effort,arrow]){
  part.dispatchEvent(new MouseEvent('click',{bubbles:true}));
  out.modelButton.opened.push(!!document.querySelector('#editor-dialog[open] .model-settings-form'));
  document.querySelector('#editor-dialog').close();
 }
 const runtime=trigger.closest('.agent-runtime'),modelName=trigger.querySelector('.model-name');
 runtime.style.width='195px';
 modelName.textContent='provider/very-long-model-name-with-a-version';
 out.narrow=modelName.scrollWidth>modelName.clientWidth&&effort.scrollWidth===effort.clientWidth
  &&arrow.getBoundingClientRect().right<=runtime.getBoundingClientRect().right;
 runtime.style.width='';
 for(const [selector,label] of [['#message-input','поле ввода'],['.composer-footer .button.quiet','кнопка «Прикрепить»'],['#agent-permissions','кнопка разрешений']]){
  const style=getComputedStyle(document.querySelector(selector));out.fonts[label]=style.fontFamily.split(',')[0]+' '+style.fontSize;}
 busy.taskGate={runId:'one',immediate:true};busy.state='idle';
 api=async()=>({runId:'one',revision:1});
 renderMain();await Promise.resolve();
 const picker=document.querySelector('.composer-tools .task-picker'),group=picker.querySelector('.task-control');
 const taskStyle=getComputedStyle(group),help=picker.querySelector('[role=tooltip]');
 out.tasks={
  above:picker.getBoundingClientRect().bottom<=document.querySelector('.composer').getBoundingClientRect().top,
  rounded:parseFloat(taskStyle.borderRadius)>0&&parseFloat(taskStyle.borderWidth)>0,
  hints:picker.querySelectorAll('button[aria-describedby="'+help.id+'"]:not([title])').length,
  hidden:getComputedStyle(help).display==='none'&&getComputedStyle(help).pointerEvents==='none'
 };
 const schedule=window.setTimeout,cancel=window.clearTimeout,delays=[],cancelled=[];
 try {
  window.setTimeout=(_,ms)=>delays.push(ms);
  window.clearTimeout=id=>{if(id)cancelled.push(id);};
  const point=type=>picker.dispatchEvent(new PointerEvent(type,{pointerType:'mouse'}));
  point('pointerenter');point('pointerleave');
  point('pointerenter');point('pointerdown');
  out.tasks.timers={delays,cancelled};
 } finally {window.setTimeout=schedule;window.clearTimeout=cancel;}
 picker.querySelector('.task-new').click();renderMain();
 out.tasks.kept=document.querySelector('.task-picker')===picker&&document.querySelector('.task-feedback').textContent.includes(t('ui.marker.next'));
 document.querySelector('.task-feedback button:last-child').click();
 out.tasks.cleared=!document.querySelector('.task-feedback').textContent;
 const pane=document.querySelector('#main');
 const arrows=()=>[...pane.querySelectorAll('.agent-tab-scroll')];
 const tabs=()=>pane.querySelector('.agent-tabs');
 const plusX=()=>pane.querySelector('.agent-tab-add').getBoundingClientRect().x;
 const runX=()=>pane.querySelector('.chat-run-button').getBoundingClientRect().x;
 const waitUntil=async ready=>{
  for(let i=0;i<80&&!ready();i++)await new Promise(resolve=>setTimeout(resolve,25));
  if(!ready())throw new Error('UI did not settle: '+ready);
 };
 state.chats[0].agents.push({...failed,id:'last',name:'Третий участник'});
 renderMain();
 out.tabs={wide:arrows().every(b=>!b.offsetWidth)&&runX()>plusX()+44&&pane.getBoundingClientRect().right-runX()<65};
 pane.style.width=(tabs().scrollWidth+50)+'px'; // Only the last tab is clipped.
 await waitUntil(()=>arrows()[1].offsetWidth>0);
 const addX=plusX(),fixedX=runX();
 out.tabs.start=arrows()[0].disabled&&!arrows()[1].disabled;
 arrows()[1].click();
 renderMain(); // A state update during the scroll must keep the destination.
 await waitUntil(()=>arrows()[1].disabled);
 out.tabs.end=!arrows()[0].disabled&&tabs().scrollLeft>0&&selectedAgent==='lead'&&plusX()===addX&&runX()===fixedX;
 tabs().lastElementChild.click();
 const selected=tabs().querySelector('[aria-selected=true]').getBoundingClientRect();
 out.tabs.selected=selectedAgent==='last'&&selected.right<=tabs().getBoundingClientRect().right+1;
 arrows()[0].click();
 await waitUntil(()=>arrows()[0].disabled);
 out.tabs.back=selectedAgent==='last'&&tabs().scrollLeft<1&&plusX()===addX&&runX()===fixedX;
 pane.style.width='';
 await waitUntil(()=>arrows().every(b=>!b.offsetWidth));
 out.tabs.fits=tabs().scrollWidth===tabs().clientWidth;
 // WebView2 has real row geometry. Synthetic pointer events cannot take native capture.
 const list=document.querySelector('#project-list'),saves=[];
 list.setPointerCapture=()=>{};
 api=async(path,method,body)=>{if(method==='PATCH')saves.push(body);return {};};
 state.chats.push(...['c2','c3'].map(id=>({...state.chats[0],name:id,id})));
 renderSidebar();
 const chatRow=id=>list.querySelector('[data-chat-id="'+id+'"]');
 const pointRow=(type,y,target=list,x=90)=>target.dispatchEvent(new PointerEvent(type,{
  pointerType:'mouse',isPrimary:true,pointerId:8,bubbles:true,clientX:x,clientY:y,buttons:type==='pointerup'?0:1}));
 const clicked=chatRow('c2'),clickY=clicked.getBoundingClientRect().bottom-7;
 pointRow('pointerdown',clickY,clicked);
 pointRow('pointermove',clickY,list,96);
 renderSidebar(); // A state event must not replace the pressed button before click.
 pointRow('pointerup',clickY,list,96);
 out.sideways=clicked.isConnected&&!document.querySelector('.chat-drag-ghost');
 await waitUntil(()=>!clicked.isConnected);
 const insertion=()=>list.querySelector('.chat-insertion').parentElement.querySelector('.chat-row').dataset.chatId;
 const rowY=chatRow('c3').getBoundingClientRect().top+10;
 const dragged=chatRow('c3');
 pointRow('pointerdown',rowY,dragged);
 pointRow('pointermove',rowY-10);
 const second=chatRow('c2').getBoundingClientRect(),midY=second.top+second.height/2;
 pointRow('pointermove',midY+2);
 out.reorder={end:list.querySelector('.chat-insertion').classList.contains('at-end')};
 renderSidebar();
 pointRow('pointermove',midY-2);
 out.reorder.before=insertion();
 pointRow('pointerup',midY-2);
 await waitUntil(()=>!dragged.isConnected);
 out.reorder.saves=saves;
 out.reorder.visible=Array.from(list.querySelectorAll('[data-chat-id]'),row=>row.dataset.chatId);
 out.reorder.selected=selectedChat;

 // During capture, scroll without moving the pointer, then hide the sidebar via settings sync.
 list.style.maxHeight='150px';
 const startY=chatRow('c3').getBoundingClientRect().top+9;
 pointRow('pointerdown',startY,chatRow('c3'));
 pointRow('pointermove',startY-12);
 const anchor=chatRow('c2').getBoundingClientRect();
 const heldY=anchor.top+anchor.height/2-6;
 pointRow('pointermove',heldY);
 await waitUntil(()=>list.querySelector('.chat-insertion:not(.at-end)')&&insertion()==='c2');
 list.scrollTop=20;
 await waitUntil(()=>list.querySelector('.chat-insertion.at-end'));
 sidebar.adopt(sidebar.beginRead(),{sidebar:{width:null,collapsed:true}});
 await waitUntil(()=>!document.querySelector('.chat-drag-ghost'));
 pointRow('pointerup',heldY);
 sidebar.adopt(sidebar.beginRead(),{sidebar:{width:null,collapsed:false}});
 list.style.maxHeight='';

 // A save returns after B. Hold the resulting read of B while another window publishes C.
 refresh=refreshWindow;
 selectedChat=null;selectedAgent=null;
 const snapshotWith=chatOrder=>({...state,projects:[{...state.projects[0],chatOrder}]});
 const orderB=snapshotWith(['c3','c2','c1']),orderC=snapshotWith(['c2','c3','c1']);
 let releaseOrder,releaseRead;
 api=async(path,method)=>method==='PATCH'?new Promise(resolve=>{releaseOrder=resolve;}):orderB;
 const delayed=saveSidebarOrder('p1',['c1','c3','c2'],['c2','c1','c3']);
 await refresh();
 api=()=>new Promise(resolve=>{releaseRead=resolve;});
 releaseOrder({});
 await waitUntil(()=>releaseRead);
 out.afterLateSave=projectChats(state.projects[0]).map(c=>c.id);
 api=async()=>orderC;
 await refresh();
 releaseRead(orderB);
 await delayed;
 out.afterLateRead=Array.from(list.querySelectorAll('[data-chat-id]'),row=>row.dataset.chatId);
 out.cards=Array.from(document.querySelectorAll('.chat-card h3'),
  title=>state.chats.find(c=>c.name===title.textContent)?.id);
 // A newer failed request has no snapshot to supersede the first one.
 api=()=>new Promise(resolve=>{releaseRead=resolve;});
 const valid=refresh();
 api=async()=>{throw new Error('offline');};
 await refresh().catch(()=>{});
 releaseRead(snapshotWith(['c1','c2','c3']));
 await valid;
 out.afterFailedRead=projectChats(state.projects[0]).map(c=>c.id);

 // A project's insertion targets are other groups, including their visible New chat row.
 const projectSaves=[];
 const extraProject=id=>({id,name:id,paths:[]});
 state.projects.unshift({...extraProject('control'),kind:'control'},extraProject('p2'),extraProject('p3'));
 state.chats.push({...state.chats[0],projectId:'p3',id:'child'},
  {...state.chats[0],projectId:'control',id:'service',control:true,controlConnected:true});
 selectedProject='p1';selectedChat='c1';
 collapsedProjects.add('p2');
 api=async()=>state;
 await refresh();
 api=async(path,method,body)=>{if(method==='PATCH')projectSaves.push({path,...body});return {};};
 const header=id=>list.querySelector('[data-project-id="'+id+'"]');
 const startProject=id=>{
  const row=header(id),y=row.getBoundingClientRect().top+12;
  pointRow('pointerdown',y,row);
  pointRow('pointermove',y+10);
  return row;
 };
 const moving=startProject('p3');
 // Both boundaries of p1 are outside this short viewport. Cross the midpoint
 // with the wheel while keeping the pointer still.
 list.style.maxHeight='132px';
 const view=list.getBoundingClientRect(),pointerY=view.top+view.height/2;
 const block=header('p1').closest('.project-group').getBoundingClientRect();
 list.scrollTop+=block.top+block.height/2-pointerY-9;
 pointRow('pointermove',pointerY);
 const hint=document.querySelector('.project-drop-hint');
 const neighbour={name:header('p1').textContent};
 out.beforeHint=hint.textContent===t('ui.sidebar.dropBefore',neighbour);
 list.scrollTop+=18;
 await waitUntil(()=>hint.textContent===t('ui.sidebar.dropAfter',neighbour));
 list.style.maxHeight='';
 list.scrollTop=0;
 const below=list.querySelector('.add-chat').getBoundingClientRect().bottom+4;
 pointRow('pointermove',below);
 const line=list.querySelector('.project-insertion.at-end');
 out.groups={hidden:!moving.offsetHeight&&!chatRow('child').offsetHeight,
  ghost:document.querySelector('.chat-drag-ghost').textContent.trim(),
  below:line.getBoundingClientRect().top>=below-6};
 pointRow('pointerup',below);
 await waitUntil(()=>!moving.isConnected);
 const selectedHeader=startProject('p1');
 const above=header('control').getBoundingClientRect().top;
 pointRow('pointermove',above);
 const firstMarker=header('p2').closest('.project-group').querySelector('.project-insertion');
 out.groups.folded=!!firstMarker.offsetHeight;
 out.groups.newHidden=!list.querySelector('.add-chat').offsetHeight;
 pointRow('pointerup',above);
 await waitUntil(()=>!selectedHeader.isConnected);
 out.groups.saves=projectSaves;
 out.groups.order=Array.from(list.querySelectorAll('.project-row'),row=>row.dataset.projectId);
 out.groups.restored=!!list.querySelector('.add-chat').offsetHeight&&!!chatRow('child').offsetHeight
  &&chatRow('c1').classList.contains('active')&&header('p2').getAttribute('aria-expanded')==='false';
 delete list.setPointerCapture;
 }catch(error){out.error=String(error.stack);}
 window.__result=JSON.stringify(out);document.title='done';
})();`;
  const html = read('src/editor/ui/index.html').replace('<script type="module" src="/app.js"></script>', '')
    .replace('<link rel="stylesheet" href="/style.css" />', '<style>' + editorStyles() + '</style>')
    .replace('</body>', '<script>' + support + app + checks + '</script></body>');
  writeFileSync(join(temp, 'page.html'), html);
  let ps = read('test/editor/fixtures/composer.ps1');
  const a = ps.indexOf('$app = '), b = ps.indexOf('$form = ', a);
  ps = ps.slice(0, a) + "$html = [IO.File]::ReadAllText((Join-Path $Scratch 'page.html'))\n" + ps.slice(b);
  ps = ps.replace('Drawing.Size(800, 600)', 'Drawing.Size(1280, 1000)');
  writeFileSync(join(temp, 'probe.ps1'), '\uFEFF' + ps);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(temp, 'probe.ps1'), '-Root', root, '-Scratch', temp, '-Executable', executable], {
    windowsHide: true, encoding: 'utf8', timeout: 90000, env: { ...process.env, TEMP: temp, TMP: temp },
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const out = JSON.parse(result.stdout); assert.equal(out.error, undefined, out.error);
  assert.deepEqual(out.modelButton, { model: 'test-model', effort: 'high', dialog: 'dialog',
    rounded: true, bordered: true, opened: [true, true, true] });
  assert.equal(out.narrow, true, 'long model name leaves room for effort and arrow on a narrow panel');
  assert.deepEqual(out.tasks, { above: true, rounded: true, hints: 2, hidden: true,
    timers: { delays: [3000, 3000], cancelled: [1, 2] }, kept: true, cleared: true });
  assert.deepEqual(out.tabs, { wide: true, start: true, end: true, selected: true, back: true, fits: true });
  assert.equal(out.sideways, true, 'horizontal jitter during refresh keeps the click target');
  assert.deepEqual(out.afterLateSave, ['c3','c2','c1']);
  assert.deepEqual(out.afterLateRead, ['c2','c3','c1']);
  assert.deepEqual(out.cards, ['c2','c3','c1']);
  assert.deepEqual(out.afterFailedRead, ['c1','c2','c3']);
  assert.equal(out.beforeHint, true, 'off-screen insertion is described on the dragged project');
  assert.deepEqual(out.groups, { hidden:true, ghost:'p3', below:true, folded:true, newHidden:true,
    order:['control','p1','p2','p3'], restored:true, saves:[
      {path:'/api/projects', previous:['p2','p3','p1'], order:['p2','p1','p3']},
      {path:'/api/projects', previous:['p2','p1','p3'], order:['p1','p2','p3']},
    ] });
  assert.deepEqual(out.reorder, { end: true, before: 'c2', selected: 'c1', visible: ['c1','c3','c2'],
    saves: [{ previous: ['c1','c2','c3'], order: ['c1','c3','c2'] }] });
  const stock = new Map(out.rows.filter(row => row.stock).map(row => [row.label, row]));
  if (process.env.ACHAT_PROBE_PRINT) {
    for (const row of out.rows) console.log([row.background, row.label, row.missing ? 'нет на странице' : `${row.color} на ${row.on}`, row.ratio ?? '', row.size ?? ''].join(' | '));
    console.log(JSON.stringify(out.fonts));
  }
  const worse = out.rows.filter(row => !row.stock && !row.missing && row.ratio < 4.5 && row.ratio < (stock.get(row.label)?.ratio ?? 0) - 0.05)
    .map(row => `${row.background}: ${row.label} — ${row.color} на ${row.on}, ${row.ratio}:1 (на исходной странице ${stock.get(row.label).ratio}:1)`);
  assert.deepEqual(worse, [], 'controls that became less readable than on the stock page');
});
