import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  copyFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homePaths } from "../layout.mjs";
import { DEFAULT_THEME, themeById } from "../ui/themes.js";
import { readLanguage, t } from "../../i18n/node.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
/** The only catalog entries the native window receives: its own labels and the messages of its own errors. */
export const NATIVE_KEYS = Object.freeze([
  "native.window.title", "native.window.navigationFailed", "native.window.webview2Missing",
  "native.tray.show", "native.tray.close", "native.folder.description", "native.clipboard.screenshot",
  "native.message.replace",
  "native.error.pickerBusy", "native.error.tooManyFiles", "native.error.textTooLarge", "native.error.imageUnreadable",
  "native.error.imageTooLarge", "native.error.invalidPath", "native.error.notFound", "native.error.foreground",
]);
export function nativeTexts(language) {
  return Object.fromEntries(NATIVE_KEYS.map((key) => [key, t(language, key)]));
}
/** A launcher failure in the installation's language; the descriptor lets the server render it again. */
function failure(home, key, params = {}) {
  return Object.assign(new Error(t(readLanguage(home), key, params)), { i18n: { key, params } });
}
export async function openSystemLink(home, link) {
  if (!["web", "file"].includes(link.kind)) throw new Error("Unknown link type");
  const executable = await prepareDesktop(home);
  await new Promise((ok, reject) => execFile(
    executable,
    [link.kind === "web" ? "--open-web" : "--reveal", link.kind === "web" ? link.target : link.physicalPath],
    { windowsHide: true, timeout: 15000, encoding: "utf8" },
    (error, stdout, stderr) => error
      ? reject(failure(home, "launcher.desktop.linkFailed", { detail: stderr.trim() || error.message }))
      : ok(),
  ));
}

// One lazy build lookup per host. Recheck the actual volume for each read:
// a drive letter or a junction can change even if the saved path has not.
export function windowsSoundReader(home) {
  let executable;
  return async (path, { signal } = {}) => {
    if (signal?.aborted) return null;
    // Other requests may still need the build. Cancel only this file's helper.
    executable ??= prepareDesktop(home).catch(error => { executable = null; throw error; });
    const build = executable, program = await build;
    if (signal?.aborted) return null;
    return new Promise(resolve => execFile(program, ["--read-local-sound", path],
      { signal, windowsHide: true, timeout: 5000, maxBuffer: 2 * 1024 * 1024, encoding: 'buffer' }, (error, bytes) => {
        if (error?.code === 'ENOENT' && build === executable) executable = null;
        resolve(error ? null : bytes);
      }));
  };
}

