import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Res,
} from '@nestjs/common';
import {
  type CreateFloorPlanInput,
  type CreateTableInput,
  type FloorPlanDocument,
  type UpdateFloorPlanInput,
  type UpdateTableInput,
  createFloorPlanSchema,
  createTableSchema,
  createdTableSchema,
  floorPlanChangeSchema,
  floorPlanDetailSchema,
  floorPlanDocumentSchema,
  floorPlanDraftSavedSchema,
  floorPlanSummarySchema,
  publishedFloorPlansSchema,
  tableViewSchema,
  updateFloorPlanSchema,
  updateTableSchema,
} from '@tableflow/validation';
import type { Response } from 'express';
import { z } from 'zod';
import { requireIfMatchVersion, versionEtag } from '../../common/http/etag.ts';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import {
  CurrentActor,
  CurrentSession,
  Meta,
  PlatformAdminOnly,
  RequirePermission,
} from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import type { PlatformVenueActor, VenueActor } from '../../common/security/staff-access.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { TablesService } from '../tables/tables.service.ts';
import { FloorPlansService } from './floor-plans.service.ts';

const actorOf = (session: SessionContext, venueId: string): PlatformVenueActor => ({
  platform: true,
  userId: session.userId,
  venueId,
});

const ERRORS = [
  'NOT_FOUND',
  'FORBIDDEN',
  'VALIDATION_FAILED',
  'VERSION_CONFLICT',
  'CONFLICT',
] as const;

/** What staff see: the published plans, read-only. Every role holds `table.read`. */
@Controller('venues/:venueId/floor-plans')
export class FloorPlansController {
  constructor(@Inject(FloorPlansService) private readonly plans: FloorPlansService) {}

