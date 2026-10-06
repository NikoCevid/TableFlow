import type { MfaState, Role } from '@tableflow/types';
import type { Request } from 'express';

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
  principal?: StaffPrincipal;
}

const STATE = Symbol('tableflow.requestState');

type WithState = Request & { [STATE]?: RequestState };

/** Per-request state. Kept under a symbol so it cannot collide with Express or be set from input. */
export function requestState(req: Request): RequestState {
  const holder = req as WithState;
  holder[STATE] ??= { requestId: '' };
  return holder[STATE];
}
