import { RetainedHistory } from './retained-history.mjs';
import { readRegularFile, readSound } from './sounds.mjs';
import { createDictation, MAX_PCM } from './speech/dictation.mjs';
import { createSpeechRecognizer } from './speech/recognizer.mjs';
import { Comparisons } from './comparisons.mjs';
import { Tasks } from './tasks.mjs';
import { TurnViews } from './turn-view.mjs';
import { HistoryProposals } from './history-proposals.mjs';
import { TurnSelections } from './turn-selections.mjs';
import { createServer } from "node:http";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { resolveLink, linkContext, markdownImage } from "./links.mjs";
import { openSystemLink, windowsSoundReader } from "./native/desktop.mjs";
import { COPY_LIMIT } from "./attachments.mjs";
import { homePaths, editorError } from "./layout.mjs";
import { createCommands } from "./commands.mjs";
import { readLanguage, normalizeLanguage, renderMessage, renderFields } from '../i18n/node.mjs';
import { localizeHtml } from '../i18n/html.mjs';
import { DEFAULT_THEME, themeById, themeStyles } from './ui/themes.js';

const paletteCss = '\n' + themeStyles();
const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 1024 * 1024;
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/retained.js", ["retained.js", "text/javascript; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/i18n.js", ["i18n.js", "text/javascript; charset=utf-8"]],
  ["/i18n/runtime.mjs", ["../../i18n/runtime.mjs", "text/javascript; charset=utf-8"]],
  ["/i18n/locales/ru.json", ["../../i18n/locales/ru.json", "application/json; charset=utf-8"]],
  ["/i18n/locales/en.json", ["../../i18n/locales/en.json", "application/json; charset=utf-8"]],
  ["/links.js", ["links.js", "text/javascript; charset=utf-8"]],
  ["/markdown.js", ["markdown.js", "text/javascript; charset=utf-8"]],
  ["/message-actions.js", ["message-actions.js", "text/javascript; charset=utf-8"]],
  ["/desktop.js", ["desktop.js", "text/javascript; charset=utf-8"]],
  ["/permission-modes.js", ["../permissions.mjs", "text/javascript; charset=utf-8"]],
  ["/attachments.js", ["attachments.js", "text/javascript; charset=utf-8"]],
  ["/appearance.js", ["appearance.js", "text/javascript; charset=utf-8"]],
  ["/themes.js", ["themes.js", "text/javascript; charset=utf-8"]],
  ["/sounds.js", ["sounds.js", "text/javascript; charset=utf-8"]],
  ["/dictation.js", ["dictation.js", "text/javascript; charset=utf-8"]],
  ["/microphone.js", ["microphone.js", "text/javascript; charset=utf-8"]],
  ["/sounds/finished.wav", ["sounds/finished.wav", "audio/wav"]],
  ["/sounds/attention.wav", ["sounds/attention.wav", "audio/wav"]],
  ["/task-control.js", ["task-control.js", "text/javascript; charset=utf-8"]],
  ["/task-marker.js", ["task-marker.js", "text/javascript; charset=utf-8"]],
  ["/history-proposals.js", ["history-proposals.js", "text/javascript; charset=utf-8"]],
  ["/comparisons.js", ["comparisons.js", "text/javascript; charset=utf-8"]],
  ["/tasks.js", ["tasks.js", "text/javascript; charset=utf-8"]],
  ["/turn-view.js", ["turn-view.js", "text/javascript; charset=utf-8"]],
  ["/turn-selection.js", ["turn-selection.js", "text/javascript; charset=utf-8"]],
  ["/sidebar.js", ["sidebar.js", "text/javascript; charset=utf-8"]],
  ["/limits.js", ["limits.js", "text/javascript; charset=utf-8"]],
  ["/questions.mjs", ["../questions.mjs", "text/javascript; charset=utf-8"]],
  ["/questions.js", ["questions.js", "text/javascript; charset=utf-8"]],
  ["/composer-resize.js", ["composer-resize.js", "text/javascript; charset=utf-8"]],
  ["/hints.js", ["hints.js", "text/javascript; charset=utf-8"]],
  ["/tool-rail.js", ["tool-rail.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/favicon.ico", ["icon.ico", "image/vnd.microsoft.icon"]],
  ["/icon.svg", ["icon.svg", "image/svg+xml"]],
  ["/icon-small.svg", ["icon-small.svg", "image/svg+xml"]],
]);
export function assetFiles(ui = join(HERE, 'ui')) {
  return [...assets].map(([url, [name, mime]]) => ({ url, file: join(ui, name), mime }));
}
function secret() {
  return randomBytes(32).toString("hex");
}
function equal(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function fail(message, code = "invalid", i18n = undefined) {
  return Object.assign(new Error(message), { code, ...(i18n ? { i18n } : {}) });
}
/** A failure of the program for a person: canonical Russian message and its catalog descriptor. */
const failKey = (key, code = "invalid", params = {}) => editorError(code, key, params);
async function abortableResponse(res, run) {
  if (res.destroyed) return;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once('close', cancel);
  try {
    const result = await run(controller.signal);
    if (!res.destroyed) json(res, 200, result);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally { res.off('close', cancel); }
}

function json(res, status, value, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(value));
}
async function body(req) {
  if (
    !(req.headers["content-type"] || "")
      .toLowerCase()
      .startsWith("application/json")
  )
    throw fail("Expected application/json", "unsupported-media");
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_BODY) throw fail("Request is too large", "too-large");
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw fail("Invalid JSON");
  }
  if (!value || Array.isArray(value) || typeof value !== "object")
    throw fail("Expected a JSON object");
  return value;
}
function atomicJson(file, value) {
  const tmp = `${file}.${process.pid}.${secret().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  renameSync(tmp, file);
}
// Cookies on 127.0.0.1 are shared across ports. Keep different Managers independent.
function cookieName(req) {
  return "achat_editor_session_" + req.socket.localPort;
}
function cookie(req) {
  const prefix = cookieName(req) + "=";
  return (req.headers.cookie || "")
    .split(";")
    .map((x) => x.trim())
    .find((x) => x.startsWith(prefix))
    ?.slice(prefix.length);
}

// Each launched window gets a fresh signed nonce. Keep one signing key per
// authenticated profile, without accumulating keys for windows that have closed.
function windowKey(signingKey, nonce = secret()) {
  return nonce + "." + createHmac("sha256", signingKey).update(nonce).digest("hex");
}
function requireWindowKey(req, signingKey) {
  const key = req.headers["x-attachment-key"];
  if (typeof key !== "string" || !/^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(key) ||
      !equal(key, windowKey(signingKey, key.slice(0, 64))))
    throw failKey("errors.attachments.pathNeedsLauncher", "forbidden");
}
export async function pickFolder() {
  if (process.platform !== "win32")
    throw failKey("errors.folder.manualOnly");
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$dialog.Description = 'Select a project folder'",
    "$dialog.ShowNewFolderButton = $true",
    "$window = New-Object System.Windows.Forms.Form",
    "$window.TopMost = $true",
    "$window.ShowInTaskbar = $false",
    "$window.StartPosition = 'CenterScreen'",
    "$window.Opacity = 0",
    "$window.Show()",
    "$window.Activate()",
    "if ($dialog.ShowDialog($window) -eq [System.Windows.Forms.DialogResult]::OK) {",
    "  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "  [Console]::Write($dialog.SelectedPath)",
    "}",
    "$dialog.Dispose()",
    "$window.Dispose()",
  ].join("\n");
  return new Promise((resolvePromise, reject) => {
    const exe = join(
      process.env.SystemRoot || "C:/Windows",
      "System32/WindowsPowerShell/v1.0/powershell.exe",
    );
    execFile(
      exe,
      [
        "-NoProfile",
        "-STA",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      {
        windowsHide: true,
        timeout: 300000,
        encoding: "utf8",
        maxBuffer: 65536,
      },
      (error, stdout) =>
        error
          ? reject(
              failKey("errors.folder.pickFailed"),
            )
          : resolvePromise(stdout.trim() || null),
    );
  });
}

/** Owns the local HTTP boundary. Provider execution stays in manager.mjs. */
export async function startServer({
  manager,
  home,
  ui = join(HERE, "ui"),
  port = 0,
  folderPicker = pickFolder,
  readSoundBytes = process.platform === 'win32' ? windowsSoundReader(home) : readRegularFile,
  linkOpener = (link) => openSystemLink(home, link),
  publish = true,
  telegramService = null,
  dictation = createDictation(home, () => manager.dictationMinutes, {
    onIdle: id => manager.events.emit('state', { scope: 'dictation', unloaded: true, id }),
  }),
}) {
  home = resolve(home);
  const speech = createSpeechRecognizer({ home });
  const language = () => normalizeLanguage(manager.language ?? manager.snapshot?.().language ?? readLanguage(home));
  const windowTheme = () => themeById(manager.appearance?.theme) ?? DEFAULT_THEME;
  const controlKey = secret(),
    instanceId = secret(),
    windows = new Map(),
    sessions = new Map(),
    streams = new Set(),
    soundWindows = new Map();
  function soundSnapshot(sounds = manager.sounds) {
    return { sounds, soundRevision: manager.soundRevision };
  }
  // Prefer confirmed audio. If every context is blocked or still connecting,
  // a single window can try the live cue and explain how to enable audio.
  function notifySound(kind) {
    let target;
    for (const { response, ready } of soundWindows.values()) {
      if (response.destroyed || response.writableEnded) continue;
      target ??= response;
      if (ready) { target = response; break; }
    }
    if (!target) return;
    // The manager already checked 'enabled'. A different window can have
    // just changed the path while the selected player's state read is pending.
    const path = manager.sounds[kind].path;
    target.write(`event: sound\ndata: ${JSON.stringify({ kind, path })}\n\n`);
  }
  let origin,
    host,
    closing = false,
    folderPending = false,
    catalogue = [];
  let cataloguePromise = null;
  const marker = homePaths(home).hostFile;
  const commands = createCommands({ manager, telegram: () => telegramService });
  // Pairs and links for every state event: the chat's button follows a link changed by the controller or by the
  // neighbour. Operations and their results (catalogs, plans) stay with machine.status. A failure of the optional
  // bridge is reported here and never fails the state of local chats.
  function machinesSummary() {
    const service = telegramService?.machines;
    if (!service) return null;
    try {
      const { identity = null, peers = [], links = [], error = null } = service.status();
      return { identity, peers, links, error };
    } catch (error) { return { identity: null, peers: [], links: [], error: (renderMessage(language(), error) || String(error?.message ?? error)).slice(0, 300) }; }
  }
  async function catalog(refresh = false) {
    if (!refresh && catalogue.length) return catalogue;
    if (!cataloguePromise)
      cataloguePromise = Promise.resolve(manager.discover({ refresh }))
        .then((value) => {
          catalogue = value;
          return value;
        })
        .finally(() => {
          cataloguePromise = null;
        });
    return cataloguePromise;
  }
  // Discovery is cached; its human view follows the current language without rediscovering providers.
  function providersView(rows) {
    return rows.map(row => renderFields(language(), row, ['error']));
  }
  function windowUrl() {
    const now = Date.now();
    for (const [key, expires] of windows)
      if (expires < now) windows.delete(key);
    const key = secret();
    windows.set(key, now + 120000);
    return `${origin}/#key=${key}`;
  }
  const turnViews = new TurnViews(manager);
  const selections = new TurnSelections(manager);
  const tasks = new Tasks(manager, turnViews, selections);
  const proposals = new HistoryProposals(manager);
  const retained = new RetainedHistory(manager);
  const comparisons = new Comparisons(manager);
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    try {
      if (req.headers.host !== host)
        throw fail("Invalid Host header", "forbidden");
      if (req.headers.origin && req.headers.origin !== origin)
        throw fail("Cross-origin requests are not allowed", "forbidden", { key: 'server.auth.origin' });
      if (req.headers["sec-fetch-site"] === "cross-site")
        throw fail("Cross-site requests are not allowed", "forbidden", { key: 'server.auth.origin' });
      const url = new URL(req.url, origin);
      if (url.pathname === '/control/command' && req.method === 'POST') {
        if (!equal(req.headers['x-editor-control'], controlKey)) throw fail('Not authorized', 'unauthorized');
        return json(res, 200, await commands.execute(await body(req)));
      }
      if (url.pathname === "/control/health" && req.method === "GET") {
        if (!equal(req.headers["x-editor-control"], controlKey))
          throw fail("Not authorized", "unauthorized");
        return json(res, 200, { ok: true, pid: process.pid, instanceId });
      }
      if (url.pathname === "/control/open" && req.method === "POST") {
        if (!equal(req.headers["x-editor-control"], controlKey))
          throw fail("Not authorized", "unauthorized");
        return json(res, 200, {
          url: windowUrl(),
          theme: windowTheme().id,
          port: server.address().port,
          pid: process.pid,
        });
      }
      const session = cookie(req);
      const signingKey = sessions.get(session);
      if (url.pathname === "/api/auth" && req.method === "POST") {
        const { key } = await body(req);
        const expires = typeof key === "string" ? windows.get(key) : null;
        if (!expires || expires < Date.now())
          throw fail(
            // i18n-exempt: the older canonical text; a person reads server.auth.denied
            "Ссылка запуска устарела. Откройте редактор через launcher.",
            "unauthorized",
            { key: 'server.auth.denied' },
          );
        windows.delete(key);
        // A second window in the same WebView profile must not replace the
        // cookie backing previously opened windows and their pending operations.
        const profile = signingKey ? session : secret();
        const keyForProfile = signingKey ?? secret();
        if (!signingKey) sessions.set(profile, keyForProfile);
        const attachmentKey = windowKey(keyForProfile);
        return json(
          res,
          200,
          { ok: true, attachmentKey },
          {
            "Set-Cookie": `${cookieName(req)}=${profile}; HttpOnly; SameSite=Strict; Path=/`,
          },
        );
      }
      if (assets.has(url.pathname) && req.method === "GET") {
        const [name, mime] = assets.get(url.pathname);
        res.writeHead(200, {
          "Content-Type": mime,
          "Cache-Control": "no-store",
        });
        const contents = readFileSync(join(ui, name));
        if (name === 'index.html') {
          const page = localizeHtml(contents.toString('utf8'), language());
          res.end(page.replace('data-theme=""', `data-theme="${windowTheme().id}"`));
        } else if (name === 'style.css') {
          res.end(contents.toString('utf8') + paletteCss);
        } else res.end(contents);
        return;
      }
      if (!signingKey)
        throw fail(
          // i18n-exempt: the older canonical text; a person reads server.auth.denied
          "Откройте редактор через launcher, чтобы подключиться.",
          "unauthorized",
          { key: 'server.auth.denied' },
        );
      if (url.pathname === '/api/command' && req.method === 'POST')
        return json(res, 200, await commands.execute(await body(req), { origin: { source: 'gui' } }));
      if (url.pathname === '/api/telegram' && req.method === 'GET')
        return json(res, 200, telegramService?.status() ?? { configured: false, available: false });
      if (url.pathname.startsWith('/api/telegram/') && req.method === 'POST') {
        if (!telegramService) throw failKey('errors.telegram.notInHost', 'not-running');
        const data = await body(req);
        switch (url.pathname) {
          case '/api/telegram/configure': return json(res, 200, await telegramService.configure(data));
          case '/api/telegram/start': return json(res, 200, await telegramService.start());
          case '/api/telegram/stop': return json(res, 200, await telegramService.stop());
          case '/api/telegram/control': return json(res, 200, await telegramService.prepareControl());
          case '/api/telegram/activate': return json(res, 200, await telegramService.activateConnector());
          case '/api/telegram/login': return json(res, 200, await telegramService.beginLogin());
          case '/api/telegram/start-bot': return json(res, 200, await telegramService.startBot());
          case '/api/telegram/pair': return json(res, 200, await telegramService.bridge.createPairing());
          case '/api/telegram/map': return json(res, 200, await commands.execute({ operation: 'telegram.map', args: data }, { origin: { source: 'gui' } }));
          case '/api/telegram/unmap': return json(res, 200, await commands.execute({ operation: 'telegram.unmap', args: data }, { origin: { source: 'gui' } }));
        }
      }
      const attachmentPath = url.pathname.match(/^\/api\/chats\/([^/]+)\/attachments(?:\/([^/]+)(\/preview)?)?$/);
      if (attachmentPath) {
        const agentId = url.searchParams.get('agent');
        if (req.method === 'POST' && !agentId) throw failKey('errors.attachments.noAgent');
        const upload = req.method === "POST" && !attachmentPath[2];
        const byPath = upload && (req.headers["content-type"] || "").startsWith("application/json");
        if (byPath) requireWindowKey(req, signingKey);
        const store = manager.attachments(decodeURIComponent(attachmentPath[1]), agentId);
        if (upload) {
          let attachment;
          if (byPath) {
            const data = await body(req);
            if (typeof data.path !== "string") throw failKey("errors.attachments.pathRequired");
            attachment = await store.add({ path: data.path });
          } else if (req.headers["content-type"] === "application/octet-stream") {
            const chunks = []; let size = 0;
            for await (const chunk of req) {
              size += chunk.length;
              if (size > COPY_LIMIT) throw failKey("errors.attachments.uploadTooLarge", "too-large");
              chunks.push(chunk);
            }
            attachment = await store.add({ name: decodeURIComponent(req.headers["x-attachment-name"] || "file"), bytes: Buffer.concat(chunks) });
          } else throw failKey("errors.attachments.uploadFormat", "unsupported-media");
          return json(res, 200, { attachment });
        }
        if (req.method === "GET" && attachmentPath[2] && !attachmentPath[3])
          return json(res, 200, { attachment: store.get(decodeURIComponent(attachmentPath[2])) });
        if (req.method === "GET" && attachmentPath[2] && attachmentPath[3]) {
          const preview = store.preview(decodeURIComponent(attachmentPath[2]));
          res.writeHead(200, { "Content-Type": preview.mime, "Content-Length": preview.bytes.length,
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" });
          return res.end(preview.bytes);
        }
      }
      if (url.pathname === '/api/limits' && req.method === 'GET')
        return json(res, 200, manager.limits.snapshot(url.searchParams.get('history') === '1'));
      if (url.pathname === '/api/limits' && req.method === 'POST') {
        await body(req);
        manager.refreshLimits();
        return json(res, 200, manager.limits.snapshot());
      }
      if (url.pathname === "/api/state" && req.method === "GET")
        return json(res, 200, {
          ...manager.snapshot({withQuestions:true}),
          appearanceRevision: manager.appearanceRevision,
          ...soundSnapshot(),
          dictationMinutes: manager.dictationMinutes,
          dataDir: home,
          providers: providersView(catalogue),
          machines: machinesSummary(),
        });
      if (url.pathname === "/api/catalog" && req.method === "GET")
        return json(res, 200, {
          providers: providersView(await catalog(url.searchParams.get("refresh") === "1")),
        });
      if (url.pathname === '/api/settings/sidebar' && req.method === 'PATCH')
        return json(res, 200, { sidebar: manager.configureSidebar(await body(req)) });
      if (url.pathname === '/api/settings/appearance' && req.method === 'PATCH')
        return json(res, 200, { appearance: manager.configureAppearance(await body(req)), appearanceRevision: manager.appearanceRevision });
      if (url.pathname === '/api/settings/speech' && ['GET', 'PATCH'].includes(req.method)) {
        requireWindowKey(req, signingKey);
        try {
          if (req.method === 'GET') return json(res, 200, speech.modelSettings());
          const changed = speech.configureModel(await body(req));
          if (changed) {
            // Native options are fixed when the worker starts. Retire it once
            // and let the next explicit start pick up the saved configuration.
            const stopped = dictation.unload();
            manager.events.emit('state', { scope: 'dictation', dictationGeneration: dictation.generation });
            await stopped;
          }
          return json(res, 200, { changed });
        } catch (error) {
          if (error.code === 'speech-unavailable' || error.code === 'speech-config') error.code = 'invalid';
          throw error;
        }
      }
      if (url.pathname === '/api/settings/dictation' && req.method === 'PATCH') {
        requireWindowKey(req, signingKey);
        const { minutes } = await body(req);
        try { manager.configureDictation(minutes); }
        finally { dictation.arm(); }
        manager.events.emit('state', { scope: 'dictation', minutes: manager.dictationMinutes });
        return json(res, 200, { minutes: manager.dictationMinutes });
      }
      if (url.pathname === '/api/dictation' && req.method === 'POST') {
        requireWindowKey(req, signingKey);
        const { action, id } = await body(req);
        if (action === 'start') return await abortableResponse(res, signal => dictation.warm(signal));
        if (action === 'finish') dictation.finish(id);
        else if (action === 'unload') {
          await dictation.unload();
          manager.events.emit('state', { scope: 'dictation', unloaded: true });
        } else throw failKey('ui.dictation.failed');
        return json(res, 200, { ok: true });
      }
      if (url.pathname === '/api/dictation/pcm' && req.method === 'POST') {
        requireWindowKey(req, signingKey);
        if (req.headers['content-type'] !== 'application/octet-stream')
          throw failKey('errors.speech.audioUnreadable', 'unsupported-media');
        const length = Number(req.headers['content-length']);
        if (!Number.isSafeInteger(length) || length <= 0 || length % 2 || length > MAX_PCM)
          throw failKey('errors.speech.audioUnreadable', 'too-large');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        return await abortableResponse(res, signal =>
          dictation.recognize(req.headers['x-dictation-id'], Buffer.concat(chunks), signal));
      }
      if (url.pathname === '/api/settings/sounds' && req.method === 'PATCH') {
        requireWindowKey(req, signingKey);
        return json(res, 200, soundSnapshot(manager.configureSounds(await body(req))));
      }
      if (url.pathname === '/api/settings/sounds/ready' && req.method === 'POST') {
        requireWindowKey(req, signingKey);
        const { channel, ready, seq } = await body(req) ?? {};
        const window = soundWindows.get(channel);
        if (typeof ready !== 'boolean' || !Number.isSafeInteger(seq) || seq < 1)
          throw failKey('settings.sounds.invalid');
        // A late report from a closed stream or older state cannot win.
        if (window && window.owner === signingKey && seq > window.seq) {
          window.ready = ready;
          window.seq = seq;
        }
        return json(res, 200, { ok: true });
      }
      if (url.pathname === '/api/settings/sounds/audio' && req.method === 'POST') {
        requireWindowKey(req, signingKey);
        const input = await body(req);
        if (res.destroyed) return;
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once('close', cancel);
        const bytes = await readSound(input?.path, readSoundBytes, controller.signal).catch(() => null);
        res.off('close', cancel);
        if (controller.signal.aborted || res.destroyed) return;
        if (!bytes) throw failKey('settings.sounds.invalid');
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length,
          'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'" });
        return res.end(bytes);
      }
      if (url.pathname === '/api/settings/language' && req.method === 'PATCH')
        return json(res, 200, manager.configureLanguage(await body(req)));
      if (url.pathname === "/api/discover" && req.method === "POST") {
        await body(req);
        return json(res, 200, { providers: providersView(await catalog(true)) });
      }
      const past = url.pathname.match(/^\/api\/retained\/([a-z]+)$/);
      if (past && req.method === 'POST') {
        const input = await body(req);
        try {
          const value = await retained.request(session,past[1],input);
          if (past[1] !== 'preview') return json(res,200,value);
          res.writeHead(200,{'Content-Type':value.mime,'Content-Length':value.bytes.length,
            'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'"});
          return res.end(value.bytes);
        } catch { throw failKey('errors.turn.changed','conflict'); }
      }
      const comparison = url.pathname.match(/^\/api\/comparisons\/(.+)$/);
      if (comparison && ['GET','POST'].includes(req.method)) {
        const payload = req.method === 'POST' ? await body(req) : null;
        try {
          if (req.method === 'POST' && !payload) throw failKey('errors.tasks.invalid');
          const result = await comparisons.request(session,comparison[1],url.searchParams,payload);
          if (comparison[1] !== 'preview') return json(res,result.accepted ? 202 : 200,result);
          res.writeHead(200, { 'Content-Type':result.mime, 'Content-Length':result.bytes.length,
            'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'" });
          return res.end(result.bytes);
        } catch (error) {
          if (error.i18n) throw error;
          throw failKey('errors.tasks.changed','conflict');
        }
      }
      const historyPath = url.pathname.match(/^\/api\/chats\/([^/]+)\/history-proposals\/(.+)$/);
      if (historyPath && ['GET','POST'].includes(req.method)) {
        const payload = req.method === 'POST' ? await body(req) : null;
        try {
          if (req.method === 'POST' && !payload) throw failKey('errors.tasks.invalid');
          const value = await proposals.request(session,decodeURIComponent(historyPath[1]),historyPath[2],url.searchParams,payload);
          return json(res,value.accepted ? 202 : 200,value);
        } catch (error) {
          if (error.i18n) throw error;
          throw failKey('errors.tasks.changed','conflict');
        }
      }
      const taskPath = url.pathname.match(/^\/api\/chats\/([^/]+)\/tasks(?:\/(preview|commit))?$/);
      if (taskPath && req.method === (taskPath[2] ? 'POST' : 'GET')) {
        const payload = taskPath[2] ? await body(req) : null;
        try {
          const chatId = decodeURIComponent(taskPath[1]);
          if (!taskPath[2] && (!url.searchParams.has('previewId') || url.searchParams.has('messageId'))) {
            const options = Object.fromEntries(url.searchParams);
            if (Object.keys(options).length !== url.searchParams.size) throw failKey('errors.tasks.invalid');
            const chat = manager.chat(chatId);
            if (options.messageId !== undefined) return json(res,200,await tasks.message(chat,options));
            const result = url.searchParams.size ? manager.accounting.page(chat,options) : manager.teamLinks.onOpen(chat);
            return json(res,200,await result);
          }
          return json(res, 200, await tasks.request(session, chatId, taskPath[2], url.searchParams, payload));
        } catch (error) {
          if (error.i18n) throw error;
          throw failKey('errors.tasks.changed', 'conflict');
        }
      }
      const selectionPath = url.pathname.match(/^\/api\/chats\/([^/]+)\/agents\/([^/]+)\/turn-selections(?:\/(.+))?$/);
      if (selectionPath && ['GET', 'POST'].includes(req.method)) {
        const payload = req.method === 'POST' ? await body(req) : null;
        try {
          const result = selections.request(session, decodeURIComponent(selectionPath[1]),
            decodeURIComponent(selectionPath[2]), selectionPath[3] ?? '', url.searchParams, payload);
          if (!result.bytes) return json(res, result.jobId && payload ? 202 : 200, result);
          res.writeHead(200, { 'Content-Type': result.mime, 'Content-Length': result.bytes.length,
            'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
          return res.end(result.bytes);
        } catch (error) {
          if (error.i18n) throw error;
          throw failKey('errors.turn.changed', 'conflict');
        }
      }
      const turnPath = url.pathname.match(/^\/api\/chats\/([^/]+)\/agents\/([^/]+)\/turns\/([^/]+)(?:\/(preview|export))?$/);
      if (turnPath && req.method === (turnPath[4] === "export" ? "POST" : "GET")) {
        if (turnPath[4] === "export" && Object.keys(await body(req)).length) throw failKey("errors.turn.invalid");
        const result = turnViews.request(session, decodeURIComponent(turnPath[1]), decodeURIComponent(turnPath[2]),
          turnPath[3], url.searchParams, turnPath[4]);
        if (turnPath[4] !== "preview") return json(res, 200, result);
        res.writeHead(200, { "Content-Type": result.mime, "Content-Length": result.bytes.length,
          "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" });
        return res.end(result.bytes);
      }
      const tokenPath = url.pathname.match(/^\/api\/chats\/([^/]+)\/agents\/([^/]+)\/token-usage$/);
      if (tokenPath && req.method === "GET") {
        const before = url.searchParams.has("before") ? Number(url.searchParams.get("before")) : undefined;
        if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw fail("Invalid token history cursor");
        const scope = url.searchParams.get('scope');
        const filter = url.searchParams.get('unassigned'), revision = url.searchParams.get('taskRevision');
        if (scope !== null && !['all', 'measured'].includes(scope) ||
            filter !== null && filter !== '1' || revision !== null && (!/^(0|[1-9]\d*)$/.test(revision) ||
              !Number.isSafeInteger(Number(revision))) || url.searchParams.size !== Object.keys(Object.fromEntries(url.searchParams)).length)
          throw failKey('errors.turn.invalid');
        return json(res, 200, manager.tokenHistory(decodeURIComponent(tokenPath[1]), decodeURIComponent(tokenPath[2]),
          before, scope === 'all', filter === '1', revision));
      }
      const deliveryPath = url.pathname.match(/^\/api\/chats\/([^/]+)\/delivery$/);
    if (deliveryPath && req.method === "GET" && url.searchParams.has("body"))
      return await abortableResponse(res, signal =>
        manager.deliveryBody(decodeURIComponent(deliveryPath[1]), url.searchParams.get("body"), signal));
      if (deliveryPath && req.method === "GET")
        return json(res, 200, await manager.delivery(decodeURIComponent(deliveryPath[1]), { limit: 100 }));
      if (deliveryPath && req.method === "POST")
        return json(res,202,manager.retryDelivery(decodeURIComponent(deliveryPath[1]),await body(req)));
      if (url.pathname === "/api/events" && req.method === "GET") {
        // One connection per window leaves HTTP/1.1 slots free for user input.
        const chatId = url.searchParams.get("chat");
        const chat = chatId
          ? manager.chat(chatId)
          : null;
        if (chatId && !chat) throw fail("Unknown chat", "not-found");
        const cursors = Object.fromEntries(
          (chat?.agents || []).map((agent) => [agent.id, 0]),
        );
        const supplied =
          req.headers["last-event-id"] || url.searchParams.get("after") || "";
        if (typeof supplied !== "string" || supplied.length > 8192)
          throw fail("Invalid event cursor");
        for (const part of supplied.split(",").filter(Boolean)) {
          const match = /^([a-z0-9][a-z0-9-]{0,31}):(\d+)$/.exec(part);
          if (
            !match ||
            !Object.hasOwn(cursors, match[1]) ||
            !Number.isSafeInteger(Number(match[2]))
          )
            throw fail("Invalid event cursor");
          cursors[match[1]] = Number(match[2]);
        }
        if (res.destroyed || res.writableEnded) return;
        let replaying = true, timer, soundChannel;
        const buffer = [];
        const emit = (event) => {
          if (event.chatId !== chatId) return;
          // A participant may join while this stream is open. The manager emits
          // only its own journal events; another chat still never crosses here.
          if (!Object.hasOwn(cursors, event.agentId)) cursors[event.agentId] = 0;
          if (event.seq !== null && event.seq <= cursors[event.agentId]) return;
          let id = "";
          if (Number.isInteger(event.seq)) {
            cursors[event.agentId] = event.seq;
            id = `id: ${Object.entries(cursors)
              .map(([agent, seq]) => `${agent}:${seq}`)
              .join(",")}\n`;
          }
          res.write(`${id}event: agent\ndata: ${JSON.stringify(event)}\n\n`);
        };
        const agentListener = (event) => {
          if (!replaying) emit(event);
          else if (event.chatId === chatId) buffer.push(event);
        };
        const stateListener = (event) => {
          if (replaying) return;
          const data = soundChannel && event.scope === 'sounds' ? { ...event, ...soundSnapshot() } : event;
          res.write(`event: state\ndata: ${JSON.stringify(data)}\n\n`);
        };
        const thinkingListener = (event) => {
          if (!replaying && event.chatId === chatId)
            res.write(`event: thinking\ndata: ${JSON.stringify(event)}\n\n`);
        };
        manager.events.on("event", agentListener);
        manager.events.on("state", stateListener);
        if (chatId) manager.events.on("thinking", thinkingListener);
        const cleanup = () => {
          clearInterval(timer);
          buffer.length = 0;
          manager.events.off("event", agentListener);
          manager.events.off("state", stateListener);
          manager.events.off("thinking", thinkingListener);
          if (soundChannel) soundWindows.delete(soundChannel);
          streams.delete(res);
        };
        // The window can close before even the first page or headers are ready.
        res.once("close", cleanup);
        streams.add(res);
        try {
          const pages = [];
          for (const agent of chat?.agents || []) {
            const options = supplied
              ? { after: cursors[agent.id], limit: 1000 }
              : { tail: 200, limit: 1000 };
            const page = await manager.history(chatId, agent.id, options);
            if (res.destroyed || res.writableEnded) return;
            pages.push({ agent, page });
          }
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write(": connected\n\n");
          for (let { agent, page } of pages) {
            while (true) {
              for (const event of page.events) emit(event);
              if (page.events.length < 1000) break;
              page = await manager.history(chatId, agent.id, {
                after: cursors[agent.id],
                limit: 1000,
              });
              if (res.destroyed || res.writableEnded) return;
            }
          }
          replaying = false;
          buffer.forEach(emit);
          buffer.length = 0;
          // Only current activity survives replay or reconnect, regardless of the history cursor.
          const initial = { appearance: manager.appearance, appearanceRevision: manager.appearanceRevision };
          if (chatId) {
            initial.thinking = manager.thinkingAgents(chatId);
            initial.dictationGeneration = dictation.generation;
          }
          if (url.searchParams.get("sounds") === "1") {
            initial.soundChannel = soundChannel = secret();
            Object.assign(initial, soundSnapshot());
            soundWindows.set(soundChannel, { response: res, owner: signingKey, ready: false, seq: 0 });
          }
          res.write(`event: state\ndata: ${JSON.stringify(initial)}\n\n`);
          timer = setInterval(() => res.write(": keep-alive\n\n"), 20000);
          timer.unref();
        } catch (error) {
          res.off("close", cleanup);
          cleanup();
          if (res.destroyed || res.writableEnded) return;
          throw error;
        }
        return;
      }
      if (url.pathname === "/api/projects" && req.method === "PATCH")
        return json(res, 200, manager.reorderProjects(await body(req)));
      if (url.pathname === "/api/projects" && req.method === "POST")
        return json(res, 200, {
          project: await manager.saveProject(await body(req)),
        });
      const removal = url.pathname.match(/^\/api\/(projects|chats)\/([^/]+)\/delete$/);
      if (removal && req.method === 'POST') {
        const result = await manager.removeConfirmed(removal[1], decodeURIComponent(removal[2]), await body(req));
        return json(res, 202, result);
      }
      const removalAction = url.pathname.match(/^\/api\/removals\/([a-f0-9-]+)\/(cancel|dismiss)$/);
      if (removalAction && req.method === 'POST') {
        await body(req);
        await manager.removalAction(removalAction[1], removalAction[2]);
        return json(res, 200, { ok: true });
      }
      const projectPath = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projectPath && req.method === "PUT")
        return json(res, 200, {
          project: await manager.saveProject({
            ...(await body(req)),
            id: decodeURIComponent(projectPath[1]),
          }),
        });
      if (projectPath && req.method === "DELETE") {
        const removed = await manager.deleteProject(decodeURIComponent(projectPath[1]));
        return json(res, 200, { ok: true, removed });
      }
      const projectChats = url.pathname.match(
        /^\/api\/projects\/([^/]+)\/chats$/,
      );
      if (projectChats && req.method === "PATCH")
        return json(res, 200, manager.reorderChats(decodeURIComponent(projectChats[1]), await body(req)));
      if (projectChats && req.method === "POST")
        return json(res, 200, {
          chat: await manager.createChat({
            ...(await body(req)),
            projectId: decodeURIComponent(projectChats[1]),
          }),
        });
      if (url.pathname === "/api/chats" && req.method === "POST")
        return json(res, 200, {
          chat: await manager.createChat(await body(req)),
        });
      const membershipPath = url.pathname.match(/^\/api\/chats\/([^/]+)\/(agents|external|invitation)(?:\/([^/]+)\/disconnect)?$/);
      if (membershipPath) {
        const [, rawChat, operation, rawGuest] = membershipPath, id = decodeURIComponent(rawChat);
        if (operation === 'agents' && !rawGuest && req.method === 'POST')
          return json(res, 200, { chat: await manager.addAgent(id, await body(req)) });
        if (operation === 'external' && !rawGuest && req.method === 'GET')
          return json(res, 200, await manager.guests(id, { unread: url.searchParams.get('unread') !== '0' }));
        if (operation === 'invitation' && !rawGuest && req.method === 'POST') {
          return json(res, 200, await manager.inviteGuest(id, await body(req)));
        }
        if (operation === 'external' && rawGuest && req.method === 'POST') {
          await body(req); return json(res, 200, await manager.disconnectGuest(id, decodeURIComponent(rawGuest)));
        }
      }
      const chatPath = url.pathname.match(
        /^\/api\/chats\/([^/]+)(?:\/(start|stop|retry-storage|verify-team))?$/,
      );
      if (chatPath) {
        const chatId = decodeURIComponent(chatPath[1]),
          operation = chatPath[2];
        if (operation === 'verify-team' && req.method === 'POST') {
          await body(req);
          return json(res,200,{chat:manager.verifyTeam(chatId)});
        }
        if (!operation && ["PATCH", "PUT"].includes(req.method)) {
          const changes = await body(req);
          if (changes.agents !== undefined && !Number.isInteger(changes.teamRevision))
            throw failKey('errors.team.noRevision', 'conflict');
          const { exportAgentIds, ...fields } = changes;
          const chat = exportAgentIds === undefined ? await manager.updateChat(chatId, fields)
            : await manager.updateChat(chatId, fields, exportAgentIds);
          return json(res, 200, { chat });
        }
        if (!operation && req.method === "DELETE") {
          const removed = await manager.deleteChat(chatId);
          return json(res, 200, { ok: true, removed });
        }
        if (operation === "start" && req.method === "POST") {
          await body(req);
          return json(res, 200, { chat: await manager.startChat(chatId) });
        }
        if (operation === "stop" && req.method === "POST") {
          await body(req);
          return json(res, 200, { chat: await manager.stopChat(chatId) });
        }
        if (operation === "retry-storage" && req.method === "POST") {
          await body(req);
          return json(res, 200, { chat: await manager.retryStorage(chatId) });
        }

      }
      const participant = url.pathname.match(
        /^\/api\/chats\/([^/]+)\/(?:participants|agents)\/([^/]+)\/(task-context(?:\/cancel)?|input-status|input|interrupt|start|recover|permissions|model-settings|question|decision|approvals\/([^/]+))$/,
      );
      if (participant) {
        const [, rawChat, rawAgent, operation, approvalId] = participant;
        const chatId = decodeURIComponent(rawChat),
          agentId = decodeURIComponent(rawAgent);
        if (operation === 'input-status' && req.method === 'GET')
          return json(res,200,await manager.taskInputs.result(chatId,agentId,url.searchParams.get('inputId')));
        if (operation === 'task-context' && req.method === 'GET')
          return json(res, 200, manager.taskInputs.context(chatId, agentId, url.searchParams.get('inputId'), url.searchParams.get('cached') === '1',url.searchParams.get('choices') === '1'));
        if (req.method === "POST") {
          const data = await body(req);
          if (operation === 'task-context/cancel') return json(res, 200, manager.taskInputs.cancel(chatId, agentId, data));
          if (operation === 'start') return json(res, 200, { chat: await manager.startMember(chatId, agentId) });
          if (operation === "model-settings") return json(res, 200, await manager.setModelSettings(chatId, agentId, data));
          if (operation === "permissions")
            return json(res, 200, { chat: await manager.setPermissions(chatId, agentId, data) });
          if (operation === "input")
            return json(
              res,
              200,
              await manager.sendInput(chatId, agentId, data),
            );
          if (operation === "interrupt") {
            await manager.interrupt(chatId, agentId);
            return json(res, 200, { ok: true });
          }
          if (operation === "recover") {
            await manager.recover(chatId, agentId);
            return json(res, 200, { ok: true });
          }
          if (operation === "question") {
            await manager.answerQuestion(chatId, agentId, data.id, data);
            return json(res, 200, { ok: true });
          }
          if (operation === "decision" || operation.startsWith("approvals/")) {
            await manager.resolveApproval(
              chatId,
              agentId,
              approvalId ? decodeURIComponent(approvalId) : data.id,
              { decision: data.decision },
            );
            return json(res, 200, { ok: true });
          }
        }
      }
      if (url.pathname === "/api/links/image" && req.method === "POST") {
        requireWindowKey(req, signingKey);
        const data = await body(req);
        const context = linkContext(manager.catalog ?? manager.snapshot(), data);
        const preview = await markdownImage(data.target, context).catch(() => null);
        if (!preview) return json(res, 404, null);
        res.writeHead(200, { "Content-Type": preview.mime, "Content-Length": preview.bytes.length,
          "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'" });
        return res.end(preview.bytes);
      }
      if (["/api/links/resolve", "/api/links/open"].includes(url.pathname) && req.method === "POST") {
        const data = await body(req);
        const link = await resolveLink(data.target, { ...linkContext(manager.catalog ?? manager.snapshot(), data), checkNetwork: data.checkNetwork === true });
        if (url.pathname === "/api/links/open") {
          if ((link.kind === "web" && data.action !== "browser") || (link.kind === "file" && data.action !== "reveal"))
            throw failKey("errors.links.wrongAction");
          if (link.requiresNetworkCheck) throw failKey("errors.links.confirmNetwork", "conflict");
          if (link.kind === "file" && !link.exists) throw fail(link.error, "not-found", link.errorI18n);
          await linkOpener(link);
        }
        return json(res, 200, renderFields(language(), link, ["error"]));
      }
      if (url.pathname === "/api/pick-folder" && req.method === "POST") {
        await body(req);
        if (folderPending) throw failKey("errors.folder.pickerOpen", "conflict");
        folderPending = true;
        try {
          return json(res, 200, { path: await folderPicker() });
        } finally {
          folderPending = false;
        }
      }
      if (url.pathname === "/api/shutdown" && req.method === "POST") {
        const options = await body(req);
        await stopServices(options.stopAgents === true, true);
        json(res, 200, { ok: true });
        setImmediate(() => close({ closeManager: false }));
        return;
      }
      throw fail("Unknown API route", "not-found");
    } catch (error) {
      if (error instanceof URIError) error = fail("Invalid URL encoding");
      if (res.headersSent) {
        res.end();
        return;
      }
      const codes = {
        1: 400,
        4: 409,
        "not-found": 404,
        invalid: 400,
        conflict: 409,
        "not-running": 409,
        unauthorized: 401,
        forbidden: 403,
        "too-large": 413,
        "unsupported-media": 415,
      };
      json(res, codes[error.code] || 500, {
        error: { code: error.code || "internal", message: renderMessage(language(), error),
          ...(error.details?.agentId ? { details: { agentId: error.details.agentId } } : {}),
          ...(error.details?.sidebarStatus === 'unknown' ? { details: { sidebarStatus: 'unknown' } } : {}),
          ...(error.details?.sidebar ? { details: { sidebar: error.details.sidebar } } : {}) },
      });
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  await new Promise((ok, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", ok);
  });
  host = `127.0.0.1:${server.address().port}`;
  origin = `http://${host}`;
  if (publish) {
    mkdirSync(dirname(marker), { recursive: true });
    atomicJson(marker, {
      schema: 1,
      pid: process.pid,
      port: server.address().port,
      origin,
      controlKey,
      instanceId,
    });
  }
  manager.events.on("sound", notifySound);
  // HTTP shutdown must reply before closing its socket. Share the same
  // reversible stop phase with callers that close the host directly.
  let stopping;
  function stopServices(stopAgents, closeManager) {
    return stopping ??= (async () => {
      await retained.pause();
      await comparisons.pause();
      await proposals.pause();
      await selections.pause();
      await telegramService?.close();
      if (closeManager) await manager.close({ stopAgents });
      await dictation.close();
      retained.close();
      comparisons.close();
      proposals.close();
      await selections.close();
    })().catch(error => {
      stopping = null;
      if (!manager.closed) { retained.resume(); comparisons.resume(); proposals.resume(); selections.resume(); }
      throw error;
    });
  }

  async function close({ stopAgents = false, closeManager = true } = {}) {
    await stopServices(stopAgents, closeManager);
    if (closing) return;
    closing = true;
    manager.events.off("sound", notifySound);
    for (const stream of streams) stream.end();
    await new Promise((ok) => {
      server.close(ok);
      server.closeIdleConnections();
    });
    if (publish && existsSync(marker)) {
      try {
        if (JSON.parse(readFileSync(marker, "utf8")).instanceId === instanceId)
          unlinkSync(marker);
      } catch {
        /* A newer instance owns its marker. */
      }
    }
  }
  return {
    server,
    url: windowUrl(),
    origin,
    port: server.address().port,
    pid: process.pid,
    home,
    close,
    windowUrl,
  };
}

export async function findHost(home) {
  let info;
  try {
    info = JSON.parse(readFileSync(homePaths(home).hostFile, "utf8"));
  } catch {
    return null;
  }
  if (
    info.schema !== 1 ||
    !Number.isInteger(info.port) ||
    info.port < 1 ||
    info.port > 65535 ||
    !/^[0-9a-f]{64}$/.test(info.controlKey || "")
  )
    return null;
  const origin = `http://127.0.0.1:${info.port}`;
  try {
    const headers = { "x-editor-control": info.controlKey };
    const health = await fetch(`${origin}/control/health`, {
      headers,
      signal: AbortSignal.timeout(2000),
    });
    const details = await health.json();
    if (
      !health.ok ||
      !details.ok ||
      details.instanceId !== info.instanceId ||
      details.pid !== info.pid
    )
      return null;
    const response = await fetch(`${origin}/control/open`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}
