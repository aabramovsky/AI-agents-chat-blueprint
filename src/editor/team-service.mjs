import { randomUUID } from 'node:crypto';
import { serveTaskContext } from '../core/task-channel.mjs';
import { headerBytes, intentOf, signature } from '../core/message-intent.mjs';
import { MAX_MESSAGE_BYTES } from '../core/format.mjs';
import { activeContext, finishTeamUpdate, importMessages, trackInputs } from './team-links.mjs';
import { conflict } from './task-commands.mjs';
import { inspect } from './turn-view.mjs';

export function revoke(live) {
  live.taskChannel?.close();
  live.taskChannel = null;
}

export class TeamService {
  constructor(manager) {
    this.m = manager;
    this.checked = new WeakMap();
  }

  publish(chat, state, draft, guard = () => {}) {
    const m = this.m, runtime = m.chatRuntime(chat.id), project = m.project(chat.projectId);
    const removal = runtime.taskSnapshot;
    const check = () => {
      guard();
      if (m.closed || runtime.removing && (!removal || removal.retired || removal.stamp !== state.stamp)) conflict();
    };
    check();
    m.tasks.publish(project, chat, state, draft, check);
    if (removal) removal.stamp = m.tasks.read(project, chat).stamp;
    if (draft.revision !== state.data.revision)
      m.events.emit('state', { scope: 'tasks', chatId: chat.id, revision: draft.revision });
  }

  // This does not wait for delivery or a provider, and never sends input.
  sync(chat, agent) {
    const m = this.m, journal = m.storage.journal(chat.id, agent.id);
    const index = journal.dialogue;
    if (!index.team.length || this.checked.get(index) === index.teamVersion) return;
    if (journal.problem) conflict();
    m.storage.inspectHistory(chat.id, agent.id);
    inspect(journal);
    const state = m.tasks.read(m.project(chat.projectId), chat);
    const draft = structuredClone(state.data), changes = [];
    trackInputs(draft, chat, agent, journal, changes);
    if (finishTeamUpdate(draft, changes, agent.id)) this.publish(chat, state, draft);
    this.checked.set(index, index.teamVersion);
  }

  // Serialize incremental scans for this one chat. Concurrent callers at a
  // final boundary ask for a fresh head after the in-flight scan.
  async refresh(chat, { final = false } = {}) {
    const rt = this.m.chatRuntime(chat.id);
    if (rt.teamScan) {
      if (!final) return rt.teamScan;
      await rt.teamScan;
    }
    const link = rt.link;
    if (!link?.call || chat.control || rt.removing && !final) return;
    const task = this.scan(chat, rt, link, final);
    rt.teamScan = task;
    try { return await task; }
    finally { if (rt.teamScan === task) rt.teamScan = null; }
  }

  async onOpen(chat) {
    const m = this.m, rt = m.chatRuntime(chat.id);
    if (chat.control || m.closed || m.closing || rt.removing || rt.membershipTask || rt.state !== 'stopped') return;
    rt.link ??= await m.openLink(chat);
    if (rt.state === 'stopped' && !rt.removing && !rt.membershipTask) await this.refresh(chat);
  }

  schedule(chat) {
    const rt = this.m.chatRuntime(chat.id);
    if (rt.teamScan || rt.removing || !rt.link) return;
    const signal = rt.link.signal();
    if (rt.teamSignal === signal && rt.teamHead && Date.now() - rt.teamTime < 30000) return;
    if (Date.now() < rt.teamRetry) return;
    this.refresh(chat).catch(() => {
      rt.teamRetry = Date.now() + 2000;
      this.m.progress.failures.add(chat.id);
    });
  }

