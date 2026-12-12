import type supertest from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../src/common/security/tokens.ts';
import { Db } from '../src/infra/db/db.service.ts';
import { qrImageKey } from '../src/infra/storage/storage-provider.ts';
import {
  API,
  type CreatedTable,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTable,
  createTestApp,
  createUser,
  createVenue,
  deleteTable,
  revokeQr,
  rotateQr,
  scan,
  signIn,
  tokenOfQrUrl,
  waitForBlockedStatement,
} from './support/harness.ts';

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let owner: supertest.Agent;
let admin: supertest.Agent;
let waiter: supertest.Agent;
let secondWaiter: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'qr' });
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

const qrUrlOf = (tableId: string, venueId = a.venueId) =>
  `${API}/venues/${venueId}/tables/${tableId}/qr`;
const rotate = (
  agent: supertest.Agent,
  tableId: string,
  body: Record<string, unknown> = {},
  venueId = a.venueId,
  ifMatch?: string,
) => rotateQr(agent, venueId, tableId, body, ifMatch);
const revoke = (agent: supertest.Agent, tableId: string, venueId = a.venueId, ifMatch?: string) =>
  revokeQr(agent, venueId, tableId, ifMatch);
const image = (agent: supertest.Agent, tableId: string, venueId = a.venueId) =>
  agent
    .get(`${qrUrlOf(tableId, venueId)}/image`)
    .buffer(true)
    .parse((res, callback) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        callback(null, Buffer.concat(chunks));
      });
    });

const codesOf = async (tableId: string) =>
  (
    await t.db.owner.query<{
      id: string;
      status: string;
      rotated: boolean;
      grace_minutes: number | null;
      image_storage_key: string | null;
    }>(
      `SELECT id, status, rotated_at IS NOT NULL AS rotated,
              round(extract(epoch FROM grace_until - rotated_at) / 60)::int AS grace_minutes,
              image_storage_key
         FROM qr_codes WHERE table_id = $1 ORDER BY id`,
      [tableId],
    )
  ).rows;

/** A guest who has scanned the table's code. */
async function seatedGuest(table: CreatedTable): Promise<supertest.Agent> {
  const guest = t.request();
  expect((await scan(t, table.token, guest)).status).toBe(201);
  return guest;
}
const guestStatus = async (guest: supertest.Agent) =>
  (await guest.get(`${API}/guest/session`)).status;

describe('GET .../qr', () => {
  it('shows the working code of a table to the owner and the platform, never the token', async () => {
    const table = await createTable(admin, a.venueId);
    for (const agent of [owner, admin]) {
      const response = await agent.get(qrUrlOf(table.id));
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        active: {
          id: table.qrCodeId,
          tokenPrefix: table.token.slice(0, 8),
          status: 'ACTIVE',
          createdAt: expect.any(String) as string,
          rotatedAt: null,
          graceUntil: null,
          hasImage: true,
        },
        inGrace: [],
      });
    }
  });

  it('waiters cannot see, rotate, revoke or download codes; the owner cannot rotate or revoke (A-213)', async () => {
    const table = await createTable(admin, a.venueId);
    for (const agent of [waiter, secondWaiter]) {
      expect((await agent.get(qrUrlOf(table.id))).status).toBe(403);
      expect((await rotate(agent, table.id)).status).toBe(403);
      expect((await revoke(agent, table.id)).status).toBe(403);
      expect((await agent.get(`${qrUrlOf(table.id)}/image`)).status).toBe(403);
    }
    expect((await owner.get(`${qrUrlOf(table.id)}/image`)).status).toBe(200);
    expect((await rotate(owner, table.id)).status).toBe(403);
    expect((await revoke(owner, table.id)).status).toBe(403);
    expect((await scan(t, table.token)).status).toBe(201); // untouched
  });

  it('a table of another venue has no codes here', async () => {
    const theirs = await createTable(admin, b.venueId);
    expect((await owner.get(qrUrlOf(theirs.id))).status).toBe(404);
    expect((await rotate(admin, theirs.id)).status).toBe(404);
    expect((await revoke(admin, theirs.id)).status).toBe(404);
    expect((await owner.get(`${qrUrlOf(theirs.id)}/image`)).status).toBe(404);
    expect((await owner.get(qrUrlOf(theirs.id, b.venueId))).status).toBe(404);
    expect((await scan(t, theirs.token)).status).toBe(201); // untouched
    expect(await codesOf(theirs.id)).toHaveLength(1);
  });
});

