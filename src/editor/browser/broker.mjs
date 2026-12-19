import {createServer} from 'node:net';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pipePath,sendFrame,receive} from './framing.mjs';
import {tabActions} from './foundry/tabs.mjs';
import {groups,isGroup,profileLabel} from './foundry/identity.mjs';

// Apply a group to the authenticated caller, including runs registered after
// selection. Display names and fields supplied in the command are not identity.
function permits(peer,agent){
  const run=peer?.run;
  return run===agent.id || run===groups.any ||
    (run===groups.codex && agent.provider==='codex') ||
    (run===groups.claude && agent.provider==='claude');
}

export function loadBrowserControl(installation) {
  if(!installation || process.platform!=='win32')return;
  try{
    const file=join(installation.application,'.local','browser-control','config.json');
    const config=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
    if(config.rootId!==installation.rootId || !/^[a-f0-9]{64}$/.test(config.secret)) throw Error('Invalid browser control installation');
    return new BrowserBroker(config);
  } catch(e) {
    if(e.code!=='ENOENT')console.warn('Browser control unavailable:',e.code || 'invalid configuration');
  }
}

// One local socket server per opted-in Editor. No browser operations on the manager
// thread. A single pending request per connection means no implicit queue or replay.
export class BrowserBroker {
  #agents=new Map();
  #tokens=new Map();
  #peers=new Map();
  #sockets=new Set();
  #server;
  #foundry;
  constructor({pipe,secret}) {
    if(!/^[a-f0-9]{64}$/.test(secret))throw Error('Invalid browser installation key');
    this.pipe=pipe;
    this.#server=createServer(s=>this.#accept(s,secret));
    this.#server.maxConnections=128;
    this.#server.on('error',e=>console.warn('Browser control unavailable:',e.code));
    this.#server.listen(pipePath(pipe)).unref();
  }
  get listening(){return this.#server.listening}
  register(label,isLive,caption,provider){
    const agent={id:randomUUID(),label:label.slice(0,200),caption:caption?.slice(0,80),isLive,provider};
    const token=randomBytes(32).toString('hex');
    this.#agents.set(agent.id,agent);
    this.#tokens.set(token,agent);
    return {channel:this.pipe+':'+token,close:()=>{
      this.#agents.delete(agent.id);
      this.#tokens.delete(token);
      for(const peer of this.#peers.values()){
        if(peer.run===agent.id)this.#unselect(peer);
        else if(peer.request?.agent===agent)this.#reply(peer,{error:'revoked'});
      }
    }};
  }
  // A departing member loses its reply immediately. Keep the shared channel
  // busy until the extension completes the action or the request times out.
  #reply(peer,result){
    const q=peer.request;
    if(!q?.client)return;
    sendFrame(q.client,q.discovery && !result.error ? {...result,connection:peer.id} : result);
    q.client.end();
    q.client=null;
  }
  #finish(peer,result){
    if(!peer.request)return;
    clearTimeout(peer.request.timer);
    this.#reply(peer,result);
    peer.request=null;
  }
  #unselect(peer,reason){
    this.#finish(peer,{error:'revoked'});
    if(this.#foundry===peer)this.#foundry=null;
    peer.run=null;
    peer.identity=null;
    if(!peer.socket.destroyed)sendFrame(peer.socket,{type:'stop',reason});
  }
  #handle(peer,msg){
    if(msg.type==='agents'){
      const agents=[];
      for(const a of this.#agents.values()) if(a.isLive())agents.push({id:a.id,label:a.label,caption:a.caption});
      sendFrame(peer.socket,{type:'agents',version:1,agents,supportsGroups:true});
    } else if(msg.type==='select'){
      if(msg.version!==1)return this.#unselect(peer);
      if(isGroup(msg.run)){
        if(msg.foundry || !['one','all'].includes(msg.mode))return this.#unselect(peer);
      }else if(!this.#agents.get(msg.run)?.isLive())return this.#unselect(peer);
      // A bound Editor has one dedicated Browser installation. Reject a competing
      // console before it can replace or share the first console's authority.
      if(msg.foundry){
        if(this.#foundry && this.#foundry!==peer)return this.#unselect(peer,'already-sharing');
        this.#foundry=peer;
      }
      this.#finish(peer,{error:'revoked'});
      // A new selection invalidates targets from the previous grant, even on
      // the same long-lived native connection.
      this.#peers.delete(peer.id);
      peer.id=randomUUID();
      this.#peers.set(peer.id,peer);
      peer.run=msg.run;
      // Snapshot labels at selection. A legacy extension has no family or label.
      peer.identity={
        browser:msg.foundry?'foundry':['chrome','edge','opera','firefox'].includes(msg.browser)?msg.browser:null,
        profile:msg.foundry?null:profileLabel(msg.profile),
        mode:['one','all'].includes(msg.mode)?msg.mode:null
      };
      sendFrame(peer.socket,{type:'selected',run:peer.run,connection:peer.id});
    } else if(msg.type==='response' && peer.request && peer.request.id===msg.id){
      if(!peer.request.client || !peer.request.agent.isLive()){
        if(isGroup(peer.run))return this.#finish(peer,{error:'revoked'});
        return this.#unselect(peer);
      }
      this.#finish(peer,msg.result || {error:'missing-result'});
    } else peer.socket.destroy();
  }
  #request(client,{token,command}){
    const fail=error=>{sendFrame(client,{error});client.end()};
    const a=this.#tokens.get(token);
    if(!a?.isLive())return fail('denied');
    if(!command || typeof command.op!=='string')return fail('invalid-command');
    if(command.op==='sessions'){
      const sessions=[],browsers=[];
      for(const p of this.#peers.values())if(permits(p,a)){
        sessions.push(p.id);
        browsers.push({connection:p.id,...p.identity});
      }
      sendFrame(client,browsers.length?{sessions,browsers}:{sessions});client.end();return;
    }
    let peer;
    if(Object.hasOwn(command,'connection')){
      peer=this.#peers.get(command.connection);
      // Labels and the visible short prefix are for human confirmation only.
      if(!peer && (typeof command.connection!=='string' ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(command.connection)))return fail('invalid-connection');
      // A stale ID can only trigger rediscovery. Never route its command to a replacement.
      if(!peer?.run){
        for(const p of this.#peers.values())if(permits(p,a))return fail('connection-changed');
      }
    }else{
      if(tabActions.includes(command.op))return fail('connection-required');
      for(const p of this.#peers.values())if(permits(p,a)){
        if(peer)return fail('choose-connection');
        peer=p;
      }
    }
    if(!permits(peer,a))return fail('denied');
    if(peer.request)return fail('busy');
    const id=randomUUID();
    const discovery=command.op==='tabs' || command.op==='capabilities';
    peer.request={client,id,agent:a,discovery,timer:setTimeout(()=>{
      this.#finish(peer,{error:'timeout-check-before-retry'});
      peer.socket.destroy();
    },12000)};
    client.once('close',()=>{
      if(peer.request?.id!==id)return;
      if(isGroup(peer.run))peer.request.client=null;
      else peer.socket.destroy();
    });
    sendFrame(peer.socket,{type:'request',id,command});
  }
  #accept(socket,secret){
    let peer,used=false;
    this.#sockets.add(socket);
    socket.on('error',()=>socket.destroy());
    socket.setTimeout(5000,()=>socket.destroy());
    socket.on('close',()=>{
      this.#sockets.delete(socket);
      if(peer){this.#peers.delete(peer.id);this.#unselect(peer)}
    });
    receive(socket,msg=>{
      if(peer)return this.#handle(peer,msg);
      if(used)return socket.destroy();
      used=true;
      if(msg.native===secret){
        socket.setTimeout(0);
        peer={id:randomUUID(),socket};
        this.#peers.set(peer.id,peer);
      }else{
        socket.setTimeout(15000);
        this.#request(socket,msg);
      }
    });
  }
  close(){
    for(const s of this.#sockets)s.destroy();
    this.#server.close();
    this.#tokens.clear();this.#agents.clear();
  }
}
