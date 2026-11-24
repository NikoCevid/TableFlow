import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  legacyRequestHash,
  requestHash,
} from '../../src/infra/idempotency/idempotency.ts';

/**
 * A-203: the stored fingerprint of an idempotent request is an HMAC with
 * IDEMPOTENCY_HASH_SECRET. A plain hash would let anyone who reads the
 * database guess a removed note by trying likely ones.
 */
const SECRET = 'test-idempotency-hash-secret-0123456789abcdef';
const request = (note?: string) => ({
  items: [
    {
      productId: '0192f000-0000-7000-8000-000000000001',
      quantity: 1,
      modifierIds: [],
      ...(note === undefined ? {} : { note }),
    },
  ],
  guestNote: 'Bez šećera',
  expectedTotal: 320,
});

describe('requestHash (A-203)', () => {
  it('the same request gives the same hash, in whatever order its keys come', () => {
    const a = requestHash(request('Alergija na orašaste'), SECRET);
    const reordered = {
      expectedTotal: 320,
      guestNote: 'Bez šećera',
      items: [
        {
          note: 'Alergija na orašaste',
          modifierIds: [],
          quantity: 1,
          productId: '0192f000-0000-7000-8000-000000000001',
        },
      ],
    };
    expect(requestHash(reordered, SECRET)).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('another note gives another hash', () => {
    expect(requestHash(request('Alergija na orašaste'), SECRET)).not.toBe(
      requestHash(request('Alergija na kikiriki'), SECRET),
    );
    expect(requestHash(request('X'), SECRET)).not.toBe(requestHash(request(), SECRET));
  });

  it('cannot be reproduced without the key: it is not the plain SHA-256 of the request', () => {
    const body = request('Alergija na orašaste');
    const plain = createHash('sha256').update(canonicalJson(body)).digest('hex');
    expect(requestHash(body, SECRET)).not.toBe(plain);
    // A guess of the note with the plain hash finds nothing either.
    for (const guess of ['Alergija na orašaste', 'Alergija na kikiriki', 'Bez glutena']) {
      const guessed = createHash('sha256')
        .update(canonicalJson(request(guess)))
        .digest('hex');
      expect(guessed).not.toBe(requestHash(body, SECRET));
    }
    // Another key, another hash.
    expect(requestHash(body, `${SECRET}-other`)).not.toBe(requestHash(body, SECRET));
  });

  it('the old format is the plain SHA-256, kept only to compare rows stored before the deploy', () => {
    const body = request('Bez leda');
    expect(legacyRequestHash(body)).toBe(
      createHash('sha256').update(canonicalJson(body)).digest('hex'),
    );
  });
});