describe('GET .../qr/image', () => {
  it('downloads the stored PNG as an attachment that is never cached', async () => {
    const table = await createTable(admin, a.venueId, { number: 'Šank 1/2' });
    const response = await image(admin, table.id);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('image/png');
    expect(response.headers['content-disposition']).toBe('attachment; filename="qr-Sank-1-2.png"');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    const stored = t.storage.objects.get(qrImageKey(a.venueId, table.qrCodeId));
    expect((response.body as Buffer).equals(stored?.body ?? Buffer.alloc(0))).toBe(true);
    expect(Number(response.headers['content-length'])).toBe(stored?.body.length);
  });

  it('Croatian letters stay readable in the file name', async () => {
    const table = await createTable(admin, a.venueId, { number: 'Čđšžć ĐŠ' });
    expect((await image(owner, table.id)).headers['content-disposition']).toBe(
      'attachment; filename="qr-Cdszc-DS.png"',
    );
  });

  it('a table number without any ASCII letter or digit still gets a file name', async () => {
    const table = await createTable(admin, a.venueId, { number: '№ ½ ★' });
    expect((await image(owner, table.id)).headers['content-disposition']).toBe(
      'attachment; filename="qr-table.png"',
    );
  });

  it('answers 404 when the table has no working code, and when storage lost the object', async () => {
    const table = await createTable(admin, a.venueId);
    t.storage.objects.delete(qrImageKey(a.venueId, table.qrCodeId));
    const lost = await owner.get(`${qrUrlOf(table.id)}/image`);
    expect(lost.status).toBe(404);
    expect(lost.body.error.details).toEqual({ reason: 'qr_image_missing' });

    expect((await revoke(admin, table.id)).status).toBe(204);
    const none = await owner.get(`${qrUrlOf(table.id)}/image`);
    expect(none.status).toBe(404);
    expect(none.body.error.details).toEqual({});
  });
});

