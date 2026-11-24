import { mkdirSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import { WEB_ORIGIN } from './env.ts';
import {
  alert,
  card,
  column,
  demoVenueId,
  expectAccessible,
  openBoardAsWaiter,
  query,
  seed,
  signIn,
  sql,
  tableWithCode,
} from './support.ts';

const SCREENS = new URL('../../../docs/design/screens/', import.meta.url);
const shot = (name: string) => {
  mkdirSync(SCREENS, { recursive: true });
  return new URL(name, SCREENS).pathname.replace(/^\/([A-Za-z]:)/, '$1');
};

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
  await page.getByRole('button', { name: `Dodaj ${product}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: product });
  await expect(dialog).toBeVisible();
  if (choice !== undefined) await dialog.getByLabel(new RegExp(`^${choice}`)).check();
  for (let n = 1; n < quantity; n += 1) {
    await dialog.getByRole('button', { name: 'Povećaj količinu' }).click();
  }
  await dialog.getByRole('button', { name: /^Dodaj ·/ }).click();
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
    await expect(page.getByRole('link', { name: /^Košarica · 2 ·/ })).toBeVisible();
    await page.getByRole('link', { name: /^Košarica · 2 ·/ }).click();
    await expect(page.getByTestId('cart-line')).toContainText('Zobeno mlijeko');
    await expect(page.getByTestId('cart-total')).toHaveText('5,80 €');
    await page.getByLabel('Napomena za osoblje (nije obavezno)').fill('Bez šećera');
    await expectAccessible(page);
    await orderButton(page).click();

    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]+\?placed=1$/);
    const status = page.getByTestId('guest-order-status');
    await expect(status).toHaveText('Narudžba je poslana');
    await expect(page.getByText('Bez šećera')).toBeVisible();
    await expectAccessible(page);
    const number = Number(
      ((await page.getByTestId('guest-order-number').textContent()) ?? '').replace(/\D/g, ''),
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
      await expect(status).toHaveText('Narudžba je prihvaćena');
    } finally {
      await staffContext.close();
    }
    // The basket is empty again, the order is in the guest's list.
    await page.getByRole('link', { name: 'Moje narudžbe', exact: true }).click();
    await expect(page.getByTestId('guest-order')).toHaveCount(1);
    await page.getByRole('link', { name: 'Meni', exact: true }).click();
    await expect(page.getByTestId('product').first()).toBeVisible();
    await expect(page.getByRole('link', { name: /^Košarica/ })).toHaveCount(0);
    // No URL the browser was on carried the token, except the scanned one itself.
    expect(new Set(seen.filter((url) => url.includes(tokenOf(3))))).toEqual(
      new Set([`${new URL(page.url()).origin}/t/${tokenOf(3)}`]),
    );
  });

  test("a rejection: the guest reads the reason the waiter chose, never the waiter's own note", async ({
    page,
    browser,
  }) => {
    await scan(page, 3);
    await addToCart(page, 'Cappuccino', 'Zobeno mlijeko');
    await page.getByRole('link', { name: /^Košarica · 1 ·/ }).click();
    await orderButton(page).click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]+\?placed=1$/);
    const number = Number(
      ((await page.getByTestId('guest-order-number').textContent()) ?? '').replace(/\D/g, ''),
    );
    const note = 'Interno: zobeno mlijeko je isteklo';

    const staffContext = await browser.newContext();
    const staff = await staffContext.newPage();
    try {
      await openBoardAsWaiter(staff);
      await card(staff, number).getByRole('button', { name: 'Odbij' }).click();
      const dialog = staff.getByRole('dialog', { name: `Odbiti narudžbu #${String(number)}?` });
      await expect(dialog.getByRole('group', { name: 'Što će gost pročitati' })).toBeVisible();
      await expectAccessible(staff);
      await dialog.getByLabel('Artikl je upravo rasprodan.').check();
      await dialog.getByLabel('Interna napomena (gost je ne vidi)').fill(note);
      await dialog.getByRole('button', { name: 'Da, odbij' }).click();
      await expect(dialog).toBeHidden();
      await expect(card(staff, number).getByTestId('order-cancel-code')).toContainText(
        'Artikl je upravo rasprodan.',
      );
      await expect(card(staff, number)).toContainText(note);
    } finally {
      await staffContext.close();
    }
    // Live, without a reload.
    await expect(page.getByTestId('guest-order-status')).toHaveText(/otkazana/i);
    await expect(page.getByTestId('guest-cancel-reason')).toHaveText('Artikl je upravo rasprodan.');
    await expect(page.locator('body')).not.toContainText(note);
    await expectAccessible(page);
  });

  test('a note per line (A-201): written with the allergy hint, read by the waiter, removed on request', async ({
    page,
    browser,
  }) => {
    // A guest, the board and the administration in one story.
    test.setTimeout(120_000);
    const marker = `bez orašastih ${String(Date.now())}`;
    await scan(page, 5);
    await addToCart(page, 'Cappuccino', 'Zobeno mlijeko');
    await addToCart(page, 'Espresso');
    await page.getByRole('link', { name: /^Košarica · 2 ·/ }).click();
    const lines = page.getByTestId('cart-line');
    await expect(lines).toHaveCount(2);
    // Each line has its own note, behind a button; the hint invites a word with the waiter.
    await lines.first().getByRole('button', { name: 'Dodaj napomenu za Cappuccino' }).click();
    const lineNote = page.getByLabel('Napomena za Cappuccino');
    await lineNote.fill(`Alergija: ${marker}`);
    await expect(lines.first()).toContainText('Za alergije se slobodno obratite i konobaru.');
    await expect(page.getByText('Za alergije se slobodno obratite i konobaru.')).toHaveCount(2);
    await expectAccessible(page);
    await page.screenshot({ path: shot('23-cart-line-note.png'), fullPage: true });
    await orderButton(page).click();

    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]+\?placed=1$/);
    await expect(page.getByTestId('line-note')).toHaveText(
      `Napomena uz stavku: Alergija: ${marker}`,
    );
    const number = Number(
      ((await page.getByTestId('guest-order-number').textContent()) ?? '').replace(/\D/g, ''),
    );
    const orderId = new URL(page.url()).pathname.split('/').at(-1) ?? '';

    const staffContext = await browser.newContext();
    const staff = await staffContext.newPage();
    try {
      // The waiter reads it on the board, on the line it belongs to.
      await openBoardAsWaiter(staff);
      const order = card(staff, number);
      await expect(order.getByTestId('line-note')).toContainText(`Alergija: ${marker}`);
      await expectAccessible(staff);
      await order.screenshot({ path: shot('24-board-line-note.png') });
    } finally {
      await staffContext.close();
    }

    // The guest asks for it to be removed; the manager does it, after a confirmation.
    // The administration is a desk tool: a desk-sized window.
    const managerContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const manager = await managerContext.newPage();
    try {
      await signIn(manager, seed.manager);
      await expect(manager).toHaveURL(/\/venues$/);
      await manager.getByRole('link', { name: 'Administracija' }).click();
      await manager
        .getByRole('navigation', { name: 'Administracija lokala' })
        .getByRole('link', { name: 'Narudžbe' })
        .click();
      const row = manager.locator(`[data-testid="admin-order-row"][data-order-id="${orderId}"]`);
      await row.getByRole('button', { name: 'Detalji' }).click();
      const detail = manager.getByTestId('admin-order-detail');
      await expect(detail.getByTestId('line-note')).toContainText(marker);
      await manager.getByTestId('redact-notes').click();
      const confirm = manager.getByRole('dialog', {
        name: `Obrisati napomene narudžbe #${String(number)}?`,
      });
      await expect(confirm).toContainText('To se ne može poništiti.');
      await expectAccessible(manager);
      await manager.screenshot({ path: shot('25-admin-notes-redact.png') });
      await confirm.getByTestId('redact-notes-confirm').click();
      await expect(detail.getByTestId('notes-redacted')).toHaveText(
        'Napomena uklonjena (na zahtjev)',
      );
      await expect(detail).not.toContainText(marker);
      await expect(manager.getByTestId('redact-notes')).toHaveCount(0);
      // Settled, so the table's cap of open orders stays free for the next spec.
      await manager.getByRole('dialog').getByRole('button', { name: 'Odbij' }).click();
      await manager
        .getByRole('dialog')
        .getByLabel('Narudžba je poslana dvaput, jednu smo otkazali.')
        .check();
      await manager.getByRole('dialog').getByRole('button', { name: 'Da, odbij' }).click();
      await expect(detail).toContainText('Otkazana');
    } finally {
      await managerContext.close();
    }

    // The guest's page reads the order again: no note. Nothing in the database either.
    await page.reload();
    await expect(page.getByTestId('guest-order-status')).toHaveText(/otkazana/i);
    await expect(page.locator('body')).not.toContainText(marker);
    const [where] = await query<{ n: string }>(
      `SELECT (SELECT count(*) FROM order_item_notes WHERE note LIKE '%' || $1 || '%')
             + (SELECT count(*) FROM idempotency_keys WHERE response_body::text LIKE '%' || $1 || '%') AS n`,
      [marker],
    );
    expect(Number(where?.n)).toBe(0);
  });

  test('the waiter marks a product sold out and back: the guest sees it live and can order only then', async ({
    page,
    browser,
  }) => {
    const juice = 'Sok od jabuke';
    const product = page.getByTestId('product').filter({ hasText: juice });
    await scan(page, 5);
    await addToCart(page, juice);

    const staffContext = await browser.newContext();
    const staff = await staffContext.newPage();
    try {
      await openBoardAsWaiter(staff);
      await staff.getByRole('button', { name: 'Ponuda' }).click();
      const panel = staff.getByRole('dialog', { name: 'Ponuda' });
      await expect(panel).toBeVisible();
      await expectAccessible(staff);
      await panel.getByLabel('Traži po nazivu').fill('sok od jab');
      const toggle = panel.getByRole('switch', { name: juice });
      await expect(panel.getByTestId('offer-product')).toHaveCount(1);
      await expect(toggle).toHaveAttribute('aria-checked', 'true');
      await expect(toggle).toHaveText('Dostupno');
      const box = await toggle.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);

      // One tap, no confirmation.
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-checked', 'false');
      await expect(toggle).toHaveText('Rasprodano');
      await expect(panel.getByText(`${juice}: rasprodano`)).toBeVisible();
      await expectAccessible(staff);

      // No reload on the guest's phone.
      await expect(product).toContainText('Rasprodano');
      await expect(
        product.getByRole('button', { name: `Dodaj ${juice}`, exact: true }),
      ).toBeDisabled();
      await page.getByRole('link', { name: /^Košarica/ }).click();
      await expect(page.getByTestId('cart-line')).toContainText('Više nije dostupno');
      await expect(orderButton(page)).toBeDisabled();

      // Undo brings it back, for the waiter and for the guest.
      await panel.getByRole('button', { name: 'Poništi' }).click();
      await expect(toggle).toHaveAttribute('aria-checked', 'true');
      await expect(page.getByTestId('cart-line')).not.toContainText('Više nije dostupno');
      await expect(orderButton(page)).toBeEnabled();
      await panel.getByRole('button', { name: 'Zatvori' }).click();

      await orderButton(page).click();
      await expect(page).toHaveURL(/\/orders\/[0-9a-f-]+\?placed=1$/);
      const number = Number(
        ((await page.getByTestId('guest-order-number').textContent()) ?? '').replace(/\D/g, ''),
      );

      // Seen while taking the order: tap the line. The order itself stays as it is.
      const order = card(staff, number);
      await order.getByRole('button', { name: new RegExp(juice) }).click();
      await order.getByRole('button', { name: 'Označi kao rasprodano' }).click();
      await expect(staff.getByText(`${juice}: rasprodano`)).toBeVisible();
      await expect(column(staff, 'PENDING').locator(order)).toContainText(juice);
      await page.getByRole('link', { name: 'Meni', exact: true }).click();
      await expect(product).toContainText('Rasprodano');
      await staff.getByRole('button', { name: 'Poništi' }).click();
      await expect(
        product.getByRole('button', { name: `Dodaj ${juice}`, exact: true }),
      ).toBeEnabled();
    } finally {
      await staffContext.close();
      await sql(
        `UPDATE products SET available = true, version = version + 1 WHERE name_i18n->>'hr' = '${juice}'`,
      );
    }
  });

  test('moving between menu, basket and orders keeps one realtime connection', async ({ page }) => {
    const sockets: string[] = [];
    page.on('websocket', (socket) => {
      if (socket.url().includes('/api/v1/realtime')) sockets.push(socket.url());
    });
    await scan(page, 4);
    await expect.poll(() => sockets.length).toBe(1);
    // Something in the basket, so the basket bar is there to take.
    await addToCart(page, 'Espresso');
    for (const [link, url] of [
      [/^Košarica/, /\/cart$/],
      [/^Moje narudžbe$/, /\/orders$/],
      [/^Meni$/, /\/menu$/],
      [/^Košarica/, /\/cart$/],
      [/^Meni$/, /\/menu$/],
    ] as const) {
      await page.getByRole('link', { name: link }).click();
      await expect(page).toHaveURL(url);
    }
    await expect(page.getByTestId('product').first()).toBeVisible();
    // Long enough for a socket a page opened to have shown up.
    await page.waitForTimeout(1000);
    expect(sockets).toHaveLength(1);
  });

  test('a busy server: the guest does not see it, and the same key makes one order', async ({
    page,
  }) => {
    const busy = {
      status: 409,
      contentType: 'application/json',
      headers: {
        'Access-Control-Allow-Origin': WEB_ORIGIN,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Expose-Headers': 'retry-after',
        'Retry-After': '1',
      },
      body: JSON.stringify({
        error: {
          code: 'CONFLICT',
          message: 'busy',
          details: { reason: 'busy_try_again' },
          request_id: 'e2e',
        },
      }),
    };

    // The scan: turned away twice, and the guest just lands on the menu.
    let scans = 0;
    await page.route('**/api/v1/guest/sessions', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      scans += 1;
      if (scans <= 2) return route.fulfill(busy);
      return route.fallback();
    });
    await scan(page, 5);
    expect(scans).toBe(3);
    await expect(alert(page)).toHaveCount(0);

    await addToCart(page, 'Espresso');
    await page.getByRole('link', { name: /^Košarica/ }).click();

    // The order: the same, and with one key.
    const keys: (string | undefined)[] = [];
    const sent = () =>
      query<{ n: string }>(
        `SELECT count(*) AS n FROM order_status_history WHERE to_status = 'PENDING'`,
      ).then((rows) => Number(rows[0]?.n));
    const before = await sent();
    await page.route('**/api/v1/guest/orders', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      keys.push(route.request().headers()['idempotency-key']);
      if (keys.length <= 2) return route.fulfill(busy);
      return route.fallback();
    });
    await orderButton(page).click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]+\?placed=1$/);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(await sent()).toBe(before + 1);
    await page.unroute('**/api/v1/guest/orders');

    // When it lasts, the guest is told, and nothing was sent.
    await page.getByRole('link', { name: 'Meni', exact: true }).click();
    await addToCart(page, 'Espresso');
    await page.getByRole('link', { name: /^Košarica/ }).click();
    let attempts = 0;
    await page.route('**/api/v1/guest/orders', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      attempts += 1;
      return route.fulfill(busy);
    });
    await orderButton(page).click();
    await expect(alert(page).filter({ hasText: 'trenutno zauzet' })).toBeVisible({
      timeout: 10_000,
    });
    expect(attempts).toBe(3);
    expect(await sent()).toBe(before + 1);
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
    await expect(orderButton(page)).toBeEnabled();
    // What is tested is the server's refusal: the live menu, which would usually
    // tell the phone first, is held back (the test "marks a product sold out" shows it).
    await page.route('**/api/v1/guest/menu', (route) => route.abort());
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
    // The session is in place (not only the URL) before it is ended.
    await expect(page.getByText('Stol 4')).toBeVisible();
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

