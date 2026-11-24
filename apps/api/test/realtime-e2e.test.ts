import { randomUUID } from 'node:crypto';
import { REALTIME } from '@tableflow/types';
import { Redis } from 'ioredis';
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
 * End to end, as in production: the API with the Socket.IO Redis adapter, the
 * worker process (relay + scheduled jobs) as the worker database role, and
 * browser-like clients. A guest orders over REST; the waiter's socket hears
 * it through outbox -> worker -> Redis -> API -> socket. Needs Redis (CI has it).
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

async function redisReachable(): Promise<boolean> {
  const client = new Redis(REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.ping();
    return true;
  } catch {
    return false;
  } finally {
    client.disconnect();
  }
}

let t: TestApp | undefined;
let worker: WorkerProcess | undefined;

beforeAll(async () => {
  if (!(await redisReachable())) return;
  t = await createTestApp({ database: 'realtime_e2e', realRedis: true });
  worker = createWorkerProcess(
    {
      appEnv: 'test',
      databaseUrl: t.db.workerUrl,
      redisUrl: REDIS_URL,
      logLevel: 'silent',
      healthPort: 0,
      relayIntervalMs: 50,
      relayBatch: 200,
      relayPerVenue: 50,
      escalationIntervalSeconds: 1,
      cleanupIntervalMinutes: 60,
      analyticsIntervalSeconds: 60,
      outboxAlertSeconds: 30,
      guestSessionRetentionDays: 30,
      orderNoteRetentionDays: 30,
      outboxRetentionHours: 72,
      sentryDsn: undefined,
    },
    createWorkerLogger('silent'),
    {
      queueName: `tableflow-e2e-${randomUUID()}`,
    },
  );
  await worker.start();
});

afterEach(() => {
  closeAllSockets();
});

afterAll(async () => {
  if (worker !== undefined) {
    await worker.scheduler.maintenanceQueue.obliterate({ force: true }).catch(() => undefined);
    await worker.stop();
  }
  await t?.close();
});

describe('order -> outbox -> worker -> Redis -> API -> socket', () => {
  it('the waiter hears a new order and every change; the guest hears their own order', async (context) => {
    if (t === undefined) return context.skip();
    const app = t;
    const venue = await createVenue(app, 'E2E');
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
    const guestSocket = recorder(
      await connected(app, REALTIME.guestNamespace, { cookie: guest.cookie }),
    );

    const placed = await placeOrder(guest.agent, {
      items: [{ productId: venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    expect(placed.status).toBe(201);
    const id = placed.body.id as string;
    await eventually(() => staff.events.length === 1, 5000, 'waiter hears the order');
    expect(staff.events[0]).toEqual({ type: 'order.created', id, version: 0, seq: 1 });
    await eventually(() => guestSocket.events.length === 1, 5000, 'guest hears the order');

    const confirmed = await waiter.agent
      .post(`${API}/venues/${venue.venueId}/orders/${id}/transitions`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CONFIRMED' });
    expect(confirmed.status).toBe(200);
    await eventually(
      () => staff.events.length === 2 && guestSocket.events.length === 2,
      5000,
      'confirmation heard',
    );
    expect(guestSocket.events[1]).toEqual({ type: 'order.confirmed', id, version: 1 });
  });

  it("a cancellation reaches the guest's socket without the staff's own text (A-201)", async (context) => {
    if (t === undefined) return context.skip();
    const app = t;
    const venue = await createVenue(app, 'E2EReason');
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
    const guestSocket = recorder(
      await connected(app, REALTIME.guestNamespace, { cookie: guest.cookie }),
    );
    const placed = await placeOrder(guest.agent, {
      items: [{ productId: venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    const id = placed.body.id as string;
    await eventually(() => guestSocket.events.length === 1, 5000, 'guest hears the order');

    const marker = `INTERNO-${randomUUID()}`;
    const cancelled = await waiter.agent
      .post(`${API}/venues/${venue.venueId}/orders/${id}/transitions`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CANCELLED', reasonCode: 'OTHER', reason: marker });
    expect(cancelled.status).toBe(200);
    await eventually(
      () => guestSocket.events.length === 2 && staff.events.length === 2,
      5000,
      'cancellation heard',
    );
    expect(guestSocket.events[1]).toEqual({ type: 'order.cancelled', id, version: 1 });
    // Neither socket carries the text (nor the code: the payload has no business data).
    for (const events of [guestSocket.events, staff.events]) {
      expect(JSON.stringify(events)).not.toContain(marker);
      expect(JSON.stringify(events)).not.toContain('OTHER');
    }
    // The guest reads the code over REST, never the text.
    const read = await guest.agent.get(`${API}/guest/orders/${id}`).set(browser);
    expect(read.body).toMatchObject({ status: 'CANCELLED', cancelReasonCode: 'OTHER' });
    expect(JSON.stringify(read.body)).not.toContain(marker);
  });

  it('an order nobody acknowledges is escalated by the scheduled job and the staff hear it', async (context) => {
    if (t === undefined) return context.skip();
    const app = t;
    const venue = await createVenue(app, 'E2EEscalation');
    await app.db.owner.query('UPDATE venues SET unacknowledged_alert_seconds = 10 WHERE id = $1', [
      venue.venueId,
    ]);
    const owner = await staffLogin(app, venue.owner.email);
    const table = await createTable(owner.agent, venue.venueId);
    const staff = recorder(
      await connected(app, REALTIME.staffNamespace, {
        cookie: owner.cookie,
        venueId: venue.venueId,
      }),
    );
    const guest = await guestLogin(app, table.token);
    const placed = await placeOrder(guest.agent, {
      items: [{ productId: venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    expect(placed.status).toBe(201);
    // Nobody acknowledges it; 10 s later (the database's clock) the worker escalates it.
    await eventually(
      () => staff.events.some((event) => (event as { type: string }).type === 'order.escalated'),
      20_000,
      'escalation heard',
    );
  }, 30_000);
});
