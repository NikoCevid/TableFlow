import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import {
  DB_ERROR_CODES,
  type Prisma,
  type TransactionClient,
  sqlStateOf,
} from '@tableflow/database';
import {
  MAX_TABLES_PER_VENUE,
  QR_TOKEN_PREFIX_LENGTH,
  nextTableNumber,
  qrUrl,
  tableNumberRange,
  uuidv7,
} from '@tableflow/shared';
import type { QrStatus } from '@tableflow/types';
import type {
  CreateTableInput,
  CreateTablesBatchInput,
  TableOrderingInput,
  UpdateTableInput,
} from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import {
  type VenueActor,
  actorTypeOf,
  assertActorStillPermitted,
} from '../../common/security/staff-access.ts';
import { generateOpaqueToken, sha256Hex } from '../../common/security/tokens.ts';
import { CLOCK, ENV, LOGGER, STORAGE_PROVIDER } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import { claimIdempotencyKey, rememberResponse } from '../../infra/idempotency/idempotency.ts';
import { appendOutboxEvent } from '../../infra/outbox/outbox.ts';
import type { AppLogger } from '../../infra/logging/logger.ts';
import {
  type StorageProvider,
  type StoredObject,
  qrImageKey,
} from '../../infra/storage/storage-provider.ts';
import { stillInPlay } from '../orders/order-visibility.ts';
import { RealtimeService } from '../realtime/realtime.service.ts';
import { FloorPlanSync } from './floor-plan-sync.ts';
import { QR_IMAGE_CONTENT_TYPE, renderQrPng } from './qr-image.ts';

