import { Body, Controller, Get, HttpCode, Inject, Patch, Post, Query } from '@nestjs/common';
import {
  type CreateVenueInput,
  type PlatformVenuesQuery,
  type UpdateVenueInput,
  createVenueSchema,
  platformVenuesQuerySchema,
  updateVenueSchema,
} from '@tableflow/validation';
import type { RequestMeta, SessionContext, StaffPrincipal } from '../../common/http/request-context.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import {
  Authenticated,
  CurrentPrincipal,
  CurrentSession,
  Meta,
  PlatformAdminOnly,
  RequirePermission,
} from '../../common/security/policies.ts';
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
  @ApiDoc({ tag: 'venues', summary: 'Venues the signed-in user is an active member of' })
  mine(@CurrentSession() session: SessionContext): Promise<MembershipView[]> {
    return this.auth.memberships(session.userId);
  }

  @Get(':venueId')
  @RequirePermission('venue.read')
  @ApiDoc({ tag: 'venues', summary: 'Venue details and settings', errors: ['NOT_FOUND', 'FORBIDDEN'] })
  get(@CurrentPrincipal() principal: StaffPrincipal) {
    return this.venues.get(principal);
  }

  @Patch(':venueId')
  @RequirePermission('venue.update')
  @ApiDoc({ tag: 'venues', summary: 'Update venue settings (legal fields: owner only)', body: updateVenueSchema, errors: ['NOT_FOUND', 'FORBIDDEN'] })
  update(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Body(new ZodPipe(updateVenueSchema)) body: UpdateVenueInput,
    @Meta() meta: RequestMeta,
  ) {
    return this.venues.update(principal, body, meta);
  }
}

@Controller('platform/venues')
export class PlatformVenuesController {
  constructor(@Inject(VenuesService) private readonly venues: VenuesService) {}

  @Post()
  @HttpCode(201)
  @PlatformAdminOnly()
  @ApiDoc({ tag: 'platform', summary: 'Create a venue and invite its first owner', body: createVenueSchema, status: 201, errors: ['FORBIDDEN'] })
  create(
    @CurrentSession() session: SessionContext,
    @Body(new ZodPipe(createVenueSchema)) body: CreateVenueInput,
    @Meta() meta: RequestMeta,
  ) {
    return this.venues.createAsPlatformAdmin(session, body, meta);
  }

  @Get()
  @PlatformAdminOnly()
  @ApiDoc({ tag: 'platform', summary: 'List venues (basic data only)', query: platformVenuesQuerySchema, errors: ['FORBIDDEN'] })
  list(
    @CurrentSession() session: SessionContext,
    @Query(new ZodPipe(platformVenuesQuerySchema)) query: PlatformVenuesQuery,
  ) {
    return this.venues.listAsPlatformAdmin(session, query.limit, query.offset);
  }
}
