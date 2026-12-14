// Where the editor keeps its data, and how a data directory is recognised, created and taken.
// Every path below the data directory is built here; no other module joins them by hand.
// For the user of the editor the layout is described in docs/editor.md.
//
//   <home>/storage.json            layout version and the id of this data directory; written last
//   <home>/catalog.json            only a guard: the editor of 0.3.x refuses to open a catalog of schema 2
//   <home>/config/settings.json
//   <home>/projects/<project>/project.json
//   <home>/projects/<project>/chats/<chat>/chat.json, conversation/, sessions/, attachments/
//   <home>/state/  run/  cache/  logs/
//
// A folder name is a label. What a folder is, its descriptor inside says.
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { writeAtomic } from '../core/atomic-file.mjs';
import { acquireOwnedLock, readLockOwner } from '../core/owned-lock.mjs';
import path from 'node:path';
import { detectLanguage, readLanguage } from '../i18n/language.mjs';
import { t } from '../i18n/node.mjs';
import { renderDescriptor } from '../i18n/runtime.mjs';

export const LAYOUT = 2;                  // newest schema of storage.json
const INITIAL_LAYOUT = 1;
export const NAME_MAX = 40;               // UTF-16 units of a project or chat folder name
export const PATH_BUDGET = 240;           // UTF-16 units of the longest path the editor creates
const GUARD_SCHEMA = 2;                   // any value but 1 makes the earlier editor refuse the directory
const GUARD_PURPOSE = 'agents-chat-editor-layout';
const LOCK_WAIT_MS = 3000;
// The longest path below a chat folder that the layout answers for: a pack file of its Git store,
// `conversation/store.git/objects/pack/pack-<40 hex>.pack`. What the editor itself writes below a chat
// folder must not be longer; `chatTail()` is that limit for the attachment store.
export const CHAT_TAIL = 87;
const MIN_CHAT = 30;                      // `.removed-chat-<16 hex>`: the least a chat folder is called once it is removed
const MIN_PROJECT = 27;                   // `.removed-p-<16 hex>`
const CHATS_LEVEL = 7;                    // `/chats/`
const REMOVED_NOTE = 'removed.json';      // inside a removed folder: what it was called in full
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Error of the editor. `code`: not-found, invalid, conflict, not-running, home, storage-unavailable. */
export class EditorError extends Error {
  constructor(code, message, details = undefined, i18n = undefined) {
    super(message); this.code = code; this.details = details;
    if (i18n) this.i18n = i18n;
  }
}

