import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,existsSync,mkdirSync,readFileSync,readdirSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {scratch,cleanup} from '../core/helpers.mjs';

const archive=process.env.ACHAT_NODE_ARCHIVE ?? '';
const json=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const text=file=>readFileSync(file,'utf8');

// Replace the registry object in all synthetic packages. Exercise the real
// registration checks against a local file and count writes across processes.
const registry=`
$user = [PSCustomObject]@{}
$user | Add-Member ScriptMethod OpenSubKey {
    if (-not (Test-Path $env:TEST_KEY)) { return }
    $entry = [PSCustomObject]@{}
    $entry | Add-Member ScriptMethod GetValueKind {
        if ([IO.File]::Exists("$env:TEST_KEY.expand")) { return [Microsoft.Win32.RegistryValueKind]::ExpandString }
        return [Microsoft.Win32.RegistryValueKind]::String
    }
    $entry | Add-Member ScriptMethod GetValue {
        $raw = [IO.File]::ReadAllText($env:TEST_KEY)
        if ($this.GetValueKind('') -eq [Microsoft.Win32.RegistryValueKind]::ExpandString -and
            $args[2] -ne [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) {
            $env:ACHAT_TEST_VENDOR = 'other'
            return [Environment]::ExpandEnvironmentVariables($raw)
        }
        return $raw
    }
    $entry | Add-Member ScriptMethod Dispose {}
    return $entry
}
$user | Add-Member ScriptMethod CreateSubKey {
    $entry = [PSCustomObject]@{}
    $entry | Add-Member ScriptMethod SetValue {
        if ([IO.File]::Exists("$env:TEST_KEY.fail")) { throw 'injected SetValue failure' }
        [IO.File]::WriteAllText($env:TEST_KEY,$args[1])
        [IO.File]::AppendAllText("$env:TEST_KEY.log","1")
    }
    $entry | Add-Member ScriptMethod Dispose {}
    return $entry
}`;

