import { type Browser, type Page, devices, expect, test } from '@playwright/test';
import { API, WEB_ORIGIN } from './env.ts';
import {
  cuttableNetwork,
  demoVenueId,
  enrolMfa,
  expectAccessible,
  extraUser,
  openBoardAsWaiter,
  rotateCode,
  signIn,
} from './support.ts';

/**
 * Phase d: what the earlier specs did not yet cover of the whole evening
 * (A-183..A-187). Already covered elsewhere, not repeated here:
 * - laying out, locking and publishing through the editor: floor-plan.spec 1;
 * - the waiter's read-only plan, nothing moves there: floor-plan.spec 2;
 * - the owner has no editor in the UI: floor-plan.spec 3;
 * - glow, count, panel, accept, reject, sold out from the panel (and the guest
 *   refused), "Dovršeno", off the plan, a plan published live: board-plan.spec;
 * - sold out from "Ponuda", seen live by the guest: guest.spec;
 * - orders caught up after the network returns: board.spec "offline";
 * - every API refusal of the floor plan routes: apps/api/test/floor-plans.test.ts;
 * - what the platform may set up and never sees (A-188): apps/api/test/platform-setup.test.ts.
 */
test.describe.configure({ mode: 'serial' });

let venueId = '';

const canvas = (page: Page) => page.getByTestId('plan-canvas');

/** A platform administrator, signed in with the second factor, in a context of its own. */
async function platformAdmin(browser: Browser, label: string) {
  const context = await browser.newContext({ baseURL: WEB_ORIGIN });
  const page = await context.newPage();
  const user = await extraUser('platform', `${label}${String(Date.now())}`);
  await signIn(page, user.email);
  await enrolMfa(page);
  const base = `${API}/platform/venues/${venueId}/floor-plans`;
  const headers = { Origin: WEB_ORIGIN };
  return {
    context,
    page,
    /** A new space with one new table on it, published: answers the table. */
    async publishSpace(name: string): Promise<{ id: string; number: string }> {
      const created = await page.request.post(base, { headers, data: { name } });
      expect(created.status(), await created.text()).toBe(201);
      const plan = (await created.json()) as { id: string; version: number };
      const number = `${name.slice(0, 2)}${String(Date.now()).slice(-4)}`;
      const table = await page.request.post(`${base}/tables`, {
        headers,
        data: { number, capacity: 4 },
      });
      expect(table.status(), await table.text()).toBe(201);
      const tableId = ((await table.json()) as { table: { id: string } }).table.id;
      const saved = await page.request.put(`${base}/${plan.id}/draft`, {
        headers: { ...headers, 'If-Match': `"${String(plan.version)}"` },
        data: {
          schemaVersion: 1,
          width: 800,
          height: 500,
          elements: [
            {
              id: crypto.randomUUID(),
              type: 'zone',
              material: 'terrace',
              x: 0,
              y: 0,
              w: 800,
              h: 500,
              rotation: 0,
            },
            {
              id: crypto.randomUUID(),
              type: 'table',
              shape: 'square',
              tableId,
              x: 340,
              y: 200,
              w: 100,
              h: 100,
              rotation: 0,
            },
          ],
        },
      });
      expect(saved.status(), await saved.text()).toBe(200);
      const version = ((await saved.json()) as { version: number }).version;
      const published = await page.request.post(`${base}/${plan.id}/publish`, {
        headers: { ...headers, 'If-Match': `"${String(version)}"` },
      });
      expect(published.status(), await published.text()).toBe(200);
      return { id: tableId, number };
    },
  };
}

