import type { TransactionClient } from '@tableflow/database';
import { type Permission, platformMayUse, rolesHavePermission } from '@tableflow/shared';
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
 * Returns the member's CURRENT roles, for decisions that depend on them.
 */
export async function assertStillPermitted(
  tx: TransactionClient,
  principal: StaffPrincipal,
  permission: Permission,
  lock: 'share' | 'exclusive' = 'share',
): Promise<readonly Role[]> {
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
    select: { roles: true },
  });
  if (actor === null || !rolesHavePermission(actor.roles, permission)) {
    throw new AppError('FORBIDDEN', { details: { reason: 'membership_changed' } });
  }
  // The roles as they are now (they may have changed since the request was authorised).
  return actor.roles;
}

/**
 * A platform administrator acting on one venue they are not a member of: its
 * floor plans (A-183) and setting it up within PLATFORM_SETUP_PERMISSIONS
 * (A-188). NEVER a member: there is no membership row, no member id and no
 * role, and no service may treat it as one. Orders, guests, events, analytics
 * and the audit log stay closed.
 */
export interface PlatformVenueActor {
  readonly platform: true;
  readonly userId: string;
  readonly venueId: string;
}

export type VenueActor = StaffPrincipal | PlatformVenueActor;

export function actorTypeOf(actor: VenueActor): 'STAFF' | 'PLATFORM' {
  return 'platform' in actor ? 'PLATFORM' : 'STAFF';
}

/**
 * Whether a platform administrator may still act on this venue, re-checked
 * inside the transaction. Same lock order as `assertStillPermitted`: the venue
 * row first. An unknown venue is 404, one that is not active 403.
 */
export async function assertPlatformActorStillAllowed(
  tx: TransactionClient,
  actor: PlatformVenueActor,
  lock: 'share' | 'exclusive' = 'share',
): Promise<void> {
  const rows =
    lock === 'exclusive'
      ? await tx.$queryRaw<{ status: string }[]>`
          SELECT status FROM venues WHERE id = ${actor.venueId}::uuid FOR NO KEY UPDATE`
      : await tx.$queryRaw<{ status: string }[]>`
          SELECT status FROM venues WHERE id = ${actor.venueId}::uuid FOR SHARE`;
  const venue = rows[0];
  if (venue === undefined) throw new AppError('NOT_FOUND');
  if (venue.status !== 'ACTIVE') {
    throw new AppError('FORBIDDEN', { details: { reason: 'venue_inactive' } });
  }
  const user = await tx.user.findFirst({
    where: { id: actor.userId, isPlatformAdmin: true, status: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (user === null) throw new AppError('FORBIDDEN');
}

/** `assertStillPermitted` for whichever kind of actor. */
export async function assertActorStillPermitted(
  tx: TransactionClient,
  actor: VenueActor,
  permission: Permission,
  lock: 'share' | 'exclusive' = 'share',
): Promise<void> {
  if ('platform' in actor) {
    // Defence in depth: the guard already refused anything outside the set.
    if (!platformMayUse(permission)) throw new AppError('NOT_FOUND');
    await assertPlatformActorStillAllowed(tx, actor, lock);
  } else {
    await assertStillPermitted(tx, actor, permission, lock);
  }
}

/** The fields every audit entry of an actor's change carries: STAFF or PLATFORM. */
export function actorAudit<M>(actor: VenueActor, meta: M) {
  return {
    venueId: actor.venueId,
    actorType: actorTypeOf(actor),
    actorUserId: actor.userId,
    meta,
  };
}
