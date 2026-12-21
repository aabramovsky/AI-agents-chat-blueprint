import {connect} from 'node:net';

export function pipePath(id) {
  if(!/^bf-[a-f0-9]{32}$/.test(id)) throw Error('invalid pipe');
  return process.platform==='win32' ? '\\\\.\\pipe\\'+id : '\0'+id;
}
const MAX=128*1024;

export function sendFrame(socket, value, overflow) {
  const body=Buffer.from(JSON.stringify(value));
  if(body.length>MAX && overflow)return sendFrame(socket,overflow);
  if (body.length>MAX || socket.writableLength>2*MAX || socket.destroyed) {
    socket.destroy(); return;
  }
  const frame=Buffer.allocUnsafe(4+body.length);
  frame.writeUInt32LE(body.length);
  body.copy(frame,4);
  socket.write(frame);
}

// Native Messaging framing. A stream can split a header or coalesce many messages.
export function receive(socket, handle) {
  let header=Buffer.alloc(4), frame=header, offset=0;
  socket.on('data',chunk=>{
    let start=0;
    while(start<chunk.length && !socket.destroyed) {
      const size=Math.min(frame.length-offset,chunk.length-start);
      chunk.copy(frame,offset,start,start+size);
      offset+=size; start+=size;
      if(offset!==frame.length) continue;
      offset=0;
      if(frame===header) {
        const bytes=header.readUInt32LE();
        if(!bytes || bytes>MAX) return socket.destroy();
        frame=Buffer.allocUnsafe(bytes);
      } else {
        try {
          const msg=JSON.parse(frame.toString('utf8'));
          if(!msg || typeof msg!=='object' || Array.isArray(msg)) return socket.destroy();
          handle(msg);
        } catch { return socket.destroy(); }
        frame=header;
      }
    }
  });
}
export function callBrowser(channel,command) {
  return new Promise((resolve,reject)=>{
    const [pipe,token]=channel.split(':');
    const socket=connect(pipePath(pipe),()=>sendFrame(socket,{token,command}));
    socket.setTimeout(16000,()=>socket.destroy());
    socket.on('error',err=>{
      // The native error message can contain the full pipe name.
      const code=/^E[A-Z0-9_]{1,31}$/.test(err.code) ? ' ('+err.code+')' : '';
      reject(Error('browser control offline'+code));
    });
    socket.on('close',()=>reject(Error('connection closed; check the page before retrying')));
    receive(socket,msg=>{resolve(msg);socket.destroy()});
  });
}
