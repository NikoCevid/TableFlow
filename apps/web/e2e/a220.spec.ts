import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { enrolMfa, expectAccessible, extraUser, query, signIn } from './support.ts';

/**
 * A-220: a catalogue product with a picture is saved without "Pravo korištenja
 * slike"; the field is nowhere, on a 320 px phone and on a desktop.
 * Screenshots go to docs/design/screens/a220/ (kept out of commits).
 */
const FOLDER = new URL('../../../docs/design/screens/a220/', import.meta.url);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const PICTURE = fileURLToPath(new URL('./fixtures/wide.png', import.meta.url));

test('a catalogue product with a picture, without the field for the right to it', async ({
  browser,
}) => {
  const stamp = String(Date.now()).slice(-6);
  await query(
    `INSERT INTO catalog_categories (id, name_i18n, name_norm)
     VALUES (tf_uuidv7(), jsonb_build_object('hr', $1::text), '')`,
    [`Sokovi ${stamp}`],
  );
  const { email } = await extraUser('platform', `a220${stamp}`);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await signIn(page, email);
    await enrolMfa(page);
    await expect(page).toHaveURL(/\/platform$/);
    const answers: string[] = [];
    page.on('response', (response) => {
      if (!response.url().includes('/platform/catalog')) return;
      if (!(response.headers()['content-type'] ?? '').includes('json')) return;
      void response.text().then((text) => answers.push(text));
    });

    for (const [size, width, height] of [
      ['320', 320, 568],
      ['desktop', 1280, 800],
    ] as const) {
      const name = `Hidra ${size} ${stamp}`;
      await page.setViewportSize({ width, height });
      await page.goto('/platform/catalog');
      await page.getByRole('button', { name: 'Novi proizvod' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Kategorija').selectOption({ label: `Sokovi ${stamp}` });
      await dialog.getByLabel('Naziv (hrvatski)').fill(name);
      await expect(dialog.getByText(/prav[oa]/i)).toHaveCount(0);
      await page.screenshot({ path: shot(`form-${size}`) });
      await dialog.getByLabel('Odaberi sliku').scrollIntoViewIfNeeded();
      await page.screenshot({ path: shot(`form-picture-${size}`) });
      await expectAccessible(page);
      await dialog.getByLabel('Odaberi sliku').setInputFiles(PICTURE);
      await expect(dialog.locator('img.thumb')).toBeVisible();
      await dialog.getByRole('button', { name: 'Spremi' }).click();
      await expect(dialog).toBeHidden();
      const row = page.getByTestId('catalog-item').filter({ hasText: name });
      await expect(row).toBeVisible();
      const stored = await query<{ status: string; rights_note: string | null }>(
        `SELECT p.status::text, p.rights_note FROM catalog_images AS p
           JOIN catalog_items AS i ON i.image_id = p.id WHERE i.name_i18n->>'hr' = $1`,
        [name],
      );
      expect(stored).toEqual([{ status: 'READY', rights_note: null }]);
    }
    expect(answers.length).toBeGreaterThan(4);
    expect(answers.join('\n')).not.toMatch(/rights/i);
  } finally {
    await context.close();
  }
});
