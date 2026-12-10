import { Inject, Injectable } from '@nestjs/common';
import type { TransactionClient } from '@tableflow/database';
import { IMAGE_UPLOAD, STORED_IMAGE_CONTENT_TYPE, uuidv7 } from '@tableflow/shared';
import type { MediaStatus } from '@tableflow/types';
import type { CreateCatalogImageInput } from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import { CLOCK, LOGGER, STORAGE_PROVIDER } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import type { AppLogger } from '../../infra/logging/logger.ts';
import {
  ObjectTooLargeError,
  type StorageProvider,
  type StoredObject,
  catalogMediaKey,
  catalogUploadKey,
} from '../../infra/storage/storage-provider.ts';
import {
  ImageQueueFullError,
  ImageRejectedError,
  ImageWorkQueue,
  type ProcessedImage,
  processImage,
} from '../media/image-processing.ts';
import { catalogImagePath } from './catalog.service.ts';

/** Pictures the catalogue may hold at most (uploads included). */
const CATALOG_IMAGES_LIMIT = 5000;
const STORE_TRANSACTION_TIMEOUT_MS = 20_000;

const IMAGE_SELECT = {
  id: true,
  status: true,
  contentType: true,
  sizeBytes: true,
  width: true,
  height: true,
  rightsNote: true,
  createdAt: true,
} as const;

interface ImageRow {
  readonly id: string;
  readonly status: MediaStatus;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly rightsNote: string | null;
  readonly createdAt: Date;
}

export interface CatalogImageView {
  readonly id: string;
  readonly status: MediaStatus;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly width: number | null;
  readonly height: number | null;
  /** The right to use the picture, as given when it was uploaded. */
  readonly rightsNote: string;
  readonly createdAt: Date;
  readonly contentPath: string | null;
}

export interface CatalogUploadInstructions {
  readonly via: 'storage' | 'api';
  readonly url: string;
  readonly method: 'PUT';
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: Date;
}

/**
 * Pictures of the platform's catalogue (A-194), the same way as a venue's
 * (MediaService): announced with the right to use it, sent to object storage
 * (or through this API), then inspected and re-encoded to WebP by the same
 * pipeline (`processImage`: JPEG, PNG or WebP in, never SVG) before it is
 * READY. What was uploaded is never served as it arrived. Storage keys are
 * derived from the id (`uploads/catalog/…`, `catalog/media/….webp`), never
 * read from the database. Every query runs in the administrator's own
 * context: RLS shows the catalogue to a platform administrator only.
 */
