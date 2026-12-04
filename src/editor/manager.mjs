// Session manager of the chat editor: projects, chats with their teams, and the provider sessions of a
// running chat. The window is only a view: closing it changes nothing here. Public API, version 1:
//
//   const manager = await openManager({ home });
//   snapshot() discover() configure() saveProject() deleteProject() createChat() updateChat() deleteChat()
//   startChat() stopChat() sendInput() interrupt() resolveApproval() recover() history() close()
//   manager.events: 'event' (one Event), 'state' ({ chatId }: the snapshot changed)
//
// Errors of a call are EditorError with `code`: not-found, invalid, conflict, not-running.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import { Storage, EditorError, newId, SCHEMA } from './storage.mjs';
import { PERMISSIONS, providerEnv } from './providers/contract.mjs';
import { canonicalPermission, permissionOptions, validPermission } from './permissions.mjs';
import { AttachmentStore } from './attachments.mjs';
import { ChatLink, ChatWorker, SESSION } from './chat-bridge.mjs';
import { claudeDriver } from './providers/claude.mjs';
import { codexDriver } from './providers/codex.mjs';
import { fakeDriver } from './providers/fake.mjs';
import { resumeProblem, sessionBinding, samePath } from './session-binding.mjs';
import { StorageHealth } from './storage-health.mjs';
import { agentFolders, folderListProblem } from './agent-folders.mjs';
import { normalizeAppearance, appearanceProblem } from './ui/appearance.js';

export { EditorError };

const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;           // the participant id rule of the chat
const WHEN_BUSY = ['steer', 'queue', 'interrupt'];
const now = () => new Date().toISOString();
const fail = (code, message, details) => { throw new EditorError(code, message, details); };
const isDirectory = dir => { try { return statSync(dir).isDirectory(); } catch { return false; } };
const clone = value => JSON.parse(JSON.stringify(value));
async function bounded(promise, ms) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Провайдер не подтвердил прерывание вовремя.')), ms); })]); }
  finally { clearTimeout(timer); }
}

function label(value, what, max = 200) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) fail('invalid', `${what} is required`);
  if (text.length > max) fail('invalid', `${what} is longer than ${max} characters`);
  return text;
}

/**
 * Open the manager on a data directory. `drivers` replaces the provider set (tests). With
 * ACHAT_EDITOR_FAKE=1 the provider `fake` is added: an agent without a model.
 */
export async function openManager({ home, drivers = null, env = process.env, pollMs = 2000 } = {}) {
  const storage = new Storage(home).open();
  const set = drivers ?? { claude: claudeDriver(), codex: codexDriver(), ...(env.ACHAT_EDITOR_FAKE === '1' ? { fake: fakeDriver() } : {}) };
  return new Manager(storage, set, env, pollMs);
}

class Manager {
  constructor(storage, drivers, env, pollMs) {
    this.storage = storage; this.drivers = drivers; this.env = env; this.pollMs = pollMs;
    this.events = new EventEmitter();
    this.runtime = new Map();                // chatId -> { state, link, timer, pending, agents }
    this.found = null;                       // discovery result by provider id
    this.worker = null;                      // thread for the chat core, started with the first chat
    this.closed = false;
    this.inputContexts = new Map();
    this.controlTask = null;
    this.controlSources = new Map();
  }

  // A component may attach revised instructions to the next actual input, including
  // queued and GUI input. This never starts a model turn by itself.
  setInputContext(chatId, agentId, provider) {
    const key = `${chatId}/${agentId}`;
    if (provider) this.inputContexts.set(key, provider); else this.inputContexts.delete(key);
  }

  get catalog() { return this.storage.catalog; }

  openLink(chat) {
    const runtime = this.chatRuntime(chat.id);
    if (runtime.linkOpening) return runtime.linkOpening;
    const task = ChatLink.open(this.worker ??= new ChatWorker(), chat.store,
    { chatId: chat.id, guard: () => this.health(chat.id).require() }).catch(error => {
      this.coreFailure(chat.id, error); throw error;
    });
    runtime.linkOpening = task;
    return task.finally(() => { if (runtime.linkOpening === task) runtime.linkOpening = null; });
  }

  coreFailure(chatId, error) {
    if (!['store-missing', 'store-mismatch', 'store-unreadable'].includes(error.kind)) return;
    const fault = { ok: false, kind: error.kind === 'store-mismatch' ? 'replaced' : error.kind === 'store-missing' ? 'missing' : 'unreadable',
      definite: error.kind !== 'store-unreadable', detail: error.message };
    this.chatRuntime(chatId).coreFault = fault;
    this.health(chatId).fail(fault);
  }

  // ---- lookups -------------------------------------------------------------------------------

  project(id) { return this.catalog.projects.find(p => p.id === id) ?? fail('not-found', `no such project: ${id}`); }
  chat(id) { return this.catalog.chats.find(c => c.id === id) ?? fail('not-found', `no such chat: ${id}`); }
  agent(chat, id) { return chat.agents.find(a => a.id === id) ?? fail('not-found', `no such agent in chat ${chat.id}: ${id}`); }

  chatRuntime(chatId) {
    if (!this.runtime.has(chatId)) this.runtime.set(chatId, { state: 'stopped', link: null, timer: null, pending: null, membershipTask: null, stopTask: null, agents: new Map() });
    return this.runtime.get(chatId);
  }

  agentRuntime(chatId, agentId) {
    const agents = this.chatRuntime(chatId).agents;
    if (!agents.has(agentId)) {
      agents.set(agentId, { state: 'stopped', session: null, turn: null, approvals: new Map(), tools: new Map(), queue: [], inChat: false, error: null,
        closing: false, checking: false, recheck: false, permissionState: null, permissionTask: null, startTask: null });
    }
    return agents.get(agentId);
  }

  health(chatId) {
    const runtime = this.chatRuntime(chatId);
    return runtime.health ??= new StorageHealth({
      check: () => {
        const found = this.storage.checkChat(chatId);
        return found.ok ? runtime.coreFault ?? found : found;
      },
      confirm: async () => {
        const found = this.storage.checkChat(chatId);
        if (!found.ok) return found;
        if (runtime.coreFault) {
          try {
            await this.worker.call('verify', this.chat(chatId).store, { chatId });
            runtime.coreFault = null;
          } catch (error) {
            return { ok: false, kind: error.kind === 'store-mismatch' ? 'replaced' : error.kind === 'store-missing' ? 'missing' : 'unreadable',
              definite: ['store-mismatch', 'store-missing'].includes(error.kind), detail: error.message };
          }
        }
        if (runtime.health?.fault?.interruptErrors?.length) {
          await this.suspendStorage(chatId, false);
          if (runtime.health.fault.interruptErrors.length) return { ok: false, kind: 'unreadable', definite: false, detail: 'Хранилище доступно, но провайдер ещё не подтвердил остановку хода.' };
        }
        return { ok: true };
      },
      append: (agentId, type, data, at) => {
        const stored = this.storage.journal(chatId, agentId).append(type, data, at);
        const event = { ...stored, chatId, agentId };
        this.events.emit('event', event); return event;
      },
      changed: () => this.changed(chatId),
      suspend: definite => this.suspendStorage(chatId, definite),
      resumed: () => {
        if (runtime.state !== 'running') return;
        for (const agent of this.chat(chatId).agents) {
          if (!this.drainInput(chatId, agent.id)) void this.checkChat(this.chat(chatId), agent, true);
        }
      },
    });
  }

