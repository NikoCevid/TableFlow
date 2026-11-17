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
 * A-194 (decision 4): a platform administrator never becomes a member of a
 * venue, by any path that makes a member: an invitation from the venue's owner,
 * the platform's own staff link (A-189), the first owner's invitation of
 * "Dodaj kafić" (A-190), accepting as a new account, accepting as the
 * signed-in existing account, and "Nova prijava".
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
    await t.db.owner.query<{ role: string; status: string }>(
      'SELECT role, status FROM venue_members WHERE user_id = $1 AND venue_id = $2',
      [adminId, venueId],
    )
  ).rows;

/** Accepts as a "new" account with the same e-mail, then as the signed-in account. */
async function tryToAccept(token: string): Promise<void> {
  await t
    .request()
    .post(`${API}/auth/invitations/accept`)
    .set(browser)
    .send({ token, name: 'Platforma', password: PASSWORD });
  await admin.post(`${API}/auth/invitations/accept-existing`).set(browser).send({ token });
}

describe('a platform administrator never becomes a member of a venue', () => {
  it("through the owner's invitation", async () => {
    counter += 1;
    const v = await createVenue(t, `Clan${String(counter)}`);
    const owner = await signIn(t, v.owner.email);
    const invited = await owner
      .post(`${API}/venues/${v.venueId}/invitations`)
      .set(browser)
      .send({ email: ADMIN_EMAIL, role: 'MANAGER', sendEmail: true });
    if (invited.status === 201) {
      await t.drain();
      const mail = t.emails.lastTo(ADMIN_EMAIL);
      const token = /#token=([A-Za-z0-9_-]{43})/.exec(mail?.text ?? '')?.[1] ?? '';
      expect(token, 'the invitation mail carries a token').not.toBe('');
      await tryToAccept(token);
    }
    expect(await membershipsIn(v.venueId)).toEqual([]);
  });

  it("through the platform's staff link (A-189)", async () => {
    counter += 1;
    const v = await createVenue(t, `Clan${String(counter)}`);
    const invited = await admin
      .post(`${API}/venues/${v.venueId}/invitations`)
      .set(browser)
      .send({ email: ADMIN_EMAIL, role: 'WAITER' });
    if (invited.status === 201) await tryToAccept(tokenOf(invited.body.setupLink.url as string));
    expect(await membershipsIn(v.venueId)).toEqual([]);
  });

  it('as the first owner of "Dodaj kafić" (A-190)', async () => {
    counter += 1;
    const created = await admin
      .post(`${API}/platform/venues`)
      .set(browser)
      .send({ name: `Vlastiti ${String(counter)}`, ownerEmail: ADMIN_EMAIL });
    if (created.status === 201) await tryToAccept(tokenOf(created.body.setupLink.url as string));
    expect(await membershipsIn(created.body.id as string)).toEqual([]);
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
