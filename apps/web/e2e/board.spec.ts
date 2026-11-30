import { mkdirSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import { WEB_ORIGIN } from './env.ts';
import {
  Guest,
  alert,
  card,
  column,
  cuttableNetwork,
  demoVenueId,
  expectAccessible,
  openBoardAsWaiter,
  query,
  seed,
  signIn,
  sql,
} from './support.ts';

const SCREENS = new URL('../../../docs/design/screens/', import.meta.url);
mkdirSync(SCREENS, { recursive: true });
const shot = (name: string) => new URL(name, SCREENS).pathname.replace(/^\/([A-Za-z]:)/, '$1');

test.describe('waiter board', () => {
  test('a guest order appears live; the waiter accepts it; the guest sees it', async ({ page }) => {
    await openBoardAsWaiter(page);
    await expectAccessible(page);
    const guest = await Guest.seat(0);
    try {
      const placed = await guest.order(2);
      // No reload: the event travels outbox -> worker -> Redis -> socket -> REST refetch.
      const order = card(page, placed.number);
      await expect(column(page, 'PENDING').locator(order)).toBeVisible();
      await expect(order).toContainText('2×');
      await expect(order).toContainText('Ukupno (informativno)');
      await expectAccessible(page);

      await order.getByRole('button', { name: 'Prihvati' }).click();
      await expect(column(page, 'CONFIRMED').locator(order)).toBeVisible();
      await expect(page.getByRole('status').filter({ hasText: 'Gotovo' })).toContainText(
        `#${String(placed.number)}`,
      );
      await expect.poll(() => guest.status(placed.id)).toBe('CONFIRMED');

      // Accepted is the last step: only cancelling is left.
      await expect(order.locator('.order-actions').getByRole('button')).toHaveText(['Otkaži']);

      // Nobody has to clear it: after its time it leaves the board by itself.
      await page.clock.install();
      await page.clock.fastForward('16:00');
      await expect(order).toHaveCount(0);
    } finally {
      await guest.dispose();
    }
  });

  test('rejecting asks for confirmation; cancelling an accepted order needs a reason', async ({
    page,
  }) => {
    await openBoardAsWaiter(page);
    const guest = await Guest.seat(1);
    try {
      const first = await guest.order();
      const order = card(page, first.number);
      await order.getByRole('button', { name: 'Odbij' }).click();
      const dialog = page.getByRole('dialog', {
        name: `Odbiti narudžbu #${String(first.number)}?`,
      });
      await expect(dialog).toBeVisible();
      await expectAccessible(page);
      // "No" keeps it.
      await dialog.getByRole('button', { name: 'Ne, zadrži' }).click();
      await expect(dialog).toBeHidden();
      await expect(column(page, 'PENDING').locator(order)).toBeVisible();

      await order.getByRole('button', { name: 'Odbij' }).click();
      // The guest's reason is required: nothing is sent without it.
      await page.getByRole('button', { name: 'Da, odbij' }).click();
      await expect(page.getByText('Odaberite što će gost pročitati.')).toBeVisible();
      await expect.poll(() => guest.status(first.id)).toBe('PENDING');
      await page.getByLabel('Ovo trenutno ne poslužujemo.').check();
      await page.getByRole('button', { name: 'Da, odbij' }).click();
      await expect(column(page, 'finished').locator(order)).toHaveAttribute(
        'data-status',
        'CANCELLED',
      );
      await expect.poll(() => guest.status(first.id)).toBe('CANCELLED');

      // Once accepted, cancelling takes a reason.
      const second = await guest.order();
      const accepted = card(page, second.number);
      await accepted.getByRole('button', { name: 'Prihvati' }).click();
      await expect(column(page, 'CONFIRMED').locator(accepted)).toBeVisible();
      await accepted.getByRole('button', { name: 'Otkaži' }).click();
      await page.getByLabel(/^Drugo/).check();
      await page.getByRole('button', { name: 'Da, otkaži' }).click();
      // Nothing was sent: the dialog stays, asking for the staff's own text.
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect.poll(() => guest.status(second.id)).toBe('CONFIRMED');
      await page.getByLabel('Interna napomena (gost je ne vidi)').fill('Gost je otišao');
      await page.getByRole('button', { name: 'Da, otkaži' }).click();
      await expect(column(page, 'finished').locator(accepted)).toHaveAttribute(
        'data-status',
        'CANCELLED',
      );
      await expect.poll(() => guest.status(second.id)).toBe('CANCELLED');
    } finally {
      await guest.dispose();
    }
  });

  test('an order nobody has taken raises the alarm after the venue threshold', async ({ page }) => {
    await sql(`UPDATE venues SET unacknowledged_alert_seconds = 10`);
    try {
      await openBoardAsWaiter(page);
      const guest = await Guest.seat(2);
      try {
        const placed = await guest.order();
        const order = card(page, placed.number);
        await expect(order).toBeVisible();
        await expect(alert(page).filter({ hasText: 'čeka' })).toHaveCount(0);
        await expect(alert(page).filter({ hasText: 'čeka' })).toBeVisible({
          timeout: 20_000,
        });
        await expect(order).toHaveClass(/order-card--alarm/);
        // The worker escalates it too.
        await expect(order.getByText('Eskalirano')).toBeVisible({ timeout: 20_000 });
        await order.getByRole('button', { name: 'Prihvati' }).click();
        await expect(alert(page).filter({ hasText: 'čeka' })).toHaveCount(0);
      } finally {
        await guest.dispose();
      }
    } finally {
      await sql(`UPDATE venues SET unacknowledged_alert_seconds = 60`);
    }
  });

  test('offline: the board says so, and catches up when the network returns', async ({
    page,
    context,
  }) => {
    const network = await cuttableNetwork(context);
    await openBoardAsWaiter(page);
    const guest = await Guest.seat(0);
    try {
      await network.cut();
      await expect(page.getByTestId('connection')).toHaveAttribute('data-state', 'offline');
      await expect(page.getByText('Nema mreže: prikaz možda nije ažuran').first()).toBeVisible();
      const missed = await guest.order();
      // Published, and not heard: the board has no way to know yet.
      await expect
        .poll(
          async () =>
            (
              await query<{ published_at: Date | null }>(
                'SELECT published_at FROM outbox_events WHERE aggregate_id = $1',
                [missed.id],
              )
            )[0]?.published_at ?? null,
        )
        .not.toBeNull();
      await expect(card(page, missed.number)).toHaveCount(0);
      await network.restore();
      await expect(page.getByTestId('connection')).toHaveAttribute('data-state', 'connected', {
        timeout: 30_000,
      });
      await expect(card(page, missed.number)).toBeVisible();
    } finally {
      await guest.dispose();
    }
  });

  test('two waiters: a stale action is refused, explained, and the card shows the truth', async ({
    page,
    browser,
  }) => {
    await openBoardAsWaiter(page);
    const otherContext = await browser.newContext();
    const other = await otherContext.newPage();
    const guest = await Guest.seat(1);
    try {
      const placed = await guest.order();
      await expect(card(page, placed.number)).toBeVisible();

      // The second tablet never hears about changes: no realtime, no catch-up
      // (only its first load and single-order reads get through).
      await otherContext.route('**/api/v1/realtime/**', (route) => route.abort());
      await otherContext.routeWebSocket('**/api/v1/realtime/**', (ws) => {
        void ws.close();
      });
      await otherContext.route(
        (url) => url.pathname.endsWith('/events') && url.searchParams.has('after'),
        (route) => route.abort(),
      );
      await openBoardAsWaiter(other, false);
      await expect(card(other, placed.number)).toBeVisible();

      // ...while the first one accepts the order.
      const mine = card(page, placed.number);
      await mine.getByRole('button', { name: 'Prihvati' }).click();
      await expect(column(page, 'CONFIRMED').locator(mine)).toBeVisible();

      // The second tablet still shows it as new and tries to reject it.
      const stale = card(other, placed.number);
      await expect(column(other, 'PENDING').locator(stale)).toBeVisible();
      await stale.getByRole('button', { name: 'Odbij' }).click();
      await other.getByLabel('Molimo, obratite se konobaru.', { exact: true }).check();
      await other.getByRole('button', { name: 'Da, odbij' }).click();
      await expect(alert(other).filter({ hasText: 'u međuvremenu promijenio' })).toBeVisible();
      // Refused, and the card now shows what the server has.
      await expect(column(other, 'CONFIRMED').locator(stale)).toBeVisible();
      await expect.poll(() => guest.status(placed.id)).toBe('CONFIRMED');
    } finally {
      await guest.dispose();
      await otherContext.close();
    }
  });
});

/** The demo venue's board as the signed-in member sees it, in the list view. */
async function boardList(page: Page, venueId: string): Promise<void> {
  await page.goto(`/venues/${venueId}/orders`);
  await expect(page.getByRole('heading', { name: 'Narudžbe', level: 1 })).toBeVisible();
  await expect(page.getByTestId('connection')).toHaveAttribute('data-state', 'connected');
  const views = page.getByRole('group', { name: 'Prikaz' });
  await expect(page.locator('[data-column="PENDING"]').or(views)).toBeVisible();
  if ((await views.count()) > 0) await views.getByRole('button', { name: 'Popis' }).click();
  await expect(page.locator('[data-column="PENDING"]')).toBeVisible();
}

test.describe('the kitchen flow (A-205 phase 2a)', () => {
  test('the waiter accepts and serves; with the kitchen tablet down the manager takes the kitchen steps, marked', async ({
    page,
    browser,
  }) => {
    const venueId = await demoVenueId();
    // The feature is planned: turned on in the database, for this test only.
    await sql(
      `INSERT INTO venue_features (venue_id, feature) VALUES ($1, 'kitchen_flow') ON CONFLICT DO NOTHING`,
      [venueId],
    );
    const guest = await Guest.seat(2);
    const managerContext = await browser.newContext({
      baseURL: WEB_ORIGIN,
      viewport: { width: 1280, height: 900 },
      locale: 'hr-HR',
      timezoneId: 'Europe/Zagreb',
    });
    const guestContext = await browser.newContext({
      baseURL: WEB_ORIGIN,
      viewport: { width: 390, height: 844 },
      locale: 'hr-HR',
      timezoneId: 'Europe/Zagreb',
      storageState: await guest.api.storageState(),
    });
    try {
      await openBoardAsWaiter(page);
      const placed = await guest.order();
      const order = card(page, placed.number);
      await order.getByRole('button', { name: 'Prihvati' }).click();
      await expect(order).toContainText('Prihvaćena');
      // The waiter never takes the kitchen's steps.
      await expect(order.locator('.order-actions').getByRole('button')).toHaveText(['Otkaži']);

      // The kitchen tablet is down: the manager, from the board.
      const manager = await managerContext.newPage();
      await signIn(manager, seed.manager);
      await expect(manager).not.toHaveURL(/\/login/);
      await boardList(manager, venueId);
      const managed = card(manager, placed.number);
      await managed.getByRole('button', { name: 'Počni pripremu (mimo kuhinje)' }).click();
      await expect(managed).toContainText('U pripremi');
      await expect(managed.getByRole('button', { name: 'Spremno (mimo kuhinje)' })).toBeVisible();
      await expectAccessible(manager);
      await managed.screenshot({ path: shot('28-board-kitchen-order.png') });
      await managed.getByRole('button', { name: 'Spremno (mimo kuhinje)' }).click();
      await expect.poll(() => guest.status(placed.id)).toBe('READY');

      // The guest sees where it is.
      const guestPage = await guestContext.newPage();
      await guestPage.goto(`/orders/${placed.id}`);
      await expect(guestPage.getByTestId('guest-order-status')).toHaveText('Narudžba je spremna');
      await expect(guestPage.getByTestId('guest-step-READY')).toHaveAttribute(
        'aria-current',
        'step',
      );
      await expect(guestPage.getByTestId('guest-step-DELIVERED')).toHaveAttribute(
        'data-state',
        'waiting',
      );
      await expectAccessible(guestPage);
      await guestPage.screenshot({ path: shot('29-guest-kitchen-order.png'), fullPage: true });

      // The waiter serves; live on their board.
      await order.getByRole('button', { name: 'Posluženo' }).click();
      await expect.poll(() => guest.status(placed.id)).toBe('DELIVERED');
      const history = await query<{ to_status: string; outside_kitchen: boolean }>(
        `SELECT to_status, outside_kitchen FROM order_status_history WHERE order_id = $1
          ORDER BY created_at, id`,
        [placed.id],
      );
      expect(history.map((row) => [row.to_status, row.outside_kitchen])).toEqual([
        ['PENDING', false],
        ['CONFIRMED', false],
        ['IN_PREPARATION', true],
        ['READY', true],
        ['DELIVERED', false],
      ]);
    } finally {
      await sql(`DELETE FROM venue_features WHERE venue_id = $1 AND feature = 'kitchen_flow'`, [
        venueId,
      ]);
      await guest.dispose();
      await managerContext.close();
      await guestContext.close();
    }
  });
});
