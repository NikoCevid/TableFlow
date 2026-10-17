import { API_ORIGIN } from '../api.ts';

/** The PNG of a table's active QR code (staff only; the browser sends the session cookie). */
export function qrImageUrl(venueId: string, tableId: string): string {
  return `${API_ORIGIN}/api/v1/venues/${encodeURIComponent(venueId)}/tables/${encodeURIComponent(tableId)}/qr/image`;
}

/** An API-relative path (`/api/v1/...`) as an absolute URL the browser can load. */
export function apiUrl(path: string): string {
  return `${API_ORIGIN}${path}`;
}

/** The ETag of a table's QR state, for If-Match on rotate and revoke. */
export function qrIfMatch(activeQrCodeId: string | null): string {
  return `"${activeQrCodeId ?? 'none'}"`;
}
