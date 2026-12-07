import { uuidv7 } from '@tableflow/shared';
import type pg from 'pg';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  PASSWORD,
  type TestApp,
  browser,
  createTestApp,
  createUser,
  createVenue,
  signIn,
} from './support/harness.ts';

/**
 * A-195: a platform administrator never becomes a member of a venue, by any
 * path that makes a member: an invitation from the venue's owner, the
 * platform's own staff link (A-189), the first owner's invitation of
 * "Dodaj kafić" (A-190), accepting as a new account, accepting as the
 * signed-in existing account, and "Nova prijava". Behind the application, the
 * database refuses it from both sides (TF017), also for the runtime role.
 */

let t: TestApp;
let admin: supertest.Agent;
let adminId: string;
const ADMIN_EMAIL = 'platforma.clan@example.test';
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({ database: 'platform_admin_membership' });
  const user = await createUser(t, ADMIN_EMAIL, 'Platforma', { platformAdmin: true });
  adminId = user.id;
  admin = await signIn(t, ADMIN_EMAIL);
});

afterAll(async () => {
  await t.close();
});

const tokenOf = (url: string) => /#token=([A-Za-z0-9_-]{43})$/.exec(url)?.[1] ?? '';

/** The administrator's membership rows in one venue, live or not. */
const membershipsIn = async (venueId: string) =>
  (
    await t.db.owner.query<{ roles: string[]; status: string }>(
      'SELECT roles::text[] AS roles, status FROM venue_members WHERE user_id = $1 AND venue_id = $2',
      [adminId, venueId],
    )
  ).rows;

