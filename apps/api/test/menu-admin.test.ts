import { MENU_LIMITS, PRICE_MAX_MINOR_UNITS, calendarDay } from '@tableflow/shared';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  IMAGE_TYPE,
  type TestApp,
  type VenueWithUsers,
  browser,
  addMember,
  appInHooks,
  createTestApp,
  createUser,
  createVenue,
  sampleImage,
  signIn,
  uploadImage,
  waitForBlockedStatement,
} from './support/harness.ts';

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let owner: supertest.Agent;
let admin: supertest.Agent;
let waiter: supertest.Agent;
let secondWaiter: supertest.Agent;
let otherOwner: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'menu_admin' });
  a = await createVenue(t, 'A');
  b = await createVenue(t, 'B');
  owner = await signIn(t, a.owner.email);
  admin = await signIn(t, a.platform.email);
  waiter = await signIn(t, a.waiter.email);
  secondWaiter = await signIn(t, a.secondWaiter.email);
  otherOwner = await signIn(t, b.owner.email);
});

afterAll(async () => {
  await t.close();
});

const UNKNOWN_ID = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';

type Body = Record<string, unknown>;
const url = (path: string, venueId = a.venueId) => `${API}/venues/${venueId}/${path}`;
const post = (agent: supertest.Agent, path: string, body: Body, venueId = a.venueId) =>
  agent.post(url(path, venueId)).set(browser).send(body);
const get = (agent: supertest.Agent, path: string, venueId = a.venueId) =>
  agent.get(url(path, venueId));

/** PATCH as an editor who has just read the item (fresh ETag), unless `ifMatch` is given. */
async function patch(
  agent: supertest.Agent,
  path: string,
  body: Body,
  ifMatch?: string,
  venueId = a.venueId,
) {
  const etag = ifMatch ?? (await get(agent, path, venueId)).headers.etag;
  return agent
    .patch(url(path, venueId))
    .set(browser)
    .set('If-Match', etag ?? '"0"')
    .send(body);
}

async function remove(agent: supertest.Agent, path: string, ifMatch?: string, venueId = a.venueId) {
  const etag = ifMatch ?? (await get(agent, path, venueId)).headers.etag;
  return agent
    .delete(url(path, venueId))
    .set(browser)
    .set('If-Match', etag ?? '"0"');
}

interface Audit {
  readonly action: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly actor_user_id: string | null;
}

async function auditOf(entityId: string): Promise<Audit[]> {
  const result = await t.db.owner.query<Audit>(
    `SELECT action, before, after, actor_user_id FROM audit_logs
      WHERE entity_id = $1 ORDER BY created_at, id`,
    [entityId],
  );
  return result.rows;
}

const issuesOf = (response: supertest.Response): { path: string; message: string }[] =>
  (response.body as { error: { details: { issues?: { path: string; message: string }[] } } }).error
    .details.issues ?? [];

let counter = 0;
const unique = (prefix: string) => `${prefix} ${String((counter += 1))}`;

async function newCategory(body: Body = {}, agent = admin, venueId = a.venueId): Promise<string> {
  const response = await post(
    agent,
    'categories',
    { name: { hr: unique('Kategorija') }, ...body },
    venueId,
  );
  expect(response.status).toBe(201);
  return (response.body as { id: string }).id;
}

async function newProduct(body: Body = {}, agent = admin, venueId = a.venueId): Promise<string> {
  const response = await post(
    agent,
    'products',
    {
      categoryId: venueId === a.venueId ? a.categoryId : b.categoryId,
      name: { hr: unique('Proizvod') },
      priceGross: 250,
      ...body,
    },
    venueId,
  );
  expect(response.status).toBe(201);
  return (response.body as { id: string }).id;
}

async function newGroup(body: Body = {}, agent = admin, venueId = a.venueId): Promise<string> {
  const response = await post(
    agent,
    'modifier-groups',
    { name: { hr: unique('Grupa') }, ...body },
    venueId,
  );
  expect(response.status).toBe(201);
  return (response.body as { id: string }).id;
}

async function newModifier(groupId: string, body: Body = {}, agent = admin): Promise<string> {
  const response = await post(agent, `modifier-groups/${groupId}/modifiers`, {
    name: { hr: unique('Dodatak') },
    ...body,
  });
  expect(response.status).toBe(201);
  return (response.body as { id: string }).id;
}

// =============================================================================
// Categories
// =============================================================================

