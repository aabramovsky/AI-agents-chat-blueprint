// A disposable reader. No Editor locks, write API, provider or delivery RPC.
// The Manager remains the only publisher of manual changes and archive cuts.
import { conversationFiles } from '../core/conversation-files.mjs';
import { lstatSync } from 'node:fs';
import { Store } from '../core/store.mjs';
import { State } from '../core/state.mjs';
import { Journal } from './journal.mjs';
import { chatPaths, homePaths } from './layout.mjs';
import { Storage } from './storage.mjs';
import { Tasks } from './tasks.mjs';
import { inspect } from './turn-view.mjs';
import { TaskProgress } from './task-progress.mjs';
import { TaskStore } from './task-store.mjs';
import { TeamService } from './team-service.mjs';
import { messagePage } from './team-git.mjs';
import { bindingStamp } from './history-git.mjs';
import { validate } from './task-commands.mjs';
import { TurnHistory } from './turn-history.mjs';

const cache = new Map();
const cacheKey = ({rootId,chat}) => [rootId,chat.id,chat.teamRevision,chat.dir].join('/');
function directory(file) {
  if (!lstatSync(file).isDirectory()) throw Error('Changed directory');
}
async function calculate({rootId,chat,live,events,signal,report,projected,projection}) {
  const project = {id:chat.projectId}, at = chatPaths(chat.dir);
  const storage = {rootId,inspectChat:()=>directory(chat.dir),inspectHistory:()=>directory(at.sessionsDir)};
  if (report) {
    // Reuse the Editor's read-only root and membership checks without
    // creating a Storage instance or taking ownership of the home.
    const {home,layout,projectDir} = report;
    project.dir = projectDir;
    Object.assign(storage,{home,layout,paths:homePaths(home),inspectChat:Storage.prototype.inspectChat,
      inspectHistory:(_,id)=>storage.inspectChat(project,chat,id)});
    storage.inspectChat(project,chat);
  }
  directory(chat.dir);
  directory(at.sessionsDir);
  const root = chat.store, files = conversationFiles(root), store = new Store(files.gitDir);
  const binding = chat.control ? {} : bindingStamp(root, files);
  const ctx = {root,store,state:new State(store.localDir)};
  const key = cacheKey({rootId,chat});
  let prior = cache.get(key);
  const tasks = new TaskStore(storage), version = tasks.version(chat);
  if (report && version !== report.version) throw Error('Changed tasks');
  const base = prior?.version === version ? prior.base : tasks.read(project,chat);
  if (!prior || prior.stamp !== base.stamp) {
    // Replaying a complete turn in one pass would collapse the two
    // revisions already observed for its start and finish. Only resume
    // a projection made over exactly these same manual decisions.
    const resume = projected?.stamp === base.stamp && projected.revision > base.data.revision;
    if (resume && !projection) return {needProjection:true};
    prior = {base,stamp:base.stamp,journals:new Map(),rt:{},state:resume ? projection : base,reported:resume};
    if (cache.size >= 16) cache.delete(cache.keys().next().value);
    cache.set(key,prior);
  }
  prior.version = version;
  const rt = prior.rt;
  const model = {storage,chat:()=>chat,project:()=>project,chatRuntime:()=>rt,events:{emit(){}},
    tasks:{read:()=>prior.state,publish(_p,_c,_before,data,guard) {
      guard();
      prior.state = {...base,data};
    }}};
  storage.journal = (_,id)=>prior.journals.get(id);
  model.teamLinks = prior.service ??= new TeamService(model);
  model.teamLinks.m = model;
  model.progress = prior.progress ??= new TaskProgress(model);
  model.progress.manager = model;
  const before = prior.state.data.revision;
  const source = {call(_op,args) { return messagePage(ctx,args); },signal:()=>signal};
  rt.link = source;
  if (!chat.control && (!rt.teamHead || signal !== rt.teamSignal || Date.now()-rt.teamTime >= 30000 ||
      binding.revision !== rt.teamBridge || report && !Object.keys(report.options).length)) {
    const head = store.head();
    if (!head || !rt.teamHead && store.chatInfoAt(head)?.chat_id !== chat.id) throw Error('Changed chat');
    await model.teamLinks.scan(chat,rt,source,false);
  }
  if (report && chat.formerAgents?.length) {
    // The descriptor is stable within one team revision. Keep the objects
    // that have already passed the sealed-journal check.
    chat.formerAgents = prior.formerAgents ??= chat.formerAgents;
    await model.progress.retained(chat);
  }
  for (const agent of chat.agents) {
    const id = agent.id, point = live[id];
    let j = prior.journals.get(id);
    if (report) {
      // Include unopened journals. Reuse a verified reader across pages
      // while its underlying files still match, including closed parts.
      if (j?.file && !j.problem && j.active) {
        try { inspect(j); } catch { j = null; }
      } else j = null;
      if (!j) j = await Journal.reader(at.journalFile(id),{parent:at.sessionsDir});
      if (point && point.last === j.dialogue.state.last && point.hash !== j.dialogue.state.hash)
        throw Error('Journal changed');
      prior.journals.set(id,j);
      model.progress.sync(chat,agent);
      continue;
    }
    if (!point || !point.last) continue;
    if (!j) j = {dialogue:new TurnHistory()};
    if (j.dialogue.state.hash === point.hash && j.dialogue.state.last === point.last) continue;
    for (const [who,event] of events) {
      if (who === id && event.seq === j.dialogue.state.last+1) j.dialogue.add(event);
    }
    if (j.dialogue.state.hash !== point.hash || j.dialogue.state.last !== point.last) {
      j = await Journal.reader(at.journalFile(id),{parent:at.sessionsDir});
      if (j.problem || j.dialogue.state.hash !== point.hash) throw Error('Journal advanced');
    }
    // The entire input prefix matches the digest supplied after durable append.
    prior.journals.set(id,{dialogue:j.dialogue,detached:true});
    model.progress.sync(chat,agent);
  }
  const {data} = prior.state;
  const result = {stamp:base.stamp};
  if (data.revision !== before || !prior.reported) {
    validate(data);
    result.data = data;
    prior.reported = true;
  }
  if (report) {
    try {
      result.page = new Tasks(model).get(chat,data,report.options);
    } catch (error) {
      // A stale page does not invalidate the freshly computed facts.
      if (!['invalid','conflict'].includes(error.code)) throw error;
      result.page = {revision:data.revision};
      result.pageError = error.code;
    }
    if (version !== tasks.version(chat)) throw Error('Changed tasks');
  }
  return result;
}

process.on('message',async job => {
  try {
    const result = await calculate(job);
    if (process.connected) process.send({result});
  } catch (error) {
    cache.delete(cacheKey(job));
    if (process.connected) process.send({failed:true,invalid:error.code==='invalid'});
  }
});
process.on('disconnect',()=>process.exit(0));
