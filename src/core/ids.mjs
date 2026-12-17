// Message identifiers and references (specification, section 3.3).
// The identifier of a message is its full file name. Abbreviations exist only in command arguments.
import { randomBytes } from 'node:crypto';

export const PARTICIPANT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const ATTACHMENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const ID_V3_RE = /^(\d{8})-(\d{6})_([a-z0-9][a-z0-9-]{0,31})_([a-z0-9][a-z0-9-]{0,47})_([0-9a-f]{12})\.md$/;
// Earlier chats: optional 8-hex suffix, looser author and slug.
const ID_LEGACY_RE = /^(\d{8})-(\d{6})_([^_/\\]+)_([^/\\]+?)(?:_([0-9a-f]{8}))?\.md$/;
const THREAD_START_RE = /^[\p{L}\p{Nd}]$/u;
const THREAD_CONTINUE_RE = /^[\p{L}\p{Nd}\p{M}-]$/u;
const INVISIBLE_RE = /\p{Default_Ignorable_Code_Point}/u;

export class RefError extends Error {
  constructor(message, kind, candidates = []) { super(message); this.kind = kind; this.candidates = candidates; }
}

export function parseId(name) {
  let m = ID_V3_RE.exec(name);
  if (m) return { date: m[1], time: m[2], from: m[3], slug: m[4], hex: m[5], legacy: false };
  m = ID_LEGACY_RE.exec(name);
  if (m) return { date: m[1], time: m[2], from: m[3], slug: m[4], hex: m[5] ?? null, legacy: true };
  return null;
}

export const isValidNewId = name => ID_V3_RE.test(name);
export const isReadableId = name => parseId(name) !== null;

export function slugify(text) {
  const slug = String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
    .replace(/-+$/, '');
  return SLUG_RE.test(slug) ? slug : 'message';
}

/** New identifier in UTC; never reuses a hex suffix already present in `existingIds`. */
export function makeId({ from, slug, now = new Date(), existingIds = [], suffix = null }) {
  if (!PARTICIPANT_RE.test(from)) throw new Error(`invalid participant id: ${from}`);
  if (!SLUG_RE.test(slug)) throw new Error(`invalid slug: ${slug}`);
  const taken = new Set();
  for (const id of existingIds) { const p = parseId(id); if (p?.hex) taken.add(p.hex); }
  const iso = now.toISOString(); // 2026-11-28T14:30:00.000Z
  const stamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  for (let attempt = 0; attempt < 50; attempt++) {
    const hex = !attempt && /^[0-9a-f]{12}$/.test(suffix) ? suffix : randomBytes(6).toString('hex');
    if (!taken.has(hex)) return `${stamp}_${from}_${slug}_${hex}.md`;
  }
  throw new Error('could not generate a free identifier suffix');
}

/**
 * Resolve a reference typed by a person or an agent into a full identifier.
 * Accepts the full name, the name without ".md", the hex suffix, or a prefix of it (6+ characters).
 */
export function resolveRef(ref, ids) {
  const value = String(ref ?? '').trim();
  if (!value) throw new RefError('empty reference', 'not-found');
  const list = Array.isArray(ids) ? ids : [...ids];
  if (list.includes(value)) return value;
  if (list.includes(`${value}.md`)) return `${value}.md`;
  if (/^[0-9a-f]{6,12}$/.test(value)) {
    const found = list.filter(id => { const p = parseId(id); return p?.hex && p.hex.startsWith(value); });
    if (found.length === 1) return found[0];
    if (found.length > 1) throw new RefError(`reference ${value} is ambiguous`, 'ambiguous', found);
  }
  throw new RefError(`message not found: ${value}`, 'not-found');
}

/** Stable, locale-independent spelling. Never rewrite stored message bytes. */
export function normalizeThread(thread) {
  return typeof thread === 'string' ? thread.normalize('NFKC').toLowerCase().normalize('NFKC') : thread;
}

/** Validate the input before and after canonicalization; return a diagnostic or null. */
export function threadProblem(thread) {
  if (typeof thread !== 'string' || !thread.length) return 'a nonempty topic is required';
  const code = char => `U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
  const invisible = thread.match(INVISIBLE_RE)?.[0];
  if (invisible) return `invisible character ${code(invisible)} is not allowed`;
  const canonical = normalizeThread(thread);
  if ([...canonical].length > 120) return 'topic exceeds 120 Unicode code points after normalization';
  for (const segment of canonical.split('/')) {
    if (!segment.length) return 'empty topic segment (U+002F separates nonempty segments)';
    let first = true;
    for (const char of segment) {
      if (!(first ? THREAD_START_RE : THREAD_CONTINUE_RE).test(char)) {
        return `invalid character ${code(char)}${first ? ' at the start of a segment' : ''}`;
      }
      first = false;
    }
  }
  return null;
}

export const isValidThread = thread => threadProblem(thread) === null;

/** Whole-segment prefix match: "square" covers "square/tests" but not "square2/tests". */
export function threadMatches(thread, prefix) {
  if (!prefix) return true;
  const value = normalizeThread(thread), query = normalizeThread(prefix);
  return typeof value === 'string' && typeof query === 'string'
    && (value === query || value.startsWith(`${query}/`));
}

export const attachmentDir = id => id.replace(/\.md$/, '');
