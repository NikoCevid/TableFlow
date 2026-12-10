import { mkdirSync } from 'node:fs';
import {
  type Browser,
  type BrowserContext,
  type Page,
  devices,
  expect,
  test,
  webkit,
} from '@playwright/test';
import {
  enrolMfa,
  expectAccessible,
  extraUser,
  extraWaiter,
  query,
  seed,
  signIn,
  tableWithCode,
} from './support.ts';

/**
 * A-216: English beside Croatian. A guest reads the menu in the language of
 * the browser and can change it in the header; a product without an English
 * name shows the Croatian one; a waiter's choice stays with the account, also
 * on another device; the platform writes the English names and the owner
 * reads them. The menu is a venue of this spec's own.
 * Screenshots go to docs/design/screens/a216/ (kept out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL('../../../docs/design/screens/a216/', import.meta.url);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const stamp = String(Date.now()).slice(-6);

let venueId = '';
let waiter = '';
let colleague = '';
let owner = '';
let platform = '';
let tables = 0;

const insert = async (text: string, params: unknown[]): Promise<string> => {
  const id = (await query<{ id: string }>(`${text} RETURNING id`, params))[0]?.id;
  if (id === undefined) throw new Error(`nothing inserted: ${text}`);
  return id;
};

/** "Topli napitci": Čaj (Tea, with Dodaci/Extras), Kava (Coffee), Gemišt without an English name. */
test.beforeAll(async () => {
  venueId = await insert(`INSERT INTO venues (id, name) VALUES (tf_uuidv7(), $1)`, [
    `Kavana ${stamp}`,
  ]);
  const category = await insert(
    `INSERT INTO categories (id, venue_id, name_i18n) VALUES (tf_uuidv7(), $1, $2::jsonb)`,
    [venueId, JSON.stringify({ hr: 'Topli napitci', en: 'Hot drinks' })],
  );
  const product = (name: object, description: object | null, price: number, sort: number) =>
    insert(
      `INSERT INTO products (id, venue_id, category_id, name_i18n, description_i18n, price_gross, sort_order)
       VALUES (tf_uuidv7(), $1, $2, $3::jsonb, $4::jsonb, $5, $6)`,
      [
        venueId,
        category,
        JSON.stringify(name),
        description === null ? null : JSON.stringify(description),
        price,
        sort,
      ],
    );
  const tea = await product(
    { hr: 'Čaj', en: 'Tea' },
    { hr: 'Zeleni ili crni', en: 'Green or black' },
    250,
    1,
  );
  await product({ hr: 'Kava s mlijekom', en: 'Coffee with milk' }, null, 220, 2);
  await product({ hr: 'Gemišt' }, { hr: 'Bijelo vino i mineralna' }, 350, 3);
  const group = await insert(
    `INSERT INTO modifier_groups (id, venue_id, name_i18n, min_select, max_select)
     VALUES (tf_uuidv7(), $1, $2::jsonb, 0, 1)`,
    [venueId, JSON.stringify({ hr: 'Dodaci', en: 'Extras' })],
  );
  await insert(
    `INSERT INTO modifiers (id, venue_id, group_id, name_i18n, price_delta_gross)
     VALUES (tf_uuidv7(), $1, $2, $3::jsonb, 30)`,
    [venueId, group, JSON.stringify({ hr: 'Med', en: 'Honey' })],
  );
  await query(
    `INSERT INTO product_modifier_groups (venue_id, product_id, modifier_group_id) VALUES ($1, $2, $3)`,
    [venueId, tea, group],
  );
  waiter = (await extraWaiter(`a216${stamp}`, venueId)).email;
  colleague = (await extraWaiter(`a216b${stamp}`, venueId)).email;
  owner = (await extraUser('owner', `a216${stamp}`, venueId)).email;
  platform = (await extraUser('platform', `a216${stamp}`)).email;
});

const phone = (browser: Browser, locale: string) =>
  browser.newContext({ ...devices['Pixel 7'], locale });

async function openMenu(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  tables += 1;
  const { token } = await tableWithCode(venueId, String(tables));
  await page.goto(`/t/${token}`);
  await page.waitForURL(/\/menu/);
  await expect(page.getByTestId('product')).toHaveCount(3);
  return page;
}

