import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Limits, limitRows, freshness } from '../../src/editor/limits.mjs';
import { limitingWindow } from '../../src/editor/ui/limits.js';
import { codexCost, claudeCost, openCodeCost } from '../../src/editor/turn-cost.mjs';
import { TokenHistory } from '../../src/editor/token-usage.mjs';
import { codexDriver } from '../../src/editor/providers/codex.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

const base = 1800000000000;
const reading = (usedPercent, minutes = 10080, reset = base + 4000000) =>
  ({ usedPercent, windowDurationMins: minutes, resetsAt: reset / 1000 });
const quota = n => ({ rateLimits: { limitId: 'codex', primary: reading(n) } });
function fixture(t) {
  const dir = scratch('account-limits');
  let now = base;
  const ledger = new Limits(dir, () => {}, () => now);
  t.after(() => { ledger.close(); cleanup(dir); });
  const data = p => ledger.snapshot().providers.find(x => x.provider === p);
  const add = (p, raw) => ledger.observe(p, raw, ledger.sources[p].epoch);
  return { ledger, data, add, dir, later: n => now += n };
}

test('Codex uses the limiting general window and its own reset, not a model cap or a shorter period', t => {
  const { data, add, later } = fixture(t);
  const primary = reading(72), secondary = reading(5, 300, base + 60000);
  const event = { ...quota(50), rateLimitsByLimitId: {
    codex: { primary, secondary }, 'codex-special': { primary: reading(95) },
  } };
  add('codex', event);
  later(1000);
  add('codex', event);
  assert.equal(data('codex').history.length, 3);
  const row = limitingWindow(data('codex'), base);
  assert.equal(row.used, 72);
  assert.equal(row.minutes, 10080);
  assert.equal(row.reset, base + 4000000);
  assert.equal(limitingWindow(data('codex'), base + freshness + 2000), undefined);
  add('codex', quota(20));
  assert.equal(data('codex').current.length, 2);
  assert.equal(limitingWindow(data('codex'), base).used, 20);
  add('codex', { rateLimits: { primary: reading(20, 300, base) } });
  assert.equal(limitingWindow(data('codex'), base), undefined);
});

test('same-plan sign-in fences a late request and another old agent; saved history is not fresh balance', async t => {
  const { ledger, dir, add, data } = fixture(t);
  add('codex', quota(15));
  const old = ledger.sources.codex.epoch;
  let release;
  const first = ledger.refresh('codex', () => new Promise(resolve => { release = resolve; }));
  await Promise.resolve();
  ledger.invalidate('codex');
  assert.equal(data('codex').current.length, 0);
  add('codex', quota(10));
  release(quota(95));
  await first;
  ledger.observe('codex', quota(100), old);
  assert.equal(data('codex').current[0].used, 10);
  assert.equal(data('codex').history.length, 2);
  assert.notEqual(data('codex').history[0].epoch, old);
  ledger.close();
  const next = new Limits(dir, () => {});
  assert.equal(next.sources.codex.current.length, 0);
  assert.deepEqual(next.sources.codex.history, data('codex').history);
  next.close();
});

test('a live reading supersedes a slow refresh, failed refresh leaves stale history, no generated prompt', async t => {
  const { ledger, add, data, dir } = fixture(t);
  const slow = ledger.refresh('codex', () => quota(100));
  add('codex', quota(32));
  await slow;
  assert.equal(data('codex').current[0].used, 32);
  await ledger.refresh('codex', () => { throw new Error('sensitive'); });
  assert.equal(limitingWindow(data('codex'), base), undefined);
  assert.equal(data('codex').history[0].used, 32);
  const log = path.join(dir, 'wire.ndjson');
  await ledger.refresh('codex', () => codexDriver().readLimits({
    executable: fileURLToPath(new URL('./stand-in-codex.mjs', import.meta.url)), env: { ...process.env, STANDIN_LOG: log },
  }));
  assert.equal(data('codex').current[0].used, 24);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).method),
    ['initialize', 'initialized', 'account/rateLimits/read']);
});

test('independent Codex processes never merge same-plan readings without an account key', async t => {
  const { ledger, data } = fixture(t);
  const current = () => data('codex').current.map(row => [row.name, row.used]);
  const emit = (ticket, n) => ledger.observeLive('codex', quota(n), ticket);
  await ledger.refresh('codex', () => quota(18));
  const first = ledger.sources.codex.epoch;
  const a = ledger.register('codex');
  emit(a, 22);
  const refresh = ledger.refresh('codex', () => ({ rateLimitsByLimitId: {
    codex: { primary: reading(76) }, codex_other: { primary: reading(33) },
  } }));
  emit(a, 23);
  assert.equal(limitingWindow(data('codex'), base), undefined);
  await refresh;
  emit(a, 24);
  ledger.observe('codex', quota(25), first);
  assert.deepEqual(current(), [['codex', 76], ['codex_other', 33]]);
  assert.deepEqual(data('codex').history.map(x => x.used), [33, 76, 22, 18]);
  assert.equal(new Set(data('codex').history.map(x => x.epoch)).size, 3);
  const b = ledger.register('codex'), c = ledger.register('codex');
  emit(c, 80);
  emit(b, 10);
  assert.deepEqual(current(), [['codex', 80]]);
  await ledger.refresh('codex', () => Promise.reject(new Error('offline')));
  emit(c, 81);
  assert.equal(limitingWindow(data('codex'), base), undefined);
  assert.equal(data('codex').history[0].used, 80);
});