describe('categories', () => {
  it('creates a category with defaults and returns its ETag', async () => {
    const response = await post(admin, 'categories', { name: { hr: 'Sokovi', en: 'Juices' } });
    expect(response.status).toBe(201);
    expect(response.headers.etag).toBe('"0"');
    expect(response.body).toMatchObject({
      name: { hr: 'Sokovi', en: 'Juices' },
      sortOrder: 0,
      active: true,
      version: 0,
    });
    expect(Object.keys(response.body as object).sort()).toEqual([
      'active',
      'createdAt',
      'id',
      'name',
      'sortOrder',
      'updatedAt',
      'version',
    ]);
    const id = (response.body as { id: string }).id;
    expect(await auditOf(id)).toEqual([
      {
        action: 'category.created',
        before: null,
        after: { name: { hr: 'Sokovi', en: 'Juices' }, sortOrder: 0, active: true },
        actor_user_id: a.platform.id,
      },
    ]);
    const stored = await t.db.owner.query<{ venue_id: string }>(
      'SELECT venue_id FROM categories WHERE id = $1',
      [id],
    );
    expect(stored.rows[0]?.venue_id).toBe(a.venueId);
  });

  it.each([
    ['no name', {}],
    ['no Croatian name', { name: { en: 'Juices' } }],
    ['an empty name', { name: { hr: '' } }],
    ['a blank name', { name: { hr: '   ' } }],
    ['a name that is too long', { name: { hr: 'x'.repeat(121) } }],
    ['a name as plain text', { name: 'Sokovi' }],
    ['an unsupported language', { name: { hr: 'Sokovi', fr: 'Jus' } }],
    ['a line break in a name', { name: { hr: 'Sok\novi' } }],
    ['a control character', { name: { hr: 'Sok\u0000ovi' } }],
    ['a negative position', { name: { hr: 'Sokovi' }, sortOrder: -1 }],
    ['a fractional position', { name: { hr: 'Sokovi' }, sortOrder: 1.5 }],
    ['a position that is too large', { name: { hr: 'Sokovi' }, sortOrder: 100_001 }],
    ['active as text', { name: { hr: 'Sokovi' }, active: 'yes' }],
    ['a venue id', { name: { hr: 'Sokovi' }, venueId: UNKNOWN_ID }],
    ['an id', { name: { hr: 'Sokovi' }, id: UNKNOWN_ID }],
    ['a version', { name: { hr: 'Sokovi' }, version: 7 }],
  ])('refuses %s', async (_name, body) => {
    const response = await post(admin, 'categories', body);
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('stores a name exactly as written: markup is text, not HTML', async () => {
    const name = { hr: '<script>alert(1)</script> & "Kava"' };
    const id = await newCategory({ name });
    expect((await get(owner, `categories/${id}`)).body.name).toEqual(name);
  });

  it('lists in display order: position first, then creation', async () => {
    const venue = await createVenue(t, 'Order');
    const agent = await signIn(t, venue.platform.email);
    const make = async (hr: string, sortOrder: number) =>
      (
        (await post(agent, 'categories', { name: { hr }, sortOrder }, venue.venueId)).body as {
          id: string;
        }
      ).id;
    const third = await make('C', 5);
    const first = await make('A', 1);
    const second = await make('B', 5);
    const list = await get(agent, 'categories', venue.venueId);
    // The fixture's category has position 0.
    expect((list.body as { id: string }[]).map((row) => row.id)).toEqual([
      venue.categoryId,
      first,
      third,
      second,
    ]);
  });

  it('updates only with a current If-Match, and audits exactly what changed', async () => {
    const id = await newCategory({ name: { hr: 'Staro' }, sortOrder: 3 });

    const missing = await admin
      .patch(url(`categories/${id}`))
      .set(browser)
      .send({ active: false });
    expect(missing.status).toBe(422);
    expect(issuesOf(missing)).toEqual([{ path: 'headers.if-match', message: 'required' }]);
    for (const header of ['*', 'W/"0"', '"0", "1"', '0', '"abc"']) {
      const invalid = await patch(admin, `categories/${id}`, { active: false }, header);
      expect(invalid.status).toBe(422);
    }

    const updated = await patch(
      admin,
      `categories/${id}`,
      { name: { hr: 'Novo' }, sortOrder: 3 },
      '"0"',
    );
    expect(updated.status).toBe(200);
    expect(updated.headers.etag).toBe('"1"');
    expect(updated.body).toMatchObject({ name: { hr: 'Novo' }, sortOrder: 3, version: 1 });

    const stale = await patch(admin, `categories/${id}`, { active: false }, '"0"');
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expect(stale.body.error.details).toEqual({ current_version: 1 });
    expect((await get(owner, `categories/${id}`)).body.active).toBe(true);

    expect((await auditOf(id)).slice(1)).toEqual([
      {
        action: 'category.updated',
        before: { name: { hr: 'Staro' } },
        // A-223: what it was called, for the owner's log.
        after: { name: { hr: 'Novo' }, subject: { name: { hr: 'Staro' } } },
        actor_user_id: a.platform.id,
      },
    ]);
  });

  it('a change that changes nothing keeps the version and writes no audit entry', async () => {
    const id = await newCategory({ name: { hr: 'Isto', en: 'Same' }, sortOrder: 2 });
    // Same translations in another key order.
    const response = await patch(admin, `categories/${id}`, {
      name: { en: 'Same', hr: 'Isto' },
      sortOrder: 2,
      active: true,
    });
    expect(response.status).toBe(200);
    expect(response.headers.etag).toBe('"0"');
    expect(await auditOf(id)).toHaveLength(1);
  });

  it('refuses an empty or unknown change', async () => {
    const id = await newCategory();
    expect((await patch(admin, `categories/${id}`, {})).status).toBe(422);
    expect((await patch(admin, `categories/${id}`, { deletedAt: null })).status).toBe(422);
    expect((await patch(admin, `categories/${id}`, { version: 5 })).status).toBe(422);
  });

  it('deletes an empty category; one with products is refused', async () => {
    const id = await newCategory({ name: { hr: 'Prazna' } });
    const productId = await newProduct({ categoryId: id });

    const refused = await remove(admin, `categories/${id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.details).toEqual({ reason: 'category_has_products', products: 1 });

    expect((await remove(admin, `products/${productId}`)).status).toBe(204);
    const stale = await remove(admin, `categories/${id}`, '"7"');
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const noHeader = await admin.delete(url(`categories/${id}`)).set(browser);
    expect(noHeader.status).toBe(422);

    expect((await remove(admin, `categories/${id}`)).status).toBe(204);
    expect((await get(owner, `categories/${id}`)).status).toBe(404);
    expect((await patch(admin, `categories/${id}`, { active: false }, '"1"')).status).toBe(404);
    const list = await get(owner, 'categories');
    expect((list.body as { id: string }[]).map((row) => row.id)).not.toContain(id);
    // The row is kept (soft delete).
    const row = await t.db.owner.query<{ deleted_at: Date | null }>(
      'SELECT deleted_at FROM categories WHERE id = $1',
      [id],
    );
    expect(row.rows[0]?.deleted_at).not.toBeNull();
    expect((await auditOf(id)).at(-1)).toMatchObject({
      action: 'category.deleted',
      before: { name: { hr: 'Prazna' } },
    });
  });

  it('a venue cannot have more categories than the limit', async () => {
    const venue = await createVenue(t, 'ManyCategories');
    const agent = await signIn(t, venue.platform.email);
    await t.db.owner.query(
      `INSERT INTO categories (id, venue_id, name_i18n)
       SELECT gen_random_uuid(), $1, jsonb_build_object('hr', 'K' || n) FROM generate_series(1, $2::int) AS n`,
      [venue.venueId, MENU_LIMITS.categoriesPerVenue - 2],
    );
    expect(
      (await post(agent, 'categories', { name: { hr: 'Zadnja' } }, venue.venueId)).status,
    ).toBe(201);
    const full = await post(agent, 'categories', { name: { hr: 'Previše' } }, venue.venueId);
    expect(full.status).toBe(409);
    expect(full.body.error.details).toEqual({
      reason: 'too_many_categories',
      limit: MENU_LIMITS.categoriesPerVenue,
    });
    expect((await get(agent, 'categories', venue.venueId)).body).toHaveLength(
      MENU_LIMITS.categoriesPerVenue,
    );
  });
});

// =============================================================================
// Products
// =============================================================================

describe('products', () => {
  it('creates a product with an image and modifier groups, and audits it', async () => {
    const image = await uploadImage(admin, a.venueId);
    const first = await newGroup();
    const second = await newGroup();
    const response = await post(admin, 'products', {
      categoryId: a.categoryId,
      name: { hr: 'Bijela kava', en: 'Latte' },
      description: { hr: 'S mlijekom.\nVelika šalica.' },
      priceGross: 280,
      imageId: image.id,
      sortOrder: 4,
      available: false,
      modifierGroupIds: [second, first],
    });
    expect(response.status).toBe(201);
    expect(response.headers.etag).toBe('"0"');
    const id = (response.body as { id: string }).id;
    expect(response.body).toMatchObject({
      categoryId: a.categoryId,
      name: { hr: 'Bijela kava', en: 'Latte' },
      description: { hr: 'S mlijekom.\nVelika šalica.' },
      priceGross: 280,
      imageId: image.id,
      imagePath: `${API}/venues/${a.venueId}/media/${image.id}/content`,
      active: true,
      available: false,
      sortOrder: 4,
      modifierGroupIds: [second, first],
      version: 0,
    });
    expect(Object.keys(response.body as object)).not.toContain('currency');
    expect((await owner.get((response.body as { imagePath: string }).imagePath)).status).toBe(200);

    expect(await auditOf(id)).toEqual([
      {
        action: 'product.created',
        before: null,
        after: {
          categoryId: a.categoryId,
          name: { hr: 'Bijela kava', en: 'Latte' },
          priceGross: 280,
          // Introduced after the reference date (A-225): its price, today.
          basePriceGross: 280,
          basePriceDate: calendarDay(new Date(), 'Europe/Zagreb'),
          active: true,
          available: false,
          sortOrder: 4,
          imageId: image.id,
          modifierGroupIds: [second, first],
        },
        actor_user_id: a.platform.id,
      },
    ]);
    const stored = await t.db.owner.query<{ price_gross: number; venue_id: string }>(
      'SELECT price_gross, venue_id FROM products WHERE id = $1',
      [id],
    );
    expect(stored.rows[0]).toEqual({ price_gross: 280, venue_id: a.venueId });
  });

  it('a minimal product has no description, image or groups', async () => {
    const response = await post(admin, 'products', {
      categoryId: a.categoryId,
      name: { hr: 'Voda' },
      priceGross: 0,
    });
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      description: null,
      imageId: null,
      imagePath: null,
      priceGross: 0,
      modifierGroupIds: [],
      active: true,
      available: true,
    });
  });

  it.each([
    ['a decimal price', { priceGross: 3.5 }],
    ['a price as text', { priceGross: '350' }],
    ['a price with a comma', { priceGross: '3,50' }],
    ['a negative price', { priceGross: -1 }],
    ['a price over the maximum', { priceGross: PRICE_MAX_MINOR_UNITS + 1 }],
    ['no price', { priceGross: undefined }],
    ['a price of null', { priceGross: null }],
    ['a currency', { currency: 'USD' }],
    ['a malformed category id', { categoryId: 'kava' }],
    ['a malformed image id', { imageId: 'slika' }],
    ['a description that is too long', { description: { hr: 'x'.repeat(2001) } }],
    ['duplicate modifier groups', { modifierGroupIds: [UNKNOWN_ID, UNKNOWN_ID] }],
    [
      'too many modifier groups',
      {
        modifierGroupIds: Array.from(
          { length: MENU_LIMITS.modifierGroupsPerProduct + 1 },
          (_unused, index) => `0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b${String(10 + index)}`,
        ),
      },
    ],
    ['a venue id', { venueId: UNKNOWN_ID }],
  ])('refuses %s', async (_name, extra) => {
    const response = await post(admin, 'products', {
      categoryId: a.categoryId,
      name: { hr: 'Kava' },
      priceGross: 200,
      ...extra,
    });
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('accepts the maximum price', async () => {
    const response = await post(admin, 'products', {
      categoryId: a.categoryId,
      name: { hr: 'Najskuplje' },
      priceGross: PRICE_MAX_MINOR_UNITS,
    });
    expect(response.status).toBe(201);
    expect(response.body.priceGross).toBe(PRICE_MAX_MINOR_UNITS);
  });

  it('refuses a category that is unknown, deleted or of another venue', async () => {
    const deleted = await newCategory();
    expect((await remove(admin, `categories/${deleted}`)).status).toBe(204);
    for (const categoryId of [UNKNOWN_ID, deleted, b.categoryId]) {
      const response = await post(admin, 'products', {
        categoryId,
        name: { hr: 'Kava' },
        priceGross: 200,
      });
      expect(response.status).toBe(422);
      expect(issuesOf(response)).toEqual([{ path: 'categoryId', message: 'unknown_category' }]);
    }
  });

  it('refuses an image that is unknown, of another venue, deleted or not processed yet', async () => {
    const deleted = await uploadImage(admin, a.venueId);
    await admin.delete(url(`media/${deleted.id}`)).set(browser);
    const foreign = await uploadImage(admin, b.venueId);
    const bytes = await sampleImage();
    const pending = await post(admin, 'media', {
      contentType: IMAGE_TYPE.jpeg,
      sizeBytes: bytes.length,
    });
    const pendingId = (pending.body as { media: { id: string } }).media.id;

    for (const [imageId, message] of [
      [UNKNOWN_ID, 'unknown_image'],
      [deleted.id, 'unknown_image'],
      [foreign.id, 'unknown_image'],
      [pendingId, 'image_not_ready'],
    ] as const) {
      const created = await post(admin, 'products', {
        categoryId: a.categoryId,
        name: { hr: 'Kava' },
        priceGross: 200,
        imageId,
      });
      expect(created.status).toBe(422);
      expect(issuesOf(created)).toEqual([{ path: 'imageId', message }]);
      const updated = await patch(admin, `products/${a.secondProductId}`, { imageId });
      expect(updated.status).toBe(422);
      expect(issuesOf(updated)).toEqual([{ path: 'imageId', message }]);
    }
    expect((await get(owner, `products/${a.secondProductId}`)).body.imageId).toBeNull();
  });

  it('refuses modifier groups that are unknown, deleted or of another venue', async () => {
    const good = await newGroup();
    const deleted = await newGroup();
    expect((await remove(admin, `modifier-groups/${deleted}`)).status).toBe(204);
    for (const bad of [UNKNOWN_ID, deleted, b.modifierGroupId]) {
      const response = await post(admin, 'products', {
        categoryId: a.categoryId,
        name: { hr: 'Kava' },
        priceGross: 200,
        modifierGroupIds: [good, bad],
      });
      expect(response.status).toBe(422);
      expect(issuesOf(response)).toEqual([
        { path: 'modifierGroupIds', message: 'unknown_modifier_group' },
      ]);
    }
  });

  it('a price change is audited as its own entry, with the old and the new price', async () => {
    const id = await newProduct({ priceGross: 250, name: { hr: 'Espresso' } });

    const onlyPrice = await patch(admin, `products/${id}`, { priceGross: 270 });
    expect(onlyPrice.status).toBe(200);
    expect(onlyPrice.body).toMatchObject({ priceGross: 270, version: 1 });

    const both = await patch(admin, `products/${id}`, {
      priceGross: 300,
      name: { hr: 'Dupli espresso' },
      available: false,
    });
    expect(both.status).toBe(200);
    expect(both.body).toMatchObject({ priceGross: 300, version: 2 });

    expect((await auditOf(id)).slice(1)).toEqual([
      {
        action: 'product.price_changed',
        before: { priceGross: 250 },
        after: { priceGross: 270, subject: { name: { hr: 'Espresso' } } },
        actor_user_id: a.platform.id,
      },
      {
        action: 'product.price_changed',
        before: { priceGross: 270 },
        after: { priceGross: 300, subject: { name: { hr: 'Espresso' } } },
        actor_user_id: a.platform.id,
      },
      {
        action: 'product.updated',
        before: { name: { hr: 'Espresso' }, available: true },
        after: {
          name: { hr: 'Dupli espresso' },
          available: false,
          subject: { name: { hr: 'Espresso' } },
        },
        actor_user_id: a.platform.id,
      },
    ]);
  });

  it('sending the same price is not a price change', async () => {
    const id = await newProduct({ priceGross: 250 });
    const response = await patch(admin, `products/${id}`, { priceGross: 250 });
    expect(response.status).toBe(200);
    expect(response.body.version).toBe(0);
    expect((await auditOf(id)).map((entry) => entry.action)).toEqual(['product.created']);
  });

  it('a price is never accepted as a decimal or as text on update either', async () => {
    const id = await newProduct({ priceGross: 250 });
    for (const priceGross of [2.5, '250', '2,50', -5, null]) {
      expect((await patch(admin, `products/${id}`, { priceGross })).status).toBe(422);
    }
    expect((await get(owner, `products/${id}`)).body.priceGross).toBe(250);
  });

  it('modifier groups can be attached, reordered, detached and attached again', async () => {
    const [g1, g2, g3] = [await newGroup(), await newGroup(), await newGroup()];
    const id = await newProduct({ modifierGroupIds: [g1, g2] });
    const groupsOf = async () =>
      ((await get(owner, `products/${id}`)).body as { modifierGroupIds: string[] })
        .modifierGroupIds;

    expect((await patch(admin, `products/${id}`, { modifierGroupIds: [g2, g1] })).status).toBe(200);
    expect(await groupsOf()).toEqual([g2, g1]);
    expect((await patch(admin, `products/${id}`, { modifierGroupIds: [g3] })).status).toBe(200);
    expect(await groupsOf()).toEqual([g3]);
    expect((await patch(admin, `products/${id}`, { modifierGroupIds: [g1, g3] })).status).toBe(200);
    expect(await groupsOf()).toEqual([g1, g3]);
    expect((await patch(admin, `products/${id}`, { modifierGroupIds: [] })).status).toBe(200);
    expect(await groupsOf()).toEqual([]);

    // Attached again in the very position it had before it was detached.
    expect((await patch(admin, `products/${id}`, { modifierGroupIds: [g1] })).status).toBe(200);
    expect(await groupsOf()).toEqual([g1]);
    expect((await patch(admin, `products/${id}`, { modifierGroupIds: [] })).status).toBe(200);
    expect((await patch(admin, `products/${id}`, { modifierGroupIds: [g1] })).status).toBe(200);
    expect(await groupsOf()).toEqual([g1]);
    expect((await patch(admin, `products/${id}`, { modifierGroupIds: [] })).status).toBe(200);
    expect(await groupsOf()).toEqual([]);

    // One row per pair, ever: an attachment is revived, not duplicated.
    const rows = await t.db.owner.query<{ n: string }>(
      'SELECT count(*) AS n FROM product_modifier_groups WHERE product_id = $1',
      [id],
    );
    expect(Number(rows.rows[0]?.n)).toBe(3);
    const audit = await auditOf(id);
    expect(audit.at(-1)).toMatchObject({
      action: 'product.updated',
      before: { modifierGroupIds: [g1] },
      after: { modifierGroupIds: [] },
    });
    expect((await get(owner, `products/${id}`)).body.version).toBe(8);
  });

  it('description and image can be removed with null; the category can change', async () => {
    const image = await uploadImage(admin, a.venueId);
    const category = await newCategory();
    const id = await newProduct({ description: { hr: 'Opis' }, imageId: image.id });

    const response = await patch(admin, `products/${id}`, {
      description: null,
      imageId: null,
      categoryId: category,
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      description: null,
      imageId: null,
      imagePath: null,
      categoryId: category,
    });
    const row = await t.db.owner.query<{ description_i18n: unknown }>(
      'SELECT description_i18n FROM products WHERE id = $1',
      [id],
    );
    // SQL NULL, not the JSON value null.
    expect(row.rows[0]?.description_i18n).toBeNull();
    const isSqlNull = await t.db.owner.query<{ is_null: boolean }>(
      'SELECT description_i18n IS NULL AS is_null FROM products WHERE id = $1',
      [id],
    );
    expect(isSqlNull.rows[0]?.is_null).toBe(true);

    const moved = await patch(admin, `products/${id}`, { categoryId: UNKNOWN_ID });
    expect(moved.status).toBe(422);
    expect(issuesOf(moved)).toEqual([{ path: 'categoryId', message: 'unknown_category' }]);
  });

  it('needs a current If-Match; of two simultaneous edits exactly one wins', async () => {
    const id = await newProduct({ priceGross: 100 });
    expect(
      (
        await admin
          .patch(url(`products/${id}`))
          .set(browser)
          .send({ priceGross: 1 })
      ).status,
    ).toBe(422);

    const [first, second] = await Promise.all([
      patch(admin, `products/${id}`, { priceGross: 111 }, '"0"'),
      patch(admin, `products/${id}`, { priceGross: 222 }, '"0"'),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const winner = first.status === 200 ? 111 : 222;
    const product = await get(owner, `products/${id}`);
    expect(product.body).toMatchObject({ priceGross: winner, version: 1 });
    expect(
      (await auditOf(id)).filter((entry) => entry.action === 'product.price_changed'),
    ).toHaveLength(1);
  });

  it('deletes softly; the image it showed can be deleted afterwards', async () => {
    const image = await uploadImage(admin, a.venueId);
    const group = await newGroup();
    const id = await newProduct({
      imageId: image.id,
      modifierGroupIds: [group],
      name: { hr: 'Stari' },
    });

    const inUse = await admin.delete(url(`media/${image.id}`)).set(browser);
    expect(inUse.status).toBe(409);
    expect(inUse.body.error.details).toEqual({ reason: 'image_in_use' });

    expect((await admin.delete(url(`products/${id}`)).set(browser)).status).toBe(422);
    expect((await remove(admin, `products/${id}`, '"3"')).status).toBe(409);
    expect((await remove(admin, `products/${id}`)).status).toBe(204);
    expect((await get(owner, `products/${id}`)).status).toBe(404);
    expect((await patch(admin, `products/${id}`, { priceGross: 1 }, '"1"')).status).toBe(404);
    expect((await remove(admin, `products/${id}`, '"1"')).status).toBe(404);
    const list = await get(owner, 'products');
    expect((list.body as { id: string }[]).map((row) => row.id)).not.toContain(id);

    const row = await t.db.owner.query<{ deleted_at: Date | null; image_id: string | null }>(
      'SELECT deleted_at, image_id FROM products WHERE id = $1',
      [id],
    );
    expect(row.rows[0]?.deleted_at).not.toBeNull();
    expect((await auditOf(id)).at(-1)).toMatchObject({
      action: 'product.deleted',
      before: { name: { hr: 'Stari' }, priceGross: 250 },
    });
    // Nothing shows the image any more, and the group is free again.
    expect((await admin.delete(url(`media/${image.id}`)).set(browser)).status).toBe(204);
    expect((await remove(admin, `modifier-groups/${group}`)).status).toBe(204);
  });

  it('lists in display order and filters by category', async () => {
    const venue = await createVenue(t, 'Products');
    const agent = await signIn(t, venue.platform.email);
    const category = await newCategory({}, agent, venue.venueId);
    const late = await newProduct({ categoryId: category, sortOrder: 9 }, agent, venue.venueId);
    const early = await newProduct({ categoryId: category, sortOrder: 1 }, agent, venue.venueId);

    const all = await get(agent, 'products', venue.venueId);
    const ids = (all.body as { id: string }[]).map((row) => row.id);
    // The two fixture products share position 0 (and were created in the same instant).
    expect(ids.slice(0, 2).sort()).toEqual([venue.productId, venue.secondProductId].sort());
    expect(ids.slice(2)).toEqual([early, late]);
    const filtered = await get(agent, `products?categoryId=${category}`, venue.venueId);
    expect((filtered.body as { id: string }[]).map((row) => row.id)).toEqual([early, late]);
    expect((await get(agent, `products?categoryId=${UNKNOWN_ID}`, venue.venueId)).body).toEqual([]);
    expect((await get(agent, 'products?categoryId=kava', venue.venueId)).status).toBe(422);
    expect((await get(agent, 'products?venueId=x', venue.venueId)).status).toBe(422);
  });

  it('a venue cannot have more products than the limit', async () => {
    const venue = await createVenue(t, 'ManyProducts');
    const agent = await signIn(t, venue.platform.email);
    await t.db.owner.query(
      `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross)
       SELECT gen_random_uuid(), $1, $2, jsonb_build_object('hr', 'P' || n), 100
         FROM generate_series(1, $3::int) AS n`,
      [venue.venueId, venue.categoryId, MENU_LIMITS.productsPerVenue - 3],
    );
    const body = { categoryId: venue.categoryId, name: { hr: 'Zadnji' }, priceGross: 100 };
    expect((await post(agent, 'products', body, venue.venueId)).status).toBe(201);
    const full = await post(agent, 'products', body, venue.venueId);
    expect(full.status).toBe(409);
    expect(full.body.error.details).toEqual({
      reason: 'too_many_products',
      limit: MENU_LIMITS.productsPerVenue,
    });
    expect((await get(agent, 'products', venue.venueId)).body).toHaveLength(
      MENU_LIMITS.productsPerVenue,
    );
  });

  it('a product is never created in a category that is being deleted', async () => {
    for (let round = 0; round < 8; round += 1) {
      const category = await newCategory();
      const [created, deleted] = await Promise.all([
        post(admin, 'products', { categoryId: category, name: { hr: 'Utrka' }, priceGross: 100 }),
        remove(admin, `categories/${category}`, '"0"'),
      ]);
      // Either order is fine; a product in a deleted category is not.
      expect([
        [201, 409],
        [422, 204],
      ]).toContainEqual([created.status, deleted.status]);
      const orphans = await t.db.owner.query<{ n: string }>(
        `SELECT count(*) AS n FROM products p JOIN categories c ON c.id = p.category_id
          WHERE c.id = $1 AND c.deleted_at IS NOT NULL AND p.deleted_at IS NULL`,
        [category],
      );
      expect(Number(orphans.rows[0]?.n)).toBe(0);
    }
  });

  it('an image deleted at the same moment cannot be attached', async () => {
    const image = await uploadImage(admin, a.venueId);
    const id = await newProduct();
    const blocker = await t.db.owner.connect();
    try {
      await blocker.query('BEGIN');
      // A deletion of the image that has not committed yet.
      await blocker.query('UPDATE media_assets SET deleted_at = now() WHERE id = $1', [image.id]);
      const pending = patch(admin, `products/${id}`, { imageId: image.id }, '"0"').then((r) => r);
      await waitForBlockedStatement(t);
      await blocker.query('COMMIT');
      const response = await pending;
      expect(response.status).toBe(422);
      expect(issuesOf(response)).toEqual([{ path: 'imageId', message: 'unknown_image' }]);
    } finally {
      blocker.release();
    }
    expect((await get(owner, `products/${id}`)).body).toMatchObject({ imageId: null, version: 0 });
  });
});

// =============================================================================
// Modifier groups and modifiers
// =============================================================================

describe('modifier groups', () => {
  it('creates a group: optional, at most one, unless told otherwise', async () => {
    const response = await post(admin, 'modifier-groups', { name: { hr: 'Mlijeko' } });
    expect(response.status).toBe(201);
    expect(response.headers.etag).toBe('"0"');
    expect(response.body).toMatchObject({
      name: { hr: 'Mlijeko' },
      minSelect: 0,
      maxSelect: 1,
      sortOrder: 0,
      active: true,
      modifiers: [],
      version: 0,
    });
    const id = (response.body as { id: string }).id;
    expect((await auditOf(id))[0]).toMatchObject({
      action: 'modifier_group.created',
      after: { name: { hr: 'Mlijeko' }, minSelect: 0, maxSelect: 1 },
      actor_user_id: a.platform.id,
    });

    const required = await post(admin, 'modifier-groups', {
      name: { hr: 'Veličina' },
      minSelect: 1,
      maxSelect: 1,
    });
    expect(required.body).toMatchObject({ minSelect: 1, maxSelect: 1 });
  });

  it.each([
    ['more required than allowed', { minSelect: 2, maxSelect: 1 }],
    ['a minimum above the default maximum', { minSelect: 2 }],
    ['a maximum of zero', { maxSelect: 0 }],
    ['a negative minimum', { minSelect: -1 }],
    ['a maximum over the limit', { maxSelect: 51 }],
    ['a fractional maximum', { maxSelect: 1.5 }],
    ['modifiers in the same request', { modifiers: [] }],
  ])('refuses %s', async (_name, extra) => {
    const response = await post(admin, 'modifier-groups', { name: { hr: 'Grupa' }, ...extra });
    expect(response.status).toBe(422);
  });

  it('checks the selection rule against what is stored when only one side changes', async () => {
    const id = await newGroup({ minSelect: 1, maxSelect: 2 });
    const tooHigh = await patch(admin, `modifier-groups/${id}`, { minSelect: 3 });
    expect(tooHigh.status).toBe(422);
    expect(issuesOf(tooHigh)).toEqual([{ path: 'minSelect', message: 'min_exceeds_max' }]);
    const tooLow = await patch(admin, `modifier-groups/${id}`, { maxSelect: 1, minSelect: 2 });
    expect(tooLow.status).toBe(422);

    const ok = await patch(admin, `modifier-groups/${id}`, { minSelect: 2 });
    expect(ok.status).toBe(200);
    expect(ok.headers.etag).toBe('"1"');
    expect(ok.body).toMatchObject({ minSelect: 2, maxSelect: 2, version: 1 });
    const both = await patch(admin, `modifier-groups/${id}`, { minSelect: 0, maxSelect: 1 });
    expect(both.body).toMatchObject({ minSelect: 0, maxSelect: 1, version: 2 });
    expect((await auditOf(id)).at(-1)).toMatchObject({
      action: 'modifier_group.updated',
      before: { minSelect: 2, maxSelect: 2 },
      after: { minSelect: 0, maxSelect: 1 },
    });

    expect((await patch(admin, `modifier-groups/${id}`, { active: false }, '"0"')).status).toBe(
      409,
    );
    expect(
      (
        await admin
          .patch(url(`modifier-groups/${id}`))
          .set(browser)
          .send({ active: false })
      ).status,
    ).toBe(422);
  });

  it('a group that a product offers cannot be deleted; a free one goes with its modifiers', async () => {
    const group = await newGroup({ name: { hr: 'Šećer' } });
    const modifier = await newModifier(group);
    await newModifier(group);
    const product = await newProduct({ modifierGroupIds: [group] });

    const refused = await remove(admin, `modifier-groups/${group}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.details).toEqual({ reason: 'modifier_group_in_use', products: 1 });

    expect((await patch(admin, `products/${product}`, { modifierGroupIds: [] })).status).toBe(200);
    expect((await remove(admin, `modifier-groups/${group}`, '"9"')).status).toBe(409);
    expect((await remove(admin, `modifier-groups/${group}`)).status).toBe(204);
    expect((await get(owner, `modifier-groups/${group}`)).status).toBe(404);
    expect((await get(owner, `modifier-groups/${group}/modifiers/${modifier}`)).status).toBe(404);
    expect(
      (await post(admin, `modifier-groups/${group}/modifiers`, { name: { hr: 'Kasno' } })).status,
    ).toBe(404);
    const rows = await t.db.owner.query<{ n: string }>(
      'SELECT count(*) AS n FROM modifiers WHERE group_id = $1 AND deleted_at IS NOT NULL',
      [group],
    );
    expect(Number(rows.rows[0]?.n)).toBe(2);
    expect((await auditOf(group)).at(-1)).toMatchObject({
      action: 'modifier_group.deleted',
      before: { name: { hr: 'Šećer' }, modifiers: 2 },
    });
    // It cannot be attached any more.
    const attach = await patch(admin, `products/${product}`, { modifierGroupIds: [group] });
    expect(attach.status).toBe(422);
  });

  it('a group offered only by a deleted product can be deleted', async () => {
    const group = await newGroup();
    const product = await newProduct({ modifierGroupIds: [group] });
    expect((await remove(admin, `products/${product}`)).status).toBe(204);
    expect((await remove(admin, `modifier-groups/${group}`)).status).toBe(204);
  });

  it('a venue cannot have more groups than the limit', async () => {
    const venue = await createVenue(t, 'ManyGroups');
    const agent = await signIn(t, venue.platform.email);
    await t.db.owner.query(
      `INSERT INTO modifier_groups (id, venue_id, name_i18n)
       SELECT gen_random_uuid(), $1, jsonb_build_object('hr', 'G' || n) FROM generate_series(1, $2::int) AS n`,
      [venue.venueId, MENU_LIMITS.modifierGroupsPerVenue - 2],
    );
    expect(
      (await post(agent, 'modifier-groups', { name: { hr: 'Zadnja' } }, venue.venueId)).status,
    ).toBe(201);
    const full = await post(agent, 'modifier-groups', { name: { hr: 'Previše' } }, venue.venueId);
    expect(full.status).toBe(409);
    expect(full.body.error.details).toEqual({
      reason: 'too_many_modifier_groups',
      limit: MENU_LIMITS.modifierGroupsPerVenue,
    });
  });
});

describe('modifiers', () => {
  it('adds modifiers to a group; the group shows them in display order', async () => {
    const group = await newGroup();
    const response = await post(admin, `modifier-groups/${group}/modifiers`, {
      name: { hr: 'Zobeno mlijeko', en: 'Oat milk' },
      priceDeltaGross: 50,
      sortOrder: 2,
    });
    expect(response.status).toBe(201);
    expect(response.headers.etag).toBe('"0"');
    expect(response.body).toMatchObject({
      groupId: group,
      name: { hr: 'Zobeno mlijeko', en: 'Oat milk' },
      priceDeltaGross: 50,
      active: true,
      available: true,
      sortOrder: 2,
      version: 0,
    });
    const second = await newModifier(group, { sortOrder: 1 });
    const free = await post(admin, `modifier-groups/${group}/modifiers`, { name: { hr: 'Bez' } });
    expect(free.body.priceDeltaGross).toBe(0);

    const first = (response.body as { id: string }).id;
    const view = await get(owner, `modifier-groups/${group}`);
    expect((view.body as { modifiers: { id: string }[] }).modifiers.map((m) => m.id)).toEqual([
      (free.body as { id: string }).id,
      second,
      first,
    ]);
    // Adding a modifier does not change the group's own version.
    expect(view.headers.etag).toBe('"0"');
    expect((await auditOf(first))[0]).toMatchObject({
      action: 'modifier.created',
      after: { groupId: group, priceDeltaGross: 50 },
      actor_user_id: a.platform.id,
    });
  });

  it.each([
    ['a negative price', { priceDeltaGross: -50 }],
    ['a decimal price', { priceDeltaGross: 0.5 }],
    ['a price as text', { priceDeltaGross: '50' }],
    ['no name', { name: undefined }],
    ['a group id in the body', { groupId: UNKNOWN_ID }],
  ])('refuses %s', async (_name, extra) => {
    const response = await post(admin, `modifier-groups/${a.modifierGroupId}/modifiers`, {
      name: { hr: 'Dodatak' },
      ...extra,
    });
    expect(response.status).toBe(422);
  });

  it('updates with If-Match; a price change is its own audit entry', async () => {
    const group = await newGroup();
    const id = await newModifier(group, { priceDeltaGross: 50, name: { hr: 'Staro' } });
    const path = `modifier-groups/${group}/modifiers/${id}`;

    expect((await admin.patch(url(path)).set(browser).send({ available: false })).status).toBe(422);
    const response = await patch(admin, path, { priceDeltaGross: 70, name: { hr: 'Novo' } });
    expect(response.status).toBe(200);
    expect(response.headers.etag).toBe('"1"');
    expect(response.body).toMatchObject({ priceDeltaGross: 70, name: { hr: 'Novo' }, version: 1 });
    expect((await patch(admin, path, { available: false }, '"0"')).status).toBe(409);
    expect((await patch(admin, path, { priceDeltaGross: 70 })).body.version).toBe(1);
    expect((await patch(admin, path, { priceDeltaGross: -1 })).status).toBe(422);

    expect((await auditOf(id)).slice(1)).toEqual([
      {
        action: 'modifier.price_changed',
        before: { priceDeltaGross: 50 },
        after: { priceDeltaGross: 70, subject: { name: { hr: 'Staro' } } },
        actor_user_id: a.platform.id,
      },
      {
        action: 'modifier.updated',
        before: { name: { hr: 'Staro' } },
        after: { name: { hr: 'Novo' }, subject: { name: { hr: 'Staro' } } },
        actor_user_id: a.platform.id,
      },
    ]);
  });

  it('deletes a modifier softly', async () => {
    const group = await newGroup();
    const id = await newModifier(group, { name: { hr: 'Briše se' }, priceDeltaGross: 30 });
    const path = `modifier-groups/${group}/modifiers/${id}`;
    expect((await admin.delete(url(path)).set(browser)).status).toBe(422);
    expect((await remove(admin, path, '"4"')).status).toBe(409);
    expect((await remove(admin, path)).status).toBe(204);
    expect((await get(owner, path)).status).toBe(404);
    expect((await get(owner, `modifier-groups/${group}`)).body.modifiers).toEqual([]);
    const row = await t.db.owner.query<{ deleted_at: Date | null }>(
      'SELECT deleted_at FROM modifiers WHERE id = $1',
      [id],
    );
    expect(row.rows[0]?.deleted_at).not.toBeNull();
    expect((await auditOf(id)).at(-1)).toMatchObject({
      action: 'modifier.deleted',
      before: { groupId: group, name: { hr: 'Briše se' }, priceDeltaGross: 30 },
    });
  });

  it('a modifier is reachable only through its own group', async () => {
    const group = await newGroup();
    const other = await newGroup();
    const id = await newModifier(group);
    const wrong = `modifier-groups/${other}/modifiers/${id}`;
    expect((await get(owner, wrong)).status).toBe(404);
    expect((await patch(admin, wrong, { available: false }, '"0"')).status).toBe(404);
    expect((await remove(admin, wrong, '"0"')).status).toBe(404);
    expect((await get(owner, `modifier-groups/${group}/modifiers/${id}`)).body.available).toBe(
      true,
    );
  });

  it('a group cannot have more modifiers than the limit', async () => {
    const group = await newGroup();
    await t.db.owner.query(
      `INSERT INTO modifiers (id, venue_id, group_id, name_i18n)
       SELECT gen_random_uuid(), $1, $2, jsonb_build_object('hr', 'M' || n) FROM generate_series(1, $3::int) AS n`,
      [a.venueId, group, MENU_LIMITS.modifiersPerGroup - 1],
    );
    const last = await newModifier(group);
    const full = await post(admin, `modifier-groups/${group}/modifiers`, {
      name: { hr: 'Previše' },
    });
    expect(full.status).toBe(409);
    expect(full.body.error.details).toEqual({
      reason: 'too_many_modifiers',
      limit: MENU_LIMITS.modifiersPerGroup,
    });
    // Deleting one makes room again.
    expect((await remove(admin, `modifier-groups/${group}/modifiers/${last}`)).status).toBe(204);
    expect(
      (await post(admin, `modifier-groups/${group}/modifiers`, { name: { hr: 'Stane' } })).status,
    ).toBe(201);
  });
});

// =============================================================================
// Who may do what
// =============================================================================

describe('roles and tenants', () => {
  it('waiters read the menu and change nothing', async () => {
    const group = await newGroup();
    const modifier = await newModifier(group);
    const product = await newProduct();
    const category = await newCategory();
    for (const agent of [waiter, secondWaiter]) {
      for (const path of [
        'menu',
        'categories',
        `categories/${category}`,
        'products',
        `products/${product}`,
        'modifier-groups',
        `modifier-groups/${group}`,
        `modifier-groups/${group}/modifiers/${modifier}`,
      ]) {
        expect((await get(agent, path)).status).toBe(200);
      }
      const writes = [
        await post(agent, 'categories', { name: { hr: 'X' } }),
        await post(agent, 'products', { categoryId: category, name: { hr: 'X' }, priceGross: 1 }),
        await post(agent, 'modifier-groups', { name: { hr: 'X' } }),
        await post(agent, `modifier-groups/${group}/modifiers`, { name: { hr: 'X' } }),
        await patch(agent, `categories/${category}`, { active: false }),
        await patch(agent, `products/${product}`, { priceGross: 1 }),
        await patch(agent, `products/${product}`, { available: false }),
        await patch(agent, `modifier-groups/${group}`, { active: false }),
        await patch(agent, `modifier-groups/${group}/modifiers/${modifier}`, { available: false }),
        await remove(agent, `categories/${category}`),
        await remove(agent, `products/${product}`),
        await remove(agent, `modifier-groups/${group}`),
        await remove(agent, `modifier-groups/${group}/modifiers/${modifier}`),
      ];
      for (const response of writes) {
        expect(response.status).toBe(403);
        expect(response.body.error.code).toBe('FORBIDDEN');
      }
    }
    expect((await get(owner, `products/${product}`)).body).toMatchObject({
      priceGross: 250,
      available: true,
      version: 0,
    });
  });

  it('the owner sees the whole menu and changes only a price and "sold out" (A-213)', async () => {
    const group = await newGroup();
    const modifier = await newModifier(group);
    const product = await newProduct();
    const category = await newCategory();
    const writes = [
      await post(owner, 'categories', { name: { hr: 'X' } }),
      await post(owner, 'products', { categoryId: category, name: { hr: 'X' }, priceGross: 1 }),
      await post(owner, 'modifier-groups', { name: { hr: 'X' } }),
      await post(owner, `modifier-groups/${group}/modifiers`, { name: { hr: 'X' } }),
      await patch(owner, `categories/${category}`, { active: false }),
      // The general edit stays the platform's, also for the price alone.
      await patch(owner, `products/${product}`, { priceGross: 1 }),
      await patch(owner, `modifier-groups/${group}`, { active: false }),
      await patch(owner, `modifier-groups/${group}/modifiers/${modifier}`, { available: false }),
      await remove(owner, `categories/${category}`),
      await remove(owner, `products/${product}`),
      await remove(owner, `modifier-groups/${group}`),
      await remove(owner, `modifier-groups/${group}/modifiers/${modifier}`),
    ];
    for (const response of writes) {
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('FORBIDDEN');
    }

    const price = (body: Body, ifMatch: string) =>
      owner
        .put(url(`products/${product}/price`))
        .set(browser)
        .set('If-Match', ifMatch)
        .send(body);
    // Only the price: nothing else rides along.
    expect((await price({ priceGross: 300, name: { hr: 'Y' } }, '"0"')).status).toBe(422);
    expect((await price({ priceGross: 3.5 }, '"0"')).status).toBe(422);
    expect(
      (
        await owner
          .put(url(`products/${product}/price`))
          .set(browser)
          .send({ priceGross: 300 })
      ).status,
    ).toBe(422);
    const changed = await price({ priceGross: 300 }, '"0"');
    expect(changed.status).toBe(200);
    expect(changed.headers.etag).toBe('"1"');
    expect(changed.body).toMatchObject({ priceGross: 300, version: 1 });
    // A stale version is refused; the same price again changes nothing.
    expect((await price({ priceGross: 310 }, '"0"')).status).toBe(409);
    const same = await price({ priceGross: 300 }, '"1"');
    expect(same.status).toBe(200);
    expect(same.body.version).toBe(1);
    expect(await auditOf(product)).toContainEqual({
      action: 'product.price_changed',
      before: { priceGross: 250 },
      after: { priceGross: 300, subject: { name: expect.any(Object) as unknown } },
      actor_user_id: a.owner.id,
    });

    const soldOut = await owner
      .patch(url(`products/${product}/availability`))
      .set(browser)
      .send({ available: false });
    expect(soldOut.status).toBe(200);

    // Waiters and the platform do not change prices this way.
    for (const agent of [waiter, admin]) {
      const refused = await agent
        .put(url(`products/${product}/price`))
        .set(browser)
        .set('If-Match', '"1"')
        .send({ priceGross: 1 });
      expect([403, 404]).toContain(refused.status);
    }
  });

  it('items of another venue do not exist here, in any direction', async () => {
    const group = await newGroup();
    const modifier = await newModifier(group);
    const product = await newProduct();
    const category = await newCategory();
    // Inside venue B, naming things of venue A.
    for (const path of [
      `categories/${category}`,
      `products/${product}`,
      `modifier-groups/${group}`,
      `modifier-groups/${group}/modifiers/${modifier}`,
      `modifier-groups/${b.modifierGroupId}/modifiers/${modifier}`,
    ]) {
      expect((await get(otherOwner, path, b.venueId)).status).toBe(404);
      expect((await patch(admin, path, { active: false }, '"0"', b.venueId)).status).toBe(404);
      expect((await remove(admin, path, '"0"', b.venueId)).status).toBe(404);
    }
    expect(
      (await post(admin, `modifier-groups/${group}/modifiers`, { name: { hr: 'X' } }, b.venueId))
        .status,
    ).toBe(404);
    // Nothing of A was touched.
    expect((await get(owner, `categories/${category}`)).body).toMatchObject({
      active: true,
      version: 0,
    });
    expect((await get(owner, `modifier-groups/${group}`)).body.modifiers).toHaveLength(1);

    const menuB = await get(otherOwner, 'menu', b.venueId);
    const text = JSON.stringify(menuB.body);
    for (const id of [category, product, group, modifier, a.venueId])
      expect(text).not.toContain(id);
  });

  it('an owner demoted in the middle of a price change does not get it through', async () => {
    const venue = await createVenue(t, 'DemotedMenu');
    const agent = await signIn(t, venue.owner.email);
    // A second owner, so the first may become a waiter (the last owner stays).
    const extra = await createUser(t, 'second-owner-demoted@example.test');
    await addMember(t, venue.venueId, extra.id, 'OWNER');
    const blocker = await t.db.owner.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM venues WHERE id = $1 FOR UPDATE', [venue.venueId]);
      const pending = agent
        .put(`${API}/venues/${venue.venueId}/products/${venue.productId}/price`)
        .set(browser)
        .set('If-Match', '"0"')
        .send({ priceGross: 1 })
        .then((r) => r);
      await waitForBlockedStatement(t);
      await blocker.query(`UPDATE venue_members SET roles = '{WAITER}' WHERE id = $1`, [
        venue.ownerMemberId,
      ]);
      await blocker.query('COMMIT');
      const response = await pending;
      expect(response.status).toBe(403);
      expect(response.body.error.details).toEqual({ reason: 'membership_changed' });
    } finally {
      blocker.release();
    }
    const row = await t.db.owner.query<{ price_gross: number }>(
      'SELECT price_gross FROM products WHERE id = $1',
      [venue.productId],
    );
    expect(row.rows[0]?.price_gross).toBe(venue.productPrice);
  });
});

