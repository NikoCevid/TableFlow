/**
 * The Idempotency-Key of a checkout. One key per request body: a retry of
 * the same order (a double tap, a lost answer, "try again") reuses it, so the
 * server answers with the order it already created instead of creating a
 * second one. A different body (the basket or the agreed total changed) gets
 * a new key.
 */
export interface CheckoutKey {
  readonly key: string;
  readonly fingerprint: string;
}

/** Canonical JSON: the same request always gives the same text. */
export function fingerprint(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

export function keyFor(
  current: CheckoutKey | null,
  request: unknown,
  newKey: () => string,
): CheckoutKey {
  const print = fingerprint(request);
  if (current !== null && current.fingerprint === print) return current;
  return { key: newKey(), fingerprint: print };
}
