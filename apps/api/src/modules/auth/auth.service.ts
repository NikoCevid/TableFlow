import { Inject, Injectable } from '@nestjs/common';
import { DB_ERROR_CODES, type TransactionClient, sqlStateOf } from '@tableflow/database';
import {
  LOGIN_LOCK_MINUTES,
  MAX_FAILED_LOGINS,
  PASSWORD_RESET_TTL_MINUTES,
  type Permission,
  permissionsForRoles,
  uuidv7,
} from '@tableflow/shared';
import type { MfaState, Role, UiLocale, VenueStatus } from '@tableflow/types';
import type {
  AcceptInvitationInput,
  ChangePasswordInput,
  LoginInput,
  ResetPasswordInput,
  MfaDisableInput,
} from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import { generateOpaqueToken, sha256Hex } from '../../common/security/tokens.ts';
import { CLOCK } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { BackgroundTasks } from '../../infra/background-tasks.service.ts';
import { Db, type InvitationRow } from '../../infra/db/db.service.ts';
import { Mailer } from '../../infra/email/mailer.service.ts';
import { SecurityNotices } from './security-notices.service.ts';
import { MfaService } from './mfa.service.ts';
import { PasswordService } from './password.service.ts';
import { RealtimeService } from '../realtime/realtime.service.ts';
import { type CreatedSession, SessionService } from './session.service.ts';

export interface MembershipView {
  readonly venueId: string;
  readonly venueName: string;
  readonly venueStatus: VenueStatus;
  readonly memberId: string;
  /** Every role of the membership (A-213 B16). */
  readonly roles: readonly Role[];
  /** The union of the roles' permissions; for hiding controls only. The server re-checks every permission. */
  readonly permissions: readonly Permission[];
}

export interface MeView {
  readonly user: {
    readonly id: string;
    readonly email: string;
    readonly name: string;
    readonly isPlatformAdmin: boolean;
    /** The language they chose for the interface and their e-mails (A-216). */
    readonly locale: UiLocale;
  };
  readonly mfa: {
    readonly state: MfaState;
    readonly enrolled: boolean;
    readonly required: boolean;
  };
  /** Empty while the second factor is pending. */
  readonly memberships: readonly MembershipView[];
}

export interface AuthenticatedResult {
  readonly session: CreatedSession;
  readonly me: MeView;
}

type LoginFailureReason =
  | 'unknown_user'
  | 'no_credentials'
  | 'disabled'
  | 'locked'
  | 'bad_password'
  | 'credentials_changed';

