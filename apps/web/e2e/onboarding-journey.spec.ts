import { type Browser, type Page, devices, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import { enrolMfa, expectAccessible, extraUser, query, rotateCode, signIn } from './support.ts';

/**
 * Phase E5: a new venue from nothing to its first accepted order, every step
 * through the product as its people use it. The platform opens it with the
 * wizard (menu copied), the owner accepts and sets a password and a second
 * factor, the platform lays out and publishes the floor plan with its table,
 * adds a waiter by link, the waiter sets a password and opens the board, a
 * guest scans and orders, the table lights up, the waiter accepts, the guest
 * sees it. All along, the platform sees none of the venue's orders.
 */
test.describe.configure({ mode: 'serial' });

const stamp = String(Date.now()).slice(-6);
const venueName = `Kafić Uvod ${stamp}`;
const ownerEmail = `vlasnik.${stamp}@uvod.test`;
const waiterEmail = `konobar.${stamp}@uvod.test`;

/** Signs a new person in through their invitation link, on their own device. */
async function acceptInvitation(
  browser: Browser,
  url: string,
  name: string,
  password: string,
): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.goto(url);
  await expect(page.getByTestId('invitation-summary')).toContainText(venueName);
  await page.getByLabel('Vaše ime').fill(name);
  await page.getByLabel('Nova lozinka').fill(password);
  await page.getByLabel('Ponovite novu lozinku').fill(password);
  await page.getByRole('button', { name: 'Prihvati pozivnicu' }).click();
  return { page, close: () => context.close() };
}

