// Disposable per-conversation index. Git owns the bytes and their order.
// No SQLite transaction spans a Git command or delivery to a provider.
import path from 'node:path';
import { lstatSync } from 'node:fs';
import { parseId, normalizeThread } from './ids.mjs';
import { normalizeSnapshot, wireId } from './identity.mjs';
import { sha256 } from './store.mjs';
import { buildIndex, withdrawnByAuthor } from './views.mjs';
import { readMark } from './keyed-participants.mjs';

const Database = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
const schema = `
  CREATE TABLE IF NOT EXISTS cursor(head TEXT, binding TEXT, next INTEGER, total INTEGER);
  CREATE TABLE IF NOT EXISTS tips(head TEXT PRIMARY KEY, next INTEGER);
  CREATE TABLE IF NOT EXISTS readers(agent TEXT PRIMARY KEY, version TEXT, pos INTEGER);
  CREATE TABLE IF NOT EXISTS headers(id TEXT PRIMARY KEY, suffix TEXT, pos INTEGER, card INTEGER, sender TEXT, body TEXT, digest TEXT);
  CREATE INDEX IF NOT EXISTS suffix ON headers(suffix);
  CREATE INDEX IF NOT EXISTS cards ON headers(card,pos);
  CREATE INDEX IF NOT EXISTS bySender ON headers(sender,pos);
  CREATE TABLE IF NOT EXISTS targets(agent TEXT, pos INTEGER, id TEXT, PRIMARY KEY(agent,pos)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS refs(parent TEXT, id TEXT, PRIMARY KEY(parent,id)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS topics(topic TEXT, pos INTEGER, id TEXT, PRIMARY KEY(topic,pos)) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS topicOrder ON topics(pos);`;
const cursor = db => db.prepare('SELECT * FROM cursor').get();
const refs = f => [f.supersedes,f.inReplyTo,...f.closes].filter(Boolean);
// Remember a few older unanswered messages without copying a whole inbox.
const MAX_GAPS = 32;

function update(db, before, head, binding, rows, append) {
  db.exec('BEGIN IMMEDIATE');
  if (JSON.stringify(cursor(db)) !== JSON.stringify(before)) {
    db.exec('ROLLBACK');
    return false;
  }
  if (!append) db.exec('DELETE FROM headers;DELETE FROM targets;DELETE FROM refs;DELETE FROM tips;DELETE FROM readers;DELETE FROM topics');
  const topic = db.prepare('INSERT INTO topics VALUES(?,?,?)');
  const item = db.prepare('INSERT INTO headers VALUES(?,?,?,?,?,?,?)');
  const to = db.prepare('INSERT OR IGNORE INTO targets VALUES(?,?,?)');
  let total = append ? before.total : 0;
  const from = db.prepare('INSERT OR IGNORE INTO refs VALUES(?,?)');
  let next = append ? before.next : 0;
  for (const row of rows) {
    const { id, fields:f } = row, encoded = JSON.stringify(row);
    const card = !row.valid ? -1 : Number(f.type === 'participant');
    item.run(id,parseId(id)?.hex ?? null,next++,card,row.valid ? f.from : null,encoded,sha256(encoded));
    if (!row.valid) continue;
    topic.run(normalizeThread(f.thread),next-1,id);
    if (!card) {
      total++;
      if (f.toAll) to.run('*',next-1,id);
      for (const agent of f.to) to.run(agent,next-1,id);
    }
    for (const parent of refs(f)) from.run(parent.replace(/\.md$/,''),id);
  }
  db.exec('DELETE FROM cursor');
  db.prepare('INSERT INTO cursor VALUES(?,?,?,?)').run(head,binding,next,total);
  db.prepare('INSERT OR REPLACE INTO tips VALUES(?,?)').run(head,next);
  db.exec('COMMIT');
  return true;
}

function decode(r) {
  if (!r || sha256(r.body) !== r.digest) throw Error('invalid cached header');
  return JSON.parse(r.body);
}