describe('POST .../qr/rotate', () => {
  it('issues a new code; the printed one stops working at once', async () => {
    const table = await createTable(admin, a.venueId);
    const oldImage = qrImageKey(a.venueId, table.qrCodeId);

    const response = await rotate(admin, table.id);
    expect(response.status).toBe(201);
    const fresh = response.body as { id: string; url: string; tokenPrefix: string };
    const newToken = tokenOfQrUrl(fresh.url);
    expect(newToken).not.toBe(table.token);
    expect(response.body).toMatchObject({
      status: 'ACTIVE',
      rotatedAt: null,
      graceUntil: null,
      hasImage: true,
      tokenPrefix: newToken.slice(0, 8),
    });

    const invalid = await scan(t, table.token);
    expect(invalid.status).toBe(404);
    expect(invalid.body.error.code).toBe('QR_INVALID');
    expect((await scan(t, newToken)).status).toBe(201);

    expect(await codesOf(table.id)).toEqual([
      {
        id: table.qrCodeId,
        status: 'ROTATED',
        rotated: true,
        grace_minutes: null,
        image_storage_key: null,
      },
      {
        id: fresh.id,
        status: 'ACTIVE',
        rotated: false,
        grace_minutes: null,
        image_storage_key: qrImageKey(a.venueId, fresh.id),
      },
    ]);
    // The old image (which contains the dead token) is gone; the new one is there.
    expect(t.storage.objects.has(oldImage)).toBe(false);
    expect(t.storage.objects.has(qrImageKey(a.venueId, fresh.id))).toBe(true);
    expect((await owner.get(qrUrlOf(table.id))).body.active.id).toBe(fresh.id);
  });

  it('ends the guest sessions of the old code immediately', async () => {
    const table = await createTable(admin, a.venueId);
    const guest = await seatedGuest(table);
    expect(await guestStatus(guest)).toBe(200);

    expect((await rotate(admin, table.id)).status).toBe(201);

    const after = await guest.get(`${API}/guest/session`);
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('SESSION_EXPIRED');
    expect(String(after.headers['set-cookie'])).toMatch(/tf_guest=;/); // cookie cleared
  });

  it('with a grace period the old code and its sessions keep working until it ends', async () => {
    // Guest sessions here outlive the grace period (A-213: 10 idle minutes by default).
    await t.db.owner.query(`UPDATE venues SET guest_session_idle_minutes = 60 WHERE id = $1`, [
      a.venueId,
    ]);
    const table = await createTable(admin, a.venueId);
    const seatedBefore = await seatedGuest(table);

    const response = await rotate(admin, table.id, { graceMinutes: 30 });
    expect(response.status).toBe(201);
    const newToken = tokenOfQrUrl((response.body as { url: string }).url);
    expect((await codesOf(table.id))[0]).toMatchObject({ status: 'ROTATED', grace_minutes: 30 });

    const listed = await owner.get(qrUrlOf(table.id));
    expect(listed.body.inGrace).toMatchObject([
      { id: table.qrCodeId, status: 'ROTATED', hasImage: false },
    ]);
    expect(listed.body.inGrace[0].graceUntil).not.toBeNull();

    // During the grace period both codes work.
    expect(await guestStatus(seatedBefore)).toBe(200);
    const scannedOldDuringGrace = t.request();
    expect((await scan(t, table.token, scannedOldDuringGrace)).status).toBe(201);
    expect((await scan(t, newToken)).status).toBe(201);

    t.clock.advanceMinutes(29);
    expect(await guestStatus(seatedBefore)).toBe(200);
    expect((await scan(t, table.token)).status).toBe(201);

    t.clock.advanceMinutes(2);
    expect((await scan(t, table.token)).status).toBe(404);
    expect(await guestStatus(seatedBefore)).toBe(401);
    expect(await guestStatus(scannedOldDuringGrace)).toBe(401);
    expect((await scan(t, newToken)).status).toBe(201);
    expect((await owner.get(qrUrlOf(table.id))).body.inGrace).toEqual([]);
    await t.db.owner.query(`UPDATE venues SET guest_session_idle_minutes = 10 WHERE id = $1`, [
      a.venueId,
    ]);
  });

  it('"rotate now" also ends older codes that were still inside a grace period', async () => {
    const table = await createTable(admin, a.venueId);
    const second = tokenOfQrUrl(
      ((await rotate(admin, table.id, { graceMinutes: 600 })).body as { url: string }).url,
    );
    const third = tokenOfQrUrl(
      ((await rotate(admin, table.id, { graceMinutes: 600 })).body as { url: string }).url,
    );
    for (const token of [table.token, second, third]) {
      expect((await scan(t, token)).status).toBe(201);
    }

    const final = tokenOfQrUrl(((await rotate(admin, table.id)).body as { url: string }).url);
    for (const token of [table.token, second, third]) {
      expect((await scan(t, token)).status, token.slice(0, 8)).toBe(404);
    }
    expect((await scan(t, final)).status).toBe(201);
    expect((await codesOf(table.id)).map((code) => code.status)).toEqual([
      'REVOKED',
      'REVOKED',
      'ROTATED',
      'ACTIVE',
    ]);
  });

  it('a later rotation with a grace period leaves earlier grace periods alone', async () => {
    const table = await createTable(admin, a.venueId);
    await rotate(admin, table.id, { graceMinutes: 60 });
    await rotate(admin, table.id, { graceMinutes: 10 });
    expect((await scan(t, table.token)).status).toBe(201); // first code: 60 minutes
    expect((await owner.get(qrUrlOf(table.id))).body.inGrace).toHaveLength(2);
  });

  it.each([{ graceMinutes: 1441 }, { graceMinutes: -1 }, { graceMinutes: 1.5 }, { token: 'x' }])(
    'rejects %j and changes nothing',
    async (body) => {
      const table = await createTable(admin, a.venueId);
      expect((await rotate(admin, table.id, body)).status).toBe(422);
      expect(await codesOf(table.id)).toHaveLength(1);
      expect((await scan(t, table.token)).status).toBe(201);
    },
  );

  it('accepts the maximum grace period of exactly 24 hours', async () => {
    const table = await createTable(admin, a.venueId);
    expect((await rotate(admin, table.id, { graceMinutes: 1440 })).status).toBe(201);
    expect((await codesOf(table.id))[0]).toMatchObject({ grace_minutes: 1440 });
  });

  it('two simultaneous rotations of the code both people are looking at: exactly one happens', async () => {
    const table = await createTable(admin, a.venueId);
    const seen = `"${table.qrCodeId}"`;
    const responses = await Promise.all([
      rotate(admin, table.id, {}, a.venueId, seen),
      rotate(admin, table.id, {}, a.venueId, seen),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    const refused = responses.find((response) => response.status === 409);
    expect(refused?.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { reason: 'qr_code_changed' },
    });

    const codes = await codesOf(table.id);
    expect(codes.map((code) => code.status)).toEqual(['ROTATED', 'ACTIVE']);
    const winner = responses.find((response) => response.status === 201);
    expect((await scan(t, tokenOfQrUrl((winner?.body as { url: string }).url))).status).toBe(201);
    expect((await scan(t, table.token)).status).toBe(404);
    // Exactly one image is left: the one of the working code (the loser's was discarded).
    const active = codes.find((code) => code.status === 'ACTIVE');
    expect(
      [...t.storage.objects.keys()].filter(
        (key) =>
          key.startsWith(`venues/${a.venueId}/qr/`) && codes.some((code) => key.includes(code.id)),
      ),
    ).toEqual([qrImageKey(a.venueId, active?.id ?? '')]);
  });

  it('two rotations that really overlap are serialised: one wins, the other sees the new state', async () => {
    const table = await createTable(admin, a.venueId);
    const seen = `"${table.qrCodeId}"`;
    // Hold the row of the current code, so both rotations are parked inside
    // their transactions at the same time: one on this row, the other behind
    // the first on the table lock. Without that table lock both would have
    // checked the same ACTIVE code and the second would crash on the unique index.
    const blocker = await t.db.owner.connect();
    let pending: Promise<supertest.Response[]> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT 1 FROM qr_codes WHERE id = $1 FOR UPDATE`, [table.qrCodeId]);
      pending = Promise.all([
        rotate(admin, table.id, {}, a.venueId, seen).then((response) => response),
        rotate(admin, table.id, {}, a.venueId, seen).then((response) => response),
      ]);
      await waitForBlockedStatement(t, 2);
      await blocker.query('COMMIT');
      const responses = await pending;
      expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
      await pending?.catch(() => undefined);
    }
    expect((await codesOf(table.id)).map((code) => code.status)).toEqual(['ROTATED', 'ACTIVE']);
  });

  it('if the new image cannot be stored, the old code keeps working', async () => {
    const table = await createTable(admin, a.venueId);
    t.storage.failNextPut = true;
    expect((await rotate(admin, table.id)).status).toBe(500);
    expect(await codesOf(table.id)).toMatchObject([{ id: table.qrCodeId, status: 'ACTIVE' }]);
    expect((await scan(t, table.token)).status).toBe(201);
    expect(t.storage.objects.has(qrImageKey(a.venueId, table.qrCodeId))).toBe(true);
  });

  it('if the old image cannot be deleted, the rotation still succeeds', async () => {
    const table = await createTable(admin, a.venueId);
    t.storage.failNextDelete = true;
    expect((await rotate(admin, table.id)).status).toBe(201);
    expect((await scan(t, table.token)).status).toBe(404);
  });

  it('rotating an unknown or deleted table creates nothing and leaves no image behind', async () => {
    const table = await createTable(admin, a.venueId);
    expect((await deleteTable(admin, a.venueId, table.id)).status).toBe(204);
    const images = t.storage.objects.size;
    for (const id of [table.id, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07']) {
      expect((await rotate(admin, id)).status).toBe(404);
    }
    expect(t.storage.objects.size).toBe(images);
    expect(await codesOf(table.id)).toHaveLength(1);
  });

  it('is audited with prefixes only: no token, no hash', async () => {
    const table = await createTable(admin, a.venueId);
    const response = await rotate(admin, table.id, { graceMinutes: 15 });
    const fresh = response.body as { id: string; url: string; tokenPrefix: string };
    const audit = await t.db.owner.query(
      `SELECT action, before, after, actor_user_id FROM audit_logs WHERE entity_id = $1`,
      [fresh.id],
    );
    expect(audit.rows).toEqual([
      {
        action: 'qr.rotated',
        before: {
          table_id: table.id,
          qr_code_id: table.qrCodeId,
          token_prefix: table.token.slice(0, 8),
        },
        after: {
          token_prefix: fresh.tokenPrefix,
          grace_minutes: 15,
          older_codes_ended: 0,
          subject: { table: { number: table.number, name: null } },
        },
        actor_user_id: a.platform.id,
      },
    ]);
    const everything = await t.db.owner.query<{ dump: string }>(
      `SELECT coalesce(json_agg(l), '[]')::text AS dump FROM audit_logs l`,
    );
    for (const secret of [table.token, tokenOfQrUrl(fresh.url), sha256Hex(table.token)]) {
      expect(everything.rows[0]?.dump).not.toContain(secret);
    }
  });
});

describe('a rotation whose commit succeeded but whose answer was lost', () => {
  it('keeps the image of the code that now works (it could never be rendered again)', async () => {
    const table = await createTable(admin, a.venueId);
    const db = t.app.get(Db);
    const original = db.run.bind(db);
    let failed = false;
    // The venue transaction of the rotation commits, and then "the connection drops".
    // (Only the rotation's transaction answers with a list: the image keys.)
    const spy = vi.spyOn(db, 'run').mockImplementation(async (context, fn) => {
      const result = await original(context, fn);
      if (
        !failed &&
        context.venueId !== undefined &&
        context.userId !== undefined &&
        Array.isArray(result)
      ) {
        failed = true;
        throw new Error('connection lost after commit');
      }
      return result;
    });
    let response: supertest.Response;
    try {
      response = await rotate(admin, table.id, {}, a.venueId, `"${table.qrCodeId}"`);
    } finally {
      spy.mockRestore();
    }
    expect(failed).toBe(true);
    expect(response.status).toBe(500);

    // The rotation did happen: the old code is dead and a new one is ACTIVE...
    const codes = await codesOf(table.id);
    expect(codes.map((code) => code.status)).toEqual(['ROTATED', 'ACTIVE']);
    expect((await scan(t, table.token)).status).toBe(404);
    // ...and its image was NOT thrown away, so it can still be printed.
    const active = codes[1];
    expect(t.storage.objects.has(qrImageKey(a.venueId, active?.id ?? ''))).toBe(true);
    const download = await owner.get(`${qrUrlOf(table.id)}/image`);
    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toBe('image/png');
  });
});

describe('a role that was taken away while the request was in flight', () => {
  it('cannot be used for one last change to tables or codes', async () => {
    const table = await createTable(admin, a.venueId);
    const extra = await createUser(t, 'demoted-midflight@example.test', 'Platforma', {
      platformAdmin: true,
    });
    const agent = await signIn(t, extra.email);
    const seen = `"${table.qrCodeId}"`;

    // A change of the venue is in flight (it holds the venue row). The
    // platform administrator's requests pass the guard, then wait for that row.
    const blocker = await t.db.owner.connect();
    let pending: Promise<supertest.Response[]> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT 1 FROM venues WHERE id = $1 FOR UPDATE`, [a.venueId]);
      pending = Promise.all([
        rotate(agent, table.id, {}, a.venueId, seen).then((response) => response),
        revoke(agent, table.id, a.venueId, seen).then((response) => response),
        agent
          .patch(`${API}/venues/${a.venueId}/tables/${table.id}`)
          .set(browser)
          .set('If-Match', '"0"')
          .send({ name: 'Last change' })
          .then((response) => response),
        agent
          .delete(`${API}/venues/${a.venueId}/tables/${table.id}`)
          .set(browser)
          .set('If-Match', '"0"')
          .then((response) => response),
        agent
          .post(`${API}/venues/${a.venueId}/tables`)
          .set(browser)
          .send({ number: 'Last table' })
          .then((response) => response),
      ]);
      await waitForBlockedStatement(t, 5);
      await blocker.query(`UPDATE users SET is_platform_admin = false WHERE id = $1`, [extra.id]);
      await blocker.query('COMMIT');

      for (const response of await pending) {
        expect(response.status).toBe(403);
      }
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
      await pending?.catch(() => undefined);
    }
    // Nothing happened.
    expect(await codesOf(table.id)).toMatchObject([{ id: table.qrCodeId, status: 'ACTIVE' }]);
    const row = await t.db.owner.query(
      `SELECT name, deleted_at, version FROM tables WHERE id = $1`,
      [table.id],
    );
    expect(row.rows[0]).toEqual({ name: null, deleted_at: null, version: 0 });
    expect(
      (await t.db.owner.query(`SELECT 1 FROM tables WHERE number = 'Last table'`)).rowCount,
    ).toBe(0);
    expect((await scan(t, table.token)).status).toBe(201);
  });
});

