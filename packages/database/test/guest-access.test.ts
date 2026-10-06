import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inContext,
  randomTokenHash,
  sqlStateOfRejection,
} from '../src/testing/index.ts';

/**
 * Phase 3 migration: the guest session lookup that follows its QR code, and
 * the triggers that make QR codes and guest sessions tamper-proof.
 *
 * Trigger rules are asserted on the OWNER pool on purpose: they must hold even
 * for the role that bypasses Row Level Security.
 */

let db: TestDatabase;
let a: VenueFixture;
let b: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('guest_access');
  a = await createVenueFixture(db.owner, 'A');
  b = await createVenueFixture(db.owner, 'B');
});

afterAll(async () => {
  await db.drop();
});

const rejected = (sql: string, params: unknown[] = []) =>
  sqlStateOfRejection(db.owner.query(sql, params));

/** A fresh table of venue A with one QR code in the given state. */
async function newCode(
  status: 'ACTIVE' | 'ROTATED' | 'REVOKED',
  graceMinutes?: number,
): Promise<{ tableId: string; qrCodeId: string; tokenHash: string }> {
  const tableId = uuidv7();
  const qrCodeId = uuidv7();
  const tokenHash = randomTokenHash();
  await db.owner.query(`INSERT INTO tables (id, venue_id, number) VALUES ($1, $2, $3)`, [
    tableId,
    a.venueId,
    tableId.slice(-12),
  ]);
  await db.owner.query(
    `INSERT INTO qr_codes (id, venue_id, table_id, token_hash, token_prefix, status, rotated_at, grace_until)
     VALUES ($1, $2, $3, $4, 'abcd1234', $5::qr_status,
             CASE WHEN $5 = 'ROTATED' THEN now() END,
             CASE WHEN $6::int IS NOT NULL THEN now() + make_interval(mins => $6::int) END)`,
    [qrCodeId, a.venueId, tableId, tokenHash, status, graceMinutes ?? null],
  );
  return { tableId, qrCodeId, tokenHash };
}

async function newSession(code: {
  tableId: string;
  qrCodeId: string;
}): Promise<{ id: string; tokenHash: string }> {
  const id = uuidv7();
  const tokenHash = randomTokenHash();
  await db.owner.query(
    `INSERT INTO guest_sessions (id, venue_id, table_id, qr_code_id, token_hash, expires_at, ip_hash)
     VALUES ($1, $2, $3, $4, $5, now() + interval '3 hours', $6)`,
    [id, a.venueId, code.tableId, code.qrCodeId, tokenHash, randomTokenHash()],
  );
  return { id, tokenHash };
}

