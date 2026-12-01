import { uuidv7 } from '@tableflow/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createAuthFixture,
  createTestDatabase,
  createVenueFixture,
  inContext,
  inRolledBackContext,
  insertOrder,
  randomTokenHash,
  sqlStateOfRejection,
  transitionOrder,
} from '../src/testing/index.ts';

/**
 * Everything here runs as the REAL runtime role (`tableflow_app`) through
 * `db.app`. The owner pool is used only to prepare fixtures and to verify.
 */

let db: TestDatabase;
let a: VenueFixture;
let b: VenueFixture;
let platformAdminId: string;
let orderA: string;
let orderB: string;

const PERMISSION_DENIED = '42501';

const TENANT_TABLES = [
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
  'order_items',
  'order_item_notes',
  'order_item_modifiers',
  'order_status_history',
  'idempotency_keys',
  'venue_event_counters',
  'order_number_counters',
  'outbox_events',
  'audit_logs',
  'order_escalations',
  'analytics_dirty_days',
  'analytics_daily',
  'analytics_hourly',
  'analytics_products',
  'floor_plans',
  'floor_plan_revisions',
  'floor_plan_revision_tables',
  'menu_versions',
  // A-205: the features a venue has (read only; written by the platform's functions).
  'venue_features',
  // A-205 phase 2e: paired kitchen tablets and their one-time pairing links.
  'venue_devices',
  'device_pairings',
] as const;

/** Belong to a user, not to a venue: scoped with user_id = app_user_id(). */
const AUTH_TABLES = [
  'user_credentials',
  'user_sessions',
  'mfa_factors',
  'mfa_recovery_codes',
  'password_reset_tokens',
  'security_notifications',
] as const;

/** The platform's catalogue (A-194): no venue; a platform administrator's only. */
const CATALOG_TABLES = ['catalog_categories', 'catalog_images', 'catalog_items'] as const;

const ALL_TABLES = [
  'users',
  'venues',
  ...TENANT_TABLES,
  ...AUTH_TABLES,
  ...CATALOG_TABLES,
] as const;

let catalogItemId: string;

/** Puts at least one row into EVERY tenant table of the venue. */
async function populate(f: VenueFixture): Promise<string> {
  const client = await db.owner.connect();
  const orderId = uuidv7();
  const itemId = uuidv7();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number, currency, total_gross)
       VALUES ($1, $2, $3, $4, '2026-10-06', next_order_number($2, '2026-10-06'), 'EUR', 280)`,
      [orderId, f.venueId, f.tableId, f.guestSessionId],
    );
    await client.query(
      `INSERT INTO order_items (id, venue_id, order_id, product_id, product_name_snapshot,
                                unit_price_gross, quantity, modifiers_total_gross, line_total_gross)
       VALUES ($1, $2, $3, $4, 'Espresso', 250, 1, 30, 280)`,
      [itemId, f.venueId, orderId, f.productId],
    );
    await client.query(
      `INSERT INTO order_item_modifiers (id, venue_id, order_item_id, modifier_id, name_snapshot, price_delta_gross)
       VALUES ($1, $2, $3, $4, 'Zobeno mlijeko', 30)`,
      [uuidv7(), f.venueId, itemId, f.modifierId],
    );
    await client.query(
      `INSERT INTO order_item_notes (id, venue_id, order_item_id, note) VALUES ($1, $2, $3, 'Bez šećera')`,
      [uuidv7(), f.venueId, itemId],
    );
    await client.query(
      `INSERT INTO order_status_history (id, venue_id, order_id, to_status, actor_type, actor_guest_session_id)
       VALUES ($1, $2, $3, 'PENDING', 'GUEST', $4)`,
      [uuidv7(), f.venueId, orderId, f.guestSessionId],
    );
    await client.query(
      `INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload)
       VALUES ($1, $2, next_venue_event_seq($2), 'order.created', 'order', $3, '{}')`,
      [uuidv7(), f.venueId, orderId],
    );
    await client.query(
      `INSERT INTO audit_logs (id, venue_id, actor_type, action, entity_type, entity_id)
       VALUES ($1, $2, 'GUEST', 'order.created', 'order', $3)`,
      [uuidv7(), f.venueId, orderId],
    );
    await client.query(
      `INSERT INTO order_escalations (order_id, venue_id, escalated_at) VALUES ($1, $2, now())`,
      [orderId, f.venueId],
    );
    await client.query(
      `INSERT INTO idempotency_keys (id, venue_id, scope, key, request_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + interval '1 day')`,
      [
        uuidv7(),
        f.venueId,
        `guest-session:${f.guestSessionId}:order.create`,
        uuidv7(),
        randomTokenHash(),
      ],
    );
    await client.query(
      `INSERT INTO venue_invitations (id, venue_id, email, role, token_hash, invited_by_user_id, expires_at)
       VALUES ($1, $2, $3, 'WAITER', $4, $5, now() + interval '7 days')`,
      [uuidv7(), f.venueId, `invite-${uuidv7()}@example.test`, randomTokenHash(), f.ownerUserId],
    );
    const floorPlanId = uuidv7();
    const revisionId = uuidv7();
    await client.query(`INSERT INTO floor_plans (id, venue_id, name) VALUES ($1, $2, 'Unutra')`, [
      floorPlanId,
      f.venueId,
    ]);
    await client.query(
      `INSERT INTO floor_plan_revisions (id, venue_id, floor_plan_id, kind, document, created_by_user_id)
       VALUES ($1, $2, $3, 'DRAFT', '{}', $4)`,
      [revisionId, f.venueId, floorPlanId, f.ownerUserId],
    );
    await client.query(
      `INSERT INTO floor_plan_revision_tables (venue_id, revision_id, table_id, element_id)
       VALUES ($1, $2, $3, $4)`,
      [f.venueId, revisionId, f.tableId, uuidv7()],
    );
    await client.query(`INSERT INTO venue_features (venue_id, feature) VALUES ($1, 'allergens')`, [
      f.venueId,
    ]);
    const deviceId = uuidv7();
    await client.query(
      `INSERT INTO venue_devices (id, venue_id, name, created_by_user_id) VALUES ($1, $2, 'Kuhinja', $3)`,
      [deviceId, f.venueId, f.ownerUserId],
    );
    await client.query(
      `INSERT INTO device_pairings (id, venue_id, device_id, token_hash, expires_at, created_by_user_id)
       VALUES ($1, $2, $3, $4, now() + interval '5 minutes', $5)`,
      [uuidv7(), f.venueId, deviceId, randomTokenHash(), f.ownerUserId],
    );
    await client.query('COMMIT');
    return orderId;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

const count = async (
  client: Pick<pg.PoolClient, 'query'>,
  table: string,
  where = 'true',
): Promise<number> => {
  const result = await client.query<{ n: string }>(
    `SELECT count(*) AS n FROM ${table} WHERE ${where}`,
  );
  return Number(result.rows[0]?.n);
};

beforeAll(async () => {
  db = await createTestDatabase('rls');
  a = await createVenueFixture(db.owner, 'A');
  b = await createVenueFixture(db.owner, 'B');
  orderA = await populate(a);
  orderB = await populate(b);
  // The analytics of both venues (the worker's function, called as owner)...
  for (;;) {
    const result = await db.owner.query<{ outcome: string }>(
      'SELECT worker_analytics_rollup_day() AS outcome',
    );
    if (result.rows[0]?.outcome !== 'computed') break;
  }
  // A product row needs an accepted order; the populated orders stay PENDING,
  // which the tests below rely on.
  for (const f of [a, b]) {
    await db.owner.query(
      `INSERT INTO analytics_products (venue_id, business_date, product_id, product_name, quantity, total_gross)
       VALUES ($1, '2026-10-06', $2, 'Espresso', 1, 280)`,
      [f.venueId, f.productId],
    );
  }
  // ...and one day of each still marked.
  for (const venueId of [a.venueId, b.venueId]) {
    await db.owner.query(
      `INSERT INTO analytics_dirty_days (venue_id, business_date) VALUES ($1, '2026-10-07')`,
      [venueId],
    );
  }
  await createAuthFixture(db.owner, a.ownerUserId);
  await createAuthFixture(db.owner, b.ownerUserId);
  platformAdminId = uuidv7();
  await db.owner.query(
    `INSERT INTO users (id, email, name, is_platform_admin) VALUES ($1, 'platform@example.test', 'Platform', true)`,
    [platformAdminId],
  );
  // The platform's catalogue: a category, an item, an image still uploading.
  const catalogCategoryId = uuidv7();
  catalogItemId = uuidv7();
  await db.owner.query(
    `INSERT INTO catalog_categories (id, name_i18n, name_norm) VALUES ($1, '{"hr":"Sokovi"}', '')`,
    [catalogCategoryId],
  );
  await db.owner.query(
    `INSERT INTO catalog_items (id, category_id, name_i18n, name_norm) VALUES ($1, $2, '{"hr":"Hidra 0,5 l"}', '')`,
    [catalogItemId, catalogCategoryId],
  );
  await db.owner.query(
    `INSERT INTO catalog_images (id, storage_path, content_type, size_bytes) VALUES ($1, $2, 'image/jpeg', 10)`,
    [uuidv7(), `uploads/catalog/${uuidv7()}`],
  );
  // A venue-less audit row (authentication event).
  await db.owner.query(
    `INSERT INTO audit_logs (id, venue_id, actor_type, action, entity_type) VALUES ($1, NULL, 'SYSTEM', 'auth.login_failed', 'user')`,
    [uuidv7()],
  );
});

afterAll(async () => {
  await db.drop();
});

describe('the runtime role itself', () => {
  it('connects as tableflow_app', async () => {
    const result = await db.app.query<{ current_user: string; session_user: string }>(
      `SELECT current_user, session_user`,
    );
    expect(result.rows[0]).toEqual({
      current_user: 'tableflow_app',
      session_user: 'tableflow_app',
    });
  });

  it('is not a superuser, cannot bypass RLS, cannot create roles or databases', async () => {
    const result = await db.app.query(
      `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
       FROM pg_roles WHERE rolname = current_user`,
    );
    expect(result.rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
    });
  });

  it('owns nothing and is not a member of the owner role', async () => {
    const owned = await db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
       WHERE r.rolname = 'tableflow_app'`,
    );
    expect(owned.rows[0]?.n).toBe('0');
    const functions = await db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner WHERE r.rolname = 'tableflow_app'`,
    );
    expect(functions.rows[0]?.n).toBe('0');
    const member = await db.app.query<{ member: boolean }>(
      `SELECT pg_has_role(current_user, 'tableflow', 'MEMBER') AS member`,
    );
    expect(member.rows[0]?.member).toBe(false);
    expect(await sqlStateOfRejection(db.app.query(`SET ROLE tableflow`))).toBe(PERMISSION_DENIED);
  });

  it('every table has Row Level Security enabled and at least one policy', async () => {
    const result = await db.owner.query<{ table: string; rls: boolean; policies: string }>(`
      SELECT c.relname AS table, c.relrowsecurity AS rls,
             (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY 1`);
    expect(result.rows.map((row) => row.table).sort()).toEqual([...ALL_TABLES].sort());
    expect(result.rows.filter((row) => !row.rls || Number(row.policies) === 0)).toEqual([]);
  });

  it('every table except users, venues and the per-user authentication tables has a venue_id column', async () => {
    const result = await db.owner.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name = 'venue_id' ORDER BY 1`,
    );
    expect(result.rows.map((row) => row.table_name)).toEqual([...TENANT_TABLES].sort());
  });
});

