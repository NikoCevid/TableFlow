import { createHash, randomBytes } from 'node:crypto';
import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inRolledBackContext,
  sqlStateOfRejection,
} from '../src/testing/index.ts';

/**
 * A-205 phase 2e: the device account in the database. A pairing link is used
 * once, atomically; a device's session exists only through it, is revoked for
 * good, and resolves to one venue; the runtime role can neither pair nor
 * un-revoke; the venue's OWNERs and MANAGERs are told.
 */

let db: TestDatabase;
let a: VenueFixture;
let b: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('devices');
  a = await createVenueFixture(db.owner, 'A');
  b = await createVenueFixture(db.owner, 'B');
});

afterAll(async () => {
  await db.drop();
});

const PERMISSION_DENIED = '42501';
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const token = () => randomBytes(32).toString('base64url');

/** A device of venue A with a pairing link; answers the link's raw token. */
async function deviceWithLink(
  venue: VenueFixture = a,
  minutes = 10,
): Promise<{ deviceId: string; link: string }> {
  const deviceId = uuidv7();
  const link = token();
  await db.owner.query(
    `INSERT INTO venue_devices (id, venue_id, name, created_by_user_id) VALUES ($1, $2, 'Kuhinja', $3)`,
    [deviceId, venue.venueId, venue.ownerUserId],
  );
  await db.owner.query(
    `INSERT INTO device_pairings (id, venue_id, device_id, token_hash, expires_at, created_by_user_id)
     VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5), $6)`,
    [uuidv7(), venue.venueId, deviceId, hash(link), minutes, venue.ownerUserId],
  );
  return { deviceId, link };
}

/** As the API does: the runtime role, no context. */
async function consume(link: string, session = token(), now = new Date()) {
  const expires = new Date(now.getTime() + 90 * 86_400_000);
  const result = await db.app.query<{ device_id: string; venue_id: string }>(
    'SELECT * FROM device_consume_pairing($1, $2, $3, $4)',
    [hash(link), hash(session), now, expires],
  );
  return { rows: result.rows, session };
}

const resolve = async (session: string) =>
  (
    await db.app.query<{ device_id: string; venue_id: string; station: string }>(
      'SELECT device_id, venue_id, station FROM device_resolve_session($1)',
      [hash(session)],
    )
  ).rows;

describe('pairing', () => {
  it('a link pairs its device once; the session resolves to its venue and station', async () => {
    const { deviceId, link } = await deviceWithLink();
    const first = await consume(link);
    expect(first.rows).toEqual([{ device_id: deviceId, venue_id: a.venueId }]);
    expect(await resolve(first.session)).toEqual([
      { device_id: deviceId, venue_id: a.venueId, station: 'KITCHEN' },
    ]);
    // The same link again: nothing, and the first session stays.
    expect((await consume(link)).rows).toEqual([]);
    expect(await resolve(first.session)).toHaveLength(1);
    const stored = await db.owner.query<{ hash: string; used: boolean }>(
      `SELECT d.session_token_hash AS hash, p.used_at IS NOT NULL AS used
         FROM venue_devices d JOIN device_pairings p ON p.device_id = d.id WHERE d.id = $1`,
      [deviceId],
    );
    // Only hashes are stored.
    expect(stored.rows).toEqual([{ hash: hash(first.session), used: true }]);
  });

  it('two scans at once: exactly one pairs the device', async () => {
    for (let round = 0; round < 10; round += 1) {
      const { link } = await deviceWithLink();
      const results = await Promise.all([consume(link), consume(link), consume(link)]);
      expect(results.filter((result) => result.rows.length === 1)).toHaveLength(1);
    }
  });

  it('an expired link, a revoked device or a suspended venue pairs nothing', async () => {
    const expired = await deviceWithLink(a, 1);
    expect((await consume(expired.link, token(), new Date(Date.now() + 2 * 60_000))).rows).toEqual(
      [],
    );

    const revoked = await deviceWithLink();
    await db.owner.query(
      'UPDATE venue_devices SET revoked_at = now(), revoked_by_user_id = $2 WHERE id = $1',
      [revoked.deviceId, a.ownerUserId],
    );
    expect((await consume(revoked.link)).rows).toEqual([]);

    const suspended = await deviceWithLink(b);
    await db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [b.venueId]);
    try {
      expect((await consume(suspended.link)).rows).toEqual([]);
    } finally {
      await db.owner.query(`UPDATE venues SET status = 'ACTIVE' WHERE id = $1`, [b.venueId]);
    }
  });

  it('a link lives at most 10 minutes; garbage is no token', async () => {
    expect(await sqlStateOfRejection(deviceWithLink(a, 11))).toBe(E.CHECK_VIOLATION);
    expect(
      (
        await db.app.query('SELECT * FROM device_consume_pairing($1, $2, now(), now())', [
          "' OR 1=1 --",
          hash(token()),
        ])
      ).rows,
    ).toEqual([]);
  });
});

