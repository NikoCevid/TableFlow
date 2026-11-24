import { uuidv7 } from '@tableflow/shared';
import { ORDER_STATUSES, type OrderStatus } from '@tableflow/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type Queryable,
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inContext,
  inRolledBackContext,
  insertOrder,
  sqlStateOfRejection,
  transitionOrder,
} from '../src/testing/index.ts';

/**
 * A-201 part 4: a note is erasable, never editable. The only change ever
 * allowed to a note (the order's own and a line's) is its removal, once, by
 * the redaction functions; the runtime role cannot touch the text at all.
 */

let db: TestDatabase;
let a: VenueFixture;
let b: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('order_notes');
  a = await createVenueFixture(db.owner, 'A');
  b = await createVenueFixture(db.owner, 'B');
});

afterAll(async () => {
  await db.drop();
});

const PERMISSION_DENIED = '42501';

const rejected = (sql: string, params: unknown[] = []) =>
  sqlStateOfRejection(db.owner.query(sql, params));

/** A statement as the runtime role in venue A's context, always rolled back. */
const asAppInA = (sql: string, params: unknown[] = []) =>
  sqlStateOfRejection(
    inRolledBackContext(db.app, { venueId: a.venueId, userId: a.ownerUserId }, (client) =>
      client.query(sql, params),
    ),
  );

async function insertLineNote(
  client: Queryable,
  venueId: string,
  itemId: string,
  note: string,
): Promise<string> {
  const id = uuidv7();
  await client.query(
    `INSERT INTO order_item_notes (id, venue_id, order_item_id, note) VALUES ($1, $2, $3, $4)`,
    [id, venueId, itemId, note],
  );
  return id;
}

const PATH_TO: Record<OrderStatus, OrderStatus[]> = {
  PENDING: [],
  CONFIRMED: ['CONFIRMED'],
  IN_PREPARATION: ['CONFIRMED', 'IN_PREPARATION'],
  READY: ['CONFIRMED', 'IN_PREPARATION', 'READY'],
  DELIVERED: ['CONFIRMED', 'IN_PREPARATION', 'READY', 'DELIVERED'],
  CANCELLED: ['CANCELLED'],
};

/** An order of `fixture` with its own note and a line note, moved to `status`. */
async function notedOrder(
  fixture: VenueFixture,
  status: OrderStatus = 'PENDING',
  options: { ageSeconds?: number; marker?: string } = {},
) {
  const marker = options.marker ?? `marker-${uuidv7()}`;
  const order = await insertOrder(db.owner, fixture, {
    guestNote: `Alergija ${marker}`,
    ageSeconds: options.ageSeconds ?? 0,
  });
  const noteId = await insertLineNote(db.owner, fixture.venueId, order.itemId, `Bez ${marker}`);
  let current: OrderStatus = 'PENDING';
  let version = 0;
  for (const next of PATH_TO[status]) {
    expect(await transitionOrder(db.owner, order.orderId, current, next, version)).toBe(1);
    current = next;
    version += 1;
  }
  return { ...order, noteId, marker, version };
}