describe('without a tenant context nothing is visible (fail closed)', () => {
  it.each(ALL_TABLES)('%s returns 0 rows', async (table) => {
    expect(await count(db.owner, table)).toBeGreaterThan(0); // the data is really there
    expect(await count(db.app, table)).toBe(0);
  });

  it('an explicitly empty context is the same as none', async () => {
    await inContext(db.app, { venueId: '', userId: '' }, async (client) => {
      for (const table of ALL_TABLES) expect(await count(client, table), table).toBe(0);
    });
  });

  it.each([
    'not-a-uuid',
    "' OR 1=1 --",
    '*',
    '%',
    'null',
    'NULL',
    '00000000-0000-0000-0000-000000000000',
    ' ',
  ])('a malformed or unknown context value %j shows nothing and does not error', async (value) => {
    await inContext(db.app, { venueId: value, userId: value }, async (client) => {
      for (const table of ALL_TABLES) expect(await count(client, table), table).toBe(0);
    });
  });

  it('a valid id with junk around it is not a context', async () => {
    for (const value of [
      `${a.venueId} `,
      ` ${a.venueId}`,
      `${a.venueId}'; --`,
      `{${a.venueId}}`,
      `${a.venueId},${b.venueId}`,
    ]) {
      await inContext(db.app, { venueId: value }, async (client) => {
        expect(await count(client, 'products'), value).toBe(0);
        expect(await count(client, 'venues'), value).toBe(0);
      });
    }
  });

  it('the context is transaction-local: it is gone after COMMIT and after ROLLBACK', async () => {
    const client = await db.app.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.venue_id', $1, true)`, [a.venueId]);
      expect(await count(client, 'products')).toBeGreaterThan(0);
      await client.query('COMMIT');
      expect(await count(client, 'products')).toBe(0);

      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.venue_id', $1, true)`, [a.venueId]);
      await client.query('ROLLBACK');
      expect(await count(client, 'products')).toBe(0);
    } finally {
      client.release();
    }
  });
});

describe('a venue context sees exactly its own venue', () => {
  it.each(TENANT_TABLES)('%s: context A sees all of A and none of B', async (table) => {
    const expected = await count(db.owner, table, `venue_id = '${a.venueId}'`);
    expect(expected).toBeGreaterThan(0);
    await inContext(db.app, { venueId: a.venueId }, async (client) => {
      expect(await count(client, table)).toBe(expected);
      expect(await count(client, table, `venue_id = '${b.venueId}'`)).toBe(0);
      expect(await count(client, table, `venue_id IS DISTINCT FROM '${a.venueId}'`)).toBe(0);
    });
  });

  it('context B sees B, symmetric', async () => {
    await inContext(db.app, { venueId: b.venueId }, async (client) => {
      const venues = await client.query<{ id: string }>(`SELECT id FROM venues`);
      expect(venues.rows.map((row) => row.id)).toEqual([b.venueId]);
      const orders = await client.query<{ id: string }>(`SELECT id FROM orders`);
      expect(orders.rows.map((row) => row.id)).toEqual([orderB]);
    });
  });

  it('rows of another venue cannot be fetched by id', async () => {
    const probes: [string, string][] = [
      ['venues', b.venueId],
      ['tables', b.tableId],
      ['qr_codes', b.qrCodeId],
      ['guest_sessions', b.guestSessionId],
      ['categories', b.categoryId],
      ['products', b.productId],
      ['media_assets', b.mediaAssetId],
      ['modifier_groups', b.modifierGroupId],
      ['modifiers', b.modifierId],
      ['orders', orderB],
      ['venue_members', b.ownerMemberId],
      ['users', b.ownerUserId],
    ];
    await inContext(db.app, { venueId: a.venueId, userId: a.ownerUserId }, async (client) => {
      for (const [table, id] of probes) {
        const result = await client.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id]);
        expect(result.rowCount, table).toBe(0);
      }
      const joined = await client.query(
        `SELECT 1 FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.id = $1`,
        [orderB],
      );
      expect(joined.rowCount).toBe(0);
    });
  });

  it('venues: only the context venue is visible', async () => {
    await inContext(db.app, { venueId: a.venueId }, async (client) => {
      const venues = await client.query<{ id: string }>(`SELECT id FROM venues`);
      expect(venues.rows.map((row) => row.id)).toEqual([a.venueId]);
    });
  });

  it('users: colleagues of the context venue are visible, nobody else', async () => {
    await inContext(db.app, { venueId: a.venueId }, async (client) => {
      const users = await client.query<{ id: string }>(`SELECT id FROM users ORDER BY id`);
      expect(users.rows.map((row) => row.id)).toEqual(
        [a.ownerUserId, a.managerUserId, a.waiterUserId].sort(),
      );
    });
  });

  it('audit_logs: venue-less rows are never readable by the runtime role', async () => {
    await inContext(db.app, { venueId: a.venueId, userId: a.ownerUserId }, async (client) => {
      expect(await count(client, 'audit_logs', 'venue_id IS NULL')).toBe(0);
    });
  });
});

