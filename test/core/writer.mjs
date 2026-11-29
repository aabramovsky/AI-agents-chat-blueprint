// Child process for the concurrent-writers test: publishes N messages as one author.
import { Store } from '../../src/core/store.mjs';
import { buildMessage, localTimestamp } from '../../src/core/format.mjs';
import { makeId } from '../../src/core/ids.mjs';

const [gitDir, author, count] = process.argv.slice(2);
const store = new Store(gitDir);
for (let i = 0; i < Number(count); i++) {
  const now = new Date();
  const fields = { createdAt: localTimestamp(now), from: author, to: ['reader'], thread: 'load', type: 'note', needsReply: false };
  store.publish({ id: makeId({ from: author, slug: `n${i}`, now }), bytes: buildMessage(fields, `${author} ${i}`), author });
}
