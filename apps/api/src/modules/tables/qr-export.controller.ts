import { Body, Controller, Get, HttpCode, Inject, Post, Res } from '@nestjs/common';
import { QR_EXPORT_OMITTED_HEADER } from '@tableflow/shared';
import { type QrExportInput, qrExportSchema, qrExportViewSchema } from '@tableflow/validation';
import type { Response } from 'express';
import type { RequestMeta } from '../../common/http/request-context.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { CurrentActor, Meta, RequirePermission } from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import type { VenueActor } from '../../common/security/staff-access.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { QrExportService, type QrExportView } from './qr-export.service.ts';

/**
 * QR codes for a print shop (A-221). `qr.manage` is the platform's alone (no
 * role of a venue holds it): the owner and waiters get 403, anyone else 404.
 */
@Controller('venues/:venueId/qr-export')
export class QrExportController {
  constructor(@Inject(QrExportService) private readonly exports: QrExportService) {}

  @Get()
  @RequirePermission('qr.manage')
  @ApiDoc({
    tag: 'qr',
    summary: 'What an export for the print shop would hold: the tables in use and the address',
    response: qrExportViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  view(@CurrentActor() actor: VenueActor): Promise<QrExportView> {
    return this.exports.view(actor);
  }

  @Post()
  @HttpCode(200)
  @RequirePermission('qr.manage')
  @RateLimit({ rule: 'qrExportPerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'qr',
    summary:
      'A ZIP for the print shop: SVG, PNG and a finished sticker per table (the pictures contain the tokens: platform only)',
    body: qrExportSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'CONFLICT', 'RATE_LIMITED'],
  })
  async create(
    @CurrentActor() actor: VenueActor,
    @Body(new ZodPipe(qrExportSchema)) body: QrExportInput,
    @Meta() meta: RequestMeta,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.exports.create(actor, body, meta);
    res
      .status(200)
      .setHeader('Content-Type', 'application/zip')
      .setHeader('Content-Disposition', `attachment; filename="${file.filename}"`)
      .setHeader('Content-Length', String(file.body.length))
      .setHeader('Cache-Control', 'no-store')
      .setHeader(QR_EXPORT_OMITTED_HEADER, encodeURIComponent(JSON.stringify(file.omitted)))
      .end(file.body);
  }
}
