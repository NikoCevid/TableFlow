import { Redis } from 'ioredis';
import supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.factory.ts';
import { createLogger } from '../src/infra/logging/logger.ts';
import { API, type TestApp, createTestApp } from './support/harness.ts';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({ database: 'health' });
});

afterAll(async () => {
  await t.close();
});

describe('health', () => {
  it('GET /health answers without touching any dependency', async () => {
    const response = await t.request().get(`${API}/health`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
  });

  it('GET /ready reports each dependency; 503 when one is down (Redis is disabled in this app)', async () => {
    const response = await t.request().get(`${API}/ready`);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      status: 'unavailable',
      checks: { postgres: 'ok', redis: 'fail' },
    });
  });

  it('GET /ready is 200 when PostgreSQL and Redis both answer (skipped without a local Redis)', async (context) => {
    const probe = new Redis(t.env.redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    probe.on('error', () => undefined);
    const reachable = await probe
      .connect()
      .then(() => probe.ping())
      .then(
        () => true,
        () => false,
      );
    probe.disconnect();
    if (!reachable) return context.skip();

    // No `redis` and no `rateLimiter` passed: the application creates its own Redis client and limiter.
    const app = await createApp({ env: t.env, prisma: t.prisma, logger: createLogger('silent') });
    await app.listen(0, '127.0.0.1');
    try {
      const agent = supertest.agent(await app.getUrl());
      // Its Redis client has only just started connecting: until then it is not ready.
      await expect
        .poll(async () => (await agent.get(`${API}/ready`)).status, { timeout: 10_000 })
        .toBe(200);
      const response = await agent.get(`${API}/ready`);
      expect(response.body).toEqual({ status: 'ok', checks: { postgres: 'ok', redis: 'ok' } });
    } finally {
      await app.close();
    }
  });

  it('closing before Redis has answered leaves no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      // Nothing listens here: the subscriptions of the realtime adapter stay queued.
      const app = await createApp({
        env: { ...t.env, redisUrl: 'redis://127.0.0.1:1' },
        prisma: t.prisma,
        logger: createLogger('silent'),
      });
      await app.listen(0, '127.0.0.1');
      await app.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', record);
    }
  });

  it('GET /ready is 503 when PostgreSQL is unreachable, and says nothing about why', async () => {
    const { createPrismaClient } = await import('@tableflow/database');
    const deadPrisma = createPrismaClient({
      connectionString: 'postgresql://nobody:nothing@127.0.0.1:1/none',
    });
    const { MemoryRateLimiter } = await import('../src/infra/rate-limit/memory-rate-limiter.ts');
    const app = await createApp({
      env: t.env,
      prisma: deadPrisma,
      redis: null,
      rateLimiter: new MemoryRateLimiter(t.clock),
      logger: createLogger('silent'),
    });
    await app.listen(0, '127.0.0.1');
    try {
      const agent = supertest.agent(await app.getUrl());
      const ready = await agent.get(`${API}/ready`);
      expect(ready.status).toBe(503);
      expect(ready.body).toEqual({
        status: 'unavailable',
        checks: { postgres: 'fail', redis: 'fail' },
      });
      expect(JSON.stringify(ready.body)).not.toMatch(/ECONNREFUSED|127\.0\.0\.1|nobody/);
      // Liveness is unaffected: the process is up.
      expect((await agent.get(`${API}/health`)).status).toBe(200);
    } finally {
      await app.close();
      await deadPrisma.$disconnect();
    }
  });
});
