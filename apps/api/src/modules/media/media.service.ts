import { Inject, Injectable } from '@nestjs/common';
import { DB_ERROR_CODES, type TransactionClient, sqlStateOf } from '@tableflow/database';
import { IMAGE_UPLOAD, MENU_LIMITS, STORED_IMAGE_CONTENT_TYPE, uuidv7 } from '@tableflow/shared';
import type { MediaStatus } from '@tableflow/types';
import type { CreateMediaUploadInput, CursorPagination } from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import { apiPath } from '../../common/http/api-paths.ts';
import type {
  GuestPrincipal,
  RequestMeta,
  StaffPrincipal,
} from '../../common/http/request-context.ts';
import { assertStillPermitted } from '../../common/security/staff-access.ts';
import { CLOCK, LOGGER, STORAGE_PROVIDER } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import type { AppLogger } from '../../infra/logging/logger.ts';
import {
  ObjectTooLargeError,
  type StorageProvider,
  type StoredObject,
  mediaKey,
  pendingUploadKey,
} from '../../infra/storage/storage-provider.ts';
import {
  ImageRejectedError,
  type ImageRejectionReason,
  type ProcessedImage,
  processImage,
} from './image-processing.ts';

const MEDIA_SELECT = {
  id: true,
  status: true,
  contentType: true,
  sizeBytes: true,
  width: true,
  height: true,
  createdAt: true,
} as const;

interface MediaRow {
  readonly id: string;
  readonly status: MediaStatus;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly createdAt: Date;
}

/** An image of the venue as staff see it. Never a storage key. */
export interface MediaView {
  readonly id: string;
  /** PENDING: announced, not processed yet. READY: can be shown and attached to a product. */
  readonly status: 'PENDING' | 'READY';
  /** READY: always image/webp. PENDING: what the upload was announced as. */
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly createdAt: Date;
  /** Where staff can fetch the image (relative to the API origin); null until it is READY. */
  readonly contentPath: string | null;
}

/** Where and how the client sends the bytes of an announced upload. */
export interface UploadInstructions {
  /**
   * `storage`: `url` is an absolute, pre-signed URL of the object storage; send
   *            the file there WITHOUT credentials.
   * `api`:     `url` is a path of this API; send the file there with the
   *            session cookie, like any other API call.
   */
  readonly via: 'storage' | 'api';
  readonly url: string;
  readonly method: 'PUT';
  /** Must be sent exactly as given. The body must have exactly the announced size. */
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: Date;
}

export interface MediaPage {
  readonly items: readonly MediaView[];
  /** Pass as `cursor` to get the next page; null on the last one. */
  readonly nextCursor: string | null;
}

/** An announced upload that was never completed is discarded after this long. */
const STALE_UPLOAD_MINUTES = 60;
/** How many stale uploads one request cleans up at most. */
const STALE_UPLOAD_BATCH = 25;

/**
 * Images of a venue (product pictures).
 *
 * An upload is UNTRUSTED from the moment it is announced until it has been
 * inspected and re-encoded:
 *
 *   1. `announce`  creates a PENDING row and says where to send the bytes
 *                  (straight to object storage with a pre-signed URL, or to
 *                  this API when the storage adapter has no such thing);
 *   2. the bytes land under the `uploads/` prefix, which is never served;
 *   3. `complete`  reads them back (bounded), runs them through the image
 *                  pipeline and stores the RESULT under the venue's media
 *                  prefix. Only then is the row READY. The original is deleted.
 *
 * Nothing a client uploaded is ever served as it arrived.
 */
