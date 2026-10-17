import { ApiError, NetworkError } from '@tableflow/api-client';
import { ORDER_STATUSES, ROLES, VENUE_STATUSES } from '@tableflow/types';
import { describe, expect, it } from 'vitest';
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
