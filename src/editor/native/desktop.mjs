import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  copyFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homePaths } from "../layout.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export async function openSystemLink(home, link) {
  if (!["web", "file"].includes(link.kind)) throw new Error("Unknown link type");
  const executable = await prepareDesktop(home);
  await new Promise((ok, reject) => execFile(
    executable,
    [link.kind === "web" ? "--open-web" : "--reveal", link.kind === "web" ? link.target : link.physicalPath],
    { windowsHide: true, timeout: 15000, encoding: "utf8" },
    (error, stdout, stderr) => error
      ? reject(new Error(`Не удалось открыть ссылку: ${stderr.trim() || error.message}`))
      : ok(),
  ));
}

export async function prepareDesktop(home) {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error(
      "Настольное окно пока поддерживается в Windows x64. Используйте --no-open для получения локальной ссылки.",
    );
  const source = join(HERE, "EditorWindow.cs");
  const icon = join(HERE, "../ui/icon.ico");
  const libraries = [
    "Microsoft.Web.WebView2.Core.dll",
    "Microsoft.Web.WebView2.WinForms.dll",
    "WebView2Loader.dll",
  ];
  const hash = createHash("sha256")
    .update(readFileSync(source))
    .update(readFileSync(icon));
  const expected = JSON.parse(readFileSync(join(HERE, "vendor", "checksums.json"), "utf8"));
  for (const file of libraries) {
    const bytes = readFileSync(join(HERE, "vendor", file));
    if (createHash("sha256").update(bytes).digest("hex") !== expected[file])
      throw new Error(`Повреждена библиотека окна: ${file}. Переустановите пакет редактора.`);
    hash.update(bytes);
  }
  const key = hash.digest("hex").slice(0, 20);
  const builds = homePaths(home).desktopDir,
    target = join(builds, key),
    executable = join(target, "AgentsChat.exe");
  if (existsSync(executable)) return executable;
  const compiler = join(
    process.env.SystemRoot || "C:/Windows",
    "Microsoft.NET/Framework64/v4.0.30319/csc.exe",
  );
  if (!existsSync(compiler))
    throw new Error(
      "Для окна редактора требуется .NET Framework 4.8. Обычный браузер автоматически не запускается.",
    );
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
      ],
      {
        windowsHide: true,
        timeout: 30000,
        env: { ...process.env, TEMP: stage, TMP: stage },
        encoding: "utf8",
      },
      (error, stdout, stderr) =>
        error
          ? reject(
              new Error(
                `Не удалось подготовить окно редактора: ${stdout || stderr || error.message}`,
              ),
            )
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

export async function openDesktop(url, home) {
  const paths = homePaths(home);
  const executable = await prepareDesktop(home);
  const ready = join(
    paths.windowsDir,
    `window-${process.pid}-${randomBytes(6).toString("hex")}.status`,
  );
  const profile = paths.webviewDir;
  mkdirSync(paths.windowsDir, { recursive: true });
  let failed = null,
    exited = false;
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (key.toUpperCase().startsWith("WEBVIEW2_")) delete env[key];
  const child = spawn(executable, [url, profile, ready, paths.clipboardDir], {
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
    if (exited) throw new Error("Окно редактора закрыто до подключения.");
    await new Promise((ok) => setTimeout(ok, 200));
  }
  throw new Error(
    "Окно редактора не подключилось за 30 секунд. Проверьте установку WebView2 Runtime.",
  );
}
