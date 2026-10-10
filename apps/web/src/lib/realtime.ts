/** Why the server refused or ended the connection (an error code of the catalogue). */
export type RealtimeEndCode =
  | 'UNAUTHENTICATED'
  | 'SESSION_EXPIRED'
  | 'MFA_REQUIRED'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'ORIGIN_REJECTED'
  | 'RATE_LIMITED'
  | 'VALIDATION_FAILED';

/** Codes after which reconnecting cannot help: the page must change. */
export const FINAL_CODES: ReadonlySet<string> = new Set([
  'UNAUTHENTICATED',
  'SESSION_EXPIRED',
  'MFA_REQUIRED',
  'NOT_FOUND',
  'FORBIDDEN',
  'ORIGIN_REJECTED',
  'VALIDATION_FAILED',
]);

/** Delay before the n-th manual reconnect after a refused handshake (ms, capped, jittered). */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
  return Math.round(base / 2 + random() * (base / 2));
}
