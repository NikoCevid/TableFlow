import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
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
  role: 'OWNER' | 'MANAGER' | 'WAITER' | 'KITCHEN',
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
): Promise<{ role: string; status: string; deleted: boolean }> {
  const result = await t.db.owner.query<{ role: string; status: string; deleted: boolean }>(
    `SELECT role, status, deleted_at IS NOT NULL AS deleted FROM venue_members WHERE id = $1`,
    [memberId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('member not found');
  return row;
}

describe('GET /venues/:venueId/members', () => {
  it('lists members for owner and manager', async () => {
    const v = await venue();
    for (const user of [v.owner, v.manager]) {
      const agent = await signIn(t, user.email);
      const response = await agent.get(`${API}/venues/${v.venueId}/members`);
      expect(response.status).toBe(200);
      const rows = response.body as { email: string; role: string; status: string }[];
      expect(rows.map((row) => [row.email, row.role, row.status]).sort()).toEqual(
        [
          [v.owner.email, 'OWNER', 'ACTIVE'],
          [v.manager.email, 'MANAGER', 'ACTIVE'],
          [v.waiter.email, 'WAITER', 'ACTIVE'],
          [v.kitchen.email, 'KITCHEN', 'ACTIVE'],
        ].sort(),
      );
      expect(JSON.stringify(response.body)).not.toMatch(/password|hash|token/i);
    }
  });

  it('does not list removed members, and hides the list from waiters and kitchen staff', async () => {
    const v = await venue();
    await t.db.owner.query(`UPDATE venue_members SET deleted_at = now() WHERE id = $1`, [
      v.kitchenMemberId,
    ]);
    const owner = await signIn(t, v.owner.email);
    const rows = (await owner.get(`${API}/venues/${v.venueId}/members`)).body as {
      email: string;
    }[];
    expect(rows.map((row) => row.email)).not.toContain(v.kitchen.email);

    const waiter = await signIn(t, v.waiter.email);
    expect((await waiter.get(`${API}/venues/${v.venueId}/members`)).status).toBe(403);
  });
});

describe('PATCH /venues/:venueId/members/:memberId', () => {
  it('an owner changes roles in every direction', async () => {
    const v = await venue();
    const owner = await signIn(t, v.owner.email);

    const promoted = await patch(owner, v, v.waiterMemberId, { role: 'MANAGER' });
    expect(promoted.status).toBe(200);
    expect(promoted.body).toEqual({ id: v.waiterMemberId, role: 'MANAGER', status: 'ACTIVE' });

    expect((await patch(owner, v, v.managerMemberId, { role: 'KITCHEN' })).status).toBe(200);
    expect((await patch(owner, v, v.kitchenMemberId, { role: 'OWNER' })).status).toBe(200);
    expect(await stored(v.kitchenMemberId)).toMatchObject({ role: 'OWNER' });

    const audit = await t.db.owner.query<{ before: unknown; after: unknown }>(
      `SELECT before, after FROM audit_logs WHERE action = 'member.role_changed' AND entity_id = $1`,
      [v.waiterMemberId],
    );
    expect(audit.rows).toEqual([{ before: { role: 'WAITER' }, after: { role: 'MANAGER' } }]);
  });

  it("a role change takes effect on the member's very next request", async () => {
    const v = await venue();
    const owner = await signIn(t, v.owner.email);
    const waiter = await signIn(t, v.waiter.email);
    expect((await waiter.get(`${API}/venues/${v.venueId}/members`)).status).toBe(403);
    await patch(owner, v, v.waiterMemberId, { role: 'MANAGER' });
    expect((await waiter.get(`${API}/venues/${v.venueId}/members`)).status).toBe(200);
    await patch(owner, v, v.waiterMemberId, { role: 'WAITER' });
    expect((await waiter.get(`${API}/venues/${v.venueId}/members`)).status).toBe(403);
  });

  it('privilege escalation: a manager cannot change any role, not even of a waiter', async () => {
    const v = await venue();
    const manager = await signIn(t, v.manager.email);
    for (const role of ['MANAGER', 'OWNER', 'KITCHEN']) {
      const response = await patch(manager, v, v.waiterMemberId, { role });
      expect(response.status, role).toBe(403);
      expect(response.body.error.details).toEqual({ required_permission: 'member.change_role' });
    }
    expect(await stored(v.waiterMemberId)).toMatchObject({ role: 'WAITER' });
  });

  it('privilege escalation: a manager cannot touch an owner or another manager at all', async () => {
    const v = await venue();
    const otherManager = await member(v, 'MANAGER');
    const manager = await signIn(t, v.manager.email);
    for (const targetId of [v.ownerMemberId, otherManager.memberId]) {
      for (const body of [{ status: 'DISABLED' }, { role: 'WAITER' }]) {
        const response = await patch(manager, v, targetId, body);
        expect(response.status).toBe(403);
      }
      expect((await remove(manager, v, targetId)).status).toBe(403);
    }
    expect(await stored(v.ownerMemberId)).toEqual({
      role: 'OWNER',
      status: 'ACTIVE',
      deleted: false,
    });
    expect(await stored(otherManager.memberId)).toEqual({
      role: 'MANAGER',
      status: 'ACTIVE',
      deleted: false,
    });
  });

  it('a manager disables and re-enables a waiter; a disabled member loses access at once', async () => {
    const v = await venue();
    const manager = await signIn(t, v.manager.email);
    const waiter = await signIn(t, v.waiter.email);
    expect((await waiter.get(`${API}/venues/${v.venueId}`)).status).toBe(200);

    const disabled = await patch(manager, v, v.waiterMemberId, { status: 'DISABLED' });
    expect(disabled.status).toBe(200);
    // Indistinguishable from a venue that does not exist.
    expect((await waiter.get(`${API}/venues/${v.venueId}`)).status).toBe(404);
    expect((await waiter.get(`${API}/auth/me`)).body.memberships).toEqual([]);

    expect((await patch(manager, v, v.waiterMemberId, { status: 'ACTIVE' })).status).toBe(200);
    expect((await waiter.get(`${API}/venues/${v.venueId}`)).status).toBe(200);

    const audit = await t.db.owner.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at, id`,
      [v.waiterMemberId],
    );
    expect(audit.rows.map((row) => row.action)).toEqual(['member.disabled', 'member.enabled']);
  });

  it('waiters and kitchen staff cannot change anyone', async () => {
    const v = await venue();
    for (const user of [v.waiter, v.kitchen]) {
      const agent = await signIn(t, user.email);
      expect((await patch(agent, v, v.kitchenMemberId, { status: 'DISABLED' })).status).toBe(403);
      expect((await remove(agent, v, v.waiterMemberId)).status).toBe(403);
    }
  });

  it('nobody changes their own role or status, or removes themselves', async () => {
    const v = await venue();
    await member(v, 'OWNER'); // a second owner, so this is about "self", not "last owner"
    const owner = await signIn(t, v.owner.email);
    const manager = await signIn(t, v.manager.email);

    for (const [agent, memberId] of [
      [owner, v.ownerMemberId],
      [manager, v.managerMemberId],
    ] as const) {
      for (const body of [{ status: 'DISABLED' }, { role: 'WAITER' }, { role: 'OWNER' }]) {
        const response = await patch(agent, v, memberId, body);
        expect(response.status, JSON.stringify(body)).toBe(403);
      }
      expect((await remove(agent, v, memberId)).status).toBe(403);
    }
    const self = await patch(owner, v, v.ownerMemberId, { status: 'DISABLED' });
    expect(self.body.error.details).toEqual({ reason: 'cannot_change_own_membership' });
  });

  it('the last owner cannot be demoted, disabled or removed (LAST_OWNER)', async () => {
    const v = await venue();
    const owner = await signIn(t, v.owner.email);
    for (const attempt of [
      () => patch(owner, v, v.ownerMemberId, { role: 'MANAGER' }),
      () => patch(owner, v, v.ownerMemberId, { status: 'DISABLED' }),
      () => remove(owner, v, v.ownerMemberId),
    ]) {
      const response = await attempt();
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('LAST_OWNER');
    }
    expect(await stored(v.ownerMemberId)).toEqual({
      role: 'OWNER',
      status: 'ACTIVE',
      deleted: false,
    });
  });

  it('with two owners one can remove the other; the remaining one is then the last', async () => {
    const v = await venue();
    const second = await member(v, 'OWNER');
    const owner = await signIn(t, v.owner.email);
    expect((await patch(owner, v, second.memberId, { role: 'MANAGER' })).status).toBe(200);
    expect((await patch(owner, v, v.ownerMemberId, { role: 'MANAGER' })).body.error.code).toBe(
      'LAST_OWNER',
    );
  });

  it('a disabled owner does not count as an owner', async () => {
    const v = await venue();
    const second = await member(v, 'OWNER');
    await t.db.owner.query(`UPDATE venue_members SET status = 'DISABLED' WHERE id = $1`, [
      second.memberId,
    ]);
    const owner = await signIn(t, v.owner.email);
    // The only ACTIVE owner tries to leave: refused even though another (disabled) owner row exists.
    expect((await remove(owner, v, v.ownerMemberId)).body.error.code).toBe('LAST_OWNER');
  });

  it('two owners demoting each other at the same time: the venue keeps an owner', async () => {
    for (let round = 0; round < 5; round += 1) {
      const v = await venue();
      const second = await member(v, 'OWNER');
      const first = await signIn(t, v.owner.email);
      const other = await signIn(t, second.email);

      const responses = await Promise.all([
        patch(first, v, second.memberId, { role: 'WAITER' }),
        patch(other, v, v.ownerMemberId, { role: 'WAITER' }),
      ]);
      const statuses = responses.map((response) => response.status).sort();
      expect(statuses[0]).toBe(200);
      expect([403, 409]).toContain(statuses[1]); // the loser acted with a role it no longer holds

      const owners = await t.db.owner.query<{ n: string }>(
        `SELECT count(*) AS n FROM venue_members WHERE venue_id = $1 AND role = 'OWNER' AND status = 'ACTIVE' AND deleted_at IS NULL`,
        [v.venueId],
      );
      expect(owners.rows[0]?.n).toBe('1');
    }
  });

  it('a manager demoted mid-flight cannot use the old role for one more change', async () => {
    const v = await venue();
    const manager = await signIn(t, v.manager.email);
    expect((await manager.get(`${API}/venues/${v.venueId}/members`)).status).toBe(200);
    await t.db.owner.query(`UPDATE venue_members SET role = 'WAITER' WHERE id = $1`, [
      v.managerMemberId,
    ]);
    const response = await patch(manager, v, v.kitchenMemberId, { status: 'DISABLED' });
    expect(response.status).toBe(403);
    expect(await stored(v.kitchenMemberId)).toMatchObject({ status: 'ACTIVE' });
  });

  it('unknown, malformed and foreign member ids are all "not found"', async () => {
    const v = await venue();
    const other = await venue();
    const owner = await signIn(t, v.owner.email);
    for (const id of ['0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07', 'not-a-uuid', other.waiterMemberId]) {
      expect((await patch(owner, v, id, { status: 'DISABLED' })).status, id).toBe(404);
      expect((await remove(owner, v, id)).status, id).toBe(404);
    }
    expect(await stored(other.waiterMemberId)).toMatchObject({ status: 'ACTIVE', deleted: false });
  });

  it.each([
    {},
    { role: 'GUEST' },
    { status: 'DELETED' },
    { role: 'WAITER', userId: 'x' },
    { venueId: 'x', status: 'ACTIVE' },
  ])('rejects body %j', async (body) => {
    const v = await venue();
    const owner = await signIn(t, v.owner.email);
    expect((await patch(owner, v, v.waiterMemberId, body)).status).toBe(422);
  });

  it('a no-op change writes no audit row', async () => {
    const v = await venue();
    const owner = await signIn(t, v.owner.email);
    expect(
      (await patch(owner, v, v.waiterMemberId, { role: 'WAITER', status: 'ACTIVE' })).status,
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
    const manager = await signIn(t, v.manager.email);
    const waiter = await signIn(t, v.waiter.email);

    expect((await remove(manager, v, v.waiterMemberId)).status).toBe(204);
    expect(await stored(v.waiterMemberId)).toEqual({
      role: 'WAITER',
      status: 'ACTIVE',
      deleted: true,
    });
    expect((await waiter.get(`${API}/venues/${v.venueId}`)).status).toBe(404);
    expect((await remove(manager, v, v.waiterMemberId)).status).toBe(404); // already gone

    const audit = await t.db.owner.query<{
      action: string;
      before: unknown;
      actor_user_id: string;
    }>(`SELECT action, before, actor_user_id FROM audit_logs WHERE entity_id = $1`, [
      v.waiterMemberId,
    ]);
    expect(audit.rows).toEqual([
      {
        action: 'member.removed',
        before: { role: 'WAITER', status: 'ACTIVE' },
        actor_user_id: v.manager.id,
      },
    ]);
    // The user account itself is untouched: they can still sign in (and belong to other venues).
    expect((await signIn(t, v.waiter.email)).get).toBeDefined();
  });
});
