import { Inject, Injectable } from '@nestjs/common';
import type { Prisma, TransactionClient } from '@tableflow/database';
import { MENU_LIMITS, uuidv7 } from '@tableflow/shared';
import type {
  CreateModifierGroupInput,
  CreateModifierInput,
  UpdateModifierGroupInput,
  UpdateModifierInput,
} from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import type { VenueActor } from '../../common/security/staff-access.ts';
import { CLOCK } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import {
  announceMenuChanged,
  DISPLAY_ORDER,
  GROUP_SELECT,
  MODIFIER_SELECT,
  type ModifierGroupView,
  type ModifierView,
  changesOf,
  context,
  invalidField,
  limitReached,
  lockMenu,
  pick,
  sameI18n,
  staffAudit,
  toGroupView,
  toModifierView,
  versionConflict,
} from './menu-common.ts';

type EditableGroup = Pick<
  ModifierGroupView,
  'name' | 'minSelect' | 'maxSelect' | 'sortOrder' | 'active'
>;
type EditableModifier = Pick<
  ModifierView,
  'name' | 'priceDeltaGross' | 'active' | 'available' | 'sortOrder'
>;

/**
 * Modifier groups ("Mlijeko": choose at most one) and their modifiers
 * ("Zobeno mlijeko", +0,50). A group is defined once per venue and attached to
 * any number of products.
 *
 * A group may ask for more modifiers than it currently offers (a new group
 * starts empty). That is allowed here and handled where it matters: the guest
 * menu marks a product with such a required group as not orderable.
 */
