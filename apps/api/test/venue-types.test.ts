import { VENUE_PROFILES, flowTransitionsForRole, uuidv7 } from '@tableflow/shared';
import { ORDER_STATUSES, ROLES } from '@tableflow/types';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTestApp,
  createUser,
  createVenue,
  signIn,
} from './support/harness.ts';

/**
 * A-205 phase 1: a venue's type and features. The platform picks the type
 * when it adds a venue (the profile is applied once) and may turn features on
 * or off; nobody of the venue can. In phase 1 every feature is planned: a
 * restaurant behaves exactly like a café.
 */

let t: TestApp;
let admin: supertest.Agent;
let adminId: string;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({ database: 'venue_types' });
  const user = await createUser(t, 'platform@example.test', 'Platform', { platformAdmin: true });
  adminId = user.id;
  admin = await signIn(t, user.email);
});

afterAll(async () => {
  await t.close();
});

async function venue(): Promise<VenueWithUsers & { url: string }> {
  counter += 1;
  const created = await createVenue(t, `Types${String(counter)}`);
  return { ...created, url: `${API}/venues/${created.venueId}` };
}

/** Adds a venue through the wizard's route, as the platform. */
async function addVenue(venueType?: 'CAFE_BAR' | 'RESTAURANT') {
  counter += 1;
  const id = uuidv7();
  const response = await admin
    .post(`${API}/platform/venues`)
    .set(browser)
    .send({
      id,
      name: `Lokal ${String(counter)}`,
      ownerEmail: `owner-new-${String(counter)}@example.test`,
      ...(venueType === undefined ? {} : { venueType }),
    });
  expect(response.status).toBe(201);
  return { id, url: `${API}/venues/${id}`, body: response.body as { id: string } };
}

const read = async (url: string) => {
  const response = await admin.get(url);
  expect(response.status).toBe(200);
  return response;
};

const setFeature = async (url: string, feature: string, enabled: boolean, version?: number) => {
  const current = version ?? (await read(url)).body.version;
  return admin
    .put(`${url}/features/${feature}`)
    .set(browser)
    .set('If-Match', `"${String(current)}"`)
    .send({ enabled });
};

const setType = async (url: string, venueType: string, applyProfile?: boolean) => {
  const current = (await read(url)).body.version;
  return admin
    .put(`${url}/type`)
    .set(browser)
    .set('If-Match', `"${String(current)}"`)
    .send({ venueType, ...(applyProfile === undefined ? {} : { applyProfile }) });
};

const auditOf = async (venueId: string, action: string) =>
  (
    await t.db.owner.query<{
      actor_type: string;
      actor_user_id: string;
      before: unknown;
      after: unknown;
    }>(
      `SELECT actor_type, actor_user_id, before, after FROM audit_logs
        WHERE venue_id = $1 AND action = $2 ORDER BY created_at, id`,
      [venueId, action],
    )
  ).rows;

