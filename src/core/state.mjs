// Local state of one installation (specification, section 7). Lives next to the chat store and is
// never transported. Every change is atomic (write to a temporary file, then rename) and serialized
// by a short lock that is never held across network operations or waiting.
import { mkdtempSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeAtomic } from './atomic-file.mjs';
import { acquireOwnedLock } from './owned-lock.mjs';
import { isIsolatedLocal, isKeyedLocal } from './conversation-files.mjs';
import { KeyedParticipants } from './keyed-participants.mjs';
import { StateError } from './state-error.mjs';
export { StateError };
import { lookupParticipant, participantVersion, prepareParticipant, repairParticipant, writeParticipant } from './participant-checkpoint.mjs';

const LOCK_WAIT_MS = 15000;
const encodeJson = value => `${JSON.stringify(value, null, 2)}\n`;
export const EDITOR_SESSION = 'editor';

function sameOffer(seen, current) {
  return seen?.token === current.token && seen.session === current.session &&
    seen.announcements === current.announcements && seen.editorAttempt === current.editorAttempt &&
    seen.handed === current.handed && seen.inline === current.inline;
}

// A child may be new. Its required parent must still be there even for a
// long-lived wait or handoff whose conversation was opened some time ago.
function ensureChild(dir) {
  const current = lstatSync(dir, { throwIfNoEntry: false });
  if (current?.isDirectory()) return;
  if (current) throw new StateError(`Expected a directory at ${dir}`, 'corrupt');
  try { mkdirSync(dir); }
  catch (error) {
    if (error.code === 'ENOENT') throw new StateError(`Missing conversation directory at ${path.dirname(dir)}`, 'corrupt');
    if (error.code !== 'EEXIST' || !lstatSync(dir).isDirectory()) throw error;
  }
}

export class State {
  constructor(localDir, { isolated = isIsolatedLocal(localDir) } = {}) {
    this.localDir = path.resolve(localDir);
    this.isolated = isolated;
    this.stateDir = path.join(this.localDir, 'state');
    if (isKeyedLocal(this.localDir)) this.keyed = new KeyedParticipants(path.join(this.stateDir,'receipts.sqlite'));
    this.signalFile = path.join(this.stateDir, 'store.signal');
  }

  ensure() {
    const dirs = this.isolated ? ['cache', 'logs'] : ['state/participants', 'state/batches', 'state/outgoing', 'cache', 'logs'];
    for (const dir of dirs) {
      if (this.isolated) ensureChild(path.join(this.localDir, dir));
      else mkdirSync(path.join(this.localDir, dir), { recursive: true });
    }
  }

  readJson(file, fallback = null) {
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch (error) {
      if (error.code === 'ENOENT') return fallback;
      throw new StateError(`unreadable state file ${file}: ${error.message}`, 'corrupt');
    }
  }

  writeJson(file, value, { durable = true } = {}) {
    const dir = path.dirname(file);
    if (!this.isolated) mkdirSync(dir, { recursive: true });
    else if (dir === path.join(this.stateDir, 'sent') || dir === path.join(this.stateDir, 'bridge')) ensureChild(dir);
    writeAtomic(file, encodeJson(value), { durable });
  }

  acquireLock(name = 'lock.d', { waitMs = LOCK_WAIT_MS } = {}) {
    if (!['lock.d', 'bridge-import.d'].includes(name)) throw new StateError('invalid lock name', 'invalid');
    if (!this.isolated) mkdirSync(this.stateDir, { recursive: true });
    return acquireOwnedLock(path.join(this.stateDir, name), { waitMs,
      busy: () => new StateError('local state is busy or its lock owner requires offline inspection', 'busy') });
  }

  /** The ordinary state lock is for short file work; imports use a separate queue. */
  withLock(fn, name = 'lock.d') {
    const held = this.acquireLock(name);
    try { return fn(); } finally { held.release(); }
  }

  // Configuration of this machine.
  configPath() { return path.join(this.localDir, 'config.json'); }
  config() {
    const file = this.configPath(), config = this.readJson(file);
    if (this.isolated && (!config || typeof config !== 'object' || Array.isArray(config))) {
      throw new StateError(`Missing or invalid conversation configuration at ${file}`, 'corrupt');
    }
    return config ?? {};
  }
  updateConfig(fn) { return this.withLock(() => { const c = this.config(); const next = fn(c) ?? c; this.writeJson(this.configPath(), next); return next; }); }

