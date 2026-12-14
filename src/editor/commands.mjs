// Application operations shared by the local control client and remote adapters.
// This module has no network listener and never executes command text as a shell.
import { editorError } from './layout.mjs';

// i18n-exempt-begin: the command reference of the control agent (help and its instructions); it is not translated at this stage
export const COMMANDS = [
  ['machine.status', {}, 'Местная машина, соседи, связи чатов и результаты операций'],
  ['machine.configure', { address: 'win', displayName: 'Рабочий Windows' }, 'Задать адрес и название; адрес фиксируется при первом соединении'],
  ['machine.invite', {}, 'Создать одноразовое приглашение другой установки (24 часа); передать только владельцу'],
  ['machine.accept', { invitation: 'achat-invite:...' }, 'Подключить независимую установку по приглашению'],
  ['machine.revoke', { pairId: 'uuid' }, 'Отозвать доверие машине и приостановить доставку её чатов'],
  ['machine.remote', { pairId: 'uuid', operation: 'catalog', args: {} }, 'Запросить каталог соседа; результат по operationId в machine.status. Также capabilities, project.bind, team.start'],
  ['bridge.link', { pairId: 'uuid', chatId: 'local-chat', remoteChatId: 'remote-chat' }, 'Соединить выбранные чаты с этого момента, сохранив прежние истории локальными. После активации общие адреса остаются: возврата к коротким адресам пока нет'],
  ['bridge.pause', { chatId: 'local-chat' }, 'Приостановить доставку; новые общие сообщения ждут отправки'],
  ['bridge.resume', { chatId: 'local-chat' }, 'Возобновить доставку сохранённой очереди'],
  ['bridge.cancel', { chatId: 'local-chat' }, 'Отменить подготовку до начала активации; после активации доступна только пауза'],
  ['bridge.mirror.plan', { pairId: 'uuid', chatId: 'local-chat', remoteProjectId: 'remote-project' }, 'Проверить состав/роли на другой машине; недоступные модели/effort требуют выбора владельца'],
  ['bridge.mirror.apply', { pairId: 'uuid', chatId: 'local-chat', remoteProjectId: 'remote-project', operationId: 'uuid' }, 'Создать согласованную остановленную команду; agents задаёт явные замены. Не переносит историю/сессии/исходники'],
  ['status', {}, 'Проекты, чаты, участники и состояние'],
  ['environment', {}, 'Установленные провайдеры, модели и effort'],
  ['project.save', { name: 'Проект', paths: ['P:/Projects/example'] }, 'Создать проект; с id — изменить'],
  ['project.remove', { projectId: 'project-id' }, 'Убрать пустой проект; файлы сохраняются'],
  ['chat.create', { projectId: 'project-id', name: 'Работа', agents: [{ id: 'coordinator', name: 'Координатор', provider: 'codex', model: 'MODEL_FROM_ENVIRONMENT', effort: 'xhigh', permissions: 'full', coordinator: true, prompt: 'Роль и задача' }] }, 'Создать остановленный чат; Telegram не подключается автоматически'],
  ['chat.update', { chatId: 'chat-id', name: 'Новое имя' }, 'Изменить имя; для изменения agents нужны остановленный чат и teamRevision'],
  ['chat.start', { chatId: 'chat-id' }, 'Запустить сохранённую команду'],
  ['chat.stop', { chatId: 'chat-id' }, 'Остановить команду, сохранив контекст'],
  ['chat.remove', { chatId: 'chat-id' }, 'Убрать остановленный чат; данные остаются в .removed'],
  ['agent.add', { chatId: 'chat-id', agent: { id: 'expert', name: 'Эксперт', provider: 'codex', model: 'MODEL_FROM_ENVIRONMENT', prompt: 'Роль', paths: null } }, 'Добавить участника; в работающей команде запустится сразу'],
  ['agent.start', { chatId: 'chat-id', agentId: 'expert' }, 'Запустить отдельного участника'],
  ['agent.input', { chatId: 'chat-id', agentId: 'coordinator', text: 'Задача', whenBusy: 'queue' }, 'Сообщение владельца; queue ждёт конца текущего хода'],
  ['agent.interrupt', { chatId: 'chat-id', agentId: 'coordinator' }, 'Прервать ход участника'],
  ['agent.recover', { chatId: 'chat-id', agentId: 'coordinator' }, 'Явно начать новую сессию участника, который требует восстановления; чат должен быть запущен'],
  ['agent.permissions', { chatId: 'chat-id', agentId: 'coordinator', permissions: 'full' }, 'Переключить поддерживаемый режим разрешений'],
  ['agent.approval', { chatId: 'chat-id', agentId: 'coordinator', approvalId: 'id', decision: 'allow' }, 'Ответить на существующий запрос allow/deny'],
  ['agent.history', { chatId: 'chat-id', agentId: 'coordinator', tail: 20 }, 'Последние события вкладки'],
  ['telegram.status', {}, 'Состояние подключения и явные привязки'],
  ['telegram.map', { chatId: 'chat-id' }, 'По запросу владельца создать группу и топики; telegramChatId подключает уже созданную группу'],
  ['telegram.unmap', { chatId: 'chat-id' }, 'Отключить обмен с группой; историю Telegram не удаляет'],
  ['telegram.access.set', { scope: 'program' }, 'Область: program или personal. Повышение — только GUI или прямая слэш-команда владельца в control'],
  ['telegram.folder', { chatId: 'chat-id', folderName: 'ИИ', action: 'add' }, 'Добавить/убрать группу программы в папке, сохраняя остальное содержимое'],
  ['telegram.folders', {}, 'Названия и ID папок без списка личных чатов'],
  ['telegram.folder.default', { folderName: 'ИИ' }, 'Папка будущих явно подключаемых чатов; пустое имя отключает правило'],
  ['telegram.group.delete', { chatId: 'chat-id', confirm: true }, 'По поручению удалить созданную программой Telegram-группу с проверкой метки'],
  ['telegram.account.tools', {}, 'Каталог и схемы инструментов личного аккаунта (только personal)'],
  ['telegram.account.call', { tool: 'list_dialogs', arguments: { limit: 20 } }, 'Вызвать инструмент личного аккаунта по его схеме (только personal)'],
  ['telegram.account.jobs', { jobId: '' }, 'Статус фоновых операций личного аккаунта (только personal)'],
  ['telegram.account.cancel', { jobId: 'job-id' }, 'Отменить фоновую операцию личного аккаунта (только personal)'],
];
// i18n-exempt-end

