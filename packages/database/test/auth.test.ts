import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type AuthFixture,
  FAKE_ENCRYPTED_SECRET,
  FAKE_PASSWORD_HASH,
  type TestDatabase,
  type VenueFixture,
  createAuthFixture,
  createTestDatabase,
  createVenueFixture,
  inContext,
  inRolledBackContext,
  randomTokenHash,
  sqlStateOfRejection,
} from '../src/testing/index.ts';

/**
 * Authentication tables: integrity, Row Level Security as the runtime role,
 * and the SECURITY DEFINER functions the API uses before a context exists.
 */

let db: TestDatabase;
let a: VenueFixture;
let b: VenueFixture;
let ownerAuth: AuthFixture;
let waiterAuth: AuthFixture;
let otherAuth: AuthFixture;

const AUTH_TABLES = [
  'user_credentials',
  'user_sessions',
  'mfa_factors',
  'mfa_recovery_codes',
  'password_reset_tokens',
] as const;

const PERMISSION_DENIED = '42501';

beforeAll(async () => {
  db = await createTestDatabase('auth');
  a = await createVenueFixture(db.owner, 'A');
  b = await createVenueFixture(db.owner, 'B');
  ownerAuth = await createAuthFixture(db.owner, a.ownerUserId);
  waiterAuth = await createAuthFixture(db.owner, a.waiterUserId);
  otherAuth = await createAuthFixture(db.owner, b.ownerUserId);
});

afterAll(async () => {
  await db.drop();
});

const rejected = (sql: string, params: unknown[] = []) =>
  sqlStateOfRejection(db.owner.query(sql, params));

async function newUser(label: string): Promise<string> {
  const id = uuidv7();
  await db.owner.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [
    id,
    `${label}-${id}@example.test`,
    label,
  ]);
  return id;
}

describe('nothing secret can be stored in the clear', () => {
  it.each([
    ['a plaintext password', 'correct horse battery staple'],
    ['a bcrypt hash', '$2b$12$abcdefghijklmnopqrstuuJ8rN0aD8w4qQ9b1Zr5c7m2nXyP3kL6e'],
    ['an argon2i hash', FAKE_PASSWORD_HASH.replace('argon2id', 'argon2i')],
    ['an empty string', ''],
  ])('user_credentials rejects %s', async (_name, value) => {
    expect(
      await rejected(`UPDATE user_credentials SET password_hash = $1 WHERE user_id = $2`, [
        value,
        a.ownerUserId,
      ]),
    ).toBe(E.CHECK_VIOLATION);
  });

  it('mfa_factors rejects a bare base32 TOTP secret', async () => {
    const userId = await newUser('mfa-plain');
    expect(
      await rejected(
        `INSERT INTO mfa_factors (id, user_id, secret_encrypted) VALUES ($1, $2, 'JBSWY3DPEHPK3PXP')`,
        [uuidv7(), userId],
      ),
    ).toBe(E.CHECK_VIOLATION);
  });

  it('lockout counters cannot go negative', async () => {
    const userId = await newUser('negative-counter');
    const factorId = uuidv7();
    await db.owner.query(
      `INSERT INTO mfa_factors (id, user_id, secret_encrypted) VALUES ($1, $2, $3)`,
      [factorId, userId, FAKE_ENCRYPTED_SECRET],
    );
    const fresh = await db.owner.query(
      `SELECT failed_attempts, locked_until FROM mfa_factors WHERE id = $1`,
      [factorId],
    );
    expect(fresh.rows[0]).toEqual({ failed_attempts: 0, locked_until: null });
    expect(
      await rejected(`UPDATE mfa_factors SET failed_attempts = -1 WHERE id = $1`, [factorId]),
    ).toBe(E.CHECK_VIOLATION);
    expect(
      await rejected(`UPDATE user_credentials SET failed_attempts = -1 WHERE user_id = $1`, [
        a.ownerUserId,
      ]),
    ).toBe(E.CHECK_VIOLATION);
  });

  it.each([
    ['user_sessions', 'ip_hash', '192.168.1.20'],
    ['mfa_recovery_codes', 'code_hash', 'ABCDE-FGHJK'],
    ['password_reset_tokens', 'token_hash', 'plain-reset-token'],
  ])('%s.%s rejects a raw value', async (table, column, value) => {
    expect(
      await rejected(`UPDATE ${table} SET ${column} = $1 WHERE user_id = $2`, [
        value,
        a.waiterUserId,
      ]),
    ).toBe(E.CHECK_VIOLATION);
  });
});

