import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { openChat } from '../core/chat.mjs';
import { inbox, read } from '../core/delivery.mjs';
import { local, load, save } from './common.mjs';
import { launchCommand } from './recovery.mjs';

export function pendingWake(root, id, binding) {
  return pendingWakeAt(local(root, id), binding);
}
export function pendingWakeAt(dir, binding) {
  const wake = load(join(dir, 'wake.json'));
  return wake && wake.generation === binding.generation && wake.session === binding.session && !wake.consumedAt ? wake : null;
}
export const receiveCommand = (root, id, token = null) => `${launchCommand(root)} adapter receive --as ${id}${token ? ` --wake ${token}` : ''}`;

// The host queue has no supported cancellation operation. Keep one small wake-up
// pending until the agent consumes it, even when it reads the chat by other means.
export function prepareWake(root, id, binding) {
  const ctx = openChat(root);
  const dir = local(root, id);
  return ctx.state.withLock(() => {
    const pending = pendingWakeAt(dir, binding);
    if (pending) return pending;
    const token = `w${randomBytes(8).toString('hex')}`;
    const wake = { token, generation: binding.generation, session: binding.session, createdAt: new Date().toISOString(),
      text: `[agents-chat] Проверь актуальные непрочитанные сообщения для ${id}:\n${receiveCommand(root, id, token)}\n`
        + 'Это сигнал проверки, а не копия сообщений. Если новых сообщений уже нет, продолжай работу без отдельного отчёта об этом уведомлении.' };
    save(join(dir, 'wake.json'), wake);
    return wake;
  });
}

export function receiveWake(root, id, token) {
  const dir = local(root, id);
  const binding = load(join(dir, 'binding.json'));
  const wake = binding && pendingWakeAt(dir, binding);
  const empty = { printed: 0, more: 0, text: '[agents-chat] Уведомление уже обработано или привязка изменена. Отдельный ответ не нужен.' };
  if (!binding?.enabled || (token && token !== wake?.token)) return empty;
  const ctx = openChat(root);
  const batch = inbox(ctx, { me: id, session: binding.session });
  const result = batch.token ? read(ctx, { me: id, token: batch.token, session: binding.session, unreadOnly: true,
    continuation: receiveCommand(root, id) }) : null;
  const more = (batch.more ?? 0) + (result?.left ?? 0);
  const text = result?.text ?? '[agents-chat] Новых непрочитанных сообщений нет. Отдельный ответ не нужен.';
  return { printed: result?.printed ?? 0, more,
    text: text + (more ? `\nОстались сообщения. Продолжи командой:\n${receiveCommand(root, id)}` : ''),
    afterWrite: () => {
      // Calling receive with the exact token consumes the host's signal even if
      // output is bounded. A tokenless manual read must not release a queued wake.
      if (token) ctx.state.withLock(() => {
        const file = join(dir, 'wake.json'), current = load(file);
        if (current?.token === token) save(file, { ...current, consumedAt: new Date().toISOString() });
      });
      result?.commit();
    } };
}
