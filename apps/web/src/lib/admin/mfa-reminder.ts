import type { Role } from '@tableflow/types';

/**
 * A-204: an OWNER or MANAGER without a second factor (optional since A-192)
 * is reminded, quietly and on every administration page, to turn one on. It
 * never blocks anything. Waiters and the kitchen are not asked.
 */
export function showsMfaReminder(
  role: Role | null,
  mfa: { readonly enrolled: boolean; readonly required: boolean },
): boolean {
  if (role !== 'OWNER' && role !== 'MANAGER') return false;
  return !mfa.enrolled && !mfa.required;
}
