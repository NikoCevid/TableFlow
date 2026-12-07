import { canTransition, isTerminal, requiresReason, uuidv7 } from '@tableflow/shared';
import { CANCEL_REASON_CODES, ORDER_STATUSES, type OrderStatus } from '@tableflow/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  insertOrder,
  randomTokenHash,
  sqlStateOfRejection,
  transitionOrder,
} from '../src/testing/index.ts';

let db: TestDatabase;
let a: VenueFixture;
let b: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('integrity');
  a = await createVenueFixture(db.owner, 'A');
  b = await createVenueFixture(db.owner, 'B');
});

afterAll(async () => {
  await db.drop();
});

/** Runs a statement as the OWNER (RLS does not apply) and returns the SQLSTATE of its rejection. */
const rejected = (sql: string, params: unknown[] = []) =>
  sqlStateOfRejection(db.owner.query(sql, params));

/** Path of valid transitions from PENDING to each status. */
const PATH_TO: Record<OrderStatus, OrderStatus[]> = {
  PENDING: [],
  CONFIRMED: ['CONFIRMED'],
  IN_PREPARATION: ['CONFIRMED', 'IN_PREPARATION'],
  READY: ['CONFIRMED', 'IN_PREPARATION', 'READY'],
  DELIVERED: ['CONFIRMED', 'IN_PREPARATION', 'READY', 'DELIVERED'],
  CANCELLED: ['CANCELLED'],
};

async function orderIn(status: OrderStatus): Promise<{ orderId: string; version: number }> {
  const { orderId } = await insertOrder(db.owner, a);
  let current: OrderStatus = 'PENDING';
  let version = 0;
  for (const next of PATH_TO[status]) {
    expect(await transitionOrder(db.owner, orderId, current, next, version)).toBe(1);
    current = next;
    version += 1;
  }
  return { orderId, version };
}

