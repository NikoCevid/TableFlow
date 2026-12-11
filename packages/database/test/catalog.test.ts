import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  sqlStateOfRejection,
} from '../src/testing/index.ts';

/**
 * The platform's catalogue (A-194): the database's rules, as the owner role
 * (who it may be read by is rls.test.ts's).
 */

let db: TestDatabase;
let venue: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('catalog');
  venue = await createVenueFixture(db.owner, 'Cat');
});

afterAll(async () => {
  await db.drop();
});

const key = async (name: string) =>
  (await db.owner.query<{ key: string }>('SELECT tf_name_key($1) AS key', [name])).rows[0]?.key;

async function category(hr: string): Promise<string> {
  const id = uuidv7();
  await db.owner.query(
    `INSERT INTO catalog_categories (id, name_i18n, name_norm) VALUES ($1, jsonb_build_object('hr', $2::text), '')`,
    [id, hr],
  );
  return id;
}

async function item(categoryId: string, hr: string, imageId: string | null = null) {
  const id = uuidv7();
  await db.owner.query(
    `INSERT INTO catalog_items (id, category_id, name_i18n, name_norm, image_id)
     VALUES ($1, $2, jsonb_build_object('hr', $3::text), '', $4)`,
    [id, categoryId, hr, imageId],
  );
  return id;
}

async function image(): Promise<string> {
  const id = uuidv7();
  await db.owner.query(
    `INSERT INTO catalog_images (id, storage_path, content_type, size_bytes)
     VALUES ($1, $2, 'image/jpeg', 100)`,
    [id, `uploads/catalog/${id}`],
  );
  return id;
}

const ready = (id: string, contentType = 'image/webp', note: string | null = null) =>
  db.owner.query(
    `UPDATE catalog_images
        SET status = 'READY', storage_path = $2, content_type = $3, rights_note = $4
      WHERE id = $1`,
    [id, `catalog/media/${id}.webp`, contentType, note],
  );

describe('the key a name is compared by', () => {
  it('ignores case and spaces around and between words, never diacritics', async () => {
    expect(await key('  sokovi ')).toBe('sokovi');
    expect(await key('SOKOVI')).toBe('sokovi');
    expect(await key('Sokovi')).toBe('sokovi');
    expect(await key('Topli   napitci')).toBe('topli napitci');
    expect(await key('Pića')).not.toBe(await key('Pica'));
    // Composed and decomposed "ć" are the same letter.
    expect(await key('Pića')).toBe(await key('Pića'));
  });

  it('is kept by the database from the Croatian name, whatever is written', async () => {
    const id = await category('  Topla   PIĆA ');
    const read = async () =>
      (
        await db.owner.query<{ name_norm: string }>(
          'SELECT name_norm FROM catalog_categories WHERE id = $1',
          [id],
        )
      ).rows[0]?.name_norm;
    expect(await read()).toBe('topla pića');
    await db.owner.query(
      `UPDATE catalog_categories SET name_i18n = '{"hr":"Hladna pića"}', name_norm = 'x' WHERE id = $1`,
      [id],
    );
    expect(await read()).toBe('hladna pića');
  });

  it('one live category and one live item per key; a removed one frees its key', async () => {
    const first = await category('Sokovi');
    expect(await sqlStateOfRejection(category(' sokovi'))).toBe('23505');
    await item(first, 'Hidra 0,5 l');
    expect(await sqlStateOfRejection(item(first, 'HIDRA 0,5 L'))).toBe('23505');
    await db.owner.query('UPDATE catalog_categories SET deleted_at = now() WHERE id = $1', [first]);
    await category('Sokovi');
  });
});

describe('catalogue images', () => {
  it('start as an upload, become READY only as WebP, with no note needed (A-220), then never change', async () => {
    const id = uuidv7();
    expect(
      await sqlStateOfRejection(
        db.owner.query(
          `INSERT INTO catalog_images (id, storage_path, content_type, size_bytes, status)
           VALUES ($1, $2, 'image/webp', 1, 'READY')`,
          [id, `catalog/media/${id}.webp`],
        ),
      ),
    ).toBe('TF011');
    const pending = await image();
    expect(await sqlStateOfRejection(ready(pending, 'image/jpeg'))).toBe('23514');
    await ready(pending);
    expect(
      await sqlStateOfRejection(
        db.owner.query(`UPDATE catalog_images SET rights_note = 'Druga' WHERE id = $1`, [pending]),
      ),
    ).toBe('TF002');
    expect(
      await sqlStateOfRejection(
        db.owner.query(`UPDATE catalog_images SET status = 'PENDING' WHERE id = $1`, [pending]),
      ),
    ).toBe('TF002');
  });

  it('an item shows only a READY, undeleted image', async () => {
    const cat = await category('Slike');
    const pending = await image();
    expect(await sqlStateOfRejection(item(cat, 'Bez prava', pending))).toBe('TF009');
    await ready(pending);
    const shown = await item(cat, 'S pravom', pending);
    expect(shown).toBeDefined();
  });
});

describe("a product's catalogue origin", () => {
  it('is set when the product is made, never changed, and keeps its catalogue item from being deleted', async () => {
    const cat = await category('Podrijetlo');
    const origin = await item(cat, 'Cedevita 0,5 l');
    const other = await item(cat, 'Cockta 0,5 l');
    const productId = uuidv7();
    await db.owner.query(
      `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross, active, catalog_item_id)
       VALUES ($1, $2, $3, '{"hr":"Cedevita 0,5 l"}', 0, false, $4)`,
      [productId, venue.venueId, venue.categoryId, origin],
    );
    expect(
      await sqlStateOfRejection(
        db.owner.query('UPDATE products SET catalog_item_id = $2 WHERE id = $1', [
          productId,
          other,
        ]),
      ),
    ).toBe('TF002');
    expect(
      await sqlStateOfRejection(
        db.owner.query('UPDATE products SET catalog_item_id = NULL WHERE id = $1', [productId]),
      ),
    ).toBe('TF002');
    // Everything else of the product changes as before.
    await db.owner.query('UPDATE products SET price_gross = 250, active = true WHERE id = $1', [
      productId,
    ]);
    expect(
      await sqlStateOfRejection(
        db.owner.query('DELETE FROM catalog_items WHERE id = $1', [origin]),
      ),
    ).toBe('23503');
  });
});
