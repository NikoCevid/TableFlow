import { type BrowserContext, type Page, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  Guest,
  alert,
  demoVenueId,
  enrolMfa,
  expectAccessible,
  randomToken,
  seed,
  sha256Hex,
  signIn,
  sql,
  tableWithCode,
  watchCsp,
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
 * The manager administers the demo venue: one signed-in page through the
 * whole story (a TOTP code can be used only once, so no second sign-in).
 */
test.describe.serial('venue administration (manager)', () => {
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

  test('the manager reaches the administration with a password alone (A-192)', async () => {
    await signIn(page, seed.manager);
    await expect(page).toHaveURL(/\/venues$/);
    await page.getByRole('link', { name: 'Administracija' }).click();
    await expect(page).toHaveURL(/\/venues\/[0-9a-f-]{36}\/admin$/);
    await expect(page.getByRole('heading', { name: 'Pregled' })).toBeVisible();
    await expect(page.getByText('Čekaju prihvaćanje')).toBeVisible();
    // A-204: no second factor yet, so a quiet reminder that blocks nothing.
    const reminder = page.getByTestId('mfa-reminder');
    await expect(reminder).toContainText('Zaštitite račun drugim faktorom');
    await expect(reminder.getByRole('link', { name: /Moj račun/ })).toHaveAttribute(
      'href',
      '/account',
    );
    adminUrl = page.url();
    await expectAccessible(page);
  });

  test('menu: categories and products with server-side prices, images and confirmations', async () => {
    await nav(page, 'Meni').click();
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

    await row.getByRole('button', { name: 'Označi rasprodano' }).click();
    await expect(row.getByText('Rasprodano', { exact: true })).toBeVisible();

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

  test('tables: create, issue and replace the QR code, pause ordering', async () => {
    await nav(page, 'Stolovi i QR').click();
    await page.getByRole('button', { name: 'Novi stol' }).click();
    await dialog(page).getByLabel('Broj stola').fill('E2E-1');
    await dialog(page).getByRole('button', { name: 'Spremi' }).click();
    await expect(notice(page)).toContainText('Novi QR kod je izdan');
    const row = page.locator('[data-testid="table-row"][data-number="E2E-1"]');
    await expect(row).toBeVisible();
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

    await row.getByRole('button', { name: 'Pauziraj naručivanje' }).click();
    await expect(row.getByText('Pauzirano', { exact: true })).toBeVisible();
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

  test('staff: invite (only roles the manager may give), accept, change password, disable', async ({
    browser,
  }) => {
    await nav(page, 'Zaposlenici').click();
    const ownerRow = page.locator(`[data-testid="member-row"][data-email="${seed.owner}"]`);
    await expect(ownerRow).toBeVisible();
    // A manager cannot touch an owner.
    await expect(ownerRow.getByRole('button')).toHaveCount(0);
    await expect(ownerRow.getByRole('combobox')).toHaveCount(0);

    const roles = page.getByRole('combobox', { name: 'Uloga', exact: true });
    await expect(roles.locator('option')).toHaveText(['Konobar', 'Kuhinja / šank']);
    const email = 'novi.konobar@kafic-demo.test';
    await page.getByLabel('E-mail osobe').fill(email);
    await page.getByRole('button', { name: 'Pozovi' }).click();
    await expect(notice(page)).toHaveText(`Pozivnica je poslana na ${email}.`);
    await expect(page.getByRole('rowheader', { name: email })).toBeVisible();
    await expectAccessible(page);

    // The e-mail is not reachable here: give the pending invitation a token we know.
    const token = randomToken();
    await sql(
      `UPDATE venue_invitations SET token_hash = $1
        WHERE email = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [sha256Hex(token), email],
    );

    const invitedContext = await browser.newContext();
    const invited = await invitedContext.newPage();
    try {
      await invited.goto(`/invitation#token=${token}`);
      // The token is taken out of the address bar at once.
      await expect(invited).toHaveURL(/\/invitation$/);
      await expectAccessible(invited);
      await invited.getByLabel('Vaše ime').fill('Novi Konobar');
      await invited.getByLabel('Nova lozinka').fill('konobar-lozinka-1');
      await invited.getByLabel('Ponovite novu lozinku').fill('konobar-lozinka-2');
      await invited.getByRole('button', { name: 'Prihvati pozivnicu' }).click();
      await expect(invited.getByText('Lozinke se ne podudaraju.')).toBeVisible();
      await invited.getByLabel('Ponovite novu lozinku').fill('konobar-lozinka-1');
      await invited.getByRole('button', { name: 'Prihvati pozivnicu' }).click();
      await expect(invited).toHaveURL(/\/venues$/);
      await expect(invited.getByText('Kafić Demo')).toBeVisible();

      await invited.getByRole('link', { name: 'Moj račun' }).click();
      await expect(invited.getByLabel('Trenutna lozinka')).toBeVisible();
      await expectAccessible(invited);
      await invited.getByLabel('Trenutna lozinka').fill('konobar-lozinka-1');
      await invited.getByLabel('Nova lozinka').fill('konobar-lozinka-3');
      await invited.getByLabel('Ponovite novu lozinku').fill('konobar-lozinka-3');
      await invited.getByRole('button', { name: 'Promjena lozinke' }).click();
      await expect(invited.locator('.tf-alert[role="status"]')).toHaveText(
        'Lozinka je promijenjena. Ostali uređaji su odjavljeni.',
      );
    } finally {
      await invitedContext.close();
    }

    await page.reload();
    const member = page.locator(`[data-testid="member-row"][data-email="${email}"]`);
    await expect(member).toContainText('Novi Konobar');
    await member.getByRole('button', { name: 'Onemogući' }).click();
    await expect(dialog(page)).toContainText('Onemogućiti Novi Konobar?');
    await dialog(page).getByRole('button', { name: 'Onemogući' }).click();
    await expect(member.getByText('Onemogućen', { exact: true })).toBeVisible();

    // A second invitation, revoked after confirming.
    await page.getByLabel('E-mail osobe').fill('kuhinja@kafic-demo.test');
    await page
      .getByRole('combobox', { name: 'Uloga', exact: true })
      .selectOption({ label: 'Kuhinja / šank' });
    await page.getByRole('button', { name: 'Pozovi' }).click();
    await expect(page.getByRole('rowheader', { name: 'kuhinja@kafic-demo.test' })).toBeVisible();
    await page.getByRole('button', { name: 'Opozovi' }).click();
    await expect(dialog(page)).toContainText('Opozvati pozivnicu za kuhinja@kafic-demo.test?');
    await dialog(page).getByRole('button', { name: 'Opozovi' }).click();
    await expect(page.getByText('Nema pozivnica na čekanju.')).toBeVisible();
  });

  test('settings: saves only changes, legal data is the owner’s, a concurrent change is explained', async () => {
    await nav(page, 'Postavke').click();
    await expect(page.getByLabel('OIB')).toHaveAttribute('readonly', '');
    await expect(page.getByText('Pravne podatke može mijenjati samo vlasnik.')).toBeVisible();
    // A-205: the type and features are the platform's; the venue's own staff never see them.
    await expect(page.getByTestId('venue-type')).toHaveCount(0);
    await expectAccessible(page);

    await page.getByLabel('Kontakt telefon').fill('+385 1 234 5678');
    await page.getByRole('button', { name: 'Spremi' }).click();
    await expect(notice(page)).toHaveText('Spremljeno.');

    // Someone else changes the venue meanwhile.
    await sql(
      `UPDATE venues SET contact_phone = '+385 1 000 0000', version = version + 1
        WHERE name = 'Kafić Demo'`,
    );
    await page.getByLabel('Grad').fill('Split');
    await page.getByRole('button', { name: 'Spremi' }).click();
    await expect(alert(page)).toContainText('Netko je u međuvremenu promijenio ove podatke');
    await expect(page.getByLabel('Kontakt telefon')).toHaveValue('+385 1 000 0000');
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
    const created = page.locator('[data-testid="audit-row"][data-action="table.created"]');
    await expect(created.first()).toBeVisible();
    await expect(
      page.locator('[data-testid="audit-row"]:not([data-action^="table."])'),
    ).toHaveCount(0);
    await expectAccessible(page);
    const updated = page.locator('[data-testid="audit-row"][data-action="table.updated"]').first();
    await expect(updated).toContainText('Stolovi: izmijenjeno');
    await updated.getByRole('button', { name: 'Detalji' }).click();
    const detail = page.getByTestId('audit-detail');
    await expect(detail).toContainText('Prije');
    await expect(detail).toContainText('orderingEnabled');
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
      await expect(waiter).toHaveURL(/\/venues$/);
      await expect(waiter.getByRole('link', { name: 'Administracija' })).toHaveCount(0);
      await waiter.goto(adminUrl);
      await expect(waiter.getByText('Za administraciju ovog lokala nemate ovlasti.')).toBeVisible();
    } finally {
      await waiterContext.close();
    }
  });
});

test('platform administrator opens a venue and invites its owner from the console', async ({
  page,
}) => {
  await signIn(page, seed.platformAdmin);
  await enrolMfa(page);
  await expect(page).toHaveURL(/\/venues$/);
  await page.getByRole('link', { name: 'Platforma' }).click();
  await expect(page.getByRole('heading', { name: 'Konzola platforme', level: 1 })).toBeVisible();
  await expectAccessible(page);
  // The wizard (A-190): its own spec walks through it; here the checks of step 1.
  await page.getByRole('link', { name: 'Dodaj lokal' }).click();
  await page.getByRole('button', { name: 'Dalje' }).click(); // the type: a café
  await page.getByLabel('Naziv lokala').fill('E2E Bar');
  await page.getByLabel('OIB (nije obavezno)').fill('12345678901');
  await page.getByRole('button', { name: 'Dalje' }).click();
  await expect(page.getByText('OIB nije ispravan (kontrolna znamenka).')).toBeVisible();
  await page.getByLabel('OIB (nije obavezno)').fill('');
  await page.getByRole('button', { name: 'Dalje' }).click();
  await page.getByLabel('E-mail vlasnika').fill('vlasnik@e2e-bar.test');
  await page.getByRole('button', { name: 'Dodaj lokal i prikaži link' }).click();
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
