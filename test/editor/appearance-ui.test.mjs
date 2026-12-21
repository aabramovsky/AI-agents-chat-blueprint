import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { scratch, cleanup } from '../core/helpers.mjs';
import { prepareDesktop } from '../../src/editor/native/desktop.mjs';
import { i18nSupport, editorStyles } from './fixtures/ui-i18n.mjs';

test('appearance window: actual WebView2 previews, cancels, saves, resets, renames and keeps team/control boundaries', {
  skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 90000,
}, async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url)), temp = scratch('achat-appearance-ui');
  t.after(() => cleanup(temp));
  const executable = await prepareDesktop(temp);
  const read = file => readFileSync(join(root, file), 'utf8');
  const sample = kind => readFileSync(join(root, 'src/editor/ui/sounds', kind + '.wav')).toString('base64');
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
 check(document.documentElement.dataset.theme==='graphite'&&getComputedStyle(document.body).backgroundColor==='rgb(28, 31, 37)',
   'dark theme selected before the first state read');
 const spinner=getComputedStyle(document.querySelector('.spinner'));
 check(spinner.borderTopColor!==spinner.borderLeftColor,'loading spinner has a visible rotating segment');
 const member={id:'lead',name:'Координатор',provider:'codex',model:'test-model',effort:'high',permissions:'full',coordinator:true,state:'idle'};
 state={appearance:{...DEFAULT_APPEARANCE},projects:[{id:'p1',name:'Проект',paths:['P:/Work']},{id:'pc',kind:'control',name:'Управление программой',paths:[]}],chats:[{id:'c1',projectId:'p1',name:'Чат один',state:'running',agents:[member]},{id:'c2',projectId:'p1',name:'Чат два',state:'stopped',agents:[{...member,state:'stopped'}]},{id:'cc',projectId:'pc',name:'Telegram Control',state:'stopped',control:{source:'telegram',agentId:'lead'},controlConnected:true,agents:[{...member,state:'stopped'}]}],providers:[{id:'codex',available:true,models:[{id:'test-model',efforts:['high']}]}]};
 const requests=[], requestFromFetch=api;let failSettings=false,failRename=false;
 api=async(path,method,body)=>{requests.push({path,method,body});if(path==='/api/settings/appearance'){
 if(failSettings)throw new Error('test disk failure'); return {appearance:normalizeAppearance({...state.appearance,...body}),appearanceRevision:(state.appearanceRevision??0)+1};}
 if(path.startsWith('/api/chats/')&&method==='PATCH'){if(failRename)throw new Error('chat folder unavailable');const c=state.chats.find(c=>path==='/api/chats/'+c.id);Object.assign(c,body);return {chat:c};}
 throw new Error('unexpected '+path);};
 const connectStream=connectEvents, refreshFromState=refresh;
 let fullReads=0;
 refresh=async()=>{fullReads++;renderSidebar();renderMain();}; connectEvents=()=>{
   check(!document.querySelector('.start-agents'),'no center action before replay');
   historyReady=selectedChat;renderTranscript();
 };
 remember=()=>{}; // The off-screen about:blank page has no sessionStorage.
 selectedProject='p1';selectedChat='c1';selectedAgent='lead';connected=true;renderSidebar();renderMain();
 {
   // Use only a synthetic track in this off-screen WebView. Never request a device.
   const savedApi=api, savedContext=window.AudioContext, savedWorklet=window.AudioWorkletNode;
   const mediaProperty=Object.getOwnPropertyDescriptor(navigator,'mediaDevices');
   const input=document.querySelector('#message-input'), mic=()=>document.querySelector('.dictate-button');
   const send=()=>document.querySelector('.send-button');
   const pending=[],tracks=[],sent=[],modelRequests=[],posts=[],reads=[];
   let node,denied=false,coldStart,startSignal;
   const fakeMedia={async getUserMedia(){
     if(denied)throw Error('no access');
     const track={stop(){this.closed=true;}};tracks.push(track);
     return {getTracks:()=>[track],getAudioTracks:()=>[track]};
   }};
   Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:fakeMedia});
   window.AudioContext=class {
     constructor(){this.audioWorklet={addModule:async()=>{}};}
     async resume(){} async close(){} createMediaStreamSource(){return {connect(){},disconnect(){}};}
   };
   window.AudioWorkletNode=class {
     constructor(){node=this;this.port={close(){},postMessage(action){queueMicrotask(()=>this.onmessage({data:action==='cut'?'cut':null}));}};}
     disconnect(){}
   };
   function talk(){for(let i=0;i<20;i++)node.port.onmessage({data:new Int16Array(640).fill(2000)});}
   api=async (path,method,data,opts)=>{
     if(path==='/api/state')return new Promise(resolve=>{
       const snapshot={...state,seenPosts:posts.length,providers:state.providers.map(p=>({...p,ok:p.available}))};
       reads.push(()=>resolve(snapshot));
     });
     if(path==='/api/chats/c1/agents/lead/input')
       return new Promise((resolve,reject)=>posts.push({text:data.text,resolve,reject}));
     if(path==='/api/settings/speech'){
       modelRequests.push({method,data,key:opts.headers['X-Attachment-Key']});
       return {language:'ru',device:'auto',glossary:'Linux',threads:8,languages:['auto','en','ru','de','yue','jw']};
     }
     if(path==='/api/dictation/pcm')return new Promise(resolve=>pending.push(text=>resolve({text})));
     if(path==='/api/dictation'){
       sent.push(data.action);
       if(data.action==='start'){startSignal=opts.signal;if(coldStart)await coldStart;}
       return {id:'ready',generation:3};
     }
     return savedApi(path,method,data,opts);
   };
   dictation.setWindowKey('test');
   try {
     check(mic().title==='Диктовать'&&mic().parentElement.nextElementSibling===send(),'dictate button by Send');
     const settings=dictation.edit();
     check(settings.section.querySelector('select').value==='120'&&settings.section.querySelectorAll('option').length===4,'dictation two hours by default');
     check(!modelRequests.length,'collapsed settings do not load the speech configuration');
     await showEnvironment();
     const env=document.querySelector('#editor-dialog');
     [...env.querySelectorAll('button')].find(b=>b.textContent.includes('Распознавание речи')).click();
     await sleep(60);
     const speech=document.querySelector('dialog.folders-dialog[open]');
     check(speech.innerText.includes('На коротких фразах'),'short phrase detection hint');
     check(speech.querySelector('[name=language]').value==='ru'&&speech.querySelector('[name=device]').value==='auto'&&
       speech.querySelector('[name=glossary]').value==='Linux','application settings show the local model without Telegram');
     speech.querySelector('[name=language]').value='auto';
     speech.querySelector('[name=threads]').value='65';
     speech.querySelector('.dialog-footer .primary').click();await sleep(20);
     check(speech.open&&modelRequests.length===1&&speech.querySelector('[name=threads]').getAttribute('aria-invalid')==='true','invalid threads blocked');
     speech.querySelector('[name=threads]').value='8';
     speech.querySelector('.dialog-footer .primary').click();await sleep(20);
     check(!speech.open&&modelRequests.length===2&&modelRequests.every(r=>r.key==='test')&&
       modelRequests[1].method==='PATCH'&&JSON.stringify(modelRequests[1].data)===JSON.stringify({language:'auto'}),'only changed speech language saved');
     env.close();
     mic().click();await sleep(20);talk();renderMain();talk();talk();
     check(pending.length===1&&!send().disabled&&mic().getAttribute('aria-pressed')==='true','one active read through redraw');
     pending.shift()('Тест');await sleep(20);
     check(input.value==='Тест'&&pending.length===1,'coalesced preview');
     input.value='Правка';input.dispatchEvent(new Event('input'));
     pending.shift()('Старый текст');await sleep(20);
     check(input.value==='Правка','late result preserves manual replacement');
     talk();mic().click();await sleep(20);
     check(tracks[0].closed&&send().disabled,'stop releases input before final result');
     input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true}));
     check(!posts.length&&!document.querySelector('#toast').hidden&&document.querySelector('#toast').textContent==='Завершаю…',
       'shortcut during finalization gives feedback without sending');
     pending.shift()('продолжение');await sleep(20);
     check(pending.length===1,'stop transcribes the additional samples since last preview');
     pending.shift()('продолжение');await sleep(20);
     check(input.value==='Правка продолжение'&&!send().disabled&&sent.join(',')==='start,finish','final dictation is an editable draft');
     mic().click();await sleep(20);talk();
     selectedChat='c2';renderMain();pending.shift()('Поздно');await sleep(20);
     check(tracks[1].closed&&!dictation.active()&&!document.querySelector('#message-input').value,'switch stops capture and discards late reply');
     selectedChat='c1';renderMain();
     check(document.querySelector('#message-input').value==='Правка продолжение','draft remains with original agent');
     denied=true;mic().click();await sleep(20);
     check(!dictation.active()&&sent.join(',')==='start,finish,start,finish','denied microphone never starts recognition');
     denied=false;
     let ready;
     coldStart=new Promise(resolve=>ready=resolve);
     const target=document.querySelector('#message-input');
     target.value='Начало';target.dispatchEvent(new Event('input'));
     mic().click();await sleep(20);
     for(let i=1;i<=8;i++){
       talk();
       for(let j=0;j<15;j++)node.port.onmessage({data:new Int16Array(640)});
     }
     check(tracks[2].closed&&send().disabled&&dictation.active()&&!pending.length,'cold backlog stops capture but retains speech');
     ready();await sleep(20);
     for(let i=1;i<=8;i++){
       check(pending.length===1&&send().disabled,'finish queued phrase '+i);
       pending.shift()(String(i));await sleep(10);
     }
     check(target.value==='Начало 1 2 3 4 5 6 7 8'&&!dictation.active()&&!send().disabled,'cold backlog drained in order');
     mic().click();await sleep(20);talk();mic().click();await sleep(20);
     pending.shift()('конец');await sleep(20);
     check(!pending.length&&!dictation.active()&&target.value.endsWith('8 конец'),'stop reuses exact in-flight preview');
     mic().click();await sleep(20);
     dictation.unloaded('previous');
     check(dictation.active()&&!tracks[4].closed,'old expiry leaves new microphone open');
     dictation.unloaded('ready');
     check(!dictation.active()&&tracks[4].closed&&!send().disabled&&target.value.endsWith('8 конец'),'idle expiry releases a quiet microphone');
     target.value='План готов';target.dispatchEvent(new Event('input'));
     mic().click();await sleep(20);talk();pending.shift()('готов');await sleep(20);
     check(target.value==='План готов готов','preview repeats typed word');
     talk();mic().click();await sleep(20);
     target.setSelectionRange(10,16);
     target.dispatchEvent(new InputEvent('beforeinput',{inputType:'deleteContentBackward'}));
     target.setRangeText('');
     target.dispatchEvent(new InputEvent('input',{inputType:'deleteContentBackward'}));
     pending.shift()('изменён');await sleep(20);
     check(!dictation.active()&&target.value==='План готов','manual deletion wins while finishing a repeated word');
     coldStart=new Promise(resolve=>ready=resolve);
     target.value='Стоп';target.dispatchEvent(new Event('input'));
     mic().click();await sleep(20);
     for(let i=1;i<=9;i++){
       if(i===8)mic().click(); // two phrases already posted before the flush response
       talk();
       for(let j=0;j<15;j++)node.port.onmessage({data:new Int16Array(640)});
     }
     ready();await sleep(20);
     for(let i=1;i<=8;i++){pending.shift()(String(i));await sleep(10);}
     check(!pending.length&&!dictation.active()&&target.value==='Стоп 1 2 3 4 5 6 7 8','stop respects the eight phrase bound while awaiting flush');
     coldStart=new Promise(resolve=>ready=resolve);
     mic().click();await sleep(20);talk();
     check(!startSignal.aborted,'cold start is waiting');
     dictation.cancel();ready();await sleep(20);
     check(startSignal.aborted&&tracks.at(-1).closed&&!pending.length&&!dictation.active(),'cancel aborts pending start and releases microphone');
     const eventsClass=window.EventSource;
     window.EventSource=class extends EventTarget { close(){} };
     try {
       const snapshot=version=>source.dispatchEvent(new MessageEvent('state',{
         data:JSON.stringify({dictationGeneration:version,scope:'dictation'})}));
       coldStart=null;mic().click();await sleep(20);
       connectStream();snapshot(2);
       check(dictation.active()&&!tracks.at(-1).closed,'older snapshot preserves newer recording');
       connectStream();snapshot(3);
       check(dictation.active()&&!tracks.at(-1).closed,'same chat replay preserves current recording');
       connectStream();snapshot(4);
       check(!dictation.active()&&tracks.at(-1).closed&&!send().disabled,'expiry during replay releases microphone without another sample');
       coldStart=new Promise(resolve=>ready=resolve);
       mic().click();await sleep(20);connectStream();snapshot(4);ready();await sleep(20);
       check(!dictation.active()&&tracks.at(-1).closed&&!send().disabled,'expired start response cannot revive capture after replay');
     } finally {window.EventSource=eventsClass;source=null;streamChat=undefined;}
     const count=tracks.length;
     coldStart=null;
     target.value='План';target.dispatchEvent(new Event('input'));
     mic().click();await sleep(20);talk();pending.shift()('готов');await sleep(10);
     talk();talk();
     check(target.value==='План готов'&&pending.length===1&&send().title.includes('видимый'),'send describes visible draft');
     send().click();talk(); // a block queued before the worklet sees cut
     await sleep(10);
     check(posts.length===1&&posts[0].text==='План готов'&&!tracks.at(-1).closed&&target.readOnly,
       'send takes visible text without waiting for late recognition');
     pending.shift()('готов невидимый остаток');await sleep(10);
     check(!pending.length&&target.value==='План готов','discard stale results, jobs and blocks already on the port');
     talk();renderMain();
     const normalRefresh=refresh;
     refresh=refreshFromState;
     window.EventSource=class extends EventTarget { close(){} };
     try {connectStream();} finally {window.EventSource=eventsClass;}
     const pulse=()=>source.dispatchEvent(new MessageEvent('state',{data:'{}'}));
     pulse();
     posts[0].resolve({});await sleep(20);
     check(reads.length===1&&!target.value&&!target.readOnly&&pending.length===1&&!send().disabled,
       'new draft unlocked on send acknowledgement before state refresh');
     pending.shift()('Стой');await sleep(10);
     check(target.value==='Стой'&&!tracks.at(-1).closed,'follow-up recognized before delayed state refresh');
     target.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true}));
     await sleep(10);
     check(posts.length===2&&posts[1].text==='Стой','Ctrl Enter sends the follow-up while recording');
     posts[1].resolve({});await sleep(20);
     check(!target.value&&tracks.length===count+1&&!tracks.at(-1).closed&&dictation.active(),'two messages share the open microphone');
     send().click();await sleep(10);
     check(posts.length===2,'empty send ignored');
     pulse();pulse();talk();pending.shift()('Отмени');await sleep(200);
     check(reads.length===1&&target.value==='Отмени','two sends and state events share one held GET while dictation continues');
     reads[0]();await sleep(20);
     check(reads.length===2&&state.seenPosts===1&&target.value==='Отмени','one trailing GET for the latest changes');
     send().click();await sleep(10);talk();reads[1]();await sleep(180);
     check(state.seenPosts===2&&reads.length===2&&target.readOnly&&target.value==='Отмени',
       'latest snapshot applied once without unlocking a pending send');
     posts[2].reject(new Error('send failed'));await sleep(20);
     check(target.value==='Отмени'&&!target.readOnly&&pending.length===1,'failed send keeps original draft');
     pending.shift()('пожалуйста');await sleep(10);
     check(target.value==='Отмени пожалуйста','ongoing capture survives failed send');
     // A live stream can announce a question after the snapshot sent its
     // headers but before its JSON arrived. Keep the actual api/refresh path.
     const beforeFetch=window.fetch, beforeApi=api, beforeState=state, timeout=AbortSignal.timeout;
     let gets=0, expire, body, aborted=false;
     try {
       api=(path,...args)=>path==='/api/state'?requestFromFetch(path,...args):beforeApi(path,...args);
       AbortSignal.timeout=ms=>{
         const timer=new AbortController();
         if(ms>0&&ms<=15000)expire=()=>timer.abort();
         return timer.signal;
       };
       window.fetch=async (path,{signal})=>{
         if(path!=='/api/state')throw Error('unexpected fetch '+path);
         if(++gets===1){
           body=new Response(new ReadableStream({start(stream){
             signal?.addEventListener('abort',()=>{aborted=true;stream.error(signal.reason);},{once:true});
           }}));
           return body;
         }
         const snapshot=structuredClone(beforeState);
         snapshot.chats[0].agents[0].questions=[{id:'new',fields:[{prompt:'Continue?',options:[{label:'Yes'}]}]}];
         return Response.json(snapshot);
       };
       pulse();
       for(let n=0;n<50&&!body?.bodyUsed;n++)await sleep(10);
       check(body?.bodyUsed&&gets===1,'first snapshot is waiting for the response body');
       pulse();pulse();
       check(expire&&gets===1,'background snapshot has a bounded deadline');
       expire();await sleep(200);
       check(aborted&&gets===2&&document.querySelector('.question-card')?.innerText.includes('Continue?'),
         'one trailing GET displays a pending question after body timeout');
       check(selectedChat==='c1'&&target.isConnected&&target.value==='Отмени пожалуйста'&&
         dictation.active()&&tracks.length===count+1&&!tracks.at(-1).closed,
         'an aborted body cannot replace the selected chat, draft or microphone');
     } finally {
       window.fetch=beforeFetch;AbortSignal.timeout=timeout;api=beforeApi;state=beforeState;
       refresh=normalRefresh;source=null;streamChat=undefined;renderMain();
     }
     send().click();await sleep(10);
     check(!mic().disabled,'can stop during a pending send');
     mic().click();await sleep(10);posts[3].resolve({});await sleep(20);
     check(!dictation.active()&&tracks.at(-1).closed&&!target.value,'stop during send releases capture');
   } finally {
     dictation.cancel();api=savedApi;window.AudioContext=savedContext;window.AudioWorkletNode=savedWorklet;
     if(mediaProperty)Object.defineProperty(navigator,'mediaDevices',mediaProperty);else delete navigator.mediaDevices;
     drafts.clear();selectedChat='c1';renderMain();
   }
 }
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
 {
   // Use WebView's actual decoder and gain nodes. Intercept start so tests stay silent.
   const fetchBefore=window.fetch,startBefore=AudioBufferSourceNode.prototype.start,apiBefore=api;
   const clips={finished:'${sample("finished")}',attention:'${sample("attention")}'};
   const plays=[], saved=[], reads=[], reports=[], nodes=[];
   const custom='D:/Audio/Звонок.wav',long='D:/Audio/Long.wav';
   const playBefore=HTMLMediaElement.prototype.play,decodeBefore=AudioContext.prototype.decodeAudioData;
   let decoded=0,longPlayed=false,releaseRead,readSignal;
   AudioContext.prototype.decodeAudioData=function(...args){decoded++;return decodeBefore.apply(this,args);};
   HTMLMediaElement.prototype.play=function(){
     this.startedAt=performance.now();
     plays.push(Math.round(this.duration*100));nodes.push(this);
     this.stop=()=>this.dispatchEvent(new Event('ended'));
     // Only the silent 12 second sample really plays. The others use synthetic completion.
     if(this.duration>10){
       this.muted=true;
       return playBefore.call(this).then(()=>{longPlayed=true;});
     }
     return Promise.resolve();
   };
   sounds.setWindowKey('test-key');
   window.fetch=async(url,options)=>{
     reads.push(url);
     let kind=url==='/sounds/finished.wav'?'finished':'attention';
     if(options?.body){
       const file=JSON.parse(options.body).path;
       if(file==='D:/Audio/Pending.wav'){
         readSignal=options.signal;
         await new Promise(resolve=>{releaseRead=resolve;});
         return new Response(Uint8Array.from(atob(clips.finished),c=>c.charCodeAt(0)));
       }
       if(options.headers['X-Attachment-Key']!=='test-key'||![custom,long].includes(file))
         return new Response(null,{status:400});
       if(file===long){
         const bytes=new Uint8Array(44+12*48000),data=new DataView(bytes.buffer);
         bytes.set(Uint8Array.from(atob(clips.finished),c=>c.charCodeAt(0)).subarray(0,44));
         data.setUint32(4,bytes.length-8,true);data.setUint32(40,bytes.length-44,true);
         return new Response(bytes);
       }
       kind='finished';
     }
     return new Response(Uint8Array.from(atob(clips[kind]),c=>c.charCodeAt(0)));
   };
   AudioBufferSourceNode.prototype.start=function(time,offset,duration){
     plays.push(Math.round(duration*100));nodes.push(this);
     this.stop=()=>this.dispatchEvent(new Event('ended'));
   };
   api=async(url,method,body,options)=>{
     if(url==='/api/settings/sounds/ready'){reports.push(body);return {};}
     check(url==='/api/settings/sounds'&&method==='PATCH'&&options.headers['X-Attachment-Key']==='test-key','window key on settings');
     saved.push(body);
     if(saved.length===3||saved.length===4)
       throw Object.assign(new Error('unconfirmed'),{code:'storage-unavailable'});
     const merged={};
     for (const kind of ['attention','finished'])
       merged[kind]={enabled:true,path:'',...state.sounds?.[kind],...body[kind]};
     if(saved.length===2) applySoundSettings({soundRevision:3,sounds:{
       ...merged,finished:{enabled:true,path:custom}}});
     return {sounds:merged,soundRevision:saved.length};
   };
   const played=async n=>{for(let i=0;i<150&&plays.length<n;i++)await sleep(10);};
   sounds.listen('initial');
   sounds.notify({kind:'attention',path:''});
   await played(1);
   check(plays[0]===64&&reports.length===1&&reports[0].channel==='initial'&&reports[0].ready,
     'automatic sound and readiness before any preview');
   sounds.listen(null);
   control('Настройки чата').click();
   const row=kind=>d().querySelector('[data-sound="'+kind+'"]');
   const enabled=kind=>row(kind).querySelector('input[type=checkbox]');
   const field=()=>row('attention').querySelector('input[type=text]');
   check(enabled('finished').checked&&enabled('attention').checked&&!field().value&&
     field().getAttribute('aria-label').includes('Нужен ответ'),'both sounds default on with distinct accessible paths');
   click('Послушать');await played(2);
   check(plays[1]===54&&!saved.length,'second built-in previews before saving');
   enabled('finished').click();
   field().value='bad.wav';click('Сохранить');await settle();
   check(d().open&&!saved.length&&field().getAttribute('aria-invalid')==='true','unreadable sound keeps settings dialog open');
   const pending=sounds.notify({kind:'finished',path:'D:/Audio/Pending.wav'});
   field().value=custom;field().dispatchEvent(new Event('input',{bubbles:true}));
   click('Сохранить');await settle();
   check(!d().open&&saved.length===1&&!state.sounds.finished.enabled&&state.sounds.attention.path===custom,'save mute and path');
   check(!('path' in saved[0].finished)&&!('enabled' in saved[0].attention),'send only changed fields within each sound');
   check(readSignal.aborted&&state.soundRevision===1,'PATCH alone cancels an in-flight read before SSE');
   releaseRead();await pending;
   check(plays.length===2,'delayed response cannot play a muted sound');
   sounds.notify({kind:'finished',path:custom});
   await played(3);
   check(plays.join(',')==='64,54,54'&&reads.at(-1)==='/api/settings/sounds/audio','live choice overrides stale local mute and path');
   sounds.notify({kind:'attention',path:'removed.wav'});
   await played(4);
   check(plays[3]===64&&reads.filter(url=>url==='/sounds/attention.wav').length===1,'removed file falls back to cached default');
   for(const node of nodes) node.stop();
   await sleep(10);
   const before=reads.length;
   const cue={kind:'finished',path:custom};
   const burst=Array.from({length:30},()=>sounds.notify(cue));
   burst.push(sounds.notify({kind:'attention',path:custom}));
   await played(5);
   burst.push(sounds.notify(cue));
   await played(6);
   check(plays.length===6&&reads.length===before+1&&nodes[4] instanceof HTMLAudioElement&&
     nodes[5] instanceof HTMLAudioElement&&decoded===2&&nodes[5].startedAt-nodes[4].startedAt>=450&&!nodes[4].hasAttribute('src'),
     'one read for simultaneous cues, same clip sounds in two separate beats without overlap');
   nodes[4].stop();nodes[5].stop();
   await Promise.all(burst);
   const after=sounds.notify(cue);
   await played(7);
   check(plays.length===7&&reads.length===before+2,'next request after completion reads the file again');
   nodes[6].stop();await after;
   const replaced=sounds.notify(cue);
   const replacement=sounds.notify({kind:'finished',path:''});
   await played(8);
   check(plays.length===8&&nodes[7].buffer===nodes[1].buffer,'new file choice supersedes pending decode');
   nodes[7].stop();await Promise.all([replaced,replacement]);
   const canceled=sounds.notify(cue);
   sounds.reconcile(state.sounds);
   await canceled;
   check(plays.length===8,'mute while reading cancels the pending start');
   const began=performance.now();
   await sounds.notify({kind:'attention',path:long});
   const elapsed=performance.now()-began;
   check(longPlayed&&elapsed>4200&&elapsed<8000&&decoded===2&&plays[8]===1200&&!nodes[8].hasAttribute('src'),
     '12 second silent clip streams for at most five seconds plus startup and releases the source');
   control('Настройки чата').click();
   check(!enabled('finished').checked&&field().value===custom,'reopen saved preferences');
   row('attention').querySelector('.quiet').click();
   click('Сохранить');await settle();
   check(saved.length===2&&!saved[1].finished&&saved[1].attention.path==='','reset updates only changed sound');
   check(state.soundRevision===3&&state.sounds.finished.enabled&&state.sounds.finished.path===custom,
     'a late PATCH response cannot overwrite a newer update');
   control('Настройки чата').click();
   enabled('finished').click();click('Сохранить');await settle();
   check(d().open&&saved[2].finished.enabled===false,'an unconfirmed save keeps the form open');
   click('Сохранить');await settle();
   check(d().open&&saved[3].finished.enabled===false,'a second failure still requires confirmation');
   enabled('finished').click();click('Сохранить');await settle();
   check(!d().open&&JSON.stringify(saved[4])===JSON.stringify({finished:{enabled:true}}),
     'reverting an unconfirmed field also writes it without replacing other settings');
   window.fetch=fetchBefore;AudioBufferSourceNode.prototype.start=startBefore;api=apiBefore;
   HTMLMediaElement.prototype.play=playBefore;AudioContext.prototype.decodeAudioData=decodeBefore;
   delete state.sounds;delete state.soundRevision;
 }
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
 {
   const filter=actions.querySelector('[data-tool="hideDetails"]');
   const entry=(type,data)=>({chatId:'c1',agentId:'lead',type,data,seq:events.length+1});
   const before=requests.length;
   events.push(entry('input',{text:'owner'}),entry('text',{itemId:'r',channel:'reasoning',delta:'details'}),
     entry('tool',{itemId:'t',title:'Read file',status:'started'}),entry('text',{itemId:'a',channel:'answer',delta:'answer'}));
   renderTranscript();
   const log=document.querySelector('#transcript'), first=log.querySelector('details.tool-event');
   first.open=true;
   check(filter.getAttribute('aria-pressed')==='false'&&first.offsetHeight>0,'details are visible by default');
   const previousChat=selectedChat, previousAction=tasks.onclick;
   selectedChat='waiting-for-new-chat';
   filter.focus();filter.click();
   selectedChat=previousChat;
   check(tasks.onclick===previousAction,'toggle keeps other tools intact before the new chat snapshot');
   check(filter.getAttribute('aria-pressed')==='true'&&document.activeElement===filter&&
     filter.getAttribute('aria-description')===t('ui.rail.showDetails')&&first.isConnected&&first.open&&
     [...log.querySelectorAll('.tool-event')].every(n=>!n.offsetHeight)&&
     [...log.querySelectorAll('.message')].filter(n=>n.offsetHeight).length===2,'hide only detail cards without rebuild');
   events.push(entry('tool',{itemId:'other',title:'Next',status:'started'}));
   renderMain();
   const blocks=[...document.querySelectorAll('#transcript .tool-event')];
   check(blocks.length===3&&blocks.every(n=>!n.offsetHeight)&&filter.getAttribute('aria-pressed')==='true','new tool hidden through refresh');
   filter.click();
   check(blocks.every(n=>n.offsetHeight)&&blocks[0].open&&requests.length===before,'restore all details and open state locally');
   events=[];renderTranscript();
 }
 {
   const previous=window.EventSource, before=requests.length;
   window.EventSource=class extends EventTarget { constructor(url){super();this.url=url;} close(){} };
   const sendEvent=(stream,name,data)=>stream.dispatchEvent(new MessageEvent(name,{data:JSON.stringify(data)}));
   const activity=(active,agentId='lead',chatId='c1')=>sendEvent(source,'thinking',{chatId,agentId,active});
   const indicator=()=>document.querySelector('#transcript .model-thinking');
   member.state='busy';
   connectStream();
   const oldStream=source;
   sendEvent(source,'agent',{type:'turn-started',chatId:'c1',agentId:'lead',seq:1,data:{turnId:'old'}});
   sendEvent(source,'state',{thinking:[]});
   renderTranscript();
   activity(true,'worker');activity(true,'lead','c2');
   check(!indicator(),'busy, old history and other participants do not light up thinking');
   activity(true);activity(true);
   check(indicator()?.textContent==='Думаю...'&&indicator().getAttribute('role')==='status'&&
     document.querySelectorAll('.model-thinking').length===1,'current stream shows one localized status');
   clearTimeout(refreshTimer);
   const statusNode=indicator(), mutations=new MutationObserver(()=>{});
   mutations.observe(statusNode.parentElement,{childList:true});
   for(const delta of ['a','b','c']){
     sendEvent(source,'agent',{type:'text',chatId:'c1',agentId:'lead',seq:null,
       data:{channel:'reasoning',itemId:'r1',delta}});
     renderTranscript();
   }
   const detached=mutations.takeRecords().some(entry=>[...entry.removedNodes].includes(statusNode));
   mutations.disconnect();
   check(indicator()===statusNode&&!detached&&document.querySelector('#transcript .tool-event pre')?.textContent==='abc',
     'reasoning updates keep the same status attached');
   const dots=indicator().querySelector('span');
   if(!matchMedia('(prefers-reduced-motion: reduce)').matches){
     dots.style.animationDelay='0s';
     const animation=dots.getAnimations()[0];
     animation.pause();
     const frames=[0,450,850].map(ms=>{animation.currentTime=ms;return getComputedStyle(dots).clipPath;});
     check(new Set(frames).size===3,'one, two and three visible dots');
   }
   const filter=actions.querySelector('[data-tool="hideDetails"]');
   filter.click();renderTranscript();
   check(indicator()?.offsetHeight>0,'activity survives hiding details and a transcript refresh');
   const team=state.chats[0].agents;
   team.push({...member,coordinator:false,id:'worker',name:'Worker'});
   renderMain();
   document.querySelectorAll('.agent-tab')[1].click();
   check(selectedAgent==='worker'&&!!indicator(),'switch to another thinking agent');
   activity(false,'worker');
   check(!indicator(),'inactive agent has no status');
   document.querySelector('.agent-tab').click();
   check(selectedAgent==='lead'&&!!indicator(),'switch back to the active agent');
   team.pop();
   turnFocus={chatId:'c1',agentId:'lead',controller:new AbortController(),
     node:el('div',{class:'turn-focus'},el('div',{class:'turn-reasoning'},'details'),el('details',{class:'turn-tool'},el('summary',{},'tool')))};
   renderTranscript();
   check(!indicator()&&[...turnFocus.node.children].every(n=>!n.offsetHeight),'past turn hides details and live status');
   clearTurnFocus();
   member.questions=[{id:'pending',fields:[{prompt:'Choice',options:[{label:'Yes'}]}]}];
   member.approvals=[{id:'request',title:'Permission'}];
   renderTranscript();
   check(!indicator()&&document.querySelector('.question-card')?.offsetHeight>0&&
     document.querySelector('.approval-card')?.offsetHeight>0,'questions and permissions stay visible while activity is suppressed');
   delete member.questions;delete member.approvals;
   renderTranscript();
   filter.click();
   activity(false);
   check(!indicator(),'stopped thinking');
   connectStream();
   sendEvent(oldStream,'thinking',{chatId:'c1',agentId:'lead',active:true});
   check(!indicator(),'ignore late messages from replaced stream');
   {
     clearTimeout(refreshTimer);clearTimeout(renderTimer);renderTimer=null;
     const beforeDelivery=deliveryRefresh, beforeRefresh=fullReads;
     let deliveryReads=0;
     deliveryRefresh=()=>deliveryReads++;
     const transcript=document.querySelector('#transcript'), input=document.querySelector('#message-input');
     const lines=Array.from({length:200},(_,i)=>renderEvent({type:'assistant',text:'Message '+i},member));
     transcript.append(...lines);
     transcript.scrollTop=transcript.scrollHeight;
     const prior={...state,appearanceRevision:0};
     const other={scope:'appearance',appearanceRevision:2,appearance:normalizeAppearance({theme:'graphite',fontSize:20})};
     sendEvent(source,'state',other);
     sendEvent(source,'state',{...other,appearanceRevision:1,appearance:DEFAULT_APPEARANCE});
     applyState({id:++issuedStateRead,snapshot:prior});
     await sleep(200);
     check(state.appearance.theme==='graphite'&&document.documentElement.dataset.theme==='graphite'&&
       getComputedStyle(input).fontSize==='20px','a newer remote theme survives stale events and reads');
     check(!deliveryReads&&fullReads===beforeRefresh&&input.isConnected&&lines.every(line=>line.isConnected),
       'a remote theme does not refresh delivery, reload state or rebuild history');
     check(transcript.scrollHeight-transcript.clientHeight-transcript.scrollTop<2,'changing the font keeps the bottom in view');
     const liveAppearance=appearance=>sendEvent(source,'state',{
       scope:'appearance',appearanceRevision:state.appearanceRevision+1,appearance:normalizeAppearance(appearance)});
     const beforeApi=api, colorWrites=[];
     api=async(path,method,body)=>{
       if(path!=='/api/settings/appearance'||method!=='PATCH')throw new Error('unexpected '+path);
       colorWrites.push(body);
       return {appearance:normalizeAppearance({...state.appearance,...body}),appearanceRevision:state.appearanceRevision+1};
     };
     control('Настройки чата').click();
     liveAppearance({theme:'graphite',backgroundColor:'#050607',fontSize:19});
     d().querySelector('[data-theme-id=graphite]').click();
     click('Сохранить');await settle();
     check(!d().open&&colorWrites.length===1&&Object.keys(colorWrites[0]).sort().join()==='backgroundColor,textColor,theme'&&
       state.appearance.backgroundColor===themeById('graphite').backgroundColor&&state.appearance.fontSize===19,
       'reselecting the open palette restores its colors and preserves the other window font');
     control('Настройки чата').click();
     liveAppearance({theme:'pine',fontSize:18});
     check(d().dataset.theme==='graphite'&&d().querySelector('.appearance-preview').dataset.theme==='graphite'&&
       document.documentElement.dataset.theme==='pine','initial dialog palette is independent of other windows');
     click('Сохранить');await settle();
     check(!d().open&&colorWrites.length===1&&state.appearance.theme==='pine','untouched stale dialog keeps the remote change');
     control('Настройки чата').click();
     d().querySelector('[data-theme-id=pine]').click();
     click('Сохранить');await settle();
     check(!d().open&&colorWrites.length===1,'reselecting an unchanged palette skips the request');
     await sleep(200);
     check(!deliveryReads&&fullReads===beforeRefresh,'reselecting colors does not reload state or delivery');
     // A rename may fail while the selected colors already match the latest settings.
     const saveAppearance=api;
     for(const action of ['reselect','reset','match-remote']){
       let names=0;
       api=async(path,method,body)=>{
         if(path!=='/api/chats/c1'||method!=='PATCH')return saveAppearance(path,method,body);
         if(++names===1)throw new Error('rename unavailable');
         return {};
       };
       const initial=action==='reselect'?'graphite':'sage';
       liveAppearance({theme:initial});
       control('Настройки чата').click();
       control('Название чата').value='Retry';
       if(action==='reset')click('Сбросить');
       else d().querySelector('[data-theme-id=graphite]').click();
       if(action==='match-remote')liveAppearance({theme:'graphite'});
       const priorWrites=colorWrites.length;
       click('Сохранить');await settle();
       check(d().open&&names===1&&colorWrites.length===priorWrites,'only rename failed: '+action);
       liveAppearance({theme:'pine',backgroundColor:'#070809',fontSize:17});
       click('Сохранить');await settle();
       check(!d().open&&names===2&&colorWrites.length===priorWrites&&state.appearance.backgroundColor==='#070809'&&
         state.appearance.fontSize===17,'retrying the name alone keeps newer colors and font: '+action);
     }
     // A failed appearance request must leave the explicit selection pending.
     liveAppearance({theme:'graphite'});
     control('Настройки чата').click();
     liveAppearance({theme:'graphite',backgroundColor:'#050607'});
     d().querySelector('[data-theme-id=graphite]').click();
     let attempts=0;
     api=async(...args)=>{
       if(++attempts===1)throw new Error('appearance unavailable');
       return saveAppearance(...args);
     };
     click('Сохранить');await settle();
     check(d().open&&attempts===1,'failed appearance save keeps the dialog');
     click('Сохранить');await settle();
     check(!d().open&&attempts===2&&state.appearance.backgroundColor===themeById('graphite').backgroundColor,
       'retry a failed explicit palette request even if the draft matches the opening colors');
     api=beforeApi;
     liveAppearance(DEFAULT_APPEARANCE);
     lines.forEach(line=>line.remove());
     deliveryRefresh=beforeDelivery;
   }
   const heard=[], notifyBefore=sounds.notify;
   sounds.notify=cue=>heard.push(cue.kind);
   sendEvent(oldStream,'sound',{kind:'attention',path:''});
   sendEvent(source,'sound',{kind:'finished',path:''});
   check(source.url.includes('sounds=1')&&heard.join(',')==='finished','only the current stream accepts live sounds');
   const older={...state,soundRevision:3,sounds:{finished:{enabled:true,path:''},attention:{enabled:true,path:''}}};
   sendEvent(source,'state',{scope:'sounds',soundRevision:4,sounds:{
     finished:{enabled:false,path:''},attention:{enabled:true,path:'new.wav'}}});
   check(applyState({id:++issuedStateRead,snapshot:older})&&state.soundRevision===4&&!state.sounds.finished.enabled,
     'a delayed state read keeps the stream settings');
   sendEvent(source,'state',{scope:'sounds',soundRevision:2,sounds:{finished:{enabled:true,path:''}}});
   sendEvent(source,'sound',{kind:'finished',path:''});
   sendEvent(source,'sound',{kind:'attention',path:'old.wav'});
   sendEvent(source,'sound',{kind:'attention',path:'new.wav'});
   check(heard.join(',')==='finished,attention'&&state.soundRevision===4,'drop stale cues and settings');
   delete state.sounds;delete state.soundRevision;
   sounds.notify=notifyBefore;
   sendEvent(source,'state',{thinking:['lead']});
   check(!!indicator(),'reconnect restores only live activity');
   source.onerror({currentTarget:source});
   check(!indicator()&&!thinkingAgents.size&&requests.length===before,'disconnect clears thinking without polling');
   clearTimeout(renderTimer);clearTimeout(refreshTimer);renderTimer=null;
   window.EventSource=previous;source=null;streamChat=undefined;historyReady=null;
   connected=true;events=[];member.state='idle';renderMain();
 }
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
 check(!control('Автоматический цвет текста').checked&&control('Код цвета текста').value===DEFAULT_APPEARANCE.textColor,'paper palette supplies initial ink');
 input('Размер шрифта — ползунок','17');control('Шрифт сообщений').value='Georgia';
 for(const preset of COLOR_PRESETS){
 control(t('ui.appearance.presetLabel',{name:t(preset.nameKey)})).click();
 check(control('Код цвета фона').value===preset.backgroundColor&&control('Код цвета текста').value===preset.textColor&&control('Размер шрифта').value==='17'&&control('Шрифт сообщений').value==='Georgia','preset changes only colors: '+preset.id);
 check(d().dataset.theme===preset.id&&d().querySelector('.appearance-preview').dataset.theme===preset.id&&document.documentElement.dataset.theme===DEFAULT_APPEARANCE.theme,'isolated palette preview: '+preset.id);
 check(control(t('ui.appearance.presetLabel',{name:t(preset.nameKey)})).getAttribute('aria-checked')==='true'&&!control('Автоматический цвет текста').checked&&d().querySelector('.appearance-contrast').hidden,'preset selection and contrast: '+preset.id);
 }
 const picked=()=>d().querySelector('[role=radiogroup] [role=radio][aria-checked=true]');
 for(const key of ['ArrowRight','ArrowLeft']){
   const origin=picked();origin.focus();
   origin.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key}));
   check(origin!==picked()&&document.activeElement===picked()&&origin.tabIndex===-1,'keyboard palette selection: '+key);
 }
 const surfaces=()=>['.composer','.message.user .message-text','.tool-event'].map(q=>
   getComputedStyle(d().querySelector('.appearance-preview '+q)).backgroundColor).join();
 const graphiteSurfaces=surfaces();
 input('Код цвета текста',control('Код цвета фона').value);
 check(surfaces()===graphiteSurfaces,'ink alone preserves field, bubble and tool colors');
 check(!d().querySelector('.appearance-contrast').hidden,'low-contrast manual choice shows warning');
 control('Автоматический цвет текста').click();check(d().querySelector('.appearance-contrast').hidden,'automatic color restores readability');
 check(surfaces()===graphiteSurfaces,'auto ink keeps the theme surfaces');
 check(!d().querySelector('.sidebar-delete,.confirm-delete'),'appearance does not remove chats');
 input('Размер шрифта — ползунок','22');
 check(control('Размер шрифта').value==='22','slider updates number');
 check(getComputedStyle(d().querySelector('.message-text')).fontSize==='22px','preview follows size');
 check(getComputedStyle(oldInput).fontSize==='13px','preview does not alter live conversation');
 input('Код цвета фона','#181c28');check(control('Цвет фона').value==='#181c28','hex updates picker');
 check(getComputedStyle(d().querySelector('.composer')).backgroundColor==='rgb(24, 28, 40)','preview input shares selected background');
 click('Отмена'); check(requests.length===0&&state.appearance.fontSize===13,'cancel does not save');
 control('Настройки чата').click();
 check(d().dataset.theme===DEFAULT_APPEARANCE.theme&&document.documentElement.dataset.theme===DEFAULT_APPEARANCE.theme,'cancel discards the dialog palette');
 click('Отмена');
 const beforeThemeReads=fullReads, keptMessage=log.querySelector('.message');
 for(const preset of COLOR_PRESETS){
   control('Настройки чата').click();
   control(t('ui.appearance.presetLabel',{name:t(preset.nameKey)})).click();
   click('Сохранить');await settle();
   const root=document.documentElement;
   const bg=q=>getComputedStyle(document.querySelector(q)).backgroundColor;
   const hex=value=>'#'+value.match(/[0-9]+/g).slice(0,3).map(v=>Number(v).toString(16).padStart(2,'0')).join('');
   check(!d().open&&root.dataset.theme===preset.id&&state.appearance.theme===preset.id,'saved theme: '+preset.id);
   for(const [q,role] of [['.sidebar','sidebar'],['.agent-tabs-row','bar'],['.session','bg'],['.composer','field'],['.tool-rail','rail']])
     check(hex(bg(q))===preset.colors[role],'painted '+role+': '+preset.id);
   for(const selector of ['.token-control strong','.context-control strong'])
     check(hex(getComputedStyle(document.querySelector(selector)).color)===preset.colors.accent,'counter accent: '+preset.id);
   const tab=document.querySelector('.agent-tab'), dots=['busy','idle','waiting'].map(dot);
   tab.append(...dots);
   const [busy,idle,waiting]=dots.map(node=>getComputedStyle(node));
   check(busy.outlineStyle==='solid'&&idle.outlineStyle==='none'&&idle.borderRadius!==waiting.borderRadius,'status shapes: '+preset.id);
   dots.forEach(node=>node.remove());
   const remove=document.querySelector('.chat-row.active + .sidebar-delete');
   check(contrast(hex(getComputedStyle(remove).color),hex(bg('.chat-row.active')))>=3,'selected chat delete icon: '+preset.id);
   check(document.querySelector('#message-input')===oldInput&&oldInput.value==='draft stays','theme keeps draft: '+preset.id);
 }
 check(keptMessage.isConnected&&fullReads===beforeThemeReads,'local saves preserve the transcript and skip state reads');
 const composerColors=()=>['.composer','.composer-area'].map(selector=>
   getComputedStyle(document.querySelector(selector)).backgroundColor).join();
 const originalColors=composerColors();
 for(const ink of ['#ddffdd','auto']){
   control('Настройки чата').click();
   if(ink==='auto')control('Автоматический цвет текста').click();
   else input('Код цвета текста',ink);
   click('Сохранить');await settle();
   check(state.appearance.textColor===ink&&composerColors()===originalColors,'editor keeps theme paper: '+ink);
 }
 control('Настройки чата').click();input('Размер шрифта','20');control('Размер шрифта').dispatchEvent(new FocusEvent('blur'));
 check(control('Размер шрифта — ползунок').value==='20','number updates slider');
 input('Название чата','Переименован');input('Код цвета фона','#121722');input('Код цвета текста','#e3d3bd');control('Шрифт сообщений').value='Georgia';control('Шрифт сообщений').dispatchEvent(new Event('change'));
 click('Сохранить');await settle();
 check(!d().open&&state.chats[0].name==='Переименован','name and appearance save');
 await sleep(200);
 check(fullReads===beforeThemeReads+1,'rename still refreshes the catalogue once');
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
 const run=document.querySelector('.agent-tabs-row .chat-run-button');
 const help=document.querySelector('.chat-run-hint');
 check(run.dataset.tool==='stop'&&help.hidden&&!run.closest('[role=tablist]')&&!document.querySelector('.start-agents')&&
   !actions.querySelector('[data-tool=play],[data-tool=stop]'),'running chat has one stop outside the tab list');
 const schedule=window.setTimeout, cancel=window.clearTimeout, hints=new Set();
 let scheduled=0;
 try {
   window.setTimeout=(fn,ms,...args)=>{
     if(ms<3000||ms>4000)return schedule(fn,ms,...args);
     const job={fn};
     hints.add(job);scheduled++;return job;
   };
   window.clearTimeout=id=>{if(!hints.delete(id))cancel(id);};
   await openChat('c2');
   const [first]=hints;
   const start=document.querySelector('.session-empty .start-agents');
   check(start.textContent==='Запустить агентов'&&start.parentElement.previousElementSibling.matches('p')&&
     start.getAttribute('aria-description')===run.getAttribute('aria-description'),'empty chat offers the same start after the instructions');
   const style=getComputedStyle(start);
   check(contrast(hexRgb(style.backgroundColor),hexRgb(style.color))>=4.5,'start label is readable against its own background');
   check(run.dataset.tool==='play'&&run.getAttribute('aria-label')==='Запустить чат'&&
     help.textContent.includes('сессии')&&!help.hidden&&hints.size===1,'selecting a stopped chat explains first start');
   const bg=getComputedStyle(run).backgroundColor;
   const [red,green,blue]=bg.match(/\\d+/g).map(Number);
   check(green>red&&green>blue&&contrast(hexRgb(bg),hexRgb(getComputedStyle(run).color))>=4.5,'muted green start with contrasting glyph');
   const bubble=help.getBoundingClientRect(),play=run.getBoundingClientRect();
   check(bubble.top>=play.bottom&&bubble.left>=0&&bubble.right<=play.right+1,'top edge moves help below the action');
   renderMain();await openChat('c2');
   check(scheduled===1&&hints.has(first),'refresh and reselect do not extend the hint');
   first.fn();renderMain();
   check(help.hidden&&scheduled===1,'hint expires and stays closed');
   state.chats[1].agents[0].session={id:'saved'};
   await openChat('c1');await openChat('c2');
   check(!help.hidden&&help.textContent.includes('возобновить')&&run.getAttribute('aria-label')==='Продолжить чат',
     'return to saved team explains resume');
   setLanguage('en');renderMain();
   check(help.textContent.includes('resume saved sessions')&&hints.size===1&&start.textContent==='Start agents'&&
     start.getAttribute('aria-description')===run.getAttribute('aria-description'),'both starts follow language without a new timer');
   setLanguage('ru');delete state.chats[1].agents[0].session;
   await openChat('cc');
   check(!help.hidden&&hints.size===1&&scheduled===3,'second stopped chat replaces the old deadline');
   document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
   check(help.hidden&&!hints.size,'escape dismisses start hint');
   const pane=document.querySelector('#main');
   pane.style.paddingTop='150px';
   await openChat('c2');
   check(help.getBoundingClientRect().bottom<=run.getBoundingClientRect().top&&help.getBoundingClientRect().top>=0,
     'hint above the control when there is room');
   const pending=scheduled;
   pane.style.paddingTop='';renderMain();
   check(!help.hidden&&help.getBoundingClientRect().top>=run.getBoundingClientRect().bottom&&scheduled===pending,
     'losing headroom moves the visible hint without resetting its timer');
   run.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'mouse'}));
   check(!help.hidden&&!hints.size,'hover retains automatic start hint until pointer leaves');
   run.dispatchEvent(new PointerEvent('pointerleave',{pointerType:'mouse'}));
   check(help.hidden,'leaving the top button dismisses manual help');
   state.chats[1].state='starting';renderMain();
   check(help.hidden&&!hints.size&&run.dataset.tool==='stop'&&!start.isConnected,'external start clears the hint and the middle button');
   state.chats[1].state='stopped';renderMain();
   check(help.hidden,'stopping without a chat switch does not trigger a hint');
   state.chats[1].removing=true;renderMain();
   check(!run.isConnected&&!start.isConnected,'no start while removing a chat');
   delete state.chats[1].removing;
 } finally { window.setTimeout=schedule;window.clearTimeout=cancel; }
 await openChat('c1');await openChat('c2');
 const originalAct=act, paths=[];act=path=>paths.push(path);
 const stopped=state.chats[1].agents[0];
 stopped.prompt='Role '+ 'x'.repeat(150);
 renderMain();
 const center=document.querySelector('.session-empty .start-agents');
 check(center.parentElement.previousElementSibling.matches('.role-preview')&&
   center.getBoundingClientRect().top>document.querySelector('.role-preview').getBoundingClientRect().bottom&&
   document.querySelector('#transcript').scrollWidth===document.querySelector('#transcript').clientWidth,'center start follows even a long prompt');
 const explanation=help.textContent;
 const tasksNow=actions.querySelector('[data-tool="tasks"]');
 tasksNow.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'mouse'}));
 await sleep(350);
 check(!tip.hidden&&help.hidden,'rail dismisses automatic start help');
 const hoverStart=()=>center.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'mouse'}));
 hoverStart();
 const tipRect=help.getBoundingClientRect(),centerRect=center.getBoundingClientRect();
 check(tip.hidden&&!help.hidden&&help.closest('.session-start')&&help.textContent===explanation&&
   document.querySelectorAll('.chat-run-hint').length===1&&tipRect.top>=0&&tipRect.bottom<=centerRect.top&&
   Math.abs(tipRect.left+tipRect.width/2-centerRect.left-centerRect.width/2)<2,'hover transfers the same hint above the center button');
 center.dispatchEvent(new PointerEvent('pointerleave',{pointerType:'mouse'}));
 check(help.hidden,'leaving center closes its hint');
 center.matches=selector=>selector===':focus-visible'||Element.prototype.matches.call(center,selector);
 center.focus();center.dispatchEvent(new FocusEvent('focus',{relatedTarget:run}));
 check(!help.hidden&&help.textContent===explanation,'keyboard help matches hover');
 delete center.matches;
 renderMain();renderTranscript();
 check(document.activeElement===center,'focus survives full and transcript-only updates');
 const acceptsKey=(button,key,repeat)=>button.dispatchEvent(new KeyboardEvent('keydown',{key,repeat,cancelable:true,bubbles:true}));
 check(acceptsKey(center,'Enter',false)&&!acceptsKey(center,'Enter',true),'center allows only a fresh Enter');
 center.click();
 check(help.hidden&&paths.join()==='/api/chats/c2/start'&&document.activeElement===run,'one click starts the whole chat and transfers focus');
 hoverStart();
 events=[{chatId:'c2',agentId:'lead',type:'user',text:'Existing message'}];
 renderTranscript();
 check(!center.isConnected&&help.hidden&&help.closest('.chat-run'),'first message releases the empty state and restores the top hint');
 events=[];delete stopped.prompt;renderTranscript();
 run.focus();run.click();
 check(help.hidden,'start dismisses the hint without waiting for a reply');
 selectedChat='c1';renderMain();
 check(document.activeElement===run&&run.dataset.tool==='stop','run button keeps focus when it becomes stop');
 check(!acceptsKey(run,'Enter',true)&&!acceptsKey(run,' ',true)&&acceptsKey(run,'Tab',true),
    'holding activation does not stop the chat after focus moves, other keys still work');
 check(acceptsKey(run,'Enter',false),'a fresh Enter can stop');
 run.dispatchEvent(new MouseEvent('click',{detail:2}));
 check(paths.at(-1)==='/api/chats/c2/start','second click cannot stop after a change of action');
 run.click();
 member.stopUnconfirmed=true;renderMain();
 check(run.getAttribute('aria-label')==='Повторить остановку'&&run.dataset.tool==='stop','retry stop remains available');
 delete member.stopUnconfirmed;
 const previousMachines=machines;
 machines={peers:[{state:'ready'}]};renderMain();
 check(actions.querySelector('[data-tool="link"]'),'link appears on the rail');
 machines=previousMachines;renderMain();
 check(!actions.querySelector('[data-tool="link"]')&&document.activeElement===run,'removing an earlier tool preserves focus');
 center.click();
 check(paths.join()==='/api/chats/c2/start,/api/chats/c2/start,/api/chats/c1/stop','both starts target the same team and a stale button cannot stop it');
 act=originalAct;
 selectedChat='c2';renderMain();
 check(getComputedStyle(document.querySelector('#message-input')).fontSize==='20px','second chat shares preferences');
 editChat(state.chats[1]);check(!d().textContent.includes('Название чата')&&!d().querySelector('.sidebar-delete,.confirm-delete'),'existing team form is only team');d().close();
 editChat(null,'p1');check(d().textContent.includes('Название чата'),'new team form still asks for name');d().close();
 control('Настройки чата').click();click('Сбросить');
 check(control('Размер шрифта').value==='13'&&control('Код цвета фона').value===DEFAULT_APPEARANCE.backgroundColor&&control('Шрифт сообщений').value==='default','Default restores all draft fields');
 check(state.appearance.fontSize===20,'Default waits for save');click('Сохранить');await settle();
 check(JSON.stringify(state.appearance)===JSON.stringify(DEFAULT_APPEARANCE),'Default saves full defaults');
 const afterReset=requests.length;
 control('Настройки чата').click();click('Сбросить');click('Сохранить');await settle();
 check(!d().open&&requests.length===afterReset,'reset to the current defaults skips the PATCH');
 control('Настройки чата').click();input('Код цвета текста','#bad');click('Сохранить');await settle();
 check(d().open&&control('Код цвета текста').getAttribute('aria-invalid')==='true','invalid manual text color cannot be saved');click('Отмена');
 control('Настройки чата').click();input('Название чата','Частичный успех');input('Размер шрифта — ползунок','18');failSettings=true;click('Сохранить');await settle();
 check(d().open&&!document.querySelector('#dialog-form-error').hidden&&control('Шрифт сообщений').getAttribute('aria-invalid')==='true','disk error keeps editable form with visible error');
 check(state.chats[1].name==='Частичный успех'&&state.appearance.fontSize===13,'partial failure does not pretend appearance saved');
 failSettings=false;click('Сохранить');await settle();check(!d().open&&state.appearance.fontSize===18,'retry saves remaining change');
 const renames=requests.filter(r=>r.path==='/api/chats/c2');check(renames.length===1,'retry does not repeat successful rename');
 for(const [language,fontSize,newName] of [['en',20,'Try again'],['ru',21,'Новая попытка']]){
   setLanguage(language);renderMain();control(t('ui.chat.settings')).click();
   const nameField=input(t('ui.chatSettings.name'),newName);
   input(t('ui.appearance.fontSizeSlider'),String(fontSize));
   const save=async()=>{click(t('ui.common.save'));await settle();};
   failRename=true;await save();
   const notice=document.querySelector('#dialog-form-error');
   const failure=t('ui.chatSettings.nameFailed',{error:'chat folder unavailable'});
   check(d().open&&nameField.getAttribute('aria-invalid')==='true'&&
     notice.innerText===failure+'\\n'+t('ui.appearance.saved'),
     'separate the rename error and appearance confirmation on screen in '+language);
   check(state.appearance.fontSize===fontSize&&getComputedStyle(document.querySelector('#message-input')).fontSize===fontSize+'px',
     'failed local operation does not block shared style');
   const appearanceWrites=requests.filter(r=>r.path==='/api/settings/appearance').length;
   await save();
   check(d().open&&!notice.hidden&&notice.textContent===failure,
     'second rename failure reports only the retried name, without contradicting the saved appearance');
   failRename=false;await save();
   check(!d().open&&requests.filter(r=>r.path==='/api/settings/appearance').length===appearanceWrites,'retry does not repeat successful appearance save');
 }
 selectedProject='pc';selectedChat='cc';selectedAgent='lead';renderMain();control('Настройки чата').click();
 check([...actions.children].map(n=>n.dataset.tool).join()==='tasks,chat,hideDetails,team,gear'&&run.isConnected&&
   !document.querySelector('.agent-tab-add'),'control chat keeps run without add');
 check(!control('Название чата')&&!d().querySelector('.sidebar-delete,.confirm-delete'),'control settings offer no local operations');
 check(d().textContent.includes('Оформление — для всех чатов'),'control can change shared appearance');d().close();
 selectedProject='p1';selectedChat=null;renderMain();check(document.querySelector('.rail-actions').lastElementChild.getAttribute('aria-label')==='Настройки проекта','project gear same right-hand position');
 check(!run.isConnected&&help.hidden,'project view removes run and its hint');
 check(!document.querySelector('.topbar')&&document.querySelector('.page-heading .limits-button'),'project limits share its heading');
 control('Настройки проекта').click();check(d().textContent.includes('Название проекта')&&!d().textContent.includes('Оформление — для всех чатов'),'project gear opens project settings');d().close();
 // The same icons have different meanings in a project, a team and Telegram Control.
 async function checkHint(button,key){
   button.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'mouse'}));
   for(let i=0;i<50&&tip.hidden;i++)await sleep(15);
   const rect=tip.getBoundingClientRect(),text=t('ui.rail.'+key);
   check(!tip.hidden&&help.hidden&&button.getAttribute('aria-description')===text&&
     tip.textContent===button.getAttribute('aria-label')+text&&
     rect.left>=0&&rect.right<=rail.getBoundingClientRect().left&&rect.top>=0&&rect.bottom<=innerHeight,
     'visible, accessible tool help for '+key+' in '+currentLanguage());
   button.dispatchEvent(new PointerEvent('pointerleave',{pointerType:'mouse'}));
 }
 async function checkTools(expected){
   renderMain();
   if(selectedChat)check(!help.hidden,'start hint visible before hovering a tool in a stopped chat');
   check(actions.childElementCount===expected.length,'all tools accounted for');
   for(const [i,key] of expected.entries())await checkHint(actions.children[i],key);
 }
 const requestsBeforeHelp=requests.length;
 for(const [language,toggleKey] of [['en','expandHint'],['ru','collapseHint']]){
   setLanguage(language);
   selectedProject='p1';selectedChat=null;
   await checkTools(['compare','new','project']);
   await checkHint(toggle,toggleKey);
   selectedChat='c2';machines={peers:[{state:'ready'}]};
   await checkTools(['tasks','compare','history','delivery','hideDetails','team','invite','copy','telegram','link','chat']);
   machines.links=[{chatId:'c2',state:'active'}];renderMain();
   await checkHint(actions.querySelector('[data-tool="link"]'),'linkExisting');
   machines=previousMachines;selectedProject='pc';selectedChat=null;
   await checkTools(['telegramSettings']);
   selectedChat='cc';
   await checkTools(['tasks','delivery','hideDetails','agent','appearance']);
   toggle.click();
   await checkHint(toggle,toggleKey==='expandHint'?'collapseHint':'expandHint');
 }
 check(requests.length===requestsBeforeHelp,'reading tool help sends no requests');
 selectedProject='p1';
 selectedChat='c2';selectedAgent='lead';renderMain();control('Настройки чата').click();
 input('Размер шрифта','999');control('Размер шрифта').dispatchEvent(new FocusEvent('blur'));check(control('Размер шрифта').value==='24','size clamps on blur');
 input('Код цвета фона','#bad');click('Сохранить');await settle();check(d().open&&control('Код цвета фона').getAttribute('aria-invalid')==='true','invalid color remains visible and unsaved');
 input('Код цвета фона','#202635');input('Размер шрифта — ползунок','16');
 out.screenshot='appearance.png';
 }catch(error){out.error=String(error.stack);}
 window.__result=JSON.stringify(out);document.title='done';
})();`;
  let html = read('src/editor/ui/index.html').replace('<script type="module" src="/app.js"></script>', '')
    .replace('data-theme=""','data-theme="graphite"')
    .replace('<link rel="stylesheet" href="/style.css" />', '<style>' + editorStyles() + '</style>')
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
