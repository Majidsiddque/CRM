export interface RateLimiterOptions {
  windowMs: number;
  maxAttempts: number;
}

export interface RateLimiter {
  check(key: string): { allowed: boolean; retryAfterSeconds: number };
  reset(): void;
}

/**
 * In-memory sliding-window rate limiter for authentication endpoints.
 */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const buckets = new Map<string, number[]>();
  const maxTrackedKeys = 10_000;

  function pruneExpired(cutoff: number): void {
    for (const [k, timestamps] of buckets) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        buckets.delete(k);
      } else {
        buckets.set(k, active);
      }
    }
  }

  return {
    check(key: string): { allowed: boolean; retryAfterSeconds: number } {
      const now = Date.now();
      const cutoff = now - options.windowMs;
      if (buckets.size >= maxTrackedKeys) {
        pruneExpired(cutoff);
      }
      const existing = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);

      if (existing.length >= options.maxAttempts) {
        const oldest = existing[0] ?? now;
        const retryAfterMs = Math.max(1000, oldest + options.windowMs - now);
        buckets.set(key, existing);
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
        };
      }

      existing.push(now);
      buckets.set(key, existing);
      return { allowed: true, retryAfterSeconds: 0 };
    },

    reset(): void {
      buckets.clear();
    },
  };
}
