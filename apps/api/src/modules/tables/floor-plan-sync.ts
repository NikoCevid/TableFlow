import { Inject, Injectable } from '@nestjs/common';
import type { Prisma, TransactionClient } from '@tableflow/database';
import { uuidv7 } from '@tableflow/shared';
import type { FloorPlanDocument } from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import type { VenueActor } from '../../common/security/staff-access.ts';
import { CLOCK, LOGGER } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import type { AppLogger } from '../../infra/logging/logger.ts';
import { appendOutboxEvent } from '../../infra/outbox/outbox.ts';
import { placeTable, withoutTable } from '../floor-plans/placement.ts';

type Element = FloorPlanDocument['elements'][number];
type TableElement = Extract<Element, { type: 'table' }>;

/** A table made in "Stolovi i QR" that the floor plan should show at once. */
export interface TableToPlace {
  readonly id: string;
  readonly area: string | null;
  readonly capacity: number | null;
  /** The table it was copied from ("Dodaj još jedan"): it stands beside it. */
  readonly copiedFrom?: string | undefined;
}

interface Plan {
  readonly id: string;
  readonly name: string;
  /** Null: never published (only a draft). */
  readonly publishedNumber: number | null;
  readonly version: number;
  published: FloorPlanDocument | null;
  draft: { readonly id: string; document: FloorPlanDocument } | null;
  publishedChanged: boolean;
  draftChanged: boolean;
}

const documentOf = (value: Prisma.JsonValue) => value as unknown as FloorPlanDocument;
const asJson = (document: FloorPlanDocument) => document as unknown as Prisma.InputJsonObject;
const tablesOf = (document: FloorPlanDocument): TableElement[] =>
  document.elements.filter((element): element is TableElement => element.type === 'table');
const sameText = (a: string | null, b: string | null) =>
  a !== null && b !== null && a.trim().toLocaleLowerCase('hr') === b.trim().toLocaleLowerCase('hr');

/**
 * Keeps the venue's floor plans in step with its tables (A-212 B, 6), in the
 * transaction that makes or deletes the table:
 *  - a table made in "Stolovi i QR" gets a place at once on the plan of its
 *    area (beside the table it was copied from, or the last of its area; a
 *    plan named like its area; else the first plan), as a new published
 *    version and in the plan's open draft too, so publishing the draft keeps it;
 *  - a deleted table leaves the published plan and the draft.
 * Written by the system (audited as SYSTEM, `caused_by` the user); the boards
 * are told once per plan. A venue without a published plan: nothing to do (the
 * board shows its list). A table made ON the editor (A-186) is placed there,
 * not here.
 *
 * The plans are locked like the editor locks them, so a save of the editor
 * that crosses this one waits, then sees a new version and is told to reload
 * (409): it never silently drops the table.
 */
