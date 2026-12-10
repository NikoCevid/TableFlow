import { ApiError, NetworkError } from '@tableflow/api-client';
import { ORDER_STATUSES, ROLES, VENUE_STATUSES } from '@tableflow/types';
import { describe, expect, it } from 'vitest';
import { createTranslator } from 'next-intl';
import en from '../../messages/en.json' with { type: 'json' };
import hr from '../../messages/hr.json' with { type: 'json' };
import { VALIDATION_CODES } from './admin/form.ts';
import { ALL_ERROR_KEYS, errorKey, retryAfterSeconds } from './errors.ts';

const lookup = (messages: unknown, key: string): unknown =>
  key
    .split('.')
    .reduce<unknown>(
      (node, part) =>
        typeof node === 'object' && node !== null
          ? (node as Record<string, unknown>)[part]
          : undefined,
      messages,
    );

/** "guest.cart.title" -> its text, for every text of a language. */
function texts(node: unknown, path = ''): Map<string, string> {
  if (typeof node === 'string') return new Map([[path, node]]);
  return new Map(
    Object.entries(node as Record<string, unknown>).flatMap(([key, value]) => [
      ...texts(value, path === '' ? key : `${path}.${key}`),
    ]),
  );
}

/** The values a text takes: what next-intl asks for when none is given. */
function placeholders(text: string): string[] {
  const names = new Set<string>();
  let depth = 0;
  for (const match of text.matchAll(/\{\s*(\w+)\s*(,\s*plural\s*,)?|[{}]/g)) {
    const name = match[1];
    if (match[0] === '}') depth -= 1;
    else {
      depth += 1;
      const after = text[match.index + match[0].length];
      // "{name}" or "{count, plural,": a value. "one {word ...}": a branch's text.
      if (name !== undefined && (match[2] !== undefined || after === '}')) names.add(name);
    }
  }
  expect(depth, text).toBe(0);
  return [...names].sort();
}

describe('English beside Croatian (A-216)', () => {
  const croatian = texts(hr);
  const english = texts(en);

  it('both languages have exactly the same texts', () => {
    const missing = (from: Map<string, string>, to: Map<string, string>) =>
      [...from.keys()].filter((key) => !to.has(key));
    expect({ 'not in en.json': missing(croatian, english) }).toEqual({ 'not in en.json': [] });
    expect({ 'not in hr.json': missing(english, croatian) }).toEqual({ 'not in hr.json': [] });
  });

  it('no text is empty, and both take the same values', () => {
    for (const [key, text] of croatian) {
      const other = english.get(key) ?? '';
      expect(other.trim(), key).not.toBe('');
      // A branch such as "=0 {upravo}" is a word in braces, not a value.
      const given = (names: string[]) => names.filter((n) => !['upravo', 'Optional'].includes(n));
      expect(given(placeholders(other)), key).toEqual(given(placeholders(text)));
    }
  });

  it('every plural of both languages can be written', () => {
    const onError = (error: Error) => {
      throw error;
    };
    for (const [locale, all, messages] of [
      ['hr', croatian, hr],
      ['en', english, en],
    ] as const) {
      const t = createTranslator({ locale, messages, onError }) as unknown as {
        markup: (key: string, values: Record<string, unknown>) => string;
      };
      for (const [key, text] of all) {
        for (const n of [0, 1, 2, 5, 21]) {
          const values = Object.fromEntries(placeholders(text).map((name) => [name, n]));
          const strong = (chunks: string) => chunks;
          expect(t.markup(key, { ...values, strong }), `${locale} ${key}`).not.toMatch(/[{}]/);
        }
      }
    }
  });

  it('English never calls an order a receipt or a payment either', () => {
    expect(JSON.stringify(en).toLowerCase()).not.toMatch(/\bpaid\b|payment confirm|fiscal|invoice/);
    expect(en.board.notReceipt).toMatch(/not a receipt/);
    expect(en.guest.payNote).toMatch(/not a receipt/);
    expect(en.admin.orders.notReceipt).toMatch(/not a receipt/);
  });

  it('no Croatian is left in the English texts', () => {
    for (const [key, text] of english) expect(text, key).not.toMatch(/[čćžšđ]/i);
  });
});

describe('Croatian messages', () => {
  it('translate every error code the API can send, and the client-side failures', () => {
    for (const key of ALL_ERROR_KEYS) expect(lookup(hr, key), key).toEqual(expect.any(String));
  });

  it('name every order status, column and role', () => {
    for (const status of ORDER_STATUSES) {
      expect(lookup(hr, `board.status.${status}`), status).toEqual(expect.any(String));
    }
    for (const role of ROLES)
      expect(lookup(hr, `venues.role.${role}`), role).toEqual(expect.any(String));
  });

  it('never call an order a receipt or a payment', () => {
    const text = JSON.stringify(hr).toLowerCase();
    expect(text).not.toMatch(/\bplaćen|\bpotvrda plaćanja|\bfiskal/);
    expect(lookup(hr, 'board.notReceipt')).toMatch(/nije račun/);
  });
});

describe('Croatian messages for the administration', () => {
  it('explain every validation code a form can show', () => {
    for (const code of [...VALIDATION_CODES, 'price', 'mismatch']) {
      expect(lookup(hr, `validation.${code}`), code).toEqual(expect.any(String));
    }
  });

  it('name every venue status', () => {
    for (const status of VENUE_STATUSES) {
      expect(lookup(hr, `platform.statusName.${status}`), status).toEqual(expect.any(String));
    }
  });

  it('say that admin order amounts are informative, not a receipt', () => {
    expect(lookup(hr, 'admin.orders.notReceipt')).toMatch(/nije račun/);
  });
});

describe('errorKey', () => {
  it('maps API errors by code, network failures and anything else', () => {
    expect(errorKey(new ApiError(409, 'VERSION_CONFLICT', {}, undefined, 'x'))).toBe(
      'errors.VERSION_CONFLICT',
    );
    expect(errorKey(new NetworkError(new Error('down')))).toBe('errors.NETWORK');
    expect(errorKey(new Error('?'))).toBe('errors.UNKNOWN');
  });

  it('reads the wait time only from a well-formed detail', () => {
    const limited = (details: Record<string, unknown>) =>
      new ApiError(429, 'RATE_LIMITED', details, undefined, 'x');
    expect(retryAfterSeconds(limited({ retry_after_seconds: 30 }))).toBe(30);
    expect(retryAfterSeconds(limited({ retry_after_seconds: '30' }))).toBeNull();
    expect(retryAfterSeconds(limited({}))).toBeNull();
    expect(retryAfterSeconds(new Error('x'))).toBeNull();
  });
});
