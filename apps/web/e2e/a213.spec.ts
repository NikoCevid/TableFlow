import { mkdirSync } from 'node:fs';
import { type Browser, type CDPSession, type Page, devices, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  Guest,
  card,
  demoVenueId,
  enrolMfa,
  expectAccessible,
  extraUser,
  openBoardAsWaiter,
  query,
  seed,
  signIn,
  sql,
  staffApi,
  tableWithCode,
  SIGNED_IN,
} from './support.ts';

/**
 * A-213 part A, after the second test on a tablet: a signed-in user is not
 * sent to sign in again; one tap adds a drink; the overview's figures never
 * overlap; the platform's search finds as one types; "Čeka N min" instead of
 * "Eskalirano"; the focus ring for the keyboard only; the board's plan moves
 * only with two fingers; the whole venue paused from the board; one ring per
 * ticket; what the owner sees and may do. Screenshots go to
 * docs/design/screens/a213/<A213_SHOTS or "run">/ (kept out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL(
  `../../../docs/design/screens/a213/${process.env.A213_SHOTS ?? 'run'}/`,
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

const tableOf = async (orderId: string) =>
  (await query<{ table_id: string }>('SELECT table_id FROM orders WHERE id = $1', [orderId]))[0]
    ?.table_id ?? '';

/** Orders other specs left waiting are dealt with: only ours are new. */
async function settleAll(venueId: string): Promise<void> {
  const waiter = await staffApi(seed.waiter);
  try {
    for (const open of await query<{ id: string }>(
      `SELECT id FROM orders WHERE venue_id = $1 AND status = 'PENDING'`,
      [venueId],
    )) {
      await waiter.settle(venueId, open.id);
    }
  } finally {
    await waiter.api.dispose();
  }
}

async function touchContext(browser: Browser, device: 'phone' | 'tablet') {
  return browser.newContext(
    device === 'phone'
      ? { ...devices['Pixel 7'] }
      : { ...devices['Desktop Chrome'], viewport: { width: 1180, height: 820 }, hasTouch: true },
  );
}

/** One finger: down, `steps` moves of `step` px upwards, up. */
async function fingerTap(cdp: CDPSession, x: number, y: number, steps: number, step: number) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let i = 1; i <= steps; i += 1) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: y - i * step }],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('1. a signed-in user who opens the sign-in page goes on, by role', async ({
  page,
  browser,
}) => {
  await signIn(page, seed.waiter);
  await expect(page).toHaveURL(SIGNED_IN);
  await page.goto('/login');
  await expect(page).toHaveURL(SIGNED_IN);
  await page.goto('/login?next=%2Faccount');
  await expect(page).toHaveURL(/\/account$/);

  const platform = await browser.newContext();
  const admin = await platform.newPage();
  try {
    const user = await extraUser('platform', `a213l${stamp}`);
    await signIn(admin, user.email);
    await enrolMfa(admin);
    await expect(admin).toHaveURL(/\/platform$/);
    await admin.goto('/login');
    await expect(admin).toHaveURL(/\/platform$/);
  } finally {
    await platform.close();
  }
});