describe('resolve_guest_session follows the QR code the session came from', () => {
  it('returns the code, its status and its grace period, live', async () => {
    const code = await newCode('ACTIVE');
    const session = await newSession(code);
    const resolve = async () =>
      (
        await db.app.query(
          `SELECT guest_session_id, venue_id, table_id, qr_code_id, session_status, qr_status,
                  qr_grace_until IS NOT NULL AS has_grace, table_active, table_ordering_enabled,
                  table_deleted, venue_status
             FROM resolve_guest_session($1)`,
          [session.tokenHash],
        )
      ).rows;

    expect(await resolve()).toEqual([
      {
        guest_session_id: session.id,
        venue_id: a.venueId,
        table_id: code.tableId,
        qr_code_id: code.qrCodeId,
        session_status: 'ACTIVE',
        qr_status: 'ACTIVE',
        has_grace: false,
        table_active: true,
        table_ordering_enabled: true,
        table_deleted: false,
        venue_status: 'ACTIVE',
      },
    ]);

    // Rotation with a grace period: visible on the very next lookup, no session row touched.
    await db.owner.query(
      `UPDATE qr_codes SET status = 'ROTATED', rotated_at = now(), grace_until = now() + interval '10 minutes'
        WHERE id = $1`,
      [code.qrCodeId],
    );
    expect((await resolve())[0]).toMatchObject({ qr_status: 'ROTATED', has_grace: true });

    await db.owner.query(
      `UPDATE qr_codes SET status = 'REVOKED', grace_until = NULL WHERE id = $1`,
      [code.qrCodeId],
    );
    expect((await resolve())[0]).toMatchObject({
      qr_status: 'REVOKED',
      has_grace: false,
      session_status: 'ACTIVE', // the row itself was never updated
    });
  });

  it('still needs no tenant context, returns at most one row and opens nothing else', async () => {
    const unknown = await db.app.query(`SELECT * FROM resolve_guest_session($1)`, [
      randomTokenHash(),
    ]);
    expect(unknown.rowCount).toBe(0);
    for (const garbage of ['', 'x', "' OR 1=1 --", a.guestSessionId, 'A'.repeat(64)]) {
      const result = await db.app.query(`SELECT * FROM resolve_guest_session($1)`, [garbage]);
      expect(result.rowCount, garbage).toBe(0);
    }
    // A QR token hash is not a session token hash.
    expect(
      (await db.app.query(`SELECT * FROM resolve_guest_session($1)`, [a.qrTokenHash])).rowCount,
    ).toBe(0);
    // The lookup does not make the tables readable without a context.
    expect((await db.app.query(`SELECT 1 FROM guest_sessions`)).rowCount).toBe(0);
    expect((await db.app.query(`SELECT 1 FROM qr_codes`)).rowCount).toBe(0);
  });

  it('is executable by the runtime role only, and is still SECURITY DEFINER with a pinned search_path', async () => {
    const result = await db.owner.query<{
      definer: boolean;
      config: string[] | null;
      public_execute: boolean;
      app_execute: boolean;
    }>(
      `SELECT p.prosecdef AS definer, p.proconfig AS config,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute,
              has_function_privilege('tableflow_app', p.oid, 'EXECUTE') AS app_execute
         FROM pg_proc p WHERE p.proname = 'resolve_guest_session'`,
    );
    expect(result.rows).toEqual([
      {
        definer: true,
        config: ['search_path=public, pg_temp'],
        public_execute: false,
        app_execute: true,
      },
    ]);
  });
});

