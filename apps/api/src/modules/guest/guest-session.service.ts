import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import type { TransactionClient } from '@tableflow/database';
import {
  GUEST_SESSION_TOUCH_INTERVAL_SECONDS,
  type GuestSessionEndReason,
  isQrCodeUsable,
  locationLetsOrder,
  locationOutcomeFor,
  uuidv7,
} from '@tableflow/shared';
import type { LocationOutcome } from '@tableflow/types';
import type { GuestLocationInput, GuestVenueDto } from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type {
  GuestPrincipal,
  RequestMeta,
  SessionProblem,
} from '../../common/http/request-context.ts';
import { generateOpaqueToken, isOpaqueToken, sha256Hex } from '../../common/security/tokens.ts';
import { CLOCK, ENV, LOGGER } from '../../common/tokens.ts';
import { Db, type QrTokenRow } from '../../infra/db/db.service.ts';
import type { AppLogger } from '../../infra/logging/logger.ts';
import { stillInPlay } from '../orders/order-visibility.ts';

export type GuestResolution =
  | { readonly ok: true; readonly guest: GuestPrincipal }
  | {
      readonly ok: false;
      readonly problem: SessionProblem;
      /** Why it ended, when the guest is told (A-212 D). */
      readonly reason?: GuestSessionEndReason;
    };

/** What a guest is told about where they are. No ids: a guest never needs to send one. */
export interface GuestSessionView {
  readonly venue: { readonly name: string; readonly currency: string };
  readonly table: { readonly number: string; readonly name: string | null };
  readonly expiresAt: Date;
  /** False while a manager has paused ordering on this table. */
  readonly orderingEnabled: boolean;
  /** A-213 B15: whether the venue checks that guests are in it, and this session's outcome. */
  readonly location: {
    readonly required: boolean;
    readonly outcome: LocationOutcome | null;
  };
}

export interface StartedGuestSession {
  /** The cookie value of a NEW session; undefined when an existing session was reused. */
  readonly token: string | undefined;
  readonly guest: GuestPrincipal;
}

/**
 * Anonymous guest sessions, created by scanning a table's QR code.
 *
 * A session is bound to one table and to the QR code it was created from, lives
 * for the venue's `guest_session_ttl_minutes` and cannot be extended. It ends
 * early when its code is rotated (after the optional grace period) or revoked,
 * when the table is deactivated or deleted, when the venue stops being ACTIVE,
 * when it is the stalest idle session of a code that has reached its cap,
 * after the venue's `guest_session_idle_minutes` without activity (unless an
 * order of it is still in play), or when staff reject one of its orders with
 * "Nema nikoga za stolom" (A-212 D).
 */
