import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { conversationFiles } from '../core/conversation-files.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyHome, homePaths } from './layout.mjs';
import { Store } from '../core/store.mjs';
import { State } from '../core/state.mjs';

export const selectionPath = application => path.join(application, '.local', 'installation.json');
export const transitionPath = application => path.join(application, '.local', 'installation-transition.json');
const release = fileURLToPath(new URL('../..', import.meta.url));

export function validInstallationEntry(relative) {
  return typeof relative === 'string' && /^[A-Za-z0-9._/-]+$/.test(relative)
    && !relative.split('/').some(part => !part || part === '.' || part === '..');
}

export function installationEntry(application, relative) {
  if (!validInstallationEntry(relative)) throw new Error('Invalid relative installation path');
  return path.join(application, relative);
}

export function canonicalPath(file) {
  const absolute = path.resolve(file);
  try { return realpathSync.native(absolute); }
  catch (error) {
    if (error.code !== 'ENOENT' || path.dirname(absolute) === absolute) throw error;
    // A broken link is a different object from an absent path.
    try { lstatSync(absolute); }
    catch (missing) {
      if (missing.code === 'ENOENT') return path.join(canonicalPath(path.dirname(absolute)), path.basename(absolute));
      throw missing;
    }
    throw error;
  }
}

export function sameInstallationPath(a, b) {
  return typeof a === 'string' && typeof b === 'string' && path.relative(a, b) === '';
}

function recheckEditor(selection, home) {
  if (selection.editorStatus !== 'bound' || !sameInstallationPath(canonicalPath(home), selection.editorHome)) {
    throw new Error('This Editor is not bound to the selected installation');
  }
  const found = classifyHome(home);
  if (found.state !== 'ready') throw new Error(`Editor storage.json is not ready: ${found.reason ?? home}`);
  if (found.rootId !== selection.editorRootId) throw new Error('Editor rootId differs from the selected installation');
}

function currentInstallation(application) {
  application = realpathSync.native(application);
  try {
    lstatSync(transitionPath(application));
    throw new Error('Installation transition requires completion before launching');
  }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const selection = JSON.parse(readFileSync(selectionPath(application), 'utf8'));
  if (!sameInstallationPath(realpathSync.native(installationEntry(application, selection.app)), realpathSync.native(release))
      || !sameInstallationPath(realpathSync.native(installationEntry(application, selection.node)), realpathSync.native(process.execPath))) {
    throw new Error('Process release and runtime differ from the selected installation');
  }
  return { application, selection };
}

export function editorInstallation(application, home) {
  if (!application) return null; // Source runs and tests can open an uninstalled Editor.
  const active = currentInstallation(application);
  if (active.selection.dataScope !== 'editor') throw new Error('The selected installation is standalone');
  recheckEditor(active.selection, home);
  return { application: active.application, home: active.selection.editorHome, rootId: active.selection.editorRootId,
    ...([2,3].includes(active.selection.editorMailLayout) ? {editorMailLayout:active.selection.editorMailLayout} : {}) };
}

/** An explicit adapter entry is either verified or refused before applying its role. */
export function adapterInstallation(application, root) {
  if (!application) return null;
  const active = currentInstallation(application);
  const conversation = canonicalPath(root);
  if (active.selection.dataScope === 'standalone') {
    if (!sameInstallationPath(active.application, conversation)) throw new Error('Conversation is outside the selected standalone installation');
    return { application: active.application, dataScope: 'standalone' };
  }
  if (active.selection.dataScope !== 'editor') throw new Error('The selected installation has no data scope');
  const selection = active.selection;
  recheckEditor(selection, selection.editorHome);
  const projects = homePaths(selection.editorHome).projectsDir;
  const relative = path.relative(projects, conversation);
  const parts = relative.split(path.sep);
  if (parts.length !== 4 || path.isAbsolute(relative) || parts[0].startsWith('.')
      || parts[1] !== 'chats' || parts[2].startsWith('.')) throw new Error('Conversation is outside the selected Editor');
  const project = readDescriptor(path.join(projects, parts[0], 'project.json'));
  const chat = readDescriptor(path.join(path.dirname(conversation), 'chat.json'));
  if (project?.schema !== 1 || !/^p-[a-f0-9]{16}$/.test(project.id ?? '')
      || chat?.schema !== 1 || !/^chat-[a-f0-9]{16}$/.test(chat.id ?? '')
      || chat.conversation?.kind !== 'managed' || chat.conversation?.path !== parts[3]) {
    throw new Error('Descriptors do not confirm the conversation in the selected Editor');
  }
  const store = conversationFiles(conversation).gitDir;
  if (!lstatSync(store).isDirectory() || new Store(store).chatInfo()?.chat_id !== chat.id) {
    throw new Error('Conversation store does not match the selected Editor descriptor');
  }
  return { application: active.application, dataScope: 'editor' };
}

function readDescriptor(file) {
  if (!lstatSync(file).isFile()) throw new Error(`Invalid Editor descriptor: ${file}`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** The in-chat flag remains a guest restriction for source and older callers. */
export function adapterIsEditorGuest(root, installation) {
  if (installation?.dataScope === 'editor') return true;
  const files = conversationFiles(root);
  return new State(files.localDir, files).config().editorManaged === true;
}