/** Values of a program text are shown literally: text and numbers; a missing value is an empty place, not the bare key. */
function textParams(params) {
  return Object.fromEntries(Object.entries(params ?? {}).map(([name, value]) => [name,
    typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' ? value : value == null ? '' : String(value)]));
}
/**
 * A text of the program for a person: the canonical Russian, unchanged for diagnostics, journals and older readers,
 * and its catalog descriptor, which the window, the HTTP answer and Telegram render in the installation language.
 */
export function programText(key, params = {}, labels = undefined) {
  const values = textParams(params);
  const named = Object.fromEntries(Object.entries(labels ?? {}).filter(([, label]) => typeof label === 'string' || typeof label?.key === 'string'));
  return { text: t('ru', key, values), i18n: { key, params: values, ...(Object.keys(named).length ? { labels: named } : {}) } };
}
/** An EditorError with the canonical Russian message and its descriptor. */
export function editorError(code, key, params = {}, details = undefined) {
  const { text, i18n } = programText(key, params);
  return new EditorError(code, text, details, i18n);
}
/**
 * A stored program text (a journal notice, a status field) in `language`: its descriptor `{ key, params, labels? }`,
 * else the stored text. `labels` names parameters that are program texts themselves: a catalog key (a permission
 * mode) or the descriptor of an own cause; the canonical value of the parameter is their fallback. Same rule as the window.
 */
export function renderStored(language, descriptor, text) {
  return renderDescriptor(t, language, descriptor, text);
}
/** An older message kept as the canonical text for diagnostics, with the descriptor a person reads. */
export function describedText(text, key, params = {}) {
  return { text, i18n: { key, params: textParams(params) } };
}
/** An EditorError whose older canonical message stays unchanged; a person reads its descriptor. */
export function describedError(code, message, key, params = {}, details = undefined) {
  return new EditorError(code, message, details, describedText(message, key, params).i18n);
}
export function journalRollbackError(language) {
  const { text, i18n } = programText('errors.journal.rollback');
  return new Error(renderStored(language, i18n, text));
}
/** A plain Error of the program (no API code of its own) that keeps its descriptor for a later human boundary. */
export function programError(key, params = {}) {
  const { text, i18n } = programText(key, params);
  return Object.assign(new Error(text), { i18n });
}
/** A long-lived field and its neighbouring descriptor, e.g. `{ detail, detailI18n }`, rendered by `renderFields`. */
export function programField(field, key, params = {}) {
  const { text, i18n } = programText(key, params);
  return { [field]: text, [`${field}I18n`]: i18n };
}
/** The same pair for an error that may be the program's own or foreign: a foreign text stays literal, without a descriptor. */
export function errorField(field, error) {
  const text = String(error?.message ?? error);
  return error?.i18n ? { [field]: text, [`${field}I18n`]: error.i18n } : { [field]: text };
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function segment(value) {
  if (!SEGMENT.test(String(value ?? ''))) throw new EditorError('invalid', `not a valid name for a data folder: ${value}`);
  return String(value);
}

/** Fixed places of a data directory. Nothing is created by asking. */
export function homePaths(home) {
  if (!home) throw new EditorError('invalid', 'the editor data directory is required');
  const root = path.resolve(home);
  const at = (...parts) => path.join(root, ...parts);
  return Object.freeze({
    home: root, storageFile: at('storage.json'), guardFile: at('catalog.json'), readmeFile: at('README.md'),
    configDir: at('config'), settingsFile: at('config', 'settings.json'),
    projectsDir: at('projects'),
    stateDir: at('state'), webviewDir: at('state', 'webview2'), providerDir: id => at('state', 'providers', segment(id)),
    runDir: at('run'), lockDir: at('run', 'manager.lock'), hostFile: at('run', 'host.json'),
    windowsDir: at('run', 'windows'), clipboardDir: at('run', 'clipboard'),
    cacheDir: at('cache'), desktopDir: at('cache', 'desktop'),
    logsDir: at('logs'), hostLog: at('logs', 'host.log'),
  });
}

export function projectPaths(projectDir) {
  return { dir: projectDir, file: path.join(projectDir, 'project.json'), chatsDir: path.join(projectDir, 'chats') };
}

/** Places inside one chat folder. `conversation` is the folder named by the descriptor of the chat. */
export function chatPaths(chatDir, conversation = 'conversation') {
  const at = (...parts) => path.join(chatDir, ...parts);
  return {
    dir: chatDir, file: at('chat.json'), operationFile: at('operation.json'),
    conversationDir: at(conversation), storeHead: at(conversation, 'store.git', 'HEAD'),
    sessionsDir: at('sessions'), bindingsFile: at('sessions', 'bindings.json'), holdFile: at('sessions', 'in-use'),
    tasksDir: at('sessions', 'tasks'), tasksFile: at('sessions', 'tasks', 'data.json'),
    journalDir: at('sessions', 'journal'), journalFile: agentId => at('sessions', 'journal', `${agentId}.ndjson`),
    attachmentsDir: at('attachments'), attachmentFilesDir: at('attachments', 'files'), attachmentRecordsDir: at('attachments', 'records'),
  };
}

// ---- JSON files ------------------------------------------------------------------------------------

/** Read a JSON file without deciding what its absence means. → { status: 'ok' | 'missing' | 'unreadable' | 'invalid', value, detail } */
export function readJsonFile(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { status: 'missing', value: null, detail: null };
    return { status: 'unreadable', value: null, detail: error.code ?? error.message };
  }
  try { return { status: 'ok', value: JSON.parse(text), detail: null }; } catch (error) {
    return { status: 'invalid', value: null, detail: error.message };
  }
}

/** Replace a JSON file in one step. The folder must exist: a missing folder is an error, not a reason to create it. */
export function writeJsonFile(file, value) {
  writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { rename: renameBusy });
}

/** rename that outlasts a file held for a moment by a scanner or by Explorer (Windows). */
export function renameBusy(from, to, attempts = 6) {
  for (let attempt = 1; ; attempt++) {
    try { renameSync(from, to); return; } catch (error) {
      if (attempt >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      sleep(40 * attempt);
    }
  }
}

/** Create one folder inside an existing one. Never creates the parent. */
export function makeDir(dir) {
  try { mkdirSync(dir); } catch (error) { if (error.code !== 'EEXIST') throw error; }
}

// ---- the lock of a data directory ------------------------------------------------------------------

/** The owner reported for diagnostics. A legacy or incomplete marker has no verified owner. */
export function lockOwner(lockDir) {
  const found = readLockOwner(lockDir);
  return found.state === 'held' ? { host: found.host, pid: found.pid, token: found.token } : null;
}

/** Keep the Editor-specific diagnostics and timeout around the shared ownership protocol. */
export function acquireLock(lockDir, { waitMs = LOCK_WAIT_MS, hooks = {} } = {}) {
  return acquireOwnedLock(lockDir, {
    waitMs, hooks,
    busy: () => describedError('conflict', 'the editor data directory is being opened by another process or its lock requires offline inspection', 'errors.home.opening'),
    rejectHeld: (owner, sameDomain) => {
      const remote = !sameDomain && owner.host;
      const details = { pid: owner.pid, host: owner.host };
      return describedError('conflict', `the editor data directory is in use by process ${owner.pid}${remote ? ` on ${owner.host}` : ''}`,
        remote ? 'errors.home.inUseOnHost' : 'errors.home.inUse', details, details);
    },
  });
}

// ---- recognising and creating a data directory -----------------------------------------------------

const guardValue = (rootId, layout) => ({ schema: GUARD_SCHEMA, purpose: GUARD_PURPOSE, targetLayout: layout, rootId });
const guardText = rootId => `${JSON.stringify(guardValue(rootId, INITIAL_LAYOUT), null, 2)}\n`;

function readGuard(file) {
  const read = readJsonFile(file);
  if (read.status !== 'ok') return { status: read.status, rootId: null };
  const value = read.value;
  if (value && typeof value === 'object' && value.schema === 1) return { status: 'legacy', rootId: null };
  const ours = value && typeof value === 'object' && value.schema === GUARD_SCHEMA && value.purpose === GUARD_PURPOSE
    && typeof value.rootId === 'string' && value.rootId;
  if (!ours) return { status: 'foreign', rootId: null };
  if ([INITIAL_LAYOUT, LAYOUT].includes(value.targetLayout))
    return { status: 'ok', rootId: value.rootId, layout: value.targetLayout, value };
  // Our guard, for a layout this program does not write: a later program was here, or the number is damaged.
  return { status: Number.isInteger(value.targetLayout) && value.targetLayout > LAYOUT ? 'newer' : 'foreign', rootId: value.rootId };
}

/**
 * What stands at `home`. Reads only; the answer decides whether anything may be written there.
 *
 *   new        no folder or an empty one
 *   ready      storage.json of a known layout (`guard`: 'ok', or 'missing' when the guard file is gone)
 *   bootstrap  our guard without storage.json and without projects: a creation that did not finish
 *   legacy     data of the editor 0.3.x: a catalog of schema 1 or its `chats` folder
 *   newer      storage.json of a later layout
 *   damaged    our data in a state that must not be repaired by guessing
 *   unknown    anything else: not ours to take
 */
export function classifyHome(home) {
  const paths = homePaths(home);
  const answer = (state, extra = {}) => ({ state, rootId: null, reason: null, guard: null, transient: false, ...extra });
  // The reason keeps its older English text for diagnostics and brings the descriptor a person reads.
  const why = (text, key, params = {}) => ({ reason: text, reasonI18n: describedText(text, key, params).i18n });
  let entries;
  try { entries = readdirSync(paths.home); } catch (error) {
    if (error.code === 'ENOENT') return answer('new');
    if (error.code === 'ENOTDIR') return answer('unknown', why('the path is a file, not a folder', 'errors.home.reason.file'));
    throw error;
  }
  if (!entries.length) return answer('new');
  const storage = readJsonFile(paths.storageFile);
  const guard = readGuard(paths.guardFile);
  if (storage.status === 'ok') {
    const value = storage.value;
    if (!value || typeof value !== 'object' || !Number.isInteger(value.schema) || typeof value.rootId !== 'string' || !value.rootId) {
      return answer('damaged', why('storage.json does not describe a data directory', 'errors.home.reason.notData'));
    }
    const layoutWhy = () => why(`storage.json has layout ${value.schema}; this program knows ${LAYOUT}`, 'errors.home.reason.layout', { layout: value.schema, known: LAYOUT });
    if (value.schema > LAYOUT) return answer('newer', { rootId: value.rootId, ...layoutWhy() });
    if (![INITIAL_LAYOUT, LAYOUT].includes(value.schema)) return answer('damaged', { rootId: value.rootId, ...layoutWhy() });
    const identity = { rootId: value.rootId, layout: value.schema };
    if (guard.status === 'missing') return answer('ready', { ...identity, guard: 'missing' });
    if (guard.status === 'ok' && guard.rootId === value.rootId && guard.layout <= value.schema)
      return answer('ready', { ...identity, guard: guard.layout === value.schema ? 'ok' : 'pending' });
    if (guard.status === 'legacy') return answer('damaged', { rootId: value.rootId, ...why('a catalog of the editor 0.3.x stands next to storage.json', 'errors.home.reason.legacyCatalog') });
    if (guard.status === 'newer') return answer('damaged', { rootId: value.rootId, ...why('catalog.json names a later layout than storage.json', 'errors.home.reason.laterGuard') });
    return answer('damaged', { rootId: value.rootId, ...why('catalog.json does not belong to this data directory', 'errors.home.reason.foreignGuard'), transient: guard.status !== 'foreign' && guard.status !== 'ok' });
  }
  if (storage.status !== 'missing') return answer('damaged', { ...why(`storage.json cannot be read: ${storage.detail}`, 'errors.home.reason.unreadable', { detail: storage.detail }), transient: true });
  if (guard.status === 'ok') {
    let published = [];
    try { published = readdirSync(paths.projectsDir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return published.length || guard.layout !== INITIAL_LAYOUT
      ? answer('damaged', { rootId: guard.rootId, ...why('storage.json is missing while projects exist', 'errors.home.reason.storageMissing') })
      : answer('bootstrap', { rootId: guard.rootId, guard: 'ok' });
  }
  // A creation by a later program that did not finish is not for this one to finish.
  if (guard.status === 'newer') return answer('newer', { rootId: guard.rootId, ...why('catalog.json names a later layout', 'errors.home.reason.later') });
  if (guard.status === 'legacy' || entries.includes('chats')) return answer('legacy', why('data of the editor 0.3.x', 'errors.home.reason.legacy'));
  // A guard that is being written right now by another process reads as empty or cut short for a moment.
  if (guard.status === 'invalid' || guard.status === 'unreadable') return answer('unknown', { ...why('catalog.json cannot be read', 'errors.home.reason.guardUnreadable'), transient: true });
  return answer('unknown', why('the folder holds something else', 'errors.home.reason.other'));
}

// i18n-exempt-begin: the Russian README of a data folder, written once by build() in the chosen language
const README = `# Agents Chat — данные редактора

Этот каталог принадлежит редактору Agents Chat. Программа лежит отдельно.

- \`projects/\` — проекты и их чаты. В папке проекта лежит \`project.json\`, в папке
  чата — \`chat.json\`, переписка агентов (\`conversation/\`), журналы и привязки
  сессий (\`sessions/\`), вложения владельца (\`attachments/\`).
- \`config/\` — настройки.
- \`state/\` — постоянные служебные данные окна и провайдеров.
- \`run/\` — замок и адрес работающей программы; имеет смысл только пока она работает.
- \`cache/\` — можно удалить при остановленном редакторе; программа создаст заново.
- \`logs/\` — журналы запуска; можно удалять.
- \`storage.json\` — версия раскладки. \`catalog.json\` — защита: не даёт редактору
  версии 0.3.x открыть этот каталог и завести в нём свои данные.

Имя папки проекта или чата — подпись; что это за папка, записано в описании
внутри неё. Папки с точкой в начале — служебные: \`.removed-…\` — чат или проект,
убранный из списка (файлы сохранены), \`.new-…\` — создание, которое не завершилось.

Для резервной копии нужны \`storage.json\`, \`catalog.json\`, \`config/\` и \`projects/\`.
Копируйте при остановленном редакторе. Журналы содержат рабочие тексты агентов.
`;
// i18n-exempt-end

const README_EN = `# Agents Chat — editor data

This folder belongs to the Agents Chat editor. The application is stored separately.

- \`projects/\` — projects and their chats. Each project has \`project.json\`;
  each chat has \`chat.json\`, agent messages (\`conversation/\`), journals and
  session bindings (\`sessions/\`), and owner attachments (\`attachments/\`).
- \`config/\` — settings.
- \`state/\` — persistent window and provider state.
- \`run/\` — the running application's lock and address; valid only while it runs.
- \`cache/\` — may be removed when the editor is stopped; it will be recreated.
- \`logs/\` — startup logs; may be removed.
- \`storage.json\` — layout version. \`catalog.json\` prevents editor version 0.3.x
  from opening this folder and creating incompatible data in it.

A project or chat folder name is its label; its descriptor identifies the entity.
Folders beginning with a dot are internal: \`.removed-…\` contains a project or chat
removed from the list (files are preserved); \`.new-…\` is an unfinished creation.

Back up \`storage.json\`, \`catalog.json\`, \`config/\` and \`projects/\` with the
editor stopped. Journals contain the agents' working text.
`;

function build(paths, rootId, { language, detect = detectLanguage }) {
  for (const dir of [paths.configDir, paths.projectsDir, paths.stateDir, paths.runDir, paths.cacheDir, paths.logsDir]) makeDir(dir);
  // Only what is absent is created: a file that is already there is not ours to replace.
  if (!existsSync(paths.settingsFile)) writeJsonFile(paths.settingsFile, { schema: 1, language: language ?? detect() });
  const readme = readLanguage(paths.home) === 'en' ? README_EN : README;
  try { writeFileSync(paths.readmeFile, readme, { flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  writeJsonFile(paths.storageFile, { schema: INITIAL_LAYOUT, rootId, createdAt: new Date().toISOString() });
}

function settleJournalLayout(paths, rootId, lock, minimumLayout, promote, write = writeJsonFile) {
  function checked() {
    if (lock?.path !== paths.lockDir || !lock?.token || lockOwner(paths.lockDir)?.token !== lock.token)
      throw editorError('conflict', 'errors.home.opening');
    for (const file of [paths.storageFile, paths.guardFile]) {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1))
        throw editorError('storage-unavailable', 'errors.home.damaged', { path: paths.home });
    }
    const found = classifyHome(paths.home);
    if (found.state !== 'ready' || found.rootId !== rootId || found.layout < minimumLayout)
      throw editorError('storage-unavailable', 'errors.home.damaged', { path: paths.home });
    return found;
  }
  function publish(save, confirmed) {
    let failure;
    try { save(); }
    catch (error) { failure = error; }
    if (!confirmed()) throw failure ?? editorError('storage-unavailable', 'errors.home.damaged', { path: paths.home });
  }
  const found = checked();
  const layout = promote ? LAYOUT : found.layout;
  if (found.layout < layout) {
    const value = readJsonFile(paths.storageFile).value;
    publish(() => write(paths.storageFile, { ...value, schema: layout }), () => checked().layout === layout);
  }
  if (checked().guard !== 'ok') {
    const guard = readGuard(paths.guardFile);
    const confirmed = () => {
      const published = checked();
      return published.guard === 'ok' && published.layout === layout;
    };
    if (guard.status === 'missing') {
      // Publish a flushed guard exclusively, including if a foreign file
      // appears between the last check and publication.
      const bytes = JSON.stringify(guardValue(rootId, layout), null, 2) + '\n';
      publish(() => writeAtomic(paths.guardFile, bytes, { rename(from, to) { linkSync(from, to); unlinkSync(from); } }), confirmed);
    } else {
      if (checked().guard !== 'pending' || guard.status !== 'ok' || guard.rootId !== rootId)
        throw editorError('storage-unavailable', 'errors.home.damaged', { path: paths.home });
      publish(() => write(paths.guardFile, { ...guard.value, targetLayout: layout }), confirmed);
    }
  }
  return layout;
}

/** Complete the recognized forward transition under the Manager's own lock. */
export function protectJournalLayout(paths, rootId, lock, minimumLayout, write) {
  return settleJournalLayout(paths, rootId, lock, minimumLayout, true, write);
}

/** Repair the guard under the same lock, preserving the layout in storage.json. */
export function repairJournalLayout(paths, rootId, lock, minimumLayout) {
  return settleJournalLayout(paths, rootId, lock, minimumLayout, false);
}

const REFUSAL = {
  legacy: 'errors.home.legacy',
  newer: 'errors.home.newer',
  damaged: 'errors.home.damaged',
  unknown: 'errors.home.unknown',
};

/**
 * Bring `home` to the state `ready`: create a new data directory, finish a creation that was cut short,
 * put back a guard file that has gone. The guard is the first thing written into an empty folder, by an
 * exclusive create: it is the claim, and of two processes that start together one makes it. Everything
 * else happens under the lock of the directory; storage.json is written last.
 * With `keep` the lock is returned held; otherwise it is released.
 */
function settle(paths, { keep, language, detect }) {
  if (language !== undefined && !['ru', 'en'].includes(language))
    throw editorError('invalid', 'settings.language.invalid');
  let lock = null;
  let created = false;
  try {
    for (let attempt = 0; ; attempt++) {
      const found = classifyHome(paths.home);
      if (found.state === 'new') {
        mkdirSync(paths.home, { recursive: true });
        try { writeFileSync(paths.guardFile, guardText(randomBytes(16).toString('hex')), { flag: 'wx' }); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }          // another process made the claim first
        continue;
      }
      if (found.state === 'ready' || found.state === 'bootstrap') {
        const mustOwn = keep || found.state === 'bootstrap' || found.guard !== 'ok';
        if (mustOwn && !lock) {
          makeDir(paths.runDir);
          try { lock = acquireLock(paths.lockDir); } catch (error) {
            // A ready directory in use by a running editor needs nothing from a caller that only prepares it.
            if (!keep && found.state === 'ready' && error.code === 'conflict') return { home: paths.home, rootId: found.rootId, created };
            throw error;
          }
          continue;                                                          // look again, now as the owner
        }
        if (found.state === 'bootstrap') { build(paths, found.rootId, { language, detect }); created = true; continue; }
        if (found.guard !== 'ok') {
          repairJournalLayout(paths, found.rootId, lock, found.layout);
          continue;
        }
        const result = { home: paths.home, rootId: found.rootId, created };
        if (keep) return { ...result, layout: found.layout, lock };
        lock?.release();
        return result;
      }
      if (found.transient && attempt < 40) { sleep(25); continue; }
      // The reason of the refusal is an own nested text: the path and its reason are read in the language of the reader.
      const where = found.reason ? programText('errors.home.pathReason', { path: paths.home, reason: found.reason }, { reason: found.reasonI18n }) : null;
      const refusal = programText(REFUSAL[found.state], { path: where?.text ?? paths.home }, where ? { path: where.i18n } : undefined);
      throw new EditorError('home', refusal.text, { state: found.state, reason: found.reason, home: paths.home }, refusal.i18n);
    }
  } catch (error) {
    lock?.release();
    throw error;
  }
}

/** Prepare a data directory before anything else is written into it. → { home, rootId, created }. Throws EditorError('home'). */
export function prepareHome(home, { language, detect } = {}) { return settle(homePaths(home), { keep: false, language, detect }); }

/** The same, keeping the lock of the directory: for the one manager that will work in it. → { home, rootId, created, lock }. */
export function occupyHome(home, { language, detect } = {}) { return settle(homePaths(home), { keep: true, language, detect }); }

// ---- names of project and chat folders -------------------------------------------------------------

const KEPT = /^[\p{L}\p{N}\p{M} \-_.(),+=@#№]$/u;
const UNSEEN = /\p{Default_Ignorable_Code_Point}/u;
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;
export const REMOVED = /^\.removed-((?:chat|p)-[0-9a-f]{16})(?:-(.+))?$/u;

function cut(text, max) {
  let out = '';
  for (const ch of text) { if (out.length + ch.length > max) break; out += ch; }
  return out.replace(/[. ]+$/u, '');
}

/**
 * Folder name made of a title: the owner's words, in NFC, safe on Windows and in a shell command.
 * Letters, digits, combining marks, the space and `- _ . ( ) , + = @ # №` stay; anything else becomes a
 * hyphen. Quotes, `$ % & ; ! ^` and brackets are left out as well: they break a command when an agent
 * requotes a path. May be empty: the caller then names the folder by the id.
 */
export function folderName(title, max = NAME_MAX) {
  let name = '';
  for (const ch of String(title ?? '').normalize('NFC')) {
    if (/\p{Zs}/u.test(ch)) name += ' ';
    else name += KEPT.test(ch) && !UNSEEN.test(ch) ? ch : '-';
  }
  name = name.replace(/-{2,}/gu, '-').replace(/ {2,}/gu, ' ').replace(/^[. -]+/u, '');
  name = cut(name, max).replace(/[. -]+$/u, '');
  if (DEVICE.test(name)) name = cut(`_${name}`, max).replace(/[. -]+$/u, '');
  return name;
}

const nameKey = name => name.normalize('NFC').toLowerCase();

/**
 * What a folder is called once it is taken out of the list: `.removed-<id>-<name>`, with as much of the
 * name as `room` leaves, down to `.removed-<id>` alone. The full name is kept inside the folder, see
 * `noteRemoved`: it is what `freeName` goes by, not the shortened one.
 */
export function removedName(id, folder, room = Infinity) {
  const base = `.removed-${id}`;
  const kept = room - base.length - 1 > 0 ? cut(folder, room - base.length - 1).replace(/[. -]+$/u, '') : '';
  return kept ? `${base}-${kept}` : base;
}

/** Write into a folder that is about to be removed what it is called now. Read back by `freeName`. */
export function noteRemoved(dir, metadata = {}) {
  writeJsonFile(path.join(dir, REMOVED_NOTE), { ...metadata, schema: 1, folder: path.basename(dir), removedAt: new Date().toISOString() });
}

/** Take the note back when the removal did not happen. */
export function forgetRemoved(dir) { rmSync(path.join(dir, REMOVED_NOTE), { force: true }); }

/**
 * A free folder name for `title` inside `parent`. A name is taken when a folder with it exists — in any
 * letter case and normal form — or when a removed neighbour had it: a command that remembers the old path
 * must not reach a new chat. A taken name gets the tail of the id.
 * `room` is how many units the name may have at most here; see `projectRoom` and `chatRoom`.
 */
export function freeName(parent, title, id, room = NAME_MAX) {
  const max = Math.min(NAME_MAX, room);
  const taken = new Set();
  for (const entry of readdirSync(parent)) {
    taken.add(nameKey(entry));
    const removed = REMOVED.exec(entry);
    if (!removed) continue;
    const note = readJsonFile(path.join(parent, entry, REMOVED_NOTE));
    const was = note.status === 'ok' && typeof note.value?.folder === 'string' ? note.value.folder : removed[2];
    if (was) taken.add(nameKey(was));
  }
  const tail = id.slice(-6);
  const base = folderName(title, max);
  const candidates = [base, base && `${folderName(title, max - tail.length - 1)} ${tail}`, cut(id, max)];
  for (const name of candidates) if (name && !taken.has(nameKey(name))) return name;
  throw describedError('conflict', `no free folder name for "${title}" in ${parent}`, 'errors.folder.noFreeName', { title, parent });
}

// ---- how long a path may get ---------------------------------------------------------------------
//
// On Windows Git refuses paths beyond 260 characters, so every path the layout answers for stays within
// PATH_BUDGET — while the chat is in the list, after it is removed, and after its project is removed too:
//
//   <home>/projects/<project>/chats/<chat>/<at most CHAT_TAIL>
//
// A removed folder is called `.removed-<id>-<name>`, which is longer than the name. So a name is given
// only as much room as leaves that form its place: the project folder is counted at no less than
// MIN_PROJECT, the chat folder at no less than MIN_CHAT, and a removed folder keeps of its name what the
// same room allows. Elsewhere there is no such budget: only NAME_MAX limits a name.

const pathBudget = () => (process.platform === 'win32' ? PATH_BUDGET : Infinity);
const tooDeep = (key, parent, room) => editorError('invalid', key, { path: parent }, { parent, room });

/** The longest path below a chat folder that a writer of the editor may make: CHAT_TAIL on Windows, no limit elsewhere. */
export const chatTail = () => (process.platform === 'win32' ? CHAT_TAIL : Infinity);

/** Room for the name of a project folder in `projectsDir`: below it a chat with the shortest name and its tail must still fit. */
export function projectRoom(projectsDir, budget = pathBudget()) {
  const room = budget - CHAT_TAIL - CHATS_LEVEL - MIN_CHAT - (projectsDir.length + 1);
  if (room < MIN_PROJECT) throw tooDeep('errors.home.tooDeepProject', projectsDir, room);
  return room;
}

/** Room for the name of a chat folder in the project at `projectDir`, the project folder counted at no less than MIN_PROJECT. */
export function chatRoom(projectDir, budget = pathBudget()) {
  const project = Math.max(path.basename(projectDir).length, MIN_PROJECT);
  const room = budget - CHAT_TAIL - (path.dirname(projectDir).length + 1 + project + CHATS_LEVEL);
  if (room < MIN_CHAT) throw tooDeep('errors.home.tooDeepChat', projectDir, room);
  return room;
}

/** Room for the name a chat folder of this project gets when it is removed: the same as for a new one, and never below MIN_CHAT. */
export function removedChatRoom(projectDir, budget = pathBudget()) {
  try { return chatRoom(projectDir, budget); } catch { return MIN_CHAT; }
}

/** Room for the name a project folder gets when it is removed: every chat folder inside, as it is called now, must still fit below it. */
export function removedProjectRoom(projectDir, budget = pathBudget()) {
  let longest = MIN_CHAT;
  try { for (const entry of readdirSync(projectPaths(projectDir).chatsDir)) longest = Math.max(longest, entry.length); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return Math.max(MIN_PROJECT, budget - CHAT_TAIL - CHATS_LEVEL - longest - (path.dirname(projectDir).length + 1));
}

/** The same place on disk? Compared as written, after path.resolve; without letter case on Windows. Links are not followed. */
export function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const left = path.resolve(a), right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}
