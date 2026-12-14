// Node's pipe server does not expose a Windows security descriptor.
// One in-memory .NET host creates the protected endpoints of live launches.
// Only the framed stream crosses stdio. Keys and task decisions stay in Node.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { Duplex } from 'node:stream';
import path from 'node:path';

let host;

function start() {
  const routes = new Map();
  const source = fileURLToPath(new URL('TaskPipe.cs', import.meta.url));
  const exe = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const child = spawn(exe, ['-NoLogo','-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop'; Add-Type -LiteralPath $env:ACHAT_PIPE_SOURCE; [TaskPipe]::Run()"], {
    windowsHide: true, stdio: ['pipe','pipe','ignore'],
    env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      PATH: process.env.PATH, ACHAT_PIPE_SOURCE: source },
  });
  const send = (key, op) => {
    if (!child.stdin.writable) return false;
    child.stdin.write(key + ' ' + op + '\n');
    return true;
  };
  const finish = () => {
    if (host?.routes === routes) host = null;
    for (const route of [...routes.values()]) route.close();
  };
  child.once('error', finish);
  child.once('exit', finish);
  child.stdin.on('error', finish);
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const [key, op] = line.split(' ');
    const route = routes.get(key.slice(0,32));
    if (!route || !op) return;
    if (key.length === 32) {
      if (op === '+') route.started();
      else route.close();
      return;
    }
    let socket = route.sockets.get(key);
    if (op === '-') return socket?.destroy();
    if (!socket) {
      socket = new Duplex({
        read() {},
        write(bytes, encoding, done) {
          done(send(key, bytes.toString('base64')) ? null : Error('Pipe closed'));
        },
        destroy(error, done) {
          route.sockets.delete(key);
          send(key, '-');
          done(error);
        },
      });
      route.sockets.set(key, socket);
      route.accept(socket);
    }
    if (!socket.destroyed) socket.push(Buffer.from(op,'base64'));
  });
  return { child, routes, send };
}

export function protectedPipe(id, accept) {
  const { child, routes, send } = host ??= start();
  let complete;
  const ready = new Promise(resolve => { complete = resolve; });
  const sockets = new Map();
  const timer = setTimeout(close, 4500);
  const started = () => { clearTimeout(timer); complete(true); };
  function close() {
    if (!routes.delete(id)) return;
    clearTimeout(timer);
    complete(false);
    for (const socket of sockets.values()) socket.destroy();
    send(id, '-');
    if (!routes.size) {
      if (host?.routes === routes) host = null;
      child.stdin.end();
      if (child.exitCode === null) child.kill();
    }
  }
  routes.set(id, { accept, sockets, started, close });
  if (!send(id, '+')) close();
  return { ready, close };
}
