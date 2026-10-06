import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inContext,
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
  const id = uuidv7();
  await db.owner.query(
    `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes, width, height, status)
     VALUES ($1, $2, $3, 'image/webp', 2048,
             CASE WHEN $4 = 'READY' THEN 800 END, CASE WHEN $4 = 'READY' THEN 600 END,
             $4::media_status)`,
    [id, venueId, `venues/${venueId}/media/${id}.webp`, status],
  );
  return id;
}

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
    await db.owner.query(
      `UPDATE media_assets
          SET status = 'READY', storage_key = $2, content_type = 'image/webp', size_bytes = 999,
              width = 1600, height = 1200
        WHERE id = $1`,
      [ready, `venues/${a.venueId}/media/${ready}-final.webp`],
    );
    const rejectedAsset = await newAsset('PENDING');
    await db.owner.query(`UPDATE media_assets SET status = 'REJECTED' WHERE id = $1`, [
      rejectedAsset,
    ]);
  });

  it('READY needs dimensions', async () => {
    const asset = await newAsset('PENDING');
    expect(await rejected(`UPDATE media_assets SET status = 'READY' WHERE id = $1`, [asset])).toBe(
      E.CHECK_VIOLATION,
    );
  });

  it.each([
    ['READY', 'PENDING'],
    ['READY', 'REJECTED'],
    ['REJECTED', 'PENDING'],
    ['REJECTED', 'READY'],
  ] as const)('%s never becomes %s', async (from, to) => {
    const asset = await newAsset(from);
    expect(
      await rejected(
        `UPDATE media_assets SET status = $2::media_status, width = 10, height = 10 WHERE id = $1`,
        [asset, to],
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
  });

  it.each([
    ['storage_key', `storage_key = 'venues/x/other.webp'`],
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
