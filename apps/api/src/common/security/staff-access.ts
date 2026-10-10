import type { TransactionClient } from '@tableflow/database';
import { type Permission, hasPermission } from '@tableflow/shared';
import type { Role } from '@tableflow/types';
import { AppError } from '../errors/app-error.ts';
import type { StaffPrincipal } from '../http/request-context.ts';

/**
 * Re-checks, INSIDE the transaction that is about to change venue data, that
 * the acting member still holds the permission the request was authorised
 * with. PolicyGuard decided a moment earlier, outside any transaction; if the
 * member was demoted, disabled or removed in between, the stale decision must
 * not be good for one last privileged action.
 *
 * The venue row is locked first, so this transaction and a membership change
 * of the same venue (which takes the row FOR UPDATE) cannot interleave:
 *   - `share`:     for ordinary changes. Any number of them run together.
 *   - `exclusive`: when the transaction also needs to serialise against other
 *                  changes of the venue (e.g. to count against a limit).
 *
 * LOCK ORDER, everywhere: the venue row first, then a table row. Call this
 * before taking any other row lock.
 *
 * Returns the member's CURRENT role, for decisions that depend on it.
 */
export async function assertStillPermitted(
  tx: TransactionClient,
  principal: StaffPrincipal,
  permission: Permission,
  lock: 'share' | 'exclusive' = 'share',
): Promise<Role> {
  if (lock === 'exclusive') {
    await tx.$queryRaw`SELECT 1 FROM venues WHERE id = ${principal.venueId}::uuid FOR NO KEY UPDATE`;
  } else {
    await tx.$queryRaw`SELECT 1 FROM venues WHERE id = ${principal.venueId}::uuid FOR SHARE`;
  }
  const actor = await tx.venueMember.findFirst({
    where: {
      id: principal.memberId,
      venueId: principal.venueId,
      userId: principal.userId,
      status: 'ACTIVE',
      deletedAt: null,
    },
    select: { role: true },
  });
  if (actor === null || !hasPermission(actor.role, permission)) {
    throw new AppError('FORBIDDEN', { details: { reason: 'membership_changed' } });
  }
  // The role as it is now (it may have changed since the request was authorised).
  return actor.role;
}
