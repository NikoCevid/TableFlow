import { ApiError } from '@tableflow/api-client';
import type { ZodType } from 'zod';

/** Field errors as message CODES (`too_short`, `invalid_oib`, ...), keyed by field path. */
export type FieldErrors = Readonly<Record<string, string>>;

/** The codes the shared schemas use; anything else shows as a generic "invalid". */
export const VALIDATION_CODES = [
  'required',
  'too_short',
  'too_long',
  'too_small',
  'too_large',
  'must_be_integer',
  'must_not_be_negative',
  'must_be_boolean',
  'control_characters',
  'invisible_characters',
  'invalid_email',
  'invalid_oib',
  'invalid_uuid',
  'invalid_time_zone',
  'min_exceeds_max',
  'nothing_to_update',
  'too_many',
  'duplicate_ids',
  'too_few_distinct_characters',
  'equals_email',
  'platform_admin_email',
  'invalid',
  'range_format',
  'range_order',
  'range_too_many',
  'range_too_long',
  'invalid_date',
  'in_future',
] as const;
export type ValidationCode = (typeof VALIDATION_CODES)[number];

export function validationCode(message: string): ValidationCode {
  return (VALIDATION_CODES as readonly string[]).includes(message)
    ? (message as ValidationCode)
    : 'invalid';
}

export type Checked<T> =
  { readonly ok: true; readonly data: T } | { readonly ok: false; readonly errors: FieldErrors };

/**
 * Checks a form with the SAME schema the API uses, for immediate feedback.
 * The API validates again; this only spares a round trip.
 */
export function check<T>(schema: ZodType<T>, value: unknown): Checked<T> {
  const result = schema.safeParse(value);
  if (result.success) return { ok: true, data: result.data };
  const errors: Record<string, string> = {};
  for (const issue of result.error.issues) {
    const path = issue.path.join('.');
    errors[path] ??= validationCode(issue.message);
  }
  return { ok: false, errors };
}

/** Field errors of a 422 VALIDATION_FAILED answer (`details.issues[].path/message`). */
export function apiFieldErrors(error: unknown): FieldErrors | null {
  if (!(error instanceof ApiError) || error.code !== 'VALIDATION_FAILED') return null;
  const issues = error.details.issues;
  if (!Array.isArray(issues)) return null;
  const errors: Record<string, string> = {};
  for (const issue of issues as unknown[]) {
    const { path, message } = (issue ?? {}) as { path?: unknown; message?: unknown };
    if (typeof path === 'string' && typeof message === 'string') {
      errors[path.replace(/^body\./, '')] ??= validationCode(message);
    }
  }
  return Object.keys(errors).length === 0 ? null : errors;
}

/** Empty text input -> null (an optional field cleared), otherwise the trimmed text. */
export function textOrNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** A whole-number input; '' -> null, anything not an integer -> NaN (the schema says why). */
export function integerOrNull(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

/**
 * A decimal number as typed (a comma or a point), null when empty, NaN when
 * not a number (validation then names the field). Coordinates (A-213 B15).
 */
export function decimalOrNull(value: string): number | null {
  const trimmed = value.trim().replace(',', '.');
  if (trimmed === '') return null;
  return /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

/**
 * The fields of `next` that differ from `current` (a PATCH sends only what
 * changed, so two people editing different fields do not undo each other).
 * Objects and arrays are compared by value.
 */
export function changedFields(
  current: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(next).filter(
      ([key, value]) => JSON.stringify(value) !== JSON.stringify(current[key] ?? null),
    ),
  );
}
