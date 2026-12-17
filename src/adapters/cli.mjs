import { readFileSync, readdirSync, openSync, closeSync, existsSync, unlinkSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { agentId, local, load, save, core, coreBackground, log, cleanEnv } from './common.mjs';
import { hook, installHooks, uninstallHooks } from './hooks.mjs';
import { adapterInstallation, adapterIsEditorGuest } from '../editor/installation-context.mjs';
import { enqueue } from './codex-queue.mjs';
import { send, checkConnection } from './codex-bridge.mjs';
import { currentSession, bindings, launchCommand, installProjectInstructions, waitCommand, hookInstallCommand } from './recovery.mjs';
import { openChat } from '../core/chat.mjs';
import { notify, markInline } from '../core/delivery.mjs';
import { pendingWake, pendingWakeAt, prepareWake, receiveWake, receiveCommand } from './codex-wake.mjs';
import { queueCli, queueCommand } from './codex-runtime.mjs';

function parse(argv) {
  const options = { command: argv.shift() };
  const flags = new Set(['--takeover', '--start', '--once', '--json', '--isolated-env', '--guest', '--inform']);
  const fields = new Set(['--chat', '--as', '--harness', '--session', '--mode', '--project', '--interval', '--role-file', '--role', '--name', '--name-base64', '--wake', '--cli']);
  for (let i = 0; i < argv.length; i++) {
    if (flags.has(argv[i])) options[argv[i].slice(2)] = true;
    else if (fields.has(argv[i]) && argv[i + 1]) options[argv[i++].slice(2)] = argv[i];
    else throw new Error(`Unknown adapter argument: ${argv[i]}`);
  }
  options.chat = resolve(options.chat ?? process.env.ACHAT_HOME ?? '.');
  if (options.command !== 'resume' || options.as) options.as = agentId(options.as);
  return options;
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const digest = value => createHash('sha256').update(value).digest('hex');
const wakeRetryDelay = attempts => Math.min(300000, 30000 * 2 ** Math.min(4, Math.max(0, attempts - 1)));

export async function dispatch(root, id, binding, notice, dependencies) {
  if (binding.mode === 'immediate' || (notice.urgent > 0 && binding.pipe)) return deliver(root, id, binding, notice, dependencies);
  const wake = prepareWake(root, id, binding);
  return deliver(root, id, binding, { token: wake.token, text: wake.text, inline: false, wake: true }, dependencies);
}

export async function deliver(root, id, binding, notice, { queue = enqueue, immediate = send,
  acknowledgeInline = (token, session) => markInline(openChat(root), { me: id, token, session }) } = {}) {
  const dir = join(local(root, id), 'outbox');
  const route = binding.mode === 'immediate' || (notice.urgent > 0 && binding.pipe) ? 'immediate' : 'after-turn';
  const key = digest(`${binding.generation}:${notice.token}`);
  const file = join(dir, `${key}.json`);
  let record = load(file);
  const settle = current => {
    if (current.state === 'accepted' && current.inline && !current.inlineMarked) {
      try { acknowledgeInline(current.token, current.session); current.inlineMarked = true; delete current.markError; }
      catch (error) { current.markError = String(error.message).slice(0, 500); log(root, id, current.markError); }
      save(file, current);
    }
    return current;
  };
  if (record && (['accepted', 'cancelled'].includes(record.state) || (!record.wake && ['unknown', 'rejected'].includes(record.state)))) return settle(record);
  if (record?.state === 'sending' || (record?.wake && ['unknown', 'rejected'].includes(record.state))) {
    if (record.state === 'sending') record.error = 'Previous attempt interrupted';
    record.state = record.wake ? 'pending' : 'unknown';
    if (record.wake) record.nextAttempt = new Date(Date.now() + wakeRetryDelay(record.attempts)).toISOString();
    save(file, record); return record;
  }
  if (record?.nextAttempt && Date.parse(record.nextAttempt) > Date.now()) return record;
  record ??= { token: notice.token, generation: binding.generation, session: binding.session, route, text: notice.text, inline: Boolean(notice.inline), wake: Boolean(notice.wake), attempts: 0, state: 'pending' };
  record.state = 'sending'; record.attempts++; record.started = new Date().toISOString(); save(file, record);
  try {
    if (binding.harness !== 'codex') throw Object.assign(new Error('Automatic watcher delivery is supported for Codex only; Claude uses hooks/background wait'), { outcome: 'not_sent' });
    record.result = record.route === 'immediate' ? await immediate(binding, record.text) : await queue(binding, record.text);
    record.state = 'accepted'; delete record.error; delete record.nextAttempt;
  } catch (error) {
    const outcome = error.outcome ?? error.delivery ?? 'unknown';
    record.state = record.wake || outcome === 'not_sent' ? 'pending' : outcome === 'rejected' ? 'rejected' : 'unknown';
    record.outcome = outcome;
    record.error = String(error.message).slice(0, 1000);
    if (record.state === 'pending') record.nextAttempt = new Date(Date.now() + (record.wake ? wakeRetryDelay(record.attempts) : 30000)).toISOString();
  }
  record.finished = new Date().toISOString(); save(file, record);
  return settle(record);
}

export async function connect(options, { env = process.env, bridgeCheck = checkConnection, queueCheck = null, startWatcher = start } = {}) {
  const root = options.chat, id = options.as;
  const installation = adapterInstallation(env.ACHAT_APPLICATION, root);
  const editorGuest = adapterIsEditorGuest(root, installation);
  const dir = local(root, id);
  if (options.name !== undefined && options['name-base64'] !== undefined) throw new Error('Choose --name or --name-base64, not both');
  const name = options['name-base64'] === undefined ? options.name : Buffer.from(options['name-base64'], 'base64').toString('utf8');
  if (options.role !== undefined && options['role-file']) throw new Error('Choose --role or --role-file, not both');
  if (!['codex', 'claude'].includes(options.harness)) throw new Error('--harness codex|claude required');
  const session = options.session ?? currentSession(options.harness, env).session;
  if (!session || session.length > 200) throw new Error('Specify the current harness session with --session');
  const previous = load(join(dir, 'binding.json'));
  const mode = options.mode ?? previous?.mode ?? 'after-turn';
  if (options.harness === 'claude' && options.start) throw new Error('Claude uses hooks or one native background wait task, not a Codex watcher');
  if (!['after-turn', 'immediate', 'manual'].includes(mode)) throw new Error('--mode after-turn|immediate|manual required');
  const guest = editorGuest || Boolean(options.guest || previous?.guest);
  if (guest && mode === 'immediate') throw new Error('Editor guests use after-turn or manual delivery');
  if (mode === 'manual' && options.start) throw new Error('Manual mode does not start a notification watcher');
  if (previous?.enabled && !previous.endedAt && previous.session !== session && !options.takeover) throw new Error('A different session is bound; choose a new participant or use explicit --takeover to continue its role');
  const binding = { harness: options.harness, session, mode, enabled: true, guest,
    inform: Boolean(options.inform ?? previous?.inform),
    project: options.project ? resolve(options.project) : previous?.project ?? null,
    generation: previous?.session === session ? previous.generation : randomUUID() };
  if (options.harness === 'codex') {
    binding.threadId = session; binding.callerThreadId = env.CODEX_THREAD_ID;
    binding.pipe = env.CODEX_APP_TOOLS_PIPE_PATH;
    binding.cli = mode === 'after-turn' ? queueCli(options.cli ?? env.CODEX_APP_RUNTIME_CLI_PATH ?? previous?.cli, env) : options.cli ?? env.CODEX_APP_RUNTIME_CLI_PATH;
    binding.codexHome = env.CODEX_HOME;
    if (binding.callerThreadId && session !== binding.callerThreadId) throw new Error('Connect from the session that will receive messages');
    if (binding.pipe) {
      try { await bridgeCheck(binding.pipe); }
      catch (error) { if (mode === 'immediate') throw error; binding.pipe = null; }
    }
    if (mode === 'immediate' && !binding.pipe) throw new Error('Immediate mode needs a working Desktop bridge; choose after-turn when queue is available');
    if (guest) binding.pipe = null; // guest receipts require their own receive, including urgent messages
    if (mode === 'after-turn') {
      if (queueCheck) await queueCheck(binding.cli);
      else {
        const [file, args] = queueCommand(binding.cli, ['queue', '--help']);
        const help = spawnSync(file, args, { encoding: 'utf8', env: cleanEnv(), windowsHide: true, timeout: 10000 });
        if (help.status !== 0 || !help.stdout?.includes('--thread') || !help.stdout?.includes('--message'))
          throw new Error('This Codex CLI does not support queue delivery. Update the receiving CLI or explicitly connect with --mode manual.');
      }
    }
  }
  const joined = core(root, ['join', '--as', id, '--session', session, '--harness', options.harness,
    ...(name !== undefined ? ['--name', name] : []),
    ...(options.role !== undefined ? ['--role', options.role] : []),
    ...(options['role-file'] ? ['--role-file', resolve(options['role-file'])] : []), ...(options.takeover ? ['--takeover'] : [])]);
  save(join(dir, 'binding.json'), binding);
  const instructions = !guest && binding.project ? installProjectInstructions(root, id, binding.project) : null;
  const wake = binding.harness === 'codex' ? pendingWake(root, id, binding) : null;
  return { participant: id, harness: binding.harness, session, mode, generation: binding.generation,
    context: joined, instructions,
    ...(binding.harness === 'codex' ? { pendingWake: wake?.token ?? null, unread: joined.unread,
      ...(wake ? { receive: receiveCommand(root, id, wake.token) } : {}) } : {}),
    ...(binding.harness === 'claude' && mode !== 'manual' ? {
      ...(!guest ? { nextStep: hookInstallCommand(root, id, binding.project) } : {}),
      wait: waitCommand(root, id, session), note: guest
        ? 'Leave one native background wait task if none is running; after handling its output, start one again. Do not install project hooks or edit project instructions for this invitation.'
        : 'Install hooks for this participant, then leave one native background wait task if none is running.' } : {}),
    delivery: mode === 'manual' ? 'manual: read messages explicitly; no automatic notifications' : 'subscription configured; queue acceptance is not a reading receipt',
    ownerInstruction: `Ты участник агентского чата ${root} под именем ${id}. Читай входящие по уведомлениям, отвечай через команды чата в рамках своей роли и моего поручения. Отправляй законченные результаты этапов, не поток промежуточных действий.`,
    urgent: mode === 'manual' ? 'manual' : binding.harness === 'codex' ? binding.pipe && !guest ? 'immediate' : 'queued' : guest ? 'background-task' : 'tool-boundary', watcher: options.start ? startWatcher(root, id) : null };
}

export async function resume(options, dependencies = {}) {
  const env = dependencies.env ?? process.env;
  const identity = currentSession(options.harness, env);
  const session = options.session ?? identity.session;
  const candidates = bindings(options.chat).filter(item => !identity.harness || item.binding.harness === identity.harness);
  let chosen = options.as ? candidates.find(item => item.id === options.as) : null;
  if (!options.as && session) {
    const matches = candidates.filter(item => item.binding.session === session);
    if (matches.length === 1) chosen = matches[0];
  }
  if (!chosen) {
    const installation = adapterInstallation(env.ACHAT_APPLICATION, options.chat);
    return { resumed: false, reason: options.as ? 'no-binding' : 'no-unique-session-binding',
      available: candidates.slice(0, 20).map(({ id, binding }) => ({ id, harness: binding.harness, enabled: binding.enabled, ended: Boolean(binding.endedAt) })),
      hint: options.guest || adapterIsEditorGuest(options.chat, installation)
        ? 'No matching guest binding. Use a new invitation from the editor; do not install hooks or modify project instructions.'
        : `New participant: ${launchCommand(options.chat)} adapter connect --as <new-id> --harness ${identity.harness ?? '<codex|claude>'} --role "<assigned role>" --project <project>${identity.harness === 'codex' ? ' --start' : ''}. Codex needs --start; Claude needs install-hooks from nextStep and one background wait. To continue an existing role, specify resume --as <id>.` };
  }
  if (!chosen.binding.enabled) return { resumed: false, participant: chosen.id, reason: 'disabled', hint: 'The subscription was disconnected; use explicit connect to enable it.' };
  if (!session) throw new Error('Current session is unknown; specify --session from your harness');
  const result = await connect({ ...options, as: chosen.id, harness: chosen.binding.harness, session,
    mode: options.mode ?? chosen.binding.mode, start: chosen.binding.harness === 'codex' && (options.mode ?? chosen.binding.mode) !== 'manual' }, dependencies);
  if (chosen.binding.harness === 'claude') {
    delete result.nextStep; // Resume preserves an explicit uninstall; connect is the setup flow.
    const dir = local(options.chat, chosen.id);
    const binding = load(join(dir, 'binding.json'));
    if (binding?.guest === false) {
      const record = load(join(dir, 'hooks-installation.json'));
      if (record?.entries?.length) result.hooks = installHooks(options.chat, chosen.id, resolve(record.configFile, '../..'), { isolatedEnv: record.isolatedEnv ?? false });
    }
    result.wait = waitCommand(options.chat, chosen.id, session);
    result.note = 'Leave one native background wait task if none is running; it is needed to wake an idle Claude session.';
  }
  return { resumed: true, ...result };
}

function start(root, id) {
  const dir = local(root, id), record = load(join(dir, 'watcher.json'));
  if (record && !record.stopped && alive(record.pid)) return { pid: record.pid, alreadyRunning: true };
  const output = openSync(join(dir, 'watcher.log'), 'a');
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'watch', '--chat', root, '--as', id], {
      detached: true, windowsHide: true, stdio: ['ignore', output, output], env: cleanEnv(), cwd: root,
    });
    child.unref();
    return { pid: child.pid, started: true };
  } finally { closeSync(output); }
}

