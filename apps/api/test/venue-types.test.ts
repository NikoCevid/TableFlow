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
async function waitingOrder(v: VenueWithUsers, kitchenFlow = false): Promise<string> {
  const id = uuidv7();
  const client = await t.db.owner.connect();
  try {
    // One transaction: the order's total is checked against its lines at commit.
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number, currency, total_gross, kitchen_flow)
       VALUES ($1, $2, $3, $4, CURRENT_DATE, next_order_number($2, CURRENT_DATE), 'EUR', 250, $5)`,
      [id, v.venueId, v.tableId, v.guestSessionId, kitchenFlow],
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

  it("a restaurant: its defaults, and no feature yet: the kitchen's are the platform's call, the rest planned (A-205 phase 2e)", async () => {
    const added = await addVenue('RESTAURANT');
    const venue = (await read(added.url)).body;
    expect(venue).toMatchObject({
      venueType: 'RESTAURANT',
      features: [],
      ...VENUE_PROFILES.RESTAURANT.defaults,
    });
    const created = await auditOf(added.id, 'venue.created');
    expect(created[0]?.after).toMatchObject({ venue_type: 'RESTAURANT', features: [] });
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
    expect(await auditOf(body.id, 'venue.created')).toHaveLength(1);
    expect((await read(`${API}/venues/${body.id}`)).body.venueType).toBe('RESTAURANT');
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

/** Turns features on in the database, as a later phase's rollout would (A-205 phase 2). */
async function turnOn(venueId: string, ...features: string[]): Promise<void> {
  for (const feature of features) {
    await t.db.owner.query(
      'INSERT INTO venue_features (venue_id, feature) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [venueId, feature],
    );
  }
}

describe('the platform turns a feature on or off', () => {
  it('a planned feature is never turned on: 409 feature_planned, nothing changes (A-205 phase 2)', async () => {
    const v = await venue();
    const version = (await read(v.url)).body.version as number;
    for (const feature of ['allergens', 'time_availability']) {
      const refused = await setFeature(v.url, feature, true);
      expect(refused.status, feature).toBe(409);
      expect(refused.body.error.details, feature).toEqual({ reason: 'feature_planned' });
    }
    expect((await read(v.url)).body).toMatchObject({ features: [], version });
    expect(await auditOf(v.venueId, 'venue.feature_enabled')).toEqual([]);
  });

  it("the kitchen's features are available: the platform turns them on, stations only after the kitchen flow (A-205 phase 2e)", async () => {
    const v = await venue();
    const early = await setFeature(v.url, 'stations', true);
    expect([early.status, early.body.error?.details]).toEqual([
      409,
      { reason: 'feature_requires', requires: ['kitchen_flow'] },
    ]);
    const kitchen = await setFeature(v.url, 'kitchen_flow', true);
    expect([kitchen.status, kitchen.body.features]).toEqual([200, ['kitchen_flow']]);
    const stations = await setFeature(v.url, 'stations', true);
    expect([stations.status, stations.body.features]).toEqual([200, ['kitchen_flow', 'stations']]);
    const audits = await auditOf(v.venueId, 'venue.feature_enabled');
    expect(audits.map((entry) => (entry.after as { feature: string }).feature)).toEqual([
      'kitchen_flow',
      'stations',
    ]);
  });

  it('off, audited as PLATFORM with the features before and after; the version rises', async () => {
    const v = await venue();
    await turnOn(v.venueId, 'allergens', 'time_availability');
    const before = (await read(v.url)).body as { version: number };
    const off = await setFeature(v.url, 'allergens', false);
    expect(off.status).toBe(200);
    expect(off.body.features).toEqual(['time_availability']);
    expect(off.body.version).toBe(before.version + 1);
    expect(off.headers.etag).toBe(`"${String(off.body.version)}"`);
    expect(await auditOf(v.venueId, 'venue.feature_disabled')).toEqual([
      {
        actor_type: 'PLATFORM',
        actor_user_id: adminId,
        before: { features: ['allergens', 'time_availability'] },
        after: { features: ['time_availability'], feature: 'allergens' },
      },
    ]);
  });

  it('asking for what is already so changes nothing: same version, no audit', async () => {
    const v = await venue();
    const version = (await read(v.url)).body.version;
    const same = await setFeature(v.url, 'allergens', false);
    expect(same.status).toBe(200);
    expect(same.body.version).toBe(version);
    expect(await auditOf(v.venueId, 'venue.feature_disabled')).toEqual([]);
  });

  it('the kitchen flow is not turned off while stations need it', async () => {
    const v = await venue();
    await turnOn(v.venueId, 'kitchen_flow', 'stations');
    const needed = await setFeature(v.url, 'kitchen_flow', false);
    expect(needed.status).toBe(409);
    expect(needed.body.error.details).toEqual({
      reason: 'feature_required_by',
      required_by: ['stations'],
    });
    expect((await setFeature(v.url, 'stations', false)).status).toBe(200);
    expect((await setFeature(v.url, 'kitchen_flow', false)).status).toBe(200);
  });

  it('the kitchen flow is not turned off while a kitchen order is unfinished; a café order does not hold it; no number in the answer', async () => {
    const v = await venue();
    await turnOn(v.venueId, 'kitchen_flow', 'allergens');
    // A café order waiting (made before the flow was on) does not hold it.
    await waitingOrder(v, false);
    const kitchen = await waitingOrder(v, true);
    const refused = await setFeature(v.url, 'kitchen_flow', false);
    expect(refused.status).toBe(409);
    expect(refused.body.error.details).toEqual({ reason: 'open_orders' });
    // A feature that holds no order state is turned off at any time.
    expect((await setFeature(v.url, 'allergens', false)).status).toBe(200);
    // Once the kitchen order is finished, the flow can be turned off.
    await t.db.owner.query(
      `UPDATE orders SET status = 'CANCELLED', cancel_reason_code = 'OTHER', cancel_reason = 'test',
              version = version + 1 WHERE id = $1`,
      [kitchen],
    );
    expect((await setFeature(v.url, 'kitchen_flow', false)).status).toBe(200);
  });

  it('an old If-Match is a VERSION_CONFLICT, and an unknown feature does not exist', async () => {
    const v = await venue();
    await turnOn(v.venueId, 'allergens', 'time_availability');
    const version = (await read(v.url)).body.version as number;
    expect((await setFeature(v.url, 'allergens', false, version)).status).toBe(200);
    const stale = await setFeature(v.url, 'time_availability', false, version);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const unknown = await setFeature(v.url, 'printer', false);
    expect(unknown.status).toBe(404);
  });
});

describe('the platform changes the type', () => {
  it('alone: the name only, features and settings stay', async () => {
    const v = await venue();
    await turnOn(v.venueId, 'allergens');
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

  it("with its profile: no planned feature and none of the kitchen's (the platform's call, A-205 phase 2e)", async () => {
    const v = await venue();
    const up = await setType(v.url, 'RESTAURANT', true);
    expect(up.status).toBe(200);
    expect(up.body).toMatchObject({ venueType: 'RESTAURANT', features: [] });
  });

  it("back to a café with its profile: the kitchen's features go, all or nothing, under the same rules", async () => {
    const v = await venue();
    await setType(v.url, 'RESTAURANT');
    await turnOn(v.venueId, 'kitchen_flow', 'stations', 'allergens');
    await waitingOrder(v, true);
    const down = await setType(v.url, 'CAFE_BAR', true);
    expect(down.status).toBe(409);
    expect(down.body.error.details).toEqual({ reason: 'open_orders' });
    // Nothing of it happened.
    expect((await read(v.url)).body).toMatchObject({
      venueType: 'RESTAURANT',
      features: ['kitchen_flow', 'stations', 'allergens'],
    });
    // The type alone is a name: allowed with a kitchen order unfinished.
    expect((await setType(v.url, 'CAFE_BAR')).status).toBe(200);
  });

  it('back to a café with its profile when no kitchen order is unfinished: no feature left', async () => {
    const v = await venue();
    await setType(v.url, 'RESTAURANT');
    await turnOn(v.venueId, 'kitchen_flow', 'stations', 'allergens');
    const down = await setType(v.url, 'CAFE_BAR', true);
    expect(down.status).toBe(200);
    expect(down.body).toMatchObject({ venueType: 'CAFE_BAR', features: [] });
  });
});

describe("a restaurant without the kitchen's features works exactly like a café", () => {
  it('what each role may do with an order is the café flow (A-182)', async () => {
    const added = await addVenue('RESTAURANT');
    expect((await read(added.url)).body.features).toEqual([]);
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
