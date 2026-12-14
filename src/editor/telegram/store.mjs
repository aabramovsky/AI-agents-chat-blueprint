// Settings and state of the Telegram bridge: two small JSON files in the data directory of the editor.
//
//   config/telegram.json   connection settings and optional categories forwarded to the owner
//   state/telegram.json    what the bridge learned: { v, lastUpdateId, bot, control, chats }
//
//     bot      { id, username } of the token the rest of the state belongs to
//     control  { telegramChatId, chatId, agentId }: the private dialog and the managed control agent
//     chats    { <chatId>: { telegramChatId, title, topics: { <agentId>: threadId }, problem? }
//                        | { provisioning: { startedAt, failedAt?, detail? } } }
//
// The token is not here: see secret.mjs. An unreadable state file is put aside and the bridge starts from
// an empty one: old updates are then held back by their age, and chats have to be mapped again.
import { mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { editorError, programText, readJsonFile, writeJsonFile } from '../layout.mjs';

const clone = value => JSON.parse(JSON.stringify(value));
export const forwardingKeys = Object.freeze(['forwardService', 'forwardAgentMessages', 'voiceReplies']);
export function onlyForwarding(settings) {
  const keys = Object.keys(settings);
  return keys.length > 0 && keys.every(key => forwardingKeys.includes(key));
}
const DEFAULT_CONFIG = Object.freeze({ v: 1, enabled: false, ownerId: null, machineName: '', staleSeconds: 300,
  forwardService: false, forwardAgentMessages: false, voiceReplies: false });
const EMPTY_STATE = Object.freeze({ v: 1, lastUpdateId: null, bot: null, control: null, chats: {} });

/** Check one settings change. → the normalized value, or throws EditorError('invalid'). */
export function checkSetting(key, value) {
  if (forwardingKeys.includes(key)) {
    if (typeof value !== 'boolean') throw editorError('invalid', 'errors.telegram.forwardingBoolean');
    return value;
  }
  if (key === 'enabled') {
    if (typeof value !== 'boolean') throw editorError('invalid', 'errors.telegram.enabledBoolean');
    return value;
  }
  if (key === 'ownerId') {
    if (value === null) return null;
    const id = typeof value === 'string' && /^\d{1,16}$/.test(value.trim()) ? Number(value.trim()) : value;
    if (!Number.isSafeInteger(id) || id <= 0) throw editorError('invalid', 'errors.telegram.ownerId');
    return id;
  }
  if (key === 'machineName') {
    const name = String(value ?? '').trim();
    if (name.length > 40 || /[\r\n\t]/.test(name)) throw editorError('invalid', 'errors.telegram.machineName');
    return name;
  }
  if (key === 'staleSeconds') {
    if (!Number.isInteger(value) || value < 10 || value > 86400) throw editorError('invalid', 'errors.telegram.staleSeconds');
    return value;
  }
  throw editorError('invalid', 'errors.telegram.unknownSetting', { key });
}

export function createTelegramStore({ configFile, stateFile }) {
  let config = null, state = null, notice = null;

  function loadConfig() {
    const read = readJsonFile(configFile);
    if (read.status === 'missing') return clone(DEFAULT_CONFIG);
    if (read.status !== 'ok' || typeof read.value !== 'object' || read.value === null)
      throw read.detail == null ? editorError('invalid', 'errors.telegram.configNotObject', { file: path.basename(configFile) })
        : editorError('invalid', 'errors.telegram.configUnreadable', { file: path.basename(configFile), detail: read.detail });
    const loaded = clone(DEFAULT_CONFIG);
    for (const key of ['enabled', 'ownerId', 'machineName', 'staleSeconds', ...forwardingKeys])
      if (read.value[key] !== undefined) loaded[key] = checkSetting(key, read.value[key]);
    return loaded;
  }

  function loadState() {
    const read = readJsonFile(stateFile);
    if (read.status === 'missing') return clone(EMPTY_STATE);
    const value = read.value;
    const sound = read.status === 'ok' && value && typeof value === 'object' && typeof value.chats === 'object' && value.chats !== null
      && (value.lastUpdateId === null || Number.isSafeInteger(value.lastUpdateId));
    if (sound) return { ...clone(EMPTY_STATE), ...clone(value) };
    if (read.status === 'unreadable') throw editorError('storage-unavailable', 'errors.telegram.stateUnavailable', { detail: read.detail });
    const aside = `${stateFile}.broken-${Date.now()}`;
    try { renameSync(stateFile, aside); } catch { /* it stays where it is; the next save replaces it */ }
    notice = programText('service.telegram.stateReset', { file: path.basename(aside) });
    return clone(EMPTY_STATE);
  }

  const save = (file, value) => { mkdirSync(path.dirname(file), { recursive: true }); writeJsonFile(file, value); };

  return {
    /** Read both files. Call once before use; throws when the settings cannot be trusted. */
    load() { config = loadConfig(); state = loadState(); },
    get config() { return config; },
    get state() { return state; },
    /** A message for the owner about what happened to the files, once. */
    /** The notice of a reset state, once: { text, i18n } of the program, or null. */
    takeNotice() { const text = notice; notice = null; return text; },
    saveConfig(patch) {
      const next = { ...config };
      for (const [key, value] of Object.entries(patch)) next[key] = checkSetting(key, value);
      save(configFile, next); config = next;
      return config;
    },
    /** Change the state and write it. The change is kept in memory only when the write succeeded. */
    saveState(change) {
      const next = clone(state);
      change(next);
      save(stateFile, next); state = next;
      return state;
    },
  };
}
