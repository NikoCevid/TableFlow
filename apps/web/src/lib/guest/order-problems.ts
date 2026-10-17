import { ApiError } from '@tableflow/api-client';

export type LineProblem = 'unavailable' | 'invalid';

/**
 * Which basket lines the server refused, from a 409 PRODUCT_UNAVAILABLE
 * (`details.unavailable[].line`) or a 422 invalid selection
 * (`details.issues[].path` = `items.N.modifierIds`).
 */
export function lineProblems(error: unknown): ReadonlyMap<number, LineProblem> {
  const problems = new Map<number, LineProblem>();
  if (!(error instanceof ApiError)) return problems;
  if (error.code === 'PRODUCT_UNAVAILABLE' && Array.isArray(error.details.unavailable)) {
    for (const entry of error.details.unavailable as unknown[]) {
      const line = (entry as { line?: unknown } | null)?.line;
      if (typeof line === 'number' && Number.isInteger(line)) problems.set(line, 'unavailable');
    }
  }
  if (
    error.code === 'VALIDATION_FAILED' &&
    error.details.reason === 'invalid_selection' &&
    Array.isArray(error.details.issues)
  ) {
    for (const issue of error.details.issues as unknown[]) {
      const path = (issue as { path?: unknown } | null)?.path;
      const match = typeof path === 'string' ? /^items\.(\d+)\./.exec(path) : null;
      if (match?.[1] !== undefined) problems.set(Number(match[1]), 'invalid');
    }
  }
  return problems;
}

/** The server's total after a PRICE_CHANGED, if the answer carries one. */
export function changedTotal(error: unknown): number | null {
  if (!(error instanceof ApiError) || error.code !== 'PRICE_CHANGED') return null;
  const total = error.details.totalGross;
  return typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? total : null;
}

export function conflictReason(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.code !== 'CONFLICT') return null;
  return typeof error.details.reason === 'string' ? error.details.reason : null;
}

/** The two tables of a 409 `other_table` (scanning another table's code), if that is the answer. */
export function otherTable(error: unknown): { current: string; scanned: string } | null {
  if (conflictReason(error) !== 'other_table' || !(error instanceof ApiError)) return null;
  const { currentTable, scannedTable } = error.details;
  return typeof currentTable === 'string' && typeof scannedTable === 'string'
    ? { current: currentTable, scanned: scannedTable }
    : null;
}
