// Machines in the editor GUI, in a real WebView2 page: identity, invitation, acceptance, revocation, the chat
// link with the neighbour's catalog, pause/resume, and that the status is re-read only while a dialog waits.
// The application runs against an in-page model of /api/command; no host, no Telegram.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { scratch, cleanup } from '../core/helpers.mjs';
import { prepareDesktop } from '../../src/editor/native/desktop.mjs';
import { i18nSupport } from './fixtures/ui-i18n.mjs';

test('machines window and chat link: names not UUIDs, invitation only in its field, polling only while waiting', {
  skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 120000,
}, async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url)), temp = scratch('achat-machines-ui');
  t.after(() => cleanup(temp));
  const executable = await prepareDesktop(temp);
  const read = file => readFileSync(join(root, file), 'utf8');
  const moduleSource = (file, names) => `const {${names}} = (()=>{${read('src/editor/' + file).replace(/^import .*;\r?\n/gm, '').replace(/\bexport /g, '')}\nreturn {${names}};})();`;
  const support = i18nSupport() + moduleSource('ui/appearance.js', 'DEFAULT_APPEARANCE,COLOR_PRESETS,FONT_OPTIONS,FONT_MIN,FONT_MAX,normalizeAppearance,appearanceColors,applyAppearance,contrast')
    + moduleSource('ui/attachments.js', 'AttachmentDrafts,attachmentCaption,previewUrl,setAttachmentKey')
    + moduleSource('permissions.mjs', 'canonicalPermission,permissionOptions') + moduleSource('ui/links.js', 'parseLinks');
  const app = read('src/editor/ui/app.js').replace(/^import .*;\r?\n/gm, '').replace(/boot\(\);\s*$/, '');
  const checks = `
(async()=>{
 const out={checks:[]};
 function check(value,message){if(!value)throw new Error(message);out.checks.push(message);}
 const sleep=ms=>new Promise(r=>setTimeout(r,ms));
 const waitFor=async(cond,what,ms=4000)=>{const end=Date.now()+ms;while(Date.now()<end){if(cond())return;await sleep(20);}throw new Error('timed out: '+what);};
 if(!crypto.randomUUID){let n=0;crypto.randomUUID=()=>String(++n).padStart(8,'0')+'-0000-4000-8000-000000000000';}
 const d=()=>document.querySelector('#editor-dialog');
 const control=label=>d().querySelector('[aria-label="'+label+'"]');
 const buttons=()=>[...document.querySelectorAll('#editor-dialog button')];
 const findButton=text=>buttons().find(b=>b.textContent===text);
 const click=text=>{const b=findButton(text);if(!b)throw new Error('no button '+text+' in: '+d().textContent.slice(0,400));b.click();};
 const input=(label,value)=>{const n=control(label);n.value=value;n.dispatchEvent(new Event('input',{bubbles:true}));return n;};
 const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
 try{
 const member={id:'lead',name:'Координатор',provider:'codex',model:'m',effort:'high',permissions:'full',coordinator:true,state:'idle'};
 state={appearance:{...DEFAULT_APPEARANCE},projects:[{id:'p1',name:'Проект',paths:['P:/Work']}],chats:[{id:'c1',projectId:'p1',name:'Чат один',state:'stopped',agents:[member]}],providers:[]};
 const INVITE='achat-invite:'+'Q'.repeat(300);
 const model={identity:{installationId:uuid(1),address:null,displayName:null},peers:[],links:[],operations:[],transport:{online:true}};
 const requests=[],fail={};let next=10;
 api=async(path,method,body)=>{
  requests.push({path,method,body:JSON.parse(JSON.stringify(body??null))});
  if(path!=='/api/command')throw new Error('unexpected '+path);
  const {operation,args={}}=body;
  if(fail[operation]){const m=fail[operation];delete fail[operation];throw new Error(m);}
  const link=model.links.find(l=>l.chatId===args.chatId);
  switch(operation){
   case 'machine.status':return JSON.parse(JSON.stringify(model.error?{identity:null,peers:[],links:[],operations:[],transport:{online:false},error:model.error}:model));
   case 'machine.configure':if(args.address!==undefined)model.identity.address=args.address;model.identity.displayName=args.displayName;return {...model.identity};
   case 'machine.invite':model.peers.push({pairId:uuid(2),role:'issuer',state:'pending',scopes:[],createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+864e5).toISOString(),peer:null});return {text:INVITE,invitation:{pairId:uuid(2)}};
   case 'machine.accept':model.peers.push({pairId:uuid(3),role:'acceptor',state:'pending',scopes:[],expiresAt:new Date(Date.now()+864e5).toISOString(),peer:{installationId:uuid(4),address:'mac',displayName:'Домашний Mac',botId:1,username:'mac_test_bot'}});return {pairId:uuid(3),state:'pending'};
   case 'machine.revoke':{const p=model.peers.find(x=>x.pairId===args.pairId);p.state='revoked';return {pairId:p.pairId,state:'revoked'};}
   case 'machine.remote':model.operations.push({operationId:uuid(5),operation:'catalog',state:'pending'});return {operationId:uuid(5),state:'pending'};
   case 'bridge.link':{const op=uuid(next++);model.operations.push({operationId:op,pairId:args.pairId,operation:'conversation.prepare',state:'pending'});model.links.push({chatId:args.chatId,conversationId:uuid(next++),pairId:args.pairId,remoteChatId:args.remoteChatId,state:'preparing'});return {operationId:op,pairId:args.pairId,operation:'conversation.prepare',state:'pending'};}
   case 'bridge.cancel':model.links=model.links.filter(l=>l!==link);return {chatId:args.chatId,state:'cancelled'};
   case 'bridge.pause':Object.assign(link,{state:'paused',error:null});return {...link};
   case 'bridge.resume':Object.assign(link,{state:'active',error:null,reconciling:true});return {...link};
  }
  throw new Error('unknown operation '+operation);
 };
 const statusReads=()=>requests.filter(r=>r.body?.operation==='machine.status').length;
 const pageRefresh=refresh;
 refresh=async()=>{renderSidebar();renderMain();}; connectEvents=()=>{};
 selectedProject='p1';selectedChat='c1';selectedAgent='lead';connected=true;renderSidebar();renderMain();
 const sidebarButton=document.querySelector('#machines-button');
 check(sidebarButton&&sidebarButton.textContent.includes('Машины')&&sidebarButton.closest('.sidebar-bottom'),'compact Machines button in the sidebar settings area');
 check(![...document.querySelectorAll('.topbar-actions button')].some(b=>b.textContent.includes('Соединить')),'no chat link button without a ready neighbour');

 // Identity: name and address are separate; the address is checked before saving.
 sidebarButton.click();
 await waitFor(()=>d().open&&d().textContent.includes('Эта машина'),'machines dialog');
 check(control('Название машины')&&control('Адрес машины')&&control('Название машины')!==control('Адрес машины'),'name and address are separate fields');
 check(findButton('Создать приглашение').disabled,'no invitation before an address');
 input('Название машины','Рабочий компьютер');input('Адрес машины','Win!');click('Сохранить имя и адрес');await sleep(50);
 const addressError=[...d().querySelectorAll('p.form-error')].find(n=>n.textContent.startsWith('Адрес:'));
 check(!requests.some(r=>r.body?.operation==='machine.configure')&&addressError&&!addressError.hidden,'invalid address is refused in the form');
 input('Адрес машины','win');click('Сохранить имя и адрес');
 await waitFor(()=>model.identity.address==='win','configure');
 check(JSON.stringify(requests.find(r=>r.body?.operation==='machine.configure').body.args)===JSON.stringify({displayName:'Рабочий компьютер',address:'win'}),'configure sends name and address');

 // Invitation: shown in its field only.
 await waitFor(()=>!findButton('Создать приглашение').disabled,'invite enabled');
 click('Создать приглашение');
 await waitFor(()=>control('Приглашение для другой машины')?.value===INVITE,'invitation shown');
 check(control('Приглашение для другой машины').readOnly,'invitation field is read-only');
 check(!JSON.stringify(machines).includes(INVITE)&&!document.querySelector('#toast').textContent.includes(INVITE)&&!document.title.includes(INVITE),'invitation is not kept in the status, toast or title');
 check(d().textContent.includes('Приглашение без ответа')&&!d().textContent.includes(uuid(2)),'pending invitation listed without its UUID');
 check(control('Адрес машины').disabled,'address is fixed after the first invitation');

 // While something is pending, the status is re-read; never after the dialog closes.
 const before=statusReads();await sleep(2800);
 check(statusReads()>before,'pending invitation: status re-read while the dialog is open');
 check(control('Приглашение для другой машины')?.value===INVITE,'a timer redraw keeps the invitation in its field');
 input('Приглашение от другой машины','achat-invite:typed');await sleep(2700);
 check(control('Приглашение от другой машины').value==='achat-invite:typed','a timer redraw keeps what the owner typed');

 // Acceptance.
 click('Принять приглашение');
 await waitFor(()=>model.peers.length===2&&d().textContent.includes('Домашний Mac'),'accepted');
 check(requests.find(r=>r.body?.operation==='machine.accept').body.args.invitation==='achat-invite:typed'&&control('Приглашение от другой машины').value==='','accept sends the text and clears the field');
 check(d().textContent.includes('адрес mac')&&!d().textContent.includes(uuid(4))&&!d().textContent.includes(uuid(3)),'neighbour shown by name and address');

 // Revocation needs a second click.
 const cancel=buttons().find(b=>b.textContent==='Отменить');cancel.click();await sleep(30);
 check(!requests.some(r=>r.body?.operation==='machine.revoke')&&cancel.textContent==='Подтвердить отзыв','first click only asks to confirm');
 cancel.click();
 await waitFor(()=>model.peers[0].state==='revoked','revoked');
 check(requests.filter(r=>r.body?.operation==='machine.revoke').length===1&&requests.find(r=>r.body?.operation==='machine.revoke').body.args.pairId===uuid(2),'second click revokes that pair');

 d().close();await sleep(50);
 check(control('Приглашение для другой машины')?.value!==INVITE,'closing the dialog forgets the invitation');
 const closed=statusReads();await sleep(2800);
 check(statusReads()===closed,'no status polling with the dialog closed');

 // The neighbour confirmed: the chat gets its button.
 model.peers[1].state='ready';await loadMachines();
 const linkButton=[...document.querySelectorAll('.topbar-actions button')].find(b=>b.textContent==='Соединить с чатом');
 check(linkButton,'a re-read that sees a ready neighbour shows the chat button by itself');
 linkButton.click();
 await waitFor(()=>d().open&&d().textContent.includes('Связь с другой машиной'),'link dialog');
 check(control('Машина для связи').selectedOptions[0].textContent==='Домашний Mac · адрес mac','neighbour chosen by its name');
 fail['machine.remote']='Telegram недоступен';click('Запросить список чатов');
 await waitFor(()=>document.querySelector('#toast').textContent.includes('Telegram недоступен'),'network error shown');
 check(d().open&&state.chats.length===1,'a network error closes nothing and removes nothing');
 await waitFor(()=>findButton('Запросить список чатов')&&!findButton('Запросить список чатов').disabled,'request enabled again');
 click('Запросить список чатов');
 await waitFor(()=>d().textContent.includes('Ожидаем вторую машину'),'waiting for the neighbour');
 check(findButton('Запросить список чатов').disabled,'no second catalog request while one is pending');
 check(JSON.stringify(requests.filter(r=>r.body?.operation==='machine.remote').at(-1).body.args)===JSON.stringify({pairId:uuid(3),operation:'catalog',args:{}}),'catalog requested from that neighbour');
 Object.assign(model.operations[0],{state:'done',result:{projects:[{id:'rp',name:'Тестовый проект'},{id:'rc',name:'Управление',kind:'control'}],chats:[{id:'r1',projectId:'rp',name:'Баг 1',agents:[{id:'a'}]},{id:'r2',projectId:'rp',name:'Баг 2',agents:[]},{id:'rx',projectId:'rc',name:'Контроллер',agents:[{id:'c'}]}],providers:[]}});
 click('Обновить');
 await waitFor(()=>control('Чат на другой машине'),'catalog shown');
 const select=control('Чат на другой машине');
 check([...select.querySelectorAll('optgroup')].map(g=>g.label).join('|')==='Тестовый проект|Управление программой · служебная группа'&&[...select.options].map(o=>o.textContent).join('|')==='Баг 1 · 1 участник|Баг 2|Контроллер · 1 участник','remote chats grouped by project; a control chat is offered and marked');
 check(d().textContent.includes('вернуться к прежним коротким адресам пока нельзя'),'the address warning stands before the link button');
 const linkRequest=()=>requests.filter(r=>r.body?.operation==='bridge.link').at(-1);
 select.value='r2';click('Соединить');
 await waitFor(()=>d().textContent.includes('подготовка'),'link preparing');
 check(JSON.stringify(linkRequest().body.args)===JSON.stringify({pairId:uuid(3),chatId:'c1',remoteChatId:'r2'}),'link request names both chats');
 check(d().textContent.includes('чат «Баг 2»')&&!model.links.some(l=>d().textContent.includes(l.conversationId)),'linked chat shown by name');
 check(d().textContent.split('Ожидаем вторую машину').length===2,'one waiting line while preparing');

 // A preparation can be cancelled, with a confirmation; the chat is offered again.
 const stop=findButton('Отменить подготовку');stop.click();await sleep(30);
 check(!requests.some(r=>r.body?.operation==='bridge.cancel')&&stop.textContent==='Подтвердить отмену','cancel asks to confirm');
 stop.click();
 await waitFor(()=>control('Чат на другой машине'),'chooser after cancel');
 check(JSON.stringify(requests.find(r=>r.body?.operation==='bridge.cancel').body.args)===JSON.stringify({chatId:'c1'})&&!model.links.length,'cancel of this chat only');
 control('Чат на другой машине').value='r2';click('Соединить');
 await waitFor(()=>d().textContent.includes('подготовка'),'link preparing again');
 Object.assign(model.links[0],{state:'active'});model.operations.at(-1).state='done';
 await waitFor(()=>findButton('Пауза доставки'),'active after the timer re-read',5000);
 check([...document.querySelectorAll('.topbar-actions button')].some(b=>b.textContent==='Связь · активна'),'the dialog re-read updates the chat button');

 // Resuming starts a fresh reconciliation: no early "delivery resumed", a temporary re-read until it ends.
 click('Пауза доставки');
 await waitFor(()=>findButton('Возобновить доставку'),'paused');
 click('Возобновить доставку');
 await waitFor(()=>d().textContent.includes('Сверяем историю…'),'reconciling shown');
 const toast=document.querySelector('#toast').textContent;
 check(toast.includes('Сверяем историю')&&!/возобновлена/.test(toast),'no early claim that delivery resumed');
 check(d().textContent.includes('сверка истории'),'badge says reconciling');
 model.links[0].reconciling=false;
 await waitFor(()=>!d().textContent.includes('Сверяем историю…')&&d().textContent.includes('активна'),'reconciled after the timer re-read',5000);

 // A link in error offers a fresh reconciliation and a cancel; the error is shown.
 Object.assign(model.links[0],{state:'error',error:'Цепочка соседа не совпадает'});
 click('Обновить');
 await waitFor(()=>findButton('Сверить и возобновить'),'error actions');
 check(d().textContent.includes('Цепочка соседа не совпадает')&&findButton('Отменить подготовку'),'error shown with resume and cancel');
 click('Сверить и возобновить');
 await waitFor(()=>d().textContent.includes('Сверяем историю…'),'reconciling after error');
 model.links[0].reconciling=false;
 await waitFor(()=>!d().textContent.includes('Сверяем историю…')&&findButton('Пауза доставки'),'active again',5000);
 check(requests.filter(r=>/^bridge\.(pause|resume)$/.test(r.body?.operation)).map(r=>r.body.operation+':'+r.body.args.chatId).join(',')==='bridge.pause:c1,bridge.resume:c1,bridge.resume:c1','pause and resumes of this chat');
 renderMain();
 check([...document.querySelectorAll('.topbar-actions button')].some(b=>b.textContent==='Связь · активна'),'chat button shows the active link');
 d().close();
 const idle=statusReads();await sleep(2800);
 check(statusReads()===idle,'no polling after the link dialog closed');

 // A control chat may be linked explicitly: its topbar has the button too.
 state.projects.push({id:'pc',name:'Служебная',kind:'control',paths:[]});
 state.chats.push({id:'ctl',projectId:'pc',name:'Управление',state:'stopped',control:true,agents:[{...member,id:'ctl-lead'}]});
 selectedProject='pc';selectedChat='ctl';selectedAgent='ctl-lead';renderSidebar();renderMain();
 check([...document.querySelectorAll('.topbar-actions button')].some(b=>b.textContent==='Соединить с чатом'),'a control chat can be linked explicitly');
 selectedProject='p1';selectedChat='c1';selectedAgent='lead';renderSidebar();renderMain();

 // An ordinary state event brings pairs and links: the chat button follows without a machine.status read,
 // and the operations of the last full read stay for the dialogs.
 const reads=statusReads(),commandApi=api;
 api=async(path,method,body)=>path==='/api/state'?JSON.parse(JSON.stringify({...state,machines:{identity:model.identity,peers:model.peers,links:[{...model.links[0],state:'paused'}],error:null}})):commandApi(path,method,body);
 await pageRefresh();
 check([...document.querySelectorAll('.topbar-actions button')].some(b=>b.textContent==='Связь · доставка на паузе'),'a state event updates the chat button');
 check(statusReads()===reads&&machines.operations.length===model.operations.length,'no machine.status read; the operations stay');
 api=commandApi;

 // A damaged machines config is said, not shown as an empty window.
 model.error='Повреждён state/machines/links.json';
 document.querySelector('#machines-button').click();
 await waitFor(()=>d().open&&d().textContent.includes('Связь машин недоступна'),'machines error shown');
 check(d().textContent.includes('Повреждён state/machines/links.json')&&!findButton('Создать приглашение')&&!d().textContent.includes('Других машин пока нет'),'the error, not an empty list');
 d().close();
 }catch(error){out.error=String(error.stack);}
 window.__result=JSON.stringify(out);document.title='done';
})();`;
  const html = read('src/editor/ui/index.html').replace('<script type="module" src="/app.js"></script>', '')
    .replace('<link rel="stylesheet" href="/style.css" />', '<style>' + read('src/editor/ui/style.css') + '</style>')
    .replace('</body>', '<script>' + support + app + checks + '</script></body>');
  writeFileSync(join(temp, 'page.html'), html);
  // The off-screen, non-activating WebView of the native test host, as in the appearance test.
  let ps = read('test/editor/fixtures/composer.ps1');
  const a = ps.indexOf('$app = '), b = ps.indexOf('$form = ', a);
  ps = ps.slice(0, a) + "$html = [IO.File]::ReadAllText((Join-Path $Scratch 'page.html'))\n" + ps.slice(b);
  ps = ps.replace('Drawing.Size(800, 600)', 'Drawing.Size(1280, 1000)').replace('AddSeconds(30)', 'AddSeconds(75)');
  writeFileSync(join(temp, 'probe.ps1'), '\uFEFF' + ps);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(temp, 'probe.ps1'), '-Root', root, '-Scratch', temp, '-Executable', executable], {
    windowsHide: true, encoding: 'utf8', timeout: 100000, env: { ...process.env, TEMP: temp, TMP: temp },
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const out = JSON.parse(result.stdout); assert.equal(out.error, undefined, JSON.stringify(out));
  assert.ok(out.checks.length >= 40, JSON.stringify(out));
  if (process.env.ACHAT_TEST_KEEP) console.log(JSON.stringify({ temp, ...out }));
});