test.describe('guest search (A-191)', () => {
  test('searches the loaded menu in the browser: no diacritics needed, a count, a kind word when nothing matches', async ({
    page,
  }) => {
    const { token } = await tableWithCode(await demoVenueId(), `S${String(Date.now()).slice(-5)}`);
    const searched: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('search') || request.url().includes('q='))
        searched.push(request.url());
    });
    await page.goto(`/t/${token}`);
    await expect(page).toHaveURL(/\/menu$/);
    const search = page.getByRole('searchbox', { name: 'Pretraži meni' });

    await search.fill('cijedena');
    await expect(page.getByTestId('search-count')).toHaveText('1 rezultat za „cijedena”');
    await expect(page.getByTestId('product')).toHaveCount(1);
    await expect(page.getByTestId('product')).toContainText('Cijeđena naranča');
    await expectAccessible(page);

    await search.fill('KAVA');
    await expect(page.getByTestId('product').filter({ hasText: 'Bijela kava' })).toHaveCount(1);

    await search.fill('pizza');
    await expect(page.getByText('Nismo pronašli ništa za „pizza”.')).toBeVisible();
    await expect(page.getByTestId('product')).toHaveCount(0);
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Očisti pretragu' }).first().click();
    await expect(search).toHaveValue('');
    await expect(page.getByRole('navigation', { name: 'Kategorije' })).toBeVisible();
    expect(searched).toEqual([]);
  });
});
