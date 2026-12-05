import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  PASSWORD,
  type TestApp,
  type VenueWithUsers,
  addMember,
  browser,
  createTestApp,
  createUser,
  createVenue,
  signIn,
} from './support/harness.ts';

/**
 * A-189: the platform adds staff to a venue with single-use links shown once
 * (7 days since A-212), never a password; nobody joins without accepting; "Nova prijava"
 * gives a member a new link, retires the old ones and ends their sessions,
 * within a fence.
 */

let t: TestApp;
let admin: supertest.Agent;
let adminId: string;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({ database: 'platform_staff' });
  const user = await createUser(t, 'platform@example.test', 'Platform', { platformAdmin: true });
  adminId = user.id;
  admin = await signIn(t, user.email);
});

afterAll(async () => {
  await t.close();
});

async function venue(): Promise<VenueWithUsers & { url: string }> {
  counter += 1;
  const created = await createVenue(t, `Staff${String(counter)}`);
  return { ...created, url: `${API}/venues/${created.venueId}` };
}

const tokenOf = (url: string) => /#token=([A-Za-z0-9_-]{43})$/.exec(url)?.[1] ?? '';
const HOUR = 3_600_000;
/** How long from now until `iso`: the request took a moment of the clock. */
const lastsAbout = (iso: string, ms: number) => {
  const left = Date.parse(iso) - t.clock.now().getTime();
  expect(left).toBeLessThanOrEqual(ms);
  expect(left).toBeGreaterThan(ms - 5000);
};

const members = async (venueId: string) =>
  (
    await t.db.owner.query<{ email: string; role: string }>(
      `SELECT u.email, m.role FROM venue_members m JOIN users u ON u.id = m.user_id
        WHERE m.venue_id = $1 AND m.deleted_at IS NULL ORDER BY u.email`,
      [venueId],
    )
  ).rows;

