import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter } from '../limiter.mjs';

test('the limiter locks only after maxAttempts consecutive failures and doubles each lock', () => {
  let now = 0;
  const l = createLimiter({ maxAttempts: 3, lockSeconds: 10, now: () => now });
  assert.equal(l.fail().locked, false);
  assert.equal(l.fail().remainingAttempts, 1);
  assert.deepEqual(l.fail(), { locked: true, remainingAttempts: 0, lockedFor: 10000 });
  assert.equal(l.lockedFor(0), 10000);
  assert.equal(l.lockedFor(9999), 1);
  now = 10001;
  assert.equal(l.lockedFor(), 0, 'the first lock expired');
  l.fail(); l.fail();
  assert.equal(l.fail().lockedFor, 20000, 'the second consecutive lock doubles');
});

test('a success clears failures and the lock history', () => {
  let now = 0;
  const l = createLimiter({ maxAttempts: 2, lockSeconds: 5, now: () => now });
  l.fail(); l.fail();
  assert.equal(l.lockedFor(), 5000);
  l.success();
  assert.deepEqual(l.snapshot(), { fails: 0, locks: 0, lockedFor: 0 });
  now = 1;
  assert.equal(l.fail().locked, false);
});
