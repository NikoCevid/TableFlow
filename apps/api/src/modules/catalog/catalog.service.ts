import { Inject, Injectable } from '@nestjs/common';
import { DB_ERROR_CODES, Prisma, type TransactionClient, sqlStateOf } from '@tableflow/database';
import type { I18nText, Station } from '@tableflow/types';
import type {
  CreateCatalogCategoryInput,
  CreateCatalogItemInput,
  UpdateCatalogCategoryInput,
  UpdateCatalogItemInput,
} from '@tableflow/validation';
import { AppError } from '../../common/errors/app-error.ts';
import { apiPath } from '../../common/http/api-paths.ts';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import {
  i18n,
  invalidField,
  nullableI18n,
  sameI18n,
  versionConflict,
} from '../menu/menu-common.ts';

/** The catalogue is read whole; past this many items it would need a search on the server. */
export const CATALOG_READ_LIMIT = 2000;

export interface CatalogCategoryView {
  readonly id: string;
  readonly name: I18nText;
  readonly sortOrder: number;
  /** Suggested to a venue that imports the category (A-205 phase 2c). */
  readonly station: Station;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CatalogItemView {
  readonly id: string;
  readonly categoryId: string;
  readonly name: I18nText;
  readonly description: I18nText | null;
  readonly imageId: string | null;
  readonly imagePath: string | null;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CatalogView {
  readonly categories: readonly CatalogCategoryView[];
  readonly items: readonly CatalogItemView[];
}

const CATEGORY_SELECT = {
  id: true,
  nameI18n: true,
  sortOrder: true,
  station: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

const ITEM_SELECT = {
  id: true,
  categoryId: true,
  nameI18n: true,
  descriptionI18n: true,
  imageId: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

interface CategoryRow {
  readonly id: string;
  readonly nameI18n: unknown;
  readonly sortOrder: number;
  readonly station: Station;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface ItemRow {
  readonly id: string;
  readonly categoryId: string;
  readonly nameI18n: unknown;
  readonly descriptionI18n: unknown;
  readonly imageId: string | null;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export function catalogImagePath(imageId: string): string {
  return apiPath(`/platform/catalog/images/${imageId}/content`);
}

export function toCatalogCategoryView(row: CategoryRow): CatalogCategoryView {
  return {
    id: row.id,
    name: i18n(row.nameI18n),
    sortOrder: row.sortOrder,
    station: row.station,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toCatalogItemView(row: ItemRow): CatalogItemView {
  return {
    id: row.id,
    categoryId: row.categoryId,
    name: i18n(row.nameI18n),
    description: nullableI18n(row.descriptionI18n),
    imageId: row.imageId,
    imagePath: row.imageId === null ? null : catalogImagePath(row.imageId),
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const nameTaken = (cause: unknown) =>
  new AppError('CONFLICT', { details: { reason: 'name_taken' }, cause });
const idTaken = () => new AppError('CONFLICT', { details: { reason: 'id_taken' } });

/**
 * The platform's product catalogue (A-194): categories and items, entered once
 * by a platform administrator and copied into venues by the import. Every
 * query runs in the administrator's own context (no venue): RLS shows the
 * catalogue only to an active platform administrator, so these routes have
 * that fence in the database too. Changes are audited with no venue
 * (`actor_type` PLATFORM), never in any venue's log.
 *
 * A create names its own id: sent again with the same body it answers the same
 * row (a lost answer, a second click); with another body, 409 id_taken.
 * Changes need If-Match. Nothing is ever deleted: a removal is soft.
 */
@Injectable()
export class CatalogService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private context(session: SessionContext) {
    return { userId: session.userId };
  }

  private auditBase(session: SessionContext, meta: RequestMeta) {
    return { actorType: 'PLATFORM' as const, actorUserId: session.userId, meta };
  }

  async view(session: SessionContext): Promise<CatalogView> {
    return this.db.snapshot(this.context(session), async (tx) => {
      const categories = await tx.catalogCategory.findMany({
        where: { deletedAt: null },
        select: CATEGORY_SELECT,
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });
      const items = await tx.catalogItem.findMany({
        where: { deletedAt: null, category: { deletedAt: null } },
        select: ITEM_SELECT,
        orderBy: [{ nameNorm: 'asc' }, { id: 'asc' }],
        take: CATALOG_READ_LIMIT,
      });
      return {
        categories: categories.map(toCatalogCategoryView),
        items: items.map(toCatalogItemView),
      };
    });
  }

  // ---- categories ----------------------------------------------------------------

  async createCategory(
    session: SessionContext,
    input: CreateCatalogCategoryInput,
    meta: RequestMeta,
  ): Promise<CatalogCategoryView> {
    try {
      return await this.db.run(this.context(session), async (tx) => {
        const existing = await tx.catalogCategory.findFirst({
          where: { id: input.id },
          select: { ...CATEGORY_SELECT, deletedAt: true },
        });
        if (existing !== null) {
          const same =
            existing.deletedAt === null &&
            sameI18n(i18n(existing.nameI18n), input.name) &&
            (input.sortOrder === undefined || input.sortOrder === existing.sortOrder) &&
            (input.station === undefined || input.station === existing.station);
          if (!same) throw idTaken();
          return toCatalogCategoryView(existing);
        }
        await tx.catalogCategory.createMany({
          data: [
            {
              id: input.id,
              nameI18n: input.name,
              // Kept by the database from the Croatian name.
              nameNorm: '',
              sortOrder: input.sortOrder ?? 0,
              ...(input.station === undefined ? {} : { station: input.station }),
              createdByUserId: session.userId,
            },
          ],
        });
        const created = await this.category(tx, input.id);
        await this.audit.record(tx, {
          ...this.auditBase(session, meta),
          action: 'catalog.category_created',
          entityType: 'catalog_category',
          entityId: input.id,
          after: { name: input.name, sort_order: created.sortOrder, station: created.station },
        });
        return created;
      });
    } catch (error) {
      if (sqlStateOf(error) === DB_ERROR_CODES.UNIQUE_VIOLATION) throw nameTaken(error);
      throw error;
    }
  }

  async updateCategory(
    session: SessionContext,
    categoryId: string,
    input: UpdateCatalogCategoryInput,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<CatalogCategoryView> {
    try {
      return await this.db.run(this.context(session), async (tx) => {
        const current = await this.lockCategory(tx, categoryId, expectedVersion);
        const name =
          input.name !== undefined && !sameI18n(current.name, input.name) ? input.name : undefined;
        const sortOrder =
          input.sortOrder !== undefined && input.sortOrder !== current.sortOrder
            ? input.sortOrder
            : undefined;
        const station =
          input.station !== undefined && input.station !== current.station
            ? input.station
            : undefined;
        if (name === undefined && sortOrder === undefined && station === undefined) return current;
        await tx.catalogCategory.updateMany({
          where: { id: categoryId, deletedAt: null },
          data: {
            ...(name === undefined ? {} : { nameI18n: name }),
            ...(sortOrder === undefined ? {} : { sortOrder }),
            ...(station === undefined ? {} : { station }),
            version: { increment: 1 },
          },
        });
        await this.audit.record(tx, {
          ...this.auditBase(session, meta),
          action: 'catalog.category_updated',
          entityType: 'catalog_category',
          entityId: categoryId,
          before: {
            ...(name === undefined ? {} : { name: current.name }),
            ...(sortOrder === undefined ? {} : { sort_order: current.sortOrder }),
            ...(station === undefined ? {} : { station: current.station }),
          },
          after: {
            ...(name === undefined ? {} : { name }),
            ...(sortOrder === undefined ? {} : { sort_order: sortOrder }),
            ...(station === undefined ? {} : { station }),
          },
        });
        return this.category(tx, categoryId);
      });
    } catch (error) {
      if (sqlStateOf(error) === DB_ERROR_CODES.UNIQUE_VIOLATION) throw nameTaken(error);
      throw error;
    }
  }

  /** Soft: refused while a live item is in it. */
  async removeCategory(
    session: SessionContext,
    categoryId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<void> {
    await this.db.run(this.context(session), async (tx) => {
      const current = await this.lockCategory(tx, categoryId, expectedVersion);
      const items = await tx.catalogItem.count({ where: { categoryId, deletedAt: null } });
      if (items > 0) {
        throw new AppError('CONFLICT', { details: { reason: 'category_not_empty' } });
      }
      await tx.catalogCategory.updateMany({
        where: { id: categoryId, deletedAt: null },
        data: { deletedAt: new Date(), version: { increment: 1 } },
      });
      await this.audit.record(tx, {
        ...this.auditBase(session, meta),
        action: 'catalog.category_deleted',
        entityType: 'catalog_category',
        entityId: categoryId,
        before: { name: current.name },
      });
    });
  }

  private async category(tx: TransactionClient, id: string): Promise<CatalogCategoryView> {
    const row = await tx.catalogCategory.findFirst({ where: { id }, select: CATEGORY_SELECT });
    if (row === null) throw new AppError('NOT_FOUND');
    return toCatalogCategoryView(row);
  }

  /** The live category, locked for the rest of the transaction, at the expected version. */
  private async lockCategory(
    tx: TransactionClient,
    id: string,
    expectedVersion: number,
  ): Promise<CatalogCategoryView> {
    const locked = await tx.$queryRaw<{ version: number }[]>`
      SELECT version FROM catalog_categories WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
    const row = locked[0];
    if (row === undefined) throw new AppError('NOT_FOUND');
    if (row.version !== expectedVersion) throw versionConflict(row.version);
    return this.category(tx, id);
  }

  // ---- items ---------------------------------------------------------------------

  async createItem(
    session: SessionContext,
    input: CreateCatalogItemInput,
    meta: RequestMeta,
  ): Promise<CatalogItemView> {
    try {
      return await this.db.run(this.context(session), async (tx) => {
        const existing = await tx.catalogItem.findFirst({
          where: { id: input.id },
          select: { ...ITEM_SELECT, deletedAt: true },
        });
        if (existing !== null) {
          const view = toCatalogItemView(existing);
          const same =
            existing.deletedAt === null &&
            view.categoryId === input.categoryId &&
            sameI18n(view.name, input.name) &&
            sameI18n(view.description, input.description ?? null) &&
            view.imageId === (input.imageId ?? null);
          if (!same) throw idTaken();
          return view;
        }
        await this.assertLiveCategory(tx, input.categoryId);
        const image = await this.readyImage(tx, input.imageId ?? null, 'imageId');
        await tx.catalogItem.createMany({
          data: [
            {
              id: input.id,
              categoryId: input.categoryId,
              nameI18n: input.name,
              nameNorm: '',
              ...(input.description === undefined || input.description === null
                ? {}
                : { descriptionI18n: input.description }),
              imageId: input.imageId ?? null,
              createdByUserId: session.userId,
            },
          ],
        });
        await this.audit.record(tx, {
          ...this.auditBase(session, meta),
          action: 'catalog.item_created',
          entityType: 'catalog_item',
          entityId: input.id,
          after: {
            name: input.name,
            category_id: input.categoryId,
            image_id: input.imageId ?? null,
            ...(image === null ? {} : { image_rights_note: image.rightsNote }),
          },
        });
        return this.item(tx, input.id);
      });
    } catch (error) {
      if (sqlStateOf(error) === DB_ERROR_CODES.UNIQUE_VIOLATION) throw nameTaken(error);
      throw error;
    }
  }

  async updateItem(
    session: SessionContext,
    itemId: string,
    input: UpdateCatalogItemInput,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<CatalogItemView> {
    try {
      return await this.db.run(this.context(session), async (tx) => {
        const current = await this.lockItem(tx, itemId, expectedVersion);
        const changes: Record<string, unknown> = {};
        const before: Record<string, unknown> = {};
        const after: Record<string, unknown> = {};
        if (input.categoryId !== undefined && input.categoryId !== current.categoryId) {
          await this.assertLiveCategory(tx, input.categoryId);
          changes.categoryId = input.categoryId;
          before.category_id = current.categoryId;
          after.category_id = input.categoryId;
        }
        if (input.name !== undefined && !sameI18n(current.name, input.name)) {
          changes.nameI18n = input.name;
          before.name = current.name;
          after.name = input.name;
        }
        if (input.description !== undefined && !sameI18n(current.description, input.description)) {
          changes.descriptionI18n = input.description;
          before.description = current.description;
          after.description = input.description;
        }
        if (input.imageId !== undefined && input.imageId !== current.imageId) {
          // A new picture brings its own right to use it (given when it was
          // uploaded): the audit names it with the change (A-194).
          const image = await this.readyImage(tx, input.imageId, 'imageId');
          changes.imageId = input.imageId;
          before.image_id = current.imageId;
          after.image_id = input.imageId;
          if (image !== null) after.image_rights_note = image.rightsNote;
        }
        if (Object.keys(changes).length === 0) return current;
        await tx.catalogItem.updateMany({
          where: { id: itemId, deletedAt: null },
          data: {
            ...(changes.categoryId === undefined ? {} : { categoryId: input.categoryId }),
            ...(changes.nameI18n === undefined ? {} : { nameI18n: input.name }),
            ...(changes.descriptionI18n === undefined
              ? {}
              : { descriptionI18n: input.description ?? Prisma.DbNull }),
            ...(changes.imageId === undefined ? {} : { imageId: input.imageId }),
            version: { increment: 1 },
          },
        });
        await this.audit.record(tx, {
          ...this.auditBase(session, meta),
          action: 'catalog.item_updated',
          entityType: 'catalog_item',
          entityId: itemId,
          before: before as Prisma.InputJsonValue,
          after: after as Prisma.InputJsonValue,
        });
        return this.item(tx, itemId);
      });
    } catch (error) {
      if (sqlStateOf(error) === DB_ERROR_CODES.UNIQUE_VIOLATION) throw nameTaken(error);
      throw error;
    }
  }

  /** Soft: it can no longer be added; the products made from it stay as they are. */
  async removeItem(
    session: SessionContext,
    itemId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<void> {
    await this.db.run(this.context(session), async (tx) => {
      const current = await this.lockItem(tx, itemId, expectedVersion);
      await tx.catalogItem.updateMany({
        where: { id: itemId, deletedAt: null },
        data: { deletedAt: new Date(), version: { increment: 1 } },
      });
      await this.audit.record(tx, {
        ...this.auditBase(session, meta),
        action: 'catalog.item_deleted',
        entityType: 'catalog_item',
        entityId: itemId,
        before: { name: current.name },
      });
    });
  }

  private async item(tx: TransactionClient, id: string): Promise<CatalogItemView> {
    const row = await tx.catalogItem.findFirst({ where: { id }, select: ITEM_SELECT });
    if (row === null) throw new AppError('NOT_FOUND');
    return toCatalogItemView(row);
  }

  private async lockItem(
    tx: TransactionClient,
    id: string,
    expectedVersion: number,
  ): Promise<CatalogItemView> {
    const locked = await tx.$queryRaw<{ version: number }[]>`
      SELECT version FROM catalog_items WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
    const row = locked[0];
    if (row === undefined) throw new AppError('NOT_FOUND');
    if (row.version !== expectedVersion) throw versionConflict(row.version);
    return this.item(tx, id);
  }

  private async assertLiveCategory(tx: TransactionClient, categoryId: string): Promise<void> {
    const category = await tx.catalogCategory.findFirst({
      where: { id: categoryId, deletedAt: null },
      select: { id: true },
    });
    if (category === null) throw invalidField('categoryId', 'invalid');
  }

  /** A READY, undeleted catalogue picture (with its right to use), or null for none. */
  private async readyImage(
    tx: TransactionClient,
    imageId: string | null,
    field: string,
  ): Promise<{ rightsNote: string } | null> {
    if (imageId === null) return null;
    const image = await tx.catalogImage.findFirst({
      where: { id: imageId, status: 'READY', deletedAt: null },
      select: { rightsNote: true },
    });
    const rightsNote = image?.rightsNote ?? null;
    if (rightsNote === null) throw invalidField(field, 'invalid');
    return { rightsNote };
  }
}