// With no live cards the roster includes every historical sender and
// addressee. Seek to the next distinct key instead of decoding all mail.
function legacyAddresses(db,index,activity) {
  const ids = new Set(index.rosterIds);
  const next = db.prepare('SELECT sender FROM headers WHERE sender>? ORDER BY sender LIMIT 1');
  const last = activity && db.prepare('SELECT * FROM headers WHERE sender=? ORDER BY pos DESC LIMIT 1');
  const extra = [];
  for (let row=next.get(''); row; row=next.get(row.sender)) {
    ids.add(row.sender);
    if (last) {
      const item = last.get(row.sender);
      if (!index.byId.has(item.id)) extra.push(item);
    }
  }
  const to = db.prepare('SELECT agent FROM targets WHERE agent>? ORDER BY agent LIMIT 1');
  for (let row=to.get(''); row; row=to.get(row.agent)) if (row.agent!=='*') ids.add(row.agent);
  return {ids:[...ids].sort(),extra};
}

// Select only the dependencies of the operation. Cards determine the
// effective audience of legacy broadcasts. Card-less chats use the old
// fallback roster (all historical authors and addressees).
function select(db, query, binding, current, keyed, cards) {
  if (!query) return db.prepare('SELECT * FROM headers ORDER BY pos').all().map(decode);
  if (query.thread !== undefined) {
    const prefix = normalizeThread(query.thread);
    const filter = prefix ? ' WHERE topic=? OR (topic>=? AND topic<?)' : '';
    const params = prefix ? [prefix,prefix+'/',prefix+'0'] : [];
    const limit = Number.isSafeInteger(query.limit) && query.limit>0 ? query.limit : -1;
    query.total = db.prepare('SELECT COUNT(*) AS n FROM topics'+filter).get(...params).n;
    const rows = db.prepare('SELECT id FROM topics'+filter+' ORDER BY pos DESC LIMIT ?').all(...params,limit);
    const one = db.prepare('SELECT * FROM headers WHERE id=?');
    return rows.reverse().map(r=>decode(one.get(r.id)));
  }
  cards ??= db.prepare('SELECT * FROM headers WHERE card=1').all();
  if (query.mailboxes) {
    // Counts may use a reader's position, but must never move it or
    // promote this shared read transaction to a writer.
    query.views = new Map();
    for (const box of query.mailboxes) {
      const messages = select(db,box,binding,current,keyed,cards);
      const index = buildIndex(messages);
      index.rosterIds = query.rosterIds;
      query.views.set(box.me,{messages,binding,index,afterBaseline:box.afterBaseline,
        candidates:box.candidates,checkedRead:box.read});
    }
    return [];
  }
  const chosen = new Map();
  const include = r => { if (r && !chosen.has(r.id)) chosen.set(r.id,r); };
  for (const r of cards) include(r);
  const one = db.prepare('SELECT * FROM headers WHERE id=?');
  const add = id => include(one.get(id) ?? one.get(id+'.md'));
  for (const ref of query.refs ?? []) {
    if (!ref) continue;
    const id = String(ref).trim();
    add(id);
    if (/^[0-9a-f]{6,12}$/.test(id))
      for (const r of db.prepare('SELECT * FROM headers WHERE suffix GLOB ?').all(id+'*')) include(r);
  }
  if (query.latest || query.roster) {
    if (query.roster) query.partialRoster = true;
    const last = db.prepare('SELECT * FROM headers WHERE sender=? ORDER BY pos DESC LIMIT 1');
    for (const id of new Set(cards.map(r=>decode(r).fields.participant))) include(last.get(id));
    if (query.latest) {
      for (const r of db.prepare('SELECT * FROM headers WHERE card=0 ORDER BY pos DESC LIMIT ?').all(query.latest)) include(r);
      query.total = current.total;
    }
  }
  let bookmark;
  if (query.me) {
    const agent = wireId(binding,query.me);
    // Only additive history retains tip positions. A merge or rebuild clears
    // them. A recovered read checkpoint with a different version starts over.
    const base = db.prepare('SELECT next FROM tips WHERE head=?').get(query.baseline ?? null)?.next;
    const mark = db.prepare('SELECT * FROM readers WHERE agent=?').get(agent);
    const matched = mark && (mark.version===query.version || mark.version===query.previous);
    let start = Math.max(base ?? 0, matched ? mark.pos : 0);
    // Linked headers can be older than start. They describe the new
    // candidates, but cannot become candidates themselves.
    const pending = query.candidates = new Map();
    const consider = (id,pos) => {
      if (pending.has(id) || readMark(query.read,id)) return;
      pending.set(id,pos);
      include(one.get(id));
    };
    // A legacy broadcast may also name this recipient. Merge both ordered
    // primary-key ranges before looking up receipts, including settled ones.
    const range = 'SELECT pos,id FROM targets WHERE agent=? AND pos>=? AND pos<?';
    const targets = db.prepare(range+' UNION '+range+' ORDER BY pos');
    const scan = (from,to) => {
      if (from>=to) return;
      for (const {id,pos} of targets.iterate(agent,from,to,'*',from,to)) consider(id,pos);
    };
    // One old question must not force a lookup of every later receipt on
    // every poll. Recheck the holes, then only the newly appended range.
    if (keyed && matched && mark.gaps) {
      const {end,holes,skip=[]} = JSON.parse(mark.gaps);
      for (const [id,pos] of holes) if (pos>=start) consider(id,pos);
      start = Math.max(start,end);
      for (const [from,to] of skip) {
        scan(start,from);
        start = Math.max(start,to);
      }
    }
    scan(start,current.next);
    if (base!=null) query.afterBaseline = new Set([...chosen.values()].filter(r=>r.pos>=base).map(r=>r.id));
    if (query.version && !query.countOnly) bookmark = index => {
      // Only permanent exclusions survive an append. A later card can
      // still change the audience of a legacy broadcast.
      let through = current.next, end = current.next, after;
      const holes = [], skip = [];
      // Keep the bounded prefix when it fills up. Beyond it, skip long
      // settled intervals. Older readers safely resume scanning at end.
      const skipTo = pos => {
        if (after!=null && pos-after>=MAX_GAPS && skip.length<MAX_GAPS) skip.push([after,pos]);
      };
      for (const m of index.messages) {
        const id = m.id, pos = pending.get(id);
        if (pos==null) continue;
        if (m.fields.from === agent || index.supersededBy.has(id) ||
            m.fields.needsReply && withdrawnByAuthor(m,index)) continue;
        through = Math.min(through,pos);
        if (!keyed) break; // The selected messages are already in position order.
        if (holes.length<MAX_GAPS) holes.push([id,pos]);
        else {
          if (after==null) end = pos;
          skipTo(pos);
          after = pos+1;
        }
      }
      skipTo(current.next);
      // pos stays conservative for old readers and for dense queues.
      const gaps = keyed && (end-through>MAX_GAPS || skip.length)
        ? JSON.stringify({end,holes,skip}) : null;
      if (matched && mark.pos===through && mark.version===query.version && (mark.gaps??null)===gaps) return;
      try {
        if (keyed) db.prepare('INSERT OR REPLACE INTO readers(agent,version,pos,gaps) VALUES(?,?,?,?)')
          .run(agent,query.version,through,gaps);
        else db.prepare('INSERT OR REPLACE INTO readers(agent,version,pos) VALUES(?,?,?)').run(agent,query.version,through);
      }
      catch { /* Optional bookmark. The next read can repeat the same range. */ }
    };
  }
  const children = db.prepare('SELECT id FROM refs WHERE parent=?');
  const cardChanges = query.roster && db.prepare(
    'SELECT h.* FROM refs r JOIN headers h ON h.id=r.id WHERE r.parent=? AND h.sender=? AND h.card=0');
  for (const r of [...chosen.values()]) {
    if (query.roster) {
      // Latest headers provide activity only. Cards are already present,
      // except that a regular post by the same author may replace a card.
      if (r.card===1) {
        const parent = r.id.replace(/\.md$/,'');
        for (const child of cardChanges.iterate(parent,r.sender))
          if (decode(child).fields.supersedes?.replace(/\.md$/,'')===parent) include(child);
      }
      continue;
    }
    if (query.countOnly && r.card===1) continue;
    for (const {id} of children.iterate(r.id.replace(/\.md$/,''))) add(id);
    for (const ref of refs(decode(r).fields)) add(ref);
  }
  const headers = () => [...chosen.values()].sort((a,b)=>a.pos-b.pos).map(decode);
  let messages = headers();
  if (query.countOnly) return messages;
  let index = buildIndex(messages);
  if (!index.cards.size) {
    const {ids,extra} = legacyAddresses(db,index,query.roster || query.latest);
    if (extra.length) {
      for (const r of extra) include(r);
      messages = headers();
      index = buildIndex(messages);
    }
    index.rosterIds = ids;
  }
  query.index = index;
  bookmark?.(index);
  return messages;
}

