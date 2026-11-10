import { TOTP } from 'otpauth';
import { expect, test } from '@playwright/test';
import { alert, expectAccessible, seed, signIn } from './support.ts';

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

test('a staff page without a session sends to sign-in and back', async ({ page }) => {
  await page.goto('/venues');
  await expect(page).toHaveURL(/\/login\?next=%2Fvenues$/);
  await page.getByLabel('E-mail').fill(seed.waiter);
  await page.getByLabel('Lozinka').fill(seed.password);
  await page.getByRole('button', { name: 'Prijava' }).click();
  await expect(page).toHaveURL(/\/venues$/);
  await expect(page.getByRole('link', { name: 'Otvori narudžbe' })).toBeVisible();
});

test('signing out without a network does not pretend: the session stays and says so', async ({
  page,
  context,
}) => {
  await signIn(page, seed.waiter);
  await expect(page).toHaveURL(/\/venues$/);
  await context.setOffline(true);
  await page.getByRole('button', { name: 'Odjava' }).click();
  await expect(alert(page).filter({ hasText: 'Odjava nije uspjela' })).toBeVisible();
  await expect(page).toHaveURL(/\/venues$/);
  await context.setOffline(false);
  await page.getByRole('button', { name: 'Odjava' }).click();
  await expect(page).toHaveURL(/\/login$/);
});

test('an owner signs in with a password alone, turns the optional second factor on and off (A-192)', async ({
  page,
}) => {
  await signIn(page, seed.owner);
  await expect(page).toHaveURL(/\/venues$/);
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
  await page.getByRole('link', { name: 'Administracija' }).click();
  await expect(page).toHaveURL(/\/venues\/[0-9a-f-]{36}\/admin$/);
  await expect(page.getByRole('heading', { name: 'Pregled' })).toBeVisible();
  await page.goto('/venues');

  // Signing out ends the session for the server, not only for the page.
  await page.getByRole('button', { name: 'Odjava' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto('/venues');
  await expect(page).toHaveURL(/\/login\?next=/);

  // The next sign-in asks for the second factor; a recovery code works once.
  await signIn(page, seed.owner);
  await expect(page).toHaveURL(/\/login\/mfa/);
  await expectAccessible(page);
  await page.getByRole('button', { name: /kod za oporavak/ }).click();
  await page.getByLabel('Kod za oporavak').fill(recoveryCode);
  await page.getByRole('button', { name: 'Potvrdi' }).click();
  await expect(page).toHaveURL(/\/venues$/);

  await page.getByRole('button', { name: 'Odjava' }).click();
  await signIn(page, seed.owner);
  await page.getByRole('button', { name: /kod za oporavak/ }).click();
  await page.getByLabel('Kod za oporavak').fill(recoveryCode);
  await page.getByRole('button', { name: 'Potvrdi' }).click();
  await expect(alert(page)).toHaveText('Kod nije ispravan. Pokušajte ponovno.');
  await page.getByLabel('Kod za oporavak').fill(secondRecoveryCode);
  await page.getByRole('button', { name: 'Potvrdi' }).click();
  await expect(page).toHaveURL(/\/venues$/);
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
  await page.getByRole('button', { name: 'Odjava' }).click();
  await signIn(page, seed.owner);
  await expect(page).toHaveURL(/\/venues$/);
});
