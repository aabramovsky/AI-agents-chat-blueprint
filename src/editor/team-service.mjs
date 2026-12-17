import { finishTeamUpdate, importMessages, trackInputs } from './team-links.mjs';
import { conflict } from './task-commands.mjs';
import { inspect } from './turn-view.mjs';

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
  sync(chat, agent, retained) {
    const m = this.m, journal = retained ?? m.storage.journal(chat.id, agent.id);
    const index = journal.dialogue;
    if (!index.team.length || this.checked.get(index) === index.teamVersion) return;
    if (journal.problem) conflict();
    if (retained) m.storage.inspectChat(m.project(chat.projectId),chat);
    else m.storage.inspectHistory(chat.id, agent.id);
    if (!journal.detached) inspect(journal);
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
    return this.m.accounting.page(chat,{});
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
}
