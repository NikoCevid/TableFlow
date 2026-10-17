import { checkPasswordPolicy } from '@tableflow/shared';
import type { FieldErrors } from '../admin/form.ts';

/**
 * Checks a new password before sending it: the same policy the server applies
 * (which answers WEAK_PASSWORD anyway), and that both entries match.
 */
export function newPasswordErrors(
  password: string,
  repeated: string,
  email?: string,
  field = 'newPassword',
): FieldErrors {
  const violations = checkPasswordPolicy(password, email);
  if (violations.length > 0) return { [field]: violations[0] ?? 'invalid' };
  if (password !== repeated) return { confirm: 'mismatch' };
  return {};
}
