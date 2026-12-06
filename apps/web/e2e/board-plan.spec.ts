import { mkdirSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  Guest,
  accept,
  acceptedOf,
  card,
  demoVenueId,
  enrolMfa,
  expectAccessible,
  extraUser,
  openBoardAsWaiter,
  seed,
  query,
  rotateCode,
  signIn,
  staffApi,
  tableWithCode,
  ticketOf,
} from './support.ts';

/**
 * The waiter's board by tables (A-187), on the plan the floor plan spec
 * published (this project depends on it): states, the table's panel, accepting,
 * rejecting, sold out, "Dovršeno" (A-212 C), tables off the plan, a new plan live.
 */
test.describe.configure({ mode: 'serial' });

const SCREENS = new URL('../../../docs/design/screens/', import.meta.url);
const shot = (name: string) => {
  mkdirSync(SCREENS, { recursive: true });
  return new URL(name, SCREENS).pathname.replace(/^\/([A-Za-z]:)/, '$1');
};

interface Placed {
  readonly id: string;
  readonly number: string;
}

let venueId = '';
let placed: Placed[] = [];

const canvas = (page: Page) => page.getByTestId('plan-canvas');
const onPlan = (page: Page, number: string) =>
  canvas(page).locator(`[data-type="table"][data-number="${number}"]`);
const tone = (page: Page, number: string, name: 'free' | 'new' | 'accepted') =>
  expect(onPlan(page, number).locator(`.tf-fp-table--${name}`)).toHaveCount(1);
const panel = (page: Page) => page.getByTestId('board-table-panel');

