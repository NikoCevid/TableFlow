import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Prisma, TransactionClient } from '@tableflow/database';
import { uuidv7 } from '@tableflow/shared';
import { AppError } from '../../common/errors/app-error.ts';

/** How long a key is remembered. A retry after that is a new request. */
export const IDEMPOTENCY_TTL_HOURS = 24;

/** JSON with object keys sorted at every level: the same request, the same bytes. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * The stored fingerprint of a request: HMAC-SHA256 of its canonical JSON with
 * IDEMPOTENCY_HASH_SECRET (A-203). A plain hash could be reversed by trying
 * likely requests: a guest's note survives its redaction in the hash. With
 * the key, the hash says nothing without it.
 */
export function requestHash(request: unknown, secret: string): string {
  return createHmac('sha256', secret).update(canonicalJson(request)).digest('hex');
}

/**
 * The format before A-203 (plain SHA-256). Still accepted when comparing, so
 * that a key stored before the deploy replays instead of placing a second
 * order. Such rows expire within IDEMPOTENCY_TTL_HOURS of the deploy; this
 * fallback can go one release later. Never used to store a hash.
 */
export function legacyRequestHash(request: unknown): string {
  return createHash('sha256').update(canonicalJson(request)).digest('hex');
}

function sameHash(stored: string, computed: string): boolean {
  const a = Buffer.from(stored, 'utf8');
  const b = Buffer.from(computed, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface IdempotencyClaim {
  readonly scope: string;
  readonly key: string;
  readonly venueId: string;
  /** The validated request, hashed canonically. */
  readonly request: unknown;
  /** IDEMPOTENCY_HASH_SECRET (A-203). */
  readonly hashSecret: string;
  readonly now: Date;
}

export type IdempotencyOutcome =
  | { readonly kind: 'new'; readonly id: string }
  | { readonly kind: 'replay'; readonly status: number; readonly body: Prisma.JsonValue };

/**
 * Claims an idempotency key inside the caller's transaction.
 *
 *  - `new`:    the key was unused; the caller does the work and calls
 *              `rememberResponse` in the SAME transaction. If the
 *              transaction fails, the claim disappears with it, so a failed
 *              attempt can be retried with the same key.
 *  - `replay`: the same request was completed before; the caller answers with
 *              the stored response and does nothing else.
 *  - the same key with a DIFFERENT request: 422 IDEMPOTENCY_CONFLICT.
 *
 * Two identical requests at once: callers serialise them with a row lock
 * taken BEFORE the claim (placing an order locks the table), so the second
 * one sees the first one's committed row and replays it. The unique index is
 * the backstop: without such a lock the second INSERT waits for the first
 * transaction and then finds its row the same way.
 * Keys are scoped (e.g. per guest session): one client cannot collide with,
 * or probe, another client's keys.
 */
export async function claimIdempotencyKey(
  tx: TransactionClient,
  claim: IdempotencyClaim,
): Promise<IdempotencyOutcome> {
  const hash = requestHash(claim.request, claim.hashSecret);
  const expiresAt = new Date(claim.now.getTime() + IDEMPOTENCY_TTL_HOURS * 3_600_000);
  // An expired key is forgotten, so that the unique index lets it be used again.
  await tx.idempotencyKey.deleteMany({
    where: { scope: claim.scope, key: claim.key, expiresAt: { lte: claim.now } },
  });
  const id = uuidv7();
  const inserted = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO idempotency_keys (id, venue_id, scope, key, request_hash, created_at, expires_at)
    VALUES (${id}::uuid, ${claim.venueId}::uuid, ${claim.scope}, ${claim.key}, ${hash},
            ${claim.now}, ${expiresAt})
    ON CONFLICT (scope, key) DO NOTHING
    RETURNING id`;
  if (inserted.length === 1) return { kind: 'new', id };

  const existing = await tx.idempotencyKey.findFirst({
    where: { scope: claim.scope, key: claim.key },
    select: { requestHash: true, responseStatus: true, responseBody: true },
  });
  if (existing === null) {
    // Inserted and gone again (expired and deleted by someone else): say "try again".
    throw new AppError('CONFLICT', { details: { reason: 'idempotency_key_in_flux' } });
  }
  if (
    !sameHash(existing.requestHash, hash) &&
    !sameHash(existing.requestHash, legacyRequestHash(claim.request))
  ) {
    throw new AppError('IDEMPOTENCY_CONFLICT');
  }
  if (existing.responseStatus === null || existing.responseBody === null) {
    // Only possible if a response was never recorded: never replay a guess.
    throw new AppError('CONFLICT', { details: { reason: 'idempotency_key_in_flux' } });
  }
  return { kind: 'replay', status: existing.responseStatus, body: existing.responseBody };
}

/** Stores the response of a `new` claim, in the same transaction as the work. */
export async function rememberResponse(
  tx: TransactionClient,
  claimId: string,
  response: {
    readonly status: number;
    readonly body: Prisma.InputJsonValue;
    readonly resourceId: string;
  },
): Promise<void> {
  await tx.idempotencyKey.updateMany({
    where: { id: claimId },
    data: {
      responseStatus: response.status,
      responseBody: response.body,
      resourceId: response.resourceId,
    },
  });
}
