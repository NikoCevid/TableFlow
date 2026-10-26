import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  type MfaKeyring,
  decryptMfaSecret,
  encryptMfaSecret,
  needsReencryption,
} from '../crypto/mfa-envelope.ts';

/**
 * Second half of an MFA key rotation (A-171): rewrites every stored TOTP
 * secret that is not yet under the CURRENT key (v1 envelopes and envelopes of
 * a previous key). Runs as the table owner (`ops reencrypt-mfa`); the runtime
 * role cannot change a confirmed factor's envelope (database trigger).
 *
 * Row by row, each guarded on the envelope it read (a concurrent change wins
 * and is counted as skipped). A secret that no configured key decrypts is
 * left as it is and counted as failed: removing the previous keys then would
 * lock that user out, so the report must show `failed: 0` first.
 * Nothing secret is returned or logged; an audit row records the counts.
 */
export interface ReencryptReport {
  readonly total: number;
  readonly alreadyCurrent: number;
  readonly rewritten: number;
  readonly skipped: number;
  readonly failed: number;
}

export async function reencryptMfaSecrets(
  db: pg.ClientBase,
  ring: MfaKeyring,
): Promise<ReencryptReport> {
  const rows = await db.query<{ id: string; user_id: string; secret_encrypted: string }>(
    `SELECT id, user_id, secret_encrypted FROM mfa_factors ORDER BY id`,
  );
  let alreadyCurrent = 0;
  let rewritten = 0;
  let skipped = 0;
  let failed = 0;
  for (const row of rows.rows) {
    let stale: boolean;
    try {
      stale = needsReencryption(row.secret_encrypted, ring);
    } catch {
      failed += 1;
      continue;
    }
    if (!stale) {
      alreadyCurrent += 1;
      continue;
    }
    let envelope: string;
    try {
      envelope = encryptMfaSecret(
        decryptMfaSecret(row.secret_encrypted, ring, row.user_id),
        ring,
        row.user_id,
      );
    } catch {
      failed += 1;
      continue;
    }
    const updated = await db.query(
      `UPDATE mfa_factors SET secret_encrypted = $1 WHERE id = $2 AND secret_encrypted = $3`,
      [envelope, row.id, row.secret_encrypted],
    );
    if (updated.rowCount === 1) rewritten += 1;
    else skipped += 1;
  }
  const report = { total: rows.rows.length, alreadyCurrent, rewritten, skipped, failed };
  await db.query(
    `INSERT INTO audit_logs (id, actor_type, action, entity_type, after, request_id)
     VALUES (tf_uuidv7(), 'SYSTEM', 'mfa.keys_rotated', 'mfa_factor', $1::jsonb, $2)`,
    [JSON.stringify(report), `ops-${randomUUID()}`],
  );
  return report;
}
