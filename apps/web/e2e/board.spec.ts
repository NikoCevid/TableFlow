import { expect, test } from '@playwright/test';
import {
  Guest,
  accept,
  acceptedOf,
  alert,
  card,
  column,
  cuttableNetwork,
  expectAccessible,
  openBoardAsWaiter,
  orderStatus,
  query,
  sql,
  ticketOf,
} from './support.ts';

test.describe('waiter board', () => {
  test('a guest order appears live; the waiter accepts it; the guest sees it', async ({ page }) => {
    await openBoardAsWaiter(page);
    // Until the sound is on, the board says so, permanently (one tap turns it on).
    await expect(page.getByTestId('sound-off')).toHaveText(
      'Zvuk isključen — dodirnite za uključivanje',
    );
    await expectAccessible(page);
    const guest = await Guest.seat(0);
    try {
      const placed = await guest.order(2);
      // No reload: the event travels outbox -> worker -> Redis -> socket -> REST refetch.
      const order = card(page, placed.number);
      await expect(column(page, 'PENDING').locator(order)).toBeVisible();
      await expect(order).toContainText('2×');
      // One total, the ticket's (A-212 C: one ticket per table).
      await expect(ticketOf(page, placed.number)).toContainText('Ukupno (informativno)');
      await expectAccessible(page);

      // The table's ticket accepts it (A-212 C: one ticket per table).
      await accept(page, placed.number);
      await expect(column(page, 'CONFIRMED').locator(order)).toBeVisible();
      await expect(page.getByRole('status').filter({ hasText: 'prihvaćen' })).toBeVisible();
      await expect.poll(() => guest.status(placed.id)).toBe('CONFIRMED');

      // Accepted, the order itself has only cancelling left.
      await expect(order.locator('.order-actions').getByRole('button')).toHaveText(['Otkaži']);

      // It stays until "Dovršeno" for its table (A-212 C: no 15-minute rule).
      await page.clock.install();
      await page.clock.fastForward('16:00');
      await expect(column(page, 'CONFIRMED').locator(order)).toBeVisible();
      await acceptedOf(page, placed.number).getByRole('button', { name: 'Dovršeno' }).click();
      const dialog = page.getByRole('dialog', { name: /^Dovršiti stol/ });
      // Other tests may have left accepted orders on this table: they go too.
      await expect(dialog).toContainText(/prihvać\S+ narudžb\S+ bit će označen/);
      await dialog.getByRole('button', { name: 'Da, dovršeno' }).click();
      await expect(column(page, 'finished').locator(order)).toHaveAttribute(
        'data-status',
        'DELIVERED',
      );
      await expect.poll(() => orderStatus(placed.id)).toBe('DELIVERED');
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
      await accept(page, second.number);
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
        // How long it has waited, as on the floor plan; nothing is "escalated" (A-213).
        await expect(order.getByTestId('order-waiting')).toHaveText(/^Čeka \d+ min$/);
        await expect(order.getByText('Eskalirano')).toHaveCount(0);
        await accept(page, placed.number);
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
      await accept(page, placed.number);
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
