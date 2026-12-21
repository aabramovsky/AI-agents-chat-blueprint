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
import { existsSync, readFileSync, readdirSync, openSync, closeSync, rmSync, mkdirSync, lstatSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { conversationFiles } from '../core/conversation-files.mjs';
import path from 'node:path';
import { editorError, EditorError, programField, programText, LAYOUT, homePaths, projectPaths, chatPaths, classifyHome, occupyHome, protectJournalLayout, repairJournalLayout, readJsonFile, writeJsonFile, renameBusy, makeDir,
  freeName, projectRoom, chatRoom, removedChatRoom, removedProjectRoom, removedName, noteRemoved, forgetRemoved } from './layout.mjs';

import { normalizeSidebar } from './ui/sidebar.js';
import { Journal } from './journal.mjs';
import { journalPaths } from './journal-parts.mjs';
export { Journal };

export { EditorError };
export const SCHEMA = 1;                              // of the catalog view handed to the manager and the window
const DESCRIPTOR = 1;                                 // schema of project.json, chat.json, bindings.json, settings.json
const PROJECT_ID = /^p-[0-9a-f]{16}$/, CHAT_ID = /^chat-[0-9a-f]{16}$/;
const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;         // the participant id rule of the chat
const CONVERSATION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const now = () => new Date().toISOString();
const fail = (code, message, details) => { throw new EditorError(code, message, details); };
/** An older English text of this program and its catalog descriptor; an own nested reason goes in `labels`. */
const described = (text, key, params = {}, labels = undefined) => ({ text, i18n: programText(key, params, labels).i18n });
const failWith = (code, why, details) => { throw new EditorError(code, why.text, details, why.i18n); };
/** A reason kept as `detail`, its descriptor next to it. */
const detailOf = why => ({ detail: why.text, detailI18n: why.i18n });
const clone = value => (value === null || value === undefined ? value : JSON.parse(JSON.stringify(value)));
const byAge = (a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const newId = prefix => `${prefix}-${randomBytes(4).toString('hex')}`;
const longId = prefix => `${prefix}-${randomBytes(8).toString('hex')}`;

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim().length > 0;

/** Why a descriptor cannot be used, or null. A later schema is said apart from damage. */
export function descriptorProblem(read, kind) {
  const file = `${kind}.json`, schema = value => described(`${kind}.json has schema ${value.schema}; this program knows ${DESCRIPTOR}`,
    'errors.storage.descriptor.schema', { file, schema: value.schema, known: DESCRIPTOR });
  if (read.status === 'missing') return { kind: 'damaged-descriptor', missingDescriptor: true, ...detailOf(described(`${kind}.json is missing`, 'errors.storage.descriptor.missing', { file })) };
  if (read.status !== 'ok') return { kind: 'damaged-descriptor', ...detailOf(described(`${kind}.json cannot be read: ${read.detail}`, 'errors.storage.descriptor.unreadable', { file, detail: read.detail })) };
  const value = read.value;
  if (!isRecord(value) || !Number.isInteger(value.schema)) return { kind: 'damaged-descriptor', ...detailOf(described(`${kind}.json is not a ${kind} description`,
    kind === 'project' ? 'errors.storage.descriptor.projectNotDescription' : 'errors.storage.descriptor.chatNotDescription')) };
  if (value.schema > DESCRIPTOR) return { kind: 'unknown-schema', ...detailOf(schema(value)) };
  // Exactly the schema this program writes: a number below it is damage, not an earlier format to guess at.
  if (value.schema !== DESCRIPTOR) return { kind: 'damaged-descriptor', ...detailOf(schema(value)) };
  if (!(kind === 'project' ? PROJECT_ID : CHAT_ID).test(value.id ?? '') || !isText(value.name) || !isText(value.createdAt)) {
    return { kind: 'damaged-descriptor', ...detailOf(described(`${kind}.json lacks a valid id, name or creation time`, 'errors.storage.descriptor.identity', { file })) };
  }
  if (kind === 'project' && (!Array.isArray(value.paths) || value.paths.some(p => typeof p !== 'string'))) {
    return { kind: 'damaged-descriptor', ...detailOf(described('project.json has no list of folders', 'errors.storage.descriptor.noFolders')) };
  }
  if (kind === 'project' && value.kind !== undefined && value.kind !== 'control')
    return { kind: 'damaged-descriptor', ...detailOf(described('project.json: unknown project kind', 'errors.storage.descriptor.projectKind')) };
  if (kind === 'chat') {
    if (value.control !== undefined && (!isRecord(value.control) || !AGENT_ID.test(value.control.source ?? '') || !AGENT_ID.test(value.control.agentId ?? '')))
      return { kind: 'damaged-descriptor', ...detailOf(described('chat.json: invalid control binding', 'errors.storage.descriptor.control')) };
    const place = value.conversation;
    if (!isRecord(place) || place.kind !== 'managed' || !CONVERSATION.test(place.path ?? '')) {
      return { kind: 'damaged-descriptor', ...detailOf(described('chat.json names a conversation root this program does not support', 'errors.storage.descriptor.conversation')) };
    }
    const team = teamProblem(value.agents);
    if (team) return { kind: 'damaged-descriptor', ...detailOf(described(`chat.json: ${team.text}`, 'errors.storage.descriptor.team', { detail: team.text }, { detail: team.i18n })) };
    if (value.teamRevision !== undefined && (!Number.isSafeInteger(value.teamRevision) || value.teamRevision < 0))
      return { kind: 'damaged-descriptor', ...detailOf(described('chat.json: invalid teamRevision', 'errors.storage.descriptor.teamRevision')) };
  }
  return null;
}

/** Why a team cannot be stored, as { text, i18n }, or null. */
function teamProblem(agents) {
  if (!Array.isArray(agents)) return described('the team is not a list', 'errors.storage.team.notList');
  const seen = new Set();
  for (const agent of agents) {
    if (!isRecord(agent) || !AGENT_ID.test(agent.id ?? '')) return described('a participant has no valid id', 'errors.storage.team.noId');
    if (seen.has(agent.id)) return described(`the participant id is used twice: ${agent.id}`, 'errors.storage.team.twice', { id: agent.id });
    if (!isText(agent.generation)) return described(`participant ${agent.id} has no generation`, 'errors.storage.team.noGeneration', { id: agent.id });
    if (agent.paths != null && (!Array.isArray(agent.paths) || !agent.paths.length || agent.paths.some(p => !isText(p) || !path.isAbsolute(p))))
      return described(`participant ${agent.id} needs a nonempty list of absolute folder paths or null`, 'errors.storage.team.paths', { id: agent.id });
    seen.add(agent.id);
  }
  return null;
}

/**
 * What the view shows for a stored session record. A record that is there but is not a record is not an
 * absent one: the participant gets a marker that calls for an explicit recovery, in the form the manager
 * uses for a lost bindings file, and the damaged value stays in the file until a record replaces it.
 */
const DAMAGED_RECORD = () => programField('reason', 'errors.session.recordDamaged');
function sessionOf(records, agentId) {
  if (!records?.has(agentId)) return null;
  const record = records.get(agentId);
  return isRecord(record) ? clone(record) : { recoveryRequired: true, ...DAMAGED_RECORD() };
}

// What is written into a descriptor: everything the manager keeps on the object, except what is derived
// when the data directory is opened or belongs to another file.
const persistAgent = ({ session, ...agent }) => clone(agent);
const persistProject = ({ dir, ...project }) => ({ schema: DESCRIPTOR, ...clone(project) });
export const persistChat = ({ dir, store, projectId, bindings, agents, ...chat }) => ({ schema: DESCRIPTOR, ...clone(chat), agents: agents.map(persistAgent) });

export class Storage {
  constructor(home, { language, journalOptions } = {}) {
    this.paths = homePaths(home);
    this.initialLanguage = language;
    this.journalOptions = journalOptions;
    this.home = this.paths.home;
    this.catalog = null;
    this.problems = [];
    this.rootId = null;
    this.lock = null;
    this.settingsDamaged = false;
    this.sidebarUnknown = false;
    this.soundsUnconfirmed = false;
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
    const taken = occupyHome(this.home, { language: this.initialLanguage });
    this.lock = taken.lock;
    this.rootId = taken.rootId;
    this.layout = taken.layout;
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
        ...detailOf(settings.status !== 'ok' ? described(`settings.json cannot be read: ${settings.detail}`, 'errors.storage.descriptor.unreadable', { file: 'settings.json', detail: settings.detail })
          : isRecord(settings.value) && Number.isInteger(settings.value.schema)
            ? described(`settings.json has schema ${settings.value.schema}; this program knows ${DESCRIPTOR}`, 'errors.storage.descriptor.schema', { file: 'settings.json', schema: settings.value.schema, known: DESCRIPTOR })
            : described('settings.json is not a settings description', 'errors.storage.descriptor.settingsNotDescription')) });
    }
    const { schema: _schema, ...kept } = settingsUsable ? settings.value : {};

    for (const projectEntry of listFolders(this.paths.projectsDir)) {
      const projectDir = path.join(this.paths.projectsDir, projectEntry);
      if (projectEntry.startsWith('.')) {
        if (projectEntry.startsWith('.new-')) problems.push({ kind: 'interrupted-create', path: projectDir, ...detailOf(described('a project that was being created', 'errors.storage.scan.projectCreating')), ids: [] });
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
          if (chatEntry.startsWith('.new-')) problems.push({ kind: 'interrupted-create', path: chatDir, ...detailOf(described('a chat that was being created', 'errors.storage.scan.chatCreating')), ids: [] });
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
        if (group.length > 1) {
          const params = { id, count: group.length, folders: group.map(g => g.dir).join(', ') };
          problems.push({ kind: 'duplicate-id', path: group[0].dir, ids: [id], ...detailOf(described(`${what} ${id} is found in ${group.length} folders: ${params.folders}`,
            what === 'project' ? 'errors.storage.scan.projectTwice' : 'errors.storage.scan.chatTwice', params)) });
        }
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
          ...detailOf(bindings.status === 'missing' ? described('bindings.json is missing', 'errors.storage.descriptor.missing', { file: 'bindings.json' })
            : bindings.status !== 'ok' ? described(`bindings.json cannot be read: ${bindings.detail}`, 'errors.storage.descriptor.unreadable', { file: 'bindings.json', detail: bindings.detail })
            : value?.chatId !== chat.id ? described('bindings.json belongs to another chat', 'errors.storage.scan.bindingsOtherChat')
            : described('bindings.json is not a bindings description', 'errors.storage.scan.bindingsNotDescription')) });
      }
      // Every entry is kept as it was read, also one that is not a record: saving must not drop it silently.
      const records = new Map(usable ? Object.entries(value.agents) : []);
      this.records.set(chat.id, records);
      for (const agent of chat.agents) {
        if (records.has(agent.id) && !isRecord(records.get(agent.id))) {
          problems.push({ kind: 'damaged-bindings', path: at.bindingsFile, ids: [chat.id],
            ...detailOf(described(`the record of participant ${agent.id} in bindings.json is not a record`, 'errors.storage.scan.recordNotRecord', { id: agent.id })) });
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

  #project(id) { return this.catalog.projects.find(p => p.id === id) ?? failWith('not-found', described(`no such project: ${id}`, 'errors.lookup.noProject', { id })); }
  #chat(id) { return this.catalog.chats.find(c => c.id === id) ?? failWith('not-found', described(`no such chat: ${id}`, 'errors.lookup.noChat', { id })); }
  #at(chat) { return chatPaths(chat.dir, chat.conversation.path); }

  chatDir(chatId) { return this.#chat(chatId).dir; }
  /** Stable root of the conversation and its launchers. */
  chatStore(chatId) { return this.#chat(chatId).store; }
  journalFile(chatId, agentId) { return this.#at(this.#chat(chatId)).journalFile(participant(agentId)); }
  /** Folders of the owner's attachments of this chat. Asking creates nothing: see `ensureChatDir`. */
  attachmentDirs(chatId) { const at = this.#at(this.#chat(chatId)); return { files: at.attachmentFilesDir, records: at.attachmentRecordsDir }; }
  providerDir(providerId) { return this.paths.providerDir(providerId); }

  // ---- settings -------------------------------------------------------------------------------------

  #guardSettings() {
    if (this.settingsDamaged) failWith('invalid', described(`settings.json cannot be read and is not replaced; repair or remove it: ${this.paths.settingsFile}`,
      'errors.storage.settingsDamaged', { path: this.paths.settingsFile }));
    this.#guardHome();
    if (!existsSync(this.paths.configDir)) failWith('storage-unavailable', described(`the config folder is missing: ${this.paths.configDir}`, 'errors.storage.configMissing', { path: this.paths.configDir }),
      { kind: 'missing', definite: true });
  }

  reconcileSidebar() {
    this.#guardSettings();
    const found = readJsonFile(this.paths.settingsFile);
    if (found.status !== 'ok' || !isRecord(found.value) || found.value.schema !== DESCRIPTOR)
      failWith('storage-unavailable', described('The saved sidebar setting could not be confirmed.', 'settings.sidebar.unconfirmed'),
        { sidebarStatus: 'unknown' });
    const previous = normalizeSidebar(this.catalog.settings.sidebar);
    const { sidebar, projectOrder } = found.value;
    const orderChanged = JSON.stringify(this.catalog.settings.projectOrder) !== JSON.stringify(projectOrder);
    if (projectOrder === undefined) delete this.catalog.settings.projectOrder;
    else this.catalog.settings.projectOrder = projectOrder;
    if (sidebar === undefined) delete this.catalog.settings.sidebar;
    else this.catalog.settings.sidebar = sidebar;
    const actual = normalizeSidebar(sidebar);
    // Resolving an already exposed unknown also changes what other windows can observe.
    const changed = this.sidebarUnknown || actual.width !== previous.width || actual.collapsed !== previous.collapsed;
    this.sidebarUnknown = false;
    if (changed || orderChanged) this.onSidebarChanged?.(orderChanged);
  }

  reconcilePublishedSounds() {
    this.soundsUnconfirmed = true;
    const found = readJsonFile(this.paths.settingsFile);
    // The rename succeeded. Keep the published value if even the read back
    // fails, rather than writing the old value back on a later settings edit.
    if (found.status !== 'ok' || !isRecord(found.value) || found.value.schema !== DESCRIPTOR) return;
    if (found.value.sounds === undefined) delete this.catalog.settings.sounds;
    else this.catalog.settings.sounds = found.value.sounds;
  }

  saveSettings() {
    if (this.sidebarUnknown) this.reconcileSidebar();
    else this.#guardSettings();
    writeJsonFile(this.paths.settingsFile, { schema: DESCRIPTOR, ...clone(this.catalog.settings) });
    // Every successful settings write also confirms the current sound fields.
    this.soundsUnconfirmed = false;
  }

  // ---- is this still the place we know? -------------------------------------------------------------
  //
  // One look at a descriptor. → null when it is there and carries the expected id, else
  // { ok: false, kind, definite, detail }:
  //
  //   missing     the folder or the descriptor is not there
  //   replaced    the descriptor was read and carries another id
  //   unreadable  busy, access denied, not JSON, a schema this program does not know: nothing follows from one look

  #look(file, expected, subject, dir = path.dirname(file)) {
    const read = readJsonFile(file);
    const name = path.basename(file), what = subject.text;
    const said = (text, key, params = {}) => detailOf(described(text, key, { file: name, what, ...params }, { what: subject.i18n }));
    if (read.status === 'missing') return { ok: false, kind: 'missing', definite: true, ...(existsSync(dir) ? said(`${name} of ${what} is missing`, 'errors.storage.look.fileMissing')
      : said(`the folder of ${what} is missing`, 'errors.storage.look.folderMissing')) };
    if (read.status !== 'ok') return { ok: false, kind: 'unreadable', definite: false, ...said(`${name} of ${what} cannot be read: ${read.detail}`, 'errors.storage.look.unreadable', { detail: read.detail }) };
    const value = read.value;
    const id = isRecord(value) ? (name === 'storage.json' ? value.rootId : value.id) : null;
    if (typeof id !== 'string' || !Number.isInteger(value.schema)) return { ok: false, kind: 'unreadable', definite: false, ...said(`${name} of ${what} is not a description`, 'errors.storage.look.notDescription') };
    if (id !== expected) return { ok: false, kind: 'replaced', definite: true, ...said(`the folder of ${what} holds another one: ${id}`, 'errors.storage.look.replaced', { id }) };
    const known = name === 'storage.json' ? LAYOUT : DESCRIPTOR;
    if (value.schema !== known && !(name === 'storage.json' && value.schema === 1 && this.layout === 1)) return { ok: false, kind: 'unreadable', definite: false,
      ...said(`${name} of ${what} has schema ${value.schema}; this program knows ${known}`, 'errors.storage.look.schema', { schema: value.schema, known }) };
    return null;
  }

  #lookHome() {
    const problem = this.#look(this.paths.storageFile, this.rootId, described('the data directory', 'errors.storage.subject.home'), this.paths.home);
    if (problem) return problem;
    const found = classifyHome(this.home);
    if (found.state === 'ready' && found.rootId === this.rootId && found.layout >= this.layout) {
      this.layout = found.layout;
      if (found.guard === 'ok') return null;
      try { this.layout = repairJournalLayout(this.paths, this.rootId, this.lock, this.layout); return null; }
      catch { /* The next storage check will retry the recognized transition. */ }
    }
    return { ok: false, kind: 'unreadable', definite: false,
      ...detailOf(found.reason ? { text: found.reason, i18n: found.reasonI18n } : programText('errors.journal.rootIncomplete')) };
  }
  #lookProject(project) {
    return this.#lookHome() ?? this.#look(projectPaths(project.dir).file, project.id, described(`project ${project.id}`, 'errors.storage.subject.project', { id: project.id }));
  }
  checkHome() { return this.#lookHome() ?? { ok: true }; }
  checkProject(projectId) { return this.#lookProject(this.#project(projectId)) ?? { ok: true }; }
  /** The data directory, the project and the chat descriptor: is the chat folder ours? The message store is asked apart. */
  #lookChat(chat) {
    const project = this.catalog.projects.find(p => p.id === chat.projectId);
    if (!project) return { ok: false, kind: 'missing', definite: true,
      ...detailOf(described(`project ${chat.projectId} of the chat is not in the list`, 'errors.storage.look.projectNotListed', { id: chat.projectId })) };
    return this.#lookProject(project) ?? this.#look(this.#at(chat).file, chat.id, described(`chat ${chat.id}`, 'errors.storage.subject.chat', { id: chat.id }));
  }

  #guardHome() {
    const found = this.#lookHome();
    if (found) failWith('storage-unavailable', described(`the data directory is unavailable: ${found.detail}`, 'errors.storage.homeUnavailable', { detail: found.detail }, { detail: found.detailI18n }),
      { kind: found.kind, definite: found.definite, detail: found.detail });
  }

  #guardProject(project) {
    const found = this.#lookProject(project);
    if (found) failWith('storage-unavailable', described(`the folder of project ${project.id} is unavailable: ${found.detail}`, 'errors.storage.projectUnavailable',
      { id: project.id, detail: found.detail }, { detail: found.detailI18n }), { projectId: project.id, kind: found.kind, definite: found.definite, detail: found.detail });
  }

  // ---- projects -------------------------------------------------------------------------------------

  /**
   * Create a project: its id, its folder and project.json. The folder is put together under a service
   * name and appears under its readable name in one step. → the project of the catalog view.
   */
  createProject({ name, paths = [] } = {}, { kind } = {}) {
    if (!isText(name)) failWith('invalid', described('the project name is required', 'errors.field.projectNameRequired'));
    if (!Array.isArray(paths) || paths.some(p => typeof p !== 'string')) failWith('invalid', described('the project folders must be a list of paths', 'errors.storage.projectPaths'));
    const parent = this.paths.projectsDir;
    this.#guardHome();
    if (!existsSync(parent)) failWith('storage-unavailable', described(`the projects folder is missing: ${parent}`, 'errors.storage.projectsMissing', { path: parent }), { kind: 'missing', definite: true });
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
    if (!isText(project.name) || !Array.isArray(project.paths)) failWith('invalid', described('a project needs a name and a list of folders', 'errors.storage.projectShape'));
    writeJsonFile(projectPaths(project.dir).file, persistProject(project));
  }

  saveChatOrder(projectId, order) {
    const project = this.#project(projectId);
    this.#guardProject(project);
    const file = projectPaths(project.dir).file;
    const next = { ...persistProject(project), chatOrder: [...order] };
    try { writeJsonFile(file, next); }
    catch (error) {
      // An error syncing the directory may follow a successful rename.
      const actual = readJsonFile(file);
      if (actual.status !== 'ok' || JSON.stringify(actual.value) !== JSON.stringify(next)) throw error;
    }
    project.chatOrder = next.chatOrder;
  }

  /**
   * Take a project out of the list. Its folder stays on disk under `.removed-<id>-<name>`; the name is not
   * given to a new project. Refused while the list holds chats of the project.
   * → { path, retained }: where the folder is now. A folder that has gone or holds another project is not
   * ours to rename: only the list entry goes, and the answer is { path: null, retained: false }.
   */
  removeProject(projectId) {
    const project = this.#project(projectId);
    if (this.catalog.chats.some(chat => chat.projectId === projectId)) failWith('conflict', described('the project still has chats', 'errors.project.hasChats'));
    const kept = this.#retire(project, this.#lookProject(project), { projectId }, () => removedProjectRoom(project.dir));
    this.catalog.projects = this.catalog.projects.filter(p => p.id !== projectId);
    return kept;
  }

  /**
   * Rename a folder of ours to its `.removed-…` name, or leave alone what is not ours. Nothing is concluded
   * from a look that failed. The new name keeps as much of the old one as the path budget leaves; the old
   * name in full is written into the folder first, and that is what keeps it from being given again.
   */
  #retire(item, found, details, room, metadata = {}) {
    if (found?.kind === 'unreadable') failWith('storage-unavailable', described(`the folder cannot be checked, so nothing is removed: ${found.detail}`, 'errors.storage.removeUnchecked',
      { detail: found.detail }, { detail: found.detailI18n }), { ...details, kind: found.kind, definite: false, detail: found.detail });
    if (found) return { path: null, retained: false };
    const hidden = path.join(path.dirname(item.dir), removedName(item.id, path.basename(item.dir), room()));
    noteRemoved(item.dir, { id:item.id, ...metadata });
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
    if (!isText(name)) failWith('invalid', described('the chat name is required', 'errors.field.chatNameRequired'));
    const team = teamProblem(agents);
    if (team) failWith('invalid', team);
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
      agents: agents.map(persistAgent), journalThrough: Object.fromEntries(agents.map(a=>[a.id,0])), ...(control ? { control: clone(control) } : {}),
      ...(creationOperation ? { creationOperation: clone(creationOperation) } : {}), createdAt: at, updatedAt: at };
    try {
      writeJsonFile(stage.operationFile, { schema: DESCRIPTOR, kind: 'create-chat', chatId: id, pid: process.pid, startedAt: at });
      makeDir(stage.conversationDir);
      await createStore(stage.conversationDir, id);
      if (!existsSync(stage.storeHead) && !conversationFiles(stage.conversationDir).isolated) {
        fail('invalid', 'createStore did not make a message store');
      }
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
    if (!isText(chat.name)) failWith('invalid', described('the chat name is required', 'errors.field.chatNameRequired'));
    const team = teamProblem(chat.agents);
    if (team) failWith('invalid', team);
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
      failWith('conflict', described(`bindings.json of chat ${chatId} is ${chat.bindings}; sessions are not started anew without an explicit recovery`,
        chat.bindings === 'missing' ? 'errors.storage.bindingsMissing' : 'errors.storage.bindingsDamaged', { id: chatId }), { chatId, bindings: chat.bindings });
    }
    const records = new Map(this.records.get(chatId) ?? []);      // a copy: what is remembered changes only after the file is written
    for (const agent of chat.agents) {
      if (agent.session === null || agent.session === undefined) continue;
      if (!isRecord(agent.session)) failWith('invalid', described(`the session of participant ${agent.id} is not a record`, 'errors.storage.sessionNotRecord', { id: agent.id }));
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
  removeChat(chatId, retained) {
    const chat = this.#chat(chatId);
    if (this.holds.has(chatId)) failWith('conflict', described('stop the chat before removing it', 'errors.storage.stopBeforeRemove'));
    // A chat whose message store has gone is still ours: it is the descriptors that say whose folder this is.
    const project = this.catalog.projects.find(p => p.id === chat.projectId);
    const kept = this.#retire(chat, this.#lookChat(chat), { chatId }, () => removedChatRoom(project.dir), retained ? { retained } : {});
    for (const key of [...this.journals.keys()]) if (key.startsWith(`${chatId}/`)) this.journals.delete(key);
    this.records.delete(chatId);
    this.catalog.chats = this.catalog.chats.filter(c => c.id !== chatId);
    return kept;
  }

  // ---- is the chat folder still the one we know? ----------------------------------------------------

  // Read-only inspection. No marker repair, creation, health timer or provider callback.
  inspectHistory(chatId, agentId) {
    const chat = this.#chat(chatId);
    this.inspectChat(this.#project(chat.projectId), chat, agentId);
  }

  // Also usable on a retained chat without registering it or opening a provider.
  inspectChat(project, chat, agentId) {
    const refuse = () => { throw editorError('conflict', 'errors.turn.changed'); };
    const description = (file, id) => {
      if (lstatSync(file).isSymbolicLink()) refuse();
      const data = readJsonFile(file).value;
      if (data?.schema !== DESCRIPTOR || data.id !== id) refuse();
      return data;
    };
    try {
      for (const dir of [this.home, this.paths.projectsDir, project.dir, path.dirname(chat.dir), chat.dir]) {
        const stat = lstatSync(dir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) refuse();
      }
      const home = classifyHome(this.home);
      if (home.state !== 'ready' || home.rootId !== this.rootId ||
          home.layout !== this.layout || home.guard !== 'ok') refuse();
      description(projectPaths(project.dir).file, project.id);
      if (path.dirname(chat.dir) !== projectPaths(project.dir).chatsDir) refuse();
      const descriptor = description(chatPaths(chat.dir).file, chat.id);
      if (descriptor.projectId && descriptor.projectId !== project.id) refuse();
      if (agentId !== undefined) {
        const agent = chat.agents.find(a => a.id === agentId);
        const member = descriptor.agents?.find(a => a.id === agentId);
        if (!agent || !member || member.generation !== agent.generation) refuse();
      }
    } catch { refuse(); }
  }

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
    if (!existsSync(this.#at(chat).storeHead)) {
      // Preserve the single existence check on the standard layout. An
      // isolated conversation must also have a valid, complete selection.
      try {
        if (conversationFiles(chat.store).isolated) return { ok: true };
      } catch (error) {
        // A partial isolated store still belongs to this chat. Even ENOENT
        // during selection must not authorize automatic replacement.
        return { ok: false, kind: 'unreadable', definite: false,
          ...detailOf(described(error.message, 'errors.storage.look.unreadable',
            {file:'store.git',what:chat.id,detail:error.message})) };
      }
      return { ok: false, kind: 'missing', definite: true, ...detailOf(described('the message store is missing', 'errors.storage.look.storeMissing')) };
    }
    return { ok: true };
  }

  /** The same look, as a refusal: EditorError('storage-unavailable') with { chatId, kind, definite, detail }. */
  guardChat(chatId) {
    const found = this.checkChat(chatId);
    if (!found.ok) failWith('storage-unavailable', described(`the folder of chat ${chatId} is unavailable: ${found.detail}`, 'errors.storage.chatUnavailable',
      { id: chatId, detail: found.detail }, { detail: found.detailI18n }), { chatId, kind: found.kind, definite: found.definite, detail: found.detail });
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
      const journal = new Journal(file, { ...this.journalOptions, parent: at.sessionsDir, protect: () => {
        try { this.layout = protectJournalLayout(this.paths, this.rootId, this.lock, this.layout, this.journalOptions?.writeLayout); }
        finally {
          const found = classifyHome(this.home);
          if (found.rootId === this.rootId && found.layout === LAYOUT) this.layout = LAYOUT;
        }
      }, before: () => {
        if (journal.last || journal.pendingWrite || existsSync(at.journalDir)) this.guardChat(chatId);
        else this.ensureChatDir(chatId, 'sessions', 'journal');
      } });
      this.journals.set(key, journal);
    }
    return this.journals.get(key);
  }

  // A state snapshot must not open every journal in every project. The existing
  // event replay opens the selected chat's journals before emitting 'state'.
  tokenSummary(chatId, agentId) {
    const tokens = this.journals.get(`${chatId}/${agentId}`)?.tokens;
    if (tokens) return { ...tokens.summary(), ...(tokens.contextWindow ? { contextWindow: { ...tokens.contextWindow } } : {}) };
  }

  hasJournal(chatId, agentId) {
    const known = this.journals.get(`${chatId}/${agentId}`);
    const { base, chain, parts, index } = journalPaths(this.journalFile(chatId, agentId));
    let available;
    try { available = readdirSync(path.dirname(base)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const names = new Set([base, chain, parts, index].map(file => path.basename(file).toLowerCase()));
    return Boolean(known?.last || known?.pendingWrite || available?.some(name => names.has(name.toLowerCase())));
  }

  journalProblem(chatId, agentId) { return this.journals.get(`${chatId}/${agentId}`)?.problem ?? null; }

  openedJournals(chatId) {
    const prefix = chatId + '/';
    return [...this.journals].filter(([key]) => key.startsWith(prefix)).map(([, journal]) => journal);
  }
}

function participant(agentId) {
  if (!AGENT_ID.test(agentId ?? '')) failWith('invalid', described(`not a participant id: ${agentId}`, 'errors.storage.notParticipant', { id: agentId }));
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
