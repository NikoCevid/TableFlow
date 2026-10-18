import { createHash, randomBytes } from 'node:crypto';
import { TOTP } from 'otpauth';
import AxeBuilder from '@axe-core/playwright';
import { type APIRequestContext, type Page, expect, request } from '@playwright/test';
import pg from 'pg';
import { API, WEB_ORIGIN, e2eEnv } from './env.ts';
import { seedState } from './state.ts';

export const seed = seedState();

/** WCAG 2.2 A/AA checks of what is on the page now. */
export async function expectAccessible(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

export async function signIn(page: Page, email: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Lozinka').fill(seed.password);
  await page.getByRole('button', { name: 'Prijava' }).click();
}

/** Signed in as the waiter (no second factor for this role), on the board of the demo venue. */
export async function openBoardAsWaiter(page: Page, live = true): Promise<void> {
  await signIn(page, seed.waiter);
  await expect(page.getByRole('heading', { name: 'Odaberite lokal' })).toBeVisible();
  await page.getByRole('link', { name: 'Otvori narudžbe' }).click();
  await expect(page.getByRole('heading', { name: 'Narudžbe', level: 1 })).toBeVisible();
  if (live) await expect(page.getByTestId('connection')).toHaveAttribute('data-state', 'connected');
}

/** A guest at a table of the demo venue, talking to the API like the guest web app will. */
export class Guest {
  private constructor(readonly api: APIRequestContext) {}

  static async seat(tableIndex = 0): Promise<Guest> {
    const context = await request.newContext({
      extraHTTPHeaders: { Origin: WEB_ORIGIN },
    });
    const token = seed.tokens[tableIndex]?.token;
    if (token === undefined) throw new Error('no such seeded table');
    const response = await context.post(`${API}/guest/sessions`, { data: { token } });
    expect([200, 201]).toContain(response.status());
    return new Guest(context);
  }

  /** Orders the first orderable product without modifiers; returns the order. */
  async order(quantity = 1): Promise<{ id: string; number: number; status: string }> {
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
