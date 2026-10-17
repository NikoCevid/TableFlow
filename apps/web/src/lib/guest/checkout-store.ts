import type { CheckoutKey } from './checkout.ts';

const STORAGE_KEY = 'tf-checkout';

/**
 * The checkout's Idempotency-Key survives a reload of the page: after a lost
 * answer the guest can reload and send again, and the server still answers
 * with the order it created (if it did) instead of creating another.
 */
export function loadCheckoutKey(): CheckoutKey | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    const value = JSON.parse(raw) as Partial<CheckoutKey>;
    return typeof value.key === 'string' && typeof value.fingerprint === 'string'
      ? { key: value.key, fingerprint: value.fingerprint }
      : null;
  } catch {
    return null;
  }
}

export function saveCheckoutKey(key: CheckoutKey | null): void {
  try {
    if (key === null) window.sessionStorage.removeItem(STORAGE_KEY);
    else window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(key));
  } catch {
    // Without storage the key lives as long as the page.
  }
}
