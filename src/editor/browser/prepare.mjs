import {readFileSync,writeFileSync,mkdtempSync,renameSync,existsSync,lstatSync,unlinkSync,rmdirSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {writeAtomic} from '../../core/atomic-file.mjs';
import {directory,publishExtension,publishJson,removeConfirmedReceipt,sameLocation} from './extension-folders.mjs';
import {chromiumId,firefoxId,hostName} from './foundry/extension.mjs';
const utf8 = f=>readFileSync(f,'utf8').replace(/^\uFEFF/,'');
const json = f=>JSON.parse(utf8(f));
const source = name=>fileURLToPath(new URL('./foundry/'+name,import.meta.url));
const hash = bytes=>createHash('sha256').update(bytes).digest('hex');
// The signed Firefox archive must remain byte-for-byte intact.
export const firefoxPackage='browser-control-0.5.0.xpi';
export const firefoxDigest='8da33f41ac622bcd769838cb7cd89c85eb1b09f110aab476ccc5e5025bdca2ab';
// Windows File.Move consumes the flushed temporary name without replacing an
// existing destination. Keep both paths out of the PowerShell command text.
function moveNewFile(from,to) {
  try {
    execFileSync(join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile','-NonInteractive','-Command','[IO.File]::Move($env:ACHAT_XPI_FROM,$env:ACHAT_XPI_TO)'],
      {windowsHide:true,stdio:'pipe',env:{...process.env,ACHAT_XPI_FROM:from,ACHAT_XPI_TO:to}});
  } catch (error) {
    if(existsSync(to))throw Object.assign(Error('File already exists: '+to),{code:'EEXIST'});
    throw error;
  }
}

function write(path,bytes,{atomic=false}={}) {
  if(existsSync(path)){
    const st=lstatSync(path);
    const expected=Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes);
    if(!st.isFile() || st.isSymbolicLink() || st.size!==expected.length || !readFileSync(path).equals(expected))
      throw Error('Existing file differs: '+path);
  }else if(atomic){
    writeAtomic(path,bytes,{rename:moveNewFile});
  }else writeFileSync(path,bytes,{flag:'wx'});
}

// Publish host, pin and pipe together. Existing installations keep their original
// executable path. A legacy pin without an executable grants no trust to a new build.
function nativeHost(build,settings) {
  const exe='ControlHost.exe', digest='host.sha256', pipe='host.pipe';
  const channel=settings.pipe+'\n'+settings.secret+'\n';
  const legacy=lstatSync(join(build,exe),{throwIfNoEntry:false});
  const dir=legacy ? build : join(build,'native');
  if(!legacy && !existsSync(dir)){
    const stage=mkdtempSync(join(build,'native-'));
    try {
      const csc=join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
      const temp=join(stage,exe);
      execFileSync(csc,['/nologo','/target:exe','/optimize+','/out:'+temp,source('ControlHost.cs')],{windowsHide:true});
      write(join(stage,digest),hash(readFileSync(temp)));
      write(join(stage,pipe),channel);
      renameSync(stage,dir);
    } catch (error) {
      for(const name of [exe,digest,pipe]){
        try { unlinkSync(join(stage,name)); } catch (e) { if(e.code!=='ENOENT') error.cleanup ??= e.code; }
      }
      try { rmdirSync(stage); } catch (e) { error.cleanup ??= e.code; }
      throw error;
    }
  }
  const path=join(dir,exe),exeHash=verifiedHost(path);
  write(join(dir,pipe),channel);
  return {exe:path,exeHash,channelHash:hash(channel)};
}

function verifiedHost(exe) {
  const pin=join(dirname(exe),'host.sha256');
  if(!lstatSync(dirname(exe)).isDirectory() || !lstatSync(exe).isFile() || !lstatSync(pin).isFile())
    throw Error('Unexpected native host');
  const digest=hash(readFileSync(exe));
  if(digest!==utf8(pin))throw Error('Unexpected native host');
  return digest;
}

function hostManifest(exe,firefox) {
  return JSON.stringify({name:hostName,description:'Local browser relay',type:'stdio',path:exe,
    ...(firefox?{allowed_extensions:[firefoxId]}:{allowed_origins:['chrome-extension://'+chromiumId+'/']})},null,2);
}

