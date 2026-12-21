import {lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {assets,manifest} from './foundry/extension.mjs';

const stat=path=>lstatSync(path,{throwIfNoEntry:false});
export function directory(dir) {
  if(!stat(dir))mkdirSync(dir);
  if(!lstatSync(dir).isDirectory())throw Error('Unexpected component path '+dir);
}

// Keep the common case local. A spelling change is accepted only if Windows
// resolves both names to the same ordinary file or directory.
export function sameLocation(actual,expected) {
  if(actual===expected)return true;
  if(process.platform!=='win32' || typeof actual!=='string' || typeof expected!=='string' ||
     actual.toLowerCase()!==expected.toLowerCase())return false;
  return !lstatSync(actual).isSymbolicLink() && !lstatSync(expected).isSymbolicLink() &&
    realpathSync.native(actual)===realpathSync.native(expected);
}

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const inventory=files=>[...files].map(([name,bytes])=>[name,hash(bytes)]).sort();
const digest=rows=>hash(JSON.stringify(rows));
// Exact unpacked Chromium kits shipped before the installer recorded digests.
const legacy=new Set([
  '4925ba3f5183ddf5a149223e218f33983cfe4b913a1297db902b6691c545179f', // 0.4.0
  'a95d83aad4dfec186f9b1a4f4494c3d54ad6a4449896e57ada4b0ead4a356f6f'  // 0.4.1
]);

function inspect(dir) {
  if(!lstatSync(dir).isDirectory())throw Error('Unexpected extension folder '+dir);
  const files=new Map();
  // A complete unpacked kit is below 1 MiB. Bound reads of a foreign folder.
  let bytes=0;
  for(const name of readdirSync(dir)){
    const file=join(dir,name), info=lstatSync(file);
    bytes+=info.size;
    if(!info.isFile() || info.nlink!==1 || bytes>8*1024*1024)throw Error('Unexpected extension file '+file);
    files.set(name,readFileSync(file));
  }
  const rows=inventory(files);
  return {digest:digest(rows),rows,manifest:files.get('manifest.json')};
}

function compatible(old, next) {
  // 0.5.0 adds a retry alarm, without changing host permissions or identity.
  const prior=JSON.parse(old);
  if(JSON.stringify(prior.permissions)==='["activeTab","scripting","nativeMessaging","storage"]' &&
     next.permissions.includes('alarms'))prior.permissions.push('alarms');
  const policy=({name,version,description,icons,action,...other})=>({...other,popup:action?.default_popup});
  if(JSON.stringify(policy(prior))!==JSON.stringify(policy(next)))
    throw Error('Extension identity or access changed. Review the new manifest before updating.');
}

function discard(dir,names) {
  for(const name of names)unlinkSync(join(dir,name));
  rmdirSync(dir);
}

// Record both sides before switching. Nothing in this receipt authorizes a new
// browser or registration. Only paths enumerated from disk are ever removed.
function readTransition(file) {
  const info=stat(file);
  if(!info)return;
  if(!info.isFile() || info.nlink!==1 || info.size>65536)throw Error('Unexpected extension receipt '+file);
  const record=JSON.parse(readFileSync(file,'utf8'));
  const hex=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
  if(!(record.after==='junction' || hex(record.after)) || !Array.isArray(record.before) ||
     !record.before.every(row=>Array.isArray(row) && row.length===2 && typeof row[0]==='string' && hex(row[1])))
    throw Error('Invalid extension receipt '+file);
  return record;
}

export function publishJson(file,value) {
  const temp=join(dirname(file),randomUUID()+'.tmp');
  try {
    writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{flag:'wx',flush:true});
    renameSync(temp,file);
  } catch (error) {
    if(error.code!=='EEXIST'){
      try { unlinkSync(temp); } catch (e) { if(e.code!=='ENOENT')error.cleanup=e.code; }
    }
    throw error;
  }
}

// Once config is committed, only the receipt is pending. Keep the browser
// prepared and retry removal on the next setup.
export function removeConfirmedReceipt(file) {
  try { unlinkSync(file); }
  catch (error) {
    if(error.code!=='ENOENT')
      console.log('Warning - cleanup deferred for '+file+' ('+error.code+'). Setup will retry on the next run.');
  }
}

