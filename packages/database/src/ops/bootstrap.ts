import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { type Algorithm, hash } from '@node-rs/argon2';
import type pg from 'pg';

/** @node-rs/argon2 `Algorithm.Argon2id` (a const enum the library cannot export at runtime). */
// eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment -- as in the API's PasswordService; the PHC prefix is asserted by a test and a CHECK constraint
const ARGON2ID = 2 as Algorithm;

/** Lifetime of the set-password link, as for a normal password reset (spec 7.6). */
export const BOOTSTRAP_LINK_MINUTES = 60;

export interface BootstrapInput {
  readonly email: string;
  readonly name: string;
  /** Allow it although a platform administrator exists already. */
  readonly additional?: boolean;
}

export interface BootstrappedAdmin {
  readonly userId: string;
  /** The set-password token, in clear: shown once, stored only as its SHA-256. */
  readonly token: string;
  readonly expiresInMinutes: number;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Creates the first platform administrator of a new environment (there is no
 * seed outside development). Nobody, including the operator, ever knows a
 * password: the account gets an unusable random one and a one-time,
 * 60-minute password reset token; the second factor is enforced at the first
 * sign-in (MFA_ENFORCEMENT). One transaction, audited as a SYSTEM action.
 * Refuses when an administrator exists unless `additional` is set (further
 * ones are better created by the application's own flows).
 */
export async function bootstrapPlatformAdmin(
  /** One connection (not a pool): the steps share a transaction. */
  db: pg.ClientBase,
  input: BootstrapInput,
): Promise<BootstrappedAdmin> {
  const email = input.email.trim().toLowerCase();
  const name = input.name.trim();
  if (!EMAIL.test(email) || email.length > 254) throw new Error('--email <address> is required');
  if (name.length === 0 || name.length > 120) {
    throw new Error('--name <full name> is required (1-120 characters)');
  }

  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const unusable = await hash(randomBytes(32).toString('base64url'), {
    algorithm: ARGON2ID,
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });

  await db.query('BEGIN');
  try {
    // Two operators at once: the second waits here and then sees the first admin.
    await db.query(`LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE`);
    const admins = await db.query(
      `SELECT 1 FROM users WHERE is_platform_admin AND deleted_at IS NULL LIMIT 1`,
    );
    if (admins.rowCount !== 0 && input.additional !== true) {
      throw new Error(
        'a platform administrator exists already: pass --additional to create another one',
      );
    }
    const existing = await db.query(`SELECT 1 FROM users WHERE email = $1 AND deleted_at IS NULL`, [
      email,
    ]);
    if (existing.rowCount !== 0) throw new Error('a user with this e-mail exists already');
    const userId = (
      await db.query<{ id: string }>(
        `INSERT INTO users (id, email, name, is_platform_admin)
         VALUES (tf_uuidv7(), $1, $2, true) RETURNING id`,
        [email, name],
      )
    ).rows[0]?.id;
    if (userId === undefined) throw new Error('user was not created');
    await db.query(`INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)`, [
      userId,
      unusable,
    ]);
    await db.query(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at)
       VALUES (tf_uuidv7(), $1, $2, now() + make_interval(mins => $3))`,
      [userId, tokenHash, BOOTSTRAP_LINK_MINUTES],
    );
    await db.query(
      `INSERT INTO audit_logs (id, actor_type, action, entity_type, entity_id, after, request_id)
       VALUES (tf_uuidv7(), 'SYSTEM', 'platform.admin_bootstrapped', 'user', $1,
               jsonb_build_object('isPlatformAdmin', true), $2)`,
      [userId, `ops-${randomUUID()}`],
    );
    await db.query('COMMIT');
    return { userId, token, expiresInMinutes: BOOTSTRAP_LINK_MINUTES };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}
