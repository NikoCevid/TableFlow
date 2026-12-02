import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import type { TransactionClient } from '@tableflow/database';
import {
  DEVICE_PAIRING_TTL_MINUTES,
  DEVICE_SESSION_MAX_DAYS,
  devicePairingUrl,
  uuidv7,
} from '@tableflow/shared';
import type { CreateDevicePairingInput } from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type {
  DevicePrincipal,
  RequestMeta,
  StaffPrincipal,
} from '../../common/http/request-context.ts';
import {
  type VenueActor,
  actorAudit,
  assertActorStillPermitted,
} from '../../common/security/staff-access.ts';
import { generateOpaqueToken, sha256Hex } from '../../common/security/tokens.ts';
import { CLOCK, ENV } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import { deviceOf } from '../auth/device.ts';
import { SecurityNotices } from '../auth/security-notices.service.ts';
import { RealtimeService } from '../realtime/realtime.service.ts';

/** More kitchen tablets than a venue has. */
export const DEVICES_PER_VENUE_MAX = 20;

export interface DeviceView {
  readonly id: string;
  readonly name: string;
  readonly station: 'BAR' | 'KITCHEN';
  readonly createdAt: Date;
  readonly createdBy: { readonly id: string; readonly name: string } | null;
  readonly pairedAt: Date | null;
  readonly lastSeenAt: Date | null;
}

export interface DevicePairingView {
  readonly device: DeviceView;
  /** `…/pair#token=…`: shown once, as text and as a QR code. Never stored. */
  readonly url: string;
  readonly expiresAt: Date;
}

export interface DeviceMe {
  readonly deviceId: string;
  readonly name: string;
  readonly station: 'BAR' | 'KITCHEN';
  readonly venueId: string;
  readonly venueName: string;
  readonly venueTimezone: string;
}

const DEVICE_SELECT = {
  id: true,
  name: true,
  station: true,
  createdAt: true,
  createdByUserId: true,
  pairedAt: true,
  lastSeenAt: true,
  revokedAt: true,
} as const;

interface DeviceRow {
  readonly id: string;
  readonly name: string;
  readonly station: 'BAR' | 'KITCHEN';
  readonly createdAt: Date;
  readonly createdByUserId: string;
  readonly pairedAt: Date | null;
  readonly lastSeenAt: Date | null;
}

/**
 * Kitchen devices (A-205 phase 2e, Q-22).
 *
 * - Pairing: an OWNER or MANAGER of the venue creates a one-time link (10
 *   minutes, only its SHA-256 stored); the platform never does. The tablet
 *   posts the token once; the database consumes it atomically and gives the
 *   device a session (cookie, SHA-256 stored, 90 days at most, 14 days idle).
 * - Listing and revoking: OWNER, MANAGER and the platform (audited as
 *   PLATFORM). A revocation removes the session at once and ends the
 *   device's sockets.
 * - Every pairing and revocation e-mails the venue's OWNERs and MANAGERs (A-204).
 */
