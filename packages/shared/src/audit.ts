/**
 * The audit entries an owner wants to see first (A-223, 5): "Važno", the log's
 * default. Everything else (an order sent or accepted, "Dovršeno", a QR code,
 * a picture, the plan) is under "Sve". The API filters by this list and the
 * web shows the same choice, so the two never disagree.
 */
export const IMPORTANT_AUDIT_ACTIONS = [
  // Prices.
  'product.price_changed',
  'modifier.price_changed',
  // Base prices, and the day they are of (A-225).
  'product.base_price_changed',
  'venue.base_price_date_changed',
  // Orders refused or cancelled (both are `order.cancelled`; "from PENDING" is a refusal).
  'order.cancelled',
  // Ordering paused or resumed, for the café and for one table.
  'venue.ordering_changed',
  'table.ordering_changed',
  // Sold out (and back on offer).
  'product.availability_changed',
  // Staff.
  'member.role_changed',
  'member.removed',
  'member.disabled',
  'member.enabled',
  'member.login_link_issued',
  'invitation.created',
  'invitation.accepted',
  'invitation.revoked',
  'invitation.reissued',
  // A guest's notes removed (never what they said).
  'order.notes_redacted',
] as const;

export type ImportantAuditAction = (typeof IMPORTANT_AUDIT_ACTIONS)[number];

export function isImportantAuditAction(action: string): boolean {
  return (IMPORTANT_AUDIT_ACTIONS as readonly string[]).includes(action);
}

/** Which entries the log shows: the important ones (the default) or all of them. */
export const AUDIT_SCOPES = ['important', 'all'] as const;
export type AuditScope = (typeof AUDIT_SCOPES)[number];
