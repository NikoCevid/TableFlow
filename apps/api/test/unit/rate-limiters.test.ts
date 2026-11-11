import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryRateLimiter } from '../../src/infra/rate-limit/memory-rate-limiter.ts';
import { RedisRateLimiter } from '../../src/infra/rate-limit/redis-rate-limiter.ts';
import { TestClock } from '../support/harness.ts';

describe('MemoryRateLimiter', () => {
  it('allows up to the limit inside a window, then refuses until the window ends', async () => {
    const clock = new TestClock();
    const limiter = new MemoryRateLimiter(clock);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(await limiter.hit('k', 3, 60)).toMatchObject({ allowed: true, count: attempt });
    }
    const refused = await limiter.hit('k', 3, 60);
    expect(refused).toMatchObject({ allowed: false, count: 4 });
    expect(refused.retryAfterSeconds).toBeGreaterThan(0);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60);

    clock.advance(61_000);
    expect(await limiter.hit('k', 3, 60)).toMatchObject({ allowed: true, count: 1 });
  });

  it('keeps keys apart', async () => {
    const limiter = new MemoryRateLimiter(new TestClock());
    await limiter.hit('a', 1, 60);
    expect((await limiter.hit('a', 1, 60)).allowed).toBe(false);
    expect((await limiter.hit('b', 1, 60)).allowed).toBe(true);
  });
});

/**
 * Needs a real Redis. Skipped when none is reachable (local runs without
 * Redis); CI always has one, so it always runs there.
 */
const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
let redis: Redis | undefined;

async function connect(): Promise<Redis | undefined> {
  const client = new Redis(redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.ping();
    return client;
  } catch {
    client.disconnect();
    return undefined;
  }
}

describe('RedisRateLimiter', () => {
  beforeAll(async () => {
    redis = await connect();
  });

  afterAll(() => {
    redis?.disconnect();
  });

  const key = () => `test:${randomUUID()}`;

  it('counts atomically: 50 simultaneous hits against a limit of 10 allow exactly 10', async (context) => {
    if (redis === undefined) return context.skip();
    const limiter = new RedisRateLimiter(redis, 'tf:test:rl:');
    const k = key();
    const results = await Promise.all(Array.from({ length: 50 }, () => limiter.hit(k, 10, 30)));
    expect(results.filter((result) => result.allowed)).toHaveLength(10);
    expect(results.map((result) => result.count).sort((x, y) => x - y)).toEqual(
      Array.from({ length: 50 }, (_, i) => i + 1),
    );
  });

  it('always sets an expiry, so a key can never block forever', async (context) => {
    if (redis === undefined) return context.skip();
    const limiter = new RedisRateLimiter(redis, 'tf:test:rl:');
    const k = key();
    const first = await limiter.hit(k, 5, 30);
    expect(first).toMatchObject({ allowed: true, count: 1 });
    expect(first.retryAfterSeconds).toBeGreaterThan(0);
    expect(first.retryAfterSeconds).toBeLessThanOrEqual(30);
    const ttl = await redis.ttl(`tf:test:rl:${k}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30);

    // A key that somehow lost its expiry is repaired on the next hit.
    await redis.persist(`tf:test:rl:${k}`);
    expect(await redis.ttl(`tf:test:rl:${k}`)).toBe(-1);
    await limiter.hit(k, 5, 30);
    expect(await redis.ttl(`tf:test:rl:${k}`)).toBeGreaterThan(0);
  });

  it('the window really ends', async (context) => {
    if (redis === undefined) return context.skip();
    const limiter = new RedisRateLimiter(redis, 'tf:test:rl:');
    const k = key();
    expect((await limiter.hit(k, 1, 1)).allowed).toBe(true);
    expect((await limiter.hit(k, 1, 1)).allowed).toBe(false);
    // The window is Redis's expiry, measured by REDIS's clock; a timer of this
    // process measures something else (Redis may run in a VM whose clock drifts
    // or is stepped, as WSL2's is). So wait until Redis's own time passes it.
    const expiresAt = Number(await redis.call('PEXPIRETIME', `tf:test:rl:${k}`));
    expect(expiresAt).toBeGreaterThan(0);
    const deadline = Date.now() + 5000;
    for (;;) {
      const [seconds, micros] = await redis.time();
      if (Number(seconds) * 1000 + Number(micros) / 1000 > expiresAt) break;
      if (Date.now() > deadline) throw new Error('the window did not end within 5 s');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect((await limiter.hit(k, 1, 1)).allowed).toBe(true);
  });

  it('rejects when Redis is unreachable, so the guard can apply its fail-open or fail-closed rule', async () => {
    const dead = new Redis('redis://127.0.0.1:1', {
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    dead.on('error', () => undefined);
    await expect(new RedisRateLimiter(dead).hit('k', 1, 1)).rejects.toThrow();
    dead.disconnect();
  });
});
