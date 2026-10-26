import { type Server as HttpServer, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAdapter } from '@socket.io/redis-adapter';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
} from '@tableflow/database/testing';
import { realtimeRooms, uuidv7 } from '@tableflow/shared';
import { REALTIME } from '@tableflow/types';
import type { Redis } from 'ioredis';
import { Server } from 'socket.io';
import { type Socket, io } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WorkerDb } from '../src/db.ts';
import { RealtimePublisher } from '../src/publisher.ts';
import { OutboxRelay } from '../src/relay.ts';
import {
  DEAD_REDIS_URL,
  REDIS_URL,
  capturedLogger,
  eventually,
  publishingRedis,
  redisOrUndefined,
} from './support/index.ts';
import { recordingReporter } from './support/errors.ts';

/**
 * The relay against a real PostgreSQL (as the worker role) and a real Redis,
 * delivering through the Socket.IO Redis adapter to real clients: the same
 * path as production. Skipped without Redis (CI always has one).
 */

let db: TestDatabase;
let workerDb: WorkerDb;
let redis: Redis | undefined;
let publishing: Redis | undefined;
let pub: Redis | undefined;
let sub: Redis | undefined;
let http: HttpServer;
let ioServer: Server;
let baseUrl: string;
const clients: Socket[] = [];

beforeAll(async () => {
  db = await createTestDatabase('worker_relay');
  workerDb = new WorkerDb(db.workerUrl);
  redis = await redisOrUndefined();
  if (redis === undefined) return;
  publishing = publishingRedis(REDIS_URL);
  pub = redis.duplicate();
  sub = redis.duplicate();
  http = createServer();
  // Stands in for the API: the adapter delivers what the worker publishes. A
  // test client names its room (the real API decides rooms itself).
  ioServer = new Server(http, { path: REALTIME.path });
  ioServer.adapter(createAdapter(pub, sub));
  for (const namespace of [REALTIME.staffNamespace, REALTIME.guestNamespace]) {
    ioServer.of(namespace).on('connection', (socket) => {
      const room = (socket.handshake.auth as { room?: string }).room;
      if (room !== undefined) void socket.join(room);
      socket.emit('joined');
    });
  }
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
});

afterEach(() => {
  for (const client of clients) client.close();
  clients.length = 0;
});

afterAll(async () => {
  if (redis !== undefined) {
    await ioServer.close();
    pub?.disconnect();
    sub?.disconnect();
    publishing?.disconnect();
    redis.disconnect();
  }
  await workerDb.close();
  await db.drop();
});

/** A client in `room`, collecting the events it receives. */
async function listen(namespace: string, room: string): Promise<unknown[]> {
  const received: unknown[] = [];
  const socket = io(`${baseUrl}${namespace}`, {
    path: REALTIME.path,
    transports: ['websocket'],
    auth: { room },
    forceNew: true,
  });
  clients.push(socket);
  socket.on(REALTIME.eventName, (event: unknown) => {
    received.push(event);
  });
  await new Promise<void>((resolve) =>
    socket.once('joined', () => {
      resolve();
    }),
  );
  return received;
}

let fixtureCounter = 0;
const venue = async (): Promise<VenueFixture> => {
  fixtureCounter += 1;
  return createVenueFixture(db.owner, `R${String(fixtureCounter)}`);
};

const appendEvent = async (
  venueId: string,
  type: string,
  payload: Record<string, unknown>,
  aggregateId = uuidv7(),
): Promise<number> => {
  const result = await db.owner.query<{ seq: string }>(
    `INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload)
     VALUES ($1, $2, next_venue_event_seq($2), $3, 'order', $4, $5) RETURNING seq`,
    [uuidv7(), venueId, type, aggregateId, JSON.stringify(payload)],
  );
  return Number(result.rows[0]?.seq);
};

const pending = async (venueId: string): Promise<number> =>
  Number(
    (
      await db.owner.query<{ n: string }>(
        'SELECT count(*) AS n FROM outbox_events WHERE venue_id = $1 AND published_at IS NULL',
        [venueId],
      )
    ).rows[0]?.n,
  );

const relayWith = (
  client: Redis,
  logger = capturedLogger().logger,
  errors = recordingReporter().reporter,
) =>
  new OutboxRelay(workerDb, new RealtimePublisher(client), logger, {
    errors,
    batch: 200,
    perVenue: 50,
    idleMs: 20,
    maxBackoffMs: 200,
  });

async function drainAll(relay: OutboxRelay): Promise<void> {
  while ((await relay.runOnce()) > 0) {
    // keep going
  }
}