// =============================================================================
// The whole menu for staff
// =============================================================================

describe('rate limit of menu changes', () => {
  const limitedApp = appInHooks({
    database: 'menu_admin_rate',
    rateLimits: { menuWritePerUser: { limit: 3, windowSeconds: 600 } },
  });

  it('limits changes per user across the whole menu; reading is not limited', async () => {
    const limited = limitedApp();
    {
      const venue = await createVenue(limited, 'L');
      const agent = await signIn(limited, venue.platform.email);
      const base = `${API}/venues/${venue.venueId}`;
      const statuses = [
        (
          await agent
            .post(`${base}/categories`)
            .set(browser)
            .send({ name: { hr: 'A' } })
        ).status,
        (
          await agent
            .post(`${base}/modifier-groups`)
            .set(browser)
            .send({ name: { hr: 'B' } })
        ).status,
        (
          await agent
            .patch(`${base}/products/${venue.productId}`)
            .set(browser)
            .set('If-Match', '"0"')
            .send({ priceGross: 999 })
        ).status,
      ];
      expect(statuses).toEqual([201, 201, 200]);
      const refused = await agent
        .patch(`${base}/products/${venue.productId}`)
        .set(browser)
        .set('If-Match', '"1"')
        .send({ priceGross: 1 });
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('RATE_LIMITED');
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      expect((await agent.get(`${base}/products/${venue.productId}`)).body.priceGross).toBe(999);
      expect((await agent.get(`${base}/menu`)).status).toBe(200);
      // Another platform administrator has their own budget.
      const second = await createUser(limited, 'second-platform@example.test', 'Druga platforma', {
        platformAdmin: true,
      });
      const other = await signIn(limited, second.email);
      expect(
        (
          await other
            .post(`${base}/categories`)
            .set(browser)
            .send({ name: { hr: 'C' } })
        ).status,
      ).toBe(201);
    }
  });
});

