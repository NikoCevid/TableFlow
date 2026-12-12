import { mkdirSync } from 'node:fs';
import { type Browser, type Locator, type Page, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  enrolMfa,
  expectAccessible,
  extraUser,
  extraWaiter,
  query,
  rotateCode,
  signIn,
  sql,
  staffApi,
} from './support.ts';

/**
 * A-223, fixes after the test on devices: the guest's page scrolls in a box of
 * its own with the basket bar under it, the legal pages' logo leads home, the
 * guest's closing words, the board and the live plan on a tablet held sideways,
 * the owner's audit log in sentences. On a venue of its own.
 *
 * What no browser here can show: Safari on an iPhone bringing back its bottom
 * bar with the first tap. That is checked on the iPhone itself; here, that the
 * page never scrolls the document (what makes Safari hide its bar).
 *
 * Screenshots go to docs/design/screens/a223/ (kept out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL('../../../docs/design/screens/a223/', import.meta.url);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const stamp = String(Date.now()).slice(-6);

const IPHONE = { width: 390, height: 844 };
const LANDSCAPE = [
  { width: 1280, height: 800 },
  { width: 1180, height: 820 },
  { width: 1340, height: 800 },
] as const;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const VENUE = `Kavana Ljubičasti mjesec i prijatelji ${stamp}`;

let venueId = '';
let waiter = '';
let owner = '';
let platformEmail = '';
let productId = '';
const tableIds: string[] = [];
const TABLES = ['1', '2', '3', '4', '5', '6'] as const;
const PRODUCTS = [
  'Espresso',
  'Kava s mlijekom',
  'Cappuccino',
  'Čaj od mente',
  'Topla čokolada',
  'Limunada',
  'Cedevita',
  'Coca-Cola',
  'Mineralna voda',
  'Sok od naranče',
  'Ožujsko 0,5 l',
  'Crno vino',
  'Bijelo vino',
  'Pelinkovac',
  'Travarica',
  'Kroasan',
  'Sendvič',
  'Bitter lemon',
];

const insert = async (text: string, params: unknown[]): Promise<string> =>
  (await query<{ id: string }>(`${text} RETURNING id`, params))[0]?.id ?? '';

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}

async function box(locator: Locator) {
  const value = await locator.boundingBox();
  if (value === null) throw new Error(`${locator.toString()} is not on the page`);
  return value;
}

async function iphone(browser: Browser, colorScheme: 'light' | 'dark' = 'light') {
  return browser.newContext({
    viewport: IPHONE,
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
    colorScheme,
    locale: 'hr-HR',
  });
}

async function seat(page: Page, table: number): Promise<void> {
  await page.goto(`/t/${await rotateCode(venueId, tableIds[table] ?? '')}`);
  await expect(page).toHaveURL(/\/menu$/);
  await expect(page.getByRole('heading', { name: 'Espresso', exact: true })).toBeVisible();
}

const scroller = (page: Page) => page.locator('[data-guest-scroller]');
const scrollTop = (page: Page) =>
  page.evaluate(() => document.querySelector('[data-guest-scroller]')?.scrollTop ?? -1);
const scrollTo = (page: Page, top: number) =>
  page.evaluate((y) => {
    document.querySelector('[data-guest-scroller]')?.scrollTo({ top: y, behavior: 'instant' });
  }, top);
/** The document itself never scrolls: what makes Safari hide its bottom bar. */
const documentScroll = (page: Page) =>
  page.evaluate(() => ({
    y: window.scrollY,
    over: document.documentElement.scrollHeight - window.innerHeight,
  }));

