import type pg from 'pg';
import { pruneStaleLoginLockouts } from './authRepository.js';

export const DEFAULT_LOCKOUT_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;

export interface AuthLockoutCleanupHandle {
  /** Stops scheduling future cleanup ticks and resolves once any in-flight pass settles. */
  stop: () => Promise<void>;
}

export interface AuthLockoutCleanupOptions {
  intervalMs?: number;
  pruneFn?: typeof pruneStaleLoginLockouts;
  onError?: (err: unknown) => void;
}

export function startAuthLockoutCleanup(
  authPool: pg.Pool,
  options: AuthLockoutCleanupOptions = {},
): AuthLockoutCleanupHandle {
  const intervalMs = options.intervalMs ?? DEFAULT_LOCKOUT_CLEANUP_INTERVAL_MS;
  const pruneFn = options.pruneFn ?? pruneStaleLoginLockouts;
  const onError =
    options.onError ??
    ((err: unknown) => {
      console.error(
        'auth lockout cleanup failed:',
        err instanceof Error ? err.message : String(err),
      );
    });

  let stopped = false;
  let running = false;
  let inFlight: Promise<void> | null = null;

  const runOnce = (): void => {
    if (stopped || running) return;
    running = true;
    inFlight = (async () => {
      try {
        await pruneFn(authPool);
      } catch (err) {
        onError(err);
      } finally {
        running = false;
        inFlight = null;
      }
    })();
  };

  const timer = globalThis.setInterval(runOnce, intervalMs);
  timer.unref?.();

  return {
    stop: async () => {
      stopped = true;
      globalThis.clearInterval(timer);
      if (inFlight) {
        await inFlight;
      }
    },
  };
}
