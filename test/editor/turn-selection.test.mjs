import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { lstatSync, utimesSync, mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync, renameSync, unlinkSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { ExportFolder } from '../../src/editor/selection-files.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';
import { setup } from './turn-fixture.mjs';
import { codexDriver } from '../../src/editor/providers/codex.mjs';
import { TurnSelections } from '../../src/editor/turn-selections.mjs';
import { metricsFor, totals } from '../../src/editor/selection-totals.mjs';
import { openManager } from '../../src/editor/manager.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==','base64');
const base = '/turn-selections';
const read = file => readFileSync(file, 'utf8');
const measure = (input, cached = 0, output = 0, reasoning = null) => ({ input, cached, output, reasoning });
const brief = { full: false, copies: false };
function query(page, rows = page.rows) {
  const { projectId, generation } = rows[0].turnRef;
  return { member: page.memberGeneration, generation, projectId,
    refs: rows.map(({ turnRef: { endSeq, digest } }) => ({ endSeq, digest })) };
}
async function selected(f, choose = rows => rows) {
  const page = await f.json('/token-usage?scope=all');
  const request = query(page, choose(page.rows));
  const result = await f.json(base, request);
  return { ...result, request, url: base + '/' + result.selectionId };
}
async function start(f, url, options) {
  const r = await f.api(url + (options.manifestId ? '/export' : '/preview'), options);
  const result = await r.json();
  assert.equal(r.status, 202, JSON.stringify(result));
  return url + '/jobs/' + result.jobId;
}
async function end(f, job, state) {
  for (let i = 0; i < 300; i++) {
    const result = await f.json(job);
    if (result.state === 'running') { await pause(15); continue; }
    assert.equal(result.state, state, JSON.stringify(result).slice(0, 250));
    return result;
  }
  assert.fail('operation did not finish');
}
async function save(f, url, options, preview) {
  preview ??= await end(f, await start(f, url, options), 'ready');
  const params = { ...options, manifestId: preview.manifestId };
  const job = await start(f, url, params);
  assert.equal(await start(f, url, params), job);
  const result = await end(f, job, 'saved');
  assert.deepEqual(await f.json(job + '/cancel', {}), result);
  return path.dirname(result.path);
}

test('selection totals distinguish partial, zero and missing samples, cost sources and elapsed time', () => {
  const at = min => new Date(min * 60000).toISOString();
  const money = (amount, unit = 'USD', source = 'rates-v1') => ({ amount, unit, source });
  const a = { started: at(0), at: at(5), cost: money(0.025), outcome: 'failed' };
  const b = { started: at(10), at: at(14), usage: measure(0), cost: money(0.010), outcome: 'interrupted' };
  const sum = (...rows) => totals(rows.map(metricsFor));
  assert.equal(sum(a).total, null);
  assert.equal(sum(a, b).total, 0);
  assert.equal(sum(b).share, null);
  assert.equal(sum(b).reasoning, null);
  assert.equal(sum(a, b).duration, 9 * 60000);
  assert.equal(sum(a, b).elapsed, 14 * 60000);
  assert.equal(sum(a, { ...b, started: at(3), at: at(7) }).elapsed, 7 * 60000);
  const s = sum(a, { ...b, usage: measure(9, 9, 3, 0) },
    { started: at(1), at: at(0), usage: measure(1), cost: money(0, 'EUR') },
    { cost: money(1, 'credits') }, { cost: money(0.1, 'USD', 'rates-v2') });
  assert.equal(s.share, 0.9);
  assert.deepEqual([s.measured, s.timed, s.priced, s.knownReasoning, s.reasoning], [2,2,5,1,0]);
  assert.deepEqual(s.costs.map(c => c.amount), ['0.035','0','1','0.1']);
});

