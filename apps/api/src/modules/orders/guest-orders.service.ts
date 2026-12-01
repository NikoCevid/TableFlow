import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import type { Prisma, TransactionClient } from '@tableflow/database';
import {
  type CatalogProduct,
  type PricedLine,
  businessDate,
  isQrCodeUsable,
  priceOrder,
  routeOrder,
  uuidv7,
} from '@tableflow/shared';
import type { AcceptanceMode, I18nText, QrStatus, Station, VenueStatus } from '@tableflow/types';
import type { CreateOrderInput } from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { GuestPrincipal, RequestMeta } from '../../common/http/request-context.ts';
import { CLOCK, ENV } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import { claimIdempotencyKey, rememberResponse } from '../../infra/idempotency/idempotency.ts';
import { appendOutboxEvent } from '../../infra/outbox/outbox.ts';
import { GUEST_ORDER_SELECT, type GuestOrderView, toGuestOrderView } from './order-views.ts';

/**
 * Placing an order waits for at most this long for any one lock (another
 * order at the same table, a menu change), and takes at most this long in
 * all. Beyond that the guest is told to try again (409, Retry-After), which
 * is safe: the same Idempotency-Key cannot create a second order.
 */
const ORDER_TRANSACTION = { timeoutMs: 15_000, lockTimeoutMs: 5_000 } as const;

/**
 * The request as it is hashed for idempotency: modifier choices are a set, not
 * a sequence. A line's note is part of it (A-201 part 2): the same key with
 * another note is a different request.
 */
function normalisedRequest(input: CreateOrderInput): CreateOrderInput {
  return {
    ...input,
    items: input.items.map((item) => ({ ...item, modifierIds: [...item.modifierIds].sort() })),
  };
}

/** How many of its own orders a guest sees in the list (newest first). */
export const GUEST_ORDER_LIST_LIMIT = 50;

export interface PlacedOrder {
  readonly status: number;
  /** The response body: the new order, or the stored answer of an earlier identical request. */
  readonly body: GuestOrderView | Prisma.JsonValue;
  /** True when this request repeated an earlier one and nothing new was created. */
  readonly replayed: boolean;
}

interface VenueRow {
  status: VenueStatus;
  currency: string;
  timezone: string;
  business_day_cutoff_minutes: number;
  acceptance_mode: AcceptanceMode;
  ordering_enabled: boolean;
}

interface TableRow {
  active: boolean;
  ordering_enabled: boolean;
  deleted_at: Date | null;
}

interface SessionRow {
  status: string;
  expires_at: Date;
  qr_status: QrStatus;
  qr_grace_until: Date | null;
}

/**
 * Orders placed by guests.
 *
 * A guest sends only what they want. Everything else (which venue, which
 * table, which session, every price, the order number, the business day) is
 * decided here, from the guest session and the database, in ONE transaction:
 *
 *   lock the venue (shared: menu edits wait, other guests do not) and the
 *   table -> idempotency key -> the table and session are still usable ->
 *   open-order caps -> current catalogue -> price on the server -> the total
 *   the guest agreed to -> business day and number -> order, lines,
 *   modifiers, history, audit, outbox event -> stored response -> commit.
 */