/** Matches no user: used where a statement must run although there is no account. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

@Injectable()
export class AuthService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(PasswordService) private readonly passwords: PasswordService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Mailer) private readonly mailer: Mailer,
    @Inject(BackgroundTasks) private readonly background: BackgroundTasks,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
    @Inject(MfaService) private readonly mfa: MfaService,
    @Inject(SecurityNotices) private readonly notices: SecurityNotices,
  ) {}

  // ---------------------------------------------------------------------------
  // Login / logout / me
  // ---------------------------------------------------------------------------

  /**
   * The answer is the SAME (`INVALID_CREDENTIALS`) for an unknown e-mail, a
   * wrong password, a locked account and a disabled account. Every attempt
   * performs exactly one Argon2 verification and the same database statements,
   * so neither the response nor its timing reveals whether an account exists.
   *
   * An attempt is RESERVED (counted) before the password is evaluated, so a
   * burst of parallel guesses cannot get more than MAX_FAILED_LOGINS evaluated.
   */
  async login(input: LoginInput, meta: RequestMeta): Promise<AuthenticatedResult> {
    const now = this.clock.now();
    const user = await this.db.findUserByEmail(input.email);
    const eligible = user !== undefined && user.password_hash !== null && user.status === 'ACTIVE';
    const attempt = await this.reserveAttempt(eligible ? user.user_id : undefined, now);

    let passwordMatches = false;
    if (attempt === undefined) await this.passwords.verifyDummy(input.password);
    else passwordMatches = await this.passwords.verify(attempt.passwordHash, input.password);

    const failure = ((): LoginFailureReason | undefined => {
      if (user === undefined) return 'unknown_user';
      if (user.password_hash === null) return 'no_credentials';
      if (user.status !== 'ACTIVE') return 'disabled';
      if (attempt === undefined) return 'locked';
      if (!passwordMatches) return 'bad_password';
      return undefined;
    })();

    if (user === undefined || attempt === undefined || failure !== undefined) {
      await this.recordLoginFailure(
        user?.user_id,
        failure ?? 'unknown_user',
        attempt?.lockedNow ?? false,
        meta,
      );
      throw new AppError('INVALID_CREDENTIALS');
    }

    const rehash = this.passwords.needsRehash(attempt.passwordHash)
      ? await this.passwords.hash(input.password)
      : undefined;

    const session = await this.db.run({ userId: user.user_id }, async (tx) => {
      // Guarded on the hash that was just verified: if the password was changed
      // or reset while Argon2 was running, this login must not produce a
      // session (a reset revokes every session, including one about to exist).
      const cleared = await tx.userCredential.updateMany({
        where: { userId: user.user_id, passwordHash: attempt.passwordHash },
        data: {
          failedAttempts: 0,
          lockedUntil: null,
          ...(rehash === undefined ? {} : { passwordHash: rehash }),
        },
      });
      if (cleared.count !== 1) return undefined;

      const created = await this.sessions.create(tx, user.user_id, meta, {
        platformAdmin: user.is_platform_admin,
      });
      // A-204: an OWNER is told of a sign-in from a new device.
      if (await this.notices.isNewDevice(tx, user.user_id, created.sessionId, meta, now)) {
        await this.notices.enqueue(tx, user.user_id, 'NEW_DEVICE', meta, now);
      }
      await this.audit.record(tx, {
        actorType: 'STAFF',
        actorUserId: user.user_id,
        action: 'auth.login_succeeded',
        entityType: 'user',
        entityId: user.user_id,
        meta,
      });
      return created;
    });
    if (session === undefined) {
      await this.recordLoginFailure(user.user_id, 'credentials_changed', false, meta);
      throw new AppError('INVALID_CREDENTIALS');
    }
    this.notices.deliverSoon();

    return { session, me: await this.meForToken(session.token) };
  }

  /**
   * Counts one password attempt for the user and returns the hash to verify,
   * or undefined when no attempt may be made (account locked, or no such
   * eligible account).
   *
   * One atomic UPDATE: of N concurrent attempts at most MAX_FAILED_LOGINS get a
   * reservation, the rest find the account locked. A success resets the count;
   * a lock that has expired starts a fresh one.
   *
   * It runs (matching no row) even when there is nothing to reserve, so the
   * database work of a login does not depend on whether the account exists.
   */
  private async reserveAttempt(
    userId: string | undefined,
    now: Date,
  ): Promise<{ passwordHash: string; lockedNow: boolean } | undefined> {
    const subject = userId ?? NIL_UUID;
    const lockUntil = new Date(now.getTime() + LOGIN_LOCK_MINUTES * 60_000);
    const rows = await this.db.run(
      { userId: subject },
      (tx) =>
        tx.$queryRaw<{ password_hash: string; locked_until: Date | null }[]>`
        UPDATE user_credentials
           SET failed_attempts = CASE WHEN locked_until IS NOT NULL THEN 1 ELSE failed_attempts + 1 END,
               locked_until = CASE WHEN locked_until IS NULL AND failed_attempts + 1 >= ${MAX_FAILED_LOGINS}
                                   THEN ${lockUntil}::timestamptz ELSE NULL END
         WHERE user_id = ${subject}::uuid
           AND (locked_until IS NULL OR locked_until <= ${now}::timestamptz)
        RETURNING password_hash, locked_until`,
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    return { passwordHash: row.password_hash, lockedNow: row.locked_until !== null };
  }

  private async recordLoginFailure(
    userId: string | undefined,
    reason: LoginFailureReason,
    lockedNow: boolean,
    meta: RequestMeta,
  ): Promise<void> {
    await this.db.run(userId === undefined ? {} : { userId }, (tx) =>
      this.audit.record(tx, {
        actorType: userId === undefined ? 'SYSTEM' : 'STAFF',
        actorUserId: userId ?? null,
        action: 'auth.login_failed',
        entityType: 'user',
        entityId: userId ?? null,
        after: { reason, ...(lockedNow ? { account_locked: true } : {}) },
        meta,
      }),
    );
  }

  async logout(session: SessionContext, meta: RequestMeta): Promise<void> {
    await this.db.run({ userId: session.userId }, async (tx) => {
      await this.sessions.revoke(tx, session.sessionId, 'logout');
      await this.audit.record(tx, {
        actorType: 'STAFF',
        actorUserId: session.userId,
        action: 'auth.logout',
        entityType: 'user',
        entityId: session.userId,
        meta,
      });
    });
    // After the commit: the session's open realtime connections end now.
    this.realtime.endStaffSession(session.sessionId);
  }

  async me(session: SessionContext): Promise<MeView> {
    const mfaSatisfied = session.mfaState === 'NOT_REQUIRED' || session.mfaState === 'VERIFIED';
    const [memberships, locale] = await Promise.all([
      mfaSatisfied ? this.memberships(session.userId) : [],
      this.db.localeOfUser(session.userId),
    ]);
    return {
      user: {
        id: session.userId,
        email: session.email,
        name: session.name,
        isPlatformAdmin: session.isPlatformAdmin,
        locale,
      },
      mfa: {
        state: session.mfaState,
        enrolled: session.mfaEnrolled,
        required: session.mfaRequired,
      },
      memberships,
    };
  }

  /** Row Level Security lets a person change only their own row. */
  async setLocale(session: SessionContext, locale: UiLocale): Promise<void> {
    await this.db.run({ userId: session.userId }, (tx) =>
      tx.user.updateMany({ where: { id: session.userId }, data: { locale } }),
    );
  }

  /** Active memberships of the user, with their roles and the union of their permissions. */
  async memberships(userId: string): Promise<MembershipView[]> {
    const rows = await this.db.run({ userId }, (tx) =>
      tx.venueMember.findMany({
        where: { userId, status: 'ACTIVE', deletedAt: null },
        select: {
          id: true,
          roles: true,
          venueId: true,
          venue: { select: { name: true, status: true } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    );
    return rows.map((row) => ({
      venueId: row.venueId,
      venueName: row.venue.name,
      venueStatus: row.venue.status,
      memberId: row.id,
      roles: row.roles,
      permissions: permissionsForRoles(row.roles),
    }));
  }

  private async meForToken(token: unknown): Promise<MeView> {
    const resolution = await this.sessions.resolve(token);
    if (!resolution.ok) throw new AppError('UNAUTHENTICATED');
    return this.me(resolution.session);
  }

  // ---------------------------------------------------------------------------
  // Passwords
  // ---------------------------------------------------------------------------

  /**
   * Changes the password and signs out every OTHER session of the user.
   *
   * A wrong current password counts against the same lockout as a failed login
   * (a stolen session must not become an unlimited password oracle).
   */
  async changePassword(
    session: SessionContext,
    input: ChangePasswordInput,
    meta: RequestMeta,
  ): Promise<void> {
    // Before anything is counted: a rejected NEW password is not a failed attempt.
    this.passwords.assertPolicy(input.newPassword, session.email);

    const attempt = await this.checkCurrentPassword(
      session,
      input.currentPassword,
      'auth.password_change_failed',
      meta,
    );

    const passwordHash = await this.passwords.hash(input.newPassword);

    const changed = await this.db.run({ userId: session.userId }, async (tx) => {
      // The hash is written BEFORE the sessions are revoked, and only if it is
      // still the one that was verified (see login for the other half).
      const updated = await tx.userCredential.updateMany({
        where: { userId: session.userId, passwordHash: attempt.passwordHash },
        data: {
          passwordHash,
          passwordChangedAt: this.clock.now(),
          failedAttempts: 0,
          lockedUntil: null,
        },
      });
      if (updated.count !== 1) return false;

      const revoked = await this.sessions.revokeAll(
        tx,
        session.userId,
        'password_changed',
        session.sessionId,
      );
      await this.audit.record(tx, {
        actorType: 'STAFF',
        actorUserId: session.userId,
        action: 'auth.password_changed',
        entityType: 'user',
        entityId: session.userId,
        after: { other_sessions_revoked: revoked },
        meta,
      });
      await this.notices.enqueue(tx, session.userId, 'PASSWORD_CHANGED', meta, this.clock.now());
      return true;
    });
    // Changed by a concurrent request in the meantime: the verified password is no longer current.
    if (!changed) throw new AppError('INVALID_CREDENTIALS');
    this.notices.deliverSoon();
    this.realtime.endUserSessions(session.userId, session.sessionId);
  }

  /**
   * Turns the person's own optional second factor off (A-192): the password
   * first (counted like a sign-in), then a current code; every other session
   * ends. A platform administrator's factor is required and stays (409).
   */
  async disableMfa(
    session: SessionContext,
    input: MfaDisableInput,
    meta: RequestMeta,
  ): Promise<void> {
    if (session.mfaRequired) {
      throw new AppError('CONFLICT', { details: { reason: 'mfa_required_for_account' } });
    }
    await this.checkCurrentPassword(session, input.password, 'auth.mfa_disable_failed', meta);
    await this.mfa.disable(session, input.code, meta);
    this.realtime.endUserSessions(session.userId, session.sessionId);
  }

  /**
   * The signed-in person's current password, counted against the same lock as
   * a sign-in. A failure is audited under `failedAction` and answers
   * INVALID_CREDENTIALS; success answers the verified hash.
   */
  private async checkCurrentPassword(
    session: SessionContext,
    password: string,
    failedAction: 'auth.password_change_failed' | 'auth.mfa_disable_failed',
    meta: RequestMeta,
  ): Promise<{ passwordHash: string; lockedNow: boolean }> {
    const attempt = await this.reserveAttempt(session.userId, this.clock.now());
    const currentOk =
      attempt === undefined
        ? (await this.passwords.verifyDummy(password), false)
        : await this.passwords.verify(attempt.passwordHash, password);
    if (attempt === undefined || !currentOk) {
      await this.db.run({ userId: session.userId }, (tx) =>
        this.audit.record(tx, {
          actorType: 'STAFF',
          actorUserId: session.userId,
          action: failedAction,
          entityType: 'user',
          entityId: session.userId,
          after: {
            reason: attempt === undefined ? 'locked' : 'bad_password',
            ...(attempt?.lockedNow === true ? { account_locked: true } : {}),
          },
          meta,
        }),
      );
      throw new AppError('INVALID_CREDENTIALS');
    }
    return attempt;
  }

  /**
   * Always succeeds from the caller's point of view (the controller answers
   * 202 before this even runs), so it cannot be used to discover accounts.
   */
  requestPasswordReset(email: string, meta: RequestMeta): void {
    this.background.run('password_reset_request', async () => {
      const user = await this.db.findUserByEmail(email);
      if (user?.status !== 'ACTIVE' || user.password_hash === null) return;

      const token = generateOpaqueToken();
      const now = this.clock.now();
      await this.db.run({ userId: user.user_id }, async (tx) => {
        // Only the newest link works: older unused tokens are retired.
        await tx.passwordResetToken.updateMany({
          where: { userId: user.user_id, usedAt: null },
          data: { usedAt: now },
        });
        await tx.passwordResetToken.createMany({
          data: [
            {
              id: uuidv7(),
              userId: user.user_id,
              tokenHash: sha256Hex(token),
              createdAt: now,
              expiresAt: new Date(now.getTime() + PASSWORD_RESET_TTL_MINUTES * 60_000),
            },
          ],
        });
        await this.audit.record(tx, {
          actorType: 'STAFF',
          actorUserId: user.user_id,
          action: 'auth.password_reset_requested',
          entityType: 'user',
          entityId: user.user_id,
          meta,
        });
      });
      await this.mailer.sendPasswordReset(user.email, token);
    });
  }

  /**
   * Completes a reset. The policy is checked BEFORE the token is consumed, and
   * the e-mail-dependent rule inside the same transaction, so a rejected
   * password never burns the link. Every session of the user is revoked.
   */
  async resetPassword(input: ResetPasswordInput, meta: RequestMeta): Promise<void> {
    this.passwords.assertPolicy(input.newPassword);
    const passwordHash = await this.passwords.hash(input.newPassword);

    const resetUserId = await this.db.runLate(async (tx, setContext) => {
      const userId = await this.db.consumeResetToken(tx, sha256Hex(input.token));
      if (userId === undefined) throw new AppError('TOKEN_INVALID');
      await setContext({ userId });

      const user = await tx.user.findUnique({ where: { id: userId } });
      if (user?.status !== 'ACTIVE' || user.deletedAt !== null) throw new AppError('TOKEN_INVALID');
      // Rolls the whole transaction back, including the token consumption.
      this.passwords.assertPolicy(input.newPassword, user.email);

      // Hash first, sessions second. The row lock taken here makes a login that
      // is finishing with the old password either commit before this statement
      // (its session is then revoked below) or fail its own guarded update.
      await tx.userCredential.updateMany({
        where: { userId },
        data: {
          passwordHash,
          passwordChangedAt: this.clock.now(),
          failedAttempts: 0,
          lockedUntil: null,
        },
      });
      const revoked = await this.sessions.revokeAll(tx, userId, 'password_reset');
      await this.audit.record(tx, {
        actorType: 'STAFF',
        actorUserId: userId,
        action: 'auth.password_reset_completed',
        entityType: 'user',
        entityId: userId,
        after: { sessions_revoked: revoked },
        meta,
      });
      await this.notices.enqueue(tx, userId, 'PASSWORD_CHANGED', meta, this.clock.now());
      return userId;
    });
    this.notices.deliverSoon();
    this.realtime.endUserSessions(resetUserId);
  }

  // ---------------------------------------------------------------------------
  // Invitations
  // ---------------------------------------------------------------------------

  /** What a usable invitation offers: venue name, roles, until when; INVITATION_INVALID otherwise. */
  async previewInvitation(token: string): Promise<{
    venueName: string;
    roles: readonly Role[];
    expiresAt: Date;
  }> {
    const invitation = await this.usableInvitation(token);
    return {
      venueName: invitation.venue_name,
      roles: invitation.roles,
      expiresAt: invitation.expires_at,
    };
  }

  private async usableInvitation(token: string): Promise<InvitationRow> {
    const invitation = await this.db.resolveInvitation(sha256Hex(token));
    // One answer for unknown, used, revoked and expired invitations.
    if (invitation === undefined) throw new AppError('INVITATION_INVALID');
    const usable =
      invitation.accepted_at === null &&
      invitation.revoked_at === null &&
      invitation.expires_at > this.clock.now() &&
      invitation.venue_status === 'ACTIVE';
    if (!usable) throw new AppError('INVITATION_INVALID');
    return invitation;
  }

  /**
   * Claims the invitation and creates the membership. The claim is a guarded
   * UPDATE, so of two simultaneous acceptances exactly one proceeds; the other
   * rolls back completely.
   */
  private async claimInvitation(
    tx: TransactionClient,
    invitation: InvitationRow,
    userId: string,
    meta: RequestMeta,
  ): Promise<void> {
    const now = this.clock.now();
    const claimed = await tx.venueInvitation.updateMany({
      where: {
        id: invitation.invitation_id,
        acceptedAt: null,
        revokedAt: null,
        expiresAt: { gt: now },
      },
      data: { acceptedAt: now, acceptedByUserId: userId },
    });
    if (claimed.count !== 1) throw new AppError('INVITATION_INVALID');

    const existing = await tx.venueMember.findFirst({
      where: { venueId: invitation.venue_id, userId, deletedAt: null },
      select: { id: true },
    });
    if (existing !== null) throw new AppError('ALREADY_MEMBER');

    const memberId = uuidv7();
    await tx.venueMember.createMany({
      data: [{ id: memberId, venueId: invitation.venue_id, userId, roles: [...invitation.roles] }],
    });
    await this.audit.record(tx, {
      venueId: invitation.venue_id,
      actorType: 'STAFF',
      actorUserId: userId,
      action: 'invitation.accepted',
      entityType: 'venue_member',
      entityId: memberId,
      after: { roles: invitation.roles, invitation_id: invitation.invitation_id },
      meta,
    });
  }

  /** Accepts an invitation as a NEW user: creates the account, the membership and a session. */
  async acceptInvitation(
    input: AcceptInvitationInput,
    meta: RequestMeta,
  ): Promise<AuthenticatedResult> {
    const invitation = await this.usableInvitation(input.token);
    this.passwords.assertPolicy(input.password, invitation.email);
    const passwordHash = await this.passwords.hash(input.password);
    const userId = uuidv7();

    let session: CreatedSession;
    try {
      session = await this.db.run({ venueId: invitation.venue_id, userId }, async (tx) => {
        await this.db.createUser(tx, {
          id: userId,
          email: invitation.email,
          name: input.name,
          passwordHash,
        });
        await this.claimInvitation(tx, invitation, userId, meta);
        return this.sessions.create(tx, userId, meta);
      });
    } catch (error) {
      // The only unique constraint this transaction can hit is the e-mail.
      if (sqlStateOf(error) === DB_ERROR_CODES.UNIQUE_VIOLATION)
        throw new AppError('USER_EXISTS', { cause: error });
      throw error;
    }
    return { session, me: await this.meForToken(session.token) };
  }

  /** Accepts an invitation as the signed-in user. The invitation must be addressed to their e-mail. */
  async acceptInvitationAsExistingUser(
    session: SessionContext,
    sessionToken: unknown,
    token: string,
    meta: RequestMeta,
  ): Promise<MeView> {
    const invitation = await this.usableInvitation(token);
    // Same answer as for an unknown token: do not confirm that it exists for someone else.
    if (invitation.email !== session.email) throw new AppError('INVITATION_INVALID');
    // A-195: a platform administrator is never a member of a venue. Refused
    // with the answer of an unusable invitation, which stays as it was. The
    // audit entry belongs to no venue, so the venue's staff never learn from
    // it who is a platform administrator; it names only the invitation.
    if (session.isPlatformAdmin) {
      await this.db.run({ userId: session.userId }, (tx) =>
        this.audit.record(tx, {
          actorType: 'PLATFORM',
          actorUserId: session.userId,
          action: 'invitation.accept_rejected_platform_admin',
          entityType: 'venue_invitation',
          entityId: invitation.invitation_id,
          meta,
        }),
      );
      throw new AppError('INVITATION_INVALID');
    }

    try {
      await this.db.run({ venueId: invitation.venue_id, userId: session.userId }, (tx) =>
        this.claimInvitation(tx, invitation, session.userId, meta),
      );
    } catch (error) {
      // The database's backstop (A-195): the account became a platform
      // administrator after its session was resolved.
      if (sqlStateOf(error) === DB_ERROR_CODES.PLATFORM_ADMIN_MEMBERSHIP) {
        throw new AppError('INVITATION_INVALID', { cause: error });
      }
      throw error;
    }
    // Resolved again: the new role may demand a second factor this session
    // does not have yet, and the answer must say so (and list nothing).
    return this.meForToken(sessionToken);
  }
}
