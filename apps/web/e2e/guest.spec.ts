import { type Page, expect, test } from '@playwright/test';
import { alert, card, column, expectAccessible, openBoardAsWaiter, seed, sql } from './support.ts';

/** Tables 3..7 are the guest specs' (the board specs use 0..2). */
const tokenOf = (index: number) => {
  const token = seed.tokens[index]?.token;
  if (token === undefined) throw new Error('no such seeded table');
  return token;
};

async function scan(page: Page, index: number) {
  await page.goto(`/t/${tokenOf(index)}`);
  await expect(page).toHaveURL(/\/menu$/);
}

async function addToCart(page: Page, product: string, choice?: string, quantity = 1) {
  await page.getByRole('button', { name: `Odaberi: ${product}` }).click();
  const dialog = page.getByRole('dialog', { name: product });
  await expect(dialog).toBeVisible();
  if (choice !== undefined) await dialog.getByLabel(new RegExp(`^${choice}`)).check();
  for (let n = 1; n < quantity; n += 1) {
    await dialog.getByRole('button', { name: 'Povećaj količinu' }).click();
  }
  await dialog.getByRole('button', { name: /^Dodaj u košaricu/ }).click();
  await expect(dialog).toBeHidden();
}

const orderButton = (page: Page) => page.getByRole('button', { name: /^Pošalji narudžbu/ });

