import { execute, version, tabPage, capabilities } from './operations.mjs';
import { pageOperation } from './page.mjs';
import { tabActions, available, manageTabs } from './tabs.mjs';
import { isGroup, browserFamily, profileLabel } from './identity.mjs';

const api = globalThis.browser ?? chrome;
const family = browserFamily(globalThis.navigator);
const origins = ['http://*/*','https://*/*'];
const popups = new Set();
let connection, grant, pending, agents=[], lastError='', refreshes=0, supportsGroups=false;
function update() {
  const mode=grant?.mode ?? 'off';
  const text={off:'×',one:'1',all:'ALL'}[mode];
  api.action.setBadgeText({text});
  api.action.setBadgeBackgroundColor({color:{off:'#9d3744',one:'#915600',all:'#18704a'}[mode]});
  for(const port of popups) port.postMessage({mode,agents,supportsGroups,run:grant?.run,tab:grant?.tab,domain:grant?.domain,
    browser:family,profile:grant?.profile,connection:grant?.connection,error:lastError,loading:refreshes>0 || !!pending});
}
function stop(error='') {
  grant=pending=null;
  lastError=error;
  const old=connection;
  connection=null;
  agents=[];
  supportsGroups=false;
  refreshes=0;
  old?.disconnect();
  update();
}
async function command(permit, q) {
  const current=()=>grant===permit;
  const all=permit.mode==='all';
  if(q.op==='capabilities') {
    const extra=all ? tabActions.filter(op=>available(api,op)) : [];
    return {...capabilities('extension',permit.mode,extra),browser:family,profile:permit.profile};
  }
  if(tabActions.includes(q.op) || (all && q.op==='tabs')){
    if(!all)return {error:'denied'};
    if(q.op!=='tabs' && (!permit.connection || q.connection!==permit.connection))return {error:'denied'};
    return manageTabs(api,origins,q,current);
  }
  if(q.op==='tabs') {
    if(q.domain!==undefined)return {error:'unsupported'};
    const [r]=await api.scripting.executeScript({target:{tabId:permit.tab},func:pageOperation,args:[{op:'identify'}]});
    if(r?.result?.documentKey!==permit.key){
      if(current())stop('stopped');
      return {error:'stale-document'};
    }
    return tabPage([{id:permit.tab,site:permit.domain,title:permit.title}],q.offset);
  }
  if(!Number.isInteger(q.tab) || (permit.mode==='one' && permit.tab!==q.tab)) return {error:'denied'};
  if(permit.mode==='one' && q.op!=='inspect' && q.documentKey!==permit.key) return {error:'stale-document'};
  const target=await api.tabs.get(q.tab);
  if(target.incognito || !/^https?:\/\//.test(target.url)) return {error:'restricted'};
  if(permit.mode==='one' && permit.domain!==new URL(target.url).origin) return {error:'denied'};
  return execute(q, async data=>{
    const [r]=await api.scripting.executeScript({target:{tabId:q.tab},func:pageOperation,args:[data]});
    if(!r?.result) return {error:'unavailable'};
    if(permit.mode==='one' && data.op==='identify' && r.result.documentKey!==permit.key) return {error:'stale-document'};
    return r.result;
  },current);
}
function openHost() {
  if(connection){connection.postMessage({type:'agents'});return}
  const port=api.runtime.connectNative('org.browserfoundry.control_v1');
  connection=port;
  port.onDisconnect.addListener(()=>{
    void api.runtime.lastError;
    if(port===connection) stop('offline');
  });
  port.onMessage.addListener(async msg=>{
    if(port!==connection) return;
    if(msg.type==='agents'){
      if(msg.version!==version) return stop('version');
      if(refreshes) refreshes--;
      agents=msg.agents;
      supportsGroups=msg.supportsGroups===true;
      lastError='';
      update();
    } else if(msg.type==='selected' && pending?.sent && pending.run===msg.run){
      grant={...pending,connection:msg.connection};pending=null;update();
    } else if(msg.type==='stop') stop('stopped');
    else if(msg.type==='request' && grant) {
      const permit=grant;
      let result;
      try { result=await command(permit,msg.command); }
      catch {result={error:'unavailable'};}
      if(port===connection && grant===permit) port.postMessage({type:'response',id:msg.id,result});
    }
  });
  port.postMessage({type:'agents'});
}
async function choose(m) {
  if(m.mode==='off'){
    stop('stopped');
    return;
  }
  if(!connection || refreshes || pending || !['one','all'].includes(m.mode))return;
  if(isGroup(m.run) ? !supportsGroups : !agents.some(a=>a.id===m.run))return;
  // Subscribe the attempt to navigation and removal before either asynchronous lookup.
  const profile=profileLabel(m.profile);
  if(m.profile && !profile)return stop('profile');
  const p={mode:m.mode,run:m.run,tab:m.mode==='one'?m.tab:undefined,profile};
  grant=null;
  pending=p;
  update();
  try {
    if(p.mode==='one'){
      const tab=await api.tabs.get(p.tab);
      if(pending!==p) return;
      if(tab.id!==p.tab || tab.incognito || !tab.active || tab.status==='loading' ||
         tab.url!==m.url || !/^https?:\/\//.test(tab.url)) return stop('restricted');
      p.domain=new URL(tab.url).origin;
      p.title=tab.title?.slice(0,100);
      const [r]=await api.scripting.executeScript({target:{tabId:p.tab},func:pageOperation,
        args:[{op:'identify',expectedUrl:tab.url}]});
      if(pending!==p) return;
      if(!r?.result?.documentKey) return stop('restricted');
      p.key=r.result.documentKey;
    } else {
      const allowed=await api.permissions.contains({origins});
      if(pending!==p) return;
      if(!allowed) return stop('restricted');
    }
    if(m.saveProfile){
      try{await api.storage.local.set({profile})}
      catch{if(pending===p)stop('profile');return}
      if(pending!==p)return;
    }
    p.sent=true;
    connection.postMessage({type:'select',run:p.run,version,browser:family,profile,mode:p.mode});
  } catch {
    if(pending===p) stop('restricted');
  }
}
api.runtime.onConnect.addListener(port=>{
  if(port.name!=='permission' || port.sender?.url!==api.runtime.getURL('popup.html')) return;
  popups.add(port);
  port.onDisconnect.addListener(()=>{
    popups.delete(port);
    if(!popups.size && !grant && !pending?.sent) stop();
  });
  port.onMessage.addListener(choose);
  // Every popup asks for a fresh roster. Keep revoke available while replies are in flight.
  refreshes++;
  update();
  try { openHost(); } catch {stop('offline')}
});
function removed(id) {if(id===(grant||pending)?.tab) stop('stopped')}
api.tabs.onRemoved.addListener(removed);
api.tabs.onReplaced?.addListener((_,oldId)=>removed(oldId));
api.tabs.onUpdated.addListener((id,change)=>{if(change.status==='loading'||change.url) removed(id)});
api.permissions.onRemoved.addListener(()=>{if((grant||pending)?.mode==='all')stop()});
update();
