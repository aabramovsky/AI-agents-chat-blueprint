import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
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
import { resolveLink, linkContext } from "./links.mjs";
import { openSystemLink } from "./native/desktop.mjs";
import { COPY_LIMIT } from "./attachments.mjs";
import { homePaths } from "./layout.mjs";
import { createCommands } from "./commands.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const COOKIE = "achat_editor_session";
const MAX_BODY = 1024 * 1024;
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/links.js", ["links.js", "text/javascript; charset=utf-8"]],
  ["/desktop.js", ["desktop.js", "text/javascript; charset=utf-8"]],
  ["/permission-modes.js", ["../permissions.mjs", "text/javascript; charset=utf-8"]],
  ["/attachments.js", ["attachments.js", "text/javascript; charset=utf-8"]],
  ["/appearance.js", ["appearance.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/favicon.ico", ["icon.ico", "image/vnd.microsoft.icon"]],
  ["/icon.svg", ["icon.svg", "image/svg+xml"]],
  ["/icon-small.svg", ["icon-small.svg", "image/svg+xml"]],
]);
function secret() {
  return randomBytes(32).toString("hex");
}
function equal(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function fail(message, code = "invalid") {
  return Object.assign(new Error(message), { code });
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
function cookie(req) {
  return (req.headers.cookie || "")
    .split(";")
    .map((x) => x.trim())
    .find((x) => x.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
}
export async function pickFolder() {
  if (process.platform !== "win32")
    throw fail(
      "Введите путь к папке вручную: системный выбор доступен в Windows.",
    );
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
              fail("Не удалось открыть выбор папки. Введите путь вручную."),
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
  linkOpener = (link) => openSystemLink(home, link),
  publish = true,
  telegramService = null,
}) {
  home = resolve(home);
  const controlKey = secret(),
    instanceId = secret(),
    windows = new Map(),
    sessions = new Map(),
    streams = new Set();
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
    } catch (error) { return { identity: null, peers: [], links: [], error: String(error?.message ?? error).slice(0, 300) }; }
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
  function windowUrl() {
    const now = Date.now();
    for (const [key, expires] of windows)
      if (expires < now) windows.delete(key);
    const key = secret();
    windows.set(key, now + 120000);
    return `${origin}/#key=${key}`;
  }
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    try {
      if (req.headers.host !== host)
        throw fail("Invalid Host header", "forbidden");
      if (req.headers.origin && req.headers.origin !== origin)
        throw fail("Cross-origin requests are not allowed", "forbidden");
      if (req.headers["sec-fetch-site"] === "cross-site")
        throw fail("Cross-site requests are not allowed", "forbidden");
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
          port: server.address().port,
          pid: process.pid,
        });
      }
      if (url.pathname === "/api/auth" && req.method === "POST") {
        const { key } = await body(req);
        const expires = typeof key === "string" ? windows.get(key) : null;
        if (!expires || expires < Date.now())
          throw fail(
            "Ссылка запуска устарела. Откройте редактор через launcher.",
            "unauthorized",
          );
        windows.delete(key);
        const session = secret();
        const attachmentKey = secret();
        sessions.set(session, attachmentKey);
        return json(
          res,
          200,
          { ok: true, attachmentKey },
          {
            "Set-Cookie": `${COOKIE}=${session}; HttpOnly; SameSite=Strict; Path=/`,
          },
        );
      }
      if (assets.has(url.pathname) && req.method === "GET") {
        const [name, mime] = assets.get(url.pathname);
        res.writeHead(200, {
          "Content-Type": mime,
          "Cache-Control": "no-store",
        });
        res.end(readFileSync(join(ui, name)));
        return;
      }
      if (!sessions.has(cookie(req)))
        throw fail(
          "Откройте редактор через launcher, чтобы подключиться.",
          "unauthorized",
        );
      if (url.pathname === '/api/command' && req.method === 'POST')
        return json(res, 200, await commands.execute(await body(req), { origin: { source: 'gui' } }));
      if (url.pathname === '/api/telegram' && req.method === 'GET')
        return json(res, 200, telegramService?.status() ?? { configured: false, available: false });
      if (url.pathname.startsWith('/api/telegram/') && req.method === 'POST') {
        if (!telegramService) throw fail('Telegram недоступен в этом хосте', 'not-running');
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
        if (req.method === 'POST' && !agentId) throw fail('Выберите участника для вложения');
        const store = manager.attachments(decodeURIComponent(attachmentPath[1]), agentId);
        if (req.method === "POST" && !attachmentPath[2]) {
          let attachment;
          if ((req.headers["content-type"] || "").startsWith("application/json")) {
            if (req.headers['x-attachment-key'] !== sessions.get(cookie(req)))
              throw fail('Для передачи пути откройте новое окно редактора через launcher.', 'forbidden');
            const data = await body(req);
            if (typeof data.path !== "string") throw fail("Нужен путь к файлу");
            attachment = await store.add({ path: data.path });
          } else if (req.headers["content-type"] === "application/octet-stream") {
            const chunks = []; let size = 0;
            for await (const chunk of req) {
              size += chunk.length;
              if (size > COPY_LIMIT) throw fail("Файл больше 20 МБ. Передайте его по пути из Проводника.", "too-large");
              chunks.push(chunk);
            }
            attachment = await store.add({ name: decodeURIComponent(req.headers["x-attachment-name"] || "file"), bytes: Buffer.concat(chunks) });
          } else throw fail("Неподдерживаемый формат загрузки", "unsupported-media");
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
      if (url.pathname === "/api/state" && req.method === "GET")
        return json(res, 200, {
          ...manager.snapshot(),
          dataDir: home,
          providers: catalogue,
          machines: machinesSummary(),
        });
      if (url.pathname === "/api/catalog" && req.method === "GET")
        return json(res, 200, {
          providers: await catalog(url.searchParams.get("refresh") === "1"),
        });
      if (url.pathname === '/api/settings/appearance' && req.method === 'PATCH')
        return json(res, 200, { appearance: manager.configureAppearance(await body(req)) });
      if (url.pathname === "/api/discover" && req.method === "POST") {
        await body(req);
        return json(res, 200, { providers: await catalog(true) });
      }
      const deliveryPath = url.pathname.match(/^\/api\/chats\/([^/]+)\/delivery$/);
      if (deliveryPath && req.method === "GET")
        return json(res, 200, await manager.delivery(decodeURIComponent(deliveryPath[1]), { limit: 100 }));
      if (url.pathname === "/api/events" && req.method === "GET") {
        // One connection per window leaves HTTP/1.1 slots free for user input.
        const chatId = url.searchParams.get("chat");
        const chat = chatId
          ? manager.snapshot().chats.find((item) => item.id === chatId)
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
        let replaying = true;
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
          if (replaying) buffer.push(event);
          else emit(event);
        };
        const stateListener = (event) => {
          if (!replaying)
            res.write(`event: state\ndata: ${JSON.stringify(event)}\n\n`);
        };
        manager.events.on("event", agentListener);
        manager.events.on("state", stateListener);
        const cleanup = () => {
          manager.events.off("event", agentListener);
          manager.events.off("state", stateListener);
          streams.delete(res);
        };
        try {
          const pages = [];
          for (const agent of chat?.agents || []) {
            const options = supplied
              ? { after: cursors[agent.id], limit: 1000 }
              : { tail: 200, limit: 1000 };
            pages.push({
              agent,
              page: await manager.history(chatId, agent.id, options),
            });
          }
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write(": connected\n\n");
          streams.add(res);
          for (let { agent, page } of pages) {
            while (true) {
              for (const event of page.events) emit(event);
              if (page.events.length < 1000) break;
              page = await manager.history(chatId, agent.id, {
                after: cursors[agent.id],
                limit: 1000,
              });
            }
          }
          replaying = false;
          buffer.forEach(emit);
          res.write("event: state\ndata: {}\n\n");
          const timer = setInterval(() => res.write(": keep-alive\n\n"), 20000);
          timer.unref();
          req.on("close", () => {
            clearInterval(timer);
            cleanup();
          });
        } catch (error) {
          cleanup();
          throw error;
        }
        return;
      }
      if (url.pathname === "/api/projects" && req.method === "POST")
        return json(res, 200, {
          project: await manager.saveProject(await body(req)),
        });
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
        if (operation === 'external' && !rawGuest && req.method === 'GET') return json(res, 200, await manager.guests(id));
        if (operation === 'invitation' && !rawGuest && req.method === 'POST') {
          return json(res, 200, await manager.inviteGuest(id, await body(req)));
        }
        if (operation === 'external' && rawGuest && req.method === 'POST') {
          await body(req); return json(res, 200, await manager.disconnectGuest(id, decodeURIComponent(rawGuest)));
        }
      }
      const chatPath = url.pathname.match(
        /^\/api\/chats\/([^/]+)(?:\/(start|stop|retry-storage))?$/,
      );
      if (chatPath) {
        const chatId = decodeURIComponent(chatPath[1]),
          operation = chatPath[2];
        if (!operation && ["PATCH", "PUT"].includes(req.method)) {
          const changes = await body(req);
          if (changes.agents !== undefined && !Number.isInteger(changes.teamRevision))
            throw fail('Откройте форму команды заново: не передана версия состава', 'conflict');
          return json(res, 200, {
            chat: await manager.updateChat(chatId, changes),
          });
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
        /^\/api\/chats\/([^/]+)\/(?:participants|agents)\/([^/]+)\/(input|interrupt|start|recover|permissions|decision|approvals\/([^/]+))$/,
      );
      if (participant) {
        const [, rawChat, rawAgent, operation, approvalId] = participant;
        const chatId = decodeURIComponent(rawChat),
          agentId = decodeURIComponent(rawAgent);
        if (req.method === "POST") {
          const data = await body(req);
          if (operation === 'start') return json(res, 200, { chat: await manager.startMember(chatId, agentId) });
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
      if (["/api/links/resolve", "/api/links/open"].includes(url.pathname) && req.method === "POST") {
        const data = await body(req);
        const link = await resolveLink(data.target, { ...linkContext(manager.snapshot(), data), checkNetwork: data.checkNetwork === true });
        if (url.pathname === "/api/links/open") {
          if ((link.kind === "web" && data.action !== "browser") || (link.kind === "file" && data.action !== "reveal"))
            throw fail("Действие не соответствует типу ссылки.");
          if (link.requiresNetworkCheck) throw fail("Сначала подтвердите обращение к указанному сетевому узлу.", "conflict");
          if (link.kind === "file" && !link.exists) throw fail(link.error, "not-found");
          await linkOpener(link);
        }
        return json(res, 200, link);
      }
      if (url.pathname === "/api/pick-folder" && req.method === "POST") {
        await body(req);
        if (folderPending) throw fail("Выбор папки уже открыт.", "conflict");
        folderPending = true;
        try {
          return json(res, 200, { path: await folderPicker() });
        } finally {
          folderPending = false;
        }
      }
      if (url.pathname === "/api/shutdown" && req.method === "POST") {
        const options = await body(req);
        await telegramService?.close();
        await manager.close({ stopAgents: options.stopAgents === true });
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
        error: { code: error.code || "internal", message: error.message,
          ...(error.details?.agentId ? { details: { agentId: error.details.agentId } } : {}) },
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
  async function close({ stopAgents = false, closeManager = true } = {}) {
    if (closing) return;
    await telegramService?.close();
    if (closeManager) await manager.close({ stopAgents });
    closing = true;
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
