import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Page, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  RIGHTS,
  Guest,
  enrolMfa,
  expectAccessible,
  extraUser,
  signIn,
  tableWithCode,
} from './support.ts';

/**
 * A-194: the platform's product catalogue. Hidra is entered once (with a
 * picture and the right to use it), added to two venues from their
 * workspaces, priced differently in each; a guest sees it only once it has a
 * price and is shown.
 */
test.describe.configure({ mode: 'serial' });

const SCREENS = new URL('../../../docs/design/screens/', import.meta.url);
mkdirSync(SCREENS, { recursive: true });
const shot = (name: string) => new URL(name, SCREENS).pathname.replace(/^\/([A-Za-z]:)/, '$1');
/** A small real PNG of the repository, as a "photograph". */
const PICTURE = fileURLToPath(
  new URL('../../../docs/design/screens/16-setup-password-page.png', import.meta.url),
);

const stamp = String(Date.now()).slice(-6);
const SOKOVI = `Sokovi ${stamp}`;
const HIDRA = `Hidra 0,5 l ${stamp}`;

/** A venue of this spec, opened through the platform's API (A-190). */
async function openVenue(page: Page, name: string): Promise<string> {
  const response = await page.request.post(`${API}/platform/venues`, {
    headers: { Origin: WEB_ORIGIN },
    data: { name, ownerEmail: `vlasnik-${name.replace(/\W+/g, '-')}@katalog.test`.toLowerCase() },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

/** What a guest at the table sees of Hidra: its price, or nothing. */
async function guestSeesHidra(guest: Guest): Promise<number | null> {
  const menu = (await (await guest.api.get(`${API}/guest/menu`)).json()) as {
    categories: { products: { name: { hr: string }; priceGross: number }[] }[];
  };
  const product = menu.categories
    .flatMap((category) => category.products)
    .find((entry) => entry.name.hr === HIDRA);
  return product?.priceGross ?? null;
}

test('the catalogue: Hidra entered once, added to two venues, priced differently; a guest sees it only once priced', async ({
  page,
  browser,
}) => {
  const admin = await extraUser('platform', `cat${String(Date.now())}`);
  await signIn(page, admin.email);
  await enrolMfa(page);
  const venues = [
    { name: `Kafić Katalog A ${stamp}`, price: '2,50', cents: 250 },
    { name: `Kafić Katalog B ${stamp}`, price: '3,10', cents: 310 },
  ];
  const ids: string[] = [];
  for (const venue of venues) ids.push(await openVenue(page, venue.name));

  // The catalogue, from the console.
  await page.goto('/platform');
  await page
    .getByRole('navigation', { name: 'Platforma' })
    .getByRole('link', { name: 'Katalog' })
    .click();
  await expect(page.getByRole('heading', { name: 'Katalog proizvoda', level: 1 })).toBeVisible();

  await page.getByRole('button', { name: 'Nova kategorija' }).click();
  const categoryDialog = page.getByRole('dialog', { name: 'Nova kategorija' });
  await categoryDialog.getByLabel('Naziv (hrvatski)').fill(SOKOVI);
  await categoryDialog.getByRole('button', { name: 'Spremi' }).click();
  await expect(page.getByTestId('catalog-category').filter({ hasText: SOKOVI })).toBeVisible();

  await page.getByRole('button', { name: 'Novi proizvod' }).click();
  const itemDialog = page.getByRole('dialog', { name: 'Novi proizvod' });
  await itemDialog.getByLabel('Kategorija').selectOption({ label: SOKOVI });
  await itemDialog.getByLabel('Naziv (hrvatski)').fill(HIDRA);
  await itemDialog.getByLabel('Naziv (engleski)').fill(`Hidra still water 0.5 l ${stamp}`);
  await itemDialog.getByLabel('Opis (hrvatski)').fill('Negazirana prirodna voda.');
  // No picture without the right to use it.
  await itemDialog.getByLabel('Odaberi sliku').setInputFiles(PICTURE);
  await expect(itemDialog.getByText('Upišite pravo korištenja prije odabira slike.')).toBeVisible();
  await itemDialog.getByLabel('Pravo korištenja slike').fill('Vlastita fotografija');
  await itemDialog.getByLabel(RIGHTS).check();
  await itemDialog.getByLabel('Odaberi sliku').setInputFiles(PICTURE);
  await expect(itemDialog.locator('img.thumb')).toBeVisible();
  await itemDialog.getByRole('button', { name: 'Spremi' }).click();
  const row = page.getByTestId('catalog-item').filter({ hasText: HIDRA });
  await expect(row).toBeVisible();
  await expect(row).toContainText('HR EN');
  // Found without diacritics or case.
  await page.getByLabel('Pretraži katalog').fill('hidra');
  await expect(row).toBeVisible();
  await expectAccessible(page);
  await page.screenshot({ path: shot('21-catalog.png') });

  for (const [index, venue] of venues.entries()) {
    const venueId = ids[index] ?? '';
    const { token } = await tableWithCode(venueId, `K${stamp}`);
    const guest = await Guest.seatAt(token);

    await page.goto(`/platform/venues/${venueId}/menu`);
    await page.getByRole('button', { name: 'Dodaj iz kataloga' }).click();
    const dialog = page.getByRole('dialog', { name: 'Dodaj iz kataloga' });
    await dialog.getByLabel('Pretraži katalog').fill('hidra');
    const choice = dialog.getByTestId('catalog-import-item').filter({ hasText: HIDRA });
    await expect(choice).toContainText(`→ ${SOKOVI} (nova kategorija)`);
    await choice.getByRole('checkbox').first().check();
    await expect(dialog.getByText('Odabrano: 1')).toBeVisible();
    await expect(
      dialog.getByText('Cijena 0,00 €, skriveno dok ne postavite cijenu.'),
    ).toBeVisible();
    if (index === 0) {
      await expectAccessible(page);
      await page.screenshot({ path: shot('22-catalog-import.png') });
    }
    await dialog.getByRole('button', { name: 'Dodaj', exact: true }).click();
    await expect(page.getByText('Dodano: 1 · preskočeno: 0 · nove kategorije: 1')).toBeVisible();

    // In the menu: hidden, without a price; the guest does not see it.
    const product = page.locator(`[data-testid="menu-product"][data-name="${HIDRA}"]`);
    await expect(product).toContainText('Bez cijene');
    await expect(product).toContainText('Skriveno');
    expect(await guestSeesHidra(guest)).toBeNull();

    if (index === 0) {
      // "Pregled" of the workspace counts it and leads to it (A-194 e).
      await page.goto(`/platform/venues/${venueId}`);
      await expect(page.getByText('1 proizvod bez cijene')).toBeVisible();
      await page.getByRole('link', { name: 'Postavi cijene' }).click();
      await expect(page).toHaveURL(/\/menu\?filter=unpriced$/);
      await expect(page.getByText('Prikazani su samo proizvodi bez cijene.')).toBeVisible();
      await expect(page.getByTestId('menu-product')).toHaveCount(1);

      // So does the owner's, who sees no catalogue.
      const owner = await extraUser('owner', `cat${String(Date.now())}`, venueId);
      const ownerContext = await browser.newContext({ baseURL: WEB_ORIGIN });
      const ownerPage = await ownerContext.newPage();
      await signIn(ownerPage, owner.email);
      await expect(ownerPage).not.toHaveURL(/\/login/);
      await ownerPage.goto(`/venues/${venueId}/admin`);
      await expect(ownerPage.getByText('Proizvoda bez cijene')).toBeVisible();
      await ownerPage.getByRole('link', { name: 'Postavi cijene' }).click();
      await expect(ownerPage).toHaveURL(/\/admin\/menu\?filter=unpriced$/);
      await expect(ownerPage.getByTestId('menu-product')).toHaveCount(1);
      await expect(ownerPage.getByRole('button', { name: 'Dodaj iz kataloga' })).toHaveCount(0);
      await expectAccessible(ownerPage);
      await ownerContext.close();
      await page.goto(`/platform/venues/${venueId}/menu`);
    }

    // A price alone does not show it; shown, the guest sees it at this venue's price.
    const price = product.getByLabel(`Cijena: ${HIDRA}`);
    await price.fill(venue.price);
    await price.press('Enter');
    await expect(product).not.toContainText('Bez cijene');
    expect(await guestSeesHidra(guest)).toBeNull();
    await product.getByRole('button', { name: 'Prikaži' }).click();
    await expect(product).not.toContainText('Skriveno');
    await expect.poll(() => guestSeesHidra(guest)).toBe(venue.cents);
    await guest.dispose();
  }

  // The second import of the same product is offered again only on purpose.
  await page.getByRole('button', { name: 'Dodaj iz kataloga' }).click();
  const again = page
    .getByRole('dialog', { name: 'Dodaj iz kataloga' })
    .getByTestId('catalog-import-item')
    .filter({ hasText: HIDRA });
  await expect(again).toContainText('Već u meniju');
  await expect(again.getByRole('checkbox').first()).toBeDisabled();
});
