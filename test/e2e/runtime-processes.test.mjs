import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { assertRuntimeIdle } from '../../bootstrap/runtime-processes.mjs';

// Simulate both process tables on every host. Keep path handling, the
// installation check and the installer's own PID check in the real code.
const target = path.resolve('Application тест');
const previous = { node: '.local/runtime/node' };
const bundled = path.join(target,previous.node), other = path.resolve('other','node');
const pid = process.pid+1;
const check = () => assertRuntimeIdle(target,previous);
const busy = error => error.code==='ACHAT_RUNTIME_BUSY' && error.pids.includes(pid);
const unknown = /Cannot verify that the previous Agents Chat runtime has stopped/;
function simulate(t,platform,run) {
  const original = process.platform;
  Object.defineProperty(process,'platform',{value:platform});
  const addUid = !process.getuid;
  if (addUid) process.getuid = () => 123;
  t.mock.method(fs.realpathSync,'native',file=>file);
  syncBuiltinESMExports();
  try { run(); }
  finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (addUid) delete process.getuid;
    Object.defineProperty(process,'platform',{value:original});
  }
}

test('Linux checks comm only for denied exe links and refuses an unidentifiable runtime', t => {
  let exe = other, comm = 'ssh-agent\n';
  const denied = code => Object.assign(new Error(code),{code});
  t.mock.method(fs,'readdirSync',()=>['self',String(process.pid),String(pid)]);
  t.mock.method(fs,'statSync',()=>({uid:process.getuid()}));
  t.mock.method(fs,'readlinkSync',file=>{
    if (file==='/proc/'+process.pid+'/exe') return process.execPath;
    if (exe instanceof Error) throw exe;
    return exe;
  });
  const read = t.mock.method(fs,'readFileSync',file=>{
    assert.equal(file,'/proc/'+pid+'/comm');
    if (comm instanceof Error) throw comm;
    return comm;
  });
  simulate(t,'linux',()=>{
    check();
    exe = bundled;
    assert.throws(check,busy);
    exe = bundled+' (deleted)';
    assert.throws(check,busy);
    exe = other+' (deleted)';
    check();
    const realpath = fs.realpathSync.native.mock;
    const missing = () => { throw denied('ENOENT'); };
    realpath.mockImplementation(file => file === bundled ? missing() : file);
    const stat=t.mock.method(fs,'lstatSync',missing);
    syncBuiltinESMExports();
    exe = bundled+' (deleted)';
    assert.throws(check,busy);
    exe = other+' (deleted)';
    check();
    stat.mock.mockImplementation(()=>({isSymbolicLink:()=>true}));
    assert.throws(check,unknown);
    realpath.mockImplementation(file => {
      if (file === bundled) throw denied('EACCES');
      return file;
    });
    assert.throws(check,unknown);
    realpath.mockImplementation(file=>file);
    stat.mock.restore();
    syncBuiltinESMExports();
    exe = denied('ENOENT');
    check();
    exe = denied('EIO');
    assert.throws(check,unknown);
    assert.equal(read.mock.callCount(),0);
    for (const code of ['EACCES','EPERM']) {
      exe = denied(code);
      comm = 'ssh-agent\n';
      check();
      for (comm of ['node\n','MainThread\n','?\n','\n',denied('EACCES')]) {
        assert.throws(check,error=>unknown.test(error.message) && error.message.includes('(PID '+pid+')'));
      }
      comm = denied('ESRCH');
      check();
    }
    assert.equal(read.mock.callCount(),14);
  });
});

test('macOS resolves only relative node images in one query and requires an unambiguous path', t => {
  const self = process.pid+' '+process.execPath+'\n';
  let list = self+pid+' '+other+'\n', images;
  const command = t.mock.method(childProcess,'execFileSync',(file,args)=>{
    if (file==='/bin/ps') return list;
    assert.equal(file,'/usr/sbin/lsof');
    assert.deepEqual(args,['-nP','-a','-p',pid+','+(pid+1),'-d','txt','-F0pfn']);
    if (images instanceof Error) throw images;
    return images;
  });
  const image = file => 'ftxt\0n'+file+'\0\n';
  simulate(t,'darwin',()=>{
    check();
    list = self+pid+' '+bundled+'\n';
    assert.throws(check,busy);
    list = pid+' '+other+'\n';
    assert.throws(check,unknown);
    assert.equal(command.mock.callCount(),3);
    list = self+'  '+pid+' node\n'+(pid+1)+' ./node\n'+(pid+2)+' shell\n'+(pid+3)+' '+other+'\n';
    const prefix = 'p'+(pid+1)+'\0\n'+image(other)+'p'+pid+'\0\n';
    images = prefix+image(other)+image('/usr/lib/dyld');
    check();
    assert.equal(command.mock.callCount(),5);
    images = prefix+image(bundled);
    assert.throws(check,busy);
    for (images of [prefix, prefix+'f3\0n'+other+'\0\n', prefix+image('node'),
      prefix+image('/usr/lib/dyld')+image(other),prefix+image(other)+image(bundled),
      new Error('lsof failed')]) assert.throws(check,unknown);
  });
});
