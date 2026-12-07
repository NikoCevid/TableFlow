import { mkdirSync } from 'node:fs';
import { type Browser, type Page, devices, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  card,
  demoVenueId,
  enrolMfa,
  expectAccessible,
  extraUser,
  openBoardAsWaiter,
  query,
  rotateCode,
  signIn,
  sql,
  tableWithCode,
} from './support.ts';

/**
 * A-212, parts D and B: a guest session ends when idle, and the guest is told
 * why; "Nema nikoga za stolom" ends the session that sent the order; a waiter
 * pauses ordering on a table from its panel; a table made in "Stolovi i QR" is
 * on the floor plan at once. Runs after the floor plan specs (a published plan
 * of the demo venue). Screenshots go to
 * docs/design/screens/a212/<A212_SHOTS or "run">/ (kept out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL(
  `../../../docs/design/screens/a212/${process.env.A212_SHOTS ?? 'run'}/`,
  import.meta.url,
);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');

const stamp = String(Date.now()).slice(-5);

async function phone(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    ...devices['iPhone 13'],
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    baseURL: WEB_ORIGIN,
    locale: 'hr-HR',
    timezoneId: 'Europe/Zagreb',
  });
  const page = await context.newPage();
  if (process.env.A212_DEBUG === '1') {
    const log = (...parts: (string | number | undefined)[]) =>
      process.stdout.write(`[guest] ${parts.join(' ')}
`);
    page.on('console', (message) => {
      log('console', message.type(), message.text());
    });
    page.on('response', (response) => {
      log(response.status(), response.request().method(), response.url());
    });
    page.on('requestfailed', (request) => {
      log('failed', request.method(), request.url(), request.failure()?.errorText);
    });
  }
  return page;
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
}

/** Orders the first simple product as the guest of this page (its cookie). */
async function orderAsGuest(guest: Page): Promise<{ id: string; number: number }> {
  const headers = { Origin: WEB_ORIGIN };
  const menu = (await (await guest.request.get(`${API}/guest/menu`, { headers })).json()) as {
    categories: {
      products: {
        id: string;
        priceGross: number;
        available: boolean;
        modifierGroups: { minSelect: number }[];
      }[];
    }[];
  };
  const product = menu.categories
    .flatMap((category) => category.products)
    .find((p) => p.available && p.modifierGroups.every((group) => group.minSelect === 0));
  if (product === undefined) throw new Error('nothing to order on the demo menu');
  const response = await guest.request.post(`${API}/guest/orders`, {
    headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
    data: { items: [{ productId: product.id, quantity: 1 }], expectedTotal: product.priceGross },
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as { id: string; number: number };
}

test('D1. a session idle past the limit ends; the guest reads why and scans again', async ({
  browser,
}) => {
  const venueId = await demoVenueId();
  const { token } = await tableWithCode(venueId, `D${stamp}1`);
  const guest = await phone(browser);
  try {
    await guest.goto(`/t/${token}`);
    await expect(guest).toHaveURL(/\/menu$/);
    const [session] = await query<{ id: string }>(
      `SELECT s.id FROM guest_sessions s JOIN tables t ON t.id = s.table_id
        WHERE t.number = $1 AND t.venue_id = $2 AND s.status = 'ACTIVE'`,
      [`D${stamp}1`, venueId],
    );
    expect(session).toBeDefined();
    // The phone put away: no page of the guest's is open. (An open page would
    // be told itself, by its next request; the API says why only once and
    // clears the cookie with it, so a reload after that reads no reason.)
    await guest.goto('about:blank');
    // 31 minutes without activity (the venue's limit is 30).
    await sql(
      `UPDATE guest_sessions SET last_seen_at = now() - interval '31 minutes' WHERE id = $1`,
      [session?.id],
    );
    await guest.goto('/menu');
    const ended = guest.locator('[data-reason="idle"]');
    await expect(ended).toHaveText(
      'Sesija je istekla jer dulje vrijeme nije bilo aktivnosti. Skenirajte QR kod na stolu ponovno.',
    );
    await expectAccessible(guest);
    await settle(guest);
    await guest.screenshot({ path: shot('D1-guest-session-idle') });

    // Nothing was written to the row; the same phone scans again and is seated.
    const [row] = await query<{ status: string }>(
      'SELECT status FROM guest_sessions WHERE id = $1',
      [session?.id],
    );
    expect(row?.status).toBe('ACTIVE');
    await guest.goto(`/t/${token}`);
    await expect(guest).toHaveURL(/\/menu$/);
  } finally {
    await guest.context().close();
  }
});

test('D2. "Nema nikoga za stolom": the waiter rejects, the guest is told and scans again', async ({
  page,
  browser,
}) => {
  const venueId = await demoVenueId();
  const number = `D${stamp}2`;
  const { token } = await tableWithCode(venueId, number);
  const guest = await phone(browser);
  try {
    await guest.goto(`/t/${token}`);
    await expect(guest).toHaveURL(/\/menu$/);
    await openBoardAsWaiter(page);
    const order = await orderAsGuest(guest);
    await guest.goto('/orders');
    await expect(guest.getByText(`#${String(order.number)}`).first()).toBeVisible();

    const onBoard = card(page, order.number);
    await onBoard.getByRole('button', { name: 'Odbij' }).click();
    const dialog = page.getByRole('dialog', {
      name: `Odbiti narudžbu #${String(order.number)}?`,
    });
    await dialog.getByLabel('Nema nikoga za stolom (gost mora ponovno skenirati QR kod)').check();
    await expectAccessible(page);
    await settle(page);
    await page.screenshot({ path: shot('D2a-waiter-nobody-at-table') });
    await dialog.getByRole('button', { name: 'Da, odbij' }).click();
    await expect(dialog).toBeHidden();
    await expect(onBoard).toHaveAttribute('data-status', 'CANCELLED');

    // The guest's phone: told at once (realtime), or on its next request.
    const told = guest.locator('[data-reason="nobody_at_table"]');
    await expect(told).toHaveText(
      'Narudžba je odbijena jer konobar za stolom nije zatekao nikoga. Ako ste za stolom, skenirajte QR kod ponovno.',
      { timeout: 20_000 },
    );
    await settle(guest);
    await guest.screenshot({ path: shot('D2b-guest-nobody-at-table') });

    const [ended] = await query<{ status: string; ended_reason: string | null }>(
      `SELECT s.status, s.ended_reason FROM guest_sessions s JOIN orders o ON o.guest_session_id = s.id
        WHERE o.id = $1`,
      [order.id],
    );
    expect(ended).toEqual({ status: 'REVOKED', ended_reason: 'nobody_at_table' });
    // Someone there after all: one scan and they order again.
    await guest.goto(`/t/${token}`);
    await expect(guest).toHaveURL(/\/menu$/);
  } finally {
    await guest.context().close();
  }
});

test('B. a new table is on the floor plan at once; the waiter pauses ordering from its panel', async ({
  page,
  browser,
}) => {
  const venueId = await demoVenueId();
  const number = `N${stamp}`;
  const platform = await extraUser('platform', `b${stamp}`);
  const setupPage = await browser.newPage({ baseURL: WEB_ORIGIN, locale: 'hr-HR' });
  await openBoardAsWaiter(page, true, 'plan');
  const onPlan = page
    .getByTestId('plan-canvas')
    .locator(`[data-type="table"][data-number="${number}"]`);
  await expect(onPlan).toHaveCount(0);

  // The platform adds a table in "Stolovi i QR" (A-213: tables are its to make).
  await signIn(setupPage, platform.email);
  await enrolMfa(setupPage);
  // Signed in (the session cookie set) before the page is left.
  await expect(setupPage).toHaveURL(/\/platform$/);
  await setupPage.goto(`/platform/venues/${venueId}/tables`);
  await setupPage.getByRole('button', { name: 'Novi stol' }).click();
  const dialog = setupPage.getByRole('dialog');
  await dialog.getByLabel('Broj stola').fill(number);
  await dialog.getByRole('button', { name: 'Spremi' }).click();
  await expect(
    setupPage.locator(`[data-testid="table-row"][data-number="${number}"]`),
  ).toBeVisible();
  await setupPage.close();

  // The waiter's board shows it on the plan without a reload.
  await expect(onPlan).toBeVisible();
  await onPlan.scrollIntoViewIfNeeded();
  await settle(page);
  await page.screenshot({ path: shot('B6-new-table-on-plan') });
  const [placed] = await query<{ id: string; area: string | null }>(
    `SELECT id, area FROM tables WHERE venue_id = $1 AND number = $2 AND deleted_at IS NULL`,
    [venueId, number],
  );
  const tableId = placed?.id ?? '';
  const audit = await query<{ action: string }>(
    `SELECT action FROM audit_logs WHERE venue_id = $1 AND action = 'floor_plan.table_placed'
        AND after->>'table_id' = $2`,
    [venueId, tableId],
  );
  expect(audit).toHaveLength(1);

  // A guest seated at it.
  const token = await rotateCode(venueId, tableId);
  const guest = await phone(browser);
  try {
    await guest.goto(`/t/${token}`);
    await expect(guest).toHaveURL(/\/menu$/);

    // The waiter: the table's panel, "Pauziraj naručivanje".
    await onPlan.click();
    const panel = page.getByTestId('board-table-panel');
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: `Pauziraj naručivanje na stolu ${number}` }).click();
    await expect(page.getByText(`Naručivanje na stolu ${number} je pauzirano.`)).toBeVisible();
    await expect(panel.getByTestId('board-panel-paused')).toHaveText('Naručivanje pauzirano');
    await expect(
      panel.getByRole('button', { name: `Nastavi naručivanje na stolu ${number}` }),
    ).toBeVisible();
    await expectAccessible(page);
    await settle(page);
    await page.screenshot({ path: shot('B5-panel-ordering-paused') });

    // The guest sees it paused.
    await guest.reload();
    await expect(
      guest.getByText(/Naručivanje za ovaj stol je trenutno pauzirano/).first(),
    ).toBeVisible();
    await settle(guest);
    await guest.screenshot({ path: shot('B5-guest-paused') });

    // Resumed from the same place.
    await panel.getByRole('button', { name: `Nastavi naručivanje na stolu ${number}` }).click();
    await expect(panel.getByTestId('board-panel-paused')).toHaveCount(0);
    const [row] = await query<{ ordering_enabled: boolean }>(
      'SELECT ordering_enabled FROM tables WHERE id = $1',
      [tableId],
    );
    expect(row?.ordering_enabled).toBe(true);
  } finally {
    await guest.context().close();
    // Not left on the shared demo plan for later specs.
    await sql(`UPDATE tables SET active = false WHERE id = $1`, [tableId]);
  }
});
