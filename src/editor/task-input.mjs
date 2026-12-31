import { randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { journalInventory } from './journal-parts.mjs';
import { Journal } from './journal.mjs';
import { chatPaths } from './layout.mjs';
import { taskMarker } from './ui/task-marker.js';
import { conflict, invalid, fields, uuid } from './task-commands.mjs';
import { currentTask, memberKey, inputOutcome } from './task-progress.mjs';
import { digest } from './turn-history.mjs';

const separate = ticket => ticket && ticket.mode !== 'continue';
// After a definitive outcome only the mailbox mark or release remains.
// Neither operation uses the idle session.
export const pendingHandoff = live => !!(live.deliveryTask && !live.delivery?.accepted &&
  !live.acceptedDelivery && !live.releasingDelivery && !live.heldDelivery?.retryBlocked);
const validKey = key => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key);
const number = v => Number.isSafeInteger(v) && v >= 0;

function validate(spec) {
  const i = spec.taskIntent;
  fields(i, ['version','id','runId','member','boundary','revision','current','currentVersion','mode',
    'literal','source','taskId','title','defer','cancelKey']);
  const marker = !i.literal && taskMarker(spec.text);
  if (i.version !== 1 || !uuid(i.id) || !uuid(i.runId) || !number(i.boundary) ||
      i.mode === 'use' && (!number(i.currentVersion) || !number(i.revision)) ||
      !['new','use','none','continue'].includes(i.mode) ||
      spec.origin || (spec.whenBusy && spec.whenBusy !== 'steer') || typeof spec.text !== 'string' ||
      (i.literal !== undefined && typeof i.literal !== 'boolean') ||
      (i.defer !== undefined && typeof i.defer !== 'boolean') ||
      (i.defer ? i.source !== 'marker' || !validKey(i.cancelKey) : i.cancelKey !== undefined)) invalid();
  if (marker && (i.mode !== 'new' || (!marker.body && !spec.attachments?.length))) invalid();
  if (i.mode === 'new') {
    if (!(i.source === 'button' || i.source === 'marker' && marker) || typeof i.title !== 'string' ||
        !i.title.trim() || i.title.length > 160 || /[\x00-\x1f]/.test(i.title)) invalid();
  } else if (i.title !== undefined || i.source !== undefined) invalid();
  if (i.mode === 'use' ? !uuid(i.taskId) : i.taskId !== undefined) invalid();
}

// One manager owns the whole scope. Only hashes and the client request ID
// survive the run. A cancellation capability is never copied to a receipt.
export class TaskInputs {
  constructor(manager) { this.m = manager; this.tickets = new Map(); this.order = 0; }

  scope(chat, agent, id) { return digest([chat.projectId, chat.id, agent.id, agent.generation, id]); }

  gate(chat, agent, live) {
    const m = this.m, rt = m.chatRuntime(chat.id);
    const ready = !!(live.session && rt.state === 'running' && !rt.removing && !rt.membershipTask &&
      !m.closing && !m.closed && !live.stopUnconfirmed && !live.closing && !m.health(chat.id).fault);
    const free = ready && !live.permissionTask && !live.approvals.size && !live.turn && live.state === 'idle' &&
      (!live.heldDelivery || live.heldDelivery.retryBlocked) && !(live.delivery?.attempted && pendingHandoff(live)) &&
      !m.inputHeld(live, null, true) && live.session.isIdle?.() === true;
    return { member: agent.generation ?? null, runId: live.runId ?? null, boundary: live.taskBoundary ?? 0,
      immediate: free && !live.queue.length && !live.transition, defer: ready && !live.transition,
      pending: live.transition?.id ?? null, phase: live.transition?.status ?? null,
      behind: !!live.transition && !this.steer(agent, live) };
  }

  steer(agent, live) {
    return live.turn && !live.permissionTask && !this.m.inputHeld(live) &&
      (agent.provider === 'fake' || agent.provider === 'codex' && live.session?.turnId === live.turn);
  }

  data(chat, agent) {
    this.m.progress.sync(chat, agent);
    return this.m.tasks.read(this.m.project(chat.projectId), chat).data;
  }

  // A cold status check never opens a writer or waits for a report.
  checking = new Map();
  checked = new Map();

