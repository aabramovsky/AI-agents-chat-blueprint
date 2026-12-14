import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { clientFor, serveTaskContext } from '../../src/core/task-channel.mjs';
import { protectedPipe } from '../../src/core/windows-task-pipe.mjs';

test('a channel requires its launch key and revocation preserves another launch', async t => {
  const launches = [0, 1].map(n => serveTaskContext(randomUUID(), () => n, async x => ({ n: x })));
  t.after(() => launches.forEach(l => l.close()));
  const [a,b] = launches;
  await Promise.all(launches.map(l => l.ready));
  const request = env => clientFor(env)('.', 'member', { test: 'тест' });
  const fields = JSON.parse(a.env);
  fields[0] = JSON.parse(b.env)[0];
  assert.equal(await request(JSON.stringify(fields)), null);
  assert.deepEqual(await Promise.all(launches.map(l => request(l.env))), [{n:0},{n:1}]);
  a.close();
  assert.equal(await request(a.env), null);
  assert.deepEqual(await request(b.env), {n:1});
});

test('Windows task pipe grants only the current SID and drops an anonymous client before dispatch',
  { skip: process.platform !== 'win32' }, async t => {
    const id = randomBytes(16).toString('hex');
    let dispatched = 0;
    const endpoint = protectedPipe(id, socket => {
      dispatched++;
      socket.on('error', () => {});
      socket.once('data', () => socket.write('OK\n'));
    });
    t.after(() => endpoint.close());
    assert.equal(await endpoint.ready, true);
    const script = `
      $ErrorActionPreference = 'Stop'
      $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
      foreach ($level in 'Identification','Anonymous') {
        $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', 'achat-${id}', 'InOut', 'None', $level)
        try {
          $pipe.Connect(3000)
          $security = $pipe.GetAccessControl()
          $rules = @($security.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
          if ($rules.Count -ne 1 -or $rules[0].AccessControlType -ne 'Allow' -or
              $rules[0].IdentityReference -ne $sid -or $security.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) {
            throw 'unexpected owner or access list'
          }
          $pipe.WriteByte(10)
          $pipe.Flush()
          $answer = $pipe.ReadByte()
          if ($level -eq 'Identification' -and $answer -ne 79) { throw 'identified user rejected' }
          if ($level -eq 'Anonymous' -and $answer -ne -1) { throw 'anonymous peer accepted' }
        } finally { $pipe.Dispose() }
      }
    `;
    const exe = path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
    await promisify(execFile)(exe,['-NoProfile','-NonInteractive','-Command',script],{ windowsHide:true, timeout:12000 });
    assert.equal(dispatched,1);
  });

test('Windows task context stays unavailable when the protected pipe host cannot start',
  { skip: process.platform !== 'win32' }, async () => {
    const root = process.env.SystemRoot;
    let endpoint;
    try {
      process.env.SystemRoot = path.join(root,randomUUID());
      endpoint = serveTaskContext(randomUUID(), () => assert.fail('dispatch'), async () => ({}));
    } finally { process.env.SystemRoot = root; }
    try {
      assert.equal(await endpoint.ready,false);
      assert.equal(await clientFor(endpoint.env)('.', 'member',{}),null);
    } finally { endpoint.close(); }
  });
