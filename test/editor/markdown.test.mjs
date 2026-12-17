import test from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown } from "../../src/editor/ui/markdown.js";

const element = (tag, attrs, ...children) => ({ tag, attrs, children: children.flat(Infinity).filter(x => x != null) });
const render = source => renderMarkdown(source, element, part => element("link", part, part.label));
const text = item => typeof item === "string" ? item : item.children.map(text).join("");
const all = (item, tag) => typeof item === "string" ? [] :
  [ ...(item.tag === tag ? [item] : []), ...item.children.flatMap(child => all(child, tag)) ];

test("Markdown: project actions, inline styles, nested lists and read-only tasks", () => {
  const doc = render([
    "## Проекты", "", "- **Свернуть все** — остаются только строки проектов.",
    "- **Развернуть все** — возвращаются списки чатов.", "- **Двойной клик по проекту**",
    "  3. _Третий_ и ~~лишний~~", "  4. `x_y`", "", "> __Важно__ и ***особенно***",
    "", "---", "- [x] Готово", "- [ ] Дальше",
  ].join("\r\n"));
  assert.equal(text(all(doc, "h2")[0]), "Проекты");
  assert.deepEqual(all(doc, "strong").map(text), ["Свернуть все", "Развернуть все", "Двойной клик по проекту", "Важно", "особенно"]);
  assert.deepEqual(all(doc, "em").map(text), ["Третий", "особенно"]);
  assert.equal(all(all(doc, "ul")[0], "ol")[0].attrs.start, 3);
  assert.equal(text(all(doc, "del")[0]), "лишний");
  assert.equal(all(doc, "hr").length, 1);
  assert.equal(text(all(doc, "blockquote")[0]), "Важно и особенно");
  assert.deepEqual(all(doc, "input").map(input => [input.attrs.disabled, input.attrs.checked]), [[true, true], [true, false]]);
});

test("Markdown: table boundaries, pipes in code, escaping, alignment and existing links", () => {
  const doc = render("Итоги\nФайл | **Действие** | Счёт\n:--|:--:|--:\n" +
    "| [файл](<P:/Мой проект/файл.md>) | `x|y` | 13 |\n" +
    "a\\|b | **[сайт](https://example.org/)** | 2\nЗавершено");
  assert.deepEqual(all(doc, "p").map(text), ["Итоги", "Завершено"]);
  assert.deepEqual(all(doc, "th").map(cell => cell.attrs.class), ["md-left", "md-center", "md-right"]);
  assert.deepEqual(all(doc, "td").map(text), ["файл", "x|y", "13", "a|b", "сайт", "2"]);
  assert.deepEqual(all(doc, "link").map(x => x.attrs.target), ["P:/Мой проект/файл.md", "https://example.org/"]);
  assert.equal(all(doc, "strong").length, 2);
  assert.equal(all(render("A | B\n1 | 2"), "table").length, 0);
  assert.equal(all(render("| A | B |\n| --- |"), "table").length, 0);
});

test("Markdown: incomplete streaming, fences and literal code never activate markup inside", () => {
  assert.equal(text(render("Ещё **не готово")), "Ещё **не готово");
  const body = "**не жирный**\n# Не заголовок\nhttps://example.org\n| A | B |\n|--|--|\n```";
  for (const end of ["", "\n````"]) {
    const doc = render("````txt\n" + body + end);
    assert.equal(text(all(doc, "pre")[0]), body);
    assert.equal(all(doc, "link").length + all(doc, "strong").length + all(doc, "table").length, 0);
  }
  const doc = render("~~~\n*raw*\n~~~\n**Готово** `**пример**` `curl https://example.org/`");
  assert.deepEqual(all(doc, "code").map(text), ["*raw*", "**пример**", "curl https://example.org/"]);
  assert.deepEqual(all(doc, "strong").map(text), ["Готово"]);
  assert.equal(all(doc, "link").length, 0);
});

test("Markdown: images preserve paths and alt text, with no active raw image markup", () => {
  const target = "P:/Temp/model-trigger/sand.png", example = `![Новый вид кнопки](${target})`;
  assert.deepEqual(all(render(example), "link").map(node => node.attrs), [
    { type: "link", image: true, label: "Новый вид кнопки", kind: "file", target },
  ]);
  const doc = render('![](<снимки/тест (1).jpg> "title") ![x](https://example.org/x) [файл](a.png)');
  assert.deepEqual(all(doc, "link").map(node => [node.attrs.kind, node.attrs.image, text(node)]),
    [["file", true, "снимки/тест (1).jpg"], ["web", true, "x"], ["file", undefined, "файл"]]);
  assert.equal(all(doc, "img").length, 0);
  assert.equal(all(render("![alt](images/a%20b.png)"), "link")[0].attrs.target, "images/a b.png");
  assert.equal(all(render("![alt](file:///P:/a%20b.png)"), "link")[0].attrs.target, "file:///P:/a%20b.png");
  for (const source of [example.slice(0, -1), "`" + example + "`", "~~~\n" + example + "\n~~~"]) {
    assert.equal(all(render(source), "link").length, 0);
  }
});

test("Markdown: HTML, unsupported URIs and escaped delimiters remain text", () => {
  const raw = '<script>alert(1)</script> <img src="https://example.org/x"> ![x](data:text/html,hi) [x](javascript:alert(1))';
  const doc = render(raw + "\n\\*звёзды\\* snake_case_file");
  assert.equal(text(doc), raw + "\n*звёзды* snake_case_file");
  for (const tag of ["link", "img", "script", "em"]) assert.equal(all(doc, tag).length, 0);
  const linked = render("**https://example.org/path_a** и `P:\\Мой проект\\файл.md` и src/editor/app.js:10");
  assert.deepEqual(all(linked, "link").map(item => item.attrs.target),
    ["https://example.org/path_a", "P:\\Мой проект\\файл.md", "src/editor/app.js:10"]);
  assert.deepEqual(all(linked, "strong").map(text), ["https://example.org/path_a"]);
});

test("Markdown: keep the full text for excessive expansions and cap recursive containers", () => {
  const source = ("| a | b | c | d |\n|---|---|---|---|\n" + "| x |\n".repeat(2000));
  assert.equal(render(source), source);
  assert.ok(text(render(">".repeat(5000) + "end")).endsWith("end"));
});
