import type { IncomingMessage } from 'node:http';
import type { Env } from '@tableflow/config';
import { hasPermission } from '@tableflow/shared';
import type { ErrorCode, Role } from '@tableflow/types';
import { parse as parseCookies } from 'cookie';
import {
  deviceCookieName,
  guestCookieName,
  sessionCookieName,
} from '../../common/http/session-cookie.ts';
import { isOpaqueToken, sha256Hex } from '../../common/security/tokens.ts';
import type { Db } from '../../infra/db/db.service.ts';
import type { SessionService } from '../auth/session.service.ts';
import type { DeviceSessionService } from '../devices/device-session.service.ts';
import type { GuestSessionService } from '../guest/guest-session.service.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Why a connection is refused (or ended): a code of the error catalogue. */
export type RealtimeRefusal = Extract<
  ErrorCode,
  | 'UNAUTHENTICATED'
  | 'SESSION_EXPIRED'
  | 'MFA_REQUIRED'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'ORIGIN_REJECTED'
  | 'RATE_LIMITED'
  | 'VALIDATION_FAILED'
>;

/** What a staff socket is, decided by the server. Kept on the socket for re-checks. */
export interface StaffConnection {
  readonly kind: 'staff';
  /** SHA-256 of the session cookie (the raw token is not kept). */
  readonly tokenHash: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly venueId: string;
  readonly memberId: string;
  readonly role: Role;
}

/** A paired kitchen device in its venue's staff room (A-205 phase 2e). */
export interface DeviceConnection {
  readonly kind: 'device';
  readonly tokenHash: string;
  readonly deviceId: string;
  readonly venueId: string;
}

export interface GuestConnection {
  readonly kind: 'guest';
  readonly tokenHash: string;
  readonly guestSessionId: string;
  readonly venueId: string;
  readonly tableId: string;
}

export type HandshakeResult<T> =
  | { readonly ok: true; readonly connection: T }
  | { readonly ok: false; readonly code: RealtimeRefusal };

/**
 * Cross-site WebSocket hijacking defence, the same rule as OriginGuard: a
 * present Origin must be WEB_ORIGIN; an absent one is refused when the
 * browser says the request is cross-site. (Browsers always send Origin on a
 * WebSocket handshake; non-browser clients cannot ride a victim's cookies.)
 */
export function isOriginAllowed(req: IncomingMessage, env: Env): boolean {
  const origin = req.headers.origin;
  if (typeof origin === 'string') return origin === env.webOrigin;
  return req.headers['sec-fetch-site'] !== 'cross-site';
}

function cookiesOf(req: IncomingMessage): Record<string, string | undefined> {
  const header = req.headers.cookie;
  return typeof header === 'string' ? parseCookies(header) : {};
}

export interface StaffDeps {
  readonly sessions: SessionService;
  readonly db: Db;
  readonly env: Env;
}

/**
 * A staff socket: a valid staff session with its second factor satisfied, and
 * an ACTIVE membership with `order.read` in the requested venue of an ACTIVE
 * venue. The client says WHICH of its venues it wants (`auth.venueId`); the
 * server decides whether it may and which rooms that means. A venue the user
 * is not a member of is NOT_FOUND, like on the HTTP routes.
 */
export async function authenticateStaff(
  req: IncomingMessage,
  requestedVenueId: unknown,
  deps: StaffDeps,
): Promise<HandshakeResult<StaffConnection>> {
  const token = cookiesOf(req)[sessionCookieName(deps.env)];
  if (!isOpaqueToken(token)) return { ok: false, code: 'UNAUTHENTICATED' };
  if (typeof requestedVenueId !== 'string' || !UUID.test(requestedVenueId)) {
    return { ok: false, code: 'NOT_FOUND' };
  }
  return checkStaff(sha256Hex(token), requestedVenueId, deps);
}

