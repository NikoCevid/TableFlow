import type { MfaState, Role } from '@tableflow/types';
import type { Request } from 'express';
import type { PlatformVenueActor } from '../security/staff-access.ts';

/** The authenticated staff session of the current request. Built by SessionGuard. */
export interface SessionContext {
  readonly sessionId: string;
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly isPlatformAdmin: boolean;
  readonly mfaState: MfaState;
  readonly mfaEnrolled: boolean;
  /** The user's current roles require a second factor (decided by the database). */
  readonly mfaRequired: boolean;
  readonly expiresAt: Date;
  readonly absoluteExpiresAt: Date;
}

/**
 * A staff member acting inside one venue. Derived from the MEMBERSHIP row by
 * PolicyGuard; nothing in it comes from the client.
 */
export interface StaffPrincipal {
  readonly userId: string;
  readonly venueId: string;
  readonly memberId: string;
  readonly role: Role;
}

/**
 * An anonymous guest at one table, from the guest session cookie. Everything a
 * guest request needs to know about "where" comes from here; a guest never
 * sends a venue, table or session id as an authority.
 */
export interface GuestPrincipal {
  readonly guestSessionId: string;
  readonly venueId: string;
  readonly tableId: string;
  readonly qrCodeId: string;
  readonly expiresAt: Date;
  /** Ordering on this table can be paused by a manager without ending the session. */
  readonly orderingEnabled: boolean;
}

/**
 * A paired kitchen tablet (A-205 phase 2e): neither a user nor a member. Built
 * from its session row; its venue and station come from there, never from the
 * request. It reaches only routes marked @AllowDevice() or @DeviceOnly().
 */
export interface DevicePrincipal {
  readonly deviceId: string;
  readonly venueId: string;
  readonly station: 'BAR' | 'KITCHEN';
  readonly name: string;
  readonly venueName: string;
  readonly venueTimezone: string;
}

/** Facts about the request used for audit rows and session records. Never the raw IP. */
export interface RequestMeta {
  readonly requestId: string;
  readonly ipHash: string;
  readonly userAgent: string | null;
}

/** Why a presented session cookie was not accepted. */
export type SessionProblem = 'invalid' | 'expired';

export interface RequestState {
  requestId: string;
  meta?: RequestMeta;
  session?: SessionContext;
  sessionProblem?: SessionProblem;
  /**
   * The raw session cookie of this request (the deployment decides its name),
   * for the rare handler that must resolve the session again. Never logged.
   */
  sessionToken?: unknown;
  principal?: StaffPrincipal;
  /**
   * A platform administrator setting up a venue they are not a member of
   * (A-188). Never a member: no membership row, no member id, no role.
   */
  platformActor?: PlatformVenueActor;
  guest?: GuestPrincipal;
  guestProblem?: SessionProblem;
  /** The kitchen device of the cookie, resolved only on routes a device may use. */
  device?: DevicePrincipal;
  deviceProblem?: SessionProblem;
  /** Set by PolicyGuard when the DEVICE (not a staff member) is let in. */
  deviceActor?: DevicePrincipal;
}

const STATE = Symbol('tableflow.requestState');

type WithState = Request & { [STATE]?: RequestState };

/** Per-request state. Kept under a symbol so it cannot collide with Express or be set from input. */
export function requestState(req: Request): RequestState {
  const holder = req as WithState;
  holder[STATE] ??= { requestId: '' };
  return holder[STATE];
}
