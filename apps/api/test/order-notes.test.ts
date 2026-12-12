import { Writable } from 'node:stream';
import { transitionOrder } from '@tableflow/database/testing';
import { uuidv7 } from '@tableflow/shared';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { legacyRequestHash, requestHash } from '../src/infra/idempotency/idempotency.ts';
import { createLogger } from '../src/infra/logging/logger.ts';
import {
  API,
  type SeatedGuest,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTestApp,
  createVenue,
  placeOrder,
  seatGuest,
  signIn,
} from './support/harness.ts';

/**
 * A-201 parts 2 and 4: a note per line, and notes that can be removed (never
 * edited). The key test: once removed, a unique note text exists nowhere, not
 * in any table (idempotency keys, audit, outbox, analytics included), not in
 * the log of this test, not in any API answer.
 */

const logLines: string[] = [];
let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({
    database: 'order_notes',
    // Everything the application logs, at the most verbose level, is kept.
    logger: createLogger(
      'debug',
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          logLines.push(chunk.toString());
          callback();
        },
      }),
    ),
  });
});

afterAll(async () => {
  await t.close();
});

interface Scene {
  readonly venue: VenueWithUsers;
  readonly owner: supertest.Agent;
  readonly waiter: supertest.Agent;
  readonly secondWaiter: supertest.Agent;
  /** The platform administrator: never sees orders, nor their notes (A-188). */
  readonly platform: supertest.Agent;
  readonly guest: SeatedGuest;
  path(orderId?: string): string;
}

let counter = 0;
async function scene(): Promise<Scene> {
  counter += 1;
  const venue = await createVenue(t, `Notes${String(counter)}`);
  const owner = await signIn(t, venue.owner.email);
  return {
    venue,
    owner,
    waiter: await signIn(t, venue.waiter.email),
    secondWaiter: await signIn(t, venue.secondWaiter.email),
    platform: await signIn(t, venue.platform.email),
    guest: await seatGuest(t, venue.venueId),
    path: (orderId) =>
      `${API}/venues/${venue.venueId}/orders${orderId === undefined ? '' : `/${orderId}`}`,
  };
}

/** Espresso with oat milk x2 (with a line note) and a cappuccino: 880. */
const basket = (s: Scene, marker: string) => ({
  items: [
    {
      productId: s.venue.productId,
      quantity: 2,
      modifierIds: [s.venue.modifierId],
      note: `Bez laktoze ${marker}`,
    },
    { productId: s.venue.secondProductId, quantity: 1 },
  ],
  guestNote: `Alergija na orašaste ${marker}`,
  expectedTotal: 880,
});

const sql = <R extends object>(text: string, params: unknown[] = []) =>
  t.db.owner.query<R>(text, params).then((result) => result.rows);

/** Every table and text, varchar, char or JSON column that holds `marker`. */
async function whereIs(marker: string): Promise<string[]> {
  const columns = await sql<{ table_name: string; column_name: string }>(
    `SELECT c.table_name, c.column_name
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND c.data_type IN ('text', 'character varying', 'character', 'jsonb', 'json')
      ORDER BY 1, 2`,
  );
  expect(columns.length).toBeGreaterThan(50);
  const found: string[] = [];
  for (const { table_name: table, column_name: column } of columns) {
    const [hit] = await sql<{ n: string }>(
      `SELECT count(*) AS n FROM "${table}" WHERE "${column}"::text LIKE '%' || $1 || '%'`,
      [marker],
    );
    if (Number(hit?.n ?? 0) > 0) found.push(`${table}.${column}`);
  }
  return found;
}

const redact = (agent: supertest.Agent, s: Scene, orderId: string) =>
  agent
    .post(`${s.path(orderId)}/notes/redact`)
    .set(browser)
    .send();

const move = async (agent: supertest.Agent, s: Scene, orderId: string, body: object) => {
  const etag = (await agent.get(s.path(orderId))).headers.etag ?? '"0"';
  return agent
    .post(`${s.path(orderId)}/transitions`)
    .set(browser)
    .set('If-Match', etag)
    .send(body);
};

