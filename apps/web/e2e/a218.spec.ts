import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Browser, type Page, devices, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  RIGHTS,
  enrolMfa,
  expectAccessible,
  extraUser,
  query,
  signIn,
  sql,
  tableWithCode,
  watchCsp,
} from './support.ts';

/**
 * A-218, for the first café: the privacy and terms pages open to anyone in
 * both languages; no picture without the confirmed right to use it; an icon
 * where there is no picture; English names proposed in the catalogue and saved
 * only when confirmed; table stands and one-page guides to print.
 * Screenshots go to docs/design/screens/a218/ (kept out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL('../../../docs/design/screens/a218/', import.meta.url);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const PICTURE = fileURLToPath(new URL('./fixtures/wide.png', import.meta.url));
const stamp = String(Date.now()).slice(-6);
const VENUE = `Kavana Luka ${stamp}`;

let venueId = '';
let platform = '';
let admin: Page;

const insert = async (text: string, params: unknown[]): Promise<string> =>
  (await query<{ id: string }>(`${text} RETURNING id`, params))[0]?.id ?? '';

const MENU: [string, [string, string | null][]][] = [
  [
    'Topli napitci',
    [
      ['Kava s mlijekom', 'Coffee with milk'],
      ['Čaj od mente', 'Mint tea'],
    ],
  ],
  [
    'Hladna pića',
    [
      ['Ožujsko 0,5 l', null],
      ['Limunada', 'Lemonade'],
      ['Mineralna voda', 'Sparkling water'],
    ],
  ],
];

test.beforeAll(async ({ browser }) => {
  venueId = await insert(
    `INSERT INTO venues (id, name, legal_name, oib, city, location_check, latitude, longitude)
     VALUES (tf_uuidv7(), $1, 'Obrt Luka', NULL, 'Split', true, 43.508, 16.44)`,
    [VENUE],
  );
  for (const [sort, [category, products]] of MENU.entries()) {
    const categoryId = await insert(
      `INSERT INTO categories (id, venue_id, name_i18n, sort_order) VALUES (tf_uuidv7(), $1, $2::jsonb, $3)`,
      [venueId, JSON.stringify({ hr: category }), sort],
    );
    for (const [order, [hr, en]] of products.entries()) {
      await sql(
        `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross, sort_order)
         VALUES (tf_uuidv7(), $1, $2, $3::jsonb, 220, $4)`,
        [venueId, categoryId, JSON.stringify(en === null ? { hr } : { hr, en }), order],
      );
    }
  }
  platform = (await extraUser('platform', `a218${stamp}`)).email;
  admin = await (await browser.newContext()).newPage();
  await signIn(admin, platform);
  await enrolMfa(admin);
  await expect(admin).toHaveURL(/\/platform$/);
});
test.afterAll(async () => {
  await admin.context().close();
});

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}
async function expectNoSideScroll(page: Page): Promise<void> {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);
}
const phone = (browser: Browser, locale: string) =>
  browser.newContext({ ...devices['Pixel 7'], locale });
/** The footer's links, the last on the page (the location question has its own). */
const legalLink = (page: Page, name: string) =>
  page
    .getByRole('navigation', { name: /^(Pravne informacije|Legal information)$/ })
    .getByRole('link', { name, exact: true })
    .last();
/** How many A4 pages the page prints on, and that they are A4 (595 x 842 points). */
async function printedPages(page: Page): Promise<number> {
  const pdf = (await page.pdf({ preferCSSPageSize: true, printBackground: true })).toString(
    'latin1',
  );
  const boxes = [...pdf.matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)];
  for (const [, width, height] of boxes) {
    expect(Math.round(Number(width))).toBeGreaterThanOrEqual(594);
    expect(Math.round(Number(width))).toBeLessThanOrEqual(596);
    expect(Math.round(Number(height))).toBeGreaterThanOrEqual(841);
    expect(Math.round(Number(height))).toBeLessThanOrEqual(843);
  }
  return [...pdf.matchAll(/\/Type \/Page\b/g)].length;
}