export function fullHeaders(ctx, head, binding) {
  return normalizeSnapshot(ctx, head, ctx.store.load(head), binding);
}

export function mailHeaders(ctx, head, binding, query) {
  // A count may be holding a receipt snapshot. Let it release that view
  // before falling back to Git when the roster's index is unavailable.
  const full = () => query?.mailboxes ? null : fullHeaders(ctx,head,binding);
  if (!Database || !head || !ctx.state?.localDir) return full();
  let db;
  try {
    const dir = path.join(ctx.state.localDir,'cache'), file = path.join(dir,'mail-v2.sqlite');
    const existing = lstatSync(file,{throwIfNoEntry:false});
    if (!lstatSync(dir).isDirectory() || existing && (!existing.isFile() || existing.nlink !== 1)) return full();
    db = new Database(file,{allowExtension:false});
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=500; PRAGMA synchronous=NORMAL');
    // A writer predating named broadcast targets can replace the cursor
    // without changing user_version. Tag the projection it actually built.
    const bindingHash = sha256(JSON.stringify(binding ?? null));
    const version = 'named:'+bindingHash;
    // Versions 2/4 use JSON participants, 3/5 also have reader gaps.
    const needed = ctx.state.keyed ? 5 : 4;
    const schemaVersion = db.prepare('PRAGMA user_version').get().user_version;
    let before = schemaVersion>=2 ? cursor(db) : null;
    if (schemaVersion<needed || before?.binding===bindingHash) {
      db.exec('BEGIN IMMEDIATE');
      const have = db.prepare('PRAGMA user_version').get().user_version;
      if (have < 2) db.exec(schema+'DELETE FROM cursor');
      before = cursor(db);
      if (before && (before.binding===bindingHash || have===2 || have===3)) {
        // Existing indexes recorded only '*' for legacy broadcasts. Add
        // their named recipients once, without reloading private mail or Git.
        const broadcasts = db.prepare("SELECT h.* FROM targets t JOIN headers h ON h.id=t.id WHERE t.agent='*'");
        const add = db.prepare('INSERT OR IGNORE INTO targets VALUES(?,?,?)');
        for (const row of broadcasts.iterate())
          for (const id of decode(row).fields.to) add.run(id,row.pos,row.id);
        if (before.binding===bindingHash) {
          db.prepare('UPDATE cursor SET binding=?').run(version);
          before.binding = version;
        }
      }
      if (ctx.state.keyed && have!==3 && have<5)
        db.exec('ALTER TABLE readers ADD COLUMN gaps TEXT');
      if (have<needed) db.exec('PRAGMA user_version='+needed);
      db.exec('COMMIT');
    }
    for (let n=0;n<2;n++) {
      if (n) before = cursor(db);
      // A newer reader may have moved the cursor since the roster lookup.
      // Never rebuild the index backwards to count that roster's mail.
      if (query?.mailboxes && (before?.head !== head || before.binding !== version)) {
        query.stale = true;
        return [];
      }
      if (before?.head !== head || before.binding !== version) {
        const delta = before?.binding === version && /^[a-f0-9]{40,64}$/.test(before.head) &&
          ctx.store.additions(before.head,head,before.next);
        const rows = delta ? normalizeSnapshot(ctx,head,delta,binding) : full();
        if (!update(db,before,head,version,rows,!!delta)) continue;
      }
      db.exec('BEGIN');
      const current = cursor(db);
      if (current?.head === head && current.binding === version) {
        const result = select(db,query,binding,current,!!ctx.state.keyed);
        db.exec('COMMIT');
        return result;
      }
      db.exec('ROLLBACK');
    }
    throw Object.assign(Error('Conversation index advanced'),{kind:'busy'});
  } catch (error) {
    // A busy cache is temporary. Do not multiply contention by walking Git
    // history independently for every participant in the current wave.
    if ([5,6].includes(error.errcode & 255)) throw Object.assign(error,{kind:'busy'});
    if (error.name === 'GitError' || error.kind) throw error;
    ctx.indexError = error;
  } finally { db?.close(); }
  if (query) { delete query.index; delete query.afterBaseline; delete query.total; delete query.partialRoster; delete query.views; delete query.candidates; }
  return full();
}