describe('If-Match on QR operations', () => {
  it('GET .../qr returns the active code as the ETag; rotate answers with the new one', async () => {
    const table = await createTable(admin, a.venueId);
    const read = await owner.get(qrUrlOf(table.id));
    expect(read.headers.etag).toBe(`"${table.qrCodeId}"`);
    const rotated = await rotate(admin, table.id);
    expect(rotated.headers.etag).toBe(`"${(rotated.body as { id: string }).id}"`);
    expect((await revoke(admin, table.id)).status).toBe(204);
    expect((await owner.get(qrUrlOf(table.id))).headers.etag).toBe('"none"');
  });

  it('rotate and revoke need If-Match naming exactly one code (or "none")', async () => {
    const table = await createTable(admin, a.venueId);
    const bare = [
      admin
        .post(`${qrUrlOf(table.id)}/rotate`)
        .set(browser)
        .send({}),
      admin.delete(qrUrlOf(table.id)).set(browser),
    ];
    for (const request of bare) {
      const response = await request;
      expect(response.status).toBe(422);
      expect(response.body.error.details.issues).toEqual([
        { path: 'headers.if-match', message: 'required' },
      ]);
    }
    for (const header of ['*', '"0"', `W/"${table.qrCodeId}"`, table.qrCodeId, '"NONE"', '""']) {
      expect((await rotate(admin, table.id, {}, a.venueId, header)).status, header).toBe(422);
      expect((await revoke(admin, table.id, a.venueId, header)).status, header).toBe(422);
    }
    expect(await codesOf(table.id)).toMatchObject([{ id: table.qrCodeId, status: 'ACTIVE' }]);
  });

  it('a double click does not rotate twice: the second request names a code that is gone', async () => {
    const table = await createTable(admin, a.venueId);
    const seen = `"${table.qrCodeId}"`;
    const first = await rotate(admin, table.id, {}, a.venueId, seen);
    expect(first.status).toBe(201);
    const second = await rotate(admin, table.id, {}, a.venueId, seen);
    expect(second.status).toBe(409);
    expect(second.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { reason: 'qr_code_changed' },
    });
    // The code issued by the first click (perhaps already at the printer) still works.
    expect((await scan(t, tokenOfQrUrl((first.body as { url: string }).url))).status).toBe(201);
    expect(await codesOf(table.id)).toHaveLength(2);
    // No image was left behind by the refused request.
    expect(
      [...t.storage.objects.keys()].filter((key) =>
        key.endsWith(`${(first.body as { id: string }).id}.png`),
      ),
    ).toHaveLength(1);
  });

  it('revoking with a stale view is refused; "none" on a table that has a code too', async () => {
    const table = await createTable(admin, a.venueId);
    await rotate(admin, table.id);
    const stale = await revoke(admin, table.id, a.venueId, `"${table.qrCodeId}"`);
    expect(stale.status).toBe(409);
    expect(stale.body.error.details).toEqual({ reason: 'qr_code_changed' });
    expect((await revoke(admin, table.id, a.venueId, '"none"')).status).toBe(409);
    expect((await owner.get(qrUrlOf(table.id))).body.active).not.toBeNull();
  });
});

