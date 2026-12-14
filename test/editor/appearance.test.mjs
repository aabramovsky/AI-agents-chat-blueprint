import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openManager } from '../../src/editor/manager.mjs';
import { startServer } from '../../src/editor/server.mjs';
import { DEFAULT_APPEARANCE, COLOR_PRESETS, appearanceColors, contrast } from '../../src/editor/ui/appearance.js';
import { scratch, cleanup } from '../core/helpers.mjs';

async function setup(t) {
  const root = scratch('achat-appearance'); t.after(() => cleanup(root));
  const home = join(root, 'Editor');
  const manager = await openManager({ home, drivers: {} });
  t.after(() => manager.close({ stopAgents: true }));
  return { root, home, manager, settings: join(home, 'config/settings.json') };
}

test('appearance: saved once per Editor, survives reopening, patches preserve other settings and fields', async t => {
  const s = await setup(t);
  s.manager.catalog.settings.executables = { codex: { path: '/tool/codex', source: 'explicit' } };
  s.manager.storage.saveSettings();
  assert.deepEqual(s.manager.snapshot().appearance, DEFAULT_APPEARANCE);
  let updates = 0; s.manager.events.on('state', e => { assert.equal(e.chatId, null); updates++; });
  s.manager.configureAppearance({ fontFamily: 'Georgia', fontSize: 21, backgroundColor: '#123ABC', textColor: '#FEDCBA' });
  s.manager.configureAppearance({ fontSize: 18 });
  const wanted = { fontFamily: 'Georgia', fontSize: 18, backgroundColor: '#123abc', textColor: '#fedcba' };
  assert.deepEqual(s.manager.snapshot().appearance, wanted); assert.equal(updates, 2);
  assert.equal(s.manager.snapshot().settings, undefined, 'no executable/settings dump in the window state');
  const saved = JSON.parse(readFileSync(s.settings, 'utf8'));
  assert.deepEqual(saved.appearance, wanted); assert.equal(saved.executables.codex.path, '/tool/codex');
  await s.manager.close({ stopAgents: true });
  const reopened = await openManager({ home: s.home, drivers: {} }); t.after(() => reopened.close({ stopAgents: true }));
  assert.deepEqual(reopened.snapshot().appearance, wanted);
  reopened.configureAppearance(DEFAULT_APPEARANCE);
  assert.deepEqual(reopened.snapshot().appearance, DEFAULT_APPEARANCE);
});

test('appearance: invalid API values cannot change persisted state; failed writes leave no phantom preference', async t => {
  const s = await setup(t);
  const before = readFileSync(s.settings, 'utf8');
  for (const bad of [null, [], { fontSize: 10 }, { fontSize: 25 }, { fontSize: 13.5 }, { fontSize: '16' },
    { fontFamily: 'a'.repeat(81) }, { fontFamily: 'a"; color: red' }, { backgroundColor: 'red' }, { backgroundColor: '#ffffff;' },
    { textColor: 'red' }, { textColor: null }, { textColor: '#fff' }, { textColor: '#ffffff;' }, { other: true }]) {
    assert.throws(() => s.manager.configureAppearance(bad), error => error.code === 'invalid');
    assert.equal(readFileSync(s.settings, 'utf8'), before);
  }
  s.manager.storage.settingsDamaged = true;
  assert.throws(() => s.manager.configureAppearance({ fontSize: 22, textColor: '#abcdef' }), /cannot be read/);
  assert.equal(Object.hasOwn(s.manager.catalog.settings, 'appearance'), false);
  s.manager.storage.settingsDamaged = false;
  s.manager.configureAppearance({ fontSize: 20 });
  s.manager.storage.settingsDamaged = true;
  assert.throws(() => s.manager.configureAppearance({ fontSize: 22 }), /cannot be read/);
  assert.equal(s.manager.snapshot().appearance.fontSize, 20);
});

test('appearance: bad saved fields fall back independently; corrupt settings file is never overwritten', async t => {
  const s = await setup(t); await s.manager.close({ stopAgents: true });
  writeFileSync(s.settings, JSON.stringify({ schema: 1, executables: {}, appearance: { fontSize: 1000, fontFamily: 'Verdana', backgroundColor: '#111111' } }));
  const m = await openManager({ home: s.home, drivers: {} });
  assert.deepEqual(m.snapshot().appearance, { ...DEFAULT_APPEARANCE, fontFamily: 'Verdana', backgroundColor: '#111111' });
  assert.equal(m.storage.settingsDamaged, false); await m.close({ stopAgents: true });
  writeFileSync(s.settings, '{damaged');
  const damaged = await openManager({ home: s.home, drivers: {} }); t.after(() => damaged.close({ stopAgents: true }));
  assert.deepEqual(damaged.snapshot().appearance, DEFAULT_APPEARANCE);
  assert.throws(() => damaged.configureAppearance({ fontSize: 20 }));
  assert.equal(readFileSync(s.settings, 'utf8'), '{damaged');
});

test('appearance: text, small labels and both link categories stay readable on light, dark and saturated backgrounds', () => {
  for (let r = 0; r <= 255; r += 17) for (let g = 0; g <= 255; g += 17) for (let b = 0; b <= 255; b += 17) {
    const bg = '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('');
    const colors = appearanceColors(bg);
    for (const surface of [bg, colors.surface]) for (const key of ['ink', 'input', 'muted', 'web', 'file'])
      assert.ok(contrast(colors[key], surface) >= 4.5, `${bg} ${surface} ${key} ${colors[key]}`);
  }
});

test('appearance: presets are readable; manual ink is exact and never compromises automatic controls or links', () => {
  for (const preset of COLOR_PRESETS) {
    const c = appearanceColors(preset.backgroundColor, preset.textColor);
    assert.equal(c.ink, preset.textColor); assert.equal(c.input, preset.textColor);
    for (const surface of [c.background, c.surface]) for (const key of ['ink', 'input', 'control', 'muted', 'web', 'file'])
      assert.ok(contrast(c[key], surface) >= 4.5, `${preset.nameKey} ${key}`);
  }
  const c = appearanceColors('#111111', '#111111');
  assert.equal(c.ink, '#111111', 'user-selected colour is never silently replaced');
  assert.equal(c.input, c.ink);
  for (const key of ['control', 'muted', 'web', 'file']) assert.ok(contrast(c[key], c.background) >= 4.5);
});

test('appearance HTTP: authenticated patch, validation, asset and reflected preferences', async t => {
  const s = await setup(t), host = await startServer({ home: s.home, manager: s.manager });
  t.after(() => host.close());
  const patch = (body, cookie) => fetch(host.origin + '/api/settings/appearance', { method: 'PATCH', headers: {
    'content-type': 'application/json', ...(cookie ? { cookie } : {}),
  }, body: JSON.stringify(body) });
  assert.equal((await patch({ fontSize: 19 })).status, 401);
  const key = new URLSearchParams(new URL(host.url).hash.slice(1)).get('key');
  const auth = await fetch(host.origin + '/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }) });
  const cookie = auth.headers.get('set-cookie').split(';')[0];
  assert.equal((await patch({ fontSize: 19, textColor: '#385B27' }, cookie)).status, 200);
  assert.equal((await patch({ fontSize: -1 }, cookie)).status, 400);
  const state = await (await fetch(host.origin + '/api/state', { headers: { cookie } })).json();
  assert.equal(state.appearance.fontSize, 19);
  assert.equal(state.appearance.textColor, '#385b27');
  const asset = await fetch(host.origin + '/appearance.js');
  assert.equal(asset.status, 200); assert.match(asset.headers.get('content-type'), /javascript/);
});
