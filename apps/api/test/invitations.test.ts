import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type supertest from 'supertest';
import {
  API,
  PASSWORD,
  type TestApp,
  type VenueWithUsers,
  addMember,
  auditActions,
  browser,
  createTestApp,
  createUser,
  createVenue,
  sessionCookieOf,
  signIn,
  tokenFromLastEmail,
} from './support/harness.ts';

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
/** Staff is the platform's since A-213: it invites, lists and revokes. */
let admin: supertest.Agent;
let owner: supertest.Agent;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({ database: 'invitations' });
  a = await createVenue(t, 'A');
  b = await createVenue(t, 'B');
  admin = await signIn(t, a.platform.email);
  owner = await signIn(t, a.owner.email);
});

afterAll(async () => {
  await t.close();
});

const freshEmail = () => {
  counter += 1;
  return `invitee${counter}@example.test`;
};
/** The platform's invitation with "send it by e-mail" ticked (A-189). */
const invite = (agent: supertest.Agent, email: string, role: string, venueId = a.venueId) =>
  agent
    .post(`${API}/venues/${venueId}/invitations`)
    .set(browser)
    .send({ email, roles: [role], sendEmail: true });
const accept = (token: string, password = PASSWORD, name = 'Nova Osoba') =>
  t.request().post(`${API}/auth/invitations/accept`).set(browser).send({ token, name, password });

/** Invites and returns the token from the mail. */
async function invitedToken(email: string, role = 'WAITER'): Promise<string> {
  const response = await invite(admin, email, role);
  expect(response.status).toBe(201);
  await t.drain();
  return tokenFromLastEmail(t, email);
}

describe('POST /venues/:venueId/invitations', () => {
  it('creates an invitation, mails a link, stores only the token hash', async () => {
    const email = freshEmail();
    const response = await invite(admin, email, 'WAITER');
    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      id: expect.any(String),
      email,
      roles: ['WAITER'],
      createdAt: expect.any(String),
      expiresAt: expect.any(String),
      expired: false,
      // The platform's invitation also comes back as a link (A-189).
      setupLink: { url: expect.any(String), expiresAt: expect.any(String), emailed: true },
    });
    const { setupLink, ...rest } = response.body as { setupLink: { url: string } };
    expect(JSON.stringify(rest)).not.toMatch(/token/i);
    const days =
      (Date.parse(response.body.expiresAt) - Date.parse(response.body.createdAt)) / 86_400_000;
    expect(days).toBe(7);

    await t.drain();
    const mail = t.emails.lastTo(email);
    expect(mail?.kind).toBe('invitation');
    expect(mail?.subject).toContain('Venue A');
    const token = tokenFromLastEmail(t, email);
    expect(mail?.text).toContain(`http://localhost:3000/invitation#token=${token}`);
    expect(setupLink.url).toBe(`http://localhost:3000/invitation#token=${token}`);

    const stored = await t.db.owner.query<{ token_hash: string }>(
      `SELECT token_hash FROM venue_invitations WHERE id = $1`,
      [response.body.id],
    );
    expect(stored.rows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.rows[0]?.token_hash).not.toContain(token);
  });

  it('normalises the e-mail and keeps it out of the audit trail', async () => {
    const email = freshEmail();
    const response = await invite(admin, `  ${email.toUpperCase()} `, 'OWNER');
    expect(response.status).toBe(201);
    expect(response.body.email).toBe(email);
    const audit = await t.db.owner.query<{ after: unknown; venue_id: string }>(
      `SELECT after, venue_id FROM audit_logs WHERE action = 'invitation.created' AND entity_id = $1`,
      [response.body.id],
    );
    expect(audit.rows).toEqual([{ after: { roles: ['OWNER'] }, venue_id: a.venueId }]);
  });

  it('the platform may invite an owner and a waiter', async () => {
    for (const role of ['OWNER', 'WAITER']) {
      expect((await invite(admin, freshEmail(), role)).status, role).toBe(201);
    }
  });

  it("nobody in the venue invites anyone: staff is the platform's (A-213)", async () => {
    for (const user of [a.owner, a.waiter, a.secondWaiter]) {
      const agent = await signIn(t, user.email);
      const response = await invite(agent, freshEmail(), 'WAITER');
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('FORBIDDEN');
    }
  });

  it('refuses to invite someone who is already a member (also when disabled)', async () => {
    expect((await invite(admin, a.waiter.email, 'WAITER')).body.error.code).toBe('ALREADY_MEMBER');
    await t.db.owner.query(`UPDATE venue_members SET status = 'DISABLED' WHERE id = $1`, [
      a.secondWaiterMemberId,
    ]);
    expect((await invite(admin, a.secondWaiter.email, 'WAITER')).status).toBe(409);
    await t.db.owner.query(`UPDATE venue_members SET status = 'ACTIVE' WHERE id = $1`, [
      a.secondWaiterMemberId,
    ]);
  });

  it('a second invitation for the same e-mail replaces the first: only the new link works', async () => {
    const email = freshEmail();
    const first = await invitedToken(email, 'WAITER');
    const second = await invitedToken(email, 'OWNER');
    expect(second).not.toBe(first);

    const pending = await admin.get(`${API}/venues/${a.venueId}/invitations`);
    expect((pending.body as { email: string }[]).filter((row) => row.email === email)).toHaveLength(
      1,
    );

    expect((await accept(first)).status).toBe(404);
    const accepted = await accept(second);
    expect(accepted.status).toBe(200);
    expect(accepted.body.memberships[0].roles).toEqual(['OWNER']);
  });

  it.each([
    { email: 'not-an-email', roles: ['WAITER'] },
    { email: 'x@example.test', roles: ['GUEST'] },
    // A-213: the two retired roles.
    { email: 'x@example.test', roles: ['MANAGER'] },
    { email: 'x@example.test', roles: ['KITCHEN'] },
    { email: 'x@example.test' },
    { email: 'x@example.test', roles: ['WAITER'], venueId: 'other' },
  ])('rejects %j', async (body) => {
    const response = await admin
      .post(`${API}/venues/${a.venueId}/invitations`)
      .set(browser)
      .send(body);
    expect(response.status).toBe(422);
  });
});

