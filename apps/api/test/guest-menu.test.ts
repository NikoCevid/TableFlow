import { sniffImageType } from '@tableflow/shared';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IMAGE_CACHE_SECONDS } from '../src/common/http/image-response.ts';
import type { RateLimiter } from '../src/infra/rate-limit/rate-limiter.ts';
import {
  API,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTable,
  appInHooks,
  createTestApp,
  createVenue,
  scan,
  setTableOrdering,
  signIn,
  uploadImage,
} from './support/harness.ts';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({ database: 'guest_menu' });
});

afterAll(async () => {
  await t.close();
});

type Body = Record<string, unknown>;

interface GuestMenu {
  currency: string;
  categories: {
    id: string;
    name: Record<string, string>;
    products: {
      id: string;
      name: Record<string, string>;
      description: Record<string, string> | null;
      priceGross: number;
      imagePath: string | null;
      available: boolean;
      modifierGroups: {
        id: string;
        name: Record<string, string>;
        minSelect: number;
        maxSelect: number;
        modifiers: {
          id: string;
          name: Record<string, string>;
          priceDeltaGross: number;
          available: boolean;
        }[];
      }[];
    }[];
  }[];
}

/** A venue with its own staff agent and a seated guest. */
interface Scene {
  readonly venue: VenueWithUsers;
  readonly staff: supertest.Agent;
  readonly guest: supertest.Agent;
  readonly tableId: string;
  post(path: string, body: Body): Promise<string>;
  patch(path: string, body: Body): Promise<supertest.Response>;
  remove(path: string): Promise<supertest.Response>;
  menu(): Promise<GuestMenu>;
  product(id: string): Promise<GuestMenu['categories'][number]['products'][number] | undefined>;
}

let sceneCounter = 0;

async function scene(): Promise<Scene> {
  sceneCounter += 1;
  const venue = await createVenue(t, `Scene${String(sceneCounter)}`);
  const staff = await signIn(t, venue.platform.email);
  const table = await createTable(staff, venue.venueId);
  const guest = t.request();
  expect((await scan(t, table.token, guest)).status).toBe(201);
  const url = (path: string) => `${API}/venues/${venue.venueId}/${path}`;
  const etagOf = async (path: string) => (await staff.get(url(path))).headers.etag!;

  const menu = async () => {
    const response = await guest.get(`${API}/guest/menu`);
    expect(response.status).toBe(200);
    return response.body as GuestMenu;
  };
  return {
    venue,
    staff,
    guest,
    tableId: table.id,
    async post(path, body) {
      const response = await staff.post(url(path)).set(browser).send(body);
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return (response.body as { id: string }).id;
    },
    async patch(path, body) {
      const response = await staff
        .patch(url(path))
        .set(browser)
        .set('If-Match', await etagOf(path))
        .send(body);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response;
    },
    async remove(path) {
      const response = await staff
        .delete(url(path))
        .set(browser)
        .set('If-Match', await etagOf(path));
      expect(response.status, JSON.stringify(response.body)).toBe(204);
      return response;
    },
    menu,
    async product(id) {
      return (await menu()).categories
        .flatMap((category) => category.products)
        .find((p) => p.id === id);
    },
  };
}

