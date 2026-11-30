import type { Prisma } from '@tableflow/database';
import { ACCEPTED_ORDER_STATUSES, acceptedVisibleSince } from '@tableflow/shared';

/**
 * The orders still in play (`isOnBoard` of @tableflow/shared, as a filter): the
 * ones that hold a guest session open and protect their table from being
 * deleted. An accepted order stays CONFIRMED for good, so "not finished" would
 * keep them blocked forever.
 */
export function stillInPlay(now: Date): Prisma.OrderWhereInput {
  return {
    OR: [
      { status: 'PENDING' },
      { acknowledgedAt: null, status: { notIn: ['DELIVERED', 'CANCELLED'] } },
      {
        status: { in: [...ACCEPTED_ORDER_STATUSES] },
        updatedAt: { gte: acceptedVisibleSince(now) },
      },
      // A-205 phase 2: a kitchen order is in play until served or cancelled.
      { kitchenFlow: true, status: { in: [...ACCEPTED_ORDER_STATUSES] } },
    ],
  };
}