test('the evening: published, a guest orders on the phone, the waiter accepts on the plan, it clears', async ({
  page,
  browser,
}) => {
  venueId = await demoVenueId();
  const admin = await platformAdmin(browser, 'ev');
  let table: { id: string; number: string };
  try {
    table = await admin.publishSpace('Vrt');
  } finally {
    await admin.context.close();
  }

  // The waiter, on the plan.
  await openBoardAsWaiter(page, true, 'plan');
  await page.getByRole('tab', { name: /^Vrt/ }).click();
  const onPlan = canvas(page).locator(`[data-type="table"][data-number="${table.number}"]`);
  await expect(onPlan.locator('.tf-fp-table--free')).toHaveCount(1);

  // A guest, on a phone, through the real guest pages: scan, choose, send.
  const phone = await browser.newContext({ ...devices['Pixel 7'], baseURL: WEB_ORIGIN });
  const guest = await phone.newPage();
  try {
    await guest.goto(`/t/${await rotateCode(venueId, table.id)}`);
    await expect(guest).toHaveURL(/\/menu$/);
    await guest.getByRole('button', { name: 'Dodaj Macchiato', exact: true }).click();
    await guest
      .getByRole('dialog', { name: 'Macchiato' })
      .getByRole('button', { name: /^Dodaj ·/ })
      .click();
    await guest.getByRole('link', { name: /^Košarica · 1 ·/ }).click();
    await guest.getByRole('button', { name: /^Pošalji narudžbu/ }).click();
    const status = guest.getByTestId('guest-order-status');
    await expect(status).toHaveText('Narudžba je poslana');

    // The table lights up on the board, live; the space says so.
    await expect(onPlan.locator('.tf-fp-table--new')).toHaveCount(1);
    await expect(page.getByRole('tab', { name: /^Vrt · 1 nova/ })).toBeVisible();

    // The waiter cannot move it, nor the view by accident (A-213, 8): a drag moves nothing.
    const before = await onPlan.getAttribute('transform');
    const box = await onPlan.boundingBox();
    const from = { x: (box?.x ?? 0) + (box?.width ?? 0) / 2, y: (box?.y ?? 0) + 10 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 120, from.y + 60, { steps: 6 });
    await page.mouse.up();
    expect(await onPlan.getAttribute('transform')).toBe(before);

    // Tap, accept: the guest's phone hears it, the table turns accepted.
    await onPlan.click();
    const panel = page.getByTestId('board-table-panel');
    await expect(panel.getByRole('heading', { name: `Stol ${table.number}` })).toBeVisible();
    await expect(panel).toContainText('Macchiato');
    await panel.getByRole('button', { name: 'Prihvati' }).click();
    await expect(status).toHaveText('Narudžba je prihvaćena');
    await expect(onPlan.locator('.tf-fp-table--accepted')).toHaveCount(1);
    await expectAccessible(page);

    // It stays accepted however long (A-212 C), until "Dovršeno": white again.
    await page.clock.install();
    await page.clock.fastForward('16:00');
    await expect(onPlan.locator('.tf-fp-table--accepted')).toHaveCount(1);
    await panel.getByRole('button', { name: 'Dovršeno' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Da, dovršeno' }).click();
    await expect(onPlan.locator('.tf-fp-table--free')).toHaveCount(1);
  } finally {
    await phone.close();
  }
});

test('an owner cannot change a floor plan through the API either', async ({ page }) => {
  const owner = await extraUser('owner', `ja${String(Date.now())}`);
  await signIn(page, owner.email);
  await expect(page).toHaveURL(/\/venues$/);
  const base = `${API}/platform/venues/${venueId}/floor-plans`;
  const headers = { Origin: WEB_ORIGIN };
  // With the second factor, so the answer is about the role, not the factor.
  const write = await page.request.post(base, { headers, data: { name: 'Vlasnikov' } });
  expect(write.status()).toBe(403);
  expect(((await write.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  expect((await page.request.get(base)).status()).toBe(403);
  // Reading the published plan is what staff do: allowed.
  expect((await page.request.get(`${API}/venues/${venueId}/floor-plans`)).status()).toBe(200);
});

test('a platform administrator sees no orders, events, analytics or audit of the venue (A-188)', async ({
  browser,
}) => {
  const admin = await platformAdmin(browser, 'iso');
  try {
    const venue = `${API}/venues/${venueId}`;
    for (const path of [
      `${venue}/orders`,
      `${venue}/events`,
      `${venue}/analytics?from=2026-01-01&to=2026-01-02`,
      `${venue}/audit`,
    ]) {
      expect((await admin.page.request.get(path)).status(), path).toBe(404);
    }
    // Its staff is for setting it up (A-188); the orders stay closed.
    expect((await admin.page.request.get(`${venue}/members`)).status()).toBe(200);
    await admin.page.goto(`/venues/${venueId}/orders`);
    await expect(admin.page.getByText('Traženo ne postoji ili vam nije dostupno.')).toBeVisible();
    await expect(admin.page.getByTestId('order-card')).toHaveCount(0);
    await expect(admin.page.getByTestId('plan-canvas')).toHaveCount(0);
  } finally {
    await admin.context.close();
  }
});

test('the board survives a lost network and catches up on a plan published meanwhile', async ({
  page,
  context,
  browser,
}) => {
  const network = await cuttableNetwork(context);
  await openBoardAsWaiter(page, true, 'plan');
  await network.cut();
  await expect(page.getByTestId('connection')).toHaveAttribute('data-state', 'offline');

  const admin = await platformAdmin(browser, 'net');
  try {
    await admin.publishSpace('Kutak');
  } finally {
    await admin.context.close();
  }
  // Not heard while away.
  await expect(page.getByRole('tab', { name: /^Kutak/ })).toHaveCount(0);

  await network.restore();
  await expect(page.getByTestId('connection')).toHaveAttribute('data-state', 'connected', {
    timeout: 30_000,
  });
  // The catch-up finds floor_plan.changed and reads the plans again: no reload.
  await expect(page.getByRole('tab', { name: /^Kutak/ })).toBeVisible();
  await page.getByRole('tab', { name: /^Kutak/ }).click();
  await expect(page.getByRole('region', { name: 'Tlocrt prostora Kutak' })).toBeVisible();
});
