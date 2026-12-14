// Session manager of the chat editor: projects, chats with their teams, and the provider sessions of a
// running chat. The window is only a view: closing it changes nothing here. Public API, version 1:
//
//   const manager = await openManager({ home });
//   snapshot() discover() configure() saveProject() deleteProject() createChat() updateChat() deleteChat()
//   startChat() stopChat() sendInput() interrupt() resolveApproval() recover() history() close()
//   manager.events: 'event' (one Event), 'state' ({ chatId }: the snapshot changed)
//
// Errors of a call are EditorError with `code`: not-found, invalid, conflict, not-running.
import { observeTeam, teamProofs, former, saveTeam, commitTeam, settleTeam } from './retained-cutover.mjs';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { Storage, EditorError, newId, SCHEMA } from './storage.mjs';
import { chatPaths, editorError, describedError, describedText, programError, programField, programText, errorField, renderStored } from './layout.mjs';
import { PERMISSIONS, providerEnv } from './providers/contract.mjs';
import { canonicalPermission, permissionOptions, validPermission } from './permissions.mjs';
import { AttachmentStore } from './attachments.mjs';
import { ChatLink, ChatWorker, SESSION } from './chat-bridge.mjs';
import { claudeDriver } from './providers/claude.mjs';
import { codexDriver } from './providers/codex.mjs';
import { opencodeDriver } from './providers/opencode.mjs';
import { Limits } from './limits.mjs';
import { exportMemberHistory, verifyMemberHistory } from './member-history.mjs';
import { projectTasks, verifyProjectTasks, removeConfirmed, removalAction } from './removal.mjs';
import { resolveMessages } from './team-links.mjs';
import { TeamService, revoke } from './team-service.mjs';
import { TaskProgress } from './task-progress.mjs';
import { TaskInputs } from './task-input.mjs';
import { TaskStore } from './task-store.mjs';
import { openCodeCost } from './turn-cost.mjs';
import { fakeDriver } from './providers/fake.mjs';
import { resumeProblemText, sessionBinding, samePath } from './session-binding.mjs';
import { StorageHealth } from './storage-health.mjs';
import { usagePage } from './turn-view.mjs';
import { inputTrace, sessionFingerprint, rememberOpenCodeInputs } from './input-trace.mjs';
import { agentFolders, folderListProblem } from './agent-folders.mjs';
import { normalizeAppearance, appearanceProblem } from './ui/appearance.js';
import { normalizeSidebar, sidebarProblem } from './ui/sidebar.js';
import { editorInstallation } from './installation-context.mjs';
import { normalizeLanguage } from '../i18n/runtime.mjs';
import { renderFields, describeError } from '../i18n/node.mjs';

export { EditorError };

const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;           // the participant id rule of the chat
const WHEN_BUSY = ['steer', 'queue', 'interrupt'];
const MODEL_FIELDS = new Set(['model', 'effort', 'teamRevision', 'mode', 'retry']);
const sameModelSettings = (a, b) => a.model === b.model && (a.effort ?? null) === (b.effort ?? null);
const now = () => new Date().toISOString();
/** A failure of the program for a person: canonical Russian text and its catalog descriptor. */
const failKey = (code, key, params, details) => { throw editorError(code, key, params, details); };
/** The same for an older English message, kept as the canonical text for diagnostics. */
const failAs = (code, message, key, params, details) => { throw describedError(code, message, key, params, details); };
/** A program text whose parameter is an own nested reason: `labels` names its descriptor. */
const failNested = (code, key, params, labels, details) => { const { text, i18n } = programText(key, params, labels); throw new EditorError(code, text, details, i18n); };
/** Arguments `reason, i18n` of setFailed from a program text. */
const failedWith = text => [text.text, text.i18n ?? null];
const isDirectory = dir => { try { return statSync(dir).isDirectory(); } catch { return false; } };
const clone = value => JSON.parse(JSON.stringify(value));
async function bounded(promise, ms) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(programError('errors.provider.interruptTimeout')), ms); })]); }
  finally { clearTimeout(timer); }
}

// What a required text field is called in the older canonical message, and its catalog keys for a person.
const FIELDS = {
  projectName: ['the project name', 'errors.field.projectNameRequired', 'errors.field.projectNameTooLong'],
  chatName: ['the chat name', 'errors.field.chatNameRequired', 'errors.field.chatNameTooLong'],
  folderPath: ['a folder path', 'errors.field.folderPathRequired', 'errors.field.folderPathTooLong'],
  executablePath: ['the executable path', 'errors.field.executablePathRequired', 'errors.field.executablePathTooLong'],
  guestName: ['имя внешнего участника', 'errors.field.guestNameRequired', 'errors.field.guestNameTooLong'],  // i18n-exempt: older canonical text
};
function label(value, field, max = 200) {
  const [what, required, tooLong] = FIELDS[field];
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) failAs('invalid', `${what} is required`, required);
  if (text.length > max) failAs('invalid', `${what} is longer than ${max} characters`, tooLong, { max });
  return text;
}

/**
 * Open the manager on a data directory. `drivers` replaces the provider set (tests). With
 * ACHAT_EDITOR_FAKE=1 the provider `fake` is added: an agent without a model.
 */
export async function openManager({ home, application = null, language, drivers = null, env = process.env, pollMs = 2000 } = {}) {
  const installation = editorInstallation(application, home);
  const storage = new Storage(home, { language }).open();
  const set = drivers ?? { claude: claudeDriver(), codex: codexDriver(),
    opencode: opencodeDriver({ application: installation?.application, dataDir: storage.providerDir('opencode') }),
    ...(env.ACHAT_EDITOR_FAKE === '1' ? { fake: fakeDriver() } : {}) };
  return new Manager(storage, set, env, pollMs, installation);
}

class Manager {
  constructor(storage, drivers, env, pollMs, installation) {
    this.storage = storage; this.drivers = drivers; this.env = env; this.pollMs = pollMs;
    this.installation = installation;
    this.events = new EventEmitter();
    this.limits = new Limits(storage.paths.stateDir, () => this.events.emit('state', { chatId: null, scope: 'limits' }));
    this.tasks = new TaskStore(storage);
    this.teamLinks = new TeamService(this);
    this.progress = new TaskProgress(this);
    this.taskInputs = new TaskInputs(this);
    this.storage.onSidebarChanged = () => this.sidebarChanged();
    this.runtime = new Map();                // chatId -> { state, link, timer, pending, agents }
    this.removing = new Set();
    this.removalJobs = new Map();
    this.creating = new Map();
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
  get language() { return normalizeLanguage(this.catalog.settings.language); }

  openLink(chat) {
    const runtime = this.chatRuntime(chat.id);
    if (runtime.linkOpening) return runtime.linkOpening;
    const task = ChatLink.open(this.worker ??= new ChatWorker(this.installation), chat.store,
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

  project(id) { return this.catalog.projects.find(p => p.id === id) ?? failAs('not-found', `no such project: ${id}`, 'errors.lookup.noProject', { id }); }
  chat(id) { return this.catalog.chats.find(c => c.id === id) ?? failAs('not-found', `no such chat: ${id}`, 'errors.lookup.noChat', { id }); }
  agent(chat, id) { return chat.agents.find(a => a.id === id) ?? failAs('not-found', `no such agent in chat ${chat.id}: ${id}`, 'errors.lookup.noAgent', { chat: chat.id, id }); }

  chatRuntime(chatId) {
    if (!this.runtime.has(chatId)) this.runtime.set(chatId, { state: 'stopped', link: null, timer: null, pending: null, membershipTask: null, stopTask: null, agents: new Map() });
    return this.runtime.get(chatId);
  }

  agentRuntime(chatId, agentId) {
    const agents = this.chatRuntime(chatId).agents;
    if (!agents.has(agentId)) {
      let rosterContext = null;
      agents.set(agentId, { get rosterContext() { return rosterContext; },
        set rosterContext(needed) { rosterContext = needed ? Symbol('roster context') : null; }, state: 'stopped', session: null, turn: null, approvals: new Map(), tools: new Map(), queue: [], inChat: false, error: null,
        closing: false, deliveryTask: null, heldDelivery: null, acceptedDelivery: null, recheck: false, modelChange: null, modelStatus: null, permissionState: null, permissionTask: null, startTask: null });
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
        if (runtime.modelStorageCheck) {
          const { agentId, pair, revision, previous } = runtime.modelStorageCheck;
          const chat = this.chat(chatId), agent = this.agent(chat, agentId);
          if (this.savedModelSelection(chat, agent, previous, previous.revision ?? 0)) {
            Object.assign(agent, { model: previous.model, effort: previous.effort });
            Object.assign(chat, { updatedAt: previous.updatedAt, teamRevision: previous.revision });
          } else if (!this.savedModelSelection(chat, agent, pair, revision)) {
            return { ok: false, kind: 'unreadable', ...programField('detail', 'errors.modelSettings.savedUnconfirmed') };
          }
          runtime.modelStorageCheck = null;
        }
        for (const [agentId, live] of runtime.agents) {
          const change = live.modelChange;
          if (change?.result) {
            const chat = this.chat(chatId), agent = this.agent(chat, agentId);
            if (!this.savedModelSelection(chat, agent, change.pair, change.revision, { allowNewer: true }))
              return { ok: false, kind: 'unreadable', ...programField('detail', 'errors.modelSettings.savedUnconfirmed') };
          }
        }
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
          if (runtime.health.fault.interruptErrors.length) return { ok: false, kind: 'unreadable', definite: false, ...programField('detail', 'errors.storage.interruptPending') };
        }
        for (const journal of this.storage.openedJournals(chatId)) journal.recheck();
        for (const agent of this.chat(chatId).agents)
          this.storage.journals.get(`${chatId}/${agent.id}`)?.recoverInput();
        return { ok: true };
      },
      append: (agentId, type, data, at) => {
        const stored = this.storage.journal(chatId, agentId).append(type, data, at);
        const event = { ...stored, chatId, agentId };
        this.progress.observe(chatId, agentId, stored);
        // Neither derived accounting nor a notification may retry a durable append.
        try { this.taskInputs.observed(chatId, agentId, stored); }
        catch { this.progress.failures.add(chatId); }
        this.events.emit('event', event); return event;
      },
      changed: () => {
        if (runtime.health?.fault) this.modelStorageFault(runtime);
        this.changed(chatId);
      },
      suspend: definite => this.suspendStorage(chatId, definite),
      resumed: () => {
        const chat = this.catalog.chats.find(chat => chat.id === chatId);
        if (!chat) return;
        try { this.progress.ensure(chat); } catch { this.progress.failures.add(chatId); }
        for (const agent of chat.agents) {
          const live = this.agentRuntime(chatId, agent.id);
          if (live.acceptedDelivery) this.checkChat(chat, agent, true);
          if (runtime.state !== 'running') continue;
          if (live.modelChange?.result) this.finishModelSettings(chatId, agent.id, live.modelChange);
          else if (!this.drainInput(chatId, agent.id)) void this.checkChat(chat, agent, true);
        }
      },
    });
  }

  async suspendStorage(chatId, definite) {
    const runtime = this.chatRuntime(chatId);
    const interruptErrors = [];
    // Only the affected chat. Native bindings stay untouched, including after a forced close.
    await Promise.all([...runtime.agents].map(async ([agentId, live]) => {
      if (definite) {
        live.session?.stopInput?.();
        this.cancelModelSettings(live); this.cancelUnacceptedDelivery(live); live.modelStatus = null;
      }
      if (definite && live.queue.length) {
        const count = live.queue.length;
        runtime.health.fault.discardedInputs = (runtime.health.fault.discardedInputs ?? 0) + count;
        this.record(chatId, agentId, 'notice', { level: 'warning', code: 'storage-queue', ...programText('notices.storage.queueDiscarded', { count }) });
        this.taskInputs.discard(live);
      }
      const session = live.session;
      if (!session) return;
      if (live.turn || ['busy', 'waiting-approval'].includes(live.state)) {
        try {
          await bounded(Promise.resolve(session.interrupt()), 5000);
          if (!definite) {
            const end = Date.now() + 5000;
            while (live.session === session && (live.turn || ['busy', 'waiting-approval'].includes(live.state))) {
              if (Date.now() >= end) throw programError('errors.provider.stillRunning');
              await new Promise(resolve => setTimeout(resolve, 25));
            }
          }
        } catch (error) { interruptErrors.push({ agentId, ...errorField('detail', error) }); }
      }
      if (definite) {
        live.closing = true;
        if (!await this.closeSession(chatId, agentId, live, session)) return;
        if (live.session === session) live.session = null;
        live.state = 'stopped'; live.inChat = false; live.closing = false;
        live.turn = null; live.turnKey = null; live.approvals.clear(); live.tools.clear();
      }
    }));
    if (runtime.health.fault) runtime.health.fault.interruptErrors = interruptErrors;
    if (definite) {
      clearInterval(runtime.timer); runtime.timer = null;
      runtime.state = [...runtime.agents.values()].some(live => live.stopUnconfirmed) ? 'stopping' : 'stopped';
      if (runtime.state === 'stopped') this.storage.releaseChat(chatId);
    }
  }