test('a new venue, from the wizard to its first accepted order', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const admin = await extraUser('platform', `uvod${stamp}`);
  await signIn(page, admin.email);
  await enrolMfa(page);

  /** The platform never sees the venue's orders or events, at any point. */
  let venueId = '';
  const platformSeesNoOrders = async () => {
    if (venueId === '') return;
    for (const path of ['orders', 'events']) {
      const response = await page.request.get(`${API}/venues/${venueId}/${path}`);
      expect(response.status(), path).toBe(404);
    }
  };

  // 1. The wizard: the venue, its owner (a link once), its menu copied.
  await page.goto('/platform/new');
  await page.getByLabel('Naziv lokala').fill(venueName);
  await page.getByLabel('Grad (nije obavezno)').fill('Zadar');
  await page.getByRole('button', { name: 'Dalje' }).click();
  await page.getByLabel('E-mail vlasnika').fill(ownerEmail);
  await page.getByRole('button', { name: 'Dodaj kafić i prikaži link' }).click();
  const ownerPanel = page.getByRole('dialog', { name: `Link za ${ownerEmail}` });
  const ownerLink = await ownerPanel.getByTestId('setup-link-url').inputValue();
  await ownerPanel.getByRole('button', { name: 'Gotovo' }).click();
  await page.getByRole('button', { name: 'Dalje' }).click();
  await page.getByLabel('Kopiraj iz drugog kafića').check();
  await page.getByLabel('Iz kafića').selectOption({ label: 'Kafić Demo · Zagreb' });
  await page.getByRole('button', { name: 'Dalje' }).click();
  await expect(page.getByTestId('wizard-done')).toContainText('Meni je kopiran');
  venueId =
    (await query<{ id: string }>('SELECT id FROM venues WHERE name = $1', [venueName]))[0]?.id ??
    '';
  expect(venueId).not.toBe('');
  await platformSeesNoOrders();

  // 2. The owner accepts on their own device: a password, and in (no second factor, A-192).
  const owner = await acceptInvitation(browser, ownerLink, 'Vlasnica Uvod', 'vlasnicina-lozinka-1');
  try {
    // A-214, 2: an owner of one venue goes straight to its administration.
    await expect(owner.page).toHaveURL(new RegExp(`/venues/${venueId}/admin$`));
    await expect(owner.page.getByRole('heading', { level: 1 })).toContainText(venueName);
  } finally {
    await owner.close();
  }

  // 3. The platform lays out the floor plan with its table, locks and publishes it.
  await page.getByTestId('wizard-done').getByRole('link', { name: 'Otvori radni prostor' }).click();
  const tabs = page.getByRole('navigation', { name: 'Radni prostor' });
  await tabs.getByRole('link', { name: 'Tlocrt' }).click();
  await page.getByRole('button', { name: 'Dodaj prostor' }).click();
  await page.getByLabel('Naziv prostora').fill('Sala');
  await page.getByRole('button', { name: 'Spremi' }).click();
  await expect(page.getByTestId('fp-state')).toHaveText('Otključano');
  await page.locator('[data-kind="table_round"]').click();
  await expect(page.getByText('Dodirnite mjesto na tlocrtu: Okrugli stol')).toBeVisible();
  const canvas = await page.getByTestId('plan-canvas').boundingBox();
  await page.mouse.click(
    (canvas?.x ?? 0) + (canvas?.width ?? 0) / 2,
    (canvas?.y ?? 0) + (canvas?.height ?? 0) / 2,
  );
  const tableDialog = page.getByRole('dialog', { name: 'Novi stol' });
  const tableNumber = (await tableDialog.getByLabel('Broj stola').inputValue()).trim();
  await tableDialog.getByRole('button', { name: 'Dodaj stol' }).click();
  await expect(page.getByTestId('fp-save')).toHaveText('Spremljeno');
  await page.getByRole('button', { name: 'Zaključaj i objavi' }).click();
  await expect(page.getByTestId('fp-state')).toHaveText('Zaključano');
  const [table] = await query<{ id: string; active: boolean }>(
    'SELECT id, active FROM tables WHERE venue_id = $1 AND number = $2 AND deleted_at IS NULL',
    [venueId, tableNumber],
  );
  expect(table?.active).toBe(true);
  await platformSeesNoOrders();

  // 4. The platform adds a waiter by link.
  await tabs.getByRole('link', { name: 'Osoblje i prijave' }).click();
  await page.getByLabel('E-mail osobe').fill(waiterEmail);
  // A-213 B16: roles are ticked; "Konobar" is ticked to begin with.
  await expect(page.getByTestId('invite-roles').getByLabel('Konobar')).toBeChecked();
  await page.getByRole('button', { name: 'Dodaj i prikaži link' }).click();
  const waiterPanel = page.getByRole('dialog', { name: `Link za ${waiterEmail}` });
  const waiterLink = await waiterPanel.getByTestId('setup-link-url').inputValue();
  await waiterPanel.getByRole('button', { name: 'Gotovo' }).click();

  // 5. The waiter sets a password and opens the board: the plan, the table free.
  const waiter = await acceptInvitation(browser, waiterLink, 'Konobar Uvod', 'konobarova-lozinka');
  const board = waiter.page;
  const phone = await browser.newContext({ ...devices['Pixel 7'], baseURL: WEB_ORIGIN });
  try {
    // A-214, 2: a waiter of one venue goes straight to its board.
    await expect(board).toHaveURL(new RegExp(`/venues/${venueId}/orders$`));
    await expect(board.getByTestId('connection')).toHaveAttribute('data-state', 'connected');
    const onPlan = board
      .getByTestId('plan-canvas')
      .locator(`[data-type="table"][data-number="${tableNumber}"]`);
    await expect(onPlan.locator('.tf-fp-table--free')).toHaveCount(1);

    // 6. A guest scans the table's code and orders, on a phone.
    const guest = await phone.newPage();
    await guest.goto(`/t/${await rotateCode(venueId, table?.id ?? '')}`);
    await expect(guest).toHaveURL(/\/menu$/);
    await guest.getByRole('button', { name: 'Dodaj Macchiato', exact: true }).click();
    await guest
      .getByRole('dialog', { name: 'Macchiato' })
      .getByRole('button', { name: /^Dodaj ·/ })
      .click();
    await guest.getByRole('link', { name: /^Košarica · 1 ·/ }).click();
    await guest.getByRole('button', { name: /^Pošalji narudžbu/ }).click();
    const status = guest.getByTestId('guest-order-status');
    await expect(status).toHaveText('Narudžba je poslana');

    // 7. The table lights up on the board; the waiter accepts; the guest sees it.
    await expect(onPlan.locator('.tf-fp-table--new')).toHaveCount(1);
    await onPlan.click();
    const panel = board.getByTestId('board-table-panel');
    await expect(panel).toContainText('Macchiato');
    await panel.getByRole('button', { name: 'Prihvati' }).click();
    await expect(status).toHaveText('Narudžba je prihvaćena');
    await expect(onPlan.locator('.tf-fp-table--accepted')).toHaveCount(1);
    await expectAccessible(board);

    // The order is real, in the new venue; the platform still sees none of it.
    expect(
      Number(
        (
          await query<{ n: string }>(
            `SELECT count(*) AS n FROM orders WHERE venue_id = $1 AND status = 'CONFIRMED'`,
            [venueId],
          )
        )[0]?.n,
      ),
    ).toBe(1);
    await platformSeesNoOrders();
    await page.goto(`/platform/venues/${venueId}`);
    await expect(page.getByTestId('workspace-banner')).toContainText(venueName);
    await expect(page.getByText('Macchiato')).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Narudžbe/ })).toHaveCount(0);
  } finally {
    await phone.close();
    await waiter.close();
  }
});
