import { mkdirSync } from 'node:fs';
import { type Browser, type Page, devices, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  Guest,
  accept,
  demoVenueId,
  enrolMfa,
  extraUser,
  openBoardAsWaiter,
  query,
  rotateCode,
  seed,
  signIn,
  staffApi,
  tableWithCode,
  SIGNED_IN,
} from './support.ts';

/**
 * Screenshots for the redesign's before/after review (A-191), not a test of
 * behaviour: skipped unless REDESIGN_SHOTS names the folder to write to
 * (docs/design/screens/redesign/<REDESIGN_SHOTS>/), optionally only the sets in
 * REDESIGN_SETS (comma separated: auth, guest, board, admin, platform, narrow,
 * print). Staff screens on a 1366×1024 tablet, guest screens on a 390×844
 * phone; `narrow` takes the staff screens again at 1280×800 and 1024×768 (a
 * tablet held sideways), `print` the QR sheet as it prints.
 *
 *   REDESIGN_SHOTS=a-before REDESIGN_SETS=auth,guest pnpm exec playwright test --project shots
 */
const folder = process.env.REDESIGN_SHOTS;
const sets = new Set(
  (process.env.REDESIGN_SETS ?? 'auth,guest,board,admin,platform,narrow,print').split(','),
);
test.skip(folder === undefined, 'REDESIGN_SHOTS is not set');
test.describe.configure({ mode: 'serial' });

const TABLET = { viewport: { width: 1366, height: 1024 }, hasTouch: true };
const PHONE = {
  ...devices['iPhone 13'],
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 1,
};

function out(name: string): string {
  const dir = new URL(
    `../../../docs/design/screens/redesign/${folder ?? 'none'}/`,
    import.meta.url,
  );
  mkdirSync(dir, { recursive: true });
  return new URL(`${name}.png`, dir).pathname.replace(/^\/([A-Za-z]:)/, '$1');
}

/** Waits for the page to settle (data, fonts) before it is taken. */
async function shoot(page: Page, name: string, fullPage = false): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page.screenshot({ path: out(name), fullPage, animations: 'disabled' });
}

async function device(browser: Browser, kind: 'tablet' | 'phone'): Promise<Page> {
  const context = await browser.newContext({
    ...(kind === 'tablet' ? TABLET : PHONE),
    baseURL: WEB_ORIGIN,
    locale: 'hr-HR',
    timezoneId: 'Europe/Zagreb',
  });
  return context.newPage();
}

/** Open orders other specs left, cancelled as a waiter would: only ours show. */
async function clearBoard(venueId: string): Promise<void> {
  const open = await query<{ id: string; version: number }>(
    `SELECT id, version FROM orders WHERE venue_id = $1 AND status NOT IN ('DELIVERED', 'CANCELLED')`,
    [venueId],
  );
  const waiter = await staffApi(seed.waiter);
  try {
    for (const order of open) {
      await waiter.api.post(`${API}/venues/${venueId}/orders/${order.id}/transitions`, {
        headers: { 'If-Match': `"${String(order.version)}"` },
        data: { to: 'CANCELLED', reasonCode: 'ASK_STAFF', reason: 'Snimke redizajna' },
      });
    }
  } finally {
    await waiter.api.dispose();
  }
}

test('auth', async ({ browser }) => {
  test.skip(!sets.has('auth'));
  for (const kind of ['tablet', 'phone'] as const) {
    const page = await device(browser, kind);
    await page.goto('/login');
    await expect(page.getByRole('button', { name: 'Prijava' })).toBeVisible();
    await shoot(page, `login-${kind}`);
    await page.context().close();
  }
});

