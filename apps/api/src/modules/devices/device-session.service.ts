import { Inject, Injectable } from '@nestjs/common';
import { DEVICE_IDLE_DAYS, DEVICE_SEEN_WRITE_SECONDS } from '@tableflow/shared';
import type { Clock } from '../../common/clock.ts';
import type { DevicePrincipal, SessionProblem } from '../../common/http/request-context.ts';
import { isOpaqueToken, sha256Hex } from '../../common/security/tokens.ts';
import { CLOCK } from '../../common/tokens.ts';
import { Db } from '../../infra/db/db.service.ts';

export type DeviceResolution =
  | { readonly ok: true; readonly device: DevicePrincipal }
  | { readonly ok: false; readonly problem: SessionProblem };

const DAY_MS = 86_400_000;

/**
 * A paired kitchen device's cookie (A-205 phase 2e). Valid while the device
 * is not revoked, its session is within 90 days of pairing, it was seen within
 * 14 days, and its venue is active. Seen is written at most once a minute.
 */
@Injectable()
export class DeviceSessionService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async resolve(cookieValue: unknown): Promise<DeviceResolution> {
    if (!isOpaqueToken(cookieValue)) return { ok: false, problem: 'invalid' };
    return this.resolveTokenHash(sha256Hex(cookieValue));
  }

  /**
   * The same by the cookie's SHA-256 (re-checks of realtime connections).
   * `touch: false` for a check the device did not ask for.
   */
  async resolveTokenHash(
    tokenHash: string,
    options: { readonly touch: boolean } = { touch: true },
  ): Promise<DeviceResolution> {
    const row = await this.db.resolveDeviceSession(tokenHash);
    if (row === undefined) return { ok: false, problem: 'invalid' };
    const now = this.clock.now();
    const seen = row.last_seen_at ?? row.session_expires_at;
    if (
      row.venue_status !== 'ACTIVE' ||
      now >= row.session_expires_at ||
      now.getTime() - seen.getTime() >= DEVICE_IDLE_DAYS * DAY_MS
    ) {
      return { ok: false, problem: 'expired' };
    }
    if (
      options.touch &&
      (row.last_seen_at === null ||
        now.getTime() - row.last_seen_at.getTime() >= DEVICE_SEEN_WRITE_SECONDS * 1000)
    ) {
      await this.db.run({ venueId: row.venue_id }, (tx) =>
        tx.venueDevice.updateMany({
          where: { id: row.device_id, venueId: row.venue_id, revokedAt: null },
          data: { lastSeenAt: now },
        }),
      );
    }
    return {
      ok: true,
      device: {
        deviceId: row.device_id,
        venueId: row.venue_id,
        station: row.station,
        name: row.name,
        venueName: row.venue_name,
        venueTimezone: row.venue_timezone,
      },
    };
  }
}
