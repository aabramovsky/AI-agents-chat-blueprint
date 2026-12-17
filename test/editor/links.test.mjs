import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseLinks, classifyLink } from "../../src/editor/ui/links.js";
import { fileTarget, resolveLink, linkContext, markdownImage } from "../../src/editor/links.mjs";
import { scratch, cleanup } from "../core/helpers.mjs";

const links = text => parseLinks(text).filter(p => p.type === "link");
test("links: owner's Markdown example, bare addresses, balanced punctuation and literal labels", () => {
  assert.deepEqual(parseLinks("Готово: [открыть резюме](P:/ExampleProject/index.html)."), [
    { type: "text", text: "Готово: " },
    { type: "link", label: "открыть резюме", kind: "file", target: "P:/ExampleProject/index.html" },
    { type: "text", text: "." },
  ]);
  assert.equal(links("См. https://example.org/Function_(math). Потом.")[0].target, "https://example.org/Function_(math)");
  assert.equal(links("(https://example.org/?a=1&b=2)")[0].target, "https://example.org/?a=1&b=2");
  assert.equal(links('[сайт](https://example.org/a_(b) "Описание")')[0].target, "https://example.org/a_(b)");
  assert.equal(links("[<img src=x onerror=alert(1)>](https://example.org)")[0].label, "<img src=x onerror=alert(1)>");
  assert.equal(links("[путь](<P:/Example project/report (1).md>)")[0].target, "P:/Example project/report (1).md");
  assert.equal(links("`P:\\Example project\\отчёт.md` и P:\\project\\index.html").length, 2);
  assert.equal(links("<file:///P:/Example%20project/report.md>")[0].kind, "file");
  assert.equal(links("[файл](docs/report.md)")[0].kind, "file");
  assert.equal(links("[строка](README.md:12:4)")[0].kind, "file");
  assert.equal(links("`src/editor/manager.mjs:120`")[0].kind, "file");
  assert.equal(links("См. src/editor/manager.mjs:120.")[0].target, "src/editor/manager.mjs:120");
  assert.equal(links("[сайт](www.example.com)")[0].target, "https://www.example.com/");
  assert.equal(links("[note: см. https://example.org и дальше").length, 1);
});

test("links: plain text leaves image syntax, inert schemes, commands and fenced code alone", () => {
  for (const text of [
    "[x](javascript:alert(1))", "[x](data:text/html,hello)", "[x](shell:AppsFolder)",
    "[x](ms-settings:privacy)", "[x](mailto:user@example.org)", "[x](#section)",
    "![image](https://example.org/image.png)", "`curl https://example.org/`",
    "```sh\ncurl https://example.org/\n```", "~~~\nhttps://example.org/\n~~~",
    "https://user:pass@example.org/", "[x](https://example.org/\nattack)",
    "Закрой тег </summary> и </div>.", "Команды `/help` и `/compact`, адрес `/api/state`.",
    "[файл](report\u202efdp.exe)",
  ]) assert.equal(links(text).length, 0, text);
  for (const value of [null, {}, "", "https://example.org/\r\nanything", "javascript:alert(1)"])
    assert.equal(classifyLink(value, { explicit: true }), null);
});

test("Markdown images: local roots, portable Codex Temp, directory links and size limits", async t => {
  const root = scratch("md-image");
  t.after(() => cleanup(root));
  const cwd = path.join(root, "work"), outside = path.join(root, "work-extra");
  const temp = path.join(root, "cache"), codexHome = path.join(root, "portable", "Home");
  const scratchDir = path.join(root, "portable", "Temp");
  const context = { cwd, project: { paths: [cwd] }, agent: { provider: "codex" } };
  const preview = file => markdownImage(file, context, { temp, codexHome });
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFgAI/OU127gAAAABJRU5ErkJggg==", "base64");
  for (const dir of [cwd, outside, temp, scratchDir]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "тест (1).png"), bytes);
  }
  assert.deepEqual((await preview("тест (1).png")).bytes, bytes);
  assert.equal((await preview(pathToFileURL(path.join(temp, "тест (1).png")).href)).mime, "image/png");
  assert.equal((await preview(path.join(scratchDir, "тест (1).png"))).mime, "image/png");
  context.agent.provider = "claude";
  assert.equal(await preview(path.join(scratchDir, "тест (1).png")), null);
  symlinkSync(outside, path.join(cwd, "alias"), process.platform === "win32" ? "junction" : "dir");
  writeFileSync(path.join(cwd, "wrong.png"), "<svg></svg>");
  writeFileSync(path.join(cwd, "large.png"), Buffer.concat([bytes, Buffer.alloc(4 * 1024 * 1024)]));
  const wide = Buffer.from(bytes); wide.writeUInt32BE(10000, 16);
  writeFileSync(path.join(cwd, "wide.png"), wide);
  for (const file of ["../work-extra/тест (1).png", "alias/тест (1).png", "large.png", "wide.png", "wrong.png",
    "//example.invalid/share/test.png", "file://example.invalid/share/test.png", "file.svg"]) {
    assert.equal(await preview(file), null, file);
  }
});