function prepareManifest(build,exe,firefox) {
  const name=firefox?'mozilla.json':'chromium.json', path=join(build,name);
  const expected=hostManifest(exe,firefox);
  const info=lstatSync(path,{throwIfNoEntry:false});
  if(!info){
    write(path,expected);
    return path;
  }
  if(!info.isFile())throw Error('Unexpected native host manifest '+path);
  const stored=readFileSync(path,'utf8');
  if(stored===expected)return path;
  // Preserve the original spelling in both the manifest and the registry.
  const prior=JSON.parse(stored).path;
  if(sameLocation(prior,exe) && stored===hostManifest(prior,firefox)){
    const folder=dirname(exe)===build ? dirname(prior) : dirname(dirname(prior));
    const original=join(folder,name);
    if(sameLocation(original,path))return original;
  }
  throw Error('Existing file differs: '+path);
}

// A change to the extension alone must not replace the registered relay.
function prepareRelay(base,settings) {
  const digest=hash(readFileSync(source('ControlHost.cs')));
  const revision=settings.relay?.hash===digest ? settings.relay.revision : json(source('source.json')).commit;
  if(!/^[a-f0-9]{40}$/.test(revision))throw Error('Unknown component revision');
  const build=join(base,revision.slice(0,12));
  directory(build);
  return {build,...nativeHost(build,settings),pin:{hash:digest,revision}};
}

export function prepare(application,rootId,chosen) {
  if(!chosen.length || !chosen.every(s=>['chrome','edge','firefox','opera','foundry'].includes(s))) throw Error('Choose chrome, edge, opera, firefox or foundry');
  const base=join(application,'.local','browser-control');
  directory(join(application,'.local'));
  directory(base);
  const config=join(base,'config.json');
  const existing=existsSync(config);
  // Keep a repeatable identity across compilation failures and registry conflicts.
  // Manager ignores this staging file until the configuration has been published.
  const identity=join(base,'identity.json');
  if(!existing && !existsSync(identity))write(identity,JSON.stringify({
    rootId,pipe:'bf-'+randomBytes(16).toString('hex'),secret:randomBytes(32).toString('hex'),choices:[]
  }));
  if(!lstatSync(existing?config:identity).isFile())throw Error('Unexpected browser control identity');
  const settings=json(existing?config:identity);
  if(settings.rootId!==rootId || !/^bf-[0-9a-f]{32}$/.test(settings.pipe) || !/^[0-9a-f]{64}$/.test(settings.secret))throw Error('Wrong installation');
  const relay=chosen.some(b=>b!=='foundry') && prepareRelay(base,settings);
  const extensions=[],hosts=[],confirmations=[];
  const digests={...settings.extensions};
  const folders={chrome:'Chrome',edge:'Edge',opera:'Opera',firefox:'Firefox'};
  const parent=join(application,'Extensions');
  if(relay)directory(parent);
  // Only prepare requested components. An unrelated registry conflict must not
  // prevent a later add-on or an independent Foundry grant from being saved.
  for(const browser of new Set(chosen)){
    if(browser==='foundry')continue;
    const dir=join(parent,folders[browser]);
    if(browser==='firefox'){
      directory(dir);
      const bytes=readFileSync(new URL(firefoxPackage,import.meta.url));
      if(hash(bytes)!==firefoxDigest)throw Error('Firefox package checksum mismatch');
      const file=join(dir,firefoxPackage);
      write(file,bytes,{atomic:true});
      extensions.push({browser,dir,file});
      continue;
    }
    const {digest,changed,confirm}=publishExtension(base,browser,dir,settings);
    confirmations.push(confirm);
    digests[browser]=digest;
    extensions.push({browser,dir,changed});
  }
  if(relay){
    const {build,exe}=relay;
    // Edge has its own registration. Chrome and Opera share the Google key.
    const registry={chrome:'Google\\Chrome',opera:'Google\\Chrome',edge:'Microsoft\\Edge',firefox:'Mozilla'};
    for(const vendor of new Set(extensions.map(e=>registry[e.browser]))){
      const firefox=vendor==='Mozilla';
      const path=prepareManifest(build,exe,firefox);
      hosts.push({key:'Software\\'+vendor+'\\NativeMessagingHosts\\'+hostName,path});
    }
  }
  const previous=settings.hosts??[];
  const next={...settings,choices:[...new Set([...settings.choices,...chosen])],
    hosts:[...new Map([...previous,...hosts].map(h=>[h.key,h])).values()]};
  if(relay)next.relay=relay.pin;
  if(Object.keys(digests).length)next.extensions=digests;
  const registration=relay && {installation:hash(JSON.stringify([rootId,settings.pipe])),
    exeHash:relay.exeHash,channelHash:relay.channelHash,epochs:settings.registrationEpochs??{}};
  return {extensions,hosts,previous,registration,save:(targets=[])=>{
    // Close only the participating keys in the same commit as the confirmed hosts.
    // A rollback can confirm the previous host while a different receipt remains.
    for(const {key,advance} of targets)if(advance){
      next.registrationEpochs={...next.registrationEpochs,[key]:randomBytes(16).toString('hex')};
    }
    if(!existing || JSON.stringify(settings)!==JSON.stringify(next))publishJson(config,next);
    for(const confirm of confirmations)confirm();
  }};
}

