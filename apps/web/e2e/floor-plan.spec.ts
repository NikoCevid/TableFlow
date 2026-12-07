import { mkdirSync } from 'node:fs';
import { type Locator, type Page, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  demoVenueId,
  enrolMfa,
  expectAccessible,
  extraUser,
  extraWaiter,
  query,
  signIn,
} from './support.ts';

/**
 * The floor plan editor (A-183), on a 1280×800 tablet with touch: the platform
 * administrator lays out a space, a new table gets its QR code, the plan is
 * locked and published, and staff see it with nothing to move. Screenshots for
 * the report go to docs/design/screens/.
 */

const SCREENS = new URL('../../../docs/design/screens/', import.meta.url);
mkdirSync(SCREENS, { recursive: true });
const shot = (name: string) => new URL(name, SCREENS).pathname.replace(/^\/([A-Za-z]:)/, '$1');

test.describe.configure({ mode: 'serial' });

/**
 * The venue of this run: opened by the first test through the platform's API,
 * so that every run (and `--repeat-each`) starts from a venue with no floor
 * plan, whatever an earlier run left behind (A-199).
 */
const VENUE = 'Kafić Tlocrt';
let venueId = '';
let tableNumber = '';

/** Where an element of the plan is: its box on the screen. */
async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (box === null) throw new Error('not on the screen');
  return box;
}

async function centreOf(locator: Locator) {
  const box = await boxOf(locator);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** A drag by mouse, in steps, as a hand would. */
async function drag(page: Page, from: { x: number; y: number }, by: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let step = 1; step <= 8; step += 1) {
    await page.mouse.move(from.x + (by.x * step) / 8, from.y + (by.y * step) / 8);
  }
  await page.mouse.up();
}

/** Two fingers moving apart over the plan: a pinch, through real touch events. */
async function pinchOut(page: Page, at: { x: number; y: number }) {
  const cdp = await page.context().newCDPSession(page);
  const points = (spread: number) => [
    { x: at.x - spread, y: at.y, id: 1 },
    { x: at.x + spread, y: at.y, id: 2 },
  ];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(40) });
  for (let spread = 50; spread <= 140; spread += 10) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(spread) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

const canvas = (page: Page) => page.getByTestId('plan-canvas');

/**
 * Lays out a café like the design (docs/design/floor-plan-board.png): walls, a
 * bar with stools, WC, kitchen, a lounge and six tables, five of them new. The
 * table already on the draft is kept; without one, table `keepNumber` is made.
 * Answers the draft's new version.
 */
