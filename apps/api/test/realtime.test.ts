import { realtimeRooms, routeOutboxEvent } from '@tableflow/shared';
import { REALTIME } from '@tableflow/types';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RateLimiter } from '../src/infra/rate-limit/rate-limiter.ts';
import {
  API,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTable,
  createTestApp,
  createVenue,
  placeOrder,
} from './support/harness.ts';
import {
  type StaffLogin,
  closeAllSockets,
  connect,
  connected,
  eventually,
  guestLogin,
  realtimeOf,
  recorder,
  settle,
  staffLogin,
} from './support/realtime.ts';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({ database: 'realtime' });
});

afterEach(() => {
  closeAllSockets();
  // A test that holds the re-check timer (a spy) never leaves it held.
  vi.restoreAllMocks();
});

afterAll(async () => {
  await t.close();
});

let counter = 0;
interface Scene {
  readonly venue: VenueWithUsers;
  readonly owner: StaffLogin;
  readonly waiter: StaffLogin;
  /** The platform administrator: sets the venue up (tables, codes, staff; A-213). */
  readonly platform: StaffLogin;
  readonly table: Awaited<ReturnType<typeof createTable>>;
}
async function scene(): Promise<Scene> {
  counter += 1;
  const venue = await createVenue(t, `Realtime${String(counter)}`);
  const owner = await staffLogin(t, venue.owner.email);
  const waiter = await staffLogin(t, venue.waiter.email);
  const platform = await staffLogin(t, venue.platform.email);
  const table = await createTable(platform.agent, venue.venueId);
  return { venue, owner, waiter, platform, table };
}