test('selection snapshot deduplicates unsorted turns, fixes the ACK boundary and scopes access', async t => {
  const f = await setup(t), { record, journal, api, json, getCookie } = f;
  journal.partBytes = 1200;
  const a = { runId: 'r', inputId: 'a', tracking: 1, source: 'owner', text: 'late-acceptance' };
  record('input', a);
  record('turn-started', { turnKey: 'a' });
  record('text', { text: 'response-A' });
  record('turn-completed', { turnKey: 'a', usage: measure(10176356, 10155648, 11850), model: 'm1' });
  record('turn-completed', { outcome: 'failed' });
  record('input', { source: 'owner', delivery: 'turn', text: 'original-B' });
  record('turn-started', {});
  record('text', { text: 'response-B' });
  record('turn-completed', { usage: measure(16338303, 16204416, 32706), model: 'm2' });
  const result = await selected(f, ([b,,a]) => [b,a,b]);
  const { url, request, summary: s } = result;
  assert.doesNotMatch(JSON.stringify(result), /response-[AB]|original-B|late-acceptance/);
  assert.deepEqual([s.selected,s.input,s.cached,s.output,s.total,s.freshInput,s.freshTotal], [2,26514659,26360064,44556,26559215,154595,199151]);
  assert.equal((s.share * 100).toFixed(1), '99.4');
  assert.deepEqual(result.rows.map(r => [r.number,r.skipped,r.model]), [[1,0,'m1'],[3,1,'m2']]);
  const first = await json(url + '/turn/1');
  assert.equal(first.unknownCount, 1);
  record('input-status', { ...a, status: 'accepted', turnKey: 'a' });
  record('text', { text: 'after'.repeat(900) });
  assert.ok(journal.number > 0);
  assert.deepEqual((await json(url + '/turn/1')).events, first.events);
  const fresh = await json(base, request);
  assert.equal((await json(base + '/' + fresh.selectionId + '/turn/1')).events[0].link, 'confirmed');
  assert.equal((await json(url + '/turn/2')).events[0].text, 'original-B');
  assert.equal((await api(url, null, await getCookie())).status, 409);
  for (const bad of [{ member: 'other' }, { projectId: 'other' }, { generation: '0'.repeat(64) },
    { refs: request.refs.concat({ ...request.refs[0], digest: '0'.repeat(64) }) }])
    assert.equal((await api(base, { ...request, ...bad })).status, 409);
  assert.equal((await api(url + '?cursor=' + randomUUID())).status, 409);
  assert.equal((await api(url + '/turn/2?cursor=' + randomUUID())).status, 409);
  const file = journal.parts.pathOf(0);
  writeFileSync(file, read(file).replace('late-acceptance','late-ACCEPTANCE'));
  assert.equal((await api(url + '/turn/2')).status, 409);
  await end(f, await start(f, url, brief), 'error');
});

test('selection index accepts multiple chunks, no implicit key substitutions, expires and releases', async t => {
  const f = await setup(t);
  for (let i = 0; i < 504; i++) f.record('turn-completed', { usage: measure(i) });
  const pages = [];
  for (let before = ''; ; ) {
    const page = await f.json('/token-usage?scope=all' + before);
    pages.push(page);
    if (!page.before) break;
    before = '&before=' + page.before;
  }
  const request = query(pages[0], pages.flatMap(p => p.rows));
  assert.equal((await f.api(base, request)).status, 400);
  const first = await f.json(base, { ...request, refs: request.refs.slice(0,500), final: false });
  const back = { ...request, refs: request.refs.slice(499), ...first, part: 1 };
  assert.equal((await f.api(base, back, await f.getCookie())).status, 409);
  const s = await f.json(base, back);
  assert.equal(s.summary.selected, 504);
  assert.equal(s.summary.total, 503 * 252);
  assert.equal((await f.api(base, back)).status, 409);
  const url = base + '/' + s.selectionId;
  assert.equal((await f.json(url + '?cursor=' + s.cursor)).rows[0].number, 101);
  const pool = new TurnSelections(f.manager);
  try {
    const snapshot = pool.create('cookie', f.chat.id, 'a', query(pages[0]));
    pool.sets.get(snapshot.selectionId).expires = 0;
    pool.expire();
    assert.equal(pool.sets.size, 0);
  } finally { await pool.close(); }
  await f.json(url + '/release', {});
  assert.equal((await f.api(url)).status, 409);
});