test("links: Windows file paths, file URLs, line suffixes, UNC and agent cwd", () => {
  const context = { cwd: "P:\\project", platform: "win32" };
  assert.deepEqual(fileTarget("src/app.js:12:3", context), { path: "P:\\project\\src\\app.js", base: "P:\\project", location: { line: 12, column: 3 } });
  assert.equal(fileTarget("file:///P:/Example%20project/%D1%82%D0%B5%D1%81%D1%82.md#L7", context).path, "P:\\Example project\\тест.md");
  assert.equal(fileTarget("/P:/project/app.js", context).path, "P:\\project\\app.js");
  assert.equal(fileTarget("README.md:12", context).path, "P:\\project\\README.md");
  assert.equal(fileTarget("\\\\server\\share\\file.txt", context).path, "\\\\server\\share\\file.txt");
  assert.equal(fileTarget("file://server/share/file.txt", context).path, "\\\\server\\share\\file.txt");
  for (const target of ["\\\\?\\C:\\test", "\\\\.\\CON", "P:/test.txt:evil", "P:relative", "/tmp/file", "file:///P:/a%00b", "shell:AppsFolder"])
    assert.throws(() => fileTarget(target, context), /./, target);
  const snapshot = { projects: [{ id: "p", paths: ["P:/new", "P:/second"] }], chats: [{ id: "c", projectId: "p", agents: [{ id: "a", session: { cwd: "P:/original" } }] }] };
  assert.equal(linkContext(snapshot, { chatId: "c", agentId: "a" }).cwd, "P:/original");
  assert.equal(linkContext(snapshot, { chatId: "c", agentId: "unknown" }).cwd, "P:/new");
  assert.throws(() => fileTarget("file:///P:/report%E2%80%AEfdp.exe", context));
});

test("links: UNC preview never touches the network until an explicit check", async () => {
  let calls = 0;
  const filesystem = { stat: async () => { calls++; return { isFile: () => true, isDirectory: () => false }; }, realpath: async p => { calls++; return p; } };
  for (const target of ["\\\\example.invalid\\share\\report.txt", "//example.invalid/share/report.txt", "file://example.invalid/share/report.txt", "\\\\example.invalid@SSL@443\\dav\\report.txt"]) {
    const preview = await resolveLink(target, { platform: "win32" }, filesystem);
    assert.equal(preview.requiresNetworkCheck, true);
    assert.equal(preview.exists, null);
    assert.match(preview.networkHost, /^example.invalid/);
  }
  assert.equal(calls, 0);
  const checked = await resolveLink("\\\\example.invalid\\share\\report.txt", { platform: "win32", checkNetwork: true }, filesystem);
  assert.equal(checked.exists, true);
  assert.equal(calls, 2);
});

test("links: physical location, missing paths and executable files are inspectable data", async t => {
  const home = scratch("achat-links"); t.after(() => cleanup(home));
  const dir = path.join(home, "folder (1), & space"); mkdirSync(dir);
  const file = path.join(dir, "не запускать.exe"); writeFileSync(file, "not a program");
  const link = await resolveLink(pathToFileURL(file).href);
  assert.equal(link.path, file); assert.equal(link.physicalPath, file); assert.equal(link.exists, true);
  assert.equal((await resolveLink("missing.txt", { cwd: dir })).exists, false);
  assert.equal((await resolveLink(".", { cwd: dir })).entryType, "directory");
  const alias = path.join(home, "alias"); symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
  const resolved = await resolveLink(path.join(alias, "не запускать.exe"));
  assert.equal(resolved.physicalPath, file); assert.notEqual(resolved.path, file);
  assert.equal((await resolveLink("https://example.org/path?a=1&b=2#part")).target, "https://example.org/path?a=1&b=2#part");
});
