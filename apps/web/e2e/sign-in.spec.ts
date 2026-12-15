import { TOTP } from 'otpauth';
import { type Page, expect, test } from '@playwright/test';
import {
  alert,
  expectAccessible,
  query,
  seed,
  signIn,
  SIGNED_IN,
  openVenuePage,
  sql,
} from './support.ts';

/** Where "/venues" leads each of the demo people (A-214): wait for it before "Odjava". */
const OWNER_HOME = /\/venues\/[0-9a-f-]{36}\/admin$/;
const WAITER_HOME = /\/venues\/[0-9a-f-]{36}\/orders$/;
/** "Odjava" ends here, never on `/login?next=…` (A-224 B). */
const PLAIN_LOGIN = /\/login$/;

/**
 * The demo owner as the seed left it, whatever a test did to it: no second
 * factor. Other specs sign in as this owner with a password alone, so a test
 * that failed halfway must not leave one behind (A-224 B).
 */
async function resetDemoOwner(): Promise<void> {
  const id = (await query<{ id: string }>('SELECT id FROM users WHERE email = $1', [seed.owner]))[0]
    ?.id;
  if (id === undefined) return;
  await sql('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [id]);
  await sql('DELETE FROM mfa_factors WHERE user_id = $1', [id]);
}

test('the sign-in page is accessible and refuses a wrong password without saying why', async ({
  page,
}) => {
  await page.goto('/login');
  await expectAccessible(page);
  await page.getByLabel('E-mail').fill(seed.waiter);
  await page.getByLabel('Lozinka').fill('definitely-not-the-password');
  await page.getByRole('button', { name: 'Prijava' }).click();
  await expect(alert(page)).toHaveText('Pogrešan e-mail ili lozinka.');
  await expect(page).toHaveURL(/\/login$/);
});

test('without JavaScript the sign-in form never puts the password into the URL', async ({
  browser,
}) => {
  // E.g. a page whose scripts did not load: the browser submits the form itself.
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  try {
    await page.goto('/login');
    await page.getByLabel('E-mail').fill(seed.waiter);
    await page.getByLabel('Lozinka').fill(seed.password);
    await page.getByRole('button', { name: 'Prijava' }).click();
    await page.waitForLoadState();
    expect(page.url()).not.toContain('password');
    expect(page.url()).not.toContain(encodeURIComponent(seed.waiter));
  } finally {
    await context.close();
  }
});

test.describe('the end of the session check takes the focus from nobody (A-224 D)', () => {
  /** The sign-in page while its session check waits; `answer` lets the check end. */
  async function openWhileChecking(page: Page): Promise<{ answer: () => Promise<void> }> {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/v1/auth/me', async (route) => {
      await held;
      await route.continue();
    });
    await page.goto('/login');
    const main = page.locator('main');
    await expect(main).toHaveAttribute('aria-busy', 'true');
    return {
      async answer() {
        release();
        await expect(main).toHaveAttribute('aria-busy', 'false');
        await expect(page.getByLabel('E-mail')).toBeVisible();
      },
    };
  }

  test('a language menu opened before the check ends stays open, and its choice counts', async ({
    page,
  }) => {
    const check = await openWhileChecking(page);
    await page.getByRole('button', { name: 'Jezik: hrvatski' }).click();
    const list = page.getByRole('list', { name: 'Jezik' });
    await expect(list).toBeVisible();

    await check.answer();
    await expect(page.getByLabel('E-mail')).not.toBeFocused();
    await expect(list).toBeVisible();
    await list.getByText('English').click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('button', { name: 'Language: English' })).toBeFocused();
  });

  test('a link reached with the keyboard keeps the focus', async ({ page }) => {
    const check = await openWhileChecking(page);
    const privacy = page.getByRole('link', { name: 'Privatnost' });
    await privacy.focus();
    await check.answer();
    await expect(privacy).toBeFocused();
  });

  test('when nothing was touched, the e-mail field has it', async ({ page }) => {
    const check = await openWhileChecking(page);
    await check.answer();
    await expect(page.getByLabel('E-mail')).toBeFocused();
  });
});

test('a staff page without a session sends to sign-in and back', async ({ page }) => {
  await page.goto('/venues');
  await expect(page).toHaveURL(/\/login\?next=%2Fvenues$/);
  await page.getByLabel('E-mail').fill(seed.waiter);
  await page.getByLabel('Lozinka').fill(seed.password);
  await page.getByRole('button', { name: 'Prijava' }).click();
  // A-214, 2: back to /venues, which sends a waiter of one venue on to its board.
  await expect(page).toHaveURL(SIGNED_IN);
});

test('signing out without a network does not pretend: the session stays and says so', async ({
  page,
  context,
}) => {
  await signIn(page, seed.waiter);
  await expect(page).toHaveURL(WAITER_HOME);
  await context.setOffline(true);
  await page.getByRole('button', { name: 'Odjava' }).click();
  await expect(alert(page).filter({ hasText: 'Odjava nije uspjela' })).toBeVisible();
  await expect(page).toHaveURL(WAITER_HOME);
  await context.setOffline(false);
  await page.getByRole('button', { name: 'Odjava' }).click();
  await expect(page).toHaveURL(PLAIN_LOGIN);
});

