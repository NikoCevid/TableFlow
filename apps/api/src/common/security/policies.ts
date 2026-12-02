import { SetMetadata, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Permission } from '@tableflow/shared';
import type { Request } from 'express';
import { AppError } from '../errors/app-error.ts';
import type { VenueActor } from './staff-access.ts';
import {
  type DevicePrincipal,
  type GuestPrincipal,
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
 *   @GuestOnly()               anonymous guest with a valid guest session cookie
 *   @DeviceOnly()              a paired kitchen device (A-205 phase 2e)
 *
 * and a @RequirePermission route may add @AllowDevice(): a paired device of
 * :venueId gets in too, for a permission of DEVICE_PERMISSIONS only. A device
 * reaches no other route: it has no staff session, so everything else answers
 * it as it answers no session (401).
 *
 * A route without a policy answers 403 and logs an error, and the test suite
 * fails for it (test/rbac.test.ts).
 */
export type Policy =
  | { readonly kind: 'public' }
  | { readonly kind: 'authenticated' }
  | { readonly kind: 'platform_admin' }
  | { readonly kind: 'permission'; readonly permission: Permission }
  | { readonly kind: 'guest' }
  | { readonly kind: 'device' };

export const POLICY_KEY = 'tableflow:policy';
export const ALLOW_PENDING_MFA_KEY = 'tableflow:allowPendingMfa';
export const SKIP_ORIGIN_CHECK_KEY = 'tableflow:skipOriginCheck';
export const OPTIONAL_GUEST_KEY = 'tableflow:optionalGuest';
export const ALLOW_DEVICE_KEY = 'tableflow:allowDevice';

export const Public = () => SetMetadata(POLICY_KEY, { kind: 'public' } satisfies Policy);
export const Authenticated = () =>
  SetMetadata(POLICY_KEY, { kind: 'authenticated' } satisfies Policy);
export const PlatformAdminOnly = () =>
  SetMetadata(POLICY_KEY, { kind: 'platform_admin' } satisfies Policy);
export const RequirePermission = (permission: Permission) =>
  SetMetadata(POLICY_KEY, { kind: 'permission', permission } satisfies Policy);

/**
 * Guest routes (`/guest/...`). The principal is the guest SESSION, never a
 * staff session: a signed-in waiter has no more rights here than anyone else,
 * and a guest cookie opens no staff route.
 */
export const GuestOnly = () => SetMetadata(POLICY_KEY, { kind: 'guest' } satisfies Policy);

/** The device's own routes (who am I): a paired device's cookie, nothing else. */
export const DeviceOnly = () => SetMetadata(POLICY_KEY, { kind: 'device' } satisfies Policy);

/**
 * A @RequirePermission route that a paired kitchen device of :venueId may use
 * too (A-205 phase 2e): the kitchen screen, its steps and the catch-up.
 * Deny by default: a route without it answers a device 401.
 */
export const AllowDevice = () => SetMetadata(ALLOW_DEVICE_KEY, true);

/**
 * For a @Public route that wants to know about an existing guest session
 * without requiring one (scanning a code again reuses the session).
 */
export const OptionalGuest = () => SetMetadata(OPTIONAL_GUEST_KEY, true);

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
    requestState(request(context)).sessionToken,
);

/**
 * The staff principal inside :venueId: a MEMBER. Only on @RequirePermission
 * routes. A platform administrator never gets one (A-188), so a route that asks
 * for it is closed to them whatever its permission.
 */
export const CurrentPrincipal = createParamDecorator(
  (_data: unknown, context: ExecutionContext): StaffPrincipal => {
    const principal = requestState(request(context)).principal;
    if (principal === undefined) throw new AppError('FORBIDDEN');
    return principal;
  },
);

/**
 * Whoever acts inside :venueId on a route that sets the venue up: a member, or
 * a platform administrator within PLATFORM_SETUP_PERMISSIONS (A-188).
 */
export const CurrentActor = createParamDecorator(
  (_data: unknown, context: ExecutionContext): VenueActor => {
    const state = requestState(request(context));
    const actor = state.principal ?? state.platformActor;
    if (actor === undefined) throw new AppError('FORBIDDEN');
    return actor;
  },
);

/** The guest principal. Only on @GuestOnly routes. */
export const CurrentGuest = createParamDecorator(
  (_data: unknown, context: ExecutionContext): GuestPrincipal => {
    const guest = requestState(request(context)).guest;
    if (guest === undefined) throw new AppError('UNAUTHENTICATED');
    return guest;
  },
);

/** The guest principal if the request carries a valid guest session, else undefined. */
export const MaybeGuest = createParamDecorator(
  (_data: unknown, context: ExecutionContext): GuestPrincipal | undefined =>
    requestState(request(context)).guest,
);

export const Meta = createParamDecorator(
  (_data: unknown, context: ExecutionContext): RequestMeta => {
    const meta = requestState(request(context)).meta;
    if (meta === undefined) throw new Error('Request meta is missing: SessionGuard did not run');
    return meta;
  },
);

/** The device. Only on @DeviceOnly routes, or @AllowDevice routes the device was let into. */
export const CurrentDevice = createParamDecorator(
  (_data: unknown, context: ExecutionContext): DevicePrincipal => {
    const state = requestState(request(context));
    const device = state.deviceActor ?? state.device;
    if (device === undefined) throw new AppError('UNAUTHENTICATED');
    return device;
  },
);

/** Who reads or works the kitchen screen: a member, or a paired device (A-205 phase 2e). */
export type KitchenActor =
  | { readonly kind: 'staff'; readonly principal: StaffPrincipal }
  | { readonly kind: 'device'; readonly device: DevicePrincipal };

export const CurrentKitchenActor = createParamDecorator(
  (_data: unknown, context: ExecutionContext): KitchenActor => {
    const state = requestState(request(context));
    if (state.principal !== undefined) return { kind: 'staff', principal: state.principal };
    if (state.deviceActor !== undefined) return { kind: 'device', device: state.deviceActor };
    throw new AppError('FORBIDDEN');
  },
);
