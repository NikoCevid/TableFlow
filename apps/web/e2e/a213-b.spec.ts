import { mkdirSync } from 'node:fs';
import {
  type Browser,
  type BrowserContextOptions,
  type Page,
  devices,
  expect,
  test,
} from '@playwright/test';
import { API } from './env.ts';
import {
  demoVenueId,
  enrolMfa,
  expectAccessible,
  extraUser,
  query,
  seed,
  signIn,
  sql,
  staffApi,
  tableWithCode,
} from './support.ts';

/**
 * A-213 part B. B16: a membership holds several roles; only the platform ticks
 * them in "Osoblje i prijave"; an owner who also waits tables gets the way to
 * the board, an owner who does not, does not. B15: the platform turns on the
 * location check; a guest in the café is let through after one tap on
 * "Dopusti lokaciju", one far away is told so (and the waiter lets them
 * through), one whose browser blocks it is shown how to allow it. The check
 * is turned off again at the end (later specs order without it). Screenshots go to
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

// -----------------------------------------------------------------------------
// B15: is the guest in the café?
// -----------------------------------------------------------------------------

/** The demo venue's position for these tests (Zagreb, the main square). */
const CAFE = { latitude: 45.81315, longitude: 15.97705 };

test.afterAll(async () => {
  // Whatever happened above, later specs order without the check.
  await sql(`UPDATE venues SET location_check = false WHERE id = $1`, [await demoVenueId()]);
});

async function guestAt(
  browser: Browser,
  label: string,
  options: BrowserContextOptions,
): Promise<{ page: Page; tableId: string; close: () => Promise<void> }> {
  // A table of its own: seeded codes are rotated by earlier specs, and the
  // open-order caps must not mix this spec's orders with others'.
  const { tableId, token } = await tableWithCode(venueId, `L${label}${stamp}`);
  const context = await browser.newContext({ ...devices['Pixel 7'], ...options });
  const page = await context.newPage();
  await page.goto(`/t/${token}`);
  await page.waitForURL(/\/menu/);
  // One drink in the basket, then the basket.
  await page.locator('[data-testid="product"]').first().locator('.product-card__add').click();
  await page.locator('.product-sheet__add').click();
  await expect(page.locator('.product-sheet__add')).toBeHidden();
  await page.goto('/cart');
  await expect(page.getByTestId('cart-line')).toHaveCount(1);
  return { page, tableId, close: () => context.close() };
}

const placed: string[] = [];

test('B15-1. the platform turns the check on for the venue, with its position', async ({
  page,
}) => {
  const admin = await extraUser('platform', `b15p${stamp}`);
  await signIn(page, admin.email);
  await enrolMfa(page);
  await page.goto(`/platform/venues/${venueId}/settings`);
  const section = page.getByTestId('settings-location');
  await expect(section).toBeVisible();
  // Off by default.
  await expect(section.getByLabel('Gosti moraju biti u kafiću da bi naručili')).not.toBeChecked();
  await section.getByLabel('Gosti moraju biti u kafiću da bi naručili').check();
  await section.getByLabel('Geografska širina kafića').fill(String(CAFE.latitude));
  await section.getByLabel('Geografska dužina kafića').fill(String(CAFE.longitude));
  await section.getByLabel('Polumjer (metri)').fill('150');
  await page.getByRole('button', { name: 'Spremi' }).click();
  await expect(page.getByText('Spremljeno')).toBeVisible();
  expect(
    await query(
      `SELECT location_check, latitude, longitude, location_radius_m FROM venues WHERE id = $1`,
      [venueId],
    ),
  ).toEqual([{ location_check: true, ...CAFE, location_radius_m: 150 }]);
});

