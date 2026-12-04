// Editor data on disk, in the places named by layout.mjs. Every fact has one home:
//
//   config/settings.json                          settings of this installation
//   projects/<project>/project.json               a project: id, name, source folders
//   projects/<project>/chats/<chat>/chat.json     a chat: id (shared with its Git store), name, team
//   .../sessions/bindings.json                    sessions of the provider tools, by participant
//   .../sessions/journal/<agent>.ndjson           what was sent to an agent and what it answered
//
// There is no catalog file. `storage.catalog` is a view put together from the descriptors when the data
// directory is opened; a change is written by the call that names what changed. Nothing here creates a
// project or a chat except the calls named `create…`: a folder that has gone is reported, never made anew.
// The data directory is outside the package and holds no credentials.
import { existsSync, readFileSync, appendFileSync, readdirSync, openSync, closeSync, rmSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { EditorError, LAYOUT, homePaths, projectPaths, chatPaths, occupyHome, readJsonFile, writeJsonFile, renameBusy, makeDir,
  freeName, projectRoom, chatRoom, removedChatRoom, removedProjectRoom, removedName, noteRemoved, forgetRemoved } from './layout.mjs';

export { EditorError };
export const SCHEMA = 1;                              // of the catalog view handed to the manager and the window
const DESCRIPTOR = 1;                                 // schema of project.json, chat.json, bindings.json, settings.json
const PROJECT_ID = /^p-[0-9a-f]{16}$/, CHAT_ID = /^chat-[0-9a-f]{16}$/;
const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;         // the participant id rule of the chat
const CONVERSATION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const now = () => new Date().toISOString();
const fail = (code, message, details) => { throw new EditorError(code, message, details); };
const clone = value => (value === null || value === undefined ? value : JSON.parse(JSON.stringify(value)));
const byAge = (a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const newId = prefix => `${prefix}-${randomBytes(4).toString('hex')}`;
const longId = prefix => `${prefix}-${randomBytes(8).toString('hex')}`;

/**
 * Append-only journal of one agent. Every stored event gets the next `seq`; a reader names the last
 * `seq` it has and receives what came after. A line torn by a crash is skipped on reading.
 * The journal never creates a folder: `before`, when given, runs ahead of every record and is where the
 * owner of the file checks that its place is still there.
 */
export class Journal {
  /** `cache`: how many of the latest events stay in memory; older ones are read from the file when asked for. */
  constructor(file, { cache = 2000, before = null } = {}) {
    this.file = file;
    this.cache = cache;
    this.before = before;
    const { events, torn } = this.load();
    this.last = events.length ? events[events.length - 1].seq : 0;
    this.events = events.slice(-cache);
    // A torn last line has no newline: the next record must not be glued to it.
    this.needsNewline = torn;
  }

  load() {
    let text = '';
    try { text = readFileSync(this.file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const events = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { events.push(JSON.parse(line)); } catch { /* torn line */ }
    }
    return { events, torn: text.length > 0 && !text.endsWith('\n') };
  }

  /** `at`: when the event happened, if that is not now — a record kept in memory while the folder was out of reach. */
  append(type, data, at = new Date().toISOString()) {
    this.before?.();
    const event = { seq: this.last + 1, at, type, data };
    appendFileSync(this.file, `${this.needsNewline ? '\n' : ''}${JSON.stringify(event)}\n`);
    this.needsNewline = false;
    this.last = event.seq;
    this.events.push(event);
    if (this.events.length > this.cache * 2) this.events = this.events.slice(-this.cache);
    return event;
  }

  /** Events after `after`, at most `limit`; with `tail`, the last `tail` events instead. */
  read({ after = 0, limit = 500, tail = null } = {}) {
    const first = this.events.length ? this.events[0].seq : this.last + 1;
    if (tail !== null) {
      const count = Math.max(0, Math.floor(tail));
      const source = count <= this.events.length || first === 1 ? this.events : this.load().events;
      return { events: count ? source.slice(-count) : [], last: this.last };
    }
    const source = after + 1 >= first ? this.events : this.load().events;
    return { events: source.filter(e => e.seq > after).slice(0, limit), last: this.last };
  }
}

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim().length > 0;

/** Why a descriptor cannot be used, or null. A later schema is said apart from damage. */
function descriptorProblem(read, kind) {
  if (read.status === 'missing') return { kind: 'damaged-descriptor', missingDescriptor: true, detail: `${kind}.json is missing` };
  if (read.status !== 'ok') return { kind: 'damaged-descriptor', detail: `${kind}.json cannot be read: ${read.detail}` };
  const value = read.value;
  if (!isRecord(value) || !Number.isInteger(value.schema)) return { kind: 'damaged-descriptor', detail: `${kind}.json is not a ${kind} description` };
  if (value.schema > DESCRIPTOR) return { kind: 'unknown-schema', detail: `${kind}.json has schema ${value.schema}; this program knows ${DESCRIPTOR}` };
  // Exactly the schema this program writes: a number below it is damage, not an earlier format to guess at.
  if (value.schema !== DESCRIPTOR) return { kind: 'damaged-descriptor', detail: `${kind}.json has schema ${value.schema}; this program knows ${DESCRIPTOR}` };
  if (!(kind === 'project' ? PROJECT_ID : CHAT_ID).test(value.id ?? '') || !isText(value.name) || !isText(value.createdAt)) {
    return { kind: 'damaged-descriptor', detail: `${kind}.json lacks a valid id, name or creation time` };
  }
  if (kind === 'project' && (!Array.isArray(value.paths) || value.paths.some(p => typeof p !== 'string'))) {
    return { kind: 'damaged-descriptor', detail: 'project.json has no list of folders' };
  }
  if (kind === 'project' && value.kind !== undefined && value.kind !== 'control')
    return { kind: 'damaged-descriptor', detail: 'project.json: unknown project kind' };
  if (kind === 'chat') {
    if (value.control !== undefined && (!isRecord(value.control) || !AGENT_ID.test(value.control.source ?? '') || !AGENT_ID.test(value.control.agentId ?? '')))
      return { kind: 'damaged-descriptor', detail: 'chat.json: invalid control binding' };
    const place = value.conversation;
    if (!isRecord(place) || place.kind !== 'managed' || !CONVERSATION.test(place.path ?? '')) {
      return { kind: 'damaged-descriptor', detail: 'chat.json names a conversation root this program does not support' };
    }
    const team = teamProblem(value.agents);
    if (team) return { kind: 'damaged-descriptor', detail: `chat.json: ${team}` };
    if (value.teamRevision !== undefined && (!Number.isSafeInteger(value.teamRevision) || value.teamRevision < 0))
      return { kind: 'damaged-descriptor', detail: 'chat.json: invalid teamRevision' };
  }
  return null;
}

function teamProblem(agents) {
  if (!Array.isArray(agents)) return 'the team is not a list';
  const seen = new Set();
  for (const agent of agents) {
    if (!isRecord(agent) || !AGENT_ID.test(agent.id ?? '')) return 'a participant has no valid id';
    if (seen.has(agent.id)) return `the participant id is used twice: ${agent.id}`;
    if (!isText(agent.generation)) return `participant ${agent.id} has no generation`;
    if (agent.paths != null && (!Array.isArray(agent.paths) || !agent.paths.length || agent.paths.some(p => !isText(p) || !path.isAbsolute(p))))
      return `participant ${agent.id} needs a nonempty list of absolute folder paths or null`;
    seen.add(agent.id);
  }
  return null;
}

/**
 * What the view shows for a stored session record. A record that is there but is not a record is not an
 * absent one: the participant gets a marker that calls for an explicit recovery, in the form the manager
 * uses for a lost bindings file, and the damaged value stays in the file until a record replaces it.
 */
const DAMAGED_RECORD = 'Запись привязки сессии повреждена. Нужно явное восстановление.';
function sessionOf(records, agentId) {
  if (!records?.has(agentId)) return null;
  const record = records.get(agentId);
  return isRecord(record) ? clone(record) : { recoveryRequired: true, reason: DAMAGED_RECORD };
}

// What is written into a descriptor: everything the manager keeps on the object, except what is derived
// when the data directory is opened or belongs to another file.
const persistAgent = ({ session, ...agent }) => clone(agent);
const persistProject = ({ dir, ...project }) => ({ schema: DESCRIPTOR, ...clone(project) });
const persistChat = ({ dir, store, projectId, bindings, agents, ...chat }) => ({ schema: DESCRIPTOR, ...clone(chat), agents: agents.map(persistAgent) });

export class Storage {
  constructor(home) {
    this.paths = homePaths(home);
    this.home = this.paths.home;
    this.catalog = null;
    this.problems = [];
    this.rootId = null;
    this.lock = null;
    this.settingsDamaged = false;
    this.journals = new Map();             // `${chatId}/${agentId}` -> Journal
    this.records = new Map();              // chatId -> every stored binding by participant id, also of participants no longer in the team
    this.holds = new Map();                // chatId -> open file descriptor
  }

  /**
   * Take the data directory for this manager and read what it holds. A new directory is created; a
   * directory of an earlier or a later program, a damaged or a foreign one is refused with
   * EditorError('home') and left untouched. Of managers that start at the same moment exactly one gets
   * the directory; the others are refused with EditorError('conflict') naming the owner.
   */
  open() {
    const taken = occupyHome(this.home);
    this.lock = taken.lock;
    this.rootId = taken.rootId;
    try { this.scan(); } catch (error) { this.close(); throw error; }
    return this;
  }

  /** Release what this manager holds. A lock taken over by someone else is left alone. */
  close() {
    for (const chatId of [...this.holds.keys()]) this.releaseChat(chatId);
    this.lock?.release();
    this.lock = null;
  }

  // ---- reading the data directory -------------------------------------------------------------------

  /**
   * Put the catalog view together from the descriptors. Git is not started and source folders of
   * projects are not looked into. What cannot be used is listed in `problems` and left on disk as it is:
   * a damaged descriptor, a later schema, two folders with one id, a creation that did not finish.
   */
  scan() {
    const problems = [];
    const projects = [], chats = [];
    this.records.clear();
    this.journals.clear();
    const settings = readJsonFile(this.paths.settingsFile);
    const settingsUsable = settings.status === 'ok' && isRecord(settings.value) && settings.value.schema === DESCRIPTOR;
    // A file that cannot be used, or was written under another schema, is never replaced by ours.
    this.settingsDamaged = !settingsUsable && settings.status !== 'missing';
    if (this.settingsDamaged) {
      problems.push({ kind: 'damaged-settings', path: this.paths.settingsFile, ids: [],
        detail: settings.status !== 'ok' ? `settings.json cannot be read: ${settings.detail}`
          : isRecord(settings.value) && Number.isInteger(settings.value.schema) ? `settings.json has schema ${settings.value.schema}; this program knows ${DESCRIPTOR}`
            : 'settings.json is not a settings description' });
    }
    const { schema: _schema, ...kept } = settingsUsable ? settings.value : {};

    for (const projectEntry of listFolders(this.paths.projectsDir)) {
      const projectDir = path.join(this.paths.projectsDir, projectEntry);
      if (projectEntry.startsWith('.')) {
        if (projectEntry.startsWith('.new-')) problems.push({ kind: 'interrupted-create', path: projectDir, detail: 'a project that was being created', ids: [] });
        continue;
      }
      const at = projectPaths(projectDir);
      const read = readJsonFile(at.file);
      const wrong = descriptorProblem(read, 'project');
      if (wrong) { problems.push({ ...wrong, path: projectDir, ids: [] }); continue; }
      const { schema: _s, ...fields } = read.value;
      projects.push({ ...fields, updatedAt: fields.updatedAt ?? fields.createdAt, dir: projectDir });
      for (const chatEntry of listFolders(at.chatsDir)) {
        const chatDir = path.join(at.chatsDir, chatEntry);
        if (chatEntry.startsWith('.')) {
          if (chatEntry.startsWith('.new-')) problems.push({ kind: 'interrupted-create', path: chatDir, detail: 'a chat that was being created', ids: [] });
          continue;
        }
        const chatRead = readJsonFile(chatPaths(chatDir).file);
        const chatWrong = descriptorProblem(chatRead, 'chat');
        if (chatWrong) { problems.push({ ...chatWrong, path: chatDir, ids: [] }); continue; }
        const { schema: _c, ...chatFields } = chatRead.value;
        chats.push({ ...chatFields, updatedAt: chatFields.updatedAt ?? chatFields.createdAt, projectId: fields.id, dir: chatDir });
      }
    }

    // Two folders with one id: neither is used and neither gets a new id. The owner decides which is the copy.
    const once = (list, what) => {
      const groups = new Map();
      for (const item of list) groups.set(item.id, [...(groups.get(item.id) ?? []), item]);
      for (const [id, group] of groups) {
        if (group.length > 1) problems.push({ kind: 'duplicate-id', path: group[0].dir, detail: `${what} ${id} is found in ${group.length} folders: ${group.map(g => g.dir).join(', ')}`, ids: [id] });
      }
      return list.filter(item => groups.get(item.id).length === 1);
    };
    const keptProjects = once(projects, 'project');
    const live = new Set(keptProjects.map(p => p.id));
    const keptChats = once(chats, 'chat').filter(chat => live.has(chat.projectId));

    for (const chat of keptChats) {
      const at = chatPaths(chat.dir, chat.conversation.path);
      chat.store = at.conversationDir;
      const bindings = readJsonFile(at.bindingsFile);
      const value = bindings.value;
      const usable = bindings.status === 'ok' && isRecord(value) && value.schema === DESCRIPTOR && value.chatId === chat.id && isRecord(value.agents);
      // A file that has gone or cannot be used is not an empty one: no session is started anew on that ground.
      chat.bindings = usable ? 'ok' : bindings.status === 'missing' ? 'missing' : 'damaged';
      if (!usable) {
        problems.push({ kind: 'damaged-bindings', path: at.bindingsFile, ids: [chat.id],
          detail: bindings.status === 'missing' ? 'bindings.json is missing' : bindings.status !== 'ok' ? `bindings.json cannot be read: ${bindings.detail}`
            : value?.chatId !== chat.id ? 'bindings.json belongs to another chat' : 'bindings.json is not a bindings description' });
      }
      // Every entry is kept as it was read, also one that is not a record: saving must not drop it silently.
      const records = new Map(usable ? Object.entries(value.agents) : []);
      this.records.set(chat.id, records);
      for (const agent of chat.agents) {
        if (records.has(agent.id) && !isRecord(records.get(agent.id))) {
          problems.push({ kind: 'damaged-bindings', path: at.bindingsFile, ids: [chat.id], detail: `the record of participant ${agent.id} in bindings.json is not a record` });
        }
      }
      // The record is attached by participant id whatever its generation: whether it may be continued is the manager's question.
      chat.agents = chat.agents.map(agent => ({ ...agent, session: sessionOf(records, agent.id) }));
    }

    this.problems = problems;
    this.catalog = { schema: SCHEMA, settings: kept, projects: keptProjects.sort(byAge), chats: keptChats.sort(byAge) };
    return this.catalog;
  }

  // ---- lookups --------------------------------------------------------------------------------------

  #project(id) { return this.catalog.projects.find(p => p.id === id) ?? fail('not-found', `no such project: ${id}`); }
  #chat(id) { return this.catalog.chats.find(c => c.id === id) ?? fail('not-found', `no such chat: ${id}`); }
  #at(chat) { return chatPaths(chat.dir, chat.conversation.path); }

  chatDir(chatId) { return this.#chat(chatId).dir; }
  /** Root of the agents-chat data of this chat: `store.git`, `.local` and the launchers live here. */
  chatStore(chatId) { return this.#chat(chatId).store; }
  journalFile(chatId, agentId) { return this.#at(this.#chat(chatId)).journalFile(participant(agentId)); }
  /** Folders of the owner's attachments of this chat. Asking creates nothing: see `ensureChatDir`. */
  attachmentDirs(chatId) { const at = this.#at(this.#chat(chatId)); return { files: at.attachmentFilesDir, records: at.attachmentRecordsDir }; }
  providerDir(providerId) { return this.paths.providerDir(providerId); }

  // ---- settings -------------------------------------------------------------------------------------

  saveSettings() {
    if (this.settingsDamaged) fail('invalid', `settings.json cannot be read and is not replaced; repair or remove it: ${this.paths.settingsFile}`);
    this.#guardHome();
    if (!existsSync(this.paths.configDir)) fail('storage-unavailable', `the config folder is missing: ${this.paths.configDir}`, { kind: 'missing', definite: true });
    writeJsonFile(this.paths.settingsFile, { schema: DESCRIPTOR, ...clone(this.catalog.settings) });
  }

  // ---- is this still the place we know? -------------------------------------------------------------
  //
  // One look at a descriptor. → null when it is there and carries the expected id, else
  // { ok: false, kind, definite, detail }:
  //
  //   missing     the folder or the descriptor is not there
  //   replaced    the descriptor was read and carries another id
  //   unreadable  busy, access denied, not JSON, a schema this program does not know: nothing follows from one look

  #look(file, expected, what, dir = path.dirname(file)) {
    const read = readJsonFile(file);
    const name = path.basename(file);
    if (read.status === 'missing') return { ok: false, kind: 'missing', definite: true, detail: existsSync(dir) ? `${name} of ${what} is missing` : `the folder of ${what} is missing` };
    if (read.status !== 'ok') return { ok: false, kind: 'unreadable', definite: false, detail: `${name} of ${what} cannot be read: ${read.detail}` };
    const value = read.value;
    const id = isRecord(value) ? (name === 'storage.json' ? value.rootId : value.id) : null;
    if (typeof id !== 'string' || !Number.isInteger(value.schema)) return { ok: false, kind: 'unreadable', definite: false, detail: `${name} of ${what} is not a description` };
    if (id !== expected) return { ok: false, kind: 'replaced', definite: true, detail: `the folder of ${what} holds another one: ${id}` };
    const known = name === 'storage.json' ? LAYOUT : DESCRIPTOR;
    // Exactly the schema this program writes; next to any other nothing is written.
    if (value.schema !== known) return { ok: false, kind: 'unreadable', definite: false, detail: `${name} of ${what} has schema ${value.schema}; this program knows ${known}` };
    return null;
  }

  #lookHome() { return this.#look(this.paths.storageFile, this.rootId, 'the data directory', this.paths.home); }
  #lookProject(project) { return this.#lookHome() ?? this.#look(projectPaths(project.dir).file, project.id, `project ${project.id}`); }
  checkHome() { return this.#lookHome() ?? { ok: true }; }
  checkProject(projectId) { return this.#lookProject(this.#project(projectId)) ?? { ok: true }; }
  /** The data directory, the project and the chat descriptor: is the chat folder ours? The message store is asked apart. */
  #lookChat(chat) {
    const project = this.catalog.projects.find(p => p.id === chat.projectId);
    if (!project) return { ok: false, kind: 'missing', definite: true, detail: `project ${chat.projectId} of the chat is not in the list` };
    return this.#lookProject(project) ?? this.#look(this.#at(chat).file, chat.id, `chat ${chat.id}`);
  }

  #guardHome() {
    const found = this.#lookHome();
    if (found) fail('storage-unavailable', `the data directory is unavailable: ${found.detail}`, { kind: found.kind, definite: found.definite, detail: found.detail });
  }

  #guardProject(project) {
    const found = this.#lookProject(project);
    if (found) fail('storage-unavailable', `the folder of project ${project.id} is unavailable: ${found.detail}`, { projectId: project.id, kind: found.kind, definite: found.definite, detail: found.detail });
  }

  // ---- projects -------------------------------------------------------------------------------------

  /**
   * Create a project: its id, its folder and project.json. The folder is put together under a service
   * name and appears under its readable name in one step. → the project of the catalog view.
   */
  createProject({ name, paths = [] } = {}, { kind } = {}) {
    if (!isText(name)) fail('invalid', 'the project name is required');
    if (!Array.isArray(paths) || paths.some(p => typeof p !== 'string')) fail('invalid', 'the project folders must be a list of paths');
    const parent = this.paths.projectsDir;
    this.#guardHome();
    if (!existsSync(parent)) fail('storage-unavailable', `the projects folder is missing: ${parent}`, { kind: 'missing', definite: true });
    const room = projectRoom(parent);
    const id = longId('p');
    const at = now();
    const descriptor = { schema: DESCRIPTOR, id, name: name.trim(), paths: [...paths], ...(kind ? { kind } : {}), createdAt: at, updatedAt: at };
    const stage = path.join(parent, `.new-${id}`);
    mkdirSync(stage);
    let dir;
    try {
      makeDir(projectPaths(stage).chatsDir);
      writeJsonFile(projectPaths(stage).file, descriptor);
      dir = path.join(parent, freeName(parent, descriptor.name, id, room));
      renameBusy(stage, dir);
    } catch (error) {
      rmSync(stage, { recursive: true, force: true });     // made by this very call and never shown to anyone
      throw error;
    }
    const { schema: _s, ...fields } = descriptor;
    const project = { ...fields, dir };
    this.catalog.projects.push(project);
    return project;
  }

  /** Write project.json from the catalog view. The folder must be there and be this project's. */
  saveProject(projectId) {
    const project = this.#project(projectId);
    this.#guardProject(project);
    if (!isText(project.name) || !Array.isArray(project.paths)) fail('invalid', 'a project needs a name and a list of folders');
    writeJsonFile(projectPaths(project.dir).file, persistProject(project));
  }

  /**
   * Take a project out of the list. Its folder stays on disk under `.removed-<id>-<name>`; the name is not
   * given to a new project. Refused while the list holds chats of the project.
   * → { path, retained }: where the folder is now. A folder that has gone or holds another project is not
   * ours to rename: only the list entry goes, and the answer is { path: null, retained: false }.
   */
  removeProject(projectId) {
    const project = this.#project(projectId);
    if (this.catalog.chats.some(chat => chat.projectId === projectId)) fail('conflict', 'the project still has chats');
    const kept = this.#retire(project, this.#lookProject(project), { projectId }, () => removedProjectRoom(project.dir));
    this.catalog.projects = this.catalog.projects.filter(p => p.id !== projectId);
    return kept;
  }

  /**
   * Rename a folder of ours to its `.removed-…` name, or leave alone what is not ours. Nothing is concluded
   * from a look that failed. The new name keeps as much of the old one as the path budget leaves; the old
   * name in full is written into the folder first, and that is what keeps it from being given again.
   */
  #retire(item, found, details, room) {
    if (found?.kind === 'unreadable') fail('storage-unavailable', `the folder cannot be checked, so nothing is removed: ${found.detail}`, { ...details, kind: found.kind, definite: false, detail: found.detail });
    if (found) return { path: null, retained: false };
    const hidden = path.join(path.dirname(item.dir), removedName(item.id, path.basename(item.dir), room()));
    noteRemoved(item.dir);
    try { renameBusy(item.dir, hidden); } catch (error) { forgetRemoved(item.dir); throw error; }
    return { path: hidden, retained: true };
  }

  // ---- chats ----------------------------------------------------------------------------------------

  /**
   * Create a chat with its message store. `createStore(root, chatId)` makes the Git store with this very
   * id inside the given folder (normally ChatLink.create: Git then runs in the helper process).
   *
   * The chat is put together in `chats/.new-<id>` and appears under its readable name by one rename, after
   * the store and chat.json are complete. A failure removes what this call has made; a crash leaves the
   * service folder, which the next opening reports and does not touch.
   */
  async createChat({ projectId, name, agents, creationOperation } = {}, { createStore, control } = {}) {
    const project = this.#project(projectId);
    if (!isText(name)) fail('invalid', 'the chat name is required');
    const team = teamProblem(agents);
    if (team) fail('invalid', team);
    if (typeof createStore !== 'function') fail('invalid', 'createStore is required to create a chat');
    this.#guardProject(project);
    const parent = projectPaths(project.dir).chatsDir;
    makeDir(parent);
    const room = chatRoom(project.dir);
    const id = longId('chat');
    const stage = chatPaths(path.join(parent, `.new-${id}`));
    mkdirSync(stage.dir);
    let dir;
    const at = now();
    const descriptor = { schema: DESCRIPTOR, id, name: name.trim(), conversation: { kind: 'managed', path: 'conversation' },
      agents: agents.map(persistAgent), ...(control ? { control: clone(control) } : {}),
      ...(creationOperation ? { creationOperation: clone(creationOperation) } : {}), createdAt: at, updatedAt: at };
    try {
      writeJsonFile(stage.operationFile, { schema: DESCRIPTOR, kind: 'create-chat', chatId: id, pid: process.pid, startedAt: at });
      makeDir(stage.conversationDir);
      await createStore(stage.conversationDir, id);
      if (!existsSync(stage.storeHead)) fail('invalid', 'createStore did not make a message store');
      makeDir(stage.sessionsDir);
      makeDir(stage.journalDir);
      writeJsonFile(stage.bindingsFile, { schema: DESCRIPTOR, chatId: id, agents: {} });
      writeJsonFile(stage.file, descriptor);
      this.#guardProject(project);                         // creating the store took time: is the project still in its place?
      dir = path.join(parent, freeName(parent, descriptor.name, id, room));
      renameBusy(stage.dir, dir);
    } catch (error) {
      rmSync(stage.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });   // made by this very call, never published
      throw error;
    }
    rmSync(chatPaths(dir).operationFile, { force: true });
    const { schema: _s, ...fields } = descriptor;
    const chat = { ...fields, agents: fields.agents.map(agent => ({ ...agent, session: null })), projectId, dir,
      store: chatPaths(dir, fields.conversation.path).conversationDir, bindings: 'ok' };
    this.records.set(id, new Map());
    this.catalog.chats.push(chat);
    return chat;
  }

  /** Write chat.json from the catalog view: the name and the team, without sessions. */
  saveChat(chatId) {
    const chat = this.#chat(chatId);
    this.guardChat(chatId);
    if (!isText(chat.name)) fail('invalid', 'the chat name is required');
    const team = teamProblem(chat.agents);
    if (team) fail('invalid', team);
    writeJsonFile(this.#at(chat).file, persistChat(chat));
  }

  /**
   * Write the sessions of the participants. A participant with a session in the view gets its record
   * replaced; every other stored record stays as it is — of a participant whose session is null in the
   * view and of one that is no longer in the team. Nothing is ever removed from the file.
   * After the file was lost or damaged it is written only with `recover: true`: the explicit decision of
   * the owner to go on without the earlier records.
   */
  saveBindings(chatId, { recover = false } = {}) {
    const chat = this.#chat(chatId);
    this.guardChat(chatId);
    if (chat.bindings !== 'ok' && !recover) {
      fail('conflict', `bindings.json of chat ${chatId} is ${chat.bindings}; sessions are not started anew without an explicit recovery`, { chatId, bindings: chat.bindings });
    }
    const records = new Map(this.records.get(chatId) ?? []);      // a copy: what is remembered changes only after the file is written
    for (const agent of chat.agents) {
      if (agent.session === null || agent.session === undefined) continue;
      if (!isRecord(agent.session)) fail('invalid', `the session of participant ${agent.id} is not a record`);
      records.set(agent.id, clone(agent.session));
    }
    this.ensureChatDir(chatId, 'sessions');
    writeJsonFile(this.#at(chat).bindingsFile, { schema: DESCRIPTOR, chatId, agents: Object.fromEntries(records) });
    this.records.set(chatId, records);
    chat.bindings = 'ok';
  }

  /**
   * The stored record of a participant, also of one that is not in the team now. A copy; null when there is
   * none; the recovery marker when the stored value is not a record.
   */
  bindingOf(chatId, agentId) {
    this.#chat(chatId);
    return sessionOf(this.records.get(chatId), agentId);
  }

  /**
   * Take a chat out of the list. Everything stays on disk under `.removed-<id>-<name>`: messages, journals,
   * attachments. The name is not given to a new chat of the project: a command that remembers the old
   * path must not reach another chat. Refused while the chat is held by running sessions.
   * → { path, retained }: where the folder is now. A folder that has gone or is not this chat's any more is
   * not ours to rename: only the list entry goes, and the answer is { path: null, retained: false }.
   */
  removeChat(chatId) {
    const chat = this.#chat(chatId);
    if (this.holds.has(chatId)) fail('conflict', 'stop the chat before removing it');
    // A chat whose message store has gone is still ours: it is the descriptors that say whose folder this is.
    const project = this.catalog.projects.find(p => p.id === chat.projectId);
    const kept = this.#retire(chat, this.#lookChat(chat), { chatId }, () => removedChatRoom(project.dir));
    for (const key of [...this.journals.keys()]) if (key.startsWith(`${chatId}/`)) this.journals.delete(key);
    this.records.delete(chatId);
    this.catalog.chats = this.catalog.chats.filter(c => c.id !== chatId);
    return kept;
  }

  // ---- is the chat folder still the one we know? ----------------------------------------------------

  /**
   * One look at where a chat stands: the data directory (storage.json and its root id), the project
   * (project.json and its id), the chat (chat.json and its id), and that the message store is there.
   * A chat id that survived is not enough when the project or the data directory around it was replaced.
   * → { ok: true } or { ok: false, kind, definite, detail }.
   *
   *   missing     a folder, a descriptor or the message store is not there
   *   replaced    a descriptor was read and carries another id
   *   unreadable  busy, access denied, not JSON, a later schema: nothing can be concluded from one look
   *
   * `definite` is true for the first two. Looking again and deciding what to do is the caller's part.
   */
  checkChat(chatId) {
    const chat = this.#chat(chatId);
    const found = this.#lookChat(chat);
    if (found) return found;
    // Without Git: an agent that keeps working must not write its journal for minutes next to a store that is gone.
    if (!existsSync(this.#at(chat).storeHead)) return { ok: false, kind: 'missing', definite: true, detail: 'the message store is missing' };
    return { ok: true };
  }

  /** The same look, as a refusal: EditorError('storage-unavailable') with { chatId, kind, definite, detail }. */
  guardChat(chatId) {
    const found = this.checkChat(chatId);
    if (!found.ok) fail('storage-unavailable', `the folder of chat ${chatId} is unavailable: ${found.detail}`, { chatId, kind: found.kind, definite: found.definite, detail: found.detail });
  }

  /**
   * A folder inside the folder of the chat, made level by level when absent. The chat folder itself is
   * checked first and is never made. → the absolute path.
   */
  ensureChatDir(chatId, ...segments) {
    this.guardChat(chatId);
    let dir = this.#chat(chatId).dir;
    for (const part of segments) {
      if (typeof part !== 'string' || !part || part === '.' || part === '..' || /[\\/]/.test(part)) fail('invalid', `not a folder name inside a chat: ${part}`);
      dir = path.join(dir, part);
      makeDir(dir);
    }
    return dir;
  }

  /**
   * Keep a file of the chat folder open while its sessions run. On Windows the folder then cannot be
   * renamed from under the running program. Elsewhere this changes nothing: there `guardChat` is the check.
   */
  holdChat(chatId) {
    if (this.holds.has(chatId)) return;
    this.ensureChatDir(chatId, 'sessions');
    this.holds.set(chatId, openSync(this.#at(this.#chat(chatId)).holdFile, 'w'));
  }

  /** Let the folder go. Never fails: stopping a chat must not depend on tidying up. */
  releaseChat(chatId) {
    const fd = this.holds.get(chatId);
    if (fd === undefined) return;
    this.holds.delete(chatId);
    try { closeSync(fd); } catch { /* closed already */ }
    try {
      const chat = this.catalog?.chats.find(c => c.id === chatId);
      // The file is removed only from a folder that is still this chat's: what stands at the path now may be someone else's.
      if (chat && !this.#lookChat(chat)) rmSync(this.#at(chat).holdFile, { force: true });
    } catch { /* the file stays; it harms nothing */ }
  }

  // ---- journals -------------------------------------------------------------------------------------

  /** Journal of one participant. Every record first checks the chat folder and never makes it anew. */
  journal(chatId, agentId) {
    const key = `${chatId}/${agentId}`;
    if (!this.journals.has(key)) {
      const at = this.#at(this.#chat(chatId));
      const file = at.journalFile(participant(agentId));
      this.journals.set(key, new Journal(file, { before: () => {
        if (existsSync(at.journalDir)) this.guardChat(chatId);
        else this.ensureChatDir(chatId, 'sessions', 'journal');
      } }));
    }
    return this.journals.get(key);
  }

  hasJournal(chatId, agentId) { return this.journals.has(`${chatId}/${agentId}`) || existsSync(this.journalFile(chatId, agentId)); }
}

function participant(agentId) {
  if (!AGENT_ID.test(agentId ?? '')) fail('invalid', `not a participant id: ${agentId}`);
  return agentId;
}

/** Names of the folders inside `dir`, sorted. A folder that is not there holds none. */
function listFolders(dir) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
  return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
}
