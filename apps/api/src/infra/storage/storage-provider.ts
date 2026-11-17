/**
 * Port for PRIVATE object storage (QR images, menu images, uploads waiting
 * to be inspected).
 *
 * Nothing stored here is ever reachable by a public URL: the API reads an
 * object and streams it to a caller it has authorised. The one thing handed
 * to a client is a short-lived URL to UPLOAD one object. Vendor code (S3 and
 * friends) lives only in adapters behind this interface.
 */
export interface StoredObject {
  readonly body: Buffer;
  readonly contentType: string;
}

/** Where a client can send one object directly, without the bytes passing through the API. */
export interface UploadTarget {
  readonly url: string;
  readonly method: 'PUT';
  /** Headers the client must send exactly as given (they are part of the signature). */
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: Date;
}

export interface UploadUrlOptions {
  readonly contentType: string;
  /** The exact number of bytes the upload must have. */
  readonly contentLength: number;
  readonly expiresInSeconds: number;
}

export interface GetOptions {
  /** Refuse (ObjectTooLargeError) instead of reading an object larger than this. */
  readonly maxBytes?: number;
}

export interface StorageProvider {
  /**
   * Whether clients upload straight to this storage (`createUploadUrl` returns
   * a target). When false, uploads go through the API's own upload endpoint.
   */
  readonly directUploads: boolean;
  /** Creates or replaces the object. */
  put(key: string, body: Buffer, options: { readonly contentType: string }): Promise<void>;
  /** The object, or undefined if there is none. */
  get(key: string, options?: GetOptions): Promise<StoredObject | undefined>;
  /** Idempotent: deleting a missing object is not an error. */
  delete(key: string): Promise<void>;
  /**
   * A short-lived URL the client uploads ONE object to, of exactly the given
   * type and size, under exactly this key. `undefined` when the adapter has no
   * such thing (local disk): the caller then offers its own upload endpoint.
   *
   * Whatever arrives through such a URL is UNTRUSTED until it has been
   * inspected and re-encoded; it must never be served as it is.
   */
  createUploadUrl(key: string, options: UploadUrlOptions): Promise<UploadTarget | undefined>;
}

export class ObjectTooLargeError extends Error {
  constructor() {
    super('Stored object is larger than allowed');
    this.name = 'ObjectTooLargeError';
  }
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
 *   venues/<uuid>/media/<uuid>.webp
 *   uploads/venues/<uuid>/<uuid>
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

/**
 * Storage key of an upload that has not been inspected yet. A separate prefix
 * on purpose: a bucket lifecycle rule can expire abandoned uploads, and nothing
 * under it is ever served.
 */
export function pendingUploadKey(venueId: string, mediaAssetId: string): string {
  return `uploads/venues/${venueId}/${mediaAssetId}`;
}

/** Storage key of a processed (re-encoded) image. */
export function mediaKey(venueId: string, mediaAssetId: string): string {
  return `venues/${venueId}/media/${mediaAssetId}.webp`;
}

/** Storage key of a catalogue picture's upload, not inspected yet (A-194). Never served. */
export function catalogUploadKey(imageId: string): string {
  return `uploads/catalog/${imageId}`;
}

/** Storage key of a processed (re-encoded) catalogue picture (A-194). */
export function catalogMediaKey(imageId: string): string {
  return `catalog/media/${imageId}.webp`;
}

/** Storage key of a QR code image. */
export function qrImageKey(venueId: string, qrCodeId: string): string {
  return `venues/${venueId}/qr/${qrCodeId}.png`;
}
