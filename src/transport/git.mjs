// Git remote transport (specification, section 9.2). The whole reachable history is integrated in one
// step, so `limit` does not apply (capabilities.atomicHistory). Published history is never rewritten.
import { git } from '../core/git.mjs';
import { BRANCH } from '../core/store.mjs';

const TRACKING = 'refs/remotes/origin/main';
const NETWORK_TIMEOUT_MS = 60000;
const MAX_PUSH_ROUNDS = 5;

export const capabilities = {
  maxPayloadBytes: 16 * 1024 * 1024, attachments: true, backfill: 'full', backfillWindowSeconds: null,
  senderIdentity: 'access to the remote repository; the commit author is self-declared', atomicHistory: true,
};

function remoteHead(store, remote) {
  const r = git(store.gitDir, ['ls-remote', '--heads', remote, BRANCH], { allowFail: true, timeoutMs: NETWORK_TIMEOUT_MS });
  if (r.status !== 0) return { reachable: false, head: null, error: r.stderr.trim().split('\n').pop() || 'remote is unreachable' };
  const match = /^([0-9a-f]{40,64})\s/m.exec(r.stdout);
  return { reachable: true, head: match ? match[1] : null, error: null };
}

function counts(store) {
  const r = git(store.gitDir, ['rev-list', '--left-right', '--count', `${BRANCH}...${TRACKING}`], { allowFail: true });
  const m = /^(\d+)\s+(\d+)/.exec(r.stdout ?? '');
  return m ? { ahead: Number(m[1]), behind: Number(m[2]) } : { ahead: null, behind: null };
}

/** Fetch the head of an existing remote chat into a fresh store (used by `init --remote`). */
export function fetchRemoteHead(store, remote) {
  const probe = remoteHead(store, remote);
  if (!probe.reachable) return probe;
  if (probe.head) git(store.gitDir, ['fetch', '-q', '--no-tags', remote, `+${BRANCH}:${TRACKING}`], { timeoutMs: NETWORK_TIMEOUT_MS });
  return probe;
}

export function createGitTransport({ remote }) {
  if (!remote) throw new Error('git transport needs a remote address');

  function receive(ctx) {
    const { store, state } = ctx;
    const probe = remoteHead(store, remote);
    if (!probe.reachable) return { state: 'offline', received: [], detail: probe.error };
    if (!probe.head) return { state: 'ok', received: [], detail: 'the remote has no history yet', remoteEmpty: true };
    const quarantined = state.transport().quarantined;
    if (quarantined?.head === probe.head) return { state: 'quarantined', received: [], detail: quarantined.reason };
    const fetched = git(store.gitDir, ['fetch', '-q', '--no-tags', remote, `+${BRANCH}:${TRACKING}`], { allowFail: true, timeoutMs: NETWORK_TIMEOUT_MS });
    if (fetched.status !== 0) return { state: 'offline', received: [], detail: fetched.stderr.trim().split('\n').pop() };
    const result = store.integrate(probe.head);
    if (result.state === 'quarantined') {
      state.updateTransport(t => ({ ...t, quarantined: { head: probe.head, reason: result.reason, at: new Date().toISOString() } }));
      return { state: 'quarantined', received: [], detail: result.reason };
    }
    state.updateTransport(t => ({ ...t, quarantined: null, remoteHead: probe.head }));
    return { state: 'ok', received: result.received, detail: null };
  }

  function publish(ctx) {
    const { store } = ctx;
    const received = [];
    for (let round = 0; round < MAX_PUSH_ROUNDS; round++) {
      const local = store.head();
      const probe = remoteHead(store, remote);
      if (!probe.reachable) return { state: 'offline', published: 0, received, detail: probe.error };
      if (probe.head === local) return { state: 'ok', published: 0, received, detail: null };
      if (probe.head && !store.isAncestor(probe.head, local)) {
        const taken = receive(ctx);
        received.push(...taken.received);
        if (taken.state !== 'ok') return { ...taken, published: 0, received };
        continue;
      }
      const base = probe.head ?? git(store.gitDir, ['mktree'], { input: '' }).stdout.trim();
      const outgoing = git(store.gitDir, ['diff', '--name-only', '--diff-filter=A', base, local, '--', 'messages/']).stdout.split('\n').filter(Boolean).length;
      const pushed = git(store.gitDir, ['push', '-q', remote, `${BRANCH}:${BRANCH}`], { allowFail: true, timeoutMs: NETWORK_TIMEOUT_MS });
      if (pushed.status === 0) {
        git(store.gitDir, ['update-ref', TRACKING, local], { allowFail: true });
        return { state: 'ok', published: outgoing, received, detail: null };
      }
      if (/rejected|non-fast-forward|fetch first|stale info/i.test(pushed.stderr)) continue;     // someone pushed first: take it in and retry
      // The outcome may be unknown (connection dropped after sending); the next call finds out from the remote.
      return { state: 'offline', published: 0, received, detail: pushed.stderr.trim().split('\n').pop() };
    }
    return { state: 'error', published: 0, received, detail: 'the remote kept moving; try again' };
  }

  /** One full exchange: take in, then send. Never holds the local state lock while on the network. */
  function sync(ctx) {
    const taken = receive(ctx);
    let result = { state: taken.state, received: taken.received.length, published: 0, detail: taken.detail };
    if (taken.state === 'ok') {
      const sent = publish(ctx);
      result = { state: sent.state, received: taken.received.length + sent.received.length, published: sent.published, detail: sent.detail };
    }
    const now = new Date().toISOString();
    ctx.state.updateTransport(t => ({ ...t, name: 'git', state: result.state, ...counts(ctx.store),
      ...(result.state === 'ok' ? { lastOk: now, lastError: null } : { lastError: { at: now, detail: result.detail } }) }));
    return result;
  }

  return { name: 'git', capabilities, receive, publish, sync };
}
