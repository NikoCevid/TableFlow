import { mkdirSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import { WEB_ORIGIN } from './env.ts';
import {
  Guest,
  card,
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

const kitchenCard = (page: Page, column: string, number: number) =>
  page.locator(
    `[data-column="${column}"] [data-testid="kitchen-card"][data-number="${String(number)}"]`,
  );

test.describe('the kitchen screen (A-205 phase 2d)', () => {
  test('the cook sees only the kitchen lines, the allergy note stands out; Počni, Spremno; the waiter serves; the guest follows', async ({
    page,
    browser,
  }) => {
    const venueId = await demoVenueId();
    // Planned features: turned on in the database, for this test only.
    await sql(
      `INSERT INTO venue_features (venue_id, feature) VALUES ($1, 'kitchen_flow'), ($1, 'stations')
       ON CONFLICT DO NOTHING`,
      [venueId],
    );
    // The demo café serves no food: a kitchen category and a dish, for this test only.
    const dishCategory = crypto.randomUUID();
    const dish = crypto.randomUUID();
    await sql(
      `INSERT INTO categories (id, venue_id, name_i18n, sort_order, station)
       VALUES ($1, $2, '{"hr":"Jela"}', 9, 'KITCHEN')`,
      [dishCategory, venueId],
    );
    await sql(
      `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross)
       VALUES ($1, $2, $3, '{"hr":"Pileći rižoto"}', 1100)`,
      [dish, venueId, dishCategory],
    );
    // A cook (KITCHEN) with the seed's password: the demo has none.
    const cook = crypto.randomUUID();
    const cookEmail = `kuhar-${cook.slice(0, 8)}@example.test`;
    await sql(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'Kuhar')`, [cook, cookEmail]);
    await sql(
      `INSERT INTO user_credentials (user_id, password_hash)
       SELECT $1, c.password_hash FROM user_credentials c JOIN users u ON u.id = c.user_id
        WHERE u.email = $2`,
      [cook, seed.waiter],
    );
    await sql(
      `INSERT INTO venue_members (id, venue_id, user_id, role) VALUES ($1, $2, $3, 'KITCHEN')`,
      [crypto.randomUUID(), venueId, cook],
    );

    const guest = await Guest.seat(4);
    const [drink] = await guest.categories();
    if (drink === undefined) throw new Error('the demo menu has nothing to drink');
    const tablet = { width: 1024, height: 768 };
    const kitchenContext = await browser.newContext({
      baseURL: WEB_ORIGIN,
      viewport: tablet,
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
      // The cook signs in and opens the venue's orders: the kitchen screen.
      const kitchen = await kitchenContext.newPage();
      await signIn(kitchen, cookEmail);
      await expect(kitchen.getByRole('heading', { name: 'Odaberite lokal' })).toBeVisible();
      await kitchen.getByRole('link', { name: 'Otvori narudžbe' }).click();
      await expect(kitchen).toHaveURL(new RegExp(`/venues/${venueId}/kitchen$`));
      await expect(kitchen.getByTestId('connection')).toHaveAttribute('data-state', 'connected');

      // Until the sound is on, a conspicuous banner says so; one tap turns it on and it goes.
      const soundOff = kitchen.getByTestId('sound-off');
      await expect(soundOff).toHaveText('Zvuk isključen — dodirnite za uključivanje');
      await expectAccessible(kitchen);
      await kitchen.screenshot({ path: shot('33-kitchen-sound-off.png') });
      await soundOff.click();
      await expect(soundOff).toHaveCount(0);

      // A drink and the dish, with an allergy on the dish and a note on the order.
      await openBoardAsWaiter(page);
      const placed = await guest.orderProducts(
        [drink.productId, dish],
        { [dish]: 'Alergija na gluten' },
        'Bez orašastih plodova',
      );
      // Not the kitchen's until it is accepted.
      // (Other specs may leave kitchen orders of their own on the screen.)
      await expect(
        kitchen.locator(`[data-testid="kitchen-card"][data-number="${String(placed.number)}"]`),
      ).toHaveCount(0);
      const order = card(page, placed.number);
      await order.getByRole('button', { name: 'Prihvati' }).click();
      await expect(order).toContainText('Prihvaćena');

      // Live on the kitchen screen: only the kitchen's line, the notes as warnings.
      const toPrepare = kitchenCard(kitchen, 'CONFIRMED', placed.number);
      await expect(toPrepare).toBeVisible();
      await expect(toPrepare.getByTestId('kitchen-line')).toHaveCount(1);
      await expect(toPrepare.getByTestId('kitchen-line')).toContainText('Pileći rižoto');
      await expect(toPrepare).not.toContainText(drink.productName);
      await expect(toPrepare.getByTestId('kitchen-line-note')).toContainText('Alergija na gluten');
      await expect(toPrepare.getByTestId('kitchen-order-note')).toContainText(
        'Bez orašastih plodova',
      );
      await expectAccessible(kitchen);
      await kitchen.screenshot({ path: shot('32-kitchen-screen.png') });

      // Počni, then Spremno: the cook's own steps, nothing outside the kitchen.
      await toPrepare.getByRole('button', { name: 'Počni', exact: true }).click();
      const cooking = kitchenCard(kitchen, 'IN_PREPARATION', placed.number);
      await expect(cooking).toBeVisible();
      await cooking.getByRole('button', { name: 'Spremno', exact: true }).click();
      const ready = kitchenCard(kitchen, 'READY', placed.number);
      await expect(ready).toContainText('Čeka konobara');
      await expect(ready.getByRole('button')).toHaveCount(0);
      await expect.poll(() => guest.status(placed.id)).toBe('READY');

      // The guest sees where it is.
      const guestPage = await guestContext.newPage();
      await guestPage.goto(`/orders/${placed.id}`);
      await expect(guestPage.getByTestId('guest-order-status')).toHaveText('Narudžba je spremna');
      await expect(guestPage.getByTestId('guest-step-READY')).toHaveAttribute(
        'aria-current',
        'step',
      );

      // The waiter serves: it leaves the kitchen screen, live; the guest sees it served.
      await order.getByRole('button', { name: 'Posluženo' }).click();
      await expect(ready).toHaveCount(0);
      await expect.poll(() => guest.status(placed.id)).toBe('DELIVERED');
      await expect(guestPage.getByTestId('guest-step-DELIVERED')).toHaveAttribute(
        'aria-current',
        'step',
      );

      const history = await query<{ to_status: string; outside_kitchen: boolean }>(
        `SELECT to_status, outside_kitchen FROM order_status_history WHERE order_id = $1
          ORDER BY created_at, id`,
        [placed.id],
      );
      expect(history.map((row) => [row.to_status, row.outside_kitchen])).toEqual([
        ['PENDING', false],
        ['CONFIRMED', false],
        ['IN_PREPARATION', false],
        ['READY', false],
        ['DELIVERED', false],
      ]);
    } finally {
      await sql(
        `UPDATE venue_members SET deleted_at = now() WHERE user_id = $1 AND deleted_at IS NULL`,
        [cook],
      );
      await sql(`UPDATE products SET deleted_at = now(), version = version + 1 WHERE id = $1`, [
        dish,
      ]);
      await sql(`UPDATE categories SET deleted_at = now(), version = version + 1 WHERE id = $1`, [
        dishCategory,
      ]);
      await sql(
        `DELETE FROM venue_features WHERE venue_id = $1 AND feature IN ('kitchen_flow', 'stations')`,
        [venueId],
      );
      await guest.dispose();
      await kitchenContext.close();
      await guestContext.close();
    }
  });

  test('a café has no kitchen screen: it says so and links to the board', async ({ page }) => {
    const venueId = await demoVenueId();
    await openBoardAsWaiter(page);
    await page.goto(`/venues/${venueId}/kitchen`);
    await expect(page.getByText('Ovaj lokal ne radi s kuhinjskim tokom.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Na ploču' })).toBeVisible();
  });
});
