// Names of project and chat folders: the owner's words kept readable, safe on Windows and in a command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { folderName, freeName, removedName, noteRemoved, forgetRemoved, projectRoom, chatRoom, removedChatRoom, removedProjectRoom, chatTail,
  samePath, NAME_MAX, PATH_BUDGET, CHAT_TAIL } from '../../src/editor/layout.mjs';
import { scratch, cleanup } from '../core/helpers.mjs';

test('names: a title becomes a folder name without losing its language', () => {
  const cases = [
    ['Архитектура и реализация', 'Архитектура и реализация'],
    ['bug-1190-impl', 'bug-1190-impl'],
    ['Чат (копия) №2, план + факт = итог', 'Чат (копия) №2, план + факт = итог'],
    ['Версия @ v1.2 #3', 'Версия @ v1.2 #3'],
    ['設計レビュー', '設計レビュー'],
    ['  пробелы   по краям  ', 'пробелы по краям'],
    ['неразрывный пробел', 'неразрывный пробел'],
    ['й ё', 'й ё'],                                        // decomposed in, composed out
    // What Windows does not accept, and what breaks a command when an agent requotes a path.
    ['a<b>c:d"e/f\\g|h?i*j', 'a-b-c-d-e-f-g-h-i-j'],
    ['R&D $HOME %TEMP%', 'R-D -HOME -TEMP'],
    ['`x` \'q\' !now ^up; [1] {2}', 'x- -q- -now -up- -1- -2'],
    ['tab\there\nnewline', 'tab-here-newline'],
    ['zero​width‮биди️', 'zero-width-биди'],
    ['...скрытая', 'скрытая'],                                                             // a leading dot is the program's
    ['--option', 'option'],
    ['конец. . .', 'конец'],
    ['CON', '_CON'], ['nul.txt', '_nul.txt'], ['Lpt1', '_Lpt1'], ['console', 'console'],
    ['😀🚀', ''], ['***', ''], ['', ''], [' . ', ''],
  ];
  for (const [title, expected] of cases) assert.equal(folderName(title), expected, JSON.stringify(title));
  // A long title is cut at the limit, and what the cut leaves at the end — a dot, a space, a hyphen — goes too.
  assert.equal(folderName('Чат (копия) №2, план + факт = итог @ v1.2 #3'), 'Чат (копия) №2, план + факт = итог @ v1');
});

test('names: the length is counted in UTF-16 units and never cuts a character in two', () => {
  const long = 'я'.repeat(100);
  assert.equal(folderName(long).length, NAME_MAX);
  const astral = '𝔸'.repeat(30);                                   // two units each
  const name = folderName(astral);
  assert.equal(name.length, NAME_MAX);
  assert.equal([...name].length, NAME_MAX / 2);
  assert.equal(folderName('𝔸'.repeat(30), 5), '𝔸𝔸');             // 5 units hold two whole characters
  assert.equal(folderName('слово. и ещё', 6), 'слово', 'a cut that ends in a dot or a space is trimmed again');
});

test('names: a taken name gets the tail of the id; letter case, normal form and removed neighbours count as taken', t => {
  const parent = scratch('achat-names');
  t.after(() => cleanup(parent));
  const id = 'chat-0123456789abcdef';
  assert.equal(freeName(parent, 'План', id), 'План');
  mkdirSync(path.join(parent, 'План'));
  assert.equal(freeName(parent, 'План', id), 'План abcdef');
  assert.equal(freeName(parent, 'ПЛАН', id), 'ПЛАН abcdef', 'another letter case is the same folder on Windows and macOS');
  mkdirSync(path.join(parent, 'й'));                         // composed
  assert.equal(freeName(parent, 'й', id), 'й abcdef', 'decomposed input meets the composed folder');
  mkdirSync(path.join(parent, 'ё'));                   // a folder someone made in the decomposed form
  assert.equal(freeName(parent, 'ё', id), 'ё abcdef', 'and a decomposed folder takes the composed name');
  // A removed chat keeps its name: a command that remembers the old path must not reach a new chat.
  mkdirSync(path.join(parent, '.removed-chat-aaaaaaaaaaaaaaaa-Обсуждение'));
  assert.equal(freeName(parent, 'Обсуждение', id), 'Обсуждение abcdef');
  assert.equal(freeName(parent, 'обсуждение', id), 'обсуждение abcdef');
  mkdirSync(path.join(parent, '.removed-p-bbbbbbbbbbbbbbbb-Проект'));
  assert.equal(freeName(parent, 'Проект', 'p-0123456789abcdef'), 'Проект abcdef');
  // A title that leaves nothing is named by the id; so is a name whose tailed form is taken too.
  assert.equal(freeName(parent, '***', id), id);
  mkdirSync(path.join(parent, 'План abcdef'));
  assert.equal(freeName(parent, 'План', id), id);
  // The tail fits into the limit by shortening the title, not by exceeding it.
  const tailed = freeName(parent, 'я'.repeat(100), id, 20);
  assert.equal(tailed, 'я'.repeat(20));
  mkdirSync(path.join(parent, tailed));
  assert.equal(freeName(parent, 'я'.repeat(100), id, 20), `${'я'.repeat(13)} abcdef`);
});