  lookup(chat, agent, id, hash) {
    const ticket = this.tickets.get(this.scope(chat, agent, id));
    const storage = this.m.storage, key = chat.id + '/' + agent.id;
    const active = storage.journals.get(key);
    if (ticket || active && !active.problem) return this.status(chat,agent,id,hash,active);
    if (active) return {status:'unknown'};
    const parent = chatPaths(chat.dir).sessionsDir;
    const file = storage.journalFile(chat.id,agent.id);
    const inventory = () => {
      try {
        storage.inspectHistory(chat.id,agent.id);
        return journalInventory(file,parent);
      } catch { return null; }
    };
    const floor = chat.journalThrough?.[agent.id] ?? 0;
    const cached = this.checked.get(key);
    if (cached && cached.agent === agent && cached.floor === floor) {
      const current = inventory();
      if (!current) return {status:'unknown'};
      if (isDeepStrictEqual(cached.files,current)) {
        if (cached.reader) return this.status(chat,agent,id,hash,cached.reader);
        if (Date.now() < cached.retryAt) return {status:'unknown'};
      }
    }
    this.checked.delete(key);
    let scan = this.checking.get(key);
    if (!scan) {
      let files;
      scan = nextTurn().then(async()=>{
        files = inventory();
        if (!files) return;
        const reader = await Journal.reader(file,{parent});
        if (this.m.closed || reader.problem || reader.initializationFault ||
            reader.dialogue.state.last < floor || floor !== (chat.journalThrough?.[agent.id] ?? 0) ||
            !isDeepStrictEqual(files,inventory())) return;
        // Keep the request index alone, never a second journal writer.
        return {dialogue:{byRequest:reader.dialogue.byRequest}};
      }).catch(()=>undefined).then(reader=>{
        // An inconclusive scan is a result too. Never interpret it as
        // permission to post again. A repaired file invalidates it at once.
        if (!this.m.closed) {
          if (this.checked.size>=8) this.checked.delete(this.checked.keys().next().value);
          this.checked.set(key,{agent,floor,files,reader,retryAt:Date.now()+30000});
        }
        return reader;
      }).finally(()=>this.checking.delete(key));
      this.checking.set(key,scan);
    }
    return scan.then(reader => {
      const j = storage.journals.get(key) ?? reader;
      if (this.m.chat(chat.id)!==chat || this.m.agent(chat,agent.id)!==agent ||
          !j || j.problem || j.initializationFault || j.pendingWrite) return {status:'unknown'};
      return this.status(chat,agent,id,hash,j);
    });
  }

  async result(chatId, agentId, id) {
    if (!uuid(id)) invalid();
    const chat = this.m.chat(chatId), agent = this.m.agent(chat,agentId);
    const result = this.lookup(chat,agent,id);
    if (result?.then) {
      result.catch(()=>{});
      return {runId:this.m.agentRuntime(chatId,agentId).runId,result:{status:'checking'}};
    }
    return {runId:this.m.agentRuntime(chatId,agentId).runId,result};
  }

  status(chat, agent, id, hash, journal) {
    const ticket = this.tickets.get(this.scope(chat, agent, id));
    const stored = (journal ?? this.m.storage.journals.get(chat.id+'/'+agent.id))?.dialogue.byRequest.get(id);
    if (stored && stored.request.member !== (agent.generation ?? null)) conflict();
    if (!ticket && !stored) return null;
    if (hash && (ticket?.hash ?? stored.request.hash) !== hash) conflict();
    const status = stored ? inputOutcome(stored) : ticket.status;
    return { inputId: ticket?.inputId ?? JSON.parse(stored.id)[1], queued: status === 'queued', status };
  }

  context(chatId, agentId, id, cached = false, choices = false) {
    const chat = this.m.chat(chatId), agent = this.m.agent(chat, agentId);
    const live = this.m.agentRuntime(chatId, agentId);
    if (id != null && !uuid(id)) invalid();
    if (!cached && this.m.progress.failures.has(chatId)) this.m.progress.ensure(chat);
    const data = cached ? this.m.tasks.cached(chat) : this.data(chat,agent);
    if (!data && !this.selection(data,agent,live)) return {...this.gate(chat,agent,live), unavailable:true,
      ...(id && {result:this.status(chat,agent,id)})};
    const { taskId, version, pending, title, at } = this.selection(data,agent,live);
    const list = choices && data ? Object.values(data.tasks).filter(task=>!task.closed)
      .map(({id,title})=>({id,title})) : undefined;
    return { ...this.gate(chat, agent, live), current: taskId, currentVersion: version, revision: data?.revision, choices:list,
      ...(pending && {selectionPending:true,selectedAt:at}),
      title: data?.tasks[taskId]?.title ?? title ?? null, ...(id && { result: this.status(chat, agent, id) }) };
  }

