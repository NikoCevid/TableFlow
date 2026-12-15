import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import {
  createdVenueSchema,
  type CreateVenueInput,
  createVenueSchema,
  platformVenueSchema,
  platformVenuesQuerySchema,
  membershipViewSchema,
  type PlatformVenuesQuery,
  type UpdateVenueInput,
  updateVenueSchema,
  type VenueBasePriceDateInput,
  venueBasePriceDateSchema,
  type VenueOrderingInput,
  venueOrderingSchema,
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
import { AuthService, type MembershipView } from '../auth/auth.service.ts';
import { VenuesService } from './venues.service.ts';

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
      'Update venue settings, legal ones and the guest sessions included (the platform, A-213). Requires If-Match with the ETag of GET.',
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

  @Put(':venueId/ordering')
  @RequirePermission('venue.ordering')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'venues',
    summary:
      'Stop or resume QR ordering for the whole venue, nothing else; the owner and waiters (A-213). Requires If-Match with the ETag of GET.',
    body: venueOrderingSchema,
    response: venueViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'VERSION_CONFLICT'],
  })
  async setOrdering(
    @CurrentActor() principal: VenueActor,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(venueOrderingSchema)) body: VenueOrderingInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const venue = await this.venues.setOrdering(
      principal,
      body.orderingEnabled,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(venue.version));
    return venue;
  }

  @Put(':venueId/base-price-date')
  @RequirePermission('menu.base_price')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'venues',
    summary:
      "Change the reference date of the venue's base prices, nothing else; the owner and the platform (A-225). It rewrites no product's base price. Never a future date. Requires If-Match with the ETag of GET.",
    body: venueBasePriceDateSchema,
    response: venueViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'VERSION_CONFLICT'],
  })
  async setBasePriceDate(
    @CurrentActor() principal: VenueActor,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(venueBasePriceDateSchema)) body: VenueBasePriceDateInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const venue = await this.venues.setBasePriceDate(
      principal,
      body,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(venue.version));
    return venue;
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
