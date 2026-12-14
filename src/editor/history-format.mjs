// The two user-selected files are untrusted data, never paths or commands.
import { digest } from './turn-history.mjs';
import { editorError } from './layout.mjs';
import { invalid, fields, label } from './task-commands.mjs';

export const large = () => { throw editorError('too-large', 'errors.proposals.large'); };
export const hash = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
export const bad = at => { throw editorError('invalid', 'errors.proposals.format', { at }); };
export function decode(encoded, limit) {
  if (typeof encoded !== 'string') invalid();
  if (encoded.length > Math.ceil(limit / 3) * 4) large();
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > limit) large();
  if (bytes.toString('base64') !== encoded) invalid();
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { bad('UTF-8'); }
  // Tokenize before parsing the object. JSON.parse alone keeps the last key.
  const stack = [];
  let count = 0;
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],]/g)) {
    const token = match[0];
    if (++count > 80000 || token.length > 24002) large();
    if (token === '{' || token === '[') {
      if (stack.length >= 16) bad(match.index);
      stack.push(new Set());
    } else if (token === '}' || token === ']') stack.pop();
    else if (token.startsWith('"')) {
      let s;
      try { s = JSON.parse(token); } catch { bad(match.index); }
      if (!s.isWellFormed()) bad(match.index);
      if (/^\s*:/.test(text.slice(match.index + token.length))) {
        const set = stack.at(-1);
        if (!set || set.has(s) || ['__proto__','prototype','constructor'].includes(s)) bad(match.index);
        set.add(s);
      }
    }
  }
  try { return JSON.parse(text); } catch { bad('JSON'); }
}

export function options(value) {
  const keys = ['owner', 'answers', 'team'];
  fields(value, keys);
  if (!keys.every(k => typeof value[k] === 'boolean')) invalid();
  return value;
}

export function picks(list, empty = false) {
  if (!Array.isArray(list) || !empty && !list.length) invalid();
  if (list.length > 200) large();
  const seen = new Set();
  for (const p of list) {
    fields(p, ['key', 'number']);
    if (!hash(p.key) || seen.has(p.key) || !Number.isSafeInteger(p.number) || p.number < 1) invalid();
    seen.add(p.key);
  }
  return list;
}

export function sourceFile(encoded) {
  const file = decode(encoded, 384 * 1024);
  fields(file, ['version','batch','options','turns','messages']);
  const { batch, ...rest } = file;
  if (file.version !== 1 || batch !== digest(rest) || !Array.isArray(file.turns) || !Array.isArray(file.messages)) bad('batch');
  options(file.options);
  picks(file.turns.map(t => ({ key: t?.key, number: t?.number })));
  const names = new Set();
  for (const [i, t] of file.turns.entries()) {
    if (t.id !== 't' + (i + 1) || !Array.isArray(t.tasks)) bad('turns');
    for (const name of t.tasks) {
      if (!names.has(name) && name !== 'p' + (names.size + 1)) bad(t.id);
      names.add(name);
    }
    if (t.tasks.length !== new Set(t.tasks).size) bad(t.id);
  }
  return file;
}

// Current manual annotations can differ from those present when exporting.
export const original = file => digest({ ...file, batch: null, turns: file.turns.map(t => ({ ...t, tasks: [] })) });

export function answerFile(encoded, file) {
  const answer = decode(encoded, 128 * 1024);
  const allowed = ['totals','cost','usage'];
  fields(answer, ['version','batch','groups','unassigned', ...allowed]);
  if (answer.version !== 1 || answer.batch !== file.batch) bad('batch');
  const all = new Map(file.turns.map(t => [t.id,t.key])), remaining = new Set(all.keys());
  function take(list, at) {
    if (!Array.isArray(list)) bad(at);
    for (const [i,id] of list.entries()) if (!remaining.delete(id)) bad(at + '[' + i + ']');
    return list;
  }
  let count = 0;
  function node(group, at, child = false) {
    if (++count > 200) large();
    fields(group, ['title','turns','uncertain','reason', ...allowed, ...(child ? [] : ['children'])]);
    const { turns, uncertain, children = [] } = group;
    take(turns, at + '.turns');
    if (!Array.isArray(uncertain) || new Set(uncertain).size !== uncertain.length ||
        uncertain.some(t => !turns.includes(t))) bad(at + '.uncertain');
    if (!Array.isArray(children) || !turns.length && !children.length) bad(at);
    const subs = children.map((g,i) => node(g, at + '.children[' + i + ']', true));
    const groupKey = digest([1, file.batch, turns.map(t => all.get(t)).sort(), subs.map(g => g.groupKey).sort()]);
    return { groupKey, title: label(group.title,160,true), reason: label(group.reason,500,true), turns, uncertain, children:subs };
  }
  if (!Array.isArray(answer.groups)) bad('groups');
  const groups = answer.groups.map((g,i) => node(g,'groups[' + i + ']'));
  const unassigned = take(answer.unassigned,'unassigned');
  if (remaining.size) bad([...remaining][0]);
  return { groups, unassigned };
}

export function excerpt(value) {
  const result = [];
  let fence = null, removed = false;
  for (const line of value.split(/\r\n?|\n/)) {
    const plain = line.replace(/^(?: {0,3}>[ \t]?)+/,'');
    const start = plain.match(/^\s*(?:[-+*]\s+|\d+[.)]\s+)?([\x60]{3,}|~{3,})/);
    if (fence) {
      const s = plain.trim();
      if (s.length >= fence.length && [...s].every(c => c === fence[0])) fence = null;
      continue;
    }
    if (start) fence = start[1];
    if (start || /^(?: {4}| *\t)/.test(plain)) { removed = true; continue; }
    result.push(line);
  }
  const points = Array.from(result.join('\n'));
  return { text: points.slice(0,2000).join(''), ...(removed && { codeRemoved:true }), ...(points.length > 2000 && { clipped:true }) };
}
