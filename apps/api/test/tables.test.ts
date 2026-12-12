import { insertOrder, transitionOrder } from '@tableflow/database/testing';
import type supertest from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/common/security/tokens.ts';
import { qrImageKey } from '../src/infra/storage/storage-provider.ts';
import {
  API,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTable,
  createTestApp,
  createVenue,
  deleteTable,
  scan,
  signIn,
  tokenOfQrUrl,
} from './support/harness.ts';

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let owner: supertest.Agent;
let admin: supertest.Agent;
let waiter: supertest.Agent;
let secondWaiter: supertest.Agent;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

beforeAll(async () => {
  t = await createTestApp({ database: 'tables' });
  a = await createVenue(t, 'A');
  b = await createVenue(t, 'B');
  owner = await signIn(t, a.owner.email);
  admin = await signIn(t, a.platform.email);
  waiter = await signIn(t, a.waiter.email);
  secondWaiter = await signIn(t, a.secondWaiter.email);
});

// A platform administrator's session ends after 30 idle minutes (A-214), and
// these tests move the clock by hours: each starts signed in afresh.
beforeEach(async () => {
  admin = await signIn(t, a.platform.email);
});

afterAll(async () => {
  await t.close();
});

const tablesUrl = (venueId = a.venueId) => `${API}/venues/${venueId}/tables`;
const post = (agent: supertest.Agent, body: Record<string, unknown>, venueId = a.venueId) =>
  agent.post(tablesUrl(venueId)).set(browser).send(body);
const getTable = (agent: supertest.Agent, tableId: string, venueId = a.venueId) =>
  agent.get(`${tablesUrl(venueId)}/${tableId}`);
const etagOf = async (agent: supertest.Agent, tableId: string) => {
  const response = await getTable(agent, tableId);
  return response.status === 200 ? response.headers.etag : undefined;
};

/** PATCH as an editor who has just read the table (fresh ETag), unless `ifMatch` is given. */
const patch = async (
  agent: supertest.Agent,
  tableId: string,
  body: Record<string, unknown>,
  ifMatch?: string,
  venueId = a.venueId,
) =>
  agent
    .patch(`${tablesUrl(venueId)}/${tableId}`)
    .set(browser)
    .set('If-Match', ifMatch ?? (await etagOf(agent, tableId)) ?? '"0"')
    .send(body);
const remove = (agent: supertest.Agent, tableId: string, venueId = a.venueId, ifMatch?: string) =>
  deleteTable(agent, venueId, tableId, ifMatch);

const auditOf = async (entityId: string) =>
  (
    await t.db.owner.query<{
      action: string;
      before: unknown;
      after: unknown;
      actor_user_id: string;
      venue_id: string;
    }>(
      `SELECT action, before, after, actor_user_id, venue_id FROM audit_logs
        WHERE entity_id = $1 ORDER BY created_at, id`,
      [entityId],
    )
  ).rows;

