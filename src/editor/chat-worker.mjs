// Helper process of the editor: runs the synchronous chat core calls so that the process serving the
// window never waits for Git. One call at a time, in the order received. Ends with its parent.
import { core } from './chat-bridge.mjs';

process.on('message', ({ id, op, root, args, installation }) => {
  let answer;
  try {
    if (!Object.hasOwn(core, op)) throw new Error(`unknown chat operation: ${op}`);
    answer = { id, ok: true, value: core[op](root, { ...args, installation }) ?? null };
  } catch (error) {
    answer = { id, ok: false, error: { message: error.message, code: error.code ?? null, kind: error.kind ?? null } };
  }
  if (process.connected) process.send(answer);
});
process.on('disconnect', () => process.exit(0));
