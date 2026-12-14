import { releaseClipboardInDesktop } from './desktop.js';
import { t, formatCount } from './i18n.js';
let attachmentKey = '';
export function setAttachmentKey(key) { attachmentKey = key || ''; }
export const COPY_LIMIT = 20 * 1024 * 1024;
export const previewUrl = (chatId, id) => `/api/chats/${encodeURIComponent(chatId)}/attachments/${encodeURIComponent(id)}/preview`;
export function attachmentCaption(file) {
  const size = file.size < 1024 ? t('ui.attachment.sizeBytes', { size: formatCount(file.size) })
    : file.size < 1024 * 1024 ? t('ui.attachment.sizeKilobytes', { size: formatCount(Math.ceil(file.size / 1024)) })
    : t('ui.attachment.sizeMegabytes', { size: formatCount(file.size / 1024 / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) });
  return `${({ image: t('ui.attachment.image'), copy: t('ui.attachment.copy'), reference: t('ui.attachment.reference') })[file.mode]} · ${size}`;
}
export async function uploadAttachment(chatId, item, agentId) {
  const native = typeof item === 'string';
  if (!native && item.size > COPY_LIMIT) throw new Error(t("ui.attachment.tooLarge", { name: item.name }));
  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/attachments?agent=${encodeURIComponent(agentId)}`, {
    method: 'POST', headers: native ? { 'Content-Type': 'application/json', 'X-Attachment-Key': attachmentKey } : { 'Content-Type': 'application/octet-stream', 'X-Attachment-Name': encodeURIComponent(item.name) },
    body: native ? JSON.stringify({ path: item }) : item,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || data.error || t('ui.attachment.failed'));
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
    if (items.length > room) this.error(t('ui.attachment.limit'));
    const entries = Array.from(items).slice(0, room).map(item => ({ item, pending: true, name: typeof item === 'string' ? item.split(/[\\/]/).at(-1) : item.name }));
    this.drafts.set(key, [...this.get(key), ...entries]); this.changed(key);
    // Sequential uploads bound memory and preserve the owner's order.
    for (const entry of entries) {
      if (!this.get(key).includes(entry)) continue;
      try {
        const file = await this.upload(chatId, entry.item, key.slice(chatId.length + 1).split('/')[0]);
        if (this.get(key).includes(entry)) Object.assign(entry, { pending: false, file });
      } catch (error) {
        if (this.get(key).includes(entry)) { this.remove(key, entry); this.error(error.message); }
      } finally { this.changed(key); }
    }
  }
}