describe('version ETags are for If-Match only', () => {
  it('a staff GET is never answered 304: the version is not a cache validator', async () => {
    const group = await newGroup();
    const before = await get(owner, `modifier-groups/${group}`);
    expect(before.headers.etag).toBe('"0"');
    // A modifier is added: the group's answer changes, its version does not.
    await newModifier(group);
    for (const path of [`modifier-groups/${group}`, `products/${a.productId}`, 'categories']) {
      const etag = (await get(owner, path)).headers.etag ?? '"0"';
      for (const header of [etag, '*', `W/${etag}`]) {
        const response = await get(owner, path).set('If-None-Match', header);
        expect(response.status, `${path} ${header}`).toBe(200);
        expect(response.text.length).toBeGreaterThan(2);
      }
    }
    const after = await get(owner, `modifier-groups/${group}`).set('If-None-Match', '"0"');
    expect((after.body as { modifiers: unknown[] }).modifiers).toHaveLength(1);
  });

  it('answers that have no version carry no ETag at all', async () => {
    for (const path of ['categories', 'products', 'modifier-groups', 'menu', 'media']) {
      const response = await get(owner, path);
      expect(response.status).toBe(200);
      expect(response.headers.etag, path).toBeUndefined();
    }
    const missing = await get(owner, `products/${UNKNOWN_ID}`);
    expect(missing.status).toBe(404);
    expect(missing.headers.etag).toBeUndefined();
  });
});