test('2. one tap on "Dodaj" adds the drink, even when the finger moves a little', async ({
  browser,
}) => {
  const context = await touchContext(browser, 'phone');
  const page = await context.newPage();
  try {
    await page.goto(`/t/${seed.tokens[2]?.token ?? ''}`);
    await page.waitForURL(/\/menu/);
    const products = page.locator('[data-testid="product"]');
    await expect(products.first()).toBeVisible();
    const cdp = await context.newCDPSession(page);
    const basket = page.locator('.guest-basket-bar__link');

    for (const [round, moves] of [
      [1, 0],
      [2, 6],
    ] as const) {
      await page.evaluate(() => {
        // A-223: the guest's page scrolls in its own box, not the document.
        (document.querySelector('[data-guest-scroller]') ?? window).scrollTo(0, 200);
      });
      await products.nth(round).locator('.product-card__name').tap();
      const add = page.locator('.product-sheet__add');
      await expect(add).toBeVisible();
      const box = await add.boundingBox();
      if (box === null) throw new Error('no "Dodaj" on the sheet');
      const scrolled = await page.evaluate(
        () => document.querySelector('[data-guest-scroller]')?.scrollTop ?? window.scrollY,
      );
      // A tap, or a finger that slides 18 px while it presses (the tablet's case).
      await fingerTap(cdp, box.x + 24, box.y + box.height / 2, moves, 3);
      await expect(add).toBeHidden();
      // The click after the touch did not land on what lay under the finger
      // once the sheet closed (the basket bar: A-199's ghost click).
      await expect(page).toHaveURL(/\/menu$/);
      await expect(basket).toHaveAttribute('aria-label', new RegExp(`· ${String(round)} ·`));
      // The page under the sheet did not move either.
      expect(
        await page.evaluate(
          () => document.querySelector('[data-guest-scroller]')?.scrollTop ?? window.scrollY,
        ),
      ).toBe(scrolled);
    }
    await settle(page);
    await page.screenshot({ path: shot('2-guest-one-tap') });
  } finally {
    await context.close();
  }
});

test('4. the figures of the overview and the analytics never run into their labels', async ({
  page,
}) => {
  await signIn(page, seed.owner);
  await expect(page).toHaveURL(SIGNED_IN);
  const venueId = await demoVenueId();
  for (const width of [1440, 1024, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const path of ['', '/analytics']) {
      await page.goto(`/venues/${venueId}/admin${path}`);
      const stats = page.locator('.admin-stat');
      await expect(stats.first()).toBeVisible();
      for (const stat of await stats.all()) {
        const label = await stat.locator('dt').boundingBox();
        const value = await stat.locator('dd.tf-stat__value').boundingBox();
        if (label === null || value === null) continue;
        // The value is under the label, never beside it into it.
        expect(value.y, `${path || 'overview'} at ${String(width)}`).toBeGreaterThanOrEqual(
          label.y + label.height - 1,
        );
        const box = await stat.boundingBox();
        expect(value.x + value.width).toBeLessThanOrEqual((box?.x ?? 0) + (box?.width ?? 0) + 1);
      }
      if (path === '/analytics' && (width === 1440 || width === 390)) {
        await expect(page.getByTestId('stat-total')).toContainText('informativno');
        await settle(page);
        await page.screenshot({ path: shot(`4-analytics-${String(width)}`), fullPage: true });
      }
    }
  }
});

test('5. the platform finds a venue as it types: any part, any case, without diacritics', async ({
  page,
}) => {
  const user = await extraUser('platform', `a213s${stamp}`);
  await signIn(page, user.email);
  await enrolMfa(page);
  await expect(page).toHaveURL(/\/platform$/);
  const search = page.getByTestId('platform-search');
  const demo = page.getByTestId('platform-venue').filter({ hasText: 'Kafić Demo' });
  for (const typed of ['kafic', 'AFIĆ D', 'demo']) {
    await search.fill(typed);
    // No button pressed: the list follows the typing.
    await expect(demo).toBeVisible();
    await expect(page.getByTestId('platform-venue')).not.toHaveCount(0);
  }
  await search.fill('nema-takvog-lokala');
  await expect(page.getByTestId('platform-venue')).toHaveCount(0);
  await search.fill('kafic');
  await expect(demo).toBeVisible();
  await settle(page);
  await page.screenshot({ path: shot('5-platform-search') });
});