@Injectable()
export class GuestSessionService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Env,
    @Inject(LOGGER) private readonly logger: AppLogger,
  ) {}

  /**
   * Resolves a guest cookie. Checked on EVERY request, from live data.
   *  - `invalid`: not a token we ever issued (or not a token at all);
   *  - `expired`: a real session that has ended, for whatever reason.
   */
  async resolve(cookieValue: unknown): Promise<GuestResolution> {
    if (!isOpaqueToken(cookieValue)) return { ok: false, problem: 'invalid' };
    return this.resolveTokenHash(sha256Hex(cookieValue));
  }

  /** The same check by the token's SHA-256 (re-checks of realtime connections). */
  async resolveTokenHash(
    tokenHash: string,
    options: {
      /**
       * Count this as the guest's activity (A-212 D). False for the periodic
       * re-check of an open realtime connection: the server's doing, which
       * must not keep an idle session alive.
       */
      readonly touch?: boolean;
    } = {},
  ): Promise<GuestResolution> {
    const row = await this.db.resolveGuestSession(tokenHash);
    if (row === undefined) return { ok: false, problem: 'invalid' };

    const now = this.clock.now();
    if (row.ended_reason !== null) {
      return { ok: false, problem: 'expired', reason: row.ended_reason };
    }
    const usable =
      row.session_status === 'ACTIVE' &&
      isQrCodeUsable(row.qr_status, row.qr_grace_until, now) &&
      row.table_active &&
      !row.table_deleted &&
      row.venue_status === 'ACTIVE';
    if (!usable) return { ok: false, problem: 'expired' };
    // The venue's lifetime (3 hours by default) ends it whatever the guest
    // does, an order in play included; the guest is told so.
    if (now >= row.expires_at) return { ok: false, problem: 'expired', reason: 'lifetime' };

    const idleMs = now.getTime() - row.last_seen_at.getTime();
    if (idleMs >= row.guest_session_idle_minutes * 60_000 && !(await this.hasOrderInPlay(row))) {
      return { ok: false, problem: 'expired', reason: 'idle' };
    }

    if (options.touch !== false && idleMs >= GUEST_SESSION_TOUCH_INTERVAL_SECONDS * 1000) {
      await this.db.run({ venueId: row.venue_id }, (tx) =>
        tx.guestSession.updateMany({
          where: { id: row.guest_session_id, venueId: row.venue_id, status: 'ACTIVE' },
          data: { lastSeenAt: now },
        }),
      );
    }

    return {
      ok: true,
      guest: {
        guestSessionId: row.guest_session_id,
        venueId: row.venue_id,
        tableId: row.table_id,
        qrCodeId: row.qr_code_id,
        expiresAt: row.expires_at,
        orderingEnabled: row.table_ordering_enabled,
      },
    };
  }

  /**
   * An order of this session the venue is still dealing with: its guest is
   * following it, so the session is not idle (the same rule that keeps it
   * when a code makes room, `makeRoom`).
   */
  private async hasOrderInPlay(row: {
    readonly guest_session_id: string;
    readonly venue_id: string;
  }): Promise<boolean> {
    const order = await this.db.run({ venueId: row.venue_id }, (tx) =>
      tx.order.findFirst({
        where: { venueId: row.venue_id, guestSessionId: row.guest_session_id, ...stillInPlay() },
        select: { id: true },
      }),
    );
    return order !== null;
  }

  /**
   * Starts a session from a scanned QR token.
   *
   * One answer (`QR_INVALID`) for a token that never existed, a rotated code
   * past its grace period, a revoked code, an inactive or deleted table and a
   * venue that is not active: the response does not say which.
   *
   * `current` is the caller's existing guest session, if any. Scanning the same
   * code again returns that session instead of minting another one.
   */
  /** The number printed on a table (shown to the guest who holds its code). */
  private async tableNumber(venueId: string, tableId: string): Promise<string | null> {
    const table = await this.db.run({ venueId }, (tx) =>
      tx.table.findFirst({ where: { id: tableId, venueId }, select: { number: true } }),
    );
    return table?.number ?? null;
  }

  async start(
    token: string,
    current: GuestPrincipal | undefined,
    meta: RequestMeta,
    options: { readonly switchTable?: boolean } = {},
  ): Promise<StartedGuestSession> {
    const now = this.clock.now();
    const code = await this.db.resolveQrToken(sha256Hex(token));
    const usable =
      code !== undefined &&
      isQrCodeUsable(code.qr_status, code.grace_until, now) &&
      code.table_active &&
      !code.table_deleted &&
      code.venue_status === 'ACTIVE';
    if (!usable) throw new AppError('QR_INVALID');
    // The holder of a valid code is told the truth: the table exists, ordering is paused.
    if (!code.table_ordering_enabled) throw new AppError('ORDERING_PAUSED');

    if (current?.tableId === code.table_id && current.qrCodeId === code.qr_code_id) {
      return { token: undefined, guest: current };
    }
    // Another table's code: the guest decides (the current session's orders
    // would no longer be followed in this browser).
    if (
      current !== undefined &&
      current.tableId !== code.table_id &&
      options.switchTable !== true
    ) {
      throw new AppError('CONFLICT', {
        details: {
          reason: 'other_table',
          currentTable: await this.tableNumber(current.venueId, current.tableId),
          scannedTable: await this.tableNumber(code.venue_id, code.table_id),
        },
      });
    }

    const sessionToken = generateOpaqueToken();
    const guestSessionId = uuidv7();
    const expiresAt = new Date(now.getTime() + code.guest_session_ttl_minutes * 60_000);

    await this.db.run({ venueId: code.venue_id }, async (tx) => {
      // Serialises session creation per table with itself and with rotation,
      // revocation and deletion of the table (they take the same row lock).
      // NO KEY UPDATE: does not block orders or other rows that reference the table.
      await tx.$queryRaw`
        SELECT 1 FROM tables
         WHERE id = ${code.table_id}::uuid AND venue_id = ${code.venue_id}::uuid
           FOR NO KEY UPDATE`;

      // The lookup above ran before the lock. A rotation or a deletion may have
      // committed in between, so the decision is taken again on what is true now.
      const fresh = await tx.qrCode.findFirst({
        where: { id: code.qr_code_id, venueId: code.venue_id, tableId: code.table_id },
        select: {
          status: true,
          graceUntil: true,
          table: {
            select: {
              active: true,
              orderingEnabled: true,
              deletedAt: true,
              venue: { select: { status: true, orderingEnabled: true } },
            },
          },
        },
      });
      const stillUsable =
        fresh !== null &&
        isQrCodeUsable(fresh.status, fresh.graceUntil, now) &&
        fresh.table.active &&
        fresh.table.deletedAt === null &&
        fresh.table.venue.status === 'ACTIVE';
      if (!stillUsable) throw new AppError('QR_INVALID');
      if (!fresh.table.orderingEnabled || !fresh.table.venue.orderingEnabled) {
        throw new AppError('ORDERING_PAUSED');
      }

      await this.makeRoom(tx, code, meta, now);
      await tx.guestSession.createMany({
        data: [
          {
            id: guestSessionId,
            venueId: code.venue_id,
            tableId: code.table_id,
            qrCodeId: code.qr_code_id,
            tokenHash: sha256Hex(sessionToken),
            createdAt: now,
            lastSeenAt: now,
            expiresAt,
            ipHash: meta.ipHash,
          },
        ],
      });
    });

    return {
      token: sessionToken,
      guest: {
        guestSessionId,
        venueId: code.venue_id,
        tableId: code.table_id,
        qrCodeId: code.qr_code_id,
        expiresAt,
        orderingEnabled: true,
      },
    };
  }

  /**
   * Keeps the number of live sessions of one code bounded, in the database and
   * therefore independently of the rate limiter. A printed code can be
   * photographed; without a bound it could mint sessions without end.
   *
   * Two bounds: per client address at this code, and for the code as a whole.
   * When a bound is reached the new guest is NOT turned away (that would let
   * one phone lock a table for hours, and a busy table would lock itself):
   * the stalest sessions make room instead. A session with an order still in
   * play is never ended this way, so nobody loses sight of an order the venue
   * is dealing with.
   * Only if nothing can make room is the request refused.
   */
  private async makeRoom(
    tx: TransactionClient,
    code: QrTokenRow,
    meta: RequestMeta,
    now: Date,
  ): Promise<void> {
    const live = await tx.guestSession.findMany({
      where: {
        venueId: code.venue_id,
        qrCodeId: code.qr_code_id,
        status: 'ACTIVE',
        expiresAt: { gt: now },
      },
      select: {
        id: true,
        ipHash: true,
        orders: {
          where: stillInPlay(),
          select: { id: true },
          take: 1,
        },
      },
      // Stalest first.
      orderBy: [{ lastSeenAt: 'asc' }, { id: 'asc' }],
    });
    const idle = (session: (typeof live)[number]) => session.orders.length === 0;
    const ending = new Set<string>();
    const refuse = () =>
      new AppError('RATE_LIMITED', {
        details: { reason: 'table_session_limit' },
        headers: { 'Retry-After': '60' },
      });

    // 1. This client address at this code.
    const sameAddress = live.filter((session) => session.ipHash === meta.ipHash);
    let excess = sameAddress.length + 1 - this.env.guestSessionsPerCodeAndIpMax;
    for (const session of sameAddress) {
      if (excess <= 0) break;
      if (!idle(session)) continue;
      ending.add(session.id);
      excess -= 1;
    }
    if (excess > 0) throw refuse();

    // 2. The code as a whole.
    excess = live.length - ending.size + 1 - this.env.guestSessionsPerCodeMax;
    for (const session of live) {
      if (excess <= 0) break;
      if (ending.has(session.id) || !idle(session)) continue;
      ending.add(session.id);
      excess -= 1;
    }
    if (excess > 0) throw refuse();

    if (ending.size === 0) return;
    await tx.guestSession.updateMany({
      where: { id: { in: [...ending] }, venueId: code.venue_id, status: 'ACTIVE' },
      data: { status: 'REVOKED' },
    });
    this.logger.info(
      { request_id: meta.requestId, venue_id: code.venue_id, ended: ending.size },
      'guest sessions ended to make room at a table',
    );
  }

  /** The guest's own table and venue, read inside the venue context of the session. */
  async view(guest: GuestPrincipal): Promise<GuestSessionView> {
    const [table, session] = await this.db.run({ venueId: guest.venueId }, (tx) =>
      Promise.all([
        tx.table.findFirst({
          where: { id: guest.tableId, venueId: guest.venueId, deletedAt: null },
          select: {
            number: true,
            name: true,
            orderingEnabled: true,
            venue: {
              select: { name: true, currency: true, orderingEnabled: true, locationCheck: true },
            },
          },
        }),
        tx.guestSession.findFirst({
          where: { id: guest.guestSessionId, venueId: guest.venueId },
          select: { locationOutcome: true },
        }),
      ]),
    );
    // The session was valid a moment ago; the table was removed in between.
    if (table === null || session === null) throw new AppError('SESSION_EXPIRED');
    return {
      venue: { name: table.venue.name, currency: table.venue.currency },
      table: { number: table.number, name: table.name },
      expiresAt: guest.expiresAt,
      // Paused for this table, or for the whole venue (A-172).
      orderingEnabled: table.orderingEnabled && table.venue.orderingEnabled,
      location: { required: table.venue.locationCheck, outcome: session.locationOutcome },
    };
  }

  /** The venue as its settings name it (A-218): the controller on the privacy page. */
  async venue(guest: GuestPrincipal): Promise<GuestVenueDto> {
    const venue = await this.db.run({ venueId: guest.venueId }, (tx) =>
      tx.venue.findFirst({
        where: { id: guest.venueId },
        select: {
          name: true,
          legalName: true,
          oib: true,
          address: true,
          postalCode: true,
          city: true,
          contactEmail: true,
          contactPhone: true,
          guestSessionTtlMinutes: true,
        },
      }),
    );
    if (venue === null) throw new AppError('SESSION_EXPIRED');
    return venue;
  }

  /**
   * The location check of A-213 B15. The guest's phone reports where it is
   * (or that the guest refused, or that it could not tell); the server
   * computes the distance to the venue and keeps ONLY the outcome and when.
   * The position is used in this function and nowhere else: it is not
   * stored, not logged, not audited, not returned.
   *
   * Asked once per session: a session already inside, or let through by
   * staff, keeps that outcome. One that was outside, refused or unavailable
   * may ask again (rate limited). A venue that does not check answers
   * CONFLICT and nothing is written.
   */
  async checkLocation(
    guest: GuestPrincipal,
    input: GuestLocationInput,
  ): Promise<{ readonly outcome: LocationOutcome }> {
    const now = this.clock.now();
    return this.db.run({ venueId: guest.venueId }, async (tx) => {
      const venue = await tx.venue.findUnique({
        where: { id: guest.venueId },
        select: { locationCheck: true, latitude: true, longitude: true, locationRadiusM: true },
      });
      if (venue === null) throw new AppError('SESSION_EXPIRED');
      if (!venue.locationCheck || venue.latitude === null || venue.longitude === null) {
        throw new AppError('CONFLICT', { details: { reason: 'location_not_checked' } });
      }
      const session = await tx.guestSession.findFirst({
        where: { id: guest.guestSessionId, venueId: guest.venueId, status: 'ACTIVE' },
        select: { locationOutcome: true },
      });
      if (session === null) throw new AppError('SESSION_EXPIRED');
      if (locationLetsOrder(session.locationOutcome)) {
        return { outcome: session.locationOutcome };
      }
      const outcome: LocationOutcome =
        'outcome' in input
          ? input.outcome
          : locationOutcomeFor(
              { latitude: venue.latitude, longitude: venue.longitude },
              venue.locationRadiusM,
              {
                latitude: input.latitude,
                longitude: input.longitude,
                accuracyMetres: input.accuracy,
              },
            );
      await tx.guestSession.updateMany({
        where: { id: guest.guestSessionId, venueId: guest.venueId, status: 'ACTIVE' },
        data: { locationOutcome: outcome, locationCheckedAt: now },
      });
      return { outcome };
    });
  }
}
