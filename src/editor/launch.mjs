import { spawn } from "node:child_process";
import { mkdirSync, existsSync, openSync, closeSync, statSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { findHost } from "./server.mjs";
import { openDesktop } from "./native/desktop.mjs";
import { prepareHome, homePaths } from "./layout.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export function defaultHome() {
  if (process.env.ACHAT_EDITOR_HOME)
    return resolve(process.env.ACHAT_EDITOR_HOME);
  return join(
    process.env.LOCALAPPDATA ||
      process.env.XDG_DATA_HOME ||
      join(homedir(), ".local", "share"),
    "AgentsChat",
    "Editor",
  );
}
export function parseLaunchArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "--no-open") options.noOpen = true;
    else if (key === "--json") options.json = true;
    else if (key === "--help" || key === "-h") options.help = true;
    else if (["--home", "--port", "--chat"].includes(key) && args[i + 1])
      options[key.slice(2)] = args[++i];
    else throw new Error(`Unknown or incomplete editor argument: ${key}`);
  }
  if (
    options.port !== undefined &&
    (!/^\d+$/.test(options.port) || Number(options.port) > 65535)
  )
    throw new Error("Invalid --port");
  return options;
}
export async function launchEditor({
  home = defaultHome(),
  port,
  noOpen = false,
} = {}) {
  home = resolve(home);
  prepareHome(home);
  const paths = homePaths(home);
  let host = await findHost(home);
  if (!host) {
    const logPath = paths.hostLog;
    mkdirSync(paths.logsDir, { recursive: true });
    try {
      if (existsSync(logPath) && statSync(logPath).size > 5 * 1024 * 1024) {
        rmSync(logPath + ".1", { force: true });
        renameSync(logPath, logPath + ".1");
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error; // Another launcher may have rotated it.
    }
    const log = openSync(logPath, "a", 0o600);
    const args = [join(HERE, "host.mjs"), "--home", home];
    if (port !== undefined) args.push("--port", String(port));
    let child,
      startupError = null;
    try {
      const env = { ...process.env };
      delete env.NODE_OPTIONS;
      delete env.NODE_PATH;
      child = spawn(process.execPath, args, {
        cwd: HERE,
        env,
        detached: true,
        windowsHide: true,
        stdio: ["ignore", log, log],
      });
      child.on("error", (error) => {
        startupError = error;
      });
      child.unref();
    } finally {
      closeSync(log);
    }
    for (let i = 0; i < 100; i++) {
      if (startupError) throw startupError;
      await new Promise((ok) => setTimeout(ok, 200));
      host = await findHost(home);
      if (host) break;
    }
    if (!host)
      throw new Error(
        `Редактор не запустился. Подробности: ${paths.hostLog}`,
      );
  }
  const window = noOpen ? null : await openDesktop(host.url, home);
  return { ...host, home, ...(window ? { windowPid: window.pid } : {}) };
}
export async function main(args) {
  const options = parseLaunchArgs(args);
  if (options.help) {
    process.stdout.write(
      "Agents Chat editor\nЗапуск: chat editor [--home PATH] [--no-open] [--json]\nОкно можно закрыть: агенты продолжают работу. Останавливайте их кнопкой в чате.\n",
    );
    return 0;
  }
  const result = await launchEditor(options);
  process.stdout.write(
    options.json || options.noOpen
      ? JSON.stringify(result) + "\n"
      : `Редактор открыт. Данные: ${result.home}\n`,
  );
  return 0;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
}