describe('a QR code is a printed object', () => {
  it.each([
    ['token_hash', `token_hash = '${'a'.repeat(64)}'`],
    ['token_prefix', `token_prefix = 'zzzz9999'`],
    ['created_at', `created_at = created_at - interval '1 day'`],
    ['id', `id = gen_random_uuid()`],
  ])('%s never changes', async (_column, assignment) => {
    const code = await newCode('ACTIVE');
    expect(await rejected(`UPDATE qr_codes SET ${assignment} WHERE id = $1`, [code.qrCodeId])).toBe(
      E.IMMUTABLE_COLUMN,
    );
  });

  it('cannot be moved to another table, in its venue or in another one', async () => {
    const code = await newCode('ACTIVE');
    expect(
      await rejected(`UPDATE qr_codes SET table_id = $2 WHERE id = $1`, [
        code.qrCodeId,
        a.secondTableId,
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
    expect(
      await rejected(`UPDATE qr_codes SET venue_id = $2, table_id = $3 WHERE id = $1`, [
        code.qrCodeId,
        b.venueId,
        b.tableId,
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it('moves only forward: ACTIVE -> ROTATED -> REVOKED', async () => {
    const code = await newCode('ACTIVE');
    await db.owner.query(
      `UPDATE qr_codes SET status = 'ROTATED', rotated_at = now() WHERE id = $1`,
      [code.qrCodeId],
    );
    expect(
      await rejected(`UPDATE qr_codes SET status = 'ACTIVE', rotated_at = NULL WHERE id = $1`, [
        code.qrCodeId,
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);

    await db.owner.query(`UPDATE qr_codes SET status = 'REVOKED' WHERE id = $1`, [code.qrCodeId]);
    for (const back of [
      `status = 'ACTIVE', rotated_at = NULL`,
      `status = 'ROTATED'`,
      `status = 'ROTATED', grace_until = now() + interval '1 hour'`,
    ]) {
      expect(
        await rejected(`UPDATE qr_codes SET ${back} WHERE id = $1`, [code.qrCodeId]),
        back,
      ).toBe(E.IMMUTABLE_COLUMN);
    }
  });

  it('can be revoked directly, and a revoked code stays revoked', async () => {
    const code = await newCode('ACTIVE');
    await db.owner.query(`UPDATE qr_codes SET status = 'REVOKED' WHERE id = $1`, [code.qrCodeId]);
    expect(
      await rejected(`UPDATE qr_codes SET status = 'ACTIVE' WHERE id = $1`, [code.qrCodeId]),
    ).toBe(E.IMMUTABLE_COLUMN);
    // Housekeeping on a revoked code is still possible.
    await db.owner.query(`UPDATE qr_codes SET image_storage_key = NULL WHERE id = $1`, [
      code.qrCodeId,
    ]);
  });

  it('a grace period can be cut short or removed, never extended or added later', async () => {
    const withGrace = await newCode('ROTATED', 60);
    expect(
      await rejected(
        `UPDATE qr_codes SET grace_until = grace_until + interval '1 minute' WHERE id = $1`,
        [withGrace.qrCodeId],
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
    await db.owner.query(
      `UPDATE qr_codes SET grace_until = grace_until - interval '30 minutes' WHERE id = $1`,
      [withGrace.qrCodeId],
    );
    await db.owner.query(`UPDATE qr_codes SET grace_until = NULL WHERE id = $1`, [
      withGrace.qrCodeId,
    ]);

    const withoutGrace = await newCode('ROTATED');
    expect(
      await rejected(
        `UPDATE qr_codes SET grace_until = rotated_at + interval '1 hour' WHERE id = $1`,
        [withoutGrace.qrCodeId],
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
    expect(
      await rejected(
        `UPDATE qr_codes SET rotated_at = rotated_at - interval '1 hour' WHERE id = $1`,
        [withoutGrace.qrCodeId],
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it('a rotation may set a grace period of at most 24 hours', async () => {
    const code = await newCode('ACTIVE');
    expect(
      await rejected(
        `UPDATE qr_codes SET status = 'ROTATED', rotated_at = now(), grace_until = now() + interval '24 hours 1 minute'
          WHERE id = $1`,
        [code.qrCodeId],
      ),
    ).toBe(E.CHECK_VIOLATION);
    await db.owner.query(
      `UPDATE qr_codes SET status = 'ROTATED', rotated_at = now(), grace_until = now() + interval '24 hours'
        WHERE id = $1`,
      [code.qrCodeId],
    );
  });

  it('the rules hold for the runtime role inside its own venue too', async () => {
    const code = await newCode('REVOKED');
    const state = await sqlStateOfRejection(
      inContext(db.app, { venueId: a.venueId }, (client) =>
        client.query(`UPDATE qr_codes SET status = 'ACTIVE' WHERE id = $1`, [code.qrCodeId]),
      ),
    );
    expect(state).toBe(E.IMMUTABLE_COLUMN);
  });
});

describe("a guest session's code is a code of the session's own table", () => {
  const insert = (tableId: string, qrCodeId: string, venueId = a.venueId) =>
    sqlStateOfRejection(
      db.owner.query(
        `INSERT INTO guest_sessions (id, venue_id, table_id, qr_code_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')`,
        [uuidv7(), venueId, tableId, qrCodeId, randomTokenHash()],
      ),
    );

  it('refuses a session on one table with the code of another table of the same venue', async () => {
    expect(await insert(a.tableId, a.secondQrCodeId)).toBe(E.FOREIGN_KEY_VIOLATION);
    expect(await insert(a.secondTableId, a.qrCodeId)).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  it('refuses the code or the table of another venue', async () => {
    expect(await insert(a.tableId, b.qrCodeId)).toBe(E.FOREIGN_KEY_VIOLATION);
    expect(await insert(b.tableId, a.qrCodeId)).toBe(E.FOREIGN_KEY_VIOLATION);
    expect(await insert(b.tableId, b.qrCodeId, a.venueId)).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  it('accepts the matching pair', async () => {
    for (const [tableId, qrCodeId] of [
      [a.tableId, a.qrCodeId],
      [a.secondTableId, a.secondQrCodeId],
    ] as const) {
      const inserted = await db.owner.query(
        `INSERT INTO guest_sessions (id, venue_id, table_id, qr_code_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')`,
        [uuidv7(), a.venueId, tableId, qrCodeId, randomTokenHash()],
      );
      expect(inserted.rowCount).toBe(1);
    }
  });

  it('a code cannot be deleted while a session refers to it', async () => {
    const code = await newCode('REVOKED');
    await newSession(code);
    expect(await rejected(`DELETE FROM qr_codes WHERE id = $1`, [code.qrCodeId])).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );
  });
});

describe('a guest session is what it was created as', () => {
  it.each([
    ['token_hash', `token_hash = '${'b'.repeat(64)}'`],
    ['created_at', `created_at = created_at - interval '1 day'`],
    ['id', `id = gen_random_uuid()`],
  ])('%s never changes', async (_column, assignment) => {
    const session = await newSession(await newCode('ACTIVE'));
    expect(
      await rejected(`UPDATE guest_sessions SET ${assignment} WHERE id = $1`, [session.id]),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it('cannot move to another table or another QR code', async () => {
    const session = await newSession(await newCode('ACTIVE'));
    expect(
      await rejected(`UPDATE guest_sessions SET table_id = $2, qr_code_id = $3 WHERE id = $1`, [
        session.id,
        a.secondTableId,
        a.secondQrCodeId,
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
    const other = await newCode('ACTIVE');
    expect(
      await rejected(`UPDATE guest_sessions SET qr_code_id = $2 WHERE id = $1`, [
        session.id,
        other.qrCodeId,
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it('cannot be extended, only shortened', async () => {
    const session = await newSession(await newCode('ACTIVE'));
    expect(
      await rejected(
        `UPDATE guest_sessions SET expires_at = expires_at + interval '1 second' WHERE id = $1`,
        [session.id],
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
    await db.owner.query(
      `UPDATE guest_sessions SET expires_at = expires_at - interval '1 hour', last_seen_at = now() WHERE id = $1`,
      [session.id],
    );
  });

  it.each(['EXPIRED', 'REVOKED'])('once %s it never becomes ACTIVE again', async (ended) => {
    const session = await newSession(await newCode('ACTIVE'));
    await db.owner.query(
      `UPDATE guest_sessions SET status = $2::guest_session_status WHERE id = $1`,
      [session.id, ended],
    );
    for (const next of ['ACTIVE', ended === 'EXPIRED' ? 'REVOKED' : 'EXPIRED']) {
      expect(
        await rejected(
          `UPDATE guest_sessions SET status = $2::guest_session_status WHERE id = $1`,
          [session.id, next],
        ),
        next,
      ).toBe(E.IMMUTABLE_COLUMN);
    }
    // An ended session can still be anonymised.
    await db.owner.query(`UPDATE guest_sessions SET ip_hash = NULL WHERE id = $1`, [session.id]);
  });

  it('the IP hash can be erased (retention) but never replaced', async () => {
    const session = await newSession(await newCode('ACTIVE'));
    expect(
      await rejected(`UPDATE guest_sessions SET ip_hash = $2 WHERE id = $1`, [
        session.id,
        randomTokenHash(),
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
    await db.owner.query(`UPDATE guest_sessions SET ip_hash = NULL WHERE id = $1`, [session.id]);
    expect(
      await rejected(`UPDATE guest_sessions SET ip_hash = $2 WHERE id = $1`, [
        session.id,
        randomTokenHash(),
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it('the runtime role can revoke a session of its venue and cannot revive it', async () => {
    const session = await newSession(await newCode('ACTIVE'));
    await inContext(db.app, { venueId: a.venueId }, (client) =>
      client.query(`UPDATE guest_sessions SET status = 'REVOKED' WHERE id = $1`, [session.id]),
    );
    const state = await sqlStateOfRejection(
      inContext(db.app, { venueId: a.venueId }, (client) =>
        client.query(`UPDATE guest_sessions SET status = 'ACTIVE' WHERE id = $1`, [session.id]),
      ),
    );
    expect(state).toBe(E.IMMUTABLE_COLUMN);
    // Another venue's context does not even see the row.
    const foreign = await inContext(db.app, { venueId: b.venueId }, (client) =>
      client.query(`UPDATE guest_sessions SET status = 'REVOKED' WHERE id = $1`, [
        a.guestSessionId,
      ]),
    );
    expect(foreign.rowCount).toBe(0);
  });
});
