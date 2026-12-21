import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdirSync,readdirSync,writeFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {createHash} from 'node:crypto';
import {publishExtension} from '../../src/editor/browser/extension-folders.mjs';
import {prepare,firefoxPackage} from '../../src/editor/browser/prepare.mjs';
import {hostName,chromiumId,firefoxId,manifest} from '../../src/editor/browser/foundry/extension.mjs';
import {scratch,cleanup} from '../core/helpers.mjs';

test('stale host recognition and installer preferences without registry changes', {
  skip:process.platform!=='win32'
},t=>{
  const root=scratch('browser-stale');
  t.after(()=>cleanup(root));
  const file=join(root,'Application','.local','browser-control','abc123def456','mozilla.json');
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file,'{}');
  const junction=join(root,'offline');
  fs.symlinkSync(join(root,'missing-volume'),junction,'junction');
  const behind=join(junction,'Application','.local','browser-control','abc123def456','mozilla.json');
  const source=name=>readFileSync(new URL('../../'+name,import.meta.url),'utf8');
  const guard=source('src/editor/browser/register.ps1').split('function Assert-Registration')[0].split('function Test-RetiredManifest')[1];
  const merge=source('install-editor.ps1').split('# Carry forward unselected browsers without triggering any new installation.')[1].split('if ($preferences.telegram')[0];
  assert.ok(guard&&merge);
  const script=`
    $ErrorActionPreference='Stop'
    function Test-RetiredManifest${guard}
    $file=$env:ACHAT_SYNTHETIC_PATH
    $absent=$file.Replace('abc123def456','000000000000')
    $key='Software\\Mozilla\\NativeMessagingHosts\\example'
    if (Test-RetiredManifest $file $key) { throw 'existing file' }
    if (Test-RetiredManifest $env:ACHAT_SYNTHETIC_MOUNT $key) { throw 'offline volume' }
    function Test-DeniedParent${guard.replace('$attributes = [IO.File]::GetAttributes($parent)','throw [UnauthorizedAccessException]::new()')}
    try { Test-DeniedParent $absent $key; throw 'ignored access denial' }
    catch [UnauthorizedAccessException] { }
    if (-not (Test-RetiredManifest ($file.Replace('mozilla','chromium')) 'Software\\Google\\Chrome')) { throw 'missing file' }
    if (-not (Test-RetiredManifest $absent $key)) { throw 'missing host' }
    if (Test-RetiredManifest $absent 'Software\\Google\\Chrome') { throw 'wrong browser' }
    if (Test-RetiredManifest ($absent.Replace('Application','foreign')) $key) { throw 'foreign path' }
    $saved=[pscustomobject]@{optional=@{browsers=@{edge='prepared';chrome='failed'}}}
    foreach ($optional in @(@{},@{browsers=@{chrome='prepared'}})) {
      $explicit=[bool]$optional.browsers
      ${merge}
      if ($optional.browsers.edge -ne 'prepared' -or ($optional.browsers.chrome -eq 'prepared') -ne $explicit) { throw 'preferences' }
    }
  `;
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{
    env:{...process.env,ACHAT_SYNTHETIC_PATH:file,ACHAT_SYNTHETIC_MOUNT:behind},windowsHide:true,stdio:'pipe'});
});

