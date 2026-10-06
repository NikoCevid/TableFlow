import {
  type GetOptions,
  ObjectTooLargeError,
  type StorageProvider,
  type StoredObject,
  type UploadTarget,
  type UploadUrlOptions,
  assertValidStorageKey,
} from './storage-provider.ts';

/** TEST ONLY. Keeps objects in process; tests can inspect and fail it. */
export class InMemoryStorageProvider implements StorageProvider {
  /**
   * Tests set this to stand in for object storage with pre-signed uploads; the
   * "upload" is then a test writing into `objects`.
   */
  directUploads = false;
  readonly objects = new Map<string, StoredObject>();
  /** When set, the next put() rejects (to test that a storage failure leaves no half-made state). */
  failNextPut = false;
  /** When set, the next delete() rejects (clean-up must be best effort). */
  failNextDelete = false;
  /** Every key that was written, in order (to prove that something was written once, or never). */
  readonly puts: string[] = [];
  /** While set, every get() waits for it (to hold work in progress at a known point). */
  holdGets: Promise<void> | undefined;

  /** Like a real adapter, every failure (also an invalid key) is a rejected promise. */
  private run<T>(key: string, operation: () => T): Promise<T> {
    try {
      assertValidStorageKey(key);
      return Promise.resolve(operation());
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('storage failure'));
    }
  }

  put(key: string, body: Buffer, options: { readonly contentType: string }): Promise<void> {
    return this.run(key, () => {
      if (this.failNextPut) {
        this.failNextPut = false;
        throw new Error('simulated storage failure');
      }
      this.objects.set(key, { body: Buffer.from(body), contentType: options.contentType });
      this.puts.push(key);
    });
  }

  async get(key: string, options: GetOptions = {}): Promise<StoredObject | undefined> {
    await this.holdGets;
    return this.run(key, () => {
      const stored = this.objects.get(key);
      if (stored !== undefined && stored.body.length > (options.maxBytes ?? Infinity)) {
        throw new ObjectTooLargeError();
      }
      return stored === undefined
        ? undefined
        : { body: Buffer.from(stored.body), contentType: stored.contentType };
    });
  }

  delete(key: string): Promise<void> {
    return this.run(key, () => {
      if (this.failNextDelete) {
        this.failNextDelete = false;
        throw new Error('simulated storage failure');
      }
      this.objects.delete(key);
    });
  }

  /** No direct uploads unless a test asks for them: bytes go through the API's own endpoint. */
  createUploadUrl(key: string, options?: UploadUrlOptions): Promise<UploadTarget | undefined> {
    return this.run(key, () => {
      if (!this.directUploads || options === undefined) return undefined;
      return {
        url: `https://storage.test/${key}?signature=test`,
        method: 'PUT' as const,
        headers: {
          'content-type': options.contentType,
          'content-length': String(options.contentLength),
        },
        expiresAt: new Date(Date.now() + options.expiresInSeconds * 1000),
      };
    });
  }
}