const languageButton = (page: Page) => page.getByRole('button', { name: /^(Jezik|Language): / });
async function choose(page: Page, name: 'Hrvatski' | 'English'): Promise<void> {
  await languageButton(page).click();
  await page
    .getByRole('list', { name: /^(Jezik|Language)$/ })
    .getByText(name)
    .click();
  await expect(page.locator('html')).toHaveAttribute('lang', name === 'English' ? 'en' : 'hr');
}
async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}
/** The page is never wider than the screen, whatever the header holds. */
async function expectNoSideScroll(page: Page): Promise<void> {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);
}
async function expectTarget(page: Page): Promise<void> {
  const targets = [languageButton(page), ...(await page.locator('.language__list button').all())];
  for (const target of targets) {
    const size = await target.boundingBox();
    expect(Math.round(size?.width ?? 0)).toBeGreaterThanOrEqual(44);
    expect(Math.round(size?.height ?? 0)).toBeGreaterThanOrEqual(44);
  }
}

test('1. an English browser: menu, basket and order in English, Croatian where there is no translation', async ({
  browser,
}) => {
  const context = await phone(browser, 'en-GB');
  try {
    const page = await openMenu(context);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('heading', { name: 'What can we get you?' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Hot drinks' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Tea', exact: true })).toBeVisible();
    await expect(page.getByText('Green or black')).toBeVisible();
    await expect(page.getByText('€2.50')).toBeVisible();
    // No English name or description: the Croatian one, never nothing.
    await expect(page.getByRole('heading', { name: 'Gemišt', exact: true })).toBeVisible();
    await expect(page.getByText('Bijelo vino i mineralna')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('1-guest-menu-en') });
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Add Tea', exact: true }).tap();
    await page
      .getByTestId('menu-options')
      .getByRole('radio', { name: /^Honey/ })
      .tap();
    await page.getByTestId('menu-options-add').tap();
    await expect(page.locator('.guest-toast .tf-toast')).toHaveText('Added: Tea (honey)');
    await page.getByRole('button', { name: 'Add Gemišt', exact: true }).tap();
    await page.locator('.guest-basket-bar__link').tap();
    await page.waitForURL(/\/cart/);
    await expect(page.getByRole('heading', { name: 'Your order' })).toBeVisible();
    await expect(page.getByTestId('cart-line')).toHaveCount(2);
    await expect(page.getByTestId('cart-line').first()).toContainText('Honey');
    await settle(page);
    await page.screenshot({ path: shot('2-guest-basket-en') });
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Send the order · €6.30' }).tap();
    await page.waitForURL(/\/orders\/[0-9a-f-]{36}/);
    await expect(page.getByText('Thank you, we have your order.')).toBeVisible();
    await expect(page.getByText(/1× Tea/)).toBeVisible();
    await expect(page.getByText('Honey')).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('3-guest-tracking-en'), fullPage: true });
    await expectAccessible(page);

    // The order too is read in the language of the moment.
    await choose(page, 'Hrvatski');
    await expect(page.getByText(/1× Čaj/)).toBeVisible();
    await expect(page.getByText('Med', { exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('2. the language menu: to Croatian and back, the address and the basket stay, the choice is remembered', async ({
  browser,
}) => {
  const context = await phone(browser, 'en-GB');
  try {
    const page = await openMenu(context);
    await page.getByRole('button', { name: 'Add Coffee with milk', exact: true }).tap();
    await expect(page.getByTestId('menu-count')).toHaveText('1');
    const address = page.url();

    await expect(languageButton(page)).toHaveAccessibleName('Language: English');
    await expect(languageButton(page)).toHaveText('EN');
    await languageButton(page).tap();
    const list = page.getByRole('list', { name: 'Language' });
    await expect(list.getByRole('button')).toHaveText(['Hrvatski', 'English']);
    await expect(list.getByRole('button', { name: 'English' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    await expectTarget(page);
    await settle(page);
    // Both flags are pictures of our own that did load.
    for (const flag of await page.locator('.language__list .language__flag').all()) {
      expect(await flag.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(
        0,
      );
      expect(await flag.getAttribute('src')).toMatch(/^\/flags\/(hr|en)\.svg$/);
    }
    await page.screenshot({ path: shot('4-language-menu-open') });
    await expectAccessible(page);
    // Escape closes it and gives the focus back.
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(languageButton(page)).toBeFocused();

    await choose(page, 'Hrvatski');
    await expect(languageButton(page)).toHaveAccessibleName('Jezik: hrvatski');
    await expect(page.getByRole('heading', { name: 'Kava s mlijekom', exact: true })).toBeVisible();
    await expect(page.getByTestId('menu-count')).toHaveText('1');
    expect(page.url()).toBe(address);

    // Remembered over the browser's own language: a cookie with the language and nothing else.
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Čaj', exact: true })).toBeVisible();
    const cookies = (await context.cookies()).filter((cookie) => cookie.name.includes('lang'));
    expect(cookies.map(({ name, value, sameSite }) => ({ name, value, sameSite }))).toEqual([
      { name: 'tf_lang', value: 'hr', sameSite: 'Lax' },
    ]);

    await choose(page, 'English');
    await expect(page.getByRole('heading', { name: 'Tea', exact: true })).toBeVisible();
    await expect(page.getByTestId('menu-count')).toHaveText('1');
  } finally {
    await context.close();
  }
});

test('3. a Croatian browser reads Croatian, a German one English; also before any code is scanned', async ({
  browser,
}) => {
  for (const [locale, lang, heading] of [
    ['hr-HR', 'hr', 'Što vam možemo donijeti?'],
    ['de-DE', 'en', 'What can we get you?'],
  ] as const) {
    const context = await phone(browser, locale);
    try {
      const before = await context.newPage();
      await before.goto('/menu');
      await expect(before.locator('html')).toHaveAttribute('lang', lang);
      await expect(languageButton(before)).toBeVisible();
      const page = await openMenu(context);
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await expect(page.getByRole('heading', { name: heading })).toBeVisible();
    } finally {
      await context.close();
    }
  }
});

test('4. an iPhone and the narrowest phone: the header fits with the menu in it', async ({
  browser,
}) => {
  const iphone = await webkit.launch();
  try {
    const context = await iphone.newContext({ ...devices['iPhone 15'], locale: 'en-US' });
    const page = await openMenu(context);
    await expectNoSideScroll(page);
    await languageButton(page).tap();
    await expectTarget(page);
    await settle(page);
    await page.screenshot({ path: shot('5-iphone-language-menu') });
    await page.getByRole('button', { name: 'Hrvatski' }).tap();
    await expect(page.getByRole('heading', { name: 'Čaj', exact: true })).toBeVisible();
    await context.close();
  } finally {
    await iphone.close();
  }
  const context = await browser.newContext({
    ...devices['Pixel 7'],
    viewport: { width: 320, height: 640 },
    locale: 'en-GB',
  });
  try {
    const page = await openMenu(context);
    await expectNoSideScroll(page);
    await languageButton(page).tap();
    await expectNoSideScroll(page);
    await page.keyboard.press('Escape');
    await settle(page);
    await page.screenshot({ path: shot('6-narrow-menu') });
    await page.goto('/orders');
    await expect(page.getByRole('heading', { name: 'My orders' })).toBeVisible();
    await expectNoSideScroll(page);
    await settle(page);
    await page.screenshot({ path: shot('7-narrow-orders') });
  } finally {
    await context.close();
  }
});

test('5. a waiter changes the language: the board is in English, also on another device; a colleague keeps Croatian', async ({
  browser,
}) => {
  const board = `/venues/${venueId}/orders`;
  const tablet = { viewport: { width: 1280, height: 800 }, hasTouch: true, locale: 'hr-HR' };
  const context = await browser.newContext(tablet);
  try {
    const page = await context.newPage();
    await signIn(page, waiter);
    await page.waitForURL(new RegExp(board));
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Narudžbe');
    await choose(page, 'English');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Orders');
    // The order of test 1, with the names it was ordered by.
    await expect(page.getByText(/1×\s*Tea/).first()).toBeVisible();
    await expect(page.getByText('Honey').first()).toBeVisible();
    await expect(page.getByText(/1×\s*Gemišt/).first()).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot('8-board-en') });
    await expectAccessible(page);

    // "Items" (Ponuda), in English too.
    await page.getByRole('button', { name: 'Items', exact: true }).first().click();
    await expect(page.getByRole('dialog').getByText('Coffee with milk')).toBeVisible();
    await page.keyboard.press('Escape');

    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Orders');
    const saved = await query<{ locale: string }>('SELECT locale FROM users WHERE email = $1', [
      waiter,
    ]);
    expect(saved[0]?.locale).toBe('en');

    // The same tablet, the next shift: the colleague's own language.
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/login/);
    await page.getByLabel('E-mail').fill(colleague);
    await page.getByLabel('Password').fill(seed.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL(new RegExp(board));
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Narudžbe');
    await expect(languageButton(page)).toHaveAccessibleName('Jezik: hrvatski');
  } finally {
    await context.close();
  }

  // Another device, which never chose anything.
  const other = await browser.newContext(tablet);
  try {
    const page = await other.newPage();
    await signIn(page, waiter);
    await page.waitForURL(new RegExp(board));
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Orders');
    await expect(languageButton(page)).toHaveAccessibleName('Language: English');
  } finally {
    await other.close();
  }
});

test('6. the language chosen on the sign-in page goes to the account that signs in; a failed save changes nothing', async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: 'hr-HR' });
  try {
    const page = await context.newPage();
    await page.goto('/login');
    await choose(page, 'English');
    await settle(page);
    await page.screenshot({ path: shot('9-sign-in-en') });
    await expectAccessible(page);
    await page.getByLabel('E-mail').fill(owner);
    await page.getByLabel('Password').fill(seed.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL(/\/admin/);
    await expect(page.getByRole('heading', { name: 'Overview', level: 2 })).toBeVisible();
    await expect
      .poll(
        async () =>
          (await query<{ locale: string }>('SELECT locale FROM users WHERE email = $1', [owner]))[0]
            ?.locale,
      )
      .toBe('en');

    await page.route('**/api/v1/auth/locale', (route) => route.abort());
    await languageButton(page).click();
    await page.getByRole('button', { name: 'Hrvatski' }).click();
    await expect(page.getByText('The language was not changed. Please try again.')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  } finally {
    await context.close();
  }
});

test('7. the platform writes an English name, the owner reads it, the overview counts what is missing', async ({
  browser,
}) => {
  const desktop = { viewport: { width: 1280, height: 800 }, locale: 'hr-HR' };
  const context = await browser.newContext(desktop);
  try {
    const page = await context.newPage();
    await page.goto('/login');
    await page.getByLabel('E-mail').fill(platform);
    await page.getByLabel('Lozinka').fill(seed.password);
    await page.getByRole('button', { name: 'Prijava' }).click();
    await enrolMfa(page);
    await page.waitForURL(/\/platform/);
    await page.goto(`/platform/venues/${venueId}`);
    const missing = page.getByTestId('without-english');
    await expect(missing).toContainText('1 proizvod bez engleskog naziva');
    await expect(languageButton(page)).toBeVisible();
    await missing.getByRole('link').click();
    const rows = page.getByTestId('menu-product');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Nema engleskog naziva');
    await rows.first().getByRole('button', { name: 'Uredi' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Naziv (engleski, nije obavezno)').fill('White wine spritzer');
    await dialog
      .getByLabel('Opis (engleski, nije obavezno)')
      .fill('White wine and sparkling water');
    await dialog.getByRole('button', { name: 'Spremi' }).click();
    await expect(dialog).toBeHidden();
    await expect(rows).toHaveCount(0);
    await page.goto(`/platform/venues/${venueId}`);
    await expect(page.getByRole('heading', { name: 'Pregled', level: 2 })).toBeVisible();
    await expect(missing).toHaveCount(0);
  } finally {
    await context.close();
  }

  const owners = await browser.newContext(desktop);
  try {
    const page = await owners.newPage();
    await signIn(page, owner);
    await page.waitForURL(/\/admin/);
    await page.goto(`/venues/${venueId}/admin/menu`);
    const row = page.getByTestId('menu-product').filter({ hasText: 'Gemišt' });
    await expect(row.getByTestId('english-name')).toContainText('White wine spritzer');
    await expect(row.getByRole('button', { name: /^(Uredi|Edit)$/ })).toHaveCount(0);
    await settle(page);
    await page.screenshot({ path: shot('10-owner-menu-en') });
    await expectAccessible(page);
  } finally {
    await owners.close();
  }

  const guests = await phone(browser, 'en-GB');
  try {
    const page = await openMenu(guests);
    await expect(
      page.getByRole('heading', { name: 'White wine spritzer', exact: true }),
    ).toBeVisible();
  } finally {
    await guests.close();
  }
});
