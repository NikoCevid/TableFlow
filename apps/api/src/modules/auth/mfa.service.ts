import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import { RECOVERY_CODE_COUNT, TOTP, normaliseRecoveryCode, recoveryCodeFromBytes, uuidv7 } from '@tableflow/shared';
import type { MfaVerifyInput } from '@tableflow/validation';
import * as OTPAuth from 'otpauth';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import { sha256Hex } from '../../common/security/tokens.ts';
import { CLOCK, ENV } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import { decodeMfaKey, decryptMfaSecret, encryptMfaSecret } from './mfa-crypto.ts';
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
  private readonly key: Buffer;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ENV) env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    this.key = decodeMfaKey(env.mfaEncryptionKey);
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
    const delta = this.totp(secret, label).validate({ token: code, timestamp, window: TOTP.window });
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
      if (existing?.confirmedAt != null) {
        throw new AppError('CONFLICT', { details: { reason: 'mfa_already_enrolled' } });
      }
      if (existing === null) {
        await tx.mfaFactor.createMany({ data: [{ id: uuidv7(), userId: session.userId, secretEncrypted: encrypted }] });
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
  async confirmEnrollment(session: SessionContext, code: string, meta: RequestMeta): Promise<string[]> {
    const recoveryCodes = generateRecoveryCodes();

    const confirmed = await this.db.run({ userId: session.userId }, async (tx) => {
      const factor = await tx.mfaFactor.findUnique({ where: { userId: session.userId } });
      if (factor === null) throw new AppError('CONFLICT', { details: { reason: 'mfa_enrollment_not_started' } });
      if (factor.confirmedAt !== null) throw new AppError('CONFLICT', { details: { reason: 'mfa_already_enrolled' } });

      const secret = decryptMfaSecret(factor.secretEncrypted, this.key, session.userId);
      const step = this.matchingStep(secret, session.email, code);
      if (step === undefined) return false;

      // Guarded on confirmed_at IS NULL: two concurrent confirmations cannot both win.
      const updated = await tx.mfaFactor.updateMany({
        where: { id: factor.id, confirmedAt: null },
        data: { confirmedAt: this.clock.now(), lastUsedStep: BigInt(step) },
      });
      if (updated.count !== 1) throw new AppError('CONFLICT', { details: { reason: 'mfa_already_enrolled' } });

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
      return true;
    });

    if (!confirmed) await this.fail(session, 'enrollment_code', meta);
    return recoveryCodes;
  }

  /** Verifies the second factor for this session with a TOTP code or a recovery code. */
  async verify(session: SessionContext, input: MfaVerifyInput, meta: RequestMeta): Promise<void> {
    const ok =
      'code' in input
        ? await this.verifyTotp(session, input.code, meta)
        : await this.verifyRecoveryCode(session, input.recoveryCode, meta);
    if (!ok) await this.fail(session, 'code' in input ? 'totp' : 'recovery_code', meta);
  }

  private verifyTotp(session: SessionContext, code: string, meta: RequestMeta): Promise<boolean> {
    return this.db.run({ userId: session.userId }, async (tx) => {
      const factor = await tx.mfaFactor.findUnique({ where: { userId: session.userId } });
      if (factor?.confirmedAt == null) return false;

      const secret = decryptMfaSecret(factor.secretEncrypted, this.key, session.userId);
      const step = this.matchingStep(secret, session.email, code);
      if (step === undefined) return false;

      // Replay protection: the step is accepted only if it is newer than the
      // last accepted one. Atomic, so two requests with the same code cannot
      // both pass. (A trigger additionally forbids moving the step backwards.)
      const accepted = await tx.$executeRaw`
        UPDATE mfa_factors SET last_used_step = ${BigInt(step)}
         WHERE id = ${factor.id}::uuid AND (last_used_step IS NULL OR last_used_step < ${BigInt(step)})`;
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

  private verifyRecoveryCode(session: SessionContext, input: string, meta: RequestMeta): Promise<boolean> {
    const code = normaliseRecoveryCode(input);
    if (code === undefined) return Promise.resolve(false);

    return this.db.run({ userId: session.userId }, async (tx) => {
      // Single use: only an unused code can be claimed, and only once.
      const claimed = await tx.mfaRecoveryCode.updateMany({
        where: { userId: session.userId, codeHash: sha256Hex(code), usedAt: null },
        data: { usedAt: this.clock.now() },
      });
      if (claimed.count !== 1) return false;

      await this.sessions.markMfaVerified(tx, session.sessionId);
      const remaining = await tx.mfaRecoveryCode.count({ where: { userId: session.userId, usedAt: null } });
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

  /** Records the failure in its own transaction (it must survive the error) and rejects. */
  private async fail(session: SessionContext, method: string, meta: RequestMeta): Promise<never> {
    await this.db.run({ userId: session.userId }, (tx) =>
      this.audit.record(tx, {
        actorType: 'STAFF',
        actorUserId: session.userId,
        action: 'auth.mfa_failed',
        entityType: 'user',
        entityId: session.userId,
        after: { method },
        meta,
      }),
    );
    throw new AppError('MFA_INVALID_CODE');
  }
}

/** Ten distinct codes from the CSPRNG, without modulo bias. */
export function generateRecoveryCodes(): string[] {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODE_COUNT) {
    const code = recoveryCodeFromBytes(randomBytes(10));
    if (code !== undefined) codes.add(code);
  }
  return [...codes];
}
