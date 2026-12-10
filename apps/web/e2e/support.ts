import { createHash, randomBytes } from 'node:crypto';
import { TOTP } from 'otpauth';
import AxeBuilder from '@axe-core/playwright';
import {
  type APIRequestContext,
  type BrowserContext,
  type Locator,
  type Page,
  type WebSocketRoute,
  expect,
  request,
} from '@playwright/test';
import pg from 'pg';
import { API, WEB_ORIGIN, e2eEnv } from './env.ts';
import { seedState } from './state.ts';

export const seed = seedState();

/** The tick every picture needs before it is uploaded (A-218). */
export const RIGHTS = /^Potvrđujem da imam pravo koristiti ovu sliku/;

/**
 * WCAG 2.2 A/AA checks of what is on the page now. Waits first for the page to
 * have its title: right after a client navigation in `next dev` the streamed
 * metadata can still be on its way, and axe would report `document-title`. A
 * page that never gets one still fails, at this wait.
 */
export async function expectAccessible(page: Page): Promise<void> {
  await expect(page).toHaveTitle(/\S/);
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

/**
 * Where a signed-in member lands (A-214, 2): the list of venues for a member
 * of several, straight to the one venue's administration (an owner) or board
 * (a waiter) for a member of one.
 */
export const SIGNED_IN = /\/venues(\/[0-9a-f-]{36}\/(admin|orders))?$/;

/** Signed in, then on this page of the venue (the demo venue unless another is named). */
export async function openVenuePage(
  page: Page,
  path: 'orders' | 'admin',
  venue?: string,
): Promise<void> {
  await expect(page).toHaveURL(SIGNED_IN);
  const target = `/venues/${venue ?? (await demoVenueId())}/${path}`;
  if (!page.url().endsWith(target)) await page.goto(target);
  await expect(page).toHaveURL(new RegExp(`${target}$`));
}

export async function signIn(page: Page, email: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Lozinka').fill(seed.password);
  await page.getByRole('button', { name: 'Prijava' }).click();
}

/**
 * Signed in as the waiter (no second factor for this role), on the board of the
 * demo venue, in the view asked for: the list by default, whether or not a spec
 * before this one published a floor plan (which opens the board on the plan).
 */
export async function openBoardAsWaiter(
  page: Page,
  live = true,
  view: 'list' | 'plan' = 'list',
): Promise<void> {
  await signIn(page, seed.waiter);
  await openVenuePage(page, 'orders');
  await expect(page.getByRole('heading', { name: 'Narudžbe', level: 1 })).toBeVisible();
  if (live) await expect(page.getByTestId('connection')).toHaveAttribute('data-state', 'connected');
  // The list's columns, or the switch a venue with a plan has: the board has loaded.
  const views = page.getByRole('group', { name: 'Prikaz' });
  await expect(page.locator('[data-column="PENDING"]').or(views)).toBeVisible();
  if (view === 'plan') {
    await expect(views.getByRole('button', { name: 'Tlocrt' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  } else if ((await views.count()) > 0) {
    await views.getByRole('button', { name: 'Popis' }).click();
    await expect(page.locator('[data-column="PENDING"]')).toBeVisible();
  }
}

/** A guest at a table of the demo venue, talking to the API like the guest web app will. */
export class Guest {
  private constructor(readonly api: APIRequestContext) {}

  static async seat(tableIndex = 0): Promise<Guest> {
    const token = seed.tokens[tableIndex]?.token;
    if (token === undefined) throw new Error('no such seeded table');
    return Guest.seatAt(token);
  }

  /** At the table of this code. */
  static async seatAt(token: string): Promise<Guest> {
    const context = await request.newContext({
      extraHTTPHeaders: { Origin: WEB_ORIGIN },
    });
    const response = await context.post(`${API}/guest/sessions`, { data: { token } });
    expect([200, 201]).toContain(response.status());
    return new Guest(context);
  }

  /** Orders the first orderable product without modifiers (with a note, if given); returns the order. */
  async order(
    quantity = 1,
    guestNote?: string,
  ): Promise<{ id: string; number: number; status: string }> {
    const menu = (await (await this.api.get(`${API}/guest/menu`)).json()) as {
      categories: {
        products: {
          id: string;
          priceGross: number;
          available: boolean;
          modifierGroups: { minSelect: number }[];
        }[];
      }[];
    };
    const product = menu.categories
      .flatMap((c) => c.products)
      .find((p) => p.available && p.modifierGroups.every((g) => g.minSelect === 0));
    if (product === undefined) throw new Error('nothing to order on the demo menu');
    const response = await this.api.post(`${API}/guest/orders`, {
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      data: {
        items: [{ productId: product.id, quantity }],
        expectedTotal: product.priceGross * quantity,
        ...(guestNote === undefined ? {} : { guestNote }),
      },
    });
    expect(response.status(), await response.text()).toBe(201);
    return (await response.json()) as { id: string; number: number; status: string };
  }

  async status(orderId: string): Promise<string> {
    const response = await this.api.get(`${API}/guest/orders/${orderId}`);
    return ((await response.json()) as { status: string }).status;
  }

  async dispose(): Promise<void> {
    await this.api.dispose();
  }
}

/** A direct change in the e2e database (owner role): test set-up only. */
export async function sql(text: string, params: unknown[] = []): Promise<void> {
  const client = new pg.Client({ connectionString: e2eEnv().DATABASE_MIGRATION_URL });
  await client.connect();
  try {
    await client.query(text, params);
  } finally {
    await client.end();
  }
}

/** The app's own alerts (Next.js keeps an empty route announcer with role=alert too). */
export const alert = (page: Page) => page.locator('.tf-alert[role="alert"]');

/** The card of order #n on the board. */
export const card = (page: Page, number: number) =>
  page.locator(`[data-testid="order-card"][data-order-number="${String(number)}"]`);

/** The ticket of order #n's table (A-212 C): one per table, with one "Prihvati" for all of it. */
export const ticketOf = (page: Page, number: number) =>
  page.getByTestId('table-ticket').filter({ has: card(page, number) });

/** A table's accepted orders, with "Dovršeno" (A-212 C). */
export const acceptedOf = (page: Page, number: number) =>
  page.getByTestId('table-accepted').filter({ has: card(page, number) });

/**
 * "Dovršeno" (A-214, 3): no question. The bar "Stol N dovršen · Poništi"
 * shows for 5 s, then the request goes to the server; this waits until the bar
 * is gone and the server has confirmed it (its toast).
 */
export async function pressFinished(page: Page, scope: Locator): Promise<void> {
  await scope.getByRole('button', { name: 'Dovršeno' }).click();
  const bar = page.locator('.finish-undo');
  await expect(bar).toBeVisible();
  await expect(bar).toBeHidden({ timeout: 15_000 });
  await expect(page.locator('.tf-toast-region[role="status"]')).toContainText(
    /Stol \S+ je dovršen/,
    { timeout: 15_000 },
  );
}

/** "Prihvati" on the ticket that holds order #n. */
export const accept = (page: Page, number: number) =>
  ticketOf(page, number).getByRole('button', { name: 'Prihvati', exact: true }).click();

/** The status of an order in the database (a guest signed out by "Dovršeno" cannot read it). */
export async function orderStatus(orderId: string): Promise<string | undefined> {
  const rows = await query<{ status: string }>('SELECT status FROM orders WHERE id = $1', [
    orderId,
  ]);
  return rows[0]?.status;
}

/** The board column a card is in. */
export const column = (page: Page, name: string) => page.locator(`[data-column="${name}"]`);

/**
 * Sets up the second factor on the page the sign-in led to (/mfa/setup) and
 * goes on. Answers the secret, for codes later in the same test.
 */
export async function enrolMfa(page: Page): Promise<string> {
  await expect(page).toHaveURL(/\/mfa\/setup/);
  await page.getByRole('button', { name: 'Započni postavljanje' }).click();
  const secret = (await page.getByTestId('mfa-secret').textContent())?.trim() ?? '';
  const code = new TOTP({ secret, digits: 6, period: 30, algorithm: 'SHA1' }).generate();
  await page.getByLabel('Kod iz aplikacije').fill(code);
  await page.getByRole('button', { name: 'Potvrdi i uključi' }).click();
  await page.getByLabel('Spremio/la sam kodove za oporavak').check();
  await page.getByRole('button', { name: 'Nastavi' }).click();
  return secret;
}

/** SHA-256 hex, as the API stores tokens. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** A random opaque token (256 bits, base64url), like the API issues. */
export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Collects Content Security Policy violations of a page across navigations
 * (a refused script or style shows up here, not as a visible failure).
 */
export async function watchCsp(page: Page): Promise<string[]> {
  const violations: string[] = [];
  await page.exposeFunction('__reportCspViolation', (text: string) => {
    violations.push(text);
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const report = (window as unknown as { __reportCspViolation: (text: string) => void })
        .__reportCspViolation;
      report(`${event.violatedDirective} ${event.blockedURI} at ${document.location.pathname}`);
    });
  });
  return violations;
}

/** A read in the e2e database (owner role): test assertions only. */
export async function query<T extends Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const client = new pg.Client({ connectionString: e2eEnv().DATABASE_MIGRATION_URL });
  await client.connect();
  try {
    return (await client.query<T>(text, params)).rows;
  } finally {
    await client.end();
  }
}

/** The demo venue's id. */
export async function demoVenueId(): Promise<string> {
  const rows = await query<{ id: string }>(`SELECT id FROM venues WHERE name = 'Kafić Demo'`);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('no demo venue');
  return id;
}

/**
 * A new table of a venue with an active code whose token the test knows
 * (written directly: the e2e specs must not share tables, or the open-order
 * caps of one table would mix them up).
 */
export async function tableWithCode(
  venueId: string,
  number: string,
): Promise<{ tableId: string; token: string }> {
  const token = randomToken();
  const rows = await query<{ id: string }>(
    `INSERT INTO tables (id, venue_id, number) VALUES (tf_uuidv7(), $1, $2) RETURNING id`,
    [venueId, number],
  );
  const tableId = rows[0]?.id ?? '';
  await sql(
    `INSERT INTO qr_codes (id, venue_id, table_id, token_hash, token_prefix)
     VALUES (tf_uuidv7(), $1, $2, $3, $4)`,
    [venueId, tableId, sha256Hex(token), token.slice(0, 8)],
  );
  return { tableId, token };
}

/**
 * Another waiter (of the demo venue unless another is named), with the seed
 * password: for tests that end a member's access (the seeded waiter is shared
 * by other specs), or that set up a venue of their own.
 */
export async function extraWaiter(
  label: string,
  venue?: string,
): Promise<{ userId: string; email: string }> {
  const venueId = venue ?? (await demoVenueId());
  const email = `waiter-${label}@kafic-demo.test`;
  const rows = await query<{ id: string }>(
    `INSERT INTO users (id, email, name) VALUES (tf_uuidv7(), $1, $2) RETURNING id`,
    [email, `Konobar ${label}`],
  );
  const userId = rows[0]?.id ?? '';
  const copied = await query<{ user_id: string }>(
    `INSERT INTO user_credentials (user_id, password_hash)
     SELECT $1, c.password_hash FROM user_credentials c JOIN users u ON u.id = c.user_id
      WHERE u.email = $2
     RETURNING user_id`,
    [userId, seed.waiter],
  );
  if (copied.length !== 1) throw new Error('the seeded waiter has no password to copy');
  await sql(
    `INSERT INTO venue_members (id, venue_id, user_id, roles) VALUES (tf_uuidv7(), $1, $2, '{WAITER}')`,
    [venueId, userId],
  );
  return { userId, email };
}

/**
 * A user of its own with the seed password, so a spec does not depend on what
 * another spec did to a seeded account (such as setting up its second factor):
 * a platform administrator, or an owner of the demo venue (or of `venue`).
 */
export async function extraUser(
  kind: 'platform' | 'owner',
  label: string,
  venue?: string,
): Promise<{ userId: string; email: string }> {
  const email = `${kind}-${label}@kafic-demo.test`;
  const rows = await query<{ id: string }>(
    `INSERT INTO users (id, email, name, is_platform_admin) VALUES (tf_uuidv7(), $1, $2, $3) RETURNING id`,
    [email, `${kind} ${label}`, kind === 'platform'],
  );
  const userId = rows[0]?.id ?? '';
  await sql(
    `INSERT INTO user_credentials (user_id, password_hash)
     SELECT $1, c.password_hash FROM user_credentials c JOIN users u ON u.id = c.user_id
      WHERE u.email = $2`,
    [userId, seed.waiter],
  );
  if (kind === 'owner') {
    await sql(
      `INSERT INTO venue_members (id, venue_id, user_id, roles) VALUES (tf_uuidv7(), $1, $2, '{OWNER}')`,
      [venue ?? (await demoVenueId()), userId],
    );
  }
  return { userId, email };
}

/**
 * Replaces the active code of a table with the same row changes the API's
 * rotation makes, in one transaction: the old code ROTATED (still valid until
 * the grace period ends, if one is given; without one, older codes still in a
 * grace period end too), a new one ACTIVE. Answers the new token.
 *
 * `rotatedMinutesAgo` dates the rotation back (the database's clock), so a test
 * can end the grace period clearly in the past: the API judges it by its OWN
 * clock, which may differ from the database's by seconds (WSL2).
 */
export async function rotateCode(
  venueId: string,
  tableId: string,
  graceMinutes: number | null = null,
  rotatedMinutesAgo = 0,
): Promise<string> {
  const token = randomToken();
  const client = new pg.Client({ connectionString: e2eEnv().DATABASE_MIGRATION_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    if (graceMinutes === null) {
      await client.query(
        `UPDATE qr_codes SET status = 'REVOKED', grace_until = NULL
          WHERE table_id = $1 AND status = 'ROTATED' AND grace_until > now()`,
        [tableId],
      );
    }
    await client.query(
      `UPDATE qr_codes
          SET status = 'ROTATED', rotated_at = now() - make_interval(mins => $3::int),
              grace_until = CASE WHEN $2::int IS NULL THEN NULL
                                 ELSE now() + make_interval(mins => $2::int) END
        WHERE table_id = $1 AND status = 'ACTIVE'`,
      [tableId, graceMinutes, rotatedMinutesAgo],
    );
    await client.query(
      `INSERT INTO qr_codes (id, venue_id, table_id, token_hash, token_prefix)
       VALUES (tf_uuidv7(), $1, $2, $3, $4)`,
      [venueId, tableId, sha256Hex(token), token.slice(0, 8)],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
  return token;
}

/** A staff member talking to the API directly (no second factor: waiters only). */
export async function staffApi(email: string): Promise<{
  api: APIRequestContext;
  transition: (venueId: string, orderId: string, version: number, to: string) => Promise<number>;
  settle: (venueId: string, orderId: string) => Promise<void>;
}> {
  const api = await request.newContext({ extraHTTPHeaders: { Origin: WEB_ORIGIN } });
  const login = await api.post(`${API}/auth/login`, {
    data: { email, password: seed.password },
  });
  expect(login.status(), await login.text()).toBe(200);
  const transition = async (venueId: string, orderId: string, version: number, to: string) => {
    const response = await api.post(`${API}/venues/${venueId}/orders/${orderId}/transitions`, {
      headers: { 'If-Match': `"${String(version)}"` },
      data: { to },
    });
    return response.status();
  };
  return {
    api,
    transition,
    /** Accepts an order a test left waiting, so no later board sees it waiting. */
    async settle(venueId, orderId) {
      const rows = await query<{ status: string; version: number }>(
        'SELECT status, version FROM orders WHERE id = $1',
        [orderId],
      );
      const row = rows[0];
      if (row?.status === 'PENDING') {
        expect(await transition(venueId, orderId, row.version, 'CONFIRMED')).toBe(200);
      }
    },
  };
}

/**
 * A network that can be cut for real. `setOffline` blocks new requests but a
 * WebSocket that is already open keeps working in Chromium, so a page could
 * still hear events "offline". Call before the page opens its socket: the
 * sockets are relayed to the server, and `cut()` closes them and refuses new
 * ones until `restore()`.
 */
export async function cuttableNetwork(
  context: BrowserContext,
): Promise<{ cut: () => Promise<void>; restore: () => Promise<void> }> {
  let down = false;
  const open = new Set<WebSocketRoute>();
  await context.routeWebSocket('**/api/v1/realtime/**', (ws) => {
    if (down) {
      void ws.close();
      return;
    }
    ws.connectToServer();
    open.add(ws);
    ws.onClose(() => open.delete(ws));
  });
  return {
    async cut() {
      down = true;
      await context.setOffline(true);
      await Promise.all([...open].map((ws) => ws.close()));
      open.clear();
    },
    async restore() {
      down = false;
      await context.setOffline(false);
    },
  };
}