test.describe('guest', () => {
  test('scan, choose, order; the waiter accepts and the guest sees it live', async ({
    page,
    browser,
  }) => {
    const seen: string[] = [];
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) seen.push(frame.url());
    });
    // Where the address bar stood when the token went to the server.
    const urlsAtSessionStart: string[] = [];
    await page.route('**/api/v1/guest/sessions', async (route) => {
      urlsAtSessionStart.push(page.url());
      await route.fallback();
    });
    await scan(page, 3);
    expect(urlsAtSessionStart.length).toBeGreaterThan(0);
    for (const url of urlsAtSessionStart) expect(url).not.toContain(tokenOf(3));
    // The token never stayed in the address bar after the landing page took it.
    expect(page.url()).not.toContain(tokenOf(3));
    expect(await page.evaluate(() => window.location.href)).not.toContain(tokenOf(3));
    await expect(page.getByText('Stol 4')).toBeVisible();
    await expect(page.getByText(/Plaćate konobaru.*nije račun/)).toBeVisible();
    await expectAccessible(page);

    await addToCart(page, 'Cappuccino', 'Zobeno mlijeko', 2);
    await expect(page.getByRole('link', { name: 'Košarica (2)' })).toBeVisible();
    await page.getByRole('link', { name: 'Košarica (2)' }).click();
    await expect(page.getByTestId('cart-line')).toContainText('Zobeno mlijeko');
    await expect(page.getByTestId('cart-total')).toHaveText('5,80 €');
    await page.getByLabel('Napomena za konobara (nije obavezno)').fill('Bez šećera');
    await expectAccessible(page);
    await orderButton(page).click();

    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]+\?placed=1$/);
    const status = page.getByTestId('guest-order-status');
    await expect(status).toHaveText('Poslana, čeka potvrdu');
    await expect(page.getByText('Bez šećera')).toBeVisible();
    await expectAccessible(page);
    const number = Number(
      ((await page.getByRole('heading', { level: 1 }).textContent()) ?? '').replace(/\D/g, ''),
    );

    // The waiter, on a tablet, accepts it.
    const staffContext = await browser.newContext();
    const staff = await staffContext.newPage();
    try {
      await openBoardAsWaiter(staff);
      const order = card(staff, number);
      await expect(column(staff, 'PENDING').locator(order)).toContainText('Bez šećera');
      await order.getByRole('button', { name: 'Prihvati' }).click();
      // No reload on the guest's phone.
      await expect(status).toHaveText('Prihvaćena');
      await order.getByRole('button', { name: 'U pripremu' }).click();
      await expect(status).toHaveText('U pripremi');
    } finally {
      await staffContext.close();
    }
    // The basket is empty again, the order is in the guest's list.
    await page.getByRole('link', { name: 'Moje narudžbe', exact: true }).click();
    await expect(page.getByTestId('guest-order')).toHaveCount(1);
    await expect(page.getByRole('link', { name: 'Košarica', exact: true })).toBeVisible();
    // No URL the browser was on carried the token, except the scanned one itself.
    expect(new Set(seen.filter((url) => url.includes(tokenOf(3))))).toEqual(
      new Set([`${new URL(page.url()).origin}/t/${tokenOf(3)}`]),
    );
  });

  test('a double tap sends one order', async ({ page }) => {
    await scan(page, 4);
    await addToCart(page, 'Espresso');
    await page.getByRole('link', { name: /^Košarica/ }).click();
    await orderButton(page).dblclick();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]+\?placed=1$/);
    await page.getByRole('link', { name: 'Moje narudžbe', exact: true }).click();
    await expect(page.getByTestId('guest-order')).toHaveCount(1);
  });

  test('two guests at table 7 each see only their own orders', async ({ page, browser }) => {
    await scan(page, 6);
    await addToCart(page, 'Espresso');
    await page.getByRole('link', { name: /^Košarica/ }).click();
    await orderButton(page).click();
    await expect(page).toHaveURL(/placed=1/);

    const otherContext = await browser.newContext();
    const other = await otherContext.newPage();
    try {
      await scan(other, 6);
      await expect(other.getByText('Stol 7')).toBeVisible();
      await other.getByRole('link', { name: 'Moje narudžbe', exact: true }).click();
      await expect(other.getByText('Još niste naručili.')).toBeVisible();
      await other.getByRole('link', { name: 'Meni', exact: true }).click();
      await addToCart(other, 'Limunada');
      await other.getByRole('link', { name: /^Košarica/ }).click();
      await orderButton(other).click();
      await expect(other).toHaveURL(/placed=1/);
      await other.getByRole('link', { name: 'Moje narudžbe', exact: true }).click();
      await expect(other.getByTestId('guest-order')).toHaveCount(1);
    } finally {
      await otherContext.close();
    }
    await page.getByRole('link', { name: 'Moje narudžbe', exact: true }).click();
    await expect(page.getByTestId('guest-order')).toHaveCount(1);
  });

  test('a price that changes during checkout is shown and must be agreed to again', async ({
    page,
  }) => {
    await scan(page, 6);
    await addToCart(page, 'Limunada');
    await page.getByRole('link', { name: /^Košarica/ }).click();
    await expect(page.getByTestId('cart-total')).toHaveText('3,50 €');
    await sql(
      `UPDATE products SET price_gross = 390, version = version + 1 WHERE name_i18n->>'hr' = 'Limunada'`,
    );
    try {
      await orderButton(page).click();
      await expect(alert(page).filter({ hasText: 'Cijene su se promijenile' })).toContainText(
        '3,90 €',
      );
      // Nothing was ordered yet.
      await page.getByRole('button', { name: /^Slažem se, pošalji/ }).click();
      await expect(page).toHaveURL(/placed=1/);
      await expect(page.getByText('3,90 €').first()).toBeVisible();
    } finally {
      await sql(
        `UPDATE products SET price_gross = 350, version = version + 1 WHERE name_i18n->>'hr' = 'Limunada'`,
      );
    }
  });

  test('a product that sells out during checkout is marked and cannot be sent', async ({
    page,
  }) => {
    await scan(page, 7);
    await addToCart(page, 'Sok od jabuke');
    await page.getByRole('link', { name: /^Košarica/ }).click();
    await sql(
      `UPDATE products SET available = false, version = version + 1 WHERE name_i18n->>'hr' = 'Sok od jabuke'`,
    );
    try {
      await orderButton(page).click();
      await expect(alert(page)).toContainText('više nisu dostupni');
      await expect(page.getByTestId('cart-line')).toContainText('Više nije dostupno');
      await expect(orderButton(page)).toBeDisabled();
      await page.getByRole('button', { name: 'Ukloni Sok od jabuke' }).click();
      await expect(page.getByText('Košarica je prazna.')).toBeVisible();
    } finally {
      await sql(
        `UPDATE products SET available = true, version = version + 1 WHERE name_i18n->>'hr' = 'Sok od jabuke'`,
      );
    }
  });

  test('an unknown or replaced code is refused; an ended session asks to scan again', async ({
    page,
  }) => {
    const fake = 'A'.repeat(43);
    await page.goto(`/t/${fake}`);
    await expect(alert(page)).toContainText('Ovaj QR kod ne vrijedi');
    expect(page.url()).not.toContain(fake);
    await expectAccessible(page);

    await scan(page, 3);
    // The waiter's manager replaces the table's code: the session ends with it.
    await sql(
      `UPDATE qr_codes SET status = 'REVOKED' WHERE status = 'ACTIVE'
          AND table_id = (SELECT id FROM tables WHERE number = '4' AND deleted_at IS NULL)`,
    );
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Skenirajte QR kod na stolu' })).toBeVisible();
    await expect(page.getByText(/sesija je istekla/i)).toBeVisible();
    await page.goto(`/t/${tokenOf(3)}`);
    await expect(alert(page)).toContainText('Ovaj QR kod ne vrijedi');
  });

  test('rescanning the own table just continues; another table is asked about first', async ({
    page,
  }) => {
    await scan(page, 4);
    await expect(page.getByText('Stol 5')).toBeVisible();
    await page.goto(`/t/${tokenOf(4)}`);
    await expect(page).toHaveURL(/\/menu$/);
    await expect(page.getByText('Stol 5')).toBeVisible();

    await page.goto(`/t/${tokenOf(5)}`);
    await expect(page.getByRole('heading', { name: 'Prebaciti na drugi stol?' })).toBeVisible();
    await expect(page.getByText(/za stolom 5, a skenirali ste kod stola 6/)).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Ostani za stolom 5' }).click();
    await expect(page).toHaveURL(/\/menu$/);
    await expect(page.getByText('Stol 5')).toBeVisible();

    await page.goto(`/t/${tokenOf(5)}`);
    await page.getByRole('button', { name: 'Prebaci me za stol 6' }).click();
    await expect(page).toHaveURL(/\/menu$/);
    await expect(page.getByText('Stol 6')).toBeVisible();
  });

  test('a lost answer: the order is resolved first, never sent twice, never shown as new', async ({
    page,
  }) => {
    await scan(page, 6);
    await addToCart(page, 'Espresso');
    await page.getByRole('link', { name: /^Košarica/ }).click();
    // The order reaches the server, the answer never reaches the phone.
    await page.route('**/api/v1/guest/orders', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fetch();
      await route.abort('connectionreset');
    });
    await orderButton(page).click();
    await expect(alert(page).filter({ hasText: 'možda nije stigla' })).toBeVisible();
    // The basket cannot be changed while the outcome is unknown.
    await expect(page.getByRole('button', { name: 'Ukloni Espresso' })).toBeDisabled();
    await expectAccessible(page);
    await page.unroute('**/api/v1/guest/orders');

    await page.getByRole('button', { name: 'Provjeri i pošalji ponovno' }).click();
    await expect(page).toHaveURL(/\?already=1$/);
    await expect(page.getByText('već bila primljena')).toBeVisible();
    await page.getByRole('link', { name: 'Moje narudžbe', exact: true }).click();
    await expect(page.getByTestId('guest-order')).toHaveCount(1);
  });

  test('a lost answer, then the basket changed: the earlier order is reported, the basket kept', async ({
    page,
  }) => {
    await scan(page, 7);
    await addToCart(page, 'Espresso');
    await page.getByRole('link', { name: /^Košarica/ }).click();
    await page.route('**/api/v1/guest/orders', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fetch();
      await route.abort('connectionreset');
    });
    await orderButton(page).click();
    await expect(alert(page).filter({ hasText: 'možda nije stigla' })).toBeVisible();
    await page.unroute('**/api/v1/guest/orders');
    // The guest goes on and adds something from the menu.
    await page.getByRole('link', { name: 'Meni', exact: true }).click();
    await addToCart(page, 'Limunada');
    await page.getByRole('link', { name: /^Košarica/ }).click();
    // Arriving, the cart resolves the pending order first.
    await expect(alert(page).filter({ hasText: 'prethodna narudžba' })).toBeVisible();
    await expect(page.getByTestId('cart-line')).toHaveCount(2);
    await page.getByRole('link', { name: 'Moje narudžbe', exact: true }).click();
    await expect(page.getByTestId('guest-order')).toHaveCount(1);
  });

  test('another tab moved this browser to another table: the first tab notices before sending', async ({
    page,
    context,
  }) => {
    await scan(page, 4);
    await addToCart(page, 'Espresso');
    await page.getByRole('link', { name: /^Košarica/ }).click();
    const other = await context.newPage();
    await other.goto(`/t/${tokenOf(5)}`);
    await other.getByRole('button', { name: /^Prebaci me za stol/ }).click();
    await expect(other).toHaveURL(/\/menu$/);
    await page.bringToFront();
    await orderButton(page)
      .click({ timeout: 2000 })
      .catch(() => undefined);
    await expect(page.getByText('Stol 6').first()).toBeVisible();
    await page.getByRole('link', { name: 'Moje narudžbe', exact: true }).click();
    await expect(page.getByText('Još niste naručili.')).toBeVisible();
  });
});
