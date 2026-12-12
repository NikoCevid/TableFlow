import { randomBytes } from 'node:crypto';
import { type Browser, type Page, devices, expect, test } from '@playwright/test';
import { demoVenueId, seed, staffApi, tableWithCode } from './support.ts';

/**
 * A-224: the guest's "just sent" screen says where the order is. While it
 * waits: thanks, the waiter sees it; once the waiter accepts it: accepted,
 * almost there. Heading and line change with the pill, without a reload, by
 * the live socket and (with the socket blocked) by the 15 s poll.
 */

const phone = (browser: Browser, locale: string) =>
  browser.newContext({ ...devices['Pixel 7'], locale });
const unique = (label: string) => `${label}-${randomBytes(3).toString('hex')}`;

async function placeEspresso(page: Page, token: string, add: RegExp, send: RegExp) {
  await page.goto(`/t/${token}`);
  await expect(page).toHaveURL(/\/menu$/);
  await page.getByRole('button', { name: 'Espresso', exact: true }).click();
  await page.getByRole('dialog', { name: 'Espresso' }).getByRole('button', { name: add }).click();
  await page.getByRole('link', { name: /^(Košarica|Basket|Cart)/ }).click();
  await page.getByRole('button', { name: send }).click();
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]+\?placed=1$/);
  return /\/orders\/([0-9a-f-]+)/.exec(page.url())?.[1] ?? '';
}

test.describe('A-224 the order screen follows the status', () => {
  test('Croatian, live: thanks while it waits, "accepted" the moment the waiter takes it', async ({
    browser,
  }) => {
    const venueId = await demoVenueId();
    const { token } = await tableWithCode(venueId, unique('A224'));
    const context = await phone(browser, 'hr-HR');
    const page = await context.newPage();
    const staff = await staffApi(seed.waiter);
    try {
      const id = await placeEspresso(page, token, /^Dodaj ·/, /^Pošalji narudžbu/);
      const title = page.getByTestId('guest-placed-title');
      const intro = page.getByTestId('guest-placed-intro');
      await expect(title).toHaveText('Hvala, narudžba je stigla.');
      await expect(intro).toHaveText('Konobar je vidi odmah i uskoro će je prihvatiti.');
      await expect(page.getByText('Čeka prihvat', { exact: true })).toBeVisible();
      await expect(page.getByText('Uživo · ažurirano upravo')).toBeVisible();

      expect(await staff.transition(venueId, id, 0, 'CONFIRMED')).toBe(200);
      // No reload: heading, line and pill change together.
      await expect(title).toHaveText('Narudžba je prihvaćena.');
      await expect(intro).toHaveText('Još malo i stiže!');
      await expect(page.getByText('Prihvaćeno', { exact: true })).toBeVisible();
      await expect(page).toHaveURL(/\?placed=1$/);
    } finally {
      await staff.api.dispose();
      await context.close();
    }
  });

  test('English, socket blocked: the 15 s poll brings "accepted" too', async ({ browser }) => {
    const venueId = await demoVenueId();
    const { token } = await tableWithCode(venueId, unique('A224'));
    const context = await phone(browser, 'en-US');
    await context.routeWebSocket('**/api/v1/realtime/**', (ws) => {
      void ws.close();
    });
    await context.route('**/api/v1/realtime/**', (route) => route.abort());
    const page = await context.newPage();
    const staff = await staffApi(seed.waiter);
    try {
      // An English phone: the guest reads English with nothing chosen.
      const id = await placeEspresso(page, token, /^Add ·/, /^Send the order/);
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
      const title = page.getByTestId('guest-placed-title');
      const intro = page.getByTestId('guest-placed-intro');
      await expect(title).toHaveText('Thank you, we have your order.');
      await expect(intro).toHaveText('The waiter sees it right away and will accept it shortly.');
      await expect(
        page.getByText(/connection was lost; the status refreshes every 15 s/),
      ).toBeVisible({
        timeout: 20_000,
      });

      expect(await staff.transition(venueId, id, 0, 'CONFIRMED')).toBe(200);
      await expect(title).toHaveText('Your order has been accepted.', { timeout: 30_000 });
      await expect(intro).toHaveText("Almost there, it's on its way!");
      await expect(page).toHaveURL(/\?placed=1$/);
    } finally {
      await staff.api.dispose();
      await context.close();
    }
  });
});
