import type { GuestOrderRequest } from '../api.ts';

/**
 * A sent order whose outcome is not known yet (the answer was lost, or the
 * server failed). It is kept, with its Idempotency-Key, until the server has
 * answered for it: sending EXACTLY the same request with the same key again
 * is safe (the server answers with the order it created, if it did, instead
 * of creating another).
 *
 * While a pending order exists, nothing else is sent: a different request
 * first would create a second order whenever the first one did get through.
 */
export interface PendingCheckout {
  readonly key: string;
  readonly fingerprint: string;
  readonly request: GuestOrderRequest;
}

/** Canonical JSON: the same request always gives the same text. */
export function fingerprint(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

export function newPending(request: GuestOrderRequest, key: string): PendingCheckout {
  return { key, fingerprint: fingerprint(request), request };
}

/** Whether the basket still asks for exactly what the pending order asked for. */
export function samePurchase(pending: PendingCheckout, request: GuestOrderRequest): boolean {
  return pending.fingerprint === fingerprint(request);
}

/**
 * How a send ended, for what to keep:
 * - `created`: the server has the order (new, or a replay of the pending one);
 * - `refused`: the server answered with a refusal: nothing was created;
 * - `unknown`: no answer, or a server failure: it may or may not exist.
 */
export type SendOutcome = 'created' | 'refused' | 'unknown';
