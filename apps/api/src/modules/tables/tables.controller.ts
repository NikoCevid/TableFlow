import { z } from 'zod';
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
  tableQrViewSchema,
  tableViewSchema,
  createdTableSchema,
  createdTablesSchema,
  type CreateTableInput,
  createTableSchema,
  type CreateTablesBatchInput,
  createTablesBatchSchema,
  locationPassResultSchema,
  newQrCodeViewSchema,
  type RotateQrInput,
  rotateQrSchema,
  type TableOrderingInput,
  tableOrderingSchema,
  type UpdateTableInput,
  updateTableSchema,
} from '@tableflow/validation';
import type { Response } from 'express';
import {
  qrEtag,
  requireIfMatchQr,
  requireIfMatchVersion,
  versionEtag,
} from '../../common/http/etag.ts';
import {
  IDEMPOTENT_REPLAY_HEADER,
  requireIdempotencyKey,
} from '../../common/http/idempotency-key.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import type { VenueActor } from '../../common/security/staff-access.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { CurrentActor, Meta, RequirePermission } from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import {
  type NewQrCodeView,
  type TableQrView,
  type TableView,
  TablesService,
} from './tables.service.ts';

@Controller('venues/:venueId/tables')
export class TablesController {
  constructor(@Inject(TablesService) private readonly tables: TablesService) {}