describe('the session', () => {
  it('a revocation removes it at once and for good', async () => {
    const { deviceId, link } = await deviceWithLink();
    const { session } = await consume(link);
    await inRolledBackContext(db.app, { venueId: a.venueId }, async (client) => {
      // What the API does: revoke, clearing the session (one statement).
      await client.query(
        `UPDATE venue_devices SET revoked_at = now(), revoked_by_user_id = $2,
                session_token_hash = NULL, session_expires_at = NULL WHERE id = $1`,
        [deviceId, a.ownerUserId],
      );
    });
    // Rolled back: still there. Now for real, as the owner of the data.
    await db.owner.query(
      `UPDATE venue_devices SET revoked_at = now(), revoked_by_user_id = $2,
              session_token_hash = NULL, session_expires_at = NULL WHERE id = $1`,
      [deviceId, a.ownerUserId],
    );
    expect(await resolve(session)).toEqual([]);
    expect(
      await sqlStateOfRejection(
        db.owner.query(
          'UPDATE venue_devices SET revoked_at = NULL, revoked_by_user_id = NULL WHERE id = $1',
          [deviceId],
        ),
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
    // Revoked with a session left: refused by the constraint.
    const other = await deviceWithLink();
    await consume(other.link);
    expect(
      await sqlStateOfRejection(
        db.owner.query(
          'UPDATE venue_devices SET revoked_at = now(), revoked_by_user_id = $2 WHERE id = $1',
          [other.deviceId, a.ownerUserId],
        ),
      ),
    ).toBe(E.CHECK_VIOLATION);
  });

  it('the runtime role cannot pair a device itself, nor give a paired one a second session', async () => {
    const unpaired = await deviceWithLink();
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { venueId: a.venueId }, (client) =>
          client.query('UPDATE venue_devices SET paired_at = now() WHERE id = $1', [
            unpaired.deviceId,
          ]),
        ),
      ),
    ).toBe(PERMISSION_DENIED);
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { venueId: a.venueId }, (client) =>
          client.query(
            `UPDATE venue_devices SET session_token_hash = $2, session_expires_at = now() + interval '1 day'
              WHERE id = $1`,
            [unpaired.deviceId, hash(token())],
          ),
        ),
      ),
    ).toBe(E.CHECK_VIOLATION);
    const paired = await deviceWithLink();
    await consume(paired.link);
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { venueId: a.venueId }, (client) =>
          client.query('UPDATE venue_devices SET session_token_hash = $2 WHERE id = $1', [
            paired.deviceId,
            hash(token()),
          ]),
        ),
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
    // Nor mark a pairing used, nor delete anything.
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { venueId: a.venueId }, (client) =>
          client.query('UPDATE device_pairings SET used_at = now()'),
        ),
      ),
    ).toBe(PERMISSION_DENIED);
  });

  it("a venue's context sees only its own devices", async () => {
    await deviceWithLink(b);
    const seen = await inRolledBackContext(db.app, { venueId: a.venueId }, (client) =>
      client.query<{ venue_id: string }>('SELECT DISTINCT venue_id FROM venue_devices'),
    );
    expect(seen.rows).toEqual([{ venue_id: a.venueId }]);
  });
});

describe('the device as an actor', () => {
  it('a DEVICE status change names the device and nobody else', async () => {
    const { deviceId } = await deviceWithLink();
    const orderId = uuidv7();
    const client = await db.owner.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number, currency, total_gross, kitchen_flow, status, version)
         VALUES ($1, $2, $3, $4, CURRENT_DATE, next_order_number($2, CURRENT_DATE), 'EUR', 250, true, 'PENDING', 0)`,
        [orderId, a.venueId, a.tableId, a.guestSessionId],
      );
      await client.query(
        `INSERT INTO order_items (id, venue_id, order_id, product_id, product_name_snapshot,
                                  unit_price_gross, quantity, line_total_gross, station)
         VALUES ($1, $2, $3, $4, 'Gulaš', 250, 1, 250, 'KITCHEN')`,
        [uuidv7(), a.venueId, orderId, a.productId],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const history = (actor: string, device: string | null, user: string | null) =>
      db.owner.query(
        `INSERT INTO order_status_history (id, venue_id, order_id, from_status, to_status, actor_type, actor_device_id, actor_user_id)
         VALUES ($1, $2, $3, 'PENDING', 'CONFIRMED', $4::actor_type, $5, $6)`,
        [uuidv7(), a.venueId, orderId, actor, device, user],
      );
    await history('DEVICE', deviceId, null);
    expect(await sqlStateOfRejection(history('DEVICE', null, null))).toBe(E.CHECK_VIOLATION);
    expect(await sqlStateOfRejection(history('DEVICE', deviceId, a.ownerUserId))).toBe(
      E.CHECK_VIOLATION,
    );
    expect(await sqlStateOfRejection(history('STAFF', deviceId, a.ownerUserId))).toBe(
      E.CHECK_VIOLATION,
    );
  });
});

describe('the security e-mail (A-204)', () => {
  it("every active OWNER and MANAGER of the venue, and only from the venue's own context", async () => {
    const written = await inRolledBackContext(db.app, { venueId: a.venueId }, async (client) => {
      const result = await client.query<{ n: number }>(
        `SELECT notify_venue_managers($1, 'DEVICE_PAIRED', 'tablet/chrome', now()) AS n`,
        [a.venueId],
      );
      return result.rows[0]?.n;
    });
    expect(written).toBe(2); // the fixture's owner and manager
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { venueId: a.venueId }, (client) =>
          client.query(
            `SELECT notify_venue_managers($1, 'DEVICE_PAIRED', 'tablet/chrome', now())`,
            [b.venueId],
          ),
        ),
      ),
    ).toBe(PERMISSION_DENIED);
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { venueId: a.venueId }, (client) =>
          client.query(`SELECT notify_venue_managers($1, 'NEW_DEVICE', 'tablet/chrome', now())`, [
            a.venueId,
          ]),
        ),
      ),
    ).toBe('22023');
  });
});
