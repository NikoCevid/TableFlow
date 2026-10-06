import { SetMetadata, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { type Permission, SESSION_COOKIE_NAME } from '@tableflow/shared';
import type { Request } from 'express';
import { AppError } from '../errors/app-error.ts';
import {
  type RequestMeta,
  type SessionContext,
  type StaffPrincipal,
  requestState,
} from '../http/request-context.ts';

/**
 * Access policies. DENY BY DEFAULT: every route must carry exactly one of
 *
 *   @Public()                  no authentication
 *   @Authenticated()           any signed-in staff user
 *   @PlatformAdminOnly()       signed-in platform administrator
 *   @RequirePermission(p)      active member of :venueId holding permission p
 *
 * A route without a policy answers 403 and logs an error, and the test suite
 * fails for it (test/rbac.test.ts).
 */
export type Policy =
  | { readonly kind: 'public' }
  | { readonly kind: 'authenticated' }
  | { readonly kind: 'platform_admin' }
  | { readonly kind: 'permission'; readonly permission: Permission };

export const POLICY_KEY = 'tableflow:policy';
export const ALLOW_PENDING_MFA_KEY = 'tableflow:allowPendingMfa';
export const SKIP_ORIGIN_CHECK_KEY = 'tableflow:skipOriginCheck';

export const Public = () => SetMetadata(POLICY_KEY, { kind: 'public' } satisfies Policy);
export const Authenticated = () =>
  SetMetadata(POLICY_KEY, { kind: 'authenticated' } satisfies Policy);
export const PlatformAdminOnly = () =>
  SetMetadata(POLICY_KEY, { kind: 'platform_admin' } satisfies Policy);
export const RequirePermission = (permission: Permission) =>
  SetMetadata(POLICY_KEY, { kind: 'permission', permission } satisfies Policy);

/**
 * Lets a signed-in user whose second factor is still pending (enrolment or
 * verification) call this route. Only the MFA endpoints, `me` and logout.
 */
export const AllowPendingMfa = () => SetMetadata(ALLOW_PENDING_MFA_KEY, true);

/** For webhook routes authenticated by a signature instead of a browser origin (none in Lite). */
export const SkipOriginCheck = () => SetMetadata(SKIP_ORIGIN_CHECK_KEY, true);

function request(context: ExecutionContext): Request {
  return context.switchToHttp().getRequest<Request>();
}

/** The authenticated session. Only on routes with a non-public policy. */
export const CurrentSession = createParamDecorator(
  (_data: unknown, context: ExecutionContext): SessionContext => {
    const session = requestState(request(context)).session;
    if (session === undefined) throw new AppError('UNAUTHENTICATED');
    return session;
  },
);

/**
 * The raw session cookie, for the rare handler that must resolve the session
 * AGAIN after changing what it is allowed to do. Never logged, never returned.
 */
export const SessionToken = createParamDecorator(
  (_data: unknown, context: ExecutionContext): unknown =>
    (request(context).cookies as Record<string, unknown> | undefined)?.[SESSION_COOKIE_NAME],
);

/** The staff principal inside :venueId. Only on @RequirePermission routes. */
export const CurrentPrincipal = createParamDecorator(
  (_data: unknown, context: ExecutionContext): StaffPrincipal => {
    const principal = requestState(request(context)).principal;
    if (principal === undefined) throw new AppError('FORBIDDEN');
    return principal;
  },
);

export const Meta = createParamDecorator(
  (_data: unknown, context: ExecutionContext): RequestMeta => {
    const meta = requestState(request(context)).meta;
    if (meta === undefined) throw new Error('Request meta is missing: SessionGuard did not run');
    return meta;
  },
);