describe('GET and DELETE invitations', () => {
  it('lists pending invitations without tokens; revoking removes one and kills its link', async () => {
    const email = freshEmail();
    const token = await invitedToken(email);
    const list = await admin.get(`${API}/venues/${a.venueId}/invitations`);
    expect(list.status).toBe(200);
    const row = (list.body as { id: string; email: string }[]).find(
      (entry) => entry.email === email,
    );
    expect(row).toBeDefined();
    const invitationId = row?.id ?? '';
    expect(JSON.stringify(list.body)).not.toMatch(/token/i);

    const revoke = await admin
      .delete(`${API}/venues/${a.venueId}/invitations/${invitationId}`)
      .set(browser);
    expect(revoke.status).toBe(204);
    expect((await accept(token)).status).toBe(404);

    const after = await admin.get(`${API}/venues/${a.venueId}/invitations`);
    expect((after.body as { email: string }[]).some((entry) => entry.email === email)).toBe(false);

    const again = await admin
      .delete(`${API}/venues/${a.venueId}/invitations/${invitationId}`)
      .set(browser);
    expect(again.status).toBe(409);
    expect(await auditActions(t, `entity_id = $1`, [invitationId])).toEqual([
      'invitation.created',
      'invitation.revoked',
    ]);
  });

  it('the owner sees the pending invitations but cannot revoke one (A-213)', async () => {
    const created = await invite(admin, freshEmail(), 'WAITER');
    expect((await owner.get(`${API}/venues/${a.venueId}/invitations`)).status).toBe(200);
    const response = await owner
      .delete(`${API}/venues/${a.venueId}/invitations/${created.body.id}`)
      .set(browser);
    expect(response.status).toBe(403);
  });

  it('an invitation of another venue does not exist here', async () => {
    const created = await invite(admin, freshEmail(), 'WAITER', b.venueId);
    const response = await admin
      .delete(`${API}/venues/${a.venueId}/invitations/${created.body.id}`)
      .set(browser);
    expect(response.status).toBe(404);
    const malformed = await admin
      .delete(`${API}/venues/${a.venueId}/invitations/not-a-uuid`)
      .set(browser);
    expect(malformed.status).toBe(404);
  });

  it('marks an expired invitation as expired', async () => {
    const created = await invite(admin, freshEmail(), 'WAITER');
    await t.db.owner.query(
      `UPDATE venue_invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = $1`,
      [created.body.id],
    );
    const list = await admin.get(`${API}/venues/${a.venueId}/invitations`);
    const row = (list.body as { id: string; expired: boolean }[]).find(
      (entry) => entry.id === created.body.id,
    );
    expect(row?.expired).toBe(true);
  });
});

