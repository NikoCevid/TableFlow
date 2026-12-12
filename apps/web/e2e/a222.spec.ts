import { mkdirSync } from 'node:fs';
import { type Browser, type BrowserContext, type Page, expect, test } from '@playwright/test';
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
  watchCsp,
} from './support.ts';

/**
 * A-222, night mode: the guest's pages, the waiters' board and the owner's live
 * plan follow the device or what was chosen; the administration, print and the
 * print shop's material stay light. On a venue of its own.
 * Screenshots go to docs/design/screens/a222/ (kept out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL('../../../docs/design/screens/a222/', import.meta.url);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const stamp = String(Date.now()).slice(-6);

/** --tf-bg of each palette. */
const LIGHT = 'rgb(247, 245, 239)';
const DARK = 'rgb(27, 24, 20)';
const PHONE = { width: 320, height: 640 };
const TABLET = { width: 1180, height: 820 };

let venueId = '';
let waiter = '';
let colleague = '';
let owner = '';
let platform: Page;
/** Numbers of the tables on the plan: free, with a new order, accepted. */
const TABLES = ['1', '2', '3', '4'] as const;
const tableIds: string[] = [];

const insert = async (text: string, params: unknown[]): Promise<string> =>
  (await query<{ id: string }>(`${text} RETURNING id`, params))[0]?.id ?? '';

const body = (page: Page) => page.locator('body');
const themeButton = (page: Page) => page.getByRole('button', { name: /^Izgled: / });

async function choose(page: Page, name: 'Automatski' | 'Svijetlo' | 'Tamno'): Promise<void> {
  await themeButton(page).click();
  await page.getByRole('list', { name: 'Izgled' }).getByRole('button', { name }).click();
  await expect(themeButton(page)).toHaveAccessibleName(`Izgled: ${name}`);
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}