describe('GET /guest/menu', () => {
  it('shows the menu of the venue the guest is seated at, and nothing more than a guest needs', async () => {
    const s = await scene();
    const image = await uploadImage(s.staff, s.venue.venueId);
    await s.patch(`products/${s.venue.productId}`, {
      imageId: image.id,
      description: { hr: 'Kratka kava', en: 'Short coffee' },
    });

    const response = await s.guest.get(`${API}/guest/menu`);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    const menu = response.body as GuestMenu;

    expect(Object.keys(menu).sort()).toEqual(['categories', 'currency']);
    expect(menu.currency).toBe('EUR');
    expect(menu.categories).toHaveLength(1);
    const category = menu.categories[0];
    expect(Object.keys(category ?? {}).sort()).toEqual(['id', 'name', 'products']);
    expect(category).toMatchObject({ id: s.venue.categoryId, name: { hr: 'Kava' } });

    const espresso = category?.products.find((product) => product.id === s.venue.productId);
    expect(Object.keys(espresso ?? {}).sort()).toEqual([
      'available',
      'basePriceDate',
      'basePriceGross',
      'description',
      'id',
      'imagePath',
      'modifierGroups',
      'name',
      'priceGross',
    ]);
    expect(espresso).toEqual({
      id: s.venue.productId,
      name: { hr: 'Espresso', en: 'Espresso' },
      description: { hr: 'Kratka kava', en: 'Short coffee' },
      priceGross: s.venue.productPrice,
      basePriceGross: null,
      basePriceDate: null,
      imagePath: `${API}/guest/media/${image.id}`,
      available: true,
      modifierGroups: [
        {
          id: s.venue.modifierGroupId,
          name: { hr: 'Mlijeko' },
          minSelect: 0,
          maxSelect: 1,
          modifiers: [
            {
              id: s.venue.modifierId,
              name: { hr: 'Zobeno mlijeko' },
              priceDeltaGross: s.venue.modifierPrice,
              available: true,
            },
          ],
        },
      ],
    });
    expect(Number.isInteger(espresso?.priceGross)).toBe(true);
    const cappuccino = category?.products.find((product) => product.id === s.venue.secondProductId);
    expect(cappuccino).toMatchObject({ description: null, imagePath: null, modifierGroups: [] });

    // Nothing internal: no tenant ids, versions, positions, flags, timestamps or storage keys.
    const text = JSON.stringify(menu);
    for (const leak of [
      s.venue.venueId,
      'venueId',
      'version',
      'sortOrder',
      'active',
      'createdAt',
      'updatedAt',
      'deletedAt',
      'storage',
      'imageId',
    ]) {
      expect(text).not.toContain(leak);
    }
  });

  it('needs a guest session: no cookie and a staff session are both refused', async () => {
    const s = await scene();
    const anonymous = await t.request().get(`${API}/guest/menu`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');
    expect(anonymous.headers['cache-control']).toBe('no-store');
    expect((await s.staff.get(`${API}/guest/menu`)).status).toBe(401);
    expect(
      (
        await t
          .request()
          .get(`${API}/guest/menu`)
          .set('Cookie', 'tf_guest=' + 'x'.repeat(43))
      ).status,
    ).toBe(401);
  });

  it('a guest sees only their own venue', async () => {
    const one = await scene();
    const two = await scene();
    const extra = await two.post('products', {
      categoryId: two.venue.categoryId,
      name: { hr: 'Samo kod nas' },
      priceGross: 990,
    });
    const text = JSON.stringify(await one.menu());
    for (const foreign of [
      two.venue.categoryId,
      two.venue.productId,
      two.venue.modifierId,
      extra,
      'Samo kod nas',
    ]) {
      expect(text).not.toContain(foreign);
    }
    expect(JSON.stringify(await two.menu())).toContain(extra);
  });

  it('hides what is switched off or deleted, without a trace', async () => {
    const s = await scene();
    const hiddenCategory = await s.post('categories', { name: { hr: 'Skrivena' }, active: false });
    const inHidden = await s.post('products', {
      categoryId: hiddenCategory,
      name: { hr: 'U skrivenoj' },
      priceGross: 100,
    });
    const emptyCategory = await s.post('categories', { name: { hr: 'Prazna' } });
    const onlyHiddenCategory = await s.post('categories', { name: { hr: 'Samo skriveni' } });
    const hiddenProduct = await s.post('products', {
      categoryId: onlyHiddenCategory,
      name: { hr: 'Isključen' },
      priceGross: 100,
      active: false,
    });
    const deletedProduct = await s.post('products', {
      categoryId: s.venue.categoryId,
      name: { hr: 'Obrisan' },
      priceGross: 100,
    });
    await s.remove(`products/${deletedProduct}`);

    const menu = await s.menu();
    expect(menu.categories.map((category) => category.id)).toEqual([s.venue.categoryId]);
    const text = JSON.stringify(menu);
    for (const hidden of [
      hiddenCategory,
      inHidden,
      emptyCategory,
      onlyHiddenCategory,
      hiddenProduct,
      deletedProduct,
      'Skrivena',
      'Isključen',
      'Obrisan',
    ]) {
      expect(text).not.toContain(hidden);
    }

    // Switching things back on brings them back.
    await s.patch(`categories/${hiddenCategory}`, { active: true });
    await s.patch(`products/${hiddenProduct}`, { active: true });
    expect((await s.menu()).categories.map((category) => category.id).sort()).toEqual(
      [s.venue.categoryId, hiddenCategory, onlyHiddenCategory].sort(),
    );
  });

  it('a sold-out product stays on the menu, marked as not available', async () => {
    const s = await scene();
    await s.patch(`products/${s.venue.productId}`, { available: false });
    expect(await s.product(s.venue.productId)).toMatchObject({ available: false });
    expect(await s.product(s.venue.secondProductId)).toMatchObject({ available: true });
  });

  it('modifiers: hidden ones are absent, sold-out ones are marked; an empty group is not shown', async () => {
    const s = await scene();
    const group = s.venue.modifierGroupId;
    const soldOut = await s.post(`modifier-groups/${group}/modifiers`, {
      name: { hr: 'Sojino' },
      available: false,
      sortOrder: 1,
    });
    const hidden = await s.post(`modifier-groups/${group}/modifiers`, {
      name: { hr: 'Bademovo' },
      active: false,
    });
    const first = await s.product(s.venue.productId);
    expect(first?.modifierGroups[0]?.modifiers).toEqual([
      expect.objectContaining({ id: s.venue.modifierId, available: true }),
      expect.objectContaining({ id: soldOut, available: false }),
    ]);
    expect(JSON.stringify(first)).not.toContain(hidden);
    // The group is optional, so the product can still be ordered.
    expect(first?.available).toBe(true);

    await s.patch(`modifier-groups/${group}/modifiers/${s.venue.modifierId}`, { active: false });
    await s.patch(`modifier-groups/${group}/modifiers/${soldOut}`, { active: false });
    const empty = await s.product(s.venue.productId);
    expect(empty).toMatchObject({ modifierGroups: [], available: true });
  });

  it('a required group that cannot be satisfied makes the product unavailable', async () => {
    const s = await scene();
    const size = await s.post('modifier-groups', {
      name: { hr: 'Veličina' },
      minSelect: 1,
      maxSelect: 1,
    });
    const product = await s.post('products', {
      categoryId: s.venue.categoryId,
      name: { hr: 'Čaj' },
      priceGross: 200,
      modifierGroupIds: [size],
    });
    // Required, with nothing to choose from.
    expect(await s.product(product)).toMatchObject({ available: false, modifierGroups: [] });

    const small = await s.post(`modifier-groups/${size}/modifiers`, { name: { hr: 'Mala' } });
    expect(await s.product(product)).toMatchObject({ available: true });

    await s.patch(`modifier-groups/${size}/modifiers/${small}`, { available: false });
    const blocked = await s.product(product);
    expect(blocked?.available).toBe(false);
    // The guest still sees why: the group and its sold-out modifier.
    expect(blocked?.modifierGroups[0]?.modifiers).toEqual([
      expect.objectContaining({ id: small, available: false }),
    ]);

    // Switching the group off takes the requirement away.
    await s.patch(`modifier-groups/${size}`, { active: false });
    expect(await s.product(product)).toMatchObject({ available: true, modifierGroups: [] });
  });

  it('everything comes in display order', async () => {
    const s = await scene();
    const second = await s.post('categories', { name: { hr: 'Druga' }, sortOrder: 2 });
    const first = await s.post('categories', { name: { hr: 'Prva' }, sortOrder: 1 });
    const g1 = await s.post('modifier-groups', { name: { hr: 'G1' } });
    const g2 = await s.post('modifier-groups', { name: { hr: 'G2' } });
    const late = await s.post(`modifier-groups/${g1}/modifiers`, {
      name: { hr: 'Kasni' },
      sortOrder: 9,
    });
    const early = await s.post(`modifier-groups/${g1}/modifiers`, {
      name: { hr: 'Rani' },
      sortOrder: 1,
    });
    await s.post(`modifier-groups/${g2}/modifiers`, { name: { hr: 'Jedini' } });
    const pLate = await s.post('products', {
      categoryId: first,
      name: { hr: 'Z' },
      priceGross: 100,
      sortOrder: 5,
      modifierGroupIds: [g2, g1],
    });
    const pEarly = await s.post('products', {
      categoryId: first,
      name: { hr: 'A' },
      priceGross: 100,
      sortOrder: 1,
    });
    await s.post('products', { categoryId: second, name: { hr: 'B' }, priceGross: 100 });

    const menu = await s.menu();
    expect(menu.categories.map((category) => category.id)).toEqual([
      s.venue.categoryId,
      first,
      second,
    ]);
    const products = menu.categories[1]?.products ?? [];
    expect(products.map((product) => product.id)).toEqual([pEarly, pLate]);
    // Groups in the order the product lists them, not the groups' own order.
    expect(products[1]?.modifierGroups.map((group) => group.id)).toEqual([g2, g1]);
    expect(products[1]?.modifierGroups[1]?.modifiers.map((modifier) => modifier.id)).toEqual([
      early,
      late,
    ]);
  });

  it('text written by the venue is returned as data, never as markup', async () => {
    const s = await scene();
    const name = { hr: '<img src=x onerror=alert(1)>' };
    const id = await s.post('products', { categoryId: s.venue.categoryId, name, priceGross: 100 });
    const response = await s.guest.get(`${API}/guest/menu`);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect((await s.product(id))?.name).toEqual(name);
  });

  it('stays readable while ordering on the table is paused', async () => {
    const s = await scene();
    const paused = await setTableOrdering(
      await signIn(t, s.venue.waiter.email),
      s.venue.venueId,
      s.tableId,
      false,
    );
    expect(paused.status).toBe(200);
    expect((await s.guest.get(`${API}/guest/menu`)).status).toBe(200);
  });

  it('ends with the session', async () => {
    const s = await scene();
    t.clock.advanceMinutes(181);
    const response = await s.guest.get(`${API}/guest/menu`);
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('SESSION_EXPIRED');
  });
});

describe('GET /guest/menu: caching', () => {
  it('answers with a strong ETag, is always asked again, and varies by cookie', async () => {
    const s = await scene();
    const first = await s.guest.get(`${API}/guest/menu`);
    expect(first.headers.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(first.headers['cache-control']).toBe('private, no-cache');
    expect(String(first.headers.vary).toLowerCase().split(/,\s*/)).toEqual(
      expect.arrayContaining(['origin', 'cookie']),
    );
    // The same menu, the same tag.
    expect((await s.guest.get(`${API}/guest/menu`)).headers.etag).toBe(first.headers.etag);
  });

  it('answers 304 without a body while nothing changed, and 200 with the new menu when it did', async () => {
    const s = await scene();
    const first = await s.guest.get(`${API}/guest/menu`);
    const etag = first.headers.etag!;
    // The same tag with its last character changed.
    const differentTag = `${etag.slice(0, -2)}${etag.at(-2) === '0' ? '1' : '0'}"`;

    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
      const cached = await s.guest.get(`${API}/guest/menu`).set('If-None-Match', header);
      expect(cached.status, header).toBe(304);
      expect(cached.text).toBe('');
      expect(cached.headers.etag).toBe(etag);
      expect(cached.headers['cache-control']).toBe('private, no-cache');
    }
    for (const header of ['"other"', differentTag, '', 'garbage']) {
      expect((await s.guest.get(`${API}/guest/menu`).set('If-None-Match', header)).status).toBe(
        200,
      );
    }

    await s.patch(`products/${s.venue.productId}`, { priceGross: s.venue.productPrice + 10 });
    const changed = await s.guest.get(`${API}/guest/menu`).set('If-None-Match', etag);
    expect(changed.status).toBe(200);
    expect(changed.headers.etag).not.toBe(etag);
    expect(JSON.stringify(changed.body)).toContain(String(s.venue.productPrice + 10));

    // The tag is the menu's version (A-184): a change guests cannot see moves it
    // too, and costs them one read of an answer that looks the same.
    const current = changed.headers.etag!;
    await s.post('products', {
      categoryId: s.venue.categoryId,
      name: { hr: 'Nevidljiv' },
      priceGross: 100,
      active: false,
    });
    const hidden = await s.guest.get(`${API}/guest/menu`).set('If-None-Match', current);
    expect(hidden.status).toBe(200);
    expect(hidden.body).toEqual(changed.body);
    expect(
      (await s.guest.get(`${API}/guest/menu`).set('If-None-Match', hidden.headers.etag!)).status,
    ).toBe(304);
  });

  it("a guest of another venue never gets a 304 for this venue's tag, even at the same menu version (A-196)", async () => {
    const a = await scene();
    const b = await scene();
    // The same version in both venues: only the venue tells the tags apart.
    await t.db.owner.query(
      'UPDATE menu_versions SET version = 7 WHERE venue_id = ANY($1::uuid[])',
      [[a.venue.venueId, b.venue.venueId]],
    );
    const menuOfA = await a.guest.get(`${API}/guest/menu`);
    const tagOfA = menuOfA.headers.etag!;

    const other = await b.guest.get(`${API}/guest/menu`).set('If-None-Match', tagOfA);
    expect(other.status).toBe(200);
    expect(other.headers.etag).not.toBe(tagOfA);
    expect(other.body).toEqual(await b.menu());
    expect(other.body).not.toEqual(menuOfA.body);

    // One phone that moves to a table of venue B, keeping what it had of A.
    const table = await createTable(b.staff, b.venue.venueId);
    const switched = await a.guest
      .post(`${API}/guest/sessions`)
      .set(browser)
      .send({ token: table.token, switchTable: true });
    expect(switched.status).toBe(201);
    const moved = await a.guest.get(`${API}/guest/menu`).set('If-None-Match', tagOfA);
    expect(moved.status).toBe(200);
    expect(moved.body).toEqual(other.body);
  });

  it("the board's and the administration's reads are never cacheable and never answer 304 (A-196)", async () => {
    const s = await scene();
    const reads = [
      'orders',
      'tables',
      'floor-plans',
      'menu',
      'products',
      'categories',
      'members',
      'audit',
    ].map((path) => `${API}/venues/${s.venue.venueId}/${path}`);
    // The owner reads all of it (A-213: the platform never sees orders or the
    // audit); the set-up checklist is the platform's.
    const owner = await signIn(t, s.venue.owner.email);
    const setup = `${API}/venues/${s.venue.venueId}/setup`;
    for (const [agent, url] of [
      ...[`${API}/venues/${s.venue.venueId}`, ...reads].map((url) => [owner, url] as const),
      [s.staff, setup] as const,
    ]) {
      const first = await agent.get(url);
      expect(first.status, url).toBe(200);
      expect(first.headers['cache-control'], url).toBe('no-store');
      for (const header of [first.headers.etag ?? '"0"', '*']) {
        const again = await agent.get(url).set('If-None-Match', header);
        expect(again.status, `${url} ${header}`).toBe(200);
        expect(again.headers['cache-control'], url).toBe('no-store');
      }
    }
  });

  it('a 304 is never given to someone without a session', async () => {
    const s = await scene();
    const etag = (await s.guest.get(`${API}/guest/menu`)).headers.etag!;
    const anonymous = await t.request().get(`${API}/guest/menu`).set('If-None-Match', etag);
    expect(anonymous.status).toBe(401);
    expect((await t.request().get(`${API}/guest/menu`).set('If-None-Match', '*')).status).toBe(401);
  });
});

describe('GET /guest/media/:mediaId', () => {
  it('serves an image the menu shows, as WebP, cacheable only in that browser', async () => {
    const s = await scene();
    const image = await uploadImage(s.staff, s.venue.venueId);
    await s.patch(`products/${s.venue.productId}`, { imageId: image.id });
    const path = (await s.product(s.venue.productId))?.imagePath ?? '';
    expect(path).toBe(`${API}/guest/media/${image.id}`);

    const response = await s.guest.get(path).buffer(true);
    expect(response.status).toBe(200);
    expect(sniffImageType(response.body as Buffer)).toBe('image/webp');
    expect(response.headers['content-type']).toBe('image/webp');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
    expect(response.headers['cache-control']).toBe(
      `private, max-age=${String(IMAGE_CACHE_SECONDS)}, immutable`,
    );
    expect(String(response.headers.vary).toLowerCase()).toContain('cookie');
    expect(response.headers['cross-origin-resource-policy']).toBe('same-site');
  });

  it('needs a guest session of that venue', async () => {
    const s = await scene();
    const other = await scene();
    const image = await uploadImage(s.staff, s.venue.venueId);
    await s.patch(`products/${s.venue.productId}`, { imageId: image.id });
    const path = `${API}/guest/media/${image.id}`;

    expect((await s.guest.get(path)).status).toBe(200);
    expect((await t.request().get(path)).status).toBe(401);
    // A staff session is not a guest session, even of the right venue.
    expect((await s.staff.get(path)).status).toBe(401);
    // A guest of another venue: the image does not exist.
    const foreign = await other.guest.get(path);
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.code).toBe('NOT_FOUND');
    expect(foreign.headers['cache-control']).toBe('no-store');
    // The guest route never serves through the staff path, and vice versa.
    expect(
      (await s.guest.get(`${API}/venues/${s.venue.venueId}/media/${image.id}/content`)).status,
    ).toBe(401);
  });

  it('serves only what the menu currently shows', async () => {
    const s = await scene();
    const path = (id: string) => `${API}/guest/media/${id}`;
    const image = await uploadImage(s.staff, s.venue.venueId);

    // Uploaded, attached to nothing.
    expect((await s.guest.get(path(image.id))).status).toBe(404);

    const category = await s.post('categories', { name: { hr: 'S ikonom' } });
    const product = await s.post('products', {
      categoryId: category,
      name: { hr: 'Sa slikom' },
      priceGross: 100,
      imageId: image.id,
    });
    expect((await s.guest.get(path(image.id))).status).toBe(200);

    // Sold out is still on the menu.
    await s.patch(`products/${product}`, { available: false });
    expect((await s.guest.get(path(image.id))).status).toBe(200);

    await s.patch(`products/${product}`, { active: false });
    expect((await s.guest.get(path(image.id))).status).toBe(404);
    await s.patch(`products/${product}`, { active: true });
    expect((await s.guest.get(path(image.id))).status).toBe(200);

    await s.patch(`categories/${category}`, { active: false });
    expect((await s.guest.get(path(image.id))).status).toBe(404);
    await s.patch(`categories/${category}`, { active: true });

    await s.patch(`products/${product}`, { imageId: null });
    expect((await s.guest.get(path(image.id))).status).toBe(404);
    await s.patch(`products/${product}`, { imageId: image.id });
    await s.remove(`products/${product}`);
    expect((await s.guest.get(path(image.id))).status).toBe(404);
    // The staff of the venue still see it.
    expect(
      (await s.staff.get(`${API}/venues/${s.venue.venueId}/media/${image.id}/content`)).status,
    ).toBe(200);
  });

  it('answers 404 for unknown and malformed ids', async () => {
    const s = await scene();
    for (const id of [
      '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07',
      'not-a-uuid',
      '..%2f..%2fetc%2fpasswd',
    ]) {
      expect((await s.guest.get(`${API}/guest/media/${id}`)).status).toBe(404);
    }
  });
});

