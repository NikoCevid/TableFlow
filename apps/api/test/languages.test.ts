import { uuidv7 } from '@tableflow/shared';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  PASSWORD,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTestApp,
  createUser,
  createVenue,
  placeOrder,
  seatGuest,
  signIn,
} from './support/harness.ts';

/**
 * A-216: a member of staff keeps the language they chose on their account,
 * e-mails are in the recipient's language, an order keeps the names in every
 * language the menu had, and the menu's languages travel with it.
 */

let t: TestApp;
let admin: supertest.Agent;
let venue: VenueWithUsers;

beforeAll(async () => {
  t = await createTestApp({ database: 'languages' });
  const user = await createUser(t, 'jezik-platforma@example.test', 'Jezik', {
    platformAdmin: true,
  });
  admin = await signIn(t, user.email);
  venue = await createVenue(t, 'Jezik');
});

afterAll(async () => {
  await t.close();
});

const setLocale = (agent: supertest.Agent, locale: unknown) =>
  agent.put(`${API}/auth/locale`).set(browser).send({ locale });
const localeOf = async (agent: supertest.Agent) =>
  ((await agent.get(`${API}/auth/me`)).body as { user: { locale: string } }).user.locale;

describe('PUT /auth/locale', () => {
  it('Croatian until chosen; kept on the account, so another device finds it; nobody else is touched', async () => {
    const mine = await signIn(t, venue.waiter.email);
    const colleague = await signIn(t, venue.secondWaiter.email);
    expect(await localeOf(mine)).toBe('hr');

    expect((await setLocale(mine, 'en')).status).toBe(204);
    expect(await localeOf(mine)).toBe('en');
    expect(await localeOf(await signIn(t, venue.waiter.email))).toBe('en');
    expect(await localeOf(colleague)).toBe('hr');

    expect((await setLocale(mine, 'hr')).status).toBe(204);
    expect(await localeOf(mine)).toBe('hr');
  });

  it('takes only a language of the interface, only with a session and from our own pages', async () => {
    const agent = await signIn(t, venue.waiter.email);
    for (const locale of ['de', 'EN', '', null, 5]) {
      const refused = await setLocale(agent, locale);
      expect(refused.status, String(locale)).toBe(422);
      expect(refused.body.error.code).toBe('VALIDATION_FAILED');
    }
    expect((await setLocale(t.request(), 'en')).status).toBe(401);
    const foreign = await agent
      .put(`${API}/auth/locale`)
      .set('Origin', 'https://evil.example')
      .send({ locale: 'en' });
    expect(foreign.status).toBe(403);
    expect(await localeOf(agent)).toBe('hr');
  });

  it('the database refuses a language the interface does not have', async () => {
    await expect(
      t.db.owner.query(`UPDATE users SET locale = 'de' WHERE id = $1`, [venue.waiter.id]),
    ).rejects.toThrow(/users_locale_supported/);
  });
});