async function phone(
  browser: Browser,
  colorScheme: 'light' | 'dark' = 'light',
): Promise<BrowserContext> {
  return browser.newContext({
    viewport: PHONE,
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
  await expect(page.getByRole('heading', { name: 'Kava s mlijekom' })).toBeVisible();
}

/** Orders one coffee through the page: menu, basket, the order's own page. */
async function order(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Dodaj Kava s mlijekom', exact: true }).click();
  await page.locator('.guest-basket-bar__link').click();
  await expect(page).toHaveURL(/\/cart$/);
}

/**
 * The colours of every frame from the very first one of each page load, as the
 * person sees them. Nothing but the right theme may be among them.
 */
async function watchFrames(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const seen = new Set<string>();
    (window as unknown as { tableflowFrames: Set<string> }).tableflowFrames = seen;
    const look = () => {
      const shown = document.querySelector('body');
      if (shown !== null) seen.add(getComputedStyle(shown).backgroundColor);
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  return () =>
    page.evaluate(() => [
      ...(window as unknown as { tableflowFrames: Set<string> }).tableflowFrames,
    ]);
}

test.beforeAll(async ({ browser }) => {
  venueId = await insert(`INSERT INTO venues (id, name, city) VALUES (tf_uuidv7(), $1, 'Split')`, [
    `Noćna kavana ${stamp}`,
  ]);
  const category = await insert(
    `INSERT INTO categories (id, venue_id, name_i18n, sort_order) VALUES (tf_uuidv7(), $1, $2::jsonb, 1)`,
    [venueId, JSON.stringify({ hr: 'Pića', en: 'Drinks' })],
  );
  const products: [string, number, boolean][] = [
    ['Kava s mlijekom', 220, true],
    ['Limunada', 350, true],
    ['Ožujsko 0,5 l', 400, true],
    ['Crno vino', 380, false],
  ];
  for (const [index, [name, price, available]] of products.entries()) {
    await sql(
      `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross, sort_order, available)
       VALUES (tf_uuidv7(), $1, $2, $3::jsonb, $4, $5, $6)`,
      [venueId, category, JSON.stringify({ hr: name }), price, index, available],
    );
  }
  waiter = (await extraWaiter(`a222${stamp}`, venueId)).email;
  colleague = (await extraWaiter(`a222b${stamp}`, venueId)).email;
  owner = (await extraUser('owner', `a222${stamp}`, venueId)).email;

  // The platform sets the tables on a plan, as it does for a café.
  platform = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await signIn(platform, (await extraUser('platform', `a222${stamp}`)).email);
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
      width: 900,
      height: 600,
      elements: [
        at('zone', 0, 0, 900, 600, { material: 'wood' }),
        at('zone', 600, 380, 300, 220, { material: 'tile' }),
        at('wall', 0, 0, 900, 20),
        at('window', 200, 0, 200, 20),
        at('bar', 40, 60, 240, 70),
        at('bar_stool', 80, 150, 35, 35),
        at('bar_stool', 140, 150, 35, 35),
        at('wc', 740, 440, 130, 130),
        at('plant', 820, 60, 60, 60),
        at('pillar', 560, 270, 50, 50),
        at('label', 620, 60, 160, 40, { text: 'Uz prozor' }),
        ...tableIds.map((tableId, index) =>
          at('table', 60 + index * 210, 250, 110, 110, {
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
});

test.afterAll(async () => {
  await platform.context().close();
});

test('1. "Automatski" follows the device; a choice wins over it and is remembered', async ({
  browser,
}) => {
  const context = await phone(browser, 'dark');
  const page = await context.newPage();
  const violations = await watchCsp(page);
  try {
    await seat(page, 0);
    await expect(themeButton(page)).toHaveAccessibleName('Izgled: Automatski');
    await expect(body(page)).toHaveCSS('background-color', DARK);
    // The evening comes or goes while the page is open.
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(body(page)).toHaveCSS('background-color', LIGHT);
    await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute(
      'content',
      '#f7f5ef',
    );

    await choose(page, 'Tamno');
    await expect(body(page)).toHaveCSS('background-color', DARK);
    await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
    for (const bar of await page.locator('meta[name="theme-color"]').all()) {
      await expect(bar).toHaveAttribute('content', '#1b1814');
    }
    await page.reload();
    await expect(themeButton(page)).toHaveAccessibleName('Izgled: Tamno');
    await expect(body(page)).toHaveCSS('background-color', DARK);

    await page.emulateMedia({ colorScheme: 'dark' });
    await choose(page, 'Svijetlo');
    await page.reload();
    await expect(body(page)).toHaveCSS('background-color', LIGHT);

    // One word in a cookie of its own, for a year; the staff's is untouched.
    const cookies = await context.cookies();
    const cookie = cookies.find(({ name }) => name === 'tf_theme');
    expect(cookie).toMatchObject({ value: 'light', path: '/', sameSite: 'Lax' });
    const days = ((cookie?.expires ?? 0) - Date.now() / 1000) / 86_400;
    expect(days).toBeGreaterThan(364);
    expect(days).toBeLessThanOrEqual(365.1);
    expect(cookies.map(({ name }) => name)).not.toContain('tf_staff_theme');

    // Back to the device's own setting. Targets are big enough for a finger.
    await themeButton(page).click();
    for (const target of [
      themeButton(page),
      ...(await page.locator('.language__list button').all()),
    ]) {
      const box = await target.boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(44);
      expect(box?.height).toBeGreaterThanOrEqual(44);
    }
    await page.keyboard.press('Escape');
    await expect(themeButton(page)).toBeFocused();
    await choose(page, 'Automatski');
    await expect(body(page)).toHaveCSS('background-color', DARK);
    expect(violations).toEqual([]);
  } finally {
    await context.close();
  }
});

test('2. no page is ever drawn in the wrong theme first', async ({ browser }) => {
  // Chosen against the device, both ways round, and decided by the device.
  for (const [device, chosen, colour] of [
    ['light', 'dark', DARK],
    ['dark', 'light', LIGHT],
    ['dark', null, DARK],
  ] as const) {
    const context = await phone(browser, device);
    try {
      const page = await context.newPage();
      await seat(page, 0);
      if (chosen !== null) {
        await context.addCookies([{ name: 'tf_theme', value: chosen, url: WEB_ORIGIN }]);
      }
      const frames = await watchFrames(page);
      for (const path of ['/menu', '/cart', '/privatnost']) {
        await page.goto(path);
        await settle(page);
        expect(await frames(), `${path}, device ${device}, chosen ${String(chosen)}`).toEqual([
          colour,
        ]);
      }
      // It is in the document itself, before any script runs.
      const html = await (await context.request.get(`${WEB_ORIGIN}/menu`)).text();
      expect(html).toMatch(new RegExp(`<html[^>]* data-theme="${chosen ?? 'auto'}"`));
    } finally {
      await context.close();
    }
  }
});

test('3. menu, basket and the order in both themes: readable, and on a narrow phone', async ({
  browser,
}) => {
  for (const [index, [theme, name]] of (
    [
      ['Svijetlo', 'light'],
      ['Tamno', 'dark'],
    ] as const
  ).entries()) {
    const context = await phone(browser);
    const page = await context.newPage();
    try {
      await seat(page, index + 1);
      await choose(page, theme);
      await settle(page);
      const wide = () =>
        page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
      await expectAccessible(page);
      expect(await wide()).toBe(0);
      await page.screenshot({ path: shot(`guest-1-menu-${name}`) });
      await themeButton(page).click();
      await expectAccessible(page);
      await page.screenshot({ path: shot(`guest-2-theme-menu-${name}`) });
      await page.keyboard.press('Escape');

      await order(page);
      await settle(page);
      await expect(page.locator('.guest-toast .tf-toast')).toHaveCount(0);
      await expectAccessible(page);
      expect(await wide()).toBe(0);
      await page.screenshot({ path: shot(`guest-3-cart-${name}`), fullPage: true });
      await page.getByRole('button', { name: /^Pošalji narudžbu/ }).click();
      await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}\?placed=1$/);
      await settle(page);
      await expectAccessible(page);
      expect(await wide()).toBe(0);
      await page.screenshot({ path: shot(`guest-4-placed-${name}`), fullPage: true });
      await page.goto(page.url().replace('?placed=1', ''));
      await settle(page);
      await expectAccessible(page);
      expect(await wide()).toBe(0);
      await page.screenshot({ path: shot(`guest-5-order-${name}`), fullPage: true });
    } finally {
      await context.close();
    }
  }
});

test('4. the board: free, new and accepted tell themselves apart in both themes; the choice is the tablet’s', async ({
  browser,
}) => {
  // Tables 2 and 3 ordered above. Table 3 is accepted; 1 and 4 are free.
  const api = await staffApi(waiter);
  try {
    const [placed] = await query<{ id: string; version: number }>(
      'SELECT id, version FROM orders WHERE table_id = $1',
      [tableIds[2]],
    );
    const accepted = await api.api.post(
      `${API}/venues/${venueId}/orders/${placed?.id ?? ''}/transitions`,
      { headers: { 'If-Match': `"${String(placed?.version)}"` }, data: { to: 'CONFIRMED' } },
    );
    expect(accepted.status(), await accepted.text()).toBe(200);
  } finally {
    await api.api.dispose();
  }

  const context = await browser.newContext({ viewport: TABLET, hasTouch: true });
  const page = await context.newPage();
  const onPlan = (number: string) =>
    page.getByTestId('plan-canvas').locator(`[data-type="table"][data-number="${number}"]`);
  try {
    await signIn(page, waiter);
    await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/orders$`));
    await expect(page.getByTestId('connection')).toHaveAttribute('data-state', 'connected');
    for (const [theme, name] of [
      ['Svijetlo', 'light'],
      ['Tamno', 'dark'],
    ] as const) {
      await choose(page, theme);
      await expect(onPlan('1').locator('.tf-fp-table--free')).toHaveCount(1);
      await expect(onPlan('2').locator('.tf-fp-table--new')).toHaveCount(1);
      await expect(onPlan('3').locator('.tf-fp-table--accepted')).toHaveCount(1);
      // Never the colour alone: a bell and words, a tick and words.
      await expect(onPlan('2').locator('[data-icon="bell"]')).toHaveCount(1);
      await expect(onPlan('2')).toContainText('Nova (1)');
      await expect(onPlan('3').locator('.tf-fp-tick')).toHaveCount(1);
      await expect(onPlan('3')).toContainText('Prihvaćeno');
      const top = (number: string) => onPlan(number).locator('.tf-fp-table-top');
      await expect(top('1')).toHaveCSS(
        'fill',
        theme === 'Tamno' ? 'rgb(61, 54, 44)' : 'rgb(255, 255, 255)',
      );
      await expect(top('2')).toHaveCSS('animation-name', 'tf-fp-flash');
      await expect(top('3')).toHaveCSS('fill', 'rgb(245, 184, 0)');
      await settle(page);
      await expectAccessible(page);
      await page.screenshot({ path: shot(`board-1-plan-${name}`), animations: 'disabled' });

      // Less motion: still, with a second edge instead.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(top('2')).toHaveCSS('animation-name', 'none');
      await expect(onPlan('2').locator('.tf-fp-inner')).toBeVisible();
      await page.emulateMedia({ reducedMotion: 'no-preference' });

      await onPlan('2').click();
      await expect(page.getByTestId('board-table-panel')).toBeVisible();
      await settle(page);
      await expectAccessible(page);
      await page.screenshot({ path: shot(`board-2-panel-${name}`), animations: 'disabled' });
      await page.getByTestId('board-table-panel').getByRole('button', { name: 'Zatvori' }).click();

      const views = page.getByRole('group', { name: 'Prikaz' });
      await views.getByRole('button', { name: 'Popis' }).click();
      await expect(page.locator('[data-column="PENDING"]')).toBeVisible();
      await settle(page);
      await expectAccessible(page);
      await page.screenshot({ path: shot(`board-3-list-${name}`), animations: 'disabled' });
      await views.getByRole('button', { name: 'Tlocrt' }).click();
    }

    // "Nije povezano" in the dark.
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await expect(page.getByTestId('connection')).not.toHaveAttribute('data-state', 'connected', {
      timeout: 40_000,
    });
    await expectAccessible(page);
    await page.screenshot({ path: shot('board-4-offline-dark'), animations: 'disabled' });
    await context.setOffline(false);

    // The same tablet, the next shift: dark for the colleague too, in their session.
    await page.getByRole('button', { name: 'Odjava' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(body(page)).toHaveCSS('background-color', LIGHT);
    await signIn(page, colleague);
    await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/orders$`));
    await expect(themeButton(page)).toHaveAccessibleName('Izgled: Tamno');
    await expect(body(page)).toHaveCSS('background-color', DARK);
    const names = (await context.cookies()).map(({ name }) => name);
    expect(names).toContain('tf_staff_theme');
    expect(names).not.toContain('tf_theme');
  } finally {
    await context.close();
  }
});

test('5. the owner’s live plan has the night mode, the rest of the administration does not', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: TABLET, colorScheme: 'dark' });
  const page = await context.newPage();
  try {
    await signIn(page, owner);
    await expect(page).toHaveURL(/\/admin$/);
    await expect(body(page)).toHaveCSS('background-color', LIGHT);
    await expect(themeButton(page)).toHaveCount(0);
    await page.goto(`/venues/${venueId}/admin/live`);
    await expect(page.getByTestId('plan-canvas')).toBeVisible();
    await expect(body(page)).toHaveCSS('background-color', DARK);
    await settle(page);
    await expectAccessible(page);
    await page.screenshot({ path: shot('owner-live-plan-dark'), animations: 'disabled' });
    // A step inside the app, without loading a page: light again, and back.
    await page.getByRole('link', { name: 'Stolovi i QR', exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/tables$/);
    await expect(body(page)).toHaveCSS('background-color', LIGHT);
    await page.goBack();
    await expect(body(page)).toHaveCSS('background-color', DARK);
  } finally {
    await context.close();
  }
});

test('6. paper is always light, whatever the screen shows', async ({ browser }) => {
  const context = await phone(browser, 'dark');
  const page = await context.newPage();
  try {
    await seat(page, 0);
    await choose(page, 'Tamno');
    await page.emulateMedia({ media: 'print' });
    await expect(body(page)).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(body(page)).toHaveCSS('color', 'rgb(0, 0, 0)');
    const token = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--tf-text').trim(),
    );
    expect(token).toBe('#2b2722');
  } finally {
    await context.close();
  }

  await platform.emulateMedia({ colorScheme: 'dark' });
  await platform
    .context()
    .addCookies(
      ['tf_theme', 'tf_staff_theme'].map((name) => ({ name, value: 'dark', url: WEB_ORIGIN })),
    );
  for (const [path, sheet] of [
    ['stands', 'stand-sheet'],
    ['waiter', 'guide'],
    ['owner', 'guide'],
  ] as const) {
    await platform.goto(`/platform/venues/${venueId}/materials/${path}`);
    if (path === 'stands') {
      await expect(platform.getByTestId('stand').first()).toBeVisible();
    }
    await expect(body(platform)).toHaveCSS('background-color', LIGHT);
    for (const media of ['screen', 'print'] as const) {
      await platform.emulateMedia({ media });
      const paper = platform.getByTestId(sheet).first();
      await expect(paper).toHaveCSS('background-color', 'rgb(255, 255, 255)');
      await expect(paper).toHaveCSS('color', 'rgb(0, 0, 0)');
    }
    await platform.emulateMedia({ media: 'screen' });
  }
});
