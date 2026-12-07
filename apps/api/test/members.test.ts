import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  PASSWORD,
  type TestApp,
  type TestUser,
  type VenueWithUsers,
  addMember,
  browser,
  createTestApp,
  createUser,
  createVenue,
  signIn,
} from './support/harness.ts';

let t: TestApp;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({ database: 'members' });
});

afterAll(async () => {
  await t.close();
});

/** Every test gets its own venue: membership tests change roles and would disturb each other. */
async function venue(): Promise<VenueWithUsers> {
  counter += 1;
  return createVenue(t, `V${counter}`);
}

async function member(
  v: VenueWithUsers,
  role: 'OWNER' | 'WAITER',
): Promise<TestUser & { memberId: string }> {
  counter += 1;
  const user = await createUser(t, `extra${counter}@example.test`, `Extra ${counter}`);
  return { ...user, memberId: await addMember(t, v.venueId, user.id, role) };
}

const patch = (
  agent: supertest.Agent,
  v: VenueWithUsers,
  memberId: string,
  body: Record<string, unknown>,
) => agent.patch(`${API}/venues/${v.venueId}/members/${memberId}`).set(browser).send(body);
const remove = (agent: supertest.Agent, v: VenueWithUsers, memberId: string) =>
  agent.delete(`${API}/venues/${v.venueId}/members/${memberId}`).set(browser);

