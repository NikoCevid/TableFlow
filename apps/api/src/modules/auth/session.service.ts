import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import type { TransactionClient } from '@tableflow/database';
import {
  PLATFORM_SESSION_ABSOLUTE_HOURS,
  PLATFORM_SESSION_IDLE_MINUTES,
  PLATFORM_SESSION_TOUCH_INTERVAL_SECONDS,
  SESSION_TOUCH_INTERVAL_SECONDS,
  uuidv7,
} from '@tableflow/shared';
import type { MfaState } from '@tableflow/types';
import type { Clock } from '../../common/clock.ts';
import type {
  RequestMeta,
  SessionContext,
  SessionProblem,
} from '../../common/http/request-context.ts';
import { generateOpaqueToken, isOpaqueToken, sha256Hex } from '../../common/security/tokens.ts';
import { CLOCK, ENV } from '../../common/tokens.ts';
import { Db, type SessionRow } from '../../infra/db/db.service.ts';

export type RevocationReason =
  'logout' | 'password_changed' | 'password_reset' | 'user_disabled' | 'mfa_disabled';

export interface CreatedSession {
  /** The cookie value. Returned once; only its hash is stored. */
  readonly token: string;
  readonly sessionId: string;
  readonly expiresAt: Date;
  readonly absoluteExpiresAt: Date;
  /**
   * Whether the cookie outlives the browser (until `absoluteExpiresAt`).
   * False for a platform administrator (A-214, 8): a cookie without an expiry,
   * forgotten when the browser closes.
   */
  readonly persistent: boolean;
}

/** How long a session lasts: the deployment's, or the platform's stricter limits. */
interface SessionLimits {
  readonly idleMs: number;
  readonly absoluteMs: number;
  readonly touchMs: number;
}

export type SessionResolution =
  | { readonly ok: true; readonly session: SessionContext }
  | { readonly ok: false; readonly problem: SessionProblem };

/**
 * Server-side sessions: an opaque 256-bit token in an HttpOnly cookie, its
 * SHA-256 hash in the database, revocable at any time. No JWT.
 */