test('6. an order that waits too long says how long ("Čeka N min"), never "Eskalirano"', async ({
  page,
}) => {
  const venueId = await demoVenueId();
  await settleAll(venueId);
  await sql(`UPDATE venues SET unacknowledged_alert_seconds = 10 WHERE id = $1`, [venueId]);
  const guest = await Guest.seat(1);
  try {
    await openBoardAsWaiter(page);
    const placed = await guest.order();
    const order = card(page, placed.number);
    await expect(order).toBeVisible();
    await expect(order.getByTestId('order-waiting')).toHaveText(/^Čeka \d+ min$/, {
      timeout: 20_000,
    });
    await expect(page.getByText('Eskalirano')).toHaveCount(0);
    await settle(page);
    await page.screenshot({ path: shot('6-board-waiting') });
    // Nothing escalates any more: the worker's job and its function are gone.
    expect(await query(`SELECT 1 FROM order_escalations WHERE order_id = $1`, [placed.id])).toEqual(
      [],
    );
  } finally {
    await sql(`UPDATE venues SET unacknowledged_alert_seconds = 60 WHERE id = $1`, [venueId]);
    await guest.dispose();
    await settleAll(venueId);
  }
});

test('7. the focus ring shows for the keyboard only', async ({ page }) => {
  await page.goto('/login');
  const email = page.getByLabel('E-mail');
  const outline = () =>
    page.evaluate(() => {
      const active = document.activeElement;
      return active === null ? 'none' : getComputedStyle(active).outlineStyle;
    });
  await email.click();
  await expect(email).toBeFocused();
  expect(await outline()).toBe('none');
  await page.screenshot({ path: shot('7-focus-click') });
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Lozinka')).toBeFocused();
  expect(await outline()).toBe('solid');
  await page.screenshot({ path: shot('7-focus-keyboard') });
  // A click again: no ring.
  await page.getByLabel('E-mail').click();
  expect(await outline()).toBe('none');
  await expectAccessible(page);
});

