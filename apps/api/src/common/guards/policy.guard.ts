import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Env } from '@tableflow/config';
import { deviceMayUse, hasPermission, platformMayUse } from '@tableflow/shared';
import type { Request, Response } from 'express';
import { Db } from '../../infra/db/db.service.ts';
import type { AppLogger } from '../../infra/logging/logger.ts';
import { AppError } from '../errors/app-error.ts';
import { type SessionContext, requestState } from '../http/request-context.ts';
import { clearDeviceCookie, clearGuestCookie, clearSessionCookie } from '../http/session-cookie.ts';
import {
  ALLOW_DEVICE_KEY,
  ALLOW_PENDING_MFA_KEY,
  POLICY_KEY,
  type Policy,
} from '../security/policies.ts';
import { ENV, LOGGER } from '../tokens.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Authorisation (last guard). DENY BY DEFAULT.
 *
 *  1. A route without a policy is refused (403) and reported as an error.
 *  2. @Public passes.
 *  3. @GuestOnly needs a valid GUEST session (401 otherwise) and nothing else:
 *     a staff session neither helps nor is looked at.
 *  4. Everything else needs a valid staff session (401 otherwise). A guest
 *     session never opens a staff route.
 *  5. While the second factor is pending, only @AllowPendingMfa routes pass
 *     (403 MFA_REQUIRED otherwise).
 *  6. @PlatformAdminOnly needs the platform flag.
 *  7. @RequirePermission needs an ACTIVE membership in :venueId, looked up by
 *     the session's user id:
 *       - not a member (or malformed id)  -> 404, so venue ids cannot be probed;
 *       - member, venue not ACTIVE        -> 403;
 *       - member without the permission   -> 403.
 *     The principal is built from the membership row.
 *  9. A paired kitchen device (A-205 phase 2e) has no staff session. It gets
 *     into a @DeviceOnly route, and into a @RequirePermission route marked
 *     @AllowDevice() when :venueId is ITS venue (404 otherwise) and the
 *     permission is one of DEVICE_PERMISSIONS (403 otherwise). Every other
 *     route answers it 401, as it answers no session. A staff session, when
 *     present, always wins.
 *  8. A platform administrator who is NOT a member gets in only for a
 *     permission of PLATFORM_SETUP_PERMISSIONS (A-188), as a PlatformVenueActor
 *     (never a member); for anything else (orders, guests, events, analytics,
 *     the audit log) the same 404 as anyone outside the venue.
 */
@Injectable()
export class PolicyGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(Db) private readonly db: Db,
    @Inject(ENV) private readonly env: Env,
    @Inject(LOGGER) private readonly logger: AppLogger,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const state = requestState(req);
    const policy = this.reflector.get<Policy | undefined>(POLICY_KEY, context.getHandler());

    if (policy === undefined) {
      this.logger.error(
        {
          request_id: state.requestId,
          handler: `${context.getClass().name}.${context.getHandler().name}`,
        },
        'route has no access policy: denied by default',
      );
      throw new AppError('FORBIDDEN');
    }
    if (policy.kind === 'public') return true;

    if (policy.kind === 'guest') {
      if (state.guest !== undefined) return true;
      if (state.guestProblem !== undefined)
        clearGuestCookie(http.getResponse<Response>(), this.env);
      throw new AppError(state.guestProblem === 'expired' ? 'SESSION_EXPIRED' : 'UNAUTHENTICATED');
    }

    if (policy.kind === 'device') {
      if (state.device !== undefined) {
        state.deviceActor = state.device;
        return true;
      }
      if (state.deviceProblem !== undefined)
        clearDeviceCookie(http.getResponse<Response>(), this.env);
      throw new AppError(state.deviceProblem === 'expired' ? 'SESSION_EXPIRED' : 'UNAUTHENTICATED');
    }

    const session = state.session;
    if (
      session === undefined &&
      policy.kind === 'permission' &&
      this.reflector.get<boolean | undefined>(ALLOW_DEVICE_KEY, context.getHandler()) === true &&
      (state.device !== undefined || state.deviceProblem !== undefined)
    ) {
      const device = state.device;
      if (device === undefined) {
        clearDeviceCookie(http.getResponse<Response>(), this.env);
        throw new AppError(
          state.deviceProblem === 'expired' ? 'SESSION_EXPIRED' : 'UNAUTHENTICATED',
        );
      }
      // The device's venue comes from its session; another one is NOT_FOUND, like for anyone outside it.
      if (req.params.venueId !== device.venueId) throw new AppError('NOT_FOUND');
      if (!deviceMayUse(policy.permission)) throw new AppError('FORBIDDEN');
      state.deviceActor = device;
      return true;
    }
    if (session === undefined) {
      if (state.sessionProblem !== undefined)
        clearSessionCookie(http.getResponse<Response>(), this.env);
      throw new AppError(
        state.sessionProblem === 'expired' ? 'SESSION_EXPIRED' : 'UNAUTHENTICATED',
      );
    }

    const mfaPending =
      session.mfaState === 'VERIFICATION_REQUIRED' || session.mfaState === 'ENROLLMENT_REQUIRED';
    if (
      mfaPending &&
      this.reflector.get<boolean | undefined>(ALLOW_PENDING_MFA_KEY, context.getHandler()) !== true
    ) {
      throw new AppError('MFA_REQUIRED', { details: { mfa_state: session.mfaState } });
    }

    switch (policy.kind) {
      case 'authenticated':
        return true;
      case 'platform_admin':
        if (!session.isPlatformAdmin) throw new AppError('FORBIDDEN');
        return true;
      case 'permission':
        await this.authoriseVenue(req, session, policy.permission);
        return true;
    }
  }

  private async authoriseVenue(
    req: Request,
    session: SessionContext,
    permission: Parameters<typeof hasPermission>[1],
  ): Promise<void> {
    const venueId = req.params.venueId;
    if (typeof venueId !== 'string' || !UUID.test(venueId)) throw new AppError('NOT_FOUND');

    // User-scoped context: RLS shows this user's own memberships and the venues
    // they are an active member of, nothing else.
    const membership = await this.db.run({ userId: session.userId }, (tx) =>
      tx.venueMember.findFirst({
        where: { venueId, userId: session.userId, status: 'ACTIVE', deletedAt: null },
        select: { id: true, role: true, venue: { select: { status: true } } },
      }),
    );
    if (membership === null) {
      if (session.isPlatformAdmin && platformMayUse(permission)) {
        await this.authorisePlatform(req, session, venueId);
        return;
      }
      throw new AppError('NOT_FOUND');
    }
    if (membership.venue.status !== 'ACTIVE') {
      throw new AppError('FORBIDDEN', { details: { reason: 'venue_inactive' } });
    }
    if (!hasPermission(membership.role, permission)) throw new AppError('FORBIDDEN');

    requestState(req).principal = {
      userId: session.userId,
      venueId,
      memberId: membership.id,
      role: membership.role,
    };
  }

  /** The platform's way in (A-188): the venue must exist and be active. */
  private async authorisePlatform(
    req: Request,
    session: SessionContext,
    venueId: string,
  ): Promise<void> {
    // Venue-scoped context: RLS shows this venue's row and nothing else.
    const venue = await this.db.run({ venueId, userId: session.userId }, (tx) =>
      tx.venue.findFirst({ where: { id: venueId }, select: { status: true } }),
    );
    if (venue === null) throw new AppError('NOT_FOUND');
    if (venue.status !== 'ACTIVE') {
      throw new AppError('FORBIDDEN', { details: { reason: 'venue_inactive' } });
    }
    requestState(req).platformActor = { platform: true, userId: session.userId, venueId };
  }
}
