import {
  type TestDatabase,
  type VenueFixture,
  createAuthFixture,
  createTestDatabase,
  createVenueFixture,
  insertOrder,
  randomTokenHash,
} from '@tableflow/database/testing';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PSEUDONYM_NAME,
  UserPrivacyError,
  exportUser,
  pseudonymEmail,
  pseudonymiseUser,
} from '../src/ops/user-privacy.ts';

/**
 * GDPR operations on staff accounts (phase 13, A-175): pseudonymisation keeps
 * every referencing row and removes the identity; the export holds everything
 * but secrets.
 */

let db: TestDatabase;
let client: pg.PoolClient;
let venue: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('user_privacy');
  client = await db.owner.connect();
  venue = await createVenueFixture(db.owner, 'Privacy');
});

afterAll(async () => {
  client.release();
  await db.drop();
});

const emailOf = async (userId: string) =>
  (await db.owner.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [userId]))
    .rows[0]?.email ?? '';

const count = async (sql: string, params: unknown[]) =>
  Number((await db.owner.query<{ n: string }>(sql, params)).rows[0]?.n);

async function invite(email: string, invitedBy: string, accepted?: string) {
  await db.owner.query(
    `INSERT INTO venue_invitations (id, venue_id, email, roles, token_hash, invited_by_user_id, expires_at,
                                    accepted_at, accepted_by_user_id)
     VALUES (tf_uuidv7(), $1, $2, '{WAITER}', $3, $4, now() + interval '7 days', $5, $6)`,
    [
      venue.venueId,
      email,
      randomTokenHash(),
      invitedBy,
      accepted === undefined ? null : new Date(),
      accepted ?? null,
    ],
  );
}

describe('exportUser()', () => {
  it('returns the profile, memberships, sessions, invitations and activity, but no secret', async () => {
    const auth = await createAuthFixture(db.owner, venue.secondWaiterUserId);
    const email = await emailOf(venue.secondWaiterUserId);
    await invite(email, venue.ownerUserId, venue.secondWaiterUserId);
    const order = await insertOrder(db.owner, venue, {});
    await db.owner.query(
      `UPDATE orders SET status = 'CONFIRMED', version = version + 1,
              acknowledged_at = now(), acknowledged_by_user_id = $2 WHERE id = $1`,
      [order.orderId, venue.secondWaiterUserId],
    );

    const data = await exportUser(client, venue.secondWaiterUserId);
    expect(data.user).toMatchObject({ id: venue.secondWaiterUserId, email });
    expect(data.memberships).toEqual([
      expect.objectContaining({ venue_id: venue.venueId, roles: ['WAITER'], status: 'ACTIVE' }),
    ]);
    expect(data.sessions).toHaveLength(1);
    expect(data.credential).toHaveProperty('password_changed_at');
    expect(data.secondFactor).toMatchObject({ type: 'TOTP', unused_recovery_codes: 1 });
    expect(data.invitationsReceived).toHaveLength(1);
    expect(data.orderActivity.ordersAccepted).toBe(1);

    const json = JSON.stringify(data);
    for (const secret of [
      auth.sessionTokenHash,
      auth.recoveryCodeHash,
      auth.resetTokenHash,
      'argon2id',
      'secret_encrypted',
      'password_hash',
      'token_hash',
      'ip_hash',
    ]) {
      expect(json).not.toContain(secret);
    }
  });

  it('an unknown user is NOT_FOUND', async () => {
    await expect(exportUser(client, '00000000-0000-7000-8000-000000000000')).rejects.toThrow(
      UserPrivacyError,
    );
  });
});

