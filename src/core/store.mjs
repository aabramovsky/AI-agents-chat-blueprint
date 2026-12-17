// The store: a bare Git repository that holds messages and attachments
// (specification, section 4). No working tree and no shared index are used.
import { existsSync, mkdirSync, rmSync, rmdirSync, statSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import path from 'node:path';
import { git, identity } from './git.mjs';
import { parseMessage, MAX_MESSAGE_BYTES } from './format.mjs';
import { isReadableId, attachmentDir, ATTACHMENT_NAME_RE } from './ids.mjs';
import { guardPublication, readBinding } from './identity.mjs';
import { isIsolatedLocal, localForStore } from './conversation-files.mjs';
import { State } from './state.mjs';

export const BRANCH = 'refs/heads/main';
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_PUBLISH_ATTEMPTS = 20;
const QUEUE_STALE_MS = 10000;
const QUEUE_WAIT_MS = 30000;

export class StoreError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const toBuffer = value => (Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8'));
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Git object id of a blob, computed locally; the hash follows the repository's object format. */
function gitBlobId(bytes, idLength) {
  return createHash(idLength === 64 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function allowedPath(p) {
  if (p.startsWith('messages/')) {
    const name = p.slice('messages/'.length);
    return !name.includes('/') && isReadableId(name);
  }
  if (p.startsWith('attachments/')) {
    const parts = p.split('/').slice(1);
    if (parts.length === 1) return /^[^/\\]+$/.test(parts[0]);           // earlier chats: attachments/<prefix>_<name>
    return parts.length === 2 && parts.every(part => part && part !== '.' && part !== '..' && !part.includes('\\'))
      && ATTACHMENT_NAME_RE.test(parts[1]);
  }
  return false;
}

const baselineCache = new Map();
export class Store {
  presentAt(commit, ids) {
    if (!commit || !ids.length) return new Set();
    if (!/^[0-9a-f]{40,64}$/.test(commit) || ids.some(id=>/[\r\n]/.test(id)))
      return new Set(this.listMessages(commit).map(m=>m.id));
    const key = this.gitDir + '|' + commit;
    const seen = baselineCache.get(key) ?? new Map();
    const missing = ids.filter(id=>!seen.has(id));
    if (missing.length) {
      const input = [commit,...missing.map(id=>commit+':messages/'+id)].join('\n')+'\n';
      const rows = this.readGit(this.gitDir,['cat-file','--batch-check'],{input}).stdout.split('\n');
      if (!rows[0].startsWith(commit+' commit ') || rows.length < missing.length+1)
        throw new StoreError('unavailable participant baseline','corrupt');
      for (const [i,id] of missing.entries()) {
        const row = rows[i+1];
        // A missing lookup echoes the path. Legacy slugs may contain " blob ".
        if (/^(?:[0-9a-f]{40}|[0-9a-f]{64}) blob [0-9]+$/.test(row)) seen.set(id,true);
        else if (row===commit+':messages/'+id+' missing') seen.set(id,false);
        else throw new StoreError('unexpected baseline lookup result','corrupt');
      }
      if (baselineCache.size >= 64) baselineCache.delete(baselineCache.keys().next().value);
      if (seen.size <= 16384) baselineCache.set(key,seen);
      else baselineCache.delete(key);
    }
    return new Set(ids.filter(id=>seen.get(id)));
  }
  /** signalFile is rewritten after every change of the branch (section 4.5). */
  constructor(gitDir, { signalFile = null, readGit = git } = {}) {
    this.readGit = readGit;
    this.gitDir = path.resolve(gitDir);
    this.localDir = localForStore(this.gitDir);
    this.signalFile = signalFile;
  }

  static exists(gitDir) { return existsSync(path.join(gitDir, 'HEAD')); }

  /** Create an empty store with a root commit that carries chat.json. */
  static create(gitDir, { chatId, signalFile = null, now = new Date() } = {}) {
    if (Store.exists(gitDir)) throw new StoreError(`store already exists: ${gitDir}`, 'exists');
    mkdirSync(gitDir, { recursive: true });
    git(null, ['init', '-q', '--bare', '--initial-branch=main', gitDir]);
    const store = new Store(gitDir, { signalFile });
    const id = chatId ?? `chat-${randomBytes(8).toString('hex')}`;
    const json = `${JSON.stringify({ format: 3, chat_id: id, created_at: now.toISOString() }, null, 2)}\n`;
    const blob = store.#writeBlob(json);
    const tree = git(gitDir, ['mktree'], { input: `100644 blob ${blob}\tchat.json\n` }).stdout.trim();
    const commit = git(gitDir, ['commit-tree', tree, '-m', `achat: create chat ${id}`], { env: identity('achat') }).stdout.trim();
    git(gitDir, ['update-ref', BRANCH, commit, '']);
    store.#signal(commit);
    return store;
  }

  /** Create a store that adopts the history of a remote which already holds a chat. */
  static adopt(gitDir, remoteCommitFetcher, { signalFile = null } = {}) {
    if (Store.exists(gitDir)) throw new StoreError(`store already exists: ${gitDir}`, 'exists');
    mkdirSync(gitDir, { recursive: true });
    git(null, ['init', '-q', '--bare', '--initial-branch=main', gitDir]);
    const store = new Store(gitDir, { signalFile });
    try {
      const commit = remoteCommitFetcher(store);
      // Checked once, when connecting: the remote must be a chat store, not some other repository.
      const info = store.chatInfoAt(commit);
      if (!info) throw new StoreError('the remote history has no readable chat.json: it is not an agents-chat store', 'not-a-chat');
      if (info.format !== 3 || !/^[A-Za-z0-9._-]{1,80}$/.test(info.chat_id ?? '')) {
        throw new StoreError('chat.json of the remote is not an agents-chat description (format 3 with a chat_id)', 'not-a-chat');
      }
      const structure = store.verify(commit);
      if (!structure.ok) throw new StoreError(`the remote is not an agents-chat store: ${structure.problems.slice(0, 3).join('; ')}`, 'not-a-chat');
      git(gitDir, ['update-ref', BRANCH, commit, '']);
      store.#signal(commit);
      return store;
    } catch (error) {
      rmSync(gitDir, { recursive: true, force: true });      // leave nothing that looks like an installed chat
      throw error;
    }
  }

  head() {
    const r = this.readGit(this.gitDir, ['rev-parse', '--verify', '-q', `${BRANCH}^{commit}`], { allowFail: true });
    return r.status === 0 ? r.stdout.trim() : null;
  }

  chatInfoAt(commit) {
    const r = this.readGit(this.gitDir, ['cat-file', 'blob', `${commit}:chat.json`], { allowFail: true });
    if (r.status !== 0) return null;
    try { return JSON.parse(r.stdout); } catch { return null; }
  }
  chatInfo() { const head = this.head(); return head ? this.chatInfoAt(head) : null; }

  #writeBlob(bytes) {
    return git(this.gitDir, ['hash-object', '-w', '--no-filters', '--stdin'], { input: toBuffer(bytes) }).stdout.trim();
  }
  #signal(commit) {
    if (!this.signalFile) return;
    try {
      if (!isIsolatedLocal(this.localDir)) mkdirSync(path.dirname(this.signalFile), { recursive: true });
      const temporary = `${this.signalFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(temporary, `${commit} ${Date.now()}\n`);
      renameSync(temporary, this.signalFile);
    } catch { /* a missed signal is covered by periodic re-checks */ }
  }
  #blobAt(commit, treePath) {
    const r = this.readGit(this.gitDir, ['ls-tree', '-z', '--full-tree', commit, '--', treePath], { allowFail: true });
    const entry = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(r.stdout ?? '');
    return entry ? { mode: entry[1], type: entry[2], sha: entry[3] } : null;
  }

  /** Message files present at a commit: [{ id, blob }]. */
  listMessages(commit = this.head()) {
    if (!commit) return [];
    const out = this.readGit(this.gitDir, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', 'messages/']).stdout;
    const list = [];
    for (const record of out.split('\0')) {
      const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/.exec(record);
      if (m && m[2] === 'blob' && m[4].startsWith('messages/')) list.push({ id: m[4].slice('messages/'.length), blob: m[3] });
    }
    return list;
  }

  /** Read many blobs in one git process: Map(blobSha -> Buffer). */
  readBlobs(shas) {
    const result = new Map();
    const unique = [];
    for (const sha of new Set(shas)) {
      const present = this.wave?.get(sha);
      if (present) result.set(sha,present);
      else unique.push(sha);
    }
    if (!unique.length) return result;
    const out = this.readGit(this.gitDir, ['cat-file', '--batch'], { input: `${unique.join('\n')}\n`, raw: true }).stdout;
    let pos = 0;
    while (pos < out.length) {
      const nl = out.indexOf(0x0a, pos);
      if (nl < 0) break;
      const [sha, type, size] = out.subarray(pos, nl).toString('utf8').split(' ');
      if (type === 'missing' || size === undefined) { pos = nl + 1; continue; }
      const length = Number(size);
      const bytes = out.subarray(nl + 1, nl + 1 + length);
      result.set(sha, bytes);
      if (this.wave && length<=64000) {
        if (this.wave.size>=64) this.wave.delete(this.wave.keys().next().value);
        this.wave.set(sha,Buffer.from(bytes));
      }
      pos = nl + 1 + length + 1;
    }
    return result;
  }

  // Resolve the path and read the object in the same Git process. In the
  // text-only confirmation there is no second path to pin to a separate SHA.
  readMessageBytes(id, commit = BRANCH) {
    if (!commit) return null;
    if (/[\r\n]/.test(id)) {
      const entry = this.#blobAt(commit,`messages/${id}`);
      return entry ? this.readBlobs([entry.sha]).get(entry.sha) ?? null : null;
    }
    const ref = commit+':messages/'+id;
    const out = this.readGit(this.gitDir,['cat-file','--batch'],{input:ref+'\n',raw:true}).stdout;
    const end = out.indexOf(10), header = out.subarray(0,end).toString('utf8');
    if (header === ref+' missing') return null;
    const size = /^(?:[0-9a-f]{40}|[0-9a-f]{64}) blob (\d+)$/.exec(header)?.[1];
    if (end<0 || !size || end+2+Number(size)!==out.length || out.at(-1)!==10)
      throw new StoreError('invalid message object','corrupt');
    return out.subarray(end+1,-1);
  }

  readAttachment(id, name, commit = this.head()) {
    const entry = commit && this.#blobAt(commit, `attachments/${attachmentDir(id)}/${name}`);
    return entry ? this.readBlobs([entry.sha]).get(entry.sha) ?? null : null;
  }

  /**
   * Arrival order of messages in this store: topological, parents before children.
   * Returns Map(id -> { order, commit, author, committer, committedAt }).
   */
  arrival(commit = this.head()) {
    const map = new Map();
    if (!commit) return map;
    const out = git(this.gitDir, ['log', '--reverse', '--topo-order', '--diff-filter=A', '--name-only',
      '--format=%x01%H%x09%an%x09%cn%x09%ct', commit, '--', 'messages/']).stdout;
    let current = null;
    for (const line of out.split('\n')) {
      if (line.startsWith('\x01')) {
        const [hash, author, committer, time] = line.slice(1).split('\t');
        current = { commit: hash, author, committer, committedAt: Number(time) };
      } else if (line.startsWith('messages/') && current) {
        const id = line.slice('messages/'.length);
        if (!map.has(id)) map.set(id, { order: map.size, ...current });
      }
    }
    return map;
  }

  // Only an unbroken single-parent chain of additions preserves arrival
  // order. Merges, substitutions and rewinds take the canonical rebuild.
  additions(base, head, offset) {
    const log = this.readGit(this.gitDir, ['log','--reverse','--topo-order','--no-renames',
      '--raw','--no-abbrev','--format=%x01%H%x09%P%x09%an%x09%cn%x09%ct',base+'..'+head], {allowFail:true});
    if (log.status) return null;
    const entries = [], arrivals = new Map();
    let cursor = base, current;
    for (const line of log.stdout.split('\n')) {
      if (!line) continue;
      if (line.startsWith('\x01')) {
        const [commit,parent,author,committer,time,...extra] = line.slice(1).split('\t');
        if (parent !== cursor || extra.length || !/^\d+$/.test(time)) return null;
        cursor = commit;
        current = { commit, author, committer, committedAt:Number(time) };
        continue;
      }
      const change = /^:000000 100644 0+ ([0-9a-f]+) A\t(.+)$/.exec(line);
      if (!current || !change) return null;
      if (change[2].startsWith('"')) return null; // Git quoted a legacy name.
      if (!change[2].startsWith('messages/')) continue;
      const id = change[2].slice(9);
      if (!isReadableId(id) || arrivals.has(id)) return null;
      arrivals.set(id,{ order:offset+entries.length, ...current });
      entries.push({ id, blob:change[1] });
    }
    if (cursor !== head) return null;
    return this.parseEntries(entries,arrivals);
  }

  load(commit = this.head(), cache = null) {
    return this.parseEntries(this.listMessages(commit), this.arrival(commit), cache);
  }

  parseEntries(entries, arrival, cache) {
    const messages = [];
    for (let i=0;i<entries.length;i+=64) {
      const part = entries.slice(i,i+64);
      const blobs = this.readBlobs(part.filter(e=>!cache?.has(e.blob)).map(e=>e.blob));
      for (const entry of part) {
        let parsed = cache?.get(entry.blob);
        if (!parsed) {
          const bytes = blobs.get(entry.blob);
          if (!bytes) throw new StoreError('Missing message blob','corrupt');
          const p = parseMessage(bytes);
          parsed = { version:p.version, fields:p.fields, firstLine:p.firstLine, diagnostics:p.diagnostics,
            valid:p.valid, bytes:bytes.length, bodyChars:p.body.trimEnd().length, sha256:sha256(bytes) };
          cache?.set(entry.blob,parsed);
        }
        const arrived = arrival.get(entry.id) ?? { order:Number.MAX_SAFE_INTEGER, commit:null, author:null, committer:null, committedAt:0 };
        messages.push({ id:entry.id, blob:entry.blob, ...parsed, arrival:arrived });
      }
    }
    messages.sort((a, b) => a.arrival.order - b.arrival.order || (a.id < b.id ? -1 : 1));
    return messages;
  }

  /**
   * Publish one message with its attachments (section 4.2).
   * Returns { commit, duplicate }. Throws StoreError('conflict') when the id exists with other bytes.
   */
  // Serialize only the ref update with binding/participant changes.
  commitGuard(operation) {
    const state = new State(this.localDir);
    return state.withLock(operation);
  }

  publish({ id, bytes, attachments = [], author, committer = 'achat', subject, bridgeRevision = null, check }) {
    const body = toBuffer(bytes);
    if (!isReadableId(id)) throw new StoreError(`invalid message id: ${id}`, 'invalid');
    if (body.length > MAX_MESSAGE_BYTES) throw new StoreError(`message is larger than ${MAX_MESSAGE_BYTES} bytes`, 'too-large');
    let total = body.length;
    for (const a of attachments) {
      if (!ATTACHMENT_NAME_RE.test(a.name)) throw new StoreError(`invalid attachment name: ${a.name}`, 'invalid');
      const size = toBuffer(a.bytes).length;
      if (size > MAX_ATTACHMENT_BYTES) throw new StoreError(`attachment ${a.name} is larger than ${MAX_ATTACHMENT_BYTES} bytes`, 'too-large');
      total += size;
    }
    if (total > MAX_PAYLOAD_BYTES) throw new StoreError(`message with attachments is larger than ${MAX_PAYLOAD_BYTES} bytes`, 'too-large');

    // One fast-import run creates the blobs and the commit under a private temporary ref; the branch is
    // then moved by a compare-and-swap. The queue lock only keeps local writers from starving each other:
    // correctness rests on the compare-and-swap, so a stale lock may always be broken.
    const files = [{ treePath: `messages/${id}`, bytes: body },
      ...attachments.map(a => ({ treePath: `attachments/${attachmentDir(id)}/${a.name}`, bytes: toBuffer(a.bytes) }))];
    const message = Buffer.from(subject ?? `${author}: ${id}`, 'utf8');
    const person = name => `${name} <${name}@agents.local> now`;
    const release = this.#queue();
    try {
      for (let attempt = 0; attempt < MAX_PUBLISH_ATTEMPTS; attempt++) {
        const probe = git(this.gitDir, ['cat-file', '--batch-check'], { input: `${BRANCH}\n${BRANCH}:messages/${id}\n` }).stdout.split('\n');
        const parent = /^([0-9a-f]+) commit /.exec(probe[0] ?? '')?.[1];
        if (!parent) throw new StoreError('the store has no history: run init', 'empty');
        const existing = /^([0-9a-f]+) blob /.exec(probe[1] ?? '')?.[1];
        if (existing) {
          if (existing === gitBlobId(body, parent.length)) return { commit: parent, duplicate: true };
          throw new StoreError(`message ${id} already exists with different content`, 'conflict');
        }
        guardPublication(this, { id, bytes: body, bridgeRevision });
        const tag = `${process.pid}-${randomBytes(6).toString('hex')}`;
        const temporaryRef = `refs/achat/tmp/${tag}`;
        const marks = path.join(this.gitDir, `achat-marks.${tag}`);
        const chunks = [];
        files.forEach((file, i) => chunks.push(Buffer.from(`blob\nmark :${i + 1}\ndata ${file.bytes.length}\n`), file.bytes, Buffer.from('\n')));
        chunks.push(Buffer.from(`commit ${temporaryRef}\nmark :${files.length + 1}\nauthor ${person(author)}\ncommitter ${person(committer)}\n`
          + `data ${message.length}\n`), message, Buffer.from(`\nfrom ${parent}\n`));
        files.forEach((file, i) => chunks.push(Buffer.from(`M 100644 :${i + 1} ${file.treePath}\n`)));
        chunks.push(Buffer.from('\ndone\n'));
        let movedRef = false;
        try {
          git(this.gitDir, ['fast-import', '--quiet', '--date-format=now', '--done', `--export-marks=${marks}`], { input: Buffer.concat(chunks) });
          const commit = new RegExp(`^:${files.length + 1} ([0-9a-f]+)$`, 'm').exec(readFileSync(marks, 'utf8'))?.[1];
          if (!commit) throw new StoreError('fast-import did not report the new commit', 'internal');
          const moved = this.commitGuard(() => {
            guardPublication(this, {id,bytes:body,bridgeRevision});
            check?.();
            return git(this.gitDir, ['update-ref','--stdin'],
              {input:`update ${BRANCH} ${commit} ${parent}\ndelete ${temporaryRef}\n`,allowFail:true,timeoutMs:3000});
          });
          if (moved.status === 0) { movedRef = true; this.#signal(commit); return { commit, duplicate: false }; }
        } finally {
          if (!movedRef) git(this.gitDir,['update-ref','-d',temporaryRef],{allowFail:true});
          rmSync(marks, { force: true });
        }
      }
    } finally { release(); }
    throw new StoreError('could not move the branch: too many concurrent writers', 'busy');
  }

  /** Advisory queue for local writers. Returns a release function. Never required for correctness. */
  #queue() {
    const lock = path.join(this.gitDir, 'achat-queue.lock');
    const started = Date.now();
    for (;;) {
      try { mkdirSync(lock); return () => { try { rmdirSync(lock); } catch { /* already broken */ } }; } catch (error) {
        if (error.code !== 'EEXIST' && error.code !== 'EPERM') return () => {};
      }
      let age = 0;
      try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
      if (age > QUEUE_STALE_MS) { try { rmdirSync(lock); } catch { /* someone else broke it */ } continue; }
      if (Date.now() - started > QUEUE_WAIT_MS) return () => {};   // proceed without the queue; the swap still protects the branch
      sleep(10 + Math.floor(Math.random() * 25));
    }
  }

  isAncestor(ancestor, descendant) {
    return this.readGit(this.gitDir, ['merge-base', '--is-ancestor', ancestor, descendant], { allowFail: true }).status === 0;
  }

  /**
   * Check a candidate tree against the local head (section 4.3): additions only, allowed paths,
   * regular files, size limits. Returns { ok, reason, added: [messageIds] }.
   */
  checkCandidate(local, candidate) {
    const out = git(this.gitDir, ['diff-tree', '-r', '--no-renames', '--raw', '-z', '--no-abbrev', local, candidate]).stdout;
    const parts = out.split('\0');
    const added = [];
    const shas = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const meta = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) (\w)/.exec(parts[i]);
      const file = parts[i + 1];
      if (!meta) continue;
      if (meta[5] !== 'A') return { ok: false, reason: `existing path would be changed (${meta[5]}): ${file}`, added: [] };
      if (meta[2] !== '100644') return { ok: false, reason: `not a regular file (mode ${meta[2]}): ${file}`, added: [] };
      if (!allowedPath(file)) return { ok: false, reason: `path is not allowed in a chat store: ${file}`, added: [] };
      shas.push({ sha: meta[4], file });
      if (file.startsWith('messages/')) added.push(file.slice('messages/'.length));
    }
    if (shas.length) {
      const sizes = git(this.gitDir, ['cat-file', '--batch-check'], { input: `${shas.map(s => s.sha).join('\n')}\n` }).stdout.trim().split('\n');
      for (let i = 0; i < shas.length; i++) {
        const size = Number((sizes[i] ?? '').split(' ')[2]);
        const limit = shas[i].file.startsWith('messages/') ? MAX_MESSAGE_BYTES : MAX_ATTACHMENT_BYTES;
        if (!(size <= limit)) return { ok: false, reason: `file is larger than ${limit} bytes: ${shas[i].file}`, added: [] };
      }
    }
    return { ok: true, reason: null, added };
  }

  /**
   * Take in foreign history (sections 4.3 and 9.2).
   * Returns { state: 'uptodate' | 'forwarded' | 'merged' | 'quarantined', received: [ids], reason, head }.
   */
  integrate(remoteCommit, { committer = 'achat-sync' } = {}) {
    for (let attempt = 0; attempt < MAX_PUBLISH_ATTEMPTS; attempt++) {
      const local = this.head();
      if (readBinding(this)) throw new StoreError('Git integrate is disabled for a linked conversation', 'bridge-conflict');
      if (!local) throw new StoreError('the store has no history: run init', 'empty');
      if (remoteCommit === local || this.isAncestor(remoteCommit, local)) return { state: 'uptodate', received: [], reason: null, head: local };
      const forward = this.isAncestor(local, remoteCommit);
      let candidate = remoteCommit;
      if (!forward) {
        const merged = git(this.gitDir, ['merge-tree', '--write-tree', local, remoteCommit], { allowFail: true });
        if (merged.status !== 0) {
          const unrelated = /unrelated histories/i.test(merged.stderr) || /unrelated histories/i.test(merged.stdout);
          return { state: 'quarantined', received: [], head: local,
            reason: unrelated ? 'the remote holds an unrelated history: it is a different chat' : 'the histories cannot be merged without a conflict' };
        }
        candidate = merged.stdout.split('\n')[0].trim();
      }
      const localInfo = this.#blobAt(local, 'chat.json');
      const remoteInfo = this.#blobAt(remoteCommit, 'chat.json');
      if (!localInfo || !remoteInfo || localInfo.sha !== remoteInfo.sha) {
        return { state: 'quarantined', received: [], head: local, reason: 'chat.json differs: the remote holds a different chat' };
      }
      const check = this.checkCandidate(local, candidate);
      if (!check.ok) return { state: 'quarantined', received: [], reason: check.reason, head: local };
      const next = forward ? remoteCommit
        : git(this.gitDir, ['commit-tree', candidate, '-p', local, '-p', remoteCommit, '-m', 'sync: merge remote history'],
          { env: identity(committer) }).stdout.trim();
      const moved = this.commitGuard(() => {
        if (readBinding(this)) throw new StoreError('Git integration disabled after linking','bridge-conflict');
        return git(this.gitDir, ['update-ref',BRANCH,next,local],{allowFail:true,timeoutMs:3000});
      });
      if (moved.status === 0) { this.#signal(next); return { state: forward ? 'forwarded' : 'merged', received: check.added, reason: null, head: next }; }
    }
    throw new StoreError('could not move the branch: too many concurrent writers', 'busy');
  }

  /** Structural check of the whole tree at a commit: for `doctor` and for adopting a remote chat. */
  verify(commit = null) {
    const head = commit ?? this.head();
    if (!head) return { ok: false, problems: ['the store has no history'] };
    const problems = [];
    if (!this.chatInfoAt(head)) problems.push('chat.json is missing or unreadable');
    const out = git(this.gitDir, ['ls-tree', '-r', '-z', '--full-tree', head]).stdout;
    for (const record of out.split('\0')) {
      const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/.exec(record);
      if (!m) continue;
      if (m[4] === 'chat.json') continue;
      if (m[1] !== '100644' || m[2] !== 'blob') problems.push(`not a regular file: ${m[4]}`);
      else if (!allowedPath(m[4])) problems.push(`path is not allowed: ${m[4]}`);
    }
    return { ok: problems.length === 0, problems };
  }
}