test('editor update refreshes only prepared unpacked browsers without a new opt-in or registry write', {
  skip:process.platform!=='win32'||!existsSync(archive),timeout:240000
},t=>{
  const root=scratch('ext');
  t.after(()=>cleanup(root));
  const target=join(root,'home'), app=join(target,'Application'), key=join(root,'key');
  const config=join(app,'.local','browser-control','config.json');
  const prefs=join(target,'Editor','config','installation.json');
  const extensions=join(app,'Extensions'), chrome=join(extensions,'Chrome','popup.html');
  const opera=join(extensions,'Opera','popup.html');
  const preparePackage=version=>{
    const pkg=join(root,version);
    execFileSync(process.execPath,[fileURLToPath(new URL('../../scripts/package.mjs',import.meta.url)),pkg]);
    const release=join(pkg,'release.json'), manifest=json(release);
    manifest.version=version;
    function patch(path,change){
      const file=join(pkg,path);
      const bytes=change(text(file));
      writeFileSync(file,bytes);
      manifest.files.find(entry=>entry.path===path).sha256=createHash('sha256').update(bytes).digest('hex');
    }
    patch('package.json',str=>JSON.stringify({...JSON.parse(str),version}));
    patch('src/editor/browser/register.ps1',fakeRegistry);
    patch('src/editor/browser/prepare.mjs',str=>`
      import fs from 'node:fs';
      import {syncBuiltinESMExports} from 'node:module';
      const unlink=fs.unlinkSync;
      fs.unlinkSync=file=>{
        if(file.endsWith('.registration.json') && fs.existsSync(process.env.TEST_KEY+'.hold'))
          throw Object.assign(Error('held'),{code:'EBUSY'});
        return unlink(file);
      };
      syncBuiltinESMExports();
    `+str);
    patch('src/editor/browser/foundry/popup.html',str=>str+'<!-- '+version+' -->');
    patch('src/editor/browser/foundry/source.json',str=>JSON.stringify({...JSON.parse(str),commit:version.at(-1).repeat(40)}));
    writeFileSync(release,JSON.stringify(manifest));
    return join(pkg,'install-editor.ps1');
  };
  const install=(file,...extra)=>execFileSync('powershell.exe',
    ['-NoProfile','-ExecutionPolicy','Bypass','-File',file,'-Root',target,'-RuntimeArchive',archive,...extra],
    {windowsHide:true,encoding:'utf8',stdio:'pipe',env:{...process.env,TEST_KEY:key}});
  const first=preparePackage('1.0.0'),second=preparePackage('1.0.1');
  const receipt=join(dirname(config),'Google.registration.json');
  writeFileSync(key+'.hold','');
  const output=install(first,'-Browsers','chrome,opera');
  assert.match(output,/cleanup deferred.*Google\.registration\.json.*EBUSY/i);
  assert.equal(existsSync(receipt),true);
  unlinkSync(key+'.hold');
  assert.deepEqual(json(prefs).optional.browsers,{chrome:'prepared',opera:'prepared'});
  const before=json(config);
  assert.ok(text(chrome).includes('1.0.0'));
  assert.equal(text(key+'.log'),'1');
  install(second);
  assert.equal(existsSync(receipt),false);
  assert.deepEqual(readdirSync(extensions),['Chrome','Opera']);
  assert.ok(text(chrome).includes('1.0.1'));
  assert.equal(text(chrome),text(opera));
  const after=json(config);
  assert.deepEqual({...after,extensions:before.extensions},before);
  assert.notEqual(after.extensions.chrome,before.extensions.chrome);
  const timestamps=()=>[config,chrome,opera].map(file=>statSync(file,{bigint:true}).mtimeNs);
  const previous=timestamps();
  install(second);
  assert.deepEqual(timestamps(),previous);
  writeFileSync(chrome,'local edit');
  install(second);
  assert.equal(text(chrome),'local edit');
  assert.deepEqual(json(prefs).optional.browsers,{chrome:'failed',opera:'prepared'});
  assert.deepEqual(json(config),after);
  const third=preparePackage('1.0.2'),fourth=preparePackage('1.0.3');
  unlinkSync(key);
  install(third);
  assert.ok(text(opera).includes('1.0.2'));
  assert.deepEqual(json(config),after);
  assert.equal(existsSync(key),false);
  assert.equal(json(prefs).optional.browsers.opera,'failed');
  assert.equal(text(key+'.log'),'1');
  install(fourth,'-Browsers','opera');
  assert.deepEqual(json(prefs).optional.browsers,{chrome:'failed',opera:'prepared'});
  assert.ok(text(opera).includes('1.0.3'));
  assert.equal(text(chrome),'local edit');
  assert.equal(text(key+'.log'),'11');
});

function fakeRegistry(script){
  const original='$user = [Microsoft.Win32.Registry]::CurrentUser';
  assert.ok(script.includes(original));
  const fake=script.replace(original,()=>registry);
  assert.doesNotMatch(fake,/CurrentUser/);
  return fake;
}

async function relayFixture(t){
  const root=scratch('relay');
  const key=join(root,'key'), app=join(root,'Application'), lib=join(root,'editor','browser');
  const base=join(app,'.local','browser-control'),config=join(base,'config.json');
  const saved=process.env.TEST_KEY;
  t.after(()=>{
    if(saved===undefined)delete process.env.TEST_KEY;
    else process.env.TEST_KEY=saved;
    cleanup(root);
  });
  process.env.TEST_KEY=key;
  mkdirSync(app);
  cpSync(fileURLToPath(new URL('../../src/editor/browser/',import.meta.url)),lib,{recursive:true});
  cpSync(fileURLToPath(new URL('../../src/core/atomic-file.mjs',import.meta.url)),join(root,'core','atomic-file.mjs'));
  const script=join(lib,'register.ps1');
  writeFileSync(script,fakeRegistry(text(script)));
  const {prepare,register}=await import(pathToFileURL(join(lib,'prepare.mjs')));
  const source=join(lib,'foundry','ControlHost.cs'), cs=text(source);
  const release=(id,browser='chrome',application=app)=>{
    writeFileSync(join(lib,'foundry','source.json'),JSON.stringify({commit:id.repeat(40)}));
    writeFileSync(source,cs+'\n// revision '+id+'\n');
    writeFileSync(join(lib,'foundry','popup.html'),'popup '+id);
    return prepare(application,'fixture',[browser]);
  };
  return {root,app,base,config,key,register,release};
}