describe('pseudonymiseUser()', () => {
  it('removes the identity, credentials, factor, sessions and memberships, and keeps the history', async () => {
    const userId = venue.waiterUserId;
    await createAuthFixture(db.owner, userId);
    const email = await emailOf(userId);
    // A past (accepted) invitation and a pending one to another venue's address.
    await invite(email, venue.ownerUserId, userId);
    const order = await insertOrder(db.owner, venue, {});
    await db.owner.query(
      `UPDATE orders SET status = 'CONFIRMED', version = version + 1,
              acknowledged_at = now(), acknowledged_by_user_id = $2 WHERE id = $1`,
      [order.orderId, userId],
    );
    await db.owner.query(
      `INSERT INTO audit_logs (id, venue_id, actor_type, actor_user_id, action, entity_type, user_agent)
       VALUES (tf_uuidv7(), $1, 'STAFF', $2, 'auth.login_succeeded', 'user', 'Mozilla/5.0')`,
      [venue.venueId, userId],
    );

    const report = await pseudonymiseUser(client, userId);
    expect(report).toEqual({
      userId,
      alreadyPseudonymised: false,
      sessionsDeleted: 1,
      membershipsRemoved: 1,
      invitationsRewritten: 1,
      invitationsRevoked: 0,
      secondFactorRemoved: true,
      credentialRemoved: true,
    });

    const user = (
      await db.owner.query(
        'SELECT email, name, status, is_platform_admin, pseudonymized_at, deleted_at FROM users WHERE id = $1',
        [userId],
      )
    ).rows[0] as Record<string, unknown>;
    expect(user).toMatchObject({
      email: pseudonymEmail(userId),
      name: PSEUDONYM_NAME,
      status: 'DISABLED',
      is_platform_admin: false,
    });
    expect(user.pseudonymized_at).not.toBeNull();
    expect(user.deleted_at).not.toBeNull();
    for (const table of [
      'user_credentials',
      'user_sessions',
      'mfa_factors',
      'mfa_recovery_codes',
      'password_reset_tokens',
    ]) {
      expect(await count(`SELECT count(*) AS n FROM ${table} WHERE user_id = $1`, [userId])).toBe(
        0,
      );
    }
    expect(
      await count(
        'SELECT count(*) AS n FROM venue_members WHERE user_id = $1 AND deleted_at IS NULL',
        [userId],
      ),
    ).toBe(0);
    // The address appears nowhere any more.
    expect(
      await count('SELECT count(*) AS n FROM venue_invitations WHERE email = $1', [email]),
    ).toBe(0);
    expect(await count('SELECT count(*) AS n FROM users WHERE email = $1', [email])).toBe(0);
    // History stays: the order still names who accepted it (now a pseudonym).
    expect(
      await count('SELECT count(*) AS n FROM orders WHERE acknowledged_by_user_id = $1', [userId]),
    ).toBe(1);
    expect(
      await count('SELECT count(*) AS n FROM audit_logs WHERE actor_user_id = $1', [userId]),
    ).toBe(1);
    // Audited with counts only.
    const audit = await db.owner.query<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit_logs WHERE action = 'user.pseudonymized' AND entity_id = $1`,
      [userId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows[0])).not.toContain(email);
    // The address can be used again by a new account.
    await db.owner.query(
      `INSERT INTO users (id, email, name) VALUES (tf_uuidv7(), $1, 'New person')`,
      [email],
    );

    // Idempotent.
    expect((await pseudonymiseUser(client, userId)).alreadyPseudonymised).toBe(true);
  });

  it('revokes pending invitations to the address', async () => {
    const other = await createVenueFixture(db.owner, 'PrivacyPending');
    const email = await emailOf(other.waiterUserId);
    await db.owner.query(
      `INSERT INTO venue_invitations (id, venue_id, email, roles, token_hash, invited_by_user_id, expires_at)
       VALUES (tf_uuidv7(), $1, $2, '{WAITER}', $3, $4, now() + interval '7 days')`,
      [venue.venueId, email, randomTokenHash(), venue.ownerUserId],
    );
    const report = await pseudonymiseUser(client, other.waiterUserId);
    expect(report.invitationsRevoked).toBe(1);
    expect(
      await count(
        `SELECT count(*) AS n FROM venue_invitations
          WHERE email = $1 AND revoked_at IS NOT NULL`,
        [pseudonymEmail(other.waiterUserId)],
      ),
    ).toBe(1);
  });

  it('refuses the last owner of a venue in use, and changes nothing', async () => {
    const before = await emailOf(venue.ownerUserId);
    const refusal = await pseudonymiseUser(client, venue.ownerUserId).catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(UserPrivacyError);
    expect(refusal).toMatchObject({ code: 'LAST_OWNER', venueIds: [venue.venueId] });
    expect(await emailOf(venue.ownerUserId)).toBe(before);
    expect(
      await count(
        'SELECT count(*) AS n FROM venue_members WHERE user_id = $1 AND deleted_at IS NULL',
        [venue.ownerUserId],
      ),
    ).toBe(1);

    // Once the venue is archived, nothing needs an owner any more.
    const archived = await createVenueFixture(db.owner, 'PrivacyArchived');
    await db.owner.query(`UPDATE venues SET status = 'ARCHIVED' WHERE id = $1`, [archived.venueId]);
    expect((await pseudonymiseUser(client, archived.ownerUserId)).membershipsRemoved).toBe(1);
  });

  it('refuses the last platform administrator', async () => {
    const other = await createVenueFixture(db.owner, 'PrivacyAdmin');
    await db.owner.query('UPDATE users SET is_platform_admin = false WHERE is_platform_admin');
    // A-195: a member cannot become a platform administrator, so the two
    // promoted here leave the venue first.
    await db.owner.query(
      'UPDATE venue_members SET deleted_at = now() WHERE venue_id = $1 AND user_id IN ($2, $3)',
      [other.venueId, other.secondWaiterUserId, other.waiterUserId],
    );
    await db.owner.query('UPDATE users SET is_platform_admin = true WHERE id = $1', [
      other.secondWaiterUserId,
    ]);
    await expect(pseudonymiseUser(client, other.secondWaiterUserId)).rejects.toMatchObject({
      code: 'LAST_PLATFORM_ADMIN',
    });
    await db.owner.query('UPDATE users SET is_platform_admin = true WHERE id = $1', [
      other.waiterUserId,
    ]);
    expect((await pseudonymiseUser(client, other.secondWaiterUserId)).alreadyPseudonymised).toBe(
      false,
    );
  });
});