describe('POST /venues/:venueId/tables', () => {
  it('creates a table with defaults and its QR code; the QR URL is returned once', async () => {
    const response = await post(admin, { number: '  7 ' });
    expect(response.status).toBe(201);
    const { table, qrCode } = response.body as {
      table: Record<string, unknown> & { id: string };
      qrCode: Record<string, unknown> & { id: string; url: string; tokenPrefix: string };
    };
    expect(table).toMatchObject({
      number: '7',
      name: null,
      capacity: null,
      area: null,
      active: true,
      orderingEnabled: true,
      version: 0,
      hasActiveQrCode: true,
    });
    expect(Object.keys(table).sort()).toEqual([
      'active',
      'area',
      'awaitingFloorPlan',
      'capacity',
      'createdAt',
      'hasActiveQrCode',
      'id',
      'name',
      'number',
      'orderingEnabled',
      'updatedAt',
      'version',
    ]);
    expect(qrCode.url).toMatch(/^http:\/\/localhost:3000\/t\/[A-Za-z0-9_-]{43}$/);
    expect(qrCode).toMatchObject({
      status: 'ACTIVE',
      rotatedAt: null,
      graceUntil: null,
      hasImage: true,
    });
    const token = tokenOfQrUrl(qrCode.url);
    expect(qrCode.tokenPrefix).toBe(token.slice(0, 8));

    // The token is nowhere afterwards: not in the table view, not in the code view.
    const again = await getTable(admin, table.id);
    expect(JSON.stringify(again.body)).not.toContain(token);
    const codes = await admin.get(`${tablesUrl()}/${table.id}/qr`);
    expect(codes.status).toBe(200);
    expect(JSON.stringify(codes.body)).not.toContain(token);
    expect(JSON.stringify(codes.body)).not.toContain(sha256Hex(token));
    expect(codes.body.active).not.toHaveProperty('url');
  });

  it('stores only the SHA-256 of the token and a short prefix', async () => {
    const table = await createTable(admin, a.venueId);
    const rows = await t.db.owner.query(
      `SELECT token_hash, token_prefix, status, image_storage_key, venue_id FROM qr_codes WHERE table_id = $1`,
      [table.id],
    );
    expect(rows.rows).toEqual([
      {
        token_hash: sha256Hex(table.token),
        token_prefix: table.token.slice(0, 8),
        status: 'ACTIVE',
        image_storage_key: qrImageKey(a.venueId, table.qrCodeId),
        venue_id: a.venueId,
      },
    ]);
    // Nothing in the database contains the token itself.
    const dump = await t.db.owner.query<{ dump: string }>(
      `SELECT (SELECT coalesce(json_agg(q), '[]')::text FROM qr_codes q)
           || (SELECT coalesce(json_agg(l), '[]')::text FROM audit_logs l)
           || (SELECT coalesce(json_agg(tb), '[]')::text FROM tables tb) AS dump`,
    );
    expect(dump.rows[0]?.dump).not.toContain(table.token);
  });

  it('keeps the QR image in private storage, as a PNG, under the venue', async () => {
    const table = await createTable(admin, a.venueId);
    const stored = t.storage.objects.get(qrImageKey(a.venueId, table.qrCodeId));
    expect(stored?.contentType).toBe('image/png');
    expect(stored?.body.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
  });

  it('writes audit rows for the table and for the code, without the token', async () => {
    const response = await post(admin, { number: 'Audit 1', name: 'Kod prozora', capacity: 4 });
    const { table, qrCode } = response.body as {
      table: { id: string };
      qrCode: { id: string; url: string; tokenPrefix: string };
    };
    expect(await auditOf(table.id)).toEqual([
      {
        action: 'table.created',
        before: null,
        after: {
          number: 'Audit 1',
          name: 'Kod prozora',
          capacity: 4,
          area: null,
          active: true,
          orderingEnabled: true,
        },
        actor_user_id: a.platform.id,
        venue_id: a.venueId,
      },
    ]);
    const codeAudit = await auditOf(qrCode.id);
    expect(codeAudit).toEqual([
      {
        action: 'qr.created',
        before: null,
        after: {
          table_id: table.id,
          token_prefix: qrCode.tokenPrefix,
          subject: { table: { number: 'Audit 1', name: 'Kod prozora' } },
        },
        actor_user_id: a.platform.id,
        venue_id: a.venueId,
      },
    ]);
    expect(JSON.stringify(codeAudit)).not.toContain(tokenOfQrUrl(qrCode.url));
  });

  it('accepts every optional field', async () => {
    const response = await post(admin, {
      number: 'Šank 1',
      name: 'Šank',
      capacity: 6,
      area: 'Terasa',
      active: false,
      orderingEnabled: false,
    });
    expect(response.status).toBe(201);
    expect(response.body.table).toMatchObject({
      number: 'Šank 1',
      name: 'Šank',
      capacity: 6,
      area: 'Terasa',
      active: false,
      orderingEnabled: false,
    });
  });

  it('a number can be used by one live table of the venue only', async () => {
    const images = t.storage.objects.size;
    expect((await post(admin, { number: 'Dup' })).status).toBe(201);
    const duplicate = await post(admin, { number: 'Dup' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'table_number_taken' },
    });
    // The image prepared for the refused table was discarded.
    expect(t.storage.objects.size).toBe(images + 1);
    // Another venue may use the same number.
    expect((await post(admin, { number: 'Dup' }, b.venueId)).status).toBe(201);
  });

  it('two simultaneous creations of the same number: exactly one table', async () => {
    const images = t.storage.objects.size;
    const responses = await Promise.all([
      post(admin, { number: 'Race' }),
      post(admin, { number: 'Race' }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    const rows = await t.db.owner.query(
      `SELECT 1 FROM tables WHERE venue_id = $1 AND number = 'Race' AND deleted_at IS NULL`,
      [a.venueId],
    );
    expect(rows.rowCount).toBe(1);
    expect(t.storage.objects.size).toBe(images + 1);
  });

  it('if the image cannot be stored, nothing is created', async () => {
    const before = await t.db.owner.query(`SELECT 1 FROM tables WHERE venue_id = $1`, [a.venueId]);
    t.storage.failNextPut = true;
    const response = await post(admin, { number: 'NoImage' });
    expect(response.status).toBe(500);
    expect(response.body.error).toMatchObject({ code: 'INTERNAL_ERROR', details: {} });
    const after = await t.db.owner.query(`SELECT 1 FROM tables WHERE venue_id = $1`, [a.venueId]);
    expect(after.rowCount).toBe(before.rowCount);
    expect((await post(admin, { number: 'NoImage' })).status).toBe(201);
  });

  it.each([
    {},
    { number: '' },
    { number: 'x'.repeat(17) },
    { number: '1', capacity: 0 },
    { number: '1', capacity: '4' },
    { number: '1', active: 'yes' },
    { number: '1', venueId: 'x' },
    { number: '1', version: 5 },
    { number: '1', token: 'x'.repeat(43) },
  ])('rejects %j', async (body) => {
    expect((await post(admin, body)).status).toBe(422);
  });

  it('waiters and the owner cannot create tables', async () => {
    for (const agent of [waiter, secondWaiter, owner]) {
      const response = await post(agent, { number: 'Nope' });
      expect(response.status).toBe(403);
    }
    const rows = await t.db.owner.query(`SELECT 1 FROM tables WHERE number = 'Nope'`);
    expect(rows.rowCount).toBe(0);
  });
});

describe('GET tables', () => {
  it('every role lists the tables of its venue; no code details are included', async () => {
    const table = await createTable(admin, a.venueId, { name: 'Listed' });
    for (const agent of [owner, admin, waiter, secondWaiter]) {
      const response = await agent.get(tablesUrl());
      expect(response.status).toBe(200);
      const listed = (response.body as { id: string; hasActiveQrCode: boolean }[]).find(
        (row) => row.id === table.id,
      );
      expect(listed).toMatchObject({ name: 'Listed', hasActiveQrCode: true });
      const text = JSON.stringify(response.body);
      expect(text).not.toContain(table.token);
      expect(text).not.toContain(table.token.slice(0, 8));
      expect(text).not.toMatch(/tokenPrefix|tokenHash|imageStorageKey|qrCodes/);
    }
  });

  it('lists only the tables of the venue in the path', async () => {
    const mine = await createTable(admin, a.venueId);
    const theirs = await createTable(admin, b.venueId);
    const ids = ((await owner.get(tablesUrl())).body as { id: string }[]).map((row) => row.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(theirs.id);
  });

  it('GET one returns the version as an ETag', async () => {
    const table = await createTable(admin, a.venueId);
    const response = await getTable(waiter, table.id);
    expect(response.status).toBe(200);
    expect(response.headers.etag).toBe('"0"');
    expect(response.body).toMatchObject({ id: table.id, version: 0 });
  });

  it('a table of another venue does not exist here, whichever venue is named in the path', async () => {
    const theirs = await createTable(admin, b.venueId);
    // Own venue in the path, foreign table id: must not be found.
    expect((await getTable(owner, theirs.id)).status).toBe(404);
    expect((await patch(admin, theirs.id, { name: 'Taken over' }, '"0"')).status).toBe(404);
    expect((await remove(admin, theirs.id)).status).toBe(404);
    // Foreign venue in the path: not a member.
    expect((await getTable(owner, theirs.id, b.venueId)).status).toBe(404);
    const row = await t.db.owner.query<{ name: string | null; deleted_at: Date | null }>(
      `SELECT name, deleted_at FROM tables WHERE id = $1`,
      [theirs.id],
    );
    expect(row.rows[0]).toEqual({ name: null, deleted_at: null });
  });

  it('unknown and malformed table ids are "not found"', async () => {
    for (const id of ['0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07', 'nope', "1' OR '1'='1"]) {
      expect((await getTable(owner, encodeURIComponent(id))).status, id).toBe(404);
    }
  });
});

describe('PATCH /venues/:venueId/tables/:tableId', () => {
  it('updates fields, bumps the version, and audits exactly what changed', async () => {
    const table = await createTable(admin, a.venueId, { name: 'Before', capacity: 2 });
    const response = await patch(admin, table.id, {
      name: 'After',
      area: 'Terasa',
      capacity: 2, // unchanged
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      name: 'After',
      area: 'Terasa',
      capacity: 2,
      version: 1,
      hasActiveQrCode: true,
    });
    expect(response.headers.etag).toBe('"1"');
    expect((await auditOf(table.id)).slice(1)).toEqual([
      {
        action: 'table.updated',
        before: { name: 'Before', area: null },
        after: {
          name: 'After',
          area: 'Terasa',
          subject: { table: { number: expect.any(String) as unknown, name: 'Before' } },
        },
        actor_user_id: a.platform.id,
        venue_id: a.venueId,
      },
    ]);
  });

  it('a change that changes nothing keeps the version and writes no audit row', async () => {
    const table = await createTable(admin, a.venueId, { name: 'Same' });
    const response = await patch(admin, table.id, { name: 'Same', active: true });
    expect(response.status).toBe(200);
    expect(response.body.version).toBe(0);
    expect(await auditOf(table.id)).toHaveLength(1);
  });

  it('If-Match is required; a stale one changes nothing', async () => {
    const table = await createTable(admin, a.venueId);
    const missing = await admin
      .patch(`${tablesUrl()}/${table.id}`)
      .set(browser)
      .send({ name: 'No precondition' });
    expect(missing.status).toBe(422);
    expect(missing.body.error.details.issues).toEqual([
      { path: 'headers.if-match', message: 'required' },
    ]);

    expect((await patch(admin, table.id, { name: 'First' }, '"0"')).status).toBe(200);
    const stale = await patch(admin, table.id, { name: 'Second' }, '"0"');
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { current_version: 1 },
    });
    expect((await getTable(owner, table.id)).body.name).toBe('First');
  });

  it('two simultaneous edits based on the same read: exactly one applies', async () => {
    const table = await createTable(admin, a.venueId);
    const responses = await Promise.all([
      patch(admin, table.id, { name: 'One' }, '"0"'),
      patch(admin, table.id, { name: 'Two' }, '"0"'),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect((await getTable(owner, table.id)).body.version).toBe(1);
  });

  it('renaming to a number that is taken is refused', async () => {
    const first = await createTable(admin, a.venueId);
    const second = await createTable(admin, a.venueId);
    const response = await patch(admin, second.id, { number: first.number });
    expect(response.status).toBe(409);
    expect(response.body.error.details).toEqual({ reason: 'table_number_taken' });
    expect((await getTable(owner, second.id)).body).toMatchObject({
      number: second.number,
      version: 0,
    });
  });

  it('waiters and the owner cannot update, also not to pause ordering', async () => {
    const table = await createTable(admin, a.venueId);
    for (const agent of [waiter, secondWaiter, owner]) {
      expect((await patch(agent, table.id, { orderingEnabled: false })).status).toBe(403);
      expect((await patch(agent, table.id, { name: 'Renamed' })).status).toBe(403);
    }
    expect((await getTable(owner, table.id)).body.orderingEnabled).toBe(true);
  });

  it.each([
    {},
    { number: null },
    { capacity: 1001 },
    { version: 9 },
    { deletedAt: null },
    { venueId: 'x' },
  ])('rejects %j', async (body) => {
    const table = await createTable(admin, a.venueId);
    expect((await patch(admin, table.id, body)).status).toBe(422);
  });
});

describe('DELETE /venues/:venueId/tables/:tableId', () => {
  it('soft-deletes: the table disappears, its code and image die, the number is free again', async () => {
    const table = await createTable(admin, a.venueId, { number: 'Reuse' });
    expect((await scan(t, table.token)).status).toBe(201);
    const imageKey = qrImageKey(a.venueId, table.qrCodeId);
    expect(t.storage.objects.has(imageKey)).toBe(true);

    expect((await remove(admin, table.id)).status).toBe(204);

    expect((await getTable(owner, table.id)).status).toBe(404);
    const ids = ((await owner.get(tablesUrl())).body as { id: string }[]).map((row) => row.id);
    expect(ids).not.toContain(table.id);
    expect((await scan(t, table.token)).status).toBe(404);
    expect(t.storage.objects.has(imageKey)).toBe(false);

    const row = await t.db.owner.query<{ deleted: boolean; version: number }>(
      `SELECT deleted_at IS NOT NULL AS deleted, version FROM tables WHERE id = $1`,
      [table.id],
    );
    expect(row.rows[0]).toEqual({ deleted: true, version: 1 }); // the row stays
    const code = await t.db.owner.query(
      `SELECT status, image_storage_key FROM qr_codes WHERE id = $1`,
      [table.qrCodeId],
    );
    expect(code.rows[0]).toEqual({ status: 'REVOKED', image_storage_key: null });

    expect((await auditOf(table.id)).map((entry) => entry.action)).toEqual([
      'table.created',
      'table.deleted',
    ]);
    expect((await auditOf(table.qrCodeId)).at(-1)).toMatchObject({
      action: 'qr.revoked',
      after: { reason: 'table_deleted' },
    });

    // The number can be used again, by a new table with a new code.
    const reused = await createTable(admin, a.venueId, { number: 'Reuse' });
    expect(reused.id).not.toBe(table.id);
    expect(reused.token).not.toBe(table.token);
    // Deleting twice: it no longer exists.
    expect((await remove(admin, table.id)).status).toBe(404);
  });

  it('If-Match is required; a table that changed since it was read is not deleted', async () => {
    const table = await createTable(admin, a.venueId);
    const missing = await admin.delete(`${tablesUrl()}/${table.id}`).set(browser);
    expect(missing.status).toBe(422);
    expect(missing.body.error.details.issues).toEqual([
      { path: 'headers.if-match', message: 'required' },
    ]);
    expect((await remove(admin, table.id, a.venueId, '*')).status).toBe(422);

    // Someone renames the table; a delete based on the old read is refused.
    expect((await patch(admin, table.id, { name: 'Renamed meanwhile' })).status).toBe(200);
    const stale = await remove(admin, table.id, a.venueId, '"0"');
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { current_version: 1 },
    });
    expect((await getTable(owner, table.id)).status).toBe(200);
    expect((await scan(t, table.token)).status).toBe(201);
    expect((await remove(admin, table.id, a.venueId, '"1"')).status).toBe(204);
  });

  it('a guest who was sitting at the table loses the session', async () => {
    const table = await createTable(admin, a.venueId);
    const guest = t.request();
    expect((await scan(t, table.token, guest)).status).toBe(201);
    expect((await guest.get(`${API}/guest/session`)).status).toBe(200);
    expect((await remove(admin, table.id)).status).toBe(204);
    const after = await guest.get(`${API}/guest/session`);
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('SESSION_EXPIRED');
  });

  it('is refused while the table has an order that is not finished', async () => {
    // The fixture's own table and guest session (created directly in the database).
    const order = await insertOrder(t.db.owner, a);
    const refused = await remove(admin, a.tableId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.details).toEqual({ reason: 'table_has_open_orders' });
    expect((await getTable(owner, a.tableId)).status).toBe(200);

    expect(await transitionOrder(t.db.owner, order.orderId, 'PENDING', 'CANCELLED', 0, null)).toBe(
      1,
    );
    // An accepted order protects the table until it is delivered ("Dovršeno",
    // A-212 C), however long that takes.
    const accepted = await insertOrder(t.db.owner, a);
    expect(await transitionOrder(t.db.owner, accepted.orderId, 'PENDING', 'CONFIRMED', 0)).toBe(1);
    await t.db.owner.query(
      'UPDATE orders SET acknowledged_at = now(), version = version + 1 WHERE id = $1',
      [accepted.orderId],
    );
    expect((await remove(admin, a.tableId)).status).toBe(409);
    t.clock.advanceMinutes(240);
    // Hours later the platform administrator has signed in again (30 idle minutes, A-214).
    admin = await signIn(t, a.platform.email);
    expect((await remove(admin, a.tableId)).status).toBe(409);
    expect(await transitionOrder(t.db.owner, accepted.orderId, 'CONFIRMED', 'DELIVERED', 2)).toBe(
      1,
    );
    expect((await remove(admin, a.tableId)).status).toBe(204);
  });

  it('a failing image clean-up does not fail the request', async () => {
    const table = await createTable(admin, a.venueId);
    t.storage.failNextDelete = true;
    expect((await remove(admin, table.id)).status).toBe(204);
    expect((await scan(t, table.token)).status).toBe(404);
  });

  it('waiters and the owner cannot delete tables', async () => {
    const table = await createTable(admin, a.venueId);
    for (const agent of [waiter, secondWaiter, owner]) {
      expect((await remove(agent, table.id)).status).toBe(403);
    }
    expect((await getTable(owner, table.id)).status).toBe(200);
  });
});

describe('a venue has at most 500 live tables', () => {
  it('the 501st is refused; deleted tables do not count', async () => {
    const c = await createVenue(t, 'Cap');
    const capAdmin = await signIn(t, c.platform.email);
    const existing = await t.db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM tables WHERE venue_id = $1 AND deleted_at IS NULL`,
      [c.venueId],
    );
    const missing = 499 - Number(existing.rows[0]?.n);
    await t.db.owner.query(
      `INSERT INTO tables (id, venue_id, number)
       SELECT gen_random_uuid(), $1, 'bulk-' || g FROM generate_series(1, $2::int) AS g`,
      [c.venueId, missing],
    );
    // ...plus deleted ones, which must not count.
    await t.db.owner.query(
      `INSERT INTO tables (id, venue_id, number, deleted_at)
       SELECT gen_random_uuid(), $1, 'gone-' || g, now() FROM generate_series(1, 20) AS g`,
      [c.venueId],
    );

    const last = await createTable(capAdmin, c.venueId); // the 500th
    const images = t.storage.objects.size;
    const refused = await post(capAdmin, { number: 'one-too-many' }, c.venueId);
    expect(refused.status).toBe(409);
    expect(refused.body.error.details).toEqual({ reason: 'too_many_tables', limit: 500 });
    expect(t.storage.objects.size).toBe(images);

    expect((await remove(capAdmin, last.id, c.venueId)).status).toBe(204);
    expect((await post(capAdmin, { number: 'fits-again' }, c.venueId)).status).toBe(201);
    expect(((await capAdmin.get(tablesUrl(c.venueId))).body as unknown[]).length).toBe(500);
  });
});

describe('POST /venues/:venueId/tables/batch: "Dodaj još jedan" and "Dodaj više" (A-212)', () => {
  let counter = 0;
  const fresh = async () => {
    counter += 1;
    const v = await createVenue(t, `Batch${String(counter)}`);
    // Start from no tables: the fixture's own are removed (none has an order).
    await t.db.owner.query(`UPDATE tables SET deleted_at = now() WHERE venue_id = $1`, [v.venueId]);
    return { v, agent: await signIn(t, v.platform.email) };
  };
  const batch = (
    agent: supertest.Agent,
    venueId: string,
    body: Record<string, unknown>,
    key: string = crypto.randomUUID(),
  ) =>
    agent
      .post(`${tablesUrl(venueId)}/batch`)
      .set(browser)
      .set('Idempotency-Key', key)
      .send(body);
  const numbers = async (venueId: string) =>
    (
      await t.db.owner.query<{ number: string }>(
        `SELECT number FROM tables WHERE venue_id = $1 AND deleted_at IS NULL ORDER BY number`,
        [venueId],
      )
    ).rows.map((row) => row.number);

  it('"Dodaj još jedan" copies the table added last under the next number, with a working QR code', async () => {
    const { v, agent } = await fresh();
    expect(
      (
        await post(
          agent,
          { number: '05', name: 'Kut', capacity: 6, area: 'Terasa', orderingEnabled: false },
          v.venueId,
        )
      ).status,
    ).toBe(201);
    const made = await batch(agent, v.venueId, { kind: 'next' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.skipped).toEqual([]);
    expect(made.body.tables).toHaveLength(1);
    expect(made.body.tables[0]).toMatchObject({
      number: '06',
      name: null,
      capacity: 6,
      area: 'Terasa',
      active: true,
      orderingEnabled: false,
      awaitingFloorPlan: false,
      hasActiveQrCode: true,
    });
    // Never a QR URL in the answer (it is stored for replays).
    expect(JSON.stringify(made.body)).not.toContain('/t/');
    const code = await t.db.owner.query<{ status: string; image_storage_key: string }>(
      `SELECT status, image_storage_key FROM qr_codes WHERE table_id = $1`,
      [made.body.tables[0].id],
    );
    expect(code.rows).toHaveLength(1);
    expect(code.rows[0]?.status).toBe('ACTIVE');
    expect(t.storage.objects.has(code.rows[0]?.image_storage_key ?? '')).toBe(true);

    const audit = await auditOf(made.body.tables[0].id as string);
    expect(audit.map((row) => row.action)).toEqual(['table.created']);
    expect(audit[0]?.after).toMatchObject({ number: '06', batch: true });
  });

  it('keeps the format and takes the first free number (9 → 10, A3 → A4, 05 → 08)', async () => {
    const { v, agent } = await fresh();
    await post(agent, { number: '9' }, v.venueId);
    expect((await batch(agent, v.venueId, { kind: 'next' })).body.tables[0].number).toBe('10');

    await post(agent, { number: 'A3' }, v.venueId);
    expect((await batch(agent, v.venueId, { kind: 'next' })).body.tables[0].number).toBe('A4');

    await post(agent, { number: '06' }, v.venueId);
    await post(agent, { number: '07' }, v.venueId);
    await post(agent, { number: '05' }, v.venueId);
    expect((await batch(agent, v.venueId, { kind: 'next' })).body.tables[0].number).toBe('08');
  });

  it('with no table yet, makes table 1', async () => {
    const { v, agent } = await fresh();
    const made = await batch(agent, v.venueId, { kind: 'next' });
    expect(made.status).toBe(201);
    expect(made.body.tables[0]).toMatchObject({ number: '1', capacity: null, active: true });
  });

  it('is idempotent: the same key answers the same tables and makes none', async () => {
    const { v, agent } = await fresh();
    await post(agent, { number: '1' }, v.venueId);
    const imagesBefore = t.storage.objects.size;
    const key = crypto.randomUUID();
    const [first, second] = await Promise.all([
      batch(agent, v.venueId, { kind: 'next' }, key),
      batch(agent, v.venueId, { kind: 'next' }, key),
    ]);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.body).toEqual(first.body);
    expect([first.headers['idempotent-replayed'], second.headers['idempotent-replayed']]).toContain(
      'true',
    );
    expect(await numbers(v.venueId)).toEqual(['1', '2']);
    // Images of the replay's prepared codes are not left behind.
    expect(t.storage.objects.size).toBe(imagesBefore + 1);

    const range = { kind: 'range', from: '5', to: '6' };
    const key2 = crypto.randomUUID();
    expect((await batch(agent, v.venueId, range, key2)).status).toBe(201);
    const again = await batch(agent, v.venueId, range, key2);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(await numbers(v.venueId)).toEqual(['1', '2', '5', '6']);
    // The same key with another request is refused.
    const other = await batch(agent, v.venueId, { kind: 'range', from: '7', to: '8' }, key2);
    expect(other.status).toBe(422);
  });

  it('"Dodaj više" makes a range in its format; numbers that exist are skipped and named', async () => {
    const { v, agent } = await fresh();
    await post(agent, { number: '03' }, v.venueId);
    const made = await batch(agent, v.venueId, {
      kind: 'range',
      from: '01',
      to: '10',
      capacity: 4,
      area: 'Unutra',
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.skipped).toEqual(['03']);
    expect((made.body.tables as { number: string }[]).map((table) => table.number)).toEqual([
      '01',
      '02',
      '04',
      '05',
      '06',
      '07',
      '08',
      '09',
      '10',
    ]);
    expect(made.body.tables[0]).toMatchObject({ capacity: 4, area: 'Unutra', active: true });
    // A second, different request for the same range makes nothing new.
    const again = await batch(agent, v.venueId, { kind: 'range', from: '01', to: '10' });
    expect(again.status).toBe(201);
    expect(again.body.tables).toEqual([]);
    expect(again.body.skipped).toHaveLength(10);
  });

  it('refuses a range that is not one, or is too long', async () => {
    const { v, agent } = await fresh();
    for (const [from, to, message] of [
      ['A1', 'B3', 'range_format'],
      ['10', '1', 'range_order'],
      ['1', '51', 'range_too_many'],
    ] as const) {
      const refused = await batch(agent, v.venueId, { kind: 'range', from, to });
      expect(refused.status).toBe(422);
      expect(JSON.stringify(refused.body.error.details)).toContain(message);
    }
    expect(await numbers(v.venueId)).toEqual([]);
  });

  it('needs an Idempotency-Key and table.write; the venue in the path only', async () => {
    const { v, agent } = await fresh();
    const keyless = await agent
      .post(`${tablesUrl(v.venueId)}/batch`)
      .set(browser)
      .send({ kind: 'next' });
    expect(keyless.status).toBe(422);
    expect((await batch(waiter, a.venueId, { kind: 'next' })).status).toBe(403);
    expect((await batch(secondWaiter, a.venueId, { kind: 'next' })).status).toBe(403);
    expect((await batch(owner, a.venueId, { kind: 'next' })).status).toBe(403);
    // The owner of venue A, naming venue B.
    expect((await batch(owner, b.venueId, { kind: 'next' })).status).toBe(404);
    expect(await numbers(v.venueId)).toEqual([]);
  });
});
