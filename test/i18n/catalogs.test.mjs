// The shared RU/EN catalogs against the code that names their keys: same keys, same placeholders, the plural
// forms of each language, no missing and no orphaned entries, and no Russian left in the migrated human texts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogs, t } from '../../src/i18n/node.mjs';
import { NATIVE_KEYS } from '../../src/editor/native/desktop.mjs';
import { permissionOptions } from '../../src/editor/permissions.mjs';
import { appearanceProblem, COLOR_PRESETS } from '../../src/editor/ui/appearance.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = file => readFileSync(join(root, file), 'utf8');
const russian = /[А-Яа-яЁё]/;
const PLURAL_FORMS = { ru: ['few', 'many', 'one', 'other'], en: ['one', 'other'] };

function sourceFiles(dir) {
  return readdirSync(join(root, dir)).flatMap(name => {
    const path = join(dir, name);
    if (statSync(join(root, path)).isDirectory()) return name === 'locales' || name === 'vendor' ? [] : sourceFiles(path);
    return /\.(mjs|js|cs|html)$/.test(name) ? [path.replaceAll('\\', '/')] : [];
  });
}
// Exactly what the runtime substitutes; anything else that looks like a placeholder would be shown as is.
const PLACEHOLDER = /\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g;
const placeholders = text => [...text.matchAll(PLACEHOLDER)].map(m => m[1]);
const texts = entry => typeof entry === 'string' ? [entry] : Object.values(entry.forms);
const paramsOf = entry => [...new Set(texts(entry).flatMap(placeholders))].sort();

test('both catalogs have the same keys, placeholders and plural variable; plural forms follow each language', () => {
  assert.deepEqual(Object.keys(catalogs.en).sort(), Object.keys(catalogs.ru).sort());
  for (const locale of ['ru', 'en']) {
    const keys = Object.keys(catalogs[locale]);
    assert.deepEqual(keys, [...keys].sort(), `${locale}: keys are kept sorted`);
  }
  for (const [key, ru] of Object.entries(catalogs.ru)) {
    const en = catalogs.en[key];
    assert.equal(typeof ru, typeof en, `${key}: the same kind of entry`);
    for (const [locale, entry] of [['ru', ru], ['en', en]]) {
      if (typeof entry === 'string') { assert.ok(entry.trim(), `${locale} ${key}: not empty`); continue; }
      assert.deepEqual(Object.keys(entry).sort(), ['forms', 'plural'], `${locale} ${key}: a plural entry`);
      assert.deepEqual(Object.keys(entry.forms).sort(), PLURAL_FORMS[locale], `${locale} ${key}: plural forms`);
      assert.ok(Object.values(entry.forms).every(form => typeof form === 'string' && form.trim()), `${locale} ${key}: every form is text`);
    }
    if (typeof ru !== 'string') assert.equal(ru.plural, en.plural, `${key}: the same plural variable`);
    assert.deepEqual(paramsOf(en), paramsOf(ru), `${key}: the same placeholders`);
    assert.ok(!russian.test(texts(en).join('')), `en ${key}: no Russian text`);
    for (const text of [...texts(ru), ...texts(en)]) {
      assert.ok(!/\{\{|\}\}/.test(text.replace(PLACEHOLDER, '')), `${key}: a malformed placeholder in ${JSON.stringify(text)}`);
      // Command syntax of bot replies names its arguments in angle brackets; anything else that looks like a tag is markup.
      assert.ok(!/<\/?[A-Za-z][^>]*>/.test(text.replace(/<(?:provider|model)>/g, '')), `${key}: catalogs hold text, not markup`);
    }
  }
});

