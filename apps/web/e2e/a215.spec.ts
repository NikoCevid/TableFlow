import { mkdirSync } from 'node:fs';
import {
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  devices,
  expect,
  test,
  webkit,
} from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  expectAccessible,
  extraUser,
  extraWaiter,
  query,
  staffApi,
  tableWithCode,
} from './support.ts';

/**
 * A-215: adding straight from the guest menu, with a drink's options right
 * under it. On an iPhone 15 (WebKit) and a Pixel 7 (Chromium), by touch:
 * Coca-Cola in one tap and "− N +" (a quick double tap adds two, no zoom);
 * Macchiato without milk and with oat milk; a required group answered by
 * nothing; two drinks opened one after the other; a drink at the bottom of
 * the list; sold out while open; a live price on "Dodaj". The menu is a venue
 * of this spec's own, so its drinks and groups are exactly these.
 * Screenshots go to docs/design/screens/a215/<A215_SHOTS or "run">/ (kept
 * out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL(
  `../../../docs/design/screens/a215/${process.env.A215_SHOTS ?? 'run'}/`,
  import.meta.url,
);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const stamp = String(Date.now()).slice(-6);

const MIN_TARGET = 44;

interface Menu {
  venueId: string;
  macchiato: string;
  kakao: string;
}
let menu: Menu = { venueId: '', macchiato: '', kakao: '' };
let waiterEmail = '';
let ownerEmail = '';

const insert = async (text: string, params: unknown[]): Promise<string> => {
  const rows = await query<{ id: string }>(`${text} RETURNING id`, params);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`nothing inserted: ${text}`);
  return id;
};
const hr = (name: string) => JSON.stringify({ hr: name });

/**
 * The venue: "Pića" (Coca-Cola, Macchiato with optional milk, Čaj with a
 * required kind and up to two extras, Kakao with milk) and "Sokovi" (eight
 * drinks without options, then Ledeni kakao with milk, last on the list).
 */
async function buildMenu(): Promise<Menu> {
  const venueId = await insert(`INSERT INTO venues (id, name) VALUES (tf_uuidv7(), $1)`, [
    `A215 Kafić ${stamp}`,
  ]);
  const category = (name: string, sort: number) =>
    insert(
      `INSERT INTO categories (id, venue_id, name_i18n, sort_order) VALUES (tf_uuidv7(), $1, $2::jsonb, $3)`,
      [venueId, hr(name), sort],
    );
  const product = (categoryId: string, name: string, price: number, sort: number) =>
    insert(
      `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross, sort_order)
       VALUES (tf_uuidv7(), $1, $2, $3::jsonb, $4, $5)`,
      [venueId, categoryId, hr(name), price, sort],
    );
  const group = async (
    name: string,
    min: number,
    max: number,
    modifiers: readonly (readonly [string, number])[],
  ) => {
    const groupId = await insert(
      `INSERT INTO modifier_groups (id, venue_id, name_i18n, min_select, max_select)
       VALUES (tf_uuidv7(), $1, $2::jsonb, $3, $4)`,
      [venueId, hr(name), min, max],
    );
    for (const [index, [label, delta]] of modifiers.entries()) {
      await insert(
        `INSERT INTO modifiers (id, venue_id, group_id, name_i18n, price_delta_gross, sort_order)
         VALUES (tf_uuidv7(), $1, $2, $3::jsonb, $4, $5)`,
        [venueId, groupId, hr(label), delta, index + 1],
      );
    }
    return groupId;
  };
  const link = async (productId: string, groupId: string, sort: number) => {
    await query(
      `INSERT INTO product_modifier_groups (venue_id, product_id, modifier_group_id, sort_order)
       VALUES ($1, $2, $3, $4)`,
      [venueId, productId, groupId, sort],
    );
  };

  const milk = await group('Mlijeko', 0, 1, [
    ['Zobeno mlijeko', 50],
    ['Sojino mlijeko', 50],
    ['Mlijeko bez laktoze', 40],
  ]);
  const kind = await group('Vrsta čaja', 1, 1, [
    ['Zeleni', 0],
    ['Voćni', 20],
  ]);
  const extras = await group('Dodaci', 0, 2, [
    ['Med', 30],
    ['Limun', 10],
    ['Đumbir', 40],
  ]);

  const drinks = await category('Pića', 1);
  await product(drinks, 'Coca-Cola', 300, 1);
  const macchiato = await product(drinks, 'Macchiato', 200, 2);
  await link(macchiato, milk, 1);
  const tea = await product(drinks, 'Čaj', 250, 3);
  await link(tea, kind, 1);
  await link(tea, extras, 2);
  const kakao = await product(drinks, 'Kakao', 280, 4);
  await link(kakao, milk, 1);

  const juices = await category('Sokovi', 2);
  const plain = [
    'Sok od jabuke',
    'Sok od naranče',
    'Limunada',
    'Ledeni čaj',
    'Tonic',
    'Gazirana voda',
    'Negazirana voda',
    'Bitter lemon',
  ];
  for (const [index, name] of plain.entries()) await product(juices, name, 320, index + 1);
  const iced = await product(juices, 'Ledeni kakao', 330, plain.length + 1);
  await link(iced, milk, 1);
  return { venueId, macchiato, kakao };
}