test('single measurement survives global overflow live, with rotation, index and rebuild', async t => {
  const f = await setup(t);
  f.journal.partBytes = 750;
  f.record('turn-started', {});
  f.record('turn-completed', { usage: measure(Number.MAX_SAFE_INTEGER) });
  f.record('turn-started', {});
  f.record('turn-completed', { usage: measure(20,0,2) });
  const result = await selected(f, ([b]) => [b,b]);
  const check = s => assert.equal(s.summary.total, 22);
  check(result);
  assert.equal((await f.json('/token-usage')).measured, 1);
  const page = await f.json('/token-usage?scope=all');
  assert.equal(page.rows[0].excludedFromTotal, true);
  assert.equal((await f.api(base, query(page))).status, 400);
  assert.equal((await f.json(result.url + '/turn/1')).header.usage.input, 20);
  f.record('text', { text: 'rotation'.repeat(200) });
  check(await f.json(base, result.request));
  const dir = await save(f, result.url, brief);
  assert.equal(JSON.parse(read(path.join(dir, 'usage.json'))).rows[0].usage.total, 22);
  await f.host.close();
  await f.manager.close();
  for (const rebuild of [false,true]) {
    if (rebuild) unlinkSync(f.journal.parts.paths.index);
    const manager = await openManager(f.options);
    const pool = new TurnSelections(manager);
    try { check(pool.create('owner', f.chat.id, 'a', result.request)); }
    finally { await pool.close(); await manager.close(); }
  }
});

test('same-inode same-length rewrite after read-back prevents publication', async t => {
  const f = await setup(t);
  f.record('turn-started', {});
  f.record('turn-completed', { usage: measure(97,30,3) });
  const { url } = await selected(f);
  const preview = await end(f, await start(f, url, brief), 'ready');
  const root = path.join(f.home, 'exports');
  let mutation;
  const restore = await patchHandle(t, f.home, 'read', async (_, next) => {
    const result = await next();
    const marker = Buffer.from('"input": 97');
    if (mutation || !result.buffer.subarray(0, result.bytesRead).includes(marker)) return result;
    const file = path.join(root, readdirSync(root).find(name => name.startsWith('.tmp-')), 'usage.json');
    if (!existsSync(file)) return result;
    const bytes = readFileSync(file);
    const index = bytes.indexOf(marker);
    assert.notEqual(index, -1);
    const before = lstatSync(file, { bigint: true });
    bytes[index + marker.length - 2] = '8'.charCodeAt(0);
    writeFileSync(file, bytes);
    // Ensure a distinct stamp even on filesystems with coarse timestamp resolution.
    utimesSync(file, 123456789, 123456789);
    const after = lstatSync(file, { bigint: true });
    mutation = [before.ino === after.ino, before.size === after.size, before.mtimeNs !== after.mtimeNs];
    return result;
  });
  try {
    const job = await start(f, url, { ...brief, manifestId: preview.manifestId });
    assert.equal((await end(f, job, 'error')).path, undefined);
    assert.deepEqual(mutation, [true, true, true]);
    assert.deepEqual(readdirSync(root), []);
  } finally { restore(); }
});

test('accepted export survives a newer preview, unused confirmations and foreign retries fail', async t => {
  const f = await setup(t);
  f.record('turn-completed', { usage: measure(3) });
  const { url } = await selected(f);
  const prepare = async options => {
    const { manifestId } = await end(f, await start(f, url, options), 'ready');
    return { ...options, manifestId };
  };
  const first = await prepare(brief);
  const job = await start(f, url, first);
  const saved = await end(f, job, 'saved');
  const stale = await prepare({ ...brief, copies: true });
  const current = await prepare({ ...brief, full: true });
  assert.equal(await start(f, url, first), job);
  assert.deepEqual(await f.json(job), saved);
  for (const params of [stale, { ...first, copies: true }, { ...first, full: true }])
    assert.equal((await f.api(url + '/export', params)).status, 409);
  assert.equal((await f.api(url + '/export', first, await f.getCookie())).status, 409);
  assert.equal(readdirSync(path.join(f.home, 'exports')).length, 1);
  const other = await start(f, url, current);
  assert.notEqual(other, job);
  assert.notEqual((await end(f, other, 'saved')).path, saved.path);
  assert.equal(await start(f, url, first), job);
  assert.equal(readdirSync(path.join(f.home, 'exports')).length, 2);
});

