import { VENUE_FEATURES, VENUE_PROFILES, VENUE_TYPES, uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inContext,
  inRolledBackContext,
  sqlStateOfRejection,
} from '../src/testing/index.ts';

/**
 * A-205 phase 1: a venue's type and its features. Every venue is CAFE_BAR with
 * no feature unless the platform says otherwise; only a platform
 * administrator changes either, through two SECURITY DEFINER functions, and
 * only for the venue of the transaction's context.
 */

let db: TestDatabase;
let a: VenueFixture;
let b: VenueFixture;
let adminId: string;

const PERMISSION_DENIED = '42501';

beforeAll(async () => {
  db = await createTestDatabase('venue_types');
  a = await createVenueFixture(db.owner, 'A');
  b = await createVenueFixture(db.owner, 'B');
  adminId = uuidv7();
  await db.owner.query(
    `INSERT INTO users (id, email, name, is_platform_admin) VALUES ($1, $2, 'Admin', true)`,
    [adminId, `admin-${adminId}@example.test`],
  );
});

afterAll(async () => {
  await db.drop();
});

beforeEach(async () => {
  await db.owner.query('DELETE FROM venue_features');
  await db.owner.query(`UPDATE venues SET venue_type = 'CAFE_BAR'`);
});

const asPlatform = <T>(venueId: string, sql: string, params: unknown[]) =>
  inContext(db.app, { venueId, userId: adminId }, async (client) => {
    const result = await client.query<{ value: T }>(sql, params);
    return result.rows[0]?.value;
  });

const setFeature = (venueId: string, feature: string, enabled: boolean, context = venueId) =>
  asPlatform<boolean>(context, 'SELECT platform_set_venue_feature($1, $2, $3) AS value', [
    venueId,
    feature,
    enabled,
  ]);

const setType = (venueId: string, type: string, context = venueId) =>
  asPlatform<string>(context, 'SELECT platform_set_venue_type($1, $2) AS value', [venueId, type]);

const features = async (venueId: string) =>
  (
    await db.owner.query<{ feature: string }>(
      'SELECT feature FROM venue_features WHERE venue_id = $1 ORDER BY feature',
      [venueId],
    )
  ).rows.map((row) => row.feature);

describe('a venue as it is today', () => {
  it('is a CAFE_BAR with no feature: exactly the behaviour before A-205', async () => {
    const venue = await db.owner.query<{ venue_type: string }>(
      'SELECT venue_type FROM venues WHERE id = $1',
      [a.venueId],
    );
    expect(venue.rows[0]?.venue_type).toBe('CAFE_BAR');
    expect(await features(a.venueId)).toEqual([]);
  });

  it('a type or a feature outside the closed lists is refused by the database', async () => {
    expect(
      await sqlStateOfRejection(
        db.owner.query(`UPDATE venues SET venue_type = 'PIZZERIA' WHERE id = $1`, [a.venueId]),
      ),
    ).toBe(E.CHECK_VIOLATION);
    expect(
      await sqlStateOfRejection(
        db.owner.query(`INSERT INTO venue_features (venue_id, feature) VALUES ($1, 'printer')`, [
          a.venueId,
        ]),
      ),
    ).toBe(E.CHECK_VIOLATION);
  });
});