test('names: a removed folder keeps of its name what the room leaves, and its full name is what stays taken', t => {
  const id = 'chat-0123456789abcdef';
  assert.equal(removedName(id, 'Архитектура и реализация'), '.removed-chat-0123456789abcdef-Архитектура и реализация');
  assert.equal(removedName(id, 'Архитектура и реализация', 42), '.removed-chat-0123456789abcdef-Архитектура');
  assert.equal(removedName(id, 'Архитектура и реализация', 43), '.removed-chat-0123456789abcdef-Архитектура', 'a cut does not end in a space');
  assert.equal(removedName(id, 'Архитектура и реализация', 31), '.removed-chat-0123456789abcdef');
  assert.equal(removedName(id, 'Архитектура и реализация', 30), '.removed-chat-0123456789abcdef');
  assert.equal(removedName('p-0123456789abcdef', 'Проект', 27), '.removed-p-0123456789abcdef');
  for (const room of [30, 35, 42, 55, 80]) assert.ok(removedName(id, 'я'.repeat(40), room).length <= room, `room ${room}`);

  // The shortened name says little; the note inside the folder says what it was called, and that name stays taken.
  const parent = scratch('achat-names');
  t.after(() => cleanup(parent));
  const dir = path.join(parent, 'Длинное название чата');
  mkdirSync(dir);
  noteRemoved(dir);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'removed.json'), 'utf8')).folder, 'Длинное название чата');
  renameSync(dir, path.join(parent, removedName(id, 'Длинное название чата', 36)));
  assert.deepEqual(readdirSync(parent), ['.removed-chat-0123456789abcdef-Длинн']);
  assert.equal(freeName(parent, 'Длинное название чата', 'chat-ffffffffffffffff'), 'Длинное название чата ffffff');
  assert.equal(freeName(parent, 'Длинн', 'chat-ffffffffffffffff'), 'Длинн', 'what is left of the name in the folder name reserves nothing by itself');
  // A removed folder with no name part at all, and one without a note (it is read from the folder name then).
  mkdirSync(path.join(parent, '.removed-chat-aaaaaaaaaaaaaaaa'));
  writeFileSync(path.join(parent, '.removed-chat-aaaaaaaaaaaaaaaa', 'removed.json'), JSON.stringify({ schema: 1, folder: 'Без остатка' }));
  mkdirSync(path.join(parent, '.removed-chat-bbbbbbbbbbbbbbbb-Без записки'));
  assert.equal(freeName(parent, 'Без остатка', 'chat-ffffffffffffffff'), 'Без остатка ffffff');
  assert.equal(freeName(parent, 'Без записки', 'chat-ffffffffffffffff'), 'Без записки ffffff');
  forgetRemoved(path.join(parent, '.removed-chat-aaaaaaaaaaaaaaaa'));
  assert.equal(freeName(parent, 'Без остатка', 'chat-ffffffffffffffff'), 'Без остатка');
});

