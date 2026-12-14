import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { command } from './contract.mjs';
import { createOpenCodeProfile, OPEN_CODE_VERSION } from './opencode-profile.mjs';

const exec = promisify(execFile);
const HOST = '127.0.0.1';
const TIMEOUT = 8000;
const MAX_RESPONSE = 16 * 1024 * 1024;

export class OpenCodeHttpError extends Error {
  constructor(status, tag) {
    super(`OpenCode HTTP ${status}`);
    this.status = status;
    this.tag = tag;
  }
}

async function reservePort() {
  const reservation = net.createServer();
  await new Promise((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, HOST, resolve);
  });
  const {port} = reservation.address();
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  return port;
}

// The HTTP Agent does not get a socket until the peer of this exact TCP
// connection is proven to belong to the spawned CLI. The check precedes
// transmission of the password, configuration queries and owner data.
export async function verifyOpenCodePeer({pid, port, clientPort, env}) {
  const serverAddress = `${HOST}:${port}`, clientAddress = `${HOST}:${clientPort}`;
  const options = {encoding:'utf8', windowsHide:true, timeout:2500};
  if (process.platform === 'win32') {
    const {stdout} = await exec(path.join(env.SystemRoot,'System32','netstat.exe'), ['-ano','-p','tcp'], options);
    return stdout.split(/\r?\n/).some(line => {
      const [transport, local, peer, , owner] = line.trim().split(/\s+/);
      return transport === 'TCP' && local === serverAddress && peer === clientAddress && Number(owner) === pid;
    });
  }
  if (process.platform === 'linux') {
    const {stdout} = await exec('/usr/bin/ss', ['-Hntp'], options);
    return stdout.split('\n').some(line => {
      const cols = line.trim().split(/\s+/);
      return cols[3] === serverAddress && cols[4] === clientAddress && new RegExp(`\\bpid=${pid}\\b`).test(line);
    });
  }
  return false;
}

class OwnedAgent extends http.Agent {
  constructor(child, port, env, verifyPeer) {
    super({keepAlive:true, maxSockets:32});
    this.child = child;
    this.port = port;
    this.env = env;
    this.verifyPeer = verifyPeer;
    this.pending = new Set();
  }
  createConnection(_options, ready) {
    const socket = net.createConnection({host:HOST, port:this.port});
    const fail = error => {
      if (!this.pending.delete(socket)) return;
      socket.destroy();
      ready(error);
    };
    this.pending.add(socket);
    socket.once('error', fail);
    socket.setTimeout(4000, () => fail(new Error('OpenCode peer verification timed out')));
    socket.once('connect', async () => {
      try {
        const {pid} = this.child;
        const check = {pid,port:this.port,clientPort:socket.localPort,env:this.env};
        let owned = false;
        for (let attempt=0;attempt<3&&!owned;attempt++) {
          if (attempt) await delay(25);
          owned = await this.verifyPeer(check);
        }
        if (!owned || this.child.exitCode !== null || this.child.signalCode !== null || socket.destroyed)
          throw new Error('OpenCode listener identity could not be verified');
        if (!this.pending.delete(socket)) return;
        socket.setTimeout(0);
        socket.off('error', fail);
        ready(null,socket);
      } catch (error) { fail(error); }
    });
  }
  destroy() {
    for (const socket of this.pending) socket.destroy(new Error('OpenCode transport closed'));
    super.destroy();
  }
}

function response(agent, port, password, method, endpoint, {body,signal,beforeWrite,timeout=TIMEOUT}={}) {
  if (!endpoint.startsWith('/api/')) throw new Error('Invalid OpenCode endpoint');
  const deadline = AbortSignal.timeout(timeout);
  const requestSignal = signal ? AbortSignal.any([signal,deadline]) : deadline;
  return new Promise((resolve, reject) => {
    const bytes = body===undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = {authorization:'Basic '+Buffer.from('opencode:'+password).toString('base64')};
    if (bytes) Object.assign(headers, {'content-type':'application/json','content-length':bytes.length});
    const request = http.request({hostname:HOST,port,path:endpoint,method,headers,agent,signal:requestSignal}, resolve);
    request.once('error', reject);
    if (!beforeWrite) request.end(bytes);
    else request.once('socket', () => {
      try {
        requestSignal.throwIfAborted();
        beforeWrite();
        request.end(bytes);
      } catch (error) { request.destroy(error); }
    });
  });
}

