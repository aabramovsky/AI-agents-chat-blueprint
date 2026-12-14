// Only the local window can request permanent removal. Names, paths and
// native sessions come from the manager, never from the confirmation body.
import { lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { withVerifiedRef } from '../core/git.mjs';
import { BRANCH } from '../core/store.mjs';
import { chatPaths, projectPaths, editorError, readJsonFile, renderStored } from './layout.mjs';
import { samePath } from './session-binding.mjs';
import { verifyMemberHistory } from './member-history.mjs';
import { observeTeam, teamProofs, retirement, withBridge } from './retained-cutover.mjs';
import { members, seal } from './retained-files.mjs';
import { writeJsonFile } from './layout.mjs';
import { journalInventory } from './journal-parts.mjs';

const conflict = () => { throw editorError('conflict', 'errors.removal.changed'); };
const checked = (entry, chat) => entry?.id === chat.id && entry.name === chat.name &&
  entry.teamRevision === (chat.teamRevision ?? 0);

// A corrupt or newly added chat can exist on disk without appearing in the
// catalogue. Never hide it inside a retired project without checking it.
export function projectTasks(manager, project, chats) {
  const result = new Map();
  function add(chat, retired) {
    if (result.has(chat.id)) conflict();
    const { stamp } = manager.tasks.read(project, chat);
    result.set(chat.id, { dir: chat.dir, retired, stamp });
  }
  const { chatsDir } = projectPaths(project.dir);
  if (!lstatSync(project.dir).isDirectory() || !lstatSync(chatsDir).isDirectory()) conflict();
  const names = new Set(chats.map(chat => path.basename(chat.dir)));
  for (const dir of readdirSync(chatsDir, { withFileTypes: true })) {
    const archived = /^\.removed-(chat-[0-9a-f]{16})(?:-.+)?$/u.exec(dir.name);
    if (archived) {
      if (!dir.isDirectory() || dir.isSymbolicLink()) conflict();
      add({ id: archived[1], dir: path.join(chatsDir, dir.name) }, true);
      continue;
    }
    if (dir.isSymbolicLink() || (dir.isDirectory() && !names.delete(dir.name))) conflict();
  }
  if (names.size) conflict();
  for (const chat of chats) add(chat, false);
  return result;
}

export function verifyProjectTasks(manager, project, expected) {
  const live = manager.catalog.chats.filter(c => c.projectId === project.id);
  // Another chat can finish while the first is draining. Its old file may
  // still match the snapshot even though its final task write failed.
  for (const chat of live) {
    manager.health(chat.id).require();
    manager.progress.ensure(chat);
  }
  if (!isDeepStrictEqual(expected, projectTasks(manager, project, live))) conflict();
}

function inventory(storage, chat) {
  storage.guardChat(chat.id);
  for (const journal of storage.openedJournals(chat.id)) journal.verifyActive();
  const at = chatPaths(chat.dir);
  for (const dir of [chat.dir, at.sessionsDir, at.journalDir]) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) conflict();
  }
  const records = storage.records.get(chat.id) ?? new Map();
  const disk = readJsonFile(at.bindingsFile).value;
  const descriptor = readJsonFile(at.file).value;
  if (chat.bindings !== 'ok' || lstatSync(at.bindingsFile).isSymbolicLink() ||
      disk?.chatId !== chat.id || disk?.schema !== 1 || !isDeepStrictEqual(disk.agents, Object.fromEntries(records)) ||
      descriptor?.name !== chat.name || (descriptor.teamRevision ?? 0) !== (chat.teamRevision ?? 0)) conflict();
  const members = new Map(chat.agents.map(a => [a.id, a]));
  const journals = new Map();
  for (const entry of readdirSync(at.journalDir, { withFileTypes: true })) {
    const match = /^(.+)\.(ndjson|parts|chain|idx)$/i.exec(entry.name);
    if (!match) continue;
    const id = match[1].toLowerCase();
    if (entry.name !== id + '.' + match[2].toLowerCase()) conflict();
    if (!journals.has(id)) journals.set(id, journalInventory(storage.journalFile(chat.id, id), at.sessionsDir));
  }
  for (const id of new Set([...journals.keys(), ...records.keys()])) {
    const session = storage.bindingOf(chat.id, id);
    if (!members.has(id)) members.set(id, { id, name: id, provider: session?.provider ?? '', session });
    if (!isDeepStrictEqual(members.get(id).session ?? null, session)) conflict();
  }
  return { members, journals, records };
}

