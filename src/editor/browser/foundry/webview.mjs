import {connect} from 'node:net';
import {randomUUID} from 'node:crypto';
import {execute,tabPage,capabilities,commonOperations} from './operations.mjs';
import {pageOperation} from './page.mjs';

export function shellRequest(pipeName, command, args={}) {
  return new Promise((resolve,reject)=>{
    const requestId=randomUUID();
    const socket=connect('\\\\.\\pipe\\'+pipeName,()=>socket.write(JSON.stringify({command,...args,requestId})+'\n'));
    let line='';
    socket.setEncoding('utf8');
    socket.setTimeout(10000,()=>socket.destroy(Error('shell-timeout')));
    socket.on('error',reject).on('end',()=>reject(Error('shell-disconnected')));
    socket.on('data',piece=>{
      line+=piece;
      if(line.length>1024*1024) return socket.destroy(Error('oversize'));
      if(!line.includes('\n')) return;
      socket.destroy();
      try{
        const response=JSON.parse(line);
        if(!response.success || response.requestId!==requestId) throw Error('shell-refused');
        resolve(JSON.parse(response.resultJson));
      } catch(e){reject(e)}
    });
  });
}

// Acquire exactly one selected document. No UI state from other tabs travels
// over the pipe. Older products ignore tabSummariesOnly and must fail here.
export async function captureGrant(request,mode){
  if(!['ONE','ALL'].includes(mode))throw Error('Unknown grant');
  const state=await request('GetShellState',{tabSummariesOnly:true});
  if(!Array.isArray(state.summaries))throw Error('Update the browser shell before using this adapter.');
  if(mode==='ALL')return {mode};
  const [tab]=state.summaries;
  if(!tab?.origin || tab.isLoading || !Number.isInteger(tab.navigationStartedCount))throw Error('Select a loaded website.');
  const target={targetTabNumber:tab.tabNumber,expectedNavigationStartedCount:tab.navigationStartedCount};
  const identity=await evaluate(request,target,{op:'identify',origin:tab.origin});
  if(!identity?.documentKey)throw Error('Cannot identify this document.');
  return {mode,target,key:identity.documentKey,tab:summary(tab)};
}

function summary(t){return {id:t.tabNumber,site:t.origin,title:t.header}}
function evaluate(request,target,data){
  return request('EvaluateScript',{...target,script:'('+pageOperation.toString()+')('+JSON.stringify(data)+')'});
}

export function webViewDriver(request,grant,active) {
  const one=grant.mode==='ONE';
  if(!one && grant.mode!=='ALL')throw Error('Unknown grant');
  return async q=>{
    if(!active())return {error:'denied'};
    if(!commonOperations.includes(q.op))return {error:'unsupported'};
    if(q.op==='capabilities')return {...capabilities('webview2',grant.mode.toLowerCase()),browser:'foundry',profile:null};
    if(q.op==='tabs' && q.domain!==undefined)return {error:'unsupported'};
    if(q.op==='tabs' && !one){
      const {summaries}=await request('GetShellState',{tabSummariesOnly:true,allTabs:true});
      return active()?tabPage(summaries.filter(t=>t.origin),q.offset,summary):{error:'denied'};
    }
    if(q.op!=='tabs'){
      if(!Number.isInteger(q.tab) || q.tab<1 || (one && q.tab!==grant.tab.id))return {error:'denied'};
      if(one && q.op!=='inspect' && q.documentKey!==grant.key)return {error:'stale-document'};
    }
    const target=one?grant.target:{targetTabNumber:q.tab};
    const step=async data=>{
      if(!active())return {error:'denied'};
      const out=await evaluate(request,target,one?{...data,origin:grant.tab.site}:data);
      if(!active())return {error:'denied'};
      if(one && ((data.op==='identify' && out?.documentKey!==grant.key) ||
         ['stale-document','restricted'].includes(out?.error)))throw Error('Document changed');
      return out;
    };
    if(q.op==='tabs'){
      const checked=await step({op:'identify'});
      return checked.error?checked:tabPage([grant.tab],q.offset);
    }
    return execute(q,step,active);
  };
}
