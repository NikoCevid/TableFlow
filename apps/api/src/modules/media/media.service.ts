import { Inject, Injectable } from '@nestjs/common';
import { DB_ERROR_CODES, type TransactionClient, sqlStateOf } from '@tableflow/database';
import { IMAGE_UPLOAD, MENU_LIMITS, STORED_IMAGE_CONTENT_TYPE, uuidv7 } from '@tableflow/shared';
import type { MediaStatus } from '@tableflow/types';
import type { CreateMediaUploadInput, CursorPagination } from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import { apiPath } from '../../common/http/api-paths.ts';
import type { GuestPrincipal, RequestMeta } from '../../common/http/request-context.ts';
import {
  type VenueActor,
  actorTypeOf,
  assertActorStillPermitted,
} from '../../common/security/staff-access.ts';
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
  ImageQueueFullError,
  ImageRejectedError,
  type ImageRejectionReason,
  ImageWorkQueue,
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

/** What the row lock returns: enough to decide, nothing to show. */
interface LockedAsset {
  readonly status: MediaStatus;
  readonly contentType: string;
  readonly sizeBytes: number;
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

/** An announced upload that was never completed is closed after this long. */
const STALE_UPLOAD_MINUTES = 60;
/** How many stale uploads one request cleans up at most. */
const STALE_UPLOAD_BATCH = 25;
/**
 * The transaction that stores the processed file holds a row lock while it
 * talks to the object storage; it gets more time than the default.
 */
const STORE_TRANSACTION_TIMEOUT_MS = 20_000;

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
 *
 * STORAGE KEYS are never read from the database: they are derived from the
 * venue of the authenticated principal and the id (and the database enforces
 * the same derivation), so no row can make this service read another venue's
 * object.
 *
 * THE PROCESSED FILE is written only while the asset's row is locked and
 * verified to be PENDING, in the transaction that makes it READY. A READY
 * asset's file is therefore never written again, and the file a READY row has
 * is the one its size, dimensions and audit entry describe.
 */
@Injectable()
export class MediaService {
  /** Bounds the memory uploads being inspected can take in this process. */
  private readonly work = new ImageWorkQueue();
  /** Assets this process is completing right now: one completion per asset at a time. */
  private readonly completing = new Set<string>();

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LOGGER) private readonly logger: AppLogger,
  ) {}

  /** Images being inspected and waiting in this process (for metrics and tests). */
  get workload(): { readonly running: number; readonly waiting: number } {
    return this.work.stats;
  }

  private context(principal: VenueActor) {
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

  /**
   * Best effort: a leftover object is never served, a failed request is worse.
   * (A sweep that removes what is left behind belongs to the worker.)
   */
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
    principal: VenueActor,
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

  /**
   * Locks the asset's row for the rest of the transaction and returns its
   * state, or undefined if this venue has no such live asset. Everything that
   * changes an asset or writes one of its files goes through this lock.
   */
  private async lock(
    tx: TransactionClient,
    principal: VenueActor,
    mediaId: string,
  ): Promise<LockedAsset | undefined> {
    const rows = await tx.$queryRaw<
      { status: MediaStatus; content_type: string; size_bytes: number; created_at: Date }[]
    >`
      SELECT status, content_type, size_bytes, created_at FROM media_assets
       WHERE id = ${mediaId}::uuid AND venue_id = ${principal.venueId}::uuid
         AND deleted_at IS NULL AND status IN ('PENDING', 'READY')
         FOR UPDATE`;
    const row = rows[0];
    return row === undefined
      ? undefined
      : {
          status: row.status,
          contentType: row.content_type,
          sizeBytes: row.size_bytes,
          createdAt: row.created_at,
        };
  }

  private isUploadWindowOver(createdAt: Date, now: Date): boolean {
    return now.getTime() > createdAt.getTime() + IMAGE_UPLOAD.uploadUrlTtlSeconds * 1000;
  }

  private isStale(createdAt: Date, now: Date): boolean {
    return now.getTime() > createdAt.getTime() + STALE_UPLOAD_MINUTES * 60_000;
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  /** READY images, newest first. */
  async list(principal: VenueActor, page: CursorPagination): Promise<MediaPage> {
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

  async get(principal: VenueActor, mediaId: string): Promise<MediaView> {
    const row = await this.db.run(this.context(principal), (tx) =>
      this.find(tx, principal, mediaId),
    );
    return this.view(principal.venueId, row);
  }

  /** The bytes of a READY image, for staff of the venue. */
  async content(principal: VenueActor, mediaId: string): Promise<StoredObject> {
    const row = await this.db.run(this.context(principal), (tx) =>
      tx.mediaAsset.findFirst({
        where: { id: mediaId, venueId: principal.venueId, deletedAt: null, status: 'READY' },
        select: { id: true },
      }),
    );
    if (row === null) throw new AppError('NOT_FOUND');
    return this.read(principal.venueId, row.id);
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
        select: { id: true },
      }),
    );
    if (row === null) throw new AppError('NOT_FOUND');
    return this.read(guest.venueId, row.id);
  }

  /** `venueId` is the caller's own venue, from the principal: the key is built from it. */
  private async read(venueId: string, mediaId: string): Promise<StoredObject> {
    const object = await this.storage.get(mediaKey(venueId, mediaId));
    if (object === undefined) {
      // The row says there is an image and storage does not have it.
      throw new AppError('NOT_FOUND', { details: { reason: 'image_missing' } });
    }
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
    principal: VenueActor,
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

    const { row, expired } = await this.db.run(this.context(principal), async (tx) => {
      // Exclusive: serialises announcements of the venue, so the limit is exact.
      await assertActorStillPermitted(tx, principal, 'menu.write', 'exclusive');
      const closed = await this.expireStaleUploads(tx, principal, now, meta);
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
      // A-218: who confirmed the right to use the picture, and when.
      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: 'media.rights_confirmed',
        entityType: 'media_asset',
        entityId: id,
        after: { rights_confirmed: input.rightsConfirmed },
        meta,
      });
      return { row: created, expired: closed };
    });
    await this.discard(
      expired.flatMap((expiredId) => [
        pendingUploadKey(principal.venueId, expiredId),
        // A completion may have been cut off after storing its result.
        mediaKey(principal.venueId, expiredId),
      ]),
      meta.requestId,
    );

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
   * against the venue's limit. Returns the ids that were ACTUALLY closed: an
   * asset that became READY in the meantime is not among them, so its file is
   * not discarded.
   */
  private async expireStaleUploads(
    tx: TransactionClient,
    principal: VenueActor,
    now: Date,
    meta: RequestMeta,
  ): Promise<string[]> {
    const before = new Date(now.getTime() - STALE_UPLOAD_MINUTES * 60_000);
    const closed = await tx.$queryRaw<{ id: string }[]>`
      UPDATE media_assets SET status = 'REJECTED', deleted_at = ${now}
       WHERE id IN (
               SELECT id FROM media_assets
                WHERE venue_id = ${principal.venueId}::uuid AND deleted_at IS NULL
                  AND status = 'PENDING' AND created_at < ${before}
                ORDER BY id
                LIMIT ${STALE_UPLOAD_BATCH}
                  FOR UPDATE SKIP LOCKED
             )
         AND status = 'PENDING' AND deleted_at IS NULL
      RETURNING id`;
    for (const { id } of closed) {
      await this.audit.record(tx, {
        venueId: principal.venueId,
        // Housekeeping that happens to run on this request: not the member's act.
        actorType: 'SYSTEM',
        action: 'media.upload_expired',
        entityType: 'media_asset',
        entityId: id,
        meta,
      });
    }
    return closed.map((row) => row.id);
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

  /** What an upload through the API must be: the same promises a pre-signed URL holds the client to. */
  private assertMatchesAnnouncement(
    row: Pick<LockedAsset, 'status' | 'contentType' | 'sizeBytes' | 'createdAt'>,
    contentType: string | undefined,
    length: number,
    now: Date,
  ): void {
    if (row.status !== 'PENDING') throw new AppError('NOT_FOUND');
    if (this.isUploadWindowOver(row.createdAt, now)) {
      throw new AppError('CONFLICT', { details: { reason: 'upload_expired' } });
    }
    if (contentType !== row.contentType || length !== row.sizeBytes) {
      throw new AppError('VALIDATION_FAILED', {
        details: { reason: 'upload_does_not_match_announcement' },
      });
    }
  }

  /**
   * Receives the bytes of an announced upload through the API. Only when the
   * storage adapter cannot take uploads directly (local development, tests):
   * with object storage the bytes never pass through this process.
   *
   * The announcement is checked against the request HEADERS first, and only
   * then is the body read (`readBody`): an upload for an unknown asset, of the
   * wrong type or of the wrong size costs no memory.
   *
   * The bytes are stored as an UNINSPECTED upload; nothing here looks at them.
   */
  async receive(
    principal: VenueActor,
    mediaId: string,
    contentType: string | undefined,
    declaredLength: number,
    readBody: () => Promise<Buffer>,
  ): Promise<void> {
    this.assertUploadsThroughApi();
    const announced = await this.db.run(this.context(principal), (tx) =>
      this.find(tx, principal, mediaId),
    );
    this.assertMatchesAnnouncement(announced, contentType, declaredLength, this.clock.now());

    const body = await readBody();

    const uploadKey = pendingUploadKey(principal.venueId, mediaId);
    await this.db.run(this.context(principal), async (tx) => {
      await assertActorStillPermitted(tx, principal, 'menu.write');
      // The row is locked until the bytes are stored: a deletion of the asset
      // waits, and then removes what was stored, instead of leaving it behind.
      const row = await this.lock(tx, principal, mediaId);
      if (row === undefined) throw new AppError('NOT_FOUND');
      this.assertMatchesAnnouncement(row, contentType, body.length, this.clock.now());
      await this.storage.put(uploadKey, body, { contentType: row.contentType });
    });
  }

  /**
   * Inspects and re-encodes an uploaded file and makes the asset READY.
   *
   * Idempotent: completing a READY asset returns it. A file that is not an
   * acceptable image is refused (VALIDATION_FAILED with a fixed reason) and the
   * asset is closed; the client announces a new upload to try again.
   */
  async complete(principal: VenueActor, mediaId: string, meta: RequestMeta): Promise<MediaView> {
    const current = await this.db.run(this.context(principal), (tx) =>
      this.find(tx, principal, mediaId),
    );
    if (current.status === 'READY') return this.view(principal.venueId, current);
    if (this.isStale(current.createdAt, this.clock.now())) {
      throw new AppError('CONFLICT', { details: { reason: 'upload_expired' } });
    }
    // One completion per asset at a time in this process: a double click or a
    // retry storm must not buffer the same upload many times over.
    if (this.completing.has(mediaId)) {
      throw new AppError('CONFLICT', {
        details: { reason: 'processing_in_progress' },
        headers: { 'Retry-After': '2' },
      });
    }
    this.completing.add(mediaId);
    try {
      return await this.inspectAndStore(principal, mediaId, meta);
    } finally {
      this.completing.delete(mediaId);
    }
  }

  private async inspectAndStore(
    principal: VenueActor,
    mediaId: string,
    meta: RequestMeta,
  ): Promise<MediaView> {
    const uploadKey = pendingUploadKey(principal.venueId, mediaId);
    const finalKey = mediaKey(principal.venueId, mediaId);

    // The image is processed OUTSIDE any database transaction (it takes time),
    // and inside the work queue: reading the upload is part of the bounded work.
    let processed: ProcessedImage;
    try {
      processed = await this.work.run(async () => {
        let original: StoredObject | undefined;
        try {
          original = await this.storage.get(uploadKey, { maxBytes: IMAGE_UPLOAD.maxBytes });
        } catch (error) {
          if (error instanceof ObjectTooLargeError) {
            throw new ImageRejectedError('too_large', error);
          }
          throw error;
        }
        if (original === undefined) {
          // Nothing was uploaded (yet): not a rejection, the client may still upload.
          throw new AppError('CONFLICT', { details: { reason: 'upload_missing' } });
        }
        return processImage(original.body);
      });
    } catch (error) {
      if (error instanceof ImageQueueFullError) {
        throw new AppError('RATE_LIMITED', {
          details: { reason: 'image_queue_full' },
          headers: { 'Retry-After': '5' },
          cause: error,
        });
      }
      if (!(error instanceof ImageRejectedError)) throw error;
      const completedElsewhere = await this.reject(principal, mediaId, error.reason, meta);
      // Another completion (of an earlier upload of this asset) won meanwhile.
      if (completedElsewhere !== undefined) {
        return this.view(principal.venueId, completedElsewhere);
      }
      await this.discard([uploadKey], meta.requestId);
      throw new AppError('VALIDATION_FAILED', {
        details: { reason: 'image_rejected', why: error.reason },
        cause: error,
      });
    }

    // The processed file is written ONLY under the row lock, with the asset
    // verified to be PENDING, in the transaction that makes it READY:
    //  - a READY asset's file is never written again (not by a second
    //    completion that inspected a different upload, not by a retry);
    //  - a deletion waits for this transaction and then removes the file;
    //  - if the commit fails after the file was stored, the asset is still
    //    PENDING and the next completion overwrites the same key.
    const outcome = await this.db.run(
      this.context(principal),
      async (tx) => {
        await assertActorStillPermitted(tx, principal, 'menu.write');
        const row = await this.lock(tx, principal, mediaId);
        if (row === undefined) return undefined;
        if (row.status === 'PENDING') {
          await this.storage.put(finalKey, processed.body, { contentType: processed.contentType });
          await tx.mediaAsset.updateMany({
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
          await this.audit.record(tx, {
            venueId: principal.venueId,
            actorType: actorTypeOf(principal),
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
        // Otherwise it is READY already: completed by someone else. Nothing is written.
        return this.find(tx, principal, mediaId);
      },
      { timeoutMs: STORE_TRANSACTION_TIMEOUT_MS },
    );

    if (outcome === undefined) {
      // Deleted while it was being processed. Whoever deleted it removes the
      // files; nothing was written here.
      throw new AppError('NOT_FOUND');
    }
    await this.discard([uploadKey], meta.requestId);
    return this.view(principal.venueId, outcome);
  }

  /**
   * Closes an asset whose upload was not an acceptable image. If the asset is
   * no longer PENDING because another completion made it READY, that row is
   * returned and nothing is closed.
   */
  private async reject(
    principal: VenueActor,
    mediaId: string,
    reason: ImageRejectionReason,
    meta: RequestMeta,
  ): Promise<MediaRow | undefined> {
    return this.db.run(this.context(principal), async (tx) => {
      const row = await this.lock(tx, principal, mediaId);
      if (row === undefined) return undefined;
      if (row.status === 'READY') return this.find(tx, principal, mediaId);
      await tx.mediaAsset.updateMany({
        where: { id: mediaId, venueId: principal.venueId, deletedAt: null, status: 'PENDING' },
        data: { status: 'REJECTED', deletedAt: this.clock.now() },
      });
      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: 'media.rejected',
        entityType: 'media_asset',
        entityId: mediaId,
        after: { reason },
        meta,
      });
      return undefined;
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
  async remove(principal: VenueActor, mediaId: string, meta: RequestMeta): Promise<void> {
    try {
      await this.db.run(this.context(principal), async (tx) => {
        await assertActorStillPermitted(tx, principal, 'menu.write');
        const row = await this.lock(tx, principal, mediaId);
        if (row === undefined) throw new AppError('NOT_FOUND');
        await tx.mediaAsset.updateMany({
          where: { id: mediaId, venueId: principal.venueId, deletedAt: null },
          data: { deletedAt: this.clock.now() },
        });
        await this.audit.record(tx, {
          venueId: principal.venueId,
          actorType: actorTypeOf(principal),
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
