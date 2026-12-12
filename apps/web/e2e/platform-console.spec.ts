import { mkdirSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import {
  demoVenueId,
  enrolMfa,
  expectAccessible,
  extraUser,
  query,
  signIn,
  sql,
  SIGNED_IN,
} from './support.ts';

/**
 * The platform console (A-188, phase E2): the list of venues, the workspace of
 * one venue with only the tabs setting it up needs, the overview with the
 * platform's last change, prices edited in the list, and the owner's audit log
 * naming the platform's changes. Runs after the floor plan and board specs, so
 * the demo venue has a published plan.
 */
test.describe.configure({ mode: 'serial' });

const SCREENS = new URL('../../../docs/design/screens/', import.meta.url);
mkdirSync(SCREENS, { recursive: true });
const shot = (name: string) => new URL(name, SCREENS).pathname.replace(/^\/([A-Za-z]:)/, '$1');

let venueId = '';
let adminName = '';

const tabs = (page: Page) => page.getByRole('navigation', { name: 'Radni prostor' });

test('the console lists venues with tables and plans, and searches them by name', async ({
  page,
}) => {
  venueId = await demoVenueId();
  const admin = await extraUser('platform', `con${String(Date.now())}`);
  adminName =
    (await query<{ name: string }>('SELECT name FROM users WHERE id = $1', [admin.userId]))[0]
      ?.name ?? '';
  await signIn(page, admin.email);
  await enrolMfa(page);
  await page.goto('/platform');
  await expect(page.getByRole('heading', { name: 'Konzola platforme', level: 1 })).toBeVisible();

  const demo = page.getByTestId('platform-venue').filter({ hasText: 'Kafić Demo' });
  const tables = Number(
    (
      await query<{ n: string }>(
        'SELECT count(*) AS n FROM tables WHERE venue_id = $1 AND deleted_at IS NULL',
        [venueId],
      )
    )[0]?.n,
  );
  await expect(demo.getByRole('cell').nth(2)).toHaveText(String(tables));
  await expect(demo).toContainText('objavljen');

  await page.getByLabel('Traži po nazivu').fill('nema-takvog');
  await page.getByRole('button', { name: 'Traži' }).click();
  await expect(page.getByText('Nema kafića s tim nazivom.')).toBeVisible();
  await page.getByLabel('Traži po nazivu').fill('demo');
  await page.getByRole('button', { name: 'Traži' }).click();
  await expect(page.getByTestId('platform-venue')).toHaveCount(1);
  await expect(demo).toBeVisible();
  await expectAccessible(page);
  await page.screenshot({ path: shot('10-platform-list.png') });

  // Columns say what they hold.
  await expect(page.getByRole('columnheader')).toContainText([
    'Naziv lokala',
    'Grad',
    'Status',
    'Stolovi',
    'Tlocrt',
    'Dodan',
  ]);

  // More venues than a page: the list goes on to the next one.
  await sql(
    `INSERT INTO venues (id, name, city) SELECT tf_uuidv7(), 'Straničenje ' || lpad(g::text, 2, '0'), 'Split'
       FROM generate_series(1, 26) AS g`,
  );
  await page.getByLabel('Traži po nazivu').fill('straničenje');
  await page.getByRole('button', { name: 'Traži' }).click();
  await expect(page.getByTestId('platform-venue')).toHaveCount(25);
  const pages = page.getByRole('navigation', { name: 'Stranice popisa' });
  await expect(pages.getByRole('button', { name: 'Prethodna' })).toBeDisabled();
  await pages.getByRole('button', { name: 'Sljedeća' }).click();
  await expect(pages).toContainText('Stranica 2');
  await expect(page.getByTestId('platform-venue')).toHaveCount(1);
  await expect(pages.getByRole('button', { name: 'Sljedeća' })).toBeDisabled();
  await pages.getByRole('button', { name: 'Prethodna' }).click();
  await expect(page.getByTestId('platform-venue')).toHaveCount(25);
});

test('the workspace: setup tabs only, prices edited in the list, the overview names the change', async ({
  page,
}) => {
  const admin = await extraUser('platform', `ws${String(Date.now())}`);
  adminName =
    (await query<{ name: string }>('SELECT name FROM users WHERE id = $1', [admin.userId]))[0]
      ?.name ?? '';
  await signIn(page, admin.email);
  await enrolMfa(page);
  await page.goto('/platform');
  // Other venues may come first; the search finds it on the first page.
  await page.getByLabel('Traži po nazivu').fill('demo');
  await page.getByRole('button', { name: 'Traži' }).click();
  await page.getByRole('link', { name: 'Otvori: Kafić Demo' }).click();
  await expect(page.getByTestId('workspace-banner')).toContainText(
    'Uređujete Kafić Demo kao administrator platforme',
  );
  await expect(tabs(page).getByRole('link')).toHaveText([
    'Pregled',
    'Meni i cijene',
    'Stolovi i QR',
    'Tlocrt',
    'Osoblje i prijave',
    'Materijali',
    'Postavke',
  ]);
  await expect(page.getByRole('link', { name: /Narudžbe|Analitika|Zapisnik/ })).toHaveCount(0);

  // A price, right in the list: saved with If-Match, audited as PLATFORM.
  await tabs(page).getByRole('link', { name: 'Meni i cijene' }).click();
  const row = page.getByTestId('menu-product').filter({ hasText: 'Cappuccino' }).first();
  const price = row.getByTestId('price-input');
  const before = await price.inputValue();
  await price.fill('9,90');
  await price.press('Enter');
  await expect(page.getByText('Cijena proizvoda Cappuccino je spremljena.')).toBeVisible();
  await expect(price).toHaveValue('9,90');
  await expectAccessible(page);
  await page.screenshot({ path: shot('12-platform-workspace-menu.png') });

  // The overview: counts only, and the platform's last change, with its name.
  await tabs(page).getByRole('link', { name: 'Pregled' }).click();
  const last = page.getByTestId('last-platform-change');
  await expect(last).toContainText('Proizvodi: promijenjena cijena');
  await expect(last).toContainText(adminName);
  await expect(page.getByTestId('order-card')).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Narudžbe|Analitika|Zapisnik/ })).toHaveCount(0);
  await expectAccessible(page);
  await page.screenshot({ path: shot('11-platform-workspace-overview.png') });

  // Put the price back: the demo menu is shared with the other specs.
  await tabs(page).getByRole('link', { name: 'Meni i cijene' }).click();
  await price.fill(before);
  await price.press('Enter');
  await expect(price).toHaveValue(before);
  await expect(page.getByText('Cijena proizvoda Cappuccino je spremljena.')).toBeVisible();

  // On a tablet too: no sideways scrolling.
  await page.setViewportSize({ width: 1024, height: 768 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1024);
});

