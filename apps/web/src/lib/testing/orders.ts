import type { StaffOrder } from '../api.ts';

let counter = 0;

/** A staff order as the API returns it, with overridable fields. */
export function order(overrides: Partial<StaffOrder> = {}): StaffOrder {
  counter += 1;
  const id = overrides.id ?? `0192f000-0000-7000-8000-${String(counter).padStart(12, '0')}`;
  return {
    id,
    number: counter,
    businessDate: '2026-10-10',
    status: 'PENDING',
    version: 0,
    table: { id: '0192f000-0000-7000-8000-ffffffffffff', number: '7', name: null },
    currency: 'EUR',
    totalGross: 320,
    guestNote: null,
    notesRedactedAt: null,
    notesRedactionReason: null,
    cancelReason: null,
    cancelReasonCode: null,
    cancelledFrom: null,
    acknowledgedAt: null,
    acknowledgedBy: null,
    escalatedAt: null,
    createdAt: '2026-10-10T18:00:00.000Z',
    updatedAt: '2026-10-10T18:00:00.000Z',
    items: [],
    allowedTransitions: ['CONFIRMED', 'CANCELLED'],
    ...overrides,
  };
}