test('8. the board\'s plan stays put: one finger selects, two fingers zoom, "Vrati prikaz"', async ({
  browser,
}) => {
  const context = await touchContext(browser, 'tablet');
  const page = await context.newPage();
  try {
    await openBoardAsWaiter(page, true, 'plan');
    const canvas = page.getByTestId('plan-canvas');
    await expect(canvas).toBeVisible();
    const view = canvas.locator(':scope > g').first();
    await expect(view).toHaveAttribute('transform', /scale/);
    const fitted = await view.getAttribute('transform');
    const box = await canvas.boundingBox();
    if (box === null) throw new Error('no plan');
    const cdp = await context.newCDPSession(page);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    // One finger that slides: nothing moves.
    await fingerTap(cdp, x, y, 8, 15);
    await expect(view).toHaveAttribute('transform', fitted ?? '');

    // Two fingers apart: the plan zooms.
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        { x: x - 40, y, id: 1 },
        { x: x + 40, y, id: 2 },
      ],
    });
    for (let i = 1; i <= 6; i += 1) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { x: x - 40 - i * 20, y, id: 1 },
          { x: x + 40 + i * 20, y, id: 2 },
        ],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(view).not.toHaveAttribute('transform', fitted ?? '');
    await settle(page);
    await page.screenshot({ path: shot('8-board-plan-zoomed') });

    // "Vrati prikaz": the whole plan again.
    await page.getByTestId('plan-reset').click();
    await expect(view).toHaveAttribute('transform', fitted ?? '');
    await expect(page.getByTestId('plan-reset')).toHaveText('Vrati prikaz');
    await settle(page);
    await page.screenshot({ path: shot('8-board-plan-reset') });
    // The waiter edits nothing: no editor, no palette.
    await expect(page.getByRole('button', { name: /Uredi tlocrt/ })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('9. the waiter stops ordering for the whole venue from the board; guests are told', async ({
  page,
  browser,
}) => {
  const venueId = await demoVenueId();
  const auditBefore = await query(
    `SELECT 1 FROM audit_logs WHERE venue_id = $1 AND action = 'venue.ordering_changed'`,
    [venueId],
  );
  const guestContext = await touchContext(browser, 'phone');
  const guest = await guestContext.newPage();
  try {
    await guest.goto(`/t/${seed.tokens[0]?.token ?? ''}`);
    await guest.waitForURL(/\/menu/);
    await openBoardAsWaiter(page);
    const control = page.getByTestId('venue-ordering');
    await expect(control).toHaveAttribute('data-enabled', 'true');
    await control.click();
    const confirm = page.getByRole('dialog', { name: 'Zaustaviti naručivanje za cijeli lokal?' });
    await expect(confirm).toBeVisible();
    await expectAccessible(page);
    await page.screenshot({ path: shot('9-board-pause-confirm') });
    await confirm.getByRole('button', { name: 'Da, zaustavi' }).click();
    await expect(page.getByTestId('venue-paused')).toContainText('Naručivanje je zaustavljeno.');
    await expect(control).toHaveAttribute('data-enabled', 'false');
    await settle(page);
    await page.screenshot({ path: shot('9-board-paused') });

    // The seated guest is told, live; a new scan is refused.
    await expect(guest.getByText(/naručivanje.*(zaustavljeno|pauzirano)/i).first()).toBeVisible({
      timeout: 15_000,
    });
    await guest.screenshot({ path: shot('9-guest-paused') });
    const scan = await page.request.post(`${API}/guest/sessions`, {
      headers: { Origin: WEB_ORIGIN },
      data: { token: seed.tokens[1]?.token ?? '' },
    });
    expect(((await scan.json()) as { error: { code: string } }).error.code).toBe('ORDERING_PAUSED');

    // Back on, from the banner.
    await page
      .getByTestId('venue-paused')
      .getByRole('button', { name: 'Uključi naručivanje' })
      .click();
    await page
      .getByRole('dialog', { name: 'Ponovno uključiti naručivanje?' })
      .getByRole('button', { name: 'Da, uključi' })
      .click();
    await expect(page.getByTestId('venue-paused')).toHaveCount(0);
    const auditAfter = await query(
      `SELECT 1 FROM audit_logs WHERE venue_id = $1 AND action = 'venue.ordering_changed'`,
      [venueId],
    );
    expect(auditAfter.length).toBe(auditBefore.length + 2);
  } finally {
    await sql(`UPDATE venues SET ordering_enabled = true WHERE id = $1`, [venueId]);
    await guestContext.close();
  }
});

test('10. one ring per ticket; a ticket that waits too long rings again every 2 minutes', async ({
  page,
}) => {
  const venueId = await demoVenueId();
  await settleAll(venueId);
  await page.addInitScript(() => {
    (window as unknown as { tableflowRings: unknown[] }).tableflowRings = [];
  });
  await page.clock.install();
  interface Cue {
    tableId: string;
    kind: 'new' | 'overdue';
  }
  const rings = () =>
    page.evaluate(() => (window as unknown as { tableflowRings: Cue[] }).tableflowRings);
  const count = async (tableId: string, kind: Cue['kind']) =>
    (await rings()).filter((cue) => cue.tableId === tableId && cue.kind === kind).length;

  await openBoardAsWaiter(page);
  await page.getByTestId('sound-off').click();
  await expect(page.getByTestId('sound-off')).toBeHidden();
  // Tables of their own: earlier specs of the chain replace the seeded codes.
  const a = await Guest.seatAt((await tableWithCode(venueId, `R1-${stamp}`)).token);
  const b = await Guest.seatAt((await tableWithCode(venueId, `R2-${stamp}`)).token);
  try {
    const first = await a.order();
    await expect(card(page, first.number)).toBeVisible();
    const tableA = await tableOf(first.id);
    await expect.poll(() => count(tableA, 'new')).toBe(1);
    // A second order of the same table joins its ticket: no second ring.
    const second = await a.order();
    await expect(card(page, second.number)).toBeVisible();
    const third = await b.order();
    await expect(card(page, third.number)).toBeVisible();
    const tableB = await tableOf(third.id);
    await expect.poll(() => count(tableB, 'new')).toBe(1);
    expect(await count(tableA, 'new')).toBe(1);

    // Past the venue's threshold (60 s): each ticket rings once...
    await page.clock.fastForward('01:05');
    await expect.poll(() => count(tableA, 'overdue')).toBe(1);
    await expect.poll(() => count(tableB, 'overdue')).toBe(1);
    // ...and not again within 2 minutes...
    await page.clock.fastForward('01:00');
    expect(await count(tableA, 'overdue')).toBe(1);
    // ...but after 2.
    await page.clock.fastForward('01:05');
    await expect.poll(() => count(tableA, 'overdue')).toBe(2);
    await expect.poll(() => count(tableB, 'overdue')).toBe(2);

    // Accepted: that ticket is silent; the other still rings.
    const waiter = await staffApi(seed.waiter);
    try {
      await waiter.settle(venueId, first.id);
      await waiter.settle(venueId, second.id);
    } finally {
      await waiter.api.dispose();
    }
    await expect(card(page, first.number)).toHaveAttribute('data-status', 'CONFIRMED');
    // Both: while the board still has one of them open, the ticket rightly rings.
    await expect(card(page, second.number)).toHaveAttribute('data-status', 'CONFIRMED');
    await page.clock.fastForward('02:05');
    await expect.poll(() => count(tableB, 'overdue')).toBe(3);
    expect(await count(tableA, 'overdue')).toBe(2);
    expect(await count(tableA, 'new')).toBe(1);
    expect(await count(tableB, 'new')).toBe(1);
  } finally {
    await a.dispose();
    await b.dispose();
    await settleAll(venueId);
  }
});

test('12. the owner sees everything, changes a price and "sold out"; sets nothing up', async ({
  page,
}) => {
  const venueId = await demoVenueId();
  // An owner of this venue only (earlier specs of the chain give the seeded
  // owner more venues, and then "Lokali" rightly shows).
  const owner = await extraUser('owner', `a213o${stamp}`, venueId);
  await signIn(page, owner.email);
  await expect(page).toHaveURL(SIGNED_IN);
  const admin = `/venues/${venueId}/admin`;
  await page.goto(admin);
  await expect(page.getByRole('heading', { name: 'Pregled' })).toBeVisible();
  // No way to the waiter's board, and no "Lokali" for a single venue.
  await expect(page.getByRole('link', { name: 'Ploča za konobare' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Lokali', exact: true })).toHaveCount(0);
  await settle(page);
  await page.screenshot({ path: shot('12-owner-overview') });

  await page.goto(`${admin}/menu`);
  await expect(page.getByTestId('price-input').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Nova kategorija' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Uredi' })).toHaveCount(0);
  await settle(page);
  await page.screenshot({ path: shot('12-owner-menu'), fullPage: true });

  await page.goto(`${admin}/tables`);
  await expect(page.locator('[data-testid="table-row"]').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Novi stol' })).toHaveCount(0);
  await settle(page);
  await page.screenshot({ path: shot('12-owner-tables'), fullPage: true });

  await page.goto(`${admin}/staff`);
  await expect(page.locator('[data-testid="member-row"]').first()).toBeVisible();
  await expect(page.getByLabel('E-mail osobe')).toHaveCount(0);
  await settle(page);
  await page.screenshot({ path: shot('12-owner-staff') });

  await page.goto(`${admin}/settings`);
  await expect(page.locator('.settings-read-only')).toBeVisible();
  await settle(page);
  await page.screenshot({ path: shot('12-owner-settings'), fullPage: true });

  // The floor plan, live and read only, with the board's table states.
  await page.goto(`${admin}/live`);
  await expect(page.getByTestId('live-plan')).toBeVisible();
  await expect(page.getByTestId('plan-canvas')).toBeVisible();
  await expect(page.getByTestId('plan-reset')).toBeVisible();
  await expectAccessible(page);
  await settle(page);
  await page.screenshot({ path: shot('12-owner-live-plan') });

  // What the server says, whatever the page shows: the owner sets nothing up.
  const tables = await page.request.post(`${API}/venues/${venueId}/tables`, {
    headers: { Origin: WEB_ORIGIN },
    data: { number: `X${stamp}` },
  });
  expect(tables.status()).toBe(403);
});
