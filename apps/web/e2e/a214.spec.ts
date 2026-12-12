import { mkdirSync } from 'node:fs';
import {
  type Browser,
  type BrowserContext,
  type Page,
  devices,
  expect,
  test,
  webkit,
} from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  Guest,
  acceptedOf,
  demoVenueId,
  enrolMfa,
  expectAccessible,
  extraUser,
  extraWaiter,
  openBoardAsWaiter,
  orderStatus,
  pressFinished,
  query,
  seed,
  signIn,
  sql,
  staffApi,
  tableWithCode,
} from './support.ts';

/**
 * A-214, the third test on a tablet and a phone. 1: "Dodaj" at the bottom of
 * the product sheet on an iPhone (WebKit) and Android (Chromium): the sheet
 * holds still when the browser's bar comes and goes, one tap adds, the toast
 * sits above the basket bar. 2: where a member lands, by venues and roles.
 * 3: "Dovršeno" without a question, with "Poništi" for 5 s. 4: the owner
 * sees orders live. 5: a guest sees a new price without reloading. 6: the
 * platform's catalogue. 7: the platform's top bar with "Odjava". 8: the
 * platform administrator's session cookie ends with the browser.
 * Screenshots go to docs/design/screens/a214/<A214_SHOTS or "run">/ (kept
 * out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL(
  `../../../docs/design/screens/a214/${process.env.A214_SHOTS ?? 'run'}/`,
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
test.beforeAll(async () => {
  venueId = await demoVenueId();
});

/** Accepts what this spec left waiting, so no later run sees it waiting. */
async function settleAll(ids: readonly string[]): Promise<void> {
  const waiter = await staffApi(seed.waiter);
  try {
    for (const id of ids) await waiter.settle(venueId, id);
  } finally {
    await waiter.api.dispose();
  }
}

// -----------------------------------------------------------------------------
// 1. The product sheet on a phone
// -----------------------------------------------------------------------------

/**
 * The sheet of the first product, opened at a table of its own, and how it
 * lies: its top, the gap under "Dodaj", whether its height follows `svh`.
 */
async function openSheet(page: Page, token: string) {
  await page.goto(`/t/${token}`);
  await page.waitForURL(/\/menu/);
  const products = page.locator('[data-testid="product"]');
  await expect(products.first()).toBeVisible();
  await products.first().locator('.product-card__name').tap();
  const add = page.locator('.product-sheet__add');
  await expect(add).toBeVisible();
  // The sheet's opening animation has ended.
  await page.waitForTimeout(400);
  return add;
}

async function sheetGeometry(page: Page) {
  return page.evaluate(() => {
    const sheet = document.querySelector('.tf-dialog--sheet');
    const add = document.querySelector('.product-sheet__add');
    if (sheet === null || add === null) throw new Error('no sheet');
    const box = sheet.getBoundingClientRect();
    const button = add.getBoundingClientRect();
    return {
      top: box.top,
      height: box.height,
      gapUnderAdd: window.innerHeight - button.bottom,
      viewport: window.innerHeight,
      svh: CSS.supports('height', '100svh'),
    };
  });
}

/**
 * On one phone: the sheet fills the small viewport from the top; "Dodaj"
 * keeps at least 24 px from the bottom edge (the toolbar's tap zone); when
 * the browser's bar shows (the viewport shrinks by its height) the sheet does
 * not move and "Dodaj" stays clear of the edge; one tap adds; the toast sits
 * above the basket bar.
 */
