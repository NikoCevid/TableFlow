import { mkdirSync } from 'node:fs';
import { type BrowserContext, type Page, expect, test } from '@playwright/test';
import { GUIDE_SHOT, GUIDES, type GuideName } from '../src/lib/platform/guides.ts';
import { Guest, extraUser, extraWaiter, query, signIn, sql, tableWithCode } from './support.ts';

/**
 * The pictures of the printed guides (A-218), taken from the real app with an
 * invented café: not a test, skipped unless GUIDE_SHOTS is set. They are part
 * of the web app (public/guides/*.jpg); take them again when a screen changes:
 *
 *   GUIDE_SHOTS=1 pnpm exec playwright test --project=shots --no-deps guide-shots
 */
test.skip(process.env.GUIDE_SHOTS === undefined, 'GUIDE_SHOTS is not set');
test.describe.configure({ mode: 'serial' });

const FOLDER = new URL('../public/guides/', import.meta.url);
const stamp = String(Date.now()).slice(-6);
const SCREEN = { viewport: { ...GUIDE_SHOT }, hasTouch: true, locale: 'hr-HR' };

let venueId = '';
let waiter = '';
let owner = '';
let token = '';

const insert = async (text: string, params: unknown[]): Promise<string> =>
  (await query<{ id: string }>(`${text} RETURNING id`, params))[0]?.id ?? '';

/** Past what is the same on every page, to what the step is about. */
const scroll = (page: Page, top: number) =>
  page.evaluate((y) => {
    (document.querySelector('[data-guest-scroller]') ?? window).scrollTo({
      top: y,
      behavior: 'instant',
    });
  }, top);

async function take(page: Page, guide: GuideName, step: number): Promise<void> {
  const shot = GUIDES[guide].steps[step - 1]?.shot;
  if (shot === undefined) throw new Error(`${guide} has no step ${String(step)}`);
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  mkdirSync(FOLDER, { recursive: true });
  await page.screenshot({
    path: new URL(`${shot}.jpg`, FOLDER).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    type: 'jpeg',
    quality: 82,
    animations: 'disabled',
  });
}

/** The address bar's e-mail is nobody's: the form is filled with an invented one. */
async function takeLogin(context: BrowserContext, guide: GuideName, email: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto('/login');
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Lozinka').fill('primjer-lozinke');
  await take(page, guide, 1);
  return page;
}

test.beforeAll(async () => {
  venueId = await insert(`INSERT INTO venues (id, name) VALUES (tf_uuidv7(), $1)`, [
    'Kavana Primjer',
  ]);
  const menu: [string, [string, number][]][] = [
    [
      'Topli napitci',
      [
        ['Espresso', 160],
        ['Kava s mlijekom', 190],
        ['Čaj', 200],
      ],
    ],
    [
      'Bezalkoholna pića',
      [
        ['Limunada', 280],
        ['Mineralna voda', 220],
      ],
    ],
  ];
  for (const [sort, [category, products]] of menu.entries()) {
    const categoryId = await insert(
      `INSERT INTO categories (id, venue_id, name_i18n, sort_order) VALUES (tf_uuidv7(), $1, $2::jsonb, $3)`,
      [venueId, JSON.stringify({ hr: category }), sort],
    );
    for (const [order, [name, price]] of products.entries()) {
      await sql(
        `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross, sort_order)
         VALUES (tf_uuidv7(), $1, $2, $3::jsonb, $4, $5)`,
        [venueId, categoryId, JSON.stringify({ hr: name }), price, order],
      );
    }
  }
  token = (await tableWithCode(venueId, '4')).token;
  const people = [
    await extraWaiter(`g${stamp}`, venueId),
    await extraUser('owner', `g${stamp}`, venueId),
  ];
  for (const [index, person] of people.entries()) {
    await sql(`UPDATE users SET name = $2, email = $3 WHERE id = $1`, [
      person.userId,
      ['Ana Konobarić', 'Ivo Vlasnić'][index],
      [`ana.${stamp}@kavana-primjer.test`, `ivo.${stamp}@kavana-primjer.test`][index],
    ]);
  }
  waiter = `ana.${stamp}@kavana-primjer.test`;
  owner = `ivo.${stamp}@kavana-primjer.test`;
});

test('waiter', async ({ browser }) => {
  const context = await browser.newContext(SCREEN);
  const page = await takeLogin(context, 'waiter', 'ana@kavana-primjer.test');
  await signIn(page, waiter);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-state', 'connected');
  await expect(page.getByTestId('sound-off')).toBeVisible();
  await take(page, 'waiter', 2);
  await page.getByTestId('sound-off').click();

  const guest = await Guest.seatAt(token);
  await guest.order(2, 'Jednu bez šećera, molim.');
  const accept = page.getByRole('button', { name: 'Prihvati', exact: true });
  await expect(accept).toBeVisible();
  await scroll(page, 170);
  await take(page, 'waiter', 3);
  await accept.click();
  const finish = page.getByRole('button', { name: 'Dovršeno' });
  await expect(finish).toBeVisible();
  await expect(page.locator('.tf-toast')).toHaveCount(0, { timeout: 15_000 });
  await scroll(page, 100);
  await take(page, 'waiter', 4);
  await finish.click();
  await expect(page.locator('.finish-undo')).toBeHidden({ timeout: 15_000 });
  await guest.dispose();
  await expect(page.locator('.tf-toast')).toHaveCount(0, { timeout: 15_000 });
  await scroll(page, 0);

  await page.getByRole('button', { name: 'Zaustavi naručivanje' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await take(page, 'waiter', 5);
  await page
    .getByRole('button', { name: 'Ne, zadrži' })
    .or(page.getByRole('button', { name: 'Odustani' }))
    .click();

  await page.getByRole('button', { name: 'Ponuda' }).click();
  await page.getByRole('switch', { name: /Čaj/ }).click();
  await expect(page.getByRole('switch', { name: /Čaj/ })).not.toBeChecked();
  await expect(page.getByRole('dialog').getByText('Rasprodano').first()).toBeVisible();
  await take(page, 'waiter', 6);
  await context.close();
});

test('owner', async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext(SCREEN);
  const page = await takeLogin(context, 'owner', 'ivo@kavana-primjer.test');
  await signIn(page, owner);
  await page.waitForURL(/\/admin$/);
  const at = async (path: string, step: number, ready: () => Promise<void>) => {
    await page.goto(`/venues/${venueId}/admin${path}`);
    await ready();
    await take(page, 'owner', step);
  };
  await at('', 2, () => expect(page.getByText('Proizvoda u meniju')).toBeVisible());
  await at('/menu', 3, async () => {
    await expect(page.getByTestId('price-input').first()).toBeVisible();
    await scroll(page, 230);
  });
  await at('/staff', 4, () => expect(page.getByText('Ana Konobarić')).toBeVisible());
  await at('/analytics', 5, async () => {
    await expect(async () => {
      await page.reload();
      await expect(page.getByText('Espresso').first()).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 60_000 });
    await scroll(page, 560);
  });
  await context.close();
});
