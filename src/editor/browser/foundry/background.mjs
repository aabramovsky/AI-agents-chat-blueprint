import { execute, version, tabPage, capabilities } from './operations.mjs';
import { pageOperation } from './page.mjs';
import { tabActions, available, manageTabs } from './tabs.mjs';
import { isGroup, browserFamily, profileLabel } from './identity.mjs';

const api = globalThis.browser ?? chrome;
const family = browserFamily(globalThis.navigator);
const origins = ['http://*/*','https://*/*'];
const popups = new Set();
const alarm='restore-browser-access';
const validAuthority=id=>typeof id==='string' && /^[a-f0-9]{64}$/.test(id);
const member=id=>typeof id==='string' && /^member:[a-f0-9]{64}$/.test(id);
const website=tab=>tab && !tab.incognito && /^https?:\/\//.test(tab.url);

// Only grant is durable. A native connection, a selection acknowledgement
// and an operation belong to one live transport and never enter storage.
let grant, pending, port, authority, channel, selecting, request;
let agents=[], supportsGroups=false, refreshes=0, error='', restoring=true, unbound=false;
let revision=0, writes=Promise.resolve(), handshake, revoking=false, oversized=false, pausing;
function update() {
  const mode=grant?.mode ?? 'off';
  const paused=revoking || error==='storage' || (grant && !channel);
  api.action.setBadgeText({text:paused?'!':{off:'×',one:'1',all:'ALL'}[mode]});
  api.action.setBadgeBackgroundColor({color:paused?'#915600':{off:'#9d3744',one:'#915600',all:'#18704a'}[mode]});
  for(const p of popups) p.postMessage({mode,agents,supportsGroups,run:grant?.run,tab:unbound?undefined:grant?.tab,
    browser:family,profile:grant?.profile,connection:channel,error:unbound?'tab':error,
    revision,revoking,oversized,needsConsent:!!grant?.paused,loading:revoking || !!pausing || restoring || refreshes>0 || !!pending || !!selecting});
}
function save(data) {
  const job=writes.then(async()=>{
    if(data)return api.storage.local.set(data);
    // Erase the record even if setting a value fails (quota, transient error).
    try{await api.storage.local.remove('grant')}
    catch{await api.storage.local.set({grant:null})}
  });
  writes=job.catch(()=>{});
  return job;
}
function reset() {
  const old=port;
  port=authority=channel=selecting=request=null;
  clearTimeout(handshake);
  agents=[];
  supportsGroups=oversized=false;
  refreshes=0;
  old?.disconnect();
}
async function deny() {
  if(revoking && error!=='revoke')return;
  revoking=true;
  revision++;
  grant=pending=pausing=null;
  unbound=restoring=false;
  reset();
  error='revoking';
  api.alarms.clear(alarm);
  update();
  // Serialize with any save already in flight so OFF always wins.
  try{
    await save(null);
    revoking=false;
    error='stopped';
  }catch{
    // Independent browser-level barrier if local storage is entirely offline.
    // Do not claim durable OFF. The owner must retry or disable the add-on.
    try{await api.permissions.remove({origins})}catch{}
    error='revoke';
  }
  update();
}
// A site grant can be removed out of band, including as the emergency OFF
// barrier. Persist the block before a popup can request those rights again.
// A later prompt, failed choice or reconnect must never revive that recipient.
async function pauseSites(){
  if(!grant || grant.paused)return;
  const blocked=grant=pausing={...grant,paused:true};
  revision++;
  pending=selecting=channel=request=null;
  clearTimeout(handshake);
  api.alarms.clear(alarm);
  error='sites';
  update();
  try{
    await save({grant:blocked});
    if(pausing===blocked){pausing=null;update()}
  }catch{
    if(pausing===blocked)return deny();
  }
}
function offline(reason='offline') {
  reset();
  error=reason;
  if(grant && !grant.paused && !unbound)api.alarms.create(alarm,{delayInMinutes:1});
  update();
}
function watchHandshake(){
  clearTimeout(handshake);
  handshake=setTimeout(()=>offline(),12000);
  handshake.unref?.();
}