@Injectable()
export class GuestOrdersService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async place(
    guest: GuestPrincipal,
    input: CreateOrderInput,
    idempotencyKey: string,
    meta: RequestMeta,
  ): Promise<PlacedOrder> {
    const now = this.clock.now();
    return this.db.run(
      { venueId: guest.venueId },
      async (tx) => {
        // LOCK ORDER: the venue row, then the table row. Shared on the venue:
        // a menu change (exclusive) waits for this order and the other way
        // round, so the prices read below are one consistent state of the menu.
        const venues = await tx.$queryRaw<VenueRow[]>`
        SELECT status, currency, timezone, business_day_cutoff_minutes, acceptance_mode,
               ordering_enabled
          FROM venues WHERE id = ${guest.venueId}::uuid FOR SHARE`;
        // Serialises orders of one table (the caps below are exact), and orders
        // with code rotation and session eviction (same lock).
        const tables = await tx.$queryRaw<TableRow[]>`
        SELECT active, ordering_enabled, deleted_at FROM tables
         WHERE id = ${guest.tableId}::uuid AND venue_id = ${guest.venueId}::uuid
           FOR NO KEY UPDATE`;

        // A repeated request gets its original answer, whatever has happened since.
        const claim = await claimIdempotencyKey(tx, {
          scope: `guest_order:${guest.guestSessionId}`,
          key: idempotencyKey,
          venueId: guest.venueId,
          // The same basket is the same request, in whatever order the modifiers were picked.
          request: normalisedRequest(input),
          hashSecret: this.env.idempotencyHashSecret,
          now,
        });
        if (claim.kind === 'replay') {
          return { status: claim.status, body: claim.body, replayed: true };
        }

        const venue = venues[0];
        const table = tables[0];
        if (
          venue?.status !== 'ACTIVE' ||
          table === undefined ||
          !table.active ||
          table.deleted_at !== null
        ) {
          throw new AppError('SESSION_EXPIRED');
        }
        await this.assertSessionUsable(tx, guest, now);
        // The whole venue (operational fallback) or this table may be paused.
        if (!venue.ordering_enabled || !table.ordering_enabled) {
          throw new AppError('ORDERING_PAUSED');
        }
        await this.assertOpenOrderCaps(tx, guest);

        const catalogue = await this.loadCatalogue(
          tx,
          guest.venueId,
          input.items.map((item) => item.productId),
        );
        const priced = priceOrder(catalogue, input.items);
        if (!priced.ok) {
          if (priced.problem === 'unavailable') {
            throw new AppError('PRODUCT_UNAVAILABLE', {
              details: { unavailable: priced.unavailable },
            });
          }
          if (priced.problem === 'invalid_selection') {
            throw new AppError('VALIDATION_FAILED', {
              details: {
                reason: 'invalid_selection',
                issues: priced.invalid.map((problem) => ({
                  path: `items.${String(problem.line)}.modifierIds`,
                  message: problem.reason,
                  groupId: problem.groupId,
                })),
              },
            });
          }
          throw new AppError('VALIDATION_FAILED', { details: { reason: 'order_too_large' } });
        }
        if (priced.totalGross !== input.expectedTotal) {
          throw new AppError('PRICE_CHANGED', {
            details: {
              expectedTotal: input.expectedTotal,
              totalGross: priced.totalGross,
              currency: venue.currency,
              items: priced.lines.map((line, index) => ({
                line: index,
                productId: line.productId,
                unitPriceGross: line.unitPriceGross,
                modifiersTotalGross: line.modifiersTotalGross,
                lineTotalGross: line.lineTotalGross,
              })),
            },
          });
        }

        const orderId = uuidv7();
        const day = businessDate(now, venue.timezone, venue.business_day_cutoff_minutes);
        const numbers = await tx.$queryRaw<{ number: number }[]>`
        SELECT next_order_number(${guest.venueId}::uuid, ${day}::date) AS number`;
        const number = numbers[0]?.number;
        if (number === undefined) throw new Error('next_order_number returned no row');

        // A-205 phase 2: the order keeps the venue's flow of this moment, and
        // each line the station it is prepared at (2c). The venue row is held
        // (FOR SHARE, above), so turning a feature off (which locks it
        // exclusively) cannot slip in between; a menu change waits too.
        const route = await this.route(tx, guest.venueId, priced.lines);
        await this.insertOrder(tx, guest, {
          orderId,
          number,
          kitchenFlow: route.kitchenFlow,
          stations: route.stations,
          businessDate: day,
          currency: venue.currency,
          totalGross: priced.totalGross,
          guestNote: input.guestNote ?? null,
          lines: priced.lines,
          // priceOrder() keeps the lines in the order they were asked for.
          lineNotes: input.items.map((item) => item.note ?? null),
          now,
        });
        await this.audit.record(tx, {
          venueId: guest.venueId,
          actorType: 'GUEST',
          actorGuestSessionId: guest.guestSessionId,
          action: 'order.created',
          entityType: 'order',
          entityId: orderId,
          after: {
            number,
            business_date: day,
            table_id: guest.tableId,
            total_gross: priced.totalGross,
            lines: priced.lines.length,
            // How many notes, never their text (A-201 part 4).
            notes:
              (input.guestNote === undefined ? 0 : 1) +
              input.items.filter((item) => item.note !== undefined).length,
          },
          meta,
        });

        // AUTO acceptance: the venue accepts every order at once, in the same
        // transaction. Staff still have to SEE it (acknowledged_at stays empty).
        const auto = venue.acceptance_mode === 'AUTO';
        if (auto) {
          const confirmed = await tx.order.updateMany({
            where: { id: orderId, venueId: guest.venueId, version: 0, status: 'PENDING' },
            data: { status: 'CONFIRMED', version: 1 },
          });
          if (confirmed.count !== 1)
            throw new Error('An order just created could not be confirmed');
          await tx.orderStatusHistory.createMany({
            data: [
              {
                id: uuidv7(),
                venueId: guest.venueId,
                orderId,
                fromStatus: 'PENDING',
                toStatus: 'CONFIRMED',
                actorType: 'SYSTEM',
                reason: null,
                createdAt: now,
              },
            ],
          });
        }

        const row = await tx.order.findFirst({
          where: { id: orderId, venueId: guest.venueId },
          select: GUEST_ORDER_SELECT,
        });
        if (row === null) throw new Error('The order that was just created is not visible');
        const view = toGuestOrderView(row);
        await rememberResponse(tx, claim.id, {
          status: 201,
          body: JSON.parse(JSON.stringify(view)) as Prisma.InputJsonValue,
          resourceId: orderId,
        });

        // Last: the venue's event counter is the most contended row of all
        // (every order and every status change of the venue takes it); it is
        // held for as short a time as possible before the commit.
        await appendOutboxEvent(tx, {
          venueId: guest.venueId,
          type: 'order.created',
          aggregateType: 'order',
          aggregateId: orderId,
          payload: { version: 0, status: 'PENDING', guestSessionId: guest.guestSessionId },
          createdAt: now,
        });
        if (auto) {
          await appendOutboxEvent(tx, {
            venueId: guest.venueId,
            type: 'order.confirmed',
            aggregateType: 'order',
            aggregateId: orderId,
            payload: { version: 1, status: 'CONFIRMED', guestSessionId: guest.guestSessionId },
            createdAt: now,
          });
        }
        return { status: 201, body: view, replayed: false };
      },
      ORDER_TRANSACTION,
    );
  }

  /**
   * The session, its QR code and its expiry, read again under the table lock:
   * a rotation or an eviction that committed after the request was
   * authenticated is honoured.
   */
  private async assertSessionUsable(
    tx: TransactionClient,
    guest: GuestPrincipal,
    now: Date,
  ): Promise<void> {
    const rows = await tx.$queryRaw<SessionRow[]>`
      SELECT s.status, s.expires_at, q.status AS qr_status, q.grace_until AS qr_grace_until
        FROM guest_sessions s
        JOIN qr_codes q ON q.id = s.qr_code_id AND q.venue_id = s.venue_id
       WHERE s.id = ${guest.guestSessionId}::uuid AND s.venue_id = ${guest.venueId}::uuid
         AND s.table_id = ${guest.tableId}::uuid`;
    const session = rows[0];
    if (
      session?.status !== 'ACTIVE' ||
      now >= session.expires_at ||
      !isQrCodeUsable(session.qr_status, session.qr_grace_until, now)
    ) {
      throw new AppError('SESSION_EXPIRED');
    }
  }

  /**
   * Spam protection: a guest (and a table) may have only so many orders that
   * the venue has not accepted or not seen yet. Exact under concurrency: the
   * table lock is held.
   */
  private async assertOpenOrderCaps(tx: TransactionClient, guest: GuestPrincipal): Promise<void> {
    // Open: not finished, and either not accepted yet or not seen yet.
    const open = {
      venueId: guest.venueId,
      status: { notIn: ['DELIVERED', 'CANCELLED'] },
      OR: [{ status: 'PENDING' }, { acknowledgedAt: null }],
    } satisfies Prisma.OrderWhereInput;
    const bySession = await tx.order.count({
      where: { ...open, guestSessionId: guest.guestSessionId },
    });
    if (bySession >= this.env.guestOpenOrdersPerSessionMax) {
      throw new AppError('CONFLICT', {
        details: {
          reason: 'too_many_open_orders',
          scope: 'session',
          limit: this.env.guestOpenOrdersPerSessionMax,
        },
      });
    }
    const byTable = await tx.order.count({ where: { ...open, tableId: guest.tableId } });
    if (byTable >= this.env.guestOpenOrdersPerTableMax) {
      throw new AppError('CONFLICT', {
        details: {
          reason: 'too_many_open_orders',
          scope: 'table',
          limit: this.env.guestOpenOrdersPerTableMax,
        },
      });
    }
  }

  /** The order's flow and each line's station (routeOrder). A café reads no station. */
  private async route(
    tx: TransactionClient,
    venueId: string,
    lines: readonly PricedLine[],
  ): Promise<ReturnType<typeof routeOrder>> {
    const features = new Set(
      (
        await tx.venueFeature.findMany({
          where: { venueId, feature: { in: ['kitchen_flow', 'stations'] } },
          select: { feature: true },
        })
      ).map((row) => row.feature),
    );
    const on = { kitchenFlow: features.has('kitchen_flow'), stations: features.has('stations') };
    if (!on.kitchenFlow || !on.stations) {
      return routeOrder(
        on,
        lines.map(() => ({ productStation: null, categoryStation: 'BAR' })),
      );
    }
    const products = await tx.product.findMany({
      where: { venueId, id: { in: [...new Set(lines.map((line) => line.productId))] } },
      select: { id: true, station: true, category: { select: { station: true } } },
    });
    const byId = new Map(products.map((product) => [product.id, product]));
    return routeOrder(
      on,
      lines.map((line) => {
        const product = byId.get(line.productId);
        if (product === undefined) throw new Error('A priced product is not visible');
        return { productStation: product.station, categoryStation: product.category.station };
      }),
    );
  }

  /** The requested products as they are now, with what decides whether they can be ordered. */
  private async loadCatalogue(
    tx: TransactionClient,
    venueId: string,
    productIds: readonly string[],
  ): Promise<Map<string, CatalogProduct>> {
    const rows = await tx.product.findMany({
      where: { venueId, id: { in: [...new Set(productIds)] }, deletedAt: null },
      select: {
        id: true,
        nameI18n: true,
        priceGross: true,
        active: true,
        available: true,
        category: { select: { active: true, deletedAt: true } },
        modifierGroups: {
          where: { deletedAt: null, modifierGroup: { deletedAt: null } },
          orderBy: [{ sortOrder: 'asc' }, { modifierGroupId: 'asc' }],
          select: {
            modifierGroup: {
              select: {
                id: true,
                nameI18n: true,
                minSelect: true,
                maxSelect: true,
                active: true,
                modifiers: {
                  where: { deletedAt: null },
                  orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
                  select: {
                    id: true,
                    nameI18n: true,
                    priceDeltaGross: true,
                    active: true,
                    available: true,
                  },
                },
              },
            },
          },
        },
      },
    });
    return new Map(
      rows.map((row) => [
        row.id,
        {
          id: row.id,
          name: row.nameI18n as I18nText,
          priceGross: row.priceGross,
          active: row.active,
          available: row.available,
          categoryVisible: row.category.active && row.category.deletedAt === null,
          groups: row.modifierGroups.map(({ modifierGroup }) => ({
            id: modifierGroup.id,
            name: modifierGroup.nameI18n as I18nText,
            minSelect: modifierGroup.minSelect,
            maxSelect: modifierGroup.maxSelect,
            active: modifierGroup.active,
            modifiers: modifierGroup.modifiers.map((modifier) => ({
              id: modifier.id,
              name: modifier.nameI18n as I18nText,
              priceDeltaGross: modifier.priceDeltaGross,
              active: modifier.active,
              available: modifier.available,
            })),
          })),
        },
      ]),
    );
  }

  private async insertOrder(
    tx: TransactionClient,
    guest: GuestPrincipal,
    order: {
      readonly orderId: string;
      readonly number: number;
      readonly kitchenFlow: boolean;
      /** Where each line is prepared, by position (routeOrder). */
      readonly stations: readonly Station[];
      readonly businessDate: string;
      readonly currency: string;
      readonly totalGross: number;
      readonly guestNote: string | null;
      readonly lines: readonly PricedLine[];
      /** The guest's note per line, by position; null for none. */
      readonly lineNotes: readonly (string | null)[];
      readonly now: Date;
    },
  ): Promise<void> {
    const venueId = guest.venueId;
    await tx.order.createMany({
      data: [
        {
          id: order.orderId,
          venueId,
          tableId: guest.tableId,
          guestSessionId: guest.guestSessionId,
          businessDate: new Date(`${order.businessDate}T00:00:00Z`),
          number: order.number,
          currency: order.currency,
          totalGross: order.totalGross,
          guestNote: order.guestNote,
          kitchenFlow: order.kitchenFlow,
          createdAt: order.now,
        },
      ],
    });
    const items = order.lines.map((line, position) => ({ id: uuidv7(), line, position }));
    await tx.orderItem.createMany({
      data: items.map(({ id, line, position }) => ({
        id,
        venueId,
        orderId: order.orderId,
        productId: line.productId,
        productNameSnapshot: line.productName,
        unitPriceGross: line.unitPriceGross,
        quantity: line.quantity,
        modifiersTotalGross: line.modifiersTotalGross,
        lineTotalGross: line.lineTotalGross,
        position,
        station: order.stations[position] ?? 'BAR',
        createdAt: order.now,
      })),
    });
    const modifiers = items.flatMap(({ id, line }) =>
      line.modifiers.map((modifier) => ({
        id: uuidv7(),
        venueId,
        orderItemId: id,
        modifierId: modifier.modifierId,
        nameSnapshot: modifier.name,
        groupNameSnapshot: modifier.groupName,
        priceDeltaGross: modifier.priceDeltaGross,
        createdAt: order.now,
      })),
    );
    if (modifiers.length > 0) await tx.orderItemModifier.createMany({ data: modifiers });
    // Not in order_items (append-only): a note can be removed later (A-201 part 4).
    const notes = items.flatMap(({ id, position }) => {
      const note = order.lineNotes[position] ?? null;
      return note === null
        ? []
        : [{ id: uuidv7(), venueId, orderItemId: id, note, createdAt: order.now }];
    });
    if (notes.length > 0) await tx.orderItemNote.createMany({ data: notes });
    await tx.orderStatusHistory.createMany({
      data: [
        {
          id: uuidv7(),
          venueId,
          orderId: order.orderId,
          fromStatus: null,
          toStatus: 'PENDING',
          actorType: 'GUEST',
          actorGuestSessionId: guest.guestSessionId,
          createdAt: order.now,
        },
      ],
    });
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  /** The orders of THIS guest session, newest first. Never another guest's. */
  async list(guest: GuestPrincipal): Promise<GuestOrderView[]> {
    const rows = await this.db.run({ venueId: guest.venueId }, (tx) =>
      tx.order.findMany({
        where: { venueId: guest.venueId, guestSessionId: guest.guestSessionId },
        select: GUEST_ORDER_SELECT,
        orderBy: { id: 'desc' },
        take: GUEST_ORDER_LIST_LIMIT,
      }),
    );
    return rows.map(toGuestOrderView);
  }

  /** One order of this guest session; any other id (another guest's, another venue's) does not exist. */
  async get(guest: GuestPrincipal, orderId: string): Promise<GuestOrderView> {
    const row = await this.db.run({ venueId: guest.venueId }, (tx) =>
      tx.order.findFirst({
        where: { id: orderId, venueId: guest.venueId, guestSessionId: guest.guestSessionId },
        select: GUEST_ORDER_SELECT,
      }),
    );
    if (row === null) throw new AppError('NOT_FOUND');
    return toGuestOrderView(row);
  }
}
