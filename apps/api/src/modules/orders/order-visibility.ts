import type { Prisma } from '@tableflow/database';

/**
 * The orders still in play (`isOnBoard` of @tableflow/shared, as a filter): the
 * ones that hold a guest session open and protect their table from being
 * deleted. Waiting, or accepted and not yet delivered ("Dovršeno") or
 * cancelled, however old (A-212 C; until then an accepted order stopped
 * counting 15 minutes after its last change).
 */
export function stillInPlay(): Prisma.OrderWhereInput {
  return { status: { notIn: ['DELIVERED', 'CANCELLED'] } };
}
