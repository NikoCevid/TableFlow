import type { PendingCheckout } from './checkout.ts';

const STORAGE_KEY = 'tf-pending-order';

/**
 * The pending order survives a reload of the page (or the browser restoring
 * the tab): the guest can come back and it is resolved first.
 */
export function loadPending(): PendingCheckout | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (typeof value !== 'object' || value === null) return null;
    const { key, fingerprint, request } = value;
    if (typeof key !== 'string' || typeof fingerprint !== 'string') return null;
    if (typeof request !== 'object' || request === null) return null;
    const { items, expectedTotal } = request as Record<string, unknown>;
    if (!Array.isArray(items) || typeof expectedTotal !== 'number') return null;
    // Sent again exactly as stored: the server validates it like any request.
    return { key, fingerprint, request: request as PendingCheckout['request'] };
  } catch {
    return null;
  }
}

export function savePending(pending: PendingCheckout | null): void {
  try {
    if (pending === null) window.sessionStorage.removeItem(STORAGE_KEY);
    else window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(pending));
  } catch {
    // Without storage the pending order lives as long as the page.
  }
}
