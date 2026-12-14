// Private endpoint per provider launch. Neither a routing hint on disk nor
// the participant name is a credential. Only signed frames carry any fields.
import net from 'node:net';
import { protectedPipe } from './windows-task-pipe.mjs';
import { randomBytes, createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const nonce = () => randomBytes(32).toString('hex');
const hex = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const mac = (key, ...fields) => createHmac('sha256', key).update(JSON.stringify(fields)).digest('hex');
const match = (x, y) => hex(x) && timingSafeEqual(Buffer.from(x), Buffer.from(y));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const max = 65536;
const pipeId = key => mac(key, 'path').slice(0, 32);
function route(key, dir) {
  const name = pipeId(key);
  return process.platform === 'win32' ? '\\\\.\\pipe\\achat-' + name : path.join(dir, name);
}
function exchange(socket, step) {
  const timeout = setTimeout(() => socket.destroy(), 4000);
  let pending = '', busy = false;
  socket.on('error', () => socket.destroy()).once('close', () => clearTimeout(timeout));
  socket.setEncoding('utf8').on('data', data => {
    pending += data;
    if (busy || pending.length > max) return socket.destroy();
    if (!pending.endsWith('\n')) return;
    const line = pending;
    pending = '';
    busy = true;
    Promise.resolve().then(() => step(JSON.parse(line))).then(reply => {
      if (socket.destroyed) return;
      busy = false;
      if (!reply) return socket.end();
      const text = JSON.stringify(reply) + '\n';
      if (text.length > max) return socket.destroy();
      socket.write(text);
    }).catch(() => socket.destroy());
  });
}

export function serveTaskContext(run, capture, grant) {
  const key = nonce(), clients = new Set();
  const dir = process.platform === 'win32' ? '' : mkdtempSync(path.join(os.tmpdir(), 'at-'));
  const endpoint = route(key, dir);
  const accept = socket => {
    if (clients.size >= 12) return socket.destroy();
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
    let challenge, boundary, requestHash, used = false;
    exchange(socket, async msg => {
      if (!challenge) {
        if (!hex(msg.nonce) || !hex(msg.hash) || !match(msg.proof, mac(key, 'open', run, msg.nonce, msg.hash))) throw Error();
        requestHash = msg.hash;
        boundary = capture();
        const salt = nonce();
        challenge = [1, run, msg.nonce, salt, requestHash];
        return { salt, proof: mac(key, 'server', challenge) };
      }
      if (used || hash(msg.request) !== requestHash || !match(msg.proof, mac(key, 'request', challenge))) throw Error();
      used = true;
      const result = await grant(boundary, msg.request, () => !socket.destroyed);
      return { result, proof: mac(key, 'result', challenge, result) };
    });
  };
  const env = JSON.stringify([run, key, dir]);
  if (process.platform === 'win32') {
    return { env, ...protectedPipe(pipeId(key), accept) };
  }
  const server = net.createServer(accept);
  const clean = () => { if (dir) { try { rmdirSync(dir); } catch { /* non-empty or gone */ } } };
  try {
    if (dir && Buffer.byteLength(endpoint) > 100) throw Error();
    // Listening on a local pipe does not require DNS or another process.
    // Register before driver.open so a same-tick Stop always owns the driver.
    server.on('error', () => { if (server.listening) server.close(clean); else clean(); });
    server.listen(endpoint);
    server.unref();
  } catch (error) { clean(); throw error; }
  return {
    env,
    close() {
      for (const socket of clients) socket.destroy();
      if (server.listening) server.close(clean);
    },
  };
}

export function clientFor(value) {
  if (!value) return null;
  return async (root, me, message) => {
    try {
      const [run, key, dir] = JSON.parse(value);
      if (!hex(key) || (process.platform !== 'win32' &&
          (!path.isAbsolute(dir) || !/^at-[\w-]+$/.test(path.basename(dir))))) return null;
      const request = { root: realpathSync(root), me, message };
      const client = nonce(), digest = hash(request);
      return await new Promise(resolve => {
        let challenge;
        const socket = net.connect(route(key, dir));
        socket.once('close', () => resolve(null));
        exchange(socket, msg => {
          if (!challenge) {
            if (!hex(msg.salt)) throw Error();
            challenge = [1, run, client, msg.salt, digest];
            if (!match(msg.proof, mac(key, 'server', challenge))) throw Error();
            return { request, proof: mac(key, 'request', challenge) };
          }
          if (match(msg.proof, mac(key, 'result', challenge, msg.result))) resolve(msg.result);
          socket.destroy();
        });
        socket.write(JSON.stringify({ nonce: client, hash: digest, proof: mac(key, 'open', run, client, digest) }) + '\n');
      });
    } catch { return null; }
  };
}