describe('POST /auth/invitations/accept (new user)', () => {
  it('creates the account with the invited role and signs the person in', async () => {
    const email = freshEmail();
    const token = await invitedToken(email, 'WAITER');
    const response = await accept(token, PASSWORD, 'Ana Anić');
    expect(response.status).toBe(200);
    expect(sessionCookieOf(response)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.body).toMatchObject({
      user: { email, name: 'Ana Anić', isPlatformAdmin: false },
      memberships: [{ venueId: a.venueId, roles: ['WAITER'] }],
    });

    // The password was hashed with Argon2id and the account works.
    const stored = await t.db.owner.query<{ password_hash: string }>(
      `SELECT c.password_hash FROM user_credentials c JOIN users u ON u.id = c.user_id WHERE u.email = $1`,
      [email],
    );
    expect(stored.rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect((await signIn(t, email)).get).toBeDefined();

    const audit = await t.db.owner.query<{ action: string; after: { roles: string[] } }>(
      `SELECT action, after FROM audit_logs WHERE actor_user_id = $1 AND venue_id = $2`,
      [response.body.user.id, a.venueId],
    );
    expect(audit.rows.map((row) => [row.action, row.after.roles])).toEqual([
      ['invitation.accepted', ['WAITER']],
    ]);
  });

  it('the role comes from the invitation; the body cannot choose it', async () => {
    const token = await invitedToken(freshEmail(), 'WAITER');
    const response = await t
      .request()
      .post(`${API}/auth/invitations/accept`)
      .set(browser)
      .send({ token, name: 'Sneaky', password: PASSWORD, roles: ['OWNER'] });
    expect(response.status).toBe(422);
    const honest = await accept(token);
    expect(honest.body.memberships[0].roles).toEqual(['WAITER']);
  });

  it('works once', async () => {
    const token = await invitedToken(freshEmail());
    expect((await accept(token)).status).toBe(200);
    const again = await accept(token);
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe('INVITATION_INVALID');
  });

  it('two simultaneous acceptances of one invitation: exactly one account and one membership', async () => {
    const email = freshEmail();
    const token = await invitedToken(email);
    const responses = await Promise.all([accept(token), accept(token), accept(token)]);
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    for (const response of responses.filter((candidate) => candidate.status !== 200)) {
      expect(['INVITATION_INVALID', 'USER_EXISTS']).toContain(response.body.error.code);
    }
    const users = await t.db.owner.query(`SELECT id FROM users WHERE email = $1`, [email]);
    expect(users.rowCount).toBe(1);
    const members = await t.db.owner.query(`SELECT 1 FROM venue_members WHERE user_id = $1`, [
      users.rows[0].id,
    ]);
    expect(members.rowCount).toBe(1);
  });

  it('a weak password is refused and the invitation stays usable', async () => {
    const email = freshEmail();
    const token = await invitedToken(email);
    const weak = await accept(token, 'tiny-pw-1');
    expect(weak.status).toBe(422);
    expect(weak.body.error.code).toBe('WEAK_PASSWORD');
    const equalsEmail = await accept(token, email);
    expect(equalsEmail.status).toBe(422);
    expect(equalsEmail.body.error.details.violations).toContain('equals_email');
    expect((await t.db.owner.query(`SELECT 1 FROM users WHERE email = $1`, [email])).rowCount).toBe(
      0,
    );
    expect((await accept(token)).status).toBe(200);
  });

  it('an invitation for an e-mail that already has an account must be accepted while signed in', async () => {
    const existing = await createUser(t, freshEmail());
    const token = await invitedToken(existing.email);
    const response = await accept(token);
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('USER_EXISTS');
    // Nothing happened: no membership, the invitation is still pending and usable by the right flow.
    expect(
      (await t.db.owner.query(`SELECT 1 FROM venue_members WHERE user_id = $1`, [existing.id]))
        .rowCount,
    ).toBe(0);
    const agent = await signIn(t, existing.email);
    const ok = await agent
      .post(`${API}/auth/invitations/accept-existing`)
      .set(browser)
      .send({ token });
    expect(ok.status).toBe(200);
  });

  it('answers identically for an unknown, expired, revoked and used invitation, and for a suspended venue', async () => {
    const expiredEmail = freshEmail();
    const expired = await invitedToken(expiredEmail);
    await t.db.owner.query(
      `UPDATE venue_invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 minute' WHERE email = $1`,
      [expiredEmail],
    );

    const suspendedEmail = freshEmail();
    await invite(admin, suspendedEmail, 'WAITER', b.venueId);
    await t.drain();
    const suspended = tokenFromLastEmail(t, suspendedEmail);
    await t.db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [b.venueId]);

    try {
      const responses = await Promise.all([
        accept('C'.repeat(43)),
        accept(expired),
        accept(suspended),
      ]);
      for (const response of responses) {
        expect(response.status).toBe(404);
        expect(response.body.error).toMatchObject({ code: 'INVITATION_INVALID', details: {} });
      }
    } finally {
      await t.db.owner.query(`UPDATE venues SET status = 'ACTIVE' WHERE id = $1`, [b.venueId]);
    }
  });
});

