import { mkdirSync, readFileSync } from 'node:fs';
import { type Page, expect, test } from '@playwright/test';
import { strFromU8, unzipSync } from 'fflate';
import { API, WEB_ORIGIN } from './env.ts';
import { enrolMfa, expectAccessible, extraUser, query, signIn, sql, watchCsp } from './support.ts';

/**
 * A-221: the platform downloads a café's QR codes for a print shop; a test
 * address is said before the download and in the ZIP.
 * Screenshots go to docs/design/screens/a221/ (kept out of commits).
 */
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL('../../../docs/design/screens/a221/', import.meta.url);
mkdirSync(FOLDER, { recursive: true });
const shot = (name: string) =>
  new URL(`${name}.png`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const stamp = String(Date.now()).slice(-6);
const VENUE = `Kafić Šalica ${stamp}`;
const FILE = `kafic-salica-${stamp}`;

let venueId = '';
let admin: Page;

test.beforeAll(async ({ browser }) => {
  venueId =
    (
      await query<{ id: string }>(
        `INSERT INTO venues (id, name, legal_name, city) VALUES (tf_uuidv7(), $1, 'Obrt Šalica', 'Split') RETURNING id`,
        [VENUE],
      )
    )[0]?.id ?? '';
  const platform = (await extraUser('platform', `a221${stamp}`)).email;
  admin = await (
    await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true })
  ).newPage();
  await signIn(admin, platform);
  await enrolMfa(admin);
  await expect(admin).toHaveURL(/\/platform$/);
  for (const number of ['1', '2', '3', '7', '12', 'Terasa dolje 12']) {
    const made = await admin.request.post(`${API}/venues/${venueId}/tables`, {
      headers: { Origin: WEB_ORIGIN },
      data: { number },
    });
    expect(made.status(), await made.text()).toBe(201);
  }
  // In use, but without a code.
  await sql(`INSERT INTO tables (id, venue_id, number) VALUES (tf_uuidv7(), $1, '50')`, [venueId]);
});

test.afterAll(async () => {
  await admin.context().close();
});

async function downloadZip(): Promise<{ name: string; files: Record<string, Uint8Array> }> {
  const waiting = admin.waitForEvent('download');
  await admin.getByRole('button', { name: 'Preuzmi QR kodove za tiskaru' }).click();
  const download = await waiting;
  return {
    name: download.suggestedFilename(),
    files: unzipSync(readFileSync(await download.path())),
  };
}

test('1. the ZIP for the print shop, with a warning that this is a test address', async () => {
  const violations = await watchCsp(admin);
  await admin.goto(`/platform/venues/${venueId}/materials`);
  const card = admin.getByTestId('qr-export');
  await expect(card).toContainText('Ovi kodovi vode na testnu adresu i neće raditi u kafiću.');
  await expect(card).toContainText(WEB_ORIGIN);
  await expect(card).toContainText('Izostavljeni, jer nemaju aktivan QR kod: 50.');
  await expect(card).toContainText('6 stolova');
  await expectAccessible(admin);
  await admin.screenshot({ path: shot('1-materials'), fullPage: true });

  const { name, files } = await downloadZip();
  expect(name).toBe(`${FILE}-qr-kodovi.zip`);
  const labels = ['01', '02', '03', '07', '12', 'terasa-dolje-12'];
  expect(Object.keys(files).sort()).toEqual(
    [
      ...labels.flatMap((label) => [
        `${FILE}-stol-${label}.svg`,
        `${FILE}-stol-${label}.png`,
        `naljepnice/${FILE}-stol-${label}.svg`,
      ]),
      'popis-stolova.csv',
      'UPUTE-ZA-TISKARU.txt',
    ].sort(),
  );
  const text = (file: string) => strFromU8(files[file] ?? new Uint8Array());
  expect(text('UPUTE-ZA-TISKARU.txt')).toContain(
    'Ovi kodovi vode na testnu adresu i neće raditi u kafiću.',
  );
  expect(text('popis-stolova.csv')).toContain('50;;;izostavljen');

  const page = await admin.context().newPage();
  const stickers = ['07', 'terasa-dolje-12'].map((label) =>
    text(`naljepnice/${FILE}-stol-${label}.svg`),
  );
  await page.setContent(`<body style="display:flex;gap:24px;padding:24px">${stickers.join('')}`);
  await page.screenshot({ path: shot('2-stickers') });
  await page.close();
  expect(violations).toEqual([]);
});

test('2. only the chosen tables', async () => {
  await admin.getByLabel('Samo neki stolovi').check();
  const button = admin.getByRole('button', { name: 'Preuzmi QR kodove za tiskaru' });
  await expect(button).toBeDisabled();
  await admin.getByRole('group', { name: 'Stolovi za tiskaru' }).getByLabel('7').check();
  await expect(admin.getByTestId('qr-export')).toContainText('1 stol');
  await admin.screenshot({ path: shot('3-chosen-tables'), fullPage: true });
  const { files } = await downloadZip();
  expect(Object.keys(files).filter((name) => name.endsWith('.png'))).toEqual([
    `${FILE}-stol-07.png`,
  ]);
});

test('3. a stand shows its table’s number large, and everything fits on the card', async () => {
  await admin.goto(`/platform/venues/${venueId}/materials/stands`);
  await expect(admin.getByTestId('stand')).toHaveCount(6);
  for (const stand of await admin.getByTestId('stand').all()) {
    expect(await stand.evaluate((card) => card.scrollHeight - card.clientHeight)).toBe(0);
  }
  const size = await admin
    .locator('[data-testid="stand"][data-number="12"] .stand__table strong')
    .evaluate((number) => Number(getComputedStyle(number).fontSize.replace('px', '')));
  // 14 mm at 96 px an inch.
  expect(size).toBeGreaterThan(50);
  await admin
    .getByTestId('stand-sheet')
    .first()
    .screenshot({ path: shot('4-stands') });
  await admin
    .getByTestId('stand-sheet')
    .last()
    .screenshot({ path: shot('5-stands-long-name') });
});
