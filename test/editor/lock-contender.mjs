// Child process of storage.test.mjs: tries to take an editor data directory at a given moment, reports
// the outcome on one line, and then holds on until its standard input ends. It never releases the lock:
// ending it is the crash of an owner.
import { Storage } from '../../src/editor/storage.mjs';

const [home, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt)) { /* all contenders start together */ }
try {
  new Storage(home).open();
  console.log('held');
} catch (error) {
  console.log(`${error.code}:${error.details?.pid ?? ''}`);
}
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