test.beforeAll(async () => {
  menu = await buildMenu();
  waiterEmail = (await extraWaiter(`a215${stamp}`, menu.venueId)).email;
  ownerEmail = (await extraUser('owner', `a215${stamp}`, menu.venueId)).email;
});

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

const row = (page: Page, name: string) =>
  page.locator('[data-testid="product"]').filter({
    has: page.getByRole('heading', { name, exact: true }),
  });
const plus = (page: Page, name: string) =>
  page.getByRole('button', { name: `Dodaj ${name}`, exact: true });
const options = (page: Page) => page.getByTestId('menu-options');
const addButton = (page: Page) => page.getByTestId('menu-options-add');
const basket = (page: Page) => page.locator('.guest-basket-bar__link');
const toast = (page: Page) => page.locator('.guest-toast .tf-toast');

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  // The dock has taken its height after the last tap (A-223: useSteadyDock).
  await expect(page.locator('.guest-dock[data-held]')).toHaveCount(0);
  // A smooth scroll has come to rest.
  await page.waitForFunction(
    () =>
      new Promise<boolean>((resolve) => {
        const y = document.querySelector('[data-guest-scroller]')?.scrollTop ?? window.scrollY;
        setTimeout(() => {
          resolve(
            (document.querySelector('[data-guest-scroller]')?.scrollTop ?? window.scrollY) === y,
          );
        }, 150);
      }),
  );
}

async function box(locator: Locator) {
  const value = await locator.boundingBox();
  if (value === null) throw new Error('not on screen');
  return value;
}

/** Every given control is at least 44 × 44 px. */
async function expectTargets(locators: readonly Locator[]): Promise<void> {
  for (const locator of locators) {
    const { width, height } = await box(locator);
    expect(Math.round(width)).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(Math.round(height)).toBeGreaterThanOrEqual(MIN_TARGET);
  }
}

/** "Dodaj" under the options lies above the basket bar (and on the screen). */
async function expectAddAboveBar(page: Page): Promise<void> {
  const add = await box(addButton(page));
  const viewport = page.viewportSize();
  if (viewport === null) throw new Error('no viewport');
  const bar = page.locator('.guest-basket-bar');
  const limit = (await bar.count()) > 0 ? (await box(bar)).y : viewport.height;
  expect(add.y).toBeGreaterThanOrEqual(0);
  expect(add.y + add.height).toBeLessThanOrEqual(limit + 1);
}

let tables = 0;
async function openMenu(context: BrowserContext, label: string): Promise<Page> {
  const page = await context.newPage();
  tables += 1;
  const { token } = await tableWithCode(menu.venueId, `${label}${String(tables)}`);
  await page.goto(`/t/${token}`);
  await page.waitForURL(/\/menu/);
  await expect(row(page, 'Coca-Cola')).toBeVisible();
  return page;
}

/** One scenario on both phones: an iPhone 15 in WebKit, a Pixel 7 in Chromium. */
async function onPhones(
  browser: Browser,
  run: (page: Page, phone: 'iphone' | 'android') => Promise<void>,
): Promise<void> {
  const iphone = await webkit.launch();
  try {
    const context = await iphone.newContext({ ...devices['iPhone 15'], locale: 'hr-HR' });
    await run(await openMenu(context, 'I'), 'iphone');
    await context.close();
  } finally {
    await iphone.close();
  }
  const context = await browser.newContext({ ...devices['Pixel 7'] });
  try {
    await run(await openMenu(context, 'A'), 'android');
  } finally {
    await context.close();
  }
}

// -----------------------------------------------------------------------------
// 1. A drink without options
// -----------------------------------------------------------------------------

