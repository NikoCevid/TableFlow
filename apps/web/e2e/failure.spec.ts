import { randomBytes } from 'node:crypto';
import { type Browser, type Page, devices, expect, request, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  Guest,
  alert,
  card,
  column,
  cuttableNetwork,
  demoVenueId,
  extraWaiter,
  openBoardAsWaiter,
  query,
  rotateCode,
  seed,
  signIn,
  sql,
  staffApi,
  tableWithCode,
  ticketOf,
} from './support.ts';

/**
 * Failure scenarios (phase 11) that the flow specs do not already cover.
 * Every test uses its own tables and waiters (random suffix: the spec can be
 * run again on the same data) and accepts the orders it leaves waiting, so no
 * later board sees them waiting.
 */

const guestPhone = (browser: Browser) => browser.newContext({ ...devices['Pixel 7'] });

/** A table number or waiter label no other run used. */
const unique = (label: string) => `${label}-${randomBytes(3).toString('hex')}`;

const countRows = async (text: string, params: unknown[]) =>
  Number((await query<{ n: string }>(text, params))[0]?.n);

async function addEspresso(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Dodaj Espresso', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Espresso' })
    .getByRole('button', { name: /^Dodaj ·/ })
    .click();
  await page.getByRole('link', { name: /^Košarica/ }).click();
}

/** The order the guest's phone shows: its id from the address. */
async function placeFromPhone(page: Page, token: string): Promise<{ id: string }> {
  await page.goto(`/t/${token}`);
  await expect(page).toHaveURL(/\/menu$/);
  await addEspresso(page);
  await page.getByRole('button', { name: /^Pošalji narudžbu/ }).click();
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]+\?placed=1$/);
  return { id: /\/orders\/([0-9a-f-]+)/.exec(page.url())?.[1] ?? '' };
}

