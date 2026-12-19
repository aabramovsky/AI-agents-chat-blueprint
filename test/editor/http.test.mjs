import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startServer, findHost } from "../../src/editor/server.mjs";
import { describedError } from "../../src/editor/layout.mjs";
import { AttachmentStore } from "../../src/editor/attachments.mjs";

async function setup(t, options = {}) {
  const home = mkdtempSync(
    join(
      process.env.ACHAT_TEST_TMP ||
        tmpdir(),
      "editor-http-",
    ),
  );
  const log = [];
  mkdirSync(join(home, 'chat-one'));
  writeFileSync(join(home, 'chat-one', 'chat.json'), JSON.stringify({ id: 'chat-one' }));
  const manager = {
    events: new EventEmitter(),
    calls: [],
    attachments: (chat, agent = null) => { if (chat !== 'chat-one') throw Object.assign(new Error('no chat'), { code: 'not-found' }); return new AttachmentStore(join(home, chat), agent, {
      chatId: chat, paths: { files: join(home, chat, 'attachments', 'files'), records: join(home, chat, 'attachments', 'records') },
    }); },
    snapshot: () => ({
      schema: 1,
      projects: [{ id: "project-one", paths: [home] }],
      chats: [{ id: "chat-one", projectId: "project-one", agents: [{ id: "a" }, { id: "b" }] }],
    }),
    chat(id) {
      const chat = this.snapshot().chats.find(item => item.id === id);
      if (!chat) throw describedError("not-found", `no such chat: ${id}`, "errors.lookup.noChat", { id });
      return chat;
    },
    discover: async () => [{ id: "test", ok: true, models: [] }],
    history(chat, agent, { after = 0, limit = 500, tail } = {}) {
      const all = log.filter((e) => e.chatId === chat && e.agentId === agent);
      return {
        events: tail
          ? all.slice(-tail)
          : all.filter((e) => e.seq > after).slice(0, limit),
        last: all.at(-1)?.seq || 0,
      };
    },
    sendInput: async (...args) => {
      manager.calls.push(args);
      return { inputId: "input" };
    },
    resolveApproval: async (...args) => {
      manager.calls.push(args);
    },
    setPermissions: async (...args) => { manager.calls.push(args); return { id: args[0] }; },
    close: async ({ stopAgents } = {}) => {
      manager.calls.push(["close", stopAgents]);
    },
  };
  const host = await startServer({
    home,
    manager,
    folderPicker: async () => "P:/project",
    ...options,
  });
  t.after(async () => {
    await host.close();
    rmSync(home, { recursive: true, force: true });
  });
  const key = new URLSearchParams(new URL(host.url).hash.slice(1)).get("key");
  const request = (path, method = "GET", body, headers = {}) =>
    fetch(host.origin + path, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const auth = await request("/api/auth", "POST", { key });
  assert.equal(auth.status, 200);
  const cookie = auth.headers.get("set-cookie").split(";")[0];
  const { attachmentKey } = await auth.json();
  const api = (path, method = "GET", body, headers = {}) =>
    request(path, method, body, { cookie, 'x-attachment-key': attachmentKey, ...headers });
  return { home, manager, host, log, request, api, key, cookie, attachmentKey };
}

test("HTTP: global limits require window auth and refresh does not accept provider arguments", async t => {
  const x = await setup(t);
  x.manager.limits = { snapshot: history => { x.manager.calls.push(history); return { providers: [] }; } };
  x.manager.refreshLimits = (...args) => x.manager.calls.push(args);
  assert.equal((await x.request("/api/limits")).status, 401);
  assert.equal((await x.api("/api/limits")).status, 200);
  assert.equal((await x.api("/api/limits?history=1")).status, 200);
  assert.equal((await x.api("/api/limits", "POST", { executable: "ignored", url: "ignored" })).status, 200);
  assert.deepEqual(x.manager.calls, [false, true, [], undefined]);
  assert.equal((await x.api("/limits.js")).status, 200);
});

test("HTTP: token usage validates authentication, cursor, task filter and revision", async t => {
  const x = await setup(t);
  const endpoint = "/api/chats/chat-one/agents/a/token-usage";
  x.manager.tokenHistory = (...args) => { x.manager.calls.push(args); return { turns: 12, rows: [] }; };
  assert.equal((await x.request(endpoint)).status, 401);
  assert.equal((await x.api(endpoint + "?before=-1")).status, 400);
  assert.equal((await x.api(endpoint + "?before=12")).status, 200);
  assert.equal((await x.api(endpoint + "?scope=all")).status, 200);
  assert.equal((await x.api(endpoint + "?scope=bad")).status, 400);
  assert.equal((await x.api(endpoint + "?unassigned=2")).status, 400);
  assert.equal((await x.api(endpoint + "?taskRevision=-1")).status, 400);
  assert.equal((await x.api(endpoint + "?taskRevision=1&taskRevision=3")).status, 400);
  assert.equal((await x.api(endpoint + "?scope=all&before=8&unassigned=1&taskRevision=3")).status, 200);
  assert.deepEqual(x.manager.calls, [["chat-one", "a", 12, false, false, null],
    ["chat-one", "a", undefined, true, false, null], ["chat-one", "a", 8, true, true, "3"]]);
  assert.equal((await x.request("/api/chats/chat-one/tasks")).status, 401);
  assert.equal((await x.api("/tasks.js")).status, 200);
});

test("HTTP: authenticated attachment upload, raster preview, isolation and HTML kept as a file", async t => {
  const x = await setup(t), endpoint = '/api/chats/chat-one/attachments';
  const upload = (name, bytes, cookie = x.cookie, extra = {}) => fetch(x.host.origin + endpoint + '?agent=a', {
    method: 'POST', headers: { cookie, 'content-type': 'application/octet-stream', 'x-attachment-name': encodeURIComponent(name), ...extra }, body: bytes,
  });
  assert.equal((await upload('x', 'x', '')).status, 401);
  assert.equal((await upload('x', 'x', x.cookie, { origin: 'https://example.org' })).status, 403);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
  const { attachment } = await (await upload('скрин (1).png', png)).json();
  assert.equal(attachment.name, 'скрин (1).png'); assert.equal(attachment.mode, 'image');
  const preview = `${endpoint}/${attachment.id}/preview`;
  assert.equal((await x.request(preview)).status, 401);
  const response = await x.api(preview);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  assert.equal((await x.api(`/api/chats/chat-two/attachments/${attachment.id}/preview`)).status, 404);
  const html = (await (await upload('page.html', '<script>alert(1)</script>')).json()).attachment;
  assert.equal(html.mode, 'copy'); assert.equal((await x.api(`${endpoint}/${html.id}/preview`)).status, 400);
  assert.equal((await x.api(endpoint + '?agent=a', 'POST', { path: '../relative' })).status, 400);
  assert.equal((await x.request(endpoint + '?agent=a', 'POST', { path: 'C:/any-file' }, { cookie: x.cookie })).status, 403);
  const fromPath = await x.api(endpoint + '?agent=a', 'POST', { path: attachment.path });
  assert.equal(fromPath.status, 200);
  assert.equal((await fromPath.json()).attachment.agentId, 'a');
});

test("HTTP: one-use window key, HttpOnly cookie, cross-origin and host boundary", async (t) => {
  const x = await setup(t);
  assert.equal((await x.request("/api/state")).status, 401);
  assert.equal(
    (await x.request("/api/auth", "POST", { key: x.key })).status,
    401,
  );
  assert.equal((await x.api("/api/state")).status, 200);
  assert.equal(
    (
      await x.api("/api/state", "GET", undefined, {
        origin: "https://outside.example",
      })
    ).status,
    403,
  );
  const badHost = await new Promise((ok, reject) => {
    const req = httpRequest(
      x.host.origin + "/api/state",
      { headers: { host: "outside.example", cookie: x.cookie } },
      (res) => {
        res.resume();
        ok(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(badHost, 403);
  assert.equal(
    (
      await x.api("/api/state", "GET", undefined, {
        "sec-fetch-site": "cross-site",
      })
    ).status,
    403,
  );
  const minted = await findHost(x.home);
  assert.equal(minted.port, x.host.port);
  const key = new URLSearchParams(new URL(minted.url).hash.slice(1)).get("key");
  const auth = await x.request("/api/auth", "POST", { key });
  assert.match(auth.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
  assert.equal((await x.request("/control/open", "POST", {})).status, 401);
  assert.equal((await x.request("/app.js")).status, 200);
  const composerResize = await x.request("/composer-resize.js");
  assert.equal(composerResize.status, 200);
  assert.match(composerResize.headers.get("content-type"), /javascript/);
  const toolRail = await x.request("/tool-rail.js");
  assert.equal(toolRail.status, 200);
  assert.match(toolRail.headers.get("content-type"), /javascript/);
  assert.match(await toolRail.text(), /export function createToolRail/);
  const bridge = await x.request("/desktop.js");
  assert.equal(bridge.status, 200);
  assert.match(bridge.headers.get("content-type"), /text\/javascript/);
  assert.match(await bridge.text(), /export function revealInDesktop/);
  const icon = await x.request("/favicon.ico");
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get("content-type"), "image/vnd.microsoft.icon");
  assert.deepEqual(
    Buffer.from(await icon.arrayBuffer()),
    readFileSync(new URL("../../src/editor/ui/icon.ico", import.meta.url)),
  );
  for (const path of ["/icon.svg", "/icon-small.svg"]) {
    const svg = await x.request(path);
    assert.equal(svg.status, 200);
    assert.equal(svg.headers.get("content-type"), "image/svg+xml");
    assert.match(await svg.text(), /<svg/);
  }
  assert.match(
    (await x.request("/")).headers.get("content-security-policy"),
    /script-src 'self'/,
  );
});

test("HTTP: Markdown images require a window key and a known chat member, return only raster bytes", async t => {
  const x = await setup(t), url = "/api/links/image";
  const file = { chatId: "chat-one", agentId: "a", target: "preview.gif" };
  const bytes = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  writeFileSync(join(x.home, file.target), bytes);
  assert.equal((await x.request(url, "POST", file)).status, 401);
  assert.equal((await x.request(url, "POST", file, { cookie: x.cookie })).status, 403);
  const shown = await x.api(url, "POST", file);
  assert.equal(shown.status, 200);
  assert.equal(shown.headers.get("content-type"), "image/gif");
  assert.equal(shown.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await shown.arrayBuffer()), bytes);
  for (const change of [{ agentId: "unknown" }, { chatId: "missing" }, { target: "absent.png" },
    { target: "https://example.org/test.png" }, { target: "//example.invalid/share/test.png", checkNetwork: true }])
    assert.equal((await x.api(url, "POST", { ...file, ...change })).status, 404);
  assert.deepEqual(x.manager.calls, []);
});

test("HTTP: links require local authentication, resolve against the chat, and reveal without executing files", async (t) => {
  const opened = [];
  const x = await setup(t, { linkOpener: async link => opened.push(link) });
  const web = { target: "https://example.org/a?b=1&c=2", action: "browser" };
  assert.equal((await x.request("/api/links/open", "POST", web)).status, 401);
  assert.equal((await x.api("/api/links/open", "POST", web, { origin: "https://outside.example" })).status, 403);
  assert.equal(opened.length, 0);
  const file = { target: "run/host.json", chatId: "chat-one", agentId: "a" };
  const resolved = await (await x.api("/api/links/resolve", "POST", file)).json();
  assert.equal(resolved.path, join(x.home, "run", "host.json"));
  assert.equal(resolved.exists, true);
  assert.equal(opened.length, 0); // Viewing a path never launches anything.
  assert.equal((await x.api("/api/links/open", "POST", { ...file, action: "browser" })).status, 400);
  assert.equal((await x.api("/api/links/open", "POST", { ...web, action: "reveal" })).status, 400);
  assert.equal((await x.api("/api/links/open", "POST", { ...file, action: "reveal" })).status, 200);
  assert.equal(opened[0].physicalPath, resolved.physicalPath);
  assert.equal((await x.api("/api/links/open", "POST", web)).status, 200);
  assert.equal(opened[1].target, web.target);
  for (const target of ["javascript:alert(1)", "data:text/html,hello", "shell:AppsFolder", "ms-settings:privacy", "https://user:pass@example.org/"]) {
    assert.equal((await x.api("/api/links/open", "POST", { target, action: "browser" })).status, 400, target);
  }
  assert.equal((await x.api("/api/links/open", "POST", { ...file, target: "absent.txt", action: "reveal" })).status, 404);
  assert.equal((await x.api("/api/links/resolve", "POST", { ...file, chatId: "missing" })).status, 400);
  if (process.platform === "win32") {
    const unc = { target: "\\\\example.invalid\\share\\report.txt", action: "reveal" };
    const preview = await (await x.api("/api/links/resolve", "POST", unc)).json();
    assert.equal(preview.requiresNetworkCheck, true);
    assert.equal(preview.exists, null);
    assert.equal((await x.api("/api/links/open", "POST", unc)).status, 409);
  }
  assert.equal(opened.length, 2);
  assert.equal((await x.request("/links.js")).status, 200);
  assert.equal((await x.request("/markdown.js")).status, 200);
});

test("HTTP: permission switches are authenticated and target only the named participant", async t => {
  const s = await setup(t);
  const route = '/api/chats/chat-one/agents/b/permissions';
  assert.equal((await s.request(route, 'POST', { permissions: 'manual' })).status, 401);
  assert.equal((await s.api(route, 'POST', { permissions: 'manual' })).status, 200);
  assert.deepEqual(s.manager.calls, [['chat-one', 'b', { permissions: 'manual' }]]);
  const module = await s.request('/permission-modes.js');
  assert.equal(module.status, 200);
  assert.match(await module.text(), /canonicalPermission/);
});

test('HTTP: permanent chat and project deletion use authenticated confirmations, including cancellation', async t => {
  const x = await setup(t);
  x.manager.removeConfirmed = (...args) => { x.manager.calls.push(args); return { id: 'a-1' }; };
  x.manager.removalAction = (...args) => { x.manager.calls.push(args); };
  for (const kind of ['projects', 'chats']) {
    const route = '/api/' + kind + '/one/delete';
    const expected = { name: 'A', chats: [{ id: 'chat', name: 'A', teamRevision: 1 }] };
    assert.equal((await x.request(route, 'POST', expected)).status, 401);
    assert.equal((await x.api(route, 'POST', expected)).status, 202);
    assert.deepEqual(x.manager.calls.pop(), [kind, 'one', expected]);
  }
  const cancel = '/api/removals/a-1/cancel';
  assert.equal((await x.request(cancel, 'POST', {})).status, 401);
  assert.equal((await x.api(cancel, 'POST', {})).status, 200);
  assert.deepEqual(x.manager.calls, [['a-1', 'cancel']]);
});

test('HTTP: full team edits require a revision and invitations pass the owner name', async t => {
  const x = await setup(t);
  x.manager.updateChat = (...args) => { x.manager.calls.push(args); return { id: args[0] }; };
  x.manager.inviteGuest = (...args) => { x.manager.calls.push(args); return { id: args[0] }; };
  assert.equal((await x.api('/api/chats/chat-one', 'PATCH', { agents: [] })).status, 409);
  assert.equal(x.manager.calls.length, 0);
  assert.equal((await x.api('/api/chats/chat-one', 'PATCH', { agents: [], teamRevision: 2 })).status, 200);
  assert.deepEqual(x.manager.calls[0], ['chat-one', { agents: [], teamRevision: 2 }]);
  const route = '/api/chats/chat-one/invitation';
  assert.equal((await x.request(route, 'POST', {})).status, 401);
  assert.equal((await x.api(route, 'POST', { name: 'Ревьюер' })).status, 200);
  assert.deepEqual(x.manager.calls[1], ['chat-one', { name: 'Ревьюер' }]);
  const change = { agents: [{ id: 'kept' }], teamRevision: 3, exportAgentIds: ['former'] };
  assert.equal((await x.request('/api/chats/chat-one', 'PATCH', change)).status, 401);
  assert.equal((await x.api('/api/chats/chat-one', 'PATCH', change)).status, 200);
  assert.deepEqual(x.manager.calls[2], ['chat-one', { agents: change.agents, teamRevision: 3 }, ['former']]);
});

test("HTTP: validated JSON routes preserve text and dispatch approval to its participant", async (t) => {
  const x = await setup(t);
  const input = "/api/chats/chat-one/agents/a/input";
  const text = "Первая строка\nВторая строка «текст» <script>alert(1)</script>";
  assert.equal(
    (await x.api(input, "POST", { text, whenBusy: "queue" })).status,
    200,
  );
  assert.deepEqual(x.manager.calls[0], [
    "chat-one",
    "a",
    { text, whenBusy: "queue" },
  ]);
  await x.api("/api/chats/chat-one/agents/a/decision", "POST", {
    id: "approve-1",
    decision: "deny",
  });
  assert.deepEqual(x.manager.calls[1], [
    "chat-one",
    "a",
    "approve-1",
    { decision: "deny" },
  ]);
  assert.equal(
    (await x.api(input, "POST", { text }, { "content-type": "text/plain" }))
      .status,
    415,
  );
  assert.equal((await x.api(input, "POST", [])).status, 400);
  assert.equal(
    (await x.api(input, "POST", { text: "x".repeat(1024 * 1024) })).status,
    413,
  );
  assert.equal((await x.api("/api/chats/unknown/events")).status, 404);
  assert.equal((await x.api("/api/chats/%FF/start", "POST", {})).status, 400);
  assert.deepEqual(await (await x.api("/api/pick-folder", "POST", {})).json(), {
    path: "P:/project",
  });
});

function event(agentId, seq, data = {}) {
  return {
    chatId: "chat-one",
    agentId,
    seq,
    at: "2026-11-30T17:00:00Z",
    type: "text",
    data,
  };
}
async function readUntil(reader, condition) {
  let result = "";
  while (!condition(result)) {
    const part = await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error("SSE timeout")), 3000);
        timer.unref();
      }),
    ]);
    if (part.done) throw new Error("SSE closed too early");
    result += new TextDecoder().decode(part.value);
  }
  return result;
}

