import { createHash } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { adapterFolders, directoryEntries } from '../src/core/prepare-legacy-state.mjs';
import { canonicalPath, sameInstallationPath } from '../src/editor/installation-context.mjs';
import { directConversationFiles, legacy042ConversationFiles, managedConversationFiles, managedHookFiles, managedHookInvocation,
  publishRouteFile, readRouteFile } from '../src/editor/managed-routes.mjs';

export const encodeJson = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
export const fileHash = bytes => bytes === null ? null : createHash('sha256').update(bytes).digest('hex');

export function plannedFile(file, before, after) {
  return { file, before: fileHash(before), after: after === null ? null : Buffer.from(after).toString('base64') };
}

export function plannedJson(file, before, value, json) {
  return { file, before: fileHash(before), expected: fileHash(encodeJson(value)), json };
}

function installedPaths(target, relative, entry) {
  const folder = path.join(target, relative);
  return (directoryEntries(folder, { optional: true }) ?? []).flatMap(dir => {
    if (!dir.isDirectory()) return [];
    const file = path.join(folder, dir.name, entry);
    try { return lstatSync(file).isFile() ? [file] : []; }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  });
}

function legacyRoutes(target, selections) {
  const runtimes = new Set(selections.flatMap(value => value?.node ? [path.join(target, value.node)] : []));
  for (const entry of ['node.exe', 'bin/node']) for (const file of installedPaths(target, '.local/runtime', entry)) runtimes.add(file);
  const cli = installedPaths(target, 'app/releases', 'src/cli/achat.mjs');
  const legacy042 = path.join(target, 'app', 'releases', '0.4.2', 'src', 'cli', 'achat.mjs');
  return [...runtimes].flatMap(node => cli.flatMap(entry => entry === legacy042
    ? [directConversationFiles(node, entry), legacy042ConversationFiles(node, entry)]
    : [directConversationFiles(node, entry)]));
}

function ownFiles(root, generated, legacy = []) {
  return Object.entries(generated).map(([name, text]) => {
    const file = path.join(root, name);
    const previous = readRouteFile(file);
    if (previous && ![text, ...legacy.map(template => template[name])].some(expected => previous.equals(Buffer.from(expected)))) {
      throw new Error(`Unrecognised managed route: ${file}`);
    }
    return plannedFile(file, previous, text);
  });
}

function hookRecords(roots) {
  return roots.flatMap(({ root }) => adapterFolders(root).flatMap(folder => {
    const ownership = path.join(folder, 'hooks-installation.json');
    const bytes = readRouteFile(ownership);
    if (!bytes) return [];
    const record = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(record?.entries)) throw new Error(`Invalid hook ownership: ${ownership}`);
    if (!record.entries.length) return [];
    const bindingBytes = readRouteFile(path.join(folder, 'binding.json'));
    const binding = bindingBytes && JSON.parse(bindingBytes.toString('utf8'));
    if (binding?.harness !== 'claude' || typeof binding.project !== 'string' || typeof record.configFile !== 'string'
        || !path.isAbsolute(binding.project) || !path.isAbsolute(record.configFile)
        || !sameInstallationPath(path.join(binding.project, '.claude', 'settings.local.json'), record.configFile)) {
      throw new Error(`Unverified hook configuration: ${ownership}`);
    }
    const configFile = canonicalPath(record.configFile);
    if (!sameInstallationPath(configFile, record.configFile)) throw new Error(`Redirected hook configuration: ${ownership}`);
    return [{ root, id: path.basename(folder), ownership, bytes, record, configFile }];
  }));
}

