import type { Clock } from '../../common/clock.ts';
import type { RateLimitResult, RateLimiter } from './rate-limiter.ts';

/**
 * In-process fixed-window limiter for tests and single-process development.
 * Not for production: it is per process and forgets everything on restart.
 */
export class MemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAtMs: number }>();

  constructor(private readonly clock: Clock) {}

  hit(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    const now = this.clock.now().getTime();
    let window = this.windows.get(key);
    if (window === undefined || window.resetAtMs <= now) {
      window = { count: 0, resetAtMs: now + windowSeconds * 1000 };
      this.windows.set(key, window);
    }
    window.count += 1;
    return Promise.resolve({
      allowed: window.count <= limit,
      count: window.count,
      retryAfterSeconds: Math.max(1, Math.ceil((window.resetAtMs - now) / 1000)),
    });
  }

  reset(): void {
    this.windows.clear();
  }
}
