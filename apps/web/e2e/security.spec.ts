import { expect, test } from '@playwright/test';
import { API } from './env.ts';
import { openBoardAsWaiter, seed, watchCsp } from './support.ts';

/**
 * Phase 10: what a browser is told about the pages and the API, and that the
 * strict Content Security Policy (nonce, no inline scripts) breaks nothing.
 */

test('every page gets a fresh nonce; scripts never run inline', async ({ request }) => {
  const first = await request.get('/login');
  const second = await request.get('/login');
  const policy = first.headers()['content-security-policy'] ?? '';
  const nonce = /'nonce-([^']+)'/.exec(policy)?.[1];
  expect(nonce).toBeDefined();
  expect(second.headers()['content-security-policy']).not.toContain(`'nonce-${nonce ?? ''}'`);
  const scriptSrc = /script-src ([^;]+)/.exec(policy)?.[1] ?? '';
  expect(scriptSrc).toContain("'strict-dynamic'");
  expect(scriptSrc).not.toContain("'unsafe-inline'");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).toContain("object-src 'none'");
  // Every script element of the page carries this response's nonce.
  const html = await first.text();
  const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((match) => match[0]);
  expect(scripts.length).toBeGreaterThan(0);
  for (const tag of scripts) expect(tag).toContain(`nonce="${nonce ?? ''}"`);

  const headers = first.headers();
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['x-frame-options']).toBe('DENY');
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['x-powered-by']).toBeUndefined();
});

test('the API answers with hardened headers and never reveals its stack', async ({ request }) => {
  const response = await request.get(`${API}/health`);
  const headers = response.headers();
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['x-frame-options']).toBeDefined();
  expect(headers['x-powered-by']).toBeUndefined();
  expect(headers['cache-control']).toContain('no-store');
  expect(headers['x-request-id']).toMatch(/.+/);
  const missing = await request.get(`${API}/no-such-route`);
  expect(missing.status()).toBe(404);
  const body = await missing.text();
  expect(body).not.toMatch(/at \S+\.(ts|js):\d+|node_modules|Error:/);
});

test('staff and guest pages run under the policy without a single violation', async ({
  page,
  browser,
}) => {
  const violations = await watchCsp(page);
  await page.goto('/login');
  await page.goto('/forgot-password');
  await openBoardAsWaiter(page);
  await page.getByRole('button', { name: 'Odjava' }).click();
  await expect(page).toHaveURL(/\/login$/);

  const guestContext = await browser.newContext();
  const guest = await guestContext.newPage();
  try {
    const guestViolations = await watchCsp(guest);
    const token = seed.tokens[3]?.token ?? '';
    await guest.goto(`/t/${token}`);
    await expect(guest).toHaveURL(/\/menu$/);
    await expect(guest.getByRole('heading', { level: 1 })).toBeVisible();
    await guest.goto('/cart');
    await guest.goto('/orders');
    expect(guestViolations).toEqual([]);
  } finally {
    await guestContext.close();
  }
  expect(violations).toEqual([]);
});
