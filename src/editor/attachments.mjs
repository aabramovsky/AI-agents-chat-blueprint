import { randomUUID, randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { open, writeFile } from 'node:fs/promises';
import { readFileSync, statSync, mkdirSync, writeFileSync, lstatSync, openSync, readSync, fstatSync, closeSync } from 'node:fs';
import path from 'node:path';
import { EditorError } from './storage.mjs';
import { imageInfo, previewableImage } from './image-info.mjs';
import { PATH_BUDGET, chatTail } from './layout.mjs';

export const COPY_LIMIT = 20 * 1024 * 1024;
export const IMAGE_LIMIT = 4 * 1024 * 1024;
export const IMAGE_TOTAL_LIMIT = 12 * 1024 * 1024;
export const ATTACHMENT_LIMIT = 10;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail = (code, message) => { throw new EditorError(code, message); };

export function safeName(value) {
  let name = String(value || 'file').split(/[\\/]/).at(-1).replace(/[<>:"|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '_').replace(/[. ]+$/g, '').slice(0, 255);
  if (!name || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `file-${name || 'attachment'}`;
  return name;
}

// Only raster formats go to the image renderer/model. HTML/SVG and arbitrary MIME labels are files.
export function imageMime(bytes) {
  return imageInfo(bytes)?.mime ?? null;
}

export class AttachmentStore {
  constructor(chatDir, agentId = null, { paths, chatId, generation = null, guard, ensureDirectory } = {}) {
    if (!paths?.files || !paths?.records || !chatId) fail('invalid', 'Нужны каталоги вложений и идентификатор чата.');
    this.chatDir = path.resolve(chatDir); this.chatId = chatId;
    this.root = paths.files; this.records = paths.records;
    this.agentId = agentId; this.generation = generation;
    this.guardRoot = guard ?? (() => {
      let descriptor;
      try { descriptor = JSON.parse(readFileSync(path.join(this.chatDir, 'chat.json'), 'utf8')); }
      catch { fail('storage-unavailable', 'Папка чата недоступна.'); }
      if (descriptor.id !== this.chatId) fail('storage-unavailable', 'Папка относится к другому чату.');
    });
    this.ensureDirectory = ensureDirectory;
    this.checkPath(this.root); this.checkPath(this.records);
  }

  checkPath(file) {
    const relative = path.relative(this.chatDir, path.resolve(file));
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      fail('invalid', 'Путь вложения выходит за папку чата.');
    let current = this.chatDir;
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      try { if (lstatSync(current).isSymbolicLink()) fail('conflict', 'Путь вложения заменён ссылкой.'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    // Layout reserves this tail through both chat and project retirement.
    if (process.platform === 'win32' && (file.length > PATH_BUDGET || relative.length + 1 > chatTail()))
      fail('invalid', 'Путь вложения слишком длинный. Выберите более короткую папку данных.');
    return file;
  }

  ensure(dir) {
    this.guardRoot(); this.checkPath(dir);
    const segments = path.relative(this.chatDir, dir).split(path.sep);
    if (this.ensureDirectory) return this.ensureDirectory(...segments);
    let current = this.chatDir;
    for (const part of segments) {
      current = path.join(current, part);
      try { mkdirSync(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (!lstatSync(current).isDirectory()) fail('conflict', 'Каталог вложений повреждён.');
    }
  }

  signingKey(create = false) {
    this.guardRoot();
    if (create) this.ensure(this.records);
    const file = path.join(this.records, '.key');
    this.checkPath(file);
    if (create) {
      try { writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const key = readFileSync(file);
    if (key.length !== 32) fail('conflict', 'Ключ записей вложений повреждён.');
    return key;
  }

  sign(data, create = false) { return createHmac('sha256', this.signingKey(create)).update(JSON.stringify(data)).digest('hex'); }

  copyName(id, name) {
    const available = process.platform === 'win32'
      ? Math.min(PATH_BUDGET - this.root.length, chatTail() - (this.root.length - this.chatDir.length)) - 1 - id.length - 2
      : 160;
    if (available < 1) fail('invalid', 'Путь вложения слишком длинный. Выберите более короткую папку данных.');
    // Unix filesystems usually cap one filename at 255 UTF-8 bytes, not characters.
    const byteBudget = 255 - Buffer.byteLength(`${id}--`, 'utf8');
    let short = '', bytes = 0;
    for (const letter of name) {
      const size = Buffer.byteLength(letter, 'utf8');
      if (short.length + letter.length > available || bytes + size > byteBudget) break;
      short += letter; bytes += size;
    }
    short = short.replace(/[. ]+$/g, '') || 'f';
    return `${id}--${short}`;
  }

  async add({ path: source = null, name = null, bytes = null } = {}) {
    this.guardRoot();
    let size, data = bytes;
    if (source !== null) {
      if (typeof source !== 'string' || !path.isAbsolute(source) || /[\x00-\x1f]/.test(source) || /^\\\\[.?]\\/.test(source))
        fail('invalid', 'Нужен полный путь к обычному файлу');
      const handle = await open(source, 'r');
      try {
        const info = await handle.stat();
        if (!info.isFile()) fail('invalid', 'Можно прикрепить файл; папки пока не поддерживаются');
        size = info.size; name ??= path.basename(source);
        if (size <= COPY_LIMIT) {
          // Bounded read even if another program grows the file after stat().
          const buffer = Buffer.alloc(size + 1);
          let count = 0;
          while (count < buffer.length) { const { bytesRead } = await handle.read(buffer, count, buffer.length - count, count); if (!bytesRead) break; count += bytesRead; }
          if (count > size) fail('conflict', 'Файл изменяется. Прикрепите его после завершения записи');
          data = buffer.subarray(0, count); size = count;
        }
      } finally { await handle.close(); }
    } else {
      if (!Buffer.isBuffer(data)) fail('invalid', 'Нет содержимого файла');
      size = data.length;
      if (size > COPY_LIMIT) fail('too-large', 'Файл больше 20 МБ. Перетащите его из Проводника в окно приложения, чтобы передать путь');
    }
    const id = randomUUID();
    const filename = safeName(name);
    const mime = data ? imageMime(data) : null;
    const dimensionsOK = data && previewableImage(data);
    const mode = data ? mime && size <= IMAGE_LIMIT && dimensionsOK ? 'image' : 'copy' : 'reference';
    const file = data ? this.checkPath(path.join(this.root, this.copyName(id, filename))) : path.resolve(source);
    const recordFile = this.checkPath(path.join(this.records, `${id}.json`));
    if (data) { this.ensure(this.root); this.guardRoot(); await writeFile(file, data, { flag: 'wx' }); }
    this.guardRoot();
    const attachment = { schema: 1, id, chatId: this.chatId, agentId: this.agentId, generation: this.generation,
      name: filename, size, path: data ? path.relative(this.chatDir, file).split(path.sep).join('/') : file, mode, mime,
      sha256: data ? createHash('sha256').update(data).digest('hex') : null, createdAt: new Date().toISOString() };
    const record = { attachment, signature: this.sign(attachment, true) };
    this.guardRoot();
    await writeFile(recordFile, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    return { ...attachment, path: file };
  }

  get(id) {
    if (typeof id !== 'string' || !ID.test(id)) fail('invalid', 'Неверный идентификатор вложения');
    this.guardRoot();
    let attachment;
    try {
      const record = JSON.parse(readFileSync(this.checkPath(path.join(this.records, `${id}.json`)), 'utf8'));
      const expected = Buffer.from(this.sign(record.attachment), 'hex');
      const signature = typeof record.signature === 'string' && /^[a-f0-9]{64}$/.test(record.signature) ? Buffer.from(record.signature, 'hex') : Buffer.alloc(0);
      if (expected.length !== signature.length || !timingSafeEqual(expected, signature)) fail('conflict', 'Запись вложения изменилась. Прикрепите файл заново');
      attachment = record.attachment;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fail('not-found', 'Вложение не найдено в этом чате');
    }
    if (attachment.schema !== 1 || attachment.id !== id || attachment.chatId !== this.chatId || !['copy', 'image', 'reference'].includes(attachment.mode)) fail('invalid', 'Повреждена запись вложения');
    if (this.agentId !== null && (attachment.agentId !== this.agentId || this.generation !== null && attachment.generation !== this.generation))
      fail('invalid', 'Вложение принадлежит другому участнику. Прикрепите файл в нужной вкладке');
    if (attachment.mode === 'reference') {
      if (!path.isAbsolute(attachment.path)) fail('invalid', 'Повреждён внешний путь вложения');
      return attachment;
    }
    if (typeof attachment.path !== 'string' || path.isAbsolute(attachment.path) || attachment.path.split(/[\\/]/).includes('..')) fail('invalid', 'Повреждён путь вложения');
    const file = this.checkPath(path.resolve(this.chatDir, attachment.path));
    if (path.dirname(file) !== this.root || !path.basename(file).startsWith(`${id}--`)) fail('invalid', 'Повреждён путь вложения');
    return { ...attachment, path: file };
  }

  readCopy(attachment) {
    this.guardRoot(); this.checkPath(attachment.path);
    const file = attachment.path;
    if (lstatSync(file).isSymbolicLink() || lstatSync(path.dirname(file)).isSymbolicLink()) fail('conflict', 'Копия вложения заменена ссылкой');
    const fd = openSync(file, 'r');
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size !== attachment.size || info.size > COPY_LIMIT) fail('conflict', `Копия вложения изменилась: ${attachment.name}`);
      const buffer = Buffer.alloc(info.size + 1);
      let count = 0;
      while (count < buffer.length) { const n = readSync(fd, buffer, count, buffer.length - count, count); if (!n) break; count += n; }
      const bytes = buffer.subarray(0, count);
      if (bytes.length !== info.size || createHash('sha256').update(bytes).digest('hex') !== attachment.sha256)
        fail('conflict', `Копия вложения изменилась: ${attachment.name}`);
      return bytes;
    } finally { closeSync(fd); }
  }

  resolve(ids = []) {
    if (!Array.isArray(ids) || ids.length > ATTACHMENT_LIMIT || new Set(ids).size !== ids.length) fail('invalid', 'Прикрепите не больше 10 разных файлов');
    const attachments = ids.map(id => this.get(id));
    let imagesSize = 0;
    for (const attachment of attachments) {
      let info;
      try { info = statSync(attachment.path); } catch { fail('not-found', `Файл недоступен: ${attachment.name}. Прикрепите его заново`); }
      if (!info.isFile()) fail('invalid', `Это не файл: ${attachment.name}`);
      if (attachment.mode !== 'reference') this.readCopy(attachment);
      if (attachment.mode === 'image') imagesSize += info.size;
    }
    if (imagesSize > IMAGE_TOTAL_LIMIT) fail('too-large', 'Изображения в одном сообщении должны занимать не больше 12 МБ');
    return attachments;
  }

  preview(id) {
    const attachment = this.get(id);
    if (attachment.mode !== 'image') fail('invalid', 'Предпросмотр доступен только для небольших изображений');
    if (attachment.size > IMAGE_LIMIT) fail('invalid', 'Изображение слишком большое');
    const bytes = this.readCopy(attachment);
    const mime = previewableImage(bytes)?.mime;
    if (!mime) fail('invalid', 'Формат изображения изменился');
    return { bytes, mime };
  }
}
