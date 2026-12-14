// Independent installations cooperate through named operations and shared records.
// Nothing received from a conversation is interpreted as a management command.
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { readJsonFile, writeJsonFile, programText, programField, describedText, renderStored } from '../layout.mjs';
import { renderFields } from '../../i18n/node.mjs';
import { createMachineRegistry } from './registry.mjs';
import { createTelegramTransport } from './telegram-transport.mjs';
import { createRecordSync } from './records.mjs';
import { UUID_RE, peekFrame, encodeControl, decodeControl } from './wire.mjs';

// A refusal keeps its canonical Russian message: the neighbour receives exactly that text, as before. The descriptor
// next to it serves only this machine's window and status; it is never put into a frame.
const machineError = (code, why) => Object.assign(new Error(why.text), { code, i18n: why.i18n });
const fail = (key, code = 'invalid', params) => { throw machineError(code, programText(key, params)); };
const failWith = (why, code) => { throw machineError(code, why); };
/** Keep the descriptor of a stored error next to it, or drop a stale one. */
const keepError = (row, text, i18n) => { row.error = text; if (i18n && text != null) row.errorI18n = i18n; else delete row.errorI18n; };
/** At most `max` characters of a reason; its descriptor stays only while the canonical text is whole. */
const cutReason = (text, i18n, max) => { const whole = String(text ?? ''); return { text: whole.slice(0, max), i18n: whole.length <= max ? i18n ?? null : null }; };
const REASON = 240, FAULT = 300;
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const scope = { catalog: 'capabilities', capabilities: 'capabilities', 'project.bind': 'link',
  'conversation.prepare': 'link', 'conversation.activate': 'link', 'conversation.pause': 'link', 'conversation.resume': 'link', 'conversation.cancel': 'link',
  'team.mirror.plan': 'mirror', 'team.mirror.apply': 'mirror', 'team.start': 'start' };
const DELAYS = [5000, 15000, 60000, 300000, 900000, 3600000];
const READ_ONLY = new Set(['catalog', 'capabilities', 'team.mirror.plan']);
const viewOperation = ({ operationId, pairId, operation, state, result, error, errorI18n }) => ({ operationId, pairId, operation, state, result, error, errorI18n });
const uuid = value => { if (!UUID_RE.test(value ?? '')) fail('errors.machineOps.uuid'); return value; };

