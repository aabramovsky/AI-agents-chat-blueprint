import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { cleanup, scratch } from '../core/helpers.mjs';
import { createOpenCodeProfile, openOpenCodeLogin } from '../../src/editor/providers/opencode-profile.mjs';
import { openCodeConfiguration } from '../../src/editor/providers/opencode-policy.mjs';

const root=fileURLToPath(new URL('../..',import.meta.url));
const component=path.join(root,'src/editor/opencode');
const read=file=>JSON.parse(readFileSync(file,'utf8'));
const pin=read(path.join(component,'release.json'));
const archive=process.env.ACHAT_TEST_OPENCODE_ARCHIVE??
  '';
const exe=process.env.ACHAT_TEST_OPENCODE_EXE??'';

function run(command,args) {
  return spawnSync(command,args,{encoding:'utf8',windowsHide:true,timeout:90000});
}
function installation(folder,{match=true}={}) {
  const editor=path.join(folder,'Editor'), application=path.join(folder,'Application');
  const local=path.join(application,'.local'), home=path.join(editor,'state/providers/opencode');
  const rootId='fixture-root';
  mkdirSync(local,{recursive:true});
  mkdirSync(home,{recursive:true});
  writeFileSync(path.join(editor,'storage.json'),JSON.stringify({rootId}));
  writeFileSync(path.join(local,'installation.json'),JSON.stringify({
    dataScope:'editor',editorStatus:'bound',editorHome:editor,editorRootId:match?rootId:'other-editor',
  }));
  return {home,local};
}

test('packaging includes the optional OpenCode scripts and profile modules', t=>{
  const folder=scratch('opencode-payload');
  t.after(()=>cleanup(folder));
  const pkg=path.join(folder,'payload');
  const result=run(process.execPath,[path.join(root,'scripts/package.mjs'),pkg]);
  assert.equal(result.status,0,result.stderr);
  const manifest=read(path.join(pkg,'release.json'));
  for (const relative of [
    'src/editor/opencode/install.ps1','src/editor/opencode/open.ps1','src/editor/opencode/installation.ps1',
    'src/editor/opencode/release.json','src/editor/providers/opencode.mjs','src/editor/providers/opencode-profile.mjs',
  ]) {
    const entry=manifest.files.find(file=>file.path===relative);
    assert.equal(entry?.sha256,createHash('sha256').update(readFileSync(path.join(pkg,relative))).digest('hex'));
  }
  assert.ok(!manifest.files.some(file=>file.path.endsWith('opencode.exe')));
});

test('interactive launch has its own environment and the same persistent Editor data path',async t=>{
  const folder=scratch('opencode-login');
  t.after(()=>cleanup(folder));
  const dataDir=path.join(folder,'state','providers','opencode');
  const probe=createOpenCodeProfile(dataDir,openCodeConfiguration);
  const resultFile=path.join(folder,'invocation.json');
  const standin=path.join(folder,'login-standin.mjs');
  writeFileSync(standin,`import {writeFileSync} from 'node:fs';
    writeFileSync(${JSON.stringify(resultFile)},JSON.stringify({
      args:process.argv.slice(2),cwd:process.cwd(),data:process.env.XDG_DATA_HOME,
      home:process.env.HOME,tokenPresent:Boolean(process.env.OPENAI_API_KEY),
    }));
  `);
  try {
    assert.equal(await openOpenCodeLogin(standin,dataDir,openCodeConfiguration),0);
    const result=read(resultFile);
    assert.deepEqual(result.args,['--standalone']);
    assert.equal(result.data,probe.env.XDG_DATA_HOME);
    assert.notEqual(result.home,probe.env.HOME);
    assert.ok(result.cwd.startsWith(path.join(dataDir,'run')+path.sep));
    assert.equal(result.tokenPresent,false);
  } finally { probe.close(); }
});

test('Windows optional OpenCode installs from the pinned archive or executable without modifying its profile',
  {skip:process.platform!=='win32'||process.arch!=='x64'||!existsSync(archive)||!existsSync(exe)?'Pinned OpenCode Windows fixtures unavailable':false,timeout:180000},
  t=>{
    const folder=scratch('opencode-install');
    t.after(()=>cleanup(folder));
    const ps=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
    const script=path.join(component,'install.ps1');
    const invoke=(target,args)=>run(ps,['-NoProfile','-ExecutionPolicy','Bypass','-File',script,'-Root',target,...args]);
    const target=path.join(folder,'first');
    const {home,local}=installation(target);
    const owned=path.join(home,'fixture.txt');
    writeFileSync(owned,'existing synthetic profile');
    const corrupt=path.join(folder,'corrupt.zip');
    writeFileSync(corrupt,'wrong archive');
    const bad=invoke(target,['-Archive',corrupt]);
    assert.notEqual(bad.status,0);
    assert.match(bad.stderr,/SHA-256 mismatch/);
    assert.equal(existsSync(path.join(local,'opencode')),false);
    const first=invoke(target,['-Archive',archive]);
    assert.equal(first.status,0,first.stderr);
    assert.match(first.stdout,/installed at/);
    const cli=path.join(local,'opencode',pin.version,'opencode.exe');
    assert.equal(createHash('sha256').update(readFileSync(cli)).digest('hex'),pin.executableSha256);
    const repeated=invoke(target,['-Executable',exe]);
    assert.equal(repeated.status,0,repeated.stderr);
    assert.match(repeated.stdout,/already installed/);
    assert.equal(readFileSync(owned,'utf8'),'existing synthetic profile');

    const other=path.join(folder,'second');
    const otherLayout=installation(other);
    const installedCopy=invoke(other,['-Executable',exe]);
    assert.equal(installedCopy.status,0,installedCopy.stderr);
    assert.ok(existsSync(path.join(otherLayout.local,'opencode',pin.version,'opencode.exe')));

    const foreign=path.join(folder,'foreign');
    const wrong=installation(foreign,{match:false});
    const refused=invoke(foreign,['-Executable',exe]);
    assert.notEqual(refused.status,0);
    assert.match(refused.stderr,/not bound to this Editor/);
    assert.equal(existsSync(path.join(wrong.local,'opencode')),false);

    writeFileSync(cli,'tampered destination');
    const tampered=invoke(target,['-Executable',exe]);
    assert.notEqual(tampered.status,0);
    assert.match(tampered.stderr,/SHA-256 mismatch/);
    assert.equal(readFileSync(cli,'utf8'),'tampered destination');
    assert.equal(readFileSync(owned,'utf8'),'existing synthetic profile');
  });
