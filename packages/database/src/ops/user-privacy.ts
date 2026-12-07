import { randomUUID } from 'node:crypto';
import type pg from 'pg';

/**
 * Data-subject operations on STAFF accounts (phase 13, GDPR; A-175).
 * Guests are anonymous and have no account; their sessions expire and are
 * purged by retention (docs/PRIVACY.md).
 *
 * Both run as the OWNER role through `ops` (never from the API): they are
 * rare, deliberate operator actions, requested through the venue (the
 * controller) or by the person, and recorded in the audit log.
 *
 * EXTERNAL VALIDATION REQUIRED: whether pseudonymisation (instead of
 * deletion) satisfies an erasure request for the rows the venue must keep
 * (order history, audit log), and the response deadlines.
 */

export const PSEUDONYM_NAME = 'Pseudonymised user';
export const pseudonymEmail = (userId: string) => `pseudonymised-${userId}@invalid`;

export class UserPrivacyError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'LAST_OWNER' | 'LAST_PLATFORM_ADMIN',
    message: string,
    readonly venueIds: readonly string[] = [],
  ) {
    super(message);
    this.name = 'UserPrivacyError';
  }
}

export interface PseudonymiseReport {
  readonly userId: string;
  readonly alreadyPseudonymised: boolean;
  readonly sessionsDeleted: number;
  readonly membershipsRemoved: number;
  readonly invitationsRewritten: number;
  readonly invitationsRevoked: number;
  readonly secondFactorRemoved: boolean;
  readonly credentialRemoved: boolean;
}

interface UserRow {
  id: string;
  email: string;
  is_platform_admin: boolean;
  pseudonymized_at: Date | null;
}