test('an expandable relay registration is never reclaimed as a missing literal path', {
  skip:process.platform!=='win32',timeout:60000
},async t=>{
  const {root,base,config,key,register,release}=await relayFixture(t);
  const a=release('a');
  register(a);
  const saved=text(config), b=release('b');
  const relative=join('Application','.local','browser-control','123456789abc','chromium.json');
  const foreign=join(root,'other',relative), raw=join(root,'%ACHAT_TEST_VENDOR%',relative);
  mkdirSync(dirname(foreign),{recursive:true});
  writeFileSync(foreign,text(a.hosts[0].path));
  assert.equal(existsSync(raw),false);
  writeFileSync(key+'.expand','');
  for(const value of [raw,a.hosts[0].path,b.hosts[0].path]){
    writeFileSync(key,value);
    for(const refresh of [false,true]){
      assert.throws(()=>register(b,refresh),/REG_SZ/);
      assert.equal(text(key),value);
      assert.equal(text(key+'.log'),'1');
      assert.equal(text(config),saved);
      assert.equal(existsSync(join(base,'Google.registration.json')),false);
    }
  }
  // Only explicit setup may reclaim a genuinely missing plain registration.
  unlinkSync(key+'.expand');
  writeFileSync(key,foreign);
  assert.throws(()=>register(b),/another installation/);
  unlinkSync(foreign);
  assert.throws(()=>register(b,true),/another installation/);
  register(b);
  assert.equal(text(key),b.hosts[0].path);
  assert.equal(text(key+'.log'),'11');
});