describe('the database and packages/shared agree', () => {
  const checkOf = async (name: string) =>
    (
      await db.owner.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1`,
        [name],
      )
    ).rows[0]?.def ?? '';
  const quoted = (def: string) => [...def.matchAll(/'([a-z_A-Z]+)'::text/g)].map((m) => m[1]);

  it('the CHECKs list exactly VENUE_TYPES and VENUE_FEATURES', async () => {
    expect(quoted(await checkOf('venues_venue_type_valid'))).toEqual([...VENUE_TYPES]);
    expect(quoted(await checkOf('venue_features_feature_valid'))).toEqual([...VENUE_FEATURES]);
  });

  it("a café's profile is exactly the columns' defaults (an existing venue is unchanged)", async () => {
    const result = await db.owner.query<{ column_name: string; column_default: string }>(
      `SELECT column_name, column_default FROM information_schema.columns
        WHERE table_name = 'venues' AND column_name IN
          ('venue_type', 'acceptance_mode', 'unacknowledged_alert_seconds',
           'guest_session_ttl_minutes', 'business_day_cutoff_minutes')`,
    );
    const defaults = Object.fromEntries(
      result.rows.map((row) => [row.column_name, row.column_default.replace(/'|::[a-z_]+/g, '')]),
    );
    const cafe = VENUE_PROFILES.CAFE_BAR.defaults;
    expect(defaults).toEqual({
      venue_type: 'CAFE_BAR',
      acceptance_mode: cafe.acceptanceMode,
      unacknowledged_alert_seconds: String(cafe.unacknowledgedAlertSeconds),
      guest_session_ttl_minutes: String(cafe.guestSessionTtlMinutes),
      business_day_cutoff_minutes: String(cafe.businessDayCutoffMinutes),
    });
  });
});

describe('the platform administrator, through the functions', () => {
  it('turns a feature on and off, once each, recording who turned it on', async () => {
    expect(await setFeature(a.venueId, 'allergens', true)).toBe(true);
    expect(await setFeature(a.venueId, 'allergens', true)).toBe(false);
    const row = await db.owner.query<{ enabled_by_user_id: string }>(
      `SELECT enabled_by_user_id FROM venue_features WHERE venue_id = $1`,
      [a.venueId],
    );
    expect(row.rows[0]?.enabled_by_user_id).toBe(adminId);
    expect(await setFeature(a.venueId, 'allergens', false)).toBe(true);
    expect(await setFeature(a.venueId, 'allergens', false)).toBe(false);
    expect(await features(a.venueId)).toEqual([]);
  });

  it('sets the type and answers the one it had', async () => {
    expect(await setType(a.venueId, 'RESTAURANT')).toBe('CAFE_BAR');
    expect(await setType(a.venueId, 'CAFE_BAR')).toBe('RESTAURANT');
    expect(await sqlStateOfRejection(setType(a.venueId, 'PIZZERIA'))).toBe(E.CHECK_VIOLATION);
  });

  it('only for the venue of the context: another venue is refused', async () => {
    expect(await sqlStateOfRejection(setFeature(b.venueId, 'allergens', true, a.venueId))).toBe(
      PERMISSION_DENIED,
    );
    expect(await sqlStateOfRejection(setType(b.venueId, 'RESTAURANT', a.venueId))).toBe(
      PERMISSION_DENIED,
    );
    expect(await features(b.venueId)).toEqual([]);
  });
});

describe('nobody else', () => {
  it('an owner of the venue cannot call the functions', async () => {
    for (const sql of [
      `SELECT platform_set_venue_feature($1, 'allergens', true)`,
      `SELECT platform_set_venue_type($1, 'RESTAURANT')`,
    ]) {
      expect(
        await sqlStateOfRejection(
          inRolledBackContext(db.app, { venueId: a.venueId, userId: a.ownerUserId }, (client) =>
            client.query(sql, [a.venueId]),
          ),
        ),
        sql,
      ).toBe(PERMISSION_DENIED);
    }
  });

  it("the runtime role reads its venue's features only and writes none, nor the type", async () => {
    await setFeature(a.venueId, 'allergens', true);
    await setFeature(b.venueId, 'stations', true);
    const seen = await inRolledBackContext(db.app, { venueId: a.venueId }, (client) =>
      client.query<{ feature: string }>('SELECT feature FROM venue_features'),
    );
    expect(seen.rows.map((row) => row.feature)).toEqual(['allergens']);
    for (const sql of [
      `INSERT INTO venue_features (venue_id, feature) VALUES ('${a.venueId}', 'stations')`,
      `UPDATE venue_features SET enabled_at = now()`,
      `DELETE FROM venue_features`,
      `UPDATE venues SET venue_type = 'RESTAURANT' WHERE id = '${a.venueId}'`,
    ]) {
      expect(
        await sqlStateOfRejection(
          inRolledBackContext(db.app, { venueId: a.venueId, userId: a.ownerUserId }, (client) =>
            client.query(sql),
          ),
        ),
        sql,
      ).toBe(PERMISSION_DENIED);
    }
  });

  it('the worker reaches neither the table nor the functions', async () => {
    for (const sql of [
      'SELECT * FROM venue_features',
      `SELECT platform_set_venue_feature('${a.venueId}', 'allergens', true)`,
      `SELECT platform_set_venue_type('${a.venueId}', 'RESTAURANT')`,
    ]) {
      expect(await sqlStateOfRejection(db.worker.query(sql)), sql).toBe(PERMISSION_DENIED);
    }
  });
});