async function stored(
  memberId: string,
): Promise<{ roles: string[]; status: string; deleted: boolean }> {
  const result = await t.db.owner.query<{ roles: string[]; status: string; deleted: boolean }>(
    `SELECT roles::text[] AS roles, status, deleted_at IS NOT NULL AS deleted FROM venue_members WHERE id = $1`,
    [memberId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('member not found');
  return row;
}

/**
 * A-213: two roles, and staff is the platform's. The owner SEES the staff; the
 * platform invites, changes roles, disables and removes. The last owner rule
 * stays.
 */
describe('GET /venues/:venueId/members', () => {
  it('lists members for the owner and the platform', async () => {
    const v = await venue();
    for (const user of [v.owner, v.platform]) {
      const agent = await signIn(t, user.email);
      const response = await agent.get(`${API}/venues/${v.venueId}/members`);
      expect(response.status).toBe(200);
      const rows = response.body as { email: string; roles: string[]; status: string }[];
      expect(rows.map((row) => [row.email, row.roles.join(','), row.status]).sort()).toEqual(
        [
          [v.owner.email, 'OWNER', 'ACTIVE'],
          [v.secondWaiter.email, 'WAITER', 'ACTIVE'],
          [v.waiter.email, 'WAITER', 'ACTIVE'],
        ].sort(),
      );
      expect(JSON.stringify(response.body)).not.toMatch(/password|hash|token/i);
    }
  });

  it('does not list removed members, and hides the list from waiters', async () => {
    const v = await venue();
    await t.db.owner.query(`UPDATE venue_members SET deleted_at = now() WHERE id = $1`, [
      v.secondWaiterMemberId,
    ]);
    const owner = await signIn(t, v.owner.email);
    const rows = (await owner.get(`${API}/venues/${v.venueId}/members`)).body as {
      email: string;
    }[];
    expect(rows.map((row) => row.email)).not.toContain(v.secondWaiter.email);

    const waiter = await signIn(t, v.waiter.email);
    expect((await waiter.get(`${API}/venues/${v.venueId}/members`)).status).toBe(403);
  });
});

describe('PATCH /venues/:venueId/members/:memberId', () => {
  it('the platform changes roles in both directions, audited as the platform', async () => {
    const v = await venue();
    const platform = await signIn(t, v.platform.email);

    const promoted = await patch(platform, v, v.waiterMemberId, { roles: ['OWNER'] });
    expect(promoted.status).toBe(200);
    expect(promoted.body).toEqual({
      id: v.waiterMemberId,
      roles: ['OWNER'],
      status: 'ACTIVE',
    });
    expect((await patch(platform, v, v.waiterMemberId, { roles: ['WAITER'] })).status).toBe(200);
    expect(await stored(v.waiterMemberId)).toMatchObject({ roles: ['WAITER'] });

    const audit = await t.db.owner.query<{ before: unknown; after: unknown; actor_type: string }>(
      `SELECT before, after, actor_type FROM audit_logs
        WHERE action = 'member.role_changed' AND entity_id = $1 ORDER BY id`,
      [v.waiterMemberId],
    );
    expect(audit.rows).toEqual([
      {
        before: { roles: ['WAITER'] },
        after: { roles: ['OWNER'], granted: ['OWNER'], revoked: ['WAITER'] },
        actor_type: 'PLATFORM',
      },
      {
        before: { roles: ['OWNER'] },
        after: { roles: ['WAITER'], granted: ['WAITER'], revoked: ['OWNER'] },
        actor_type: 'PLATFORM',
      },
    ]);
  });

  it('MANAGER and KITCHEN no longer exist: a role change to them is 422', async () => {
    const v = await venue();
    const platform = await signIn(t, v.platform.email);
    for (const role of ['MANAGER', 'KITCHEN']) {
      expect((await patch(platform, v, v.waiterMemberId, { roles: [role] })).status, role).toBe(
        422,
      );
    }
    expect(await stored(v.waiterMemberId)).toMatchObject({ roles: ['WAITER'] });
  });

  it("a role change takes effect on the member's very next request", async () => {
    const v = await venue();
    const platform = await signIn(t, v.platform.email);
    const waiter = await signIn(t, v.waiter.email);
    expect((await waiter.get(`${API}/venues/${v.venueId}/members`)).status).toBe(403);
    await patch(platform, v, v.waiterMemberId, { roles: ['OWNER'] });
    expect((await waiter.get(`${API}/venues/${v.venueId}/members`)).status).toBe(200);
    await patch(platform, v, v.waiterMemberId, { roles: ['WAITER'] });
    expect((await waiter.get(`${API}/venues/${v.venueId}/members`)).status).toBe(403);
  });

  it('the owner manages no staff (A-213): no role change, no disabling, no removal', async () => {
    const v = await venue();
    const owner = await signIn(t, v.owner.email);
    for (const body of [{ roles: ['OWNER'] }, { roles: ['WAITER'] }]) {
      const response = await patch(owner, v, v.waiterMemberId, body);
      expect(response.status, JSON.stringify(body)).toBe(403);
      expect(response.body.error.code).toBe('FORBIDDEN');
    }
    expect((await patch(owner, v, v.waiterMemberId, { status: 'DISABLED' })).status).toBe(403);
    expect((await remove(owner, v, v.waiterMemberId)).status).toBe(403);
    expect(await stored(v.waiterMemberId)).toEqual({
      roles: ['WAITER'],
      status: 'ACTIVE',
      deleted: false,
    });
  });

  it('the platform disables and re-enables a waiter; a disabled member loses access at once', async () => {
    const v = await venue();
    const platform = await signIn(t, v.platform.email);
    const waiter = await signIn(t, v.waiter.email);
    expect((await waiter.get(`${API}/venues/${v.venueId}`)).status).toBe(200);

    const disabled = await patch(platform, v, v.waiterMemberId, { status: 'DISABLED' });
    expect(disabled.status).toBe(200);
    // Indistinguishable from a venue that does not exist.
    expect((await waiter.get(`${API}/venues/${v.venueId}`)).status).toBe(404);
    expect((await waiter.get(`${API}/auth/me`)).body.memberships).toEqual([]);

    expect((await patch(platform, v, v.waiterMemberId, { status: 'ACTIVE' })).status).toBe(200);
    expect((await waiter.get(`${API}/venues/${v.venueId}`)).status).toBe(200);

    const audit = await t.db.owner.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at, id`,
      [v.waiterMemberId],
    );
    expect(audit.rows.map((row) => row.action)).toEqual(['member.disabled', 'member.enabled']);
  });

  it('waiters cannot change anyone, themselves included', async () => {
    const v = await venue();
    for (const user of [v.waiter, v.secondWaiter]) {
      const agent = await signIn(t, user.email);
      expect((await patch(agent, v, v.secondWaiterMemberId, { status: 'DISABLED' })).status).toBe(
        403,
      );
      expect((await remove(agent, v, v.waiterMemberId)).status).toBe(403);
    }
  });

  it('the last owner cannot be demoted, disabled or removed (LAST_OWNER)', async () => {
    const v = await venue();
    const platform = await signIn(t, v.platform.email);
    for (const attempt of [
      () => patch(platform, v, v.ownerMemberId, { roles: ['WAITER'] }),
      () => patch(platform, v, v.ownerMemberId, { status: 'DISABLED' }),
      () => remove(platform, v, v.ownerMemberId),
    ]) {
      const response = await attempt();
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('LAST_OWNER');
    }
    expect(await stored(v.ownerMemberId)).toEqual({
      roles: ['OWNER'],
      status: 'ACTIVE',
      deleted: false,
    });
  });

  it('with two owners one may be demoted; the remaining one is then the last', async () => {
    const v = await venue();
    const second = await member(v, 'OWNER');
    const platform = await signIn(t, v.platform.email);
    expect((await patch(platform, v, second.memberId, { roles: ['WAITER'] })).status).toBe(200);
    expect((await patch(platform, v, v.ownerMemberId, { roles: ['WAITER'] })).body.error.code).toBe(
      'LAST_OWNER',
    );
  });

  it('a disabled owner does not count as an owner', async () => {
    const v = await venue();
    const second = await member(v, 'OWNER');
    await t.db.owner.query(`UPDATE venue_members SET status = 'DISABLED' WHERE id = $1`, [
      second.memberId,
    ]);
    const platform = await signIn(t, v.platform.email);
    // The only ACTIVE owner: refused even though another (disabled) owner row exists.
    expect((await remove(platform, v, v.ownerMemberId)).body.error.code).toBe('LAST_OWNER');
  });

  it('both owners demoted at the same time: the venue keeps an owner', async () => {
    for (let round = 0; round < 5; round += 1) {
      const v = await venue();
      const second = await member(v, 'OWNER');
      const platform = await signIn(t, v.platform.email);
      const otherPlatform = await signIn(t, v.platform.email);

      const responses = await Promise.all([
        patch(platform, v, second.memberId, { roles: ['WAITER'] }),
        patch(otherPlatform, v, v.ownerMemberId, { roles: ['WAITER'] }),
      ]);
      const statuses = responses.map((response) => response.status).sort();
      expect(statuses).toEqual([200, 409]);

      const owners = await t.db.owner.query<{ n: string }>(
        `SELECT count(*) AS n FROM venue_members WHERE venue_id = $1 AND 'OWNER' = ANY (roles) AND status = 'ACTIVE' AND deleted_at IS NULL`,
        [v.venueId],
      );
      expect(owners.rows[0]?.n).toBe('1');
    }
  });

  it('an owner demoted mid-flight cannot use the old role for one more read of the staff', async () => {
    const v = await venue();
    const second = await member(v, 'OWNER');
    const agent = await signIn(t, second.email);
    expect((await agent.get(`${API}/venues/${v.venueId}/members`)).status).toBe(200);
    await t.db.owner.query(`UPDATE venue_members SET roles = '{WAITER}' WHERE id = $1`, [
      second.memberId,
    ]);
    expect((await agent.get(`${API}/venues/${v.venueId}/members`)).status).toBe(403);
  });

  it('unknown, malformed and foreign member ids are all "not found"', async () => {
    const v = await venue();
    const other = await venue();
    const platform = await signIn(t, v.platform.email);
    for (const id of ['0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07', 'not-a-uuid', other.waiterMemberId]) {
      expect((await patch(platform, v, id, { status: 'DISABLED' })).status, id).toBe(404);
      expect((await remove(platform, v, id)).status, id).toBe(404);
    }
    expect(await stored(other.waiterMemberId)).toMatchObject({ status: 'ACTIVE', deleted: false });
  });

  it.each([
    {},
    { roles: ['GUEST'] },
    { status: 'DELETED' },
    { roles: ['WAITER'], userId: 'x' },
    { venueId: 'x', status: 'ACTIVE' },
  ])('rejects body %j', async (body) => {
    const v = await venue();
    const platform = await signIn(t, v.platform.email);
    expect((await patch(platform, v, v.waiterMemberId, body)).status).toBe(422);
  });

  it('a no-op change writes no audit row', async () => {
    const v = await venue();
    const platform = await signIn(t, v.platform.email);
    expect(
      (await patch(platform, v, v.waiterMemberId, { roles: ['WAITER'], status: 'ACTIVE' })).status,
    ).toBe(200);
    const audit = await t.db.owner.query(`SELECT 1 FROM audit_logs WHERE entity_id = $1`, [
      v.waiterMemberId,
    ]);
    expect(audit.rowCount).toBe(0);
  });
});

describe('DELETE /venues/:venueId/members/:memberId', () => {
  it('soft-deletes: access ends at once, the row stays, the change is audited', async () => {
    const v = await venue();
    const platform = await signIn(t, v.platform.email);
    const waiter = await signIn(t, v.waiter.email);

    expect((await remove(platform, v, v.waiterMemberId)).status).toBe(204);
    expect(await stored(v.waiterMemberId)).toEqual({
      roles: ['WAITER'],
      status: 'ACTIVE',
      deleted: true,
    });
    expect((await waiter.get(`${API}/venues/${v.venueId}`)).status).toBe(404);
    expect((await remove(platform, v, v.waiterMemberId)).status).toBe(404); // already gone

    const audit = await t.db.owner.query<{
      action: string;
      before: unknown;
      actor_user_id: string;
      actor_type: string;
    }>(`SELECT action, before, actor_user_id, actor_type FROM audit_logs WHERE entity_id = $1`, [
      v.waiterMemberId,
    ]);
    expect(audit.rows).toEqual([
      {
        action: 'member.removed',
        before: { roles: ['WAITER'], status: 'ACTIVE' },
        actor_user_id: v.platform.id,
        actor_type: 'PLATFORM',
      },
    ]);
    // The user account itself is untouched: they can still sign in (and belong to other venues).
    expect((await signIn(t, v.waiter.email)).get).toBeDefined();
  });
});

/**
 * A-213 B16: one person, several roles. Permissions are the union of the
 * roles'; giving and taking away roles is the platform's alone; the last owner
 * stays protected whatever else they hold.
 */
describe('several roles per member (A-213 B16)', () => {
  const roles = async (memberId: string) =>
    (
      await t.db.owner.query<{ roles: string[] }>(
        `SELECT roles::text[] AS roles FROM venue_members WHERE id = $1`,
        [memberId],
      )
    ).rows[0];

  it('the platform makes the owner a waiter too: the owner gets the union, and loses it again', async () => {
    const v = await venue();
    const platform = await signIn(t, v.platform.email);
    const both = await patch(platform, v, v.ownerMemberId, { roles: ['WAITER', 'OWNER'] });
    expect(both.status).toBe(200);
    // Stored once each, in catalogue order; `role` stays the primary one.
    expect(both.body).toEqual({
      id: v.ownerMemberId,
      roles: ['OWNER', 'WAITER'],
      status: 'ACTIVE',
    });
    expect(await roles(v.ownerMemberId)).toEqual({ roles: ['OWNER', 'WAITER'] });

    const owner = await signIn(t, v.owner.email);
    const me = (await owner.get(`${API}/auth/me`)).body as {
      memberships: { roles: string[]; permissions: string[] }[];
    };
    expect(me.memberships[0]?.roles).toEqual(['OWNER', 'WAITER']);
    // The union: never more than the two roles give (the platform's setup stays out).
    expect(me.memberships[0]?.permissions).not.toContain('menu.write');
    expect(me.memberships[0]?.permissions).toContain('order.transition');
    expect(me.memberships[0]?.permissions).toContain('analytics.read');

    const list = (await owner.get(`${API}/venues/${v.venueId}/members`)).body as {
      id: string;
      roles: string[];
    }[];
    expect(list.find((row) => row.id === v.ownerMemberId)?.roles).toEqual(['OWNER', 'WAITER']);

    const back = await patch(platform, v, v.ownerMemberId, { roles: ['OWNER'] });
    expect(back.status).toBe(200);
    expect(await roles(v.ownerMemberId)).toEqual({ roles: ['OWNER'] });

    const audit = await t.db.owner.query<{ before: unknown; after: unknown; actor_type: string }>(
      `SELECT before, after, actor_type FROM audit_logs
        WHERE action = 'member.role_changed' AND entity_id = $1 ORDER BY id`,
      [v.ownerMemberId],
    );
    expect(audit.rows).toEqual([
      {
        before: { roles: ['OWNER'] },
        after: { roles: ['OWNER', 'WAITER'], granted: ['WAITER'], revoked: [] },
        actor_type: 'PLATFORM',
      },
      {
        before: { roles: ['OWNER', 'WAITER'] },
        after: { roles: ['OWNER'], granted: [], revoked: ['WAITER'] },
        actor_type: 'PLATFORM',
      },
    ]);
  });

  it('only the platform gives or takes away roles: the owner and a waiter are refused', async () => {
    const v = await venue();
    const owner = await signIn(t, v.owner.email);
    const waiter = await signIn(t, v.waiter.email);
    expect((await patch(owner, v, v.waiterMemberId, { roles: ['OWNER', 'WAITER'] })).status).toBe(
      403,
    );
    expect((await patch(waiter, v, v.ownerMemberId, { roles: ['OWNER'] })).status).toBe(403);
    // Nor on themselves.
    expect((await patch(owner, v, v.ownerMemberId, { roles: ['OWNER', 'WAITER'] })).status).toBe(
      403,
    );
    expect(await roles(v.waiterMemberId)).toEqual({ roles: ['WAITER'] });
    expect(await roles(v.ownerMemberId)).toEqual({ roles: ['OWNER'] });
  });

  it('the last owner keeps OWNER whatever else they hold; a second owner lets it go', async () => {
    const v = await venue();
    const platform = await signIn(t, v.platform.email);
    expect((await patch(platform, v, v.ownerMemberId, { roles: ['OWNER', 'WAITER'] })).status).toBe(
      200,
    );
    // Taking OWNER away from the only owner, even leaving WAITER: refused.
    const refused = await patch(platform, v, v.ownerMemberId, { roles: ['WAITER'] });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('LAST_OWNER');
    // Taking WAITER away is fine: they stay the owner.
    expect((await patch(platform, v, v.ownerMemberId, { roles: ['OWNER'] })).status).toBe(200);

    // With a second owner (who also waits tables), the first may stop owning.
    const second = await member(v, 'OWNER');
    await t.db.owner.query(
      `UPDATE venue_members SET roles = '{OWNER,WAITER}'::member_role[] WHERE id = $1`,
      [second.memberId],
    );
    expect((await patch(platform, v, v.ownerMemberId, { roles: ['WAITER'] })).status).toBe(200);
    expect(await roles(v.ownerMemberId)).toEqual({ roles: ['WAITER'] });
    expect((await patch(platform, v, second.memberId, { roles: ['WAITER'] })).body.error.code).toBe(
      'LAST_OWNER',
    );
  });

  it('refuses no role, a role twice, an unknown role, and roles with role together', async () => {
    const v = await venue();
    const platform = await signIn(t, v.platform.email);
    for (const body of [
      { roles: [] },
      { roles: ['WAITER', 'WAITER'] },
      { roles: ['MANAGER'] },
      { roles: ['WAITER'], role: 'WAITER' },
    ]) {
      expect((await patch(platform, v, v.waiterMemberId, body)).status).toBe(422);
    }
    expect(await roles(v.waiterMemberId)).toEqual({ roles: ['WAITER'] });
  });

  it('an invitation carries several roles; the person accepts them all', async () => {
    const v = await venue();
    const platform = await signIn(t, v.platform.email);
    const email = `both-${String(Date.now())}@example.test`;
    const invited = await platform
      .post(`${API}/venues/${v.venueId}/invitations`)
      .set(browser)
      .send({ email, roles: ['WAITER', 'OWNER'] });
    expect(invited.status).toBe(201);
    expect(invited.body).toMatchObject({ roles: ['OWNER', 'WAITER'] });
    const token = new URL(invited.body.setupLink.url as string).hash.replace('#token=', '');
    const preview = await t.request().post(`${API}/auth/invitations/preview`).set(browser).send({
      token,
    });
    expect(preview.body).toMatchObject({ roles: ['OWNER', 'WAITER'] });
    const accepted = await t
      .request()
      .post(`${API}/auth/invitations/accept`)
      .set(browser)
      .send({ token, name: 'Oboje', password: PASSWORD });
    expect(accepted.status).toBe(200);
    expect(accepted.body.memberships).toMatchObject([
      { venueId: v.venueId, roles: ['OWNER', 'WAITER'] },
    ]);
  });

  it('the database stores a role once, in catalogue order, and refuses an empty set; `role` is gone', async () => {
    const v = await venue();
    // The contract step dropped the single `role` from members and invitations.
    const columns = await t.db.owner.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'role'
          AND table_name IN ('venue_members', 'venue_invitations')`,
    );
    expect(columns.rows).toEqual([]);
    await t.db.owner.query(`UPDATE venue_members SET roles = '{OWNER}' WHERE id = $1`, [
      v.waiterMemberId,
    ]);
    expect(await roles(v.waiterMemberId)).toEqual({ roles: ['OWNER'] });
    await t.db.owner.query(
      `UPDATE venue_members SET roles = '{WAITER,OWNER}'::member_role[] WHERE id = $1`,
      [v.waiterMemberId],
    );
    expect(await roles(v.waiterMemberId)).toEqual({ roles: ['OWNER', 'WAITER'] });
    // A role twice is stored once; no role at all is refused.
    await t.db.owner.query(
      `UPDATE venue_members SET roles = '{WAITER,WAITER}'::member_role[] WHERE id = $1`,
      [v.waiterMemberId],
    );
    expect(await roles(v.waiterMemberId)).toEqual({ roles: ['WAITER'] });
    await expect(
      t.db.owner.query(`UPDATE venue_members SET roles = '{}'::member_role[] WHERE id = $1`, [
        v.waiterMemberId,
      ]),
    ).rejects.toThrow(/venue_members_roles_valid/);
  });
});
