import {tabPage} from './operations.mjs';
import {pageOperation} from './page.mjs';

const methods={open:'create',activate:'update',close:'remove',move:'move',moveRight:'move'};
export const tabActions=Object.keys(methods);
export function available(api,op){
  return Object.hasOwn(methods,op) && typeof api.tabs[methods[op]]==='function' &&
    (op==='moveRight' || typeof api.windows?.get==='function') &&
    (op!=='open' || typeof api.windows.getLastFocused==='function');
}

const invalid={error:'invalid-arguments'}, revoked={error:'revoked'};
const ordinary=t=>!t.incognito && t.id>=0 && /^https?:\/\//.test(t.url);
const grouped=t=>t.groupId>=0;
const normal=win=>win?.type==='normal' && !win.incognito;
const stripDot=s=>s.toLowerCase().replace(/\.$/,'');
function domain(value){
  if(typeof value!=='string' || value.length>254 || /[\s\\/:?#@%]/.test(value))return;
  try{
    const host=stripDot(new URL('https://'+value).hostname);
    if(host.split('.').every(s=>/^[a-z0-9-]{1,63}$/.test(s)))return host;
  }catch{}
}
function summary(t){
  return {id:t.id,windowId:t.windowId,index:t.index,active:t.active,site:new URL(t.url).origin,
    title:t.title?.slice(0,100),...(t.pinned && {pinned:true}),...(grouped(t) && {grouped:true})};
}

// Move only the matching IDs. Never set a destination window or detach a group.
async function moveRight(api,tabs,current){
  const windows=new Map();
  for(const t of tabs){
    if(t.pinned || grouped(t))continue;
    if(!windows.has(t.windowId))windows.set(t.windowId,[]);
    windows.get(t.windowId).push(t);
  }
  let moved=0;
  for(const group of windows.values()){
    const ids=group.sort((a,b)=>a.index-b.index).map(t=>t.id);
    if(!current())return revoked;
    let out;
    try{out=await api.tabs.move(ids,{index:-1})}
    catch{return {error:'move-incomplete',checkTabs:true}}
    const done=new Set([].concat(out).map(t=>t.id));
    if(!ids.every(id=>done.has(id)))return {error:'move-incomplete',checkTabs:true};
    moved+=ids.length;
  }
  return {matched:tabs.length,moved,skipped:tabs.length-moved};
}

// Called exclusively under the current ALL grant. Check again after every
// asynchronous lookup before dispatching a browser action.
export async function manageTabs(api,origins,q,current){
  if(!current())return revoked;
  if(q.op!=='tabs' && !available(api,q.op))return {error:'unsupported'};
  if(q.op==='tabs' || q.op==='moveRight'){
    const filter=q.domain!==undefined || q.op==='moveRight';
    const host=filter && domain(q.domain);
    if(filter && !host)return invalid;
    const all=await api.tabs.query({url:origins,windowType:'normal'});
    if(!current())return revoked;
    const tabs=all.filter(t=>{
      if(!ordinary(t))return false;
      if(!filter)return true;
      const name=stripDot(new URL(t.url).hostname);
      return name===host || name.endsWith('.'+host);
    });
    if(q.op==='moveRight')return moveRight(api,tabs,current);
    return tabPage(tabs,q.offset,summary);
  }
  if(q.op==='open'){
    if(typeof q.text!=='string' || q.text.length>2048 ||
       (q.active!==undefined && typeof q.active!=='boolean') ||
       (q.windowId!==undefined && (!Number.isSafeInteger(q.windowId) || q.windowId<0)))return invalid;
    let url;
    try{url=new URL(q.text)}catch{return {error:'bad-url'}}
    if(!/^https?:$/.test(url.protocol) || url.username || url.password)return {error:'bad-url'};
    const win=await (q.windowId===undefined ? api.windows.getLastFocused() : api.windows.get(q.windowId));
    if(!current())return revoked;
    if(!normal(win))return {error:'restricted'};
    const t=await api.tabs.create({windowId:win.id,url:url.href,active:q.active??false});
    return {id:t.id,windowId:t.windowId,active:t.active};
  }
  if(!Number.isSafeInteger(q.tab) || q.tab<0)return invalid;
  const target=await api.tabs.get(q.tab);
  if(!current())return revoked;
  if(!ordinary(target))return {error:'restricted'};
  const win=await api.windows.get(target.windowId);
  if(!current())return revoked;
  if(!normal(win))return {error:'restricted'};
  if(q.op==='activate'){
    const t=await api.tabs.update(q.tab,{active:true});
    return {id:t.id,active:t.active};
  }
  if(q.op==='move'){
    if(!Number.isSafeInteger(q.index) || q.index < -1)return invalid;
    if(target.pinned || grouped(target))return {error:'fixed-tab'};
    const result=await api.tabs.move(q.tab,{index:q.index});
    const t=Array.isArray(result)?result[0]:result;
    return t?.id===q.tab ? {id:t.id,index:t.index} : {error:'move-refused'};
  }
  // Compare the site selected in the list, even if inspect ran after a navigation.
  if(q.op!=='close' || !q.documentKey || typeof q.documentKey!=='string' || typeof q.site!=='string')return invalid;
  if(new URL(target.url).origin!==q.site)return {error:'stale-site'};
  const [r]=await api.scripting.executeScript({target:{tabId:q.tab},func:pageOperation,args:[{op:'identify',origin:q.site}]});
  if(!current())return revoked;
  if(r?.result?.documentKey!==q.documentKey)return {error:'stale-document'};
  await api.tabs.remove(q.tab);
  return {closeRequested:q.tab};
}
