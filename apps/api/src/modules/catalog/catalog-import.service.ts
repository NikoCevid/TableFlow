import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import type { Prisma, TransactionClient } from '@tableflow/database';
import { MENU_LIMITS, uuidv7 } from '@tableflow/shared';
import type { I18nText, Station } from '@tableflow/types';
import type { CatalogImportInput } from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import {
  type PlatformVenueActor,
  assertActorStillPermitted,
} from '../../common/security/staff-access.ts';
import { CLOCK, ENV, LOGGER, STORAGE_PROVIDER } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import { claimIdempotencyKey, rememberResponse } from '../../infra/idempotency/idempotency.ts';
import type { AppLogger } from '../../infra/logging/logger.ts';
import {
  type StorageProvider,
  catalogMediaKey,
  mediaKey,
  pendingUploadKey,
} from '../../infra/storage/storage-provider.ts';
import { i18n, invalidField, limitReached, lockMenu, nullableI18n } from '../menu/menu-common.ts';
import {
  type CatalogCategoryView,
  type CatalogItemView,
  toCatalogCategoryView,
  toCatalogItemView,
} from './catalog.service.ts';

export type ImportTarget =
  | {
      readonly kind: 'existing';
      readonly categoryId: string;
      readonly name: I18nText;
      readonly hidden: boolean;
    }
  | { readonly kind: 'new'; readonly name: I18nText };

export interface VenueCatalogView {
  readonly categories: readonly CatalogCategoryView[];
  readonly items: readonly (CatalogItemView & {
    readonly alreadyInMenu: number;
    readonly target: ImportTarget;
  })[];
}

export interface CatalogImported {
  readonly products: readonly string[];
  readonly categoriesCreated: number;
  readonly images: number;
  readonly skipped: readonly { catalogItemId: string; reason: 'already_in_menu' }[];
}

export interface CatalogImportOutcome {
  readonly status: number;
  readonly body: Prisma.JsonValue | CatalogImported;
  readonly replayed: boolean;
}

interface VenueCategory {
  readonly id: string;
  readonly nameI18n: unknown;
  readonly active: boolean;
  readonly key: string;
}

/**
 * "Dodaj iz kataloga" (A-194 c): a platform administrator adds catalogue items
 * to a venue's menu. Each becomes a NEW product of the venue: its name and
 * description copied, its picture copied as a new file of the venue, price 0
 * and hidden until the venue prices it; the venue's product keeps only the
 * origin (`catalog_item_id`). A later change of the catalogue changes no venue.
 *
 *  - The category: the venue's live category (hidden ones too) whose Croatian
 *    name has the same tf_name_key() as the catalogue category's; several:
 *    the first by sort order, then id; none: created from the catalogue's,
 *    once per request, visible, after the venue's last one.
 *  - An item the venue already has a live product from is skipped and
 *    reported, unless the request says `allowDuplicate` for it.
 *  - ONE transaction under the venue's menu lock, taken before the
 *    Idempotency-Key is claimed (scope `catalog_import:{venue}:{user}`): a
 *    double click waits and then replays the first answer; two tabs with two
 *    keys skip what the first added. Files written for a request that does
 *    not commit are deleted.
 *  - One audit entry in the venue, `menu.catalog_imported`, as PLATFORM.
 */
