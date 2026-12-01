import { randomUUID } from 'node:crypto';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { EditorError } from './storage.mjs';

export const COPY_LIMIT = 20 * 1024 * 1024;
export const IMAGE_LIMIT = 4 * 1024 * 1024;
export const IMAGE_TOTAL_LIMIT = 12 * 1024 * 1024;
export const ATTACHMENT_LIMIT = 10;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail = (code, message) => { throw new EditorError(code, message); };

export function safeName(value) {
  let name = String(value || 'file').split(/[\\/]/).at(-1).replace(/[<>:"|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/g, '').slice(0, 160);
  if (!name || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `file-${name || 'attachment'}`;
  return name;
}

// Only raster formats go to the image renderer/model. HTML/SVG and arbitrary MIME labels are files.
export function imageMime(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 10 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export class AttachmentStore {
  constructor(chatDir) { this.root = path.join(chatDir, 'attachments'); }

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
    const id = randomUUID(), folder = path.join(this.root, id);
    const filename = safeName(name);
    await mkdir(folder, { recursive: true });
    const mime = data ? imageMime(data) : null;
    const dimensionsOK = mime !== 'image/png' || (data.readUInt32BE(16) <= 8000 && data.readUInt32BE(20) <= 8000);
    const mode = data ? mime && size <= IMAGE_LIMIT && dimensionsOK ? 'image' : 'copy' : 'reference';
    const file = data ? path.join(folder, filename.toLowerCase() === 'attachment.json' ? 'file-attachment.json' : filename) : path.resolve(source);
    if (data) await writeFile(file, data, { flag: 'wx' });
    const attachment = { id, name: filename, size, path: file, mode, mime, createdAt: new Date().toISOString() };
    await writeFile(path.join(folder, 'attachment.json'), JSON.stringify(attachment), { flag: 'wx' });
    return attachment;
  }

  get(id) {
    if (typeof id !== 'string' || !ID.test(id)) fail('invalid', 'Неверный идентификатор вложения');
    let attachment;
    try { attachment = JSON.parse(readFileSync(path.join(this.root, id, 'attachment.json'), 'utf8')); }
    catch { fail('not-found', 'Вложение не найдено в этом чате'); }
    if (attachment.id !== id) fail('invalid', 'Повреждена запись вложения');
    if (attachment.mode !== 'reference' && path.dirname(attachment.path) !== path.join(this.root, id)) fail('invalid', 'Повреждён путь вложения');
    return attachment;
  }

  resolve(ids = []) {
    if (!Array.isArray(ids) || ids.length > ATTACHMENT_LIMIT || new Set(ids).size !== ids.length) fail('invalid', 'Прикрепите не больше 10 разных файлов');
    const attachments = ids.map(id => this.get(id));
    let imagesSize = 0;
    for (const attachment of attachments) {
      let info;
      try { info = statSync(attachment.path); } catch { fail('not-found', `Файл недоступен: ${attachment.name}. Прикрепите его заново`); }
      if (!info.isFile()) fail('invalid', `Это не файл: ${attachment.name}`);
      if (attachment.mode !== 'reference' && info.size !== attachment.size) fail('conflict', `Копия вложения изменилась: ${attachment.name}`);
      if (attachment.mode === 'image') imagesSize += info.size;
    }
    if (imagesSize > IMAGE_TOTAL_LIMIT) fail('too-large', 'Изображения в одном сообщении должны занимать не больше 12 МБ');
    return attachments;
  }

  preview(id) {
    const [attachment] = this.resolve([id]);
    if (attachment.mode !== 'image') fail('invalid', 'Предпросмотр доступен только для небольших изображений');
    const bytes = readFileSync(attachment.path);
    const mime = imageMime(bytes);
    if (!mime) fail('invalid', 'Формат изображения изменился');
    return { bytes, mime };
  }
}
