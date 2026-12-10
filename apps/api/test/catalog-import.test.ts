import { uuidv7 } from '@tableflow/shared';
import {
  catalogImportedSchema,
  venueCatalogViewSchema,
  venueSetupSchema,
} from '@tableflow/validation';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  IMAGE_TYPE,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTestApp,
  createUser,
  createVenue,
  sampleImage,
  signIn,
} from './support/harness.ts';

/**
 * "Dodaj iz kataloga" (A-194 c): catalogue items become new products of a
 * venue, price 0 and hidden, in the category of the same name or a new one,
 * once per request, all or nothing, idempotent, audited in the venue.
 */

let t: TestApp;
let admin: supertest.Agent;
let adminId: string;
let counter = 0;
const CATALOG = `${API}/platform/catalog`;

/** The catalogue of this file: Sokovi (Hidra with a picture, Cedevita), Pivo (Ožujsko, Karlovačko). */
const catalogue = {
  sokovi: '',
  pivo: '',
  hidra: '',
  cedevita: '',
  ozujsko: '',
  karlovacko: '',
  picture: '',
};

beforeAll(async () => {
  t = await createTestApp({ database: 'catalog_import' });
  const user = await createUser(t, 'uvoz@example.test', 'Uvoz', { platformAdmin: true });
  adminId = user.id;
  admin = await signIn(t, user.email);

  const category = async (hr: string) => {
    const response = await admin
      .post(`${CATALOG}/categories`)
      .set(browser)
      .send({ id: uuidv7(), name: { hr } });
    expect(response.status).toBe(201);
    return response.body.id as string;
  };
  const item = async (categoryId: string, hr: string, extra: Record<string, unknown> = {}) => {
    const response = await admin
      .post(`${CATALOG}/items`)
      .set(browser)
      .send({ id: uuidv7(), categoryId, name: { hr, en: `${hr} (en)` }, ...extra });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body.id as string;
  };
  catalogue.sokovi = await category('Sokovi');
  catalogue.pivo = await category('Pivo');
  const bytes = await sampleImage('jpeg', 300, 300);
  const announced = await admin.post(`${CATALOG}/images`).set(browser).send({
    contentType: IMAGE_TYPE.jpeg,
    sizeBytes: bytes.length,
    rightsNote: 'Vlastita',
    rightsConfirmed: true,
  });
  const { image, upload } = announced.body as {
    image: { id: string };
    upload: { url: string; headers: Record<string, string> };
  };
  await admin.put(upload.url).set(browser).set(upload.headers).send(bytes);
  await admin.post(`${CATALOG}/images/${image.id}/complete`).set(browser);
  catalogue.picture = image.id;
  catalogue.hidra = await item(catalogue.sokovi, 'Hidra 0,5 l', {
    imageId: image.id,
    description: { hr: 'Negazirana' },
  });
  catalogue.cedevita = await item(catalogue.sokovi, 'Cedevita 0,5 l');
  catalogue.ozujsko = await item(catalogue.pivo, 'Ožujsko 0,5 l');
  catalogue.karlovacko = await item(catalogue.pivo, 'Karlovačko 0,5 l');
});

afterAll(async () => {
  await t.close();
});

async function venue(): Promise<VenueWithUsers> {
  counter += 1;
  return createVenue(t, `Uvoz${String(counter)}`);
}

const importInto = (
  venueId: string,
  items: { catalogItemId: string; allowDuplicate?: boolean }[],
  key: string = uuidv7(),
  agent: supertest.Agent = admin,
) =>
  agent
    .post(`${API}/platform/venues/${venueId}/menu/catalog-import`)
    .set(browser)
    .set('Idempotency-Key', key)
    .send({ items });

interface ProductRow extends Record<string, unknown> {
  id: string;
  category_id: string;
  name_i18n: unknown;
  description_i18n: unknown;
  price_gross: number;
  active: boolean;
  available: boolean;
  catalog_item_id: string | null;
  image_id: string | null;
  sort_order: number;
}

const productsOf = async (venueId: string) =>
  (
    await t.db.owner.query<ProductRow>(
      `SELECT id, category_id, name_i18n, description_i18n, price_gross, active, available,
              catalog_item_id, image_id, sort_order
         FROM products WHERE venue_id = $1 AND catalog_item_id IS NOT NULL AND deleted_at IS NULL
        ORDER BY sort_order, id`,
      [venueId],
    )
  ).rows;

