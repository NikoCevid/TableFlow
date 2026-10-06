import { randomBytes } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { type Algorithm, hash, verify } from '@node-rs/argon2';
import {
  ARGON2ID_PARAMS,
  type PasswordPolicyViolation,
  checkPasswordPolicy,
} from '@tableflow/shared';
import { AppError } from '../../common/errors/app-error.ts';

/**
 * `Algorithm.Argon2id` of @node-rs/argon2. The library exports it as a
 * `const enum`, whose value cannot be imported under `isolatedModules`.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment -- see above; the PHC prefix is asserted by tests and by a CHECK constraint
export const ARGON2ID = 2 as Algorithm;

/** Password hashing (Argon2id, OWASP minimum parameters) and the password policy. */
@Injectable()
export class PasswordService implements OnModuleInit {
  private dummyHash: string | undefined;

  /** Prepared at start-up so the very first login is not slower than the rest. */
  async onModuleInit(): Promise<void> {
    this.dummyHash = await this.hash(randomBytes(32).toString('base64url'));
  }

  hash(password: string): Promise<string> {
    return hash(password, { algorithm: ARGON2ID, ...ARGON2ID_PARAMS });
  }

  /** True when `password` matches the PHC hash. A malformed hash is simply "no match". */
  async verify(passwordHash: string, password: string): Promise<boolean> {
    try {
      return await verify(passwordHash, password);
    } catch {
      return false;
    }
  }

  /**
   * Burns exactly one Argon2 verification against a throwaway hash. Called when
   * there is no real hash to check (unknown e-mail, account without
   * credentials), so that a login takes the same time whether or not the
   * account exists.
   */
  async verifyDummy(password: string): Promise<void> {
    this.dummyHash ??= await this.hash(randomBytes(32).toString('base64url'));
    await this.verify(this.dummyHash, password);
  }

  /** True when the hash was made with other parameters than the current ones. */
  needsRehash(passwordHash: string): boolean {
    const expected = `$argon2id$v=19$m=${ARGON2ID_PARAMS.memoryCost},t=${ARGON2ID_PARAMS.timeCost},p=${ARGON2ID_PARAMS.parallelism}$`;
    return !passwordHash.startsWith(expected);
  }

  /** Throws WEAK_PASSWORD listing every broken rule. */
  assertPolicy(password: string, email?: string): void {
    const violations: PasswordPolicyViolation[] = checkPasswordPolicy(password, email);
    if (violations.length > 0) throw new AppError('WEAK_PASSWORD', { details: { violations } });
  }
}
