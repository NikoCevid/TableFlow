import { uuidv7 } from '@tableflow/shared';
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
  uploadImage,
} from './support/harness.ts';

/**
 * A-190: copying another venue's menu, and opening a venue from the wizard
 * without ever making two of it.
 */

let t: TestApp;
let admin: supertest.Agent;
let adminId: string;
let source: VenueWithUsers;
let imageId: string;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({ database: 'menu_copy' });
  const user = await createUser(t, 'platform@example.test', 'Platform', { platformAdmin: true });
  adminId = user.id;
  admin = await signIn(t, user.email);
  source = await createVenue(t, 'Izvor');
  // The source's first product gets a picture.
  const owner = await signIn(t, source.owner.email);
  const image = await uploadImage(owner, source.venueId);
  imageId = image.id;
  const product = await owner.get(`${API}/venues/${source.venueId}/products/${source.productId}`);
  const pictured = await owner
    .patch(`${API}/venues/${source.venueId}/products/${source.productId}`)
    .set(browser)
    .set('If-Match', `"${String(product.body.version as number)}"`)
    .send({ imageId });
  expect(pictured.status, JSON.stringify(pictured.body)).toBe(200);
});

afterAll(async () => {
  await t.close();
});

/** A new venue, opened by the platform: its menu is empty. */
async function emptyVenue(): Promise<string> {
  counter += 1;
  const created = await admin
    .post(`${API}/platform/venues`)
    .set(browser)
    .send({
      name: `Novi ${String(counter)}`,
      ownerEmail: `vlasnik${String(counter)}@example.test`,
    });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.id as string;
}

const copy = (target: string, body: Record<string, unknown>) =>
  admin.post(`${API}/platform/venues/${target}/menu/copy`).set(browser).send(body);

/** Every menu row of a venue, for comparing. */
async function menuOf(venueId: string) {
  const q = (sql: string) => t.db.owner.query(sql, [venueId]).then((result) => result.rows);
  return {
    categories: await q('SELECT * FROM categories WHERE venue_id = $1 ORDER BY sort_order, id'),
    products: await q('SELECT * FROM products WHERE venue_id = $1 ORDER BY sort_order, id'),
    groups: await q('SELECT * FROM modifier_groups WHERE venue_id = $1 ORDER BY sort_order, id'),
    modifiers: await q('SELECT * FROM modifiers WHERE venue_id = $1 ORDER BY sort_order, id'),
    links: await q('SELECT * FROM product_modifier_groups WHERE venue_id = $1 ORDER BY product_id'),
    media: await q('SELECT * FROM media_assets WHERE venue_id = $1 ORDER BY id'),
  };
}

const version = async (venueId: string) =>
  Number(
    (
      await t.db.owner.query<{ version: string }>(
        'SELECT version FROM menu_versions WHERE venue_id = $1',
        [venueId],
      )
    ).rows[0]?.version ?? 0,
  );

