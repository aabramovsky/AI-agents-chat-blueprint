import { setImmediate as pause } from 'node:timers/promises';
import { chatPaths } from './layout.mjs';
import { JournalParts } from './journal-parts.mjs';
import { check, validId, fingerprint, seal, unseal } from './retained-files.mjs';

// A proof is independent of today's chain, active file length and disposable index.
function files(obs,chat,id) {
  check(validId(id));
  const at = chatPaths(chat.dir);
  obs.directory(at.sessionsDir);
  obs.directory(at.journalDir,true);
  return new JournalParts(at.journalFile(id),{parent:at.sessionsDir});
}
function read(obs,p,n,last,options) {
  obs.file(p.pathOf(n),true);
  const row = p.scan(n,last,options);
  check(!p.problems.has(n) && row.s && row.sha256);
  obs.file(p.pathOf(n));
  return row;
}
export async function boundary(obs,chat,agent,signal) {
  const p = files(obs,chat,agent.id);
  const {base,chain,parts,index} = p.paths;
  obs.file(chain,true); obs.file(index,true);
  obs.directory(parts,true);
  const exists = !!obs.file(base,true);
  const layout = p.inspect();
  check(!p.problems.size && (!layout || exists));
  const segments = [];
  let last = 0;
  for (let n = 0; exists && n <= (layout?.active ?? 0); n++) {
    if (n) await pause(undefined,{signal});
    if (n && n === layout.active && !layout.first?.started && !obs.file(p.pathOf(n),true)) break;
    const closed = layout?.closed[n];
    const r = read(obs,p,n,last,{closed,first:!closed && layout?.first});
    const end = r.events.at(-1)?.seq ?? last;
    segments.push({number:n,first:last+1,last:end,size:r.size,sha256:r.sha256});
    last = end;
  }
  return seal({version:1,projectId:chat.projectId,chatId:chat.id,agentId:agent.id,
    member:agent.generation ?? null,exists,last,segments});
}

function validated(proof,chat,agent) {
  const b = unseal(proof);
  check(b.projectId === chat.projectId && b.chatId === chat.id && b.agentId === agent.id &&
    b.member === (agent.generation ?? null) && Array.isArray(b.segments) && b.exists === !!b.segments.length);
  let last = 0;
  for (const [i,s] of b.segments.entries()) {
    check(s.number === i && s.first === last+1 && Number.isSafeInteger(s.last) && s.last >= last &&
      Number.isSafeInteger(s.size) && s.size >= 0 && /^[a-f0-9]{64}$/.test(s.sha256));
    last = s.last;
  }
  check(last === b.last);
  return b;
}

export function segment(obs,chat,agent,s) {
  const row = read(obs,files(obs,chat,agent.id),s.number,s.first-1,{throughBytes:s.size});
  check(row.sha256 === s.sha256 && (row.events.at(-1)?.seq ?? s.first-1) === s.last);
  return row.events;
}

export async function inspectJournal(obs,chat,agent,proof,signal,consume) {
  // No independent evidence on older data: require a completely valid source.
  const b = validated(proof ?? await boundary(obs,chat,agent,signal),chat,agent);
  const segments = [];
  for (const s of b.segments) {
    signal?.throwIfAborted();
    let events;
    try { events = segment(obs,chat,agent,s); } catch { break; }
    if (consume) await consume(events);
    segments.push(s);
    await pause(undefined,{signal});
  }
  const last = segments.at(-1)?.last ?? 0;
  const status = segments.length !== b.segments.length ? (last ? 'partial' : 'unavailable')
    : !proof && !b.exists ? 'unknown' : !last ? 'empty' : 'ok';
  return {segments,last,status,expected:b.last,legacy:!proof};
}

export async function preserve(obs,chat,agent,signal) {
  if (!Object.hasOwn(agent,'retained')) return boundary(obs,chat,agent,signal);
  const original = unseal(agent.retained);
  check(original.member === fingerprint([agent.id,agent.name,agent.provider,agent.model,agent.generation,
    agent.coordinator,agent.removedAt]));
  const b = await inspectJournal(obs,chat,agent,original.journal,signal);
  check(!b.legacy && ['ok','empty'].includes(b.status));
  return original.journal;
}