test.beforeAll(async ({ browser }) => {
  venueId = await insert(`INSERT INTO venues (id, name, city) VALUES (tf_uuidv7(), $1, 'Split')`, [
    VENUE,
  ]);
  const category = await insert(
    `INSERT INTO categories (id, venue_id, name_i18n, sort_order) VALUES (tf_uuidv7(), $1, $2::jsonb, 1)`,
    [venueId, JSON.stringify({ hr: 'Pića', en: 'Drinks' })],
  );
  for (const [index, name] of PRODUCTS.entries()) {
    const id = await insert(
      `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross, sort_order)
       VALUES (tf_uuidv7(), $1, $2, $3::jsonb, $4, $5)`,
      [venueId, category, JSON.stringify({ hr: name }), 150 + index * 10, index],
    );
    if (index === 0) productId = id;
  }
  waiter = (await extraWaiter(`a223${stamp}`, venueId)).email;
  owner = (await extraUser('owner', `a223${stamp}`, venueId)).email;
  platformEmail = (await extraUser('platform', `a223${stamp}`)).email;

  // The platform sets the tables on a plan, as it does for a café.
  const platform = await (
    await browser.newContext({ viewport: { width: 1280, height: 900 } })
  ).newPage();
  try {
    await signIn(platform, platformEmail);
    await enrolMfa(platform);
    const base = `${API}/platform/venues/${venueId}/floor-plans`;
    const headers = { Origin: WEB_ORIGIN };
    const created = await platform.request.post(base, { headers, data: { name: 'Unutra' } });
    expect(created.status(), await created.text()).toBe(201);
    const plan = (await created.json()) as { id: string; version: number };
    for (const number of TABLES) {
      const made = await platform.request.post(`${base}/tables`, { headers, data: { number } });
      expect(made.status(), await made.text()).toBe(201);
      tableIds.push(((await made.json()) as { table: { id: string } }).table.id);
    }
    const at = (type: string, x: number, y: number, w: number, h: number, more: object = {}) => ({
      id: crypto.randomUUID(),
      type,
      x,
      y,
      w,
      h,
      rotation: 0,
      ...more,
    });
    const saved = await platform.request.put(`${base}/${plan.id}/draft`, {
      headers: { ...headers, 'If-Match': `"${String(plan.version)}"` },
      data: {
        schemaVersion: 1,
        width: 1000,
        height: 640,
        elements: [
          at('zone', 0, 0, 1000, 640, { material: 'wood' }),
          at('wall', 0, 0, 1000, 20),
          at('bar', 40, 60, 260, 70),
          ...tableIds.map((tableId, index) =>
            at('table', 60 + (index % 3) * 300, 200 + Math.floor(index / 3) * 220, 120, 120, {
              shape: index % 2 === 0 ? 'round' : 'square',
              tableId,
            }),
          ),
        ],
      },
    });
    expect(saved.status(), await saved.text()).toBe(200);
    const published = await platform.request.post(`${base}/${plan.id}/publish`, {
      headers: {
        ...headers,
        'If-Match': `"${String(((await saved.json()) as { version: number }).version)}"`,
      },
    });
    expect(published.status(), await published.text()).toBe(200);
  } finally {
    await platform.context().close();
  }
});