  async retryStorage(chatId) {
    this.chat(chatId);
    const health = this.health(chatId);
    if (!health.fault) {
      try {
        health.require();
        for (const journal of this.storage.openedJournals(chatId)) journal.recheck();
      } catch (error) { health.fail(error); }
    }
    await health.retry();
    const chat = this.chat(chatId);
    await Promise.all(chat.agents.map(agent => {
      if (this.agentRuntime(chatId, agent.id).acceptedDelivery) return this.checkChat(chat, agent, true);
    }));
    return this.viewChat(this.chat(chatId));
  }

  // ---- views ---------------------------------------------------------------------------------

  viewChat(chat) {
    const runtime = this.chatRuntime(chat.id);
    return {
      id: chat.id, projectId: chat.projectId, name: chat.name, store: chat.store, state: runtime.state,
      ...(runtime.removing ? { removing: true } : {}),
      ...(runtime.unsettled && { teamUncertain:true }), ...(runtime.teamFlushWarning && {teamFlushWarning:true}),
      createdAt: chat.createdAt, updatedAt: chat.updatedAt, storageFault: this.storageView(runtime.health?.view() ?? null),
      teamRevision: chat.teamRevision ?? 0,
      ...(chat.control ? { control: clone(chat.control), controlConnected: this.controlSources.get(chat.control.source) === true } : {}),
      agents: chat.agents.map(agent => {
        const live = this.agentRuntime(chat.id, agent.id);
        const tokenUsage = this.storage.tokenSummary(chat.id, agent.id);
        const historyProblem = this.historyProblem(chat.id, agent.id);
        if (tokenUsage) {
          const model = live.configuredModel?.model ?? live.startedWith?.model;
          if (live.turn && live.turnContext !== undefined) tokenUsage.contextWindow = live.turnContext;
          else if (model && tokenUsage.contextWindow?.model && tokenUsage.contextWindow.model !== model)
            delete tokenUsage.contextWindow;
        }
        return { ...clone(agent), state: live.state, inChat: live.inChat, error: renderFields(this.language, { error: live.error, errorI18n: live.errorI18n }, ['error']).error, approvals: [...live.approvals.values()].map(approval => renderFields(this.language, clone(approval), ['title', 'detail'])),
          ...(live.runId && { taskGate: this.taskInputs.gate(chat, agent, live) }),
          ...(live.stopUnconfirmed ? { stopUnconfirmed: true } : {}),
          modelSettings: this.modelSettingsView(live),
          ...(tokenUsage ? { tokenUsage } : {}),
          ...(historyProblem ? { historyProblem } : {}),
          permissionState: this.permissionView(live.permissionState), permissionChanging: Boolean(live.permissionTask),
          selectedPermission: canonicalPermission(agent.provider, agent.permissions),
          permissionOptions: permissionOptions(agent.provider, live.session ? this.permissionView(live.permissionState)?.unavailable : {}) };
      }),
    };
  }

  modelSettingsView(live) {
    const change = live.modelChange;
    const block = live.session?.inputBlock?.();
    const state = change ?? (live.heldDelivery?.retryBlocked ? live.heldDelivery.failure : null) ?? live.modelStatus;
    const reason = block?.kind === 'input' || !state?.error ? block : state;
    return {
      status: block?.kind === 'input' ? 'unknown' : change?.status ?? (block ? 'failed' : state?.status ?? null),
      blocking: Boolean(change || block), unresolved: block?.kind === 'input' || change?.unresolved === true,
      canNextStart: !block && (!change || change.status === 'waiting' || (change.status === 'failed' && change.known)),
      accepted: live.session && block?.kind !== 'model' ? live.configuredModel ?? null : null, observed: live.observedModel ?? null,
      startedWith: live.startedWith ?? null, forcedEffort: live.session?.forcedEffort?.() ?? null,
      error: renderFields(this.language, { error: reason?.error, errorI18n: reason?.errorI18n }, ['error']).error ?? null,
    };
  }

  /** The permission state of a session for a person: a reason the program wrote is read in the installation language. */
  permissionView(state) {
    if (!state) return null;
    const { unavailableI18n = {}, ...view } = clone(state);
    for (const [mode, i18n] of Object.entries(unavailableI18n))
      if (typeof view.unavailable?.[mode] === 'string') view.unavailable[mode] = renderStored(this.language, i18n, view.unavailable[mode]);
    return view;
  }


  /** The storage fault of a chat for a person: its own reason and its interruption problems in the installation language. */
  storageView(fault) {
    if (!fault) return null;
    const view = renderFields(this.language, fault, ['detail']);
    if (Array.isArray(fault.interruptErrors)) view.interruptErrors = fault.interruptErrors.map(item => renderFields(this.language, item, ['detail']));
    return view;
  }

  snapshot() {
    if (this.storage.sidebarUnknown) {
      try { this.storage.reconcileSidebar(); } catch { /* The snapshot can still show the last known value. */ }
    }
    return { schema: SCHEMA, language: this.language, appearance: normalizeAppearance(this.catalog.settings.appearance),
      ...(this.removalJobs.size ? { removals: [...this.removalJobs.values()].map(job => clone(job.result)) } : {}),
      sidebar: normalizeSidebar(this.catalog.settings.sidebar), ...(this.storage.sidebarUnknown ? { sidebarStatus: 'unknown' } : {}), projects: clone(this.catalog.projects), chats: this.catalog.chats.map(chat => this.viewChat(chat)), problems: (this.storage.problems ?? []).map(problem => renderFields(this.language, clone(problem), ['detail'])) };
  }

  changed(chatId = null) { this.events.emit('state', { chatId }); }
  sidebarChanged() { this.events.emit('state', { chatId: null, scope: 'sidebar' }); }

  configureSidebar(changes) {
    const problem = sidebarProblem(changes);
    if (problem) failKey('invalid', problem);
    if (this.storage.sidebarUnknown) this.storage.reconcileSidebar();
    const settings = this.catalog.settings, previous = settings.sidebar;
    const base = normalizeSidebar(previous), next = { ...base, ...changes };
    if (next.width === base.width && next.collapsed === base.collapsed) return base;
    settings.sidebar = next;
    try { this.storage.saveSettings(); }
    catch (error) {
      if (previous === undefined) delete settings.sidebar;
      else settings.sidebar = previous;
      try { this.storage.reconcileSidebar(); }
      catch { this.storage.sidebarUnknown = true; }
      const status = this.storage.sidebarUnknown ? { sidebarStatus: 'unknown' } : { sidebar: normalizeSidebar(settings.sidebar) };
      error.details = { ...error.details, ...status };
      throw error;
    }
    this.sidebarChanged();
    return { ...next };
  }

