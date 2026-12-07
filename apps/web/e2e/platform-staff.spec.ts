import { mkdirSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import { WEB_ORIGIN } from './env.ts';
import { demoVenueId, enrolMfa, expectAccessible, extraUser, query, signIn } from './support.ts';

/**
 * A-189: the platform adds a waiter with a single-use link shown once (QR and
 * text), the waiter sets their own password on their device, and "Nova
 * prijava" gives them a new link and signs them out everywhere. The platform
 * never sees nor sets a password.
 */
test.describe.configure({ mode: 'serial' });

const SCREENS = new URL('../../../docs/design/screens/', import.meta.url);
mkdirSync(SCREENS, { recursive: true });
const shot = (name: string) => new URL(name, SCREENS).pathname.replace(/^\/([A-Za-z]:)/, '$1');

const email = `konobar.${String(Date.now())}@kafic-demo.test`;
let venueId = '';
let inviteUrl = '';

async function openStaff(page: Page): Promise<void> {
  const admin = await extraUser('platform', `st${String(Date.now())}`);
  await signIn(page, admin.email);
  await enrolMfa(page);
  await page.goto(`/platform/venues/${venueId}/staff`);
  await expect(page.getByTestId('workspace-banner')).toContainText('Kafić Demo');
  await expect(page.getByRole('heading', { name: 'Zaposlenici' })).toBeVisible();
}

test('the platform adds a waiter: a link and a QR code, shown once; the person waits to accept', async ({
  page,
}) => {
  venueId = await demoVenueId();
  await openStaff(page);
  await page.getByLabel('E-mail osobe').fill(email);
  // A-213 B16: roles are ticked; "Konobar" is ticked to begin with.
  await expect(page.getByTestId('invite-roles').getByLabel('Konobar')).toBeChecked();
  await page.getByRole('button', { name: 'Dodaj i prikaži link' }).click();

  const panel = page.getByRole('dialog', { name: `Link za ${email}` });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('img', { name: `QR kod s linkom za ${email}` })).toBeVisible();
  inviteUrl = await panel.getByTestId('setup-link-url').inputValue();
  expect(inviteUrl).toMatch(new RegExp(`^${WEB_ORIGIN}/invitation#token=[A-Za-z0-9_-]{43}$`));
  await expect(panel).toContainText('prikazuju se samo sada');
  await expect(panel).toContainText('Nije poslan e-mailom');
  // A-213 (14): the demo never mails, and the page says so.
  await expect(panel).toContainText('U demo okruženju e-mailovi se nikad ne šalju');
  await expectAccessible(page);
  await page.screenshot({ path: shot('15-platform-setup-link.png') });

  // Closed, it is gone: nothing on the page carries the token any more.
  await panel.getByRole('button', { name: 'Gotovo' }).click();
  await expect(panel).toBeHidden();
  const token = inviteUrl.split('#token=')[1] ?? '';
  expect(await page.content()).not.toContain(token);

  // Not a member yet: waiting to accept.
  const row = page.getByRole('row').filter({ hasText: email });
  await expect(row).toContainText('Čeka prihvat');
  expect(
    await query('SELECT 1 FROM users WHERE email = $1', [email]).then((rows) => rows.length),
  ).toBe(0);
  await expectAccessible(page);
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('14-platform-staff.png') });
});

test('the waiter opens the link on their own device and sets a password', async ({ browser }) => {
  const device = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await device.newPage();
  try {
    await page.goto(inviteUrl);
    await expect(page.getByRole('heading', { name: 'Pozivnica' })).toBeVisible();
    // What it is for, before anything is typed.
    await expect(page.getByTestId('invitation-summary')).toContainText(
      'Pozvani ste u Kafić Demo kao Konobar · vrijedi do',
    );
    // The token left the address bar at once.
    await expect.poll(() => page.url()).not.toContain('#token=');
    await page.getByLabel('Vaše ime').fill('Konobar Ivo');
    await page.getByLabel('Nova lozinka').fill('ivina-sigurna-lozinka');
    await page.getByLabel('Ponovite novu lozinku').fill('ivina-sigurna-lozinka');
    await expectAccessible(page);
    await page.screenshot({ path: shot('16-setup-password-page.png') });
    await page.getByRole('button', { name: 'Prihvati pozivnicu' }).click();
    await expect(page.getByRole('heading', { name: 'Odaberite lokal' })).toBeVisible();
    await expect(page.getByText('Kafić Demo')).toBeVisible();
    const [member] = await query<{ roles: string }>(
      `SELECT m.roles::text AS roles FROM venue_members m JOIN users u ON u.id = m.user_id
        WHERE u.email = $1 AND m.venue_id = $2`,
      [email, venueId],
    );
    expect(member?.roles).toBe('{WAITER}');
  } finally {
    await device.close();
  }
});

test('"Nova prijava": a new link, the waiter is signed out everywhere and sets a new password', async ({
  page,
  browser,
}) => {
  // The waiter is signed in on a tablet.
  const tablet = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const waiter = await tablet.newPage();
  try {
    await waiter.goto('/login');
    await waiter.getByLabel('E-mail').fill(email);
    await waiter.getByLabel('Lozinka').fill('ivina-sigurna-lozinka');
    await waiter.getByRole('button', { name: 'Prijava' }).click();
    await expect(waiter.getByRole('heading', { name: 'Odaberite lokal' })).toBeVisible();

    await openStaff(page);
    const row = page.getByTestId('member-row').filter({ hasText: email });
    await row.getByRole('button', { name: 'Nova prijava' }).click();
    const confirm = page.getByRole('dialog', { name: 'Nova prijava za Konobar Ivo?' });
    await expect(confirm).toContainText('odjavljuje sa svih uređaja');
    await confirm.getByRole('button', { name: 'Nova prijava' }).click();
    const panel = page.getByRole('dialog', { name: 'Nova prijava: Konobar Ivo' });
    await expect(panel).toBeVisible();
    const url = await panel.getByTestId('setup-link-url').inputValue();
    expect(url).toMatch(new RegExp(`^${WEB_ORIGIN}/reset-password#token=[A-Za-z0-9_-]{43}$`));
    await panel.getByRole('button', { name: 'Gotovo' }).click();

    // Signed out on the tablet.
    await waiter.reload();
    await expect(waiter).toHaveURL(/\/login/);

    await waiter.goto(url);
    await waiter.getByLabel('Nova lozinka').fill('ivina-nova-lozinka-2');
    await waiter.getByLabel('Ponovite novu lozinku').fill('ivina-nova-lozinka-2');
    await waiter.getByRole('button', { name: 'Postavi lozinku' }).click();
    await expect(waiter.getByText('Lozinka je postavljena.', { exact: false })).toBeVisible();
    await waiter.goto('/login');
    await waiter.getByLabel('E-mail').fill(email);
    await waiter.getByLabel('Lozinka').fill('ivina-nova-lozinka-2');
    await waiter.getByRole('button', { name: 'Prijava' }).click();
    await expect(waiter.getByRole('heading', { name: 'Odaberite lokal' })).toBeVisible();
  } finally {
    await tablet.close();
  }
});
