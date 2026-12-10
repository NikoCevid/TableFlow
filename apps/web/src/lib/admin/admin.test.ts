import { ApiError, NetworkError } from '@tableflow/api-client';
import { IMAGE_UPLOAD, permissionsFor } from '@tableflow/shared';
import type { Role } from '@tableflow/types';
import {
  createProductSchema,
  updateModifierGroupSchema,
  updateTableSchema,
} from '@tableflow/validation';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_API_ORIGIN = 'http://localhost:3001';
});

import {
  VALIDATION_CODES,
  apiFieldErrors,
  changedFields,
  check,
  integerOrNull,
  textOrNull,
} from './form.ts';
import { withLocales } from './i18n-text.ts';
import { parsePrice, priceInput } from './money-input.ts';
import { NO_ORDER_FILTERS, isOrderStatus, ordersQuery } from './orders-query.ts';
import { can, canAdminister } from './permissions.ts';
import { imageProblem, sendImageBytes } from './upload-image.ts';
import { apiUrl, qrIfMatch, qrImageUrl } from './urls.ts';
import { displayDateTime } from '../format.ts';

describe('check()', () => {
  it('answers the parsed value when the shared schema accepts it', () => {
    const result = check(updateTableSchema, { number: '7' });
    expect(result).toEqual({ ok: true, data: { number: '7' } });
  });

  it('answers field errors as message codes, keyed by path', () => {
    const result = check(createProductSchema, {
      categoryId: 'not-a-uuid',
      name: { hr: '' },
      priceGross: -1,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.categoryId).toBe('invalid_uuid');
    expect(result.errors['name.hr']).toBeDefined();
    expect(result.errors.priceGross).toBeDefined();
    for (const code of Object.values(result.errors)) expect(VALIDATION_CODES).toContain(code);
  });

  it('reports a refinement on the field it names', () => {
    const result = check(updateModifierGroupSchema, { minSelect: 3, maxSelect: 1 });
    expect(result).toEqual({ ok: false, errors: { minSelect: 'min_exceeds_max' } });
  });

  it('reports a whole-object refinement under the empty path', () => {
    const result = check(updateTableSchema, {});
    expect(result).toEqual({ ok: false, errors: { '': 'nothing_to_update' } });
  });
});

describe('apiFieldErrors()', () => {
  const failed = (details: Record<string, unknown>) =>
    new ApiError(422, 'VALIDATION_FAILED', details, undefined, 'x');

  it('reads path and message of every issue, without the body prefix', () => {
    const errors = apiFieldErrors(
      failed({
        issues: [
          { path: 'body.number', message: 'too_long' },
          { path: 'body.number', message: 'required' },
          { path: 'body.name.hr', message: 'something new' },
        ],
      }),
    );
    expect(errors).toEqual({ number: 'too_long', 'name.hr': 'invalid' });
  });

  it('is null for anything that is not a validation failure with issues', () => {
    expect(apiFieldErrors(new ApiError(409, 'CONFLICT', {}, undefined, 'x'))).toBeNull();
    expect(apiFieldErrors(failed({}))).toBeNull();
    expect(apiFieldErrors(failed({ issues: [{ path: 1 }] }))).toBeNull();
    expect(apiFieldErrors(new NetworkError(new Error('down')))).toBeNull();
  });
});

describe('form inputs', () => {
  it('turns an empty text into null and trims the rest', () => {
    expect(textOrNull('   ')).toBeNull();
    expect(textOrNull('  Terasa ')).toBe('Terasa');
  });

  it('accepts only whole numbers (NaN lets the schema explain)', () => {
    expect(integerOrNull('')).toBeNull();
    expect(integerOrNull(' 4 ')).toBe(4);
    expect(integerOrNull('-2')).toBe(-2);
    expect(integerOrNull('4.5')).toBeNaN();
    expect(integerOrNull('1e3')).toBeNaN();
  });
});

describe('changedFields()', () => {
  it('keeps only what differs, comparing objects and arrays by value', () => {
    const current = {
      name: { hr: 'Kava' },
      priceGross: 250,
      modifierGroupIds: ['a', 'b'],
      description: null,
      version: 3,
    };
    expect(
      changedFields(current, {
        name: { hr: 'Kava' },
        priceGross: 280,
        modifierGroupIds: ['b', 'a'],
        description: null,
      }),
    ).toEqual({ priceGross: 280, modifierGroupIds: ['b', 'a'] });
  });

  it('treats a field missing from the current value as null', () => {
    expect(changedFields({}, { area: null })).toEqual({});
    expect(changedFields({}, { area: 'Terasa' })).toEqual({ area: 'Terasa' });
  });
});

describe('withLocales()', () => {
  it('replaces Croatian and keeps the languages the form does not show', () => {
    expect(withLocales({ hr: 'Kava', en: 'Coffee', de: 'Kaffee' }, ' Kavica ')).toEqual({
      hr: 'Kavica',
      en: 'Coffee',
      de: 'Kaffee',
    });
  });

  it('sets English, or removes it when cleared', () => {
    expect(withLocales({ hr: 'Kava' }, 'Kava', 'Coffee')).toEqual({ hr: 'Kava', en: 'Coffee' });
    expect(withLocales({ hr: 'Kava', en: 'Coffee' }, 'Kava', null)).toEqual({ hr: 'Kava' });
    expect(withLocales(null, 'Kava')).toEqual({ hr: 'Kava' });
  });
});

describe('prices', () => {
  it('parses Croatian and dotted decimals into cents, without floating point', () => {
    expect(parsePrice('3,50')).toBe(350);
    expect(parsePrice('1.15')).toBe(115);
    expect(parsePrice('2')).toBe(200);
  });

  it('refuses what is not an amount', () => {
    for (const input of ['', 'abc', '1,234', '-1', '1,2,3']) expect(parsePrice(input)).toBeNull();
  });

  it('shows cents as an input value that parses back to the same amount', () => {
    expect(priceInput(350, 'hr')).toBe('3,50');
    expect(priceInput(5, 'hr')).toBe('0,05');
    expect(priceInput(350, 'en')).toBe('3.50');
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 100_000_000 }), (minor) => {
        expect(parsePrice(priceInput(minor, 'hr'))).toBe(minor);
        expect(parsePrice(priceInput(minor, 'en'))).toBe(minor);
      }),
    );
  });
});