  async suspendStorage(chatId, definite) {
    const runtime = this.chatRuntime(chatId);
    const interruptErrors = [];
    // Only the affected chat. Native bindings stay untouched, including after a forced close.
    await Promise.all([...runtime.agents].map(async ([agentId, live]) => {
      if (definite && live.queue.length) {
        const count = live.queue.length;
        runtime.health.fault.discardedInputs = (runtime.health.fault.discardedInputs ?? 0) + count;
        this.record(chatId, agentId, 'notice', { level: 'warning', code: 'storage-queue', text: `При остановке из очереди убрано неотправленных сообщений: ${count}.` });
        live.queue = [];
      }
      const session = live.session;
      if (!session) return;
      if (live.turn || ['busy', 'waiting-approval'].includes(live.state)) {
        try {
          await bounded(Promise.resolve(session.interrupt()), 5000);
          if (!definite) {
            const end = Date.now() + 5000;
            while (live.session === session && (live.turn || ['busy', 'waiting-approval'].includes(live.state))) {
              if (Date.now() >= end) throw new Error('Ход ещё выполняется после запроса прерывания.');
              await new Promise(resolve => setTimeout(resolve, 25));
            }
          }
        } catch (error) { interruptErrors.push({ agentId, detail: error.message }); }
      }
      if (definite) {
        live.closing = true;
        try { await session.close(); } catch { /* already gone */ }
        if (live.session === session) live.session = null;
        live.state = 'stopped'; live.inChat = false; live.closing = false;
        live.turn = null; live.approvals.clear(); live.tools.clear();
      }
    }));
    if (runtime.health.fault) runtime.health.fault.interruptErrors = interruptErrors;
    if (definite) {
      clearInterval(runtime.timer); runtime.timer = null; runtime.state = 'stopped';
      this.storage.releaseChat(chatId);
    }
  }

  async retryStorage(chatId) {
    this.chat(chatId);
    await this.health(chatId).retry();
    return this.viewChat(this.chat(chatId));
  }

  // ---- views ---------------------------------------------------------------------------------

  viewChat(chat) {
    const runtime = this.chatRuntime(chat.id);
    return {
      id: chat.id, projectId: chat.projectId, name: chat.name, store: chat.store, state: runtime.state,
      createdAt: chat.createdAt, updatedAt: chat.updatedAt, storageFault: runtime.health?.view() ?? null,
      teamRevision: chat.teamRevision ?? 0,
      ...(chat.control ? { control: clone(chat.control), controlConnected: this.controlSources.get(chat.control.source) === true } : {}),
      agents: chat.agents.map(agent => {
        const live = this.agentRuntime(chat.id, agent.id);
        return { ...clone(agent), state: live.state, inChat: live.inChat, error: live.error, approvals: [...live.approvals.values()].map(clone),
          permissionState: live.permissionState ? clone(live.permissionState) : null, permissionChanging: Boolean(live.permissionTask),
          selectedPermission: canonicalPermission(agent.provider, agent.permissions),
          permissionOptions: permissionOptions(agent.provider, live.session ? live.permissionState?.unavailable : {}) };
      }),
    };
  }

  snapshot() {
    return { schema: SCHEMA, appearance: normalizeAppearance(this.catalog.settings.appearance), projects: clone(this.catalog.projects), chats: this.catalog.chats.map(chat => this.viewChat(chat)), problems: clone(this.storage.problems ?? []) };
  }

  changed(chatId = null) { this.events.emit('state', { chatId }); }

  configureAppearance(changes) {
    const problem = appearanceProblem(changes);
    if (problem) fail('invalid', problem.message, { field: problem.field });
    const previous = this.catalog.settings.appearance;
    const next = normalizeAppearance({ ...normalizeAppearance(previous), ...changes });
    this.catalog.settings.appearance = next;
    try { this.storage.saveSettings(); }
    catch (error) {
      if (previous === undefined) delete this.catalog.settings.appearance;
      else this.catalog.settings.appearance = previous;
      throw error;
    }
    this.changed();
    return { ...next };
  }

  attachments(chatId, agentId = null) {
    const chat = this.chat(chatId);
    const agent = agentId === null ? null : this.agent(chat, agentId);
    return new AttachmentStore(this.storage.chatDir(chatId), agentId, {
      paths: this.storage.attachmentDirs(chatId), chatId, generation: agent?.generation ?? null,
      guard: () => this.health(chatId).require(), ensureDirectory: (...segments) => this.storage.ensureChatDir(chatId, ...segments),
    });
  }

  record(chatId, agentId, type, data, options) { return this.health(chatId).record(agentId, type, data, options); }

  /** Stored events of one agent: after `after`, at most `limit`; with `tail`, the last `tail` of them. */
  history(chatId, agentId, { after = 0, limit = 500, tail = null } = {}) {
    this.agent(this.chat(chatId), agentId);
    const { events, last } = this.storage.journal(chatId, agentId).read({ after, limit, tail });
    return { events: events.map(e => ({ seq: e.seq, at: e.at, chatId, agentId, type: e.type, data: e.data })), last };
  }

  // ---- providers -----------------------------------------------------------------------------

  /** Providers found on this machine. A found executable is remembered, so a later start finds it again. */
  async discover({ refresh = false } = {}) {
    if (this.found && !refresh) return Object.values(this.found).map(clone);
    const saved = this.catalog.settings.executables ?? {};
    const found = {};
    await Promise.all(Object.values(this.drivers).map(async driver => {
      const known = saved[driver.id] ?? null;
      let info;
      try {
        info = await driver.discover({ executable: known?.path ?? null, explicit: known?.source === 'explicit', env: this.env });
      } catch (error) { info = { ok: false, error: error.message }; }
      found[driver.id] = { id: driver.id, label: driver.label, ok: false, error: null, executable: null, version: null, permissions: PERMISSIONS,
        permissionOptions: permissionOptions(driver.id), models: [], ...info };
    }));
    let dirty = false;
    for (const provider of Object.values(found)) {
      if (!provider.ok || !provider.executable || saved[provider.id]?.path === provider.executable) continue;
      saved[provider.id] = { path: provider.executable, source: saved[provider.id]?.source === 'explicit' ? 'explicit' : 'detected' };
      dirty = true;
    }
    if (dirty) { this.catalog.settings.executables = saved; this.storage.saveSettings(); }
    this.found = found;
    return Object.values(found).map(clone);
  }

  /** Name the executable of a provider explicitly (`null` returns to detection), then look again. */
  async configure({ executables = {} } = {}) {
    const saved = this.catalog.settings.executables ?? {};
    for (const [id, file] of Object.entries(executables)) {
      if (!this.drivers[id]) fail('invalid', `unknown provider: ${id}`);
      if (file === null) delete saved[id];
      else saved[id] = { path: path.resolve(label(file, 'the executable path', 1000)), source: 'explicit' };
    }
    this.catalog.settings.executables = saved;
    this.storage.saveSettings();
    return this.discover({ refresh: true });
  }

  // ---- projects and chats --------------------------------------------------------------------

  // Internal adapter contract. Neither the command dispatcher nor HTTP accepts
  // these markers from a client. A source owns one controller in the shared group.
  setControlSource(source, connected) {
    if (this.controlSources.get(source) === connected) return;
    this.controlSources.set(source, connected);
    this.changed();
  }

