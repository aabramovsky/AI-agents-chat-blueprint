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
import { i18nSupport } from './fixtures/ui-i18n.mjs';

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
 refresh=async()=>{renderSidebar();renderMain();}; connectEvents=()=>{};
 selectedProject='p1';selectedChat='c1';connected=true;
 const parse=s=>{const p=s.match(/rgba?\\(([^)]+)\\)/)[1].split(/[, /]+/).map(Number);return {r:p[0],g:p[1],b:p[2],a:p.length>3?p[3]:1};};
 const lum=c=>{const f=v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;};return .2126*f(c.r)+.7152*f(c.g)+.0722*f(c.b);};
 const ratio=(a,b)=>{const x=lum(a),y=lum(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
 const hex=c=>'#'+[c.r,c.g,c.b].map(v=>Math.round(v).toString(16).padStart(2,'0')).join('');
 const behind=node=>{for(let n=node;n;n=n.parentElement){const c=parse(getComputedStyle(n).backgroundColor);if(c.a>.99)return c;}return {r:255,g:255,b:255,a:1};};
 const targets=[['lead','.composer-footer .button.quiet','кнопка «Прикрепить»'],['lead','.agent-runtime .button.quiet','кнопка «Прервать ход»'],
  ['lead','.kbd','клавиши Ctrl/Enter в подсказке'],['lead','.agent-runtime .badge','значок effort'],['lead','.permissions-bar label','подпись «Разрешения»'],
  ['lead','.permission-status','статус разрешений'],['lead','.model-name','название модели'],['lead','#agent-permissions','список разрешений'],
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
 for(const background of ${JSON.stringify(BACKGROUNDS)}){state.appearance={...DEFAULT_APPEARANCE,backgroundColor:background};measure(background,false);}
 for(const preset of COLOR_PRESETS){state.appearance={...DEFAULT_APPEARANCE,...preset};measure(preset.nameKey,false);}
 state.appearance={...DEFAULT_APPEARANCE,fontFamily:'Georgia',fontSize:20};selectedAgent='lead';renderMain();
 for(const [selector,label] of [['#message-input','поле ввода'],['.composer-footer .button.quiet','кнопка «Прикрепить»'],['#agent-permissions','список разрешений'],['.permission-status','статус разрешений']]){
  const style=getComputedStyle(document.querySelector(selector));out.fonts[label]=style.fontFamily.split(',')[0]+' '+style.fontSize;}
 }catch(error){out.error=String(error.stack);}
 window.__result=JSON.stringify(out);document.title='done';
})();`;
  const html = read('src/editor/ui/index.html').replace('<script type="module" src="/app.js"></script>', '')
    .replace('<link rel="stylesheet" href="/style.css" />', '<style>' + read('src/editor/ui/style.css') + '</style>')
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
  const stock = new Map(out.rows.filter(row => row.stock).map(row => [row.label, row]));
  if (process.env.ACHAT_PROBE_PRINT) {
    for (const row of out.rows) console.log([row.background, row.label, row.missing ? 'нет на странице' : `${row.color} на ${row.on}`, row.ratio ?? '', row.size ?? ''].join(' | '));
    console.log(JSON.stringify(out.fonts));
  }
  const worse = out.rows.filter(row => !row.stock && !row.missing && row.ratio < 4.5 && row.ratio < (stock.get(row.label)?.ratio ?? 0) - 0.05)
    .map(row => `${row.background}: ${row.label} — ${row.color} на ${row.on}, ${row.ratio}:1 (на исходной странице ${stock.get(row.label).ratio}:1)`);
  assert.deepEqual(worse, [], 'controls that became less readable than on the stock page');
});
