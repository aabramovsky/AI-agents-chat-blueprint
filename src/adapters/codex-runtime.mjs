// Resolve a CLI without a shell: npm .cmd/.ps1 wrappers are routed through Node.
import { existsSync } from 'node:fs';
import path from 'node:path';

export function queueCli(explicit, env = process.env) {
  let cli = explicit || env.CODEX_APP_RUNTIME_CLI_PATH;
  if (!cli) {
    const dirs = String(env.PATH ?? env.Path ?? '').split(path.delimiter);
    const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.ps1'] : ['codex'];
    for (const dir of dirs) {
      cli = names.map(name => path.join(dir, name)).find(file => existsSync(file));
      if (cli) break;
    }
  }
  if (!cli) throw new Error('Codex CLI not found; specify --cli <executable> or use manual mode');
  if (/\.(cmd|ps1)$/i.test(cli)) {
    const script = path.join(path.dirname(cli), 'node_modules/@openai/codex/bin/codex.js');
    if (!existsSync(script)) throw new Error('The Codex wrapper is unsupported; specify --cli <codex.exe>');
    cli = script;
  }
  return cli;
}

export function queueCommand(cli, args) {
  return /\.[cm]?js$/i.test(cli) ? [process.execPath, [cli, ...args]] : [cli, args];
}
