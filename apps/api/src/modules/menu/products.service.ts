import { Inject, Injectable } from '@nestjs/common';
import { DB_ERROR_CODES, Prisma, type TransactionClient, sqlStateOf } from '@tableflow/database';
import { MENU_LIMITS, uuidv7 } from '@tableflow/shared';
import type {
  CreateProductInput,
  ListProductsQuery,
  ProductBasePriceInput,
  UpdateProductInput,
} from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import type { VenueActor } from '../../common/security/staff-access.ts';
import { CLOCK } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import { appendOutboxEvent } from '../../infra/outbox/outbox.ts';
import {
  type BasePriceFields,
  automatic,
  basePriceColumns,
  basePriceVenue,
  chosen,
  sameBasePrice,
} from './base-price.ts';
import {
  announceMenuChanged,
  DISPLAY_ORDER,
  PRODUCT_SELECT,
  type ProductView,
  changesOf,
  context,
  invalidField,
  limitReached,
  lockMenu,
  pick,
  sameI18n,
  sameList,
  staffAudit,
  toProductView,
  versionConflict,
} from './menu-common.ts';

type EditableProduct = Pick<
  ProductView,
  | 'categoryId'
  | 'name'
  | 'description'
  | 'imageId'
  | 'priceGross'
  | 'active'
  | 'available'
  | 'sortOrder'
  | 'modifierGroupIds'
>;

/**
 * Products of a venue's menu.
 *
 * The price is the gross price in minor units and the source of truth for
 * every order placed from now on; orders already placed keep the price they
 * were placed at (they carry their own snapshot). Every price change is
 * written to the audit trail as its own entry.
 *
 * The base price (A-225) is a separate fact: the price on a past date, for the
 * guest to compare with. A change of the price never changes it. A product
 * introduced after the venue's reference date gets it by itself, once: with its
 * first price.
 */
