// Shared by the browser and Node. Catalogs are data; substituted values are never templates or HTML.
export const LANGUAGES = Object.freeze(['ru', 'en']);
export const normalizeLanguage = (value, fallback = 'ru') => LANGUAGES.includes(value) ? value : fallback;
const own = (object, key) => object != null && Object.hasOwn(object, key);

export function createTranslator(catalogs) {
  const plurals = new Map();
  function render(locale, entry, params) {
    let template = entry;
    if (entry && typeof entry === 'object' && typeof entry.plural === 'string') {
      const count = params[entry.plural];
      if (typeof count !== 'number' || !Number.isFinite(count)) return null;
      if (!plurals.has(locale)) plurals.set(locale, new Intl.PluralRules(locale));
      const category = plurals.get(locale).select(count);
      template = own(entry.forms, category) ? entry.forms[category] : entry.forms?.other;
    }
    if (typeof template !== 'string') return null;
    let complete = true;
    const result = template.replace(/\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g, (placeholder, name) => {
      const value = params[name];
      if (!own(params, name) || !['string', 'number'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value))) {
        complete = false;
        return placeholder;
      }
      return String(value);
    });
    return complete ? result : null;
  }
  return (language, key, params = {}, fallback) => {
    const locale = normalizeLanguage(language);
    const values = params && typeof params === 'object' ? params : {};
    for (const candidate of locale === 'en' ? ['en'] : [locale, 'en']) {
      if (!own(catalogs[candidate], key)) continue;
      const text = render(candidate, catalogs[candidate][key], values);
      if (text !== null) return text;
    }
    return typeof fallback === 'string' ? fallback : String(key);
  };
}

export const formatNumber = (locale, value, options) => new Intl.NumberFormat(normalizeLanguage(locale), options).format(value);
export const formatDate = (locale, value, options) => new Intl.DateTimeFormat(normalizeLanguage(locale), options).format(new Date(value));

/** Render explicit program descriptors. Literal parameters never become templates or translation keys. */
export function renderDescriptor(translate, language, descriptor, fallback) {
  const ancestors = new Set();
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  function visit(current, original, depth) {
    if (!record(current) || typeof current.key !== 'string' || depth >= 8 || ancestors.has(current)) return original;
    ancestors.add(current);
    try {
      const params = record(current.params) ? { ...current.params } : {};
      if (record(current.labels)) for (const [name, label] of Object.entries(current.labels)) {
        // Every nested label has an explicit canonical fallback in params; no new parameters are inferred.
        if (!own(params, name)) continue;
        params[name] = visit(typeof label === 'string' ? { key: label } : label, params[name], depth + 1);
      }
      return translate(language, current.key, params, original);
    } finally { ancestors.delete(current); }
  }
  return visit(descriptor, fallback, 0);
}
