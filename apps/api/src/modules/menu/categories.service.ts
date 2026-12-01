import { Inject, Injectable } from '@nestjs/common';
import { MENU_LIMITS, uuidv7 } from '@tableflow/shared';
import type { CreateCategoryInput, UpdateCategoryInput } from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import type { VenueActor } from '../../common/security/staff-access.ts';
import { CLOCK } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import {
  CATEGORY_SELECT,
  type CategoryView,
  DISPLAY_ORDER,
  assertStationsOn,
  changesOf,
  context,
  limitReached,
  lockMenu,
  pick,
  sameI18n,
  staffAudit,
  toCategoryView,
  versionConflict,
} from './menu-common.ts';

/** Categories of a venue's menu ("Kava", "Sokovi", ...). */
@Injectable()
export class CategoriesService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(principal: VenueActor): Promise<CategoryView[]> {
    const rows = await this.db.run(context(principal), (tx) =>
      tx.category.findMany({
        where: { venueId: principal.venueId, deletedAt: null },
        select: CATEGORY_SELECT,
        orderBy: [...DISPLAY_ORDER],
        take: MENU_LIMITS.categoriesPerVenue,
      }),
    );
    return rows.map(toCategoryView);
  }

  async get(principal: VenueActor, categoryId: string): Promise<CategoryView> {
    const row = await this.db.run(context(principal), (tx) =>
      tx.category.findFirst({
        where: { id: categoryId, venueId: principal.venueId, deletedAt: null },
        select: CATEGORY_SELECT,
      }),
    );
    if (row === null) throw new AppError('NOT_FOUND');
    return toCategoryView(row);
  }

  async create(
    principal: VenueActor,
    input: CreateCategoryInput,
    meta: RequestMeta,
  ): Promise<CategoryView> {
    const id = uuidv7();
    const now = this.clock.now();
    return this.db.run(context(principal), async (tx) => {
      await lockMenu(tx, principal);
      const count = await tx.category.count({
        where: { venueId: principal.venueId, deletedAt: null },
      });
      if (count >= MENU_LIMITS.categoriesPerVenue) {
        throw limitReached('too_many_categories', MENU_LIMITS.categoriesPerVenue);
      }
      if (input.station !== undefined) await assertStationsOn(tx, principal.venueId);
      await tx.category.createMany({
        data: [
          {
            id,
            venueId: principal.venueId,
            nameI18n: input.name,
            sortOrder: input.sortOrder ?? 0,
            active: input.active ?? true,
            ...(input.station === undefined ? {} : { station: input.station }),
            createdAt: now,
          },
        ],
      });
      const created = await tx.category.findFirst({
        where: { id, venueId: principal.venueId },
        select: CATEGORY_SELECT,
      });
      if (created === null) throw new Error('The category that was just created is not visible');
      const view = toCategoryView(created);
      await this.audit.record(tx, {
        ...staffAudit(principal, meta),
        action: 'category.created',
        entityType: 'category',
        entityId: id,
        after: {
          name: view.name,
          sortOrder: view.sortOrder,
          active: view.active,
          ...(input.station === undefined ? {} : { station: view.station }),
        },
      });
      return view;
    });
  }

  /** `expectedVersion` is the version the editor read (If-Match); a stale one changes nothing. */
  async update(
    principal: VenueActor,
    categoryId: string,
    input: UpdateCategoryInput,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<CategoryView> {
    return this.db.run(context(principal), async (tx) => {
      await lockMenu(tx, principal);
      const row = await tx.category.findFirst({
        where: { id: categoryId, venueId: principal.venueId, deletedAt: null },
        select: CATEGORY_SELECT,
      });
      if (row === null) throw new AppError('NOT_FOUND');
      if (row.version !== expectedVersion) throw versionConflict(row.version);

      const current = toCategoryView(row);
      const changed = changesOf<Pick<CategoryView, 'name' | 'sortOrder' | 'active' | 'station'>>(
        current,
        input,
        { name: sameI18n },
      );
      const fields = Object.keys(changed) as (keyof typeof changed)[];
      if (fields.length === 0) return current;
      if (changed.station !== undefined) await assertStationsOn(tx, principal.venueId);

      await tx.category.updateMany({
        where: { id: categoryId, venueId: principal.venueId, deletedAt: null },
        data: {
          ...(changed.name === undefined ? {} : { nameI18n: changed.name }),
          ...(changed.sortOrder === undefined ? {} : { sortOrder: changed.sortOrder }),
          ...(changed.active === undefined ? {} : { active: changed.active }),
          ...(changed.station === undefined ? {} : { station: changed.station }),
          version: { increment: 1 },
        },
      });
      const after = await tx.category.findFirst({
        where: { id: categoryId, venueId: principal.venueId },
        select: CATEGORY_SELECT,
      });
      if (after === null) throw new AppError('NOT_FOUND');
      await this.audit.record(tx, {
        ...staffAudit(principal, meta),
        action: 'category.updated',
        entityType: 'category',
        entityId: categoryId,
        before: pick(current, fields),
        after: changed,
      });
      return toCategoryView(after);
    });
  }

  /**
   * Soft delete. Refused while the category still has products: they would
   * silently vanish from the menu. Move or delete them first.
   */
  async remove(
    principal: VenueActor,
    categoryId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<void> {
    await this.db.run(context(principal), async (tx) => {
      await lockMenu(tx, principal);
      const row = await tx.category.findFirst({
        where: { id: categoryId, venueId: principal.venueId, deletedAt: null },
        select: CATEGORY_SELECT,
      });
      if (row === null) throw new AppError('NOT_FOUND');
      if (row.version !== expectedVersion) throw versionConflict(row.version);
      const products = await tx.product.count({
        where: { venueId: principal.venueId, categoryId, deletedAt: null },
      });
      if (products > 0) {
        throw new AppError('CONFLICT', {
          details: { reason: 'category_has_products', products },
        });
      }
      await tx.category.updateMany({
        where: { id: categoryId, venueId: principal.venueId, deletedAt: null },
        data: { deletedAt: this.clock.now(), version: { increment: 1 } },
      });
      await this.audit.record(tx, {
        ...staffAudit(principal, meta),
        action: 'category.deleted',
        entityType: 'category',
        entityId: categoryId,
        before: { name: toCategoryView(row).name },
      });
    });
  }
}