export function createMachineService({ home, manager, bot, refresh = async () => {}, registryOptions = {}, transportOptions = {} }) {
  function checkHome() {
    const status = manager.storage.checkHome();
    if (!status.ok) fail('errors.machineOps.homeUnavailable', 'storage', { detail: status.detail });
  }
  checkHome();
  const file = path.join(home, 'state', 'machines', 'links.json'), loaded = readJsonFile(file);
  if (loaded.status !== 'ok' && loaded.status !== 'missing') fail('errors.machineOps.linksDamaged', 'storage');
  const data = loaded.value ?? { v: 1, links: [], outgoing: [], incoming: {}, projects: [] };
  if (data.v !== 1 || !Array.isArray(data.links) || !Array.isArray(data.outgoing) || !data.incoming) fail('errors.machineOps.linksFormat', 'storage');
  const registry = createMachineRegistry({ home, ...registryOptions, beforeWrite: checkHome });
  registry.identity(); registry.peers(); // fail before timers start; the optional service can then be isolated
  mkdirSync(path.dirname(file), { recursive: true }); // bootstrap only, never resurrect a missing home from a timer
  const opened = new Map(), running = new Map(), dispatching = new Set(), continuations = new Map();
  const linkActions = new Map();
  const helloRetries = new Map(), helloTasks = new Map();
  function withChat(chatId, task) {
    const previous = linkActions.get(chatId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    linkActions.set(chatId, next);
    void next.finally(() => { if (linkActions.get(chatId) === next) linkActions.delete(chatId); }).catch(() => {});
    return next;
  }
  const readResults = new Map();
  let closed = false, serviceError = null;
  function fault(error) {
    const cause = cutReason(error.message, error.i18n, FAULT);
    serviceError = { ...programText('service.machines.stopped', { detail: cause.text }, { detail: cause.i18n }), cause };
    sync.stop(); transport.onStop(); manager.changed();
  }
  const background = promise => { void promise.catch(fault); };
  const save = () => { try { checkHome(); writeJsonFile(file, data); } catch (error) { fault(error); throw error; } };
  const changed = id => manager.changed(id);
  const peer = pairId => { const p = registry.getPeer(pairId); if (p?.state !== 'ready') fail('errors.machineOps.notReady', 'not-ready'); return p; };
  const requireScope = (pairId, operation) => { const p = peer(pairId); if (!scope[operation] || !p.scopes.includes(scope[operation])) fail('errors.machineOps.scope', 'scope'); return p; };
  async function open(chatId) {
    const chat = manager.chat(chatId);
    const current = opened.get(chatId);
    if (current?.root === chat.store && !current.worker.closed) return current;
    const link = await manager.openLink(chat); opened.set(chatId, link); return link;
  }
  const transport = createTelegramTransport({ ...transportOptions, knownBot: registry.knownBot, acceptsHello: registry.acceptsHello,
    isActive: () => registry.peers().some(p => p.state !== 'revoked'), onFrame: receive,
    onProblem: ({ pairId, code, detail, detailI18n }) => {
      if (!pairId) return;
      const why = detail == null ? programText('service.machines.linkFailed', { code })
        : cutReason(`${code}: ${detail}`, detailI18n ? { key: 'service.machines.linkProblem', params: { code, detail: String(detail) }, labels: { detail: detailI18n } } : null, REASON);
      for (const row of data.links.filter(row => row.pairId === pairId)) keepError(row, why.text.slice(0, REASON), why.i18n);
      save(); changed();
    } });
  async function seal(pairId, kind, body, packetId) { return registry.seal(pairId, { kind, body, packetId }); }
  async function send(pairId, kind, body) {
    const p = peer(pairId);
    const bytes = kind ? (await seal(pairId, kind, encodeControl(body))).frame : body;
    return transport.send(p.peer, bytes);
  }
  const sync = createRecordSync({ links: () => data.links, registry, open, save, send, seal, changed });

  const linkBy = (pairId, conversationId) => data.links.find(row => row.pairId === pairId && row.conversationId === conversationId);
  function ensureLink(pairId, { chatId, remoteChatId, conversationId }, local = false) {
    uuid(conversationId); const p = peer(pairId);
    if ((data.cancelled ?? []).some(r => r.pairId === pairId && r.conversationId === conversationId)) fail('errors.machineOps.cancelledByOwner', 'conflict');
    if (!p.scopes.includes('conversations')) fail('errors.machineOps.noConversations');
    manager.chat(chatId);
    if (typeof remoteChatId !== 'string' || !remoteChatId) fail('errors.machineOps.noRemoteChat');
    const current = data.links.find(row => row.chatId === chatId || row.conversationId === conversationId);
    if (current) {
      if (current.pairId !== pairId || current.chatId !== chatId || current.remoteChatId !== remoteChatId || current.conversationId !== conversationId)
        fail('errors.machineOps.chatInOtherLink', 'conflict');
      return current;
    }
    const identity = local ? registry.identity() : p.peer;
    const row = { chatId, remoteChatId, pairId, conversationId, state: 'preparing', createdAt: new Date().toISOString(),
      requestedBy: { installationId: identity.installationId, address: identity.address } };
    data.links.push(row); save(); changed(); return row;
  }
  function activate(row) { return withChat(row.chatId, () => activateNow(row)); }
  async function activateNow(row) {
    if (!data.links.includes(row)) fail('errors.machineOps.prepareCancelled', 'conflict');
    const p = peer(row.pairId), me = registry.identity(), link = await open(row.chatId);
    if (!(await link.call('bridgeStatus'))) {
      const members = await link.participants();
      // A saved but never started team still has roles to advertise. This does not open models.
      for (const a of manager.chat(row.chatId).agents)
        if (!members.some(m => m.id === a.id)) await link.join(a.id, { name: a.name, role: a.prompt || a.name, harness: a.provider });
    }
    await link.call('bridgeActivate', { conversationId: row.conversationId, installationId: me.installationId,
      address: me.address, displayName: me.displayName, planId: row.conversationId,
      peers: [{ installationId: p.peer.installationId, address: p.peer.address, displayName: p.peer.displayName }] });
    for (const current of new Set([link, manager.chatRuntime(row.chatId).link].filter(Boolean))) {
      current.seen.clear(); current.memberships.clear(); current.handedCards.clear();
      for (const a of manager.chat(row.chatId).agents) await current.membership(a.id);
    }
    for (const live of manager.chatRuntime(row.chatId).agents.values()) live.rosterContext = true;
  }
  // A neighbour reads the permission modes in their canonical form: catalog keys of this installation stay local.
  const neighbourOptions = options => Array.isArray(options) ? options.map(({ labelKey, ...option }) => option) : options;
  async function catalog(pairId) {
    const snapshot = manager.snapshot();
    return { projects: snapshot.projects.map(({ id, name, kind }) => ({ id, name, kind })),
      projectBindings: data.projects.filter(row => row.pairId === pairId).map(({ projectId, remoteProjectId }) => ({ projectId, remoteProjectId })),
      chats: snapshot.chats.map(({ id, projectId, name, agents }) => ({ id, projectId, name,
        agents: agents.map(({ id, name, provider, model, effort, coordinator }) => ({ id, name, provider, model, effort, coordinator })) })),
      providers: (await manager.discover()).map(({ id, label, ok, models, permissions, permissionOptions }) => ({ id, label, ok, models, permissions,
        permissionOptions: neighbourOptions(permissionOptions) })) };
  }
  async function mirrorPlan(args) {
    const project = manager.project(args.projectId);
    // The neighbour reads the canonical provider rows: descriptors of this installation stay local.
    const providers = (await manager.discover()).map(({ errorI18n, ...provider }) => Array.isArray(provider.permissionOptions)
      ? { ...provider, permissionOptions: neighbourOptions(provider.permissionOptions) } : provider);
    if (project.kind === 'control') fail('errors.machineOps.controlMirror');
    if (!Array.isArray(args.agents) || !args.agents.length || args.agents.length > 50) fail('errors.machineOps.teamRequired');
    const problems = [];
    for (const a of args.agents) {
      const provider = providers.find(p => p.id === a.provider);
      const model = provider?.models?.find(m => (typeof m === 'string' ? m : m.id) === a.model);
      if (!provider?.ok) problems.push({ agentId: a.id, reason: 'provider', value: a.provider });
      else if (a.model && !model) problems.push({ agentId: a.id, reason: 'model', value: a.model });
      else if (a.effort && model && !((model.efforts ?? model.reasoningEfforts ?? []).some(e => (typeof e === 'string' ? e : e.id) === a.effort)))
        problems.push({ agentId: a.id, reason: 'effort', value: a.effort });
    }
    return { projectId: project.id, projectName: project.name, paths: project.paths, providers, problems,
      agents: args.agents.map(a => ({ id: a.id, name: a.name, provider: a.provider, model: a.model, effort: a.effort,
        coordinator: Boolean(a.coordinator), prompt: typeof a.prompt === 'string' ? a.prompt : '', paths: null })) };
  }
  async function perform(pairId, operation, args, operationId, requestHash) {
    requireScope(pairId, operation);
    if (operation === 'catalog' || operation === 'capabilities') return catalog(pairId);
    if (operation === 'project.bind') {
      manager.project(args.projectId);
      if (typeof args.remoteProjectId !== 'string' || !args.remoteProjectId) fail('errors.machineOps.remoteProjectRequired');
      data.projects = data.projects.filter(r => r.pairId !== pairId || r.remoteProjectId !== args.remoteProjectId);
      data.projects.push({ pairId, projectId: args.projectId, remoteProjectId: args.remoteProjectId }); save(); return { ok: true };
    }
    if (operation === 'conversation.prepare') {
      const row = ensureLink(pairId, args), binding = await (await open(row.chatId)).call('bridgeStatus');
      if (binding && binding.conversationId !== row.conversationId) fail('errors.machineOps.otherConversation', 'conflict');
      return { conversationId: row.conversationId, chatId: row.chatId, state: row.state };
    }
    if (operation === 'conversation.cancel') {
      uuid(args.conversationId);
      const row = linkBy(pairId, args.conversationId);
      return withChat(row?.chatId ?? args.conversationId, async () => {
      if (row && await (await open(row.chatId)).call('bridgeStatus')) fail('errors.machineOps.activationStartedPause', 'conflict');
      data.cancelled ??= [];
      if (!data.cancelled.some(r => r.pairId === pairId && r.conversationId === args.conversationId)) data.cancelled.push({ pairId, conversationId: args.conversationId });
      data.links = data.links.filter(r => r !== row); save(); changed();
      return { conversationId: args.conversationId, state: 'cancelled' };
      });
    }
    if (operation.startsWith('conversation.')) {
      const row = linkBy(pairId, args.conversationId); if (!row) fail('errors.machineOps.notPrepared');
      if (operation === 'conversation.activate') {
        await activate(row);
        if (row.state === 'preparing') row.state = 'active'; // a retry must not undo a later owner pause
      }
      else {
        row.state = operation === 'conversation.pause' ? 'paused' : 'active';
        if (row.state === 'active') { row.reconciling = true; row.reconcileAttempts = 0; row.reconcileDue = 0; }
      }
      keepError(row, null); save(); changed(row.chatId);
      void sync.announce(pairId).catch(() => {});
      return { conversationId: row.conversationId, chatId: row.chatId, state: row.state };
    }
    if (operation === 'team.mirror.plan') return mirrorPlan(args);
    if (operation === 'team.mirror.apply') {
      const prior = manager.storage.catalog.chats.find(chat => chat.creationOperation?.pairId === pairId && chat.creationOperation?.operationId === operationId);
      if (prior) { if (prior.creationOperation.requestHash !== requestHash) fail('errors.machineOps.otherChatCreated', 'conflict'); return { chatId: prior.id, state: manager.chatRuntime(prior.id).state }; }
      const plan = await mirrorPlan(args);
      if (plan.problems.length) return { applied: false, ...plan };
      const agents = plan.agents.map(a => ({ ...a, permissions: manager.catalog.settings.remotePermissions?.[a.provider] ?? 'ask' }));
      const chat = await manager.createChat({ projectId: args.projectId, name: args.name, agents,
        creationOperation: { pairId, operationId, requestHash } });
      return { applied: true, chatId: chat.id, state: 'stopped' };
    }
    if (operation === 'team.start') {
      // Only a newly identified owner/controller operation reaches this call.
      await manager.startChat(args.chatId);
      return { chatId: args.chatId, state: manager.chatRuntime(args.chatId).state };
    }
    fail('errors.machineOps.unknown');
  }

  async function incoming(pairId, request) {
    const { operationId, operation, args = {}, requestHash } = request;
    uuid(operationId); requireScope(pairId, operation);
    if (!args || typeof args !== 'object' || Array.isArray(args) || requestHash !== digest({ operation, args })) fail('errors.machineOps.badArgs');
    const readOnly = READ_ONLY.has(operation), key = `${pairId}/${operationId}`;
    const previous = data.incoming[key] ?? readResults.get(key);
    if (previous && previous.requestHash !== requestHash) fail('errors.machineOps.idUsed', 'conflict');
    if (running.has(key)) return running.get(key);
    const job = (async () => {
      let row = previous;
      if (row?.state === 'running' && ['team.start', 'project.bind', 'conversation.pause', 'conversation.resume'].includes(operation)) {
        row.state = 'uncertain'; row.error = programText('errors.machineOps.uncertain').text; save();
      }
      if (!row || row.state === 'running') {
        row = { operationId, operation, requestHash, state: 'running', createdAt: new Date().toISOString() };
        if (readOnly) { if (readResults.size >= 64) readResults.delete(readResults.keys().next().value); readResults.set(key, row); }
        else { data.incoming[key] = row; save(); }
        try {
          row.result = await perform(pairId, operation, args, operationId, requestHash); row.state = 'done';
          encodeControl(row); // report an overlarge result instead of retrying an unsendable result forever
        }
        catch (error) { row.state = 'error'; delete row.result; row.error = String(error.message).slice(0, 500); }
        row.completedAt = new Date().toISOString(); if (!readOnly) save(); changed();
      }
      await send(pairId, 'result', row);
    })().finally(() => running.delete(key));
    running.set(key, job); return job;
  }
  function request(pairId, operation, args = {}, { operationId = randomUUID(), continuation = null } = {}) {
    uuid(operationId); requireScope(pairId, operation);
    if (!args || typeof args !== 'object' || Array.isArray(args)) fail('errors.machineOps.argsObject');
    const requestHash = digest({ operation, args }), previous = data.outgoing.find(row => row.operationId === operationId);
    if (previous) {
      if (previous.requestHash !== requestHash || previous.pairId !== pairId) fail('errors.machineOps.idUsed', 'conflict');
      return shownRow(viewOperation(previous));
    }
    const row = { operationId, pairId, operation, args, requestHash, state: 'pending', attempts: 0, due: 0, continuation, createdAt: Date.now() };
    // Validate size before storing an unsendable request forever.
    encodeControl({ operationId, operation, args, requestHash });
    data.outgoing.push(row); save(); changed(); background(flush(row)); return shownRow(viewOperation(row));
  }
  async function flush(row) {
    if (closed || row.state !== 'pending' || row.due > Date.now() || dispatching.has(row.operationId) || !transport.status().online) return;
    dispatching.add(row.operationId);
    try { row.due = Date.now() + DELAYS[Math.min(row.attempts++, DELAYS.length - 1)]; save();
      await send(row.pairId, 'operation', { operationId: row.operationId, operation: row.operation, args: row.args, requestHash: row.requestHash }); }
    catch (error) { const why = cutReason(error.message, error.i18n, REASON); keepError(row, why.text, why.i18n); save(); }
    finally { dispatching.delete(row.operationId); }
  }
  async function continueOperation(result) {
    if (closed || !result.continuation || result.state === 'pending' || result.continued || continuations.has(result.operationId)
      || (result.continueDue ?? 0) > Date.now()) return;
    const task = (async () => {
      const row = linkBy(result.pairId, result.continuation.conversationId); if (!row) return;
      if (result.state !== 'done') { row.state = 'error'; keepError(row, result.error, result.errorI18n); result.continued = true; save(); changed(); return; }
      if (result.continuation.phase === 'prepare') {
        await activate(row);
        row.activateOperationId ??= randomUUID(); save();
        request(row.pairId, 'conversation.activate', { conversationId: row.conversationId },
          { operationId: row.activateOperationId, continuation: { conversationId: row.conversationId, phase: 'activate' } });
      } else { if (row.state === 'preparing') row.state = 'active'; keepError(row, null); save(); void sync.announce(row.pairId).catch(() => {}); }
      result.continued = true; save(); changed(row.chatId);
    })().catch(error => {
      result.continueDue = Date.now() + DELAYS[Math.min(result.continueAttempts ?? 0, DELAYS.length - 1)];
      result.continueAttempts = (result.continueAttempts ?? 0) + 1;
      const row = linkBy(result.pairId, result.continuation.conversationId); if (row) { keepError(row, error.message, error.i18n); save(); changed(); }
    })
      .finally(() => continuations.delete(result.operationId));
    continuations.set(result.operationId, task); return task;
  }
  async function receive({ bytes, botId }) {
    const header = peekFrame(bytes);
    if (header.kind === 'hello') {
      const value = await registry.handleHello(bytes, { botId });
      await transport.send(value.peer, value.reply); changed(); void sync.announce(value.pairId).catch(() => {}); return;
    }
    if (header.kind === 'ready') { const value = await registry.ready(bytes, { botId }); changed(); void sync.announce(value.pairId).catch(() => {}); return; }
    const frame = await registry.open(bytes, { botId });
    const body = frame.header.kind === 'record' ? frame.body : decodeControl(frame.body);
    if (frame.header.kind === 'operation' || frame.header.kind === 'result') sync.arrived(frame.pairId);
    if (frame.header.kind === 'operation') {
      try { return await incoming(frame.pairId, body); }
      catch (error) {
        if (UUID_RE.test(body.operationId ?? '') && /^[a-f0-9]{64}$/.test(body.requestHash ?? ''))
          await send(frame.pairId, 'result', { operationId: body.operationId, requestHash: body.requestHash, state: 'error', error: String(error.message).slice(0, 500) });
        else throw error;
        return;
      }
    }
    if (frame.header.kind === 'result') {
      if (body.result === 'pair-revoked') { await registry.revoke(frame.pairId, { notify: false }); for (const row of data.links.filter(r => r.pairId === frame.pairId)) row.state = 'paused'; save(); changed(); return; }
      const row = data.outgoing.find(r => r.pairId === frame.pairId && r.operationId === body.operationId);
      if (!row || row.state !== 'pending' || row.requestHash !== body.requestHash || !['done', 'error', 'uncertain'].includes(body.state)) return;
      // The neighbour's words stay as they came; this machine only says whose words they are.
      Object.assign(row, { state: body.state, result: body.result });
      keepError(row, body.error, body.error == null ? null : describedText(body.error, 'service.machines.remoteError', { detail: String(body.error) }).i18n);
      delete row.args; save(); changed();
      return continueOperation(row);
    }
    return sync.receive(frame.pairId, frame.header.kind, body);
  }
  async function ready(context) {
    if (serviceError) return;
    transport.onReady(context);
    helloRetries.clear();
    for (const row of registry.pendingHellos()) await flushHello(row);
    await sync.start();
    for (const row of data.outgoing) { if (row.state === 'pending') { row.due = 0; background(flush(row)); } else background(continueOperation(row)); }
  }
  async function flushHello(row) {
    if (closed || !transport.status().online || Date.parse(row.expiresAt) <= Date.now()) return;
    if (helloTasks.has(row.pairId)) return helloTasks.get(row.pairId);
    const previous = helloRetries.get(row.pairId);
    if ((previous?.due ?? 0) > Date.now()) return;
    const attempts = previous?.attempts ?? 0;
    helloRetries.set(row.pairId, { attempts: attempts + 1, due: Date.now() + DELAYS[Math.min(attempts, DELAYS.length - 1)] });
    // The persisted hello keeps the same packetId even if the ready reply was lost.
    const task = transport.send(row.peer, row.frame).catch(() => {}).finally(() => helloTasks.delete(row.pairId));
    helloTasks.set(row.pairId, task); return task;
  }
  const timer = setInterval(() => {
    if (serviceError || closed) return;
    try {
    for (const row of registry.pendingHellos()) background(flushHello(row));
    const completedReads = data.outgoing.filter(row => READ_ONLY.has(row.operation) && row.state !== 'pending');
    const discard = new Set(completedReads.filter((row, i) => i < completedReads.length - 64 || Date.now() - (row.createdAt ?? 0) > 600000));
    if (discard.size) { data.outgoing = data.outgoing.filter(row => !discard.has(row)); save(); }
    for (const row of data.outgoing) { background(flush(row)); if (!row.continued && row.continuation) background(continueOperation(row)); }
    } catch (error) { fault(error); }
  }, 2000);
  timer.unref();
  // Errors kept in links and operations are read in the installation language; the stored text does not change.
  const language = () => manager.language ?? 'ru';
  // A translated own reason keeps the limit of the stored one; the neighbour's words are shown as they came.
  function shownRow(row) {
    const view = renderFields(language(), row, ['error']);
    if (row.errorI18n && row.errorI18n.key !== 'service.machines.remoteError' && typeof view.error === 'string') view.error = view.error.slice(0, REASON);
    return view;
  }
  function shownFault() {
    const { cause } = serviceError;
    return renderStored(language(), { key: serviceError.i18n.key, params: { detail: renderStored(language(), cause.i18n, cause.text).slice(0, FAULT) } }, serviceError.text);
  }
  function status() {
    return { identity: registry.identity(), peers: registry.peers(), error: serviceError ? shownFault() : null,
      links: data.links.map(({ sending, registered, ...row }) => shownRow(row)),
      operations: data.outgoing.map(row => shownRow(viewOperation(row))), transport: transport.status() };
  }
  async function execute(operation, args = {}, origin = {}) {
    if (serviceError && operation !== 'machine.status') failWith(serviceError, 'storage');
    if (origin.channel === 'conversation' || origin.source === 'agent-message') fail('errors.machineOps.agentMessage', 'scope');
    if (args.operationId !== undefined) uuid(args.operationId);
    switch (operation) {
      case 'machine.status': return status();
      case 'machine.configure': { const value = await registry.configure(args); changed(); return value; }
      case 'machine.invite': { const value = await registry.invite({ bot: bot(), scopes: args.scopes }); await refresh(); changed(); return value; }
      case 'machine.accept': { const value = await registry.accept(args.invitation, { bot: bot() }); await refresh(); for (const row of registry.pendingHellos().filter(r => r.pairId === value.pairId)) await flushHello(row); changed(); return { pairId: value.pairId, state: value.state, peer: value.peer }; }
      case 'machine.revoke': {
        const target = registry.getPeer(args.pairId)?.peer, value = await registry.revoke(args.pairId);
        for (const row of data.links.filter(row => row.pairId === args.pairId)) row.state = 'paused'; save();
        if (value.frame && target) await transport.send(target, value.frame).catch(() => {}); changed(); return { pairId: value.pairId, state: value.state };
      }
      case 'machine.remote': return request(args.pairId, args.operation, args.args ?? {}, { operationId: args.operationId });
      case 'bridge.link': {
        const current = data.links.find(row => row.chatId === args.chatId);
        if (current) { if (current.pairId !== args.pairId || current.remoteChatId !== args.remoteChatId) fail('errors.machineOps.chatLinked', 'conflict'); return shownRow(current); }
        const row = ensureLink(args.pairId, { ...args, conversationId: randomUUID() }, true);
        row.prepareOperationId = args.operationId ?? randomUUID(); save();
        return request(row.pairId, 'conversation.prepare', { conversationId: row.conversationId, chatId: row.remoteChatId, remoteChatId: row.chatId },
          { operationId: row.prepareOperationId, continuation: { conversationId: row.conversationId, phase: 'prepare' } });
      }
      case 'bridge.pause': case 'bridge.resume': {
        const row = data.links.find(row => row.chatId === args.chatId); if (!row) fail('errors.machineOps.chatNotLinked');
        if (args.operationId && data.outgoing.some(o => o.operationId === args.operationId)) {
          request(row.pairId, operation === 'bridge.pause' ? 'conversation.pause' : 'conversation.resume', { conversationId: row.conversationId }, { operationId: args.operationId });
          return shownRow(row); // a replay does not undo a later local pause or resume
        }
        if (!(await (await open(row.chatId)).call('bridgeStatus'))) fail('errors.machineOps.notActivated');
        row.state = operation === 'bridge.pause' ? 'paused' : 'active'; keepError(row, null); save(); changed(row.chatId);
        if (row.state === 'active') { row.reconciling = true; row.reconcileAttempts = 0; row.reconcileDue = 0; save(); }
        request(row.pairId, operation === 'bridge.pause' ? 'conversation.pause' : 'conversation.resume', { conversationId: row.conversationId }, { operationId: args.operationId });
        if (row.state === 'active') void sync.announce(row.pairId).catch(() => {}); return shownRow(row);
      }
      case 'bridge.cancel': {
        const row = data.links.find(r => r.chatId === args.chatId);
        if (!row) return { chatId: args.chatId, state: 'cancelled' };
        return withChat(row.chatId, async () => {
        if (await (await open(row.chatId)).call('bridgeStatus')) fail('errors.machineOps.activationStartedUsePause', 'conflict');
        request(row.pairId, 'conversation.cancel', { conversationId: row.conversationId }, { operationId: args.operationId });
        for (const op of data.outgoing.filter(o => o.continuation?.conversationId === row.conversationId)) {
          op.continued = true; op.state = 'error'; Object.assign(op, programField('error', 'service.machines.cancelledByOwner')); delete op.args;
        }
        data.cancelled ??= []; data.cancelled.push({ pairId: row.pairId, conversationId: row.conversationId });
        data.links = data.links.filter(r => r !== row); save(); changed(); return { chatId: row.chatId, state: 'cancelled' };
        });
      }
      case 'bridge.mirror.plan': case 'bridge.mirror.apply': {
        const chat = manager.chat(args.chatId), agents = args.agents ?? chat.agents.map(a => ({ id: a.id, name: a.name, provider: a.provider,
          model: a.model, effort: a.effort, coordinator: a.coordinator, prompt: a.prompt }));
        return request(args.pairId, operation === 'bridge.mirror.plan' ? 'team.mirror.plan' : 'team.mirror.apply',
          { projectId: args.remoteProjectId, name: args.name ?? chat.name, agents }, { operationId: args.operationId });
      }
      default: fail('errors.machineOps.unknownMachine');
    }
  }
  return { registry, execute, status, peerHandler: { ...transport, onReady: ready, onStop() { sync.stop(); transport.onStop(); } },
    async close() { closed = true; clearInterval(timer); sync.stop(); transport.onStop(); await sync.close(); await Promise.allSettled([...helloTasks.values(), ...running.values(), ...continuations.values(), ...linkActions.values()]); },
  };
}