test('failed shutdown drains outstanding exports and restores the same HTTP host after Stop is refused', async t => {
  const f = await setup(t);
  await f.manager.startChat(f.chat.id);
  f.record('turn-started', {});
  f.record('turn-completed', { usage: measure(3) });
  const { url } = await selected(f);
  const { manifestId } = await end(f, await start(f, url, brief), 'ready');
  const reading = Promise.withResolvers(), release = Promise.withResolvers();
  const restore = await patchHandle(t, f.home, 'read', async (fd, next) => {
    reading.resolve(fd);
    await release.promise;
    return next();
  });
  const agent = f.manager.agentRuntime(f.chat.id, 'a').session;
  const stop = t.mock.method(agent, 'close', async () => { throw Error('Stop unconfirmed'); });
  const timeout = setTimeout(() => {
    release.resolve();
    reading.reject(Error('missing read barrier'));
  }, 10000);
  try {
    const job = await start(f, url, { ...brief, manifestId });
    const fd = await reading.promise;
    const attempt = assert.rejects(f.host.close({ stopAgents: true }), { code: 'conflict' });
    try {
      assert.equal((await f.api(url + '/preview', brief)).status, 409);
      assert.equal(stop.mock.callCount(), 0);
    } finally { release.resolve(); }
    await attempt;
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(fd.fd, -1);
    assert.equal((await end(f, job, 'cancelled')).path, undefined);
    assert.equal(f.manager.closed, false);
  } finally {
    clearTimeout(timeout);
    release.resolve();
    stop.mock.restore();
    restore();
  }
  await end(f, await start(f, url, brief), 'ready');
  const shutdown = await fetch(f.host.origin + '/api/shutdown', {
    headers: { cookie: await f.getCookie(), 'content-type': 'application/json' },
    method: 'POST', body: JSON.stringify({ stopAgents: false }),
  });
  assert.equal(shutdown.status, 409);
  await f.manager.stopChat(f.chat.id);
  const fresh = await selected(f);
  const dir = await save(f, fresh.url, brief);
  assert.ok(existsSync(path.join(dir, 'usage.json')));
  await f.host.close();
  assert.equal(f.host.server.listening, false);
});

test('long Unicode names and large copies are bounded, output names are distinct and sources stay intact', async t => {
  const home = scratch('names');
  t.after(() => cleanup(home));
  const name = 'CON. / '.repeat(30) + 'ё'.repeat(90);
  const nested = path.join(home, 'o'.repeat(Math.max(1, 129 - home.length)));
  mkdirSync(nested);
  const folder = new ExportFolder({ manager: { storage: { home: nested } }, projectName: name, chatName: name, name });
  const body = Buffer.alloc(256 * 1024 * 3 + 9, 5);
  folder.mkdir('files');
  const one = folder.attachment(1, name), two = folder.attachment(2, name);
  assert.notEqual(one, two);
  for (const file of [one,two]) {
    if (process.platform === 'win32') assert.ok(path.join(folder.dest,file).length <= 240);
    assert.equal(path.dirname(file), 'files');
    await folder.write(file, [body], new AbortController().signal);
    assert.deepEqual(readFileSync(path.join(folder.temp, file)), body);
  }
  folder.discard();
  assert.equal(existsSync(folder.temp), false);
});

const descriptor = ({ id, name, mode, size, mime }) => ({ id, name, mode, size, mime });
// Restricted block grammar. A development run can also supply an independent
// YAML 1.2 parser without making it a dependency of the distributed tests.
function parseSubset(source) {
  const root = {};
  let target = root;
  for (const line of source.trimEnd().split('\n')) {
    if (line === 'events:') { root.events = []; continue; }
    const [, indent, key, json] = /^(  - |    |)([a-zA-Z]+): (.+)$/.exec(line);
    if (indent === '  - ') { target = {}; root.events.push(target); }
    assert.ok(!Object.hasOwn(target, key));
    target[key] = JSON.parse(json);
  }
  return root;
}

function csvRow(line) {
  const cells = [];
  for (const m of (line + ',').matchAll(/(?:"((?:[^"]|"")*)"|([^,]*)),/g))
    cells.push(m[1]?.replaceAll('""','"') ?? m[2]);
  return cells;
}