async function jsonResponse(res) {
  const status = res.statusCode;
  const parts = [];
  let size = 0;
  for await (const part of res) {
    size += part.length;
    if (size > MAX_RESPONSE) throw new Error('OpenCode response exceeds the size limit');
    parts.push(part);
  }
  let value = null;
  if (size && String(res.headers['content-type']).includes('application/json')) value = JSON.parse(Buffer.concat(parts).toString('utf8'));
  if (status<200 || status>=300) throw new OpenCodeHttpError(status,typeof value?._tag==='string'?value._tag:null);
  if (status!==204 && value===null) throw new Error('Invalid OpenCode response');
  return value;
}

async function* readEvents(res) {
  let buffer = '';
  res.setEncoding('utf8');
  for await (const text of res) {
    buffer += text;
    let boundary;
    while ((boundary=/\r?\n\r?\n/.exec(buffer))) {
      const lines = buffer.slice(0,boundary.index).split(/\r?\n/);
      buffer = buffer.slice(boundary.index+boundary[0].length);
      const data = lines.filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
      if (data) yield JSON.parse(data);
    }
    if (buffer.length>MAX_RESPONSE) throw new Error('OpenCode event exceeds the size limit');
  }
}

export async function startOpenCodeServer(executable, dataDir, configuration, {spawnProcess=spawn,verifyPeer=verifyOpenCodePeer}={}) {
  const profile = createOpenCodeProfile(dataDir, configuration);
  let child, agent, exited;
  const close = async () => {
    agent?.destroy();
    if (child?.pid && child.exitCode===null && child.signalCode===null) child.kill();
    if (exited) await exited;
    profile.close();
  };
  try {
    const port = await reservePort();
    const password = randomBytes(32).toString('hex');
    const [file,args] = command(executable,['serve','--hostname',HOST,'--port',String(port)]);
    child = spawnProcess(file,args,{
      cwd:profile.cwd,env:{...profile.env,OPENCODE_SERVER_PASSWORD:password},
      windowsHide:true,stdio:['ignore','ignore','ignore'],
    });
    exited = new Promise(resolve=>{
      child.once('exit',code=>resolve(code));
      // A failed kill on an already spawned process is not proof of exit.
      child.on('error',()=>{ if (!child.pid) resolve(null); });
    });
    agent = new OwnedAgent(child, port, profile.env, verifyPeer);
    const api = async (method,endpoint,options) =>
      jsonResponse(await response(agent,port,password,method,endpoint,options));
    const deadline = Date.now()+TIMEOUT;
    for (;;) {
      if (!child.pid || child.exitCode!==null || child.signalCode!==null) throw new Error('OpenCode exited during startup');
      let info;
      try { info=await api('GET','/api/info',{timeout:4000}); }
      catch (error) {
        if (Date.now()>=deadline) throw new Error('OpenCode private server did not become ready', {cause:error});
        await delay(100);
        continue;
      }
      if (info.pid!==child.pid || info.version!==OPEN_CODE_VERSION) throw new Error('OpenCode server identity or version differs');
      break;
    }
    const events = async signal => {
      // Bound the handshake separately from the lifetime of the subscription.
      const handshake = new AbortController();
      const timer = setTimeout(()=>handshake.abort(), TIMEOUT);
      try {
        const res=await response(agent,port,password,'GET','/api/event',{
          signal:AbortSignal.any([signal,handshake.signal]),timeout:2**31-1,
        });
        if (res.statusCode!==200 || !String(res.headers['content-type']).startsWith('text/event-stream')) {
          res.destroy();
          throw new Error('OpenCode did not open an event stream');
        }
        return readEvents(res);
      } finally { clearTimeout(timer); }
    };
    return {api,events,profile,exited,close};
  } catch (error) {
    await close();
    throw error;
  }
}
