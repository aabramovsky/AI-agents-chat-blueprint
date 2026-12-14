import { t, catalogs } from './node.mjs';
import { normalizeLanguage } from './runtime.mjs';

const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

/** Only the bundled static template uses these attributes. Translations never become markup. */
export function localizeHtml(source, locale) {
  locale = normalizeLanguage(locale);
  return source.replace(/(<html\b[^>]*\blang=")[^"]*(")/i, `$1${locale}$2`)
    .replace(/<([a-z][a-z0-9-]*)\b([^>]*\bdata-i18n="([A-Za-z0-9._-]+)"[^>]*)>([^<]*)<\/\1>/gi,
      (_match, tag, attributes, key, original) => {
        const known = Object.hasOwn(catalogs[locale], key) || Object.hasOwn(catalogs.en, key);
        return `<${tag}${attributes}>${known ? escape(t(locale, key)) : original}</${tag}>`;
      })
    .replace(/<[a-z][a-z0-9-]*\b[^>]*>/gi, tag => {
      for (const attribute of ['title', 'aria-label', 'placeholder']) {
        const marker = new RegExp(`\\bdata-i18n-${attribute}="([A-Za-z0-9._-]+)"`).exec(tag);
        if (!marker) continue;
        const target = new RegExp(`(?<![\\w-])${attribute}="[^"]*"`);
        const replacement = `${attribute}="${escape(t(locale, marker[1]))}"`;
        tag = target.test(tag) ? tag.replace(target, () => replacement) : tag.replace(/>$/, () => ` ${replacement}>`);
      }
      return tag;
    });
}