describe('POST /auth/invitations/accept-existing (signed-in user)', () => {
  it('adds the membership to the signed-in account', async () => {
    const user = await createUser(t, freshEmail());
    const token = await invitedToken(user.email, 'OWNER');
    const agent = await signIn(t, user.email);
    const response = await agent
      .post(`${API}/auth/invitations/accept-existing`)
      .set(browser)
      .send({ token });
    expect(response.status).toBe(200);
    expect(response.body.memberships).toMatchObject([{ venueId: a.venueId, roles: ['OWNER'] }]);
    expect((await agent.get(`${API}/venues/${a.venueId}/members`)).status).toBe(200);
  });

  it('an invitation addressed to someone else cannot be taken over', async () => {
    const token = await invitedToken(freshEmail(), 'OWNER');
    const intruder = await createUser(t, freshEmail());
    const agent = await signIn(t, intruder.email);
    const response = await agent
      .post(`${API}/auth/invitations/accept-existing`)
      .set(browser)
      .send({ token });
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('INVITATION_INVALID');
    expect(
      (await t.db.owner.query(`SELECT 1 FROM venue_members WHERE user_id = $1`, [intruder.id]))
        .rowCount,
    ).toBe(0);
    // The real invitee can still use it.
    expect((await accept(token)).status).toBe(200);
  });

  it('needs a session', async () => {
    const token = await invitedToken(freshEmail());
    const response = await t
      .request()
      .post(`${API}/auth/invitations/accept-existing`)
      .set(browser)
      .send({ token });
    expect(response.status).toBe(401);
  });

  it('two simultaneous acceptances: exactly one membership', async () => {
    const user = await createUser(t, freshEmail());
    const token = await invitedToken(user.email);
    const agents = await Promise.all([signIn(t, user.email), signIn(t, user.email)]);
    const responses = await Promise.all(
      agents.map((agent) =>
        agent.post(`${API}/auth/invitations/accept-existing`).set(browser).send({ token }),
      ),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([200, 404]);
    expect(
      (await t.db.owner.query(`SELECT 1 FROM venue_members WHERE user_id = $1`, [user.id]))
        .rowCount,
    ).toBe(1);
  });

  it('a member who was removed can be invited and join again', async () => {
    const user = await createUser(t, freshEmail());
    const first = await invitedToken(user.email);
    const agent = await signIn(t, user.email);
    expect(
      (
        await agent
          .post(`${API}/auth/invitations/accept-existing`)
          .set(browser)
          .send({ token: first })
      ).status,
    ).toBe(200);
    await t.db.owner.query(`UPDATE venue_members SET deleted_at = now() WHERE user_id = $1`, [
      user.id,
    ]);
    expect((await agent.get(`${API}/venues/${a.venueId}`)).status).toBe(404);

    const second = await invitedToken(user.email, 'WAITER');
    const again = await agent
      .post(`${API}/auth/invitations/accept-existing`)
      .set(browser)
      .send({ token: second });
    expect(again.status).toBe(200);
    expect(again.body.memberships).toMatchObject([{ roles: ['WAITER'] }]);
  });
});

describe("an invitation is only as good as its issuer's authority", () => {
  /**
   * Before A-213 owners and managers invited; their invitations may still be
   * pending. A further owner of venue A, and an invitation attributed to them.
   */
  async function secondOwner() {
    const user = await createUser(t, freshEmail(), 'Extra OWNER');
    const memberId = await addMember(t, a.venueId, user.id, 'OWNER');
    return { user, memberId };
  }
  async function issuedBy(
    issuerUserId: string,
    role: string,
  ): Promise<{ email: string; token: string }> {
    const email = freshEmail();
    const response = await invite(admin, email, role);
    expect(response.status).toBe(201);
    await t.db.owner.query(`UPDATE venue_invitations SET invited_by_user_id = $2 WHERE id = $1`, [
      response.body.id,
      issuerUserId,
    ]);
    await t.drain();
    return { email, token: tokenFromLastEmail(t, email) };
  }
  const pendingEmails = async () =>
    ((await admin.get(`${API}/venues/${a.venueId}/invitations`)).body as { email: string }[]).map(
      (row) => row.email,
    );
  const patchMember = (memberId: string, body: Record<string, unknown>) =>
    admin.patch(`${API}/venues/${a.venueId}/members/${memberId}`).set(browser).send(body);

  it('removing a member revokes the invitations they issued: nobody returns through one', async () => {
    const second = await secondOwner();
    const accomplice = await issuedBy(second.user.id, 'OWNER');
    const unrelated = await issuedBy(a.owner.id, 'WAITER'); // issued by someone who stays
    expect(await pendingEmails()).toEqual(
      expect.arrayContaining([accomplice.email, unrelated.email]),
    );

    const removed = await admin
      .delete(`${API}/venues/${a.venueId}/members/${second.memberId}`)
      .set(browser);
    expect(removed.status).toBe(204);

    expect(await pendingEmails()).not.toContain(accomplice.email);
    expect(await pendingEmails()).toContain(unrelated.email);
    expect((await accept(accomplice.token)).status).toBe(404);
    expect(
      (await t.db.owner.query(`SELECT 1 FROM users WHERE email = $1`, [accomplice.email])).rowCount,
    ).toBe(0);
    expect((await accept(unrelated.token)).status).toBe(200);

    const audit = await t.db.owner.query(
      `SELECT actor_user_id, before, after FROM audit_logs
        WHERE action = 'invitation.revoked' AND after ->> 'issuer_member_id' = $1`,
      [second.memberId],
    );
    expect(audit.rows).toEqual([
      {
        actor_user_id: a.platform.id,
        before: { roles: ['OWNER'] },
        after: { reason: 'issuer_lost_authority', issuer_member_id: second.memberId },
      },
    ]);
  });

  it('disabling a member revokes all of their invitations, and re-enabling does not bring them back', async () => {
    const extra = await secondOwner();
    const { token } = await issuedBy(extra.user.id, 'WAITER');
    expect((await patchMember(extra.memberId, { status: 'DISABLED' })).status).toBe(200);
    expect((await accept(token)).status).toBe(404);
    expect((await patchMember(extra.memberId, { status: 'ACTIVE' })).status).toBe(200);
    expect((await accept(token)).status).toBe(404);
  });

  it('an owner who becomes a waiter keeps none of their invitations', async () => {
    const second = await secondOwner();
    const forOwner = await issuedBy(second.user.id, 'OWNER');
    const forWaiter = await issuedBy(second.user.id, 'WAITER');
    expect((await patchMember(second.memberId, { roles: ['WAITER'] })).status).toBe(200);
    expect(await pendingEmails()).not.toContain(forOwner.email);
    expect(await pendingEmails()).not.toContain(forWaiter.email);
    expect((await accept(forWaiter.token)).status).toBe(404);
  });

  it('an unrelated change revokes nothing', async () => {
    const extra = await secondOwner();
    const { token } = await issuedBy(extra.user.id, 'WAITER');
    expect((await patchMember(a.waiterMemberId, { roles: ['OWNER'] })).status).toBe(200);
    expect((await patchMember(a.waiterMemberId, { roles: ['WAITER'] })).status).toBe(200);
    expect((await accept(token)).status).toBe(200);
  });

  it('an invitation that was already accepted is not undone when its issuer leaves', async () => {
    const extra = await secondOwner();
    const { token } = await issuedBy(extra.user.id, 'WAITER');
    const joined = await accept(token);
    expect(joined.status).toBe(200);
    expect(
      (await admin.delete(`${API}/venues/${a.venueId}/members/${extra.memberId}`).set(browser))
        .status,
    ).toBe(204);
    const joinedId = (joined.body as { user: { id: string } }).user.id;
    const membership = await t.db.owner.query(
      `SELECT 1 FROM venue_members WHERE user_id = $1 AND venue_id = $2 AND deleted_at IS NULL`,
      [joinedId, a.venueId],
    );
    expect(membership.rowCount).toBe(1);
  });
});

describe('pending invitations are capped per venue', () => {
  it('the 51st pending invitation is refused until one is used, revoked or expired', async () => {
    const c = await createVenue(t, 'Cap');
    // 49 pending and 5 expired ones (expired invitations do not count).
    await t.db.owner.query(
      `INSERT INTO venue_invitations (id, venue_id, email, roles, token_hash, invited_by_user_id, created_at, expires_at)
       SELECT gen_random_uuid(), $1, 'bulk' || g || '@example.test', '{WAITER}',
              encode(sha256(('bulk' || g)::bytea), 'hex'), $2,
              CASE WHEN g <= 49 THEN now() ELSE now() - interval '30 days' END,
              CASE WHEN g <= 49 THEN now() + interval '30 days' ELSE now() - interval '20 days' END
         FROM generate_series(1, 54) AS g`,
      [c.venueId, c.owner.id],
    );
    expect((await invite(admin, freshEmail(), 'WAITER', c.venueId)).status).toBe(201); // the 50th

    const refused = await invite(admin, freshEmail(), 'WAITER', c.venueId);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'too_many_pending_invitations', limit: 50 },
    });
    // Re-inviting an address that already has a pending invitation replaces it: still allowed.
    expect((await invite(admin, 'bulk1@example.test', 'OWNER', c.venueId)).status).toBe(201);

    const list = await admin.get(`${API}/venues/${c.venueId}/invitations`);
    const first = (list.body as { id: string; expired: boolean }[]).find((row) => !row.expired);
    expect(
      (await admin.delete(`${API}/venues/${c.venueId}/invitations/${first?.id ?? ''}`).set(browser))
        .status,
    ).toBe(204);
    expect((await invite(admin, freshEmail(), 'WAITER', c.venueId)).status).toBe(201);
    await t.drain();
  });
});

