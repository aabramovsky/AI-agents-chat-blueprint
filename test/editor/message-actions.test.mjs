import test from "node:test";
import assert from "node:assert/strict";
import { messageContent } from "../../src/editor/ui/message-actions.js";

const formatted = text => messageContent(text, { markdown: true });

test("message export uses the transcript Markdown rules for both formats", () => {
  const { plain, html } = formatted([
    "# Отчёт", "", "**См. [данные](https://example.org/?x=1&y=2)**", "ещё строка",
    "", "| Язык | Итого |", "| :--- | ---: |", "| `A|B` | *5* |",
    "", "3. Три", "   - подпункт", "4. Четыре", "", "- [x] сделано", "- [ ] позже",
    "", "```js", "  const n = 1;", "  **буквально**", "```",
  ].join("\n"));
  assert.equal(plain, "Отчёт\n\nСм. данные (https://example.org/?x=1&y=2)\nещё строка\n\nЯзык\tИтого\nA|B\t5\n\n3. Три\n  • подпункт\n4. Четыре\n\n[x] сделано\n[ ] позже\n\n  const n = 1;\n  **буквально**");
  assert.match(html, /<strong>См\. <a href="https:\/\/example.org\/\?x=1&amp;y=2" [^>]+>данные<\/a><\/strong><br>/);
  assert.match(html, /<table [^>]+><thead>.*<tbody>.*<code>A\|B<\/code>.*text-align:right"><em>5<\/em>/);
  assert.match(html, /<ol start="3">.*<ul>/);
  assert.match(html, /☑ сделано.*☐ позже/);
  assert.match(html, /<pre><code>  const n = 1;\n  \*\*буквально\*\*<\/code><\/pre>/);
});

test("neither exported format activates markup, file previews or non-web links", () => {
  const { html, plain } = formatted('> ~~old~~\n\n<script>boom()</script> <img src=x> [bad](javascript:x) ![image](./secret.png) [file](file:///private.txt)');
  assert.match(html, /<blockquote>.*<del>old<\/del>/);
  assert.match(html, /&lt;script&gt;boom\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<(?:img|a |button|script|input|svg)|secret\.png|private\.txt/);
  assert.match(plain, /image file$/);
});

test("owner prose, attachment names and oversized replies", () => {
  const text = "**owner**\nhttps://example.org";
  assert.equal(messageContent(text).plain, text);
  assert.match(messageContent(text).html, /\*\*owner\*\*<br><a href=/);
  assert.doesNotMatch(messageContent(text).html, /<strong>/);
  const files = { attachments: [{ name: "a<b>.png", path: "hidden", id: "secret" }] };
  assert.deepEqual(messageContent("", files), { plain: "a<b>.png", html: '<div><p style="white-space:pre-wrap">a&lt;b&gt;.png</p></div>' });
  assert.equal(messageContent("План", files, "txt").plain, "План\n\na<b>.png");
  const large = "- **x**\n".repeat(8100);
  assert.equal(formatted(large).plain, large);
  assert.equal(messageContent(text, {}, "txt").html, undefined);
  assert.equal(messageContent(text, {}, "html").plain, undefined);
});

test("plain copy preserves source input and never repeats equivalent web addresses", () => {
  const urls = ["https://ru.wikipedia.org/wiki/Сборка", "https://example.org?x=1",
    "www.example.org", "HTTPS://EXAMPLE.ORG/Path", "https://проба.рф"];
  const text = urls.join("\n") + "\n[файл](P:/a.txt) `D:/b.txt` **звёзды**\n";
  assert.equal(messageContent(text).plain, text);
  assert.equal(messageContent(text, { attachments: [{ name: "файл.pdf" }] }, "txt").plain, text + "\n\nфайл.pdf");
  assert.equal(formatted(urls.join("\n")).plain, urls.join("\n"));
  assert.equal(formatted("[справка](https://example.org/docs)").plain, "справка (https://example.org/docs)");
  assert.equal(formatted("[README](./private/README.md)").plain, "README");
  const lines = "A\r\nB\rC\nD";
  assert.equal(messageContent(lines).plain, lines);
  assert.match(messageContent(lines).html, />A<br>B<br>C<br>D<\/p>/);
});