test('1. the guest’s menu scrolls in its own box; the basket bar and "Dodano" sit under it', async ({
  browser,
}) => {
  const context = await iphone(browser);
  const page = await context.newPage();
  try {
    await seat(page, 0);
    await settle(page);

    // The long name of the venue: two lines at most, beside the table, the
    // theme and the language, all on the screen and none over another.
    const venue = page.getByTestId('guest-venue');
    await expect(venue).toHaveText(VENUE);
    const name = await box(venue);
    const lineHeight = await venue.evaluate((node) =>
      Number(getComputedStyle(node).lineHeight.replace('px', '')),
    );
    expect(name.height).toBeLessThanOrEqual(lineHeight * 2 + 1);
    const nav = await box(page.locator('.guest-top__nav'));
    expect(nav.x + nav.width).toBeLessThanOrEqual(IPHONE.width);
    expect(name.x + name.width).toBeLessThanOrEqual(nav.x + 1);
    for (const target of await page.locator('.guest-top__nav button').all()) {
      const each = await box(target);
      expect(each.height).toBeGreaterThanOrEqual(44);
      expect(each.x + each.width).toBeLessThanOrEqual(IPHONE.width);
    }
    await page.screenshot({ path: shot('iphone-1-header-long-name') });

    // The list scrolls; the document does not.
    await scroller(page).hover();
    await page.mouse.wheel(0, 600);
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(0);
    expect(await documentScroll(page)).toEqual({ y: 0, over: 0 });

    // One "Dodaj": the toast above the basket bar, both under the list.
    await page.getByRole('button', { name: 'Dodaj Limunada', exact: true }).click();
    const toast = page.locator('.guest-toast .tf-toast');
    await expect(toast).toContainText('Dodano: Limunada');
    const bar = page.locator('.guest-basket-bar');
    await expect(bar).toBeVisible();
    // The dock grows once the taps have stopped (useSteadyDock).
    await expect(page.locator('.guest-dock')).not.toHaveAttribute('data-held', '');
    const [list, toastBox, barBox] = [await box(scroller(page)), await box(toast), await box(bar)];
    expect(toastBox.y).toBeGreaterThanOrEqual(list.y + list.height - 1);
    expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(barBox.y + 1);
    expect(barBox.y + barBox.height).toBeLessThanOrEqual(IPHONE.height);
    await page.screenshot({ path: shot('iphone-2-added-toast') });
    await expect(toast).toHaveCount(0, { timeout: 10_000 });
    await page.screenshot({ path: shot('iphone-3-menu-basket-bar') });

    // The last item can be scrolled to, wholly above the basket bar.
    await scrollTo(page, 1e6);
    const last = page.getByRole('heading', { name: 'Bitter lemon' });
    await expect(last).toBeInViewport({ ratio: 1 });
    const lastBox = await box(last);
    expect(lastBox.y + lastBox.height).toBeLessThanOrEqual((await box(bar)).y);

    // Back from the basket: where the guest was.
    await scrollTo(page, 700);
    await expect.poll(() => scrollTop(page)).toBe(700);
    await page.locator('.guest-basket-bar__link').tap();
    await expect(page).toHaveURL(/\/cart$/);
    // The send button ends the basket, in the same box: scrolled to, wholly on
    // the screen, and still the document does not move.
    const send = page.getByRole('button', { name: /^Pošalji narudžbu/ });
    await send.scrollIntoViewIfNeeded();
    await expect(send).toBeInViewport({ ratio: 1 });
    expect(await documentScroll(page)).toEqual({ y: 0, over: 0 });
    await page.goBack();
    await expect(page).toHaveURL(/\/menu$/);
    await expect.poll(() => scrollTop(page), { timeout: 5000 }).toBeGreaterThan(690);
    expect(Math.abs((await scrollTop(page)) - 700)).toBeLessThanOrEqual(10);
    await expectAccessible(page);
  } finally {
    await context.close();
  }
});

test('2. the guest whose table is done reads "Hvala i uživajte!"', async ({ browser }) => {
  const context = await iphone(browser);
  const page = await context.newPage();
  const api = await staffApi(waiter);
  try {
    await seat(page, 1);
    await page.getByRole('button', { name: 'Dodaj Espresso', exact: true }).click();
    await page.locator('.guest-basket-bar__link').click();
    await page.getByRole('button', { name: /^Pošalji narudžbu/ }).click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}\?placed=1$/);
    const [placed] = await query<{ id: string; version: number }>(
      'SELECT id, version FROM orders WHERE table_id = $1',
      [tableIds[1]],
    );
    expect(await api.transition(venueId, placed?.id ?? '', placed?.version ?? 0, 'CONFIRMED')).toBe(
      200,
    );
    const finished = await api.api.post(
      `${API}/venues/${venueId}/tables/${tableIds[1] ?? ''}/finish`,
      {
        headers: { 'Idempotency-Key': crypto.randomUUID() },
      },
    );
    expect(finished.status(), await finished.text()).toBe(200);
    await expect(page.locator('[data-reason="table_finished"]')).toHaveText(
      'Vaša je narudžba dostavljena. Hvala i uživajte! Za novu narudžbu skenirajte QR kod na stolu ponovno.',
      { timeout: 20_000 },
    );
    await settle(page);
    await expectAccessible(page);
    await page.screenshot({ path: shot('iphone-4-closing') });
  } finally {
    await api.api.dispose();
    await context.close();
  }
});