const invitationState = async (token: string) => {
  const rows = (
    await t.db.owner.query<{ id: string; accepted_at: Date | null }>(
      `SELECT id, accepted_at FROM venue_invitations
        WHERE token_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex')`,
      [token],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  return rows[0] as { id: string; accepted_at: Date | null };
};

/**
 * Both ways of accepting are refused and the invitation is not used up: as a
 * "new" account with the same e-mail (409, the e-mail has an account), and as
 * the signed-in administrator (the answer of an unusable invitation, and one
 * audit entry that belongs to no venue and names no person).
 */
async function expectRefused(token: string, venueId: string): Promise<void> {
  const asNew = await t
    .request()
    .post(`${API}/auth/invitations/accept`)
    .set(browser)
    .send({ token, name: 'Platforma', password: PASSWORD });
  expect(asNew.status).toBe(409);
  expect(asNew.body.error.code).toBe('USER_EXISTS');

  const asExisting = await admin
    .post(`${API}/auth/invitations/accept-existing`)
    .set(browser)
    .send({ token });
  expect(asExisting.status).toBe(404);
  expect(asExisting.body.error.code).toBe('INVITATION_INVALID');

  const invitation = await invitationState(token);
  expect(invitation.accepted_at).toBeNull();
  const audit = await t.db.owner.query<Record<string, unknown>>(
    `SELECT venue_id, actor_type, actor_user_id, entity_type, before, after
       FROM audit_logs
      WHERE action = 'invitation.accept_rejected_platform_admin' AND entity_id = $1`,
    [invitation.id],
  );
  expect(audit.rows).toEqual([
    {
      venue_id: null,
      actor_type: 'PLATFORM',
      actor_user_id: adminId,
      entity_type: 'venue_invitation',
      before: null,
      after: null,
    },
  ]);
  // The venue's own audit log says nothing about it.
  const venueAudit = await t.db.owner.query(
    `SELECT 1 FROM audit_logs WHERE venue_id = $1 AND action LIKE 'invitation.accept%'`,
    [venueId],
  );
  expect(venueAudit.rows).toEqual([]);
  expect(await membershipsIn(venueId)).toEqual([]);
}

describe('a platform administrator never becomes a member of a venue', () => {
  it('through a mailed invitation: created as any other (nothing given away), never accepted', async () => {
    counter += 1;
    const v = await createVenue(t, `Clan${String(counter)}`);
    // Staff are invited by the platform since A-213; mailed when asked for.
    const invited = await admin
      .post(`${API}/venues/${v.venueId}/invitations`)
      .set(browser)
      .send({ email: ADMIN_EMAIL, roles: ['WAITER'], sendEmail: true });
    expect(invited.status, JSON.stringify(invited.body)).toBe(201);
    await t.drain();
    const mail = t.emails.lastTo(ADMIN_EMAIL);
    const token = /#token=([A-Za-z0-9_-]{43})/.exec(mail?.text ?? '')?.[1] ?? '';
    expect(token, 'the invitation mail carries a token').not.toBe('');
    await expectRefused(token, v.venueId);
  });

  it("through the platform's staff link (A-189)", async () => {
    counter += 1;
    const v = await createVenue(t, `Clan${String(counter)}`);
    const invited = await admin
      .post(`${API}/venues/${v.venueId}/invitations`)
      .set(browser)
      .send({ email: ADMIN_EMAIL, roles: ['WAITER'] });
    expect(invited.status).toBe(201);
    await expectRefused(tokenOf(invited.body.setupLink.url as string), v.venueId);
  });

  it('as the first owner of "Dodaj kafić" (A-190): refused at once, at the field, nothing made', async () => {
    counter += 1;
    const id = uuidv7();
    const created = await admin
      .post(`${API}/platform/venues`)
      .set(browser)
      .send({ id, name: `Vlastiti ${String(counter)}`, ownerEmail: ADMIN_EMAIL });
    expect(created.status).toBe(422);
    expect(created.body.error.code).toBe('VALIDATION_FAILED');
    expect(created.body.error.details.issues).toEqual([
      { path: 'ownerEmail', message: 'platform_admin_email' },
    ]);
    const venues = await t.db.owner.query('SELECT 1 FROM venues WHERE id = $1', [id]);
    expect(venues.rows).toEqual([]);
    const invitations = await t.db.owner.query(
      'SELECT 1 FROM venue_invitations WHERE venue_id = $1',
      [id],
    );
    expect(invitations.rows).toEqual([]);
  });

  it('"Nova prijava" for a member makes the administrator no member', async () => {
    counter += 1;
    const v = await createVenue(t, `Clan${String(counter)}`);
    const waiterMember = (
      await t.db.owner.query<{ id: string }>(
        'SELECT id FROM venue_members WHERE venue_id = $1 AND user_id = $2',
        [v.venueId, v.waiter.id],
      )
    ).rows[0]?.id;
    const issued = await admin
      .post(`${API}/platform/venues/${v.venueId}/members/${String(waiterMember)}/login-link`)
      .set(browser)
      .send({});
    expect(issued.status).toBe(201);
    expect(await membershipsIn(v.venueId)).toEqual([]);
  });
});

describe('the database refuses it from both sides (TF017)', () => {
  /** Runs `sql` as the runtime role inside the venue's context; answers the SQLSTATE or 'ok'. */
  async function asApp(venueId: string, sql: string, values: unknown[]): Promise<string> {
    const client: pg.PoolClient = await t.db.app.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.venue_id', $1, true)`, [venueId]);
      await client.query(`SELECT set_config('app.user_id', $1, true)`, [adminId]);
      await client.query(sql, values);
      await client.query('COMMIT');
      return 'ok';
    } catch (error) {
      await client.query('ROLLBACK');
      return (error as { code?: string }).code ?? 'unknown';
    } finally {
      client.release();
    }
  }

  async function asOwner(sql: string, values: unknown[]): Promise<string> {
    try {
      await t.db.owner.query(sql, values);
      return 'ok';
    } catch (error) {
      return (error as { code?: string }).code ?? 'unknown';
    }
  }

  const INSERT_MEMBER = `INSERT INTO venue_members (id, venue_id, user_id, roles, status)
                         VALUES ($1, $2, $3, '{WAITER}', $4)`;

  it('a membership of a platform administrator, of any status, by the runtime role or the owner role', async () => {
    counter += 1;
    const v = await createVenue(t, `Baza${String(counter)}`);
    expect(await asApp(v.venueId, INSERT_MEMBER, [uuidv7(), v.venueId, adminId, 'ACTIVE'])).toBe(
      'TF017',
    );
    expect(await asOwner(INSERT_MEMBER, [uuidv7(), v.venueId, adminId, 'ACTIVE'])).toBe('TF017');
    expect(await asOwner(INSERT_MEMBER, [uuidv7(), v.venueId, adminId, 'DISABLED'])).toBe('TF017');
    expect(await membershipsIn(v.venueId)).toEqual([]);
  });

  it('a soft-deleted membership of theirs may exist, but never comes back to life', async () => {
    counter += 1;
    const v = await createVenue(t, `Baza${String(counter)}`);
    const memberId = uuidv7();
    await t.db.owner.query(
      `INSERT INTO venue_members (id, venue_id, user_id, roles, deleted_at)
       VALUES ($1, $2, $3, '{WAITER}', now())`,
      [memberId, v.venueId, adminId],
    );
    expect(
      await asOwner('UPDATE venue_members SET deleted_at = NULL WHERE id = $1', [memberId]),
    ).toBe('TF017');
    expect(
      await asApp(v.venueId, 'UPDATE venue_members SET deleted_at = NULL WHERE id = $1', [
        memberId,
      ]),
    ).toBe('TF017');
  });

  it('a member of a venue cannot become a platform administrator; without a live membership they can', async () => {
    counter += 1;
    const v = await createVenue(t, `Baza${String(counter)}`);
    const promote = 'UPDATE users SET is_platform_admin = true WHERE id = $1';
    expect(await asOwner(promote, [v.waiter.id])).toBe('TF017');
    // The runtime role may not touch the flag at all.
    expect(await asApp(v.venueId, promote, [v.waiter.id])).toBe('42501');

    const loner = await createUser(t, `bez.kafica${String(counter)}@example.test`);
    expect(await asOwner(promote, [loner.id])).toBe('ok');
    await t.db.owner.query('UPDATE users SET is_platform_admin = false WHERE id = $1', [loner.id]);
  });
});
