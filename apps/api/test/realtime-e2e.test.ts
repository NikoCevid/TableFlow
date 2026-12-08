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
  setupAgent,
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
    const table = await createTable(await setupAgent(app), venue.venueId);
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

  it('a new price reaches every guest of the venue as menu.changed, and nothing else (A-214, 5)', async (context) => {
    if (t === undefined) return context.skip();
    const app = t;
    const venue = await createVenue(app, 'E2EPrice');
    const other = await createVenue(app, 'E2EPriceOther');
    const owner = await staffLogin(app, venue.owner.email);
    const setup = await setupAgent(app);
    const tableA = await createTable(setup, venue.venueId);
    const tableB = await createTable(setup, venue.venueId);
    const tableOther = await createTable(setup, other.venueId);
    // Two guests at two tables of the venue, one of them with an order of its own.
    const ordering = await guestLogin(app, tableA.token);
    const browsing = await guestLogin(app, tableB.token);
    const elsewhere = await guestLogin(app, tableOther.token);
    const orderingSocket = recorder(
      await connected(app, REALTIME.guestNamespace, { cookie: ordering.cookie }),
    );
    const browsingSocket = recorder(
      await connected(app, REALTIME.guestNamespace, { cookie: browsing.cookie }),
    );
    const elsewhereSocket = recorder(
      await connected(app, REALTIME.guestNamespace, { cookie: elsewhere.cookie }),
    );
    const placed = await placeOrder(ordering.agent, {
      items: [{ productId: venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    expect(placed.status).toBe(201);
    await eventually(() => orderingSocket.events.length === 1, 5000, 'own order heard');

    const url = `${API}/venues/${venue.venueId}/products/${venue.secondProductId}`;
    const etag = (await owner.agent.get(url)).headers.etag ?? '"0"';
    const changed = await owner.agent
      .put(`${url}/price`)
      .set(browser)
      .set('If-Match', etag)
      .send({ priceGross: 450 });
    expect(changed.status).toBe(200);
    const version = changed.body.version as number;
    const expected = { type: 'menu.changed', id: venue.secondProductId, version };
    await eventually(
      () =>
        browsingSocket.events.some(
          (event) => (event as { type: string }).type === 'menu.changed',
        ) &&
        orderingSocket.events.some((event) => (event as { type: string }).type === 'menu.changed'),
      5000,
      'every guest of the venue hears the menu change',
    );
    // Minimal: the type, the product and its version; no price, no name.
    expect(browsingSocket.events).toEqual([expected]);
    expect(orderingSocket.events[1]).toEqual(expected);
    // The guest at the other table never hears of the first guest's order.
    expect(JSON.stringify(browsingSocket.events)).not.toContain(placed.body.id as string);
    // Another venue's guest hears nothing.
    expect(elsewhereSocket.events).toEqual([]);
    // The menu read again shows the new price.
    const menu = await browsing.agent.get(`${API}/guest/menu`);
    const product = (menu.body.categories as { products: { id: string; priceGross: number }[] }[])
      .flatMap((category) => category.products)
      .find((candidate) => candidate.id === venue.secondProductId);
    expect(product?.priceGross).toBe(450);
  });

  it("a cancellation reaches the guest's socket without the staff's own text (A-201)", async (context) => {
    if (t === undefined) return context.skip();
    const app = t;
    const venue = await createVenue(app, 'E2EReason');
    const waiter = await staffLogin(app, venue.waiter.email);
    const table = await createTable(await setupAgent(app), venue.venueId);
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
});
