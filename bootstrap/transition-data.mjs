import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { directoryEntries, lockLegacyState, refuseWatchers } from '../src/core/prepare-legacy-state.mjs';
import { Store } from '../src/core/store.mjs';
import { conversationFiles } from '../src/core/conversation-files.mjs';
import { acquireLock, chatPaths, classifyHome, homePaths, journalRollbackError, occupyHome, projectPaths } from '../src/editor/layout.mjs';
import { canonicalPath, sameInstallationPath } from '../src/editor/installation-context.mjs';
import { readLanguage } from '../src/i18n/language.mjs';
import { readRouteFile } from '../src/editor/managed-routes.mjs';

function contains(parent, child) {
  const part = path.relative(parent, child);
  return !part || (!path.isAbsolute(part) && part !== '..' && !part.startsWith(`..${path.sep}`));
}

export function transitionScope(target, prior, options) {
  const dataScope = options['data-scope'] ?? prior?.dataScope ?? (prior ? null : 'standalone');
  if (!['standalone', 'editor'].includes(dataScope)) throw new Error('Specify --data-scope standalone or editor for an installation without a stored scope');
  if (prior?.dataScope && prior.dataScope !== dataScope) throw new Error('The stored installation data scope cannot be changed by a version transition');
  if (dataScope === 'standalone') {
    if (options['editor-home'] !== undefined) throw new Error('--editor-home requires the editor data scope');
    return { dataScope };
  }
  const requested = options['editor-home'] ?? prior?.editorHome;
  if (!requested) throw new Error('Editor data scope requires --editor-home');
  const editorHome = canonicalPath(requested);
  if (contains(target, editorHome) || contains(editorHome, target)) throw new Error('Application and Editor must be separate directories');
  if (prior?.editorHome && !sameInstallationPath(prior.editorHome, editorHome)) throw new Error('Editor path differs from the stored binding');
  if (prior?.dataScope === 'editor' && !['bound', 'pending'].includes(prior.editorStatus)) throw new Error('Invalid stored Editor binding');
  if (prior?.editorStatus === 'pending') {
    if (options.rollback) throw new Error('Cannot roll back a pending Editor binding');
    return { dataScope, editorHome, editorStatus: 'pending', editorOperation: prior.editorOperation };
  }
  const found = classifyHome(editorHome);
  if (found.state === 'new' && !prior && !options.rollback) {
    return { dataScope, editorHome, editorStatus: 'pending', editorOperation: randomUUID() };
  }
  if (found.state !== 'ready' || !/^[a-f0-9]{32}$/i.test(found.rootId)) throw new Error(`Editor is not ready: ${editorHome}`);
  if (prior?.dataScope === 'editor' && prior.editorRootId !== found.rootId) throw new Error('Editor rootId differs from the stored binding');
  return { dataScope, editorHome, editorStatus: 'bound', editorRootId: found.rootId };
}

function descriptor(file, idPattern) {
  const bytes = readRouteFile(file);
  if (!bytes) throw new Error(`Missing descriptor: ${file}`);
  const value = JSON.parse(bytes.toString('utf8'));
  if (value?.schema !== 1 || !idPattern.test(value.id) || typeof value.name !== 'string' || !value.name.trim()
      || typeof value.createdAt !== 'string' || !value.createdAt) throw new Error(`Invalid descriptor: ${file}`);
  return value;
}

function liveFolders(dir, kind) {
  const removed = kind === 'project' ? /^\.removed-p-[0-9a-f]{16}(?:-|$)/ : /^\.removed-chat-[0-9a-f]{16}(?:-|$)/;
  return directoryEntries(dir).flatMap(entry => {
    if (!entry.isDirectory()) throw new Error(`Unexpected ${kind} entry: ${path.join(dir, entry.name)}`);
    if (removed.test(entry.name)) return [];
    if (entry.name.startsWith('.')) throw new Error(`Unfinished or unknown ${kind}: ${path.join(dir, entry.name)}`);
    return [path.join(dir, entry.name)];
  });
}

function editorRoots(home, descriptorsOnly = false) {
  const projects = new Set(), chats = new Set();
  const found = [];
  for (const folder of liveFolders(homePaths(home).projectsDir, 'project')) {
    const project = projectPaths(folder);
    const projectRecord = descriptor(project.file, /^p-[0-9a-f]{16}$/);
    if (projects.has(projectRecord.id) || !Array.isArray(projectRecord.paths)) throw new Error(`Unknown or duplicate project at ${folder}`);
    projects.add(projectRecord.id);
    for (const dir of liveFolders(project.chatsDir, 'chat')) {
      const chat = descriptor(chatPaths(dir).file, /^chat-[0-9a-f]{16}$/);
      if (chats.has(chat.id) || chat.conversation?.kind !== 'managed'
          || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(chat.conversation.path ?? '')) throw new Error(`Unknown or duplicate chat at ${dir}`);
      chats.add(chat.id);
      const root = chatPaths(dir, chat.conversation.path).conversationDir;
      directoryEntries(root);
      if (!descriptorsOnly) {
        const {gitDir} = conversationFiles(root);
        directoryEntries(gitDir);
        if (new Store(gitDir).chatInfo()?.chat_id !== chat.id) throw new Error(`Store does not belong to the described chat: ${root}`);
      }
      found.push({ root, id: chat.id });
    }
  }
  return found.sort((a, b) => a.root < b.root ? -1 : Number(a.root !== b.root));
}

