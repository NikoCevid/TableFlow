import { ApiError } from '@tableflow/api-client';
import { GUEST_SESSION_END_REASONS, type GuestSessionEndReason } from '@tableflow/shared';

/**
 * Why the server ended the guest's session, from its 401 (A-212 D): `idle`
 * or `nobody_at_table`. Only the first answer carries it (the API clears the
 * cookie with it; later requests see no session at all). Anything else,
 * including a reason this page does not know yet, is undefined: the guest
 * then reads the general sentence.
 */
export function sessionEndReason(error: unknown): GuestSessionEndReason | undefined {
  if (!(error instanceof ApiError) || error.code !== 'SESSION_EXPIRED') return undefined;
  const reason = error.details.reason;
  return (GUEST_SESSION_END_REASONS as readonly unknown[]).includes(reason)
    ? (reason as GuestSessionEndReason)
    : undefined;
}