describe("e-mails are in the recipient's language", () => {
  const forgot = async (email: string) => {
    await t.request().post(`${API}/auth/password/forgot`).set(browser).send({ email });
    await t.drain();
    return t.emails.lastTo(email);
  };

  it('a new password', async () => {
    const croatian = await createUser(t, 'mail-hr@example.test');
    const english = await createUser(t, 'mail-en@example.test');
    await setLocale(await signIn(t, english.email), 'en');

    expect((await forgot(croatian.email))?.subject).toBe('TableFlow: promjena lozinke');
    const mail = await forgot(english.email);
    expect(mail?.subject).toBe('TableFlow: reset your password');
    expect(mail?.text).toMatch(/http:\/\/localhost:3000\/reset-password#token=[\w-]{43}/);
    expect(mail?.text).not.toMatch(/[čćžšđ]/i);
  });

  it('a security notice', async () => {
    const owner = await signIn(t, venue.owner.email);
    await setLocale(owner, 'en');
    const changed = await owner
      .post(`${API}/auth/password/change`)
      .set(browser)
      .send({ currentPassword: PASSWORD, newPassword: 'another-correct-horse-battery' });
    expect(changed.status, JSON.stringify(changed.body)).toBeLessThan(300);
    await t.drain();
    const mail = t.emails.lastTo(venue.owner.email);
    expect(mail?.subject).toBe('TableFlow: your password was changed');
    expect(mail?.text).toMatch(
      /Time: \d{1,2} [A-Z][a-z]{2,3} \d{4},? \d{2}:\d{2} \(Croatian time\)/,
    );
    expect(mail?.text).toContain('http://localhost:3000/forgot-password');
    expect(mail?.text).not.toMatch(/[čćžšđ]/i);
  });

  it('an invitation: the language of the invited account, Croatian when there is none yet', async () => {
    const known = await createUser(t, 'pozvan-en@example.test');
    await setLocale(await signIn(t, known.email), 'en');
    for (const [email, subject] of [
      [known.email, 'TableFlow: invitation to '],
      ['pozvan-novi@example.test', 'TableFlow: pozivnica za '],
    ] as const) {
      const invited = await admin
        .post(`${API}/venues/${venue.venueId}/invitations`)
        .set(browser)
        .send({ email, roles: ['WAITER'], sendEmail: true });
      expect(invited.status, JSON.stringify(invited.body)).toBe(201);
      await t.drain();
      expect(t.emails.lastTo(email)?.subject).toContain(subject);
    }
  });
});

describe('names in every language', () => {
  it('an order keeps them as they were, for the guest and the staff; an older order has none', async () => {
    const shop = await createVenue(t, 'JezikNarudzba');
    await t.db.owner.query(`UPDATE products SET name_i18n = $2 WHERE id = $1`, [
      shop.productId,
      { hr: 'Čaj', en: 'Tea' },
    ]);
    await t.db.owner.query(`UPDATE modifiers SET name_i18n = $2 WHERE id = $1`, [
      shop.modifierId,
      { hr: 'Med', en: 'Honey' },
    ]);
    const price = await t.db.owner.query<{ total: number }>(
      `SELECT p.price_gross + m.price_delta_gross AS total FROM products p, modifiers m
        WHERE p.id = $1 AND m.id = $2`,
      [shop.productId, shop.modifierId],
    );
    const guest = await seatGuest(t, shop.venueId);
    const placed = await placeOrder(guest.agent, {
      items: [{ productId: shop.productId, quantity: 1, modifierIds: [shop.modifierId] }],
      expectedTotal: price.rows[0]?.total ?? 0,
    });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const line = {
      productName: 'Čaj',
      productNameI18n: { hr: 'Čaj', en: 'Tea' },
      modifiers: [{ name: 'Med', nameI18n: { hr: 'Med', en: 'Honey' } }],
    };
    expect(placed.body.items[0]).toMatchObject(line);

    // The menu changes; the order does not.
    await t.db.owner.query(`UPDATE products SET name_i18n = $2 WHERE id = $1`, [
      shop.productId,
      { hr: 'Voda', en: 'Water' },
    ]);
    const orderId = placed.body.id as string;
    const staff = await signIn(t, shop.waiter.email);
    const board = await staff.get(`${API}/venues/${shop.venueId}/orders/${orderId}`);
    expect(board.status).toBe(200);
    expect(board.body.items[0]).toMatchObject(line);

    // Written before A-216: the Croatian snapshot alone.
    await t.db.owner.query('ALTER TABLE order_items DISABLE TRIGGER USER');
    await t.db.owner.query('UPDATE order_items SET product_name_i18n = NULL WHERE order_id = $1', [
      orderId,
    ]);
    await t.db.owner.query('ALTER TABLE order_items ENABLE TRIGGER USER');
    const old = await staff.get(`${API}/venues/${shop.venueId}/orders/${orderId}`);
    expect(old.body.items[0]).toMatchObject({ productName: 'Čaj', productNameI18n: null });
  });

  it('from the catalogue into a menu, and from a menu into its copy; the overview counts what has no English', async () => {
    const name = { hr: 'Čaj', en: 'Tea', de: 'Tee', it: 'Tè' };
    const description = { hr: 'Topao', en: 'Hot' };
    const categoryId = uuidv7();
    const itemId = uuidv7();
    const catalog = `${API}/platform/catalog`;
    const category = await admin
      .post(`${catalog}/categories`)
      .set(browser)
      .send({ id: categoryId, name: { hr: 'Topli napitci', en: 'Hot drinks' } });
    expect(category.status, JSON.stringify(category.body)).toBe(201);
    const item = await admin
      .post(`${catalog}/items`)
      .set(browser)
      .send({ id: itemId, categoryId, name, description });
    expect(item.status, JSON.stringify(item.body)).toBe(201);

    const open = async (label: string) => {
      const created = await admin
        .post(`${API}/platform/venues`)
        .set(browser)
        .send({ name: label, ownerEmail: `${label.toLowerCase()}@example.test` });
      expect(created.status).toBe(201);
      return created.body.id as string;
    };
    const first = await open('JezikPrvi');
    const imported = await admin
      .post(`${API}/platform/venues/${first}/menu/catalog-import`)
      .set(browser)
      .set('Idempotency-Key', uuidv7())
      .send({ items: [{ catalogItemId: itemId }] });
    expect(imported.status, JSON.stringify(imported.body)).toBeLessThan(300);

    // What the platform writes by hand, options included.
    const group = await admin
      .post(`${API}/venues/${first}/modifier-groups`)
      .set(browser)
      .send({ name: { hr: 'Dodaci', en: 'Extras' }, minSelect: 0, maxSelect: 1 });
    expect(group.status, JSON.stringify(group.body)).toBe(201);
    const modifier = await admin
      .post(`${API}/venues/${first}/modifier-groups/${group.body.id as string}/modifiers`)
      .set(browser)
      .send({ name: { hr: 'Med', en: 'Honey' }, priceDeltaGross: 30 });
    expect(modifier.status, JSON.stringify(modifier.body)).toBe(201);
    const menu = (venueId: string) => admin.get(`${API}/venues/${venueId}/menu`);
    const plain = await admin
      .post(`${API}/venues/${first}/products`)
      .set(browser)
      .send({
        categoryId: (await menu(first)).body.categories[0].id as string,
        name: { hr: 'Gemišt' },
        priceGross: 200,
      });
    expect(plain.status, JSON.stringify(plain.body)).toBe(201);

    const second = await open('JezikDrugi');
    const copied = await admin
      .post(`${API}/platform/venues/${second}/menu/copy`)
      .set(browser)
      .send({ fromVenueId: first, withPrices: true, withImages: false });
    expect(copied.status, JSON.stringify(copied.body)).toBe(201);

    for (const venueId of [first, second]) {
      const body = (await menu(venueId)).body;
      expect(body.categories[0].name).toEqual({ hr: 'Topli napitci', en: 'Hot drinks' });
      const tea = body.products.find((p: { name: { hr: string } }) => p.name.hr === 'Čaj');
      expect(tea).toMatchObject({ name, description });
      expect(body.modifierGroups[0]).toMatchObject({
        name: { hr: 'Dodaci', en: 'Extras' },
        modifiers: [{ name: { hr: 'Med', en: 'Honey' } }],
      });
      const setup = await admin.get(`${API}/venues/${venueId}/setup`);
      expect(setup.body.menu).toMatchObject({ products: 2, withoutEnglish: 1 });
    }
  });
});