describe('DELETE .../qr (revoke)', () => {
  it('ends every working code of the table and its guest sessions; rotate issues a new one', async () => {
    const table = await createTable(admin, a.venueId);
    const second = tokenOfQrUrl(
      ((await rotate(admin, table.id, { graceMinutes: 120 })).body as { url: string }).url,
    );
    const guestOld = await seatedGuest(table);
    const guestNew = t.request();
    expect((await scan(t, second, guestNew)).status).toBe(201);

    expect((await revoke(admin, table.id)).status).toBe(204);

    for (const token of [table.token, second]) expect((await scan(t, token)).status).toBe(404);
    expect(await guestStatus(guestOld)).toBe(401);
    expect(await guestStatus(guestNew)).toBe(401);
    expect((await codesOf(table.id)).map((code) => [code.status, code.image_storage_key])).toEqual([
      ['REVOKED', null],
      ['REVOKED', null],
    ]);
    expect((await owner.get(qrUrlOf(table.id))).body).toEqual({ active: null, inGrace: [] });
    expect(
      (await owner.get(`${API}/venues/${a.venueId}/tables/${table.id}`)).body.hasActiveQrCode,
    ).toBe(false);

    // Nothing left to revoke.
    const again = await revoke(admin, table.id);
    expect(again.status).toBe(409);
    expect(again.body.error.details).toEqual({ reason: 'no_working_qr_code' });

    // A revoked code never comes back; a new one can be issued.
    const reissued = await rotate(admin, table.id);
    expect(reissued.status).toBe(201);
    expect((await scan(t, tokenOfQrUrl((reissued.body as { url: string }).url))).status).toBe(201);
    expect((await scan(t, table.token)).status).toBe(404);

    const audit = await t.db.owner.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at, id`,
      [table.qrCodeId],
    );
    expect(audit.rows.map((row) => row.action)).toEqual(['qr.created', 'qr.revoked']);
  });
});

describe('rate limiting of QR generation', () => {
  // In a hook, not in the test: starting and closing an app takes up to 25 s
  // when the whole suite runs, the test itself about 1 s.
  let limited: TestApp;

  beforeAll(async () => {
    limited = await createTestApp({
      database: 'qr_rate',
      rateLimits: { qrGeneratePerUser: { limit: 3, windowSeconds: 3600 } },
    });
  });

  afterAll(async () => {
    await limited.close();
  });

  it('limits how many codes one person can generate', async () => {
    const venue = await createVenue(limited, 'A');
    const agent = await signIn(limited, venue.platform.email);
    const colleague = await createUser(limited, 'second-platform@example.test', 'Platforma', {
      platformAdmin: true,
    });
    const other = await signIn(limited, colleague.email);
    const table = await createTable(agent, venue.venueId); // 1
    const rotateHere = (who: supertest.Agent) => rotateQr(who, venue.venueId, table.id);
    expect((await rotateHere(agent)).status).toBe(201); // 2
    expect((await rotateHere(agent)).status).toBe(201); // 3
    const refused = await rotateHere(agent);
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('RATE_LIMITED');
    // Creating a table counts against the same budget; a colleague has their own.
    expect(
      (
        await agent
          .post(`${API}/venues/${venue.venueId}/tables`)
          .set(browser)
          .send({ number: 'limited' })
      ).status,
    ).toBe(429);
    expect((await rotateHere(other)).status).toBe(201);
  });
});
