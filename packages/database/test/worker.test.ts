import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES } from '../src/errors.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inContext,
  insertOrder,
  randomTokenHash,
  sqlStateOfRejection,
} from '../src/testing/index.ts';

/**
 * The worker role (`tableflow_worker`) and the worker_* functions of the
 * realtime_worker migration. Everything the worker does runs through `db.worker`,
 * the REAL worker role.
 */

let db: TestDatabase;

const PERMISSION_DENIED = '42501';
const INVALID_PARAMETER = '22023';

beforeAll(async () => {
  db = await createTestDatabase('worker');
});

afterAll(async () => {
  await db.drop();
});

let fixtureCounter = 0;
const venue = async (): Promise<VenueFixture> => {
  fixtureCounter += 1;
  return createVenueFixture(db.owner, `W${String(fixtureCounter)}`);
};

/** An outbox event as the API writes it, with the venue's next seq. */
const appendEvent = async (venueId: string, type = 'order.created'): Promise<number> => {
  const result = await db.owner.query<{ seq: string }>(
    `INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload)
     VALUES ($1, $2, next_venue_event_seq($2), $3, 'order', $4, '{"version":0}')
     RETURNING seq`,
    [uuidv7(), venueId, type, uuidv7()],
  );
  return Number(result.rows[0]?.seq);
};

/** Claims and publishes everything that is pending, as the relay does. */
const drain = async (): Promise<void> => {
  for (;;) {
    const client = await db.worker.connect();
    try {
      await client.query('BEGIN');
      const claimed = await client.query<{ id: string }>(
        'SELECT id FROM worker_outbox_claim(1000, 1000)',
      );
      await client.query('SELECT worker_outbox_mark_published($1::uuid[])', [
        claimed.rows.map((row) => row.id),
      ]);
      await client.query('COMMIT');
      if (claimed.rows.length === 0) return;
    } finally {
      client.release();
    }
  }
};

