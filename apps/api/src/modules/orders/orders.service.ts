import { Inject, Injectable } from '@nestjs/common';
import type { Prisma, TransactionClient } from '@tableflow/database';
import type { Env } from '@tableflow/config';
import {
  allowedTransitions,
  canRolesTransition,
  canTransition,
  flowTransitionsForRoles,
  isAcceptedStatus,
  isFlowTransition,
  requiresReasonText,
  uuidv7,
} from '@tableflow/shared';
import { ORDER_STATUSES, ORDER_STATUS_EVENT, type OrderStatus } from '@tableflow/types';
import type { ListOrdersQuery, TransitionOrderInput } from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta, StaffPrincipal } from '../../common/http/request-context.ts';
import { assertStillPermitted } from '../../common/security/staff-access.ts';
import { CLOCK, ENV } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { orderSubject, tableSubject } from '../../infra/audit/subjects.ts';
import { Db } from '../../infra/db/db.service.ts';
import { claimIdempotencyKey, rememberResponse } from '../../infra/idempotency/idempotency.ts';
import { appendOutboxEvent } from '../../infra/outbox/outbox.ts';
import {
  HISTORY_SELECT,
  ORDER_SELECT,
  type StaffOrderView,
  toStaffOrderView,
} from './order-views.ts';

export interface OrderPage {
  readonly items: readonly StaffOrderView[];
  readonly nextCursor: string | null;
}

/** The answer to a removal of notes: the order as it is now, and how many notes went. */
export interface OrderNotesRedaction {
  /** 0 when there were none, or they were removed before. */
  readonly redacted: number;
  readonly order: StaffOrderView;
}

/** The answer to a change: the order as it is now, and whether this request changed it. */
export interface OrderChange {
  readonly order: StaffOrderView;
  /** False when the order was already in the requested state (a repeated click). */
  readonly changed: boolean;
}

const TERMINAL: readonly OrderStatus[] = ['DELIVERED', 'CANCELLED'];

/** Staff changes wait at most this long for a lock, and take at most this long in all. */
const ORDER_TRANSACTION = { timeoutMs: 10_000, lockTimeoutMs: 5_000 } as const;

interface CasRow {
  version: number;
}

/** "Dovršeno": the steps from an accepted status to DELIVERED (A-212 C). */
const DELIVERY_STEPS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  PENDING: [],
  CONFIRMED: ['DELIVERED'],
  IN_PREPARATION: ['READY', 'DELIVERED'],
  READY: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

/** Above every UUID: the first page of the board's list has no cursor. */
const FIRST_PAGE_CURSOR = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

/**
 * Orders as staff work with them: the list, one order, its status changes and
 * its acknowledgement.
 *
 * A status change is a COMPARE-AND-SWAP: the order moves from the status and
 * version the staff member saw (`If-Match`) to the target, or nothing
 * happens. Of several people pressing "confirm" at once exactly one changes
 * the order; the others are told it is already done. Every change writes the
 * status history, the outbox event and (for cancellations) the audit trail in
 * the same transaction. The database checks the same state machine again.
 */
