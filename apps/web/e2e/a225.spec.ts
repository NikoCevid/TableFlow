import { mkdirSync } from 'node:fs';
import { type Browser, type Locator, type Page, expect, test } from '@playwright/test';
import {
  enrolMfa,
  expectAccessible,
  extraUser,
  extraWaiter,
  query,
  signIn,
  sql,
  staffApi,
  tableWithCode,
} from './support.ts';

/**
 * A-225, the base price: what the guest reads beside every price (and nowhere
 * on an order), and how the owner and the platform enter it. On a venue of its
 * own, so the demo menu stays as seeded.
 *
 * Screenshots go to docs/design/screens/a225/ (kept out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL('../../../docs/design/screens/a225/', import.meta.url);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const stamp = String(Date.now()).slice(-6);
const DESK = { width: 1280, height: 900 };
const DAY = '2026-09-10';

/** Name, English name, price, base price (null: none yet). */
const PRODUCTS = [
  ['Espresso', 'Espresso', 290, 280],
  ['Cappuccino s bademovim mlijekom', 'Cappuccino with almond milk', 350, 350],
  ['Limunada', 'Lemonade', 320, null],
  ['Čaj od mente', 'Mint tea', 250, null],
] as const;

let venueId = '';
let owner = '';
let waiter = '';
let platform = '';
let token = '';

const insert = async (text: string, params: unknown[]): Promise<string> =>
  (await query<{ id: string }>(`${text} RETURNING id`, params))[0]?.id ?? '';

test.beforeAll(async () => {
  venueId = await insert(`INSERT INTO venues (id, name, city) VALUES (tf_uuidv7(), $1, 'Split')`, [
    `Kavana Jutro ${stamp}`,
  ]);
  const category = await insert(
    `INSERT INTO categories (id, venue_id, name_i18n, sort_order) VALUES (tf_uuidv7(), $1, $2::jsonb, 1)`,
    [venueId, JSON.stringify({ hr: 'Pića', en: 'Drinks' })],
  );
  for (const [index, [hr, en, price, base]] of PRODUCTS.entries()) {
    await insert(
      `INSERT INTO products
         (id, venue_id, category_id, name_i18n, price_gross, sort_order, base_price_gross, base_price_date)
       VALUES (tf_uuidv7(), $1, $2, $3::jsonb, $4, $5, $6, $7)`,
      [
        venueId,
        category,
        JSON.stringify({ hr, en }),
        price,
        index,
        base,
        base === null ? null : DAY,
      ],
    );
  }
  // Hidden, without a base price: the guest does not see it, the warning does not count it.
  await insert(
    `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross, sort_order, active)
     VALUES (tf_uuidv7(), $1, $2, $3::jsonb, 400, 9, false)`,
    [venueId, category, JSON.stringify({ hr: 'Zimski punč' })],
  );
  owner = (await extraUser('owner', `a225${stamp}`, venueId)).email;
  platform = (await extraUser('platform', `a225${stamp}`)).email;
  waiter = (await extraWaiter(`a225${stamp}`, venueId)).email;
  token = (await tableWithCode(venueId, '1')).token;
});

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}

const guest = (browser: Browser, locale: string, colorScheme: 'light' | 'dark') =>
  browser.newContext({
    viewport: { width: 320, height: 640 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
    colorScheme,
    locale,
  });

const product = (page: Page, name: string) =>
  page.getByTestId('product').filter({ has: page.getByRole('heading', { name, exact: true }) });

/** At least 14 px, wholly inside the screen, nothing of it cut off. */
async function readable(line: Locator): Promise<void> {
  await line.scrollIntoViewIfNeeded();
  await expect(line).toBeVisible();
  const seen = await line.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return {
      font: Number(getComputedStyle(node).fontSize.replace('px', '')),
      left: box.left,
      right: box.right,
      cut: node.scrollWidth > node.clientWidth || node.scrollHeight > node.clientHeight + 1,
      page: document.documentElement.scrollWidth,
    };
  });
  expect(seen.font).toBeGreaterThanOrEqual(14);
  expect(seen.left).toBeGreaterThanOrEqual(0);
  expect(seen.right).toBeLessThanOrEqual(320);
  expect(seen.cut).toBe(false);
  expect(seen.page).toBeLessThanOrEqual(320);
}