/**
 * Other specs leave orders on the demo venue: cancelled here as a waiter would
 * (with a reason), so the counts and the screenshots show only this spec's.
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

test('the board opens on the plan: a new table glows and counts, accepted turns teal', async ({
  page,
}) => {
  venueId = await demoVenueId();
  await clearBoard();
  await openBoardAsWaiter(page, true, 'plan');
  placed = await placedTables(page);
  expect(placed.length).toBeGreaterThanOrEqual(2);
  const [a, b] = placed as [Placed, Placed];
  await expect(page.getByRole('button', { name: 'Tlocrt', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByTestId('board-waiting')).toHaveText('Čeka prihvat: 0');
  // Light, like the rest of the app (A-191 c): no theme class of its own.
  await expect(page.locator('html')).not.toHaveClass(/tf-theme/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Kafić Demo · Narudžbe');
  await tone(page, a.number, 'free');

  const guestA = await Guest.seatAt(await rotateCode(venueId, a.id));
  const guestB = await Guest.seatAt(await rotateCode(venueId, b.id));
  try {
    // Two orders on A, one on B: live, no reload.
    const first = await guestA.order(2);
    const second = await guestA.order(1);
    const third = await guestB.order(1);
    await tone(page, a.number, 'new');
    await expect(onPlan(page, a.number)).toContainText('Nova (2)');
    await expect(onPlan(page, a.number).locator('[data-icon="bell"]')).toHaveCount(1);
    await expect(onPlan(page, a.number)).toHaveAttribute('aria-label', /2 nove narudžbe/);
    await expect(page.getByTestId('board-waiting')).toHaveText('Čeka prihvat: 3');
    await expect(page.getByRole('tab', { name: /Unutra · 3 nove/ })).toBeVisible();
    await expectAccessible(page);

    // B: tap, accept in the panel; it turns accepted, with a tick.
    await onPlan(page, b.number).click();
    await expect(panel(page).getByRole('heading', { name: `Stol ${b.number}` })).toBeVisible();
    await expect(panel(page)).toContainText('Gost plaća konobaru · narudžba nije račun');
    const stageBefore = await canvas(page).boundingBox();
    await accept(page, third.number);
    // Done: a toast for a moment, for screen readers too; nothing moves for it.
    const toast = page.locator('.tf-toast-region[role="status"]');
    await expect(toast).toContainText(`Stol ${b.number}: 1 narudžba prihvaćena`);
    expect(await canvas(page).boundingBox()).toEqual(stageBefore);
    await expect(toast.locator('.tf-toast')).toHaveCount(0, { timeout: 5000 });
    await tone(page, b.number, 'accepted');
    await expect(onPlan(page, b.number).locator('.tf-fp-tick')).toHaveCount(1);
    await expect(onPlan(page, b.number)).toContainText('Prihvaćeno');
    await expect.poll(() => guestB.status(third.id)).toBe('CONFIRMED');
    await expect(page.getByTestId('board-waiting')).toHaveText('Čeka prihvat: 2');

    // Closed by its X: screenshot 5, one new and one accepted table.
    await panel(page).getByRole('button', { name: 'Zatvori' }).click();
    await expect(panel(page)).toHaveCount(0);
    await page.screenshot({ path: shot('5-board-plan.png') });

    // A: its two orders on one ticket (A-212 C); screenshot 6.
    await onPlan(page, a.number).click();
    await expect(panel(page)).toContainText('2 narudžbe čekaju prihvat');
    await expect(panel(page).getByTestId('table-ticket')).toHaveCount(1);
    await expect(panel(page).getByTestId('order-card')).toHaveCount(2);
    // The panel is the table's: no table badge on its cards, and both fit without scrolling.
    await expect(panel(page).getByTestId('order-card').first()).not.toContainText(
      `Stol ${a.number}`,
    );
    await expect(
      ticketOf(page, first.number).getByRole('button', { name: 'Prihvati', exact: true }),
    ).toBeInViewport({ ratio: 1 });
    for (const order of [first, second]) {
      await expect(card(page, order.number).getByRole('button', { name: 'Odbij' })).toBeInViewport({
        ratio: 1,
      });
    }
    await expectAccessible(page);
    await page.screenshot({ path: shot('6-board-panel.png') });

    // Sold out from the panel, then put back (the offer is shared with every spec).
    const line = card(page, first.number).locator('.order-line').first();
    const product = ((await line.textContent()) ?? '').replace(/^\d+×\s*/, '').trim();
    await line.click();
    await card(page, first.number).getByRole('button', { name: 'Označi kao rasprodano' }).click();
    await expect(page.getByText(`${product}: rasprodano`)).toBeVisible();
    // ...and a guest can no longer order it.
    const [soldOut] = await query<{ id: string; price_gross: number }>(
      `SELECT p.id, p.price_gross FROM products p JOIN order_items i ON i.product_id = p.id
        WHERE i.order_id = $1 LIMIT 1`,
      [first.id],
    );
    const refused = await guestB.api.post(`${API}/guest/orders`, {
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      data: {
        items: [{ productId: soldOut?.id, quantity: 1 }],
        expectedTotal: soldOut?.price_gross,
      },
    });
    expect(refused.status(), await refused.text()).toBe(409);
    await expect
      .poll(
        async () =>
          (
            await query<{ available: boolean }>(
              `SELECT p.available FROM products p JOIN order_items i ON i.product_id = p.id
                WHERE i.order_id = $1 LIMIT 1`,
              [first.id],
            )
          )[0]?.available,
      )
      .toBe(false);
    await page.getByRole('button', { name: 'Poništi', exact: true }).click();
    await expect
      .poll(
        async () =>
          (
            await query<{ available: boolean }>(
              `SELECT p.available FROM products p JOIN order_items i ON i.product_id = p.id
                WHERE i.order_id = $1 LIMIT 1`,
              [first.id],
            )
          )[0]?.available,
      )
      .toBe(true);

    // Reject one, accept the other.
    await card(page, second.number).getByRole('button', { name: 'Odbij' }).click();
    await page.getByLabel('Artikl je upravo rasprodan.').check();
    await page.getByRole('button', { name: 'Da, odbij' }).click();
    await expect.poll(() => guestA.status(second.id)).toBe('CANCELLED');
    await accept(page, first.number);
    await expect.poll(() => guestA.status(first.id)).toBe('CONFIRMED');
    await tone(page, a.number, 'accepted');
    await expect(page.getByTestId('board-waiting')).toHaveText('Čeka prihvat: 0');
    // A tap outside the panel closes it.
    const box = await canvas(page).boundingBox();
    await page.mouse.click((box?.x ?? 0) + 6, (box?.y ?? 0) + 6);
    await expect(panel(page)).toHaveCount(0);

    // "Ponuda": screenshot 7.
    await page.getByRole('button', { name: 'Ponuda' }).click();
    const offer = page.getByRole('dialog', { name: 'Ponuda' });
    await expect(offer.getByTestId('offer-product').first()).toBeVisible();
    // On a touch screen the title takes the focus, not the search (no keyboard pops up).
    expect(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches)).toBe(true);
    await expect(offer.getByRole('heading', { name: 'Ponuda' })).toBeFocused();
    await expect(offer.getByLabel('Traži po nazivu')).not.toBeFocused();
    await expectAccessible(page);
    await page.screenshot({ path: shot('7-board-offer.png') });

    // One sold out: struck, a red "Rasprodano", the switch off; screenshot 9; back again.
    const row = offer.getByTestId('offer-product').filter({ hasText: product });
    await row.getByRole('switch').click();
    await expect(row.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    await expect(row.locator('.tf-badge--danger')).toHaveText('Rasprodano');
    await expectAccessible(page);
    await page.screenshot({ path: shot('9-board-offer-soldout.png') });
    await row.getByRole('switch').click();
    await expect(row.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    // Closed by its X; a tap outside closes it too.
    await offer.getByRole('button', { name: 'Zatvori' }).click();
    await expect(offer).toBeHidden();
    await page.getByRole('button', { name: 'Ponuda' }).click();
    await expect(offer).toBeVisible();
    await page.mouse.click(8, 790);
    await expect(offer).toBeHidden();

    // An accepted table stays accepted however long (A-212 C: no 15 minutes)...
    await page.clock.install();
    await page.clock.fastForward('16:00');
    await tone(page, a.number, 'accepted');
    await tone(page, b.number, 'accepted');
    // ...until "Dovršeno" for it: white again.
    for (const [table, order] of [
      [a, first],
      [b, third],
    ] as const) {
      await onPlan(page, table.number).click();
      await acceptedOf(page, order.number).getByRole('button', { name: 'Dovršeno' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Da, dovršeno' }).click();
      await tone(page, table.number, 'free');
    }
  } finally {
    await guestA.dispose();
    await guestB.dispose();
  }
});

test('a table that no plan places shows in its own strip, and opens the same panel', async ({
  page,
}) => {
  const away = await tableWithCode(venueId, `Bar${String(Date.now()).slice(-5)}`);
  const number = (
    await query<{ number: string }>('SELECT number FROM tables WHERE id = $1', [away.tableId])
  )[0]?.number;
  await openBoardAsWaiter(page, true, 'plan');
  const guest = await Guest.seatAt(away.token);
  try {
    const placedOrder = await guest.order();
    const strip = page.getByRole('region', { name: 'Stolovi izvan tlocrta' });
    const button = page.getByTestId('off-plan-table').filter({ hasText: `Stol ${number ?? ''}` });
    await expect(button).toContainText('1 nova narudžba');
    await button.click();
    await expect(panel(page)).toContainText('izvan tlocrta');
    await accept(page, placedOrder.number);
    await expect.poll(() => guest.status(placedOrder.id)).toBe('CONFIRMED');
    await expect(strip).toContainText('prihvaćeno');
  } finally {
    await guest.dispose();
  }
});

test('a new plan published by the platform shows on the open board at once', async ({
  page,
  browser,
}) => {
  await openBoardAsWaiter(page, true, 'plan');
  await expect(page.getByRole('tab', { name: /^Unutra/ })).toBeVisible();
  await expect(page.getByRole('tab', { name: /^Terasa/ })).toHaveCount(0);

  const adminContext = await browser.newContext({ baseURL: WEB_ORIGIN });
  const admin = await adminContext.newPage();
  try {
    const user = await extraUser('platform', `bp${String(Date.now())}`);
    await signIn(admin, user.email);
    await enrolMfa(admin);
    const base = `${API}/platform/venues/${venueId}/floor-plans`;
    const headers = { Origin: WEB_ORIGIN };
    const created = await admin.request.post(base, { headers, data: { name: 'Terasa' } });
    expect(created.status(), await created.text()).toBe(201);
    const plan = (await created.json()) as { id: string; version: number };
    const table = await admin.request.post(`${base}/tables`, {
      headers,
      data: { number: `T${String(Date.now()).slice(-4)}`, capacity: 2 },
    });
    expect(table.status(), await table.text()).toBe(201);
    const tableId = ((await table.json()) as { table: { id: string } }).table.id;
    const saved = await admin.request.put(`${base}/${plan.id}/draft`, {
      headers: { ...headers, 'If-Match': `"${String(plan.version)}"` },
      data: {
        schemaVersion: 1,
        width: 800,
        height: 500,
        elements: [
          {
            id: crypto.randomUUID(),
            type: 'zone',
            material: 'terrace',
            x: 0,
            y: 0,
            w: 800,
            h: 500,
            rotation: 0,
          },
          {
            id: crypto.randomUUID(),
            type: 'table',
            shape: 'round',
            tableId,
            x: 300,
            y: 200,
            w: 100,
            h: 100,
            rotation: 0,
          },
        ],
      },
    });
    expect(saved.status(), await saved.text()).toBe(200);
    const version = ((await saved.json()) as { version: number }).version;
    const published = await admin.request.post(`${base}/${plan.id}/publish`, {
      headers: { ...headers, 'If-Match': `"${String(version)}"` },
    });
    expect(published.status(), await published.text()).toBe(200);
  } finally {
    await adminContext.close();
  }

  // No reload: the floor plan event reads the plans again.
  const terrace = page.getByRole('tab', { name: /^Terasa/ });
  await expect(terrace).toBeVisible();
  await terrace.click();
  await expect(page.getByRole('region', { name: 'Tlocrt prostora Terasa' })).toBeVisible();
  await expect(canvas(page).locator('[data-type="table"]')).toHaveCount(1);
});

test('the board fits a 1024×768 tablet, with the panel open', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openBoardAsWaiter(page, true, 'plan');
  const [a] = placed as [Placed];
  await page.getByRole('tab', { name: /^Unutra/ }).click();
  await onPlan(page, a.number).click();
  await expect(panel(page)).toBeVisible();
  for (const part of [canvas(page), panel(page)]) {
    const box = await part.boundingBox();
    expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(1024);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1024);
  await expectAccessible(page);

  // "Popis" keeps the columns, with the same orders.
  await page.getByRole('button', { name: 'Popis', exact: true }).click();
  await expect(page.locator('[data-column="PENDING"]')).toBeVisible();
  await expect(canvas(page)).toHaveCount(0);
});
