import { ApiError } from '@tableflow/api-client';
import { conflictReason } from './order-problems.ts';

/** Sends at most this many times, the first one included. */
export const BUSY_ATTEMPTS = 3;
/** Whatever the server asks for, a guest is not left waiting longer than this per try. */
const MAX_WAIT_MS = 5000;
/** So that phones turned away together do not all come back together. */
const SPREAD_MS = 400;

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * "Busy, try again" (409 `busy_try_again`) is the server asking for a moment, not
 * a failure, so the guest never hears of it unless it lasts (A-185). The server
 * created nothing, and an order is sent again with the same Idempotency-Key, so a
 * retry can never make a second one. Every other answer goes straight back.
 */
export async function retryWhileBusy<T>(
  send: () => Promise<T>,
  options: { readonly sleep?: (ms: number) => Promise<void>; readonly spreadMs?: number } = {},
): Promise<T> {
  const sleep = options.sleep ?? wait;
  const spread = options.spreadMs ?? Math.random() * SPREAD_MS;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      if (attempt >= BUSY_ATTEMPTS || conflictReason(error) !== 'busy_try_again') throw error;
      const seconds = error instanceof ApiError ? (error.retryAfterSeconds ?? 1) : 1;
      await sleep(Math.min(seconds * 1000, MAX_WAIT_MS) + spread);
    }
  }
}
