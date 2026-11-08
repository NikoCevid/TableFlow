import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import {
  DB_ERROR_CODES,
  type Prisma,
  type TransactionClient,
  sqlStateOf,
} from '@tableflow/database';
import { uuidv7 } from '@tableflow/shared';
import type { FloorPlanState } from '@tableflow/types';
import {
  type CreateFloorPlanInput,
  EMPTY_FLOOR_PLAN_DOCUMENT,
  FLOOR_PLAN_LIMITS,
  type FloorPlanDocument,
  type FloorPlanElement,
  type UpdateFloorPlanInput,
} from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta, StaffPrincipal } from '../../common/http/request-context.ts';
import {
  type PlatformVenueActor,
  assertPlatformActorStillAllowed,
} from '../../common/security/staff-access.ts';
import { CLOCK } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import { appendOutboxEvent } from '../../infra/outbox/outbox.ts';

const PLAN_SELECT = {
  id: true,
  name: true,
  sortOrder: true,
  state: true,
  publishedNumber: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

interface PlanRow {
  readonly id: string;
  readonly name: string;
  readonly sortOrder: number;
  readonly state: FloorPlanState;
  readonly publishedNumber: number | null;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface FloorPlanSummary extends PlanRow {
  readonly hasDraft: boolean;
}

export interface FloorPlanDetail extends FloorPlanSummary {
  readonly draft: FloorPlanDocument | null;
  readonly published: FloorPlanDocument | null;
}

export interface FloorPlanChange {
  readonly changed: boolean;
  readonly plan: FloorPlanDetail;
}

export interface PublishedFloorPlans {
  readonly plans: readonly {
    readonly id: string;
    readonly name: string;
    readonly sortOrder: number;
    readonly publishedNumber: number;
    readonly document: FloorPlanDocument;
  }[];
  readonly tables: readonly {
    readonly id: string;
    readonly number: string;
    readonly name: string | null;
    readonly capacity: number | null;
  }[];
}

const documentOf = (row: { document: Prisma.JsonValue }) =>
  row.document as unknown as FloorPlanDocument;
const asJson = (document: FloorPlanDocument) => document as unknown as Prisma.InputJsonObject;
const tablesOf = (document: FloorPlanDocument) =>
  document.elements.flatMap((element) =>
    element.type === 'table' ? [{ tableId: element.tableId, elementId: element.id }] : [],
  );

/** What a save changed: the elements as they were and as they are now. */
function changedElements(before: FloorPlanDocument, after: FloorPlanDocument) {
  const byId = (elements: readonly FloorPlanElement[]) =>
    new Map(elements.map((element) => [element.id, element]));
  const old = byId(before.elements);
  const current = byId(after.elements);
  const differs = (element: FloorPlanElement, other: FloorPlanElement | undefined) =>
    !isDeepStrictEqual(element, other);
  const size = (document: FloorPlanDocument) => ({
    width: document.width,
    height: document.height,
  });
  return {
    before: {
      ...size(before),
      elements: before.elements.filter((element) => differs(element, current.get(element.id))),
    },
    after: {
      ...size(after),
      elements: after.elements.filter((element) => differs(element, old.get(element.id))),
    },
  } as unknown as { before: Prisma.InputJsonObject; after: Prisma.InputJsonObject };
}

/**
 * The spaces of a venue and their layouts (A-183).
 *
 * Staff read what is published. Only a platform administrator changes anything,
 * which is the one narrow exception to "a platform administrator has no access
 * to venue data": this module reads and writes floor plans and nothing else of
 * the venue (test/floor-plans.test.ts holds it to that).
 */
@Injectable()
export class FloorPlansService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private context(actor: PlatformVenueActor) {
    return { venueId: actor.venueId, userId: actor.userId };
  }

  // ---------------------------------------------------------------------------
  // Staff: the published plans
  // ---------------------------------------------------------------------------

  async published(principal: StaffPrincipal): Promise<PublishedFloorPlans> {
    const { venueId } = principal;
    return this.db.snapshot({ venueId, userId: principal.userId }, async (tx) => {
      const plans = await tx.floorPlan.findMany({
        where: { venueId, deletedAt: null, publishedNumber: { not: null } },
        select: { id: true, name: true, sortOrder: true, publishedNumber: true },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        take: FLOOR_PLAN_LIMITS.plansPerVenue,
      });
      if (plans.length === 0) return { plans: [], tables: [] };
      const revisions = await tx.floorPlanRevision.findMany({
        where: {
          venueId,
          kind: 'PUBLISHED',
          OR: plans.map((plan) => ({ floorPlanId: plan.id, number: plan.publishedNumber })),
        },
        select: { id: true, floorPlanId: true, document: true },
      });
      const documents = new Map(revisions.map((row) => [row.floorPlanId, documentOf(row)]));
      // Live: a table deleted since the publication is simply not listed.
      const tables = await tx.table.findMany({
        where: {
          venueId,
          deletedAt: null,
          placements: { some: { revisionId: { in: revisions.map((row) => row.id) } } },
        },
        select: { id: true, number: true, name: true, capacity: true },
        orderBy: { id: 'asc' },
      });
      return {
        plans: plans.flatMap((plan) => {
          const document = documents.get(plan.id);
          return document === undefined || plan.publishedNumber === null
            ? []
            : [
                {
                  id: plan.id,
                  name: plan.name,
                  sortOrder: plan.sortOrder,
                  publishedNumber: plan.publishedNumber,
                  document,
                },
              ];
        }),
        tables,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Platform administrator: reading
  // ---------------------------------------------------------------------------

  async list(actor: PlatformVenueActor): Promise<FloorPlanSummary[]> {
    return this.db.run(this.context(actor), async (tx) => {
      await assertPlatformActorStillAllowed(tx, actor);
      const plans = await tx.floorPlan.findMany({
        where: { venueId: actor.venueId, deletedAt: null },
        select: {
          ...PLAN_SELECT,
          revisions: { where: { kind: 'DRAFT' }, select: { id: true } },
        },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        take: FLOOR_PLAN_LIMITS.plansPerVenue,
      });
      return plans.map(({ revisions, ...plan }) => ({ ...plan, hasDraft: revisions.length > 0 }));
    });
  }

  async get(actor: PlatformVenueActor, planId: string): Promise<FloorPlanDetail> {
    return this.db.run(this.context(actor), async (tx) => {
      await assertPlatformActorStillAllowed(tx, actor);
      return this.detail(tx, actor, planId);
    });
  }

  private async detail(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    planId: string,
  ): Promise<FloorPlanDetail> {
    const plan = await tx.floorPlan.findFirst({
      where: { id: planId, venueId: actor.venueId, deletedAt: null },
      select: PLAN_SELECT,
    });
    if (plan === null) throw new AppError('NOT_FOUND');
    const draft = await this.draftRow(tx, actor, planId);
    const published = await this.publishedRow(tx, actor, plan);
    return {
      ...plan,
      hasDraft: draft !== null,
      draft: draft === null ? null : documentOf(draft),
      published: published === null ? null : documentOf(published),
    };
  }

  private draftRow(tx: TransactionClient, actor: PlatformVenueActor, planId: string) {
    return tx.floorPlanRevision.findFirst({
      where: { venueId: actor.venueId, floorPlanId: planId, kind: 'DRAFT' },
      select: { id: true, document: true },
    });
  }

  private async publishedRow(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    plan: { readonly id: string; readonly publishedNumber: number | null },
  ) {
    if (plan.publishedNumber === null) return null;
    return tx.floorPlanRevision.findFirst({
      where: {
        venueId: actor.venueId,
        floorPlanId: plan.id,
        kind: 'PUBLISHED',
        number: plan.publishedNumber,
      },
      select: { id: true, document: true },
    });
  }

  // ---------------------------------------------------------------------------
  // Platform administrator: the spaces
  // ---------------------------------------------------------------------------

  async create(
    actor: PlatformVenueActor,
    input: CreateFloorPlanInput,
    meta: RequestMeta,
  ): Promise<FloorPlanDetail> {
    const id = uuidv7();
    const now = this.clock.now();
    try {
      return await this.db.run(this.context(actor), async (tx) => {
        // Exclusive: the limit below is exact.
        await assertPlatformActorStillAllowed(tx, actor, 'exclusive');
        const count = await tx.floorPlan.count({
          where: { venueId: actor.venueId, deletedAt: null },
        });
        if (count >= FLOOR_PLAN_LIMITS.plansPerVenue) {
          throw new AppError('CONFLICT', {
            details: { reason: 'too_many_floor_plans', limit: FLOOR_PLAN_LIMITS.plansPerVenue },
          });
        }
        await tx.floorPlan.createMany({
          data: [
            {
              id,
              venueId: actor.venueId,
              name: input.name,
              sortOrder: input.sortOrder ?? count,
              createdAt: now,
            },
          ],
        });
        await this.insertRevision(
          tx,
          actor,
          id,
          'DRAFT',
          null,
          { ...EMPTY_FLOOR_PLAN_DOCUMENT, elements: [] },
          now,
        );
        await this.record(tx, actor, meta, 'floor_plan.created', id, {
          after: { name: input.name },
        });
        return this.detail(tx, actor, id);
      });
    } catch (error) {
      throw this.nameConflict(error);
    }
  }

  async update(
    actor: PlatformVenueActor,
    planId: string,
    input: UpdateFloorPlanInput,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<FloorPlanDetail> {
    const now = this.clock.now();
    try {
      return await this.db.run(this.context(actor), async (tx) => {
        await assertPlatformActorStillAllowed(tx, actor);
        const plan = await this.lockPlan(tx, actor, planId);
        this.assertVersion(plan, expectedVersion);
        const changed = Object.entries(input).filter(
          ([field, value]) =>
            (value as unknown) !== undefined && plan[field as keyof typeof plan] !== value,
        );
        if (changed.length === 0) return this.detail(tx, actor, planId);
        await tx.floorPlan.updateMany({
          where: { id: planId, venueId: actor.venueId, deletedAt: null },
          data: {
            ...(Object.fromEntries(changed) as UpdateFloorPlanInput),
            version: plan.version + 1,
          },
        });
        await this.record(tx, actor, meta, 'floor_plan.updated', planId, {
          before: Object.fromEntries(
            changed.map(([field]) => [field, plan[field as keyof typeof plan] as string | number]),
          ),
          after: Object.fromEntries(changed),
        });
        if (plan.publishedNumber !== null) {
          await this.announce(tx, actor, planId, plan.version + 1, now);
        }
        return this.detail(tx, actor, planId);
      });
    } catch (error) {
      throw this.nameConflict(error);
    }
  }

  /**
   * Soft delete. Its tables are untouched, and a later order of a table it placed
   * shows among the tables outside the plans. Published versions stay as history.
   */
  async remove(
    actor: PlatformVenueActor,
    planId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<void> {
    const now = this.clock.now();
    await this.db.run(this.context(actor), async (tx) => {
      await assertPlatformActorStillAllowed(tx, actor);
      const plan = await this.lockPlan(tx, actor, planId);
      this.assertVersion(plan, expectedVersion);
      await this.deleteDraft(tx, actor, planId);
      await tx.floorPlan.updateMany({
        where: { id: planId, venueId: actor.venueId, deletedAt: null },
        data: { deletedAt: now, version: plan.version + 1 },
      });
      await this.record(tx, actor, meta, 'floor_plan.deleted', planId, {
        before: { name: plan.name, published_number: plan.publishedNumber },
      });
      if (plan.publishedNumber !== null) {
        await this.announce(tx, actor, planId, plan.version + 1, now);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Platform administrator: unlock, save, publish, discard
  // ---------------------------------------------------------------------------

  /**
   * Starts a draft from the published layout. Staff go on seeing the published
   * one. A table deleted since then has no place in the draft.
   */
  async unlock(
    actor: PlatformVenueActor,
    planId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<FloorPlanChange> {
    const now = this.clock.now();
    return this.db.run(this.context(actor), async (tx) => {
      await assertPlatformActorStillAllowed(tx, actor);
      const plan = await this.lockPlan(tx, actor, planId);
      if (plan.state === 'UNLOCKED') {
        return { changed: false, plan: await this.detail(tx, actor, planId) };
      }
      this.assertVersion(plan, expectedVersion);
      const published = await this.publishedRow(tx, actor, plan);
      if (published === null) throw new Error('A locked floor plan has no published revision');
      const document = documentOf(published);
      const live = await this.liveTableIds(
        tx,
        actor,
        tablesOf(document).map((table) => table.tableId),
      );
      const draft: FloorPlanDocument = {
        ...document,
        elements: document.elements.filter(
          (element) => element.type !== 'table' || live.has(element.tableId),
        ),
      };
      await this.insertRevision(tx, actor, planId, 'DRAFT', null, draft, now);
      await tx.floorPlan.updateMany({
        where: { id: planId, venueId: actor.venueId, deletedAt: null },
        data: { state: 'UNLOCKED', version: plan.version + 1 },
      });
      await this.record(tx, actor, meta, 'floor_plan.unlocked', planId, {
        before: { state: 'LOCKED' },
        after: {
          state: 'UNLOCKED',
          removed_deleted_tables: document.elements.length - draft.elements.length,
        },
      });
      return { changed: true, plan: await this.detail(tx, actor, planId) };
    });
  }

  /** Replaces the draft. The same document again changes nothing. */
  async saveDraft(
    actor: PlatformVenueActor,
    planId: string,
    document: FloorPlanDocument,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<{ changed: boolean; version: number }> {
    return this.db.run(this.context(actor), async (tx) => {
      // Exclusive: two drafts saved at once cannot both claim one table.
      await assertPlatformActorStillAllowed(tx, actor, 'exclusive');
      const plan = await this.lockPlan(tx, actor, planId);
      this.assertUnlocked(plan);
      this.assertVersion(plan, expectedVersion);
      const draft = await this.draftRow(tx, actor, planId);
      if (draft === null) throw new Error('An unlocked floor plan has no draft');
      const before = documentOf(draft);
      if (isDeepStrictEqual(before, document)) return { changed: false, version: plan.version };

      await this.assertTablesFree(tx, actor, planId, document, 'editing');
      await tx.floorPlanRevision.updateMany({
        where: { id: draft.id, venueId: actor.venueId },
        data: { document: asJson(document) },
      });
      await tx.floorPlanRevisionTable.deleteMany({
        where: { venueId: actor.venueId, revisionId: draft.id },
      });
      await this.insertPlacements(tx, actor, draft.id, document);
      const version = plan.version + 1;
      await tx.floorPlan.updateMany({
        where: { id: planId, venueId: actor.venueId, deletedAt: null },
        data: { version },
      });
      await this.record(tx, actor, meta, 'floor_plan.draft_saved', planId, {
        ...changedElements(before, document),
      });
      return { changed: true, version };
    });
  }

  /** The draft becomes the new published version, and the layout is fixed again. */
  async publish(
    actor: PlatformVenueActor,
    planId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<FloorPlanChange> {
    const now = this.clock.now();
    return this.db.run(this.context(actor), async (tx) => {
      await assertPlatformActorStillAllowed(tx, actor, 'exclusive');
      const plan = await this.lockPlan(tx, actor, planId);
      this.assertUnlocked(plan);
      this.assertVersion(plan, expectedVersion);
      const draft = await this.draftRow(tx, actor, planId);
      if (draft === null) throw new Error('An unlocked floor plan has no draft');
      const document = documentOf(draft);
      await this.assertTablesFree(tx, actor, planId, document, 'publishing');

      const number = (plan.publishedNumber ?? 0) + 1;
      await this.deleteDraft(tx, actor, planId);
      const revisionId = await this.insertRevision(
        tx,
        actor,
        planId,
        'PUBLISHED',
        number,
        document,
        now,
      );
      const version = plan.version + 1;
      await tx.floorPlan.updateMany({
        where: { id: planId, venueId: actor.venueId, deletedAt: null },
        data: { state: 'LOCKED', publishedNumber: number, version },
      });
      await this.activateWaitingTables(tx, actor, document, meta);
      await this.record(tx, actor, meta, 'floor_plan.published', planId, {
        before: { state: 'UNLOCKED', published_number: plan.publishedNumber },
        after: {
          state: 'LOCKED',
          published_number: number,
          revision_id: revisionId,
          elements: document.elements.length,
          tables: tablesOf(document).length,
        },
      });
      await this.announce(tx, actor, planId, version, now);
      return { changed: true, plan: await this.detail(tx, actor, planId) };
    });
  }

  /** Back to the last published version. */
  async discardDraft(
    actor: PlatformVenueActor,
    planId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<FloorPlanChange> {
    return this.db.run(this.context(actor), async (tx) => {
      await assertPlatformActorStillAllowed(tx, actor);
      const plan = await this.lockPlan(tx, actor, planId);
      if (plan.state === 'LOCKED') {
        return { changed: false, plan: await this.detail(tx, actor, planId) };
      }
      this.assertVersion(plan, expectedVersion);
      if (plan.publishedNumber === null) {
        throw new AppError('CONFLICT', { details: { reason: 'floor_plan_never_published' } });
      }
      const discarded = await this.draftRow(tx, actor, planId);
      await this.deleteDraft(tx, actor, planId);
      await tx.floorPlan.updateMany({
        where: { id: planId, venueId: actor.venueId, deletedAt: null },
        data: { state: 'LOCKED', version: plan.version + 1 },
      });
      await this.record(tx, actor, meta, 'floor_plan.draft_discarded', planId, {
        before: {
          state: 'UNLOCKED',
          elements: discarded === null ? 0 : documentOf(discarded).elements.length,
        },
        after: { state: 'LOCKED', published_number: plan.publishedNumber },
      });
      return { changed: true, plan: await this.detail(tx, actor, planId) };
    });
  }

  // ---------------------------------------------------------------------------
  // Plumbing
  // ---------------------------------------------------------------------------

  /** Locks the plan for the rest of the transaction; unknown, deleted or foreign: 404. */
  private async lockPlan(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    planId: string,
  ): Promise<PlanRow> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM floor_plans
       WHERE id = ${planId}::uuid AND venue_id = ${actor.venueId}::uuid AND deleted_at IS NULL
         FOR NO KEY UPDATE`;
    if (rows.length !== 1) throw new AppError('NOT_FOUND');
    const plan = await tx.floorPlan.findFirst({
      where: { id: planId, venueId: actor.venueId, deletedAt: null },
      select: PLAN_SELECT,
    });
    if (plan === null) throw new AppError('NOT_FOUND');
    return plan;
  }

  private assertVersion(plan: PlanRow, expected: number): void {
    if (plan.version !== expected) {
      throw new AppError('VERSION_CONFLICT', { details: { current_version: plan.version } });
    }
  }

  private assertUnlocked(plan: PlanRow): void {
    if (plan.state !== 'UNLOCKED') {
      throw new AppError('CONFLICT', { details: { reason: 'floor_plan_locked' } });
    }
  }

  private async insertRevision(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    planId: string,
    kind: 'DRAFT' | 'PUBLISHED',
    number: number | null,
    document: FloorPlanDocument,
    now: Date,
  ): Promise<string> {
    const id = uuidv7();
    await tx.floorPlanRevision.createMany({
      data: [
        {
          id,
          venueId: actor.venueId,
          floorPlanId: planId,
          kind,
          number,
          document: asJson(document),
          createdByUserId: actor.userId,
          createdAt: now,
        },
      ],
    });
    await this.insertPlacements(tx, actor, id, document);
    return id;
  }

  private async insertPlacements(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    revisionId: string,
    document: FloorPlanDocument,
  ): Promise<void> {
    const tables = tablesOf(document);
    if (tables.length === 0) return;
    await tx.floorPlanRevisionTable.createMany({
      data: tables.map((table) => ({ venueId: actor.venueId, revisionId, ...table })),
    });
  }

  private async deleteDraft(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    planId: string,
  ): Promise<void> {
    const draft = await this.draftRow(tx, actor, planId);
    if (draft === null) return;
    await tx.floorPlanRevisionTable.deleteMany({
      where: { venueId: actor.venueId, revisionId: draft.id },
    });
    await tx.floorPlanRevision.deleteMany({ where: { id: draft.id, venueId: actor.venueId } });
  }

  private async liveTableIds(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    tableIds: readonly string[],
  ): Promise<ReadonlySet<string>> {
    if (tableIds.length === 0) return new Set();
    const rows = await tx.table.findMany({
      where: { venueId: actor.venueId, deletedAt: null, id: { in: [...tableIds] } },
      select: { id: true },
    });
    return new Set(rows.map((row) => row.id));
  }

  /**
   * Every table of the document is a live table of THIS venue, on no other plan.
   *
   * While editing, another plan holds a table if its draft does or, without a
   * draft, its published version does: a table moves between spaces by taking it
   * out of one draft first. Publishing looks at what staff see: the other plan
   * must have published without the table, or the table would show twice.
   */
  private async assertTablesFree(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    planId: string,
    document: FloorPlanDocument,
    moment: 'editing' | 'publishing',
  ): Promise<void> {
    const tableIds = tablesOf(document).map((table) => table.tableId);
    if (tableIds.length === 0) return;
    const live = await this.liveTableIds(tx, actor, tableIds);
    const unknown = tableIds.filter((tableId) => !live.has(tableId));
    if (unknown.length > 0) {
      throw new AppError('VALIDATION_FAILED', {
        details: {
          issues: [{ path: 'elements', message: 'unknown_table' }],
          table_ids: unknown,
        },
      });
    }
    const placements = await tx.floorPlanRevisionTable.findMany({
      where: {
        venueId: actor.venueId,
        tableId: { in: tableIds },
        revision: { floorPlanId: { not: planId }, floorPlan: { deletedAt: null } },
      },
      select: {
        tableId: true,
        revision: {
          select: {
            kind: true,
            number: true,
            floorPlan: {
              select: {
                publishedNumber: true,
                revisions: { where: { kind: 'DRAFT' }, select: { id: true } },
              },
            },
          },
        },
      },
    });
    const taken = placements.filter(({ revision }) => {
      const current =
        revision.kind === 'PUBLISHED' && revision.number === revision.floorPlan.publishedNumber;
      if (moment === 'publishing') return current;
      return revision.kind === 'DRAFT' || (current && revision.floorPlan.revisions.length === 0);
    });
    if (taken.length > 0) {
      throw new AppError('CONFLICT', {
        details: {
          reason: 'table_on_another_floor_plan',
          table_ids: [...new Set(taken.map((placement) => placement.tableId))],
        },
      });
    }
  }

  /**
   * Tables made on the editor go live with the plan that places them (A-186).
   * Only those: a table the venue switched off itself stays off.
   */
  private async activateWaitingTables(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    document: FloorPlanDocument,
    meta: RequestMeta,
  ): Promise<void> {
    const tableIds = tablesOf(document).map((table) => table.tableId);
    if (tableIds.length === 0) return;
    const waiting = await tx.table.findMany({
      where: {
        venueId: actor.venueId,
        id: { in: tableIds },
        deletedAt: null,
        awaitingFloorPlan: true,
      },
      select: { id: true },
    });
    for (const table of waiting) {
      await tx.table.updateMany({
        where: { id: table.id, venueId: actor.venueId, awaitingFloorPlan: true },
        data: { active: true, awaitingFloorPlan: false, version: { increment: 1 } },
      });
      await this.audit.record(tx, {
        venueId: actor.venueId,
        actorType: 'PLATFORM',
        actorUserId: actor.userId,
        action: 'table.updated',
        entityType: 'table',
        entityId: table.id,
        before: { active: false, awaitingFloorPlan: true },
        after: { active: true, awaitingFloorPlan: false },
        meta,
      });
    }
  }

  private async record(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    meta: RequestMeta,
    action: string,
    planId: string,
    change: { before?: Prisma.InputJsonObject; after?: Prisma.InputJsonObject },
  ): Promise<void> {
    await this.audit.record(tx, {
      venueId: actor.venueId,
      actorType: 'PLATFORM',
      actorUserId: actor.userId,
      action,
      entityType: 'floor_plan',
      entityId: planId,
      ...change,
      meta,
    });
  }

  /** Tells the boards to read the published plans again. */
  private async announce(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    planId: string,
    version: number,
    now: Date,
  ): Promise<void> {
    await appendOutboxEvent(tx, {
      venueId: actor.venueId,
      type: 'floor_plan.changed',
      aggregateType: 'floor_plan',
      aggregateId: planId,
      payload: { version },
      createdAt: now,
    });
  }

  private nameConflict(error: unknown): unknown {
    if (sqlStateOf(error) === DB_ERROR_CODES.UNIQUE_VIOLATION) {
      return new AppError('CONFLICT', {
        details: { reason: 'floor_plan_name_taken' },
        cause: error,
      });
    }
    return error;
  }
}