@Injectable()
export class ModifiersService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private findGroup(tx: TransactionClient, principal: VenueActor, groupId: string) {
    return tx.modifierGroup.findFirst({
      where: { id: groupId, venueId: principal.venueId, deletedAt: null },
      select: GROUP_SELECT,
    });
  }

  /** A live modifier of a live group of this venue. */
  private findModifier(
    tx: TransactionClient,
    principal: VenueActor,
    groupId: string,
    modifierId: string,
  ) {
    return tx.modifier.findFirst({
      where: {
        id: modifierId,
        groupId,
        venueId: principal.venueId,
        deletedAt: null,
        group: { deletedAt: null },
      },
      select: MODIFIER_SELECT,
    });
  }

  // ---------------------------------------------------------------------------
  // Groups
  // ---------------------------------------------------------------------------

  async listGroups(principal: VenueActor): Promise<ModifierGroupView[]> {
    const rows = await this.db.run(context(principal), (tx) =>
      tx.modifierGroup.findMany({
        where: { venueId: principal.venueId, deletedAt: null },
        select: GROUP_SELECT,
        orderBy: [...DISPLAY_ORDER],
        take: MENU_LIMITS.modifierGroupsPerVenue,
      }),
    );
    return rows.map(toGroupView);
  }

  async getGroup(principal: VenueActor, groupId: string): Promise<ModifierGroupView> {
    const row = await this.db.run(context(principal), (tx) =>
      this.findGroup(tx, principal, groupId),
    );
    if (row === null) throw new AppError('NOT_FOUND');
    return toGroupView(row);
  }

  async createGroup(
    principal: VenueActor,
    input: CreateModifierGroupInput,
    meta: RequestMeta,
  ): Promise<ModifierGroupView> {
    const id = uuidv7();
    const now = this.clock.now();
    return this.db.run(context(principal), async (tx) => {
      await lockMenu(tx, principal);
      const count = await tx.modifierGroup.count({
        where: { venueId: principal.venueId, deletedAt: null },
      });
      if (count >= MENU_LIMITS.modifierGroupsPerVenue) {
        throw limitReached('too_many_modifier_groups', MENU_LIMITS.modifierGroupsPerVenue);
      }
      await tx.modifierGroup.createMany({
        data: [
          {
            id,
            venueId: principal.venueId,
            nameI18n: input.name,
            minSelect: input.minSelect ?? 0,
            maxSelect: input.maxSelect ?? 1,
            sortOrder: input.sortOrder ?? 0,
            active: input.active ?? true,
            createdAt: now,
          },
        ],
      });
      const created = await this.findGroup(tx, principal, id);
      if (created === null) throw new Error('The modifier group just created is not visible');
      const view = toGroupView(created);
      await this.audit.record(tx, {
        ...staffAudit(principal, meta),
        action: 'modifier_group.created',
        entityType: 'modifier_group',
        entityId: id,
        after: {
          name: view.name,
          minSelect: view.minSelect,
          maxSelect: view.maxSelect,
          sortOrder: view.sortOrder,
          active: view.active,
        },
      });
      return view;
    });
  }

  async updateGroup(
    principal: VenueActor,
    groupId: string,
    input: UpdateModifierGroupInput,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<ModifierGroupView> {
    return this.db.run(context(principal), async (tx) => {
      await lockMenu(tx, principal);
      const row = await this.findGroup(tx, principal, groupId);
      if (row === null) throw new AppError('NOT_FOUND');
      if (row.version !== expectedVersion) throw versionConflict(row.version);

      const current = toGroupView(row);
      const changed = changesOf<EditableGroup>(current, input, { name: sameI18n });
      const fields = Object.keys(changed) as (keyof EditableGroup)[];
      if (fields.length === 0) return current;

      // The body may change only one of the two: the rule is about the result.
      const minSelect = changed.minSelect ?? current.minSelect;
      const maxSelect = changed.maxSelect ?? current.maxSelect;
      if (minSelect > maxSelect) throw invalidField('minSelect', 'min_exceeds_max');

      await tx.modifierGroup.updateMany({
        where: { id: groupId, venueId: principal.venueId, deletedAt: null },
        data: {
          ...(changed.name === undefined ? {} : { nameI18n: changed.name }),
          ...(changed.minSelect === undefined ? {} : { minSelect: changed.minSelect }),
          ...(changed.maxSelect === undefined ? {} : { maxSelect: changed.maxSelect }),
          ...(changed.sortOrder === undefined ? {} : { sortOrder: changed.sortOrder }),
          ...(changed.active === undefined ? {} : { active: changed.active }),
          version: { increment: 1 },
        },
      });
      await this.audit.record(tx, {
        ...staffAudit(principal, meta),
        action: 'modifier_group.updated',
        entityType: 'modifier_group',
        entityId: groupId,
        before: pick(current, fields) as Prisma.InputJsonObject,
        after: { ...changed, subject: { name: current.name } },
      });
      const after = await this.findGroup(tx, principal, groupId);
      if (after === null) throw new AppError('NOT_FOUND');
      return toGroupView(after);
    });
  }

  /**
   * Soft delete of a group and its modifiers. Refused while a product still
   * offers the group: detach it there first (products would otherwise change
   * without anyone having edited them).
   */
  async removeGroup(
    principal: VenueActor,
    groupId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<void> {
    const now = this.clock.now();
    await this.db.run(context(principal), async (tx) => {
      await lockMenu(tx, principal);
      const row = await this.findGroup(tx, principal, groupId);
      if (row === null) throw new AppError('NOT_FOUND');
      if (row.version !== expectedVersion) throw versionConflict(row.version);
      const products = await tx.productModifierGroup.count({
        where: {
          venueId: principal.venueId,
          modifierGroupId: groupId,
          deletedAt: null,
          product: { deletedAt: null },
        },
      });
      if (products > 0) {
        throw new AppError('CONFLICT', {
          details: { reason: 'modifier_group_in_use', products },
        });
      }
      const modifiers = await tx.modifier.updateMany({
        where: { venueId: principal.venueId, groupId, deletedAt: null },
        data: { deletedAt: now, version: { increment: 1 } },
      });
      await tx.modifierGroup.updateMany({
        where: { id: groupId, venueId: principal.venueId, deletedAt: null },
        data: { deletedAt: now, version: { increment: 1 } },
      });
      await this.audit.record(tx, {
        ...staffAudit(principal, meta),
        action: 'modifier_group.deleted',
        entityType: 'modifier_group',
        entityId: groupId,
        before: { name: toGroupView(row).name, modifiers: modifiers.count },
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Modifiers
  // ---------------------------------------------------------------------------

  async getModifier(
    principal: VenueActor,
    groupId: string,
    modifierId: string,
  ): Promise<ModifierView> {
    const row = await this.db.run(context(principal), (tx) =>
      this.findModifier(tx, principal, groupId, modifierId),
    );
    if (row === null) throw new AppError('NOT_FOUND');
    return toModifierView(row);
  }

  async createModifier(
    principal: VenueActor,
    groupId: string,
    input: CreateModifierInput,
    meta: RequestMeta,
  ): Promise<ModifierView> {
    const id = uuidv7();
    const now = this.clock.now();
    return this.db.run(context(principal), async (tx) => {
      await lockMenu(tx, principal);
      const group = await this.findGroup(tx, principal, groupId);
      if (group === null) throw new AppError('NOT_FOUND');
      if (group.modifiers.length >= MENU_LIMITS.modifiersPerGroup) {
        throw limitReached('too_many_modifiers', MENU_LIMITS.modifiersPerGroup);
      }
      await tx.modifier.createMany({
        data: [
          {
            id,
            venueId: principal.venueId,
            groupId,
            nameI18n: input.name,
            priceDeltaGross: input.priceDeltaGross ?? 0,
            active: input.active ?? true,
            available: input.available ?? true,
            sortOrder: input.sortOrder ?? 0,
            createdAt: now,
          },
        ],
      });
      const created = await this.findModifier(tx, principal, groupId, id);
      if (created === null) throw new Error('The modifier just created is not visible');
      const view = toModifierView(created);
      await this.audit.record(tx, {
        ...staffAudit(principal, meta),
        action: 'modifier.created',
        entityType: 'modifier',
        entityId: id,
        after: {
          groupId,
          name: view.name,
          priceDeltaGross: view.priceDeltaGross,
          active: view.active,
          available: view.available,
          sortOrder: view.sortOrder,
        },
      });
      return view;
    });
  }

  async updateModifier(
    principal: VenueActor,
    groupId: string,
    modifierId: string,
    input: UpdateModifierInput,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<ModifierView> {
    return this.db.run(context(principal), async (tx) => {
      await lockMenu(tx, principal);
      const row = await this.findModifier(tx, principal, groupId, modifierId);
      if (row === null) throw new AppError('NOT_FOUND');
      if (row.version !== expectedVersion) throw versionConflict(row.version);

      const current = toModifierView(row);
      const changed = changesOf<EditableModifier>(current, input, { name: sameI18n });
      const fields = Object.keys(changed) as (keyof EditableModifier)[];
      if (fields.length === 0) return current;

      await tx.modifier.updateMany({
        where: { id: modifierId, venueId: principal.venueId, deletedAt: null },
        data: {
          ...(changed.name === undefined ? {} : { nameI18n: changed.name }),
          ...(changed.priceDeltaGross === undefined
            ? {}
            : { priceDeltaGross: changed.priceDeltaGross }),
          ...(changed.active === undefined ? {} : { active: changed.active }),
          ...(changed.available === undefined ? {} : { available: changed.available }),
          ...(changed.sortOrder === undefined ? {} : { sortOrder: changed.sortOrder }),
          version: { increment: 1 },
        },
      });

      // Like a product's price: its own audit entry.
      const { priceDeltaGross, ...other } = changed;
      if (priceDeltaGross !== undefined) {
        await this.audit.record(tx, {
          ...staffAudit(principal, meta),
          action: 'modifier.price_changed',
          entityType: 'modifier',
          entityId: modifierId,
          before: { priceDeltaGross: current.priceDeltaGross },
          // A-223, 5: the name as it was, for the log.
          after: { priceDeltaGross, subject: { name: current.name } },
        });
      }
      const otherFields = Object.keys(other) as (keyof typeof other)[];
      if (otherFields.length > 0) {
        await this.audit.record(tx, {
          ...staffAudit(principal, meta),
          action: 'modifier.updated',
          entityType: 'modifier',
          entityId: modifierId,
          before: pick(current, otherFields),
          after: { ...other, subject: { name: current.name } },
        });
      }
      // A-214, 5: a guest choosing this modifier sees the change at once.
      await announceMenuChanged(
        tx,
        principal.venueId,
        { type: 'modifier', id: modifierId, version: row.version + 1 },
        this.clock.now(),
      );
      const after = await this.findModifier(tx, principal, groupId, modifierId);
      if (after === null) throw new AppError('NOT_FOUND');
      return toModifierView(after);
    });
  }

  async removeModifier(
    principal: VenueActor,
    groupId: string,
    modifierId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<void> {
    await this.db.run(context(principal), async (tx) => {
      await lockMenu(tx, principal);
      const row = await this.findModifier(tx, principal, groupId, modifierId);
      if (row === null) throw new AppError('NOT_FOUND');
      if (row.version !== expectedVersion) throw versionConflict(row.version);
      const current = toModifierView(row);
      await tx.modifier.updateMany({
        where: { id: modifierId, venueId: principal.venueId, deletedAt: null },
        data: { deletedAt: this.clock.now(), version: { increment: 1 } },
      });
      await this.audit.record(tx, {
        ...staffAudit(principal, meta),
        action: 'modifier.deleted',
        entityType: 'modifier',
        entityId: modifierId,
        before: { groupId, name: current.name, priceDeltaGross: current.priceDeltaGross },
      });
    });
  }
}