test('every key named in the program exists, and no catalog entry is orphaned', () => {
  const files = [...sourceFiles('src/editor'), ...sourceFiles('src/i18n'), ...sourceFiles('src/cli')];
  const named = new Map();
  for (const file of files)
    for (const match of read(file).matchAll(/(["'`])((?:ui|native|launcher|permissions|errors|notices|bot|service|settings|server)\.[A-Za-z0-9_.]*[A-Za-z0-9_])\1/g)) {
      if (/\.(mjs|js|json|cs|html|css|md|ps1|py|exe|dll|ico|png)$/.test(match[2])) continue;
      // OpenCode's initial SSE event is a wire constant, never a catalog key.
      if (file === 'src/editor/providers/opencode-session.mjs' && match[2] === 'server.connected') continue;
      if (!named.has(match[2])) named.set(match[2], file);
    }
  const missing = [...named].filter(([key]) => !Object.hasOwn(catalogs.ru, key)).map(([key, file]) => `${key} (${file})`);
  assert.deepEqual(missing, [], 'keys named in the code but absent from the catalogs');
  const orphaned = Object.keys(catalogs.ru).filter(key => !named.has(key));
  assert.deepEqual(orphaned, [], 'catalog entries no code names');
});

test('the native window receives exactly the labels and error codes it uses', () => {
  const shell = read('src/editor/native/EditorWindow.cs');
  assert.ok(!russian.test(shell), 'no built-in Russian in the shell');
  const used = new Set([...shell.matchAll(/UiTexts\.(?:Get|FileName)\("([^"]+)"/g)].map(m => m[1]));
  const errors = new Map([...shell.matchAll(/new NativeError\("([^"]+)", "([^"]+)"\)/g)].map(m => [m[1], m[2]]));
  for (const key of errors.values()) used.add(key);
  assert.deepEqual([...used].sort(), [...NATIVE_KEYS].sort());
  assert.ok(NATIVE_KEYS.every(key => key.startsWith('native.') && Object.hasOwn(catalogs.ru, key)));
  // The page translates a native failure by its code; the message from the shell is only a fallback.
  const bridge = read('src/editor/ui/desktop.js');
  const mapped = new Map([...bridge.matchAll(/case "([^"]+)": return t\("([^"]+)"\)/g)].map(m => [m[1], m[2]]));
  assert.deepEqual([...mapped].sort(), [...errors].sort());
});

test('canonical Russian kept for storage and other machines equals the Russian catalog text', () => {
  for (const provider of ['claude', 'codex', 'fake'])
    for (const option of permissionOptions(provider))
      assert.equal(t('ru', option.labelKey), option.label, `${provider} ${option.value}`);
  for (const value of [null, { colour: 1 }, { fontSize: 99 }, { backgroundColor: 'red' }, { fontFamily: '' }]) {
    const problem = appearanceProblem(value);
    assert.ok(problem?.i18n, JSON.stringify(value));
    assert.equal(t('ru', problem.i18n.key, problem.i18n.params), problem.message, JSON.stringify(value));
  }
  assert.ok(COLOR_PRESETS.every(preset => !Object.hasOwn(preset, 'name') && Object.hasOwn(catalogs.ru, preset.nameKey)));
});

/**
 * Lines with Russian that no marker explains. A marker names a text that deliberately stays as it is (what the model
 * reads, the name of a data entity, a protocol constant): `i18n-exempt` on the line or the line above, or a block
 * between `i18n-exempt-begin` and `i18n-exempt-end`.
 */
function unexplainedRussian(file) {
  const lines = read(file).split('\n');
  let block = false;
  return lines.flatMap((line, index) => {
    if (/i18n-exempt-begin/.test(line)) block = true;
    const explained = block || /i18n-exempt/.test(line) || /i18n-exempt(?!-end)/.test(lines[index - 1] || '');
    if (/i18n-exempt-end/.test(line)) block = false;
    return russian.test(line) && !explained ? [`${file}:${index + 1}`] : [];
  });
}

const MIGRATED_SERVER = ['src/editor/layout.mjs', 'src/editor/manager.mjs', 'src/editor/storage.mjs', 'src/editor/storage-health.mjs',
  'src/editor/session-binding.mjs', 'src/editor/server.mjs', 'src/editor/attachments.mjs', 'src/editor/links.mjs', 'src/editor/agent-folders.mjs',
  'src/editor/commands.mjs', 'src/editor/telegram/bridge.mjs', 'src/editor/telegram/bot-api.mjs', 'src/editor/telegram/stream.mjs',
  'src/editor/telegram/service.mjs', 'src/editor/telegram/store.mjs', 'src/editor/telegram/secret.mjs', 'src/editor/telegram/personal.mjs',
  'src/editor/telegram/connector-client.mjs', 'src/editor/telegram/provisioner.mjs', 'src/editor/machines/service.mjs',
  'src/editor/machines/registry.mjs', 'src/editor/machines/records.mjs', 'src/editor/machines/telegram-transport.mjs',
  'src/editor/providers/contract.mjs', 'src/editor/providers/claude.mjs', 'src/editor/providers/codex.mjs', 'src/editor/speech/recognizer.mjs'];

test('migrated window sources hold no Russian outside the catalogs; static markup defaults match Russian', () => {
  for (const file of ['src/editor/ui/app.js', 'src/editor/ui/desktop.js', 'src/editor/ui/attachments.js', 'src/editor/ui/i18n.js',
    'src/editor/ui/links.js', 'src/editor/ui/sidebar.js', 'src/editor/ui/questions.js', 'src/editor/ui/composer-resize.js', 'src/editor/ui/tool-rail.js',
    'src/editor/ui/limits.js', 'src/editor/ui/style.css', 'src/editor/native/desktop.mjs'])
    assert.deepEqual(unexplainedRussian(file), [], 'Russian outside the catalogs');
  // The server fills marked texts before sign-in; the Russian defaults are what a page without the server shows.
  let page = read('src/editor/ui/index.html');
  for (const [, attributes, key, text] of page.matchAll(/<\w+([^>]*?)\sdata-i18n="([^"]+)"[^>]*>([^<]*)</g))
    assert.equal(text, catalogs.ru[key], key);
  for (const [tag] of page.matchAll(/<\w+[^>]*>/g))
    for (const target of ['aria-label', 'title', 'placeholder']) {
      const key = tag.match(new RegExp(`data-i18n-${target}="([^"]+)"`))?.[1];
      if (key) assert.equal(tag.match(new RegExp(`\\s${target}="([^"]*)"`))?.[1], catalogs.ru[key], key);
    }
  page = page.replace(/(<\w+[^>]*?\sdata-i18n="[^"]+"[^>]*>)[^<]*</g, '$1<')
    .replace(/\s(aria-label|title|placeholder)="[^"]*"(?=[^>]*data-i18n-\1=)/g, '')
    .replace(/(data-i18n-(aria-label|title|placeholder)="[^"]+"[^>]*?)\s\2="[^"]*"/g, '$1')
    .replace('lang="ru" aria-pressed="false">Русский<', '');
  assert.deepEqual(page.split('\n').filter(line => russian.test(line)), [], 'Russian in unmarked markup');
});

test('migrated server sources keep Russian only in the catalogs and in marked texts for the model or for data', () => {
  assert.deepEqual(MIGRATED_SERVER.flatMap(unexplainedRussian), [], 'Russian outside the catalogs');
});
