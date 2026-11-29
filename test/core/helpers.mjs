// Shared helpers for core tests: scratch directories and tiny builders.
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMessage, localTimestamp } from '../../src/core/format.mjs';
import { makeId } from '../../src/core/ids.mjs';

const base = process.env.ACHAT_TEST_TMP || os.tmpdir();

export function scratch(label = 'achat') {
  mkdirSync(base, { recursive: true });
  // The space and the Cyrillic letters are deliberate: installation paths may contain both.
  return mkdtempSync(path.join(base, `${label} тест `));
}

export function cleanup(dir) {
  if (process.env.ACHAT_TEST_KEEP) return;
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
}

let clock = Date.UTC(2026, 10, 28, 12, 0, 0);
/** A message ready for Store.publish; time advances by one second per call. */
export function message({ from = 'alice', to = ['bob'], thread = 'general', type = 'note', needsReply = false,
  body = 'text', slug = 'm', ...rest } = {}, existingIds = []) {
  clock += 1000;
  const now = new Date(clock);
  const fields = { createdAt: localTimestamp(now), from, to, thread, type, needsReply, ...rest };
  const id = makeId({ from, slug, now, existingIds });
  return { id, fields, bytes: buildMessage(fields, body), author: from };
}
