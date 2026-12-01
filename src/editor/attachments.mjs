import { randomUUID, randomBytes, createHash, createHmac } from 'node:crypto';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { readFileSync, statSync, mkdirSync, writeFileSync, lstatSync, openSync, readSync, fstatSync, closeSync } from 'node:fs';
import path from 'node:path';
import { EditorError } from './storage.mjs';
import { imageInfo, previewableImage } from './image-info.mjs';

export const COPY_LIMIT = 20 * 1024 * 1024;
export const IMAGE_LIMIT = 4 * 1024 * 1024;
export const IMAGE_TOTAL_LIMIT = 12 * 1024 * 1024;
export const ATTACHMENT_LIMIT = 10;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail = (code, message) => { throw new EditorError(code, message); };

export function safeName(value) {
  let name = String(value || 'file').split(/[\\/]/).at(-1).replace(/[<>:"|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '_').replace(/[. ]+$/g, '').slice(0, 160);
  if (!name || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `file-${name || 'attachment'}`;
  return name;
}

// Only raster formats go to the image renderer/model. HTML/SVG and arbitrary MIME labels are files.
export function imageMime(bytes) {
  return imageInfo(bytes)?.mime ?? null;
}

export class AttachmentStore {
  constructor(chatDir, agentId = null) {
    this.root = path.join(chatDir, 'attachments');
    this.records = path.join(chatDir, 'attachment-records');
    this.agentId = agentId;
  }

  signingKey() {
    mkdirSync(this.records, { recursive: true });
    const file = path.join(this.records, '.key');
    try { writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    return readFileSync(file);
  }

  sign(data) { return createHmac('sha256', this.signingKey()).update(JSON.stringify(data)).digest('hex'); }

  async add({ path: source = null, name = null, bytes = null } = {}) {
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
    const scope = createHash('sha256').update(this.agentId ?? 'unassigned').digest('hex').slice(0, 24);
    const folder = path.join(this.root, scope, id);
    const filename = safeName(name);
    await mkdir(folder, { recursive: true });
    const mime = data ? imageMime(data) : null;
    const dimensionsOK = data && previewableImage(data);
    const mode = data ? mime && size <= IMAGE_LIMIT && dimensionsOK ? 'image' : 'copy' : 'reference';
    const file = data ? path.join(folder, filename.toLowerCase() === 'attachment.json' ? 'file-attachment.json' : filename) : path.resolve(source);
    if (data) await writeFile(file, data, { flag: 'wx' });
    const attachment = { id, agentId: this.agentId, name: filename, size, path: file, mode, mime,
      sha256: data ? createHash('sha256').update(data).digest('hex') : null, createdAt: new Date().toISOString() };
    const record = { attachment, signature: this.sign(attachment) };
    await writeFile(path.join(this.records, `${id}.json`), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    return attachment;
  }

  get(id) {
    if (typeof id !== 'string' || !ID.test(id)) fail('invalid', 'Неверный идентификатор вложения');
    let attachment;
    try {
      const record = JSON.parse(readFileSync(path.join(this.records, `${id}.json`), 'utf8'));
      if (record.signature !== this.sign(record.attachment)) fail('conflict', 'Запись вложения изменилась. Прикрепите файл заново');
      attachment = record.attachment;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Old records are used only for bounded historical previews, never as new owner input.
      try { attachment = { ...JSON.parse(readFileSync(path.join(this.root, id, 'attachment.json'), 'utf8')), legacy: true }; }
      catch { fail('not-found', 'Вложение не найдено в этом чате'); }
    }
    if (attachment.id !== id) fail('invalid', 'Повреждена запись вложения');
    if (!attachment.legacy && this.agentId !== null && attachment.agentId !== this.agentId) fail('invalid', 'Вложение принадлежит другому участнику. Прикрепите файл в нужной вкладке');
    const scope = createHash('sha256').update(attachment.agentId ?? 'unassigned').digest('hex').slice(0, 24);
    const folder = attachment.legacy ? path.join(this.root, id) : path.join(this.root, scope, id);
    if (attachment.mode !== 'reference' && path.dirname(attachment.path) !== folder) fail('invalid', 'Повреждён путь вложения');
    return attachment;
  }

  readCopy(attachment) {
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
      if (bytes.length !== info.size || (!attachment.legacy && createHash('sha256').update(bytes).digest('hex') !== attachment.sha256))
        fail('conflict', `Копия вложения изменилась: ${attachment.name}`);
      return bytes;
    } finally { closeSync(fd); }
  }

  resolve(ids = []) {
    if (!Array.isArray(ids) || ids.length > ATTACHMENT_LIMIT || new Set(ids).size !== ids.length) fail('invalid', 'Прикрепите не больше 10 разных файлов');
    const attachments = ids.map(id => this.get(id));
    let imagesSize = 0;
    for (const attachment of attachments) {
      if (attachment.legacy) fail('conflict', 'Это вложение из прежней версии. Для новой отправки прикрепите файл заново');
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