test('portable export: real Codex approval handler, both modes and languages, links, files and CSV', async t => {
  const yaml = process.env.ACHAT_TEST_YAML ? createRequire(import.meta.url)(process.env.ACHAT_TEST_YAML) : null;
  const f = await setup(t), { record, manager, chat, home } = f;
  const store = manager.attachments(chat.id, 'a');
  const add = () => store.add({ name: 'скриншот (2).png', bytes: png });
  const file = await add(), another = await store.addTelegram({ name: file.name, bytes: png, date: new Date() }), missing = await add();
  const foreign = await manager.attachments(chat.id, 'b').add({ name: 'foreign.txt', bytes: png });
  unlinkSync(missing.path);
  const reference = { mode: 'reference', name: 'external.bin', size: 123, mime: null, id: randomUUID(), path: 'HIDDEN-REF' };
  record('input', { delivery: 'turn', source: 'owner', text: 'line\n---\n!!js/regexp /bad/\n<script>',
    attachments: [file, another, missing, foreign, reference].map(descriptor) });
  record('turn-started', { provider: 'codex', threadId: 'HIDDEN-THREAD' });
  const raw = [], approvals = codexDriver().open({ executable: fileURLToPath(new URL('./stand-in-codex.mjs',import.meta.url)),
    cwd: home, model: 'standin-large', env: { ...process.env, STANDIN_MODEL_TEST: '1' } }, (kind, event) => {
    if (kind === 'approval') {
      raw.push(event);
      record(kind, event);
      record(kind, { ...event, status: 'resolved', decision: 'deny' });
    }
  });
  try {
    await approvals.ready;
    approvals.onRequest({ id: 1, method: 'item/commandExecution/requestApproval',
      params: { cwd: 'P:/HIDDEN-CWD', command: 'HIDDEN-CMD' } });
    approvals.onRequest({ id: 2, method: 'item/fileChange/requestApproval', params: { grantRoot: 'P:/HIDDEN-GRANT' } });
  } finally { await approvals.close(); }
  assert.match(raw[0].detail, /HIDDEN-CWD/);
  assert.match(raw[1].detail, /HIDDEN-GRANT/);
  record('tool', { itemId: 'item', name: 'tool', status: 'started' });
  record('tool', { itemId: 'item', status: 'failed', output: 'full-only' });
  record('text', { done: true, text: '[unsafe](https://example.invalid) <script>' });
  record('turn-completed', { outcome: 'ok', model: '=2+"3",4', usage: measure(3, 2, 1),
    cost: { amount: 0.025, unit: 'USD', source: 'opencode-reported' } });
  record('turn-started', {});
  record('turn-completed', { cost: { amount: 0.01, unit: 'USD', source: 'opencode-reported' } });
  const original = readFileSync(f.journal.file);
  const paths = [];
  for (const language of ['ru', 'en']) {
    manager.configureLanguage({ language });
    const { url, summary } = await selected(f);
    assert.equal(summary.costs[0].amount, '0.035');
    const img = url + '/turn/1/image?inputSeq=1&attachmentId=';
    assert.equal((await f.api(img + file.id)).status, 200);
    assert.equal((await f.api(img + another.id)).status, 200);
    assert.notEqual((await f.api(img + foreign.id)).status, 200);
    assert.notEqual((await f.api(img + randomUUID())).status, 200);
    for (const full of [false,true]) {
      const options = { full, copies: full };
      const preview = await end(f, await start(f, url, options), 'ready');
      assert.doesNotMatch(JSON.stringify(preview), /HIDDEN-/);
      assert.deepEqual(preview.items.map(f => f.status),
        [...(full ? ['copy','copy','missing','invalid'] : Array(4).fill('excluded')), 'reference']);
      assert.equal(preview.size, full ? png.length * 2 : 0);
      assert.equal((await f.api(url + '/export', { ...options, copies: !full, manifestId: preview.manifestId })).status, 409);
      const dir = await save(f, url, options, preview);
      const moved = path.join(path.dirname(home), 'moved-' + language + '-' + full);
      renameSync(dir, moved);
      paths.push({ moved, full, summary });
    }
  }
  assert.deepEqual(readFileSync(f.journal.file), original);
  await f.host.close(); await manager.close();
  for (const { moved, full, summary } of paths) {
    const get = rel => read(path.join(moved, rel));
    const usage = JSON.parse(get('usage.json'));
    assert.deepEqual(usage.summary, summary);
    assert.equal(usage.rows[0].tools, 1);
    const records = get('usage.csv').slice(1).trimEnd().split('\r\n').map(csvRow);
    assert.equal(records.length, 3);
    assert.equal(records[0].length, records[1].length);
    assert.equal(records[1][records[0].indexOf('model')], "'=2+\"3\",4");
    assert.equal(records[1][records[0].indexOf('total')], '4');
    const files = JSON.parse(get('attachments.json'));
    assert.equal(files.length, 5);
    if (full) {
      assert.notEqual(files[0].path, files[1].path);
      for (const file of files.slice(0,2)) assert.deepEqual(readFileSync(path.join(moved,file.path)), png);
    } else assert.ok(!existsSync(path.join(moved, 'files')));
    for (const row of usage.rows) {
      const source = get(row.folder + '/turn.yaml');
      const parsed = parseSubset(source);
      if (yaml) assert.deepEqual(yaml.parse(source), parsed);
      assert.equal(parsed.turnRef.endSeq, row.turnRef.endSeq);
      if (row.number === 1) {
        assert.deepEqual(parsed.events[0].attachments, files);
        const requests = parsed.events.filter(e => e.type === 'approval');
        assert.deepEqual(requests.map(e => e.status), ['requested','resolved','requested','resolved']);
        assert.equal(requests[1].decision, 'deny');
        assert.equal(parsed.events.some(e => e.text === 'full-only'), full);
        assert.equal(get(row.folder + '/dialogue.md').includes('full-only'), full);
      }
    }
    for (const file of readdirSync(moved, { recursive: true }).filter(f => /\.(json|yaml|md|csv)$/.test(f))) {
      const raw = get(file);
      assert.doesNotMatch(raw, /HIDDEN-|approvalFolder/);
      if (file.endsWith('.md')) for (const line of raw.split('\n').filter(l => !l.startsWith('    '))) {
        assert.doesNotMatch(line, /<script>|https:/);
        for (const match of line.matchAll(/\]\(([^)]+)\)/g))
          assert.ok(existsSync(path.resolve(moved,path.dirname(file),decodeURI(match[1]))), match[1]);
      }
    }
  }
});