@Injectable()
export class DevicesService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Env,
    @Inject(SecurityNotices) private readonly notices: SecurityNotices,
    @Inject(RealtimeService) private readonly realtime: RealtimeService,
  ) {}

  private context(actor: VenueActor) {
    return { venueId: actor.venueId, userId: actor.userId };
  }

  /** The venue's devices that are not revoked, oldest first. */
  async list(actor: VenueActor): Promise<{ items: DeviceView[] }> {
    return this.db.run(this.context(actor), async (tx) => {
      await assertActorStillPermitted(tx, actor, 'device.manage');
      const rows = await tx.venueDevice.findMany({
        where: { venueId: actor.venueId, revokedAt: null },
        select: DEVICE_SELECT,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: DEVICES_PER_VENUE_MAX * 2,
      });
      return { items: await this.views(tx, rows) };
    });
  }

  async createPairing(
    principal: StaffPrincipal,
    input: CreateDevicePairingInput,
    meta: RequestMeta,
  ): Promise<DevicePairingView> {
    const now = this.clock.now();
    const token = generateOpaqueToken();
    const deviceId = uuidv7();
    const expiresAt = new Date(now.getTime() + DEVICE_PAIRING_TTL_MINUTES * 60_000);
    const device = await this.db.run(this.context(principal), async (tx) => {
      await assertActorStillPermitted(tx, principal, 'device.pair', 'exclusive');
      // A kitchen device is for a venue that works with a kitchen.
      const kitchen = await tx.venueFeature.findFirst({
        where: { venueId: principal.venueId, feature: 'kitchen_flow' },
        select: { feature: true },
      });
      if (kitchen === null) {
        throw new AppError('CONFLICT', {
          details: { reason: 'feature_disabled', feature: 'kitchen_flow' },
        });
      }
      const active = await tx.venueDevice.count({
        where: { venueId: principal.venueId, revokedAt: null },
      });
      if (active >= DEVICES_PER_VENUE_MAX) {
        throw new AppError('CONFLICT', {
          details: { reason: 'too_many_devices', limit: DEVICES_PER_VENUE_MAX },
        });
      }
      await tx.venueDevice.createMany({
        data: [
          {
            id: deviceId,
            venueId: principal.venueId,
            name: input.name,
            station: 'KITCHEN',
            createdByUserId: principal.userId,
            createdAt: now,
          },
        ],
      });
      await tx.devicePairing.createMany({
        data: [
          {
            id: uuidv7(),
            venueId: principal.venueId,
            deviceId,
            tokenHash: sha256Hex(token),
            expiresAt,
            createdByUserId: principal.userId,
            createdAt: now,
          },
        ],
      });
      await this.audit.record(tx, {
        ...actorAudit(principal, meta),
        action: 'device.pairing_created',
        entityType: 'device',
        entityId: deviceId,
        // Never the token.
        after: { name: input.name, station: 'KITCHEN', expires_at: expiresAt.toISOString() },
      });
      const row = await tx.venueDevice.findFirst({
        where: { id: deviceId, venueId: principal.venueId },
        select: DEVICE_SELECT,
      });
      if (row === null) throw new Error('The device that was just created is not visible');
      return (await this.views(tx, [row]))[0];
    });
    if (device === undefined) throw new Error('The device that was just created has no view');
    return { device, url: devicePairingUrl(this.env.webOrigin, token), expiresAt };
  }

  /**
   * The tablet posts its link's token: one answer for unknown, used and
   * expired (404). Answers the device's new session token and when it ends;
   * the controller sets the cookie.
   */
  async pair(
    token: string,
    meta: RequestMeta,
  ): Promise<{ readonly sessionToken: string; readonly expiresAt: Date }> {
    const now = this.clock.now();
    const sessionToken = generateOpaqueToken();
    const expiresAt = new Date(now.getTime() + DEVICE_SESSION_MAX_DAYS * 86_400_000);
    const paired = await this.db.runLate(async (tx, setContext) => {
      const row = await this.db.consumeDevicePairing(
        tx,
        sha256Hex(token),
        sha256Hex(sessionToken),
        now,
        expiresAt,
      );
      if (row === undefined) return false;
      await setContext({ venueId: row.venue_id });
      await this.audit.record(tx, {
        venueId: row.venue_id,
        actorType: 'DEVICE',
        actorDeviceId: row.device_id,
        action: 'device.paired',
        entityType: 'device',
        entityId: row.device_id,
        meta,
      });
      await this.notifyManagers(tx, row.venue_id, 'DEVICE_PAIRED', meta, now);
      return true;
    });
    if (!paired) throw new AppError('NOT_FOUND');
    this.notices.deliverSoon();
    return { sessionToken, expiresAt };
  }

  /** Revokes a device at once and for good. Already revoked: nothing changes. */
  async revoke(actor: VenueActor, deviceId: string, meta: RequestMeta): Promise<void> {
    const now = this.clock.now();
    const revoked = await this.db.run(this.context(actor), async (tx) => {
      await assertActorStillPermitted(tx, actor, 'device.manage', 'exclusive');
      const device = await tx.venueDevice.findFirst({
        where: { id: deviceId, venueId: actor.venueId },
        select: { id: true, name: true, revokedAt: true },
      });
      if (device === null) throw new AppError('NOT_FOUND');
      if (device.revokedAt !== null) return false;
      await tx.venueDevice.updateMany({
        where: { id: deviceId, venueId: actor.venueId, revokedAt: null },
        data: {
          revokedAt: now,
          revokedByUserId: actor.userId,
          sessionTokenHash: null,
          sessionExpiresAt: null,
        },
      });
      await this.audit.record(tx, {
        ...actorAudit(actor, meta),
        action: 'device.revoked',
        entityType: 'device',
        entityId: deviceId,
        before: { name: device.name },
        after: { revoked: true },
      });
      await this.notifyManagers(tx, actor.venueId, 'DEVICE_REVOKED', meta, now);
      return true;
    });
    if (revoked) {
      // After the commit: its sockets end now (the re-check would anyway).
      this.realtime.endDevice(deviceId);
      this.notices.deliverSoon();
    }
  }

  me(device: DevicePrincipal): DeviceMe {
    return {
      deviceId: device.deviceId,
      name: device.name,
      station: device.station,
      venueId: device.venueId,
      venueName: device.venueName,
      venueTimezone: device.venueTimezone,
    };
  }

  private async notifyManagers(
    tx: TransactionClient,
    venueId: string,
    kind: 'DEVICE_PAIRED' | 'DEVICE_REVOKED',
    meta: RequestMeta,
    now: Date,
  ): Promise<void> {
    await tx.$queryRaw`
      SELECT notify_venue_managers(${venueId}::uuid, ${kind}, ${deviceOf(meta.userAgent)}, ${now}::timestamptz)`;
  }

  /** Views with who paired each device, where the reader may see that person. */
  private async views(tx: TransactionClient, rows: readonly DeviceRow[]): Promise<DeviceView[]> {
    const ids = [...new Set(rows.map((row) => row.createdByUserId))];
    const people =
      ids.length === 0
        ? []
        : await tx.user.findMany({
            where: { id: { in: ids } },
            select: { id: true, name: true },
          });
    const byId = new Map(people.map((person) => [person.id, person]));
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      station: row.station,
      createdAt: row.createdAt,
      createdBy: byId.get(row.createdByUserId) ?? null,
      pairedAt: row.pairedAt,
      lastSeenAt: row.lastSeenAt,
    }));
  }
}