test('1. privacy and terms: open to anyone, in the language of the browser, with what is not entered marked', async ({
  browser,
}) => {
  for (const [locale, lang, title, other, draft, missing, retention] of [
    ['hr-HR', 'hr', 'Politika privatnosti', 'Uvjeti', 'Nacrt.', 'nije upisano', '21 dana'],
    ['en-GB', 'en', 'Privacy policy', 'Terms', 'Draft.', 'not entered', '21 days'],
  ] as const) {
    const context = await phone(browser, locale);
    try {
      const page = await context.newPage();
      const violations = await watchCsp(page);
      const response = await page.goto('/privatnost');
      expect(response?.status()).toBe(200);
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
      await expect(page.getByTestId('legal-draft')).toContainText(draft);
      // From the configuration (e2e/env.ts): the address is not set, so the page says so.
      const operator = page.getByTestId('legal-operator');
      await expect(operator).toContainText('Primjer d.o.o.');
      await expect(operator.getByRole('link')).toHaveAttribute(
        'href',
        'mailto:privatnost@primjer.test',
      );
      await expect(operator.locator('.legal-missing')).toHaveText([missing]);
      // Nobody's guest: no café is named.
      await expect(page.getByTestId('legal-venue-unknown')).toBeVisible();
      await expect(page.getByTestId('legal-page')).toContainText(retention);
      await expectNoSideScroll(page);
      await expectAccessible(page);
      await settle(page);
      await page.screenshot({ path: shot(`1-privacy-${lang}`) });
      await page.screenshot({ path: shot(`1-privacy-${lang}-full`), fullPage: true });

      await page.getByRole('banner').getByRole('link', { name: other, exact: true }).tap();
      await page.waitForURL(/\/uvjeti$/);
      await expect(
        page.getByRole('heading', {
          level: 1,
          name: lang === 'hr' ? 'Uvjeti korištenja' : 'Terms of use',
        }),
      ).toBeVisible();
      await expectAccessible(page);
      await page.screenshot({ path: shot(`2-terms-${lang}`) });
      expect(violations).toEqual([]);
      // Reading them leaves nothing behind.
      expect(await context.cookies()).toEqual([]);
    } finally {
      await context.close();
    }
  }
});

test('2. "Privatnost · Uvjeti" under the menu, at the location question and on the sign-in pages', async ({
  browser,
}) => {
  const context = await phone(browser, 'hr-HR');
  try {
    const page = await context.newPage();
    const { token } = await tableWithCode(venueId, '99');
    await page.goto(`/t/${token}`);
    await page.waitForURL(/\/menu/);
    await expect(page.getByTestId('product')).toHaveCount(5);
    const link = legalLink(page, 'Privatnost');
    const size = await link.boundingBox();
    expect(Math.round(size?.height ?? 0)).toBeGreaterThanOrEqual(44);
    expect(Math.round(size?.width ?? 0)).toBeGreaterThanOrEqual(44);
    await page.getByRole('button', { name: 'Dodaj Limunada', exact: true }).tap();
    await link.scrollIntoViewIfNeeded();
    await settle(page);
    await page.screenshot({ path: shot('3-menu-footer') });

    await link.tap();
    await page.waitForURL(/\/privatnost$/);
    // The guest's own café is the controller: named, with what it has not entered.
    const venue = page.getByTestId('legal-venue');
    await expect(venue).toContainText(VENUE);
    await expect(venue).toContainText('Obrt Luka');
    await expect(venue).toContainText('Split');
    await expect(venue.locator('.legal-missing')).toHaveCount(2);
    await expectAccessible(page);
    await page.getByTestId('legal-back').tap();
    await page.waitForURL(/\/menu$/);
    // The basket is still there.
    await expect(page.getByTestId('menu-count')).toHaveText('1');

    await page.goto('/cart');
    const check = page.getByTestId('location-check');
    await expect(check.getByRole('button', { name: 'Dopusti lokaciju' })).toBeVisible();
    await expect(check.getByRole('link', { name: 'Privatnost' })).toHaveAttribute(
      'href',
      '/privatnost',
    );
    await expect(check.getByRole('link', { name: 'Uvjeti' })).toHaveAttribute('href', '/uvjeti');
    await expectAccessible(page);
    await check.scrollIntoViewIfNeeded();
    await settle(page);
    await page.screenshot({ path: shot('4-location-question') });
  } finally {
    await context.close();
  }

  const signedOut = await browser.newContext({ viewport: { width: 320, height: 568 } });
  try {
    const page = await signedOut.newPage();
    for (const path of ['/login', '/forgot-password', '/reset-password', '/invitation']) {
      await page.goto(path);
      await expect(legalLink(page, 'Privatnost'), path).toBeVisible();
      await expect(legalLink(page, 'Uvjeti'), path).toBeVisible();
      // On the smallest phone they stay below the form, never over it.
      const form = await page.locator('.auth-card').boundingBox();
      const links = await page.locator('.legal-links').boundingBox();
      expect((form?.y ?? 0) + (form?.height ?? 0), path).toBeLessThanOrEqual(links?.y ?? 0);
      await expectNoSideScroll(page);
    }
    await page.goto('/login');
    await legalLink(page, 'Uvjeti').click();
    await page.waitForURL(/\/uvjeti$/);
  } finally {
    await signedOut.close();
  }
});

