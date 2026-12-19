import assert from 'node:assert/strict';
import { readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { processDomain, processGone } from '../../src/core/process-domain.mjs';
import { readLockOwner } from '../../src/core/owned-lock.mjs';

// Only after the test has reaped its own child in a fresh, private fixture.
// Where the process domain is known, the original automatic recovery test runs.
export function inspectExitedFixture(lock, pid, attempt, expected, evidenceBase = lock) {
  if (processDomain()) return;
  const owner = readLockOwner(lock);
  assert.equal(owner.state, 'held');
  assert.equal(owner.domain, 'unknown');
  assert.equal(owner.pid, pid);
  assert.equal(processGone(pid), true);
  const marker = join(lock, owner.name);
  const before = readFileSync(marker);
  assert.throws(attempt, expected);
  assert.deepEqual(readLockOwner(lock), owner);
  assert.deepEqual(readFileSync(marker), before);
  // Model offline inspection without deleting the evidence or changing the product.
  renameSync(lock, evidenceBase + '.inspected-' + owner.token);
}
