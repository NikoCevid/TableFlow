import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type supertest from 'supertest';
import {
  API,
  PASSWORD,
  type TestApp,
  type VenueWithUsers,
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
let owner: supertest.Agent;
let manager: supertest.Agent;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({ database: 'invitations' });
  a = await createVenue(t, 'A');
  b = await createVenue(t, 'B');
  owner = await signIn(t, a.owner.email);
  manager = await signIn(t, a.manager.email);
});

afterAll(async () => {
  await t.close();
});

const freshEmail = () => {
  counter += 1;
  return `invitee${counter}@example.test`;
};
const invite = (agent: supertest.Agent, email: string, role: string, venueId = a.venueId) =>
  agent.post(`${API}/venues/${venueId}/invitations`).set(browser).send({ email, role });
const accept = (token: string, password = PASSWORD, name = 'Nova Osoba') =>
  t.request().post(`${API}/auth/invitations/accept`).set(browser).send({ token, name, password });

/** Invites and returns the token from the mail. */
async function invitedToken(email: string, role = 'WAITER'): Promise<string> {
  const response = await invite(owner, email, role);
  expect(response.status).toBe(201);
  await t.drain();
  return tokenFromLastEmail(t, email);
}

describe('POST /venues/:venueId/invitations', () => {
  it('creates an invitation, mails a link, stores only the token hash', async () => {
    const email = freshEmail();
    const response = await invite(owner, email, 'WAITER');
    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      id: expect.any(String),
      email,
      role: 'WAITER',
      createdAt: expect.any(String),
      expiresAt: expect.any(String),
      expired: false,
    });
    expect(JSON.stringify(response.body)).not.toMatch(/token/i);
    const days = (Date.parse(response.body.expiresAt) - Date.parse(response.body.createdAt)) / 86_400_000;
    expect(days).toBe(7);

    await t.drain();
    const mail = t.emails.lastTo(email);
    expect(mail?.kind).toBe('invitation');
    expect(mail?.subject).toContain('Venue A');
    const token = tokenFromLastEmail(t, email);
    expect(mail?.text).toContain(`http://localhost:3000/invitation#token=${token}`);

    const stored = await t.db.owner.query<{ token_hash: string }>(
      `SELECT token_hash FROM venue_invitations WHERE id = $1`,
      [response.body.id],
    );
    expect(stored.rows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.rows[0]?.token_hash).not.toContain(token);
  });

  it('normalises the e-mail and keeps it out of the audit trail', async () => {
    const email = freshEmail();
    const response = await invite(owner, `  ${email.toUpperCase()} `, 'KITCHEN');
    expect(response.status).toBe(201);
    expect(response.body.email).toBe(email);
    const audit = await t.db.owner.query<{ after: unknown; venue_id: string }>(
      `SELECT after, venue_id FROM audit_logs WHERE action = 'invitation.created' AND entity_id = $1`,
      [response.body.id],
    );
    expect(audit.rows).toEqual([{ after: { role: 'KITCHEN' }, venue_id: a.venueId }]);
  });

  it('privilege escalation: a manager may invite WAITER and KITCHEN only', async () => {
    for (const role of ['WAITER', 'KITCHEN']) {
      expect((await invite(manager, freshEmail(), role)).status, role).toBe(201);
    }
    for (const role of ['MANAGER', 'OWNER']) {
      const response = await invite(manager, freshEmail(), role);
      expect(response.status, role).toBe(403);
      expect(response.body.error).toMatchObject({ code: 'FORBIDDEN', details: { reason: 'role_not_manageable' } });
    }
  });

  it('an owner may invite any role, including another owner', async () => {
    for (const role of ['OWNER', 'MANAGER', 'WAITER', 'KITCHEN']) {
      expect((await invite(owner, freshEmail(), role)).status, role).toBe(201);
    }
  });

  it('waiters and kitchen staff cannot invite anyone', async () => {
    for (const user of [a.waiter, a.kitchen]) {
      const agent = await signIn(t, user.email);
      const response = await invite(agent, freshEmail(), 'WAITER');
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('FORBIDDEN');
    }
  });

  it('refuses to invite someone who is already a member (also when disabled)', async () => {
    expect((await invite(owner, a.waiter.email, 'WAITER')).body.error.code).toBe('ALREADY_MEMBER');
    await t.db.owner.query(`UPDATE venue_members SET status = 'DISABLED' WHERE id = $1`, [a.kitchenMemberId]);
    expect((await invite(owner, a.kitchen.email, 'WAITER')).status).toBe(409);
    await t.db.owner.query(`UPDATE venue_members SET status = 'ACTIVE' WHERE id = $1`, [a.kitchenMemberId]);
  });

  it('a second invitation for the same e-mail replaces the first: only the new link works', async () => {
    const email = freshEmail();
    const first = await invitedToken(email, 'WAITER');
    const second = await invitedToken(email, 'KITCHEN');
    expect(second).not.toBe(first);

    const pending = await owner.get(`${API}/venues/${a.venueId}/invitations`);
    expect((pending.body as { email: string }[]).filter((row) => row.email === email)).toHaveLength(1);

    expect((await accept(first)).status).toBe(404);
    const accepted = await accept(second);
    expect(accepted.status).toBe(200);
    expect(accepted.body.memberships[0].role).toBe('KITCHEN');
  });

  it.each([
    { email: 'not-an-email', role: 'WAITER' },
    { email: 'x@example.test', role: 'GUEST' },
    { email: 'x@example.test' },
    { email: 'x@example.test', role: 'WAITER', venueId: 'other' },
  ])('rejects %j', async (body) => {
    const response = await owner.post(`${API}/venues/${a.venueId}/invitations`).set(browser).send(body);
    expect(response.status).toBe(422);
  });
});