@Injectable()
export class MediaService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LOGGER) private readonly logger: AppLogger,
  ) {}

  private context(principal: StaffPrincipal) {
    return { venueId: principal.venueId, userId: principal.userId };
  }

  private contentPath(venueId: string, mediaId: string): string {
    return apiPath(`/venues/${venueId}/media/${mediaId}/content`);
  }

  private view(venueId: string, row: MediaRow): MediaView {
    const ready = row.status === 'READY';
    return {
      id: row.id,
      status: ready ? 'READY' : 'PENDING',
      contentType: row.contentType,
      sizeBytes: row.sizeBytes,
      width: row.width,
      height: row.height,
      createdAt: row.createdAt,
      contentPath: ready ? this.contentPath(venueId, row.id) : null,
    };
  }

  /** Best effort: a leftover object is never served, a failed request is worse. */
  private async discard(keys: readonly string[], requestId: string): Promise<void> {
    for (const key of keys) {
      try {
        await this.storage.delete(key);
      } catch (error) {
        this.logger.warn({ err: error, request_id: requestId }, 'could not delete a stored image');
      }
    }
  }

  /** A live asset of the venue that is PENDING or READY, or NOT_FOUND. */
  private async find(
    tx: TransactionClient,
    principal: StaffPrincipal,
    mediaId: string,
  ): Promise<MediaRow> {
    const row = await tx.mediaAsset.findFirst({
      where: {
        id: mediaId,
        venueId: principal.venueId,
        deletedAt: null,
        status: { in: ['PENDING', 'READY'] },
      },
      select: MEDIA_SELECT,
    });
    if (row === null) throw new AppError('NOT_FOUND');
    return row;
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  /** READY images, newest first. */
  async list(principal: StaffPrincipal, page: CursorPagination): Promise<MediaPage> {
    const rows = await this.db.run(this.context(principal), (tx) =>
      tx.mediaAsset.findMany({
        where: {
          venueId: principal.venueId,
          deletedAt: null,
          status: 'READY',
          ...(page.cursor === undefined ? {} : { id: { lt: page.cursor } }),
        },
        select: MEDIA_SELECT,
        // UUIDv7: id order is creation order.
        orderBy: { id: 'desc' },
        take: page.limit + 1,
      }),
    );
    const items = rows.slice(0, page.limit);
    return {
      items: items.map((row) => this.view(principal.venueId, row)),
      nextCursor: rows.length > page.limit ? (items.at(-1)?.id ?? null) : null,
    };
  }

  async get(principal: StaffPrincipal, mediaId: string): Promise<MediaView> {
    const row = await this.db.run(this.context(principal), (tx) =>
      this.find(tx, principal, mediaId),
    );
    return this.view(principal.venueId, row);
  }

  /** The bytes of a READY image, for staff of the venue. */
  async content(principal: StaffPrincipal, mediaId: string): Promise<StoredObject> {
    const row = await this.db.run(this.context(principal), (tx) =>
      tx.mediaAsset.findFirst({
        where: { id: mediaId, venueId: principal.venueId, deletedAt: null, status: 'READY' },
        select: { storageKey: true },
      }),
    );
    if (row === null) throw new AppError('NOT_FOUND');
    return this.read(row.storageKey);
  }

  /**
   * The bytes of an image for a guest: only an image that the guest's own
   * venue currently shows on its menu (a visible product in a visible
   * category). An image that was merely uploaded is not public.
   */
  async guestContent(guest: GuestPrincipal, mediaId: string): Promise<StoredObject> {
    const row = await this.db.run({ venueId: guest.venueId }, (tx) =>
      tx.mediaAsset.findFirst({
        where: {
          id: mediaId,
          venueId: guest.venueId,
          deletedAt: null,
          status: 'READY',
          products: {
            some: { deletedAt: null, active: true, category: { deletedAt: null, active: true } },
          },
        },
        select: { storageKey: true },
      }),
    );
    if (row === null) throw new AppError('NOT_FOUND');
    return this.read(row.storageKey);
  }

  private async read(storageKey: string): Promise<StoredObject> {
    const object = await this.storage.get(storageKey);
    // The row says there is an image and storage does not have it.
    if (object === undefined)
      throw new AppError('NOT_FOUND', { details: { reason: 'image_missing' } });
    // Whatever the adapter reports: a READY image is the WebP we wrote.
    return { body: object.body, contentType: STORED_IMAGE_CONTENT_TYPE };
  }

  // ---------------------------------------------------------------------------
  // Uploading
  // ---------------------------------------------------------------------------

  /**
   * Announces an upload. The declared type and size only say what the upload
   * target accepts; what the file really is gets decided by `complete`.
   */
  async announce(
    principal: StaffPrincipal,
    input: CreateMediaUploadInput,
    meta: RequestMeta,
  ): Promise<{ media: MediaView; upload: UploadInstructions }> {
    const id = uuidv7();
    const now = this.clock.now();
    const uploadKey = pendingUploadKey(principal.venueId, id);
    const expiresAt = new Date(now.getTime() + IMAGE_UPLOAD.uploadUrlTtlSeconds * 1000);

    // Before the row exists: if signing fails, nothing was created.
    const direct = await this.storage.createUploadUrl(uploadKey, {
      contentType: input.contentType,
      contentLength: input.sizeBytes,
      expiresInSeconds: IMAGE_UPLOAD.uploadUrlTtlSeconds,
    });

    const { row, staleKeys } = await this.db.run(this.context(principal), async (tx) => {
      // Exclusive: serialises announcements of the venue, so the limit is exact.
      await assertStillPermitted(tx, principal, 'menu.write', 'exclusive');
      const stale = await this.expireStaleUploads(tx, principal, now);
      const count = await tx.mediaAsset.count({
        where: { venueId: principal.venueId, deletedAt: null },
      });
      if (count >= MENU_LIMITS.mediaAssetsPerVenue) {
        throw new AppError('CONFLICT', {
          details: { reason: 'too_many_images', limit: MENU_LIMITS.mediaAssetsPerVenue },
        });
      }
      await tx.mediaAsset.createMany({
        data: [
          {
            id,
            venueId: principal.venueId,
            storageKey: uploadKey,
            contentType: input.contentType,
            sizeBytes: input.sizeBytes,
            status: 'PENDING',
            createdByUserId: principal.userId,
            createdAt: now,
          },
        ],
      });
      const created = await tx.mediaAsset.findFirst({
        where: { id, venueId: principal.venueId },
        select: MEDIA_SELECT,
      });
      if (created === null) throw new Error('The media asset that was just created is not visible');
      return { row: created, staleKeys: stale };
    });
    await this.discard(staleKeys, meta.requestId);

    return {
      media: this.view(principal.venueId, row),
      upload:
        direct === undefined
          ? {
              via: 'api',
              url: this.contentPath(principal.venueId, id),
              method: 'PUT',
              headers: { 'content-type': input.contentType },
              expiresAt,
            }
          : {
              via: 'storage',
              url: direct.url,
              method: direct.method,
              headers: direct.headers,
              expiresAt: direct.expiresAt,
            },
    };
  }

  /**
   * Announced uploads that nobody completed are closed, so they stop counting
   * against the venue's limit. Returns the storage keys to discard after commit.
   */
  private async expireStaleUploads(
    tx: TransactionClient,
    principal: StaffPrincipal,
    now: Date,
  ): Promise<string[]> {
    const stale = await tx.mediaAsset.findMany({
      where: {
        venueId: principal.venueId,
        deletedAt: null,
        status: 'PENDING',
        createdAt: { lt: new Date(now.getTime() - STALE_UPLOAD_MINUTES * 60_000) },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: STALE_UPLOAD_BATCH,
    });
    if (stale.length === 0) return [];
    const ids = stale.map((row) => row.id);
    await tx.mediaAsset.updateMany({
      where: { id: { in: ids }, venueId: principal.venueId, status: 'PENDING', deletedAt: null },
      data: { status: 'REJECTED', deletedAt: now },
    });
    // Both keys: a completion may have been cut off between storing and committing.
    return ids.flatMap((id) => [
      pendingUploadKey(principal.venueId, id),
      mediaKey(principal.venueId, id),
    ]);
  }

  /**
   * With object storage the bytes never pass through this process. Checked
   * before a request body is read, so nobody can make the API buffer uploads
   * it would refuse anyway.
   */
  assertUploadsThroughApi(): void {
    if (this.storage.directUploads) {
      throw new AppError('CONFLICT', { details: { reason: 'direct_upload_required' } });
    }
  }

  /**
   * Receives the bytes of an announced upload through the API. Only when the
   * storage adapter cannot take uploads directly (local development, tests):
   * with object storage the bytes never pass through this process.
   *
   * The bytes are stored as an UNINSPECTED upload; nothing here looks at them.
   */
  async receive(
    principal: StaffPrincipal,
    mediaId: string,
    contentType: string | undefined,
    body: Buffer,
  ): Promise<void> {
    this.assertUploadsThroughApi();
    const uploadKey = pendingUploadKey(principal.venueId, mediaId);
    const now = this.clock.now();
    await this.db.run(this.context(principal), async (tx) => {
      await assertStillPermitted(tx, principal, 'menu.write');
      // The row is locked until the bytes are stored: a deletion of the asset
      // waits, and then removes what was stored, instead of leaving it behind.
      const rows = await tx.$queryRaw<
        { content_type: string; size_bytes: number; created_at: Date }[]
      >`
        SELECT content_type, size_bytes, created_at FROM media_assets
         WHERE id = ${mediaId}::uuid AND venue_id = ${principal.venueId}::uuid
           AND deleted_at IS NULL AND status = 'PENDING'
           FOR UPDATE`;
      const row = rows[0];
      if (row === undefined) throw new AppError('NOT_FOUND');
      if (now.getTime() > row.created_at.getTime() + IMAGE_UPLOAD.uploadUrlTtlSeconds * 1000) {
        throw new AppError('CONFLICT', { details: { reason: 'upload_expired' } });
      }
      // The same two promises a pre-signed URL holds the client to.
      if (contentType !== row.content_type || body.length !== row.size_bytes) {
        throw new AppError('VALIDATION_FAILED', {
          details: { reason: 'upload_does_not_match_announcement' },
        });
      }
      await this.storage.put(uploadKey, body, { contentType: row.content_type });
    });
  }

  /**
   * Inspects and re-encodes an uploaded file and makes the asset READY.
   *
   * Idempotent: completing a READY asset returns it. A file that is not an
   * acceptable image is refused (VALIDATION_FAILED with a fixed reason) and the
   * asset is closed; the client announces a new upload to try again.
   *
   * The image is processed OUTSIDE any database transaction (it takes time),
   * and the processed file is stored BEFORE the row says READY: a READY row
   * without its file would be a broken product picture, while a file without
   * a row is merely unused.
   */
  async complete(
    principal: StaffPrincipal,
    mediaId: string,
    meta: RequestMeta,
  ): Promise<MediaView> {
    const current = await this.db.run(this.context(principal), (tx) =>
      this.find(tx, principal, mediaId),
    );
    if (current.status === 'READY') return this.view(principal.venueId, current);

    const uploadKey = pendingUploadKey(principal.venueId, mediaId);
    const finalKey = mediaKey(principal.venueId, mediaId);

    let processed: ProcessedImage;
    try {
      let original: StoredObject | undefined;
      try {
        original = await this.storage.get(uploadKey, { maxBytes: IMAGE_UPLOAD.maxBytes });
      } catch (error) {
        if (error instanceof ObjectTooLargeError) throw new ImageRejectedError('too_large', error);
        throw error;
      }
      if (original === undefined) {
        // Nothing was uploaded (yet): not a rejection, the client may still upload.
        throw new AppError('CONFLICT', { details: { reason: 'upload_missing' } });
      }
      processed = await processImage(original.body);
    } catch (error) {
      if (!(error instanceof ImageRejectedError)) throw error;
      await this.reject(principal, mediaId, error.reason, meta);
      await this.discard([uploadKey], meta.requestId);
      throw new AppError('VALIDATION_FAILED', {
        details: { reason: 'image_rejected', why: error.reason },
        cause: error,
      });
    }

    await this.storage.put(finalKey, processed.body, { contentType: processed.contentType });

    let outcome: MediaRow | undefined;
    try {
      outcome = await this.db.run(this.context(principal), async (tx) => {
        await assertStillPermitted(tx, principal, 'menu.write');
        const updated = await tx.mediaAsset.updateMany({
          where: { id: mediaId, venueId: principal.venueId, deletedAt: null, status: 'PENDING' },
          data: {
            status: 'READY',
            storageKey: finalKey,
            contentType: processed.contentType,
            sizeBytes: processed.body.length,
            width: processed.width,
            height: processed.height,
          },
        });
        const row = await tx.mediaAsset.findFirst({
          where: { id: mediaId, venueId: principal.venueId, deletedAt: null, status: 'READY' },
          select: MEDIA_SELECT,
        });
        if (updated.count === 1) {
          await this.audit.record(tx, {
            venueId: principal.venueId,
            actorType: 'STAFF',
            actorUserId: principal.userId,
            action: 'media.uploaded',
            entityType: 'media_asset',
            entityId: mediaId,
            after: {
              size_bytes: processed.body.length,
              width: processed.width,
              height: processed.height,
            },
            meta,
          });
        }
        // count 0: someone else completed it (row is READY) or it was deleted (no row).
        return row ?? undefined;
      });
    } catch (error) {
      await this.discardIfClosed(principal, mediaId, finalKey, meta.requestId);
      throw error;
    }

    if (outcome === undefined) {
      // Deleted while it was being processed (a deletion is final): the file we
      // just stored belongs to nothing.
      await this.discard([finalKey, uploadKey], meta.requestId);
      throw new AppError('NOT_FOUND');
    }
    await this.discard([uploadKey], meta.requestId);
    return this.view(principal.venueId, outcome);
  }

  /**
   * After a failed completion transaction: removes the processed file ONLY if
   * the asset can no longer become READY (it is deleted or gone).
   *
   * While the asset is PENDING or READY the file is kept: a parallel completion
   * stores the same file under the same key and may be about to commit, and our
   * own commit may have gone through with only its acknowledgement lost.
   * Deleting then would leave a READY asset without its file, i.e. a broken
   * product picture. A kept file is removed when the asset is deleted or its
   * upload expires. If the state cannot be read, the file is kept too.
   */
  private async discardIfClosed(
    principal: StaffPrincipal,
    mediaId: string,
    finalKey: string,
    requestId: string,
  ): Promise<void> {
    try {
      const open = await this.db.run(this.context(principal), (tx) =>
        tx.mediaAsset.findFirst({
          where: {
            id: mediaId,
            venueId: principal.venueId,
            deletedAt: null,
            status: { in: ['PENDING', 'READY'] },
          },
          select: { id: true },
        }),
      );
      if (open !== null) return;
    } catch (error) {
      this.logger.warn(
        { err: error, request_id: requestId },
        'could not check the state of an image; its file is kept',
      );
      return;
    }
    await this.discard([finalKey], requestId);
  }

  /** Closes an asset whose upload was not an acceptable image. */
  private async reject(
    principal: StaffPrincipal,
    mediaId: string,
    reason: ImageRejectionReason,
    meta: RequestMeta,
  ): Promise<void> {
    await this.db.run(this.context(principal), async (tx) => {
      const updated = await tx.mediaAsset.updateMany({
        where: { id: mediaId, venueId: principal.venueId, deletedAt: null, status: 'PENDING' },
        data: { status: 'REJECTED', deletedAt: this.clock.now() },
      });
      if (updated.count !== 1) return;
      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: 'STAFF',
        actorUserId: principal.userId,
        action: 'media.rejected',
        entityType: 'media_asset',
        entityId: mediaId,
        after: { reason },
        meta,
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Deleting
  // ---------------------------------------------------------------------------

  /**
   * Soft delete. Refused while a product shows the image (the database
   * decides, so an attachment racing with the deletion cannot slip through).
   * The stored file is removed: nothing can refer to it any more.
   */
  async remove(principal: StaffPrincipal, mediaId: string, meta: RequestMeta): Promise<void> {
    try {
      await this.db.run(this.context(principal), async (tx) => {
        await assertStillPermitted(tx, principal, 'menu.write');
        const row = await this.find(tx, principal, mediaId);
        const updated = await tx.mediaAsset.updateMany({
          where: { id: mediaId, venueId: principal.venueId, deletedAt: null },
          data: { deletedAt: this.clock.now() },
        });
        if (updated.count !== 1) throw new AppError('NOT_FOUND');
        await this.audit.record(tx, {
          venueId: principal.venueId,
          actorType: 'STAFF',
          actorUserId: principal.userId,
          action: 'media.deleted',
          entityType: 'media_asset',
          entityId: mediaId,
          before: { status: row.status, size_bytes: row.sizeBytes },
          meta,
        });
      });
    } catch (error) {
      if (sqlStateOf(error) === DB_ERROR_CODES.MEDIA_IN_USE) {
        throw new AppError('CONFLICT', { details: { reason: 'image_in_use' }, cause: error });
      }
      throw error;
    }
    await this.discard(
      [pendingUploadKey(principal.venueId, mediaId), mediaKey(principal.venueId, mediaId)],
      meta.requestId,
    );
  }
}