test.describe('failures', () => {
  test('a waiter double-tapping "accept" sends it once; two tablets at once move it once', async ({
    page,
  }) => {
    const venueId = await demoVenueId();
    const { token } = await tableWithCode(venueId, unique('F1'));
    await openBoardAsWaiter(page);
    const guest = await Guest.seatAt(token);
    const staff = await staffApi(seed.waiter);
    const transitions: string[] = [];
    page.on('request', (sent) => {
      if (sent.method() === 'POST' && sent.url().endsWith('/transitions')) {
        transitions.push(sent.url());
      }
    });
    try {
      const placed = await guest.order();
      const order = card(page, placed.number);
      await expect(column(page, 'PENDING').locator(order)).toBeVisible();
      const answered = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && response.url().endsWith('/transitions'),
      );
      await ticketOf(page, placed.number)
        .getByRole('button', { name: 'Prihvati', exact: true })
        .dblclick();
      expect((await answered).status()).toBe(200);
      await expect(column(page, 'CONFIRMED').locator(order)).toBeVisible();
      // The button is busy from the first tap on: the second never reaches the server.
      expect(transitions).toHaveLength(1);
      // No error (the alarm for orders waiting elsewhere is not one).
      await expect(alert(page).filter({ hasNotText: /čeka/ })).toHaveCount(0);

      // Two tablets that both saw version 0 accept another order at the same
      // instant: one moves it, the other is told it changed (or finds it there).
      const next = await guest.order();
      const both = await Promise.all([
        staff.transition(venueId, next.id, 0, 'CONFIRMED'),
        staff.transition(venueId, next.id, 0, 'CONFIRMED'),
      ]);
      expect(both).toContain(200);
      for (const status of both) expect([200, 409]).toContain(status);
      expect(
        await countRows(
          `SELECT count(*) AS n FROM order_status_history WHERE order_id = $1 AND to_status = $2`,
          [next.id, 'CONFIRMED'],
        ),
      ).toBe(1);
      expect(
        await countRows(
          `SELECT count(*) AS n FROM outbox_events
            WHERE aggregate_id = $1 AND type = 'order.confirmed'`,
          [next.id],
        ),
      ).toBe(1);
      await expect.poll(() => guest.status(next.id)).toBe('CONFIRMED');
    } finally {
      await guest.dispose();
      await staff.api.dispose();
    }
  });

  test('another venue: the board, the administration and the API all refuse a non-member', async ({
    page,
  }) => {
    const rows = await query<{ id: string }>(
      `INSERT INTO venues (id, name) VALUES (tf_uuidv7(), 'E2E Drugi lokal') RETURNING id`,
    );
    const other = rows[0]?.id ?? '';
    await tableWithCode(other, unique('F2'));
    await openBoardAsWaiter(page);

    // The board of a venue the waiter is not a member of: the "does not exist
    // or is not available" answer, no socket opened, nothing of it shown.
    await page.goto(`/venues/${other}/orders`);
    await expect(
      page.getByRole('alert').filter({ hasText: 'ne postoji ili vam nije dostupno' }),
    ).toBeVisible();
    await expect(page.getByTestId('connection')).toHaveCount(0);
    await expect(page.getByText('E2E Drugi lokal')).toHaveCount(0);

    await page.goto(`/venues/${other}/admin`);
    await expect(page.getByText('Za administraciju ovog lokala nemate ovlasti.')).toBeVisible();
    await expect(page.getByText('E2E Drugi lokal')).toHaveCount(0);

    // The API answers exactly as for a venue that does not exist (no probing).
    const missing = crypto.randomUUID();
    for (const venueId of [other, missing]) {
      const read = await page.request.get(`${API}/venues/${venueId}/orders`);
      expect(read.status()).toBe(404);
      expect(((await read.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
      const write = await page.request.post(
        `${API}/venues/${venueId}/orders/${crypto.randomUUID()}/transitions`,
        { headers: { Origin: WEB_ORIGIN, 'If-Match': '"0"' }, data: { to: 'CONFIRMED' } },
      );
      expect(write.status()).toBe(404);
    }
  });

  test("a guest cannot read another guest's order, and cannot tell it from one that does not exist", async () => {
    const venueId = await demoVenueId();
    const { token } = await tableWithCode(venueId, unique('F3'));
    const first = await Guest.seatAt(token);
    const second = await Guest.seatAt(token);
    const staff = await staffApi(seed.waiter);
    try {
      const placed = await first.order();
      const foreign = await second.api.get(`${API}/guest/orders/${placed.id}`);
      const missing = await second.api.get(`${API}/guest/orders/${crypto.randomUUID()}`);
      expect(foreign.status()).toBe(404);
      expect(missing.status()).toBe(404);
      const code = async (response: typeof foreign) =>
        ((await response.json()) as { error: { code: string } }).error.code;
      expect(await code(foreign)).toBe(await code(missing));
      const list = (await (await second.api.get(`${API}/guest/orders`)).json()) as unknown[];
      expect(list).toHaveLength(0);
      await staff.settle(venueId, placed.id);
    } finally {
      await first.dispose();
      await second.dispose();
      await staff.api.dispose();
    }
  });

  test('a replaced code stops working at once; with a grace period, only until it ends', async () => {
    const venueId = await demoVenueId();
    const { tableId, token: old } = await tableWithCode(venueId, unique('F4'));
    const scan = async (token: string) => {
      const context = await request.newContext({ extraHTTPHeaders: { Origin: WEB_ORIGIN } });
      try {
        const response = await context.post(`${API}/guest/sessions`, { data: { token } });
        const body = (await response.json()) as { error?: { code: string } };
        return { status: response.status(), code: body.error?.code };
      } finally {
        await context.dispose();
      }
    };
    expect((await scan(old)).status).toBe(201);

    const fresh = await rotateCode(venueId, tableId);
    expect(await scan(old)).toEqual({ status: 404, code: 'QR_INVALID' });
    expect((await scan(fresh)).status).toBe(201);

    // Rotated with a grace period: both work until it ends, then only the new one.
    // The rotation is dated 10 minutes back, so that the grace period below ends
    // 10 minutes in the past: the API checks it by its own clock, not the
    // database's, and the two may differ by seconds (WSL2).
    const newest = await rotateCode(venueId, tableId, 60, 10);
    expect((await scan(fresh)).status).toBe(201);
    expect((await scan(newest)).status).toBe(201);
    // The grace period runs out (the code stays ROTATED; only its time passes).
    await sql(
      `UPDATE qr_codes SET grace_until = rotated_at + interval '1 millisecond'
        WHERE table_id = $1 AND status = 'ROTATED' AND grace_until > now()`,
      [tableId],
    );
    expect(await scan(fresh)).toEqual({ status: 404, code: 'QR_INVALID' });
    expect((await scan(newest)).status).toBe(201);
  });

  test('an expired guest session: nothing is sent, the server refuses it anyway, the guest scans again', async ({
    browser,
  }) => {
    const number = unique('F5');
    const { tableId, token } = await tableWithCode(await demoVenueId(), number);
    const context = await guestPhone(browser);
    const page = await context.newPage();
    // What is tested is the check before sending. A live page also learns it
    // from its socket or its next menu read; those are switched off here.
    await context.routeWebSocket('**/api/v1/realtime/**', (ws) => {
      void ws.close();
    });
    await context.route('**/api/v1/realtime/**', (route) => route.abort());
    try {
      await page.goto(`/t/${token}`);
      await expect(page).toHaveURL(/\/menu$/);
      await addEspresso(page);
      await expect(page.getByRole('button', { name: /^Pošalji narudžbu/ })).toBeEnabled();
      await context.route('**/api/v1/guest/menu', (route) => route.abort());
      // The guest's cookie as it is now (an old tab or a script would still hold it).
      const kept = await context.cookies();
      // The session's time runs out while the basket is open.
      await sql(
        `UPDATE guest_sessions SET expires_at = created_at + interval '1 millisecond' WHERE table_id = $1`,
        [tableId],
      );
      // The phone checks its session before sending: the server says it has expired.
      const checked = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' && response.url().endsWith('/guest/session'),
      );
      await page.getByRole('button', { name: /^Pošalji narudžbu/ }).click();
      const answer = await checked;
      expect(answer.status()).toBe(401);
      expect(((await answer.json()) as { error: { code: string } }).error.code).toBe(
        'SESSION_EXPIRED',
      );
      await expect(page.getByRole('heading', { name: 'Skenirajte QR kod na stolu' })).toBeVisible();
      await expect(page.getByText(/sesija je istekla/i)).toBeVisible();
      // An order sent with the expired session anyway is refused by the server.
      const stale = await request.newContext({
        storageState: { cookies: kept, origins: [] },
        extraHTTPHeaders: { Origin: WEB_ORIGIN },
      });
      try {
        const sent = await stale.post(`${API}/guest/orders`, {
          headers: { 'Idempotency-Key': crypto.randomUUID() },
          data: { items: [{ productId: crypto.randomUUID(), quantity: 1 }], expectedTotal: 0 },
        });
        expect(sent.status()).toBe(401);
        expect(((await sent.json()) as { error: { code: string } }).error.code).toBe(
          'SESSION_EXPIRED',
        );
      } finally {
        await stale.dispose();
      }
      expect(
        await countRows(`SELECT count(*) AS n FROM orders WHERE table_id = $1`, [tableId]),
      ).toBe(0);
      // Scanning again starts a new session at the same table.
      await page.goto(`/t/${token}`);
      await expect(page).toHaveURL(/\/menu$/);
      await expect(page.getByText(`Stol ${number}`)).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test('the guest phone loses the network while following an order and catches up', async ({
    browser,
  }) => {
    const venueId = await demoVenueId();
    const { token } = await tableWithCode(venueId, unique('F6'));
    const context = await guestPhone(browser);
    const network = await cuttableNetwork(context);
    const page = await context.newPage();
    const staff = await staffApi(seed.waiter);
    try {
      const placed = await placeFromPhone(page, token);
      const status = page.getByTestId('guest-order-status');
      await expect(status).toHaveText('Narudžba je poslana');

      await expect(page.getByText('Veza je prekinuta')).toHaveCount(0);
      await network.cut();
      // The phone notices it is no longer live.
      await expect(page.getByText('Veza je prekinuta')).toBeVisible({ timeout: 15_000 });
      expect(await staff.transition(venueId, placed.id, 0, 'CONFIRMED')).toBe(200);
      // The event is out (the worker published it) and did not reach the phone.
      await expect
        .poll(() =>
          countRows(
            `SELECT count(*) AS n FROM outbox_events WHERE aggregate_id = $1 AND published_at IS NOT NULL`,
            [placed.id],
          ),
        )
        .toBe(2);
      await expect(status).toHaveText('Narudžba je poslana');

      await network.restore();
      await expect(status).toHaveText('Narudžba je prihvaćena', { timeout: 30_000 });
      await staff.settle(venueId, placed.id);
    } finally {
      await staff.api.dispose();
      await context.close();
    }
  });

  test('realtime blocked: the board says so and still gets new orders by polling', async ({
    page,
    context,
  }) => {
    const venueId = await demoVenueId();
    const { token } = await tableWithCode(venueId, unique('F7'));
    await context.route('**/api/v1/realtime/**', (route) => route.abort());
    await context.routeWebSocket('**/api/v1/realtime/**', (ws) => {
      void ws.close();
    });
    await openBoardAsWaiter(page, false);
    await expect(page.getByTestId('connection')).toHaveAttribute('data-state', 'disconnected', {
      timeout: 30_000,
    });
    await expect(page.getByText(/osvježavaju svakih 15 s/).first()).toBeVisible();
    const guest = await Guest.seatAt(token);
    const staff = await staffApi(seed.waiter);
    try {
      const placed = await guest.order();
      // No socket: the 15 s poll brings it.
      await expect(card(page, placed.number)).toBeVisible({ timeout: 25_000 });
      await staff.settle(venueId, placed.id);
    } finally {
      await guest.dispose();
      await staff.api.dispose();
    }
  });

  test('a waiter disabled mid-shift is taken off the board', async ({ page }) => {
    const waiter = await extraWaiter(unique('disabled'));
    await signIn(page, waiter.email);
    await page.getByRole('link', { name: 'Otvori narudžbe' }).click();
    await expect(page.getByRole('heading', { name: 'Narudžbe', level: 1 })).toBeVisible();
    await expect(page.getByTestId('connection')).toHaveAttribute('data-state', 'connected');
    await sql(`UPDATE venue_members SET status = 'DISABLED' WHERE user_id = $1`, [waiter.userId]);
    await expect(page).toHaveURL(/\/venues\?access=ended$/, { timeout: 30_000 });
    await expect(alert(page)).toContainText('Pristup tom lokalu nemate');
    await expect(page.getByRole('link', { name: 'Otvori narudžbe' })).toHaveCount(0);
  });

  test('a session revoked mid-shift sends the board to sign-in', async ({ page }) => {
    const waiter = await extraWaiter(unique('revoked'));
    await signIn(page, waiter.email);
    await page.getByRole('link', { name: 'Otvori narudžbe' }).click();
    await expect(page.getByRole('heading', { name: 'Narudžbe', level: 1 })).toBeVisible();
    await sql(
      `UPDATE user_sessions SET revoked_at = now(), revoked_reason = 'user_disabled'
        WHERE user_id = $1 AND revoked_at IS NULL`,
      [waiter.userId],
    );
    await expect(page).toHaveURL(/\/login/, { timeout: 30_000 });
    // Back in, and on to the same board.
    await page.getByLabel('E-mail').fill(waiter.email);
    await page.getByLabel('Lozinka').fill(seed.password);
    await page.getByRole('button', { name: 'Prijava' }).click();
    await expect(page.getByRole('heading', { name: 'Narudžbe', level: 1 })).toBeVisible();
  });
});