test('Codex explicit null windows retire just the named bucket and retain dated history', t => {
  const { ledger, data } = fixture(t);
  const source = ledger.register('codex');
  const update = raw => ledger.observeLive('codex', raw, source);
  update({ rateLimitsByLimitId: { codex: { primary: reading(86), secondary: reading(25) },
    other: { primary: reading(55) } } });
  update({ rateLimits: { limitId: 'codex', primary: {} } });
  assert.equal(limitingWindow(data('codex'), base).used, 86);
  update({ rateLimits: { limitId: 'codex', primary: null, secondary: null } });
  assert.equal(limitingWindow(data('codex'), base), undefined);
  assert.deepEqual(data('codex').current.map(row => row.name), ['other']);
  update({ rateLimitsByLimitId: { other: { primary: null, secondary: null } } });
  assert.deepEqual(data('codex').current, []);
  assert.deepEqual(data('codex').history.map(row => row.used), [55, 25, 86]);
});

test('Claude status preserves reset and does not guess the units of utilization', () => {
  for (const utilization of [0.74, 74]) {
    const [r] = limitRows('claude', { rateLimitType: 'five_hour', status: 'allowed_warning', resetsAt: base / 1000, utilization });
    assert.equal(r.used, null);
    assert.equal(r.reset, base);
    assert.equal(r.status, 'allowed_warning');
  }
  assert.deepEqual(limitRows('claude', {}), []);
});

test('OpenCode workspace and budget scopes stay separate; no raw response fields persisted', async t => {
  const { ledger, data, dir } = fixture(t);
  const go = { rolling: { percent: 12, limited: false, resetsAt: base + 30000 },
    weekly: { percent: 60, limited: false, resetsAt: base + 90000 } };
  const budget = { id: 'secret-id', scope: 'each', per: 'model', coverage: 'models',
    models: [{ providerID: 'acme', modelID: 'test', spent: 2, name: 'secret-title' }], limit: 20, spent: 19,
    resetsAt: base + 42000 };
  const sample = id => ({ workspace: { id, name: 'secret-name' }, go,
    budgets: [budget, { ...budget, id: 'other', scope: 'combined', per: 'set', coverage: 'all' }] });
  for (const id of ['secret-workspace-a', 'secret-workspace-b'])
    await ledger.refresh('opencode', () => sample(id));
  const s = data('opencode');
  assert.equal(s.current.length, 4);
  assert.equal(limitingWindow(s, base).reset, base + 90000);
  assert.deepEqual(s.current.slice(2).map(r => r.scope), ['each', 'combined']);
  assert.equal(new Set(s.history.map(r => r.epoch)).size, 2);
  await ledger.refresh('opencode', () => null);
  assert.equal(data('opencode').current.length, 0);
  ledger.close();
  assert.doesNotMatch(readFileSync(path.join(dir, 'limits.json'), 'utf8'), /secret/);
});

test('damaged or unwritable limits file does not stop collecting measurements', t => {
  const { ledger, dir, add } = fixture(t);
  mkdirSync(ledger.file);
  add('codex', quota(40));
  ledger.flush();
  assert.equal(ledger.snapshot().storageError, true);
  const other = path.join(dir, 'other');
  mkdirSync(other);
  writeFileSync(path.join(other, 'limits.json'), 'not-json');
  assert.equal(new Limits(other, () => {}).snapshot().storageError, true);
});

test('historical estimates use measured models, cache only once, known zero and coverage by unit', () => {
  const tokens = new TokenHistory();
  const usage = { input: 1000000, cached: 500000, output: 1000, reasoning: 400 };
  function add(meta) { tokens.add({ type: 'turn-completed', data: { usage, ...meta } }); }
  for (const model of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-sol, gpt-6.3-astra']) add({ model, ...codexCost(model, usage) });
  add(claudeCost({ total_cost_usd: 1.75 }, 'claude-resumed'));
  add(claudeCost({ total_cost_usd: 1.95, model_usage_since_last_result: { a: { costUSD: 0.2 } } }));
  add(openCodeCost({ costUsd: 0 }));
  add(openCodeCost({ costUsd: 0, costSource: 'verified-zero' }));
  const page = tokens.page();
  assert.deepEqual(page.costs, [{ unit: 'credits', amount: 132.5, measured: 2 }, { unit: 'USD', amount: .2, measured: 2 }]);
  assert.deepEqual(page.rows.map(r => r.cost?.amount), [0, undefined, 0.2, undefined, undefined, 26.5, 106]);
  assert.equal(page.rows.at(-1).model, 'gpt-6.3-astra');
});
