// Raw composer text only. Test indentation before trimming the message.
export function taskMarker(raw) {
  if (typeof raw !== 'string') return null;
  const lines = raw.split(/\r\n?|\n/);
  const first = lines.findIndex(line => /[^\t ]/.test(line));
  // i18n-exempt-begin: literal owner commands, recognised in both locales
  if (first < 0 || !/^ {0,3}\[(?:new task|новая задача)\][\t ]*$/iu.test(lines[first])) return null;
  // i18n-exempt-end
  return { body: lines.slice(first + 1).join('\n').trim() };
}