test('an owner signs in with a password alone, turns the optional second factor on and off (A-192)', async ({
  page,
}) => {
  try {
    await signIn(page, seed.owner);
    await expect(page).toHaveURL(SIGNED_IN);
    await expectAccessible(page);

    // "Moj račun": off, and turned on with the usual enrolment; the codes are shown once.
    await page.goto('/account');
    const section = page.getByRole('region', { name: 'Dvostruka potvrda' });
    await expect(section).toContainText('Isključena');
    await section.getByRole('link', { name: 'Uključi dvostruku potvrdu' }).click();
    await expect(page).toHaveURL(/\/mfa\/setup\?next=%2Faccount$/);
    await page.getByRole('button', { name: 'Započni postavljanje' }).click();
    await expect(page.getByRole('img', { name: /QR kod/ })).toBeVisible();
    const secret = (await page.getByTestId('mfa-secret').textContent())?.trim() ?? '';
    const code = new TOTP({ secret, digits: 6, period: 30, algorithm: 'SHA1' }).generate();
    await page.getByLabel('Kod iz aplikacije').fill(code);
    await page.getByRole('button', { name: 'Potvrdi i uključi' }).click();

    const codes = page.getByTestId('recovery-codes').getByRole('listitem');
    await expect(codes).toHaveCount(10);
    await expect(codes.first()).toHaveText(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
    const recoveryCode = (await codes.first().textContent())?.trim() ?? '';
    const secondRecoveryCode = (await codes.nth(1).textContent())?.trim() ?? '';
    const proceed = page.getByRole('button', { name: 'Nastavi' });
    await expect(proceed).toBeDisabled();
    await page.getByLabel('Spremio/la sam kodove za oporavak').check();
    await proceed.click();
    await expect(page).toHaveURL(/\/account$/);
    await expect(section).toContainText('Uključena');
    await expectAccessible(page);

    // The owner opens the administration of the demo venue.
    await page.goto('/venues');
    await openVenuePage(page, 'admin');
    await expect(page.getByRole('heading', { name: 'Pregled' })).toBeVisible();
    await page.goto('/venues');
    await expect(page).toHaveURL(OWNER_HOME);

    // Signing out ends the session for the server, not only for the page.
    await page.getByRole('button', { name: 'Odjava' }).click();
    await expect(page).toHaveURL(PLAIN_LOGIN);
    await page.goto('/venues');
    await expect(page).toHaveURL(/\/login\?next=/);

    // The next sign-in asks for the second factor; a recovery code works once.
    await signIn(page, seed.owner);
    await expect(page).toHaveURL(/\/login\/mfa/);
    await expectAccessible(page);
    await page.getByRole('button', { name: /kod za oporavak/ }).click();
    await page.getByLabel('Kod za oporavak').fill(recoveryCode);
    await page.getByRole('button', { name: 'Potvrdi' }).click();
    await expect(page).toHaveURL(OWNER_HOME);

    await page.getByRole('button', { name: 'Odjava' }).click();
    await expect(page).toHaveURL(PLAIN_LOGIN);
    await signIn(page, seed.owner);
    await page.getByRole('button', { name: /kod za oporavak/ }).click();
    await page.getByLabel('Kod za oporavak').fill(recoveryCode);
    await page.getByRole('button', { name: 'Potvrdi' }).click();
    await expect(alert(page)).toHaveText('Kod nije ispravan. Pokušajte ponovno.');
    await page.getByLabel('Kod za oporavak').fill(secondRecoveryCode);
    await page.getByRole('button', { name: 'Potvrdi' }).click();
    await expect(page).toHaveURL(SIGNED_IN);
    // The next time step: newer than the one the enrolment used, and in the window.
    const next = () =>
      new TOTP({ secret, digits: 6, period: 30, algorithm: 'SHA1' }).generate({
        timestamp: Date.now() + 30_000,
      });

    // Turned off with the password and a current code; the next sign-in asks for none.
    await page.goto('/account');
    await section.getByLabel('Lozinka', { exact: true }).fill(seed.password);
    await section.getByLabel('Kod iz aplikacije').fill('000000');
    await section.getByRole('button', { name: 'Isključi dvostruku potvrdu' }).click();
    await expect(section.locator('.tf-alert[role="alert"]')).toBeVisible();
    await expect(section).toContainText('Uključena');
    await section.getByLabel('Kod iz aplikacije').fill(next());
    await section.getByRole('button', { name: 'Isključi dvostruku potvrdu' }).click();
    await expect(section).toContainText('Dvostruka potvrda je isključena');
    await expect(section).toContainText('Isključena');
    await expectAccessible(page);
    await page.goto('/venues');
    await expect(page).toHaveURL(OWNER_HOME);
    await page.getByRole('button', { name: 'Odjava' }).click();
    await expect(page).toHaveURL(PLAIN_LOGIN);
    await signIn(page, seed.owner);
    await expect(page).toHaveURL(OWNER_HOME);
  } finally {
    await resetDemoOwner();
  }
});