function nativePlan(manager, project, chat, members) {
  const plan = [];
  for (const agent of members.values()) {
    for (const binding of [agent.session, agent.session?.previous]) {
      if (!binding) continue;
      const { provider, id } = binding;
      const valid = binding.chatId === chat.id && binding.projectId === project.id &&
        binding.agentId === agent.id && binding.hostname === hostname() &&
        typeof binding.cwd === 'string' && path.isAbsolute(binding.cwd) && samePath(binding.root, chat.dir) &&
        typeof id === 'string' && id && !binding.recoveryRequired &&
        (binding !== agent.session || (provider === agent.provider &&
          (agent.generation == null || binding.generation === agent.generation)));
      // A copied descriptor or a reused session must never delete another tab's session.
      const shared = [...manager.storage.records].some(([otherChat, records]) =>
        [...records].some(([otherAgent, saved]) => (otherChat !== chat.id || otherAgent !== agent.id) &&
          [saved, saved?.previous].some(s => s?.id === id && s?.provider === provider)));
      plan.push({ agent: agent.id, binding, eligible: valid && !shared });
    }
  }
  return plan;
}

async function cleanSessions(manager, chat, plan, result, folder, retained) {
  const totals = new Map();
  for (const { agent, binding, eligible } of plan) {
    const provider = binding.provider;
    const driver = manager.drivers[provider];
    let done = false;
    if (eligible && driver?.deleteSession) {
      try {
        const known = manager.catalog.settings.executables?.[provider];
        done = await driver.deleteSession({ binding, env: manager.env, dataDir: manager.storage.providerDir(provider),
          executable: manager.found?.[provider]?.executable ?? known?.path, explicit: known?.source === 'explicit' });
      } catch { /* Cleanup is after retirement. Report an unconfirmed result, never retry a different ID. */ }
    }
    const total = totals.get(agent) ?? {agent,attempted:0,confirmed:0,unconfirmed:0};
    if (eligible && driver?.deleteSession) total.attempted++;
    if (done === true) total.confirmed++; else total.unconfirmed++;
    totals.set(agent,total);
    if (done === true) result.sessions++;
    else result.unconfirmed.push({ chat: chat.name, agent, provider: provider ?? '?' });
  }
  try {
    const file = path.join(folder,'removed.json');
    if (!lstatSync(folder).isDirectory() || !lstatSync(file).isFile() ||
        !isDeepStrictEqual(readJsonFile(file).value?.retained,retained)) conflict();
    writeJsonFile(path.join(folder,'cleanup.json'),seal({version:1,retained:retained.checksum,results:[...totals.values()]}));
  } catch { result.cleanupRecordMissing = true; }
}

// Re-evaluate on a completed turn, exit, or a driver's final pending ACK.
// The driver may still have accepted work when the manager first shows idle.
async function waitForTurns(manager, chat, runtime, signal) {
  for (;;) {
    signal.throwIfAborted();
    let active = false;
    const drivers = [], pending = [];
    if (runtime.pending) pending.push(runtime.pending);
    for (const live of runtime.agents.values()) {
      if (live.startTask) pending.push(live.startTask);
      if (live.deliveryTask) pending.push(live.deliveryTask);
      if (live.session && !live.stopUnconfirmed && !live.closing) {
        if (live.turn || ['busy', 'waiting-approval'].includes(live.state)) active = true;
        else if (live.session.isIdle?.() === false && live.session.waitForIdle) drivers.push(live.session);
      }
    }
    if (!active && !drivers.length && !pending.length) return;
    const wake = new AbortController();
    const changed = event => { if (event.chatId === chat.id) wake.abort(); };
    const cancel = () => wake.abort();
    manager.events.on('state', changed);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await Promise.race([
        new Promise(resolve => wake.signal.addEventListener('abort', resolve, { once: true })),
        ...drivers.map(session => session.waitForIdle(wake.signal)),
        ...pending,
      ]);
    } finally {
      manager.events.off('state', changed);
      signal.removeEventListener('abort', cancel);
      wake.abort();
    }
  }
}

