import { AppError } from '../errors/app-error.ts';

/**
 * Optimistic concurrency for admin edits: `GET` returns the row version as a
 * strong ETag, and a write must send it back in `If-Match`. A write based on a
 * stale read is refused instead of silently overwriting someone else's change.
 */
export function versionEtag(version: number): string {
  return `"${String(version)}"`;
}

const IF_MATCH = /^"(0|[1-9][0-9]{0,9})"$/;

/**
 * The version named by `If-Match`. The header is REQUIRED and must name exactly
 * one version: `*`, weak validators and lists are refused, because each of them
 * would let a client write without having read the current state.
 */
export function requireIfMatchVersion(header: unknown): number {
  if (typeof header !== 'string' || header.trim() === '') {
    throw new AppError('VALIDATION_FAILED', {
      details: { issues: [{ path: 'headers.if-match', message: 'required' }] },
    });
  }
  const match = IF_MATCH.exec(header.trim());
  const version = match === null ? Number.NaN : Number(match[1]);
  if (!Number.isSafeInteger(version)) {
    throw new AppError('VALIDATION_FAILED', {
      details: { issues: [{ path: 'headers.if-match', message: 'invalid' }] },
    });
  }
  return version;
}

/**
 * ETag of a table's QR state: the id of its ACTIVE code, or "none". Rotating
 * and revoking must name the code the editor is looking at, so two people (or
 * a double click) cannot rotate away a code that was issued a moment ago and
 * is perhaps already at the printer.
 */
export function qrEtag(activeQrCodeId: string | null): string {
  return `"${activeQrCodeId ?? NO_QR_CODE}"`;
}

const NO_QR_CODE = 'none';
const IF_MATCH_QR = /^"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|none)"$/;

/** The active QR code id named by `If-Match` (null for "none"). Required, exactly one value. */
export function requireIfMatchQr(header: unknown): string | null {
  if (typeof header !== 'string' || header.trim() === '') {
    throw new AppError('VALIDATION_FAILED', {
      details: { issues: [{ path: 'headers.if-match', message: 'required' }] },
    });
  }
  const match = IF_MATCH_QR.exec(header.trim());
  if (match?.[1] === undefined) {
    throw new AppError('VALIDATION_FAILED', {
      details: { issues: [{ path: 'headers.if-match', message: 'invalid' }] },
    });
  }
  return match[1] === NO_QR_CODE ? null : match[1];
}
