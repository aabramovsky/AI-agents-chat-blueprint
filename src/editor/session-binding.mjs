// Native context belongs to a participant generation and one chat at its original path.
// Source roots other than cwd may change without discarding the conversation.
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const pathKey = value => {
  if (typeof value !== 'string' || !value) return null;
  const normalized = path.resolve(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};
export const samePath = (left, right) => pathKey(left) !== null && pathKey(left) === pathKey(right);

export function resumeProblem(chat, project, agent, root) {
  const binding = agent.session;
  if (!binding) return null;
  if (binding.recoveryRequired) return binding.reason || 'Сохранённая привязка недоступна. Нужно явное восстановление.';
  if (binding.chatId !== chat.id) return 'Привязка сессии относится к другому чату.';
  if (binding.projectId !== project.id) return 'Чат перенесён в другой проект. Нужно восстановление с новой сессией.';
  if (binding.agentId !== agent.id || binding.generation !== agent.generation)
    return 'Состав изменился: прежняя сессия относится к другому поколению участника.';
  if (binding.provider !== agent.provider) return 'Изменился провайдер участника.';
  if (!samePath(binding.root, root)) return 'Папка чата перемещена. В прежней сессии могли остаться команды со старым путём.';
  if (!project.paths.some(folder => samePath(folder, binding.cwd))) return 'Рабочая папка прежней сессии больше не входит в проект.';
  try { if (!statSync(binding.cwd).isDirectory()) return 'Рабочая папка прежней сессии недоступна.'; }
  catch { return 'Рабочая папка прежней сессии недоступна.'; }
  if (typeof binding.id !== 'string' || !binding.id) return 'В записи отсутствует номер native-сессии.';
  return null;
}

export function sessionBinding({ chat, project, agent, root, cwd, info, origin, previous = null }) {
  const binding = {
    id: info.sessionId, model: info.model, cwd: path.resolve(cwd), root: path.resolve(root),
    chatId: chat.id, projectId: project.id, agentId: agent.id, generation: agent.generation,
    provider: agent.provider, projectRoots: project.paths.map(folder => path.resolve(folder)),
    hostname: os.hostname(), origin,
    startedAt: origin === 'resumed' ? previous?.startedAt ?? new Date().toISOString() : new Date().toISOString(),
  };
  const old = origin === 'recovered' ? previous : previous?.previous;
  if (old) { const { previous: ignored, ...oneLevel } = old; binding.previous = oneLevel; }
  return binding;
}