describe('copying a menu', () => {
  it('with prices and images: new independent rows, new files, the source untouched', async () => {
    const target = await emptyVenue();
    const before = await menuOf(source.venueId);
    const objectsBefore = new Map(t.storage.objects);
    const versionBefore = await version(target);

    const copied = await copy(target, {
      fromVenueId: source.venueId,
      withPrices: true,
      withImages: true,
    });
    expect(copied.status, JSON.stringify(copied.body)).toBe(201);
    expect(copied.body).toEqual({
      categories: before.categories.length,
      products: before.products.length,
      modifierGroups: before.groups.length,
      modifiers: before.modifiers.length,
      images: 1,
      withPrices: true,
    });

    const after = await menuOf(target);
    // Same names and prices, all new ids.
    const names = (rows: Record<string, unknown>[]) =>
      rows.map((row) => JSON.stringify(row.name_i18n)).sort();
    expect(names(after.products)).toEqual(names(before.products));
    expect(after.products.map((row) => row.price_gross).sort()).toEqual(
      before.products.map((row) => row.price_gross).sort(),
    );
    const sourceIds = new Set(
      [
        ...before.categories,
        ...before.products,
        ...before.groups,
        ...before.modifiers,
        ...before.media,
      ].map((row) => row.id as string),
    );
    const targetDump = JSON.stringify(after);
    for (const id of [...sourceIds, source.venueId]) expect(targetDump).not.toContain(id);

    // The picture is a new file of the target, with the same bytes; the source keeps its own.
    const media = after.media[0] as { id: string; storage_key: string; status: string };
    expect(media.status).toBe('READY');
    expect(media.storage_key).toBe(`venues/${target}/media/${media.id}.webp`);
    expect(t.storage.objects.get(media.storage_key)?.body).toEqual(
      t.storage.objects.get(`venues/${source.venueId}/media/${imageId}.webp`)?.body,
    );
    expect(after.products.filter((row) => row.image_id === media.id)).toHaveLength(1);
    for (const [key, object] of objectsBefore) expect(t.storage.objects.get(key)).toBe(object);

    // The source is exactly as it was; the target's guest menu changed version.
    expect(await menuOf(source.venueId)).toEqual(before);
    expect(await version(target)).toBeGreaterThan(versionBefore);

    // Independent: a new price in the copy leaves the source alone.
    const copiedProduct = after.products[0] as { id: string; version: number; price_gross: number };
    const repriced = await admin
      .patch(`${API}/venues/${target}/products/${copiedProduct.id}`)
      .set(browser)
      .set('If-Match', `"${String(copiedProduct.version)}"`)
      .send({ priceGross: copiedProduct.price_gross + 100 });
    expect(repriced.status).toBe(200);
    expect(await menuOf(source.venueId)).toEqual(before);

    const audit = await t.db.owner.query<{
      actor_type: string;
      actor_user_id: string;
      after: unknown;
    }>(
      `SELECT actor_type, actor_user_id, after FROM audit_logs WHERE venue_id = $1 AND action = 'menu.copied'`,
      [target],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ actor_type: 'PLATFORM', actor_user_id: adminId });
    expect(JSON.stringify(audit.rows[0]?.after)).not.toContain(source.venueId);
  });

  it('without prices: every price is 0 and every product starts hidden; no images unless asked', async () => {
    const target = await emptyVenue();
    const copied = await copy(target, {
      fromVenueId: source.venueId,
      withPrices: false,
      withImages: false,
    });
    expect(copied.status).toBe(201);
    expect(copied.body).toMatchObject({ withPrices: false, images: 0 });
    const after = await menuOf(target);
    expect(after.products.length).toBeGreaterThan(0);
    for (const product of after.products) {
      expect(product).toMatchObject({ price_gross: 0, active: false, image_id: null });
    }
    for (const modifier of after.modifiers) expect(modifier.price_delta_gross).toBe(0);
    expect(after.media).toEqual([]);
    // The guest menu shows nothing that is free.
    expect(after.products.every((row) => row.active === false)).toBe(true);
  });

  it("a product's catalogue origin comes along: the catalogue belongs to no venue (A-194)", async () => {
    const from = await createVenue(t, `Podrijetlo${String(counter)}`);
    const categoryId = uuidv7();
    const itemId = uuidv7();
    await t.db.owner.query(
      `INSERT INTO catalog_categories (id, name_i18n, name_norm) VALUES ($1, '{"hr":"Kopija"}', '')`,
      [categoryId],
    );
    await t.db.owner.query(
      `INSERT INTO catalog_items (id, category_id, name_i18n, name_norm) VALUES ($1, $2, '{"hr":"Hidra kopija"}', '')`,
      [itemId, categoryId],
    );
    await t.db.owner.query(
      `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross, active, catalog_item_id)
       VALUES ($1, $2, $3, '{"hr":"Hidra kopija"}', 0, false, $4)`,
      [uuidv7(), from.venueId, from.categoryId, itemId],
    );
    const target = await emptyVenue();
    const copied = await copy(target, {
      fromVenueId: from.venueId,
      withPrices: false,
      withImages: false,
    });
    expect(copied.status, JSON.stringify(copied.body)).toBe(201);
    const origins = (await menuOf(target)).products.map(
      (product) => (product as { catalog_item_id: string | null }).catalog_item_id,
    );
    expect(origins.filter((origin) => origin === itemId)).toHaveLength(1);
    expect(origins.filter((origin) => origin !== null && origin !== itemId)).toEqual([]);
  });

  it('a menu that is not empty is refused, and keeps what it has', async () => {
    const target = await emptyVenue();
    expect(
      (await copy(target, { fromVenueId: source.venueId, withPrices: true, withImages: false }))
        .status,
    ).toBe(201);
    const first = await menuOf(target);
    const again = await copy(target, {
      fromVenueId: source.venueId,
      withPrices: true,
      withImages: false,
    });
    expect(again.status).toBe(409);
    expect(again.body.error.details).toEqual({ reason: 'menu_not_empty' });
    expect(await menuOf(target)).toEqual(first);
  });

  it('all or nothing: a failure in the middle leaves no row and no file', async () => {
    const target = await emptyVenue();
    const versionBefore = await version(target);
    const keysBefore = new Set(t.storage.objects.keys());
    // The last thing a copy writes fails, for this venue only.
    await t.db.owner.query(`
      CREATE OR REPLACE FUNCTION test_fail_link() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.venue_id = '${target}'::uuid THEN RAISE EXCEPTION 'test failure'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_fail_link BEFORE INSERT ON product_modifier_groups
        FOR EACH ROW EXECUTE FUNCTION test_fail_link();`);
    try {
      const failed = await copy(target, {
        fromVenueId: source.venueId,
        withPrices: true,
        withImages: true,
      });
      expect(failed.status).toBe(500);
    } finally {
      await t.db.owner.query(
        'DROP TRIGGER test_fail_link ON product_modifier_groups; DROP FUNCTION test_fail_link();',
      );
    }
    const after = await menuOf(target);
    expect(after).toEqual({
      categories: [],
      products: [],
      groups: [],
      modifiers: [],
      links: [],
      media: [],
    });
    expect([...t.storage.objects.keys()].filter((key) => !keysBefore.has(key))).toEqual([]);
    expect(await version(target)).toBe(versionBefore);
    const audit = await t.db.owner.query(
      `SELECT 1 FROM audit_logs WHERE venue_id = $1 AND action = 'menu.copied'`,
      [target],
    );
    expect(audit.rowCount).toBe(0);
  });

  it("sold out is the source's state of the day and is not copied; hidden is", async () => {
    // In the source: one product sold out, its modifier too, another product hidden.
    const products = (
      await t.db.owner.query<{ id: string; name_i18n: unknown }>(
        'SELECT id, name_i18n FROM products WHERE venue_id = $1 AND deleted_at IS NULL ORDER BY id',
        [source.venueId],
      )
    ).rows;
    const soldOut = products[0];
    const hidden = products[1];
    await t.db.owner.query('UPDATE products SET available = false WHERE id = $1', [soldOut?.id]);
    await t.db.owner.query('UPDATE products SET active = false WHERE id = $1', [hidden?.id]);
    await t.db.owner.query('UPDATE modifiers SET available = false WHERE venue_id = $1', [
      source.venueId,
    ]);
    try {
      const target = await emptyVenue();
      expect(
        (await copy(target, { fromVenueId: source.venueId, withPrices: true, withImages: false }))
          .status,
      ).toBe(201);
      const after = await menuOf(target);
      expect(after.products.every((row) => row.available === true)).toBe(true);
      expect(after.modifiers.every((row) => row.available === true)).toBe(true);
      const copyOf = (name: unknown) =>
        after.products.find((row) => JSON.stringify(row.name_i18n) === JSON.stringify(name));
      expect(copyOf(hidden?.name_i18n)?.active).toBe(false);
      expect(copyOf(soldOut?.name_i18n)?.active).toBe(true);
    } finally {
      await t.db.owner.query(
        'UPDATE products SET available = true, active = true WHERE id IN ($1, $2)',
        [soldOut?.id, hidden?.id],
      );
      await t.db.owner.query('UPDATE modifiers SET available = true WHERE venue_id = $1', [
        source.venueId,
      ]);
    }
  });

  it('who and what: platform only; an unknown source, or the venue itself, is refused', async () => {
    const target = await emptyVenue();
    const owner = await signIn(t, source.owner.email);
    expect(
      (
        await owner
          .post(`${API}/platform/venues/${source.venueId}/menu/copy`)
          .set(browser)
          .send({ fromVenueId: target, withPrices: true, withImages: false })
      ).status,
    ).toBe(403);
    expect(
      (await copy(target, { fromVenueId: uuidv7(), withPrices: true, withImages: false })).status,
    ).toBe(404);
    const itself = await copy(target, { fromVenueId: target, withPrices: true, withImages: false });
    expect(itself.status).toBe(409);
    expect(itself.body.error.details).toEqual({ reason: 'same_venue' });
  });
});

