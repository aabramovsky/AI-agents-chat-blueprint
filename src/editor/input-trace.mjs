// Observations are independent of the delivery receipt. In particular they never
// decide whether a driver should retry a request or mark a batch as delivered.
import { randomUUID } from 'node:crypto';
import { digest } from './turn-history.mjs';

export function sessionFingerprint(chat, agent, session, info) {
  return digest([chat.id, agent.id, agent.generation, agent.provider, info.profileId,
    session.location?.project?.id, session.location?.directory, info.sessionId]);
}

export function inputTrace(live, record, inputId, correlation) {
  const session = live.session, runId = live.runId;
  let count = 0, active;
  return {
    attempt(delivery) {
      const attemptId = !count++ && correlation ? correlation.attemptId : randomUUID();
      const key = delivery === 'turn' ? randomUUID() : live.turnKey;
      let state;
      function report(status, turnKey = key) {
        if (session !== live.session || live.runId !== runId || status === state ||
            ['accepted', 'rejected', 'cancelled'].includes(state)) return;
        state = status;
        record({ version: 1, runId, inputId, attemptId, delivery, status, turnKey });
      }
      active = { key, report, executing(turnKey) {
        if (session === live.session && live.runId === runId && state === 'accepted' && live.turnKey === turnKey)
          record({ version: 1, runId, inputId, attemptId, delivery, status: 'executing', turnKey });
      } };
      report('sent');
      return active;
    },
    refused() {
      if (active) active.report('rejected');
      else record({ version: 1, runId, inputId, attemptId: correlation?.attemptId ?? randomUUID(), status: 'cancelled' });
    },
    current() { return live.turnKey; },
  };
}

export function rememberOpenCodeInputs(live, journal, fingerprint, record, pendingId) {
  live.receipts = new Map();
  for (const entry of journal.dialogue.state.inputs) {
    const c = entry.correlation;
    if (!c || c.binding !== fingerprint || !entry.id || entry.history.some(e =>
      (e.status === 'accepted' && e.key) || (c.attemptId === e.attempt && ['rejected', 'cancelled'].includes(e.status)))) continue;
    const [runId, inputId] = JSON.parse(entry.id);
    const receipt = { inputId, runId, attemptId: c.attemptId, version: 1, delivery: 'turn' };
    live.receipts.set(c.messageId, receipt);
    if (entry.history.some(e => e.attempt === c.attemptId && e.status === 'admitted')) {
      receipt.admitted = true;
      continue;
    }
    if (c.messageId === pendingId) continue;
    // This optional lookup is scoped to an already resumed session. It must
    // not update a flight, retry an input or delay the start of another turn.
    const session = live.session;
    if (typeof session.inspectInput === 'function') {
      session.inspectInput(c.messageId).then(found => {
        if (found && session === live.session && live.receipts.get(c.messageId) === receipt)
          record({ ...receipt, status: 'admitted' });
      }).catch(() => {});
    }
  }
}
