import { randomUUID, createHash } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PATH_BUDGET, editorError } from './layout.mjs';
import { t } from '../i18n/node.mjs';

// Indentation keeps even a model-generated image, raw HTML or a code fence
// literal when the exported Markdown is opened in a different application.
const literal = text => String(text ?? '').replace(/\r\n?|\n/g, '\n    ');
function* markdown(view, events) {
  const label = (key, values) => t(view.language, key, values);
  const h = view.header;
  yield '# ' + label('ui.turn.title', { n: h.number }) + '\n\n    ' + literal(view.name) +
    ' · ' + literal(h.model) + ' · ' + h.finished + '\n\n';
  if (h.incomplete) yield label('ui.turn.incomplete') + '\n\n';
  if (view.unknown.length) yield label('ui.turn.excluded') + '\n\n';
  for (const e of events) {
    const author = e.type === 'text' ? view.name : label('ui.turn.' +
      (e.type === 'input' ? ['system', 'chat', 'owner'].includes(e.source) ? e.source : 'input' : e.type));
    yield '---\n\n    ' + literal(author) + ' · ' + literal(e.at) + '\n';
    if (e.name) yield '    ' + literal(e.name) + ' ' + literal(e.status) + '\n';
    if (e.link) yield '    ' + label('ui.turn.' + e.link) + '\n';
    yield '    ' + literal(e.text) + '\n';
    for (const file of e.attachments ?? []) yield '    ' + label('ui.turn.file') + ' · ' + literal(file.name) + '\n';
    yield '\n';
  }
}

function checkedDirectory(dir) {
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error();
  return [stat.dev, stat.ino].join('/');
}

export function exportTurn(view, events, verify) {
  const base = path.join(view.manager.storage.home, 'exports');
  const id = randomUUID();
  const temp = path.join(base, '.turn-' + id);
  const dest = path.join(base, 'turn-' + view.number + '-' + id);
  const file = path.join(temp, 'dialogue.md'), result = path.join(dest, 'dialogue.md');
  let parent, folder, created = false, published = false;
  try {
    if (process.platform === 'win32' && result.length > PATH_BUDGET) throw Error();
    try { mkdirSync(base); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    parent = checkedDirectory(base);
    mkdirSync(temp);
    folder = checkedDirectory(temp);
    const fd = openSync(file, 'wx+', 0o600);
    created = true;
    try {
      const sent = createHash('sha256'), actual = createHash('sha256');
      for (const block of markdown(view, events)) {
        writeFileSync(fd, block, 'utf8');
        sent.update(block);
      }
      fsyncSync(fd);
      const bytes = Buffer.alloc(65536);
      let offset = 0, n;
      while ((n = readSync(fd, bytes, 0, bytes.length, offset))) {
        actual.update(bytes.subarray(0, n));
        offset += n;
      }
      if (actual.digest('hex') !== sent.digest('hex')) throw Error();
    } finally { closeSync(fd); }
    verify();
    if (checkedDirectory(base) !== parent || checkedDirectory(temp) !== folder || lstatSync(file).isSymbolicLink() ||
        lstatSync(dest, { throwIfNoEntry: false })) throw Error();
    renameSync(temp, dest);
    published = true;
    return { path: result };
  } catch (error) {
    if (error.i18n) throw error;
    throw editorError('conflict', 'errors.turn.export');
  } finally {
    if (!published && folder) {
      try {
        if (checkedDirectory(base) === parent && checkedDirectory(temp) === folder) {
          if (created) unlinkSync(file);
          rmdirSync(temp);
        }
      } catch { /* Never follow a replaced directory to remove an unfinished export. */ }
    }
  }
}