// Keep external sends and sync from advancing the verified head until the
// directory has left the live catalogue. The worker check alone leaves a gap.
async function retireAtHead(storage, chat, head, ctx, retained, validate, onMoved) {
  const gitDir = path.join(chat.store, 'store.git');
  const relative = path.relative(chat.dir, gitDir);
  if (path.isAbsolute(relative) || relative.startsWith('..' + path.sep)) conflict();
  // Git can also lock the symbolic HEAD when verifying its target.
  const names = [BRANCH + '.lock', 'HEAD.lock'];
  if (readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim() !== 'ref: ' + BRANCH ||
      names.some(name => lstatSync(path.join(gitDir, name), { throwIfNoEntry: false }))) conflict();
  const locks = new Map();
  let removed;
  const verified = await withVerifiedRef(gitDir, BRANCH, head, () => {
    validate();
    for (const name of names) {
      const lock = lstatSync(path.join(gitDir, name), { bigint: true, throwIfNoEntry: false });
      if (!lock && name === 'HEAD.lock') continue;
      if (!lock?.isFile() || !lock.ino || lock.size !== 0n) conflict();
      locks.set(name, lock);
    }
    withBridge(ctx,chat,()=>{
      validate();
      removed = storage.removeChat(chat.id,retained);
      // The catalogue has changed irreversibly. Account for the move before
      // releasing either lock, including when the state marker cannot be removed.
      if (removed.retained) onMoved(removed.path);
      return removed;
    });
  }).catch(error => {
    if (!removed?.retained) throw error;
    return false;
  });
  if (!removed?.retained) conflict();
  let cleanupFailed = !verified;
  // After the rename Git may only know the old absolute path. Only remove
  // the very same empty lock in the retired copy, never a replacement.
  for (const [name, lock] of locks) {
    const moved = path.join(removed.path, relative, name);
    try {
      const after = lstatSync(moved, { bigint: true });
      if (after.isFile() && after.dev === lock.dev && after.ino === lock.ino && after.size === 0n) unlinkSync(moved);
      else cleanupFailed = true;
    } catch (error) { if (error.code !== 'ENOENT') cleanupFailed = true; }
  }
  return { folder:removed.path, cleanupFailed };
}

async function removeOne(manager, project, chat, result, signal, tasks) {
  const runtime = manager.chatRuntime(chat.id), storage = manager.storage;
  Object.assign(result, { stage: 'waiting', chatName: chat.name, chatId: chat.id });
  manager.changed(chat.id);
  await waitForTurns(manager, chat, runtime, signal);
  signal.throwIfAborted();
  result.stage = 'saving';
  manager.changed(chat.id);
  // Preserve the cancellable wait on the first chat. Before retiring it
  // also flush evidence for siblings, including stopped chats. Each will
  // verify its own final head again under the normal cutover protocol.
  if (result.project && !result.removed.length) {
    for (const other of manager.catalog.chats.filter(c => c.projectId === project.id && c.id !== chat.id)) {
      const sibling = manager.chatRuntime(other.id);
      sibling.link ??= await manager.openLink(other);
      await manager.teamLinks.refresh(other, { final: true });
      manager.progress.ensure(other);
    }
    verifyProjectTasks(manager, project, tasks);
  }
  await manager.stopChat(chat.id);
  manager.progress.ensure(chat);
  manager.health(chat.id).require();
  if (runtime.state !== 'stopped' || [...runtime.agents.values()].some(a => a.session || a.stopUnconfirmed)) conflict();
  const before = inventory(storage, chat);
  const ctx = observeTeam(storage,chat);
  const team = members(chat);
  for (const [id,a] of before.members) if (!team.has(id)) team.set(id,{id, name:id, generation:a.generation ?? null});
  const proofs = await teamProofs(ctx,chat,team.values(),manager.tasks.read(project,chat));
  const link = runtime.link ??= await manager.openLink(chat);
  const { head } = await link.call('archive', { verifyOnly: true });
  const checkedHead = await manager.teamLinks.refresh(chat, { final: true });
  if (ctx.point.head !== head || (checkedHead && checkedHead !== head)) conflict();
  for (const agent of before.members.values()) await verifyMemberHistory(storage, chat, agent);
  if (!(await link.call('archive', { checkHead: head })).matches) conflict();
  let plan;
  const retained = retirement(ctx,chat,proofs,tasks.get(chat.id).stamp);
  const { folder, cleanupFailed } = await retireAtHead(storage, chat, head, ctx, retained, () => {
    manager.health(chat.id).require();
    if (!isDeepStrictEqual(inventory(storage, chat), before) || runtime.state !== 'stopped') conflict();
    plan = nativePlan(manager, project, chat, before.members);
    // Last synchronous check under the Git lock before the first irreversible step.
    if (result.project && !result.removed.length) verifyProjectTasks(manager, project, tasks);
    if (manager.tasks.read(project, chat).stamp !== tasks.get(chat.id).stamp) conflict();
  }, moved => {
    result.removed.push(chat.id);
    result.folder = moved;
    runtime.health?.close();
    manager.runtime.delete(chat.id);
  });
  const record = tasks.get(chat.id);
  try {
    manager.changed(chat.id);
    if (cleanupFailed) throw editorError('conflict','errors.removal.locks');
    if (manager.tasks.read(project, { ...chat, dir: folder }).stamp !== record.stamp) conflict();
  } catch (error) {
    for (const { agent, binding } of plan)
      result.unconfirmed.push({chat:chat.name,agent,provider:binding.provider ?? '?'});
    throw error;
  }
  Object.assign(record, { dir: folder, retired: true });
  await cleanSessions(manager, chat, plan, result,folder,retained);
}

