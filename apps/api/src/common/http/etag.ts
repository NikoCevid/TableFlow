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