export async function prepareDesktop(home) {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw failure(home, "launcher.desktop.platform");
  const source = join(HERE, "EditorWindow.cs");
  const dictation = join(HERE, "Dictation.cs");
  const icon = join(HERE, "../ui/icon.ico");
  const libraries = [
    "Microsoft.Web.WebView2.Core.dll",
    "Microsoft.Web.WebView2.WinForms.dll",
    "WebView2Loader.dll",
  ];
  const hash = createHash("sha256")
    .update(readFileSync(source))
    .update(readFileSync(dictation))
    .update(readFileSync(icon));
  const expected = JSON.parse(readFileSync(join(HERE, "vendor", "checksums.json"), "utf8"));
  for (const file of libraries) {
    const bytes = readFileSync(join(HERE, "vendor", file));
    if (createHash("sha256").update(bytes).digest("hex") !== expected[file])
      throw failure(home, "launcher.desktop.libraryDamaged", { file });
    hash.update(bytes);
  }
  const key = hash.digest("hex").slice(0, 20);
  const builds = homePaths(home).desktopDir;
  let target = join(builds, key);
  // Leave incomplete build folders alone. The next complete build is
  // reusable even if just the executable disappeared from the first one.
  for (let suffix = 1; existsSync(target); suffix++) {
    const present = join(target, "AgentsChat.exe");
    if (existsSync(present)) return present;
    target = join(builds, key + "-" + suffix);
  }
  const executable = join(target, "AgentsChat.exe");
  const compiler = join(
    process.env.SystemRoot || "C:/Windows",
    "Microsoft.NET/Framework64/v4.0.30319/csc.exe",
  );
  if (!existsSync(compiler))
    throw failure(home, "launcher.desktop.dotnetMissing");
  const stage = join(
    builds,
    `${key}.${process.pid}.${randomBytes(4).toString("hex")}`,
  );
  mkdirSync(stage, { recursive: true });
  for (const file of libraries)
    copyFileSync(join(HERE, "vendor", file), join(stage, file));
  await new Promise((ok, reject) =>
    execFile(
      compiler,
      [
        "/nologo",
        "/target:winexe",
        "/platform:x64",
        "/optimize+",
        `/out:${join(stage, "AgentsChat.exe")}`,
        `/win32icon:${icon}`,
        `/resource:${icon},AgentsChat.Icon`,
        "/reference:System.dll",
        "/reference:System.Core.dll",
        "/reference:System.Drawing.dll",
        "/reference:System.Windows.Forms.dll",
        "/reference:System.Web.Extensions.dll",
        "/reference:Microsoft.CSharp.dll",
        `/reference:${join(stage, libraries[0])}`,
        `/reference:${join(stage, libraries[1])}`,
        source,
        dictation,
      ],
      {
        windowsHide: true,
        timeout: 30000,
        env: { ...process.env, TEMP: stage, TMP: stage },
        encoding: "utf8",
      },
      (error, stdout, stderr) =>
        error
          ? reject(failure(home, "launcher.desktop.buildFailed", { detail: stdout || stderr || error.message }))
          : ok(),
    ),
  );
  try {
    renameSync(stage, target);
  } catch (error) {
    if (!existsSync(executable)) throw error;
  }
  return executable;
}

export function windowEnvironment(theme) {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (key.toUpperCase().startsWith("WEBVIEW2_")) delete env[key];
  // Supply only the bundled, opaque ARGB color for the first native frame.
  const palette = themeById(theme) ?? DEFAULT_THEME;
  env.WEBVIEW2_DEFAULT_BACKGROUND_COLOR = 'FF' + palette.backgroundColor.slice(1).toUpperCase();
  return env;
}

export async function openDesktop(url, home, theme) {
  const paths = homePaths(home);
  const executable = await prepareDesktop(home);
  const ready = join(
    paths.windowsDir,
    `window-${process.pid}-${randomBytes(6).toString("hex")}.status`,
  );
  const profile = paths.webviewDir;
  mkdirSync(paths.windowsDir, { recursive: true });
  // This window's labels, read once by the shell at its start; a later language switch applies to the next window.
  const texts = ready.replace(/.status$/, ".texts.json");
  writeFileSync(texts, JSON.stringify(nativeTexts(readLanguage(home))), "utf8");
  let failed = null,
    exited = false;
  const env = windowEnvironment(theme);
  const child = spawn(executable, [url, profile, ready, paths.clipboardDir, "--ui-texts", texts], {
    cwd: dirname(executable),
    env,
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.once("error", (error) => {
    failed = error;
  });
  child.once("exit", () => {
    exited = true;
  });
  child.unref();
  try {
    for (let i = 0; i < 150; i++) {
      if (failed) throw failed;
      if (existsSync(ready)) {
        const message = readFileSync(ready, "utf8");
        if (message === "ready") {
          rmSync(ready, { force: true });
          return { pid: child.pid };
        }
        if (message.startsWith("error:")) {
          rmSync(ready, { force: true });
          throw new Error(message.slice(6).trim());
        }
      }
      if (exited) throw failure(home, "launcher.desktop.closedEarly");
      await new Promise((ok) => setTimeout(ok, 200));
    }
    throw failure(home, "launcher.desktop.timeout");
  } finally {
    rmSync(texts, { force: true });
  }
}