describe('the worker role itself', () => {
  it('holds no privilege on any table, view or sequence, and may create nothing', async () => {
    const tables = await db.owner.query<{ name: string; privilege: string }>(
      `SELECT c.relname AS name, p.privilege
         FROM pg_class AS c
         JOIN pg_namespace AS n ON n.oid = c.relnamespace AND n.nspname = 'public'
         CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p(privilege)
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND has_table_privilege('tableflow_worker', c.oid, p.privilege)`,
    );
    expect(tables.rows).toEqual([]);
    const sequences = await db.owner.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class AS c
         JOIN pg_namespace AS n ON n.oid = c.relnamespace AND n.nspname = 'public'
        WHERE CASE WHEN c.relkind = 'S' THEN has_sequence_privilege('tableflow_worker', c.oid, 'USAGE') ELSE false END`,
    );
    expect(sequences.rows).toEqual([]);
    const schema = await db.owner.query<{ create: boolean }>(
      `SELECT has_schema_privilege('tableflow_worker', 'public', 'CREATE') AS create`,
    );
    expect(schema.rows[0]?.create).toBe(false);
  });

  it('is not a superuser, cannot bypass RLS, owns nothing, inherits nothing', async () => {
    const result = await db.owner.query(
      `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit, rolcanlogin
         FROM pg_roles WHERE rolname = 'tableflow_worker'`,
    );
    expect(result.rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolinherit: false,
      rolcanlogin: true,
    });
    const owned = await db.owner.query(
      `SELECT c.relname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
        WHERE r.rolname = 'tableflow_worker'`,
    );
    expect(owned.rows).toEqual([]);
    const memberships = await db.owner.query(
      `SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
        WHERE r.rolname = 'tableflow_worker'`,
    );
    expect(memberships.rows).toEqual([]);
  });

  it('has no privilege on any table', async () => {
    const result = await db.owner.query<{ table_name: string }>(
      `SELECT c.relname AS table_name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND (has_table_privilege('tableflow_worker', c.oid, 'SELECT')
            OR has_table_privilege('tableflow_worker', c.oid, 'INSERT')
            OR has_table_privilege('tableflow_worker', c.oid, 'UPDATE')
            OR has_table_privilege('tableflow_worker', c.oid, 'DELETE')
            OR has_table_privilege('tableflow_worker', c.oid, 'TRUNCATE')
            OR has_table_privilege('tableflow_worker', c.oid, 'REFERENCES')
            OR has_table_privilege('tableflow_worker', c.oid, 'TRIGGER'))`,
    );
    expect(result.rows).toEqual([]);
  });

  it.each([
    'SELECT * FROM orders',
    'SELECT * FROM outbox_events',
    'SELECT * FROM users',
    'SELECT * FROM user_sessions',
    'DELETE FROM guest_sessions',
    'UPDATE outbox_events SET published_at = now()',
    'INSERT INTO order_escalations (order_id, venue_id, escalated_at) VALUES (gen_random_uuid(), gen_random_uuid(), now())',
    'TRUNCATE audit_logs',
    'CREATE TABLE public.worker_probe (id int)',
    "SELECT * FROM resolve_qr_token('x')",
    "SELECT * FROM auth_find_user_by_email('a@b.c')",
    'SELECT next_venue_event_seq(gen_random_uuid())',
    'SELECT tf_uuidv7()',
  ])('cannot: %s', async (statement) => {
    expect(await sqlStateOfRejection(db.worker.query(statement))).toBe(PERMISSION_DENIED);
  });

  it('the API role cannot call the worker functions', async () => {
    for (const statement of [
      'SELECT * FROM worker_outbox_claim(10, 10)',
      "SELECT worker_outbox_mark_published('{}'::uuid[])",
      'SELECT * FROM worker_escalate_unacknowledged_orders(10)',
      'SELECT * FROM worker_cleanup_guest_sessions(30, 10)',
      'SELECT worker_cleanup_idempotency_keys(10)',
      'SELECT worker_cleanup_outbox(24, 10)',
      'SELECT * FROM worker_outbox_backlog()',
      'SELECT * FROM cleanup_expired_auth()',
    ]) {
      expect(await sqlStateOfRejection(db.app.query(statement)), statement).toBe(PERMISSION_DENIED);
    }
  });

  it.each([
    'SELECT * FROM worker_outbox_claim(0, 10)',
    'SELECT * FROM worker_outbox_claim(10, 1001)',
    'SELECT * FROM worker_outbox_claim(NULL, 10)',
    'SELECT worker_outbox_mark_published(NULL)',
    'SELECT * FROM worker_escalate_unacknowledged_orders(NULL)',
    'SELECT * FROM worker_escalate_unacknowledged_orders(0)',
    'SELECT * FROM worker_cleanup_guest_sessions(0, 10)',
    'SELECT * FROM worker_cleanup_guest_sessions(30, 0)',
    'SELECT worker_cleanup_idempotency_keys(0)',
    'SELECT worker_cleanup_outbox(0, 10)',
  ])('arguments out of range are refused: %s', async (statement) => {
    expect(await sqlStateOfRejection(db.worker.query(statement))).toBe(INVALID_PARAMETER);
  });

  it('no worker function takes a time from the caller: the database clock decides', async () => {
    const result = await db.owner.query<{ name: string; args: string }>(
      `SELECT p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args
         FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname LIKE 'worker\\_%'`,
    );
    expect(result.rows.length).toBeGreaterThanOrEqual(7);
    for (const row of result.rows)
      expect(row.args, row.name).not.toMatch(/timestamp|date|interval/);
    // A caller-supplied "now far in the future" has nowhere to go.
    expect(
      await sqlStateOfRejection(
        db.worker.query("SELECT worker_cleanup_outbox(now() + interval '1000 years', 1, 10)"),
      ),
    ).toBe('42883');
  });
});

describe('tf_uuidv7()', () => {
  it('produces version-7, RFC 4122 variant UUIDs carrying the current time, all different', async () => {
    // The time is compared with the DATABASE's clock, read in the same row: the
    // database may run in a container whose clock is not this process's (WSL2
    // drifts by seconds), so Date.now() here proves nothing about tf_uuidv7().
    const result = await db.owner.query<{ id: string; db_millis: number }>(
      `SELECT tf_uuidv7()::text AS id,
              (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS db_millis
         FROM generate_series(1, 2000)`,
    );
    const ids = result.rows.map((row) => row.id);
    expect(new Set(ids).size).toBe(2000);
    for (const { id, db_millis: dbMillis } of result.rows) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const millis = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16);
      expect(millis).toBeGreaterThanOrEqual(dbMillis - 1000);
      expect(millis).toBeLessThanOrEqual(dbMillis + 1000);
    }
  });
});

describe('outbox relay', () => {
  it('claims unpublished events per venue in seq order, at most N per venue, and marks them', async () => {
    await drain();
    const a = await venue();
    const b = await venue();
    for (let n = 0; n < 5; n += 1) await appendEvent(a.venueId);
    for (let n = 0; n < 2; n += 1) await appendEvent(b.venueId);

    const client = await db.worker.connect();
    try {
      await client.query('BEGIN');
      const claimed = await client.query<{ id: string; venue_id: string; seq: string }>(
        'SELECT id, venue_id, seq FROM worker_outbox_claim(100, 3)',
      );
      const byVenue = (venueId: string) =>
        claimed.rows.filter((row) => row.venue_id === venueId).map((row) => Number(row.seq));
      expect(byVenue(a.venueId)).toEqual([1, 2, 3]);
      expect(byVenue(b.venueId)).toEqual([1, 2]);
      const marked = await client.query<{ n: number }>(
        'SELECT worker_outbox_mark_published($1::uuid[]) AS n',
        [claimed.rows.map((row) => row.id)],
      );
      expect(marked.rows[0]?.n).toBe(5);
      // Marking again marks nothing.
      const again = await client.query<{ n: number }>(
        'SELECT worker_outbox_mark_published($1::uuid[]) AS n',
        [claimed.rows.map((row) => row.id)],
      );
      expect(again.rows[0]?.n).toBe(0);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const next = await db.worker.query<{ venue_id: string; seq: string }>(
      'SELECT venue_id, seq FROM worker_outbox_claim(100, 100)',
    );
    expect(next.rows.map((row) => [row.venue_id, Number(row.seq)])).toEqual([
      [a.venueId, 4],
      [a.venueId, 5],
    ]);
  });

  it('is fair: in a backlog every venue gets its turn, whatever its id', async () => {
    await drain();
    const venues = [];
    for (let n = 0; n < 6; n += 1) venues.push(await venue());
    for (const f of venues) for (let n = 0; n < 60; n += 1) await appendEvent(f.venueId);
    const claimed = await db.worker.query<{ venue_id: string; seq: string }>(
      'SELECT venue_id, seq FROM worker_outbox_claim(200, 50)',
    );
    expect(claimed.rows).toHaveLength(200);
    for (const f of venues) {
      const seqs = claimed.rows
        .filter((row) => row.venue_id === f.venueId)
        .map((row) => Number(row.seq))
        .sort((x, y) => x - y);
      // 200 / 6 venues: 33 or 34 each, always the venue's oldest events.
      expect(seqs.length).toBeGreaterThanOrEqual(33);
      expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    }
    await drain();
  });

  it('respects the overall limit', async () => {
    await drain();
    const a = await venue();
    for (let n = 0; n < 4; n += 1) await appendEvent(a.venueId);
    const claimed = await db.worker.query('SELECT * FROM worker_outbox_claim(2, 100)');
    expect(claimed.rows).toHaveLength(2);
  });

  it('only one relay at a time: a second claim gets nothing while the first transaction is open', async () => {
    await drain();
    const a = await venue();
    await appendEvent(a.venueId);
    const first = await db.worker.connect();
    const second = await db.worker.connect();
    try {
      await first.query('BEGIN');
      expect((await first.query('SELECT * FROM worker_outbox_claim(10, 10)')).rows).toHaveLength(1);
      await second.query('BEGIN');
      expect((await second.query('SELECT * FROM worker_outbox_claim(10, 10)')).rows).toEqual([]);
      await second.query('COMMIT');
      // A failed publish: the first relay rolls back, the events stay pending.
      await first.query('ROLLBACK');
      await second.query('BEGIN');
      expect((await second.query('SELECT * FROM worker_outbox_claim(10, 10)')).rows).toHaveLength(
        1,
      );
      await second.query('ROLLBACK');
    } finally {
      first.release();
      second.release();
    }
  });

  it('reports its backlog: count and age of the oldest pending event', async () => {
    await drain();
    expect((await db.worker.query('SELECT * FROM worker_outbox_backlog()')).rows[0]).toEqual({
      unpublished: '0',
      oldest_age_seconds: 0,
    });
    const a = await venue();
    await appendEvent(a.venueId);
    await appendEvent(a.venueId);
    await db.owner.query(
      "UPDATE outbox_events SET created_at = created_at - interval '90 seconds' WHERE venue_id = $1",
      [a.venueId],
    );
    const backlog = await db.worker.query<{ unpublished: string; oldest_age_seconds: number }>(
      'SELECT * FROM worker_outbox_backlog()',
    );
    expect(backlog.rows[0]?.unpublished).toBe('2');
    expect(backlog.rows[0]?.oldest_age_seconds).toBeGreaterThanOrEqual(89);
    await drain();
  });
});

describe('escalation of unacknowledged orders', () => {
  const escalate = (limit = 100) =>
    db.worker
      .query<{ order_id: string; venue_id: string; seq: string }>(
        'SELECT * FROM worker_escalate_unacknowledged_orders($1)',
        [limit],
      )
      .then((result) => result.rows);

  it('escalates exactly the open, unacknowledged orders older than the venue alert, once, with an event', async () => {
    await drain();
    const a = await venue();
    await db.owner.query('UPDATE venues SET unacknowledged_alert_seconds = 60 WHERE id = $1', [
      a.venueId,
    ]);
    const pending = await insertOrder(db.owner, a, { ageSeconds: 61 });
    const autoConfirmed = await insertOrder(db.owner, a, { ageSeconds: 61 });
    await db.owner.query(`UPDATE orders SET status = 'CONFIRMED', version = 1 WHERE id = $1`, [
      autoConfirmed.orderId,
    ]);
    const acknowledged = await insertOrder(db.owner, a, { ageSeconds: 61 });
    await db.owner.query(
      `UPDATE orders SET status = 'CONFIRMED', version = 1, acknowledged_at = now(),
              acknowledged_by_user_id = $2 WHERE id = $1`,
      [acknowledged.orderId, a.waiterUserId],
    );
    const cancelled = await insertOrder(db.owner, a, { ageSeconds: 61 });
    const recent = await insertOrder(db.owner, a, { ageSeconds: 30 });
    await db.owner.query(
      `UPDATE orders SET status = 'CANCELLED', version = 1, cancel_reason_code = 'ASK_STAFF' WHERE id = $1`,
      [cancelled.orderId],
    );
    const seqBefore = Number(
      (
        await db.owner.query<{ last_seq: string }>(
          'SELECT last_seq FROM venue_event_counters WHERE venue_id = $1',
          [a.venueId],
        )
      ).rows[0]?.last_seq ?? 0,
    );

    // Due: the two open, unacknowledged orders older than 60 s (not the 30 s one).
    const due = (await escalate()).filter((row) => row.venue_id === a.venueId);
    expect(due.map((row) => row.order_id).sort()).toEqual(
      [pending.orderId, autoConfirmed.orderId].sort(),
    );
    expect(due.map((row) => row.order_id)).not.toContain(recent.orderId);
    expect(due.map((row) => Number(row.seq)).sort()).toEqual([seqBefore + 1, seqBefore + 2]);

    // Once.
    expect((await escalate()).filter((row) => row.venue_id === a.venueId)).toEqual([]);

    const events = await db.owner.query<{
      type: string;
      aggregate_type: string;
      aggregate_id: string;
      payload: unknown;
      published_at: Date | null;
    }>(
      `SELECT type, aggregate_type, aggregate_id, payload, published_at FROM outbox_events
        WHERE venue_id = $1 AND type = 'order.escalated' ORDER BY seq`,
      [a.venueId],
    );
    expect(events.rows).toHaveLength(2);
    expect(events.rows.find((row) => row.aggregate_id === pending.orderId)).toMatchObject({
      aggregate_type: 'order',
      payload: { version: 0, status: 'PENDING' },
      published_at: null,
    });
    expect(events.rows.find((row) => row.aggregate_id === autoConfirmed.orderId)).toMatchObject({
      payload: { version: 1, status: 'CONFIRMED' },
    });
    // The orders themselves are untouched.
    const orders = await db.owner.query<{ version: number }>(
      'SELECT version FROM orders WHERE id = ANY($1::uuid[]) ORDER BY id',
      [[pending.orderId, autoConfirmed.orderId]],
    );
    expect(orders.rows.map((row) => row.version).sort()).toEqual([0, 1]);
  });

  it('uses each venue its own alert time, and skips venues that are not active', async () => {
    const quick = await venue();
    const slow = await venue();
    const suspended = await venue();
    await db.owner.query('UPDATE venues SET unacknowledged_alert_seconds = 10 WHERE id = $1', [
      quick.venueId,
    ]);
    await db.owner.query('UPDATE venues SET unacknowledged_alert_seconds = 600 WHERE id = $1', [
      slow.venueId,
    ]);
    await db.owner.query(
      `UPDATE venues SET unacknowledged_alert_seconds = 10, status = 'SUSPENDED' WHERE id = $1`,
      [suspended.venueId],
    );
    for (const f of [quick, slow, suspended]) await insertOrder(db.owner, f, { ageSeconds: 30 });
    const venues = new Set((await escalate()).map((row) => row.venue_id));
    expect(venues.has(quick.venueId)).toBe(true);
    expect(venues.has(slow.venueId)).toBe(false);
    expect(venues.has(suspended.venueId)).toBe(false);
  });

  it('two workers at once escalate every order exactly once', async () => {
    const a = await venue();
    await db.owner.query('UPDATE venues SET unacknowledged_alert_seconds = 10 WHERE id = $1', [
      a.venueId,
    ]);
    for (let n = 0; n < 20; n += 1) await insertOrder(db.owner, a, { ageSeconds: 60 });
    const runs = await Promise.all([escalate(), escalate(), escalate(), escalate()]);
    const mine = runs.flat().filter((row) => row.venue_id === a.venueId);
    expect(mine).toHaveLength(20);
    expect(new Set(mine.map((row) => row.order_id)).size).toBe(20);
    expect(new Set(mine.map((row) => row.seq)).size).toBe(20);
  });

  it('escalations are visible to the API only inside their venue, and nobody can change them', async () => {
    const a = await venue();
    const b = await venue();
    await db.owner.query(
      'UPDATE venues SET unacknowledged_alert_seconds = 10 WHERE id = ANY($1::uuid[])',
      [[a.venueId, b.venueId]],
    );
    const orderA = await insertOrder(db.owner, a, { ageSeconds: 60 });
    const orderB = await insertOrder(db.owner, b, { ageSeconds: 60 });
    await escalate();
    const seen = await inContext(db.app, { venueId: a.venueId }, (client) =>
      client.query<{ order_id: string }>('SELECT order_id FROM order_escalations'),
    );
    expect(seen.rows.map((row) => row.order_id)).toEqual([orderA.orderId]);
    expect(
      await sqlStateOfRejection(
        inContext(db.app, { venueId: a.venueId }, (client) =>
          client.query(
            `INSERT INTO order_escalations (order_id, venue_id, escalated_at) VALUES ($1, $2, now())`,
            [orderB.orderId, a.venueId],
          ),
        ),
      ),
    ).toBe(PERMISSION_DENIED);
    // Append-only even for the owner.
    expect(
      await sqlStateOfRejection(
        db.owner.query('UPDATE order_escalations SET escalated_at = now() WHERE order_id = $1', [
          orderA.orderId,
        ]),
      ),
    ).toBe(DB_ERROR_CODES.APPEND_ONLY);
    expect(
      await sqlStateOfRejection(
        db.owner.query('DELETE FROM order_escalations WHERE order_id = $1', [orderA.orderId]),
      ),
    ).toBe(DB_ERROR_CODES.APPEND_ONLY);
    // Cross-tenant reference is impossible in the database itself.
    expect(
      await sqlStateOfRejection(
        db.owner.query(
          `INSERT INTO order_escalations (order_id, venue_id, escalated_at) VALUES ($1, $2, now())`,
          [uuidv7(), a.venueId],
        ),
      ),
    ).toBe('23503');
  });
});

describe('retention', () => {
  const insertSession = async (
    f: VenueFixture,
    expiresDaysAgo: number,
    ipHash: string | null = randomTokenHash(),
  ): Promise<string> => {
    const id = uuidv7();
    await db.owner.query(
      `INSERT INTO guest_sessions (id, venue_id, table_id, qr_code_id, token_hash, expires_at, ip_hash, created_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, now() - make_interval(days => $6), $7,
               now() - make_interval(days => $6 + 1), now() - make_interval(days => $6 + 1))`,
      [id, f.venueId, f.tableId, f.qrCodeId, randomTokenHash(), expiresDaysAgo, ipHash],
    );
    return id;
  };

  it('guest sessions: old unreferenced ones are deleted, old ones with orders lose their IP hash, recent ones stay', async () => {
    const f = await venue();
    const oldUnused = await insertSession(f, 40);
    const oldWithOrder = await insertSession(f, 40);
    await insertOrder(db.owner, f, { guestSessionId: oldWithOrder });
    const recent = await insertSession(f, 5);

    const result = await db.worker.query<{ deleted: string; anonymised: string }>(
      'SELECT * FROM worker_cleanup_guest_sessions(30, 1000)',
    );
    expect(Number(result.rows[0]?.deleted)).toBeGreaterThanOrEqual(1);
    expect(Number(result.rows[0]?.anonymised)).toBeGreaterThanOrEqual(1);

    const rows = await db.owner.query<{ id: string; ip_hash: string | null }>(
      'SELECT id, ip_hash FROM guest_sessions WHERE id = ANY($1::uuid[])',
      [[oldUnused, oldWithOrder, recent]],
    );
    const byId = new Map(rows.rows.map((row) => [row.id, row.ip_hash]));
    expect(byId.has(oldUnused)).toBe(false);
    expect(byId.get(oldWithOrder)).toBeNull();
    expect(byId.get(recent)).not.toBeNull();

    // Running again changes nothing more for these rows.
    await db.worker.query('SELECT * FROM worker_cleanup_guest_sessions(30, 1000)');
    const again = await db.owner.query(
      'SELECT id FROM guest_sessions WHERE id = ANY($1::uuid[]) ORDER BY id',
      [[oldWithOrder, recent]],
    );
    expect(again.rows).toHaveLength(2);
  });

  it('guest sessions: works in batches', async () => {
    const f = await venue();
    for (let n = 0; n < 5; n += 1) await insertSession(f, 400);
    const first = await db.worker.query<{ deleted: string }>(
      'SELECT * FROM worker_cleanup_guest_sessions(365, 2)',
    );
    expect(first.rows[0]?.deleted).toBe('2');
  });

  it('idempotency keys: only expired ones are deleted', async () => {
    const f = await venue();
    const key = async (expiresInHours: number) => {
      const id = uuidv7();
      await db.owner.query(
        `INSERT INTO idempotency_keys (id, venue_id, scope, key, request_hash, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() - interval '2 days', now() + make_interval(hours => $6))`,
        [id, f.venueId, `guest_order:${uuidv7()}`, uuidv7(), randomTokenHash(), expiresInHours],
      );
      return id;
    };
    const expired = await key(-1);
    const live = await key(1);
    await db.worker.query('SELECT worker_cleanup_idempotency_keys(100000)');
    const left = await db.owner.query<{ id: string }>(
      'SELECT id FROM idempotency_keys WHERE id = ANY($1::uuid[])',
      [[expired, live]],
    );
    expect(left.rows.map((row) => row.id)).toEqual([live]);
  });

  it("outbox: a purge in small batches never leaves a hole in a venue's history", async () => {
    await drain();
    const venues = [await venue(), await venue(), await venue()];
    for (const f of venues) for (let n = 0; n < 5; n += 1) await appendEvent(f.venueId);
    await drain();
    const ids = venues.map((f) => f.venueId);
    await db.owner.query(
      `UPDATE outbox_events SET published_at = published_at - interval '2 hours'
        WHERE venue_id = ANY($1::uuid[])`,
      [ids],
    );
    await db.worker.query('SELECT worker_cleanup_outbox(1, 7)');
    const left = await db.owner.query<{ venue_id: string; seq: string }>(
      'SELECT venue_id, seq FROM outbox_events WHERE venue_id = ANY($1::uuid[]) ORDER BY venue_id, seq',
      [ids],
    );
    expect(left.rows).toHaveLength(15 - 7);
    for (const id of ids) {
      const seqs = left.rows.filter((row) => row.venue_id === id).map((row) => Number(row.seq));
      // What is left of each venue is a contiguous run ending at its latest event.
      if (seqs.length > 0)
        expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => 6 - seqs.length + i));
    }
  });

  it('outbox: only published events older than the window are deleted; pending ones never', async () => {
    await drain();
    const f = await venue();
    await appendEvent(f.venueId);
    await drain();
    await appendEvent(f.venueId); // stays pending
    // Nothing is old enough yet.
    await db.worker.query('SELECT worker_cleanup_outbox(24, 100000)');
    expect(
      (await db.owner.query('SELECT 1 FROM outbox_events WHERE venue_id = $1', [f.venueId]))
        .rowCount,
    ).toBe(2);
    // Published a day and a bit ago.
    await db.owner.query(
      `UPDATE outbox_events SET published_at = published_at - interval '25 hours',
                                created_at = created_at - interval '25 hours'
        WHERE venue_id = $1 AND published_at IS NOT NULL`,
      [f.venueId],
    );
    await db.worker.query('SELECT worker_cleanup_outbox(24, 100000)');
    const left = await db.owner.query<{ seq: string; published_at: Date | null }>(
      'SELECT seq, published_at FROM outbox_events WHERE venue_id = $1',
      [f.venueId],
    );
    expect(left.rows).toEqual([{ seq: '2', published_at: null }]);
  });
});