function recordTransition(file,before,after) {
  const record={before:before?.rows??[],after};
  publishJson(file,record);
  return record;
}

function retire(previous,saved,record) {
  const original=new Map(record.before);
  if(saved.rows.some(([name,sum])=>original.get(name)!==sum))
    throw Error('Changed files in previous extension. Preserved '+previous);
  discard(previous,saved.rows.map(([name])=>name));
}

// Recheck after the move so an edit while staging cannot be discarded.
function replace(dir,previous,installed,publish) {
  renameSync(dir,previous);
  try {
    if(inspect(previous).digest!==installed.digest)throw Error('Extension changed while updating '+dir);
    publish();
  } catch (error) {
    renameSync(previous,dir);
    throw error;
  }
}

function migrate(base,browser,dir,next) {
  for(const entry of readdirSync(base,{withFileTypes:true})){
    if(!entry.isDirectory() || !/^[0-9a-f]{12}$/.test(entry.name))continue;
    const old=join(base,entry.name,browser), previous=old+'.previous';
    const file=previous+'.json';
    let record=readTransition(file);
    if(record && (record.after!=='junction' || !legacy.has(digest(record.before))))
      throw Error('Unknown legacy extension receipt '+file);
    const link=stat(old)?.isSymbolicLink() && sameLocation(readlinkSync(old),dir);
    if(stat(previous)){
      const saved=inspect(previous);
      if(link && !record && legacy.has(saved.digest))record=recordTransition(file,saved,'junction');
      if(link && record)retire(previous,saved,record);
      else if(!stat(old) && legacy.has(saved.digest))renameSync(previous,old);
      else throw Error('Check interrupted extension migration '+old);
    }
    if(record)unlinkSync(file);
    if(link || !stat(old))continue;
    const installed=inspect(old);
    if(!legacy.has(installed.digest))throw Error('Unrecognized or modified legacy extension. Preserved '+old);
    compatible(installed.manifest,next);
    const transition=recordTransition(file,installed,'junction');
    replace(old,previous,installed,()=>symlinkSync(dir,old,'junction'));
    retire(previous,installed,transition);
    unlinkSync(file);
  }
}

export function publishExtension(base,browser,dir,settings) {
  const next=manifest(browser);
  const files=new Map(assets.map(name=>[name,readFileSync(new URL('./foundry/'+name,import.meta.url))]));
  files.set('manifest.json',JSON.stringify(next,null,2));
  const expected=digest(inventory(files)), known=settings.extensions?.[browser];
  const previous=join(base,browser+'.previous'), file=previous+'.json';
  let record=readTransition(file);
  if(record?.after==='junction')throw Error('Unexpected extension receipt '+file);
  const before=record?.before.length ? digest(record.before) : known;
  let current=stat(dir) && inspect(dir);
  if(stat(previous)){
    const saved=inspect(previous);
    if(!current && saved.digest===before){
      renameSync(previous,dir);
      current=saved;
    }else{
      if(!record && current?.digest===expected && saved.digest===known)
        record=recordTransition(file,saved,expected);
      if(!record || current?.digest!==record.after)throw Error('Check interrupted extension update '+dir);
      retire(previous,saved,record);
    }
  }

  if(current?.digest!==expected){
    if(current){
      if(current.digest!==before && current.digest!==record?.after)
        throw Error('Unrecognized or modified extension. Preserved '+dir);
      compatible(current.manifest,next);
    }
    const stage=mkdtempSync(join(base,browser+'-'));
    const written=[];
    try {
      for(const [name,bytes] of files){
        writeFileSync(join(stage,name),bytes,{flag:'wx'});
        written.push(name);
      }
      if(inspect(stage).digest!==expected)throw Error('Staged extension verification failed '+dir);
      record=recordTransition(file,current,expected);
      const publish=()=>renameSync(stage,dir);
      if(current)replace(dir,previous,current,publish);
      else publish();
    } catch (error) {
      try { discard(stage,written); } catch (e) { error.cleanup=e.code; }
      throw error;
    }
    if(current)retire(previous,current,record);
  }
  if(!known && settings.choices.includes(browser))migrate(base,browser,dir,next);
  // Keep proof of the installed bytes across a failed registry or config write.
  return {digest:expected,changed:current?.digest!==expected,confirm:()=>{ if(record)removeConfirmedReceipt(file); }};
}
