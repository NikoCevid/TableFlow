import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { REALTIME } from '@tableflow/types';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createWorkerLogger } from '../../worker/src/logger.ts';
import { type WorkerProcess, createWorkerProcess } from '../../worker/src/worker.ts';
import {
  API,
  type TestApp,
  browser,
  createTable,
  createTestApp,
  createVenue,
  placeOrder,
} from './support/harness.ts';
import {
  closeAllSockets,
  connected,
  eventually,
  guestLogin,
  recorder,
  staffLogin,
} from './support/realtime.ts';

/**
 * Chaos (phase 10): Redis dies while orders are being placed and moved.
 *
 * The test starts its OWN Redis (redis-server on a free port), so killing it
 * touches nothing else, and uses the production rate limiter (Redis). Redis is
 * not a source of truth: staff keep moving orders (PostgreSQL), guests are
 * refused because their limiter fails closed (A-58), events wait in the
 * outbox, a reconnecting client catches up over REST, and once Redis is back
 * the worker publishes every pending event and guests can order again.
 * Skipped locally without redis-server; CI installs it.
 */

let redisPort = 0;
let redis: ChildProcess | undefined;
let t: TestApp | undefined;
let worker: WorkerProcess | undefined;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

/** Starts redis-server on `redisPort`; resolves once it accepts connections. */
async function startRedis(): Promise<boolean> {
  const child = spawn(
    'redis-server',
    [
      '--port',
      String(redisPort),
      '--save',
      '',
      '--appendonly',
      'no',
      '--maxmemory-policy',
      'noeviction',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const started = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, 5000);
    child.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('Ready to accept connections')) {
        clearTimeout(timer);
        resolve(true);
      }
    });
  });
  if (started) redis = child;
  else child.kill('SIGKILL');
  return started;
}

async function killRedis(): Promise<void> {
  const child = redis;
  redis = undefined;
  if (child === undefined) return;
  await new Promise<void>((resolve) => {
    child.once('exit', () => {
      resolve();
    });
    child.kill('SIGKILL');
  });
}

beforeAll(async () => {
  redisPort = await freePort();
  if (!(await startRedis())) {
    // Locally the test is skipped without redis-server; CI installs it and must run it.
    if (process.env.CI !== undefined) throw new Error('chaos test: redis-server is not available');
    return;
  }
  const redisUrl = `redis://127.0.0.1:${String(redisPort)}`;
  t = await createTestApp({
    database: 'chaos',
    realRedis: true,
    productionRateLimiter: true,
    env: { REDIS_URL: redisUrl },
  });
  worker = createWorkerProcess(
    {
      appEnv: 'test',
      databaseUrl: t.db.workerUrl,
      redisUrl,
      logLevel: 'silent',
      healthPort: 0,
      relayIntervalMs: 50,
      relayBatch: 200,
      relayPerVenue: 50,
      escalationIntervalSeconds: 60,
      cleanupIntervalMinutes: 60,
      analyticsIntervalSeconds: 60,
      outboxAlertSeconds: 30,
      guestSessionRetentionDays: 30,
      orderNoteRetentionDays: 30,
      outboxRetentionHours: 72,
      sentryDsn: undefined,
    },
    createWorkerLogger('silent'),
    { queueName: `tableflow-chaos-${randomUUID()}` },
  );
  await worker.start();
}, 60_000);

afterEach(() => {
  closeAllSockets();
});

afterAll(async () => {
  await worker?.stop().catch(() => undefined);
  await t?.close();
  await killRedis();
}, 60_000);

/** Polls an asynchronous condition until it holds (`eventually` takes synchronous ones). */
async function until(
  condition: () => Promise<boolean>,
  timeoutMs: number,
  what: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const pendingEvents = async (app: TestApp, venueId: string) => {
  const result = await app.db.owner.query<{ n: string }>(
    'SELECT count(*) AS n FROM outbox_events WHERE venue_id = $1 AND published_at IS NULL',
    [venueId],
  );
  return Number(result.rows[0]?.n);
};

describe('Redis dies in the middle of the service', () => {
  it('staff keep working, guests are refused (fail closed), events wait in the outbox and arrive once Redis is back', async (context) => {
    if (t === undefined) return context.skip();
    const app = t;
    const venue = await createVenue(app, 'Chaos');
    const waiter = await staffLogin(app, venue.waiter.email);
    const owner = await staffLogin(app, venue.owner.email);
    const table = await createTable(owner.agent, venue.venueId);
    const staff = recorder(
      await connected(app, REALTIME.staffNamespace, {
        cookie: waiter.cookie,
        venueId: venue.venueId,
      }),
    );
    const guest = await guestLogin(app, table.token);

    // Everything works: the first order is heard at once.
    const first = await placeOrder(guest.agent, {
      items: [{ productId: venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    expect(first.status).toBe(201);
    const firstId = first.body.id as string;
    await eventually(() => staff.events.length === 1, 5000, 'first order heard');

    // Redis dies.
    await killRedis();
    await until(
      async () => (await app.request().get(`${API}/ready`)).status === 503,
      10_000,
      'readiness reports Redis down',
    );

    // Guests are refused while their rate limiter cannot work (fail closed, A-58)...
    const refused = await placeOrder(guest.agent, {
      items: [{ productId: venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('RATE_LIMITED');

    // ...staff keep working (fail open; PostgreSQL is the source of truth).
    const confirmed = await waiter.agent
      .post(`${API}/venues/${venue.venueId}/orders/${firstId}/transitions`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CONFIRMED' });
    expect(confirmed.status).toBe(200);

    // Nothing can be published meanwhile: the event waits, none is lost.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(await pendingEvents(app, venue.venueId)).toBe(1);
    expect(staff.events.length).toBe(1);

    // A client that reconnects (or polls) catches up over REST, without Redis.
    const catchUp = await waiter.agent.get(`${API}/venues/${venue.venueId}/events?after=1`);
    expect(catchUp.status).toBe(200);
    expect(catchUp.body.events).toEqual([
      { type: 'order.confirmed', id: firstId, version: 1, seq: 2 },
    ]);

    // Redis comes back (empty: it held nothing that mattered).
    expect(await startRedis()).toBe(true);
    await until(
      async () => (await pendingEvents(app, venue.venueId)) === 0,
      30_000,
      'the worker publishes the pending event',
    );
    await eventually(() => staff.events.length === 2, 30_000, 'the open socket hears it');
    expect(staff.events[1]).toEqual({ type: 'order.confirmed', id: firstId, version: 1, seq: 2 });
    await until(
      async () => (await app.request().get(`${API}/ready`)).status === 200,
      10_000,
      'ready again',
    );

    // Guests can order again.
    let again = await placeOrder(guest.agent, {
      items: [{ productId: venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    for (let attempt = 0; again.status === 429 && attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500)); // the API's Redis client reconnecting
      again = await placeOrder(guest.agent, {
        items: [{ productId: venue.secondProductId, quantity: 1 }],
        expectedTotal: 320,
      });
    }
    expect(again.status).toBe(201);
    await eventually(() => staff.events.length === 3, 10_000, 'the new order is heard');
  }, 90_000);
});
