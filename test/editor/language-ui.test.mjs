import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { scratch, cleanup } from '../core/helpers.mjs';
import { prepareDesktop } from '../../src/editor/native/desktop.mjs';
import { i18nSupport, editorStyles } from './fixtures/ui-i18n.mjs';
import { checkMessageActions } from './fixtures/message-actions.mjs';

test('language switch: English window without Russian labels; draft, attachments, selection, scroll and open forms survive', {
  skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 90000,
}, async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url)), temp = scratch('achat-language-ui');
  t.after(() => cleanup(temp));
  const executable = await prepareDesktop(temp);
  const read = file => readFileSync(join(root, file), 'utf8');
  const moduleSource = (file, names) => `const {${names}} = (()=>{${read('src/editor/' + file).replace(/^import .*;\r?\n/gm, '').replace(/\bexport /g, '')}\nreturn {${names}};})();`;
  const support = i18nSupport('ru') + moduleSource('ui/appearance.js', 'DEFAULT_APPEARANCE,COLOR_PRESETS,FONT_OPTIONS,FONT_MIN,FONT_MAX,normalizeAppearance,appearanceColors,applyAppearance,contrast')
    + moduleSource('ui/attachments.js', 'AttachmentDrafts,attachmentCaption,previewUrl,setAttachmentKey')
    + moduleSource('ui/turn-view.js', 'showTurn,turnSections,metrics')
    + moduleSource('ui/turn-selection.js', 'turnSelection,details')
    + moduleSource('ui/tasks.js', 'showTasks,tasksChanged,watchTasks')
    + moduleSource('permissions.mjs', 'canonicalPermission,permissionOptions') + moduleSource('ui/links.js', 'parseLinks,classifyLink');
  const app = read('src/editor/ui/app.js').replace(/^import .*;\r?\n/gm, '').replace(/boot\(\);\s*$/, '');
  const checks = `
(async()=>{
 const out={checks:[]};
 function check(value,message){if(!value)throw new Error(message);out.checks.push(message);}
 const sleep=ms=>new Promise(r=>setTimeout(r,ms));
 if(!crypto.randomUUID){let n=0;crypto.randomUUID=()=>String(++n).padStart(8,'0')+'-0000-4000-8000-000000000000';}
 const d=()=>document.querySelector('#editor-dialog');
 const switchButton=language=>document.querySelector('.language-switch [data-language="'+language+'"]');
 const settle=async()=>{for(let n=0;n<100&&(languageChanging||modalBusy);n++)await sleep(10);};
 // What the owner, a model or an older journal wrote stays as written; avatars repeat the first letters of a name.
 // An owner's project may carry the service group's stored name; the group itself is checked by its own row.
 const written=['Проект','Чат один','Чат два','Координатор','Привет, команда','Ответ модели на русском','Старое уведомление','заметки.txt','Русский','Управление программой'];
 const allowed=[...written,...written.map(text=>text.slice(0,2).toUpperCase())];
 const strip=text=>allowed.reduce((rest,item)=>rest.split(item).join(''),text);
 const russian=/[А-Яа-яЁё]/;
 // The host prints the result through the console code page: report leftovers as escapes.
 const ascii=value=>JSON.stringify(value).replace(/[\\u0080-\\uffff]/g,c=>'\\\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
 const leftovers=root=>{
  const found=[];const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
  while(walker.nextNode()){const node=walker.currentNode;if(node.parentElement.closest('script,style'))continue;const rest=strip(node.textContent);if(russian.test(rest))found.push(rest.trim());}
  for(const node of root.querySelectorAll('[title],[aria-label],[placeholder]'))for(const name of ['title','aria-label','placeholder']){const value=node.getAttribute(name);if(value!=null&&russian.test(strip(value)))found.push(name+'='+value);}
  return found;
 };
 try{
 const member={id:'lead',name:'Координатор',provider:'codex',model:'test-model',effort:'high',permissions:'full',coordinator:true,state:'idle'};
 state={language:'ru',appearance:{...DEFAULT_APPEARANCE},projects:[{id:'p1',name:'Проект',paths:['P:/Work']},{id:'pc',kind:'control',name:'Управление программой',paths:['P:/Control']},{id:'p2',name:'Управление программой',paths:['P:/Own']}],chats:[{id:'c1',projectId:'p1',name:'Чат один',state:'running',agents:[member]},{id:'c2',projectId:'p1',name:'Чат два',state:'stopped',agents:[{...member,state:'stopped'}]},{id:'cc',projectId:'pc',name:'Telegram Control',state:'running',control:true,controlConnected:true,agents:[member]}],providers:[{id:'codex',available:true,models:[{id:'test-model',efforts:['high']}]}]};
 const storedProjects=JSON.stringify(state.projects);
 // A neighbour's catalog names its service group in that installation's data; the window names it by its kind.
 const machineStatus={identity:null,peers:[{pairId:'pair1',state:'ready',role:'issuer',peer:{displayName:'Laptop',address:'laptop'}}],links:[],error:null,
  operations:[{operationId:'op1',operation:'catalog',pairId:'pair1',state:'done',result:{projects:[{id:'rc',kind:'control',name:'Управление программой'},{id:'rp',name:'Управление программой'}],
   chats:[{id:'x1',projectId:'rc',name:'Telegram Control',agents:[member]},{id:'x2',projectId:'rp',name:'Чат один',agents:[member]}]}}]};
 events=[];let seq=0;
 for(let n=0;n<40;n++){events.push({chatId:'c1',agentId:'lead',seq:++seq,type:'input',data:{text:'Привет, команда'}});events.push({chatId:'c1',agentId:'lead',seq:++seq,type:'text',data:{itemId:'m'+n,done:true,text:'Ответ модели на русском'}});}
 events.push({chatId:'c1',agentId:'lead',seq:++seq,type:'notice',data:{level:'info',text:'Ход прерван',i18n:{key:'ui.transcript.turnInterrupted',params:{}}}});
 events.push({chatId:'c1',agentId:'lead',seq:++seq,type:'notice',data:{level:'info',text:'Старое уведомление'}});
 // A launch key must not be redeemed until the browser grants the shared login lock.
 const exchanges=[];
 api=async(path,method,body)=>{exchanges.push([path,method,body.key]);return {attachmentKey:'window'};};
 let failure;
 try {await exchangeWindowKey('unused',{});} catch(error){failure=error.message;}
 check(failure===t('ui.boot.webLocks')&&!exchanges.length,'no unlocked login when Web Locks is missing');
 let grant;
 const login=exchangeWindowKey('single-use',{request(name,run){return new Promise(resolve=>{grant=()=>resolve(run());});}});
 check(grant&&!exchanges.length,'the exchange waits for the login lock');
 grant();
 check((await login).attachmentKey==='window'&&JSON.stringify(exchanges)===JSON.stringify([['/api/auth','POST','single-use']]),'one exchange after the lock is granted');

 let released=false;
 const stalled={request:async(name,run)=>{try{return await run();}finally{released=true;}}};
 api=(path,method,body,{signal})=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('timeout'))));
 try {await exchangeWindowKey('slow',stalled,15);} catch(error){failure=error.message;}
 check(released&&failure===t('ui.boot.loginIncomplete'),'slow sign-in aborts and releases the lock');
 api=async()=>({error:'truncated'});
 try {await exchangeWindowKey('partial',stalled);failure=null;} catch(error){failure=error.message;}
 check(failure===t('ui.boot.loginIncomplete'),'partial response cannot replace the attachment key');
 // Fail before redeeming the key. Keep the real Retry button but supply a delayed login
 // because the about:blank test page cannot store a session.
 const originalFetch=window.fetch, originalBoot=boot;
 window.fetch=async()=>{throw new Error('offline');};
 await boot();
 const retryLogin=document.querySelector('#main .error-state button');
 retryLogin.click();
 await sleep(0);
 const nextRetry=document.querySelector('#main .error-state button');
 check(nextRetry!==retryLogin&&!nextRetry.disabled,'a failed retry gets a new enabled button');
 window.fetch=originalFetch;
 let finishLogin,attempts=0,retrying;
 api=()=>new Promise(resolve=>{attempts++;finishLogin=()=>resolve({attachmentKey:'ready'});});
 boot=()=>{retrying=exchangeWindowKey('single-use',stalled);};
 nextRetry.click();nextRetry.click();
 check(nextRetry.disabled&&attempts===1,'double retry redeems the window key only once');
 finishLogin();
 check((await retrying).attachmentKey==='ready','retry keeps the successful exchange');
 boot=originalBoot;
 const requests=[],saved=[];let failLanguage=false,delivery=null,readOriginal;
 const teamPaths=['/api/chats','/api/chats/c2','/api/chats/c2/agents','/api/chats/cc'];
 api=async(path,method,body)=>{requests.push({path,method,body});
  if(path.endsWith('/question')){delete currentAgent().questions;return {ok:true};}
  if(path==='/api/settings/language'){await sleep(30);if(failLanguage)throw new Error('disk is read-only');state.language=body.language;return {language:state.language};}
  if(path==='/api/command'&&body.operation==='machine.status')return JSON.parse(JSON.stringify(machineStatus));
  if(path==='/api/chats/cc/delivery'&&method==='GET'&&delivery)return JSON.parse(JSON.stringify(delivery));
  if(path==='/api/chats/cc/delivery?body=sample'&&method==='GET')return readOriginal();
  // A saved team form; the answer names an existing chat for the window to select.
  if(teamPaths.includes(path)&&(method==='POST'||method==='PATCH')){saved.push(JSON.parse(JSON.stringify({path,method,body})));return {chat:{id:path.split('/')[3]||'c2'}};}
  throw new Error('unexpected '+path);};
 const connectTestStream=connectEvents;
 refresh=async()=>{renderSidebar();renderMain();}; connectEvents=()=>{};
 remember=()=>{}; // about:blank has no session storage for the selection a saved form remembers
 selectedProject='p1';selectedChat='c1';selectedAgent='lead';connected=true;localizeChrome();renderSidebar();renderMain();
 check(switchButton('ru').getAttribute('aria-pressed')==='true'&&switchButton('en').getAttribute('aria-pressed')==='false','Russian is marked as the current language');
 check(switchButton('ru').closest('.sidebar-bottom'),'the switch is at the bottom of the sidebar');
 await (${checkMessageActions})(check, member);
 {
   const realSource=window.EventSource,previous=events,team=chat().agents;
   window.EventSource=class extends EventTarget {close(){}};
   try{
     events=[];
     team.push({...member,id:'other',name:'Other',coordinator:false});
     member.error='sample error';
     member.approvals=[{id:'sample',title:'Approval',description:'Synthetic'}];
     renderMain();
     connectTestStream();
     const delta=(agentId,seq,text)=>source.dispatchEvent(new MessageEvent('agent',{data:JSON.stringify({
       chatId:'c1',agentId,seq,type:'text',data:{itemId:'answer',delta:text}
     })}));
     const copy=document.querySelector('#transcript .message.error .message-actions button');
     const allow=document.querySelector('#transcript .approval-actions button');
     delta('other',1,'A');
     await sleep(130);
     check(copy.isConnected&&allow.isConnected,'another agent streaming leaves error and approval buttons mounted');
     document.querySelectorAll('.agent-tab')[1].click();
     const reply=()=>document.querySelector('#transcript .assistant .message-text')?.textContent;
     check(reply()==='A'&&!copy.isConnected,'switching to the other tab shows its buffered reply and discards old actions');
     delta('other',2,'B');
     await sleep(130);
     check(reply()==='AB','streaming the selected reply still refreshes the transcript');
   }finally{
     window.EventSource=realSource;source=null;streamChat=null;
     events=previous;selectedAgent=member.id;team.pop();
     delete member.error;delete member.approvals;
     renderMain();
   }
 }
 {
 const interactive={id:'sample',fields:[
  {header:'One',prompt:'Color?',options:[{label:'Blue',description:'Ocean'},{label:'Red'}],other:true},
  {header:'More',prompt:'Extras?',options:[{label:'A'},{label:'B'}],multiple:true,other:true}]};
 currentAgent().questions=[interactive];renderSidebar();renderMain();
 check(document.querySelectorAll('.question-badge').length>=2,'pending badges on chat and agent');
 const card=document.querySelector('.question-card'),other=card.querySelector('.question-other');
 card.querySelector('input[type=radio]').click();
 other.value='custom';other.dispatchEvent(new Event('input'));other.focus();
 card.querySelectorAll('input[type=checkbox]').forEach(input=>input.click());
 renderTranscript();renderMain();
 check(card.isConnected&&document.activeElement===other&&other.value==='custom','question draft and focus survive refresh');
 card.querySelector('button.primary').click();await sleep(220);
 check(card.querySelector('button.primary').disabled,'answered form stays disabled');
 const reply=requests.pop();
 check(reply.path==='/api/chats/c1/agents/lead/question'&&reply.body.id==='sample'&&reply.body.answers[0].text==='custom'
   &&!reply.body.answers[0].choices.length&&reply.body.answers[1].choices.join()==='0,1'&&!card.isConnected,'only selected answers go to the question route');
 questions.prune(state.chats);
 }
 const input=document.querySelector('#message-input');input.value='черновик остаётся';drafts.set('c1/lead','черновик остаётся');input.setSelectionRange(3,8);
 attachmentDrafts.drafts.set('c1/lead',[{file:{id:'f1',name:'заметки.txt',size:1500,mode:'copy'}}]);renderMain();
 const log=document.querySelector('#transcript');check(log.scrollHeight>log.clientHeight+200,'the transcript scrolls');
 log.scrollTop=Math.round((log.scrollHeight-log.clientHeight)/2);const scroll=log.scrollTop;
 check(log.textContent.includes('Ход прерван'),'Russian notice from its descriptor');
 const collapse=document.querySelector('#collapse-projects'),expand=document.querySelector('#expand-projects');
 const visibleChats=()=>[...document.querySelectorAll('.project-group .chat-row')].filter(n=>n.getClientRects().length);
 const ownerRow=()=>document.querySelector('.project-row.active');
 check(collapse.title==='Свернуть все'&&expand.title==='Развернуть все'&&visibleChats().length===4,'Russian group actions and initial chat rows');
 collapse.click();
 check(!visibleChats().length&&document.querySelectorAll('.project-row[aria-expanded="false"]').length===3,'collapse all hides chats, control and add-chat but keeps all projects');
 const toggleRow=()=>{
  for(const [type,detail] of [['click',1],['click',2],['dblclick',2]])
   ownerRow().dispatchEvent(new MouseEvent(type,{bubbles:true,detail}));
 };
 toggleRow();
 check(visibleChats().length===3&&visibleChats().every(n=>!n.closest('.control-project')),'double-click expands only the chosen group');
 toggleRow();
 check(!visibleChats().length&&document.querySelector('#transcript')===log&&document.querySelector('#message-input')===input,'double-click collapses without leaving the chat');
 switchButton('en').click();
 check(switchButton('ru').disabled&&switchButton('en').disabled,'the switch waits for the saved setting');
 check(document.documentElement.lang==='ru','nothing changes before the setting is saved');
 await settle();
 check(requests.filter(r=>r.path==='/api/settings/language').length===1&&requests[0].method==='PATCH'&&requests[0].body.language==='en','one PATCH with the chosen language');
 check(document.documentElement.lang==='en'&&document.title===t('ui.app.title')&&!russian.test(document.title),'page language and title follow the saved setting');
 check(document.querySelector('.message-actions button').title==='Copy as text','message actions follow the language switch');
 check(collapse.title==='Collapse all'&&expand.title==='Expand all'&&!visibleChats().length,'language redraw keeps collapsed groups and translates actions');
 ownerRow().dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}));
 check(visibleChats().length===3,'right arrow expands one project');
 ownerRow().dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft'}));
 check(!visibleChats().length,'left arrow collapses one project');
 expand.click();
 check(visibleChats().length===4&&document.querySelectorAll('.project-row[aria-expanded="true"]').length===3,'expand all restores control and add-chat');
 check(switchButton('en').getAttribute('aria-pressed')==='true'&&!switchButton('en').disabled,'English is marked and the switch is usable again');
 const newLog=document.querySelector('#transcript');
 check(document.querySelector('#message-input')===input&&input.value==='черновик остаётся'&&input.selectionStart===3&&input.selectionEnd===8,'the same composer keeps the draft and its selection');
 check(document.querySelector('.attachment-card')?.textContent.includes('заметки.txt'),'the attachment draft stays');
 check(selectedProject==='p1'&&selectedChat==='c1'&&selectedAgent==='lead','the selected chat and participant stay');
 check(Math.abs(newLog.scrollTop-scroll)<=1,'the transcript keeps its scroll position');
 check(newLog.textContent.includes('Turn interrupted')&&newLog.textContent.includes('Старое уведомление')&&newLog.textContent.includes('Ответ модели на русском'),'notices with a descriptor follow the language; stored and model texts stay as written');
 let found=leftovers(document.body);check(found.length===0,'no Russian labels in the English window: '+ascii(found.slice(0,8)));
 const shell=document.querySelector('.app-shell');
 for(const width of [1280,1024,800]){
  shell.style.width=width+'px';
  const header=document.querySelector('.tool-rail').getBoundingClientRect();
  check([...document.querySelectorAll('.rail-actions > *')].every(n=>{const r=n.getBoundingClientRect();return r.left>=header.left-1&&r.right<=header.right+1;}),'English rail actions fit at '+width);
  const sidebar=document.querySelector('.sidebar').getBoundingClientRect(),group=document.querySelector('.language-switch');
  check(group.scrollWidth<=group.clientWidth+1&&[...group.children].every(n=>{const r=n.getBoundingClientRect();return r.width>0&&r.left>=sidebar.left-1&&r.right<=sidebar.right+1;}),'the switch fits in the sidebar at '+width);
 }
 shell.style.width='';
 {
  const previous=api,updates=[],perm=()=>document.querySelector('#agent-permissions');
  api=async(path,method,body)=>{updates.push({path,method,body});};
  check(perm().textContent==='Permissions: ?'&&perm().title.includes('not reported'),'unconfirmed permissions stay unknown');
  member.permissionState={effective:'full'};
  renderMain();
  const button=perm(),model=document.querySelector('.model-settings-trigger');
  check(button.textContent==='Permissions: FA'&&button.title.startsWith('The provider confirmed')&&button.title.includes('run commands'),'confirmed access and its meaning');
  check(button.getAttribute('aria-haspopup')==='dialog'&&button.querySelector('svg')&&
   button.getBoundingClientRect().right<=model.getBoundingClientRect().left,'permissions before model');
  button.click();
  const choice=mode=>d().querySelector('input[name=permissions][value="'+mode+'"]');
  const applyPermission=()=>d().querySelector('.dialog-footer .primary');
  check(d().open&&choice('full').checked&&applyPermission().disabled&&leftovers(d()).length===0,'English picker with current mode');
  choice('ask').click();renderMain();
  check(choice('ask').checked&&updates.length===0,'refresh preserves unapplied choice');
  d().querySelector('.dialog-footer button').click();
  check(!d().open&&updates.length===0,'cancelling keeps original mode');
  perm().click();choice('manual').click();applyPermission().click();await settle();
  check(!d().open&&updates.length===1&&updates[0].method==='POST'&&updates[0].path==='/api/chats/c1/agents/lead/permissions'&&
   updates[0].body.permissions==='manual','only Apply changes the selected agent');
  api=async()=>{renderMain();throw Error('provider refused');};
  perm().click();choice('ask').click();applyPermission().click();await settle();
  check(d().open&&d().querySelector('.form-error').textContent==='provider refused'&&
   !perm().disabled&&!choice('ask').disabled&&perm().textContent==='Permissions: FA','refusal preserves confirmed mode and allows retry');
  d().close();
  member.permissionState={effective:'full',pending:'manual'};member.permissions='manual';renderMain();
  check(perm().textContent==='Permissions: FA → SA'&&perm().title.includes('next turn'),'show both current and scheduled mode');
  member.provider='claude';member.permissions='full';member.permissionState={effective:'auto'};
  member.permissionOptions=permissionOptions('claude',{full:'Blocked by local policy'});renderMain();
  check(perm().textContent==='Permissions: A!'&&perm().title.includes('Full access')&&perm().title.includes('Blocked by local policy'),'actual Claude mode, request and reason');
  perm().click();
  check(choice('auto').checked&&choice('full').disabled&&d().innerText.includes('Blocked by local policy'),'unavailable mode explained in dialog');
  d().close();delete member.permissionOptions;
  member.provider='opencode';member.permissions='ask';member.state='stopped';delete member.permissionState;renderMain();
  check(perm().textContent==='Permissions: CA'&&perm().title.includes('next start'),'stopped agent shows the saved mode');
  member.coordinator=false;renderMain();
  check(document.querySelector('.agent-tab small').textContent==='OpenCode','OpenCode tab names the provider');
  member.coordinator=true;
  member.provider='codex';member.permissions='full';member.state='idle';api=previous;renderMain();
 }
 editChat(null,'p1');found=leftovers(d());check(d().open&&found.length===0,'new team form in English: '+ascii(found.slice(0,8)));d().close();
 selectedChat=null;renderMain();document.querySelector('.rail-actions').lastElementChild.click();
 found=leftovers(d());check(d().open&&found.length===0,'project settings in English: '+ascii(found.slice(0,8)));d().close();
 selectedChat='c1';renderMain();document.querySelector('.rail-actions').lastElementChild.click();
 const name=d().querySelector('[aria-label="'+t('ui.chatSettings.name')+'"]');check(name&&name.value==='Чат один','chat settings open with the stored name');
 found=leftovers(d());check(found.length===0,'chat and appearance settings in English: '+ascii(found.slice(0,8)));
 name.value='Несохранённое имя';name.dispatchEvent(new Event('input',{bubbles:true}));
 await changeLanguage('ru');
 check(document.documentElement.lang==='ru'&&d().open&&name.isConnected&&name.value==='Несохранённое имя','an open form keeps what the owner typed');
 check(state.chats[0].name==='Чат один','the switch saves nothing from the form');d().close();
 failLanguage=true;switchButton('en').click();await settle();
 check(document.documentElement.lang==='ru'&&switchButton('ru').getAttribute('aria-pressed')==='true','a failed save keeps the current language');
 check(!document.querySelector('#toast').hidden&&document.querySelector('#toast').textContent.includes('disk is read-only')&&!switchButton('en').disabled,'the failure is shown and the switch is usable');
 // The service group is named by its kind in the window language: the sidebar, its page and a neighbour's catalog.
 // An owner's project with the same name, the stored names and the IDs stay as they are.
 failLanguage=false;
 const rows=()=>[...document.querySelectorAll('.project-row')].map(n=>({control:Boolean(n.closest('.control-project')),text:n.textContent}));
 const heading=id=>{selectedChat=null;selectedProject=id;renderMain();return document.querySelector('.page-heading h1').textContent;};
 const remoteGroups=async()=>{await showChatLink(state.chats[0]);const labels=[...d().querySelectorAll('optgroup')].map(g=>g.label);d().close();return labels;};
 for(const [language,control,linked] of [['en','Application control','Application control · service group'],['ru','Управление программой','Управление программой · служебная группа']]){
  await changeLanguage(language);check(document.documentElement.lang===language&&t('ui.project.control')===control,'the window is in '+language);
  const shown=rows();
  check(shown.length===3&&shown[0].control&&shown[0].text===control,'the service group row reads '+ascii(control));
  check(!shown[1].control&&shown[1].text==='Проект'&&!shown[2].control&&shown[2].text==='Управление программой','owner projects keep their names in '+language);
  check(heading('pc')===control,'the service group page is named '+ascii(control));
  found=leftovers(document.body);check(language==='ru'||found.length===0,'no Russian labels on the service group page: '+ascii(found.slice(0,8)));
  check(heading('p2')==='Управление программой','an owner project page with the same name keeps it in '+language);
  const groups=await remoteGroups();
  check(groups.length===2&&groups[0]===linked&&groups[1]==='Управление программой','a neighbour catalog names its service group '+ascii(groups[0])+' and keeps an owner project name');
 }
 check(JSON.stringify(state.projects)===storedProjects,'stored project names, kinds and IDs are unchanged');
 check(requests.every(r=>r.path==='/api/settings/language'&&r.method==='PATCH'||r.path==='/api/command'&&r.body.operation==='machine.status'),'the window only saved the language and read the machine status');
 // A new team's coordinator template is filled once in the window language and is then the owner's text: a language
 // switch keeps it, an edited or copied team keeps its stored prompt even if it equals the former Russian default,
 // and a new agent starts empty.
 const oldDefault='Координируй работу команды. Общайся с владельцем, распределяй задачи и собирай результаты.';
 const english="Coordinate the team's work. Communicate with the owner, assign tasks, and collect the results.";
 const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
 const prompts=()=>[...d().querySelectorAll('.team-card textarea')].map(n=>n.value);
 const type=(index,text)=>{const n=d().querySelectorAll('.team-card textarea')[index];n.value=text;n.dispatchEvent(new Event('input',{bubbles:true}));};
 const save=async()=>{const before=saved.length;d().querySelector('.dialog-footer .button.primary').click();await settle();
  if(saved.length!==before+1||d().open)throw new Error('the form was not saved: '+(d().querySelector('.form-error')?.textContent||''));return saved.at(-1);};
 const newTeam=()=>{editChat(null,'p1');d().querySelector('.dialog-body input').value='Team';};
 check(document.documentElement.lang==='ru'&&t('ui.team.coordinatorPrompt')===oldDefault,'the Russian template is the former default');
 newTeam();check(same(prompts(),[oldDefault]),'a new Russian form offers the Russian template');
 let sent=await save();
 check(sent.method==='POST'&&sent.path==='/api/chats'&&sent.body.agents.length===1&&sent.body.agents[0].coordinator&&sent.body.agents[0].prompt===oldDefault,'the Russian team is saved with the visible template');
 await changeLanguage('en');
 newTeam();check(same(prompts(),[english]),'a new English form offers the English template');
 d().querySelector('.add-agent').click();check(same(prompts(),[english,'']),'an added agent gets no template');
 await changeLanguage('ru');
 check(document.documentElement.lang==='ru'&&d().open&&same(prompts(),[english,'']),'a language switch rewrites neither the filled template nor the empty prompt');
 d().querySelector('.team-card select').dispatchEvent(new Event('change'));check(same(prompts(),[english,'']),'a redrawn form keeps them in Russian');
 sent=await save();check(same(sent.body.agents.map(a=>a.prompt),[english,'']),'the open form saves what it shows');
 newTeam();check(same(prompts(),[oldDefault]),'the next new form follows the current language');
 d().querySelector('.add-agent').click();type(0,'');type(1,'Проверяй план.');
 await changeLanguage('en');check(d().open&&same(prompts(),['','Проверяй план.']),'a cleared template and the owner text survive a language switch');
 sent=await save();check(same(sent.body.agents.map(a=>a.prompt),['','Проверяй план.']),'a cleared template and the owner text are saved as they are');
 const stored=state.chats[1];stored.agents[0].prompt=oldDefault;const storedTeam=JSON.stringify(stored.agents);
 editChat(stored,'p1');check(same(prompts(),[oldDefault]),'an edited team shows its stored Russian prompt in English');
 sent=await save();check(sent.method==='PATCH'&&sent.path==='/api/chats/c2'&&sent.body.agents[0].prompt===oldDefault,'an edited team keeps its stored prompt');
 editChat(null,'p1',stored);check(same(prompts(),[oldDefault]),'a copied team shows the stored prompt');
 sent=await save();check(sent.method==='POST'&&sent.path==='/api/chats'&&sent.body.agents[0].prompt===oldDefault,'a copied team keeps the stored prompt');
 editChat(stored,'p1',null,true);check(same(prompts(),['']),'a new agent of a saved team has an empty prompt');
 sent=await save();check(sent.method==='POST'&&sent.path==='/api/chats/c2/agents'&&sent.body.prompt==='','the new agent is saved with an empty prompt');
 check(JSON.stringify(stored.agents)===storedTeam,'the forms leave the stored team as it is');
 check(requests.every(r=>r.path==='/api/settings/language'||r.path==='/api/command'||teamPaths.includes(r.path)),'the window sent only the language, the machine status and the saved forms');
 // The control agent the program named (defaultName) reads in the window language; its stored name, a name the owner
 // gave, a controller without the mark and ordinary agents stay as written, and a language switch saves nothing.
 const controller={id:'controller',name:'Управляющий агент',defaultName:true,provider:'codex',model:'test-model',effort:'high',permissions:'full',coordinator:true,state:'stopped'};
 const cc=state.chats[2];cc.state='stopped';cc.agents=[controller];
 const nameField=()=>d().querySelector('.team-card input:not([type="radio"])');
 const rename=text=>{const n=nameField();n.value=text;n.dispatchEvent(new Event('input',{bubbles:true}));};
 const sentName=s=>({name:s.body.agents[0].name,defaultName:s.body.agents[0].defaultName});
 const showController=()=>{selectedProject='pc';selectedChat='cc';selectedAgent='controller';events=[{chatId:'cc',agentId:'controller',seq:1,type:'text',data:{itemId:'r1',done:true,text:'Ready.'}}];renderSidebar();renderMain();};
 const shown=()=>{const tab=document.querySelector('.agent-tab'),input=document.querySelector('#message-input');
  return {tab:tab.querySelector('strong').textContent,label:tab.getAttribute('aria-label').split(':')[0],avatar:tab.querySelector('.avatar').textContent,
   author:document.querySelector('.message.assistant .message-meta strong')?.textContent,placeholder:input?.getAttribute('placeholder'),input:input?.getAttribute('aria-label')};};
 await changeLanguage('en');showController();let view=shown();
 check(view.tab==='Control agent'&&view.label==='Control agent'&&view.avatar==='CO'&&view.author==='Control agent','the tab, avatar and transcript name the control agent in English: '+ascii(view));
 check(view.placeholder?.includes('Control agent')&&view.input?.includes('Control agent'),'the composer names it in English: '+ascii(view));
 found=leftovers(document.body);check(found.length===0,'no Russian labels on the control agent page: '+ascii(found.slice(0,8)));
 const card=()=>{selectedChat=null;selectedProject='pc';renderMain();const n=document.querySelector('.chat-card');return {text:n.querySelector('.chat-card-head p').textContent,avatar:n.querySelector('.mini-avatar').textContent};};
 let shownCard=card();check(shownCard.text.endsWith(' · Control agent')&&shownCard.avatar==='CO','the project card names the control agent in English: '+ascii(shownCard));
 found=leftovers(document.body);check(found.length===0,'no Russian labels on the service group page with its control agent: '+ascii(found.slice(0,8)));
 // The delivery window reads the roster of the shared chat, which holds the stored name; refreshes keep the window name.
 // A closed dialog can remain in the DOM until its queued close event.
 const box=()=>document.querySelector('.delivery-dialog[open]');
 const deliveryNames=async count=>{for(let n=0;n<300&&(box()?.querySelectorAll('.delivery-message').length??0)<count;n++)await sleep(10);
  return {from:[...box().querySelectorAll('.delivery-message-heading strong')].map(n=>n.textContent),to:[...box().querySelectorAll('.delivery-recipient')].map(n=>n.textContent.split(' · ')[0])};};
 delivery={participants:[{id:'controller',name:'Управляющий агент'},{id:'guest-1',name:'Внешний гость'}],total:1,
  messages:[{id:'m1',from:'controller',type:'status',at:'2026-12-05T08:00:00Z',thread:'t1',text:'Ready.',truncated:true,bodySha:'sample',recipients:[{id:'guest-1',status:'received',reason:'read'}]}]};
 showController();openDelivery(cc);let names=await deliveryNames(1);
 check(box().querySelectorAll('.delivery-message .message-actions button').length===4,'four actions on an agent-to-agent message');
 {
   let reads=0,finish; const files=[];
   readOriginal=()=>{reads++;return new Promise(resolve=>{finish=resolve;});};
   window.__agentsChatSave=true;
   window.saveMessageInDesktop=async(format,data)=>{files.push({format,data});return true;};
   try{
     const bar=box().querySelector('.delivery-message .message-actions');
     bar.children[2].click();bar.children[3].click();
     check(reads===1,'both file actions share one original while it loads');
     finish({body:'Ready. **Full**'});
     await sleep(10);
     check(files.length===2&&files[0].data==='Ready. Full'&&files[1].data.includes('<strong>Full</strong>'),'both actions use the full message');
     bar.children[2].click();
     check(reads===2,'a later request validates the original again');
     finish({body:'Ready. **Full**'});await sleep(10);
   }finally{delete window.__agentsChatSave;delete window.saveMessageInDesktop;}
 }
 check(same(names,{from:['Control agent'],to:['Внешний гость']}),'the delivery window names the control agent in English and keeps a guest name: '+ascii(names));
 delivery.messages.unshift({id:'m2',from:'guest-1',type:'answer',at:'2026-12-05T08:05:00Z',thread:'t1',text:'Ok.',recipients:[{id:'controller',status:'pending',reason:'due'}]});delivery.total=2;
 box().querySelector('.dialog-footer button').click();names=await deliveryNames(2);
 check(same(names,{from:['Control agent','Внешний гость'],to:['Внешний гость','Control agent']}),'a refreshed delivery window keeps both: '+ascii(names));
 box().close();
 editChat(cc);check(nameField().value==='Control agent','the team form shows the program name in English');
 sent=await save();check(sent.method==='PATCH'&&sent.path==='/api/chats/cc'&&same(sentName(sent),{name:'Управляющий агент',defaultName:true}),'a save without a rename sends the stored name with the mark');
 editChat(cc);await changeLanguage('ru');check(d().open&&nameField().value==='Control agent','an open form keeps its text across a language switch');
 sent=await save();check(same(sentName(sent),{name:'Управляющий агент',defaultName:true}),'saved untouched, it still sends the stored name with the mark');
 showController();view=shown();check(view.tab==='Управляющий агент'&&view.avatar==='УП'&&view.author==='Управляющий агент','the same agent reads Управляющий агент in Russian');
 shownCard=card();check(shownCard.text.endsWith(' · Управляющий агент')&&shownCard.avatar==='УП','the project card names it in Russian');
 editChat(cc);check(nameField().value==='Управляющий агент','the Russian form shows the Russian name');
 rename('Управляющий агент');sent=await save();check(same(sentName(sent),{name:'Управляющий агент',defaultName:false}),'retyping the same text is an explicit rename');
 await changeLanguage('en');editChat(cc);rename('Control agent');sent=await save();
 check(same(sentName(sent),{name:'Control agent',defaultName:false}),'a typed translation becomes the owner name');
 editChat(cc);rename('Мой контроллер');sent=await save();check(same(sentName(sent),{name:'Мой контроллер',defaultName:false}),'a new name becomes the owner name');
 check(cc.agents[0].name==='Управляющий агент'&&cc.agents[0].defaultName===true,'the forms leave the stored agent as it is');
 for(const name of ['Мой контроллер','Пример · Control','Управляющий агент']){
  cc.agents=[{...controller,name,defaultName:undefined}];showController();view=shown();
  check(view.tab===name&&view.author===name&&card().text.endsWith(' · '+name),'a controller without the mark keeps '+ascii(name)+' in English');
  editChat(cc);check(nameField().value===name,'its form shows '+ascii(name));
  sent=await save();check(same(sentName(sent),{name}),'and saves it without a mark');
 }
 cc.agents=[{...controller,coordinator:false}];check(card().text.endsWith(' · '+t('ui.team.coordinator')),'a card without a coordinator keeps the generic label');
 selectedProject='p1';selectedChat='c1';selectedAgent='lead';renderMain();
 check(document.querySelector('.agent-tab strong').textContent==='Координатор','an ordinary agent keeps its name in English');
 editChat(null,'p1',{...state.chats[0],agents:[{...member,defaultName:true}]});check(nameField().value==='Координатор','a copied team shows the stored name');
 sent=await save();check(sent.method==='POST'&&sent.path==='/api/chats'&&sent.body.agents[0].defaultName===undefined,'a copy carries no mark');
 const savedBefore=saved.length;await changeLanguage('ru');await changeLanguage('en');check(saved.length===savedBefore,'a language switch saves no team');
 check(requests.every(r=>r.path==='/api/settings/language'||r.path==='/api/command'||teamPaths.includes(r.path)||
   (r.path==='/api/chats/cc/delivery'||r.path==='/api/chats/cc/delivery?body=sample')&&r.method==='GET'),'the window sent only the language, the machine status, the saved forms and delivery reads');
 const previousApi=api, resumes=[];
 api=async(path,method,body)=>{
  if(path==='/api/chats/cc/delivery'&&method==='POST'){
   resumes.push(body);delete delivery.pickupFailures;
   delivery.messages[0].recipients[0].reason='due';
   return {checking:true};
  }
  return previousApi(path,method,body);
 };
 for(const [lang,name,action] of [['ru','Управляющий агент','Возобновить доставку'],['en','Control agent','Resume delivery']]){
  await changeLanguage(lang);
  const request={agentId:'controller',resume:true,key:'failure-'+lang};
  delivery.pickupFailures=[{agentId:'controller',code:'EPERM',retry:request}];
  delivery.messages[0].recipients[0].reason='pickupFailed';
  openDelivery(cc);await deliveryNames(2);
  const warning=box().querySelector('.delivery-paused');
  check(warning?.textContent.includes(name)&&warning.textContent.includes('EPERM')&&warning.querySelector('button').textContent===action,'delivery warning and action in '+lang);
  check(box().querySelector('.delivery-recipient.pending').textContent.includes(t('ui.delivery.pickupFailed')),'pending row explains the write error');
  warning.querySelector('button').click();
  for(let n=0;n<100&&warning.isConnected;n++)await sleep(10);
  check(!warning.isConnected&&same(resumes.at(-1),request),'resume submits the exact current failure and refreshes');
  box().close();
 }
 check(resumes.length===2,'one request per click');
 const samples=[[0,0],[100,100],[900,0],[200,25]];
 const usageReads=[],otherReads=[];
 let unavailable=false;
 api=async path=>{
  if(!path.includes('/token-usage?')){otherReads.push(path);throw Error('unexpected request '+path);}
  const filtered=path.includes('unassigned=1');
  usageReads.push(filtered);
  if(filtered&&unavailable)throw Object.assign(Error('storage unavailable'),{code:'conflict'});
  const rows=samples.map(([input,cached],i)=>({number:4-i,input,cached,output:100,turnRef:i===3?null:{endSeq:4-i},
   cost:i===0?{source:'standard-20261213',unit:'credits',amount:1}:null,
   task:i||unavailable?undefined:{id:'qa',title:'QA',mixed:true,extra:1}}));
  return {turns:4,measured:4,taskRevision:unavailable?null:0,input:1200,cached:125,output:400,rows:filtered?rows.slice(1):rows};
 };
 showController();openTokenUsage(cc,cc.agents[0]);await sleep(10);
 const stats=document.querySelector('.token-dialog');
 check(stats.querySelector('.task-badge').textContent==='QA · Mixed · +1'&&stats.textContent.includes('Unassigned')&&stats.textContent.includes('Add to task'),'task badge, filter and action use English');
 check(stats.querySelector('.token-summary > :nth-child(3)').textContent==='Cache share10.4%','cache share uses total cached divided by total input');
 check(same([...stats.querySelectorAll('tbody tr')].map(row=>row.cells[4].textContent),['—','100%','0%','12.5%']),'per-turn cache shares include zero input and exclude output');
 const headers=[...stats.querySelectorAll('thead th')],tip=stats.querySelector('.token-hint');
 const helpKeys=['turn','finished','input','cached','cacheShare','output','reasoning','fresh','total','cost','model','task'];
 check(headers.length===helpKeys.length&&headers.every((h,i)=>h.getAttribute('aria-description')===t('ui.tokenHelp.'+helpKeys[i])),
   'each column explains its own metric');
 const hover=async(node,key,x,extra='')=>{
   node.dispatchEvent(new PointerEvent('pointerover',{bubbles:true,pointerType:'mouse',clientX:x}));
   await sleep(460);
   const r=tip.getBoundingClientRect();
   check(!tip.hidden&&tip.textContent===t('ui.tokenHelp.'+key)+extra&&r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight,
     'visible token help for '+key);
 };
 const [linked,free,last,unreadable]=stats.querySelectorAll('tbody tr');
 await hover(headers[0],'turn',5);
 await hover(headers[11],'task',innerWidth-5);
 await hover(linked.cells[2],'openTask',500);
 await hover(linked.cells[9],'openTask',800,'\\n'+t('ui.tokenHelp.costSource',{source:'standard-20261213'}));
 await hover(free.cells[3],'openTurn',500);
 stats.querySelector('.token-list').dispatchEvent(new Event('scroll'));
 check(tip.hidden,'scroll dismisses the row hint');
 const marked=()=>[...stats.querySelectorAll('tbody input')].map(b=>b.checked);
 const here=row=>stats.querySelectorAll('tr[aria-current=true]').length===1&&row.matches('[aria-current=true]');
 unreadable.cells[1].click();
 check(here(unreadable)&&unreadable.getAttribute('aria-description')===t('ui.tokenHelp.unavailable')&&
   stats.querySelector('.dialog-footer .primary').disabled&&unreadable.querySelector('input').disabled,'unavailable rows do not promise a dialogue');
 linked.cells[4].click();
 check(here(linked)&&!marked().some(Boolean)&&!stats.querySelector('.dialog-footer .primary').disabled,'ordinary click highlights only');
 free.cells[0].dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true,shiftKey:true}));
 await sleep(160);
 check(here(free)&&!marked().some(Boolean)&&!otherReads.length&&usageReads.length===1,'hover and modified row clicks never request a selection');
 const newer=stats.querySelector('.selection-new');
 const priorUsage=currentAgent().tokenUsage;
 currentAgent().tokenUsage={turns:5};tokenRefresh();
 check(!newer.hidden&&here(free)&&usageReads.length===1,'highlighted turn announces newer history without refetching');
 currentAgent().tokenUsage=priorUsage;
 tasksChanged(cc.id,1);tasksChanged(cc.id,2);
 check(here(free)&&usageReads.length===1,'task updates preserve a highlighted row without reloading');
 const checkbox=row=>row.querySelector('input');
 checkbox(linked).click();checkbox(last).click();
 free.cells[1].click();
 check(here(free)&&same(marked(),[true,false,true,false]),'checked rows stay checked when the highlight moves');
 checkbox(linked).click();
 check(here(linked)&&same(marked(),[false,false,true,false]),'unchecking also highlights the clicked row');
 checkbox(last).dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:true}));
 check(here(last)&&same(marked(),[true,true,true,false]),'shift-click on a checkbox selects a range');
 last.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true}));
 check(here(free)&&same(marked(),[true,true,true,false]),'moving by keyboard leaves checks intact');
 free.dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true}));
 check(same(marked(),[true,false,true,false]),'space toggles just the current row');
 stats.querySelector('.selection-bar button:last-child').click();
 check(here(free)&&!marked().some(Boolean),'clearing the selection keeps the active row');
 const filter=stats.querySelector('.token-tools label:last-child input');
 filter.click();await sleep(10);
 check(stats.querySelectorAll('tbody tr').length===3,'unassigned filter is active');
 stats.querySelector('tbody input').click();
 unavailable=true;tasksChanged(cc.id);await sleep(10);
 check(!newer.hidden&&usageReads.length===2,'task changes preserve the filtered checkbox');
 newer.click();await sleep(10);
 check(same(usageReads,[false,true,true,false]),'reconnect retries a failed filter once without filtering');
 check(!filter.checked&&filter.disabled&&stats.querySelector('.token-note').textContent.includes(t('errors.tasks.storage')),'unavailable task data disables the filter and explains why');
 check(stats.querySelectorAll('tbody tr').length===4&&stats.querySelector('tbody tr:nth-child(2) input').checked,'ordinary statistics restore the selected turn by key');
 unavailable=false;tasksChanged(cc.id);await sleep(10);
 newer.click();await sleep(10);
 check(!filter.disabled,'a later successful read re-enables the filter');
 const ordinaryApi=api;
 const beforeRefresh=stats.querySelector('tr[aria-current=true]');
 check(beforeRefresh?.rowIndex===2,'refresh restores the highlighted turn by key');
 beforeRefresh.querySelector('input').click();
 const scroller=stats.querySelector('.token-list');
 scroller.style.maxHeight='68px';scroller.scrollTop=30;
 const savedTop=scroller.scrollTop;
 check(savedTop>0&&!marked().some(Boolean),'highlight without any checkbox in a scrolled list');
 let releaseRead,readCount=0;
 api=path=>new Promise(resolve=>{readCount++;releaseRead=async()=>resolve(await ordinaryApi(path));});
 newer.click();tasksChanged(cc.id,3);tasksChanged(cc.id,4);tokenRefresh();
 check(readCount===1&&here(beforeRefresh),'in-flight refresh preserves visible rows and avoids duplicate reads');
 await releaseRead();await sleep(20);
 check(!newer.hidden&&stats.querySelector('tr[aria-current=true]')?.rowIndex===2&&scroller.scrollTop===savedTop,'old response preserves scroll and announces the newer revision');
 api=async()=>{throw Error('offline');};
 newer.click();await sleep(20);
 check(stats.querySelector('tr[aria-current=true]')?.rowIndex===2&&!newer.hidden,'a failed refresh keeps the active turn');
 let rejectOld;
 api=()=>new Promise((resolve,reject)=>{rejectOld=reject;});
 filter.click();
 api=ordinaryApi;tasksChanged(cc.id);await sleep(10);
 rejectOld(Error('late error'));await sleep(10);
 check(filter.checked&&stats.querySelectorAll('tbody tr').length===3,'an obsolete failure does not clear the recovered filter');
 const includeAll=stats.querySelector('.token-tools label:first-of-type input');
 const earlier=stats.querySelector('.dialog-footer button');
 const pages=[];
 api=async path=>{
   const q=new URL(path,'http://localhost').searchParams;
   const scope=q.get('scope'),unassigned=q.has('unassigned'),cursor=q.get('before');
   pages.push([scope,unassigned,cursor]);
   if(scope==='all'||!unassigned)throw Error('offline');
   const data=await ordinaryApi(path);
   return {...data,rows:cursor?data.rows.slice(1):data.rows.slice(0,1),before:cursor?null:'page-two'};
 };
 newer.click();await sleep(15);
 check(!earlier.hidden&&stats.querySelectorAll('tbody tr').length===1,'first filtered page has a continuation');
 for(const control of [includeAll,filter]){
   control.click();await sleep(15);
   check(!includeAll.checked&&filter.checked&&!earlier.disabled,'failed filter restores the visible scope and enables continuation');
 }
 earlier.click();await sleep(15);
 check(same(pages,[['measured',true,null],['all',true,null],['measured',false,null],['measured',true,'page-two']])&&
   same([...stats.querySelectorAll('tbody tr')].map(tr=>tr.cells[0].textContent),['3','2','1']),
   'continuation after filter errors uses the cursor with the displayed filters and adds unique rows');
 const firstClosed=new Promise(resolve=>stats.addEventListener('close',resolve,{once:true}));
 stats.close();
 api=ordinaryApi;
 openTokenUsage(cc,cc.agents[0]);await firstClosed;
 check(typeof tokenRefresh==='function','late close cannot detach refresh from the new token window');
 const idleUsage=document.querySelector('.token-dialog[open]');
 const retryUsage=idleUsage.querySelector('.selection-new');
 let failedReads=0;
 api=async()=>{failedReads++;throw Error('offline');};
 currentAgent().tokenUsage={turns:5};
 for(let i=0;i<5;i++){tokenRefresh();await sleep(0);}
 check(failedReads===1&&!retryUsage.hidden&&idleUsage.querySelectorAll('tbody tr').length===4,
   'one failed refresh for five identical idle states, got '+failedReads);
 tasksChanged(cc.id,3);await sleep(0);
 tasksChanged(cc.id,3);tokenRefresh();await sleep(0);
 check(failedReads===2,'a newer revision allows exactly one new attempt');
 currentAgent().tokenUsage={turns:6};tokenRefresh();await sleep(0);
 tokenRefresh();await sleep(0);
 check(failedReads===3,'a new turn allows exactly one new attempt');
 tasksChanged(cc.id);await sleep(0);
 check(failedReads===4,'reconnect can retry the same revision');
 api=async path=>({...await ordinaryApi(path),taskRevision:3,turns:6});
 retryUsage.click();await sleep(10);
 check(retryUsage.hidden&&idleUsage.querySelectorAll('tbody tr').length===4,'manual refresh recovers after a failed automatic read');
 currentAgent().tokenUsage=priorUsage;
 idleUsage.close();await sleep(10);
 // A task revision can arrive before the very GET that triggered it returns.
 const taskCalls=[];
 const entry={id:'qa',title:'QA',parent:'top',decision:'unrated',created:'2026-12-19T12:00:00Z'};
 const totals={selected:0,measured:0,outcomes:{},costs:[]};
 const page={revision:2,task:entry,titles:{top:'Parent task'},rows:[],summary:totals,own:totals,groups:[]};
 let releaseFirst,nextTaskApi;
 api=async path=>{
   if(nextTaskApi)return nextTaskApi(path);
   const q=new URL(path,'http://localhost').searchParams;
   if(q.has('taskId')&&q.get('card')!=='1')throw Error('missing card metadata');
   taskCalls.push(q.get('taskId'));
   if(taskCalls.length===1)return new Promise(resolve=>{releaseFirst=resolve;});
   if(q.get('taskId')==='qa')return page;
   if(q.get('revision')!=='2')throw Error('missing revision');
   return {revision:2,summary:totals,unassigned:totals,rows:[
     {...entry,summary:totals},{id:'top',title:'Parent task',parent:null,summary:totals,decision:'unrated'}]};
 };
 const cardWindow=openTasks(cc,{initial:'qa'});
 for(let i=0;i<5;i++)tasksChanged(cc.id,2);
 check(taskCalls.length===2,'one reload for five pending notifications of the same revision, total reads '+taskCalls.length);
 await sleep(30);
 releaseFirst({...page,revision:1,task:{...entry,title:'Outdated'}});await sleep(30);
 check(same(taskCalls,['qa','qa'])&&cardWindow.querySelector('h2').textContent==='QA · qa'&&
   cardWindow.textContent.includes('Parent task · top'),'a refresh during direct open preserves the ID without listing tasks');
 const cardButton=label=>[...cardWindow.querySelectorAll('button')].find(b=>b.textContent===label);
 cardButton('Requirements changed').click();await sleep(20);
 const oneField=cardWindow.ownerDocument.querySelector('.task-short[open]');
 check(taskCalls.length===2&&oneField.querySelector('input'),'a note needs no task directory');
 oneField.close();await sleep(20);
 cardButton('Edit task').click();await sleep(30);
 const editWindow=document.querySelector('.task-short[open]');
 check(same(taskCalls,['qa','qa',null])&&editWindow.querySelector('select').value==='top',
   'edit obtains the complete directory for the displayed revision on demand');
 editWindow.close();await sleep(10);
 cardButton('All tasks').click();await sleep(30);
 check(taskCalls.length===3&&cardWindow.querySelectorAll('.task-name').length===2,'back uses the already loaded directory');
 let rejectCard,removed=false,conflicts=0,cardRevision=3;
 const navigation=[];
 nextTaskApi=async path=>{
   const q=new URL(path,'http://localhost').searchParams;
   navigation.push(q.get('taskId'));
   if(!q.has('taskId')){
     const directory=[{...entry,summary:totals},{id:'top',title:'Parent task',parent:null,summary:totals,decision:'unrated'}];
     const offset=Number(q.get('offset'));
     return {revision:removed?5:cardRevision,summary:totals,unassigned:totals,rows:removed?[]:directory.slice(offset,offset+1),
       next:removed||offset?null:1};
   }
   if(conflicts>0){conflicts--;throw Object.assign(Error('task revision changed'),{code:'conflict'});}
   if(removed)throw Object.assign(Error('deleted'),{code:'conflict'});
   if(!rejectCard)return new Promise((_,reject)=>{rejectCard=reject;});
   if(q.has('revision')&&Number(q.get('revision'))!==cardRevision)throw Error('stale revision');
   return {...page,revision:cardRevision};
 };
 const openQa=()=>[...cardWindow.querySelectorAll('.task-name')].find(n=>n.textContent.includes('QA')).click();
 openQa();tasksChanged(cc.id,3);tasksChanged(cc.id,3);await sleep(20);
 check(same(navigation,['qa','qa']),'duplicate revision preserves the in-flight card read');
 rejectCard(Object.assign(Error('stale selection'),{code:'conflict'}));await sleep(10);
 check(cardWindow.querySelector('h2').textContent==='QA · qa','task notification retains an in-flight navigation from the list');
 cardButton('All tasks').click();await sleep(20);
 cardWindow.querySelector('.task-node input').click();
 tasksChanged(cc.id,4);openQa();await sleep(10);
 cardButton('All tasks').click();await sleep(20);
 check(cardWindow.querySelector('.task-node input').checked,'opening a direct card does not forget list grouping');
 navigation.length=0;conflicts=1;cardRevision=4;
 openQa();await sleep(25);
 check(cardWindow.querySelector('h2').textContent==='QA · qa'&&same(navigation,['qa','qa']),
   'a stale catalog revision triggers one direct card read without either directory page');
 navigation.length=0;conflicts=2;
 cardButton('Refresh').click();await sleep(25);
 check(cardWindow.querySelector('h2').textContent==='QA · qa'&&cardWindow.textContent.includes('task revision changed')&&
   same(navigation,['qa',null,null,'qa']),'a repeated conflict checks both directory pages and reports the failure without looping');
 cardButton('All tasks').click();await sleep(20);
 check(cardWindow.querySelector('.task-node input').checked,'verified navigation still retains the grouping');
 openQa();await sleep(10);removed=true;
 cardButton('Refresh').click();await sleep(20);
 check(!cardWindow.textContent.includes('QA · qa')&&!cardWindow.querySelector('.task-name'),'refresh of a deleted task returns to the list');
 cardWindow.close();
 }catch(error){out.error=String(error.stack);}
 window.__result=JSON.stringify(out);document.title='done';
})();`;
  const html = read('src/editor/ui/index.html').replace('<script type="module" src="/app.js"></script>', '')
    .replace('<link rel="stylesheet" href="/style.css" />', '<style>' + editorStyles() + '</style>')
    .replace('</body>', '<script>' + support + app + checks + '</script></body>');
  writeFileSync(join(temp, 'page.html'), html);
  // Reuse the native test host's off-screen, non-activating WebView setup.
  let ps = read('test/editor/fixtures/composer.ps1');
  const a = ps.indexOf('$app = '), b = ps.indexOf('$form = ', a);
  ps = ps.slice(0, a) + "$html = [IO.File]::ReadAllText((Join-Path $Scratch 'page.html'))\n" + ps.slice(b);
  ps = ps.replace('Drawing.Size(800, 600)', 'Drawing.Size(1280, 1000)');
  writeFileSync(join(temp, 'probe.ps1'), '\uFEFF' + ps);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(temp, 'probe.ps1'), '-Root', root, '-Scratch', temp, '-Executable', executable], {
    windowsHide: true, encoding: 'utf8', timeout: 70000, env: { ...process.env, TEMP: temp, TMP: temp },
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const out = JSON.parse(result.stdout); assert.equal(out.error, undefined, JSON.stringify(out));
  assert.ok(out.checks.length >= 20, JSON.stringify(out));
});
