import type { PrismaClient } from './generated/prisma/client.ts';
import type { TransactionClient } from './client.ts';

/**
 * Who a transaction runs for. Values come from the AUTHENTICATED principal
 * (session, membership, guest session), never from a request body or URL
 * taken at face value.
 */
export interface TenantContext {
  /** Venue the transaction is scoped to. Omit for user-scoped work (e.g. "my venues"). */
  readonly venueId?: string | null;
  /** Authenticated staff user. Omit for guest and system work. */
  readonly userId?: string | null;
}

export interface TenantTransactionOptions {
  readonly maxWaitMs?: number;
  readonly timeoutMs?: number;
  /**
   * `snapshot`: REPEATABLE READ. Every statement of the transaction sees the
   * database as it was at its first statement. For reads that assemble one
   * answer from several queries (a whole menu) and must not mix two states.
   * Default: the database default (READ COMMITTED).
   */
  readonly isolation?: 'snapshot';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class InvalidTenantContextError extends Error {
  constructor(field: 'venueId' | 'userId') {
    // The offending value is intentionally not included.
    super(`Tenant context ${field} is not a UUID`);
    this.name = 'InvalidTenantContextError';
  }
}

function normalise(field: 'venueId' | 'userId', value: string | null | undefined): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || !UUID.test(value)) throw new InvalidTenantContextError(field);
  return value.toLowerCase();
}

/**
 * Sets (or replaces) the context of an ALREADY OPEN transaction.
 *
 * Only for flows where the principal becomes known inside the transaction,
 * e.g. a password reset: the token is consumed first and only then is the
 * user known. Everything else uses withTenantContext().
 */
export async function setTenantContext(
  tx: TransactionClient,
  context: TenantContext,
): Promise<void> {
  const venueId = normalise('venueId', context.venueId);
  const userId = normalise('userId', context.userId);
  await tx.$queryRaw`SELECT set_config('app.venue_id', ${venueId}, true), set_config('app.user_id', ${userId}, true)`;
}

/**
 * Runs `fn` in ONE transaction with the Row Level Security context set.
 *
 * `set_config(name, value, true)` is transaction-local: the context cannot leak
 * to the next user of a pooled connection and it works behind PgBouncer in
 * transaction mode. A missing id is set to the empty string, which the
 * database treats as "no context" (nothing visible).
 */
export async function withTenantContext<T>(
  prisma: PrismaClient,
  context: TenantContext,
  fn: (tx: TransactionClient) => Promise<T>,
  options: TenantTransactionOptions = {},
): Promise<T> {
  // Validate before opening a transaction: a malformed id never reaches the database.
  normalise('venueId', context.venueId);
  normalise('userId', context.userId);

  return prisma.$transaction(
    async (tx) => {
      await setTenantContext(tx, context);
      return fn(tx);
    },
    {
      ...(options.maxWaitMs === undefined ? {} : { maxWait: options.maxWaitMs }),
      ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
      ...(options.isolation === 'snapshot' ? { isolationLevel: 'RepeatableRead' as const } : {}),
    },
  );
}
