import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inContext,
  inRolledBackContext,
  insertPendingMediaAsset,
  insertReadyMediaAsset,
  sqlStateOfRejection,
} from '../src/testing/index.ts';

/**
 * Phase 4 migration: the life of a media asset, the image of a product, and
 * modifiers that stay in their group.
 */

let db: TestDatabase;
let a: VenueFixture;
let b: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('menu_integrity');
  a = await createVenueFixture(db.owner, 'A');
  b = await createVenueFixture(db.owner, 'B');
});

afterAll(async () => {
  await db.drop();
});

const rejected = (sql: string, params: unknown[] = []) =>
  sqlStateOfRejection(db.owner.query(sql, params));

async function newAsset(
  status: 'PENDING' | 'READY' | 'REJECTED',
  venueId = a.venueId,
): Promise<string> {
  if (status === 'READY') return insertReadyMediaAsset(db.owner, venueId);
  const id = await insertPendingMediaAsset(db.owner, venueId);
  if (status === 'REJECTED') {
    await db.owner.query(`UPDATE media_assets SET status = 'REJECTED' WHERE id = $1`, [id]);
  }
  return id;
}

const uploadKeyOf = (venueId: string, id: string) => `uploads/venues/${venueId}/${id}`;
const mediaKeyOf = (venueId: string, id: string) => `venues/${venueId}/media/${id}.webp`;

/** The PENDING -> READY transition with one thing changed from the valid one. */
const makeReady = (id: string, overrides: { key?: string; contentType?: string } = {}) =>
  db.owner.query(
    `UPDATE media_assets
        SET status = 'READY', storage_key = $2, content_type = $3, size_bytes = 999,
            width = 1600, height = 1200
      WHERE id = $1`,
    [id, overrides.key ?? mediaKeyOf(a.venueId, id), overrides.contentType ?? 'image/webp'],
  );

async function newProduct(imageId: string | null, venueId = a.venueId): Promise<string> {
  const id = uuidv7();
  await db.owner.query(
    `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross, image_id)
     VALUES ($1, $2, $3, '{"hr":"Proizvod"}', 100, $4)`,
    [id, venueId, venueId === a.venueId ? a.categoryId : b.categoryId, imageId],
  );
  return id;
}

