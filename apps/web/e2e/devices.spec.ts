import { mkdirSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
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

test.describe('the kitchen tablet (A-205 phase 2e)', () => {
  test('the owner pairs it; it sees only its kitchen screen; the board, the administration and the bar are closed; Počni, Spremno; revoked, it loses access at once', async ({
    page,
    browser,
  }) => {
    // Three people and a tablet, through pairing, service and revocation; next dev compiles each page first.
    test.setTimeout(180_000);
    const venueId = await demoVenueId();
    await sql(
      `INSERT INTO venue_features (venue_id, feature) VALUES ($1, 'kitchen_flow'), ($1, 'stations')
       ON CONFLICT DO NOTHING`,
      [venueId],
    );
    const dishCategory = crypto.randomUUID();
    const dish = crypto.randomUUID();
    await sql(
      `INSERT INTO categories (id, venue_id, name_i18n, sort_order, station)
       VALUES ($1, $2, '{"hr":"Jela"}', 9, 'KITCHEN')`,
      [dishCategory, venueId],
    );
    await sql(
      `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross)
       VALUES ($1, $2, $3, '{"hr":"Rižoto s gljivama"}', 1200)`,
      [dish, venueId, dishCategory],
    );
    const guest = await Guest.seat(5);
    const [drink] = await guest.categories();
    if (drink === undefined) throw new Error('the demo menu has nothing to drink');
    const context = (viewport: { width: number; height: number }) =>
      browser.newContext({
        baseURL: WEB_ORIGIN,
        viewport,
        locale: 'hr-HR',
        timezoneId: 'Europe/Zagreb',
      });
    const ownerContext = await context({ width: 1280, height: 900 });
    const tabletContext = await context({ width: 1024, height: 768 });
    try {
      // The owner pairs a tablet in "Zaposlenici".
      const owner = await ownerContext.newPage();
      await signIn(owner, seed.owner);
      await expect(owner).not.toHaveURL(/\/login/);
      await owner.goto(`/venues/${venueId}/admin/staff`);
      const section = owner.getByTestId('kitchen-devices');
      await expect(section.getByRole('heading', { name: 'Kuhinjski uređaji' })).toBeVisible();
      await section.getByRole('button', { name: 'Upari kuhinjski tablet' }).click();
      const naming = owner.getByRole('dialog');
      await naming.getByLabel('Naziv').fill('Kuhinja 1');
      await naming.getByRole('button', { name: 'Izradi link' }).click();
      const pairing = owner.getByTestId('device-pairing');
      await expect(pairing.locator('img')).toBeVisible();
      const url = await owner.getByTestId('device-pairing-url').inputValue();
      expect(url).toMatch(/\/pair#token=[A-Za-z0-9_-]{43}$/);
      await expectAccessible(owner);
      await owner.getByRole('dialog').screenshot({ path: shot('34-device-pairing.png') });
      await owner.getByRole('dialog').getByRole('button', { name: 'Gotovo' }).click();
      await expect(section.getByTestId('device-row')).toHaveCount(1);

      // The tablet opens the link: paired, the token gone from the address, its kitchen screen.
      const tablet = await tabletContext.newPage();
      await tablet.goto(url.replace(/^https?:\/\/[^/]+/, ''));
      await expect(tablet).toHaveURL(/\/kitchen$/);
      expect(tablet.url()).not.toContain('token');
      await expect(tablet.getByTestId('kitchen-device')).toHaveText('Kuhinja 1');
      await expect(tablet.getByTestId('connection')).toHaveAttribute('data-state', 'connected');
      await tablet.getByTestId('sound-off').click();

      // A drink and the dish, and a drink alone (the bar's), accepted by the waiter.
      await openBoardAsWaiter(page);
      const placed = await guest.orderProducts([drink.productId, dish], {
        [dish]: 'Alergija na gluten',
      });
      const drinks = await guest.orderProducts([drink.productId]);
      for (const number of [placed.number, drinks.number]) {
        const accept = card(page, number);
        await accept.getByRole('button', { name: 'Prihvati' }).click();
        await expect(accept).toContainText('Prihvaćena');
      }

      // Only the kitchen's line, live.
      const toPrepare = kitchenCard(tablet, 'CONFIRMED', placed.number);
      await expect(toPrepare.getByTestId('kitchen-line')).toHaveCount(1);
      await expect(toPrepare.getByTestId('kitchen-line')).toContainText('Rižoto s gljivama');
      await expect(toPrepare.getByTestId('kitchen-line-note')).toContainText('Alergija na gluten');
      await expect(tablet.locator(`[data-number="${String(drinks.number)}"]`)).toHaveCount(0);
      await expectAccessible(tablet);
      await tablet.screenshot({ path: shot('35-device-kitchen-screen.png') });

      // Nothing else: the board and the administration want a staff sign-in; the bar's
      // order and the whole orders API are closed to it.
      for (const path of [`/venues/${venueId}/orders`, `/venues/${venueId}/admin`]) {
        await tablet.goto(path);
        await expect(tablet).toHaveURL(/\/login/);
      }
      const api = tablet.context().request;
      expect((await api.get(`${API}/venues/${venueId}/kitchen/orders/${drinks.id}`)).status()).toBe(
        404,
      );
      expect((await api.get(`${API}/venues/${venueId}/orders/${drinks.id}`)).status()).toBe(401);
      expect((await api.get(`${API}/venues/${venueId}/orders?board=true`)).status()).toBe(401);
      expect((await api.get(`${API}/venues/${venueId}/audit`)).status()).toBe(401);

      // Back to its screen: Počni, Spremno.
      await tablet.goto('/kitchen');
      await expect(tablet.getByTestId('connection')).toHaveAttribute('data-state', 'connected');
      await kitchenCard(tablet, 'CONFIRMED', placed.number)
        .getByRole('button', { name: 'Počni', exact: true })
        .click();
      await kitchenCard(tablet, 'IN_PREPARATION', placed.number)
        .getByRole('button', { name: 'Spremno', exact: true })
        .click();
      await expect(kitchenCard(tablet, 'READY', placed.number)).toContainText('Čeka konobara');
      await expect.poll(() => guest.status(placed.id)).toBe('READY');
      // The waiter serves it, live on the board; it leaves the tablet's screen.
      const served = card(page, placed.number);
      await served.getByRole('button', { name: 'Posluženo' }).click();
      await expect.poll(() => guest.status(placed.id)).toBe('DELIVERED');
      await expect(kitchenCard(tablet, 'READY', placed.number)).toHaveCount(0);
      const history = await query<{ to_status: string; actor_type: string }>(
        `SELECT to_status, actor_type FROM order_status_history WHERE order_id = $1
          ORDER BY created_at, id`,
        [placed.id],
      );
      expect(history.map((row) => [row.to_status, row.actor_type])).toEqual([
        ['PENDING', 'GUEST'],
        ['CONFIRMED', 'STAFF'],
        ['IN_PREPARATION', 'DEVICE'],
        ['READY', 'DEVICE'],
        ['DELIVERED', 'STAFF'],
      ]);

      // The owner revokes it: the tablet loses access at once, without a reload.
      await owner.reload();
      const row = section.locator('[data-testid="device-row"][data-name="Kuhinja 1"]');
      await row.getByRole('button', { name: 'Opozovi' }).click();
      await owner.getByRole('dialog').getByRole('button', { name: 'Opozovi' }).click();
      await expect(section.getByTestId('device-row')).toHaveCount(0);
      await expect(tablet.getByTestId('device-ended')).toBeVisible({ timeout: 5000 });
      await expect(tablet.getByTestId('device-not-paired')).toBeVisible();
      expect((await api.get(`${API}/venues/${venueId}/kitchen/orders`)).status()).toBe(401);
    } finally {
      await sql(
        `UPDATE venue_devices SET revoked_at = now(), revoked_by_user_id = created_by_user_id,
                session_token_hash = NULL, session_expires_at = NULL
          WHERE venue_id = $1 AND revoked_at IS NULL`,
        [venueId],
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
      await ownerContext.close();
      await tabletContext.close();
    }
  });

  test('a link that was used or never existed pairs nothing, and says so', async ({ page }) => {
    await page.goto(`/pair#token=${'A'.repeat(43)}`);
    await expect(page.getByTestId('pair-failed')).toBeVisible();
    expect(page.url()).not.toContain('token');
    await page.goto('/kitchen');
    await expect(page.getByTestId('device-not-paired')).toBeVisible();
  });
});