  // Participant: baseline, read marks, session binding, notification counters.
  // Call only under the participant lock. Never repair or reacquire it here.
  inspectSession(id) {
    return this.inspectLocal(id)?.session;
  }
  inspectLocal(id) {
    const file = this.participantPath(id);
    return this.keyed ? this.keyed.get(id) : lookupParticipant(file,id,true).value;
  }
  // A list announcement changes only activity. A subsequent real participant
  // update folds this small timestamp into the regular participant record.
  withListActivity(id, value) {
    const session = value?.session;
    if (session?.sid !== EDITOR_SESSION) return value;
    let activity;
    try { activity = this.readJson(this.participantPath(id)+'.activity'); }
    catch (error) {
      if (error instanceof StateError && error.kind === 'corrupt') return value;
      throw error;
    }
    if (typeof activity?.run !== 'string' || activity.run !== (session.run ?? session.joinedAt) ||
        typeof activity.at !== 'string' || !(activity.at > session.lastActive)) return value;
    const at = Date.parse(activity.at);
    if (!Number.isFinite(at) || at > Date.now() || new Date(at).toISOString() !== activity.at) return value;
    return {...value,quiet:null,session:{...session,lastActive:activity.at}};
  }
  // The JSON file stamps cannot attest to SQLite changes. Recheck the
  // registration and offered keys under lock.d before every keyed handoff.
  participantVersion(id) { return this.keyed ? null : participantVersion(this.participantPath(id)); }
  participantPath(id) {
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) throw new StateError('a local participant id is required', 'invalid');
    return path.join(this.stateDir, 'participants', `${id}.json`);
  }
  participant(id, { repair = true, activity = true, shared = false, observeVersion } = {}) {
    const file = this.participantPath(id);
    try {
      if (this.keyed) {
        const current = this.keyed.get(id);
        return activity ? this.withListActivity(id,current) : current;
      }
      const found = lookupParticipant(file,id,shared,observeVersion);
      const current = repair && found.repair ? this.withLock(() => repairParticipant(file, id)) : found.value;
      return activity ? this.withListActivity(id,current) : current;
    } catch (error) {
      if (error instanceof StateError) throw error;
      throw new StateError(`unreadable state file ${file}: ${error.message}`, 'corrupt');
    }
  }
  // Caller already holds the state lock. The same checkpoint repair and
  // activity folding apply to a normal update and a CLI announcement.
  #prepareUpdate(id, fn) {
    if (this.keyed) return {next:fn(this.withListActivity(id,this.inspectLocal(id)))};
    let current;
    try { current = prepareParticipant(this.participantPath(id), id, {reuse:true}); }
    catch (error) { throw new StateError(`unreadable state file ${this.participantPath(id)}: ${error.message}`, 'corrupt'); }
    return {next:fn(this.withListActivity(id,current.value)),before:current.primary};
  }
  updateParticipant(id, fn) {
    return this.withLock(() => {
      const {next,before} = this.#prepareUpdate(id,fn);
      if (next && this.keyed) return this.keyed.save(id,next);
      if (next) writeParticipant(this.participantPath(id), id, next, {before});
      return next;
    });
  }
  participants() {
    if (this.keyed) return this.keyed.ids();
    try {
      return [...new Set(readdirSync(path.join(this.stateDir, 'participants'))
        .map(f => /^([a-z0-9][a-z0-9-]{0,31})\.json(?:\.checkpoint)?$/.exec(f)?.[1]).filter(Boolean))];
    } catch { return []; }
  }

  // Batches.
  batchPath(participant, token) { return path.join(this.stateDir, 'batches', participant, `${token}.json`); }
  batch(participant, token) { return /^[a-z0-9]+$/.test(token ?? '') ? this.readJson(this.batchPath(participant, token), null) : null; }
  // Keep tokens readable forever. Only the small set of unsettled offers
  // matters to delivery. Add before exposing an offer, retire after settlement.
  activeBatches(participant) {
    const file = this.batchPath(participant,'open').replace(/open\.json$/,'.offered');
    const tokens = this.readJson(file);
    if (!Array.isArray(tokens)) return this.batches(participant).filter(b=>b.state==='offered');
    return tokens.map(token=>this.batch(participant,token)).filter(b=>b?.state==='offered');
  }
  // A directory flush can fail after rename. Include that small file
  // in rollback only if this change is actually visible under the lock.
  #writeOffer(file, value, applied) {
    try { this.writeJson(file,value); }
    catch (error) {
      let current;
      try { current = readFileSync(file,'utf8'); }
      catch { throw error; }
      if (current === encodeJson(value)) applied();
      throw error;
    }
    applied();
  }
  saveBatch(batch, {replace = [], activity = null, advances = null, pickup = null} = {}) {
    return this.withLock(() => {
      const { participant, token } = batch, target = this.batchPath(participant,token);
      if (this.isolated && batch.state === 'offered') ensureChild(path.dirname(target));
      const file = path.join(path.dirname(target),'.offered');
      const previous = this.readJson(file);
      // On an index miss the directory scan has already read the offers.
      const scanned = Array.isArray(previous) ? null
        : new Map(this.batches(participant).filter(b=>b.state==='offered').map(b=>[b.token,b]));
      const tokens = new Set(scanned ? scanned.keys() : previous);
      if (batch.state==='offered') {
        const ids = batch.editorAttempt && tokens.size ? new Set(batch.ids.map(m=>m.id)) : null;
        const retire = [], predecessors = [];
        let matched = 0;
        let priorOffer;
        for (const other of tokens) {
          const active = scanned ? scanned.get(other) : this.batch(participant,other);
          if (active?.state !== 'offered') continue;
          // Check the observed offers, including a first inbox (count 0)
          // and a mixed list whose urgent subset was picked at a tool call.
          if (pickup) {
            const seen = pickup.offers[matched++];
            if (active.token !== other || !sameOffer(seen,active)) {
              throw new StateError('The announcement changed during pickup','offer-changed');
            }
          }
          const claimed = active.handed && active.inline;
          if (!claimed && replace.some(b=>b.token===other && b.editorAttempt===active.editorAttempt &&
              b.announcements===active.announcements)) {
            retire.push(active);
            continue;
          }
          if (other === token ? claimed || batch.editorAttempt && active.announcements >= batch.announcements :
              batch.editorAttempt && active.ids.some(m=>ids.has(m.id)))
            throw new StateError('A delivery for this message is already pending','busy');
          const advance = advances?.get(other)?.prior;
          if (advance && active.editorAttempt === advance.editorAttempt &&
              active.nextWaiting === advance.nextWaiting) predecessors.push(active);
          if (other === token) priorOffer = active;
          // A reminder may have been prepared before a partial or full transfer.
          if (other === token && (active.handed || active.nextWaiting === null)) {
            batch.nextWaiting = active.nextWaiting;
            batch.urgentThrough = active.urgentThrough;
            batch.ordinaryThrough = active.ordinaryThrough;
          }
        }
        if (pickup && matched !== pickup.offers.length) {
          throw new StateError('The announcement changed during pickup','offer-changed');
        }
        // A concurrent CLI may already have printed AND settled the token.
        // Validate the participant before changing any offers, and publish
        // the charge only after a successful save, under this same lock.
        const update = pickup && this.#prepareUpdate(participant,pickup.update);
        if (activity) {
          // A different run may have taken over since the worker's check.
          // Keep the version that covered that check, never refresh it here.
          if (!activity.version || activity.version !== this.participantVersion(participant)) {
            const session = this.inspectSession(participant);
            if (session?.sid !== batch.session || (session.run ?? session.joinedAt) !== activity.run)
              throw new StateError('Registration changed before announcing a list','session-mismatch');
          }
          // A timestamp is a hint. Failure here leaves the participant's
          // recorded activity in effect. The grant below must still succeed.
          try { this.writeJson(this.participantPath(participant)+'.activity',{run:activity.run,at:batch.announcedAt}); }
          catch (error) { if (!error.code) throw error; }
        }
        // Transfer only list/refusal reservations still belonging to the
        // observed attempt. Old tokens remain readable by the CLI.
        const added = !tokens.has(token);
        let saved = false, released = 0, retired = 0, indexed = false;
        try {
          for (const old of retire) {
            this.#writeOffer(this.batchPath(participant,old.token),{...old,state:'expired'},()=>retired++);
            tokens.delete(old.token);
          }
          if (!previous || retire.length || added) {
            this.#writeOffer(file,added ? [...tokens,token] : [...tokens],()=>{indexed = true;});
          }
          this.#writeOffer(target,batch,()=>{saved = true;});
          // Move the old cursor only after the indexed grant exists.
          for (const prior of predecessors) {
            const nextWaiting = advances.get(prior.token).retainedOrdinary ?? null;
            const updated = {...prior,nextWaiting};
            if (nextWaiting) delete updated.urgentThrough;
            this.#writeOffer(this.batchPath(participant,prior.token),updated,()=>released++);
          }
          if (update?.next) {
            if (this.keyed) this.keyed.save(participant,update.next);
            else writeParticipant(this.participantPath(participant),participant,update.next,{pickup:true,before:update.before});
          }
        } catch (error) {
          // Still under the same lock. An offer that never reached the
          // caller must not block the next pickup or look like a reminder.
          // A mixed offer may have released one list before the other failed.
          for (let i=0;i<released;i++) {
            const prior = predecessors[i];
            this.writeJson(this.batchPath(participant,prior.token),prior);
          }
          if (saved) this.writeJson(target,priorOffer ?? {...batch,state:'expired'});
          for (let i=0;i<retired;i++) {
            const old = retire[i];
            this.writeJson(this.batchPath(participant,old.token),old);
          }
          if (indexed) this.writeJson(file,scanned ? [...scanned.keys()] : previous);
          throw error;
        }
      } else {
        if (batch.state==='expired') {
          const current = scanned ? scanned.get(token) : this.batch(participant,token);
          if (current?.state !== 'offered') return;
          // A reminder can reuse the token for full output. Let inbox keep
          // that exact offer in its observation for the next locked check.
          if ((current.handed && current.inline) || !sameOffer(batch,current)) return current;
          batch = {...current,state:'expired'};
        }
        this.writeJson(target,batch);
        if (tokens.delete(token) || !previous) this.writeJson(file,[...tokens]);
      }
    });
  }
  batches(participant) {
    const dir = path.join(this.stateDir, 'batches', participant);
    let files = [];
    try { files = readdirSync(dir).filter(f => f.endsWith('.json')); } catch { return []; }
    return files.map(f => this.readJson(path.join(dir, f), null)).filter(Boolean)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  }

  // Transport bookkeeping.
  transportPath() { return path.join(this.stateDir, 'transport.json'); }
  transport() { return this.readJson(this.transportPath(), {}) ?? {}; }
  updateTransport(fn) { return this.withLock(() => { const t = this.transport(); const next = fn(t) ?? t; this.writeJson(this.transportPath(), next); return next; }); }

  // Outgoing drafts: the exact bytes of a message, kept until it is in the store.
  outgoingDir(id) { return path.join(this.stateDir, 'outgoing', id.replace(/\.md$/, '')); }
  withOutgoing(id, fn) {
    const held = acquireOwnedLock(path.join(this.stateDir, createHash('sha256').update(id).digest('hex').slice(0,24) + '.lock'), { waitMs: LOCK_WAIT_MS,
      busy: () => new StateError('outgoing message is busy', 'busy') });
    try { return fn(); } finally {
      const result = held.release();
      if (!result.released) throw result.error;
    }
  }
  sentPath(id) { return path.join(this.stateDir, 'sent', id + '.json'); }
  saveOutgoing(id, bytes, attachments, bridgeRevision = null, intent, origin) {
    const dir = mkdtempSync(path.join(this.stateDir, '.draft-'));
    try {
      mkdirSync(path.join(dir, 'attachments'));
      for (const a of attachments) writeFileSync(path.join(dir, 'attachments', a.name), a.bytes, { flag: 'wx' });
      this.writeJson(path.join(dir, 'identity.json'), { bridgeRevision, intent, origin });
      writeFileSync(path.join(dir, 'message.md'), bytes);
      if (existsSync(this.outgoingDir(id))) throw new StateError('draft already exists', 'busy');
      renameSync(dir, this.outgoingDir(id));
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }
  outgoing(id) {
    const dir = this.outgoingDir(id);
    if (!existsSync(path.join(dir, 'message.md'))) return null;
    let names = [];
    try { names = readdirSync(path.join(dir, 'attachments')); } catch { /* none */ }
    // Pre-bridge drafts had no file. Later legacy drafts had only bridgeRevision.
    // Preserve an explicit null intent for the same integrity check as any other value.
    const meta = this.readJson(path.join(dir, 'identity.json'), { bridgeRevision: null });
    if (!meta || (meta.bridgeRevision !== null && typeof meta.bridgeRevision !== 'string'))
      throw new StateError('invalid draft identity: ' + id, 'corrupt');
    return { id, bytes: readFileSync(path.join(dir, 'message.md')), bridgeRevision: meta.bridgeRevision, intent: meta.intent, origin:meta.origin,
      attachments: names.map(name => ({ name, bytes: readFileSync(path.join(dir, 'attachments', name)) })) };
  }
  dropOutgoing(id) { rmSync(this.outgoingDir(id), { recursive: true, force: true }); }
  outgoingIds() {
    try {
      return readdirSync(path.join(this.stateDir, 'outgoing'))
        .filter(name => existsSync(path.join(this.stateDir, 'outgoing', name, 'message.md'))).map(name => `${name}.md`);
    } catch { return []; }
  }

  // Cache of parsed headers keyed by blob id. Derived data: deleting it changes nothing.
  cachePath() { return path.join(this.localDir, 'cache', 'headers-v2.json'); }
  loadCache() {
    try { return new Map(Object.entries(JSON.parse(readFileSync(this.cachePath(), 'utf8')))); } catch { return new Map(); }
  }
  saveCache(map) {
    try { this.writeJson(this.cachePath(), Object.fromEntries(map), { durable: false }); } catch { /* a cache may fail silently */ }
  }
}
