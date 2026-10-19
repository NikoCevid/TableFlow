import { expect, test } from '@playwright/test';
import {
  Guest,
  alert,
  card,
  column,
  cuttableNetwork,
  expectAccessible,
  openBoardAsWaiter,
  query,
  sql,
} from './support.ts';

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

      await order.getByRole('button', { name: 'U pripremu' }).click();
      await expect(column(page, 'IN_PREPARATION').locator(order)).toBeVisible();
      await order.getByRole('button', { name: 'Spremno' }).click();
      await expect(column(page, 'READY').locator(order)).toBeVisible();
      await order.getByRole('button', { name: 'Isporučeno' }).click();
      await expect(column(page, 'finished').locator(order)).toHaveAttribute(
        'data-status',
        'DELIVERED',
      );
    } finally {
      await guest.dispose();
    }
  });

  test('rejecting asks for confirmation; a started order needs a reason a waiter cannot give', async ({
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
      await page.getByRole('button', { name: 'Da, odbij' }).click();
      await expect(column(page, 'finished').locator(order)).toHaveAttribute(
        'data-status',
        'CANCELLED',
      );
      await expect.poll(() => guest.status(first.id)).toBe('CANCELLED');

      // Once in preparation, only a manager may cancel: the waiter has no button.
      const second = await guest.order();
      const started = card(page, second.number);
      await started.getByRole('button', { name: 'Prihvati' }).click();
      await started.getByRole('button', { name: 'U pripremu' }).click();
      await expect(column(page, 'IN_PREPARATION').locator(started)).toBeVisible();
      await expect(started.getByRole('button', { name: /Otkaži|Odbij/ })).toHaveCount(0);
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

      // ...while the first one accepts the order and starts preparing it.
      const mine = card(page, placed.number);
      await mine.getByRole('button', { name: 'Prihvati' }).click();
      await mine.getByRole('button', { name: 'U pripremu' }).click();
      await expect(column(page, 'IN_PREPARATION').locator(mine)).toBeVisible();

      // The second tablet still shows it as new and tries to reject it.
      const stale = card(other, placed.number);
      await expect(column(other, 'PENDING').locator(stale)).toBeVisible();
      await stale.getByRole('button', { name: 'Odbij' }).click();
      await other.getByRole('button', { name: 'Da, odbij' }).click();
      await expect(alert(other).filter({ hasText: 'u međuvremenu promijenio' })).toBeVisible();
      // Refused, and the card now shows what the server has.
      await expect(column(other, 'IN_PREPARATION').locator(stale)).toBeVisible();
      await expect.poll(() => guest.status(placed.id)).toBe('IN_PREPARATION');
    } finally {
      await guest.dispose();
      await otherContext.close();
    }
  });
});