async function orderRow(orderId: string) {
  const result = await db.owner.query<{
    guest_note: string | null;
    notes_redacted_at: Date | null;
    notes_redaction_reason: string | null;
    version: number;
    status: string;
    updated_at: Date;
  }>(
    `SELECT guest_note, notes_redacted_at, notes_redaction_reason, version, status, updated_at
       FROM orders WHERE id = $1`,
    [orderId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('no such order');
  return row;
}

async function noteRow(noteId: string) {
  const result = await db.owner.query<{
    note: string | null;
    redacted_at: Date | null;
    redaction_reason: string | null;
    created_at: Date;
  }>(`SELECT note, redacted_at, redaction_reason, created_at FROM order_item_notes WHERE id = $1`, [
    noteId,
  ]);
  const row = result.rows[0];
  if (row === undefined) throw new Error('no such note');
  return row;
}

/** Every text, varchar, char and jsonb value of every table that contains `marker`. */
async function whereIs(marker: string): Promise<string[]> {
  const columns = await db.owner.query<{ table_name: string; column_name: string }>(
    `SELECT c.table_name, c.column_name
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND c.data_type IN ('text', 'character varying', 'character', 'jsonb', 'json')
      ORDER BY 1, 2`,
  );
  const found: string[] = [];
  for (const { table_name: table, column_name: column } of columns.rows) {
    const hit = await db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM "${table}" WHERE "${column}"::text LIKE '%' || $1 || '%'`,
      [marker],
    );
    if (Number(hit.rows[0]?.n ?? 0) > 0) found.push(`${table}.${column}`);
  }
  return found;
}

describe('order_item_notes: a note or the record of its removal', () => {
  it('is dated like its order, whatever the writer sent', async () => {
    const order = await insertOrder(db.owner, a, { ageSeconds: 3600 });
    const id = uuidv7();
    await db.owner.query(
      `INSERT INTO order_item_notes (id, venue_id, order_item_id, note, created_at)
       VALUES ($1, $2, $3, 'Bez leda', now() + interval '1 day')`,
      [id, a.venueId, order.itemId],
    );
    const created = await db.owner.query<{ same: boolean }>(
      `SELECT n.created_at = o.created_at AS same
         FROM order_item_notes n, orders o WHERE n.id = $1 AND o.id = $2`,
      [id, order.orderId],
    );
    expect(created.rows[0]?.same).toBe(true);
  });

  it('is never born redacted, empty, too long, or twice for one line', async () => {
    const order = await insertOrder(db.owner, a);
    expect(
      await rejected(
        `INSERT INTO order_item_notes (id, venue_id, order_item_id, note, redacted_at, redaction_reason)
         VALUES ($1, $2, $3, NULL, now(), 'RETENTION')`,
        [uuidv7(), a.venueId, order.itemId],
      ),
    ).toBe(E.INVALID_INITIAL_ORDER);
    expect(
      await rejected(
        `INSERT INTO order_item_notes (id, venue_id, order_item_id, note) VALUES ($1, $2, $3, '')`,
        [uuidv7(), a.venueId, order.itemId],
      ),
    ).toBe(E.CHECK_VIOLATION);
    expect(
      await rejected(
        `INSERT INTO order_item_notes (id, venue_id, order_item_id, note) VALUES ($1, $2, $3, $4)`,
        [uuidv7(), a.venueId, order.itemId, 'x'.repeat(281)],
      ),
    ).toBe(E.CHECK_VIOLATION);
    await insertLineNote(db.owner, a.venueId, order.itemId, 'Prva');
    expect(
      await rejected(
        `INSERT INTO order_item_notes (id, venue_id, order_item_id, note) VALUES ($1, $2, $3, 'Druga')`,
        [uuidv7(), a.venueId, order.itemId],
      ),
    ).toBe(E.UNIQUE_VIOLATION);
  });

  it('cannot point at a line of another venue', async () => {
    const order = await insertOrder(db.owner, b);
    expect(
      await rejected(
        `INSERT INTO order_item_notes (id, venue_id, order_item_id, note) VALUES ($1, $2, $3, 'X')`,
        [uuidv7(), a.venueId, order.itemId],
      ),
    ).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  it('has only the two reason codes', async () => {
    const order = await notedOrder(a);
    expect(
      await rejected(
        `UPDATE order_item_notes SET note = NULL, redacted_at = now(), redaction_reason = 'REQUEST' WHERE id = $1`,
        [order.noteId],
      ),
    ).toBe(E.CHECK_VIOLATION);
    expect(
      await rejected(
        `UPDATE order_item_notes SET note = NULL, redacted_at = now(), redaction_reason = 'retention' WHERE id = $1`,
        [order.noteId],
      ),
    ).toBe(E.CHECK_VIOLATION);
  });

  it('even the owner can only redact it, once; never edit, restore or delete it', async () => {
    const order = await notedOrder(a);
    const id = order.noteId;
    const update = (set: string) =>
      rejected(`UPDATE order_item_notes SET ${set} WHERE id = $1`, [id]);
    expect(await update(`note = 'Drugi tekst'`)).toBe(E.IMMUTABLE_COLUMN);
    expect(await update(`note = NULL`)).toBe(E.IMMUTABLE_COLUMN); // no reason
    expect(
      await update(
        `note = NULL, redaction_reason = 'RETENTION', created_at = now() - interval '1 day'`,
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
    expect(
      await update(`note = NULL, redaction_reason = 'RETENTION', order_item_id = '${uuidv7()}'`),
    ).toBe(E.IMMUTABLE_COLUMN);
    expect(await rejected(`DELETE FROM order_item_notes WHERE id = $1`, [id])).toBe(
      E.IMMUTABLE_COLUMN,
    );
    expect(await rejected(`TRUNCATE order_item_notes`)).toBe(E.APPEND_ONLY);

    // The one allowed change; the time is the database's, whatever was sent.
    await db.owner.query(
      `UPDATE order_item_notes
          SET note = NULL, redaction_reason = 'GUEST_REQUEST', redacted_at = '2000-01-01'
        WHERE id = $1`,
      [id],
    );
    const redacted = await noteRow(id);
    expect(redacted.note).toBeNull();
    expect(redacted.redaction_reason).toBe('GUEST_REQUEST');
    expect(Date.now() - (redacted.redacted_at?.getTime() ?? 0)).toBeLessThan(60_000);

    // Afterwards: nothing at all.
    expect(await update(`note = 'Vraćeno'`)).toBe(E.IMMUTABLE_COLUMN);
    expect(await update(`redaction_reason = 'RETENTION'`)).toBe(E.IMMUTABLE_COLUMN);
    expect(await update(`note = NULL, redaction_reason = 'RETENTION'`)).toBe(E.IMMUTABLE_COLUMN);
    expect(await rejected(`DELETE FROM order_item_notes WHERE id = $1`, [id])).toBe(
      E.IMMUTABLE_COLUMN,
    );
  });

  it('cannot be added to an order whose notes were removed', async () => {
    const order = await insertOrder(db.owner, a, { guestNote: 'Nešto' });
    await inContext(db.app, { venueId: a.venueId, userId: a.ownerUserId }, (client) =>
      client.query(`SELECT redact_order_notes($1)`, [order.orderId]),
    );
    expect(
      await rejected(
        `INSERT INTO order_item_notes (id, venue_id, order_item_id, note) VALUES ($1, $2, $3, 'Nova')`,
        [uuidv7(), a.venueId, order.itemId],
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
  });
});

describe('orders: redaction is the one change outside the workflow', () => {
  it.each(ORDER_STATUSES)(
    'a redaction-only update passes on a %s order, without a version step or a new updated_at',
    async (status) => {
      const order = await notedOrder(a, status);
      const before = await orderRow(order.orderId);
      await db.owner.query(
        `UPDATE orders SET guest_note = NULL, notes_redacted_at = '2000-01-01', notes_redaction_reason = 'RETENTION'
          WHERE id = $1`,
        [order.orderId],
      );
      const after = await orderRow(order.orderId);
      expect(after.guest_note).toBeNull();
      expect(after.notes_redaction_reason).toBe('RETENTION');
      // The database's time, not the writer's.
      expect(Date.now() - (after.notes_redacted_at?.getTime() ?? 0)).toBeLessThan(60_000);
      expect(after.version).toBe(before.version);
      expect(after.status).toBe(before.status);
      expect(after.updated_at.getTime()).toBe(before.updated_at.getTime());
    },
  );

  it('an order without a note of its own can be marked (its line notes were removed)', async () => {
    const order = await insertOrder(db.owner, a);
    await db.owner.query(
      `UPDATE orders SET notes_redacted_at = now(), notes_redaction_reason = 'GUEST_REQUEST' WHERE id = $1`,
      [order.orderId],
    );
    expect((await orderRow(order.orderId)).notes_redaction_reason).toBe('GUEST_REQUEST');
  });

  it('everything else that touches a note is TF002, before and after a redaction', async () => {
    const order = await notedOrder(a, 'CONFIRMED');
    const update = (set: string) =>
      rejected(`UPDATE orders SET ${set} WHERE id = $1`, [order.orderId]);
    // Another text, with or without a version step.
    expect(await update(`guest_note = 'Drugo'`)).toBe(E.IMMUTABLE_COLUMN);
    expect(await update(`guest_note = 'Drugo', version = version + 1`)).toBe(E.IMMUTABLE_COLUMN);
    // A note removed without saying so, or a redaction without a reason.
    expect(await update(`guest_note = NULL, version = version + 1`)).toBe(E.IMMUTABLE_COLUMN);
    expect(await update(`guest_note = NULL, notes_redacted_at = now()`)).toBe(E.IMMUTABLE_COLUMN);
    // A redaction together with any other change.
    expect(
      await update(
        `guest_note = NULL, notes_redacted_at = now(), notes_redaction_reason = 'RETENTION',
         status = 'IN_PREPARATION', version = version + 1`,
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
    expect(
      await update(
        `guest_note = NULL, notes_redacted_at = now(), notes_redaction_reason = 'RETENTION', version = version + 1`,
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
    expect(
      await update(
        `guest_note = NULL, notes_redacted_at = now(), notes_redaction_reason = 'RETENTION', total_gross = total_gross + 1`,
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
    // A redaction that keeps the text, or an unknown reason.
    expect(await update(`notes_redacted_at = now(), notes_redaction_reason = 'RETENTION'`)).toBe(
      E.IMMUTABLE_COLUMN,
    );
    expect(
      await update(
        `guest_note = NULL, notes_redacted_at = now(), notes_redaction_reason = 'OTHER'`,
      ),
    ).toBe(E.CHECK_VIOLATION);

    await db.owner.query(
      `UPDATE orders SET guest_note = NULL, notes_redacted_at = now(), notes_redaction_reason = 'GUEST_REQUEST'
        WHERE id = $1`,
      [order.orderId],
    );
    // Undone, repeated or re-dated: never.
    expect(
      await update(
        `guest_note = 'Vraćeno', notes_redacted_at = NULL, notes_redaction_reason = NULL`,
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
    expect(await update(`notes_redacted_at = now() - interval '1 day'`)).toBe(E.IMMUTABLE_COLUMN);
    expect(await update(`notes_redaction_reason = 'RETENTION'`)).toBe(E.IMMUTABLE_COLUMN);
    expect(await update(`notes_redacted_at = now(), notes_redaction_reason = 'RETENTION'`)).toBe(
      E.IMMUTABLE_COLUMN,
    );

    // The workflow itself goes on as before.
    expect(await transitionOrder(db.owner, order.orderId, 'CONFIRMED', 'IN_PREPARATION', 1)).toBe(
      1,
    );
  });

  it('any other change of a terminal order is still TF004, after a redaction too', async () => {
    for (const status of ['DELIVERED', 'CANCELLED'] as const) {
      const order = await notedOrder(a, status);
      const update = (set: string) =>
        rejected(`UPDATE orders SET ${set} WHERE id = $1`, [order.orderId]);
      expect(await update(`version = version + 1`)).toBe(E.ORDER_TERMINAL);
      await db.owner.query(
        `UPDATE orders SET guest_note = NULL, notes_redacted_at = now(), notes_redaction_reason = 'RETENTION'
          WHERE id = $1`,
        [order.orderId],
      );
      expect(await update(`version = version + 1`)).toBe(E.ORDER_TERMINAL);
      expect(await update(`cancel_reason = 'x', version = version + 1`)).toBe(E.ORDER_TERMINAL);
    }
  });

  it('a new order is never born redacted', async () => {
    const id = uuidv7();
    expect(
      await rejected(
        `INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number, currency,
                             total_gross, notes_redacted_at, notes_redaction_reason)
         VALUES ($1, $2, $3, $4, '2026-10-06', 999, 'EUR', 100, now(), 'RETENTION')`,
        [id, a.venueId, a.tableId, a.guestSessionId],
      ),
    ).toBe(E.INVALID_INITIAL_ORDER);
  });
});

describe('the runtime role cannot touch a note', () => {
  it.each([
    ['guest_note', `guest_note = NULL`],
    ['guest_note to another text', `guest_note = 'x'`],
    ['notes_redacted_at', `notes_redacted_at = now()`],
    ['notes_redaction_reason', `notes_redaction_reason = 'RETENTION'`],
    ['total_gross', `total_gross = 1`],
    ['currency', `currency = 'USD'`],
    ['table_id', `table_id = '${uuidv7()}'`],
    ['guest_session_id', `guest_session_id = '${uuidv7()}'`],
    ['venue_id', `venue_id = '${uuidv7()}'`],
    ['number', `number = 1`],
    ['business_date', `business_date = '2026-01-01'`],
    ['created_at', `created_at = now()`],
    ['id', `id = '${uuidv7()}'`],
  ])('UPDATE orders SET %s is 42501', async (_label, set) => {
    const order = await notedOrder(a);
    expect(await asAppInA(`UPDATE orders SET ${set} WHERE id = $1`, [order.orderId])).toBe(
      PERMISSION_DENIED,
    );
  });

  it('UPDATE or DELETE of order_item_notes is 42501, and it cannot call the internal function', async () => {
    const order = await notedOrder(a);
    expect(
      await asAppInA(
        `UPDATE order_item_notes SET note = NULL, redaction_reason = 'RETENTION' WHERE id = $1`,
        [order.noteId],
      ),
    ).toBe(PERMISSION_DENIED);
    expect(await asAppInA(`DELETE FROM order_item_notes WHERE id = $1`, [order.noteId])).toBe(
      PERMISSION_DENIED,
    );
    expect(
      await asAppInA(`SELECT tf_redact_order_notes($1, $2, 'GUEST_REQUEST')`, [
        a.venueId,
        order.orderId,
      ]),
    ).toBe(PERMISSION_DENIED);
    expect(await asAppInA(`SELECT worker_redact_order_notes(1, 10)`)).toBe(PERMISSION_DENIED);
    expect((await noteRow(order.noteId)).note).toContain(order.marker);
  });

  it('still makes every change the application makes: transition, cancellation, acknowledgement, AUTO acceptance', async () => {
    const order = await notedOrder(a);
    await inContext(db.app, { venueId: a.venueId, userId: a.ownerUserId }, async (client) => {
      // AUTO acceptance, as Prisma writes it (updated_at named).
      const auto = await client.query(
        `UPDATE orders SET status = 'CONFIRMED', version = 1, updated_at = now()
          WHERE id = $1 AND version = 0 AND status = 'PENDING'`,
        [order.orderId],
      );
      expect(auto.rowCount).toBe(1);
      // Acknowledgement.
      const seen = await client.query(
        `UPDATE orders SET version = version + 1, acknowledged_at = now(), acknowledged_by_user_id = $2
          WHERE id = $1 AND version = 1`,
        [order.orderId, a.waiterUserId],
      );
      expect(seen.rowCount).toBe(1);
      // A transition and a cancellation with a reason and a code.
      const moved = await client.query(
        `UPDATE orders SET status = 'IN_PREPARATION', version = version + 1 WHERE id = $1 AND version = 2`,
        [order.orderId],
      );
      expect(moved.rowCount).toBe(1);
      const cancelled = await client.query(
        `UPDATE orders SET status = 'CANCELLED', version = version + 1, cancel_reason = 'Nema više',
                           cancel_reason_code = 'SOLD_OUT'
          WHERE id = $1 AND version = 3`,
        [order.orderId],
      );
      expect(cancelled.rowCount).toBe(1);
    });
    const row = await orderRow(order.orderId);
    expect(row.status).toBe('CANCELLED');
    expect(row.guest_note).toContain(order.marker);
  });

  it('can still insert a line note with its line, and read it only in its own venue', async () => {
    const order = await insertOrder(db.owner, a);
    await inContext(db.app, { venueId: a.venueId, userId: a.ownerUserId }, (client) =>
      insertLineNote(client, a.venueId, order.itemId, 'Bez mlijeka'),
    );
    const own = await inRolledBackContext(
      db.app,
      { venueId: a.venueId, userId: a.ownerUserId },
      (client) =>
        client.query(`SELECT count(*) AS n FROM order_item_notes WHERE order_item_id = $1`, [
          order.itemId,
        ]),
    );
    expect(Number(own.rows[0]?.n)).toBe(1);
    const other = await inRolledBackContext(
      db.app,
      { venueId: b.venueId, userId: b.ownerUserId },
      (client) =>
        client.query(`SELECT count(*) AS n FROM order_item_notes WHERE order_item_id = $1`, [
          order.itemId,
        ]),
    );
    expect(Number(other.rows[0]?.n)).toBe(0);
    // And cannot write one into another venue.
    const foreign = await insertOrder(db.owner, b);
    expect(
      await asAppInA(
        `INSERT INTO order_item_notes (id, venue_id, order_item_id, note) VALUES ($1, $2, $3, 'X')`,
        [uuidv7(), b.venueId, foreign.itemId],
      ),
    ).toBe(PERMISSION_DENIED);
  });

  it('the worker role reaches neither table', async () => {
    for (const sql of [
      `SELECT * FROM order_item_notes`,
      `SELECT guest_note FROM orders`,
      `UPDATE orders SET guest_note = NULL`,
    ]) {
      expect(await sqlStateOfRejection(db.worker.query(sql)), sql).toBe(PERMISSION_DENIED);
    }
    expect(
      await sqlStateOfRejection(db.worker.query(`SELECT redact_order_notes($1)`, [uuidv7()])),
    ).toBe(PERMISSION_DENIED);
  });
});

describe('redact_order_notes(): on request, in the current venue only', () => {
  const redactAs = (fixture: VenueFixture, orderId: string) =>
    inContext(db.app, { venueId: fixture.venueId, userId: fixture.ownerUserId }, async (client) => {
      const result = await client.query<{ n: number | null }>(
        `SELECT redact_order_notes($1) AS n`,
        [orderId],
      );
      return result.rows[0]?.n ?? null;
    });

  it('removes both notes with GUEST_REQUEST and says how many', async () => {
    const order = await notedOrder(a, 'READY');
    expect(await redactAs(a, order.orderId)).toBe(2);
    const row = await orderRow(order.orderId);
    expect(row).toMatchObject({ guest_note: null, notes_redaction_reason: 'GUEST_REQUEST' });
    expect(row.version).toBe(order.version);
    expect(await noteRow(order.noteId)).toMatchObject({
      note: null,
      redaction_reason: 'GUEST_REQUEST',
    });
    // Again: nothing left, nothing changes.
    expect(await redactAs(a, order.orderId)).toBe(0);
  });

  it('an order without notes stays unmarked', async () => {
    const order = await insertOrder(db.owner, a);
    expect(await redactAs(a, order.orderId)).toBe(0);
    expect((await orderRow(order.orderId)).notes_redacted_at).toBeNull();
  });

  it("another venue's order does not exist for it, and stays as it was", async () => {
    const order = await notedOrder(b);
    expect(await redactAs(a, order.orderId)).toBeNull();
    expect(await redactAs(a, uuidv7())).toBeNull();
    expect((await orderRow(order.orderId)).guest_note).toContain(order.marker);
    expect((await noteRow(order.noteId)).note).toContain(order.marker);
  });

  it('needs a venue context', async () => {
    const order = await notedOrder(a);
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, {}, (client) =>
          client.query(`SELECT redact_order_notes($1)`, [order.orderId]),
        ),
      ),
    ).toBe(PERMISSION_DENIED);
  });

  it('rewrites the stored answer of the idempotency key: no note, the same order, the same lines', async () => {
    const order = await notedOrder(a);
    const body = {
      id: order.orderId,
      guestNote: `Alergija ${order.marker}`,
      items: [
        { productName: 'Espresso', note: `Bez ${order.marker}`, quantity: 1 },
        { productName: 'Čaj', note: null, quantity: 2 },
      ],
    };
    await db.owner.query(
      `INSERT INTO idempotency_keys (id, venue_id, scope, key, request_hash, response_status,
                                     response_body, resource_id, expires_at)
       VALUES ($1, $2, 'guest_order:x', $3, $4, 201, $5, $6, now() + interval '1 day')`,
      [uuidv7(), a.venueId, uuidv7(), 'a'.repeat(64), JSON.stringify(body), order.orderId],
    );
    expect(await whereIs(order.marker)).toEqual([
      'idempotency_keys.response_body',
      'order_item_notes.note',
      'orders.guest_note',
    ]);
    await redactAs(a, order.orderId);
    expect(await whereIs(order.marker)).toEqual([]);
    const stored = await db.owner.query<{ response_body: unknown; response_status: number }>(
      `SELECT response_body, response_status FROM idempotency_keys WHERE resource_id = $1`,
      [order.orderId],
    );
    expect(stored.rows[0]).toEqual({
      response_status: 201,
      response_body: {
        id: order.orderId,
        guestNote: null,
        items: [
          { productName: 'Espresso', note: null, quantity: 1 },
          { productName: 'Čaj', note: null, quantity: 2 },
        ],
      },
    });
  });
});

describe('worker_redact_order_notes(): retention', () => {
  const DAY = 86_400;
  const run = async (days: number, batch: number) =>
    (
      await db.worker.query<{ venue_id: string; orders: string; notes: string }>(
        `SELECT venue_id, orders, notes FROM worker_redact_order_notes($1, $2) ORDER BY venue_id`,
        [days, batch],
      )
    ).rows.map((row) => ({
      venueId: row.venue_id,
      orders: Number(row.orders),
      notes: Number(row.notes),
    }));

  it('validates its arguments', async () => {
    for (const [days, batch] of [
      [0, 10],
      [3651, 10],
      [30, 0],
      [30, 10_001],
    ] as const) {
      expect(
        await sqlStateOfRejection(
          db.worker.query(`SELECT * FROM worker_redact_order_notes($1, $2)`, [days, batch]),
        ),
      ).toBe('22023');
    }
  });

  it('removes, by orders.created_at, every note of orders older than the period, in any status and venue', async () => {
    // Everything older than 30 days left over from other tests goes first.
    while ((await run(30, 10_000)).length > 0);
    const old = await notedOrder(a, 'DELIVERED', { ageSeconds: 31 * DAY });
    const oldCancelled = await notedOrder(b, 'CANCELLED', { ageSeconds: 40 * DAY });
    const oldOpen = await notedOrder(a, 'IN_PREPARATION', { ageSeconds: 35 * DAY });
    const young = await notedOrder(a, 'DELIVERED', { ageSeconds: 29 * DAY });
    const onlyLine = await insertOrder(db.owner, a, { ageSeconds: 32 * DAY });
    const onlyLineNote = await insertLineNote(db.owner, a.venueId, onlyLine.itemId, 'Bez glutena');

    const result = await run(30, 500);
    expect(result).toEqual(
      [
        { venueId: a.venueId, orders: 3, notes: 5 },
        { venueId: b.venueId, orders: 1, notes: 2 },
      ].sort((x, y) => (x.venueId < y.venueId ? -1 : 1)),
    );
    for (const order of [old, oldCancelled, oldOpen]) {
      expect(await orderRow(order.orderId)).toMatchObject({
        guest_note: null,
        notes_redaction_reason: 'RETENTION',
        version: order.version,
      });
      expect((await noteRow(order.noteId)).redaction_reason).toBe('RETENTION');
      expect(await whereIs(order.marker)).toEqual([]);
    }
    expect((await noteRow(onlyLineNote)).note).toBeNull();
    expect((await orderRow(onlyLine.orderId)).notes_redaction_reason).toBe('RETENTION');
    expect((await orderRow(young.orderId)).guest_note).toContain(young.marker);
    expect((await noteRow(young.noteId)).note).toContain(young.marker);

    // Idempotent: nothing is found again.
    expect(await run(30, 500)).toEqual([]);

    // One audit entry per venue and call, with the code and the counts, never the text.
    const audit = await db.owner.query<{ venue_id: string; actor_type: string; after: unknown }>(
      `SELECT venue_id, actor_type, after FROM audit_logs
        WHERE action = 'order.notes_redacted' AND created_at > now() - interval '1 minute'
        ORDER BY venue_id`,
    );
    expect(audit.rows).toEqual(
      expect.arrayContaining([
        {
          venue_id: a.venueId,
          actor_type: 'SYSTEM',
          after: { reason: 'RETENTION', orders: 3, notes: 5 },
        },
        {
          venue_id: b.venueId,
          actor_type: 'SYSTEM',
          after: { reason: 'RETENTION', orders: 1, notes: 2 },
        },
      ]),
    );
  });

  it('works in batches, oldest first', async () => {
    while ((await run(30, 10_000)).length > 0);
    const orders = [];
    for (let age = 50; age > 45; age -= 1) {
      orders.push(await notedOrder(a, 'PENDING', { ageSeconds: age * DAY }));
    }
    expect(await run(30, 2)).toEqual([{ venueId: a.venueId, orders: 2, notes: 4 }]);
    expect((await orderRow(orders[0]!.orderId)).guest_note).toBeNull();
    expect((await orderRow(orders[1]!.orderId)).guest_note).toBeNull();
    expect((await orderRow(orders[2]!.orderId)).guest_note).not.toBeNull();
    expect(await run(30, 2)).toEqual([{ venueId: a.venueId, orders: 2, notes: 4 }]);
    expect(await run(30, 2)).toEqual([{ venueId: a.venueId, orders: 1, notes: 2 }]);
    expect(await run(30, 2)).toEqual([]);
  });

  it('a redaction in the middle of an open order costs the waiter nothing: the version is the one they saw', async () => {
    const order = await notedOrder(a, 'CONFIRMED', { ageSeconds: 60 * DAY });
    const seen = (await orderRow(order.orderId)).version;
    while ((await run(30, 10_000)).length > 0);
    expect((await orderRow(order.orderId)).guest_note).toBeNull();
    const moved = await inContext(
      db.app,
      { venueId: a.venueId, userId: a.waiterUserId },
      (client) =>
        client.query(
          `UPDATE orders SET status = 'IN_PREPARATION', version = version + 1
          WHERE id = $1 AND version = $2 AND status = 'CONFIRMED'`,
          [order.orderId, seen],
        ),
    );
    expect(moved.rowCount).toBe(1);
  });

  it('skips an order someone is changing right now, and takes it on the next call', async () => {
    while ((await run(30, 10_000)).length > 0);
    const order = await notedOrder(a, 'CONFIRMED', { ageSeconds: 60 * DAY });
    const holder = await db.owner.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM orders WHERE id = $1 FOR UPDATE`, [order.orderId]);
      expect(await run(30, 10)).toEqual([]);
      await holder.query('ROLLBACK');
    } finally {
      holder.release();
    }
    expect(await run(30, 10)).toEqual([{ venueId: a.venueId, orders: 1, notes: 2 }]);
  });
});
