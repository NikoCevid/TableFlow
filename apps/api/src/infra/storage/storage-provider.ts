/**
 * Port for PRIVATE object storage (QR images now, menu images later).
 *
 * Nothing stored here is ever reachable by URL: the API reads an object and
 * streams it to a caller it has authorised. Vendor code (S3 and friends) lives
 * only in adapters behind this interface.
 */
export interface StoredObject {
  readonly body: Buffer;
  readonly contentType: string;
}

export interface StorageProvider {
  /** Creates or replaces the object. */
  put(key: string, body: Buffer, options: { readonly contentType: string }): Promise<void>;
  /** The object, or undefined if there is none. */
  get(key: string): Promise<StoredObject | undefined>;
  /** Idempotent: deleting a missing object is not an error. */
  delete(key: string): Promise<void>;
}

export class InvalidStorageKeyError extends Error {
  constructor() {
    // The key is not echoed: it may come from somewhere it should not have.
    super('Invalid storage key');
    this.name = 'InvalidStorageKeyError';
  }
}

/**
 * Keys are built by the server, never taken from a request. They are still
 * validated at the port, so that a bug upstream cannot become a path traversal
 * in a file-based adapter or an unexpected prefix in a bucket.
 *
 *   venues/<uuid>/qr/<uuid>.png
 */
const SEGMENT = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export function assertValidStorageKey(key: string): void {
  if (key.length === 0 || key.length > 512) throw new InvalidStorageKeyError();
  const segments = key.split('/');
  if (segments.length > 8) throw new InvalidStorageKeyError();
  for (const segment of segments) {
    if (!SEGMENT.test(segment) || segment.includes('..')) throw new InvalidStorageKeyError();
  }
}

/** Storage key of a QR code image. */
export function qrImageKey(venueId: string, qrCodeId: string): string {
  return `venues/${venueId}/qr/${qrCodeId}.png`;
}