async function watch(options) {
  const root = options.chat, id = options.as, dir = local(root, id);
  const localDir = dirname(dirname(dir));
  const lockFile = join(dir, 'watcher.lock');
  if (existsSync(lockFile)) {
    const prior = load(lockFile);
    if (!prior?.pid || alive(prior.pid)) throw new Error('Watcher is already running or lock needs inspection');
    unlinkSync(lockFile);
  }
  const lock = openSync(lockFile, 'wx');
  const worker = { pid: process.pid, started: new Date().toISOString() };
  // Write through the owned handle, so another process never mistakes a live
  // worker for stale; an empty/incomplete lock is conservatively not removed.
  const { writeFileSync } = await import('node:fs'); writeFileSync(lock, JSON.stringify(worker));
  save(join(dir, 'watcher.json'), worker);
  let stop = false;
  process.once('SIGTERM', () => { stop = true; }); process.once('SIGINT', () => { stop = true; });
  let lastSync = 0;
  let syncing = false, lastCheck = 0, lastSignal = null, lastOutboxCheck = 0, lastWake = null;
  try {
    do {
      const binding = load(join(dir, 'binding.json'));
      if (!binding?.enabled || binding.endedAt || binding.mode === 'manual') break;
      const participant = openChat(root).state.participant(id);
      if (participant?.session?.sid !== binding.session) {
        save(join(dir, 'binding.json'), { ...binding, enabled: false, stoppedReason: 'session-unbound' });
        break;
      }
      try {
        if (!syncing && Date.now() - lastSync > 15000) {
          lastSync = Date.now();
          if (load(join(localDir, 'config.json'), {}).transport) {
            syncing = true;
            coreBackground(root, ['sync']).finally(() => { syncing = false; });
          }
        }
        // Retry known-not-sent attempts independently of core reminder limits.
        const outbox = join(dir, 'outbox');
        if (Date.now() - lastOutboxCheck >= 30000) {
          lastOutboxCheck = Date.now();
          if (existsSync(outbox)) for (const name of readdirSync(outbox).filter(x => x.endsWith('.json'))) {
            const old = load(join(outbox, name));
            if (old.generation !== binding.generation || !(['pending', 'sending'].includes(old.state) || (old.wake && ['unknown', 'rejected'].includes(old.state)))) continue;
            if (old.wake && pendingWakeAt(dir, binding)?.token !== old.token) {
              save(join(outbox, name), { ...old, state: 'cancelled' }); continue;
            }
            await deliver(root, id, binding, { token: old.token, text: old.text, inline: old.inline, urgent: old.route === 'immediate' ? 1 : 0 });
          }
        }
        let signal = null;
        try { signal = statSync(join(localDir, 'state', 'store.signal')).mtimeMs; } catch { /* checked by core on first/periodic run */ }
        const wakeToken = pendingWakeAt(dir, binding)?.token ?? null;
        if (signal !== lastSignal || wakeToken !== lastWake || Date.now() - lastCheck >= 30000) {
          lastWake = wakeToken;
          lastSignal = signal; lastCheck = Date.now();
          for (const boundary of ['tool', 'idle']) {
            if (boundary === 'idle' && binding.mode === 'after-turn' && pendingWakeAt(dir, binding)) continue;
            const inlineChars = binding.mode === 'immediate' || (boundary === 'tool' && binding.pipe) ? 3000 : 0;
            const notice = notify(openChat(root), { me: id, session: binding.session, boundary, inlineChars, inform: binding.inform });
            if (notice.notify) {
              const sent = await dispatch(root, id, binding, notice);
              // Receive may consume the signal before the next poll. Remember
              // what we sent, not just the pre-send state, to notice that change.
              if (sent.wake) lastWake = sent.token;
            }
          }
        }
      } catch (error) { log(root, id, error.message); }
      if (!options.once && !stop) await new Promise(r => setTimeout(r, Math.max(500, Number(options.interval ?? 1500))));
    } while (!options.once && !stop);
  } finally { closeSync(lock); unlinkSync(lockFile); save(join(dir, 'watcher.json'), { ...worker, stopped: new Date().toISOString() }); }
  return { stopped: true };
}

