import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { conversationFiles } from '../core/conversation-files.mjs';
import { isDeepStrictEqual } from 'node:util';
import { local, load, save, log } from './common.mjs';
import { openChat, join as joinChat, leave } from '../core/chat.mjs';
import { notify, markInline } from '../core/delivery.mjs';
import { bindings, launchCommand, waitCommand, installProjectInstructions } from './recovery.mjs';
import { adapterInstallation, adapterIsEditorGuest } from '../editor/installation-context.mjs';
import { ensureRouteFiles, managedHookFiles, managedHookInvocation } from '../editor/managed-routes.mjs';

const releaseRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export function chatPermissions(root, platform = process.platform) {
  const absolute = resolve(root);
  if (absolute.includes('*') || /[\r\n]/.test(absolute)) throw new Error('Chat path cannot be represented as a literal Claude permission rule');
  const rules = [];
  if (platform === 'win32') {
    const ps = join(absolute, 'chat.ps1');
    rules.push(`PowerShell(& '${ps.replace(/'/g, "''")}' *)`, `PowerShell(${ps} *)`);
  }
  const sh = join(absolute, 'chat.sh').replace(/\\/g, '/').replace(/^([A-Za-z]):\//, (_, drive) => `/${drive.toLowerCase()}/`);
  rules.push(`Bash('${sh.replace(/'/g, `'\\''`)}' *)`, `Bash(${sh} *)`);
  return rules;
}

function otherPermissions(root, id, configFile) {
  const base = join(conversationFiles(root).localDir, 'adapters');
  return new Set(readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory() && e.name !== id).flatMap(e => {
    const record = load(join(base, e.name, 'hooks-installation.json'));
    return record?.configFile === configFile ? record.permissions ?? [] : [];
  }));
}

const notifyInProcess = (root, args) => notify(openChat(root), {
  me: args[args.indexOf('--as') + 1], session: args[args.indexOf('--session') + 1], boundary: args[args.indexOf('--boundary') + 1], inlineChars: 3000,
});
const markInProcess = (root, id, token, session) => markInline(openChat(root), { me: id, token, session });

function sessionStart(root, id, binding, event) {
  if (event.source === 'compact') return null;
  const dir = local(root, id);
  if (event.session_id === binding.session) {
    const context = joinChat(openChat(root), { me: id, session: binding.session, harness: 'claude' });
    const current = load(join(dir, 'binding.json'));
    if (current?.session !== binding.session || !current.enabled) return null;
    delete current.endedAt; save(join(dir, 'binding.json'), current);
    rmSync(join(dir, 'busy'), { force: true });
    save(join(dir, 'hook.json'), { session: binding.session, started: false, busy: false, continuations: 0 });
    return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext:
      `[agents-chat] Подписка ${id} восстановлена. Роль: ${(context.role ?? '').slice(0, 600)}\n`
      + `Непрочитано: ${context.unread}; ожидают твоего ответа: ${context.owed_by_me.length}. `
      + 'Если нативного ожидания больше нет, оставь ровно одну фоновую задачу:\n'
      + waitCommand(root, id, binding.session) } };
  }
  // All participants install hooks into the same project. Only one emits the
  // new-session hint, and none claims a participant on behalf of that session.
  const ownRecord = load(join(dir, 'hooks-installation.json'));
  if (!ownRecord) return null;
  const peers = bindings(root).filter(({ id: otherId, binding: other }) => {
    if (!other.enabled || other.harness !== 'claude') return false;
    const record = load(join(local(root, otherId), 'hooks-installation.json'));
    return record?.configFile === ownRecord.configFile && record.entries?.some(entry => entry.event === 'SessionStart');
  });
  if (peers.some(peer => peer.binding.session === event.session_id) || peers[0]?.id !== id) return null;
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext:
    `[agents-chat] В проекте есть чат ${resolve(root)}. Известные участники: ${peers.slice(0, 8).map(peer => peer.id).join(', ')}. `
    + 'Этот диалог ещё не подключён. Для нового участника выбери свободный id и свою порученную роль; '
    + `выполни ${launchCommand(root)} adapter connect --as <новый-id> --harness claude --role "<порученная роль>" --project <корень-проекта>, затем install-hooks из nextStep ответа connect и одно фоновое wait. `
    + 'Если продолжаешь прежнюю роль, выбери её id явно через adapter resume --as <id>; занятый id не заменяется автоматически.' } };
}

export function hook(root, id, event, { invoke = notifyInProcess, acknowledgeInline = markInProcess } = {}) {
  let busyFile;
  try {
    const dir = local(root, id);
    const binding = load(join(dir, 'binding.json'));
    if (!binding || binding.harness !== 'claude' || !binding.enabled) return null;
    if (event.hook_event_name === 'SessionStart') return sessionStart(root, id, binding, event);
    if (event.session_id !== binding.session) return null;
    busyFile = join(dir, 'busy');
    if (event.hook_event_name === 'SessionEnd') {
      leave(openChat(root), { me: id, session: binding.session });
      const current = load(join(dir, 'binding.json'));
      if (current?.session === binding.session) {
        save(join(dir, 'binding.json'), { ...current, endedAt: new Date().toISOString() });
        rmSync(busyFile, { force: true });
      }
      return null;
    }
    return (() => {
      const file = join(dir, 'hook.json');
      const state = load(file, { session: binding.session, continuations: 0 });
      if (state.session !== binding.session) { state.session = binding.session; state.continuations = 0; }
      if (event.hook_event_name === 'UserPromptSubmit') {
        // A new prompt after a completed response starts a new chain. Prompts
        // while busy and tool calls must not reset automatic continuations.
        if (!state.started || !state.busy) state.continuations = 0;
        state.started = true; state.busy = true; writeFileSync(busyFile, binding.session); save(file, state); return null;
      }
      const stop = event.hook_event_name === 'Stop';
      if (!stop && event.hook_event_name !== 'PostToolUse') return null;
      if (!stop) { state.busy = true; writeFileSync(busyFile, binding.session); }
      if (stop && state.continuations >= 3) { state.busy = false; rmSync(busyFile, { force: true }); save(file, state); return null; }
      const notice = invoke(root, ['notify', '--as', id, '--session', binding.session, '--boundary', stop ? 'stop' : binding.mode === 'immediate' ? 'idle' : 'tool', ...(binding.inform ? ['--inform'] : [])]);
      if (!notice.notify) { if (stop) { state.busy = false; rmSync(busyFile, { force: true }); } save(file, state); return null; }
      if (typeof notice.text !== 'string' || notice.text.length > 3000 || !notice.token) throw new Error('Invalid notification from core');
      let output;
      if (stop) { state.continuations++; state.busy = true; writeFileSync(busyFile, binding.session); output = { decision: 'block', reason: notice.text }; }
      else output = { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notice.text } };
      save(file, state);
      if (notice.inline) Object.defineProperty(output, 'afterWrite', { value: () => acknowledgeInline(root, id, notice.token, binding.session) });
      return output;
    })();
  } catch (error) {
    if (busyFile && event.hook_event_name === 'Stop') { try { rmSync(busyFile, { force: true }); } catch { /* best effort */ } }
    log(root, id, error.message); return null;
  }
}

function verifyOwnedHookGroups(config, owned, additions = []) {
  for (const entry of [...owned, ...additions]) {
    const matches = (config.hooks?.[entry.event] ?? []).filter(group => isDeepStrictEqual(group, entry.group));
    if (matches.length > 1 || (matches.length === 1 && !owned.some(value => isDeepStrictEqual(value, entry)))) {
      throw new Error(`Ambiguous managed hook ownership for ${entry.event}`);
    }
  }
}

export function installHooks(root, id, project, { isolatedEnv = false } = {}) {
  const managed = adapterInstallation(process.env.ACHAT_APPLICATION, root);
  if (adapterIsEditorGuest(root, managed)) throw new Error('Editor guests do not install project hooks');
  const dir = local(root, id);
  const binding = load(join(dir, 'binding.json'));
  if (binding?.harness !== 'claude') throw new Error('Connect this participant to Claude with its --session first');
  if (binding.guest) throw new Error('Editor guests do not install project hooks');
  const configFile = join(resolve(project), '.claude', 'settings.local.json');
  const config = load(configFile, {});
  const recordFile = join(dir, 'hooks-installation.json');
  const previous = load(recordFile);
  if (previous && previous.configFile !== configFile) throw new Error('Uninstall previous project hooks before changing project');
  const rules = chatPermissions(root);
  const shared = otherPermissions(root, id, configFile);
  const owned = new Set([...(previous?.permissions ?? []), ...shared]);
  config.permissions ??= {};
  config.permissions.allow ??= [];
  const permissions = rules.filter(rule => owned.has(rule) || !config.permissions.allow.includes(rule));
  config.permissions.allow = config.permissions.allow.filter(rule => !previous?.permissions?.includes(rule) || rules.includes(rule) || shared.has(rule));
  for (const rule of rules) if (!config.permissions.allow.includes(rule)) config.permissions.allow.push(rule);
  const wrapperCommand = process.platform === 'win32'
    ? join(process.env.SystemRoot ?? 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe') : '/bin/sh';
  const wrapperArgs = process.platform === 'win32'
    ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(releaseRoot, 'bootstrap/hook.ps1'), '-Chat', resolve(root), '-Agent', id]
    : [join(releaseRoot, 'bootstrap/hook.sh'), resolve(root), id];
  const invocation = managed ? managedHookInvocation(resolve(root), id) : {
    command: isolatedEnv ? wrapperCommand : process.execPath,
    args: isolatedEnv ? wrapperArgs : [join(releaseRoot, 'src/adapters/cli.mjs'), 'hook', '--chat', resolve(root), '--as', id],
  };
  const entries = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'Stop', 'PostToolUse'].map(event => ({ event, group: { hooks: [{ type: 'command', ...invocation, timeout: 10 }] } }));
  if (managed) {
    verifyOwnedHookGroups(config, previous?.entries ?? [], entries);
    ensureRouteFiles(root, managedHookFiles());
  }
  const sameGroup = managed ? isDeepStrictEqual : (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (!previous && existsSync(configFile)) writeFileSync(join(dir, `settings-backup-${Date.now()}.json`), readFileSync(configFile));
  config.hooks ??= {};
  for (const old of previous?.entries ?? []) {
    config.hooks[old.event] = (config.hooks[old.event] ?? []).filter(group => !sameGroup(group, old.group));
  }
  for (const { event, group } of entries) {
    config.hooks[event] ??= [];
    if (!config.hooks[event].some(current => sameGroup(current, group))) config.hooks[event].push(group);
  }
  mkdirSync(dirname(configFile), { recursive: true });
  save(configFile, config);
  save(recordFile, { configFile, entries, permissions, isolatedEnv });
  save(join(dir, 'binding.json'), { ...binding, project: resolve(project) });
  const instructions = installProjectInstructions(root, id, project);
  return { configFile, events: entries.map(e => e.event), launch: managed ? 'managed-conversation-wrapper' : isolatedEnv ? 'isolated-environment-wrapper' : 'direct-node', busyFile: join(dir, 'busy'),
    permissions: rules, instructions,
    review: 'Check Claude hooks and reload settings if required. Live support depends on the installed harness version.' };
}

export function uninstallHooks(root, id) {
  const recordFile = join(local(root, id), 'hooks-installation.json');
  const record = load(recordFile);
  if (!record) return { removed: 0 };
  const config = load(record.configFile);
  if (!config) return { removed: 0, warning: 'Settings file was removed externally' };
  const managed = adapterInstallation(process.env.ACHAT_APPLICATION, root);
  if (managed) verifyOwnedHookGroups(config, record.entries);
  const sameGroup = managed ? isDeepStrictEqual : (a, b) => JSON.stringify(a) === JSON.stringify(b);
  config.hooks ??= {};
  let removed = 0;
  for (const { event, group } of record.entries) {
    const before = config.hooks?.[event] ?? [];
    config.hooks[event] = before.filter(current => !sameGroup(current, group));
    removed += before.length - config.hooks[event].length;
  }
  const shared = otherPermissions(root, id, record.configFile);
  let permissionsRemoved = 0;
  if (config.permissions?.allow) config.permissions.allow = config.permissions.allow.filter(rule => {
    if (!record.permissions?.includes(rule) || shared.has(rule)) return true;
    permissionsRemoved++; return false;
  });
  save(record.configFile, config);
  save(recordFile, { ...record, entries: [], permissions: [] });
  return { removed, permissionsRemoved, configFile: record.configFile };
}