  async scan(chat, rt, link, final) {
    const m = this.m, since = rt.teamHead, signal = link.signal();
    let head, after = 0, revision = rt.teamBridge;
    let base = since;
    const broadcasts = rt.teamBroadcasts ?? [];
    const nextBroadcasts = new Set(broadcasts);
    do {
      const page = await link.call('teamPage', { since: base, after, head, revision, broadcasts });
      if (m.closed || rt.link !== link || rt.removing && !final) return;
      head = page.head;
      if (revision !== page.revision && since) base = null;
      revision = page.revision;
      after = page.next;
      if (page.rows.length) {
        const state = m.tasks.read(m.project(chat.projectId), chat);
        const draft = structuredClone(state.data), changes = [];
        for (const row of page.rows) {
          if (row.broadcast) nextBroadcasts.add(row.id);
          else nextBroadcasts.delete(row.id);
        }
        importMessages(draft, page.rows, changes);
        if (finishTeamUpdate(draft, changes, 'team')) this.publish(chat, state, draft);
      }
    } while (after !== null);
    rt.teamTime = Date.now();
    rt.teamHead = head;
    rt.teamBroadcasts = [...nextBroadcasts];
    rt.teamBridge = revision;
    rt.teamSignal = signal;
    return head;
  }

  open(chat, agent, live, link) {
    revoke(live);
    if (agent.provider === 'opencode' || chat.control) return {};
    const m = this.m, run = live.runId, generation = agent.generation, rt = m.chatRuntime(chat.id);
    const valid = () => live.runId === run && live.inChat && !live.closing && !live.stopUnconfirmed &&
      live.session && agent.session?.id && agent.generation === generation && chat.agents.includes(agent) &&
      rt.link === link && !rt.removing && !rt.membershipTask && !m.removing.has(chat.projectId) &&
      !m.closed && !m.closing && !m.health(chat.id).fault && ['running','starting'].includes(rt.state);
    const capture = () => {
      if (!valid()) conflict();
      return { session: live.session, key: live.turnKey, id: agent.session.id, team: chat.teamRevision };
    };
    const issue = async (boundary, request, connected) => {
      const q = request.message;
      const check = () => {
        if (!connected() || !valid() || request.me !== agent.id || boundary.id !== agent.session.id ||
            boundary.session !== live.session || boundary.key !== live.turnKey || chat.teamRevision !== boundary.team) conflict();
      };
      check();
      const project = m.project(chat.projectId);
      const context = () => {
        m.progress.sync(chat, agent);
        const state = m.tasks.read(project, chat);
        const journal = m.storage.journal(chat.id, agent.id);
        const choice = q.mode === 'auto' ? activeContext(state.data, journal, agent, boundary.key) : null;
        return { state, choice };
      };
      if (q.mode === 'auto' && boundary.key && rt.teamScan) {
        await rt.teamScan;
        check();
      }
      const first = context();
      if (!await link.call('teamSender', { request })) return { conflict: true };
      check();
      const { state, choice } = context(), hash = intentOf(q);
      const previous = state.data.issues?.[q.id];
      if (previous) return previous.hash === hash && previous.agent === agent.id &&
          previous.member === (generation ?? null) ? { fields: previous.fields, hash } : { conflict: true };
      if (q.mode === 'auto' && (!choice || first.choice !== choice)) return null;
      const taskId = q.mode === 'new' ? randomUUID() : choice;
      const fields = { ...q.fields, taskId };
      const header = signature(headerBytes(fields));
      if (header.size + q.body.size > MAX_MESSAGE_BYTES) return { tooLarge: true };
      const record = { hash, fields, mode: q.mode, agent: agent.id, member: generation ?? null,
        at: new Date().toISOString(), basis: boundary.key ?? null, claim: { taskId, header, body: q.body, files: q.files } };
      const draft = { ...state.data, issues: { ...state.data.issues, [q.id]: record } };
      this.publish(chat, state, draft, check);
      return { fields, hash };
    };
    try {
      live.taskChannel = serveTaskContext(run, capture, issue);
      return { ACHAT_TASK_CHANNEL: live.taskChannel.env };
    } catch { return {}; }
  }
}
