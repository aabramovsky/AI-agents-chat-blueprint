import { releaseClipboardInDesktop } from './desktop.js';
let attachmentKey = '';
export function setAttachmentKey(key) { attachmentKey = key || ''; }
export const COPY_LIMIT = 20 * 1024 * 1024;
export const previewUrl = (chatId, id) => `/api/chats/${encodeURIComponent(chatId)}/attachments/${encodeURIComponent(id)}/preview`;
export function attachmentCaption(file) {
  const size = file.size < 1024 ? `${file.size} Б` : file.size < 1024 * 1024 ? `${Math.ceil(file.size / 1024)} КБ` : `${(file.size / 1024 / 1024).toFixed(1)} МБ`;
  return `${({ image: 'Изображение', copy: 'Сохранена копия', reference: 'По исходному пути' })[file.mode]} · ${size}`;
}
export async function uploadAttachment(chatId, item, agentId) {
  const native = typeof item === 'string';
  if (!native && item.size > COPY_LIMIT) throw new Error(`${item.name}: больше 20 МБ. В окне приложения перетащите файл из Проводника — будет передан путь.`);
  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/attachments?agent=${encodeURIComponent(agentId)}`, {
    method: 'POST', headers: native ? { 'Content-Type': 'application/json', 'X-Attachment-Key': attachmentKey } : { 'Content-Type': 'application/octet-stream', 'X-Attachment-Name': encodeURIComponent(item.name) },
    body: native ? JSON.stringify({ path: item }) : item,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || data.error || 'Не удалось прикрепить файл');
  if (native && globalThis.window?.chrome?.webview) {
    // Only files created by this window's clipboard handler can be released.
    // A failed acknowledgement keeps the temporary file, never loses the uploaded copy.
    await releaseClipboardInDesktop(item, data.attachment.mode === 'reference').catch(() => {});
  }
  return data.attachment;
}

// The draft belongs to a participant, not to a DOM node that SSE can replace.
export class AttachmentDrafts {
  constructor({ upload = uploadAttachment, changed = () => {}, error = () => {} } = {}) {
    this.upload = upload; this.changed = changed; this.error = error; this.drafts = new Map();
  }
  get(key) { return this.drafts.get(key) || []; }
  pending(key) { return this.get(key).some(item => item.pending); }
  remove(key, entry) { this.drafts.set(key, this.get(key).filter(item => item !== entry)); this.changed(key); }
  clear(key) { this.drafts.delete(key); this.changed(key); }
  async add(key, chatId, items) {
    const room = 10 - this.get(key).length;
    if (items.length > room) this.error('В одном сообщении можно прикрепить не больше 10 файлов');
    const entries = Array.from(items).slice(0, room).map(item => ({ item, pending: true, name: typeof item === 'string' ? item.split(/[\\/]/).at(-1) : item.name }));
    this.drafts.set(key, [...this.get(key), ...entries]); this.changed(key);
    // Sequential uploads bound memory and preserve the owner's order.
    for (const entry of entries) {
      if (!this.get(key).includes(entry)) continue;
      try {
        const file = await this.upload(chatId, entry.item, key.slice(chatId.length + 1));
        if (this.get(key).includes(entry)) Object.assign(entry, { pending: false, file });
      } catch (error) {
        if (this.get(key).includes(entry)) { this.remove(key, entry); this.error(error.message); }
      } finally { this.changed(key); }
    }
  }
}