/** The check itself, also used to re-check an open connection. */
export async function checkStaff(
  tokenHash: string,
  venueId: string,
  deps: StaffDeps,
  expected?: { readonly sessionId: string; readonly memberId: string },
): Promise<HandshakeResult<StaffConnection>> {
  // Opening a connection is the user's doing; the periodic re-check of an open
  // one is not, and must not keep an idle session alive.
  const resolution = await deps.sessions.resolveTokenHash(tokenHash, {
    touch: expected === undefined,
  });
  if (!resolution.ok) {
    return {
      ok: false,
      code: resolution.problem === 'expired' ? 'SESSION_EXPIRED' : 'UNAUTHENTICATED',
    };
  }
  const session = resolution.session;
  if (session.mfaState === 'VERIFICATION_REQUIRED' || session.mfaState === 'ENROLLMENT_REQUIRED') {
    return { ok: false, code: 'MFA_REQUIRED' };
  }
  const membership = await deps.db.run({ userId: session.userId }, (tx) =>
    tx.venueMember.findFirst({
      where: { venueId, userId: session.userId, status: 'ACTIVE', deletedAt: null },
      select: { id: true, role: true, venue: { select: { status: true } } },
    }),
  );
  if (membership === null) return { ok: false, code: 'NOT_FOUND' };
  if (membership.venue.status !== 'ACTIVE') return { ok: false, code: 'FORBIDDEN' };
  if (!hasPermission(membership.role, 'order.read')) return { ok: false, code: 'FORBIDDEN' };
  // A re-check must find the SAME session and membership: a membership removed
  // and created again is a new one, and its socket starts over.
  if (
    expected !== undefined &&
    (expected.sessionId !== session.sessionId || expected.memberId !== membership.id)
  ) {
    return { ok: false, code: 'UNAUTHENTICATED' };
  }
  return {
    ok: true,
    connection: {
      kind: 'staff',
      tokenHash,
      sessionId: session.sessionId,
      userId: session.userId,
      venueId,
      memberId: membership.id,
      role: membership.role,
    },
  };
}

export interface GuestDeps {
  readonly guests: GuestSessionService;
  readonly env: Env;
}

/** A guest socket: a valid guest session. Its room is its own session, nothing else. */
export async function authenticateGuest(
  req: IncomingMessage,
  deps: GuestDeps,
): Promise<HandshakeResult<GuestConnection>> {
  const token = cookiesOf(req)[guestCookieName(deps.env)];
  if (!isOpaqueToken(token)) return { ok: false, code: 'UNAUTHENTICATED' };
  return checkGuest(sha256Hex(token), deps);
}

export async function checkGuest(
  tokenHash: string,
  deps: GuestDeps,
  expectedGuestSessionId?: string,
): Promise<HandshakeResult<GuestConnection>> {
  const resolution = await deps.guests.resolveTokenHash(tokenHash);
  if (!resolution.ok) {
    return {
      ok: false,
      code: resolution.problem === 'expired' ? 'SESSION_EXPIRED' : 'UNAUTHENTICATED',
    };
  }
  const guest = resolution.guest;
  if (expectedGuestSessionId !== undefined && expectedGuestSessionId !== guest.guestSessionId) {
    return { ok: false, code: 'UNAUTHENTICATED' };
  }
  return {
    ok: true,
    connection: {
      kind: 'guest',
      tokenHash,
      guestSessionId: guest.guestSessionId,
      venueId: guest.venueId,
      tableId: guest.tableId,
    },
  };
}

export interface DeviceDeps {
  readonly devices: DeviceSessionService;
  readonly env: Env;
}

/** Whether the handshake carries a staff session cookie (which wins over a device's). */
export function hasStaffCookie(req: IncomingMessage, env: Env): boolean {
  return isOpaqueToken(cookiesOf(req)[sessionCookieName(env)]);
}

/**
 * A kitchen device's socket (A-205 phase 2e): a valid device session, and the
 * requested venue is the device's own (another one is NOT_FOUND). It joins the
 * venue's staff room (minimal events) and its own room, ended on revocation.
 */
export async function authenticateDevice(
  req: IncomingMessage,
  requestedVenueId: unknown,
  deps: DeviceDeps,
): Promise<HandshakeResult<DeviceConnection>> {
  const token = cookiesOf(req)[deviceCookieName(deps.env)];
  if (!isOpaqueToken(token)) return { ok: false, code: 'UNAUTHENTICATED' };
  if (typeof requestedVenueId !== 'string' || !UUID.test(requestedVenueId)) {
    return { ok: false, code: 'NOT_FOUND' };
  }
  return checkDevice(sha256Hex(token), requestedVenueId, deps);
}

export async function checkDevice(
  tokenHash: string,
  venueId: string,
  deps: DeviceDeps,
  expectedDeviceId?: string,
): Promise<HandshakeResult<DeviceConnection>> {
  const resolution = await deps.devices.resolveTokenHash(tokenHash, {
    touch: expectedDeviceId === undefined,
  });
  if (!resolution.ok) {
    return {
      ok: false,
      code: resolution.problem === 'expired' ? 'SESSION_EXPIRED' : 'UNAUTHENTICATED',
    };
  }
  const device = resolution.device;
  if (device.venueId !== venueId) return { ok: false, code: 'NOT_FOUND' };
  if (expectedDeviceId !== undefined && expectedDeviceId !== device.deviceId) {
    return { ok: false, code: 'UNAUTHENTICATED' };
  }
  return {
    ok: true,
    connection: { kind: 'device', tokenHash, deviceId: device.deviceId, venueId },
  };
}