  configureLanguage(changes) {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes) || Object.keys(changes).some(key => key !== 'language') || !['ru', 'en'].includes(changes.language))
      failKey('invalid', 'settings.language.invalid');
    const { language } = changes;
    const previous = this.catalog.settings.language;
    this.catalog.settings.language = language;
    try { this.storage.saveSettings(); }
    catch (error) {
      if (previous === undefined) delete this.catalog.settings.language;
      else this.catalog.settings.language = previous;
      error.i18n = { key: 'settings.language.unavailable', params: { reason: error.message } };
      throw error;
    }
    this.changed();
    return { language };
  }

  configureAppearance(changes) {
    const problem = appearanceProblem(changes);
    if (problem) throw new EditorError('invalid', problem.message, { field: problem.field }, problem.i18n);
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

  tokenHistory(chatId, agentId, before, all = false, unassigned = false, revision = null) {
    const chat = this.chat(chatId), agent = this.agent(chat, agentId);
    this.storage.inspectHistory(chatId, agentId);
    let tasks;
    try { this.progress.sync(chat, agent); tasks = this.tasks.read(this.project(chat.projectId), chat).data; }
    catch (error) { if (unassigned) throw error; }
    if (revision !== null && String(tasks?.revision) !== revision) failKey('conflict', 'errors.tasks.changed');
    const page = usagePage(this.storage.journal(chatId, agentId), chat, agent, before, all, this.language, tasks, unassigned);
    const problem = this.historyProblem(chatId, agentId);
    return { ...page, ...(problem ? { problem } : {}) };
  }

  historyProblem(chatId, agentId) {
    const problem = this.storage.journalProblem(chatId, agentId);
    return problem && renderStored(this.language, problem.i18n, problem.message);
  }

  /** Stored events of one agent: after `after`, at most `limit`; with `tail`, the last `tail` of them. */
  history(chatId, agentId, { after = 0, limit = 500, tail = null, through } = {}) {
    this.agent(this.chat(chatId), agentId);
    const { events, last } = this.storage.journal(chatId, agentId).read({ after, limit, tail, through });
    const problem = this.historyProblem(chatId, agentId);
    return { events: events.map(e => ({ seq: e.seq, at: e.at, chatId, agentId, type: e.type, data: e.data })), last,
      ...(problem ? { problem } : {}) };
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
      } catch (error) {
        const failure = describeError(error);
        info = { ok: false, error: failure.text, ...(failure.i18n ? { errorI18n: failure.i18n } : {}) };
      }
      found[driver.id] = { id: driver.id, label: driver.label, ok: false, error: null, executable: null, version: null, permissions: PERMISSIONS,
        permissionOptions: permissionOptions(driver.id), models: [], ...info };
    }));
    let dirty = false;
    for (const provider of Object.values(found)) {
      if (!provider.ok || !provider.executable || saved[provider.id]?.path === provider.executable) continue;
      saved[provider.id] = { path: provider.executable, source: saved[provider.id]?.source === 'explicit' ? 'explicit' : 'detected' };
      dirty = true;
    }
    if (dirty) {
      this.catalog.settings.executables = saved;
      try { this.storage.saveSettings(); }
      catch (error) {
        // The current Manager can use the executable while the settings write waits for reconciliation.
        if (error.details?.sidebarStatus !== 'unknown') throw error;
      }
    }
    for (const p of ['codex', 'claude', 'opencode']) {
      if (this.found && this.found[p]?.executable !== found[p]?.executable) this.limits.invalidate(p);
    }
    const initial = !this.found;
    this.found = found;
    if (initial || refresh) this.refreshLimits();
    return Object.values(found).map(clone);
  }

  refreshLimits(only = null) {
    for (const p of ['codex', 'opencode']) {
      const info = this.found?.[p], driver = this.drivers[p];
      if ((only && only !== p) || !info?.ok || !driver?.readLimits) continue;
      this.limits.refresh(p, () => driver.readLimits({ executable: info.executable, env: this.env }));
    }
  }

  /** Name the executable of a provider explicitly (`null` returns to detection), then look again. */
  async configure({ executables = {} } = {}) {
    const saved = { ...this.catalog.settings.executables };
    for (const [id, file] of Object.entries(executables)) {
      if (!this.drivers[id]) failAs('invalid', `unknown provider: ${id}`, 'errors.provider.unknown', { id });
      if (file === null) delete saved[id];
      else saved[id] = { path: path.resolve(label(file, 'executablePath', 1000)), source: 'explicit' };
    }
    if (this.storage.sidebarUnknown) this.storage.reconcileSidebar();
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
    if (this.closed || this.closing) failAs('conflict', 'the manager is closed', 'errors.program.closing');
    if (!AGENT_ID.test(source ?? '') || !AGENT_ID.test(agentId ?? '')) failKey('invalid', 'errors.control.badSource');
    const home = this.storage.checkHome();
    if (!home.ok) failNested('storage-unavailable', 'errors.home.unavailable', { path: this.storage.paths.home, detail: home.detail }, { detail: home.detailI18n }, home);
    const matches = this.catalog.chats.filter(c => c.control?.source === source);
    if (matches.length > 1) failKey('conflict', 'errors.control.duplicateChats', { folders: matches.map(c => c.dir).join('; ') });
    let chat = matches[0] ?? this.catalog.chats.find(c => c.id === chatId);
    if (chat) {
      const found = this.storage.checkChat(chat.id), runtime = this.chatRuntime(chat.id);
      if (found.kind === 'missing' && found.definite && runtime.state === 'stopped' && !runtime.membershipTask && !runtime.pending) {
        const parent = this.project(chat.projectId), parentState = this.storage.checkProject(parent.id);
        const removeParent = parentState.kind === 'missing' && parentState.definite;
        if (!parentState.ok && (!removeParent || this.catalog.chats.some(c => c.projectId === parent.id && c.id !== chat.id)))
          failNested('storage-unavailable', 'errors.project.unavailable', { folder: parent.dir, detail: parentState.detail }, { detail: parentState.detailI18n }, parentState);
        this.storage.removeChat(chat.id); // Surviving files are retained, never overwritten.
        runtime.health?.close(); this.runtime.delete(chat.id);
        if (removeParent) this.storage.removeProject(parent.id);
        chat = null;
      }
    }
    if (chat) {
      this.storage.guardChat(chat.id);
      if (chat.control && chat.control.source !== source) failKey('conflict', 'errors.control.otherSource');
      if (chat.control && chat.control.agentId !== agentId) failKey('conflict', 'errors.control.agentChanged');
      if (chat.agents.length !== 1 || chat.agents[0].id !== agentId)
        failKey('conflict', 'errors.control.teamChanged');
      const project = this.project(chat.projectId);
      if (this.catalog.projects.some(p => p.kind === 'control' && p.id !== project.id))
        failKey('conflict', 'errors.control.groupElsewhere', { folders: this.catalog.projects.filter(p => p.kind === 'control' || p.id === project.id).map(p => p.dir).join('; ') });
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
    if (groups.length > 1) failKey('conflict', 'errors.control.duplicateGroups', { folders: groups.map(p => p.dir).join('; ') });
    let project = groups[0] ?? this.catalog.projects.find(p => p.id === projectId);
    const problems = chatId ? this.storage.problems.filter(p => {
      if (p.missingDescriptor || !['damaged-descriptor', 'unknown-schema', 'duplicate-id'].includes(p.kind)) return false;
      const relative = project && path.relative(project.dir, p.path);
      return p.ids?.some(id => id === chatId || id === projectId)
        || (project && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
        || (!project && samePath(path.dirname(p.path), this.storage.paths.projectsDir));
    }) : [];
    if (problems.length) failKey('storage-unavailable', 'errors.control.unreadableFolders', { folders: problems.map(p => p.path).join('; ') });
    // i18n-exempt: the name of a data entity; the window shows the group by its kind, and names are not translated later
    if (!project) project = this.storage.createProject({ name: 'Управление программой', paths }, { kind: 'control' });
    else if (project.kind !== 'control') {
      project.kind = 'control';
      try { this.storage.saveProject(project.id); } catch (error) { delete project.kind; throw error; }
    }
    // Only this internal contract marks a participant's name as the program's own (see team()).
    const team = this.team([agent]);
    if (agent.defaultName === true) team[0].defaultName = true;
    chat = await this.storage.createChat({ projectId: project.id, name, agents: team }, {
      control: { source, agentId },
      createStore: (root, id) => ChatLink.create(this.worker ??= new ChatWorker(this.installation), root, { chatId: id }),
    });
    this.chatRuntime(chat.id).link = await this.openLink(chat);
    this.changed(chat.id);
    return this.viewChat(chat);
  }

  saveProject({ id = null, name, paths } = {}) {
    if (this.removing.has(id)) failKey('conflict', 'errors.removal.changed');
    if (!Array.isArray(paths) || !paths.length) failAs('invalid', 'a project needs at least one folder', 'errors.project.noFolders');
    const folders = [...new Set(paths.map(p => path.resolve(label(p, 'folderPath', 1000))))];
    const missing = folders.filter(dir => !isDirectory(dir));
    if (missing.length) failAs('invalid', `not a folder: ${missing.join(', ')}`, 'errors.project.notFolder', { folders: missing.join(', ') }, { missing });
    if (id) {
      const current = this.project(id);
      if (current.kind === 'control') failKey('conflict', 'errors.control.groupManaged');
      const changedRoots = current.paths.length !== folders.length || current.paths.some((folder, index) => !samePath(folder, folders[index]));
      if (changedRoots && this.catalog.chats.some(chat => chat.projectId === id && this.chatRuntime(chat.id).state !== 'stopped'))
        failKey('conflict', 'errors.project.stopForFolders');
    }
    const fields = { name: label(name, 'projectName'), paths: folders, updatedAt: now() };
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
    if (this.removing.has(id)) failKey('conflict', 'errors.removal.changed');
    if (this.project(id).kind === 'control') failKey('conflict', 'errors.control.groupRemove');
    if (this.catalog.chats.some(chat => chat.projectId === id)) failAs('conflict', 'the project still has chats', 'errors.project.hasChats');
    if (this.creating.has(id) || this.closing || this.closed) failKey('conflict', 'errors.removal.changed');
    const project = this.project(id);
    verifyProjectTasks(this, project, projectTasks(this, project, []));
    const removed = this.storage.removeProject(id);
    this.changed();
    return removed;
  }

  /** Validated team in tab order: the coordinator first. An agent that keeps its id and provider keeps its session. */
  team(list, previous = []) {
    if (!Array.isArray(list) || !list.length) failAs('invalid', 'a chat needs at least one agent', 'errors.team.noAgents');
    const seen = new Set();
    const agents = list.map((raw, index) => {
      const id = String(raw?.id ?? '').trim();
      if (!AGENT_ID.test(id)) failAs('invalid', `agent ${index + 1}: the id must be lowercase latin letters, digits and hyphens, up to 32 characters`, 'errors.team.badId', { number: index + 1 });
      if (seen.has(id)) failAs('invalid', `the agent id is used twice: ${id}`, 'errors.team.duplicateId', { id });
      seen.add(id);
      const provider = String(raw.provider ?? '');
      if (!this.drivers[provider]) failAs('invalid', `agent ${id}: unknown provider ${provider || '(none)'}`,
        provider ? 'errors.team.unknownProvider' : 'errors.team.noProvider', { id, provider });
      const model = String(raw.model ?? '').trim();
      if (!model) failAs('invalid', `agent ${id}: a model is required`, 'errors.team.noModel', { id });
      const permissions = raw.permissions ?? (provider === 'opencode' ? 'ask' : 'full');
      if (!validPermission(provider, permissions)) failAs('invalid', `agent ${id}: unsupported permissions for ${provider}`, 'errors.team.badPermissions', { id, provider });
      const old = previous.find(agent => agent.id === id);
      let paths = null;
      if (raw.paths != null) {
        const problem = folderListProblem(raw.paths);
        if (problem) failKey('invalid', problem, { name: raw.name || id }, { agentId: id });
        paths = [...new Set(raw.paths.map(p => path.resolve(label(p, 'folderPath', 1000))))];
        const missing = paths.filter(dir => !isDirectory(dir));
        if (missing.length) failKey('invalid', 'errors.agent.foldersMissing', { name: raw.name || id, folders: missing.join(', ') }, { agentId: id, missing });
      }
      const name = String(raw.name ?? '').trim() || id;
      // The program's own name of a participant (defaultName) stays the program's while the name is unchanged. An
      // explicit rename makes it the owner's, even to the same text (defaultName: false). No client can set the mark.
      const defaultName = old?.defaultName === true && raw.defaultName !== false && name === old.name;
      return { id, name, ...(defaultName ? { defaultName } : {}), provider, model, effort: raw.effort ? String(raw.effort) : null,
        prompt: String(raw.prompt ?? ''), coordinator: Boolean(raw.coordinator), permissions, paths,
        generation: old && old.provider === provider ? old.generation ?? randomUUID() : randomUUID(),
        session: old?.session ?? null };
    });
    const coordinators = agents.filter(agent => agent.coordinator);
    if (coordinators.length > 1) failAs('invalid', 'only one agent can be the coordinator', 'errors.team.oneCoordinator');
    if (!coordinators.length) agents[0].coordinator = true;
    return [...agents.filter(agent => agent.coordinator), ...agents.filter(agent => !agent.coordinator)];
  }

  /** Create a stopped chat with its message store. Starting it is a separate call. */
  async createChat({ projectId, name, agents, creationOperation } = {}) {
    if (this.project(projectId).kind === 'control') failKey('conflict', 'errors.control.chatCreate');
    if (this.removing.has(projectId)) failKey('conflict', 'errors.removal.changed');
    this.creating.set(projectId, (this.creating.get(projectId) ?? 0) + 1);
    try {
      const chat = await this.storage.createChat({ projectId, name: label(name, 'chatName'), agents: this.team(agents), creationOperation },
        { createStore: (root, chatId) => ChatLink.create(this.worker ??= new ChatWorker(this.installation), root, { chatId }) });
      const link = await this.openLink(chat);
      this.chatRuntime(chat.id).link = link;
      this.changed(chat.id);
      return this.viewChat(chat);
    } finally {
      const count = this.creating.get(projectId) - 1;
      if (count) this.creating.set(projectId, count);
      else this.creating.delete(projectId);
    }
  }

  verifyTeam(id) {
    const chat = this.chat(id), runtime = this.chatRuntime(id);
    if (runtime.unsettled) {
      if (runtime.membershipTask || runtime.removing || runtime.state !== 'stopped') failKey('conflict','errors.removal.changed');
      settleTeam(this,chat,runtime);
      this.changed(id);
    }
    return this.viewChat(chat);
  }

  updateChat(id, { name = undefined, agents = undefined, teamRevision = undefined } = {}, exportAgentIds = []) {
    const managed = this.chat(id).control;
    if (this.chatRuntime(id).unsettled || this.chatRuntime(id).membershipTask) failKey('conflict','errors.removal.changed');
    if (this.chatRuntime(id).removing) failKey('conflict', 'errors.removal.changed');
    if (!Array.isArray(exportAgentIds) || (exportAgentIds.length && (!agents || !Number.isSafeInteger(teamRevision) || managed)))
      failKey('invalid', 'errors.team.invalidExport');
    if (managed && agents !== undefined && (!Array.isArray(agents) || agents.length !== 1 || agents[0]?.id !== managed.agentId))
      failKey('conflict', 'errors.control.teamManaged');
    if (agents !== undefined && this.chatRuntime(id).state !== 'stopped') failAs('conflict', 'the team can be changed only while the chat is stopped', 'errors.team.stopFirst');
    if (agents !== undefined) return this.changeTeam(id, async (chat, runtime, link) => {
      if (teamRevision !== undefined && teamRevision !== (chat.teamRevision ?? 0)) failKey('conflict', 'errors.team.changedElsewhere');
      if (runtime.state !== 'stopped') failAs('conflict', 'the team can be changed only while the chat is stopped', 'errors.team.stopFirst');
      const next = this.team(agents, chat.agents);
      for (const agent of next) if (!chat.agents.some(old => old.id === agent.id)) this.requireNewId(chat, agent.id);
      const removed = chat.agents.filter(a => !next.some(kept => kept.id === a.id));
      const requested = removed.filter(agent => exportAgentIds.includes(agent.id));
      if (requested.length !== exportAgentIds.length) failKey('invalid', 'errors.team.invalidExport');
      if (removed.length && chat.formerAgents !== undefined && !Array.isArray(chat.formerAgents))
        failKey('conflict', 'errors.removal.changed');
      const title = name === undefined ? undefined : label(name, 'chatName');
      // Only an explicit export request creates files. Ordinary removals
      // retain the existing journals and commit former names with the roster.
      // A provider change can retire a generation without removing its ID.
      const retiring = chat.agents.some(a => !next.some(b => b.id === a.id && b.generation === a.generation));
      if (retiring) {
        await this.teamLinks.refresh(chat, { final: true });
        this.requireTeamChange(chat, runtime);
        this.progress.ensure(chat);
      }
      const tasks = retiring && this.tasks.read(this.project(chat.projectId), chat);
      const ctx = removed.length && observeTeam(this.storage,chat);
      const proofs = ctx && await teamProofs(ctx,chat,removed,tasks);
      const archives = [];
      for (const agent of removed) {
        if (requested.includes(agent)) {
          archives.push(await exportMemberHistory(this.storage, this.project(chat.projectId), chat, agent, this.language));
        } else await verifyMemberHistory(this.storage, chat, agent);
        this.requireTeamChange(chat, runtime);
        if (runtime.state !== 'stopped' || (teamRevision !== undefined && teamRevision !== (chat.teamRevision ?? 0))) failKey('conflict', 'errors.team.changedElsewhere');
      }
      if (tasks && this.tasks.read(this.project(chat.projectId), chat) !== tasks) failKey('conflict', 'errors.removal.changed');
      if (ctx) {
        await commitTeam(ctx,chat,()=>{
          this.requireTeamChange(chat,runtime);
          if (runtime.state !== 'stopped' || this.tasks.read(this.project(chat.projectId),chat) !== tasks)
            failKey('conflict','errors.removal.changed');
          const updatedAt = now();
          saveTeam(this,chat,runtime,{...chat,agents:next,name:title ?? chat.name,updatedAt,
            teamRevision:(chat.teamRevision ?? 0)+1,
            formerAgents:[...(chat.formerAgents ?? []),...former(ctx,chat,proofs,updatedAt)]},ctx);
        });
      } else {
        const previous = { ...chat, teamRevision:chat.teamRevision ?? 0 };
        chat.agents = next; if (title !== undefined) chat.name = title; chat.updatedAt = now();
        chat.teamRevision = (chat.teamRevision ?? 0) + 1;
        try { this.storage.saveChat(id); } catch (error) { Object.assign(chat,previous); throw error; }
      }
      this.changed(id);
      return { ...this.viewChat(chat), ...(archives.length ? { archives } : {}) };
    });
    const chat = this.chat(id);
    const runtime = this.chatRuntime(id);
    const previous = { ...chat };
    if (name !== undefined) chat.name = label(name, 'chatName');
    chat.updatedAt = now();
    try { this.storage.saveChat(id); } catch (error) { Object.assign(chat, previous); throw error; }
    for (const agent of chat.agents) agent.session ??= this.storage.bindingOf(id, agent.id);
    for (const agentId of [...runtime.agents.keys()]) if (!chat.agents.some(a => a.id === agentId)) runtime.agents.delete(agentId);
    this.changed(id);
    return this.viewChat(chat);
  }

  requireTeamChange(chat, runtime) {
    if (runtime.unsettled) failKey('conflict','errors.removal.changed');
    if (runtime.removing) failKey('conflict', 'errors.removal.changed');
    if (this.closed || this.closing || this.chat(chat.id) !== chat) failAs('conflict', 'the manager or chat is closing', 'errors.chat.closing');
    this.health(chat.id).require();
    if (!['stopped', 'running'].includes(runtime.state)) failKey('conflict', 'errors.chat.waitStartStop');
  }

  requireNewId(chat, id) {
    if (chat.formerAgents?.some(a => a.id === id) || chat.agents.some(a => a.id === id) || this.storage.bindingOf(chat.id, id) || this.storage.hasJournal(chat.id, id))
      failKey('conflict', 'errors.team.idTaken', { id });
  }

  changeTeam(id, operation) {
    const chat = this.chat(id), runtime = this.chatRuntime(id);
    this.requireTeamChange(chat, runtime);
    if (runtime.membershipTask || [...runtime.agents.values()].some(live => live.modelChange))
      failKey('conflict', 'errors.team.changing');
    const task = (async () => {
      const link = runtime.link ??= await this.openLink(chat);
      this.requireTeamChange(chat, runtime);
      return operation(chat, runtime, link);
    })();
    runtime.membershipTask = task;
    return task.finally(() => { if (runtime.membershipTask === task) runtime.membershipTask = null; this.changed(id); });
  }

  addAgent(id, spec) {
    if (this.chat(id).control) failKey('conflict', 'errors.control.addMember');
    return this.changeTeam(id, async (chat, runtime, link) => {
      if (spec?.coordinator) failKey('invalid', 'errors.team.coordinator');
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
    if (runtime.removing) failKey('conflict', 'errors.removal.changed');
    this.health(chatId).require();
    if (runtime.state !== 'running') failKey('not-running', 'errors.chat.notRunning');
    const live = this.agentRuntime(chatId, agentId);
    if (live.state === 'needs-recovery') failKey('conflict', 'errors.session.needsRecovery');
    if (!['failed', 'stopped'].includes(live.state) || live.session || live.startTask) failKey('conflict', 'errors.agent.alreadyRunning');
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
    if (chat.control) failKey('conflict', 'errors.guest.controlChat');
    const link = runtime.link ??= await this.openLink(chat);
    name = label(name, 'guestName').normalize('NFC');
    if (name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) failKey('invalid', 'errors.guest.name');
    // Generating instructions does not join or launch a session.
    const ids = new Set((await link.participants()).map(row => row.id));
    const preferred = name.toLowerCase();
    let id = AGENT_ID.test(preferred) && !ids.has(preferred) && !chat.agents.some(agent => agent.id === preferred) ? preferred : null;
    if (!id) do { id = newId('guest'); } while (ids.has(id) || chat.agents.some(agent => agent.id === id));
    return { id, name, text: link.invitation({ project: this.project(chat.projectId), chat, id, name }), stopped: runtime.state === 'stopped' };
  }

  async disconnectGuest(chatId, id) {
    const chat = this.chat(chatId), runtime = this.chatRuntime(chatId);
    if (!AGENT_ID.test(id) || chat.agents.some(agent => agent.id === id)) failKey('invalid', 'errors.guest.notGuest');
    const link = runtime.link ??= await this.openLink(chat);
    const result = await link.disconnectGuest(id);
    this.changed(chatId); return result;
  }

  removeConfirmed(kind, id, expected) { return removeConfirmed(this, kind, id, expected); }
  removalAction(id, action) { return removalAction(this, id, action); }

  deleteChat(id) {
    if (this.chatRuntime(id).unsettled) failKey('conflict','errors.removal.changed');
    if (this.chat(id).control) failKey('conflict', 'errors.control.chatRemove');
    if (this.chatRuntime(id).removing) failKey('conflict', 'errors.removal.changed');
    if (this.chatRuntime(id).state !== 'stopped' || this.chatRuntime(id).membershipTask) failAs('conflict', 'stop the chat and finish changing its team before deleting it', 'errors.chat.stopBeforeDelete');
    const chat = this.chat(id), project = this.project(chat.projectId);
    if (this.removing.has(project.id) || this.closing || this.closed) failKey('conflict', 'errors.removal.changed');
    this.progress.ensure(chat);
    const tasks = this.tasks.read(project, chat);
    if (this.tasks.read(project, chat) !== tasks) failKey('conflict', 'errors.removal.changed');
    const removed = this.storage.removeChat(id);
    this.chatRuntime(id).health?.close();
    this.runtime.delete(id);
    this.changed(id);
    return removed;
  }

  // ---- running a chat ------------------------------------------------------------------------

  /** Start or resume every agent of the chat. A failing agent shows in its own state, not as a rejection. */
  startChat(id) {
    if (this.closed || this.closing) failAs('conflict', 'the manager is closed', 'errors.program.closing');
    const chat = this.chat(id);
    const project = this.project(chat.projectId);
    const runtime = this.chatRuntime(id);
    if (runtime.unsettled || runtime.state === 'stopping' || runtime.membershipTask || runtime.removing) failKey('conflict', 'errors.chat.busy');
    if (runtime.pending) return runtime.pending;
    if (runtime.state === 'running') return Promise.resolve(this.viewChat(chat));
    runtime.state = 'starting';
    this.changed(id);
    runtime.pending = (async () => {
      try {
        await this.health(id).retry();
        this.storage.holdChat(id);
        if (chat.bindings !== 'ok') {
          for (const agent of chat.agents) agent.session ??= { recoveryRequired: true, ...programField('reason', 'errors.session.bindingsLost') };
        }
        runtime.link = await this.openLink(chat);
        await this.discover();
        await Promise.all(chat.agents.map(agent => this.startAgent(chat, project, agent, { fresh: false })));
        if (this.health(id).fault?.phase === 'stopped') return this.viewChat(chat);
        runtime.timer ??= setInterval(() => this.tick(id), this.pollMs);
        runtime.timer.unref?.();
        runtime.state = 'running';
        this.teamLinks.schedule(chat);
      } catch (error) {
        runtime.state = [...runtime.agents.values()].some(agent => agent.session) ? 'running' : 'stopped';
        if (runtime.state === 'stopped') this.storage.releaseChat(id);
        throw error;
      } finally { runtime.pending = null; this.changed(id); }
      return this.viewChat(chat);
    })();
    return runtime.pending;
  }

  setFailed(chatId, agentId, live, state, reason, i18n = null) {
    revoke(live);
    live.session = null; live.inChat = false; live.state = state; live.error = reason;
    live.errorI18n = i18n;
    this.record(chatId, agentId, 'session', { state, reason, ...(i18n ? { reasonI18n: i18n } : {}) });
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
    live.state = 'starting'; live.error = null; live.errorI18n = null; live.closing = false; live.turn = null; live.approvals.clear();
    live.permissionState = null;
    live.modelStatus = null; live.configuredModel = null; live.observedModel = null; live.startedWith = null;
    this.changed(chat.id);


    const provider = this.found?.[agent.provider];
    if (!driver || !provider?.ok) {
      return this.setFailed(chat.id, agent.id, live, 'failed', ...failedWith(provider?.error != null ? { text: provider.error, i18n: provider.errorI18n }
        : describedText(`provider ${agent.provider} is not available on this machine`, 'errors.provider.notAvailable', { provider: agent.provider })));
    }
    const resume = fresh ? null : agent.session?.id ?? null;
    if (fresh && agent.session?.chatInput && !agent.session.chatInput.rejected)
      return this.setFailed(chat.id, agent.id, live, 'failed', ...failedWith(programText('errors.agent.pendingReceipt')));
    const bindingProblem = fresh ? null : resumeProblemText(chat, project, agent, this.storage.chatDir(chat.id));
    if (bindingProblem) return this.setFailed(chat.id, agent.id, live, 'needs-recovery', ...failedWith(bindingProblem));
    const folders = agentFolders(project, agent);
    const cwd = resume ? agent.session.cwd : folders[0];
    const missing = folders.filter(dir => !isDirectory(dir));
    if (missing.length) {
      return this.setFailed(chat.id, agent.id, live, 'failed', ...failedWith(programText('errors.agent.foldersMissingAtStart', { folders: missing.join(', ') })));
    }
    // The participant is registered in the chat while the provider process starts: both take seconds.
    const joining = link.join(agent.id, { name: agent.name, role: ChatLink.role(agent, driver.label), harness: `editor:${agent.provider}` }).then(value => ({ value }), error => ({ error }));
    let session = null;
    try {
      live.limitSource = this.limits.register(agent.provider);
      live.runId = randomUUID();
      const contextEnv = this.teamLinks.open(chat, agent, live, link);
      session = driver.open({
        ...(agent.provider === 'opencode' ? { profileId: resume ? agent.session.profileId : null } : {}),
        executable: provider.executable, cwd, addDirs: [...new Set([...folders.filter(dir => !samePath(dir, cwd)), chat.store])], model: agent.model, effort: agent.effort,
        permissions: agent.permissions, instructions: link.instructions({ project, chat, agent, cwd }), resume,
        env: providerEnv(this.env, { ACHAT_HOME: chat.store, ...contextEnv }), dataDir: this.storage.providerDir(driver.id),
      }, (type, data) => this.onDriver(chat, agent, session, type, data));
      live.session = session;
      live.taskBoundary = 0;
      live.turnKey = null;
      live.receipts = new Map();
      const [info, joined] = await Promise.all([session.ready, joining, live.taskChannel?.ready]);
      if (live.session !== session) return;                       // stopped while starting
      if (live.closing || !['starting', 'running'].includes(this.chatRuntime(chat.id).state)) return;
      if (!info.sessionId || (resume && info.sessionId !== resume) ||
          (agent.provider === 'opencode' && (!info.profileId || (resume && info.profileId !== agent.session.profileId)))) {
        if (!await this.closeSession(chat.id, agent.id, live, session)) return;
        return this.setFailed(chat.id, agent.id, live, 'needs-recovery', ...failedWith(programText('errors.session.otherNumber')));
      }
      if (joined.error) {
        this.coreFailure(chat.id, joined.error);
        if (!await this.closeSession(chat.id, agent.id, live, session)) return;
        return this.setFailed(chat.id, agent.id, live, 'failed', ...failedWith(describedText(`the agent could not join the chat: ${joined.error.message}`, 'errors.agent.joinFailed', { detail: joined.error.message })));
      }
      live.inChat = true;
      // Prepare the first context during startup, never on the owner's input path.
      await link.membership(agent.id);
      if (live.session !== session || live.closing) return;
      const origin = resume ? 'resumed' : fresh ? 'recovered' : 'new';
      const previous = agent.session;
      const observed = data => this.record(chat.id, agent.id, 'input-status', data);
      if (agent.provider === 'opencode') {
        live.fingerprint = sessionFingerprint(chat, agent, session, info);
        if (resume) rememberOpenCodeInputs(live, this.storage.journal(chat.id, agent.id), live.fingerprint, observed, previous.chatInput?.inputId);
      }
      if (resume && previous.chatInput) {
        const pending = previous.chatInput;
        if (agent.provider !== 'opencode' || pending.sessionId !== resume || pending.generation !== agent.generation ||
            pending.profileId !== info.profileId || !/^msg_[0-9a-f-]{36}$/.test(pending.inputId) ||
            !/^b[0-9a-f]{10}$/.test(pending.token) || typeof pending.inline !== 'boolean')
          throw programError('errors.agent.pendingReceipt');
        if (!pending.rejected) {
          const receipt = await session.lookupInput(pending.inputId);
          if (live.session !== session || live.closing) return;
          if (!matchesReceipt(pending, receipt)) throw programError('errors.agent.pendingReceipt');
          const saved = live.receipts.get(pending.inputId);
          if (saved && !saved.admitted) observed({ ...saved, status: 'admitted' });
          // markInline is idempotent. Leave the durable receipt in place if marking or saving fails.
          await link.delivered(agent.id, pending);
          if (live.session !== session || live.closing) return;
          delete previous.chatInput;
          live.acceptedDelivery = null;
        }
      }
      agent.session = sessionBinding({ chat, project, agent, root: this.storage.chatDir(chat.id), cwd, info, origin, previous });
      // i18n-exempt: context for the model, not a text of the window
      if (joined.value.hasHistory) agent.session.contextPending = `Чат уже идёт: до подключения было сообщений: ${joined.value.historyCount}. Они не являются новыми поручениями тебе. История: ${link.launcher} thread --limit 30; ${link.launcher} show <id>; ${link.launcher} thread --summary. Старые поручения выполняй только после согласования с координатором.`;
      live.rosterContext = true;
      try { this.storage.saveBindings(chat.id, { recover: fresh }); }
      catch (error) {
        agent.session = previous;
        const found = this.storage.checkChat(chat.id);
        this.health(chat.id).fail(found.ok ? { kind: 'unreadable', detail: error.message, detailI18n: error.i18n } : found);
        throw error;
      }
      live.state = 'idle';
      live.startedWith = { model: info.model ?? agent.model, effort: agent.effort ?? null };
      this.record(chat.id, agent.id, 'session', { state: 'idle', origin, model: info.model, effort: agent.effort, provider: agent.provider, runId: live.runId });
      this.changed(chat.id);
      if (agent.session.initialInputPending && agent.prompt.trim()) {
        await this.dispatch(chat.id, agent.id, { inputId: newId('in'), source: 'system', systemKind: 'initial-prompt', text: agent.prompt });
      } else if (origin === 'recovered') {
        await this.dispatch(chat.id, agent.id, { inputId: newId('in'), source: 'system', systemKind: 'recovery', text: this.recoveryText(chat, agent, link, previous) });
      } else this.checkChat(chat, agent, true);
    } catch (error) {
      if (session && live.session !== session) return;
      if (live.closing || this.chatRuntime(chat.id).state === 'stopping') return;
      if (session) {
        live.closing = true;
        if (!await this.closeSession(chat.id, agent.id, live, session)) return;
        live.closing = false;
      }
      const lost = resume && error.code === 'resume-failed';
      this.setFailed(chat.id, agent.id, live, lost ? 'needs-recovery' : 'failed', error.message, describeError(error).i18n);
    }
  }

  recoveryText(chat, agent, link, previous) {
    // i18n-exempt-begin: the recovery prompt for the model
    const base = this.storage.journalFile(chat.id, agent.id);
    return [
      `Прежняя сессия участника «${agent.id}» не восстановилась${previous?.id ? ` (её номер у провайдера: ${previous.id})` : ''}. Это новая сессия; ты продолжаешь его работу.`,
      `Состояние возьми из чата: выполни ${link.launcher} join --as ${agent.id} --session ${SESSION} — команда покажет роль, непрочитанное и запросы без ответа.`,
      `Журнал прежней сессии (первая часть, по одной записи JSON в строке): ${base}`,
      `Продолжение, если есть, лежит в ${base.slice(0, -'.ndjson'.length)}.parts. Читай части по именам файлов и сквозным seq.`,
      ...(agent.prompt.trim() ? ['', 'Исходное поручение владельца:', agent.prompt] : []),
    ].join('\n');
    // i18n-exempt-end
  }

  /** Events of a provider session. Events of a session that is no longer current are ignored. */
  onDriver(chat, agent, session, type, data) {
    const live = this.agentRuntime(chat.id, agent.id);
    if (!session || live.session !== session) return;
    if (type === 'turn-gap' && agent.provider === 'opencode') {
      this.closeTools(chat.id, agent.id, live);
      live.approvals.clear();
      const turnKey = randomUUID();
      this.record(chat.id, agent.id, 'notice', { level: 'warning', code: 'execution-gap',
        runId: live.runId, ...(data.fragment ? { fragment: true, turnId: data.turnId, turnKey } : { turnKey: live.turnKey }),
        ...programText('ui.turn.incomplete') });
      live.turn = data.turnId;
      if (live.state === 'waiting-approval' && !live.stopUnconfirmed) live.state = 'busy';
      live.turnContext = undefined;
      live.turnKey = turnKey;
      this.changed(chat.id);
      return;
    }
    if (type === 'input-delivered') {
      const receipt = live.receipts.get(data.messageId);
      if (agent.provider === 'opencode' && receipt && live.turnKey) {
        this.record(chat.id, agent.id, 'input-status', { ...receipt, status: 'accepted', turnKey: live.turnKey });
        live.receipts.delete(data.messageId);
      }
      return;
    }
    if (type === 'turn-started') {
      live.turnKey = data.turnKey ?? randomUUID();
      const configured = live.configuredModel ?? live.startedWith;
      data = { ...data, runId: live.runId, turnKey: live.turnKey, provider: agent.provider,
        requested: { model: agent.model, effort: agent.effort },
        ...(configured && !live.modelChange?.unknown && live.modelStatus?.status !== 'unknown' && {
          configured: { model: configured.model, effort: configured.effort, source: live.configuredModel ? 'settings' : 'ready' },
        }) };
    } else if (live.turnKey && ['turn-completed', 'text', 'tool', 'approval', 'notice'].includes(type)) {
      data = { ...data, runId: live.runId, turnKey: live.turnKey };
    }
    switch (type) {
      case 'stop-unconfirmed':
        this.stopUnconfirmed(chat.id, agent.id, live);
        return;
      case 'limits-reset': {
        if (!live.closing && this.limits.currentSource(agent.provider, live.limitSource)) {
          this.limits.invalidate(agent.provider);
          live.limitSource = this.limits.register(agent.provider);
          this.refreshLimits(agent.provider);
        }
        return;
      }
      case 'limits':
        if (!live.closing) this.limits.observeLive(agent.provider, data, live.limitSource);
        return;
      case 'resume-failed':
        this.cancelModelSettings(live);
        this.cancelUnacceptedDelivery(live);
        live.session = null; live.inChat = false; live.turn = null; this.taskInputs.discard(live);
        live.approvals.clear(); live.tools.clear();
        this.setFailed(chat.id, agent.id, live, 'needs-recovery', ...failedWith(data.message ? { text: data.message, i18n: data.i18n } : programText('errors.session.notConfirmed')));
        return;
      case 'input-refused':
        if (!live.turn && !live.closing && !live.stopUnconfirmed) live.state = 'idle';
        this.record(chat.id, agent.id, 'notice', { level: 'error', code: 'input-failed', ...programText('errors.tasks.changed') });
        this.changed(chat.id);
        this.drainInput(chat.id, agent.id);
        return;
      case 'input-blocked':
        this.record(chat.id, agent.id, 'notice', { level: 'warning', code: 'input-unconfirmed', text: data.error, ...(data.errorI18n ? { i18n: data.errorI18n } : {}) });
        this.changed(chat.id);
        return;
      case 'input-unblocked':
        this.changed(chat.id);
        if (!this.drainInput(chat.id, agent.id)) this.checkChat(chat, agent, true);
        return;
      case 'observed-model':
        live.observedModel = data.model;
        this.changed(chat.id);
        return;
      case 'permissions':
        live.permissionState = clone(data);
        this.changed(chat.id);
        return;
      case 'turn-started':
        live.taskBoundary++;
        live.turnContext = undefined;
        live.turn = data.turnId;
        if (!live.stopUnconfirmed) live.state = 'busy';
        this.record(chat.id, agent.id, type, data);
        break;
      case 'context-window': {
        if (!live.turn || live.turn !== data.turnId) return;
        const previous = live.turnContext;
        live.turnContext = data.contextWindow;
        if (previous === undefined || previous?.used !== live.turnContext?.used || previous?.limit !== live.turnContext?.limit)
          this.changed(chat.id);
        return;
      }
      case 'tool': {
        if (data.status === 'started') live.tools.set(data.itemId, { name: data.name, title: data.title });
        else live.tools.delete(data.itemId);
        // Tool output is the provider's text: only closeTools below writes `outputI18n`, for the program's own note.
        const { outputI18n, ...event } = data;
        this.record(chat.id, agent.id, type, event);
        return;
      }
      case 'turn-completed': {
        // After a separate account read, old sessions are only a signal to
        // sample the current login again. Coalesce across agents and turns.
        if (agent.provider === 'codex' && !live.closing && !this.limits.currentSource('codex', live.limitSource)
            && Date.now() - (this.limits.sources.codex.lastRead ?? 0) >= 60000) this.refreshLimits('codex');
        const contextWindow = data.contextWindow ?? (live.turn === data.turnId ? live.turnContext : null);
        const model = data.model ?? live.configuredModel?.model ?? live.startedWith?.model;
        if (agent.provider === 'opencode') {
          data = { ...data, ...openCodeCost(data) };
          delete data.costUsd; delete data.costSource;
          this.refreshLimits('opencode');
        }
        if (contextWindow) data = { ...data, contextWindow: { ...contextWindow, model } };
        live.turnContext = undefined;
        this.closeTools(chat.id, agent.id, live);
        live.turn = null; live.turnKey = null; live.approvals.clear();
        if (!live.stopUnconfirmed) live.state = 'idle';
        if (data.modelError) live.configuredModel = null;
        if (data.modelError && !live.modelChange && !live.closing) {
          live.modelChange = { session, controller: new AbortController(), status: 'failed',
            known: false, error: data.error, errorI18n: data.errorI18n };
        }
        this.record(chat.id, agent.id, type, data);
        this.changed(chat.id);
        if (live.permissionTask || live.closing) return;
        if (!this.drainInput(chat.id, agent.id)) this.checkChat(chat, agent, true);
        return;
      }
      case 'text':
        if (data.done) this.record(chat.id, agent.id, type, data);
        else {
          if (this.health(chat.id).fault) return;
          this.events.emit('event', { seq: null, at: now(), chatId: chat.id, agentId: agent.id, type, data });
        }
        return;
      case 'approval':
        if (live.closing) return;
        live.approvals.set(data.approvalId, { approvalId: data.approvalId, title: data.title, detail: data.detail,
          ...(data.titleI18n ? { titleI18n: data.titleI18n } : {}), ...(data.detailI18n ? { detailI18n: data.detailI18n } : {}) });
        live.state = 'waiting-approval';
        this.record(chat.id, agent.id, type, data);
        break;
      case 'exit': {
        if (live.state === 'starting') return;                    // the rejected `ready` reports this
        const lateStop = live.stopUnconfirmed;
        if (lateStop) {
          live.stopUnconfirmed = false;
          live.error = null; live.errorI18n = null;
        }
        this.cancelModelSettings(live);
        this.cancelUnacceptedDelivery(live);
        revoke(live);
        live.session = null;
        this.closeTools(chat.id, agent.id, live);
        if (live.turn) this.record(chat.id, agent.id, 'turn-completed', { turnId: live.turn, turnKey: live.turnKey, runId: live.runId, outcome: 'failed',
          ...(agent.provider === 'opencode' && data.fragment?.turnId === live.turn &&
            { incomplete:true, measurement:data.fragment.measurement }),
          error: 'the provider process ended', errorI18n: describedText('the provider process ended', 'errors.agent.providerEnded').i18n });
        live.turn = null; live.turnKey = null; live.approvals.clear(); this.taskInputs.discard(live);
        if (live.closing) { live.state = 'stopped'; this.record(chat.id, agent.id, 'session', { state: 'stopped' }); }
        else {
          live.state = 'failed';
          const ended = data.code === null || data.code === undefined ? describedText('the provider process ended', 'errors.agent.providerEnded')
            : describedText(`the provider process ended with code ${data.code}`, 'errors.agent.providerEndedCode', { code: data.code });
          live.error = ended.text; live.errorI18n = ended.i18n;
          this.record(chat.id, agent.id, 'session', { state: 'failed', reason: live.error, reasonI18n: live.errorI18n });
        }
        if (lateStop) {
          live.closing = false;
          const runtime = this.chatRuntime(chat.id);
          if (runtime.state === 'stopping' && !runtime.stopTask && ![...runtime.agents.values()].some(a => a.session))
            void this.stopChat(chat.id).catch(() => {});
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
      this.record(chatId, agentId, 'tool', { itemId, ...tool, runId: live.runId, turnKey: live.turnKey, status: 'failed', ...programField('output', 'notices.tool.unfinished') });
    }
    live.tools.clear();
  }

  /** The one place where text goes to a session. An idle agent starts a turn; a busy one takes it into the turn. */
  dispatch(chatId, agentId, input, delivery = null) {
    let { inputId, source, text, attachments = [], origin, queuedAt, whenBusy, systemKind, ticket } = input;
    this.health(chatId).require();
    const live = this.agentRuntime(chatId, agentId);
    const session = live.session;
    if (!session) failKey('not-running', 'errors.session.stopped');
    if (this.inputHeld(live, delivery)) failKey('conflict', 'errors.modelSettings.pending');
    const chat = this.chat(chatId), agent = this.agent(chat, agentId), link = this.chatRuntime(chatId).link;
    const { cards, roster } = link.cachedMembership(agentId);
    const binding = agent.session, contextPending = binding?.contextPending;
    const initialPending = source === 'system' && binding?.initialInputPending;
    const rosterContext = roster ? live.rosterContext : null;
    const tracked = source === 'chat' && typeof session.sendTracked === 'function';
    if (source === 'chat' && ['codex', 'opencode'].includes(agent.provider) && !tracked)
      throw new EditorError('unsupported', 'Inline delivery requires acknowledgement');
    this.health(chatId).require();
    if (live.session !== session || live.closing || !['running', 'starting'].includes(this.chatRuntime(chatId).state))
      failKey('not-running', 'errors.session.stoppedBeforeInput');
    if (attachments.length) attachments = this.attachments(chatId, agentId).resolve(attachments.map(file => file.id));
    if (input.resume) {
      if (input.session !== session || live.turn || !session.isIdle()) failKey('conflict', 'errors.tasks.changed');
      live.state = 'busy';
      try { input.resume(attachments); }
      catch (error) { live.state = 'idle'; throw error; }
      this.changed(chatId);
      return;
    }
    const componentContext = this.inputContexts.get(`${chatId}/${agentId}`)?.();
    // i18n-exempt-begin: the team context the model reads with this input
    const supplement = [componentContext?.text, contextPending, rosterContext
      ? `Текущие участники общего чата: ${(roster ?? []).map(p => `${p.name} (${p.id})`).join(', ')}. Актуальный список — ${link.launcher} who. В --to используй адрес из списка; твой --as остаётся ${agentId}.` : null,
      cards.length ? 'Сведения об участниках (справка, сама по себе не требует ответа):\n' + cards.map(card =>
        `- ${card.name} (${card.participant}): ${card.text}`).join('\n') : null].filter(Boolean).join('\n');
    const sentText = supplement ? `${text}\n\n[agents-chat: состав и контекст]\n${supplement}` : text;
    // i18n-exempt-end
    if (this.inputHeld(live, delivery)) failKey('conflict', 'errors.modelSettings.pending');
    const taskRequest = this.taskInputs.request(chat, agent, live, input);
    const separate = ticket && ticket.mode !== 'continue';
    const inputDelivery = live.turn ? 'steer' : 'turn';
    const references = attachments.map(({ id, name, size, mode, mime }) => ({ id, name, size, mode, mime,
      memberGeneration:agent.generation ?? null }));
    const batch = delivery ? live.delivery?.batch : null;
    const correlation = agent.provider === 'opencode' ? {
      binding: live.fingerprint, messageId: tracked ? inputId : 'msg_' + randomUUID(), attemptId: randomUUID(),
    } : null;
    const trace = inputTrace(live, data => {
      // A refused steer can become a distinct turn behind a queued selection.
      // Record that attempt's choice before the RPC, even if it is empty.
      if (inputDelivery === 'steer' && taskRequest?.mode === 'continue' && data.delivery === 'turn' && data.status === 'sent')
        Object.assign(data, this.taskInputs.inheritedTask(chat, agent));
      this.record(chatId, agentId, 'input-status', data);
    }, inputId, correlation);
    if (!batch?.recorded) {
      this.record(chatId, agentId, 'input', { inputId, source, text, delivery: inputDelivery,
        tracking: 1, runId: live.runId, ...(taskRequest && { taskRequest }), ...(queuedAt && { queuedAt }), ...(whenBusy && { whenBusy }),
        ...(systemKind && { systemKind }), ...(correlation && { correlation }),
        ...(batch?.note?.batch && { batch: { version: 1, ...batch.note.batch, member: agent.generation ?? null,
          claude: agent.provider === 'claude' } }),
        ...(tracked ? { awaitingAcceptance: true } : {}), ...(origin ? { origin } : {}),
        ...(supplement ? { membershipContext: supplement } : {}), ...(references.length ? { attachments: references } : {}) }, { required: true });
      if (batch) batch.recorded = true;
    } else if (correlation) {
      this.record(chatId, agentId, 'input-status', { version: 1, inputId, runId: live.runId,
        status: 'retry', correlation, attemptId: correlation.attemptId }, { required: true });
    }
    if (correlation) live.receipts.set(correlation.messageId, {
      version: 1, runId: live.runId, inputId, attemptId: correlation.attemptId, delivery: 'turn',
    });
    const consume = () => {
      if (live.session !== session) return;
      try { componentContext?.delivered?.(); }
      catch (error) { this.record(chatId, agentId, 'notice', { level: 'warning', code: 'instruction-receipt', ...programText('notices.delivery.instructionReceipt', { detail: error.message }, { detail: error.i18n }) }); }
      if (rosterContext && live.rosterContext === rosterContext) live.rosterContext = null;
      if (binding && agent.session === binding) {
        const sameContext = contextPending && binding.contextPending === contextPending;
        const samePrompt = initialPending && binding.initialInputPending;
        if (sameContext) binding.contextPending = null;
        if (samePrompt) binding.initialInputPending = false;
        if (sameContext || samePrompt) {
          try { this.storage.saveBindings(chatId); }
          catch (error) { this.health(chatId).fail({ kind: 'unreadable', detail: error.message, detailI18n: error.i18n }); }
        }
      }
      const currentCards = new Map(link.cachedMembership(agentId).cards.map(card => [card.id, card.sha256]));
      const consumed = cards.filter(card => currentCards.get(card.id) === card.sha256);
      if (consumed.length) {
        void link.membershipDelivered(agentId, consumed).catch(error => {
          this.record(chatId, agentId, 'notice', { level: 'warning', code: 'membership-receipt', ...programText('notices.delivery.membershipReceipt', { detail: error.message }, { detail: error.i18n }) });
        });
      }
    };
    const priorState = live.state;
    if (tracked && agent.provider === 'opencode') {
      const prior = binding.chatInput;
      if (prior && !prior.rejected) throw programError('errors.agent.pendingReceipt');
      binding.chatInput = { sessionId: binding.id, generation: agent.generation, profileId: binding.profileId,
        inputId, token: batch.note.token, inline: batch.note.inline };
      try { this.storage.saveBindings(chatId); }
      catch (error) {
        binding.chatInput = prior;
        this.health(chatId).fail({ kind: 'unreadable', detail: error.message });
        throw error;
      }
    }
    live.state = live.state === 'waiting-approval' ? live.state : 'busy';
    if (!live.turn) live.taskBoundary++;
    let receipt;
    try {
      if (tracked) {
        receipt = session.sendTracked(sentText, attachments, { inputId, trace });
        receipt.then(result => {
          if (result.status === 'rejected') trace.refused();
        }, () => {});
      } else {
        const options = { trace, messageId: correlation?.messageId, separate,
          observeExecution: !!taskRequest || !!batch?.note?.batch,
          ...(separate && { beforePrompt: () => this.taskInputs.checkPrompt(chat, agent, live, ticket, session) }) };
        if (agent.provider === 'codex' && source === 'owner') {
          const ahead = live.transition && live.transition.order < input.order;
          if (ahead && live.turn) options.expected = live.turn;
          options.returnToQueue = () => {
            if (live.session !== session || live.closing) return true;
            if (!ahead && !live.queue.some(other => other.order < input.order && other.ordered)) return false;
            this.enqueue(live, { ...input, ordered: true, session,
              resume: files => session.send(sentText, files, { trace, separate: true }) });
            this.changed(chatId);
            this.drainInput(chatId, agentId);
            return true;
          };
        }
        session.send(sentText, attachments, options);
        consume();
      }
    } catch (error) { trace.refused(); if (!live.turn) live.state = 'idle'; throw error; }
    this.changed(chatId);
    return tracked ? { receipt, consume, priorState } : null;
  }

  // An already-started delivery can cross the model-change barrier. The driver
  // still has to accept input, including inline input that needs an active turn ID.
  inputHeld(live, delivery = null, requiresWire = Boolean(delivery)) {
    return Boolean(live.session?.inputBlock?.()
      || (requiresWire && live.session?.canSendInline?.() === false)
      || (live.modelChange && (!delivery || delivery !== live.deliveryTask)));
  }

  enqueue(live, input) {
    input.queuedAt ??= now();
    const index = live.queue.findIndex(other => other.order > input.order);
    live.queue.splice(index < 0 ? live.queue.length : index, 0, input);
    return { inputId: input.inputId, queued: true };
  }

  drainInput(chatId, agentId) {
    if (this.chatRuntime(chatId).removing) return false;
    const live = this.agentRuntime(chatId, agentId);
    if (this.health(chatId).fault || live.state !== 'idle' || !live.session || live.closing || live.turn || live.permissionTask) return false;
    if (live.session.isIdle?.() === false) {
      this.taskInputs.wait(chatId, agentId, live);
      if (live.queue.length || live.transition) return true;
    }
    if (this.inputHeld(live, null, true)) return false;
    if (live.transition?.status === 'checking') return true;
    if (live.queue.length) {
      if (live.draining) return true;
      const input = live.queue[0], session = live.session;
      if (input.ordered && (live.deliveryTask || live.acceptedDelivery)) return false;
      live.draining = true;
      queueMicrotask(() => {
        // A driver may synchronously emit completion from dispatch. Keep
        // ownership of this head until it has actually left the queue.
        try {
          if (live.session !== session || live.queue[0] !== input || live.closing || this.chatRuntime(chatId).removing || this.health(chatId).fault) return;
          if (live.state !== 'idle' || live.turn || live.permissionTask || input.ordered && (live.deliveryTask || live.acceptedDelivery) ||
              this.inputHeld(live, null, true) || session.isIdle?.() === false) {
            this.taskInputs.wait(chatId, agentId, live);
            return;
          }
          try {
            this.dispatch(chatId, agentId, input);
          } catch (error) {
            if (this.inputHeld(live) || this.health(chatId).fault) return;
            this.taskInputs.release(live, input.ticket, 'refused');
            this.record(chatId, agentId, 'notice', { level: 'error', code: 'input-failed', ...programText('notices.input.failed', { detail: error.message, text: input.text }, { detail: error.i18n }), inputId: input.inputId,
              queuedAt: input.queuedAt, runId: live.runId });
          }
          if (live.queue[0] === input) live.queue.shift();
          this.changed(chatId);
        } finally {
          live.draining = false;
          if (live.session === session && live.queue[0] !== input && !live.closing && live.state === 'idle' && !this.drainInput(chatId, agentId))
            this.checkChat(this.chat(chatId), this.agent(this.chat(chatId), agentId), true);
        }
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
    this.teamLinks.schedule(chat);
    if (signal !== runtime.signal) { runtime.signal = signal; this.changed(chatId); }
    for (const agent of chat.agents) this.checkChat(chat, agent, false);
  }

  /**
   * Chat delivery for one agent. Idle: every message addressed to the agent is sent at once and starts a
   * turn, whether or not it needs a reply (the owner's choice for sessions of the editor; only participant
   * cards are kept out of it). During a turn: only urgent messages, into the turn. The text is asked from
   * the core at this moment.
   */
  checkChat(chat, agent, force) {
    const live = this.agentRuntime(chat.id, agent.id);
    const runtime = this.chatRuntime(chat.id), link = runtime.link;
    const accepted = live.acceptedDelivery, held = live.heldDelivery;
    if (this.health(chat.id).fault || !link || live.closing || runtime.state === 'stopping' || runtime.removing) return;
    if (!accepted && (!live.session || !live.inChat || live.transition?.status === 'checking')) return;
    if (live.deliveryTask) { live.recheck ||= force; return live.deliveryTask; }
    if (!accepted && agent.provider === 'opencode' &&
        (live.state !== 'idle' || (agent.session?.chatInput && !agent.session.chatInput.rejected))) return;
    const boundary = live.state === 'idle' && !live.queue.length ? 'idle' : live.state === 'busy' && live.turn ? 'tool' : null;
    if (!accepted && (live.permissionTask || this.inputHeld(live, null, true)
      || (held ? held.retryBlocked || boundary !== 'idle' : !boundary || (!force && !link.due(agent.id))))) return;
    const session = live.session;
    const delivery = { attempted: false, accepted: Boolean(accepted), batch: accepted ?? held };
    const task = Promise.resolve().then(() => this.deliverChatBatch(chat, agent, live, link, session, boundary, task, delivery));
    live.delivery = delivery;
    live.deliveryTask = task;
    if (accepted) live.recheck ||= force;
    return task;
  }

  async deliverChatBatch(chat, agent, live, link, session, boundary, task, delivery) {
    const ownsReceipt = () => live.session === session && live.deliveryTask === task;
    const current = () => ownsReceipt() && !live.closing && this.chatRuntime(chat.id).state !== 'stopping';
    const health = this.health(chat.id);
    try {
      if (delivery.accepted) {
        // The acceptance belongs to this chat and participant even if their provider has exited or resumed.
        if (live.deliveryTask === task) await this.markChatDelivery(chat, agent, live, link, delivery.batch);
        return;
      }
      if (!current()) return;
      if (!delivery.batch) {
        const note = await link.pending(agent.id, boundary);
        if (!note) return;
        this.teamLinks.schedule(chat);
        const prior = agent.session?.chatInput;
        const inputId = agent.provider === 'opencode'
          ? (prior?.rejected && prior.token === note.token ? prior.inputId : 'msg_' + randomUUID())
          : newId('in');
        delivery.batch = { note, inputId };
      }
      if (live.permissionTask) await live.permissionTask.catch(() => {});
      if (!current()) return;
      const { note, inputId } = delivery.batch;
      if (this.chatRuntime(chat.id).removing || this.inputHeld(live, task) || health.fault || (agent.provider === 'opencode' && live.state !== 'idle') ||
          (live.heldDelivery && (live.state !== 'idle' || live.queue.length))) {
        live.heldDelivery = delivery.batch;
        return;
      }
      delivery.attempted = true;
      const attempt = this.dispatch(chat.id, agent.id, { inputId, source: 'chat', text: note.text }, task);
      if (attempt) {
        let result = await attempt.receipt;
        if (!ownsReceipt() || result.status === 'cancelled') return;
        if (agent.provider === 'opencode') {
          const pending = agent.session.chatInput;
          if (result.status === 'rejected') {
            pending.rejected = true;
            this.storage.saveBindings(chat.id);
          } else {
            if (!matchesReceipt(pending, result) && current()) result = await session.lookupInput(inputId);
            if (!ownsReceipt()) return;
            if (!matchesReceipt(pending, result)) throw programError('errors.agent.pendingReceipt');
          }
        }
        if (result.status === 'rejected') {
          if (!current()) return;
          if (!live.turn && live.state === 'busy' && attempt.priorState === 'idle') live.state = 'idle';
          this.holdRejectedDelivery(chat, agent, live, delivery.batch, result);
          return;
        }
        if (result.status !== 'accepted') return;
      }
      delivery.accepted = true;
      live.heldDelivery = null;
      live.acceptedDelivery = delivery.batch;
      attempt?.consume();
      await this.markChatDelivery(chat, agent, live, link, delivery.batch);
    } catch (error) {
      this.coreFailure(chat.id, error);
      if (current()) {
        if (!delivery.accepted && delivery.batch) {
          if (this.inputHeld(live, task) || health.fault) live.heldDelivery = delivery.batch;
          else this.holdRejectedDelivery(chat, agent, live, delivery.batch, { error: error.message, errorI18n: error.i18n });
        }
      }
    } finally {
      if (live.deliveryTask === task) {
        live.deliveryTask = null; live.delivery = null;
        if (live.queue.length) this.drainInput(chat.id, agent.id);
        if (delivery.attempted && live.session === session) this.changed(chat.id);
        if (live.recheck) { live.recheck = false; this.checkChat(chat, agent, true); }
      }
    }
  }

  holdRejectedDelivery(chat, agent, live, batch, result) {
    const failure = programField('error', 'notices.delivery.chatFailed', { detail: result.error }, { detail: result.errorI18n });
    batch.failure = { status: 'failed', ...failure };
    batch.retryBlocked = !result.retryable;
    live.heldDelivery = batch;
    live.recheck ||= Boolean(result.retryable);
    this.record(chat.id, agent.id, 'notice', { level: 'warning', code: 'chat-delivery', inputId: batch.inputId,
      text: failure.error, i18n: failure.errorI18n });
    this.changed(chat.id);
  }

  async markChatDelivery(chat, agent, live, link, batch) {
    const health = this.health(chat.id);
    if (health.fault) return;
    try {
      await link.delivered(agent.id, batch.note);
      const pending = agent.session?.chatInput;
      if (pending && pending.inputId === batch.inputId) {
        delete agent.session.chatInput;
        try { this.storage.saveBindings(chat.id); }
        catch (error) { agent.session.chatInput = pending; throw error; }
      }
      if (live.acceptedDelivery === batch) live.acceptedDelivery = null;
      this.changed(chat.id);
    } catch (error) {
      this.coreFailure(chat.id, error);
      health.fail({ kind: 'unreadable', detail: error.message, detailI18n: error.i18n });
      this.record(chat.id, agent.id, 'notice', { level: 'warning', code: 'chat-delivery', inputId: batch.inputId,
        ...programText('notices.delivery.chatFailed', { detail: error.message }, { detail: error.i18n }) });
    }
  }

  cancelUnacceptedDelivery(live, keepAttempt = false) {
    live.heldDelivery = null;
    if (keepAttempt || live.delivery?.accepted) return;
    live.deliveryTask = null;
    live.delivery = null;
    live.recheck = false;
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
    try {
      const tasks = this.tasks.read(this.project(chat.projectId), chat).data;
      const messages = resolveMessages(tasks);
      for (const message of data.messages) {
        const id = messages.get(message.id)?.taskId;
        if (id) message.task = { id, title: tasks.tasks[id].title };
      }
    } catch { /* Task storage must never block the conversation panel. */ }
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
    if (live.closing || !live.session || !['idle', 'busy', 'waiting-approval'].includes(live.state)) failAs('not-running', `agent ${agentId} has no live session`, 'errors.agent.noSession', { id: agentId });
    return live;
  }

  /** Save a selection and return as soon as the live input barrier is in place. */
  async setModelSettings(chatId, agentId, spec, sourceMode = null) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || Object.keys(spec).some(key => !MODEL_FIELDS.has(key)))
      failKey('invalid', 'errors.modelSettings.request');
    const { model, effort, teamRevision, mode: requestedMode = 'when-idle', retry = false } = spec;
    if (typeof model !== 'string' || (effort !== null && typeof effort !== 'string')
      || !Number.isSafeInteger(teamRevision) || typeof retry !== 'boolean' || !['when-idle', 'next-start'].includes(requestedMode))
      failKey('invalid', 'errors.modelSettings.request');
    const chat = this.chat(chatId), agent = this.agent(chat, agentId), runtime = this.chatRuntime(chatId);
    const provider = agent.provider, generation = agent.generation;
    this.requireTeamChange(chat, runtime);
    const found = (await this.discover()).find(item => item.id === provider);
    const mode = sourceMode ? sourceMode(requestedMode) : requestedMode;
    this.requireTeamChange(chat, runtime);
    if (teamRevision !== (chat.teamRevision ?? 0) || this.agent(chat, agentId) !== agent
        || agent.provider !== provider || agent.generation !== generation)
      failKey('conflict', 'errors.team.changedElsewhere');
    if (chat.control && agentId !== chat.control.agentId) failKey('conflict', 'errors.control.teamManaged');
    const live = this.agentRuntime(chatId, agentId), session = live.session, current = live.modelChange;
    if (runtime.membershipTask || live.permissionTask || live.startTask || live.closing)
      failKey('conflict', 'errors.session.changing');
    const available = found?.ok && found.models.find(item => item.id === model);
    if (!available) failKey('invalid', 'errors.modelSettings.model');
    const efforts = available.efforts ?? [];
    const futureOnly = !session || mode === 'next-start';
    if (effort !== null ? !efforts.includes(effort) : provider === 'codex' && efforts.length > 0)
      failKey('invalid', 'errors.modelSettings.effort');
    if (futureOnly && !this.modelSettingsView(live).canNextStart) failKey('conflict', 'errors.modelSettings.pending');
    if (current && (current.status === 'applying' || current.unresolved
      || (!futureOnly && current.status === 'waiting')))
      failKey('conflict', 'errors.modelSettings.pending');
    if (current && !futureOnly && sameModelSettings(agent, spec) && !retry)
      failKey('conflict', 'errors.modelSettings.retry');
    const pair = { model, effort, resolvedModel: available.resolvedModel };
    if (!futureOnly && (!session.setModelSettings || (provider === 'codex' && effort === null)))
      failKey('unsupported', 'errors.modelSettings.unsupported');
    if (!futureOnly && session.canSetModelSettings?.(pair) === false)
      failKey('unsupported', 'errors.modelSettings.forcedEffort');
    if (!current && !retry && !live.heldDelivery?.retryBlocked && sameModelSettings(agent, pair) &&
        (futureOnly || (live.modelStatus?.status === 'accepted' && live.configuredModel?.effort === effort)))
      return { chat: this.viewChat(chat), saved: true, pending: false };

    const previous = { model: agent.model, effort: agent.effort, updatedAt: chat.updatedAt, revision: chat.teamRevision };
    const revision = teamRevision + 1;
    Object.assign(agent, { model, effort });
    Object.assign(chat, { updatedAt: now(), teamRevision: revision });
    try { this.storage.saveChat(chatId); }
    catch (error) {
      if (this.savedModelSelection(chat, agent, previous, previous.revision ?? 0)) {
        Object.assign(agent, { model: previous.model, effort: previous.effort });
        Object.assign(chat, { updatedAt: previous.updatedAt, teamRevision: previous.revision });
        throw error;
      }
      const committed = this.savedModelSelection(chat, agent, pair, revision);
      if (session && !current) {
        live.modelChange = { session, controller: new AbortController(), status: 'failed',
          known: this.knownModelSettings(live), error: error.message, errorI18n: describeError(error).i18n };
      }
      this.health(chatId).fail({ kind: 'unreadable', detail: error.message, detailI18n: describeError(error).i18n });
      if (!committed) {
        // Keep dispatch blocked until the descriptor is readable and agrees with the catalog.
        runtime.modelStorageCheck = { agentId, pair, revision, previous };
      }
      throw this.health(chatId).error();
    }

    this.cancelModelSettings(live);
    if (futureOnly) {
      live.modelStatus = { status: 'next-start' };
      this.changed(chatId);
      if (session && !this.drainInput(chatId, agentId)) this.checkChat(chat, agent, true);
    } else {
      const change = { session, pair, revision, controller: new AbortController(), status: 'waiting' };
      live.modelChange = change;
      this.changed(chatId);
      // The acceptance response describes what has been saved, even when the driver is already idle.
      void this.applyModelSettings(chat, agent, live, change);
    }
    return { chat: this.viewChat(chat), saved: true, pending: !futureOnly };
  }

  savedModelSelection(chat, agent, pair, revision, { allowNewer = false } = {}) {
    try {
      if (!this.storage.checkChat(chat.id).ok) return false;
      const stored = JSON.parse(readFileSync(chatPaths(this.storage.chatDir(chat.id)).file, 'utf8'));
      const member = stored.agents.find(item => item.id === agent.id);
      const savedRevision = stored.teamRevision ?? 0;
      return stored.id === chat.id && (allowNewer ? savedRevision >= revision : savedRevision === revision)
        && member?.generation === agent.generation && member.provider === agent.provider && sameModelSettings(member, pair);
    } catch { return false; }
  }

  knownModelSettings(live) {
    return Boolean(live.session?.currentModelSettings ? live.session.currentModelSettings() : live.configuredModel);
  }

  cancelModelSettings(live) {
    const change = live.modelChange;
    live.modelChange = null;
    change?.controller.abort();
  }

  modelStorageFault(runtime) {
    for (const live of runtime.agents.values()) {
      const change = live.modelChange;
      if (!change || !['waiting', 'applying'].includes(change.status)) continue;
      change.storageInterrupted = true;
      if (!change.sent) {
        change.status = 'failed';
        change.known = this.knownModelSettings(live);
        Object.assign(change, programField('error', 'errors.storage.unavailable'));
        change.controller.abort();
      }
    }
  }

  modelChangeCurrent(chatId, live, change) {
    return live.modelChange === change && live.session === change.session && !live.closing
      && !this.closed && !this.closing && this.chatRuntime(chatId).state === 'running';
  }

  async applyModelSettings(chat, agent, live, change) {
    const { session, controller, pair } = change;
    const current = () => this.modelChangeCurrent(chat.id, live, change);
    const check = () => {
      controller.signal.throwIfAborted();
      if (!current()) failKey('not-running', 'errors.session.stopped');
      this.health(chat.id).require();
      if (change.storageInterrupted) failKey('storage-unavailable', 'errors.storage.unavailable');
    };
    try {
      await live.deliveryTask;
      check();
      do {
        await session.waitForIdle(controller.signal);
        check();
      } while (!session.isIdle());
      change.status = 'applying';
      this.changed(chat.id);
      change.result = await session.setModelSettings(pair, {
        beforeControl: () => { check(); change.sent = true; },
        lateControl: () => {
          if (!current()) return;
          change.unresolved = false;
          change.lateSeen = true;
          this.changed(chat.id);
        },
      });
      if (current()) this.finishModelSettings(chat.id, agent.id, change);
    } catch (error) {
      if (!current() || controller.signal.aborted) return;
      const unknown = error.code === 'unknown';
      const failure = describeError(error);
      change.status = unknown ? 'unknown' : 'failed';
      change.unresolved = unknown && error.pending === true && !change.lateSeen;
      change.known = !unknown && !error.partial && this.knownModelSettings(live);
      if (unknown || error.partial) live.configuredModel = null;
      change.error = failure.text; change.errorI18n = failure.i18n;
      this.changed(chat.id);
    }
  }

  finishModelSettings(chatId, agentId, change) {
    const live = this.agentRuntime(chatId, agentId), health = this.health(chatId);
    if (!this.modelChangeCurrent(chatId, live, change) || health.fault) return;
    const chat = this.chat(chatId), agent = this.agent(chat, agentId);
    if (!sameModelSettings(agent, change.pair) || !this.savedModelSelection(chat, agent, change.pair, change.revision, { allowNewer: true })) {
      health.fail({ kind: 'unreadable', ...programField('detail', 'errors.modelSettings.savedUnconfirmed') });
      return;
    }
    live.configuredModel = { model: change.result.model, effort: change.result.effort, ...(change.result.forcedEffort ? { forcedEffort: change.result.forcedEffort } : {}) };
    if (change.result.observedModel) live.observedModel = change.result.observedModel;
    live.modelStatus = { status: 'accepted' };
    if (live.heldDelivery) live.heldDelivery.retryBlocked = false;
    this.cancelModelSettings(live);
    change.session.resumeModelInput?.();
    this.changed(chatId);
    if (!this.drainInput(chatId, agentId)) this.checkChat(chat, agent, true);
  }

  /** Change one participant without stopping the team or replacing its native session. */
  async setPermissions(chatId, agentId, { permissions } = {}) {
    const chat = this.chat(chatId), agent = this.agent(chat, agentId);
    this.health(chatId).require();
    const runtime = this.chatRuntime(chatId);
    if (runtime.removing || (runtime.state === 'stopped' && runtime.membershipTask)) failKey('conflict', 'errors.team.changing');
    if (!validPermission(agent.provider, permissions)) failKey('invalid', 'errors.permissions.unsupportedMode');
    const mode = canonicalPermission(agent.provider, permissions);
    const live = this.agentRuntime(chatId, agentId);
    if (this.inputHeld(live) || live.permissionTask || ['starting', 'stopping'].includes(runtime.state) || live.state === 'starting' || live.closing)
      failKey('conflict', 'errors.session.changing');
    const session = live.session;
    if (session && !session.setPermissions) failKey('unsupported', 'errors.permissions.unsupported');
    const task = (async () => {
      if (session) {
        await session.setPermissions(mode);
        if (live.session !== session) failKey('not-running', 'errors.session.endedDuringPermissions');
      }
      agent.permissions = mode; chat.updatedAt = now();
      this.storage.saveChat(chatId);
      const option = permissionOptions(agent.provider).find(item => item.value === mode);
      const key = !session ? 'notices.permissions.savedForStart' : live.permissionState?.pending ? 'notices.permissions.nextTurn' : 'notices.permissions.changed';
      const notice = programText(key, { mode: option?.label ?? mode });
      // The mode is named by its own catalog key: the reader shows it in its language, the stored text stays canonical.
      if (option?.labelKey) notice.i18n.labels = { mode: option.labelKey };
      this.record(chatId, agentId, 'notice', { level: 'info', code: 'permissions-changed', ...notice });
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
  sendInput(chatId, agentId, spec = {}) {
    return spec.taskIntent !== undefined ? this.taskInputs.reserve(chatId, agentId, spec) : this.submitInput(chatId, agentId, spec);
  }

  submitInput(chatId, agentId, { text = '', attachments: ids = [], whenBusy = 'steer', origin = null }, ticket) {
    if (this.chatRuntime(chatId).removing) failKey('conflict', 'errors.removal.changed');
    this.health(chatId).require();
    const agent = this.agent(this.chat(chatId), agentId);
    const live = this.agentRuntime(chatId, agentId);
    this.liveAgent(chatId, agentId);
    const attachments = this.attachments(chatId, agentId).resolve(ids);
    if (agent.provider === 'opencode' && attachments.length) failKey('invalid', 'errors.opencode.attachments');
    if (typeof text !== 'string' || (!text.trim() && !attachments.length)) failAs('invalid', 'the input text is empty', 'errors.input.empty');
    if (!WHEN_BUSY.includes(whenBusy)) failAs('invalid', `whenBusy must be one of ${WHEN_BUSY.join(', ')}`, 'errors.input.whenBusy', { values: WHEN_BUSY.join(', ') });
    const provenance = origin && typeof origin === 'object' && !Array.isArray(origin)
      ? Object.fromEntries(['source', 'channel', 'place', 'chatId', 'agentId', 'telegramChatId', 'threadId', 'messageId', 'updateId', 'at', 'input', 'speechEngine', 'speechLanguage', 'speechSeconds'].filter(key => origin[key] != null)
        .map(key => [key, String(origin[key]).slice(0, 200)])) : null;
    const input = { inputId: ticket?.inputId ?? newId('in'), order: ticket?.order ?? ++this.taskInputs.order,
      ticket, source: 'owner', text, attachments, whenBusy, ...(provenance ? { origin: provenance } : {}) };
    if (ticket && ticket.mode !== 'continue') {
      if (ticket.defer) {
        ticket.status = 'queued';
        const result = this.enqueue(live, { ...input, ordered: true });
        this.drainInput(chatId, agentId);
        return result;
      }
      this.dispatch(chatId, agentId, input);
      return { inputId: input.inputId, queued: false };
    }
    if ((live.transition || live.queue.some(q => q.ordered)) && !(whenBusy === 'steer' && this.taskInputs.steer(agent, live))) {
      const result = this.enqueue(live, { ...input, ordered: true });
      if (whenBusy === 'interrupt' && live.turn) this.interrupt(chatId, agentId).catch(() => {});
      this.drainInput(chatId, agentId);
      return result;
    }
    if (this.inputHeld(live) || live.permissionTask || (live.heldDelivery && live.queue.length)) { input.queuedAt = now(); live.queue.push(input); return { inputId: input.inputId, queued: true }; }
    if (live.state === 'idle' || (whenBusy === 'steer' && agent.provider !== 'opencode')) {
      this.dispatch(chatId, agentId, input);
      return { inputId: input.inputId, queued: false };
    }
    input.queuedAt = now();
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
    if (!['allow', 'deny'].includes(decision)) failAs('invalid', 'decision must be allow or deny', 'errors.approval.decision');
    const request = live.approvals.get(approvalId) ?? failAs('not-found', `no pending approval ${approvalId}`, 'errors.approval.notPending', { id: approvalId });
    live.approvals.delete(approvalId);
    live.session.approve(approvalId, decision);
    if (!live.approvals.size && live.state === 'waiting-approval') live.state = 'busy';
    this.record(chatId, agentId, 'approval', { ...request, status: 'resolved', decision, runId: live.runId, turnKey: live.turnKey });
    this.changed(chatId);
  }

  /** New session for an agent whose resume was refused. Never happens without this explicit call. */
  async recover(chatId, agentId) {
    if (this.chatRuntime(chatId).removing) failKey('conflict', 'errors.removal.changed');
    const chat = this.chat(chatId);
    const agent = this.agent(chat, agentId);
    const runtime = this.chatRuntime(chatId);
    this.health(chatId).require();
    if (this.agentRuntime(chatId, agentId).state !== 'needs-recovery') failAs('conflict', `agent ${agentId} does not need recovery`, 'errors.agent.noRecovery', { id: agentId });
    if (runtime.state !== 'running') failAs('not-running', 'start the chat first', 'errors.chat.notRunning');
    await this.startAgent(chat, this.project(chat.projectId), agent, { fresh: true });
    return this.viewChat(chat);
  }

  stopUnconfirmed(id, agentId, live) {
    if (live.stopUnconfirmed) return;
    live.session?.stopInput?.();
    live.closing = true;
    revoke(live);
    live.stopUnconfirmed = true;
    live.state = 'stopping';
    live.approvals.clear();
    const reason = programText('errors.agent.stopUnconfirmed');
    live.error = reason.text;
    live.errorI18n = reason.i18n;
    this.record(id, agentId, 'notice', { level: 'warning', code: 'stop-unconfirmed', ...reason });
    this.changed(id);
  }

  async closeSession(id, agentId, live, session) {
    try { await session.close(); }
    catch {
      // A shared server can outlive a failed interrupt. Keep the very same
      // session for retry unless its exit independently confirmed the stop.
      if (live.session === session) {
        this.stopUnconfirmed(id, agentId, live);
        return false;
      }
    }
    live.stopUnconfirmed = false;
    return true;
  }

  /** Stop every agent of the chat. The provider sessions stay resumable. */
  stopChat(id) {
    const runtime = this.chatRuntime(id);
    if (runtime.stopTask) return runtime.stopTask;
    for (const live of runtime.agents.values()) live.session?.stopInput?.();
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
      revoke(live);
      const session = live.session;
      session?.stopInput?.();
      this.cancelModelSettings(live);
      const attempt = live.delivery?.attempted || live.delivery?.accepted ? live.deliveryTask : null;
      this.cancelUnacceptedDelivery(live, Boolean(attempt));
      if (live.permissionTask) await live.permissionTask.catch(() => {});
      if (attempt) await attempt;
      live.acceptedDelivery = null;
      this.cancelUnacceptedDelivery(live);
      this.taskInputs.discard(live);
      if (session) {
        live.closing = true;
        if (!await this.closeSession(id, agent.id, live, session)) return;
        if (live.session === session) { live.session = null; this.record(id, agent.id, 'session', { state: 'stopped' }); }
      }
      await live.startTask?.catch(() => {});
      live.inChat = false;
      try { if (!this.health(id).fault) await runtime.link?.leave(agent.id); } catch { /* local stop still completes */ }
      Object.assign(live, { state: 'stopped', error: null, errorI18n: null, turn: null, closing: false, recheck: false });
      live.approvals.clear();
    }));
    if ([...runtime.agents.values()].some(live => live.stopUnconfirmed)) {
      this.changed(id);
      failKey('conflict', 'errors.agent.stopUnconfirmed');
    }
    if (!runtime.removing && !this.health(id).fault)
      await this.teamLinks.refresh(chat, { final: true }).catch(() => this.progress.failures.add(id));
    runtime.state = 'stopped';
    this.storage.releaseChat(id);
    this.changed(id);
    return this.viewChat(chat);
  }

  /** Close the manager. Running chats are stopped only when asked: agents are never stopped silently. */
  async close({ stopAgents = false } = {}) {
    if (this.closed) return;
    if (this.removing.size) failKey('conflict', 'errors.chat.busy');
    const running = [...this.runtime].filter(([, runtime]) => runtime.state !== 'stopped').map(([id]) => id);
    if (running.length && !stopAgents) failAs('conflict', 'chats are running; pass stopAgents: true to stop their agents', 'errors.program.chatsRunning', {}, { chats: running });
    this.closing = true;
    for (const runtime of this.runtime.values()) for (const live of runtime.agents.values()) live.session?.stopInput?.();
    await Promise.all([...this.runtime.values()].map(runtime => runtime.membershipTask?.catch(() => {})));
    const stops = await Promise.allSettled(running.map(id => this.stopChat(id)));
    const failure = stops.find(stop => stop.status === 'rejected');
    if (failure) {
      this.closing = false;
      throw failure.reason;
    }
    this.closed = true;
    this.limits.close();
    for (const runtime of this.runtime.values()) runtime.health?.close();
    await this.worker?.close();
    this.storage.close();
  }
}

function matchesReceipt(pending, receipt) {
  return pending && receipt?.status === 'accepted' &&
    receipt.threadId === pending.sessionId && receipt.turnId === pending.inputId;
}