describe('permissions (only what to show)', () => {
  const member = (role: Role) => ({ permissions: [...permissionsFor(role)] });

  it('opens the administration to owners only (A-213: owner and waiter are the only roles)', () => {
    expect(canAdminister(member('OWNER'))).toBe(true);
    expect(canAdminister(member('WAITER'))).toBe(false);
  });

  it('follows the list the server sent', () => {
    // A-213: the owner changes a price, not the venue's legal data (the platform's).
    expect(can(member('OWNER'), 'menu.price')).toBe(true);
    expect(can(member('OWNER'), 'venue.update_legal')).toBe(false);
    expect(can(member('WAITER'), 'menu.price')).toBe(false);
    expect(can({ permissions: [] }, 'menu.read')).toBe(false);
  });
});

describe('order list query', () => {
  it('sends only the filters that are set', () => {
    expect(ordersQuery(NO_ORDER_FILTERS, null)).toEqual({ limit: 50 });
    expect(
      ordersQuery(
        { status: 'READY', unaccepted: false, businessDate: '2026-10-01', tableId: 't1' },
        'c1',
      ),
    ).toEqual({
      limit: 50,
      status: 'READY',
      businessDate: '2026-10-01',
      tableId: 't1',
      cursor: 'c1',
    });
  });

  it('"only unaccepted" means waiting, whatever status is chosen', () => {
    expect(ordersQuery({ ...NO_ORDER_FILTERS, status: 'READY', unaccepted: true }, null)).toEqual({
      limit: 50,
      status: 'PENDING',
    });
  });

  it('recognises only real statuses', () => {
    expect(isOrderStatus('PENDING')).toBe(true);
    expect(isOrderStatus('DRAFT')).toBe(false);
    expect(isOrderStatus('')).toBe(false);
  });
});

