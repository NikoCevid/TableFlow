import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Page, expect, test } from '@playwright/test';
import { enrolMfa, expectAccessible, extraUser, query, signIn } from './support.ts';

/**
 * A-219: the legal pages name a period only where a setting decides it, on the
 * smallest phone and on a desktop; a picture is uploaded with nothing to tick.
 * Screenshots go to docs/design/screens/a219/ (kept out of commits).
 */
const FOLDER = new URL('../../../docs/design/screens/a219/', import.meta.url);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const PICTURE = fileURLToPath(new URL('./fixtures/wide.png', import.meta.url));

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}

test('1. the legal pages at 320 px and on a desktop: a period only where a setting decides it', async ({
  browser,
}) => {
  for (const [size, width, height] of [
    ['320', 320, 568],
    ['desktop', 1280, 800],
  ] as const) {
    for (const [lang, locale, undetermined, order, notes] of [
      ['hr', 'hr-HR', 'Rok čuvanja još se utvrđuje.', 'Narudžba:', 'nakon 21 dana'],
      ['en', 'en-GB', 'Retention period is still being determined.', 'The order:', 'after 21 days'],
    ] as const) {
      const context = await browser.newContext({ locale, viewport: { width, height } });
      try {
        const page = await context.newPage();
        for (const path of ['/privatnost', '/uvjeti']) {
          expect((await page.goto(path))?.status()).toBe(200);
          await expect(page.locator('html')).toHaveAttribute('lang', lang);
          if (path === '/privatnost') {
            const orders = page.getByRole('row').filter({ hasText: order });
            await expect(orders).toContainText(undetermined);
            await expect(orders).not.toContainText(/\d/);
            await expect(page.locator('#osoblje')).toContainText(undetermined);
            await expect(page.locator('#osoblje')).not.toContainText(/\d/);
            // e2e/env.ts: ORDER_NOTE_RETENTION_DAYS, the worker's own value.
            await expect(page.locator('#podaci')).toContainText(notes);
          }
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          expect(overflow, `${path} ${lang} ${size}`).toBeLessThanOrEqual(0);
          await settle(page);
          await expectAccessible(page);
          await page.screenshot({
            path: shot(`${path.slice(1)}-${lang}-${size}`),
            fullPage: true,
          });
        }
      } finally {
        await context.close();
      }
    }
  }
});

test('2. a picture for a product and for the catalogue: nothing to tick', async ({ browser }) => {
  const stamp = String(Date.now()).slice(-6);
  const insert = async (text: string, params: unknown[]) =>
    (await query<{ id: string }>(`${text} RETURNING id`, params))[0]?.id ?? '';
  const venueId = await insert(`INSERT INTO venues (id, name) VALUES (tf_uuidv7(), $1)`, [
    `Kavana Vala ${stamp}`,
  ]);
  const categoryId = await insert(
    `INSERT INTO categories (id, venue_id, name_i18n, sort_order) VALUES (tf_uuidv7(), $1, $2::jsonb, 0)`,
    [venueId, JSON.stringify({ hr: 'Hladna pića' })],
  );
  await insert(
    `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross, sort_order)
     VALUES (tf_uuidv7(), $1, $2, $3::jsonb, 220, 0)`,
    [venueId, categoryId, JSON.stringify({ hr: 'Limunada' })],
  );
  const { email } = await extraUser('platform', `a219${stamp}`);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await signIn(page, email);
    await enrolMfa(page);
    await expect(page).toHaveURL(/\/platform$/);

    await page.goto(`/platform/venues/${venueId}/menu`);
    await page
      .getByTestId('menu-product')
      .filter({ hasText: 'Limunada' })
      .getByRole('button', { name: 'Uredi' })
      .click();
    const product = page.getByRole('dialog');
    // Only the two ticks about the product itself.
    await expect(product.getByRole('checkbox')).toHaveCount(2);
    await product.getByLabel('Učitaj sliku').scrollIntoViewIfNeeded();
    await settle(page);
    await page.screenshot({ path: shot('upload-product') });
    await product.getByLabel('Učitaj sliku').setInputFiles(PICTURE);
    await expect(product.locator('img.thumb')).toBeVisible();
    await expect(product.getByRole('alert')).toHaveCount(0);
    await product.getByRole('button', { name: 'Spremi' }).click();
    await expect(product).toBeHidden();

    await page.goto('/platform/catalog');
    await page.getByRole('button', { name: 'Novi proizvod' }).click();
    const item = page.getByRole('dialog');
    await expect(item.getByRole('checkbox')).toHaveCount(0);
    await item.getByLabel('Pravo korištenja slike').fill('Vlastita fotografija');
    await item.getByLabel('Odaberi sliku').scrollIntoViewIfNeeded();
    await settle(page);
    await page.screenshot({ path: shot('upload-catalogue') });
    await item.getByLabel('Odaberi sliku').setInputFiles(PICTURE);
    await expect(item.locator('img.thumb')).toBeVisible();
  } finally {
    await context.close();
  }
  const actions = await query<{ action: string }>(
    `SELECT action FROM audit_logs WHERE venue_id = $1 AND entity_type = 'media_asset'`,
    [venueId],
  );
  expect(actions.map(({ action }) => action)).toEqual(['media.uploaded']);
});
