// Application policy for the bundled personal-account connector. This is not an
// OS sandbox: local full-access agents run as the same operating-system user.
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { createConnectorClient } from './connector-client.mjs';
import { EditorError } from '../storage.mjs';

const fail = (code, message) => { throw new EditorError(code, message); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const validScope = value => ['program', 'personal'].includes(value);

export function createPersonalConnector({ home, settings, save, bridge, changed, client = createConnectorClient({ root: settings.personalConnectorRoot || join(dirname(home), 'Telegram') }), openLogin = file => new Promise((resolve, reject) => {
  const child = spawn('explorer.exe', [file], { windowsHide: true, stdio: 'ignore', shell: false });
  child.once('error', reject); child.once('spawn', resolve);
}), now = Date.now }) {
  let generation = 0, loginUntil = 0;
  const scope = () => validScope(settings.accessScope) ? settings.accessScope : 'program';
  const active = () => settings.connectorMode === 'bundled';
  function requireActive() {
    if (now() < loginUntil) fail('busy', 'Открывается локальное окно входа Telegram. Повторите через несколько секунд.');
    if (!active()) fail('not-running', 'Встроенный личный коннектор ещё не подключён. Завершите локальный вход в настройках Telegram.');
  }
  const argsFor = args => ({ ...args, account: settings.account });
  const revision = () => { settings.instructionRevision = (settings.instructionRevision || 0) + 1; save(); changed(); };
  function status() { return { ...client.status(), active: active(), setup: now() < loginUntil, scope: scope(), account: settings.account || null, defaultFolder: settings.defaultFolder || null }; }
  async function call(method, args) {
    const result = await client.call(method, args);
    if (settings.connectorSetup) { delete settings.connectorSetup; save(); }
    return result;
  }

  async function setAccess(value, origin) {
    if (!validScope(value)) fail('invalid', 'Область Telegram должна быть program или personal.');
    const trusted = origin?.source === 'gui' || (origin?.source === 'telegram' && origin?.place === 'control' && origin?.directCommand === true);
    if (value === 'personal' && scope() !== 'personal' && !trusted)
      fail('forbidden', 'Расширить доступ можно только в GUI или прямой командой владельца в Telegram control: /command telegram.access.set {"scope":"personal"}');
    if (value !== scope()) {
      settings.accessScope = value; generation += 1; revision();
      // EOF cancels outstanding requests and jobs in the only helper. No replay.
      if (value === 'program') await client.stop();
    }
    return status();
  }

  async function activate() {
    // New own authorization must work before switching away from the legacy helper.
    if (now() < loginUntil) fail('busy', 'Открывается окно входа Telegram. Повторите через несколько секунд.');
    const health = await call('health', { connect: true, ...(active() ? { account: settings.account } : {}) });
    if (!health?.authorized || !Number.isSafeInteger(health.ownerId) || !health.account)
      fail('not-authorized', 'Завершите вход через Telegram/Connect.cmd. Старое подключение сохранено.');
    await bridge().configure({ ownerId: health.ownerId });
    settings.account = health.account; settings.connectorMode = 'bundled'; settings.connectorSetup = false; revision();
    return status();
  }

  async function personalCall(method, args = {}) {
    requireActive();
    if (scope() !== 'personal') fail('forbidden', 'Личные операции отключены: выбран режим «Только чаты программы».');
    const accepted = generation;
    const result = await call(method, args);
    if (accepted !== generation || scope() !== 'personal') fail('forbidden', 'Область доступа изменилась; результат личной операции не выдан. Уже отправленная запись могла выполниться.');
    return result;
  }

  function mapping(chatId) {
    if (typeof chatId !== 'string' || !chatId.trim()) fail('invalid', 'Нужен chatId программы.');
    const found = bridge().status().mappings?.find(item => item.chatId === chatId);
    if (!found?.telegramChatId) fail('not-found', 'Чат программы ещё не связан с группой Telegram.');
    return found;
  }

  async function folder(chatId, { folderName, folderId, action = 'add', remember = false } = {}) {
    requireActive();
    const found = mapping(chatId);
    if (!['add', 'remove'].includes(action)) fail('invalid', 'Действие с папкой: add или remove.');
    if (folderId !== undefined && (!Number.isInteger(folderId) || folderId < 2)) fail('invalid', 'Некорректный ID папки.');
    if (folderId === undefined && (typeof folderName !== 'string' || !folderName.trim())) fail('invalid', 'Укажите имя или ID папки.');
    const request = argsFor({ peerId: found.telegramChatId, folderName: folderName?.trim(), folderId, action, create: action === 'add' });
    let result;
    try { result = await call('program.folder', request); }
    catch (error) {
      if (error.code !== 'not-found' || folderId === undefined || !folderName?.trim() || action !== 'add') throw error;
      delete request.folderId;
      result = await call('program.folder', request);
    }
    if (action === 'add' && (remember || settings.defaultFolder?.folderId === folderId && folderId !== undefined)) {
      settings.defaultFolder = { folderId: result.folderId, folderName: result.title }; save();
    }
    return result;
  }

  async function execute(operation, args, origin) {
    switch (operation) {
      case 'telegram.access.set': return setAccess(args.scope, origin);
      case 'telegram.folder': return folder(args.chatId, args);
      case 'telegram.folders': requireActive(); return call('program.folders', argsFor({}));
      case 'telegram.folder.default': {
        const name = String(args.folderName ?? '').trim();
        if (args.folderId !== undefined && (!Number.isInteger(args.folderId) || args.folderId < 2)) fail('invalid', 'Некорректный ID папки.');
        let selected = name || args.folderId ? { folderName: name, ...(args.folderId ? { folderId: args.folderId } : {}) } : null;
        if (selected && active()) {
          requireActive();
          const { folders = [] } = await call('program.folders', argsFor({}));
          const found = folders.filter(item => args.folderId ? item.id === args.folderId : item.title === name);
          if (found.length > 1) fail('ambiguous', `Несколько папок «${name}»: укажите folderId (${found.map(item => item.id).join(', ')}).`);
          if (args.folderId && !found.length) fail('not-found', 'Папка с таким ID не найдена.');
          if (found.length) selected = { folderId: found[0].id, folderName: found[0].title };
        }
        settings.defaultFolder = selected;
        save(); return { defaultFolder: settings.defaultFolder };
      }
      case 'telegram.group.delete': {
        requireActive();
        if (args.confirm !== true) fail('invalid', 'Удаление группы требует confirm:true по явному поручению владельца.');
        const found = mapping(args.chatId);
        const result = await call('program.delete', argsFor({ peerId: found.telegramChatId, marker: 'Agents Chat binding: ' + args.chatId }));
        await bridge().unmapChat(args.chatId); return result;
      }
      case 'telegram.account.tools': return personalCall('tools');
      case 'telegram.account.call': {
        if (typeof args.tool !== 'string' || !object(args.arguments ?? {})) fail('invalid', 'Нужны имя tool и объект arguments по схеме инструмента.');
        const catalog = await personalCall('tools');
        const tool = catalog.tools?.find(item => item.name === args.tool);
        if (!tool) fail('invalid', 'Инструмент не найден. Получите telegram.account.tools.');
        const arguments_ = { ...(args.arguments ?? {}) };
        if ((tool.parameters?.properties ?? tool.parameters)?.account) arguments_.account = settings.account;
        return personalCall('call', { tool: args.tool, args: arguments_ });
      }
      case 'telegram.account.jobs': return personalCall('call', { tool: 'get_job', args: { job_id: args.jobId || '' } });
      case 'telegram.account.cancel': return personalCall('call', { tool: 'cancel_job', args: { job_id: args.jobId } });
      default: fail('invalid', 'Неизвестная операция личного коннектора.');
    }
  }

  return { status, execute, setAccess, activate, folder, active,
    async beginLogin() {
      const file = client.connectFile(); // validated component manifest, never a stray neighboring Connect.cmd
      loginUntil = now() + 5000;
      await client.stop();
      try { await openLogin(file); }
      catch (error) { loginUntil = 0; throw error; }
      return { opened: true };
    },
    async provision(request) {
      requireActive();
      const result = await call('program.provision', argsFor({ ...request, marker: 'Agents Chat binding: ' + request.chatId }));
      return { ...result, telegramChatId: result.peerId };
    },
    async startBot(username, botId) {
      requireActive();
      if (!/^[A-Za-z0-9_]+bot$/i.test(username || '')) fail('invalid', 'Не определено имя бота этой установки.');
      return call('program.start', argsFor({ botUsername: username, botId }));
    },
    close: () => client.stop(),
  };
}