test('3. the logo of the legal pages leads home, from the session, never from the address', async ({
  browser,
}) => {
  const logo = (page: Page) => page.getByTestId('legal-home');
  const open = async (page: Page) => {
    // A "next" in the address is not followed anywhere.
    await page.goto('/privatnost?next=https://example.com&returnTo=//example.com');
    await expect(logo(page)).toBeVisible();
  };

  // Nobody: the menu, which asks for the QR code.
  const nobody = await browser.newContext({ viewport: IPHONE });
  try {
    const page = await nobody.newPage();
    await open(page);
    await expect(logo(page)).toHaveAttribute('href', '/menu');
    await logo(page).click();
    await expect(page.getByText(/Skenirajte QR kod/).first()).toBeVisible();
  } finally {
    await nobody.close();
  }

  // A seated guest: the menu of their table.
  const guest = await iphone(browser);
  try {
    const page = await guest.newPage();
    await seat(page, 2);
    await open(page);
    await expect(logo(page)).toHaveAttribute('data-kind', 'guest');
    await expect(logo(page)).toHaveAttribute('href', '/menu');
    await logo(page).click();
    await expect(page.getByRole('heading', { name: 'Espresso', exact: true })).toBeVisible();
  } finally {
    await guest.close();
  }

  // Staff: the waiter's board, the owner's home, the platform's list.
  for (const [email, kind, href, mfa] of [
    [waiter, 'board', `/venues/${venueId}/orders`, false],
    [owner, 'admin', `/venues/${venueId}/admin`, false],
    [(await extraUser('platform', `a223l${stamp}`)).email, 'platform', '/platform', true],
  ] as const) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await signIn(page, email);
      // Signed in (or at the second factor) before the legal page is opened.
      await expect(page).toHaveURL(mfa ? /\/mfa\/setup/ : href);
      if (mfa) {
        // Halfway through signing in, the logo leads back to that step.
        await open(page);
        await expect(logo(page)).toHaveAttribute('data-kind', 'signIn');
        await logo(page).click();
        await enrolMfa(page);
      }
      await open(page);
      await expect(logo(page)).toHaveAttribute('data-kind', kind);
      await expect(logo(page)).toHaveAttribute('href', href);
      expect(await logo(page).getAttribute('href')).not.toContain('example.com');
    } finally {
      await context.close();
    }
  }
});

/** Every visible button of the page: at least 44 px high and wide. */
async function bigEnough(scope: Locator): Promise<void> {
  for (const target of await scope.locator('button:visible, a.tf-btn:visible').all()) {
    const each = await box(target);
    const label = (await target.getAttribute('aria-label')) ?? (await target.innerText());
    expect(each.height, label).toBeGreaterThanOrEqual(44);
    expect(each.width, label).toBeGreaterThanOrEqual(44);
  }
}