test('3. no picture: an icon of what it is, on the menu, in the product and in the basket', async ({
  browser,
}) => {
  const context = await phone(browser, 'hr-HR');
  try {
    const page = await context.newPage();
    const { token } = await tableWithCode(venueId, '98');
    await page.goto(`/t/${token}`);
    await page.waitForURL(/\/menu/);
    const icon = (name: string) =>
      page
        .getByTestId('product')
        .filter({ hasText: name })
        .locator('.tf-product-image--placeholder svg');
    for (const [name, drawn] of [
      ['Kava s mlijekom', /lucide-coffee/],
      ['Čaj od mente', /lucide-leaf/],
      ['Ožujsko 0,5 l', /lucide-beer/],
      ['Limunada', /lucide-citrus/],
      ['Mineralna voda', /lucide-glass-water/],
    ] as const) {
      await expect(icon(name), name).toHaveClass(drawn);
    }
    await settle(page);
    await page.screenshot({ path: shot('5-menu-icons') });
    await expectAccessible(page);

    await page.getByTestId('product-name').filter({ hasText: 'Ožujsko' }).tap();
    await expect(page.getByRole('dialog').locator('.tf-product-image--wide svg')).toHaveClass(
      /lucide-beer/,
    );
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /^Dodaj ·/ })
      .tap();
    await page.goto('/cart');
    await expect(page.getByTestId('cart-line').locator('.tf-product-image svg')).toHaveClass(
      /lucide-beer/,
    );
  } finally {
    await context.close();
  }
});

test("4. a venue's picture only with the tick; each picture is confirmed on its own", async () => {
  await admin.goto(`/platform/venues/${venueId}/menu`);
  await admin
    .getByTestId('menu-product')
    .filter({ hasText: 'Limunada' })
    .getByRole('button', { name: 'Uredi' })
    .click();
  const form = admin.getByRole('dialog');
  let announced = 0;
  admin.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/media')) announced += 1;
  });
  const tick = form.getByLabel(RIGHTS);
  const file = form.getByLabel('Učitaj sliku');
  await expect(tick).not.toBeChecked();
  await file.setInputFiles(PICTURE);
  await expect(form.getByRole('alert')).toHaveText(
    'Prvo označite da imate pravo koristiti sliku, pa je ponovno odaberite.',
  );
  await expect(tick).toBeFocused();
  expect(announced).toBe(0);
  await settle(admin);
  await form.getByTestId('rights-check').scrollIntoViewIfNeeded();
  await admin.screenshot({ path: shot('6-rights-tick-missing') });

  await tick.check();
  await expect(form.getByRole('alert')).toHaveCount(0);
  await admin.screenshot({ path: shot('7-rights-tick') });
  await file.setInputFiles(PICTURE);
  await expect(form.locator('img.thumb')).toBeVisible();
  expect(announced).toBe(1);
  await expect(tick).not.toBeChecked();
  await expectAccessible(admin);
  await form.getByRole('button', { name: 'Spremi' }).click();
  await expect(form).toBeHidden();

  // Without the tick the server says no as well, whoever asks.
  const refused = await admin.request.post(`${API}/venues/${venueId}/media`, {
    headers: { Origin: WEB_ORIGIN },
    data: { contentType: 'image/png', sizeBytes: 100 },
  });
  expect(refused.status()).toBe(422);
  const confirmed = await query<{ after: unknown }>(
    `SELECT after FROM audit_logs WHERE venue_id = $1 AND action = 'media.rights_confirmed'`,
    [venueId],
  );
  expect(confirmed).toEqual([{ after: { rights_confirmed: true } }]);
});