test('B15-2. a guest in the café taps "Dopusti lokaciju" once and orders', async ({ browser }) => {
  const guest = await guestAt(browser, 'in', {
    permissions: ['geolocation'],
    geolocation: { latitude: CAFE.latitude + 0.0002, longitude: CAFE.longitude, accuracy: 12 },
  });
  try {
    const { page } = guest;
    const check = page.getByTestId('location-check');
    await expect(check).toContainText(
      'Provjeravamo samo jeste li u kafiću. Lokacija se ne sprema i ne dijeli, koristi se samo za ovu provjeru.',
    );
    // One button, and no way to send before the check.
    await expect(check.getByRole('button')).toHaveCount(1);
    await expect(check.getByRole('button', { name: 'Dopusti lokaciju' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Pošalji narudžbu/ })).toHaveCount(0);
    await expectAccessible(page);
    await settle(page);
    await check.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot('B15-1-guest-allow') });

    await check.getByRole('button', { name: 'Dopusti lokaciju' }).click();
    await expect(check).toBeHidden();
    await page.getByRole('button', { name: /^Pošalji narudžbu/ }).click();
    await page.waitForURL(/\/orders\//);
    placed.push(page.url().split('/orders/')[1]?.split('?')[0] ?? '');
  } finally {
    await guest.close();
  }
});

test('B15-3. a guest far away is told so; the waiter lets the table through', async ({
  browser,
}) => {
  const guest = await guestAt(browser, 'far', {
    permissions: ['geolocation'],
    // About 3 km away.
    geolocation: { latitude: 45.84, longitude: 15.99, accuracy: 10 },
  });
  const waiter = await staffApi(seed.waiter);
  try {
    const { page } = guest;
    const check = page.getByTestId('location-check');
    await check.getByRole('button', { name: 'Dopusti lokaciju' }).click();
    await expect(check).toHaveAttribute('data-outcome', 'OUTSIDE');
    await expect(check).toContainText('Izgleda da niste u kafiću.');
    await expect(check).toContainText('zamolite konobara');
    await expectAccessible(page);
    await settle(page);
    await check.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot('B15-2-guest-outside') });

    // The guest asks the waiter, who lets the guests now at the table order.
    const passed = await waiter.api.post(
      `${API}/venues/${venueId}/tables/${guest.tableId}/location-pass`,
    );
    expect(passed.status()).toBe(200);
    expect(await passed.json()).toEqual({ sessions: 1 });

    await check.getByRole('button', { name: 'Pokušaj ponovno' }).click();
    await expect(check).toBeHidden();
    await page.getByRole('button', { name: /^Pošalji narudžbu/ }).click();
    await page.waitForURL(/\/orders\//);
    placed.push(page.url().split('/orders/')[1]?.split('?')[0] ?? '');
  } finally {
    await guest.close();
    await waiter.api.dispose();
  }
});

test('B15-4. a guest whose browser blocks location is shown how to allow it', async ({
  browser,
}) => {
  // No permission granted: the browser refuses the page's request.
  const guest = await guestAt(browser, 'off', { permissions: [] });
  try {
    const { page } = guest;
    const check = page.getByTestId('location-check');
    await check.getByRole('button', { name: 'Dopusti lokaciju' }).click();
    await expect(check).toHaveAttribute('data-outcome', 'REFUSED');
    await expect(check.getByRole('heading', { name: 'Lokacija je blokirana' })).toBeVisible();
    const steps = page.getByTestId('location-steps').locator('li');
    await expect(steps).toHaveCount(3);
    await expect(steps.locator('svg')).toHaveCount(3);
    await expect(check).toContainText('zamolite konobara');
    await expect(page.getByRole('button', { name: /^Pošalji narudžbu/ })).toHaveCount(0);
    await expectAccessible(page);
    await settle(page);
    // The viewport, the panel in it (a full-page shot repeats the sticky header).
    await check.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot('B15-3-guest-blocked') });
  } finally {
    await guest.close();
  }

  // What the server kept of the three guests: outcomes, never a position.
  const outcomes = await query<{ location_outcome: string }>(
    `SELECT location_outcome FROM guest_sessions
      WHERE venue_id = $1 AND location_outcome IS NOT NULL ORDER BY location_checked_at`,
    [venueId],
  );
  expect(outcomes.map((row) => row.location_outcome).slice(-3)).toEqual([
    'INSIDE',
    'STAFF_ALLOWED',
    'REFUSED',
  ]);

  // The orders of this spec are accepted: no later board sees them waiting.
  const waiter = await staffApi(seed.waiter);
  try {
    for (const id of placed) await waiter.settle(venueId, id);
  } finally {
    await waiter.api.dispose();
  }
});