test("HTTP: one SSE replays per-agent cursors, carries deltas and cleans listeners on disconnect", async (t) => {
  const x = await setup(t);
  x.log.push(event("a", 1), event("a", 2), event("b", 1), event("b", 2));
  const abort = new AbortController();
  const response = await fetch(x.host.origin + "/api/events?chat=chat-one", {
    headers: { cookie: x.cookie, "Last-Event-ID": "a:1,b:1" },
    signal: abort.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const initial = await readUntil(reader, (s) => s.includes("event: state"));
  assert.equal((initial.match(/event: agent/g) || []).length, 2);
  assert.match(initial, /id: a:2,b:2/);
  assert.doesNotMatch(initial, /"seq":1[,}]/);
  x.manager.events.emit("event", event("b", null, { delta: "streaming" }));
  const delta = await readUntil(reader, (s) => s.includes("streaming"));
  assert.doesNotMatch(delta, /^id:/m);
  // The owner adds a participant after opening the window. Its first event must
  // arrive on the existing stream; events from another chat must not leak.
  x.manager.events.emit("event", { ...event("newcomer", 1), chatId: "other-chat" });
  x.manager.events.emit("event", event("newcomer", 1, { text: "joined-here" }));
  const added = await readUntil(reader, s => s.includes('joined-here'));
  assert.match(added, /id: a:2,b:2,newcomer:1/);
  assert.doesNotMatch(added, /other-chat/);
  // User input is usable while the stream stays open.
  assert.equal(
    (
      await x.api("/api/chats/chat-one/agents/a/input", "POST", {
        text: "hello",
      })
    ).status,
    200,
  );
  abort.abort();
  await reader.cancel().catch(() => {});
  for (let i = 0; i < 20 && x.manager.events.listenerCount("event"); i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(x.manager.events.listenerCount("event"), 0);
  assert.equal(x.manager.events.listenerCount("state"), 0);
  assert.equal(
    (await x.api("/api/events?chat=chat-one&after=alien:5")).status,
    400,
  );
});

test("HTTP: history pagination does not skip after the first thousand events", async (t) => {
  const x = await setup(t);
  for (let i = 1; i <= 2301; i++) x.log.push(event("a", i));
  const abort = new AbortController();
  const response = await fetch(x.host.origin + "/api/events?chat=chat-one&after=a:0,b:0", {
    headers: { cookie: x.cookie }, signal: abort.signal,
  });
  const reader = response.body.getReader();
  const initial = await readUntil(reader, (s) => s.includes("event: state"));
  assert.equal((initial.match(/event: agent/g) || []).length, 2301);
  assert.match(initial, /id: a:2301,b:0/);
  abort.abort();
  await reader.cancel().catch(() => {});
});

test("HTTP: live events emitted during replay appear once and initial history is bounded", async (t) => {
  const x = await setup(t);
  for (let i = 1; i <= 230; i++) x.log.push(event("a", i));
  const history = x.manager.history;
  x.manager.history = (...args) => {
    const result = history(...args);
    if (args[1] === "a") x.manager.events.emit("event", event("a", 230));
    return result;
  };
  const abort = new AbortController();
  const response = await fetch(x.host.origin + "/api/events?chat=chat-one", {
    headers: { cookie: x.cookie },
    signal: abort.signal,
  });
  const reader = response.body.getReader();
  const initial = await readUntil(reader, (s) => s.includes("event: state"));
  assert.equal((initial.match(/event: agent/g) || []).length, 200);
  abort.abort();
  await reader.cancel().catch(() => {});
});

test("HTTP: closing a window leaves the manager running; explicit shutdown stops it", async (t) => {
  const x = await setup(t);
  await x.api("/api/state");
  assert.equal(x.manager.calls.length, 0);
  assert.equal(
    (await x.api("/api/shutdown", "POST", { stopAgents: true })).status,
    200,
  );
  for (let i = 0; i < 20; i++) {
    try {
      readFileSync(join(x.home, "run", "host.json"));
    } catch {
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(x.manager.calls, [["close", true]]);
  assert.equal(await findHost(x.home), null);
});

test("HTTP: tasks preserve the Manager's not-found error for unknown chats", async t => {
  const x = await setup(t);
  assert.equal((await x.api("/api/chats/unknown/tasks")).status, 404);
});

test("HTTP: bounded delivery view and explicit retry both require authentication", async (t) => {
  const x = await setup(t);
  const result = { chatId: "chat-one", total: 1, messages: [{
    id: "message-1", from: "a", to: ["b"], text: "<script>not markup</script>",
    recipients: [{ id: "b", status: "pending", reason: "stopped", at: null }],
  }] };
  x.manager.delivery = async (chat, options) => {
    if (chat !== "chat-one") throw Object.assign(new Error("Unknown chat"), { code: "not-found" });
    x.manager.calls.push(["delivery", chat, options]);
    return result;
  };
  x.manager.retryDelivery = (chat, body) => {
    if (!x.manager.chat(chat).agents.some(agent => agent.id === body.agentId))
      throw Object.assign(new Error("Unknown agent"), { code: "not-found" });
    x.manager.calls.push(["retryDelivery", chat, body]);
    return { checking: true };
  };
  assert.equal((await x.request("/api/chats/chat-one/delivery")).status, 401);
  assert.deepEqual(await (await x.api("/api/chats/chat-one/delivery?limit=999999")).json(), result);
  assert.deepEqual(x.manager.calls, [["delivery", "chat-one", { limit: 100 }]]);
  assert.equal((await x.api("/api/chats/unknown/delivery")).status, 404);
  assert.equal((await x.api("/api/chats/unknown/delivery", "POST", { agentId: "a" })).status, 404);
  assert.equal((await x.api("/api/chats/chat-one/delivery", "POST", {})).status, 404);
  const retry = { agentId: "b", key: "retry-1", resume: true };
  assert.equal((await x.request("/api/chats/chat-one/delivery", "POST", retry)).status, 401);
  const response = await x.api("/api/chats/chat-one/delivery", "POST", retry);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { checking: true });
  assert.deepEqual(x.manager.calls.slice(1), [["retryDelivery", "chat-one", retry]]);
});