describe('outbox relay', () => {
  it('delivers each event to the venue staff (with seq) and to the guest whose order it is (without), then marks it published', async (context) => {
    if (publishing === undefined) return context.skip();
    const relay = relayWith(publishing);
    await drainAll(relay);
    const a = await venue();
    const b = await venue();
    const staffA = await listen(REALTIME.staffNamespace, realtimeRooms.venueStaff(a.venueId));
    const staffB = await listen(REALTIME.staffNamespace, realtimeRooms.venueStaff(b.venueId));
    const guest = await listen(
      REALTIME.guestNamespace,
      realtimeRooms.guestSession(a.guestSessionId),
    );
    const orderId = uuidv7();
    await appendEvent(
      a.venueId,
      'order.created',
      { version: 0, status: 'PENDING', guestSessionId: a.guestSessionId, secret: 'x' },
      orderId,
    );
    await appendEvent(a.venueId, 'order.escalated', { version: 0, status: 'PENDING' }, orderId);

    expect(await relay.runOnce()).toBe(2);
    await eventually(() => staffA.length === 2 && guest.length === 1, 5000, 'deliveries');
    expect(staffA).toEqual([
      { type: 'order.created', id: orderId, version: 0, seq: 1 },
      { type: 'order.escalated', id: orderId, version: 0, seq: 2 },
    ]);
    expect(guest).toEqual([{ type: 'order.created', id: orderId, version: 0 }]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(staffB).toEqual([]);
    expect(await pending(a.venueId)).toBe(0);
    expect(await relay.runOnce()).toBe(0);
  });

  it('per venue, events arrive in seq order', async (context) => {
    if (publishing === undefined) return context.skip();
    const relay = relayWith(publishing);
    await drainAll(relay);
    const a = await venue();
    const staff = await listen(REALTIME.staffNamespace, realtimeRooms.venueStaff(a.venueId));
    for (let n = 0; n < 120; n += 1) await appendEvent(a.venueId, 'order.created', { version: 0 });
    await drainAll(relay);
    await eventually(() => staff.length === 120, 5000, '120 deliveries');
    expect(staff.map((event) => (event as { seq: number }).seq)).toEqual(
      Array.from({ length: 120 }, (_, i) => i + 1),
    );
  });

  it('Redis down: nothing is marked published; the same events go out once it is back', async (context) => {
    if (publishing === undefined) return context.skip();
    await drainAll(relayWith(publishing));
    const a = await venue();
    await appendEvent(a.venueId, 'order.created', { version: 0 });
    await appendEvent(a.venueId, 'order.confirmed', { version: 1 });

    const dead = publishingRedis(DEAD_REDIS_URL);
    try {
      const down = relayWith(dead);
      await expect(down.runOnce()).rejects.toThrow();
      expect(await pending(a.venueId)).toBe(2);
    } finally {
      dead.disconnect();
    }

    const staff = await listen(REALTIME.staffNamespace, realtimeRooms.venueStaff(a.venueId));
    await drainAll(relayWith(publishing));
    await eventually(() => staff.length === 2, 5000, 'redelivery');
    expect(await pending(a.venueId)).toBe(0);
  });

  it('the loop keeps retrying while Redis is down, logs it, and stops cleanly', async () => {
    const a = await venue();
    await appendEvent(a.venueId, 'order.created', { version: 0 });
    const dead = publishingRedis(DEAD_REDIS_URL);
    const log = capturedLogger();
    const errors = recordingReporter();
    const relay = relayWith(dead, log.logger, errors.reporter);
    try {
      relay.start();
      await eventually(
        () =>
          log.lines.filter(
            (line) => line.msg === 'outbox relay failed; events stay pending and will be retried',
          ).length >= 2,
        5000,
        'two failures',
      );
      await relay.stop();
    } finally {
      dead.disconnect();
    }
    expect(await pending(a.venueId)).toBe(1);
    const failure = log.lines.find((line) => line.consecutive_failures === 2);
    expect(failure).toBeDefined();
    // One error report for the outage, not one per retry.
    expect(errors.reports.map((report) => report.context?.kind)).toEqual(['outbox_relay_failed']);
  });

  it('an event nobody can understand is logged and set aside, not retried forever', async (context) => {
    if (publishing === undefined) return context.skip();
    await drainAll(relayWith(publishing));
    const a = await venue();
    await appendEvent(a.venueId, 'order.exploded', { version: 0 });
    await appendEvent(a.venueId, 'order.created', { status: 'PENDING' });
    const log = capturedLogger();
    const errors = recordingReporter();
    expect(await relayWith(publishing, log.logger, errors.reporter).runOnce()).toBe(2);
    expect(errors.reports.map((report) => report.context?.kind)).toEqual([
      'outbox_undeliverable',
      'outbox_undeliverable',
    ]);
    expect(await pending(a.venueId)).toBe(0);
    expect(
      log.lines.filter((line) => String(line.msg).startsWith('outbox event cannot be delivered')),
    ).toHaveLength(2);
  });

  it('two relays at once: every event is published exactly once', async (context) => {
    if (publishing === undefined) return context.skip();
    await drainAll(relayWith(publishing));
    const a = await venue();
    const staff = await listen(REALTIME.staffNamespace, realtimeRooms.venueStaff(a.venueId));
    for (let n = 0; n < 40; n += 1) await appendEvent(a.venueId, 'order.created', { version: 0 });
    const one = relayWith(publishing);
    const two = new OutboxRelay(
      workerDb,
      new RealtimePublisher(publishing),
      capturedLogger().logger,
      {
        batch: 7,
        perVenue: 7,
        idleMs: 20,
      },
    );
    await Promise.all([drainAll(one), drainAll(two), drainAll(two)]);
    await drainAll(one);
    await eventually(() => staff.length >= 40, 5000, '40 deliveries');
    await new Promise((resolve) => setTimeout(resolve, 150));
    const seqs = staff.map((event) => (event as { seq: number }).seq);
    expect(new Set(seqs).size).toBe(40);
    expect(seqs).toHaveLength(40);
  });

  it('the running loop picks up new events by itself', async (context) => {
    if (publishing === undefined) return context.skip();
    const relay = relayWith(publishing);
    await drainAll(relay);
    const a = await venue();
    const staff = await listen(REALTIME.staffNamespace, realtimeRooms.venueStaff(a.venueId));
    relay.start();
    try {
      await appendEvent(a.venueId, 'order.created', { version: 0 });
      await eventually(() => staff.length === 1, 5000, 'loop delivery');
    } finally {
      await relay.stop();
    }
  });
});