@Injectable()
export class FloorPlanSync {
  constructor(
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LOGGER) private readonly logger: AppLogger,
  ) {}

  async place(
    tx: TransactionClient,
    actor: VenueActor,
    tables: readonly TableToPlace[],
    meta: RequestMeta,
  ): Promise<void> {
    if (tables.length === 0) return;
    // Only a plan staff can see: a venue whose plans are all unpublished shows its list.
    const plans = (await this.load(tx, actor)).filter((plan) => plan.published !== null);
    if (plans.length === 0) return;
    const areas = await this.areasOf(tx, actor, plans);
    const placed: { plan: Plan; tableId: string; elementId: string; inZone: boolean }[] = [];

    for (const table of tables) {
      const { plan, model } = this.choose(plans, areas, table);
      if (plan.published === null) continue;
      const elementId = uuidv7();
      const request = {
        tableId: table.id,
        elementId,
        capacity: table.capacity,
        newId: uuidv7,
      };
      const published = placeTable(plan.published, {
        ...request,
        model: model ?? this.modelIn(plan.published, areas, table),
      });
      if (published === null) {
        this.logger.warn(
          { venue_id: actor.venueId, floor_plan_id: plan.id, table_id: table.id },
          'no room for a new table on the floor plan; it stays off the plan',
        );
        continue;
      }
      plan.published = published.document;
      plan.publishedChanged = true;
      if (plan.draft !== null) {
        const inDraft = placeTable(plan.draft.document, {
          ...request,
          model: this.modelIn(plan.draft.document, areas, table),
        });
        if (inDraft !== null) {
          plan.draft.document = inDraft.document;
          plan.draftChanged = true;
        }
      }
      // A table placed now is a model for the next one of the same request.
      areas.set(table.id, table.area);
      placed.push({ plan, tableId: table.id, elementId, inZone: published.inNewTablesZone });
    }

    for (const plan of plans) {
      if (!plan.publishedChanged) continue;
      const number = await this.save(tx, actor, plan);
      for (const entry of placed.filter((item) => item.plan === plan)) {
        await this.record(tx, actor, meta, 'floor_plan.table_placed', plan.id, {
          table_id: entry.tableId,
          element_id: entry.elementId,
          published_number: number,
          in_draft: plan.draftChanged,
          in_new_tables_zone: entry.inZone,
        });
      }
    }
  }

  async remove(
    tx: TransactionClient,
    actor: VenueActor,
    tableId: string,
    meta: RequestMeta,
  ): Promise<void> {
    const plans = await this.load(tx, actor);
    for (const plan of plans) {
      const published = plan.published === null ? undefined : withoutTable(plan.published, tableId);
      const draft = plan.draft === null ? undefined : withoutTable(plan.draft.document, tableId);
      if (published === undefined && draft === undefined) continue;
      if (published !== undefined) {
        plan.published = published;
        plan.publishedChanged = true;
      }
      if (draft !== undefined && plan.draft !== null) {
        plan.draft.document = draft;
        plan.draftChanged = true;
      }
      const number = await this.save(tx, actor, plan);
      await this.record(tx, actor, meta, 'floor_plan.table_removed', plan.id, {
        table_id: tableId,
        published_number: number,
        in_draft: plan.draftChanged,
      });
    }
  }

  /** The venue's plans, locked, with their current published version (if any) and draft. */
  private async load(tx: TransactionClient, actor: VenueActor): Promise<Plan[]> {
    const { venueId } = actor;
    // The same lock the editor takes (FloorPlansService.lockPlan), in a fixed order.
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM floor_plans
       WHERE venue_id = ${venueId}::uuid AND deleted_at IS NULL
       ORDER BY id
         FOR NO KEY UPDATE`;
    if (locked.length === 0) return [];
    const rows = await tx.floorPlan.findMany({
      where: { venueId, deletedAt: null, id: { in: locked.map((row) => row.id) } },
      select: { id: true, name: true, publishedNumber: true, version: true },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
    const revisions = await tx.floorPlanRevision.findMany({
      where: {
        venueId,
        OR: rows.flatMap((row) => [
          { floorPlanId: row.id, kind: 'DRAFT' as const },
          ...(row.publishedNumber === null
            ? []
            : [{ floorPlanId: row.id, kind: 'PUBLISHED' as const, number: row.publishedNumber }]),
        ]),
      },
      select: { id: true, floorPlanId: true, kind: true, document: true },
    });
    return rows.map((row) => {
      const published = revisions.find(
        (revision) => revision.floorPlanId === row.id && revision.kind === 'PUBLISHED',
      );
      const draft = revisions.find(
        (revision) => revision.floorPlanId === row.id && revision.kind === 'DRAFT',
      );
      return {
        id: row.id,
        name: row.name,
        publishedNumber: row.publishedNumber,
        version: row.version,
        published: published === undefined ? null : documentOf(published.document),
        draft: draft === undefined ? null : { id: draft.id, document: documentOf(draft.document) },
        publishedChanged: false,
        draftChanged: false,
      };
    });
  }

  /** The area of every table the plans show (published or draft), live. */
  private async areasOf(
    tx: TransactionClient,
    actor: VenueActor,
    plans: readonly Plan[],
  ): Promise<Map<string, string | null>> {
    const ids = new Set(
      plans.flatMap((plan) =>
        [
          ...(plan.published === null ? [] : [plan.published]),
          ...(plan.draft === null ? [] : [plan.draft.document]),
        ].flatMap((document) => tablesOf(document).map((element) => element.tableId)),
      ),
    );
    if (ids.size === 0) return new Map();
    const rows = await tx.table.findMany({
      where: { venueId: actor.venueId, deletedAt: null, id: { in: [...ids] } },
      select: { id: true, area: true },
    });
    return new Map(rows.map((row) => [row.id, row.area]));
  }

  /** Where a new table goes, and what it stands beside. */
  private choose(
    plans: readonly Plan[],
    areas: ReadonlyMap<string, string | null>,
    table: TableToPlace,
  ): { plan: Plan; model: TableElement | undefined } {
    // 1. Beside the table it was copied from.
    if (table.copiedFrom !== undefined) {
      for (const plan of plans) {
        if (plan.published === null) continue;
        const model = tablesOf(plan.published).find(
          (element) => element.tableId === table.copiedFrom,
        );
        if (model !== undefined) return { plan, model };
      }
    }
    // 2. The plan with the tables of its area.
    const ofArea = plans.find(
      (plan) => plan.published !== null && this.modelIn(plan.published, areas, table) !== undefined,
    );
    if (ofArea !== undefined) return { plan: ofArea, model: undefined };
    // 3. A plan named like its area ("Terasa"); 4. the first plan.
    const named = plans.find((plan) => sameText(plan.name, table.area));
    const first = plans[0];
    if (first === undefined) throw new Error('choose() needs a plan');
    return { plan: named ?? first, model: undefined };
  }

  /** The last table of the same area on this document (the newest stands last). */
  private modelIn(
    document: FloorPlanDocument,
    areas: ReadonlyMap<string, string | null>,
    table: TableToPlace,
  ): TableElement | undefined {
    if (table.copiedFrom !== undefined) {
      const copied = tablesOf(document).find((element) => element.tableId === table.copiedFrom);
      if (copied !== undefined) return copied;
    }
    if (table.area === null) return undefined;
    return tablesOf(document)
      .filter((element) => sameText(areas.get(element.tableId) ?? null, table.area))
      .at(-1);
  }

  /**
   * A new published version when what staff see changed (published versions
   * never change), the draft, the plan's version up, the boards told. Returns
   * the published number after it (null: never published).
   */
  private async save(tx: TransactionClient, actor: VenueActor, plan: Plan): Promise<number | null> {
    const now = this.clock.now();
    let number = plan.publishedNumber;
    if (plan.publishedChanged && plan.published !== null) {
      number = (plan.publishedNumber ?? 0) + 1;
      const revisionId = uuidv7();
      await tx.floorPlanRevision.createMany({
        data: [
          {
            id: revisionId,
            venueId: actor.venueId,
            floorPlanId: plan.id,
            kind: 'PUBLISHED',
            number,
            document: asJson(plan.published),
            createdByUserId: actor.userId,
            createdAt: now,
          },
        ],
      });
      await this.insertPlacements(tx, actor, revisionId, plan.published);
    }
    if (plan.draft !== null && plan.draftChanged) {
      await tx.floorPlanRevision.updateMany({
        where: { id: plan.draft.id, venueId: actor.venueId },
        data: { document: asJson(plan.draft.document) },
      });
      await tx.floorPlanRevisionTable.deleteMany({
        where: { venueId: actor.venueId, revisionId: plan.draft.id },
      });
      await this.insertPlacements(tx, actor, plan.draft.id, plan.draft.document);
    }
    const version = plan.version + 1;
    await tx.floorPlan.updateMany({
      where: { id: plan.id, venueId: actor.venueId, deletedAt: null },
      data: { publishedNumber: number, version },
    });
    // Staff never see a draft: only a new published version is announced.
    if (plan.publishedChanged) {
      await appendOutboxEvent(tx, {
        venueId: actor.venueId,
        type: 'floor_plan.changed',
        aggregateType: 'floor_plan',
        aggregateId: plan.id,
        payload: { version },
        createdAt: now,
      });
    }
    return number;
  }

  private async insertPlacements(
    tx: TransactionClient,
    actor: VenueActor,
    revisionId: string,
    document: FloorPlanDocument,
  ): Promise<void> {
    const tables = tablesOf(document);
    if (tables.length === 0) return;
    await tx.floorPlanRevisionTable.createMany({
      data: tables.map((element) => ({
        venueId: actor.venueId,
        revisionId,
        tableId: element.tableId,
        elementId: element.id,
      })),
    });
  }

  private async record(
    tx: TransactionClient,
    actor: VenueActor,
    meta: RequestMeta,
    action: 'floor_plan.table_placed' | 'floor_plan.table_removed',
    planId: string,
    after: Prisma.InputJsonObject,
  ): Promise<void> {
    await this.audit.record(tx, {
      venueId: actor.venueId,
      // The plan is changed by the system, because of what the user did.
      actorType: 'SYSTEM',
      action,
      entityType: 'floor_plan',
      entityId: planId,
      after: { ...after, caused_by: actor.userId },
      meta,
    });
  }
}
