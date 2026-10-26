import { execFileSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { uuidv7 } from '@tableflow/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  decryptMfaSecret,
  encryptMfaSecret,
  mfaKeyId,
  mfaKeyring,
} from '../src/crypto/mfa-envelope.ts';
import { readMigrations } from '../src/migrations.ts';
import { reencryptMfaSecrets } from '../src/ops/mfa-reencrypt.ts';
import { BOOTSTRAP_LINK_MINUTES, bootstrapPlatformAdmin } from '../src/ops/bootstrap.ts';
import { compareSnapshots, inspectDatabase } from '../src/ops/inspect.ts';
import { prismaEngineUrl } from '../src/ops/prisma-url.ts';
import { libpqEnvironment, restoreDrill, safeToolError } from '../src/ops/restore-drill.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  insertOrder,
} from '../src/testing/index.ts';

/**
 * Operations tooling (phase 12): the checks run after a migration or a
 * restore, the logical restore drill, and the first platform administrator
 * of a new environment.
 */

let db: TestDatabase;
let venue: VenueFixture;

/** A database migrated the offline way records its history like this. */
async function recordHistory(names: readonly string[]): Promise<void> {
  await db.owner.query(`CREATE SCHEMA IF NOT EXISTS tableflow_offline`);
  await db.owner.query(
    `CREATE TABLE IF NOT EXISTS tableflow_offline.applied_migrations (
       name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
  );
  await db.owner.query(`DELETE FROM tableflow_offline.applied_migrations`);
  for (const name of names) {
    await db.owner.query(`INSERT INTO tableflow_offline.applied_migrations (name) VALUES ($1)`, [
      name,
    ]);
  }
}

async function placeOrder(): Promise<string> {
  const order = await insertOrder(db.owner, venue);
  // What the API writes with every order: its first history row.
  await db.owner.query(
    `INSERT INTO order_status_history (id, venue_id, order_id, from_status, to_status, actor_type)
     VALUES (tf_uuidv7(), $1, $2, NULL, 'PENDING', 'SYSTEM')`,
    [venue.venueId, order.orderId],
  );
  return order.orderId;
}

const inspect = () => inspectDatabase(db.owner);
const messages = async () => (await inspect()).findings.map((finding) => finding.message);

beforeAll(async () => {
  db = await createTestDatabase('ops');
  venue = await createVenueFixture(db.owner, 'Ops');
  await placeOrder();
  await placeOrder();
});

afterAll(async () => {
  await db.drop();
});

describe('inspectDatabase()', () => {
  it('reports a database without a migration history', async () => {
    expect(await messages()).toEqual(['no migration history table']);
  });

  it('a fully migrated database with real orders passes every check', async () => {
    await recordHistory(readMigrations().map((m) => m.name));
    const report = await inspect();
    expect(report).toMatchObject({
      ok: true,
      migrationHistory: 'offline',
      migrationsApplied: readMigrations().length,
      migrationsExpected: readMigrations().length,
      findings: [],
    });
    expect(report.snapshot.counts.orders).toBe(2);
    expect(report.snapshot.counts.order_status_history).toBe(2);
  });

  it('names a missing migration and one the code does not know', async () => {
    const names = readMigrations().map((m) => m.name);
    await recordHistory([...names.slice(0, -1), '20991231000000_from_the_future']);
    try {
      expect(await messages()).toEqual([
        `${names.at(-1) ?? ''} not applied`,
        '20991231000000_from_the_future is applied but not in this release (database is newer than the code)',
      ]);
    } finally {
      await recordHistory(names);
    }
  });

  it('names a tenant table whose row level security was switched off', async () => {
    await db.owner.query(`ALTER TABLE products DISABLE ROW LEVEL SECURITY`);
    try {
      expect(await messages()).toEqual(['row level security is off on products']);
    } finally {
      await db.owner.query(`ALTER TABLE products ENABLE ROW LEVEL SECURITY`);
    }
  });

  it('notices an order number counter behind its orders (numbers would repeat)', async () => {
    await db.owner.query(`UPDATE order_number_counters SET last_number = 0`);
    try {
      expect(await messages()).toEqual(['an order number counter is behind its orders (1)']);
    } finally {
      await db.owner.query(
        `UPDATE order_number_counters c SET last_number = m.top
           FROM (SELECT venue_id, business_date, max(number) AS top FROM orders
                  GROUP BY venue_id, business_date) m
          WHERE c.venue_id = m.venue_id AND c.business_date = m.business_date`,
      );
    }
    expect((await inspect()).ok).toBe(true);
  });

  it('a snapshot comparison flags lost rows, tolerating cleanup and later writes', () => {
    const before = {
      asOf: '2026-10-20T10:00:00.000Z',
      counts: { orders: 5, guest_sessions: 9, order_number_counters: 3 },
      undated: ['order_number_counters'],
    };
    const after = (counts: Record<string, number>) => ({ asOf: before.asOf, counts });
    // Cleanup removed sessions; a counter row was added after the snapshot.
    expect(
      compareSnapshots(before, after({ orders: 5, guest_sessions: 2, order_number_counters: 4 })),
    ).toEqual([]);
    expect(
      compareSnapshots(before, after({ orders: 4, guest_sessions: 10, order_number_counters: 2 })),
    ).toEqual([
      { check: 'counts', message: 'orders: 4 rows, expected 5' },
      { check: 'counts', message: 'guest_sessions: 10 rows, expected 9' },
      { check: 'counts', message: 'order_number_counters: 2 rows, expected 3' },
    ]);
    expect(compareSnapshots(before, after({ orders: 6, order_number_counters: 3 }))).toEqual([
      { check: 'counts', message: 'orders: 6 rows, expected 5' },
      { check: 'counts', message: 'table guest_sessions is missing' },
    ]);
  });
});

describe('libpqEnvironment()', () => {
  it('moves the connection, password included, out of the command line', () => {
    expect(
      libpqEnvironment(
        'postgresql://tf_owner:p%40ss%3Aword@db.internal:6543/tableflow?sslmode=verify-full&sslrootcert=/etc/ca.pem',
      ),
    ).toEqual({
      PGHOST: 'db.internal',
      PGPORT: '6543',
      PGUSER: 'tf_owner',
      PGPASSWORD: 'p@ss:word',
      PGDATABASE: 'tableflow',
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: '/etc/ca.pem',
    });
    // libpq's require/verify-ca would not check the host name: always verify-full.
    expect(libpqEnvironment('postgresql://u:p@db.internal/x?sslmode=require')).toMatchObject({
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: 'system',
    });
    expect(libpqEnvironment('postgresql://u:p@localhost/x')).not.toHaveProperty('PGSSLMODE');
  });

  it('shows only the error lines of a tool, never quoted row data', () => {
    const stderr = [
      'pg_restore: error: COPY failed for table "users": ERROR:  duplicate key value',
      'DETAIL:  Key (email)=(someone@example.test) already exists.',
      'CONTEXT:  COPY users, line 1: "0190 someone@example.test $argon2id$v=19$..."',
      'pg_restore: warning: errors ignored on restore: 1',
    ].join('\n');
    const shown = safeToolError(stderr);
    expect(shown).toContain('duplicate key value');
    expect(shown).not.toContain('someone@example.test');
    expect(shown).not.toContain('argon2id');
    expect(safeToolError('')).toBe('no error text');
  });
});

describe('prismaEngineUrl()', () => {
  it("keeps the migration connection as strict as the application's", () => {
    expect(
      prismaEngineUrl(
        'postgresql://tf_owner:secret@db.internal/tableflow?sslmode=verify-full&sslrootcert=/etc/ca.pem',
      ),
    ).toBe(
      'postgresql://tf_owner:secret@db.internal/tableflow?sslmode=require&sslaccept=strict&sslcert=%2Fetc%2Fca.pem',
    );
    expect(prismaEngineUrl('postgresql://u:p@h/db?sslmode=require')).toBe(
      'postgresql://u:p@h/db?sslmode=require&sslaccept=strict',
    );
    // Development without TLS is left alone.
    expect(prismaEngineUrl('postgresql://u:p@localhost/db')).toBe('postgresql://u:p@localhost/db');
  });
});

function hasPgDump(): boolean {
  try {
    const version = execFileSync('pg_dump', ['--version'], { encoding: 'utf8' });
    return /\b(1[6-9]|[2-9]\d)\./.test(version);
  } catch {
    return false;
  }
}

describe('restoreDrill()', () => {
  it('dumps, restores into a new database, verifies against the source and drops the copy', async (context) => {
    if (!hasPgDump()) {
      // CI installs PostgreSQL 16 client tools and must run it.
      if (process.env.CI !== undefined) throw new Error('pg_dump 16+ is not available');
      return context.skip();
    }
    const copy = `${db.name}_copy`;
    const report = await restoreDrill({
      sourceUrl: db.ownerUrl,
      targetUrl: db.ownerUrl,
      copyName: copy,
    });
    expect(report.inspection.findings).toEqual([]);
    expect(report).toMatchObject({ ok: true, copy, kept: false });
    expect(report.dumpBytes).toBeGreaterThan(0);
    expect(report.inspection.snapshot.counts.orders).toBe(2);
    const left = await db.owner.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [copy]);
    expect(left.rowCount).toBe(0);
  }, 120_000);

  it('refuses to restore over an existing database', async () => {
    await expect(
      restoreDrill({ sourceUrl: db.ownerUrl, targetUrl: db.ownerUrl, copyName: db.name }),
    ).rejects.toThrow(/already exists|pg_dump/);
    // The source itself is untouched.
    expect((await inspect()).snapshot.counts.orders).toBe(2);
  });
});

describe('bootstrapPlatformAdmin()', () => {
  // One connection: the function runs a transaction on it.
  let client: pg.PoolClient;
  beforeAll(async () => {
    client = await db.owner.connect();
  });
  afterAll(() => {
    client.release();
  });

  it('creates the first administrator with a one-time link and no known password, audited', async () => {
    const created = await bootstrapPlatformAdmin(client, {
      email: '  First.Admin@Example.Test ',
      name: 'Prvi Administrator',
    });
    expect(created.expiresInMinutes).toBe(BOOTSTRAP_LINK_MINUTES);
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const user = await db.owner.query<{ email: string; is_platform_admin: boolean }>(
      `SELECT email, is_platform_admin FROM users WHERE id = $1`,
      [created.userId],
    );
    expect(user.rows[0]).toEqual({ email: 'first.admin@example.test', is_platform_admin: true });
    const credentials = await db.owner.query<{ password_hash: string }>(
      `SELECT password_hash FROM user_credentials WHERE user_id = $1`,
      [created.userId],
    );
    expect(credentials.rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    // Only the hash is stored; the link works once, through the normal reset path.
    const stored = await db.owner.query<{ token_hash: string; minutes: string }>(
      `SELECT token_hash, round(extract(epoch FROM expires_at - created_at) / 60)::text AS minutes
         FROM password_reset_tokens WHERE user_id = $1`,
      [created.userId],
    );
    expect(stored.rows).toEqual([
      {
        token_hash: createHash('sha256').update(created.token).digest('hex'),
        minutes: String(BOOTSTRAP_LINK_MINUTES),
      },
    ]);
    const consumed = await db.app.query<{ user_id: string | null }>(
      `SELECT auth_consume_reset_token($1) AS user_id`,
      [stored.rows[0]?.token_hash],
    );
    expect(consumed.rows[0]?.user_id).toBe(created.userId);
    const audit = await db.owner.query(
      `SELECT 1 FROM audit_logs
        WHERE action = 'platform.admin_bootstrapped' AND entity_id = $1 AND actor_type = 'SYSTEM'`,
      [created.userId],
    );
    expect(audit.rowCount).toBe(1);
  });

  it('refuses a second one unless asked, and an e-mail that exists', async () => {
    await expect(
      bootstrapPlatformAdmin(client, { email: 'second@example.test', name: 'Drugi' }),
    ).rejects.toThrow('a platform administrator exists already');
    await expect(
      bootstrapPlatformAdmin(client, {
        email: 'first.admin@example.test',
        name: 'Isti',
        additional: true,
      }),
    ).rejects.toThrow('a user with this e-mail exists already');
    const second = await bootstrapPlatformAdmin(client, {
      email: 'second@example.test',
      name: 'Drugi',
      additional: true,
    });
    expect(second.userId).not.toBe('');
    // Nothing half-done from the refused attempts.
    const admins = await db.owner.query(`SELECT 1 FROM users WHERE is_platform_admin`);
    expect(admins.rowCount).toBe(2);
  });

  it('validates its input before touching the database', async () => {
    await expect(bootstrapPlatformAdmin(client, { email: 'nope', name: 'X' })).rejects.toThrow(
      '--email',
    );
    await expect(
      bootstrapPlatformAdmin(client, { email: 'ok@example.test', name: ' ' }),
    ).rejects.toThrow('--name');
  });
});

describe('MFA key rotation in the database (A-171)', () => {
  const oldKey = randomBytes(32);
  const newKey = randomBytes(32);
  const strayKey = randomBytes(32);
  const secret = Buffer.from('a-totp-secret-20byte');

  /** v1, exactly as written before phase 13. */
  const legacy = (userId: string, key: Buffer) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(userId, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
    return [iv, ciphertext, cipher.getAuthTag()].map((p) => p.toString('base64url')).join('.');
  };

  async function factor(envelope: (userId: string) => string): Promise<string> {
    const userId = uuidv7();
    await db.owner.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'MFA')`, [
      userId,
      `mfa-${userId}@example.test`,
    ]);
    await db.owner.query(
      `INSERT INTO mfa_factors (id, user_id, secret_encrypted, confirmed_at)
       VALUES (tf_uuidv7(), $1, $2, now())`,
      [userId, envelope(userId)],
    );
    return userId;
  }

  const stored = async (userId: string) =>
    (
      await db.owner.query<{ secret_encrypted: string }>(
        `SELECT secret_encrypted FROM mfa_factors WHERE user_id = $1`,
        [userId],
      )
    ).rows[0]?.secret_encrypted ?? '';

  it('the runtime role still cannot replace a confirmed secret; the database accepts both formats', async () => {
    const userId = await factor((id) => legacy(id, oldKey));
    const fresh = encryptMfaSecret(secret, newKey, userId);
    const client = await db.app.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
      await expect(
        client.query(`UPDATE mfa_factors SET secret_encrypted = $1 WHERE user_id = $2`, [
          fresh,
          userId,
        ]),
      ).rejects.toThrow('a confirmed MFA factor cannot be replaced');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    // A malformed envelope is refused even for the owner.
    await expect(
      db.owner.query(`UPDATE mfa_factors SET secret_encrypted = 'v3.x.y' WHERE user_id = $1`, [
        userId,
      ]),
    ).rejects.toThrow(/mfa_factors_secret_encrypted_format/);
  });

  it('rewrites v1 and old-key envelopes with the current key, leaves current ones, reports undecryptable ones', async () => {
    await db.owner.query(`DELETE FROM mfa_factors`);
    const v1 = await factor((id) => legacy(id, oldKey));
    const old = await factor((id) => encryptMfaSecret(secret, oldKey, id));
    const current = await factor((id) => encryptMfaSecret(secret, newKey, id));
    const stray = await factor((id) => encryptMfaSecret(secret, strayKey, id));
    const before = { current: await stored(current), stray: await stored(stray) };
    const ring = mfaKeyring(newKey.toString('base64'), [oldKey.toString('base64')]);

    const client = await db.owner.connect();
    try {
      const report = await reencryptMfaSecrets(client, ring);
      expect(report).toEqual({ total: 4, alreadyCurrent: 1, rewritten: 2, skipped: 0, failed: 1 });
      // A second run has nothing left to do (except the one it cannot open).
      expect(await reencryptMfaSecrets(client, ring)).toMatchObject({ rewritten: 0, failed: 1 });
    } finally {
      client.release();
    }
    for (const userId of [v1, old]) {
      const envelope = await stored(userId);
      expect(envelope.split('.')[1]).toBe(mfaKeyId(newKey));
      // The new key alone opens it now: the old one can be retired.
      expect(decryptMfaSecret(envelope, newKey, userId).equals(secret)).toBe(true);
    }
    expect(await stored(current)).toBe(before.current);
    expect(await stored(stray)).toBe(before.stray);
    const audit = await db.owner.query<{ after: unknown }>(
      `SELECT after FROM audit_logs WHERE action = 'mfa.keys_rotated' ORDER BY created_at, id`,
    );
    expect(audit.rows[0]?.after).toEqual({
      total: 4,
      alreadyCurrent: 1,
      rewritten: 2,
      skipped: 0,
      failed: 1,
    });
    expect(JSON.stringify(audit.rows)).not.toContain(secret.toString());
  });
});
