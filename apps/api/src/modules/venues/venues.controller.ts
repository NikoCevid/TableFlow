import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { VenueFeature } from '@tableflow/shared';
import {
  createdVenueSchema,
  type CreateVenueInput,
  createVenueSchema,
  platformVenueSchema,
  platformVenuesQuerySchema,
  membershipViewSchema,
  type PlatformVenuesQuery,
  type SetVenueFeatureInput,
  type SetVenueTypeInput,
  setVenueFeatureSchema,
  setVenueTypeSchema,
  type UpdateVenueInput,
  venueFeatureParamSchema,
  updateVenueSchema,
  venueSetupSchema,
  venueViewSchema,
} from '@tableflow/validation';
import type { Response } from 'express';
import { z } from 'zod';
import { requireIfMatchVersion, versionEtag } from '../../common/http/etag.ts';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import type { VenueActor } from '../../common/security/staff-access.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import {
  Authenticated,
  CurrentActor,
  CurrentSession,
  Meta,
  PlatformAdminOnly,
  RequirePermission,
} from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { AppError } from '../../common/errors/app-error.ts';
import { AuthService, type MembershipView } from '../auth/auth.service.ts';
import { VenuesService } from './venues.service.ts';

/** A feature in a path: one of VENUE_FEATURES, anything else does not exist (404). */
class FeatureParamPipe {
  transform(value: unknown): VenueFeature {
    const parsed = venueFeatureParamSchema.safeParse(value);
    if (!parsed.success) throw new AppError('NOT_FOUND');
    return parsed.data;
  }
}

@Controller('platform/venues')
export class PlatformVenuesController {
  constructor(@Inject(VenuesService) private readonly venues: VenuesService) {}

  @Post()
  @HttpCode(201)
  @PlatformAdminOnly()
  @RateLimit({ rule: 'platformWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'platform',
    summary: 'Create a venue and invite its first owner',
    body: createVenueSchema,
    status: 201,
    response: createdVenueSchema,
    errors: ['FORBIDDEN'],
  })
  create(
    @CurrentSession() session: SessionContext,
    @Body(new ZodPipe(createVenueSchema)) body: CreateVenueInput,
    @Meta() meta: RequestMeta,
  ) {
    return this.venues.createAsPlatformAdmin(session, body, meta);
  }

  @Get()
  @PlatformAdminOnly()
  @ApiDoc({
    tag: 'platform',
    summary:
      'List venues for the console: basic data, live tables, a published plan; ?q= searches names',
    query: platformVenuesQuerySchema,
    response: z.array(platformVenueSchema),
    errors: ['FORBIDDEN'],
  })
  list(
    @CurrentSession() session: SessionContext,
    @Query(new ZodPipe(platformVenuesQuerySchema)) query: PlatformVenuesQuery,
  ) {
    return this.venues.listAsPlatformAdmin(session, query);
  }
}

@Controller('venues')
export class VenuesController {
  constructor(
    @Inject(VenuesService) private readonly venues: VenuesService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  @Get()
  @Authenticated()
  @ApiDoc({
    tag: 'venues',
    summary: 'Venues the signed-in user is an active member of',
    response: z.array(membershipViewSchema),
  })
  mine(@CurrentSession() session: SessionContext): Promise<MembershipView[]> {
    return this.auth.memberships(session.userId);
  }

  @Get(':venueId')
  @RequirePermission('venue.read')
  @ApiDoc({
    tag: 'venues',
    summary: 'Venue details and settings',
    response: venueViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  async get(@CurrentActor() principal: VenueActor, @Res({ passthrough: true }) res: Response) {
    const venue = await this.venues.get(principal);
    res.setHeader('ETag', versionEtag(venue.version));
    return venue;
  }

  @Get(':venueId/setup')
  @RequirePermission('venue.update')
  @ApiDoc({
    tag: 'venues',
    summary:
      'What the venue has for being set up (counts) and the last change of the platform (A-188)',
    response: venueSetupSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  setup(@CurrentActor() principal: VenueActor) {
    return this.venues.setup(principal);
  }

  @Patch(':venueId')
  @RequirePermission('venue.update')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'venues',
    summary:
      'Update venue settings (legal fields: owner only). Requires If-Match with the ETag of GET.',
    body: updateVenueSchema,
    response: venueViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'VERSION_CONFLICT'],
  })
  async update(
    @CurrentActor() principal: VenueActor,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(updateVenueSchema)) body: UpdateVenueInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const venue = await this.venues.update(principal, body, requireIfMatchVersion(ifMatch), meta);
    res.setHeader('ETag', versionEtag(venue.version));
    return venue;
  }

  @Put(':venueId/features/:feature')
  @RequirePermission('venue.features')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'venues',
    summary:
      'Turn a feature of the venue on or off (A-205): platform administrators only. Requires If-Match.',
    body: setVenueFeatureSchema,
    response: venueViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'VERSION_CONFLICT', 'CONFLICT'],
  })
  async setFeature(
    @CurrentActor() principal: VenueActor,
    @Param('feature', new FeatureParamPipe()) feature: VenueFeature,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(setVenueFeatureSchema)) body: SetVenueFeatureInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const venue = await this.venues.setFeature(
      principal,
      feature,
      body.enabled,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(venue.version));
    return venue;
  }

  @Put(':venueId/type')
  @RequirePermission('venue.features')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'venues',
    summary:
      "Change the venue's type, optionally applying its profile's features (A-205): platform administrators only. Requires If-Match.",
    body: setVenueTypeSchema,
    response: venueViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'VERSION_CONFLICT', 'CONFLICT'],
  })
  async setType(
    @CurrentActor() principal: VenueActor,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(setVenueTypeSchema)) body: SetVenueTypeInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const venue = await this.venues.setType(
      principal,
      body.venueType,
      body.applyProfile,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(venue.version));
    return venue;
  }
}
