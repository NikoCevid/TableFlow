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
  Res,
} from '@nestjs/common';
import {
  tableQrViewSchema,
  tableViewSchema,
  createdTableSchema,
  type CreateTableInput,
  createTableSchema,
  newQrCodeViewSchema,
  type RotateQrInput,
  rotateQrSchema,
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
import type { RequestMeta, StaffPrincipal } from '../../common/http/request-context.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { CurrentPrincipal, Meta, RequirePermission } from '../../common/security/policies.ts';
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
  list(@CurrentPrincipal() principal: StaffPrincipal): Promise<TableView[]> {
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
    @CurrentPrincipal() principal: StaffPrincipal,
    @Body(new ZodPipe(createTableSchema)) body: CreateTableInput,
    @Meta() meta: RequestMeta,
  ): Promise<{ table: TableView; qrCode: NewQrCodeView }> {
    return this.tables.create(principal, body, meta);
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
    @CurrentPrincipal() principal: StaffPrincipal,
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
    @CurrentPrincipal() principal: StaffPrincipal,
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
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.tables.remove(principal, tableId, requireIfMatchVersion(ifMatch), meta);
  }

  // ---- QR codes -------------------------------------------------------------

  @Get(':tableId/qr')
  @RequirePermission('qr.manage')
  @ApiDoc({
    tag: 'qr',
    summary: 'The working QR codes of a table (never the token)',
    response: tableQrViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  async qrCodes(
    @CurrentPrincipal() principal: StaffPrincipal,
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
    @CurrentPrincipal() principal: StaffPrincipal,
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
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('tableId', new UuidParamPipe()) tableId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.tables.revoke(principal, tableId, requireIfMatchQr(ifMatch), meta);
  }

  @Get(':tableId/qr/image')
  @RequirePermission('qr.manage')
  @ApiDoc({
    tag: 'qr',
    summary: 'Download the PNG of the active QR code (contains the token: staff only)',
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  async qrImage(
    @CurrentPrincipal() principal: StaffPrincipal,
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
