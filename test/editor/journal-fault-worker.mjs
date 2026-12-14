import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { Storage } from '../../src/editor/storage.mjs';
import { writeJsonFile } from '../../src/editor/layout.mjs';

const [home, chatId, target, flag] = process.argv.slice(2);
function stop(phase) {
  if (phase !== target) return;
  writeFileSync(flag, phase);
  process.kill(process.pid, 'SIGKILL');
}
const storage = new Storage(home, { journalOptions: {
  partBytes: 240,
  fault: stop,
  writeLayout(file, value) {
    const name = path.basename(file);
    stop('before-' + name);
    writeJsonFile(file, value);
    stop('after-' + name);
  },
} }).open();
try { storage.journal(chatId, 'a').append('text', { text: 'rotated'.repeat(40) }); }
finally { storage.close(); }