for (const [locale, scheme] of [
  ['hr-HR', 'light'],
  ['hr-HR', 'dark'],
  ['en-US', 'light'],
  ['en-US', 'dark'],
] as const) {
  test(`1. the guest reads the price of the day beside every price (${locale}, ${scheme}, 320 px)`, async ({
    browser,
  }) => {
    const context = await guest(browser, locale, scheme);
    const page = await context.newPage();
    const hr = locale === 'hr-HR';
    const text = hr
      ? {
          lower: /^Cijena na 10\.\s9\.\s2026\.: 2,80\s€$/,
          same: /^Cijena na 10\.\s9\.\s2026\.: 3,50\s€$/,
        }
      : { lower: 'Price on 10 Sep 2026: €2.80', same: 'Price on 10 Sep 2026: €3.50' };
    const second = PRODUCTS[1][hr ? 0 : 1];
    const none = PRODUCTS[2][hr ? 0 : 1];
    try {
      await page.goto(`/t/${token}`);
      await expect(page).toHaveURL(/\/menu$/);
      const espresso = product(page, 'Espresso');
      await expect(espresso).toContainText(hr ? /2,90\s€/ : '€2.90');
      await expect(espresso.getByTestId('base-price')).toHaveText(text.lower);
      // Also when it is the same as the current price.
      await expect(product(page, second)).toContainText(hr ? /3,50\s€/ : '€3.50');
      await expect(product(page, second).getByTestId('base-price')).toHaveText(text.same);
      // Without one: only the current price.
      await expect(product(page, none)).toContainText(hr ? /3,20\s€/ : '€3.20');
      await expect(product(page, none).getByTestId('base-price')).toHaveCount(0);
      for (const line of await page.getByTestId('base-price').all()) await readable(line);
      // No term of the trade for the guest.
      await expect(page.locator('body')).not.toContainText(/sidren|bazn|base price|anchor/i, {
        useInnerText: true,
      });
      await settle(page);
      await expectAccessible(page);
      await page.evaluate(() => {
        document.querySelector('[data-testid="product"]')?.scrollIntoView({ block: 'center' });
      });
      await page.screenshot({ path: shot(`guest-menu-320-${locale.slice(0, 2)}-${scheme}`) });

      await page.getByRole('button', { name: 'Espresso', exact: true }).click();
      const sheet = page.getByRole('dialog', { name: 'Espresso' });
      await expect(sheet.getByTestId('base-price')).toHaveText(text.lower);
      await readable(sheet.getByTestId('base-price'));
      await settle(page);
      await expectAccessible(page);
      await page.screenshot({ path: shot(`guest-product-320-${locale.slice(0, 2)}-${scheme}`) });
    } finally {
      await context.close();
    }
  });
}

test('2. not in the basket, on the sent order, or while it is followed', async ({ browser }) => {
  const context = await guest(browser, 'hr-HR', 'light');
  const page = await context.newPage();
  const staff = await staffApi(waiter);
  const nothing = async () => {
    await expect(page.getByTestId('base-price')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(/Cijena na|2,80/);
  };
  try {
    await page.goto(`/t/${token}`);
    await expect(page).toHaveURL(/\/menu$/);
    await page.getByRole('button', { name: 'Dodaj Espresso', exact: true }).click();
    await page.locator('.guest-basket-bar__link').click();
    await expect(page).toHaveURL(/\/cart$/);
    await expect(page.getByTestId('cart-total')).toHaveText(/2,90\s€/);
    await nothing();
    await page.getByRole('button', { name: /^Pošalji narudžbu/ }).click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}\?placed=1$/);
    await expect(page.getByTestId('guest-placed-title')).toBeVisible();
    await expect(page.locator('body')).toContainText('Espresso');
    await nothing();
    const id = /\/orders\/([0-9a-f-]+)/.exec(page.url())?.[1] ?? '';
    await page.goto(`/orders/${id}`);
    await expect(page.locator('body')).toContainText('Espresso');
    await nothing();
    await staff.settle(venueId, id);
  } finally {
    await staff.api.dispose();
    await context.close();
  }
});

