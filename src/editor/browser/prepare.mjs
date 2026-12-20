import {readFileSync,writeFileSync,mkdirSync,renameSync,existsSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes, createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {manifest,assets,chromiumId,firefoxId,hostName} from './foundry/extension.mjs';
const utf8 = f=>readFileSync(f,'utf8').replace(/^\uFEFF/,'');
const json = f=>JSON.parse(utf8(f));
const source = name=>fileURLToPath(new URL('./foundry/'+name,import.meta.url));
const hash = bytes=>createHash('sha256').update(bytes).digest('hex');
// The signed Firefox archive must remain byte-for-byte intact.
const firefoxPackage='browser-control-0.4.1.xpi';
const firefoxDigest='a4d71a35f16423e8d4b158f9862c4e7f9da61b0a904c9fb1230eb4c3e6fe355f';
function directory(dir) {
  if(!existsSync(dir))mkdirSync(dir);
  const st=lstatSync(dir);
  if(st.isSymbolicLink() || !st.isDirectory())throw Error('Unexpected component path '+dir);
}
function write(path,bytes) {
  if(existsSync(path)){
    const st=lstatSync(path);
    if(!st.isFile() || st.isSymbolicLink() || !readFileSync(path).equals(Buffer.from(bytes)))throw Error('Existing file differs: '+path);
  }else writeFileSync(path,bytes,{flag:'wx'});
}

export function prepare(application,rootId,chosen) {
  if(!chosen.length || !chosen.every(s=>['chrome','edge','firefox','opera','foundry'].includes(s))) throw Error('Choose chrome, edge, opera, firefox or foundry');
  const base=join(application,'.local','browser-control');
  directory(base);
  const config=join(base,'config.json');
  const existing=existsSync(config);
  // Keep a repeatable identity across compilation failures and registry conflicts.
  // Manager ignores this staging file until the configuration has been published.
  const identity=join(base,'identity.json');
  if(!existing && !existsSync(identity))write(identity,JSON.stringify({
    rootId,pipe:'bf-'+randomBytes(16).toString('hex'),secret:randomBytes(32).toString('hex'),choices:[]
  }));
  const settings=json(existing?config:identity);
  if(settings.rootId!==rootId || !/^bf-[0-9a-f]{32}$/.test(settings.pipe) || !/^[0-9a-f]{64}$/.test(settings.secret))throw Error('Wrong installation');
  const revision=json(source('source.json')).commit;
  if(!/^[a-f0-9]{40}$/.test(revision))throw Error('Unknown component revision');
  const build=join(base,revision.slice(0,12));
  directory(build);
  const extensions=[],hosts=[];
  // Only prepare requested components. An unrelated registry conflict must not
  // prevent a later add-on or an independent Foundry grant from being saved.
  for(const browser of new Set(chosen)){
    if(browser==='foundry')continue;
    const dir=join(build,browser);
    directory(dir);
    if(browser==='firefox'){
      const bytes=readFileSync(new URL(firefoxPackage,import.meta.url));
      if(hash(bytes)!==firefoxDigest)throw Error('Firefox package checksum mismatch');
      const file=join(dir,firefoxPackage);
      write(file,bytes);
      extensions.push({browser,dir,file});
      continue;
    }
    for(const f of assets)write(join(dir,f),readFileSync(source(f)));
    write(join(dir,'manifest.json'),JSON.stringify(manifest(browser),null,2));
    extensions.push({browser,dir});
  }
  if(extensions.length){
    const exe=join(build,'ControlHost.exe');
    const digest=join(build,'host.sha256');
    if(!existsSync(exe)){
      const temp=join(build,'host-'+randomUUID()+'.exe');
      const csc=join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
      execFileSync(csc,['/nologo','/target:exe','/optimize+','/out:'+temp,source('ControlHost.cs')],{windowsHide:true});
      write(digest,hash(readFileSync(temp)));
      renameSync(temp,exe);
    }
    if(lstatSync(exe).isSymbolicLink() || hash(readFileSync(exe))!==utf8(digest)) throw Error('Unexpected native host');
    write(join(build,'host.pipe'),settings.pipe+'\n'+settings.secret+'\n');
    // Edge has its own registration. Chrome and Opera share the Google key.
    const registry={chrome:'Google\\Chrome',opera:'Google\\Chrome',edge:'Microsoft\\Edge',firefox:'Mozilla'};
    for(const vendor of new Set(extensions.map(e=>registry[e.browser]))){
      const firefox=vendor==='Mozilla';
      const path=join(build,firefox?'mozilla.json':'chromium.json');
      const metadata={name:hostName,description:'Local browser relay',type:'stdio',path:exe,
        ...(firefox?{allowed_extensions:[firefoxId]}:{allowed_origins:['chrome-extension://'+chromiumId+'/']})};
      write(path,JSON.stringify(metadata,null,2));
      hosts.push({key:'Software\\'+vendor+'\\NativeMessagingHosts\\'+hostName,path});
    }
  }
  const previous=settings.hosts??[];
  const next={...settings,choices:[...new Set([...settings.choices,...chosen])],
    hosts:[...previous.filter(p=>!hosts.some(h=>p.key===h.key)),...hosts]};
  return {extensions,hosts,previous,save:()=>{
    const file=join(base,randomUUID()+'.tmp');
    write(file,JSON.stringify(next,null,2)+'\n');
    renameSync(file,config);
  }};
}

export function register(plans) {
  if(plans.hosts.length){
    const script=fileURLToPath(new URL('./register.ps1',import.meta.url));
    const targets=plans.hosts.map(({key,path})=>({key,path,previous:plans.previous.find(p=>p.key===key)?.path}));
    execFileSync(join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile','-ExecutionPolicy','Bypass','-File',script],{
        windowsHide:true,env:{...process.env,ACHAT_REGISTRATION:JSON.stringify(targets)}
      });
  }
  plans.save();
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const [app,rootId,options]=process.argv.slice(2);
  const plans=prepare(app,rootId,options.toLowerCase().split(',').map(s=>s.trim()));
  register(plans);
  for(const ext of plans.extensions){
    console.log(ext.browser+': '+(ext.file ?? ext.dir));
    if(ext.browser==='firefox')console.log('Firefox: restart to clear any temporary copy. In about:addons, use the gear menu > Install Add-on From File and choose the XPI above.');
  }
}
