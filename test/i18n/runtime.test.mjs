import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createTranslator, formatNumber, formatDate, renderDescriptor } from '../../src/i18n/runtime.mjs';
import { detectLanguage, readLanguage, writeConnectorLanguage } from '../../src/i18n/language.mjs';
import { prepareHome } from '../../src/editor/layout.mjs';

function scratch(t) {
  const root = mkdtempSync(join(process.env.ACHAT_TEST_TMP || tmpdir(), 'achat-language-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('catalog formatting uses whole phrases, literal parameters and locale-specific plural rules', () => {
  const t = createTranslator({
    ru: { count: { plural: 'count', forms: { one: '{{count}} агент', few: '{{count}} агента', many: '{{count}} агентов', other: '{{count}} агента' } }, phrase: 'Привет, {{name}}! {{other}}' },
    en: { count: { plural: 'count', forms: { one: '{{count}} agent', other: '{{count}} agents' } }, phrase: '{{other}} Hello, {{name}}!', onlyEnglish: 'Ready {{name}}' },
  });
  for (const [count, suffix] of [[0, 'агентов'], [1, 'агент'], [2, 'агента'], [5, 'агентов'], [11, 'агентов'], [21, 'агент'], [22, 'агента'], [25, 'агентов'], [101, 'агент'], [1.5, 'агента']]) {
    assert.equal(t('ru', 'count', { count }), `${count} ${suffix}`);
    assert.equal(t('en', 'count', { count }), `${count} ${count === 1 ? 'agent' : 'agents'}`);
  }
  const name = '<b>Пример</b> {{other}} $& P:\\path';
  assert.equal(t('ru', 'phrase', { name, other: 'literal' }), `Привет, ${name}! literal`);
  assert.equal(t('en', 'phrase', { name, other: 'literal' }), `literal Hello, ${name}!`);
  assert.equal(t('ru', 'onlyEnglish', { name: 'A' }), 'Ready A');
  assert.equal(t('ru', 'missing', {}, 'Saved {{text}}'), 'Saved {{text}}');
  assert.equal(t('ru', 'missing'), 'missing');
  assert.equal(t('ru', 'phrase', { name: 'A' }, 'canonical'), 'canonical');
  assert.equal(t('en', 'count', { count: NaN }, 'unknown'), 'unknown');
  assert.equal(t('ru', 'constructor'), 'constructor');
  assert.equal(t('en', 'phrase', Object.create({ name: 'inherited', other: 'inherited' }), 'canonical'), 'canonical');
});

test('nested program labels share literal interpolation and terminate on damaged or cyclic descriptors', () => {
  const translate = createTranslator({
    ru: { wrap: 'Ошибка: {{detail}}', mode: '{{mode}}: {{detail}}', full: 'Полный доступ' },
    en: { wrap: 'Error: {{detail}}', mode: '{{mode}}: {{detail}}', full: 'Full access' },
  });
  const cause = { key: 'mode', params: { mode: 'Полный доступ', detail: '{{mode}} <x> $&' }, labels: { mode: 'full' } };
  const message = { key: 'wrap', params: { detail: 'original cause' }, labels: { detail: cause } };
  const before = JSON.stringify(message);
  assert.equal(renderDescriptor(translate, 'en', message, 'original'), 'Error: Full access: {{mode}} <x> $&');
  assert.equal(renderDescriptor(translate, 'ru', message, 'original'), 'Ошибка: Полный доступ: {{mode}} <x> $&');
  assert.equal(JSON.stringify(message), before, 'rendering never updates the stored values');
  assert.equal(renderDescriptor(translate, 'en', { key: 'missing', params: {}, labels: {} }, 'Saved {{detail}}'), 'Saved {{detail}}');
  for (const descriptor of [null, [], { params: {} }, { key: 3 }])
    assert.equal(renderDescriptor(translate, 'en', descriptor, 'raw'), 'raw');
  const cycle = { key: 'wrap', params: { detail: 'saved cause' }, labels: {} };
  cycle.labels.detail = cycle;
  assert.equal(renderDescriptor(translate, 'en', cycle, 'saved'), 'Error: saved cause');
  let deep = { key: 'wrap', params: { detail: 'end' } };
  for (let i = 0; i < 1000; i++) deep = { key: 'wrap', params: { detail: 'saved cause' }, labels: { detail: deep } };
  const bounded = renderDescriptor(translate, 'en', deep, 'saved');
  assert.ok(bounded.endsWith('saved cause') && bounded.length < 100, bounded);
  assert.equal(renderDescriptor(translate, 'en', { key: 'wrap', params: {}, labels: { detail: 'full' } }, 'saved'), 'saved',
    'a label cannot invent a parameter without an explicit canonical value');
});

test('program locale controls presentation only; explicit timezone does not change the input', () => {
  assert.equal(formatNumber('en', 1234.5), '1,234.5');
  assert.match(formatNumber('ru', 1234.5), /1\s234,5/);
  const input = '2026-12-04T12:00:00Z';
  assert.equal(formatDate('en', input, { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' }), 'December 4, 2026');
  assert.match(formatDate('ru', input, { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' }), /4 декабря 2026/);
  assert.equal(input, '2026-12-04T12:00:00Z');
});

test('first-run detector checks Windows UI and format cultures; unsupported/unavailable falls back to regional then English', () => {
  const detect = cultures => detectLanguage({ platform: 'win32', readWindowsCultures: () => cultures, regionalLocale: () => 'en-US' });
  assert.equal(detect(['en-US', 'ru-RU']), 'ru');
  assert.equal(detect(['ru-RU', 'en-US']), 'ru');
  assert.equal(detect(['de-DE', 'es-ES']), 'en');
  assert.equal(detect(['', '']), 'en');
  assert.equal(detectLanguage({ platform: 'win32', readWindowsCultures: () => { throw Error(); }, regionalLocale: () => 'ru-RU' }), 'ru');
  assert.equal(detectLanguage({ platform: 'linux', regionalLocale: () => { throw Error(); } }), 'en');
  assert.equal(detectLanguage({ platform: 'linux', readWindowsCultures: () => { throw Error('must not call'); }, regionalLocale: () => 'en-GB' }), 'en');
});

test('prepare writes the chosen language once; updates, old settings and README remain unchanged', t => {
  const root = scratch(t), home = join(root, 'Editor');
  let detections = 0;
  const detect = () => { detections++; return 'en'; };
  assert.equal(prepareHome(home, { detect }).created, true);
  assert.equal(detections, 1);
  assert.equal(readLanguage(home), 'en');
  const file = join(home, 'config', 'settings.json'), readme = join(home, 'README.md');
  const initial = readFileSync(file), initialReadme = readFileSync(readme);
  assert.match(initialReadme.toString(), /editor data/);
  assert.equal(prepareHome(home, { language: 'ru', detect }).created, false);
  assert.equal(detections, 1);
  assert.deepEqual(readFileSync(file), initial);
  assert.deepEqual(readFileSync(readme), initialReadme);
  writeFileSync(file, '{"schema":1,"custom":"keep"}');
  assert.equal(readLanguage(home), 'ru');
  prepareHome(home, { language: 'en', detect });
  assert.equal(readFileSync(file, 'utf8'), '{"schema":1,"custom":"keep"}');
  for (const body of ['invalid', '{"schema":1,"language":"es"}', '{"schema":2,"language":"en"}']) {
    writeFileSync(file, body);
    assert.equal(readLanguage(home), 'ru');
    assert.equal(readFileSync(file, 'utf8'), body);
  }
  const explicit = join(root, 'explicit');
  prepareHome(explicit, { language: 'ru', detect: () => { throw Error('must not detect'); } });
  assert.equal(readLanguage(explicit), 'ru');
  const invalid = join(root, 'invalid');
  assert.throws(() => prepareHome(invalid, { language: 'es' }), { code: 'invalid' });
  assert.equal(existsSync(invalid), false);
});

test('Telegram language projection touches only the derived file of a recognized component', t => {
  const root = scratch(t), connector = join(root, 'Telegram');
  assert.equal(writeConnectorLanguage(connector, 'en'), false);
  assert.equal(existsSync(connector), false);
  mkdirSync(join(connector, 'app'), { recursive: true });
  writeFileSync(join(connector, 'app', 'component.json'), '{"protocol":1}');
  writeFileSync(join(connector, 'session-sentinel'), 'must remain unchanged');
  assert.equal(writeConnectorLanguage(connector, 'en'), true);
  assert.deepEqual(JSON.parse(readFileSync(join(connector, 'language.json'), 'utf8')), { language: 'en' });
  assert.equal(writeConnectorLanguage(connector, 'ru'), true);
  assert.equal(readFileSync(join(connector, 'session-sentinel'), 'utf8'), 'must remain unchanged');
  rmSync(join(connector, 'language.json'));
  mkdirSync(join(connector, 'language.json'));
  assert.equal(writeConnectorLanguage(connector, 'en'), false);
  assert.equal(readFileSync(join(connector, 'session-sentinel'), 'utf8'), 'must remain unchanged');
});

test('prepare reports a preserved language when completing an interrupted bootstrap', t => {
  const root = scratch(t), home = join(root, 'Editor');
  prepareHome(home, { language: 'ru' });
  rmSync(join(home, 'storage.json'));
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../../src/editor/launch.mjs', import.meta.url)), '--home', home, '--prepare', '--language', 'en'],
    { encoding: 'utf8', windowsHide: true, env: process.env });
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.created, true);
  assert.equal(value.language, 'ru');
  assert.equal(value.languagePreserved, true);
});