test('3. the owner: the warning, the quick entry, one product, the reference date, the log', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ viewport: DESK, locale: 'hr-HR' });
  const page = await context.newPage();
  const row = (name: string) => page.locator(`[data-testid="base-price-row"][data-name="${name}"]`);
  try {
    await signIn(page, owner);
    await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/admin$`));
    await page.goto(`/venues/${venueId}/admin/menu`);
    const warning = page.getByTestId('base-price-warning');
    await expect(warning).toContainText('2 artikla nemaju baznu cijenu.');
    await settle(page);
    await expectAccessible(page);
    await page.screenshot({ path: shot('admin-menu-warning') });

    // Straight to the ones without.
    await warning.getByRole('link', { name: 'Unesi bazne cijene' }).click();
    await expect(page).toHaveURL(/\/menu\/base-prices\?filter=missing$/);
    await expect(page.getByTestId('base-price-row')).toHaveCount(2);
    const lemonade = row('Limunada').getByLabel('Bazna cijena: Limunada', { exact: true });
    const tea = row('Čaj od mente').getByLabel('Bazna cijena: Čaj od mente', { exact: true });
    // A price nobody can have: said on the row, nothing saved.
    await lemonade.fill('abc');
    await lemonade.press('Enter');
    await expect(row('Limunada').getByRole('alert')).toBeVisible();
    // Enter saves and goes on to the next price; leaving the row saves too.
    await lemonade.fill('3,10');
    await lemonade.press('Enter');
    await expect(tea).toBeFocused();
    await expect(row('Limunada')).toHaveAttribute('data-status', 'saved');
    await expect(page.getByTestId('base-price-missing-count')).toHaveText(
      '1 artikl nema baznu cijenu.',
    );
    await tea.fill('2,50');
    await page.getByRole('heading', { name: 'Bazne cijene' }).click();
    await expect(row('Čaj od mente')).toHaveAttribute('data-status', 'saved');
    await expect(page.getByTestId('base-price-missing-count')).toHaveText(
      'Svi artikli imaju baznu cijenu.',
    );
    await page.getByRole('link', { name: 'Prikaži sve' }).click();
    // All of them, the hidden one too: it can get one here.
    await expect(page.getByTestId('base-price-row')).toHaveCount(5);
    await settle(page);
    await expectAccessible(page);
    await page.screenshot({ path: shot('admin-quick-entry'), fullPage: true });
    // The same screen on the narrowest phone: nothing runs off it.
    await page.setViewportSize({ width: 320, height: 640 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );
    await page.setViewportSize(DESK);

    // One product, in its own dialog; no warning any more.
    await page.getByRole('link', { name: 'Natrag na meni' }).click();
    await expect(page.getByTestId('menu-base-price').first()).toBeVisible();
    await expect(page.getByTestId('base-price-warning')).toHaveCount(0);
    await page.getByRole('button', { name: 'Bazna cijena: Espresso' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('Datum bazne cijene')).toHaveValue(DAY);
    // Not a day that has not come yet.
    await dialog.getByLabel('Datum bazne cijene').fill('2099-01-01');
    await dialog.getByRole('button', { name: 'Spremi' }).click();
    await expect(dialog.locator('.tf-field__error')).toBeVisible();
    await dialog.getByLabel('Datum bazne cijene').fill(DAY);
    await dialog.getByLabel('Bazna cijena', { exact: true }).fill('2,70');
    await settle(page);
    await expectAccessible(page);
    await page.screenshot({ path: shot('admin-product-owner') });
    await dialog.getByRole('button', { name: 'Spremi' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId('menu-base-price').first()).toHaveText(
      /^Bazna: 2,70\s€ \(10\.\s9\.\s2026\.\)$/,
    );

    // Another reference date: nothing rewritten, the products of another day listed.
    await page.goto(`/venues/${venueId}/admin/settings`);
    const form = page.getByTestId('base-price-date');
    await form.getByLabel('Referentni datum bazne cijene').fill('2025-05-02');
    await form.getByRole('button', { name: 'Spremi datum' }).click();
    const others = page.getByTestId('base-price-others');
    await expect(others).toContainText('4 artikla imaju baznu cijenu s drugim datumom');
    await expect(others.getByRole('listitem')).toHaveCount(4);
    await expect(others).toContainText('Espresso (10. 9. 2026.)');
    const stored = await query<{ day: string }>(
      `SELECT DISTINCT base_price_date::text AS day FROM products WHERE venue_id = $1 AND base_price_date IS NOT NULL`,
      [venueId],
    );
    expect(stored).toEqual([{ day: DAY }]);
    await settle(page);
    await expectAccessible(page);
    await others.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot('admin-reference-date') });

    // The log, under "Važno" from the start.
    await page.goto(`/venues/${venueId}/admin/audit`);
    await expect(page.getByTestId('audit-scope-important')).toHaveAttribute('aria-pressed', 'true');
    const changed = page.locator('[data-action="product.base_price_changed"]');
    await expect(changed.first()).toContainText(
      /Bazna cijena proizvoda „Espresso” promijenjena je s 2,80\s€ na 2,70\s€ \(na 10\.\s9\.\s2026\.\)/,
    );
    await expect(changed.first()).toContainText(/vlasnik/i);
    const dated = page.locator('[data-action="venue.base_price_date_changed"]');
    await expect(dated).toContainText(
      'Referentni datum bazne cijene promijenjen je s 10. 9. 2026. na 2. 5. 2025.',
    );
    await settle(page);
    await expectAccessible(page);
    await page.screenshot({ path: shot('admin-audit-hr'), fullPage: true });

    // The language of staff belongs to the account (A-216), not to the cookie.
    await sql(`UPDATE users SET locale = 'en' WHERE email = $1`, [owner]);
    await page.reload();
    await expect(changed.first()).toContainText(
      'Base price of “Espresso” changed from €2.80 to €2.70 (on 10 Sep 2026)',
    );
    await expect(dated).toContainText(
      'Reference date of base prices changed from 10 Sep 2026 to 2 May 2025',
    );
    await page.screenshot({ path: shot('admin-audit-en'), fullPage: true });
  } finally {
    await context.close();
  }
});

test('4. the platform sets it up in the product’s form; a new product gets its own', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ viewport: DESK, locale: 'hr-HR' });
  const page = await context.newPage();
  const dialog = page.getByRole('dialog');
  const line = (name: string) =>
    page.getByRole('row').filter({ hasText: name }).getByTestId('menu-base-price');
  try {
    await signIn(page, platform);
    await enrolMfa(page);
    await expect(page).toHaveURL(/\/platform$/);
    await page.goto(`/platform/venues/${venueId}/menu`);

    await page
      .getByRole('row')
      .filter({ hasText: 'Limunada' })
      .getByRole('button', { name: /^Uredi/ })
      .click();
    await expect(dialog.getByLabel('Bazna cijena', { exact: true })).toHaveValue('3,10');
    await dialog.getByLabel('Bazna cijena', { exact: true }).fill('3,00');
    await dialog.getByTestId('base-price-fields').scrollIntoViewIfNeeded();
    await settle(page);
    await expectAccessible(page);
    await page.screenshot({ path: shot('admin-product-platform') });
    await dialog.getByRole('button', { name: 'Spremi' }).click();
    await expect(dialog).toBeHidden();
    await expect(line('Limunada')).toHaveText(/^Bazna: 3,00\s€/);

    // Introduced today, after the reference date: its price, today.
    await page.getByRole('button', { name: 'Novi proizvod' }).first().click();
    await dialog.getByLabel('Naziv (hrvatski)').fill('Kakao');
    await dialog.getByLabel('Cijena (bruto, EUR)').fill('3,30');
    await dialog.getByRole('button', { name: 'Spremi' }).click();
    await expect(dialog).toBeHidden();
    await expect(line('Kakao')).toHaveText(/^Bazna: 3,30\s€/);
    const [made] = await query<{ gross: number; today: boolean }>(
      `SELECT base_price_gross AS gross,
              base_price_date = (now() AT TIME ZONE 'Europe/Zagreb')::date AS today
         FROM products WHERE venue_id = $1 AND name_i18n->>'hr' = 'Kakao'`,
      [venueId],
    );
    expect(made).toEqual({ gross: 330, today: true });

    // The platform has the quick entry too.
    await page.getByRole('link', { name: 'Bazne cijene' }).click();
    await expect(page).toHaveURL(new RegExp(`/platform/venues/${venueId}/menu/base-prices$`));
    await expect(page.getByTestId('base-price-row')).toHaveCount(6);
  } finally {
    await context.close();
  }
});