  cancel(chatId, agentId, body) {
    fields(body, ['inputId','runId','cancelKey']);
    const live = this.m.agentRuntime(chatId, agentId);
    const t = live.transition;
    if (!t || t.status !== 'queued' || t.id !== body.inputId || t.runId !== body.runId ||
        live.runId !== t.runId || !validKey(body.cancelKey) || !t.cancel ||
        !timingSafeEqual(Buffer.from(t.cancel), Buffer.from(digest(body.cancelKey)))) conflict();
    const index = live.queue.findIndex(input => input.ticket === t);
    if (index < 0) conflict();
    live.queue.splice(index, 1);
    this.release(live, t, 'cancelled');
    this.m.changed(chatId);
    this.m.drainInput(chatId, agentId);
    return { status: 'cancelled' };
  }

  release(live, t, status) {
    if (!t) return;
    t.status = status;
    if (live.transition === t) live.transition = null;
  }

  discard(live) {
    live.taskWait?.abort();
    live.taskWait = null;
    for (const input of live.queue) {
      input.queueGuard?.reject();
      input.queueGuard?.leave();
      this.release(live, input.ticket, 'cancelled');
    }
    if (live.transition) this.release(live, live.transition, live.transition.status === 'checking' ? 'refused' : 'unknown');
    live.queue = [];
  }

  reserve(chatId, agentId, spec) {
    const m = this.m, i = spec.taskIntent;
    validate(spec);
    const chat = m.chat(chatId), agent = m.agent(chat, agentId), live = m.agentRuntime(chatId, agentId);
    const key = this.scope(chat, agent, i.id);
    const hash = digest([m.storage.rootId,key,spec]);
    const known = this.lookup(chat, agent, i.id, hash);
    if (known?.then) return known.then(result => {
      if (result) return result;
      const retry = this.status(chat,agent,i.id,hash);
      return retry ?? this.create(chatId,agentId,spec,key,hash);
    });
    return known ?? this.create(chatId,agentId,spec,key,hash);
  }

  create(chatId,agentId,spec,key,hash) {
    const m = this.m, i = spec.taskIntent;
    const chat = m.chat(chatId), agent = m.agent(chat,agentId), live = m.agentRuntime(chatId,agentId);
    if (this.scope(chat,agent,i.id) !== key) conflict();
    const { cancelKey, ...intent } = i;
    const t = { ...intent, hash, cancel: cancelKey && digest(cancelKey), status: 'checking',
      order: ++this.order, inputId: 'in-' + randomUUID() };
    this.tickets.set(key, t);
    const refuse = error => {
      this.release(live, t, 'refused');
      m.changed(chatId);
      m.drainInput(chatId, agentId);
      throw error;
    };
    const submit = () => {
      if (t.status !== 'checking' || live.runId !== t.runId) conflict();
      const result = m.submitInput(chatId, agentId, { ...spec, text: spec.text.trim() }, t);
      if (t.status === 'checking') t.status = result.queued ? 'queued' : 'submitted';
      m.changed(chatId);
      return { ...result, status: t.status };
    };
    try {
      const gate = this.gate(chat, agent, live);
      if (gate.runId !== i.runId || gate.member !== i.member) conflict();
      if (separate(t)) {
        if (t.defer ? !gate.defer : !gate.immediate || t.boundary !== gate.boundary) conflict();
        this.target(chat, agent, live, t);
        live.transition = t;
        if (!t.defer && pendingHandoff(live)) {
          m.changed(chatId);
          return live.deliveryTask.then(submit).catch(refuse);
        }
      }
      return submit();
    } catch (error) { return refuse(error); }
  }

  // Only in-memory operational state is consulted on the input path.
  known(chat) {
    return this.m.tasks.cached(chat);
  }

  target(chat, agent, live, t) {
    if (live.runId !== t.runId || (agent.generation ?? null) !== t.member) conflict();
    if (t.mode !== 'use') return;
    const data = this.known(chat);
    if (!data || data.revision < t.revision) {
      t.unverified = true;
      return;
    }
    const choice = this.selection(data,agent,live);
    if (choice.version !== t.currentVersion || choice.taskId !== t.current ||
        !data.tasks[t.taskId] || data.tasks[t.taskId].closed || data.flow?.closed[t.taskId] > t.revision ||
        data.history.slice(t.revision).some(r => r.changes.some(
          c => c.area === 'tasks' && c.key === t.taskId && !c.before))) conflict();
    return data;
  }

  // The UI and the next ordinary turn must see the same accepted choice.
  // Once projected, or fenced by a subsequent close, respect the saved decision.
  selection(data,agent,live) {
    const last = live.selection;
    const saved = data && currentTask(data,agent);
    if (!last || last.member !== (agent.generation ?? null) || data?.flow?.starts[last.identity] ||
        data?.flow?.closed[last.taskId] > last.seen) return saved;
    return {...last,pending:true,version:saved?.version ?? 0};
  }

