import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startServer, findHost } from "./server.mjs";
import { prepareHome } from "./layout.mjs";
import { editorInstallation } from './installation-context.mjs';
import { createTelegramService } from './telegram/service.mjs';

export function parseHostArgs(args) {
  const result = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (!["--home", "--port", "--ui"].includes(key) || !args[i + 1])
      throw new Error(`Unknown or incomplete host argument: ${key}`);
    result[key.slice(2)] = args[++i];
  }
  if (!result.home) throw new Error("--home is required");
  if (result.port !== undefined) {
    result.port = Number(result.port);
    if (
      !Number.isInteger(result.port) ||
      result.port < 0 ||
      result.port > 65535
    )
      throw new Error("Invalid --port");
  }
  return result;
}

export async function runHost(options) {
  const application = process.env.ACHAT_APPLICATION;
  editorInstallation(application, options.home);
  delete process.env.ACHAT_APPLICATION;
  prepareHome(options.home);
  const existing = await findHost(options.home);
  if (existing) {
    process.stdout.write(
      JSON.stringify({ ready: true, existing: true, ...existing }) + "\n",
    );
    return null;
  }
  const { openManager } = await import("./manager.mjs");
  const manager = await openManager({ home: resolve(options.home), application });
  let app;
  let telegramService;
  try {
    telegramService = createTelegramService({ home: resolve(options.home), manager });
    app = await startServer({ ...options, manager, telegramService });
    if (telegramService.status().enabled) {
      // Telegram connectivity must not take the local editor or its agents down.
      void telegramService.start().catch(() => process.stderr.write('Telegram: connection unavailable; open its settings in the editor.\n'));
    }
  } catch (error) {
    await telegramService?.close();
    if (app) await app.close({ stopAgents: true });
    await manager.close({ stopAgents: true });
    throw error;
  }
  process.stdout.write(
    JSON.stringify({
      ready: true,
      url: app.url,
      port: app.port,
      pid: app.pid,
    }) + "\n",
  );
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await app.close({ stopAgents: true });
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
    }
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return app;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  runHost(parseHostArgs(process.argv.slice(2))).catch((error) => {
    process.stderr.write(`Agents Chat editor: ${error.message}\n`);
    process.exitCode = 1;
  });
}
