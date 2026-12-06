// In-memory attempt limiter: after `maxAttempts` consecutive failures the
// caller is locked for `lockSeconds`, doubling on each consecutive lock so a
// patient guesser still loses. One success clears everything.
export function createLimiter({ maxAttempts = 5, lockSeconds = 60, now = Date.now } = {}) {
  let fails = 0, locks = 0, lockedUntil = 0;
  return {
    /** Milliseconds still to wait, or 0 when not locked. */
    lockedFor(at = now()) { return Math.max(0, lockedUntil - at); },
    fail(at = now()) {
      fails += 1;
      if (fails < maxAttempts) return { locked: false, remainingAttempts: maxAttempts - fails, lockedFor: 0 };
      locks += 1;
      lockedUntil = at + lockSeconds * 1000 * 2 ** (locks - 1);
      fails = 0;
      return { locked: true, remainingAttempts: 0, lockedFor: lockedUntil - at };
    },
    success() { fails = 0; locks = 0; lockedUntil = 0; },
    snapshot(at = now()) { return { fails, locks, lockedFor: Math.max(0, lockedUntil - at) }; },
  };
}
