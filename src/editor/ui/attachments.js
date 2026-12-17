import { releaseClipboardInDesktop } from './desktop.js';
import { t, formatCount } from './i18n.js';
let attachmentKey = '';
export function setAttachmentKey(key) {
  attachmentKey = key || '';
  for (const entry of previews.values()) clearTimeout(entry.timer);
  previews.clear();
}
export const COPY_LIMIT = 20 * 1024 * 1024;
export const previewUrl = (chatId, id) => `/api/chats/${encodeURIComponent(chatId)}/attachments/${encodeURIComponent(id)}/preview`;

// The transcript is rebuilt on streamed deltas. Share pending reads and keep
// a few recent previews in this window only, never in the chat or disk cache.
const previews = new Map();
async function loadPreview(body) {
  const response = await fetch('/api/links/image', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Attachment-Key': attachmentKey }, body,
  });
  if (!response.ok) return null;
  const blob = await response.blob();
  const src = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

if (globalThis.customElements) {
  const visible = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || !target.isConnected) continue;
      visible.unobserve(target);
      target.preview().catch(() => {}); // The normal file link remains usable.
    }
  });
  customElements.define('chat-image', class extends HTMLElement {
    connectedCallback() {
      // Install a cached preview before the transcript measures scrollHeight.
      const entry = previews.get(JSON.stringify(this.request));
      if (entry?.image) this.show(entry.image);
      else visible.observe(this);
    }
    disconnectedCallback() { visible.unobserve(this); }
    show(template) {
      const link = this.firstElementChild;
      if (link.querySelector('img')) return;
      const image = template.cloneNode();
      image.alt = link.textContent;
      link.replaceChildren(image);
    }
    async preview() {
      const body = JSON.stringify(this.request);
      let entry = previews.get(body);
      if (!entry) {
        if (previews.size >= 8) {
          const oldest = previews.keys().next().value;
          clearTimeout(previews.get(oldest).timer);
          previews.delete(oldest);
        }
        entry = { result: loadPreview(body), timer: setTimeout(() => previews.delete(body), 15000) };
        previews.set(body, entry);
      }
      entry.image = await entry.result;
      if (!entry.image || !this.isConnected) return;
      const log = this.closest('#transcript');
      const atEnd = log && log.scrollHeight - log.clientHeight - log.scrollTop < 90;
      this.show(entry.image);
      if (atEnd) log.scrollTop = log.scrollHeight;
    }
  });
}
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