const object = value => value && typeof value === 'object' && !Array.isArray(value);
// The answer of a command reads in the installation language; its code, operation names and fields do not change.
const invalid = (key, params) => { throw editorError('invalid', key, params); };
function id(args, name) {
  if (typeof args[name] !== 'string' || !args[name].trim()) invalid('errors.command.field', { name });
  return args[name];
}

export function createCommands({ manager, telegram = () => null } = {}) {
  async function execute(request, { origin = { channel: 'control-agent' } } = {}) {
    if (!object(request)) invalid('errors.command.shape');
    const { operation, args = {} } = request;
    if (!object(args)) invalid('errors.command.args');
    if (operation === 'help') return { commands: COMMANDS.map(([operation, example, description]) => ({ operation, example, description })) };
    if (typeof operation === 'string' && /^(machine|bridge)\./.test(operation)) {
      const machines = telegram()?.machines;
      if (!machines) throw editorError('not-running', 'errors.command.machinesUnavailable');
      return machines.execute(operation, args, origin);
    }
    switch (operation) {
      case 'status': return manager.snapshot();
      // The control agent reads the provider rows as before; a descriptor of the window stays out of its answer.
      case 'environment': return { providers: (await manager.discover()).map(({ errorI18n, ...row }) => row) };
      case 'project.save': return { project: await manager.saveProject(args) };
      case 'project.remove': return { removed: await manager.deleteProject(id(args, 'projectId')) };
      case 'chat.create': return { chat: await manager.createChat(args) };
      case 'chat.update': {
        const { chatId, ...changes } = args;
        if (changes.agents !== undefined && !Number.isInteger(changes.teamRevision)) invalid('errors.command.teamRevision');
        return { chat: await manager.updateChat(id(args, 'chatId'), changes) };
      }
      case 'chat.start': return { chat: await manager.startChat(id(args, 'chatId')) };
      case 'chat.stop': return { chat: await manager.stopChat(id(args, 'chatId')) };
      case 'chat.remove': return { removed: await manager.deleteChat(id(args, 'chatId')) };
      case 'agent.add': return { chat: await manager.addAgent(id(args, 'chatId'), args.agent) };
      case 'agent.start': return { chat: await manager.startMember(id(args, 'chatId'), id(args, 'agentId')) };
      case 'agent.input': return manager.sendInput(id(args, 'chatId'), id(args, 'agentId'), { ...args, origin });
      case 'agent.interrupt': await manager.interrupt(id(args, 'chatId'), id(args, 'agentId')); return { ok: true };
      case 'agent.recover': return { chat: await manager.recover(id(args, 'chatId'), id(args, 'agentId')) };
      case 'agent.permissions': return { chat: await manager.setPermissions(id(args, 'chatId'), id(args, 'agentId'), { permissions: args.permissions }) };
      case 'agent.approval': await manager.resolveApproval(id(args, 'chatId'), id(args, 'agentId'), id(args, 'approvalId'), { decision: args.decision }); return { ok: true };
      case 'agent.history': return manager.history(id(args, 'chatId'), id(args, 'agentId'), { tail: Math.min(200, Math.max(1, Number(args.tail) || 20)), limit: 200 });
      case 'telegram.status': return telegram()?.status() ?? { configured: false };
      case 'telegram.map': {
        const bridge = telegram();
        if (!bridge) throw editorError('not-running', 'errors.command.telegramOff');
        const telegramChatId = args.telegramChatId == null || args.telegramChatId === '' ? undefined : Number(args.telegramChatId);
        if (telegramChatId !== undefined && !Number.isSafeInteger(telegramChatId)) invalid('errors.command.telegramChatId');
        return bridge.mapChat(id(args, 'chatId'), { telegramChatId, ...(args.folderName !== undefined ? { folderName: args.folderName } : {}), ...(args.folderId !== undefined ? { folderId: args.folderId } : {}) });
      }
      case 'telegram.unmap': {
        const bridge = telegram();
        if (!bridge) throw editorError('not-running', 'errors.command.telegramOff');
        return bridge.unmapChat(id(args, 'chatId'));
      }
      case 'telegram.access.set':
      case 'telegram.folder':
      case 'telegram.folders':
      case 'telegram.folder.default':
      case 'telegram.group.delete':
      case 'telegram.account.tools':
      case 'telegram.account.call':
      case 'telegram.account.jobs':
      case 'telegram.account.cancel': {
        const service = telegram();
        if (!service?.executeAccount) throw editorError('not-running', 'errors.command.personalOff');
        return service.executeAccount(operation, args, origin);
      }
      default: invalid('errors.command.unknown', { operation: String(operation) });
    }
  }
  return { execute };
}