const TABLE_SELECT = {
  id: true,
  number: true,
  name: true,
  capacity: true,
  area: true,
  active: true,
  orderingEnabled: true,
  awaitingFloorPlan: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

export interface TableView {
  readonly id: string;
  readonly number: string;
  readonly name: string | null;
  readonly capacity: number | null;
  readonly area: string | null;
  readonly active: boolean;
  readonly orderingEnabled: boolean;
  /** Made on the floor plan editor: inactive until a published plan places it (A-186). */
  readonly awaitingFloorPlan: boolean;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** Whether guests can currently scan a code for this table. No code details: those need `qr.manage`. */
  readonly hasActiveQrCode: boolean;
}

/** A QR code as staff see it. Never the token and never its hash. */
export interface QrCodeView {
  readonly id: string;
  /** First characters of the token: enough to tell two printed codes apart, useless for scanning. */
  readonly tokenPrefix: string;
  readonly status: QrStatus;
  readonly createdAt: Date;
  readonly rotatedAt: Date | null;
  /** A rotated code keeps working until this moment (null: it stopped at rotation). */
  readonly graceUntil: Date | null;
  readonly hasImage: boolean;
}

/** A code that was just created. The URL is shown ONCE; afterwards only the image contains it. */
export interface NewQrCodeView extends QrCodeView {
  readonly url: string;
}

export interface TableQrView {
  /** The code printed on the table, if it has one. */
  readonly active: QrCodeView | null;
  /** Older codes that still work because their grace period has not ended. */
  readonly inGrace: readonly QrCodeView[];
}

interface PreparedCode {
  readonly id: string;
  readonly tokenHash: string;
  readonly tokenPrefix: string;
  readonly url: string;
  readonly imageKey: string;
}

const QR_SELECT = {
  id: true,
  tokenPrefix: true,
  status: true,
  createdAt: true,
  rotatedAt: true,
  graceUntil: true,
  imageStorageKey: true,
} as const;

interface QrRow {
  readonly id: string;
  readonly tokenPrefix: string;
  readonly status: QrStatus;
  readonly createdAt: Date;
  readonly rotatedAt: Date | null;
  readonly graceUntil: Date | null;
  readonly imageStorageKey: string | null;
}

function toQrView(row: QrRow): QrCodeView {
  return {
    id: row.id,
    tokenPrefix: row.tokenPrefix,
    status: row.status,
    createdAt: row.createdAt,
    rotatedAt: row.rotatedAt,
    graceUntil: row.graceUntil,
    hasImage: row.imageStorageKey !== null,
  };
}

/**
 * Tables of a venue and their QR codes.
 *
 * A QR code encodes `<web origin>/t/<token>`. The token is generated here,
 * shown once in the response that created it, rendered into an image kept in
 * private storage, and otherwise exists only as a SHA-256 in the database.
 */
@Injectable()
export class TablesService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(ENV) private readonly env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
    @Inject(FloorPlanSync) private readonly floorPlans: FloorPlanSync,
  ) {}

  private context(principal: VenueActor) {
    return { venueId: principal.venueId, userId: principal.userId };
  }

  // ---------------------------------------------------------------------------
  // QR code plumbing
  // ---------------------------------------------------------------------------

  /**
   * Generates a token and stores its image BEFORE the database transaction.
   * If the transaction then fails, what is left is an image of a token that
   * was never registered: it opens nothing. The opposite order could leave a
   * working code whose image can never be produced again (the token is not
   * stored anywhere).
   */
  private async prepareCode(venueId: string): Promise<PreparedCode> {
    const token = generateOpaqueToken();
    const id = uuidv7();
    const url = qrUrl(this.env.webOrigin, token);
    const imageKey = qrImageKey(venueId, id);
    await this.storage.put(imageKey, await renderQrPng(url), {
      contentType: QR_IMAGE_CONTENT_TYPE,
    });
    return {
      id,
      tokenHash: sha256Hex(token),
      tokenPrefix: token.slice(0, QR_TOKEN_PREFIX_LENGTH),
      url,
      imageKey,
    };
  }

  /**
   * After a failed transaction: discards the image prepared for `code`, unless
   * the code turns out to be registered after all (the commit went through and
   * only its acknowledgement was lost). Deleting then would leave a working
   * code whose image can never be produced again. If it cannot be told, the
   * image is kept: an orphaned image of an unregistered token opens nothing.
   */
  private async discardUnlessRegistered(
    principal: VenueActor,
    code: PreparedCode,
    requestId: string,
  ): Promise<void> {
    try {
      const registered = await this.db.run(this.context(principal), (tx) =>
        tx.qrCode.findFirst({
          where: { id: code.id, venueId: principal.venueId },
          select: { id: true },
        }),
      );
      if (registered !== null) return;
    } catch (error) {
      this.logger.warn(
        { err: error, request_id: requestId },
        'could not check whether a QR code was registered; its image is kept',
      );
      return;
    }
    await this.discardImages([code.imageKey], requestId);
  }

  /** Best effort: a leftover image of a dead token is harmless, a failed request is not. */
  private async discardImages(keys: readonly (string | null)[], requestId: string): Promise<void> {
    for (const key of keys) {
      if (key === null) continue;
      try {
        await this.storage.delete(key);
      } catch (error) {
        this.logger.warn({ err: error, request_id: requestId }, 'could not delete a QR image');
      }
    }
  }

  private insertCode(
    tx: TransactionClient,
    venueId: string,
    tableId: string,
    code: PreparedCode,
    now: Date,
  ) {
    return tx.qrCode.createMany({
      data: [
        {
          id: code.id,
          venueId,
          tableId,
          tokenHash: code.tokenHash,
          tokenPrefix: code.tokenPrefix,
          imageStorageKey: code.imageKey,
          createdAt: now,
        },
      ],
    });
  }

  private newCodeView(code: PreparedCode, now: Date): NewQrCodeView {
    return {
      id: code.id,
      tokenPrefix: code.tokenPrefix,
      status: 'ACTIVE',
      createdAt: now,
      rotatedAt: null,
      graceUntil: null,
      hasImage: true,
      url: code.url,
    };
  }

  /**
   * Locks the table row for the rest of the transaction and returns it, or
   * answers NOT_FOUND for an unknown, deleted or foreign table. NO KEY UPDATE:
   * rows that merely reference the table (orders, sessions) are not blocked.
   */
  private async lockTable(
    tx: TransactionClient,
    principal: VenueActor,
    tableId: string,
  ): Promise<void> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM tables
       WHERE id = ${tableId}::uuid AND venue_id = ${principal.venueId}::uuid AND deleted_at IS NULL
         FOR NO KEY UPDATE`;
    if (rows.length !== 1) throw new AppError('NOT_FOUND');
  }

  /**
   * Optimistic concurrency for QR operations (If-Match): the table's ACTIVE
   * code must still be the one the editor saw (null: the table had none).
   * Called under the table lock.
   */
  private async assertActiveCode(
    tx: TransactionClient,
    principal: VenueActor,
    tableId: string,
    expectedActiveId: string | null,
  ): Promise<void> {
    const active = await tx.qrCode.findFirst({
      where: { venueId: principal.venueId, tableId, status: 'ACTIVE' },
      select: { id: true },
    });
    if ((active?.id ?? null) !== expectedActiveId) {
      throw new AppError('VERSION_CONFLICT', { details: { reason: 'qr_code_changed' } });
    }
  }

  /**
   * Ends codes of a table (inside the caller's transaction) and returns the
   * image keys to discard after commit.
   *  - the ACTIVE code becomes ROTATED (with an optional grace period) or REVOKED;
   *  - with `endGrace`, older codes that are still inside a grace period are revoked too.
   */
  private async retireCodes(
    tx: TransactionClient,
    principal: VenueActor,
    tableId: string,
    options: {
      readonly as: 'ROTATED' | 'REVOKED';
      readonly graceUntil: Date | null;
      readonly endGrace: boolean;
    },
    now: Date,
  ): Promise<{ active: QrRow | undefined; ended: QrRow[]; imageKeys: (string | null)[] }> {
    const codes = await tx.qrCode.findMany({
      where: {
        venueId: principal.venueId,
        tableId,
        OR: [{ status: 'ACTIVE' }, { status: 'ROTATED', graceUntil: { gt: now } }],
      },
      select: QR_SELECT,
      orderBy: { id: 'asc' },
    });
    const active = codes.find((code) => code.status === 'ACTIVE');
    const inGrace = codes.filter((code) => code.status === 'ROTATED');
    const imageKeys: (string | null)[] = [];
    const ended: QrRow[] = [];

    if (active !== undefined) {
      await tx.qrCode.updateMany({
        where: { id: active.id, venueId: principal.venueId, status: 'ACTIVE' },
        data:
          options.as === 'ROTATED'
            ? {
                status: 'ROTATED',
                rotatedAt: now,
                graceUntil: options.graceUntil,
                imageStorageKey: null,
              }
            : { status: 'REVOKED', imageStorageKey: null },
      });
      imageKeys.push(active.imageStorageKey);
      ended.push(active);
    }
    if (options.endGrace) {
      for (const code of inGrace) {
        await tx.qrCode.updateMany({
          where: { id: code.id, venueId: principal.venueId, status: 'ROTATED' },
          data: { status: 'REVOKED', graceUntil: null, imageStorageKey: null },
        });
        imageKeys.push(code.imageStorageKey);
        ended.push(code);
      }
    }
    return { active, ended, imageKeys };
  }

  // ---------------------------------------------------------------------------
  // Tables
  // ---------------------------------------------------------------------------

  async list(principal: VenueActor): Promise<TableView[]> {
    const rows = await this.db.run(this.context(principal), (tx) =>
      tx.table.findMany({
        where: { venueId: principal.venueId, deletedAt: null },
        select: { ...TABLE_SELECT, qrCodes: { where: { status: 'ACTIVE' }, select: { id: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: MAX_TABLES_PER_VENUE,
      }),
    );
    return rows.map(({ qrCodes, ...table }) => ({ ...table, hasActiveQrCode: qrCodes.length > 0 }));
  }

  async get(principal: VenueActor, tableId: string): Promise<TableView> {
    const row = await this.db.run(this.context(principal), (tx) =>
      tx.table.findFirst({
        where: { id: tableId, venueId: principal.venueId, deletedAt: null },
        select: { ...TABLE_SELECT, qrCodes: { where: { status: 'ACTIVE' }, select: { id: true } } },
      }),
    );
    if (row === null) throw new AppError('NOT_FOUND');
    const { qrCodes, ...table } = row;
    return { ...table, hasActiveQrCode: qrCodes.length > 0 };
  }

  /** Creates a table together with its first QR code. */
  async create(
    principal: VenueActor,
    input: CreateTableInput,
    meta: RequestMeta,
    options: {
      /** Made on the floor plan editor: inactive until a published plan places it. */
      readonly awaitingFloorPlan?: boolean;
    } = {},
  ): Promise<{ table: TableView; qrCode: NewQrCodeView }> {
    const awaiting = options.awaitingFloorPlan === true;
    const code = await this.prepareCode(principal.venueId);
    const tableId = uuidv7();
    const now = this.clock.now();

    try {
      const table = await this.db.run(this.context(principal), async (tx) => {
        // Exclusive: also serialises table creation of the venue, so the limit below is exact.
        await assertActorStillPermitted(tx, principal, 'table.write', 'exclusive');
        const count = await tx.table.count({
          where: { venueId: principal.venueId, deletedAt: null },
        });
        if (count >= MAX_TABLES_PER_VENUE) {
          throw new AppError('CONFLICT', {
            details: { reason: 'too_many_tables', limit: MAX_TABLES_PER_VENUE },
          });
        }

        await tx.table.createMany({
          data: [
            {
              id: tableId,
              venueId: principal.venueId,
              number: input.number,
              name: input.name ?? null,
              capacity: input.capacity ?? null,
              area: input.area ?? null,
              active: awaiting ? false : (input.active ?? true),
              orderingEnabled: input.orderingEnabled ?? true,
              awaitingFloorPlan: awaiting,
              createdAt: now,
            },
          ],
        });
        await this.insertCode(tx, principal.venueId, tableId, code, now);

        const created = await tx.table.findFirst({
          where: { id: tableId, venueId: principal.venueId },
          select: TABLE_SELECT,
        });
        if (created === null) throw new Error('The table that was just created is not visible');

        await this.audit.record(tx, {
          venueId: principal.venueId,
          actorType: actorTypeOf(principal),
          actorUserId: principal.userId,
          action: 'table.created',
          entityType: 'table',
          entityId: tableId,
          after: {
            number: created.number,
            name: created.name,
            capacity: created.capacity,
            area: created.area,
            active: created.active,
            orderingEnabled: created.orderingEnabled,
            ...(awaiting ? { awaitingFloorPlan: true } : {}),
          },
          meta,
        });
        await this.audit.record(tx, {
          venueId: principal.venueId,
          actorType: actorTypeOf(principal),
          actorUserId: principal.userId,
          action: 'qr.created',
          entityType: 'qr_code',
          entityId: code.id,
          after: { table_id: tableId, token_prefix: code.tokenPrefix },
          meta,
        });
        // On the floor plan at once (A-212 B); a table made on the editor is placed there.
        if (!awaiting) {
          await this.floorPlans.place(
            tx,
            principal,
            [{ id: tableId, area: created.area, capacity: created.capacity }],
            meta,
          );
        }
        return created;
      });
      return {
        table: { ...table, hasActiveQrCode: true },
        qrCode: this.newCodeView(code, now),
      };
    } catch (error) {
      await this.discardUnlessRegistered(principal, code, meta.requestId);
      if (sqlStateOf(error) === DB_ERROR_CODES.UNIQUE_VIOLATION) {
        throw new AppError('CONFLICT', { details: { reason: 'table_number_taken' }, cause: error });
      }
      throw error;
    }
  }

  /**
   * "Dodaj još jedan" and "Dodaj više" (A-212), with an Idempotency-Key: the
   * same request again (a lost answer, a second tap) answers what the first
   * one made and makes nothing.
   *
   *  - `next`: a copy of the table added last (capacity, area, active,
   *    ordering; not its name) under the next number in its format, the first
   *    free one (05 → 06, 9 → 10, A3 → A4). No table yet: "1".
   *  - `range`: every number of the range; numbers that exist are skipped and
   *    named in the answer.
   *
   * Each table gets its QR code as `create` does (audited the same way, with
   * `batch: true`), all in one transaction: all of them or none. The answer
   * never carries a QR URL: it is stored for replays, and a token is only
   * ever stored as its hash. The codes are printed from their images.
   */
  async createBatch(
    principal: VenueActor,
    input: CreateTablesBatchInput,
    idempotencyKey: string,
    meta: RequestMeta,
  ): Promise<{ status: number; body: unknown; replayed: boolean }> {
    const range = input.kind === 'range' ? tableNumberRange(input.from, input.to) : null;
    if (range !== null && !range.ok) throw new AppError('VALIDATION_FAILED');
    const venueId = principal.venueId;
    // Images first, as in `create`: one per table this request could make.
    const codes = await Promise.all(
      Array.from({ length: range?.numbers.length ?? 1 }, () => this.prepareCode(venueId)),
    );
    const now = this.clock.now();
    let used = 0;
    try {
      const outcome = await this.db.run(
        this.context(principal),
        async (tx) => {
          // Exclusive: serialises table creation of the venue (the limit, the
          // numbers), and a second request with the same key waits here and
          // then finds the first one's answer.
          await assertActorStillPermitted(tx, principal, 'table.write', 'exclusive');
          const claim = await claimIdempotencyKey(tx, {
            scope: `tables_batch:${venueId}:${principal.userId}`,
            key: idempotencyKey,
            venueId,
            request: input,
            hashSecret: this.env.idempotencyHashSecret,
            now,
          });
          if (claim.kind === 'replay') {
            return { status: claim.status, body: claim.body as unknown, replayed: true };
          }

          const live = await tx.table.findMany({
            where: { venueId, deletedAt: null },
            select: {
              id: true,
              number: true,
              capacity: true,
              area: true,
              active: true,
              orderingEnabled: true,
              awaitingFloorPlan: true,
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          });
          const taken = new Set(live.map((table) => table.number));
          let rows: {
            number: string;
            capacity: number | null;
            area: string | null;
            active: boolean;
            orderingEnabled: boolean;
          }[];
          let skipped: string[] = [];
          // The table copied ("Dodaj još jedan"): the new one stands beside it on the plan.
          let copiedFrom: string | undefined;
          if (input.kind === 'next') {
            // A table waiting for its floor plan (A-186) is not a model.
            const last = live.find((table) => !table.awaitingFloorPlan) ?? null;
            copiedFrom = last?.id;
            const number = nextTableNumber(last?.number ?? null, taken);
            if (number === null) {
              throw new AppError('CONFLICT', { details: { reason: 'no_next_table_number' } });
            }
            rows = [
              {
                number,
                capacity: last?.capacity ?? null,
                area: last?.area ?? null,
                active: last?.active ?? true,
                orderingEnabled: last?.orderingEnabled ?? true,
              },
            ];
          } else {
            const numbers = range?.ok === true ? range.numbers : [];
            skipped = numbers.filter((number) => taken.has(number));
            rows = numbers
              .filter((number) => !taken.has(number))
              .map((number) => ({
                number,
                capacity: input.capacity ?? null,
                area: input.area ?? null,
                active: true,
                orderingEnabled: true,
              }));
          }
          if (live.length + rows.length > MAX_TABLES_PER_VENUE) {
            throw new AppError('CONFLICT', {
              details: { reason: 'too_many_tables', limit: MAX_TABLES_PER_VENUE },
            });
          }

          const ids = rows.map(() => uuidv7());
          if (rows.length > 0) {
            await tx.table.createMany({
              data: rows.map((row, index) => ({
                id: ids[index] ?? '',
                venueId,
                ...row,
                awaitingFloorPlan: false,
                createdAt: now,
              })),
            });
          }
          for (const [index, row] of rows.entries()) {
            const tableId = ids[index] ?? '';
            const code = codes[index];
            if (code === undefined) throw new Error('A prepared QR code is missing');
            await this.insertCode(tx, venueId, tableId, code, now);
            used = index + 1;
            await this.audit.record(tx, {
              venueId,
              actorType: actorTypeOf(principal),
              actorUserId: principal.userId,
              action: 'table.created',
              entityType: 'table',
              entityId: tableId,
              after: { ...row, name: null, batch: true },
              meta,
            });
            await this.audit.record(tx, {
              venueId,
              actorType: actorTypeOf(principal),
              actorUserId: principal.userId,
              action: 'qr.created',
              entityType: 'qr_code',
              entityId: code.id,
              after: { table_id: tableId, token_prefix: code.tokenPrefix },
              meta,
            });
          }
          const rowsById = new Map(
            (
              await tx.table.findMany({ where: { venueId, id: { in: ids } }, select: TABLE_SELECT })
            ).map((table) => [table.id, table] as const),
          );
          // In the order of the numbers (ids made in one millisecond do not sort).
          const created = ids.flatMap((id) => {
            const table = rowsById.get(id);
            return table === undefined ? [] : [table];
          });
          // On the floor plan at once, in the order of the numbers (A-212 B).
          await this.floorPlans.place(
            tx,
            principal,
            created.map((table) => ({
              id: table.id,
              area: table.area,
              capacity: table.capacity,
              copiedFrom,
            })),
            meta,
          );
          const body = JSON.parse(
            JSON.stringify({
              tables: created.map((table) => ({ ...table, hasActiveQrCode: true })),
              skipped,
            }),
          ) as Prisma.InputJsonValue;
          await rememberResponse(tx, claim.id, { status: 201, body, resourceId: venueId });
          return { status: 201, body, replayed: false };
        },
        { timeoutMs: 30_000 },
      );
      // Images prepared for tables that were not made (skipped, or a replay).
      await this.discardImages(
        codes.slice(outcome.replayed ? 0 : used).map((code) => code.imageKey),
        meta.requestId,
      );
      return outcome;
    } catch (error) {
      for (const code of codes) await this.discardUnlessRegistered(principal, code, meta.requestId);
      if (sqlStateOf(error) === DB_ERROR_CODES.UNIQUE_VIOLATION) {
        throw new AppError('CONFLICT', { details: { reason: 'table_number_taken' }, cause: error });
      }
      throw error;
    }
  }

  /**
   * Updates a table. `expectedVersion` is the version the editor read
   * (If-Match); a stale one changes nothing.
   */
  async update(
    principal: VenueActor,
    tableId: string,
    input: UpdateTableInput,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<TableView> {
    try {
      const view = await this.db.run(this.context(principal), async (tx) => {
        await assertActorStillPermitted(tx, principal, 'table.write');
        await this.lockTable(tx, principal, tableId);
        const before = await tx.table.findFirst({
          where: { id: tableId, venueId: principal.venueId, deletedAt: null },
          select: {
            ...TABLE_SELECT,
            qrCodes: { where: { status: 'ACTIVE' }, select: { id: true } },
          },
        });
        if (before === null) throw new AppError('NOT_FOUND');
        const { qrCodes, ...current } = before;
        const hasActiveQrCode = qrCodes.length > 0;
        if (current.version !== expectedVersion) {
          throw new AppError('VERSION_CONFLICT', { details: { current_version: current.version } });
        }

        // A key that is present but undefined (not reachable from JSON) is not a change.
        const changed = Object.entries(input).filter(
          ([field, value]) =>
            (value as unknown) !== undefined && current[field as keyof typeof current] !== value,
        );
        if (changed.length === 0) return { ...current, hasActiveQrCode };

        const data = Object.fromEntries(changed) as UpdateTableInput;
        await tx.table.updateMany({
          where: { id: tableId, venueId: principal.venueId, deletedAt: null },
          // Switched on or off by hand: it no longer waits for a floor plan.
          data: {
            ...data,
            ...(data.active === undefined ? {} : { awaitingFloorPlan: false }),
            version: { increment: 1 },
          },
        });
        const after = await tx.table.findFirst({
          where: { id: tableId, venueId: principal.venueId },
          select: TABLE_SELECT,
        });
        if (after === null) throw new AppError('NOT_FOUND');

        await this.audit.record(tx, {
          venueId: principal.venueId,
          actorType: actorTypeOf(principal),
          actorUserId: principal.userId,
          action: 'table.updated',
          entityType: 'table',
          entityId: tableId,
          before: Object.fromEntries(
            changed.map(([field]) => [field, current[field as keyof typeof current]]),
          ),
          after: Object.fromEntries(changed),
          meta,
        });
        await this.announce(tx, principal, tableId, after.version);
        return { ...after, hasActiveQrCode };
      });
      // A switched-off table ends its guests' sessions; their sockets end now.
      if (!view.active) this.realtime.endTableGuests(tableId);
      return view;
    } catch (error) {
      if (sqlStateOf(error) === DB_ERROR_CODES.UNIQUE_VIOLATION) {
        throw new AppError('CONFLICT', { details: { reason: 'table_number_taken' }, cause: error });
      }
      throw error;
    }
  }

  /**
   * Pause or resume QR ordering on one table, and nothing else (A-212 B):
   * `table.ordering`, which waiters hold too, unlike `table.write`. The same
   * If-Match as a PATCH. Already so: answered as it is, nothing written.
   * Guests already seated keep their session and are told ordering is paused
   * (as with a PATCH); a new scan is told so too.
   */
  async setOrdering(
    principal: VenueActor,
    tableId: string,
    input: TableOrderingInput,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<TableView> {
    return this.db.run(this.context(principal), async (tx) => {
      await assertActorStillPermitted(tx, principal, 'table.ordering');
      await this.lockTable(tx, principal, tableId);
      const before = await tx.table.findFirst({
        where: { id: tableId, venueId: principal.venueId, deletedAt: null },
        select: {
          ...TABLE_SELECT,
          qrCodes: { where: { status: 'ACTIVE' }, select: { id: true } },
        },
      });
      if (before === null) throw new AppError('NOT_FOUND');
      const { qrCodes, ...current } = before;
      const hasActiveQrCode = qrCodes.length > 0;
      if (current.orderingEnabled === input.orderingEnabled) {
        return { ...current, hasActiveQrCode };
      }
      if (current.version !== expectedVersion) {
        throw new AppError('VERSION_CONFLICT', { details: { current_version: current.version } });
      }
      await tx.table.updateMany({
        where: { id: tableId, venueId: principal.venueId, deletedAt: null },
        data: { orderingEnabled: input.orderingEnabled, version: { increment: 1 } },
      });
      const after = await tx.table.findFirst({
        where: { id: tableId, venueId: principal.venueId },
        select: TABLE_SELECT,
      });
      if (after === null) throw new AppError('NOT_FOUND');
      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: 'table.ordering_changed',
        entityType: 'table',
        entityId: tableId,
        before: { orderingEnabled: current.orderingEnabled },
        after: { orderingEnabled: after.orderingEnabled },
        meta,
      });
      await this.announce(tx, principal, tableId, after.version);
      return { ...after, hasActiveQrCode };
    });
  }

  /**
   * A-213 B15: staff let the guests now at this table order without the
   * location check (a guest in the café whose phone cannot tell, or will not
   * say). Only sessions that are active now and not already cleared; a guest
   * who scans later is asked as usual. Audited with the number of sessions,
   * never anything about where anyone is. A venue that does not check:
   * CONFLICT, nothing written.
   */
  async locationPass(
    principal: VenueActor,
    tableId: string,
    meta: RequestMeta,
  ): Promise<{ readonly sessions: number }> {
    const now = this.clock.now();
    return this.db.run(this.context(principal), async (tx) => {
      await assertActorStillPermitted(tx, principal, 'table.ordering');
      // The same lock as a guest's order: the pass and an order cannot cross.
      await this.lockTable(tx, principal, tableId);
      const table = await tx.table.findFirst({
        where: { id: tableId, venueId: principal.venueId, deletedAt: null },
        select: { id: true, venue: { select: { locationCheck: true } } },
      });
      if (table === null) throw new AppError('NOT_FOUND');
      if (!table.venue.locationCheck) {
        throw new AppError('CONFLICT', { details: { reason: 'location_not_checked' } });
      }
      const passed = await tx.guestSession.updateMany({
        where: {
          venueId: principal.venueId,
          tableId,
          status: 'ACTIVE',
          expiresAt: { gt: now },
          OR: [
            { locationOutcome: null },
            { locationOutcome: { in: ['OUTSIDE', 'REFUSED', 'UNAVAILABLE'] } },
          ],
        },
        data: { locationOutcome: 'STAFF_ALLOWED', locationCheckedAt: now },
      });
      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: 'table.location_pass',
        entityType: 'table',
        entityId: tableId,
        after: { sessions: passed.count },
        meta,
      });
      return { sessions: passed.count };
    });
  }

  /**
   * `table.changed` to the venue's staff (never to guests): every board reads
   * the table again (A-212 B). Last in the transaction: the venue's event
   * counter is its most contended row.
   */
  private async announce(
    tx: TransactionClient,
    principal: VenueActor,
    tableId: string,
    version: number,
  ): Promise<void> {
    await appendOutboxEvent(tx, {
      venueId: principal.venueId,
      type: 'table.changed',
      aggregateType: 'table',
      aggregateId: tableId,
      payload: { version },
      createdAt: this.clock.now(),
    });
  }

  /**
   * Soft delete. The row stays (orders refer to it); its number becomes free;
   * every code of the table stops working, and with them the guest sessions.
   * Refused while the table still has an order that is not finished, and when
   * the table changed since the editor read it (`expectedVersion`, If-Match).
   */
  async remove(
    principal: VenueActor,
    tableId: string,
    expectedVersion: number,
    meta: RequestMeta,
    options: {
      /**
       * Deleted on the floor plan editor: the editor takes it out of its own
       * draft (and staff never see a deleted table). Elsewhere the plans are
       * changed here too (A-212 B).
       */
      readonly fromFloorPlanEditor?: boolean;
    } = {},
  ): Promise<void> {
    const now = this.clock.now();
    const imageKeys = await this.db.run(this.context(principal), async (tx) => {
      await assertActorStillPermitted(tx, principal, 'table.write');
      await this.lockTable(tx, principal, tableId);
      const before = await tx.table.findFirst({
        where: { id: tableId, venueId: principal.venueId, deletedAt: null },
        select: { number: true, name: true, version: true },
      });
      if (before === null) throw new AppError('NOT_FOUND');
      if (before.version !== expectedVersion) {
        throw new AppError('VERSION_CONFLICT', { details: { current_version: before.version } });
      }
      const open = await tx.order.count({
        where: {
          venueId: principal.venueId,
          tableId,
          ...stillInPlay(),
        },
      });
      if (open > 0) {
        throw new AppError('CONFLICT', { details: { reason: 'table_has_open_orders' } });
      }

      const retired = await this.retireCodes(
        tx,
        principal,
        tableId,
        { as: 'REVOKED', graceUntil: null, endGrace: true },
        now,
      );
      await tx.table.updateMany({
        where: { id: tableId, venueId: principal.venueId, deletedAt: null },
        data: { deletedAt: now, version: { increment: 1 } },
      });

      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: 'table.deleted',
        entityType: 'table',
        entityId: tableId,
        before: { number: before.number, name: before.name },
        meta,
      });
      for (const code of retired.ended) {
        await this.audit.record(tx, {
          venueId: principal.venueId,
          actorType: actorTypeOf(principal),
          actorUserId: principal.userId,
          action: 'qr.revoked',
          entityType: 'qr_code',
          entityId: code.id,
          before: { table_id: tableId, token_prefix: code.tokenPrefix, status: code.status },
          after: { reason: 'table_deleted' },
          meta,
        });
      }
      if (options.fromFloorPlanEditor !== true) {
        await this.floorPlans.remove(tx, principal, tableId, meta);
      }
      return retired.imageKeys;
    });
    this.realtime.endTableGuests(tableId);
    await this.discardImages(imageKeys, meta.requestId);
  }

  // ---------------------------------------------------------------------------
  // QR codes
  // ---------------------------------------------------------------------------

  async qrCodes(principal: VenueActor, tableId: string): Promise<TableQrView> {
    const now = this.clock.now();
    const codes = await this.db.run(this.context(principal), async (tx) => {
      const table = await tx.table.findFirst({
        where: { id: tableId, venueId: principal.venueId, deletedAt: null },
        select: { id: true },
      });
      if (table === null) throw new AppError('NOT_FOUND');
      return tx.qrCode.findMany({
        where: {
          venueId: principal.venueId,
          tableId,
          OR: [{ status: 'ACTIVE' }, { status: 'ROTATED', graceUntil: { gt: now } }],
        },
        select: QR_SELECT,
        orderBy: { id: 'desc' },
      });
    });
    const active = codes.find((code) => code.status === 'ACTIVE');
    return {
      active: active === undefined ? null : toQrView(active),
      inGrace: codes.filter((code) => code.status === 'ROTATED').map(toQrView),
    };
  }

  /**
   * Replaces the table's code with a new one. The old code stops working at
   * once, or after `graceMinutes` (at most 24 h) if a grace period is asked
   * for. With no grace period, older codes that were still inside an earlier
   * grace period are ended too: "rotate now" leaves exactly one working code.
   *
   * Also the way to give a code to a table that has none (after a revocation).
   */
  async rotate(
    principal: VenueActor,
    tableId: string,
    graceMinutes: number,
    expectedActiveId: string | null,
    meta: RequestMeta,
  ): Promise<NewQrCodeView> {
    const code = await this.prepareCode(principal.venueId);
    const now = this.clock.now();
    const graceUntil = graceMinutes > 0 ? new Date(now.getTime() + graceMinutes * 60_000) : null;

    let imageKeys: (string | null)[];
    try {
      imageKeys = await this.db.run(this.context(principal), async (tx) => {
        // Serialises rotations of one table: two at once produce two codes in
        // sequence, never two ACTIVE codes.
        await assertActorStillPermitted(tx, principal, 'qr.manage');
        await this.lockTable(tx, principal, tableId);
        await this.assertActiveCode(tx, principal, tableId, expectedActiveId);
        const retired = await this.retireCodes(
          tx,
          principal,
          tableId,
          { as: 'ROTATED', graceUntil, endGrace: graceMinutes === 0 },
          now,
        );
        await this.insertCode(tx, principal.venueId, tableId, code, now);

        await this.audit.record(tx, {
          venueId: principal.venueId,
          actorType: actorTypeOf(principal),
          actorUserId: principal.userId,
          action: 'qr.rotated',
          entityType: 'qr_code',
          entityId: code.id,
          before:
            retired.active === undefined
              ? { table_id: tableId }
              : {
                  table_id: tableId,
                  qr_code_id: retired.active.id,
                  token_prefix: retired.active.tokenPrefix,
                },
          after: {
            token_prefix: code.tokenPrefix,
            grace_minutes: graceMinutes,
            older_codes_ended: retired.ended.filter((ended) => ended.status === 'ROTATED').length,
          },
          meta,
        });
        return retired.imageKeys;
      });
    } catch (error) {
      await this.discardUnlessRegistered(principal, code, meta.requestId);
      throw error;
    }
    // Guests reconnect: those still allowed (a grace period) get back in.
    this.realtime.endTableGuests(tableId);
    await this.discardImages(imageKeys, meta.requestId);
    return this.newCodeView(code, now);
  }

  /**
   * Revokes every working code of the table without issuing a new one. Guests
   * cannot scan in and existing guest sessions end. `rotate` issues a new code.
   */
  async revoke(
    principal: VenueActor,
    tableId: string,
    expectedActiveId: string | null,
    meta: RequestMeta,
  ): Promise<void> {
    const now = this.clock.now();
    const imageKeys = await this.db.run(this.context(principal), async (tx) => {
      await assertActorStillPermitted(tx, principal, 'qr.manage');
      await this.lockTable(tx, principal, tableId);
      await this.assertActiveCode(tx, principal, tableId, expectedActiveId);
      const retired = await this.retireCodes(
        tx,
        principal,
        tableId,
        { as: 'REVOKED', graceUntil: null, endGrace: true },
        now,
      );
      if (retired.ended.length === 0) {
        throw new AppError('CONFLICT', { details: { reason: 'no_working_qr_code' } });
      }
      for (const code of retired.ended) {
        await this.audit.record(tx, {
          venueId: principal.venueId,
          actorType: actorTypeOf(principal),
          actorUserId: principal.userId,
          action: 'qr.revoked',
          entityType: 'qr_code',
          entityId: code.id,
          before: { table_id: tableId, token_prefix: code.tokenPrefix, status: code.status },
          meta,
        });
      }
      return retired.imageKeys;
    });
    this.realtime.endTableGuests(tableId);
    await this.discardImages(imageKeys, meta.requestId);
  }

  /** The image of the table's ACTIVE code, with a file name for printing. */
  async qrImage(
    principal: VenueActor,
    tableId: string,
  ): Promise<StoredObject & { readonly filename: string }> {
    const found = await this.db.run(this.context(principal), (tx) =>
      tx.qrCode.findFirst({
        where: {
          venueId: principal.venueId,
          tableId,
          status: 'ACTIVE',
          table: { deletedAt: null },
        },
        select: { imageStorageKey: true, table: { select: { number: true } } },
      }),
    );
    const imageKey = found?.imageStorageKey ?? null;
    if (found === null || imageKey === null) throw new AppError('NOT_FOUND');
    const object = await this.storage.get(imageKey);
    if (object === undefined) {
      // The row says there is an image and storage does not have it.
      throw new AppError('NOT_FOUND', { details: { reason: 'qr_image_missing' } });
    }
    // ASCII only (the name goes into a response header), keeping Croatian
    // letters readable: "Šank 1" becomes "Sank-1".
    const label = found.table.number
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'D')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return { ...object, filename: `qr-${label === '' ? 'table' : label}.png` };
  }
}