describe('a media asset has a one-way life', () => {
  it('PENDING becomes READY (with its final key, type, size and dimensions) or REJECTED', async () => {
    const ready = await newAsset('PENDING');
    await makeReady(ready);
    const row = await db.owner.query<{ status: string; storage_key: string }>(
      'SELECT status, storage_key FROM media_assets WHERE id = $1',
      [ready],
    );
    expect(row.rows[0]).toEqual({ status: 'READY', storage_key: mediaKeyOf(a.venueId, ready) });
    const rejectedAsset = await newAsset('PENDING');
    await db.owner.query(`UPDATE media_assets SET status = 'REJECTED' WHERE id = $1`, [
      rejectedAsset,
    ]);
  });

  it('READY needs dimensions', async () => {
    const asset = await newAsset('PENDING');
    expect(
      await rejected(
        `UPDATE media_assets SET status = 'READY', storage_key = $2, content_type = 'image/webp' WHERE id = $1`,
        [asset, mediaKeyOf(a.venueId, asset)],
      ),
    ).toBe(E.CHECK_VIOLATION);
  });

  it('READY is always WebP', async () => {
    for (const contentType of ['image/jpeg', 'image/png']) {
      const asset = await newAsset('PENDING');
      expect(await sqlStateOfRejection(makeReady(asset, { contentType }))).toBe(E.CHECK_VIOLATION);
    }
  });

  it.each([
    ['READY', `'READY', 640, 480, NULL`],
    ['REJECTED', `'REJECTED', NULL, NULL, NULL`],
    ['PENDING with dimensions', `'PENDING', 640, 480, NULL`],
    ['already deleted', `'PENDING', NULL, NULL, now()`],
  ])('cannot be created %s: every asset starts as a PENDING upload', async (_name, values) => {
    const id = uuidv7();
    const insert = (key: string) =>
      rejected(
        `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes, status, width, height, deleted_at)
         VALUES ($1, $2, $3, 'image/webp', 100, ${values})`,
        [id, a.venueId, key],
      );
    // Whichever key it claims.
    expect(await insert(uploadKeyOf(a.venueId, id))).toBe(E.INVALID_INITIAL_MEDIA);
    expect(await insert(mediaKeyOf(a.venueId, id))).toBe(E.INVALID_INITIAL_MEDIA);
  });

  it.each([
    ['READY', 'PENDING'],
    ['READY', 'REJECTED'],
    ['REJECTED', 'PENDING'],
    ['REJECTED', 'READY'],
  ] as const)('%s never becomes %s', async (from, to) => {
    const asset = await newAsset(from);
    // Only the status: no other rule (immutable columns of a READY asset) can
    // be what refuses this.
    expect(
      await rejected(`UPDATE media_assets SET status = $2::media_status WHERE id = $1`, [
        asset,
        to,
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it.each([
    ['storage_key', `storage_key = 'uploads/venues/' || venue_id || '/' || id`],
    ['content_type', `content_type = 'image/png'`],
    ['size_bytes', `size_bytes = size_bytes + 1`],
    ['width', `width = 1`],
    ['height', `height = 1`],
  ])('the %s of a READY asset never changes', async (_column, assignment) => {
    const asset = await newAsset('READY');
    expect(await rejected(`UPDATE media_assets SET ${assignment} WHERE id = $1`, [asset])).toBe(
      E.IMMUTABLE_COLUMN,
    );
  });

  it('identity columns never change, in any state', async () => {
    const asset = await newAsset('PENDING');
    for (const assignment of [
      `id = gen_random_uuid()`,
      `created_at = created_at - interval '1 day'`,
      `created_by_user_id = '${a.ownerUserId}'`,
    ]) {
      expect(
        await rejected(`UPDATE media_assets SET ${assignment} WHERE id = $1`, [asset]),
        assignment,
      ).toBe(E.IMMUTABLE_COLUMN);
    }
    expect(
      await rejected(`UPDATE media_assets SET venue_id = $2 WHERE id = $1`, [asset, b.venueId]),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it('a deletion is final', async () => {
    const asset = await newAsset('READY');
    await db.owner.query(`UPDATE media_assets SET deleted_at = now() WHERE id = $1`, [asset]);
    expect(await rejected(`UPDATE media_assets SET deleted_at = NULL WHERE id = $1`, [asset])).toBe(
      E.IMMUTABLE_COLUMN,
    );
  });
});

describe("an asset's storage key is derived from its venue and id", () => {
  it('a PENDING asset can only name its own upload', async () => {
    const id = uuidv7();
    const other = uuidv7();
    for (const key of [
      uploadKeyOf(b.venueId, id),
      uploadKeyOf(a.venueId, other),
      mediaKeyOf(a.venueId, id),
      mediaKeyOf(b.venueId, b.mediaAssetId),
      `venues/${b.venueId}/qr/${b.qrCodeId}.png`,
      `${uploadKeyOf(a.venueId, id)}/extra`,
      `${uploadKeyOf(a.venueId, id)}.webp`,
      uploadKeyOf(a.venueId, id).toUpperCase(),
      '',
    ]) {
      expect(
        await rejected(
          `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes)
           VALUES ($1, $2, $3, 'image/png', 100)`,
          [id, a.venueId, key],
        ),
        key,
      ).toBe(E.CHECK_VIOLATION);
    }
    await insertPendingMediaAsset(db.owner, a.venueId, id);
    // ...and cannot be re-pointed afterwards.
    expect(
      await rejected(`UPDATE media_assets SET storage_key = $2 WHERE id = $1`, [
        id,
        uploadKeyOf(b.venueId, id),
      ]),
    ).toBe(E.CHECK_VIOLATION);
  });

  it('a READY asset can only name its own processed file', async () => {
    const asset = await newAsset('PENDING');
    const foreign = await newAsset('READY', b.venueId);
    for (const key of [
      uploadKeyOf(a.venueId, asset),
      mediaKeyOf(b.venueId, asset),
      mediaKeyOf(b.venueId, foreign),
      mediaKeyOf(a.venueId, a.mediaAssetId),
      `venues/${b.venueId}/qr/${b.qrCodeId}.png`,
      `venues/${a.venueId}/media/${asset}.png`,
      `venues/${a.venueId}/media/${asset}-final.webp`,
    ]) {
      const state = await sqlStateOfRejection(makeReady(asset, { key }));
      // A key another row already has fails on uniqueness first; both refuse.
      expect([E.CHECK_VIOLATION, E.UNIQUE_VIOLATION], key).toContain(state);
    }
    await makeReady(asset);
  });

  it("the runtime role, inside its venue, cannot point a row at another venue's object", async () => {
    const victim = await newAsset('READY', b.venueId);
    const id = uuidv7();
    const asVenueA = <T>(fn: Parameters<typeof inRolledBackContext<T>>[2]) =>
      sqlStateOfRejection(inRolledBackContext(db.app, { venueId: a.venueId }, fn));

    // Created READY, pointing at B's image.
    expect(
      await asVenueA((client) =>
        client.query(
          `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes, width, height, status)
           VALUES ($1, $2, $3, 'image/webp', 100, 1, 1, 'READY')`,
          [id, a.venueId, mediaKeyOf(b.venueId, victim)],
        ),
      ),
    ).toBe(E.INVALID_INITIAL_MEDIA);
    // Created PENDING with B's key, or with A's own QR image.
    for (const key of [mediaKeyOf(b.venueId, victim), `venues/${a.venueId}/qr/${a.qrCodeId}.png`]) {
      expect(
        await asVenueA((client) =>
          client.query(
            `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes)
             VALUES ($1, $2, $3, 'image/png', 100)`,
            [id, a.venueId, key],
          ),
        ),
      ).toBe(E.CHECK_VIOLATION);
    }
    // A legitimate PENDING asset, made READY with B's key.
    expect(
      await asVenueA(async (client) => {
        await client.query(
          `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes)
           VALUES ($1, $2, $3, 'image/png', 100)`,
          [id, a.venueId, uploadKeyOf(a.venueId, id)],
        );
        await client.query(
          `UPDATE media_assets
              SET status = 'READY', storage_key = $2, content_type = 'image/webp', width = 1, height = 1
            WHERE id = $1`,
          [id, mediaKeyOf(b.venueId, id)],
        );
      }),
    ).toBe(E.CHECK_VIOLATION);
    // Claiming to be a row of venue B is refused by Row Level Security.
    expect(
      await asVenueA((client) =>
        client.query(
          `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes)
           VALUES ($1, $2, $3, 'image/png', 100)`,
          [id, b.venueId, uploadKeyOf(b.venueId, id)],
        ),
      ),
    ).toBe(E.RLS_VIOLATION);
  });
});

describe('a product shows only an image that is READY and not deleted', () => {
  it('accepts a READY asset of its venue, on insert and on update', async () => {
    const asset = await newAsset('READY');
    const product = await newProduct(asset);
    const other = await newAsset('READY');
    await db.owner.query(`UPDATE products SET image_id = $2 WHERE id = $1`, [product, other]);
    await db.owner.query(`UPDATE products SET image_id = NULL WHERE id = $1`, [product]);
  });

  it.each(['PENDING', 'REJECTED'] as const)('refuses a %s asset', async (status) => {
    const asset = await newAsset(status);
    expect(await sqlStateOfRejection(newProduct(asset))).toBe(E.IMAGE_NOT_READY);
    const product = await newProduct(null);
    expect(
      await rejected(`UPDATE products SET image_id = $2 WHERE id = $1`, [product, asset]),
    ).toBe(E.IMAGE_NOT_READY);
  });

  it('refuses a deleted asset', async () => {
    const asset = await newAsset('READY');
    await db.owner.query(`UPDATE media_assets SET deleted_at = now() WHERE id = $1`, [asset]);
    expect(await sqlStateOfRejection(newProduct(asset))).toBe(E.IMAGE_NOT_READY);
  });

  it("refuses another venue's asset (foreign key) and an unknown one", async () => {
    const foreign = await newAsset('READY', b.venueId);
    expect(await sqlStateOfRejection(newProduct(foreign))).toBe(E.FOREIGN_KEY_VIOLATION);
    expect(await sqlStateOfRejection(newProduct(uuidv7()))).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  it('an update that does not touch the image is not re-checked', async () => {
    // The fixture product has an image; renaming it must keep working whatever happens elsewhere.
    await db.owner.query(`UPDATE products SET name_i18n = '{"hr":"Novo ime"}' WHERE id = $1`, [
      a.productId,
    ]);
  });

  it('a deleted product cannot come back showing an image that was deleted meanwhile', async () => {
    const asset = await newAsset('READY');
    const product = await newProduct(asset);
    await db.owner.query(`UPDATE products SET deleted_at = now() WHERE id = $1`, [product]);
    await db.owner.query(`UPDATE media_assets SET deleted_at = now() WHERE id = $1`, [asset]);
    expect(await rejected(`UPDATE products SET deleted_at = NULL WHERE id = $1`, [product])).toBe(
      E.IMAGE_NOT_READY,
    );
    // Without the image it can.
    await db.owner.query(`UPDATE products SET deleted_at = NULL, image_id = NULL WHERE id = $1`, [
      product,
    ]);

    // A product whose image is still there comes back as it was.
    const kept = await newAsset('READY');
    const other = await newProduct(kept);
    await db.owner.query(`UPDATE products SET deleted_at = now() WHERE id = $1`, [other]);
    await db.owner.query(`UPDATE products SET deleted_at = NULL WHERE id = $1`, [other]);
  });

  it('the rule holds for the runtime role inside its venue', async () => {
    const asset = await newAsset('PENDING');
    const state = await sqlStateOfRejection(
      inContext(db.app, { venueId: a.venueId }, (client) =>
        client.query(`UPDATE products SET image_id = $2 WHERE id = $1`, [a.productId, asset]),
      ),
    );
    expect(state).toBe(E.IMAGE_NOT_READY);
  });
});

describe('an image that a live product shows cannot be deleted', () => {
  it('is refused while used, allowed once the product drops it or is deleted itself', async () => {
    const asset = await newAsset('READY');
    const product = await newProduct(asset);
    expect(
      await rejected(`UPDATE media_assets SET deleted_at = now() WHERE id = $1`, [asset]),
    ).toBe(E.MEDIA_IN_USE);

    await db.owner.query(`UPDATE products SET image_id = NULL WHERE id = $1`, [product]);
    await db.owner.query(`UPDATE media_assets SET deleted_at = now() WHERE id = $1`, [asset]);

    const second = await newAsset('READY');
    const deletedProduct = await newProduct(second);
    await db.owner.query(`UPDATE products SET deleted_at = now() WHERE id = $1`, [deletedProduct]);
    await db.owner.query(`UPDATE media_assets SET deleted_at = now() WHERE id = $1`, [second]);
  });

  it('a deletion waits for an attachment that has not committed yet, and is then refused', async () => {
    const asset = await newAsset('READY');
    const product = await newProduct(null);
    const attaching = await db.owner.connect();
    try {
      await attaching.query('BEGIN');
      await attaching.query(`UPDATE products SET image_id = $2 WHERE id = $1`, [product, asset]);
      // The attachment is not visible to anyone else yet, and still the
      // deletion cannot go ahead: it has to wait for the row the product locked.
      const deleting = await db.owner.connect();
      try {
        await deleting.query(`SET lock_timeout = '300ms'`);
        expect(
          await sqlStateOfRejection(
            deleting.query(`UPDATE media_assets SET deleted_at = now() WHERE id = $1`, [asset]),
          ),
        ).toBe('55P03'); // lock_not_available: it was waiting
        await attaching.query('COMMIT');
        expect(
          await sqlStateOfRejection(
            deleting.query(`UPDATE media_assets SET deleted_at = now() WHERE id = $1`, [asset]),
          ),
        ).toBe(E.MEDIA_IN_USE);
      } finally {
        await deleting.query('RESET lock_timeout');
        deleting.release();
      }
    } finally {
      await attaching.query('ROLLBACK').catch(() => undefined);
      attaching.release();
    }
  });

  it('an attachment waits for a deletion that has not committed yet, and is then refused', async () => {
    const asset = await newAsset('READY');
    const product = await newProduct(null);
    const deleting = await db.owner.connect();
    try {
      await deleting.query('BEGIN');
      await deleting.query(`UPDATE media_assets SET deleted_at = now() WHERE id = $1`, [asset]);
      const attaching = await db.owner.connect();
      try {
        await attaching.query(`SET lock_timeout = '300ms'`);
        expect(
          await sqlStateOfRejection(
            attaching.query(`UPDATE products SET image_id = $2 WHERE id = $1`, [product, asset]),
          ),
        ).toBe('55P03');
        await deleting.query('COMMIT');
        expect(
          await sqlStateOfRejection(
            attaching.query(`UPDATE products SET image_id = $2 WHERE id = $1`, [product, asset]),
          ),
        ).toBe(E.IMAGE_NOT_READY);
      } finally {
        await attaching.query('RESET lock_timeout');
        attaching.release();
      }
    } finally {
      await deleting.query('ROLLBACK').catch(() => undefined);
      deleting.release();
    }
  });

  it('attaching and deleting the same asset at the same moment: never a live product with a deleted image', async () => {
    for (let round = 0; round < 15; round += 1) {
      const asset = await newAsset('READY');
      const product = await newProduct(null);
      const [attach, remove] = await Promise.allSettled([
        db.owner.query(`UPDATE products SET image_id = $2 WHERE id = $1`, [product, asset]),
        db.owner.query(`UPDATE media_assets SET deleted_at = now() WHERE id = $1`, [asset]),
      ]);
      // Exactly one of the two wins.
      expect(
        [attach.status, remove.status].filter((status) => status === 'fulfilled'),
        `round ${String(round)}`,
      ).toHaveLength(1);
      const state = await db.owner.query<{ image_id: string | null; deleted: boolean }>(
        `SELECT p.image_id, m.deleted_at IS NOT NULL AS deleted
           FROM products p, media_assets m WHERE p.id = $1 AND m.id = $2`,
        [product, asset],
      );
      const row = state.rows[0];
      expect(row?.image_id !== null && row?.deleted === true).toBe(false);
    }
  });
});

describe('a modifier stays in its group', () => {
  it('cannot be moved to another group of the venue or to another venue', async () => {
    const otherGroup = uuidv7();
    await db.owner.query(
      `INSERT INTO modifier_groups (id, venue_id, name_i18n) VALUES ($1, $2, '{"hr":"Druga grupa"}')`,
      [otherGroup, a.venueId],
    );
    expect(
      await rejected(`UPDATE modifiers SET group_id = $2 WHERE id = $1`, [
        a.modifierId,
        otherGroup,
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
    expect(
      await rejected(`UPDATE modifiers SET venue_id = $2, group_id = $3 WHERE id = $1`, [
        a.modifierId,
        b.venueId,
        b.modifierGroupId,
      ]),
    ).toBe(E.IMMUTABLE_COLUMN);
    // Everything else about it can change.
    await db.owner.query(
      `UPDATE modifiers SET price_delta_gross = 70, available = false WHERE id = $1`,
      [a.modifierId],
    );
  });
});

describe('the new trigger functions follow the house rules', () => {
  it('functions that read tables pin their search_path', async () => {
    const result = await db.owner.query<{ name: string; config: string[] | null }>(
      `SELECT proname AS name, proconfig AS config FROM pg_proc
        WHERE proname IN ('tf_media_assets_before_update', 'tf_products_check_image')
        ORDER BY 1`,
    );
    expect(result.rows).toEqual([
      { name: 'tf_media_assets_before_update', config: ['search_path=public, pg_temp'] },
      { name: 'tf_products_check_image', config: ['search_path=public, pg_temp'] },
    ]);
  });
});