describe('rate limiting of the guest menu and images', () => {
  const limitedApp = appInHooks({
    database: 'guest_menu_rate',
    rateLimits: {
      guestReadPerSession: { limit: 3, windowSeconds: 60 },
      guestMediaPerSession: { limit: 2, windowSeconds: 60 },
    },
  });
  let down = false;
  const flaky: RateLimiter = {
    hit: () =>
      down
        ? Promise.reject(new Error('redis is down'))
        : Promise.resolve({ allowed: true, count: 1, retryAfterSeconds: 1 }),
  };
  const closedApp = appInHooks({ database: 'guest_menu_closed', rateLimiter: flaky });

  it('limits per session, and each kind has its own budget', async () => {
    const limited = limitedApp();
    {
      const venue = await createVenue(limited, 'A');
      const staff = await signIn(limited, venue.platform.email);
      const table = await createTable(staff, venue.venueId);
      const image = await uploadImage(staff, venue.venueId);
      const etag = (await staff.get(`${API}/venues/${venue.venueId}/products/${venue.productId}`))
        .headers.etag!;
      await staff
        .patch(`${API}/venues/${venue.venueId}/products/${venue.productId}`)
        .set(browser)
        .set('If-Match', etag)
        .send({ imageId: image.id });
      const guest = limited.request();
      await scan(limited, table.token, guest);

      const menus = [];
      for (let n = 0; n < 4; n += 1) menus.push((await guest.get(`${API}/guest/menu`)).status);
      expect(menus).toEqual([200, 200, 200, 429]);
      const images = [];
      for (let n = 0; n < 3; n += 1) {
        images.push((await guest.get(`${API}/guest/media/${image.id}`)).status);
      }
      expect(images).toEqual([200, 200, 429]);

      // Another guest at the same table has their own budget.
      const second = limited.request();
      await scan(limited, table.token, second);
      expect((await second.get(`${API}/guest/menu`)).status).toBe(200);
    }
  });

  it('FAILS CLOSED when the limiter is down', async () => {
    const app = closedApp();
    {
      const venue = await createVenue(app, 'A');
      const staff = await signIn(app, venue.platform.email);
      const table = await createTable(staff, venue.venueId);
      const guest = app.request();
      await scan(app, table.token, guest);
      expect((await guest.get(`${API}/guest/menu`)).status).toBe(200);

      down = true;
      const menu = await guest.get(`${API}/guest/menu`);
      expect(menu.status).toBe(429);
      expect(menu.body.error.code).toBe('RATE_LIMITED');
      expect((await guest.get(`${API}/guest/media/${venue.mediaAssetId}`)).status).toBe(429);
      // Staff keep working: their limits fail open and reads have none.
      expect((await staff.get(`${API}/venues/${venue.venueId}/menu`)).status).toBe(200);
    }
  });
});
