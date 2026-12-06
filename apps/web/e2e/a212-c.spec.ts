import { mkdirSync } from 'node:fs';
import { type Browser, type Page, devices, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  accept,
  acceptedOf,
  card,
  column,
  demoVenueId,
  expectAccessible,
  openBoardAsWaiter,
  orderStatus,
  query,
  rotateCode,
  seed,
  staffApi,
  tableWithCode,
  ticketOf,
} from './support.ts';

/**
 * A-212, part C: a table on the plan in its four states (white, red and
 * flashing with a bell, yellow with a tick, white again after "Dovršeno"),
 * one ticket per table with one "Prihvati" and the order it could not accept
 * marked, "Dovršeno" with an order still waiting, today's "Završeno", and the
 * guest after the delivery. Also the guest's slow opening ("Pokušaj
 * ponovno"). Runs after the floor plan specs (a published plan of the demo
 * venue). Screenshots go to docs/design/screens/a212/<A212_SHOTS or "run">/
 * (kept out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL(
  `../../../docs/design/screens/a212/${process.env.A212_SHOTS ?? 'run'}/`,
  import.meta.url,
);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');

interface Placed {
  readonly id: string;
  readonly number: string;
}

let venueId = '';

async function phone(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    ...devices['iPhone 13'],
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    baseURL: WEB_ORIGIN,
    locale: 'hr-HR',
    timezoneId: 'Europe/Zagreb',
  });
  return context.newPage();
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
}

/**
 * Seats the guest of this page at the table (a scan), on the menu. A new code
 * for the table unless one is given (a new code ends the sessions of the old).
 */