const categoryNamed = async (venueId: string, hr: string) =>
  (
    await t.db.owner.query<{ id: string; active: boolean; sort_order: number }>(
      `SELECT id, active, sort_order FROM categories
        WHERE venue_id = $1 AND deleted_at IS NULL AND name_i18n ->> 'hr' = $2`,
      [venueId, hr],
    )
  ).rows;

describe('adding from the catalogue', () => {
  it('the preview tells what is in the menu already and where each item would go', async () => {
    const v = await venue();
    // A hidden category of the venue whose name is "Sokovi" in another spelling.
    const hidden = uuidv7();
    await t.db.owner.query(
      `INSERT INTO categories (id, venue_id, name_i18n, active, sort_order) VALUES ($1, $2, '{"hr":"  SOKOVI "}', false, 5)`,
      [hidden, v.venueId],
    );
    const preview = await admin.get(`${API}/platform/venues/${v.venueId}/menu/catalog`);
    expect(preview.status).toBe(200);
    venueCatalogViewSchema.parse(preview.body);
    const items = preview.body.items as {
      id: string;
      alreadyInMenu: number;
      target: Record<string, unknown>;
    }[];
    const of = (id: string) => items.find((entry) => entry.id === id);
    expect(of(catalogue.hidra)?.target).toEqual({
      kind: 'existing',
      categoryId: hidden,
      name: { hr: '  SOKOVI ' },
      hidden: true,
    });
    expect(of(catalogue.ozujsko)?.target).toEqual({ kind: 'new', name: { hr: 'Pivo' } });
    expect(of(catalogue.hidra)?.alreadyInMenu).toBe(0);
  });

  it('makes new products: price 0, hidden, on offer, with their origin; the category matched or made once; the picture a new file of the venue', async () => {
    const v = await venue();
    const versionBefore = (
      await t.db.owner.query<{ version: string }>(
        'SELECT version FROM menu_versions WHERE venue_id = $1',
        [v.venueId],
      )
    ).rows[0]?.version;
    await t.db.owner.query(
      `INSERT INTO categories (id, venue_id, name_i18n, sort_order) VALUES ($1, $2, '{"hr":"Sokovi"}', 3), ($3, $2, '{"hr":"sokovi"}', 3)`,
      [uuidv7(), v.venueId, uuidv7()],
    );
    const sokovi = await categoryNamed(v.venueId, 'Sokovi');
    const lower = await categoryNamed(v.venueId, 'sokovi');
    // Two match: the first by sort order, then id.
    const expected = [sokovi[0]?.id ?? '', lower[0]?.id ?? ''].sort()[0];

    const response = await importInto(v.venueId, [
      { catalogItemId: catalogue.hidra },
      { catalogItemId: catalogue.ozujsko },
      { catalogItemId: catalogue.karlovacko },
    ]);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    catalogImportedSchema.parse(response.body);
    expect(response.body).toMatchObject({ categoriesCreated: 1, images: 1, skipped: [] });

    const products = await productsOf(v.venueId);
    expect(products).toHaveLength(3);
    for (const product of products) {
      expect(product).toMatchObject({ price_gross: 0, active: false, available: true });
    }
    const hidra = products.find((entry) => entry.catalog_item_id === catalogue.hidra);
    expect(hidra?.category_id).toBe(expected);
    expect(hidra?.name_i18n).toEqual({ hr: 'Hidra 0,5 l', en: 'Hidra 0,5 l (en)' });
    expect(hidra?.description_i18n).toEqual({ hr: 'Negazirana' });
    // One new "Pivo" for both beers, visible, after the venue's last category.
    const pivo = await categoryNamed(v.venueId, 'Pivo');
    expect(pivo).toHaveLength(1);
    expect(pivo[0]?.active).toBe(true);
    const beers = products.filter((entry) => entry.category_id === pivo[0]?.id);
    expect(beers.map((entry) => entry.catalog_item_id)).toEqual([
      catalogue.ozujsko,
      catalogue.karlovacko,
    ]);
    // The picture: a new READY asset of this venue, its own file.
    const asset = (
      await t.db.owner.query<{ venue_id: string; status: string; storage_key: string }>(
        'SELECT venue_id, status, storage_key FROM media_assets WHERE id = $1',
        [hidra?.image_id],
      )
    ).rows[0];
    expect(asset).toEqual({
      venue_id: v.venueId,
      status: 'READY',
      storage_key: `venues/${v.venueId}/media/${String(hidra?.image_id)}.webp`,
    });
    expect(await t.storage.get(asset?.storage_key ?? '')).toBeDefined();
    // Guests see the change of the menu (its version rose); one audit entry.
    const versionAfter = (
      await t.db.owner.query<{ version: string }>(
        'SELECT version FROM menu_versions WHERE venue_id = $1',
        [v.venueId],
      )
    ).rows[0]?.version;
    expect(BigInt(versionAfter ?? 0)).toBeGreaterThan(BigInt(versionBefore ?? 0));
    const audit = await t.db.owner.query<{
      actor_type: string;
      actor_user_id: string;
      after: Record<string, unknown>;
    }>(
      `SELECT actor_type, actor_user_id, after FROM audit_logs WHERE venue_id = $1 AND action = 'menu.catalog_imported'`,
      [v.venueId],
    );
    expect(audit.rows).toHaveLength(1);
    // "Pregled" counts them as products without a price (A-194).
    const setup = await admin.get(`${API}/venues/${v.venueId}/setup`);
    venueSetupSchema.parse(setup.body);
    expect(setup.body.menu.unpriced).toBe(3);
    // A-216: counted are the live products an English guest would read in Croatian.
    const untranslated = await t.db.owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM products
        WHERE venue_id = $1 AND deleted_at IS NULL AND NOT name_i18n ? 'en'`,
      [v.venueId],
    );
    expect(setup.body.menu.withoutEnglish).toBe(untranslated.rows[0]?.n);
    expect(audit.rows[0]).toMatchObject({
      actor_type: 'PLATFORM',
      actor_user_id: adminId,
      after: { products: 3, categories_created: 1, images: 1, skipped: 0 },
    });
  });

  it('skips what the venue has already, unless asked to add it again', async () => {
    const v = await venue();
    expect((await importInto(v.venueId, [{ catalogItemId: catalogue.cedevita }])).status).toBe(201);
    const again = await importInto(v.venueId, [
      { catalogItemId: catalogue.cedevita },
      { catalogItemId: catalogue.hidra },
    ]);
    expect(again.body.skipped).toEqual([
      { catalogItemId: catalogue.cedevita, reason: 'already_in_menu' },
    ]);
    expect(again.body.products).toHaveLength(1);
    const forced = await importInto(v.venueId, [
      { catalogItemId: catalogue.cedevita, allowDuplicate: true },
    ]);
    expect(forced.body.products).toHaveLength(1);
    expect(
      (await productsOf(v.venueId)).filter((entry) => entry.catalog_item_id === catalogue.cedevita),
    ).toHaveLength(2);
  });

  it('a later change of the catalogue changes no venue', async () => {
    const v = await venue();
    await importInto(v.venueId, [{ catalogItemId: catalogue.karlovacko }]);
    const current = await admin.get(CATALOG);
    const item = (current.body.items as { id: string; version: number }[]).find(
      (entry) => entry.id === catalogue.karlovacko,
    );
    const renamed = await admin
      .patch(`${CATALOG}/items/${catalogue.karlovacko}`)
      .set(browser)
      .set('If-Match', `"${String(item?.version)}"`)
      .send({ name: { hr: 'Karlovačko 0,5 l (novo)' } });
    expect(renamed.status).toBe(200);
    const [product] = await productsOf(v.venueId);
    expect(product?.name_i18n).toEqual({
      hr: 'Karlovačko 0,5 l',
      en: 'Karlovačko 0,5 l (en)',
    });
  });

  it('all or nothing: an unknown item refuses the whole request and leaves no row', async () => {
    const v = await venue();
    const assets = async () =>
      Number(
        (
          await t.db.owner.query<{ n: string }>(
            'SELECT count(*) AS n FROM media_assets WHERE venue_id = $1',
            [v.venueId],
          )
        ).rows[0]?.n,
      );
    const before = await assets();
    const refused = await importInto(v.venueId, [
      { catalogItemId: catalogue.hidra },
      { catalogItemId: uuidv7() },
    ]);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.issues[0].path).toBe('items.1.catalogItemId');
    expect(await productsOf(v.venueId)).toEqual([]);
    expect(await assets()).toBe(before);
    const tooMany = await importInto(
      v.venueId,
      Array.from({ length: 51 }, () => ({ catalogItemId: uuidv7() })),
    );
    expect(tooMany.status).toBe(422);
  });
});

describe('the Idempotency-Key and two at once', () => {
  it('the same key again replays the answer and adds nothing; another body with it is refused; none is refused', async () => {
    const v = await venue();
    const key = uuidv7();
    const first = await importInto(v.venueId, [{ catalogItemId: catalogue.hidra }], key);
    const second = await importInto(v.venueId, [{ catalogItemId: catalogue.hidra }], key);
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(await productsOf(v.venueId)).toHaveLength(1);
    const other = await importInto(v.venueId, [{ catalogItemId: catalogue.cedevita }], key);
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    const none = await admin
      .post(`${API}/platform/venues/${v.venueId}/menu/catalog-import`)
      .set(browser)
      .send({ items: [{ catalogItemId: catalogue.cedevita }] });
    expect(none.status).toBe(422);
    expect(none.body.error.details.issues[0].path).toBe('headers.idempotency-key');
  });

  it('a double click (the same key, at once) adds once and answers both the same', async () => {
    const v = await venue();
    const key = uuidv7();
    const items = [{ catalogItemId: catalogue.hidra }, { catalogItemId: catalogue.ozujsko }];
    const [a, b] = await Promise.all([
      importInto(v.venueId, items, key),
      importInto(v.venueId, items, key),
    ]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body).toEqual(b.body);
    expect(await productsOf(v.venueId)).toHaveLength(2);
    expect(await categoryNamed(v.venueId, 'Pivo')).toHaveLength(1);
  });

  it('two tabs (two keys, at once): the second skips what the first added', async () => {
    const v = await venue();
    const items = [{ catalogItemId: catalogue.cedevita }, { catalogItemId: catalogue.karlovacko }];
    const [a, b] = await Promise.all([importInto(v.venueId, items), importInto(v.venueId, items)]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const added = [a.body, b.body].map((body: { products: string[] }) => body.products.length);
    expect(added.sort()).toEqual([0, 2]);
    expect(await productsOf(v.venueId)).toHaveLength(2);
    expect(await categoryNamed(v.venueId, 'Pivo')).toHaveLength(1);
  });
});

describe('tenants and who reaches it', () => {
  it("an import into one venue writes nothing in another, and another venue's product does not count", async () => {
    const a = await venue();
    const b = await venue();
    await importInto(b.venueId, [{ catalogItemId: catalogue.hidra }]);
    const bBefore = await productsOf(b.venueId);
    const preview = await admin.get(`${API}/platform/venues/${a.venueId}/menu/catalog`);
    const hidra = (preview.body.items as { id: string; alreadyInMenu: number }[]).find(
      (entry) => entry.id === catalogue.hidra,
    );
    expect(hidra?.alreadyInMenu).toBe(0);
    const imported = await importInto(a.venueId, [{ catalogItemId: catalogue.hidra }]);
    expect(imported.body.skipped).toEqual([]);
    expect(JSON.stringify(imported.body)).not.toContain(b.venueId);
    expect(await productsOf(b.venueId)).toEqual(bBefore);
  });

  it('owners and waiters of the venue get 403 on both routes', async () => {
    const v = await venue();
    for (const email of [v.owner.email, v.secondWaiter.email, v.waiter.email]) {
      const agent = await signIn(t, email);
      const read = await agent.get(`${API}/platform/venues/${v.venueId}/menu/catalog`);
      expect(read.status, email).toBe(403);
      const write = await importInto(
        v.venueId,
        [{ catalogItemId: catalogue.hidra }],
        uuidv7(),
        agent,
      );
      expect(write.status, email).toBe(403);
    }
    expect(await productsOf(v.venueId)).toEqual([]);
  });

  it('an unknown venue is a 404', async () => {
    const response = await importInto(uuidv7(), [{ catalogItemId: catalogue.hidra }]);
    expect(response.status).toBe(404);
  });
});