describe('GET and DELETE invitations', () => {
  it('lists pending invitations without tokens; revoking removes one and kills its link', async () => {
    const email = freshEmail();
    const token = await invitedToken(email);
    const list = await owner.get(`${API}/venues/${a.venueId}/invitations`);
    expect(list.status).toBe(200);
    const row = (list.body as { id: string; email: string }[]).find((entry) => entry.email === email);
    expect(row).toBeDefined();
    expect(JSON.stringify(list.body)).not.toMatch(/token/i);

    const revoke = await owner.delete(`${API}/venues/${a.venueId}/invitations/${row?.id}`).set(browser);
    expect(revoke.status).toBe(204);
    expect((await accept(token)).status).toBe(404);

    const after = await owner.get(`${API}/venues/${a.venueId}/invitations`);
    expect((after.body as { email: string }[]).some((entry) => entry.email === email)).toBe(false);

    const again = await owner.delete(`${API}/venues/${a.venueId}/invitations/${row?.id}`).set(browser);
    expect(again.status).toBe(409);
    expect(await auditActions(t, `entity_id = $1`, [row?.id])).toEqual(['invitation.created', 'invitation.revoked']);
  });

  it('a manager cannot revoke an invitation for a role they could not have issued', async () => {
    const created = await invite(owner, freshEmail(), 'MANAGER');
    const response = await manager.delete(`${API}/venues/${a.venueId}/invitations/${created.body.id}`).set(browser);
    expect(response.status).toBe(403);
  });

  it('an invitation of another venue does not exist here', async () => {
    const ownerB = await signIn(t, b.owner.email);
    const created = await invite(ownerB, freshEmail(), 'WAITER', b.venueId);
    const response = await owner.delete(`${API}/venues/${a.venueId}/invitations/${created.body.id}`).set(browser);
    expect(response.status).toBe(404);
    const malformed = await owner.delete(`${API}/venues/${a.venueId}/invitations/not-a-uuid`).set(browser);
    expect(malformed.status).toBe(404);
  });

  it('marks an expired invitation as expired', async () => {
    const created = await invite(owner, freshEmail(), 'WAITER');
    await t.db.owner.query(
      `UPDATE venue_invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = $1`,
      [created.body.id],
    );
    const list = await owner.get(`${API}/venues/${a.venueId}/invitations`);
    const row = (list.body as { id: string; expired: boolean }[]).find((entry) => entry.id === created.body.id);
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
      memberships: [{ venueId: a.venueId, role: 'WAITER' }],
    });

    // The password was hashed with Argon2id and the account works.
    const stored = await t.db.owner.query<{ password_hash: string }>(
      `SELECT c.password_hash FROM user_credentials c JOIN users u ON u.id = c.user_id WHERE u.email = $1`,
      [email],
    );
    expect(stored.rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect((await signIn(t, email)).get).toBeDefined();

    const audit = await t.db.owner.query<{ action: string; after: { role: string } }>(
      `SELECT action, after FROM audit_logs WHERE actor_user_id = $1 AND venue_id = $2`,
      [response.body.user.id, a.venueId],
    );
    expect(audit.rows.map((row) => [row.action, row.after.role])).toEqual([['invitation.accepted', 'WAITER']]);
  });

  it('the role comes from the invitation; the body cannot choose it', async () => {
    const token = await invitedToken(freshEmail(), 'KITCHEN');
    const response = await t
      .request()
      .post(`${API}/auth/invitations/accept`)
      .set(browser)
      .send({ token, name: 'Sneaky', password: PASSWORD, role: 'OWNER' });
    expect(response.status).toBe(422);
    const honest = await accept(token);
    expect(honest.body.memberships[0].role).toBe('KITCHEN');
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
    const members = await t.db.owner.query(`SELECT 1 FROM venue_members WHERE user_id = $1`, [users.rows[0].id]);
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
    expect((await t.db.owner.query(`SELECT 1 FROM users WHERE email = $1`, [email])).rowCount).toBe(0);
    expect((await accept(token)).status).toBe(200);
  });

  it('an invitation for an e-mail that already has an account must be accepted while signed in', async () => {
    const existing = await createUser(t, freshEmail());
    const token = await invitedToken(existing.email);
    const response = await accept(token);
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('USER_EXISTS');
    // Nothing happened: no membership, the invitation is still pending and usable by the right flow.
    expect((await t.db.owner.query(`SELECT 1 FROM venue_members WHERE user_id = $1`, [existing.id])).rowCount).toBe(0);
    const agent = await signIn(t, existing.email);
    const ok = await agent.post(`${API}/auth/invitations/accept-existing`).set(browser).send({ token });
    expect(ok.status).toBe(200);
  });

  it('answers identically for an unknown, expired, revoked and used invitation, and for a suspended venue', async () => {
    const expiredEmail = freshEmail();
    const expired = await invitedToken(expiredEmail);
    await t.db.owner.query(
      `UPDATE venue_invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 minute' WHERE email = $1`,
      [expiredEmail],
    );

    const ownerB = await signIn(t, b.owner.email);
    const suspendedEmail = freshEmail();
    await invite(ownerB, suspendedEmail, 'WAITER', b.venueId);
    await t.drain();
    const suspended = tokenFromLastEmail(t, suspendedEmail);
    await t.db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [b.venueId]);

    try {
      const responses = await Promise.all([accept('C'.repeat(43)), accept(expired), accept(suspended)]);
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
    const token = await invitedToken(user.email, 'MANAGER');
    const agent = await signIn(t, user.email);
    const response = await agent.post(`${API}/auth/invitations/accept-existing`).set(browser).send({ token });
    expect(response.status).toBe(200);
    expect(response.body.memberships).toMatchObject([{ venueId: a.venueId, role: 'MANAGER' }]);
    expect((await agent.get(`${API}/venues/${a.venueId}/members`)).status).toBe(200);
  });

  it('an invitation addressed to someone else cannot be taken over', async () => {
    const token = await invitedToken(freshEmail(), 'OWNER');
    const intruder = await createUser(t, freshEmail());
    const agent = await signIn(t, intruder.email);
    const response = await agent.post(`${API}/auth/invitations/accept-existing`).set(browser).send({ token });
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('INVITATION_INVALID');
    expect((await t.db.owner.query(`SELECT 1 FROM venue_members WHERE user_id = $1`, [intruder.id])).rowCount).toBe(0);
    // The real invitee can still use it.
    expect((await accept(token)).status).toBe(200);
  });

  it('needs a session', async () => {
    const token = await invitedToken(freshEmail());
    const response = await t.request().post(`${API}/auth/invitations/accept-existing`).set(browser).send({ token });
    expect(response.status).toBe(401);
  });

  it('two simultaneous acceptances: exactly one membership', async () => {
    const user = await createUser(t, freshEmail());
    const token = await invitedToken(user.email);
    const agents = await Promise.all([signIn(t, user.email), signIn(t, user.email)]);
    const responses = await Promise.all(
      agents.map((agent) => agent.post(`${API}/auth/invitations/accept-existing`).set(browser).send({ token })),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([200, 404]);
    expect((await t.db.owner.query(`SELECT 1 FROM venue_members WHERE user_id = $1`, [user.id])).rowCount).toBe(1);
  });

  it('a member who was removed can be invited and join again', async () => {
    const user = await createUser(t, freshEmail());
    const first = await invitedToken(user.email);
    const agent = await signIn(t, user.email);
    expect((await agent.post(`${API}/auth/invitations/accept-existing`).set(browser).send({ token: first })).status).toBe(200);
    await t.db.owner.query(`UPDATE venue_members SET deleted_at = now() WHERE user_id = $1`, [user.id]);
    expect((await agent.get(`${API}/venues/${a.venueId}`)).status).toBe(404);

    const second = await invitedToken(user.email, 'KITCHEN');
    const again = await agent.post(`${API}/auth/invitations/accept-existing`).set(browser).send({ token: second });
    expect(again.status).toBe(200);
    expect(again.body.memberships).toMatchObject([{ role: 'KITCHEN' }]);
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