  inheritedTask(chat, agent) {
    const choice = this.selection(this.known(chat),agent,this.m.agentRuntime(chat.id,agent.id));
    return choice ? {taskAtStart:choice.taskId} : {taskAtStartUnknown:true};
  }

  request(chat, agent, live, input) {
    const t = input.ticket, explicit = separate(t);
    if (input.source !== 'owner' || input.origin) return;
    let data;
    if (explicit) {
      const rt = this.m.chatRuntime(chat.id);
      if (live.transition !== t || (!t.defer && live.taskBoundary !== t.boundary) ||
          (t.defer && live.queue[0] !== input) || rt.removing || rt.membershipTask || rt.state !== 'running' ||
          live.state !== 'idle' || live.turn || live.approvals.size || live.permissionTask || live.stopUnconfirmed ||
          pendingHandoff(live) || !live.session.isIdle?.() ||
          this.m.inputHeld(live, null, true)) conflict();
      data = this.target(chat, agent, live, t);
      t.status = 'submitted';
    }
    const inherited = !explicit && this.inheritedTask(chat,agent);
    const preceding = data && this.selection(data,agent,live);
    const taskId = !explicit ? inherited.taskAtStart :
      t.mode === 'new' ? (t.createdId ??= randomUUID()) : t.taskId ?? null;
    if (!t && !taskId && !live.transition && !inherited?.taskAtStartUnknown) return;
    return { version: 1, id: t?.id ?? randomUUID(), hash: t?.hash ?? digest(input.inputId), mode: t?.mode ?? 'continue',
      taskId: taskId ?? null, seen: data?.revision ?? t?.revision ?? 0,
      ...(preceding?.pending && {previousSelection:preceding.identity}),
      ...(t?.unverified && {unverified:true}), ...(inherited?.taskAtStartUnknown && {unknown:true}),
      ...(!explicit && live.transition && { after: live.transition.id }), member: agent.generation ?? null, name: agent.name,
      ...(agent.provider === 'claude' && { claude: true }), ...(t?.title && { title: t.title.trim() }) };
  }

  checkPrompt(chat, agent, live, ticket, session) {
    const rt = this.m.chatRuntime(chat.id);
    if (live.session !== session || rt.removing || rt.membershipTask || rt.state !== 'running' ||
        live.transition !== ticket || live.turn || live.closing || live.stopUnconfirmed || live.permissionTask ||
        live.modelChange || live.approvals.size || this.m.health(chat.id).fault || this.m.closing) conflict();
    this.target(this.m.chat(chat.id), this.m.agent(this.m.chat(chat.id), agent.id), live, ticket);
  }

  observed(chatId, agentId, event) {
    if (!['input-status','turn-completed','turn-started'].includes(event.type)) return;
    const live = this.m.agentRuntime(chatId, agentId), t = live.transition;
    if (!t || t.status !== 'submitted') return;
    if (event.type === 'turn-completed') t.completed = true;
    const dialogue = this.m.storage.journal(chatId, agentId).dialogue;
    const input = dialogue.byRequest.get(t.id);
    if (!input) return;
    const outcome = inputOutcome(input);
    const started = outcome === 'accepted' && input.history.some(h => h.status === 'accepted' && h.key &&
      (dialogue.state.open?.key === h.key || dialogue.state.rows.some(row => row.key === h.key)));
    if (started || outcome === 'refused' || (event.type === 'turn-completed' && live.session?.isIdle?.())) {
      if (started && !input.request.unverified) {
        const agent = this.m.agent(this.m.chat(chatId),agentId);
        const accepted = input.history.find(h=>h.status === 'accepted' && h.key);
        live.selection = {member:t.member,taskId:input.request.taskId,seen:input.request.seen,
          title:input.request.title,at:accepted.at,identity:digest([memberKey(agent),dialogue.state.generation,accepted.key])};
      }
      this.release(live, t, started ? 'accepted' : outcome);
      this.m.changed(chatId);
    }
  }

  wait(chatId, agentId, live) {
    const session = live.session;
    if (live.taskWait || !session?.waitForIdle || session.isIdle?.()) return;
    const controller = live.taskWait = new AbortController();
    session.waitForIdle(controller.signal).then(() => {
      if (live.session !== session || controller.signal.aborted) return;
      live.taskWait = null;
      if (live.transition?.completed) this.release(live, live.transition, 'unknown');
      this.m.changed(chatId);
      this.m.drainInput(chatId, agentId);
    }, () => {}).finally(() => { if (live.taskWait === controller) live.taskWait = null; });
  }
}