describe('a user context (no venue) sees only what belongs to the user', () => {
  it('users: yourself only', async () => {
    await inContext(db.app, { userId: a.waiterUserId }, async (client) => {
      const users = await client.query<{ id: string }>(`SELECT id FROM users`);
      expect(users.rows.map((row) => row.id)).toEqual([a.waiterUserId]);
    });
  });

  it('venue_members and venues: your own memberships and their venues ("my venues")', async () => {
    await inContext(db.app, { userId: a.waiterUserId }, async (client) => {
      const members = await client.query<{ id: string }>(`SELECT id FROM venue_members`);
      expect(members.rows.map((row) => row.id)).toEqual([a.waiterMemberId]);
      const venues = await client.query<{ id: string }>(`SELECT id FROM venues`);
      expect(venues.rows.map((row) => row.id)).toEqual([a.venueId]);
      // ...but no tenant data without a venue context.
      for (const table of ['tables', 'products', 'orders', 'audit_logs', 'guest_sessions']) {
        expect(await count(client, table), table).toBe(0);
      }
    });
  });

  it('a disabled or removed membership no longer reveals the venue', async () => {
    const userId = uuidv7();
    const memberId = uuidv7();
    await db.owner.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'Temp')`, [
      userId,
      `temp-${userId}@example.test`,
    ]);
    await db.owner.query(
      `INSERT INTO venue_members (id, venue_id, user_id, role) VALUES ($1, $2, $3, 'WAITER')`,
      [memberId, b.venueId, userId],
    );
    const visibleVenues = () =>
      inContext(db.app, { userId }, async (client) => count(client, 'venues'));

    expect(await visibleVenues()).toBe(1);
    await db.owner.query(`UPDATE venue_members SET status = 'DISABLED' WHERE id = $1`, [memberId]);
    expect(await visibleVenues()).toBe(0);
    await db.owner.query(
      `UPDATE venue_members SET status = 'ACTIVE', deleted_at = now() WHERE id = $1`,
      [memberId],
    );
    expect(await visibleVenues()).toBe(0);
  });

  it('a platform administrator has no implicit access to venue data', async () => {
    await inContext(db.app, { userId: platformAdminId }, async (client) => {
      for (const table of ['venues', ...TENANT_TABLES])
        expect(await count(client, table), table).toBe(0);
      const users = await client.query<{ id: string }>(`SELECT id FROM users`);
      expect(users.rows.map((row) => row.id)).toEqual([platformAdminId]);
    });
  });
});

describe('writes cannot cross the tenant boundary', () => {
  const ctxA = () => ({ venueId: a.venueId, userId: a.ownerUserId });

  const foreignInserts: [string, () => [string, unknown[]]][] = [
    [
      'tables',
      () => [
        `INSERT INTO tables (id, venue_id, number) VALUES ($1, $2, 'X1')`,
        [uuidv7(), b.venueId],
      ],
    ],
    [
      'categories',
      () => [
        `INSERT INTO categories (id, venue_id, name_i18n) VALUES ($1, $2, '{"hr":"X"}')`,
        [uuidv7(), b.venueId],
      ],
    ],
    [
      'products',
      () => [
        `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross) VALUES ($1, $2, $3, '{"hr":"X"}', 1)`,
        [uuidv7(), b.venueId, b.categoryId],
      ],
    ],
    [
      'modifier_groups',
      () => [
        `INSERT INTO modifier_groups (id, venue_id, name_i18n) VALUES ($1, $2, '{"hr":"X"}')`,
        [uuidv7(), b.venueId],
      ],
    ],
    [
      'venue_members',
      () => [
        `INSERT INTO venue_members (id, venue_id, user_id, role) VALUES ($1, $2, $3, 'OWNER')`,
        [uuidv7(), b.venueId, a.ownerUserId],
      ],
    ],
    [
      'venue_invitations',
      () => [
        `INSERT INTO venue_invitations (id, venue_id, email, role, token_hash, invited_by_user_id, expires_at)
         VALUES ($1, $2, 'evil@example.test', 'OWNER', $3, $4, now() + interval '7 days')`,
        [uuidv7(), b.venueId, randomTokenHash(), a.ownerUserId],
      ],
    ],
    [
      'guest_sessions',
      () => [
        `INSERT INTO guest_sessions (id, venue_id, table_id, qr_code_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')`,
        [uuidv7(), b.venueId, b.tableId, b.qrCodeId, randomTokenHash()],
      ],
    ],
    [
      'outbox_events',
      () => [
        `INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload)
         VALUES ($1, $2, 424242, 'order.created', 'order', $3, '{}')`,
        [uuidv7(), b.venueId, uuidv7()],
      ],
    ],
    [
      'floor_plans',
      () => [
        `INSERT INTO floor_plans (id, venue_id, name) VALUES ($1, $2, 'Tuđi')`,
        [uuidv7(), b.venueId],
      ],
    ],
    [
      'audit_logs',
      () => [
        `INSERT INTO audit_logs (id, venue_id, actor_type, action, entity_type) VALUES ($1, $2, 'SYSTEM', 'venue.updated', 'venue')`,
        [uuidv7(), b.venueId],
      ],
    ],
    [
      'idempotency_keys',
      () => [
        `INSERT INTO idempotency_keys (id, venue_id, scope, key, request_hash, expires_at)
         VALUES ($1, $2, 's', $3, $4, now() + interval '1 day')`,
        [uuidv7(), b.venueId, uuidv7(), randomTokenHash()],
      ],
    ],
    [
      'order_status_history',
      () => [
        `INSERT INTO order_status_history (id, venue_id, order_id, from_status, to_status, actor_type)
         VALUES ($1, $2, $3, 'PENDING', 'CANCELLED', 'SYSTEM')`,
        [uuidv7(), b.venueId, orderB],
      ],
    ],
  ];

  it.each(foreignInserts)('context A cannot INSERT into %s of venue B', async (table, build) => {
    const [sql, params] = build();
    const before = await count(db.owner, table, `venue_id = '${b.venueId}'`);
    const code = await sqlStateOfRejection(
      inRolledBackContext(db.app, ctxA(), (client) => client.query(sql, params)),
    );
    expect(code).toBe(E.RLS_VIOLATION);
    expect(await count(db.owner, table, `venue_id = '${b.venueId}'`)).toBe(before);
  });

  it('context A cannot create an order in venue B', async () => {
    const code = await sqlStateOfRejection(
      inRolledBackContext(db.app, ctxA(), (client) => insertOrder(client, b)),
    );
    // The BEFORE INSERT trigger cannot see B's guest session, so it refuses
    // first; without it the RLS policy would.
    expect([E.GUEST_SESSION_MISMATCH, E.RLS_VIOLATION]).toContain(code);
  });

  it('context A cannot draw numbers from venue B counters', async () => {
    for (const sql of [
      `SELECT next_venue_event_seq($1)`,
      `SELECT next_order_number($1, '2026-10-06')`,
    ]) {
      const code = await sqlStateOfRejection(
        inRolledBackContext(db.app, ctxA(), (client) => client.query(sql, [b.venueId])),
      );
      expect(code, sql).toBe(E.RLS_VIOLATION);
    }
    const counter = await db.owner.query<{ last_seq: string }>(
      `SELECT last_seq FROM venue_event_counters WHERE venue_id = $1`,
      [b.venueId],
    );
    expect(counter.rows[0]?.last_seq).toBe('1'); // untouched since populate()
  });

  it.each([
    ['tables', `active = false`],
    ['products', `price_gross = 1`],
    ['categories', `active = false`],
    ['modifiers', `price_delta_gross = 0`],
    ['qr_codes', `image_storage_key = 'x'`],
    ['venue_members', `role = 'WAITER'`],
    ['venue_invitations', `revoked_at = now()`],
    ['guest_sessions', `status = 'REVOKED'`],
    ['orders', `status = 'CANCELLED', version = version + 1`],
    ['outbox_events', `published_at = now()`],
    ['floor_plans', `name = 'Hacked'`],
    ['floor_plan_revisions', `document = '{}'`],
    ['venues', `name = 'Hacked'`],
  ])('context A UPDATE on %s touches no row of venue B', async (table, assignment) => {
    const key = table === 'venues' ? 'id' : 'venue_id';
    await inRolledBackContext(db.app, ctxA(), async (client) => {
      const result = await client.query(`UPDATE ${table} SET ${assignment} WHERE ${key} = $1`, [
        b.venueId,
      ]);
      expect(result.rowCount).toBe(0);
    });
  });

  it('context A cannot move its own rows into venue B', async () => {
    for (const table of ['tables', 'products', 'categories', 'guest_sessions', 'venue_members']) {
      const code = await sqlStateOfRejection(
        inRolledBackContext(db.app, ctxA(), (client) =>
          client.query(`UPDATE ${table} SET venue_id = $1 WHERE venue_id = $2`, [
            b.venueId,
            a.venueId,
          ]),
        ),
      );
      // Immutability trigger first; the RLS WITH CHECK would refuse it as well.
      expect([E.IMMUTABLE_COLUMN, E.RLS_VIOLATION], table).toContain(code);
    }
  });

  it('context A DELETE touches no row of venue B (on the tables where DELETE exists)', async () => {
    await inRolledBackContext(db.app, ctxA(), async (client) => {
      for (const table of ['guest_sessions', 'idempotency_keys', 'outbox_events']) {
        const result = await client.query(`DELETE FROM ${table} WHERE venue_id = $1`, [b.venueId]);
        expect(result.rowCount, table).toBe(0);
      }
    });
  });

  it('a compare-and-swap on an order of venue B updates nothing', async () => {
    await inRolledBackContext(db.app, ctxA(), async (client) => {
      expect(await transitionOrder(client, orderB, 'PENDING', 'CONFIRMED', 0)).toBe(0);
    });
    const row = await db.owner.query<{ status: string }>(
      `SELECT status FROM orders WHERE id = $1`,
      [orderB],
    );
    expect(row.rows[0]?.status).toBe('PENDING');
  });

  it('a member of two venues can only modify memberships of the context venue', async () => {
    // The owner of A is also a WAITER in B. In context A they must not promote themselves in B.
    const memberInB = uuidv7();
    await db.owner.query(
      `INSERT INTO venue_members (id, venue_id, user_id, role) VALUES ($1, $2, $3, 'WAITER')`,
      [memberInB, b.venueId, a.ownerUserId],
    );
    await inRolledBackContext(db.app, ctxA(), async (client) => {
      // Visible (own membership)...
      const visible = await client.query(`SELECT 1 FROM venue_members WHERE id = $1`, [memberInB]);
      expect(visible.rowCount).toBe(1);
      // ...but not writable.
      const result = await client.query(`UPDATE venue_members SET role = 'OWNER' WHERE id = $1`, [
        memberInB,
      ]);
      expect(result.rowCount).toBe(0);
    });
    const row = await db.owner.query<{ role: string }>(
      `SELECT role FROM venue_members WHERE id = $1`,
      [memberInB],
    );
    expect(row.rows[0]?.role).toBe('WAITER');
  });

  it('users: you can rename yourself, nobody else', async () => {
    await inRolledBackContext(db.app, ctxA(), async (client) => {
      const self = await client.query(`UPDATE users SET name = 'Renamed' WHERE id = $1`, [
        a.ownerUserId,
      ]);
      expect(self.rowCount).toBe(1);
      const colleague = await client.query(`UPDATE users SET name = 'Renamed' WHERE id = $1`, [
        a.waiterUserId,
      ]);
      expect(colleague.rowCount).toBe(0);
      const stranger = await client.query(`UPDATE users SET name = 'Renamed' WHERE id = $1`, [
        b.ownerUserId,
      ]);
      expect(stranger.rowCount).toBe(0);
    });
  });

  it('audit_logs: a venue-less row can be inserted (without RETURNING), another venue cannot', async () => {
    await inRolledBackContext(db.app, { userId: a.ownerUserId }, async (client) => {
      const inserted = await client.query(
        `INSERT INTO audit_logs (id, venue_id, actor_type, actor_user_id, action, entity_type)
         VALUES ($1, NULL, 'STAFF', $2, 'auth.login_succeeded', 'user')`,
        [uuidv7(), a.ownerUserId],
      );
      expect(inserted.rowCount).toBe(1);
    });
    // RETURNING needs the SELECT policy, which venue-less rows never satisfy.
    const code = await sqlStateOfRejection(
      inRolledBackContext(db.app, { userId: a.ownerUserId }, (client) =>
        client.query(
          `INSERT INTO audit_logs (id, venue_id, actor_type, action, entity_type)
           VALUES ($1, NULL, 'SYSTEM', 'auth.login_failed', 'user') RETURNING id`,
          [uuidv7()],
        ),
      ),
    );
    expect(code).toBe(E.RLS_VIOLATION);
  });
});