describe('opening a venue from the wizard', () => {
  it('the same venue sent twice is one venue with one pending owner invitation, and a new link', async () => {
    const id = uuidv7();
    const body = { id, name: 'Dvaput', ownerEmail: 'dvaput@example.test' };
    const first = await admin.post(`${API}/platform/venues`).set(browser).send(body);
    expect(first.status).toBe(201);
    expect(first.body.setupLink.url).toMatch(/\/invitation#token=/);
    const second = await admin.post(`${API}/platform/venues`).set(browser).send(body);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(id);
    expect(second.body.setupLink.url).not.toBe(first.body.setupLink.url);

    const venues = await t.db.owner.query('SELECT 1 FROM venues WHERE id = $1', [id]);
    expect(venues.rowCount).toBe(1);
    const pending = await t.db.owner.query(
      `SELECT 1 FROM venue_invitations WHERE venue_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [id],
    );
    expect(pending.rowCount).toBe(1);
    // The first link no longer works; the second does.
    const tokenOf = (url: string) => url.split('#token=')[1] ?? '';
    const stale = await t
      .request()
      .post(`${API}/auth/invitations/preview`)
      .set(browser)
      .send({ token: tokenOf(first.body.setupLink.url as string) });
    expect(stale.status).toBe(404);
    const fresh = await t
      .request()
      .post(`${API}/auth/invitations/preview`)
      .set(browser)
      .send({ token: tokenOf(second.body.setupLink.url as string) });
    expect(fresh.body).toMatchObject({ venueName: 'Dvaput', role: 'OWNER' });
  });

  it('twice at the same moment: still one venue', async () => {
    const id = uuidv7();
    const body = { id, name: 'Istodobno', ownerEmail: 'istodobno@example.test' };
    const answers = await Promise.all([
      admin.post(`${API}/platform/venues`).set(browser).send(body),
      admin.post(`${API}/platform/venues`).set(browser).send(body),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual([201, 201]);
    expect((await t.db.owner.query('SELECT 1 FROM venues WHERE id = $1', [id])).rowCount).toBe(1);
    const pending = await t.db.owner.query(
      `SELECT 1 FROM venue_invitations WHERE venue_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [id],
    );
    expect(pending.rowCount).toBe(1);
  });

  it('an id another venue has is not a repeat: 409', async () => {
    const taken = await admin
      .post(`${API}/platform/venues`)
      .set(browser)
      .send({ id: source.venueId, name: 'Netko drugi', ownerEmail: 'netko@example.test' });
    expect(taken.status).toBe(409);
    expect(taken.body.error.details).toEqual({ reason: 'venue_id_taken' });
  });
});
