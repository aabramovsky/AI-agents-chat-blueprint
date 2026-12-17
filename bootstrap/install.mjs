import { readFileSync, writeFileSync, mkdirSync, lstatSync, existsSync, copyFileSync, renameSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { writeAtomic } from '../src/core/atomic-file.mjs';
import { canonicalPath, installationEntry, sameInstallationPath, selectionPath, transitionPath, validInstallationEntry } from '../src/editor/installation-context.mjs';
import { readRouteFile } from '../src/editor/managed-routes.mjs';
import { applyRoutePlan, encodeJson, fileHash, planManagedRoutes, plannedFile, plannedJson, verifyRoutePlan } from './route-transition.mjs';
import { editorBindingResult, finishEditorBinding, finishWithCleanup, holdTransitionData, transitionScope } from './transition-data.mjs';
import { assertRuntimeIdle } from './runtime-processes.mjs';
import { checkMailLinks, finishEditorMail, mailLayoutOf, prepareEditorMail, reserveEditorMail } from './editor-mail.mjs';
import { requireReceiptRuntime } from '../src/core/keyed-participants.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function inside(root, file) {
  if (typeof file !== 'string' || !file || file.includes('\\') || file.split('/').some(x => x === '..' || x === '.' || !x)) throw new Error(`Invalid package path: ${file}`);
  const dest = resolve(root, file);
  if (isAbsolute(relative(root, dest)) || relative(root, dest).startsWith('..')) throw new Error('Path escapes installation');
  return dest;
}
function atomicJson(file, data) {
  writeAtomic(file, encodeJson(data), { mode: 0o600 });
}
function planLaunchers(target, app, previous) {
  const hashes = {}, files = [];
  for (const name of ['chat.ps1', 'chat.cmd', 'chat.sh', 'editor.cmd', 'editor.sh']) {
    const file = join(target, name);
    const before = readRouteFile(file), after = readRouteFile(join(app, 'bootstrap', name));
    if (after === null) {
      if (before && fileHash(before) === previous?.launchers?.[name]) files.push(plannedFile(file, before, null));
    } else {
      const oldHash = fileHash(before), newHash = fileHash(after);
      if (before && oldHash !== newHash && oldHash !== previous?.launchers?.[name]) throw new Error(`Locally changed launcher: ${name}`);
      hashes[name] = newHash;
      files.push(plannedFile(file, before, after));
    }
  }
  return { hashes, files };
}
function parse(args) {
  const result = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--rollback') result.rollback = true;
    else if (args[i] === '--finalize-editor') result.finalize = true;
    else if (['--target', '--package', '--node', '--data-scope', '--editor-home', '--expected-version', '--operation', '--language'].includes(args[i]) && args[i + 1]) result[args[i++].slice(2)] = args[i];
    else throw new Error(`Unknown installer argument ${args[i]}`);
  }
  if (!result.target) throw new Error('--target is required');
  return result;
}
function verifyRelease(root, manifest) {
  if (manifest.editorMailLayout !== undefined && ![2,3].includes(manifest.editorMailLayout)) throw new Error('Unknown Editor mail layout');
  if (manifest.editorMailLayout===3) requireReceiptRuntime();
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(manifest.version) || !Array.isArray(manifest.files) || !manifest.files.length) throw new Error('Invalid release manifest');
  const paths = new Set();
  for (const file of manifest.files) {
    if (paths.has(file.path) || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error('Invalid/duplicate manifest entry');
    paths.add(file.path);
    if (hash(readFileSync(inside(root, file.path))) !== file.sha256) throw new Error(`Package checksum mismatch: ${file.path}`);
  }
  if (!paths.has('src/cli/achat.mjs') || !paths.has('runtime-lock.json')) throw new Error('Incomplete release');
  if (manifest.editorMailLayout===3 && !paths.has('src/core/keyed-participants.mjs')) throw new Error('Missing Editor receipt storage');
}
export function install(options, hooks = {}) {
  const target = canonicalPath(options.target);
  mkdirSync(join(target, '.local'), { recursive: true });
  if (!lstatSync(join(target, '.local')).isDirectory()) throw new Error('Installation .local must be a directory in Target');
  const marker = selectionPath(target), journal = transitionPath(target);
  const lock = join(target, '.local', 'install.lock');
  let lockFd;
  try { lockFd = openSync(lock, 'wx'); } catch { throw new Error(`Installation in progress or interrupted: ${lock}. Inspect before removing this lock.`); }
  return finishWithCleanup(() => {
    writeFileSync(lockFd, JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
    const selectionBytes = readRouteFile(marker), journalBytes = readRouteFile(journal);
    const current = selectionBytes && JSON.parse(selectionBytes.toString('utf8'));
    const existing = journalBytes && JSON.parse(journalBytes.toString('utf8'));
    if (options.finalize) {
      if (options.rollback || existing) throw new Error('Complete the installation transition before finalizing Editor');
      return { target, version: current?.version, ...finishEditorBinding(current, options, bound => {
        hooks.beforeIdentity?.();
        atomicJson(marker, bound);
        hooks.afterIdentity?.();
      }) };
    }
    const rollback = Boolean(options.rollback);
    if (existing && (existing.schema !== 1 || existing.rollback !== rollback || !Array.isArray(existing.files) || !Array.isArray(existing.roots))) {
      throw new Error('An unfinished installation can only resume the same operation');
    }
    const previous = existing ? existing.previous : current;
    const scope = transitionScope(target, previous, options);
    if (existing) assertSamePlan(existing, scope, selectionBytes);
    const pending = previous?.editorStatus === 'pending' ? previous : null;
    const staged = rollback ? null : stageRelease(target, options, pending);
    if (pending) return { target, version: pending.version, ...editorBindingResult(pending, options.language) };
    const effectiveScope = existing?.scope ?? scope;
    function verifyTarget(desired) {
      if (existing && (existing.releaseHash !== desired.releaseHash
          || Object.entries(desired.release).some(([key, value]) => existing.selection[key] !== value))) {
        throw new Error('The release or runtime differs from the unfinished installation');
      }
    }
    const editor = effectiveScope.dataScope === 'editor';
    const resuming = existing?.mail !== undefined;
    if (resuming && (!editor || !staged?.release.editorMailLayout || !previous || effectiveScope.editorStatus !== 'bound')) {
      throw new Error('Unexpected Editor mail transition');
    }
    const data = holdTransitionData(target, effectiveScope, { rollback, resumeMail: resuming ? roots => {
      verifyTarget(staged);
      if (JSON.stringify(roots) !== JSON.stringify(existing.roots)) throw new Error('The installation plan no longer matches the data roots');
      assertRuntimeIdle(target,previous);
      finishEditorMail(roots,existing.mail,hooks,true,staged.release.editorMailLayout);
    } : null });
    const result = finishWithCleanup(() => {
      const desired = staged ?? previousRelease(target, previous);
      if (!resuming) verifyTarget(desired);
      const layout = desired.release.editorMailLayout ?? 1;
      if (editor && previous?.editorMailLayout > layout) throw new Error('This release cannot open the isolated Editor conversations');
      const changedRoots = editor ? data.roots.filter(({root}) => mailLayoutOf(root)!==layout) : [];
      const migrate = changedRoots.length > 0;
      if (existing?.mailStage !== undefined && !migrate) throw new Error('Unexpected Editor mail staging plan');
      if (migrate && (layout===1 || rollback || !previous || resuming)) throw new Error('Incompatible Editor conversation layout');
      const plan = existing ?? buildPlan(target, desired, previous, selectionBytes, effectiveScope, data.roots, rollback);
      if (JSON.stringify(data.roots) !== JSON.stringify(plan.roots)) throw new Error('The installation plan no longer matches the data roots');
      const files = verifyRoutePlan(target, data.roots, plan.files);
      if (migrate) checkMailLinks(changedRoots,layout);
      if (!existing) atomicJson(journal, plan);
      if (!resuming && previous && (previous.version !== plan.selection.version || migrate)) {
        // The transition journal closes the managed launchers. A refusal here
        // must leave a fresh installation attempt usable on the prior version.
        try { assertRuntimeIdle(target, previous); }
        catch (error) {
          if (!existing && readRouteFile(journal)?.equals(encodeJson(plan))) {
            unlinkSync(journal);
            if (error.code === 'ACHAT_RUNTIME_BUSY' && readRouteFile(journal) === null
                && fileHash(readRouteFile(marker)) === plan.selectionBefore) error.cleanDeferral = true;
          }
          throw error;
        }
      }
      if (rollback) data.prepare();
      applyRoutePlan(files, hooks.afterRouteFile);
      data.verify();
      if (migrate) {
        // Record ownership before the first file copy, even if a later
        // chat fails or the completed inventory cannot be published.
        if (plan.mailStage === undefined) {
          plan.mailStage = reserveEditorMail(data.roots,layout);
          atomicJson(journal,plan);
        }
        plan.mail = prepareEditorMail(data.roots,plan.mailStage,layout);
        delete plan.mailStage;
        atomicJson(journal,plan);
        hooks.afterMailCopy?.();
        // A direct 0.13.0 command could have started during a long copy.
        // Keep the journal (routes are already updated) until a clean retry.
        assertRuntimeIdle(target,previous);
        data.switchMail(() => finishEditorMail(data.roots,plan.mail,hooks,false,layout));
        data.verify();
      }
      const finalSelection = encodeJson(plan.selection);
      if (fileHash(readRouteFile(marker)) !== fileHash(finalSelection)) {
        if (fileHash(readRouteFile(marker)) !== plan.selectionBefore) throw new Error('Installation selection changed during transition');
        writeAtomic(marker, finalSelection, { mode: 0o600 });
        hooks.afterSelection?.();
      }
      if (fileHash(readRouteFile(marker)) !== fileHash(finalSelection)
          || verifyRoutePlan(target, data.roots, plan.files).some(file => file.current !== file.expected)) {
        throw new Error('Cannot confirm the finished installation transition');
      }
      if (!rollback) installationReadme(target);
      return { target, version: plan.selection.version, ...(rollback ? { rollback: true } : { node: desired.nodeVersion, platform: plan.selection.platform }),
        ...editorBindingResult(plan.selection, options.language) };
    }, data.release);
    unlinkSync(journal);
    return result;
  }, () => {
    try { closeSync(lockFd); unlinkSync(lock); }
    catch (error) { throw new Error(`Could not release installation lock ${lock}: ${error.message}`, { cause: error }); }
  });
}

function assertSamePlan(plan, scope, selectionBytes) {
  if (scope.dataScope !== plan.scope?.dataScope || scope.editorHome !== plan.scope?.editorHome
      || scope.editorRootId !== plan.scope?.editorRootId || scope.editorStatus !== plan.scope?.editorStatus) {
    throw new Error('The data scope differs from the unfinished installation');
  }
  const current = fileHash(selectionBytes);
  if (current !== plan.selectionBefore && current !== fileHash(encodeJson(plan.selection))) throw new Error('Selection differs from the unfinished installation');
}

function previousRelease(target, previous) {
  if (!previous?.previous) throw new Error('No previous installation to restore');
  const { schema, version, app, node: savedNode, nodeSha256, platform } = previous.previous;
  // The old runtime link may have been redirected while the newer release
  // was active. Equal executable bytes do not establish ownership.
  const node = runtimeName(target, installationEntry(target, savedNode));
  if (!launcherName(app)) throw new Error(`Invalid relative installation path: ${app}`);
  const dir = inside(target, app);
  const bytes = readFileSync(join(dir, 'release.json'));
  const manifest = JSON.parse(bytes);
  if (version !== manifest.version) throw new Error('Previous release does not match its selection');
  verifyRelease(dir, manifest);
  if (hash(readFileSync(inside(target, node))) !== nodeSha256) throw new Error('Previous runtime checksum mismatch');
  return { release: { schema, version, app, node, nodeSha256, platform, ...mailLayout(manifest) }, dir, releaseHash: hash(bytes) };
}

function mailLayout(manifest) {
  return manifest.editorMailLayout ? {editorMailLayout:manifest.editorMailLayout} : {};
}

// Older chat.sh and hook.sh reject even embedded double dots. Keep the
// reader compatible with existing selections so they can still be upgraded.
function launcherName(name) {
  return validInstallationEntry(name) && !name.includes('..');
}

function runtimeName(target, executable, suppliedRoot = target) {
  const actual = canonicalPath(executable);
  const physical = relative(target, actual).split(sep).join('/');
  inside(target, physical);
  if (launcherName(physical)) return physical;
  // A link can provide a portable name for a directory with spaces.
  const supplied = relative(suppliedRoot, executable).split(sep).join('/');
  if (launcherName(supplied) &&
      sameInstallationPath(canonicalPath(join(target, supplied)), actual)) return supplied;
  throw new Error(`Invalid relative installation path: ${physical}`);
}

function stageRelease(target, options, pending) {
  const source = resolve(options.package ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
  const bytes = readFileSync(join(source, 'release.json'));
  const manifest = JSON.parse(bytes);
  verifyRelease(source, manifest);
  const runtime = JSON.parse(readFileSync(join(source, 'runtime-lock.json'), 'utf8'));
  const platform = `${process.platform}-${process.arch}`;
  if (process.version !== runtime.version || !runtime.platforms[platform]) throw new Error(`Installer must use pinned ${runtime.version}, got ${process.version}/${process.arch}`);
  const node = runtimeName(target, options.node ?? process.execPath, options.target);
  const nodeSha256 = hash(readFileSync(installationEntry(target, node)));
  if (manifest.editorMailLayout===3 && nodeSha256!==hash(readFileSync(process.execPath)))
    throw new Error('Editor receipt storage requires the same SQLite runtime as the installer');
  const app = `app/releases/${manifest.version}`;
  if (!launcherName(app)) throw new Error(`Invalid relative installation path: ${app}`);
  if (pending && (manifest.version !== pending.version || app !== pending.app || node !== pending.node || nodeSha256 !== pending.nodeSha256)) {
    throw new Error('Complete the pending Editor binding before changing the version');
  }
  const dir = inside(target, app);
  if (existsSync(dir)) {
    const installed = JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8'));
    if (hash(JSON.stringify(installed)) !== hash(JSON.stringify(manifest))) throw new Error('Version already exists with different payload; use a new version');
    verifyRelease(dir, manifest);
  } else {
    const stage = join(target, '.local', `install-${randomUUID()}`);
    mkdirSync(stage);
    for (const file of manifest.files) {
      const dest = inside(stage, file.path);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(inside(source, file.path), dest);
    }
    writeFileSync(join(stage, 'release.json'), bytes);
    verifyRelease(stage, manifest);
    mkdirSync(dirname(dir), { recursive: true });
    renameSync(stage, dir);
  }
  return { release: { schema: 1, version: manifest.version, app, node, nodeSha256, platform, ...mailLayout(manifest) }, dir, releaseHash: hash(bytes), nodeVersion: runtime.version };
}

function buildPlan(target, desired, previous, selectionBytes, scope, roots, rollback) {
  const launchers = planLaunchers(target, desired.dir, previous);
  const selection = { ...desired.release, ...scope, launchers: launchers.hashes,
    previous: previous && previous.version !== desired.release.version ? { ...previous, previous: null } : previous?.previous ?? null };
  const files = [...planManagedRoutes(target, roots, selection, previous), ...launchers.files];
  if (!rollback) {
    const configFile = join(target, '.local', 'config.json');
    const before = readRouteFile(configFile);
    const config = before === null ? {} : JSON.parse(before);
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid local config; preserve and repair it before installation');
    config.launcher = join(target, process.platform === 'win32' ? 'chat.ps1' : 'chat.sh');
    files.push(plannedJson(configFile, before, config, { launcher: config.launcher }));
  }
  return { schema: 1, rollback, scope, roots, previous, selectionBefore: fileHash(selectionBytes),
    releaseHash: desired.releaseHash, selection, files };
}

function installationReadme(target) {
  const readme = join(target, 'README.md');
  if (!existsSync(readme)) writeFileSync(readme,
    '# Agents Chat\n\nThis installation belongs to this project.\n\n'
    + 'Start with `chat.ps1 --help` on Windows or `./chat.sh --help` on Linux/macOS.\n'
    + 'Run `init` once, then `join --as <participant>` and read the participant role.\n'
    + 'The current release is selected in `.local/installation.json`. Its full guide is\n'
    + '`app/releases/<version>/docs/user-guide.md`.\n\n'
    + 'Publish completed results, address only the intended participants, and use topics.\n'
    + 'The Git store transports data only; tools and harness bindings are local.\n');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(install(parse(process.argv.slice(2))))); }
  catch (error) {
    // Both cleanup scopes have finished. Any failure to release locks wraps
    // the original error, so the wrappers will retain their diagnostic files.
    console.error(JSON.stringify({ error: error.message }));
    process.exitCode = error.cleanDeferral && error.code === 'ACHAT_RUNTIME_BUSY' ? 75 : 1;
  }
}