const hookEvents = new Set(['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'Stop', 'PostToolUse']);

function releaseEntry(target, file, tail) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  const parts = path.relative(path.join(target, 'app', 'releases'), file).split(path.sep);
  return /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(parts[0]) && tail.includes(parts.slice(1).join('/'));
}

function migratedGroup(target, item, entry) {
  const { root, id } = item;
  if (!hookEvents.has(entry?.event) || !Array.isArray(entry.group?.hooks) || entry.group.hooks.length !== 1) {
    throw new Error(`Unsupported hook ownership: ${item.ownership}`);
  }
  const hook = entry.group.hooks[0];
  const args = hook.args;
  const managed = managedHookInvocation(root, id);
  const direct = Array.isArray(args) && args.length === 6 && releaseEntry(target, args[0], ['src/adapters/cli.mjs'])
    && isDeepStrictEqual(args.slice(1), ['hook', '--chat', root, '--as', id])
    && /^node(?:\.exe)?$/i.test(path.basename(hook.command ?? '')) && path.isAbsolute(hook.command ?? '');
  const isolated = process.platform === 'win32' ? hook.command === managed.command && Array.isArray(args) && args.length === 9
    && isDeepStrictEqual(args.slice(0, 4), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'])
    && releaseEntry(target, args[4], ['bootstrap/hook.ps1']) && isDeepStrictEqual(args.slice(5), ['-Chat', root, '-Agent', id])
    : hook.command === '/bin/sh' && Array.isArray(args) && args.length === 3
      && releaseEntry(target, args[0], ['bootstrap/hook.sh']) && isDeepStrictEqual(args.slice(1), [root, id]);
  if (hook.type !== 'command' || (!direct && !isolated && (hook.command !== managed.command || !isDeepStrictEqual(args, managed.args)))) {
    throw new Error(`Unrecognised owned hook invocation: ${item.ownership}`);
  }
  return { ...entry.group, hooks: [{ ...hook, ...managed }] };
}

export function planManagedRoutes(target, roots, selection, previous) {
  const editor = selection.dataScope === 'editor';
  const legacy = editor && roots.length ? legacyRoutes(target, [previous, previous?.previous, selection]) : [];
  const context = { application: target, home: selection.editorHome, rootId: selection.editorRootId };
  const files = editor ? roots.flatMap(({ root }) => ownFiles(root, managedConversationFiles(context), legacy)) : [];
  const records = transitionHookRecords(roots);
  for (const root of new Set(records.map(record => record.root))) files.push(...ownFiles(root, managedHookFiles()));
  const configs = new Map(), ownershipFiles = [];
  for (const item of records) {
    const { configFile, record: { entries } } = item;
    if (new Set(entries.map(entry => entry?.event)).size !== entries.length) throw new Error(`Duplicate managed hook ownership in ${item.ownership}`);
    if (!configs.has(configFile)) {
      const bytes = readRouteFile(configFile);
      if (!bytes) throw new Error(`Missing managed hook settings: ${configFile}`);
      configs.set(configFile, { bytes, value: JSON.parse(bytes.toString('utf8')), patches: [] });
    }
    const { value, patches } = configs.get(configFile);
    const updated = entries.map(entry => {
      const group = migratedGroup(target, item, entry);
      const groups = value?.hooks?.[entry.event];
      if (!Array.isArray(groups)) throw new Error(`Missing managed hook event in ${configFile}`);
      const indices = groups.flatMap((current, index) => isDeepStrictEqual(current, entry.group) ? [index] : []);
      if (indices.length !== 1 || (!isDeepStrictEqual(group, entry.group) && groups.some(current => isDeepStrictEqual(current, group)))) {
        throw new Error(`Missing or ambiguous managed hook in ${configFile} for ${item.id}`);
      }
      groups[indices[0]] = group;
      patches.push({ event: entry.event, index: indices[0], group });
      return { ...entry, group };
    });
    ownershipFiles.push(plannedJson(item.ownership, item.bytes, { ...item.record, entries: updated }, { entries: updated }));
  }
  for (const [file, { bytes, value, patches }] of configs) files.push(plannedJson(file, bytes, value, { hooks: patches }));
  return [...files, ...ownershipFiles];
}

export function verifyRoutePlan(target, roots, files) {
  const allowed = new Set(['chat.ps1', 'chat.cmd', 'chat.sh', 'editor.cmd', 'editor.sh', '.local/config.json'].map(file => path.join(target, file)));
  for (const { root } of roots) for (const name of ['chat.ps1', 'chat.sh', 'hook.ps1', 'hook.sh']) allowed.add(path.join(root, name));
  for (const item of transitionHookRecords(roots)) { allowed.add(item.ownership); allowed.add(item.configFile); }
  const paths = new Set();
  return files.map(entry => {
    if (!allowed.has(entry.file) || paths.has(entry.file)) throw new Error(`Unexpected path in installation plan: ${entry.file}`);
    paths.add(entry.file);
    const before = readRouteFile(entry.file);
    const current = fileHash(before);
    let after = null, expected = entry.expected;
    if (!entry.json) {
      after = entry.after === null ? null : Buffer.from(entry.after, 'base64');
      expected = fileHash(after);
    }
    if (current !== entry.before && current !== expected) throw new Error(`A planned installation file changed: ${entry.file}`);
    if (entry.json && current !== expected) {
      after = applyJsonPlan(entry, before);
      if (fileHash(after) !== expected) throw new Error(`Invalid planned JSON content: ${entry.file}`);
    }
    return { file: entry.file, after, current, expected };
  });
}

function applyJsonPlan(entry, before) {
  const value = before === null ? {} : JSON.parse(before.toString('utf8'));
  const { launcher, entries, hooks } = entry.json;
  if (typeof launcher === 'string') value.launcher = launcher;
  else if (Array.isArray(entries)) value.entries = entries;
  else if (Array.isArray(hooks)) for (const { event, index, group } of hooks) {
    if (!hookEvents.has(event) || !Number.isSafeInteger(index) || index < 0 || !Array.isArray(value.hooks?.[event])
        || index >= value.hooks[event].length) throw new Error(`Invalid planned hook group: ${entry.file}`);
    value.hooks[event][index] = group;
  }
  else throw new Error(`Unknown JSON plan: ${entry.file}`);
  return encodeJson(value);
}

function transitionHookRecords(roots) {
  const records = hookRecords(roots);
  if (records.length && roots.some(root => root.id)) throw new Error(`Editor guests cannot own project hooks. Inspect before switching: ${records[0].ownership}`);
  return records;
}

export function applyRoutePlan(files, afterFile) {
  for (const { file, after, current, expected } of files) {
    if (current === expected) continue;
    if (fileHash(readRouteFile(file)) !== current) throw new Error(`A planned installation file changed: ${file}`);
    if (after === null) unlinkSync(file);
    else publishRouteFile(file, after);
    afterFile?.(file);
  }
}