@Injectable()
export class OrdersService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private context(principal: StaffPrincipal) {
    return { venueId: principal.venueId, userId: principal.userId };
  }

  /**
   * A-213 B15: staff let the guests now at this table order without the
   * location check (a guest in the café whose phone cannot tell, or will not
   * say). Only sessions that are active now and not already cleared; a guest
   * who scans later is asked as usual. Audited with the number of sessions,
   * never anything about where anyone is. A venue that does not check:
   * CONFLICT, nothing written. Here, not in the tables module: the platform
   * reaches that one, and never guest sessions.
   */
  async locationPass(
    principal: StaffPrincipal,
    tableId: string,
    meta: RequestMeta,
  ): Promise<{ readonly sessions: number }> {
    const now = this.clock.now();
    return this.db.run(this.context(principal), async (tx) => {
      await assertStillPermitted(tx, principal, 'table.ordering');
      // The lock a guest's order takes: the pass and an order cannot cross.
      const tables = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM tables
         WHERE id = ${tableId}::uuid AND venue_id = ${principal.venueId}::uuid
           AND deleted_at IS NULL
           FOR NO KEY UPDATE`;
      if (tables.length === 0) throw new AppError('NOT_FOUND');
      const venue = await tx.venue.findUnique({
        where: { id: principal.venueId },
        select: { locationCheck: true },
      });
      if (venue?.locationCheck !== true) {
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
        actorType: 'STAFF',
        actorUserId: principal.userId,
        action: 'table.location_pass',
        entityType: 'table',
        entityId: tableId,
        after: {
          sessions: passed.count,
          subject: await tableSubject(tx, principal.venueId, tableId),
        },
        meta,
      });
      return { sessions: passed.count };
    });
  }

  async list(principal: StaffPrincipal, query: ListOrdersQuery): Promise<OrderPage> {
    if (query.board === true) return this.board(principal, query);
    const statusFilter: Prisma.OrderWhereInput[] = [];
    if (query.status !== undefined) statusFilter.push({ status: { in: query.status } });
    if (query.active === true) statusFilter.push({ status: { notIn: [...TERMINAL] } });
    if (query.active === false) statusFilter.push({ status: { in: [...TERMINAL] } });
    const rows = await this.db.run(this.context(principal), (tx) =>
      tx.order.findMany({
        where: {
          venueId: principal.venueId,
          AND: statusFilter,
          ...(query.businessDate === undefined
            ? {}
            : { businessDate: new Date(`${query.businessDate}T00:00:00Z`) }),
          ...(query.tableId === undefined ? {} : { tableId: query.tableId }),
          ...(query.cursor === undefined ? {} : { id: { lt: query.cursor } }),
        },
        select: ORDER_SELECT,
        // UUIDv7: newest first.
        orderBy: { id: 'desc' },
        take: query.limit + 1,
      }),
    );
    const items = rows.slice(0, query.limit);
    return {
      items: items.map((row) => toStaffOrderView(row, principal.roles)),
      nextCursor: rows.length > query.limit ? (items.at(-1)?.id ?? null) : null,
    };
  }

  /**
   * The waiters' board: orders nobody has dealt with, however old and however
   * many accepted ones there are, and every accepted order not yet delivered
   * ("Dovršeno") or cancelled (A-212 C).
   *
   * One indexed branch per reason. As a single OR the planner walks the venue's
   * orders by id and filters them: 3.5 s at 1.4 million orders (A-182).
   */
  private async board(principal: StaffPrincipal, query: ListOrdersQuery): Promise<OrderPage> {
    const { status, active, businessDate, tableId } = query;
    if (
      status !== undefined ||
      active !== undefined ||
      businessDate !== undefined ||
      tableId !== undefined
    ) {
      throw new AppError('VALIDATION_FAILED', {
        details: { issues: [{ path: 'board', message: 'only_with_limit_and_cursor' }] },
      });
    }
    const venueId = principal.venueId;
    const cursor = query.cursor ?? FIRST_PAGE_CURSOR;
    const take = query.limit + 1;
    const rows = await this.db.run(this.context(principal), async (tx) => {
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM (
          (SELECT id FROM orders
            WHERE venue_id = ${venueId}::uuid AND id < ${cursor}::uuid
              AND (status = 'PENDING' OR acknowledged_at IS NULL)
              AND status NOT IN ('DELIVERED', 'CANCELLED')
            ORDER BY id DESC LIMIT ${take})
          UNION
          (SELECT id FROM orders
            WHERE venue_id = ${venueId}::uuid AND id < ${cursor}::uuid
              AND status IN ('CONFIRMED', 'IN_PREPARATION', 'READY')
            ORDER BY id DESC LIMIT ${take})
        ) AS board
        ORDER BY id DESC LIMIT ${take}`;
      return tx.order.findMany({
        where: { venueId, id: { in: ids.map((row) => row.id) } },
        select: ORDER_SELECT,
        orderBy: { id: 'desc' },
      });
    });
    const items = rows.slice(0, query.limit);
    return {
      items: items.map((row) => toStaffOrderView(row, principal.roles)),
      nextCursor: rows.length > query.limit ? (items.at(-1)?.id ?? null) : null,
    };
  }

  async get(principal: StaffPrincipal, orderId: string): Promise<StaffOrderView> {
    return this.db.run(this.context(principal), (tx) => this.view(tx, principal, orderId, true));
  }

  private async view(
    tx: TransactionClient,
    principal: StaffPrincipal,
    orderId: string,
    withHistory: boolean,
  ): Promise<StaffOrderView> {
    const where = { id: orderId, venueId: principal.venueId };
    if (withHistory) {
      const row = await tx.order.findFirst({
        where,
        select: { ...ORDER_SELECT, statusHistory: HISTORY_SELECT },
      });
      if (row === null) throw new AppError('NOT_FOUND');
      return toStaffOrderView(row, principal.roles, row.statusHistory);
    }
    const row = await tx.order.findFirst({ where, select: ORDER_SELECT });
    if (row === null) throw new AppError('NOT_FOUND');
    return toStaffOrderView(row, principal.roles);
  }

  /**
   * Moves an order to `input.to`.
   *
   *  - already there: nothing happens (`changed: false`), whatever version was sent;
   *  - the version the editor saw is stale: 409 VERSION_CONFLICT;
   *  - not a transition the state machine has, or not one of the order flow
   *    (accept or cancel): 409 INVALID_TRANSITION;
   *  - not one this member's CURRENT role may make: 403 FORBIDDEN;
   *  - cancelling without a reason code: 422 (A-201 contract);
   *  - cancelling an accepted order, or using the code OTHER, without the
   *    staff's own text: 422 (A-04, A-201);
   *  - a reason or a reason code when not cancelling: 422.
   */
  async transition(
    principal: StaffPrincipal,
    orderId: string,
    input: TransitionOrderInput,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<OrderChange> {
    const now = this.clock.now();
    return this.db.run(
      this.context(principal),
      async (tx) => {
        // The roles as they are NOW: a role taken away a moment ago counts.
        const roles = await assertStillPermitted(tx, principal, 'order.transition');
        const actor = { ...principal, roles };
        const current = await tx.order.findFirst({
          where: { id: orderId, venueId: principal.venueId },
          select: { status: true, version: true, acknowledgedAt: true, guestSessionId: true },
        });
        if (current === null) throw new AppError('NOT_FOUND');
        const to = input.to;
        // A role that can never move an order there is refused even when the
        // order is already there (no "success" for a kitchen cancelling).
        if (!ORDER_STATUSES.some((from) => canRolesTransition(roles, from, to))) {
          throw new AppError('FORBIDDEN', {
            details: { reason: 'transition_not_allowed_for_role' },
          });
        }
        if (current.status === to) {
          return { order: await this.view(tx, actor, orderId, false), changed: false };
        }
        if (current.version !== expectedVersion) {
          throw new AppError('VERSION_CONFLICT', { details: { current_version: current.version } });
        }
        const from = current.status;
        if (!canTransition(from, to) || !isFlowTransition(from, to)) {
          throw new AppError('INVALID_TRANSITION', {
            details: { from, to, allowed: flowTransitionsForRoles(roles, from) },
          });
        }
        if (!canRolesTransition(roles, from, to)) {
          throw new AppError('FORBIDDEN', {
            details: { reason: 'transition_not_allowed_for_role' },
          });
        }
        const reason = input.reason ?? null;
        // A-201 CONTRACT: every cancellation says what the guest is told
        // (the database refuses one without a code too, TF018).
        const reasonCode = input.reasonCode ?? null;
        if (to !== 'CANCELLED' && (reason !== null || reasonCode !== null)) {
          throw new AppError('VALIDATION_FAILED', {
            details: {
              issues: [
                {
                  path: reason !== null ? 'reason' : 'reasonCode',
                  message: 'only_when_cancelling',
                },
              ],
            },
          });
        }
        if (to === 'CANCELLED' && reasonCode === null) {
          throw new AppError('VALIDATION_FAILED', {
            details: { issues: [{ path: 'reasonCode', message: 'required' }] },
          });
        }
        if (requiresReasonText(from, to, reasonCode) && reason === null) {
          throw new AppError('VALIDATION_FAILED', {
            details: { issues: [{ path: 'reason', message: 'required' }] },
          });
        }

        // Compare-and-swap. Any staff action on an order also means it was seen.
        const updated = await tx.$queryRaw<CasRow[]>`
        UPDATE orders
           SET status = ${to}::order_status,
               version = version + 1,
               cancel_reason = ${to === 'CANCELLED' ? reason : null},
               cancel_reason_code = ${to === 'CANCELLED' ? reasonCode : null},
               acknowledged_at = CASE WHEN acknowledged_at IS NULL THEN ${now}::timestamptz ELSE acknowledged_at END,
               acknowledged_by_user_id = CASE WHEN acknowledged_at IS NULL THEN ${principal.userId}::uuid ELSE acknowledged_by_user_id END
         WHERE id = ${orderId}::uuid AND venue_id = ${principal.venueId}::uuid
           AND version = ${expectedVersion} AND status = ${from}::order_status
        RETURNING version`;
        const version = updated[0]?.version;
        if (version === undefined) {
          // Someone else changed it between our read and our write.
          const latest = await tx.order.findFirst({
            where: { id: orderId, venueId: principal.venueId },
            select: { status: true, version: true },
          });
          if (latest?.status === to) {
            return { order: await this.view(tx, actor, orderId, false), changed: false };
          }
          throw new AppError('VERSION_CONFLICT', {
            details: { current_version: latest?.version ?? null },
          });
        }

        await tx.orderStatusHistory.createMany({
          data: [
            {
              id: uuidv7(),
              venueId: principal.venueId,
              orderId,
              fromStatus: from,
              toStatus: to,
              actorType: 'STAFF',
              actorUserId: principal.userId,
              reason,
              reasonCode,
              createdAt: now,
            },
          ],
        });
        if (to === 'CANCELLED') {
          await this.audit.record(tx, {
            venueId: principal.venueId,
            actorType: 'STAFF',
            actorUserId: principal.userId,
            action: 'order.cancelled',
            entityType: 'order',
            entityId: orderId,
            before: { status: from },
            after: {
              status: to,
              reason,
              reason_code: reasonCode,
              // A-223, 5: "narudžba #12 za Stol 2", as they were called then.
              subject: await orderSubject(tx, principal.venueId, orderId),
            },
            meta,
          });
        }
        if (to === 'CANCELLED' && reasonCode === 'NOBODY_AT_TABLE') {
          await this.endSessionNobodyAtTable(tx, principal, orderId, current.guestSessionId, meta);
        }
        const order = await this.view(tx, actor, orderId, false);
        // Last: the venue's event counter is its most contended row.
        await appendOutboxEvent(tx, {
          venueId: principal.venueId,
          type: ORDER_STATUS_EVENT[to],
          aggregateType: 'order',
          aggregateId: orderId,
          payload: { version, status: to, guestSessionId: current.guestSessionId },
          createdAt: now,
        });
        return { order, changed: true };
      },
      ORDER_TRANSACTION,
    );
  }

  /**
   * "Dovršeno" for a table (A-212 C), in one transaction:
   *
   *  - every accepted order of the table (CONFIRMED, and older ones in
   *    preparation or ready) is DELIVERED, each by its own version step with
   *    its history row and its `order.delivered` event (the guest sees
   *    "Dostavljeno"). One still in preparation goes through READY first, as
   *    the state machine has it;
   *  - an order still waiting to be accepted is not touched (the table stays
   *    new), and the session that sent it is kept: its guest still follows it;
   *  - every other active guest session of the table ends (`table_finished`,
   *    audited as SYSTEM): a guest still sitting there scans the code again;
   *  - one `table.finished` audit entry and event.
   *
   * With an Idempotency-Key: the same request again answers what the first
   * one did and changes nothing. The role is read again (the kitchen may
   * not). Nothing accepted: nothing is delivered, the sessions still end.
   *
   * A-214, 3: the board sends "Dovršeno" after 5 s to undo it, so the table
   * may have changed meanwhile. `orderIds` are the accepted orders the waiter
   * saw: an order accepted after the press is not delivered and keeps its
   * guest's session; an order sent meanwhile waits to be accepted anyway. A
   * guest session that began within `heldMs` (a guest who scanned during
   * those seconds) is kept too.
   */
  async finishTable(
    principal: StaffPrincipal,
    tableId: string,
    idempotencyKey: string,
    meta: RequestMeta,
    input: { readonly orderIds?: readonly string[]; readonly heldMs?: number } = {},
  ): Promise<{ status: number; body: unknown; replayed: boolean }> {
    const now = this.clock.now();
    const venueId = principal.venueId;
    return this.db.run(
      this.context(principal),
      async (tx) => {
        const roles = await assertStillPermitted(tx, principal, 'order.transition');
        if (!canRolesTransition(roles, 'CONFIRMED', 'DELIVERED')) {
          throw new AppError('FORBIDDEN', {
            details: { reason: 'transition_not_allowed_for_role' },
          });
        }
        const table = await tx.table.findFirst({
          where: { id: tableId, venueId, deletedAt: null },
          select: { id: true, version: true },
        });
        if (table === null) throw new AppError('NOT_FOUND');
        const claim = await claimIdempotencyKey(tx, {
          scope: `table_finish:${venueId}:${principal.userId}`,
          key: idempotencyKey,
          venueId,
          request:
            input.orderIds === undefined
              ? { tableId }
              : { tableId, orderIds: [...new Set(input.orderIds)].sort() },
          hashSecret: this.env.idempotencyHashSecret,
          now,
        });
        if (claim.kind === 'replay') {
          return { status: claim.status, body: claim.body as unknown, replayed: true };
        }

        // The table's open orders, locked: a waiter accepting or cancelling one
        // of them at the same moment waits, then sees what this did.
        const open = await tx.$queryRaw<
          { id: string; status: OrderStatus; version: number; guest_session_id: string }[]
        >`
          SELECT id, status, version, guest_session_id FROM orders
           WHERE venue_id = ${venueId}::uuid AND table_id = ${tableId}::uuid
             AND status NOT IN ('DELIVERED', 'CANCELLED')
           ORDER BY id
             FOR UPDATE`;
        const seen = input.orderIds === undefined ? null : new Set(input.orderIds);
        const accepted = open.filter(
          (order) => isAcceptedStatus(order.status) && (seen === null || seen.has(order.id)),
        );
        // Accepted after the waiter pressed "Dovršeno" (A-214, 3): left as it is.
        const unseen = open.filter(
          (order) => isAcceptedStatus(order.status) && seen !== null && !seen.has(order.id),
        );
        const waiting = open.filter((order) => !isAcceptedStatus(order.status));
        const delivered: { id: string; version: number; guestSessionId: string }[] = [];

        for (const order of accepted) {
          let from = order.status;
          let version = order.version;
          for (const to of DELIVERY_STEPS[from]) {
            const updated = await tx.$queryRaw<CasRow[]>`
              UPDATE orders
                 SET status = ${to}::order_status,
                     version = version + 1,
                     acknowledged_at = CASE WHEN acknowledged_at IS NULL THEN ${now}::timestamptz ELSE acknowledged_at END,
                     acknowledged_by_user_id = CASE WHEN acknowledged_at IS NULL THEN ${principal.userId}::uuid ELSE acknowledged_by_user_id END
               WHERE id = ${order.id}::uuid AND venue_id = ${venueId}::uuid
                 AND version = ${version} AND status = ${from}::order_status
              RETURNING version`;
            const next = updated[0]?.version;
            // Locked above: nobody can have changed it.
            if (next === undefined) throw new AppError('VERSION_CONFLICT');
            await tx.orderStatusHistory.createMany({
              data: [
                {
                  id: uuidv7(),
                  venueId,
                  orderId: order.id,
                  fromStatus: from,
                  toStatus: to,
                  actorType: 'STAFF',
                  actorUserId: principal.userId,
                  createdAt: now,
                },
              ],
            });
            from = to;
            version = next;
          }
          delivered.push({ id: order.id, version, guestSessionId: order.guest_session_id });
        }

        // The guests of the table: those still following an order that stays
        // open stay, and so do those who sat down after the press (A-214, 3).
        const keep = [...new Set([...waiting, ...unseen].map((order) => order.guest_session_id))];
        const pressedAt =
          input.heldMs === undefined ? null : new Date(now.getTime() - input.heldMs);
        const sessions = await tx.guestSession.findMany({
          where: {
            venueId,
            tableId,
            status: 'ACTIVE',
            id: { notIn: keep },
            ...(pressedAt === null ? {} : { createdAt: { lte: pressedAt } }),
          },
          select: { id: true },
        });
        if (sessions.length > 0) {
          await tx.guestSession.updateMany({
            where: { venueId, id: { in: sessions.map((session) => session.id) }, status: 'ACTIVE' },
            data: { status: 'REVOKED', endedReason: 'table_finished' },
          });
        }
        // A-223, 5: the table as it was called when it was finished.
        const subject = await tableSubject(tx, venueId, tableId);
        for (const session of sessions) {
          await this.audit.record(tx, {
            venueId,
            // Ended by the system, because of what the waiter did.
            actorType: 'SYSTEM',
            action: 'guest_session.ended',
            entityType: 'guest_session',
            entityId: session.id,
            before: { status: 'ACTIVE' },
            after: {
              status: 'REVOKED',
              reason: 'table_finished',
              table_id: tableId,
              caused_by: principal.userId,
              subject,
            },
            meta,
          });
        }
        await this.audit.record(tx, {
          venueId,
          actorType: 'STAFF',
          actorUserId: principal.userId,
          action: 'table.finished',
          entityType: 'table',
          entityId: tableId,
          after: {
            delivered: accepted.map((order) => order.id),
            still_waiting: waiting.length,
            still_accepted: unseen.length,
            sessions_ended: sessions.length,
            subject,
          },
          meta,
        });

        const rows = await tx.order.findMany({
          where: { venueId, id: { in: accepted.map((order) => order.id) } },
          select: ORDER_SELECT,
          orderBy: { id: 'asc' },
        });
        const body = {
          tableId,
          delivered: rows.map((row) => toStaffOrderView(row, roles)),
          stillWaiting: waiting.length,
          stillAccepted: unseen.length,
          sessionsEnded: sessions.length,
        };
        await rememberResponse(tx, claim.id, {
          status: 200,
          body: JSON.parse(JSON.stringify(body)) as Prisma.InputJsonValue,
          resourceId: tableId,
        });
        // Last: the venue's event counter is its most contended row.
        for (const order of delivered) {
          await appendOutboxEvent(tx, {
            venueId,
            type: ORDER_STATUS_EVENT.DELIVERED,
            aggregateType: 'order',
            aggregateId: order.id,
            payload: {
              version: order.version,
              status: 'DELIVERED',
              guestSessionId: order.guestSessionId,
            },
            createdAt: now,
          });
        }
        await appendOutboxEvent(tx, {
          venueId,
          type: 'table.finished',
          aggregateType: 'table',
          aggregateId: tableId,
          payload: { version: table.version },
          createdAt: now,
        });
        return { status: 200, body, replayed: false };
      },
      ORDER_TRANSACTION,
    );
  }

  /**
   * "Nema nikoga za stolom" (A-212 D): the session that sent the order ends,
   * in the same transaction. Its guest is told why on their next request and
   * must scan the code on the table again; nobody is blocked by address
   * (guests on the venue's Wi-Fi share one). Only this session: other guests
   * at the table keep theirs. Already ended: nothing to do.
   */
  private async endSessionNobodyAtTable(
    tx: TransactionClient,
    principal: StaffPrincipal,
    orderId: string,
    guestSessionId: string,
    meta: RequestMeta,
  ): Promise<void> {
    const ended = await tx.guestSession.updateMany({
      where: { id: guestSessionId, venueId: principal.venueId, status: 'ACTIVE' },
      data: { status: 'REVOKED', endedReason: 'nobody_at_table' },
    });
    if (ended.count === 0) return;
    await this.audit.record(tx, {
      venueId: principal.venueId,
      actorType: 'STAFF',
      actorUserId: principal.userId,
      action: 'guest_session.ended',
      entityType: 'guest_session',
      entityId: guestSessionId,
      before: { status: 'ACTIVE' },
      after: {
        status: 'REVOKED',
        reason: 'nobody_at_table',
        order_id: orderId,
        subject: await orderSubject(tx, principal.venueId, orderId),
      },
      meta,
    });
  }

  /**
   * Records that a staff member has seen an order the venue has ACCEPTED
   * (the "new order" alarm stops for everyone). For venues that accept orders
   * automatically; a PENDING order is accepted or rejected instead (which
   * records that it was seen). Nothing else changes. Idempotent: an order that
   * was already seen, or is finished, stays as it is.
   */
  async acknowledge(
    principal: StaffPrincipal,
    orderId: string,
    expectedVersion: number,
  ): Promise<OrderChange> {
    const now = this.clock.now();
    return this.db.run(
      this.context(principal),
      async (tx) => {
        const roles = await assertStillPermitted(tx, principal, 'order.transition');
        const actor = { ...principal, roles };
        const current = await tx.order.findFirst({
          where: { id: orderId, venueId: principal.venueId },
          select: { status: true, version: true, acknowledgedAt: true, guestSessionId: true },
        });
        if (current === null) throw new AppError('NOT_FOUND');
        if (current.acknowledgedAt !== null || TERMINAL.includes(current.status)) {
          return { order: await this.view(tx, actor, orderId, false), changed: false };
        }
        // An order nobody has accepted is answered by accepting or rejecting
        // it, never by "seen": that would silence the alarm for an order that
        // is still waiting.
        if (current.status === 'PENDING') {
          throw new AppError('INVALID_TRANSITION', {
            details: { reason: 'accept_or_reject_instead', allowed: allowedTransitions('PENDING') },
          });
        }
        if (current.version !== expectedVersion) {
          throw new AppError('VERSION_CONFLICT', { details: { current_version: current.version } });
        }
        const updated = await tx.$queryRaw<CasRow[]>`
        UPDATE orders
           SET version = version + 1,
               acknowledged_at = ${now}::timestamptz,
               acknowledged_by_user_id = ${principal.userId}::uuid
         WHERE id = ${orderId}::uuid AND venue_id = ${principal.venueId}::uuid
           AND version = ${expectedVersion} AND acknowledged_at IS NULL
           AND status NOT IN ('PENDING', 'DELIVERED', 'CANCELLED')
        RETURNING version`;
        const version = updated[0]?.version;
        if (version === undefined) {
          const latest = await tx.order.findFirst({
            where: { id: orderId, venueId: principal.venueId },
            select: { version: true, acknowledgedAt: true, status: true },
          });
          if (
            latest !== null &&
            (latest.acknowledgedAt !== null || TERMINAL.includes(latest.status))
          ) {
            return { order: await this.view(tx, actor, orderId, false), changed: false };
          }
          throw new AppError('VERSION_CONFLICT', {
            details: { current_version: latest?.version ?? null },
          });
        }
        const order = await this.view(tx, actor, orderId, false);
        await appendOutboxEvent(tx, {
          venueId: principal.venueId,
          type: 'order.acknowledged',
          aggregateType: 'order',
          aggregateId: orderId,
          payload: { version, status: current.status, guestSessionId: current.guestSessionId },
          createdAt: now,
        });
        return { order, changed: true };
      },
      ORDER_TRANSACTION,
    );
  }

  /**
   * Removes every note of an order on request (A-201 part 4): the order's own
   * and each line's, in any status. Not a workflow step: no If-Match, no
   * version step, no outbox event (the board sees it on its next read). The
   * database does the removal (redact_order_notes(), reason GUEST_REQUEST)
   * and also takes the notes out of the stored answer of the guest's
   * idempotency key. The audit entry holds the code and the count, never the
   * text. Repeating it changes nothing (`redacted: 0`).
   */
  async redactNotes(
    principal: StaffPrincipal,
    orderId: string,
    meta: RequestMeta,
  ): Promise<OrderNotesRedaction> {
    return this.db.run(
      this.context(principal),
      async (tx) => {
        const roles = await assertStillPermitted(tx, principal, 'order.notes.redact');
        const rows = await tx.$queryRaw<{ n: number | null }[]>`
          SELECT redact_order_notes(${orderId}::uuid) AS n`;
        const redacted = rows[0]?.n ?? null;
        if (redacted === null) throw new AppError('NOT_FOUND');
        if (redacted > 0) {
          await this.audit.record(tx, {
            venueId: principal.venueId,
            actorType: 'STAFF',
            actorUserId: principal.userId,
            action: 'order.notes_redacted',
            entityType: 'order',
            entityId: orderId,
            // How many, never what they said (A-201); the order as it was called.
            after: {
              reason: 'GUEST_REQUEST',
              notes: redacted,
              subject: await orderSubject(tx, principal.venueId, orderId),
            },
            meta,
          });
        }
        return { redacted, order: await this.view(tx, { ...principal, roles }, orderId, true) };
      },
      ORDER_TRANSACTION,
    );
  }
}
