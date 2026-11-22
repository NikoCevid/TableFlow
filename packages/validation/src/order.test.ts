import { CANCEL_REASON_CODES } from '@tableflow/types';
import { describe, expect, it } from 'vitest';
import {
  createOrderSchema,
  idempotencyKeySchema,
  listOrdersQuerySchema,
  transitionOrderSchema,
} from './order.ts';

const P = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';
const M = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b08';
const valid = { items: [{ productId: P, quantity: 2, modifierIds: [M] }], expectedTotal: 460 };

describe('createOrderSchema', () => {
  it('accepts ids, quantities, chosen modifiers, a note and the expected total', () => {
    expect(createOrderSchema.parse({ ...valid, guestNote: '  Bez šećera\nhvala ' })).toEqual({
      ...valid,
      guestNote: 'Bez šećera\nhvala',
    });
    expect(
      createOrderSchema.parse({ items: [{ productId: P, quantity: 1 }], expectedTotal: 0 }).items[0]
        ?.modifierIds,
    ).toEqual([]);
  });

  it.each([
    ['no items', { items: [], expectedTotal: 0 }],
    [
      'a price from the client',
      { ...valid, items: [{ productId: P, quantity: 1, priceGross: 1 }] },
    ],
    ['a total from the client', { ...valid, totalGross: 1 }],
    ['a venue or table id', { ...valid, tableId: P }],
    ['a status', { ...valid, status: 'CONFIRMED' }],
    ['no expected total', { items: valid.items }],
    ['a decimal expected total', { ...valid, expectedTotal: 4.6 }],
    ['an expected total as text', { ...valid, expectedTotal: '460' }],
    ['a negative expected total', { ...valid, expectedTotal: -1 }],
    ['quantity 0', { ...valid, items: [{ productId: P, quantity: 0 }] }],
    ['quantity 100', { ...valid, items: [{ productId: P, quantity: 100 }] }],
    ['a fractional quantity', { ...valid, items: [{ productId: P, quantity: 1.5 }] }],
    ['a malformed product id', { ...valid, items: [{ productId: 'kava', quantity: 1 }] }],
    [
      'a malformed modifier id',
      { ...valid, items: [{ productId: P, quantity: 1, modifierIds: ['x'] }] },
    ],
    [
      '51 lines',
      { ...valid, items: Array.from({ length: 51 }, () => ({ productId: P, quantity: 1 })) },
    ],
    ['a note that is too long', { ...valid, guestNote: 'x'.repeat(281) }],
    ['an empty note', { ...valid, guestNote: '   ' }],
    ['a control character in the note', { ...valid, guestNote: 'a\u0007b' }],
  ])('refuses %s', (_name, body) => {
    expect(createOrderSchema.safeParse(body).success).toBe(false);
  });
});

describe('idempotencyKeySchema', () => {
  it('is a UUID', () => {
    expect(idempotencyKeySchema.safeParse(P).success).toBe(true);
    for (const key of ['', 'abc', P.toUpperCase(), `${P}x`, 'a'.repeat(36)]) {
      expect(idempotencyKeySchema.safeParse(key).success).toBe(false);
    }
  });
});

describe('transitionOrderSchema', () => {
  it('accepts a target status and an optional reason', () => {
    expect(transitionOrderSchema.parse({ to: 'CONFIRMED' })).toEqual({ to: 'CONFIRMED' });
    expect(transitionOrderSchema.parse({ to: 'CANCELLED', reason: ' Nema mlijeka ' })).toEqual({
      to: 'CANCELLED',
      reason: 'Nema mlijeka',
    });
  });

  it('accepts every reason code the guest may be told (A-201)', () => {
    for (const reasonCode of CANCEL_REASON_CODES) {
      expect(transitionOrderSchema.parse({ to: 'CANCELLED', reasonCode })).toEqual({
        to: 'CANCELLED',
        reasonCode,
      });
    }
  });

  it.each([
    ['PENDING (an order is born pending)', { to: 'PENDING' }],
    ['an unknown status', { to: 'PAID' }],
    ['lower case', { to: 'confirmed' }],
    ['a reason that is too short', { to: 'CANCELLED', reason: 'x' }],
    ['an unknown reason code', { to: 'CANCELLED', reasonCode: 'KITCHEN_CLOSED' }],
    ['a reason code in lower case', { to: 'CANCELLED', reasonCode: 'sold_out' }],
    ['a version in the body', { to: 'CONFIRMED', version: 1 }],
  ])('refuses %s', (_name, body) => {
    expect(transitionOrderSchema.safeParse(body).success).toBe(false);
  });
});

describe('listOrdersQuerySchema', () => {
  it('parses statuses, active, a business date and a table', () => {
    expect(
      listOrdersQuerySchema.parse({
        status: 'PENDING,CONFIRMED',
        active: 'true',
        businessDate: '2026-10-06',
        tableId: P,
        limit: '10',
      }),
    ).toEqual({
      status: ['PENDING', 'CONFIRMED'],
      active: true,
      businessDate: '2026-10-06',
      tableId: P,
      limit: 10,
    });
  });

  it.each([
    { status: 'PAID' },
    { status: '' },
    { active: 'yes' },
    { businessDate: '2026-02-30' },
    { businessDate: '06.10.2026' },
    { tableId: 'x' },
    { venueId: P },
  ])('refuses %j', (query) => {
    expect(listOrdersQuerySchema.safeParse(query).success).toBe(false);
  });
});