test('1. Coca-Cola: one tap adds, "− N +" follows, a quick double tap adds two and never zooms', async ({
  browser,
}) => {
  await onPhones(browser, async (page, phone) => {
    const cola = row(page, 'Coca-Cola');
    const first = await box(plus(page, 'Coca-Cola'));
    await expectTargets([plus(page, 'Coca-Cola')]);

    // One tap: in the basket, no sheet, "− 1 +".
    await plus(page, 'Coca-Cola').tap();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(cola.getByTestId('menu-count')).toHaveText('1');
    await expect(basket(page)).toHaveAttribute('aria-label', /· 1 ·/);
    await expect(toast(page)).toHaveText('Dodano: Coca-Cola');
    // "+" of the stepper is where the round "+" was.
    const more = cola.getByTestId('menu-more');
    const moved = await box(more);
    expect(Math.abs(moved.x + moved.width / 2 - (first.x + first.width / 2))).toBeLessThanOrEqual(
      4,
    );
    expect(Math.abs(moved.y + moved.height / 2 - (first.y + first.height / 2))).toBeLessThanOrEqual(
      4,
    );
    await expectTargets([more, cola.getByTestId('menu-less')]);

    // "−" on 1 takes it away, and "+" is back.
    await cola.getByTestId('menu-less').tap();
    await expect(cola.getByTestId('menu-count')).toHaveCount(0);
    await expect(basket(page)).toHaveCount(0);
    await expect(plus(page, 'Coca-Cola')).toBeFocused();

    // A quick double tap on the same spot: two, and the page does not zoom.
    const x = first.x + first.width / 2;
    const y = first.y + first.height / 2;
    await page.touchscreen.tap(x, y);
    await page.touchscreen.tap(x, y);
    await expect(cola.getByTestId('menu-count')).toHaveText('2');
    await expect(basket(page)).toHaveAttribute('aria-label', /· 2 ·/);
    expect(await page.evaluate(() => window.visualViewport?.scale ?? 1)).toBe(1);
    // The toast lies over the row; a tap on "−" under it still reaches "−".
    await expect(toast(page)).toBeVisible();
    await cola.getByTestId('menu-less').tap();
    await expect(cola.getByTestId('menu-count')).toHaveText('1');
    await cola.getByTestId('menu-more').tap();
    await expect(cola.getByTestId('menu-count')).toHaveText('2');
    await expect(toast(page)).toHaveText('Dodano: Coca-Cola');

    await settle(page);
    await page.screenshot({ path: shot(`${phone}-1-list-stepper`) });
    await expectAccessible(page);
  });
});

// -----------------------------------------------------------------------------
// 2. A drink with options
// -----------------------------------------------------------------------------

