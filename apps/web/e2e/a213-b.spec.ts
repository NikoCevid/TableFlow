import { mkdirSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import { demoVenueId, enrolMfa, expectAccessible, extraUser, query, signIn } from './support.ts';

/**
 * A-213 part B. B16: a membership holds several roles; only the platform ticks
 * them in "Osoblje i prijave"; an owner who also waits tables gets the way to
 * the board, an owner who does not, does not. Screenshots go to
 * docs/design/screens/a213/<A213_SHOTS or "run">/ (kept out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL(
  `../../../docs/design/screens/a213/${process.env.A213_SHOTS ?? 'run'}/`,
  import.meta.url,
);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const stamp = String(Date.now()).slice(-6);

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}

let venueId = '';
let ownerWaiter = { userId: '', email: '' };
let ownerOnly = { userId: '', email: '' };

test('B16-1. the platform ticks "Konobar" for an owner in "Osoblje i prijave"', async ({
  page,
}) => {
  venueId = await demoVenueId();
  ownerWaiter = await extraUser('owner', `b16w${stamp}`, venueId);
  ownerOnly = await extraUser('owner', `b16o${stamp}`, venueId);

  const admin = await extraUser('platform', `b16p${stamp}`);
  await signIn(page, admin.email);
  await enrolMfa(page);
  await page.goto(`/platform/venues/${venueId}/staff`);
  await expect(page.getByRole('heading', { name: 'Zaposlenici' })).toBeVisible();

  const row = page.locator(`[data-testid="member-row"][data-email="${ownerWaiter.email}"]`);
  const checks = row.getByTestId('member-role-checks');
  await expect(checks.getByLabel('Vlasnik')).toBeChecked();
  await expect(checks.getByLabel('Konobar')).not.toBeChecked();
  // Nothing changed yet: nothing to save.
  await expect(checks.getByRole('button', { name: 'Spremi uloge' })).toHaveCount(0);

  await checks.getByLabel('Konobar').check();
  await checks.getByRole('button', { name: 'Spremi uloge' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Vlasnik');
  await expect(dialog).toContainText('Konobar');
  await dialog.getByRole('button', { name: 'Spremi uloge' }).click();
  await expect(dialog).toBeHidden();
  // The list is read again: both ticks stay, nothing left to save (the
  // platform sees ticks, not badges).
  await expect(checks.getByLabel('Vlasnik')).toBeChecked();
  await expect(checks.getByLabel('Konobar')).toBeChecked();
  await expect(checks.getByRole('button', { name: 'Spremi uloge' })).toHaveCount(0);

  // The server stored both; the compatibility column keeps the primary role.
  const stored = await query<{ roles: string; role: string }>(
    `SELECT roles::text AS roles, role::text AS role FROM venue_members
      WHERE user_id = $1 AND deleted_at IS NULL`,
    [ownerWaiter.userId],
  );
  expect(stored).toEqual([{ roles: '{OWNER,WAITER}', role: 'OWNER' }]);

  // Not one role left: the page says so and offers nothing to save.
  const other = page
    .locator(`[data-testid="member-row"][data-email="${ownerOnly.email}"]`)
    .getByTestId('member-role-checks');
  await other.getByLabel('Vlasnik').uncheck();
  await expect(other).toContainText('Odaberite barem jednu ulogu');
  await expect(other.getByRole('button', { name: 'Spremi uloge' })).toHaveCount(0);
  await other.getByLabel('Vlasnik').check();

  await expectAccessible(page);
  await row.scrollIntoViewIfNeeded();
  await settle(page);
  await page.screenshot({ path: shot('B16-1-platform-roles') });
});

test('B16-2. an owner who also waits tables sees "Ploča za konobare"', async ({ page }) => {
  await signIn(page, ownerWaiter.email);
  await expect(page).toHaveURL(/\/venues$/);
  await page.goto(`/venues/${venueId}/admin`);
  await expect(page.getByRole('heading', { name: 'Pregled' })).toBeVisible();
  const board = page.getByRole('link', { name: 'Ploča za konobare' });
  await expect(board).toBeVisible();
  await settle(page);
  await page.screenshot({ path: shot('B16-2-owner-waiter') });

  // And the board itself opens for them.
  await board.click();
  await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/orders`));
});

test('B16-3. an owner without the waiter role does not', async ({ page }) => {
  await signIn(page, ownerOnly.email);
  await expect(page).toHaveURL(/\/venues$/);
  await page.goto(`/venues/${venueId}/admin`);
  await expect(page.getByRole('heading', { name: 'Pregled' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Ploča za konobare' })).toHaveCount(0);
  await settle(page);
  await page.screenshot({ path: shot('B16-3-owner-only') });
});