/** The plan and its panel side by side, the whole page on the screen. */
async function fitsSideways(
  page: Page,
  viewport: { width: number; height: number },
): Promise<void> {
  const canvas = page.getByTestId('plan-canvas');
  await expect(canvas).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight),
  ).toBeLessThanOrEqual(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
  const plan = await box(canvas);
  expect(plan.y + plan.height).toBeLessThanOrEqual(viewport.height);
  // The plan takes the height the top bar leaves: under it only its legend
  // (one line, about 70 px with the card's edge), no empty band.
  expect(viewport.height - (plan.y + plan.height)).toBeLessThan(100);
  const onPlan = page.getByTestId('plan-canvas').locator('[data-type="table"][data-number="1"]');
  await onPlan.click();
  const panel = page.getByTestId('board-table-panel');
  await expect(panel).toBeVisible();
  const side = await box(panel);
  const planNow = await box(canvas);
  expect(side.x).toBeGreaterThanOrEqual(planNow.x + planNow.width - 1);
  expect(side.y + side.height).toBeLessThanOrEqual(viewport.height);
  await bigEnough(panel);
}

/** "Zvuk isključen" touches nothing under it. */
async function bannerClear(page: Page): Promise<void> {
  const banner = page.getByTestId('sound-off');
  if ((await banner.count()) === 0) return;
  const bannerBox = await box(banner);
  expect(bannerBox.height).toBeGreaterThanOrEqual(44);
  const next = banner.locator('xpath=following-sibling::*[1]');
  if ((await next.count()) === 0) return;
  const nextBox = await box(next);
  expect(nextBox.y).toBeGreaterThanOrEqual(bannerBox.y + bannerBox.height + 4);
}

test('4. the waiter’s board on a tablet held sideways: the plan fits, the panel is beside it', async ({
  browser,
}) => {
  for (const scheme of ['light', 'dark'] as const) {
    for (const viewport of LANDSCAPE) {
      const context = await browser.newContext({ viewport, hasTouch: true, colorScheme: scheme });
      await context.addCookies([{ name: 'tf_staff_theme', value: scheme, url: WEB_ORIGIN }]);
      const page = await context.newPage();
      try {
        await signIn(page, waiter);
        await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/orders$`));
        await settle(page);
        await bannerClear(page);
        await bigEnough(page.locator('.tf-shell__top, .board-page__head').first());
        if (viewport.width !== 1340) {
          await page.screenshot({
            path: shot(`board-${String(viewport.width)}x${String(viewport.height)}-${scheme}`),
            animations: 'disabled',
          });
        }
        await fitsSideways(page, viewport);
        await expectAccessible(page);
        if (viewport.width !== 1340) {
          await page.screenshot({
            path: shot(
              `board-${String(viewport.width)}x${String(viewport.height)}-${scheme}-panel`,
            ),
            animations: 'disabled',
          });
        }
      } finally {
        await context.close();
      }
    }
  }
});

test('5. the owner’s live plan on a tablet held sideways, both themes', async ({ browser }) => {
  for (const scheme of ['light', 'dark'] as const) {
    for (const viewport of LANDSCAPE) {
      const context = await browser.newContext({ viewport, hasTouch: true, colorScheme: scheme });
      await context.addCookies([{ name: 'tf_staff_theme', value: scheme, url: WEB_ORIGIN }]);
      const page = await context.newPage();
      try {
        await signIn(page, owner);
        await expect(page).toHaveURL(/\/admin$/);
        await page.goto(`/venues/${venueId}/admin/live`);
        await settle(page);
        await bannerClear(page);
        if (viewport.width !== 1340) {
          await page.screenshot({
            path: shot(`live-${String(viewport.width)}x${String(viewport.height)}-${scheme}`),
            animations: 'disabled',
          });
        }
        await fitsSideways(page, viewport);
        await expectAccessible(page);
        if (viewport.width !== 1340) {
          await page.screenshot({
            path: shot(`live-${String(viewport.width)}x${String(viewport.height)}-${scheme}-panel`),
            animations: 'disabled',
          });
        }
      } finally {
        await context.close();
      }
    }
  }
});

test('6. held upright and on a phone the plan still works: the panel under it', async ({
  browser,
}) => {
  for (const viewport of [
    { width: 820, height: 1180 },
    { width: 390, height: 844 },
  ]) {
    const context = await browser.newContext({ viewport, hasTouch: true });
    const page = await context.newPage();
    try {
      await signIn(page, waiter);
      await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/orders$`));
      await settle(page);
      await bannerClear(page);
      const canvas = page.getByTestId('plan-canvas');
      await expect(canvas).toBeVisible();
      await canvas.locator('[data-type="table"][data-number="1"]').click();
      const panel = page.getByTestId('board-table-panel');
      await expect(panel).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(0);
      await expectAccessible(page);
      await page.screenshot({
        path: shot(`board-${String(viewport.width)}x${String(viewport.height)}-upright`),
        animations: 'disabled',
      });
    } finally {
      await context.close();
    }
  }
});