async function phoneSheet(context: BrowserContext, label: string): Promise<void> {
  const page = await context.newPage();
  const { token } = await tableWithCode(venueId, `P${label}${stamp}`.slice(0, 10));
  const add = await openSheet(page, token);
  const before = await sheetGeometry(page);
  expect(before.svh).toBe(true);
  expect(before.top).toBe(0);
  expect(Math.abs(before.height - before.viewport)).toBeLessThanOrEqual(1);
  expect(before.gapUnderAdd).toBeGreaterThanOrEqual(24);
  await settle(page);
  await page.screenshot({ path: shot(`1-${label}-sheet`) });

  // The browser's bar comes in: the visible area loses its height.
  const size = page.viewportSize();
  if (size === null) throw new Error('no viewport');
  await page.setViewportSize({ width: size.width, height: size.height - 80 });
  await page.waitForTimeout(200);
  const shown = await sheetGeometry(page);
  expect(shown.top).toBe(0);
  expect(shown.gapUnderAdd).toBeGreaterThanOrEqual(24);
  await page.setViewportSize(size);
  await page.waitForTimeout(200);
  expect((await sheetGeometry(page)).top).toBe(0);

  // One tap adds; the page stays where it was.
  await add.tap();
  await expect(add).toBeHidden();
  await expect(page).toHaveURL(/\/menu$/);
  const basket = page.locator('.guest-basket-bar__link');
  await expect(basket).toHaveAttribute('aria-label', /· 1 ·/);
  const toast = page.locator('.guest-toast .tf-toast');
  await expect(toast).toContainText('Dodano: ');
  const toastBox = await toast.boundingBox();
  const barBox = await page.locator('.guest-basket-bar').boundingBox();
  if (toastBox === null || barBox === null) throw new Error('no toast or basket bar');
  expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(barBox.y);
  await page.screenshot({ path: shot(`1-${label}-added`) });
}

test('1a. iPhone (WebKit): the sheet holds still, one tap on "Dodaj" adds', async () => {
  const browser = await webkit.launch();
  try {
    const context = await browser.newContext({ ...devices['iPhone 15'], locale: 'hr-HR' });
    await phoneSheet(context, 'iphone');
    await context.close();
  } finally {
    await browser.close();
  }
});

test('1b. Android (Chromium): the same, the A-213 fix kept', async ({ browser }) => {
  const context = await browser.newContext({ ...devices['Pixel 7'] });
  try {
    await phoneSheet(context, 'android');
  } finally {
    await context.close();
  }
});

// -----------------------------------------------------------------------------
// 2. Where a member lands
// -----------------------------------------------------------------------------

async function freshPage(browser: Browser): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  return { page: await context.newPage(), close: () => context.close() };
}

