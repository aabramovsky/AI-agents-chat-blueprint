// Where the editor keeps its data, and how a data directory is recognised, created and taken.
// Every path below the data directory is built here; no other module joins them by hand.
// The agreed layout is described in dev-history/021 central_storage_agreed_plan.md.
//
//   <home>/storage.json            layout version and the id of this data directory; written last
//   <home>/catalog.json            only a guard: the editor of 0.3.x refuses to open a catalog of schema 2
//   <home>/config/settings.json
//   <home>/projects/<project>/project.json
//   <home>/projects/<project>/chats/<chat>/chat.json, conversation/, sessions/, attachments/
//   <home>/state/  run/  cache/  logs/
//
// A folder name is a label. What a folder is, its descriptor inside says.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, rmdirSync, readdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const LAYOUT = 1;                  // schema of storage.json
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
  constructor(code, message, details = undefined) { super(message); this.code = code; this.details = details; }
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
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  try { renameBusy(temporary, file); } catch (error) { rmSync(temporary, { force: true }); throw error; }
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

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// The lock is a folder, and who holds it is said by the name of the one file inside:
//
//   <lockDir>/owner.<host>.<pid>.<token>
//
// A new lock is put together aside and appears by one rename, with its owner already inside: there is no
// moment when the folder exists without an owner. A lock whose owner process is gone is taken over by
// renaming that very file to the name of the new owner. The folder stays where it is the whole time, so no
// third process can make a lock of its own in a gap; and the file of another, live owner has another name,
// so a contender that read the dead owner a moment too early can neither carry the live lock away nor take
// it: its rename finds no such file.
const OWNER = /^owner\.([A-Za-z0-9-]{1,64})\.(\d{1,10})\.([0-9a-f]{16})$/;
const hostKey = () => os.hostname().replace(/[^A-Za-z0-9-]/g, '-').slice(0, 64) || 'host';

/** Who holds the lock folder. → { state: 'absent' } | { state: 'empty' } | { state: 'held', name, host, pid, token } | { state: 'unclear' } */
function readOwner(lockDir) {
  let names;
  try { names = readdirSync(lockDir); } catch (error) {
    if (error.code === 'ENOENT') return { state: 'absent' };
    throw error;
  }
  // A lock appears with its owner inside, so an empty folder is never a lock being made: it is what a
  // release left behind when the folder could not be removed at once.
  if (!names.length) return { state: 'empty' };
  const owners = names.map(name => OWNER.exec(name)).filter(Boolean);
  // A folder whose owner cannot be told is not ours to judge.
  if (owners.length !== 1) return { state: 'unclear' };
  const [name, host, pid, token] = owners[0];
  return { state: 'held', name, host, pid: Number(pid), token };
}

/** The owner of a lock folder as { host, pid, token }, or null when nobody holds it or it cannot be told. */
export function lockOwner(lockDir) {
  const found = readOwner(lockDir);
  return found.state === 'held' ? { host: found.host, pid: found.pid, token: found.token } : null;
}

/**
 * Take a lock folder. Of any number of processes that start at the same moment exactly one gets it, also
 * inside one process. A lock whose owner process is gone is taken over; a live owner is named in the
 * refusal; an owner on another machine cannot be checked and is never taken over; a lock folder whose
 * owner cannot be told is waited for and never removed. → { token, release() }; `release` removes the lock
 * only while it is still this owner's, and once it has moved its lock away it touches the lock path no
 * more. The parent folder must exist.
 * For tests that put another contender at an exact moment: `hooks.beforeTakeover(owner)` runs between
 * reading a dead owner and taking its lock over; `hooks.afterRelease(leftover)` runs when the lock has been
 * moved away and before the leftover is removed.
 */
