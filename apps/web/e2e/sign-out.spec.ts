import { randomBytes } from 'node:crypto';
import { type Page, expect, test } from '@playwright/test';
import { demoVenueId, enrolMfa, extraUser, extraWaiter, signIn } from './support.ts';

/**
 * A-224 B: "Odjava" always ends on the plain sign-in page, never on
 * `/login?next=…`, from the administration, the board and the platform, and
 * also while a landing redirect is still on its way. `?next=` belongs only to
 * someone who opens a protected page without being signed in. Runs in both
 * e2e modes (production build and next dev with StrictMode). People of their
 * own, so no other spec depends on what happens to them here.
 */

const stamp = randomBytes(3).toString('hex');
const PLAIN_LOGIN = /\/login$/;

/** A promise the test opens when it wants. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

async function signOutHere(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Odjava' }).click();
  await expect(page).toHaveURL(PLAIN_LOGIN);
  await expect(page.getByRole('button', { name: 'Prijava' })).toBeVisible();
}

test('from the administration: the plain sign-in page; a protected page opened afterwards asks with next', async ({
  page,
}) => {
  const venueId = await demoVenueId();
  const owner = await extraUser('owner', `so-a${stamp}`, venueId);
  await signIn(page, owner.email);
  await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/admin$`));
  await expect(page.getByRole('button', { name: 'Odjava' })).toBeVisible();

  await signOutHere(page);
  await page.goto(`/venues/${venueId}/admin`);
  await expect(page).toHaveURL(
    new RegExp(`/login\\?next=${encodeURIComponent(`/venues/${venueId}/admin`)}$`),
  );
});

test('from the board: the plain sign-in page', async ({ page }) => {
  const venueId = await demoVenueId();
  const waiter = await extraWaiter(`so-b${stamp}`, venueId);
  await signIn(page, waiter.email);
  await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/orders$`));
  await expect(page.getByRole('heading', { name: 'Narudžbe', level: 1 })).toBeVisible();
  await signOutHere(page);
});

test('from the platform: the plain sign-in page', async ({ page }) => {
  const admin = await extraUser('platform', `so-p${stamp}`);
  await signIn(page, admin.email);
  await enrolMfa(page);
  await expect(page).toHaveURL(/\/platform$/);
  await signOutHere(page);
});

test('while the landing redirect is still on its way: the plain sign-in page, and it stays there', async ({
  page,
}) => {
  const venueId = await demoVenueId();
  const owner = await extraUser('owner', `so-r${stamp}`, venueId);
  await signIn(page, owner.email);
  await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/admin$`));
  await expect(page.getByRole('button', { name: 'Odjava' })).toBeVisible();

  // What the e2e run in development met (A-224): "/venues" sends an owner of
  // one venue on to its administration, and "Odjava" is pressed before that.
  // Held here so it happens every time: the read of "/venues" (signed in)
  // answers only once the sign-out has started; the administration's reads
  // answer only after the session is gone.
  let phase: 'before' | 'signing-out' = 'before';
  const firstReleased = gate();
  const laterRead = gate();
  const loggedOut = gate();
  let laterAnswered = 0;
  await page.route('**/api/v1/auth/me', async (route) => {
    if (phase === 'before') {
      const response = await route.fetch();
      await firstReleased.opened;
      await route.fulfill({ response });
      return;
    }
    laterRead.open();
    await loggedOut.opened;
    const response = await route.fetch();
    await route.fulfill({ response });
    laterAnswered += 1;
  });
  await page.route('**/api/v1/auth/logout', async (route) => {
    phase = 'signing-out';
    firstReleased.open();
    // The administration mounts and reads its session while signing out runs.
    await laterRead.opened;
    const response = await route.fetch();
    await route.fulfill({ response });
    loggedOut.open();
  });

  await page.goto('/venues');
  await page.getByRole('button', { name: 'Odjava' }).click();
  await expect(page).toHaveURL(PLAIN_LOGIN);
  // Every held read has answered "signed out" and nothing moved the page on.
  await expect.poll(() => laterAnswered).toBeGreaterThan(0);
  await page.waitForLoadState('networkidle');
  await expect(page).toHaveURL(PLAIN_LOGIN);
  await expect(page.getByRole('button', { name: 'Prijava' })).toBeVisible();
});