function matchingRelay(entry,base,name,channelHash) {
  const build=dirname(entry.path),revision=basename(build);
  if(!/^[a-f0-9]{12}$/.test(revision) || entry.path!==join(dirname(build),revision,name))return false;
  try {
    if(!sameLocation(entry.path,join(base,revision,name)) ||
       !lstatSync(build).isDirectory() || !lstatSync(entry.path).isFile())return false;
    const manifest=utf8(entry.path);
    const exe=JSON.parse(manifest).path;
    if(exe!==join(build,'ControlHost.exe') && exe!==join(build,'native','ControlHost.exe'))return false;
    if(manifest!==hostManifest(exe,name==='mozilla.json') || !lstatSync(dirname(exe)).isDirectory())return false;
    const pipe=join(dirname(exe),'host.pipe');
    return lstatSync(pipe).isFile() && hash(readFileSync(pipe))===channelHash && verifiedHost(exe)===entry.exeHash;
  } catch {
    // Neither a stale nor an unreadable candidate authorizes a registry change.
    return false;
  }
}

// A successful SetValue may precede a failed config commit. Only a checked
// manifest and relay from this installation can bridge that gap.
function registrationTarget({key,path},plans,refresh) {
  const previous=plans.previous.find(p=>p.key===key)?.path;
  const base=dirname(dirname(path));
  const receipt=join(base,key.split('\\')[1]+'.registration.json');
  const info=lstatSync(receipt,{throwIfNoEntry:false});
  const {installation,exeHash,channelHash,epochs}=plans.registration;
  const epoch=epochs[key]??null;
  let advance=previous!==path;
  const pending=[];
  if(info){
    if(!info.isFile() || info.nlink!==1 || info.size>16384)throw Error('Unexpected relay receipt '+receipt);
    const saved=json(receipt);
    if(saved.key!==key || saved.installation!==installation)throw Error('Foreign relay receipt '+receipt);
    // A missing epoch on both sides is the original receipt format.
    const committed=(saved.epoch??null)!==epoch || (previous && saved.after?.path===previous);
    if(!committed)advance=true;
    for(const entry of committed ? [] : [saved.before,saved.after]){
      if(!entry || entry.path===previous || entry.path===path)continue;
      if(typeof entry.path!=='string' || typeof entry.exeHash!=='string')throw Error('Invalid relay receipt '+receipt);
      if(matchingRelay(entry,base,basename(path),channelHash))pending.push({path:entry.path,exeHash:entry.exeHash});
    }
  }
  return {key,path,previous,refresh,receipt,installation,exeHash,pending,epoch,advance,cleanup:!!info || advance};
}

export function register(plans,refresh=false) {
  const targets=plans.hosts.map(host=>registrationTarget(host,plans,refresh));
  if(targets.length){
    const script=fileURLToPath(new URL('./register.ps1',import.meta.url));
    execFileSync(join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile','-ExecutionPolicy','Bypass','-File',script],{
        windowsHide:true,env:{...process.env,ACHAT_REGISTRATION:JSON.stringify(targets)}
      });
  }
  plans.save(targets);
  for(const {receipt,cleanup} of targets)if(cleanup)removeConfirmedReceipt(receipt);
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const [app,rootId,options,mode]=process.argv.slice(2);
  const plans=prepare(app,rootId,options.toLowerCase().split(',').map(s=>s.trim()));
  register(plans,mode==='refresh');
  for(const ext of plans.extensions){
    console.log(ext.browser+': '+(ext.file ?? ext.dir));
    if(ext.changed)console.log('Load this folder on first use. For an existing extension, reload it and grant access again.');
    if(ext.browser==='firefox')console.log('Firefox: restart to clear any temporary copy. In about:addons, use the gear menu > Install Add-on From File and choose the XPI above.');
  }
}
