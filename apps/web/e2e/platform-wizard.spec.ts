import { mkdirSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import {
  demoVenueId,
  enrolMfa,
  expectAccessible,
  extraUser,
  query,
  signIn,
  sql,
} from './support.ts';

/**
 * A-190: "Dodaj lokal" (renamed by A-205), the wizard: the venue's type (A-205), its data, its
 * first owner (a link once), its menu copied from another venue, done; and a
 * wizard stopped half way, finished from the workspace. Sending a step twice
 * makes nothing twice. A restaurant through the wizard, and its type and
 * features in the workspace's settings.
 */
test.describe.configure({ mode: 'serial' });

const SCREENS = new URL('../../../docs/design/screens/', import.meta.url);
mkdirSync(SCREENS, { recursive: true });
const shot = (name: string) => new URL(name, SCREENS).pathname.replace(/^\/([A-Za-z]:)/, '$1');

const stamp = String(Date.now()).slice(-6);
const name = `Bistro Riva ${stamp}`;

async function platformAdmin(page: Page, label: string): Promise<void> {
  const admin = await extraUser('platform', `${label}${String(Date.now())}`);
  await signIn(page, admin.email);
  await enrolMfa(page);
}

const countRows = async (sql: string, params: unknown[]) =>
  Number((await query<{ n: string }>(sql, params))[0]?.n);

test('the wizard: venue, owner with a link once, menu copied from Kafić Demo, done', async ({
  page,
}) => {
  const demo = await demoVenueId();
  const demoProducts = await countRows(
    'SELECT count(*) AS n FROM products WHERE venue_id = $1 AND deleted_at IS NULL',
    [demo],
  );
  await platformAdmin(page, 'wiz');
  await page.goto('/platform');
  await page.getByRole('link', { name: 'Dodaj lokal' }).click();
  await expect(page.getByRole('heading', { name: 'Dodaj lokal', level: 1 })).toBeVisible();

  // 0. The type (A-205): a café unless chosen otherwise.
  const steps = page.getByRole('list', { name: 'Koraci' });
  await expect(steps.locator('[aria-current="step"]')).toContainText('Tip lokala');
  await expect(page.getByRole('radio', { name: /Kafić\/bar/ })).toBeChecked();
  await expect(page.getByTestId('wizard-type')).toContainText('Bez dodatnih značajki');
  await expectAccessible(page);
  await page.screenshot({ path: shot('26-wizard-type.png') });
  await page.getByRole('button', { name: 'Dalje' }).click();

  // 1. The venue.
  await expect(steps.locator('[aria-current="step"]')).toContainText('Podaci lokala');
  await page.getByLabel('Naziv lokala').fill(name);
  await page.getByLabel('Grad (nije obavezno)').fill('Split');
  await page.getByLabel('Adresa (nije obavezno)').fill('Obala 1');
  await page.getByLabel('Pravni naziv (nije obavezno)').fill('Bistro Riva d.o.o.');
  await expectAccessible(page);
  await page.screenshot({ path: shot('17-wizard-venue.png') });
  await page.getByRole('button', { name: 'Dalje' }).click();

  // 2. The first owner: the venue is made here, with the owner's link once.
  await expect(steps.locator('[aria-current="step"]')).toContainText('Prvi vlasnik');
  const owner = `vlasnica.${stamp}@bistro-riva.test`;
  await page.getByLabel('E-mail vlasnika').fill(owner);
  await page.getByRole('button', { name: 'Dodaj lokal i prikaži link' }).click();
  const panel = page.getByRole('dialog', { name: `Link za ${owner}` });
  await expect(panel.getByRole('img', { name: `QR kod s linkom za ${owner}` })).toBeVisible();
  await panel.getByRole('button', { name: 'Gotovo' }).click();
  // Sent again (as after a lost answer): still one venue, one pending invitation.
  await page.getByRole('button', { name: 'Novi link za vlasnika' }).click();
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: 'Gotovo' }).click();
  const [venue] = await query<{ id: string; venue_type: string }>(
    'SELECT id, venue_type FROM venues WHERE name = $1',
    [name],
  );
  const venueId = venue?.id ?? '';
  // A café: exactly the venue before A-205, no feature.
  expect(venue?.venue_type).toBe('CAFE_BAR');
  expect(
    await countRows('SELECT count(*) AS n FROM venue_features WHERE venue_id = $1', [venueId]),
  ).toBe(0);
  expect(await countRows('SELECT count(*) AS n FROM venues WHERE name = $1', [name])).toBe(1);
  expect(
    await countRows(
      `SELECT count(*) AS n FROM venue_invitations
        WHERE venue_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [venueId],
    ),
  ).toBe(1);
  await page.getByRole('button', { name: 'Dalje' }).click();

  // 3. The menu, copied from Kafić Demo with prices and images. Espresso is sold
  // out there today: the copy starts with it on offer all the same.
  await sql(
    `UPDATE products SET available = false WHERE venue_id = $1 AND name_i18n->>'hr' = 'Espresso'`,
    [demo],
  );
  await expect(steps.locator('[aria-current="step"]')).toContainText('Meni');
  await page.getByLabel('Kopiraj iz drugog lokala').check();
  await page.getByLabel('Iz lokala').selectOption({ label: 'Kafić Demo · Zagreb' });
  await expect(page.getByLabel('S cijenama')).toBeChecked();
  await expect(page.getByLabel('Sa slikama')).toBeChecked();
  await expectAccessible(page);
  await page.screenshot({ path: shot('18-wizard-menu-copy.png') });
  await page.getByRole('button', { name: 'Dalje' }).click();

  // 4. Done.
  await expect(page.getByTestId('wizard-done')).toBeVisible();
  await sql(
    `UPDATE products SET available = true WHERE venue_id = $1 AND name_i18n->>'hr' = 'Espresso'`,
    [demo],
  );
  expect(
    await countRows(
      `SELECT count(*) AS n FROM products p JOIN venues v ON v.id = p.venue_id
        WHERE v.name = $1 AND p.available = false`,
      [name],
    ),
  ).toBe(0);
  const done = page.getByTestId('wizard-done');
  await expect(done).toContainText(`${name} je dodan`);
  await expect(done).toContainText(`Pozivnica za vlasnika (${owner})`);
  await expect(done).toContainText('Meni je kopiran');
  await expectAccessible(page);
  await page.screenshot({ path: shot('19-wizard-done.png') });
  expect(
    await countRows(
      'SELECT count(*) AS n FROM products WHERE venue_id = $1 AND deleted_at IS NULL',
      [venueId],
    ),
  ).toBe(demoProducts);
  // The source is untouched.
  expect(
    await countRows(
      'SELECT count(*) AS n FROM products WHERE venue_id = $1 AND deleted_at IS NULL',
      [demo],
    ),
  ).toBe(demoProducts);

  // Into the new venue's workspace: its own copied menu.
  await done.getByRole('link', { name: 'Otvori radni prostor' }).click();
  await expect(page.getByTestId('workspace-banner')).toContainText(name);
  await page
    .getByRole('navigation', { name: 'Radni prostor' })
    .getByRole('link', { name: 'Meni i cijene' })
    .click();
  await expect(page.getByTestId('menu-product').first()).toBeVisible();
  await expect(page.getByTestId('menu-product')).toHaveCount(demoProducts);
  await expectAccessible(page);
  await page.screenshot({ path: shot('20-copied-menu.png') });
});

test('stopped half way: the venue is on the list, and its workspace finishes the menu', async ({
  page,
}) => {
  const halfName = `Pola puta ${stamp}`;
  await platformAdmin(page, 'half');
  await page.goto('/platform/new');
  await page.getByRole('button', { name: 'Dalje' }).click();
  await page.getByLabel('Naziv lokala').fill(halfName);
  await page.getByRole('button', { name: 'Dalje' }).click();
  await page.getByLabel('E-mail vlasnika').fill(`pola.${stamp}@pola.test`);
  await page.getByRole('button', { name: 'Dodaj lokal i prikaži link' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Gotovo' }).click();

  // Gone: back to the list. The venue is there, once.
  await page.goto('/platform');
  await page.getByLabel('Traži po nazivu').fill(halfName);
  await page.getByRole('button', { name: 'Traži' }).click();
  await expect(page.getByTestId('platform-venue')).toHaveCount(1);
  await page.getByRole('link', { name: `Otvori: ${halfName}` }).click();

  // The overview says what is left; the menu tab copies it.
  await expect(page.getByTestId('next-steps')).toContainText('Napraviti ili kopirati meni');
  await page
    .getByTestId('next-steps')
    .getByRole('link', { name: 'Napraviti ili kopirati meni' })
    .click();
  await page.getByLabel('Iz lokala').selectOption({ label: 'Kafić Demo · Zagreb' });
  await page.getByLabel('S cijenama').uncheck();
  await page.getByRole('button', { name: 'Kopiraj meni' }).click();
  await expect(page.getByText('Meni je kopiran.', { exact: false })).toBeVisible();
  await expect(page.getByTestId('menu-product').first()).toBeVisible();
  // Without prices: 0 and hidden, until priced.
  await expect(page.getByTestId('menu-product').first().getByTestId('price-input')).toHaveValue(
    '0,00',
  );
  await expect(page.getByTestId('menu-product').first()).toContainText('Skriveno');
  await expectAccessible(page);
});

test("a platform administrator's own address as the first owner: refused at the field, nothing made (A-195)", async ({
  page,
}) => {
  const admin = await extraUser('platform', `wizself${String(Date.now())}`);
  await signIn(page, admin.email);
  await enrolMfa(page);
  const venueName = `Vlastiti ${stamp}`;
  await page.goto('/platform/new');
  await page.getByRole('button', { name: 'Dalje' }).click();
  await page.getByLabel('Naziv lokala').fill(venueName);
  await page.getByRole('button', { name: 'Dalje' }).click();
  const owner = page.getByLabel('E-mail vlasnika');
  await owner.fill(admin.email);
  await page.getByRole('button', { name: 'Dodaj lokal i prikaži link' }).click();
  const message = 'To je e-mail administratora platforme. Vlasnik lokala treba vlastiti račun.';
  await expect(owner).toHaveAccessibleDescription(message);
  await expect(owner).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await countRows('SELECT count(*) AS n FROM venues WHERE name = $1', [venueName])).toBe(0);
  await expectAccessible(page);
});

test('a restaurant through the wizard; its type and features in the workspace (A-205)', async ({
  page,
}) => {
  const restaurant = `Konoba ${stamp}`;
  await platformAdmin(page, 'resto');
  await page.goto('/platform/new');
  await page.getByRole('radio', { name: /Restoran/ }).check();
  await expect(page.getByTestId('wizard-type')).toContainText('Tok s kuhinjom');
  await expect(page.getByTestId('wizard-type').getByText('Uskoro').first()).toBeVisible();
  await page.getByRole('button', { name: 'Dalje' }).click();
  await page.getByLabel('Naziv lokala').fill(restaurant);
  await page.getByRole('button', { name: 'Dalje' }).click();
  await page.getByLabel('E-mail vlasnika').fill(`konoba.${stamp}@konoba.test`);
  await page.getByRole('button', { name: 'Dodaj lokal i prikaži link' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Gotovo' }).click();

  const [row] = await query<{ id: string; venue_type: string; ttl: number }>(
    'SELECT id, venue_type, guest_session_ttl_minutes AS ttl FROM venues WHERE name = $1',
    [restaurant],
  );
  const venueId = row?.id ?? '';
  expect(row).toMatchObject({ venue_type: 'RESTAURANT', ttl: 240 });
  expect(
    await countRows('SELECT count(*) AS n FROM venue_features WHERE venue_id = $1', [venueId]),
  ).toBe(4);

  // The workspace's settings: the type and its four features, each "Uskoro".
  await page.goto(`/platform/venues/${venueId}/settings`);
  const section = page.getByTestId('venue-type');
  await expect(page.getByTestId('venue-type-current')).toHaveText('Sada: Restoran');
  await expect(section.getByRole('switch')).toHaveCount(4);
  await expect(section.locator('.tf-badge', { hasText: 'Uskoro' })).toHaveCount(4);
  for (const name of ['Tok s kuhinjom', 'Stanice', 'Alergeni', 'Dostupnost po vremenu']) {
    await expect(section.getByRole('switch', { name })).toHaveAttribute('aria-checked', 'true');
  }
  await expectAccessible(page);
  await section.screenshot({ path: shot('27-workspace-venue-type.png') });

  // Off, audited as PLATFORM; the kitchen flow is needed by stations, so that one is refused.
  await section.getByRole('switch', { name: 'Alergeni' }).click();
  await expect(section.getByText('Spremljeno.')).toBeVisible();
  await expect(section.getByRole('switch', { name: 'Alergeni' })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  expect(
    await countRows(
      `SELECT count(*) AS n FROM audit_logs
        WHERE venue_id = $1 AND action = 'venue.feature_disabled' AND actor_type = 'PLATFORM'`,
      [venueId],
    ),
  ).toBe(1);
  await section.getByRole('switch', { name: 'Tok s kuhinjom' }).click();
  await expect(section.locator('.tf-alert[role="alert"]')).toHaveText(
    'Najprije isključite: Stanice.',
  );
  await expect(section.getByRole('switch', { name: 'Tok s kuhinjom' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
});