describe('cross-tenant references are physically impossible', () => {
  it('product cannot use a category of another venue', async () => {
    expect(
      await rejected(
        `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross)
         VALUES ($1, $2, $3, '{"hr":"X"}', 100)`,
        [uuidv7(), a.venueId, b.categoryId],
      ),
    ).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  it('product cannot use an image of another venue', async () => {
    expect(
      await rejected(`UPDATE products SET image_id = $1 WHERE id = $2`, [
        b.mediaAssetId,
        a.productId,
      ]),
    ).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  it('modifier cannot join a group of another venue', async () => {
    expect(
      await rejected(
        `INSERT INTO modifiers (id, venue_id, group_id, name_i18n) VALUES ($1, $2, $3, '{"hr":"X"}')`,
        [uuidv7(), a.venueId, b.modifierGroupId],
      ),
    ).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  it('product cannot be linked to a modifier group of another venue (either side)', async () => {
    const link = `INSERT INTO product_modifier_groups (venue_id, product_id, modifier_group_id) VALUES ($1, $2, $3)`;
    expect(await rejected(link, [a.venueId, a.secondProductId, b.modifierGroupId])).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );
    expect(await rejected(link, [a.venueId, b.productId, a.modifierGroupId])).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );
  });

  it('QR code cannot point to a table of another venue', async () => {
    expect(
      await rejected(
        `INSERT INTO qr_codes (id, venue_id, table_id, token_hash, token_prefix, status, rotated_at)
         VALUES ($1, $2, $3, $4, 'abcd1234', 'ROTATED', now())`,
        [uuidv7(), a.venueId, b.tableId, randomTokenHash()],
      ),
    ).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  it('guest session cannot use a table or QR code of another venue', async () => {
    const insert = `INSERT INTO guest_sessions (id, venue_id, table_id, qr_code_id, token_hash, expires_at)
                    VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')`;
    expect(
      await rejected(insert, [uuidv7(), a.venueId, b.tableId, a.qrCodeId, randomTokenHash()]),
    ).toBe(E.FOREIGN_KEY_VIOLATION);
    expect(
      await rejected(insert, [uuidv7(), a.venueId, a.tableId, b.qrCodeId, randomTokenHash()]),
    ).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  // The BEFORE INSERT trigger fires before the foreign key check, so either
  // SQLSTATE proves the reference was refused.
  it('order cannot use a table of another venue', async () => {
    const code = await sqlStateOfRejection(insertOrder(db.owner, a, { tableId: b.tableId }));
    expect([E.GUEST_SESSION_MISMATCH, E.FOREIGN_KEY_VIOLATION]).toContain(code);
  });

  it('order cannot use a guest session of another venue', async () => {
    const code = await sqlStateOfRejection(
      insertOrder(db.owner, a, { guestSessionId: b.guestSessionId }),
    );
    expect([E.GUEST_SESSION_MISMATCH, E.FOREIGN_KEY_VIOLATION]).toContain(code);
  });

  it('order cannot use a guest session of another TABLE in the same venue', async () => {
    expect(
      await sqlStateOfRejection(
        insertOrder(db.owner, a, { guestSessionId: a.secondGuestSessionId }),
      ),
    ).toBe(E.GUEST_SESSION_MISMATCH);
  });

  it('order item cannot use a product of another venue', async () => {
    expect(await sqlStateOfRejection(insertOrder(db.owner, a, { productId: b.productId }))).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );
  });

  it('order item cannot be attached to an order of another venue', async () => {
    const other = await insertOrder(db.owner, b);
    expect(
      await rejected(
        `INSERT INTO order_items (id, venue_id, order_id, product_id, product_name_snapshot,
                                  unit_price_gross, quantity, line_total_gross)
         VALUES ($1, $2, $3, $4, 'X', 0, 1, 0)`,
        [uuidv7(), a.venueId, other.orderId, a.productId],
      ),
    ).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  it('order item modifier cannot use a modifier of another venue', async () => {
    const order = await insertOrder(db.owner, a);
    expect(
      await rejected(
        `INSERT INTO order_item_modifiers (id, venue_id, order_item_id, modifier_id, name_snapshot, price_delta_gross)
         VALUES ($1, $2, $3, $4, 'X', 0)`,
        [uuidv7(), a.venueId, order.itemId, b.modifierId],
      ),
    ).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  it('status history cannot reference an order or guest session of another venue', async () => {
    const order = await insertOrder(db.owner, a);
    const other = await insertOrder(db.owner, b);
    const insert = `INSERT INTO order_status_history (id, venue_id, order_id, to_status, actor_type, actor_guest_session_id)
                    VALUES ($1, $2, $3, 'PENDING', 'GUEST', $4)`;
    expect(await rejected(insert, [uuidv7(), a.venueId, other.orderId, a.guestSessionId])).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );
    expect(await rejected(insert, [uuidv7(), a.venueId, order.orderId, b.guestSessionId])).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );
  });

  it.each([
    'venue_members',
    'venue_invitations',
    'tables',
    'qr_codes',
    'guest_sessions',
    'categories',
    'media_assets',
    'products',
    'modifier_groups',
    'modifiers',
    'product_modifier_groups',
    'orders',
    'idempotency_keys',
    'venue_event_counters',
    'order_number_counters',
    'outbox_events',
  ])('a row of %s can never be moved to another venue, even by the owner role', async (table) => {
    // Make sure every table has at least one row in venue A.
    await db.owner.query(`SELECT next_venue_event_seq($1), next_order_number($1, '2026-01-01')`, [
      a.venueId,
    ]);
    await insertOrder(db.owner, a);
    await db.owner.query(
      `INSERT INTO idempotency_keys (id, venue_id, scope, key, request_hash, expires_at)
       VALUES ($1, $2, 'test', $3, $4, now() + interval '1 day')`,
      [uuidv7(), a.venueId, uuidv7(), randomTokenHash()],
    );
    await db.owner.query(
      `INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload)
       VALUES ($1, $2, next_venue_event_seq($2), 'order.created', 'order', $3, '{}')`,
      [uuidv7(), a.venueId, uuidv7()],
    );
    await db.owner.query(
      `INSERT INTO venue_invitations (id, venue_id, email, roles, token_hash, invited_by_user_id, expires_at)
       VALUES ($1, $2, $3, '{WAITER}', $4, $5, now() + interval '7 days')`,
      [uuidv7(), a.venueId, `${uuidv7()}@example.test`, randomTokenHash(), a.ownerUserId],
    );

    const code = await rejected(`UPDATE ${table} SET venue_id = $1 WHERE venue_id = $2`, [
      b.venueId,
      a.venueId,
    ]);
    expect(code).toBe(E.IMMUTABLE_COLUMN);
  });
});

describe('partial unique constraints', () => {
  it('a table number is unique per venue, reusable after soft delete, free in other venues', async () => {
    const insert = `INSERT INTO tables (id, venue_id, number) VALUES ($1, $2, $3)`;
    const first = uuidv7();
    await db.owner.query(insert, [first, a.venueId, 'T-77']);
    expect(await rejected(insert, [uuidv7(), a.venueId, 'T-77'])).toBe(E.UNIQUE_VIOLATION);

    await db.owner.query(insert, [uuidv7(), b.venueId, 'T-77']); // other venue: fine

    await db.owner.query(`UPDATE tables SET deleted_at = now() WHERE id = $1`, [first]);
    await db.owner.query(insert, [uuidv7(), a.venueId, 'T-77']); // reused after soft delete
    expect(await rejected(insert, [uuidv7(), a.venueId, 'T-77'])).toBe(E.UNIQUE_VIOLATION);
  });

  it('a table has at most one ACTIVE QR code; rotating frees the slot', async () => {
    const insert = `INSERT INTO qr_codes (id, venue_id, table_id, token_hash, token_prefix) VALUES ($1, $2, $3, $4, 'abcd1234')`;
    expect(await rejected(insert, [uuidv7(), a.venueId, a.tableId, randomTokenHash()])).toBe(
      E.UNIQUE_VIOLATION,
    );

    const client = await db.owner.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE qr_codes SET status = 'ROTATED', rotated_at = now() WHERE id = $1`,
        [a.qrCodeId],
      );
      await client.query(insert, [uuidv7(), a.venueId, a.tableId, randomTokenHash()]);
      const counts = await client.query<{ status: string; n: string }>(
        `SELECT status, count(*) AS n FROM qr_codes WHERE table_id = $1 GROUP BY status ORDER BY status`,
        [a.tableId],
      );
      expect(counts.rows).toEqual([
        { status: 'ACTIVE', n: '1' },
        { status: 'ROTATED', n: '1' },
      ]);
    } finally {
      await client.query('ROLLBACK'); // keep the fixture's ACTIVE code for other tests
      client.release();
    }
  });

  it('a token hash is globally unique', async () => {
    expect(
      await rejected(
        `INSERT INTO qr_codes (id, venue_id, table_id, token_hash, token_prefix, status, rotated_at)
         VALUES ($1, $2, $3, $4, 'abcd1234', 'ROTATED', now())`,
        [uuidv7(), b.venueId, b.tableId, a.qrTokenHash],
      ),
    ).toBe(E.UNIQUE_VIOLATION);
  });

  it('an order number is unique per venue and business day', async () => {
    const first = await insertOrder(db.owner, a, { businessDate: '2026-03-01', number: 500 });
    expect(first.number).toBe(500);
    expect(
      await sqlStateOfRejection(
        insertOrder(db.owner, a, { businessDate: '2026-03-01', number: 500 }),
      ),
    ).toBe(E.UNIQUE_VIOLATION);
    await insertOrder(db.owner, a, { businessDate: '2026-03-02', number: 500 }); // another day
    await insertOrder(db.owner, b, { businessDate: '2026-03-01', number: 500 }); // another venue
  });

  it('a user email is unique among non-deleted users and reusable after soft delete', async () => {
    const insert = `INSERT INTO users (id, email, name) VALUES ($1, $2, 'X')`;
    const first = uuidv7();
    await db.owner.query(insert, [first, 'dup@example.test']);
    expect(await rejected(insert, [uuidv7(), 'dup@example.test'])).toBe(E.UNIQUE_VIOLATION);
    await db.owner.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [first]);
    await db.owner.query(insert, [uuidv7(), 'dup@example.test']);
  });

  it('a user has at most one live membership per venue', async () => {
    const insert = `INSERT INTO venue_members (id, venue_id, user_id, roles) VALUES ($1, $2, $3, '{WAITER}')`;
    expect(await rejected(insert, [uuidv7(), a.venueId, a.waiterUserId])).toBe(E.UNIQUE_VIOLATION);
    await db.owner.query(insert, [uuidv7(), b.venueId, a.waiterUserId]); // other venue: fine
    await db.owner.query(`UPDATE venue_members SET deleted_at = now() WHERE id = $1`, [
      a.waiterMemberId,
    ]);
    await db.owner.query(insert, [uuidv7(), a.venueId, a.waiterUserId]); // re-hired after removal
  });

  it('at most one pending invitation per email and venue', async () => {
    const insert = `INSERT INTO venue_invitations (id, venue_id, email, roles, token_hash, invited_by_user_id, expires_at)
                    VALUES ($1, $2, 'new@example.test', '{WAITER}', $3, $4, now() + interval '7 days')`;
    const first = uuidv7();
    await db.owner.query(insert, [first, a.venueId, randomTokenHash(), a.ownerUserId]);
    expect(await rejected(insert, [uuidv7(), a.venueId, randomTokenHash(), a.ownerUserId])).toBe(
      E.UNIQUE_VIOLATION,
    );
    await db.owner.query(`UPDATE venue_invitations SET revoked_at = now() WHERE id = $1`, [first]);
    await db.owner.query(insert, [uuidv7(), a.venueId, randomTokenHash(), a.ownerUserId]);
  });

  it('an idempotency key is unique per scope', async () => {
    const insert = `INSERT INTO idempotency_keys (id, venue_id, scope, key, request_hash, expires_at)
                    VALUES ($1, $2, $3, 'key-00000001', $4, now() + interval '1 day')`;
    await db.owner.query(insert, [uuidv7(), a.venueId, 'scope-1', randomTokenHash()]);
    expect(await rejected(insert, [uuidv7(), a.venueId, 'scope-1', randomTokenHash()])).toBe(
      E.UNIQUE_VIOLATION,
    );
    await db.owner.query(insert, [uuidv7(), a.venueId, 'scope-2', randomTokenHash()]);
  });

  it('every unique index on a soft-deleted table is partial (except identity keys)', async () => {
    const result = await db.owner.query<{ index_name: string; partial: boolean }>(`
      SELECT i.relname AS index_name, x.indpred IS NOT NULL AS partial
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_class t ON t.oid = x.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND x.indisunique AND NOT x.indisprimary
        AND EXISTS (SELECT 1 FROM pg_attribute a
                    WHERE a.attrelid = t.oid AND a.attname = 'deleted_at' AND NOT a.attisdropped)
      ORDER BY 1`);
    const nonPartial = result.rows.filter((row) => !row.partial).map((row) => row.index_name);
    // (venue_id, id) keys back the composite foreign keys; storage keys are never reused.
    expect(nonPartial).toEqual([
      'catalog_images_storage_path_key',
      'categories_venue_id_id_key',
      'floor_plans_venue_id_id_key',
      'media_assets_storage_key_key',
      'media_assets_venue_id_id_key',
      'modifier_groups_venue_id_id_key',
      'modifiers_venue_id_id_key',
      'products_venue_id_id_key',
      'tables_venue_id_id_key',
      'venue_members_venue_id_id_key',
    ]);
    expect(result.rows.filter((row) => row.partial).map((row) => row.index_name)).toEqual([
      'catalog_categories_name_norm_key', // A-194: one live name per key
      'catalog_items_name_norm_key',
      'floor_plans_venue_id_name_key',
      'tables_venue_id_number_key',
      'users_email_key',
      'venue_members_venue_id_user_id_key',
    ]);
  });
});

describe('CHECK constraints', () => {
  const hash = () => randomTokenHash();
  const cases: [string, () => [string, unknown[]]][] = [
    [
      'negative product price',
      () => [`UPDATE products SET price_gross = -1 WHERE id = $1`, [a.productId]],
    ],
    [
      'product price above the maximum',
      () => [`UPDATE products SET price_gross = 100000001 WHERE id = $1`, [a.productId]],
    ],
    [
      'negative modifier price delta',
      () => [`UPDATE modifiers SET price_delta_gross = -1 WHERE id = $1`, [a.modifierId]],
    ],
    [
      'modifier group with min above max',
      () => [
        `UPDATE modifier_groups SET min_select = 3, max_select = 2 WHERE id = $1`,
        [a.modifierGroupId],
      ],
    ],
    [
      'modifier group with max 0',
      () => [
        `UPDATE modifier_groups SET min_select = 0, max_select = 0 WHERE id = $1`,
        [a.modifierGroupId],
      ],
    ],
    [
      'modifier group with negative min',
      () => [`UPDATE modifier_groups SET min_select = -1 WHERE id = $1`, [a.modifierGroupId]],
    ],
    [
      'i18n name without hr',
      () => [`UPDATE products SET name_i18n = '{"en":"Coffee"}' WHERE id = $1`, [a.productId]],
    ],
    [
      'i18n name with blank hr',
      () => [`UPDATE products SET name_i18n = '{"hr":"  "}' WHERE id = $1`, [a.productId]],
    ],
    [
      'i18n name with an unsupported locale',
      () => [
        `UPDATE products SET name_i18n = '{"hr":"Kava","fr":"Café"}' WHERE id = $1`,
        [a.productId],
      ],
    ],
    [
      'i18n name with a non-string value',
      () => [`UPDATE products SET name_i18n = '{"hr":123}' WHERE id = $1`, [a.productId]],
    ],
    [
      'i18n name that is not an object',
      () => [`UPDATE categories SET name_i18n = '"Kava"' WHERE id = $1`, [a.categoryId]],
    ],
    [
      'i18n name that is an array',
      () => [`UPDATE categories SET name_i18n = '["Kava"]' WHERE id = $1`, [a.categoryId]],
    ],
    [
      'i18n name longer than the limit',
      () => [
        `UPDATE products SET name_i18n = jsonb_build_object('hr', repeat('a', 121)) WHERE id = $1`,
        [a.productId],
      ],
    ],
    [
      'invalid i18n description',
      () => [
        `UPDATE products SET description_i18n = '{"en":"only english"}' WHERE id = $1`,
        [a.productId],
      ],
    ],
    [
      'uppercase user email',
      () => [`UPDATE users SET email = 'Owner@Example.test' WHERE id = $1`, [a.ownerUserId]],
    ],
    [
      'user email without @',
      () => [`UPDATE users SET email = 'owner.example.test' WHERE id = $1`, [a.ownerUserId]],
    ],
    ['blank user name', () => [`UPDATE users SET name = '   ' WHERE id = $1`, [a.ownerUserId]]],
    [
      'OIB with letters',
      () => [`UPDATE venues SET oib = '1234567890a' WHERE id = $1`, [a.venueId]],
    ],
    // CHAR(11) pads a short value with spaces, so the format CHECK is what stops it.
    [
      'OIB with 10 digits',
      () => [`UPDATE venues SET oib = '1234567890' WHERE id = $1`, [a.venueId]],
    ],
    ['lowercase currency', () => [`UPDATE venues SET currency = 'eur' WHERE id = $1`, [a.venueId]]],
    ['lowercase country', () => [`UPDATE venues SET country = 'hr' WHERE id = $1`, [a.venueId]]],
    [
      'uppercase venue contact email',
      () => [`UPDATE venues SET contact_email = 'Info@Example.test' WHERE id = $1`, [a.venueId]],
    ],
    [
      'business day cutoff of 1440 minutes',
      () => [`UPDATE venues SET business_day_cutoff_minutes = 1440 WHERE id = $1`, [a.venueId]],
    ],
    [
      'negative business day cutoff',
      () => [`UPDATE venues SET business_day_cutoff_minutes = -1 WHERE id = $1`, [a.venueId]],
    ],
    [
      'guest session TTL below 15 minutes',
      () => [`UPDATE venues SET guest_session_ttl_minutes = 14 WHERE id = $1`, [a.venueId]],
    ],
    [
      'guest session TTL above 24 hours',
      () => [`UPDATE venues SET guest_session_ttl_minutes = 1441 WHERE id = $1`, [a.venueId]],
    ],
    [
      'unacknowledged alert below 10 seconds',
      () => [`UPDATE venues SET unacknowledged_alert_seconds = 9 WHERE id = $1`, [a.venueId]],
    ],
    [
      'unacknowledged alert above one hour',
      () => [`UPDATE venues SET unacknowledged_alert_seconds = 3601 WHERE id = $1`, [a.venueId]],
    ],
    ['table capacity 0', () => [`UPDATE tables SET capacity = 0 WHERE id = $1`, [a.tableId]]],
    ['blank table number', () => [`UPDATE tables SET number = '' WHERE id = $1`, [a.tableId]]],
    [
      'table number with surrounding spaces',
      () => [`UPDATE tables SET number = ' 7 ' WHERE id = $1`, [a.tableId]],
    ],
    [
      'uppercase QR token hash',
      // INSERTs, not UPDATEs: a trigger makes the token of an existing code immutable.
      () => [
        `INSERT INTO qr_codes (id, venue_id, table_id, token_hash, token_prefix, status) VALUES (gen_random_uuid(), $1, $2, $3, 'abcd1234', 'REVOKED')`,
        [a.venueId, a.tableId, hash().toUpperCase()],
      ],
    ],
    // CHAR(64) pads, so a short hash is rejected by the format CHECK, not by "value too long".
    [
      'short QR token hash',
      () => [
        `INSERT INTO qr_codes (id, venue_id, table_id, token_hash, token_prefix, status) VALUES (gen_random_uuid(), $1, $2, 'abc123', 'abcd1234', 'REVOKED')`,
        [a.venueId, a.tableId],
      ],
    ],
    [
      'QR token prefix with illegal characters',
      () => [
        `INSERT INTO qr_codes (id, venue_id, table_id, token_hash, token_prefix, status) VALUES (gen_random_uuid(), $1, $2, $3, 'ab cd!', 'REVOKED')`,
        [a.venueId, a.tableId, hash()],
      ],
    ],
    [
      'ACTIVE QR code with a rotation timestamp',
      () => [`UPDATE qr_codes SET rotated_at = now() WHERE id = $1`, [a.qrCodeId]],
    ],
    [
      'ROTATED QR code without a rotation timestamp',
      () => [`UPDATE qr_codes SET status = 'ROTATED' WHERE id = $1`, [a.qrCodeId]],
    ],
    [
      'grace period on an ACTIVE QR code',
      () => [
        `UPDATE qr_codes SET grace_until = now() + interval '1 hour' WHERE id = $1`,
        [a.qrCodeId],
      ],
    ],
    [
      'grace period longer than 24 hours',
      () => [
        `UPDATE qr_codes SET status = 'ROTATED', rotated_at = now(), grace_until = now() + interval '25 hours' WHERE id = $1`,
        [a.qrCodeId],
      ],
    ],
    [
      'short guest session token hash',
      () => [
        `INSERT INTO guest_sessions (id, venue_id, table_id, qr_code_id, token_hash, expires_at, ip_hash) VALUES (gen_random_uuid(), $1, $2, $3, 'deadbeef', now() + interval '1 hour', NULL)`,
        [a.venueId, a.tableId, a.qrCodeId],
      ],
    ],
    [
      'raw IP stored instead of a hash',
      () => [
        `INSERT INTO guest_sessions (id, venue_id, table_id, qr_code_id, token_hash, expires_at, ip_hash) VALUES (gen_random_uuid(), $1, $2, $3, $4, now() + interval '1 hour', '192.168.1.10')`,
        [a.venueId, a.tableId, a.qrCodeId, hash()],
      ],
    ],
    [
      'guest session expiring before it was created',
      () => [
        `UPDATE guest_sessions SET expires_at = created_at - interval '1 second' WHERE id = $1`,
        [a.guestSessionId],
      ],
    ],
    [
      'SVG media asset',
      // INSERTs with a valid upload key, so that exactly the named rule refuses them.
      () => {
        const id = uuidv7();
        return [
          `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes) VALUES ($1, $2, $3, 'image/svg+xml', 100)`,
          [id, a.venueId, `uploads/venues/${a.venueId}/${id}`],
        ];
      },
    ],
    [
      'empty media asset',
      () => {
        const id = uuidv7();
        return [
          `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes) VALUES ($1, $2, $3, 'image/png', 0)`,
          [id, a.venueId, `uploads/venues/${a.venueId}/${id}`],
        ];
      },
    ],
    [
      'oversized media asset',
      () => {
        const id = uuidv7();
        return [
          `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes) VALUES ($1, $2, $3, 'image/png', 20971521)`,
          [id, a.venueId, `uploads/venues/${a.venueId}/${id}`],
        ];
      },
    ],
    [
      'media asset whose storage key is not its own',
      () => {
        const id = uuidv7();
        return [
          `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes) VALUES ($1, $2, $3, 'image/png', 100)`,
          [id, a.venueId, `uploads/venues/${b.venueId}/${id}`],
        ];
      },
    ],
    [
      'invitation with an uppercase email',
      () => [
        `INSERT INTO venue_invitations (id, venue_id, email, roles, token_hash, invited_by_user_id, expires_at)
         VALUES ($1, $2, 'New@Example.test', '{WAITER}', $3, $4, now() + interval '7 days')`,
        [uuidv7(), a.venueId, hash(), a.ownerUserId],
      ],
    ],
    [
      'invitation accepted without an accepting user',
      () => [
        `INSERT INTO venue_invitations (id, venue_id, email, roles, token_hash, invited_by_user_id, expires_at, accepted_at)
         VALUES ($1, $2, 'check1@example.test', '{WAITER}', $3, $4, now() + interval '7 days', now())`,
        [uuidv7(), a.venueId, hash(), a.ownerUserId],
      ],
    ],
    [
      'invitation both accepted and revoked',
      () => [
        `INSERT INTO venue_invitations (id, venue_id, email, roles, token_hash, invited_by_user_id, expires_at,
                                        accepted_at, accepted_by_user_id, revoked_at)
         VALUES ($1, $2, 'check2@example.test', '{WAITER}', $3, $4, now() + interval '7 days', now(), $4, now())`,
        [uuidv7(), a.venueId, hash(), a.ownerUserId],
      ],
    ],
    [
      'idempotency key with a malformed request hash',
      () => [
        `INSERT INTO idempotency_keys (id, venue_id, scope, key, request_hash, expires_at)
         VALUES ($1, $2, 's', 'key-00000002', 'nothex', now() + interval '1 day')`,
        [uuidv7(), a.venueId],
      ],
    ],
    [
      'idempotency key with illegal characters',
      () => [
        `INSERT INTO idempotency_keys (id, venue_id, scope, key, request_hash, expires_at)
         VALUES ($1, $2, 's', 'bad key!', $3, now() + interval '1 day')`,
        [uuidv7(), a.venueId, hash()],
      ],
    ],
    [
      'outbox event with a malformed type',
      () => [
        `INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload)
         VALUES ($1, $2, 999001, 'OrderCreated', 'order', $3, '{}')`,
        [uuidv7(), a.venueId, uuidv7()],
      ],
    ],
    [
      'outbox event with a non-object payload',
      () => [
        `INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload)
         VALUES ($1, $2, 999002, 'order.created', 'order', $3, '[]')`,
        [uuidv7(), a.venueId, uuidv7()],
      ],
    ],
    [
      'outbox event with seq 0',
      () => [
        `INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload)
         VALUES ($1, $2, 0, 'order.created', 'order', $3, '{}')`,
        [uuidv7(), a.venueId, uuidv7()],
      ],
    ],
    [
      'audit log with a malformed action',
      () => [
        `INSERT INTO audit_logs (id, venue_id, actor_type, action, entity_type) VALUES ($1, $2, 'SYSTEM', 'Bad Action', 'venue')`,
        [uuidv7(), a.venueId],
      ],
    ],
    [
      'audit log with a raw IP',
      () => [
        `INSERT INTO audit_logs (id, venue_id, actor_type, action, entity_type, ip_hash)
         VALUES ($1, $2, 'SYSTEM', 'venue.updated', 'venue', '10.0.0.1')`,
        [uuidv7(), a.venueId],
      ],
    ],
  ];

  it.each(cases)('rejects %s', async (_name, build) => {
    const [sql, params] = build();
    expect(await rejected(sql, params)).toBe(E.CHECK_VIOLATION);
  });

  it('rejects an unknown venue time zone', async () => {
    expect(
      await rejected(`UPDATE venues SET timezone = 'Europe/Atlantis' WHERE id = $1`, [a.venueId]),
    ).toBe('22023');
    await db.owner.query(`UPDATE venues SET timezone = 'Europe/Ljubljana' WHERE id = $1`, [
      b.venueId,
    ]);
    await db.owner.query(`UPDATE venues SET timezone = 'Europe/Zagreb' WHERE id = $1`, [b.venueId]);
  });

  it('rejects a token hash longer than 64 characters outright', async () => {
    expect(
      await rejected(`UPDATE qr_codes SET token_hash = $2 WHERE id = $1`, [
        a.qrCodeId,
        `${randomTokenHash()}0`,
      ]),
    ).toBe('22001');
  });

  describe('order lines', () => {
    const item = (overrides: Record<string, number>) => {
      const row = { unit: 250, qty: 2, mods: 0, line: 500, ...overrides };
      return async () => {
        const order = await insertOrder(db.owner, a);
        return db.owner.query(
          `INSERT INTO order_items (id, venue_id, order_id, product_id, product_name_snapshot,
                                    unit_price_gross, quantity, modifiers_total_gross, line_total_gross)
           VALUES ($1, $2, $3, $4, 'Espresso', $5, $6, $7, $8)`,
          [uuidv7(), a.venueId, order.orderId, a.productId, row.unit, row.qty, row.mods, row.line],
        );
      };
    };

    it.each([
      ['quantity 0', { qty: 0, line: 0 }],
      ['quantity 100', { qty: 100, line: 25000 }],
      ['negative quantity', { qty: -1, line: -250 }],
      ['negative unit price', { unit: -1, qty: 1, line: -1 }],
      ['line total that is too low', { line: 499 }],
      ['line total that is too high', { line: 501 }],
      ['line total ignoring modifiers', { mods: 30, line: 500 }],
      ['line total ignoring quantity', { qty: 3, line: 250 }],
      ['negative modifiers total', { mods: -30, line: 440 }],
      // 100000000 * 99 overflows a 32-bit integer: must be a CHECK violation, not a crash.
      ['overflowing line total', { unit: 100_000_000, qty: 99, line: 2_000_000_000 }],
    ])('rejects %s', async (_name, overrides) => {
      expect(await sqlStateOfRejection(item(overrides)())).toBe(E.CHECK_VIOLATION);
    });
  });

  describe('orders', () => {
    it.each([
      ['order number 0', { number: 0 }],
      ['negative order number', { number: -5 }],
      ['guest note longer than 280 characters', { guestNote: 'x'.repeat(281) }],
      ['empty guest note', { guestNote: '' }],
      ['negative total', { totalGross: -1 }],
    ])('rejects %s', async (_name, overrides) => {
      expect(await sqlStateOfRejection(insertOrder(db.owner, a, overrides))).toBe(
        E.CHECK_VIOLATION,
      );
    });

    it('accepts a 280-character guest note', async () => {
      await insertOrder(db.owner, a, { guestNote: 'x'.repeat(280) });
    });

    it('a cancel reason exists only on a cancelled order', async () => {
      const { orderId } = await insertOrder(db.owner, a);
      expect(
        await rejected(
          `UPDATE orders SET status = 'CONFIRMED', version = version + 1, cancel_reason = 'why' WHERE id = $1`,
          [orderId],
        ),
      ).toBe(E.CHECK_VIOLATION);
    });

    it('an acknowledging user needs an acknowledgement time', async () => {
      const { orderId } = await insertOrder(db.owner, a);
      expect(
        await rejected(
          `UPDATE orders SET status = 'CONFIRMED', version = version + 1, acknowledged_by_user_id = $2 WHERE id = $1`,
          [orderId, a.waiterUserId],
        ),
      ).toBe(E.CHECK_VIOLATION);
    });
  });

  describe('order status history', () => {
    const history = async (columns: Record<string, unknown>) => {
      const order = await insertOrder(db.owner, a);
      const row: Record<string, unknown> = {
        id: uuidv7(),
        venue_id: a.venueId,
        order_id: order.orderId,
        from_status: 'PENDING',
        to_status: 'CONFIRMED',
        actor_type: 'STAFF',
        actor_user_id: a.waiterUserId,
        actor_guest_session_id: null,
        reason: null,
        ...columns,
      };
      const names = Object.keys(row);
      return db.owner.query(
        `INSERT INTO order_status_history (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
        Object.values(row),
      );
    };

    it('accepts a valid staff transition, guest creation and system transition', async () => {
      await history({});
      await history({
        from_status: null,
        to_status: 'PENDING',
        actor_type: 'GUEST',
        actor_user_id: null,
        actor_guest_session_id: a.guestSessionId,
      });
      await history({ actor_type: 'SYSTEM', actor_user_id: null });
    });

    it.each([
      ['a transition the state machine forbids', { from_status: 'PENDING', to_status: 'READY' }],
      [
        'a transition out of a terminal status',
        { from_status: 'DELIVERED', to_status: 'CANCELLED' },
      ],
      ['a self transition', { from_status: 'CONFIRMED', to_status: 'CONFIRMED' }],
      ['a creation row that is not PENDING', { from_status: null, to_status: 'CONFIRMED' }],
      ['a move back to PENDING', { from_status: 'CONFIRMED', to_status: 'PENDING' }],
      ['a STAFF actor without a user', { actor_user_id: null }],
      ['a SYSTEM actor with a user', { actor_type: 'SYSTEM' }],
      ['a GUEST actor without a session', { actor_type: 'GUEST', actor_user_id: null }],
      ['a blank reason', { reason: '   ' }],
    ])('rejects %s', async (_name, columns) => {
      expect(await sqlStateOfRejection(history(columns))).toBe(E.CHECK_VIOLATION);
    });

    it('rejects a GUEST actor that also names a user', async () => {
      expect(
        await sqlStateOfRejection(
          history({ actor_type: 'GUEST', actor_guest_session_id: a.guestSessionId }),
        ),
      ).toBe(E.CHECK_VIOLATION);
    });
  });
});

describe('order creation rules', () => {
  it.each(ORDER_STATUSES.filter((status) => status !== 'PENDING'))(
    'an order cannot be born %s',
    async (status) => {
      expect(await sqlStateOfRejection(insertOrder(db.owner, a, { status }))).toBe(
        E.INVALID_INITIAL_ORDER,
      );
    },
  );

  it('an order cannot be born with a version other than 0', async () => {
    expect(await sqlStateOfRejection(insertOrder(db.owner, a, { version: 1 }))).toBe(
      E.INVALID_INITIAL_ORDER,
    );
  });

  it('an order cannot be born acknowledged or cancelled', async () => {
    const insert = (column: string, value: string) =>
      db.owner.query(
        `INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number, currency, total_gross, ${column})
         VALUES ($1, $2, $3, $4, '2026-10-06', next_order_number($2, '2026-10-06'), 'EUR', 0, ${value})`,
        [uuidv7(), a.venueId, a.tableId, a.guestSessionId],
      );
    expect(await sqlStateOfRejection(insert('acknowledged_at', 'now()'))).toBe(
      E.INVALID_INITIAL_ORDER,
    );
    // The CHECK (reason only when CANCELLED) and the trigger both refuse this; the trigger fires first.
    expect(await sqlStateOfRejection(insert('cancel_reason', `'x'`))).toBe(E.INVALID_INITIAL_ORDER);
  });

  it('the order currency must be the venue currency', async () => {
    expect(await sqlStateOfRejection(insertOrder(db.owner, a, { currency: 'USD' }))).toBe(
      E.INVALID_INITIAL_ORDER,
    );
  });
});

describe('order totals are verified at commit', () => {
  it('rejects an order without items', async () => {
    expect(
      await rejected(
        `INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number, currency, total_gross)
         VALUES ($1, $2, $3, $4, '2026-10-06', next_order_number($2, '2026-10-06'), 'EUR', 0)`,
        [uuidv7(), a.venueId, a.tableId, a.guestSessionId],
      ),
    ).toBe(E.TOTALS_MISMATCH);
  });

  it.each([
    ['lower', 249],
    ['higher', 251],
  ])('rejects an order whose total is %s than the sum of its lines', async (_name, total) => {
    expect(await sqlStateOfRejection(insertOrder(db.owner, a, { totalGross: total }))).toBe(
      E.TOTALS_MISMATCH,
    );
  });

  it('rejects adding a line to an existing order (the total would no longer match)', async () => {
    const order = await insertOrder(db.owner, a);
    expect(
      await rejected(
        `INSERT INTO order_items (id, venue_id, order_id, product_id, product_name_snapshot,
                                  unit_price_gross, quantity, line_total_gross)
         VALUES ($1, $2, $3, $4, 'Espresso', 250, 1, 250)`,
        [uuidv7(), a.venueId, order.orderId, a.productId],
      ),
    ).toBe(E.TOTALS_MISMATCH);
  });

  async function orderWithModifier(
    modifiersTotal: number,
    modifierDelta: number | null,
  ): Promise<void> {
    const client = await db.owner.connect();
    const orderId = uuidv7();
    const itemId = uuidv7();
    const lineTotal = (250 + modifiersTotal) * 2;
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number, currency, total_gross)
         VALUES ($1, $2, $3, $4, '2026-10-06', next_order_number($2, '2026-10-06'), 'EUR', $5)`,
        [orderId, a.venueId, a.tableId, a.guestSessionId, lineTotal],
      );
      await client.query(
        `INSERT INTO order_items (id, venue_id, order_id, product_id, product_name_snapshot,
                                  unit_price_gross, quantity, modifiers_total_gross, line_total_gross)
         VALUES ($1, $2, $3, $4, 'Espresso', 250, 2, $5, $6)`,
        [itemId, a.venueId, orderId, a.productId, modifiersTotal, lineTotal],
      );
      if (modifierDelta !== null) {
        await client.query(
          `INSERT INTO order_item_modifiers (id, venue_id, order_item_id, modifier_id, name_snapshot, price_delta_gross)
           VALUES ($1, $2, $3, $4, 'Zobeno mlijeko', $5)`,
          [uuidv7(), a.venueId, itemId, a.modifierId, modifierDelta],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  it('accepts an order whose line includes its modifier', async () => {
    await orderWithModifier(30, 30);
  });

  it('rejects a line whose modifiers total has no modifier rows', async () => {
    expect(await sqlStateOfRejection(orderWithModifier(30, null))).toBe(E.TOTALS_MISMATCH);
  });

  it('rejects a line whose modifiers total differs from its modifier rows', async () => {
    expect(await sqlStateOfRejection(orderWithModifier(30, 40))).toBe(E.TOTALS_MISMATCH);
    expect(await sqlStateOfRejection(orderWithModifier(0, 30))).toBe(E.TOTALS_MISMATCH);
  });

  it('the same modifier cannot be selected twice on one line', async () => {
    const client = await db.owner.connect();
    try {
      await client.query('BEGIN');
      const order = await insertOrder(client, a);
      const add = () =>
        client.query(
          `INSERT INTO order_item_modifiers (id, venue_id, order_item_id, modifier_id, name_snapshot, price_delta_gross)
           VALUES ($1, $2, $3, $4, 'X', 0)`,
          [uuidv7(), a.venueId, order.itemId, a.modifierId],
        );
      await add();
      expect(await sqlStateOfRejection(add())).toBe(E.UNIQUE_VIOLATION);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('order state machine in the database mirrors @tableflow/shared', () => {
  const pairs = ORDER_STATUSES.flatMap((from) =>
    ORDER_STATUSES.filter((to) => to !== from).map((to): [OrderStatus, OrderStatus] => [from, to]),
  );

  it('tf_order_transition_allowed() equals canTransition() for all 36 pairs', async () => {
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        const result = await db.owner.query<{ allowed: boolean }>(
          `SELECT tf_order_transition_allowed($1::order_status, $2::order_status) AS allowed`,
          [from, to],
        );
        expect(result.rows[0]?.allowed, `${from} -> ${to}`).toBe(canTransition(from, to));
      }
    }
  });

  it.each(pairs)('UPDATE %s -> %s behaves as the shared state machine says', async (from, to) => {
    const { orderId, version } = await orderIn(from);
    // Always supply a reason and a code so that only the transition itself is under test.
    const attempt = db.owner.query(
      `UPDATE orders SET status = $2::order_status, version = $3, cancel_reason = $4,
                         cancel_reason_code = $5
        WHERE id = $1`,
      [
        orderId,
        to,
        version + 1,
        to === 'CANCELLED' ? 'test reason' : null,
        to === 'CANCELLED' ? 'ASK_STAFF' : null,
      ],
    );

    if (canTransition(from, to)) {
      expect((await attempt).rowCount).toBe(1);
      const row = await db.owner.query<{ status: string; version: number }>(
        `SELECT status, version FROM orders WHERE id = $1`,
        [orderId],
      );
      expect(row.rows[0]).toEqual({ status: to, version: version + 1 });
    } else {
      const expected = isTerminal(from) ? E.ORDER_TERMINAL : E.INVALID_ORDER_TRANSITION;
      expect(await sqlStateOfRejection(attempt)).toBe(expected);
      const row = await db.owner.query<{ status: string }>(
        `SELECT status FROM orders WHERE id = $1`,
        [orderId],
      );
      expect(row.rows[0]?.status).toBe(from);
    }
  });

  it.each(ORDER_STATUSES.filter((status) => canTransition(status, 'CANCELLED')))(
    'cancelling from %s requires a reason exactly when requiresReason() says so',
    async (from) => {
      for (const reason of [null, '', '   ']) {
        const { orderId, version } = await orderIn(from);
        const attempt = db.owner.query(
          `UPDATE orders SET status = 'CANCELLED', version = $2, cancel_reason = $3,
                             cancel_reason_code = 'ASK_STAFF'
            WHERE id = $1`,
          [orderId, version + 1, reason],
        );
        if (requiresReason(from, 'CANCELLED')) {
          expect(await sqlStateOfRejection(attempt)).toBe(E.CANCEL_REASON_REQUIRED);
        } else if (reason === null) {
          expect((await attempt).rowCount).toBe(1);
        } else {
          // A blank reason is never stored, even where a reason is optional.
          expect(await sqlStateOfRejection(attempt)).toBe(E.CHECK_VIOLATION);
        }
      }
      const { orderId, version } = await orderIn(from);
      expect(
        await transitionOrder(db.owner, orderId, from, 'CANCELLED', version, 'Gost je otišao'),
      ).toBe(1);
    },
  );
});

describe('the reason code a guest is told (A-201)', () => {
  /** null when the statement succeeds, else its SQLSTATE. */
  const outcome = async (promise: Promise<unknown>): Promise<string | null> => {
    try {
      await promise;
      return null;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string') return code;
      throw error;
    }
  };

  const cancel = async (
    from: OrderStatus,
    code: string | null,
    reason: string | null,
  ): Promise<string | null> => {
    const { orderId, version } = await orderIn(from);
    return outcome(
      db.owner.query(
        `UPDATE orders SET status = 'CANCELLED', version = $2, cancel_reason = $3, cancel_reason_code = $4
          WHERE id = $1`,
        [orderId, version + 1, reason, code],
      ),
    );
  };

  it('the CHECKs list exactly CANCEL_REASON_CODES', async () => {
    const result = await db.owner.query<{ name: string; def: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname IN ('orders_cancel_reason_code_valid', 'order_status_history_reason_code_valid')`,
    );
    expect(result.rows).toHaveLength(2);
    for (const row of result.rows) {
      const listed = [...row.def.matchAll(/'([A-Z_]+)'::text/g)].map((match) => match[1]);
      expect(listed.filter((code) => code !== 'CANCELLED').sort(), row.name).toEqual(
        [...CANCEL_REASON_CODES].sort(),
      );
    }
  });

  it.each(CANCEL_REASON_CODES)('stores %s when rejecting and when cancelling', async (code) => {
    expect(await cancel('PENDING', code, 'Interna napomena')).toBeNull();
    expect(await cancel('CONFIRMED', code, 'Interna napomena')).toBeNull();
  });

  it('a code other than OTHER needs no text when rejecting', async () => {
    expect(await cancel('PENDING', 'SOLD_OUT', null)).toBeNull();
    // An accepted order still needs the text (A-04), whatever the code.
    expect(await cancel('CONFIRMED', 'SOLD_OUT', null)).toBe(E.CANCEL_REASON_REQUIRED);
  });

  it('OTHER always needs the staff text, rejecting or cancelling', async () => {
    expect(await cancel('PENDING', 'OTHER', null)).toBe(E.CHECK_VIOLATION);
    expect(await cancel('CONFIRMED', 'OTHER', null)).toBe(E.CANCEL_REASON_REQUIRED);
    expect(await cancel('READY', 'OTHER', null)).toBe(E.CANCEL_REASON_REQUIRED);
  });

  it('refuses an unknown code, and a code on an order that is not cancelled', async () => {
    expect(await cancel('PENDING', 'KITCHEN_CLOSED', 'x y z')).toBe(E.CHECK_VIOLATION);
    expect(await cancel('PENDING', 'sold_out', null)).toBe(E.CHECK_VIOLATION);
    const { orderId } = await insertOrder(db.owner, a);
    expect(
      await rejected(
        `UPDATE orders SET status = 'CONFIRMED', version = version + 1, cancel_reason_code = 'SOLD_OUT' WHERE id = $1`,
        [orderId],
      ),
    ).toBe(E.CHECK_VIOLATION);
  });

  it('CONTRACT: a cancellation without a code is TF018, from every status that can be cancelled', async () => {
    expect(await cancel('PENDING', null, null)).toBe(E.CANCEL_REASON_CODE_REQUIRED);
    expect(await cancel('PENDING', null, 'Gost je otišao')).toBe(E.CANCEL_REASON_CODE_REQUIRED);
    for (const from of ['CONFIRMED', 'IN_PREPARATION', 'READY'] as const) {
      expect(await cancel(from, null, 'Nema mlijeka')).toBe(E.CANCEL_REASON_CODE_REQUIRED);
      expect(await cancel(from, 'SOLD_OUT', 'Nema mlijeka')).toBeNull();
    }
    // Any other step needs no code.
    const { orderId, version } = await orderIn('PENDING');
    expect(await transitionOrder(db.owner, orderId, 'PENDING', 'CONFIRMED', version)).toBe(1);
  });

  it('CONTRACT: a rule of the transition, not of the row: no CHECK forbids an old cancellation without a code', async () => {
    const checks = await db.owner.query<{ name: string; definition: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS definition
         FROM pg_constraint WHERE conrelid = 'orders'::regclass AND contype = 'c'`,
    );
    const onCode = checks.rows.filter((row) => row.definition.includes('cancel_reason_code'));
    expect(onCode.map((row) => row.name).sort()).toEqual([
      'orders_cancel_reason_code_valid',
      'orders_cancel_reason_other_needs_text',
    ]);
    for (const row of onCode) expect(row.definition).not.toMatch(/cancel_reason_code IS NOT NULL/);
  });

  it('the history row follows the same rules', async () => {
    const { orderId } = await insertOrder(db.owner, a);
    const history = (to: string, code: string | null, reason: string | null) =>
      outcome(
        db.owner.query(
          `INSERT INTO order_status_history (id, venue_id, order_id, from_status, to_status, actor_type, actor_user_id, reason, reason_code)
           VALUES ($1, $2, $3, 'PENDING', $4::order_status, 'STAFF', $5, $6, $7)`,
          [uuidv7(), a.venueId, orderId, to, a.waiterUserId, reason, code],
        ),
      );
    expect(await history('CANCELLED', 'DUPLICATE', null)).toBeNull();
    expect(await history('CANCELLED', 'OTHER', 'Gost je otišao')).toBeNull();
    expect(await history('CANCELLED', 'OTHER', null)).toBe(E.CHECK_VIOLATION);
    expect(await history('CANCELLED', 'KITCHEN_CLOSED', null)).toBe(E.CHECK_VIOLATION);
    expect(await history('CONFIRMED', 'SOLD_OUT', null)).toBe(E.CHECK_VIOLATION);
  });

  it('a cancelled order keeps its code: it can no longer change', async () => {
    const { orderId, version } = await orderIn('PENDING');
    await db.owner.query(
      `UPDATE orders SET status = 'CANCELLED', version = $2, cancel_reason_code = 'SOLD_OUT' WHERE id = $1`,
      [orderId, version + 1],
    );
    expect(
      await rejected(
        `UPDATE orders SET version = version + 1, cancel_reason_code = 'DUPLICATE' WHERE id = $1`,
        [orderId],
      ),
    ).toBe(E.ORDER_TERMINAL);
  });
});

describe('compare-and-swap on orders.version', () => {
  it.each([
    ['without bumping the version', 0],
    ['skipping a version', 2],
    ['going backwards', -1],
  ])('rejects an update %s', async (_name, newVersion) => {
    const { orderId } = await insertOrder(db.owner, a);
    expect(
      await rejected(`UPDATE orders SET status = 'CONFIRMED', version = $2 WHERE id = $1`, [
        orderId,
        newVersion,
      ]),
    ).toBe(E.VERSION_CONFLICT);
  });

  it('rejects an update that does not mention the version at all', async () => {
    const { orderId } = await insertOrder(db.owner, a);
    expect(await rejected(`UPDATE orders SET status = 'CONFIRMED' WHERE id = $1`, [orderId])).toBe(
      E.VERSION_CONFLICT,
    );
    expect(
      await rejected(`UPDATE orders SET acknowledged_at = now() WHERE id = $1`, [orderId]),
    ).toBe(E.VERSION_CONFLICT);
  });

  it('a stale compare-and-swap updates nothing', async () => {
    const { orderId } = await insertOrder(db.owner, a);
    expect(await transitionOrder(db.owner, orderId, 'PENDING', 'CONFIRMED', 0)).toBe(1);
    expect(await transitionOrder(db.owner, orderId, 'PENDING', 'CONFIRMED', 0)).toBe(0); // stale
    expect(await transitionOrder(db.owner, orderId, 'CONFIRMED', 'IN_PREPARATION', 0)).toBe(0); // stale version
    expect(await transitionOrder(db.owner, orderId, 'CONFIRMED', 'IN_PREPARATION', 1)).toBe(1);
  });

  it('a non-terminal order may be updated without a status change (e.g. acknowledgement)', async () => {
    const { orderId } = await insertOrder(db.owner, a);
    const result = await db.owner.query(
      `UPDATE orders SET acknowledged_at = now(), acknowledged_by_user_id = $2, version = version + 1 WHERE id = $1`,
      [orderId, a.waiterUserId],
    );
    expect(result.rowCount).toBe(1);
  });

  it('an acknowledgement cannot be rewritten', async () => {
    const { orderId } = await insertOrder(db.owner, a);
    await db.owner.query(
      `UPDATE orders SET status = 'CONFIRMED', acknowledged_at = now(), acknowledged_by_user_id = $2,
                         version = version + 1 WHERE id = $1`,
      [orderId, a.waiterUserId],
    );
    expect(
      await rejected(
        `UPDATE orders SET acknowledged_by_user_id = $2, version = version + 1 WHERE id = $1`,
        [orderId, a.secondWaiterUserId],
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
    expect(
      await rejected(
        `UPDATE orders SET acknowledged_at = now() + interval '1 hour', version = version + 1 WHERE id = $1`,
        [orderId],
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
  });
});

describe('immutable order columns', () => {
  it.each([
    ['id', `'0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07'`],
    [
      'table_id',
      `(SELECT id FROM tables WHERE venue_id = orders.venue_id AND id <> orders.table_id LIMIT 1)`,
    ],
    [
      'guest_session_id',
      `(SELECT id FROM guest_sessions WHERE venue_id = orders.venue_id AND id <> orders.guest_session_id LIMIT 1)`,
    ],
    ['business_date', `business_date + 1`],
    ['number', `number + 1000`],
    ['total_gross', `total_gross + 1`],
    ['currency', `'USD'`],
    ['guest_note', `'changed'`],
    ['created_at', `created_at - interval '1 day'`],
  ])('%s cannot change', async (column, expression) => {
    const { orderId } = await insertOrder(db.owner, a);
    expect(
      await rejected(
        `UPDATE orders SET ${column} = ${expression}, version = version + 1 WHERE id = $1`,
        [orderId],
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it('venue_id cannot change', async () => {
    const { orderId } = await insertOrder(db.owner, a);
    expect(
      await rejected(`UPDATE orders SET venue_id = $2, version = version + 1 WHERE id = $1`, [
        orderId,
        b.venueId,
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
  });
});

describe('terminal orders are frozen', () => {
  it.each(['DELIVERED', 'CANCELLED'] as const)('%s: nothing can be updated', async (status) => {
    const { orderId, version } = await orderIn(status);
    const attempts = [
      `UPDATE orders SET version = ${version + 1} WHERE id = $1`,
      `UPDATE orders SET updated_at = now(), version = ${version + 1} WHERE id = $1`,
      `UPDATE orders SET acknowledged_at = now(), version = ${version + 1} WHERE id = $1`,
      `UPDATE orders SET status = 'PENDING', version = ${version + 1} WHERE id = $1`,
      `UPDATE orders SET status = '${status}', version = ${version + 1} WHERE id = $1`,
    ];
    for (const sql of attempts) {
      expect(await rejected(sql, [orderId]), sql).toBe(E.ORDER_TERMINAL);
    }
  });
});

describe('append-only tables', () => {
  let orderId: string;
  let auditId: string;

  beforeAll(async () => {
    const client = await db.owner.connect();
    try {
      await client.query('BEGIN');
      orderId = uuidv7();
      const itemId = uuidv7();
      await client.query(
        `INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number, currency, total_gross)
         VALUES ($1, $2, $3, $4, '2026-10-06', next_order_number($2, '2026-10-06'), 'EUR', 280)`,
        [orderId, a.venueId, a.tableId, a.guestSessionId],
      );
      await client.query(
        `INSERT INTO order_items (id, venue_id, order_id, product_id, product_name_snapshot,
                                  unit_price_gross, quantity, modifiers_total_gross, line_total_gross)
         VALUES ($1, $2, $3, $4, 'Espresso', 250, 1, 30, 280)`,
        [itemId, a.venueId, orderId, a.productId],
      );
      await client.query(
        `INSERT INTO order_item_modifiers (id, venue_id, order_item_id, modifier_id, name_snapshot, price_delta_gross)
         VALUES ($1, $2, $3, $4, 'Zobeno mlijeko', 30)`,
        [uuidv7(), a.venueId, itemId, a.modifierId],
      );
      await client.query(
        `INSERT INTO order_status_history (id, venue_id, order_id, to_status, actor_type, actor_guest_session_id)
         VALUES ($1, $2, $3, 'PENDING', 'GUEST', $4)`,
        [uuidv7(), a.venueId, orderId, a.guestSessionId],
      );
      auditId = uuidv7();
      await client.query(
        `INSERT INTO audit_logs (id, venue_id, actor_type, action, entity_type, entity_id)
         VALUES ($1, $2, 'GUEST', 'order.created', 'order', $3)`,
        [auditId, a.venueId, orderId],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  const tables: [string, string][] = [
    ['audit_logs', `action = 'order.tampered'`],
    ['order_items', `product_name_snapshot = 'tampered'`],
    ['order_item_modifiers', `name_snapshot = 'tampered'`],
    ['order_status_history', `reason = 'tampered'`],
  ];

  it.each(tables)('%s: UPDATE is refused even for the owner role', async (table, assignment) => {
    expect(await rejected(`UPDATE ${table} SET ${assignment}`)).toBe(E.APPEND_ONLY);
  });

  it.each(tables)('%s: DELETE is refused even for the owner role', async (table) => {
    expect(await rejected(`DELETE FROM ${table}`)).toBe(E.APPEND_ONLY);
  });

  it.each(tables)('%s: TRUNCATE is refused even for the owner role', async (table) => {
    // Without CASCADE, PostgreSQL may refuse earlier because another table
    // references this one (0A000); either way nothing is truncated.
    expect([E.APPEND_ONLY, '0A000']).toContain(await rejected(`TRUNCATE ${table}`));
    expect(await rejected(`TRUNCATE ${table} CASCADE`)).toBe(E.APPEND_ONLY);
  });

  it('TRUNCATE of a parent cannot wipe append-only children through CASCADE', async () => {
    expect(await rejected(`TRUNCATE orders CASCADE`)).toBe(E.APPEND_ONLY);
    expect(await rejected(`TRUNCATE venues CASCADE`)).toBe(E.APPEND_ONLY);
  });

  it('the rows are still there and unchanged', async () => {
    const audit = await db.owner.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE id = $1`,
      [auditId],
    );
    expect(audit.rows[0]?.action).toBe('order.created');
    const items = await db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM order_items WHERE order_id = $1`,
      [orderId],
    );
    expect(items.rows[0]?.n).toBe('1');
  });
});

describe('deletes are restricted, never cascaded', () => {
  it('every foreign key is ON DELETE RESTRICT and ON UPDATE RESTRICT', async () => {
    const result = await db.owner.query<{ name: string; del: string; upd: string }>(`
      SELECT conname AS name, confdeltype AS del, confupdtype AS upd
      FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE c.contype = 'f' AND n.nspname = 'public'`);
    expect(result.rows.length).toBeGreaterThanOrEqual(34);
    expect(result.rows.filter((row) => row.del !== 'r' || row.upd !== 'r')).toEqual([]);
  });

  it.each([
    ['a venue with data', () => [`DELETE FROM venues WHERE id = $1`, a.venueId]],
    ['a user with a membership', () => [`DELETE FROM users WHERE id = $1`, a.ownerUserId]],
    ['a table with QR codes', () => [`DELETE FROM tables WHERE id = $1`, a.tableId]],
    ['a QR code with guest sessions', () => [`DELETE FROM qr_codes WHERE id = $1`, a.qrCodeId]],
    ['a category with products', () => [`DELETE FROM categories WHERE id = $1`, a.categoryId]],
    [
      'a media asset used by a product',
      () => [`DELETE FROM media_assets WHERE id = $1`, a.mediaAssetId],
    ],
    [
      'a modifier group with modifiers',
      () => [`DELETE FROM modifier_groups WHERE id = $1`, a.modifierGroupId],
    ],
  ] as [string, () => [string, string]][])('cannot delete %s', async (_name, build) => {
    const [sql, id] = build();
    expect(await rejected(sql, [id])).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  it('cannot delete a product, modifier, guest session or order that an order references', async () => {
    const order = await insertOrder(db.owner, a);
    expect(await rejected(`DELETE FROM products WHERE id = $1`, [a.productId])).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );
    expect(await rejected(`DELETE FROM guest_sessions WHERE id = $1`, [a.guestSessionId])).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );
    expect(await rejected(`DELETE FROM orders WHERE id = $1`, [order.orderId])).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );
    expect(await rejected(`DELETE FROM modifiers WHERE id = $1`, [a.modifierId])).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );
  });
});

describe('structure', () => {
  it('every foreign key is supported by an index', async () => {
    // An index supports a foreign key when its leading columns are exactly the
    // key columns (any order), or - for a composite (venue_id, x) key - when it
    // leads with x, which is a globally unique id.
    const result = await db.owner.query<{ name: string; columns: string[]; indexes: string[][] }>(`
      SELECT c.conname AS name,
             (SELECT array_agg(a.attname::text ORDER BY k.ord)
                FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS columns,
             ARRAY(
               SELECT to_jsonb(ARRAY(
                        SELECT a.attname::text
                        FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                        JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
                        ORDER BY k.ord))
               FROM pg_index x WHERE x.indrelid = c.conrelid AND x.indpred IS NULL
             ) AS indexes
      FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE c.contype = 'f' AND n.nspname = 'public'
      ORDER BY 1`);

    const unsupported = result.rows.filter((fk) => {
      const key = [...fk.columns].sort().join(',');
      return !fk.indexes.some((index) => {
        const leading = index.slice(0, fk.columns.length).sort().join(',');
        if (leading === key) return true;
        const nonTenant = fk.columns.filter((column) => column !== 'venue_id');
        return fk.columns.length === 2 && nonTenant.length === 1 && index[0] === nonTenant[0];
      });
    });
    expect(unsupported.map((fk) => fk.name)).toEqual([]);
  });

  it('updated_at is maintained by the database regardless of what the client sends', async () => {
    const before = await db.owner.query<{ updated_at: Date }>(
      `UPDATE products SET updated_at = '2000-01-01T00:00:00Z' WHERE id = $1 RETURNING updated_at`,
      [b.productId],
    );
    expect(before.rows[0]?.updated_at.getUTCFullYear()).toBeGreaterThanOrEqual(2026);
  });

  it('the counters start at 1 and increase by exactly 1', async () => {
    const venueId = uuidv7();
    await db.owner.query(`INSERT INTO venues (id, name) VALUES ($1, 'Counter venue')`, [venueId]);
    const seqs: string[] = [];
    const numbers: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const seq = await db.owner.query<{ seq: string }>(`SELECT next_venue_event_seq($1) AS seq`, [
        venueId,
      ]);
      const num = await db.owner.query<{ num: number }>(
        `SELECT next_order_number($1, '2026-10-06') AS num`,
        [venueId],
      );
      seqs.push(seq.rows[0]?.seq ?? '');
      numbers.push(num.rows[0]?.num ?? -1);
    }
    expect(seqs).toEqual(['1', '2', '3']);
    expect(numbers).toEqual([1, 2, 3]);
    const nextDay = await db.owner.query<{ num: number }>(
      `SELECT next_order_number($1, '2026-10-07') AS num`,
      [venueId],
    );
    expect(nextDay.rows[0]?.num).toBe(1); // numbering restarts every business day
  });
});
