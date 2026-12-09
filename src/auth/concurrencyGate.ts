export const DEFAULT_PASSWORD_RESET_ARGON2_MAX_CONCURRENT = 4;

export interface ConcurrencyGate {
  readonly maxConcurrent: number;
  readonly activeCount: number;
  /**
   * Attempts to acquire an execution slot immediately without queueing.
   * Returns an idempotent release callback on success, or `null` when saturated.
   */
  tryAcquire(): (() => void) | null;
}

/**
 * Creates a bounded, fail-fast, in-process concurrency gate with zero queueing
 * and zero detached background work.
 */
export function createConcurrencyGate(maxConcurrent: number): ConcurrencyGate {
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new Error('maxConcurrent must be a positive integer');
  }

  let active = 0;

  return {
    get maxConcurrent(): number {
      return maxConcurrent;
    },
    get activeCount(): number {
      return active;
    },
    tryAcquire(): (() => void) | null {
      if (active >= maxConcurrent) {
        return null;
      }
      active += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active = Math.max(0, active - 1);
      };
    },
  };
}

/**
 * Module-level singleton default gate shared across all `authRoutes()` instances
 * within a single Node.js process to cap concurrent Argon2id password-reset hashing.
 */
export const defaultPasswordResetArgon2Gate: ConcurrencyGate = createConcurrencyGate(
  DEFAULT_PASSWORD_RESET_ARGON2_MAX_CONCURRENT,
);