async function command(permit,q,current) {
  const all=permit.mode==='all';
  if(q.op==='capabilities') {
    const extra=all ? tabActions.filter(op=>available(api,op)) : [];
    return {...capabilities('extension',permit.mode,extra),browser:family,profile:permit.profile};
  }
  if(tabActions.includes(q.op) || (all && q.op==='tabs')){
    if(!all)return {error:'denied'};
    if(q.op!=='tabs' && q.connection!==channel)return {error:'denied'};
    return manageTabs(api,origins,q,current);
  }
  const id=q.op==='tabs'?permit.tab:q.tab;
  if(!Number.isInteger(id) || (!all && permit.tab!==id))return {error:'denied'};
  if(q.op==='tabs' && q.domain!==undefined)return {error:'unsupported'};
  const target=await api.tabs.get(id);
  if(!current())return {error:'denied'};
  if(!website(target))return {error:'restricted'};
  if(q.op==='tabs'){
    return tabPage([{id,site:new URL(target.url).origin,title:target.title?.slice(0,100)}],q.offset);
  }
  // Navigation changes the document key, never the identity of this tab.
  return execute(q, async data=>{
    const [r]=await api.scripting.executeScript({target:{tabId:id},func:pageOperation,args:[data]});
    return r?.result ?? {error:'unavailable'};
  },current);
}
async function dispatch(source,msg) {
  const permit=grant;
  request=msg;
  const attached=()=>port===source && request===msg;
  const current=()=>attached() && grant===permit && !msg.expired;
  let result;
  try {result=await command(permit,msg.command,current)}
  catch {result={error:'unavailable'}}
  if(!attached())return;
  // Acknowledge expiry only when the outstanding browser call has settled.
  if(!current())result={error:msg.expired?'expired':'revoked'};
  request=null;
  source.postMessage({type:'response',id:msg.id,result});
}
async function attach(){
  if(!grant || grant.paused || !authority || selecting || channel || unbound || pending)return;
  if(grant.authority!==authority){error='binding';update();return}
  const attempt=selecting=grant;
  watchHandshake();
  update();
  try{
    const ok=await api.permissions.contains({origins});
    if(selecting!==attempt)return;
    if(!ok)return pauseSites();
    const {run,profile,mode}=attempt;
    port.postMessage({type:'select',run,version,browser:family,profile,mode,authority});
  }catch{if(selecting===attempt)offline()}
}
function openHost() {
  if(revoking || error==='storage'){update();return}
  try{
    if(!port){
      const source=port=api.runtime.connectNative('org.browserfoundry.control_v1');
      source.onDisconnect.addListener(()=>{
        void api.runtime.lastError;
        if(port===source)offline();
      });
      source.onMessage.addListener(msg=>{
        if(port!==source)return;
        if(msg.type==='agents'){
          if(msg.version!==version || !validAuthority(msg.authority))return offline('version');
          if(authority && authority!==msg.authority)return offline('binding');
          authority=msg.authority;
          if(refreshes)refreshes--;
          if(!refreshes && !selecting)clearTimeout(handshake);
          if(!msg.bindingOnly){
            agents=msg.agents.filter(a=>member(a.id));
            supportsGroups=msg.supportsGroups===true;
            oversized=msg.oversized===true;
          }
          if(!grant || channel)error='';
          update();
          return attach();
        }
        if(msg.type==='selected' && selecting && selecting===grant && grant.run===msg.run && msg.connection){
          channel=msg.connection;
          selecting=null;
          if(!refreshes)clearTimeout(handshake);
          error='';
          api.alarms.clear(alarm);
          update();
        }else if(msg.type==='stop')offline('binding');
        else if(msg.type==='expired' && request && request.id===msg.id)request.expired=true;
        else if(msg.type==='request' && channel && grant && !request)return dispatch(source,msg);
      });
    }
    refreshes++;
    watchHandshake();
    update();
    port.postMessage({type:'agents',persistent:true,bindingOnly:!popups.size});
  }catch{offline()}
}
async function choose(m) {
  if(m.mode==='off')return deny();
  if(revoking || pausing || restoring || !authority || refreshes || pending || selecting || m.revision!==revision ||
    !['one','all'].includes(m.mode))return;
  if(isGroup(m.run) ? !supportsGroups : !agents.some(a=>a.id===m.run))return;
  const profile=profileLabel(m.profile);
  if(m.profile && !profile){error='profile';update();return}
  const p=pending={mode:m.mode,run:m.run,authority,profile};
  if(m.mode==='one')p.tab=m.tab;
  update();
  let failure='restricted';
  try{
    if(p.mode==='one'){
      const tab=await api.tabs.get(p.tab);
      if(pending!==p || tab.id!==p.tab || !website(tab) || !tab.active || tab.status==='loading' ||
          tab.url!==m.url)return;
      const [r]=await api.scripting.executeScript({target:{tabId:p.tab},func:pageOperation,
        args:[{op:'identify',expectedUrl:tab.url}]});
      if(pending!==p || !r?.result?.documentKey)return;
      // Tab IDs are unique only within a browser session. Never recover by URL or index.
      failure='session';
      const {browserSession}=await api.storage.session.get('browserSession');
      if(pending!==p)return;
      p.session=browserSession || crypto.randomUUID();
      if(!browserSession)await api.storage.session.set({browserSession:p.session});
    }
    failure='sites';
    if(pending!==p || !await api.permissions.contains({origins}) || pending!==p)return;
    failure='profile';
    // This is the consent point, before any native acknowledgement. Navigation
    // from here on belongs to the chosen tab. Removal still cancels the grant.
    committing=p;
    await save({grant:p,...(m.saveProfile && {profile})});
    if(pending!==p)return;
    grant=p;
    pending=channel=null;
    unbound=false;
    revision++;
    error='';
    if(port && authority===p.authority)return attach();
    reset();
    openHost();
  }catch{
    // Keep the former grant on an unsuccessful choice.
  }finally{
    if(committing===p)committing=null;
    if(pending===p){pending=null;error=failure;update();attach()}
  }
}
let committing;
function removed(id) {
  if(id===pending?.tab && pending!==committing){
    pending=null;error='restricted';update();
  }
  if(id===committing?.tab || (!unbound && id===grant?.tab))return deny();
}
function navigation(id,change){
  if((change.status==='loading'||change.url) && pending?.tab===id && committing!==pending){
    pending=null;error='restricted';update();attach();
  }
}
async function restore(){
  const rev=revision;
  try{
    const {grant:saved}=await api.storage.local.get('grant');
    if(!saved || revision!==rev)return;
    if(!validAuthority(saved.authority) || !(isGroup(saved.run)||member(saved.run)) ||
      !['one','all'].includes(saved.mode))throw Error('invalid grant');
    grant=saved;
    if(saved.mode==='one'){
      unbound=true;
      const {browserSession}=await api.storage.session.get('browserSession');
      if(revision!==rev || !browserSession || saved.session!==browserSession || !Number.isInteger(saved.tab))return;
      const tab=await api.tabs.get(saved.tab);
      if(revision!==rev || tab.id!==saved.tab || tab.incognito)return;
      unbound=false;
    }
    if(saved.paused){error='sites';return}
    if(!await api.permissions.contains({origins})){
      if(revision===rev)await pauseSites();
      return;
    }
    if(revision===rev)openHost();
  }catch{
    if(revision===rev)error='storage';
  }finally{
    restoring=false;
    update();
  }
}
const startup=restore();
api.runtime.onStartup.addListener(()=>startup); // Wake the event page even with no toolbar menu.
api.runtime.onConnect.addListener(p=>{
  if(p.name!=='permission' || p.sender?.url!==api.runtime.getURL('popup.html'))return;
  popups.add(p);
  p.onDisconnect.addListener(()=>{
    popups.delete(p);
    if(!popups.size && !grant && !pending)reset();
  });
  p.onMessage.addListener(choose);
  if(restoring)startup.then(()=>{if(popups.has(p) && !port)openHost()});
  else openHost();
});
api.alarms.onAlarm.addListener(async a=>{
  if(a.name!==alarm)return;
  await startup;
  if(grant && !grant.paused && !unbound && !port)openHost();
});
function closeTab(id){return restoring ? startup.then(()=>removed(id)) : removed(id)}
api.tabs.onRemoved.addListener(closeTab);
api.tabs.onReplaced?.addListener((_,oldId)=>closeTab(oldId));
api.tabs.onUpdated.addListener(navigation);
api.permissions.onRemoved.addListener(changes=>{
  if(!changes.origins?.length || !grant || grant.paused || unbound)return;
  reset();
  return pauseSites().then(()=>{if(popups.size && !revoking && grant?.paused)openHost()});
});