test('2. Macchiato: the options open under it, without milk at once, then with oat milk', async ({
  browser,
}) => {
  await onPhones(browser, async (page, phone) => {
    const macchiato = row(page, 'Macchiato');
    const toggle = plus(page, 'Macchiato');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');

    // Open: right under the drink, no dialog, no navigation; "Bez" chosen, focus on it.
    const url = page.url();
    await toggle.tap();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(page.url()).toBe(url);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(macchiato.getByTestId('menu-options')).toBeVisible();
    const group = options(page).getByRole('group', { name: /Mlijeko/ });
    await expect(group.getByRole('radio', { name: 'Bez', exact: true })).toBeChecked();
    await expect(group.getByRole('radio', { name: 'Bez', exact: true })).toBeFocused();
    await expect(addButton(page)).toHaveText('Dodaj · 2,00 €');

    // "Dodaj" at once: the plain drink.
    await addButton(page).tap();
    await expect(options(page)).toHaveCount(0);
    await expect(toast(page)).toHaveText('Dodano: Macchiato');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toBeFocused();
    await expect(macchiato.getByTestId('menu-in-cart')).toHaveText('U košarici: 1');

    // Again, with oat milk: the amount follows the choice; the choice shows a tick and a border.
    await toggle.tap();
    const oat = options(page).getByRole('radio', { name: /^Zobeno mlijeko/ });
    await oat.tap();
    await expect(oat).toBeChecked();
    await expect(addButton(page)).toHaveText('Dodaj · 2,50 €');
    const chosen = options(page).locator('.choice', {
      has: page.getByRole('radio', { name: /^Zobeno mlijeko/ }),
    });
    await expect(chosen.locator('.choice__mark svg')).toBeVisible();
    expect(await chosen.evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe(
      'none',
    );
    await expectTargets([toggle, chosen, addButton(page)]);
    await settle(page);
    await page.screenshot({ path: shot(`${phone}-2-macchiato-options`) });
    await expectAccessible(page);

    await addButton(page).tap();
    await expect(toast(page)).toHaveText('Dodano: Macchiato (zobeno mlijeko)');
    // Two lines in the basket (another choice), the list counts both.
    await expect(macchiato.getByTestId('menu-in-cart')).toHaveText('U košarici: 2');
    await expect(basket(page)).toHaveAttribute('aria-label', /· 2 ·/);
    await settle(page);
    await page.screenshot({ path: shot(`${phone}-4-added-confirmation`) });

    await basket(page).tap();
    await page.waitForURL(/\/cart/);
    await expect(page.getByTestId('cart-line')).toHaveCount(2);
  });
});

test('3. Čaj: a required group says so at the group, several extras up to the limit', async ({
  browser,
}) => {
  await onPhones(browser, async (page, phone) => {
    await plus(page, 'Čaj').tap();
    const kind = options(page).getByRole('group', { name: /Vrsta čaja/ });
    const extras = options(page).getByRole('group', { name: /Dodaci/ });
    await expect(kind.getByRole('radio')).toHaveCount(2);
    for (const radio of await kind.getByRole('radio').all()) await expect(radio).not.toBeChecked();
    await expect(extras.getByRole('checkbox')).toHaveCount(3);

    // "Dodaj" without an answer: a message at the group, tied to it, and nothing added.
    await expect(addButton(page)).toHaveText('Dodaj · 2,50 €');
    await addButton(page).tap();
    const message = kind.getByRole('alert');
    await expect(message).toHaveText('Odaberite jednu opciju');
    const describedBy = await kind.getAttribute('aria-describedby');
    expect(describedBy).not.toBeNull();
    expect(await message.getAttribute('id')).toBe(describedBy);
    await expect(kind.getByRole('radio', { name: 'Zeleni', exact: true })).toBeFocused();
    await expect(basket(page)).toHaveCount(0);
    await expect(options(page)).toBeVisible();
    await settle(page);
    await page.screenshot({ path: shot(`${phone}-3-required-message`) });
    await expectAccessible(page);

    // Answered: the message goes; two extras at most.
    await kind.getByRole('radio', { name: /^Voćni/ }).tap();
    await expect(kind.getByRole('alert')).toHaveCount(0);
    await extras.getByRole('checkbox', { name: /^Med/ }).tap();
    await extras.getByRole('checkbox', { name: /^Limun/ }).tap();
    await expect(extras.getByRole('checkbox', { name: /^Đumbir/ })).toBeDisabled();
    await expect(addButton(page)).toHaveText('Dodaj · 3,10 €');
    await addButton(page).tap();
    await expect(toast(page)).toHaveText('Dodano: Čaj (voćni, med, limun)');
    await expect(basket(page)).toHaveAttribute('aria-label', /· 1 ·/);
  });
});

test('4. two drinks: "+" on the second closes the first, and the second stays under the finger', async ({
  browser,
}) => {
  await onPhones(browser, async (page) => {
    await plus(page, 'Macchiato').tap();
    await expect(row(page, 'Macchiato').getByTestId('menu-options')).toBeVisible();
    // "×" closes without adding.
    await expect(plus(page, 'Macchiato')).toHaveAttribute('title', 'Zatvori opcije');
    await plus(page, 'Macchiato').tap();
    await expect(options(page)).toHaveCount(0);
    await expect(basket(page)).toHaveCount(0);

    await plus(page, 'Macchiato').tap();
    // Kakao near the top of the screen, below the open Macchiato.
    const kakao = row(page, 'Kakao');
    await kakao.evaluate((element) => {
      (document.querySelector('[data-guest-scroller]') ?? window).scrollBy({
        top: element.getBoundingClientRect().top - 140,
        behavior: 'instant',
      });
    });
    const before = (await box(kakao)).y;
    await plus(page, 'Kakao').tap();
    await expect(options(page)).toHaveCount(1);
    await expect(kakao.getByTestId('menu-options')).toBeVisible();
    await expect(plus(page, 'Macchiato')).toHaveAttribute('aria-expanded', 'false');
    await settle(page);
    expect(Math.abs((await box(kakao)).y - before)).toBeLessThanOrEqual(2);
    await expectAddAboveBar(page);
  });
});

test('5. at the bottom of the list: one tap adds, and "Dodaj" comes up above the basket bar', async ({
  browser,
}) => {
  await onPhones(browser, async (page, phone) => {
    await page.evaluate(() => {
      (document.querySelector('[data-guest-scroller]') ?? window).scrollTo({
        top: 1e6,
        behavior: 'instant',
      });
    });
    await plus(page, 'Bitter lemon').tap();
    await expect(row(page, 'Bitter lemon').getByTestId('menu-count')).toHaveText('1');
    await page.evaluate(() => {
      (document.querySelector('[data-guest-scroller]') ?? window).scrollTo({
        top: 1e6,
        behavior: 'instant',
      });
    });
    await plus(page, 'Ledeni kakao').tap();
    await expect(row(page, 'Ledeni kakao').getByTestId('menu-options')).toBeVisible();
    await settle(page);
    await expectAddAboveBar(page);
    await page.screenshot({ path: shot(`${phone}-5-bottom-options`) });
    await addButton(page).tap();
    await expect(toast(page)).toHaveText('Dodano: Ledeni kakao');
    await expect(basket(page)).toHaveAttribute('aria-label', /· 2 ·/);
  });
});

// -----------------------------------------------------------------------------
// 6. Sold out and a new price, live
// -----------------------------------------------------------------------------

test('6. sold out while open closes the options; a new price changes "Dodaj" at once', async ({
  browser,
}) => {
  const waiter = await staffApi(waiterEmail);
  const owner = await staffApi(ownerEmail);
  const products = `${API}/venues/${menu.venueId}/products`;
  const setAvailable = async (productId: string, available: boolean) => {
    const response = await waiter.api.patch(`${products}/${productId}/availability`, {
      headers: { Origin: WEB_ORIGIN },
      data: { available },
    });
    expect(response.status(), await response.text()).toBe(200);
  };
  const setPrice = async (productId: string, priceGross: number) => {
    const url = `${products}/${productId}`;
    const etag = (await owner.api.get(url)).headers().etag ?? '"0"';
    const response = await owner.api.put(`${url}/price`, {
      headers: { 'If-Match': etag, Origin: WEB_ORIGIN },
      data: { priceGross },
    });
    expect(response.status(), await response.text()).toBe(200);
  };
  try {
    await onPhones(browser, async (page, phone) => {
      // The price, while the options are open.
      await plus(page, 'Macchiato').tap();
      await options(page)
        .getByRole('radio', { name: /^Zobeno mlijeko/ })
        .tap();
      await expect(addButton(page)).toHaveText('Dodaj · 2,50 €');
      await setPrice(menu.macchiato, 230);
      await expect(addButton(page)).toHaveText('Dodaj · 2,80 €');
      await expect(options(page).getByRole('radio', { name: /^Zobeno mlijeko/ })).toBeChecked();
      await setPrice(menu.macchiato, 200);
      await expect(addButton(page)).toHaveText('Dodaj · 2,50 €');

      // Sold out while open.
      await plus(page, 'Kakao').tap();
      await expect(row(page, 'Kakao').getByTestId('menu-options')).toBeVisible();
      await setAvailable(menu.kakao, false);
      await expect(options(page)).toHaveCount(0);
      await expect(toast(page)).toHaveText('Kakao: upravo rasprodano. Opcije su zatvorene.');
      await expect(plus(page, 'Kakao')).toBeDisabled();
      await expect(row(page, 'Kakao')).toContainText('Rasprodano');
      await settle(page);
      await page.screenshot({ path: shot(`${phone}-6-sold-out`) });
      await setAvailable(menu.kakao, true);
      await expect(plus(page, 'Kakao')).toBeEnabled();
    });
  } finally {
    await setAvailable(menu.kakao, true);
    await setPrice(menu.macchiato, 200);
    await waiter.api.dispose();
    await owner.api.dispose();
  }
});

// -----------------------------------------------------------------------------
// 7. The name still opens the sheet, with the note
// -----------------------------------------------------------------------------

test('7. the name opens the product sheet, with quantity and a note on the line', async ({
  browser,
}) => {
  const context = await browser.newContext({ ...devices['Pixel 7'] });
  try {
    const page = await openMenu(context, 'N');
    await page.getByRole('button', { name: 'Coca-Cola', exact: true }).tap();
    const sheet = page.getByRole('dialog', { name: 'Coca-Cola' });
    await expect(sheet).toBeVisible();
    await sheet.getByRole('button', { name: 'Povećaj količinu' }).tap();
    await sheet.getByTestId('sheet-note').fill('Bez leda');
    await sheet.locator('.product-sheet__add').tap();
    await expect(sheet).toBeHidden();
    await expect(row(page, 'Coca-Cola').getByTestId('menu-count')).toHaveText('2');
    await basket(page).tap();
    await page.waitForURL(/\/cart/);
    await expect(page.getByTestId('cart-line-note')).toBeVisible();
  } finally {
    await context.close();
  }
});
