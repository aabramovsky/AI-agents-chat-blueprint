// Read one stopped member's complete journal. No transcript pagination, provider
// calls or access to other members' journals, attachment contents or credentials.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { t } from '../i18n/node.mjs';
import { editorError, folderName, PATH_BUDGET, renderStored } from './layout.mjs';
import { TokenHistory } from './token-usage.mjs';

function eventText(event, agent, language) {
  const { type, data: d } = event;
  const shown = field => renderStored(language, d[field + 'I18n'], d[field]);
  const label = key => t(language, key);
  let author = type;
  const body = [];
  switch (type) {
    case 'input-status':
      return ''; // Correlation metadata belongs to the journal, not the transcript.
    case 'input':
      author = d.source === 'chat' ? label('ui.transcript.sharedChat')
        : d.source === 'system' ? label('ui.transcript.system') : label('ui.transcript.you');
      body.push(d.text);
      for (const file of d.attachments ?? []) body.push(t(language, 'ui.memberHistory.attachment', { name: file.name }));
      break;
    case 'text':
      author = d.channel === 'reasoning' ? label('ui.transcript.reasoning') : agent.name;
      body.push(d.text ?? d.delta);
      break;
    case 'tool':
      author = label('ui.transcript.action');
      body.push(d.title || d.name, d.status, shown('output'));
      break;
    case 'approval':
      author = label('ui.memberHistory.approval');
      body.push(shown('title'), shown('detail'), d.status, d.decision);
      break;
    case 'notice':
      author = label('ui.memberHistory.notice');
      body.push(renderStored(language, d.i18n, d.text));
      break;
    case 'session':
      author = label('ui.memberHistory.session');
      body.push(d.state, d.model, shown('reason'));
      break;
    case 'turn-started':
      author = label('ui.memberHistory.turnStart');
      break;
    case 'turn-completed':
      author = label('ui.memberHistory.turnEnd');
      body.push(d.outcome, shown('error'));
      break;
    default:
      body.push(d.text, d.title, d.detail);
  }
  return [`[${event.at}] ${author}`, ...body.filter(v => v != null && v !== '')].join('\n') + '\n\n';
}

async function *journalEvents(storage, chat, agent) {
  const journal = storage.journal(chat.id, agent.id);
  if (!journal.last && agent.session) throw Error('Empty journal');
  yield* journal.iterate();
}

// A session may be the last remaining copy of a response if its journal is
// damaged. Check the entire retained source before changing the roster or
// cleaning a provider session, without creating a transcript.
export async function verifyMemberHistory(storage, chat, agent) {
  try {
    for await (const _ of journalEvents(storage, chat, agent)) { /* Validate without collecting. */ }
  } catch {
    throw editorError('conflict', 'errors.team.historyDamaged', { name: agent.name });
  }
}

async function *transcript(storage, project, chat, agent, language, stats, turns) {
  const identity = item => `${item.name} (${item.id})`;
  yield '\uFEFF' + [identity(project), identity(chat), identity(agent) + ' · ' + agent.provider, ''].join('\n') + '\n';
  let chunk = '';
  for await (const event of journalEvents(storage, chat, agent)) {
    chunk += eventText(event, agent, language);
    if (chunk.length >= 65536) { yield chunk; chunk = ''; }
    if (event.type === 'turn-completed') {
      const row = stats.add(event);
      turns.push({ ...row, outcome: event.data.outcome, contextWindow: stats.contextWindow });
    }
  }
  if (chunk) yield chunk;
}

async function writeNew(file, data, created) {
  const handle = await open(file, 'wx', 0o600);
  created.push(file);
  try {
    await handle.writeFile(data, 'utf8');
    await handle.sync();
  } finally { await handle.close(); }
}

// Reserve room for the longest agent ID so all agents share one directory.
async function destination(storage, project, chat) {
  const root = path.join(storage.home, 'deleted-chats-history');
  const fixed = path.join(root, project.id, chat.id, 'x'.repeat(32) + '-00000000.usage.json');
  const room = process.platform === 'win32' ? Math.min(40, Math.floor((PATH_BUDGET - fixed.length) / 3) - 3) : 40;
  const title = item => {
    const name = room > 0 && folderName(item.name, room);
    return name ? name + ' - ' + item.id : item.id;
  };
  let dir = storage.home;
  for (const segment of [path.basename(root), title(project), title(chat)]) {
    dir = path.join(dir, segment);
    try { await mkdir(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Invalid export directory');
  }
  return { dir, title };
}

export async function exportConversation(storage, project, chat, messages) {
  storage.guardChat(chat.id);
  const created = [];
  try {
    const { dir } = await destination(storage, project, chat);
    function *lines() {
      yield '\uFEFF' + project.name + ' / ' + chat.name + ' (' + chat.id + ')\n\n';
      for (const message of messages) yield message + '\n\n';
    }
    const file = path.join(dir, 'conversation-' + randomUUID().slice(0, 8) + '.txt');
    await writeNew(file, lines(), created);
    return { folder: dir, file };
  } catch {
    await Promise.allSettled(created.map(file => unlink(file)));
    throw editorError('conflict', 'errors.team.exportFailed', { name: chat.name });
  }
}

export async function exportMemberHistory(storage, project, chat, agent, language) {
  storage.guardChat(chat.id);
  const created = [];
  try {
    const { dir, title } = await destination(storage, project, chat);
    const suffix = '-' + randomUUID().slice(0, 8);
    const base = path.join(dir, title(agent) + suffix);
    const stats = new TokenHistory(), turns = [];
    await writeNew(base + '.txt', transcript(storage, project, chat, agent, language, stats, turns), created);
    const usage = { projectId: project.id, chatId: chat.id, agentId: agent.id, agentName: agent.name,
      provider: agent.provider, summary: stats.summary(), costs: [...stats.costs.values()], turns };
    await writeNew(base + '.usage.json', JSON.stringify(usage, null, 2) + '\n', created);
    return { agentId: agent.id, folder: dir, file: created[0], usage: created[1] };
  } catch {
    await Promise.allSettled(created.map(file => unlink(file)));
    throw editorError('conflict', 'errors.team.exportFailed', { name: agent.name }, { agentId: agent.id });
  }
}