test('2a. an owner of one venue goes straight to its administration, from every door', async ({
  page,
}) => {
  const owner = await extraUser('owner', `o1${stamp}`, venueId);
  await signIn(page, owner.email);
  const admin = new RegExp(`/venues/${venueId}/admin$`);
  await expect(page).toHaveURL(admin);
  await expect(page.getByRole('heading', { name: 'Pregled' })).toBeVisible();
  // No "Lokali" for one venue, and no board for an owner who does not wait tables.
  await expect(page.getByRole('link', { name: 'Lokali', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Ploča za konobare' })).toHaveCount(0);
  await settle(page);
  await page.screenshot({ path: shot('2-owner-one-venue') });
  for (const door of ['/venues', '/login']) {
    await page.goto(door);
    await expect(page).toHaveURL(admin);
  }
});

test('2b. an owner of two venues gets the list; "Otvori narudžbe" only where they wait tables', async ({
  page,
}) => {
  const owner = await extraUser('owner', `o2${stamp}`, venueId);
  const second = await query<{ id: string }>(
    `INSERT INTO venues (id, name) VALUES (tf_uuidv7(), $1) RETURNING id`,
    [`Kafić Drugi ${stamp}`],
  );
  const secondId = second[0]?.id ?? '';
  await sql(
    `INSERT INTO venue_members (id, venue_id, user_id, roles) VALUES (tf_uuidv7(), $1, $2, '{OWNER}')`,
    [secondId, owner.userId],
  );
  await signIn(page, owner.email);
  await expect(page).toHaveURL(/\/venues$/);
  const rows = page.locator('main li').filter({ hasText: /Kafić (Demo|Drugi)/ });
  await expect(rows).toHaveCount(2);
  await expect(page.getByRole('link', { name: 'Otvori narudžbe' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Administracija' })).toHaveCount(2);
  await expectAccessible(page);
  await settle(page);
  await page.screenshot({ path: shot('2-owner-two-venues') });

  // Waiting tables in the second venue: its board, and only its board, opens from the list.
  await sql(
    `UPDATE venue_members SET roles = '{OWNER,WAITER}' WHERE venue_id = $1 AND user_id = $2`,
    [secondId, owner.userId],
  );
  await page.reload();
  const board = page.getByRole('link', { name: 'Otvori narudžbe' });
  await expect(board).toHaveCount(1);
  await expect(board).toHaveAttribute('href', `/venues/${secondId}/orders`);
  await settle(page);
  await page.screenshot({ path: shot('2-owner-two-venues-waiter-in-one') });
  // "/login" while signed in: the list again.
  await page.goto('/login');
  await expect(page).toHaveURL(/\/venues$/);
});

test('2c. a waiter of one venue lands on the board; an owner who waits tables, on the administration', async ({
  browser,
}) => {
  const waiter = await extraWaiter(`w1${stamp}`, venueId);
  const asWaiter = await freshPage(browser);
  try {
    await signIn(asWaiter.page, waiter.email);
    await expect(asWaiter.page).toHaveURL(new RegExp(`/venues/${venueId}/orders$`));
    await asWaiter.page.goto('/venues');
    await expect(asWaiter.page).toHaveURL(new RegExp(`/venues/${venueId}/orders$`));
  } finally {
    await asWaiter.close();
  }

  const both = await extraUser('owner', `ow${stamp}`, venueId);
  await sql(`UPDATE venue_members SET roles = '{OWNER,WAITER}' WHERE user_id = $1`, [both.userId]);
  const asBoth = await freshPage(browser);
  try {
    await signIn(asBoth.page, both.email);
    await expect(asBoth.page).toHaveURL(new RegExp(`/venues/${venueId}/admin$`));
    await expect(asBoth.page.getByRole('link', { name: 'Ploča za konobare' })).toBeVisible();
  } finally {
    await asBoth.close();
  }
});

// -----------------------------------------------------------------------------
// 3. "Dovršeno" with "Poništi"
// -----------------------------------------------------------------------------

/** A table of its own with one accepted order on it. */
async function acceptedTable(label: string) {
  const number = `D${label}${stamp}`.slice(0, 10);
  const { tableId, token } = await tableWithCode(venueId, number);
  const guest = await Guest.seatAt(token);
  const order = await guest.order();
  const waiter = await staffApi(seed.waiter);
  try {
    const rows = await query<{ version: number }>('SELECT version FROM orders WHERE id = $1', [
      order.id,
    ]);
    expect(await waiter.transition(venueId, order.id, rows[0]?.version ?? 0, 'CONFIRMED')).toBe(
      200,
    );
  } finally {
    await waiter.api.dispose();
  }
  return { number, tableId, guest, order };
}

test('3a. "Dovršeno": no question, the bar for 5 s, then the server', async ({ page }) => {
  const table = await acceptedTable('a');
  await openBoardAsWaiter(page);
  const accepted = acceptedOf(page, table.order.number);
  await expect(accepted).toBeVisible();
  await accepted.getByRole('button', { name: 'Dovršeno' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const bar = page.locator('.finish-undo');
  await expect(bar).toContainText(`Stol ${table.number} dovršen`);
  await expect(bar.getByRole('button', { name: 'Poništi' })).toBeVisible();
  // Shown as done at once; on the server nothing yet.
  await expect(accepted).toHaveCount(0);
  expect(await orderStatus(table.order.id)).toBe('CONFIRMED');
  await settle(page);
  await page.screenshot({ path: shot('3-finish-undo-bar') });

  await expect(bar).toBeHidden({ timeout: 10_000 });
  await expect(page.locator('.tf-toast-region[role="status"]')).toContainText(
    `Stol ${table.number} je dovršen`,
  );
  await expect.poll(() => orderStatus(table.order.id)).toBe('DELIVERED');
  await table.guest.dispose();
});

test('3b. "Poništi" within 5 s: nothing goes to the server', async ({ page }) => {
  const table = await acceptedTable('b');
  await openBoardAsWaiter(page);
  const accepted = acceptedOf(page, table.order.number);
  await accepted.getByRole('button', { name: 'Dovršeno' }).click();
  const bar = page.locator('.finish-undo');
  await expect(bar).toBeVisible();
  await bar.getByRole('button', { name: 'Poništi' }).click();
  await expect(bar).toBeHidden();
  await expect(accepted).toBeVisible();
  // Well past the 5 s: still accepted on the server.
  await page.waitForTimeout(6_000);
  expect(await orderStatus(table.order.id)).toBe('CONFIRMED');
  await expect(accepted).toBeVisible();
  // Then done for real (later specs must not see it).
  await pressFinished(page, accepted);
  await table.guest.dispose();
});

test('3c. a server error: the table comes back with the reason', async ({ page }) => {
  const table = await acceptedTable('c');
  await openBoardAsWaiter(page);
  const accepted = acceptedOf(page, table.order.number);
  await page.route('**/api/v1/venues/*/tables/*/finish', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'INTERNAL_ERROR', message: 'Internal error.', requestId: 'e2e' },
      }),
    }),
  );
  await accepted.getByRole('button', { name: 'Dovršeno' }).click();
  await expect(page.locator('.finish-undo')).toBeVisible();
  await expect(accepted).toHaveCount(0);
  const failed = page
    .locator('.board-notice')
    .filter({ hasText: `Stol ${table.number} nije dovršen` });
  await expect(failed).toBeVisible({ timeout: 10_000 });
  // Never told it is done; the orders are back on the table.
  await expect(page.locator('.tf-toast-region[role="status"]')).not.toContainText('je dovršen');
  await expect(accepted).toBeVisible();
  expect(await orderStatus(table.order.id)).toBe('CONFIRMED');
  await settle(page);
  await page.screenshot({ path: shot('3-finish-server-error') });

  await page.unroute('**/api/v1/venues/*/tables/*/finish');
  await pressFinished(page, accepted);
  await table.guest.dispose();
});

test('3d. an order sent within the 5 s is not finished, and its guest stays', async ({ page }) => {
  const table = await acceptedTable('d');
  await openBoardAsWaiter(page);
  const accepted = acceptedOf(page, table.order.number);
  await accepted.getByRole('button', { name: 'Dovršeno' }).click();
  await expect(page.locator('.finish-undo')).toBeVisible();
  // The same guest orders again while the bar is up.
  const late = await table.guest.order();
  await expect(page.locator('.finish-undo')).toBeHidden({ timeout: 10_000 });
  await expect.poll(() => orderStatus(table.order.id)).toBe('DELIVERED');
  // The new order waits on the board, and the guest still follows it.
  expect(await orderStatus(late.id)).toBe('PENDING');
  expect(await table.guest.status(late.id)).toBe('PENDING');
  await settleAll([late.id]);
  await table.guest.dispose();
});

// -----------------------------------------------------------------------------
// 4. The owner sees it live
// -----------------------------------------------------------------------------

let liveOwner = { userId: '', email: '' };

const statValue = (page: Page, label: string) =>
  page.locator('.admin-stat').filter({ hasText: label }).locator('dd.tf-stat__value');

test('4. the owner sees new and accepted orders without reloading', async ({ page }) => {
  liveOwner = await extraUser('owner', `live${stamp}`, venueId);
  await signIn(page, liveOwner.email);
  await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/admin$`));
  await expect(page.getByTestId('live-status')).toContainText('Uživo');
  const pending = statValue(page, 'Čekaju prihvaćanje');
  const accepted = statValue(page, 'Prihvaćene, u radu');
  await expect(pending).toHaveText(/^\d+$/);
  const pendingBefore = Number(await pending.textContent());
  const acceptedBefore = Number(await accepted.textContent());

  const { token } = await tableWithCode(venueId, `V${stamp}`);
  const guest = await Guest.seatAt(token);
  const order = await guest.order();
  // No reload: the overview hears it.
  await expect(pending).toHaveText(String(pendingBefore + 1));
  await settle(page);
  await page.screenshot({ path: shot('4-owner-live-overview') });

  await settleAll([order.id]);
  await expect(pending).toHaveText(String(pendingBefore));
  await expect(accepted).toHaveText(String(acceptedBefore + 1));

  // The list of orders: a new order appears, and its status follows.
  await page.goto(`/venues/${venueId}/admin/orders`);
  await expect(page.getByTestId('live-status')).toContainText('Uživo');
  const next = await guest.order();
  const row = page.locator(`[data-testid="admin-order-row"][data-order-id="${next.id}"]`);
  await expect(row).toBeVisible();
  await expect(row).toContainText('Nova');
  await settleAll([next.id]);
  await expect(row).toContainText('Prihvaćena');
  await settle(page);
  await page.screenshot({ path: shot('4-owner-live-orders') });
  await guest.dispose();
});

// -----------------------------------------------------------------------------
// 5. A new price reaches the guest
// -----------------------------------------------------------------------------

test('5. a guest sees the new price on the menu and in the basket without reloading', async ({
  browser,
}) => {
  const { token } = await tableWithCode(venueId, `C${stamp}`);
  const context = await browser.newContext({ ...devices['Pixel 7'] });
  const owner = await staffApi(liveOwner.email);
  let restore: (() => Promise<void>) | null = null;
  try {
    const page = await context.newPage();
    await page.goto(`/t/${token}`);
    await page.waitForURL(/\/menu/);
    const card = page.locator('[data-testid="product"]').first();
    const name = (await card.locator('h3').textContent()) ?? '';
    const price = card.locator('.product-card__price .price');
    const before = (await price.textContent()) ?? '';
    await card.locator('.product-card__name').click();
    await page.locator('.product-sheet__add').click();
    await expect(page.locator('.product-sheet__add')).toBeHidden();

    const products = (await (await owner.api.get(`${API}/venues/${venueId}/products`)).json()) as {
      id: string;
      name: { hr: string };
      priceGross: number;
    }[];
    const product = products.find((entry) => entry.name.hr === name);
    if (product === undefined) throw new Error(`no product "${name}"`);
    const url = `${API}/venues/${venueId}/products/${product.id}`;
    const setPrice = async (priceGross: number) => {
      const etag = (await owner.api.get(url)).headers().etag ?? '"0"';
      const changed = await owner.api.put(`${url}/price`, {
        headers: { 'If-Match': etag, Origin: WEB_ORIGIN },
        data: { priceGross },
      });
      expect(changed.status(), await changed.text()).toBe(200);
    };
    const old = product.priceGross;
    restore = () => setPrice(old);
    await setPrice(old + 30);

    // The card changes by itself.
    await expect(price).not.toHaveText(before);
    const after = (await price.textContent()) ?? '';
    await settle(page);
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot('5-guest-new-price-menu') });

    // So does the basket, reached without a reload.
    await page.locator('.guest-basket-bar__link').click();
    await page.waitForURL(/\/cart/);
    await expect(page.getByTestId('cart-line')).toContainText(after);
    await expect(page.getByTestId('cart-total')).toContainText(after);
    await settle(page);
    await page.screenshot({ path: shot('5-guest-new-price-cart') });
  } finally {
    if (restore !== null) await restore();
    await owner.api.dispose();
    await context.close();
  }
});

// -----------------------------------------------------------------------------
// 6–8. The platform
// -----------------------------------------------------------------------------

let platformAdmin = { userId: '', email: '' };
/** The platform administrator's signed-in browser state (their second factor is set up once). */
let platformState: Awaited<ReturnType<BrowserContext['storageState']>> | null = null;

test('6. the catalogue: titled once, a tool row, a table that fits a phone', async ({ page }) => {
  platformAdmin = await extraUser('platform', `a214${stamp}`);
  await signIn(page, platformAdmin.email);
  await enrolMfa(page);
  await expect(page).toHaveURL(/\/platform$/);
  platformState = await page.context().storageState();

  // 8, here: a session cookie, no Expires: gone when the browser closes.
  const cookie = (await page.context().cookies()).find((entry) =>
    entry.name.endsWith('tf_session'),
  );
  expect(cookie?.expires).toBe(-1);
  expect(cookie?.httpOnly).toBe(true);

  await page.goto('/platform/catalog');
  await expect(page.getByRole('heading', { name: 'Katalog proizvoda', level: 1 })).toBeVisible();
  // The page's title once; the list under its own.
  await expect(page.getByRole('heading', { name: 'Katalog proizvoda' })).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'Proizvodi', level: 2 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Kategorije kataloga', level: 2 })).toBeVisible();
  await expectAccessible(page);
  await settle(page);
  await page.screenshot({ path: shot('6-catalog-1280'), fullPage: true });

  // Empty (a fresh seed): what to do first, and nothing to search yet.
  const items = page.getByTestId('catalog-item');
  if ((await items.count()) === 0) {
    await expect(page.getByText('Katalog je prazan.', { exact: false })).toBeVisible();
    await expect(page.getByLabel('Pretraži katalog')).toHaveCount(0);
    await page.screenshot({ path: shot('6-catalog-empty'), fullPage: true });
  }

  // A first-time user's way: a category, a product, a change to it.
  const category = `Topli napitci ${stamp}`;
  const product = `Kava s mlijekom ${stamp}`;
  if (await page.getByText('Još nema kategorija.').isVisible()) {
    await expect(page.getByRole('button', { name: 'Novi proizvod' })).toBeDisabled();
    await expect(page.getByText('najprije dodajte kategoriju', { exact: false })).toBeVisible();
  }
  await page.getByRole('button', { name: 'Nova kategorija' }).click();
  const categoryDialog = page.getByRole('dialog', { name: 'Nova kategorija' });
  await categoryDialog.getByLabel('Naziv (hrvatski)').fill(category);
  await categoryDialog.getByRole('button', { name: 'Spremi' }).click();
  await expect(page.getByTestId('catalog-category').filter({ hasText: category })).toBeVisible();

  await page.getByRole('button', { name: 'Novi proizvod' }).click();
  const itemDialog = page.getByRole('dialog', { name: 'Novi proizvod' });
  await itemDialog.getByLabel('Kategorija').selectOption({ label: category });
  await itemDialog.getByLabel('Naziv (hrvatski)').fill(product);
  await settle(page);
  await page.screenshot({ path: shot('6-catalog-new-item') });
  await itemDialog.getByRole('button', { name: 'Spremi' }).click();
  await expect(itemDialog).toBeHidden();
  const row = page.locator(`[data-testid="catalog-item"][data-name="${product}"]`);
  await expect(row).toBeVisible();

  await row.getByRole('button', { name: 'Uredi' }).click();
  const editDialog = page.getByRole('dialog', { name: 'Uredi proizvod' });
  await editDialog.getByLabel('Opis (hrvatski)').fill('Espresso s toplim mlijekom.');
  await editDialog.getByRole('button', { name: 'Spremi' }).click();
  await expect(editDialog).toBeHidden();
  // "Spremljeno." can be closed.
  const saved = page.locator('.tf-alert').filter({ hasText: 'Spremljeno.' });
  await expect(saved).toBeVisible();
  await settle(page);
  await page.screenshot({ path: shot('6-catalog-after-add'), fullPage: true });
  await saved.getByRole('button', { name: 'Zatvori' }).click();
  await expect(saved).toBeHidden();

  await page.getByLabel('Pretraži katalog').fill('zzzz nema toga');
  await expect(page.getByText('Nijedan proizvod ne odgovara pretrazi.')).toBeVisible();
  await page.screenshot({ path: shot('6-catalog-none-found') });
  await page.getByLabel('Pretraži katalog').fill('');

  // A phone's width: the page does not scroll sideways (only the table does).
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('heading', { name: 'Proizvodi', level: 2 })).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
  await settle(page);
  await page.screenshot({ path: shot('6-catalog-390'), fullPage: true });
});

test('7. every platform page has the top bar, and "Odjava" signs out', async ({ browser }) => {
  if (platformState === null) throw new Error('test 6 did not sign in');
  const context = await browser.newContext({
    storageState: platformState,
    viewport: { width: 1280, height: 800 },
  });
  try {
    const page = await context.newPage();
    for (const path of [
      '/platform',
      '/platform/catalog',
      '/platform/new',
      `/platform/venues/${venueId}`,
      '/account',
    ]) {
      await page.goto(path);
      const nav = page.getByRole('navigation', { name: 'Platforma' });
      await expect(nav.getByRole('link', { name: 'Kafići' }), path).toBeVisible();
      await expect(nav.getByRole('link', { name: 'Katalog' }), path).toBeVisible();
      await expect(nav.getByRole('link', { name: 'Moj račun' }), path).toBeVisible();
      await expect(page.getByRole('button', { name: 'Odjava' }), path).toBeVisible();
      if (path === '/platform') {
        await settle(page);
        await page.screenshot({ path: shot('7-platform-top-bar') });
      }
    }
    await page.goto('/platform/catalog');
    await expect(page).toHaveURL(/\/platform\/catalog$/);
    await page.getByRole('button', { name: 'Odjava' }).click();
    // The plain sign-in page, never "come back here" (A-224 B).
    await expect(page).toHaveURL(/\/login$/);
    await page.goto('/platform');
    await expect(page).toHaveURL(/\/login/);
  } finally {
    await context.close();
  }
});

test("8. a waiter's cookie stays for days (the platform's ends with the browser: test 6)", async ({
  page,
}) => {
  await signIn(page, seed.waiter);
  await expect(page).not.toHaveURL(/\/login/);
  await expect(page.getByRole('heading').first()).toBeVisible();
  const cookie = (await page.context().cookies()).find((entry) =>
    entry.name.endsWith('tf_session'),
  );
  expect((cookie?.expires ?? 0) * 1000).toBeGreaterThan(Date.now() + 6 * 24 * 3600 * 1000);
});
