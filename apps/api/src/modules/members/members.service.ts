import { Inject, Injectable } from '@nestjs/common';
import { DB_ERROR_CODES, type TransactionClient, sqlStateOf } from '@tableflow/database';
import {
  INVITATION_TTL_DAYS,
  MAX_PENDING_INVITATIONS_PER_VENUE,
  PLATFORM_LINK_TTL_DAYS,
  canManageRole,
  normalizeRoles,
  primaryRole,
  uuidv7,
} from '@tableflow/shared';
import type { MemberStatus, Role } from '@tableflow/types';
import {
  type CreateInvitationInput,
  type LoginLinkInput,
  type UpdateMemberInput,
  requestedRoles,
} from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import {
  type PlatformVenueActor,
  type VenueActor,
  actorTypeOf,
  assertPlatformActorStillAllowed,
} from '../../common/security/staff-access.ts';
import { generateOpaqueToken, sha256Hex } from '../../common/security/tokens.ts';
import { CLOCK } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { BackgroundTasks } from '../../infra/background-tasks.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import { Mailer } from '../../infra/email/mailer.service.ts';
import { RealtimeService } from '../realtime/realtime.service.ts';

export interface MemberView {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  /** The primary role (OWNER, else WAITER), for older readers. */
  readonly role: Role;
  /** Every role of the membership (A-213 B16). */
  readonly roles: readonly Role[];
  readonly status: MemberStatus;
  readonly createdAt: Date;
}

export interface InvitationView {
  readonly id: string;
  readonly email: string;
  readonly role: Role;
  readonly roles: readonly Role[];
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly expired: boolean;
}

/** A link to set a password, shown once (A-189). */
export interface SetupLink {
  readonly url: string;
  readonly expiresAt: Date;
  readonly emailed: boolean;
}

export interface CreatedInvitation extends InvitationView {
  /** Only for a platform administrator's invitation. */
  readonly setupLink: SetupLink | null;
}

interface TargetMember {
  readonly id: string;
  readonly userId: string;
  readonly roles: readonly Role[];
  readonly status: MemberStatus;
}

/**
 * Memberships and invitations of one venue.
 *
 * Rules (all enforced here, on the server):
 *  - nobody changes their own role or status, or removes themselves;
 *  - an actor may only manage roles `canManageRole` allows (no privilege
 *    escalation); since A-213 only the platform holds `member.invite`,
 *    `member.disable` and `member.change_role`, so staff is the platform's;
 *  - a member may hold several roles (A-213 B16); giving and taking away roles
 *    is the platform's alone, and their sockets start over at once;
 *  - the last active OWNER can never be removed, disabled or lose OWNER;
 *  - an invitation is only as good as its issuer's authority: when a member is
 *    removed, disabled or demoted, the pending invitations they could no longer
 *    issue are revoked in the same transaction.
 */