async function patchHandle(t, home, method, handler) {
  const handle = await open(path.join(home, randomUUID()), 'wx');
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const original = prototype[method];
  const stub = t.mock.method(prototype, method, function(...args) {
    return handler(this, () => original.apply(this, args), args);
  });
  return () => stub.mock.restore();
}

test('100 copies: HTTP and real SSE remain live mid-read, cancellation closes handles and rejects stale confirmations', { timeout: 40000 }, async t => {
  const f = await setup(t), { home, manager, chat, record } = f;
  const store = manager.attachments(chat.id, 'a');
  const files = [];
  for (let i = 0; i < 100; i++) files.push(await store.add({ name: 'item.txt', bytes: Buffer.from('hello') }));
  for (let i = 0; i < 100; i += 5) {
    record('input', { source: 'owner', delivery: 'turn', text: String(i), attachments: files.slice(i,i+5).map(descriptor) });
    record('turn-started', {});
    record('turn-completed', { outcome: 'ok' });
  }
  await manager.startChat(chat.id);
  const { url } = await selected(f);
  const options = { ...brief, copies: true };
  const abort = new AbortController();
  t.after(() => abort.abort());
  const response = await fetch(f.host.origin + '/api/events?chat=' + chat.id, {
    headers: { cookie: await f.getCookie() }, signal: abort.signal });
  const stream = response.body.getReader();
  const gates = [0,1].map(() => ({ wait: Promise.withResolvers(), resume: Promise.withResolvers() }));
  let counter = 0;
  const restore = await patchHandle(t, home, 'read', async (handle, fn, args) => {
    if (args[2] === 5 && ++counter % 50 === 0 && counter <= 100) {
      const gate = gates[counter / 50 - 1];
      gate.wait.resolve(handle);
      await gate.resume.promise;
    }
    return fn();
  });
  for (const [i,gate] of gates.entries()) {
    const job = await start(f, url, options);
    const timeout = setTimeout(() => { gate.resume.resolve(); abort.abort(); }, 9000);
    const fd = await Promise.race([gate.wait.promise,
      new Promise((resolve, reject) => abort.signal.addEventListener('abort', () => reject(Error('file barrier was missed')), { once: true }))]);
    try {
      const pending = await f.json(job);
      assert.equal(pending.files, 49);
      assert.equal(pending.manifestId, undefined);
      assert.equal((await f.api(url + '/export',{ ...options, manifestId: randomUUID() })).status, 409);
      if (!i) {
        manager.sendInput(chat.id, 'b', { text: 'alive-during-read' });
        let events = '';
        while (!events.split('\n').some(line => line.includes('"agentId":"b"') && line.includes('"type":"turn-completed"'))) {
          const { value, done } = await stream.read();
          assert.equal(done, false);
          events += Buffer.from(value).toString('utf8');
        }
        assert.match(events, /alive-during-read/);
      }
      await f.json(job + '/cancel', {});
    } finally { clearTimeout(timeout); gate.resume.resolve(); }
    assert.equal((await end(f, job, 'cancelled')).manifestId, undefined);
    assert.equal(fd.fd, -1);
    if (i) {
      const next = await end(f, await start(f, url, brief), 'ready');
      assert.equal(next.included, 0);
    }
  }
  abort.abort();
  restore();
  assert.ok(!existsSync(path.join(home, 'exports')));
  const ready = await end(f, await start(f, url, options), 'ready');
  assert.deepEqual([ready.files,ready.size,ready.included,ready.items.length],[100,500,100,100]);
  writeFileSync(files[23].path, 'OTHER');
  await end(f, await start(f, url, { ...options, manifestId: ready.manifestId }), 'error');
  assert.deepEqual(readdirSync(path.join(home,'exports')), []);
});

