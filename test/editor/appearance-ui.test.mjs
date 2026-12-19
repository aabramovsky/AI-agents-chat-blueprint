import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { scratch, cleanup } from '../core/helpers.mjs';
import { prepareDesktop } from '../../src/editor/native/desktop.mjs';
import { i18nSupport } from './fixtures/ui-i18n.mjs';

test('appearance window: actual WebView2 previews, cancels, saves, resets, renames and keeps team/control boundaries', {
  skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 90000,
}, async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url)), temp = scratch('achat-appearance-ui');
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
 if(!crypto.randomUUID){let n=0;crypto.randomUUID=()=>String(++n).padStart(8,'0')+'-0000-4000-8000-000000000000';}
 const control=label=>document.querySelector('[aria-label="'+label+'"]');
 const click=text=>[...document.querySelectorAll('#editor-dialog button')].find(b=>b.textContent===text).click();
 const input=(label,value)=>{const n=control(label);n.value=value;n.dispatchEvent(new Event('input',{bubbles:true}));return n;};
 const d=()=>document.querySelector('#editor-dialog');
 const settle=async()=>{for(let n=0;n<50&&modalBusy;n++)await sleep(10);};
 try{
 const member={id:'lead',name:'Координатор',provider:'codex',model:'test-model',effort:'high',permissions:'full',coordinator:true,state:'idle'};
 state={appearance:{...DEFAULT_APPEARANCE},projects:[{id:'p1',name:'Проект',paths:['P:/Work']},{id:'pc',kind:'control',name:'Управление программой',paths:[]}],chats:[{id:'c1',projectId:'p1',name:'Чат один',state:'running',agents:[member]},{id:'c2',projectId:'p1',name:'Чат два',state:'stopped',agents:[{...member,state:'stopped'}]},{id:'cc',projectId:'pc',name:'Telegram Control',state:'stopped',control:{source:'telegram',agentId:'lead'},controlConnected:true,agents:[{...member,state:'stopped'}]}],providers:[{id:'codex',available:true,models:[{id:'test-model',efforts:['high']}]}]};
 const requests=[];let failSettings=false,failRename=false;
 api=async(path,method,body)=>{requests.push({path,method,body});if(path==='/api/settings/appearance'){
 if(failSettings)throw new Error('test disk failure'); state.appearance=normalizeAppearance({...state.appearance,...body});return {appearance:state.appearance};}
 if(path.startsWith('/api/chats/')&&method==='PATCH'){if(failRename)throw new Error('chat folder unavailable');const c=state.chats.find(c=>path==='/api/chats/'+c.id);Object.assign(c,body);return {chat:c};}
 throw new Error('unexpected '+path);};
 refresh=async()=>{renderSidebar();renderMain();}; connectEvents=()=>{};
 selectedProject='p1';selectedChat='c1';selectedAgent='lead';connected=true;renderSidebar();renderMain();
 check(document.querySelector('.rail-actions').lastElementChild.getAttribute('aria-label')==='Настройки чата','chat gear is last action');
 const rail=document.querySelector('#tool-rail'), actions=rail.querySelector('.rail-actions');
 const tasks=actions.querySelector('[data-tool="tasks"]'),tip=rail.querySelector('.rail-hint'),toggle=rail.querySelector('[aria-expanded]');
 const limitsBeforePermissions=()=>document.querySelectorAll('.limits-button').length===1&&
   document.querySelector('#agent-permissions').previousElementSibling.matches('.limits-button');
 check(!document.querySelector('.topbar')&&rail.offsetWidth===48&&tasks.textContent==='Задачи'&&
   [...actions.children].every(b=>b.querySelector('svg')&&b.getAttribute('aria-label')&&b.getAttribute('aria-description')&&
     !b.querySelector('span').offsetWidth),'compact rail has named icons with help and no visible text');
 check(limitsBeforePermissions(),'limits immediately before permissions');
 tasks.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'mouse'}));
 await sleep(360);
 check(!tip.hidden&&tip.textContent.includes('Задачи')&&tip.textContent.includes(tasks.getAttribute('aria-description'))&&
   tip.getBoundingClientRect().right<=rail.getBoundingClientRect().left&&tip.getBoundingClientRect().top>=0,'detailed hover help to the left');
 renderMain();
 check(!tip.hidden&&tasks.isConnected&&limitsBeforePermissions(),'hover and limits order survive a stream refresh');
 tasks.dispatchEvent(new PointerEvent('pointerleave',{pointerType:'mouse'}));
 const compare=actions.querySelector('[data-tool="compare"]');
 compare.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'mouse'}));
 await sleep(30);
 check(!tip.hidden&&tip.textContent.includes(compare.getAttribute('aria-description')),'next hover skips the initial delay');
 document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
 check(tip.hidden,'escape hides hover help');
 tasks.focus();renderMain();
 check(document.activeElement===tasks,'focused tool survives stream refresh');
 const gear=control('Настройки чата');
 // The hidden, non-activating WebView does not apply :focus-visible on its own.
 gear.matches=selector=>selector===':focus-visible'||Element.prototype.matches.call(gear,selector);
 gear.focus();
 gear.dispatchEvent(new FocusEvent('focus',{relatedTarget:tasks}));
 await sleep(30);
 check(!tip.hidden&&tip.textContent.includes(gear.getAttribute('aria-description')),'keyboard focus shows help');
 gear.click();
 const closeSource=d().querySelector('button');
 d().close();
 gear.dispatchEvent(new FocusEvent('focus',{relatedTarget:closeSource}));
 await sleep(30);
 check(document.activeElement===gear&&tip.hidden,'dialog restores focus without reopening the tooltip');
 gear.dispatchEvent(new FocusEvent('focus',{relatedTarget:null}));
 await sleep(30);
 check(tip.hidden,'reactivating the window or closing a rebuilt dialog does not reopen help');
 delete gear.matches;
 const checkToast=()=>{
   showToast('A long notification '.repeat(40));
   const toast=document.querySelector('#toast'),notice=toast.getBoundingClientRect(),pane=document.querySelector('#main').getBoundingClientRect();
   check(notice.right<=pane.right&&Math.abs(notice.left+notice.right-pane.left-pane.right)<2,'toast stays centered in the conversation');
   toast.hidden=true;
 };
 checkToast();
 toggle.click();
 check(toggle.getAttribute('aria-expanded')==='true'&&tasks.querySelector('span').offsetWidth>0,'toggle shows tool names');
 checkToast();
 toggle.click();
 const limitsButton=document.querySelector('.limits-button');
 const limitCalls=[], originalFetch=window.fetch;
 window.fetch=async path=>{
   limitCalls.push(path);
   return Response.json({providers:[{provider:'codex',current:[{name:'five_hour',general:true,used:28,
     at:Date.now(),validUntil:Date.now()+60000,reset:Date.now()+7200000}]}]});
 };
 await limits.read();
 limitsButton.focus();renderMain();
 check(document.activeElement===limitsButton&&limitsBeforePermissions()&&limitsButton.textContent.includes('72%')&&
   limitCalls.join()==='/api/limits','focused limits survive a stream refresh without a second request');
 limitsButton.click();await sleep(25);
 const limitsDialog=document.querySelector('.limits-dialog');
 check(limitsDialog.open&&limitsDialog.textContent.includes('72%')&&limitCalls[1]==='/api/limits?history=1','limits open details on demand');
 limitsDialog.close();window.fetch=originalFetch;
 const trash=control('Удалить чат «Чат один»');
 check(trash && !trash.disabled && !control('Удалить чат «Telegram Control»'),'only ordinary chats can request removal');
 trash.click();
 check(d().open && d().querySelector('.confirm-delete') && !requests.length,'removal needs confirmation');
 d().close();await settle();
 check(!requests.length && state.chats[0].state==='running','cancel leaves running chat alone');
 const shell=document.querySelector('.app-shell');
 shell.style.height='350px';
 check(actions.scrollHeight>actions.clientHeight&&actions.scrollWidth===actions.clientWidth&&
   getComputedStyle(actions).scrollbarWidth!=='none','short tool rail scrolls vertically with a visible scrollbar');
 shell.style.height='';
 for(const width of [1280,1024,800,600]){
 shell.style.width=width+'px';
 const r=rail.getBoundingClientRect(),pane=document.querySelector('#main').getBoundingClientRect();
 const buttons=[...actions.children].map(n=>n.getBoundingClientRect());
 check(r.left>=pane.right-1&&Math.abs(r.right-shell.getBoundingClientRect().right)<=1&&
   buttons.every(b=>b.left>=r.left&&b.right<=r.right+1)&&actions.scrollWidth===actions.clientWidth,'rail fits at '+width+' CSS pixels');
 const runtime=document.querySelector('.agent-runtime');
 check(runtime.scrollWidth<=runtime.clientWidth+1&&limitsBeforePermissions(),'runtime controls fit at '+width);
 }
 shell.style.width='';
 // Check real flow widths, including an unbroken path, beyond the old 900/960px caps.
 const log=document.querySelector('.transcript');log.replaceChildren(renderEvent({type:'assistant',text:'P:/'+ 'long-path-'.repeat(300)},member));
 let previousWidth=0;
 for(const width of [900,1280,1900]){
 shell.style.width=width+'px';
 const message=log.querySelector('.message'),composer=document.querySelector('.composer');
 const contentWidth=log.clientWidth-parseFloat(getComputedStyle(log).paddingLeft)-parseFloat(getComputedStyle(log).paddingRight);
 const messageWidth=message.getBoundingClientRect().width;
 check(Math.abs(messageWidth-contentWidth)<2&&messageWidth>previousWidth&&log.scrollWidth<=log.clientWidth+1,'message fills available width without overflow at '+width);
 const area=document.querySelector('.composer-area'),style=getComputedStyle(area);
 check(Math.abs(composer.getBoundingClientRect().width-(area.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)))<2,'composer fills available width at '+width);
 previousWidth=messageWidth;
 }
 shell.style.width='900px';check(log.querySelector('.message').getBoundingClientRect().width<previousWidth,'message narrows with window');shell.style.width='';
 const oldInput=document.querySelector('#message-input'); oldInput.value='draft stays'; drafts.set('c1/lead','draft stays');
 control('Настройки чата').click();
 check(d().textContent.includes('Этот чат')&&d().textContent.includes('Оформление — для всех чатов'),'scope sections visible');
 check(control('Название чата').value==='Чат один','name moved to settings');
 check(control('Автоматический цвет текста').checked,'old preferences default to automatic text');
 input('Размер шрифта — ползунок','17');control('Шрифт сообщений').value='Georgia';
 for(const preset of COLOR_PRESETS){
 control('Цветовая схема: '+t(preset.nameKey)).click();
 check(control('Код цвета фона').value===preset.backgroundColor&&control('Код цвета текста').value===preset.textColor&&control('Размер шрифта').value==='17'&&control('Шрифт сообщений').value==='Georgia','preset changes only colors: '+preset.name);
 check(control('Цветовая схема: '+t(preset.nameKey)).getAttribute('aria-pressed')==='true'&&!control('Автоматический цвет текста').checked&&d().querySelector('.appearance-contrast').hidden,'preset selection and contrast: '+preset.name);
 }
 input('Код цвета текста',control('Код цвета фона').value);
 check(!d().querySelector('.appearance-contrast').hidden,'low-contrast manual choice shows warning');
 control('Автоматический цвет текста').click();check(d().querySelector('.appearance-contrast').hidden,'automatic color restores readability');
 check(!d().querySelector('.sidebar-delete,.confirm-delete'),'appearance does not remove chats');
 input('Размер шрифта — ползунок','22');
 check(control('Размер шрифта').value==='22','slider updates number');
 check(getComputedStyle(d().querySelector('.message-text')).fontSize==='22px','preview follows size');
 check(getComputedStyle(oldInput).fontSize==='13px','preview does not alter live conversation');
 input('Код цвета фона','#181c28');check(control('Цвет фона').value==='#181c28','hex updates picker');
 check(getComputedStyle(d().querySelector('.composer')).backgroundColor==='rgb(24, 28, 40)','preview input shares selected background');
 click('Отмена'); check(requests.length===0&&state.appearance.fontSize===13,'cancel does not save');
 control('Настройки чата').click();input('Размер шрифта','20');control('Размер шрифта').dispatchEvent(new FocusEvent('blur'));
 check(control('Размер шрифта — ползунок').value==='20','number updates slider');
 input('Название чата','Переименован');input('Код цвета фона','#121722');input('Код цвета текста','#e3d3bd');control('Шрифт сообщений').value='Georgia';control('Шрифт сообщений').dispatchEvent(new Event('change'));
 click('Сохранить');await settle();
 check(!d().open&&state.chats[0].name==='Переименован','name and appearance save');
 check(document.querySelector('#message-input')===oldInput&&oldInput.value==='draft stays','save retains input node and draft');
 check(getComputedStyle(oldInput).fontSize==='20px'&&getComputedStyle(oldInput).fontFamily.includes('Georgia'),'retained composer receives new style');
 check(state.appearance.textColor==='#e3d3bd'&&getComputedStyle(oldInput).color==='rgb(227, 211, 189)','custom color reaches retained composer');
 check(getComputedStyle(document.querySelector('.composer-area')).backgroundColor==='rgb(18, 23, 34)','live input area receives background');
 const hexRgb=value=>'#'+value.match(/[0-9]+/g).slice(0,3).map(v=>Number(v).toString(16).padStart(2,'0')).join('');
 const attach=[...document.querySelectorAll('.composer-footer button')].find(b=>b.textContent==='Прикрепить');
 check(contrast(hexRgb(getComputedStyle(attach).color),state.appearance.backgroundColor)>=4.5,'attach action readable on dark background');
 check(!getComputedStyle(attach).fontFamily.includes('Georgia')&&!getComputedStyle(document.querySelector('#agent-permissions')).fontFamily.includes('Georgia'),'controls keep system font');
 const kbdStyle=getComputedStyle(document.querySelector('.composer-hint .kbd'));
 check(contrast(hexRgb(kbdStyle.color),hexRgb(kbdStyle.backgroundColor))>=4.5,'keyboard hint readable on dark background');
 const requestsBeforeTeam=requests.length;editChat(state.chats[0]);click('Готово');await settle();check(requests.length===requestsBeforeTeam,'running team has no empty save request');
 selectedChat='c2';selectedAgent='lead';renderMain();
 check(actions.querySelector('[data-tool="play"]')&&!actions.querySelector('[data-tool="stop"]'),'stopped chat offers start');
 const originalAct=act, paths=[];act=path=>paths.push(path);
 const run=actions.querySelector('[data-tool="play"]');
 run.focus();run.click();
 selectedChat='c1';renderMain();
 check(document.activeElement===run&&run.dataset.tool==='stop','run button keeps focus when it becomes stop');
 run.click();
 const previousMachines=machines;
 machines={peers:[{state:'ready'}]};renderMain();
 check(actions.querySelector('[data-tool="link"]'),'link appears before run');
 machines=previousMachines;renderMain();
 check(!actions.querySelector('[data-tool="link"]')&&document.activeElement===run,'removing an earlier tool preserves focus');
 act=originalAct;
 check(paths.join()==='/api/chats/c2/start,/api/chats/c1/stop','run and stop target the current chat');
 selectedChat='c2';renderMain();
 check(getComputedStyle(document.querySelector('#message-input')).fontSize==='20px','second chat shares preferences');
 editChat(state.chats[1]);check(!d().textContent.includes('Название чата')&&!d().querySelector('.sidebar-delete,.confirm-delete'),'existing team form is only team');d().close();
 editChat(null,'p1');check(d().textContent.includes('Название чата'),'new team form still asks for name');d().close();
 control('Настройки чата').click();click('Default');
 check(control('Размер шрифта').value==='13'&&control('Код цвета фона').value==='#ffffff'&&control('Шрифт сообщений').value==='default','Default restores all draft fields');
 check(state.appearance.fontSize===20,'Default waits for save');click('Сохранить');await settle();
 check(JSON.stringify(state.appearance)===JSON.stringify(DEFAULT_APPEARANCE),'Default saves full defaults');
 control('Настройки чата').click();input('Код цвета текста','#bad');click('Сохранить');await settle();
 check(d().open&&control('Код цвета текста').getAttribute('aria-invalid')==='true','invalid manual text color cannot be saved');click('Отмена');
 control('Настройки чата').click();input('Название чата','Частичный успех');input('Размер шрифта — ползунок','18');failSettings=true;click('Сохранить');await settle();
 check(d().open&&!document.querySelector('#dialog-form-error').hidden&&control('Шрифт сообщений').getAttribute('aria-invalid')==='true','disk error keeps editable form with visible error');
 check(state.chats[1].name==='Частичный успех'&&state.appearance.fontSize===13,'partial failure does not pretend appearance saved');
 failSettings=false;click('Сохранить');await settle();check(!d().open&&state.appearance.fontSize===18,'retry saves remaining change');
 const renames=requests.filter(r=>r.path==='/api/chats/c2');check(renames.length===1,'retry does not repeat successful rename');
 control('Настройки чата').click();input('Название чата','Новая попытка');input('Размер шрифта — ползунок','21');failRename=true;click('Сохранить');await settle();
 check(d().open&&control('Название чата').getAttribute('aria-invalid')==='true'&&d().textContent.includes('Оформление сохранено для всех чатов.'),'failed rename reports successful global save');
 check(state.appearance.fontSize===21&&getComputedStyle(document.querySelector('#message-input')).fontSize==='21px','failed local operation does not block shared style');
 const appearanceWrites=requests.filter(r=>r.path==='/api/settings/appearance').length;failRename=false;click('Сохранить');await settle();
 check(!d().open&&requests.filter(r=>r.path==='/api/settings/appearance').length===appearanceWrites,'retry does not repeat successful appearance save');
 selectedProject='pc';selectedChat='cc';selectedAgent='lead';renderMain();control('Настройки чата').click();
 check([...actions.children].map(n=>n.dataset.tool).join()==='tasks,chat,team,play,gear','control chat restricts tools');
 check(!control('Название чата')&&!d().querySelector('.sidebar-delete,.confirm-delete'),'control settings offer no local operations');
 check(d().textContent.includes('Оформление — для всех чатов'),'control can change shared appearance');d().close();
 selectedProject='p1';selectedChat=null;renderMain();check(document.querySelector('.rail-actions').lastElementChild.getAttribute('aria-label')==='Настройки проекта','project gear same right-hand position');
 check(!document.querySelector('.topbar')&&document.querySelector('.page-heading .limits-button'),'project limits share its heading');
 control('Настройки проекта').click();check(d().textContent.includes('Название проекта')&&!d().textContent.includes('Оформление — для всех чатов'),'project gear opens project settings');d().close();
 selectedChat='c2';selectedAgent='lead';renderMain();control('Настройки чата').click();
 input('Размер шрифта','999');control('Размер шрифта').dispatchEvent(new FocusEvent('blur'));check(control('Размер шрифта').value==='24','size clamps on blur');
 input('Код цвета фона','#bad');click('Сохранить');await settle();check(d().open&&control('Код цвета фона').getAttribute('aria-invalid')==='true','invalid color remains visible and unsaved');
 input('Код цвета фона','#202635');input('Размер шрифта — ползунок','16');
 out.screenshot='appearance.png';
 }catch(error){out.error=String(error.stack);}
 window.__result=JSON.stringify(out);document.title='done';
})();`;
  let html = read('src/editor/ui/index.html').replace('<script type="module" src="/app.js"></script>', '')
    .replace('<link rel="stylesheet" href="/style.css" />', '<style>' + read('src/editor/ui/style.css') + '</style>')
    .replace('</body>', '<script>' + support + app + checks + '</script></body>');
  writeFileSync(join(temp, 'page.html'), html);
  // Reuse the native test host's off-screen, non-activating WebView setup.
  let ps = read('test/editor/fixtures/composer.ps1');
  const a = ps.indexOf('$app = '), b = ps.indexOf('$form = ', a);
  ps = ps.slice(0, a) + "$html = [IO.File]::ReadAllText((Join-Path $Scratch 'page.html'))\n" + ps.slice(b);
  ps = ps.replace('Drawing.Size(800, 600)', 'Drawing.Size(1280, 1000)');
  ps = ps.replace('  $result = $view.CoreWebView2.ExecuteScriptAsync', `  $png = [IO.File]::Create((Join-Path $Scratch 'appearance.png'))
  try { Wait-Task ($view.CoreWebView2.CapturePreviewAsync([Microsoft.Web.WebView2.Core.CoreWebView2CapturePreviewImageFormat]::Png, $png)) } finally { $png.Dispose() }
  $result = $view.CoreWebView2.ExecuteScriptAsync`);
  writeFileSync(join(temp, 'probe.ps1'), '\uFEFF' + ps);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(temp, 'probe.ps1'), '-Root', root, '-Scratch', temp, '-Executable', executable], {
    windowsHide: true, encoding: 'utf8', timeout: 70000, env: { ...process.env, TEMP: temp, TMP: temp },
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const out = JSON.parse(result.stdout); assert.equal(out.error, undefined, JSON.stringify(out));
  assert.ok(out.checks.length >= 25, JSON.stringify(out));
  if (process.env.ACHAT_TEST_KEEP) console.log(JSON.stringify({ temp, ...out }));
});