@Injectable()
export class CatalogImportService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private context(actor: PlatformVenueActor) {
    return { venueId: actor.venueId, userId: actor.userId };
  }

  /** The venue's live categories with their name keys, in display order. */
  private async venueCategories(tx: TransactionClient, venueId: string): Promise<VenueCategory[]> {
    return tx.$queryRaw<VenueCategory[]>`
      SELECT id, name_i18n AS "nameI18n", active, tf_name_key(name_i18n ->> 'hr') AS key
        FROM categories
       WHERE venue_id = ${venueId}::uuid AND deleted_at IS NULL
       ORDER BY sort_order, id`;
  }

  /** The first matching category per key (display order). */
  private firstByKey(categories: readonly VenueCategory[]): Map<string, VenueCategory> {
    const byKey = new Map<string, VenueCategory>();
    for (const category of categories)
      if (!byKey.has(category.key)) byKey.set(category.key, category);
    return byKey;
  }

  async preview(actor: PlatformVenueActor): Promise<VenueCatalogView> {
    return this.db.snapshot(this.context(actor), async (tx) => {
      await assertActorStillPermitted(tx, actor, 'menu.read');
      const categories = await tx.catalogCategory.findMany({
        where: { deletedAt: null },
        select: {
          id: true,
          nameI18n: true,
          nameNorm: true,
          sortOrder: true,
          station: true,
          version: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });
      const items = await tx.catalogItem.findMany({
        where: { deletedAt: null, category: { deletedAt: null } },
        select: {
          id: true,
          categoryId: true,
          nameI18n: true,
          descriptionI18n: true,
          imageId: true,
          version: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: [{ nameNorm: 'asc' }, { id: 'asc' }],
        take: 2000,
      });
      const counts = await tx.product.groupBy({
        by: ['catalogItemId'],
        where: {
          venueId: actor.venueId,
          deletedAt: null,
          catalogItemId: { in: items.map((entry) => entry.id) },
        },
        _count: { _all: true },
      });
      const already = new Map(
        counts.map((row) => [row.catalogItemId ?? '', row._count._all] as const),
      );
      const byKey = this.firstByKey(await this.venueCategories(tx, actor.venueId));
      const catalogCategory = new Map(categories.map((entry) => [entry.id, entry] as const));
      return {
        categories: categories.map(toCatalogCategoryView),
        items: items.map((entry) => {
          const source = catalogCategory.get(entry.categoryId);
          const match = source === undefined ? undefined : byKey.get(source.nameNorm);
          const target: ImportTarget =
            match === undefined
              ? { kind: 'new', name: i18n(source?.nameI18n) }
              : {
                  kind: 'existing',
                  categoryId: match.id,
                  name: i18n(match.nameI18n),
                  hidden: !match.active,
                };
          return {
            ...toCatalogItemView(entry),
            alreadyInMenu: already.get(entry.id) ?? 0,
            target,
          };
        }),
      };
    });
  }

  async import(
    actor: PlatformVenueActor,
    input: CatalogImportInput,
    idempotencyKey: string,
    meta: RequestMeta,
  ): Promise<CatalogImportOutcome> {
    const written: string[] = [];
    try {
      return await this.db.run(
        this.context(actor),
        async (tx) => {
          // The menu lock FIRST: a second request with the same key waits here
          // and then finds the first one's answer (A-194).
          await lockMenu(tx, actor, 'menu.write');
          const now = this.clock.now();
          const claim = await claimIdempotencyKey(tx, {
            scope: `catalog_import:${actor.venueId}:${actor.userId}`,
            key: idempotencyKey,
            venueId: actor.venueId,
            request: input,
            hashSecret: this.env.idempotencyHashSecret,
            now,
          });
          if (claim.kind === 'replay') {
            return { status: claim.status, body: claim.body, replayed: true };
          }
          const imported = await this.write(tx, actor, input, written, now, meta);
          await rememberResponse(tx, claim.id, {
            status: 201,
            body: imported as unknown as Prisma.InputJsonValue,
            resourceId: actor.venueId,
          });
          return { status: 201, body: imported, replayed: false };
        },
        { timeoutMs: 30_000 },
      );
    } catch (error) {
      await Promise.all(
        written.map((key) =>
          this.storage.delete(key).catch((failure: unknown) => {
            this.logger.warn({ err: failure }, 'could not delete an imported picture');
          }),
        ),
      );
      throw error;
    }
  }

  private async write(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    input: CatalogImportInput,
    written: string[],
    now: Date,
    meta: RequestMeta,
  ): Promise<CatalogImported> {
    const venueId = actor.venueId;
    const ids = input.items.map((entry) => entry.catalogItemId);
    const items = await tx.catalogItem.findMany({
      where: { id: { in: ids }, deletedAt: null, category: { deletedAt: null } },
      select: {
        id: true,
        nameI18n: true,
        descriptionI18n: true,
        imageId: true,
        category: { select: { id: true, nameI18n: true, nameNorm: true, station: true } },
        image: { select: { status: true, contentType: true, width: true, height: true } },
      },
    });
    const byId = new Map(items.map((entry) => [entry.id, entry] as const));
    input.items.forEach((entry, index) => {
      if (!byId.has(entry.catalogItemId)) {
        throw invalidField(`items.${String(index)}.catalogItemId`, 'invalid');
      }
    });

    const existing = await tx.product.groupBy({
      by: ['catalogItemId'],
      where: { venueId, deletedAt: null, catalogItemId: { in: ids } },
      _count: { _all: true },
    });
    const inMenu = new Set(existing.map((row) => row.catalogItemId));
    const toAdd = input.items.filter(
      (entry) => entry.allowDuplicate === true || !inMenu.has(entry.catalogItemId),
    );
    const skipped = input.items
      .filter((entry) => !toAdd.includes(entry))
      .map((entry) => ({ catalogItemId: entry.catalogItemId, reason: 'already_in_menu' as const }));

    const venueCategories = await this.venueCategories(tx, venueId);
    const byKey = this.firstByKey(venueCategories);
    const live = { venueId, deletedAt: null };
    const [productCount, categoryMax] = await Promise.all([
      tx.product.count({ where: live }),
      tx.category.aggregate({ where: live, _max: { sortOrder: true } }),
    ]);
    let nextCategorySort = (categoryMax._max.sortOrder ?? -1) + 1;

    // The category of each item: an existing one by key, or one new per key.
    const created = new Map<string, string>();
    const categoryOf = new Map<string, string>();
    // A new category takes the station the catalogue suggests (A-205 phase 2c).
    const newCategories: {
      id: string;
      nameI18n: unknown;
      sortOrder: number;
      station: Station;
    }[] = [];
    for (const entry of toAdd) {
      const item = byId.get(entry.catalogItemId);
      if (item === undefined) continue;
      const key = item.category.nameNorm;
      const match = byKey.get(key)?.id ?? created.get(key);
      if (match !== undefined) {
        categoryOf.set(item.id, match);
        continue;
      }
      const id = uuidv7();
      created.set(key, id);
      categoryOf.set(item.id, id);
      newCategories.push({
        id,
        nameI18n: item.category.nameI18n,
        sortOrder: nextCategorySort,
        station: item.category.station,
      });
      nextCategorySort += 1;
    }
    if (venueCategories.length + newCategories.length > MENU_LIMITS.categoriesPerVenue) {
      throw limitReached('too_many_categories', MENU_LIMITS.categoriesPerVenue);
    }
    if (productCount + toAdd.length > MENU_LIMITS.productsPerVenue) {
      throw limitReached('too_many_products', MENU_LIMITS.productsPerVenue);
    }
    if (newCategories.length > 0) {
      await tx.category.createMany({
        data: newCategories.map((category) => ({
          id: category.id,
          venueId,
          nameI18n: category.nameI18n as Prisma.InputJsonValue,
          sortOrder: category.sortOrder,
          active: true,
          station: category.station,
          createdAt: now,
        })),
      });
    }

    // Appended at the end of their category, in the order chosen.
    const nextSort = new Map<string, number>();
    const sortIn = async (categoryId: string): Promise<number> => {
      let next = nextSort.get(categoryId);
      if (next === undefined) {
        const max = await tx.product.aggregate({
          where: { ...live, categoryId },
          _max: { sortOrder: true },
        });
        next = (max._max.sortOrder ?? -1) + 1;
      }
      nextSort.set(categoryId, next + 1);
      return next;
    };

    const products: string[] = [];
    let images = 0;
    for (const entry of toAdd) {
      const item = byId.get(entry.catalogItemId);
      const categoryId = categoryOf.get(entry.catalogItemId);
      if (item === undefined || categoryId === undefined) continue;
      let imageId: string | null = null;
      if (item.imageId !== null && item.image?.status === 'READY') {
        imageId = await this.copyPicture(tx, actor, item.imageId, item.image, written, now);
        if (imageId !== null) images += 1;
      }
      const id = uuidv7();
      await tx.product.createMany({
        data: [
          {
            id,
            venueId,
            categoryId,
            nameI18n: item.nameI18n as Prisma.InputJsonValue,
            ...(nullableI18n(item.descriptionI18n) === null
              ? {}
              : { descriptionI18n: item.descriptionI18n as Prisma.InputJsonValue }),
            imageId,
            // No price: nothing is on offer until the venue prices it.
            priceGross: 0,
            active: false,
            available: true,
            sortOrder: await sortIn(categoryId),
            catalogItemId: item.id,
            createdAt: now,
          },
        ],
      });
      products.push(id);
    }

    const imported: CatalogImported = {
      products,
      categoriesCreated: newCategories.length,
      images,
      skipped,
    };
    await this.audit.record(tx, {
      venueId,
      actorType: 'PLATFORM',
      actorUserId: actor.userId,
      action: 'menu.catalog_imported',
      entityType: 'venue',
      entityId: venueId,
      after: {
        products: products.length,
        categories_created: newCategories.length,
        images,
        skipped: skipped.length,
        duplicates_allowed: toAdd.filter((entry) => inMenu.has(entry.catalogItemId)).length,
        catalog_item_ids: toAdd.map((entry) => entry.catalogItemId),
      },
      meta,
    });
    return imported;
  }

  /** The catalogue's picture as a NEW file of the venue (as a menu copy does, A-190). */
  private async copyPicture(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    catalogImageId: string,
    image: { contentType: string; width: number | null; height: number | null },
    written: string[],
    now: Date,
  ): Promise<string | null> {
    const object = await this.storage.get(catalogMediaKey(catalogImageId));
    if (object === undefined) return null; // A missing file: the product goes without.
    const id = uuidv7();
    await tx.mediaAsset.createMany({
      data: [
        {
          id,
          venueId: actor.venueId,
          storageKey: pendingUploadKey(actor.venueId, id),
          contentType: image.contentType,
          sizeBytes: object.body.length,
          status: 'PENDING',
          createdByUserId: actor.userId,
          createdAt: now,
        },
      ],
    });
    const key = mediaKey(actor.venueId, id);
    written.push(key);
    await this.storage.put(key, object.body, { contentType: image.contentType });
    await tx.mediaAsset.updateMany({
      where: { id, venueId: actor.venueId, status: 'PENDING' },
      data: { status: 'READY', storageKey: key, width: image.width, height: image.height },
    });
    return id;
  }
}