test('5. the catalogue proposes English names; nothing is saved until it is confirmed or corrected', async () => {
  const ids = { category: crypto.randomUUID(), coffee: crypto.randomUUID() };
  const post = async (path: string, data: object) => {
    const response = await admin.request.post(`${API}/platform/catalog/${path}`, {
      headers: { Origin: WEB_ORIGIN },
      data,
    });
    expect(response.status(), await response.text()).toBe(201);
  };
  // Headings are unique in the catalogue: the stamp makes these this run's own.
  const heading = `Topli napitci ${stamp}`;
  await post('categories', { id: ids.category, name: { hr: heading } });
  const items = [`Kava s mlijekom ${stamp}`, `Coca-Cola 0,33 l ${stamp}`, `Fritule ${stamp}`];
  for (const [index, hr] of items.entries()) {
    await post('items', {
      id: index === 0 ? ids.coffee : crypto.randomUUID(),
      categoryId: ids.category,
      name: { hr },
      description: null,
      imageId: null,
    });
  }
  const englishOf = async (hr: string) =>
    (
      await query<{ en: string | null }>(
        `SELECT name_i18n->>'en' AS en FROM catalog_items WHERE name_i18n->>'hr' = $1`,
        [hr],
      )
    )[0]?.en;

  await admin.goto('/platform/catalog');
  const row = (name: string) => admin.getByTestId('catalog-item').filter({ hasText: name });
  const coffee = row(items[0] ?? '');
  await expect(coffee.getByTestId('name-suggestion')).toContainText(
    `Prijedlog: Coffee with milk ${stamp}`,
  );
  await expect(row(items[1] ?? '').getByTestId('name-suggestion')).toContainText(
    `Prijedlog: Coca-Cola 0.33 l ${stamp}`,
  );
  // A word the dictionary does not have stays, and the proposal says so.
  await expect(row(items[2] ?? '').getByTestId('name-suggestion')).toHaveAttribute(
    'data-sure',
    'false',
  );
  expect(await englishOf(items[0] ?? '')).toBeNull();
  await admin.getByLabel('Pretraži katalog').fill(stamp);
  await settle(admin);
  await expectAccessible(admin);
  await admin.screenshot({ path: shot('8-english-suggestions'), fullPage: true });

  // One click saves it.
  await coffee.getByRole('button', { name: /^Potvrdi prijedlog/ }).click();
  await expect(coffee.getByTestId('english-name')).toHaveText(`Coffee with milk ${stamp}`);
  await expect(coffee.getByTestId('name-suggestion')).toHaveCount(0);
  expect(await englishOf(items[0] ?? '')).toBe(`Coffee with milk ${stamp}`);

  // "Ispravi": the form with the proposal in it; saved as corrected, not before.
  const fritters = row(items[2] ?? '');
  await fritters.getByRole('button', { name: /^Ispravi prijedlog/ }).click();
  const form = admin.getByRole('dialog', { name: 'Uredi proizvod' });
  const english = form.getByLabel('Naziv (engleski)');
  await expect(english).toHaveValue(`Fritule ${stamp}`);
  expect(await englishOf(items[2] ?? '')).toBeNull();
  await english.fill(`Mini doughnuts ${stamp}`);
  await form.getByRole('button', { name: 'Spremi' }).click();
  await expect(fritters.getByTestId('english-name')).toHaveText(`Mini doughnuts ${stamp}`);

  // A heading too.
  const category = admin.getByTestId('catalog-category').filter({ hasText: heading });
  await category.getByRole('button', { name: /^Potvrdi prijedlog/ }).click();
  await expect(category.getByTestId('english-name')).toHaveText(`Hot drinks ${stamp}`);
  // The one nobody touched is still without an English name.
  expect(await englishOf(items[1] ?? '')).toBeNull();
});