@Injectable()
export class ProductsService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(principal: VenueActor, query: ListProductsQuery): Promise<ProductView[]> {
    const rows = await this.db.run(context(principal), (tx) =>
      tx.product.findMany({
        where: {
          venueId: principal.venueId,
          deletedAt: null,
          ...(query.categoryId === undefined ? {} : { categoryId: query.categoryId }),
        },
        select: PRODUCT_SELECT,
        orderBy: [...DISPLAY_ORDER],
        take: MENU_LIMITS.productsPerVenue,
      }),
    );
    return rows.map((row) => toProductView(principal.venueId, row));
  }

  async get(principal: VenueActor, productId: string): Promise<ProductView> {
    const row = await this.db.run(context(principal), (tx) => this.find(tx, principal, productId));
    if (row === null) throw new AppError('NOT_FOUND');
    return toProductView(principal.venueId, row);
  }

  private find(tx: TransactionClient, principal: VenueActor, productId: string) {
    return tx.product.findFirst({
      where: { id: productId, venueId: principal.venueId, deletedAt: null },
      select: PRODUCT_SELECT,
    });
  }

  // ---------------------------------------------------------------------------
  // What a product may refer to. Called under the menu lock.
  // ---------------------------------------------------------------------------

  private async assertCategory(
    tx: TransactionClient,
    principal: VenueActor,
    categoryId: string,
  ): Promise<void> {
    const category = await tx.category.findFirst({
      where: { id: categoryId, venueId: principal.venueId, deletedAt: null },
      select: { id: true },
    });
    if (category === null) throw invalidField('categoryId', 'unknown_category');
  }

  /** The image must be one of this venue's images, processed and not deleted. */
  private async assertImage(
    tx: TransactionClient,
    principal: VenueActor,
    imageId: string,
  ): Promise<void> {
    const image = await tx.mediaAsset.findFirst({
      where: { id: imageId, venueId: principal.venueId, deletedAt: null },
      select: { status: true },
    });
    if (image === null || image.status === 'REJECTED')
      throw invalidField('imageId', 'unknown_image');
    if (image.status !== 'READY') throw invalidField('imageId', 'image_not_ready');
  }

  private async assertGroups(
    tx: TransactionClient,
    principal: VenueActor,
    groupIds: readonly string[],
  ): Promise<void> {
    if (groupIds.length === 0) return;
    const found = await tx.modifierGroup.count({
      where: { id: { in: [...groupIds] }, venueId: principal.venueId, deletedAt: null },
    });
    if (found !== groupIds.length) throw invalidField('modifierGroupIds', 'unknown_modifier_group');
  }

  /**
   * Makes the product offer exactly `desired`, in that order. An attachment
   * that existed before is revived rather than duplicated (one row per pair).
   */
  private async setGroups(
    tx: TransactionClient,
    principal: VenueActor,
    productId: string,
    desired: readonly string[],
    now: Date,
  ): Promise<void> {
    const pair = { venueId: principal.venueId, productId };
    const existing = await tx.productModifierGroup.findMany({
      where: pair,
      select: { modifierGroupId: true, deletedAt: true, sortOrder: true },
    });
    const byGroup = new Map(existing.map((link) => [link.modifierGroupId, link]));

    for (const [index, modifierGroupId] of desired.entries()) {
      const link = byGroup.get(modifierGroupId);
      if (link === undefined) {
        await tx.productModifierGroup.createMany({
          data: [{ ...pair, modifierGroupId, sortOrder: index, createdAt: now }],
        });
      } else if (link.deletedAt !== null || link.sortOrder !== index) {
        await tx.productModifierGroup.updateMany({
          where: { ...pair, modifierGroupId },
          data: { deletedAt: null, sortOrder: index },
        });
      }
    }
    const keep = new Set(desired);
    const dropped = existing
      .filter((link) => link.deletedAt === null && !keep.has(link.modifierGroupId))
      .map((link) => link.modifierGroupId);
    if (dropped.length > 0) {
      await tx.productModifierGroup.updateMany({
        where: { ...pair, modifierGroupId: { in: dropped }, deletedAt: null },
        data: { deletedAt: now },
      });
    }
  }

  /** The image was deleted between our check and the write: the database refused it. */
  private translate(error: unknown): unknown {
    if (sqlStateOf(error) === DB_ERROR_CODES.IMAGE_NOT_READY) {
      return invalidField('imageId', 'unknown_image', error);
    }
    return error;
  }

  // ---------------------------------------------------------------------------
  // Changes
  // ---------------------------------------------------------------------------

  async create(
    principal: VenueActor,
    input: CreateProductInput,
    meta: RequestMeta,
  ): Promise<ProductView> {
    const id = uuidv7();
    const now = this.clock.now();
    const groupIds = input.modifierGroupIds ?? [];
    try {
      return await this.db.run(context(principal), async (tx) => {
        await lockMenu(tx, principal);
        const count = await tx.product.count({
          where: { venueId: principal.venueId, deletedAt: null },
        });
        if (count >= MENU_LIMITS.productsPerVenue) {
          throw limitReached('too_many_products', MENU_LIMITS.productsPerVenue);
        }
        await this.assertCategory(tx, principal, input.categoryId);
        if (input.imageId !== undefined && input.imageId !== null) {
          await this.assertImage(tx, principal, input.imageId);
        }
        await this.assertGroups(tx, principal, groupIds);
        const venue = await basePriceVenue(tx, principal.venueId, now);
        const basePrice =
          input.basePriceGross === undefined && input.basePriceDate === undefined
            ? automatic(venue, input.priceGross, now)
            : chosen(venue, { basePriceGross: null, basePriceDate: null }, input);

        await tx.product.createMany({
          data: [
            {
              id,
              venueId: principal.venueId,
              categoryId: input.categoryId,
              nameI18n: input.name,
              ...(input.description === undefined || input.description === null
                ? {}
                : { descriptionI18n: input.description }),
              imageId: input.imageId ?? null,
              priceGross: input.priceGross,
              ...basePriceColumns(basePrice),
              active: input.active ?? true,
              available: input.available ?? true,
              sortOrder: input.sortOrder ?? 0,
              createdAt: now,
            },
          ],
        });
        await this.setGroups(tx, principal, id, groupIds, now);

        const created = await this.find(tx, principal, id);
        if (created === null) throw new Error('The product that was just created is not visible');
        const view = toProductView(principal.venueId, created);
        await announceMenuChanged(
          tx,
          principal.venueId,
          { type: 'product', id, version: view.version },
          now,
        );
        await this.audit.record(tx, {
          ...staffAudit(principal, meta),
          action: 'product.created',
          entityType: 'product',
          entityId: id,
          after: {
            categoryId: view.categoryId,
            name: view.name,
            priceGross: view.priceGross,
            basePriceGross: view.basePriceGross,
            basePriceDate: view.basePriceDate,
            active: view.active,
            available: view.available,
            sortOrder: view.sortOrder,
            imageId: view.imageId,
            modifierGroupIds: [...view.modifierGroupIds],
          },
        });
        return view;
      });
    } catch (error) {
      throw this.translate(error);
    }
  }

  /**
   * Sold out, or back on offer: the one change every role may make (A-184). No
   * If-Match: there is only this field, and the last tap is the truth. The
   * version still moves, so an editor with the whole product open cannot put the
   * old value back unnoticed. Orders already sent are not touched.
   */
  async setAvailability(
    principal: VenueActor,
    productId: string,
    available: boolean,
    meta: RequestMeta,
  ): Promise<{ changed: boolean; id: string; available: boolean; version: number }> {
    const now = this.clock.now();
    return this.db.run(context(principal), async (tx) => {
      await lockMenu(tx, principal, 'menu.availability');
      const row = await this.find(tx, principal, productId);
      if (row === null) throw new AppError('NOT_FOUND');
      if (row.available === available) {
        return { changed: false, id: productId, available, version: row.version };
      }
      const version = row.version + 1;
      await tx.product.updateMany({
        where: { id: productId, venueId: principal.venueId, deletedAt: null },
        data: { available, version },
      });
      await this.audit.record(tx, {
        ...staffAudit(principal, meta),
        action: 'product.availability_changed',
        entityType: 'product',
        entityId: productId,
        before: { available: row.available },
        // A-223, 5: the name as it was, for the log once the product is renamed or gone.
        after: { available, subject: { name: toProductView(principal.venueId, row).name } },
      });
      await this.announceAvailability(tx, principal, productId, version, now);
      return { changed: true, id: productId, available, version };
    });
  }

  /**
   * A product's price, nothing else (A-213: the owner's one change of the
   * menu). With If-Match: the owner may have read the price a while ago, and a
   * stale price must not overwrite a newer one. The same price again changes
   * nothing and writes nothing. Audited as `product.price_changed`, as a price
   * changed by the platform's editor. Orders already sent keep their own price.
   * The base price stays as it is, unless this is the first price of a product
   * introduced on the reference date or after it (A-225, A-225 B).
   */
  async setPrice(
    principal: VenueActor,
    productId: string,
    priceGross: number,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<ProductView> {
    try {
      return await this.db.run(context(principal), async (tx) => {
        await lockMenu(tx, principal, 'menu.price');
        const row = await this.find(tx, principal, productId);
        if (row === null) throw new AppError('NOT_FOUND');
        const current = toProductView(principal.venueId, row);
        if (current.priceGross === priceGross) return current;
        if (row.version !== expectedVersion) throw versionConflict(row.version);
        const now = this.clock.now();
        const basePrice = await this.basePriceWithPrice(tx, principal, current, priceGross, now);
        await tx.product.updateMany({
          where: { id: productId, venueId: principal.venueId, deletedAt: null },
          data: { priceGross, ...basePriceColumns(basePrice), version: { increment: 1 } },
        });
        // A-214, 5: a guest with the menu open sees the new price at once.
        await announceMenuChanged(
          tx,
          principal.venueId,
          { type: 'product', id: productId, version: row.version + 1 },
          now,
        );
        await this.audit.record(tx, {
          ...staffAudit(principal, meta),
          action: 'product.price_changed',
          entityType: 'product',
          entityId: productId,
          before: { priceGross: current.priceGross },
          after: { priceGross, subject: { name: current.name } },
        });
        await this.auditBasePrice(tx, principal, current, basePrice, meta);
        const after = await this.find(tx, principal, productId);
        if (after === null) throw new AppError('NOT_FOUND');
        return toProductView(principal.venueId, after);
      });
    } catch (error) {
      throw this.translate(error);
    }
  }

  /**
   * The base price that goes with a new price: the one the product has, always.
   * Only a product that has none, was not priced until now and was introduced
   * on the reference date or after it gets one, with this first price (A-225, A-225 B).
   */
  private async basePriceWithPrice(
    tx: TransactionClient,
    principal: VenueActor,
    current: ProductView,
    priceGross: number,
    now: Date,
  ): Promise<BasePriceFields> {
    if (current.basePriceGross !== null || current.priceGross !== 0) return current;
    const venue = await basePriceVenue(tx, principal.venueId, now);
    return automatic(venue, priceGross, current.createdAt);
  }

  /** A base price is its own audit entry, like a price; nothing when it did not change. */
  private async auditBasePrice(
    tx: TransactionClient,
    principal: VenueActor,
    current: ProductView,
    next: BasePriceFields,
    meta: RequestMeta,
  ): Promise<void> {
    if (sameBasePrice(current, next)) return;
    await this.audit.record(tx, {
      ...staffAudit(principal, meta),
      action: 'product.base_price_changed',
      entityType: 'product',
      entityId: current.id,
      before: pick(current, ['basePriceGross', 'basePriceDate']),
      after: {
        basePriceGross: next.basePriceGross,
        basePriceDate: next.basePriceDate,
        subject: { name: current.name },
      },
    });
  }

  /**
   * A product's base price and its date, nothing else (A-225): the owner and
   * the platform. With If-Match, like the price; the same again changes nothing
   * and writes nothing. Guests with the menu open see it at once.
   */
  async setBasePrice(
    principal: VenueActor,
    productId: string,
    input: ProductBasePriceInput,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<ProductView> {
    const now = this.clock.now();
    return this.db.run(context(principal), async (tx) => {
      await lockMenu(tx, principal, 'menu.base_price');
      const row = await this.find(tx, principal, productId);
      if (row === null) throw new AppError('NOT_FOUND');
      const current = toProductView(principal.venueId, row);
      const next = chosen(await basePriceVenue(tx, principal.venueId, now), current, input);
      if (sameBasePrice(current, next)) return current;
      if (row.version !== expectedVersion) throw versionConflict(row.version);
      await tx.product.updateMany({
        where: { id: productId, venueId: principal.venueId, deletedAt: null },
        data: { ...basePriceColumns(next), version: { increment: 1 } },
      });
      await announceMenuChanged(
        tx,
        principal.venueId,
        { type: 'product', id: productId, version: row.version + 1 },
        now,
      );
      await this.auditBasePrice(tx, principal, current, next, meta);
      const after = await this.find(tx, principal, productId);
      if (after === null) throw new AppError('NOT_FOUND');
      return toProductView(principal.venueId, after);
    });
  }

  /** Tells the boards and the guests of the venue to read the menu again. */
  private async announceAvailability(
    tx: TransactionClient,
    principal: VenueActor,
    productId: string,
    version: number,
    now: Date,
  ): Promise<void> {
    await appendOutboxEvent(tx, {
      venueId: principal.venueId,
      type: 'product.availability_changed',
      aggregateType: 'product',
      aggregateId: productId,
      payload: { version },
      createdAt: now,
    });
  }

  /** `expectedVersion` is the version the editor read (If-Match); a stale one changes nothing. */
  async update(
    principal: VenueActor,
    productId: string,
    input: UpdateProductInput,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<ProductView> {
    const now = this.clock.now();
    try {
      return await this.db.run(context(principal), async (tx) => {
        await lockMenu(tx, principal);
        const row = await this.find(tx, principal, productId);
        if (row === null) throw new AppError('NOT_FOUND');
        if (row.version !== expectedVersion) throw versionConflict(row.version);

        const current = toProductView(principal.venueId, row);
        const { basePriceGross, basePriceDate, ...editable } = input;
        const changed = changesOf<EditableProduct>(current, editable, {
          name: sameI18n,
          description: sameI18n,
          modifierGroupIds: sameList,
        });
        const fields = Object.keys(changed) as (keyof EditableProduct)[];
        const basePrice =
          basePriceGross === undefined && basePriceDate === undefined
            ? changed.priceGross === undefined
              ? current
              : await this.basePriceWithPrice(tx, principal, current, changed.priceGross, now)
            : chosen(await basePriceVenue(tx, principal.venueId, now), current, {
                basePriceGross,
                basePriceDate,
              });
        const basePriceChanged = !sameBasePrice(current, basePrice);
        if (fields.length === 0 && !basePriceChanged) return current;

        if (changed.categoryId !== undefined) {
          await this.assertCategory(tx, principal, changed.categoryId);
        }
        if (changed.imageId !== undefined && changed.imageId !== null) {
          await this.assertImage(tx, principal, changed.imageId);
        }
        if (changed.modifierGroupIds !== undefined) {
          await this.assertGroups(tx, principal, changed.modifierGroupIds);
        }

        await tx.product.updateMany({
          where: { id: productId, venueId: principal.venueId, deletedAt: null },
          data: {
            ...(changed.categoryId === undefined ? {} : { categoryId: changed.categoryId }),
            ...(changed.name === undefined ? {} : { nameI18n: changed.name }),
            ...(changed.description === undefined
              ? {}
              : // Prisma's way of writing SQL NULL into a JSON column.
                { descriptionI18n: changed.description ?? Prisma.DbNull }),
            ...(changed.imageId === undefined ? {} : { imageId: changed.imageId }),
            ...(changed.priceGross === undefined ? {} : { priceGross: changed.priceGross }),
            ...(basePriceChanged ? basePriceColumns(basePrice) : {}),
            ...(changed.active === undefined ? {} : { active: changed.active }),
            ...(changed.available === undefined ? {} : { available: changed.available }),
            ...(changed.sortOrder === undefined ? {} : { sortOrder: changed.sortOrder }),
            version: { increment: 1 },
          },
        });
        if (changed.modifierGroupIds !== undefined) {
          await this.setGroups(tx, principal, productId, changed.modifierGroupIds, now);
        }

        // A price change is its own audit entry, so the price history of a
        // product can be read without wading through renames and reorderings.
        const { priceGross, ...other } = changed;
        if (priceGross !== undefined) {
          await this.audit.record(tx, {
            ...staffAudit(principal, meta),
            action: 'product.price_changed',
            entityType: 'product',
            entityId: productId,
            before: { priceGross: current.priceGross },
            after: { priceGross, subject: { name: current.name } },
          });
        }
        await this.auditBasePrice(tx, principal, current, basePrice, meta);
        const otherFields = Object.keys(other) as (keyof typeof other)[];
        if (otherFields.length > 0) {
          await this.audit.record(tx, {
            ...staffAudit(principal, meta),
            action: 'product.updated',
            entityType: 'product',
            entityId: productId,
            before: pick(current, otherFields),
            after: { ...other, subject: { name: current.name } },
          });
        }
        if (changed.available !== undefined) {
          await this.announceAvailability(tx, principal, productId, row.version + 1, now);
        }
        // Anything else a guest sees (A-214, 5): the price, the name, the picture...
        if (
          priceGross !== undefined ||
          basePriceChanged ||
          otherFields.some((field) => field !== 'available')
        ) {
          await announceMenuChanged(
            tx,
            principal.venueId,
            { type: 'product', id: productId, version: row.version + 1 },
            now,
          );
        }

        const after = await this.find(tx, principal, productId);
        if (after === null) throw new AppError('NOT_FOUND');
        return toProductView(principal.venueId, after);
      });
    } catch (error) {
      throw this.translate(error);
    }
  }

  /**
   * Soft delete: the product leaves the menu, the row stays (orders refer to
   * it and keep their own snapshot of its name and price).
   */
  async remove(
    principal: VenueActor,
    productId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<void> {
    await this.db.run(context(principal), async (tx) => {
      await lockMenu(tx, principal);
      const row = await this.find(tx, principal, productId);
      if (row === null) throw new AppError('NOT_FOUND');
      if (row.version !== expectedVersion) throw versionConflict(row.version);
      const current = toProductView(principal.venueId, row);
      await tx.product.updateMany({
        where: { id: productId, venueId: principal.venueId, deletedAt: null },
        data: { deletedAt: this.clock.now(), version: { increment: 1 } },
      });
      await announceMenuChanged(
        tx,
        principal.venueId,
        { type: 'product', id: productId, version: row.version + 1 },
        this.clock.now(),
      );
      await this.audit.record(tx, {
        ...staffAudit(principal, meta),
        action: 'product.deleted',
        entityType: 'product',
        entityId: productId,
        before: {
          categoryId: current.categoryId,
          name: current.name,
          priceGross: current.priceGross,
        },
      });
    });
  }
}
