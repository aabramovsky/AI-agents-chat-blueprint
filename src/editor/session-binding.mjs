// Native context belongs to a participant generation and one chat at its original path.
// Source roots other than cwd may change without discarding the conversation.
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentFolders } from './agent-folders.mjs';
import { programText } from './layout.mjs';

export const pathKey = value => {
  if (typeof value !== 'string' || !value) return null;
  const normalized = path.resolve(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};
export const samePath = (left, right) => pathKey(left) !== null && pathKey(left) === pathKey(right);

/** Why a saved session cannot be resumed, as canonical text; null when it can. */
export function resumeProblem(chat, project, agent, root) {
  return resumeProblemText(chat, project, agent, root)?.text ?? null;
}

/** The same reason with its catalog descriptor: `{ text, i18n? }`. A stored reason without one stays literal. */
export function resumeProblemText(chat, project, agent, root) {
  const binding = agent.session;
  if (!binding) return null;
  const problem = programText;
  if (binding.recoveryRequired) {
    if (!binding.reason) return problem('errors.session.recoveryRequired');
    return binding.reasonI18n ? { text: binding.reason, i18n: binding.reasonI18n } : { text: binding.reason };
  }
  if (binding.chatId !== chat.id) return problem('errors.session.otherChat');
  if (binding.projectId !== project.id) return problem('errors.session.otherProject');
  if (binding.agentId !== agent.id || binding.generation !== agent.generation)
    return problem('errors.session.otherGeneration');
  if (binding.provider !== agent.provider) return problem('errors.session.otherProvider');
  if (!samePath(binding.root, root)) return problem('errors.session.chatMoved');
  const folders = agentFolders(project, agent);
  // Project order is a default for new sessions. An explicit personal cwd is a deliberate change.
  const keepsCwd = agent.paths == null ? folders.some(folder => samePath(folder, binding.cwd)) : samePath(folders[0], binding.cwd);
  if (!keepsCwd) return problem('errors.session.cwdChanged');
  try { if (!statSync(binding.cwd).isDirectory()) return problem('errors.session.cwdMissing'); }
  catch { return problem('errors.session.cwdMissing'); }
  if (typeof binding.id !== 'string' || !binding.id) return problem('errors.session.noId');
  return null;
}

export function sessionBinding({ chat, project, agent, root, cwd, info, origin, previous = null }) {
  const binding = {
    id: info.sessionId, model: info.model, cwd: path.resolve(cwd), root: path.resolve(root),
    ...(agent.provider === 'opencode' ? { profileId: info.profileId,
      ...(origin === 'resumed' && previous?.chatInput ? { chatInput: previous.chatInput } : {}) } : {}),
    chatId: chat.id, projectId: project.id, agentId: agent.id, generation: agent.generation,
    provider: agent.provider, projectRoots: agentFolders(project, agent).map(folder => path.resolve(folder)),
    hostname: os.hostname(), origin,
    initialInputPending: origin === 'resumed' ? previous?.initialInputPending ?? false : origin === 'new' && Boolean(agent.prompt?.trim()),
    contextPending: origin === 'resumed' ? previous?.contextPending ?? null : null,
    startedAt: origin === 'resumed' ? previous?.startedAt ?? new Date().toISOString() : new Date().toISOString(),
  };
  const old = origin === 'recovered' ? previous : previous?.previous;
  if (old) { const { previous: ignored, ...oneLevel } = old; binding.previous = oneLevel; }
  return binding;
}
