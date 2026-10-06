import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import {
  type GetOptions,
  InvalidStorageKeyError,
  ObjectTooLargeError,
  type StorageProvider,
  type StoredObject,
  type UploadTarget,
  assertValidStorageKey,
} from './storage-provider.ts';

const META_SUFFIX = '.meta.json';

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * Keeps objects as files under one directory. For development and single-node
 * staging; not allowed in production (packages/config), because a container's
 * disk is neither durable nor shared between instances.
 *
 * Files are private to the process user (0600 / 0700) and written atomically
 * (temporary file + rename), so a reader never sees half an object.
 */
export class LocalStorageProvider implements StorageProvider {
  readonly directUploads = false;

  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  /** Absolute path of the key, guaranteed to be inside the root. */
  private pathOf(key: string): string {
    assertValidStorageKey(key);
    // The metadata sidecar of one object must not be addressable as another object.
    if (key.endsWith(META_SUFFIX)) throw new InvalidStorageKeyError();
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new InvalidStorageKeyError();
    return path;
  }

  private async writeAtomically(path: string, content: Buffer | string): Promise<void> {
    const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  async put(key: string, body: Buffer, options: { readonly contentType: string }): Promise<void> {
    const path = this.pathOf(key);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // Metadata first: an object that exists always has its content type.
    await this.writeAtomically(
      path + META_SUFFIX,
      JSON.stringify({ contentType: options.contentType }),
    );
    await this.writeAtomically(path, body);
  }

  async get(key: string, options: GetOptions = {}): Promise<StoredObject | undefined> {
    const path = this.pathOf(key);
    try {
      if (options.maxBytes !== undefined && (await stat(path)).size > options.maxBytes) {
        throw new ObjectTooLargeError();
      }
      const [body, meta] = await Promise.all([
        readFile(path),
        readFile(path + META_SUFFIX, 'utf8'),
      ]);
      const parsed = JSON.parse(meta) as { contentType?: unknown };
      if (typeof parsed.contentType !== 'string') return undefined;
      return { body, contentType: parsed.contentType };
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    const path = this.pathOf(key);
    await rm(path, { force: true });
    await rm(path + META_SUFFIX, { force: true });
  }

  /** A directory has no upload URLs: bytes go through the API's own upload endpoint. */
  createUploadUrl(key: string): Promise<UploadTarget | undefined> {
    try {
      this.pathOf(key);
      return Promise.resolve(undefined);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('storage failure'));
    }
  }
}