test('orders, analytics and the audit log are not in the workspace: their URLs are the 404', async ({
  page,
}) => {
  const admin = await extraUser('platform', `nf${String(Date.now())}`);
  await signIn(page, admin.email);
  await enrolMfa(page);
  for (const path of ['orders', 'analytics', 'audit']) {
    await page.goto(`/platform/venues/${venueId}/${path}`);
    await expect(page.getByText('Traženo ne postoji ili vam nije dostupno.'), path).toBeVisible();
    await expect(page.getByTestId('workspace-banner')).toHaveCount(0);
  }
  await expectAccessible(page);
});

test("the owner's audit log names the platform's changes: Platforma (name)", async ({ page }) => {
  const owner = await extraUser('owner', `aud${String(Date.now())}`);
  await signIn(page, owner.email);
  await expect(page).toHaveURL(SIGNED_IN);
  await page.goto(`/venues/${venueId}/admin/audit`);
  await expect(page.getByRole('heading', { name: 'Zapisnik promjena' })).toBeVisible();
  const row = page
    .locator('[data-testid="audit-row"][data-action="product.price_changed"]')
    .first();
  await expect(row).toContainText(`Platforma (${adminName})`);
  await expectAccessible(page);
  await page.screenshot({ path: shot('13-owner-audit-platform.png') });
});