test('a relay registered before a failed config commit is recoverable by the next release', {
  skip:process.platform!=='win32',timeout:120000
},async t=>{
  const {root,app,base,config,key,register,release}=await relayFixture(t);
  const a=release('a');
  register(a);
  const original=text(config);
  assert.equal(text(key),a.hosts[0].path);
  const b=release('b');
  const rename=fs.renameSync;
  const held=t.mock.method(fs,'renameSync',(src,dest)=>{
    if(dest===config)throw Object.assign(Error('interrupted config commit'),{code:'EBUSY'});
    return rename(src,dest);
  });
  syncBuiltinESMExports();
  try { assert.throws(()=>register(b,true),{code:'EBUSY'}); }
  finally { held.mock.restore(); syncBuiltinESMExports(); }
  assert.notEqual(a.hosts[0].path,b.hosts[0].path);
  assert.equal(text(key),b.hosts[0].path);
  assert.equal(text(config),original);
  const receipt=join(base,'Google.registration.json');
  const pending=json(receipt);
  assert.equal(pending.after.path,b.hosts[0].path);
  const alternate=join(root.toUpperCase(),'Application');
  assert.notEqual(alternate,app);
  assert.equal(fs.realpathSync.native(alternate),fs.realpathSync.native(app));
  const c=release('c','chrome',alternate);
  unlinkSync(key);
  assert.throws(()=>register(c,true),/registration was removed/);
  assert.equal(existsSync(key),false);
  assert.notEqual(c.hosts[0].path,b.hosts[0].path);
  const foreign=join(root,'other','chromium.json');
  mkdirSync(join(root,'other'));
  writeFileSync(foreign,'{}');
  writeFileSync(key,foreign);
  assert.throws(()=>register(c,true));
  assert.throws(()=>register(c));
  assert.equal(text(key),foreign);
  assert.equal(text(config),original);
  writeFileSync(key,b.hosts[0].path);
  const manifest=b.hosts[0].path, exe=json(manifest).path, pin=join(dirname(exe),'host.sha256');
  const descriptor=text(manifest), bytes=readFileSync(exe), checksum=text(pin);
  // A case-sensitive parent could resolve the two spellings to distinct files.
  const canonical=fs.realpathSync.native;
  const other=t.mock.method(fs.realpathSync,'native',file=>file===manifest ? foreign : canonical(file));
  try { assert.throws(()=>register(c,true),/another installation/); }
  finally { other.mock.restore(); }
  assert.equal(text(key),manifest);
  writeFileSync(receipt,JSON.stringify({...pending,key:'other'}));
  assert.throws(()=>register(c,true),/Foreign relay receipt/);
  writeFileSync(receipt,JSON.stringify({...pending,installation:'other'}));
  assert.throws(()=>register(c,true),/Foreign relay receipt/);
  writeFileSync(receipt,JSON.stringify(pending));
  const pipe=join(dirname(exe),'host.pipe'), channel=readFileSync(pipe);
  writeFileSync(pipe,'another installation');
  assert.throws(()=>register(c,true),/another installation/);
  writeFileSync(pipe,channel);
  writeFileSync(manifest,JSON.stringify({...JSON.parse(descriptor),allowed_origins:[]}));
  assert.throws(()=>register(c,true),/another installation/);
  writeFileSync(manifest,descriptor);
  writeFileSync(exe,'changed');
  writeFileSync(pin,createHash('sha256').update('changed').digest('hex'));
  assert.throws(()=>register(c,true),/another installation/);
  writeFileSync(exe,bytes);
  writeFileSync(pin,checksum);
  assert.equal(text(key),manifest);
  assert.equal(text(config),original);
  // HKCU itself can point at a case-distinct neighbour of the pending,
  // previous or target manifest. Only the spelling actually checked is trusted.
  for(const verified of [manifest,a.hosts[0].path,c.hosts[0].path]){
    const neighbor=verified.startsWith(app) ? verified.replace(app,alternate) : verified.replace(alternate,app);
    assert.notEqual(neighbor,verified);
    assert.equal(neighbor.toLowerCase(),verified.toLowerCase());
    writeFileSync(key,neighbor);
    assert.throws(()=>register(c,true),/another installation/);
    assert.throws(()=>register(c),/another installation/);
    assert.equal(text(key),neighbor);
    assert.equal(text(key+'.log'),'11');
    assert.equal(text(config),original);
  }
  writeFileSync(key,manifest);
  register(c,true);
  assert.equal(text(key),c.hosts[0].path);
  assert.equal(text(key+'.log'),'111');
  assert.deepEqual(json(config).hosts,c.hosts);
  assert.deepEqual(json(config).choices,['chrome']);
  assert.equal(existsSync(receipt),false);

  // The same installed manifest still names the EXE using the earlier spelling.
  const configC=text(config), manifestC=text(c.hosts[0].path);
  register(release('c'),true);
  assert.equal(text(config),configC);
  assert.equal(text(c.hosts[0].path),manifestC);
  assert.equal(text(key+'.log'),'111');

  // A second interrupted update can leave the observed value on either side
  // of SetValue. A later explicit Opera setup uses Chrome's shared key.
  const d=release('d');
  d.save=()=>{throw Error('interrupted config commit');};
  assert.throws(()=>register(d,true),/interrupted config commit/);
  const e=release('e');
  writeFileSync(key+'.fail','');
  assert.throws(()=>register(e,true),/injected SetValue failure/);
  unlinkSync(key+'.fail');
  assert.equal(text(key),d.hosts[0].path);
  assert.equal(json(receipt).before.path,d.hosts[0].path);
  assert.equal(json(receipt).after.path,e.hosts[0].path);
  const f=release('f','opera');
  const unlink=fs.unlinkSync;
  const busy=t.mock.method(fs,'unlinkSync',file=>{
    if(file===receipt)throw Object.assign(Error('held'),{code:'EPERM'});
    return unlink(file);
  });
  syncBuiltinESMExports();
  try { register(f); }
  finally { busy.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(text(key),f.hosts[0].path);
  assert.deepEqual(json(config).hosts,f.hosts);
  assert.deepEqual(json(config).choices,['chrome','opera']);
  assert.equal(json(receipt).before.path,d.hosts[0].path);
  // Once F is saved, a stale cleanup receipt cannot authorize D.
  writeFileSync(key,d.hosts[0].path);
  assert.throws(()=>register(release('f','opera'),true),/another installation/);
  assert.equal(text(key),d.hosts[0].path);
  writeFileSync(key,f.hosts[0].path);
  register(release('f','opera'),true);
  assert.equal(existsSync(receipt),false);
  assert.equal(text(key+'.log'),'11111');
});

test('confirming a Chrome rollback leaves an interrupted Edge relay update recoverable', {
  skip:process.platform!=='win32',timeout:60000
},async t=>{
  const {base,config,key,register,release}=await relayFixture(t);
  const edgeKey=key+'.edge', edgeReceipt=join(base,'Microsoft.registration.json');
  // The installer runs one selected browser at a time, using a distinct key per vendor.
  const install=(plan,refresh=false)=>{
    process.env.TEST_KEY=plan.extensions[0].browser==='edge' ? edgeKey : key;
    register(plan,refresh);
  };
  const chrome=release('a');
  install(chrome);
  install(release('a','edge'));
  const saved=text(config);
  for(const browser of ['chrome','edge']){
    const interrupted=release('b',browser);
    interrupted.save=()=>{throw Error('interrupted config commit');};
    assert.throws(()=>install(interrupted,true),/interrupted config commit/);
  }
  assert.equal(text(config),saved);
  const pending=text(edgeReceipt);
  assert.equal(text(edgeKey),json(edgeReceipt).after.path);
  install(release('a'),true);
  assert.equal(text(key),chrome.hosts[0].path);
  assert.equal(existsSync(join(base,'Google.registration.json')),false);
  assert.equal(text(edgeReceipt),pending);
  const next=release('c','edge');
  install(next,true);
  assert.equal(text(edgeKey),next.hosts[0].path);
  assert.equal(existsSync(edgeReceipt),false);
  assert.equal(text(key),chrome.hosts[0].path);
  assert.equal(text(key+'.log'),'111');
  assert.equal(text(edgeKey+'.log'),'111');
});

test('a held relay receipt cannot authorize either side after a committed rollback', {
  skip:process.platform!=='win32',timeout:120000
},async t=>{
  const {base,config,key,register,release}=await relayFixture(t);
  const receipt=join(base,'Google.registration.json');
  const c=release('c');
  register(c);
  // Start from an installation made before receipts carried an epoch.
  const legacy=json(config);
  delete legacy.registrationEpochs;
  writeFileSync(config,JSON.stringify(legacy));
  const d=release('d');
  d.save=()=>{throw Error('interrupted config commit');};
  assert.throws(()=>register(d,true),/interrupted config commit/);
  const e=release('e');
  writeFileSync(key+'.fail','');
  assert.throws(()=>register(e,true),/injected SetValue failure/);
  unlinkSync(key+'.fail');
  assert.equal(text(key),d.hosts[0].path);
  assert.equal(json(receipt).before.path,d.hosts[0].path);
  assert.equal(json(receipt).after.path,e.hosts[0].path);

  // Return to the already saved C without replacing the D/E receipt.
  const unlink=fs.unlinkSync;
  const held=t.mock.method(fs,'unlinkSync',file=>{
    if(file===receipt)throw Object.assign(Error('held'),{code:'EPERM'});
    return unlink(file);
  });
  syncBuiltinESMExports();
  try { register(release('c'),true); }
  finally { held.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(text(key),c.hosts[0].path);
  assert.ok(existsSync(receipt));
  const committed=text(config);
  for(const candidate of [d,e]){
    writeFileSync(key,candidate.hosts[0].path);
    assert.throws(()=>register(release('c'),true),/another installation/);
    assert.equal(text(key),candidate.hosts[0].path);
    assert.equal(text(config),committed);
  }
  writeFileSync(key,c.hosts[0].path);
  register(release('c'),true);
  assert.equal(existsSync(receipt),false);
  assert.equal(text(config),committed);
  assert.equal(text(key+'.log'),'111');

  // A fresh attempt at the same update can still recover after a failed commit.
  const retry=release('d');
  retry.save=d.save;
  assert.throws(()=>register(retry,true),/interrupted config commit/);
  register(release('e'),true);
  assert.equal(text(key),e.hosts[0].path);
  assert.equal(text(key+'.log'),'11111');
  assert.equal(existsSync(receipt),false);
});