test('cancel and I/O faults preserve earlier exports and the journal, stale member blocks access', async t => {
  const f = await setup(t);
  const { record, home, manager, chat } = f;
  record('input', { source: 'owner', text: 'private', delivery: 'turn' });
  record('turn-started', {});
  for (let i = 0; i < 201; i++) record('text', { text: 'part ' + i });
  record('turn-completed', { outcome: 'interrupted', usage: measure(5) });
  const { url } = await selected(f);
  const view = await f.json(url + '/turn/1');
  assert.equal(view.events.length, 200);
  assert.equal((await f.json(url + '/turn/1?cursor=' + view.cursor)).events.length, 2);
  const journal = readFileSync(f.journal.file);
  const previewJob = await start(f, url, brief);
  const original = await save(f, url, brief, await end(f, previewJob, 'ready'));
  const lateCancel = await f.json(previewJob + '/cancel', {});
  assert.equal(lateCancel.state, 'saved');
  assert.equal(path.dirname(lateCancel.path), original);
  const output = path.join(original, 'usage.json');
  const before = readFileSync(output);
  const cancel = await start(f, url, brief);
  const { manifestId } = await end(f, cancel, 'ready');
  assert.equal((await f.json(cancel + '/cancel', {})).state, 'cancelled');
  assert.equal((await f.api(url + '/export', { ...brief, manifestId })).status, 409);

  for (const failure of ['ENOSPC', 'EACCES', 'checksum', 'cancel']) {
    const { manifestId } = await end(f, await start(f, url, brief), 'ready');
    const waiting = Promise.withResolvers(), release = Promise.withResolvers();
    const restore = await patchHandle(t, home, failure === 'checksum' ? 'read' : 'writeFile', async (_, next, args) => {
      if (failure === 'cancel') { waiting.resolve(); await release.promise; return next(); }
      if (failure === 'checksum') {
        const result = await next();
        args[0][0] ^= 1;
        return result;
      }
      throw Object.assign(Error(failure), { code: failure });
    });
    try {
      const job = await start(f, url, { ...brief, manifestId });
      if (failure === 'cancel') {
        await waiting.promise;
        try { await f.json(job + '/cancel', {}); } finally { release.resolve(); }
      }
      const result = await end(f, job, failure === 'cancel' ? 'cancelled' : 'error');
      assert.equal(result.leftover, undefined);
      assert.equal(result.path, undefined);
    } finally { restore(); }
    assert.deepEqual(readdirSync(path.dirname(original)), [path.basename(original)]);
    assert.deepEqual(readFileSync(output), before);
    assert.deepEqual(readFileSync(f.journal.file), journal);
  }
  const preview = await start(f, url, brief);
  const pending = await end(f, preview, 'ready');
  const current = manager.chat(chat.id), a = manager.agent(current, 'a'), old = a.generation;
  try {
    a.generation = randomUUID();
    assert.equal((await f.api(url + '/turn/1')).status, 409);
    assert.equal((await f.api(preview)).status, 409);
    const job = await start(f, url, { ...brief, manifestId: pending.manifestId });
    await end(f, job, 'error');
    current.agents.splice(current.agents.indexOf(a), 1);
    assert.equal((await f.api(url + '/turn/1')).status, 404);
  } finally {
    a.generation = old;
    if (!current.agents.includes(a)) current.agents.push(a);
  }
});