async function run(manager, project, chats, result, signal) {
  try {
    const tasks = result.project ? projectTasks(manager, project, chats)
      : new Map(chats.map(c => [c.id, { stamp: manager.tasks.read(project, c).stamp }]));
    for (const chat of chats) manager.chatRuntime(chat.id).taskSnapshot = tasks.get(chat.id);
    for (const chat of chats) await removeOne(manager, project, chat, result, signal, tasks);
    if (result.project) {
      if (!manager.storage.checkProject(project.id).ok) conflict();
      verifyProjectTasks(manager, project, tasks);
      const removed = manager.storage.removeProject(project.id);
      if (!removed.retained) conflict();
      result.folder = removed.path;
    }
    result.stage = 'done';
  } catch (error) {
    result.stage = signal.aborted ? 'cancelled' : 'failed';
    if (!signal.aborted) result.reason = error.i18n ? renderStored(manager.language, error.i18n, error.message) : error.code ?? 'I/O';
  } finally {
    for (const chat of chats) {
      const runtime = manager.runtime.get(chat.id);
      if (!runtime) continue;
      delete runtime.taskSnapshot;
      runtime.removing = false;
      if (runtime.state === 'running') for (const agent of chat.agents) {
        if (!manager.drainInput(chat.id, agent.id)) manager.checkChat(chat, agent, true);
      }
    }
    manager.removing.delete(project.id);
    manager.changed();
  }
}

export function removeConfirmed(manager, kind, id, expected) {
  const whole = kind === 'projects';
  const target = whole ? manager.project(id) : manager.chat(id);
  const project = whole ? target : manager.project(target.projectId);
  const chats = whole ? manager.catalog.chats.filter(c => c.projectId === id) : [target];
  if (manager.closed || manager.closing || project.kind === 'control' || !manager.storage.checkProject(project.id).ok ||
      manager.removing.has(project.id) || manager.creating.has(project.id) ||
      target.name !== expected?.name || !Array.isArray(expected?.chats) || expected.chats.length !== chats.length ||
      chats.some(c => c.control || manager.chatRuntime(c.id).unsettled || manager.chatRuntime(c.id).membershipTask ||
        !expected.chats.some(item => checked(item, c)))) conflict();
  for (const chat of chats) manager.progress.ensure(chat);
  if (whole) projectTasks(manager, project, chats);
  const result = { id: randomUUID(), project: whole, name: target.name, total: chats.length,
    removed: [], unconfirmed: [], sessions: 0, folder: null, stage: 'saving' };
  const controller = new AbortController();
  const job = { result, controller };
  manager.removing.add(project.id);
  for (const chat of chats) manager.chatRuntime(chat.id).removing = true;
  manager.removalJobs.set(result.id, job);
  job.done = run(manager, project, chats, result, controller.signal);
  return { id: result.id };
}

export async function removalAction(manager, id, action) {
  const job = manager.removalJobs.get(id);
  if (!job) conflict();
  if (action === 'cancel' && job.result.stage === 'waiting') {
    job.controller.abort();
    await job.done;
  } else if (action === 'dismiss' && !['waiting','saving'].includes(job.result.stage)) {
    manager.removalJobs.delete(id);
    manager.changed();
  } else conflict();
}