describe("the platform's invitations", () => {
  it('a new waiter: a link shown once, 7 days (A-212), no mail unless asked; accepting makes the account', async () => {
    const v = await venue();
    const mailsBefore = t.emails.sent.length;
    const invited = await admin
      .post(`${v.url}/invitations`)
      .set(browser)
      .send({ email: 'novi.konobar@example.test', role: 'WAITER' });
    expect(invited.status, JSON.stringify(invited.body)).toBe(201);
    const link = invited.body.setupLink as { url: string; expiresAt: string; emailed: boolean };
    expect(link.url).toMatch(/^http:\/\/localhost:3000\/invitation#token=[A-Za-z0-9_-]{43}$/);
    lastsAbout(link.expiresAt, 7 * 24 * HOUR);
    expect(link.emailed).toBe(false);
    expect(t.emails.sent.length).toBe(mailsBefore);
    // Shown once: the list never carries it, the database keeps only a hash.
    const listed = await admin.get(`${v.url}/invitations`);
    expect(JSON.stringify(listed.body)).not.toContain(tokenOf(link.url));
    const stored = await t.db.owner.query<{ token_hash: string }>(
      'SELECT token_hash FROM venue_invitations WHERE venue_id = $1',
      [v.venueId],
    );
    expect(JSON.stringify(stored.rows)).not.toContain(tokenOf(link.url));
    // Not a member until accepted.
    expect((await members(v.venueId)).map((m) => m.email)).not.toContain(
      'novi.konobar@example.test',
    );

    const accepted = await t
      .request()
      .post(`${API}/auth/invitations/accept`)
      .set(browser)
      .send({ token: tokenOf(link.url), name: 'Novi Konobar', password: PASSWORD });
    expect(accepted.status).toBe(200);
    expect(await members(v.venueId)).toContainEqual({
      email: 'novi.konobar@example.test',
      role: 'WAITER',
    });
    const audit = await t.db.owner.query<{ actor_type: string; actor_user_id: string }>(
      `SELECT actor_type, actor_user_id FROM audit_logs WHERE venue_id = $1 AND action = 'invitation.created'`,
      [v.venueId],
    );
    expect(audit.rows).toEqual([{ actor_type: 'PLATFORM', actor_user_id: adminId }]);
  });

  it('mailed too when asked for (the mail is set up here)', async () => {
    const v = await venue();
    const invited = await admin
      .post(`${v.url}/invitations`)
      .set(browser)
      .send({ email: 'mailom@example.test', role: 'KITCHEN', sendEmail: true });
    expect(invited.body.setupLink.emailed).toBe(true);
    await t.drain();
    const mail = t.emails.lastTo('mailom@example.test');
    expect(mail?.text).toContain(tokenOf(invited.body.setupLink.url as string));
    expect(mail?.text).toContain('vrijedi 7 dana');
  });

  it('an invitation is over after 7 days (A-212)', async () => {
    const v = await venue();
    const invited = await admin
      .post(`${v.url}/invitations`)
      .set(browser)
      .send({ email: 'kasno@example.test', role: 'WAITER' });
    t.clock.advance(7 * 24 * HOUR + 1000);
    const late = await t
      .request()
      .post(`${API}/auth/invitations/accept`)
      .set(browser)
      .send({
        token: tokenOf(invited.body.setupLink.url as string),
        name: 'Kasno',
        password: PASSWORD,
      });
    expect(late.status).toBe(404);
    expect(late.body.error.code).toBe('INVITATION_INVALID');
    // A week passed for everyone: the administrator signs in again.
    admin = await signIn(t, 'platform@example.test');
  });

  it('nobody joins without accepting: an existing account accepts signed in, as itself', async () => {
    const v = await venue();
    const other = await venue();
    // A waiter of another venue, with a password of their own.
    const email = other.waiter.email;
    const invited = await admin
      .post(`${v.url}/invitations`)
      .set(browser)
      .send({ email, role: 'WAITER' });
    expect(invited.status).toBe(201);
    const token = tokenOf(invited.body.setupLink.url as string);
    expect((await members(v.venueId)).map((m) => m.email)).not.toContain(email);

    // Not as a new account (the address has one), not as somebody else.
    const asNew = await t
      .request()
      .post(`${API}/auth/invitations/accept`)
      .set(browser)
      .send({ token, name: 'Netko', password: PASSWORD });
    expect(asNew.status).not.toBe(200);
    const stranger = await signIn(t, other.manager.email);
    const wrong = await stranger
      .post(`${API}/auth/invitations/accept-existing`)
      .set(browser)
      .send({ token });
    expect(wrong.body.error.code).toBe('INVITATION_INVALID');
    expect((await members(v.venueId)).map((m) => m.email)).not.toContain(email);

    const self = await signIn(t, email);
    const ok = await self
      .post(`${API}/auth/invitations/accept-existing`)
      .set(browser)
      .send({ token });
    expect(ok.status).toBe(200);
    expect(await members(v.venueId)).toContainEqual({ email, role: 'WAITER' });
  });

  it('staff invitations stay as they were: 7 days, mailed, no link in the answer', async () => {
    const v = await venue();
    const owner = await signIn(t, v.owner.email);
    const invited = await owner
      .post(`${v.url}/invitations`)
      .set(browser)
      .send({ email: 'od-vlasnika@example.test', role: 'WAITER' });
    expect(invited.status).toBe(201);
    expect(invited.body.setupLink).toBeNull();
    lastsAbout(invited.body.expiresAt as string, 7 * 24 * HOUR);
  });
});

describe('"Nova prijava": a new login link', () => {
  const memberIdOf = async (venueId: string, email: string) =>
    (
      await t.db.owner.query<{ id: string }>(
        `SELECT m.id FROM venue_members m JOIN users u ON u.id = m.user_id
          WHERE m.venue_id = $1 AND u.email = $2`,
        [venueId, email],
      )
    ).rows[0]?.id ?? '';

  it('7 days (A-212), used once; older links stop and every session of the person ends', async () => {
    const v = await venue();
    const waiter = await signIn(t, v.waiter.email);
    expect((await waiter.get(`${API}/auth/me`)).status).toBe(200);
    const memberId = await memberIdOf(v.venueId, v.waiter.email);
    const url = `${API}/platform/venues/${v.venueId}/members/${memberId}/login-link`;

    const first = await admin.post(url).set(browser).send({});
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.url).toMatch(/^http:\/\/localhost:3000\/reset-password#token=/);
    lastsAbout(first.body.expiresAt as string, 7 * 24 * HOUR);
    // Signed out at once.
    expect((await waiter.get(`${API}/auth/me`)).status).toBe(401);

    const second = await admin.post(url).set(browser).send({});
    const old = await t
      .request()
      .post(`${API}/auth/password/reset`)
      .set(browser)
      .send({ token: tokenOf(first.body.url as string), newPassword: 'nova-sigurna-lozinka-1' });
    expect(old.status).toBe(400);

    const used = await t
      .request()
      .post(`${API}/auth/password/reset`)
      .set(browser)
      .send({ token: tokenOf(second.body.url as string), newPassword: 'nova-sigurna-lozinka-2' });
    expect(used.status).toBe(204);
    const again = await t
      .request()
      .post(`${API}/auth/password/reset`)
      .set(browser)
      .send({ token: tokenOf(second.body.url as string), newPassword: 'nova-sigurna-lozinka-3' });
    expect(again.status).toBe(400);
    const login = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .send({ email: v.waiter.email, password: 'nova-sigurna-lozinka-2' });
    expect(login.status).toBe(200);

    const audit = await t.db.owner.query<{ actor_type: string; entity_id: string; after: unknown }>(
      `SELECT actor_type, entity_id, after FROM audit_logs
        WHERE venue_id = $1 AND action = 'member.login_link_issued'`,
      [v.venueId],
    );
    expect(audit.rows).toHaveLength(2);
    expect(audit.rows[0]).toMatchObject({ actor_type: 'PLATFORM', entity_id: memberId });
    expect(JSON.stringify(audit.rows)).not.toContain(tokenOf(first.body.url as string));
    const issued = await t.db.owner.query<{ issued_by_user_id: string }>(
      `SELECT issued_by_user_id FROM password_reset_tokens WHERE issued_by_user_id IS NOT NULL
        AND user_id = (SELECT user_id FROM venue_members WHERE id = $1)`,
      [memberId],
    );
    expect(issued.rows.every((row) => row.issued_by_user_id === adminId)).toBe(true);
  });

  it('a link that is over does nothing', async () => {
    const v = await venue();
    const memberId = await memberIdOf(v.venueId, v.waiter.email);
    const issued = await admin
      .post(`${API}/platform/venues/${v.venueId}/members/${memberId}/login-link`)
      .set(browser)
      .send({});
    await t.db.owner.query(
      `UPDATE password_reset_tokens SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'
        WHERE user_id = (SELECT user_id FROM venue_members WHERE id = $1) AND used_at IS NULL`,
      [memberId],
    );
    const late = await t
      .request()
      .post(`${API}/auth/password/reset`)
      .set(browser)
      .send({ token: tokenOf(issued.body.url as string), newPassword: 'nova-sigurna-lozinka-4' });
    expect(late.status).toBe(400);
  });

  it('the fence: not for someone of another venue too, not for a platform administrator, not across venues', async () => {
    const v = await venue();
    const other = await venue();
    // The other venue's waiter joins this venue too.
    const shared = await addMember(t, v.venueId, other.waiter.id, 'WAITER');
    const both = await admin
      .post(`${API}/platform/venues/${v.venueId}/members/${shared}/login-link`)
      .set(browser)
      .send({});
    expect(both.status).toBe(409);
    expect(both.body.error.details).toEqual({ reason: 'login_link_other_venues' });

    const platformUser = await createUser(
      t,
      `platform-member-${String(counter)}@example.test`,
      'P',
      {
        platformAdmin: true,
      },
    );
    // A-195 forbids this membership (the trigger venue_members_no_platform_admin,
    // TF017), so it cannot arise any more. "Nova prijava" keeps its own fence all
    // the same, and that fence is what is tested here: the owner role switches
    // the trigger off for this one insert only and always switches it back on.
    let platformMember: string;
    await t.db.owner.query(
      'ALTER TABLE venue_members DISABLE TRIGGER venue_members_no_platform_admin',
    );
    try {
      platformMember = await addMember(t, v.venueId, platformUser.id, 'MANAGER');
    } finally {
      await t.db.owner.query(
        'ALTER TABLE venue_members ENABLE TRIGGER venue_members_no_platform_admin',
      );
    }
    const platform = await admin
      .post(`${API}/platform/venues/${v.venueId}/members/${platformMember}/login-link`)
      .set(browser)
      .send({});
    expect(platform.status).toBe(409);
    expect(platform.body.error.details).toEqual({ reason: 'login_link_platform_admin' });

    // A member of another venue, named under this one: no such member here.
    const foreign = await memberIdOf(other.venueId, other.manager.email);
    const across = await admin
      .post(`${API}/platform/venues/${v.venueId}/members/${foreign}/login-link`)
      .set(browser)
      .send({});
    expect(across.status).toBe(404);

    // Nothing was issued by the refused calls.
    const tokens = await t.db.owner.query(
      `SELECT 1 FROM password_reset_tokens WHERE user_id IN ($1, $2)`,
      [other.waiter.id, platformUser.id],
    );
    expect(tokens.rowCount).toBe(0);
  });

  it('only for platform administrators: an owner gets 403', async () => {
    const v = await venue();
    const owner = await signIn(t, v.owner.email);
    const memberId = await memberIdOf(v.venueId, v.waiter.email);
    const refused = await owner
      .post(`${API}/platform/venues/${v.venueId}/members/${memberId}/login-link`)
      .set(browser)
      .send({});
    expect(refused.status).toBe(403);
  });
});

describe('"Pošalji novi link" for a pending invitation (A-212)', () => {
  it('the old link stops at once, the new one works for 7 days, audited without the token', async () => {
    const v = await venue();
    const first = await admin
      .post(`${v.url}/invitations`)
      .set(browser)
      .send({ email: 'ponovno@example.test', role: 'OWNER' });
    expect(first.status).toBe(201);
    const oldToken = tokenOf(first.body.setupLink.url as string);

    const again = await admin
      .post(`${v.url}/invitations/${first.body.id as string}/reissue`)
      .set(browser)
      .send({});
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body).toMatchObject({ email: 'ponovno@example.test', role: 'OWNER' });
    expect(again.body.id).not.toBe(first.body.id);
    const link = again.body.setupLink as { url: string; expiresAt: string; emailed: boolean };
    expect(link.url).toMatch(/^http:\/\/localhost:3000\/invitation#token=[A-Za-z0-9_-]{43}$/);
    expect(tokenOf(link.url)).not.toBe(oldToken);
    lastsAbout(link.expiresAt, 7 * 24 * HOUR);
    expect(link.emailed).toBe(false);

    // One pending invitation remains: the new one.
    const listed = await admin.get(`${v.url}/invitations`);
    expect((listed.body as { id: string }[]).map((i) => i.id)).toEqual([again.body.id]);

    const old = await t
      .request()
      .post(`${API}/auth/invitations/accept`)
      .set(browser)
      .send({ token: oldToken, name: 'Stari Link', password: PASSWORD });
    expect(old.status).toBe(404);
    expect(old.body.error.code).toBe('INVITATION_INVALID');

    const audit = await t.db.owner.query<{
      actor_type: string;
      entity_id: string;
      before: unknown;
      after: unknown;
    }>(
      `SELECT actor_type, entity_id, before, after FROM audit_logs
        WHERE venue_id = $1 AND action = 'invitation.reissued'`,
      [v.venueId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      actor_type: 'PLATFORM',
      entity_id: again.body.id,
      before: { invitation_id: first.body.id },
      after: { role: 'OWNER' },
    });
    const everything = JSON.stringify(audit.rows);
    expect(everything).not.toContain(oldToken);
    expect(everything).not.toContain(tokenOf(link.url));
    expect(everything).not.toContain('ponovno@example.test');

    const accepted = await t
      .request()
      .post(`${API}/auth/invitations/accept`)
      .set(browser)
      .send({ token: tokenOf(link.url), name: 'Novi Vlasnik', password: PASSWORD });
    expect(accepted.status).toBe(200);

    // An accepted (or revoked) invitation is never revived.
    const late = await admin
      .post(`${v.url}/invitations/${again.body.id as string}/reissue`)
      .set(browser)
      .send({});
    expect(late.status).toBe(409);
    expect(late.body.error.details).toEqual({ reason: 'invitation_not_pending' });
  });

  it('an expired invitation can get a new link; mailed when asked', async () => {
    const v = await venue();
    const first = await admin
      .post(`${v.url}/invitations`)
      .set(browser)
      .send({ email: 'istekla@example.test', role: 'WAITER' });
    await t.db.owner.query(
      `UPDATE venue_invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 second' WHERE id = $1`,
      [first.body.id],
    );
    const again = await admin
      .post(`${v.url}/invitations/${first.body.id as string}/reissue`)
      .set(browser)
      .send({ sendEmail: true });
    expect(again.status).toBe(201);
    expect(again.body.setupLink.emailed).toBe(true);
    await t.drain();
    const mail = t.emails.lastTo('istekla@example.test');
    expect(mail?.text).toContain(tokenOf(again.body.setupLink.url as string));
    expect(mail?.text).toContain('vrijedi 7 dana');
  });

  it("an owner's reissue is mailed as before; a waiter cannot; another venue's is not found", async () => {
    const v = await venue();
    const other = await venue();
    const owner = await signIn(t, v.owner.email);
    const invited = await owner
      .post(`${v.url}/invitations`)
      .set(browser)
      .send({ email: 'osoblje@example.test', role: 'WAITER' });
    expect(invited.status).toBe(201);
    const again = await owner
      .post(`${v.url}/invitations/${invited.body.id as string}/reissue`)
      .set(browser)
      .send({});
    expect(again.status).toBe(201);
    expect(again.body.setupLink).toBeNull();
    await t.drain();
    expect(t.emails.lastTo('osoblje@example.test')?.text).toContain('vrijedi 7 dana');

    const waiter = await signIn(t, v.waiter.email);
    const refused = await waiter
      .post(`${v.url}/invitations/${again.body.id as string}/reissue`)
      .set(browser)
      .send({});
    expect(refused.status).toBe(403);

    const across = await owner
      .post(`${other.url}/invitations/${again.body.id as string}/reissue`)
      .set(browser)
      .send({});
    expect(across.status).toBe(404);
    const notHere = await admin
      .post(`${other.url}/invitations/${again.body.id as string}/reissue`)
      .set(browser)
      .send({});
    expect(notHere.status).toBe(404);
  });
});