describe('GET /venues/:venueId/menu', () => {
  it('returns everything that is not deleted, hidden items included, in display order', async () => {
    const venue = await createVenue(t, 'Tree');
    const agent = await signIn(t, venue.platform.email);
    const hiddenCategory = await newCategory({ active: false, sortOrder: 5 }, agent, venue.venueId);
    const deletedCategory = await newCategory({}, agent, venue.venueId);
    await remove(agent, `categories/${deletedCategory}`, undefined, venue.venueId);
    const hiddenProduct = await newProduct(
      { categoryId: hiddenCategory, active: false, available: false },
      agent,
      venue.venueId,
    );
    const deletedProduct = await newProduct({ categoryId: venue.categoryId }, agent, venue.venueId);
    await remove(agent, `products/${deletedProduct}`, undefined, venue.venueId);
    const hiddenGroup = await newGroup({ active: false, sortOrder: 3 }, agent, venue.venueId);

    const response = await get(agent, 'menu', venue.venueId);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const menu = response.body as {
      currency: string;
      categories: { id: string; active: boolean }[];
      products: { id: string; modifierGroupIds: string[]; imagePath: string | null }[];
      modifierGroups: { id: string; modifiers: { id: string }[] }[];
    };
    expect(menu.currency).toBe('EUR');
    expect(menu.categories.map((row) => row.id)).toEqual([venue.categoryId, hiddenCategory]);
    const productIds = menu.products.map((row) => row.id);
    expect(productIds.slice(0, 2).sort()).toEqual([venue.productId, venue.secondProductId].sort());
    expect(productIds.slice(2)).toEqual([hiddenProduct]);
    expect(menu.modifierGroups.map((row) => row.id)).toEqual([venue.modifierGroupId, hiddenGroup]);
    expect(menu.products.find((row) => row.id === venue.productId)).toMatchObject({
      modifierGroupIds: [venue.modifierGroupId],
      imagePath: `${API}/venues/${venue.venueId}/media/${venue.mediaAssetId}/content`,
    });
    expect(menu.modifierGroups[0]?.modifiers.map((row) => row.id)).toEqual([venue.modifierId]);
    expect(JSON.stringify(menu)).not.toContain(deletedProduct);
    expect(JSON.stringify(menu)).not.toContain(deletedCategory);
  });
});
