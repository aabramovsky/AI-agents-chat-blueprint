// A private worker operation. Never open the writable chat for a history query.
import { conversationFiles } from '../core/conversation-files.mjs';
import { lstatSync, readFileSync } from 'node:fs';
import { Store, sha256 } from '../core/store.mjs';
import { bindingFile, readBinding } from '../core/identity.mjs';
import { parseMessage } from '../core/format.mjs';
import { isReadableId } from '../core/ids.mjs';
import { digest } from './turn-history.mjs';
import { messagePage } from './team-git.mjs';

function check(ok) { if (!ok) throw Error('Changed team source'); }
export function bindingStamp(root, files = conversationFiles(root)) {
  const stat = name => lstatSync(name, { throwIfNoEntry:false });
  const local = stat(files.localDir), file = stat(bindingFile(files));
  check(stat(root)?.isDirectory() && stat(files.gitDir)?.isDirectory() &&
    (!local || local.isDirectory()) && (!file || file.isFile() && file.nlink === 1));
  const stamp = file ? sha256(readFileSync(bindingFile(files))) : null;
  const b = readBinding(files);
  check(!b && !file || b?.state === 'active' && file && stamp === sha256(readFileSync(bindingFile(files))));
  return { stamp: digest([stamp,b]), revision: b?.revision ?? null, boundary: b?.boundaryCommit ?? null };
}

// All links, even negative ones, refer to this one tree. No attachment reads.
export function historySources(root, { chatId, wanted, bodies }) {
  const files = conversationFiles(root), store = new Store(files.gitDir);
  const binding = bindingStamp(root, files), head = store.head();
  check(head && store.chatInfoAt(head)?.chat_id === chatId);
  const rows = new Map(), queue = [...new Set(wanted)], texts = new Set(bodies);
  let bytesRead = 0;
  while (queue.length) {
    const ids = new Set(queue.splice(0,64).filter(id => !rows.has(id)));
    if (!ids.size) continue;
    check(rows.size + ids.size <= 2048 && [...ids].every(id => typeof id === 'string' && isReadableId(id)));
    check(bindingStamp(root, files).stamp === binding.stamp);
    const page = messagePage({ root, store }, { head }, ids);
    for (const id of ids) rows.set(id,null);
    for (const row of page.rows) {
      if (texts.has(row.id) && !row.bad) {
        const bytes = store.readMessageBytes(row.id, head);
        check(bytes && sha256(bytes) === row.sha && (bytesRead += bytes.length) <= 8 * 1024 ** 2);
        row.body = parseMessage(bytes).body;
      }
      rows.set(row.id,row);
      for (const source of row.sources) if (!rows.has(source)) queue.push(source);
    }
  }
  const current = conversationFiles(root);
  check(current.gitDir === files.gitDir && bindingStamp(root, current).stamp === binding.stamp);
  return { head, ...binding, rows };
}
