/**
 * What the legal pages (A-218) say about THIS installation, from the web
 * server's environment (docs/ENVIRONMENT.md), read per request. Nothing is
 * made up: what is not set is null and the page shows a field that says so.
 */
export interface LegalFacts {
  readonly operator: {
    readonly name: string | null;
    readonly oib: string | null;
    readonly address: string | null;
    readonly email: string | null;
  };
  /** The same settings, with the same defaults, as the worker that deletes. */
  readonly noteRetentionDays: number;
  readonly sessionRetentionDays: number;
}

const text = (value: string | undefined): string | null => {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
};

/** The worker refuses the same values: a page must not promise what it would not do. */
function days(name: string, value: string | undefined, max: number): number {
  const written = text(value);
  if (written === null) return 30;
  const number = Number(written);
  if (!Number.isInteger(number) || number < 1 || number > max) {
    throw new Error(`${name} must be a whole number from 1 to ${String(max)}`);
  }
  return number;
}

export function legalFacts(env: Readonly<Record<string, string | undefined>>): LegalFacts {
  return {
    operator: {
      name: text(env.LEGAL_OPERATOR_NAME),
      oib: text(env.LEGAL_OPERATOR_OIB),
      address: text(env.LEGAL_OPERATOR_ADDRESS),
      email: text(env.LEGAL_PRIVACY_EMAIL),
    },
    noteRetentionDays: days('ORDER_NOTE_RETENTION_DAYS', env.ORDER_NOTE_RETENTION_DAYS, 365),
    sessionRetentionDays: days(
      'GUEST_SESSION_RETENTION_DAYS',
      env.GUEST_SESSION_RETENTION_DAYS,
      3650,
    ),
  };
}
