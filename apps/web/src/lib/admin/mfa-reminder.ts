import type { Role } from '@tableflow/types';

/**
 * A-204: an OWNER without a second factor (optional since A-192) is
 * reminded, quietly and on every administration page, to turn one on. It
 * never blocks anything. Waiters are not asked (A-213: the only other role).
 */
export function showsMfaReminder(
  roles: readonly Role[] | null,
  mfa: { readonly enrolled: boolean; readonly required: boolean },
): boolean {
  // An owner who also waits tables is an owner (A-213 B16).
  if (roles?.includes('OWNER') !== true) return false;
  return !mfa.enrolled && !mfa.required;
}