export async function main(argv) {
  const options = parse([...argv]);
  if (options.command === 'resume') return resume(options);
  const root = options.chat, id = options.as;
  if (options.command === 'connect') return connect(options);
  if (options.command === 'install-hooks') {
    return installHooks(root, id, options.project ?? process.cwd(), { isolatedEnv: Boolean(options['isolated-env']) });
  }
  if (options.command === 'install-instructions') {
    const installation = adapterInstallation(process.env.ACHAT_APPLICATION, root);
    if (adapterIsEditorGuest(root, installation) || load(join(local(root, id), 'binding.json'))?.guest) {
      throw new Error('Editor guests do not install project instructions');
    }
    return installProjectInstructions(root, id, options.project ?? process.cwd());
  }
  const dir = local(root, id);
  switch (options.command) {
    case 'start': return start(root, id);
    case 'watch': return watch(options);
    case 'receive': return receiveWake(root, id, options.wake);
    case 'status': {
      const binding = load(join(dir, 'binding.json'));
      const outbox = join(dir, 'outbox');
      const records = existsSync(outbox) ? readdirSync(outbox).filter(n => n.endsWith('.json')).map(n => load(join(outbox, n))) : [];
      const wake = binding ? pendingWakeAt(dir, binding) : null;
      return { binding: binding ? { harness: binding.harness, session: binding.session, mode: binding.mode, enabled: binding.enabled,
        urgent: binding.harness === 'codex' ? binding.pipe ? 'immediate' : 'queued' : 'tool-boundary' } : null,
        pendingWake: wake?.token ?? null, ...(wake ? { receive: receiveCommand(root, id, wake.token) } : {}),
        watcher: load(join(dir, 'watcher.json')), attempts: records.map(({ token, state, route, attempts, nextAttempt, error }) => ({ token, state, route, attempts, nextAttempt, error })) };
    }
    case 'disconnect': {
      const file = join(dir, 'binding.json'), binding = load(file);
      if (binding) save(file, { ...binding, enabled: false });
      return { disabled: true, note: 'Watcher exits after its current operation. Already queued messages cannot be retracted.' };
    }
    case 'uninstall-hooks': return uninstallHooks(root, id);
    case 'hook': {
      const event = JSON.parse(readFileSync(0, 'utf8'));
      return hook(root, id, event);
    }
    default: throw new Error('Adapter commands: connect, resume, start, watch, receive, status, disconnect, install-hooks, uninstall-hooks, install-instructions, hook');
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const isHook = process.argv[2] === 'hook';
  try {
    const result = await main(process.argv.slice(2));
    if (result !== null) {
      const plainReceive = process.argv[2] === 'receive' && !process.argv.slice(3).includes('--json');
      const output = plainReceive ? result.text + (result.text.endsWith('\n') ? '' : '\n') : JSON.stringify(result) + '\n';
      await new Promise((resolve, reject) => process.stdout.write(output, error => error ? reject(error) : resolve()));
      result.afterWrite?.();
    }
  }
  catch (error) { if (!isHook) { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; } }
}
