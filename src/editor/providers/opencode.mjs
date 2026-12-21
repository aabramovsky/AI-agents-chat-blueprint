import path from 'node:path';
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { discoveryError } from './contract.mjs';
import { openCodeExecutable, OPEN_CODE_VERSION, sameOpenCodePath, verifyInstalledOpenCode } from './opencode-profile.mjs';
import { openCodeConfiguration, openCodeLocation, openCodePermissions, verifyOpenCodeConfiguration, verifyOpenCodeSession } from './opencode-policy.mjs';
import { startOpenCodeServer } from './opencode-transport.mjs';
import { OpenCodeSession } from './opencode-session.mjs';
import { openCodeModelId } from './opencode-events.mjs';

const catalogOnlyFree = new Set(['opencode/deepseek-v4.1-flash-free']);

export async function openCodeCatalog(server,cwd,signal) {
  const read = endpoint=>server.api('GET',openCodeLocation(endpoint,cwd),{signal});
  let result=[];
  // Loading an isolated location can briefly leave the catalog empty while
  // its connected integrations activate. All these reads are non-generating.
  for (let attempt=0;attempt<5;attempt++) {
    if (attempt) await delay(100,undefined,{signal});
    const providerPage=await read('/api/provider');
    const integrationPage=await read('/api/integration');
    const preferred=await read('/api/model/default');
    const modelPage=await read('/api/model');
    if (![modelPage,providerPage,integrationPage,preferred].every(page=>sameOpenCodePath(page?.location?.directory,cwd))
      || ![modelPage,providerPage,integrationPage].every(page=>Array.isArray(page.data)))
      throw new Error('OpenCode model catalog does not belong to the requested location');
    result=availableModels(modelPage.data,providerPage.data,integrationPage.data,preferred.data);
    if (result.length) break;
  }
  return result;
}

function availableModels(models,providerList,integrations,preferred) {
  const providers = new Map(providerList.map(item=>[item.id,item]));
  const connections = new Map(integrations.map(item=>[item.id,item.connections]));
  const result=[];
  for (const model of models) {
    if (model?.type!=='chat'||model.enabled!==true||!model.id||!model.providerID) continue;
    const provider=providers.get(model.providerID);
    if (!provider||provider.activation==='disabled') continue;
    const available=connections.get(provider.integrationID);
    const connected=Array.isArray(available)&&available.some(connection=>
      (connection.type==='credential'||connection.type==='env')&&!connection.status);
    const id=openCodeModelId(model);
    const free=catalogOnlyFree.has(id);
    if (!free&&!connected) continue;
    result.push({ ...model, selectionId:id, connected, free, isDefault:openCodeModelId(preferred)===id,
      label:`${typeof provider.name==='string'?provider.name:provider.id} / ${typeof model.name==='string'?model.name:model.id}` });
  }
  return result;
}

export function opencodeDriver({application, dataDir, startServer=startOpenCodeServer}={}) {
  const servers = new Map();
  async function acquire(executable, root) {
    const file=openCodeExecutable(application,executable);
    if (!file) throw new Error('OpenCode 2.5.1 was not found');
    if (typeof root!=='string'||!path.isAbsolute(root)||(dataDir&&!sameOpenCodePath(root,dataDir)))
      throw new Error('OpenCode profile does not belong to this Editor');
    const key=process.platform==='win32'?path.resolve(root).toLowerCase():path.resolve(root);
    let entry=servers.get(key);
    if (!entry) {
      const promise=verifyInstalledOpenCode(application,file).then(()=>startServer(file,root,openCodeConfiguration));
      entry={file,users:0,promise,sessions:new Set(),exit:new AbortController()};
      const current=entry;
      servers.set(key,current);
      entry.promise.then(server=>server.exited,()=>null).then(()=>{
        if (servers.get(key)===current) servers.delete(key);
        current.exit.abort();
      });
    }
    if (!sameOpenCodePath(entry.file,file)) throw new Error('Another OpenCode executable is using this Editor profile');
    entry.users++;
    let server;
    try { server=await entry.promise; }
    catch (error) { entry.users--; throw error; }
    let released=false;
    const release=async()=>{
      if (released) return;
      released=true;
      if (--entry.users===0) {
        if (servers.get(key)===entry) servers.delete(key);
        await server.close();
      }
    };
    return {server,release,sessions:entry.sessions,exitSignal:entry.exit.signal};
  }

  return {
    id:'opencode',
    label:'OpenCode',
    async discover({executable}={}) {
      const file=openCodeExecutable(application,executable);
      if (!file) return {ok:false,executable:null,models:[],permissions:['ask'],
        ...discoveryError('OpenCode 2.5.1 was not found','errors.opencode.unavailable')};
      let lease;
      try {
        lease=await acquire(file,dataDir);
        const {server}=lease, cwd=server.profile.cwd;
        await verifyOpenCodeConfiguration(server,cwd);
        const catalog=await openCodeCatalog(server,cwd);
        return {ok:true,error:null,executable:file,version:OPEN_CODE_VERSION,permissions:['ask'],
          models:catalog.map(model=>({id:model.selectionId,label:model.label,efforts:[],defaultEffort:null,
            isDefault:model.isDefault,free:model.free,connected:model.connected}))};
      } catch (error) {
        const message='OpenCode private discovery failed';
        return {ok:false,executable:file,models:[],permissions:['ask'],
          ...discoveryError(message,'errors.opencode.startFailed',{detail:message})};
      } finally { await lease?.release().catch(()=>{}); }
    },
    async deleteSession({binding,executable}) {
      const {id,profileId}=binding;
      if (!/^ses_[a-z0-9]{32}$/i.test(id)||!profileId) return false;
      const cwd=realpathSync(binding.cwd);
      const lease=await acquire(executable,dataDir);
      const {server,sessions}=lease;
      try {
        if (server.profile.profileId!==profileId||sessions.has(id)) return false;
        await verifyOpenCodeConfiguration(server,cwd);
        const location=await server.api('GET',openCodeLocation('/api/location',cwd));
        if (!sameOpenCodePath(location?.directory,cwd)||!location.project?.id) return false;
        const endpoint='/api/session/'+id;
        const {data}=await server.api('GET',endpoint);
        if (data?.id!==id||data.metadata?.agentsChatProfile!==profileId) return false;
        verifyOpenCodeSession(data,location,openCodePermissions(location),true);
        const active=await server.api('GET','/api/session/active');
        if (!active?.data||typeof active.data!=='object'||Array.isArray(active.data)||
            Object.hasOwn(active.data,id)||sessions.has(id)) return false;
        await server.api('DELETE',endpoint);
        try { await server.api('GET',endpoint); }
        catch (error) { return error.status===404; }
        return false;
      } finally { await lease.release(); }
    },
    async readLimits({executable}={}) {
      let lease;
      try {
        lease=await acquire(executable,dataDir);
        const {server}=lease;
        await verifyOpenCodeConfiguration(server,server.profile.cwd);
        const value=await server.api('GET',openCodeLocation('/api/experimental/usage/limits',server.profile.cwd),{timeout:4000});
        if (!sameOpenCodePath(value?.location?.directory,server.profile.cwd))
          throw new Error('OpenCode limits do not belong to the requested location');
        if (value.data===null) return null;
        if (!value.data||typeof value.data!=='object'||Array.isArray(value.data))
          throw new Error('OpenCode returned malformed limits');
        return value.data;
      } finally { await lease?.release().catch(()=>{}); }
    },
    open(options,emit) {
      return new OpenCodeSession(options,emit,()=>acquire(options.executable,options.dataDir??dataDir),openCodeCatalog);
    },
  };
}
