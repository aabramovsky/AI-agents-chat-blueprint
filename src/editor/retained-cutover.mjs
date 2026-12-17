import { conversationFiles } from '../core/conversation-files.mjs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { BRANCH } from '../core/store.mjs';
import { acquireOwnedLock } from '../core/owned-lock.mjs';
import { withVerifiedRef } from '../core/git.mjs';
import { bindingStamp } from './history-git.mjs';
import { chatPaths, editorError } from './layout.mjs';
import { persistChat } from './storage.mjs';
import { fingerprint, Observation, seal, check, members, hash } from './retained-files.mjs';
import { preserve } from './retained-journal.mjs';
import { readOnly } from './retained-git.mjs';

export function observeTeam(storage,chat) {
  const obs = new Observation(storage);
  const old = obs.bytes(chatPaths(chat.dir).file);
  const saved = JSON.parse(old);
  check(saved.id === chat.id && saved.name === chat.name && (saved.teamRevision ?? 0) === (chat.teamRevision ?? 0)
    && isDeepStrictEqual(saved.formerAgents,chat.formerAgents) &&
    isDeepStrictEqual(saved.journalThrough,chat.journalThrough) &&
    isDeepStrictEqual(saved.agents,persistChat(chat).agents) && isDeepStrictEqual(saved.conversation,chat.conversation));
  members(saved);
  const point = {head:readOnly(obs,chat.store).head(),...bindingStamp(chat.store)};
  check(point.head);
  return {obs,point,old};
}

export async function teamProofs(ctx,chat,agents,tasks) {
  const result = [];
  const last = new Map();
  for (const {ref} of Object.values(tasks.data.facts)) {
    last.set(ref.agentId,Math.max(ref.endSeq,last.get(ref.agentId) ?? 0));
  }
  for (const agent of agents) {
    const proof = await preserve(ctx.obs,chat,agent);
    // Absence in a legacy directory proves nothing about previously recorded
    // turns. Accept only a known unused slot or an independently sealed cutoff.
    if (!proof.data.exists && !agent.retained)
      check(chat.journalThrough?.[agent.id] === 0 && !agent.session);
    const floor = chat.journalThrough?.[agent.id] ?? 0;
    check(Number.isSafeInteger(floor) && floor >= 0 && proof.data.last >= Math.max(floor,last.get(agent.id) ?? 0));
    result.push([agent,proof]);
  }
  return result;
}

export function former(ctx,chat,proofs,now) {
  return proofs.map(([a,journal])=>{
    const {id,name,provider,model,generation,coordinator} = a;
    const member = fingerprint([id,name,provider,model,generation,coordinator,now]);
    return {id,name,provider,model,generation,coordinator,removedAt:now,retained:seal({
      version:1,member,journal,point:ctx.point,teamRevision:chat.teamRevision ?? 0
    })};
  });
}

export function retirement(ctx,chat,proofs,taskStamp) {
  return seal({version:1,chatId:chat.id,projectId:chat.projectId,descriptor:hash(ctx.old),
    journals:proofs.map(([a,journal])=>({id:a.id,journal})),point:ctx.point,taskStamp});
}

// Called synchronously under the verified ref. The state lock also travels
// with a chat rename. Remove only our original, uniquely named marker.
export function withBridge(ctx,chat,action) {
  const dir = path.join(conversationFiles(chat.store).localDir,'state','lock.d');
  ctx.obs.directory(path.dirname(dir));
  const held = acquireOwnedLock(dir,{waitMs:0,busy:()=>editorError('conflict','errors.removal.changed')});
  let moved;
  try {
    const [owner] = readdirSync(dir);
    check(owner?.endsWith('.'+held.token));
    const stat = lstatSync(path.join(dir,owner),{bigint:true});
    ctx.obs.guard();
    check(bindingStamp(chat.store).stamp === ctx.point.stamp);
    const result = action();
    if (result?.retained) {
      moved = path.join(result.path,path.relative(chat.dir,dir));
      const file = path.join(moved,owner);
      const s = lstatSync(file,{bigint:true});
      check(s.isFile() && s.ino && s.ino === stat.ino && s.dev === stat.dev && s.nlink === 1n);
      unlinkSync(file);
      rmdirSync(moved);
    }
    return result;
  } finally {
    if (!moved) check(held.release().released);
  }
}

export async function commitTeam(ctx,chat,action) {
  let value;
  const ok = await withVerifiedRef(conversationFiles(chat.store).gitDir,BRANCH,ctx.point.head,()=>{
    value = withBridge(ctx,chat,action);
  });
  check(ok);
  return value;
}

// Keep the exact previous and intended bytes until the outcome is known.
// A directory fsync error occurs after a visible rename on POSIX.
export function saveTeam(m,chat,runtime,next,ctx) {
  const previous = {...chat};
  const pending = { previous,next,before:ctx.old,after:Buffer.from(JSON.stringify(persistChat(next),null,2)+'\n') };
  Object.assign(chat,next);
  try { m.storage.saveChat(chat.id); }
  catch (error) {
    if (!Object.hasOwn(previous,'formerAgents')) delete chat.formerAgents;
    if (!Object.hasOwn(previous,'teamRevision')) delete chat.teamRevision;
    Object.assign(chat,previous);
    runtime.unsettled = pending;
    if (!settleTeam(m,chat,runtime)) throw error;
    return;
  }
  finish(runtime,chat);
}
function finish(runtime,chat) {
  for (const id of runtime.agents.keys()) if (!chat.agents.some(a=>a.id === id)) runtime.agents.delete(id);
}
export function settleTeam(m,chat,runtime) {
  const p = runtime.unsettled;
  const obs = new Observation(m.storage);
  m.storage.inspectChat(m.project(chat.projectId),chat);
  const disk = obs.bytes(chatPaths(chat.dir).file);
  const published = disk.equals(p.after);
  check(published || disk.equals(p.before));
  const team = published ? p.next : p.previous;
  if (!Object.hasOwn(team,'formerAgents')) delete chat.formerAgents;
  if (!Object.hasOwn(team,'teamRevision')) delete chat.teamRevision;
  Object.assign(chat,team);
  delete runtime.unsettled;
  if (published) {
    runtime.teamFlushWarning = true;
    finish(runtime,chat);
  }
  return published;
}
