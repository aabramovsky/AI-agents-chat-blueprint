import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { State } from './state.mjs';
import { conversationFiles } from './conversation-files.mjs';
import { inspectParticipant, repairParticipant } from './participant-checkpoint.mjs';

const PARTICIPANT = /^([a-z0-9][a-z0-9-]{0,31})\.json(?:\.checkpoint)?$/;

export function directoryEntries(dir, { optional = false } = {}) {
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error(`Expected a directory at ${dir}`);
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  }
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : Number(a.name !== b.name));
}

export function adapterFolders(root, local = conversationFiles(root).localDir) {
  if (!directoryEntries(local, { optional: true })) return [];
  const base = join(local, 'adapters');
  return (directoryEntries(base, { optional: true }) ?? []).map(entry => {
    if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(entry.name)) throw new Error(`Unknown adapter entry at ${base}: ${entry.name}`);
    return join(base, entry.name);
  });
}

export function refuseWatchers(root, local) {
  for (const folder of adapterFolders(root,local)) {
    const marker = join(folder, 'watcher.lock');
    try {
      lstatSync(marker);
      throw new Error(`Stop the watcher or inspect its lock offline: ${marker}`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function participantEntries(stateDir) {
  return directoryEntries(join(stateDir, 'participants')).flatMap(entry => {
    const match = PARTICIPANT.exec(entry.name);
    if (!match) return [];
    if (!entry.isFile()) throw new Error(`Invalid participant state entry: ${entry.name}`);
    return [{ name: entry.name, id: match[1] }];
  });
}

function unusedStandalone(root) {
  try { lstatSync(join(root, 'store.git')); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

/** Acquire both locks without manufacturing a state directory for an unused standalone target. */
export function lockLegacyState(root, { optional = false, hold }) {
  const {localDir:local} = conversationFiles(root);
  directoryEntries(local);
  const state = new State(local);
  const canBeEmpty = optional && unusedStandalone(root);
  if (!directoryEntries(state.stateDir, { optional: canBeEmpty })) return { prepare() {}, verify() {
    if (!unusedStandalone(root) || directoryEntries(state.stateDir, { optional: true })) throw new Error(`State appeared during installation: ${root}`);
  } };
  hold(state.acquireLock('bridge-import.d', { waitMs: 0 }));
  hold(state.acquireLock('lock.d', { waitMs: 0 }));
  const inputs = participantEntries(state.stateDir);
  const ids = [...new Set(inputs.map(entry => entry.id))];
  const inputNames = inputs.map(entry => entry.name);
  let published;
  return {
    prepare() {
      if (JSON.stringify(participantEntries(state.stateDir).map(entry => entry.name)) !== JSON.stringify(inputNames)) {
        throw new Error(`Participant files changed before rollback preparation: ${root}`);
      }
      for (const id of ids) {
        const file = state.participantPath(id);
        if (!repairParticipant(file, id)) throw new Error(`Participant state disappeared: ${file}`);
      }
      const current = participantEntries(state.stateDir);
      const expected = [...new Set([...inputNames, ...ids.map(id => `${id}.json`)])].sort();
      if (JSON.stringify(current.map(entry => entry.name)) !== JSON.stringify(expected)) {
        throw new Error(`Participants changed during rollback preparation: ${root}`);
      }
      published = current.map(entry => entry.name);
      this.verify();
    },
    verify() {
      if (!published) return;
      if (JSON.stringify(participantEntries(state.stateDir).map(entry => entry.name)) !== JSON.stringify(published)) {
        throw new Error(`Participant files changed during rollback preparation: ${root}`);
      }
      for (const id of ids) {
        const file = state.participantPath(id);
        const found = inspectParticipant(file, id);
        if (!found.primaryOk || found.repair) throw new Error(`Participant preparation was not confirmed: ${file}`);
      }
    },
  };
}