describe('a note per line (A-201 part 2)', () => {
  it('is kept with its line, shown to the guest and to staff, and stored outside order_items', async () => {
    const s = await scene();
    const marker = `m-${uuidv7()}`;
    const placed = await placeOrder(s.guest.agent, basket(s, marker));
    expect(placed.status).toBe(201);
    expect(placed.body.items.map((item: { note: string | null }) => item.note)).toEqual([
      `Bez laktoze ${marker}`,
      null,
    ]);
    const staff = await s.waiter.get(s.path(placed.body.id as string));
    expect(staff.body.items.map((item: { note: string | null }) => item.note)).toEqual([
      `Bez laktoze ${marker}`,
      null,
    ]);
    expect(staff.body).toMatchObject({ notesRedactedAt: null, notesRedactionReason: null });
    // Where the text is, and only there (no audit, no outbox, no analytics).
    expect(await whereIs(marker)).toEqual([
      'idempotency_keys.response_body',
      'order_item_notes.note',
      'orders.guest_note',
    ]);
    // The audit entry counts the notes.
    const [audit] = await sql<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit_logs WHERE action = 'order.created' AND entity_id = $1`,
      [placed.body.id],
    );
    expect(audit?.after).toMatchObject({ lines: 2, notes: 2 });
  });

  it('follows the rules of the order note: trimmed, at most 280, no control or invisible characters', async () => {
    const s = await scene();
    const line = (note: string) => ({
      items: [{ productId: s.venue.secondProductId, quantity: 1, note }],
      expectedTotal: 320,
    });
    const trimmed = await placeOrder(s.guest.agent, line('  Topla  '));
    expect(trimmed.status).toBe(201);
    expect(trimmed.body.items[0].note).toBe('Topla');
    for (const [note, message] of [
      ['x'.repeat(281), 'too_long'],
      ['   ', 'too_short'],
      [`a${String.fromCharCode(7)}b`, 'control_characters'],
      [`a${String.fromCharCode(0x202e)}b`, 'invisible_characters'],
    ] as const) {
      const refused = await placeOrder(s.guest.agent, line(note));
      expect(refused.status, message).toBe(422);
      expect(refused.body.error.code).toBe('VALIDATION_FAILED');
      expect(refused.body.error.details.issues).toEqual([
        expect.objectContaining({ path: 'items.0.note', message }),
      ]);
    }
  });

  it('is part of the request: the same key with another note is 422, with the same note a replay', async () => {
    const s = await scene();
    const key = uuidv7();
    const body = (note: string) => ({
      items: [{ productId: s.venue.secondProductId, quantity: 1, note }],
      expectedTotal: 320,
    });
    const first = await placeOrder(s.guest.agent, body('Bez šećera'), key);
    expect(first.status).toBe(201);
    const again = await placeOrder(s.guest.agent, body('Bez šećera'), key);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.id).toBe(first.body.id);
    const other = await placeOrder(s.guest.agent, body('S šećerom'), key);
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(
      Number(
        (
          await sql<{ n: string }>(
            `SELECT count(*) AS n FROM order_item_notes WHERE venue_id = $1`,
            [s.venue.venueId],
          )
        )[0]?.n,
      ),
    ).toBe(1);
  });

  it('the same product twice with different notes stays two lines', async () => {
    const s = await scene();
    const placed = await placeOrder(s.guest.agent, {
      items: [
        { productId: s.venue.secondProductId, quantity: 1, note: 'Bez pjene' },
        { productId: s.venue.secondProductId, quantity: 1 },
      ],
      expectedTotal: 640,
    });
    expect(placed.status).toBe(201);
    expect(placed.body.items.map((item: { note: string | null }) => item.note)).toEqual([
      'Bez pjene',
      null,
    ]);
  });
});

describe('removing the notes on request (A-201 part 4)', () => {
  it('the OWNER may; waiters may not, nor the platform (A-213)', async () => {
    const s = await scene();
    const viaPlatform = await placeOrder(s.guest.agent, basket(s, 'p'));
    const byPlatform = await redact(s.platform, s, viaPlatform.body.id as string);
    expect(byPlatform.status).toBe(404);
    await move(s.owner, s, viaPlatform.body.id as string, {
      to: 'CANCELLED',
      reasonCode: 'DUPLICATE',
    });
    for (const agent of [s.waiter, s.secondWaiter]) {
      const order = await placeOrder(s.guest.agent, basket(s, 'x'));
      const refused = await redact(agent, s, order.body.id as string);
      expect(refused.status).toBe(403);
      expect(refused.body.error.code).toBe('FORBIDDEN');
      expect((await s.owner.get(s.path(order.body.id as string))).body.guestNote).not.toBeNull();
      // Settle it, so the session's cap of open orders is not reached.
      await move(s.owner, s, order.body.id as string, { to: 'CANCELLED', reasonCode: 'DUPLICATE' });
    }
    for (const agent of [s.owner]) {
      const order = await placeOrder(s.guest.agent, basket(s, 'y'));
      const done = await redact(agent, s, order.body.id as string);
      expect(done.status).toBe(200);
      expect(done.body.redacted).toBe(2);
      await move(s.owner, s, order.body.id as string, { to: 'CANCELLED', reasonCode: 'DUPLICATE' });
    }
  });

  it('removes both kinds, keeps the version, writes no event, audits the code and the count only', async () => {
    const s = await scene();
    const marker = `m-${uuidv7()}`;
    const placed = await placeOrder(s.guest.agent, basket(s, marker));
    const orderId = placed.body.id as string;
    const before = await s.owner.get(s.path(orderId));
    const events = async () =>
      Number(
        (
          await sql<{ n: string }>(
            `SELECT count(*) AS n FROM outbox_events WHERE aggregate_id = $1`,
            [orderId],
          )
        )[0]?.n,
      );
    const eventsBefore = await events();

    const done = await redact(s.owner, s, orderId);
    expect(done.status).toBe(200);
    expect(done.body.redacted).toBe(2);
    expect(done.body.order).toMatchObject({
      guestNote: null,
      notesRedactionReason: 'GUEST_REQUEST',
      version: before.body.version,
      updatedAt: before.body.updatedAt,
      status: 'PENDING',
    });
    expect(done.body.order.notesRedactedAt).not.toBeNull();
    expect(done.body.order.items.map((item: { note: string | null }) => item.note)).toEqual([
      null,
      null,
    ]);
    expect(await events()).toBe(eventsBefore);
    const audit = await sql<{ actor_user_id: string; after: unknown }>(
      `SELECT actor_user_id, after FROM audit_logs WHERE action = 'order.notes_redacted' AND entity_id = $1`,
      [orderId],
    );
    expect(audit).toEqual([
      {
        actor_user_id: s.venue.owner.id,
        after: {
          reason: 'GUEST_REQUEST',
          notes: 2,
          subject: { order: expect.any(Number) as unknown, table: expect.any(Object) as unknown },
        },
      },
    ]);

    // Again: nothing left, nothing written.
    const again = await redact(s.owner, s, orderId);
    expect(again.status).toBe(200);
    expect(again.body.redacted).toBe(0);
    expect(
      (
        await sql(
          `SELECT 1 FROM audit_logs WHERE action = 'order.notes_redacted' AND entity_id = $1`,
          [orderId],
        )
      ).length,
    ).toBe(1);
  });

  it("an unknown order, or another venue's, is 404", async () => {
    const s = await scene();
    const other = await scene();
    const theirs = await placeOrder(other.guest.agent, basket(other, 'z'));
    expect((await redact(s.owner, s, uuidv7())).status).toBe(404);
    const foreign = await s.owner
      .post(`${API}/venues/${s.venue.venueId}/orders/${String(theirs.body.id)}/notes/redact`)
      .set(browser)
      .send();
    expect(foreign.status).toBe(404);
    expect(
      (await other.owner.get(other.path(theirs.body.id as string))).body.guestNote,
    ).not.toBeNull();
  });

  it('works on a delivered and on a cancelled order; nothing else changes them', async () => {
    const s = await scene();
    const delivered = (await placeOrder(s.guest.agent, basket(s, 'd'))).body.id as string;
    expect((await move(s.waiter, s, delivered, { to: 'CONFIRMED' })).status).toBe(200);
    // The order flow stops at CONFIRMED; the rest of the state machine in the database.
    expect(await transitionOrder(t.db.owner, delivered, 'CONFIRMED', 'IN_PREPARATION', 1)).toBe(1);
    expect(await transitionOrder(t.db.owner, delivered, 'IN_PREPARATION', 'READY', 2)).toBe(1);
    expect(await transitionOrder(t.db.owner, delivered, 'READY', 'DELIVERED', 3)).toBe(1);
    const cancelled = (await placeOrder(s.guest.agent, basket(s, 'c'))).body.id as string;
    expect(
      (await move(s.waiter, s, cancelled, { to: 'CANCELLED', reasonCode: 'SOLD_OUT' })).status,
    ).toBe(200);
    for (const orderId of [delivered, cancelled]) {
      const done = await redact(s.owner, s, orderId);
      expect(done.status).toBe(200);
      expect(done.body.redacted).toBe(2);
      // Still frozen for the workflow.
      expect((await move(s.owner, s, orderId, { to: 'CONFIRMED' })).status).not.toBe(200);
    }
  });

  it('in the middle of an open order it costs the waiter nothing: the ETag they hold still works', async () => {
    const s = await scene();
    const orderId = (await placeOrder(s.guest.agent, basket(s, 'w'))).body.id as string;
    const etag = (await s.waiter.get(s.path(orderId))).headers.etag!;
    expect((await redact(s.owner, s, orderId)).status).toBe(200);
    const accepted = await s.waiter
      .post(`${s.path(orderId)}/transitions`)
      .set(browser)
      .set('If-Match', etag)
      .send({ to: 'CONFIRMED' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.changed).toBe(true);
  });

  it('takes the notes out of the answer a retry of the same key gets, which is still the same order', async () => {
    const s = await scene();
    const key = uuidv7();
    const marker = `m-${uuidv7()}`;
    const placed = await placeOrder(s.guest.agent, basket(s, marker), key);
    await redact(s.owner, s, placed.body.id as string);
    const replayed = await placeOrder(s.guest.agent, basket(s, marker), key);
    expect(replayed.status).toBe(201);
    expect(replayed.headers['idempotent-replayed']).toBe('true');
    expect(replayed.body.id).toBe(placed.body.id);
    expect(JSON.stringify(replayed.body)).not.toContain(marker);
    expect(replayed.body.guestNote).toBeNull();
  });

  it('A-203: the stored hash is an HMAC, kept through a redaction, so a retry still finds its order', async () => {
    const s = await scene();
    const key = uuidv7();
    const marker = `m-${uuidv7()}`;
    const placed = await placeOrder(s.guest.agent, basket(s, marker), key);
    const [before] = await sql<{ request_hash: string }>(
      `SELECT request_hash FROM idempotency_keys WHERE key = $1`,
      [key],
    );
    // The request as the server hashes it (validated: every line has modifierIds).
    const normalised = {
      ...basket(s, marker),
      items: basket(s, marker).items.map((item) => ({ modifierIds: [], ...item })),
    };
    expect(before?.request_hash).toBe(requestHash(normalised, t.env.idempotencyHashSecret));
    // Not the plain SHA-256 of it: a note cannot be guessed from the hash.
    expect(before?.request_hash).not.toBe(legacyRequestHash(normalised));
    await redact(s.owner, s, placed.body.id as string);
    const [after] = await sql<{ request_hash: string }>(
      `SELECT request_hash FROM idempotency_keys WHERE key = $1`,
      [key],
    );
    expect(after?.request_hash).toBe(before?.request_hash);
    const retried = await placeOrder(s.guest.agent, basket(s, marker), key);
    expect(retried.status).toBe(201);
    expect(retried.body.id).toBe(placed.body.id);
  });

  it('A-203: a key stored before the deploy (plain SHA-256) still replays, never a second order', async () => {
    const s = await scene();
    const key = uuidv7();
    const body = {
      items: [{ productId: s.venue.secondProductId, quantity: 1, note: 'Topla' }],
      expectedTotal: 320,
    };
    const placed = await placeOrder(s.guest.agent, body, key);
    expect(placed.status).toBe(201);
    // As the release before A-203 stored it.
    const normalised = { ...body, items: [{ ...body.items[0], modifierIds: [] }] };
    await sql(`UPDATE idempotency_keys SET request_hash = $2 WHERE key = $1`, [
      key,
      legacyRequestHash(normalised),
    ]);
    const orders = async () =>
      Number(
        (
          await sql<{ n: string }>(`SELECT count(*) AS n FROM orders WHERE venue_id = $1`, [
            s.venue.venueId,
          ])
        )[0]?.n,
      );
    const count = await orders();
    const retried = await placeOrder(s.guest.agent, body, key);
    expect(retried.status).toBe(201);
    expect(retried.headers['idempotent-replayed']).toBe('true');
    expect(retried.body.id).toBe(placed.body.id);
    expect(await orders()).toBe(count);
    // Another request with that key is still a conflict.
    const other = await placeOrder(s.guest.agent, { ...body, expectedTotal: 640 }, key);
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});

describe('THE KEY TEST: after removal the text is nowhere', () => {
  it('not in any table, not in the log, not in any answer', async () => {
    const s = await scene();
    const marker = `m-${uuidv7()}`;
    const key = uuidv7();
    const placed = await placeOrder(s.guest.agent, basket(s, marker), key);
    expect(placed.status).toBe(201);
    const orderId = placed.body.id as string;
    // A working life: accepted, then analytics computed.
    expect((await move(s.waiter, s, orderId, { to: 'CONFIRMED' })).status).toBe(200);
    for (let i = 0; i < 50; i += 1) {
      const [row] = await t.db.worker
        .query<{ outcome: string }>('SELECT worker_analytics_rollup_day() AS outcome')
        .then((result) => result.rows);
      if (row?.outcome === 'none') break;
    }
    expect(
      (await sql(`SELECT 1 FROM analytics_daily WHERE venue_id = $1`, [s.venue.venueId])).length,
    ).toBeGreaterThan(0);

    expect((await redact(s.owner, s, orderId)).status).toBe(200);

    // 1. Every table.
    expect(await whereIs(marker)).toEqual([]);

    // 2. Every answer a guest or staff member can get about it.
    const day = String((await s.owner.get(s.path(orderId))).body.businessDate);
    const answers = [
      await placeOrder(s.guest.agent, basket(s, marker), key),
      await s.guest.agent.get(`${API}/guest/orders`),
      await s.guest.agent.get(`${API}/guest/orders/${orderId}`),
      await s.owner.get(s.path(orderId)),
      await s.owner.get(`${s.path()}?businessDate=${day}`),
      await s.owner.get(`${API}/venues/${s.venue.venueId}/audit`),
      await s.owner.get(`${API}/venues/${s.venue.venueId}/analytics?from=${day}&to=${day}`),
      await s.owner.get(`${API}/venues/${s.venue.venueId}/events?after=0`),
    ];
    for (const answer of answers) {
      expect(answer.status, answer.request.url).toBeLessThan(300);
      expect(JSON.stringify(answer.body), answer.request.url).not.toContain(marker);
      expect(JSON.stringify(answer.headers), answer.request.url).not.toContain(marker);
    }

    // 3. The log of this whole test file (debug level), including the request
    //    that brought the note in.
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.join('')).not.toContain(marker);
  });

  it('the log never carries a note, whatever object is logged', () => {
    const lines: string[] = [];
    const logger = createLogger(
      'debug',
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          lines.push(chunk.toString());
          callback();
        },
      }),
    );
    logger.info(
      {
        guestNote: 'n1-secret',
        body: { guestNote: 'n2-secret', items: [{ note: 'n3-secret' }] },
        items: [{ note: 'n4-secret' }],
        line: { note: 'n5-secret' },
        harmless: 'visible',
      },
      'probe',
    );
    const text = lines.join('');
    expect(text).toContain('visible');
    expect(text).not.toMatch(/n\d-secret/);
  });
});