/** What the worker's relay does, in process: publish every pending outbox event. */
async function relay(): Promise<void> {
  const server = realtimeOf(t).server;
  if (server === undefined) throw new Error('realtime not attached');
  const client = await t.db.worker.connect();
  try {
    await client.query('BEGIN');
    const rows = await client.query<{
      id: string;
      venue_id: string;
      seq: string;
      type: string;
      aggregate_id: string;
      payload: unknown;
    }>('SELECT * FROM worker_outbox_claim(1000, 1000)');
    for (const row of rows.rows) {
      for (const delivery of routeOutboxEvent({
        venueId: row.venue_id,
        seq: Number(row.seq),
        type: row.type,
        aggregateId: row.aggregate_id,
        payload: row.payload,
      })) {
        server.of(delivery.namespace).to(delivery.room).emit('event', delivery.event);
      }
    }
    await client.query('SELECT worker_outbox_mark_published($1::uuid[])', [
      rows.rows.map((row) => row.id),
    ]);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}

const basket = (s: Scene) => ({
  items: [{ productId: s.venue.secondProductId, quantity: 1 }],
  expectedTotal: 320,
});

describe('staff handshake', () => {
  it('a member connects to their venue with the session cookie', async () => {
    const s = await scene();
    const result = await connect(t, REALTIME.staffNamespace, {
      cookie: s.waiter.cookie,
      venueId: s.venue.venueId,
    });
    expect(result.ok).toBe(true);
  });

  it('is refused without a session, with a bad cookie, with a malformed or foreign venue', async () => {
    const s = await scene();
    const other = await scene();
    const cases: [Parameters<typeof connect>[2], string][] = [
      [{ venueId: s.venue.venueId }, 'UNAUTHENTICATED'],
      [{ cookie: 'tf_session=nonsense', venueId: s.venue.venueId }, 'UNAUTHENTICATED'],
      [{ cookie: `tf_session=${'A'.repeat(43)}`, venueId: s.venue.venueId }, 'UNAUTHENTICATED'],
      [{ cookie: s.waiter.cookie }, 'NOT_FOUND'],
      [{ cookie: s.waiter.cookie, venueId: 'not-a-uuid' }, 'NOT_FOUND'],
      [{ cookie: s.waiter.cookie, venueId: { $ne: null } }, 'NOT_FOUND'],
      // Another venue is indistinguishable from one that does not exist.
      [{ cookie: s.waiter.cookie, venueId: other.venue.venueId }, 'NOT_FOUND'],
    ];
    for (const [options, code] of cases) {
      const result = await connect(t, REALTIME.staffNamespace, options);
      expect(result, JSON.stringify(options)).toMatchObject({ ok: false, code });
    }
  });

  it('a guest cookie is not a staff session', async () => {
    const s = await scene();
    const guest = await guestLogin(t, s.table.token);
    const result = await connect(t, REALTIME.staffNamespace, {
      cookie: guest.cookie,
      venueId: s.venue.venueId,
    });
    expect(result).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
  });

  it('a disabled member, a removed member and a suspended venue are refused', async () => {
    const s = await scene();
    await t.db.owner.query(`UPDATE venue_members SET status = 'DISABLED' WHERE id = $1`, [
      s.venue.waiterMemberId,
    ]);
    expect(
      await connect(t, REALTIME.staffNamespace, {
        cookie: s.waiter.cookie,
        venueId: s.venue.venueId,
      }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    await t.db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [
      s.venue.venueId,
    ]);
    expect(
      await connect(t, REALTIME.staffNamespace, {
        cookie: s.owner.cookie,
        venueId: s.venue.venueId,
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('nothing connects to the main namespace', async () => {
    const s = await scene();
    expect(await connect(t, '/', { cookie: s.owner.cookie })).toMatchObject({
      ok: false,
      code: 'NOT_FOUND',
    });
  });
});

describe('origin check (cross-site WebSocket hijacking)', () => {
  it('a foreign Origin is refused before anything else; a missing Origin only when cross-site', async () => {
    const s = await scene();
    const options = { cookie: s.owner.cookie, venueId: s.venue.venueId };
    const foreign = await connect(t, REALTIME.staffNamespace, {
      ...options,
      origin: 'https://evil.example',
    });
    expect(foreign.ok).toBe(false);
    const crossSite = await connect(t, REALTIME.staffNamespace, {
      ...options,
      origin: null,
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSite.ok).toBe(false);
    // A non-browser client (no Origin, no Fetch metadata) is judged by its cookie alone.
    expect((await connect(t, REALTIME.staffNamespace, { ...options, origin: null })).ok).toBe(true);
  });
});

describe('guest handshake', () => {
  it('a guest connects with the guest cookie; nothing else works', async () => {
    const s = await scene();
    const guest = await guestLogin(t, s.table.token);
    expect((await connect(t, REALTIME.guestNamespace, { cookie: guest.cookie })).ok).toBe(true);
    expect(await connect(t, REALTIME.guestNamespace, {})).toMatchObject({
      ok: false,
      code: 'UNAUTHENTICATED',
    });
    // A staff session is not a guest.
    expect(await connect(t, REALTIME.guestNamespace, { cookie: s.owner.cookie })).toMatchObject({
      ok: false,
      code: 'UNAUTHENTICATED',
    });
  });

  it('an ended session is SESSION_EXPIRED', async () => {
    const s = await scene();
    const guest = await guestLogin(t, s.table.token);
    await t.db.owner.query(`UPDATE guest_sessions SET status = 'REVOKED' WHERE venue_id = $1`, [
      s.venue.venueId,
    ]);
    expect(await connect(t, REALTIME.guestNamespace, { cookie: guest.cookie })).toMatchObject({
      ok: false,
      code: 'SESSION_EXPIRED',
    });
  });
});

describe('delivery: the server decides who hears what', () => {
  it('staff of the venue get {type,id,version,seq}; the guest who ordered gets {type,id,version}; nobody else gets anything', async () => {
    const a = await scene();
    const b = await scene();
    const staffA = recorder(
      await connected(t, REALTIME.staffNamespace, {
        cookie: a.waiter.cookie,
        venueId: a.venue.venueId,
      }),
    );
    const staffB = recorder(
      await connected(t, REALTIME.staffNamespace, {
        cookie: b.waiter.cookie,
        venueId: b.venue.venueId,
      }),
    );
    const guest = await guestLogin(t, a.table.token);
    const neighbour = await guestLogin(t, a.table.token);
    const guestSocket = recorder(
      await connected(t, REALTIME.guestNamespace, { cookie: guest.cookie }),
    );
    const neighbourSocket = recorder(
      await connected(t, REALTIME.guestNamespace, { cookie: neighbour.cookie }),
    );

    const placed = await placeOrder(guest.agent, basket(a));
    expect(placed.status).toBe(201);
    const id = placed.body.id as string;
    await relay();
    await eventually(() => staffA.events.length === 1 && guestSocket.events.length === 1);
    expect(staffA.events).toEqual([{ type: 'order.created', id, version: 0, seq: 1 }]);
    expect(guestSocket.events).toEqual([{ type: 'order.created', id, version: 0 }]);

    const confirm = await a.waiter.agent
      .post(`${API}/venues/${a.venue.venueId}/orders/${id}/transitions`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CONFIRMED' });
    expect(confirm.status).toBe(200);
    await relay();
    await eventually(() => staffA.events.length === 2 && guestSocket.events.length === 2);
    expect(staffA.events[1]).toEqual({ type: 'order.confirmed', id, version: 1, seq: 2 });

    await settle();
    expect(staffB.events).toEqual([]);
    expect(neighbourSocket.events).toEqual([]);
  });

  it('a client cannot join rooms: whatever it sends is ignored', async () => {
    const a = await scene();
    const b = await scene();
    const socket = await connected(t, REALTIME.staffNamespace, {
      cookie: a.waiter.cookie,
      venueId: a.venue.venueId,
    });
    const record = recorder(socket);
    for (const name of ['join', 'subscribe', 'joinRoom']) {
      socket.emit(name, realtimeRooms.venueStaff(b.venue.venueId));
      socket.emit(name, { room: realtimeRooms.venueStaff(b.venue.venueId) });
    }
    await settle();
    const guest = await guestLogin(t, b.table.token);
    expect((await placeOrder(guest.agent, basket(b))).status).toBe(201);
    await relay();
    await settle();
    expect(record.events).toEqual([]);
    expect(socket.connected).toBe(true);
  });

  it('a message larger than any client needs closes the connection', async () => {
    const s = await scene();
    const socket = await connected(t, REALTIME.staffNamespace, {
      cookie: s.waiter.cookie,
      venueId: s.venue.venueId,
    });
    const record = recorder(socket);
    socket.emit('x', 'y'.repeat(10_000));
    await eventually(() => record.disconnects.length === 1, 3000, 'disconnect');
  });
});

describe('connections end when the right to them ends', () => {
  const staffSocket = async (s: Scene, login: StaffLogin) =>
    recorder(
      await connected(t, REALTIME.staffNamespace, {
        cookie: login.cookie,
        venueId: s.venue.venueId,
      }),
    );

  it('logout ends that session’s sockets at once, and only those', async () => {
    const s = await scene();
    const second = await staffLogin(t, s.venue.waiter.email);
    const mine = await staffSocket(s, s.waiter);
    const other = await staffSocket(s, second);
    expect((await s.waiter.agent.post(`${API}/auth/logout`).set(browser)).status).toBe(204);
    await eventually(() => mine.disconnects.length === 1, 3000, 'logout disconnect');
    expect(mine.ended).toEqual([{ code: 'UNAUTHENTICATED' }]);
    await settle();
    expect(other.disconnects).toEqual([]);
  });

  it('a password change ends the other sessions’ sockets and keeps the current one', async () => {
    const s = await scene();
    const second = await staffLogin(t, s.venue.waiter.email);
    const current = await staffSocket(s, s.waiter);
    const other = await staffSocket(s, second);
    const changed = await s.waiter.agent.post(`${API}/auth/password/change`).set(browser).send({
      currentPassword: 'correct-horse-battery-staple',
      newPassword: 'another-long-passphrase-9',
    });
    expect(changed.status).toBe(204);
    await eventually(() => other.disconnects.length === 1, 3000, 'other session disconnect');
    await settle();
    expect(current.disconnects).toEqual([]);
  });

  it('disabling, changing the role of, or removing a member ends their sockets', async () => {
    const s = await scene();
    const waiter = await staffSocket(s, s.waiter);
    const path = `${API}/venues/${s.venue.venueId}/members/${s.venue.waiterMemberId}`;
    expect(
      (await s.platform.agent.patch(path).set(browser).send({ status: 'DISABLED' })).status,
    ).toBe(200);
    await eventually(() => waiter.disconnects.length === 1, 3000, 'member disconnect');
    expect(waiter.ended).toEqual([{ code: 'FORBIDDEN' }]);
    // Disabled: cannot come back.
    expect(
      await connect(t, REALTIME.staffNamespace, {
        cookie: s.waiter.cookie,
        venueId: s.venue.venueId,
      }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const promoted = await staffLogin(t, s.venue.secondWaiter.email);
    const promotedSocket = await staffSocket(s, promoted);
    expect(
      (
        await s.platform.agent
          .patch(`${API}/venues/${s.venue.venueId}/members/${s.venue.secondWaiterMemberId}`)
          .set(browser)
          .send({ roles: ['OWNER'] })
      ).status,
    ).toBe(200);
    await eventually(() => promotedSocket.disconnects.length === 1, 3000, 'role change disconnect');
    // A new role is a new connection: it may reconnect.
    expect(
      (
        await connect(t, REALTIME.staffNamespace, {
          cookie: promoted.cookie,
          venueId: s.venue.venueId,
        })
      ).ok,
    ).toBe(true);
  });

  it('taking a role away ends the socket at once (A-213 B16): no wait for the re-check', async () => {
    const s = await scene();
    const memberPath = `${API}/venues/${s.venue.venueId}/members/${s.venue.ownerMemberId}`;
    // The platform makes the owner a waiter too; the owner opens the board.
    expect(
      (
        await s.platform.agent
          .patch(memberPath)
          .set(browser)
          .send({ roles: ['OWNER', 'WAITER'] })
      ).status,
    ).toBe(200);
    const owner = await staffLogin(t, s.venue.owner.email);
    const socket = await staffSocket(s, owner);
    // The periodic re-check is held (as above): only the change itself may end the socket.
    const service = realtimeOf(t);
    await service.revalidateAll();
    vi.spyOn(service, 'revalidateAll').mockResolvedValue(undefined);

    const started = Date.now();
    expect(
      (
        await s.platform.agent
          .patch(memberPath)
          .set(browser)
          .send({ roles: ['OWNER'] })
      ).status,
    ).toBe(200);
    await eventually(() => socket.disconnects.length === 1, 3000, 'role revoked disconnect');
    expect(Date.now() - started).toBeLessThan(3000);
    expect(socket.ended).toEqual([{ code: 'FORBIDDEN' }]);
    // The owner may come back, with the owner's rights only.
    expect(
      (
        await connect(t, REALTIME.staffNamespace, {
          cookie: owner.cookie,
          venueId: s.venue.venueId,
        })
      ).ok,
    ).toBe(true);
  });

  it('rotating or revoking a table’s code, or switching the table off, ends its guests’ sockets', async () => {
    const s = await scene();
    const otherTable = await createTable(s.platform.agent, s.venue.venueId);
    const guest = await guestLogin(t, s.table.token);
    const elsewhere = await guestLogin(t, otherTable.token);
    const socket = recorder(await connected(t, REALTIME.guestNamespace, { cookie: guest.cookie }));
    const otherSocket = recorder(
      await connected(t, REALTIME.guestNamespace, { cookie: elsewhere.cookie }),
    );
    const qr = `${API}/venues/${s.venue.venueId}/tables/${s.table.id}/qr`;
    const etag = (await s.platform.agent.get(qr)).headers.etag!;
    const rotated = await s.platform.agent
      .post(`${qr}/rotate`)
      .set(browser)
      .set('If-Match', etag)
      .send({});
    expect(rotated.status).toBe(201);
    await eventually(() => socket.disconnects.length === 1, 3000, 'guest disconnect');
    expect(socket.ended).toEqual([{ code: 'SESSION_EXPIRED' }]);
    // The rotated-out session cannot come back.
    expect(await connect(t, REALTIME.guestNamespace, { cookie: guest.cookie })).toMatchObject({
      ok: false,
      code: 'SESSION_EXPIRED',
    });
    await settle();
    expect(otherSocket.disconnects).toEqual([]);

    const tablePath = `${API}/venues/${s.venue.venueId}/tables/${otherTable.id}`;
    const tableEtag = (await s.platform.agent.get(tablePath)).headers.etag!;
    expect(
      (
        await s.platform.agent
          .patch(tablePath)
          .set(browser)
          .set('If-Match', tableEtag)
          .send({ active: false })
      ).status,
    ).toBe(200);
    await eventually(() => otherSocket.disconnects.length === 1, 3000, 'table off disconnect');
  });

  it('the periodic re-check ends what changed without the API (expiry, database changes)', async () => {
    const s = await scene();
    const colleague = await staffLogin(t, s.venue.secondWaiter.email);
    const waiter = await staffSocket(s, s.waiter);
    const colleagueSocket = await staffSocket(s, colleague);
    const owner = await staffSocket(s, s.owner);
    const guest = await guestLogin(t, s.table.token);
    const guestSocket = recorder(
      await connected(t, REALTIME.guestNamespace, { cookie: guest.cookie }),
    );

    // The app's own timer re-checks every socket every 30 s, and it may end
    // the waiter inside the window below: rightly, but then the window no
    // longer shows that a database change alone ends nothing (the
    // intermittent failure of 2026-12-06: 3 in 200 runs under load, each time
    // the timer's pass; never a second disconnect). So: let a running pass
    // finish, then hold the timer's passes until this test asks for one.
    const service = realtimeOf(t);
    await service.revalidateAll();
    const timer = vi.spyOn(service, 'revalidateAll').mockResolvedValue(undefined);

    // Changed directly in the database: no API call ends anything.
    await t.db.owner.query(`UPDATE venue_members SET status = 'DISABLED' WHERE id = $1`, [
      s.venue.waiterMemberId,
    ]);
    await t.db.owner.query(`UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1`, [
      s.venue.secondWaiter.id,
    ]);
    await t.db.owner.query(`UPDATE guest_sessions SET status = 'REVOKED' WHERE venue_id = $1`, [
      s.venue.venueId,
    ]);
    await settle();
    expect(waiter.disconnects).toEqual([]);
    expect(colleagueSocket.disconnects).toEqual([]);
    expect(guestSocket.disconnects).toEqual([]);
    timer.mockRestore();

    // Resolves after a full pass that started after this call, even when the
    // timer's pass is running right now (the cause of the old intermittent
    // failure). The server has then ended the three; what is left is the
    // network delivering it, so wait for that state, not for a fixed time.
    await service.revalidateAll();
    await eventually(
      () =>
        waiter.disconnects.length === 1 &&
        colleagueSocket.disconnects.length === 1 &&
        guestSocket.disconnects.length === 1,
      15_000,
      're-check disconnects',
    );
    expect(waiter.ended).toEqual([{ code: 'NOT_FOUND' }]);
    expect(colleagueSocket.ended).toEqual([{ code: 'UNAUTHENTICATED' }]);
    expect(guestSocket.ended).toEqual([{ code: 'SESSION_EXPIRED' }]);
    await settle();
    expect(owner.disconnects).toEqual([]);
  });

  it('a re-check asked for while one is running is never lost: it waits, then one more pass runs for all who asked', async () => {
    const service = realtimeOf(t);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const passes: string[] = [];
    const original = (service as unknown as { revalidatePass: () => Promise<void> }).revalidatePass;
    const spy = vi
      .spyOn(service as unknown as { revalidatePass: () => Promise<void> }, 'revalidatePass')
      .mockImplementation(async function (this: unknown) {
        passes.push(`start ${String(passes.length)}`);
        if (passes.length === 1) await gate; // the first pass is "running"
        await original.call(this);
        passes.push('end');
      });
    try {
      const timers = service.revalidateAll(); // as the interval would
      const asked = service.revalidateAll(); // a change was just committed
      const alsoAsked = service.revalidateAll();
      let done = false;
      void asked.then(() => {
        done = true;
      });
      await settle(50);
      // While the first pass runs, the callers are not told "done".
      expect(done).toBe(false);
      expect(passes).toEqual(['start 0']);
      release();
      await Promise.all([timers, asked, alsoAsked]);
      // Exactly one more pass, after the first, shared by both callers.
      expect(passes).toEqual(['start 0', 'end', 'start 2', 'end']);
      expect(done).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('the re-check is not activity: it never extends an idle staff session', async () => {
    const s = await scene();
    const owner = await staffSocket(s, s.owner);
    const before = await t.db.owner.query<{ last_seen_at: Date; expires_at: Date }>(
      'SELECT last_seen_at, expires_at FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL',
      [s.venue.owner.id],
    );
    t.clock.advanceMinutes(10);
    await realtimeOf(t).revalidateAll();
    await settle();
    expect(owner.disconnects).toEqual([]);
    const after = await t.db.owner.query<{ last_seen_at: Date; expires_at: Date }>(
      'SELECT last_seen_at, expires_at FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL',
      [s.venue.owner.id],
    );
    expect(after.rows).toEqual(before.rows);
  });

  it('the re-check ends a session that timed out and a venue that was suspended', async () => {
    const s = await scene();
    const owner = await staffSocket(s, s.owner);
    await t.db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [
      s.venue.venueId,
    ]);
    await realtimeOf(t).revalidateAll();
    await eventually(() => owner.disconnects.length === 1, 3000, 'suspended disconnect');
    expect(owner.ended).toEqual([{ code: 'FORBIDDEN' }]);
  });
});

describe('connection rate limit', () => {
  // In hooks, not in the tests: starting and closing an app takes up to 25 s when
  // the whole suite runs, and this used to do it twice inside one test's 30 s.
  let limited: TestApp;
  let down: TestApp;

  beforeAll(async () => {
    limited = await createTestApp({
      database: 'realtime_rate',
      rateLimits: { realtimeConnectPerIp: { limit: 2, windowSeconds: 60 } },
    });
    const failing: RateLimiter = {
      hit: () => Promise.reject(new Error('redis down')),
    };
    down = await createTestApp({ database: 'realtime_down', rateLimiter: failing });
  });

  afterAll(async () => {
    closeAllSockets();
    await limited.close();
    await down.close();
  });

  it('is per client address', async () => {
    const venue = await createVenue(limited, 'Rate');
    const owner = await staffLogin(limited, venue.owner.email);
    const options = { cookie: owner.cookie, venueId: venue.venueId };
    expect((await connect(limited, REALTIME.staffNamespace, options)).ok).toBe(true);
    expect((await connect(limited, REALTIME.staffNamespace, options)).ok).toBe(true);
    expect(await connect(limited, REALTIME.staffNamespace, options)).toMatchObject({
      ok: false,
      code: 'RATE_LIMITED',
    });
  });

  it('staff sockets fail open and guest sockets fail closed when the limiter is down', async () => {
    const venue = await createVenue(down, 'Down');
    const owner = await staffLogin(down, venue.owner.email);
    expect(
      (
        await connect(down, REALTIME.staffNamespace, {
          cookie: owner.cookie,
          venueId: venue.venueId,
        })
      ).ok,
    ).toBe(true);
    // Guest sockets: refused before the cookie is even looked at.
    expect(
      await connect(down, REALTIME.guestNamespace, { cookie: `tf_guest=${'B'.repeat(43)}` }),
    ).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
  });
});