@Injectable()
export class CatalogImagesService {
  private readonly work = new ImageWorkQueue();
  private readonly completing = new Set<string>();

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LOGGER) private readonly logger: AppLogger,
  ) {}

  private context(session: SessionContext) {
    return { userId: session.userId };
  }

  private view(row: ImageRow): CatalogImageView {
    return {
      id: row.id,
      status: row.status,
      contentType: row.contentType,
      sizeBytes: row.sizeBytes,
      width: row.width,
      height: row.height,
      rightsNote: row.rightsNote ?? '',
      createdAt: row.createdAt,
      contentPath: row.status === 'READY' ? catalogImagePath(row.id) : null,
    };
  }

  private async find(tx: TransactionClient, imageId: string): Promise<ImageRow> {
    const row = await tx.catalogImage.findFirst({
      where: { id: imageId, deletedAt: null, status: { in: ['PENDING', 'READY'] } },
      select: IMAGE_SELECT,
    });
    if (row === null) throw new AppError('NOT_FOUND');
    return row;
  }

  private async lock(tx: TransactionClient, imageId: string): Promise<ImageRow | undefined> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM catalog_images
       WHERE id = ${imageId}::uuid AND deleted_at IS NULL AND status IN ('PENDING', 'READY')
         FOR UPDATE`;
    return rows[0] === undefined ? undefined : this.find(tx, imageId);
  }

  async announce(
    session: SessionContext,
    input: CreateCatalogImageInput,
    meta: RequestMeta,
  ): Promise<{ image: CatalogImageView; upload: CatalogUploadInstructions }> {
    const id = uuidv7();
    const now = this.clock.now();
    const uploadKey = catalogUploadKey(id);
    const expiresAt = new Date(now.getTime() + IMAGE_UPLOAD.uploadUrlTtlSeconds * 1000);
    const direct = await this.storage.createUploadUrl(uploadKey, {
      contentType: input.contentType,
      contentLength: input.sizeBytes,
      expiresInSeconds: IMAGE_UPLOAD.uploadUrlTtlSeconds,
    });
    const row = await this.db.run(this.context(session), async (tx) => {
      const count = await tx.catalogImage.count({ where: { deletedAt: null } });
      if (count >= CATALOG_IMAGES_LIMIT) {
        throw new AppError('CONFLICT', {
          details: { reason: 'too_many_images', limit: CATALOG_IMAGES_LIMIT },
        });
      }
      await tx.catalogImage.createMany({
        data: [
          {
            id,
            storagePath: uploadKey,
            contentType: input.contentType,
            sizeBytes: input.sizeBytes,
            status: 'PENDING',
            rightsNote: input.rightsNote,
            createdByUserId: session.userId,
            createdAt: now,
          },
        ],
      });
      await this.audit.record(tx, {
        actorType: 'PLATFORM',
        actorUserId: session.userId,
        action: 'catalog.image_announced',
        entityType: 'catalog_image',
        entityId: id,
        after: { rights_note: input.rightsNote, rights_confirmed: input.rightsConfirmed },
        meta,
      });
      return this.find(tx, id);
    });
    return {
      image: this.view(row),
      upload:
        direct === undefined
          ? {
              via: 'api',
              url: catalogImagePath(id),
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

  assertUploadsThroughApi(): void {
    if (this.storage.directUploads) {
      throw new AppError('CONFLICT', { details: { reason: 'direct_upload_required' } });
    }
  }

  private assertMatchesAnnouncement(
    row: ImageRow,
    contentType: string | undefined,
    length: number,
  ): void {
    if (row.status !== 'PENDING') throw new AppError('NOT_FOUND');
    const now = this.clock.now();
    if (now.getTime() > row.createdAt.getTime() + IMAGE_UPLOAD.uploadUrlTtlSeconds * 1000) {
      throw new AppError('CONFLICT', { details: { reason: 'upload_expired' } });
    }
    if (contentType !== row.contentType || length !== row.sizeBytes) {
      throw new AppError('VALIDATION_FAILED', {
        details: { reason: 'upload_does_not_match_announcement' },
      });
    }
  }

  /** The bytes of an announced upload, through the API (no object storage): stored uninspected. */
  async receive(
    session: SessionContext,
    imageId: string,
    contentType: string | undefined,
    declaredLength: number,
    readBody: () => Promise<Buffer>,
  ): Promise<void> {
    this.assertUploadsThroughApi();
    const announced = await this.db.run(this.context(session), (tx) => this.find(tx, imageId));
    this.assertMatchesAnnouncement(announced, contentType, declaredLength);
    const body = await readBody();
    await this.db.run(this.context(session), async (tx) => {
      const row = await this.lock(tx, imageId);
      if (row === undefined) throw new AppError('NOT_FOUND');
      this.assertMatchesAnnouncement(row, contentType, body.length);
      await this.storage.put(catalogUploadKey(imageId), body, { contentType: row.contentType });
    });
  }

  /** Inspects and re-encodes the upload; READY afterwards. Idempotent. */
  async complete(
    session: SessionContext,
    imageId: string,
    meta: RequestMeta,
  ): Promise<CatalogImageView> {
    const current = await this.db.run(this.context(session), (tx) => this.find(tx, imageId));
    if (current.status === 'READY') return this.view(current);
    if (this.completing.has(imageId)) {
      throw new AppError('CONFLICT', {
        details: { reason: 'processing_in_progress' },
        headers: { 'Retry-After': '2' },
      });
    }
    this.completing.add(imageId);
    try {
      return await this.inspectAndStore(session, imageId, meta);
    } finally {
      this.completing.delete(imageId);
    }
  }

  private async inspectAndStore(
    session: SessionContext,
    imageId: string,
    meta: RequestMeta,
  ): Promise<CatalogImageView> {
    const uploadKey = catalogUploadKey(imageId);
    const finalKey = catalogMediaKey(imageId);
    let processed: ProcessedImage;
    try {
      processed = await this.work.run(async () => {
        let original: StoredObject | undefined;
        try {
          original = await this.storage.get(uploadKey, { maxBytes: IMAGE_UPLOAD.maxBytes });
        } catch (error) {
          if (error instanceof ObjectTooLargeError)
            throw new ImageRejectedError('too_large', error);
          throw error;
        }
        if (original === undefined) {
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
      await this.db.run(this.context(session), async (tx) => {
        await tx.catalogImage.updateMany({
          where: { id: imageId, status: 'PENDING', deletedAt: null },
          data: { status: 'REJECTED', deletedAt: this.clock.now() },
        });
        await this.audit.record(tx, {
          actorType: 'PLATFORM',
          actorUserId: session.userId,
          action: 'catalog.image_rejected',
          entityType: 'catalog_image',
          entityId: imageId,
          after: { reason: error.reason },
          meta,
        });
      });
      await this.discard([uploadKey], meta.requestId);
      throw new AppError('VALIDATION_FAILED', {
        details: { reason: 'image_rejected', why: error.reason },
        cause: error,
      });
    }

    const outcome = await this.db.run(
      this.context(session),
      async (tx) => {
        const row = await this.lock(tx, imageId);
        if (row === undefined) return undefined;
        if (row.status === 'PENDING') {
          await this.storage.put(finalKey, processed.body, { contentType: processed.contentType });
          await tx.catalogImage.updateMany({
            where: { id: imageId, deletedAt: null, status: 'PENDING' },
            data: {
              status: 'READY',
              storagePath: finalKey,
              contentType: processed.contentType,
              sizeBytes: processed.body.length,
              width: processed.width,
              height: processed.height,
            },
          });
          await this.audit.record(tx, {
            actorType: 'PLATFORM',
            actorUserId: session.userId,
            action: 'catalog.image_uploaded',
            entityType: 'catalog_image',
            entityId: imageId,
            after: {
              size_bytes: processed.body.length,
              width: processed.width,
              height: processed.height,
              rights_note: row.rightsNote,
            },
            meta,
          });
        }
        return this.find(tx, imageId);
      },
      { timeoutMs: STORE_TRANSACTION_TIMEOUT_MS },
    );
    if (outcome === undefined) throw new AppError('NOT_FOUND');
    await this.discard([uploadKey], meta.requestId);
    return this.view(outcome);
  }

  /** The bytes of a READY picture, for the platform. */
  async content(session: SessionContext, imageId: string): Promise<StoredObject> {
    const row = await this.db.run(this.context(session), (tx) =>
      tx.catalogImage.findFirst({
        where: { id: imageId, deletedAt: null, status: 'READY' },
        select: { id: true },
      }),
    );
    if (row === null) throw new AppError('NOT_FOUND');
    const object = await this.storage.get(catalogMediaKey(row.id));
    if (object === undefined) {
      throw new AppError('NOT_FOUND', { details: { reason: 'image_missing' } });
    }
    return { body: object.body, contentType: STORED_IMAGE_CONTENT_TYPE };
  }

  private async discard(keys: readonly string[], requestId: string): Promise<void> {
    for (const key of keys) {
      try {
        await this.storage.delete(key);
      } catch (error) {
        this.logger.warn({ err: error, request_id: requestId }, 'could not delete a stored image');
      }
    }
  }
}
