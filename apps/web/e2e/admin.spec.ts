import { type BrowserContext, type Page, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  Guest,
  alert,
  demoVenueId,
  enrolMfa,
  expectAccessible,
  extraUser,
  randomToken,
  seed,
  signIn,
  sql,
  tableWithCode,
  watchCsp,
  SIGNED_IN,
  openVenuePage,
} from './support.ts';

/** A 1x1 PNG: the server inspects and re-encodes every upload. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
);

const nav = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Administracija lokala' }).getByRole('link', { name });
const dialog = (page: Page) => page.getByRole('dialog');
const notice = (page: Page) => page.locator('.tf-alert[role="status"]');

/**
 * The owner looks after the demo venue (A-213): sees everything, changes a
 * price and "sold out", pauses a table or the whole venue, removes a guest's
 * note on request. Setting the venue up (menu, tables, QR, staff, settings)
 * is the platform's: see "the platform sets the venue up" below. One
 * signed-in page through the whole story.
 */
test.describe.serial('venue administration (owner)', () => {
  let context: BrowserContext;
  let page: Page;
  let adminUrl = '';
  let violations: string[] = [];

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    page = await context.newPage();
    violations = await watchCsp(page);
  });
  test.afterAll(async () => {
    await context.close();
  });

  test('the owner reaches the administration with a password alone (A-192)', async () => {
    await signIn(page, seed.owner);
    await openVenuePage(page, 'admin');
    await expect(page.getByRole('heading', { name: 'Pregled' })).toBeVisible();
    await expect(page.getByText('Čekaju prihvaćanje')).toBeVisible();
    // A-204: no second factor yet, so a quiet reminder that blocks nothing.
    const reminder = page.getByTestId('mfa-reminder');
    await expect(reminder).toContainText('Zaštitite račun drugim faktorom');
    await expect(reminder.getByRole('link', { name: /Moj račun/ })).toHaveAttribute(
      'href',
      '/account',
    );
    // A-213: an owner (not a waiter here) has no way to the waiter's board in the header.
    await expect(page.getByRole('link', { name: 'Ploča za konobare' })).toHaveCount(0);
    adminUrl = page.url();
    await expectAccessible(page);
  });

  test('menu: the owner changes a price and "sold out", and nothing else', async () => {
    await nav(page, 'Meni').click();
    await expect(page.getByRole('heading', { name: 'Meni', level: 2 })).toBeVisible();
    await expectAccessible(page);
    await expect(page.getByRole('button', { name: 'Nova kategorija' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Novi proizvod' })).toHaveCount(0);

    const row = page.locator('[data-testid="menu-product"]').first();
    await expect(row.getByRole('button', { name: 'Uredi' })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Sakrij' })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Obriši' })).toHaveCount(0);

    // A price that is not an amount never leaves the browser.
    const price = row.getByTestId('price-input');
    const before = await price.inputValue();
    await price.fill('tri eura');
    await price.press('Enter');
    await expect(price).toHaveAttribute('aria-invalid', 'true');
    await price.fill('9,90');
    await price.press('Enter');
    await expect(notice(page)).toContainText('Cijena');
    await expect(price).toHaveValue('9,90');
    await price.fill(before);
    await price.press('Enter');
    await expect(price).toHaveValue(before);

    await row.getByRole('button', { name: 'Označi rasprodano' }).click();
    await expect(row.getByText('Rasprodano', { exact: true })).toBeVisible();
    await row.getByRole('button', { name: 'Označi dostupno' }).click();
    await expect(row.getByText('Rasprodano', { exact: true })).toHaveCount(0);
  });

  test('tables: the owner sees them and their codes, pauses one; sets nothing up', async () => {
    await nav(page, 'Stolovi i QR').click();
    await expect(page.getByRole('button', { name: 'Novi stol' })).toHaveCount(0);
    await expectAccessible(page);
    const row = page.locator('[data-testid="table-row"]').first();
    await expect(row.getByRole('button', { name: 'Uredi' })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Obriši' })).toHaveCount(0);

    await row.getByRole('button', { name: 'QR kod' }).click();
    await expect(dialog(page).getByRole('img', { name: /^QR kod / })).toBeVisible();
    await expect(dialog(page).getByRole('button', { name: 'Zamijeni QR kod' })).toBeHidden();
    await dialog(page).getByRole('button', { name: 'Zatvori' }).click();

    await row.getByRole('button', { name: 'Pauziraj naručivanje' }).click();
    await expect(row.getByText('Pauzirano', { exact: true })).toBeVisible();
    await row.getByRole('button', { name: 'Omogući naručivanje' }).click();
    await expect(row.getByText('Pauzirano', { exact: true })).toHaveCount(0);
  });

  test('printing the QR codes prints the sheet only, without the frame (A-191 e)', async () => {
    await page.goto(`${adminUrl}/tables/print`);
    await expect(page.locator('.qr-card').first()).toBeVisible();
    await expect(page.getByRole('banner')).toBeVisible();
    await page.emulateMedia({ media: 'print' });
    try {
      await expect(page.getByRole('banner')).toBeHidden();
      await expect(page.getByRole('navigation', { name: 'Administracija lokala' })).toBeHidden();
      await expect(page.locator('.qr-card').first()).toBeVisible();
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }
  });

  test('staff: the owner sees who works here and who is invited; manages nobody', async () => {
    await page.goto(adminUrl);
    await nav(page, 'Zaposlenici').click();
    const waiterRow = page.locator(`[data-testid="member-row"][data-email="${seed.waiter}"]`);
    await expect(waiterRow).toBeVisible();
    await expect(waiterRow.getByRole('button')).toHaveCount(0);
    await expect(waiterRow.getByRole('combobox')).toHaveCount(0);
    await expect(page.getByLabel('E-mail osobe')).toHaveCount(0);
    await expectAccessible(page);
  });

  test('settings: the owner reads them; only the platform changes them', async () => {
    await nav(page, 'Postavke').click();
    await expect(page.locator('.settings-read-only')).toBeVisible();
    await expect(page.getByLabel('Kontakt telefon')).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Spremi', exact: true })).toHaveCount(0);
    await expectAccessible(page);
  });

  test('orders: filters, detail with history, rejecting asks first', async () => {
    const guest = await Guest.seat(7);
    const order = await guest.order();
    try {
      await nav(page, 'Narudžbe').click();
      const row = page.locator(
        `[data-testid="admin-order-row"][data-order-number="${String(order.number)}"]`,
      );
      await expect(row).toContainText('Nova');
      await expect(page.getByText(/nije račun/).first()).toBeVisible();
      await expectAccessible(page);

      await row.getByRole('button', { name: 'Detalji' }).click();
      const detail = page.getByTestId('admin-order-detail');
      await expect(detail).toContainText('gost');
      await expectAccessible(page);
      await dialog(page).getByRole('button', { name: 'Odbij' }).click();
      await expect(dialog(page)).toContainText(`Odbiti narudžbu #${String(order.number)}?`);
      await dialog(page).getByLabel('Narudžba je poslana dvaput, jednu smo otkazali.').check();
      await dialog(page).getByRole('button', { name: 'Da, odbij' }).click();
      await expect(detail).toContainText('Otkazana');
      expect(await guest.status(order.id)).toBe('CANCELLED');
      await dialog(page).getByRole('button', { name: 'Zatvori' }).click();

      await page.getByRole('combobox', { name: 'Status' }).selectOption({ label: 'Otkazana' });
      await page.getByRole('button', { name: 'Prikaži' }).click();
      await expect(row).toContainText('Otkazana');
      await expect(page.getByTestId('admin-order-row').filter({ hasText: 'Nova' })).toHaveCount(0);
    } finally {
      await guest.dispose();
    }
  });

  test('analytics: today in business days, from the worker, informative only', async () => {
    await nav(page, 'Analitika').click();
    await expect(page.getByRole('heading', { name: 'Analitika', level: 2 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Danas' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // Today's orders (the board's, the guests' and the one rejected above), once
    // the worker has aggregated them (every 10 s in this run).
    await expect(async () => {
      await page.getByRole('button', { name: 'Zadnjih 7 dana' }).click();
      await page.getByRole('button', { name: 'Danas' }).click();
      await expect(page.getByTestId('analytics-report')).toBeVisible();
      await expect(page.getByTestId('stat-placed').locator('dd')).not.toHaveText('0');
      await expect(page.getByText('Podaci se upravo ažuriraju')).toHaveCount(0);
    }).toPass({ timeout: 45_000, intervals: [2000] });
    await expect(page.getByText(/nisu računi ni promet za porez/)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Najprodavaniji artikli' })).toBeVisible();
    await expect(page.getByText(/^Najprometniji sati: /)).toBeVisible();
    await expectAccessible(page);

    // A period the API would refuse is not sent.
    await page.getByLabel('Od (poslovni dan)').fill('2026-01-01');
    await page.getByLabel('Do (poslovni dan)').fill('2026-06-30');
    await page.getByRole('button', { name: 'Prikaži' }).click();
    await expect(alert(page)).toHaveText(
      'Razdoblje mora biti najviše 92 dana, a početak ne smije biti nakon kraja.',
    );
  });

  test('audit log: who changed what, with before and after', async () => {
    await nav(page, 'Zapisnik promjena').click();
    await page.getByRole('combobox', { name: 'Vrsta promjene' }).selectOption({ label: 'Stolovi' });
    await page.getByRole('button', { name: 'Prikaži' }).click();
    await expect(
      page.locator('[data-testid="audit-row"]:not([data-action^="table."])'),
    ).toHaveCount(0);
    await expectAccessible(page);
    // The owner's pause above, with what it was before.
    const paused = page
      .locator('[data-testid="audit-row"][data-action="table.ordering_changed"]')
      .first();
    await expect(paused).toBeVisible();
    // A-223: a sentence, and "before → after" in words, never the field's name.
    await expect(paused).toContainText(/naručivanje/i);
    await paused.getByTestId('audit-open').click();
    const detail = page.getByTestId('audit-detail');
    await expect(detail).toContainText('Prije');
    await expect(detail).toContainText('Naručivanje');
    await expect(detail).not.toContainText('orderingEnabled');
    await expectAccessible(page);
    await dialog(page).getByRole('button', { name: 'Zatvori' }).click();
  });

  test('ordering: stopping it for the whole venue asks first, guests and the board are told', async ({
    request,
  }) => {
    const { token } = await tableWithCode(await demoVenueId(), 'ADM-P');
    const scan = () =>
      request.post(`${API}/guest/sessions`, {
        headers: { Origin: WEB_ORIGIN },
        data: { token },
      });
    try {
      await page.goto(adminUrl);
      const panel = page.getByTestId('ordering-switch');
      await expect(panel).toHaveAttribute('data-enabled', 'true');
      await page.getByRole('button', { name: 'Zaustavi naručivanje preko QR koda' }).click();
      await expect(dialog(page)).toContainText('Zaustaviti naručivanje za cijeli lokal?');
      await expectAccessible(page);
      await dialog(page).getByRole('button', { name: 'Da, zaustavi' }).click();
      await expect(panel).toHaveAttribute('data-enabled', 'false');
      await expect(panel).toContainText('zaustavljeno za cijeli lokal');
      const refused = await scan();
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
        'ORDERING_PAUSED',
      );

      await page.getByRole('button', { name: 'Ponovno uključi naručivanje' }).click();
      await dialog(page).getByRole('button', { name: 'Da, uključi' }).click();
      await expect(panel).toHaveAttribute('data-enabled', 'true');
      expect([200, 201]).toContain((await scan()).status());
    } finally {
      // Never leave the shared demo venue paused for the specs that follow.
      await sql(`UPDATE venues SET ordering_enabled = true WHERE ordering_enabled = false`);
    }
  });

  test('every administration page ran under the strict policy without a violation', () => {
    expect(violations).toEqual([]);
  });

  test('a waiter is not let into the administration', async ({ browser }) => {
    const waiterContext = await browser.newContext();
    const waiter = await waiterContext.newPage();
    try {
      await signIn(waiter, seed.waiter);
      await expect(waiter).toHaveURL(SIGNED_IN);
      await expect(waiter.getByRole('link', { name: 'Administracija' })).toHaveCount(0);
      await waiter.goto(adminUrl);
      await expect(waiter.getByText('Za administraciju ovog lokala nemate ovlasti.')).toBeVisible();
    } finally {
      await waiterContext.close();
    }
  });
});

/**
 * The platform sets the venue up (A-213): menu with images, tables and their
 * QR codes, settings. In its workspace, which shows the venue's own pages.
 */
test.describe.serial('the platform sets the venue up', () => {
  let context: BrowserContext;
  let page: Page;
  let workspace = '';

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    page = await context.newPage();
    const admin = await extraUser('platform', `adm${String(Date.now())}`);
    await signIn(page, admin.email);
    await enrolMfa(page);
    workspace = `/platform/venues/${await demoVenueId()}`;
  });
  test.afterAll(async () => {
    await context.close();
  });

  test('menu: categories and products with server-side prices, images and confirmations', async () => {
    await page.goto(`${workspace}/menu`);
    await expect(page.getByRole('heading', { name: 'Meni', level: 2 })).toBeVisible();
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Nova kategorija' }).click();
    await dialog(page).getByLabel('Naziv (hrvatski)').fill('E2E Kolači');
    await dialog(page).getByRole('button', { name: 'Spremi' }).click();
    const category = page.getByTestId('menu-category').filter({
      has: page.getByRole('heading', { name: 'E2E Kolači' }),
    });
    await expect(category).toBeVisible();

    // A price that is not an amount never leaves the browser.
    await category.getByRole('button', { name: 'Novi proizvod' }).click();
    await dialog(page).getByLabel('Naziv (hrvatski)').fill('Kremšnita');
    await dialog(page)
      .getByLabel(/^Cijena/)
      .fill('tri eura');
    await dialog(page).getByRole('button', { name: 'Spremi' }).click();
    await expect(dialog(page).getByText('Upišite iznos, npr. 3,50.')).toBeVisible();

    await dialog(page)
      .getByLabel(/^Cijena/)
      .fill('3,20');
    await dialog(page).getByLabel('Učitaj sliku').setInputFiles({
      name: 'kremsnita.png',
      mimeType: 'image/png',
      buffer: PNG,
    });
    await expect(dialog(page).locator('img.thumb')).toBeVisible();
    await expectAccessible(page);
    await dialog(page).getByRole('button', { name: 'Spremi' }).click();
    await expect(dialog(page)).toBeHidden();

    const row = page.locator('[data-testid="menu-product"][data-name="Kremšnita"]');
    // The price is edited right in the list (A-188): it is the field's value.
    await expect(row.getByTestId('price-input')).toHaveValue('3,20');
    await expect(row.locator('img.thumb')).toBeVisible();

    await row.getByRole('button', { name: 'Uredi' }).click();
    await expect(dialog(page).getByLabel(/^Cijena/)).toHaveValue('3,20');
    await dialog(page)
      .getByLabel(/^Cijena/)
      .fill('3,50');
    await dialog(page).getByRole('button', { name: 'Spremi' }).click();
    await expect(row.getByTestId('price-input')).toHaveValue('3,50');

    // Hiding asks first.
    await row.getByRole('button', { name: 'Sakrij' }).click();
    await expect(dialog(page)).toContainText('Sakriti proizvod „Kremšnita” iz menija?');
    await dialog(page).getByRole('button', { name: 'Sakrij' }).click();
    await expect(row.getByText('Skriveno', { exact: true })).toBeVisible();

    // What guests see is the server's menu: the hidden product is not on it.
    const guest = await Guest.seat(7);
    try {
      const menu = await (await guest.api.get(`${API}/guest/menu`)).text();
      expect(menu).not.toContain('Kremšnita');
    } finally {
      await guest.dispose();
    }
  });

  test('tables: create, issue and replace the QR code', async () => {
    await page.goto(`${workspace}/tables`);
    await page.getByRole('button', { name: 'Novi stol' }).click();
    await dialog(page).getByLabel('Broj stola').fill('E2E-1');
    await dialog(page).getByRole('button', { name: 'Spremi' }).click();
    await expect(notice(page)).toContainText('Novi QR kod je izdan');
    const row = page.locator('[data-testid="table-row"][data-number="E2E-1"]');
    await expect(row).toBeVisible();
    // Pausing is the venue's own (owner, waiter): not the platform's (A-212 B).
    await expect(row.getByRole('button', { name: 'Pauziraj naručivanje' })).toHaveCount(0);
    await expectAccessible(page);

    const activeCode = async () => {
      await row.getByRole('button', { name: 'QR kod' }).click();
      await expect(dialog(page).getByRole('img', { name: 'QR kod E2E-1' })).toBeVisible();
      return (
        (await dialog(page)
          .getByText(/^Aktivan \(…/)
          .textContent()) ?? ''
      );
    };
    const before = await activeCode();
    await expect(notice(page)).toHaveCount(0);
    await dialog(page).getByRole('button', { name: 'Zamijeni QR kod' }).click();
    await expect(dialog(page)).toContainText('Zamijeniti QR kod stola E2E-1?');
    await expectAccessible(page);
    await dialog(page).getByRole('button', { name: 'Zamijeni QR kod' }).click();
    await expect(dialog(page)).toBeHidden();
    await expect(notice(page)).toContainText('Novi QR kod je izdan');
    // Another code is now the active one.
    expect(await activeCode()).not.toBe(before);
    await dialog(page).getByRole('button', { name: 'Zatvori' }).click();
  });

  test('settings: saves only changes, a concurrent change is explained', async () => {
    await page.goto(`${workspace}/settings`);
    await expectAccessible(page);
    await page.getByLabel('Kontakt telefon').fill('+385 1 234 5678');
    await page.getByRole('button', { name: 'Spremi', exact: true }).click();
    await expect(notice(page)).toHaveText('Spremljeno.');

    // Someone else changes the venue meanwhile.
    await sql(
      `UPDATE venues SET contact_phone = '+385 1 000 0000', version = version + 1
        WHERE name = 'Kafić Demo'`,
    );
    await page.getByLabel('Grad').fill('Split');
    await page.getByRole('button', { name: 'Spremi', exact: true }).click();
    await expect(alert(page)).toContainText('Netko je u međuvremenu promijenio ove podatke');
    await expect(page.getByLabel('Kontakt telefon')).toHaveValue('+385 1 000 0000');
  });
});

test('platform administrator opens a venue and invites its owner from the console', async ({
  page,
}) => {
  await signIn(page, seed.platformAdmin);
  await enrolMfa(page);
  // A-212: a platform administrator's home is the console, never an empty /venues.
  await expect(page).toHaveURL(/\/platform$/);
  await expect(page.getByRole('heading', { name: 'Konzola platforme', level: 1 })).toBeVisible();
  await expectAccessible(page);
  // The wizard (A-190): its own spec walks through it; here the checks of step 1.
  await page.getByRole('link', { name: 'Dodaj kafić' }).click();
  await page.getByLabel('Naziv lokala').fill('E2E Bar');
  await page.getByLabel('OIB (nije obavezno)').fill('12345678901');
  await page.getByRole('button', { name: 'Dalje' }).click();
  await expect(page.getByText('OIB nije ispravan (kontrolna znamenka).')).toBeVisible();
  await page.getByLabel('OIB (nije obavezno)').fill('');
  await page.getByRole('button', { name: 'Dalje' }).click();
  await page.getByLabel('E-mail vlasnika').fill('vlasnik@e2e-bar.test');
  await page.getByRole('button', { name: 'Dodaj kafić i prikaži link' }).click();
  await expect(page.getByRole('dialog', { name: 'Link za vlasnik@e2e-bar.test' })).toBeVisible();
  await page.getByRole('button', { name: 'Gotovo' }).click();
  await page.goto('/platform');
  await expect(page.getByTestId('platform-venue').filter({ hasText: 'E2E Bar' })).toBeVisible();
});

test('forgotten password: the same answer for anyone, and a bad link changes nothing', async ({
  page,
}) => {
  await page.goto('/login');
  await page.getByRole('link', { name: 'Zaboravili ste lozinku?' }).click();
  await expect(page).toHaveURL(/\/forgot-password$/);
  await expectAccessible(page);
  await page.getByLabel('E-mail').fill('nitko@nigdje.test');
  await page.getByRole('button', { name: 'Pošalji poveznicu' }).click();
  await expect(notice(page)).toHaveText(
    'Ako račun postoji, poveznica je poslana. Provjerite e-mail.',
  );

  await page.goto(`/reset-password#token=${randomToken()}`);
  await expect(page).toHaveURL(/\/reset-password$/);
  await expectAccessible(page);
  // A weak password is refused before the link is used.
  await page.getByLabel('Nova lozinka').fill('kratka');
  await page.getByLabel('Ponovite novu lozinku').fill('kratka');
  await page.getByRole('button', { name: 'Postavi lozinku' }).click();
  await expect(page.getByText('Prekratko.')).toBeVisible();
  await page.getByLabel('Nova lozinka').fill('sasvim-nova-lozinka');
  await page.getByLabel('Ponovite novu lozinku').fill('sasvim-nova-lozinka');
  await page.getByRole('button', { name: 'Postavi lozinku' }).click();
  await expect(alert(page)).toHaveText('Poveznica nije valjana ili je istekla.');

  await page.goto('/reset-password');
  await expect(alert(page)).toHaveText('Poveznica nije potpuna. Otvorite je ponovno iz e-maila.');
});