test('6. "Materijali": a stand for every table with a code, four to an A4 page', async () => {
  // Made the way an administrator makes them, so that each has a picture of its code.
  for (const number of ['1', '2', '3', '4', '5']) {
    const made = await admin.request.post(`${API}/venues/${venueId}/tables`, {
      headers: { Origin: WEB_ORIGIN },
      data: { number },
    });
    expect(made.status(), await made.text()).toBe(201);
  }
  await sql(`INSERT INTO tables (id, venue_id, number) VALUES (tf_uuidv7(), $1, '50')`, [venueId]);
  await sql(
    `INSERT INTO tables (id, venue_id, number, active) VALUES (tf_uuidv7(), $1, '51', false)`,
    [venueId],
  );
  await admin.goto(`/platform/venues/${venueId}`);
  await admin
    .getByRole('navigation', { name: 'Radni prostor' })
    .getByRole('link', { name: 'Materijali' })
    .click();
  await expect(admin.getByRole('heading', { name: 'Materijali' })).toBeVisible();
  await settle(admin);
  await admin.screenshot({ path: shot('9-materials') });
  await expectAccessible(admin);

  await admin.getByRole('link', { name: 'Otvori i ispiši: Stalak za stol' }).click();
  // Five stands on two sheets. The 98 and 99 of the guests above have a code but no
  // picture of it: named, and not printed with an empty place for the code.
  await expect(admin.getByTestId('stand')).toHaveCount(5);
  await expect(admin.getByTestId('stand-sheet')).toHaveCount(2);
  await expect(admin.getByText(/Bez QR koda, pa nemaju stalak: 50\./)).toBeVisible();
  await expect(admin.getByText(/QR kod se nije učitao, pa nema stalka: 98, 99\./)).toBeVisible();
  const stand = admin.locator('[data-testid="stand"][data-number="1"]');
  await expect(stand).toContainText(VENUE);
  await expect(stand).toContainText('Stol 1');
  await expect(stand).toContainText('Table 1');
  await expect(stand).toContainText('Skenirajte i naručite');
  await expect(stand).toContainText('Scan to order');
  await expect(stand).toContainText('Plaća se konobaru · Pay your waiter');
  for (const image of await admin.locator('.stand__qr').all()) {
    await expect
      .poll(() => image.evaluate((qr: HTMLImageElement) => qr.naturalWidth))
      .toBeGreaterThan(0);
  }
  await settle(admin);
  await expectAccessible(admin);
  await admin
    .getByTestId('stand-sheet')
    .first()
    .screenshot({ path: shot('10-table-stands') });
  expect(await printedPages(admin)).toBe(2);
});

test('7. the guides: one A4 page each, with pictures, steps and the café on it', async () => {
  for (const [name, title, steps] of [
    ['waiter', 'Upute za konobara', 6],
    ['owner', 'Upute za vlasnika', 5],
  ] as const) {
    await admin.goto(`/platform/venues/${venueId}/materials`);
    await admin.getByRole('link', { name: `Otvori i ispiši: ${title}` }).click();
    const guide = admin.getByTestId('guide');
    await expect(guide).toContainText(title);
    await expect(guide).toContainText(VENUE);
    await expect(guide).toContainText('localhost:3100/login');
    await expect(guide.getByTestId('guide-step')).toHaveCount(steps);
    for (const image of await guide.locator('img').all()) {
      await expect
        .poll(() => image.evaluate((picture: HTMLImageElement) => picture.naturalWidth))
        .toBe(960);
    }
    // Everything fits on the page: nothing is cut or runs onto a second one.
    expect(await guide.evaluate((page) => page.scrollHeight - page.clientHeight)).toBe(0);
    await settle(admin);
    await expectAccessible(admin);
    await guide.screenshot({
      path: shot(name === 'waiter' ? '11-guide-waiter' : '12-guide-owner'),
    });
    expect(await printedPages(admin)).toBe(1);
  }
});