async function seat(guest: Page, table: Placed, token?: string): Promise<string> {
  const code = token ?? (await rotateCode(venueId, table.id));
  await guest.goto(`/t/${code}`);
  await expect(guest).toHaveURL(/\/menu$/);
  return code;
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

/**
 * Other specs leave orders on the demo venue, and an accepted order now stays
 * until "Dovršeno": cancelled here as a waiter would (with a reason), so the
 * plan and the pictures show only this spec's.
 */
async function clearBoard(): Promise<void> {
  const open = await query<{ id: string; version: number }>(
    `SELECT id, version FROM orders WHERE venue_id = $1 AND status NOT IN ('DELIVERED', 'CANCELLED')`,
    [venueId],
  );
  const waiter = await staffApi(seed.waiter);
  try {
    for (const order of open) {
      const response = await waiter.api.post(
        `${API}/venues/${venueId}/orders/${order.id}/transitions`,
        {
          headers: { 'If-Match': `"${String(order.version)}"` },
          data: { to: 'CANCELLED', reasonCode: 'ASK_STAFF', reason: 'Ostalo od drugog testa' },
        },
      );
      expect(response.status(), await response.text()).toBe(200);
    }
  } finally {
    await waiter.api.dispose();
  }
}

/** One change of an order, as the waiter makes it (its current version from the database). */
async function transition(
  orderId: string,
  data: { to: string; reasonCode?: string; reason?: string },
): Promise<void> {
  const [row] = await query<{ version: number }>('SELECT version FROM orders WHERE id = $1', [
    orderId,
  ]);
  if (row === undefined) throw new Error(`no order ${orderId}`);
  const waiter = await staffApi(seed.waiter);
  try {
    const response = await waiter.api.post(
      `${API}/venues/${venueId}/orders/${orderId}/transitions`,
      { headers: { 'If-Match': `"${String(row.version)}"` }, data },
    );
    expect(response.status(), await response.text()).toBe(200);
  } finally {
    await waiter.api.dispose();
  }
}

/** The tables the published plan places, as staff read them. */
async function placedTables(page: Page): Promise<Placed[]> {
  const response = await page.request.get(`${API}/venues/${venueId}/floor-plans`);
  expect(response.status()).toBe(200);
  const body = (await response.json()) as {
    plans: { document: { elements: { type: string; tableId?: string }[] } }[];
    tables: Placed[];
  };
  const ids = new Set(
    body.plans.flatMap((plan) =>
      plan.document.elements.flatMap((element) =>
        element.type === 'table' && element.tableId !== undefined ? [element.tableId] : [],
      ),
    ),
  );
  return body.tables.filter((table) => ids.has(table.id));
}

const onPlan = (page: Page, number: string) =>
  page.getByTestId('plan-canvas').locator(`[data-type="table"][data-number="${number}"]`);
const tone = (page: Page, number: string, name: 'free' | 'new' | 'accepted') =>
  expect(onPlan(page, number).locator(`.tf-fp-table--${name}`)).toHaveCount(1);
const panel = (page: Page) => page.getByTestId('board-table-panel');

test.beforeAll(async () => {
  venueId = await demoVenueId();
});

test('C1. a table on the plan: white, red with a bell, yellow with a tick, white after "Dovršeno"', async ({
  page,
  browser,
}) => {
  await clearBoard();
  await openBoardAsWaiter(page, true, 'plan');
  const [table, other] = (await placedTables(page)) as [Placed, Placed];
  const guest = await phone(browser);
  const neighbour = await phone(browser);
  try {
    // 1. No order: white, the number only.
    await tone(page, table.number, 'free');
    await settle(page);
    await onPlan(page, table.number).screenshot({ path: shot('C1-1-table-free') });

    // 2. A new order: red, flashing, a bell and "Nova (1)".
    await seat(guest, table);
    await orderAsGuest(guest);
    await tone(page, table.number, 'new');
    await expect(onPlan(page, table.number)).toContainText('Nova (1)');
    await expect(onPlan(page, table.number).locator('[data-icon="bell"]')).toHaveCount(1);
    const top = onPlan(page, table.number).locator('.tf-fp-table-top');
    await expect(top).toHaveCSS('animation-name', 'tf-fp-flash');
    await expect(top).toHaveCSS('fill', 'rgb(198, 40, 40)');
    await onPlan(page, table.number).screenshot({
      path: shot('C1-2-table-new'),
      animations: 'disabled',
    });
    // Less motion: still, red, a thick double border; the bell stays.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(top).toHaveCSS('animation-name', 'none');
    await expect(onPlan(page, table.number).locator('.tf-fp-inner')).toBeVisible();
    await onPlan(page, table.number).screenshot({ path: shot('C1-2b-table-new-reduced-motion') });
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // 3. Accepted from the table's panel: yellow, a tick, "Prihvaćeno".
    await onPlan(page, table.number).click();
    await panel(page)
      .getByTestId('table-ticket')
      .getByRole('button', { name: 'Prihvati', exact: true })
      .click();
    await tone(page, table.number, 'accepted');
    await expect(onPlan(page, table.number)).toContainText('Prihvaćeno');
    await expect(onPlan(page, table.number).locator('.tf-fp-tick')).toHaveCount(1);
    await expect(onPlan(page, table.number).locator('.tf-fp-table-top')).toHaveCSS(
      'fill',
      'rgb(245, 184, 0)',
    );
    await panel(page).getByRole('button', { name: 'Zatvori' }).click();
    await expect(page.locator('.tf-toast')).toHaveCount(0, { timeout: 5000 });
    await settle(page);
    await onPlan(page, table.number).screenshot({ path: shot('C1-3-table-accepted') });

    // The plan with a red and a yellow table beside the white ones.
    await seat(neighbour, other);
    await orderAsGuest(neighbour);
    await tone(page, other.number, 'new');
    await expectAccessible(page);
    await settle(page);
    await page.screenshot({ path: shot('C1-plan-states'), animations: 'disabled' });

    // 4. "Dovršeno": white again.
    await onPlan(page, table.number).click();
    await panel(page).getByRole('button', { name: 'Dovršeno' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Da, dovršeno' }).click();
    await tone(page, table.number, 'free');
    await expect(onPlan(page, table.number)).not.toContainText('Prihvaćeno');
    await panel(page).getByRole('button', { name: 'Zatvori' }).click();
    await settle(page);
    await onPlan(page, table.number).screenshot({ path: shot('C1-4-table-after-finished') });
  } finally {
    await guest.context().close();
    await neighbour.context().close();
  }
});

test('C2–C4. one ticket per table; a failed order marked; "Dovršeno"; "Završeno"; the guests', async ({
  page,
  browser,
}) => {
  await clearBoard();
  await openBoardAsWaiter(page);
  const tables = await placedTables(page);
  const table = tables[2] ?? tables[0];
  if (table === undefined) throw new Error('a placed table is needed');
  const first = await phone(browser);
  const second = await phone(browser);
  try {
    // Two guests at one table, three orders.
    // The same code for both: a new one would end the first guest's session.
    await seat(second, table, await seat(first, table));
    const a1 = await orderAsGuest(first);
    const a2 = await orderAsGuest(first);
    const b1 = await orderAsGuest(second);

    // C9: one ticket for the table, its three orders inside, one total, one "Prihvati".
    // Followed by the order that stays on it to the end.
    const ticket = ticketOf(page, a2.number);
    await expect(column(page, 'PENDING').getByTestId('table-ticket')).toHaveCount(1);
    await expect(ticket.getByTestId('order-card')).toHaveCount(3);
    await expect(ticket).toContainText(`Stol ${table.number}`);
    await expect(ticket).toContainText('Nova (3)');
    await expect(ticket).toContainText('Ukupno za 3 narudžbe (informativno)');
    await expect(ticket.getByRole('button', { name: 'Prihvati', exact: true })).toHaveCount(1);
    // Rejecting stays per order.
    await expect(ticket.getByRole('button', { name: 'Odbij' })).toHaveCount(3);
    await expectAccessible(page);
    await settle(page);
    await ticket.screenshot({ path: shot('C2a-ticket-three-orders') });

    // One of them fails (another tablet changed it a moment before): the
    // server's 409, answered here so the order stays on the ticket for the picture.
    await page.route(`**/api/v1/venues/*/orders/${a2.id}/transitions`, (route) =>
      route.fulfill({
        status: 409,
        json: {
          error: {
            code: 'VERSION_CONFLICT',
            message: 'The order was changed meanwhile.',
            details: {},
            request_id: 'e2e',
          },
        },
      }),
    );
    await accept(page, a1.number);
    const failed = card(page, a2.number);
    await expect(failed).toHaveAttribute('data-failed', 'true');
    await expect(failed.getByTestId('order-failed')).toContainText('Nije prihvaćena');
    await expect(ticket.getByTestId('ticket-failed')).toContainText(
      `Narudžba #${String(a2.number)} nije prihvaćena`,
    );
    await expect(ticket.getByTestId('ticket-failed')).toContainText(
      'Ostale narudžbe ovog stola su prihvaćene.',
    );
    // The others are accepted, nothing undone.
    await expect.poll(() => orderStatus(a1.id)).toBe('CONFIRMED');
    await expect.poll(() => orderStatus(b1.id)).toBe('CONFIRMED');
    await expect.poll(() => orderStatus(a2.id)).toBe('PENDING');
    await expect(column(page, 'CONFIRMED').locator(card(page, a1.number))).toBeVisible();
    await expectAccessible(page);
    await settle(page);
    await page.screenshot({ path: shot('C2b-ticket-one-failed'), fullPage: true });
    await page.unroute(`**/api/v1/venues/*/orders/${a2.id}/transitions`);

    // The guests follow their orders.
    await second.goto(`/orders/${b1.id}`);
    await expect(second.getByTestId('guest-order-status')).toHaveText('Narudžba je prihvaćena');
    await first.goto(`/orders/${a1.id}`);
    await expect(first.getByTestId('guest-order-status')).toHaveText('Narudžba je prihvaćena');

    // C10: "Dovršeno" for the table, with one order still waiting: it stays.
    await acceptedOf(page, a1.number).getByRole('button', { name: 'Dovršeno' }).click();
    const dialog = page.getByRole('dialog', { name: `Dovršiti stol ${table.number}?` });
    await expect(dialog).toContainText('2 prihvaćene narudžbe bit će označene kao dostavljene.');
    await expect(dialog).toContainText('Na stolu je još 1 neprihvaćena narudžba; ona ostaje.');
    await expectAccessible(page);
    await settle(page);
    await page.screenshot({ path: shot('C3a-finish-dialog') });
    await dialog.getByRole('button', { name: 'Da, dovršeno' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('.tf-toast-region[role="status"]')).toContainText(
      `Stol ${table.number} je dovršen: 2 narudžbe dostavljene.`,
    );
    await expect.poll(() => orderStatus(a1.id)).toBe('DELIVERED');
    await expect.poll(() => orderStatus(b1.id)).toBe('DELIVERED');
    expect(await orderStatus(a2.id)).toBe('PENDING');
    // The table stays new: its waiting order is still on its ticket.
    await expect(ticket.getByTestId('order-card')).toHaveCount(1);
    await expect(page.getByTestId('table-accepted')).toHaveCount(0);

    // "Završeno": today's, folded until opened.
    const finished = page.getByTestId('board-finished');
    await expect(finished).not.toHaveAttribute('open');
    await finished.locator(':scope > summary').click();
    await expect(finished.locator(card(page, a1.number))).toHaveAttribute(
      'data-status',
      'DELIVERED',
    );
    await expect(finished.locator(card(page, b1.number))).toHaveAttribute(
      'data-status',
      'DELIVERED',
    );
    await expect(finished.locator(':scope > summary')).toContainText('Završeno danas');
    await expect(page.locator('.tf-toast')).toHaveCount(0, { timeout: 5000 });
    await expectAccessible(page);
    await settle(page);
    await finished.scrollIntoViewIfNeeded();
    await page.screenshot({ path: shot('C3b-finished-list'), fullPage: true });

    // The guest whose orders were all delivered: told so, and signed out.
    const told = second.locator('[data-reason="table_finished"]');
    await expect(told).toHaveText(
      'Vaša je narudžba dostavljena. Hvala i dobar tek! Za novu narudžbu skenirajte QR kod na stolu ponovno.',
      { timeout: 20_000 },
    );
    await expectAccessible(second);
    await settle(second);
    await second.screenshot({ path: shot('C4a-guest-after-delivery') });
    // The guest still waiting for an order keeps the session: "Dostavljeno" on the delivered one.
    await expect(first.getByTestId('guest-order-status')).toHaveText('Narudžba je dostavljena', {
      timeout: 20_000,
    });
    await expect(first.locator('.guest-timeline li[data-state="done"]')).toHaveCount(3);
    await expectAccessible(first);
    await settle(first);
    await first.screenshot({ path: shot('C4b-guest-order-delivered') });

    const sessions = await query<{ status: string; ended_reason: string | null }>(
      `SELECT DISTINCT s.status, s.ended_reason FROM guest_sessions s
         JOIN orders o ON o.guest_session_id = s.id WHERE o.id = ANY($1::uuid[])
        ORDER BY s.status`,
      [[a1.id, b1.id]],
    );
    expect(sessions).toEqual([
      { status: 'ACTIVE', ended_reason: null },
      { status: 'REVOKED', ended_reason: 'table_finished' },
    ]);

    // "Završeno" tells the three ends apart: in a word, an icon and a colour.
    // a2 is rejected before anyone accepted it; a3 is accepted, then cancelled.
    const a3 = await orderAsGuest(first);
    await transition(a2.id, { to: 'CANCELLED', reasonCode: 'NOT_SERVING_NOW' });
    await transition(a3.id, { to: 'CONFIRMED' });
    await transition(a3.id, { to: 'CANCELLED', reasonCode: 'ASK_STAFF', reason: 'Gost je otišao' });
    const kinds = [
      [a1.number, 'delivered', 'Dostavljena'],
      [a2.number, 'rejected', 'Odbijena'],
      [a3.number, 'cancelled', 'Otkazana'],
    ] as const;
    // Delivered first; the rejected and cancelled folded under them until opened.
    const other = finished.getByTestId('board-finished-other');
    await expect(
      finished.getByTestId('board-finished-delivered').locator(card(page, a1.number)),
    ).toBeVisible();
    await expect(other).not.toHaveAttribute('open');
    await expect(other.locator(card(page, a2.number))).toBeHidden();
    await expect(other.locator('summary')).toContainText(/^Odbijene i otkazane \(\d+\)$/);
    await other.locator('summary').click();
    await expect(other.locator(card(page, a2.number))).toBeVisible();
    await expect(other.locator(card(page, a3.number))).toBeVisible();
    for (const [number, kind, word] of kinds) {
      const closed = finished.locator(card(page, number));
      await expect(closed).toHaveAttribute('data-closed', kind);
      await expect(closed.getByTestId('order-closed')).toHaveText(word);
    }
    await expect(page.locator('.tf-toast')).toHaveCount(0, { timeout: 5000 });
    await expectAccessible(page);
    await settle(page);
    await finished.scrollIntoViewIfNeeded();
    const box = await finished.boundingBox();
    if (box === null) throw new Error('"Završeno" is not on the page');
    // The box is in the viewport; a full-page clip is in the page.
    const scrolled = await page.evaluate(() => window.scrollY);
    await page.screenshot({
      path: shot('C3c-finished-kinds'),
      fullPage: true,
      clip: { x: box.x, y: box.y + scrolled, width: box.width, height: Math.min(box.height, 720) },
    });
  } finally {
    await first.context().close();
    await second.context().close();
    await clearBoard();
  }
});

test('the guest’s opening takes long: told so after 8 s, and "Pokušaj ponovno" opens the menu', async ({
  browser,
}) => {
  const { token } = await tableWithCode(venueId, `S${String(Date.now()).slice(-5)}`);
  const guest = await phone(browser);
  try {
    // The first scan hangs (a stalled network); the next one goes through.
    const gate: { release: () => void; stalled: boolean } = {
      release: () => undefined,
      stalled: false,
    };
    await guest.route(`${API}/guest/sessions`, async (route) => {
      if (gate.stalled || route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      gate.stalled = true;
      await new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      await route.abort();
    });
    await guest.goto(`/t/${token}`);
    const opening = guest.getByTestId('guest-opening');
    await expect(opening).toContainText('Otvaramo meni');
    await expect(opening).toContainText('Učitavanje traje dulje nego inače.', {
      timeout: 12_000,
    });
    await expectAccessible(guest);
    // Not "networkidle": the first scan is held on purpose.
    await guest.evaluate(() => document.fonts.ready);
    await guest.screenshot({ path: shot('S1-guest-slow-opening') });
    await opening.getByRole('button', { name: 'Pokušaj ponovno' }).click();
    await expect(guest).toHaveURL(/\/menu$/);
    await expect(guest.getByTestId('product').first()).toBeVisible();
    gate.release();
  } finally {
    await guest.context().close();
  }
});