async function inTransaction<T>(db: pg.ClientBase, fn: () => Promise<T>): Promise<T> {
  await db.query('BEGIN');
  try {
    const result = await fn();
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

/**
 * Replaces a staff member's identity with a pseudonym while keeping every row
 * that references them (orders they accepted, status changes, audit entries):
 * history stays consistent, the person is no longer identifiable from it.
 *
 * Removes: e-mail and name, password hash, second factor and recovery codes,
 * reset tokens, all sessions (with their user agents and IP hashes), every
 * membership. Pending invitations to their address are revoked and the
 * address is replaced in past invitations.
 *
 * Refuses (nothing changes) when the user is the last active owner of a venue
 * that is not archived, or the last platform administrator: hand over first.
 * Idempotent: a second run reports `alreadyPseudonymised`.
 */
export async function pseudonymiseUser(
  db: pg.ClientBase,
  userId: string,
): Promise<PseudonymiseReport> {
  return inTransaction(db, async () => {
    const found = await db.query<UserRow>(
      `SELECT id, email, is_platform_admin, pseudonymized_at FROM users WHERE id = $1 FOR UPDATE`,
      [userId],
    );
    const user = found.rows[0];
    if (user === undefined) throw new UserPrivacyError('NOT_FOUND', 'user not found');
    if (user.pseudonymized_at !== null) {
      return {
        userId,
        alreadyPseudonymised: true,
        sessionsDeleted: 0,
        membershipsRemoved: 0,
        invitationsRewritten: 0,
        invitationsRevoked: 0,
        secondFactorRemoved: false,
        credentialRemoved: false,
      };
    }

    // Same rule as the API (LAST_OWNER): a venue in use must keep an owner.
    const orphaned = await db.query<{ venue_id: string }>(
      `SELECT m.venue_id
         FROM venue_members AS m
         JOIN venues AS v ON v.id = m.venue_id
        WHERE m.user_id = $1 AND 'OWNER' = ANY (m.roles) AND m.status = 'ACTIVE'
          AND m.deleted_at IS NULL AND v.status <> 'ARCHIVED'
          AND NOT EXISTS (
            SELECT 1 FROM venue_members AS other
              JOIN users AS u ON u.id = other.user_id
             WHERE other.venue_id = m.venue_id AND other.user_id <> m.user_id
               AND 'OWNER' = ANY (other.roles) AND other.status = 'ACTIVE'
               AND other.deleted_at IS NULL AND u.deleted_at IS NULL AND u.status = 'ACTIVE')
        ORDER BY m.venue_id
        FOR UPDATE OF m`,
      [userId],
    );
    if (orphaned.rows.length > 0) {
      throw new UserPrivacyError(
        'LAST_OWNER',
        'the user is the last active owner of a venue; transfer ownership first',
        orphaned.rows.map((row) => row.venue_id),
      );
    }
    if (user.is_platform_admin) {
      const others = await db.query(
        `SELECT 1 FROM users
          WHERE is_platform_admin AND id <> $1 AND deleted_at IS NULL AND status = 'ACTIVE'`,
        [userId],
      );
      if (others.rowCount === 0) {
        throw new UserPrivacyError(
          'LAST_PLATFORM_ADMIN',
          'the user is the last platform administrator; add another one first',
        );
      }
    }

    const sessions = await db.query('DELETE FROM user_sessions WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
    const factor = await db.query('DELETE FROM mfa_factors WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [userId]);
    const credential = await db.query('DELETE FROM user_credentials WHERE user_id = $1', [userId]);
    const memberships = await db.query(
      `UPDATE venue_members SET status = 'DISABLED', deleted_at = now(), updated_at = now()
        WHERE user_id = $1 AND deleted_at IS NULL`,
      [userId],
    );
    const revoked = await db.query(
      `UPDATE venue_invitations SET revoked_at = now()
        WHERE email = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [user.email],
    );
    const rewritten = await db.query(`UPDATE venue_invitations SET email = $2 WHERE email = $1`, [
      user.email,
      pseudonymEmail(userId),
    ]);
    await db.query(
      `UPDATE users
          SET email = $2, name = $3, status = 'DISABLED', is_platform_admin = false,
              pseudonymized_at = now(), deleted_at = now(), updated_at = now()
        WHERE id = $1`,
      [userId, pseudonymEmail(userId), PSEUDONYM_NAME],
    );

    const report: PseudonymiseReport = {
      userId,
      alreadyPseudonymised: false,
      sessionsDeleted: sessions.rowCount ?? 0,
      membershipsRemoved: memberships.rowCount ?? 0,
      invitationsRewritten: rewritten.rowCount ?? 0,
      invitationsRevoked: revoked.rowCount ?? 0,
      secondFactorRemoved: (factor.rowCount ?? 0) > 0,
      credentialRemoved: (credential.rowCount ?? 0) > 0,
    };
    // Counts only: the audit entry itself must not re-identify the person.
    const { userId: _omitted, alreadyPseudonymised: _done, ...counts } = report;
    await db.query(
      `INSERT INTO audit_logs (id, actor_type, action, entity_type, entity_id, after, request_id)
       VALUES (tf_uuidv7(), 'SYSTEM', 'user.pseudonymized', 'user', $1, $2::jsonb, $3)`,
      [userId, JSON.stringify(counts), `ops-${randomUUID()}`],
    );
    return report;
  });
}

export interface UserExport {
  readonly exportedAt: string;
  readonly user: Record<string, unknown>;
  readonly memberships: readonly Record<string, unknown>[];
  readonly sessions: readonly Record<string, unknown>[];
  readonly credential: Record<string, unknown> | null;
  readonly secondFactor: Record<string, unknown> | null;
  readonly invitationsReceived: readonly Record<string, unknown>[];
  readonly invitationsSent: readonly Record<string, unknown>[];
  readonly auditEntries: readonly Record<string, unknown>[];
  readonly orderActivity: { readonly ordersAccepted: number; readonly statusChanges: number };
}

/**
 * Everything TableFlow holds about a staff member (GDPR access / portability),
 * as JSON. Never secrets: no password hash, no TOTP secret, no token or code
 * hashes, no IP hashes. The output IS personal data: hand it only to the
 * person (through the venue as controller) and do not keep copies.
 */
export async function exportUser(db: pg.ClientBase, userId: string): Promise<UserExport> {
  const one = async (sql: string) =>
    (await db.query<Record<string, unknown>>(sql, [userId])).rows[0] ?? null;
  const many = async (sql: string) => (await db.query<Record<string, unknown>>(sql, [userId])).rows;

  const user = await one(
    `SELECT id, email, name, status, is_platform_admin, pseudonymized_at, created_at, updated_at, deleted_at
       FROM users WHERE id = $1`,
  );
  if (user === null) throw new UserPrivacyError('NOT_FOUND', 'user not found');
  const email = String(user.email);

  const activity = await one(
    `SELECT (SELECT count(*)::int FROM orders WHERE acknowledged_by_user_id = $1) AS orders_accepted,
            (SELECT count(*)::int FROM order_status_history WHERE actor_user_id = $1) AS status_changes`,
  );
  return {
    exportedAt: new Date().toISOString(),
    user,
    memberships: await many(
      `SELECT m.venue_id, v.name AS venue_name, m.roles::text[] AS roles, m.status, m.created_at, m.updated_at, m.deleted_at
         FROM venue_members AS m JOIN venues AS v ON v.id = m.venue_id
        WHERE m.user_id = $1 ORDER BY m.created_at`,
    ),
    sessions: await many(
      `SELECT created_at, last_seen_at, expires_at, revoked_at, revoked_reason, user_agent,
              mfa_verified_at IS NOT NULL AS second_factor_verified
         FROM user_sessions WHERE user_id = $1 ORDER BY created_at`,
    ),
    credential: await one(
      `SELECT password_changed_at, failed_attempts, locked_until, created_at
         FROM user_credentials WHERE user_id = $1`,
    ),
    secondFactor: await one(
      `SELECT type, confirmed_at, created_at,
              (SELECT count(*)::int FROM mfa_recovery_codes WHERE user_id = $1 AND used_at IS NULL)
                AS unused_recovery_codes
         FROM mfa_factors WHERE user_id = $1`,
    ),
    invitationsReceived: (
      await db.query<Record<string, unknown>>(
        `SELECT i.venue_id, v.name AS venue_name, i.roles::text[] AS roles, i.created_at, i.expires_at,
                i.accepted_at, i.revoked_at
           FROM venue_invitations AS i JOIN venues AS v ON v.id = i.venue_id
          WHERE i.email = $1 OR i.accepted_by_user_id = $2 ORDER BY i.created_at`,
        [email, userId],
      )
    ).rows,
    invitationsSent: await many(
      `SELECT venue_id, email, roles::text[] AS roles, created_at, accepted_at, revoked_at
         FROM venue_invitations WHERE invited_by_user_id = $1 ORDER BY created_at`,
    ),
    auditEntries: await many(
      `SELECT created_at, venue_id, action, entity_type, entity_id, before, after, user_agent
         FROM audit_logs WHERE actor_user_id = $1 OR (entity_type = 'user' AND entity_id = $1)
        ORDER BY created_at, id`,
    ),
    orderActivity: {
      ordersAccepted: Number(activity?.orders_accepted ?? 0),
      statusChanges: Number(activity?.status_changes ?? 0),
    },
  };
}
