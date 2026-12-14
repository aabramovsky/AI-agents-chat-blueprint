import { createHash } from 'node:crypto';
import { setImmediate as pause } from 'node:timers/promises';
import { ExportFolder } from './selection-files.mjs';
import { check } from './retained-files.mjs';
import { localRepository } from './retained-git.mjs';
import { events, chunks } from './retained-view.mjs';

export function plan(view) {
  const files = [];
  let bytes = 0;
  for (const [key,item] of view.files) {
    const {status,name,size,mode,sha256} = item.info;
    files.push({key,status,name,size,mode,sha256});
    if (status === 'available') bytes += size;
  }
  return {at:view.at,files,bytes,eligible:view.copyable};
}

// The public projection contains no locations or session handles. Replace the
// temporary attachment capabilities with relative paths in this copy only.
function line(row,refs) {
  const files = row.files?.map(({key,...f})=>({...f,...(key && {file:refs.get(key)})}));
  return JSON.stringify({...row,files})+'\n';
}
async function* transcript(view,t,refs,signal) {
  if (t.rows) {
    for (const m of t.rows) yield line(m,refs);
    return;
  }
  for (const s of t.bounds.segments) {
    let block = '';
    for (const row of events(view,t,s)) {
      block += line(row,refs);
      if (block.length>=65536) { yield block; block=''; }
    }
    if (block) yield block;
    await pause(undefined,{signal});
  }
}

export async function saveCopy(manager,view,job,signal) {
  check(view.copyable);
  const verify = ()=>{
    signal.throwIfAborted();
    view.obs.guard();
    check(!manager.runtime.get(view.chat.id)?.unsettled);
    if (view.point) localRepository(view.obs,view.chat.store);
  };
  verify();
  const folder = new ExportFolder({manager,projectName:view.project.name,chatName:view.chat.name,name:'history'});
  job.folder = folder;
  const refs = new Map(), contents = [];
  async function write(file,blocks) {
    const h = createHash('sha256');
    let size = 0;
    async function* append() {
      for await (const block of blocks) {
        h.update(block);
        size+=Buffer.byteLength(block);
        yield block;
      }
    }
    await folder.write(file,append(),signal);
    contents.push({file,size,sha256:h.digest('hex')});
    job.done++;
  }
  try {
    const {project,chat} = view.entry.row;
    const manifest = {version:1,at:view.at,project,chat,taskRevision:view.taskRevision,
      conversation:view.point ? {commit:view.point.head,revision:view.point.revision} : undefined,
      issues:view.issues,tabs:[],contents};
    if (view.files.size) folder.mkdir('files');
    for (const [key,item] of view.files) {
      if (item.info.status !== 'available') continue;
      const file = folder.attachment(refs.size+1,item.info.name);
      await write(file,chunks(view,item,signal));
      check(contents.at(-1).sha256===item.info.sha256);
      refs.set(key,file);
    }
    for (const t of view.tabs) {
      const file = t.rows ? 'team.ndjson' : 'tab-'+(manifest.tabs.length+1)+'.ndjson';
      manifest.tabs.push({file,kind:t.kind,...t.info});
      await write(file,transcript(view,t,refs,signal));
    }
    await folder.write('history.json',[JSON.stringify(manifest,null,2)+'\n'],signal);
    job.done++;
    try { folder.publish(verify); }
    catch (error) {
      if (!folder.renameAttempted || folder.stillStaged()) throw error;
      folder.confirmPublished();
    }
    return folder.confirmPublished();
  } finally {
    if (!folder.renameAttempted || folder.stillStaged()) folder.discard();
  }
}
