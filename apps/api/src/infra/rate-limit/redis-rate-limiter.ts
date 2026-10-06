import type { Redis } from 'ioredis';
import type { RateLimitResult, RateLimiter } from './rate-limiter.ts';

/**
 * INCR and EXPIRE in one script: there is no moment at which a counter exists
 * without an expiry (which would block a client forever).
 */
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { count, ttl }
`;

/** Redis fixed-window limiter. Shared by every API instance. */
export class RedisRateLimiter implements RateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = 'tf:rl:',
  ) {}

  async hit(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    const reply = (await this.redis.eval(
      HIT_SCRIPT,
      1,
      `${this.prefix}${key}`,
      String(windowSeconds),
    )) as [number, number];
    const [count, ttl] = reply;
    return { allowed: count <= limit, count, retryAfterSeconds: Math.max(1, ttl) };
  }
}
