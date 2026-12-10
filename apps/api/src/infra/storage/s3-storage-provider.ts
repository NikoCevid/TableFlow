import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  type GetOptions,
  ObjectTooLargeError,
  type StorageProvider,
  type StoredObject,
  type UploadTarget,
  type UploadUrlOptions,
  assertValidStorageKey,
} from './storage-provider.ts';

export interface S3StorageConfig {
  readonly bucket: string;
  readonly region: string;
  /** For S3-compatible services (leave undefined for AWS). */
  readonly endpoint?: string | undefined;
  /** Path-style addressing (`host/bucket/key`), which some compatible services need. */
  readonly forcePathStyle: boolean;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /**
   * `false`: no upload URLs are handed out and uploads come through the API
   * (A-217). For a service whose CORS cannot be limited to our origin, or
   * that has no lifecycle rule for abandoned uploads (Supabase Storage).
   */
  readonly directUploads?: boolean | undefined;
}

/**
 * S3 (or an S3-compatible service) as PRIVATE object storage.
 *
 * The bucket must not allow public access: the API reads objects and streams
 * them to callers it has authorised, and hands out short-lived upload URLs for
 * exactly one key, type and size. Nothing here ever produces a public URL or a
 * download URL.
 *
 * This is the only file that knows the vendor.
 */
export class S3StorageProvider implements StorageProvider {
  readonly directUploads: boolean;

  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: S3StorageConfig, client?: S3Client) {
    this.bucket = config.bucket;
    this.directUploads = config.directUploads ?? true;
    this.client =
      client ??
      new S3Client({
        region: config.region,
        ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
        forcePathStyle: config.forcePathStyle,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
        // Checksums only where the operation requires one. The SDK default
        // ("when supported") would bake the CRC32 of an EMPTY body into every
        // pre-signed upload URL, and a store that checks it would then refuse
        // every real upload.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        // Fail fast instead of holding a request open behind a stalled store.
        maxAttempts: 2,
        requestHandler: { connectionTimeout: 3000, requestTimeout: 15_000 },
      });
  }

  async put(key: string, body: Buffer, options: { readonly contentType: string }): Promise<void> {
    assertValidStorageKey(key);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: options.contentType,
        ContentLength: body.length,
      }),
    );
  }

  async get(key: string, options: GetOptions = {}): Promise<StoredObject | undefined> {
    assertValidStorageKey(key);
    let response;
    try {
      response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    const stream = response.Body as
      (AsyncIterable<Uint8Array> & { destroy?: () => void }) | undefined;
    if (stream === undefined) return undefined;
    const maxBytes = options.maxBytes ?? Infinity;
    const release = (): void => {
      stream.destroy?.();
    };
    if ((response.ContentLength ?? 0) > maxBytes) {
      // Do not read it at all; release the connection.
      release();
      throw new ObjectTooLargeError();
    }
    // The declared length is not trusted (and may be absent): the read itself
    // is bounded, so an oversized object is never held in memory.
    const chunks: Uint8Array[] = [];
    let received = 0;
    for await (const chunk of stream) {
      received += chunk.length;
      if (received > maxBytes) {
        release();
        throw new ObjectTooLargeError();
      }
      chunks.push(chunk);
    }
    return {
      body: Buffer.concat(chunks, received),
      contentType: response.ContentType ?? 'application/octet-stream',
    };
  }

  async delete(key: string): Promise<void> {
    assertValidStorageKey(key);
    // S3 answers success for a key that does not exist: already idempotent.
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /**
   * A presigned PUT for exactly this key. Content-Type and Content-Length are
   * part of the signature: an upload of another type or size is refused by the
   * store itself, before a single byte reaches the API.
   */
  async createUploadUrl(key: string, options: UploadUrlOptions): Promise<UploadTarget | undefined> {
    assertValidStorageKey(key);
    if (!this.directUploads) return undefined;
    const url = await getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: options.contentType,
        ContentLength: options.contentLength,
      }),
      {
        expiresIn: options.expiresInSeconds,
        signableHeaders: new Set(['content-type', 'content-length']),
      },
    );
    return {
      url,
      method: 'PUT',
      headers: { 'Content-Type': options.contentType },
      expiresAt: new Date(Date.now() + options.expiresInSeconds * 1000),
    };
  }
}

/**
 * Only "this key does not exist". Any other failure (also a 404 for a missing
 * bucket, i.e. a misconfiguration) must surface as an error, not look like an
 * object that was never uploaded.
 */
function isMissing(error: unknown): boolean {
  return error instanceof S3ServiceException && error.name === 'NoSuchKey';
}
