// The window's side of the shared i18n runtime. One language per installation: the server puts it into
// <html lang> before sign-in, the state snapshot carries it afterwards. Texts come from the two local catalogs.
// The relative path resolves to /i18n/runtime.mjs in the window and to src/i18n/runtime.mjs under Node tests.
import { createTranslator, normalizeLanguage, formatNumber, formatDate, renderDescriptor } from "../../i18n/runtime.mjs";

const page = typeof document === "undefined" ? null : document;
let translate = null;
let language = normalizeLanguage(page?.documentElement.lang);

/** Both catalogs, once: a later switch needs no network and no reload. */
export async function loadCatalogs() {
  const [ru, en] = await Promise.all(["ru", "en"].map(async (locale) => {
    const response = await fetch(`/i18n/locales/${locale}.json`, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}: /i18n/locales/${locale}.json`);
    return response.json();
  }));
  useCatalogs({ ru, en });
}
export function useCatalogs(catalogs) {
  translate = createTranslator(catalogs);
}
export function currentLanguage() {
  return language;
}
/** Returns whether the language changed. Only a saved setting is passed here, never a guess. */
export function setLanguage(value) {
  const next = normalizeLanguage(value, language);
  const changed = next !== language;
  language = next;
  if (page) page.documentElement.lang = next;
  return changed;
}
/** Values from the state may be missing; a label then shows an empty place rather than the bare key. */
function values(params) {
  if (!params || typeof params !== "object") return {};
  return Object.fromEntries(Object.entries(params).map(([name, value]) =>
    [name, typeof value === "number" || typeof value === "string" ? value : value == null ? "" : String(value)]));
}
export function t(key, params, fallback) {
  return translate ? translate(language, key, values(params), fallback) : (fallback ?? key);
}
/**
 * A stored program text in the current language: its descriptor `{ key, params, labels? }`, else the stored text.
 * `labels` names parameters that are program texts themselves: a catalog key (a permission mode) or the descriptor
 * of an own cause; the stored canonical value is their fallback. Texts without a descriptor (model, user, provider)
 * are always shown as stored.
 */
export function tStored(descriptor, text) {
  return translate ? renderDescriptor(translate, language, descriptor, text) : text;
}
/** A phrase with DOM elements in named places: the translation decides their order, not the code. */
export function tNodes(key, nodes) {
  const marks = Object.fromEntries(Object.keys(nodes).map((name) => [name, `\u0000${name}\u0000`]));
  return t(key, marks)
    .split(/\u0000([A-Za-z][A-Za-z0-9_]*)\u0000/)
    .map((part, index) => (index % 2 ? nodes[part] : part))
    .filter((part) => part !== "");
}
export function formatDateTime(value, options = { dateStyle: "short", timeStyle: "short" }) {
  return formatDate(language, value, options);
}
export function formatCount(value, options) {
  return formatNumber(language, value, options);
}
const attributes = [
  ["data-i18n-title", "title"],
  ["data-i18n-aria-label", "aria-label"],
  ["data-i18n-placeholder", "placeholder"],
];
/** Static markup names its texts by key; the server fills them before sign-in, this keeps them current. */
export function localizeStatic(root = document) {
  for (const node of root.querySelectorAll("[data-i18n]")) node.textContent = t(node.getAttribute("data-i18n"));
  for (const [attribute, target] of attributes)
    for (const node of root.querySelectorAll(`[${attribute}]`)) node.setAttribute(target, t(node.getAttribute(attribute)));
  if (root === document) document.title = t("ui.app.title");
}