  @Get()
  @RequirePermission('table.read')
  @ApiDoc({
    tag: 'tables',
    summary: 'Tables of the venue',
    response: z.array(tableViewSchema),
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  list(@CurrentActor() principal: VenueActor): Promise<TableView[]> {
    return this.tables.list(principal);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('table.write')
  @RateLimit({ rule: 'qrGeneratePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'tables',
    summary: 'Create a table together with its QR code (the QR URL is returned once)',
    body: createTableSchema,
    status: 201,
    response: createdTableSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'RATE_LIMITED'],
  })
  create(
    @CurrentActor() principal: VenueActor,
    @Body(new ZodPipe(createTableSchema)) body: CreateTableInput,
    @Meta() meta: RequestMeta,
  ): Promise<{ table: TableView; qrCode: NewQrCodeView }> {
    return this.tables.create(principal, body, meta);
  }

  @Post('batch')
  @HttpCode(201)
  @RequirePermission('table.write')
  @RateLimit({ rule: 'qrGeneratePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    idempotencyKey: true,
    tag: 'tables',
    summary:
      '"Dodaj još jedan" (a copy of the last table, the next number) or "Dodaj više" (a range; existing numbers skipped), with their QR codes; requires Idempotency-Key (A-212)',
    body: createTablesBatchSchema,
    status: 201,
    response: createdTablesSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'CONFLICT', 'RATE_LIMITED'],
  })
  async createBatch(
    @CurrentActor() principal: VenueActor,
    @Headers('idempotency-key') idempotencyKey: unknown,
    @Body(new ZodPipe(createTablesBatchSchema)) body: CreateTablesBatchInput,
    @Meta() meta: RequestMeta,
    @Res() res: Response,
  ): Promise<void> {
    const key = requireIdempotencyKey(idempotencyKey);
    const outcome = await this.tables.createBatch(principal, body, key, meta);
    if (outcome.replayed) res.setHeader(IDEMPOTENT_REPLAY_HEADER, 'true');
    res.status(outcome.status).json(outcome.body);
  }

  @Get(':tableId')
  @RequirePermission('table.read')
  @ApiDoc({
    tag: 'tables',
    summary: 'One table',
    response: tableViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  async get(
    @CurrentActor() principal: VenueActor,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TableView> {
    const table = await this.tables.get(principal, tableId);
    res.setHeader('ETag', versionEtag(table.version));
    return table;
  }

  @Patch(':tableId')
  @RequirePermission('table.write')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'tables',
    summary:
      'Update a table, deactivate it or pause ordering on it. Requires If-Match with the ETag of GET.',
    body: updateTableSchema,
    response: tableViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'VERSION_CONFLICT', 'CONFLICT'],
  })
  async update(
    @CurrentActor() principal: VenueActor,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(updateTableSchema)) body: UpdateTableInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TableView> {
    const table = await this.tables.update(
      principal,
      tableId,
      body,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(table.version));
    return table;
  }

  @Put(':tableId/ordering')
  @RequirePermission('table.ordering')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'tables',
    summary:
      'Pause or resume QR ordering on one table, nothing else; waiters too (A-212). Requires If-Match with the ETag of GET.',
    body: tableOrderingSchema,
    response: tableViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'VERSION_CONFLICT'],
  })
  async setOrdering(
    @CurrentActor() principal: VenueActor,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(tableOrderingSchema)) body: TableOrderingInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TableView> {
    const table = await this.tables.setOrdering(
      principal,
      tableId,
      body,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(table.version));
    return table;
  }

  @Post(':tableId/location-pass')
  @HttpCode(200)
  @RequirePermission('table.ordering')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'tables',
    summary:
      'Let the guests now at this table order without the location check (A-213 B15); waiters and the owner. Audited.',
    response: locationPassResultSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'CONFLICT'],
  })
  locationPass(
    @CurrentActor() principal: VenueActor,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Meta() meta: RequestMeta,
  ): Promise<{ readonly sessions: number }> {
    return this.tables.locationPass(principal, tableId, meta);
  }

  @Delete(':tableId')
  @HttpCode(204)
  @RequirePermission('table.write')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'tables',
    summary:
      'Delete a table (soft): its QR codes and guest sessions stop working. Requires If-Match with the ETag of GET.',
    status: 204,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'VERSION_CONFLICT', 'CONFLICT'],
  })
  async remove(
    @CurrentActor() principal: VenueActor,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.tables.remove(principal, tableId, requireIfMatchVersion(ifMatch), meta);
  }

  // ---- QR codes -------------------------------------------------------------

  @Get(':tableId/qr')
  @RequirePermission('qr.read')
  @ApiDoc({
    tag: 'qr',
    summary: 'The working QR codes of a table (never the token)',
    response: tableQrViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  async qrCodes(
    @CurrentActor() principal: VenueActor,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TableQrView> {
    const codes = await this.tables.qrCodes(principal, tableId);
    // What rotate and revoke must send back in If-Match.
    res.setHeader('ETag', qrEtag(codes.active?.id ?? null));
    return codes;
  }

  @Post(':tableId/qr/rotate')
  @HttpCode(201)
  @RequirePermission('qr.manage')
  @RateLimit({ rule: 'qrGeneratePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'qr',
    summary:
      'Replace the QR code of a table. The printed code stops working (at once, or after graceMinutes); the new QR URL is returned once. Requires If-Match with the ETag of GET .../qr.',
    body: rotateQrSchema,
    status: 201,
    response: newQrCodeViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'VERSION_CONFLICT', 'RATE_LIMITED'],
  })
  async rotate(
    @CurrentActor() principal: VenueActor,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(rotateQrSchema)) body: RotateQrInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<NewQrCodeView> {
    const code = await this.tables.rotate(
      principal,
      tableId,
      body.graceMinutes,
      requireIfMatchQr(ifMatch),
      meta,
    );
    res.setHeader('ETag', qrEtag(code.id));
    return code;
  }

  @Delete(':tableId/qr')
  @HttpCode(204)
  @RequirePermission('qr.manage')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    ifMatch: true,
    tag: 'qr',
    summary:
      'Revoke every working QR code of a table without issuing a new one. Requires If-Match with the ETag of GET .../qr.',
    status: 204,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'VERSION_CONFLICT', 'CONFLICT'],
  })
  async revoke(
    @CurrentActor() principal: VenueActor,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.tables.revoke(principal, tableId, requireIfMatchQr(ifMatch), meta);
  }

  @Get(':tableId/qr/image')
  @RequirePermission('qr.read')
  @ApiDoc({
    tag: 'qr',
    summary: 'Download the PNG of the active QR code (contains the token: staff only)',
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  async qrImage(
    @CurrentActor() principal: VenueActor,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Res() res: Response,
  ): Promise<void> {
    const image = await this.tables.qrImage(principal, tableId);
    res
      .status(200)
      .setHeader('Content-Type', image.contentType)
      // A download, never rendered inline by the API origin.
      .setHeader('Content-Disposition', `attachment; filename="${image.filename}"`)
      .setHeader('Content-Length', String(image.body.length))
      .end(image.body);
  }
}