test('names: on Windows no path outgrows the budget — in the list, after the chat is removed, after its project is removed', () => {
  const B = PATH_BUDGET;                                           // the budget of Windows, whatever runs the test
  const sep = path.sep;
  for (const depth of [1, 20, 45, 60, 70, 76]) {                   // length of the data directory below the drive or the root
    const home = path.join(path.resolve('/'), 'h'.repeat(depth));
    const projects = path.join(home, 'projects');
    const forProject = projectRoom(projects, B);
    assert.ok(forProject >= 27, `depth ${depth}: a project always has room for its removed name`);
    for (const projectName of ['п', 'п'.repeat(Math.min(NAME_MAX, forProject))]) {
      const projectDir = path.join(projects, projectName);
      const forChat = chatRoom(projectDir, B);
      assert.ok(forChat >= 30, `depth ${depth}: a chat always has room for its removed name`);
      for (const chatName of ['ч', 'ч'.repeat(Math.min(NAME_MAX, forChat))]) {
        const tail = sep + 't'.repeat(CHAT_TAIL - 1);                // the longest path below a chat folder
        const listed = path.join(projectDir, 'chats', chatName) + tail;
        const chatGone = removedName('chat-0123456789abcdef', chatName, removedChatRoom(projectDir, B));
        const afterChat = path.join(projectDir, 'chats', chatGone) + tail;
        // The room of a removed project is measured against the chat folders as they are called at that time.
        const longest = Math.max(30, chatGone.length);
        const projectGone = removedName('p-0123456789abcdef', projectName, Math.max(27, B - CHAT_TAIL - 7 - longest - (projects.length + 1)));
        const afterBoth = path.join(projects, projectGone, 'chats', chatGone) + tail;
        for (const [state, full] of [['listed', listed], ['chat removed', afterChat], ['both removed', afterBoth]]) {
          assert.ok(full.length <= B, `depth ${depth}, ${projectName.length}/${chatName.length}, ${state}: ${full.length}`);
        }
      }
    }
  }
  // The default place of the data, for a user name of twenty characters: full names fit.
  const usual = path.join(path.resolve('/'), 'Users', 'u'.repeat(20), 'AppData', 'Local', 'AgentsChat', 'Editor', 'projects');
  assert.ok(projectRoom(usual, B) >= NAME_MAX);
  assert.ok(chatRoom(path.join(usual, 'п'.repeat(NAME_MAX)), B) >= 30);
  // Too deep for any name: said before anything is created.
  const tooDeep = path.join(path.resolve('/'), 'x'.repeat(100), 'projects');
  assert.throws(() => projectRoom(tooDeep, B), error => error.code === 'invalid' && /более коротким путём/.test(error.message));
  assert.throws(() => chatRoom(path.join(path.resolve('/'), 'x'.repeat(90), 'projects', 'p'.repeat(40)), B), error => error.code === 'invalid');
  assert.equal(removedChatRoom(path.join(tooDeep, 'p'), B), 30, 'a removed name always gets its least form');
  // Elsewhere there is no such budget: only the length of the name itself.
  assert.equal(projectRoom(tooDeep, Infinity), Infinity);
  assert.equal(chatRoom(path.join(tooDeep, 'p'), Infinity), Infinity);
  assert.equal(chatTail(), process.platform === 'win32' ? CHAT_TAIL : Infinity);
  if (process.platform === 'win32') assert.throws(() => projectRoom(tooDeep), error => error.code === 'invalid');
  else assert.equal(projectRoom(tooDeep), Infinity);
});

test('names: the room of a removed project is measured against the chat folders inside it', t => {
  const projects = path.join(scratch('achat-names'), 'projects');
  t.after(() => cleanup(path.dirname(projects)));
  const projectDir = path.join(projects, 'Проект');
  mkdirSync(path.join(projectDir, 'chats', 'короткий'), { recursive: true });
  const budget = projects.length + 1 + 200;                        // a budget that leaves 200 units below `projects`
  assert.equal(removedProjectRoom(projectDir, budget), 200 - CHAT_TAIL - 7 - 30, 'a chat folder counts for no less than its removed name');
  mkdirSync(path.join(projectDir, 'chats', 'ч'.repeat(40)));
  assert.equal(removedProjectRoom(projectDir, budget), 200 - CHAT_TAIL - 7 - 40);
  mkdirSync(path.join(projectDir, 'chats', `.removed-chat-0123456789abcdef-${'ч'.repeat(30)}`));
  assert.equal(removedProjectRoom(projectDir, budget), 200 - CHAT_TAIL - 7 - 61);
  assert.equal(removedProjectRoom(projectDir, projects.length + 1 + 120), 27, 'never below its least form');
  assert.equal(removedProjectRoom(path.join(projects, 'Без чатов'), budget), 200 - CHAT_TAIL - 7 - 30);
});

test('names: samePath compares paths as written', () => {
  const a = path.resolve('/data/Чат');
  assert.equal(samePath(a, path.join(a, '..', 'Чат')), true);
  assert.equal(samePath(a, path.resolve('/data/Чат 2')), false);
  assert.equal(samePath(a, a.toUpperCase()), process.platform === 'win32');
  assert.equal(samePath(a, null), false);
  assert.equal(samePath('', ''), false);
});