describe('URLs', () => {
  it('builds API URLs with encoded ids', () => {
    expect(qrImageUrl('v/1', 't 2')).toBe(
      'http://localhost:3001/api/v1/venues/v%2F1/tables/t%202/qr/image',
    );
    expect(apiUrl('/api/v1/x')).toBe('http://localhost:3001/api/v1/x');
  });

  it('builds the QR ETag, also for "no active code"', () => {
    expect(qrIfMatch('abc')).toBe('"abc"');
    expect(qrIfMatch(null)).toBe('"none"');
  });
});

describe('image uploads', () => {
  it('accepts only JPEG, PNG and WebP within the size limit', () => {
    expect(imageProblem({ type: 'image/jpeg', size: 1000 })).toBeNull();
    expect(imageProblem({ type: 'image/webp', size: IMAGE_UPLOAD.maxBytes })).toBeNull();
    expect(imageProblem({ type: 'image/svg+xml', size: 1000 })).toBe('type');
    expect(imageProblem({ type: 'image/gif', size: 1000 })).toBe('type');
    expect(imageProblem({ type: '', size: 1000 })).toBe('type');
    expect(imageProblem({ type: 'image/png', size: 0 })).toBe('size');
    expect(imageProblem({ type: 'image/png', size: IMAGE_UPLOAD.maxBytes + 1 })).toBe('size');
  });

  const upload = (via: 'storage' | 'api') => ({
    via,
    url:
      via === 'storage'
        ? 'https://storage.example/bucket/x?sig=1'
        : '/api/v1/venues/v/media/m/content',
    method: 'PUT' as const,
    headers: { 'content-type': 'image/png' },
    expiresAt: '2026-01-01T00:00:00.000Z',
  });

  it('never sends the session cookie to a pre-signed storage URL', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    await sendImageBytes(upload('storage'), new Blob(['x']), fetchImpl);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('https://storage.example/bucket/x?sig=1');
    expect(init).toMatchObject({
      method: 'PUT',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { 'content-type': 'image/png' },
    });
  });

  it('sends through the API with the cookie when told so', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    await sendImageBytes(upload('api'), new Blob(['x']), fetchImpl);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('http://localhost:3001/api/v1/venues/v/media/m/content');
    expect(init).toMatchObject({ method: 'PUT', credentials: 'include' });
  });

  it('turns a refusal into an ApiError and a broken network into a NetworkError', async () => {
    const refused = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          { error: { code: 'VALIDATION_FAILED', message: 'x', details: {}, request_id: 'r' } },
          { status: 422 },
        ),
      );
    await expect(sendImageBytes(upload('api'), new Blob(['x']), refused)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      status: 422,
    });
    const storageDown = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('<Error/>', { status: 403 }));
    await expect(
      sendImageBytes(upload('storage'), new Blob(['x']), storageDown),
    ).rejects.toBeInstanceOf(ApiError);
    const offline = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('failed'));
    await expect(sendImageBytes(upload('api'), new Blob(['x']), offline)).rejects.toBeInstanceOf(
      NetworkError,
    );
  });
});

describe('displayDateTime()', () => {
  it('shows date and time in the venue zone, whatever the device zone', () => {
    // 23:05 UTC on 24 Oct is 01:05 on 25 Oct in Zagreb (summer time).
    expect(displayDateTime('2026-10-24T23:05:00.000Z', 'Europe/Zagreb', 'hr')).toMatch(
      /^25\. ?10\. ?2026\.? 01:05$/,
    );
    expect(displayDateTime('not a date', 'Europe/Zagreb', 'hr')).toBe('');
  });
});