  @Get()
  @RequirePermission('table.read')
  @ApiDoc({
    tag: 'floor-plans',
    summary: 'The published floor plans of the venue and the tables they place (never a draft)',
    response: publishedFloorPlansSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  published(@CurrentActor() principal: VenueActor) {
    return this.plans.published(principal);
  }
}

/**
 * The narrow exception of A-183: a platform administrator on one venue's floor
 * plans and tables, and nothing else of it. test/rbac.test.ts allows `:venueId`
 * on a platform route only under this path.
 *
 * The /tables routes come first, or `tables` would be taken for a plan id.
 */
@Controller('platform/venues/:venueId/floor-plans')
export class PlatformFloorPlansController {
  constructor(
    @Inject(FloorPlansService) private readonly plans: FloorPlansService,
    @Inject(TablesService) private readonly tables: TablesService,
  ) {}

  // ---- Tables ---------------------------------------------------------------

  @Get('tables')
  @PlatformAdminOnly()
  @ApiDoc({
    tag: 'floor-plans',
    summary: 'The tables of the venue, to place them on a floor plan',
    response: z.array(tableViewSchema),
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  listTables(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
  ) {
    return this.tables.list(actorOf(session, venueId));
  }

  @Post('tables')
  @HttpCode(201)
  @PlatformAdminOnly()
  @RateLimit({ rule: 'qrGeneratePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'floor-plans',
    summary:
      'Create a table together with its QR code (the QR URL is returned once). It is inactive until a published floor plan places it.',
    body: createTableSchema,
    status: 201,
    response: createdTableSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'CONFLICT', 'RATE_LIMITED'],
  })
  createTable(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Body(new ZodPipe(createTableSchema)) body: CreateTableInput,
    @Meta() meta: RequestMeta,
  ) {
    return this.tables.create(actorOf(session, venueId), body, meta, { awaitingFloorPlan: true });
  }

  @Patch('tables/:tableId')
  @PlatformAdminOnly()
  @RateLimit({ rule: 'floorPlanWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'floor-plans',
    summary: 'Update a table (number, places...). Requires If-Match with its version.',
    body: updateTableSchema,
    response: tableViewSchema,
    errors: [...ERRORS],
  })
  async updateTable(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(updateTableSchema)) body: UpdateTableInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const table = await this.tables.update(
      actorOf(session, venueId),
      tableId,
      body,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(table.version));
    return table;
  }

  @Delete('tables/:tableId')
  @HttpCode(204)
  @PlatformAdminOnly()
  @RateLimit({ rule: 'floorPlanWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'floor-plans',
    summary:
      'Delete a table (soft): its QR codes stop working. Refused while it has orders in play. Requires If-Match.',
    status: 204,
    errors: [...ERRORS],
  })
  async removeTable(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.tables.remove(
      actorOf(session, venueId),
      tableId,
      requireIfMatchVersion(ifMatch),
      meta,
      // The editor takes the table out of its draft itself (A-212 B).
      { fromFloorPlanEditor: true },
    );
  }

  @Get('tables/:tableId/qr/image')
  @PlatformAdminOnly()
  @ApiDoc({
    tag: 'floor-plans',
    summary: 'Download the PNG of the active QR code of a table, to print it',
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  async qrImage(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Res() res: Response,
  ): Promise<void> {
    const image = await this.tables.qrImage(actorOf(session, venueId), tableId);
    res
      .status(200)
      .setHeader('Content-Type', image.contentType)
      .setHeader('Content-Disposition', `attachment; filename="${image.filename}"`)
      .setHeader('Content-Length', String(image.body.length))
      .end(image.body);
  }

  // ---- The spaces -----------------------------------------------------------

  @Get()
  @PlatformAdminOnly()
  @ApiDoc({
    tag: 'floor-plans',
    summary: 'The floor plans of the venue',
    response: z.array(floorPlanSummarySchema),
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  list(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
  ) {
    return this.plans.list(actorOf(session, venueId));
  }

  @Post()
  @HttpCode(201)
  @PlatformAdminOnly()
  @RateLimit({ rule: 'floorPlanWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'floor-plans',
    summary: 'Create a floor plan: unlocked, with an empty draft',
    body: createFloorPlanSchema,
    status: 201,
    response: floorPlanDetailSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'CONFLICT'],
  })
  async create(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Body(new ZodPipe(createFloorPlanSchema)) body: CreateFloorPlanInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const plan = await this.plans.create(actorOf(session, venueId), body, meta);
    res.setHeader('ETag', versionEtag(plan.version));
    return plan;
  }

  @Get(':planId')
  @PlatformAdminOnly()
  @ApiDoc({
    tag: 'floor-plans',
    summary: 'One floor plan with its draft and its published layout',
    response: floorPlanDetailSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  async get(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Param('planId', new UuidParamPipe()) planId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const plan = await this.plans.get(actorOf(session, venueId), planId);
    res.setHeader('ETag', versionEtag(plan.version));
    return plan;
  }

  @Patch(':planId')
  @PlatformAdminOnly()
  @RateLimit({ rule: 'floorPlanWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'floor-plans',
    summary: 'Rename or reorder a floor plan. Requires If-Match with the ETag of GET.',
    body: updateFloorPlanSchema,
    response: floorPlanDetailSchema,
    errors: [...ERRORS],
  })
  async update(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Param('planId', new UuidParamPipe()) planId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(updateFloorPlanSchema)) body: UpdateFloorPlanInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const plan = await this.plans.update(
      actorOf(session, venueId),
      planId,
      body,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(plan.version));
    return plan;
  }

  @Delete(':planId')
  @HttpCode(204)
  @PlatformAdminOnly()
  @RateLimit({ rule: 'floorPlanWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'floor-plans',
    summary: 'Delete a floor plan (soft). Its tables stay. Requires If-Match.',
    status: 204,
    errors: [...ERRORS],
  })
  async remove(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Param('planId', new UuidParamPipe()) planId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.plans.remove(
      actorOf(session, venueId),
      planId,
      requireIfMatchVersion(ifMatch),
      meta,
    );
  }

  // ---- Unlock, save, publish, discard ----------------------------------------

  @Post(':planId/unlock')
  @HttpCode(200)
  @PlatformAdminOnly()
  @RateLimit({ rule: 'floorPlanWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'floor-plans',
    summary:
      'Unlock for editing: a draft starts from the published layout, which staff go on seeing',
    response: floorPlanChangeSchema,
    errors: [...ERRORS],
  })
  async unlock(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Param('planId', new UuidParamPipe()) planId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const change = await this.plans.unlock(
      actorOf(session, venueId),
      planId,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(change.plan.version));
    return change;
  }

  @Put(':planId/draft')
  @PlatformAdminOnly()
  @RateLimit({ rule: 'floorPlanWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'floor-plans',
    summary: 'Save the draft of an unlocked floor plan (not audited). Requires If-Match.',
    body: floorPlanDocumentSchema,
    response: floorPlanDraftSavedSchema,
    errors: [...ERRORS],
  })
  async saveDraft(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Param('planId', new UuidParamPipe()) planId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(floorPlanDocumentSchema)) body: FloorPlanDocument,
    @Res({ passthrough: true }) res: Response,
  ) {
    const saved = await this.plans.saveDraft(
      actorOf(session, venueId),
      planId,
      body,
      requireIfMatchVersion(ifMatch),
    );
    res.setHeader('ETag', versionEtag(saved.version));
    return saved;
  }

  @Post(':planId/publish')
  @HttpCode(200)
  @PlatformAdminOnly()
  @RateLimit({ rule: 'floorPlanWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'floor-plans',
    summary: 'Lock and publish: the draft becomes the version staff see. Requires If-Match.',
    response: floorPlanChangeSchema,
    errors: [...ERRORS],
  })
  async publish(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Param('planId', new UuidParamPipe()) planId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const change = await this.plans.publish(
      actorOf(session, venueId),
      planId,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(change.plan.version));
    return change;
  }

  @Post(':planId/discard-draft')
  @HttpCode(200)
  @PlatformAdminOnly()
  @RateLimit({ rule: 'floorPlanWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'floor-plans',
    summary:
      'Discard the draft and lock again, back to the last published version. Requires If-Match.',
    response: floorPlanChangeSchema,
    errors: [...ERRORS],
  })
  async discardDraft(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Param('planId', new UuidParamPipe()) planId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const change = await this.plans.discardDraft(
      actorOf(session, venueId),
      planId,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(change.plan.version));
    return change;
  }
}