test('native host publication retries after rename failure and ignores an orphan legacy pin', {
  skip:process.platform!=='win32'
},t=>{
  const root=scratch('browser-host-retry');
  t.after(()=>cleanup(root));
  mkdirSync(join(root,'.local'));
  let build;
  const stub=t.mock.method(fs,'renameSync',(src,dest)=>{
    build=dirname(dest);
    assert.equal(dest,join(build,'native'));
    assert.ok(readFileSync(join(src,'ControlHost.exe')).length);
    throw Object.assign(Error('held'),{code:'EBUSY'});
  });
  syncBuiltinESMExports();
  try { assert.throws(()=>prepare(root,'demo',['edge']),{code:'EBUSY'}); }
  finally { stub.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(readdirSync(build),[]);
  writeFileSync(join(build,'host.sha256'),'0'.repeat(64));
  const plan=prepare(root,'demo',['edge']);
  const exe=JSON.parse(readFileSync(plan.hosts[0].path)).path;
  assert.equal(exe,join(build,'native','ControlHost.exe'));
  writeFileSync(exe,'unexpected');
  assert.throws(()=>prepare(root,'demo',['edge']),/Unexpected native host/);
});

test('Edge can be added alone or alongside Chrome, Opera and Firefox', {
  skip:process.platform!=='win32'
},t=>{
  const root=scratch('browser-install');
  t.after(()=>cleanup(root));
  mkdirSync(join(root,'.local'));
  const json=path=>JSON.parse(readFileSync(path,'utf8'));
  const edge=prepare(root,'demo',['edge']);
  assert.deepEqual(edge.extensions.map(e=>e.browser),['edge']);
  assert.deepEqual(edge.hosts.map(h=>h.key),['Software\\Microsoft\\Edge\\NativeMessagingHosts\\'+hostName]);
  assert.deepEqual(json(edge.hosts[0].path).allowed_origins,['chrome-extension://'+chromiumId+'/']);
  const dir=edge.extensions[0].dir;
  assert.ok(json(join(dir,'manifest.json')).permissions.includes('storage'));
  assert.ok(readFileSync(join(dir,'identity.mjs'),'utf8'));
  edge.save();
  const all=prepare(root,'demo',['chrome','opera','firefox','edge','edge']);
  assert.equal(all.extensions.length,4);
  for(const {browser,dir,file} of all.extensions){
    assert.equal(dir,join(root,'Extensions',browser[0].toUpperCase()+browser.slice(1)));
    if(browser==='firefox'){
      const xpi='browser-control-0.5.0.xpi';
      assert.equal(file,join(dir,xpi));
      assert.deepEqual(readdirSync(dir),[xpi]);
      assert.deepEqual(readFileSync(file),readFileSync(new URL('../../src/editor/browser/'+xpi,import.meta.url)));
      assert.deepEqual(json(all.hosts.find(h=>h.key.includes('Mozilla')).path).allowed_extensions,[firefoxId]);
      continue;
    }
    const {icons,action}=json(join(dir,'manifest.json'));
    assert.equal(action.default_icon[16],icons[16]);
    assert.ok(icons[128]);
    for(const file of [...Object.values(icons),'ICON-LICENSE.txt']){
      assert.deepEqual(readFileSync(join(dir,file)),readFileSync(new URL('../../src/editor/browser/foundry/'+file,import.meta.url)));
    }
  }
  assert.equal(all.hosts.length,3);
  assert.deepEqual(all.previous,edge.hosts);
  all.save();
  const config=json(join(root,'.local','browser-control','config.json'));
  assert.deepEqual(config.choices,['edge','chrome','opera','firefox']);
  assert.deepEqual(config.hosts,[edge.hosts[0],...all.hosts.slice(0,2)]);
  const firefox=all.extensions.find(e=>e.browser==='firefox');
  const old=join(firefox.dir,'manifest.json');
  writeFileSync(old,'previous temporary extension');
  assert.equal(prepare(root,'demo',['firefox']).extensions[0].file,firefox.file);
  assert.equal(readFileSync(old,'utf8'),'previous temporary extension');
  writeFileSync(firefox.file,'unexpected');
  assert.throws(()=>prepare(root,'demo',['firefox']),/Existing file differs/);
  assert.equal(readFileSync(firefox.file,'utf8'),'unexpected');
});

test('Firefox publishes a complete XPI once, even after an interrupted write or competing file', {
  skip:process.platform!=='win32'
},t=>{
  const root=scratch("firefox install [1] ' & $");
  t.after(()=>cleanup(root));
  const dir=join(root,'Extensions','Firefox'), file=join(dir,firefoxPackage);
  const bytes=readFileSync(new URL('../../src/editor/browser/'+firefoxPackage,import.meta.url));
  const run=()=>prepare(root,'demo',['firefox']);
  function withMock(name,handler,check) {
    const stub=t.mock.method(fs,name,handler);
    syncBuiltinESMExports();
    try { check(); }
    finally { stub.mock.restore(); syncBuiltinESMExports(); }
  }
  const write=fs.writeFileSync, flush=fs.fsyncSync, readFileSyncOriginal=fs.readFileSync;
  withMock('writeFileSync',(dest,data,options)=>{
    if(!Buffer.isBuffer(data)||!data.equals(bytes))return write(dest,data,options);
    write(dest,data.subarray(0,155),options);
    throw Object.assign(Error('disk full'),{code:'ENOSPC'});
  },()=>assert.throws(run,{code:'ENOSPC'}));
  assert.deepEqual(readdirSync(dir),[]);

  withMock('fsyncSync',()=>{ throw Object.assign(Error('flush failed'),{code:'EIO'}); },
    ()=>assert.throws(run,{code:'EIO'}));
  assert.deepEqual(readdirSync(dir),[]);

  // The destination can become occupied after the last check.
  withMock('fsyncSync',fd=>{
    flush(fd);
    assert.equal(fs.existsSync(file),false);
    write(file,'another file',{flag:'wx'});
  },()=>assert.throws(run,{code:'EEXIST'}));
  assert.deepEqual(readdirSync(dir),[firefoxPackage]);
  assert.equal(readFileSync(file,'utf8'),'another file');
  withMock('readFileSync',(path,...args)=>{
    assert.notEqual(path,file,'different size should reject before reading the conflicting file');
    return readFileSyncOriginal(path,...args);
  },()=>assert.throws(run,/Existing file differs/));
  fs.unlinkSync(file);
  withMock('linkSync',()=>assert.fail('hard links are unavailable'),()=>{
    withMock('unlinkSync',()=>assert.fail('move must consume the temporary name'),run);
  });
  assert.deepEqual(readdirSync(dir),[firefoxPackage]);
  assert.deepEqual(readFileSync(file),bytes);
  run().save();
  withMock('writeFileSync',()=>assert.fail('repeat must not write'),()=>run().save());
});

test('unpacked update replaces a verified kit, recovers an interruption and preserves user changes', t=>{
  const app=scratch('browser-update');
  t.after(()=>cleanup(app));
  const base=join(app,'.local','browser-control'), dir=join(app,'Extensions','Chrome');
  mkdirSync(base,{recursive:true});
  mkdirSync(dirname(dir));
  const settings={choices:[],extensions:{}};
  const update=()=>publishExtension(base,'chrome',dir,settings);
  const manifest=join(dir,'manifest.json'), previous=join(base,'chrome.previous');
  const created=update();
  created.confirm();
  settings.extensions.chrome=created.digest;
  const original=readFileSync(manifest,'utf8');
  const old=JSON.parse(original);
  old.version='0.4.0';
  writeFileSync(manifest,JSON.stringify(old));
  settings.extensions.chrome=folderDigest(dir);

  const rename=fs.renameSync;
  const stub=t.mock.method(fs,'renameSync',(src,dest)=>{
    if(dest===dir && src!==previous)throw Object.assign(Error('held'),{code:'EBUSY'});
    return rename(src,dest);
  });
  syncBuiltinESMExports();
  try { assert.throws(update,{code:'EBUSY'}); }
  finally { stub.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(JSON.parse(readFileSync(manifest)).version,'0.4.0');
  assert.deepEqual(readdirSync(base),['chrome.previous.json']);
  const edit=t.mock.method(fs,'renameSync',(src,dest)=>{
    if(src===dir)writeFileSync(manifest,'changed during update');
    return rename(src,dest);
  });
  syncBuiltinESMExports();
  try { assert.throws(update,/changed while updating/); }
  finally { edit.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(manifest,'utf8'),'changed during update');
  writeFileSync(manifest,JSON.stringify(old));
  rename(dir,previous);
  const resumed=update();
  assert.equal(resumed.changed,true);
  resumed.confirm();
  assert.equal(readFileSync(manifest,'utf8'),original);
  assert.deepEqual(readdirSync(base),[]);
  // A completed swap with the configuration still at the previous version.
  fs.cpSync(dir,previous,{recursive:true});
  writeFileSync(join(previous,'manifest.json'),JSON.stringify(old));
  const recovered=update();
  assert.equal(recovered.changed,false);
  recovered.confirm();
  assert.deepEqual(readdirSync(base),[]);
  settings.extensions.chrome=created.digest;
  const own=join(dir,'notes.txt');
  writeFileSync(own,'keep');
  assert.throws(update,/modified/);
  assert.equal(readFileSync(own,'utf8'),'keep');
  fs.unlinkSync(own);
  writeFileSync(manifest,'local edit');
  assert.throws(update,/modified/);
  assert.equal(readFileSync(manifest,'utf8'),'local edit');
  old.permissions=old.permissions.filter(p=>p!=='storage');
  writeFileSync(manifest,JSON.stringify(old));
  settings.extensions.chrome=folderDigest(dir);
  assert.throws(update,/identity or access/);
  assert.deepEqual(JSON.parse(readFileSync(manifest)),old);
});

function folderDigest(dir) {
  const sha=b=>createHash('sha256').update(b).digest('hex');
  return sha(JSON.stringify(readdirSync(dir).map(name=>[name,sha(readFileSync(join(dir,name)))]).sort()));
}

// Use the actual last unpacked kit from the old layout, never the new
// extension as a surrogate for a known legacy digest.
function copyLegacyKit(from,dir){
  mkdirSync(dir,{recursive:true});
  const script=`
    $ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $z=[IO.Compression.ZipFile]::OpenRead($env:ARCHIVE)
    try {
      foreach($name in $env:ASSETS.Split(',')){
        $item=$z.GetEntry('src/editor/browser/foundry/'+$name)
        [IO.Compression.ZipFileExtensions]::ExtractToFile($item,(Join-Path $env:KIT $name))
      }
    } finally { $z.Dispose() }
  `;
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{
    windowsHide:true,env:{...process.env,KIT:dir,ASSETS:readdirSync(from).filter(f=>f!=='manifest.json').join(','),
      ARCHIVE:join(process.cwd(),'docs/releases/0.15.2/agents-chat-0.15.2.zip')}});
  const prior=manifest('chrome');
  prior.version='0.4.1';
  prior.description='Share one page or all website tabs with a selected agent or any agent in Agents Chat. Stop access from the toolbar.';
  prior.permissions=['activeTab','scripting','nativeMessaging','storage'];
  writeFileSync(join(dir,'manifest.json'),JSON.stringify(prior,null,2));
}

test('the legacy browser path stays usable, but unrelated files and redirects are never replaced', {
  skip:process.platform!=='win32'
},t=>{
  const app=scratch('browser-migrate');
  t.after(()=>cleanup(app));
  const base=join(app,'.local','browser-control'), dir=join(app,'Extensions','Opera');
  mkdirSync(base,{recursive:true});
  mkdirSync(dirname(dir));
  const old=join(base,'0123456789ab','opera');
  const settings={choices:['opera']};
  const update=()=>publishExtension(base,'opera',dir,settings);
  update().confirm();
  copyLegacyKit(dir,old);
  const extra=join(old,'mine.txt');
  writeFileSync(extra,'keep');
  assert.throws(update,/modified legacy/);
  assert.equal(readFileSync(extra,'utf8'),'keep');
  fs.unlinkSync(extra);
  fs.renameSync(old,old+'.previous');
  assert.equal(update().changed,false);
  assert.equal(fs.realpathSync(old),fs.realpathSync(dir));
  assert.equal(update().changed,false);
  assert.equal(fs.existsSync(old+'.previous'),false);
  const alternate=join(app.toUpperCase(),'Extensions','Opera');
  assert.equal(publishExtension(base,'opera',alternate,settings).changed,false);
  const live=join(dir,'manifest.json');
  const original=JSON.parse(readFileSync(live));
  writeFileSync(live,JSON.stringify({...original,version:'0.4.0'}));
  settings.extensions={opera:folderDigest(dir)};
  assert.equal(update().changed,true);
  assert.deepEqual(JSON.parse(readFileSync(join(old,'manifest.json'))),original);
  fs.unlinkSync(old);
  fs.renameSync(dir,old);
  fs.symlinkSync(old,dir,'junction');
  assert.throws(update,/Unexpected extension folder/);
  assert.deepEqual(JSON.parse(readFileSync(join(old,'manifest.json'))),original);
});

function interruptCleanup(t,previous,run) {
  const unlink=fs.unlinkSync;
  let removed=0;
  const stub=t.mock.method(fs,'unlinkSync',file=>{
    unlink(file);
    if(dirname(file)===previous && ++removed===1)throw Object.assign(Error('cleanup interrupted'),{code:'EBUSY'});
  });
  syncBuiltinESMExports();
  try { assert.throws(run,{code:'EBUSY'}); }
  finally { stub.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(removed,1);
  assert.ok(readdirSync(previous).length>0);
}

for(const migration of [false,true]){
  test('resume a partial cleanup and protect edited files in the '+(migration?'legacy':'stable')+' folder',{
    skip:migration && process.platform!=='win32'
  },t=>{
    const app=scratch('browser-clean');
    t.after(()=>cleanup(app));
    const base=join(app,'.local','browser-control'), dir=join(app,'Extensions','Chrome');
    mkdirSync(base,{recursive:true});
    mkdirSync(dirname(dir));
    const settings={choices:[],extensions:{}};
    const update=()=>publishExtension(base,'chrome',dir,settings);
    const first=update();
    first.confirm();
    const old=join(base,'0123456789ab','chrome');
    const previous=migration ? old+'.previous' : join(base,'chrome.previous');
    settings.choices.push('chrome');
    if(migration){
      copyLegacyKit(dir,old);
    }else{
      const path=join(dir,'manifest.json');
      writeFileSync(path,JSON.stringify({...JSON.parse(readFileSync(path)),version:'0.4.0'}));
      settings.extensions.chrome=folderDigest(dir);
    }
    interruptCleanup(t,previous,update);
    const file=join(previous,readdirSync(previous)[0]), original=readFileSync(file);
    const count=readdirSync(previous).length;
    writeFileSync(file,'mine');
    assert.throws(update);
    assert.equal(readFileSync(file,'utf8'),'mine');
    assert.equal(readdirSync(previous).length,count);
    writeFileSync(file,original);
    assert.equal(update().changed,false);
    assert.equal(fs.existsSync(previous),false);
    assert.equal(folderDigest(dir),first.digest);
    if(migration)assert.equal(fs.realpathSync(old),fs.realpathSync(dir));
  });
}

test('a failed config commit retains the published identity without trusting later edits', {
  skip:process.platform!=='win32'
},t=>{
  const app=scratch('browser-confirm');
  t.after(()=>cleanup(app));
  mkdirSync(join(app,'.local'));
  const base=join(app,'.local','browser-control'), config=join(base,'config.json');
  const receipt=join(base,'edge.previous.json'), popup=join(app,'Extensions','Edge','popup.html');
  const build=()=>prepare(app,'demo',['edge']);
  build().save();
  const original=readFileSync(config);
  const read=fs.readFileSync, rename=fs.renameSync;
  const bytes=t.mock.method(fs,'readFileSync',(file,...args)=>{
    if(file instanceof URL && file.pathname.endsWith('/foundry/popup.html'))return Buffer.from('second package');
    return read(file,...args);
  });
  const held=t.mock.method(fs,'renameSync',(src,dest)=>{
    if(dest===config)throw Object.assign(Error('held'),{code:'EBUSY'});
    return rename(src,dest);
  });
  syncBuiltinESMExports();
  try { assert.throws(()=>build().save(),{code:'EBUSY'}); }
  finally { bytes.mock.restore(); held.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(fs.existsSync(receipt));
  assert.deepEqual(readdirSync(base).filter(name=>name.endsWith('.tmp')),[]);
  assert.equal(readFileSync(popup,'utf8'),'second package');
  assert.deepEqual(readFileSync(config),original);
  writeFileSync(popup,'edited');
  assert.throws(build,/modified/);
  assert.equal(readFileSync(popup,'utf8'),'edited');
  writeFileSync(popup,'second package');
  build().save();
  assert.equal(fs.existsSync(receipt),false);
  assert.deepEqual(readFileSync(config),original);
  assert.equal(folderDigest(dirname(popup)),JSON.parse(original).extensions.edge);
});
