import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdirSync,readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {prepare} from '../../src/editor/browser/prepare.mjs';
import {hostName,chromiumId,firefoxId} from '../../src/editor/browser/foundry/extension.mjs';
import {scratch,cleanup} from '../core/helpers.mjs';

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
    if(browser==='firefox'){
      const xpi='browser-control-0.4.1.xpi';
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
  assert.deepEqual(config.hosts,all.hosts);
  const firefox=all.extensions.find(e=>e.browser==='firefox');
  const old=join(firefox.dir,'manifest.json');
  writeFileSync(old,'previous temporary extension');
  assert.equal(prepare(root,'demo',['firefox']).extensions[0].file,firefox.file);
  assert.equal(readFileSync(old,'utf8'),'previous temporary extension');
  writeFileSync(firefox.file,'unexpected');
  assert.throws(()=>prepare(root,'demo',['firefox']),/Existing file differs/);
  assert.equal(readFileSync(firefox.file,'utf8'),'unexpected');
});