@Injectable()
export class MembersService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Mailer) private readonly mailer: Mailer,
    @Inject(BackgroundTasks) private readonly background: BackgroundTasks,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
  ) {}

  private context(principal: VenueActor) {
    return { venueId: principal.venueId, userId: principal.userId };
  }

  /**
   * Serialises every membership change of the venue by locking the venue row,
   * so "is this the last owner?" cannot be answered concurrently by two
   * transactions that then both remove an owner.
   */
  private async lockVenue(tx: TransactionClient, venueId: string): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM venues WHERE id = ${venueId}::uuid FOR UPDATE`;
  }

  /**
   * The actor's role as it is NOW, read after the venue lock. The principal on
   * the request was resolved before the lock; if the actor was demoted, disabled
   * or removed in the meantime, the stale role must not be used for one last
   * privileged action.
   */
  private async currentRoles(tx: TransactionClient, principal: VenueActor): Promise<Authority> {
    // A platform administrator is never a member (A-188): its authority is the
    // platform's, re-checked here, and it manages every role.
    if ('platform' in principal) {
      await assertPlatformActorStillAllowed(tx, principal);
      return 'PLATFORM';
    }
    const actor = await tx.venueMember.findFirst({
      where: {
        id: principal.memberId,
        venueId: principal.venueId,
        status: 'ACTIVE',
        deletedAt: null,
      },
      select: { roles: true },
    });
    if (actor === null)
      throw new AppError('FORBIDDEN', { details: { reason: 'membership_changed' } });
    return actor.roles;
  }

  async list(principal: VenueActor): Promise<MemberView[]> {
    const rows = await this.db.run(this.context(principal), (tx) =>
      tx.venueMember.findMany({
        where: { venueId: principal.venueId, deletedAt: null },
        select: {
          id: true,
          roles: true,
          status: true,
          createdAt: true,
          user: { select: { id: true, name: true, email: true } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    );
    return rows.map((row) => ({
      id: row.id,
      userId: row.user.id,
      name: row.user.name,
      email: row.user.email,
      role: primaryRole(row.roles),
      roles: row.roles,
      status: row.status,
      createdAt: row.createdAt,
    }));
  }

  // ---------------------------------------------------------------------------
  // Invitations
  // ---------------------------------------------------------------------------

  /**
   * Invites a person (new, or with an account elsewhere: they accept it signed
   * in, the e-mail must match). Nobody joins without accepting. A platform
   * administrator's invitation (A-189) lasts 7 days (A-212) and comes back as a link,
   * shown once and drawn as a QR code; it is mailed only when asked for and the
   * e-mail is set up. Staff invitations last 7 days and are mailed.
   */
  async invite(
    principal: VenueActor,
    input: CreateInvitationInput,
    meta: RequestMeta,
  ): Promise<CreatedInvitation> {
    const token = generateOpaqueToken();
    const now = this.clock.now();
    const platform = 'platform' in principal;
    const expiresAt = new Date(
      now.getTime() +
        (platform ? PLATFORM_LINK_TTL_DAYS * 86_400_000 : INVITATION_TTL_DAYS * 86_400_000),
    );
    const invitationId = uuidv7();
    const roles = normalizeRoles(requestedRoles(input) ?? []);
    if (roles.length === 0) throw new AppError('VALIDATION_FAILED');

    const venueName = await this.db.run(this.context(principal), async (tx) => {
      await this.lockVenue(tx, principal.venueId);
      if (!mayManage(await this.currentRoles(tx, principal), roles)) {
        throw new AppError('FORBIDDEN', { details: { reason: 'role_not_manageable' } });
      }

      const alreadyMember = await tx.venueMember.findFirst({
        where: { venueId: principal.venueId, deletedAt: null, user: { email: input.email } },
        select: { id: true },
      });
      if (alreadyMember !== null) throw new AppError('ALREADY_MEMBER');

      // At most one pending invitation per e-mail: a new one replaces the old.
      await tx.venueInvitation.updateMany({
        where: {
          venueId: principal.venueId,
          email: input.email,
          acceptedAt: null,
          revokedAt: null,
        },
        data: { revokedAt: now },
      });
      // Bounds how much invitation e-mail one venue can have outstanding.
      const pending = await tx.venueInvitation.count({
        where: {
          venueId: principal.venueId,
          acceptedAt: null,
          revokedAt: null,
          expiresAt: { gt: now },
        },
      });
      if (pending >= MAX_PENDING_INVITATIONS_PER_VENUE) {
        throw new AppError('CONFLICT', {
          details: {
            reason: 'too_many_pending_invitations',
            limit: MAX_PENDING_INVITATIONS_PER_VENUE,
          },
        });
      }
      await tx.venueInvitation.createMany({
        data: [
          {
            id: invitationId,
            venueId: principal.venueId,
            email: input.email,
            roles: [...roles],
            tokenHash: sha256Hex(token),
            invitedByUserId: principal.userId,
            createdAt: now,
            expiresAt,
          },
        ],
      });
      // The e-mail address stays out of the append-only audit trail.
      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: 'invitation.created',
        entityType: 'venue_invitation',
        entityId: invitationId,
        after: { roles },
        meta,
      });
      const venue = await tx.venue.findUnique({
        where: { id: principal.venueId },
        select: { name: true },
      });
      return venue?.name ?? '';
    });

    const mail = !platform || (input.sendEmail === true && this.mailer.delivers);
    if (mail) {
      this.background.run('invitation_email', () =>
        this.mailer.sendInvitation(input.email, token, venueName, platform ? 'platform' : 'days'),
      );
    }
    return {
      id: invitationId,
      email: input.email,
      role: primaryRole(roles),
      roles,
      createdAt: now,
      expiresAt,
      expired: false,
      setupLink: platform
        ? { url: this.mailer.invitationLink(token), expiresAt, emailed: mail }
        : null,
    };
  }

  /**
   * "Nova prijava" (A-189): a new single-use link for a member to set their
   * password, 7 days (A-212). Only a platform administrator, only for a person who
   * belongs to no other venue and is not a platform administrator (the database
   * function holds the fence). Older links stop working and every session of
   * the person ends.
   */
  async issueLoginLink(
    actor: PlatformVenueActor,
    memberId: string,
    input: LoginLinkInput,
    meta: RequestMeta,
  ): Promise<SetupLink> {
    const token = generateOpaqueToken();
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + PLATFORM_LINK_TTL_DAYS * 86_400_000);
    let issued: { email: string; venueName: string };
    try {
      issued = await this.db.run(this.context(actor), async (tx) => {
        await this.lockVenue(tx, actor.venueId);
        await assertPlatformActorStillAllowed(tx, actor);
        const userId = await this.db.platformIssueLoginLink(tx, {
          venueId: actor.venueId,
          memberId,
          tokenHash: sha256Hex(token),
          now,
          expiresAt,
        });
        // The token stays out of the audit trail; who issued it, when and for whom do not.
        await this.audit.record(tx, {
          venueId: actor.venueId,
          actorType: 'PLATFORM',
          actorUserId: actor.userId,
          action: 'member.login_link_issued',
          entityType: 'venue_member',
          entityId: memberId,
          after: { expires_at: expiresAt.toISOString(), sessions_ended: true },
          meta,
        });
        const member = await tx.venueMember.findFirst({
          where: { id: memberId, venueId: actor.venueId, userId },
          select: { user: { select: { email: true } }, venue: { select: { name: true } } },
        });
        return { email: member?.user.email ?? '', venueName: member?.venue.name ?? '' };
      });
    } catch (error) {
      const state = sqlStateOf(error);
      if (state === DB_ERROR_CODES.LOGIN_LINK_NO_MEMBER) throw new AppError('NOT_FOUND');
      if (state === DB_ERROR_CODES.LOGIN_LINK_PLATFORM_ADMIN) {
        throw new AppError('CONFLICT', { details: { reason: 'login_link_platform_admin' } });
      }
      if (state === DB_ERROR_CODES.LOGIN_LINK_OTHER_VENUES) {
        throw new AppError('CONFLICT', { details: { reason: 'login_link_other_venues' } });
      }
      throw error;
    }
    // Their open connections start over: every session of theirs has ended.
    this.realtime.endMember(memberId);
    const mail = input.sendEmail === true && this.mailer.delivers && issued.email !== '';
    if (mail) {
      this.background.run('login_link_email', () =>
        this.mailer.sendLoginLink(issued.email, token, issued.venueName),
      );
    }
    return { url: this.mailer.passwordResetLink(token), expiresAt, emailed: mail };
  }

  /** Pending invitations (not accepted, not revoked). The token is never returned. */
  async listInvitations(principal: VenueActor): Promise<InvitationView[]> {
    const now = this.clock.now();
    const rows = await this.db.run(this.context(principal), (tx) =>
      tx.venueInvitation.findMany({
        where: { venueId: principal.venueId, acceptedAt: null, revokedAt: null },
        select: { id: true, email: true, roles: true, createdAt: true, expiresAt: true },
        orderBy: { createdAt: 'desc' },
      }),
    );
    return rows.map((row) => ({
      ...row,
      role: primaryRole(row.roles),
      expired: row.expiresAt <= now,
    }));
  }

  async revokeInvitation(
    principal: VenueActor,
    invitationId: string,
    meta: RequestMeta,
  ): Promise<void> {
    await this.db.run(this.context(principal), async (tx) => {
      await this.lockVenue(tx, principal.venueId);
      const actorRole = await this.currentRoles(tx, principal);
      const invitation = await tx.venueInvitation.findFirst({
        where: { id: invitationId, venueId: principal.venueId },
        select: { id: true, roles: true, acceptedAt: true, revokedAt: true },
      });
      if (invitation === null) throw new AppError('NOT_FOUND');
      if (!mayManage(actorRole, invitation.roles)) {
        throw new AppError('FORBIDDEN', { details: { reason: 'role_not_manageable' } });
      }
      const revoked = await tx.venueInvitation.updateMany({
        where: { id: invitationId, acceptedAt: null, revokedAt: null },
        data: { revokedAt: this.clock.now() },
      });
      if (revoked.count !== 1)
        throw new AppError('CONFLICT', { details: { reason: 'invitation_not_pending' } });

      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: 'invitation.revoked',
        entityType: 'venue_invitation',
        entityId: invitationId,
        before: { roles: invitation.roles },
        meta,
      });
    });
  }

  /**
   * "Pošalji novi link" (A-212): a pending invitation (waiting or expired) is
   * replaced by a new one for the same address and role. The old link stops at
   * once (revoked in the same transaction), the new one lasts as long as a new
   * invitation would and is shown or mailed the same way. One audit entry,
   * `invitation.reissued`, names the invitation it replaces; never the token.
   */
  async reissueInvitation(
    principal: VenueActor,
    invitationId: string,
    input: LoginLinkInput,
    meta: RequestMeta,
  ): Promise<CreatedInvitation> {
    const token = generateOpaqueToken();
    const now = this.clock.now();
    const platform = 'platform' in principal;
    const expiresAt = new Date(
      now.getTime() + (platform ? PLATFORM_LINK_TTL_DAYS : INVITATION_TTL_DAYS) * 86_400_000,
    );
    const newId = uuidv7();

    const issued = await this.db.run(this.context(principal), async (tx) => {
      await this.lockVenue(tx, principal.venueId);
      const actorRole = await this.currentRoles(tx, principal);
      const old = await tx.venueInvitation.findFirst({
        where: { id: invitationId, venueId: principal.venueId },
        select: { id: true, email: true, roles: true },
      });
      if (old === null) throw new AppError('NOT_FOUND');
      if (!mayManage(actorRole, old.roles)) {
        throw new AppError('FORBIDDEN', { details: { reason: 'role_not_manageable' } });
      }
      // Only a pending one: an accepted or revoked invitation is never revived.
      const revoked = await tx.venueInvitation.updateMany({
        where: { id: invitationId, acceptedAt: null, revokedAt: null },
        data: { revokedAt: now },
      });
      if (revoked.count !== 1)
        throw new AppError('CONFLICT', { details: { reason: 'invitation_not_pending' } });
      await tx.venueInvitation.createMany({
        data: [
          {
            id: newId,
            venueId: principal.venueId,
            email: old.email,
            roles: old.roles,
            tokenHash: sha256Hex(token),
            invitedByUserId: principal.userId,
            createdAt: now,
            expiresAt,
          },
        ],
      });
      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: 'invitation.reissued',
        entityType: 'venue_invitation',
        entityId: newId,
        before: { invitation_id: invitationId },
        after: { roles: old.roles, expires_at: expiresAt.toISOString() },
        meta,
      });
      const venue = await tx.venue.findUnique({
        where: { id: principal.venueId },
        select: { name: true },
      });
      return { email: old.email, roles: old.roles, venueName: venue?.name ?? '' };
    });

    const mail = !platform || (input.sendEmail === true && this.mailer.delivers);
    if (mail) {
      this.background.run('invitation_email', () =>
        this.mailer.sendInvitation(
          issued.email,
          token,
          issued.venueName,
          platform ? 'platform' : 'days',
        ),
      );
    }
    return {
      id: newId,
      email: issued.email,
      role: primaryRole(issued.roles),
      roles: issued.roles,
      createdAt: now,
      expiresAt,
      expired: false,
      setupLink: platform
        ? { url: this.mailer.invitationLink(token), expiresAt, emailed: mail }
        : null,
    };
  }

  // ---------------------------------------------------------------------------
  // Members
  // ---------------------------------------------------------------------------

  private async target(
    tx: TransactionClient,
    principal: VenueActor,
    memberId: string,
  ): Promise<TargetMember> {
    const member = await tx.venueMember.findFirst({
      where: { id: memberId, venueId: principal.venueId, deletedAt: null },
      select: { id: true, userId: true, roles: true, status: true },
    });
    if (member === null) throw new AppError('NOT_FOUND');
    return member;
  }

  /**
   * Revokes the pending invitations `issuer` sent that their remaining roles
   * could not send today (`remainingRoles` undefined: they keep no authority at
   * all). Without this, someone about to lose access could leave an invitation
   * behind and return through it, possibly with a higher role than anyone
   * still in the venue would grant.
   */
  private async revokeInvitationsIssuedBy(
    tx: TransactionClient,
    principal: VenueActor,
    issuer: TargetMember,
    remainingRoles: readonly Role[] | undefined,
    meta: RequestMeta,
  ): Promise<void> {
    const pending = await tx.venueInvitation.findMany({
      where: {
        venueId: principal.venueId,
        invitedByUserId: issuer.userId,
        acceptedAt: null,
        revokedAt: null,
      },
      select: { id: true, roles: true },
      orderBy: { id: 'asc' },
    });
    for (const invitation of pending) {
      if (remainingRoles !== undefined && mayManage(remainingRoles, invitation.roles)) continue;
      // Guarded: an acceptance that commits first wins, and is not undone.
      const revoked = await tx.venueInvitation.updateMany({
        where: { id: invitation.id, acceptedAt: null, revokedAt: null },
        data: { revokedAt: this.clock.now() },
      });
      if (revoked.count !== 1) continue;
      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: 'invitation.revoked',
        entityType: 'venue_invitation',
        entityId: invitation.id,
        before: { roles: invitation.roles },
        after: { reason: 'issuer_lost_authority', issuer_member_id: issuer.id },
        meta,
      });
    }
  }

  /**
   * Common gate for every change to a member. `losesOwnership` says whether the
   * change would leave the target without active ownership.
   */
  private async assertMayChange(
    tx: TransactionClient,
    principal: VenueActor,
    actorRole: Authority,
    target: TargetMember,
    losesOwnership: boolean,
  ): Promise<void> {
    const isSelf = target.userId === principal.userId;
    // Authorisation first: someone who may not manage this role learns nothing
    // about the venue's ownership from the answer.
    if (!isSelf && !mayManage(actorRole, target.roles)) {
      throw new AppError('FORBIDDEN', { details: { reason: 'role_not_manageable' } });
    }
    if (losesOwnership && target.roles.includes('OWNER') && target.status === 'ACTIVE') {
      // Members holding OWNER, whatever else they hold (A-213 B16).
      const activeOwners = await tx.venueMember.count({
        where: {
          venueId: principal.venueId,
          roles: { has: 'OWNER' },
          status: 'ACTIVE',
          deletedAt: null,
        },
      });
      if (activeOwners <= 1) throw new AppError('LAST_OWNER');
    }
    if (isSelf) {
      throw new AppError('FORBIDDEN', { details: { reason: 'cannot_change_own_membership' } });
    }
  }

  async update(
    principal: VenueActor,
    memberId: string,
    input: UpdateMemberInput,
    meta: RequestMeta,
  ): Promise<{ id: string; role: Role; roles: readonly Role[]; status: MemberStatus }> {
    const result = await this.db.run(this.context(principal), async (tx) => {
      await this.lockVenue(tx, principal.venueId);
      const actorRoles = await this.currentRoles(tx, principal);
      const target = await this.target(tx, principal, memberId);

      const asked = requestedRoles(input);
      const roles = asked === undefined ? target.roles : normalizeRoles(asked);
      const status = input.status ?? target.status;
      const rolesChange = !sameRoles(roles, target.roles);
      const statusChanges = status !== target.status;

      await this.assertMayChange(
        tx,
        principal,
        actorRoles,
        target,
        !roles.includes('OWNER') || status !== 'ACTIVE',
      );

      if (rolesChange) {
        // Giving and taking away roles is the platform's alone (A-213 B16).
        if (actorRoles !== 'PLATFORM') {
          throw new AppError('FORBIDDEN', {
            details: { required_permission: 'member.change_role' },
          });
        }
        if (roles.length === 0) throw new AppError('VALIDATION_FAILED');
      }
      if (!rolesChange && !statusChanges) {
        return { id: target.id, roles, status, changed: false };
      }

      await tx.venueMember.updateMany({
        where: { id: target.id, deletedAt: null },
        data: { roles: [...roles], status },
      });
      await this.revokeInvitationsIssuedBy(
        tx,
        principal,
        target,
        status === 'ACTIVE' ? roles : undefined,
        meta,
      );

      if (rolesChange) {
        await this.audit.record(tx, {
          venueId: principal.venueId,
          actorType: actorTypeOf(principal),
          actorUserId: principal.userId,
          action: 'member.role_changed',
          entityType: 'venue_member',
          entityId: target.id,
          before: { roles: target.roles },
          after: {
            roles,
            granted: roles.filter((role) => !target.roles.includes(role)),
            revoked: target.roles.filter((role) => !roles.includes(role)),
          },
          meta,
        });
      }
      if (statusChanges) {
        await this.audit.record(tx, {
          venueId: principal.venueId,
          actorType: actorTypeOf(principal),
          actorUserId: principal.userId,
          action: status === 'DISABLED' ? 'member.disabled' : 'member.enabled',
          entityType: 'venue_member',
          entityId: target.id,
          before: { status: target.status },
          after: { status },
          meta,
        });
      }
      return { id: target.id, roles, status, changed: true };
    });
    // After the commit: the member's realtime connections end at once and start
    // over with the new rights (a role taken away is gone from the socket too).
    if (result.changed) this.realtime.endMember(result.id);
    return {
      id: result.id,
      role: primaryRole(result.roles),
      roles: result.roles,
      status: result.status,
    };
  }

  /** Soft delete: the membership row stays for history, the person loses access immediately. */
  async remove(principal: VenueActor, memberId: string, meta: RequestMeta): Promise<void> {
    await this.db.run(this.context(principal), async (tx) => {
      await this.lockVenue(tx, principal.venueId);
      const actorRole = await this.currentRoles(tx, principal);
      const target = await this.target(tx, principal, memberId);
      await this.assertMayChange(tx, principal, actorRole, target, true);

      await tx.venueMember.updateMany({
        where: { id: target.id, deletedAt: null },
        data: { deletedAt: this.clock.now() },
      });
      await this.revokeInvitationsIssuedBy(tx, principal, target, undefined, meta);
      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: 'member.removed',
        entityType: 'venue_member',
        entityId: target.id,
        before: { roles: target.roles, status: target.status },
        meta,
      });
    });
    this.realtime.endMember(memberId);
  }
}

/** Who decides about members: a member's current roles, or the platform (A-188). */
type Authority = readonly Role[] | 'PLATFORM';

/**
 * `canManageRole` for sets: every target role must be one the actor's roles
 * may manage. The platform manages every role (it sets venues up).
 */
function mayManage(authority: Authority, targets: readonly Role[]): boolean {
  if (authority === 'PLATFORM') return true;
  return targets.every((target) => authority.some((role) => canManageRole(role, target)));
}

function sameRoles(a: readonly Role[], b: readonly Role[]): boolean {
  const left = normalizeRoles(a);
  const right = normalizeRoles(b);
  return left.length === right.length && left.every((role, index) => role === right[index]);
}
