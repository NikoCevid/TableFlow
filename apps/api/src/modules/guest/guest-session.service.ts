import { Inject, Injectable } from '@nestjs/common';
import {
  GUEST_SESSION_TOUCH_INTERVAL_SECONDS,
  MAX_ACTIVE_GUEST_SESSIONS_PER_TABLE,
  isQrCodeUsable,
  uuidv7,
} from '@tableflow/shared';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type {
  GuestPrincipal,
  RequestMeta,
  SessionProblem,
} from '../../common/http/request-context.ts';
import { generateOpaqueToken, isOpaqueToken, sha256Hex } from '../../common/security/tokens.ts';
import { CLOCK } from '../../common/tokens.ts';
import { Db } from '../../infra/db/db.service.ts';

export type GuestResolution =
  | { readonly ok: true; readonly guest: GuestPrincipal }
  | { readonly ok: false; readonly problem: SessionProblem };

/** What a guest is told about where they are. No ids: a guest never needs to send one. */
export interface GuestSessionView {
  readonly venue: { readonly name: string; readonly currency: string };
  readonly table: { readonly number: string; readonly name: string | null };
  readonly expiresAt: Date;
  /** False while a manager has paused ordering on this table. */
  readonly orderingEnabled: boolean;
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
 * when the table is deactivated or deleted, or when the venue stops being ACTIVE.
 */
@Injectable()
export class GuestSessionService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Resolves a guest cookie. Checked on EVERY request, from live data.
   *  - `invalid`: not a token we ever issued (or not a token at all);
   *  - `expired`: a real session that has ended, for whatever reason.
   */
  async resolve(cookieValue: unknown): Promise<GuestResolution> {
    if (!isOpaqueToken(cookieValue)) return { ok: false, problem: 'invalid' };
    const row = await this.db.resolveGuestSession(sha256Hex(cookieValue));
    if (row === undefined) return { ok: false, problem: 'invalid' };

    const now = this.clock.now();
    const alive =
      row.session_status === 'ACTIVE' &&
      now < row.expires_at &&
      isQrCodeUsable(row.qr_status, row.qr_grace_until, now) &&
      row.table_active &&
      !row.table_deleted &&
      row.venue_status === 'ACTIVE';
    if (!alive) return { ok: false, problem: 'expired' };

    if (now.getTime() - row.last_seen_at.getTime() >= GUEST_SESSION_TOUCH_INTERVAL_SECONDS * 1000) {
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
   * Starts a session from a scanned QR token.
   *
   * One answer (`QR_INVALID`) for a token that never existed, a rotated code
   * past its grace period, a revoked code, an inactive or deleted table and a
   * venue that is not active: the response does not say which.
   *
   * `current` is the caller's existing guest session, if any. Scanning the same
   * code again returns that session instead of minting another one.
   */
  async start(
    token: string,
    current: GuestPrincipal | undefined,
    meta: RequestMeta,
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

    const sessionToken = generateOpaqueToken();
    const guestSessionId = uuidv7();
    const expiresAt = new Date(now.getTime() + code.guest_session_ttl_minutes * 60_000);

    await this.db.run({ venueId: code.venue_id }, async (tx) => {
      // Serialises session creation per table, so the cap below is exact.
      // NO KEY UPDATE: does not block orders or other rows that reference the table.
      await tx.$queryRaw`
        SELECT 1 FROM tables
         WHERE id = ${code.table_id}::uuid AND venue_id = ${code.venue_id}::uuid
           FOR NO KEY UPDATE`;
      // A printed code can be photographed. However many requests arrive, and
      // whatever the rate limiter does, one code cannot hold more than this
      // many live sessions. Counted per code: sessions of a rotated code are
      // dead and must not keep new guests out.
      const live = await tx.guestSession.count({
        where: {
          venueId: code.venue_id,
          qrCodeId: code.qr_code_id,
          status: 'ACTIVE',
          expiresAt: { gt: now },
        },
      });
      if (live >= MAX_ACTIVE_GUEST_SESSIONS_PER_TABLE) {
        throw new AppError('RATE_LIMITED', {
          details: { reason: 'table_session_limit' },
          headers: { 'Retry-After': '60' },
        });
      }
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

  /** The guest's own table and venue, read inside the venue context of the session. */
  async view(guest: GuestPrincipal): Promise<GuestSessionView> {
    const table = await this.db.run({ venueId: guest.venueId }, (tx) =>
      tx.table.findFirst({
        where: { id: guest.tableId, venueId: guest.venueId, deletedAt: null },
        select: {
          number: true,
          name: true,
          orderingEnabled: true,
          venue: { select: { name: true, currency: true } },
        },
      }),
    );
    // The session was valid a moment ago; the table was removed in between.
    if (table === null) throw new AppError('SESSION_EXPIRED');
    return {
      venue: { name: table.venue.name, currency: table.venue.currency },
      table: { number: table.number, name: table.name },
      expiresAt: guest.expiresAt,
      orderingEnabled: table.orderingEnabled,
    };
  }
}