describe('least privilege of the runtime role', () => {
  const ctxA = () => ({ venueId: a.venueId, userId: a.ownerUserId });
  const asA = (sql: string, params: unknown[] = []) =>
    sqlStateOfRejection(inRolledBackContext(db.app, ctxA(), (client) => client.query(sql, params)));

  it('table privileges are exactly the approved matrix', async () => {
    const result = await db.owner.query<{ table_name: string; privileges: string }>(`
      SELECT table_name, string_agg(privilege_type, ' ' ORDER BY privilege_type) AS privileges
      FROM information_schema.role_table_grants
      WHERE grantee = 'tableflow_app' AND table_schema = 'public'
      GROUP BY table_name ORDER BY table_name`);
    // REVIEWED SPECIFICATION: adding a table or a privilege must change this snapshot.
    expect(Object.fromEntries(result.rows.map((row) => [row.table_name, row.privileges])))
      .toMatchInlineSnapshot(`
        {
          "analytics_daily": "SELECT",
          "analytics_dirty_days": "SELECT",
          "analytics_hourly": "SELECT",
          "analytics_products": "SELECT",
          "audit_logs": "INSERT SELECT",
          "catalog_categories": "INSERT SELECT UPDATE",
          "catalog_images": "INSERT SELECT UPDATE",
          "catalog_items": "INSERT SELECT UPDATE",
          "categories": "INSERT SELECT UPDATE",
          "device_pairings": "INSERT SELECT",
          "floor_plan_revision_tables": "DELETE INSERT SELECT",
          "floor_plan_revisions": "DELETE INSERT SELECT UPDATE",
          "floor_plans": "INSERT SELECT UPDATE",
          "guest_sessions": "DELETE INSERT SELECT UPDATE",
          "idempotency_keys": "DELETE INSERT SELECT UPDATE",
          "media_assets": "INSERT SELECT UPDATE",
          "menu_versions": "SELECT",
          "mfa_factors": "INSERT SELECT UPDATE",
          "mfa_recovery_codes": "INSERT SELECT UPDATE",
          "modifier_groups": "INSERT SELECT UPDATE",
          "modifiers": "INSERT SELECT UPDATE",
          "order_escalations": "SELECT",
          "order_item_modifiers": "INSERT SELECT",
          "order_item_notes": "INSERT SELECT",
          "order_items": "INSERT SELECT",
          "order_number_counters": "INSERT SELECT UPDATE",
          "order_status_history": "INSERT SELECT",
          "orders": "INSERT SELECT",
          "outbox_events": "DELETE INSERT SELECT UPDATE",
          "password_reset_tokens": "INSERT SELECT UPDATE",
          "product_modifier_groups": "INSERT SELECT UPDATE",
          "products": "INSERT SELECT UPDATE",
          "qr_codes": "INSERT SELECT UPDATE",
          "security_notifications": "INSERT SELECT",
          "tables": "INSERT SELECT UPDATE",
          "user_credentials": "SELECT UPDATE",
          "user_sessions": "INSERT SELECT UPDATE",
          "users": "SELECT",
          "venue_devices": "INSERT SELECT",
          "venue_event_counters": "INSERT SELECT UPDATE",
          "venue_features": "SELECT",
          "venue_invitations": "INSERT SELECT UPDATE",
          "venue_members": "INSERT SELECT UPDATE",
          "venues": "SELECT",
        }
      `);
  });

  it('column-level UPDATE on users, venues and orders is exactly the approved list', async () => {
    const result = await db.owner.query<{ table_name: string; columns: string }>(`
      SELECT table_name, string_agg(column_name, ' ' ORDER BY column_name) AS columns
      FROM information_schema.column_privileges
      WHERE grantee = 'tableflow_app' AND table_schema = 'public' AND privilege_type = 'UPDATE'
        AND table_name IN ('users', 'venues', 'orders')
      GROUP BY table_name ORDER BY table_name`);
    // REVIEWED (A-201 part 4): on orders exactly what a transition, an
    // acknowledgement and an AUTO acceptance set. Never guest_note, the
    // redaction columns, the amounts or the placement.
    expect(Object.fromEntries(result.rows.map((row) => [row.table_name, row.columns])))
      .toMatchInlineSnapshot(`
        {
          "orders": "acknowledged_at acknowledged_by_user_id cancel_reason cancel_reason_code status updated_at version",
          "users": "name updated_at",
          "venues": "acceptance_mode address business_day_cutoff_minutes city contact_email contact_phone guest_session_ttl_minutes legal_name name oib ordering_enabled postal_code timezone unacknowledged_alert_seconds updated_at version",
        }
      `);
  });

  it('only the SECURITY DEFINER lookups are granted, and PUBLIC cannot execute them', async () => {
    const result = await db.owner.query<{
      name: string;
      app: boolean;
      worker: boolean;
      public: boolean;
      definer: boolean;
    }>(`
      SELECT p.proname AS name,
             has_function_privilege('tableflow_app', p.oid, 'EXECUTE') AS app,
             has_function_privilege('tableflow_worker', p.oid, 'EXECUTE') AS worker,
             EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
                     WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE') AS public,
             p.prosecdef AS definer
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef
      ORDER BY 1`);
    // REVIEWED: what the API's role and the worker's role may execute. The two
    // sets never overlap.
    const W = { app: false, worker: true, public: false, definer: true };
    const A = { app: true, worker: false, public: false, definer: true };
    expect(result.rows).toEqual([
      // A-188: names of the platform administrators who changed the current venue.
      { name: 'audit_platform_actors', ...A },
      // A-204: the delivery of security notifications (claim with a lease, mark sent).
      { name: 'auth_claim_security_notifications', ...A },
      { name: 'auth_consume_reset_token', ...A },
      { name: 'auth_create_user', ...A },
      // A-192: a person turns their own optional second factor off.
      { name: 'auth_disable_mfa', ...A },
      { name: 'auth_find_user_by_email', ...A },
      { name: 'auth_mark_security_notification_sent', ...A },
      { name: 'auth_resolve_session', ...A },
      { name: 'cleanup_expired_auth', ...W },
      // A-204: the retention of security notifications (30 days after the event).
      { name: 'cleanup_security_notifications', ...W },
      // A-205 phase 2e: a kitchen tablet's pairing (once, atomically) and its session.
      { name: 'device_consume_pairing', ...A },
      { name: 'device_resolve_session', ...A },
      // A-205 phase 2e: a security e-mail to a venue's OWNERs and MANAGERs (pairing, revocation).
      { name: 'notify_venue_managers', ...A },
      { name: 'platform_create_venue', ...A },
      // A-189: a new login link for a member, with its fence.
      { name: 'platform_issue_login_link', ...A },
      { name: 'platform_list_venues', ...A },
      // A-205: the venue's type and features, platform administrators only.
      { name: 'platform_set_venue_feature', ...A },
      { name: 'platform_set_venue_type', ...A },
      // A-188: the console's list, with table counts and whether a plan is published.
      { name: 'platform_venue_directory', ...A },
      // A-201 part 4: removes the notes of one order of the current venue, on request.
      { name: 'redact_order_notes', ...A },
      { name: 'resolve_guest_session', ...A },
      { name: 'resolve_invitation', ...A },
      { name: 'resolve_qr_token', ...A },
      // A-194: the catalogue's policies call it as the querying role. It says
      // only whether the transaction's own user is a platform administrator.
      { name: 'tf_is_platform_admin', app: true, worker: false, public: false, definer: true },
      // A trigger function: runs on writes of orders, never called by anyone.
      { name: 'tf_mark_analytics_day', app: false, worker: false, public: false, definer: true },
      // A trigger function too: runs on writes of the menu (A-184).
      { name: 'tf_mark_menu_changed', app: false, worker: false, public: false, definer: true },
      // A-195: trigger functions, a platform administrator and a live membership exclude each other.
      {
        name: 'tf_users_platform_admin_not_member',
        app: false,
        worker: false,
        public: false,
        definer: true,
      },
      {
        name: 'tf_venue_members_no_platform_admin',
        app: false,
        worker: false,
        public: false,
        definer: true,
      },
      { name: 'worker_analytics_rollup_day', ...W },
      { name: 'worker_cleanup_guest_sessions', ...W },
      { name: 'worker_cleanup_idempotency_keys', ...W },
      { name: 'worker_cleanup_outbox', ...W },
      { name: 'worker_escalate_unacknowledged_orders', ...W },
      // Phase 13 (A-173): counts for the metrics endpoint, no row data.
      { name: 'worker_operational_stats', ...W },
      { name: 'worker_outbox_backlog', ...W },
      { name: 'worker_outbox_claim', ...W },
      { name: 'worker_outbox_mark_published', ...W },
      // A-201 part 4: the retention of notes.
      { name: 'worker_redact_order_notes', ...W },
    ]);
  });

  it('every SECURITY DEFINER function pins its search_path', async () => {
    const result = await db.owner.query<{ name: string; config: string[] | null }>(`
      SELECT p.proname AS name, p.proconfig AS config
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef`);
    for (const row of result.rows) {
      expect(row.config, row.name).toEqual(['search_path=public, pg_temp']);
    }
  });

  it.each([
    'users',
    'venues',
    'venue_members',
    'venue_invitations',
    'tables',
    'qr_codes',
    'categories',
    'media_assets',
    'products',
    'modifier_groups',
    'modifiers',
    'product_modifier_groups',
    'orders',
    'order_items',
    'order_item_modifiers',
    'order_status_history',
    'audit_logs',
    'venue_event_counters',
    'order_number_counters',
    'order_escalations',
    'analytics_dirty_days',
    'analytics_daily',
    'analytics_hourly',
    'analytics_products',
    'floor_plans',
    'menu_versions',
    'venue_features',
    'venue_devices',
    'device_pairings',
    ...AUTH_TABLES,
  ])('cannot DELETE from %s', async (table) => {
    expect(await asA(`DELETE FROM ${table}`)).toBe(PERMISSION_DENIED);
  });

  it.each(ALL_TABLES)('cannot TRUNCATE %s', async (table) => {
    expect(await asA(`TRUNCATE ${table} CASCADE`)).toBe(PERMISSION_DENIED);
  });

  it.each(['order_items', 'order_item_modifiers', 'order_status_history', 'audit_logs'])(
    'cannot UPDATE append-only table %s',
    async (table) => {
      expect(await asA(`UPDATE ${table} SET created_at = now()`)).toBe(PERMISSION_DENIED);
    },
  );

  it('DELETE works inside the context on the three operational tables', async () => {
    await inRolledBackContext(db.app, ctxA(), async (client) => {
      for (const table of ['idempotency_keys', 'outbox_events']) {
        const result = await client.query(`DELETE FROM ${table}`);
        expect(result.rowCount, table).toBeGreaterThan(0);
      }
      // A guest session that placed an order is protected by RESTRICT...
      expect(
        await sqlStateOfRejection(
          client.query(`DELETE FROM guest_sessions WHERE id = $1`, [a.guestSessionId]),
        ),
      ).toBe(E.FOREIGN_KEY_VIOLATION);
    });
    // ...an unused one can be purged.
    await inRolledBackContext(db.app, ctxA(), async (client) => {
      const result = await client.query(`DELETE FROM guest_sessions WHERE id = $1`, [
        a.secondGuestSessionId,
      ]);
      expect(result.rowCount).toBe(1);
    });
  });

  it('cannot create or delete a venue directly', async () => {
    expect(await asA(`INSERT INTO venues (id, name) VALUES ($1, 'Rogue')`, [uuidv7()])).toBe(
      PERMISSION_DENIED,
    );
    expect(await asA(`DELETE FROM venues WHERE id = $1`, [a.venueId])).toBe(PERMISSION_DENIED);
  });

  it('cannot change venue status, currency or country', async () => {
    for (const assignment of [
      `status = 'ARCHIVED'`,
      `currency = 'USD'`,
      `country = 'DE'`,
      `created_at = now()`,
    ]) {
      expect(
        await asA(`UPDATE venues SET ${assignment} WHERE id = $1`, [a.venueId]),
        assignment,
      ).toBe(PERMISSION_DENIED);
    }
  });

  it('can update the permitted venue settings of its own venue', async () => {
    await inRolledBackContext(db.app, ctxA(), async (client) => {
      const result = await client.query(
        `UPDATE venues SET acceptance_mode = 'AUTO', guest_session_ttl_minutes = 120, version = version + 1 WHERE id = $1`,
        [a.venueId],
      );
      expect(result.rowCount).toBe(1);
    });
  });

  it('cannot create a user directly, or grant itself platform administration', async () => {
    expect(
      await asA(`INSERT INTO users (id, email, name) VALUES ($1, 'rogue@example.test', 'Rogue')`, [
        uuidv7(),
      ]),
    ).toBe(PERMISSION_DENIED);
    for (const assignment of [
      `is_platform_admin = true`,
      `status = 'DISABLED'`,
      `email = 'other@example.test'`,
      `deleted_at = now()`,
    ]) {
      expect(
        await asA(`UPDATE users SET ${assignment} WHERE id = $1`, [a.ownerUserId]),
        assignment,
      ).toBe(PERMISSION_DENIED);
    }
  });

  it.each([
    `ALTER TABLE orders DISABLE ROW LEVEL SECURITY`,
    `ALTER TABLE venues DISABLE ROW LEVEL SECURITY`,
    `ALTER TABLE orders NO FORCE ROW LEVEL SECURITY`,
    `DROP POLICY tenant_isolation ON orders`,
    `CREATE POLICY allow_all ON orders USING (true)`,
    `ALTER TABLE audit_logs DISABLE TRIGGER ALL`,
    `ALTER TABLE orders DISABLE TRIGGER orders_before_update`,
    `DROP TRIGGER audit_logs_append_only ON audit_logs`,
    `DROP TABLE audit_logs`,
    `ALTER TABLE orders OWNER TO tableflow_app`,
    `CREATE TABLE rogue (id int)`,
    `CREATE SCHEMA rogue`,
    `CREATE OR REPLACE FUNCTION app_venue_id() RETURNS uuid LANGUAGE sql AS 'SELECT NULL::uuid'`,
    `ALTER FUNCTION resolve_qr_token(text) SECURITY INVOKER`,
    `SET session_replication_role = replica`,
    `CREATE ROLE rogue`,
    `ALTER ROLE tableflow_app BYPASSRLS`,
    `ALTER ROLE tableflow_app SUPERUSER`,
  ])('cannot run: %s', async (sql) => {
    expect(await asA(sql)).toBe(PERMISSION_DENIED);
  });

  it('cannot hand its privileges to anyone else (it holds no grant options)', async () => {
    // PostgreSQL answers with a warning rather than an error, so verify the effect.
    await db.app.query(`GRANT ALL ON orders TO PUBLIC`);
    await db.app.query(`GRANT SELECT ON users TO PUBLIC`);
    const result = await db.owner.query<{ n: string }>(`
      SELECT count(*) AS n
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace,
           aclexplode(c.relacl) AS acl
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND acl.grantee = 0`);
    expect(result.rows[0]?.n).toBe('0');
    const grantable = await db.owner.query<{ n: string }>(`
      SELECT count(*) AS n FROM information_schema.role_table_grants
      WHERE grantee = 'tableflow_app' AND is_grantable = 'YES'`);
    expect(grantable.rows[0]?.n).toBe('0');
  });

  it('SET row_security = off does not disable the policies: queries fail instead of leaking', async () => {
    const client = await db.app.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL row_security = off`);
      expect(await sqlStateOfRejection(client.query(`SELECT count(*) FROM orders`))).toBe(
        PERMISSION_DENIED,
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('a temporary table cannot shadow a real one inside trigger and counter functions', async () => {
    await inRolledBackContext(db.app, ctxA(), async (client) => {
      // Pretend the second table's session belongs to the first table.
      await client.query(
        `CREATE TEMP TABLE guest_sessions ON COMMIT DROP AS
         SELECT $1::uuid AS id, $2::uuid AS venue_id, $3::uuid AS table_id`,
        [a.secondGuestSessionId, a.venueId, a.tableId],
      );
      await client.query(
        `CREATE TEMP TABLE order_number_counters (venue_id uuid, business_date date, last_number int) ON COMMIT DROP`,
      );
      await client.query('SAVEPOINT probe');
      expect(
        await sqlStateOfRejection(
          insertOrder(client, a, { guestSessionId: a.secondGuestSessionId }),
        ),
      ).toBe(E.GUEST_SESSION_MISMATCH);
      await client.query('ROLLBACK TO SAVEPOINT probe');
      // The real counter is still the one being advanced.
      const before = await db.owner.query<{ last_number: number }>(
        `SELECT last_number FROM order_number_counters WHERE venue_id = $1 AND business_date = '2026-10-06'`,
        [a.venueId],
      );
      const next = await client.query<{ n: number }>(
        `SELECT next_order_number($1, '2026-10-06') AS n`,
        [a.venueId],
      );
      expect(next.rows[0]?.n).toBe((before.rows[0]?.last_number ?? 0) + 1);
    });
  });

  it('every function pins its search_path unless it is on the reviewed list of table-free functions', async () => {
    const result = await db.owner.query<{ name: string }>(`
      SELECT p.proname AS name
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND NOT EXISTS (SELECT 1 FROM unnest(COALESCE(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%')
      ORDER BY 1`);
    // REVIEWED LIST: these read no table (settings, their arguments, NEW/OLD, or
    // schema-qualified catalog views only). A new function that touches a table
    // must pin search_path instead of being added here.
    expect(result.rows.map((row) => row.name)).toEqual([
      'app_user_id',
      'app_venue_id',
      'tf_guest_sessions_before_update',
      'tf_is_valid_i18n',
      'tf_media_assets_before_insert',
      'tf_mfa_factors_before_update',
      'tf_order_item_notes_guard',
      'tf_order_transition_allowed',
      'tf_orders_before_update',
      'tf_orders_kitchen_flow_fixed',
      'tf_prevent_group_change',
      'tf_prevent_mutation',
      'tf_prevent_unconsume',
      'tf_prevent_user_change',
      'tf_prevent_venue_change',
      'tf_qr_codes_before_update',
      'tf_security_notifications_before_insert',
      'tf_set_updated_at',
      'tf_user_sessions_before_update',
      'tf_validate_venue_timezone',
    ]);
  });

  it('cannot read password hashes of database roles', async () => {
    expect(await sqlStateOfRejection(db.app.query(`SELECT rolpassword FROM pg_authid`))).toBe(
      PERMISSION_DENIED,
    );
  });
});

describe('SECURITY DEFINER lookups work without a context and open nothing', () => {
  it('resolve_qr_token returns exactly the scanned code', async () => {
    const result = await db.app.query(`SELECT * FROM resolve_qr_token($1)`, [a.qrTokenHash]);
    expect(result.rows).toEqual([
      {
        qr_code_id: a.qrCodeId,
        venue_id: a.venueId,
        table_id: a.tableId,
        qr_status: 'ACTIVE',
        grace_until: null,
        table_active: true,
        table_ordering_enabled: true,
        table_deleted: false,
        venue_status: 'ACTIVE',
        guest_session_ttl_minutes: 180,
      },
    ]);
  });

  it('resolve_guest_session returns exactly the session', async () => {
    const result = await db.app.query(`SELECT * FROM resolve_guest_session($1)`, [
      a.guestSessionTokenHash,
    ]);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      guest_session_id: a.guestSessionId,
      venue_id: a.venueId,
      table_id: a.tableId,
      session_status: 'ACTIVE',
      table_active: true,
      table_ordering_enabled: true,
      table_deleted: false,
      venue_status: 'ACTIVE',
    });
  });

  it('resolve_invitation returns exactly the invitation', async () => {
    const tokenHash = randomTokenHash();
    const invitationId = uuidv7();
    await db.owner.query(
      `INSERT INTO venue_invitations (id, venue_id, email, role, token_hash, invited_by_user_id, expires_at)
       VALUES ($1, $2, 'resolve@example.test', 'MANAGER', $3, $4, now() + interval '7 days')`,
      [invitationId, a.venueId, tokenHash, a.ownerUserId],
    );
    const result = await db.app.query(`SELECT * FROM resolve_invitation($1)`, [tokenHash]);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      invitation_id: invitationId,
      venue_id: a.venueId,
      venue_name: 'Venue A',
      venue_status: 'ACTIVE',
      email: 'resolve@example.test',
      role: 'MANAGER',
      accepted_at: null,
      revoked_at: null,
    });
  });

  it.each(['resolve_qr_token', 'resolve_guest_session', 'resolve_invitation'])(
    '%s returns nothing for unknown, malformed or hostile input',
    async (fn) => {
      const inputs = [
        randomTokenHash(),
        '',
        'abc',
        a.qrTokenHash.toUpperCase(),
        `${a.qrTokenHash} `,
        a.qrTokenHash.slice(0, 63),
        `${a.qrTokenHash}0`,
        "' OR '1'='1",
        '%',
        '_'.repeat(64),
        null,
      ];
      for (const input of inputs) {
        const result = await db.app.query(`SELECT * FROM ${fn}($1)`, [input]);
        expect(result.rowCount, JSON.stringify(input)).toBe(0);
      }
    },
  );

  it('a token is not interchangeable between lookups', async () => {
    expect(
      (await db.app.query(`SELECT * FROM resolve_guest_session($1)`, [a.qrTokenHash])).rowCount,
    ).toBe(0);
    expect(
      (await db.app.query(`SELECT * FROM resolve_qr_token($1)`, [a.guestSessionTokenHash]))
        .rowCount,
    ).toBe(0);
  });

  it('calling a lookup does not make any table readable', async () => {
    const client = await db.app.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT * FROM resolve_qr_token($1)`, [a.qrTokenHash]);
      await client.query(`SELECT * FROM resolve_guest_session($1)`, [a.guestSessionTokenHash]);
      for (const table of ALL_TABLES) expect(await count(client, table), table).toBe(0);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('reports rotation, table and venue state so the application can refuse', async () => {
    const client = await db.owner.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE qr_codes SET status = 'ROTATED', rotated_at = now(), grace_until = now() + interval '2 hours' WHERE id = $1`,
        [b.qrCodeId],
      );
      await client.query(
        `UPDATE tables SET ordering_enabled = false, deleted_at = now() WHERE id = $1`,
        [b.tableId],
      );
      await client.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [b.venueId]);
      const hash = await client.query<{ token_hash: string }>(
        `SELECT token_hash FROM qr_codes WHERE id = $1`,
        [b.qrCodeId],
      );
      // Same transaction, so the lookup sees the uncommitted state; then roll back.
      const resolved = await client.query(`SELECT * FROM resolve_qr_token($1)`, [
        hash.rows[0]?.token_hash,
      ]);
      expect(resolved.rows[0]).toMatchObject({
        qr_status: 'ROTATED',
        table_ordering_enabled: false,
        table_deleted: true,
        venue_status: 'SUSPENDED',
      });
      expect(resolved.rows[0].grace_until).toBeInstanceOf(Date);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('platform functions require a platform administrator', () => {
  const create = (client: Pick<pg.PoolClient, 'query'>, id: string) =>
    client.query(`SELECT platform_create_venue($1, 'Novi lokal', 'Novi d.o.o.', '18683136487')`, [
      id,
    ]);

  it.each([
    ['no context', () => ({})],
    ['a venue owner', () => ({ venueId: a.venueId, userId: a.ownerUserId })],
    ['an unknown user', () => ({ userId: uuidv7() })],
  ] as [string, () => { venueId?: string; userId?: string }][])(
    '%s cannot create or list venues',
    async (_name, ctx) => {
      const id = uuidv7();
      expect(
        await sqlStateOfRejection(
          inRolledBackContext(db.app, ctx(), (client) => create(client, id)),
        ),
      ).toBe(E.INSUFFICIENT_PRIVILEGE);
      expect(
        await sqlStateOfRejection(
          inRolledBackContext(db.app, ctx(), (client) =>
            client.query(`SELECT * FROM platform_list_venues(10, 0)`),
          ),
        ),
      ).toBe(E.INSUFFICIENT_PRIVILEGE);
      expect(await count(db.owner, 'venues', `id = '${id}'`)).toBe(0);
    },
  );

  it('a disabled or soft-deleted platform administrator is refused', async () => {
    for (const change of [`status = 'DISABLED'`, `deleted_at = now()`]) {
      const adminId = uuidv7();
      await db.owner.query(
        `INSERT INTO users (id, email, name, is_platform_admin) VALUES ($1, $2, 'Former admin', true)`,
        [adminId, `former-${adminId}@example.test`],
      );
      await db.owner.query(`UPDATE users SET ${change} WHERE id = $1`, [adminId]);
      expect(
        await sqlStateOfRejection(
          inRolledBackContext(db.app, { userId: adminId }, (client) => create(client, uuidv7())),
        ),
        change,
      ).toBe(E.INSUFFICIENT_PRIVILEGE);
    }
  });

  it('a platform administrator can create a venue, then set it up inside its context', async () => {
    const venueId = uuidv7();
    await inContext(db.app, { userId: platformAdminId }, async (client) => {
      await create(client, venueId);
      // Still no access to the new venue's data without its context.
      expect(await count(client, 'venues')).toBe(0);
    });
    const created = await db.owner.query(
      `SELECT name, legal_name, oib, status, currency, country FROM venues WHERE id = $1`,
      [venueId],
    );
    expect(created.rows[0]).toEqual({
      name: 'Novi lokal',
      legal_name: 'Novi d.o.o.',
      oib: '18683136487',
      status: 'ACTIVE',
      currency: 'EUR',
      country: 'HR',
    });

    // Owner invitation in the SAME kind of transaction, with the new venue as context.
    await inContext(db.app, { venueId, userId: platformAdminId }, async (client) => {
      const invited = await client.query(
        `INSERT INTO venue_invitations (id, venue_id, email, role, token_hash, invited_by_user_id, expires_at)
         VALUES ($1, $2, 'owner@novi.example', 'OWNER', $3, $4, now() + interval '7 days')`,
        [uuidv7(), venueId, randomTokenHash(), platformAdminId],
      );
      expect(invited.rowCount).toBe(1);
    });
  });

  it('platform_create_venue still enforces the CHECK constraints', async () => {
    const code = await sqlStateOfRejection(
      inRolledBackContext(db.app, { userId: platformAdminId }, (client) =>
        client.query(`SELECT platform_create_venue($1, 'X', NULL, 'not-an-oib')`, [uuidv7()]),
      ),
    );
    expect(code).toBe(E.CHECK_VIOLATION);
  });

  it('platform_list_venues lists venues and clamps its limit', async () => {
    await inContext(db.app, { userId: platformAdminId }, async (client) => {
      const all = await client.query<{ id: string }>(`SELECT * FROM platform_list_venues(1000, 0)`);
      expect(all.rows.map((row) => row.id)).toEqual(expect.arrayContaining([a.venueId, b.venueId]));
      expect(Object.keys(all.rows[0] ?? {}).sort()).toEqual([
        'city',
        'created_at',
        'id',
        'legal_name',
        'name',
        'status',
      ]);
      expect((await client.query(`SELECT * FROM platform_list_venues(1, 0)`)).rowCount).toBe(1);
      expect((await client.query(`SELECT * FROM platform_list_venues(-5, -5)`)).rowCount).toBe(1);
      expect(
        (await client.query(`SELECT * FROM platform_list_venues(NULL, NULL)`)).rowCount,
      ).toBeGreaterThanOrEqual(3);
    });
  });

  it('platform_venue_directory: only for the platform; counts tables and published plans; searches names (A-188)', async () => {
    for (const ctx of [{}, { venueId: a.venueId, userId: a.ownerUserId }, { userId: uuidv7() }]) {
      expect(
        await sqlStateOfRejection(
          inRolledBackContext(db.app, ctx, (client) =>
            client.query(`SELECT * FROM platform_venue_directory(NULL, 10, 0)`),
          ),
        ),
      ).toBe(E.INSUFFICIENT_PRIVILEGE);
    }
    const name =
      (await db.owner.query<{ name: string }>('SELECT name FROM venues WHERE id = $1', [a.venueId]))
        .rows[0]?.name ?? '';
    const tables = Number(
      (
        await db.owner.query<{ n: string }>(
          'SELECT count(*) AS n FROM tables WHERE venue_id = $1 AND deleted_at IS NULL',
          [a.venueId],
        )
      ).rows[0]?.n,
    );
    await inContext(db.app, { userId: platformAdminId }, async (client) => {
      const found = await client.query<{
        id: string;
        table_count: number;
        has_published_plan: boolean;
      }>(`SELECT * FROM platform_venue_directory($1, 100, 0)`, [`  ${name.toUpperCase()} `]);
      expect(found.rows.map((row) => row.id)).toContain(a.venueId);
      expect(found.rows.every((row) => row.id !== b.venueId || name === '')).toBe(true);
      const row = found.rows.find((candidate) => candidate.id === a.venueId);
      expect(row?.table_count).toBe(tables);
      expect(typeof row?.has_published_plan).toBe('boolean');
      // The search text is plain text: wildcards match nothing special.
      expect(
        (await client.query(`SELECT * FROM platform_venue_directory('%', 100, 0)`)).rowCount,
      ).toBe(0);
      expect(
        (await client.query(`SELECT * FROM platform_venue_directory(NULL, 100, 0)`)).rowCount,
      ).toBeGreaterThanOrEqual(2);
    });
  });

  it('platform_issue_login_link: only for a platform administrator (A-189)', async () => {
    for (const ctx of [{}, { venueId: a.venueId, userId: a.ownerUserId }, { userId: uuidv7() }]) {
      expect(
        await sqlStateOfRejection(
          inRolledBackContext(db.app, ctx, (client) =>
            client.query(
              `SELECT platform_issue_login_link($1, $2, $3, now(), now() + interval '1 hour')`,
              [a.venueId, uuidv7(), 'a'.repeat(64)],
            ),
          ),
        ),
      ).toBe(E.INSUFFICIENT_PRIVILEGE);
    }
    // A link longer than a day is refused, even for the platform.
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { userId: platformAdminId }, (client) =>
          client.query(
            `SELECT platform_issue_login_link($1, $2, $3, now(), now() + interval '25 hours')`,
            [a.venueId, uuidv7(), 'a'.repeat(64)],
          ),
        ),
      ),
    ).toBe('22023');
  });

  it("audit_platform_actors: names of the current venue's platform actors only (A-188)", async () => {
    const actor = uuidv7();
    await db.owner.query(
      `INSERT INTO users (id, email, name, is_platform_admin) VALUES ($1, $2, 'Platforma Ana', true)`,
      [actor, `${actor}@example.test`],
    );
    await db.owner.query(
      `INSERT INTO audit_logs (id, venue_id, actor_type, actor_user_id, action, entity_type)
       VALUES ($1, $2, 'PLATFORM', $3, 'table.created', 'table')`,
      [uuidv7(), a.venueId, actor],
    );
    const names = (ctx: { venueId?: string; userId?: string }) =>
      inContext(
        db.app,
        ctx,
        async (client) =>
          (
            await client.query<{ id: string; name: string }>(
              'SELECT * FROM audit_platform_actors()',
            )
          ).rows,
      );
    expect(await names({ venueId: a.venueId, userId: a.ownerUserId })).toContainEqual({
      id: actor,
      name: 'Platforma Ana',
    });
    // Another venue, or no venue: nobody.
    expect(await names({ venueId: b.venueId, userId: b.ownerUserId })).not.toContainEqual(
      expect.objectContaining({ id: actor }),
    );
    expect(await names({ userId: a.ownerUserId })).toEqual([]);
  });
});

describe('the normal order flow works as the runtime role', () => {
  it('a guest context can place an order and staff can advance it', async () => {
    const created = await inContext(db.app, { venueId: a.venueId }, async (client) => {
      const order = await insertOrder(client, a, { quantity: 2 });
      await client.query(
        `INSERT INTO order_status_history (id, venue_id, order_id, to_status, actor_type, actor_guest_session_id)
         VALUES ($1, $2, $3, 'PENDING', 'GUEST', $4)`,
        [uuidv7(), a.venueId, order.orderId, a.guestSessionId],
      );
      await client.query(
        `INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload)
         VALUES ($1, $2, next_venue_event_seq($2), 'order.created', 'order', $3, $4)`,
        [uuidv7(), a.venueId, order.orderId, JSON.stringify({ id: order.orderId, version: 0 })],
      );
      return order;
    });
    expect(created.totalGross).toBe(500);

    await inContext(db.app, { venueId: a.venueId, userId: a.waiterUserId }, async (client) => {
      expect(await transitionOrder(client, created.orderId, 'PENDING', 'CONFIRMED', 0)).toBe(1);
      await client.query(
        `INSERT INTO order_status_history (id, venue_id, order_id, from_status, to_status, actor_type, actor_user_id)
         VALUES ($1, $2, $3, 'PENDING', 'CONFIRMED', 'STAFF', $4)`,
        [uuidv7(), a.venueId, created.orderId, a.waiterUserId],
      );
    });

    const row = await db.owner.query(
      `SELECT status, version, total_gross FROM orders WHERE id = $1`,
      [created.orderId],
    );
    expect(row.rows[0]).toEqual({ status: 'CONFIRMED', version: 1, total_gross: 500 });
    expect(orderA).not.toBe(created.orderId);
  });

  it('the totals check also protects the runtime role', async () => {
    const code = await sqlStateOfRejection(
      inContext(db.app, { venueId: a.venueId }, (client) =>
        insertOrder(client, a, { totalGross: 1 }),
      ),
    );
    expect(code).toBe(E.TOTALS_MISMATCH);
  });
});

describe("the platform's catalogue (A-194): a platform administrator's only", () => {
  /** What one context sees of the catalogue, and whether it may write it. */
  async function catalogueAs(context: { venueId?: string; userId?: string }) {
    return inRolledBackContext(db.app, context, async (client) => {
      const counts: Record<string, number> = {};
      for (const table of CATALOG_TABLES) counts[table] = await count(client, table);
      return counts;
    });
  }
  const none = { catalog_categories: 0, catalog_images: 0, catalog_items: 0 };
  const insertCategory = (context: { venueId?: string; userId?: string }) =>
    sqlStateOfRejection(
      inRolledBackContext(db.app, context, (client) =>
        client.query(
          `INSERT INTO catalog_categories (id, name_i18n, name_norm) VALUES ($1, '{"hr":"Pivo"}', '')`,
          [uuidv7()],
        ),
      ),
    );

  it('tf_is_platform_admin: false without a context, for an owner, a manager and a disabled administrator; true for an active one', async () => {
    const disabledId = uuidv7();
    await db.owner.query(
      `INSERT INTO users (id, email, name, is_platform_admin, status)
       VALUES ($1, 'disabled-platform@example.test', 'Disabled', true, 'DISABLED')`,
      [disabledId],
    );
    const ask = (context: { venueId?: string; userId?: string }) =>
      inRolledBackContext(db.app, context, async (client) => {
        const result = await client.query<{ admin: boolean }>(
          'SELECT tf_is_platform_admin() AS admin',
        );
        return result.rows[0]?.admin;
      });
    expect(await ask({})).toBe(false);
    expect(await ask({ venueId: '', userId: '' })).toBe(false);
    expect(await ask({ venueId: a.venueId, userId: a.ownerUserId })).toBe(false);
    expect(await ask({ venueId: a.venueId, userId: a.managerUserId })).toBe(false);
    expect(await ask({ userId: disabledId })).toBe(false);
    expect(await ask({ userId: platformAdminId })).toBe(true);

    // Without a context, as an owner, a manager or a disabled administrator:
    // not one row of the catalogue, and nothing can be written to it.
    for (const context of [
      {},
      { venueId: a.venueId, userId: a.ownerUserId },
      { venueId: a.venueId, userId: a.managerUserId },
      { userId: a.ownerUserId },
      { userId: disabledId },
    ]) {
      expect(await catalogueAs(context), JSON.stringify(context)).toEqual(none);
      expect(await insertCategory(context), JSON.stringify(context)).toBe(PERMISSION_DENIED);
    }
  });

  it('an active platform administrator reads and writes it, also inside a venue it sets up, and never deletes', async () => {
    const all = { catalog_categories: 1, catalog_images: 1, catalog_items: 1 };
    expect(await catalogueAs({ userId: platformAdminId })).toEqual(all);
    expect(await catalogueAs({ venueId: a.venueId, userId: platformAdminId })).toEqual(all);
    await inRolledBackContext(db.app, { userId: platformAdminId }, async (client) => {
      await client.query(
        `INSERT INTO catalog_categories (id, name_i18n, name_norm) VALUES ($1, '{"hr":"Pivo"}', '')`,
        [uuidv7()],
      );
      const renamed = await client.query(
        `UPDATE catalog_items SET name_i18n = '{"hr":"Hidra 0,33 l"}' WHERE id = $1`,
        [catalogItemId],
      );
      expect(renamed.rowCount).toBe(1);
    });
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { userId: platformAdminId }, (client) =>
          client.query('DELETE FROM catalog_items WHERE id = $1', [catalogItemId]),
        ),
      ),
    ).toBe(PERMISSION_DENIED);
  });

  it("the catalogue opens nothing of a venue: an administrator's context still sees no venue row without the venue", async () => {
    await inRolledBackContext(db.app, { userId: platformAdminId }, async (client) => {
      for (const table of ['products', 'categories', 'orders', 'venue_members'] as const) {
        expect(await count(client, table), table).toBe(0);
      }
    });
  });
});