function assertIdentity(scope) {
  readRouteFile(homePaths(scope.editorHome).storageFile);
  readRouteFile(homePaths(scope.editorHome).guardFile);
  const found = classifyHome(scope.editorHome);
  if (!sameInstallationPath(canonicalPath(scope.editorHome), scope.editorHome) || found.state !== 'ready' || found.rootId !== scope.editorRootId) {
    throw new Error('Editor identity changed during installation');
  }
  return found;
}

/** Preserve the failure that started cleanup, together with any failure to release. */
export function finishWithCleanup(operation, cleanup) {
  let result;
  try { result = operation(); }
  catch (error) {
    try { cleanup(); }
    catch (failure) { throw new AggregateError([error, failure], `${error.message}\n${failure.message}`, { cause: error }); }
    throw error;
  }
  cleanup();
  return result;
}

function confirmReleased(locks) {
  const failures = [];
  for (const lock of locks.toReversed()) {
    try {
      const result = lock.release();
      if (!result.released) failures.push(result.error);
    } catch (error) { failures.push(error); }
  }
  // A release can leave a different owner in place. A version switch requires an absent path.
  for (const lock of locks) {
    try {
      lstatSync(lock.path);
      failures.push(new Error(`Lock path remains occupied: ${lock.path}`));
    } catch (error) {
      if (error.code !== 'ENOENT') failures.push(new Error(`Cannot confirm absence of lock ${lock.path}: ${error.message}`, { cause: error }));
    }
  }
  if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('\n'), { cause: failures[0] });
}

export function holdTransitionData(target, scope, { rollback = false, resumeMail } = {}) {
  const editor = scope.dataScope === 'editor';
  if (editor && scope.editorStatus === 'pending') {
    const verify = () => {
      if (classifyHome(scope.editorHome).state !== 'new' || !sameInstallationPath(canonicalPath(scope.editorHome), scope.editorHome)) {
        throw new Error('Pending Editor is no longer an empty directory. Diagnose its identity before retrying.');
      }
    };
    verify();
    return { roots: [], verify, prepare() {}, release() {} };
  }
  const held = [];
  const release = () => confirmReleased(held);
  try {
    if (editor) {
      directoryEntries(homePaths(scope.editorHome).runDir);
      held.push(acquireLock(homePaths(scope.editorHome).lockDir, { waitMs: 0 }));
      const found = assertIdentity(scope);
      if (rollback && found.layout >= 2) throw journalRollbackError(readLanguage(scope.editorHome));
      if (resumeMail) resumeMail(editorRoots(scope.editorHome,true));
    }
    const roots = editor ? editorRoots(scope.editorHome) : [{ root: target }];
    const outer = held.length;
    const lockStates = () => roots.map(({ root }) => {
      refuseWatchers(root);
      return lockLegacyState(root, { optional: !editor, hold: lock => held.push(lock) });
    });
    let states = lockStates();
    return {
      roots, release,
      switchMail(operation) {
        if (!editor) throw new Error('Expected an Editor installation');
        // Keep the outer Editor lock. The old state locks must be released
        // at the old paths before their parent directories are retired.
        confirmReleased(held.splice(outer));
        operation();
        states = lockStates();
      },
      prepare() { for (const state of states) state.prepare(); },
      verify() {
        if (editor) {
          assertIdentity(scope);
          if (JSON.stringify(editorRoots(scope.editorHome)) !== JSON.stringify(roots)) throw new Error('Editor conversations changed during installation');
        }
        for (const { root } of roots) refuseWatchers(root);
        for (const state of states) state.verify();
      },
    };
  } catch (error) { return finishWithCleanup(() => { throw error; }, release); }
}

export function finishEditorBinding(selection, options, publish) {
  if (selection?.dataScope !== 'editor' || !['pending', 'bound'].includes(selection.editorStatus)
      || selection.version !== options['expected-version'] || !options.operation || selection.editorOperation !== options.operation
      || !options['editor-home'] || !sameInstallationPath(canonicalPath(options['editor-home']), selection.editorHome)) {
    throw new Error('This finalizer does not match the selected Editor operation');
  }
  const language = options.language;
  let created = false;
  let held;
  return finishWithCleanup(() => {
    if (selection.editorStatus === 'pending') {
      if (classifyHome(selection.editorHome).state !== 'new') throw new Error('Pending Editor already contains data. Diagnose its identity before retrying.');
      const prepared = occupyHome(selection.editorHome, { language });
      held = prepared.lock;
      if (!prepared.created) throw new Error('Editor was created by another process during finalization');
      created = true;
      selection = { ...selection, editorStatus: 'bound', editorRootId: prepared.rootId };
      assertIdentity(selection);
      publish(selection);
    } else {
      held = acquireLock(homePaths(selection.editorHome).lockDir, { waitMs: 0 });
      assertIdentity(selection);
    }
    return editorBindingResult(selection, language, created);
  }, () => { if (held) confirmReleased([held]); });
}

export function editorBindingResult(selection, language, created = false) {
  if (selection.dataScope !== 'editor') return {};
  const info = { editorHome: selection.editorHome, editorStatus: selection.editorStatus, editorOperation: selection.editorOperation };
  if (info.editorStatus === 'pending') return info;
  const current = readLanguage(info.editorHome);
  return { ...info, home: info.editorHome, created, language: current,
    ...(language && (!created || language !== current) ? { languagePreserved: true } : {}) };
}
