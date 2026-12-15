import { Inject, Injectable } from '@nestjs/common';
import type { Prisma, TransactionClient } from '@tableflow/database';
import { uuidv7 } from '@tableflow/shared';
import type { CopyMenuInput } from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import type { PlatformVenueActor } from '../../common/security/staff-access.ts';
import { CLOCK, LOGGER, STORAGE_PROVIDER } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import type { AppLogger } from '../../infra/logging/logger.ts';
import {
  type StorageProvider,
  mediaKey,
  pendingUploadKey,
} from '../../infra/storage/storage-provider.ts';
import { automatic, basePriceColumns, basePriceVenue } from './base-price.ts';
import { lockMenu } from './menu-common.ts';

export interface MenuCopied {
  readonly categories: number;
  readonly products: number;
  readonly modifierGroups: number;
  readonly modifiers: number;
  readonly images: number;
  readonly withPrices: boolean;
}

/** The source menu, read in one snapshot. */
interface SourceMenu {
  readonly categories: readonly {
    id: string;
    nameI18n: Prisma.JsonValue;
    sortOrder: number;
    active: boolean;
  }[];
  readonly groups: readonly {
    id: string;
    nameI18n: Prisma.JsonValue;
    minSelect: number;
    maxSelect: number;
    sortOrder: number;
    active: boolean;
  }[];
  readonly modifiers: readonly {
    id: string;
    groupId: string;
    nameI18n: Prisma.JsonValue;
    priceDeltaGross: number;
    active: boolean;
    available: boolean;
    sortOrder: number;
  }[];
  readonly products: readonly {
    id: string;
    categoryId: string;
    nameI18n: Prisma.JsonValue;
    descriptionI18n: Prisma.JsonValue;
    imageId: string | null;
    priceGross: number;
    active: boolean;
    available: boolean;
    sortOrder: number;
    catalogItemId: string | null;
  }[];
  readonly links: readonly { productId: string; modifierGroupId: string; sortOrder: number }[];
  readonly images: readonly {
    id: string;
    contentType: string;
    width: number | null;
    height: number | null;
  }[];
}

const json = (value: Prisma.JsonValue) => value as Prisma.InputJsonValue;

/**
 * "Kopiraj meni iz drugog kafića" (A-190): a platform administrator copies
 * another venue's categories, products, modifier groups and modifiers (and,
 * if asked, their prices and images) into a venue whose menu is empty.
 *
 *  - The source is read in one snapshot and never changed.
 *  - Everything is new: new ids, new rows of the target venue only, so a later
 *    change in either venue never touches the other; nothing of the target
 *    refers to the source.
 *  - Images are new files under the target's media prefix (a reference to the
 *    source's file would cross tenants and break when the source deletes it).
 *  - Without prices every price is 0 and every product starts hidden: no guest
 *    ever sees a free product. Hidden (active) is copied; sold out (available)
 *    is the source's state of the day and is not: everything starts on offer.
 *  - The base price (A-225) is the other venue's, so it is not copied: every
 *    product is new here and gets its own, as a product made by hand does.
 *  - The whole copy is ONE transaction on the target, under its menu lock: all
 *    or nothing. Files written for a copy that did not commit are deleted.
 *  - A menu that is not empty is refused (409 menu_not_empty): a repeated
 *    request copies nothing twice.
 */
