import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import {
  MAX_FAILED_MFA_ATTEMPTS,
  MFA_LOCK_MINUTES,
  RECOVERY_CODE_COUNT,
  TOTP,
  normaliseRecoveryCode,
  recoveryCodeFromBytes,
  uuidv7,
} from '@tableflow/shared';
import type { MfaVerifyInput } from '@tableflow/validation';
import * as OTPAuth from 'otpauth';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import { sha256Hex } from '../../common/security/tokens.ts';
import { CLOCK, ENV } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import {
  DB_ERROR_CODES,
  type MfaKeyring,
  decryptMfaSecret,
  encryptMfaSecret,
  mfaKeyring,
  sqlStateOf,
} from '@tableflow/database';
import { SecurityNotices } from './security-notices.service.ts';
import { SessionService } from './session.service.ts';

export interface MfaEnrollment {
  /** Base32 secret for manual entry. Shown once; stored only encrypted. */
  readonly secret: string;
  /** otpauth:// URI for the QR code. Shown once. */
  readonly otpauthUri: string;
}

/**
 * TOTP second factor (RFC 6238: SHA-1, 6 digits, 30 s, window +/- 1), with
 * single-use recovery codes.
 */
@Injectable()
export class MfaService {
  private readonly key: MfaKeyring;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ENV) env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(SecurityNotices) private readonly notices: SecurityNotices,
  ) {
    this.key = mfaKeyring(env.mfaEncryptionKey, env.mfaPreviousEncryptionKeys);
  }

  private totp(secret: Buffer, label: string): OTPAuth.TOTP {
    return new OTPAuth.TOTP({
      issuer: TOTP.issuer,
      label,
      algorithm: TOTP.algorithm,
      digits: TOTP.digits,
      period: TOTP.periodSeconds,
      secret: new OTPAuth.Secret({ buffer: new Uint8Array(secret).buffer }),
    });
  }

  /**
   * Returns the time step of a valid code, or undefined. The step (not just
   * "valid") is needed for replay protection.
   */
  private matchingStep(secret: Buffer, label: string, code: string): number | undefined {
    const timestamp = this.clock.now().getTime();
    const delta = this.totp(secret, label).validate({
      token: code,
      timestamp,
      window: TOTP.window,
    });
    if (delta === null) return undefined;
    return Math.floor(timestamp / 1000 / TOTP.periodSeconds) + delta;
  }

  /**
   * Starts (or restarts) enrolment. A pending factor is replaced; a confirmed
   * one can never be replaced through this endpoint.
   */
  async startEnrollment(session: SessionContext): Promise<MfaEnrollment> {
    const secret = randomBytes(TOTP.secretBytes);
    const encrypted = encryptMfaSecret(secret, this.key, session.userId);

    await this.db.run({ userId: session.userId }, async (tx) => {
      const existing = await tx.mfaFactor.findUnique({ where: { userId: session.userId } });
      if (existing !== null && existing.confirmedAt !== null) {
        throw new AppError('CONFLICT', { details: { reason: 'mfa_already_enrolled' } });
      }
      if (existing === null) {
        await tx.mfaFactor.createMany({
          data: [{ id: uuidv7(), userId: session.userId, secretEncrypted: encrypted }],
        });
      } else {
        await tx.mfaFactor.updateMany({
          where: { id: existing.id, confirmedAt: null },
          data: { secretEncrypted: encrypted },
        });
      }
    });

    const totp = this.totp(secret, session.email);
    return { secret: totp.secret.base32, otpauthUri: totp.toString() };
  }

  /**
   * Confirms enrolment with the first valid code, then issues the recovery
   * codes (returned once, stored as SHA-256). The session counts as verified.
   */
  async confirmEnrollment(
    session: SessionContext,
    code: string,
    meta: RequestMeta,
  ): Promise<string[]> {
    const recoveryCodes = generateRecoveryCodes();

    const confirmed = await this.db.run({ userId: session.userId }, async (tx) => {
      const factor = await tx.mfaFactor.findUnique({ where: { userId: session.userId } });
      if (factor === null)
        throw new AppError('CONFLICT', { details: { reason: 'mfa_enrollment_not_started' } });
      if (factor.confirmedAt !== null)
        throw new AppError('CONFLICT', { details: { reason: 'mfa_already_enrolled' } });

      const secret = decryptMfaSecret(factor.secretEncrypted, this.key, session.userId);
      const step = this.matchingStep(secret, session.email, code);
      if (step === undefined) return false;

      // Guarded on confirmed_at IS NULL (two concurrent confirmations cannot
      // both win) AND on the secret that was just validated (a concurrent
      // restart of the enrolment must not get a secret confirmed that this
      // code was never checked against).
      const updated = await tx.mfaFactor.updateMany({
        where: { id: factor.id, confirmedAt: null, secretEncrypted: factor.secretEncrypted },
        data: { confirmedAt: this.clock.now(), lastUsedStep: BigInt(step) },
      });
      if (updated.count !== 1)
        throw new AppError('CONFLICT', { details: { reason: 'mfa_enrollment_changed' } });

      await tx.mfaRecoveryCode.createMany({
        data: recoveryCodes.map((recoveryCode) => ({
          id: uuidv7(),
          userId: session.userId,
          codeHash: sha256Hex(recoveryCode),
        })),
      });
      await this.sessions.markMfaVerified(tx, session.sessionId);
      await this.audit.record(tx, {
        actorType: 'STAFF',
        actorUserId: session.userId,
        action: 'auth.mfa_enabled',
        entityType: 'user',
        entityId: session.userId,
        meta,
      });
      await this.notices.enqueue(tx, session.userId, 'MFA_ENABLED', meta, this.clock.now());
      return true;
    });

    if (!confirmed) {
      await this.recordFailure(session, 'enrollment_code', false, meta);
      throw new AppError('MFA_INVALID_CODE');
    }
    this.notices.deliverSoon();
    return recoveryCodes;
  }

  /**
   * Verifies the second factor for this session with a TOTP code or a recovery
   * code.
   *
   * Like a password attempt, a verification is RESERVED (counted) before the
   * code is looked at: MAX_FAILED_MFA_ATTEMPTS consecutive failures lock the
   * factor for MFA_LOCK_MINUTES, also when the Redis rate limiter is down and
   * however many requests arrive at once.
   */
  async verify(session: SessionContext, input: MfaVerifyInput, meta: RequestMeta): Promise<void> {
    const method = 'code' in input ? 'totp' : 'recovery_code';
    const attempt = await this.reserveAttempt(session.userId);

    if (attempt.kind === 'locked') {
      await this.recordFailure(session, 'locked', false, meta);
      throw new AppError('RATE_LIMITED', {
        details: { reason: 'mfa_locked', retry_after_seconds: attempt.retryAfterSeconds },
        headers: { 'Retry-After': String(attempt.retryAfterSeconds) },
      });
    }
    if (attempt.kind === 'not_enrolled') {
      await this.recordFailure(session, method, false, meta);
      throw new AppError('MFA_INVALID_CODE');
    }

    const ok =
      'code' in input
        ? await this.verifyTotp(session, attempt, input.code, meta)
        : await this.verifyRecoveryCode(session, input.recoveryCode, meta);
    if (!ok) {
      await this.recordFailure(session, method, attempt.lockedNow, meta);
      throw new AppError('MFA_INVALID_CODE');
    }
  }

  /**
   * Turns the optional second factor off (A-192) with a current TOTP code (not
   * a recovery code), after the caller checked the password. The code goes
   * through the same reservation, lock and replay protection as a sign-in;
   * then the factor and its recovery codes are deleted and every other session
   * of the person ends, in one transaction. A platform administrator's factor
   * is required and stays.
   */
  async disable(session: SessionContext, code: string, meta: RequestMeta): Promise<void> {
    if (session.mfaRequired) {
      throw new AppError('CONFLICT', { details: { reason: 'mfa_required_for_account' } });
    }
    const attempt = await this.reserveAttempt(session.userId);
    if (attempt.kind === 'locked') {
      await this.recordFailure(session, 'locked', false, meta);
      throw new AppError('RATE_LIMITED', {
        details: { reason: 'mfa_locked', retry_after_seconds: attempt.retryAfterSeconds },
        headers: { 'Retry-After': String(attempt.retryAfterSeconds) },
      });
    }
    if (attempt.kind === 'not_enrolled') {
      throw new AppError('CONFLICT', { details: { reason: 'mfa_not_enrolled' } });
    }

    let ok: boolean;
    try {
      ok = await this.db.run({ userId: session.userId }, async (tx) => {
        const secret = decryptMfaSecret(attempt.secretEncrypted, this.key, session.userId);
        const step = this.matchingStep(secret, session.email, code);
        if (step === undefined) return false;
        const accepted = await tx.$executeRaw`
          UPDATE mfa_factors
             SET last_used_step = ${BigInt(step)}, failed_attempts = 0, locked_until = NULL
           WHERE id = ${attempt.factorId}::uuid
             AND (last_used_step IS NULL OR last_used_step < ${BigInt(step)})`;
        if (accepted !== 1) return false;

        const codes = await this.db.disableOwnMfa(tx);
        const revoked = await this.sessions.revokeAll(
          tx,
          session.userId,
          'mfa_disabled',
          session.sessionId,
        );
        await this.audit.record(tx, {
          actorType: 'STAFF',
          actorUserId: session.userId,
          action: 'auth.mfa_disabled',
          entityType: 'user',
          entityId: session.userId,
          after: { recovery_codes_removed: codes, other_sessions_revoked: revoked },
          meta,
        });
        await this.notices.enqueue(tx, session.userId, 'MFA_DISABLED', meta, this.clock.now());
        return true;
      });
    } catch (error) {
      const state = sqlStateOf(error);
      if (state === DB_ERROR_CODES.MFA_REQUIRED_FOR_ACCOUNT) {
        throw new AppError('CONFLICT', { details: { reason: 'mfa_required_for_account' } });
      }
      if (state === DB_ERROR_CODES.MFA_NOT_ENROLLED) {
        throw new AppError('CONFLICT', { details: { reason: 'mfa_not_enrolled' } });
      }
      throw error;
    }
    if (!ok) {
      await this.recordFailure(session, 'disable_code', attempt.lockedNow, meta);
      throw new AppError('MFA_INVALID_CODE');
    }
    this.notices.deliverSoon();
  }

  /** One atomic UPDATE, the same shape as the password attempt reservation. */
  private async reserveAttempt(userId: string): Promise<MfaAttempt> {
    const now = this.clock.now();
    const lockUntil = new Date(now.getTime() + MFA_LOCK_MINUTES * 60_000);
    return this.db.run({ userId }, async (tx) => {
      const rows = await tx.$queryRaw<
        { id: string; secret_encrypted: string; locked_until: Date | null }[]
      >`
        UPDATE mfa_factors
           SET failed_attempts = CASE WHEN locked_until IS NOT NULL THEN 1 ELSE failed_attempts + 1 END,
               locked_until = CASE WHEN locked_until IS NULL AND failed_attempts + 1 >= ${MAX_FAILED_MFA_ATTEMPTS}
                                   THEN ${lockUntil}::timestamptz ELSE NULL END
         WHERE user_id = ${userId}::uuid
           AND confirmed_at IS NOT NULL
           AND (locked_until IS NULL OR locked_until <= ${now}::timestamptz)
        RETURNING id, secret_encrypted, locked_until`;
      const row = rows[0];
      if (row !== undefined) {
        return {
          kind: 'reserved',
          factorId: row.id,
          secretEncrypted: row.secret_encrypted,
          lockedNow: row.locked_until !== null,
        };
      }

      // Nothing was reserved: either the factor is locked, or there is no confirmed factor.
      const locked = await tx.mfaFactor.findFirst({
        where: { userId, confirmedAt: { not: null }, lockedUntil: { gt: now } },
        select: { lockedUntil: true },
      });
      const lockedUntil = locked?.lockedUntil ?? null;
      if (lockedUntil === null) return { kind: 'not_enrolled' };
      const seconds = Math.ceil((lockedUntil.getTime() - now.getTime()) / 1000);
      return { kind: 'locked', retryAfterSeconds: Math.max(1, seconds) };
    });
  }

  private verifyTotp(
    session: SessionContext,
    attempt: ReservedMfaAttempt,
    code: string,
    meta: RequestMeta,
  ): Promise<boolean> {
    return this.db.run({ userId: session.userId }, async (tx) => {
      const secret = decryptMfaSecret(attempt.secretEncrypted, this.key, session.userId);
      const step = this.matchingStep(secret, session.email, code);
      if (step === undefined) return false;

      // Replay protection: the step is accepted only if it is newer than the
      // last accepted one. Atomic, so two requests with the same code cannot
      // both pass. (A trigger additionally forbids moving the step backwards.)
      // The same statement clears the failure count and any lock.
      const accepted = await tx.$executeRaw`
        UPDATE mfa_factors
           SET last_used_step = ${BigInt(step)}, failed_attempts = 0, locked_until = NULL
         WHERE id = ${attempt.factorId}::uuid
           AND (last_used_step IS NULL OR last_used_step < ${BigInt(step)})`;
      if (accepted !== 1) return false;

      await this.sessions.markMfaVerified(tx, session.sessionId);
      await this.audit.record(tx, {
        actorType: 'STAFF',
        actorUserId: session.userId,
        action: 'auth.mfa_verified',
        entityType: 'user',
        entityId: session.userId,
        meta,
      });
      return true;
    });
  }

  private verifyRecoveryCode(
    session: SessionContext,
    input: string,
    meta: RequestMeta,
  ): Promise<boolean> {
    const code = normaliseRecoveryCode(input);
    if (code === undefined) return Promise.resolve(false);

    return this.db.run({ userId: session.userId }, async (tx) => {
      // Single use: only an unused code can be claimed, and only once.
      const claimed = await tx.mfaRecoveryCode.updateMany({
        where: { userId: session.userId, codeHash: sha256Hex(code), usedAt: null },
        data: { usedAt: this.clock.now() },
      });
      if (claimed.count !== 1) return false;

      await tx.mfaFactor.updateMany({
        where: { userId: session.userId },
        data: { failedAttempts: 0, lockedUntil: null },
      });
      await this.sessions.markMfaVerified(tx, session.sessionId);
      const remaining = await tx.mfaRecoveryCode.count({
        where: { userId: session.userId, usedAt: null },
      });
      await this.audit.record(tx, {
        actorType: 'STAFF',
        actorUserId: session.userId,
        action: 'auth.mfa_recovery_used',
        entityType: 'user',
        entityId: session.userId,
        after: { recovery_codes_remaining: remaining },
        meta,
      });
      return true;
    });
  }

  /** Recorded in its own transaction: it must survive the error that follows. */
  private async recordFailure(
    session: SessionContext,
    method: string,
    lockedNow: boolean,
    meta: RequestMeta,
  ): Promise<void> {
    await this.db.run({ userId: session.userId }, (tx) =>
      this.audit.record(tx, {
        actorType: 'STAFF',
        actorUserId: session.userId,
        action: 'auth.mfa_failed',
        entityType: 'user',
        entityId: session.userId,
        after: { method, ...(lockedNow ? { mfa_locked: true } : {}) },
        meta,
      }),
    );
  }
}

interface ReservedMfaAttempt {
  readonly kind: 'reserved';
  readonly factorId: string;
  readonly secretEncrypted: string;
  /** This attempt was the last one allowed: the factor is locked from now on. */
  readonly lockedNow: boolean;
}

type MfaAttempt =
  | ReservedMfaAttempt
  | { readonly kind: 'locked'; readonly retryAfterSeconds: number }
  | { readonly kind: 'not_enrolled' };

/** Ten distinct codes from the CSPRNG, without modulo bias. */
export function generateRecoveryCodes(): string[] {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODE_COUNT) {
    const code = recoveryCodeFromBytes(randomBytes(10));
    if (code !== undefined) codes.add(code);
  }
  return [...codes];
}