describe('nothing secret can be stored in the clear (sessions)', () => {
  it('user_sessions rejects a raw session token', async () => {
    // token_hash is immutable, so this is probed with an INSERT.
    expect(
      await rejected(
        `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, absolute_expires_at)
         VALUES ($1, $2, 'plain-session-token', now() + interval '1 hour', now() + interval '1 day')`,
        [uuidv7(), a.waiterUserId],
      ),
    ).toBe(E.CHECK_VIOLATION);
  });
});

describe('integrity', () => {
  it('a session can never outlive its absolute limit', async () => {
    expect(
      await rejected(
        `UPDATE user_sessions SET expires_at = absolute_expires_at + interval '1 second' WHERE id = $1`,
        [ownerAuth.sessionId],
      ),
    ).toBe(E.CHECK_VIOLATION);
    await db.owner.query(
      `UPDATE user_sessions SET expires_at = absolute_expires_at WHERE id = $1`,
      [waiterAuth.sessionId],
    );
  });

  it.each([
    ['token_hash', `'${'f'.repeat(64)}'`],
    ['created_at', `created_at - interval '1 day'`],
    ['absolute_expires_at', `absolute_expires_at + interval '30 days'`],
    ['id', `'0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07'`],
  ])('session %s is immutable', async (column, expression) => {
    expect(
      await rejected(`UPDATE user_sessions SET ${column} = ${expression} WHERE id = $1`, [
        ownerAuth.sessionId,
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it('a revoked session can never be revived or changed', async () => {
    const userId = await newUser('revoked');
    const sessionId = uuidv7();
    await db.owner.query(
      `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, now() + interval '1 hour', now() + interval '1 day')`,
      [sessionId, userId, randomTokenHash()],
    );
    await db.owner.query(
      `UPDATE user_sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1`,
      [sessionId],
    );
    for (const assignment of [
      `revoked_at = NULL, revoked_reason = NULL`,
      `expires_at = now() + interval '2 hours'`,
      `mfa_verified_at = now()`,
      `last_seen_at = now()`,
    ]) {
      expect(
        await rejected(`UPDATE user_sessions SET ${assignment} WHERE id = $1`, [sessionId]),
        assignment,
      ).toBe(E.IMMUTABLE_COLUMN);
    }
  });

  it.each(AUTH_TABLES)('%s: a row can never be moved to another user', async (table) => {
    expect(
      await rejected(`UPDATE ${table} SET user_id = $1 WHERE user_id = $2`, [
        b.ownerUserId,
        a.waiterUserId,
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it('a user has at most one MFA factor and one credentials row', async () => {
    expect(
      await rejected(
        `INSERT INTO mfa_factors (id, user_id, secret_encrypted) VALUES ($1, $2, $3)`,
        [uuidv7(), a.ownerUserId, FAKE_ENCRYPTED_SECRET],
      ),
    ).toBe(E.UNIQUE_VIOLATION);
    expect(
      await rejected(`INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)`, [
        a.ownerUserId,
        FAKE_PASSWORD_HASH,
      ]),
    ).toBe(E.UNIQUE_VIOLATION);
  });

  it('a pending factor can be replaced; a confirmed one only by the owner role', async () => {
    const userId = await newUser('factor');
    const factorId = uuidv7();
    await db.owner.query(
      `INSERT INTO mfa_factors (id, user_id, secret_encrypted) VALUES ($1, $2, $3)`,
      [factorId, userId, FAKE_ENCRYPTED_SECRET],
    );
    const other = FAKE_ENCRYPTED_SECRET.replace(/c/g, 'd');
    await db.owner.query(`UPDATE mfa_factors SET secret_encrypted = $2 WHERE id = $1`, [
      factorId,
      other,
    ]);
    // A step may only be recorded on a confirmed factor.
    expect(
      await rejected(`UPDATE mfa_factors SET last_used_step = 1 WHERE id = $1`, [factorId]),
    ).toBe(E.CHECK_VIOLATION);

    await db.owner.query(
      `UPDATE mfa_factors SET confirmed_at = now(), last_used_step = 100 WHERE id = $1`,
      [factorId],
    );
    // Since A-171 the table owner (only the `ops reencrypt-mfa` job) may rewrite
    // a confirmed secret under a new key; the API role still cannot (ops.test.ts).
    await db.owner.query(`UPDATE mfa_factors SET secret_encrypted = $2 WHERE id = $1`, [
      factorId,
      FAKE_ENCRYPTED_SECRET,
    ]);
    expect(
      await rejected(
        `UPDATE mfa_factors SET confirmed_at = NULL, last_used_step = NULL WHERE id = $1`,
        [factorId],
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it('the accepted TOTP step only moves forward (replay protection in the database)', async () => {
    const userId = await newUser('replay');
    const factorId = uuidv7();
    await db.owner.query(
      `INSERT INTO mfa_factors (id, user_id, secret_encrypted, confirmed_at, last_used_step) VALUES ($1, $2, $3, now(), 500)`,
      [factorId, userId, FAKE_ENCRYPTED_SECRET],
    );
    // What the application runs: succeeds only for a NEWER step.
    const accept = (step: number) =>
      db.owner.query(
        `UPDATE mfa_factors SET last_used_step = $2 WHERE id = $1 AND (last_used_step IS NULL OR last_used_step < $2)`,
        [factorId, step],
      );
    expect((await accept(500)).rowCount).toBe(0); // same code again
    expect((await accept(499)).rowCount).toBe(0); // older code
    expect((await accept(501)).rowCount).toBe(1);
    // Even a statement without the guard cannot go back.
    expect(
      await rejected(`UPDATE mfa_factors SET last_used_step = 400 WHERE id = $1`, [factorId]),
    ).toBe(E.IMMUTABLE_COLUMN);
    expect(
      await rejected(`UPDATE mfa_factors SET last_used_step = NULL WHERE id = $1`, [factorId]),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it('a used recovery code or reset token stays used', async () => {
    const userId = await newUser('single-use');
    const fixture = await createAuthFixture(db.owner, userId);
    await db.owner.query(`UPDATE mfa_recovery_codes SET used_at = now() WHERE id = $1`, [
      fixture.recoveryCodeId,
    ]);
    await db.owner.query(`UPDATE password_reset_tokens SET used_at = now() WHERE id = $1`, [
      fixture.resetTokenId,
    ]);
    expect(
      await rejected(`UPDATE mfa_recovery_codes SET used_at = NULL WHERE id = $1`, [
        fixture.recoveryCodeId,
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
    expect(
      await rejected(
        `UPDATE password_reset_tokens SET used_at = NULL, expires_at = now() + interval '1 day' WHERE id = $1`,
        [fixture.resetTokenId],
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it('a user with authentication data cannot be deleted', async () => {
    expect(await rejected(`DELETE FROM users WHERE id = $1`, [b.ownerUserId])).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );
  });
});

describe('Row Level Security: authentication data belongs to one user', () => {
  it.each(AUTH_TABLES)(
    '%s: no context sees nothing, a venue context sees nothing',
    async (table) => {
      expect((await db.app.query(`SELECT 1 FROM ${table}`)).rowCount).toBe(0);
      await inContext(db.app, { venueId: a.venueId }, async (client) => {
        expect((await client.query(`SELECT 1 FROM ${table}`)).rowCount).toBe(0);
      });
    },
  );

  it.each(AUTH_TABLES)('%s: a user sees exactly their own rows', async (table) => {
    await inContext(db.app, { venueId: a.venueId, userId: a.ownerUserId }, async (client) => {
      const rows = await client.query<{ user_id: string }>(`SELECT user_id FROM ${table}`);
      expect(rows.rowCount).toBeGreaterThan(0);
      expect([...new Set(rows.rows.map((row) => row.user_id))]).toEqual([a.ownerUserId]);
    });
  });

  it('a colleague in the same venue, even the owner, cannot read your sessions or credentials', async () => {
    await inContext(db.app, { venueId: a.venueId, userId: a.ownerUserId }, async (client) => {
      for (const table of AUTH_TABLES) {
        const rows = await client.query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [
          a.waiterUserId,
        ]);
        expect(rows.rowCount, table).toBe(0);
      }
      const byToken = await client.query(`SELECT 1 FROM user_sessions WHERE token_hash = $1`, [
        waiterAuth.sessionTokenHash,
      ]);
      expect(byToken.rowCount).toBe(0);
    });
  });

  it('a user cannot modify, revoke or create authentication rows of another user', async () => {
    const ctx = { venueId: a.venueId, userId: a.ownerUserId };
    await inRolledBackContext(db.app, ctx, async (client) => {
      const updates: [string, string][] = [
        [
          'user_credentials',
          `password_hash = '${FAKE_PASSWORD_HASH}', failed_attempts = 0, locked_until = NULL`,
        ],
        ['user_sessions', `revoked_at = now()`],
        ['user_sessions', `mfa_verified_at = now()`],
        ['mfa_factors', `last_used_step = 999999`],
        ['mfa_recovery_codes', `used_at = now()`],
        ['password_reset_tokens', `used_at = now()`],
      ];
      for (const [table, assignment] of updates) {
        const result = await client.query(`UPDATE ${table} SET ${assignment} WHERE user_id = $1`, [
          a.waiterUserId,
        ]);
        expect(result.rowCount, `${table}: ${assignment}`).toBe(0);
      }
    });

    const inserts: [string, unknown[]][] = [
      [
        `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, absolute_expires_at)
         VALUES ($1, $2, $3, now() + interval '1 hour', now() + interval '1 day')`,
        [uuidv7(), a.waiterUserId, randomTokenHash()],
      ],
      [
        `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')`,
        [uuidv7(), a.waiterUserId, randomTokenHash()],
      ],
      [
        `INSERT INTO mfa_recovery_codes (id, user_id, code_hash) VALUES ($1, $2, $3)`,
        [uuidv7(), a.waiterUserId, randomTokenHash()],
      ],
    ];
    for (const [sql, params] of inserts) {
      expect(
        await sqlStateOfRejection(
          inRolledBackContext(db.app, ctx, (client) => client.query(sql, params)),
        ),
      ).toBe(E.RLS_VIOLATION);
    }
  });

  it('a user can create and revoke their own session', async () => {
    const sessionId = uuidv7();
    await inContext(db.app, { userId: a.secondWaiterUserId }, async (client) => {
      await client.query(
        `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, absolute_expires_at)
         VALUES ($1, $2, $3, now() + interval '1 hour', now() + interval '1 day')`,
        [sessionId, a.secondWaiterUserId, randomTokenHash()],
      );
      const revoked = await client.query(
        `UPDATE user_sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1 AND revoked_at IS NULL`,
        [sessionId],
      );
      expect(revoked.rowCount).toBe(1);
    });
  });

  it('the runtime role cannot insert credentials directly or delete any authentication row', async () => {
    const ctx = { userId: a.secondWaiterUserId };
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, ctx, (client) =>
          client.query(`INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)`, [
            a.secondWaiterUserId,
            FAKE_PASSWORD_HASH,
          ]),
        ),
      ),
    ).toBe(PERMISSION_DENIED);
    for (const table of AUTH_TABLES) {
      expect(
        await sqlStateOfRejection(
          inRolledBackContext(db.app, ctx, (client) => client.query(`DELETE FROM ${table}`)),
        ),
        table,
      ).toBe(PERMISSION_DENIED);
    }
  });
});

describe('auth_find_user_by_email()', () => {
  it('finds a user with credentials, case-insensitively and trimmed, without any context', async () => {
    for (const email of [
      'owner-a@example.test',
      'OWNER-A@Example.TEST',
      '  owner-a@example.test  ',
    ]) {
      const result = await db.app.query(`SELECT * FROM auth_find_user_by_email($1)`, [email]);
      expect(result.rows, email).toEqual([
        {
          user_id: a.ownerUserId,
          email: 'owner-a@example.test',
          name: 'Owner',
          status: 'ACTIVE',
          is_platform_admin: false,
          password_hash: FAKE_PASSWORD_HASH,
          failed_attempts: 0,
          locked_until: null,
        },
      ]);
    }
  });

  it('returns a user without credentials with a NULL hash', async () => {
    const result = await db.app.query(
      `SELECT password_hash, failed_attempts FROM auth_find_user_by_email($1)`,
      ['waiter2-a@example.test'],
    );
    expect(result.rows).toEqual([{ password_hash: null, failed_attempts: 0 }]);
  });

  it('does not find unknown, soft-deleted or hostile input', async () => {
    const deleted = await newUser('deleted');
    await db.owner.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [deleted]);
    const email = await db.owner.query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [
      deleted,
    ]);
    for (const input of [
      email.rows[0]?.email,
      'nobody@example.test',
      '',
      '%',
      "' OR '1'='1",
      'owner-a@example.test%',
      null,
    ]) {
      const result = await db.app.query(`SELECT 1 FROM auth_find_user_by_email($1)`, [input]);
      expect(result.rowCount, String(input)).toBe(0);
    }
  });

  it('does not make the tables readable', async () => {
    const client = await db.app.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT * FROM auth_find_user_by_email('owner-a@example.test')`);
      expect((await client.query(`SELECT 1 FROM users`)).rowCount).toBe(0);
      expect((await client.query(`SELECT 1 FROM user_credentials`)).rowCount).toBe(0);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('auth_resolve_session()', () => {
  const resolve = async (tokenHash: string | null) => {
    const result = await db.app.query(`SELECT * FROM auth_resolve_session($1)`, [tokenHash]);
    return result.rows;
  };

  it('returns the session with the user and the MFA facts', async () => {
    const rows = await resolve(ownerAuth.sessionTokenHash);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      session_id: ownerAuth.sessionId,
      user_id: a.ownerUserId,
      email: 'owner-a@example.test',
      user_status: 'ACTIVE',
      user_deleted: false,
      is_platform_admin: false,
      revoked_at: null,
      mfa_verified_at: null,
      role_requires_mfa: false, // an OWNER needs none since A-192
      mfa_enrolled: true,
    });
  });

  it('role_requires_mfa: no venue role requires it (A-192), an enrolled factor still shows', async () => {
    expect((await resolve(waiterAuth.sessionTokenHash))[0]).toMatchObject({
      role_requires_mfa: false,
      mfa_enrolled: true,
    });

    const managerAuth = await createAuthFixture(db.owner, b.secondWaiterUserId);
    expect((await resolve(managerAuth.sessionTokenHash))[0]).toMatchObject({
      role_requires_mfa: false,
      mfa_enrolled: true,
    });
  });

  it('role_requires_mfa: a platform administrator always, a user without memberships never', async () => {
    const adminId = uuidv7();
    await db.owner.query(
      `INSERT INTO users (id, email, name, is_platform_admin) VALUES ($1, $2, 'Admin', true)`,
      [adminId, `admin-${adminId}@example.test`],
    );
    const plainId = await newUser('plain');
    const tokens: Record<string, string> = {};
    for (const userId of [adminId, plainId]) {
      const hash = randomTokenHash();
      tokens[userId] = hash;
      await db.owner.query(
        `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, absolute_expires_at)
         VALUES ($1, $2, $3, now() + interval '1 hour', now() + interval '1 day')`,
        [uuidv7(), userId, hash],
      );
    }
    expect((await resolve(tokens[adminId] ?? ''))[0]).toMatchObject({
      is_platform_admin: true,
      role_requires_mfa: true,
      mfa_enrolled: false,
    });
    expect((await resolve(tokens[plainId] ?? ''))[0]).toMatchObject({
      role_requires_mfa: false,
      mfa_enrolled: false,
    });
  });

  it('role_requires_mfa follows the platform flag alone, live; a promotion to owner changes nothing', async () => {
    const userId = await newUser('promoted');
    const memberId = uuidv7();
    const hash = randomTokenHash();
    await db.owner.query(
      `INSERT INTO venue_members (id, venue_id, user_id, roles) VALUES ($1, $2, $3, '{WAITER}')`,
      [memberId, a.venueId, userId],
    );
    await db.owner.query(
      `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, now() + interval '1 hour', now() + interval '1 day')`,
      [uuidv7(), userId, hash],
    );
    const requires = async () => (await resolve(hash))[0]?.role_requires_mfa as boolean;

    expect(await requires()).toBe(false);
    await db.owner.query(`UPDATE venue_members SET roles = '{OWNER}' WHERE id = $1`, [memberId]);
    expect(await requires()).toBe(false);
    // A-195: a member cannot become a platform administrator; the membership goes first.
    await db.owner.query(`UPDATE venue_members SET deleted_at = now() WHERE id = $1`, [memberId]);
    await db.owner.query(`UPDATE users SET is_platform_admin = true WHERE id = $1`, [userId]);
    expect(await requires()).toBe(true);
    await db.owner.query(`UPDATE users SET is_platform_admin = false WHERE id = $1`, [userId]);
    expect(await requires()).toBe(false);
  });

  it("auth_disable_mfa: only the transaction's own user, never a platform administrator (A-192)", async () => {
    const userId = await newUser('optional-mfa');
    await createAuthFixture(db.owner, userId);
    const otherId = await newUser('other-mfa');
    await createAuthFixture(db.owner, otherId);
    const rows = async (table: string, id: string) =>
      Number(
        (await db.owner.query(`SELECT count(*) AS n FROM ${table} WHERE user_id = $1`, [id]))
          .rows[0]?.n,
      );

    // Without a user in the transaction: refused.
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, {}, (client) => client.query(`SELECT auth_disable_mfa()`)),
      ),
    ).toBe(E.INSUFFICIENT_PRIVILEGE);

    // The user's own factor and recovery codes go; nobody else's.
    const removed = await inContext(db.app, { userId }, async (client) => {
      const result = await client.query<{ codes: number }>(`SELECT auth_disable_mfa() AS codes`);
      return result.rows[0]?.codes;
    });
    expect(removed).toBe(1);
    expect(await rows('mfa_factors', userId)).toBe(0);
    expect(await rows('mfa_recovery_codes', userId)).toBe(0);
    expect(await rows('mfa_factors', otherId)).toBe(1);

    // Nothing left to turn off.
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { userId }, (client) =>
          client.query(`SELECT auth_disable_mfa()`),
        ),
      ),
    ).toBe(E.MFA_NOT_ENROLLED);

    // A platform administrator's factor is required and stays.
    await db.owner.query(`UPDATE users SET is_platform_admin = true WHERE id = $1`, [otherId]);
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { userId: otherId }, (client) =>
          client.query(`SELECT auth_disable_mfa()`),
        ),
      ),
    ).toBe(E.MFA_REQUIRED_FOR_ACCOUNT);
    expect(await rows('mfa_factors', otherId)).toBe(1);
  });

  it('a pending (unconfirmed) factor does not count as enrolled', async () => {
    const userId = await newUser('pending-mfa');
    const hash = randomTokenHash();
    await db.owner.query(
      `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, now() + interval '1 hour', now() + interval '1 day')`,
      [uuidv7(), userId, hash],
    );
    await db.owner.query(
      `INSERT INTO mfa_factors (id, user_id, secret_encrypted) VALUES ($1, $2, $3)`,
      [uuidv7(), userId, FAKE_ENCRYPTED_SECRET],
    );
    expect((await resolve(hash))[0]).toMatchObject({ mfa_enrolled: false });
  });

  it('still returns revoked sessions and disabled users, flagged, so the application can refuse', async () => {
    const userId = await newUser('disabled');
    const hash = randomTokenHash();
    await db.owner.query(
      `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, absolute_expires_at, revoked_at, revoked_reason)
       VALUES ($1, $2, $3, now() + interval '1 hour', now() + interval '1 day', now(), 'logout')`,
      [uuidv7(), userId, hash],
    );
    await db.owner.query(`UPDATE users SET status = 'DISABLED', deleted_at = now() WHERE id = $1`, [
      userId,
    ]);
    const row = (await resolve(hash))[0];
    expect(row).toMatchObject({ user_status: 'DISABLED', user_deleted: true });
    expect(row.revoked_at).toBeInstanceOf(Date);
  });

  it('returns nothing for unknown, malformed or hostile input, and for other kinds of token', async () => {
    for (const input of [
      randomTokenHash(),
      '',
      'abc',
      ownerAuth.sessionTokenHash.toUpperCase(),
      `${ownerAuth.sessionTokenHash} `,
      "' OR '1'='1",
      ownerAuth.resetTokenHash,
      ownerAuth.recoveryCodeHash,
      null,
    ]) {
      expect(await resolve(input), String(input)).toEqual([]);
    }
  });
});

describe('auth_create_user()', () => {
  it('creates a user with credentials, normalises the e-mail, never grants platform administration', async () => {
    const id = uuidv7();
    const result = await db.app.query<{ id: string }>(
      `SELECT auth_create_user($1, $2, $3, $4) AS id`,
      [id, '  New.User@Example.TEST ', '  Nova Osoba ', FAKE_PASSWORD_HASH],
    );
    expect(result.rows[0]?.id).toBe(id);
    const user = await db.owner.query(
      `SELECT u.email, u.name, u.status, u.is_platform_admin, c.password_hash, c.failed_attempts
       FROM users u JOIN user_credentials c ON c.user_id = u.id WHERE u.id = $1`,
      [id],
    );
    expect(user.rows).toEqual([
      {
        email: 'new.user@example.test',
        name: 'Nova Osoba',
        status: 'ACTIVE',
        is_platform_admin: false,
        password_hash: FAKE_PASSWORD_HASH,
        failed_attempts: 0,
      },
    ]);
  });

  it('refuses a duplicate e-mail (also in another letter case) and leaves nothing behind', async () => {
    const id = uuidv7();
    expect(
      await sqlStateOfRejection(
        db.app.query(`SELECT auth_create_user($1, 'OWNER-A@example.test', 'Impostor', $2)`, [
          id,
          FAKE_PASSWORD_HASH,
        ]),
      ),
    ).toBe(E.UNIQUE_VIOLATION);
    expect((await db.owner.query(`SELECT 1 FROM users WHERE id = $1`, [id])).rowCount).toBe(0);
    expect(
      (await db.owner.query(`SELECT 1 FROM user_credentials WHERE user_id = $1`, [id])).rowCount,
    ).toBe(0);
  });

  it('refuses a password that is not an Argon2id hash, or an invalid e-mail or name', async () => {
    const attempts: [string, string, string][] = [
      ['weak@example.test', 'Weak', 'plaintext-password'],
      ['not-an-email', 'Bad', FAKE_PASSWORD_HASH],
      ['blank-name@example.test', '   ', FAKE_PASSWORD_HASH],
    ];
    for (const [email, name, hash] of attempts) {
      const id = uuidv7();
      expect(
        await sqlStateOfRejection(
          db.app.query(`SELECT auth_create_user($1, $2, $3, $4)`, [id, email, name, hash]),
        ),
        email,
      ).toBe(E.CHECK_VIOLATION);
      expect((await db.owner.query(`SELECT 1 FROM users WHERE id = $1`, [id])).rowCount).toBe(0);
    }
  });
});

describe('auth_consume_reset_token()', () => {
  async function token(expiresIn: string): Promise<{ hash: string; userId: string }> {
    const userId = await newUser('reset');
    const hash = randomTokenHash();
    await db.owner.query(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, created_at, expires_at)
       VALUES ($1, $2, $3, now() - interval '2 hours', now() + $4::interval)`,
      [uuidv7(), userId, hash, expiresIn],
    );
    return { hash, userId };
  }
  const consume = async (hash: string | null) => {
    const result = await db.app.query<{ user_id: string | null }>(
      `SELECT auth_consume_reset_token($1) AS user_id`,
      [hash],
    );
    return result.rows[0]?.user_id ?? null;
  };

  it('returns the user once, then never again', async () => {
    const { hash, userId } = await token('30 minutes');
    expect(await consume(hash)).toBe(userId);
    expect(await consume(hash)).toBeNull();
    expect(await consume(hash)).toBeNull();
  });

  it('refuses an expired token', async () => {
    const { hash } = await token('-1 minute');
    expect(await consume(hash)).toBeNull();
    const row = await db.owner.query(
      `SELECT used_at FROM password_reset_tokens WHERE token_hash = $1`,
      [hash],
    );
    expect(row.rows[0]?.used_at).toBeNull();
  });

  it('refuses unknown, malformed and other kinds of token', async () => {
    for (const input of [
      randomTokenHash(),
      '',
      'abc',
      "' OR 1=1 --",
      ownerAuth.sessionTokenHash,
      null,
    ]) {
      expect(await consume(input), String(input)).toBeNull();
    }
  });

  it('8 simultaneous attempts with one token: exactly one succeeds', async () => {
    const { hash, userId } = await token('30 minutes');
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        inContext(db.app, {}, async (client) => {
          const result = await client.query<{ user_id: string | null }>(
            `SELECT auth_consume_reset_token($1) AS user_id`,
            [hash],
          );
          await client.query(`SELECT pg_sleep(0.02)`);
          return result.rows[0]?.user_id ?? null;
        }),
      ),
    );
    expect(results.filter((value) => value !== null)).toEqual([userId]);
  });

  it('a rolled-back transaction does not consume the token', async () => {
    const { hash, userId } = await token('30 minutes');
    await inRolledBackContext(db.app, {}, async (client) => {
      const result = await client.query<{ user_id: string | null }>(
        `SELECT auth_consume_reset_token($1) AS user_id`,
        [hash],
      );
      expect(result.rows[0]?.user_id).toBe(userId);
    });
    expect(await consume(hash)).toBe(userId);
  });
});

describe('cleanup_expired_auth()', () => {
  it('purges only what ended long ago, and reports the counts', async () => {
    const userId = await newUser('cleanup');
    const session = async (label: string, columns: string) => {
      const id = uuidv7();
      await db.owner.query(
        `INSERT INTO user_sessions (id, user_id, token_hash, created_at, expires_at, absolute_expires_at, revoked_at, user_agent)
         SELECT $1, $2, $3, c.created_at, c.expires_at, c.absolute_expires_at, c.revoked_at, $4 FROM (SELECT ${columns}) AS c`,
        [id, userId, randomTokenHash(), label],
      );
      return id;
    };
    const day = (n: number) => `now() + interval '${n} days'`;
    const keepActive = await session(
      'active',
      `${day(-1)} AS created_at, ${day(1)} AS expires_at, ${day(6)} AS absolute_expires_at, NULL::timestamptz AS revoked_at`,
    );
    const keepRecentlyExpired = await session(
      'recently expired',
      `${day(-20)} AS created_at, ${day(-10)} AS expires_at, ${day(-5)} AS absolute_expires_at, NULL::timestamptz AS revoked_at`,
    );
    const keepRecentlyRevoked = await session(
      'recently revoked',
      `${day(-20)} AS created_at, ${day(1)} AS expires_at, ${day(6)} AS absolute_expires_at, ${day(-3)} AS revoked_at`,
    );
    const dropLongExpired = await session(
      'long expired',
      `${day(-60)} AS created_at, ${day(-45)} AS expires_at, ${day(-40)} AS absolute_expires_at, NULL::timestamptz AS revoked_at`,
    );
    const dropLongRevoked = await session(
      'long revoked',
      `${day(-60)} AS created_at, ${day(1)} AS expires_at, ${day(6)} AS absolute_expires_at, ${day(-31)} AS revoked_at`,
    );

    const tokenRow = async (expiresDays: number) => {
      const id = uuidv7();
      await db.owner.query(
        `INSERT INTO password_reset_tokens (id, user_id, token_hash, created_at, expires_at)
         VALUES ($1, $2, $3, now() - interval '90 days', ${day(expiresDays)})`,
        [id, userId, randomTokenHash()],
      );
      return id;
    };
    const keepToken = await tokenRow(-3);
    const dropToken = await tokenRow(-8);

    // Phase 6: the worker's job; the API's role may no longer call it.
    expect(await sqlStateOfRejection(db.app.query(`SELECT * FROM cleanup_expired_auth()`))).toBe(
      '42501',
    );
    const result = await db.worker.query<{
      sessions_deleted: string;
      reset_tokens_deleted: string;
    }>(`SELECT * FROM cleanup_expired_auth()`);
    expect(result.rows[0]).toEqual({ sessions_deleted: '2', reset_tokens_deleted: '1' });

    const sessions = await db.owner.query<{ id: string }>(
      `SELECT id FROM user_sessions WHERE user_id = $1`,
      [userId],
    );
    expect(sessions.rows.map((row) => row.id).sort()).toEqual(
      [keepActive, keepRecentlyExpired, keepRecentlyRevoked].sort(),
    );
    expect(sessions.rows.map((row) => row.id)).not.toContain(dropLongExpired);
    expect(sessions.rows.map((row) => row.id)).not.toContain(dropLongRevoked);
    const tokens = await db.owner.query<{ id: string }>(
      `SELECT id FROM password_reset_tokens WHERE user_id = $1`,
      [userId],
    );
    expect(tokens.rows.map((row) => row.id)).toEqual([keepToken]);
    expect(tokens.rows.map((row) => row.id)).not.toContain(dropToken);

    // Idempotent.
    const again = await db.worker.query(`SELECT * FROM cleanup_expired_auth()`);
    expect(again.rows[0]).toEqual({ sessions_deleted: '0', reset_tokens_deleted: '0' });
    expect(otherAuth.userId).toBe(b.ownerUserId);
  });
});
