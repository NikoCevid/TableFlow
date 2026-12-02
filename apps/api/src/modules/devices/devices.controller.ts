import { Body, Controller, Get, HttpCode, Inject, Param, Post, Res } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import {
  type CreateDevicePairingInput,
  type PairDeviceInput,
  createDevicePairingSchema,
  deviceListSchema,
  deviceMeSchema,
  devicePairingViewSchema,
  pairDeviceSchema,
} from '@tableflow/validation';
import type { Response } from 'express';
import type {
  DevicePrincipal,
  RequestMeta,
  StaffPrincipal,
} from '../../common/http/request-context.ts';
import { setDeviceCookie } from '../../common/http/session-cookie.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import {
  CurrentActor,
  CurrentDevice,
  CurrentPrincipal,
  DeviceOnly,
  Meta,
  Public,
  RequirePermission,
} from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import type { VenueActor } from '../../common/security/staff-access.ts';
import { ENV } from '../../common/tokens.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import {
  type DeviceMe,
  type DevicePairingView,
  type DeviceView,
  DevicesService,
} from './devices.service.ts';

const STAFF_WRITE = { rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' } as const;

/**
 * A venue's kitchen devices (A-205 phase 2e). Pairing: the venue's OWNER and
 * MANAGER only (`device.pair`, which the platform never has). Listing and
 * revoking: also the platform (`device.manage`).
 */
@Controller('venues/:venueId/devices')
export class DevicesController {
  constructor(@Inject(DevicesService) private readonly devices: DevicesService) {}

  @Get()
  @RequirePermission('device.manage')
  @ApiDoc({
    tag: 'devices',
    summary:
      "The venue's paired kitchen devices (not revoked): name, station, who, when, last seen",
    response: deviceListSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  list(@CurrentActor() actor: VenueActor): Promise<{ items: DeviceView[] }> {
    return this.devices.list(actor);
  }

  @Post('pairings')
  @RequirePermission('device.pair')
  @RateLimit({ rule: 'devicePairingCreatePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'devices',
    summary:
      'A one-time pairing link for a new kitchen device (10 minutes). The link is answered once and never stored; 409 feature_disabled without the kitchen flow.',
    body: createDevicePairingSchema,
    response: devicePairingViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'CONFLICT', 'RATE_LIMITED'],
  })
  createPairing(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Body(new ZodPipe(createDevicePairingSchema)) body: CreateDevicePairingInput,
    @Meta() meta: RequestMeta,
  ): Promise<DevicePairingView> {
    return this.devices.createPairing(principal, body, meta);
  }

  @Post(':deviceId/revoke')
  @HttpCode(204)
  @RequirePermission('device.manage')
  @RateLimit(STAFF_WRITE)
  @ApiDoc({
    tag: 'devices',
    summary:
      'Revoke a kitchen device at once and for good: its next request is refused and its live connection ends. Repeated: nothing changes.',
    errors: ['NOT_FOUND', 'FORBIDDEN', 'RATE_LIMITED'],
  })
  async revoke(
    @CurrentActor() actor: VenueActor,
    @Param('deviceId', new UuidParamPipe()) deviceId: string,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.devices.revoke(actor, deviceId, meta);
  }
}

/** The tablet's side (A-205 phase 2e): consuming its link, and asking who it is. */
@Controller('devices')
export class DeviceAuthController {
  constructor(
    @Inject(DevicesService) private readonly devices: DevicesService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Post('pair')
  @HttpCode(204)
  @Public()
  @RateLimit({ rule: 'devicePairPerIp', by: 'ip', onLimiterFailure: 'closed' })
  @ApiDoc({
    tag: 'devices',
    summary:
      "Consume a pairing link's token once (from the tablet's page, which read it behind #). Sets the device cookie. Unknown, used or expired: 404.",
    body: pairDeviceSchema,
    errors: ['NOT_FOUND', 'VALIDATION_FAILED', 'RATE_LIMITED'],
  })
  async pair(
    @Body(new ZodPipe(pairDeviceSchema)) body: PairDeviceInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const { sessionToken, expiresAt } = await this.devices.pair(body.token, meta);
    setDeviceCookie(res, this.env, sessionToken, expiresAt);
  }

  @Get('me')
  @DeviceOnly()
  @ApiDoc({
    tag: 'devices',
    summary: 'The paired device about itself: its venue and station (from its session)',
    response: deviceMeSchema,
    errors: ['UNAUTHENTICATED', 'SESSION_EXPIRED'],
  })
  me(@CurrentDevice() device: DevicePrincipal): DeviceMe {
    return this.devices.me(device);
  }
}