// Last on purpose: it moves the clock a week ahead, which also ends every session opened above.
describe('invitation lifetime', () => {
  it('an invitation stops working after 7 days', async () => {
    const stillValid = await invitedToken(freshEmail());
    const expires = await invitedToken(freshEmail());
    t.clock.advance(7 * 86_400_000 - 60_000);
    expect((await accept(stillValid)).status).toBe(200);
    t.clock.advance(120_000);
    expect((await accept(expires)).status).toBe(404);
  });
});

describe('POST /auth/invitations/preview', () => {
  it("shows the venue's name, the role and until when: nothing else", async () => {
    const email = freshEmail();
    // Earlier tests move the clock on: a session of its own.
    const fresh = await signIn(t, a.platform.email);
    expect((await invite(fresh, email, 'OWNER')).status).toBe(201);
    await t.drain();
    const token = tokenFromLastEmail(t, email);
    const preview = await t
      .request()
      .post(`${API}/auth/invitations/preview`)
      .set(browser)
      .send({ token });
    expect(preview.status).toBe(200);
    expect(Object.keys(preview.body).sort()).toEqual(['expiresAt', 'roles', 'venueName']);
    expect(preview.body).toMatchObject({ roles: ['OWNER'] });
    const venue = await t.db.owner.query<{ name: string }>(
      'SELECT name FROM venues WHERE id = $1',
      [a.venueId],
    );
    expect(preview.body.venueName).toBe(venue.rows[0]?.name);
    // It does not use the invitation up.
    const accepted = await t
      .request()
      .post(`${API}/auth/invitations/accept`)
      .set(browser)
      .send({ token, name: 'Pregled', password: PASSWORD });
    expect(accepted.status).toBe(200);
    // Once accepted, like unknown, revoked or expired: the same 404.
    for (const unusable of [token, 'A'.repeat(43)]) {
      const refused = await t
        .request()
        .post(`${API}/auth/invitations/preview`)
        .set(browser)
        .send({ token: unusable });
      expect(refused.status).toBe(404);
      expect(refused.body.error.code).toBe('INVITATION_INVALID');
    }
  });
});
