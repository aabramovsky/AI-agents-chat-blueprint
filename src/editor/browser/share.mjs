// Owner-facing console for the optional dedicated profile. Closing it revokes access.
import {createInterface} from 'node:readline/promises';
import {connect} from 'node:net';
import {join,resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import {pipePath,receive,sendFrame} from './framing.mjs';
import {captureGrant,shellRequest,webViewDriver} from './foundry/webview.mjs';
const [app,root]=process.argv.slice(2);
const json=f=>JSON.parse(readFileSync(f,'utf8').replace(/^\uFEFF/,''));
const config=json(join(app,'.local/browser-control/config.json'));
const instance=json(join(root,'runtime/control/active-instance.json'));
const expected='agents-chat-browser-'+instance.processId;
if(!config.choices.includes('foundry') || resolve(root).toLowerCase()!==resolve(instance.repositoryRoot).toLowerCase() ||
   instance.pipeName!==expected || json(join(root,'.foundry/browser.json')).id!=='agentschat')throw Error('Wrong browser instance');
function request(op,args){
  if(json(join(root,'runtime/control/active-instance.json')).startedUtc!==instance.startedUtc)throw Error('Instance changed');
  return shellRequest(expected,op,args);
}
const terminal=createInterface({input:process.stdin,output:process.stdout});
const sock=connect(pipePath(config.pipe));
let live=true,driver,description;
const printable=s=>s.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ');
const stop=()=>{live=false;terminal.close();sock.destroy()};
terminal.on('SIGINT',stop);
terminal.on('close',()=>{live=false;sock.destroy()});
sock.on('close',stop);
await once(sock,'connect');
sock.on('error',stop);
receive(sock,msg=>{handle(msg).catch(e=>{console.error(e.message);stop()})});
sendFrame(sock,{native:config.secret});
sendFrame(sock,{type:'agents'});
async function handle(msg){
  if(msg.type==='stop'){
    if(msg.reason==='already-sharing')console.error('This browser is already shared. Stop the other console first.');
    else console.log('Access stopped.');
    return stop();
  }
  if(msg.type==='agents'){
    if(msg.version!==1 || !msg.agents.length)throw Error('No agents connected.');
    msg.agents.forEach((a,i)=>console.log(i+1,printable(a.label)));
    const a=msg.agents[Number(await terminal.question('Agent number (Enter cancels): '))-1];
    if(!a)return stop();
    const mode=await terminal.question('Select a normal website in the browser. Type ONE to share that tab, ALL for this profile, Enter to cancel: ');
    if(!['ONE','ALL'].includes(mode))return stop();
    const grant=await captureGrant(request,mode);
    const target=mode==='ALL'?'All current and future websites in Browser for Agents':
      'Tab '+grant.tab.id+' '+grant.tab.site+' '+grant.tab.title;
    description=printable(a.label+' | '+mode+' | '+target);
    console.log(description);
    if(await terminal.question('Allow reading, typing and clicking? Type YES to confirm: ')!=='YES')return stop();
    driver=webViewDriver(request,grant,()=>live);
    sendFrame(sock,{type:'select',version:1,run:a.id,foundry:true,mode:mode.toLowerCase()});
  }else if(msg.type==='selected'){
    console.log(description+' | '+msg.connection.slice(0,8));
    await terminal.question('Sharing. Press Enter to revoke access. ');
    stop();
  }else if(msg.type==='request' && driver){
    try{
      const result=await driver(msg.command);
      if(live)sendFrame(sock,{type:'response',id:msg.id,result});
    }catch{
      console.error('The document or browser is no longer available. Access stopped. Check before retrying.');
      stop();
    }
  }
}