  ensureControlChat(options) {
    const task = (this.controlTask ?? Promise.resolve()).catch(() => {}).then(() => this.#prepareControlChat(options));
    this.controlTask = task;
    return task.finally(() => { if (this.controlTask === task) this.controlTask = null; });
  }

  async #prepareControlChat({ source, projectId, chatId, agentId, name, agent, paths }) {
    if (this.closed || this.closing) fail('conflict', 'the manager is closed');
    if (!AGENT_ID.test(source ?? '') || !AGENT_ID.test(agentId ?? '')) fail('invalid', 'Некорректный источник управления.');
    const home = this.storage.checkHome();
    if (!home.ok) fail('storage-unavailable', `Каталог данных недоступен: ${this.storage.paths.home}. ${home.detail}`, home);
    const matches = this.catalog.chats.filter(c => c.control?.source === source);
    if (matches.length > 1) fail('conflict', `Найдено несколько управляющих чатов одного источника: ${matches.map(c => c.dir).join('; ')}`);
    let chat = matches[0] ?? this.catalog.chats.find(c => c.id === chatId);
    if (chat) {
      const found = this.storage.checkChat(chat.id), runtime = this.chatRuntime(chat.id);
      if (found.kind === 'missing' && found.definite && runtime.state === 'stopped' && !runtime.membershipTask && !runtime.pending) {
        const parent = this.project(chat.projectId), parentState = this.storage.checkProject(parent.id);
        const removeParent = parentState.kind === 'missing' && parentState.definite;
        if (!parentState.ok && (!removeParent || this.catalog.chats.some(c => c.projectId === parent.id && c.id !== chat.id)))
          fail('storage-unavailable', `Папка проекта недоступна; данные и записи сохранены: ${parent.dir}. ${parentState.detail}`, parentState);
        this.storage.removeChat(chat.id); // Surviving files are retained, never overwritten.
        runtime.health?.close(); this.runtime.delete(chat.id);
        if (removeParent) this.storage.removeProject(parent.id);
        chat = null;
      }
    }
    if (chat) {
      this.storage.guardChat(chat.id);
      if (chat.control && chat.control.source !== source) fail('conflict', 'Этот управляющий чат принадлежит другому источнику.');
      if (chat.control && chat.control.agentId !== agentId) fail('conflict', 'Привязка управляющего агента изменена извне. Проверьте настройки источника; данные сохранены.');
      if (chat.agents.length !== 1 || chat.agents[0].id !== agentId)
        fail('conflict', 'Состав управляющего чата изменён извне. Верните единственного управляющего агента; данные сохранены.');
      const project = this.project(chat.projectId);
      if (this.catalog.projects.some(p => p.kind === 'control' && p.id !== project.id))
        fail('conflict', `Служебная группа уже существует в другом проекте: ${this.catalog.projects.filter(p => p.kind === 'control' || p.id === project.id).map(p => p.dir).join('; ')}. Автоматический перенос не выполняется.`);
      if (!chat.control) {
        chat.control = { source, agentId };
        try { this.storage.saveChat(chat.id); } catch (error) { delete chat.control; throw error; }
      }
      if (project.kind !== 'control') {
        project.kind = 'control';
        try { this.storage.saveProject(project.id); } catch (error) { delete project.kind; throw error; }
      }
      this.changed(chat.id);
      return this.viewChat(chat);
    }
    // Missing catalog entry can also mean an unreadable descriptor. Do not turn
    // an ambiguous old binding into a second controller or discard its context.
    const groups = this.catalog.projects.filter(p => p.kind === 'control');
    if (groups.length > 1) fail('conflict', `Найдено несколько служебных групп управления: ${groups.map(p => p.dir).join('; ')}`);
    let project = groups[0] ?? this.catalog.projects.find(p => p.id === projectId);
    const problems = chatId ? this.storage.problems.filter(p => {
      if (p.missingDescriptor || !['damaged-descriptor', 'unknown-schema', 'duplicate-id'].includes(p.kind)) return false;
      const relative = project && path.relative(project.dir, p.path);
      return p.ids?.some(id => id === chatId || id === projectId)
        || (project && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
        || (!project && samePath(path.dirname(p.path), this.storage.paths.projectsDir));
    }) : [];
    if (problems.length) fail('storage-unavailable', `Прежний управляющий чат не найден, но есть непрочитанные папки данных: ${problems.map(p => p.path).join('; ')}. Исправьте их и перезапустите программу; новый чат пока не создаётся.`);
    if (!project) project = this.storage.createProject({ name: 'Управление программой', paths }, { kind: 'control' });
    else if (project.kind !== 'control') {
      project.kind = 'control';
      try { this.storage.saveProject(project.id); } catch (error) { delete project.kind; throw error; }
    }
    chat = await this.storage.createChat({ projectId: project.id, name, agents: this.team([agent]) }, {
      control: { source, agentId },
      createStore: (root, id) => ChatLink.create(this.worker ??= new ChatWorker(), root, { chatId: id }),
    });
    this.chatRuntime(chat.id).link = await this.openLink(chat);
    this.changed(chat.id);
    return this.viewChat(chat);
  }

  saveProject({ id = null, name, paths } = {}) {
    if (!Array.isArray(paths) || !paths.length) fail('invalid', 'a project needs at least one folder');
    const folders = [...new Set(paths.map(p => path.resolve(label(p, 'a folder path', 1000))))];
    const missing = folders.filter(dir => !isDirectory(dir));
    if (missing.length) fail('invalid', `not a folder: ${missing.join(', ')}`, { missing });
    if (id) {
      const current = this.project(id);
      if (current.kind === 'control') fail('conflict', 'Служебной группой управляет программа. Настройте источник удалённого управления.');
      const changedRoots = current.paths.length !== folders.length || current.paths.some((folder, index) => !samePath(folder, folders[index]));
      if (changedRoots && this.catalog.chats.some(chat => chat.projectId === id && this.chatRuntime(chat.id).state !== 'stopped'))
        fail('conflict', 'Остановите чаты проекта перед изменением его папок. Название можно изменить во время работы.');
    }
    const fields = { name: label(name, 'the project name'), paths: folders, updatedAt: now() };
    let project;
    if (id) {
      project = this.project(id);
      const previous = { ...project };
      Object.assign(project, fields);
      try { this.storage.saveProject(id); } catch (error) { Object.assign(project, previous); throw error; }
    } else project = this.storage.createProject({ name: fields.name, paths: folders });
    this.changed();
    return clone(project);
  }

  deleteProject(id) {
    if (this.project(id).kind === 'control') fail('conflict', 'Служебную группу нельзя удалить. Отключите источник управления в его настройках.');
    if (this.catalog.chats.some(chat => chat.projectId === id)) fail('conflict', 'the project still has chats');
    const removed = this.storage.removeProject(id);
    this.changed();
    return removed;
  }

  /** Validated team in tab order: the coordinator first. An agent that keeps its id and provider keeps its session. */
  team(list, previous = []) {
    if (!Array.isArray(list) || !list.length) fail('invalid', 'a chat needs at least one agent');
    const seen = new Set();
    const agents = list.map((raw, index) => {
      const id = String(raw?.id ?? '').trim();
      if (!AGENT_ID.test(id)) fail('invalid', `agent ${index + 1}: the id must be lowercase latin letters, digits and hyphens, up to 32 characters`);
      if (seen.has(id)) fail('invalid', `the agent id is used twice: ${id}`);
      seen.add(id);
      const provider = String(raw.provider ?? '');
      if (!this.drivers[provider]) fail('invalid', `agent ${id}: unknown provider ${provider || '(none)'}`);
      const model = String(raw.model ?? '').trim();
      if (!model) fail('invalid', `agent ${id}: a model is required`);
      const permissions = raw.permissions ?? 'full';
      if (!validPermission(provider, permissions)) fail('invalid', `agent ${id}: unsupported permissions for ${provider}`);
      const old = previous.find(agent => agent.id === id);
      let paths = null;
      if (raw.paths != null) {
        const problem = folderListProblem(raw.paths);
        if (problem) fail('invalid', `Папки агента «${raw.name || id}»: ${problem}`, { agentId: id });
        paths = [...new Set(raw.paths.map(p => path.resolve(label(p, 'a folder path', 1000))))];
        const missing = paths.filter(dir => !isDirectory(dir));
        if (missing.length) fail('invalid', `Папки агента «${raw.name || id}» недоступны: ${missing.join(', ')}`, { agentId: id, missing });
      }
      return { id, name: String(raw.name ?? '').trim() || id, provider, model, effort: raw.effort ? String(raw.effort) : null,
        prompt: String(raw.prompt ?? ''), coordinator: Boolean(raw.coordinator), permissions, paths,
        generation: old && old.provider === provider ? old.generation ?? randomUUID() : randomUUID(),
        session: old?.session ?? null };
    });
    const coordinators = agents.filter(agent => agent.coordinator);
    if (coordinators.length > 1) fail('invalid', 'only one agent can be the coordinator');
    if (!coordinators.length) agents[0].coordinator = true;
    return [...agents.filter(agent => agent.coordinator), ...agents.filter(agent => !agent.coordinator)];
  }

  /** Create a stopped chat with its message store. Starting it is a separate call. */
  async createChat({ projectId, name, agents, creationOperation } = {}) {
    if (this.project(projectId).kind === 'control') fail('conflict', 'Чаты в служебной группе создаются только при подключении источника управления.');
    const chat = await this.storage.createChat({ projectId, name: label(name, 'the chat name'), agents: this.team(agents), creationOperation },
      { createStore: (root, chatId) => ChatLink.create(this.worker ??= new ChatWorker(), root, { chatId }) });
    const link = await this.openLink(chat);
    this.chatRuntime(chat.id).link = link;
    this.changed(chat.id);
    return this.viewChat(chat);
  }

  updateChat(id, { name = undefined, agents = undefined, teamRevision = undefined } = {}) {
    const managed = this.chat(id).control;
    if (managed && agents !== undefined && (!Array.isArray(agents) || agents.length !== 1 || agents[0]?.id !== managed.agentId))
      fail('conflict', 'Состав управляющего чата задаёт программа. Можно изменить модель, effort и разрешения управляющего агента.');
    if (agents !== undefined && this.chatRuntime(id).state !== 'stopped') fail('conflict', 'the team can be changed only while the chat is stopped');
    if (agents !== undefined) return this.changeTeam(id, async (chat, runtime, link) => {
      if (teamRevision !== undefined && teamRevision !== (chat.teamRevision ?? 0)) fail('conflict', 'Состав уже изменился в другом окне. Откройте форму заново.');
      if (runtime.state !== 'stopped') fail('conflict', 'the team can be changed only while the chat is stopped');
      const next = this.team(agents, chat.agents);
      for (const agent of next) if (!chat.agents.some(old => old.id === agent.id)) this.requireNewId(chat, agent.id);
      const previous = { ...chat, teamRevision: chat.teamRevision ?? 0 }, removed = chat.agents.filter(a => !next.some(kept => kept.id === a.id));
      chat.agents = next; if (name !== undefined) chat.name = label(name, 'the chat name'); chat.updatedAt = now();
      chat.teamRevision = (chat.teamRevision ?? 0) + 1;
      try { this.storage.saveChat(id); } catch (error) { Object.assign(chat, previous); throw error; }
      for (const agent of removed) runtime.agents.delete(agent.id);
      this.changed(id); return this.viewChat(chat);
    });
    const chat = this.chat(id);
    const runtime = this.chatRuntime(id);
    const previous = { ...chat };
    if (name !== undefined) chat.name = label(name, 'the chat name');
    chat.updatedAt = now();
    try { this.storage.saveChat(id); } catch (error) { Object.assign(chat, previous); throw error; }
    for (const agent of chat.agents) agent.session ??= this.storage.bindingOf(id, agent.id);
    for (const agentId of [...runtime.agents.keys()]) if (!chat.agents.some(a => a.id === agentId)) runtime.agents.delete(agentId);
    this.changed(id);
    return this.viewChat(chat);
  }

  requireTeamChange(chat, runtime) {
    if (this.closed || this.closing || this.chat(chat.id) !== chat) fail('conflict', 'the manager or chat is closing');
    this.health(chat.id).require();
    if (!['stopped', 'running'].includes(runtime.state)) fail('conflict', 'Дождитесь завершения запуска или остановки чата');
  }

  requireNewId(chat, id) {
    if (chat.agents.some(a => a.id === id) || this.storage.bindingOf(chat.id, id) || this.storage.hasJournal(chat.id, id))
      fail('conflict', `Адрес ${id} уже используется вкладкой этого чата. Выберите новый адрес для нового агента.`);
  }

  changeTeam(id, operation) {
    const chat = this.chat(id), runtime = this.chatRuntime(id);
    this.requireTeamChange(chat, runtime);
    if (runtime.membershipTask) fail('conflict', 'Состав команды уже изменяется');
    const task = (async () => {
      const link = runtime.link ??= await this.openLink(chat);
      this.requireTeamChange(chat, runtime);
      return operation(chat, runtime, link);
    })();
    runtime.membershipTask = task;
    return task.finally(() => { if (runtime.membershipTask === task) runtime.membershipTask = null; this.changed(id); });
  }

  addAgent(id, spec) {
    if (this.chat(id).control) fail('conflict', 'В управляющий чат нельзя добавлять участников.');
    return this.changeTeam(id, async (chat, runtime, link) => {
      if (spec?.coordinator) fail('invalid', 'Новый участник не заменяет координатора');
      const agent = this.team([spec])[0]; agent.coordinator = false;
      this.requireNewId(chat, agent.id);
      const before = chat.updatedAt, revision = chat.teamRevision ?? 0;
      chat.agents.push(agent); chat.updatedAt = now(); chat.teamRevision = revision + 1;
      try { this.storage.saveChat(id); }
      catch (error) { chat.agents.pop(); chat.updatedAt = before; chat.teamRevision = revision; throw error; }
      if (runtime.state === 'running') void this.startAgent(chat, this.project(chat.projectId), agent, { fresh: false });
      this.changed(id);
      return this.viewChat(chat);
    });
  }

  startMember(chatId, agentId) {
    const chat = this.chat(chatId), runtime = this.chatRuntime(chatId), agent = this.agent(chat, agentId);
    this.health(chatId).require();
    if (runtime.state !== 'running') fail('not-running', 'Сначала запустите чат');
    const live = this.agentRuntime(chatId, agentId);
    if (live.state === 'needs-recovery') fail('conflict', 'Сессия требует явного восстановления');
    if (!['failed', 'stopped'].includes(live.state) || live.session || live.startTask) fail('conflict', 'Участник уже запущен или запускается');
    void this.startAgent(chat, this.project(chat.projectId), agent, { fresh: false });
    return this.viewChat(chat);
  }

  async guests(chatId) {
    const chat = this.chat(chatId), runtime = this.chatRuntime(chatId);
    const link = runtime.link ??= await this.openLink(chat);
    return { guests: (await link.guests()).filter(row => !row.remote && !row.managed && !chat.agents.some(agent => agent.id === row.id)) };
  }

  async inviteGuest(chatId, { name } = {}) {
    const chat = this.chat(chatId), runtime = this.chatRuntime(chatId);
    if (chat.control) fail('conflict', 'Внешние участники подключаются к рабочим чатам, не к управляющим.');
    const link = runtime.link ??= await this.openLink(chat);
    name = label(name, 'имя внешнего участника').normalize('NFC');
    if (name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) fail('invalid', 'Имя должно быть одной строкой до 80 символов.');
    // Generating instructions does not join or launch a session.
    const ids = new Set((await link.participants()).map(row => row.id));
    const preferred = name.toLowerCase();
    let id = AGENT_ID.test(preferred) && !ids.has(preferred) && !chat.agents.some(agent => agent.id === preferred) ? preferred : null;
    if (!id) do { id = newId('guest'); } while (ids.has(id) || chat.agents.some(agent => agent.id === id));
    return { id, name, text: link.invitation({ project: this.project(chat.projectId), chat, id, name }), stopped: runtime.state === 'stopped' };
  }

  async disconnectGuest(chatId, id) {
    const chat = this.chat(chatId), runtime = this.chatRuntime(chatId);
    if (!AGENT_ID.test(id) || chat.agents.some(agent => agent.id === id)) fail('invalid', 'Это не внешний участник');
    const link = runtime.link ??= await this.openLink(chat);
    const result = await link.disconnectGuest(id);
    this.changed(chatId); return result;
  }

  deleteChat(id) {
    if (this.chat(id).control) fail('conflict', 'Управляющий чат обслуживает программа. Отключите источник управления в его настройках.');
    if (this.chatRuntime(id).state !== 'stopped' || this.chatRuntime(id).membershipTask) fail('conflict', 'stop the chat and finish changing its team before deleting it');
    const removed = this.storage.removeChat(id);
    this.chatRuntime(id).health?.close();
    this.runtime.delete(id);
    this.changed(id);
    return removed;
  }

  // ---- running a chat ------------------------------------------------------------------------

  /** Start or resume every agent of the chat. A failing agent shows in its own state, not as a rejection. */
  startChat(id) {
    if (this.closed || this.closing) fail('conflict', 'the manager is closed');
    const chat = this.chat(id);
    const project = this.project(chat.projectId);
    const runtime = this.chatRuntime(id);
    if (runtime.state === 'stopping' || runtime.membershipTask) fail('conflict', 'Дождитесь завершения текущей операции с чатом');
    if (runtime.pending) return runtime.pending;
    if (runtime.state === 'running') return Promise.resolve(this.viewChat(chat));
    runtime.state = 'starting';
    this.changed(id);
    runtime.pending = (async () => {
      try {
        await this.health(id).retry();
        this.storage.holdChat(id);
        if (chat.bindings !== 'ok') {
          for (const agent of chat.agents) agent.session ??= { recoveryRequired: true, reason: 'Файл привязок сессий отсутствует или повреждён.' };
        }
        runtime.link = await this.openLink(chat);
        await this.discover();
        await Promise.all(chat.agents.map(agent => this.startAgent(chat, project, agent, { fresh: false })));
        if (this.health(id).fault?.phase === 'stopped') return this.viewChat(chat);
        runtime.timer ??= setInterval(() => this.tick(id), this.pollMs);
        runtime.timer.unref?.();
        runtime.state = 'running';
      } catch (error) {
        runtime.state = [...runtime.agents.values()].some(agent => agent.session) ? 'running' : 'stopped';
        if (runtime.state === 'stopped') this.storage.releaseChat(id);
        throw error;
      } finally { runtime.pending = null; this.changed(id); }
      return this.viewChat(chat);
    })();
    return runtime.pending;
  }

  setFailed(chatId, agentId, live, state, reason) {
    live.session = null; live.inChat = false; live.state = state; live.error = reason;
    this.record(chatId, agentId, 'session', { state, reason });
    this.changed(chatId);
  }

  startAgent(chat, project, agent, options) {
    const live = this.agentRuntime(chat.id, agent.id);
    if (live.startTask) return live.startTask;
    const task = this.openAgent(chat, project, agent, options);
    live.startTask = task;
    task.finally(() => { if (live.startTask === task) live.startTask = null; }).catch(() => {});
    return task;
  }

  async openAgent(chat, project, agent, { fresh }) {
    const live = this.agentRuntime(chat.id, agent.id);
    if (this.closed || this.closing || !['starting', 'running'].includes(this.chatRuntime(chat.id).state)) return;
    if (live.session) return;
    if (live.state === 'needs-recovery' && !fresh) return;       // only an explicit recover() starts anew
    const link = this.chatRuntime(chat.id).link;
    const driver = this.drivers[agent.provider];
    live.state = 'starting'; live.error = null; live.closing = false; live.turn = null; live.approvals.clear();
    live.permissionState = null;
    this.changed(chat.id);


    const provider = this.found?.[agent.provider];
    if (!driver || !provider?.ok) {
      return this.setFailed(chat.id, agent.id, live, 'failed', provider?.error ?? `provider ${agent.provider} is not available on this machine`);
    }
    const resume = fresh ? null : agent.session?.id ?? null;
    const bindingProblem = fresh ? null : resumeProblem(chat, project, agent, this.storage.chatDir(chat.id));
    if (bindingProblem) return this.setFailed(chat.id, agent.id, live, 'needs-recovery', bindingProblem);
    const folders = agentFolders(project, agent);
    const cwd = resume ? agent.session.cwd : folders[0];
    const missing = folders.filter(dir => !isDirectory(dir));
    if (missing.length) {
      return this.setFailed(chat.id, agent.id, live, 'failed', `Папки агента недоступны: ${missing.join(', ')}. Верните папки или измените список в остановленной команде, затем повторите запуск. Сохранённая сессия не сброшена.`);
    }
    // The participant is registered in the chat while the provider process starts: both take seconds.
    const joining = link.join(agent.id, { name: agent.name, role: ChatLink.role(agent, driver.label), harness: `editor:${agent.provider}` }).then(value => ({ value }), error => ({ error }));
    let session = null;
    try {
      session = driver.open({
        executable: provider.executable, cwd, addDirs: [...new Set([...folders.filter(dir => !samePath(dir, cwd)), chat.store])], model: agent.model, effort: agent.effort,
        permissions: agent.permissions, instructions: link.instructions({ project, chat, agent, cwd }), resume,
        env: providerEnv(this.env, { ACHAT_HOME: chat.store }), dataDir: this.storage.providerDir(driver.id),
      }, (type, data) => this.onDriver(chat, agent, session, type, data));
      live.session = session;
      const [info, joined] = await Promise.all([session.ready, joining]);
      if (live.session !== session) return;                       // stopped while starting
      if (live.closing || !['starting', 'running'].includes(this.chatRuntime(chat.id).state)) return;
      if (!info.sessionId || (resume && info.sessionId !== resume)) {
        await Promise.resolve(session.close()).catch(() => {});
        return this.setFailed(chat.id, agent.id, live, 'needs-recovery', 'Провайдер вернул другой номер сессии. Требуется явное восстановление.');
      }
      if (joined.error) {
        this.coreFailure(chat.id, joined.error);
        await Promise.resolve(session.close()).catch(() => {});
        return this.setFailed(chat.id, agent.id, live, 'failed', `the agent could not join the chat: ${joined.error.message}`);
      }
      live.inChat = true;
      // Prepare the first context during startup, never on the owner's input path.
      await link.membership(agent.id);
      if (live.session !== session || live.closing) return;
      const origin = resume ? 'resumed' : fresh ? 'recovered' : 'new';
      const previous = agent.session;
      agent.session = sessionBinding({ chat, project, agent, root: this.storage.chatDir(chat.id), cwd, info, origin, previous });
      if (joined.value.hasHistory) agent.session.contextPending = `Чат уже идёт: до подключения было сообщений: ${joined.value.historyCount}. Они не являются новыми поручениями тебе. История: ${link.launcher} thread --limit 30; ${link.launcher} show <id>; ${link.launcher} thread --summary. Старые поручения выполняй только после согласования с координатором.`;
      live.rosterContext = true;
      try { this.storage.saveBindings(chat.id, { recover: fresh }); }
      catch (error) {
        agent.session = previous;
        const found = this.storage.checkChat(chat.id);
        this.health(chat.id).fail(found.ok ? { kind: 'unreadable', detail: error.message } : found);
        throw error;
      }
      live.state = 'idle';
      this.record(chat.id, agent.id, 'session', { state: 'idle', origin, model: info.model, effort: agent.effort });
      this.changed(chat.id);
      if (agent.session.initialInputPending && agent.prompt.trim()) {
        await this.dispatch(chat.id, agent.id, { inputId: newId('in'), source: 'system', text: agent.prompt });
      } else if (origin === 'recovered') {
        await this.dispatch(chat.id, agent.id, { inputId: newId('in'), source: 'system', text: this.recoveryText(chat, agent, link, previous) });
      } else this.checkChat(chat, agent, true);
    } catch (error) {
      if (session && live.session !== session) return;
      if (live.closing || this.chatRuntime(chat.id).state === 'stopping') return;
      if (session) {
        live.closing = true;
        await Promise.resolve(session.close()).catch(() => {});
        live.closing = false;
      }
      const lost = resume && error.code === 'resume-failed';
      this.setFailed(chat.id, agent.id, live, lost ? 'needs-recovery' : 'failed', error.message);
    }
  }

  recoveryText(chat, agent, link, previous) {
    return [
      `Прежняя сессия участника «${agent.id}» не восстановилась${previous?.id ? ` (её номер у провайдера: ${previous.id})` : ''}. Это новая сессия; ты продолжаешь его работу.`,
      `Состояние возьми из чата: выполни ${link.launcher} join --as ${agent.id} --session ${SESSION} — команда покажет роль, непрочитанное и запросы без ответа.`,
      `Журнал прежней сессии (ввод и вывод, по одной записи JSON в строке): ${this.storage.journalFile(chat.id, agent.id)}`,
      ...(agent.prompt.trim() ? ['', 'Исходное поручение владельца:', agent.prompt] : []),
    ].join('\n');
  }

  /** Events of a provider session. Events of a session that is no longer current are ignored. */
  onDriver(chat, agent, session, type, data) {
    const live = this.agentRuntime(chat.id, agent.id);
    if (!session || live.session !== session) return;
    switch (type) {
      case 'resume-failed':
        live.session = null; live.inChat = false; live.turn = null; live.queue = [];
        live.approvals.clear(); live.tools.clear();
        this.setFailed(chat.id, agent.id, live, 'needs-recovery', data.message || 'Провайдер не подтвердил прежнюю сессию.');
        return;
      case 'permissions':
        live.permissionState = clone(data);
        this.changed(chat.id);
        return;
      case 'turn-started':
        live.turn = data.turnId; live.state = 'busy';
        this.record(chat.id, agent.id, type, data);
        break;
      case 'tool':
        if (data.status === 'started') live.tools.set(data.itemId, { name: data.name, title: data.title });
        else live.tools.delete(data.itemId);
        this.record(chat.id, agent.id, type, data);
        return;
      case 'turn-completed':
        this.closeTools(chat.id, agent.id, live);
        live.turn = null; live.approvals.clear(); live.state = 'idle';
        this.record(chat.id, agent.id, type, data);
        this.changed(chat.id);
        if (live.permissionTask) return;
        if (!this.drainInput(chat.id, agent.id)) this.checkChat(chat, agent, true);
        return;
      case 'text':
        if (data.done) this.record(chat.id, agent.id, type, data);
        else {
          if (this.health(chat.id).fault) return;
          this.events.emit('event', { seq: null, at: now(), chatId: chat.id, agentId: agent.id, type, data });
        }
        return;
      case 'approval':
        live.approvals.set(data.approvalId, { approvalId: data.approvalId, title: data.title, detail: data.detail });
        live.state = 'waiting-approval';
        this.record(chat.id, agent.id, type, data);
        break;
      case 'exit': {
        if (live.state === 'starting') return;                    // the rejected `ready` reports this
        live.session = null;
        this.closeTools(chat.id, agent.id, live);
        if (live.turn) this.record(chat.id, agent.id, 'turn-completed', { turnId: live.turn, outcome: 'failed', error: 'the provider process ended' });
        live.turn = null; live.approvals.clear(); live.queue = [];
        if (live.closing) { live.state = 'stopped'; this.record(chat.id, agent.id, 'session', { state: 'stopped' }); }
        else {
          live.state = 'failed';
          live.error = `the provider process ended${data.code === null || data.code === undefined ? '' : ` with code ${data.code}`}`;
          this.record(chat.id, agent.id, 'session', { state: 'failed', reason: live.error });
        }
        break;
      }
      default:
        this.record(chat.id, agent.id, type, data);
        return;
    }
    this.changed(chat.id);
  }

  /** A turn that ends leaves no tool call open in the feed: an interrupted provider may never report its end. */
  closeTools(chatId, agentId, live) {
    for (const [itemId, tool] of live.tools) {
      this.record(chatId, agentId, 'tool', { itemId, ...tool, status: 'failed', output: 'Ход завершился раньше, чем инструмент сообщил результат.' });
    }
    live.tools.clear();
  }

  /** The one place where text goes to a session. An idle agent starts a turn; a busy one takes it into the turn. */
  dispatch(chatId, agentId, { inputId, source, text, attachments = [], origin }) {
    this.health(chatId).require();
    const live = this.agentRuntime(chatId, agentId);
    const session = live.session;
    if (!session) fail('not-running', 'Сессия остановлена');
    const chat = this.chat(chatId), agent = this.agent(chat, agentId), link = this.chatRuntime(chatId).link;
    const { cards, roster } = link.cachedMembership(agentId);
    this.health(chatId).require();
    if (live.session !== session || live.closing || !['running', 'starting'].includes(this.chatRuntime(chatId).state))
      fail('not-running', 'Сессия остановилась до передачи ввода');
    if (attachments.length) attachments = this.attachments(chatId, agentId).resolve(attachments.map(file => file.id));
    const componentContext = this.inputContexts.get(`${chatId}/${agentId}`)?.();
    const supplement = [componentContext?.text, agent.session?.contextPending, live.rosterContext && roster
      ? `Текущие участники общего чата: ${(roster ?? []).map(p => `${p.name} (${p.id})`).join(', ')}. Актуальный список — ${link.launcher} who. В --to используй адрес из списка; твой --as остаётся ${agentId}.` : null,
      cards.length ? 'Сведения об участниках (справка, сама по себе не требует ответа):\n' + cards.map(card =>
        `- ${card.name} (${card.participant}): ${card.text}`).join('\n') : null].filter(Boolean).join('\n');
    const sentText = supplement ? `${text}\n\n[agents-chat: состав и контекст]\n${supplement}` : text;
    const delivery = live.turn ? 'steer' : 'turn';
    const references = attachments.map(({ id, name, size, mode, mime }) => ({ id, name, size, mode, mime }));
    this.record(chatId, agentId, 'input', { inputId, source, text, delivery, ...(origin ? { origin } : {}), ...(supplement ? { membershipContext: supplement } : {}), ...(references.length ? { attachments: references } : {}) }, { required: true });
    live.state = live.state === 'waiting-approval' ? live.state : 'busy';
    try { session.send(sentText, attachments); }
    catch (error) { if (!live.turn) live.state = 'idle'; throw error; }
    try { componentContext?.delivered?.(); }
    catch (error) { this.record(chatId, agentId, 'notice', { level: 'warning', code: 'instruction-receipt', text: `Инструкции переданы, отметка доставки не сохранена: ${error.message}` }); }
    if (roster) live.rosterContext = null;
    if (agent.session?.contextPending || (source === 'system' && agent.session?.initialInputPending)) {
      agent.session.contextPending = null;
      if (source === 'system') agent.session.initialInputPending = false;
      try { this.storage.saveBindings(chatId); }
      catch (error) { this.health(chatId).fail({ kind: 'unreadable', detail: error.message }); }
    }
    if (cards.length) {
      void link.membershipDelivered(agentId, cards).catch(error => {
        this.record(chatId, agentId, 'notice', { level: 'warning', code: 'membership-receipt', text: `Состав передан, отметка чтения не сохранена: ${error.message}` });
      });
    }
    this.changed(chatId);
  }

  drainInput(chatId, agentId) {
    const live = this.agentRuntime(chatId, agentId);
    if (this.health(chatId).fault || live.state !== 'idle' || !live.session) return false;
    if (live.queue.length) {
      const input = live.queue.shift();
      Promise.resolve().then(() => this.dispatch(chatId, agentId, input)).catch(error => {
        this.record(chatId, agentId, 'notice', { level: 'error', code: 'input-failed', text: `Сообщение из очереди не передано: ${error.message}\n${input.text}`, inputId: input.inputId });
        if (!this.drainInput(chatId, agentId) && live.session) this.checkChat(this.chat(chatId), this.agent(this.chat(chatId), agentId), true);
      });
      return true;
    }
    return false;
  }

  tick(chatId) {
    const chat = this.catalog.chats.find(c => c.id === chatId);
    const runtime = this.chatRuntime(chatId);
    if (!chat || runtime.state !== 'running') return;
    try { this.health(chatId).require(); } catch { return; }
    // A change of the message store is a change of what the window shows in the conversation panel.
    const signal = runtime.link?.signal() ?? null;
    if (signal !== runtime.signal) { runtime.signal = signal; this.changed(chatId); }
    for (const agent of chat.agents) this.checkChat(chat, agent, false);
  }

  /**
   * Chat delivery for one agent. Idle: every message addressed to the agent is sent at once and starts a
   * turn, whether or not it needs a reply (the owner's choice for sessions of the editor; only participant
   * cards are kept out of it). During a turn: only urgent messages, into the turn. The text is asked from
   * the core at this moment.
   */
  async checkChat(chat, agent, force) {
    const live = this.agentRuntime(chat.id, agent.id);
    const link = this.chatRuntime(chat.id).link;
    if (this.health(chat.id).fault) return;
    if (!link || !live.session || !live.inChat || live.permissionTask) return;
    if (live.checking) { live.recheck ||= force; return; }        // one question to the core at a time per agent
    const boundary = live.state === 'idle' && !live.queue.length ? 'idle' : live.state === 'busy' && live.turn ? 'tool' : null;
    if (!boundary || (!force && !link.due(agent.id))) return;
    const session = live.session;
    live.checking = true;
    try {
      const note = await link.pending(agent.id, boundary);
      if (live.permissionTask) await live.permissionTask.catch(() => {});
      // The answer took time. The batch is already recorded as offered, so it is handed over even if the
      // agent has started a turn meanwhile: it enters that turn. Only a session that is gone gets nothing.
      if (note && live.session === session && ['idle', 'busy', 'waiting-approval'].includes(live.state)) {
        await this.dispatch(chat.id, agent.id, { inputId: newId('in'), source: 'chat', text: note.text });
        await link.delivered(agent.id, note);
        this.changed(chat.id);
      }
    } catch (error) {
      this.coreFailure(chat.id, error);
      if (live.session === session) {
        this.record(chat.id, agent.id, 'notice', { level: 'warning', code: 'chat-delivery', text: `Доставка из чата не удалась: ${error.message}` });
      }
    } finally {
      live.checking = false;
      if (live.recheck) { live.recheck = false; this.checkChat(chat, agent, true); }
    }
  }

  /**
   * The conversation of the chat for the owner: the latest messages, oldest first, and for every recipient
   * whether the message has reached it.
   *
   *   { chatId, total, messages: [{ id, from, to[], thread, type, needsReply, urgent, at, inReplyTo, text, truncated,
   *       recipients: [{ id, status, reason, at }] }] }
   *
   *   received  inline (handed to the session by the manager) | read, ack (the agent used a chat command)
   *   pending   due | busy (a turn is running) | offered (a list was sent, the text is not read yet)
   *             | stopped (the participant is not running)
   *   skipped   superseded | withdrawn | before-join
   *
   * `received` says the text reached the session, not that the model understood it. Nothing is marked by
   * this call, and it works for a stopped chat.
   */
  async delivery(chatId, { limit = 100 } = {}) {
    const chat = this.chat(chatId);
    const runtime = this.chatRuntime(chatId);
    runtime.link ??= await this.openLink(chat);
    const count = Number.isInteger(limit) ? Math.min(500, Math.max(1, limit)) : 100;
    let data;
    try { data = await runtime.link.delivery(count); }
    catch (error) { this.coreFailure(chatId, error); throw error; }
    for (const message of data.messages) {
      for (const recipient of message.recipients) {
        if (recipient.status !== 'pending') continue;
        const live = chat.agents.some(agent => agent.id === recipient.id) ? this.agentRuntime(chatId, recipient.id) : null;
        // What the core knows (offered) is kept; the manager adds what only it knows.
        if (!live) recipient.reason = 'external';
        else if (!live.session || !live.inChat) recipient.reason = 'stopped';
        else recipient.reason ??= live.state !== 'idle' && !message.urgent ? 'busy' : 'due';
      }
    }
    return { chatId, ...data };
  }

  liveAgent(chatId, agentId) {
    this.agent(this.chat(chatId), agentId);
    const live = this.agentRuntime(chatId, agentId);
    if (!live.session || !['idle', 'busy', 'waiting-approval'].includes(live.state)) fail('not-running', `agent ${agentId} has no live session`);
    return live;
  }

  /** Change one participant without stopping the team or replacing its native session. */
  async setPermissions(chatId, agentId, { permissions } = {}) {
    const chat = this.chat(chatId), agent = this.agent(chat, agentId);
    this.health(chatId).require();
    if (!validPermission(agent.provider, permissions)) fail('invalid', 'Режим не поддерживается этим провайдером');
    const mode = canonicalPermission(agent.provider, permissions);
    const live = this.agentRuntime(chatId, agentId);
    if (live.permissionTask || ['starting', 'stopping'].includes(this.chatRuntime(chatId).state) || live.state === 'starting' || live.closing)
      fail('conflict', 'Дождитесь завершения текущего изменения сессии');
    const session = live.session;
    if (session && !session.setPermissions) fail('unsupported', 'Этот провайдер не поддерживает переключение разрешений');
    const task = (async () => {
      if (session) {
        await session.setPermissions(mode);
        if (live.session !== session) fail('not-running', 'Сессия завершилась во время смены разрешений');
      }
      agent.permissions = mode; chat.updatedAt = now();
      this.storage.saveChat(chatId);
      const label = permissionOptions(agent.provider).find(option => option.value === mode)?.label ?? mode;
      this.record(chatId, agentId, 'notice', { level: 'info', code: 'permissions-changed',
        text: `Разрешения: ${label}${!session ? ' · сохранено для запуска' : live.permissionState?.pending ? ' · со следующего хода' : ''}.` });
    })();
    live.permissionTask = task;
    this.changed(chatId);
    try { await task; }
    finally {
      live.permissionTask = null;
      this.changed(chatId);
      if (this.chatRuntime(chatId).state === 'running' && live.session === session && live.state === 'idle') {
        if (!this.drainInput(chatId, agentId)) this.checkChat(chat, agent, true);
      }
    }
    return this.viewChat(chat);
  }

  /** Text from the owner. `whenBusy`: steer (into the current turn), queue (after it), interrupt (stop it, then send). */
  sendInput(chatId, agentId, { text = '', attachments: ids = [], whenBusy = 'steer', origin = null } = {}) {
    this.health(chatId).require();
    const live = this.liveAgent(chatId, agentId);
    const attachments = this.attachments(chatId, agentId).resolve(ids);
    if (typeof text !== 'string' || (!text.trim() && !attachments.length)) fail('invalid', 'the input text is empty');
    if (!WHEN_BUSY.includes(whenBusy)) fail('invalid', `whenBusy must be one of ${WHEN_BUSY.join(', ')}`);
    const provenance = origin && typeof origin === 'object' && !Array.isArray(origin)
      ? Object.fromEntries(['source', 'channel', 'place', 'chatId', 'agentId', 'telegramChatId', 'threadId', 'messageId', 'updateId', 'at', 'input', 'speechEngine', 'speechLanguage', 'speechSeconds'].filter(key => origin[key] != null)
        .map(key => [key, String(origin[key]).slice(0, 200)])) : null;
    const input = { inputId: newId('in'), source: 'owner', text, attachments, ...(provenance ? { origin: provenance } : {}) };
    if (live.permissionTask) { live.queue.push(input); return { inputId: input.inputId, queued: true }; }
    if (live.state === 'idle' || whenBusy === 'steer') {
      this.dispatch(chatId, agentId, input);
      return { inputId: input.inputId, queued: false };
    }
    if (whenBusy === 'interrupt') { live.queue.unshift(input); this.interrupt(chatId, agentId).catch(() => {}); }
    else live.queue.push(input);
    return { inputId: input.inputId, queued: true };
  }

  async interrupt(chatId, agentId) {
    const live = this.liveAgent(chatId, agentId);
    const session = live.session;
    if (live.session === session && live.state !== 'idle') await session.interrupt();
  }

  resolveApproval(chatId, agentId, approvalId, { decision } = {}) {
    this.health(chatId).require();
    const live = this.liveAgent(chatId, agentId);
    if (!['allow', 'deny'].includes(decision)) fail('invalid', 'decision must be allow or deny');
    const request = live.approvals.get(approvalId) ?? fail('not-found', `no pending approval ${approvalId}`);
    live.approvals.delete(approvalId);
    live.session.approve(approvalId, decision);
    if (!live.approvals.size && live.state === 'waiting-approval') live.state = 'busy';
    this.record(chatId, agentId, 'approval', { ...request, status: 'resolved', decision });
    this.changed(chatId);
  }

  /** New session for an agent whose resume was refused. Never happens without this explicit call. */
  async recover(chatId, agentId) {
    const chat = this.chat(chatId);
    const agent = this.agent(chat, agentId);
    const runtime = this.chatRuntime(chatId);
    this.health(chatId).require();
    if (this.agentRuntime(chatId, agentId).state !== 'needs-recovery') fail('conflict', `agent ${agentId} does not need recovery`);
    if (runtime.state !== 'running') fail('not-running', 'start the chat first');
    await this.startAgent(chat, this.project(chat.projectId), agent, { fresh: true });
    return this.viewChat(chat);
  }

  /** Stop every agent of the chat. The provider sessions stay resumable. */
  stopChat(id) {
    const runtime = this.chatRuntime(id);
    if (runtime.stopTask) return runtime.stopTask;
    const task = this.stopChatSessions(id);
    runtime.stopTask = task;
    return task.finally(() => { if (runtime.stopTask === task) runtime.stopTask = null; });
  }

  async stopChatSessions(id) {
    const chat = this.chat(id);
    const runtime = this.chatRuntime(id);
    if (runtime.pending) await runtime.pending.catch(() => {});
    if (runtime.state === 'stopped') return this.viewChat(chat);
    runtime.state = 'stopping';
    clearInterval(runtime.timer); runtime.timer = null;
    this.changed(id);
    await Promise.all(chat.agents.map(async agent => {
      const live = this.agentRuntime(id, agent.id);
      live.closing = true;
      if (live.permissionTask) await live.permissionTask.catch(() => {});
      live.queue = [];
      const session = live.session;
      if (session) {
        live.closing = true;
        try { await session.close(); } catch { /* the process is gone either way */ }
        if (live.session === session) { live.session = null; this.record(id, agent.id, 'session', { state: 'stopped' }); }
      }
      await live.startTask?.catch(() => {});
      live.inChat = false;
      try { if (!this.health(id).fault) await runtime.link?.leave(agent.id); } catch { /* local stop still completes */ }
      Object.assign(live, { state: 'stopped', error: null, turn: null, closing: false, recheck: false });
      live.approvals.clear();
    }));
    runtime.state = 'stopped';
    this.storage.releaseChat(id);
    this.changed(id);
    return this.viewChat(chat);
  }

  /** Close the manager. Running chats are stopped only when asked: agents are never stopped silently. */
  async close({ stopAgents = false } = {}) {
    if (this.closed) return;
    const running = [...this.runtime].filter(([, runtime]) => runtime.state !== 'stopped').map(([id]) => id);
    if (running.length && !stopAgents) fail('conflict', 'chats are running; pass stopAgents: true to stop their agents', { chats: running });
    this.closing = true;
    await Promise.all([...this.runtime.values()].map(runtime => runtime.membershipTask?.catch(() => {})));
    for (const id of running) await this.stopChat(id);
    this.closed = true;
    for (const runtime of this.runtime.values()) runtime.health?.close();
    await this.worker?.close();
    this.storage.close();
  }
}
