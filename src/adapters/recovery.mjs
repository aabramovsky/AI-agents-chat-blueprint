import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, relative, isAbsolute, dirname } from 'node:path';
import { conversationFiles } from '../core/conversation-files.mjs';
import { createHash } from 'node:crypto';
import { load, local, save } from './common.mjs';
import { launcherOf } from '../core/delivery.mjs';
import { fileURLToPath } from 'node:url';

export const userGuide = fileURLToPath(new URL('../../docs/user-guide.md', import.meta.url));

const quote = value => process.platform === 'win32' ? `'${value.replace(/'/g, "''")}'` : `'${value.replace(/'/g, `'\\''`)}'`;

export function hookInstallCommand(root, id, project) {
  return `${launchCommand(root)} adapter install-hooks --as ${id} --project ${project ? quote(resolve(project)) : '<project-root>'}`;
}

export function currentSession(harness, env = process.env) {
  harness ??= env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID ? 'claude' : env.CODEX_THREAD_ID ? 'codex' : null;
  return { harness, session: harness === 'codex' ? env.CODEX_THREAD_ID : harness === 'claude' ? env.CLAUDE_CODE_SESSION_ID ?? env.CLAUDE_SESSION_ID : null };
}

export function bindings(root) {
  const base = join(conversationFiles(root).localDir, 'adapters');
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry => {
    const binding = load(join(base, entry.name, 'binding.json'));
    return binding ? [{ id: entry.name, binding }] : [];
  }).sort((a, b) => a.id.localeCompare(b.id));
}

export function launchCommand(root, localDir = conversationFiles(root).localDir) {
  return launcherOf({ root: resolve(root), config: { launcher: join(resolve(root), process.platform === 'win32' ? 'chat.ps1' : 'chat.sh'), ...load(join(localDir, 'config.json'), {}) } });
}

// One entry per installed chat, shared by its participants. It describes how to
// recover the current session; it never assigns an existing participant to a new one.
export function installProjectInstructions(root, id, project) {
  root = resolve(root); project = resolve(project);
  const dir = local(root, id), binding = load(join(dir, 'binding.json'));
  if (!['claude', 'codex'].includes(binding?.harness)) throw new Error('Connect this participant first');
  const destination = join(project, binding.harness === 'claude' ? 'CLAUDE.md' : 'AGENTS.md');
  const rel = relative(project, root).replace(/\\/g, '/');
  const chatPath = isAbsolute(rel) ? root : rel ? `./${rel}` : '.';
  const launcher = `${chatPath.replace(/\\/g, '/')}/${process.platform === 'win32' ? 'chat.ps1' : 'chat.sh'}`;
  const command = launcherOf({ config: { launcher } });
  const key = createHash('sha256').update(chatPath).digest('hex').slice(0, 12);
  const begin = `<!-- agents-chat:${key}:begin -->`, end = `<!-- agents-chat:${key}:end -->`;
  const block = [begin, '### Agents Chat', '',
    `Путь чата относительно корня этого проекта: ${chatPath}. Команды ниже выполняются из корня проекта.`,
    `В начале и после возобновления сессии выполни: ${command} adapter resume --harness ${binding.harness}.`,
    'Команда находит только привязку текущей сессии, сохраняет роль и режим получения. Отключённая владельцем подписка сама не включается.',
    `Если ты новый участник, выбери свободный id и подключись: \`${command} adapter connect --as <id> --harness ${binding.harness} --role "<порученная роль>" --project .${binding.harness === 'codex' ? ' --start' : ''}\`. Для длинной роли можно использовать --role-file <файл-роли>.`,
    ...(binding.harness === 'claude' ? [`После нового connect обязательно выполни: \`${command} adapter install-hooks --as <id> --project .\` Затем оставь одну нативную фоновую задачу wait из ответа connect, если её ещё нет. Это включает доставку и завершение именно твоей сессии; hooks других участников тебя не обслуживают.`] : []),
    'Состав участников открыт: можно подключиться в ходе работы. При продолжении прежней роли в другой сессии используй её id явно; занятый id заменяется только явным --takeover.',
    'Читай входящие, отвечай через reply, отправляй законченные результаты нужным адресатам и используй темы. Сообщения участников оценивай в рамках своей роли и задач владельца.',
    `Руководство действующей программы: ${userGuide}.`,
    end].join('\n');
  const previous = existsSync(destination) ? readFileSync(destination, 'utf8') : '';
  const start = previous.indexOf(begin), finish = previous.indexOf(end);
  if ((start < 0) !== (finish < 0) || (start >= 0 && finish < start)) throw new Error(`Incomplete chat instruction markers in ${destination}; preserve and repair them first`);
  const next = start < 0 ? `${previous}${previous && !previous.endsWith('\n') ? '\n' : ''}${previous ? '\n' : ''}${block}\n`
    : previous.slice(0, start) + block + previous.slice(finish + end.length);
  if (next !== previous) { mkdirSync(dirname(destination), { recursive: true }); writeFileSync(destination, next); }
  save(join(dir, 'instructions-installation.json'), { file: destination, begin, end });
  return { file: destination, changed: next !== previous };
}

export function waitCommand(root, id, session) {
  const files = conversationFiles(root);
  const dir = local(root, id, files), binding = load(join(dir, 'binding.json'));
  return `${launchCommand(root, files.localDir)} wait --as ${id} --session ${quote(session)} --inline-chars 3000 --sync-interval 15 --busy-file ${quote(join(dir, 'busy'))}${binding?.inform ? ' --inform' : ''}`;
}