/** The guest's six screens, named as the Figma frames they answer (06-11). */
test('guest', async ({ browser }) => {
  test.skip(!sets.has('guest'));
  const venueId = await demoVenueId();
  const { token } = await tableWithCode(venueId, `R${String(Date.now()).slice(-5)}`);
  const page = await device(browser, 'phone');
  const both = async (name: string) => {
    await shoot(page, name);
    await shoot(page, `${name}-full`, true);
  };
  await page.goto(`/t/${token}`);
  await expect(page).toHaveURL(/\/menu$/);
  // Something in the basket first, so the basket bar shows as in Figma.
  await page.getByRole('button', { name: 'Espresso', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Espresso' })
    .getByRole('button', { name: /^Dodaj ·/ })
    .click();
  await page.evaluate(() => {
    (document.querySelector('[data-guest-scroller]') ?? window).scrollTo(0, 0);
  });
  await both('06-guest-menu-home');

  await page.getByRole('searchbox', { name: 'Pretraži meni' }).fill('kava');
  await expect(page.getByTestId('search-count')).toBeVisible();
  await both('07-guest-search');
  await page.getByRole('searchbox', { name: 'Pretraži meni' }).fill('');

  await page.getByRole('button', { name: 'Macchiato', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Macchiato' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel(/^Zobeno mlijeko/).check();
  await dialog.getByRole('button', { name: 'Povećaj količinu' }).click();
  await both('08-guest-customize');
  await dialog.getByRole('button', { name: /^Dodaj ·/ }).click();
  await expect(dialog).toBeHidden();

  await page.getByRole('link', { name: /^Košarica · 3 ·/ }).click();
  await expect(page.getByRole('button', { name: /^Pošalji narudžbu/ })).toBeVisible();
  await page.getByLabel('Napomena za osoblje (nije obavezno)').fill('Molim bez šećera.');
  await both('09-guest-review-order');

  await page.getByRole('button', { name: /^Pošalji narudžbu/ }).click();
  await expect(page.getByTestId('guest-order-status')).toHaveText('Narudžba je poslana');
  await both('10-guest-order-placed');

  // The waiter accepts it; the guest follows it.
  const orderId = new URL(page.url()).pathname.split('/').pop() ?? '';
  const [row] = await query<{ version: number }>('SELECT version FROM orders WHERE id = $1', [
    orderId,
  ]);
  const waiter = await staffApi(seed.waiter);
  try {
    await waiter.transition(venueId, orderId, row?.version ?? 0, 'CONFIRMED');
  } finally {
    await waiter.api.dispose();
  }
  await page.getByRole('link', { name: 'Prati narudžbu' }).click();
  await expect(page.getByTestId('guest-order-status')).toHaveText('Narudžba je prihvaćena');
  await both('11-guest-order-tracking');
  await page.context().close();
});

/**
 * The board (Figma 01-04) on the plan the floor plan spec published: one table
 * with two new orders (one with a note), one accepted; the alarm seen from 2-3 m
 * (the whole screen at a third of its size) and with less motion.
 */
test('board', async ({ browser }) => {
  test.skip(!sets.has('board'));
  const venueId = await demoVenueId();
  await clearBoard(venueId);
  const page = await device(browser, 'tablet');
  await openBoardAsWaiter(page, true, 'plan');
  const response = await page.request.get(`${API}/venues/${venueId}/floor-plans`);
  const body = (await response.json()) as {
    plans: { document: { elements: { type: string; tableId?: string }[] } }[];
    tables: { id: string; number: string }[];
  };
  const ids = new Set(
    body.plans.flatMap((plan) => plan.document.elements.map((element) => element.tableId)),
  );
  const [fresh, accepted] = body.tables.filter((table) => ids.has(table.id));
  if (fresh === undefined || accepted === undefined) throw new Error('two placed tables needed');
  const guestA = await Guest.seatAt(await rotateCode(venueId, fresh.id));
  const guestB = await Guest.seatAt(await rotateCode(venueId, accepted.id));
  const table = (on: Page, number: string) =>
    on.getByTestId('plan-canvas').locator(`[data-type="table"][data-number="${number}"]`);
  try {
    await guestA.order(2);
    await guestA.order(1, 'Bez šećera, molim.');
    const toAccept = await guestB.order(1);
    await expect(table(page, fresh.number).locator('.tf-fp-table--new')).toHaveCount(1);
    await table(page, accepted.number).click();
    await accept(page, toAccept.number);
    await expect(table(page, accepted.number).locator('.tf-fp-table--accepted')).toHaveCount(1);
    // The "done" toast goes by itself; not in the pictures.
    await expect(page.locator('.tf-toast')).toHaveCount(0, { timeout: 5000 });
    await page.getByTestId('board-table-panel').getByRole('button', { name: 'Zatvori' }).click();
    await table(page, fresh.number).click();
    await expect(page.getByTestId('board-table-panel')).toBeVisible();
    await shoot(page, '01-staff-floor-dashboard');
    await page.getByTestId('board-table-panel').getByRole('button', { name: 'Zatvori' }).click();
    await table(page, accepted.number).click();
    await shoot(page, '02-staff-table-detail');
    await page.getByTestId('board-table-panel').getByRole('button', { name: 'Zatvori' }).click();
    await page
      .getByRole('group', { name: 'Prikaz' })
      .getByRole('button', { name: 'Popis' })
      .click();
    await expect(page.locator('[data-column="PENDING"]')).toBeVisible();
    await shoot(page, '03-staff-active-orders');
    await page.getByRole('button', { name: 'Ponuda' }).click();
    await expect(
      page.getByRole('dialog', { name: 'Ponuda' }).getByTestId('offer-product').first(),
    ).toBeVisible();
    await shoot(page, '04-staff-menu-availability');

    // From 2-3 m: the whole board at a third of its size; and with less motion.
    for (const [name, options] of [
      ['alarm-far', { deviceScaleFactor: 0.34 }],
      ['alarm-reduced-motion', { reducedMotion: 'reduce' as const }],
    ] as const) {
      const context = await browser.newContext({
        ...TABLET,
        ...options,
        baseURL: WEB_ORIGIN,
        locale: 'hr-HR',
        timezoneId: 'Europe/Zagreb',
      });
      const far = await context.newPage();
      await openBoardAsWaiter(far, true, 'plan');
      await expect(table(far, fresh.number).locator('.tf-fp-table--new')).toHaveCount(1);
      await far.waitForLoadState('networkidle');
      // Not frozen by the screenshot: the ring is caught as it is.
      await far.screenshot({ path: out(name) });
      await context.close();
    }
  } finally {
    await guestA.dispose();
    await guestB.dispose();
    await page.context().close();
  }
});

test('admin', async ({ browser }) => {
  test.skip(!sets.has('admin'));
  const venueId = await demoVenueId();
  const owner = await extraUser('owner', `shots${String(Date.now())}`);
  const page = await device(browser, 'tablet');
  await signIn(page, owner.email);
  await expect(page).toHaveURL(SIGNED_IN);
  for (const [path, name] of [
    ['', 'admin-overview'],
    ['/menu', 'admin-menu'],
    ['/tables', 'admin-tables'],
    ['/staff', 'admin-staff'],
    ['/settings', 'admin-settings'],
    ['/orders', 'admin-orders'],
    ['/analytics', 'admin-analytics'],
    ['/audit', 'admin-audit'],
  ] as const) {
    await page.goto(`/venues/${venueId}/admin${path}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await shoot(page, name);
  }
  await page.context().close();
});

test('platform', async ({ browser }) => {
  test.skip(!sets.has('platform'));
  const venueId = await demoVenueId();
  const admin = await extraUser('platform', `shots${String(Date.now())}`);
  const page = await device(browser, 'tablet');
  await signIn(page, admin.email);
  await enrolMfa(page);
  for (const [path, name] of [
    ['/platform', 'platform-list'],
    ['/platform/new', 'platform-wizard'],
    [`/platform/venues/${venueId}`, 'platform-workspace'],
    [`/platform/venues/${venueId}/menu`, 'platform-workspace-menu'],
    [`/platform/venues/${venueId}/tables`, 'platform-workspace-tables'],
    [`/platform/venues/${venueId}/floor-plans`, 'platform-editor'],
    [`/platform/venues/${venueId}/staff`, 'platform-workspace-staff'],
    [`/platform/venues/${venueId}/settings`, 'platform-workspace-settings'],
  ] as const) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await shoot(page, name);
  }
  await page.context().close();
});

/** A staff page at a given size (the `narrow` set). */
async function sized(browser: Browser, width: number, height: number): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width, height },
    hasTouch: true,
    baseURL: WEB_ORIGIN,
    locale: 'hr-HR',
    timezoneId: 'Europe/Zagreb',
  });
  return context.newPage();
}

const NARROW = [
  [1280, 800],
  [1024, 768],
] as const;

/**
 * The board, the administration and the platform at 1280×800 and 1024×768: the
 * plan with a table's panel open (two spaces' chips, the waiting pill and the
 * zoom in one row), the list, and the widest admin and platform pages.
 */
test('narrow', async ({ browser }) => {
  test.skip(!sets.has('narrow'));
  const venueId = await demoVenueId();
  await clearBoard(venueId);
  const owner = await extraUser('owner', `narrow${String(Date.now())}`);
  const waiter = await staffApi(seed.waiter);
  const response = await waiter.api.get(`${API}/venues/${venueId}/floor-plans`);
  const body = (await response.json()) as {
    plans: { document: { elements: { type: string; tableId?: string }[] } }[];
    tables: { id: string; number: string }[];
  };
  const placed = new Set(
    body.plans.flatMap((plan) => plan.document.elements.map((element) => element.tableId)),
  );
  const fresh = body.tables.find((table) => placed.has(table.id));
  await waiter.api.dispose();
  if (fresh === undefined) throw new Error('a placed table is needed');
  const guest = await Guest.seatAt(await rotateCode(venueId, fresh.id));
  try {
    await guest.order(2);
    await guest.order(1, 'Bez šećera, molim.');
    for (const [width, height] of NARROW) {
      const size = `${String(width)}x${String(height)}`;
      const board = await sized(browser, width, height);
      await openBoardAsWaiter(board, true, 'plan');
      const table = board
        .getByTestId('plan-canvas')
        .locator(`[data-type="table"][data-number="${fresh.number}"]`);
      await expect(table.locator('.tf-fp-table--new')).toHaveCount(1);
      await table.click();
      await expect(board.getByTestId('board-table-panel')).toBeVisible();
      await shoot(board, `board-plan-panel-${size}`);
      await board.getByTestId('board-table-panel').getByRole('button', { name: 'Zatvori' }).click();
      await board
        .getByRole('group', { name: 'Prikaz' })
        .getByRole('button', { name: 'Popis' })
        .click();
      await expect(board.locator('[data-column="PENDING"]')).toBeVisible();
      await shoot(board, `board-list-${size}`);
      await board.context().close();

      const admin = await sized(browser, width, height);
      await signIn(admin, owner.email);
      await expect(admin).toHaveURL(SIGNED_IN);
      for (const [path, name] of [
        ['', 'admin-overview'],
        ['/menu', 'admin-menu'],
        ['/tables', 'admin-tables'],
        ['/staff', 'admin-staff'],
        ['/orders', 'admin-orders'],
      ] as const) {
        await admin.goto(`/venues/${venueId}/admin${path}`);
        await expect(admin.getByRole('heading', { level: 1 })).toBeVisible();
        await shoot(admin, `${name}-${size}`);
      }
      await admin.context().close();

      // A platform administrator sets up the second factor at the first sign-in.
      const platform = await extraUser('platform', `narrow${String(width)}${String(Date.now())}`);
      const consolePage = await sized(browser, width, height);
      await signIn(consolePage, platform.email);
      await enrolMfa(consolePage);
      for (const [path, name] of [
        ['/platform', 'platform-list'],
        [`/platform/venues/${venueId}/menu`, 'platform-workspace-menu'],
        [`/platform/venues/${venueId}/floor-plans`, 'platform-editor'],
      ] as const) {
        await consolePage.goto(path);
        await expect(consolePage.getByRole('heading', { level: 1 })).toBeVisible();
        await shoot(consolePage, `${name}-${size}`);
      }
      await consolePage.context().close();
    }
  } finally {
    await guest.dispose();
  }
});

/** The QR sheet as it prints, from the administration and from the workspace. */
test('print', async ({ browser }) => {
  test.skip(!sets.has('print'));
  const venueId = await demoVenueId();
  const owner = await extraUser('owner', `print${String(Date.now())}`);
  const page = await device(browser, 'tablet');
  await signIn(page, owner.email);
  await expect(page).toHaveURL(SIGNED_IN);
  await page.goto(`/venues/${venueId}/admin/tables/print`);
  await expect(page.locator('.qr-card').first()).toBeVisible();
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByRole('banner')).toBeHidden();
  await expect(page.getByRole('navigation', { name: 'Administracija lokala' })).toBeHidden();
  await shoot(page, 'print-qr-admin', true);
  await page.context().close();
});
