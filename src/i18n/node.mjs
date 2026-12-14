import { readFileSync } from 'node:fs';
import { createTranslator, renderDescriptor } from './runtime.mjs';
export { readLanguage } from './language.mjs';
export { normalizeLanguage, formatNumber, formatDate } from './runtime.mjs';

export const catalogs = Object.fromEntries(['ru', 'en'].map(locale =>
  [locale, JSON.parse(readFileSync(new URL(`./locales/${locale}.json`, import.meta.url), 'utf8'))]));
export const t = createTranslator(catalogs);

/** A descriptor is explicit provenance. Never guess a key from human text or translate foreign data. */
export function renderMessage(locale, value, fallback) {
  const descriptor = value?.i18n ?? (value?.messageKey ? { key: value.messageKey, params: value.messageParams } : undefined);
  const original = fallback ?? value?.message ?? value?.text;
  return descriptor && typeof descriptor.key === 'string'
    ? renderDescriptor(t, locale, descriptor, original)
    : (original ?? (typeof value === 'string' ? value : ''));
}

/** Preserve provenance alongside canonical text when a failure outlives its API request. */
export function describeError(error) {
  const i18n = error?.i18n ?? (error?.messageKey ? { key: error.messageKey, params: error.messageParams } : undefined);
  return { text: String(error?.message ?? error), ...(i18n ? { i18n } : {}) };
}

/** Render named program fields and consume their internal descriptors in the copy, preserving the API shape. */
export function renderFields(locale, record, fields) {
  if (!record || typeof record !== 'object') return record;
  const result = { ...record };
  for (const field of fields) {
    const descriptor = record[`${field}I18n`];
    if (descriptor) result[field] = renderMessage(locale, { i18n: descriptor }, record[field]);
    delete result[`${field}I18n`];
  }
  return result;
}