test('7. sign-in, the second factor and "nije povezano" fit a tablet held sideways', async ({
  browser,
}) => {
  for (const viewport of LANDSCAPE) {
    const context = await browser.newContext({ viewport, hasTouch: true });
    const page = await context.newPage();
    const fits = async () => {
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(0);
      const submit = page.locator('button[type="submit"]:visible').first();
      if ((await submit.count()) > 0) {
        await expect(submit).toBeInViewport({ ratio: 1 });
        expect((await box(submit)).height).toBeGreaterThanOrEqual(44);
      }
    };
    try {
      await page.goto('/login');
      await expect(page.getByRole('button', { name: 'Prijava' })).toBeVisible();
      await fits();
      // A platform administrator meets the second factor at once.
      const platform = await extraUser('platform', `a223m${String(viewport.width)}${stamp}`);
      await signIn(page, platform.email);
      await expect(page).toHaveURL(/mfa/);
      await settle(page);
      await fits();
      await expectAccessible(page);
      if (viewport.width === 1280) await page.screenshot({ path: shot('mfa-1280x800') });

      await context.clearCookies();
      await signIn(page, waiter);
      await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/orders$`));
      await expect(page.getByTestId('plan-canvas')).toBeVisible();
      await expect(page.getByTestId('connection')).toHaveAttribute('data-state', 'connected');
      await context.setOffline(true);
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await expect(page.getByTestId('connection')).not.toHaveAttribute('data-state', 'connected', {
        timeout: 40_000,
      });
      expect(
        await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight),
      ).toBeLessThanOrEqual(0);
      await expect(page.getByTestId('plan-canvas')).toBeInViewport();
      if (viewport.width === 1280) {
        await page.screenshot({ path: shot('board-offline-1280x800'), animations: 'disabled' });
      }
      await context.setOffline(false);
    } finally {
      await context.close();
    }
  }
});

test('8. the owner’s audit log reads in sentences: "Važno" first, never an id or JSON', async ({
  browser,
}) => {
  // What happens in a day: a price, a refusal, a pause.
  const api = await staffApi(owner);
  try {
    const price = await api.api.put(`${API}/venues/${venueId}/products/${productId}/price`, {
      headers: { 'If-Match': '"0"' },
      data: { priceGross: 170 },
    });
    expect(price.status(), await price.text()).toBe(200);
    const [table] = await query<{ version: number }>('SELECT version FROM tables WHERE id = $1', [
      tableIds[4],
    ]);
    const paused = await api.api.put(
      `${API}/venues/${venueId}/tables/${tableIds[4] ?? ''}/ordering`,
      {
        headers: { 'If-Match': `"${String(table?.version)}"` },
        data: { orderingEnabled: false },
      },
    );
    expect(paused.status(), await paused.text()).toBe(200);
  } finally {
    await api.api.dispose();
  }
  const guest = await iphone(browser);
  const waiterApi = await staffApi(waiter);
  try {
    const page = await guest.newPage();
    await seat(page, 3);
    await page.getByRole('button', { name: 'Dodaj Cedevita', exact: true }).click();
    await page.locator('.guest-basket-bar__link').click();
    await page.getByRole('button', { name: /^Pošalji narudžbu/ }).click();
    await expect(page).toHaveURL(/\/orders\//);
    const [placed] = await query<{ id: string; version: number }>(
      'SELECT id, version FROM orders WHERE table_id = $1',
      [tableIds[3]],
    );
    const refused = await waiterApi.api.post(
      `${API}/venues/${venueId}/orders/${placed?.id ?? ''}/transitions`,
      {
        headers: { 'If-Match': `"${String(placed?.version)}"` },
        data: { to: 'CANCELLED', reasonCode: 'NOBODY_AT_TABLE' },
      },
    );
    expect(refused.status(), await refused.text()).toBe(200);
  } finally {
    await waiterApi.api.dispose();
    await guest.close();
  }
  // A note of the guest's, deleted: only that it was, never what it said.
  await sql(
    `INSERT INTO audit_logs (id, venue_id, actor_type, action, entity_type, entity_id, after)
     VALUES (tf_uuidv7(), $1, 'SYSTEM', 'order.notes_redacted', 'order', $2, $3::jsonb)`,
    [venueId, tableIds[0], JSON.stringify({ notes: 1, lines: 1 })],
  );

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  try {
    await signIn(page, owner);
    await expect(page).toHaveURL(/\/admin$/);
    await page.goto(`/venues/${venueId}/admin/audit`);
    await expect(page.getByRole('heading', { name: 'Zapisnik promjena' })).toBeVisible();
    await expect(page.getByTestId('audit-scope-important')).toHaveAttribute('aria-pressed', 'true');
    const rows = page.getByTestId('audit-row');
    await expect(rows.first()).toBeVisible();
    // "Važno" holds the price, the refusal, the pause; not the order itself.
    await expect(page.locator('[data-action="product.price_changed"]')).toContainText(
      /„Espresso” promijenjena je s 1,50\s€ na 1,70\s€/,
    );
    await expect(page.locator('[data-action="order.cancelled"]').first()).toContainText(
      /Stol 4.*Nema nikoga za stolom/,
    );
    await expect(page.locator('[data-action="table.ordering_changed"]').first()).toContainText(
      'Stol 5',
    );
    await expect(page.locator('[data-action="order.created"]')).toHaveCount(0);
    await expect(page.locator('[data-important="false"]')).toHaveCount(0);
    await settle(page);
    await expectAccessible(page);
    await page.screenshot({ path: shot('audit-1-important'), fullPage: true });

    await page.getByTestId('audit-scope-all').click();
    await expect(page.locator('[data-action="order.created"]').first()).toBeVisible();
    const text = (await rows.allInnerTexts()).join(' | ');
    expect(text).not.toMatch(UUID);
    expect(text).not.toMatch(/[{}[\]"]/);
    await page.screenshot({ path: shot('audit-2-all'), fullPage: true });

    // Every entry opens "Prije → Poslije" in words.
    const count = await rows.count();
    for (let index = 0; index < count; index += 1) {
      await rows.nth(index).getByTestId('audit-open').click();
      const detail = page.getByTestId('audit-detail');
      await expect(detail).toBeVisible();
      const words = await detail.innerText();
      expect(words).not.toMatch(UUID);
      expect(words).not.toMatch(/[{}[\]"]/);
      expect(words).not.toMatch(/requestId|ipHash|userAgent|Mozilla/);
      const action = await rows.nth(index).getAttribute('data-action');
      if (action === 'product.price_changed') {
        await expect(detail.getByTestId('audit-changes')).toContainText('Cijena');
        await expect(detail.getByTestId('audit-changes')).toContainText('1,50 €');
        await expect(detail.getByTestId('audit-changes')).toContainText('1,70 €');
        await expectAccessible(page);
        await page.screenshot({ path: shot('audit-3-before-after') });
      }
      await page.getByRole('dialog').getByRole('button', { name: 'Zatvori' }).click();
      await expect(detail).toBeHidden();
    }
  } finally {
    await context.close();
  }
});