@Injectable()
export class MenuCopyService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LOGGER) private readonly logger: AppLogger,
  ) {}

  async copy(
    actor: PlatformVenueActor,
    input: CopyMenuInput,
    meta: RequestMeta,
  ): Promise<MenuCopied> {
    if (input.fromVenueId === actor.venueId) {
      throw new AppError('CONFLICT', { details: { reason: 'same_venue' } });
    }
    const source = await this.readSource(actor, input.fromVenueId, input.withImages);
    const written: string[] = [];
    try {
      return await this.write(actor, source, input, written, meta);
    } catch (error) {
      // Nothing committed: the files written for it go too.
      await Promise.all(
        written.map((key) =>
          this.storage.delete(key).catch((failure: unknown) => {
            this.logger.warn({ err: failure }, 'could not delete a copied image');
          }),
        ),
      );
      throw error;
    }
  }

  private async readSource(
    actor: PlatformVenueActor,
    venueId: string,
    withImages: boolean,
  ): Promise<SourceMenu> {
    return this.db.snapshot({ venueId, userId: actor.userId }, async (tx) => {
      await assertPlatformActorStillAllowedOnSource(tx, actor, venueId);
      const live = { venueId, deletedAt: null };
      const categories = await tx.category.findMany({
        where: live,
        select: { id: true, nameI18n: true, sortOrder: true, active: true },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });
      const groups = await tx.modifierGroup.findMany({
        where: live,
        select: {
          id: true,
          nameI18n: true,
          minSelect: true,
          maxSelect: true,
          sortOrder: true,
          active: true,
        },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });
      const modifiers = await tx.modifier.findMany({
        where: { ...live, group: { deletedAt: null } },
        select: {
          id: true,
          groupId: true,
          nameI18n: true,
          priceDeltaGross: true,
          active: true,
          available: true,
          sortOrder: true,
        },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });
      const products = await tx.product.findMany({
        where: { ...live, category: { deletedAt: null } },
        select: {
          id: true,
          categoryId: true,
          nameI18n: true,
          descriptionI18n: true,
          imageId: true,
          priceGross: true,
          active: true,
          available: true,
          sortOrder: true,
          catalogItemId: true,
        },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      });
      const productIds = new Set(products.map((product) => product.id));
      const groupIds = new Set(groups.map((group) => group.id));
      const links = (
        await tx.productModifierGroup.findMany({
          where: { venueId, deletedAt: null },
          select: { productId: true, modifierGroupId: true, sortOrder: true },
        })
      ).filter((link) => productIds.has(link.productId) && groupIds.has(link.modifierGroupId));
      const imageIds = [
        ...new Set(
          products.flatMap((product) => (product.imageId === null ? [] : [product.imageId])),
        ),
      ];
      const images =
        withImages && imageIds.length > 0
          ? await tx.mediaAsset.findMany({
              where: { venueId, id: { in: imageIds }, status: 'READY', deletedAt: null },
              select: { id: true, contentType: true, width: true, height: true },
            })
          : [];
      return { categories, groups, modifiers, products, links, images };
    });
  }

  private async write(
    actor: PlatformVenueActor,
    source: SourceMenu,
    input: CopyMenuInput,
    written: string[],
    meta: RequestMeta,
  ): Promise<MenuCopied> {
    const target = actor.venueId;
    const now = this.clock.now();
    // Every id is new: the target holds nothing of the source.
    const ids = new Map<string, string>();
    const fresh = (old: string) => {
      const id = uuidv7();
      ids.set(old, id);
      return id;
    };
    const mapped = (old: string) => {
      const id = ids.get(old);
      if (id === undefined) throw new Error('A copied row refers to something not copied');
      return id;
    };

    return this.db.run({ venueId: target, userId: actor.userId }, async (tx) => {
      await lockMenu(tx, actor, 'menu.write');
      await this.assertEmpty(tx, target);
      const basePrices = await basePriceVenue(tx, target, now);

      // Images first (a product may only show a READY image): each one starts
      // as an upload and becomes READY with its file, as an uploaded one does.
      let images = 0;
      for (const image of source.images) {
        const object = await this.storage.get(mediaKey(input.fromVenueId, image.id));
        if (object === undefined) continue; // A missing file: that product goes without.
        const id = fresh(image.id);
        await tx.mediaAsset.createMany({
          data: [
            {
              id,
              venueId: target,
              storageKey: pendingUploadKey(target, id),
              contentType: image.contentType,
              sizeBytes: object.body.length,
              status: 'PENDING',
              createdByUserId: actor.userId,
              createdAt: now,
            },
          ],
        });
        const key = mediaKey(target, id);
        written.push(key);
        await this.storage.put(key, object.body, { contentType: image.contentType });
        await tx.mediaAsset.updateMany({
          where: { id, venueId: target, status: 'PENDING' },
          data: {
            status: 'READY',
            storageKey: key,
            width: image.width,
            height: image.height,
          },
        });
        images += 1;
      }

      await tx.category.createMany({
        data: source.categories.map((category) => ({
          id: fresh(category.id),
          venueId: target,
          nameI18n: json(category.nameI18n),
          sortOrder: category.sortOrder,
          active: category.active,
          createdAt: now,
        })),
      });
      await tx.modifierGroup.createMany({
        data: source.groups.map((group) => ({
          id: fresh(group.id),
          venueId: target,
          nameI18n: json(group.nameI18n),
          minSelect: group.minSelect,
          maxSelect: group.maxSelect,
          sortOrder: group.sortOrder,
          active: group.active,
          createdAt: now,
        })),
      });
      await tx.modifier.createMany({
        data: source.modifiers.map((modifier) => ({
          id: fresh(modifier.id),
          venueId: target,
          groupId: mapped(modifier.groupId),
          nameI18n: json(modifier.nameI18n),
          priceDeltaGross: input.withPrices ? modifier.priceDeltaGross : 0,
          active: modifier.active,
          // Sold out is the source's state of the day, not part of its menu.
          available: true,
          sortOrder: modifier.sortOrder,
          createdAt: now,
        })),
      });
      await tx.product.createMany({
        data: source.products.map((product) => ({
          id: fresh(product.id),
          venueId: target,
          categoryId: mapped(product.categoryId),
          nameI18n: json(product.nameI18n),
          ...(product.descriptionI18n === null
            ? {}
            : { descriptionI18n: json(product.descriptionI18n) }),
          imageId:
            product.imageId !== null && ids.has(product.imageId) ? mapped(product.imageId) : null,
          priceGross: input.withPrices ? product.priceGross : 0,
          ...basePriceColumns(
            automatic(basePrices, input.withPrices ? product.priceGross : 0, now),
          ),
          // Without prices nothing is on offer until it is priced.
          active: input.withPrices ? product.active : false,
          // Sold out is the source's state of the day, not part of its menu.
          available: true,
          sortOrder: product.sortOrder,
          // Still where it came from (A-194): the catalogue belongs to no venue.
          catalogItemId: product.catalogItemId,
          createdAt: now,
        })),
      });
      await tx.productModifierGroup.createMany({
        data: source.links.map((link) => ({
          venueId: target,
          productId: mapped(link.productId),
          modifierGroupId: mapped(link.modifierGroupId),
          sortOrder: link.sortOrder,
          createdAt: now,
        })),
      });

      const copied: MenuCopied = {
        categories: source.categories.length,
        products: source.products.length,
        modifierGroups: source.groups.length,
        modifiers: source.modifiers.length,
        images,
        withPrices: input.withPrices,
      };
      // One entry; it names no other venue.
      await this.audit.record(tx, {
        venueId: target,
        actorType: 'PLATFORM',
        actorUserId: actor.userId,
        action: 'menu.copied',
        entityType: 'venue',
        entityId: target,
        after: {
          categories: copied.categories,
          products: copied.products,
          modifier_groups: copied.modifierGroups,
          modifiers: copied.modifiers,
          images: copied.images,
          with_prices: copied.withPrices,
        },
        meta,
      });
      return copied;
    });
  }

  private async assertEmpty(tx: TransactionClient, venueId: string): Promise<void> {
    const live = { venueId, deletedAt: null };
    const [categories, products, groups] = await Promise.all([
      tx.category.count({ where: live }),
      tx.product.count({ where: live }),
      tx.modifierGroup.count({ where: live }),
    ]);
    if (categories + products + groups > 0) {
      throw new AppError('CONFLICT', { details: { reason: 'menu_not_empty' } });
    }
  }
}

/** The source venue must exist (404 otherwise); the platform may still act. */
async function assertPlatformActorStillAllowedOnSource(
  tx: TransactionClient,
  actor: PlatformVenueActor,
  venueId: string,
): Promise<void> {
  const venue = await tx.venue.findFirst({ where: { id: venueId }, select: { id: true } });
  if (venue === null) throw new AppError('NOT_FOUND', { details: { reason: 'source_venue' } });
  const user = await tx.user.findFirst({
    where: { id: actor.userId, isPlatformAdmin: true, status: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (user === null) throw new AppError('FORBIDDEN');
}