export function acquireLock(lockDir, { waitMs = LOCK_WAIT_MS, hooks = {} } = {}) {
  const token = randomBytes(8).toString('hex');
  const mine = `owner.${hostKey()}.${process.pid}.${token}`;
  const note = JSON.stringify({ pid: process.pid, host: os.hostname(), token, startedAt: new Date().toISOString() });
  const started = Date.now();
  const held = {
    token,
    release() {
      if (!existsSync(path.join(lockDir, mine))) return;           // taken over by someone else, or released already
      const gone = `${lockDir}.${token}.gone`;
      let moved = false;
      try { renameBusy(lockDir, gone); moved = true; } catch { /* something holds a file inside for the moment: see below */ }
      if (moved) {
        // From this moment the lock path is no longer ours: another manager may hold a lock of its own there
        // already. Whatever fails in tidying up, only our own leftover stays; the lock path is not touched.
        try { hooks.afterRelease?.(gone); rmSync(gone, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* the leftover stays */ }
        return;
      }
      // The folder could not be moved in one step. Our owner file goes, and the folder only if that left it
      // empty: a file of another owner is never removed. An empty folder that stays is removed by the next taker.
      try { rmSync(path.join(lockDir, mine), { force: true }); rmdirSync(lockDir); } catch { /* see above */ }
    },
  };
  for (;;) {
    const found = readOwner(lockDir);
    if (found.state === 'absent') {
      const aside = `${lockDir}.${token}.new`;
      mkdirSync(aside);
      writeFileSync(path.join(aside, mine), note);
      try { renameSync(aside, lockDir); return held; } catch (error) {
        rmSync(aside, { recursive: true, force: true });
        // Another contender published its lock first: look at it. Anything else is a real failure.
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      }
    } else if (found.state === 'empty') {
      // Removed only if still empty: a folder that got an owner meanwhile is left as it is.
      try { rmdirSync(lockDir); continue; } catch { /* not empty any more, or busy: look again after a moment */ }
    } else if (found.state === 'held') {
      if (found.host !== hostKey() || processAlive(found.pid)) {
        throw new EditorError('conflict', `the editor data directory is in use by process ${found.pid}${found.host === hostKey() ? '' : ` on ${found.host}`}`,
          { pid: found.pid, host: found.host });
      }
      hooks.beforeTakeover?.(found);
      try {
        renameSync(path.join(lockDir, found.name), path.join(lockDir, mine));
        try { writeFileSync(path.join(lockDir, mine), note); } catch { /* the name says who holds it; the note is for a reader */ }
        return held;
      } catch (error) {
        // ENOENT: another contender took the dead owner's lock first. The rest: the file is busy for a moment.
        if (!['ENOENT', 'EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      }
    }
    if (Date.now() - started > waitMs) throw new EditorError('conflict', 'the editor data directory is being opened by another process');
    sleep(20);
  }
}

// ---- recognising and creating a data directory -----------------------------------------------------

const guardText = rootId => `${JSON.stringify({ schema: GUARD_SCHEMA, purpose: GUARD_PURPOSE, targetLayout: LAYOUT, rootId }, null, 2)}\n`;

function readGuard(file) {
  const read = readJsonFile(file);
  if (read.status !== 'ok') return { status: read.status, rootId: null };
  const value = read.value;
  if (value && typeof value === 'object' && value.schema === 1) return { status: 'legacy', rootId: null };
  const ours = value && typeof value === 'object' && value.schema === GUARD_SCHEMA && value.purpose === GUARD_PURPOSE
    && typeof value.rootId === 'string' && value.rootId;
  if (!ours) return { status: 'foreign', rootId: null };
  if (value.targetLayout === LAYOUT) return { status: 'ok', rootId: value.rootId };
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
  let entries;
  try { entries = readdirSync(paths.home); } catch (error) {
    if (error.code === 'ENOENT') return answer('new');
    if (error.code === 'ENOTDIR') return answer('unknown', { reason: 'the path is a file, not a folder' });
    throw error;
  }
  if (!entries.length) return answer('new');
  const storage = readJsonFile(paths.storageFile);
  const guard = readGuard(paths.guardFile);
  if (storage.status === 'ok') {
    const value = storage.value;
    if (!value || typeof value !== 'object' || !Number.isInteger(value.schema) || typeof value.rootId !== 'string' || !value.rootId) {
      return answer('damaged', { reason: 'storage.json does not describe a data directory' });
    }
    if (value.schema > LAYOUT) return answer('newer', { rootId: value.rootId, reason: `storage.json has layout ${value.schema}; this program knows ${LAYOUT}` });
    // Only the layout this program writes is opened: a number below it is damage, never an earlier format to guess at.
    if (value.schema !== LAYOUT) return answer('damaged', { rootId: value.rootId, reason: `storage.json has layout ${value.schema}; this program knows ${LAYOUT}` });
    if (guard.status === 'missing') return answer('ready', { rootId: value.rootId, guard: 'missing' });
    if (guard.status === 'ok' && guard.rootId === value.rootId) return answer('ready', { rootId: value.rootId, guard: 'ok' });
    if (guard.status === 'legacy') return answer('damaged', { rootId: value.rootId, reason: 'a catalog of the editor 0.3.x stands next to storage.json' });
    if (guard.status === 'newer') return answer('damaged', { rootId: value.rootId, reason: 'catalog.json names a later layout than storage.json' });
    return answer('damaged', { rootId: value.rootId, reason: 'catalog.json does not belong to this data directory', transient: guard.status !== 'foreign' && guard.status !== 'ok' });
  }
  if (storage.status !== 'missing') return answer('damaged', { reason: `storage.json cannot be read: ${storage.detail}`, transient: true });
  if (guard.status === 'ok') {
    let published = [];
    try { published = readdirSync(paths.projectsDir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return published.length
      ? answer('damaged', { rootId: guard.rootId, reason: 'storage.json is missing while projects exist' })
      : answer('bootstrap', { rootId: guard.rootId, guard: 'ok' });
  }
  // A creation by a later program that did not finish is not for this one to finish.
  if (guard.status === 'newer') return answer('newer', { rootId: guard.rootId, reason: 'catalog.json names a later layout' });
  if (guard.status === 'legacy' || entries.includes('chats')) return answer('legacy', { reason: 'data of the editor 0.3.x' });
  // A guard that is being written right now by another process reads as empty or cut short for a moment.
  if (guard.status === 'invalid' || guard.status === 'unreadable') return answer('unknown', { reason: 'catalog.json cannot be read', transient: true });
  return answer('unknown', { reason: 'the folder holds something else' });
}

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

function build(paths, rootId) {
  for (const dir of [paths.configDir, paths.projectsDir, paths.stateDir, paths.runDir, paths.cacheDir, paths.logsDir]) makeDir(dir);
  // Only what is absent is created: a file that is already there is not ours to replace.
  try { writeFileSync(paths.readmeFile, README, { flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!existsSync(paths.settingsFile)) writeJsonFile(paths.settingsFile, { schema: 1 });
  writeJsonFile(paths.storageFile, { schema: LAYOUT, rootId, createdAt: new Date().toISOString() });
}

const REFUSAL = {
  legacy: 'В каталоге данных лежат данные редактора версии 0.3.x. Эта версия их не открывает и не преобразует. Уберите их или укажите другой каталог данных',
  newer: 'Каталог данных создан более новой версией программы',
  damaged: 'Каталог данных повреждён; программа ничего в нём не меняет',
  unknown: 'Каталог не пуст и не является каталогом данных редактора; программа ничего в нём не меняет',
};

/**
 * Bring `home` to the state `ready`: create a new data directory, finish a creation that was cut short,
 * put back a guard file that has gone. The guard is the first thing written into an empty folder, by an
 * exclusive create: it is the claim, and of two processes that start together one makes it. Everything
 * else happens under the lock of the directory; storage.json is written last.
 * With `keep` the lock is returned held; otherwise it is released.
 */
function settle(paths, { keep }) {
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
        const mustOwn = keep || found.state === 'bootstrap' || found.guard === 'missing';
        if (mustOwn && !lock) {
          makeDir(paths.runDir);
          try { lock = acquireLock(paths.lockDir); } catch (error) {
            // A ready directory in use by a running editor needs nothing from a caller that only prepares it.
            if (!keep && found.state === 'ready' && error.code === 'conflict') return { home: paths.home, rootId: found.rootId, created };
            throw error;
          }
          continue;                                                          // look again, now as the owner
        }
        if (found.state === 'bootstrap') { build(paths, found.rootId); created = true; continue; }
        if (found.guard === 'missing') {
          try { writeFileSync(paths.guardFile, guardText(found.rootId), { flag: 'wx' }); }
          catch (error) { if (error.code !== 'EEXIST') throw error; }        // it appeared meanwhile: the next look checks it
          continue;
        }
        const result = { home: paths.home, rootId: found.rootId, created };
        if (keep) return { ...result, lock };
        lock?.release();
        return result;
      }
      if (found.transient && attempt < 40) { sleep(25); continue; }
      throw new EditorError('home', `${REFUSAL[found.state]}: ${paths.home}${found.reason ? ` (${found.reason})` : ''}`,
        { state: found.state, reason: found.reason, home: paths.home });
    }
  } catch (error) {
    lock?.release();
    throw error;
  }
}

/** Prepare a data directory before anything else is written into it. → { home, rootId, created }. Throws EditorError('home'). */
export function prepareHome(home) { return settle(homePaths(home), { keep: false }); }

/** The same, keeping the lock of the directory: for the one manager that will work in it. → { home, rootId, created, lock }. */
export function occupyHome(home) { return settle(homePaths(home), { keep: true }); }

// ---- names of project and chat folders -------------------------------------------------------------

const KEPT = /^[\p{L}\p{N}\p{M} \-_.(),+=@#№]$/u;
const UNSEEN = /\p{Default_Ignorable_Code_Point}/u;
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;
const REMOVED = /^\.removed-((?:chat|p)-[0-9a-f]{16})(?:-(.+))?$/u;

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
export function noteRemoved(dir) {
  writeJsonFile(path.join(dir, REMOVED_NOTE), { schema: 1, folder: path.basename(dir), removedAt: new Date().toISOString() });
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
  throw new EditorError('conflict', `no free folder name for "${title}" in ${parent}`);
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
const tooDeep = (what, parent, room) => new EditorError('invalid',
  `Путь к каталогу данных слишком длинный: для папки ${what} не остаётся места. Выберите каталог данных с более коротким путём: ${parent}`, { parent, room });

/** The longest path below a chat folder that a writer of the editor may make: CHAT_TAIL on Windows, no limit elsewhere. */
export const chatTail = () => (process.platform === 'win32' ? CHAT_TAIL : Infinity);

/** Room for the name of a project folder in `projectsDir`: below it a chat with the shortest name and its tail must still fit. */
export function projectRoom(projectsDir, budget = pathBudget()) {
  const room = budget - CHAT_TAIL - CHATS_LEVEL - MIN_CHAT - (projectsDir.length + 1);
  if (room < MIN_PROJECT) throw tooDeep('проекта', projectsDir, room);
  return room;
}

/** Room for the name of a chat folder in the project at `projectDir`, the project folder counted at no less than MIN_PROJECT. */
export function chatRoom(projectDir, budget = pathBudget()) {
  const project = Math.max(path.basename(projectDir).length, MIN_PROJECT);
  const room = budget - CHAT_TAIL - (path.dirname(projectDir).length + 1 + project + CHATS_LEVEL);
  if (room < MIN_CHAT) throw tooDeep('чата', projectDir, room);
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