/** An order of the venue that is in play (waiting), straight in the database. */
async function waitingOrder(v: VenueWithUsers): Promise<string> {
  const id = uuidv7();
  const client = await t.db.owner.connect();
  try {
    // One transaction: the order's total is checked against its lines at commit.
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number, currency, total_gross)
       VALUES ($1, $2, $3, $4, CURRENT_DATE, next_order_number($2, CURRENT_DATE), 'EUR', 250)`,
      [id, v.venueId, v.tableId, v.guestSessionId],
    );
    await client.query(
      `INSERT INTO order_items (id, venue_id, order_id, product_id, product_name_snapshot,
                                unit_price_gross, quantity, line_total_gross)
       VALUES ($1, $2, $3, $4, 'Espresso', 250, 1, 250)`,
      [uuidv7(), v.venueId, id, v.productId],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return id;
}

describe('adding a venue applies its type once', () => {
  it("without a type, a café: no feature, today's defaults (exactly the venue before A-205)", async () => {
    const added = await addVenue();
    const venue = (await read(added.url)).body;
    expect(venue).toMatchObject({
      venueType: 'CAFE_BAR',
      features: [],
      ...VENUE_PROFILES.CAFE_BAR.defaults,
    });
    const created = await auditOf(added.id, 'venue.created');
    expect(created[0]?.after).toMatchObject({ venue_type: 'CAFE_BAR', features: [] });
  });

  it('a restaurant: its four (planned) features and its defaults', async () => {
    const added = await addVenue('RESTAURANT');
    const venue = (await read(added.url)).body;
    expect(venue).toMatchObject({
      venueType: 'RESTAURANT',
      features: ['kitchen_flow', 'stations', 'allergens', 'time_availability'],
      ...VENUE_PROFILES.RESTAURANT.defaults,
    });
  });

  it('sending the same venue again (A-190) makes nothing twice', async () => {
    counter += 1;
    const body = {
      id: uuidv7(),
      name: `Ponovo ${String(counter)}`,
      ownerEmail: `again-${String(counter)}@example.test`,
      venueType: 'RESTAURANT',
    };
    expect((await admin.post(`${API}/platform/venues`).set(browser).send(body)).status).toBe(201);
    expect((await admin.post(`${API}/platform/venues`).set(browser).send(body)).status).toBe(201);
    const rows = await t.db.owner.query('SELECT 1 FROM venue_features WHERE venue_id = $1', [
      body.id,
    ]);
    expect(rows.rowCount).toBe(4);
    expect(await auditOf(body.id, 'venue.created')).toHaveLength(1);
  });

  it('a type outside the list is refused', async () => {
    const response = await admin
      .post(`${API}/platform/venues`)
      .set(browser)
      .send({ name: 'Pizzeria', ownerEmail: 'pizza@example.test', venueType: 'PIZZERIA' });
    expect(response.status).toBe(422);
  });
});

describe('everyone of the venue sees the type and features; nobody of it changes them', () => {
  it('each role reads them', async () => {
    const v = await venue();
    for (const email of [v.owner.email, v.manager.email, v.waiter.email, v.kitchen.email]) {
      const agent = await signIn(t, email);
      const response = await agent.get(v.url);
      expect(response.status, email).toBe(200);
      expect(response.body, email).toMatchObject({ venueType: 'CAFE_BAR', features: [] });
    }
  });

  it('the owner and manager get 403 on both routes, with no change', async () => {
    const v = await venue();
    for (const email of [v.owner.email, v.manager.email]) {
      const agent = await signIn(t, email);
      const version = (await agent.get(v.url)).body.version as number;
      const feature = await agent
        .put(`${v.url}/features/allergens`)
        .set(browser)
        .set('If-Match', `"${String(version)}"`)
        .send({ enabled: true });
      expect(feature.status, email).toBe(403);
      const type = await agent
        .put(`${v.url}/type`)
        .set(browser)
        .set('If-Match', `"${String(version)}"`)
        .send({ venueType: 'RESTAURANT' });
      expect(type.status, email).toBe(403);
    }
    expect((await read(v.url)).body).toMatchObject({ venueType: 'CAFE_BAR', features: [] });
  });
});

describe('the platform turns a feature on or off', () => {
  it('on and off, each audited as PLATFORM with the features before and after; the version rises', async () => {
    const v = await venue();
    const before = (await read(v.url)).body as { version: number };
    const on = await setFeature(v.url, 'allergens', true);
    expect(on.status).toBe(200);
    expect(on.body.features).toEqual(['allergens']);
    expect(on.body.version).toBe(before.version + 1);
    expect(on.headers.etag).toBe(`"${String(on.body.version)}"`);
    const off = await setFeature(v.url, 'allergens', false);
    expect(off.body.features).toEqual([]);
    const enabled = await auditOf(v.venueId, 'venue.feature_enabled');
    expect(enabled).toEqual([
      {
        actor_type: 'PLATFORM',
        actor_user_id: adminId,
        before: { features: [] },
        after: { features: ['allergens'], feature: 'allergens' },
      },
    ]);
    const disabled = await auditOf(v.venueId, 'venue.feature_disabled');
    expect(disabled[0]).toMatchObject({
      before: { features: ['allergens'] },
      after: { features: [], feature: 'allergens' },
    });
  });

  it('asking for what is already so changes nothing: same version, no audit', async () => {
    const v = await venue();
    const version = (await read(v.url)).body.version;
    const same = await setFeature(v.url, 'allergens', false);
    expect(same.status).toBe(200);
    expect(same.body.version).toBe(version);
    expect(await auditOf(v.venueId, 'venue.feature_disabled')).toEqual([]);
  });

  it('requirements hold both ways: stations needs the kitchen flow', async () => {
    const v = await venue();
    const without = await setFeature(v.url, 'stations', true);
    expect(without.status).toBe(409);
    expect(without.body.error.details).toEqual({
      reason: 'feature_requires',
      requires: ['kitchen_flow'],
    });
    expect((await setFeature(v.url, 'kitchen_flow', true)).status).toBe(200);
    expect((await setFeature(v.url, 'stations', true)).status).toBe(200);
    const needed = await setFeature(v.url, 'kitchen_flow', false);
    expect(needed.status).toBe(409);
    expect(needed.body.error.details).toEqual({
      reason: 'feature_required_by',
      required_by: ['stations'],
    });
  });

  it('a feature that decides how orders move is not turned off while an order is in play; the answer gives no number', async () => {
    const v = await venue();
    expect((await setFeature(v.url, 'kitchen_flow', true)).status).toBe(200);
    expect((await setFeature(v.url, 'allergens', true)).status).toBe(200);
    await waitingOrder(v);
    const refused = await setFeature(v.url, 'kitchen_flow', false);
    expect(refused.status).toBe(409);
    expect(refused.body.error.details).toEqual({ reason: 'open_orders' });
    // A feature that holds no order state is turned off at any time; on is always allowed.
    expect((await setFeature(v.url, 'allergens', false)).status).toBe(200);
    expect((await setFeature(v.url, 'time_availability', true)).status).toBe(200);
    expect((await read(v.url)).body.features).toEqual(['kitchen_flow', 'time_availability']);
  });

  it('an old If-Match is a VERSION_CONFLICT, and an unknown feature does not exist', async () => {
    const v = await venue();
    const version = (await read(v.url)).body.version as number;
    expect((await setFeature(v.url, 'allergens', true, version)).status).toBe(200);
    const stale = await setFeature(v.url, 'allergens', false, version);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const unknown = await setFeature(v.url, 'printer', true);
    expect(unknown.status).toBe(404);
  });
});

describe('the platform changes the type', () => {
  it('alone: the name only, features and settings stay', async () => {
    const v = await venue();
    expect((await setFeature(v.url, 'allergens', true)).status).toBe(200);
    const changed = await setType(v.url, 'RESTAURANT');
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({
      venueType: 'RESTAURANT',
      features: ['allergens'],
      guestSessionTtlMinutes: VENUE_PROFILES.CAFE_BAR.defaults.guestSessionTtlMinutes,
    });
    expect(await auditOf(v.venueId, 'venue.type_changed')).toEqual([
      {
        actor_type: 'PLATFORM',
        actor_user_id: adminId,
        before: { venue_type: 'CAFE_BAR', features: ['allergens'] },
        after: { venue_type: 'RESTAURANT', features: ['allergens'], apply_profile: false },
      },
    ]);
  });

  it("with its profile: the features become the profile's, all or nothing, under the same rules", async () => {
    const v = await venue();
    const up = await setType(v.url, 'RESTAURANT', true);
    expect(up.body.features).toEqual([
      'kitchen_flow',
      'stations',
      'allergens',
      'time_availability',
    ]);
    await waitingOrder(v);
    const down = await setType(v.url, 'CAFE_BAR', true);
    expect(down.status).toBe(409);
    expect(down.body.error.details).toEqual({ reason: 'open_orders' });
    // Nothing of it happened.
    expect((await read(v.url)).body).toMatchObject({
      venueType: 'RESTAURANT',
      features: ['kitchen_flow', 'stations', 'allergens', 'time_availability'],
    });
    // The type alone is a name: allowed with orders in play.
    expect((await setType(v.url, 'CAFE_BAR')).status).toBe(200);
  });

  it('back to a café with its profile when nothing is in play: no feature left', async () => {
    const v = await venue();
    expect((await setType(v.url, 'RESTAURANT', true)).status).toBe(200);
    const down = await setType(v.url, 'CAFE_BAR', true);
    expect(down.status).toBe(200);
    expect(down.body).toMatchObject({ venueType: 'CAFE_BAR', features: [] });
  });
});

describe('phase 1: a restaurant works exactly like a café (every feature is planned)', () => {
  it('what each role may do with an order is the café flow (A-182), whatever the type', async () => {
    const added = await addVenue('RESTAURANT');
    expect((await read(added.url)).body.features).toHaveLength(4);
    // Nothing in the order flow reads a feature in phase 1: the flow is A-182's.
    const flow = Object.fromEntries(
      ROLES.map((role) => [
        role,
        Object.fromEntries(
          ORDER_STATUSES.map((status) => [status, flowTransitionsForRole(role, status)]),
        ),
      ]),
    );
    expect(flow.WAITER?.PENDING).toEqual(['CONFIRMED', 'CANCELLED']);
    expect(flow.KITCHEN?.CONFIRMED).toEqual([]);
  });
});