@Injectable()
export class SessionService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(ENV) private readonly env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * The limits of a session: the deployment's (SESSION_IDLE_MINUTES,
   * SESSION_ABSOLUTE_HOURS), and for a platform administrator 30 minutes idle
   * and 8 hours in all, or the deployment's where those are shorter (A-214, 8).
   */
  limits(platformAdmin: boolean): SessionLimits {
    const idleMs = this.env.sessionIdleMinutes * 60_000;
    const absoluteMs = this.env.sessionAbsoluteHours * 3_600_000;
    if (!platformAdmin) {
      return { idleMs, absoluteMs, touchMs: SESSION_TOUCH_INTERVAL_SECONDS * 1000 };
    }
    return {
      idleMs: Math.min(idleMs, PLATFORM_SESSION_IDLE_MINUTES * 60_000),
      absoluteMs: Math.min(absoluteMs, PLATFORM_SESSION_ABSOLUTE_HOURS * 3_600_000),
      touchMs: PLATFORM_SESSION_TOUCH_INTERVAL_SECONDS * 1000,
    };
  }

  /**
   * Creates a session inside the caller's transaction (context: the user).
   * `platformAdmin`: the user is a platform administrator now (A-214, 8);
   * the limits are checked again on every request, so a later promotion is
   * caught too.
   */
  async create(
    tx: TransactionClient,
    userId: string,
    meta: RequestMeta,
    { platformAdmin = false }: { readonly platformAdmin?: boolean } = {},
  ): Promise<CreatedSession> {
    const now = this.clock.now();
    const token = generateOpaqueToken();
    const limits = this.limits(platformAdmin);
    const absoluteExpiresAt = new Date(now.getTime() + limits.absoluteMs);
    const expiresAt = this.slidingExpiry(now, absoluteExpiresAt, limits);
    const sessionId = uuidv7();
    await tx.userSession.createMany({
      data: [
        {
          id: sessionId,
          userId,
          tokenHash: sha256Hex(token),
          createdAt: now,
          lastSeenAt: now,
          expiresAt,
          absoluteExpiresAt,
          ipHash: meta.ipHash,
          userAgent: meta.userAgent,
        },
      ],
    });
    return { token, sessionId, expiresAt, absoluteExpiresAt, persistent: !platformAdmin };
  }

  /**
   * Resolves a cookie value. Checked on EVERY request: revocation, idle expiry,
   * absolute expiry and the user's status. The MFA state is recomputed from
   * live data each time, so a promotion to manager demands a second factor on
   * the very next request.
   */
  async resolve(cookieValue: unknown): Promise<SessionResolution> {
    if (!isOpaqueToken(cookieValue)) return { ok: false, problem: 'invalid' };
    return this.resolveTokenHash(sha256Hex(cookieValue));
  }

  /**
   * The same check by the token's SHA-256 (what the database stores). Used to
   * re-check a long-lived realtime connection without keeping the raw cookie.
   */
  async resolveTokenHash(
    tokenHash: string,
    options: { readonly touch?: boolean } = {},
  ): Promise<SessionResolution> {
    const row = await this.db.resolveSession(tokenHash);
    if (row === undefined) return { ok: false, problem: 'invalid' };
    if (row.revoked_at !== null || row.user_deleted || row.user_status !== 'ACTIVE') {
      return { ok: false, problem: 'invalid' };
    }

    const now = this.clock.now();
    // The limits as they are NOW: a session of a user who became a platform
    // administrator after signing in gets the platform's limits at once,
    // counted from the session's own start and last activity (A-214, 8).
    const limits = this.limits(row.is_platform_admin);
    const absoluteExpiresAt = earlier(
      row.absolute_expires_at,
      new Date(row.created_at.getTime() + limits.absoluteMs),
    );
    const idleExpiresAt = earlier(
      row.expires_at,
      new Date(row.last_seen_at.getTime() + limits.idleMs),
    );
    if (now >= idleExpiresAt || now >= absoluteExpiresAt) return { ok: false, problem: 'expired' };

    let expiresAt = idleExpiresAt;
    // `touch: false` (re-checking an open socket): a check is not activity.
    if (options.touch !== false && now.getTime() - row.last_seen_at.getTime() >= limits.touchMs) {
      expiresAt = this.slidingExpiry(now, absoluteExpiresAt, limits);
      await this.db.run({ userId: row.user_id }, (tx) =>
        tx.userSession.updateMany({
          where: { id: row.session_id, revokedAt: null },
          data: { lastSeenAt: now, expiresAt },
        }),
      );
    }

    return {
      ok: true,
      session: {
        sessionId: row.session_id,
        userId: row.user_id,
        email: row.email,
        name: row.name,
        isPlatformAdmin: row.is_platform_admin,
        mfaState: this.mfaState(row),
        mfaEnrolled: row.mfa_enrolled,
        mfaRequired: row.role_requires_mfa && this.env.mfaEnforcement,
        expiresAt,
        absoluteExpiresAt,
      },
    };
  }

  /**
   * - enrolled: the factor must be verified in this session, whatever the role;
   * - not enrolled but the role requires MFA: enrolment is forced first
   *   (unless MFA_ENFORCEMENT=false, which only development and test allow);
   * - otherwise nothing is required.
   */
  private mfaState(row: SessionRow): MfaState {
    if (row.mfa_enrolled)
      return row.mfa_verified_at === null ? 'VERIFICATION_REQUIRED' : 'VERIFIED';
    return row.role_requires_mfa && this.env.mfaEnforcement
      ? 'ENROLLMENT_REQUIRED'
      : 'NOT_REQUIRED';
  }

  private slidingExpiry(now: Date, absoluteExpiresAt: Date, limits: SessionLimits): Date {
    return earlier(new Date(now.getTime() + limits.idleMs), absoluteExpiresAt);
  }

  /** Marks this session as having passed the second factor. */
  async markMfaVerified(tx: TransactionClient, sessionId: string): Promise<void> {
    await tx.userSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { mfaVerifiedAt: this.clock.now() },
    });
  }

  async revoke(tx: TransactionClient, sessionId: string, reason: RevocationReason): Promise<void> {
    await tx.userSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: this.clock.now(), revokedReason: reason },
    });
  }

  /** Revokes every live session of the user, optionally keeping one (the current one). Returns the count. */
  async revokeAll(
    tx: TransactionClient,
    userId: string,
    reason: RevocationReason,
    exceptSessionId?: string,
  ): Promise<number> {
    const result = await tx.userSession.updateMany({
      where: {
        userId,
        revokedAt: null,
        ...(exceptSessionId === undefined ? {} : { id: { not: exceptSessionId } }),
      },
      data: { revokedAt: this.clock.now(), revokedReason: reason },
    });
    return result.count;
  }
}

function earlier(a: Date, b: Date): Date {
  return a < b ? a : b;
}
