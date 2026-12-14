// The examples the program's runtime shares with the standalone Telegram login window, which has its own
// Python copy of the substitution and of the first-run language rule (test/telegram-control/py/test_texts.py).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTranslator } from '../../src/i18n/runtime.mjs';
import { detectLanguage } from '../../src/i18n/language.mjs';

const vectors = JSON.parse(readFileSync(new URL('./fixtures/shared-vectors.json', import.meta.url), 'utf8'));

test('shared examples: one-pass {{name}} substitution of text and numbers; anything else leaves the key', () => {
  for (const { template, params, expected } of vectors.interpolation) {
    const t = createTranslator({ ru: { k: template }, en: {} });
    assert.equal(t('ru', 'k', params), expected ?? 'k', template);
  }
});

test('shared examples: the language, then English, then the key', () => {
  for (const { catalogs, language, params, expected } of vectors.fallback)
    assert.equal(createTranslator(catalogs)(language, 'k', params), expected, JSON.stringify({ catalogs, language }));
});

test('shared examples: Russian when either Windows language is Russian; the regional locale only when they are unreadable', () => {
  for (const { cultures, regional, expected } of vectors.culture) {
    const language = detectLanguage({
      platform: 'win32',
      readWindowsCultures: () => { if (cultures === null) throw new Error('unavailable'); return cultures; },
      regionalLocale: () => { if (regional == null) throw new Error('unavailable'); return regional; },
    });
    assert.equal(language, expected, JSON.stringify({ cultures, regional }));
  }
});
