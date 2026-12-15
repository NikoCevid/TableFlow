import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verify } from '@node-rs/argon2';
import { ARGON2ID_PARAMS, checkPasswordPolicy, isValidOib } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type PrismaClient, createPrismaClient } from '../src/index.ts';
import {
  SEED_DEV_PASSWORD,
  SEED_EMAILS,
  SEED_IDS,
  SEED_TABLE_COUNT,
  SeedNotAllowedError,
  assertSeedAllowed,
  devQrToken,
  isDevelopmentDataSeeded,
  seedDevelopmentData,
  tokenHash,
} from '../src/seed/dev-seed.ts';
import { type TestDatabase, createTestDatabase, inContext } from '../src/testing/index.ts';

let db: TestDatabase;
let prisma: PrismaClient;

const TABLES = [
  'users',
  'venues',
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
  'order_item_modifiers',
  'order_status_history',
  'idempotency_keys',
  'venue_event_counters',
  'order_number_counters',
  'outbox_events',
  'audit_logs',
  'user_credentials',
  'user_sessions',
  'mfa_factors',
  'mfa_recovery_codes',
  'password_reset_tokens',
];

async function rowCounts(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of TABLES) {
    const result = await db.owner.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`);
    counts[table] = Number(result.rows[0]?.n);
  }
  return counts;
}

beforeAll(async () => {
  db = await createTestDatabase('seed');
  prisma = createPrismaClient({ connectionString: db.ownerUrl, maxConnections: 2 });
});

afterAll(async () => {
  await prisma.$disconnect();
  await db.drop();
});

describe('development seed', () => {
  it('refuses to run outside development and test', async () => {
    for (const appEnv of ['staging', 'production'] as const) {
      expect(() => {
        assertSeedAllowed(appEnv);
      }).toThrow(SeedNotAllowedError);
      await expect(seedDevelopmentData(prisma, appEnv)).rejects.toBeInstanceOf(SeedNotAllowedError);
    }
    expect(await rowCounts()).toMatchObject({ venues: 0, users: 0, products: 0 });
    expect(() => {
      assertSeedAllowed('development');
      assertSeedAllowed('test');
    }).not.toThrow();
    expect(await isDevelopmentDataSeeded(prisma)).toBe(false);
  });

  it('creates the demo venue described in the specification', async () => {
    const result = await seedDevelopmentData(prisma, 'test');
    expect(result.venueId).toBe(SEED_IDS.venue);
    expect(await rowCounts()).toEqual({
      users: 3,
      venues: 1,
      venue_members: 2,
      venue_invitations: 0,
      tables: 8,
      qr_codes: 8,
      guest_sessions: 0,
      categories: 3,
      media_assets: 0,
      products: 9,
      modifier_groups: 1,
      modifiers: 3,
      product_modifier_groups: 3,
      orders: 0,
      order_items: 0,
      order_item_modifiers: 0,
      order_status_history: 0,
      idempotency_keys: 0,
      venue_event_counters: 0,
      order_number_counters: 0,
      outbox_events: 0,
      audit_logs: 0,
      user_credentials: 3,
      user_sessions: 0,
      mfa_factors: 0,
      mfa_recovery_codes: 0,
      password_reset_tokens: 0,
    });

    const venue = await db.owner.query(
      `SELECT name, oib, currency, timezone, acceptance_mode, business_day_cutoff_minutes,
              guest_session_ttl_minutes, unacknowledged_alert_seconds, status
       FROM venues WHERE id = $1`,
      [SEED_IDS.venue],
    );
    expect(venue.rows[0]).toMatchObject({
      name: 'Kafić Demo',
      currency: 'EUR',
      timezone: 'Europe/Zagreb',
      acceptance_mode: 'MANUAL',
      business_day_cutoff_minutes: 300,
      guest_session_ttl_minutes: 180,
      unacknowledged_alert_seconds: 60,
      status: 'ACTIVE',
    });
    expect(isValidOib(venue.rows[0].oib)).toBe(true);
    expect(venue.rows[0].oib.startsWith('0000000000')).toBe(true); // obviously synthetic

    const categories = await db.owner.query<{ hr: string }>(
      `SELECT name_i18n ->> 'hr' AS hr FROM categories ORDER BY sort_order`,
    );
    expect(categories.rows.map((row) => row.hr)).toEqual(['Kava', 'Sokovi', 'Pivo']);
    const group = await db.owner.query<{ hr: string }>(
      `SELECT name_i18n ->> 'hr' AS hr FROM modifier_groups`,
    );
    expect(group.rows.map((row) => row.hr)).toEqual(['Mlijeko']);
  });

  it('roles: owner and waiter are members (A-213: no manager); the platform admin is not a member anywhere', async () => {
    const members = await db.owner.query<{ email: string; roles: string[] }>(
      `SELECT u.email, m.roles::text[] AS roles FROM venue_members m JOIN users u ON u.id = m.user_id ORDER BY u.email`,
    );
    expect(members.rows).toEqual([
      { email: SEED_EMAILS.owner, roles: ['OWNER'] },
      { email: SEED_EMAILS.waiter, roles: ['WAITER'] },
    ]);
    const admins = await db.owner.query<{ email: string }>(
      `SELECT email FROM users WHERE is_platform_admin`,
    );
    expect(admins.rows).toEqual([{ email: SEED_EMAILS.platformAdmin }]);
  });

  it('every seeded user can sign in with the documented development password', async () => {
    // The seeded password must satisfy the same policy the API enforces.
    for (const email of Object.values(SEED_EMAILS))
      expect(checkPasswordPolicy(SEED_DEV_PASSWORD, email)).toEqual([]);

    const credentials = await db.owner.query<{ email: string; password_hash: string }>(
      `SELECT u.email, c.password_hash FROM user_credentials c JOIN users u ON u.id = c.user_id
       ORDER BY u.email`,
    );
    expect(credentials.rows.map((row) => row.email)).toEqual(Object.values(SEED_EMAILS).sort());
    const prefix = `$argon2id$v=19$m=${String(ARGON2ID_PARAMS.memoryCost)},t=${String(ARGON2ID_PARAMS.timeCost)},p=${String(ARGON2ID_PARAMS.parallelism)}$`;
    for (const { password_hash: passwordHash } of credentials.rows) {
      expect(passwordHash.startsWith(prefix)).toBe(true);
      expect(await verify(passwordHash, SEED_DEV_PASSWORD)).toBe(true);
      expect(await verify(passwordHash, `${SEED_DEV_PASSWORD}x`)).toBe(false);
    }
    // The seed never enrols MFA: the first sign-in goes through enrolment.
    expect((await rowCounts()).mfa_factors).toBe(0);
  });

  it('re-seeding resets a changed password and clears a lockout', async () => {
    await db.owner.query(
      `UPDATE user_credentials
       SET failed_attempts = 10, locked_until = now() + interval '15 minutes'
       WHERE user_id = $1`,
      [SEED_IDS.users.waiter],
    );
    await seedDevelopmentData(prisma, 'test');
    const credential = await db.owner.query<{
      failed_attempts: number;
      locked_until: Date | null;
      password_hash: string;
    }>(
      `SELECT failed_attempts, locked_until, password_hash FROM user_credentials WHERE user_id = $1`,
      [SEED_IDS.users.waiter],
    );
    expect(credential.rows[0]).toMatchObject({ failed_attempts: 0, locked_until: null });
    expect(await verify(credential.rows[0]?.password_hash ?? '', SEED_DEV_PASSWORD)).toBe(true);
    expect((await rowCounts()).user_credentials).toBe(3);
  });

  it('is idempotent: a second run changes no row count and no identity', async () => {
    const before = await rowCounts();
    const idsBefore = await db.owner.query<{ id: string }>(`SELECT id FROM products ORDER BY id`);
    await seedDevelopmentData(prisma, 'test');
    await seedDevelopmentData(prisma, 'development');
    expect(await rowCounts()).toEqual(before);
    const idsAfter = await db.owner.query<{ id: string }>(`SELECT id FROM products ORDER BY id`);
    expect(idsAfter.rows).toEqual(idsBefore.rows);
  });

  it('base prices (A-225): some the same as the price, some lower, one product without', async () => {
    const { rows } = await db.owner.query<{ price: number; base: number | null; day: string }>(
      `SELECT price_gross AS price, base_price_gross AS base, base_price_date::text AS day
         FROM products`,
    );
    const priced = rows.filter((row) => row.base !== null);
    expect(rows.length - priced.length).toBe(1);
    expect(priced.some((row) => row.base === row.price)).toBe(true);
    expect(priced.some((row) => (row.base ?? 0) < row.price)).toBe(true);
    expect(priced.every((row) => (row.base ?? 0) <= row.price)).toBe(true);
    expect(new Set(priced.map((row) => row.day))).toEqual(new Set(['2026-09-10']));
  });

  it('restores seeded rows that were changed, without duplicating them', async () => {
    await db.owner.query(`UPDATE products SET price_gross = 1 WHERE id = $1`, [
      SEED_IDS.product(1),
    ]);
    await db.owner.query(`UPDATE tables SET ordering_enabled = false WHERE id = $1`, [
      SEED_IDS.table(1),
    ]);
    await seedDevelopmentData(prisma, 'test');
    const product = await db.owner.query<{ price_gross: number }>(
      `SELECT price_gross FROM products WHERE id = $1`,
      [SEED_IDS.product(1)],
    );
    expect(product.rows[0]?.price_gross).toBe(180);
    const table = await db.owner.query<{ ordering_enabled: boolean }>(
      `SELECT ordering_enabled FROM tables WHERE id = $1`,
      [SEED_IDS.table(1)],
    );
    expect(table.rows[0]?.ordering_enabled).toBe(true);
    expect((await rowCounts()).products).toBe(9);
  });

  it('seed --if-empty (the demo stack) leaves a seeded database as it is', async () => {
    expect(await isDevelopmentDataSeeded(prisma)).toBe(true);
    await db.owner.query(`UPDATE products SET price_gross = 999 WHERE id = $1`, [
      SEED_IDS.product(1),
    ]);
    const before = await rowCounts();
    const output = execFileSync(
      process.execPath,
      ['--import', 'tsx', 'prisma/seed.ts', '--if-empty'],
      {
        cwd: fileURLToPath(new URL('../', import.meta.url)),
        env: { ...process.env, APP_ENV: 'test', DATABASE_MIGRATION_URL: db.ownerUrl },
        encoding: 'utf8',
      },
    );
    expect(output).toContain('Already seeded');
    expect(await rowCounts()).toEqual(before);
    const product = await db.owner.query<{ price_gross: number }>(
      `SELECT price_gross FROM products WHERE id = $1`,
      [SEED_IDS.product(1)],
    );
    expect(product.rows[0]?.price_gross).toBe(999);
    await seedDevelopmentData(prisma, 'test'); // back to the seeded menu for the tests below
  });

  it('development QR tokens are deterministic, well-formed and resolvable by the runtime role', async () => {
    expect(devQrToken(1)).toBe(devQrToken(1));
    const tokens = Array.from({ length: SEED_TABLE_COUNT }, (_, index) => devQrToken(index + 1));
    expect(new Set(tokens).size).toBe(SEED_TABLE_COUNT);
    for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    for (let number = 1; number <= SEED_TABLE_COUNT; number += 1) {
      const resolved = await db.app.query<{
        venue_id: string;
        table_id: string;
        qr_status: string;
      }>(`SELECT venue_id, table_id, qr_status FROM resolve_qr_token($1)`, [
        tokenHash(devQrToken(number)),
      ]);
      expect(resolved.rows).toEqual([
        { venue_id: SEED_IDS.venue, table_id: SEED_IDS.table(number), qr_status: 'ACTIVE' },
      ]);
    }
    // The raw token is never stored.
    const stored = await db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM qr_codes WHERE token_hash = ANY($1::bpchar[]) OR token_prefix = ANY($1::text[])`,
      [tokens],
    );
    expect(stored.rows[0]?.n).toBe('0');
  });

  it('the seeded menu is readable by the runtime role inside the venue context only', async () => {
    const inside = await inContext(db.app, { venueId: SEED_IDS.venue }, async (client) => {
      const result = await client.query<{ hr: string; price_gross: number }>(
        `SELECT name_i18n ->> 'hr' AS hr, price_gross FROM products WHERE active AND available ORDER BY sort_order`,
      );
      return result.rows;
    });
    expect(inside).toHaveLength(9);
    expect(inside[0]).toEqual({ hr: 'Espresso', price_gross: 180 });
    for (const product of inside) expect(Number.isInteger(product.price_gross)).toBe(true);

    const outside = await db.app.query(`SELECT 1 FROM products`);
    expect(outside.rowCount).toBe(0);
  });
});
