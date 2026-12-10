import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Browser, type Page, devices, expect, test } from '@playwright/test';
import { WEB_ORIGIN } from './env.ts';
import {
  RIGHTS,
  Guest,
  card,
  demoVenueId,
  enrolMfa,
  expectAccessible,
  extraUser,
  openBoardAsWaiter,
  query,
  seed,
  signIn,
  staffApi,
} from './support.ts';

/**
 * A-212, part A, after the manual test on a tablet: the platform's home is its
 * list of venues; "Dodaj još jedan" and "Dodaj više" for tables; product
 * pictures shown whole (upright bottles, wide pictures, none); a short chime
 * for a new order, unlike the alarm. Screenshots go to
 * docs/design/screens/a212/<A212_SHOTS or "run">/ (kept out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL(
  `../../../docs/design/screens/a212/${process.env.A212_SHOTS ?? 'run'}/`,
  import.meta.url,
);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

const stamp = String(Date.now()).slice(-6);
const dialog = (page: Page) => page.getByRole('dialog');

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
    // Lazy pictures: every one on the page loaded before the picture is taken.
    await Promise.all(
      [...document.images]
        .filter((image) => !image.complete)
        .map(
          (image) =>
            new Promise((resolve) => {
              image.addEventListener('load', resolve);
            }),
        ),
    );
  });
}

test('1. a platform administrator starts on the list of every venue, never on an empty /venues', async ({
  page,
}) => {
  const admin = await extraUser('platform', `a212${stamp}`);
  await signIn(page, admin.email);
  await enrolMfa(page);
  await expect(page).toHaveURL(/\/platform$/);
  await expect(page.getByRole('heading', { name: 'Konzola platforme', level: 1 })).toBeVisible();
  await expect(page.getByTestId('platform-venue').first()).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: 'Platforma' }).getByRole('link', { name: 'Kafići' }),
  ).toHaveAttribute('href', '/platform');
  await settle(page);
  await page.screenshot({ path: shot('1-platform-home') });

  // An old bookmark or link to /venues lands on the list too.
  await page.goto('/venues');
  await expect(page).toHaveURL(/\/platform$/);
  await page.goto('/account');
  await expect(
    page.getByRole('navigation', { name: 'Platforma' }).getByRole('link', { name: 'Kafići' }),
  ).toHaveAttribute('href', '/platform');

  // 2. "Pošalji novi link": a pending invitation gets a new link of 7 days; the old one stops.
  const venueId = await demoVenueId();
  await page.goto(`/platform/venues/${venueId}/staff`);
  const email = `novi-link-${stamp}@kafic-demo.test`;
  await page.getByLabel('E-mail osobe').fill(email);
  await page.getByRole('button', { name: 'Dodaj i prikaži link' }).click();
  const linkDialog = page.getByTestId('setup-link');
  const first = await linkDialog.getByTestId('setup-link-url').inputValue();
  await page.getByRole('button', { name: 'Gotovo' }).click();
  const invitation = page.getByRole('row').filter({ hasText: email });
  await invitation.getByRole('button', { name: 'Pošalji novi link' }).click();
  await expect(dialog(page)).toContainText('Dosadašnji link odmah prestaje vrijediti.');
  await dialog(page).getByRole('button', { name: 'Pošalji novi link' }).click();
  const second = await linkDialog.getByTestId('setup-link-url').inputValue();
  expect(second).toMatch(/\/invitation#token=/);
  expect(second).not.toBe(first);
  await expect(linkDialog).toContainText('Vrijedi do');
  await settle(page);
  await page.screenshot({ path: shot('2-reissue-link') });
  await page.getByRole('button', { name: 'Gotovo' }).click();
  const [row] = await query<{ revoked: boolean; n: string }>(
    `SELECT bool_or(revoked_at IS NOT NULL) AS revoked, count(*)::text AS n
       FROM venue_invitations WHERE venue_id = $1 AND email = $2`,
    [venueId, email],
  );
  expect(row).toEqual({ revoked: true, n: '2' });
});

test('3. tables: "Dodaj više" makes a range, "Dodaj još jedan" copies the last table', async ({
  page,
}) => {
  const venueId = await demoVenueId();
  // A-213: tables are the platform's to make.
  const platform = await extraUser('platform', `tab${stamp}`);
  await signIn(page, platform.email);
  await enrolMfa(page);
  await expect(page).toHaveURL(/\/platform$/);
  await page.goto(`/platform/venues/${venueId}/tables`);
  await expect(page.getByRole('heading', { name: 'Stolovi i QR kodovi' })).toBeVisible();

  const prefix = `Z${stamp.slice(-2)}-`;
  await page.getByRole('button', { name: 'Dodaj više' }).click();
  await dialog(page).getByLabel('Od broja').fill(`${prefix}1`);
  await dialog(page).getByLabel('Do broja').fill(`${prefix}3`);
  await dialog(page).getByLabel('Broj mjesta (nije obavezno)').fill('4');
  await dialog(page).getByLabel('Prostor (npr. terasa, nije obavezno)').fill('Terasa');
  await expectAccessible(page);
  await page.screenshot({ path: shot('3a-tables-add-many') });
  await dialog(page).getByRole('button', { name: 'Dodaj više' }).click();
  await expect(dialog(page)).toBeHidden();
  await expect(page.getByText(`Dodano stolova: 3 (${prefix}1 – ${prefix}3)`)).toBeVisible();

  await page.getByRole('button', { name: 'Dodaj još jedan' }).click();
  await expect(page.getByText(`Dodan je stol ${prefix}4 s QR kodom.`)).toBeVisible();
  const row = page.locator(`[data-testid="table-row"][data-number="${prefix}4"]`);
  await expect(row).toContainText('Terasa');
  await settle(page);
  await page.screenshot({ path: shot('3b-tables-add-another'), fullPage: true });

  // The same range again: only what is missing is made, the rest is named.
  await page.getByRole('button', { name: 'Dodaj više' }).click();
  await dialog(page).getByLabel('Od broja').fill(`${prefix}1`);
  await dialog(page).getByLabel('Do broja').fill(`${prefix}5`);
  await dialog(page).getByRole('button', { name: 'Dodaj više' }).click();
  await expect(page.getByText(`Dodan je stol ${prefix}5 s QR kodom.`)).toContainText(
    `Preskočeni postojeći brojevi: ${prefix}1, ${prefix}2, ${prefix}3, ${prefix}4.`,
  );
  const made = await query<{ number: string; capacity: number | null; area: string | null }>(
    `SELECT t.number, t.capacity, t.area FROM tables t
      JOIN qr_codes q ON q.table_id = t.id AND q.status = 'ACTIVE'
     WHERE t.venue_id = $1 AND t.number LIKE $2 AND t.deleted_at IS NULL ORDER BY t.number`,
    [venueId, `${prefix}%`],
  );
  expect(made).toEqual([
    { number: `${prefix}1`, capacity: 4, area: 'Terasa' },
    { number: `${prefix}2`, capacity: 4, area: 'Terasa' },
    { number: `${prefix}3`, capacity: 4, area: 'Terasa' },
    { number: `${prefix}4`, capacity: 4, area: 'Terasa' },
    // The form starts with the last table's capacity and area.
    { number: `${prefix}5`, capacity: 4, area: 'Terasa' },
  ]);
});

const PICTURES = [
  { name: `Vino boca ${stamp}`, file: 'bottle-tall.png', price: '4,50' },
  { name: `Kava široka ${stamp}`, file: 'wide.png', price: '1,80' },
  { name: `Bez slike ${stamp}`, file: null, price: '2,00' },
] as const;

async function phone(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    ...devices['iPhone 13'],
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    baseURL: WEB_ORIGIN,
    locale: 'hr-HR',
    timezoneId: 'Europe/Zagreb',
  });
  return context.newPage();
}

test('7. product pictures: upright, wide and none, in the admin, the guest menu, the sheet and the catalogue', async ({
  page,
  browser,
}) => {
  const venueId = await demoVenueId();
  // A-213: the menu is the platform's to make.
  const setup = await extraUser('platform', `imgs${stamp}`);
  await signIn(page, setup.email);
  await enrolMfa(page);
  await expect(page).toHaveURL(/\/platform$/);
  await page.goto(`/platform/venues/${venueId}/menu`);
  const categoryName = `Slike ${stamp}`;
  await page.getByRole('button', { name: 'Nova kategorija' }).click();
  await dialog(page).getByLabel('Naziv (hrvatski)').fill(categoryName);
  await dialog(page).getByRole('button', { name: 'Spremi' }).click();
  const category = page.getByTestId('menu-category').filter({
    has: page.getByRole('heading', { name: categoryName }),
  });
  await expect(category).toBeVisible();
  for (const product of PICTURES) {
    await category.getByRole('button', { name: 'Novi proizvod' }).click();
    await dialog(page).getByLabel('Naziv (hrvatski)').fill(product.name);
    await dialog(page)
      .getByLabel(/^Cijena/)
      .fill(product.price);
    if (product.file !== null) {
      await dialog(page).getByLabel(RIGHTS).check();
      await dialog(page).getByLabel('Učitaj sliku').setInputFiles(fixture(product.file));
      await expect(dialog(page).locator('img.thumb')).toBeVisible();
    }
    await dialog(page).getByRole('button', { name: 'Spremi' }).click();
    await expect(dialog(page)).toBeHidden();
  }
  await settle(page);
  await category.screenshot({ path: shot('7a-admin-menu') });

  // The guest, on a phone: the list, then the sheet of each picture.
  const guest = await phone(browser);
  await guest.goto(`/t/${seed.tokens[6]?.token ?? ''}`);
  await expect(guest).toHaveURL(/\/menu$/);
  const first = guest.getByTestId('product').filter({ hasText: PICTURES[0].name });
  await first.scrollIntoViewIfNeeded();
  await guest.evaluate(() => {
    window.scrollBy(0, -120);
  });
  await settle(guest);
  await guest.screenshot({ path: shot('7b-guest-menu') });
  for (const [index, product] of PICTURES.slice(0, 2).entries()) {
    await guest.getByRole('button', { name: product.name, exact: true }).click();
    const sheet = guest.getByRole('dialog', { name: product.name });
    await expect(sheet).toBeVisible();
    await settle(guest);
    await guest.screenshot({ path: shot(`7${index === 0 ? 'c' : 'd'}-guest-sheet`) });
    await sheet.getByRole('button', { name: /^Dodaj ·/ }).click();
    await expect(sheet).toBeHidden();
  }
  await guest.goto('/cart');
  await settle(guest);
  await guest.screenshot({ path: shot('7e-guest-cart') });
  await guest.context().close();

  // The platform's catalogue.
  const admin = await extraUser('platform', `img${stamp}`);
  const platform = await browser.newPage({ baseURL: WEB_ORIGIN, locale: 'hr-HR' });
  await signIn(platform, admin.email);
  await enrolMfa(platform);
  await platform.goto('/platform/catalog');
  const catalogCategory = `Pića ${stamp}`;
  await platform.getByRole('button', { name: 'Nova kategorija' }).click();
  const categoryDialog = platform.getByRole('dialog', { name: 'Nova kategorija' });
  await categoryDialog.getByLabel('Naziv (hrvatski)').fill(catalogCategory);
  await categoryDialog.getByRole('button', { name: 'Spremi' }).click();
  for (const product of PICTURES) {
    await platform.getByRole('button', { name: 'Novi proizvod' }).click();
    const itemDialog = platform.getByRole('dialog', { name: 'Novi proizvod' });
    await itemDialog.getByLabel('Kategorija').selectOption({ label: catalogCategory });
    await itemDialog.getByLabel('Naziv (hrvatski)').fill(product.name);
    if (product.file !== null) {
      await itemDialog.getByLabel('Pravo korištenja slike').fill('Vlastita fotografija');
      await itemDialog.getByLabel(RIGHTS).check();
      await itemDialog.getByLabel('Odaberi sliku').setInputFiles(fixture(product.file));
      await expect(itemDialog.locator('img.thumb')).toBeVisible();
    }
    await itemDialog.getByRole('button', { name: 'Spremi' }).click();
    await expect(itemDialog).toBeHidden();
  }
  const catalog = platform.getByTestId('catalog-category').filter({ hasText: catalogCategory });
  await platform.getByLabel('Pretraži katalog').fill(stamp);
  await settle(platform);
  await catalog.screenshot({ path: shot('7f-catalog') });
  await platform.close();
});

test('8. a new order chimes at once (not the alarm), only while the sound is on', async ({
  page,
}) => {
  const venueId = await demoVenueId();
  // Orders other specs left waiting are accepted: only ours is new, and no alarm sounds.
  const waiter = await staffApi(seed.waiter);
  for (const open of await query<{ id: string }>(
    `SELECT id FROM orders WHERE venue_id = $1 AND status = 'PENDING'`,
    [venueId],
  )) {
    await waiter.settle(venueId, open.id);
  }
  // Every note the page plays, as "waveform:frequency".
  await page.addInitScript(() => {
    const played: string[] = [];
    (window as unknown as { played: string[] }).played = played;
    const prototype = AudioContext.prototype;
    const create = Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, 'createOscillator')
      ?.value as (this: BaseAudioContext) => OscillatorNode;
    prototype.createOscillator = function (this: AudioContext) {
      const oscillator = create.call(this);
      const start = oscillator.start.bind(oscillator);
      oscillator.start = (when?: number) => {
        played.push(`${oscillator.type}:${String(oscillator.frequency.value)}`);
        start(when);
      };
      return oscillator;
    };
  });
  const played = () => page.evaluate(() => (window as unknown as { played: string[] }).played);

  await openBoardAsWaiter(page);
  // Sound off: a new order is shown, and nothing is heard.
  const guest = await Guest.seat(1);
  try {
    const quiet = await guest.order();
    await expect(card(page, quiet.number)).toBeVisible();
    expect(await played()).toEqual([]);
    await waiter.settle(venueId, quiet.id);

    await page.getByTestId('sound-off').click();
    await expect(page.getByTestId('sound-off')).toBeHidden();
    const loud = await guest.order();
    await expect(card(page, loud.number)).toBeVisible();
    await expect.poll(played).toEqual(['triangle:1047', 'triangle:1319', 'triangle:1568']);
    await settle(page);
    await page.screenshot({ path: shot('8-board-new-order-chime') });
    await waiter.settle(venueId, loud.id);
  } finally {
    await guest.dispose();
    await waiter.api.dispose();
  }
});