async function furnish(page: Page, venue: string, keepNumber: string): Promise<number> {
  const base = `${API}/platform/venues/${venue}/floor-plans`;
  const headers = { Origin: WEB_ORIGIN };
  const list = (await (await page.request.get(base)).json()) as { id: string }[];
  const planId = list[0]?.id ?? '';
  const detail = (await (await page.request.get(`${base}/${planId}`)).json()) as {
    version: number;
    draft: { elements: { type: string; tableId?: string; id: string }[] };
  };
  const kept = detail.draft.elements.find((element) => element.type === 'table');
  const tables: {
    id: string;
    shape: 'round' | 'square' | 'rectangle';
    x: number;
    y: number;
    w: number;
    h: number;
  }[] = [];
  const add = async (number: string, capacity: number) => {
    const response = await page.request.post(`${base}/tables`, {
      headers,
      data: { number, capacity },
    });
    expect(response.status(), await response.text()).toBe(201);
    return ((await response.json()) as { table: { id: string } }).table.id;
  };
  tables.push({
    id: kept?.tableId ?? (await add(keepNumber, 4)),
    shape: 'square',
    x: 440,
    y: 300,
    w: 90,
    h: 90,
  });
  tables.push({
    id: await add(`${keepNumber}1`, 4),
    shape: 'square',
    x: 140,
    y: 300,
    w: 90,
    h: 90,
  });
  tables.push({
    id: await add(`${keepNumber}2`, 6),
    shape: 'rectangle',
    x: 120,
    y: 520,
    w: 150,
    h: 80,
  });
  tables.push({ id: await add(`${keepNumber}3`, 4), shape: 'round', x: 440, y: 520, w: 90, h: 90 });
  tables.push({
    id: await add(`${keepNumber}4`, 2),
    shape: 'round',
    x: 880,
    y: 540,
    w: 100,
    h: 100,
  });
  tables.push({
    id: await add(`${keepNumber}5`, 2),
    shape: 'round',
    x: 1050,
    y: 640,
    w: 100,
    h: 100,
  });
  let n = 0;
  const id = () => `0192f000-0000-7000-8000-${String((n += 1)).padStart(12, '0')}`;
  const at = (type: string, x: number, y: number, w: number, h: number, extra = {}) => ({
    id: id(),
    type,
    x,
    y,
    w,
    h,
    rotation: 0,
    ...extra,
  });
  const elements = [
    at('zone', 0, 0, 1200, 800, { material: 'wood' }),
    at('zone', 700, 0, 500, 300, { material: 'tile' }),
    at('zone', 820, 480, 380, 320, { material: 'carpet' }),
    at('wc', 0, 0, 220, 180),
    at('kitchen', 900, 0, 300, 160),
    at('wall', 220, 0, 20, 180),
    at('wall', 700, 0, 20, 140),
    at('wall', 820, 480, 20, 320),
    at('bar', 760, 190, 400, 70),
    ...[0, 1, 2, 3, 4].map((i) => at('bar_stool', 790 + i * 70, 280, 40, 40)),
    at('plant', 260, 20, 60, 60),
    at('plant', 640, 20, 60, 60),
    at('plant', 20, 720, 60, 60),
    at('plant', 740, 720, 60, 60),
    at('pillar', 600, 420, 50, 50),
    at('door', 520, 710, 90, 90),
    at('label', 500, 660, 160, 40, { text: 'ULAZ' }),
    ...tables.map((table) =>
      table.id === kept?.tableId
        ? {
            ...at('table', table.x, table.y, table.w, table.h),
            id: kept.id,
            shape: table.shape,
            tableId: table.id,
          }
        : {
            ...at('table', table.x, table.y, table.w, table.shape === 'round' ? table.w : table.h),
            shape: table.shape,
            tableId: table.id,
          },
    ),
  ];
  const saved = await page.request.put(`${base}/${planId}/draft`, {
    headers: { ...headers, 'If-Match': `"${String(detail.version)}"` },
    data: { schemaVersion: 1, width: 1200, height: 800, elements },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  return ((await saved.json()) as { version: number }).version;
}

/**
 * The board's specs (board-plan, plan-journey: this project runs before them)
 * work on the DEMO venue with that café published on it. This spec lays out a
 * venue of its own (A-199), so the same café is published on the demo venue
 * through the same API, once: a repetition finds it there already.
 */
async function publishOnDemoVenue(page: Page): Promise<void> {
  const demo = await demoVenueId();
  const [published] = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM floor_plans
      WHERE venue_id = $1 AND published_number IS NOT NULL AND deleted_at IS NULL`,
    [demo],
  );
  if ((published?.n ?? 0) > 0) return;
  const base = `${API}/platform/venues/${demo}/floor-plans`;
  const headers = { Origin: WEB_ORIGIN };
  const created = await page.request.post(base, { headers, data: { name: 'Unutra' } });
  expect(created.status(), await created.text()).toBe(201);
  const planId = ((await created.json()) as { id: string }).id;
  const numbers = await query<{ number: string }>(
    `SELECT number FROM tables WHERE venue_id = $1 AND deleted_at IS NULL`,
    [demo],
  );
  const next = Math.max(0, ...numbers.map((row) => Number(row.number)).filter(Number.isFinite)) + 1;
  const version = await furnish(page, demo, String(next));
  const done = await page.request.post(`${base}/${planId}/publish`, {
    headers: { ...headers, 'If-Match': `"${String(version)}"` },
  });
  expect(done.status(), await done.text()).toBe(200);
}
/** Where an element is on the plan (centimetres), from its drawing. */
const positionOf = async (locator: Locator) => {
  const transform = (await locator.getAttribute('transform')) ?? '';
  const [, x, y] = /translate\(([-\d.]+) ([-\d.]+)\)/.exec(transform) ?? [];
  return { x: Number(x), y: Number(y) };
};
const planScale = async (page: Page) => {
  const transform = (await canvas(page).locator('> g').first().getAttribute('transform')) ?? '';
  return Number(/scale\(([\d.]+)\)/.exec(transform)?.[1] ?? Number.NaN);
};
const tableOnPlan = (page: Page) => canvas(page).locator('[data-type="table"]');
const saved = (page: Page) => expect(page.getByTestId('fp-save')).toHaveText('Spremljeno');

test('the platform administrator lays out a space, adds a table and publishes it', async ({
  page,
}) => {
  const label = `fp${String(Date.now())}`;
  const admin = await extraUser('platform', label);
  await signIn(page, admin.email);
  await enrolMfa(page);
  const opened = await page.request.post(`${API}/platform/venues`, {
    headers: { Origin: WEB_ORIGIN },
    data: { name: VENUE, ownerEmail: `owner-${label}@kafic-tlocrt.test` },
  });
  expect(opened.status(), await opened.text()).toBe(201);
  venueId = ((await opened.json()) as { id: string }).id;
  await page.goto('/platform');
  // The console: open the venue's workspace, then its floor plan tab (A-188).
  await page
    .getByRole('link', { name: `Otvori: ${VENUE}` })
    .and(page.locator(`[href$="/platform/venues/${venueId}"]`))
    .click();
  await expect(page.getByTestId('workspace-banner')).toContainText(
    `Uređujete ${VENUE} kao administrator platforme`,
  );
  await page
    .getByRole('navigation', { name: 'Radni prostor' })
    .getByRole('link', { name: 'Tlocrt' })
    .click();
  await expect(page.getByText('Lokal još nema tlocrt.', { exact: false })).toBeVisible();

  // A space: unlocked at once, with an empty draft.
  await page.getByRole('button', { name: 'Dodaj prostor' }).click();
  await page.getByLabel('Naziv prostora').fill('Unutra');
  await page.getByRole('button', { name: 'Spremi' }).click();
  await expect(page.getByRole('tab', { name: 'Unutra' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('fp-state')).toHaveText('Otključano');

  // A floor: tap it in the palette, then tap the plan.
  const centre = await centreOf(canvas(page));
  await page.locator('[data-kind="zone_wood"]').tap();
  await expect(page.getByText('Dodirnite mjesto na tlocrtu: Pod: drvo')).toBeVisible();
  await page.touchscreen.tap(centre.x, centre.y);
  await expect(canvas(page).locator('[data-type="zone"]')).toHaveCount(1);

  // A bar, dragged from the palette onto the plan.
  await page.locator('[data-kind="bar"]').scrollIntoViewIfNeeded();
  const bar = await centreOf(page.locator('[data-kind="bar"]'));
  await drag(page, bar, { x: centre.x + 200 - bar.x, y: centre.y - 150 - bar.y });
  await expect(canvas(page).locator('[data-type="bar"]')).toHaveCount(1);

  // A table: a real table is made with it, with its QR code.
  await page.locator('[data-kind="table_round"]').scrollIntoViewIfNeeded();
  await page.locator('[data-kind="table_round"]').tap();
  await page.touchscreen.tap(centre.x - 150, centre.y + 60);
  const dialog = page.getByRole('dialog', { name: 'Novi stol' });
  await expect(dialog).toBeVisible();
  tableNumber = (await dialog.getByLabel('Broj stola').inputValue()).trim();
  await dialog.getByLabel('Broj mjesta').fill('4');
  await dialog.getByRole('button', { name: 'Dodaj stol' }).click();
  await expect(tableOnPlan(page)).toHaveCount(1);
  const panel = page.getByTestId('fp-table-panel');
  await expect(panel.getByRole('heading', { name: `Stol ${tableNumber}` })).toBeVisible();
  await expect(panel.getByText('Neaktivan do objave tlocrta')).toBeVisible();
  await expect(panel.getByRole('img', { name: `QR kod ${tableNumber}` })).toBeVisible();
  await expect(panel.getByRole('link', { name: 'Preuzmi QR' })).toBeVisible();
  const [made] = await query<{ active: boolean; awaiting_floor_plan: boolean }>(
    `SELECT active, awaiting_floor_plan FROM tables WHERE venue_id = $1 AND number = $2 AND deleted_at IS NULL`,
    [venueId, tableNumber],
  );
  expect(made).toEqual({ active: false, awaiting_floor_plan: true });

  // Moved by a finger's worth of dragging; one gesture is one step back.
  await saved(page);
  const before = await positionOf(tableOnPlan(page));
  await drag(page, await centreOf(tableOnPlan(page)), { x: 120, y: 0 });
  await expect
    .poll(async () => (await positionOf(tableOnPlan(page))).x)
    .toBeGreaterThan(before.x + 100);
  await saved(page);
  await page.getByRole('button', { name: 'Poništi' }).click();
  await expect.poll(async () => (await positionOf(tableOnPlan(page))).x).toBe(Math.round(before.x));
  await page.getByRole('button', { name: 'Ponovi' }).click();
  await expect
    .poll(async () => (await positionOf(tableOnPlan(page))).x)
    .toBeGreaterThan(before.x + 100);

  // The keyboard: focused, an arrow moves it, Ctrl+Z takes it back.
  await tableOnPlan(page).focus();
  const keyed = await positionOf(tableOnPlan(page));
  await page.keyboard.press('ArrowDown');
  await expect.poll(async () => (await positionOf(tableOnPlan(page))).y).toBe(keyed.y + 10);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await positionOf(tableOnPlan(page))).y).toBe(Math.round(keyed.y));

  // Two fingers zoom the plan.
  const scale = await planScale(page);
  const stage = await boxOf(canvas(page));
  await pinchOut(page, { x: stage.x + stage.width / 2, y: stage.y + 120 });
  await expect.poll(() => planScale(page)).toBeGreaterThan(scale * 1.3);
  await page.getByRole('button', { name: 'Cijeli tlocrt' }).click();

  // The draft is saved by itself, and staff do not see it yet.
  await saved(page);
  const staffBefore = await query<{ n: string }>(
    `SELECT count(*) AS n FROM floor_plans WHERE venue_id = $1 AND published_number IS NOT NULL`,
    [venueId],
  );
  expect(Number(staffBefore[0]?.n)).toBe(0);

  // A café's room for the screenshots, through the same API the editor uses.
  await furnish(page, venueId, tableNumber);
  await page.reload();
  await expect(page.getByTestId('fp-state')).toHaveText('Otključano');
  await expect(tableOnPlan(page)).toHaveCount(6);

  // Selected, with its handles: screenshot 1 and the table's panel: screenshot 3.
  await canvas(page).locator(`[data-number="${tableNumber}"]`).click();
  await expect(page.getByTestId('handle-resize')).toBeVisible();
  await expect(page.getByTestId('handle-rotate')).toBeVisible();
  const handle = await boxOf(page.getByTestId('handle-resize').locator('circle').first());
  expect(handle.width).toBeGreaterThanOrEqual(44);
  await expectAccessible(page);
  await page.screenshot({ path: shot('1-editor-unlocked.png') });
  // The panel scrolls: its QR code in view, with the plan beside it.
  await panel.getByRole('button', { name: 'Ispiši QR' }).scrollIntoViewIfNeeded();
  await expect(panel.getByRole('link', { name: 'Preuzmi QR' })).toBeInViewport();
  await page.screenshot({ path: shot('3-new-table-panel.png') });

  // Locked and published: no palette, no handles, nothing moves.
  const ourTable = canvas(page).locator(`[data-number="${tableNumber}"]`);
  await page.getByRole('button', { name: 'Zaključaj i objavi' }).click();
  await expect(page.getByTestId('fp-state')).toHaveText('Zaključano');
  await expect(page.getByText('Objavljeno. Konobari vide novi raspored.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Elementi' })).toHaveCount(0);
  await expect(page.getByTestId('handle-resize')).toHaveCount(0);
  const locked = await positionOf(ourTable);
  await drag(page, await centreOf(ourTable), { x: 150, y: 80 });
  // The plan pans with the drag; the table keeps its place on the plan.
  await page.getByRole('button', { name: 'Cijeli tlocrt' }).click();
  await expect.poll(async () => (await positionOf(ourTable)).x).toBe(Math.round(locked.x));
  await expectAccessible(page);
  await page.screenshot({ path: shot('2-editor-locked.png') });

  // The new table goes live with the plan.
  const [live] = await query<{ active: boolean; awaiting_floor_plan: boolean }>(
    `SELECT active, awaiting_floor_plan FROM tables WHERE venue_id = $1 AND number = $2 AND deleted_at IS NULL`,
    [venueId, tableNumber],
  );
  expect(live).toEqual({ active: true, awaiting_floor_plan: false });

  await publishOnDemoVenue(page);
});

test('a waiter sees the published plan, with nothing to move or add', async ({ page }) => {
  const waiter = await extraWaiter(`fp${String(Date.now())}`, venueId);
  await signIn(page, waiter.email);
  await expect(page.getByRole('heading', { name: 'Odaberite lokal' })).toBeVisible();
  await page.goto(`/venues/${venueId}/floor-plan`);
  await expect(page.getByRole('tab', { name: 'Unutra' })).toBeVisible();
  const table = canvas(page).locator(`[data-number="${tableNumber}"]`);
  await expect(table).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Elementi' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Otključaj|Zaključaj|Odbaci/ })).toHaveCount(0);
  await expect(page.getByTestId('handle-resize')).toHaveCount(0);
  const before = await positionOf(table);
  await drag(page, await centreOf(table), { x: 120, y: 60 });
  await page.getByRole('button', { name: 'Cijeli tlocrt' }).click();
  await expect.poll(async () => await positionOf(table)).toEqual(before);
  await expectAccessible(page);
  await page.screenshot({ path: shot('4-waiter-plan.png') });
});

test('an owner has no editor: not in the administration, refused on the page', async ({ page }) => {
  const owner = await extraUser('owner', `fp${String(Date.now())}`, venueId);
  await signIn(page, owner.email);
  await expect(page).toHaveURL(/\/venues$/);
  await page.goto(`/venues/${venueId}/admin`);
  await expect(page.getByRole('heading', { name: 'Pregled' })).toBeVisible();
  // A-213: the owner sees the plan live (read only), never the editor.
  await expect(page.getByRole('link', { name: 'Tlocrt', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Tlocrt uživo' })).toBeVisible();
  await page.goto(`/platform/venues/${venueId}/floor-plans`);
  await expect(page.getByText('Samo za administratore platforme.')).toBeVisible();
  await expect(page.getByTestId('plan-canvas')).toHaveCount(0);
});

test('the editor fits a 1024×768 tablet', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const admin = await extraUser('platform', `fps${String(Date.now())}`);
  await signIn(page, admin.email);
  await enrolMfa(page);
  await page.goto(`/platform/venues/${venueId}/floor-plans`);
  await page.getByRole('button', { name: 'Otključaj za uređivanje' }).click();
  await expect(page.getByTestId('fp-state')).toHaveText('Otključano');
  await tableOnPlan(page).first().click();
  for (const part of [
    page.getByRole('heading', { name: 'Elementi' }),
    canvas(page),
    page.getByTestId('fp-table-panel'),
  ]) {
    const box = await boxOf(part);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(1024);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1024);
  // Back to the published version, after asking.
  await page.getByRole('button', { name: 'Odbaci nacrt' }).click();
  await page
    .getByRole('dialog', { name: 'Odbaciti nacrt?' })
    .getByRole('button', { name: 'Odbaci nacrt' })
    .click();
  await expect(page.getByTestId('fp-state')).toHaveText('Zaključano');
});

test('the editor tells a waiting table from a live one, with a legend and named tools', async ({
  page,
}) => {
  const admin = await extraUser('platform', `fpl${String(Date.now())}`);
  await signIn(page, admin.email);
  await enrolMfa(page);
  await page.goto(`/platform/venues/${venueId}/floor-plans`);
  await page.getByRole('button', { name: 'Otključaj za uređivanje' }).click();
  await expect(page.getByTestId('fp-state')).toHaveText('Otključano');

  // Every tool has a name, a tooltip and room for a finger.
  for (const name of [
    'Poništi',
    'Ponovi',
    'Smanji',
    'Povećaj',
    'Pomakni lijevo',
    'Pomakni desno',
  ]) {
    const tool = page.getByRole('button', { name, exact: true });
    await expect(tool).toHaveAttribute('title', name);
    const box = await boxOf(tool);
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }

  // A new table waits for the publication, and looks it. Armed first: the hint
  // it shows above the plan moves the plan, so the plan is measured after it.
  await page.locator('[data-kind="table_square"]').scrollIntoViewIfNeeded();
  await page.locator('[data-kind="table_square"]').tap();
  await expect(page.getByText('Dodirnite mjesto na tlocrtu: Kvadratni stol')).toBeVisible();
  const transform = (await canvas(page).locator('> g').first().getAttribute('transform')) ?? '';
  const [, vx, vy, scale] =
    /translate\(([-\d.]+) ([-\d.]+)\) scale\(([\d.]+)\)/.exec(transform)?.map(Number) ?? [];
  const stage = await boxOf(canvas(page));
  await page.touchscreen.tap(
    stage.x + (vx ?? 0) + 690 * (scale ?? 1),
    stage.y + (vy ?? 0) + 420 * (scale ?? 1),
  );
  // The tap opens the dialog, and the browser's click that follows a finger's
  // tap must not press what opened under it ("Odustani"): it stays open (A-199).
  const dialog = page.getByRole('dialog', { name: 'Novi stol' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Broj stola')).toBeVisible();
  const waiting = (await dialog.getByLabel('Broj stola').inputValue()).trim();
  await dialog.getByRole('button', { name: 'Dodaj stol' }).click();
  const fresh = canvas(page).locator(`[data-number="${waiting}"]`);
  await expect(fresh.locator('.tf-fp-table--pending')).toHaveCount(1);
  await expect(fresh).toHaveAttribute('aria-label', `Stol ${waiting} (čeka objavu)`);
  // A clock with a tooltip, inside the table's own top: it covers nothing around it.
  await expect(fresh.locator('.tf-fp-clock title')).toHaveText('čeka objavu');
  const clock = await boxOf(fresh.locator('.tf-fp-clock-face'));
  const top = await boxOf(fresh.locator('.tf-fp-table-top'));
  expect(clock.x).toBeGreaterThanOrEqual(top.x - 1);
  expect(clock.y).toBeGreaterThanOrEqual(top.y - 1);
  expect(clock.x + clock.width).toBeLessThanOrEqual(top.x + top.width + 1);
  expect(clock.y + clock.height).toBeLessThanOrEqual(top.y + top.height + 1);
  const live = canvas(page).locator(`[data-number="${tableNumber}"]`);
  await expect(live.locator('.tf-fp-table--free')).toHaveCount(1);
  await expect(live.locator('.tf-fp-clock')).toHaveCount(0);

  const legend = page.getByRole('list', { name: 'Legenda' });
  await expect(legend).toContainText('Aktivan stol');
  await expect(legend).toContainText('Čeka objavu');
  await expect(legend).toContainText('Odabrano');

  await live.click();
  await expect(page.getByTestId('handle-resize')).toBeVisible();
  await expectAccessible(page);
  await page.screenshot({ path: shot('8-editor-polished.png') });

  await page.getByRole('button', { name: 'Odbaci nacrt' }).click();
  await page
    .getByRole('dialog', { name: 'Odbaciti nacrt?' })
    .getByRole('button', { name: 'Odbaci nacrt' })
    .click();
  await expect(page.getByTestId('fp-state')).toHaveText('Zaključano');
});
